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
  verifyPassphrase,
} from "../adapters/web/auth.ts";
import { productLinesFromSeedMenu, productsFromSeedMenu, settingsFromSeedBrand } from "../adapters/web/seed.ts";
import { liveDb } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname;
// 2026-12-02 10:00:00 +08:00 — a fixed "now" so order dates are stable.
const NOW = Date.parse("2026-12-02T10:00:00+08:00");
const DAY = 24 * 60 * 60 * 1000;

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
  // Double-submit pair (2026-12-24 audit): login/join POSTs must
  // carry the __Host-form_csrf cookie value in the _csrf field.
  return new Request(`https://shop.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "__Host-form_csrf=test-form-csrf-token-0123456789abcdef",
      ...headers,
    },
    body: new URLSearchParams({ ...fields, _csrf: "test-form-csrf-token-0123456789abcdef" }),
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
  const res = await handleAdminRequest(request, db, env, {
    now: () => nowMs,
    limiter,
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

async function callWeb(
  db: MemoryShopDb,
  request: Request,
  nowMs: number = NOW,
): Promise<CallResult> {
  // M2.10: Turnstile stub — placeOrder() carries a token and
  // verification always passes.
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
  const m = /__Host-admin_session=([^;]+)/.exec(cookie);
  assert.ok(m, `expected an __Host-admin_session cookie, got: ${cookie}`);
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
  return { cookie: `__Host-admin_session=${encodeURIComponent(token)}`, csrf: deriveCsrfToken(token) };
}

async function placeOrder(
  db: MemoryShopDb,
  uuid: string,
  productId = "geisha-dirty",
  nowMs: number = NOW,
): Promise<CallResult> {
  return callWeb(
    db,
    req("POST", "/api/orders", {
      order_uuid: uuid,
      lines: [{ product_id: productId, qty: 1, options: ["standard-ice", "no-sugar"] }],
      fulfillment_mode: "pickup",
      source: "direct",
      customer_name: "阿超",
      contact: "13800000000",
      requested_text: "15:30",
      // M2.10: Turnstile token (the stub verifier in callWeb() accepts it).
      turnstileToken: "test-token",
    }),
    nowMs,
  );
}

const UUID1 = "123e4567-e89b-12d3-a456-426614174000";
const UUID2 = "123e4567-e89b-12d3-a456-426614174001";

test("m3: admin routes fail closed without a session", async () => {
  const db = seedDb();
  const page = await callAdmin(db, new Request("https://shop.test/admin"));
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/admin/login");
  const api = await callAdmin(db, new Request("https://shop.test/api/admin/orders"));
  assert.equal(api.status, 401);
  assert.equal(api.json?.error, "UNAUTHORIZED");
  const menu = await callAdmin(db, new Request("https://shop.test/admin/menu"));
  assert.equal(menu.status, 302);
});

test("m3: login rejects a wrong passphrase and rate-limits after 5 failures", async () => {
  const db = seedDb();
  const limiter = new RateLimiter();
  for (let i = 0; i < 5; i++) {
    const res = await callAdmin(
      db,
      formReq("/admin/login", { passphrase: "wrong" }),
      ENV,
      NOW,
      limiter,
    );
    assert.equal(res.status, 401, res.text);
    assert.match(res.text, /口令不正确/);
    // No session cookie on failure (the re-rendered form does set
    // a fresh double-submit CSRF cookie, 2026-12-24 audit).
    assert.doesNotMatch(res.headers.get("set-cookie") ?? "", /__Host-admin_session/);
  }
  const blocked = await callAdmin(
    db,
    formReq("/admin/login", { passphrase: "wrong" }),
    ENV,
    NOW,
    limiter,
  );
  assert.equal(blocked.status, 429);
  assert.match(blocked.text, /15 分钟/);
});

test("m3: login succeeds, sets a secure HttpOnly cookie, stores only the hash", async () => {
  const db = seedDb();
  const res = await callAdmin(db, formReq("/admin/login", { passphrase: PASSPHRASE }));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/admin");
  const cookie = res.headers.get("set-cookie") ?? "";
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);
  const token = sessionTokenFrom(res);
  // Only the hash is stored: looking the raw token up as a hash finds nothing.
  assert.equal(await db.getSessionByHash(token), null);
  const session = await db.getSessionByHash(hashSessionToken(token));
  assert.ok(session);
  assert.equal(session.role, "owner");
  assert.equal(session.expires_at, NOW + 12 * 60 * 60 * 1000);
});

test("m3: passphrase helpers — verify + CSRF derive/verify round-trip", () => {
  assert.equal(verifyPassphrase(PASSPHRASE, SALT, ENV.passphraseHash as string), true);
  assert.equal(verifyPassphrase("nope", SALT, ENV.passphraseHash as string), false);
  assert.equal(verifyPassphrase(PASSPHRASE, "other-salt", ENV.passphraseHash as string), false);
  const csrf = deriveCsrfToken("tok123");
  assert.equal(csrf.length, 64);
  assert.notEqual(csrf, deriveCsrfToken("tok124"));
});

test("m3: authenticated admin sees the orders list; session expires after 12h", async () => {
  const db = seedDb();
  const created = await placeOrder(db, UUID1);
  assert.equal(created.status, 201, created.text);
  const { cookie } = await loginOwner(db);
  const page = await callAdmin(db, new Request("https://shop.test/admin"), ENV, NOW, new RateLimiter());
  assert.equal(page.status, 302); // No cookie on this call — still closed.
  const authed = await callAdmin(
    db,
    new Request("https://shop.test/admin", { headers: { cookie } }),
    ENV,
    NOW,
    new RateLimiter(),
  );
  assert.equal(authed.status, 200);
  assert.match(authed.text, /001/);
  assert.match(authed.text, /待确认支付/);
  assert.match(authed.text, /阿超/);
  // 13 hours later the same cookie no longer works.
  const expired = await callAdmin(
    db,
    new Request("https://shop.test/admin", { headers: { cookie } }),
    ENV,
    NOW + 13 * 60 * 60 * 1000,
    new RateLimiter(),
  );
  assert.equal(expired.status, 302);
  assert.equal(expired.headers.get("location"), "/admin/login");
});

test("m3: logout revokes the session", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const out = await callAdmin(
    db,
    new Request("https://shop.test/admin/logout", {
      method: "POST",
      headers: { cookie, "x-csrf-token": csrf },
    }),
  );
  assert.equal(out.status, 302);
  assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
  const after = await callAdmin(db, new Request("https://shop.test/admin", { headers: { cookie } }));
  assert.equal(after.status, 302);
});

test("m3: status moves need CSRF and follow the state machine", async () => {
  const db = seedDb();
  await placeOrder(db, UUID1);
  const { cookie, csrf } = await loginOwner(db);
  const noCsrf = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "preparing" }, { cookie }),
  );
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.json?.error, "INVALID_CSRF");
  const badCsrf = await callAdmin(
    db,
    req(
      "POST",
      `/api/admin/orders/${UUID1}/status`,
      { to_status: "preparing" },
      { cookie, "x-csrf-token": "0".repeat(64) },
    ),
  );
  assert.equal(badCsrf.status, 403);
  // created -> completed is illegal; created -> preparing needs payment first (M2.1).
  const illegal = await callAdmin(
    db,
    req(
      "POST",
      `/api/admin/orders/${UUID1}/status`,
      { to_status: "completed" },
      { cookie, "x-csrf-token": csrf },
    ),
  );
  assert.equal(illegal.status, 409);
  const unpaid = await callAdmin(
    db,
    req(
      "POST",
      `/api/admin/orders/${UUID1}/status`,
      { to_status: "preparing" },
      { cookie, "x-csrf-token": csrf },
    ),
  );
  assert.equal(unpaid.status, 409);
  assert.equal(unpaid.json?.error, "PAYMENT_REQUIRED");
  const paid = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/pay`, {}, { cookie, "x-csrf-token": csrf }),
  );
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json?.pay_status, "confirmed");
  for (const [to, label] of [
    ["preparing", "preparing"],
    ["ready", "ready"],
    ["completed", "completed"],
  ] as const) {
    const res = await callAdmin(
      db,
      req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: to }, { cookie, "x-csrf-token": csrf }),
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json?.order_status, label);
  }
  // Terminal: no further moves.
  const terminal = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "preparing" }, { cookie, "x-csrf-token": csrf }),
  );
  assert.equal(terminal.status, 409);
});

test("m3: sold-out toggle takes effect immediately on the public menu", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const off = await callAdmin(
    db,
    req("POST", "/api/admin/products/geisha-dirty/available", { available: 0 }, { cookie, "x-csrf-token": csrf }),
  );
  assert.equal(off.status, 200);
  const menu = await callWeb(db, new Request("https://shop.test/api/menu"));
  const dirty = (menu.json?.products as { product_id: string; available: number }[]).find(
    (p) => p.product_id === "geisha-dirty",
  );
  assert.equal(dirty?.available, 0);
  const order = await placeOrder(db, UUID1);
  assert.equal(order.status, 400);
  assert.equal(order.json?.error, "PRODUCT_UNAVAILABLE");
  const on = await callAdmin(
    db,
    req("POST", "/api/admin/products/geisha-dirty/available", { available: 1 }, { cookie, "x-csrf-token": csrf }),
  );
  assert.equal(on.status, 200);
  const missing = await callAdmin(
    db,
    req("POST", "/api/admin/products/no-such-drink/available", { available: 0 }, { cookie, "x-csrf-token": csrf }),
  );
  assert.equal(missing.status, 404);
});

test("m3: menu CRUD — create, update, and validation failures", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const created = await callAdmin(
    db,
    req("POST", "/api/admin/products", {
      product_id: "test-latte",
      name: "测试拿铁",
      price_amount: 2000,
      series: "测试系列",
      option_groups: [],
      sort_order: 50,
    }, headers),
  );
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json?.product_id, "test-latte");
  const updated = await callAdmin(
    db,
    req("POST", "/api/admin/products/test-latte", {
      name: "测试拿铁",
      price_amount: 2200,
      series: "测试系列",
      option_groups: [],
      sort_order: 50,
    }, headers),
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.json?.price_amount, 2200);
  // Invalid option-group default -> 400.
  const badDefault = await callAdmin(
    db,
    req("POST", "/api/admin/products/test-latte", {
      name: "测试拿铁",
      price_amount: 2200,
      option_groups: [{ id: "temp", name: "温度", required: true, default_option_id: "nope", options: [{ id: "hot", label: "热", price_delta: 0 }] }],
      sort_order: 50,
    }, headers),
  );
  assert.equal(badDefault.status, 400);
  assert.match(String(badDefault.json?.message ?? ""), /default_option_id/);
  // Bad product_id on create, missing product on update, id change rejected.
  const badId = await callAdmin(
    db,
    req("POST", "/api/admin/products", { product_id: "Bad ID!", name: "x", price_amount: 100, option_groups: [], sort_order: 1 }, headers),
  );
  assert.equal(badId.status, 400);
  const noSuch = await callAdmin(
    db,
    req("POST", "/api/admin/products/no-such-drink", { name: "x", price_amount: 100, option_groups: [], sort_order: 1 }, headers),
  );
  assert.equal(noSuch.status, 404);
  const idChange = await callAdmin(
    db,
    req("POST", "/api/admin/products/test-latte", { product_id: "other-id", name: "x", price_amount: 100, option_groups: [], sort_order: 1 }, headers),
  );
  assert.equal(idChange.status, 400);
});

test("m3: staff codes — 16 chars, reusable until superseded, staff is limited to orders", async () => {
  const db = seedDb();
  await placeOrder(db, UUID1);
  const { cookie, csrf } = await loginOwner(db);
  const ownerHeaders = { cookie, "x-csrf-token": csrf };
  const issued = await callAdmin(db, req("POST", "/api/admin/staff-codes", {}, ownerHeaders));
  assert.equal(issued.status, 200);
  const code = String(issued.json?.code ?? "");
  assert.equal(code.length, 16);
  // The code hash is stored, never the code itself.
  assert.equal(await db.consumeBindCode(hashToken("WRONGCODE"), NOW, "staff"), null);
  const joined = await callAdmin(db, formReq("/staff/join", { code }));
  assert.equal(joined.status, 302, joined.text);
  assert.equal(joined.headers.get("location"), "/staff");
  const staffToken = sessionTokenFrom(joined);
  const staffCookie = `__Host-admin_session=${encodeURIComponent(staffToken)}`;
  const staffSession = await db.getSessionByHash(hashSessionToken(staffToken));
  assert.equal(staffSession?.role, "staff");
  // The code is reusable (2026-12-18): a second join with the same
  // code succeeds, so several staff can share one code.
  const reuse = await callAdmin(db, formReq("/staff/join", { code }));
  assert.equal(reuse.status, 302, reuse.text);
  // Staff can see orders, confirm payment, and move them…
  const list = await callAdmin(db, new Request("https://shop.test/staff", { headers: { cookie: staffCookie } }));
  assert.equal(list.status, 200);
  assert.match(list.text, /001/);
  const staffCsrf = deriveCsrfToken(staffToken);
  // M2.1: staff confirms the in-store payment first, then starts making.
  const staffPaid = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/pay`, {}, { cookie: staffCookie, "x-csrf-token": staffCsrf }),
  );
  assert.equal(staffPaid.status, 200, staffPaid.text);
  const moved = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "preparing" }, { cookie: staffCookie, "x-csrf-token": staffCsrf }),
  );
  assert.equal(moved.status, 200);
  // …but not menu, settings, status page, or issuing codes: the HTML
  // pages redirect staff to /staff, the APIs stay 403.
  for (const path of ["/admin/menu", "/admin/settings", "/admin/status"]) {
    const res = await callAdmin(db, new Request(`https://shop.test${path}`, { headers: { cookie: staffCookie } }));
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get("location"), "/staff", path);
  }
  const noIssue = await callAdmin(
    db,
    req("POST", "/api/admin/staff-codes", {}, { cookie: staffCookie, "x-csrf-token": staffCsrf }),
  );
  assert.equal(noIssue.status, 403);
});

test("m3: settings — limits and the pause switch, with validation", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const bad = await callAdmin(
    db,
    req("POST", "/api/admin/settings", { max_open_orders: "0" }, headers),
  );
  assert.equal(bad.status, 400);
  const saved = await callAdmin(
    db,
    req("POST", "/api/admin/settings", { max_open_orders: "2", shop_paused: "1" }, headers),
  );
  assert.equal(saved.status, 200);
  assert.equal(await db.getSetting("limits.max_open_orders"), "2");
  assert.equal(await db.getSetting("shop.paused"), "1");
  // Paused: new orders are refused.
  const refused = await placeOrder(db, UUID1);
  assert.equal(refused.status, 429);
  assert.equal(refused.json?.error, "SHOP_PAUSED");
  const resumed = await callAdmin(
    db,
    req("POST", "/api/admin/settings", { shop_paused: "0" }, headers),
  );
  assert.equal(resumed.status, 200);
  const ok = await placeOrder(db, UUID1);
  assert.equal(ok.status, 201, ok.text);
  // The settings page lists the keys (read-only brand config included).
  const page = await callAdmin(db, new Request("https://shop.test/admin/settings", { headers: { cookie } }));
  assert.equal(page.status, 200);
  assert.match(page.text, /limits\.max_open_orders/);
  assert.match(page.text, /brand\.name/);
});

test("m3: admin orders API — polling filter and detail JSON", async () => {
  const db = seedDb();
  await placeOrder(db, UUID1, "geisha-dirty", NOW);
  await placeOrder(db, UUID2, "orange-c-americano", NOW + 1000);
  const { cookie } = await loginOwner(db);
  const headers = { cookie };
  const all = await callAdmin(db, new Request("https://shop.test/api/admin/orders", { headers }));
  assert.equal(all.status, 200);
  assert.equal(all.json?.total, 2);
  const since = await callAdmin(
    db,
    new Request(`https://shop.test/api/admin/orders?updated_since=${NOW + 500}`, { headers }),
  );
  assert.equal((since.json?.orders as unknown[]).length, 1);
  const detail = await callAdmin(
    db,
    new Request(`https://shop.test/api/admin/orders/${UUID1}`, { headers }),
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.json?.pickup_no, "001");
  assert.equal(detail.json?.customer_name, "阿超");
  assert.equal((detail.json?.items as unknown[]).length, 1);
  // Detail HTML page shows the contact (admin-only) and the timeline.
  const page = await callAdmin(
    db,
    new Request(`https://shop.test/admin/orders/${UUID1}`, { headers }),
  );
  assert.equal(page.status, 200);
  assert.match(page.text, /13800000000/);
  assert.match(page.text, /到店自取/);
  assert.match(page.text, /已下单/);
});

test("m3: poll baseline — empty filtered list uses now, not 0 (no false '50 updates')", async () => {
  const db = seedDb();
  // Two old cancelled orders exist, but the filter matches none of them:
  // before the fix, poll-since was 0 and the poll reported all history
  // as fresh ("有 50 个订单更新" on the live shop, Dec 2026).
  await placeOrder(db, UUID1, "geisha-dirty", NOW);
  await placeOrder(db, UUID2, "orange-c-americano", NOW + 1000);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "cancelled" }, headers));
  await callAdmin(db, req("POST", `/api/admin/orders/${UUID2}/status`, { to_status: "cancelled" }, headers));
  const page = await callAdmin(
    db,
    new Request("https://shop.test/admin?date=2026-12-02&status=created", { headers }),
  );
  assert.equal(page.status, 200);
  assert.match(page.text, /没有符合条件的订单/);
  // poll-since must be the render time, not 0.
  const since = page.text.match(/id="poll-since"[^>]*>(\d+)</);
  assert.ok(since, "poll-since span present");
  assert.equal(Number(since[1]), NOW);
  // And the poll feed with that baseline reports nothing fresh.
  const poll = await callAdmin(
    db,
    new Request(`https://shop.test/api/admin/orders?updated_since=${NOW}&status=created`, { headers }),
  );
  assert.equal((poll.json?.orders as unknown[]).length, 0);
  // The same baseline WITHOUT the status filter still sees nothing new
  // either (both orders were cancelled before NOW).
  const pollAll = await callAdmin(
    db,
    new Request(`https://shop.test/api/admin/orders?updated_since=${NOW}`, { headers }),
  );
  assert.equal((pollAll.json?.orders as unknown[]).length, 0);
});

test("m3: poll request carries the active list filter", async () => {
  const db = seedDb();
  const { cookie } = await loginOwner(db);
  const page = await callAdmin(
    db,
    new Request("https://shop.test/admin?date=2026-12-02&status=created", { headers: { cookie } }),
  );
  assert.equal(page.status, 200);
  // The poll script reads the filter form and appends it to the feed URL,
  // so updates outside the current view never raise the banner.
  assert.match(page.text, /querySelector\('input\[name="date"\]'\)/);
  assert.match(page.text, /querySelector\('select\[name="status"\]'\)/);
  assert.match(page.text, /qs\+='&status='\+encodeURIComponent\(statusEl\.value\)/);
});

test("m3: status page shows counts and version, and no contact info", async () => {
  const db = seedDb();
  await placeOrder(db, UUID1);
  const { cookie } = await loginOwner(db);
  const page = await callAdmin(
    db,
    new Request("https://shop.test/admin/status", { headers: { cookie } }),
  );
  assert.equal(page.status, 200);
  assert.match(page.text, /test/); // version
  assert.match(page.text, /今日订单/);
  assert.match(page.text, /未配置/); // WeCom not configured in this env
  assert.ok(!page.text.includes("13800000000"));
  assert.ok(!page.text.includes("阿超"));
});

test("m3: admin login is disabled when no passphrase is configured", async () => {
  const db = seedDb();
  const emptyEnv: AdminEnv = { version: "test" };
  const page = await callAdmin(
    db,
    new Request("https://shop.test/admin/login"),
    emptyEnv,
  );
  assert.equal(page.status, 200);
  assert.match(page.text, /尚未配置/);
  const posted = await callAdmin(db, formReq("/admin/login", { passphrase: "x" }), emptyEnv);
  assert.equal(posted.status, 503);
});

test("m3: outbox delivery via real SQL — sent, failed, and no-webhook cases", async () => {
  const db = liveDb();
  // Place an order through the public flow: one pending outbox row appears.
  const res = await handleWebRequest(
    new Request("https://shop.test/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        order_uuid: UUID1,
        lines: [{ product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "no-sugar"] }],
        fulfillment_mode: "pickup",
        source: "direct",
        customer_name: "阿超",
        contact: "13800000000",
          requested_text: "15:30",
        // M2.10: Turnstile token (the stub verifier below accepts it).
        turnstileToken: "test-token",
      }),
    }),
    db,
    {
      now: () => NOW,
      turnstileSecret: "test-secret",
      turnstileVerify: async () => true,
    },
  );
  assert.equal(res.status, 201, await res.text());
  assert.equal(await db.countPendingOutbox(), 1);

  const { deliverPendingAlerts, orderAlertText } = await import("../adapters/notify/wecom.ts");
  const order = await db.getOrderByUuid(UUID1);
  assert.ok(order);
  const text = orderAlertText(order);
  assert.match(text, /001/);
  assert.match(text, /中烘瑰夏 Dirty/);
  assert.match(text, /到店自取/);
  assert.ok(!text.includes("13800000000")); // No phone numbers in group alerts.

  // No webhook configured: nothing attempted, rows stay pending.
  const skipped = await deliverPendingAlerts(db, {});
  assert.deepEqual(skipped, { attempted: 0, sent: 0, failed: 0, skipped: "no-webhook" });
  assert.equal(await db.countPendingOutbox(), 1);

  // WeCom answers errcode != 0: stays pending, attempts + 1.
  let calls = 0;
  const failingFetch = async (): Promise<Response> => {
    calls += 1;
    return new Response(JSON.stringify({ errcode: 40001, errmsg: "invalid credential" }), { status: 200 });
  };
  const failed = await deliverPendingAlerts(db, {
    webhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test",
    fetchFn: failingFetch,
  });
  assert.deepEqual(failed, { attempted: 1, sent: 0, failed: 1, skipped: null });
  assert.equal(calls, 1);
  assert.equal(await db.countPendingOutbox(), 1);
  const pending = await db.listPendingOutbox(10);
  assert.equal(pending[0]?.attempts, 1);

  // WeCom answers ok: row marked sent.
  const okFetch = async (): Promise<Response> =>
    new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 });
  const sent = await deliverPendingAlerts(db, {
    webhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test",
    fetchFn: okFetch,
  });
  assert.deepEqual(sent, { attempted: 1, sent: 1, failed: 0, skipped: null });
  assert.equal(await db.countPendingOutbox(), 0);
});

test("m3: alerts deliver endpoint needs owner + CSRF", async () => {
  const db = seedDb();
  await placeOrder(db, UUID1);
  const { cookie, csrf } = await loginOwner(db);
  const res = await callAdmin(
    db,
    req("POST", "/api/admin/alerts/deliver", {}, { cookie, "x-csrf-token": csrf }),
    { ...ENV, wecomWebhookUrl: undefined },
  );
  assert.equal(res.status, 200);
  assert.equal(res.json?.skipped, "no-webhook");
  const noCsrf = await callAdmin(
    db,
    req("POST", "/api/admin/alerts/deliver", {}, { cookie }),
  );
  assert.equal(noCsrf.status, 403);
});
