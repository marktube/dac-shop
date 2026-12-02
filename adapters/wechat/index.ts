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
  type AiTaskInput,
  type AnswerInput,
  type ShopDb,
  type WxMessageInput,
} from "../web/db.ts";
import { esc, pageShell, renderErrorPage } from "../web/render.ts";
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
  token?: string;
  appid?: string;
  encodingAesKey?: string;
  /** Optional official-account original ID (gh_xxx). Enforced only when set. */
  ghId?: string;
  /** Secret for HMAC(openid). Required — openids are never stored raw. */
  openidHmacSecret?: string;
}

export interface WechatHandlerOptions {
  now?: () => number;
  /** Overrides the module-level 60/min limiter (tests inject a fresh one). */
  limiter?: RequestRateLimiter;
}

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

/** Best-effort per-IP request counter (per-isolate memory). */
export class RequestRateLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>();
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max: number = RATE_LIMIT_MAX, windowMs: number = RATE_LIMIT_WINDOW_MS) {
    this.max = max;
    this.windowMs = windowMs;
  }

  /** True when this request is within the allowance (and counted). */
  allow(key: string, nowMs: number): boolean {
    const entry = this.hits.get(key);
    if (!entry || nowMs - entry.windowStart >= this.windowMs) {
      this.hits.set(key, { count: 1, windowStart: nowMs });
      return true;
    }
    if (entry.count >= this.max) return false;
    entry.count += 1;
    return true;
  }
}

const globalWechatLimiter = new RequestRateLimiter();

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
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

  // Free text: long-answer path (link mode B, DESIGN.md §4.2). The
  // answer itself is produced in M6 — M4 writes the pending row + task
  // and replies with the placeholder + link immediately.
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

function configured(env: WechatEnv): env is Required<Pick<WechatEnv, "token" | "appid" | "encodingAesKey" | "openidHmacSecret">> & WechatEnv {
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
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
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
  const plan = planReply(message, message.content ?? "", config, publicBase, openidHash, nowMs);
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
  try {
    // ONE batch for the long-answer path (dedup + answer + task);
    // a single insert for short replies and no-reply events.
    if (plan.answer) {
      await db.insertWxMessageWithAnswer(row, plan.answer, plan.task);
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

  if (plan.replyBody === "success") return textResponse("success");
  return encryptReply(plan.replyBody, env, key, nowSeconds);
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

  if (!ANSWER_TOKEN_RE.test(token)) {
    return new Response(renderErrorPage(config, 404, "答案不存在或已过期"), {
      status: 404,
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
    });
  }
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
    // Retry (POST-only, failed-only, capped) lands in M6 with the Queue
    // consumer; M4 only shows the failure and points back to the account.
    return html(
      "<div class=\"center\"><h2>答案生成失败</h2>" +
        "<p>请重新向公众号提问。</p></div>",
      200,
    );
  }
  // Ready: show the stored body (escaped, line breaks kept).
  await db.bumpAnswerViewCount(hashToken(token)).catch(() => undefined);
  const body = (row.body ?? "").split("\n").map((line) => esc(line)).join("<br>");
  return html(
    `<div><h2>回答</h2><p>${body}</p></div>` +
      (row.question ? `<p class=\"muted\">问题：${esc(row.question)}</p>` : ""),
    200,
  );
}
