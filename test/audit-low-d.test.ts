// Low findings 40/41/43/54/55 from the 2026-12-24 dac-shop security
// audit: backup write permissions/symlinks, state-file identifier
// validation + API path encoding + doctor domain check + destructive
// target printing, fail-closed leak check, upgrade deploy env, and
// alternate Worker hostnames disabled.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CfClient } from "../cli/src/cf.ts";
import { MockCfApi } from "../cli/src/mock.ts";
import { MockRunner } from "../cli/src/runner.ts";
import { defaultState, loadState, saveState, type WizardState } from "../cli/src/state.ts";
import {
  runBackup,
  runRestoreBackup,
  runRollback,
  runUpgrade,
  writeBackupFile,
} from "../cli/src/commands.ts";
import { CORE_TABLES, EXPECTED_SECRETS, runDoctor } from "../cli/src/doctor.ts";
import { runWizard } from "../cli/src/wizard.ts";
import { StaticPrompter } from "../cli/src/prompts.ts";
import { DRY_RUN_TOKEN, DEFAULT_DRY_RUN_ANSWERS } from "../cli/src/dry-run.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const ACCOUNT = "a".repeat(32);
const DB_ID = "2d50080b-e351-440e-ab7e-99006acd501b";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "dac-audit-low-d-"));
}

function provisionedState(dir: string): WizardState {
  return {
    ...defaultState(dir),
    accountId: ACCOUNT,
    domain: "shop.example.com",
    databaseId: DB_ID,
    bucketName: "dac-shop-assets",
    queueNames: ["dac-shop-ai", "dac-shop-ai-dlq"],
  };
}

function writeState(dir: string, state: WizardState): string {
  const statePath = join(dir, ".dac-shop-init.json");
  saveState(statePath, state);
  return statePath;
}

// --- 40: backup write ------------------------------------------------------

test("audit-low-d 40: backup file is created 0600, own previous backup overwritten to 0600", () => {
  const dir = tmp();
  const fresh = join(dir, "backup.json");
  writeBackupFile(fresh, "{}\n");
  assert.equal(statSync(fresh).mode & 0o777, 0o600);
  // Pre-existing world-readable regular file: replaced, never kept 0644.
  const old = join(dir, "old.json");
  writeFileSync(old, "previous backup");
  chmodSync(old, 0o644);
  writeBackupFile(old, "new backup");
  assert.equal(readFileSync(old, "utf8"), "new backup");
  assert.equal(statSync(old).mode & 0o777, 0o600, "overwrite must not keep world-readable mode");
});

test("audit-low-d 40: backup refuses a pre-planted symlink and leaves its target untouched", async () => {
  const dir = tmp();
  const victim = join(dir, "victim.txt");
  writeFileSync(victim, "do not truncate");
  const link = join(dir, "backup.json");
  symlinkSync(victim, link);
  assert.throws(() => writeBackupFile(link, "pii"), /符号链接|拒绝/);
  assert.equal(readFileSync(victim, "utf8"), "do not truncate");

  // Same through runBackup end to end.
  const statePath = writeState(dir, provisionedState(dir));
  const mock = new MockCfApi();
  mock.databases.push({ uuid: DB_ID, name: "dac-shop" });
  const cf = new CfClient({ token: "t".repeat(40), accountId: ACCOUNT, fetchFn: mock.fetch });
  await assert.rejects(
    runBackup({ cf, runner: new MockRunner(), projectDir: dir, statePath, out: () => {} }, link),
    /拒绝/,
  );
  assert.equal(readFileSync(victim, "utf8"), "do not truncate");
  // And a fresh path works, 0600.
  const okPath = join(dir, "fresh.json");
  await runBackup({ cf, runner: new MockRunner(), projectDir: dir, statePath, out: () => {} }, okPath);
  assert.equal(statSync(okPath).mode & 0o777, 0o600);
});

// --- 41: state validation, path encoding, doctor domain, target print -----

test("audit-low-d 41: loadState accepts a provisioned state and an empty (fresh) one", () => {
  const dir = tmp();
  const p1 = writeState(dir, provisionedState(dir));
  assert.equal(loadState(p1).databaseId, DB_ID);
  const p2 = writeState(dir, defaultState(dir));
  assert.equal(loadState(p2).workerName, "dac-shop");
});

test("audit-low-d 41: loadState refuses crafted identifiers and bad types", () => {
  const dir = tmp();
  const base = provisionedState(dir);
  const cases: [string, Record<string, unknown>][] = [
    ["accountId traversal", { accountId: "../../user/tokens" }],
    ["accountId wrong shape", { accountId: "mock-account-id" }],
    ["databaseId traversal", { databaseId: "../other-db" }],
    ["databaseId not uuid", { databaseId: "mock-d1-1" }],
    ["workerName traversal", { workerName: "../other-shop" }],
    ["workerName uppercase", { workerName: "OtherShop" }],
    ["domain with path", { domain: "evil.example.com/steal" }],
    ["domain with scheme", { domain: "https://evil.example.com" }],
    ["example traversal", { example: "../../etc" }],
    ["bucketName traversal", { bucketName: "../bucket" }],
    ["queueNames bad entry", { queueNames: ["ok-queue", "../evil"] }],
    ["done bad step", { done: ["token", "rm-rf"] }],
    ["appliedMigrations traversal", { appliedMigrations: ["../evil.sql"] }],
    ["accountId wrong type", { accountId: 42 }],
    ["storage provider enum", { storage: { ...base.storage, provider: "evil" } }],
    ["ai provider enum", { ai: { ...base.ai, provider: "evil" } }],
    ["wechat flag type", { wechat: { appIdSet: "yes", aesKeySet: false } }],
    ["shop timezone", { shop: { ...base.shop, timezone: "Mars/Olympus" } }],
    ["shop fulfillment mode", { shop: { ...base.shop, fulfillmentModes: ["teleport"] } }],
  ];
  for (const [name, patch] of cases) {
    const statePath = join(dir, ".dac-shop-init.json");
    writeFileSync(statePath, JSON.stringify({ ...base, ...patch }));
    assert.throws(() => loadState(statePath), /invalid/, name);
  }
});

test("audit-low-d 41: CfClient encodeURIComponent's every API path segment", async () => {
  const urls: string[] = [];
  const fetchFn = async (url: string): Promise<Response> => {
    urls.push(url);
    return new Response(JSON.stringify({ success: true, result: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const cf = new CfClient({ token: "t".repeat(40), accountId: "../acct?x=1", fetchFn });
  await cf.d1Query("../../other-db", "SELECT 1");
  await cf.createR2Bucket("../bucket");
  await cf.listWorkerVersions("../other-shop");
  for (const u of urls) {
    assert.ok(!u.includes("/../"), `path traversal leaked into ${u}`);
    assert.ok(u.includes("%2F"), `segment not encoded in ${u}`);
  }
});

test("audit-low-d 41: doctor validates the domain before fetching it", async () => {
  const mock = new MockCfApi();
  mock.databases.push({ uuid: "mock-d1-1", name: "dac-shop" });
  mock.tables.set("mock-d1-1", new Set(CORE_TABLES));
  mock.buckets.push("dac-shop-assets");
  mock.queues.push(
    { queue_id: "q1", queue_name: "dac-shop-ai" },
    { queue_id: "q2", queue_name: "dac-shop-ai-dlq" },
  );
  mock.seedWorker("dac-shop");
  mock.secrets.set("dac-shop", [...EXPECTED_SECRETS]);
  let domainFetches = 0;
  const checks = await runDoctor({
    cf: new CfClient({ token: "t".repeat(40), accountId: ACCOUNT, fetchFn: mock.fetch }),
    fetchFn: async () => {
      domainFetches += 1;
      return new Response("ok", { status: 200 });
    },
    workerName: "dac-shop",
    domain: "evil.example.com/steal?x=",
    expectedTables: CORE_TABLES,
    expectedSecrets: EXPECTED_SECRETS,
    storageProvider: "r2",
  });
  assert.equal(domainFetches, 0, "invalid domain must never be fetched");
  const domain = checks.find((c) => c.id === "domain");
  assert.equal(domain?.ok, false);
  assert.match(domain?.detail ?? "", /不合法/);
});

test("audit-low-d 41+54: upgrade prints its target and deploys with token+account env", async () => {
  const dir = tmp();
  mkdirSync(join(dir, "migrations"));
  writeFileSync(join(dir, "migrations", "0001_schema.sql"), "CREATE TABLE t (id INTEGER);");
  const state = { ...provisionedState(dir), appliedMigrations: ["0001_schema.sql"] };
  const statePath = writeState(dir, state);
  const runner = new MockRunner();
  const lines: string[] = [];
  const cf = new CfClient({ token: "t".repeat(40), accountId: ACCOUNT, fetchFn: new MockCfApi().fetch });
  const applied = await runUpgrade({
    cf,
    runner,
    projectDir: dir,
    statePath,
    token: "u".repeat(40),
    out: (l) => lines.push(l),
  });
  assert.deepEqual(applied, []);
  assert.ok(
    lines.some((l) => l.includes(ACCOUNT) && l.includes("dac-shop") && l.includes(DB_ID)),
    `target line missing: ${lines.join(" | ")}`,
  );
  const deploy = runner.calls.find((c) => c.command === "npx" && c.args.includes("deploy"));
  assert.ok(deploy, "wrangler deploy ran");
  assert.equal(deploy.env?.CLOUDFLARE_API_TOKEN, "u".repeat(40));
  assert.equal(deploy.env?.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
});

test("audit-low-d 41: rollback and restore print their target before acting", async () => {
  const dir = tmp();
  const statePath = writeState(dir, provisionedState(dir));
  const mock = new MockCfApi();
  mock.databases.push({ uuid: DB_ID, name: "dac-shop" });
  mock.seedWorker("dac-shop");
  const cf = new CfClient({ token: "t".repeat(40), accountId: ACCOUNT, fetchFn: mock.fetch });
  const opts = { cf, runner: new MockRunner(), projectDir: dir, statePath };

  const rollbackLines: string[] = [];
  await runRollback({ ...opts, out: (l: string) => rollbackLines.push(l) });
  assert.ok(rollbackLines[0]?.includes(ACCOUNT) && rollbackLines[0]?.includes(DB_ID));

  const backupPath = join(dir, "backup.json");
  writeFileSync(
    backupPath,
    JSON.stringify({ version: 1, workerName: "dac-shop", backedUpAt: "2026-12-24T00:00:00Z", settings: [], products: [], orders: [] }),
  );
  const restoreLines: string[] = [];
  await runRestoreBackup({ ...opts, out: (l: string) => restoreLines.push(l) }, backupPath);
  assert.ok(restoreLines[0]?.includes(ACCOUNT) && restoreLines[0]?.includes(DB_ID));
});

// --- 43: leak check fails closed -------------------------------------------

function leakTree(): string {
  const dir = tmp();
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "core"));
  mkdirSync(join(dir, "adapters"));
  copyFileSync(join(ROOT, "scripts/check-no-dac-leak.sh"), join(dir, "scripts/check-no-dac-leak.sh"));
  writeFileSync(join(dir, "core/clean.ts"), "export const x = 1;\n");
  writeFileSync(join(dir, "adapters/clean.ts"), "export const y = 2;\n");
  return dir;
}

function runLeakCheck(dir: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("bash", [join(dir, "scripts/check-no-dac-leak.sh")], { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("audit-low-d 43: leak check passes clean, catches symlink/binary leaks, fails on grep error", () => {
  // Clean tree passes; the real repo tree passes too.
  assert.equal(runLeakCheck(leakTree()).status, 0);
  const real = spawnSync("bash", [join(ROOT, "scripts/check-no-dac-leak.sh")], { encoding: "utf8" });
  assert.equal(real.status, 0, real.stdout + real.stderr);

  // Symlinked source file pointing at shop-identity content.
  const symDir = leakTree();
  const outside = join(symDir, "outside.txt");
  writeFileSync(outside, "第一深情咖啡厅\n");
  symlinkSync(outside, join(symDir, "core/leak.ts"));
  assert.equal(runLeakCheck(symDir).status, 1, "symlinked leak must fail");

  // Binary-classified file (NUL bytes) carrying the identity.
  const binDir = leakTree();
  writeFileSync(join(binDir, "adapters/blob.bin"), Buffer.from("DAC\0shop\0", "utf8"));
  assert.equal(runLeakCheck(binDir).status, 1, "binary-classified leak must fail");

  // Missing directory: grep errors (exit 2) — must fail closed, not OK.
  const errDir = leakTree();
  spawnSync("rm", ["-rf", join(errDir, "adapters")]);
  const err = runLeakCheck(errDir);
  assert.equal(err.status, 2, `grep error must fail closed, got ${err.status}: ${err.stdout}`);
});

// --- 55 + wizard opening-hours override ------------------------------------

test("audit-low-d 55: wrangler.toml disables workers.dev and preview URLs", () => {
  const toml = readFileSync(join(ROOT, "wrangler.toml"), "utf8");
  assert.match(toml, /^workers_dev = false$/m);
  assert.match(toml, /^preview_urls = false$/m);
});

test("audit-low-d: wizard install overrides seed shop.enforce_opening_hours=1", async () => {
  const projectDir = tmp();
  const mock = new MockCfApi();
  const result = await runWizard({
    prompter: new StaticPrompter(DEFAULT_DRY_RUN_ANSWERS),
    cf: new CfClient({ token: DRY_RUN_TOKEN, accountId: "", fetchFn: mock.fetch }),
    runner: new MockRunner(),
    fetchFn: mock.smokeFetch,
    projectDir,
    statePath: join(projectDir, ".dac-shop-init.json"),
    dryRun: true,
    example: "dac",
    token: DRY_RUN_TOKEN,
    templateDir: ROOT,
    out: () => {},
  });
  const settings = mock.settings.get(mock.databases[0]?.uuid ?? "");
  assert.equal(settings?.get("shop.enforce_opening_hours"), "1");
  // The rendered wrangler.toml a fresh install gets keeps 55's keys.
  const toml = result.dryRunWrites.find((w) => w.path.endsWith("wrangler.toml"));
  assert.match(toml?.content ?? "", /^workers_dev = false$/m);
  assert.match(toml?.content ?? "", /^preview_urls = false$/m);
});
