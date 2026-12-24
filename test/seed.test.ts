import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { productsFromSeedMenu, settingsFromSeedBrand, type SeedProduct } from "../adapters/web/seed.ts";

const ROOT = new URL("..", import.meta.url).pathname;

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(`${ROOT}migrations/0001_schema.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0002_m2_ordering.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0003_m2_3_i18n.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0004_m6_ai.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0005_m8_listed.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0006_manager_role.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0007_product_lines.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0008_announcements.sql`, "utf8"));
  return db;
}

test("seed: migrations 0001-0008 build 18 tables with the M2/M2.3 columns", () => {
  const db = freshDb();
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  assert.equal(tables.length, 18);
  const cols = (table: string): string[] =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  for (const col of ["name_en", "badge", "tags", "description", "description_en", "tags_en", "badge_en", "line_id"]) {
    assert.ok(cols("products").includes(col), `products missing ${col}`);
  }
  assert.ok(cols("order_items").includes("note"), "order_items missing note");
  assert.ok(cols("orders").includes("requested_text"), "orders missing requested_text");
  // The pickup-number guard survives the migration.
  const unique = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orders'")
    .get() as { sql: string };
  assert.match(unique.sql, /UNIQUE\(order_date, pickup_no\)/);
});

test("seed: DAC menu flattens to 9 validated products with per-drink constraints", () => {
  const menu = JSON.parse(readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"));
  const products = productsFromSeedMenu(menu);
  assert.equal(products.length, 9);
  assert.deepEqual(
    products.map((p) => p.product_id),
    [
      "geisha-sparkling-americano",
      "geisha-dirty",
      "geisha-village-latte",
      "geisha-citrus-latte",
      "chayanyuese-limited",
      "blue-bottle-latte",
      "percent-collab-latte",
      "orange-c-americano",
      "banana-latte",
    ],
  );
  const byId = Object.fromEntries(products.map((p) => [p.product_id, p]));
  const at = (id: string): SeedProduct => {
    const p = byId[id];
    assert.ok(p, `missing product ${id}`);
    return p;
  };
  // Prices are CNY fen (owner decision 2026-12-01: PR numbers taken as yuan).
  assert.equal(at("geisha-sparkling-americano").price_amount, 1800);
  assert.equal(at("orange-c-americano").price_amount, 1300);
  // Dirty: no ice group, sweetness fixed to no-sugar.
  const dirty = at("geisha-dirty");
  assert.deepEqual(
    dirty.option_groups.map((g) => g.id),
    ["temperature", "sweetness"],
  );
  const dirtySweet = dirty.option_groups[1];
  assert.ok(dirtySweet);
  assert.deepEqual(
    dirtySweet.options.map((o) => o.id),
    ["no-sugar"],
  );
  // Tea-collab and banana latte: no no-sugar option.
  for (const id of ["chayanyuese-limited", "banana-latte"]) {
    const sweet = at(id).option_groups.find((g) => g.id === "sweetness");
    assert.ok(sweet);
    assert.ok(!sweet.options.some((o) => o.id === "no-sugar"), `${id} must not offer no-sugar`);
  }
  // M2.1.3: one temperature group per product (hot / standard-ice /
  // less-ice); the old separate ice group ("冰量") is gone. Village latte
  // defaults to hot; sparkling defaults to standard-ice.
  const village = at("geisha-village-latte");
  assert.equal(village.option_groups.length, 2);
  assert.ok(!village.option_groups.some((g) => g.id === "ice"), "no separate ice group");
  const temp = village.option_groups.find((g) => g.id === "temperature");
  assert.ok(temp);
  assert.equal(temp.default_option_id, "hot");
  assert.deepEqual(
    temp.options.map((o) => o.id),
    ["hot", "standard-ice", "less-ice"],
  );
  assert.equal(at("geisha-sparkling-americano").option_groups[0]?.default_option_id, "standard-ice");
  assert.equal(at("orange-c-americano").option_groups[0]?.default_option_id, "hot");
  assert.deepEqual(
    at("geisha-dirty").option_groups[0]?.options.map((o) => o.id),
    ["standard-ice"],
  );
  // Badges and tags come through.
  assert.equal(dirty.badge, "招牌款");
  assert.deepEqual(dirty.tags, ["丝滑分层", "醇厚", "奶咖交融"]);
  // Series / category mapping.
  assert.equal(at("geisha-dirty").series, "瑰夏研究所");
  assert.equal(at("geisha-dirty").category, "geisha-lab");
  assert.equal(at("orange-c-americano").sort_order, 401);
});

test("seed: brand maps to settings (nulls skipped, finite default limits)", () => {
  const brand = JSON.parse(readFileSync(`${ROOT}examples/dac/brand.json`, "utf8"));
  const settings = settingsFromSeedBrand(brand);
  assert.equal(settings["brand.name"], "第一深情咖啡厅");
  assert.equal(settings["price.unit"], "CNY");
  assert.equal(settings["price.minor_unit"], "100");
  assert.equal(settings["fulfillment.modes"], '["pickup"]');
  assert.equal(settings["shop.timezone"], "Asia/Shanghai");
  // M2.2: opening hours + contact are set now (hours 9:00-17:00; the
  // contact channel is the Official Account, never a personal number).
  assert.equal(settings["shop.opening_hours"], "9:00-17:00");
  assert.equal(settings["shop.contact"], "微信公众号：第一深情咖啡厅");
  assert.equal(settings["shop.contact_en"], "WeChat Official Account: 第一深情咖啡厅");
  // M2.2: intro + team seed as settings (team = 15 members, full names).
  // M2.3: 陈业昕's 技术总监 removed (he kept 实习咖啡师 only, promoted
  // to 咖啡师 2026-12-16);
  // 杨扬 added as 供应链管理. M2.5: 刘彦超's two entries merged
  // into one (chairman + barista + developer); Muse gains 开发者 —
  // the count drops 12 -> 11. M2.7: 郑立勋 added as 蓝瓶咖啡豆特约赞助 —
  // the count goes back 11 -> 12. 2026-12-03: 刘欣欣 added as
  // 高级咖啡品鉴师 — the count goes 12 -> 13.
  assert.ok(settings["brand.intro"]?.includes("菠萝 × 风筝"));
  assert.ok(settings["brand.intro_en"]?.includes("pineapple x the kite"));
  assert.equal(settings["brand.hero_image_key"], "images/b9f90c3d87c4-brand_img_03.webp");
  // M2.12: desktop (landscape) hero image — served on >=900px via a
  // <picture> source; mobile keeps the portrait hero above.
  assert.equal(settings["brand.hero_image_key_desktop"], "images/5154ce3a52a5-hero-landscape.webp");
  // M2.7: "萃取魔法" content keys (Flair Go photo + intro, draft text).
  assert.equal(settings["brand.magic_title"], "萃取魔法");
  assert.equal(settings["brand.magic_title_en"], "Brewing Magic");
  assert.ok(settings["brand.magic_text"]?.includes("Flair Go 手动意式咖啡机"));
  assert.ok(settings["brand.magic_text_en"]?.includes("Flair Go manual espresso maker"));
  assert.equal(settings["brand.magic_image_key"], "images/292da2177840-flair-go.webp");
  const team = JSON.parse(settings["brand.team"] ?? "[]") as {
    name: string;
    roles: string[];
    roles_en?: string[];
    link?: string;
    referral_code?: string;
  }[];
  assert.equal(team.length, 15);
  assert.equal(team.find((m) => m.roles.includes("特聘拉花师"))?.name, "赵若男");
  assert.equal(team.find((m) => m.roles.includes("市场总监"))?.name, "蒋婷");
  assert.equal(team.find((m) => m.roles.includes("供应链管理"))?.name, "杨扬");
  assert.equal(team.find((m) => m.roles.includes("蓝瓶咖啡豆特约赞助"))?.name, "郑立勋");
  assert.equal(team.find((m) => m.roles.includes("高级咖啡品鉴师"))?.name, "刘欣欣");
  assert.ok(!team.some((m) => m.roles.includes("技术总监")), "no CTO role on the public page");
  assert.ok(
    !team.some((m) => m.roles.some((r) => r.includes("师傅"))),
    "no 师傅 suffix on the latte-artist title",
  );
  // M2.6: only Muse carries a link + referral code, verbatim as supplied.
  const museMember = team.find((m) => m.name === "Muse");
  assert.equal(museMember?.link, "https://muse.ai/join");
  assert.equal(museMember?.referral_code, "A5NL5O");
  assert.equal(
    team.filter((m) => m.link !== undefined).length,
    1,
    "no other member has a link",
  );
  // M2.5: 刘彦超 appears exactly once, carrying all three roles.
  const lyc = team.filter((m) => m.name === "刘彦超");
  assert.equal(lyc.length, 1, "刘彦超 merged into a single entry");
  assert.deepEqual(lyc[0]?.roles, ["董事长", "咖啡师", "开发者"]);
  assert.deepEqual(lyc[0]?.roles_en, ["Chairman", "Barista", "Developer"]);
  // M2.5: Muse carries board secretary + developer.
  const muse = team.find((m) => m.name === "Muse");
  assert.deepEqual(muse?.roles, ["董秘", "开发者"]);
  assert.deepEqual(muse?.roles_en, ["Board Secretary", "Developer"]);
  // M2.7: 钱晨 gains 市场部经理 + 开发者 (distinct from 蒋婷's 市场总监）.
  const qc = team.find((m) => m.name === "钱晨");
  assert.deepEqual(qc?.roles, ["产品经理兼HR", "市场部经理", "开发者"]);
  assert.deepEqual(qc?.roles_en, ["Product Manager & HR", "Marketing Manager", "Developer"]);
  // M2.4: the 初号机 alias is gone from the seed team entirely.
  assert.ok(!team.some((m) => "note" in m), "no alias note in the seed team");
  // Finite default peak limits ship in the seed (2026-12-24 audit);
  // the owner can raise or clear them in admin settings.
  assert.equal(settings["limits.max_open_orders"], "20");
  assert.equal(settings["limits.max_orders_per_min"], "10");
});

test("seed: generated seed.sql applies and matches a fresh regeneration", () => {
  const committed = readFileSync(`${ROOT}scripts/seed.sql`, "utf8");
  const fresh = execFileSync("node", [`${ROOT}scripts/make-seed-sql.mjs`], { encoding: "utf8" });
  // updated_at is Date.now() at generation time — normalise before comparing.
  const norm = (s: string): string => s.replace(/\d{13}/g, "TS");
  assert.equal(norm(committed), norm(fresh), "scripts/seed.sql is stale — run npm run seed:sql");

  const db = freshDb();
  db.exec(committed);
  const productCount = db.prepare("SELECT COUNT(*) AS n FROM products").get() as { n: number };
  assert.equal(productCount.n, 9);
  const settingCount = db.prepare("SELECT COUNT(*) AS n FROM settings").get() as { n: number };
  assert.equal(settingCount.n, 42); // 39 (2026-12-23) + 2 default limits keys + enforce_opening_hours (2026-12-24 audit).
  const dirty = db
    .prepare("SELECT option_groups FROM products WHERE product_id = 'geisha-dirty'")
    .get() as { option_groups: string };
  const groups = JSON.parse(dirty.option_groups) as { id: string }[];
  assert.deepEqual(
    groups.map((g) => g.id),
    ["temperature", "sweetness"],
  );
  // Re-running the seed is an upsert, not a duplicate.
  db.exec(committed);
  const again = db.prepare("SELECT COUNT(*) AS n FROM products").get() as { n: number };
  assert.equal(again.n, 9);
});
