// Web route handlers (DESIGN.md §5, §6).
// Pure request/response logic over the ShopDb interface — no direct D1
// calls here, so the same handlers run in the Worker (D1ShopDb) and in
// tests (MemoryShopDb). Routes mounted here: GET /, /order, /api/menu,
// POST /api/orders, GET /o/:token, GET /news/:slug, GET /assets/*,
// GET /__health.
// The public customer cancel (POST /api/orders/:uuid/cancel) was removed
// 2026-12-04: customers cancel only via the shop (owner/staff in /admin).
// The route below answers 410 Gone so a client can tell it was
// deliberately removed, not mistyped. Everything else is 404: /admin,
// /wechat, /a/, /b/, /history land in M3/M4/M6/M8.

import {
  priceOrder,
  PricingError,
  OrderTransitionError,
  type CartLine,
  type MenuProductForPricing,
  type PricedOption,
} from "../../core/order.ts";
import type { MenuOptionGroup } from "../../core/menu.ts";
import { formatPickupNo, generateLookupToken, hashToken, nextPickupNo } from "../../core/identity.ts";
import {
  validateCreateOrderRequest,
  OrderRequestError,
  checkIdempotency,
  checkRateLimits,
  computeRequestHash,
  type CreateOrderRequest,
} from "./index.ts";
import {
  DbConflictError,
  LOOKUP_TOKEN_TTL_MS,
  shopDateString,
  type OrderInput,
  type OrderItemInput,
  type OrderRow,
  type ProductLineRow,
  type ProductRow,
  type ShopDb,
} from "./db.ts";
import { loadShopConfig, type ShopConfig } from "./config.ts";
import { parseLang } from "./i18n.ts";
import {
  displayProducts,
  parseShowcaseView,
  renderAnnouncementPage,
  renderErrorPage,
  renderLookupPage,
  renderOrderPage,
  renderShowcasePage,
  type DisplayProduct,
} from "./render.ts";
import { handleAssetRequest, type R2BucketLike } from "./assets.ts";
import {
  TurnstileUnavailableError,
  verifyTurnstileToken,
} from "./turnstile.ts";

const MAX_BODY_BYTES = 1_000_000;

export interface HandlerOptions {
  now?: (() => number) | undefined;
  /** R2 bucket for /assets/* (undefined = no storage configured: 404). */
  assets?: R2BucketLike | undefined;
  /** Cloudflare Turnstile secret (Worker Secret TURNSTILE_SECRET_KEY,
   *  M2.10). Absent in tests unless the test sets it — and an order
   *  submitted without it configured fails closed (500), never skips
   *  verification. */
  turnstileSecret?: string | undefined;
  /** Turnstile verifier override (tests inject a stub so no network
   *  call happens; production uses the real siteverify call). */
  turnstileVerify?: ((token: string) => Promise<boolean>) | undefined;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
    },
  });
}

function errorJson(code: string, message: string, status: number): Response {
  return jsonResponse({ error: code, message }, status);
}

interface MenuIndex {
  /** product_id -> pricing data (server prices only). */
  pricing: Record<string, MenuProductForPricing>;
  /** product_id -> option_id -> { group_id, label, price_delta }. */
  optionLookup: Record<string, Record<string, { group_id: string; label: string; price_delta: number }>>;
  /** product_id -> display product. */
  display: Record<string, DisplayProduct>;
}

function buildMenuIndex(rows: readonly ProductRow[]): MenuIndex {
  const products = displayProducts(rows);
  const pricing: Record<string, MenuProductForPricing> = {};
  const optionLookup: MenuIndex["optionLookup"] = {};
  const display: Record<string, DisplayProduct> = {};
  for (const p of products) {
    display[p.product_id] = p;
    const groups: MenuOptionGroup[] = p.option_groups.map((g) => ({
      id: g.id,
      name: g.name,
      required: g.required,
      default_option_id: g.default_option_id,
      options: g.options.map((o) => ({ id: o.id, label: o.label, price_delta: o.price_delta })),
    }));
    pricing[p.product_id] = {
      product_id: p.product_id,
      price_amount: p.price_amount,
      available: p.available,
      // Groups keep their required flags for pricing enforcement
      // (2026-12-24 audit) instead of a flattened delta map.
      option_groups: groups.map((g) => ({
        id: g.id,
        required: g.required,
        options: g.options.map((o) => ({ id: o.id, price_delta: o.price_delta })),
      })),
    };
    const lookup: Record<string, { group_id: string; label: string; price_delta: number }> = {};
    for (const g of groups) {
      for (const o of g.options) {
        lookup[o.id] = { group_id: g.id, label: o.label, price_delta: o.price_delta };
      }
    }
    optionLookup[p.product_id] = lookup;
  }
  return { pricing, optionLookup, display };
}

async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new OrderRequestError("Request body is too large");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OrderRequestError("Request body is not valid JSON");
  }
}

/** Resolves a request line's options against the server menu.
 *  Bare option ids are priced from the server; objects carrying a
 *  client-claimed price_delta keep it so priceOrder can flag a stale cart. */
function resolveLineOptions(
  line: CreateOrderRequest["lines"][number],
  optionLookup: Record<string, { group_id: string; label: string; price_delta: number }>,
): PricedOption[] {
  const out: PricedOption[] = [];
  for (const opt of line.options ?? []) {
    const optionId = typeof opt === "string" ? opt : opt.option_id;
    const found = optionLookup[optionId];
    // A claimed price_delta is kept so priceOrder can flag a stale cart.
    // No claim (bare id, or object without price_delta) resolves to the
    // server price. An unknown option id resolves to -1 so priceOrder
    // rejects it as OPTION_INVALID (its delta lookup finds nothing).
    const claimed = typeof opt === "object" ? opt.price_delta : undefined;
    out.push({
      option_id: optionId,
      group_id: found?.group_id,
      price_delta: claimed ?? found?.price_delta ?? -1,
    });
  }
  return out;
}

function orderPublicJson(order: OrderRow, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    order_uuid: order.order_uuid,
    pickup_no: order.pickup_no,
    order_date: order.order_date,
    order_status: order.order_status,
    fulfillment_mode: order.fulfillment_mode,
    requested_at: order.requested_at,
    requested_text: order.requested_text,
    currency_unit: order.currency_unit,
    minor_unit: order.minor_unit,
    total_amount: order.total_amount,
    pay_level: order.pay_level,
    pay_status: order.pay_status,
    note: order.note,
    created_at: order.created_at,
    items: order.items.map((item) => ({
      product_id: item.product_id,
      name: item.name_snapshot,
      qty: item.qty,
      unit_amount: item.price_amount_snapshot,
      options: JSON.parse(item.options_snapshot) as unknown,
      note: item.note,
    })),
    ...extra,
  };
}

async function handleCreateOrder(
  request: Request,
  db: ShopDb,
  config: ShopConfig,
  menu: MenuIndex,
  nowMs: number,
  opts: HandlerOptions = {},
): Promise<Response> {
  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch (e) {
    if (e instanceof OrderRequestError) return errorJson("INVALID_REQUEST", e.message, 400);
    throw e;
  }
  let req: CreateOrderRequest;
  try {
    req = validateCreateOrderRequest(body);
  } catch (e) {
    if (e instanceof OrderRequestError) return errorJson("INVALID_REQUEST", e.message, 400);
    throw e;
  }
  // M2.10 — Turnstile: the token is verified before the order is
  // created (and before pricing / idempotency / limits, so a bot never
  // gets past this gate). Fail closed at every step: a missing token
  // or a rejected token is a 400; a missing secret or an unreachable
  // siteverify endpoint is a 500 and no order is created.
  const turnstileToken = req.turnstileToken;
  if (typeof turnstileToken !== "string" || turnstileToken.length === 0) {
    return errorJson("TURNSTILE_REQUIRED", "请完成人机验证。", 400);
  }
  if (!opts.turnstileSecret) {
    return errorJson("TURNSTILE_UNAVAILABLE", "人机验证服务未配置，请稍后再试。", 500);
  }
  let verified: boolean;
  try {
    verified = opts.turnstileVerify
      ? await opts.turnstileVerify(turnstileToken)
      : await verifyTurnstileToken(turnstileToken, opts.turnstileSecret);
  } catch (e) {
    if (e instanceof TurnstileUnavailableError) {
      return errorJson("TURNSTILE_UNAVAILABLE", "人机验证服务暂时不可用，请稍后再试。", 500);
    }
    throw e;
  }
  if (!verified) {
    return errorJson("TURNSTILE_FAILED", "人机验证未通过，请重试。", 400);
  }
  if (!config.fulfillmentModes.includes(req.fulfillment_mode)) {
    return errorJson(
      "INVALID_FULFILLMENT_MODE",
      `fulfillment_mode must be one of: ${config.fulfillmentModes.join(", ")}`,
      400,
    );
  }

  // Server-side pricing: the client price is never trusted.
  const cartLines: CartLine[] = req.lines.map((line) => ({
    product_id: line.product_id,
    qty: line.qty,
    options: resolveLineOptions(line, menu.optionLookup[line.product_id] ?? {}),
    client_total: line.client_total,
  }));
  let priced;
  try {
    priced = priceOrder(cartLines, menu.pricing);
  } catch (e) {
    if (e instanceof PricingError) return errorJson(e.code, e.message, 400);
    throw e;
  }

  // Idempotency: same UUID + same body replays the stored order (without
  // the lookup token — it was shown once, only its hash is stored).
  const requestHash = computeRequestHash(body);
  const existing = await db.getOrderByUuid(req.order_uuid);
  if (existing) {
    try {
      checkIdempotency(existing.request_hash, requestHash);
    } catch (e) {
      const status = (e as Error & { status?: number }).status ?? 409;
      return errorJson("ORDER_CONFLICT", (e as Error).message, status);
    }
    return jsonResponse(
      orderPublicJson(existing, { lookup_token: null, replayed: true }),
      200,
    );
  }

  // Owner pause switch (§6.3): when on, refuse new orders until re-opened.
  if (config.paused) {
    return errorJson("SHOP_PAUSED", "本店暂停接单，稍后再试", 429);
  }

  // Peak limiting (§6.3): unset limits mean no limiting.
  const openOrders = await db.countOpenOrders();
  const ordersLastMinute = await db.countOrdersSince(nowMs - 60_000);
  const limit = checkRateLimits(config.limits, openOrders, ordersLastMinute);
  if (!limit.allowed) {
    return errorJson("SHOP_BUSY", "现在太忙了，稍后再试", 429);
  }

  const orderDate = shopDateString(nowMs, config.timezone);
  const pickupNo = formatPickupNo(nextPickupNo(await db.getPickupCounter(orderDate)));
  const token = generateLookupToken();
  const tokenHash = hashToken(token);
  const tokenExpiresAt = nowMs + LOOKUP_TOKEN_TTL_MS;

  const items: OrderItemInput[] = req.lines.map((line, i) => {
    const pricedLine = priced.lines[i];
    if (!pricedLine) throw new Error("priced line missing");
    const lookup = menu.optionLookup[line.product_id] ?? {};
    const options: OrderItemInput["options"] = {};
    for (const opt of resolveLineOptions(line, lookup)) {
      const found = lookup[opt.option_id];
      // The snapshot is keyed by group id and carries the chosen
      // option id (the old code spread `found`, which stored group_id
      // and dropped option_id — the stored snapshot then violated its
      // own type and could not say which option was picked).
      if (found) options[found.group_id] = { option_id: opt.option_id, label: found.label, price_delta: found.price_delta };
    }
    return {
      product_id: line.product_id,
      name_snapshot: menu.display[line.product_id]?.name ?? line.product_id,
      unit_amount: pricedLine.unit_amount,
      options,
      qty: line.qty,
      note: line.note ?? null,
    };
  });

  const input: OrderInput = {
    order_uuid: req.order_uuid,
    request_hash: requestHash,
    pickup_no: pickupNo,
    order_date: orderDate,
    source: req.source,
    fulfillment_mode: req.fulfillment_mode,
    customer_name: req.customer_name ?? null,
    contact: req.contact ?? null,
    requested_at: req.requested_at ?? null,
    requested_text: req.requested_text ?? null,
    fulfillment_fields: req.fulfillment_fields ?? null,
    currency_unit: config.currencyUnit,
    minor_unit: config.minorUnit,
    total_amount: priced.total_amount,
    pay_level: config.payLevel, // L1 (1) or L2 (2) per settings pay.level (DESIGN.md §8).
    note: req.note ?? null,
    items,
    created_at: nowMs,
  };
  let created: OrderRow;
  try {
    created = await db.createOrder(input, tokenHash, tokenExpiresAt);
  } catch (e) {
    if (e instanceof DbConflictError) {
      return errorJson("ORDER_CONFLICT", "订单冲突，请用同一单号重试", 409);
    }
    throw e;
  }
  return jsonResponse(
    orderPublicJson(created, {
      lookup_token: token,
      lookup_url: `/o/${token}`,
      expires_at: tokenExpiresAt,
    }),
    201,
  );
}

async function handleLookup(
  request: Request,
  db: ShopDb,
  config: ShopConfig,
  token: string,
  nowMs: number,
): Promise<Response> {
  const wantsJson = (request.headers.get("accept") ?? "").includes("application/json");
  const order = await db.getOrderByTokenHash(hashToken(token));
  if (!order || order.token_expires_at === null || order.token_expires_at <= nowMs) {
    if (wantsJson) return errorJson("ORDER_NOT_FOUND", "订单不存在或已过期", 404);
    return htmlResponse(renderErrorPage(config, 404, "订单不存在或已过期"), 404);
  }
  if (wantsJson) return jsonResponse(orderPublicJson(order));
  const autoRefresh = ["created", "preparing", "ready"].includes(order.order_status);
  return htmlResponse(renderLookupPage(config, order, { autoRefresh }));
}

function menuJson(
  config: ShopConfig,
  rows: readonly ProductRow[],
  lines: readonly ProductLineRow[],
): Response {
  const products = displayProducts(rows);
  // Only lines with at least one listed product are named — an empty
  // line is invisible on every customer surface, this API included.
  const visibleLineIds = new Set(
    products.map((p) => p.line_id).filter((id): id is string => id !== null),
  );
  return jsonResponse({
    currency_unit: config.currencyUnit,
    minor_unit: config.minorUnit,
    product_lines: lines
      .filter((l) => visibleLineIds.has(l.line_id))
      .map((l) => ({
        line_id: l.line_id,
        name: l.name,
        name_en: l.name_en,
        description: l.description,
        description_en: l.description_en,
        image_key: l.image_key,
        sort_order: l.sort_order,
      })),
    products: products.map((p) => ({
      product_id: p.product_id,
      name: p.name,
      name_en: p.name_en,
      price_amount: p.price_amount,
      category: p.category,
      series: p.series,
      line_id: p.line_id,
      badge: p.badge,
      badge_en: p.badge_en,
      tags: p.tags,
      tags_en: p.tags_en,
      description: p.description,
      description_en: p.description_en,
      image_key: p.image_key,
      available: p.available,
      sort_order: p.sort_order,
      option_groups: p.option_groups,
    })),
  });
}

/** Main web entry: routes the request over a ShopDb. */
export async function handleWebRequest(
  request: Request,
  db: ShopDb,
  opts: HandlerOptions = {},
): Promise<Response> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "GET" && path === "/__health") {
    return jsonResponse({ ok: true, ts: nowMs });
  }

  try {
    // Product images stream straight from the R2 binding (M2.1); the
    // handler 404s on unknown keys, so no D1/config load is needed here.
    if (method === "GET" && path.startsWith("/assets/")) {
      return handleAssetRequest(request, opts.assets);
    }
    if (method === "GET" && path === "/") {
      const config = await loadShopConfig(db);
      const rows = await db.listListedProducts();
      const lines = await db.listProductLines();
      const announcements = await db.listAnnouncements({ publishedOnly: true });
      const products = displayProducts(rows);
      // Bilingual showcase (M2.3): ?lang=en renders the English page;
      // ?view=team|magic|news|menu opens that view initially (default:
      // intro hero).
      const lang = parseLang(url.searchParams.get("lang"));
      const view = parseShowcaseView(url.searchParams.get("view"));
      return htmlResponse(
        renderShowcasePage(config, products, { lang, view, lines, announcements }),
      );
    }
    // News article (0008): a published text announcement renders in
    // the site chrome; an HTML announcement serves its uploaded page
    // verbatim under a sandbox CSP (opaque origin — its scripts run
    // but cannot touch site cookies or storage). Drafts and unknown
    // slugs are 404, indistinguishable from each other.
    const newsMatch = /^\/news\/([a-z0-9][a-z0-9-]*)$/.exec(path);
    if (method === "GET" && newsMatch) {
      const announcement = await db.getAnnouncement(newsMatch[1] as string);
      if (!announcement || announcement.published !== 1) {
        const config = await loadShopConfig(db);
        return htmlResponse(renderErrorPage(config, 404, "这个页面不存在"), 404);
      }
      if (announcement.html_key) {
        const object = opts.assets ? await opts.assets.get(announcement.html_key) : null;
        if (!object) {
          const config = await loadShopConfig(db);
          return htmlResponse(renderErrorPage(config, 404, "这个页面不存在"), 404);
        }
        return new Response(object.body, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-length": String(object.size),
            "content-security-policy": "sandbox allow-scripts",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          },
        });
      }
      const config = await loadShopConfig(db);
      const lang = parseLang(url.searchParams.get("lang"));
      return htmlResponse(renderAnnouncementPage(config, announcement, lang));
    }
    if (method === "GET" && path === "/order") {
      const config = await loadShopConfig(db);
      const rows = await db.listListedProducts();
      const lines = await db.listProductLines();
      const products = displayProducts(rows);
      const lang = parseLang(url.searchParams.get("lang"));
      return htmlResponse(renderOrderPage(config, products, { lang, lines }));
    }
    if (method === "GET" && path === "/api/menu") {
      const config = await loadShopConfig(db);
      const rows = await db.listListedProducts();
      const lines = await db.listProductLines();
      return menuJson(config, rows, lines);
    }
    if (method === "POST" && path === "/api/orders") {
      const config = await loadShopConfig(db);
      const rows = await db.listListedProducts();
      return handleCreateOrder(request, db, config, buildMenuIndex(rows), nowMs, opts);
    }
    const lookupMatch = /^\/o\/([A-Za-z0-9_-]+)$/.exec(path);
    if (method === "GET" && lookupMatch) {
      const config = await loadShopConfig(db);
      return handleLookup(request, db, config, lookupMatch[1] as string, nowMs);
    }
    // Customer cancel was removed 2026-12-04 (staff-mode change): a
    // customer can no longer cancel their own order. The endpoint
    // answers 410 Gone (deliberately removed) instead of 404, and the
    // request body is never read. Cancellation is owner/staff only,
    // via POST /api/admin/orders/:uuid/status with to_status=cancelled.
    const cancelMatch = /^\/api\/orders\/([0-9a-f-]+)\/cancel$/i.exec(path);
    if (method === "POST" && cancelMatch) {
      return errorJson("CUSTOMER_CANCEL_DISABLED", "顾客取消已关闭，请联系店家取消订单", 410);
    }
  } catch (e) {
    if (e instanceof PricingError) return errorJson(e.code, e.message, 400);
    if (e instanceof OrderRequestError) return errorJson("INVALID_REQUEST", e.message, 400);
    if (e instanceof OrderTransitionError) return errorJson("ORDER_NOT_CANCELLABLE", e.message, 409);
    if (e instanceof DbConflictError) return errorJson("ORDER_CONFLICT", e.message, 409);
    console.error("handleWebRequest failed:", e);
    return errorJson("INTERNAL_ERROR", "服务器开小差了，请稍后再试", 500);
  }

  // Not a web route (admin / wechat / answers / history land elsewhere).
  const config = await loadShopConfig(db).catch(() => null);
  if (config && !request.headers.get("accept")?.includes("application/json")) {
    return htmlResponse(renderErrorPage(config, 404, "这个页面不存在"), 404);
  }
  return errorJson("NOT_FOUND", "Not found", 404);
}
