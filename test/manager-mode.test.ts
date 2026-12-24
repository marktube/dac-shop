import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import type { R2UploadBucketLike } from "../adapters/web/assets.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import {
  RateLimiter,
  deriveCsrfToken,
  hashPassphrase,
  hashSessionToken,
} from "../adapters/web/auth.ts";
import { productLinesFromSeedMenu, productsFromSeedMenu, settingsFromSeedBrand } from "../adapters/web/seed.ts";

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

async function loginManager(
  db: MemoryShopDb,
  nowMs: number = NOW,
): Promise<{ cookie: string; csrf: string }> {
  const { cookie, csrf } = await loginOwner(db, nowMs);
  const ownerHeaders = { cookie, "x-csrf-token": csrf };
  const issued = await callAdmin(db, req("POST", "/api/admin/manager-codes", {}, ownerHeaders));
  assert.equal(issued.status, 200, issued.text);
  const code = String(issued.json?.code);
  assert.equal(code.length, 16);
  const joined = await callAdmin(db, formReq("/manager/join", { code }));
  assert.equal(joined.status, 302, joined.text);
  assert.equal(joined.headers.get("location"), "/manager");
  const managerToken = sessionTokenFrom(joined);
  const managerSession = await db.getSessionByHash(hashSessionToken(managerToken));
  assert.equal(managerSession?.role, "manager");
  return {
    cookie: `__Host-admin_session=${encodeURIComponent(managerToken)}`,
    csrf: deriveCsrfToken(managerToken),
  };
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
  const joined = await callAdmin(db, formReq("/staff/join", { code }));
  assert.equal(joined.status, 302, joined.text);
  const staffToken = sessionTokenFrom(joined);
  return {
    cookie: `__Host-admin_session=${encodeURIComponent(staffToken)}`,
    csrf: deriveCsrfToken(staffToken),
  };
}

class MockUploadBucket implements R2UploadBucketLike {
  readonly puts: { key: string; size: number; contentType: string | undefined }[] = [];
  async put(
    key: string,
    value: ArrayBuffer,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown> {
    this.puts.push({ key, size: value.byteLength, contentType: options?.httpMetadata?.contentType });
    return null;
  }
}

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const UUID1 = "123e4567-e89b-12d3-a456-426614174000";

// --- Manager join ----------------------------------------------------------

test("manager-mode: join page renders at /manager/join, names the menu-only scope", async () => {
  const db = seedDb();
  const page = await callAdmin(db, new Request("https://shop.test/manager/join"));
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /产品经理加入/);
  assert.match(page.text, /action="\/manager\/join"/);
  assert.match(page.text, /菜单/);
  assert.doesNotMatch(page.text, /action="\/admin/);
  assert.doesNotMatch(page.text, /href="\/admin/);
  // Unauthenticated visitors are sent to the manager join page.
  const anon = await callAdmin(db, new Request("https://shop.test/manager"));
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get("location"), "/manager/join");
});

test("manager-mode: full join flow ends at /manager, and logout returns to /manager/join", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const issued = await callAdmin(db, req("POST", "/api/admin/manager-codes", {}, { cookie, "x-csrf-token": csrf }));
  assert.equal(issued.status, 200, issued.text);
  const code = String(issued.json?.code);
  assert.equal(code.length, 16);
  // The code hash is stored, never the code itself — and it is reusable.
  const joined = await callAdmin(db, formReq("/manager/join", { code }));
  assert.equal(joined.status, 302, joined.text);
  assert.equal(joined.headers.get("location"), "/manager");
  const managerToken = sessionTokenFrom(joined);
  const managerCookie = `__Host-admin_session=${encodeURIComponent(managerToken)}`;
  assert.equal((await db.getSessionByHash(hashSessionToken(managerToken)))?.role, "manager");
  const reuse = await callAdmin(db, formReq("/manager/join", { code }));
  assert.equal(reuse.status, 302, reuse.text);
  // The manager area is the menu: products, /manager links, 产品经理 label.
  const page = await callAdmin(db, new Request("https://shop.test/manager", { headers: { cookie: managerCookie } }));
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h2>菜单<\/h2>/);
  assert.match(page.text, /产品经理/);
  assert.match(page.text, /href="\/manager"/);
  assert.match(page.text, /<form method="post" action="\/manager\/logout">/);
  assert.doesNotMatch(page.text, /href="\/admin/);
  assert.doesNotMatch(page.text, /href="\/admin"/);
  assert.doesNotMatch(page.text, /href="\/staff/);
  // Manager logout revokes the session and returns to the join page.
  const out = await callAdmin(db, new Request("https://shop.test/manager/logout", {
    method: "POST",
    headers: { cookie: managerCookie, "x-csrf-token": deriveCsrfToken(managerToken) },
  }));
  assert.equal(out.status, 302);
  assert.equal(out.headers.get("location"), "/manager/join");
  assert.equal((await db.getSessionByHash(hashSessionToken(managerToken)))?.revoked, 1);
  const after = await callAdmin(db, new Request("https://shop.test/manager", { headers: { cookie: managerCookie } }));
  assert.equal(after.status, 302);
  assert.equal(after.headers.get("location"), "/manager/join");
});

// --- Manager menu powers ---------------------------------------------------

test("manager-mode: manager can create/edit products, toggle sold-out, delist, upload an image", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginManager(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const created = await callAdmin(
    db,
    req("POST", "/api/admin/products", {
      product_id: "manager-latte",
      name: "产品经理拿铁",
      price_amount: 2100,
      series: "测试系列",
      option_groups: [],
      sort_order: 50,
    }, headers),
  );
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json?.product_id, "manager-latte");
  const updated = await callAdmin(
    db,
    req("POST", "/api/admin/products/manager-latte", {
      name: "产品经理拿铁",
      price_amount: 2200,
      option_groups: [],
      sort_order: 50,
    }, headers),
  );
  assert.equal(updated.status, 200, updated.text);
  assert.equal((await db.listProducts()).find((p) => p.product_id === "manager-latte")?.price_amount, 2200);
  const soldOut = await callAdmin(
    db,
    req("POST", "/api/admin/products/manager-latte/available", { available: 0 }, headers),
  );
  assert.equal(soldOut.status, 200, soldOut.text);
  assert.equal((await db.listProducts()).find((p) => p.product_id === "manager-latte")?.available, 0);
  const delisted = await callAdmin(
    db,
    req("POST", "/api/admin/products/manager-latte/listed", { listed: 0 }, headers),
  );
  assert.equal(delisted.status, 200, delisted.text);
  assert.equal((await db.listProducts()).find((p) => p.product_id === "manager-latte")?.listed, 0);
  // Image upload works for the manager too (owner + manager only).
  const bucket = new MockUploadBucket();
  const fd = new FormData();
  fd.append("file", new File([TINY_PNG], "mgr.png", { type: "image/png" }));
  const uploaded = await callAdmin(
    db,
    new Request("https://shop.test/api/admin/upload-image", {
      method: "POST",
      headers: { "x-csrf-token": csrf, cookie },
      body: fd,
    }),
    { ...ENV, assets: bucket },
  );
  assert.equal(uploaded.status, 200, uploaded.text);
  assert.match(String(uploaded.json?.image_key ?? ""), /^images\/[0-9a-f]{12}-mgr\.png$/);
  assert.equal(bucket.puts.length, 1);
});

// --- Manager limits ---------------------------------------------------------

test("manager-mode: manager cannot touch orders, settings, status, or join codes", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginManager(db);
  const headers = { cookie, "x-csrf-token": csrf };
  // HTML pages in other areas redirect home to /manager.
  for (const path of ["/admin", "/admin/menu", "/admin/settings", "/admin/status", "/staff"]) {
    const res = await callAdmin(db, new Request(`https://shop.test${path}`, { headers: { cookie } }));
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get("location"), "/manager", path);
  }
  const orderDetail = await callAdmin(
    db,
    new Request(`https://shop.test/admin/orders/${UUID1}`, { headers: { cookie } }),
  );
  assert.equal(orderDetail.status, 302);
  assert.equal(orderDetail.headers.get("location"), "/manager");
  // Order APIs stay 403 (pay / status / refund / list / detail).
  for (const [method, path, body] of [
    ["GET", "/api/admin/orders", undefined],
    ["GET", `/api/admin/orders/${UUID1}`, undefined],
    ["POST", `/api/admin/orders/${UUID1}/pay`, {}],
    ["POST", `/api/admin/orders/${UUID1}/status`, { to_status: "preparing" }],
    ["POST", `/api/admin/orders/${UUID1}/refund`, {}],
  ] as const) {
    const res = await callAdmin(db, req(method, path, body, headers));
    assert.equal(res.status, 403, `${method} ${path}: ${res.text}`);
  }
  // Settings, alerts and both code endpoints are owner-only.
  for (const [path, body] of [
    ["/api/admin/settings", { shop_paused: "0" }],
    ["/api/admin/alerts/deliver", {}],
    ["/api/admin/staff-codes", {}],
    ["/api/admin/manager-codes", {}],
  ] as const) {
    const res = await callAdmin(db, req("POST", path, body, headers));
    assert.equal(res.status, 403, `${path}: ${res.text}`);
  }
});

// --- Codes are role-bound ----------------------------------------------------

test("manager-mode: a staff code cannot join as manager, and vice versa", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const ownerHeaders = { cookie, "x-csrf-token": csrf };
  const staffIssued = await callAdmin(db, req("POST", "/api/admin/staff-codes", {}, ownerHeaders));
  assert.equal(staffIssued.status, 200, staffIssued.text);
  const staffCode = String(staffIssued.json?.code);
  const wrongJoin = await callAdmin(db, formReq("/manager/join", { code: staffCode }));
  assert.equal(wrongJoin.status, 403, wrongJoin.text);
  // The staff code was NOT consumed by the failed manager join — it
  // still works at /staff/join.
  const staffJoin = await callAdmin(db, formReq("/staff/join", { code: staffCode }));
  assert.equal(staffJoin.status, 302, staffJoin.text);
  const managerIssued = await callAdmin(db, req("POST", "/api/admin/manager-codes", {}, ownerHeaders));
  assert.equal(managerIssued.status, 200, managerIssued.text);
  const managerCode = String(managerIssued.json?.code);
  const wrongJoin2 = await callAdmin(db, formReq("/staff/join", { code: managerCode }));
  assert.equal(wrongJoin2.status, 403, wrongJoin2.text);
  const managerJoin = await callAdmin(db, formReq("/manager/join", { code: managerCode }));
  assert.equal(managerJoin.status, 302, managerJoin.text);
});

// --- Other roles --------------------------------------------------------------

test("manager-mode: staff cannot access /manager; owner behaviour unchanged", async () => {
  const db = seedDb();
  const staff = await loginStaff(db);
  const staffPage = await callAdmin(db, new Request("https://shop.test/manager", { headers: { cookie: staff.cookie } }));
  assert.equal(staffPage.status, 302);
  assert.equal(staffPage.headers.get("location"), "/staff");
  const staffMenu = await callAdmin(
    db,
    req("POST", "/api/admin/products", { product_id: "x", name: "x", price_amount: 100, option_groups: [], sort_order: 1 }, { cookie: staff.cookie, "x-csrf-token": staff.csrf }),
  );
  assert.equal(staffMenu.status, 403, staffMenu.text);
  // The owner is sent home from /manager and can still issue both codes.
  const owner = await loginOwner(db);
  const ownerPage = await callAdmin(db, new Request("https://shop.test/manager", { headers: { cookie: owner.cookie } }));
  assert.equal(ownerPage.status, 302);
  assert.equal(ownerPage.headers.get("location"), "/admin");
  for (const path of ["/api/admin/staff-codes", "/api/admin/manager-codes"]) {
    const res = await callAdmin(db, req("POST", path, {}, { cookie: owner.cookie, "x-csrf-token": owner.csrf }));
    assert.equal(res.status, 200, `${path}: ${res.text}`);
    assert.equal(String(res.json?.code ?? "").length, 16);
  }
  // An authed manager visiting the owner login is sent to /manager.
  const manager = await loginManager(db);
  const loginPage = await callAdmin(db, new Request("https://shop.test/admin/login", { headers: { cookie: manager.cookie } }));
  assert.equal(loginPage.status, 302);
  assert.equal(loginPage.headers.get("location"), "/manager");
});

test("join codes: issuing a new code supersedes the old code and revokes joined sessions", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const ownerHeaders = { cookie, "x-csrf-token": csrf };
  const first = await callAdmin(db, req("POST", "/api/admin/staff-codes", {}, ownerHeaders));
  const code1 = String(first.json?.code);
  const joined = await callAdmin(db, formReq("/staff/join", { code: code1 }));
  assert.equal(joined.status, 302, joined.text);
  const staffToken = sessionTokenFrom(joined);
  const staffCookie = `__Host-admin_session=${encodeURIComponent(staffToken)}`;
  assert.equal((await callAdmin(db, new Request("https://shop.test/staff", { headers: { cookie: staffCookie } }))).status, 200);
  // Owner issues a fresh staff code: old code dies, joined session revoked.
  const second = await callAdmin(db, req("POST", "/api/admin/staff-codes", {}, ownerHeaders));
  const code2 = String(second.json?.code);
  assert.notEqual(code2, code1);
  assert.equal((await callAdmin(db, formReq("/staff/join", { code: code1 }))).status, 403);
  assert.equal((await db.getSessionByHash(hashSessionToken(staffToken)))?.revoked, 1);
  // The new code joins fine, and manager codes are unaffected by staff rotation.
  assert.equal((await callAdmin(db, formReq("/staff/join", { code: code2 }))).status, 302);
  const mgr = await callAdmin(db, req("POST", "/api/admin/manager-codes", {}, ownerHeaders));
  const mgrCode = String(mgr.json?.code);
  await callAdmin(db, req("POST", "/api/admin/staff-codes", {}, ownerHeaders));
  assert.equal((await callAdmin(db, formReq("/manager/join", { code: mgrCode }))).status, 302);
});
