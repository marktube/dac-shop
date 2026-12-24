// Admin product create/edit must never crash on the missing English
// fields (2026-12-03: every admin product save failed with Worker 1101
// because productInputFromBody left description_en/tags_en/badge_en as
// undefined and D1/SQLite .bind() rejects undefined). The admin edit
// form has no fields for them, so an edit preserves the stored English
// copy and a create stores null / [].
import test from "node:test";
import assert from "node:assert/strict";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import { RateLimiter, deriveCsrfToken, hashPassphrase } from "../adapters/web/auth.ts";
import { liveDb } from "./helpers.ts";

const NOW = Date.parse("2026-12-02T10:00:00+08:00");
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
    // Non-JSON (e.g. a raw Worker error page) — the test asserts on it.
  }
  return { status: res.status, json, text };
}

test("admin product edit without _en fields saves and keeps the English copy", async () => {
  const db = liveDb();
  const auth = await loginOwner(db);
  const before = (await db.listProducts()).find((p) => p.product_id === "geisha-sparkling-americano");
  assert.ok(before, "seeded product should exist");
  assert.ok(before.description_en, "seeded product should have English copy");
  const groups = JSON.parse(before.option_groups) as {
    id: string;
    options: { id: string; label: string; price_delta: number }[];
  }[];
  for (const g of groups) for (const o of g.options) if (o.label === "无糖") o.label = "不另外加糖";
  // Exactly what the admin edit form sends: no description_en /
  // tags_en / badge_en fields.
  const out = await callAdmin(db, "POST", "/api/admin/products/geisha-sparkling-americano", {
    name: before.name,
    price_amount: before.price_amount,
    tags: JSON.parse(before.tags),
    option_groups: groups,
    sort_order: before.sort_order,
    available: before.available,
  }, auth);
  assert.equal(out.status, 200, `expected 200, got ${out.status}: ${out.text.slice(0, 200)}`);
  assert.ok(out.json, "the response must be JSON, not a raw Worker error page");
  const after = (await db.listProducts()).find((p) => p.product_id === "geisha-sparkling-americano");
  assert.ok(after?.option_groups.includes("不另外加糖"), "the new label should be stored");
  assert.ok(!after?.option_groups.includes("无糖"), "the old label should be gone");
  assert.equal(after?.description_en, before.description_en, "English description is preserved on edit");
  assert.equal(after?.tags_en, before.tags_en, "English tags are preserved on edit");
  assert.equal(after?.badge_en, before.badge_en, "English badge is preserved on edit");
});

test("admin product create without _en fields saves with null / [] English copy", async () => {
  const db = liveDb();
  const auth = await loginOwner(db);
  const out = await callAdmin(db, "POST", "/api/admin/products", {
    product_id: "test-new-latte",
    name: "测试新品",
    price_amount: 1500,
    tags: [],
    option_groups: [],
    sort_order: 99,
    available: 1,
  }, auth);
  assert.equal(out.status, 201, `expected 201, got ${out.status}: ${out.text.slice(0, 200)}`);
  const created = (await db.listProducts()).find((p) => p.product_id === "test-new-latte");
  assert.ok(created, "the new product should exist");
  assert.equal(created.description_en, null, "missing English description stores null");
  assert.equal(created.badge_en, null, "missing English badge stores null");
  assert.equal(created.tags_en, "[]", "missing English tags store []");
});
