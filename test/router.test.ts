// Router regression test: the Worker entry point (src/index.ts) must route
// the staff/manager area paths to the admin handler. The /staff move once
// shipped with the routes live in handleAdminRequest but the entry point
// still only routed /admin* there — so /staff/join 404d in production
// while every handleAdminRequest-level test passed. These tests go through
// the real fetch entry point so a routing gap cannot slip through again.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import { SqliteD1 } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname;

function env() {
  const db = new DatabaseSync(":memory:");
  for (const m of ["0001_schema.sql", "0002_m2_ordering.sql", "0003_m2_3_i18n.sql", "0004_m6_ai.sql", "0005_m8_listed.sql", "0006_manager_role.sql", "0007_product_lines.sql"]) {
    db.exec(readFileSync(`${ROOT}migrations/${m}`, "utf8"));
  }
  db.exec(readFileSync(`${ROOT}scripts/seed.sql`, "utf8"));
  return { DB: new SqliteD1(db) };
}

test("router: /staff/join renders (not 404) through the Worker entry point", async () => {
  const res = await worker.fetch(new Request("https://shop.test/staff/join"), env() as never);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /action="\/staff\/join"/);
});

test("router: unauthenticated /staff redirects to /staff/join", async () => {
  const res = await worker.fetch(new Request("https://shop.test/staff"), env() as never);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/staff/join");
});

test("router: /admin/staff/join redirects to /staff/join", async () => {
  const res = await worker.fetch(new Request("https://shop.test/admin/staff/join"), env() as never);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/staff/join");
});

test("router: /manager/join renders (not 404) through the Worker entry point", async () => {
  const res = await worker.fetch(new Request("https://shop.test/manager/join"), env() as never);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /action="\/manager\/join"/);
  assert.match(html, /产品经理加入/);
});

test("router: unauthenticated /manager redirects to /manager/join", async () => {
  const res = await worker.fetch(new Request("https://shop.test/manager"), env() as never);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/manager/join");
});
