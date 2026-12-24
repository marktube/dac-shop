// `upgrade`, `backup`, `rollback` commands (M8). All three are
// deliberately boring: upgrade applies only migrations the state file
// has not recorded yet, backup dumps rows to a local JSON file, and
// rollback points the Worker at an earlier deployed version (or
// restores a backup file's settings/products rows). Nothing here
// deletes orders — rollback never drops order history.

import {
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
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
  /** API token for this run (upgrade passes it to wrangler deploy so
   *  the deploy uses the same account as the migrations — 2026-12-24
   *  audit, finding 54). Never written to a file. */
  token?: string;
  out?: (line: string) => void;
}

function outOf(opts: CommandOptions): (line: string) => void {
  return opts.out ?? ((line: string): void => console.log(line));
}

/** Prints the exact target a destructive command is about to touch
 *  (2026-12-24 audit, finding 41): the identifiers come from the
 *  state file, which may have arrived with a shared project folder,
 *  so the operator sees account / Worker / D1 before anything runs. */
function printTarget(out: (line: string) => void, state: WizardState, action: string): void {
  out(
    `目标（来自状态文件，请确认是你的店）：账号 ${state.accountId || "(未记录)"}，` +
      `Worker ${state.workerName}，D1 ${state.databaseId || "(未记录)"}，域名 ${state.domain || "(未记录)"} —— 即将${action}。`,
  );
}

/** Applies migrations the state file has not recorded yet, then
 *  redeploys. Returns the list of newly applied migration files. */
export async function runUpgrade(opts: CommandOptions): Promise<string[]> {
  const out = outOf(opts);
  const state = loadState(opts.statePath);
  printTarget(out, state, "补迁移并重新部署 Worker");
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
  // Bind the deploy to the same token + account as the migrations
  // above (2026-12-24 audit, finding 54), like the wizard's deploy
  // step — never wrangler's ambient stored login, which may be a
  // different account.
  const env: Record<string, string> = { CLOUDFLARE_ACCOUNT_ID: state.accountId };
  if (opts.token) env.CLOUDFLARE_API_TOKEN = opts.token;
  const deployed = await opts.runner.run("npx", ["wrangler", "deploy"], { cwd: opts.projectDir, env });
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

/** Writes the backup JSON owner-only (2026-12-24 audit, finding 40).
 *  The dump contains customer order PII, so the 0600 intent must hold
 *  for the file actually written: a pre-existing symlink is refused
 *  outright, a pre-existing regular file (the operator's own previous
 *  backup) is unlinked first, and the new file is created with
 *  O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW + fchmod 0600 — writeFileSync's
 *  mode alone applies only on creation and follows symlinks. */
export function writeBackupFile(filePath: string, content: string): void {
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(filePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(
        `备份目标 ${filePath} 已存在且不是普通文件（可能是符号链接）——拒绝写入，请换一个路径。`,
      );
    }
    unlinkSync(filePath);
  }
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags, 0o600);
  } catch (e) {
    throw new Error(
      `无法安全地创建备份文件 ${filePath}（${(e as Error).message}）——请换一个不存在的路径重试。`,
    );
  }
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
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
  writeBackupFile(filePath, JSON.stringify(data, null, 2) + "\n");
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
  printTarget(out, state, "回滚 Worker 版本");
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

/** Column allow-lists for restore, mirroring the tables runBackup
 *  dumps (migrations 0001-0008). Restore interpolates column names
 *  into SQL, so a crafted backup key must never reach a query
 *  (2026-12-24 audit): validateBackup rejects any key outside these
 *  lists, and any non-scalar value, before the first query runs. */
const BACKUP_COLUMNS: Record<"products" | "orders", readonly string[]> = {
  products: [
    "product_id", "name", "price_amount", "category", "series", "option_groups",
    "image_key", "available", "sort_order", "updated_at", "name_en", "badge",
    "tags", "description", "description_en", "tags_en", "badge_en", "listed", "line_id",
  ],
  orders: [
    "order_uuid", "request_hash", "pickup_no", "order_date", "identity_id", "source",
    "fulfillment_mode", "customer_name", "contact", "requested_at", "fulfillment_fields",
    "currency_unit", "minor_unit", "total_amount", "pay_level", "pay_status",
    "order_status", "note", "created_at", "updated_at", "requested_text",
  ],
};

/** Validates a parsed backup file against the fixed backup schema.
 *  Throws with a Chinese operator message on the first problem;
 *  returns the typed data when the whole file is clean. */
export function validateBackup(raw: unknown): BackupData {
  const bad = (why: string): Error => new Error(`备份文件不合法：${why}（未执行任何恢复）`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("顶层不是对象");
  const data = raw as Record<string, unknown>;
  const topKeys = new Set(["version", "workerName", "backedUpAt", "settings", "products", "orders"]);
  for (const key of Object.keys(data)) {
    if (!topKeys.has(key)) throw bad(`未知字段 ${key}`);
  }
  if (data.version !== 1) {
    throw new Error(`备份文件版本不受支持：${String(data.version)}`);
  }
  for (const key of ["workerName", "backedUpAt"] as const) {
    if (data[key] !== undefined && typeof data[key] !== "string") throw bad(`${key} 不是字符串`);
  }
  const scalar = (v: unknown): boolean =>
    v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
  if (!Array.isArray(data.settings)) throw bad("settings 不是数组");
  for (const s of data.settings as unknown[]) {
    if (typeof s !== "object" || s === null || Array.isArray(s)) throw bad("settings 行不是对象");
    const row = s as Record<string, unknown>;
    for (const key of Object.keys(row)) {
      if (key !== "key" && key !== "value") throw bad(`settings 未知字段 ${key}`);
    }
    if (typeof row.key !== "string" || typeof row.value !== "string") {
      throw bad("settings 的 key/value 必须是字符串");
    }
  }
  for (const table of ["products", "orders"] as const) {
    if (!Array.isArray(data[table])) throw bad(`${table} 不是数组`);
    const allowed = new Set(BACKUP_COLUMNS[table]);
    for (const r of data[table] as unknown[]) {
      if (typeof r !== "object" || r === null || Array.isArray(r)) throw bad(`${table} 行不是对象`);
      const row = r as Record<string, unknown>;
      const cols = Object.keys(row);
      if (cols.length === 0) throw bad(`${table} 有空行`);
      for (const col of cols) {
        if (!allowed.has(col)) throw bad(`${table} 未知列 ${col}`);
        if (!scalar(row[col])) throw bad(`${table}.${col} 不是标量值`);
      }
    }
  }
  return data as unknown as BackupData;
}

/** Restores a backup file's settings + products rows (upsert). Orders
 *  are append-only: they are re-inserted with INSERT OR IGNORE, so a
 *  restore never duplicates or deletes order history. The whole file
 *  is schema-validated before the first query (2026-12-24 audit), so
 *  a crafted or malformed backup cannot half-restore. */
export async function runRestoreBackup(opts: CommandOptions, filePath: string): Promise<void> {
  const out = outOf(opts);
  const state = loadState(opts.statePath);
  printTarget(out, state, "把备份恢复进 D1（settings/products 覆盖，orders 只增不删）");
  const data = validateBackup(JSON.parse(readFileSync(filePath, "utf8")) as unknown);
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
