// Two fixes from 2026-12-14, both spotted on the live shop:
//
// A. English menu heading clipped under the header. .showcase-header
//    is absolutely positioned over the full-screen .view-panel scroll
//    containers, whose padding-top was a fixed CSS guess (84px /
//    112px mobile). On mobile English the header wraps taller (brand
//    two lines + nav row + Order/中文 row ≈150px), so the panel's
//    "Menu" h2 slid under the solid header background. The showcase
//    script now measures header.offsetHeight and sets each panel's
//    padding-top from it; the CSS values remain the no-JS fallback.
//
// B. Admin product form had no English badge/tags/description fields,
//    so a product created in admin (晴风初度， live) could never get
//    English badge/tags/description and showed Chinese copy on the
//    English menu/order pages. The forms now carry badge_en /
//    tags_en / description_en (描述 is a 2000-char textarea, was a
//    200-char input), and the server treats a PRESENT-but-empty _en
//    field as "clear" while an ABSENT field preserves the stored
//    value (partial API updates). name_en aligned to the same rule.
import test from "node:test";
import assert from "node:assert/strict";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { renderAdminMenu, type AdminPageContext } from "../adapters/web/admin-render.ts";
import { RateLimiter, deriveCsrfToken, hashPassphrase } from "../adapters/web/auth.ts";
import { DEFAULT_CONFIG } from "../adapters/web/config.ts";
import type { ProductRow } from "../adapters/web/db.ts";
import { renderShowcasePage } from "../adapters/web/render.ts";
import { liveDb } from "./helpers.ts";

const NOW = Date.parse("2026-12-14T15:00:00+08:00");
const SALT = "test-salt-0001";
const PASSPHRASE = "correct horse battery staple";
const ENV: AdminEnv = {
  passphraseHash: hashPassphrase(PASSPHRASE, SALT),
  passphraseSalt: SALT,
  version: "test",
};

async function loginOwner(db: ReturnType<typeof liveDb>): Promise<{ cookie: string; csrf: string }> {
  const req = new Request("https://shop.test/admin/login", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "__Host-form_csrf=test-form-csrf-token-0123456789abcdef",
    },
    body: new URLSearchParams({ passphrase: PASSPHRASE, _csrf: "test-form-csrf-token-0123456789abcdef" }),
  });
  const res = await handleAdminRequest(req, db, ENV, { now: () => NOW, limiter: new RateLimiter() });
  const cookie = res.headers.get("set-cookie") ?? "";
  const m = /__Host-admin_session=([^;]+)/.exec(cookie);
  assert.ok(m, "login should set a session cookie");
  const token = decodeURIComponent(m[1] as string);
  return { cookie: `__Host-admin_session=${encodeURIComponent(token)}`, csrf: deriveCsrfToken(token) };
}

async function callAdmin(
  db: ReturnType<typeof liveDb>,
  method: string,
  path: string,
  body: unknown,
  auth: { cookie: string; csrf: string },
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const req = new Request(`https://shop.test${path}`, {
    method,
    headers: { "content-type": "application/json", cookie: auth.cookie, "x-csrf-token": auth.csrf },
    body: JSON.stringify(body),
  });
  const res = await handleAdminRequest(req, db, ENV, { now: () => NOW, limiter: new RateLimiter() });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Non-JSON — the test asserts on status/text instead.
  }
  return { status: res.status, json, text };
}

// --- Issue A: measured panel offset ------------------------------------

test("showcase script measures the header and offsets view panels by it", () => {
  const html = renderShowcasePage(DEFAULT_CONFIG, [], { lang: "en", view: "menu" });
  assert.ok(html.includes("header.offsetHeight+16"), "panel offset comes from the measured header height");
  assert.ok(html.includes("p.style.paddingTop"), "the measured offset is applied to each .view-panel");
  assert.ok(html.includes("querySelectorAll('.view-panel')"), "all panels are offset, not just the visible one");
  assert.ok(html.includes("addEventListener('resize',fitPanels)"), "re-measured on window resize");
  // fitPanels runs immediately (script at body end) and inside show()
  // after each view switch: at least three call sites (definition,
  // show(), immediate) plus the resize/load registrations.
  const calls = html.split("fitPanels").length - 1;
  assert.ok(calls >= 5, `fitPanels wired for immediate/resize/load/switch, got ${calls} mentions`);
  // The CSS fixed values stay as the no-JS fallback.
  assert.ok(html.includes("padding:84px 16px 28px"), "CSS fallback padding kept");
  assert.ok(html.includes(".view-panel{padding-top:112px}"), "mobile CSS fallback padding kept");
});

// --- Issue B: form fields ------------------------------------------------

function ctx(): AdminPageContext {
  return {
    config: { ...DEFAULT_CONFIG },
    role: "owner",
    csrfToken: "test-csrf",
    version: "test",
    webhookConfigured: false,
  };
}

test("admin product forms render English badge/tags/description, pre-filled", () => {
  const product: ProductRow = {
    product_id: "jasmine-green-milk-tea",
    name: "晴风初度",
    name_en: "Jasmine Green Milk Tea",
    price_amount: 1208,
    category: "milk-tea",
    series: "启遇",
    line_id: null,
    badge: "赵若男研发产品",
    badge_en: "Created by Ruonan Zhao",
    tags: JSON.stringify(["茉莉花香", "清甜"]),
    tags_en: JSON.stringify(["Jasmine floral", "Lightly sweet"]),
    description: "茉莉花茶鲜奶茶。",
    description_en: "Jasmine green tea with fresh milk.",
    option_groups: "[]",
    image_key: null,
    available: 0,
    listed: 1,
    sort_order: 99,
  };
  const html = renderAdminMenu(ctx(), [product]);
  // Edit form: fields present and pre-filled from the row.
  assert.ok(
    html.includes('name="badge_en" value="Created by Ruonan Zhao" maxlength="50"'),
    "edit form badge_en pre-filled",
  );
  assert.ok(
    html.includes('name="tags_en" value="Jasmine floral，Lightly sweet" maxlength="200"'),
    "edit form tags_en pre-filled, joined with ，",
  );
  assert.ok(
    html.includes('<textarea name="description_en" maxlength="2000">Jasmine green tea with fresh milk.</textarea>'),
    "edit form description_en textarea pre-filled",
  );
  // 描述 is a textarea now (was a 200-char single-line input).
  assert.ok(
    html.includes('<textarea name="description" maxlength="200">茉莉花茶鲜奶茶。</textarea>'),
    "edit form description is a 200-char textarea",
  );
  assert.ok(!html.includes('<input type="text" name="description"'), "no single-line description input remains");
  // Create form: same fields, empty.
  assert.ok(html.includes('<input type="text" name="badge_en" maxlength="50">'), "create form badge_en");
  assert.ok(html.includes('<input type="text" name="tags_en" maxlength="200">'), "create form tags_en");
  assert.ok(html.includes('<textarea name="description_en" maxlength="2000"></textarea>'), "create form description_en");
  assert.ok(html.includes('<textarea name="description" maxlength="200"></textarea>'), "create form description textarea");
  // Form JS splits tags_en on commas like tags.
  assert.ok(html.includes("body.tags_en=String(body.tags_en||'').split(/[,，]/)"), "form JS splits tags_en");
});

// --- Issue B: server semantics (real SQL path) ---------------------------

test("admin product create with English fields persists them", async () => {
  const db = liveDb();
  const auth = await loginOwner(db);
  const out = await callAdmin(db, "POST", "/api/admin/products", {
    product_id: "qingfeng-test",
    name: "晴风初度",
    name_en: "Jasmine Green Milk Tea",
    price_amount: 1208,
    badge: "赵若男研发产品",
    badge_en: "Created by Ruonan Zhao",
    tags: ["茉莉花香", "清甜"],
    tags_en: ["Jasmine floral", "Lightly sweet"],
    description: "茉莉花茶鲜奶茶。",
    description_en: "Jasmine green tea with fresh milk.",
    option_groups: [],
    sort_order: 99,
    available: 0,
  }, auth);
  assert.equal(out.status, 201, `expected 201, got ${out.status}: ${out.text.slice(0, 200)}`);
  const created = (await db.listProducts()).find((p) => p.product_id === "qingfeng-test");
  assert.ok(created, "the new product should exist");
  assert.equal(created.badge_en, "Created by Ruonan Zhao");
  assert.deepEqual(JSON.parse(created.tags_en ?? "[]"), ["Jasmine floral", "Lightly sweet"]);
  assert.equal(created.description_en, "Jasmine green tea with fresh milk.");
});

test("present-but-empty English fields clear the stored copy", async () => {
  const db = liveDb();
  const auth = await loginOwner(db);
  const before = (await db.listProducts()).find((p) => p.product_id === "geisha-sparkling-americano");
  assert.ok(before?.badge_en && before.description_en, "seeded product has English copy to clear");
  // Exactly what the edit form sends when the English fields are blanked.
  const out = await callAdmin(db, "POST", "/api/admin/products/geisha-sparkling-americano", {
    name: before.name,
    name_en: "",
    price_amount: before.price_amount,
    badge: before.badge,
    badge_en: "",
    tags: JSON.parse(before.tags),
    tags_en: [],
    description: before.description,
    description_en: "",
    option_groups: JSON.parse(before.option_groups),
    sort_order: before.sort_order,
    available: before.available,
  }, auth);
  assert.equal(out.status, 200, `expected 200, got ${out.status}: ${out.text.slice(0, 200)}`);
  const after = (await db.listProducts()).find((p) => p.product_id === "geisha-sparkling-americano");
  assert.equal(after?.name_en, null, "blanked name_en clears");
  assert.equal(after?.badge_en, null, "blanked badge_en clears");
  assert.equal(after?.tags_en, "[]", "emptied tags_en clears");
  assert.equal(after?.description_en, null, "blanked description_en clears");
  // Chinese copy untouched.
  assert.equal(after?.badge, before.badge);
  assert.equal(after?.description, before.description);
});

test("absent English fields preserve the stored copy (partial update)", async () => {
  const db = liveDb();
  const auth = await loginOwner(db);
  const before = (await db.listProducts()).find((p) => p.product_id === "geisha-sparkling-americano");
  assert.ok(before?.name_en && before.badge_en && before.description_en);
  const out = await callAdmin(db, "POST", "/api/admin/products/geisha-sparkling-americano", {
    name: before.name,
    price_amount: before.price_amount,
    tags: JSON.parse(before.tags),
    option_groups: JSON.parse(before.option_groups),
    sort_order: before.sort_order,
    available: before.available,
  }, auth);
  assert.equal(out.status, 200, `expected 200, got ${out.status}: ${out.text.slice(0, 200)}`);
  const after = (await db.listProducts()).find((p) => p.product_id === "geisha-sparkling-americano");
  assert.equal(after?.name_en, before.name_en, "absent name_en preserved");
  assert.equal(after?.badge_en, before.badge_en, "absent badge_en preserved");
  assert.equal(after?.tags_en, before.tags_en, "absent tags_en preserved");
  assert.equal(after?.description_en, before.description_en, "absent description_en preserved");
});

test("description/badge length caps reject over-long copy, accept long-but-legal", async () => {
  const db = liveDb();
  const auth = await loginOwner(db);
  const base = {
    product_id: "cap-test",
    name: "上限测试",
    price_amount: 1000,
    tags: [],
    option_groups: [],
    sort_order: 99,
    available: 1,
  };
  const cases: [Record<string, unknown>, string][] = [
    [{ description: "描".repeat(201) }, "描述最多 200 个字符"],
    [{ description_en: "d".repeat(2001) }, "英文描述最多 2000 个字符"],
    [{ badge: "徽".repeat(51) }, "徽章最多 50 个字符"],
    [{ badge_en: "b".repeat(51) }, "英文徽章最多 50 个字符"],
  ];
  for (const [extra, message] of cases) {
    const out = await callAdmin(db, "POST", "/api/admin/products", { ...base, ...extra }, auth);
    assert.equal(out.status, 400, `expected 400 for ${message}, got ${out.status}`);
    assert.ok(out.text.includes(message), `error should say ${message}: ${out.text.slice(0, 200)}`);
  }
  // At the cap is fine (owner set 描述 cap to 200 on 2026-12-16;
  // English description cap stays 2000).
  const ok = await callAdmin(db, "POST", "/api/admin/products", {
    ...base,
    description: "描".repeat(200),
    description_en: "d".repeat(2000),
    badge: "徽".repeat(50),
    badge_en: "b".repeat(50),
  }, auth);
  assert.equal(ok.status, 201, `expected 201 at the caps, got ${ok.status}: ${ok.text.slice(0, 200)}`);
});
