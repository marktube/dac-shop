// Pure input validation for the install wizard (M8, DESIGN.md §10.1).
// No I/O, no secrets — every function is unit-tested in test/m8.test.ts.

/** Cloudflare API tokens are 40 characters of [A-Za-z0-9_-]. A pasted
 *  token that is shorter, longer, or contains other characters is a
 *  copy error (or the wrong credential, e.g. an API key) — reject it
 *  before any API call, so the failure is a clear local message
 *  instead of a confusing 403 from Cloudflare. */
export function isValidCfToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{40}$/.test(token);
}

/** A bare hostname: no scheme, no path, no port, no trailing dot. */
export function isValidDomain(domain: string): boolean {
  if (domain.length === 0 || domain.length > 253) return false;
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return false;
  if (domain.includes("/") || domain.includes(":") || domain.includes(" ")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  return labels.every((l) => /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/.test(l));
}

/** Timezone must be a real IANA name (Intl knows the full list). */
export function isValidTimezone(tz: string): boolean {
  try {
    return (Intl.supportedValuesOf("timeZone") as string[]).includes(tz);
  } catch {
    return false;
  }
}

/** ISO 4217-style price unit: three uppercase letters (CNY default). */
export function isValidPriceUnit(unit: string): boolean {
  return /^[A-Z]{3}$/.test(unit);
}

/** Worker / D1 / R2 names: lowercase letters, digits, hyphens, and
 *  must start with a letter or digit (Cloudflare's own rule). */
export function isValidCfName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(name);
}

/** An https base URL (FlareDrive instance, AI endpoint). */
export function isValidHttpsUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname !== "";
  } catch {
    return false;
  }
}

/** WeChat Official Account AppID: 18 characters starting with "wx"
 *  (wx + 16 hex chars). A wrong-length value is a paste error. */
export function isValidWechatAppId(appId: string): boolean {
  return /^wx[0-9a-f]{16}$/.test(appId);
}

/** WeChat EncodingAESKey: 43 base64 characters (a 256-bit key). */
export function isValidEncodingAesKey(key: string): boolean {
  return /^[A-Za-z0-9+/]{43}$/.test(key);
}

/** Storage key shape (hero image keys, FlareDrive prefix): relative,
 *  no parent traversal, no whitespace. */
export function isValidStorageKey(key: string): boolean {
  if (key === "" || key.length > 200) return false;
  if (key.startsWith("/") || key.includes("..") || /\s/.test(key)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(key);
}

/** Fulfilment modes offered by the shop (data-defined, DESIGN.md
 *  §2.2): "pickup" is always available; "deliver_to_desk" and
 *  "dine_in" are opt-in. Unknown ids are rejected — a typo here
 *  would silently offer a mode the shop cannot fulfil. */
export const KNOWN_FULFILLMENT_MODES = ["pickup", "deliver_to_desk", "dine_in"] as const;

export function parseFulfillmentModes(raw: string): string[] | null {
  const modes = raw
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m !== "");
  if (modes.length === 0) return null;
  if (new Set(modes).size !== modes.length) return null;
  if (!modes.every((m) => (KNOWN_FULFILLMENT_MODES as readonly string[]).includes(m))) return null;
  return modes;
}
