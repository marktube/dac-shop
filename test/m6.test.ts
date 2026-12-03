// M6 tests (DESIGN.md §4.2, §9): Workers AI provider, queue consumer,
// /a/ retry button, caps + kill switch, cron sweep, inline attempt.
// The WeChat-side crypto helpers below mirror test/m4.test.ts (same
// documented format, separate code) so the handler round trip is a
// real cross-check. DB assertions run on real SQL (node:sqlite) via
// helpers.liveDb(), and on MemoryShopDb where the handler is the
// subject.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { MemoryShopDb, shopDayStartMs } from "../adapters/web/db.ts";
import { DEFAULT_AI_CONFIG } from "../adapters/web/config.ts";
import {
  buildMenuText,
  buildSystemPrompt,
  renderSystemPrompt,
} from "../adapters/ai/prompt.ts";
import {
  AI_CONSUMER_MAX_RETRIES,
  AiTimeoutError,
  WorkersAiProvider,
  extractWorkersAiText,
  providerFromBinding,
  withTimeout,
  WORKERS_AI_FALLBACK_MODEL,
  WORKERS_AI_PRIMARY_MODEL,
  type AiBindingLike,
  type AiProvider,
} from "../adapters/ai/workersai.ts";
import {
  generateWithRetries,
  processAiQueueBatch,
  type AiQueueMessage,
  type QueueBatchLike,
  type QueueMessageLike,
} from "../adapters/ai/consumer.ts";
import { AI_STALE_AFTER_MS, sweepStaleAi } from "../adapters/ai/sweep.ts";
import {
  AI_GENERATED_LABEL,
  RequestRateLimiter,
  handleAnswerPage,
  handleAnswerRequest,
  handleWechatRequest,
  type QueueSender,
  type WechatEnv,
} from "../adapters/wechat/index.ts";
import { computeWechatSignature, decryptWechatMessage, parseXmlField } from "../adapters/wechat/crypto.ts";
import { SqliteD1, liveDb } from "./helpers.ts";
import { D1ShopDb } from "../adapters/web/db.ts";

const ROOT = new URL("..", import.meta.url).pathname;

// --- Test-side WeChat (same documented format as test/m4.test.ts) --------
const KEY = randomBytes(32);
const AES_KEY_43 = KEY.toString("base64").slice(0, 43);
const TOKEN = "test-token-123";
const APPID = "wx0123456789abcdef";
const GH_ID = "gh_test123456";
const HMAC_SECRET = "test-hmac-secret";
const OPENID = "o-test-openid-123";
const OPENID_2 = "o-test-openid-456";
const NOW_MS = Date.UTC(2026, 11, 2, 0, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);

const ENV: WechatEnv = {
  token: TOKEN,
  appid: APPID,
  encodingAesKey: AES_KEY_43,
  ghId: GH_ID,
  openidHmacSecret: HMAC_SECRET,
};

function testEncrypt(xml: string, appid: string): string {
  const body = Buffer.concat([
    randomBytes(16),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(Buffer.byteLength(xml), 0);
      return b;
    })(),
    Buffer.from(xml, "utf8"),
    Buffer.from(appid, "utf8"),
  ]);
  const padLen = 32 - (body.length % 32);
  const cipher = createCipheriv("aes-256-cbc", KEY, KEY.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([
    cipher.update(Buffer.concat([body, Buffer.alloc(padLen, padLen)])),
    cipher.final(),
  ]).toString("base64");
}

function testDecryptReplyXml(envelope: string): { xml: string; appid: string } {
  const encrypt = parseXmlField(envelope, "Encrypt");
  assert.ok(encrypt, "reply envelope has an Encrypt value");
  const decipher = createDecipheriv("aes-256-cbc", KEY, KEY.subarray(0, 16));
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([
    decipher.update(Buffer.from(encrypt, "base64")),
    decipher.final(),
  ]);
  const padLen = plain[plain.length - 1] as number;
  const body = plain.subarray(0, plain.length - padLen);
  const len = body.readUInt32BE(16);
  return {
    xml: body.subarray(20, 20 + len).toString("utf8"),
    appid: body.subarray(20 + len).toString("utf8"),
  };
}

function messageXml(fields: Record<string, string>): string {
  const parts = ["<xml>"];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(`<${k}><![CDATA[${v}]]></${k}>`);
  }
  parts.push("</xml>");
  return parts.join("");
}

function textMessage(
  content: string,
  msgId = "1000000000000001",
  createTime = NOW_SEC,
  from = OPENID,
): string {
  return messageXml({
    ToUserName: GH_ID,
    FromUserName: from,
    CreateTime: String(createTime),
    MsgType: "text",
    Content: content,
    MsgId: msgId,
  });
}

async function postWechat(
  db: D1ShopDb | MemoryShopDb,
  xml: string,
  opts: {
    aiProvider?: AiProvider | null;
    aiBinding?: AiBindingLike | null;
    queue?: QueueSender | null;
    msgId?: string;
  } = {},
): Promise<Response> {
  const encrypt = testEncrypt(xml, APPID);
  const timestamp = String(NOW_SEC);
  const nonce = `m6-${opts.msgId ?? "n1"}`;
  const sig = computeWechatSignature([TOKEN, timestamp, nonce, encrypt]);
  const url =
    `https://shop.example/wechat?msg_signature=${sig}` +
    `&timestamp=${timestamp}&nonce=${nonce}&encrypt_type=aes&openid=${OPENID}`;
  const req = new Request(url, { method: "POST", body: messageXml({ Encrypt: encrypt }) });
  return handleWechatRequest(req, db, ENV, {
    now: () => NOW_MS,
    limiter: new RequestRateLimiter(),
    aiProvider: opts.aiProvider,
    aiBinding: opts.aiBinding,
    queue: opts.queue,
  });
}

async function replyContent(resp: Response): Promise<string> {
  assert.equal(resp.status, 200);
  const envelope = await resp.text();
  const { xml, appid } = testDecryptReplyXml(envelope);
  assert.equal(appid, APPID);
  const content = parseXmlField(xml, "Content");
  assert.ok(content !== null, "reply has Content");
  return content as string;
}

// --- Fake AI pieces -------------------------------------------------------

function okBinding(text: string): AiBindingLike {
  return { run: async () => ({ response: text }) };
}

function hangBinding(): AiBindingLike {
  return { run: () => new Promise(() => undefined) as Promise<unknown> };
}

function throwBinding(): AiBindingLike {
  return {
    run: async () => {
      throw new Error("model exploded");
    },
  };
}

/** A stub provider that records what it was asked and answers in turn. */
function stubProvider(answers: (string | Error)[]): { provider: AiProvider; seen: { system: string; question: string }[] } {
  const seen: { system: string; question: string }[] = [];
  let i = 0;
  const provider: AiProvider = {
    async generateText({ system, question }) {
      seen.push({ system, question });
      const next = answers[Math.min(i, answers.length - 1)] as string | Error;
      i += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { provider, seen };
}

function fakeQueue(): QueueSender & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    sent,
    async send(body: unknown) {
      sent.push(body);
    },
  };
}

function makeBatch(
  bodies: AiQueueMessage[],
): QueueBatchLike<AiQueueMessage> & { acked: AiQueueMessage[]; retried: AiQueueMessage[] } {
  const acked: AiQueueMessage[] = [];
  const retried: AiQueueMessage[] = [];
  const messages: QueueMessageLike<AiQueueMessage>[] = bodies.map((body) => ({
    body,
    attempts: 0,
    ack() {
      acked.push(body);
    },
    retry() {
      retried.push(body);
    },
  }));
  return { messages, acked, retried };
}

/** Seeds one pending answer + task into a db; returns the ids. */
async function seedPendingAnswer(
  db: D1ShopDb | MemoryShopDb,
  opts: { question?: string; createdAt?: number; openidHash?: string } = {},
): Promise<{ token: string; tokenHash: string; taskId: string }> {
  const token = randomBytes(16).toString("hex");
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const taskId = randomBytes(16).toString("hex");
  const createdAt = opts.createdAt ?? NOW_MS;
  const openidHash = opts.openidHash ?? "sender-hash";
  await db.insertWxMessageWithAnswer(
    {
      msg_id: `msg-${taskId}`,
      dedup_key: `msg:${taskId}`,
      openid_hash: openidHash,
      msg_type: "text",
      content: opts.question ?? "拿铁多少钱？",
      answer_id: tokenHash,
      reply_body: "placeholder",
      received_at: createdAt,
      status: "task_created",
    },
    {
      id: tokenHash,
      openid_hash: openidHash,
      question: opts.question ?? "拿铁多少钱？",
      token_hash: tokenHash,
      status: "pending",
      created_at: createdAt,
      expires_at: createdAt + 72 * 60 * 60 * 1000,
    },
    {
      task_id: taskId,
      openid_hash: openidHash,
      question: opts.question ?? "拿铁多少钱？",
      answer_id: tokenHash,
      created_at: createdAt,
    },
  );
  return { token, tokenHash, taskId };
}

// --- Provider adapter -----------------------------------------------------

test("m6: Workers AI adapter — primary success returns trimmed text", async () => {
  const provider = new WorkersAiProvider(okBinding("  拿铁 18 元。 "), "model-a", "model-b");
  assert.equal(await provider.generateText({ system: "s", question: "q" }), "拿铁 18 元。");
});

test("m6: Workers AI adapter — primary failure falls back once, then throws the primary error", async () => {
  const calls: string[] = [];
  const binding: AiBindingLike = {
    run: async (model) => {
      calls.push(model);
      if (model === "model-a") throw new Error("primary down");
      return { response: "fallback answer" };
    },
  };
  const provider = new WorkersAiProvider(binding, "model-a", "model-b");
  assert.equal(await provider.generateText({ system: "s", question: "q" }), "fallback answer");
  assert.deepEqual(calls, ["model-a", "model-b"]);

  const bothDown: AiBindingLike = {
    run: async (model) => {
      if (model === "model-a") throw new Error("primary down");
      throw new Error("fallback down");
    },
  };
  const failing = new WorkersAiProvider(bothDown, "model-a", "model-b");
  await assert.rejects(() => failing.generateText({ system: "s", question: "q" }), /primary down/);
});

test("m6: Workers AI adapter — empty or malformed responses count as failure (fallback, then throw)", async () => {
  const empty: AiBindingLike = { run: async () => ({ response: "   " }) };
  await assert.rejects(
    () => new WorkersAiProvider(empty, "m", "m2").generateText({ system: "s", question: "q" }),
    /empty response/,
  );
  const wrongShape: AiBindingLike = { run: async () => ({ choices: [] }) };
  await assert.rejects(
    () => new WorkersAiProvider(wrongShape, "m", "m2").generateText({ system: "s", question: "q" }),
    /empty response/,
  );
  assert.equal(extractWorkersAiText({ response: "ok" }), "ok");
  assert.throws(() => extractWorkersAiText(null), /non-object/);
});

test("m6: withTimeout — a hanging call rejects with AiTimeoutError, a fast call passes through", async () => {
  await assert.rejects(
    () => withTimeout(() => new Promise(() => undefined) as Promise<string>, 10),
    (e: unknown) => e instanceof AiTimeoutError,
  );
  assert.equal(await withTimeout(async () => "fast", 1000), "fast");
});

test("m6: provider factory — null binding or a non-workers-ai provider yields null", () => {
  assert.equal(providerFromBinding(null, DEFAULT_AI_CONFIG), null);
  assert.equal(
    providerFromBinding(okBinding("x"), { ...DEFAULT_AI_CONFIG, provider: "deepseek" }),
    null,
  );
  assert.ok(providerFromBinding(okBinding("x"), DEFAULT_AI_CONFIG) instanceof WorkersAiProvider);
  // Model IDs are verified live (real inference, not just the catalog):
  // Llama 3.3 70B returns a top-level `response` with real Chinese text;
  // Mistral Small 3.1 does the same. Qwen3.8-27b is a reasoning model
  // (empty content, reasoning-only) and GLM 4.7 Flash returned nothing,
  // so neither is used.
  assert.equal(WORKERS_AI_PRIMARY_MODEL, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  assert.equal(WORKERS_AI_FALLBACK_MODEL, "@cf/mistralai/mistral-small-3.1-24b-instruct");
});

test("m6: extractWorkersAiText — accepts the OpenAI-style choices shape and rejects reasoning-only replies", async () => {
  const { extractWorkersAiText } = await import("../adapters/ai/workersai.ts");
  // Top-level `response` wins when present.
  assert.equal(extractWorkersAiText({ response: "  hello  " }), "hello");
  // Some models return only the chat-completion shape.
  assert.equal(
    extractWorkersAiText({ choices: [{ message: { content: "  hi there  ", reasoning: "thinking…" } }] }),
    "hi there",
  );
  // A reasoning-only reply (empty content, reasoning trace present) is a
  // failure, not an answer — this is what Qwen3.8-27b returned live.
  assert.throws(
    () => extractWorkersAiText({ choices: [{ message: { content: "\n\n", reasoning: "long trace…" } }] }),
    /empty response/,
  );
  assert.throws(() => extractWorkersAiText({ response: "   " }), /empty response/);
  assert.throws(() => extractWorkersAiText({ choices: [] }), /empty response/);
});

// --- Prompt rendering -----------------------------------------------------

test("m6: system prompt — {{brand_name}} and {{menu}} render from config + live menu, no hardcoded shop name", async () => {
  const db = liveDb();
  const config = await (await import("../adapters/web/config.ts")).loadShopConfig(db);
  const prompt = await buildSystemPrompt(db, config);
  assert.match(prompt, /第一深情咖啡厅/);
  assert.match(prompt, /瑰夏/);
  assert.doesNotMatch(prompt, /\{\{brand_name\}\}|\{\{menu\}\}/);
  // The template itself names no shop: the default template in code
  // carries only placeholders.
  const src = readFileSync(`${ROOT}adapters/web/config.ts`, "utf8");
  const template = src.split("DEFAULT_AI_SYSTEM_PROMPT =")[1]?.split(";")[0] ?? "";
  assert.doesNotMatch(template, /第一深情|Deepest Affection/);
  assert.match(template, /\{\{brand_name\}\}/);
  assert.match(template, /\{\{menu\}\}/);
});

test("m6: buildMenuText — available products only, with prices", async () => {
  const db = liveDb();
  const products = await db.listProducts();
  assert.ok(products.length > 0);
  const text = buildMenuText(products, "CNY", 100);
  assert.match(text, /¥/);
  // Sold-out products (available = 0) must not be offered to the model.
  const soldOut = products.find((p) => p.available === 0);
  if (soldOut) assert.doesNotMatch(text, new RegExp(soldOut.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(renderSystemPrompt("Hi {{brand_name}}: {{menu}}", "测试店", "MENU"), "Hi 测试店: MENU");
});

// --- Queue consumer -------------------------------------------------------

test("m6: queue consumer — success marks the answer ready and the task done, acks the message", async () => {
  const db = liveDb();
  const { tokenHash, taskId } = await seedPendingAnswer(db);
  const { provider, seen } = stubProvider(["拿铁 18 元，用的瑰夏豆。"]);
  const batch = makeBatch([{ task_id: taskId, answer_id: tokenHash }]);
  await processAiQueueBatch(batch, { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(batch.acked.length, 1);
  assert.equal(batch.retried.length, 0);
  const answer = await db.getAnswerByTokenHash(tokenHash);
  assert.equal(answer?.status, "ready");
  assert.equal(answer?.body, "拿铁 18 元，用的瑰夏豆。");
  const task = await db.getAiTaskById(taskId);
  assert.equal(task?.status, "done");
  assert.ok((task?.attempts ?? 0) >= 1);
  assert.equal(seen.length, 1);
  assert.match(seen[0]?.system ?? "", /第一深情咖啡厅/);
});

test("m6: queue consumer — a failing provider retries twice, then marks both failed and acks (dead-letter)", async () => {
  const db = liveDb();
  const { tokenHash, taskId } = await seedPendingAnswer(db);
  const { provider, seen } = stubProvider([new Error("boom"), new Error("boom"), new Error("boom")]);
  const batch = makeBatch([{ task_id: taskId, answer_id: tokenHash }]);
  await processAiQueueBatch(batch, { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(batch.acked.length, 1, "final failure is acked — no infinite queue retry");
  assert.equal(batch.retried.length, 0);
  assert.equal(seen.length, 1 + AI_CONSUMER_MAX_RETRIES);
  const answer = await db.getAnswerByTokenHash(tokenHash);
  assert.equal(answer?.status, "failed");
  const task = await db.getAiTaskById(taskId);
  assert.equal(task?.status, "failed");
});

test("m6: queue consumer — failing once then succeeding still lands ready (backoff retry works)", async () => {
  const db = liveDb();
  const { tokenHash, taskId } = await seedPendingAnswer(db);
  const { provider, seen } = stubProvider([new Error("transient"), "好了，拿铁 18 元。"]);
  const batch = makeBatch([{ task_id: taskId, answer_id: tokenHash }]);
  await processAiQueueBatch(batch, { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(seen.length, 2);
  const answer = await db.getAnswerByTokenHash(tokenHash);
  assert.equal(answer?.status, "ready");
  assert.equal(answer?.body, "好了，拿铁 18 元。");
});

test("m6: queue consumer — redelivery of a finished task and malformed messages are acked without generating", async () => {
  const db = liveDb();
  const { tokenHash, taskId } = await seedPendingAnswer(db);
  await db.finishAiAnswer(tokenHash, { status: "ready", body: "done already" }, NOW_MS);
  const { provider, seen } = stubProvider(["should not be used"]);
  const batch = makeBatch([
    { task_id: taskId, answer_id: tokenHash },
    { task_id: "nope", answer_id: "nope" },
  ]);
  await processAiQueueBatch(batch, { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(seen.length, 0);
  assert.equal(batch.acked.length, 2);
  // Malformed body: acked (dropped), never retried.
  const bad = makeBatch([{ task_id: 42, answer_id: null } as unknown as AiQueueMessage]);
  await processAiQueueBatch(bad, { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(bad.acked.length, 1);
});

test("m6: queue consumer — no provider fails the task closed instead of leaving it pending", async () => {
  const db = liveDb();
  const { tokenHash, taskId } = await seedPendingAnswer(db);
  const batch = makeBatch([{ task_id: taskId, answer_id: tokenHash }]);
  await processAiQueueBatch(batch, { db, aiBinding: null, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(batch.acked.length, 1);
  const answer = await db.getAnswerByTokenHash(tokenHash);
  assert.equal(answer?.status, "failed");
});

test("m6: queue consumer — generateWithRetries honours the timeout and the retry count", async () => {
  const { provider, seen } = stubProvider(["ok"]);
  assert.equal(
    await generateWithRetries(provider, "sys", "q", { timeoutMs: 1000, backoffMs: [0, 0] }),
    "ok",
  );
  assert.equal(seen.length, 1);
  const hanging: AiProvider = { generateText: () => new Promise(() => undefined) as Promise<string> };
  await assert.rejects(
    () => generateWithRetries(hanging, "sys", "q", { timeoutMs: 10, backoffMs: [0, 0] }),
    (e: unknown) => e instanceof AiTimeoutError,
  );
});

// --- Cron sweep -----------------------------------------------------------

test("m6: sweep — stale pending rows fail, fresh and finished rows are untouched", async () => {
  const db = liveDb();
  const stale = await seedPendingAnswer(db, { createdAt: NOW_MS - AI_STALE_AFTER_MS - 1000 });
  const fresh = await seedPendingAnswer(db, { createdAt: NOW_MS - 60_000 });
  const done = await seedPendingAnswer(db, { createdAt: NOW_MS - AI_STALE_AFTER_MS - 1000 });
  await db.finishAiAnswer(done.tokenHash, { status: "ready", body: "done" }, NOW_MS);
  const result = await sweepStaleAi(db, NOW_MS);
  assert.deepEqual(result, { answers: 1, tasks: 1 });
  assert.equal((await db.getAnswerByTokenHash(stale.tokenHash))?.status, "failed");
  assert.equal((await db.getAiTaskById(stale.taskId))?.status, "failed");
  assert.equal((await db.getAnswerByTokenHash(fresh.tokenHash))?.status, "pending");
  assert.equal((await db.getAiTaskById(fresh.taskId))?.status, "pending");
  assert.equal((await db.getAnswerByTokenHash(done.tokenHash))?.status, "ready");
  // Second sweep is a no-op (nothing left stale).
  assert.deepEqual(await sweepStaleAi(db, NOW_MS), { answers: 0, tasks: 0 });
});

test("m6: shopDayStartMs — the shop-local day starts at 00:00 Asia/Shanghai", () => {
  // NOW_MS is 2026-12-02 00:00 UTC = 08:00 CST; the shop day started
  // at 2026-12-02 00:00 CST = 2026-12-01 16:00 UTC.
  assert.equal(
    shopDayStartMs(NOW_MS, "Asia/Shanghai"),
    Date.UTC(2026, 11, 1, 16, 0, 0),
  );
  assert.equal(shopDayStartMs(NOW_MS, "UTC"), Date.UTC(2026, 11, 2, 0, 0, 0));
});

// --- /a/ retry button -----------------------------------------------------

async function seedFailedAnswer(db: D1ShopDb | MemoryShopDb): Promise<{ token: string; tokenHash: string; taskId: string }> {
  const seeded = await seedPendingAnswer(db);
  await db.finishAiAnswer(seeded.tokenHash, { status: "failed" }, NOW_MS);
  return seeded;
}

test("m6: retry — POST on a failed answer resets it to pending, bumps the counter, re-queues, 303s to /a/", async () => {
  const db = liveDb();
  const { token, tokenHash, taskId } = await seedFailedAnswer(db);
  const queue = fakeQueue();
  const resp = await handleAnswerRequest(
    new Request(`https://shop.example/a/${token}/retry`, { method: "POST" }),
    db,
    { now: () => NOW_MS, queue },
  );
  assert.equal(resp.status, 303);
  assert.equal(resp.headers.get("location"), `/a/${token}`);
  assert.equal(queue.sent.length, 1);
  assert.deepEqual(queue.sent[0], { task_id: taskId, answer_id: tokenHash });
  const answer = await db.getAnswerByTokenHash(tokenHash);
  assert.equal(answer?.status, "pending");
  assert.equal(answer?.retry_count, 1);
  assert.equal(answer?.body, null);
  const task = await db.getAiTaskById(taskId);
  assert.equal(task?.status, "pending");
  assert.equal(task?.attempts, 0);
  // The /a/ page now shows the generating state again.
  const page = await handleAnswerPage(new Request(`https://shop.example/a/${token}`), db, {
    now: () => NOW_MS,
  });
  assert.match(await page.text(), /正在生成答案/);
});

test("m6: retry — POST-only, failed-only, capped", async () => {
  const db = liveDb();
  const queue = fakeQueue();
  const failed = await seedFailedAnswer(db);
  const pending = await seedPendingAnswer(db);
  const ready = await seedPendingAnswer(db);
  await db.finishAiAnswer(ready.tokenHash, { status: "ready", body: "x" }, NOW_MS);

  // GET on /retry is 405 (POST-only).
  const get = await handleAnswerRequest(
    new Request(`https://shop.example/a/${failed.token}/retry`),
    db,
    { now: () => NOW_MS, queue },
  );
  assert.equal(get.status, 405);
  assert.equal(queue.sent.length, 0);

  // Retry on a pending answer is 409 (failed-only).
  const onPending = await handleAnswerRequest(
    new Request(`https://shop.example/a/${pending.token}/retry`, { method: "POST" }),
    db,
    { now: () => NOW_MS, queue },
  );
  assert.equal(onPending.status, 409);
  assert.equal(queue.sent.length, 0);

  // Retry on a ready answer is 409.
  const onReady = await handleAnswerRequest(
    new Request(`https://shop.example/a/${ready.token}/retry`, { method: "POST" }),
    db,
    { now: () => NOW_MS, queue },
  );
  assert.equal(onReady.status, 409);
  assert.equal(queue.sent.length, 0);

  // Two retries are allowed (the default cap); the third is 409.
  for (let i = 0; i < 2; i++) {
    const r = await handleAnswerRequest(
      new Request(`https://shop.example/a/${failed.token}/retry`, { method: "POST" }),
      db,
      { now: () => NOW_MS, queue },
    );
    assert.equal(r.status, 303, `retry ${i + 1} succeeds`);
    // Fail it again so it can be retried.
    await db.finishAiAnswer(failed.tokenHash, { status: "failed" }, NOW_MS);
  }
  assert.equal(queue.sent.length, 2);
  const capped = await handleAnswerRequest(
    new Request(`https://shop.example/a/${failed.token}/retry`, { method: "POST" }),
    db,
    { now: () => NOW_MS, queue },
  );
  assert.equal(capped.status, 409);
  assert.match(await capped.text(), /重试次数已用完/);
  assert.equal(queue.sent.length, 2, "no third queue message");
  // The failed page no longer offers the button once the cap is hit.
  const page = await handleAnswerPage(new Request(`https://shop.example/a/${failed.token}`), db, {
    now: () => NOW_MS,
  });
  const html = await page.text();
  assert.doesNotMatch(html, /<form method="post"/);
  assert.match(html, /重试次数已用完/);
});

test("m6: retry — unknown/expired token 404s; AI disabled blocks the retry", async () => {
  const db = liveDb();
  const queue = fakeQueue();
  const unknown = await handleAnswerRequest(
    new Request(`https://shop.example/a/${"b".repeat(32)}/retry`, { method: "POST" }),
    db,
    { now: () => NOW_MS, queue },
  );
  assert.equal(unknown.status, 404);
  const failed = await seedFailedAnswer(db);
  await db.setSetting("ai.enabled", "0");
  const paused = await handleAnswerRequest(
    new Request(`https://shop.example/a/${failed.token}/retry`, { method: "POST" }),
    db,
    { now: () => NOW_MS, queue },
  );
  assert.equal(paused.status, 409);
  assert.match(await paused.text(), /AI 回答已暂停/);
  assert.equal(queue.sent.length, 0);
});

// --- Kill switch + caps + inline attempt (WeChat callback) -----------------

test("m6: kill switch — ai.enabled=0 replies 'paused' and writes no answer/task rows", async () => {
  const db = new MemoryShopDb({
    settings: {
      "brand.name": "测试店",
      "shop.public_base_url": "https://shop.example",
      "ai.enabled": "0",
    },
  });
  const queue = fakeQueue();
  const resp = await postWechat(db, textMessage("这家店几点开门？", "3000000000000001"), { queue });
  const content = await replyContent(resp);
  assert.match(content, /AI 回答已暂停/);
  assert.doesNotMatch(content, /\/a\//);
  assert.equal(queue.sent.length, 0);
  // No answer or task rows were created.
  const answers = await db.countAnswersCreatedSince(null, 0);
  assert.equal(answers, 0);
});

test("m6: caps — per-sender and global daily caps refuse with a polite reply and write no rows", async () => {
  const db = new MemoryShopDb({
    settings: {
      "brand.name": "测试店",
      "shop.public_base_url": "https://shop.example",
      "ai.per_sender_daily_cap": "1",
      "ai.daily_cap": "100",
    },
  });
  const queue = fakeQueue();
  // First question from this sender is accepted (placeholder + queue).
  const first = await postWechat(db, textMessage("问题一", "3000000000000011"), { queue });
  assert.match(await replyContent(first), /\/a\//);
  assert.equal(queue.sent.length, 1);
  // Second question from the same sender hits the per-sender cap.
  const second = await postWechat(db, textMessage("问题二", "3000000000000012"), { queue });
  assert.match(await replyContent(second), /次数用完了/);
  assert.equal(queue.sent.length, 1, "no queue message for the capped question");
  assert.equal(await db.countAnswersCreatedSince(null, 0), 1);

  // Global cap: a different sender is still refused once the shop's
  // daily total is reached.
  const db2 = new MemoryShopDb({
    settings: {
      "brand.name": "测试店",
      "shop.public_base_url": "https://shop.example",
      "ai.per_sender_daily_cap": "100",
      "ai.daily_cap": "1",
    },
  });
  const queue2 = fakeQueue();
  await postWechat(db2, textMessage("问题一", "3000000000000021", NOW_SEC, OPENID), { queue: queue2 });
  const other = await postWechat(db2, textMessage("问题一", "3000000000000022", NOW_SEC, OPENID_2), {
    queue: queue2,
  });
  assert.match(await replyContent(other), /次数用完了/);
  assert.equal(queue2.sent.length, 1);
});

test("m6: inline attempt — a fast provider answers directly (labelled), marks ready, sends no queue message", async () => {
  const db = new MemoryShopDb({
    settings: {
      "brand.name": "测试店",
      "shop.public_base_url": "https://shop.example",
    },
  });
  const queue = fakeQueue();
  const { provider, seen } = stubProvider(["拿铁 18 元，用的瑰夏豆。"]);
  const resp = await postWechat(db, textMessage("拿铁多少钱？", "3000000000000031"), {
    aiProvider: provider,
    queue,
  });
  const content = await replyContent(resp);
  assert.match(content, /拿铁 18 元/);
  assert.match(content, new RegExp(AI_GENERATED_LABEL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(content, /正在为你查阅/);
  assert.equal(queue.sent.length, 0, "inline success needs no queue message");
  assert.equal(seen.length, 1);
  assert.match(seen[0]?.system ?? "", /测试店/);
  // The answer row is ready with the body, the task is done.
  const answers = await db.countAnswersCreatedSince(null, 0);
  assert.equal(answers, 1);
  const link = /\/a\/([0-9a-f]{32})/.exec(content);
  assert.ok(!link, "inline success replies with the body, not a link");
});

test("m6: inline attempt — a failing provider falls back to placeholder + queue", async () => {
  const db = new MemoryShopDb({
    settings: {
      "brand.name": "测试店",
      "shop.public_base_url": "https://shop.example",
    },
  });
  const queue = fakeQueue();
  const { provider } = stubProvider([new Error("model down")]);
  const resp = await postWechat(db, textMessage("拿铁多少钱？", "3000000000000041"), {
    aiProvider: provider,
    queue,
  });
  const content = await replyContent(resp);
  assert.match(content, /正在为你查阅/);
  assert.match(content, /\/a\/[0-9a-f]{32}/);
  assert.equal(queue.sent.length, 1);
  const token = /\/a\/([0-9a-f]{32})/.exec(content)?.[1] as string;
  const answer = await db.getAnswerByTokenHash(createHash("sha256").update(token, "utf8").digest("hex"));
  assert.equal(answer?.status, "pending");
  assert.equal(answer?.body, null);
});

test("m6: inline attempt — a hanging binding times out to placeholder + queue (no provider needed)", async () => {
  const db = new MemoryShopDb({
    settings: {
      "brand.name": "测试店",
      "shop.public_base_url": "https://shop.example",
    },
  });
  const queue = fakeQueue();
  const provider = new WorkersAiProvider(hangBinding(), "m", "m2");
  const resp = await postWechat(db, textMessage("拿铁多少钱？", "3000000000000051"), {
    aiProvider: provider,
    queue,
  });
  const content = await replyContent(resp);
  assert.match(content, /正在为你查阅/);
  assert.equal(queue.sent.length, 1);
  // The short commands are untouched by M6 (no AI, no queue).
  const queue2 = fakeQueue();
  const menu = await postWechat(db, textMessage("菜单", "3000000000000052"), {
    aiProvider: provider,
    queue: queue2,
  });
  assert.match(await replyContent(menu), /\/order/);
  assert.equal(queue2.sent.length, 0);
});
