// L2 merchant payment code (DESIGN.md §8): pay.level setting, QR
// display on the order page, pay-confirm audit, refund, and the daily
// reconciliation on /admin/status.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { deriveCsrfToken, hashPassphrase, RateLimiter } from "../adapters/web/auth.ts";
import { DEFAULT_CONFIG, loadShopConfig } from "../adapters/web/config.ts";
import { renderLookupPage } from "../adapters/web/render.ts";
import { renderAdminOrderDetail, renderAdminStatus } from "../adapters/web/admin-render.ts";
import { productLinesFromSeedMenu, productsFromSeedMenu, settingsFromSeedBrand } from "../adapters/web/seed.ts";
import { liveDb } from "./helpers.ts";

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
const UUID2 = "123e4567-e89b-12d3-a456-426614174001";
const WECHAT_PAY_KEY = "images/test-wechat-pay.jpg";
const ALIPAY_PAY_KEY = "images/test-alipay-pay.jpg";

interface CallResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
  headers: Headers;
}

function seedDb(extraSettings: Record<string, string> = {}): MemoryShopDb {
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
  return new MemoryShopDb({
    settings: { ...settingsFromSeedBrand(brand), ...extraSettings },
    products,
    productLines: productLinesFromSeedMenu(menu),
  });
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
      turnstileToken: "test-token",
    }),
  );
}

test("l2: pay.level=2 makes new orders pay_level=2; default stays 1", async () => {
  const l2 = seedDb({ "pay.level": "2" });
  const created2 = await placeOrder(l2, UUID1);
  assert.equal(created2.status, 201, created2.text);
  assert.equal(created2.json?.pay_level, 2, "L2 order carries pay_level 2");

  const l1 = seedDb();
  const created1 = await placeOrder(l1, UUID1);
  assert.equal(created1.status, 201, created1.text);
  assert.equal(created1.json?.pay_level, 1, "default order stays pay_level 1");

  const bad = seedDb({ "pay.level": "3" });
  const config = await loadShopConfig(bad);
  assert.equal(config.payLevel, 1, "an invalid pay.level falls back to L1");
});

test("l2: order page shows both merchant codes + amount + pickup number", async () => {
  const db = seedDb({ "pay.level": "2" });
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const order = await db.getOrderByUuid(UUID1);
  assert.ok(order, "order should exist");
  const config = {
    ...DEFAULT_CONFIG,
    payLevel: 2,
    payQrWechatImageKey: WECHAT_PAY_KEY,
    payQrAlipayImageKey: ALIPAY_PAY_KEY,
  };
  const html = renderLookupPage(config, order, { autoRefresh: false });
  assert.ok(html.includes(`/assets/${WECHAT_PAY_KEY}`), "WeChat merchant code shown");
  assert.ok(html.includes(`/assets/${ALIPAY_PAY_KEY}`), "Alipay merchant code shown");
  assert.ok(html.includes("微信扫码付款"), "WeChat code labelled");
  assert.ok(html.includes("支付宝扫码付款"), "Alipay code labelled");
  assert.ok(html.includes("¥17.00"), "amount shown");
  assert.ok(html.includes(order.pickup_no), "pickup number shown");
  assert.ok(html.includes("付款后请等待店家确认"), "customer is told to wait for confirmation");
  assert.ok(!html.includes("到店付"), "no L1 pay line on an L2 order");
});

test("l2: order page with one code set shows only that code; none set shows the in-store note", async () => {
  const db = seedDb({ "pay.level": "2" });
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const order = await db.getOrderByUuid(UUID1);
  assert.ok(order, "order should exist");

  const one = renderLookupPage(
    { ...DEFAULT_CONFIG, payLevel: 2, payQrWechatImageKey: WECHAT_PAY_KEY, payQrAlipayImageKey: "" },
    order,
    { autoRefresh: false },
  );
  assert.ok(one.includes(`/assets/${WECHAT_PAY_KEY}`), "the set code is shown");
  assert.ok(!one.includes("支付宝扫码付款"), "the unset code is not shown");
  assert.ok(!one.includes("/assets/images/test-alipay"), "no broken image for the unset code");

  const none = renderLookupPage(
    { ...DEFAULT_CONFIG, payLevel: 2, payQrWechatImageKey: "", payQrAlipayImageKey: "" },
    order,
    { autoRefresh: false },
  );
  assert.ok(none.includes("请到店扫码付款"), "no-code fallback note");
  assert.ok(none.includes(order.pickup_no), "pickup number still shown");
  assert.ok(!none.includes("/assets/images/test-"), "no QR image at all when none is set");
});

test("l2: L1 order page keeps the old 到店付 line; confirmed/refunded L2 orders state it", async () => {
  const db = seedDb();
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const order = await db.getOrderByUuid(UUID1);
  assert.ok(order, "order should exist");
  const l1 = renderLookupPage({ ...DEFAULT_CONFIG, payLevel: 1 }, order, { autoRefresh: false });
  assert.ok(l1.includes("到店付（取餐时柜台结算）"), "L1 keeps the in-store line");
  assert.ok(!l1.includes("扫码付款"), "no QR language on L1");

  const db2 = seedDb({ "pay.level": "2" });
  await placeOrder(db2, UUID1);
  await db2.confirmPayment(UUID1, "owner", NOW);
  const confirmed = await db2.getOrderByUuid(UUID1);
  assert.ok(confirmed, "confirmed order should exist");
  const confirmedHtml = renderLookupPage(
    { ...DEFAULT_CONFIG, payLevel: 2, payQrWechatImageKey: WECHAT_PAY_KEY },
    confirmed,
    { autoRefresh: false },
  );
  assert.ok(confirmedHtml.includes("支付已确认"), "confirmed L2 order says so");
  assert.ok(!confirmedHtml.includes(`/assets/${WECHAT_PAY_KEY}`), "no QR once paid");

  await db2.refundPayment(UUID1, "owner", NOW);
  const refunded = await db2.getOrderByUuid(UUID1);
  assert.ok(refunded, "refunded order should exist");
  const refundedHtml = renderLookupPage(
    { ...DEFAULT_CONFIG, payLevel: 2, payQrWechatImageKey: WECHAT_PAY_KEY },
    refunded,
    { autoRefresh: false },
  );
  assert.ok(refundedHtml.includes("已退款"), "refunded L2 order says so");
});

test("l2: pay confirm records the actor in order_events (audit)", async () => {
  const db = seedDb({ "pay.level": "2" });
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const paid = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, headers));
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json?.pay_status, "confirmed");
  const events = await db.listOrderEvents(UUID1);
  const ev = events.find((e) => e.event === "pay_confirmed");
  assert.ok(ev, "pay_confirmed event recorded");
  assert.equal(ev.actor, "owner", "who confirmed is audited");
});

test("l2: refund confirmed -> refunded ok; unpaid -> refunded rejected; twice rejected", async () => {
  const db = seedDb({ "pay.level": "2" });
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };

  const unpaidRefund = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/refund`, {}, headers));
  assert.equal(unpaidRefund.status, 409, "unpaid order cannot be refunded");
  assert.match(unpaidRefund.text, /只有已确认支付的订单可以退款/);

  const paid = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, headers));
  assert.equal(paid.status, 200, paid.text);
  const refunded = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/refund`, {}, headers));
  assert.equal(refunded.status, 200, refunded.text);
  assert.equal(refunded.json?.pay_status, "refunded");
  const events = await db.listOrderEvents(UUID1);
  const ev = events.find((e) => e.event === "pay_refunded");
  assert.ok(ev, "pay_refunded event recorded");
  assert.equal(ev.actor, "owner", "who refunded is audited");

  const again = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/refund`, {}, headers));
  assert.equal(again.status, 409, "already-refunded cannot be refunded again");

  const missing = await callAdmin(
    db,
    req("POST", "/api/admin/orders/123e4567-e89b-12d3-a456-426614174099/refund", {}, headers),
  );
  assert.equal(missing.status, 404, "refund on a missing order 404s");
});

test("l2: admin order detail shows the L2 label, the merchant-App hint, and the refund button", async () => {
  const db = seedDb({ "pay.level": "2" });
  await placeOrder(db, UUID1);
  const order = await db.getOrderByUuid(UUID1);
  assert.ok(order, "order should exist");
  const ctx = {
    config: { ...DEFAULT_CONFIG, payLevel: 2, paused: false },
    role: "owner" as const,
    csrfToken: "test-csrf",
    version: "test",
    webhookConfigured: false,
  };
  const unpaidHtml = renderAdminOrderDetail(ctx, order, [], ["preparing", "cancelled"]);
  assert.ok(unpaidHtml.includes("商户收款码（L2）"), "detail names the L2 level");
  assert.ok(unpaidHtml.includes("商户 App 到账记录"), "confirm hint names the merchant App check");
  assert.ok(unpaidHtml.includes("不认截图"), "confirm hint says screenshots do not count");
  assert.ok(!unpaidHtml.includes("data-refund>确认退款"), "no refund button while unpaid");

  await db.confirmPayment(UUID1, "owner", NOW);
  const confirmed = await db.getOrderByUuid(UUID1);
  assert.ok(confirmed, "confirmed order should exist");
  const events = await db.listOrderEvents(UUID1);
  const paidHtml = renderAdminOrderDetail(ctx, confirmed, events, ["preparing", "cancelled"]);
  assert.ok(paidHtml.includes("data-refund>确认退款"), "refund button appears once confirmed");
  assert.ok(paidHtml.includes("确认退款"), "refund button labelled");
  assert.ok(paidHtml.includes("确认支付"), "timeline shows the pay_confirmed event");
});

test("l2: reconciliation lists only confirmed payments with the day total", async () => {
  const db = seedDb({ "pay.level": "2" });
  await placeOrder(db, UUID1);
  await placeOrder(db, UUID2);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  // Confirm both, then refund the second — it must drop out of the list.
  await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, headers));
  await callAdmin(db, req("POST", `/api/admin/orders/${UUID2}/pay`, {}, headers));
  await callAdmin(db, req("POST", `/api/admin/orders/${UUID2}/refund`, {}, headers));
  const payments = await db.listConfirmedPayments("2026-12-02");
  assert.equal(payments.length, 1, "only the still-confirmed payment is listed");
  assert.equal(payments[0]?.pickup_no, "001", "pickup number listed");
  assert.equal(payments[0]?.total_amount, 1700, "amount listed");
  assert.equal(payments[0]?.confirmed_by, "owner", "confirmer listed");
  assert.equal(payments[0]?.pay_level, 2, "level listed");
  const empty = await db.listConfirmedPayments("2026-12-03");
  assert.deepEqual(empty, [], "another day is empty");
});

test("l2: /admin/status shows the reconciliation section and total", async () => {
  const db = seedDb({ "pay.level": "2" });
  await placeOrder(db, UUID1);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, headers));
  const page = await callAdmin(db, req("GET", "/admin/status", undefined, headers));
  assert.equal(page.status, 200, page.text);
  assert.ok(page.text.includes("今日收款对账"), "reconciliation section present");
  assert.ok(page.text.includes("001"), "pickup number in the table");
  assert.ok(page.text.includes("¥17.00"), "amount and day total in the table");
  assert.ok(page.text.includes("owner"), "confirmer in the table");
  assert.ok(page.text.includes("商户收款码"), "payment method in the table");
});

test("l2: pay.level setting validates (only 1 or 2) and the settings form offers it", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const bad = await callAdmin(db, req("POST", "/api/admin/settings", { pay_level: "3" }, headers));
  assert.equal(bad.status, 400, "pay_level 3 is rejected");
  const ok = await callAdmin(db, req("POST", "/api/admin/settings", { pay_level: "2" }, headers));
  assert.equal(ok.status, 200, ok.text);
  assert.equal(await db.getSetting("pay.level"), "2", "pay.level stored");
  const config = await loadShopConfig(db);
  assert.equal(config.payLevel, 2, "config picks up the new level");
  const page = await callAdmin(db, req("GET", "/admin/settings", undefined, headers));
  assert.equal(page.status, 200, page.text);
  assert.ok(page.text.includes('id="pay_level"'), "settings form has the pay level select");
  assert.ok(page.text.includes('value="2" selected'), "L2 is the selected option");
  assert.ok(page.text.includes("brand.pay_qr_wechat_image_key"), "WeChat pay code field present");
  assert.ok(page.text.includes("brand.pay_qr_alipay_image_key"), "Alipay pay code field present");
});

test("l2: D1 refundPayment + listConfirmedPayments against real SQL", async () => {
  const db = liveDb();
  await db.setSetting("pay.level", "2");
  // Place two orders through the web handler (D1ShopDb behind it).
  const web = async (request: Request): Promise<CallResult> => {
    const res = await handleWebRequest(request, db, {
      now: () => NOW,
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
  };
  const orderBody = (uuid: string) => ({
    order_uuid: uuid,
    lines: [{ product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "no-sugar"] }],
    fulfillment_mode: "pickup",
    source: "direct",
    customer_name: "阿超",
    contact: "13800000000",
    requested_text: "15:30",
    turnstileToken: "test-token",
  });
  const c1 = await web(req("POST", "/api/orders", orderBody(UUID1)));
  assert.equal(c1.status, 201, c1.text);
  assert.equal(c1.json?.pay_level, 2, "D1 order carries pay_level 2");
  const c2 = await web(req("POST", "/api/orders", orderBody(UUID2)));
  assert.equal(c2.status, 201, c2.text);

  // Confirm both via the D1 implementation, then refund the second.
  const confirmed1 = await db.confirmPayment(UUID1, "owner", NOW);
  assert.ok(confirmed1 && confirmed1.pay_status === "confirmed");
  const confirmed2 = await db.confirmPayment(UUID2, "staff", NOW);
  assert.ok(confirmed2 && confirmed2.pay_status === "confirmed");
  const refunded = await db.refundPayment(UUID2, "owner", NOW);
  assert.ok(refunded && refunded.pay_status === "refunded");
  const events = await db.listOrderEvents(UUID2);
  assert.ok(events.some((e) => e.event === "pay_refunded" && e.actor === "owner"));

  const payments = await db.listConfirmedPayments("2026-12-02");
  assert.equal(payments.length, 1, "only the still-confirmed payment is listed");
  assert.equal(payments[0]?.pickup_no, "001");
  assert.equal(payments[0]?.total_amount, 1700);
  assert.equal(payments[0]?.confirmed_by, "owner");
  assert.equal(payments[0]?.pay_level, 2);
});
