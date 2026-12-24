// `doctor` command (M8). Checks a deployed shop end to end and
// reports pass/fail per check: token, D1, R2, queues, Worker, secrets
// (by NAME only — Cloudflare never returns values and the wizard
// never asks for them), migrations, and public reachability. A
// failing check prints what to do next; nothing here writes anything.

import { CfClient } from "./cf.ts";
import type { FetchFn } from "./cf.ts";
import { isValidDomain } from "./validate.ts";

export interface DoctorCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface DoctorOptions {
  cf: CfClient;
  fetchFn: FetchFn;
  workerName: string;
  domain: string;
  /** Expected D1 tables (migrations applied <=> these exist). */
  expectedTables: string[];
  /** Expected Worker secret names (checked by name only). */
  expectedSecrets: string[];
  /** Storage provider for this shop (R2 check is skipped for FlareDrive). */
  storageProvider: "r2" | "flaredrive";
}

export const CORE_TABLES = [
  "settings",
  "products",
  "product_lines",
  "announcements",
  "orders",
  "order_items",
  "order_events",
  "sessions",
  "answers",
  "ai_tasks",
];

export const EXPECTED_SECRETS = [
  "ADMIN_PASSPHRASE_HASH",
  "ADMIN_PASSPHRASE_SALT",
];

export async function runDoctor(opts: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const push = (id: string, label: string, ok: boolean, detail: string): void => {
    checks.push({ id, label, ok, detail });
  };

  // 1. Token.
  try {
    const verified = await opts.cf.verifyToken();
    push("token", "Cloudflare API Token 有效", verified.status === "active", `status=${verified.status}`);
  } catch (e) {
    push("token", "Cloudflare API Token 有效", false, (e as Error).message);
    return checks;
  }

  // 2. D1 + migrations.
  try {
    const dbs = await opts.cf.listD1Databases();
    const db = dbs.find((d) => d.name === opts.workerName);
    if (!db) {
      push("d1", "D1 数据库存在", false, `没有找到名为 ${opts.workerName} 的库（向导的 provision 步骤会建）`);
    } else {
      // The D1 query API returns an array of per-statement results.
      const stmts = (await opts.cf.d1Query(
        db.uuid,
        "SELECT name FROM sqlite_master WHERE type='table'",
      )) as { results?: { name: string }[] }[];
      const tables = new Set(((stmts[0]?.results ?? []) as { name: string }[]).map((r) => r.name));
      const missing = opts.expectedTables.filter((t) => !tables.has(t));
      push(
        "d1",
        "D1 数据库存在，迁移已跑完",
        missing.length === 0,
        missing.length === 0
          ? `${tables.size} 张表`
          : `缺表：${missing.join(", ")}（跑 npx create-dac-shop upgrade 补迁移）`,
      );
    }
  } catch (e) {
    push("d1", "D1 数据库存在", false, (e as Error).message);
  }

  // 3. R2 (skipped for FlareDrive shops).
  if (opts.storageProvider === "r2") {
    try {
      const buckets = await opts.cf.listR2Buckets();
      const bucket = `${opts.workerName}-assets`;
      push("r2", "R2 桶存在", buckets.some((b) => b.name === bucket), bucket);
    } catch (e) {
      push("r2", "R2 桶存在", false, (e as Error).message);
    }
  } else {
    push("r2", "R2 桶存在", true, "FlareDrive 店：跳过 R2 检查");
  }

  // 4. Queues.
  try {
    const queues = await opts.cf.listQueues();
    const names = new Set(queues.map((q) => q.queue_name));
    const missing = [`${opts.workerName}-ai`, `${opts.workerName}-ai-dlq`].filter((q) => !names.has(q));
    push("queues", "Queue 存在", missing.length === 0, missing.length === 0 ? "2 个" : `缺：${missing.join(", ")}`);
  } catch (e) {
    push("queues", "Queue 存在", false, (e as Error).message);
  }

  // 5. Worker script.
  try {
    const exists = await opts.cf.workerExists(opts.workerName);
    push("worker", "Worker 已部署", exists, exists ? opts.workerName : "未部署（跑 npx wrangler deploy）");
  } catch (e) {
    push("worker", "Worker 已部署", false, (e as Error).message);
  }

  // 6. Secrets by name only.
  try {
    const names = await opts.cf.listWorkerSecrets(opts.workerName);
    const missing = opts.expectedSecrets.filter((s) => !names.includes(s));
    push(
      "secrets",
      "Worker Secrets 已设（只查名字，不读值）",
      missing.length === 0,
      missing.length === 0 ? `${names.length} 个` : `缺：${missing.join(", ")}`,
    );
  } catch (e) {
    push("secrets", "Worker Secrets 已设", false, (e as Error).message);
  }

  // 7. Public reachability. The domain comes from the state file:
  // validate it as a bare hostname before fetching, so a crafted
  // state cannot point doctor at an arbitrary https host/path
  // (2026-12-24 audit, finding 41).
  if (!isValidDomain(opts.domain)) {
    push("domain", "域名可达", false, `域名不合法（应为裸域名）：${opts.domain}`);
    return checks;
  }
  try {
    const res = await opts.fetchFn(`https://${opts.domain}/__health`);
    push("domain", "域名可达", res.status === 200, `https://${opts.domain}/__health -> ${res.status}`);
  } catch (e) {
    push("domain", "域名可达", false, (e as Error).message);
  }

  return checks;
}

export function formatDoctorReport(checks: DoctorCheck[]): string {
  const lines = checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.label} — ${c.detail}`);
  const failed = checks.filter((c) => !c.ok).length;
  lines.push(failed === 0 ? `全部通过 (${checks.length}/${checks.length})。` : `${failed} 项未通过，见上。`);
  return lines.join("\n");
}
