import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryShopDb, type ShopDb } from "../adapters/web/db.ts";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import {
  ADMIN_COOKIE_NAME,
  adminSessionCookie,
  deriveCsrfToken,
  hashPassphrase,
  hashSessionToken,
  parseCookies,
} from "../adapters/web/auth.ts";
import { validateProduct, MenuError } from "../core/menu.ts";
import { priceOrder, PricingError, type MenuProductForPricing } from "../core/order.ts";
import { buildMenuText, MAX_MENU_TEXT_CHARS } from "../adapters/ai/prompt.ts";
import {
  deliverPendingAlerts,
  truncateUtf8Bytes,
  MAX_OUTBOX_ATTEMPTS,
  MAX_WECOM_TEXT_BYTES,
} from "../adapters/notify/wecom.ts";
import { validateBackup } from "../cli/src/commands.ts";
import { settingsFromSeedBrand } from "../adapters/web/seed.ts";
import type { ProductRow } from "../adapters/web/db.ts";

// Regression tests for the 12 medium findings of the 2026-12-24
// security audit (Cloudflare security-audit skill, commit 927cdb5).

const ROOT = new URL("..", import.meta.url).pathname;
const NOW = Date.parse("2026-12-24T10:00:00+08:00");

// --- 3+4: answer-retry claim is atomic ------------------------------------

test("audit-medium: retry claim lands once, then refuses (cap/status/expiry)", async () => {
  const db = new MemoryShopDb();
  await db.insertWxMessageWithAnswer(
    {
      msg_id: "m1",
      dedup_key: "d1",
      openid_hash: "o1",
      msg_type: "text",
      content: "q",
      answer_id: "hash1",
      reply_body: null,
      received_at: NOW,
      status: "done",
    },
    {
      id: "hash1",
      openid_hash: "o1",
      question: "q",
      token_hash: "hash1",
      status: "pending",
      created_at: NOW,
      expires_at: NOW + 72 * 3600_000,
    },
    { task_id: "t1", openid_hash: "o1", question: "q", answer_id: "hash1", created_at: NOW },
  );
  await db.finishAiAnswer("hash1", { status: "failed" }, NOW);
  // First claim wins; a concurrent duplicate (same stale view) loses.
  assert.equal(await db.resetAnswerForRetry("hash1", NOW, 2), true);
  assert.equal(await db.resetAnswerForRetry("hash1", NOW, 2), false);
  assert.equal((await db.getAnswerByTokenHash("hash1"))?.retry_count, 1);
  // Fail again: second claim ok, third hits the cap.
  await db.finishAiAnswer("hash1", { status: "failed" }, NOW);
  assert.equal(await db.resetAnswerForRetry("hash1", NOW, 2), true);
  await db.finishAiAnswer("hash1", { status: "failed" }, NOW);
  assert.equal(await db.resetAnswerForRetry("hash1", NOW, 2), false);
  // Expired answers never claim.
  assert.equal(await db.resetAnswerForRetry("hash1", NOW + 73 * 3600_000, 99), false);
});

// --- 5: archive webhook fails closed ---------------------------------------

test("audit-medium: archive server refuses short token / missing appId", () => {
  const dir = mkdtempSync(join(tmpdir(), "wxbot-archive-"));
  copyFileSync(join(ROOT, "archive/board-wxbot-server.js"), join(dir, "board-wxbot-server.js"));
  const home = join(dir, "home");
  mkdirSync(join(home, ".dsh"), { recursive: true });
  const run = (token: string, appId: string): string => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ token, port: 0 }));
    writeFileSync(
      join(home, ".dsh/.credentials.yaml"),
      (appId ? `WX_OFFICIAL_ACC_APPID: ${appId}\n` : "") +
        `WX_OFFICIAL_ACC_ENC_AES_KEY: ${"A".repeat(43)}\n`,
    );
    try {
      execFileSync("node", [join(dir, "board-wxbot-server.js")], {
        env: { ...process.env, HOME: home },
        timeout: 5000,
        encoding: "utf8",
      });
      return "";
    } catch (e) {
      const err = e as { stderr?: string; stdout?: string };
      return `${err.stderr ?? ""}${err.stdout ?? ""}`;
    }
  };
  assert.match(run("short", "wx123"), /token 缺失或太短/);
  assert.match(run("", "wx123"), /token 缺失或太短/);
  assert.match(run("a".repeat(32), ""), /WX_OFFICIAL_ACC_APPID 未配置/);
});

// --- 6: backup restore allow-list ------------------------------------------

test("audit-medium: backup validation rejects crafted keys before any query", () => {
  const good = {
    version: 1,
    workerName: "shop",
    backedUpAt: "2026-12-24T00:00:00Z",
    settings: [{ key: "brand.name", value: "x" }],
    products: [{ product_id: "p1", name: "拿铁", price_amount: 1600 }],
    orders: [{ order_uuid: "u1", total_amount: 1600, note: null }],
  };
  assert.equal(validateBackup(good).products.length, 1);
  const crafted = structuredClone(good) as typeof good;
  (crafted.products[0] as Record<string, unknown>)[
    "name) VALUES ((SELECT value FROM settings LIMIT 1)) --"
  ] = "x";
  assert.throws(() => validateBackup(crafted), /未知列/);
  const unknownTop = { ...good, sessions: [] };
  assert.throws(() => validateBackup(unknownTop), /未知字段/);
  const nonScalar = structuredClone(good) as typeof good;
  (nonScalar.orders[0] as Record<string, unknown>).note = { nested: true };
  assert.throws(() => validateBackup(nonScalar), /不是标量/);
  const badSettings = { ...good, settings: [{ key: "k", value: 1 }] };
  assert.throws(() => validateBackup(badSettings), /必须是字符串/);
});

// --- 7: finite default limits seeded ----------------------------------------

test("audit-medium: example brands seed finite default order limits", () => {
  for (const example of ["dac", "second-shop"]) {
    const brand = JSON.parse(readFileSync(`${ROOT}examples/${example}/brand.json`, "utf8"));
    const settings = settingsFromSeedBrand(brand);
    assert.equal(settings["limits.max_open_orders"], "20", example);
    assert.equal(settings["limits.max_orders_per_min"], "10", example);
  }
});

// --- 8: option-group pricing rules ------------------------------------------

const pricingMenu: Record<string, MenuProductForPricing> = {
  drink: {
    product_id: "drink",
    price_amount: 1000,
    available: 1,
    option_groups: [
      {
        id: "temperature",
        required: true,
        options: [
          { id: "hot", price_delta: 0 },
          { id: "iced", price_delta: 0 },
        ],
      },
      {
        id: "extra",
        required: false,
        options: [
          { id: "shot", price_delta: 300 },
          { id: "oat", price_delta: 200 },
        ],
      },
    ],
  },
};

test("audit-medium: pricing enforces required/exactly-one/no-duplicate groups", () => {
  const invalid = (options: { option_id: string; price_delta: number }[]): void =>
    assert.throws(
      () => priceOrder([{ product_id: "drink", qty: 1, options }], pricingMenu),
      (e: unknown) => e instanceof PricingError && e.code === "OPTION_INVALID",
    );
  invalid([]); // required group omitted
  invalid([{ option_id: "shot", price_delta: 300 }]); // required omitted, optional present
  invalid([
    { option_id: "hot", price_delta: 0 },
    { option_id: "iced", price_delta: 0 },
  ]); // two from one group
  invalid([
    { option_id: "hot", price_delta: 0 },
    { option_id: "hot", price_delta: 0 },
  ]); // duplicate
  invalid([
    { option_id: "hot", price_delta: 0 },
    { option_id: "shot", price_delta: 300 },
    { option_id: "oat", price_delta: 200 },
  ]); // two from optional group
  // Valid configurations price as before.
  assert.equal(
    priceOrder([{ product_id: "drink", qty: 1, options: [{ option_id: "hot", price_delta: 0 }] }], pricingMenu)
      .total_amount,
    1000,
  );
  assert.equal(
    priceOrder(
      [
        {
          product_id: "drink",
          qty: 2,
          options: [
            { option_id: "iced", price_delta: 0 },
            { option_id: "shot", price_delta: 300 },
          ],
        },
      ],
      pricingMenu,
    ).total_amount,
    2600,
  );
});

test("audit-medium: validateProduct rejects cross-group option id reuse", () => {
  assert.throws(
    () =>
      validateProduct({
        product_id: "p",
        name: "拿铁",
        price_amount: 100,
        option_groups: [
          { id: "a", name: "A", required: true, options: [{ id: "x", label: "X", price_delta: 0 }] },
          { id: "b", name: "B", required: false, options: [{ id: "x", label: "X2", price_delta: 500 }] },
        ],
      }),
    (e: unknown) => e instanceof MenuError && e.code === "DUPLICATE_OPTION",
  );
});

// --- 9: name cap + menu text cap --------------------------------------------

test("audit-medium: product name capped at 100 chars; menu text truncated", () => {
  assert.throws(
    () => validateProduct({ product_id: "p", name: "x".repeat(101), price_amount: 100 }),
    (e: unknown) => e instanceof MenuError && e.code === "INVALID_PRODUCT",
  );
  assert.throws(
    () =>
      validateProduct({
        product_id: "p",
        name: "拿铁",
        name_en: "y".repeat(101),
        price_amount: 100,
      }),
    (e: unknown) => e instanceof MenuError && e.code === "INVALID_PRODUCT",
  );
  validateProduct({ product_id: "p", name: "x".repeat(100), price_amount: 100 });

  const row = (name: string): ProductRow =>
    ({
      product_id: name,
      name,
      name_en: null,
      price_amount: 100,
      category: null,
      series: null,
      line_id: null,
      badge: null,
      tags: "[]",
      description: "d".repeat(500),
      description_en: null,
      tags_en: null,
      badge_en: null,
      option_groups: "[]",
      image_key: null,
      available: 1,
      listed: 1,
      sort_order: 1,
      updated_at: NOW,
    }) as ProductRow;
  const text = buildMenuText(
    Array.from({ length: 100 }, (_, i) => row(`p${i}`)),
    "CNY",
    100,
  );
  assert.ok(text.length <= MAX_MENU_TEXT_CHARS + 20, `menu text ${text.length} chars`);
  assert.match(text, /已截断/);
  // Normal menu unchanged.
  assert.match(buildMenuText([row("拿铁")], "CNY", 100), /拿铁/);
});

// --- 10: WeCom truncation + attempt cap --------------------------------------

test("audit-medium: wecom text truncates under the byte limit; poison rows fail out", async () => {
  const long = "咖".repeat(2000); // 6000 UTF-8 bytes
  const cut = truncateUtf8Bytes(long, MAX_WECOM_TEXT_BYTES);
  assert.ok(new TextEncoder().encode(cut).length <= MAX_WECOM_TEXT_BYTES);
  assert.ok(cut.endsWith("…"));
  assert.equal(truncateUtf8Bytes("短", MAX_WECOM_TEXT_BYTES), "短");

  const marks: [number, string, number][] = [];
  const stub = {
    listPendingOutbox: async () => [
      { id: 1, order_uuid: "u1", channel: "wecom", status: "pending", attempts: MAX_OUTBOX_ATTEMPTS - 1, created_at: NOW },
      { id: 2, order_uuid: "u2", channel: "wecom", status: "pending", attempts: 0, created_at: NOW },
    ],
    getOrderByUuid: async (uuid: string) => ({
      order_uuid: uuid,
      pickup_no: "001",
      items: [],
      fulfillment_mode: "pickup",
      fulfillment_fields: null,
      requested_text: null,
      customer_name: null,
      note: null,
      total_amount: 100,
      currency_unit: "CNY",
      minor_unit: 100,
    }),
    claimOutbox: async () => true,
    markOutbox: async (id: number, status: string, attempts: number) => {
      marks.push([id, status, attempts]);
    },
  } as unknown as ShopDb;
  const failing = async (): Promise<Response> =>
    new Response(JSON.stringify({ errcode: 40001, errmsg: "bad" }), { status: 200 });
  await deliverPendingAlerts(stub, { webhookUrl: "https://example.invalid/hook", fetchFn: failing });
  // Row 1 exhausts its attempts -> failed; row 2 stays pending.
  assert.deepEqual(marks, [
    [1, "failed", MAX_OUTBOX_ATTEMPTS],
    [2, "pending", 1],
  ]);
});

// --- 11: session recheck after body read -------------------------------------

const SALT = "test-salt-medium";
const PASSPHRASE = "correct horse battery staple";
const ENV: AdminEnv = {
  passphraseHash: hashPassphrase(PASSPHRASE, SALT),
  passphraseSalt: SALT,
  version: "test",
};

async function loginOwner(db: MemoryShopDb): Promise<{ token: string; cookie: string; csrf: string }> {
  const form = new FormData();
  form.set("passphrase", PASSPHRASE);
  // Double-submit pair (2026-12-24 audit).
  form.set("_csrf", "test-form-csrf-token-0123456789abcdef");
  const res = await handleAdminRequest(
    new Request("https://shop.test/admin/login", {
      method: "POST",
      headers: { cookie: "__Host-form_csrf=test-form-csrf-token-0123456789abcdef" },
      body: form,
    }),
    db,
    ENV,
    { now: () => NOW },
  );
  assert.equal(res.status, 302);
  const m = new RegExp(`${ADMIN_COOKIE_NAME}=([^;]+)`).exec(res.headers.get("set-cookie") ?? "");
  assert.ok(m, "session cookie issued");
  const token = decodeURIComponent(m[1] as string);
  return { token, cookie: `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`, csrf: deriveCsrfToken(token) };
}

test("audit-medium: revocation during body wait stops the JSON action", async () => {
  const db = new MemoryShopDb();
  const { token, cookie, csrf } = await loginOwner(db);
  // Body stream revokes the session as it is read — i.e. after
  // resolveSession, before dispatch.
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await db.revokeSession(hashSessionToken(token));
      controller.enqueue(new TextEncoder().encode("{}"));
      controller.close();
    },
  });
  const req = new Request("https://shop.test/api/admin/staff-codes", {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" },
    body: stream,
    // Node fetch requires duplex for stream bodies.
    duplex: "half",
  } as RequestInit);
  const res = await handleAdminRequest(req, db, ENV, { now: () => NOW });
  assert.equal(res.status, 401);
});

// --- 12: generation-bound owner login ----------------------------------------

test("audit-medium: owner session insert is bound to passphrase generation", async () => {
  const db = new MemoryShopDb();
  const session = {
    idHash: "owner-session-1",
    identityId: null,
    role: "owner",
    expiresAt: NOW + 3600_000,
    createdAt: NOW,
  };
  // Default generation "0" (no settings row yet).
  assert.equal(await db.createOwnerSessionIfGeneration(session, "0"), true);
  // Rotation bumps the generation: a login that read "0" now fails.
  await db.setSetting("admin.passphrase_generation", "1");
  assert.equal(
    await db.createOwnerSessionIfGeneration({ ...session, idHash: "owner-session-2" }, "0"),
    false,
  );
  assert.equal(await db.getSessionByHash("owner-session-2"), null);
  // A login under the new generation succeeds.
  assert.equal(
    await db.createOwnerSessionIfGeneration({ ...session, idHash: "owner-session-3" }, "1"),
    true,
  );
});

// --- 13: cookie name + parsing ------------------------------------------------

test("audit-medium: __Host- cookie; malformed/duplicate cookies fail closed", () => {
  assert.equal(ADMIN_COOKIE_NAME, "__Host-admin_session");
  const cookie = adminSessionCookie("tok123", 3600);
  assert.match(cookie, /^__Host-admin_session=tok123; /);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /Path=\//);
  assert.doesNotMatch(cookie, /Domain=/);
  // Malformed percent-encoding: absent, no throw.
  assert.deepEqual(parseCookies("__Host-admin_session=%E0%A4%A"), {});
  assert.deepEqual(parseCookies("a=%zz; b=ok"), { b: "ok" });
  // Duplicate name (tossing): dropped entirely.
  assert.deepEqual(parseCookies("__Host-admin_session=good; __Host-admin_session=evil"), {});
  assert.deepEqual(parseCookies("a=1; b=2"), { a: "1", b: "2" });
});
