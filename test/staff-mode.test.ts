import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { hashToken } from "../core/identity.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import {
  RateLimiter,
  deriveCsrfToken,
  hashPassphrase,
  hashSessionToken,
} from "../adapters/web/auth.ts";
import { productsFromSeedMenu, settingsFromSeedBrand } from "../adapters/web/seed.ts";

const ROOT = new URL("..", import.meta.url).pathname;
// 2026-12-02 10:00:00 +08:00 — a fixed "now" so order dates are stable.
const NOW = Date.parse("2026-12-02T10:00:00+08:00");

const SALT = "test-salt-0001";
const PASSPHRASE = "correct horse battery staple";
const ENV: AdminEnv = {
  passphraseHash: hashPassphrase(PASSPHRASE, SALT),
  passphraseSalt: SALT,
  version: "test",
};

function seedDb(): MemoryShopDb {
  const menu = JSON.parse(readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"));
  const brand = JSON.parse(readFileSync(`${ROOT}examples/dac/brand.json`, "utf8"));
  const products: ProductRow[] = productsFromSeedMenu(menu).map((p) => ({
    product_id: p.product_id,
    name: p.name,
    name_en: p.name_en,
    price_amount: p.price_amount,
    category: p.category,
    series: p.series,
    badge: p.badge,
    tags: JSON.stringify(p.tags),
    description: p.description,
    description_en: p.description_en,
    tags_en: JSON.stringify(p.tags_en),
    badge_en: p.badge_en,
    option_groups: JSON.stringify(p.option_groups),
    image_key: p.image_key,
    available: p.available,
    listed: 1,
    sort_order: p.sort_order,
  }));
  return new MemoryShopDb({ settings: settingsFromSeedBrand(brand), products });
}

function req(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Request {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json", ...headers },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`https://shop.test${path}`, init);
}

function formReq(
  path: string,
  fields: Record<string, string>,
  headers?: Record<string, string>,
): Request {
  return new Request(`https://shop.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields),
  });
}

interface CallResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
  headers: Headers;
}

async function callAdmin(
  db: MemoryShopDb,
  request: Request,
  env: AdminEnv = ENV,
  nowMs: number = NOW,
  limiter: RateLimiter = new RateLimiter(),
): Promise<CallResult> {
  const res = await handleAdminRequest(request, db, env, { now: () => nowMs, limiter });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // HTML pages are not JSON.
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function callWeb(
  db: MemoryShopDb,
  request: Request,
  nowMs: number = NOW,
): Promise<CallResult> {
  const res = await handleWebRequest(request, db, {
    now: () => nowMs,
    turnstileSecret: "test-secret",
    turnstileVerify: async () => true,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // HTML pages are not JSON.
  }
  return { status: res.status, json, text, headers: res.headers };
}

function sessionTokenFrom(res: CallResult): string {
  const cookie = res.headers.get("set-cookie") ?? "";
  const m = /admin_session=([^;]+)/.exec(cookie);
  assert.ok(m, `expected an admin_session cookie, got: ${cookie}`);
  return decodeURIComponent(m[1] as string);
}

async function loginOwner(
  db: MemoryShopDb,
  nowMs: number = NOW,
  limiter: RateLimiter = new RateLimiter(),
): Promise<{ cookie: string; csrf: string }> {
  const res = await callAdmin(db, formReq("/admin/login", { passphrase: PASSPHRASE }), ENV, nowMs, limiter);
  assert.equal(res.status, 302, res.text);
  const token = sessionTokenFrom(res);
  return { cookie: `admin_session=${encodeURIComponent(token)}`, csrf: deriveCsrfToken(token) };
}

async function loginStaff(
  db: MemoryShopDb,
  nowMs: number = NOW,
): Promise<{ cookie: string; csrf: string }> {
  const { cookie, csrf } = await loginOwner(db, nowMs);
  const ownerHeaders = { cookie, "x-csrf-token": csrf };
  const issued = await callAdmin(db, req("POST", "/api/admin/staff-codes", {}, ownerHeaders));
  assert.equal(issued.status, 200, issued.text);
  const code = String(issued.json?.code);
  const joined = await callAdmin(db, formReq("/admin/staff/join", { code }));
  assert.equal(joined.status, 302, joined.text);
  const staffToken = sessionTokenFrom(joined);
  const staffSession = await db.getSessionByHash(hashSessionToken(staffToken));
  assert.equal(staffSession?.role, "staff");
  return {
    cookie: `admin_session=${encodeURIComponent(staffToken)}`,
    csrf: deriveCsrfToken(staffToken),
  };
}

async function placeOrder(
  db: MemoryShopDb,
  uuid: string,
  nowMs: number = NOW,
): Promise<CallResult> {
  return callWeb(
    db,
    req("POST", "/api/orders", {
      order_uuid: uuid,
      lines: [{ product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "no-sugar"] }],
      fulfillment_mode: "pickup",
      source: "direct",
      customer_name: "阿超",
      contact: "13800000000",
      requested_text: "15:30",
      turnstileToken: "test-token",
    }),
    nowMs,
  );
}

const UUID1 = "123e4567-e89b-12d3-a456-426614174000";
const UUID2 = "123e4567-e89b-12d3-a456-426614174001";
const UUID3 = "123e4567-e89b-12d3-a456-426614174002";

// --- Staff mode: what staff CAN do (order operations only) ---------------

test("staff-mode: staff can list/detail orders, pay, move status, and cancel", async () => {
  const db = seedDb();
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const staff = await loginStaff(db);
  const h = { cookie: staff.cookie, "x-csrf-token": staff.csrf };

  // List + detail, HTML and JSON.
  const list = await callAdmin(db, new Request("https://shop.test/admin", { headers: { cookie: staff.cookie } }));
  assert.equal(list.status, 200, list.text);
  const listApi = await callAdmin(db, new Request("https://shop.test/api/admin/orders", { headers: { cookie: staff.cookie } }));
  assert.equal(listApi.status, 200, listApi.text);
  const detail = await callAdmin(db, new Request(`https://shop.test/admin/orders/${UUID1}`, { headers: { cookie: staff.cookie } }));
  assert.equal(detail.status, 200, detail.text);
  const detailApi = await callAdmin(db, new Request(`https://shop.test/api/admin/orders/${UUID1}`, { headers: { cookie: staff.cookie } }));
  assert.equal(detailApi.status, 200, detailApi.text);

  // Confirm payment, then move to preparing, then cancel from preparing.
  const paid = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, h));
  assert.equal(paid.status, 200, paid.text);
  const moved = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "preparing" }, h));
  assert.equal(moved.status, 200, moved.text);
  const cancelled = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "cancelled" }, h));
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json?.order_status, "cancelled");
});

// --- Staff mode: what staff CANNOT do (everything owner-only) -----------

test("staff-mode: staff gets 403 on every owner-only route", async () => {
  const db = seedDb();
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const staff = await loginStaff(db);
  const h = { cookie: staff.cookie, "x-csrf-token": staff.csrf };
  const owner = await loginOwner(db);
  const oh = { cookie: owner.cookie, "x-csrf-token": owner.csrf };

  // Owner-only HTML pages.
  for (const path of ["/admin/menu", "/admin/settings", "/admin/status"]) {
    const res = await callAdmin(db, new Request(`https://shop.test${path}`, { headers: { cookie: staff.cookie } }));
    assert.equal(res.status, 403, path);
  }
  // Owner-only JSON APIs.
  const forbidden: Array<[string, Request]> = [
    ["menu save", req("POST", "/api/admin/products/geisha-dirty", { name: "x", price_amount: 100 }, h)],
    ["available toggle", req("POST", "/api/admin/products/geisha-dirty/available", { available: 0 }, h)],
    ["listed toggle", req("POST", "/api/admin/products/geisha-dirty/listed", { listed: 0 }, h)],
    ["settings save", req("POST", "/api/admin/settings", { max_open_orders: "2" }, h)],
    ["staff-codes issue", req("POST", "/api/admin/staff-codes", {}, h)],
    ["alerts read", req("GET", "/api/admin/alerts", undefined, h)],
    ["alerts deliver", req("POST", "/api/admin/alerts/deliver", {}, h)],
  ];
  for (const [label, request] of forbidden) {
    const res = await callAdmin(db, request);
    assert.equal(res.status, 403, label);
    assert.equal(res.json?.error, "FORBIDDEN", label);
  }
  // Image upload is owner-only too (checked before CSRF).
  const upload = await callAdmin(
    db,
    new Request("https://shop.test/api/admin/upload-image", {
      method: "POST",
      headers: { cookie: staff.cookie },
      body: "not-a-real-multipart-body",
    }),
  );
  assert.equal(upload.status, 403, "upload-image");
});

// --- Staff mode: refund is owner-only -------------------------------------

test("staff-mode: refund is owner-only, and staff never see the refund button", async () => {
  const db = seedDb();
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const owner = await loginOwner(db);
  const oh = { cookie: owner.cookie, "x-csrf-token": owner.csrf };
  const paid = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, oh));
  assert.equal(paid.status, 200, paid.text);

  const staff = await loginStaff(db);
  const h = { cookie: staff.cookie, "x-csrf-token": staff.csrf };
  const staffRefund = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/refund`, {}, h));
  assert.equal(staffRefund.status, 403);
  assert.equal(staffRefund.json?.error, "FORBIDDEN");
  // The order is still confirmed — the refused refund changed nothing.
  assert.equal((await db.getOrderByUuid(UUID1))?.pay_status, "confirmed");

  // Staff detail page has no refund button; owner detail page does.
  const staffDetail = await callAdmin(db, new Request(`https://shop.test/admin/orders/${UUID1}`, { headers: { cookie: staff.cookie } }));
  assert.equal(staffDetail.status, 200);
  assert.ok(!staffDetail.text.includes("data-refund>确认退款"), "staff must not see the refund button");
  const ownerDetail = await callAdmin(db, new Request(`https://shop.test/admin/orders/${UUID1}`, { headers: { cookie: owner.cookie } }));
  assert.equal(ownerDetail.status, 200);
  assert.ok(ownerDetail.text.includes("data-refund>确认退款"), "owner sees the refund button");

  // Owner refund works.
  const refunded = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/refund`, {}, oh));
  assert.equal(refunded.status, 200, refunded.text);
  assert.equal(refunded.json?.pay_status, "refunded");
});

// --- Desk delivery disabled ------------------------------------------------

test("staff-mode: deliver_to_desk orders are refused (400), pickup still works", async () => {
  const db = seedDb();
  const desk = await callWeb(
    db,
    req("POST", "/api/orders", {
      order_uuid: UUID1,
      lines: [{ product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "no-sugar"] }],
      fulfillment_mode: "deliver_to_desk",
      source: "direct",
      customer_name: "阿超",
      contact: "13800000000",
      fulfillment_fields: { desk_no: "1608" },
      requested_text: "15:30",
      turnstileToken: "test-token",
    }),
  );
  assert.equal(desk.status, 400);
  assert.equal(desk.json?.error, "INVALID_FULFILLMENT_MODE");

  const pickup = await placeOrder(db, UUID2);
  assert.equal(pickup.status, 201, pickup.text);
  assert.equal(pickup.json?.fulfillment_mode, "pickup");
});

test("staff-mode: /order shows only the pickup option (no desk delivery)", async () => {
  const db = seedDb();
  const page = await callWeb(db, req("GET", "/order"));
  assert.equal(page.status, 200);
  assert.match(page.text, /value="pickup"/);
  assert.ok(!page.text.includes('value="deliver_to_desk"'), "desk option must not render");
  assert.ok(!page.text.includes("送餐到工位"), "desk label must not render");
  assert.ok(!page.text.includes("Delivery to desk"), "desk label (en) must not render");
});

test("staff-mode: a legacy deliver_to_desk order stays viewable and completable", async () => {
  const db = seedDb();
  // Inserted directly at the DB layer (the API now refuses new desk
  // orders) — this is an order placed before the mode was disabled.
  const token = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  await db.createOrder(
    {
      order_uuid: UUID3,
      request_hash: "legacy-desk-order",
      pickup_no: "001",
      order_date: "2026-12-02",
      source: "direct",
      fulfillment_mode: "deliver_to_desk",
      customer_name: "阿超",
      contact: "13800000000",
      requested_text: "15:30",
      fulfillment_fields: { desk_no: "1608" },
      currency_unit: "CNY",
      minor_unit: 100,
      total_amount: 1500,
      pay_level: 1,
      note: null,
      items: [{ product_id: "geisha-dirty", name_snapshot: "中烘瑰夏 Dirty", unit_amount: 1500, options: {}, qty: 1 }],
      created_at: NOW,
    },
    hashToken(token),
    NOW + 7 * 24 * 60 * 60 * 1000,
  );
  // Customer lookup still works.
  const page = await callWeb(db, req("GET", `/o/${token}`));
  assert.equal(page.status, 200);
  assert.match(page.text, /001/);
  // Admin can still pay it and run it to completed.
  const owner = await loginOwner(db);
  const h = { cookie: owner.cookie, "x-csrf-token": owner.csrf };
  const paid = await callAdmin(db, req("POST", `/api/admin/orders/${UUID3}/pay`, {}, h));
  assert.equal(paid.status, 200, paid.text);
  for (const to of ["preparing", "ready", "completed"]) {
    const moved = await callAdmin(db, req("POST", `/api/admin/orders/${UUID3}/status`, { to_status: to }, h));
    assert.equal(moved.status, 200, to);
  }
  assert.equal((await db.getOrderByUuid(UUID3))?.order_status, "completed");
});
