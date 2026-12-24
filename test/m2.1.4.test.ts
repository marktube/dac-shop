import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { deriveCsrfToken, hashPassphrase, RateLimiter } from "../adapters/web/auth.ts";
import { renderAdminOrderDetail } from "../adapters/web/admin-render.ts";
import { DEFAULT_CONFIG } from "../adapters/web/config.ts";
import { productLinesFromSeedMenu, productsFromSeedMenu, settingsFromSeedBrand } from "../adapters/web/seed.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const NOW = Date.parse("2026-12-02T10:00:00+08:00");
const SALT = "test-salt-0001";
const PASSPHRASE = "correct horse battery staple";
const ENV: AdminEnv = {
  passphraseHash: hashPassphrase(PASSPHRASE, SALT),
  passphraseSalt: SALT,
  version: "test",
};
const UUID1 = "123e4567-e89b-12d3-a456-426614174000";

interface CallResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
  headers: Headers;
}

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
    line_id: p.line_id,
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
  return new MemoryShopDb({ settings: settingsFromSeedBrand(brand), products, productLines: productLinesFromSeedMenu(menu) });
}

function req(method: string, path: string, body?: unknown, headers?: Record<string, string>): Request {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json", ...headers },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`https://shop.test${path}`, init);
}

// Double-submit pair (2026-12-24 audit): login/join POSTs must
// carry the __Host-form_csrf cookie value in the _csrf field.
function formReq(path: string, fields: Record<string, string>): Request {
  return new Request(`https://shop.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "__Host-form_csrf=test-form-csrf-token-0123456789abcdef",
    },
    body: new URLSearchParams({ ...fields, _csrf: "test-form-csrf-token-0123456789abcdef" }),
  });
}

async function callWeb(db: MemoryShopDb, request: Request, nowMs: number = NOW): Promise<CallResult> {
  // M2.10: Turnstile stub — the order POST in this file carries a token
  // and verification always passes.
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

async function loginOwner(db: MemoryShopDb): Promise<{ cookie: string; csrf: string }> {
  const res = await callAdmin(db, formReq("/admin/login", { passphrase: PASSPHRASE }));
  assert.equal(res.status, 302, res.text);
  const cookie = res.headers.get("set-cookie") ?? "";
  const m = /__Host-admin_session=([^;]+)/.exec(cookie);
  assert.ok(m, `expected an __Host-admin_session cookie, got: ${cookie}`);
  const token = decodeURIComponent(m[1] as string);
  return { cookie: `__Host-admin_session=${encodeURIComponent(token)}`, csrf: deriveCsrfToken(token) };
}

async function placeOrder(db: MemoryShopDb, uuid: string): Promise<CallResult> {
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
      // M2.10: Turnstile token (the stub verifier in callWeb() accepts it).
      turnstileToken: "test-token",
    }),
  );
}

test("m2.1.4: detail page disables ALL action buttons while one request runs", () => {
  const order = {
    order_uuid: UUID1,
    pickup_no: "002",
    order_date: "2026-12-02",
    fulfillment_mode: "pickup",
    customer_name: "阿超",
    contact: "13800000000",
    requested_at: null,
    requested_text: "15:30",
    fulfillment_fields: null,
    currency_unit: "CNY",
    minor_unit: 100,
    total_amount: 1700,
    pay_status: "unpaid",
    order_status: "created",
    note: null,
    created_at: NOW,
    items: [],
  };
  const ctx = {
    config: { ...DEFAULT_CONFIG, paused: false },
    role: "owner" as const,
    csrfToken: "test-csrf",
    version: "test",
    webhookConfigured: false,
  };
  const html = renderAdminOrderDetail(ctx, order as never, [], ["preparing", "cancelled"]);
  assert.match(html, /data-pay>确认支付</);
  assert.match(html, /data-status="cancelled">取消订单</);
  // One click disables the whole row, not just the clicked button.
  // L2 adds the refund button to the same disabled set.
  assert.match(html, /function setButtons\(dis\)/);
  assert.match(html, /querySelectorAll\('\[data-pay\],\[data-status\],\[data-refund\]'\)/);
  assert.ok(!/t\.disabled=true/.test(html), "no single-button disable left");
  assert.ok(!/t\.disabled=false/.test(html), "no single-button re-enable left");
});

test("m2.1.4: pay on a cancelled order 409s and leaves pay_status unpaid", async () => {
  const db = seedDb();
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const cancelled = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "cancelled" }, headers),
  );
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json?.order_status, "cancelled");
  const paid = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, headers));
  assert.equal(paid.status, 409, paid.text);
  assert.equal(paid.json?.error, "PAY_STATUS");
  assert.match(String(paid.json?.message ?? ""), /订单已取消，无法确认支付/);
  const after = await db.getOrderByUuid(UUID1);
  assert.equal(after?.pay_status, "unpaid");
  assert.equal(after?.order_status, "cancelled");
});
