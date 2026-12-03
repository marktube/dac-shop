import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import { productsFromSeedMenu, settingsFromSeedBrand } from "../adapters/web/seed.ts";

const ROOT = new URL("..", import.meta.url).pathname;
// 2026-12-02 10:00:00 +08:00 — a fixed "now" so order dates are stable.
const NOW = Date.parse("2026-12-02T10:00:00+08:00");
const DAY = 24 * 60 * 60 * 1000;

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

async function call(
  db: MemoryShopDb,
  request: Request,
  nowMs: number = NOW,
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const res = await handleWebRequest(request, db, {
    now: () => nowMs,
    // M2.10: Turnstile stub — every order POST in this file carries a
    // token (see ORDER_BODY) and verification always passes, so the
    // pre-Turnstile behaviour under test is unchanged.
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
  return { status: res.status, json, text };
}

const ORDER_BODY = {
  order_uuid: "123e4567-e89b-12d3-a456-426614174000",
  lines: [
    { product_id: "geisha-sparkling-americano", qty: 1, options: ["standard-ice", "no-sugar"] },
    { product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "no-sugar"] },
  ],
  fulfillment_mode: "pickup",
  source: "direct",
  // M2.1: checkout identity is required (name, contact, requested time).
  customer_name: "阿超",
  contact: "13800000000",
  requested_text: "15:30",
  // M2.10: Turnstile token (the stub verifier in call() accepts it).
  turnstileToken: "test-token",
};

test("m2: health probe returns ok", async () => {
  const db = seedDb();
  const out = await call(db, req("GET", "/__health"));
  assert.equal(out.status, 200);
  assert.equal(out.json?.ok, true);
});

test("m2: menu JSON lists 9 products with option groups, sold-out included", async () => {
  const db = seedDb();
  const out = await call(db, req("GET", "/api/menu"));
  assert.equal(out.status, 200);
  const products = out.json?.products as Record<string, unknown>[];
  assert.equal(products.length, 9);
  assert.equal(out.json?.currency_unit, "CNY");
  assert.equal(out.json?.minor_unit, 100);
  const dirty = products.find((p) => p.product_id === "geisha-dirty");
  assert.deepEqual(
    (dirty?.option_groups as { id: string }[]).map((g) => g.id),
    ["temperature", "sweetness"],
  );
  // Sold-out products are listed (greyed on the page), never hidden.
  const rows = await db.listProducts();
  const latte = rows.find((r) => r.product_id === "geisha-village-latte");
  assert.ok(latte);
  db.addProduct({ ...latte, available: 0 });
  const out2 = await call(db, req("GET", "/api/menu"));
  const products2 = out2.json?.products as Record<string, unknown>[];
  assert.equal(products2.length, 9);
  assert.equal(
    products2.find((p) => p.product_id === "geisha-village-latte")?.available,
    0,
  );
});

test("m2: storefront renders brand + menu + per-drink constraints, sold-out greyed", async () => {
  const db = seedDb();
  const rows = await db.listProducts();
  const latte = rows.find((r) => r.product_id === "geisha-village-latte");
  assert.ok(latte);
  db.addProduct({ ...latte, available: 0 });
  // Showcase / is read-only display: brand, drink names, prices, sold-out tag.
  const out = await call(db, req("GET", "/"));
  assert.equal(out.status, 200);
  assert.match(out.text, /第一深情咖啡厅/);
  assert.match(out.text, /浅烘瑰夏气泡冰美式/);
  assert.match(out.text, /¥18\.00/);
  assert.match(out.text, /售罄/);
  assert.ok(!out.text.includes('name="opt-'), "showcase has no option radios (read-only)");
  // Per-drink option constraints live on /order now (the only ordering page).
  const orderPage = await call(db, req("GET", "/order"));
  assert.equal(orderPage.status, 200);
  assert.match(orderPage.text, /浅烘瑰夏气泡冰美式/);
  assert.ok(!orderPage.text.includes("菠萝 × 风筝"), "compact page omits the brand story");
  // Dirty has no ice radio on the order page.
  assert.ok(!orderPage.text.includes('name="opt-geisha-dirty-ice"'), "Dirty must not show an ice option");
  assert.ok(orderPage.text.includes('name="opt-geisha-dirty-temperature"'));
});

test("m2: placing an order prices server-side and returns a lookup token", async () => {
  const db = seedDb();
  const out = await call(db, req("POST", "/api/orders", ORDER_BODY));
  assert.equal(out.status, 201);
  assert.equal(out.json?.pickup_no, "001");
  assert.equal(out.json?.total_amount, 3500);
  assert.equal(out.json?.order_status, "created");
  assert.equal(out.json?.pay_status, "unpaid");
  assert.equal(out.json?.pay_level, 1);
  assert.equal(typeof out.json?.lookup_token, "string");
  assert.match(String(out.json?.lookup_url), /^\/o\/[A-Za-z0-9_-]{22}$/);
  const stored = await db.getOrderByUuid(ORDER_BODY.order_uuid);
  assert.ok(stored);
  assert.equal(stored.items.length, 2);
  const firstItem = stored.items[0];
  assert.ok(firstItem);
  assert.equal(firstItem.name_snapshot, "浅烘瑰夏气泡冰美式");
  assert.equal(firstItem.price_amount_snapshot, 1800);
  // Options snapshot keeps labels for the lookup page.
  const snap = JSON.parse(firstItem.options_snapshot) as Record<string, { label: string }>;
  assert.equal(snap.temperature?.label, "标准冰");
  assert.equal(snap.sweetness?.label, "无糖");
  // Second order gets the next pickup number.
  const out2 = await call(
    db,
    req("POST", "/api/orders", { ...ORDER_BODY, order_uuid: "123e4567-e89b-12d3-a456-426614174001" }),
  );
  assert.equal(out2.json?.pickup_no, "002");
});

test("m2: idempotency — same UUID + same body replays, different body 409s", async () => {
  const db = seedDb();
  const first = await call(db, req("POST", "/api/orders", ORDER_BODY));
  assert.equal(first.status, 201);
  const replay = await call(db, req("POST", "/api/orders", ORDER_BODY));
  assert.equal(replay.status, 200);
  assert.equal(replay.json?.replayed, true);
  assert.equal(replay.json?.lookup_token, null);
  assert.equal(replay.json?.pickup_no, "001");
  const conflict = await call(
    db,
    req("POST", "/api/orders", {
      ...ORDER_BODY,
      lines: [{ product_id: "banana-latte", qty: 1 }],
    }),
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json?.error, "ORDER_CONFLICT");
});

test("m2: pricing rejects unknown / sold-out / stale / invalid carts", async () => {
  const db = seedDb();
  const rows = await db.listProducts();
  const latte = rows.find((r) => r.product_id === "geisha-village-latte");
  assert.ok(latte);
  db.addProduct({ ...latte, available: 0 });

  const cases: { body: Record<string, unknown>; code: string }[] = [
    {
      body: { ...ORDER_BODY, lines: [{ product_id: "no-such-drink", qty: 1 }] },
      code: "PRODUCT_NOT_FOUND",
    },
    {
      body: { ...ORDER_BODY, lines: [{ product_id: "geisha-village-latte", qty: 1 }] },
      code: "PRODUCT_UNAVAILABLE",
    },
    {
      body: {
        ...ORDER_BODY,
        lines: [{ product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "less-sugar"] }],
      },
      code: "OPTION_INVALID",
    },
    {
      body: {
        ...ORDER_BODY,
        lines: [
          {
            product_id: "geisha-dirty",
            qty: 1,
            options: [{ option_id: "standard-ice", price_delta: 500 }],
          },
        ],
      },
      code: "STALE_CART",
    },
    {
      body: {
        ...ORDER_BODY,
        lines: [{ product_id: "geisha-dirty", qty: 1, client_total: 9999 }],
      },
      code: "STALE_CART",
    },
    { body: { ...ORDER_BODY, order_uuid: "not-a-uuid" }, code: "INVALID_REQUEST" },
    { body: { ...ORDER_BODY, source: "smoke-test" }, code: "INVALID_REQUEST" },
    { body: { ...ORDER_BODY, fulfillment_mode: "rocket" }, code: "INVALID_FULFILLMENT_MODE" },
    { body: { ...ORDER_BODY, lines: [{ product_id: "geisha-dirty", qty: 0 }] }, code: "INVALID_REQUEST" },
  ];
  for (const { body, code } of cases) {
    const out = await call(db, req("POST", "/api/orders", body));
    assert.equal(out.status, 400, `expected 400 for ${code}, got ${out.status}: ${out.text}`);
    assert.equal(out.json?.error, code);
  }
});

test("m2: desk delivery stores desk number + free-text time, lookup shows time not contact", async () => {
  const db = seedDb();
  const out = await call(
    db,
    req("POST", "/api/orders", {
      ...ORDER_BODY,
      customer_name: "阿超",
      contact: "13800000000",
      fulfillment_mode: "deliver_to_desk",
      fulfillment_fields: { desk_no: "1608" },
      requested_text: "15:30",
      note: "少放点冰",
    }),
  );
  assert.equal(out.status, 201);
  const token = String(out.json?.lookup_token);
  const stored = await db.getOrderByUuid(ORDER_BODY.order_uuid);
  assert.equal(stored?.requested_text, "15:30");
  assert.equal(JSON.parse(stored?.fulfillment_fields ?? "{}").desk_no, "1608");

  const page = await call(db, req("GET", `/o/${token}`));
  assert.equal(page.status, 200);
  assert.match(page.text, /001/);
  assert.match(page.text, /15:30/);
  assert.match(page.text, /浅烘瑰夏气泡冰美式/);
  // Lookup page is items/status only: no contact details, no customer name.
  assert.ok(!page.text.includes("13800000000"), "contact must not leak to the lookup page");
  assert.ok(!page.text.includes("阿超"), "customer name is not shown on the lookup page");

  const api = await call(db, req("GET", `/o/${token}`, undefined, { accept: "application/json" }));
  assert.equal(api.status, 200);
  assert.equal(api.json?.pickup_no, "001");
  assert.equal((api.json?.items as unknown[]).length, 2);
});

test("m2: lookup rejects unknown and expired tokens", async () => {
  const db = seedDb();
  const out = await call(db, req("POST", "/api/orders", ORDER_BODY));
  const token = String(out.json?.lookup_token);
  const bad = await call(db, req("GET", "/o/AAAAAAAAAAAAAAAAAAAAAA"));
  assert.equal(bad.status, 404);
  const expired = await call(db, req("GET", `/o/${token}`), NOW + 8 * DAY);
  assert.equal(expired.status, 404);
  const stillOk = await call(db, req("GET", `/o/${token}`), NOW + 6 * DAY);
  assert.equal(stillOk.status, 200);
});

test("m2: cancel works with the token from created/preparing/ready, not after", async () => {
  const db = seedDb();
  const out = await call(db, req("POST", "/api/orders", ORDER_BODY));
  const token = String(out.json?.lookup_token);
  const uuid = ORDER_BODY.order_uuid;

  const wrongToken = await call(
    db,
    req("POST", `/api/orders/${uuid}/cancel`, { lookup_token: "AAAAAAAAAAAAAAAAAAAAAA" }),
  );
  assert.equal(wrongToken.status, 403);

  const cancelled = await call(db, req("POST", `/api/orders/${uuid}/cancel`, { lookup_token: token }));
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json?.order_status, "cancelled");

  // Cancelling an already-cancelled order is a no-op success (the state
  // machine treats same-state as OK, so a client retry after a timeout
  // does not error).
  const again = await call(db, req("POST", `/api/orders/${uuid}/cancel`, { lookup_token: token }));
  assert.equal(again.status, 200);
  assert.equal(again.json?.order_status, "cancelled");

  // A ready order can still be cancelled (state machine: ready -> cancelled).
  const out2 = await call(
    db,
    req("POST", "/api/orders", { ...ORDER_BODY, order_uuid: "123e4567-e89b-12d3-a456-426614174002" }),
  );
  const token2 = String(out2.json?.lookup_token);
  db.setOrderStatus("123e4567-e89b-12d3-a456-426614174002", "ready");
  const cancelReady = await call(
    db,
    req("POST", "/api/orders/123e4567-e89b-12d3-a456-426614174002/cancel", { lookup_token: token2 }),
  );
  assert.equal(cancelReady.status, 200);

  // A completed order cannot be cancelled.
  const out3 = await call(
    db,
    req("POST", "/api/orders", { ...ORDER_BODY, order_uuid: "123e4567-e89b-12d3-a456-426614174003" }),
  );
  const token3 = String(out3.json?.lookup_token);
  db.setOrderStatus("123e4567-e89b-12d3-a456-426614174003", "completed");
  const cancelDone = await call(
    db,
    req("POST", "/api/orders/123e4567-e89b-12d3-a456-426614174003/cancel", { lookup_token: token3 }),
  );
  assert.equal(cancelDone.status, 409);

  const missing = await call(
    db,
    req("POST", "/api/orders/123e4567-e89b-12d3-a456-426614174099/cancel", { lookup_token: token }),
  );
  assert.equal(missing.status, 404);
});

test("m2: peak limits block when set, pass when unset", async () => {
  const db = seedDb();
  // Unset limits (the seed brand has none): any number of orders passes.
  await call(db, req("POST", "/api/orders", ORDER_BODY));
  const second = await call(
    db,
    req("POST", "/api/orders", { ...ORDER_BODY, order_uuid: "123e4567-e89b-12d3-a456-426614174001" }),
  );
  assert.equal(second.status, 201);

  // max_open_orders = 2: the third order is refused.
  db.setSetting("limits.max_open_orders", "2");
  const third = await call(
    db,
    req("POST", "/api/orders", { ...ORDER_BODY, order_uuid: "123e4567-e89b-12d3-a456-426614174002" }),
  );
  assert.equal(third.status, 429);
  assert.equal(third.json?.error, "SHOP_BUSY");
  assert.match(String(third.json?.message), /太忙/);

  // max_orders_per_min = 1: a fresh shop refuses the second order in a minute.
  const db2 = seedDb();
  db2.setSetting("limits.max_orders_per_min", "1");
  await call(db2, req("POST", "/api/orders", ORDER_BODY));
  const quick = await call(
    db2,
    req("POST", "/api/orders", { ...ORDER_BODY, order_uuid: "123e4567-e89b-12d3-a456-426614174001" }),
  );
  assert.equal(quick.status, 429);
  const later = await call(
    db2,
    req("POST", "/api/orders", { ...ORDER_BODY, order_uuid: "123e4567-e89b-12d3-a456-426614174001" }),
    NOW + 61_000,
  );
  assert.equal(later.status, 201);
});

test("m2: empty settings fall back to neutral defaults (unbranded shop)", async () => {
  const db = new MemoryShopDb();
  const page = await call(db, req("GET", "/"));
  assert.equal(page.status, 200);
  assert.match(page.text, /我的咖啡店/);
  assert.match(page.text, /菜单正在准备中/);
  // Default fulfilment is pickup only: desk delivery is refused.
  const out = await call(db, req("POST", "/api/orders", { ...ORDER_BODY, fulfillment_mode: "deliver_to_desk" }));
  assert.equal(out.status, 400);
  assert.equal(out.json?.error, "INVALID_FULFILLMENT_MODE");
});

test("m2: unknown routes are 404", async () => {
  const db = seedDb();
  const out = await call(db, req("GET", "/nope"));
  assert.equal(out.status, 404);
  const api = await call(db, req("GET", "/api/nope", undefined, { accept: "application/json" }));
  assert.equal(api.status, 404);
  assert.equal(api.json?.error, "NOT_FOUND");
});
