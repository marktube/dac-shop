// Pure-JS AES-256 tests, including the FIPS 197 test vector and a
// round-trip over every 32-byte-block pad length (WeChat's padding).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cbcDecrypt, cbcEncrypt, decryptBlock, encryptBlock, expandKey256 } from "../adapters/wechat/aes.ts";
import { decryptWechatMessage, encryptWechatMessage } from "../adapters/wechat/crypto.ts";

const hex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "hex"));
const toHex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

describe("pure-JS AES-256", () => {
  it("matches the FIPS 197 AES-256 test vector", () => {
    const key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    const plain = hex("00112233445566778899aabbccddeeff");
    const roundKeys = expandKey256(key);
    const block = plain.slice();
    encryptBlock(block, roundKeys);
    assert.equal(toHex(block), "8ea2b7ca516745bfeafc49904b496089");
    decryptBlock(block, roundKeys);
    assert.equal(toHex(block), toHex(plain));
  });

  it("CBC round-trips multiple blocks", () => {
    const key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    const iv = hex("000102030405060708090a0b0c0d0e0f");
    const data = hex("6bc1bee22e409f96e93d7e117393172a6bc1bee22e409f96e93d7e117393172a");
    const enc = cbcEncrypt(key, iv, data);
    assert.equal(enc.length, 32);
    assert.deepEqual(cbcDecrypt(key, iv, enc), data);
  });

  it("WeChat encrypt/decrypt round-trips every 32-byte pad length", () => {
    // Key from the FIPS vector; appid of realistic length.
    const key = Buffer.from(hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"));
    const appid = "wx0000000000000000";
    for (let msgLen = 1; msgLen <= 40; msgLen++) {
      const xml = `<xml><Content>${"x".repeat(msgLen)}</Content></xml>`;
      const enc = encryptWechatMessage(xml, appid, key);
      const out = decryptWechatMessage(enc, key);
      assert.equal(out.xml, xml);
      assert.equal(out.appid, appid);
    }
  });
});
