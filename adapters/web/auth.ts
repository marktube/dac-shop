// Admin authentication (DESIGN.md §12, Claude P0-7 as adopted in v0.3).
// The owner passphrase is never stored: only its salted SHA-256 hash lives
// in a Worker Secret (ADMIN_PASSPHRASE_HASH + ADMIN_PASSPHRASE_SALT; see
// scripts/gen-admin-passphrase.mjs). A successful login exchanges the
// passphrase for a revocable, expiring session row (sessions table) and a
// HttpOnly; Secure; SameSite cookie carrying a 128-bit random token — only
// the token's hash is stored. CSRF tokens are derived from the session
// token (HMAC-free: SHA-256(token + ":csrf")), so no extra column is
// needed. Login attempts are rate-limited per client IP (best effort,
// per-isolate memory — see RateLimiter).
// Pure functions + one small stateful class; no D1 access here.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Session lifetime: 12 hours. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** Staff/manager join code + joined-session lifetime (2026-12-18):
 *  effectively permanent — both stay valid until the owner generates a
 *  new join code for that role, which invalidates the old unused codes
 *  and revokes that role's sessions. Stored as a far-future expiry so
 *  the existing expires_at checks keep working. */
export const JOIN_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;
/** Login / staff-join attempts allowed per IP per window. */
export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

/** __Host- prefix (2026-12-24 audit): the browser only accepts this
 *  cookie from the exact host over HTTPS with Path=/ and no Domain,
 *  so a sibling subdomain cannot plant/toss a session cookie for the
 *  shop. Renaming logs existing sessions out once. */
export const ADMIN_COOKIE_NAME = "__Host-admin_session";

/** Generates a fresh 128-bit session token (base64url, 22 chars). */
export function generateSessionToken(): string {
  return randomBytes(16).toString("base64url");
}

/** SHA-256 hex of a token — the only form ever stored in D1. */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Salted passphrase hash: SHA-256(salt + ":" + passphrase). */
export function hashPassphrase(passphrase: string, salt: string): string {
  return createHash("sha256").update(`${salt}:${passphrase}`, "utf8").digest("hex");
}

/** Constant-time comparison of two hex strings (false on length mismatch). */
export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** Checks a login candidate against the stored salt + hash. */
export function verifyPassphrase(
  candidate: string,
  salt: string,
  expectedHash: string,
): boolean {
  if (!candidate || !salt || !expectedHash) return false;
  return safeEqualHex(hashPassphrase(candidate, salt), expectedHash);
}

/** CSRF token for a session, derived from the raw session token. */
export function deriveCsrfToken(sessionToken: string): string {
  return createHash("sha256").update(`${sessionToken}:csrf`, "utf8").digest("hex");
}

export function verifyCsrfToken(sessionToken: string, candidate: string): boolean {
  if (!candidate) return false;
  return safeEqualHex(deriveCsrfToken(sessionToken), candidate);
}

/** Parses a Cookie header into a name -> value map. Fail-closed
 *  (2026-12-24 audit): a malformed percent-encoding is treated as an
 *  absent cookie instead of throwing, and a name that appears more
 *  than once (cookie tossing) is dropped entirely rather than
 *  letting ordering pick the winner. */
export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const seen = new Set<string>();
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    if (seen.has(name)) {
      delete out[name];
      continue;
    }
    seen.add(name);
    const value = part.slice(idx + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      // Malformed percent-encoding: absent, not an exception.
    }
  }
  return out;
}

/** Builds the admin session cookie (HttpOnly; Secure; SameSite=Lax; Path=/). */
export function adminSessionCookie(token: string, maxAgeSeconds: number): string {
  return (
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}; ` +
    `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`
  );
}

/** Expired admin session cookie (logout). */
export function clearAdminSessionCookie(): string {
  return `${ADMIN_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

/** Best-effort per-IP failure counter (per-isolate memory). */
export class RateLimiter {
  private readonly attempts = new Map<string, { count: number; windowStart: number }>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;

  constructor(maxAttempts: number = LOGIN_MAX_ATTEMPTS, windowMs: number = LOGIN_WINDOW_MS) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
  }

  /** True when the key is currently blocked (too many failures in the window). */
  isBlocked(key: string, nowMs: number): boolean {
    const entry = this.attempts.get(key);
    if (!entry) return false;
    if (nowMs - entry.windowStart >= this.windowMs) {
      this.attempts.delete(key);
      return false;
    }
    return entry.count >= this.maxAttempts;
  }

  /** Records a failed attempt. */
  recordFailure(key: string, nowMs: number): void {
    const entry = this.attempts.get(key);
    if (!entry || nowMs - entry.windowStart >= this.windowMs) {
      this.attempts.set(key, { count: 1, windowStart: nowMs });
      return;
    }
    entry.count += 1;
  }

  /** Clears the counter (after a successful login). */
  reset(key: string): void {
    this.attempts.delete(key);
  }
}

/** Client IP for rate limiting: Cloudflare's header, else "unknown". */
export function clientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}
