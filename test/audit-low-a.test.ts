// Regression tests for low findings 15,16,17,18,26,28,37,38,39,52,53
// of the 2026-12-24 dac-shop security audit (AI queue consumer,
// Workers AI provider, WeChat callback/answer page, CDATA replies).
// DB assertions run on real SQL (node:sqlite) via helpers.liveDb()
// and on MemoryShopDb where the handler is the subject.

import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { MemoryShopDb, type AiDailyCaps, type ShopDb } from "../adapters/web/db.ts";
import { AI_TASK_CLAIM_LEASE_MS, processAiQueueBatch, type AiQueueMessage, type QueueBatchLike, type QueueMessageLike } from "../adapters/ai/consumer.ts";
import { AI_MAX_TOKENS, WorkersAiProvider, type AiBindingLike, type AiProvider } from "../adapters/ai/workersai.ts";
import {
  RequestRateLimiter,
  handleAnswerPage,
  handleAnswerRequest,
  handleWechatRequest,
  readRequestBodyCapped,
  type QueueSender,
  type WechatEnv,
} from "../adapters/wechat/index.ts";
import { buildEncryptedReplyEnvelope, buildReplyXml, computeWechatSignature, parseXmlField } from "../adapters/wechat/crypto.ts";
import { liveDb } from "./helpers.ts";

const NOW_MS = Date.UTC(2026, 11, 24, 2, 0, 0);

let seedSeq = 0;
/** Seeds one pending answer + task; returns the ids. */
async function seedPending(
  db: ShopDb,
  opts: { openidHash?: string; createdAt?: number } = {},
): Promise<{ answerId: string; taskId: string }> {
  seedSeq += 1;
  const answerId = `answer-${seedSeq}`;
  const taskId = `task-${seedSeq}`;
  const createdAt = opts.createdAt ?? NOW_MS;
  const openidHash = opts.openidHash ?? "sender-hash";
  await db.insertWxMessageWithAnswer(
    {
      msg_id: `msg-${seedSeq}`,
      dedup_key: `msg:${seedSeq}`,
      openid_hash: openidHash,
      msg_type: "text",
      content: "拿铁多少钱？",
      answer_id: answerId,
      reply_body: "placeholder",
      received_at: createdAt,
      status: "task_created",
    },
    {
      id: answerId,
      openid_hash: openidHash,
      question: "拿铁多少钱？",
      token_hash: answerId,
      status: "pending",
      created_at: createdAt,
      expires_at: createdAt + 72 * 60 * 60 * 1000,
    },
    { task_id: taskId, openid_hash: openidHash, question: "拿铁多少钱？", answer_id: answerId, created_at: createdAt },
  );
  return { answerId, taskId };
}

function makeBatch(bodies: AiQueueMessage[]): QueueBatchLike<AiQueueMessage> & { acked: number; retried: number } {
  const state = { acked: 0, retried: 0 };
  const messages: QueueMessageLike<AiQueueMessage>[] = bodies.map((body) => ({
    body,
    attempts: 0,
    ack() {
      state.acked += 1;
    },
    retry() {
      state.retried += 1;
    },
  }));
  return { messages, get acked() { return state.acked; }, get retried() { return state.retried; } };
}

function countingProvider(onGenerate?: () => Promise<void> | void): { provider: AiProvider; calls: () => number } {
  let calls = 0;
  return {
    provider: {
      async generateText() {
        calls += 1;
        if (onGenerate) await onGenerate();
        return "拿铁 18 元。";
      },
    },
    calls: () => calls,
  };
}

// --- 15: kill switch honoured for queued work, config per message ---------

test("audit-low-a 15: consumer fails queued answer without provider call when ai.enabled=0", async () => {
  const db = liveDb();
  const { answerId, taskId } = await seedPending(db);
  await db.setSetting("ai.enabled", "0");
  const { provider, calls } = countingProvider();
  const batch = makeBatch([{ task_id: taskId, answer_id: answerId }]);
  await processAiQueueBatch(batch, { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(calls(), 0, "provider never called");
  assert.equal(batch.acked, 1);
  assert.equal((await db.getAnswerByTokenHash(answerId))?.status, "failed");
});

test("audit-low-a 15: config reloads per message — disabling mid-batch stops later messages", async () => {
  const db = liveDb();
  const first = await seedPending(db);
  const second = await seedPending(db);
  const { provider, calls } = countingProvider(async () => {
    await db.setSetting("ai.enabled", "0");
  });
  const batch = makeBatch([
    { task_id: first.taskId, answer_id: first.answerId },
    { task_id: second.taskId, answer_id: second.answerId },
  ]);
  await processAiQueueBatch(batch, { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(calls(), 1, "only the first message generated");
  assert.equal((await db.getAnswerByTokenHash(first.answerId))?.status, "ready");
  assert.equal((await db.getAnswerByTokenHash(second.answerId))?.status, "failed");
  assert.equal(batch.acked, 2);
});

// --- 16/28: atomic claim + conditional finish ------------------------------

test("audit-low-a 16/28: markTaskProcessing claims once; stale lease is reclaimable", async () => {
  for (const db of [liveDb(), new MemoryShopDb()] as ShopDb[]) {
    const { taskId } = await seedPending(db);
    const first = await db.markTaskProcessing(taskId, NOW_MS, AI_TASK_CLAIM_LEASE_MS);
    assert.deepEqual(first, { claimed: true, attempts: 1 });
    const duplicate = await db.markTaskProcessing(taskId, NOW_MS + 1_000, AI_TASK_CLAIM_LEASE_MS);
    assert.equal(duplicate.claimed, false, "fresh processing claim cannot be stolen");
    assert.equal(duplicate.attempts, 1);
    const reclaimed = await db.markTaskProcessing(
      taskId,
      NOW_MS + AI_TASK_CLAIM_LEASE_MS + 1,
      AI_TASK_CLAIM_LEASE_MS,
    );
    assert.deepEqual(reclaimed, { claimed: true, attempts: 2 }, "expired lease recovers a crashed claimer");
  }
});

test("audit-low-a 16/28: concurrent duplicate deliveries generate exactly once", async () => {
  const db = liveDb();
  const { answerId, taskId } = await seedPending(db);
  const { provider, calls } = countingProvider(
    () => new Promise((resolve) => setTimeout(resolve, 30)),
  );
  const msg = { task_id: taskId, answer_id: answerId };
  await Promise.all([
    processAiQueueBatch(makeBatch([msg]), { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] }),
    processAiQueueBatch(makeBatch([msg]), { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] }),
  ]);
  assert.equal(calls(), 1);
  assert.equal((await db.getAnswerByTokenHash(answerId))?.status, "ready");
  assert.equal((await db.getAiTaskById(taskId))?.attempts, 1);
});

test("audit-low-a 16/28: finishAiAnswer never overwrites a ready/failed answer", async () => {
  for (const db of [liveDb(), new MemoryShopDb()] as ShopDb[]) {
    const ready = await seedPending(db);
    assert.equal(await db.finishAiAnswer(ready.answerId, { status: "ready", body: "first" }, NOW_MS), true);
    assert.equal(await db.finishAiAnswer(ready.answerId, { status: "failed" }, NOW_MS), false);
    assert.equal(await db.finishAiAnswer(ready.answerId, { status: "ready", body: "second" }, NOW_MS), false);
    const row = await db.getAnswerByTokenHash(ready.answerId);
    assert.equal(row?.status, "ready");
    assert.equal(row?.body, "first");
    assert.equal((await db.getAiTaskById(ready.taskId))?.status, "done");

    const failed = await seedPending(db);
    assert.equal(await db.finishAiAnswer(failed.answerId, { status: "failed" }, NOW_MS), true);
    assert.equal(await db.finishAiAnswer(failed.answerId, { status: "ready", body: "late" }, NOW_MS), false);
    assert.equal((await db.getAnswerByTokenHash(failed.answerId))?.status, "failed");
  }
});

// --- 17: task/answer binding ------------------------------------------------

test("audit-low-a 17: consumer drops a message pairing a task with another answer", async () => {
  const db = liveDb();
  const a = await seedPending(db);
  const b = await seedPending(db);
  const { provider, calls } = countingProvider();
  const batch = makeBatch([{ task_id: a.taskId, answer_id: b.answerId }]);
  await processAiQueueBatch(batch, { db, aiProvider: provider, now: () => NOW_MS, backoffMs: [0, 0] });
  assert.equal(calls(), 0);
  assert.equal(batch.acked, 1);
  assert.equal((await db.getAnswerByTokenHash(a.answerId))?.status, "pending");
  assert.equal((await db.getAnswerByTokenHash(b.answerId))?.status, "pending");
});

// --- 18: max_tokens cap ------------------------------------------------------

test("audit-low-a 18: Workers AI primary and fallback inputs carry max_tokens=1024", async () => {
  const seen: unknown[] = [];
  const binding: AiBindingLike = {
    run: async (model, inputs) => {
      seen.push(inputs);
      if (model === "model-a") throw new Error("primary down");
      return { response: "fallback" };
    },
  };
  const provider = new WorkersAiProvider(binding, "model-a", "model-b");
  assert.equal(await provider.generateText({ system: "s", question: "q" }), "fallback");
  assert.equal(seen.length, 2);
  for (const inputs of seen) {
    assert.equal((inputs as { max_tokens?: number }).max_tokens, 1024);
  }
  assert.equal(AI_MAX_TOKENS, 1024);
});

// --- 26/53: atomic daily caps ------------------------------------------------

async function insertCapped(
  db: ShopDb,
  n: number,
  openidHash: string,
  caps: AiDailyCaps,
): Promise<boolean> {
  return db.insertWxMessageWithAnswer(
    {
      msg_id: `cap-msg-${n}`,
      dedup_key: `cap:${n}`,
      openid_hash: openidHash,
      msg_type: "text",
      content: "问题",
      answer_id: `cap-answer-${n}`,
      reply_body: "placeholder",
      received_at: NOW_MS,
      status: "task_created",
    },
    {
      id: `cap-answer-${n}`,
      openid_hash: openidHash,
      question: "问题",
      token_hash: `cap-answer-${n}`,
      status: "pending",
      created_at: NOW_MS,
      expires_at: NOW_MS + 72 * 60 * 60 * 1000,
    },
    { task_id: `cap-task-${n}`, openid_hash: openidHash, question: "问题", answer_id: `cap-answer-${n}`, created_at: NOW_MS },
    caps,
  );
}

test("audit-low-a 26/53: cap admission is atomic; refused insert stores capped wx row only", async () => {
  for (const db of [liveDb(), new MemoryShopDb()] as ShopDb[]) {
    const caps: AiDailyCaps = {
      dayStartMs: NOW_MS - 1000,
      perSenderDailyCap: 1,
      globalDailyCap: 100,
      cappedReplyBody: "capped-reply",
    };
    assert.equal(await insertCapped(db, 1, "sender-a", caps), true);
    assert.equal(await insertCapped(db, 2, "sender-a", caps), false, "per-sender cap refuses");
    assert.equal(await db.countAnswersCreatedSince(null, 0), 1, "no second answer row");
    assert.equal(await db.getAiTaskByAnswerId("cap-answer-2"), null, "no task row");
    const stored = await db.getWxMessageByDedupKey("cap:2");
    assert.equal(stored?.reply_body, "capped-reply", "dedup row carries the capped reply");
    assert.equal(stored?.answer_id, null);
    assert.equal(stored?.status, "replied");
    // A different sender is still admitted under the global cap.
    assert.equal(await insertCapped(db, 3, "sender-b", caps), true);
    // Global cap refuses everyone once reached.
    const globalCaps: AiDailyCaps = { ...caps, perSenderDailyCap: 100, globalDailyCap: 2 };
    assert.equal(await insertCapped(db, 4, "sender-c", globalCaps), false, "global cap refuses");
    assert.equal(await db.countAnswersCreatedSince(null, 0), 2);
  }
});

test("audit-low-a 26/53: concurrent capped inserts admit exactly the cap", async () => {
  // MemoryShopDb: the in-process check+insert is synchronous. The D1
  // predicate itself is exercised on real SQL above (the sqlite test
  // harness's explicit transaction is not reentrant under Promise.all;
  // real D1 batches run atomically server-side).
  const db = new MemoryShopDb();
  const caps: AiDailyCaps = {
    dayStartMs: NOW_MS - 1000,
    perSenderDailyCap: 2,
    globalDailyCap: 100,
    cappedReplyBody: "capped-reply",
  };
  const results = await Promise.all(
    [11, 12, 13, 14, 15].map((n) => insertCapped(db, n, "burst-sender", caps)),
  );
  assert.equal(results.filter(Boolean).length, 2);
  assert.equal(await db.countAnswersCreatedSince(null, 0), 2);
});

// --- 37: limiter eviction ------------------------------------------------------

test("audit-low-a 37: rate limiter map is bounded and sweeps expired entries", () => {
  const limiter = new RequestRateLimiter(1, 60_000, 3);
  assert.equal(limiter.allow("a", NOW_MS), true);
  assert.equal(limiter.allow("a", NOW_MS), false, "second hit in window refused");
  limiter.allow("b", NOW_MS);
  limiter.allow("c", NOW_MS);
  limiter.allow("d", NOW_MS);
  assert.ok(limiter.size <= 3, `size bounded, got ${limiter.size}`);
  assert.equal(limiter.allow("a", NOW_MS), true, "oldest entry was evicted, fresh window");

  const expiring = new RequestRateLimiter(60, 60_000, 3);
  expiring.allow("x", NOW_MS);
  expiring.allow("y", NOW_MS);
  expiring.allow("z", NOW_MS);
  expiring.allow("w", NOW_MS + 61_000);
  assert.equal(expiring.size, 1, "expired entries swept before eviction");
});

// --- 38: body byte cap -----------------------------------------------------------

test("audit-low-a 38: body cap rejects on Content-Length and while streaming", async () => {
  const declared = new Request("https://shop.example/wechat", {
    method: "POST",
    headers: { "content-length": "2000000" },
    body: "small",
  });
  assert.equal(await readRequestBodyCapped(declared, 1_000_000), null);

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(600)));
      controller.enqueue(new TextEncoder().encode("y".repeat(600)));
      controller.close();
    },
  });
  const streamed = new Request("https://shop.example/wechat", {
    method: "POST",
    body: stream,
    // Node requires duplex for stream bodies; Workers accepts it too.
    duplex: "half",
  } as RequestInit);
  assert.equal(await readRequestBodyCapped(streamed, 1_000), null, "streaming cap aborts over-limit body");

  const ok = new Request("https://shop.example/wechat", { method: "POST", body: "你好世界" });
  assert.equal(await readRequestBodyCapped(ok, 12), "你好世界", "12 bytes exactly fits");
  const multibyte = new Request("https://shop.example/wechat", { method: "POST", body: "你好世界" });
  assert.equal(await readRequestBodyCapped(multibyte, 11), null, "cap counts bytes, not characters");
});

// --- 39: answer page / retry rate limit -------------------------------------------

test("audit-low-a 39: /a/:token and /a/:token/retry are per-IP rate limited", async () => {
  const db = new MemoryShopDb();
  const token = "a".repeat(32);
  const pageLimiter = new RequestRateLimiter(2, 60_000);
  const page = () =>
    handleAnswerPage(new Request(`https://shop.example/a/${token}`), db, {
      now: () => NOW_MS,
      answerLimiter: pageLimiter,
    });
  assert.equal((await page()).status, 404);
  assert.equal((await page()).status, 404);
  assert.equal((await page()).status, 429, "third page request in the window is limited");

  const retryLimiter = new RequestRateLimiter(1, 60_000);
  const retry = () =>
    handleAnswerRequest(
      new Request(`https://shop.example/a/${token}/retry`, { method: "POST" }),
      db,
      { now: () => NOW_MS, answerLimiter: retryLimiter },
    );
  assert.equal((await retry()).status, 404);
  assert.equal((await retry()).status, 429, "second retry request in the window is limited");

  // Malformed token: 404 without needing a config load.
  const malformed = await handleAnswerPage(new Request("https://shop.example/a/not-a-token"), db, {
    now: () => NOW_MS,
    answerLimiter: new RequestRateLimiter(),
  });
  assert.equal(malformed.status, 404);
});

// --- 52: CDATA terminator splitting ------------------------------------------------

test("audit-low-a 52: CDATA terminator is split in reply XML and encrypted envelope", () => {
  const reply = buildReplyXml("o]]>x", "gh_abc", 1700000000, "a]]><MsgType>evil</MsgType>");
  assert.ok(reply.includes("<Content><![CDATA[a]]]]><![CDATA[><MsgType>evil</MsgType>]]></Content>"));
  assert.ok(reply.includes("<ToUserName><![CDATA[o]]]]><![CDATA[>x]]></ToUserName>"));
  // No raw terminator survives outside a CDATA close: every "]]>" is
  // immediately followed by a tag or a fresh CDATA open.
  assert.doesNotMatch(reply, /\]\]>(?![<])/);

  const envelope = buildEncryptedReplyEnvelope("ENC]]>x", "SIG]]>y", "1700000000", "n]]>1");
  assert.ok(envelope.includes("<Encrypt><![CDATA[ENC]]]]><![CDATA[>x]]></Encrypt>"));
  assert.ok(envelope.includes("<MsgSignature><![CDATA[SIG]]]]><![CDATA[>y]]></MsgSignature>"));
  assert.ok(envelope.includes("<Nonce><![CDATA[n]]]]><![CDATA[>1]]></Nonce>"));

  // Ordinary content is unchanged.
  assert.equal(
    buildReplyXml("o123", "gh_abc", 1700000000, "拿铁 18 元"),
    "<xml><ToUserName><![CDATA[o123]]></ToUserName><FromUserName><![CDATA[gh_abc]]></FromUserName>" +
      "<CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType>" +
      "<Content><![CDATA[拿铁 18 元]]></Content></xml>",
  );
});

// --- 26/53 end-to-end: concurrent WeChat burst through the handler ------------------

const KEY = randomBytes(32);
const ENV: WechatEnv = {
  token: "test-token-123",
  appid: "wx0123456789abcdef",
  encodingAesKey: KEY.toString("base64").slice(0, 43),
  ghId: "gh_test123456",
  openidHmacSecret: "test-hmac-secret",
};
const NOW_SEC = Math.floor(NOW_MS / 1000);

function testEncrypt(xml: string): string {
  const body = Buffer.concat([
    randomBytes(16),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(Buffer.byteLength(xml), 0);
      return b;
    })(),
    Buffer.from(xml, "utf8"),
    Buffer.from(ENV.appid as string, "utf8"),
  ]);
  const padLen = 32 - (body.length % 32);
  const cipher = createCipheriv("aes-256-cbc", KEY, KEY.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([
    cipher.update(Buffer.concat([body, Buffer.alloc(padLen, padLen)])),
    cipher.final(),
  ]).toString("base64");
}

async function postQuestion(db: MemoryShopDb, queue: QueueSender, msgId: string): Promise<string> {
  const xml =
    "<xml>" +
    `<ToUserName><![CDATA[${ENV.ghId}]]></ToUserName>` +
    "<FromUserName><![CDATA[o-burst]]></FromUserName>" +
    `<CreateTime>${NOW_SEC}</CreateTime>` +
    "<MsgType><![CDATA[text]]></MsgType>" +
    "<Content><![CDATA[这家店有什么推荐？]]></Content>" +
    `<MsgId>${msgId}</MsgId></xml>`;
  const encrypt = testEncrypt(xml);
  const nonce = `burst-${msgId}`;
  const sig = computeWechatSignature([ENV.token as string, String(NOW_SEC), nonce, encrypt]);
  const url =
    `https://shop.example/wechat?msg_signature=${sig}` +
    `&timestamp=${NOW_SEC}&nonce=${nonce}&encrypt_type=aes`;
  const resp = await handleWechatRequest(
    new Request(url, { method: "POST", body: `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>` }),
    db,
    ENV,
    { now: () => NOW_MS, limiter: new RequestRateLimiter(), queue },
  );
  assert.equal(resp.status, 200);
  const envelope = await resp.text();
  const enc = parseXmlField(envelope, "Encrypt") as string;
  const decipher = createDecipheriv("aes-256-cbc", KEY, KEY.subarray(0, 16));
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(Buffer.from(enc, "base64")), decipher.final()]);
  const padLen = plain[plain.length - 1] as number;
  const body = plain.subarray(0, plain.length - padLen);
  const replyXml = body.subarray(20, 20 + body.readUInt32BE(16)).toString("utf8");
  return parseXmlField(replyXml, "Content") as string;
}

test("audit-low-a 26/53: concurrent WeChat burst admits exactly the per-sender cap", async () => {
  const db = new MemoryShopDb({
    settings: {
      "brand.name": "测试店",
      "shop.public_base_url": "https://shop.example",
      "ai.per_sender_daily_cap": "1",
      "ai.daily_cap": "100",
    },
  });
  const sent: unknown[] = [];
  const queue: QueueSender = {
    async send(body: unknown) {
      sent.push(body);
    },
  };
  const replies = await Promise.all(
    ["4000000000000001", "4000000000000002", "4000000000000003", "4000000000000004", "4000000000000005"].map(
      (msgId) => postQuestion(db, queue, msgId),
    ),
  );
  assert.equal(replies.filter((r) => r.includes("/a/")).length, 1, "one placeholder link");
  assert.equal(replies.filter((r) => r.includes("次数用完了")).length, 4, "the rest get the capped reply");
  assert.equal(await db.countAnswersCreatedSince(null, 0), 1);
  assert.equal(sent.length, 1, "one queue message");
});
