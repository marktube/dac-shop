// Identity helpers (DESIGN.md §6.1, §6.4, §7).
// Lookup tokens are 128-bit random values; only their SHA-256 hash is
// stored (order_lookup_tokens / answers tables). The pickup number is a
// per-day sequence used for display at the counter only — never a
// credential. OpenIDs are stored as HMACs, never raw.
// Pure functions; the HMAC key is passed in by the caller — this module
// never reads the environment, so it stays unit-testable.

import { createHmac, createHash, randomBytes } from "node:crypto";

/** Generates a fresh 128-bit order-lookup token, base64url (22 chars). */
export function generateLookupToken(): string {
  return randomBytes(16).toString("base64url");
}

/** Generates a fresh 128-bit token as lowercase hex (32 chars). */
export function generateLookupTokenHex(): string {
  return randomBytes(16).toString("hex");
}

/** SHA-256 hex of a token — the only form ever stored in D1. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Next pickup number for the day, given the day's last issued number
 * (0 when no order exists yet for that day — see order_counters).
 */
export function nextPickupNo(lastNo: number): number {
  if (!Number.isInteger(lastNo) || lastNo < 0) {
    throw new RangeError(`Invalid last pickup number: ${lastNo}`);
  }
  return lastNo + 1;
}

/** Display form of a pickup number (zero-padded, e.g. 7 -> "007"). */
export function formatPickupNo(no: number): string {
  if (!Number.isInteger(no) || no <= 0) {
    throw new RangeError(`Invalid pickup number: ${no}`);
  }
  return String(no).padStart(3, "0");
}

/**
 * HMAC-SHA-256 of an identifier (e.g. an openid) under a caller-supplied
 * secret. The secret must come from a Worker Secret, never from code.
 */
export function hmacIdentifier(identifier: string, secret: string | Buffer): string {
  if (!secret || (typeof secret === "string" && secret.length === 0)) {
    throw new Error("hmacIdentifier requires a non-empty secret");
  }
  return createHmac("sha256", secret).update(identifier, "utf8").digest("hex");
}
