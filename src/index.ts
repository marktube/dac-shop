// Worker entry point — M2 web ordering site + M3 /admin (DESIGN.md §5).
// Wires the web handlers to the live D1 binding, and the admin handlers
// to the admin env (Worker Secrets — never code; see docs/M3-NOTES.md).
// /wechat, /a/, /b/, /history and /assets return 404 until their
// milestones land (M4/M6/M8).
// Env note: there are no @cloudflare/workers-types in this repo (M1),
// so env.DB is cast to the small structural D1Like interface the data
// layer defines — the binding itself is declared in wrangler.toml.

import { handleWebRequest } from "../adapters/web/handlers.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { D1ShopDb, type D1Like } from "../adapters/web/db.ts";
import { APP_VERSION } from "./version.ts";

interface ShopEnv {
  DB: unknown;
  /** Salted SHA-256 of the owner passphrase (Worker Secret). */
  ADMIN_PASSPHRASE_HASH?: string;
  /** Salt for the passphrase hash (Worker Secret). */
  ADMIN_PASSPHRASE_SALT?: string;
  /** Optional WeCom group webhook URL for new-order alerts (Worker Secret). */
  WECOM_WEBHOOK_URL?: string;
}

export default {
  async fetch(request: Request, env: ShopEnv): Promise<Response> {
    const db = new D1ShopDb(env.DB as D1Like);
    const url = new URL(request.url);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/") || url.pathname.startsWith("/api/admin/")) {
      const adminEnv: AdminEnv = {
        passphraseHash: env.ADMIN_PASSPHRASE_HASH,
        passphraseSalt: env.ADMIN_PASSPHRASE_SALT,
        wecomWebhookUrl: env.WECOM_WEBHOOK_URL,
        version: APP_VERSION,
      };
      return handleAdminRequest(request, db, adminEnv);
    }
    return handleWebRequest(request, db);
  },
};
