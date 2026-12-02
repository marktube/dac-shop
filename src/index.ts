// Worker entry point — M2 web ordering site + M3 /admin + M4 /wechat & /a/
// (DESIGN.md §5). Wires the web handlers to the live D1 binding, the
// admin handlers to the admin env, and the WeChat adapter to the WeChat
// env (Worker Secrets — never code; see docs/M4-NOTES.md). Product images
// stream from the R2 binding via /assets/* (M2.1).
// /b/ and /history return 404 until their milestones land (M5/M6).
// Env note: there are no @cloudflare/workers-types in this repo (M1),
// so env.DB is cast to the small structural D1Like interface the data
// layer defines — the binding itself is declared in wrangler.toml.

import { handleWebRequest } from "../adapters/web/handlers.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import type { R2BucketLike } from "../adapters/web/assets.ts";
import {
  handleAnswerPage,
  handleWechatRequest,
  type WechatEnv,
} from "../adapters/wechat/index.ts";
import {
  decodeAesKey,
  decryptWechatMessage,
  parseEncryptEnvelope,
} from "../adapters/wechat/crypto.ts";
import { D1ShopDb, type D1Like } from "../adapters/web/db.ts";
import { APP_VERSION } from "./version.ts";

interface ShopEnv {
  DB: unknown;
  /** R2 bucket for product images (DESIGN.md §2.3, M2.1). */
  ASSETS?: unknown;
  /** Salted SHA-256 of the owner passphrase (Worker Secret). */
  ADMIN_PASSPHRASE_HASH?: string;
  /** Salt for the passphrase hash (Worker Secret). */
  ADMIN_PASSPHRASE_SALT?: string;
  /** Optional WeCom group webhook URL for new-order alerts (Worker Secret). */
  WECOM_WEBHOOK_URL?: string;
  /** WeChat Official Account token (Worker Secret, M4). */
  WECHAT_TOKEN?: string;
  /** WeChat Official Account AppID (Worker Secret, M4). */
  WECHAT_APPID?: string;
  /** WeChat EncodingAESKey, 43 chars (Worker Secret, M4). */
  WECHAT_ENCODING_AES_KEY?: string;
  /** Optional official-account original ID, gh_xxx (Worker Secret, M4). */
  WECHAT_GH_ID?: string;
  /** Secret for HMAC(openid) (Worker Secret, M4). */
  OPENID_HMAC_SECRET?: string;
}

export default {
  async fetch(request: Request, env: ShopEnv): Promise<Response> {
    const db = new D1ShopDb(env.DB as D1Like);
    const url = new URL(request.url);
    // TEMPORARY diagnostic (2026-12-02): decrypts a supplied ciphertext
    // with the live key and returns the result, to isolate whether the
    // live decrypt itself is broken. Remove after use.
    if (url.pathname === "/__debug-decrypt" && request.method === "POST") {
      const raw = await request.text();
      const encrypt = parseEncryptEnvelope(raw) ?? raw.trim();
      try {
        const key = decodeAesKey(env.WECHAT_ENCODING_AES_KEY ?? "");
        const out = decryptWechatMessage(encrypt, key);
        return new Response(
          JSON.stringify({ ok: true, xml: out.xml.slice(0, 300), appid: out.appid }),
          { headers: { "content-type": "application/json" } },
        );
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String(e) }), {
          headers: { "content-type": "application/json" },
        });
      }
    }
    if (url.pathname === "/wechat") {
      const wechatEnv: WechatEnv = {
        token: env.WECHAT_TOKEN,
        appid: env.WECHAT_APPID,
        encodingAesKey: env.WECHAT_ENCODING_AES_KEY,
        ghId: env.WECHAT_GH_ID,
        openidHmacSecret: env.OPENID_HMAC_SECRET,
      };
      return handleWechatRequest(request, db, wechatEnv);
    }
    if (url.pathname.startsWith("/a/")) {
      return handleAnswerPage(request, db);
    }
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/") || url.pathname.startsWith("/api/admin/")) {
      const adminEnv: AdminEnv = {
        passphraseHash: env.ADMIN_PASSPHRASE_HASH,
        passphraseSalt: env.ADMIN_PASSPHRASE_SALT,
        wecomWebhookUrl: env.WECOM_WEBHOOK_URL,
        version: APP_VERSION,
      };
      return handleAdminRequest(request, db, adminEnv);
    }
    return handleWebRequest(request, db, { assets: env.ASSETS as R2BucketLike | undefined });
  },
};
