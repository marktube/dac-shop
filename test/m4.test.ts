// M4 handler tests (DESIGN.md §4): /wechat GET+POST and /a/:token.
// The "WeChat side" encrypt/decrypt helpers below are written
// independently of adapters/wechat/crypto.ts (same documented format,
// separate code) so the round trip is a real cross-check, not the module
// agreeing with itself. DB assertions run on real SQL (node:sqlite).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

import { D1ShopDb, MemoryShopDb } from "../adapters/web/db.ts";
import {
  RequestRateLimiter,
  handleAnswerPage,
  handleWechatRequest,
  sanitizeStoredText,
  type WechatEnv,
} from "../adapters/wechat/index.ts";
import {
  computeWechatSignature,
  decryptWechatMessage,
  parseXmlField,
} from "../adapters/wechat/crypto.ts";
import { SqliteD1 } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname;

// --- Test-side WeChat (independent implementation of the documented format)
const KEY = randomBytes(32);
const AES_KEY_43 = KEY.toString("base64").slice(0, 43);
const TOKEN = "test-token-123";
const APPID = "wx0123456789abcdef";
const GH_ID = "gh_test123456";
const HMAC_SECRET = "test-openid-hmac-secret";
const OPENID = "o-test-openid-123";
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

function textMessage(content: string, msgId = "1000000000000001", createTime = NOW_SEC): string {
  return messageXml({
    ToUserName: GH_ID,
    FromUserName: OPENID,
    CreateTime: String(createTime),
    MsgType: "text",
    Content: content,
    MsgId: msgId,
  });
}

function eventMessage(event: string, createTime = NOW_SEC, eventKey?: string): string {
  const fields: Record<string, string> = {
    ToUserName: GH_ID,
    FromUserName: OPENID,
    CreateTime: String(createTime),
    MsgType: "event",
    Event: event,
  };
  if (eventKey) fields.EventKey = eventKey;
  return messageXml(fields);
}

interface LiveDb {
  raw: DatabaseSync;
  db: D1ShopDb;
}

function makeLiveDb(): LiveDb {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(`${ROOT}migrations/0001_schema.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}migrations/0002_m2_ordering.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}migrations/0003_m2_3_i18n.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}migrations/0004_m6_ai.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}migrations/0005_m8_listed.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}migrations/0006_manager_role.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}migrations/0007_product_lines.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}migrations/0008_announcements.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}scripts/seed.sql`, "utf8"));
  return { raw, db: new D1ShopDb(new SqliteD1(raw)) };
}

function freshLimiter(): RequestRateLimiter {
  return new RequestRateLimiter();
}

async function postWechat(
  db: D1ShopDb | MemoryShopDb,
  xml: string,
  overrides: { nonce?: string; timestamp?: string; appid?: string; sign?: boolean } = {},
): Promise<Response> {
  const encrypt = testEncrypt(xml, overrides.appid ?? APPID);
  const timestamp = overrides.timestamp ?? String(NOW_SEC);
  const nonce = overrides.nonce ?? "nonce-abc";
  const msgSignature =
    overrides.sign === false
      ? "0".repeat(40)
      : computeWechatSignature([TOKEN, timestamp, nonce, encrypt]);
  const url =
    `https://shop.example/wechat?msg_signature=${msgSignature}` +
    `&timestamp=${timestamp}&nonce=${nonce}&encrypt_type=aes&openid=${OPENID}`;
  const req = new Request(url, { method: "POST", body: messageXml({ Encrypt: encrypt }) });
  // The envelope body is <xml><Encrypt>…</Encrypt></xml>; messageXml wraps
  // it in CDATA, which parseXmlField handles the same way.
  return handleWechatRequest(req, db, ENV, { now: () => NOW_MS, limiter: freshLimiter() });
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

test("m4: GET verification — echostr on good signature, 403 on bad, 400 missing", async () => {
  const { db } = makeLiveDb();
  const sig = computeWechatSignature([TOKEN, String(NOW_SEC), "n1"]);
  const ok = await handleWechatRequest(
    new Request(
      `https://shop.example/wechat?signature=${sig}&timestamp=${NOW_SEC}&nonce=n1&echostr=hello-echo`,
    ),
    db,
    ENV,
    { now: () => NOW_MS },
  );
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "hello-echo");

  const bad = await handleWechatRequest(
    new Request(
      `https://shop.example/wechat?signature=${"0".repeat(40)}&timestamp=${NOW_SEC}&nonce=n1&echostr=x`,
    ),
    db,
    ENV,
    { now: () => NOW_MS },
  );
  assert.equal(bad.status, 403);

  const missing = await handleWechatRequest(
    new Request(`https://shop.example/wechat?signature=${sig}`),
    db,
    ENV,
    { now: () => NOW_MS },
  );
  assert.equal(missing.status, 400);
});

test("m4: unconfigured env — GET and POST both refuse (503, never 200)", async () => {
  const { db } = makeLiveDb();
  const empty: WechatEnv = {};
  const get = await handleWechatRequest(
    new Request("https://shop.example/wechat?signature=x&timestamp=1&nonce=n&echostr=e"),
    db,
    empty,
    { now: () => NOW_MS },
  );
  assert.equal(get.status, 503);
  const post = await handleWechatRequest(
    new Request("https://shop.example/wechat?msg_signature=x&timestamp=1&nonce=n", {
      method: "POST",
      body: "<xml></xml>",
    }),
    db,
    empty,
    { now: () => NOW_MS },
  );
  assert.equal(post.status, 503);
});

test("m4: short command 菜单 replies with the order URL", async () => {
  const { db } = makeLiveDb();
  const resp = await postWechat(db, textMessage("菜单"));
  const content = await replyContent(resp);
  assert.match(content, /\/order/);
  assert.match(content, /https:\/\/shop\.example\/order/);
});

test("m4: 今日订单 never returns order content", async () => {
  const { db } = makeLiveDb();
  const resp = await postWechat(db, textMessage("今日订单"));
  const content = await replyContent(resp);
  assert.match(content, /管理页/);
  assert.doesNotMatch(content, /取餐号|pickup|订单内容/);
  const rows = db.getWxMessageByDedupKey("msg:1000000000000001");
  assert.ok(await rows, "the refusal is still recorded for dedup");
});

test("m4: free text creates a pending answer + ai_tasks row and links /a/:token", async () => {
  const { raw, db } = makeLiveDb();
  const resp = await postWechat(db, textMessage("这家店几点开门？", "1000000000000002"));
  const content = await replyContent(resp);
  const link = /\/a\/([0-9a-f]{32})/.exec(content);
  assert.ok(link, `placeholder reply carries an /a/ link: ${content}`);
  const token = link[1] as string;

  const answers = raw
    .prepare("SELECT id, token_hash, status, body FROM answers")
    .all() as { id: string; token_hash: string; status: string; body: string | null }[];
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.status, "pending");
  assert.equal(answers[0]?.body, null);
  assert.equal(answers[0]?.id, answers[0]?.token_hash, "single identifier: id == token hash");
  const tasks = raw
    .prepare("SELECT task_id, answer_id, status FROM ai_tasks")
    .all() as { task_id: string; answer_id: string; status: string }[];
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.status, "pending");
  assert.equal(tasks[0]?.answer_id, answers[0]?.token_hash);
  const msgs = raw
    .prepare("SELECT dedup_key, status, answer_id FROM wx_messages")
    .all() as { dedup_key: string; status: string; answer_id: string | null }[];
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]?.status, "task_created");
  assert.equal(msgs[0]?.answer_id, answers[0]?.token_hash);

  // The /a/ page shows the preparing state for the pending answer.
  const page = await handleAnswerPage(
    new Request(`https://shop.example/a/${token}`),
    db,
    { now: () => NOW_MS },
  );
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /正在生成答案/);
  assert.match(html, /这家店几点开门/);
});

test("m4: dedup — a WeChat retry replays the SAME reply and writes nothing new", async () => {
  const { raw, db } = makeLiveDb();
  const first = await postWechat(db, textMessage("营业时间", "1000000000000003"));
  const firstXml = testDecryptReplyXml(await first.text()).xml;
  // Retry with a different nonce/timestamp, as WeChat does.
  const second = await postWechat(db, textMessage("营业时间", "1000000000000003"), {
    nonce: "nonce-retry-9",
    timestamp: String(NOW_SEC + 5),
  });
  const secondXml = testDecryptReplyXml(await second.text()).xml;
  assert.equal(secondXml, firstXml, "retry rebuilds the identical reply plaintext");
  const count = raw
    .prepare("SELECT COUNT(*) AS n FROM wx_messages")
    .get() as { n: number };
  assert.equal(count.n, 1);
  const replyBodies = raw
    .prepare("SELECT reply_body FROM wx_messages")
    .all() as { reply_body: string }[];
  assert.equal(replyBodies[0]?.reply_body, firstXml);
});

test("m4: subscribe welcomes with the order link; unsubscribe is recorded, not replied", async () => {
  const { raw, db } = makeLiveDb();
  const sub = await postWechat(db, eventMessage("subscribe"));
  const content = await replyContent(sub);
  assert.match(content, /欢迎/);
  assert.match(content, /\/order/);

  const unsub = await postWechat(db, eventMessage("unsubscribe"));
  assert.equal(unsub.status, 200);
  assert.equal(await unsub.text(), "success");
  const rows = raw
    .prepare("SELECT dedup_key, reply_body, status FROM wx_messages ORDER BY received_at")
    .all() as { dedup_key: string; reply_body: string; status: string }[];
  assert.equal(rows.length, 2);
  assert.equal(rows[1]?.reply_body, "success");
  assert.equal(rows[1]?.status, "received");

  // Same subscribe event again (same CreateTime) dedups to one row.
  await postWechat(db, eventMessage("subscribe"));
  const count = raw.prepare("SELECT COUNT(*) AS n FROM wx_messages").get() as { n: number };
  assert.equal(count.n, 2);
});

test("m4: auth failures — bad msg_signature 403, plaintext 400, stale 400, wrong AppID 403, gh mismatch 403", async () => {
  const { db } = makeLiveDb();
  const badSig = await postWechat(db, textMessage("菜单", "1000000000000010"), { sign: false });
  assert.equal(badSig.status, 403);

  const plain = new Request(
    `https://shop.example/wechat?msg_signature=${computeWechatSignature([TOKEN, String(NOW_SEC), "n1", ""])}&timestamp=${NOW_SEC}&nonce=n1&encrypt_type=aes`,
    { method: "POST", body: "<xml><Content>hi</Content></xml>" },
  );
  const plainResp = await handleWechatRequest(plain, db, ENV, {
    now: () => NOW_MS,
    limiter: freshLimiter(),
  });
  assert.equal(plainResp.status, 400);

  const stale = await postWechat(db, textMessage("菜单", "1000000000000011", NOW_SEC - 600));
  assert.equal(stale.status, 400);

  const wrongApp = await postWechat(db, textMessage("菜单", "1000000000000012"), {
    appid: "wx9999999999999999",
  });
  assert.equal(wrongApp.status, 403);

  const wrongGh = await postWechat(
    db,
    messageXml({
      ToUserName: "gh_someone_else",
      FromUserName: OPENID,
      CreateTime: String(NOW_SEC),
      MsgType: "text",
      Content: "菜单",
      MsgId: "1000000000000013",
    }),
  );
  assert.equal(wrongGh.status, 403);
});

test("m4: rate limit — the 61st callback in a minute is 429", async () => {
  const { db } = makeLiveDb();
  const limiter = new RequestRateLimiter();
  let lastStatus = 0;
  for (let i = 0; i < 61; i++) {
    const encrypt = testEncrypt(textMessage("菜单", `20000000000000${String(i).padStart(2, "0")}`), APPID);
    const timestamp = String(NOW_SEC);
    const nonce = `rate-${i}`;
    const sig = computeWechatSignature([TOKEN, timestamp, nonce, encrypt]);
    const req = new Request(
      `https://shop.example/wechat?msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}&encrypt_type=aes`,
      { method: "POST", body: messageXml({ Encrypt: encrypt }) },
    );
    const resp = await handleWechatRequest(req, db, ENV, { now: () => NOW_MS, limiter });
    lastStatus = resp.status;
  }
  assert.equal(lastStatus, 429);
});

test("m4: /a/:token — unknown 404, expired 404, ready shows body + bumps views + AI label, failed shows retry form (M6)", async () => {
  const { raw, db } = makeLiveDb();
  const missing = await handleAnswerPage(new Request("https://shop.example/a/" + "a".repeat(32)), db, {
    now: () => NOW_MS,
  });
  assert.equal(missing.status, 404);

  const resp = await postWechat(db, textMessage("拿铁多少钱？", "1000000000000020"));
  const content = await replyContent(resp);
  const token = /\/a\/([0-9a-f]{32})/.exec(content)?.[1] as string;
  const hash = createHash("sha256").update(token, "utf8").digest("hex");

  // Expired: 73 hours later the same token is gone.
  const expired = await handleAnswerPage(new Request(`https://shop.example/a/${token}`), db, {
    now: () => NOW_MS + 73 * 60 * 60 * 1000,
  });
  assert.equal(expired.status, 404);

  // Ready: M6 would have written the body; simulate it and read twice.
  raw.prepare("UPDATE answers SET status = 'ready', body = ? WHERE token_hash = ?").run(
    "拿铁 18 元，用的瑰夏豆。",
    hash,
  );
  const ready1 = await handleAnswerPage(new Request(`https://shop.example/a/${token}`), db, {
    now: () => NOW_MS,
  });
  assert.equal(ready1.status, 200);
  const readyHtml = await ready1.text();
  assert.match(readyHtml, /拿铁 18 元/);
  assert.match(readyHtml, /本回答由 AI 生成/);
  const ready2 = await handleAnswerPage(new Request(`https://shop.example/a/${token}`), db, {
    now: () => NOW_MS,
  });
  assert.equal(ready2.status, 200);
  const views = raw
    .prepare("SELECT view_count AS n FROM answers WHERE token_hash = ?")
    .get(hash) as { n: number };
  assert.equal(views.n, 2);

  raw.prepare("UPDATE answers SET status = 'failed' WHERE token_hash = ?").run(hash);
  const failed = await handleAnswerPage(new Request(`https://shop.example/a/${token}`), db, {
    now: () => NOW_MS,
  });
  assert.equal(failed.status, 200);
  const failedHtml = await failed.text();
  assert.match(failedHtml, /生成失败/);
  // M6: the failed state carries the retry form (POST-only, failed-only,
  // capped) — the detailed retry rules are tested in test/m6.test.ts.
  assert.match(failedHtml, /<form method="post" action="\/a\/[0-9a-f]{32}\/retry">/);
  assert.match(failedHtml, /还可以重试 2 次/);
});

test("m4: sanitizeStoredText redacts long digit runs and truncates", () => {
  assert.equal(
    sanitizeStoredText("我的卡号是 6222021234567890123 请记下"),
    "我的卡号是 [数字已脱敏] 请记下",
  );
  assert.equal(sanitizeStoredText("x".repeat(600)).length, 500);
  assert.equal(sanitizeStoredText("验证码 123456"), "验证码 123456");
});

test("m4: handler also works on MemoryShopDb (fake keeps the same semantics)", async () => {
  const db = new MemoryShopDb({
    settings: { "brand.name": "测试店", "shop.public_base_url": "https://shop.example" },
  });
  const first = await postWechat(db, textMessage("地址", "3000000000000001"));
  assert.equal(first.status, 200);
  const firstXml = testDecryptReplyXml(await first.text()).xml;
  const firstContent = parseXmlField(firstXml, "Content");
  assert.match(firstContent ?? "", /地址暂未公布/);
  const second = await postWechat(db, textMessage("地址", "3000000000000001"), {
    nonce: "nonce-retry-2",
  });
  assert.equal(second.status, 200);
  const secondXml = testDecryptReplyXml(await second.text()).xml;
  assert.equal(secondXml, firstXml, "memory fake replays the same reply too");
});
