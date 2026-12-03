// `upgrade`, `backup`, `rollback` commands (M8). All three are
// deliberately boring: upgrade applies only migrations the state file
// has not recorded yet, backup dumps rows to a local JSON file, and
// rollback points the Worker at an earlier deployed version (or
// restores a backup file's settings/products rows). Nothing here
// deletes orders — rollback never drops order history.

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CfClient } from "./cf.ts";
import { splitSqlStatements } from "./sql.ts";
import { loadState, saveState, type WizardState } from "./state.ts";
import type { Runner } from "./runner.ts";

export interface CommandOptions {
  cf: CfClient;
  runner: Runner;
  projectDir: string;
  statePath: string;
  out?: (line: string) => void;
}

function outOf(opts: CommandOptions): (line: string) => void {
  return opts.out ?? ((line: string): void => console.log(line));
}

/** Applies migrations the state file has not recorded yet, then
 *  redeploys. Returns the list of newly applied migration files. */
export async function runUpgrade(opts: CommandOptions): Promise<string[]> {
  const out = outOf(opts);
  const state = loadState(opts.statePath);
  // Best effort: pull the latest code first (a non-git dir just skips it).
  const pulled = await opts.runner.run("git", ["pull", "--ff-only"], { cwd: opts.projectDir });
  if (pulled.code !== 0) {
    out("git pull 失败或不是 git 仓库——跳过拉代码，只补迁移（请先手动更新代码）。");
  }
  const applied: string[] = [];
  const migrationsDir = join(opts.projectDir, "migrations");
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (state.appliedMigrations.includes(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    for (const stmt of splitSqlStatements(sql)) await opts.cf.d1Query(state.databaseId, stmt);
    state.appliedMigrations = [...state.appliedMigrations, file];
    applied.push(file);
    out(`迁移已补：${file}`);
  }
  saveState(opts.statePath, state);
  if (applied.length === 0) out("没有新迁移。");
  const deployed = await opts.runner.run("npx", ["wrangler", "deploy"], { cwd: opts.projectDir });
  if (deployed.code !== 0) throw new Error(`wrangler deploy 失败（exit ${deployed.code}）`);
  out("Worker 已重新部署。");
  return applied;
}

export interface BackupData {
  version: 1;
  workerName: string;
  backedUpAt: string;
  settings: { key: string; value: string }[];
  products: Record<string, unknown>[];
  orders: Record<string, unknown>[];
}

/** Dumps settings + products + orders to a local JSON file. */
export async function runBackup(opts: CommandOptions, filePath: string): Promise<BackupData> {
  const out = outOf(opts);
  const state = loadState(opts.statePath);
  const query = async (sql: string): Promise<Record<string, unknown>[]> => {
    const stmts = (await opts.cf.d1Query(state.databaseId, sql)) as {
      results?: Record<string, unknown>[];
    }[];
    return (stmts[0]?.results ?? []) as Record<string, unknown>[];
  };
  const data: BackupData = {
    version: 1,
    workerName: state.workerName,
    backedUpAt: new Date().toISOString(),
    settings: (await query("SELECT key, value FROM settings")) as { key: string; value: string }[],
    products: await query("SELECT * FROM products"),
    orders: await query("SELECT * FROM orders"),
  };
  writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  out(
    `备份已写到 ${filePath}（settings ${data.settings.length} 条，products ${data.products.length} 条，orders ${data.orders.length} 条）。`,
  );
  return data;
}

/** Points the Worker at an earlier deployed version (the previous one
 *  by default). Order history is untouched. */
export async function runRollback(
  opts: CommandOptions,
  versionId?: string,
): Promise<{ script: string; versionId: string; number: number }> {
  const out = outOf(opts);
  const state = loadState(opts.statePath);
  const versions = await opts.cf.listWorkerVersions(state.workerName);
  if (versions.length < 2 && !versionId) {
    throw new Error("只有一个已部署版本，没有可回滚的上一个版本。");
  }
  const target =
    versionId !== undefined
      ? versions.find((v) => v.id === versionId)
      : versions[1];
  if (!target) throw new Error(`找不到版本 ${versionId ?? "(上一个)"}。`);
  await opts.cf.deployWorkerVersion(state.workerName, target.id);
  out(`已回滚到版本 #${target.number} (${target.id})。`);
  return { script: state.workerName, versionId: target.id, number: target.number };
}

/** Restores a backup file's settings + products rows (upsert). Orders
 *  are append-only: they are re-inserted with INSERT OR IGNORE, so a
 *  restore never duplicates or deletes order history. */
export async function runRestoreBackup(opts: CommandOptions, filePath: string): Promise<void> {
  const out = outOf(opts);
  const state = loadState(opts.statePath);
  const data = JSON.parse(readFileSync(filePath, "utf8")) as BackupData;
  if (data.version !== 1) throw new Error(`备份文件版本不受支持：${String(data.version)}`);
  const q = (v: string): string => `'${v.replace(/'/g, "''")}'`;
  for (const s of data.settings) {
    await opts.cf.d1Query(
      state.databaseId,
      `INSERT INTO settings (key, value, version) VALUES (${q(s.key)}, ${q(s.value)}, 1) ` +
        `ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    );
  }
  out(`settings 已恢复 ${data.settings.length} 条。`);
  for (const p of data.products) {
    const cols = Object.keys(p);
    const vals = cols.map((c) => {
      const v = p[c] as unknown;
      if (v === null || v === undefined) return "NULL";
      if (typeof v === "number") return String(v);
      return q(String(v));
    });
    await opts.cf.d1Query(
      state.databaseId,
      `INSERT OR REPLACE INTO products (${cols.join(", ")}) VALUES (${vals.join(", ")});`,
    );
  }
  out(`products 已恢复 ${data.products.length} 条。`);
  for (const o of data.orders) {
    const cols = Object.keys(o);
    const vals = cols.map((c) => {
      const v = o[c] as unknown;
      if (v === null || v === undefined) return "NULL";
      if (typeof v === "number") return String(v);
      return q(String(v));
    });
    await opts.cf.d1Query(
      state.databaseId,
      `INSERT OR IGNORE INTO orders (${cols.join(", ")}) VALUES (${vals.join(", ")});`,
    );
  }
  out(`orders 已恢复 ${data.orders.length} 条（已存在的不重复写）。`);
}
