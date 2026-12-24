// WeChat Official Account safe-mode crypto (DESIGN.md §4.1).
// Pure functions — no D1, no env reads, unit-testable.
// WeChat's safe mode uses AES-256-CBC with PKCS#7 padding on a 32-byte
// block; WebCrypto only accepts 16-byte-block padding, and workerd's
// node:crypto does not implement createDecipheriv ("[unenv]
// crypto.createDecipheriv is not implemented yet!", observed live
// 2026-12-02), so AES runs on the pure-TypeScript implementation in
// ./aes.ts. SHA-1 (signatures) and random bytes use node:crypto /
// WebCrypto primitives that DO work in the Workers runtime (GET
// verification passes there).

import { createHash, timingSafeEqual } from "node:crypto";
import { cbcDecrypt, cbcEncrypt } from "./aes.ts";

/** 16 random bytes via WebCrypto (works in the Workers runtime). */
function randomPrefix(): Buffer {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

/** SHA-1 hex digest (WeChat signatures are SHA-1). */
export function sha1Hex(value: string): string {
  return createHash("sha1").update(value, "utf8").digest("hex");
}

/**
 * WeChat signature: SHA-1 of the sorted parts joined (dictionary sort).
 * For GET verification the parts are [token, timestamp, nonce]; for POST
 * msg_signature the parts are [token, timestamp, nonce, encrypt_msg].
 */
export function computeWechatSignature(parts: string[]): string {
  return sha1Hex([...parts].sort().join(""));
}

/** Constant-time comparison of two hex signatures. */
export function signaturesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Decodes a 43-char EncodingAESKey (no trailing "=") to its 32 key bytes. */
export function decodeAesKey(encodingAesKey: string): Buffer {
  const key = Buffer.from(`${encodingAesKey}=`, "base64");
  if (key.length !== 32) {
    throw new Error("EncodingAESKey must decode to 32 bytes");
  }
  return key;
}

const BLOCK = 32;

/**
 * Decrypts a safe-mode message. Returns the inner XML and the AppID the
 * sender embedded. Throws on bad padding, bad structure, or a key that
 * does not decode to 32 bytes. The caller checks the AppID separately
 * (it is part of the authentication decision, not of decryption).
 */
export function decryptWechatMessage(encryptB64: string, key: Buffer): { xml: string; appid: string } {
  const iv = key.subarray(0, 16);
  const ciphertext = Buffer.from(encryptB64, "base64");
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error("Ciphertext length is not a multiple of 16 bytes");
  }
  const plain = Buffer.from(cbcDecrypt(new Uint8Array(key), new Uint8Array(iv), new Uint8Array(ciphertext)));
  if (plain.length < 20 + 1) {
    throw new Error("Decrypted message is too short");
  }
  const padLen = plain[plain.length - 1] as number;
  if (padLen < 1 || padLen > BLOCK) {
    throw new Error(`Invalid PKCS#7 pad length: ${padLen}`);
  }
  for (let i = 1; i <= padLen; i++) {
    if (plain[plain.length - i] !== padLen) {
      throw new Error("Invalid PKCS#7 padding bytes");
    }
  }
  const body = plain.subarray(0, plain.length - padLen);
  const msgLen = body.readUInt32BE(16);
  if (20 + msgLen > body.length) {
    throw new Error("Embedded message length exceeds decrypted body");
  }
  const xml = body.subarray(20, 20 + msgLen).toString("utf8");
  const appid = body.subarray(20 + msgLen).toString("utf8");
  return { xml, appid };
}

/**
 * Encrypts a reply plaintext XML into a safe-mode Encrypt value.
 * Plaintext layout: random(16B) + msg_len(4B, BE) + xml + appid, then
 * PKCS#7 padding on the 32-byte block. A fresh random prefix is used
 * on every call — a retry re-encrypts the same reply XML but the
 * ciphertext (and nonce) differ, which is correct: WeChat decrypts
 * the reply, it never compares ciphertexts.
 */
export function encryptWechatMessage(xml: string, appid: string, key: Buffer): string {
  const random = randomPrefix();
  const xmlBuf = Buffer.from(xml, "utf8");
  const appidBuf = Buffer.from(appid, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(xmlBuf.length, 0);
  const body = Buffer.concat([random, lenBuf, xmlBuf, appidBuf]);
  const padLen = BLOCK - (body.length % BLOCK);
  const pad = Buffer.alloc(padLen, padLen);
  const iv = key.subarray(0, 16);
  const encrypted = cbcEncrypt(
    new Uint8Array(key),
    new Uint8Array(iv),
    new Uint8Array(Buffer.concat([body, pad])),
  );
  return Buffer.from(encrypted).toString("base64");
}

/** Wraps a value in CDATA, splitting any embedded "]]>" terminator
 *  across two CDATA sections (2026-12-24 audit) so AI/config text
 *  cannot break out and inject XML elements into the reply. */
function cdata(value: string): string {
  return `<![CDATA[${value.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
}

/** Builds the passive-reply envelope WeChat expects in safe mode. */
export function buildEncryptedReplyEnvelope(encrypt: string, msgSignature: string, timestamp: string, nonce: string): string {
  return (
    "<xml>" +
    `<Encrypt>${cdata(encrypt)}</Encrypt>` +
    `<MsgSignature>${cdata(msgSignature)}</MsgSignature>` +
    `<TimeStamp>${timestamp}</TimeStamp>` +
    `<Nonce>${cdata(nonce)}</Nonce>` +
    "</xml>"
  );
}

/** Builds a plaintext passive-reply XML (the form stored for retries). */
export function buildReplyXml(toUser: string, fromUser: string, timestampSeconds: number, content: string): string {
  return (
    "<xml>" +
    `<ToUserName>${cdata(toUser)}</ToUserName>` +
    `<FromUserName>${cdata(fromUser)}</FromUserName>` +
    `<CreateTime>${timestampSeconds}</CreateTime>` +
    "<MsgType><![CDATA[text]]></MsgType>" +
    `<Content>${cdata(content)}</Content>` +
    "</xml>"
  );
}

/**
 * Extracts one XML field, CDATA or plain. No XML library — zero new
 * runtime dependencies, and WeChat's messages are a fixed small shape.
 * Returns null when the tag is absent.
 */
export function parseXmlField(xml: string, tag: string): string | null {
  const cdata = new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`).exec(xml);
  if (cdata) return cdata[1] as string;
  const plain = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (plain) return plain[1] as string;
  return null;
}

/** The fields M4 reads from a decrypted message (see §4.1). */
export interface ParsedWechatMessage {
  toUserName: string;
  fromUserName: string;
  createTime: number;
  msgType: string;
  msgId: string | null;
  content: string | null;
  event: string | null;
  eventKey: string | null;
}

/** Parses the inner (decrypted) message XML. Throws on missing fields. */
export function parseWechatMessage(xml: string): ParsedWechatMessage {
  const toUserName = parseXmlField(xml, "ToUserName");
  const fromUserName = parseXmlField(xml, "FromUserName");
  const createTimeRaw = parseXmlField(xml, "CreateTime");
  const msgType = parseXmlField(xml, "MsgType");
  if (!toUserName || !fromUserName || !createTimeRaw || !msgType) {
    throw new Error("Decrypted message is missing ToUserName, FromUserName, CreateTime or MsgType");
  }
  const createTime = Number.parseInt(createTimeRaw, 10);
  if (!Number.isInteger(createTime)) {
    throw new Error("CreateTime is not an integer");
  }
  return {
    toUserName,
    fromUserName,
    createTime,
    msgType,
    msgId: parseXmlField(xml, "MsgId"),
    content: parseXmlField(xml, "Content"),
    event: parseXmlField(xml, "Event"),
    eventKey: parseXmlField(xml, "EventKey"),
  };
}

/** Extracts the <Encrypt> value from a safe-mode callback envelope. */
export function parseEncryptEnvelope(xml: string): string | null {
  return parseXmlField(xml, "Encrypt");
}
