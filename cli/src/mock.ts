// In-memory mock of the Cloudflare API (M8). Used by --dry-run and
// by tests: the wizard runs its real code against this mock, so a
// dry-run exercises the same steps, the same validation, and the same
// state transitions as a live run — without touching any real account.
// The mock keeps just enough state to be believable: created
// databases / buckets / queues, D1 tables (parsed out of CREATE TABLE
// statements), settings rows (parsed out of the seed upserts), secret
// NAMES (values are accepted and immediately dropped — the mock never
// stores one), and Worker versions. Every request is recorded in
// `calls` for assertions.

import type { FetchFn } from "./cf.ts";

export interface MockCall {
  method: string;
  path: string;
  body?: unknown;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function ok<T>(result: T): Response {
  return jsonResponse(200, { success: true, errors: [], messages: [], result });
}

function fail(status: number, message: string): Response {
  return jsonResponse(status, {
    success: false,
    errors: [{ code: status, message }],
    messages: [],
    result: null,
  });
}

export class MockCfApi {
  readonly calls: MockCall[] = [];
  readonly databases: { uuid: string; name: string }[] = [];
  readonly buckets: string[] = [];
  readonly queues: { queue_id: string; queue_name: string }[] = [];
  /** database uuid -> table names created by applied migrations. */
  readonly tables: Map<string, Set<string>> = new Map();
  /** database uuid -> settings key/value rows from the seed. */
  readonly settings: Map<string, Map<string, string>> = new Map();
  /** script name -> secret names (values are never stored). */
  readonly secrets: Map<string, string[]> = new Map();
  /** script name -> versions (newest first). */
  readonly versions: Map<string, { id: string; number: number; created_on: string }[]> = new Map();
  readonly deployments: { script: string; versionId: string }[] = [];
  /** When false, token verification fails (simulates a bad token). */
  tokenValid = true;
  /** When set, the domain smoke check answers this status. */
  smokeStatus = 200;

  private dbState(uuid: string): { tables: Set<string>; settings: Map<string, string> } {
    let tables = this.tables.get(uuid);
    if (!tables) {
      tables = new Set();
      this.tables.set(uuid, tables);
    }
    let settings = this.settings.get(uuid);
    if (!settings) {
      settings = new Map();
      this.settings.set(uuid, settings);
    }
    return { tables, settings };
  }

  /** Applies one D1 statement to the mock database state. */
  private applyStatement(uuid: string, sql: string): void {
    const { tables, settings } = this.dbState(uuid);
    const create = /CREATE TABLE (?:IF NOT EXISTS )?["'`]?([A-Za-z0-9_]+)/i.exec(sql);
    if (create?.[1]) tables.add(create[1]);
    const setting = /INSERT INTO settings \(key, value, version\) VALUES \('((?:[^']|'')*)', '((?:[^']|'')*)'/i.exec(sql);
    if (setting?.[1] !== undefined && setting[2] !== undefined) {
      settings.set(setting[1].replace(/''/g, "'"), setting[2].replace(/''/g, "'"));
    }
  }

  readonly fetch: FetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/client\/v4/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (init?.body) {
      try {
        body = JSON.parse(String(init.body)) as unknown;
      } catch {
        body = undefined;
      }
    }
    this.calls.push({ method, path, body });

    // Token verification.
    if (path === "/user/tokens/verify" && method === "GET") {
      return this.tokenValid
        ? ok({ id: "mock-account-id", status: "active" })
        : fail(403, "Invalid API Token");
    }

    // D1 databases.
    const d1List = /^\/accounts\/([^/]+)\/d1\/database$/.exec(path);
    if (d1List && method === "GET") return ok(this.databases);
    if (d1List && method === "POST") {
      const name = (body as { name?: string } | undefined)?.name ?? "";
      const existing = this.databases.find((d) => d.name === name);
      if (existing) return fail(409, `D1 database ${name} already exists`);
      const db = { uuid: `mock-d1-${this.databases.length + 1}`, name };
      this.databases.push(db);
      return ok(db);
    }
    const d1Query = /^\/accounts\/([^/]+)\/d1\/database\/([^/]+)\/query$/.exec(path);
    if (d1Query && method === "POST") {
      const uuid = d1Query[2] as string;
      const sql = (body as { sql?: string } | undefined)?.sql ?? "";
      if (!this.databases.some((d) => d.uuid === uuid)) return fail(404, "D1 database not found");
      this.applyStatement(uuid, sql);
      // The real D1 query API returns an ARRAY of per-statement results.
      const { tables } = this.dbState(uuid);
      const isTablesQuery = /FROM sqlite_master/i.test(sql);
      const results = isTablesQuery
        ? [...tables].map((name) => ({ name }))
        : [];
      return ok([{ results, meta: { changes: 1 } }]);
    }

    // R2 buckets.
    const r2List = /^\/accounts\/([^/]+)\/r2\/buckets$/.exec(path);
    if (r2List && method === "GET") return ok(this.buckets.map((name) => ({ name })));
    const r2One = /^\/accounts\/([^/]+)\/r2\/buckets\/([^/]+)$/.exec(path);
    if (r2One && method === "PUT") {
      const name = decodeURIComponent(r2One[2] as string);
      if (this.buckets.includes(name)) return fail(409, `Bucket ${name} already exists`);
      this.buckets.push(name);
      return ok({ name });
    }

    // Queues.
    const qList = /^\/accounts\/([^/]+)\/queues$/.exec(path);
    if (qList && method === "GET") return ok(this.queues);
    if (qList && method === "POST") {
      const name = (body as { queue_name?: string } | undefined)?.queue_name ?? "";
      const existing = this.queues.find((q) => q.queue_name === name);
      if (existing) return fail(409, `Queue ${name} already exists`);
      const q = { queue_id: `mock-q-${this.queues.length + 1}`, queue_name: name };
      this.queues.push(q);
      return ok(q);
    }

    // Worker secrets (names only).
    const secList = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)\/secrets$/.exec(path);
    if (secList && method === "GET") {
      const names = this.secrets.get(decodeURIComponent(secList[2] as string)) ?? [];
      return ok(names.map((name) => ({ name, type: "secret_text" })));
    }
    if (secList && method === "PUT") {
      const script = decodeURIComponent(secList[2] as string);
      const name = (body as { name?: string } | undefined)?.name ?? "";
      const names = this.secrets.get(script) ?? [];
      if (!names.includes(name)) names.push(name);
      this.secrets.set(script, names);
      return jsonResponse(201, { success: true, errors: [], messages: [], result: null });
    }

    // Worker script existence.
    const scriptOne = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)$/.exec(path);
    if (scriptOne && method === "GET") {
      const script = decodeURIComponent(scriptOne[2] as string);
      return this.versions.has(script)
        ? ok({ id: script })
        : fail(404, "Worker not found");
    }

    // Worker versions / deployments.
    const versions = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)\/versions$/.exec(path);
    if (versions && method === "GET") {
      const script = decodeURIComponent(versions[2] as string);
      return ok(this.versions.get(script) ?? []);
    }
    const deployments = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)\/deployments$/.exec(path);
    if (deployments && method === "POST") {
      const script = decodeURIComponent(deployments[2] as string);
      const versionId = (body as { version_id?: string } | undefined)?.version_id ?? "";
      this.deployments.push({ script, versionId });
      return ok({ id: `mock-deployment-${this.deployments.length}` });
    }

    return fail(404, `mock: no route for ${method} ${path}`);
  };

  /** Fetch for the public smoke check: answers /__health on any host. */
  readonly smokeFetch: FetchFn = async (url: string): Promise<Response> => {
    this.calls.push({ method: "GET", path: `smoke:${url}` });
    if (url.endsWith("/__health")) {
      return jsonResponse(this.smokeStatus, { ok: this.smokeStatus === 200 });
    }
    return new Response("<html>shop</html>", { status: this.smokeStatus });
  };

  /** Seeds a deployed Worker with two versions (for rollback tests). */
  seedWorker(script: string): void {
    this.versions.set(script, [
      { id: "mock-v2", number: 2, created_on: "2026-12-03T10:00:00Z" },
      { id: "mock-v1", number: 1, created_on: "2026-12-03T09:00:00Z" },
    ]);
  }
}
