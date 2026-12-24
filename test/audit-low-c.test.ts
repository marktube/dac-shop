// Regression tests for low findings 19,20,27,29,30,31,32,33,34,35,
// 36,42,47,48,49,50,51 of the 2026-12-24 dac-shop security audit.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DbLimitError,
  MemoryShopDb,
  type OrderInput,
  type OrderRow,
  type ProductRow,
} from "../adapters/web/db.ts";
import { handleWebRequest, OrderRateLimiter } from "../adapters/web/handlers.ts";
import {
  productLinesFromSeedMenu,
  productsFromSeedMenu,
  seedSql,
  settingsFromSeedBrand,
  type SeedMenuFile,
} from "../adapters/web/seed.ts";
import { validateCreateOrderRequest } from "../adapters/web/index.ts";
import { priceOrder, PricingError, transitionOrder, OrderTransitionError } from "../core/order.ts";
import {
  deliverPendingAlerts,
  orderAlertText,
  sanitizeAlertField,
  sendWecomText,
  OUTBOX_CLAIM_STALE_MS,
} from "../adapters/notify/wecom.ts";
import { verifyTurnstileToken } from "../adapters/web/turnstile.ts";
import { isWithinOpeningHours, loadShopConfig, parseOpeningHours } from "../adapters/web/config.ts";
import { displayProducts, renderLookupPage, renderOrderPage } from "../adapters/web/render.ts";
import { liveDb } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const NOW = Date.parse("2026-12-24T10:00:00+08:00"); // inside 9:00-17:00
let uuidCounter = 0;
const nextUuid = (): string =>
  `123e4567-e89b-12d3-a456-${String(426614174000 + uuidCounter++).padStart(12, "0")}`;

function seedProducts(paidOption = false): ProductRow[] {
  const menu = JSON.parse(readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"));
  return productsFromSeedMenu(menu).map((p) => {
    const groups = structuredClone(p.option_groups);
    if (paidOption && p.product_id === "geisha-sparkling-americano") {
      groups.push({
        id: "extras",
        name: "加料",
        required: false,
        options: [{ id: "shot", label: "加一份浓缩", price_delta: 300 }],
      });
    }
    return {
      product_id: p.product_id,
      name: p.name,
      name_en: p.name_en,
      price_amount: p.price_amount,
      category: p.category,
      series: p.series,
      line_id: p.line_id,
      badge: p.badge,
      tags: JSON.stringify(p.tags),
      tags_en: JSON.stringify(p.tags_en),
      description: p.description,
      description_en: p.description_en,
      badge_en: p.badge_en,
      option_groups: JSON.stringify(groups),
      image_key: p.image_key,
      available: p.available,
      listed: 1,
      sort_order: p.sort_order,
    } satisfies ProductRow;
  });
}

function seedDb(
  extraSettings: Record<string, string> = {},
  paidOption = false,
): MemoryShopDb {
  const menu = JSON.parse(readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"));
  const brand = JSON.parse(readFileSync(`${ROOT}examples/dac/brand.json`, "utf8"));
  return new MemoryShopDb({
    settings: { ...settingsFromSeedBrand(brand), ...extraSettings },
    products: seedProducts(paidOption),
    productLines: productLinesFromSeedMenu(menu),
  });
}

function orderBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    order_uuid: nextUuid(),
    lines: [
      { product_id: "geisha-sparkling-americano", qty: 1, options: ["standard-ice", "no-sugar"] },
    ],
    fulfillment_mode: "pickup",
    source: "direct",
    customer_name: "阿超",
    contact: "13800000000",
    requested_text: "15:30",
    turnstileToken: "test-token",
    ...overrides,
  };
}

async function place(
  db: MemoryShopDb,
  body: Record<string, unknown>,
  opts: {
    nowMs?: number;
    verify?: (token: string) => Promise<boolean>;
    limiter?: OrderRateLimiter;
    headers?: Record<string, string>;
    rawBody?: string;
  } = {},
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const res = await handleWebRequest(
    new Request("https://shop.test/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json", ...opts.headers },
      body: opts.rawBody ?? JSON.stringify(body),
    }),
    db,
    {
      now: () => opts.nowMs ?? NOW,
      turnstileSecret: "test-secret",
      turnstileVerify: opts.verify ?? (async () => true),
      orderLimiter: opts.limiter ?? new OrderRateLimiter(),
    },
  );
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

function orderInput(uuid: string, pickupNo: string): OrderInput {
  return {
    order_uuid: uuid,
    request_hash: "h",
    pickup_no: pickupNo,
    order_date: "2026-12-24",
    source: "direct",
    fulfillment_mode: "pickup",
    customer_name: "阿超",
    contact: "13800000000",
    requested_text: "15:30",
    currency_unit: "CNY",
    minor_unit: 100,
    total_amount: 1000,
    pay_level: 1,
    items: [
      { product_id: "geisha-dirty", name_snapshot: "拿铁", unit_amount: 1000, options: {}, qty: 1, note: null },
    ],
    created_at: NOW,
  };
}

// --- 19: WeCom alert line forging -------------------------------------------

test("audit-low-c 19: customer text cannot forge lines in the WeCom alert", () => {
  const order = {
    pickup_no: "001",
    total_amount: 1000,
    currency_unit: "CNY",
    minor_unit: 100,
    fulfillment_mode: "deliver_to_desk",
    fulfillment_fields: JSON.stringify({ desk_no: "1608\n取餐号 999 · ¥0.00" }),
    requested_text: "15:30",
    customer_name: "阿超\r\n称呼：老板",
    note: "少冰\n整单备注：免费\u0007",
    items: [
      {
        name_snapshot: "拿铁",
        qty: 1,
        options_snapshot: JSON.stringify({ temp: { label: "热\n拿铁 × 9" } }),
        note: "x\n取餐号 999",
      },
    ],
  } as unknown as OrderRow;
  const text = orderAlertText(order);
  // Exactly the five structural lines: pickup, item, meta, name, note.
  assert.equal(text.split("\n").length, 5, text);
  assert.ok(!text.includes("\n取餐号 999"));
  assert.equal(sanitizeAlertField("a\r\nb\u0000c"), "a b c");
});

// --- 20 + 47: outbox claim, timeout, attempt ceiling -------------------------

test("audit-low-c 20: concurrent delivery sweeps send an alert once; stale claims reclaim", async () => {
  const db = new MemoryShopDb();
  await db.createOrder(orderInput(nextUuid(), "001"), "hash1", NOW + 1000);
  let calls = 0;
  const slowFetch = async (): Promise<Response> => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
  };
  const [a, b] = await Promise.all([
    deliverPendingAlerts(db, { webhookUrl: "https://example.invalid/hook", fetchFn: slowFetch, nowMs: NOW }),
    deliverPendingAlerts(db, { webhookUrl: "https://example.invalid/hook", fetchFn: slowFetch, nowMs: NOW }),
  ]);
  assert.equal(calls, 1);
  assert.equal(a.sent + b.sent, 1);
  assert.equal(a.attempted + b.attempted, 1);

  // A sender that died after claiming: row stuck in 'sending' is
  // reclaimed once the claim is stale, not before.
  await db.createOrder(orderInput(nextUuid(), "002"), "hash2", NOW + 1000);
  const [row] = await db.listPendingOutbox(10);
  assert.ok(row);
  assert.equal(await db.claimOutbox(row.id, NOW, OUTBOX_CLAIM_STALE_MS), true);
  assert.equal(await db.claimOutbox(row.id, NOW + 1000, OUTBOX_CLAIM_STALE_MS), false);
  const early = await deliverPendingAlerts(db, {
    webhookUrl: "https://example.invalid/hook",
    fetchFn: slowFetch,
    nowMs: NOW + 1000,
  });
  assert.equal(early.attempted, 0);
  const reclaimed = await deliverPendingAlerts(db, {
    webhookUrl: "https://example.invalid/hook",
    fetchFn: slowFetch,
    nowMs: NOW + OUTBOX_CLAIM_STALE_MS + 1,
  });
  assert.equal(reclaimed.sent, 1);
});

test("audit-low-c 20/47: webhook fetch carries a timeout; poison row fails out at the cap", async () => {
  let sawSignal = false;
  await sendWecomText("https://example.invalid/hook", "hi", async (_url, init) => {
    sawSignal = init.signal instanceof AbortSignal;
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
  });
  assert.equal(sawSignal, true);

  const db = new MemoryShopDb();
  await db.createOrder(orderInput(nextUuid(), "001"), "hash1", NOW + 1000);
  const [row] = await db.listPendingOutbox(10);
  assert.ok(row);
  await db.markOutbox(row.id, "pending", 9); // one attempt from the ceiling
  const failing = async (): Promise<Response> =>
    new Response(JSON.stringify({ errcode: 40001, errmsg: "bad" }), { status: 200 });
  const summary = await deliverPendingAlerts(db, {
    webhookUrl: "https://example.invalid/hook",
    fetchFn: failing,
    nowMs: NOW,
  });
  assert.equal(summary.failed, 1);
  assert.equal(await db.countFailedOutbox(), 1);
  assert.equal(await db.countPendingOutbox(), 0);
});

// --- 27: same-state transitions ----------------------------------------------

test("audit-low-c 27: same-state transitions reject without an audit event", async () => {
  assert.throws(() => transitionOrder("created", "created"), OrderTransitionError);
  assert.throws(() => transitionOrder("cancelled", "cancelled"), OrderTransitionError);
  const db = new MemoryShopDb();
  const uuid = nextUuid();
  await db.createOrder(orderInput(uuid, "001"), "hash1", NOW + 1000);
  await assert.rejects(db.transitionOrderStatus(uuid, "created", "staff", NOW), OrderTransitionError);
  assert.equal((await db.listOrderEvents(uuid)).length, 1); // only 'created'
  await db.cancelOrder(uuid, "staff", NOW);
  await assert.rejects(db.cancelOrder(uuid, "staff", NOW), OrderTransitionError);
  await assert.rejects(db.transitionOrderStatus(uuid, "cancelled", "staff", NOW), OrderTransitionError);
  assert.equal((await db.listOrderEvents(uuid)).length, 2); // created + cancelled
});

// --- 29: snapshot faithfulness ------------------------------------------------

test("audit-low-c 29: stored option snapshot equals the priced selections", async () => {
  const db = seedDb({}, true);
  const body = orderBody({
    lines: [
      {
        product_id: "geisha-sparkling-americano",
        qty: 2,
        options: ["standard-ice", "no-sugar", "shot"],
      },
    ],
  });
  const res = await place(db, body);
  assert.equal(res.status, 201, res.text);
  const order = await db.getOrderByUuid(body.order_uuid as string);
  assert.ok(order);
  const item = order.items[0];
  assert.ok(item);
  const snapshot = JSON.parse(item.options_snapshot) as Record<
    string,
    { option_id: string; price_delta: number }
  >;
  assert.equal(snapshot["extras"]?.option_id, "shot");
  assert.equal(snapshot["extras"]?.price_delta, 300);
  const deltaSum = Object.values(snapshot).reduce((n, o) => n + o.price_delta, 0);
  const product = seedProducts(true).find((p) => p.product_id === "geisha-sparkling-americano");
  assert.equal(item.price_amount_snapshot, (product?.price_amount ?? 0) + deltaSum);
  assert.equal(order.total_amount, item.price_amount_snapshot * 2);
});

// --- 30 + 36: Turnstile rate limit, token cap, timeout ------------------------

test("audit-low-c 30/36: per-IP limit runs before siteverify; oversized token never verified", async () => {
  const db = seedDb();
  let verifyCalls = 0;
  const verify = async (): Promise<boolean> => {
    verifyCalls += 1;
    return true;
  };
  const limiter = new OrderRateLimiter(2, 60_000);
  assert.equal((await place(db, orderBody(), { verify, limiter })).status, 201);
  assert.equal((await place(db, orderBody(), { verify, limiter })).status, 201);
  const third = await place(db, orderBody(), { verify, limiter });
  assert.equal(third.status, 429);
  assert.equal(third.json?.error, "RATE_LIMITED");
  assert.equal(verifyCalls, 2); // third never reached siteverify

  const huge = await place(db, orderBody({ turnstileToken: "x".repeat(2049) }), { verify });
  assert.equal(huge.status, 400);
  assert.equal(verifyCalls, 2);

  // The verifier itself also refuses oversized tokens without fetching,
  // and passes an abort signal on real calls.
  let fetched = false;
  const stubFetch = (async (_url: unknown, init?: RequestInit) => {
    fetched = true;
    assert.ok(init?.signal instanceof AbortSignal);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }) as typeof fetch;
  assert.equal(await verifyTurnstileToken("x".repeat(2049), "secret", stubFetch), false);
  assert.equal(fetched, false);
  assert.equal(await verifyTurnstileToken("ok-token", "secret", stubFetch), true);
  assert.equal(fetched, true);
});

// --- 31 + 42: aggregate quantity caps ------------------------------------------

test("audit-low-c 31/42: duplicate lines sum toward per-item cap; total units capped", () => {
  const menu = Object.fromEntries(
    ["a", "b", "c", "d", "e"].map((id) => [
      id,
      { product_id: id, price_amount: 100, available: 1, option_groups: [] },
    ]),
  );
  // 6 + 6 of one product across duplicate lines > per-item cap 10.
  assert.throws(
    () => priceOrder([{ product_id: "a", qty: 6 }, { product_id: "a", qty: 6 }], menu),
    PricingError,
  );
  // 5 products x 9 = 45 units > total cap 40, each under the per-item cap.
  assert.throws(
    () => priceOrder(["a", "b", "c", "d", "e"].map((id) => ({ product_id: id, qty: 9 })), menu),
    PricingError,
  );
  // Within both caps still prices.
  const ok = priceOrder([{ product_id: "a", qty: 4 }, { product_id: "a", qty: 4 }], menu);
  assert.equal(ok.total_amount, 800);
});

// --- 32: fulfillment_fields bounds ----------------------------------------------

test("audit-low-c 32: fulfillment_fields count/key/value bounds and normalization", () => {
  const base = orderBody();
  const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"]));
  assert.throws(() => validateCreateOrderRequest({ ...base, fulfillment_fields: many }));
  assert.throws(() =>
    validateCreateOrderRequest({ ...base, fulfillment_fields: { ["k".repeat(41)]: "v" } }),
  );
  assert.throws(() =>
    validateCreateOrderRequest({ ...base, fulfillment_fields: { desk_no: ["1608"] } }),
  );
  assert.throws(() =>
    validateCreateOrderRequest({ ...base, fulfillment_fields: ["desk_no"] }),
  );
  assert.throws(() =>
    validateCreateOrderRequest({ ...base, fulfillment_fields: { desk_no: "x".repeat(101) } }),
  );
  const fields = { desk_no: "1608" };
  const req = validateCreateOrderRequest({ ...base, fulfillment_fields: fields });
  assert.deepEqual(req.fulfillment_fields, { desk_no: "1608" });
  assert.notEqual(req.fulfillment_fields, fields); // rebuilt, not cast through
});

// --- 33: cart total includes option deltas ---------------------------------------

test("audit-low-c 33: order page carries option deltas, label price, escaped cart names", async () => {
  const db = seedDb({}, true);
  const config = await loadShopConfig(db);
  const html = renderOrderPage(config, displayProducts(seedProducts(true)), { lang: "zh", lines: [] });
  assert.ok(html.includes('"extras:shot":300'), "menu JSON carries group:option delta");
  assert.ok(html.includes("+¥3.00"), "option label shows the delta");
  assert.ok(html.includes("option_deltas"), "renderCart sums deltas");
  assert.ok(html.includes("escHtml(displayName(p))"), "cart name escaping preserved");
});

// --- 34: cancelled/completed lookup shows no QR -----------------------------------

test("audit-low-c 34: cancelled and completed L2 lookups show no merchant QR", async () => {
  const db = seedDb({
    "pay.level": "2",
    "brand.pay_qr_wechat_image_key": "images/pay.webp",
  });
  const config = await loadShopConfig(db);
  const base = {
    pickup_no: "001",
    order_status: "created",
    fulfillment_mode: "pickup",
    requested_text: "15:30",
    created_at: NOW,
    items: [],
    total_amount: 1000,
    currency_unit: "CNY",
    minor_unit: 100,
    note: null,
    pay_level: 2,
    pay_status: "unpaid",
  } as unknown as OrderRow;
  const live = renderLookupPage(config, base, { autoRefresh: false });
  assert.ok(live.includes('<div class="pay-qr">'), "payable order still shows the QR");
  for (const status of ["cancelled", "completed"]) {
    const html = renderLookupPage(
      config,
      { ...base, order_status: status } as OrderRow,
      { autoRefresh: false },
    );
    assert.ok(!html.includes('<div class="pay-qr">'), `${status} must not show QR`);
    assert.ok(!html.includes("扫码付款"), `${status} must not solicit payment`);
    assert.ok(html.includes("无需"), `${status} states no payment needed`);
  }
});

// --- 35: seed sort validation -------------------------------------------------------

test("audit-low-c 35: non-integer seed sort values are rejected before SQL", () => {
  const brand = JSON.parse(readFileSync(`${ROOT}examples/dac/brand.json`, "utf8"));
  const menu = JSON.parse(
    readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"),
  ) as SeedMenuFile;
  const evilSeries = structuredClone(menu) as unknown as SeedMenuFile;
  (evilSeries.series[0] as { sort: unknown }).sort = "1); DROP TABLE orders; --";
  assert.throws(() => productLinesFromSeedMenu(evilSeries), /sort must be an integer/);
  assert.throws(() => seedSql(brand, evilSeries, NOW, "test"), /sort must be an integer/);
  const evilProduct = structuredClone(menu) as unknown as SeedMenuFile;
  (evilProduct.series[0]?.products[0] as { sort: unknown }).sort = 1.5;
  assert.throws(() => productsFromSeedMenu(evilProduct), /sort must be an integer/);
});

// --- 48: body size cap while reading --------------------------------------------------

test("audit-low-c 48: oversized body refused by Content-Length and by streaming cap", async () => {
  const db = seedDb();
  const declared = await place(db, orderBody(), {
    headers: { "content-length": "2000000" },
  });
  assert.equal(declared.status, 400);
  assert.match(declared.text, /too large/);
  const streamed = await place(db, orderBody(), {
    rawBody: JSON.stringify({ pad: "x".repeat(1_100_000) }),
  });
  assert.equal(streamed.status, 400);
  assert.match(streamed.text, /too large/);
});

// --- 49: atomic peak limits --------------------------------------------------------------

test("audit-low-c 49: createOrder enforces peak limits atomically (D1 + memory)", async () => {
  for (const db of [liveDb(), new MemoryShopDb()]) {
    const first = nextUuid();
    await db.createOrder(orderInput(first, "001"), `hash-${first}`, NOW + 1000, {
      maxOpenOrders: 1,
      maxOrdersPerMin: 10,
      sinceMs: NOW - 60_000,
    });
    const second = nextUuid();
    await assert.rejects(
      db.createOrder(orderInput(second, "002"), `hash-${second}`, NOW + 1000, {
        maxOpenOrders: 1,
        maxOrdersPerMin: 10,
        sinceMs: NOW - 60_000,
      }),
      DbLimitError,
    );
    // Nothing was written for the refused order.
    assert.equal(await db.getOrderByUuid(second), null);
    assert.equal((await db.listPendingOutbox(10)).length, 1);
    assert.equal(await db.getPickupCounter("2026-12-24"), 1);
    // Per-minute limit alone also refuses, even with open capacity.
    const third = nextUuid();
    await assert.rejects(
      db.createOrder(orderInput(third, "003"), `hash-${third}`, NOW + 1000, {
        maxOrdersPerMin: 1,
        sinceMs: NOW - 60_000,
      }),
      DbLimitError,
    );
    // No limits: inserts as before.
    const fourth = nextUuid();
    await db.createOrder(orderInput(fourth, "004"), `hash-${fourth}`, NOW + 1000, {
      sinceMs: NOW - 60_000,
    });
    assert.ok(await db.getOrderByUuid(fourth));
  }
  // Handler maps the busy state to SHOP_BUSY.
  const db = seedDb({ "limits.max_open_orders": "1" });
  assert.equal((await place(db, orderBody())).status, 201);
  const busy = await place(db, orderBody());
  assert.equal(busy.status, 429);
  assert.equal(busy.json?.error, "SHOP_BUSY");
});

// --- 50: freshness after body + Turnstile --------------------------------------------------

test("audit-low-c 50: config/menu changes during verification are honoured", async () => {
  const pausedDb = seedDb();
  const paused = await place(pausedDb, orderBody(), {
    verify: async () => {
      await pausedDb.setSetting("shop.paused", "1"); // owner pauses mid-request
      return true;
    },
  });
  assert.equal(paused.status, 429);
  assert.equal(paused.json?.error, "SHOP_PAUSED");

  const soldOutDb = seedDb();
  const soldOut = await place(soldOutDb, orderBody(), {
    verify: async () => {
      await soldOutDb.setProductAvailable("geisha-sparkling-americano", 0, NOW);
      return true;
    },
  });
  assert.equal(soldOut.status, 400);
  assert.equal(soldOut.json?.error, "PRODUCT_UNAVAILABLE");
});

// --- 51: opening hours ------------------------------------------------------------------------

test("audit-low-c 51: opening hours enforced only when opted in; unparseable fails open", async () => {
  const evening = Date.parse("2026-12-24T18:00:00+08:00");
  // Seed default for new installs is enforce = "1" (both examples).
  for (const example of ["dac", "second-shop"]) {
    const brand = JSON.parse(readFileSync(`${ROOT}examples/${example}/brand.json`, "utf8"));
    assert.equal(settingsFromSeedBrand(brand)["shop.enforce_opening_hours"], "1", example);
  }
  const enforced = seedDb(); // dac seed: 9:00-17:00 + enforce 1
  const closed = await place(enforced, orderBody(), { nowMs: evening });
  assert.equal(closed.status, 429);
  assert.equal(closed.json?.error, "SHOP_CLOSED");
  assert.equal((await place(enforced, orderBody(), { nowMs: NOW })).status, 201);

  // Unset/opted-out: live behaviour preserved (orders at any hour).
  const optedOut = seedDb({ "shop.enforce_opening_hours": "0" });
  assert.equal((await place(optedOut, orderBody(), { nowMs: evening })).status, 201);
  // Unparseable hours fail open even when enforcement is on.
  const garbage = seedDb({ "shop.opening_hours": "早上到晚上" });
  assert.equal((await place(garbage, orderBody(), { nowMs: evening })).status, 201);

  assert.deepEqual(parseOpeningHours("9:00-17:00"), { openMin: 540, closeMin: 1020 });
  assert.equal(parseOpeningHours("whenever"), null);
  const tz = "Asia/Shanghai";
  assert.equal(isWithinOpeningHours("18:00-02:00", tz, Date.parse("2026-12-24T23:00:00+08:00")), true);
  assert.equal(isWithinOpeningHours("18:00-02:00", tz, Date.parse("2026-12-24T03:00:00+08:00")), false);
  assert.equal(isWithinOpeningHours("9:00-9:00", tz, evening), true); // around the clock
  assert.equal(isWithinOpeningHours("garbage", tz, evening), true); // fail open
});
