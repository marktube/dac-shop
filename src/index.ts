// Worker entry point — M2 web ordering site + M3 /admin + M4 /wechat & /a/
// + M6 AI long answers (queue consumer + cron sweep).
// (DESIGN.md §5). Wires the web handlers to the live D1 binding, the
// admin handlers to the admin env, and the WeChat adapter to the WeChat
// env (Worker Secrets — never code; see docs/M4-NOTES.md). Product images
// stream from the R2 binding via /assets/* (M2.1). AI long answers run
// through the Workers AI binding (M6, no key) and the dac-shop-ai queue.
// /b/ and /history return 404 until their milestones land (M5/M6).
// Env note: there are no @cloudflare/workers-types in this repo (M1),
// so env.DB is cast to the small structural D1Like interface the data
// layer defines — the binding itself is declared in wrangler.toml.

import { handleWebRequest } from "../adapters/web/handlers.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import type { R2BucketLike, R2UploadBucketLike } from "../adapters/web/assets.ts";
import {
  handleAnswerRequest,
  handleWechatRequest,
  type QueueSender,
  type WechatEnv,
  type WechatHandlerOptions,
} from "../adapters/wechat/index.ts";
import { processAiQueueBatch, type AiQueueMessage, type QueueBatchLike } from "../adapters/ai/consumer.ts";
import { sweepStaleAi } from "../adapters/ai/sweep.ts";
import type { AiBindingLike } from "../adapters/ai/workersai.ts";
import { D1ShopDb, type D1Like } from "../adapters/web/db.ts";
import { APP_VERSION } from "./version.ts";

interface ShopEnv {
  DB: unknown;
  /** R2 bucket for product images (DESIGN.md §2.3, M2.1). */
  ASSETS?: unknown;
  /** Workers AI binding (M6, `[ai]` in wrangler.toml — no key). */
  AI?: unknown;
  /** Queue producer binding for long AI answers (M6). */
  AI_QUEUE?: unknown;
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
  /** Cloudflare Turnstile secret key (Worker Secret, M2.10) — the
   *  site key is public and lives in adapters/web/turnstile.ts; the
   *  secret is set by the owner in the dashboard and never in code. */
  TURNSTILE_SECRET_KEY?: string;
}

export default {
  async fetch(request: Request, env: ShopEnv): Promise<Response> {
    const db = new D1ShopDb(env.DB as D1Like);
    const url = new URL(request.url);
    // M6: the WeChat callback and the /a/ pages share the AI options
    // (Workers AI binding + queue producer).
    const aiOpts: WechatHandlerOptions = {
      aiBinding: env.AI as AiBindingLike | undefined,
      queue: env.AI_QUEUE as QueueSender | undefined,
    };
    if (url.pathname === "/wechat") {
      const wechatEnv: WechatEnv = {
        token: env.WECHAT_TOKEN,
        appid: env.WECHAT_APPID,
        encodingAesKey: env.WECHAT_ENCODING_AES_KEY,
        ghId: env.WECHAT_GH_ID,
        openidHmacSecret: env.OPENID_HMAC_SECRET,
      };
      return handleWechatRequest(request, db, wechatEnv, aiOpts);
    }
    if (url.pathname.startsWith("/a/")) {
      return handleAnswerRequest(request, db, aiOpts);
    }
    // News articles (0008) are public storefront pages. Routed
    // explicitly (not left to the fallthrough below) so the path is
    // covered by a router-level test — the /staff 404 lesson.
    if (url.pathname.startsWith("/news/")) {
      return handleWebRequest(request, db, {
        assets: env.ASSETS as R2BucketLike | undefined,
        turnstileSecret: env.TURNSTILE_SECRET_KEY,
      });
    }
    // Every non-owner area must route here too — the /staff move once
    // shipped handler-level and still 404d live because this condition
    // only listed /admin. /manager joins the same list, with a
    // router-level test to prove it (test/router.test.ts).
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/") || url.pathname.startsWith("/api/admin/") || url.pathname === "/staff" || url.pathname.startsWith("/staff/") || url.pathname === "/manager" || url.pathname.startsWith("/manager/")) {
      const adminEnv: AdminEnv = {
        passphraseHash: env.ADMIN_PASSPHRASE_HASH,
        passphraseSalt: env.ADMIN_PASSPHRASE_SALT,
        wecomWebhookUrl: env.WECOM_WEBHOOK_URL,
        version: APP_VERSION,
        // M8: product-image uploads write to the same R2 bucket the
        // storefront serves /assets/* from.
        assets: env.ASSETS as R2UploadBucketLike | undefined,
      };
      return handleAdminRequest(request, db, adminEnv);
    }
    return handleWebRequest(request, db, {
      assets: env.ASSETS as R2BucketLike | undefined,
      turnstileSecret: env.TURNSTILE_SECRET_KEY,
    });
  },

  /** Queue consumer for long AI answers (M6, DESIGN.md §4.2). The
   *  batch is processed message by message; each message is acked
   *  once it is accounted for in D1 (see adapters/ai/consumer.ts). */
  async queue(batch: QueueBatchLike<AiQueueMessage>, env: ShopEnv): Promise<void> {
    const db = new D1ShopDb(env.DB as D1Like);
    await processAiQueueBatch(batch, {
      db,
      aiBinding: env.AI as AiBindingLike | undefined,
    });
  },

  /** Cron sweep for stale AI answers (M6, DESIGN.md §4.2; trigger in
   *  wrangler.toml, every 15 minutes). Fails pending answers/tasks
   *  whose generation never completed, so the /a/ page shows the
   *  failure state instead of "generating" forever. */
  async scheduled(_event: unknown, env: ShopEnv): Promise<void> {
    const db = new D1ShopDb(env.DB as D1Like);
    const { answers, tasks } = await sweepStaleAi(db, Date.now());
    if (answers > 0 || tasks > 0) {
      console.log(`AI sweep: marked ${answers} stale answers and ${tasks} stale tasks as failed`);
    }
  },
};
