// WeChat safe-mode crypto tests (DESIGN.md §4.1).
// The 32-pad-length test varies the message length so the PKCS#7
// (32-byte block) pad length runs 1..32 — WebCrypto would reject
// pad values 17..32, which is why node:crypto is required.

import test from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";

import {
  buildEncryptedReplyEnvelope,
  buildReplyXml,
  computeWechatSignature,
  decodeAesKey,
  decryptWechatMessage,
  encryptWechatMessage,
  parseEncryptEnvelope,
  parseWechatMessage,
  parseXmlField,
  signaturesEqual,
} from "../adapters/wechat/crypto.ts";

const KEY = randomBytes(32);
const AES_KEY_43 = KEY.toString("base64").slice(0, 43);
const APPID = "wx0123456789abcdef";

test("wechat-crypto: signature is the sorted SHA-1 (order-independent)", () => {
  const sig = computeWechatSignature(["b-token", "1409735669", "1320562132"]);
  const expected = createHash("sha1")
    .update(["1320562132", "1409735669", "b-token"].sort().join(""), "utf8")
    .digest("hex");
  assert.equal(sig, expected);
  assert.equal(computeWechatSignature(["1320562132", "b-token", "1409735669"]), sig);
  assert.equal(signaturesEqual(sig, sig), true);
  assert.equal(signaturesEqual(sig, `0${sig.slice(1)}`), false);
  assert.equal(signaturesEqual(sig, "short"), false);
});

test("wechat-crypto: EncodingAESKey decodes to 32 bytes", () => {
  assert.equal(decodeAesKey(AES_KEY_43).length, 32);
  assert.deepEqual(decodeAesKey(AES_KEY_43), KEY);
  assert.throws(() => decodeAesKey("too-short"), /32 bytes/);
});

test("wechat-crypto: round trip covers all 32 PKCS#7 pad lengths", () => {
  // body = 16 (random) + 4 (len) + len(xml) + len(appid=18) = 38 + len(xml).
  // len(xml) 0..31 walks body%32 through every residue, so the pad
  // length walks 1..32 exactly once.
  const seen = new Set<number>();
  for (let len = 0; len <= 31; len++) {
    const xml = "x".repeat(len);
    const encrypted = encryptWechatMessage(xml, APPID, KEY);
    const { xml: out, appid } = decryptWechatMessage(encrypted, KEY);
    assert.equal(out, xml);
    assert.equal(appid, APPID);
    // Recover the pad length independently: decrypt raw and read the last byte.
    const decipher = createDecipheriv("aes-256-cbc", KEY, KEY.subarray(0, 16));
    decipher.setAutoPadding(false);
    const plain = Buffer.concat([
      decipher.update(Buffer.from(encrypted, "base64")),
      decipher.final(),
    ]);
    seen.add(plain[plain.length - 1] as number);
  }
  assert.equal(seen.size, 32);
  assert.deepEqual([...seen].sort((a, b) => a - b), Array.from({ length: 32 }, (_, i) => i + 1));
});

test("wechat-crypto: tampered padding and short input are rejected", () => {
  const encrypted = encryptWechatMessage("<xml>hi</xml>", APPID, KEY);
  const bytes = Buffer.from(encrypted, "base64");
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
  assert.throws(() => decryptWechatMessage(bytes.toString("base64"), KEY), /padding|too short|length/);
  assert.throws(() => decryptWechatMessage(Buffer.alloc(16).toString("base64"), KEY), /too short/);
});

test("wechat-crypto: XML field parsing (CDATA, plain, missing)", () => {
  const xml =
    "<xml><ToUserName><![CDATA[gh_abc]]></ToUserName><CreateTime>123</CreateTime></xml>";
  assert.equal(parseXmlField(xml, "ToUserName"), "gh_abc");
  assert.equal(parseXmlField(xml, "CreateTime"), "123");
  assert.equal(parseXmlField(xml, "Nope"), null);
  assert.equal(parseEncryptEnvelope("<xml><Encrypt><![CDATA[abc123]]></Encrypt></xml>"), "abc123");
  assert.equal(parseEncryptEnvelope("<xml><Content>plain</Content></xml>"), null);
});

test("wechat-crypto: message parse (text + event without MsgId)", () => {
  const text =
    "<xml><ToUserName><![CDATA[gh_abc]]></ToUserName>" +
    "<FromUserName><![CDATA[o123]]></FromUserName><CreateTime>1700000000</CreateTime>" +
    "<MsgType><![CDATA[text]]></MsgType><Content><![CDATA[菜单]]></Content>" +
    "<MsgId>1234567890123456</MsgId></xml>";
  const parsed = parseWechatMessage(text);
  assert.equal(parsed.toUserName, "gh_abc");
  assert.equal(parsed.fromUserName, "o123");
  assert.equal(parsed.createTime, 1700000000);
  assert.equal(parsed.msgType, "text");
  assert.equal(parsed.content, "菜单");
  assert.equal(parsed.msgId, "1234567890123456");

  const event =
    "<xml><ToUserName><![CDATA[gh_abc]]></ToUserName>" +
    "<FromUserName><![CDATA[o123]]></FromUserName><CreateTime>1700000000</CreateTime>" +
    "<MsgType><![CDATA[event]]></MsgType><Event><![CDATA[subscribe]]></Event></xml>";
  const ev = parseWechatMessage(event);
  assert.equal(ev.msgId, null);
  assert.equal(ev.event, "subscribe");
  assert.equal(ev.eventKey, null);
  assert.throws(
    () => parseWechatMessage("<xml><ToUserName><![CDATA[x]]></ToUserName></xml>"),
    /missing/,
  );
});

test("wechat-crypto: reply XML round-trips through the field parser", () => {
  const reply = buildReplyXml("o123", "gh_abc", 1700000000, "点单请打开：https://example.com/order");
  assert.equal(parseXmlField(reply, "ToUserName"), "o123");
  assert.equal(parseXmlField(reply, "Content"), "点单请打开：https://example.com/order");
  const envelope = buildEncryptedReplyEnvelope("ENC", "SIG", "1700000000", "n1");
  assert.equal(parseXmlField(envelope, "Encrypt"), "ENC");
  assert.equal(parseXmlField(envelope, "MsgSignature"), "SIG");
  assert.equal(parseXmlField(envelope, "TimeStamp"), "1700000000");
});
