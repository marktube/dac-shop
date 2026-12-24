// Install wizard (M8, DESIGN.md §10.1). Walks a shop owner through
// the five prompts — Cloudflare token, shop, storage, WeChat, AI —
// then provisions the Cloudflare resources, runs migrations + seed,
// deploys, and smoke-checks. State is saved after every step so an
// interrupted run can `resume`. Secrets are generated in memory,
// sent to Cloudflare as Worker Secrets, and printed ONCE at the end
// — they are never written to a file, never committed, and never
// stored in the state file (see cli/src/state.ts).
//
// --dry-run runs the same steps against MockCfApi / MockRunner: it
// creates nothing, deploys nothing, and writes no state file, so it
// is safe to run in this environment.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CfClient } from "./cf.ts";
import { generateAdminPassphrase, generateWechatToken } from "./secrets.ts";
import { splitSqlStatements } from "./sql.ts";
import {
  defaultState,
  loadState,
  markStepDone,
  nextStep,
  saveState,
  type WizardState,
  type WizardStep,
  WIZARD_STEPS,
} from "./state.ts";
import type { Prompter } from "./prompts.ts";
import type { Runner } from "./runner.ts";
import type { FetchFn } from "./cf.ts";
import {
  isValidCfToken,
  isValidDomain,
  isValidEncodingAesKey,
  isValidHttpsUrl,
  isValidPriceUnit,
  isValidStorageKey,
  isValidTimezone,
  isValidWechatAppId,
  parseFulfillmentModes,
} from "./validate.ts";
import { seedSql, type SeedBrandFile, type SeedMenuFile } from "../../adapters/web/seed.ts";

export interface WizardOptions {
  prompter: Prompter;
  cf: CfClient;
  runner: Runner;
  /** Fetch for the public smoke check (injectable for tests). */
  fetchFn: FetchFn;
  projectDir: string;
  statePath: string;
  dryRun: boolean;
  /** Example shop to seed ("dac" or "second-shop"). */
  example: string;
  /** Output sink (console.log by default; tests capture it). */
  out?: (line: string) => void;
  /** Pre-supplied token for --non-interactive runs (env var). */
  token?: string;
  /** Template dir for scaffolding a fresh project (auto-detected). */
  templateDir?: string;
}

export interface OnceSecrets {
  /** https://<domain>/wechat — paste into the MP console. */
  callbackUrl: string;
  /** Generated WeChat callback Token (printed once). */
  wechatToken: string;
  /** The owner's EncodingAESKey, echoed back once. */
  encodingAesKey: string;
  /** Generated /admin passphrase (printed once). */
  adminPassphrase: string;
}

export interface WizardResult {
  state: WizardState;
  stepsRun: WizardStep[];
  /** Present only after the finish step (in-memory only). */
  onceSecrets?: OnceSecrets | undefined;
  /** Files the wizard would have written in --dry-run (never written). */
  dryRunWrites: { path: string; content: string }[];
}

/** Files copied when scaffolding a fresh project from the template. */
export const SCAFFOLD_ENTRIES = [
  "package.json",
  "wrangler.toml",
  "tsconfig.json",
  "src",
  "core",
  "adapters",
  "migrations",
  "examples",
  "scripts",
  "README.md",
  "README_CN.md",
  "LICENSE",
];

/** Copies the framework template into an empty target directory. */
export function scaffoldProject(targetDir: string, templateDir: string, out: (line: string) => void): void {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of SCAFFOLD_ENTRIES) {
    const src = join(templateDir, entry);
    const dst = join(targetDir, entry);
    if (!existsSync(src)) continue;
    if (existsSync(dst)) continue;
    cpSync(src, dst, { recursive: true });
    out(`  scaffold: ${entry}`);
  }
}

function settingsUpsert(key: string, value: string): string {
  const q = (v: string): string => `'${v.replace(/'/g, "''")}'`;
  return (
    `INSERT INTO settings (key, value, version) VALUES (${q(key)}, ${q(value)}, 1) ` +
    `ON CONFLICT(key) DO UPDATE SET value = excluded.value;`
  );
}

export class Wizard {
  private readonly prompter: Prompter;
  private readonly cf: CfClient;
  private readonly runner: Runner;
  private readonly fetchFn: FetchFn;
  private readonly projectDir: string;
  private readonly statePath: string;
  private readonly dryRun: boolean;
  /** Read-only inputs (migrations, example seed files, wrangler.toml
   *  template) come from here. In a real run this is the project dir
   *  (the scaffolded, owner-editable copy); in --dry-run the project
   *  dir is empty — the scaffold is only announced, never performed —
   *  so reads come from the template dir instead. Writes (the rendered
   *  wrangler.toml, the state file) still target the project dir, and
   *  in dry-run they are captured/skipped, never written. */
  private readonly sourceDir: string;
  private readonly example: string;
  private readonly out: (line: string) => void;
  private token: string;
  private state: WizardState;
  private onceSecrets?: OnceSecrets;
  private readonly dryRunWrites: { path: string; content: string }[] = [];
  /** Secret values, held in memory ONLY for this run (never written
   *  to the state file, never logged). A resumed run re-asks for any
   *  of these whose step is already marked done — see
   *  ensureProvisionSecrets(). */
  private wechatAppId = "";
  private wechatAesKey = "";
  /** Generated in provision, set as the WECHAT_TOKEN secret, and
   *  printed once at the end — the same value, not a second one. */
  private wechatToken = "";
  private flaredriveToken = "";
  private aiEndpoint = "";
  private aiTextKey = "";
  private aiVisionKey = "";
  private adminPassphrase = "";

  constructor(opts: WizardOptions, initialState?: WizardState) {
    this.prompter = opts.prompter;
    this.cf = opts.cf;
    this.runner = opts.runner;
    this.fetchFn = opts.fetchFn;
    this.projectDir = opts.projectDir;
    this.statePath = opts.statePath;
    this.dryRun = opts.dryRun;
    this.sourceDir = opts.dryRun && opts.templateDir ? opts.templateDir : opts.projectDir;
    this.example = opts.example;
    this.out = opts.out ?? ((line: string): void => console.log(line));
    this.token = opts.token ?? "";
    this.state = initialState ?? defaultState(opts.projectDir);
    this.state.projectDir = opts.projectDir;
    this.state.example = opts.example;
    // A resumed run already knows its account id from the state file;
    // the token step will not run again, so put it on the client now.
    if (this.state.accountId !== "") this.cf.setAccountId(this.state.accountId);
  }

  private save(): void {
    if (!this.dryRun) saveState(this.statePath, this.state);
  }

  private done(step: WizardStep): void {
    this.state = markStepDone(this.state, step);
    this.save();
  }

  /** Runs every step that is not done yet, in order. */
  async run(): Promise<WizardResult> {
    const stepsRun: WizardStep[] = [];
    let step = nextStep(this.state);
    while (step !== null) {
      this.out(`\n== ${step} ==`);
      await this.runStep(step);
      this.done(step);
      stepsRun.push(step);
      step = nextStep(this.state);
    }
    return { state: this.state, stepsRun, onceSecrets: this.onceSecrets, dryRunWrites: this.dryRunWrites };
  }

  private async runStep(step: WizardStep): Promise<void> {
    switch (step) {
      case "token":
        await this.stepToken();
        break;
      case "shop":
        await this.stepShop();
        break;
      case "storage":
        await this.stepStorage();
        break;
      case "wechat":
        await this.stepWechat();
        break;
      case "ai":
        await this.stepAi();
        break;
      case "provision":
        await this.stepProvision();
        break;
      case "deploy":
        await this.stepDeploy();
        break;
      case "smoke":
        await this.stepSmoke();
        break;
      case "finish":
        this.stepFinish();
        break;
    }
  }

  // -- prompts -----------------------------------------------------------

  private async stepToken(): Promise<void> {
    this.out("Cloudflare API Token — it creates the D1/R2/Worker on your account.");
    this.out("The token is checked against Cloudflare (or the mock in --dry-run) and never written to a file.");
    let token = this.token;
    while (!isValidCfToken(token)) {
      if (token !== "") this.out("That does not look like a Cloudflare API token (40 characters, letters/digits/_/-).");
      token = await this.prompter.askSecret("Cloudflare API Token");
    }
    this.token = token;
    const verified = await this.cf.verifyToken();
    if (verified.status !== "active") throw new Error(`Cloudflare token is not active (status: ${verified.status})`);
    this.cf.setAccountId(verified.id);
    this.state.accountId = verified.id;
    this.out(`Token OK (account ${verified.id}).`);
  }

  private async stepShop(): Promise<void> {
    const brandName = await this.prompter.ask("店名 (brand.name)", "我的咖啡店");
    const brandNameEn = await this.prompter.ask("店名（英文）", "My Coffee Shop");
    let domain = "";
    while (!isValidDomain(domain)) {
      if (domain !== "") this.out("请输入一个域名，如 shop.example.com（不要带 https://）。");
      domain = await this.prompter.ask("域名 (domain)");
    }
    let priceUnit = "";
    while (!isValidPriceUnit(priceUnit)) {
      priceUnit = await this.prompter.ask("价格单位 (price.unit)", "CNY");
      priceUnit = priceUnit.toUpperCase();
    }
    const modesRaw = await this.prompter.ask("取餐方式 (pickup, deliver_to_desk, dine_in, 逗号分隔)", "pickup");
    const modes = parseFulfillmentModes(modesRaw) ?? ["pickup"];
    let timezone = "";
    while (!isValidTimezone(timezone)) {
      if (timezone !== "") this.out("不是有效的 IANA 时区名，如 Asia/Shanghai。");
      timezone = await this.prompter.ask("时区", "Asia/Shanghai");
    }
    this.state.shop = { brandName, brandNameEn, priceUnit, fulfillmentModes: modes, timezone };
    this.state.domain = domain;
    this.out(`Shop: ${brandName} / ${domain} / ${priceUnit} / ${modes.join(",")} / ${timezone}`);
  }

  private async stepStorage(): Promise<void> {
    const choice = await this.prompter.choice("存储后端", [
      { value: "r2", label: "R2 直连（默认，不用额外账号）" },
      { value: "flaredrive", label: "FlareDrive（已有 FlareDrive 的店主）" },
    ]);
    if (choice === "flaredrive") {
      let baseUrl = "";
      while (!isValidHttpsUrl(baseUrl)) {
        if (baseUrl !== "") this.out("请输入 https:// 开头的 FlareDrive 地址。");
        baseUrl = await this.prompter.ask("FlareDrive base URL");
      }
      const account = await this.prompter.ask("FlareDrive 账号");
      let prefix = "";
      while (!isValidStorageKey(prefix)) {
        if (prefix !== "") this.out("前缀只能含字母、数字、. _ - /，不能含 .. 或空格。");
        prefix = await this.prompter.ask("FlareDrive 前缀", "dac-shop/products/");
      }
      // The token is used in the provision step only (set as a Worker
      // Secret) and never stored in the state file.
      this.flaredriveToken = await this.prompter.askSecret("FlareDrive token (只进 Worker Secret，不存文件)");
      this.state.storage = { provider: "flaredrive", flaredriveBaseUrl: baseUrl, flaredriveAccount: account, flaredrivePrefix: prefix };
      this.out("FlareDrive 已选（token 只在本次运行中使用，不会存入状态文件）。");
    } else {
      this.state.storage = { provider: "r2", flaredriveBaseUrl: "", flaredriveAccount: "", flaredrivePrefix: "" };
      this.out("存储：R2 直连。");
    }
  }

  private async stepWechat(): Promise<void> {
    this.out("公众号（可选，跳过可稍后补）：只收 AppID 与 EncodingAESKey。");
    this.out("AppSecret 不收——框架是零 access_token 设计，不调需要 IP 白名单的微信接口。");
    const skip = await this.prompter.confirm("现在接公众号吗？", true);
    if (!skip) {
      this.out("已跳过公众号：点单站照常工作，稍后可在公众号后台补回调配置。");
      return;
    }
    let appId = "";
    while (!isValidWechatAppId(appId)) {
      if (appId !== "") this.out("AppID 是 wx 开头的 18 位字符，请检查是否粘贴完整。");
      appId = await this.prompter.ask("公众号 AppID");
    }
    let aesKey = "";
    while (!isValidEncodingAesKey(aesKey)) {
      if (aesKey !== "") this.out("EncodingAESKey 是 43 位 base64 字符，请检查是否粘贴完整。");
      aesKey = await this.prompter.askSecret("EncodingAESKey（公众号后台 → 设置与开发 → 消息加解密密钥）");
    }
    this.wechatAppId = appId;
    this.wechatAesKey = aesKey;
    this.state.wechat = { appIdSet: true, aesKeySet: true };
    this.out("公众号信息已收（只在内存中，provision 步骤会把它设为 Worker Secret）。");
  }

  private async stepAi(): Promise<void> {
    const provider = await this.prompter.choice("AI 长答用什么", [
      { value: "workers-ai", label: "Workers AI（默认，不用另外的 key）" },
      { value: "openai-compatible", label: "OpenAI 兼容接口（自备端点与 key）" },
    ]);
    if (provider === "openai-compatible") {
      let endpoint = "";
      while (!isValidHttpsUrl(endpoint)) {
        if (endpoint !== "") this.out("请输入 https:// 开头的 API 端点。");
        endpoint = await this.prompter.ask("AI 端点 (base URL)");
      }
      this.aiEndpoint = endpoint;
      this.aiTextKey = await this.prompter.askSecret("AI 文本模型 key（只进 Worker Secret）");
      const withVision = await this.prompter.confirm("再配一个视觉模型 key 吗？（用于拍照上架助手）", false);
      if (withVision) this.aiVisionKey = await this.prompter.askSecret("AI 视觉模型 key（只进 Worker Secret）");
      this.state.ai = { provider: "openai-compatible", endpointSet: true, keySet: true };
      this.out("已记录 AI 端点（key 只进 Worker Secret）。注意：当前 Worker 只实现 Workers AI，兼容接口的 key 先存好、后续版本启用。");
    } else {
      this.state.ai = { provider: "workers-ai", endpointSet: false, keySet: false };
      this.out("AI：Workers AI（不用 key）。");
    }
  }

  // -- provisioning ------------------------------------------------------

  private readExampleFiles(): { brand: SeedBrandFile; menu: SeedMenuFile } {
    const dir = join(this.sourceDir, "examples", this.example);
    const brand = JSON.parse(readFileSync(join(dir, "brand.json"), "utf8")) as SeedBrandFile;
    const menu = JSON.parse(readFileSync(join(dir, "seed", "menu.json"), "utf8")) as SeedMenuFile;
    return { brand, menu };
  }

  /** A resumed run has the "Set" flags in state but not the secret
   *  values (they were never written to the state file). Re-ask for
   *  any that are missing before provisioning, so resume never
   *  silently deploys a shop without its WeChat / storage / AI
   *  secrets. */
  private async ensureProvisionSecrets(): Promise<void> {
    if (this.state.wechat.appIdSet && this.wechatAppId === "") {
      this.out("恢复运行：公众号信息没有存文件，需要重新输入一次。");
      let appId = "";
      while (!isValidWechatAppId(appId)) {
        appId = await this.prompter.ask("公众号 AppID");
      }
      let aesKey = "";
      while (!isValidEncodingAesKey(aesKey)) {
        aesKey = await this.prompter.askSecret("EncodingAESKey");
      }
      this.wechatAppId = appId;
      this.wechatAesKey = aesKey;
    }
    if (this.state.storage.provider === "flaredrive" && this.flaredriveToken === "") {
      this.out("恢复运行：FlareDrive token 没有存文件，需要重新输入一次。");
      this.flaredriveToken = await this.prompter.askSecret("FlareDrive token");
    }
    if (this.state.ai.provider === "openai-compatible" && this.aiTextKey === "") {
      this.out("恢复运行：AI key 没有存文件，需要重新输入一次。");
      if (this.aiEndpoint === "") {
        let endpoint = "";
        while (!isValidHttpsUrl(endpoint)) endpoint = await this.prompter.ask("AI 端点 (base URL)");
        this.aiEndpoint = endpoint;
      }
      this.aiTextKey = await this.prompter.askSecret("AI 文本模型 key");
    }
  }

  private async stepProvision(): Promise<void> {
    await this.ensureProvisionSecrets();
    const workerName = this.state.workerName;
    // D1: reuse a database with the same name if it already exists.
    const existing = (await this.cf.listD1Databases()).find((d) => d.name === workerName);
    if (existing) {
      this.state.databaseId = existing.uuid;
      this.out(`D1 已存在，复用 ${workerName} (${existing.uuid})。`);
    } else {
      const created = await this.cf.createD1Database(workerName);
      this.state.databaseId = created.uuid;
      this.out(`D1 已建：${workerName} (${created.uuid})。`);
    }
    // R2 (only for the R2 backend).
    if (this.state.storage.provider === "r2") {
      const bucket = `${workerName}-assets`;
      const buckets = await this.cf.listR2Buckets();
      if (buckets.some((b) => b.name === bucket)) {
        this.out(`R2 桶已存在，复用 ${bucket}。`);
      } else {
        await this.cf.createR2Bucket(bucket);
        this.out(`R2 桶已建：${bucket}。`);
      }
      this.state.bucketName = bucket;
    }
    // Queues (M6 long answers + dead-letter).
    const queueNames = [`${workerName}-ai`, `${workerName}-ai-dlq`];
    const queues = await this.cf.listQueues();
    for (const q of queueNames) {
      if (queues.some((x) => x.queue_name === q)) {
        this.out(`Queue 已存在，复用 ${q}。`);
      } else {
        await this.cf.createQueue(q);
        this.out(`Queue 已建：${q}。`);
      }
    }
    this.state.queueNames = queueNames;
    // Migrations, in filename order, skipping ones already applied.
    const migrationsDir = join(this.sourceDir, "migrations");
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      if (this.state.appliedMigrations.includes(file)) continue;
      const sql = readFileSync(join(migrationsDir, file), "utf8");
      const statements = splitSqlStatements(sql);
      for (const stmt of statements) await this.cf.d1Query(this.state.databaseId, stmt);
      this.state.appliedMigrations = [...this.state.appliedMigrations, file];
      this.out(`迁移已跑：${file}（${statements.length} 条语句）。`);
    }
    // Seed from the chosen example, then override with the wizard's answers.
    const { brand, menu } = this.readExampleFiles();
    const seed = seedSql(brand, menu, Date.now(), `examples/${this.example}/brand.json + examples/${this.example}/seed/menu.json`);
    for (const stmt of splitSqlStatements(seed)) await this.cf.d1Query(this.state.databaseId, stmt);
    this.out(`种子已写入（示例：${this.example}）。`);
    const overrides: [string, string][] = [
      ["brand.name", this.state.shop.brandName],
      ["brand.name_en", this.state.shop.brandNameEn],
      ["price.unit", this.state.shop.priceUnit],
      ["price.minor_unit", "100"],
      ["fulfillment.modes", JSON.stringify(this.state.shop.fulfillmentModes)],
      ["shop.timezone", this.state.shop.timezone],
      ["shop.locale", "zh-CN"],
      // Finite peak limits from day one (2026-12-24 audit): a fresh
      // shop must not accept unbounded fake orders. The owner can
      // raise or clear them in admin settings.
      ["limits.max_open_orders", "20"],
      ["limits.max_orders_per_min", "10"],
      // Enforce opening hours from day one (2026-12-24 audit): the
      // example seed may carry shop.enforce_opening_hours, but a fresh
      // install must not silently accept orders while closed.
      ["shop.enforce_opening_hours", "1"],
    ];
    for (const [key, value] of overrides) {
      await this.cf.d1Query(this.state.databaseId, settingsUpsert(key, value));
    }
    this.out("店铺配置已按你的回答写入 settings。");
    // wrangler.toml: fill the provisioned ids into the template.
    // The template is read from the source dir; the rendered file is
    // written (or, in dry-run, recorded) at the project dir.
    const tomlPath = join(this.projectDir, "wrangler.toml");
    const template = readFileSync(join(this.sourceDir, "wrangler.toml"), "utf8");
    const rendered = this.renderWranglerToml(template);
    if (this.dryRun) {
      this.dryRunWrites.push({ path: tomlPath, content: rendered });
    } else {
      writeFileSync(tomlPath, rendered);
    }
    this.out("wrangler.toml 已按新资源写好。");
    // Worker secrets (values live only in this run's memory).
    const secrets = this.buildSecrets();
    for (const [name, value] of secrets) {
      await this.cf.setWorkerSecret(workerName, name, value);
      this.out(`Secret 已设：${name}（只记名字，不打印值）。`);
    }
  }

  /** Fills provisioned resource names/ids into the wrangler.toml template. */
  renderWranglerToml(template: string): string {
    const workerName = this.state.workerName;
    let out = template;
    out = out.replace(/^name = ".*$/m, `name = "${workerName}"`);
    out = out.replace(/^database_name = ".*$/m, `database_name = "${workerName}"`);
    out = out.replace(/^database_id = ".*$/m, `database_id = "${this.state.databaseId}"`);
    out = out.replace(/^bucket_name = ".*$/m, `bucket_name = "${this.state.bucketName}"`);
    out = out.replace(/^queue = ".*-ai"$/m, `queue = "${workerName}-ai"`);
    out = out.replace(/^dead_letter_queue = ".*-ai-dlq"$/m, `dead_letter_queue = "${workerName}-ai-dlq"`);
    const vars: [string, string][] = [];
    if (this.state.storage.provider === "flaredrive") {
      vars.push(["STORAGE_PROVIDER", "flaredrive"]);
      vars.push(["FLAREDRIVE_BASE_URL", this.state.storage.flaredriveBaseUrl]);
      vars.push(["FLAREDRIVE_ACCOUNT", this.state.storage.flaredriveAccount]);
      vars.push(["FLAREDRIVE_PREFIX", this.state.storage.flaredrivePrefix]);
    }
    if (vars.length > 0 && !/^\[vars\]/m.test(out)) {
      out += `\n[vars]\n${vars.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n")}\n`;
    }
    return out;
  }

  /** Builds the Worker secret list for this run. Values are generated
   *  or carried from the prompt answers (in memory only); the caller
   *  sends them to Cloudflare and never writes them anywhere. */
  private buildSecrets(): [string, string][] {
    const secrets: [string, string][] = [];
    const admin = generateAdminPassphrase();
    this.adminPassphrase = admin.passphrase;
    secrets.push(["ADMIN_PASSPHRASE_HASH", admin.hash]);
    secrets.push(["ADMIN_PASSPHRASE_SALT", admin.salt]);
    if (this.state.wechat.appIdSet) {
      this.wechatToken = generateWechatToken();
      secrets.push(["WECHAT_APPID", this.wechatAppId]);
      secrets.push(["WECHAT_ENCODING_AES_KEY", this.wechatAesKey]);
      secrets.push(["WECHAT_TOKEN", this.wechatToken]);
    }
    if (this.state.storage.provider === "flaredrive") {
      secrets.push(["FLAREDRIVE_TOKEN", this.flaredriveToken]);
    }
    if (this.state.ai.provider === "openai-compatible") {
      secrets.push(["AI_API_KEY", this.aiTextKey]);
      if (this.aiVisionKey !== "") secrets.push(["AI_VISION_API_KEY", this.aiVisionKey]);
    }
    return secrets;
  }

  private async stepDeploy(): Promise<void> {
    const result = await this.runner.run("npx", ["wrangler", "deploy"], {
      cwd: this.projectDir,
      env: { CLOUDFLARE_API_TOKEN: this.token, CLOUDFLARE_ACCOUNT_ID: this.state.accountId },
    });
    if (result.code !== 0) {
      throw new Error(`wrangler deploy 失败（exit ${result.code}）：${result.stderr.slice(0, 500)}`);
    }
    this.out("Worker 已部署。");
  }

  private async stepSmoke(): Promise<void> {
    const base = `https://${this.state.domain}`;
    const health = await this.fetchFn(`${base}/__health`);
    if (health.status !== 200) throw new Error(`冒烟自检失败：${base}/__health 返回 ${health.status}`);
    const home = await this.fetchFn(`${base}/`);
    if (home.status !== 200) throw new Error(`冒烟自检失败：${base}/ 返回 ${home.status}`);
    this.out(`冒烟自检通过：${base}/__health 200，${base}/ 200。`);
  }

  private stepFinish(): void {
    // If provision ran in an earlier process, the one-time secrets
    // were printed there and cannot be re-printed: the admin
    // passphrase exists nowhere except that printout, and the
    // WeChat Token lives only as a Worker Secret value Cloudflare
    // never returns. Say so plainly instead of printing blanks.
    if (this.adminPassphrase === "") {
      this.out("\n安装完成。");
      this.out(`  店铺地址：https://${this.state.domain}/`);
      this.out("  一次性密钥（店长口令、公众号 Token）是在 provision 那次运行里打印的，本次恢复运行无法重新打印。");
      this.out("  如果当时没记下来，请轮换：店长口令用 npm run admin:passphrase 重新生成并替换两个 secret；公众号 Token 在公众号后台改一个新值，再用 wrangler secret put WECHAT_TOKEN 更新。");
      if (this.state.wechat.appIdSet) {
        this.out(`  公众号回调地址仍是：https://${this.state.domain}/wechat（Token 与 EncodingAESKey 以公众号后台的当前值为准）。`);
      }
      return;
    }
    const once: OnceSecrets = {
      callbackUrl: `https://${this.state.domain}/wechat`,
      wechatToken: this.wechatToken,
      encodingAesKey: this.wechatAesKey,
      adminPassphrase: this.adminPassphrase,
    };
    this.onceSecrets = once;
    this.out("\n安装完成。下面这组信息只打印一次，请现在就记下来（不要发给任何人、不要贴进聊天记录）：");
    this.out(`  店铺地址：https://${this.state.domain}/`);
    this.out(`  店长后台：https://${this.state.domain}/admin（口令：${once.adminPassphrase}，请存进密码管理器）`);
    if (this.state.wechat.appIdSet) {
      this.out("  公众号后台 → 设置与开发 → 服务器配置，填这三项：");
      this.out(`    服务器地址(URL)：${once.callbackUrl}`);
      this.out(`    令牌(Token)：${once.wechatToken}`);
      this.out(`    消息加解密密钥(EncodingAESKey)：${once.encodingAesKey}`);
      this.out("  注意：Cloudflare 的 secret 写入后要 3–5 分钟才全网生效——刚配好回调如果验证失败，先等几分钟再试，不要反复改配置。");
    } else {
      this.out("  公众号还没接：点单站已可正常使用，稍后在公众号后台按文档 docs/ONBOARDING.md 补回调配置。");
    }
  }
}

/** Runs the wizard from a saved state file (resume) or a fresh state. */
export async function runWizard(opts: WizardOptions): Promise<WizardResult> {
  let initial: WizardState | undefined;
  if (existsSync(opts.statePath) && !opts.dryRun) {
    initial = loadState(opts.statePath);
  }
  const wizard = new Wizard(opts, initial);
  return wizard.run();
}

export { WIZARD_STEPS };
