// Pure-TypeScript AES-256 (FIPS 197) — no node:crypto dependency.
//
// WHY: workerd's node:crypto does not implement createDecipheriv
// ("[unenv] crypto.createDecipheriv is not implemented yet!", observed
// live 2026-12-02 via /__debug-decrypt), so the WeChat adapter cannot
// use the streaming Cipher/Decipher API in the Workers runtime.
// createHash("sha1") DOES work there (GET verification passes), so
// signatures keep using node:crypto; random bytes use WebCrypto.
// AES-256 block encrypt/decrypt plus CBC mode; WeChat's 32-byte-block
// PKCS#7 padding is handled by the caller (crypto.ts), which is why
// WebCrypto's subtle AES-CBC (16-byte-block padding only) cannot be
// used directly either.
//
// The S-box is generated at runtime from the GF(2^8) inverse + affine
// transform (FIPS 197 §5.1.1), avoiding 512 hardcoded table entries.

/** GF(2^8) multiply, irreducible polynomial x^8+x^4+x^3+x+1 (0x11b). */
function gfMul(a: number, b: number): number {
  let p = 0;
  let aa = a;
  let bb = b;
  for (let i = 0; i < 8; i++) {
    if (bb & 1) p ^= aa;
    const hi = aa & 0x80;
    aa = (aa << 1) & 0xff;
    if (hi) aa ^= 0x1b;
    bb >>= 1;
  }
  return p;
}

/** GF(2^8) multiplicative inverse (a^254); 0 maps to 0. */
function gfInv(a: number): number {
  if (a === 0) return 0;
  let result = 1;
  let base = a;
  let exp = 254;
  while (exp > 0) {
    if (exp & 1) result = gfMul(result, base);
    base = gfMul(base, base);
    exp >>= 1;
  }
  return result;
}

function rotl8(x: number, n: number): number {
  return ((x << n) | (x >> (8 - n))) & 0xff;
}

/** S-box (FIPS 197 §5.1.1): affine transform of the GF inverse. */
function buildSbox(): Uint8Array {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const inv = gfInv(i);
    s[i] =
      inv ^
      rotl8(inv, 1) ^
      rotl8(inv, 2) ^
      rotl8(inv, 3) ^
      rotl8(inv, 4) ^
      0x63;
  }
  return s;
}

/** Inverse S-box, derived from the S-box. */
function buildInvSbox(sbox: Uint8Array): Uint8Array {
  const inv = new Uint8Array(256);
  for (let i = 0; i < 256; i++) inv[sbox[i] as number] = i;
  return inv;
}

const SBOX = buildSbox();
const INV_SBOX = buildInvSbox(SBOX);

/** Round constants for AES-256 key expansion (first 7 used). */
const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40];

/**
 * Expands a 32-byte key into 15 round keys (AES-256: 14 rounds + initial),
 * each 16 bytes. Returns a single 240-byte array, round r at [r*16, r*16+16).
 */
export function expandKey256(key: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error("AES-256 key must be 32 bytes");
  const w = new Uint32Array(60);
  for (let i = 0; i < 8; i++) {
    w[i] =
      ((key[i * 4] as number) << 24) |
      ((key[i * 4 + 1] as number) << 16) |
      ((key[i * 4 + 2] as number) << 8) |
      (key[i * 4 + 3] as number);
  }
  for (let i = 8; i < 60; i++) {
    let t = w[i - 1] as number;
    if (i % 8 === 0) {
      // RotWord + SubWord + Rcon
      t =
        ((SBOX[(t >> 16) & 0xff] as number) << 24) |
        ((SBOX[(t >> 8) & 0xff] as number) << 16) |
        ((SBOX[t & 0xff] as number) << 8) |
        (SBOX[(t >> 24) & 0xff] as number);
      t ^= (RCON[(i / 8 - 1) | 0] as number) << 24;
    } else if (i % 8 === 4) {
      t =
        ((SBOX[(t >> 24) & 0xff] as number) << 24) |
        ((SBOX[(t >> 16) & 0xff] as number) << 16) |
        ((SBOX[(t >> 8) & 0xff] as number) << 8) |
        (SBOX[t & 0xff] as number);
    }
    w[i] = (w[i - 8] as number) ^ t;
  }
  const roundKeys = new Uint8Array(240);
  for (let i = 0; i < 60; i++) {
    roundKeys[i * 4] = (w[i] as number) >>> 24;
    roundKeys[i * 4 + 1] = ((w[i] as number) >>> 16) & 0xff;
    roundKeys[i * 4 + 2] = ((w[i] as number) >>> 8) & 0xff;
    roundKeys[i * 4 + 3] = (w[i] as number) & 0xff;
  }
  return roundKeys;
}

// State is 16 bytes in column-major order: state[4*col + row].

function addRoundKey(state: Uint8Array, roundKeys: Uint8Array, round: number): void {
  for (let i = 0; i < 16; i++) {
    state[i] = (state[i] as number) ^ (roundKeys[round * 16 + i] as number);
  }
}

function subBytes(state: Uint8Array): void {
  for (let i = 0; i < 16; i++) state[i] = SBOX[state[i] as number] as number;
}

function invSubBytes(state: Uint8Array): void {
  for (let i = 0; i < 16; i++) state[i] = INV_SBOX[state[i] as number] as number;
}

function shiftRows(state: Uint8Array): void {
  const t = new Uint8Array(16);
  // Row r is state[r], state[4+r], state[8+r], state[12+r]; shift left by r.
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      t[4 * c + r] = state[4 * ((c + r) % 4) + r] as number;
    }
  }
  state.set(t);
}

function invShiftRows(state: Uint8Array): void {
  const t = new Uint8Array(16);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      t[4 * c + r] = state[4 * ((c - r + 4) % 4) + r] as number;
    }
  }
  state.set(t);
}

function mixColumns(state: Uint8Array): void {
  for (let c = 0; c < 4; c++) {
    const i = 4 * c;
    const a0 = state[i] as number;
    const a1 = state[i + 1] as number;
    const a2 = state[i + 2] as number;
    const a3 = state[i + 3] as number;
    state[i] = gfMul(a0, 2) ^ gfMul(a1, 3) ^ a2 ^ a3;
    state[i + 1] = a0 ^ gfMul(a1, 2) ^ gfMul(a2, 3) ^ a3;
    state[i + 2] = a0 ^ a1 ^ gfMul(a2, 2) ^ gfMul(a3, 3);
    state[i + 3] = gfMul(a0, 3) ^ a1 ^ a2 ^ gfMul(a3, 2);
  }
}

function invMixColumns(state: Uint8Array): void {
  for (let c = 0; c < 4; c++) {
    const i = 4 * c;
    const a0 = state[i] as number;
    const a1 = state[i + 1] as number;
    const a2 = state[i + 2] as number;
    const a3 = state[i + 3] as number;
    state[i] = gfMul(a0, 14) ^ gfMul(a1, 11) ^ gfMul(a2, 13) ^ gfMul(a3, 9);
    state[i + 1] = gfMul(a0, 9) ^ gfMul(a1, 14) ^ gfMul(a2, 11) ^ gfMul(a3, 13);
    state[i + 2] = gfMul(a0, 13) ^ gfMul(a1, 9) ^ gfMul(a2, 14) ^ gfMul(a3, 11);
    state[i + 3] = gfMul(a0, 11) ^ gfMul(a1, 13) ^ gfMul(a2, 9) ^ gfMul(a3, 14);
  }
}

/** Encrypts one 16-byte block in place. `roundKeys` from expandKey256. */
export function encryptBlock(block: Uint8Array, roundKeys: Uint8Array): void {
  if (block.length !== 16) throw new Error("AES block must be 16 bytes");
  addRoundKey(block, roundKeys, 0);
  for (let round = 1; round <= 13; round++) {
    subBytes(block);
    shiftRows(block);
    mixColumns(block);
    addRoundKey(block, roundKeys, round);
  }
  subBytes(block);
  shiftRows(block);
  addRoundKey(block, roundKeys, 14);
}

/** Decrypts one 16-byte block in place. `roundKeys` from expandKey256. */
export function decryptBlock(block: Uint8Array, roundKeys: Uint8Array): void {
  if (block.length !== 16) throw new Error("AES block must be 16 bytes");
  addRoundKey(block, roundKeys, 14);
  for (let round = 13; round >= 1; round--) {
    invShiftRows(block);
    invSubBytes(block);
    addRoundKey(block, roundKeys, round);
    invMixColumns(block);
  }
  invShiftRows(block);
  invSubBytes(block);
  addRoundKey(block, roundKeys, 0);
}

/**
 * AES-256-CBC encrypt (no padding added here — the caller pads).
 * `data` must be a multiple of 16 bytes. Returns a new Uint8Array.
 */
export function cbcEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  if (data.length % 16 !== 0) throw new Error("CBC input must be a multiple of 16 bytes");
  if (iv.length !== 16) throw new Error("CBC IV must be 16 bytes");
  const roundKeys = expandKey256(key);
  const out = new Uint8Array(data.length);
  let prev = iv;
  for (let off = 0; off < data.length; off += 16) {
    const block = new Uint8Array(16);
    for (let i = 0; i < 16; i++) block[i] = (data[off + i] as number) ^ (prev[i] as number);
    encryptBlock(block, roundKeys);
    out.set(block, off);
    prev = block;
  }
  return out;
}

/**
 * AES-256-CBC decrypt (no unpadding here — the caller strips padding).
 * `data` must be a multiple of 16 bytes. Returns a new Uint8Array.
 */
export function cbcDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  if (data.length % 16 !== 0) throw new Error("CBC input must be a multiple of 16 bytes");
  if (iv.length !== 16) throw new Error("CBC IV must be 16 bytes");
  const roundKeys = expandKey256(key);
  const out = new Uint8Array(data.length);
  let prev = iv;
  for (let off = 0; off < data.length; off += 16) {
    const block = data.slice(off, off + 16);
    const cipherBlock = block.slice();
    decryptBlock(block, roundKeys);
    for (let i = 0; i < 16; i++) out[off + i] = (block[i] as number) ^ (prev[i] as number);
    prev = cipherBlock;
  }
  return out;
}
