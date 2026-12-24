// Shared test harness: a minimal D1 binding over node:sqlite (same SQL
// dialect as D1) + a live seeded database (0001 + 0002 + seed.sql).
// Imported by test files that need real SQL; it is not itself a test
// (the file name does not match *.test.ts).

import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { D1ShopDb, type D1Like, type D1PreparedStatement } from "../adapters/web/db.ts";

const ROOT = new URL("..", import.meta.url).pathname;

export class SqliteD1 implements D1Like {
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

  async batch<T>(
    statements: D1PreparedStatement[],
  ): Promise<{ results: T[]; meta?: { changes?: number; last_row_id?: number | string } }[]> {
    // D1 runs a batch atomically; emulate with an explicit transaction.
    // Real D1 returns per-statement meta (changes) — pass it through so
    // conditional-claim code paths see the same signal (2026-12-24).
    const out: { results: T[]; meta?: { changes?: number; last_row_id?: number | string } }[] = [];
    this.db.exec("BEGIN");
    try {
      for (const s of statements) {
        const r = await s.run();
        out.push({
          results: (r.meta?.last_row_id !== undefined ? [{ id: r.meta.last_row_id }] : []) as T[],
          ...(r.meta !== undefined ? { meta: r.meta } : {}),
        });
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return out;
  }
}

/** A D1ShopDb over an in-memory SQLite DB with migrations + seed applied. */
export function liveDb(): D1ShopDb {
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
