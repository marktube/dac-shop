// Shell-out runner for the wizard (M8). The wizard shells out for
// exactly two things — `git pull` (upgrade) and `npx wrangler deploy`
// (deploy) — because uploading a Worker bundle is wrangler's job, not
// a raw API call. Everything else goes through the CfClient. The
// runner is injectable so --dry-run and tests can record the command
// instead of running it.

import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Runner {
  run(
    command: string,
    args: string[],
    opts: { cwd: string; env?: Record<string, string> },
  ): Promise<RunResult>;
}

export class ProcessRunner implements Runner {
  run(
    command: string,
    args: string[],
    opts: { cwd: string; env?: Record<string, string> },
  ): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env ?? {}) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  }
}

/** Records commands instead of running them; every call succeeds. */
export class MockRunner implements Runner {
  readonly calls: { command: string; args: string[]; cwd: string; env?: Record<string, string> }[] = [];

  async run(
    command: string,
    args: string[],
    opts: { cwd: string; env?: Record<string, string> },
  ): Promise<RunResult> {
    this.calls.push({ command, args, cwd: opts.cwd, ...(opts.env ? { env: opts.env } : {}) });
    return { code: 0, stdout: "(mock) ok\n", stderr: "" };
  }
}
