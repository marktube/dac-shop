// M2.2: bilingual storefront (?lang=en) + redesigned / (intro + team).
// The order API contract is unchanged — the English order form still
// submits the same POST /api/orders body and gets a 201.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import {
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
    badge: p.badge,
    tags: JSON.stringify(p.tags),
    description: p.description,
    option_groups: JSON.stringify(p.option_groups),
    image_key: p.image_key,
    available: p.available,
    sort_order: p.sort_order,
  }));
  const settings = settingsFromSeedBrand(brand);
  settings["menu.series_en"] = JSON.stringify(seriesNamesEnFromSeedMenu(menu));
  return new MemoryShopDb({ settings, products });
}

function req(method: string, path: string, body?: unknown): Request {
  return new Request(`https://shop.test${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function get(db: MemoryShopDb, path: string): Promise<{ status: number; text: string }> {
  const res = await handleWebRequest(req("GET", path), db, { now: () => NOW });
  return { status: res.status, text: await res.text() };
}

const TEAM_NAMES = ["刘彦超", "周怀康", "李茜茜", "陈业昕", "赵若男", "钱晨", "蒋婷", "张凯瑞", "吴雯玥", "Muse"];

test("i18n: / defaults to Chinese, with intro + team + toggle to English", async () => {
  const db = seedDb();
  const out = await get(db, "/");
  assert.equal(out.status, 200);
  assert.match(out.text, /<html lang="zh-CN">/);
  // Chinese UI copy.
  for (const s of ["加入点单", "提交订单", "称呼", "联系方式", "取餐 / 送达时间", "结账信息", "数量"]) {
    assert.ok(out.text.includes(s), `missing zh string: ${s}`);
  }
  // Intro section: brand story, address, hours, contact channel.
  assert.ok(out.text.includes("咖啡厅介绍"), "intro heading");
  assert.ok(out.text.includes("菠萝 × 风筝"), "intro copy");
  assert.ok(out.text.includes("启迪科技大厦 16 楼"), "address");
  assert.ok(out.text.includes("9:00-17:00"), "opening hours");
  assert.ok(out.text.includes("微信公众号：第一深情咖啡厅"), "contact is the Official Account");
  assert.ok(!out.text.includes("13800000000"), "no personal phone number on the page");
  // Team section: full names, both corrections applied.
  assert.ok(out.text.includes("团队"), "team heading");
  for (const name of TEAM_NAMES) {
    assert.ok(out.text.includes(name), `team missing ${name}`);
  }
  assert.ok(out.text.includes("特聘拉花师"), "latte-artist title");
  assert.ok(!out.text.includes("拉花师傅"), "no 师傅 suffix anywhere");
  assert.ok(!out.text.includes("亭子"), "nickname 亭子 is not on the public page");
  assert.ok(out.text.includes("蒋婷"), "marketing director by full name");
  // 刘彦超 (chairman + barista) and 陈业昕 (CTO + intern) hold two roles each.
  assert.ok((out.text.match(/刘彦超/g) ?? []).length >= 2, "刘彦超 appears twice");
  assert.ok((out.text.match(/陈业昕/g) ?? []).length >= 2, "陈业昕 appears twice");
  assert.ok(out.text.includes("刘彦超（初号机）"), "chairman alias shown");
  // Toggle links to the same page in English.
  assert.ok(out.text.includes('href="/?lang=en"'), "toggle to English");
  assert.ok(out.text.includes(">EN<"), "toggle label");
  // Chinese cart script strings.
  assert.ok(out.text.includes("购物车还是空的"), "zh cart script");
});

test("i18n: /?lang=en renders the English page end to end", async () => {
  const db = seedDb();
  const out = await get(db, "/?lang=en");
  assert.equal(out.status, 200);
  assert.match(out.text, /<html lang="en">/);
  for (const s of [
    "Add to order", "Place order", "Name", "Contact", "Pickup / delivery time",
    "Checkout", "Quantity", "About the Café", "Our Team", "Opening hours",
    "Geisha Lab", "Temperature", "Sweetness", "Hot", "Regular ice", "No sugar",
    "Light-Roast Geisha Sparkling Iced Americano", "Chairman", "Guest Latte Artist",
    "Marketing Director", "Board Secretary", "Barista Intern",
    "WeChat Official Account: 第一深情咖啡厅",
  ]) {
    assert.ok(out.text.includes(s), `missing en string: ${s}`);
  }
  // Personal names stay in their original characters in both languages.
  for (const name of TEAM_NAMES) {
    assert.ok(out.text.includes(name), `team missing ${name} on the English page`);
  }
  assert.ok(out.text.includes("9:00-17:00"), "hours on the English page");
  assert.ok(!out.text.includes("拉花师傅"), "no 师傅 suffix on the English page");
  // Toggle links back to the same page in Chinese.
  assert.ok(out.text.includes('href="/?lang=zh"'), "toggle to Chinese");
  assert.ok(out.text.includes(">中文<"), "toggle label");
  // English cart script strings, no Chinese UI copy left in the script.
  assert.ok(out.text.includes("Your cart is empty"), "en cart script");
  assert.ok(out.text.includes("Please fill in your name"), "en validation message");
  assert.ok(!out.text.includes("购物车还是空的"), "no zh cart strings on the English page");
});

test("i18n: /order is the compact page (no intro/team) in both languages", async () => {
  const db = seedDb();
  const zh = await get(db, "/order");
  assert.equal(zh.status, 200);
  assert.ok(zh.text.includes("加入点单"), "zh order form");
  assert.ok(zh.text.includes('href="/order?lang=en"'), "toggle preserves /order path");
  assert.ok(!zh.text.includes("咖啡厅介绍"), "no intro on the compact page");
  assert.ok(!zh.text.includes("团队"), "no team on the compact page");
  assert.ok(zh.text.includes('id="checkout-form"'), "checkout form present");
  assert.ok(zh.text.includes('id="customer_name"'), "name field present");

  const en = await get(db, "/order?lang=en");
  assert.equal(en.status, 200);
  assert.ok(en.text.includes("Add to order"), "en order form");
  assert.ok(en.text.includes("Place order"), "en submit button");
  assert.ok(en.text.includes('href="/order?lang=zh"'), "toggle back to Chinese");
  assert.ok(!en.text.includes("咖啡厅介绍"), "no intro on the English compact page");
  assert.ok(en.text.includes('id="checkout-form"'), "checkout form present in English");
});

test("i18n: unknown ?lang= falls back to Chinese", async () => {
  const db = seedDb();
  const out = await get(db, "/?lang=fr");
  assert.equal(out.status, 200);
  assert.ok(out.text.includes("加入点单"), "fallback is Chinese");
  assert.ok(!out.text.includes("Add to order"), "no English strings on fallback");
});

test("i18n: the English order form still submits (API contract unchanged)", async () => {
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
      contact: "wechat-alex",
      requested_text: "15:30",
    }),
    db,
    { now: () => NOW },
  );
  assert.equal(res.status, 201);
  const body = (await res.json()) as { pickup_no: string; lookup_url: string };
  assert.equal(body.pickup_no, "001");
  assert.ok(body.lookup_url.startsWith("/o/"), "lookup url returned");
});

test("i18n: series English names come from the seed (no hardcoded map)", async () => {
  const db = seedDb();
  const en = await get(db, "/?lang=en");
  for (const name of ["Geisha Lab", "Tea-Milk Coffee Series", "Inspiration Collaboration Series", "Fruity Variable Series"]) {
    assert.ok(en.text.includes(name), `missing series heading: ${name}`);
  }
  // Without the menu.series_en setting the heading falls back to Chinese.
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
    option_groups: JSON.stringify(p.option_groups),
    image_key: p.image_key,
    available: p.available,
    sort_order: p.sort_order,
  }));
  const dbNoSeries = new MemoryShopDb({ settings: settingsFromSeedBrand(brand), products });
  const fallback = await get(dbNoSeries, "/?lang=en");
  assert.equal(fallback.status, 200);
  assert.ok(fallback.text.includes("瑰夏研究所"), "series heading falls back to Chinese");
  assert.ok(fallback.text.includes("Add to order"), "rest of the page is still English");
});
