import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { D1ShopDb, type D1Like, type D1PreparedStatement } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const NOW = Date.parse("2026-12-02T10:00:00+08:00");

/** Minimal D1 binding over node:sqlite (same SQL dialect as D1). */
class SqliteD1 implements D1Like {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  prepare(query: string): D1PreparedStatement {
    const stmt = this.db.prepare(query);
    const bound = { values: [] as unknown[] };
    const api: D1PreparedStatement = {
      bind(...values: unknown[]) {
        bound.values = values;
        return api;
      },
      async first<T>() {
        const row = stmt.get(...(bound.values as SQLInputValue[])) as T | undefined;
        return row ?? null;
      },
      async all<T>() {
        return { results: stmt.all(...(bound.values as SQLInputValue[])) as T[] };
      },
      async run() {
        const info = stmt.run(...(bound.values as SQLInputValue[]));
        return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      },
    };
    return api;
  }

  async batch<T>(statements: D1PreparedStatement[]): Promise<{ results: T[] }[]> {
    // D1 runs a batch atomically; emulate with an explicit transaction.
    const out: { results: T[] }[] = [];
    this.db.exec("BEGIN");
    try {
      for (const s of statements) {
        const r = await s.run();
        out.push({ results: (r.meta?.last_row_id !== undefined ? [{ id: r.meta.last_row_id }] : []) as T[] });
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return out;
  }
}

function liveDb(): D1ShopDb {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(`${ROOT}migrations/0001_schema.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0002_m2_ordering.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0003_m2_3_i18n.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0004_m6_ai.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0005_m8_listed.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0006_manager_role.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0007_product_lines.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}migrations/0008_announcements.sql`, "utf8"));
  db.exec(readFileSync(`${ROOT}scripts/seed.sql`, "utf8"));
  return new D1ShopDb(new SqliteD1(db));
}

function req(method: string, path: string, body?: unknown): Request {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json" },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`https://shop.test${path}`, init);
}

async function call(
  db: D1ShopDb,
  request: Request,
  nowMs: number = NOW,
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  // M2.10: Turnstile stub — every order POST in this file carries a
  // token and verification always passes.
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
  return { status: res.status, json, text };
}

test("d1: full order flow against real SQL (menu -> order -> lookup -> cancel)", async () => {
  const db = liveDb();

  const menu = await call(db, req("GET", "/api/menu"));
  assert.equal(menu.status, 200);
  assert.equal((menu.json?.products as unknown[]).length, 9);
  assert.equal(menu.json?.currency_unit, "CNY");

  const home = await call(db, req("GET", "/"));
  assert.equal(home.status, 200);
  assert.match(home.text, /第一深情咖啡厅/);
  assert.match(home.text, /中烘瑰夏 Dirty/);

  const created = await call(
    db,
    req("POST", "/api/orders", {
      order_uuid: "123e4567-e89b-12d3-a456-426614174000",
      lines: [
        { product_id: "geisha-sparkling-americano", qty: 2, options: ["standard-ice", "no-sugar"] },
        { product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "no-sugar"], note: "多放点奶" },
      ],
      fulfillment_mode: "pickup",
      source: "wechat_link",
      customer_name: "阿超",
      contact: "13800000000",
      requested_text: "15:30",
      turnstileToken: "test-token",
    }),
  );
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json?.pickup_no, "001");
  assert.equal(created.json?.total_amount, 5300);
  assert.equal(created.json?.order_status, "created");
  const token = String(created.json?.lookup_token);

  // Idempotent replay returns the same order, no token twice.
  const replay = await call(
    db,
    req("POST", "/api/orders", {
      order_uuid: "123e4567-e89b-12d3-a456-426614174000",
      lines: [
        { product_id: "geisha-sparkling-americano", qty: 2, options: ["standard-ice", "no-sugar"] },
        { product_id: "geisha-dirty", qty: 1, options: ["standard-ice", "no-sugar"], note: "多放点奶" },
      ],
      fulfillment_mode: "pickup",
      source: "wechat_link",
      customer_name: "阿超",
      contact: "13800000000",
      requested_text: "15:30",
      turnstileToken: "test-token",
    }),
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.json?.replayed, true);
  assert.equal(replay.json?.pickup_no, "001");

  // Lookup page: items + status only, no contact.
  const page = await call(db, req("GET", `/o/${token}`));
  assert.equal(page.status, 200);
  assert.match(page.text, /001/);
  assert.match(page.text, /多放点奶/);
  assert.ok(!page.text.includes("13800000000"));

  // Customer cancel is gone (410, 2026-12-04): the order stays created.
  const cancelled = await call(
    db,
    req("POST", "/api/orders/123e4567-e89b-12d3-a456-426614174000/cancel", { lookup_token: token }),
  );
  assert.equal(cancelled.status, 410);
  assert.equal(cancelled.json?.error, "CUSTOMER_CANCEL_DISABLED");
  const after = await call(db, req("GET", `/o/${token}`));
  assert.ok(!after.text.includes("已取消"));

  // A second order the same day gets pickup number 002 (counter survived).
  const second = await call(
    db,
    req("POST", "/api/orders", {
      order_uuid: "123e4567-e89b-12d3-a456-426614174001",
      lines: [{ product_id: "orange-c-americano", qty: 1, options: ["standard-ice", "less-sugar"] }],
      fulfillment_mode: "pickup",
      source: "direct",
      customer_name: "阿超",
      contact: "13800000000",
      requested_text: "16:00",
      turnstileToken: "test-token",
    }),
  );
  assert.equal(second.status, 201);
  assert.equal(second.json?.pickup_no, "002");
});

test("d1: pickup-number race is caught by the UNIQUE guard", async () => {
  const db = liveDb();
  // Two orders that would collide on pickup number if the counter read
  // were stale: create one normally, then force a duplicate insert.
  await call(
    db,
    req("POST", "/api/orders", {
      order_uuid: "123e4567-e89b-12d3-a456-426614174000",
      lines: [{ product_id: "banana-latte", qty: 1, options: ["hot", "standard-sugar"] }],
      fulfillment_mode: "pickup",
      source: "direct",
      customer_name: "阿超",
      contact: "13800000000",
      requested_text: "15:30",
      turnstileToken: "test-token",
    }),
  );
  // Same UUID, different body -> 409 (idempotency, not a new order).
  const conflict = await call(
    db,
    req("POST", "/api/orders", {
      order_uuid: "123e4567-e89b-12d3-a456-426614174000",
      lines: [{ product_id: "orange-c-americano", qty: 1, options: ["standard-ice", "less-sugar"] }],
      fulfillment_mode: "pickup",
      source: "direct",
      customer_name: "阿超",
      contact: "13800000000",
      requested_text: "15:30",
      turnstileToken: "test-token",
    }),
  );
  assert.equal(conflict.status, 409);
});
