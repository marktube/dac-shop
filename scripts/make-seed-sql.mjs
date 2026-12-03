#!/usr/bin/env node
// Generates scripts/seed.sql from the example files:
//   examples/dac/brand.json  -> settings rows
//   examples/dac/seed/menu.json -> products rows
// Usage:
//   node scripts/make-seed-sql.mjs > scripts/seed.sql
//   node scripts/make-seed-sql.mjs <example-dir> > <out.sql>   # e.g. examples/second-shop
//   wrangler d1 execute dac-shop --remote --file scripts/seed.sql
// (The wrangler step needs the deploy token — run it from the parent
// session, not from here. Run once on an empty shop database; the
// statements are upserts, so re-running only refreshes the same rows.)
// Regenerate after editing the example files; do not hand-edit seed.sql.
// The SQL emission lives in adapters/web/seed.ts (seedSql) so the M8
// install wizard can generate the same seed for any example shop.

import { readFileSync } from "node:fs";
import { seedSql } from "../adapters/web/seed.ts";

const root = new URL("..", import.meta.url).pathname;
const exampleDir = process.argv[2] ?? "examples/dac";
const brand = JSON.parse(readFileSync(`${root}${exampleDir}/brand.json`, "utf8"));
const menu = JSON.parse(readFileSync(`${root}${exampleDir}/seed/menu.json`, "utf8"));

console.log(seedSql(brand, menu, Date.now(), `${exampleDir}/brand.json + ${exampleDir}/seed/menu.json`));
