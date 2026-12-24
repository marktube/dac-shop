// Wizard resume state (M8, DESIGN.md §10.1). After every completed
// step the wizard writes its progress to a JSON state file, so an
// interrupted run can `resume` instead of starting over. The state
// holds ONLY non-secret facts: ids, names, answers, and which steps
// are done. It NEVER holds a secret value — no API token, no
// WeChat Token / AESKey, no admin passphrase, no AI key, no
// FlareDrive token. A state file that somehow contains one of those
// keys is refused on load (defence in depth: a secret must never
// survive in a file the owner might paste somewhere).

import { readFileSync, writeFileSync } from "node:fs";
import {
  isValidCfName,
  isValidDomain,
  isValidPriceUnit,
  isValidTimezone,
  KNOWN_FULFILLMENT_MODES,
} from "./validate.ts";

/** Wizard steps, in order. `provision` creates the Cloudflare
 *  resources; `deploy` uploads the Worker; `smoke` checks it answers. */
export const WIZARD_STEPS = [
  "token",
  "shop",
  "storage",
  "wechat",
  "ai",
  "provision",
  "deploy",
  "smoke",
  "finish",
] as const;

export type WizardStep = (typeof WIZARD_STEPS)[number];

export interface WizardState {
  version: 1;
  /** Steps completed so far, in order (a step is recorded only after
   *  it fully succeeds). */
  done: WizardStep[];
  /** Cloudflare account id (from token verification). */
  accountId: string;
  /** Project directory the wizard works in. */
  projectDir: string;
  /** Example shop used for the seed ("dac" or "second-shop"). */
  example: string;
  /** Worker name (also the D1 / R2 / queue name stem). */
  workerName: string;
  /** Public domain the shop serves on. */
  domain: string;
  /** D1 database id created by the provision step ("" until then). */
  databaseId: string;
  /** R2 bucket name ("" when storage is FlareDrive). */
  bucketName: string;
  /** Queue names created by the provision step. */
  queueNames: string[];
  /** Migration filenames already applied to D1. */
  appliedMigrations: string[];
  /** Shop answers (non-secret): brand, price unit, fulfilment, tz. */
  shop: {
    brandName: string;
    brandNameEn: string;
    priceUnit: string;
    fulfillmentModes: string[];
    timezone: string;
  };
  /** Storage choice (no token stored — see the module comment). */
  storage: {
    provider: "r2" | "flaredrive";
    flaredriveBaseUrl: string;
    flaredriveAccount: string;
    flaredrivePrefix: string;
  };
  /** WeChat: only whether values were provided, never the values. */
  wechat: { appIdSet: boolean; aesKeySet: boolean };
  /** AI provider choice (no key stored). */
  ai: { provider: "workers-ai" | "openai-compatible"; endpointSet: boolean; keySet: boolean };
}

export function defaultState(projectDir: string): WizardState {
  return {
    version: 1,
    done: [],
    accountId: "",
    projectDir,
    example: "dac",
    workerName: "dac-shop",
    domain: "",
    databaseId: "",
    bucketName: "",
    queueNames: [],
    appliedMigrations: [],
    shop: {
      brandName: "",
      brandNameEn: "",
      priceUnit: "CNY",
      fulfillmentModes: ["pickup"],
      timezone: "Asia/Shanghai",
    },
    storage: { provider: "r2", flaredriveBaseUrl: "", flaredriveAccount: "", flaredrivePrefix: "" },
    wechat: { appIdSet: false, aesKeySet: false },
    ai: { provider: "workers-ai", endpointSet: false, keySet: false },
  };
}

/** Keys that must never appear in a state file. Loading a state file
 *  that contains one fails loudly instead of silently keeping it. */
const FORBIDDEN_STATE_KEYS = [
  "token",
  "api_token",
  "secret",
  "passphrase",
  "aes_key",
  "encoding_aes_key",
  "wechat_token",
  "ai_key",
  "flaredrive_token",
];

/** Walks an object tree and returns the first forbidden KEY found
 *  (keys only — step names like "token" in the `done` array are
 *  values, not keys, and must not trip the check). */
function findForbiddenKey(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenKey(item);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_STATE_KEYS.includes(k.toLowerCase())) return k;
      const hit = findForbiddenKey(v);
      if (hit) return hit;
    }
  }
  return null;
}

export function loadState(path: string): WizardState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (e) {
    throw new Error(`cannot read wizard state ${path}: ${(e as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`wizard state ${path} is not a JSON object`);
  }
  const forbidden = findForbiddenKey(parsed);
  if (forbidden) {
    throw new Error(
      `wizard state ${path} contains a forbidden key "${forbidden}" — secrets must never be stored in the state file; delete it and start over`,
    );
  }
  const s = parsed as Partial<WizardState>;
  if (s.version !== 1) throw new Error(`wizard state ${path} has unsupported version ${String(s.version)}`);
  const base = defaultState(typeof s.projectDir === "string" ? s.projectDir : ".");
  const merged: WizardState = { ...base, ...s, shop: { ...base.shop, ...(s.shop ?? {}) }, storage: { ...base.storage, ...(s.storage ?? {}) }, wechat: { ...base.wechat, ...(s.wechat ?? {}) }, ai: { ...base.ai, ...(s.ai ?? {}) } };
  validateState(path, merged);
  return merged;
}

/** Identifier/type validation on load (2026-12-24 audit, finding 41).
 *  A state file can arrive with a cloned/shared project directory and
 *  its identifiers steer token-bearing API calls (backup / restore /
 *  rollback / upgrade) and doctor's fetch — so every field is checked
 *  against the same validators the wizard prompts use, plus the
 *  Cloudflare id shapes (account id = 32 hex chars, D1 id = UUID).
 *  Empty string means "not provisioned yet" and is allowed where the
 *  wizard itself leaves the field empty until its step runs. */
function validateState(path: string, s: WizardState): void {
  const bad = (field: string, why: string): Error =>
    new Error(`wizard state ${path} has invalid ${field}: ${why} — refusing to use it; fix or delete the state file`);
  const isStr = (v: unknown): v is string => typeof v === "string";
  if (!Array.isArray(s.done) || !s.done.every((d) => (WIZARD_STEPS as readonly string[]).includes(d as string))) {
    throw bad("done", "must be an array of wizard step names");
  }
  if (!isStr(s.accountId) || (s.accountId !== "" && !/^[0-9a-f]{32}$/i.test(s.accountId))) {
    throw bad("accountId", "must be empty or a 32-char hex Cloudflare account id");
  }
  if (!isStr(s.projectDir) || s.projectDir === "") throw bad("projectDir", "must be a non-empty string");
  // example names a directory under examples/ — no path separators.
  if (!isStr(s.example) || !isValidCfName(s.example)) throw bad("example", "must be a plain example name");
  if (!isStr(s.workerName) || !isValidCfName(s.workerName)) throw bad("workerName", "must be a valid Cloudflare name");
  if (!isStr(s.domain) || (s.domain !== "" && !isValidDomain(s.domain))) {
    throw bad("domain", "must be empty or a bare hostname");
  }
  if (
    !isStr(s.databaseId) ||
    (s.databaseId !== "" &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.databaseId))
  ) {
    throw bad("databaseId", "must be empty or a D1 UUID");
  }
  if (!isStr(s.bucketName) || (s.bucketName !== "" && !isValidCfName(s.bucketName))) {
    throw bad("bucketName", "must be empty or a valid Cloudflare name");
  }
  if (!Array.isArray(s.queueNames) || !s.queueNames.every((q) => isStr(q) && isValidCfName(q))) {
    throw bad("queueNames", "must be an array of valid Cloudflare names");
  }
  if (
    !Array.isArray(s.appliedMigrations) ||
    !s.appliedMigrations.every((m) => isStr(m) && /^[A-Za-z0-9][A-Za-z0-9._-]*\.sql$/.test(m))
  ) {
    throw bad("appliedMigrations", "must be an array of migration filenames");
  }
  const shop = s.shop;
  if (
    !isStr(shop.brandName) || !isStr(shop.brandNameEn) ||
    !isStr(shop.priceUnit) || !isValidPriceUnit(shop.priceUnit) ||
    !Array.isArray(shop.fulfillmentModes) ||
    !shop.fulfillmentModes.every((m) => (KNOWN_FULFILLMENT_MODES as readonly string[]).includes(m as string)) ||
    !isStr(shop.timezone) || !isValidTimezone(shop.timezone)
  ) {
    throw bad("shop", "brand/priceUnit/fulfillmentModes/timezone failed validation");
  }
  const storage = s.storage;
  if (
    (storage.provider !== "r2" && storage.provider !== "flaredrive") ||
    !isStr(storage.flaredriveBaseUrl) || !isStr(storage.flaredriveAccount) || !isStr(storage.flaredrivePrefix)
  ) {
    throw bad("storage", "provider must be r2|flaredrive and FlareDrive fields strings");
  }
  if (typeof s.wechat.appIdSet !== "boolean" || typeof s.wechat.aesKeySet !== "boolean") {
    throw bad("wechat", "appIdSet/aesKeySet must be booleans");
  }
  if (
    (s.ai.provider !== "workers-ai" && s.ai.provider !== "openai-compatible") ||
    typeof s.ai.endpointSet !== "boolean" || typeof s.ai.keySet !== "boolean"
  ) {
    throw bad("ai", "provider must be workers-ai|openai-compatible and flags booleans");
  }
}

/** Writes the state file with owner-only permissions (0600). */
export function saveState(path: string, state: WizardState): void {
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

/** Marks a step done (idempotent) and returns the new state. */
export function markStepDone(state: WizardState, step: WizardStep): WizardState {
  if (!state.done.includes(step)) return { ...state, done: [...state.done, step] };
  return state;
}

/** The next step that is not done yet, or null when all are done. */
export function nextStep(state: WizardState): WizardStep | null {
  for (const s of WIZARD_STEPS) {
    if (!state.done.includes(s)) return s;
  }
  return null;
}
