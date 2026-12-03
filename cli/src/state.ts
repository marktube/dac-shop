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
  return { ...base, ...s, shop: { ...base.shop, ...(s.shop ?? {}) }, storage: { ...base.storage, ...(s.storage ?? {}) }, wechat: { ...base.wechat, ...(s.wechat ?? {}) }, ai: { ...base.ai, ...(s.ai ?? {}) } };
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
