// /admin routes (DESIGN.md §5, §12, §12.1, §9.2).
// All routes fail closed: without a valid, unexpired, unrevoked session
// the HTML pages redirect to /admin/login and the JSON APIs answer 401.
// Roles: owner (everything), staff (orders list/detail + status moves
// only — menu, news, settings, staff codes and the status page are
// owner/manager only), and manager / 产品经理 (menu + news — products,
// sold-out, delist, image upload, announcements; no orders, settings,
// staff codes or status page). Each role
// has its own area: /admin, /staff, /manager; a session visiting another
// role's HTML area is redirected to its own home (§9.3).
// Login/join are form POSTs guarded by a double-submit CSRF token
// (2026-12-24 audit: a cross-site post could otherwise overwrite a
// live session cookie with a lower-privilege one) and rate-limited
// per IP. Logout is POST-only with the session CSRF token. Every
// other POST requires the CSRF token derived from the session
// (header x-csrf-token, or _csrf in a JSON body / form field). The
// owner passphrase itself is
// never stored: only its salted hash lives in Worker Secrets (see
// scripts/gen-admin-passphrase.mjs).

import { randomBytes } from "node:crypto";
import {
  ORDER_TRANSITIONS,
  OrderTransitionError,
  type OrderStatus,
} from "../../core/order.ts";
import { MenuError, validateProduct, type MenuOptionGroup, type MenuProduct } from "../../core/menu.ts";
import { hashToken } from "../../core/identity.ts";
import {
  ADMIN_COOKIE_NAME,
  FORM_CSRF_COOKIE_NAME,
  JOIN_TTL_MS,
  RateLimiter,
  SESSION_TTL_MS,
  adminSessionCookie,
  clientIp,
  clearAdminSessionCookie,
  deriveCsrfToken,
  formCsrfCookie,
  generateFormCsrfToken,
  generateSessionToken,
  hashSessionToken,
  parseCookies,
  verifyCsrfToken,
  verifyFormCsrf,
  verifyPassphrase,
} from "./auth.ts";
import {
  DbConflictError,
  PayStatusError,
  PaymentRequiredError,
  shopDateString,
  type AnnouncementInput,
  type OrderRow,
  type ProductInput,
  type ProductLineInput,
  type ProductLineRow,
  type ProductRow,
  type SessionRow,
  type ShopDb,
} from "./db.ts";
import { loadShopConfig, type ShopConfig } from "./config.ts";
import { BRAND_SETTINGS_FIELDS, validateBrandFieldValue } from "./brand-settings.ts";
import { deliverPendingAlerts, type FetchFn } from "../notify/wecom.ts";
import {
  HTML_UPLOAD_MAX_BYTES,
  IMAGE_UPLOAD_MAX_BYTES,
  UPLOADABLE_IMAGE_TYPES,
  htmlUploadKey,
  imageUploadKey,
  randomHex12,
  type R2UploadBucketLike,
} from "./assets.ts";
import { renderErrorPage, ORDER_STATUS_LABELS } from "./render.ts";
import {
  renderAdminLogin,
  renderAdminMenu,
  renderAdminNews,
  renderAdminOrderDetail,
  renderAdminOrders,
  renderAdminSettings,
  renderAdminStatus,
  renderManagerJoin,
  renderStaffJoin,
  type AdminPageContext,
} from "./admin-render.ts";

export interface AdminEnv {
  passphraseHash?: string | undefined;
  passphraseSalt?: string | undefined;
  wecomWebhookUrl?: string | undefined;
  version: string;
  fetchFn?: FetchFn | undefined;
  /** R2 bucket for product-image uploads (M8); undefined = uploads 503. */
  assets?: R2UploadBucketLike | undefined;
}

export interface AdminOptions {
  now?: (() => number) | undefined;
  /** Injectable rate limiter (tests pass a fresh one; production uses a
   *  module-level instance so the counters survive across requests). */
  limiter?: RateLimiter | undefined;
  /** Injectable upload quota (tests pass a fresh one; production
   *  uses a module-level instance). 2026-12-24 audit. */
  uploadLimiter?: RateLimiter | undefined;
}

const defaultLimiter = new RateLimiter();
/** Upload quota (2026-12-24 audit): 30 uploads/hour per session
 *  across image + HTML, so a manager session cannot accumulate
 *  unbounded R2 objects. Per-isolate memory like the login limiter
 *  (best effort — see RateLimiter); attempts count, not just
 *  successes, so rejected oversize/type probes are bounded too. */
const defaultUploadLimiter = new RateLimiter(30, 60 * 60 * 1000);
const MAX_BODY_BYTES = 1_000_000;
/** Login/join/logout forms carry only a credential + CSRF token. */
const MAX_FORM_BYTES = 16_384;
/** Multipart cap: the 5 MB file limit plus form overhead. */
const MAX_UPLOAD_BYTES = Math.max(IMAGE_UPLOAD_MAX_BYTES, HTML_UPLOAD_MAX_BYTES) + 65_536;
const ADMIN_PAGE_LIMIT = 50;
const STAFF_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Admin response hardening (2026-12-24 audit): admin HTML/JSON
 *  carries customer data and the CSRF token, so it must never be
 *  stored by a browser/shared cache (no-store) nor framed by
 *  another page (frame-ancestors / X-Frame-Options). Applied
 *  centrally here so every admin/staff/manager HTML and API JSON
 *  response — and admin redirects — carries them. */
const ADMIN_SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
};

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...ADMIN_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function htmlResponse(html: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
      ...ADMIN_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function redirect(location: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 302,
    headers: { location, ...ADMIN_SECURITY_HEADERS, ...extraHeaders },
  });
}

function errorJson(code: string, message: string, status: number): Response {
  return jsonResponse({ error: code, message }, status);
}

/** Bounded body read (2026-12-24 audit): reject on a declared
 *  Content-Length over the cap before reading anything, then
 *  stream with a hard byte cap and abort as soon as it is
 *  exceeded — bodies are never fully buffered past the limit
 *  before being checked. Throws Error("Request body is too
 *  large") on overflow. */
async function readBodyBounded(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("Request body is too large");
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Stop reading here: memory stays bounded by the cap and
        // the runtime discards the rest of the unread body.
        throw new Error("Request body is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Bounded form read (2026-12-24 audit): cap the raw bytes first,
 *  only then hand them to the platform form parser. */
async function readFormBounded(request: Request, maxBytes: number): Promise<FormData> {
  const bytes = await readBodyBounded(request, maxBytes);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, { method: "POST", headers, body: bytes }).formData();
}

async function readJsonBody(request: Request): Promise<unknown> {
  const bytes = await readBodyBounded(request, MAX_BODY_BYTES);
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new Error("Request body is not valid JSON");
  }
}

/** Login page with a fresh double-submit token (2026-12-24 audit):
 *  the hidden field and the __Host-form_csrf cookie are issued
 *  together on every render, including error re-renders, so a
 *  retry always carries a matching pair. */
function loginPage(
  config: ShopConfig,
  opts: { configured: boolean; error?: string },
  status = 200,
): Response {
  const csrfToken = generateFormCsrfToken();
  return htmlResponse(renderAdminLogin(config, { ...opts, csrfToken }), status, {
    "set-cookie": formCsrfCookie(csrfToken),
  });
}

/** Join page, same double-submit issuance as loginPage. */
function joinPage(
  config: ShopConfig,
  role: "staff" | "manager",
  error?: string,
  status = 200,
): Response {
  const csrfToken = generateFormCsrfToken();
  const render = role === "manager" ? renderManagerJoin : renderStaffJoin;
  return htmlResponse(render(config, { error, csrfToken }), status, {
    "set-cookie": formCsrfCookie(csrfToken),
  });
}

/** Double-submit check for a login/join POST (2026-12-24 audit). */
function formCsrfOk(request: Request, form: FormData): boolean {
  const cookies = parseCookies(request.headers.get("cookie"));
  return verifyFormCsrf(cookies[FORM_CSRF_COOKIE_NAME], String(form.get("_csrf") ?? ""));
}

/** Per-session upload quota (2026-12-24 audit): one shared counter
 *  across image + HTML uploads, keyed by the session token hash so
 *  no raw token is retained in the limiter map. */
function uploadQuotaOk(opts: AdminOptions, authed: AuthedSession, nowMs: number): boolean {
  const limiter = opts.uploadLimiter ?? defaultUploadLimiter;
  return limiter.hit(`upload:${hashSessionToken(authed.rawToken)}`, nowMs);
}

function generateStaffCode(): string {
  const bytes = randomBytes(16);
  let out = "";
  for (const b of bytes) out += STAFF_CODE_ALPHABET[b % STAFF_CODE_ALPHABET.length];
  return out;
}

function adminOrderJson(order: OrderRow): Record<string, unknown> {
  return {
    order_uuid: order.order_uuid,
    pickup_no: order.pickup_no,
    order_date: order.order_date,
    order_status: order.order_status,
    pay_status: order.pay_status,
    fulfillment_mode: order.fulfillment_mode,
    customer_name: order.customer_name,
    total_amount: order.total_amount,
    currency_unit: order.currency_unit,
    minor_unit: order.minor_unit,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}

interface AuthedSession {
  session: SessionRow;
  rawToken: string;
}

/** Resolves the admin session cookie to a live session row, or null. */
async function resolveSession(
  request: Request,
  db: ShopDb,
  nowMs: number,
): Promise<AuthedSession | null> {
  const cookies = parseCookies(request.headers.get("cookie"));
  const rawToken = cookies[ADMIN_COOKIE_NAME];
  if (!rawToken) return null;
  const session = await db.getSessionByHash(hashSessionToken(rawToken));
  if (!session || session.revoked !== 0 || session.expires_at <= nowMs) return null;
  return { session, rawToken };
}

function pageContext(
  config: ShopConfig,
  authed: AuthedSession,
  env: AdminEnv,
  basePath = "/admin",
): AdminPageContext {
  return {
    config,
    role: authed.session.role as "owner" | "staff" | "manager",
    csrfToken: deriveCsrfToken(authed.rawToken),
    version: env.version,
    webhookConfigured: Boolean(env.wecomWebhookUrl),
    basePath,
  };
}

/** Display name for a session role, used in deny messages and the nav. */
export function roleLabel(role: string): string {
  return role === "manager" ? "产品经理" : role === "staff" ? "店员" : "店主";
}

/** Home area for a role: owner /admin, staff /staff, manager /manager. */
function homeFor(role: string): string {
  return role === "staff" ? "/staff" : role === "manager" ? "/manager" : "/admin";
}

function isConfigured(env: AdminEnv): boolean {
  return Boolean(env.passphraseHash && env.passphraseSalt);
}

/** Main admin entry: routes /admin/* and /api/admin/* over a ShopDb. */
export async function handleAdminRequest(
  request: Request,
  db: ShopDb,
  env: AdminEnv,
  opts: AdminOptions = {},
): Promise<Response> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const limiter = opts.limiter ?? defaultLimiter;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const config = await loadShopConfig(db);
  const isApi = path.startsWith("/api/admin/");

  // Public pages: login + staff join + manager join.
  if (method === "GET" && path === "/admin/login") {
    const authed = await resolveSession(request, db, nowMs);
    if (authed) return redirect(homeFor(authed.session.role));
    return loginPage(config, { configured: isConfigured(env) });
  }
  if (method === "POST" && path === "/admin/login") {
    return handleLogin(request, db, env, limiter, config, nowMs);
  }
  // Staff join lives at /staff/join. The old /admin/staff/join URL (given
  // to the owner before the move) redirects there so it does not break.
  if (method === "GET" && path === "/staff/join") {
    return joinPage(config, "staff");
  }
  if (method === "POST" && path === "/staff/join") {
    return handleJoin(request, db, limiter, config, nowMs, "staff");
  }
  if (path === "/admin/staff/join") {
    return redirect("/staff/join");
  }
  // Manager join lives at /manager/join — same join-code flow as
  // staff, but the code grants the manager role (menu only).
  if (method === "GET" && path === "/manager/join") {
    return joinPage(config, "manager");
  }
  if (method === "POST" && path === "/manager/join") {
    return handleJoin(request, db, limiter, config, nowMs, "manager");
  }

  // Everything else needs a session — fail closed.
  const authed = await resolveSession(request, db, nowMs);
  if (!authed) {
    if (isApi) return errorJson("UNAUTHORIZED", "需要店长登录", 401);
    if (path === "/staff" || path.startsWith("/staff/")) return redirect("/staff/join");
    if (path === "/manager" || path.startsWith("/manager/")) return redirect("/manager/join");
    return redirect("/admin/login");
  }
  const isOwner = authed.session.role === "owner";
  const isManager = authed.session.role === "manager";
  const home = homeFor(authed.session.role);

  // Session recheck after the body is read (2026-12-24 audit): the
  // session was resolved before the attacker-paced body arrived, so a
  // revocation landing during that wait must still stop the action.
  // Re-reads the row (revoked / expires / role) at dispatch time.
  const recheckSession = async (): Promise<AuthedSession | null> => {
    const freshNow = opts.now ? opts.now() : Date.now();
    const session = await db.getSessionByHash(hashSessionToken(authed.rawToken));
    if (!session || session.revoked !== 0 || session.expires_at <= freshNow) return null;
    if (session.role !== authed.session.role) return null;
    return { session, rawToken: authed.rawToken };
  };

  // Logout (2026-12-24 audit): POST-only with the session CSRF
  // token (x-csrf-token header or _csrf form field). A GET — e.g. a
  // cross-site top-level navigation, which still carries the
  // SameSite=Lax cookie — must never revoke the session.
  const logoutTarget =
    path === "/admin/logout"
      ? "/admin/login"
      : path === "/staff/logout"
        ? "/staff/join"
        : path === "/manager/logout"
          ? "/manager/join"
          : null;
  if (logoutTarget !== null) {
    if (method !== "POST") {
      return htmlResponse(renderErrorPage(config, 405, "退出登录需要 POST 请求"), 405, {
        allow: "POST",
      });
    }
    let token = request.headers.get("x-csrf-token") ?? "";
    if (!token) {
      try {
        const form = await readFormBounded(request, MAX_FORM_BYTES);
        token = String(form.get("_csrf") ?? "");
      } catch {
        token = "";
      }
    }
    if (!verifyCsrfToken(authed.rawToken, token)) {
      return htmlResponse(renderErrorPage(config, 403, "CSRF 校验失败，请刷新页面重试"), 403);
    }
    // Recheck after the body wait (2026-12-24 audit), as elsewhere.
    if (!(await recheckSession())) return redirect(logoutTarget);
    await db.revokeSession(hashSessionToken(authed.rawToken));
    return redirect(logoutTarget, { "set-cookie": clearAdminSessionCookie() });
  }

  // Each role has its own HTML area: a session visiting another role's
  // area is sent home instead of being shown a 403 page. (APIs keep
  // their own per-endpoint 403s below.) The news page exists in both
  // the owner and manager areas (0008), so those two cross-redirect
  // to each other's copy instead of home; staff still go home.
  if (!isApi) {
    if (path === "/admin/news" && isManager) return redirect("/manager/news");
    if (path === "/manager/news" && isOwner) return redirect("/admin/news");
    if (path.startsWith("/admin") && !isOwner) return redirect(home);
    if ((path === "/staff" || path.startsWith("/staff/")) && authed.session.role !== "staff") {
      return redirect(home);
    }
    if ((path === "/manager" || path.startsWith("/manager/")) && !isManager) {
      return redirect(home);
    }
  }
  const ctx = pageContext(config, authed, env);

  try {
    // --- HTML pages -------------------------------------------------------
    // The orders list and order detail are shared by the owner area
    // (/admin) and the staff area (/staff); only the link base differs.
    const ordersList = async (basePath: string): Promise<Response> => {
      const areaCtx = pageContext(config, authed, env, basePath);
      const filter = {
        status: url.searchParams.get("status") ?? "",
        order_date: url.searchParams.get("date") ?? shopDateString(nowMs, config.timezone),
        q: url.searchParams.get("q") ?? "",
        page: Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1),
      };
      const { orders, total } = await db.listOrders({
        status: filter.status || undefined,
        order_date: filter.order_date || undefined,
        pickupNo: filter.q || undefined,
        limit: ADMIN_PAGE_LIMIT,
        offset: (filter.page - 1) * ADMIN_PAGE_LIMIT,
      });
      // Poll baseline: the newest update on this page. When the filtered
      // list is empty the reduce would yield 0, and the poll would then
      // report every historical order as a "new update" (the Dec 2026
      // false "50 个订单更新" banner). Fall back to now so only changes
      // after this render count.
      const maxUpdatedAt =
        orders.length > 0
          ? orders.reduce((m, o) => Math.max(m, o.updated_at), 0)
          : nowMs;
      return htmlResponse(renderAdminOrders(areaCtx, orders, total, filter, maxUpdatedAt));
    };
    const orderDetail = async (uuid: string, basePath: string): Promise<Response> => {
      const order = await db.getOrderByUuid(uuid);
      if (!order) return htmlResponse(renderErrorPage(config, 404, "订单不存在"), 404);
      const events = await db.listOrderEvents(order.order_uuid);
      const next = [...(ORDER_TRANSITIONS[order.order_status as OrderStatus] ?? [])];
      return htmlResponse(
        renderAdminOrderDetail(pageContext(config, authed, env, basePath), order, events, next),
      );
    };
    if (method === "GET" && path === "/admin") {
      return ordersList("/admin");
    }
    if (method === "GET" && path === "/staff") {
      return ordersList("/staff");
    }
    // The manager area is the menu page plus the news page (0008):
    // view/create/edit products, sold-out toggle, delist/relist,
    // image upload, announcements. Nothing else lives here — orders,
    // settings and status are other roles' areas and the area
    // redirect above already sent those sessions home.
    if (method === "GET" && path === "/manager") {
      const products = await db.listProducts();
      const lines = await db.listProductLines();
      return htmlResponse(renderAdminMenu(pageContext(config, authed, env, "/manager"), products, lines));
    }
    if (method === "GET" && path === "/admin/menu") {
      if (!isOwner) return htmlResponse(renderErrorPage(config, 403, `${roleLabel(authed.session.role)}账号没有菜单管理权限`), 403);
      const products = await db.listProducts();
      const lines = await db.listProductLines();
      return htmlResponse(renderAdminMenu(ctx, products, lines));
    }
    // News management (0008): same page in the owner area
    // (/admin/news) and the manager area (/manager/news); the area
    // redirect above keeps staff out and cross-redirects owner and
    // manager to their own copy.
    if (method === "GET" && path === "/admin/news") {
      const announcements = await db.listAnnouncements();
      return htmlResponse(renderAdminNews(ctx, announcements));
    }
    if (method === "GET" && path === "/manager/news") {
      const announcements = await db.listAnnouncements();
      return htmlResponse(
        renderAdminNews(pageContext(config, authed, env, "/manager"), announcements),
      );
    }
    if (method === "GET" && path === "/admin/settings") {
      if (!isOwner) return htmlResponse(renderErrorPage(config, 403, `${roleLabel(authed.session.role)}账号没有设置权限`), 403);
      const settings = await db.listSettings();
      return htmlResponse(
        renderAdminSettings(ctx, settings, config.limits, config.paused),
      );
    }
    if (method === "GET" && path === "/admin/status") {
      if (!isOwner) return htmlResponse(renderErrorPage(config, 403, `${roleLabel(authed.session.role)}账号没有状态页权限`), 403);
      const shopDate = shopDateString(nowMs, config.timezone);
      const [ordersByStatus, products, outboxPending, outboxFailed, failedAnswers, latestWx, latestReport, payments] =
        await Promise.all([
          db.countOrdersByStatus(shopDate),
          db.countProducts(),
          db.countPendingOutbox(),
          db.countFailedOutbox(),
          db.countFailedAnswers(),
          db.getLatestWxMessageAt(),
          db.getLatestReportRun(),
          db.listConfirmedPayments(shopDate),
        ]);
      return htmlResponse(
        renderAdminStatus(ctx, {
          version: env.version,
          shopDate,
          ordersByStatus,
          products,
          outboxPending,
          outboxFailed,
          failedAnswers,
          latestWxMessageAt: latestWx,
          latestReportRun: latestReport,
          payments,
        }),
      );
    }
    const detailMatch = /^\/admin\/orders\/([0-9a-f-]+)$/i.exec(path);
    if (method === "GET" && detailMatch) {
      return orderDetail(detailMatch[1] as string, "/admin");
    }
    const staffDetailMatch = /^\/staff\/orders\/([0-9a-f-]+)$/i.exec(path);
    if (method === "GET" && staffDetailMatch) {
      return orderDetail(staffDetailMatch[1] as string, "/staff");
    }

    // --- Image upload (multipart, not JSON) ---------------------------
    // POST /api/admin/upload-image (M8): one image file, owner + manager.
    // CSRF comes from the x-csrf-token header — a multipart form has
    // no JSON _csrf field, so the JSON-body path below cannot serve it.
    if (isApi && method === "POST" && path === "/api/admin/upload-image") {
      if (!isOwner && !isManager) {
        return errorJson("FORBIDDEN", `${roleLabel(authed.session.role)}账号没有菜单管理权限`, 403);
      }
      const headerToken = request.headers.get("x-csrf-token") ?? "";
      if (!verifyCsrfToken(authed.rawToken, headerToken)) {
        return errorJson("INVALID_CSRF", "CSRF 校验失败，请刷新页面重试", 403);
      }
      if (!uploadQuotaOk(opts, authed, nowMs)) {
        return errorJson("UPLOAD_RATE_LIMITED", "上传太频繁了，请一小时后再试", 429);
      }
      return await handleImageUpload(request, env, async () => (await recheckSession()) !== null);
    }

    // --- HTML upload (multipart, not JSON) ----------------------------
    // POST /api/admin/upload-html (0008): one standalone .html file for
    // an HTML announcement, owner + manager. Same CSRF-via-header
    // shape as upload-image. The file is stored under announcements/
    // and only ever served via /news/:slug under a sandbox CSP.
    if (isApi && method === "POST" && path === "/api/admin/upload-html") {
      if (!isOwner && !isManager) {
        return errorJson("FORBIDDEN", `${roleLabel(authed.session.role)}账号没有公告管理权限`, 403);
      }
      const headerToken = request.headers.get("x-csrf-token") ?? "";
      if (!verifyCsrfToken(authed.rawToken, headerToken)) {
        return errorJson("INVALID_CSRF", "CSRF 校验失败，请刷新页面重试", 403);
      }
      if (!uploadQuotaOk(opts, authed, nowMs)) {
        return errorJson("UPLOAD_RATE_LIMITED", "上传太频繁了，请一小时后再试", 429);
      }
      return await handleHtmlUpload(request, env, async () => (await recheckSession()) !== null);
    }

    // --- JSON APIs (CSRF required on POST) --------------------------------
    if (isApi && method === "POST") {
      let body: unknown = null;
      try {
        body = await readJsonBody(request);
      } catch (e) {
        return errorJson("INVALID_REQUEST", (e as Error).message, 400);
      }
      const headerToken = request.headers.get("x-csrf-token") ?? "";
      const bodyToken =
        typeof body === "object" && body !== null
          ? String((body as Record<string, unknown>)._csrf ?? "")
          : "";
      if (!verifyCsrfToken(authed.rawToken, headerToken || bodyToken)) {
        return errorJson("INVALID_CSRF", "CSRF 校验失败，请刷新页面重试", 403);
      }
      // Recheck after the body wait (2026-12-24 audit): a session
      // revoked while the body trickled in must not execute.
      const fresh = await recheckSession();
      if (!fresh) return errorJson("UNAUTHORIZED", "需要店长登录", 401);
      // Awaited, not just returned: a bare `return handleAdminApi(...)`
      // hands the promise back without the try/catch above ever seeing
      // its rejection, so a server error escapes as a raw Worker 1101
      // (non-JSON) and the admin page can only show "网络异常，请重试".
      // Awaiting here routes it through the JSON 500 below instead.
      return await handleAdminApi(path, db, env, fresh, body, nowMs, config);
    }
    if (method === "GET" && path === "/api/admin/orders") {
      // The manager never sees orders — not the list, not the poll feed.
      if (isManager) return errorJson("FORBIDDEN", "产品经理账号没有订单操作权限", 403);
      const filter = {
        status: url.searchParams.get("status") ?? "",
        order_date: url.searchParams.get("date") ?? "",
        q: url.searchParams.get("q") ?? "",
        updatedSince: Number.parseInt(url.searchParams.get("updated_since") ?? "0", 10) || 0,
        page: Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1),
      };
      const { orders, total } = await db.listOrders({
        status: filter.status || undefined,
        order_date: filter.order_date || undefined,
        pickupNo: filter.q || undefined,
        updatedSince: filter.updatedSince || undefined,
        limit: ADMIN_PAGE_LIMIT,
        offset: (filter.page - 1) * ADMIN_PAGE_LIMIT,
      });
      const counts = filter.order_date
        ? await db.countOrdersByStatus(filter.order_date)
        : {};
      return jsonResponse({
        orders: orders.map(adminOrderJson),
        total,
        page: filter.page,
        counts,
      });
    }
    const apiDetailMatch = /^\/api\/admin\/orders\/([0-9a-f-]+)$/i.exec(path);
    if (method === "GET" && apiDetailMatch) {
      if (isManager) return errorJson("FORBIDDEN", "产品经理账号没有订单操作权限", 403);
      const order = await db.getOrderByUuid(apiDetailMatch[1] as string);
      if (!order) return errorJson("ORDER_NOT_FOUND", "订单不存在", 404);
      const events = await db.listOrderEvents(order.order_uuid);
      return jsonResponse({ ...adminOrderJson(order), items: order.items, events });
    }
    if (method === "GET" && path === "/api/admin/alerts") {
      if (!isOwner) {
        return errorJson("FORBIDDEN", `${roleLabel(authed.session.role)}账号没有提醒权限`, 403);
      }
      const [pending, failed] = await Promise.all([
        db.countPendingOutbox(),
        db.countFailedOutbox(),
      ]);
      return jsonResponse({
        pending,
        failed,
        webhook_configured: Boolean(env.wecomWebhookUrl),
      });
    }
  } catch (e) {
    if (e instanceof OrderTransitionError) return errorJson("ORDER_NOT_CANCELLABLE", e.message, 409);
    if (e instanceof PaymentRequiredError) return errorJson("PAYMENT_REQUIRED", e.message, 409);
    if (e instanceof PayStatusError) return errorJson("PAY_STATUS", e.message, 409);
    if (e instanceof DbConflictError) return errorJson("ORDER_CONFLICT", e.message, 409);
    if (e instanceof MenuError) return errorJson("INVALID_PRODUCT", e.message, 400);
    console.error("handleAdminRequest failed:", e);
    return errorJson("INTERNAL_ERROR", "服务器开小差了，请稍后再试", 500);
  }

  if (isApi) return errorJson("NOT_FOUND", "Not found", 404);
  if (path === "/manager" || path.startsWith("/manager/")) return redirect("/manager");
  return redirect(path === "/staff" || path.startsWith("/staff/") ? "/staff" : "/admin");
}

async function handleLogin(
  request: Request,
  db: ShopDb,
  env: AdminEnv,
  limiter: RateLimiter,
  config: ShopConfig,
  nowMs: number,
): Promise<Response> {
  if (!isConfigured(env)) {
    return loginPage(config, { configured: false }, 503);
  }
  const ip = clientIp(request);
  const key = `login:${ip}`;
  if (limiter.isBlocked(key, nowMs)) {
    return loginPage(config, { configured: true, error: "尝试太多次了，请 15 分钟后再试" }, 429);
  }
  // Passphrase generation read before the body wait (2026-12-24
  // audit): the session insert below is conditional on this value,
  // so a rotation (generation bump + owner-session revoke) landing
  // while this login was in flight makes the insert fail instead of
  // minting a session under the old passphrase.
  const generation = (await db.getSetting("admin.passphrase_generation")) ?? "0";
  let passphrase = "";
  try {
    // Bounded read before parsing (2026-12-24 audit).
    const form = await readFormBounded(request, MAX_FORM_BYTES);
    // Double-submit CSRF (2026-12-24 audit): a cross-site post has
    // no matching cookie/field pair. Not counted as a login
    // failure — it never reached credential verification.
    if (!formCsrfOk(request, form)) {
      return loginPage(config, { configured: true, error: "页面已过期，请重新提交" }, 403);
    }
    passphrase = String(form.get("passphrase") ?? "");
  } catch {
    return loginPage(config, { configured: true, error: "提交失败，请重试" }, 400);
  }
  if (!verifyPassphrase(passphrase, env.passphraseSalt as string, env.passphraseHash as string)) {
    limiter.recordFailure(key, nowMs);
    return loginPage(config, { configured: true, error: "口令不正确" }, 401);
  }
  const token = generateSessionToken();
  const created = await db.createOwnerSessionIfGeneration(
    {
      idHash: hashSessionToken(token),
      identityId: null,
      role: "owner",
      expiresAt: nowMs + SESSION_TTL_MS,
      createdAt: nowMs,
    },
    generation,
  );
  if (!created) {
    return loginPage(config, { configured: true, error: "口令已轮换，请用新口令重新登录" }, 401);
  }
  limiter.reset(key);
  return redirect("/admin", {
    "set-cookie": adminSessionCookie(token, SESSION_TTL_MS / 1000),
  });
}

/** Join flow, shared by staff and manager: validate the reusable bind code
 *  and create a session with the role the code grants. The code carries
 *  its role, so a staff code cannot be used at /manager/join (or a
 *  manager code at /staff/join) — a role mismatch is an invalid code. */
async function handleJoin(
  request: Request,
  db: ShopDb,
  limiter: RateLimiter,
  config: ShopConfig,
  nowMs: number,
  role: "staff" | "manager",
): Promise<Response> {
  const ip = clientIp(request);
  const key = `join:${ip}`;
  if (limiter.isBlocked(key, nowMs)) {
    return joinPage(config, role, "尝试太多次了，请 15 分钟后再试", 429);
  }
  let code = "";
  try {
    // Bounded read before parsing (2026-12-24 audit).
    const form = await readFormBounded(request, MAX_FORM_BYTES);
    // Double-submit CSRF (2026-12-24 audit): without it a code
    // holder's cross-site form could silently downgrade the
    // victim's session. Not counted as a join failure.
    if (!formCsrfOk(request, form)) {
      return joinPage(config, role, "页面已过期，请重新提交", 403);
    }
    code = String(form.get("code") ?? "").trim().toUpperCase();
  } catch {
    return joinPage(config, role, "提交失败，请重试", 400);
  }
  if (!code) {
    return joinPage(config, role, "请填写加入码", 400);
  }
  const token = generateSessionToken();
  // Atomic join (2026-12-24 audit): the session is inserted only if
  // the code is still valid at insertion time, so a join racing the
  // owner's code rotation cannot land after the rotation's revoke.
  const joined = await db.joinWithBindCode(hashToken(code), nowMs, role, {
    idHash: hashSessionToken(token),
    // Joined sessions last until the owner issues a new join code for
    // this role (which revokes them); the cookie itself is capped at
    // 400 days, the browser maximum.
    expiresAt: nowMs + JOIN_TTL_MS,
    createdAt: nowMs,
  });
  if (!joined) {
    limiter.recordFailure(key, nowMs);
    return joinPage(config, role, "码无效或已被新码取代，请找店主确认最新的加入码", 403);
  }
  limiter.reset(key);
  return redirect(homeFor(role), {
    "set-cookie": adminSessionCookie(token, 400 * 24 * 60 * 60),
  });
}

async function handleAdminApi(
  path: string,
  db: ShopDb,
  env: AdminEnv,
  authed: AuthedSession,
  body: unknown,
  nowMs: number,
  config: ShopConfig,
): Promise<Response> {
  const isOwner = authed.session.role === "owner";
  const isManager = authed.session.role === "manager";
  const b = (body ?? {}) as Record<string, unknown>;

  // The manager never touches orders — no pay, refund, status moves,
  // and no order reads. (Staff keep the order operations they had.)
  const orderForbidden = isManager
    ? errorJson("FORBIDDEN", "产品经理账号没有订单操作权限", 403)
    : null;

  // M2.1: confirm in-store payment (owner + staff — the person at the
  // till confirms the money arrived). pay_status unpaid -> confirmed
  // only; anything else is a 409.
  const payMatch = /^\/api\/admin\/orders\/([0-9a-f-]+)\/pay$/i.exec(path);
  if (payMatch) {
    if (orderForbidden) return orderForbidden;
    try {
      const confirmed = await db.confirmPayment(
        payMatch[1] as string,
        authed.session.role,
        nowMs,
      );
      if (!confirmed) return errorJson("ORDER_NOT_FOUND", "订单不存在", 404);
      return jsonResponse(adminOrderJson(confirmed));
    } catch (e) {
      if (e instanceof PayStatusError) {
        // M2.1.4: the guard reports a non-created order status — say so
        // plainly instead of the generic "already paid" message.
        const m = /is (\w+), payment can only be confirmed while created/.exec(e.message);
        if (m) {
          const label = ORDER_STATUS_LABELS[m[1] as keyof typeof ORDER_STATUS_LABELS] ?? m[1];
          return errorJson("PAY_STATUS", `订单${label}，无法确认支付`, 409);
        }
        return errorJson("PAY_STATUS", "该订单已确认过支付（或不在未支付状态）", 409);
      }
      if (e instanceof DbConflictError) return errorJson("ORDER_CONFLICT", "订单状态已变化，请刷新后重试", 409);
      throw e;
    }
  }

  // L2 (DESIGN.md §8): mark a confirmed payment refunded — OWNER ONLY
  // (2026-12-04 staff-mode change: a refund is a payment operation, not
  // an order-status operation, so staff may not do it). pay_status
  // confirmed -> refunded only; an unpaid order has nothing to refund.
  // The actor is recorded in order_events (pay_refunded) for audit.
  // The actual money moves in the merchant App — this only records
  // the refund in the shop.
  const refundMatch = /^\/api\/admin\/orders\/([0-9a-f-]+)\/refund$/i.exec(path);
  if (refundMatch) {
    if (orderForbidden) return orderForbidden;
    if (!isOwner) {
      return errorJson("FORBIDDEN", `${roleLabel(authed.session.role)}账号没有退款权限`, 403);
    }
    try {
      const refunded = await db.refundPayment(
        refundMatch[1] as string,
        authed.session.role,
        nowMs,
      );
      if (!refunded) return errorJson("ORDER_NOT_FOUND", "订单不存在", 404);
      return jsonResponse(adminOrderJson(refunded));
    } catch (e) {
      if (e instanceof PayStatusError) {
        return errorJson("PAY_STATUS", "只有已确认支付的订单可以退款", 409);
      }
      if (e instanceof DbConflictError) return errorJson("ORDER_CONFLICT", "订单状态已变化，请刷新后重试", 409);
      throw e;
    }
  }

  const statusMatch = /^\/api\/admin\/orders\/([0-9a-f-]+)\/status$/i.exec(path);
  if (statusMatch) {
    if (orderForbidden) return orderForbidden;
    const to = b.to_status;
    if (typeof to !== "string" || !(to in ORDER_TRANSITIONS)) {
      return errorJson("INVALID_REQUEST", "to_status 非法", 400);
    }
    try {
      const moved = await db.transitionOrderStatus(
        statusMatch[1] as string,
        to,
        authed.session.role,
        nowMs,
      );
      if (!moved) return errorJson("ORDER_NOT_FOUND", "订单不存在", 404);
      return jsonResponse(adminOrderJson(moved));
    } catch (e) {
      if (e instanceof OrderTransitionError) return errorJson("ORDER_NOT_CANCELLABLE", e.message, 409);
      if (e instanceof PaymentRequiredError) return errorJson("PAYMENT_REQUIRED", e.message, 409);
      if (e instanceof DbConflictError) return errorJson("ORDER_CONFLICT", "订单状态已变化，请刷新后重试", 409);
      throw e;
    }
  }

  // Menu endpoints are owner + manager. The manager's whole job is the
  // menu; staff may not touch it at all.
  const canMenu = isOwner || isManager;
  const menuForbidden = errorJson(
    "FORBIDDEN",
    `${roleLabel(authed.session.role)}账号没有菜单管理权限`,
    403,
  );

  const availMatch = /^\/api\/admin\/products\/([A-Za-z0-9_-]+)\/available$/i.exec(path);
  if (availMatch) {
    if (!canMenu) return menuForbidden;
    const available = b.available;
    if (available !== 0 && available !== 1) {
      return errorJson("INVALID_REQUEST", "available 只能是 0 或 1", 400);
    }
    const found = await db.setProductAvailable(availMatch[1] as string, available, nowMs);
    if (!found) return errorJson("PRODUCT_NOT_FOUND", "商品不存在", 404);
    return jsonResponse({ ok: true });
  }

  // M8 (FIX B): 下架 / 上架 — same owner + CSRF pattern as /available.
  const listedMatch = /^\/api\/admin\/products\/([A-Za-z0-9_-]+)\/listed$/i.exec(path);
  if (listedMatch) {
    if (!canMenu) return menuForbidden;
    const listed = b.listed;
    if (listed !== 0 && listed !== 1) {
      return errorJson("INVALID_REQUEST", "listed 只能是 0 或 1", 400);
    }
    const found = await db.setProductListed(listedMatch[1] as string, listed, nowMs);
    if (!found) return errorJson("PRODUCT_NOT_FOUND", "商品不存在", 404);
    return jsonResponse({ ok: true });
  }

  // Product lines (0007): same owner + manager permission as products.
  // POST /api/admin/product-lines creates or updates (line_id in the
  // body); POST /api/admin/product-lines/:line_id/delete deletes the
  // line and ungroups its products.
  if (path === "/api/admin/product-lines") {
    if (!canMenu) return menuForbidden;
    return handleProductLineUpsert(db, b, nowMs);
  }
  const lineDeleteMatch = /^\/api\/admin\/product-lines\/([A-Za-z0-9_-]+)\/delete$/i.exec(path);
  if (lineDeleteMatch) {
    if (!canMenu) return menuForbidden;
    const deleted = await db.deleteProductLine(lineDeleteMatch[1] as string, nowMs);
    if (!deleted) return errorJson("LINE_NOT_FOUND", "产品线不存在", 404);
    return jsonResponse({ ok: true });
  }

  // Announcements (0008): owner + manager publish, staff never.
  // POST /api/admin/announcements creates or updates (slug in the
  // body; create: true makes a slug collision a 409 instead of an
  // overwrite); POST /api/admin/announcements/:slug/delete deletes
  // the row (its R2 objects stay in storage).
  const newsForbidden = errorJson(
    "FORBIDDEN",
    `${roleLabel(authed.session.role)}账号没有公告管理权限`,
    403,
  );
  if (path === "/api/admin/announcements") {
    if (!canMenu) return newsForbidden;
    return handleAnnouncementUpsert(db, b, nowMs, config);
  }
  const announcementDeleteMatch = /^\/api\/admin\/announcements\/([a-z0-9-]+)\/delete$/.exec(path);
  if (announcementDeleteMatch) {
    if (!canMenu) return newsForbidden;
    const deleted = await db.deleteAnnouncement(announcementDeleteMatch[1] as string);
    if (!deleted) return errorJson("ANNOUNCEMENT_NOT_FOUND", "公告不存在", 404);
    return jsonResponse({ ok: true });
  }

  if (path === "/api/admin/products" || /^\/api\/admin\/products\/([A-Za-z0-9_-]+)$/i.test(path)) {
    if (!canMenu) return menuForbidden;
    return handleProductUpsert(path, db, b, nowMs);
  }

  if (path === "/api/admin/settings") {
    if (!isOwner) {
      return errorJson("FORBIDDEN", `${roleLabel(authed.session.role)}账号没有设置权限`, 403);
    }
    const parsed = parseSettingsBody(b);
    if (typeof parsed === "string") return errorJson("INVALID_REQUEST", parsed, 400);
    for (const [key, value] of parsed) await db.setSetting(key, value);
    return jsonResponse({ ok: true });
  }

  if (path === "/api/admin/staff-codes") {
    if (!isOwner) {
      return errorJson("FORBIDDEN", `${roleLabel(authed.session.role)}账号不能发加入码`, 403);
    }
    const code = generateStaffCode();
    const identityId = crypto.randomUUID();
    // Issuing a new code supersedes the role's earlier unused codes
    // and revokes its joined sessions (2026-12-18), atomically
    // (2026-12-24 audit).
    await db.rotateBindCode("staff", hashToken(code), identityId, nowMs + JOIN_TTL_MS);
    // The code is shown exactly once, in this response. It is never
    // stored in plaintext — only its hash is in bind_codes.
    return jsonResponse({ code, expires_at: nowMs + JOIN_TTL_MS });
  }

  // Manager codes: same join-code flow as staff codes, but the row
  // carries role "manager", so the code only joins at /manager/join.
  if (path === "/api/admin/manager-codes") {
    if (!isOwner) {
      return errorJson("FORBIDDEN", `${roleLabel(authed.session.role)}账号不能发加入码`, 403);
    }
    const code = generateStaffCode();
    const identityId = crypto.randomUUID();
    await db.rotateBindCode("manager", hashToken(code), identityId, nowMs + JOIN_TTL_MS);
    return jsonResponse({ code, expires_at: nowMs + JOIN_TTL_MS });
  }

  if (path === "/api/admin/alerts/deliver") {
    if (!isOwner) {
      return errorJson("FORBIDDEN", `${roleLabel(authed.session.role)}账号没有提醒权限`, 403);
    }
    const summary = await deliverPendingAlerts(db, {
      webhookUrl: env.wecomWebhookUrl,
      fetchFn: env.fetchFn,
    });
    return jsonResponse(summary);
  }

  return errorJson("NOT_FOUND", "Not found", 404);
}

/** Accepts body.image_key (M8): a storage key under images/, at most
 *  200 chars. Empty / absent keeps the existing key (null on create).
 *  Throws MenuError on a malformed key. */
function imageKeyFromBody(
  body: Record<string, unknown>,
  existingImageKey: string | null,
): string | null {
  const raw = body.image_key;
  if (raw === undefined || raw === null || raw === "") return existingImageKey;
  if (typeof raw !== "string") throw new MenuError("INVALID_PRODUCT", "image_key 必须是字符串");
  if (raw.length > 200) throw new MenuError("INVALID_PRODUCT", "image_key 最多 200 个字符");
  if (!/^images\/[A-Za-z0-9._-]+$/.test(raw)) {
    throw new MenuError("INVALID_PRODUCT", "image_key 必须是 images/ 下的存储 key");
  }
  return raw;
}

/** Validates a product create/update body; returns the ProductInput. */
function productInputFromBody(
  body: Record<string, unknown>,
  productId: string,
  existingImageKey: string | null,
  existingListed: number,
  // The product line this product belongs to, resolved server-side
  // from body.line_id (0007). category/series are a denormalized
  // cache of it — derived here, never trusted from the client.
  line: ProductLineRow | null,
  // English copy, absent-vs-empty (2026-12-14): the admin form now
  // has badge_en / tags_en / description_en fields (and always had
  // name_en), so a field PRESENT in the body is authoritative —
  // present-but-empty ("" / []) clears the stored value, which is how
  // the form removes English copy. A field ABSENT from the body
  // preserves the stored value, so partial API updates never wipe
  // English copy they didn't mention. (Before the form fields
  // existed, empty also preserved — an admin-created product could
  // never get English badge/tags/description at all.) name_en used to
  // clear on absent too; aligned to the same rule.
  existingNameEn: string | null,
  existingDescriptionEn: string | null,
  existingTagsEn: string[],
  existingBadgeEn: string | null,
): ProductInput {
  const tagsRaw = body.tags;
  const tags = Array.isArray(tagsRaw)
    ? tagsRaw.filter((t): t is string => typeof t === "string")
    : [];
  const groupsRaw = body.option_groups;
  const optionGroups: MenuOptionGroup[] = Array.isArray(groupsRaw)
    ? (groupsRaw as MenuOptionGroup[])
    : [];
  const product = {
    product_id: productId,
    name: typeof body.name === "string" ? body.name : "",
    // MenuProduct's optional fields take undefined, not null — the
    // nulls live in ProductInput (the DB row shape), not here.
    // name_en absent preserves the stored value (see the
    // absent-vs-empty note above); present-but-empty clears it.
    name_en:
      !("name_en" in body)
        ? (existingNameEn ?? undefined)
        : typeof body.name_en === "string" && body.name_en !== ""
          ? body.name_en
          : undefined,
    price_amount: body.price_amount,
    category: line ? line.line_id : undefined,
    series: line ? line.name : undefined,
    badge: typeof body.badge === "string" && body.badge !== "" ? body.badge : undefined,
    tags,
    description:
      typeof body.description === "string" && body.description !== ""
        ? body.description
        : undefined,
    option_groups: optionGroups,
    image_key: imageKeyFromBody(body, existingImageKey),
    available: body.available === 0 ? 0 : 1,
    // M8 (FIX B): listed is NOT in the upsert body — the /listed toggle
    // owns it. An edit preserves the current value; a create is listed.
    listed: existingListed,
    sort_order: Number.isInteger(body.sort_order) ? (body.sort_order as number) : 0,
  };
  // Throws MenuError on any invalid field (bad price, bad option groups…).
  // The cast is honest: the body is untrusted JSON, so price_amount is
  // unknown until validateProduct has checked it at runtime.
  validateProduct(product as MenuProduct);
  // ProductInput takes null (never undefined) for the nullable fields
  // and [] (never undefined) for tags_en — D1/SQLite .bind() rejects
  // undefined, and the bind throws a TypeError that escapes as a
  // Worker 1101 instead of a JSON error (2026-12-03: every admin
  // product save failed this way since M2.3 added the _en columns).
  // Absent _en fields preserve the stored values; present-but-empty
  // clears them (see the absent-vs-empty note above).
  const tagsEnRaw = body.tags_en;
  const tagsEn =
    !("tags_en" in body)
      ? existingTagsEn
      : Array.isArray(tagsEnRaw)
        ? tagsEnRaw.filter((t): t is string => typeof t === "string")
        : [];
  const badgeEn =
    !("badge_en" in body)
      ? existingBadgeEn
      : typeof body.badge_en === "string" && body.badge_en !== ""
        ? body.badge_en
        : null;
  const descriptionEn =
    !("description_en" in body)
      ? existingDescriptionEn
      : typeof body.description_en === "string" && body.description_en !== ""
        ? body.description_en
        : null;
  // Length caps matching the admin form maxlengths (validateProduct
  // has none). The form's 描述 was a 200-char single-line input until
  // 2026-12-14; it is a 2000-char textarea now, so the server cap is
  // 2000; owner tightened the Chinese cap to 200 on 2026-12-16
  // (English stays 2000 — translations run longer).
  if (product.description !== undefined && product.description.length > 200) {
    throw new MenuError("INVALID_PRODUCT", "描述最多 200 个字符");
  }
  if (descriptionEn !== null && descriptionEn.length > 2000) {
    throw new MenuError("INVALID_PRODUCT", "英文描述最多 2000 个字符");
  }
  if (product.badge !== undefined && product.badge.length > 50) {
    throw new MenuError("INVALID_PRODUCT", "徽章最多 50 个字符");
  }
  if (badgeEn !== null && badgeEn.length > 50) {
    throw new MenuError("INVALID_PRODUCT", "英文徽章最多 50 个字符");
  }
  return {
    product_id: product.product_id,
    name: product.name,
    name_en: product.name_en ?? null,
    price_amount: product.price_amount as number,
    category: product.category ?? null,
    series: product.series ?? null,
    line_id: line ? line.line_id : null,
    badge: product.badge ?? null,
    badge_en: badgeEn,
    tags: product.tags,
    tags_en: tagsEn,
    description: product.description ?? null,
    description_en: descriptionEn,
    option_groups: product.option_groups,
    image_key: product.image_key,
    available: product.available,
    listed: product.listed,
    sort_order: product.sort_order,
  };
}

async function handleProductUpsert(
  path: string,
  db: ShopDb,
  b: Record<string, unknown>,
  nowMs: number,
): Promise<Response> {
  const updateMatch = /^\/api\/admin\/products\/([A-Za-z0-9_-]+)$/i.exec(path);
  let productId: string;
  let existingImageKey: string | null = null;
  let existingListed = 1;
  let existingLineId: string | null = null;
  let existingNameEn: string | null = null;
  let existingDescriptionEn: string | null = null;
  let existingTagsEn: string[] = [];
  let existingBadgeEn: string | null = null;
  if (updateMatch) {
    productId = updateMatch[1] as string;
    if (typeof b.product_id === "string" && b.product_id !== productId) {
      return errorJson("INVALID_REQUEST", "product_id 创建后不可改", 400);
    }
    const existing = (await db.listProducts()).find((p) => p.product_id === productId);
    if (!existing) return errorJson("PRODUCT_NOT_FOUND", "商品不存在", 404);
    existingImageKey = existing.image_key;
    existingListed = existing.listed;
    existingLineId = existing.line_id;
    existingNameEn = existing.name_en;
    existingDescriptionEn = existing.description_en;
    try {
      existingTagsEn = existing.tags_en ? (JSON.parse(existing.tags_en) as string[]) : [];
    } catch {
      existingTagsEn = [];
    }
    existingBadgeEn = existing.badge_en;
  } else {
    if (typeof b.product_id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(b.product_id)) {
      return errorJson(
        "INVALID_REQUEST",
        "product_id 只能是小写字母、数字与连字符，且以字母或数字开头",
        400,
      );
    }
    productId = b.product_id;
  }
  // Resolve the product line (0007). body.line_id absent preserves
  // the current assignment (partial API updates must not ungroup);
  // null / "" means ungrouped; a string must name an existing line.
  let line: ProductLineRow | null = null;
  const rawLineId = "line_id" in b ? b.line_id : existingLineId;
  if (rawLineId !== null && rawLineId !== undefined && rawLineId !== "") {
    if (typeof rawLineId !== "string") {
      return errorJson("INVALID_REQUEST", "line_id 必须是字符串或 null", 400);
    }
    line = (await db.listProductLines()).find((l) => l.line_id === rawLineId) ?? null;
    if (!line) return errorJson("INVALID_PRODUCT", "产品线不存在，请刷新页面后重试", 400);
  }
  let product: ProductInput;
  try {
    product = productInputFromBody(
      b,
      productId,
      existingImageKey,
      existingListed,
      line,
      existingNameEn,
      existingDescriptionEn,
      existingTagsEn,
      existingBadgeEn,
    );
  } catch (e) {
    if (e instanceof MenuError) return errorJson("INVALID_PRODUCT", e.message, 400);
    throw e;
  }
  const row: ProductRow = await db.upsertProduct(product, nowMs);
  return jsonResponse(
    {
      product_id: row.product_id,
      name: row.name,
      price_amount: row.price_amount,
      available: row.available,
      listed: row.listed,
      line_id: row.line_id,
    },
    updateMatch ? 200 : 201,
  );
}

/** POST /api/admin/product-lines (0007): create or update a product
 *  line. line_id is the slug (same pattern as product_id); an
 *  existing line_id updates that line. image_key follows the product
 *  rule (absent/empty keeps the current image); clear_image: true
 *  removes it. Renaming a line refreshes the series cache on its
 *  products (db layer). */
async function handleProductLineUpsert(
  db: ShopDb,
  b: Record<string, unknown>,
  nowMs: number,
): Promise<Response> {
  if (typeof b.line_id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(b.line_id)) {
    return errorJson(
      "INVALID_REQUEST",
      "line_id 只能是小写字母、数字与连字符，且以字母或数字开头",
      400,
    );
  }
  const lineId = b.line_id;
  const existing = (await db.listProductLines()).find((l) => l.line_id === lineId) ?? null;
  const text = (
    key: string,
    maxLength: number,
  ): { value: string | null } | { error: string } => {
    const raw = b[key];
    if (raw === undefined || raw === null) return { value: null };
    if (typeof raw !== "string") return { error: `${key} 必须是字符串` };
    const trimmed = raw.trim();
    if (trimmed.length > maxLength) return { error: `${key} 最多 ${maxLength} 个字符` };
    return { value: trimmed === "" ? null : trimmed };
  };
  const name = text("name", 100);
  if ("error" in name) return errorJson("INVALID_REQUEST", name.error, 400);
  if (!name.value) return errorJson("INVALID_REQUEST", "产品线名称不能为空", 400);
  const nameEn = text("name_en", 100);
  if ("error" in nameEn) return errorJson("INVALID_REQUEST", nameEn.error, 400);
  const description = text("description", 300);
  if ("error" in description) return errorJson("INVALID_REQUEST", description.error, 400);
  const descriptionEn = text("description_en", 1000);
  if ("error" in descriptionEn) return errorJson("INVALID_REQUEST", descriptionEn.error, 400);
  let imageKey: string | null;
  try {
    imageKey = b.clear_image === true ? null : imageKeyFromBody(b, existing?.image_key ?? null);
  } catch (e) {
    if (e instanceof MenuError) return errorJson("INVALID_PRODUCT", e.message, 400);
    throw e;
  }
  const sortOrder = Number.isInteger(b.sort_order)
    ? (b.sort_order as number)
    : (existing?.sort_order ?? 0);
  const input: ProductLineInput = {
    line_id: lineId,
    name: name.value,
    name_en: nameEn.value,
    description: description.value,
    description_en: descriptionEn.value,
    image_key: imageKey,
    sort_order: sortOrder,
  };
  const row = await db.upsertProductLine(input, nowMs);
  return jsonResponse(
    {
      line_id: row.line_id,
      name: row.name,
      name_en: row.name_en,
      description: row.description,
      description_en: row.description_en,
      image_key: row.image_key,
      sort_order: row.sort_order,
    },
    existing ? 200 : 201,
  );
}

/** POST /api/admin/announcements (0008): create or update a news
 *  announcement. slug is the URL name (same pattern as product_id);
 *  the add form sends create: true so a slug collision is a 409
 *  instead of silently overwriting the existing article. Optional
 *  fields follow the product _en absent-vs-empty rule: absent
 *  preserves the stored value, present-but-empty clears it — the
 *  admin form always sends every field, so clearing works there,
 *  while partial API updates never wipe copy they didn't mention. */
async function handleAnnouncementUpsert(
  db: ShopDb,
  b: Record<string, unknown>,
  nowMs: number,
  config: ShopConfig,
): Promise<Response> {
  if (typeof b.slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(b.slug)) {
    return errorJson(
      "INVALID_REQUEST",
      "slug 只能是小写字母、数字与连字符，且以字母或数字开头",
      400,
    );
  }
  const slug = b.slug;
  const existing = await db.getAnnouncement(slug);
  if (b.create === true && existing) {
    return errorJson("ANNOUNCEMENT_EXISTS", "这个 slug 已被占用，请换一个", 409);
  }
  type TextResult = { value: string | null } | { error: string };
  const optText = (key: string, maxLength: number, existingValue: string | null): TextResult => {
    if (!(key in b)) return { value: existingValue };
    const raw = b[key];
    if (raw === null) return { value: null };
    if (typeof raw !== "string") return { error: `${key} 必须是字符串` };
    const trimmed = raw.trim();
    if (trimmed.length > maxLength) return { error: `${key} 最多 ${maxLength} 个字符` };
    return { value: trimmed === "" ? null : trimmed };
  };
  const title = optText("title", 200, existing?.title ?? null);
  if ("error" in title) return errorJson("INVALID_REQUEST", title.error, 400);
  if (!title.value) return errorJson("INVALID_REQUEST", "公告标题不能为空", 400);
  const titleEn = optText("title_en", 200, existing?.title_en ?? null);
  if ("error" in titleEn) return errorJson("INVALID_REQUEST", titleEn.error, 400);
  const summary = optText("summary", 500, existing?.summary ?? null);
  if ("error" in summary) return errorJson("INVALID_REQUEST", summary.error, 400);
  const summaryEn = optText("summary_en", 500, existing?.summary_en ?? null);
  if ("error" in summaryEn) return errorJson("INVALID_REQUEST", summaryEn.error, 400);
  const body = optText("body", 20000, existing?.body ?? null);
  if ("error" in body) return errorJson("INVALID_REQUEST", body.error, 400);
  const bodyEn = optText("body_en", 20000, existing?.body_en ?? null);
  if ("error" in bodyEn) return errorJson("INVALID_REQUEST", bodyEn.error, 400);
  const htmlKey = optText("html_key", 200, existing?.html_key ?? null);
  if ("error" in htmlKey) return errorJson("INVALID_REQUEST", htmlKey.error, 400);
  if (htmlKey.value !== null && !/^announcements\/[A-Za-z0-9._-]+\.html$/.test(htmlKey.value)) {
    return errorJson("INVALID_REQUEST", "html_key 必须是 announcements/ 下的 .html 存储 key", 400);
  }
  const coverImageKey = optText("cover_image_key", 200, existing?.cover_image_key ?? null);
  if ("error" in coverImageKey) return errorJson("INVALID_REQUEST", coverImageKey.error, 400);
  if (
    coverImageKey.value !== null &&
    !/^images\/[A-Za-z0-9._-]+$/.test(coverImageKey.value)
  ) {
    return errorJson("INVALID_REQUEST", "cover_image_key 必须是 images/ 下的存储 key", 400);
  }
  const flag = (key: string, existingValue: number): { value: number } | { error: string } => {
    if (!(key in b)) return { value: existingValue };
    const raw = b[key];
    if (raw === true || raw === 1) return { value: 1 };
    if (raw === false || raw === 0) return { value: 0 };
    return { error: `${key} 只能是 true/false 或 0/1` };
  };
  const pinned = flag("pinned", existing?.pinned ?? 0);
  if ("error" in pinned) return errorJson("INVALID_REQUEST", pinned.error, 400);
  const published = flag("published", existing?.published ?? 0);
  if ("error" in published) return errorJson("INVALID_REQUEST", published.error, 400);
  let publishDate: string;
  if (!("publish_date" in b) || b.publish_date === null || b.publish_date === "") {
    publishDate = existing?.publish_date ?? shopDateString(nowMs, config.timezone);
  } else if (
    typeof b.publish_date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(b.publish_date) ||
    !isValidDateString(b.publish_date)
  ) {
    return errorJson("INVALID_REQUEST", "publish_date 必须是有效的 YYYY-MM-DD 日期", 400);
  } else {
    publishDate = b.publish_date;
  }
  if (published.value === 1 && !body.value && !htmlKey.value) {
    return errorJson("INVALID_REQUEST", "已发布的公告需要正文或专题 HTML，先填好再发布", 400);
  }
  const input: AnnouncementInput = {
    slug,
    title: title.value,
    title_en: titleEn.value,
    summary: summary.value,
    summary_en: summaryEn.value,
    body: body.value,
    body_en: bodyEn.value,
    html_key: htmlKey.value,
    cover_image_key: coverImageKey.value,
    pinned: pinned.value,
    published: published.value,
    publish_date: publishDate,
  };
  const row = await db.upsertAnnouncement(input, nowMs);
  return jsonResponse(
    {
      slug: row.slug,
      title: row.title,
      title_en: row.title_en,
      summary: row.summary,
      summary_en: row.summary_en,
      html_key: row.html_key,
      cover_image_key: row.cover_image_key,
      pinned: row.pinned,
      published: row.published,
      publish_date: row.publish_date,
    },
    existing ? 200 : 201,
  );
}

/** True when a YYYY-MM-DD string is a real calendar date
 *  (2026-02-30 is not). Round-trips through Date.UTC. */
function isValidDateString(s: string): boolean {
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** POST /api/admin/upload-html (0008): one standalone .html file ->
 *  R2 under announcements/, returns the html_key the announcement
 *  form then includes in its create/update body. Owner + manager +
 *  CSRF are checked by the caller (handleAdminRequest). The stored
 *  page is only ever served via /news/:slug under a sandbox CSP. */
async function handleHtmlUpload(
  request: Request,
  env: AdminEnv,
  stillAuthed: () => Promise<boolean>,
): Promise<Response> {
  if (!env.assets) return errorJson("STORAGE_NOT_CONFIGURED", "文件存储未配置", 503);
  let form: FormData;
  try {
    // Bounded read before parsing (2026-12-24 audit): cap the
    // whole multipart body at the file limit + overhead first.
    form = await readFormBounded(request, MAX_UPLOAD_BYTES);
  } catch {
    return errorJson("INVALID_REQUEST", "无法解析上传表单", 400);
  }
  // Session recheck after the upload body arrived (2026-12-24 audit).
  if (!(await stillAuthed())) return errorJson("UNAUTHORIZED", "需要店长登录", 401);
  const file = form.get("file");
  if (!(file instanceof File)) return errorJson("INVALID_REQUEST", "请选择一个 HTML 文件", 400);
  if (!/\.html$/i.test(file.name)) {
    return errorJson("INVALID_HTML", "只支持 .html 文件", 400);
  }
  if (file.size === 0) return errorJson("INVALID_HTML", "文件为空", 400);
  if (file.size > HTML_UPLOAD_MAX_BYTES) {
    return errorJson("HTML_TOO_LARGE", "HTML 文件不能超过 5 MB", 400);
  }
  const key = htmlUploadKey(file.name, randomHex12());
  await env.assets.put(key, await file.arrayBuffer(), {
    httpMetadata: { contentType: "text/html; charset=utf-8" },
  });
  return jsonResponse({ html_key: key });
}

/** POST /api/admin/upload-image (M8): one image file -> R2, returns the
 *  image_key the product form then includes in its create/update body.
 *  Owner + CSRF are checked by the caller (handleAdminRequest). */
async function handleImageUpload(
  request: Request,
  env: AdminEnv,
  stillAuthed: () => Promise<boolean>,
): Promise<Response> {
  if (!env.assets) return errorJson("STORAGE_NOT_CONFIGURED", "图片存储未配置", 503);
  let form: FormData;
  try {
    // Bounded read before parsing (2026-12-24 audit): cap the
    // whole multipart body at the file limit + overhead first.
    form = await readFormBounded(request, MAX_UPLOAD_BYTES);
  } catch {
    return errorJson("INVALID_REQUEST", "无法解析上传表单", 400);
  }
  // Session recheck after the upload body arrived (2026-12-24 audit).
  if (!(await stillAuthed())) return errorJson("UNAUTHORIZED", "需要店长登录", 401);
  const file = form.get("file");
  if (!(file instanceof File)) return errorJson("INVALID_REQUEST", "请选择一张图片", 400);
  const extension = UPLOADABLE_IMAGE_TYPES[file.type];
  if (!extension) return errorJson("INVALID_IMAGE", "只支持 PNG / JPEG / WebP 图片", 400);
  if (file.size === 0) return errorJson("INVALID_IMAGE", "图片为空", 400);
  if (file.size > IMAGE_UPLOAD_MAX_BYTES) {
    return errorJson("IMAGE_TOO_LARGE", "图片不能超过 5 MB", 400);
  }
  const key = imageUploadKey(file.name, extension, randomHex12());
  await env.assets.put(key, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type },
  });
  return jsonResponse({ image_key: key });
}

/** Parses the settings form body. Returns [key, value][] or an error string. */
function parseSettingsBody(b: Record<string, unknown>): [string, string][] | string {
  const out: [string, string][] = [];
  for (const key of ["max_open_orders", "max_orders_per_min"] as const) {
    const raw = b[key];
    if (raw === undefined) continue;
    if (typeof raw !== "string") return `${key} 必须是字符串`;
    const trimmed = raw.trim();
    if (trimmed === "") {
      out.push([`limits.${key}`, ""]);
      continue;
    }
    const n = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(n) || n <= 0 || String(n) !== trimmed) {
      return `${key} 必须是正整数，留空表示不限`;
    }
    out.push([`limits.${key}`, String(n)]);
  }
  if (b.shop_paused !== undefined) {
    if (b.shop_paused !== "0" && b.shop_paused !== "1") {
      return "shop_paused 只能是 0 或 1";
    }
    out.push(["shop.paused", b.shop_paused]);
  }
  // L2 (DESIGN.md §8): payment level — "1" = pay in store, "2" =
  // merchant payment code. Anything else is rejected; the setting
  // defaults to L1 when absent.
  if (b.pay_level !== undefined) {
    if (b.pay_level !== "1" && b.pay_level !== "2") {
      return "pay_level 只能是 1（到店付）或 2（商户收款码）";
    }
    out.push(["pay.level", b.pay_level]);
  }
  // Brand fields (M8): the settings page posts the settings keys
  // directly. Empty string clears the field (the shop then falls back
  // to the neutral default for that key).
  for (const field of BRAND_SETTINGS_FIELDS) {
    const raw = b[field.key];
    if (raw === undefined) continue;
    const err = validateBrandFieldValue(field, raw);
    if (err !== null) return err;
    out.push([field.key, (raw as string).trim()]);
  }
  return out;
}
