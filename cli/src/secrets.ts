// Secret generation for the install wizard (M8). Secrets are generated
// locally, sent to Cloudflare as Worker Secrets, and printed ONCE at
// the end of the wizard — they are never written to a file, never
// committed, and never stored in the wizard state file. The admin
// passphrase scheme matches scripts/gen-admin-passphrase.mjs exactly
// (SHA-256 of salt + ":" + passphrase), so a wizard-generated
// passphrase works with the same /admin login code.

import { createHash, randomBytes } from "node:crypto";

/** WeChat MP callback Token: 32 hex chars (16 bytes, 128 bits). The
 *  MP console accepts 3–32 chars; 32 hex is the wizard's fixed shape. */
export function generateWechatToken(): string {
  return randomBytes(16).toString("hex");
}

export interface AdminPassphrase {
  /** Shown ONCE to the owner (store in a password manager). */
  passphrase: string;
  /** Worker Secret ADMIN_PASSPHRASE_SALT. */
  salt: string;
  /** Worker Secret ADMIN_PASSPHRASE_HASH. */
  hash: string;
}

/** 24 base64url chars (~143 bits) + 8-byte hex salt, same scheme as
 *  scripts/gen-admin-passphrase.mjs. */
export function generateAdminPassphrase(): AdminPassphrase {
  const passphrase = randomBytes(18).toString("base64url");
  const salt = randomBytes(8).toString("hex");
  const hash = createHash("sha256").update(`${salt}:${passphrase}`, "utf8").digest("hex");
  return { passphrase, salt, hash };
}

/** Generic random secret value (base64url, ~192 bits). */
export function generateSecretValue(): string {
  return randomBytes(24).toString("base64url");
}
