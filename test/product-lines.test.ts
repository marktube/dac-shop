// Product lines (0007, 2026-12-14): a first-class level above
// products. Covers the migration backfill on real SQL, line CRUD
// permissions (owner + manager, staff 403), product assignment with
// the series/category cache sync, delete-line ungrouping, storefront
// section rendering (empty line invisible, ungrouped last), the
// /api/menu shape, and the seed emission.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { D1ShopDb, MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import {
  RateLimiter,
  deriveCsrfToken,
  hashPassphrase,
} from "../adapters/web/auth.ts";
import {
  productLinesFromSeedMenu,
  productsFromSeedMenu,
  seedSql,
  settingsFromSeedBrand,
} from "../adapters/web/seed.ts";
import { SqliteD1, liveDb } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const NOW = Date.parse("2026-12-14T15:00:00+08:00");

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
  return new MemoryShopDb({
    settings: settingsFromSeedBrand(brand),
    products,
    productLines: productLinesFromSeedMenu(menu),
  });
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

interface CallResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
  headers: Headers;
}

async function callAdmin(db: MemoryShopDb, request: Request): Promise<CallResult> {
  const res = await handleAdminRequest(request, db, ENV, {
    now: () => NOW,
    limiter: new RateLimiter(),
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

async function callWeb(db: MemoryShopDb, request: Request): Promise<CallResult> {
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
}

function sessionFrom(res: CallResult): { cookie: string; csrf: string } {
  const m = /__Host-admin_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "");
  assert.ok(m, "expected an __Host-admin_session cookie");
  const token = decodeURIComponent(m[1] as string);
  return { cookie: `__Host-admin_session=${encodeURIComponent(token)}`, csrf: deriveCsrfToken(token) };
}

async function loginOwner(db: MemoryShopDb): Promise<{ cookie: string; csrf: string }> {
  const res = await callAdmin(
    db,
    new Request("https://shop.test/admin/login", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: "__Host-form_csrf=test-form-csrf-token-0123456789abcdef",
      },
      body: new URLSearchParams({ passphrase: PASSPHRASE, _csrf: "test-form-csrf-token-0123456789abcdef" }),
    }),
  );
  assert.equal(res.status, 302, res.text);
  return sessionFrom(res);
}

async function loginViaCode(
  db: MemoryShopDb,
  role: "staff" | "manager",
): Promise<{ cookie: string; csrf: string }> {
  const owner = await loginOwner(db);
  const issued = await callAdmin(
    db,
    req("POST", `/api/admin/${role}-codes`, {}, { cookie: owner.cookie, "x-csrf-token": owner.csrf }),
  );
  assert.equal(issued.status, 200, issued.text);
  const joined = await callAdmin(
    db,
    new Request(`https://shop.test/${role}/join`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: "__Host-form_csrf=test-form-csrf-token-0123456789abcdef",
      },
      body: new URLSearchParams({ code: String(issued.json?.code), _csrf: "test-form-csrf-token-0123456789abcdef" }),
    }),
  );
  assert.equal(joined.status, 302, joined.text);
  return sessionFrom(joined);
}

const headersOf = (s: { cookie: string; csrf: string }): Record<string, string> => ({
  cookie: s.cookie,
  "x-csrf-token": s.csrf,
});

// --- Migration backfill (real SQL) ----------------------------------------

test("product-lines: migration 0007 backfills lines from category/series", async () => {
  const raw = new DatabaseSync(":memory:");
  for (const m of [
    "0001_schema.sql",
    "0002_m2_ordering.sql",
    "0003_m2_3_i18n.sql",
    "0004_m6_ai.sql",
    "0005_m8_listed.sql",
    "0006_manager_role.sql",
  ]) {
    raw.exec(readFileSync(`${ROOT}migrations/${m}`, "utf8"));
  }
  const insert =
    "INSERT INTO products (product_id, name, price_amount, category, series, sort_order, updated_at) VALUES (?, ?, 1000, ?, ?, ?, 0)";
  raw.prepare(insert).run("a-drink", "甲饮", "alpha", "甲线", 30);
  raw.prepare(insert).run("b-drink", "乙饮", "alpha", "甲线", 10);
  raw.prepare(insert).run("c-drink", "丙饮", "beta", null, 5);
  raw.prepare(insert).run("d-drink", "丁饮", null, null, 1);
  raw.exec(readFileSync(`${ROOT}migrations/0007_product_lines.sql`, "utf8"));

  const db = new D1ShopDb(new SqliteD1(raw));
  const lines = await db.listProductLines();
  // Sorted by the earliest product in each category (beta 5 < alpha 10).
  assert.deepEqual(
    lines.map((l) => [l.line_id, l.name, l.sort_order]),
    [
      ["beta", "beta", 5],
      ["alpha", "甲线", 10],
    ],
  );
  const byId = Object.fromEntries((await db.listProducts()).map((p) => [p.product_id, p]));
  assert.equal(byId["a-drink"]?.line_id, "alpha");
  assert.equal(byId["b-drink"]?.line_id, "alpha");
  assert.equal(byId["c-drink"]?.line_id, "beta");
  assert.equal(byId["d-drink"]?.line_id, null, "uncategorised product stays ungrouped");
});

// --- Seed ------------------------------------------------------------------

test("product-lines: seed emits the four lines and products carry line_id", async () => {
  const menu = JSON.parse(readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"));
  const brand = JSON.parse(readFileSync(`${ROOT}examples/dac/brand.json`, "utf8"));
  const lines = productLinesFromSeedMenu(menu);
  assert.deepEqual(
    lines.map((l) => l.line_id),
    ["geisha-lab", "tea-milk-coffee", "inspiration-collab", "fruity-variable"],
  );
  assert.equal(lines[0]?.name, "瑰夏研究所");
  assert.equal(lines[0]?.name_en, "Geisha Lab");
  assert.equal(lines[0]?.description, null, "no invented descriptions for the existing lines");
  for (const p of productsFromSeedMenu(menu)) {
    assert.equal(p.line_id, p.category, `${p.product_id} line_id = series id`);
  }
  const sql = seedSql(brand, menu, NOW, "test");
  assert.equal((sql.match(/INSERT INTO product_lines/g) ?? []).length, 4);
  assert.ok(!sql.includes("brand.wechat_qr_image_key"), "seed must not carry the live QR key");
  // The generated scripts/seed.sql on disk matches the same shape.
  const onDisk = readFileSync(`${ROOT}scripts/seed.sql`, "utf8");
  assert.equal((onDisk.match(/INSERT INTO product_lines/g) ?? []).length, 4);
  assert.ok(!onDisk.includes("brand.wechat_qr_image_key"));

  // Real SQL: migrations + seed.sql -> lines present, products grouped.
  const db = liveDb();
  assert.equal((await db.listProductLines()).length, 4);
  const products = await db.listProducts();
  assert.ok(products.every((p) => p.line_id !== null), "every seeded product is in a line");
});

// --- CRUD permissions + validation -----------------------------------------

test("product-lines: manager can create/edit/delete lines; staff gets 403", async () => {
  const db = seedDb();
  const manager = await loginViaCode(db, "manager");
  const created = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/product-lines",
      { line_id: "new-line", name: "新线", description: "一条新线。", sort_order: 0 },
      headersOf(manager),
    ),
  );
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json?.name, "新线");
  const edited = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/product-lines",
      { line_id: "new-line", name: "新线改名", description: "改过了。", sort_order: 0 },
      headersOf(manager),
    ),
  );
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json?.name, "新线改名");
  const deleted = await callAdmin(
    db,
    req("POST", "/api/admin/product-lines/new-line/delete", {}, headersOf(manager)),
  );
  assert.equal(deleted.status, 200, deleted.text);
  assert.ok(!(await db.listProductLines()).some((l) => l.line_id === "new-line"));
  const deleteAgain = await callAdmin(
    db,
    req("POST", "/api/admin/product-lines/new-line/delete", {}, headersOf(manager)),
  );
  assert.equal(deleteAgain.status, 404);

  const staff = await loginViaCode(db, "staff");
  const staffCreate = await callAdmin(
    db,
    req("POST", "/api/admin/product-lines", { line_id: "x-line", name: "x" }, headersOf(staff)),
  );
  assert.equal(staffCreate.status, 403);
  const staffDelete = await callAdmin(
    db,
    req("POST", "/api/admin/product-lines/geisha-lab/delete", {}, headersOf(staff)),
  );
  assert.equal(staffDelete.status, 403);
});

test("product-lines: validation — slug, name, image_key, description cap", async () => {
  const db = seedDb();
  const owner = await loginOwner(db);
  const h = headersOf(owner);
  for (const body of [
    { line_id: "Bad ID!", name: "x" },
    { line_id: "ok-line", name: "  " },
    { line_id: "ok-line", name: "x", image_key: "https://evil.example/x.png" },
    { line_id: "ok-line", name: "x", description: "长".repeat(1001) },
  ]) {
    const res = await callAdmin(db, req("POST", "/api/admin/product-lines", body, h));
    assert.equal(res.status, 400, `${JSON.stringify(body).slice(0, 60)} -> ${res.text}`);
  }
  const ok = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/product-lines",
      { line_id: "ok-line", name: "好线", image_key: "images/abc123-banner.webp" },
      h,
    ),
  );
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json?.image_key, "images/abc123-banner.webp");
  // Absent image_key keeps the image; clear_image removes it.
  const kept = await callAdmin(
    db,
    req("POST", "/api/admin/product-lines", { line_id: "ok-line", name: "好线" }, h),
  );
  assert.equal(kept.json?.image_key, "images/abc123-banner.webp");
  const cleared = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/product-lines",
      { line_id: "ok-line", name: "好线", clear_image: true },
      h,
    ),
  );
  assert.equal(cleared.json?.image_key, null);
});

// --- Product assignment + cache sync ----------------------------------------

test("product-lines: product save syncs series/category from the line, ungrouped clears them", async () => {
  const db = seedDb();
  const manager = await loginViaCode(db, "manager");
  const h = headersOf(manager);
  await callAdmin(
    db,
    req("POST", "/api/admin/product-lines", { line_id: "qiyu-test", name: "启遇测试线" }, h),
  );
  // Client-sent series/category are ignored — the line wins.
  const created = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/products",
      {
        product_id: "line-drink",
        name: "线下饮品",
        price_amount: 1200,
        line_id: "qiyu-test",
        series: "伪造系列",
        category: "forged",
        option_groups: [],
        sort_order: 1,
      },
      h,
    ),
  );
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json?.line_id, "qiyu-test");
  let row = (await db.listProducts()).find((p) => p.product_id === "line-drink");
  assert.equal(row?.series, "启遇测试线");
  assert.equal(row?.category, "qiyu-test");

  // Absent line_id on update preserves the assignment.
  const edited = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/products/line-drink",
      { name: "线下饮品", price_amount: 1300, option_groups: [], sort_order: 1 },
      h,
    ),
  );
  assert.equal(edited.status, 200, edited.text);
  row = (await db.listProducts()).find((p) => p.product_id === "line-drink");
  assert.equal(row?.line_id, "qiyu-test", "absent line_id preserves the line");

  // Explicit null ungroups and clears the cache.
  const ungrouped = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/products/line-drink",
      { name: "线下饮品", price_amount: 1300, line_id: null, option_groups: [], sort_order: 1 },
      h,
    ),
  );
  assert.equal(ungrouped.status, 200, ungrouped.text);
  row = (await db.listProducts()).find((p) => p.product_id === "line-drink");
  assert.equal(row?.line_id, null);
  assert.equal(row?.series, null);
  assert.equal(row?.category, null);

  // Unknown line is rejected, product untouched.
  const bad = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/products/line-drink",
      { name: "线下饮品", price_amount: 1300, line_id: "no-such-line", option_groups: [], sort_order: 1 },
      h,
    ),
  );
  assert.equal(bad.status, 400);
});

test("product-lines: renaming a line refreshes the series cache on its products", async () => {
  const db = seedDb();
  const owner = await loginOwner(db);
  const renamed = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/product-lines",
      { line_id: "geisha-lab", name: "瑰夏研究所改名", name_en: "Geisha Lab", sort_order: 1 },
      headersOf(owner),
    ),
  );
  assert.equal(renamed.status, 200, renamed.text);
  const dirty = (await db.listProducts()).find((p) => p.product_id === "geisha-dirty");
  assert.equal(dirty?.series, "瑰夏研究所改名");
  assert.equal(dirty?.category, "geisha-lab");
});

// --- Delete line ------------------------------------------------------------

test("product-lines: deleting a line ungroups its products; they stay listed and orderable", async () => {
  const db = seedDb();
  const manager = await loginViaCode(db, "manager");
  const deleted = await callAdmin(
    db,
    req("POST", "/api/admin/product-lines/fruity-variable/delete", {}, headersOf(manager)),
  );
  assert.equal(deleted.status, 200, deleted.text);
  const banana = (await db.listProducts()).find((p) => p.product_id === "banana-latte");
  assert.equal(banana?.line_id, null);
  assert.equal(banana?.series, null);
  assert.equal(banana?.listed, 1, "product is not delisted with its line");

  const menu = await callWeb(db, req("GET", "/api/menu"));
  const ids = (menu.json?.products as { product_id: string }[]).map((p) => p.product_id);
  assert.ok(ids.includes("banana-latte"), "still on /api/menu");
  const orderPage = await callWeb(db, req("GET", "/order"));
  assert.ok(orderPage.text.includes('data-product-id="banana-latte"'), "still on /order");

  const placed = await callWeb(
    db,
    req("POST", "/api/orders", {
      order_uuid: "123e4567-e89b-42d3-a456-426614174099",
      lines: [{ product_id: "banana-latte", qty: 1, options: ["hot", "standard-sugar"] }],
      fulfillment_mode: "pickup",
      source: "direct",
      customer_name: "测试",
      contact: "13800138000",
      requested_text: "16:00",
      turnstileToken: "test-token",
    }),
  );
  assert.equal(placed.status, 201, placed.text);
});

// --- Storefront rendering ----------------------------------------------------

test("product-lines: sections render in sort order with description and image; empty line hidden; ungrouped last", async () => {
  const db = seedDb();
  const owner = await loginOwner(db);
  const h = headersOf(owner);
  // A described line that sorts first, plus an empty line.
  await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/product-lines",
      {
        line_id: "aaa-first",
        name: "首线",
        name_en: "First Line",
        description: "首线的介绍文字。",
        image_key: "images/first-banner.webp",
        sort_order: 0,
      },
      h,
    ),
  );
  await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/product-lines",
      { line_id: "empty-line", name: "空线", sort_order: 0 },
      h,
    ),
  );
  await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/products/banana-latte",
      {
        name: "香蕉拿铁",
        price_amount: 1400,
        line_id: "aaa-first",
        option_groups: [],
        sort_order: 401,
      },
      h,
    ),
  );
  // One ungrouped product.
  await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/products",
      {
        product_id: "loose-drink",
        name: "散装饮品",
        price_amount: 900,
        line_id: null,
        option_groups: [],
        sort_order: 1,
      },
      h,
    ),
  );

  for (const path of ["/?view=menu", "/order"]) {
    const page = await callWeb(db, req("GET", path));
    assert.equal(page.status, 200, path);
    assert.ok(page.text.includes("首线"), `${path}: line heading`);
    assert.ok(page.text.includes("首线的介绍文字。"), `${path}: line description`);
    assert.ok(
      page.text.includes('src="/assets/images/first-banner.webp"'),
      `${path}: line image`,
    );
    assert.ok(!page.text.includes("空线"), `${path}: empty line is invisible`);
    const firstIdx = page.text.indexOf("首线");
    const geishaIdx = page.text.indexOf("瑰夏研究所");
    const looseIdx = page.text.indexOf("散装饮品");
    assert.ok(firstIdx !== -1 && geishaIdx !== -1 && firstIdx < geishaIdx, `${path}: sort order`);
    assert.ok(page.text.includes("其他产品"), `${path}: ungrouped header`);
    assert.ok(looseIdx > geishaIdx, `${path}: ungrouped products last`);
  }

  // English: line name_en + Chinese description fallback (no description_en set).
  const en = await callWeb(db, req("GET", "/order?lang=en"));
  assert.ok(en.text.includes("First Line"), "English line name");
  assert.ok(en.text.includes("首线的介绍文字。"), "description falls back to Chinese");
  assert.ok(en.text.includes("More"), "English ungrouped header");

  // /api/menu: product_lines only for lines with listed products.
  const menu = await callWeb(db, req("GET", "/api/menu"));
  const apiLines = menu.json?.product_lines as { line_id: string; description: string | null }[];
  assert.ok(apiLines.some((l) => l.line_id === "aaa-first" && l.description === "首线的介绍文字。"));
  assert.ok(!apiLines.some((l) => l.line_id === "empty-line"), "empty line absent from API");
  const apiProducts = menu.json?.products as { product_id: string; line_id: string | null }[];
  assert.equal(apiProducts.find((p) => p.product_id === "banana-latte")?.line_id, "aaa-first");
  assert.equal(apiProducts.find((p) => p.product_id === "loose-drink")?.line_id, null);
});

test("product-lines: sold-out product inside a section keeps disabled controls", async () => {
  const db = seedDb();
  await db.setProductAvailable("banana-latte", 0, NOW);
  const page = await callWeb(db, req("GET", "/order"));
  const start = page.text.indexOf('data-product-id="banana-latte"');
  assert.ok(start !== -1);
  const card = page.text.slice(start, page.text.indexOf("</article>", start));
  assert.ok(card.includes("data-add disabled"), "add button disabled");
  assert.ok(card.includes("data-line-note disabled"), "note input disabled");
  assert.ok(page.text.includes("果味变量系列"), "section header still shows");
});

// --- Admin UI ----------------------------------------------------------------

test("product-lines: menu page shows the 产品线 section and line dropdowns", async () => {
  const db = seedDb();
  const manager = await loginViaCode(db, "manager");
  const page = await callAdmin(
    db,
    new Request("https://shop.test/manager", { headers: { cookie: manager.cookie } }),
  );
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.ok(page.text.includes("<h3>产品线</h3>"), "lines section heading");
  assert.ok(page.text.includes("新增产品线"), "add-line form");
  assert.ok(page.text.includes('data-line-form="geisha-lab"'), "existing line edit form");
  assert.ok(page.text.includes("不属于任何产品线"), "ungrouped dropdown option");
  assert.ok(page.text.includes('<select name="line_id">'), "product line dropdown");
  assert.ok(!page.text.includes('name="series"'), "series text input replaced by the dropdown");
  assert.ok(!page.text.includes('name="category"'), "category text input replaced by the dropdown");
});

// --- D1 path (real SQL) --------------------------------------------------------

test("product-lines: D1 upsert/delete round-trip on real SQL", async () => {
  const db = liveDb();
  const line = await db.upsertProductLine(
    {
      line_id: "d1-line",
      name: "D1 线",
      name_en: null,
      description: "真实 SQL。",
      description_en: null,
      image_key: null,
      sort_order: 0,
    },
    NOW,
  );
  assert.equal(line.name, "D1 线");
  const banana = (await db.listProducts()).find((p) => p.product_id === "banana-latte");
  assert.ok(banana);
  await db.upsertProduct(
    {
      product_id: banana.product_id,
      name: banana.name,
      name_en: banana.name_en,
      price_amount: banana.price_amount,
      category: "d1-line",
      series: "D1 线",
      line_id: "d1-line",
      badge: banana.badge,
      badge_en: banana.badge_en,
      tags: JSON.parse(banana.tags) as string[],
      tags_en: JSON.parse(banana.tags_en ?? "[]") as string[],
      description: banana.description,
      description_en: banana.description_en,
      option_groups: JSON.parse(banana.option_groups),
      image_key: banana.image_key,
      available: banana.available,
      listed: banana.listed,
      sort_order: banana.sort_order,
    },
    NOW,
  );
  assert.equal(
    (await db.listProducts()).find((p) => p.product_id === "banana-latte")?.line_id,
    "d1-line",
  );
  assert.equal(await db.deleteProductLine("d1-line", NOW), true);
  assert.equal(await db.deleteProductLine("d1-line", NOW), false, "second delete reports missing");
  const after = (await db.listProducts()).find((p) => p.product_id === "banana-latte");
  assert.equal(after?.line_id, null);
  assert.equal(after?.series, null);
});
