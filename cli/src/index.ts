#!/usr/bin/env node
// create-dac-shop — install wizard for dac-shop (M8, DESIGN.md §10.1).
//   npx @marktube/create-dac-shop [init|resume|doctor|upgrade|backup|rollback]
// Commands that touch Cloudflare take the API token from the
// CLOUDFLARE_API_TOKEN environment variable or ask for it (hidden
// input); the token is never written to a file. --dry-run walks the
// whole wizard against an in-memory mock and creates nothing.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CfClient } from "./cf.ts";
import { MockCfApi } from "./mock.ts";
import { MockRunner, ProcessRunner } from "./runner.ts";
import { ReadlinePrompter, StaticPrompter, type Prompter } from "./prompts.ts";
import { runWizard, scaffoldProject, SCAFFOLD_ENTRIES } from "./wizard.ts";
import { CORE_TABLES, EXPECTED_SECRETS, formatDoctorReport, runDoctor } from "./doctor.ts";
import { runBackup, runRestoreBackup, runRollback, runUpgrade } from "./commands.ts";
import { loadState } from "./state.ts";

import { DRY_RUN_TOKEN, DEFAULT_DRY_RUN_ANSWERS } from "./dry-run.ts";

const USAGE = `create-dac-shop — dac-shop 安装向导 (M8)

用法：
  create-dac-shop [init] [--dir <项目目录>] [--example dac|second-shop] [--dry-run]
  create-dac-shop resume [--dir <项目目录>]
  create-dac-shop doctor [--dir <项目目录>]
  create-dac-shop upgrade [--dir <项目目录>]
  create-dac-shop backup --file <备份文件> [--dir <项目目录>]
  create-dac-shop rollback [--version <版本id>] [--dir <项目目录>]
  create-dac-shop rollback --restore <备份文件> [--dir <项目目录>]

选项：
  --dry-run            全部步骤走内存 mock，不建任何真实资源、不写状态文件
  --non-interactive    不提问（配合 --dry-run 用默认答案走完向导）
  --state <path>       状态文件位置（默认 <项目目录>/.dac-shop-init.json）
  --template <dir>     脚手架模板目录（默认自动找：cli/template 或仓库根目录）
  --help               显示本帮助

Cloudflare API Token 从 CLOUDFLARE_API_TOKEN 环境变量取，没有就现场问（输入不回显）。
Token 只在本次运行中使用，绝不写文件、绝不发给 AI。
`;

interface Flags {
  command: string;
  dir: string;
  example: string;
  dryRun: boolean;
  nonInteractive: boolean;
  statePath?: string | undefined;
  templateDir?: string | undefined;
  versionId?: string | undefined;
  filePath?: string | undefined;
  help: boolean;
}

function parseArgs(argv: string[]): Flags {
  const flags: Flags = {
    command: "init",
    dir: ".",
    example: "dac",
    dryRun: false,
    nonInteractive: false,
    help: false,
  };
  const args = [...argv];
  const positional: string[] = [];
  while (args.length > 0) {
    const a = args.shift() as string;
    if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--non-interactive") flags.nonInteractive = true;
    else if (a === "--help" || a === "-h") flags.help = true;
    else if (a === "--dir") flags.dir = args.shift() ?? ".";
    else if (a === "--example") flags.example = args.shift() ?? "dac";
    else if (a === "--state") flags.statePath = args.shift();
    else if (a === "--template") flags.templateDir = args.shift();
    else if (a === "--version") flags.versionId = args.shift();
    else if (a === "--file") flags.filePath = args.shift();
    else if (a === "--restore") {
      flags.command = "rollback";
      flags.filePath = args.shift();
    } else if (a.startsWith("--")) {
      throw new Error(`未知选项：${a}（用 --help 看用法）`);
    } else {
      positional.push(a);
    }
  }
  if (positional.length > 0) flags.command = positional[0] as string;
  if (positional.length > 1) throw new Error(`多余参数：${positional.slice(1).join(" ")}`);
  return flags;
}

function resolveTemplateDir(explicit?: string): string {
  if (explicit) return explicit;
  const cliDir = join(fileURLToPath(new URL(".", import.meta.url)), "..");
  const packaged = join(cliDir, "template");
  if (existsSync(join(packaged, "wrangler.toml"))) return packaged;
  // Developing inside the dac-shop repo: the template is the repo root.
  return resolve(cliDir, "..");
}

async function main(argv: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseArgs(argv);
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  if (flags.help) {
    console.log(USAGE);
    return 0;
  }
  if (!["init", "resume", "doctor", "upgrade", "backup", "rollback"].includes(flags.command)) {
    console.error(`未知命令：${flags.command}（用 --help 看用法）`);
    return 2;
  }
  if (flags.command === "backup" && !flags.filePath) {
    console.error("backup 需要 --file <备份文件>。");
    return 2;
  }

  const projectDir = resolve(flags.dir);
  const statePath = flags.statePath ?? join(projectDir, ".dac-shop-init.json");
  const dryRun = flags.dryRun;

  const mock = new MockCfApi();
  const fetchFn = dryRun ? mock.smokeFetch : globalThis.fetch;

  const prompter: Prompter =
    dryRun && flags.nonInteractive
      ? new StaticPrompter(DEFAULT_DRY_RUN_ANSWERS)
      : new ReadlinePrompter();

  // The API token: env var first, then prompt (or the dry-run
  // placeholder in non-interactive dry-run mode). It is never
  // written to a file. The wizard's token step re-verifies it.
  let token = process.env.CLOUDFLARE_API_TOKEN ?? "";
  if (token === "" && dryRun && flags.nonInteractive) token = DRY_RUN_TOKEN;
  if (token === "") {
    token = await prompter.askSecret("Cloudflare API Token");
  }

  const cf = new CfClient({
    token,
    accountId: "",
    fetchFn: dryRun ? mock.fetch : globalThis.fetch,
  });
  const runner = dryRun ? new MockRunner() : new ProcessRunner();

  try {
    switch (flags.command) {
      case "init":
      case "resume": {
        if (flags.command === "resume" && !existsSync(statePath)) {
          console.error(`没有找到状态文件 ${statePath}，请先跑 init。`);
          return 1;
        }
        // Scaffold a fresh project when the target dir has no shop yet.
        if (!existsSync(join(projectDir, "wrangler.toml"))) {
          const templateDir = resolveTemplateDir(flags.templateDir);
          if (dryRun) {
            console.log(`(dry-run) 会从 ${templateDir} 脚手架：${SCAFFOLD_ENTRIES.join(", ")}`);
          } else {
            scaffoldProject(projectDir, templateDir, (l) => console.log(l));
          }
        }
        const result = await runWizard({
          prompter,
          cf,
          runner,
          fetchFn,
          projectDir,
          statePath,
          dryRun,
          example: flags.example,
          token,
          templateDir: resolveTemplateDir(flags.templateDir),
        });
        console.log(`\n完成 ${result.stepsRun.length} 步：${result.stepsRun.join(", ")}。`);
        if (dryRun) {
          console.log("(dry-run) 以上全部走内存 mock，没有建任何真实资源。");
        }
        break;
      }
      case "doctor": {
        const state = loadState(statePath);
        cf.setAccountId(state.accountId);
        const expectedSecrets = [...EXPECTED_SECRETS];
        if (state.wechat.appIdSet) expectedSecrets.push("WECHAT_APPID", "WECHAT_ENCODING_AES_KEY", "WECHAT_TOKEN");
        if (state.storage.provider === "flaredrive") expectedSecrets.push("FLAREDRIVE_TOKEN");
        const checks = await runDoctor({
          cf,
          fetchFn,
          workerName: state.workerName,
          domain: state.domain,
          expectedTables: CORE_TABLES,
          expectedSecrets,
          storageProvider: state.storage.provider,
        });
        console.log(formatDoctorReport(checks));
        return checks.every((c) => c.ok) ? 0 : 1;
      }
      case "upgrade": {
        const state = loadState(statePath);
        cf.setAccountId(state.accountId);
        await runUpgrade({ cf, runner, projectDir, statePath, token });
        break;
      }
      case "backup": {
        const state = loadState(statePath);
        cf.setAccountId(state.accountId);
        await runBackup({ cf, runner, projectDir, statePath }, flags.filePath as string);
        break;
      }
      case "rollback": {
        const state = loadState(statePath);
        cf.setAccountId(state.accountId);
        if (flags.filePath) {
          await runRestoreBackup({ cf, runner, projectDir, statePath }, flags.filePath);
        } else {
          await runRollback({ cf, runner, projectDir, statePath }, flags.versionId);
        }
        break;
      }
    }
    return 0;
  } catch (e) {
    console.error(`失败：${(e as Error).message}`);
    if (!dryRun) console.error(`进度已存在 ${statePath}，修好问题后跑 resume 继续。`);
    return 1;
  } finally {
    if (prompter instanceof ReadlinePrompter) prompter.close();
  }
}

process.exitCode = await main(process.argv.slice(2));
