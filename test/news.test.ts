// News / announcements (0008, 2026-12-16): homepage 新闻 section with
// two article kinds — plain-text announcements edited in admin
// (bilingual, escaped) and uploaded standalone HTML pages served
// verbatim under a sandbox CSP. Covers permissions (owner + manager
// publish, staff 403 / redirected), ordering (pinned first, then
// publish_date DESC), draft invisibility, validation, and the
// showcase nav/panel rendering.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MemoryShopDb,
  type AnnouncementRow,
  type ProductRow,
} from "../adapters/web/db.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import {
  RateLimiter,
  deriveCsrfToken,
  hashPassphrase,
} from "../adapters/web/auth.ts";
import type {
  R2BucketLike,
  R2ObjectLike,
  R2UploadBucketLike,
} from "../adapters/web/assets.ts";
import {
  productLinesFromSeedMenu,
  productsFromSeedMenu,
  settingsFromSeedBrand,
} from "../adapters/web/seed.ts";
import { liveDb } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const NOW = Date.parse("2026-12-16T12:00:00+08:00");

const SALT = "test-salt-0001";
const PASSPHRASE = "correct horse battery staple";
const ENV: AdminEnv = {
  passphraseHash: hashPassphrase(PASSPHRASE, SALT),
  passphraseSalt: SALT,
  version: "test",
};

function seedDb(announcements: AnnouncementRow[] = []): MemoryShopDb {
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
    announcements,
  });
}

function announcement(partial: Partial<AnnouncementRow> & { slug: string }): AnnouncementRow {
  return {
    title: partial.slug,
    title_en: null,
    summary: null,
    summary_en: null,
    body: "正文",
    body_en: null,
    html_key: null,
    cover_image_key: null,
    pinned: 0,
    published: 1,
    publish_date: "2026-12-01",
    created_at: NOW,
    updated_at: NOW,
    ...partial,
  };
}

/** In-memory R2: put stores, get streams back (upload + serve). */
class MemoryBucket implements R2BucketLike, R2UploadBucketLike {
  readonly objects = new Map<string, { bytes: ArrayBuffer; contentType: string | undefined }>();
  async put(
    key: string,
    value: ArrayBuffer,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown> {
    this.objects.set(key, {
      bytes: value,
      contentType: options?.httpMetadata?.contentType,
    });
    return null;
  }
  async get(key: string): Promise<R2ObjectLike | null> {
    const obj = this.objects.get(key);
    if (!obj) return null;
    const out: R2ObjectLike = {
      body: new Response(obj.bytes).body as ReadableStream,
      size: obj.bytes.byteLength,
    };
    if (obj.contentType) out.httpMetadata = { contentType: obj.contentType };
    return out;
  }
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

async function callAdmin(
  db: MemoryShopDb,
  request: Request,
  env: AdminEnv = ENV,
): Promise<CallResult> {
  const res = await handleAdminRequest(request, db, env, {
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

async function callWeb(
  db: MemoryShopDb,
  request: Request,
  assets?: R2BucketLike,
): Promise<CallResult> {
  const res = await handleWebRequest(request, db, {
    now: () => NOW,
    assets,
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

function uploadHtmlReq(
  file: File | null,
  s: { cookie: string; csrf: string },
): Request {
  const fd = new FormData();
  if (file) fd.append("file", file);
  return new Request("https://shop.test/api/admin/upload-html", {
    method: "POST",
    headers: { "x-csrf-token": s.csrf, cookie: s.cookie },
    body: fd,
  });
}

// --- Permissions -----------------------------------------------------------

test("news: manager can create, edit and delete announcements; owner too", async () => {
  const db = seedDb();
  const manager = await loginViaCode(db, "manager");
  const created = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/announcements",
      {
        create: true,
        slug: "founding-story",
        title: "建站与试营业",
        body: "第一篇。\n\n第二段。",
        published: true,
        publish_date: "2026-12-02",
      },
      headersOf(manager),
    ),
  );
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json?.slug, "founding-story");
  assert.equal(created.json?.published, 1);

  const edited = await callAdmin(
    db,
    req(
      "POST",
      "/api/admin/announcements",
      { slug: "founding-story", title: "建站与试营业（修订）", pinned: true },
      headersOf(manager),
    ),
  );
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json?.title, "建站与试营业（修订）");
  assert.equal(edited.json?.pinned, 1);
  // Absent fields preserved: body and publish_date survive the edit.
  const row = await db.getAnnouncement("founding-story");
  assert.equal(row?.body, "第一篇。\n\n第二段。");
  assert.equal(row?.publish_date, "2026-12-02");

  const owner = await loginOwner(db);
  const deleted = await callAdmin(
    db,
    req("POST", "/api/admin/announcements/founding-story/delete", {}, headersOf(owner)),
  );
  assert.equal(deleted.status, 200, deleted.text);
  assert.equal(await db.getAnnouncement("founding-story"), null);
  const again = await callAdmin(
    db,
    req("POST", "/api/admin/announcements/founding-story/delete", {}, headersOf(owner)),
  );
  assert.equal(again.status, 404);
});

test("news: staff gets 403 on every announcement API", async () => {
  const db = seedDb([announcement({ slug: "hello" })]);
  const staff = await loginViaCode(db, "staff");
  const bucket = new MemoryBucket();
  const upsert = await callAdmin(
    db,
    req("POST", "/api/admin/announcements", { slug: "x", title: "x" }, headersOf(staff)),
  );
  assert.equal(upsert.status, 403, upsert.text);
  const del = await callAdmin(
    db,
    req("POST", "/api/admin/announcements/hello/delete", {}, headersOf(staff)),
  );
  assert.equal(del.status, 403, del.text);
  const upload = await callAdmin(
    db,
    uploadHtmlReq(new File(["<html></html>"], "page.html", { type: "text/html" }), staff),
    { ...ENV, assets: bucket },
  );
  assert.equal(upload.status, 403, upload.text);
  assert.equal(bucket.objects.size, 0, "staff upload never reached R2");
  assert.ok(await db.getAnnouncement("hello"), "announcement untouched");
});

test("news: admin pages live in owner and manager areas; staff redirected home", async () => {
  const db = seedDb([announcement({ slug: "hello", title: "你好", published: 0 })]);
  const owner = await loginOwner(db);
  const manager = await loginViaCode(db, "manager");
  const staff = await loginViaCode(db, "staff");

  const ownerPage = await callAdmin(db, req("GET", "/admin/news", undefined, { cookie: owner.cookie }));
  assert.equal(ownerPage.status, 200, ownerPage.text);
  assert.match(ownerPage.text, /公告/);
  assert.match(ownerPage.text, /你好 · 2026-12-01 · 草稿/);
  assert.match(ownerPage.text, /href="\/admin\/news"/);

  const managerPage = await callAdmin(
    db,
    req("GET", "/manager/news", undefined, { cookie: manager.cookie }),
  );
  assert.equal(managerPage.status, 200, managerPage.text);
  assert.match(managerPage.text, /href="\/manager\/news"/);
  assert.match(managerPage.text, /href="\/manager"/);

  // Cross-area visits land on the visitor's own copy of the page.
  const managerToAdmin = await callAdmin(
    db,
    req("GET", "/admin/news", undefined, { cookie: manager.cookie }),
  );
  assert.equal(managerToAdmin.status, 302);
  assert.equal(managerToAdmin.headers.get("location"), "/manager/news");
  const ownerToManager = await callAdmin(
    db,
    req("GET", "/manager/news", undefined, { cookie: owner.cookie }),
  );
  assert.equal(ownerToManager.status, 302);
  assert.equal(ownerToManager.headers.get("location"), "/admin/news");

  for (const path of ["/admin/news", "/manager/news"]) {
    const staffPage = await callAdmin(db, req("GET", path, undefined, { cookie: staff.cookie }));
    assert.equal(staffPage.status, 302, path);
    assert.equal(staffPage.headers.get("location"), "/staff", path);
  }
});

// --- Ordering + list rendering ---------------------------------------------

test("news: pinned first regardless of date, then publish_date DESC", async () => {
  const db = seedDb([
    announcement({ slug: "newer", title: "较新", publish_date: "2026-12-10", created_at: NOW }),
    announcement({
      slug: "pinned-old",
      title: "置顶旧文",
      publish_date: "2026-12-02",
      pinned: 1,
      created_at: NOW - 1000,
    }),
    announcement({ slug: "older", title: "较旧", publish_date: "2026-12-05", created_at: NOW }),
    announcement({
      slug: "same-day-later",
      title: "同日后发",
      publish_date: "2026-12-10",
      created_at: NOW + 1000,
    }),
  ]);
  const rows = await db.listAnnouncements({ publishedOnly: true });
  assert.deepEqual(
    rows.map((r) => r.slug),
    ["pinned-old", "same-day-later", "newer", "older"],
  );
  // The homepage list renders in the same order.
  const home = await callWeb(db, new Request("https://shop.test/"));
  assert.equal(home.status, 200);
  const order = [...home.text.matchAll(/href="\/news\/([a-z0-9-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["pinned-old", "same-day-later", "newer", "older"]);
  assert.match(home.text, /置顶/);
});

test("news: ordering holds on real SQL (liveDb)", async () => {
  const db = liveDb();
  const base = {
    title_en: null,
    summary: null,
    summary_en: null,
    body: "正文",
    body_en: null,
    html_key: null,
    cover_image_key: null,
    published: 1,
  };
  await db.upsertAnnouncement(
    { ...base, slug: "b-newer", title: "B", pinned: 0, publish_date: "2026-12-10" },
    NOW,
  );
  await db.upsertAnnouncement(
    { ...base, slug: "a-pinned", title: "A", pinned: 1, publish_date: "2026-12-01" },
    NOW - 5000,
  );
  await db.upsertAnnouncement(
    { ...base, slug: "c-draft", title: "C", pinned: 1, published: 0, publish_date: "2026-12-12" },
    NOW,
  );
  const published = await db.listAnnouncements({ publishedOnly: true });
  assert.deepEqual(
    published.map((r) => r.slug),
    ["a-pinned", "b-newer"],
  );
  const all = await db.listAnnouncements();
  assert.deepEqual(
    all.map((r) => r.slug),
    ["c-draft", "a-pinned", "b-newer"],
  );
  // created_at survives an update; updated_at moves.
  const updated = await db.upsertAnnouncement(
    { ...base, slug: "a-pinned", title: "A2", pinned: 1, publish_date: "2026-12-01" },
    NOW + 60000,
  );
  assert.equal(updated.created_at, NOW - 5000);
  assert.equal(updated.updated_at, NOW + 60000);
});

// --- Public surfaces ---------------------------------------------------------

test("news: list lives on the homepage, no 新闻 tab; ?view=news falls back home", async () => {
  const db = seedDb([
    announcement({
      slug: "hello",
      title: "开业公告",
      title_en: "Grand opening",
      summary: "我们开业了",
      summary_en: "We are open",
      cover_image_key: "images/abc123-cover.jpg",
      publish_date: "2026-12-08",
      pinned: 1,
    }),
  ]);
  const home = await callWeb(db, new Request("https://shop.test/"));
  assert.equal(home.status, 200);
  assert.ok(!home.text.includes('data-view-btn="news"'), "no news nav button");
  assert.ok(!home.text.includes('id="view-news"'), "no news view");
  assert.match(home.text, /NEWS · 新闻/);
  assert.match(home.text, /开业公告/);
  assert.match(home.text, /我们开业了/);
  assert.match(home.text, /2026-12-08 · 置顶/);
  assert.match(home.text, /src="\/assets\/images\/abc123-cover\.jpg"/);
  assert.match(home.text, /href="\/news\/hello"/);
  // The news section is inside the intro (home) view.
  const introAt = home.text.indexOf('id="view-intro"');
  const teamAt = home.text.indexOf('id="view-team"');
  const newsAt = home.text.indexOf('class="home-news"');
  assert.ok(introAt > 0 && newsAt > introAt && newsAt < teamAt, "news section on the homepage");

  // Legacy ?view=news links land on the homepage (intro visible).
  const legacy = await callWeb(db, new Request("https://shop.test/?view=news"));
  assert.equal(legacy.status, 200);
  assert.ok(!legacy.text.includes('id="view-intro" hidden'), "intro visible for ?view=news");
  assert.match(legacy.text, /href="\/news\/hello"/);

  const en = await callWeb(db, new Request("https://shop.test/?lang=en"));
  assert.ok(!en.text.includes('data-view-btn="news"'), "no News nav button");
  assert.match(en.text, />NEWS</);
  assert.match(en.text, /Grand opening/);
  assert.match(en.text, /We are open/);
  assert.match(en.text, /href="\/news\/hello\?lang=en"/);
});

test("home: headline setting renders split lines; About Us carries the old intro", async () => {
  const db = seedDb();
  await db.setSetting("brand.headline", "我们来自各处，\n于此汇为一点。");
  const home = await callWeb(db, new Request("https://shop.test/"));
  assert.equal(home.status, 200);
  assert.match(home.text, /<h1 class="home-headline"><span>我们来自各处，<\/span><span class="accent-line">于此汇为一点。<\/span><\/h1>/);
  // Meta line from config: address · hours · fulfilment note.
  assert.match(home.text, /启迪科技大厦C座16层 · 9:00-17:00 · 到店自取/);
  // Hero image and intro copy moved to About Us, not on the homepage.
  const introAt = home.text.indexOf('id="view-intro"');
  const teamAt = home.text.indexOf('id="view-team"');
  const magicAt = home.text.indexOf('id="view-magic"');
  const introSection = home.text.slice(introAt, teamAt);
  const teamSection = home.text.slice(teamAt, magicAt);
  assert.ok(!introSection.includes("about-hero"), "no hero image on the homepage");
  assert.ok(!introSection.includes("欢迎来到第一深情咖啡厅"), "intro copy off the homepage");
  assert.ok(teamSection.includes('class="about-hero"'), "hero banner in About Us");
  assert.ok(teamSection.includes("咖啡厅介绍"), "eyebrow in About Us");
  assert.ok(teamSection.includes("欢迎来到第一深情咖啡厅"), "intro copy in About Us");
  // Seed ships headline_en, so the English home shows it (and the
  // English address); clearing it falls back to the Chinese headline.
  const enSeed = await callWeb(db, new Request("https://shop.test/?lang=en"));
  assert.match(enSeed.text, /We came from different places,/);
  assert.match(enSeed.text, /16F, Block C, Qidi Technology Building/);
  await db.setSetting("brand.headline_en", "");
  const enFallback = await callWeb(db, new Request("https://shop.test/?lang=en"));
  assert.match(enFallback.text, /我们来自各处，/);
  await db.setSetting("brand.headline_en", "From everywhere,\nwe converge here.");
  const en = await callWeb(db, new Request("https://shop.test/?lang=en"));
  assert.match(en.text, /<span>From everywhere,<\/span><span class="accent-line">we converge here\.<\/span>/);
});

test("news: empty list shows the empty state in both languages", async () => {
  const db = seedDb();
  const zh = await callWeb(db, new Request("https://shop.test/"));
  assert.match(zh.text, /暂无公告。/);
  const en = await callWeb(db, new Request("https://shop.test/?lang=en"));
  assert.match(en.text, /No announcements yet\./);
});

test("news: draft is hidden from the list and 404s at /news/:slug", async () => {
  const db = seedDb([
    announcement({ slug: "draft-one", title: "草稿标题", published: 0 }),
    announcement({ slug: "live-one", title: "已发布标题", published: 1 }),
  ]);
  const home = await callWeb(db, new Request("https://shop.test/"));
  assert.match(home.text, /已发布标题/);
  assert.ok(!home.text.includes("草稿标题"), "draft not in list");
  const draft = await callWeb(db, new Request("https://shop.test/news/draft-one"));
  assert.equal(draft.status, 404);
  const missing = await callWeb(db, new Request("https://shop.test/news/no-such-slug"));
  assert.equal(missing.status, 404);
});

test("news: text article renders escaped paragraphs; English falls back to zh", async () => {
  const db = seedDb([
    announcement({
      slug: "story",
      title: "我们的故事",
      body: "第一段 <script>alert(1)</script> 不是代码。\n同段第二行。\n\n第二段。",
      publish_date: "2026-12-02",
    }),
    announcement({
      slug: "bilingual",
      title: "双语公告",
      title_en: "Bilingual post",
      body: "中文正文",
      body_en: "English body",
      publish_date: "2026-12-03",
    }),
  ]);
  const zh = await callWeb(db, new Request("https://shop.test/news/story"));
  assert.equal(zh.status, 200);
  assert.match(zh.text, /我们的故事/);
  assert.match(zh.text, /2026-12-02/);
  assert.ok(zh.text.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "script tag escaped");
  assert.ok(!zh.text.includes("<script>alert(1)</script>"), "no raw script injection");
  assert.match(zh.text, /第二段。/);
  assert.match(zh.text, /href="\/"/);

  // No English copy: the en page falls back to the Chinese text.
  const enFallback = await callWeb(db, new Request("https://shop.test/news/story?lang=en"));
  assert.equal(enFallback.status, 200);
  assert.match(enFallback.text, /我们的故事/);
  assert.match(enFallback.text, /Back to news/);

  const en = await callWeb(db, new Request("https://shop.test/news/bilingual?lang=en"));
  assert.match(en.text, /Bilingual post/);
  assert.match(en.text, /English body/);
  assert.ok(!en.text.includes("中文正文"), "english body replaces zh");
});

test("news: HTML article is served verbatim under a sandbox CSP", async () => {
  const page =
    "<!doctype html><html><head><title>启遇星图</title></head>" +
    "<body><h1>射手座与仙后座</h1><script>document.title='x'</script></body></html>";
  const bucket = new MemoryBucket();
  await bucket.put("announcements/abc123def456-qiyu.html", new TextEncoder().encode(page).buffer as ArrayBuffer, {
    httpMetadata: { contentType: "text/html; charset=utf-8" },
  });
  const db = seedDb([
    announcement({
      slug: "qiyu-stars",
      title: "启遇 · 射手座与仙后座",
      body: null,
      html_key: "announcements/abc123def456-qiyu.html",
      publish_date: "2026-12-08",
      pinned: 1,
    }),
    announcement({
      slug: "gone-page",
      title: "文件丢了",
      body: null,
      html_key: "announcements/000000000000-missing.html",
    }),
  ]);
  const res = await callWeb(db, new Request("https://shop.test/news/qiyu-stars"), bucket);
  assert.equal(res.status, 200);
  assert.equal(res.text, page, "served byte-for-byte");
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(res.headers.get("content-security-policy"), "sandbox allow-scripts");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");

  const missing = await callWeb(db, new Request("https://shop.test/news/gone-page"), bucket);
  assert.equal(missing.status, 404, "html_key set but object missing 404s");
  const noBucket = await callWeb(db, new Request("https://shop.test/news/qiyu-stars"));
  assert.equal(noBucket.status, 404, "no storage configured 404s");
});

// --- Upload + validation -----------------------------------------------------

test("news: upload-html stores under announcements/ and returns the key", async () => {
  const db = seedDb();
  const manager = await loginViaCode(db, "manager");
  const bucket = new MemoryBucket();
  const res = await callAdmin(
    db,
    uploadHtmlReq(
      new File(["<!doctype html><title>星图</title>"], "Qiyu Stars.html", { type: "text/html" }),
      manager,
    ),
    { ...ENV, assets: bucket },
  );
  assert.equal(res.status, 200, res.text);
  const key = res.json?.html_key as string;
  assert.match(key, /^announcements\/[0-9a-f]{12}-Qiyu-Stars\.html$/);
  assert.equal(bucket.objects.get(key)?.contentType, "text/html; charset=utf-8");
});

test("news: upload-html rejects wrong type, oversize, empty and missing files", async () => {
  const db = seedDb();
  const owner = await loginOwner(db);
  const bucket = new MemoryBucket();
  const env = { ...ENV, assets: bucket };

  const wrongType = await callAdmin(
    db,
    uploadHtmlReq(new File(["hello"], "notes.txt", { type: "text/plain" }), owner),
    env,
  );
  assert.equal(wrongType.status, 400);
  assert.equal(wrongType.json?.error, "INVALID_HTML");

  const big = await callAdmin(
    db,
    uploadHtmlReq(
      new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.html", { type: "text/html" }),
      owner,
    ),
    env,
  );
  assert.equal(big.status, 400);
  assert.equal(big.json?.error, "HTML_TOO_LARGE");

  const empty = await callAdmin(
    db,
    uploadHtmlReq(new File([], "empty.html", { type: "text/html" }), owner),
    env,
  );
  assert.equal(empty.status, 400);

  const missing = await callAdmin(db, uploadHtmlReq(null, owner), env);
  assert.equal(missing.status, 400);

  const noCsrf = await callAdmin(
    db,
    uploadHtmlReq(new File(["<html></html>"], "x.html", { type: "text/html" }), {
      cookie: owner.cookie,
      csrf: "",
    }),
    env,
  );
  assert.equal(noCsrf.status, 403);
  assert.equal(bucket.objects.size, 0, "no rejected upload reached R2");
});

test("news: upsert validation — slug, date, published content, collision, key patterns", async () => {
  const db = seedDb([announcement({ slug: "taken", title: "已占" })]);
  const owner = await loginOwner(db);
  const post = (body: unknown) =>
    callAdmin(db, req("POST", "/api/admin/announcements", body, headersOf(owner)));

  const badSlug = await post({ slug: "Bad Slug!", title: "x" });
  assert.equal(badSlug.status, 400);
  const badDate = await post({ slug: "a", title: "x", publish_date: "2026/12/01" });
  assert.equal(badDate.status, 400);
  const impossibleDate = await post({ slug: "a", title: "x", publish_date: "2026-02-30" });
  assert.equal(impossibleDate.status, 400);
  const noTitle = await post({ slug: "a", title: "  " });
  assert.equal(noTitle.status, 400);
  const publishedEmpty = await post({ slug: "a", title: "x", published: true });
  assert.equal(publishedEmpty.status, 400, "published needs body or html_key");
  const draftEmpty = await post({ slug: "a", title: "x", published: false });
  assert.equal(draftEmpty.status, 201, "drafts may be empty");
  const collision = await post({ create: true, slug: "taken", title: "抢注" });
  assert.equal(collision.status, 409);
  assert.equal((await db.getAnnouncement("taken"))?.title, "已占", "collision did not overwrite");
  const badHtmlKey = await post({
    slug: "b",
    title: "x",
    html_key: "images/evil.html",
    published: true,
  });
  assert.equal(badHtmlKey.status, 400);
  const badCoverKey = await post({
    slug: "b",
    title: "x",
    body: "正文",
    cover_image_key: "announcements/evil.jpg",
  });
  assert.equal(badCoverKey.status, 400);
  const longTitle = await post({ slug: "b", title: "题".repeat(201) });
  assert.equal(longTitle.status, 400);
});

test("news: absent fields preserve, present-empty clears (optional copy)", async () => {
  const db = seedDb([
    announcement({
      slug: "post",
      title: "标题",
      title_en: "Title",
      summary: "摘要",
      body: "正文",
      html_key: "announcements/abc123def456-page.html",
      cover_image_key: "images/abc123-cover.jpg",
    }),
  ]);
  const owner = await loginOwner(db);
  const post = (body: unknown) =>
    callAdmin(db, req("POST", "/api/admin/announcements", body, headersOf(owner)));

  const partial = await post({ slug: "post", title: "新标题" });
  assert.equal(partial.status, 200, partial.text);
  let row = await db.getAnnouncement("post");
  assert.equal(row?.title_en, "Title", "absent title_en preserved");
  assert.equal(row?.html_key, "announcements/abc123def456-page.html", "absent html_key preserved");
  assert.equal(row?.cover_image_key, "images/abc123-cover.jpg", "absent cover preserved");

  const cleared = await post({
    slug: "post",
    title_en: "",
    summary: "",
    html_key: "",
    cover_image_key: "",
  });
  assert.equal(cleared.status, 200, cleared.text);
  row = await db.getAnnouncement("post");
  assert.equal(row?.title_en, null, "present-empty title_en cleared");
  assert.equal(row?.summary, null, "present-empty summary cleared");
  assert.equal(row?.html_key, null, "present-empty html_key cleared");
  assert.equal(row?.cover_image_key, null, "present-empty cover cleared");
  assert.equal(row?.body, "正文", "body untouched");
});
