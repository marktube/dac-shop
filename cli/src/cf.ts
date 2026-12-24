// Cloudflare REST API client for the install wizard (M8). Thin
// wrapper over fetch: every method maps to one documented endpoint,
// errors carry the HTTP status and Cloudflare's own message, and the
// fetch implementation is injectable so tests and --dry-run can run
// against a mock instead of a real account. The client never logs a
// token or a secret value — request bodies that carry secrets are
// passed as { text: "..." } and only the secret NAME is ever included
// in an error or log line.

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class CfError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(`Cloudflare API ${status}: ${message}`);
    this.status = status;
  }
}

interface CfEnvelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result?: T;
}

export interface D1Database {
  uuid: string;
  name: string;
}

/** Encodes one API path segment (2026-12-24 audit, finding 41):
 *  identifiers come from the state file, so a crafted value must
 *  never be able to traverse to another API path. */
const seg = (v: string): string => encodeURIComponent(v);

export interface WorkerVersion {
  id: string;
  number: number;
  created_on: string;
}

export class CfClient {
  private readonly token: string;
  private accountId: string;
  private readonly fetchFn: FetchFn;

  constructor(opts: { token: string; accountId: string; fetchFn?: FetchFn }) {
    this.token = opts.token;
    this.accountId = opts.accountId;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
  }

  /** Sets the account id after token verification (the verify call
   *  itself needs no account id, so the client starts without one). */
  setAccountId(accountId: string): void {
    this.accountId = accountId;
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchFn(`https://api.cloudflare.com/client/v4${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    let body: CfEnvelope<T>;
    try {
      body = (await res.json()) as CfEnvelope<T>;
    } catch {
      throw new CfError(res.status, `non-JSON response (HTTP ${res.status})`);
    }
    if (!res.ok || body.success === false) {
      const msg = body.errors?.[0]?.message ?? `HTTP ${res.status}`;
      throw new CfError(res.status, msg);
    }
    return body.result as T;
  }

  /** Verifies the token and returns the account id + token status.
   *  Throws CfError(403) for a bad token. */
  async verifyToken(): Promise<{ id: string; status: string }> {
    return this.call<{ id: string; status: string }>("/user/tokens/verify", { method: "GET" });
  }

  async listD1Databases(): Promise<D1Database[]> {
    return this.call<D1Database[]>(`/accounts/${seg(this.accountId)}/d1/database`, { method: "GET" });
  }

  async createD1Database(name: string): Promise<D1Database> {
    return this.call<D1Database>(`/accounts/${seg(this.accountId)}/d1/database`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  }

  /** Runs one D1 statement (the query API takes one statement per
   *  call — the wizard splits migration/seed files first). */
  async d1Query(databaseId: string, sql: string): Promise<unknown> {
    return this.call<unknown>(`/accounts/${seg(this.accountId)}/d1/database/${seg(databaseId)}/query`, {
      method: "POST",
      body: JSON.stringify({ sql }),
    });
  }

  async listR2Buckets(): Promise<{ name: string }[]> {
    return this.call<{ name: string }[]>(`/accounts/${seg(this.accountId)}/r2/buckets`, {
      method: "GET",
    });
  }

  async createR2Bucket(name: string): Promise<{ name: string }> {
    return this.call<{ name: string }>(`/accounts/${seg(this.accountId)}/r2/buckets/${seg(name)}`, {
      method: "PUT",
    });
  }

  async listQueues(): Promise<{ queue_id: string; queue_name: string }[]> {
    return this.call<{ queue_id: string; queue_name: string }[]>(
      `/accounts/${seg(this.accountId)}/queues`,
      { method: "GET" },
    );
  }

  async createQueue(queueName: string): Promise<{ queue_id: string; queue_name: string }> {
    return this.call<{ queue_id: string; queue_name: string }>(
      `/accounts/${seg(this.accountId)}/queues`,
      { method: "POST", body: JSON.stringify({ queue_name: queueName }) },
    );
  }

  /** Sets a Worker secret by NAME. The value travels only in this
   *  request body and is never logged. */
  async setWorkerSecret(scriptName: string, name: string, text: string): Promise<void> {
    await this.call(`/accounts/${seg(this.accountId)}/workers/scripts/${seg(scriptName)}/secrets`, {
      method: "PUT",
      body: JSON.stringify({ name, text, type: "secret_text" }),
    });
  }

  /** Lists Worker secret NAMES only — Cloudflare never returns values
   *  here, and the wizard never asks for them. */
  async listWorkerSecrets(scriptName: string): Promise<string[]> {
    const rows = await this.call<{ name: string; type: string }[]>(
      `/accounts/${seg(this.accountId)}/workers/scripts/${seg(scriptName)}/secrets`,
      { method: "GET" },
    );
    return rows.map((r) => r.name);
  }

  /** Checks whether a Worker script exists (a 404 means "not yet"). */
  async workerExists(scriptName: string): Promise<boolean> {
    try {
      await this.call(
        `/accounts/${seg(this.accountId)}/workers/scripts/${seg(scriptName)}`,
        { method: "GET" },
      );
      return true;
    } catch (e) {
      if (e instanceof CfError && e.status === 404) return false;
      throw e;
    }
  }

  async listWorkerVersions(scriptName: string): Promise<WorkerVersion[]> {
    return this.call<WorkerVersion[]>(
      `/accounts/${seg(this.accountId)}/workers/scripts/${seg(scriptName)}/versions`,
      { method: "GET" },
    );
  }

  /** Rolls a Worker back to an earlier version by creating a new
   *  deployment that points at it. */
  async deployWorkerVersion(scriptName: string, versionId: string): Promise<void> {
    await this.call(`/accounts/${seg(this.accountId)}/workers/scripts/${seg(scriptName)}/deployments`, {
      method: "POST",
      body: JSON.stringify({ version_id: versionId }),
    });
  }
}
