// /admin routes (DESIGN.md §5, §12, §12.1, §9.2).
// All routes fail closed: without a valid, unexpired, unrevoked session
// the HTML pages redirect to /admin/login and the JSON APIs answer 401.
// Roles: owner (everything) and staff (orders list/detail + status moves
// only — menu, settings, staff codes and the status page are owner-only;
// staff roles stay unsegmented otherwise, §9.3).
// Login is a form POST (no CSRF token yet — there is no authenticated
// state to protect — but it is rate-limited per IP). Every other POST
// requires the CSRF token derived from the session (header
// x-csrf-token, or _csrf in a JSON body). The owner passphrase itself is
// never stored: only its salted hash lives in Worker Secrets (see
// scripts/gen-admin-passphrase.mjs).

import { randomBytes } from "node:crypto";
import {
  ORDER_TRANSITIONS,
  OrderTransitionError,
  type OrderStatus,
} from "../../core/order.ts";
import { MenuError, validateProduct, type MenuOptionGroup } from "../../core/menu.ts";
import { hashToken } from "../../core/identity.ts";
import {
  ADMIN_COOKIE_NAME,
  BIND_CODE_TTL_MS,
  RateLimiter,
  SESSION_TTL_MS,
  adminSessionCookie,
  clientIp,
  clearAdminSessionCookie,
  deriveCsrfToken,
  generateSessionToken,
  hashSessionToken,
  parseCookies,
  verifyCsrfToken,
  verifyPassphrase,
} from "./auth.ts";
import {
  DbConflictError,
  PayStatusError,
  PaymentRequiredError,
  shopDateString,
  type OrderRow,
  type ProductInput,
  type ProductRow,
  type SessionRow,
  type ShopDb,
} from "./db.ts";
import { loadShopConfig, type ShopConfig } from "./config.ts";
import { deliverPendingAlerts, type FetchFn } from "../notify/wecom.ts";
import { renderErrorPage, ORDER_STATUS_LABELS } from "./render.ts";
import {
  renderAdminLogin,
  renderAdminMenu,
  renderAdminOrderDetail,
  renderAdminOrders,
  renderAdminSettings,
  renderAdminStatus,
  renderStaffJoin,
  type AdminPageContext,
} from "./admin-render.ts";

export interface AdminEnv {
  passphraseHash?: string;
  passphraseSalt?: string;
  wecomWebhookUrl?: string;
  version: string;
  fetchFn?: FetchFn;
}

export interface AdminOptions {
  now?: () => number;
  /** Injectable rate limiter (tests pass a fresh one; production uses a
   *  module-level instance so the counters survive across requests). */
  limiter?: RateLimiter;
}

const defaultLimiter = new RateLimiter();
const MAX_BODY_BYTES = 1_000_000;
const ADMIN_PAGE_LIMIT = 50;
const STAFF_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function htmlResponse(html: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
      ...extraHeaders,
    },
  });
}

function redirect(location: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(null, { status: 302, headers: { location, ...extraHeaders } });
}

function errorJson(code: string, message: string, status: number): Response {
  return jsonResponse({ error: code, message }, status);
}

async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new Error("Request body is too large");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Request body is not valid JSON");
  }
}

function generateStaffCode(): string {
  const bytes = randomBytes(8);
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
): AdminPageContext {
  return {
    config,
    role: authed.session.role as "owner" | "staff",
    csrfToken: deriveCsrfToken(authed.rawToken),
    version: env.version,
    webhookConfigured: Boolean(env.wecomWebhookUrl),
  };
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

  // Public pages: login + staff join.
  if (method === "GET" && path === "/admin/login") {
    const authed = await resolveSession(request, db, nowMs);
    if (authed) return redirect("/admin");
    return htmlResponse(renderAdminLogin(config, { configured: isConfigured(env) }));
  }
  if (method === "POST" && path === "/admin/login") {
    return handleLogin(request, db, env, limiter, config, nowMs);
  }
  if (method === "GET" && path === "/admin/staff/join") {
    return htmlResponse(renderStaffJoin(config, {}));
  }
  if (method === "POST" && path === "/admin/staff/join") {
    return handleStaffJoin(request, db, limiter, config, nowMs);
  }

  // Everything else needs a session — fail closed.
  const authed = await resolveSession(request, db, nowMs);
  if (!authed) {
    if (isApi) return errorJson("UNAUTHORIZED", "需要店长登录", 401);
    return redirect("/admin/login");
  }
  const ctx = pageContext(config, authed, env);
  const isOwner = authed.session.role === "owner";

  if (method === "GET" && path === "/admin/logout") {
    await db.revokeSession(hashSessionToken(authed.rawToken));
    return redirect("/admin/login", { "set-cookie": clearAdminSessionCookie() });
  }

  try {
    // --- HTML pages -------------------------------------------------------
    if (method === "GET" && path === "/admin") {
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
      const maxUpdatedAt = orders.reduce((m, o) => Math.max(m, o.updated_at), 0);
      return htmlResponse(renderAdminOrders(ctx, orders, total, filter, maxUpdatedAt));
    }
    if (method === "GET" && path === "/admin/menu") {
      if (!isOwner) return htmlResponse(renderErrorPage(config, 403, "店员账号没有菜单管理权限"), 403);
      const products = await db.listProducts();
      return htmlResponse(renderAdminMenu(ctx, products));
    }
    if (method === "GET" && path === "/admin/settings") {
      if (!isOwner) return htmlResponse(renderErrorPage(config, 403, "店员账号没有设置权限"), 403);
      const settings = await db.listSettings();
      return htmlResponse(
        renderAdminSettings(ctx, settings, config.limits, config.paused),
      );
    }
    if (method === "GET" && path === "/admin/status") {
      if (!isOwner) return htmlResponse(renderErrorPage(config, 403, "店员账号没有状态页权限"), 403);
      const shopDate = shopDateString(nowMs, config.timezone);
      const [ordersByStatus, products, outboxPending, outboxFailed, failedAnswers, latestWx, latestReport] =
        await Promise.all([
          db.countOrdersByStatus(shopDate),
          db.countProducts(),
          db.countPendingOutbox(),
          db.countFailedOutbox(),
          db.countFailedAnswers(),
          db.getLatestWxMessageAt(),
          db.getLatestReportRun(),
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
        }),
      );
    }
    const detailMatch = /^\/admin\/orders\/([0-9a-f-]+)$/i.exec(path);
    if (method === "GET" && detailMatch) {
      const order = await db.getOrderByUuid(detailMatch[1] as string);
      if (!order) return htmlResponse(renderErrorPage(config, 404, "订单不存在"), 404);
      const events = await db.listOrderEvents(order.order_uuid);
      const next = [...(ORDER_TRANSITIONS[order.order_status as OrderStatus] ?? [])];
      return htmlResponse(renderAdminOrderDetail(ctx, order, events, next));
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
      return handleAdminApi(path, db, env, authed, body, nowMs);
    }
    if (method === "GET" && path === "/api/admin/orders") {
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
      const order = await db.getOrderByUuid(apiDetailMatch[1] as string);
      if (!order) return errorJson("ORDER_NOT_FOUND", "订单不存在", 404);
      const events = await db.listOrderEvents(order.order_uuid);
      return jsonResponse({ ...adminOrderJson(order), items: order.items, events });
    }
    if (method === "GET" && path === "/api/admin/alerts") {
      if (!isOwner) return errorJson("FORBIDDEN", "店员账号没有提醒权限", 403);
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
  return redirect("/admin");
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
    return htmlResponse(renderAdminLogin(config, { configured: false }), 503);
  }
  const ip = clientIp(request);
  const key = `login:${ip}`;
  if (limiter.isBlocked(key, nowMs)) {
    return htmlResponse(
      renderAdminLogin(config, { configured: true, error: "尝试太多次了，请 15 分钟后再试" }),
      429,
    );
  }
  let passphrase = "";
  try {
    const form = await request.formData();
    passphrase = String(form.get("passphrase") ?? "");
  } catch {
    return htmlResponse(renderAdminLogin(config, { configured: true, error: "提交失败，请重试" }), 400);
  }
  if (!verifyPassphrase(passphrase, env.passphraseSalt as string, env.passphraseHash as string)) {
    limiter.recordFailure(key, nowMs);
    return htmlResponse(renderAdminLogin(config, { configured: true, error: "口令不正确" }), 401);
  }
  limiter.reset(key);
  const token = generateSessionToken();
  await db.createSession({
    idHash: hashSessionToken(token),
    identityId: null,
    role: "owner",
    expiresAt: nowMs + SESSION_TTL_MS,
    createdAt: nowMs,
  });
  return redirect("/admin", {
    "set-cookie": adminSessionCookie(token, SESSION_TTL_MS / 1000),
  });
}

async function handleStaffJoin(
  request: Request,
  db: ShopDb,
  limiter: RateLimiter,
  config: ShopConfig,
  nowMs: number,
): Promise<Response> {
  const ip = clientIp(request);
  const key = `join:${ip}`;
  if (limiter.isBlocked(key, nowMs)) {
    return htmlResponse(renderStaffJoin(config, { error: "尝试太多次了，请 15 分钟后再试" }), 429);
  }
  let code = "";
  try {
    const form = await request.formData();
    code = String(form.get("code") ?? "").trim().toUpperCase();
  } catch {
    return htmlResponse(renderStaffJoin(config, { error: "提交失败，请重试" }), 400);
  }
  if (!code) {
    return htmlResponse(renderStaffJoin(config, { error: "请填写一次性码" }), 400);
  }
  const identityId = await db.consumeBindCode(hashToken(code), nowMs);
  if (!identityId) {
    limiter.recordFailure(key, nowMs);
    return htmlResponse(renderStaffJoin(config, { error: "码无效、已用过或已过期，请找店主重新发一个" }), 403);
  }
  limiter.reset(key);
  await db.createIdentity(identityId, null);
  const token = generateSessionToken();
  await db.createSession({
    idHash: hashSessionToken(token),
    identityId,
    role: "staff",
    expiresAt: nowMs + SESSION_TTL_MS,
    createdAt: nowMs,
  });
  return redirect("/admin", {
    "set-cookie": adminSessionCookie(token, SESSION_TTL_MS / 1000),
  });
}

async function handleAdminApi(
  path: string,
  db: ShopDb,
  env: AdminEnv,
  authed: AuthedSession,
  body: unknown,
  nowMs: number,
): Promise<Response> {
  const isOwner = authed.session.role === "owner";
  const b = (body ?? {}) as Record<string, unknown>;

  // M2.1: confirm in-store payment (owner + staff — the person at the
  // till confirms the money arrived). pay_status unpaid -> confirmed
  // only; anything else is a 409.
  const payMatch = /^\/api\/admin\/orders\/([0-9a-f-]+)\/pay$/i.exec(path);
  if (payMatch) {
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

  const statusMatch = /^\/api\/admin\/orders\/([0-9a-f-]+)\/status$/i.exec(path);
  if (statusMatch) {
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

  const availMatch = /^\/api\/admin\/products\/([A-Za-z0-9_-]+)\/available$/i.exec(path);
  if (availMatch) {
    if (!isOwner) return errorJson("FORBIDDEN", "店员账号没有菜单管理权限", 403);
    const available = b.available;
    if (available !== 0 && available !== 1) {
      return errorJson("INVALID_REQUEST", "available 只能是 0 或 1", 400);
    }
    const found = await db.setProductAvailable(availMatch[1] as string, available, nowMs);
    if (!found) return errorJson("PRODUCT_NOT_FOUND", "商品不存在", 404);
    return jsonResponse({ ok: true });
  }

  if (path === "/api/admin/products" || /^\/api\/admin\/products\/([A-Za-z0-9_-]+)$/i.test(path)) {
    if (!isOwner) return errorJson("FORBIDDEN", "店员账号没有菜单管理权限", 403);
    return handleProductUpsert(path, db, b, nowMs);
  }

  if (path === "/api/admin/settings") {
    if (!isOwner) return errorJson("FORBIDDEN", "店员账号没有设置权限", 403);
    const parsed = parseSettingsBody(b);
    if (typeof parsed === "string") return errorJson("INVALID_REQUEST", parsed, 400);
    for (const [key, value] of parsed) await db.setSetting(key, value);
    return jsonResponse({ ok: true });
  }

  if (path === "/api/admin/staff-codes") {
    if (!isOwner) return errorJson("FORBIDDEN", "店员账号不能发加入码", 403);
    const code = generateStaffCode();
    const identityId = crypto.randomUUID();
    await db.createBindCode(hashToken(code), identityId, nowMs + BIND_CODE_TTL_MS);
    // The code is shown exactly once, in this response. It is never
    // stored in plaintext — only its hash is in bind_codes.
    return jsonResponse({ code, expires_at: nowMs + BIND_CODE_TTL_MS });
  }

  if (path === "/api/admin/alerts/deliver") {
    if (!isOwner) return errorJson("FORBIDDEN", "店员账号没有提醒权限", 403);
    const summary = await deliverPendingAlerts(db, {
      webhookUrl: env.wecomWebhookUrl,
      fetchFn: env.fetchFn,
    });
    return jsonResponse(summary);
  }

  return errorJson("NOT_FOUND", "Not found", 404);
}

/** Validates a product create/update body; returns the ProductInput. */
function productInputFromBody(
  body: Record<string, unknown>,
  productId: string,
  existingImageKey: string | null,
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
    name_en: typeof body.name_en === "string" && body.name_en !== "" ? body.name_en : null,
    price_amount: body.price_amount,
    category: typeof body.category === "string" && body.category !== "" ? body.category : null,
    series: typeof body.series === "string" && body.series !== "" ? body.series : null,
    badge: typeof body.badge === "string" && body.badge !== "" ? body.badge : null,
    tags,
    description:
      typeof body.description === "string" && body.description !== ""
        ? body.description
        : null,
    option_groups: optionGroups,
    image_key: existingImageKey,
    available: body.available === 0 ? 0 : 1,
    sort_order: Number.isInteger(body.sort_order) ? (body.sort_order as number) : 0,
  };
  // Throws MenuError on any invalid field (bad price, bad option groups…).
  validateProduct(product);
  return product as ProductInput;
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
  if (updateMatch) {
    productId = updateMatch[1] as string;
    if (typeof b.product_id === "string" && b.product_id !== productId) {
      return errorJson("INVALID_REQUEST", "product_id 创建后不可改", 400);
    }
    const existing = (await db.listProducts()).find((p) => p.product_id === productId);
    if (!existing) return errorJson("PRODUCT_NOT_FOUND", "商品不存在", 404);
    existingImageKey = existing.image_key;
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
  let product: ProductInput;
  try {
    product = productInputFromBody(b, productId, existingImageKey);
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
    },
    updateMatch ? 200 : 201,
  );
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
  return out;
}
