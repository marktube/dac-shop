// M8 tests: wizard pure logic (validate / state / doctor / dry-run),
// admin brand editing, the three storefront fixes (tab-title dedup,
// admin product-image upload, WeChat QR prepare), FIX A (sold-out
// card inputs disabled) and FIX B (delist / 下架).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { deriveCsrfToken, hashPassphrase, RateLimiter } from "../adapters/web/auth.ts";
import { loadShopConfig } from "../adapters/web/config.ts";
import { renderShowcasePage } from "../adapters/web/render.ts";
import { productLinesFromSeedMenu, productsFromSeedMenu, settingsFromSeedBrand } from "../adapters/web/seed.ts";
import type { R2UploadBucketLike } from "../adapters/web/assets.ts";
import { liveDb } from "./helpers.ts";
import { CfClient } from "../cli/src/cf.ts";
import { MockCfApi } from "../cli/src/mock.ts";
import { MockRunner } from "../cli/src/runner.ts";
import { StaticPrompter } from "../cli/src/prompts.ts";
import { runWizard, WIZARD_STEPS } from "../cli/src/wizard.ts";
import { DRY_RUN_TOKEN, DEFAULT_DRY_RUN_ANSWERS } from "../cli/src/dry-run.ts";
import {
  defaultState,
  markStepDone,
  nextStep,
  loadState,
  saveState,
} from "../cli/src/state.ts";
import {
  runDoctor,
  formatDoctorReport,
  CORE_TABLES,
  EXPECTED_SECRETS,
} from "../cli/src/doctor.ts";
import {
  isValidCfToken,
  isValidDomain,
  isValidTimezone,
  isValidPriceUnit,
  isValidWechatAppId,
  isValidEncodingAesKey,
  isValidStorageKey,
  parseFulfillmentModes,
} from "../cli/src/validate.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const NOW = Date.parse("2026-12-02T10:00:00+08:00");
const SALT = "test-salt-0001";
const PASSPHRASE = "correct horse battery staple";
const ENV: AdminEnv = {
  passphraseHash: hashPassphrase(PASSPHRASE, SALT),
  passphraseSalt: SALT,
  version: "test",
};
/** The live QR key (public R2 image, uploaded by the owner 2026-12-03)
 *  — used here as a fixture value for the QR rendering tests. */
const LIVE_QR_KEY = "images/56271eb2934e-wechat-qr.jpg";

interface CallResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
  headers: Headers;
}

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

// --- Wizard pure logic ---------------------------------------------------

test("m8: validate: token / domain / timezone / price-unit / WeChat / storage-key rules", () => {
  assert.equal(isValidCfToken("a".repeat(40)), true);
  assert.equal(isValidCfToken("a".repeat(38)), false, "38 chars is not a token");
  assert.equal(isValidCfToken("a".repeat(40) + "!"), false);
  assert.equal(isValidCfToken(""), false);
  assert.equal(isValidDomain("shop.example.com"), true);
  assert.equal(isValidDomain("https://shop.example.com"), false);
  assert.equal(isValidDomain("shop.example.com/"), false);
  assert.equal(isValidDomain(""), false);
  assert.equal(isValidTimezone("Asia/Shanghai"), true);
  assert.equal(isValidTimezone("Mars/Olympus"), false);
  assert.equal(isValidTimezone(""), false);
  assert.equal(isValidPriceUnit("CNY"), true);
  assert.equal(isValidPriceUnit("CN"), false);
  assert.equal(isValidPriceUnit("cny"), false, "price unit is uppercase");
  assert.equal(isValidWechatAppId("wx" + "0".repeat(16)), true);
  assert.equal(isValidWechatAppId("wx123"), false);
  assert.equal(isValidWechatAppId("ab" + "0".repeat(16)), false);
  assert.equal(isValidEncodingAesKey("A".repeat(43)), true);
  assert.equal(isValidEncodingAesKey("A".repeat(42)), false);
  assert.equal(isValidStorageKey("dac-shop/products/"), true);
  assert.equal(isValidStorageKey("../escape"), false);
  assert.equal(isValidStorageKey("has space"), false);
  assert.deepEqual(parseFulfillmentModes("pickup,deliver_to_desk"), ["pickup", "deliver_to_desk"]);
  assert.deepEqual(parseFulfillmentModes("pickup"), ["pickup"]);
  assert.equal(parseFulfillmentModes("bogus-mode"), null);
  assert.equal(parseFulfillmentModes(""), null);
});

test("m8: state: step progression and resume from a saved state", () => {
  const dir = mkdtempSync(join(tmpdir(), "dac-m8-state-"));
  let state = defaultState(dir);
  assert.equal(nextStep(state), "token");
  state = markStepDone(state, "token");
  assert.equal(nextStep(state), "shop");
  state = markStepDone(state, "shop");
  state = markStepDone(state, "storage");
  assert.equal(nextStep(state), "wechat");
  const statePath = join(dir, ".dac-shop-init.json");
  saveState(statePath, state);
  const resumed = loadState(statePath);
  assert.equal(nextStep(resumed), "wechat");
  assert.equal(resumed.projectDir, dir);
  for (const step of WIZARD_STEPS) state = markStepDone(state, step);
  assert.equal(nextStep(state), null, "all steps done -> no next step");
});

test("m8: state: loadState refuses a file containing secret keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "dac-m8-state-"));
  const statePath = join(dir, ".dac-shop-init.json");
  writeFileSync(
    statePath,
    JSON.stringify({ ...defaultState(dir), token: "a".repeat(40) }),
  );
  assert.throws(() => loadState(statePath), /secret/i);
  writeFileSync(
    statePath,
    JSON.stringify({ ...defaultState(dir), passphrase: "hunter2" }),
  );
  assert.throws(() => loadState(statePath), /secret/i);
  // The step name "token" in the done array is a VALUE, not a key —
  // a state that completed the token step must still load (resume).
  const done = markStepDone(defaultState(dir), "token");
  saveState(statePath, done);
  assert.equal(nextStep(loadState(statePath)), "shop");
});

test("m8: doctor: all green against a fully provisioned mock", async () => {
  const mock = new MockCfApi();
  const cf = new CfClient({ token: "t".repeat(40), accountId: "test-acct", fetchFn: mock.fetch });
  mock.databases.push({ uuid: "mock-d1-1", name: "dac-shop" });
  mock.tables.set("mock-d1-1", new Set(CORE_TABLES));
  mock.buckets.push("dac-shop-assets");
  mock.queues.push(
    { queue_id: "q1", queue_name: "dac-shop-ai" },
    { queue_id: "q2", queue_name: "dac-shop-ai-dlq" },
  );
  mock.seedWorker("dac-shop");
  mock.secrets.set("dac-shop", [...EXPECTED_SECRETS, "WECHAT_TOKEN"]);
  const checks = await runDoctor({
    cf,
    fetchFn: mock.smokeFetch,
    workerName: "dac-shop",
    domain: "shop.example.com",
    expectedTables: CORE_TABLES,
    expectedSecrets: EXPECTED_SECRETS,
    storageProvider: "r2",
  });
  assert.ok(checks.length >= 7, `expected >= 7 checks, got ${checks.length}`);
  for (const c of checks) assert.equal(c.ok, true, `${c.id}: ${c.detail}`);
  assert.match(formatDoctorReport(checks), /全部通过/);
  // Secrets are reported by name only: the report carries a count, never a value.
  const secrets = checks.find((c) => c.id === "secrets");
  assert.ok(secrets);
  assert.match(secrets.detail, /^\d+ 个$/);
});

test("m8: doctor: bad token fails fast and the missing-table hint names the fix", async () => {
  const mock = new MockCfApi();
  mock.tokenValid = false;
  const cf = new CfClient({ token: "t".repeat(40), accountId: "test-acct", fetchFn: mock.fetch });
  const checks = await runDoctor({
    cf,
    fetchFn: mock.smokeFetch,
    workerName: "dac-shop",
    domain: "shop.example.com",
    expectedTables: CORE_TABLES,
    expectedSecrets: EXPECTED_SECRETS,
    storageProvider: "r2",
  });
  assert.equal(checks.length, 1, "token failure stops the run");
  assert.equal(checks[0]?.id, "token");
  assert.equal(checks[0]?.ok, false);

  const mock2 = new MockCfApi();
  const cf2 = new CfClient({ token: "t".repeat(40), accountId: "test-acct", fetchFn: mock2.fetch });
  mock2.databases.push({ uuid: "mock-d1-1", name: "dac-shop" });
  mock2.tables.set("mock-d1-1", new Set(["settings", "products"]));
  const checks2 = await runDoctor({
    cf: cf2,
    fetchFn: mock2.smokeFetch,
    workerName: "dac-shop",
    domain: "shop.example.com",
    expectedTables: CORE_TABLES,
    expectedSecrets: EXPECTED_SECRETS,
    storageProvider: "flaredrive",
  });
  const d1 = checks2.find((c) => c.id === "d1");
  assert.ok(d1);
  assert.equal(d1.ok, false);
  assert.match(d1.detail, /缺表：.*orders/);
  const r2 = checks2.find((c) => c.id === "r2");
  assert.ok(r2?.ok, "FlareDrive shops skip the R2 check");
});

test("m8: dry-run end-to-end: all 9 steps on the mock, nothing written to disk", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "dac-m8-dryrun-"));
  const statePath = join(projectDir, ".dac-shop-init.json");
  const mock = new MockCfApi();
  const runner = new MockRunner();
  const lines: string[] = [];
  const result = await runWizard({
    prompter: new StaticPrompter(DEFAULT_DRY_RUN_ANSWERS),
    cf: new CfClient({ token: DRY_RUN_TOKEN, accountId: "", fetchFn: mock.fetch }),
    runner,
    fetchFn: mock.smokeFetch,
    projectDir,
    statePath,
    dryRun: true,
    example: "dac",
    token: DRY_RUN_TOKEN,
    templateDir: ROOT,
    out: (line: string) => lines.push(line),
  });
  assert.deepEqual(result.stepsRun, [...WIZARD_STEPS]);
  assert.ok(result.onceSecrets, "finish step prints the once-only trio");
  assert.equal(result.onceSecrets?.callbackUrl, "https://shop.example.com/wechat");
  assert.ok(result.onceSecrets?.wechatToken);
  assert.ok(result.onceSecrets?.adminPassphrase);
  assert.equal(result.state.domain, "shop.example.com");
  assert.equal(result.state.shop.brandName, "我的咖啡店");
  // The mock really provisioned: D1 exists, the seed landed in settings.
  assert.equal(mock.databases.length, 1);
  assert.equal(mock.databases[0]?.name, "dac-shop");
  const settings = mock.settings.get(mock.databases[0]?.uuid ?? "");
  assert.equal(settings?.get("brand.name"), "我的咖啡店");
  assert.equal(settings?.get("shop.timezone"), "Asia/Shanghai");
  // Deploy ran through the mock runner (no real wrangler).
  assert.ok(runner.calls.some((c) => c.command === "npx" && c.args.includes("deploy")));
  // Dry-run writes nothing to disk: no state file, no scaffold, and the
  // would-be wrangler.toml is only recorded in dryRunWrites.
  assert.equal(existsSync(statePath), false);
  assert.equal(existsSync(join(projectDir, "wrangler.toml")), false);
  const toml = result.dryRunWrites.find((w) => w.path.endsWith("wrangler.toml"));
  assert.ok(toml, "rendered wrangler.toml recorded as a would-be write");
  assert.match(toml.content, /database_id = "mock-d1-1"/);
  // Secrets never land in a would-be write.
  for (const w of result.dryRunWrites) {
    assert.ok(!w.content.includes(result.onceSecrets?.adminPassphrase ?? "impossible-match"));
    assert.ok(!w.content.includes(result.onceSecrets?.wechatToken ?? "impossible-match"));
  }
});

// --- Admin brand editing ---------------------------------------------------

test("m8: admin brand settings save, bad image key rejected, form lists the QR field", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const saved = await callAdmin(
    db,
    req("POST", "/api/admin/settings", {
      "brand.name": "新店名",
      "brand.wechat_qr_image_key": LIVE_QR_KEY,
    }, headers),
  );
  assert.equal(saved.status, 200, saved.text);
  const settings = await db.listSettings();
  assert.equal(settings["brand.name"], "新店名");
  assert.equal(settings["brand.wechat_qr_image_key"], LIVE_QR_KEY);
  const bad = await callAdmin(
    db,
    req("POST", "/api/admin/settings", { "brand.wechat_qr_image_key": "../etc/passwd" }, headers),
  );
  assert.equal(bad.status, 400);
  const settingsPage = await callAdmin(db, new Request("https://shop.test/admin/settings", { headers: { cookie } }));
  assert.equal(settingsPage.status, 200);
  assert.ok(settingsPage.text.includes("brand.wechat_qr_image_key"), "QR field is on the settings form");
  assert.ok(settingsPage.text.includes("公众号二维码图片 key"));
});

// --- Storefront fix 1: tab-title dedup ------------------------------------

test("m8: tab title: homepage has no duplicated brand suffix, order page keeps it", async () => {
  const db = seedDb();
  const home = await callWeb(db, new Request("https://shop.test/"));
  assert.equal(home.status, 200);
  assert.ok(home.text.includes("<title>第一深情咖啡厅</title>"), "no ' - 第一深情咖啡厅' suffix");
  assert.ok(!home.text.includes("第一深情咖啡厅 - 第一深情咖啡厅"));
  const order = await callWeb(db, new Request("https://shop.test/order"));
  assert.equal(order.status, 200);
  assert.ok(order.text.includes("<title>点单 - 第一深情咖啡厅</title>"));
  const homeEn = await callWeb(db, new Request("https://shop.test/?lang=en"));
  assert.ok(homeEn.text.includes("<title>Deepest Affection Café</title>"), "English homepage title is also deduped");
});

// --- Storefront fix 2: admin product-image upload --------------------------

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

function uploadReq(
  file: File | null,
  csrf: string,
  cookie: string,
): Request {
  const fd = new FormData();
  if (file) fd.append("file", file);
  return new Request("https://shop.test/api/admin/upload-image", {
    method: "POST",
    headers: { "x-csrf-token": csrf, cookie },
    body: fd,
  });
}

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

test("m8: upload-image accepts a small PNG and returns a well-formed key", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const bucket = new MockUploadBucket();
  const res = await callAdmin(
    db,
    uploadReq(new File([TINY_PNG], "my logo.png", { type: "image/png" }), csrf, cookie),
    { ...ENV, assets: bucket },
  );
  assert.equal(res.status, 200, res.text);
  const key = res.json?.image_key as string | undefined;
  assert.ok(key, "image_key returned");
  assert.match(key, /^images\/[0-9a-f]{12}-my-logo\.png$/);
  assert.equal(bucket.puts.length, 1);
  assert.equal(bucket.puts[0]?.key, key);
  assert.equal(bucket.puts[0]?.size, TINY_PNG.length);
  assert.equal(bucket.puts[0]?.contentType, "image/png");
});

test("m8: upload-image rejects non-images, oversize and missing files, and requires CSRF", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const bucket = new MockUploadBucket();
  const env = { ...ENV, assets: bucket };
  const notImage = await callAdmin(
    db,
    uploadReq(new File(["hello"], "notes.txt", { type: "text/plain" }), csrf, cookie),
    env,
  );
  assert.equal(notImage.status, 400);
  assert.equal(notImage.json?.error, "INVALID_IMAGE");
  const big = await callAdmin(
    db,
    uploadReq(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.png", { type: "image/png" }), csrf, cookie),
    env,
  );
  assert.equal(big.status, 400);
  assert.equal(big.json?.error, "IMAGE_TOO_LARGE");
  const missing = await callAdmin(db, uploadReq(null, csrf, cookie), env);
  assert.equal(missing.status, 400);
  const noCsrf = await callAdmin(
    db,
    uploadReq(new File([TINY_PNG], "x.png", { type: "image/png" }), "", cookie),
    env,
  );
  assert.equal(noCsrf.status, 403);
  assert.equal(bucket.puts.length, 0, "no rejected upload reached R2");
});

test("m8: upload-image 503s without an assets binding", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const res = await callAdmin(
    db,
    uploadReq(new File([TINY_PNG], "x.png", { type: "image/png" }), csrf, cookie),
    ENV,
  );
  assert.equal(res.status, 503);
  assert.equal(res.json?.error, "STORAGE_NOT_CONFIGURED");
});

test("m8: product upsert stores a supplied image_key, preserves the old one when absent", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  const created = await callAdmin(
    db,
    req("POST", "/api/admin/products", {
      product_id: "test-drink",
      name: "测试饮品",
      price_amount: 1500,
      option_groups: [],
      sort_order: 99,
      image_key: "images/abcdef123456-test.png",
    }, headers),
  );
  assert.equal(created.status, 201, created.text);
  let row = (await db.listProducts()).find((p) => p.product_id === "test-drink");
  assert.equal(row?.image_key, "images/abcdef123456-test.png");
  // Update without image_key: the old key is preserved.
  const updated = await callAdmin(
    db,
    req("POST", "/api/admin/products/test-drink", {
      name: "测试饮品（改名）",
      price_amount: 1600,
      option_groups: [],
      sort_order: 99,
    }, headers),
  );
  assert.equal(updated.status, 200, updated.text);
  row = (await db.listProducts()).find((p) => p.product_id === "test-drink");
  assert.equal(row?.image_key, "images/abcdef123456-test.png");
  assert.equal(row?.name, "测试饮品（改名）");
  // Update with a new key: it replaces the old one.
  const replaced = await callAdmin(
    db,
    req("POST", "/api/admin/products/test-drink", {
      name: "测试饮品（改名）",
      price_amount: 1600,
      option_groups: [],
      sort_order: 99,
      image_key: "images/0123456789ab-new.png",
    }, headers),
  );
  assert.equal(replaced.status, 200, replaced.text);
  row = (await db.listProducts()).find((p) => p.product_id === "test-drink");
  assert.equal(row?.image_key, "images/0123456789ab-new.png");
  // A malformed key is rejected and the stored key is untouched.
  const bad = await callAdmin(
    db,
    req("POST", "/api/admin/products/test-drink", {
      name: "测试饮品（改名）",
      price_amount: 1600,
      option_groups: [],
      sort_order: 99,
      image_key: "images/../../etc/passwd",
    }, headers),
  );
  assert.equal(bad.status, 400);
  row = (await db.listProducts()).find((p) => p.product_id === "test-drink");
  assert.equal(row?.image_key, "images/0123456789ab-new.png");
  // The admin menu page now has a file input on the forms.
  const menuPage = await callAdmin(db, new Request("https://shop.test/admin/menu", { headers: { cookie } }));
  assert.equal(menuPage.status, 200);
  assert.ok(menuPage.text.includes('type="file" name="image_file"'));
  assert.ok(menuPage.text.includes("images/0123456789ab-new.png"), "current image is previewed");
});

// --- Storefront fix 3: WeChat QR (prepare only) ----------------------------

test("m8: QR block absent when the key is empty, present with the /assets/ URL when set", async () => {
  const db = seedDb();
  const config = await loadShopConfig(db);
  assert.equal(config.wechatQrImageKey, "", "the seed leaves the QR key empty");
  const empty = renderShowcasePage(config, [], { lang: "zh" });
  assert.ok(!empty.includes('<div class="wechat-qr">'), "no QR block, no broken image, no placeholder");
  const withQr = renderShowcasePage({ ...config, wechatQrImageKey: LIVE_QR_KEY }, [], { lang: "zh" });
  assert.ok(withQr.includes(`/assets/${LIVE_QR_KEY}`));
  assert.ok(withQr.includes("关注公众号"));
  const withQrEn = renderShowcasePage({ ...config, wechatQrImageKey: LIVE_QR_KEY }, [], { lang: "en" });
  assert.ok(withQrEn.includes(`/assets/${LIVE_QR_KEY}`));
  assert.ok(withQrEn.includes("Follow us on WeChat"));
});

test("m8: QR sits in the About Us view (not the homepage) and keeps its natural aspect ratio", async () => {
  const db = seedDb();
  const config = await loadShopConfig(db);
  const html = renderShowcasePage({ ...config, wechatQrImageKey: LIVE_QR_KEY }, [], { lang: "zh" });
  // The QR block lives inside the #view-team section, after the team
  // list — not in the intro view. (The team card itself is a nested
  // <section>, so the boundary is the magic view's opening, not the
  // next <section> tag.)
  const teamAt = html.indexOf('id="view-team"');
  const magicAt = html.indexOf('id="view-magic"');
  const qrAt = html.indexOf('<div class="wechat-qr">');
  assert.ok(teamAt > 0 && qrAt > teamAt, "QR block is inside the About Us (team) view");
  assert.ok(magicAt > 0 && qrAt < magicAt, "QR block is before the magic view, so it is inside the team section");
  const introEnd = html.indexOf('</section>', html.indexOf('id="view-intro"'));
  assert.ok(introEnd > 0 && qrAt > introEnd, "QR block is not in the intro section");
  // In-flow centred card, not an absolute corner: no absolute
  // positioning on .wechat-qr, width set with height auto so the
  // portrait poster keeps its ratio.
  assert.doesNotMatch(html, /\.wechat-qr\{position:absolute;/);
  assert.match(html, /\.wechat-qr img\{width:[^;]+;height:auto;/);
  assert.doesNotMatch(html, /\.wechat-qr img\{[^}]*height:96px/);
});

// --- FIX A: sold-out card inputs disabled ----------------------------------

function articleFor(html: string, productId: string): string {
  const parts = html.split("<article");
  const found = parts.find((p) => p.includes(`data-product-id="${productId}"`));
  assert.ok(found, `no card for ${productId}`);
  return found.split("</article>")[0] ?? "";
}

test("m8 FIX A: sold-out card disables radios, qty buttons and the note input; in-stock card does not", async () => {
  const db = seedDb();
  await db.setProductAvailable("geisha-dirty", 0, NOW);
  const page = await callWeb(db, new Request("https://shop.test/order"));
  assert.equal(page.status, 200);
  const soldOut = articleFor(page.text, "geisha-dirty");
  assert.ok(soldOut.includes('class="card soldout"'));
  assert.ok(/<input type="radio"[^>]* disabled/.test(soldOut), "option radios disabled");
  assert.ok(soldOut.includes('data-qty="-1"') && /data-qty="-1"[^>]*disabled/.test(soldOut), "- button disabled");
  assert.ok(/data-qty="\+1"[^>]*disabled/.test(soldOut), "+ button disabled");
  assert.ok(soldOut.includes("data-line-note disabled"), "note input disabled");
  assert.ok(/data-add disabled/.test(soldOut), "add button disabled (already was)");
  const inStock = articleFor(page.text, "geisha-sparkling-americano");
  assert.ok(!inStock.includes("disabled"), "in-stock card has no disabled inputs");
});

// --- FIX B: delist / 下架 ---------------------------------------------------

test("m8 FIX B: migration 0005 adds listed; seed products default to listed=1", async () => {
  const migration = readFileSync(`${ROOT}migrations/0005_m8_listed.sql`, "utf8");
  assert.match(migration, /ALTER TABLE products ADD COLUMN listed INTEGER NOT NULL DEFAULT 1;/);
  const db = liveDb();
  const products = await db.listProducts();
  assert.ok(products.length > 0);
  for (const p of products) assert.equal(p.listed, 1, `${p.product_id} defaults to listed`);
  const listed = await db.listListedProducts();
  assert.equal(listed.length, products.length);
});

test("m8 FIX B: delisted product is absent from menu/order pages but present in /admin; restoring brings it back", async () => {
  const db = seedDb();
  const { cookie, csrf } = await loginOwner(db);
  const headers = { cookie, "x-csrf-token": csrf };
  await db.setProductListed("geisha-dirty", 0, NOW);
  const menu = await callWeb(db, new Request("https://shop.test/api/menu"));
  assert.equal(menu.status, 200);
  const ids = (menu.json?.products as { product_id: string }[]).map((p) => p.product_id);
  assert.ok(!ids.includes("geisha-dirty"), "delisted product is not on /api/menu");
  assert.ok(ids.includes("geisha-sparkling-americano"));
  const orderPage = await callWeb(db, new Request("https://shop.test/order"));
  assert.ok(!orderPage.text.includes('data-product-id="geisha-dirty"'), "delisted product is not on the order page");
  const adminMenu = await callAdmin(db, new Request("https://shop.test/admin/menu", { headers: { cookie } }));
  assert.equal(adminMenu.status, 200);
  assert.ok(adminMenu.text.includes("geisha-dirty"), "delisted product is still in the admin list");
  assert.ok(adminMenu.text.includes("已下架"), "admin list marks it 已下架");
  assert.ok(adminMenu.text.includes("上架"), "admin offers 上架 to restore it");
  // Flip it back via the API: the product returns to the customer surfaces.
  const restored = await callAdmin(
    db,
    req("POST", "/api/admin/products/geisha-dirty/listed", { listed: 1 }, headers),
  );
  assert.equal(restored.status, 200, restored.text);
  const menu2 = await callWeb(db, new Request("https://shop.test/api/menu"));
  const ids2 = (menu2.json?.products as { product_id: string }[]).map((p) => p.product_id);
  assert.ok(ids2.includes("geisha-dirty"), "listed=1 restores the product");
  const missing = await callAdmin(
    db,
    req("POST", "/api/admin/products/no-such-drink/listed", { listed: 0 }, headers),
  );
  assert.equal(missing.status, 404);
  const badValue = await callAdmin(
    db,
    req("POST", "/api/admin/products/geisha-dirty/listed", { listed: 2 }, headers),
  );
  assert.equal(badValue.status, 400);
});

test("m8 FIX B: sold-out is distinct from delisted — a sold-out product still shows greyed", async () => {
  const db = seedDb();
  await db.setProductAvailable("geisha-dirty", 0, NOW);
  const menu = await callWeb(db, new Request("https://shop.test/api/menu"));
  const dirty = (menu.json?.products as { product_id: string; available: number }[]).find(
    (p) => p.product_id === "geisha-dirty",
  );
  assert.ok(dirty, "sold-out product is still on /api/menu");
  assert.equal(dirty.available, 0);
  const orderPage = await callWeb(db, new Request("https://shop.test/order"));
  const card = articleFor(orderPage.text, "geisha-dirty");
  assert.ok(card.includes('class="card soldout"'), "sold-out card shows greyed");
  // And an edit via /admin does not silently re-list a delisted product.
  await db.setProductListed("geisha-dirty", 0, NOW);
  const { cookie, csrf } = await loginOwner(db);
  const edited = await callAdmin(
    db,
    req("POST", "/api/admin/products/geisha-dirty", {
      name: "中烘瑰夏 Dirty",
      price_amount: 1700,
      option_groups: [],
      sort_order: 102,
    }, { cookie, "x-csrf-token": csrf }),
  );
  assert.equal(edited.status, 200, edited.text);
  const row = (await db.listProducts()).find((p) => p.product_id === "geisha-dirty");
  assert.equal(row?.listed, 0, "edit preserves the delisted state");
});
