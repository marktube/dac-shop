import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { assetKeyFromPath, type R2BucketLike } from "../adapters/web/assets.ts";
import {
  RateLimiter,
  deriveCsrfToken,
  hashPassphrase,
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

const UUID1 = "123e4567-e89b-12d3-a456-426614174000";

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

async function callWeb(
  db: MemoryShopDb,
  request: Request,
  nowMs: number = NOW,
  assets?: R2BucketLike,
): Promise<CallResult> {
  // M2.10: Turnstile stub — every order POST in this file carries a
  // token and verification always passes, so the pre-Turnstile
  // behaviour under test is unchanged.
  const res = await handleWebRequest(request, db, {
    now: () => nowMs,
    assets,
    turnstileSecret: "test-secret",
    turnstileVerify: async () => true,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // HTML / binary pages are not JSON.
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

async function loginOwner(
  db: MemoryShopDb,
  nowMs: number = NOW,
  limiter: RateLimiter = new RateLimiter(),
): Promise<{ cookie: string; csrf: string }> {
  const res = await callAdmin(db, formReq("/admin/login", { passphrase: PASSPHRASE }), ENV, nowMs, limiter);
  assert.equal(res.status, 302, res.text);
  const cookie = res.headers.get("set-cookie") ?? "";
  const m = /__Host-admin_session=([^;]+)/.exec(cookie);
  assert.ok(m, `expected an __Host-admin_session cookie, got: ${cookie}`);
  const token = decodeURIComponent(m[1] as string);
  return { cookie: `__Host-admin_session=${encodeURIComponent(token)}`, csrf: deriveCsrfToken(token) };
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
      // M2.10: Turnstile token (the stub verifier in callWeb() accepts it).
      turnstileToken: "test-token",
    }),
    nowMs,
  );
}

const ORDER_BODY = {
  order_uuid: UUID1,
  lines: [{ product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "no-sugar"] }],
  fulfillment_mode: "pickup",
  source: "direct",
  customer_name: "阿超",
  contact: "13800000000",
  requested_text: "15:30",
  // M2.10: Turnstile token (the stub verifier in callWeb() accepts it).
  turnstileToken: "test-token",
};

// --- FIX 1: product images -------------------------------------------------

function streamOf(text: string): ReadableStream {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function fakeBucket(entries: Record<string, string>): R2BucketLike {
  return {
    async get(key: string) {
      const body = entries[key];
      if (body === undefined) return null;
      return {
        body: streamOf(body),
        httpMetadata: { contentType: "image/webp" },
        size: new TextEncoder().encode(body).length,
      };
    },
  };
}

test("m2.1: asset keys — only images/*, no traversal, known extensions", () => {
  assert.equal(assetKeyFromPath("/assets/images/9f4f113df48a-brand_img_06.webp"), "images/9f4f113df48a-brand_img_06.webp");
  assert.equal(assetKeyFromPath("/assets/images/a-b_c.d.png"), "images/a-b_c.d.png");
  assert.equal(assetKeyFromPath("/assets/images/x.jpg"), "images/x.jpg");
  assert.equal(assetKeyFromPath("/assets/other/x.webp"), null);
  assert.equal(assetKeyFromPath("/assets/images/../secret.webp"), null);
  assert.equal(assetKeyFromPath("/assets/images/%2e%2e/secret.webp"), null);
  assert.equal(assetKeyFromPath("/assets/images/x.txt"), null);
  assert.equal(assetKeyFromPath("/assets/images/x"), null);
  assert.equal(assetKeyFromPath("/assets/"), null);
  assert.equal(assetKeyFromPath("/assets/images/.webp"), null);
});

test("m2.1: GET /assets/* streams the R2 object with immutable caching", async () => {
  const db = seedDb();
  const assets = fakeBucket({ "images/abc-brand_img_06.webp": "fake-webp-bytes" });
  const hit = await callWeb(
    db,
    new Request("https://shop.test/assets/images/abc-brand_img_06.webp"),
    NOW,
    assets,
  );
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("content-type"), "image/webp");
  assert.equal(hit.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(hit.text, "fake-webp-bytes");

  const miss = await callWeb(
    db,
    new Request("https://shop.test/assets/images/no-such.webp"),
    NOW,
    assets,
  );
  assert.equal(miss.status, 404);
  const traversal = await callWeb(
    db,
    new Request("https://shop.test/assets/images/../secret.webp"),
    NOW,
    assets,
  );
  assert.equal(traversal.status, 404);
  const noBucket = await callWeb(db, new Request("https://shop.test/assets/images/x.webp"));
  assert.equal(noBucket.status, 404);
});

test("m2.1: seed carries image_key + description for all 9 drinks; menu renders them", async () => {
  const menu = JSON.parse(readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"));
  const products = productsFromSeedMenu(menu);
  assert.equal(products.length, 9);
  for (const p of products) {
    assert.ok(p.image_key?.startsWith("images/"), `${p.product_id} needs an images/ key`);
    assert.match(p.image_key ?? "", /^images\/[0-9a-f]{12}-brand_img_\d+\.webp$/);
    assert.ok((p.description ?? "").length > 0, `${p.product_id} needs a description`);
  }
  assert.equal(
    products.find((p) => p.product_id === "geisha-sparkling-americano")?.image_key,
    "images/9f4f113df48a-brand_img_06.webp",
  );
  assert.equal(
    products.find((p) => p.product_id === "geisha-citrus-latte")?.image_key,
    "images/9c4ce4e0428c-brand_img_01.webp",
  );

  const db = seedDb();
  const menuJson = await callWeb(db, req("GET", "/api/menu"));
  assert.equal(menuJson.status, 200);
  const listed = menuJson.json?.products as Record<string, unknown>[];
  assert.equal(listed.length, 9);
  assert.ok(listed.every((p) => typeof p.image_key === "string" && (p.image_key as string).startsWith("images/")));

  const page = await callWeb(db, req("GET", "/"));
  assert.equal(page.status, 200);
  assert.match(page.text, /\/assets\/images\/9f4f113df48a-brand_img_06\.webp/);
  assert.match(page.text, /alt="浅烘瑰夏气泡冰美式"/);
  assert.match(page.text, /浅烘瑰夏的花果明亮感/);
  // A product without an image renders no <img> (graceful, no broken icon).
  const rows = await db.listProducts();
  const latte = rows.find((r) => r.product_id === "banana-latte");
  assert.ok(latte);
  db.addProduct({ ...latte, image_key: null });
  const page2 = await callWeb(db, req("GET", "/"));
  assert.ok(!page2.text.includes("/assets/images/ee6231f08fbf-brand_img_13.webp"));
  assert.match(page2.text, /香蕉拿铁/);
});

// --- FIX 2: checkout required fields ---------------------------------------

test("m2.1: POST /api/orders requires name, contact and requested time", async () => {
  const db = seedDb();
  for (const field of ["customer_name", "contact", "requested_text"] as const) {
    const slim = { ...ORDER_BODY } as Record<string, unknown>;
    delete slim[field];
    const out = await callWeb(db, req("POST", "/api/orders", slim));
    assert.equal(out.status, 400, `missing ${field} must 400, got ${out.status}: ${out.text}`);
    assert.equal(out.json?.error, "INVALID_REQUEST");
    assert.match(String(out.json?.message ?? ""), new RegExp(field));
  }
  // Whitespace-only counts as missing.
  for (const field of ["customer_name", "contact", "requested_text"] as const) {
    const out = await callWeb(db, req("POST", "/api/orders", { ...ORDER_BODY, [field]: "   " }));
    assert.equal(out.status, 400, `whitespace ${field} must 400`);
    assert.equal(out.json?.error, "INVALID_REQUEST");
  }
  // All three present: 201 as before.
  const ok = await callWeb(db, req("POST", "/api/orders", ORDER_BODY));
  assert.equal(ok.status, 201, ok.text);
});

test("m2.1: order page marks the three fields required; desk number stays optional", async () => {
  const db = seedDb();
  const page = await callWeb(db, req("GET", "/order"));
  assert.equal(page.status, 200);
  for (const id of ["customer_name", "contact", "requested_text"]) {
    assert.match(page.text, new RegExp(`id="${id}"[^>]*required`), `${id} needs the required attribute`);
  }
  assert.match(page.text, /称呼 <span class="req">\*<\/span>/);
  assert.match(page.text, /联系方式 <span class="req">\*<\/span>/);
  assert.match(page.text, /取餐 \/ 送达时间 <span class="req">\*<\/span>/);
  assert.match(page.text, /请填写称呼、联系方式和取餐 \/ 送达时间/);
  // Desk number is only filled for desk delivery — still not required.
  assert.ok(!/id="desk_no"[^>]*required/.test(page.text));
});

// --- FIX 3: confirm payment + payment-first flow ---------------------------

test("m2.1: pay endpoint — owner/staff confirm, second pay 409s, missing 404s", async () => {
  const db = seedDb();
  await placeOrder(db, UUID1);
  // No session: closed.
  const anon = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}));
  assert.equal(anon.status, 401);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const noCsrf = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, { cookie }));
  assert.equal(noCsrf.status, 403);
  // First confirmation: 200, pay_status confirmed.
  const paid = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, headers));
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json?.pay_status, "confirmed");
  // Second confirmation: 409.
  const again = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, headers));
  assert.equal(again.status, 409);
  assert.equal(again.json?.error, "PAY_STATUS");
  // Missing order: 404.
  const missing = await callAdmin(
    db,
    req("POST", "/api/admin/orders/123e4567-e89b-12d3-a456-426614174099/pay", {}, headers),
  );
  assert.equal(missing.status, 404);
  // Timeline records the confirmation.
  const events = await db.listOrderEvents(UUID1);
  assert.ok(events.some((e) => e.event === "pay_confirmed"), "timeline needs pay_confirmed");
});

test("m2.1: payment-first gate — created cannot start making until paid", async () => {
  const db = seedDb();
  await placeOrder(db, UUID1);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const blocked = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "preparing" }, headers),
  );
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json?.error, "PAYMENT_REQUIRED");
  assert.match(String(blocked.json?.message ?? ""), /请先确认支付/);
  // Cancel does NOT need payment: a second, still-unpaid order cancels fine.
  // (Customer cancel is gone 2026-12-04 — cancel is owner/staff only,
  // via the admin status move to cancelled.)
  const UUID2 = "123e4567-e89b-12d3-a456-426614174001";
  const second = await placeOrder(db, UUID2);
  assert.equal(second.status, 201, second.text);
  const cancelled = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID2}/status`, { to_status: "cancelled" }, headers),
  );
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json?.order_status, "cancelled");
  // After payment the gate opens.
  const paid = await callAdmin(db, req("POST", `/api/admin/orders/${UUID1}/pay`, {}, headers));
  assert.equal(paid.status, 200);
  const moved = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "preparing" }, headers),
  );
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json?.order_status, "preparing");
});

test("m2.1: detail page — pay button, disabled start, labels; list tags follow payment", async () => {
  const db = seedDb();
  await placeOrder(db, UUID1);
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie };
  // Created + unpaid: [确认支付] [开始制作 disabled] [取消订单] + hint + 未支付.
  const before = await callAdmin(db, new Request(`https://shop.test/admin/orders/${UUID1}`, { headers }));
  assert.equal(before.status, 200);
  assert.match(before.text, /data-pay>确认支付</);
  assert.match(before.text, /data-status="preparing" disabled>开始制作</);
  assert.match(before.text, /data-status="cancelled">取消订单</);
  assert.match(before.text, /请先确认支付后再开始制作/);
  assert.match(before.text, /未支付/);
  assert.ok(!before.text.includes(">unpaid<"), "raw pay_status must not leak to the page");
  // List tag: 待确认支付.
  const listBefore = await callAdmin(db, new Request("https://shop.test/admin", { headers }));
  assert.match(listBefore.text, /待确认支付/);
  // Pay (via the API), then the page changes: no pay button, start enabled, 已确认.
  const paid = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/pay`, {}, { cookie, "x-csrf-token": csrf }),
  );
  assert.equal(paid.status, 200);
  const after = await callAdmin(db, new Request(`https://shop.test/admin/orders/${UUID1}`, { headers }));
  assert.equal(after.status, 200);
  assert.ok(!after.text.includes("data-pay>确认支付<"), "pay button must disappear once paid");
  assert.match(after.text, /data-status="preparing">开始制作</);
  assert.match(after.text, /已确认/);
  assert.match(after.text, /确认支付/); // Timeline shows the confirmation event.
  const listAfter = await callAdmin(db, new Request("https://shop.test/admin", { headers }));
  assert.ok(listAfter.text.includes('<span class="tag unack">待制作</span>'));
  assert.ok(!listAfter.text.includes('<span class="tag unack">待确认支付</span>'));
  // Preparing: [可取餐] [取消订单], no pay button, no start button.
  const moved = await callAdmin(
    db,
    req("POST", `/api/admin/orders/${UUID1}/status`, { to_status: "preparing" }, { cookie, "x-csrf-token": csrf }),
  );
  assert.equal(moved.status, 200);
  const prep = await callAdmin(db, new Request(`https://shop.test/admin/orders/${UUID1}`, { headers }));
  assert.match(prep.text, /data-status="ready">可取餐</);
  assert.match(prep.text, /data-status="cancelled">取消订单</);
  assert.ok(!prep.text.includes("开始制作"));
});
