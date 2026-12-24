// WeChat Official Account adapter (DESIGN.md §4, §5).
// Mounts GET+POST /wechat (URL verification, safe-mode callback) and
// GET /a/:token (long-answer page, link mode B). Chat ordering is NOT
// implemented here — per the owner's decision (§4.3) the account sends
// the order URL and customers order in the H5 shop themselves.
// All checks run BEFORE any write; a WeChat retry replays the stored
// reply (same plaintext, freshly re-encrypted), never a new row.

import { clientIp } from "../web/auth.ts";
import { loadShopConfig, DEFAULT_CONFIG, type ShopConfig } from "../web/config.ts";
import {
  DbConflictError,
  shopDayStartMs,
  type AiTaskInput,
  type AnswerInput,
  type ShopDb,
  type WxMessageInput,
} from "../web/db.ts";
import { esc, pageShell, renderErrorPage } from "../web/render.ts";
import { buildSystemPrompt } from "../ai/prompt.ts";
import {
  AI_INLINE_TIMEOUT_MS,
  providerFromBinding,
  withTimeout,
  type AiBindingLike,
  type AiProvider,
} from "../ai/workersai.ts";
import type { AiQueueMessage } from "../ai/consumer.ts";
import { generateLookupTokenHex, hashToken, hmacIdentifier } from "../../core/identity.ts";
import {
  buildEncryptedReplyEnvelope,
  buildReplyXml,
  computeWechatSignature,
  decodeAesKey,
  decryptWechatMessage,
  encryptWechatMessage,
  parseEncryptEnvelope,
  parseWechatMessage,
  signaturesEqual,
  type ParsedWechatMessage,
} from "./crypto.ts";

/** WeChat secrets — Worker Secrets, never code (DESIGN.md §12). */
export interface WechatEnv {
  token?: string | undefined;
  appid?: string | undefined;
  encodingAesKey?: string | undefined;
  /** Optional official-account original ID (gh_xxx). Enforced only when set. */
  ghId?: string | undefined;
  /** Secret for HMAC(openid). Required — openids are never stored raw. */
  openidHmacSecret?: string | undefined;
}

export interface WechatHandlerOptions {
  now?: (() => number) | undefined;
  /** Overrides the module-level 60/min limiter (tests inject a fresh one). */
  limiter?: RequestRateLimiter | undefined;
  /** Overrides the /a/:token limiter (tests inject a fresh one). */
  answerLimiter?: RequestRateLimiter | undefined;
  /** Workers AI binding (production: env.AI). The handler builds the
   *  provider from the live config (model IDs are settings). */
  aiBinding?: AiBindingLike | null | undefined;
  /** Ready provider (tests inject a stub); wins over aiBinding. */
  aiProvider?: AiProvider | null | undefined;
  /** Queue for long-answer tasks (production: env.AI_QUEUE). A failed
   *  send is logged, never fatal to the WeChat reply. */
  queue?: QueueSender | null | undefined;
}

/** Structural type of a Cloudflare Queue producer binding
 *  (`env.AI_QUEUE.send`). Only `send` is used here. */
export interface QueueSender {
  send(body: unknown): Promise<void>;
}

/** Max answer body stored (consumer and inline share the cap). */
const MAX_ANSWER_BODY_CHARS = 4_000;
/** Kill-switch reply: AI is off, so no answer/task rows are created. */
const AI_PAUSED_REPLY = "AI 回答已暂停，欢迎到店咨询。";
/** Daily-cap reply: per-sender and global caps share one message (the
 *  user cannot tell which cap fired, and should not need to). */
const AI_CAP_REPLY = "今天的 AI 回答次数用完了，明天再来问我吧。";
/** AI-output label (DESIGN.md §9.1: AI content must be labelled per
 *  China's AI labelling rules). Shown on the /a/ page and appended to
 *  inline AI replies in chat. */
export const AI_GENERATED_LABEL = "本回答由 AI 生成，仅供参考。";

const MAX_BODY_BYTES = 1_000_000;
/** WeChat retries a message whose CreateTime is older than this. */
const MESSAGE_MAX_AGE_SECONDS = 300;
/** Answer links stay open 72 hours (DESIGN.md §6.2). */
const ANSWER_TTL_MS = 72 * 60 * 60 * 1000;
/** Stored message text is truncated to this length (desensitised storage). */
const MAX_STORED_CONTENT_LEN = 500;
/** Callback rate limit: 60 requests / minute / IP (board parity, §12). */
const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 60_000;

/** Hard bound on limiter entries per isolate (2026-12-24 audit):
 *  distinct source IPs must not grow the map without limit. */
const RATE_LIMIT_MAX_ENTRIES = 10_000;

/** Best-effort per-IP request counter (per-isolate memory). Bounded
 *  (2026-12-24 audit): expired entries are swept when the map is
 *  full, and the oldest entries are evicted if it is still full —
 *  an evicted key simply starts a fresh window. */
export class RequestRateLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;

  constructor(
    max: number = RATE_LIMIT_MAX,
    windowMs: number = RATE_LIMIT_WINDOW_MS,
    maxEntries: number = RATE_LIMIT_MAX_ENTRIES,
  ) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxEntries = Math.max(1, maxEntries);
  }

  /** Current entry count (tests / observability). */
  get size(): number {
    return this.hits.size;
  }

  /** True when this request is within the allowance (and counted). */
  allow(key: string, nowMs: number): boolean {
    const entry = this.hits.get(key);
    if (!entry || nowMs - entry.windowStart >= this.windowMs) {
      if (!entry) this.makeRoom(nowMs);
      // delete+set refreshes insertion order, so eviction drops the
      // least recently (re)started windows first.
      this.hits.delete(key);
      this.hits.set(key, { count: 1, windowStart: nowMs });
      return true;
    }
    if (entry.count >= this.max) return false;
    entry.count += 1;
    return true;
  }

  /** Ensures one more entry fits: sweep expired entries first, then
   *  evict oldest until there is room. */
  private makeRoom(nowMs: number): void {
    if (this.hits.size < this.maxEntries) return;
    for (const [key, entry] of this.hits) {
      if (nowMs - entry.windowStart >= this.windowMs) this.hits.delete(key);
    }
    while (this.hits.size >= this.maxEntries) {
      const oldest = this.hits.keys().next().value as string;
      this.hits.delete(oldest);
    }
  }
}

const globalWechatLimiter = new RequestRateLimiter();
/** Per-IP limiter for /a/:token + /a/:token/retry (2026-12-24 audit):
 *  same 60/min allowance as the callback, separate bucket so answer
 *  page refreshes cannot starve WeChat callbacks (or vice versa). */
const globalAnswerLimiter = new RequestRateLimiter();

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/** Reads a request body with a hard byte cap (2026-12-24 audit):
 *  rejects on an over-cap Content-Length before reading, then
 *  streams chunk by chunk and aborts as soon as the cap is exceeded
 *  — an oversized body is never fully buffered. Returns null when
 *  the cap is exceeded. The cap counts bytes, not characters. */
export async function readRequestBodyCapped(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }
  if (!request.body) {
    const text = await request.text();
    return new TextEncoder().encode(text).length > maxBytes ? null : text;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Desensitised storage of message text: truncated, and long digit runs
 * (bank cards, account numbers) redacted. Never store a password,
 * verification code or card number verbatim (DESIGN.md §6.2).
 */
export function sanitizeStoredText(text: string): string {
  const truncated = text.slice(0, MAX_STORED_CONTENT_LEN);
  return truncated.replace(/\d{12,}/g, "[数字已脱敏]");
}

/** Dedup key: MsgId for messages; the event composite for MsgId-less events. */
export function dedupKeyFor(message: ParsedWechatMessage): string {
  if (message.msgId) return `msg:${message.msgId}`;
  return (
    `evt:${message.fromUserName}:${message.createTime}:${message.event ?? ""}:` +
    `${message.eventKey ?? ""}`
  );
}

/** Hex string of n random bytes, via WebCrypto (works in the Workers runtime). */
function randomHex(n: number): string {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(n))).toString("hex");
}

/** Short commands answered synchronously (exact match after normalising). */
const SHORT_COMMANDS: readonly string[] = [
  "菜单",
  "点单",
  "订单",
  "营业时间",
  "地址",
  "关于",
  "帮助",
  "help",
];

function normalizeCommand(text: string): string {
  return text.trim().replace(/[。？?！!\s]+$/u, "").trim();
}

function orderUrl(publicBase: string): string {
  return `${publicBase}/order`;
}

function answerUrl(publicBase: string, token: string): string {
  return `${publicBase}/a/${token}`;
}

/**
 * Resolves the public base URL for links sent to customers: the
 * configured `shop.public_base_url` wins; otherwise the request's own
 * origin (correct when the Worker is reached on its public domain).
 */
export function resolvePublicBaseUrl(config: ShopConfig, request: Request): string {
  if (config.publicBaseUrl) return config.publicBaseUrl.replace(/\/+$/, "");
  return new URL(request.url).origin;
}

function shortReplyForCommand(command: string, config: ShopConfig, publicBase: string): string | null {
  const url = orderUrl(publicBase);
  switch (command) {
    case "菜单":
      return `菜单和点单都在这里：${url}`;
    case "点单":
    case "订单":
      return `点单请打开：${url}`;
    case "营业时间":
      return config.openingHours ? `营业时间：${config.openingHours}` : "营业时间暂未公布，请见店内公告。";
    case "地址":
      return config.address ? `地址：${config.address}` : "地址暂未公布。";
    case "关于":
    case "帮助":
    case "help":
      return (
        `你好，这里是${config.brandName}。回复「菜单」查看菜单点单，` +
        `回复「营业时间」查看营业时间，回复「地址」查看地址。点单请打开：${url}`
      );
    default:
      return null;
  }
}

function subscribeWelcome(config: ShopConfig, publicBase: string): string {
  return `欢迎关注${config.brandName}！点单请打开：${orderUrl(publicBase)}`;
}

function placeholderReply(publicBase: string, token: string): string {
  return `正在为你查阅 ☕ 完整回答稍后点此查看：${answerUrl(publicBase, token)}`;
}

/** True when a message takes the free-text long-answer path (DESIGN.md
 *  §4.2): a text message that is neither a short command nor 今日订单.
 *  The kill switch and daily caps are checked for exactly these
 *  messages, before any answer/task rows are written. */
export function isLongAnswerText(message: ParsedWechatMessage, content: string): boolean {
  if (message.msgType !== "text") return false;
  const command = normalizeCommand(content.trim());
  if (command === "今日订单") return false;
  return !(SHORT_COMMANDS as readonly string[]).includes(command);
}

interface ReplyPlan {
  /** Plaintext reply XML, or the literal "success" for no-reply deliveries. */
  replyBody: string;
  status: "replied" | "task_created" | "received";
  answer: AnswerInput | null;
  task: AiTaskInput | null;
}

function planReply(
  message: ParsedWechatMessage,
  content: string,
  config: ShopConfig,
  publicBase: string,
  openidHash: string,
  nowMs: number,
  /** "disabled" (kill switch) or "capped" (daily cap): the free-text
   *  branch replies politely and creates no answer/task rows. */
  blocked: "disabled" | "capped" | null = null,
): ReplyPlan {
  const replyXml = (text: string, createTimeSeconds: number): string =>
    buildReplyXml(message.fromUserName, message.toUserName, createTimeSeconds, text);

  // Events: subscribe gets a welcome + order link; everything else
  // (unsubscribe, menu clicks — no menu exists on a personal
  // subscription, 48001 — location, ...) is recorded, not replied to.
  if (message.msgType === "event") {
    if (message.event === "subscribe") {
      return {
        replyBody: replyXml(subscribeWelcome(config, publicBase), Math.floor(nowMs / 1000)),
        status: "replied",
        answer: null,
        task: null,
      };
    }
    return { replyBody: "success", status: "received", answer: null, task: null };
  }

  // Non-text messages: the shop only reads text (board parity).
  if (message.msgType !== "text") {
    return {
      replyBody: replyXml("目前只看得懂文字哦～", Math.floor(nowMs / 1000)),
      status: "replied",
      answer: null,
      task: null,
    };
  }

  const text = content.trim();
  // "今日订单" never returns order content in chat — staff order queries
  // belong to /admin (M3). Any sender gets the same pointer, nothing more.
  if (normalizeCommand(text) === "今日订单") {
    return {
      replyBody: replyXml("今日订单请在店内管理页查看。", Math.floor(nowMs / 1000)),
      status: "replied",
      answer: null,
      task: null,
    };
  }

  const command = normalizeCommand(text);
  if ((SHORT_COMMANDS as readonly string[]).includes(command)) {
    const reply = shortReplyForCommand(command, config, publicBase);
    if (reply !== null) {
      return {
        replyBody: replyXml(reply, Math.floor(nowMs / 1000)),
        status: "replied",
        answer: null,
        task: null,
      };
    }
  }

  // Free text: long-answer path (link mode B, DESIGN.md §4.2). A
  // blocked question (kill switch / daily cap) gets a polite reply
  // and creates no answer/task rows. Otherwise the answer is produced
  // in M6 — the inline attempt runs in handlePost after the batch,
  // and the queue consumer handles whatever the inline attempt does
  // not finish.
  if (blocked !== null) {
    return {
      replyBody: replyXml(blocked === "disabled" ? AI_PAUSED_REPLY : AI_CAP_REPLY, Math.floor(nowMs / 1000)),
      status: "replied",
      answer: null,
      task: null,
    };
  }
  const token = generateLookupTokenHex();
  const tokenHash = hashToken(token);
  const question = sanitizeStoredText(text);
  const answer: AnswerInput = {
    id: tokenHash,
    openid_hash: openidHash,
    question,
    token_hash: tokenHash,
    status: "pending",
    created_at: nowMs,
    expires_at: nowMs + ANSWER_TTL_MS,
  };
  const task: AiTaskInput = {
    task_id: randomHex(16),
    openid_hash: openidHash,
    question,
    answer_id: tokenHash,
    created_at: nowMs,
  };
  return {
    replyBody: replyXml(placeholderReply(publicBase, token), Math.floor(nowMs / 1000)),
    status: "task_created",
    answer,
    task,
  };
}

function encryptReply(
  replyBody: string,
  env: WechatEnv,
  key: Buffer,
  timestampSeconds: number,
): Response {
  const nonce = randomHex(8);
  const encrypt = encryptWechatMessage(replyBody, env.appid as string, key);
  const msgSignature = computeWechatSignature([
    env.token as string,
    String(timestampSeconds),
    nonce,
    encrypt,
  ]);
  return new Response(
    buildEncryptedReplyEnvelope(encrypt, msgSignature, String(timestampSeconds), nonce),
    { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } },
  );
}

function replayStoredReply(
  stored: { reply_body: string | null },
  env: WechatEnv,
  key: Buffer,
  nowMs: number,
): Response {
  if (stored.reply_body === "success" || stored.reply_body === null) {
    return textResponse("success");
  }
  return encryptReply(stored.reply_body, env, key, Math.floor(nowMs / 1000));
}

function configured(env: WechatEnv): env is { token: string; appid: string; encodingAesKey: string; openidHmacSecret: string } & WechatEnv {
  return Boolean(env.token && env.appid && env.encodingAesKey && env.openidHmacSecret);
}

/** GET /wechat — URL verification (echostr). */
async function handleGet(request: Request, env: WechatEnv, nowMs: number): Promise<Response> {
  if (!configured(env)) return textResponse("WeChat is not configured", 503);
  const url = new URL(request.url);
  const signature = url.searchParams.get("signature");
  const timestamp = url.searchParams.get("timestamp");
  const nonce = url.searchParams.get("nonce");
  const echostr = url.searchParams.get("echostr");
  if (!signature || !timestamp || !nonce || !echostr) {
    return textResponse("Missing signature, timestamp, nonce or echostr", 400);
  }
  const expected = computeWechatSignature([env.token, timestamp, nonce]);
  if (!signaturesEqual(expected, signature)) {
    return textResponse("Invalid signature", 403);
  }
  return textResponse(echostr);
}

/** POST /wechat — safe-mode callback: verify, decrypt, dedup, route. */
async function handlePost(
  request: Request,
  db: ShopDb,
  env: WechatEnv,
  opts: WechatHandlerOptions,
  nowMs: number,
): Promise<Response> {
  if (!configured(env)) return textResponse("WeChat is not configured", 503);
  const limiter = opts.limiter ?? globalWechatLimiter;
  if (!limiter.allow(clientIp(request), nowMs)) {
    return textResponse("Too many requests", 429);
  }

  const url = new URL(request.url);
  const msgSignature = url.searchParams.get("msg_signature");
  const timestamp = url.searchParams.get("timestamp");
  const nonce = url.searchParams.get("nonce");
  const encryptType = url.searchParams.get("encrypt_type");
  if (!msgSignature || !timestamp || !nonce) {
    return textResponse("Missing msg_signature, timestamp or nonce", 400);
  }
  const rawBody = await readRequestBodyCapped(request, MAX_BODY_BYTES);
  if (rawBody === null) {
    return textResponse("Request body is too large", 400);
  }
  // Plaintext mode is never accepted (DESIGN.md §4.4).
  const encrypt = parseEncryptEnvelope(rawBody);
  if (!encrypt || encryptType !== "aes") {
    return textResponse("Plaintext mode is not accepted", 400);
  }
  // Never accept a GET signature on POST: only msg_signature counts.
  const expected = computeWechatSignature([env.token, timestamp, nonce, encrypt]);
  if (!signaturesEqual(expected, msgSignature)) {
    return textResponse("Invalid msg_signature", 403);
  }

  let key: Buffer;
  try {
    key = decodeAesKey(env.encodingAesKey);
  } catch {
    return textResponse("Invalid EncodingAESKey", 500);
  }
  let decrypted: { xml: string; appid: string };
  try {
    decrypted = decryptWechatMessage(encrypt, key);
  } catch {
    return textResponse("Decryption failed", 400);
  }
  if (decrypted.appid !== env.appid) {
    return textResponse("AppID mismatch", 403);
  }
  let message: ParsedWechatMessage;
  try {
    message = parseWechatMessage(decrypted.xml);
  } catch {
    return textResponse("Invalid message XML", 400);
  }
  if (env.ghId && message.toUserName !== env.ghId) {
    return textResponse("ToUserName mismatch", 403);
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  if (nowSeconds - message.createTime > MESSAGE_MAX_AGE_SECONDS) {
    return textResponse("Stale message timestamp", 400);
  }

  const openidHash = hmacIdentifier(message.fromUserName, env.openidHmacSecret);
  const dedupKey = dedupKeyFor(message);
  const msgId = message.msgId ?? dedupKey;
  const storedContent =
    message.msgType === "text" ? sanitizeStoredText(message.content ?? "") : null;

  // Retry: rebuild and re-encrypt the SAME reply, write nothing.
  const existing = await db.getWxMessageByDedupKey(dedupKey);
  if (existing) {
    return replayStoredReply(existing, env, key, nowMs);
  }

  const config = await loadShopConfig(db);
  const publicBase = resolvePublicBaseUrl(config, request);

  // Kill switch applies only to the free-text long-answer path (M6)
  // and is checked before any answer/task rows are written. The
  // daily caps are NOT counted here (2026-12-24 audit): admission is
  // decided atomically inside insertWxMessageWithAnswer, so a
  // concurrent burst cannot pass a check-then-insert race.
  let blocked: "disabled" | "capped" | null = null;
  let provider: AiProvider | null = null;
  if (isLongAnswerText(message, message.content ?? "")) {
    if (!config.ai.enabled) {
      blocked = "disabled";
    } else {
      provider = opts.aiProvider ?? providerFromBinding(opts.aiBinding ?? null, config.ai);
    }
  }

  const plan = planReply(message, message.content ?? "", config, publicBase, openidHash, nowMs, blocked);
  const row: WxMessageInput = {
    msg_id: msgId,
    dedup_key: dedupKey,
    openid_hash: openidHash,
    msg_type: message.msgType,
    content: storedContent,
    answer_id: plan.answer ? plan.answer.id : null,
    reply_body: plan.replyBody,
    received_at: nowMs,
    status: plan.status,
  };
  // The capped reply, stored atomically by the DB when daily-cap
  // admission is refused, and sent to this caller either way.
  const cappedReplyBody = buildReplyXml(
    message.fromUserName,
    message.toUserName,
    nowSeconds,
    AI_CAP_REPLY,
  );
  let admitted = true;
  try {
    // ONE batch for the long-answer path (dedup + answer + task,
    // cap-conditional); a single insert for short replies/events.
    if (plan.answer) {
      admitted = await db.insertWxMessageWithAnswer(row, plan.answer, plan.task, {
        dayStartMs: shopDayStartMs(nowMs, config.timezone),
        perSenderDailyCap: config.ai.perSenderDailyCap,
        globalDailyCap: config.ai.dailyCap,
        cappedReplyBody,
      });
    } else {
      await db.insertWxMessage(row);
    }
  } catch (e) {
    if (e instanceof DbConflictError) {
      // Lost a race with an identical delivery: replay the stored reply.
      const raced = await db.getWxMessageByDedupKey(dedupKey);
      if (raced) return replayStoredReply(raced, env, key, nowMs);
    }
    throw e;
  }

  // Long-answer path (M6): try to generate inline first (~3s, DESIGN.md
  // §4.2). A fast answer is marked ready and replied with directly
  // (labelled as AI-generated); the stored reply is rewritten to the
  // same text so a WeChat retry replays it, not the placeholder. When
  // the inline attempt does not finish in time — or there is no
  // provider — the placeholder stands and the task goes to the queue.
  let replyBody = admitted ? plan.replyBody : cappedReplyBody;
  if (admitted && plan.answer && plan.task) {
    if (provider) {
      const inline = await tryInlineAnswer(db, config, provider, plan.task.question);
      if (inline !== null) {
        await db.finishAiAnswer(plan.answer.token_hash, { status: "ready", body: inline.body }, nowMs);
        replyBody = buildReplyXml(
          message.fromUserName,
          message.toUserName,
          nowSeconds,
          `${inline.body}\n${AI_GENERATED_LABEL}`,
        );
        await db.updateWxMessageReplyBody(dedupKey, replyBody).catch(() => undefined);
      } else {
        await sendAiTaskToQueue(opts.queue, plan.task);
      }
    } else {
      await sendAiTaskToQueue(opts.queue, plan.task);
    }
  }

  if (replyBody === "success") return textResponse("success");
  return encryptReply(replyBody, env, key, nowSeconds);
}

/** Sends one long-answer task to the queue (a no-op when no queue is
 *  configured). A send failure is logged, never fatal to the WeChat
 *  reply — the task stays pending and the cron sweep fails it if the
 *  queue message was truly lost. */
async function sendAiTaskToQueue(
  queue: QueueSender | null | undefined,
  task: AiTaskInput,
): Promise<void> {
  if (!queue) return;
  const body: AiQueueMessage = { task_id: task.task_id, answer_id: task.answer_id };
  try {
    await queue.send(body);
  } catch (e) {
    console.error("WeChat callback: failed to send AI task to queue:", e);
  }
}

/** One inline generation attempt (~3s). Returns the trimmed body on
 *  success, null on any failure (timeout, provider error, empty
 *  response, or a prompt that could not be built). The caller falls
 *  back to the placeholder + queue. */
async function tryInlineAnswer(
  db: ShopDb,
  config: ShopConfig,
  provider: AiProvider,
  question: string,
): Promise<{ body: string } | null> {
  let system: string;
  try {
    system = await buildSystemPrompt(db, config);
  } catch {
    return null;
  }
  try {
    const text = await withTimeout(
      (signal) => provider.generateText({ system, question, signal }),
      AI_INLINE_TIMEOUT_MS,
    );
    return { body: text.slice(0, MAX_ANSWER_BODY_CHARS) };
  } catch {
    return null;
  }
}

/** Main WeChat entry: GET verification + POST callback on /wechat. */
export async function handleWechatRequest(
  request: Request,
  db: ShopDb,
  env: WechatEnv,
  opts: WechatHandlerOptions = {},
): Promise<Response> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const method = request.method.toUpperCase();
  try {
    if (method === "GET") return await handleGet(request, env, nowMs);
    if (method === "POST") return await handlePost(request, db, env, opts, nowMs);
  } catch (e) {
    console.error("handleWechatRequest failed:", e);
    return textResponse("Internal error", 500);
  }
  return textResponse("Method not allowed", 405);
}

// --- Long-answer page (GET /a/:token, DESIGN.md §4.2) ----------------------

const ANSWER_TOKEN_RE = /^[0-9a-f]{32}$/;

/** Renders one answers row (pending / ready / failed); expired = 404. */
export async function handleAnswerPage(
  request: Request,
  db: ShopDb,
  opts: WechatHandlerOptions = {},
): Promise<Response> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const url = new URL(request.url);
  const token = url.pathname.replace(/^\/a\//, "");
  // Per-IP rate limit before any DB work (2026-12-24 audit).
  const limiter = opts.answerLimiter ?? globalAnswerLimiter;
  if (!limiter.allow(clientIp(request), nowMs)) {
    return new Response(renderErrorPage(DEFAULT_CONFIG, 429, "请求太频繁，请稍后再试"), {
      status: 429,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  }
  // Token shape before config load: malformed tokens cost no DB read.
  if (!ANSWER_TOKEN_RE.test(token)) {
    return new Response(renderErrorPage(DEFAULT_CONFIG, 404, "答案不存在或已过期"), {
      status: 404,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  }
  let config: ShopConfig = DEFAULT_CONFIG;
  try {
    config = await loadShopConfig(db);
  } catch {
    // Brand config is cosmetic here; a DB failure must not hide the answer.
  }
  const html = (body: string, status = 200, extraHead = ""): Response =>
    new Response(pageShell(config, "回答", body, extraHead), {
      status,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  let row: Awaited<ReturnType<ShopDb["getAnswerByTokenHash"]>>;
  try {
    row = await db.getAnswerByTokenHash(hashToken(token));
  } catch (e) {
    console.error("handleAnswerPage failed:", e);
    return new Response(renderErrorPage(config, 500, "服务器开小差了，请稍后再试"), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  }
  if (!row || row.expires_at <= nowMs) {
    return new Response(renderErrorPage(config, 404, "答案不存在或已过期"), {
      status: 404,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  }
  if (row.status === "pending") {
    return html(
      "<div class=\"center\"><h2>正在生成答案…</h2>" +
        `<p class=\"muted\">${row.question ? esc(row.question) : ""}</p>` +
        "<p>完整回答生成后会自动显示，请稍候。</p></div>",
      200,
      "<meta http-equiv=\"refresh\" content=\"10\">",
    );
  }
  if (row.status === "failed") {
    // Retry (POST-only, failed-only, capped) — the button posts to
    // /a/:token/retry, handled by handleAnswerRetry. When the retry
    // allowance is used up, the page says so instead of offering a
    // button nobody can press.
    const remaining = config.ai.maxRetriesPerAnswer - (row.retry_count ?? 0);
    const retryBlock =
      remaining > 0
        ? `<form method="post" action="/a/${token}/retry"><button type="submit">重新生成</button></form>` +
          `<p class="muted">还可以重试 ${remaining} 次。</p>`
        : `<p class="muted">重试次数已用完，请重新向公众号提问。</p>`;
    return html(
      "<div class=\"center\"><h2>答案生成失败</h2>" +
        retryBlock +
        "</div>",
      200,
    );
  }
  // Ready: show the stored body (escaped, line breaks kept), labelled
  // as AI-generated (DESIGN.md §9.1).
  await db.bumpAnswerViewCount(hashToken(token)).catch(() => undefined);
  const body = (row.body ?? "").split("\n").map((line) => esc(line)).join("<br>");
  return html(
    `<div><h2>回答</h2><p>${body}</p><p class="muted">${AI_GENERATED_LABEL}</p></div>` +
      (row.question ? `<p class=\"muted\">问题：${esc(row.question)}</p>` : ""),
    200,
  );
}

// --- Long-answer retry (POST /a/:token/retry, M6) --------------------------

/** POST /a/:token/retry — re-queues a failed answer. POST-only (a GET
 *  on this path is 405), failed-only, and capped at
 *  ai.max_retries_per_answer per answer. A successful retry resets the
 *  answer + task to pending and sends one queue message, then redirects
 *  (303) back to the /a/ page, which shows the generating state. */
export async function handleAnswerRetry(
  request: Request,
  db: ShopDb,
  opts: WechatHandlerOptions = {},
): Promise<Response> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const token = new URL(request.url).pathname.replace(/^\/a\//, "").replace(/\/retry$/, "");
  // Per-IP rate limit before any DB work (2026-12-24 audit).
  const limiter = opts.answerLimiter ?? globalAnswerLimiter;
  if (!limiter.allow(clientIp(request), nowMs)) {
    return new Response(renderErrorPage(DEFAULT_CONFIG, 429, "请求太频繁，请稍后再试"), {
      status: 429,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  }
  if (request.method.toUpperCase() !== "POST") {
    return new Response(renderErrorPage(DEFAULT_CONFIG, 405, "请使用重新生成按钮重试"), {
      status: 405,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  }
  // Token shape before config load: malformed tokens cost no DB read.
  if (!ANSWER_TOKEN_RE.test(token)) {
    return new Response(renderErrorPage(DEFAULT_CONFIG, 404, "答案不存在或已过期"), {
      status: 404,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  }
  let config: ShopConfig = DEFAULT_CONFIG;
  try {
    config = await loadShopConfig(db);
  } catch {
    // Config is cosmetic for the error pages; a DB failure must not
    // hide the retry outcome below (the row reads will fail instead).
  }
  const error = (status: number, message: string): Response =>
    new Response(renderErrorPage(config, status, message), {
      status,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  let row: Awaited<ReturnType<ShopDb["getAnswerByTokenHash"]>>;
  try {
    row = await db.getAnswerByTokenHash(hashToken(token));
  } catch (e) {
    console.error("handleAnswerRetry failed:", e);
    return error(500, "服务器开小差了，请稍后再试");
  }
  if (!row || row.expires_at <= nowMs) {
    return error(404, "答案不存在或已过期");
  }
  if (row.status !== "failed") {
    return error(409, "该答案当前不可重试");
  }
  if ((row.retry_count ?? 0) >= config.ai.maxRetriesPerAnswer) {
    return error(409, "重试次数已用完，请重新向公众号提问");
  }
  if (!config.ai.enabled) {
    return error(409, "AI 回答已暂停，无法重试");
  }
  const task = await db.getAiTaskByAnswerId(row.token_hash).catch(() => null);
  if (!task) {
    return error(409, "该答案当前不可重试");
  }
  // Atomic claim (2026-12-24 audit): only the request that flips the
  // answer out of 'failed' under the cap enqueues a generation; a
  // concurrent duplicate gets the same 409 as a non-failed answer.
  const claimed = await db.resetAnswerForRetry(row.token_hash, nowMs, config.ai.maxRetriesPerAnswer);
  if (!claimed) {
    return error(409, "该答案当前不可重试");
  }
  await sendAiTaskToQueue(opts.queue, task);
  return new Response(null, {
    status: 303,
    headers: { location: `/a/${token}` },
  });
}

/** Dispatcher for /a/*: GET /a/:token renders the answer page, POST
 *  /a/:token/retry retries a failed answer, anything else is 405. */
export async function handleAnswerRequest(
  request: Request,
  db: ShopDb,
  opts: WechatHandlerOptions = {},
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path.endsWith("/retry")) return handleAnswerRetry(request, db, opts);
  if (request.method.toUpperCase() === "GET") return handleAnswerPage(request, db, opts);
  return new Response(renderErrorPage(DEFAULT_CONFIG, 405, "方法不允许"), {
    status: 405,
    headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
  });
}
