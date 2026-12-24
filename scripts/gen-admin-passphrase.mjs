#!/usr/bin/env node
// Generates the owner admin passphrase for /admin (DESIGN.md §12, M3).
// Prints three values ONCE — store the passphrase in a password manager,
// the other two as Cloudflare Worker Secrets. Nothing is written to disk
// and nothing is committed: re-running this script makes a NEW passphrase
// (the old one stops working as soon as the secrets are replaced).
//
//   node scripts/gen-admin-passphrase.mjs
//   wrangler secret put ADMIN_PASSPHRASE_HASH   # paste the hash below
//   wrangler secret put ADMIN_PASSPHRASE_SALT   # paste the salt below
//
// The Worker stores only the salted hash (SHA-256 of salt + ":" +
// passphrase); the passphrase itself exists nowhere except the printout
// below and the owner's password manager. To rotate: re-run, replace both
// secrets, then run the one SQL command printed below — it bumps the
// passphrase generation and revokes owner sessions together, so a login
// verified under the old passphrase cannot land after rotation
// (2026-12-24 audit; see docs/M3-NOTES.md).

import { createHash, randomBytes } from "node:crypto";

const PASSPHRASE_BYTES = 18; // 24 base64url chars, ~143 bits of entropy
const SALT_BYTES = 8; // 16 hex chars

const passphrase = randomBytes(PASSPHRASE_BYTES).toString("base64url");
const salt = randomBytes(SALT_BYTES).toString("hex");
const hash = createHash("sha256").update(`${salt}:${passphrase}`, "utf8").digest("hex");

console.log("Store the passphrase in a password manager (printed once, never in the repo):");
console.log(`  ADMIN_PASSPHRASE=${passphrase}`);
console.log("Set these two as Cloudflare Worker Secrets (wrangler secret put ...):");
console.log(`  ADMIN_PASSPHRASE_SALT=${salt}`);
console.log(`  ADMIN_PASSPHRASE_HASH=${hash}`);
console.log("Then bump the passphrase generation + revoke owner sessions (one command):");
console.log("  wrangler d1 execute dac-shop --remote --command \\");
console.log(
  '    "INSERT INTO settings (key, value, version) VALUES (\'admin.passphrase_generation\', \'1\', 1) ' +
    "ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(settings.value AS INTEGER) + 1 AS TEXT); " +
    "UPDATE sessions SET revoked = 1 WHERE role = 'owner'\"",
);
