// M2.3: single-screen showcase / (SEM-style, click-to-switch views) +
// bilingual storefront (?lang=en). Ordering lives ONLY on /order now —
// / has no cart, no checkout form and no order-submission JS.
// The order API contract is unchanged — the English order form still
// submits the same POST /api/orders body and gets a 201.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import {
  productLinesFromSeedMenu,
  productsFromSeedMenu,
  seriesNamesEnFromSeedMenu,
  settingsFromSeedBrand,
} from "../adapters/web/seed.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const NOW = Date.parse("2026-12-02T10:00:00+08:00");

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
  const settings = settingsFromSeedBrand(brand);
  settings["menu.series_en"] = JSON.stringify(seriesNamesEnFromSeedMenu(menu));
  return new MemoryShopDb({ settings, products, productLines: productLinesFromSeedMenu(menu) });
}

function req(method: string, path: string, body?: unknown): Request {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json" },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`https://shop.test${path}`, init);
}

async function get(db: MemoryShopDb, path: string): Promise<{ status: number; text: string }> {
  const res = await handleWebRequest(req("GET", path), db, { now: () => NOW });
  return { status: res.status, text: await res.text() };
}

const TEAM_NAMES = ["刘彦超", "周怀康", "李茜茜", "陈业昕", "赵若男", "钱晨", "蒋婷", "张凯瑞", "吴雯玥", "杨扬", "郑立勋", "刘欣欣", "张般若", "Muse"];

test("showcase: / defaults to Chinese, hero + intro + team + menu views, no ordering", async () => {
  const db = seedDb();
  const out = await get(db, "/");
  assert.equal(out.status, 200);
  assert.match(out.text, /<html lang="zh-CN">/);
  // Single-screen shell: showcase wrapper, header with logo + nav.
  assert.ok(out.text.includes('class="showcase"'), "showcase wrapper");
  assert.ok(out.text.includes("第一深情咖啡厅"), "shop Chinese name in the header");
  assert.ok(out.text.includes("Deepest Affection Café"), "shop English name in the header");
  for (const label of ["首页", "关于我们", "菜单", "去点单"]) {
    assert.ok(out.text.includes(label), `missing nav label: ${label}`);
  }
  // The heading above the team list is 团队-家人们, distinct from the
  // nav label 关于我们.
  assert.ok(out.text.includes("<h2>团队-家人们</h2>"), "team view heading is 团队-家人们");
  // Hero image from R2, with the intro overlaid on it.
  assert.ok(out.text.includes('src="/assets/images/b9f90c3d87c4-brand_img_03.webp"'), "hero image");
  // M2.12: desktop gets the landscape hero via a <picture> source
  // (>=900px); the portrait image stays the <img> fallback for mobile.
  assert.ok(out.text.includes('<picture><source media="(min-width: 900px)" srcset="/assets/images/5154ce3a52a5-hero-landscape.webp">'), "desktop landscape hero source");
  assert.ok(out.text.includes("显著提神，P &lt; 0.01"), "tagline headline (HTML-escaped)");
  assert.ok(out.text.includes("菠萝 × 风筝"), "intro copy");
  assert.ok(out.text.includes("启迪科技大厦 16 楼"), "address");
  assert.ok(out.text.includes("9:00-17:00"), "opening hours");
  assert.ok(out.text.includes("微信公众号：第一深情咖啡厅"), "contact is the Official Account");
  assert.ok(!out.text.includes("13800000000"), "no personal phone number on the page");
  // Team: 12 members, both corrections applied (no CTO; 杨扬 is the bean supplier).
  // Two-character names render with an ideographic-space placeholder
  // (U+3000) between the characters, so they align with three-character
  // names — strip it here to check the real names, then assert the
  // placeholder itself below.
  const teamText = out.text.replace(/　/g, "");
  for (const name of TEAM_NAMES) {
    assert.ok(teamText.includes(name), `team missing ${name}`);
  }
  for (const padded of ["钱　晨", "蒋　婷", "杨　扬"]) {
    assert.ok(out.text.includes(padded), `two-char name padded: ${padded}`);
  }
  assert.ok(out.text.includes("特聘拉花师"), "latte-artist title");
  assert.ok(!out.text.includes("拉花师傅"), "no 师傅 suffix anywhere");
  assert.ok(!out.text.includes("亭子"), "nickname 亭子 is not on the public page");
  assert.ok(out.text.includes("咖啡豆供应商"), "bean supplier role");
  assert.ok(!out.text.includes("技术总监"), "no CTO role on the public page");
  assert.ok(!out.text.includes("Chief Technology Officer"), "no CTO role in English either");
  // M2.5: 刘彦超's two entries merged into one (chairman + barista +
  // developer); 陈业昕 only one now (intern).
  assert.equal((out.text.match(/刘彦超/g) ?? []).length, 1, "刘彦超 appears exactly once");
  assert.ok(out.text.includes("董事长 · 咖啡师 · 开发者"), "刘彦超 carries all three roles");
  assert.ok(out.text.includes("董秘 · 开发者"), "Muse carries board secretary + developer");
  assert.equal((out.text.match(/陈业昕/g) ?? []).length, 1, "陈业昕 appears once (intern only)");
  assert.ok(!out.text.includes("初号机"), "no 初号机 alias on the team page (M2.4)");
  // Menu view is present (read-only display): names, prices, descriptions.
  assert.ok(out.text.includes("浅烘瑰夏气泡冰美式"), "drink name in the menu view");
  assert.ok(out.text.includes("¥18.00"), "drink price in the menu view");
  // NO ordering anywhere on /: no checkout form, no add buttons, no cart, no order JS.
  assert.ok(!out.text.includes('id="checkout-form"'), "no checkout form on /");
  assert.ok(!out.text.includes('id="customer_name"'), "no name field on /");
  assert.ok(!out.text.includes("data-add"), "no add-to-order buttons on /");
  assert.ok(!out.text.includes('id="cart"'), "no cart on /");
  assert.ok(!out.text.includes("checkout-form"), "no checkout JS on /");
  assert.ok(!out.text.includes("/api/orders"), "no order submission on /");
  // The order CTA goes to /order.
  assert.ok(out.text.includes('href="/order"'), "order CTA links to /order");
  // Toggle links to the same page in English; the intro view is the default (no-JS safe).
  assert.ok(out.text.includes('href="/?lang=en"'), "toggle to English");
  assert.ok(out.text.includes(">EN<"), "toggle label");
  assert.ok(out.text.includes('id="view-intro"'), "intro view present");
  assert.ok(out.text.includes('id="view-team" hidden'), "team view hidden by default");
  assert.ok(out.text.includes('id="view-menu" hidden'), "menu view hidden by default");
});

test("showcase: /?lang=en renders the English showcase", async () => {
  const db = seedDb();
  const out = await get(db, "/?lang=en");
  assert.equal(out.status, 200);
  assert.match(out.text, /<html lang="en">/);
  for (const s of [
    "Home", "About Us", "Menu", "Order now", "About the Café",
    "Team — Family",
    "Noticeably uplifting, P &lt; 0.01", "Opening hours",
    "Geisha Lab", "Light-Roast Geisha Sparkling Iced Americano",
    "Chairman", "Guest Latte Artist", "Marketing Director",
    "Board Secretary", "Qiyu Product Line Lead", "Coffee Bean Supplier",
    "WeChat Official Account: 第一深情咖啡厅",
  ]) {
    assert.ok(out.text.includes(s), `missing en string: ${s}`);
  }
  // Personal names stay in their original characters in both languages
  // (two-character names carry the U+3000 placeholder here too).
  const enTeamText = out.text.replace(/　/g, "");
  for (const name of TEAM_NAMES) {
    assert.ok(enTeamText.includes(name), `team missing ${name} on the English page`);
  }
  assert.ok(out.text.includes("9:00-17:00"), "hours on the English page");
  assert.ok(!out.text.includes("拉花师傅"), "no 师傅 suffix on the English page");
  assert.ok(!out.text.includes("技术总监"), "no CTO on the English page");
  // No ordering on the English showcase either; toggle back to Chinese.
  assert.ok(!out.text.includes('id="checkout-form"'), "no checkout form on the English showcase");
  assert.ok(out.text.includes('href="/?lang=zh"'), "toggle to Chinese");
  assert.ok(out.text.includes(">中文<"), "toggle label");
  assert.ok(out.text.includes('href="/order?lang=en"'), "order CTA preserves English");
});

test("showcase: ?view=team and ?view=menu open that view initially", async () => {
  const db = seedDb();
  const team = await get(db, "/?view=team");
  assert.equal(team.status, 200);
  assert.ok(team.text.includes('id="view-team"'), "team view present");
  assert.ok(!team.text.includes('id="view-team" hidden'), "team view visible");
  assert.ok(team.text.includes('id="view-intro" hidden'), "intro view hidden");
  assert.ok(team.text.includes('showcase-header solid'), "header solid on the team view");
  assert.ok(team.text.includes('href="/?lang=en&amp;view=team"'), "toggle preserves the team view");

  const menu = await get(db, "/?view=menu");
  assert.equal(menu.status, 200);
  assert.ok(menu.text.includes('id="view-menu"'), "menu view present");
  assert.ok(!menu.text.includes('id="view-menu" hidden'), "menu view visible");
  assert.ok(menu.text.includes('href="/?lang=en&amp;view=menu"'), "toggle preserves the menu view");

  const bogus = await get(db, "/?view=bogus");
  assert.equal(bogus.status, 200);
  assert.ok(!bogus.text.includes('id="view-intro" hidden'), "unknown view falls back to intro");
});

test("showcase: ?view=magic renders the Flair Go photo and intro (M2.7)", async () => {
  const db = seedDb();
  const out = await get(db, "/");
  assert.equal(out.status, 200);
  // Nav order: 首页 / 关于我们 / 萃取魔法 / 新闻 / 菜单.
  const navOrder = [...out.text.matchAll(/data-view-btn="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(navOrder, ["intro", "team", "magic", "news", "menu"]);

  const magic = await get(db, "/?view=magic");
  assert.equal(magic.status, 200);
  assert.ok(magic.text.includes('id="view-magic"'), "magic view present");
  assert.ok(!magic.text.includes('id="view-magic" hidden'), "magic view visible");
  assert.ok(magic.text.includes('id="view-intro" hidden'), "intro view hidden");
  assert.ok(
    magic.text.includes('src="/assets/images/292da2177840-flair-go.webp"'),
    "Flair Go photo from R2",
  );
  assert.ok(magic.text.includes("萃取魔法"), "magic title");
  assert.ok(magic.text.includes("Flair Go 手动意式咖啡机"), "magic intro");
  assert.ok(magic.text.includes('href="/?lang=en&amp;view=magic"'), "toggle preserves the magic view");

  const en = await get(db, "/?view=magic&lang=en");
  assert.equal(en.status, 200);
  assert.ok(en.text.includes("Brewing Magic"), "en magic title");
  assert.ok(en.text.includes("Flair Go manual espresso maker"), "en magic intro");
  assert.ok(
    en.text.includes('src="/assets/images/292da2177840-flair-go.webp"'),
    "same photo in English",
  );
});

test("showcase: /order is still the full ordering page in both languages", async () => {
  const db = seedDb();
  const zh = await get(db, "/order");
  assert.equal(zh.status, 200);
  assert.ok(zh.text.includes("加入点单"), "zh order form");
  assert.ok(zh.text.includes('href="/order?lang=en"'), "toggle preserves /order path");
  assert.ok(zh.text.includes('id="checkout-form"'), "checkout form present");
  assert.ok(zh.text.includes('id="customer_name"'), "name field present");
  // M2.9: checkout identity controls — name capped at 20 chars, contact
  // is an 11-digit mobile, time is a minute-precision time picker.
  assert.ok(zh.text.includes('id="customer_name" maxlength="20"'), "name capped at 20 chars");
  assert.ok(zh.text.includes('id="contact" maxlength="11"'), "contact capped at 11 digits");
  assert.ok(zh.text.includes('id="contact" maxlength="11" inputmode="numeric"'), "contact uses a numeric keyboard");
  assert.ok(zh.text.includes('<input type="time" id="requested_text"'), "time is a time picker, not free text");
  assert.ok(!zh.text.includes('id="requested_text" maxlength="100"'), "no free-text time field");
  assert.ok(zh.text.includes("11 位手机号"), "contact placeholder names the mobile rule");
  assert.ok(zh.text.includes("购物车还是空的"), "zh cart script");

  const en = await get(db, "/order?lang=en");
  assert.equal(en.status, 200);
  assert.ok(en.text.includes("Add to order"), "en order form");
  assert.ok(en.text.includes("Place order"), "en submit button");
  assert.ok(en.text.includes('href="/order?lang=zh"'), "toggle back to Chinese");
  assert.ok(en.text.includes('id="checkout-form"'), "checkout form present in English");
  assert.ok(en.text.includes("Your cart is empty"), "en cart script");
});

test("showcase: unknown ?lang= falls back to Chinese", async () => {
  const db = seedDb();
  const out = await get(db, "/?lang=fr");
  assert.equal(out.status, 200);
  assert.ok(out.text.includes("首页"), "fallback is Chinese");
  assert.ok(!out.text.includes(">Home<"), "no English nav on fallback");
});

test("showcase: the English order form still submits (API contract unchanged)", async () => {
  const db = seedDb();
  const en = await get(db, "/order?lang=en");
  assert.equal(en.status, 200);
  const res = await handleWebRequest(
    req("POST", "/api/orders", {
      order_uuid: "123e4567-e89b-12d3-a456-426614174001",
      lines: [
        { product_id: "geisha-sparkling-americano", qty: 1, options: ["standard-ice", "no-sugar"] },
      ],
      fulfillment_mode: "pickup",
      source: "direct",
      customer_name: "Alex",
      contact: "13800000000",
      requested_text: "15:30",
      // M2.10: Turnstile token (the stub verifier below accepts it).
      turnstileToken: "test-token",
    }),
    db,
    {
      now: () => NOW,
      turnstileSecret: "test-secret",
      turnstileVerify: async () => true,
    },
  );
  assert.equal(res.status, 201);
  const body = (await res.json()) as { pickup_no: string; lookup_url: string };
  assert.equal(body.pickup_no, "001");
  assert.ok(body.lookup_url.startsWith("/o/"), "lookup url returned");
});

test("showcase: series English names come from the seed (no hardcoded map)", async () => {
  const db = seedDb();
  const en = await get(db, "/?lang=en");
  for (const name of ["Geisha Lab", "Tea-Milk Coffee Series", "Inspiration Collaboration Series", "Fruity Variable Series"]) {
    assert.ok(en.text.includes(name), `missing series heading: ${name}`);
  }
  // Product-line headings (0007): line.name_en wins; without it the
  // legacy menu.series_en setting still supplies the English name;
  // with neither, the heading falls back to Chinese.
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
  const linesNoEn = productLinesFromSeedMenu(menu).map((l) => ({ ...l, name_en: null }));
  const legacySettings = settingsFromSeedBrand(brand);
  legacySettings["menu.series_en"] = JSON.stringify(seriesNamesEnFromSeedMenu(menu));
  const dbLegacy = new MemoryShopDb({ settings: legacySettings, products, productLines: linesNoEn });
  const legacy = await get(dbLegacy, "/?lang=en");
  assert.equal(legacy.status, 200);
  assert.ok(legacy.text.includes("Geisha Lab"), "legacy menu.series_en supplies the English heading");
  const dbNoSeries = new MemoryShopDb({
    settings: settingsFromSeedBrand(brand),
    products,
    productLines: linesNoEn,
  });
  const fallback = await get(dbNoSeries, "/?lang=en");
  assert.equal(fallback.status, 200);
  assert.ok(fallback.text.includes("瑰夏研究所"), "line heading falls back to Chinese");
});

test("i18n: ?lang=en renders English descriptions/tags/badges, no Chinese description remains", async () => {
  const db = seedDb();
  const menu = JSON.parse(readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"));
  const zhDescriptions: string[] = [];
  const zhBadges = new Set<string>();
  const zhTagsJoined: string[] = [];
  for (const series of menu.series) {
    for (const p of series.products) {
      zhDescriptions.push(p.description);
      if (p.badge) zhBadges.add(p.badge);
      // Tags render as one " · "-joined string; check the whole string so a
      // tag that is also a substring of a drink name (e.g. 中烘 in 中烘瑰夏
      // Dirty, shown as the secondary name) does not false-positive.
      if (p.tags?.length > 0) zhTagsJoined.push(p.tags.join(" · "));
    }
  }
  for (const path of ["/?lang=en", "/order?lang=en"]) {
    const out = await get(db, path);
    assert.equal(out.status, 200, path);
    // Two drinks, English description + badge + tags (HTML-escaped: & -> &amp;).
    assert.ok(
      out.text.includes("Light-roast Geisha&#39;s bright floral-fruity notes") ||
        out.text.includes("Light-roast Geisha's bright floral-fruity notes"),
      `${path}: sparkling English description`,
    );
    assert.ok(out.text.includes("Floral &amp; fruity"), `${path}: sparkling English tag`);
    assert.ok(out.text.includes("Medium-roast Geisha brings a steadier sweetness"), `${path}: dirty English description`);
    assert.ok(out.text.includes("Silky layers"), `${path}: dirty English tag`);
    assert.ok(out.text.includes("Milk &amp; coffee in harmony"), `${path}: dirty English tag`);
    assert.ok(out.text.includes("Signature"), `${path}: English badge`);
    assert.ok(out.text.includes("Everyday favourite"), `${path}: village English badge`);
    // No Chinese description, badge or tag string remains on the English page.
    // Badges render inside <span class="badge">…</span>; check that form so a
    // badge that is also part of a drink name (限定款 in 茶颜悦色联名限定款,
    // shown as the secondary name) does not false-positive.
    for (const desc of zhDescriptions) {
      assert.ok(!out.text.includes(desc), `${path}: Chinese description leaked: ${desc}`);
    }
    for (const badge of zhBadges) {
      assert.ok(!out.text.includes(`<span class="badge">${badge}</span>`), `${path}: Chinese badge leaked: ${badge}`);
    }
    for (const tags of zhTagsJoined) {
      assert.ok(!out.text.includes(tags), `${path}: Chinese tags leaked: ${tags}`);
    }
  }
});

test("i18n: ?lang=en falls back to Chinese when a product has no _en fields", async () => {
  const db = seedDb();
  const fallbackProduct: ProductRow = {
    product_id: "fallback-drink",
    name: "测试饮品",
    name_en: "Fallback Drink",
    price_amount: 1500,
    category: "geisha-lab",
    series: "瑰夏研究所",
    line_id: "geisha-lab",
    badge: "招牌款",
    badge_en: null,
    tags: JSON.stringify(["花果香"]),
    tags_en: JSON.stringify([]),
    description: "这是一杯没有英文描述的测试饮品。",
    description_en: null,
    option_groups: JSON.stringify([]),
    image_key: null,
    available: 1,
    listed: 1,
    sort_order: 999,
  };
  await db.upsertProduct(
    {
      product_id: fallbackProduct.product_id,
      name: fallbackProduct.name,
      name_en: fallbackProduct.name_en,
      price_amount: fallbackProduct.price_amount,
      category: fallbackProduct.category,
      series: fallbackProduct.series,
      line_id: fallbackProduct.line_id,
      badge: fallbackProduct.badge,
      badge_en: null,
      tags: ["花果香"],
      tags_en: [],
      description: fallbackProduct.description,
      description_en: null,
      option_groups: [],
      image_key: null,
      available: 1,
      listed: 1,
      sort_order: 999,
    },
    NOW,
  );
  const out = await get(db, "/?lang=en");
  assert.equal(out.status, 200);
  assert.ok(out.text.includes("这是一杯没有英文描述的测试饮品。"), "Chinese description used as fallback");
  assert.ok(out.text.includes("花果香"), "Chinese tag used as fallback");
  assert.ok(out.text.includes("招牌款"), "Chinese badge used as fallback");
});

test("i18n: ?lang=en shows no grey Chinese drink name (M2.4)", async () => {
  const db = seedDb();
  // All 9 Chinese drink names, exactly as in menu.json.
  const zhNames = [
    "浅烘瑰夏气泡冰美式", "中烘瑰夏 Dirty", "瑰夏村庄拿铁",
    "白花柑橘瑰夏拿铁", "茶颜悦色联名限定款", "蓝瓶子灵感拿铁",
    "% 联名拿铁", "橙 C 美式", "香蕉拿铁",
  ];
  for (const path of ["/?lang=en", "/order?lang=en"]) {
    const out = await get(db, path);
    assert.equal(out.status, 200, path);
    // Strip <script> blocks: /order embeds the Chinese names in the
    // menu-data JSON (cart fallback), which is data, not visible text.
    const visible = out.text.replace(/<script[\s\S]*?<\/script>/g, "");
    for (const name of zhNames) {
      assert.ok(!visible.includes(name), `${path}: Chinese drink name leaked: ${name}`);
    }
    assert.ok(visible.includes("Geisha Village Latte"), `${path}: English drink name shown`);
  }
  // The Chinese page keeps the grey English name under the Chinese name.
  const zh = await get(db, "/");
  assert.ok(
    zh.text.includes("Light-Roast Geisha Sparkling Iced Americano"),
    "zh showcase keeps the English secondary name",
  );
  const zhOrder = await get(db, "/order");
  assert.ok(
    zhOrder.text.includes("Light-Roast Geisha Sparkling Iced Americano"),
    "zh order page keeps the English secondary name",
  );
});

test("team: no 初号机 alias; name and role are separate blocks (M2.4)", async () => {
  const db = seedDb();
  const out = await get(db, "/?view=team");
  assert.equal(out.status, 200);
  assert.ok(!out.text.includes("初号机"), "no 初号机 alias anywhere");
  assert.ok(!out.text.includes("刘彦超（"), "no parenthetical alias on the chairman");
  // Name and roles are stacked blocks, not "name — role" inline.
  assert.ok(out.text.includes("<strong>刘彦超</strong>"), "chairman name in its own block");
  assert.ok(
    out.text.includes('<span class="role">董事长 · 咖啡师 · 开发者</span>'),
    "all three roles in the role block (M2.5)",
  );
  assert.ok(
    out.text.includes('<span class="role">董秘 · 开发者</span>'),
    "Muse roles in the role block (M2.5)",
  );
  const en = await get(db, "/?view=team&lang=en");
  assert.equal(en.status, 200);
  assert.ok(
    en.text.includes('<span class="role">Chairman · Barista · Developer</span>'),
    "English roles in the role block (M2.5)",
  );
  assert.ok(
    en.text.includes('<span class="role">Board Secretary · Developer</span>'),
    "Muse English roles in the role block (M2.5)",
  );
  assert.ok(!en.text.includes("初号机"), "no alias on the English team page either");
});

test("team: Muse's name links to the referral URL and shows the code (M2.6)", async () => {
  const db = seedDb();
  const out = await get(db, "/?view=team");
  assert.equal(out.status, 200);
  // Exact URL, verbatim — no query string or code appended.
  assert.ok(
    out.text.includes('<strong><a href="https://muse.ai/join">Muse</a></strong>'),
    "Muse's name links to exactly https://muse.ai/join",
  );
  assert.ok(
    out.text.includes('<span class="referral">推荐码 A5NL5O</span>'),
    "referral code shown on the Chinese team page",
  );
  // No other member's name is wrapped in a link.
  const links = [...out.text.matchAll(/<strong><a href="[^"]+">([^<]+)<\/a><\/strong>/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(links, ["Muse"], "only Muse's name is a link");
  const en = await get(db, "/?view=team&lang=en");
  assert.equal(en.status, 200);
  assert.ok(
    en.text.includes('<strong><a href="https://muse.ai/join">Muse</a></strong>'),
    "Muse's name links to the same URL on the English page",
  );
  assert.ok(
    en.text.includes('<span class="referral">Referral code A5NL5O</span>'),
    "referral code shown on the English team page",
  );
});

test("responsive: showcase CSS has mobile + desktop breakpoints and nav spacing (M2.4)", async () => {
  const src = readFileSync(`${ROOT}adapters/web/render.ts`, "utf8");
  assert.ok(src.includes("@media (max-width:560px)"), "mobile breakpoint");
  assert.ok(src.includes("@media (max-width:400px)"), "narrow-phone breakpoint");
  assert.ok(src.includes("@media (min-width:900px)"), "desktop breakpoint");
  assert.ok(src.includes("flex-wrap:wrap"), "header wraps on mobile");
  assert.ok(src.includes("padding-top:112px"), "panel clears the two-row mobile header");
  assert.ok(src.includes(".menu-row>div{min-width:0}"), "menu rows shrink without overflow");
  assert.ok(src.includes("grid-template-columns:1fr 1fr"), "team is a two-column grid");
  // Nav spacing: 6px flex gap + 14px margin on the order CTA = 20px
  // between "去点单" and the language toggle.
  assert.ok(src.includes(".showcase-nav{display:flex;align-items:center;gap:6px"), "nav gap");
  assert.ok(src.includes("margin-right:14px"), "order CTA spaced from the lang toggle");
});

test("hero: desktop anchors the portrait image to the top; copy text is readable over the photo (M2.11)", async () => {
  const src = readFileSync(`${ROOT}adapters/web/render.ts`, "utf8");
  // The hero photo is portrait (1122x1402, 4:5). On a landscape desktop
  // viewport object-fit:cover + object-position:center crops the top
  // AND the bottom, so the top half of the photo was invisible. The
  // desktop breakpoint anchors it to the top; mobile keeps center
  // (a portrait viewport shows the full height).
  const desktop = src.split("@media (min-width:900px)")[1];
  assert.ok(desktop, "desktop media query present");
  assert.ok(desktop.includes(".hero-media img{object-position:center top}"), "desktop hero anchored to top");
  assert.ok(src.includes(".hero-media img{width:100%;height:100%;object-fit:cover;object-position:center"), "mobile hero stays centered");
  // Readability: every hero-copy text element carries a text shadow,
  // and the scrim no longer has a fully transparent middle band — it
  // holds a mid-tone floor and ramps to a darker bottom where the
  // copy sits. The header gradient is deeper too.
  for (const sel of [".hero-copy .eyebrow{", ".hero-copy .slogan{", ".hero-copy .story{", ".hero-copy .intro-p{", ".hero-copy .meta{"]) {
    const rule = src.split(sel)[1]?.split('"}')[0] ?? "";
    assert.ok(rule.includes("text-shadow:0 1px 6px rgba(0,0,0,.6)"), `text shadow on ${sel}`);
  }
  assert.ok(src.includes("rgba(0,0,0,.78) 100%)"), "scrim bottom is darker");
  assert.ok(!src.includes("rgba(0,0,0,0) 22%,rgba(0,0,0,0) 42%"), "no transparent middle band in the scrim");
  assert.ok(src.includes("rgba(0,0,0,.65),rgba(0,0,0,.25) 70%"), "header gradient is deeper");
});

test("hero: desktop intro copy sits at the bottom-left, not centred (M2.13)", async () => {
  const src = readFileSync(`${ROOT}adapters/web/render.ts`, "utf8");
  // The centred 760px column sat over the coffee cup on the landscape
  // desktop hero. On desktop the copy is now anchored to the bottom-left
  // (left:32px, aligned with the header brand), no auto margin — and
  // narrow (26% of the viewport) so its right edge clears the cup,
  // which starts at ~30% of the width.
  const desktop = src.split("@media (min-width:900px)")[1];
  assert.ok(desktop, "desktop media query present");
  assert.ok(desktop.includes(".hero-copy{max-width:26%;left:32px;right:auto;margin:0}"), "desktop hero copy is bottom-left and narrow");
  assert.ok(!desktop.includes(".hero-copy{max-width:760px;margin:0 auto}"), "desktop hero copy is no longer centred");
  assert.ok(!desktop.includes(".hero-copy{max-width:760px;left:32px"), "desktop hero copy is no longer 760px wide");
  // Mobile is untouched: the copy still spans the full width at the bottom.
  assert.ok(src.includes(".hero-copy{position:absolute;left:0;right:0;bottom:0"), "mobile hero copy still spans the bottom");
});
