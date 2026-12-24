// Web ordering-site API — pure functions / route table draft (DESIGN.md §5, §6.2).
// M1 scope only: request validation, idempotency, rate-limit checks.
// No D1 access and no HTTP server here; the Worker wiring lands in M2.
// Route table is data so M2 can mount it without re-deriving the design.

import { createHash } from "node:crypto";

export interface RouteEntry {
  method: "GET" | "POST";
  path: string;
  /** Auth needed: none = public, session = /admin or bound-customer session. */
  auth: "none" | "session";
  description: string;
}

export const WEB_ROUTES: readonly RouteEntry[] = [
  { method: "GET", path: "/", auth: "none", description: "Storefront: menu, sold-out greying, brand theme" },
  { method: "GET", path: "/order", auth: "none", description: "Order page (compact storefront for shared links)" },
  { method: "GET", path: "/api/menu", auth: "none", description: "Menu JSON" },
  { method: "POST", path: "/api/orders", auth: "none", description: "Place an order (anonymous or bound identity; client UUID idempotency; server-side pricing)" },
  { method: "GET", path: "/o/:token", auth: "none", description: "Look up an order by its 128-bit lookup token" },
  { method: "POST", path: "/api/orders/:uuid/cancel", auth: "none", description: "Cancel an order (lookup-token authenticated; state machine decides which states can cancel)" },
  { method: "GET", path: "/api/orders/:uuid", auth: "session", description: "Owner/staff order lookup by UUID (admin session required, not public)" },
  { method: "GET", path: "/history", auth: "session", description: "Bound-identity order history (names/status/time only)" },
  { method: "GET", path: "/__health", auth: "none", description: "Liveness probe (M0 contract)" },
  { method: "GET", path: "/assets/*", auth: "none", description: "Product images via StorageProvider streaming proxy" },
];

// --- POST /api/orders -----------------------------------------------------

/** One order line as the client sends it. Options may be bare option ids
 *  (the order form sends these; the server prices them) or objects with a
 *  client-claimed price_delta (API clients; a mismatch with the server
 *  price is a stale cart — see core/order.ts priceOrder). */
export interface CreateOrderLineInput {
  product_id: string;
  qty: number;
  options?: (string | { option_id: string; price_delta?: number })[];
  /** Per-drink note (max 200 chars). */
  note?: string;
  /** Client-claimed line total, if any — used only to detect a stale cart. */
  client_total?: number;
}

export interface CreateOrderRequest {
  order_uuid: string;
  lines: CreateOrderLineInput[];
  fulfillment_mode: string;
  source: string;
  customer_name?: string;
  contact?: string;
  requested_at?: number;
  /** Requested pickup/delivery time as HH:MM (24-hour, minute precision),
   *  picked with a time input — no longer free text. */
  requested_text?: string;
  fulfillment_fields?: Record<string, string>;
  note?: string;
  /** Cloudflare Turnstile token from the checkout widget (M2.10).
   *  Verified server-side before the order is created; not part of
   *  the stored order. */
  turnstileToken?: string;
}

/** Field length caps (defence against oversized bodies; the 1 MB body cap
 *  stays at the HTTP layer). */
export const MAX_NAME_LEN = 20;
export const MAX_CONTACT_LEN = 11;
export const MAX_TEXT_LEN = 100;
export const MAX_NOTE_LEN = 500;
export const MAX_LINE_NOTE_LEN = 200;
/** fulfillment_fields caps (2026-12-24 audit): at most 8 entries with
 *  keys up to 40 chars (values keep the MAX_TEXT_LEN cap). */
export const MAX_FULFILLMENT_FIELDS = 8;
export const MAX_FULFILLMENT_KEY_LEN = 40;
/** Turnstile token length cap (2026-12-24 audit), defined with the
 *  verifier and re-exported here for request validation. */
export { MAX_TURNSTILE_TOKEN_LEN } from "./turnstile.ts";
import { MAX_TURNSTILE_TOKEN_LEN } from "./turnstile.ts";

/** Mainland China mobile: 11 digits, 1 + [3-9] + 9 digits. */
export const MAINLAND_MOBILE_RE = /^1[3-9]\d{9}$/;
/** Requested pickup/delivery time: HH:MM, 24-hour, minute precision. */
export const REQUESTED_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Non-printable characters: Unicode control + format (incl. zero-width
 *  and bidi overrides) — a name must contain only printable characters. */
export const NON_PRINTABLE_RE = /[\p{Cc}\p{Cf}]/u;

export const ORDER_SOURCES: readonly string[] = ["wechat_link", "direct", "share"];

export type OrderRequestErrorCode = "INVALID_REQUEST";

export class OrderRequestError extends Error {
  readonly code: OrderRequestErrorCode;
  constructor(message: string) {
    super(message);
    this.name = "OrderRequestError";
    this.code = "INVALID_REQUEST";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates a POST /api/orders body. Throws OrderRequestError. */
export function validateCreateOrderRequest(body: unknown): CreateOrderRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new OrderRequestError("Order body must be a JSON object");
  }
  const b = body as Record<string, unknown>;
  if (typeof b.order_uuid !== "string" || !UUID_RE.test(b.order_uuid)) {
    throw new OrderRequestError("order_uuid must be a UUID (client-generated idempotency key)");
  }
  if (!Array.isArray(b.lines) || b.lines.length === 0) {
    throw new OrderRequestError("lines must be a non-empty array");
  }
  for (const line of b.lines as Record<string, unknown>[]) {
    if (typeof line !== "object" || line === null) {
      throw new OrderRequestError("Each order line must be an object");
    }
    if (typeof line.product_id !== "string" || line.product_id.length === 0) {
      throw new OrderRequestError("Each order line needs a product_id");
    }
    if (!Number.isInteger(line.qty) || (line.qty as number) <= 0) {
      throw new OrderRequestError(`Invalid qty for ${String(line.product_id)}`);
    }
    if (line.options !== undefined) {
      if (!Array.isArray(line.options)) {
        throw new OrderRequestError(`options for ${String(line.product_id)} must be an array`);
      }
      for (const opt of line.options as unknown[]) {
        if (typeof opt === "string") {
          if (opt.length === 0) {
            throw new OrderRequestError(`Empty option id for ${String(line.product_id)}`);
          }
        } else if (typeof opt === "object" && opt !== null) {
          const o = opt as Record<string, unknown>;
          if (typeof o.option_id !== "string" || o.option_id.length === 0) {
            throw new OrderRequestError(`Each option for ${String(line.product_id)} needs an option_id`);
          }
          if (
            o.price_delta !== undefined &&
            (!Number.isInteger(o.price_delta) || (o.price_delta as number) < 0)
          ) {
            throw new OrderRequestError(`Invalid price_delta for option ${String(o.option_id)}`);
          }
        } else {
          throw new OrderRequestError(`Invalid option for ${String(line.product_id)}`);
        }
      }
    }
    if (line.note !== undefined) {
      if (typeof line.note !== "string" || line.note.length > MAX_LINE_NOTE_LEN) {
        throw new OrderRequestError(
          `Line note for ${String(line.product_id)} must be a string up to ${MAX_LINE_NOTE_LEN} chars`,
        );
      }
    }
    if (
      line.client_total !== undefined &&
      (!Number.isInteger(line.client_total) || (line.client_total as number) < 0)
    ) {
      throw new OrderRequestError(`Invalid client_total for ${String(line.product_id)}`);
    }
  }
  if (typeof b.fulfillment_mode !== "string" || b.fulfillment_mode.length === 0) {
    throw new OrderRequestError("fulfillment_mode is required");
  }
  if (typeof b.source !== "string" || !ORDER_SOURCES.includes(b.source)) {
    throw new OrderRequestError(`source must be one of: ${ORDER_SOURCES.join(", ")}`);
  }
  // M2.1: checkout identity is required — an order without a name, a
  // contact and a pickup/delivery time cannot be fulfilled or chased.
  // Whitespace-only counts as missing. M2.9: the name is capped at 20
  // printable characters, the contact must be an 11-digit mainland
  // mobile number, and the time is a HH:MM pick (minute precision).
  const name = typeof b.customer_name === "string" ? b.customer_name.trim() : "";
  if (name.length === 0) {
    throw new OrderRequestError("customer_name is required");
  }
  if (name.length > MAX_NAME_LEN) {
    throw new OrderRequestError(`customer_name must be at most ${MAX_NAME_LEN} printable characters`);
  }
  if (NON_PRINTABLE_RE.test(name)) {
    throw new OrderRequestError("customer_name must contain only printable characters");
  }
  const contact = typeof b.contact === "string" ? b.contact.trim() : "";
  if (contact.length === 0) {
    throw new OrderRequestError("contact is required");
  }
  if (!MAINLAND_MOBILE_RE.test(contact)) {
    throw new OrderRequestError("contact must be an 11-digit mainland mobile number");
  }
  if (b.requested_at !== undefined && !Number.isInteger(b.requested_at)) {
    throw new OrderRequestError("requested_at must be an integer epoch (ms)");
  }
  const reqText = typeof b.requested_text === "string" ? b.requested_text.trim() : "";
  if (reqText.length === 0) {
    throw new OrderRequestError("requested_text is required");
  }
  if (!REQUESTED_TIME_RE.test(reqText)) {
    throw new OrderRequestError("requested_text must be a time HH:MM (24-hour, minute precision)");
  }
  // fulfillment_fields bounds (2026-12-24 audit): entry count and key
  // length were unbounded, so one order could store close to the body
  // cap in arbitrary keys; arrays are rejected too (typeof [] is
  // "object"). The stored object is rebuilt from validated entries —
  // never the raw request object cast through.
  let fulfillmentFields: Record<string, string> | undefined;
  if (b.fulfillment_fields !== undefined) {
    if (
      typeof b.fulfillment_fields !== "object" ||
      b.fulfillment_fields === null ||
      Array.isArray(b.fulfillment_fields)
    ) {
      throw new OrderRequestError("fulfillment_fields must be an object");
    }
    const entries = Object.entries(b.fulfillment_fields as Record<string, unknown>);
    if (entries.length > MAX_FULFILLMENT_FIELDS) {
      throw new OrderRequestError(
        `fulfillment_fields must have at most ${MAX_FULFILLMENT_FIELDS} entries`,
      );
    }
    fulfillmentFields = {};
    for (const [k, v] of entries) {
      if (k.length === 0 || k.length > MAX_FULFILLMENT_KEY_LEN) {
        throw new OrderRequestError(
          `fulfillment_fields keys must be 1..${MAX_FULFILLMENT_KEY_LEN} chars`,
        );
      }
      if (typeof v !== "string" || v.length > MAX_TEXT_LEN) {
        throw new OrderRequestError(`fulfillment_fields.${k} must be a string up to ${MAX_TEXT_LEN} chars`);
      }
      fulfillmentFields[k] = v;
    }
  }
  if (b.note !== undefined) {
    if (typeof b.note !== "string" || b.note.length > MAX_NOTE_LEN) {
      throw new OrderRequestError(`note must be a string up to ${MAX_NOTE_LEN} chars`);
    }
  }
  if (
    b.turnstileToken !== undefined &&
    (typeof b.turnstileToken !== "string" || b.turnstileToken.length > MAX_TURNSTILE_TOKEN_LEN)
  ) {
    throw new OrderRequestError(
      `turnstileToken must be a string up to ${MAX_TURNSTILE_TOKEN_LEN} chars`,
    );
  }
  const req = b as unknown as CreateOrderRequest;
  if (fulfillmentFields !== undefined) req.fulfillment_fields = fulfillmentFields;
  return req;
}

// --- Idempotency (DESIGN.md §6.2) ----------------------------------------

/** Canonical JSON: object keys sorted, so equal bodies hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** request_hash stored on orders: SHA-256 of the canonical request body. */
export function computeRequestHash(body: unknown): string {
  return createHash("sha256").update(canonicalJson(body), "utf8").digest("hex");
}

export type IdempotencyOutcome = "new" | "same";

/**
 * Decides what a repeated client UUID means.
 * - No stored order -> "new": proceed.
 * - Stored order with the same request_hash -> "same": return the stored order.
 * - Stored order with a different request_hash -> throw: HTTP 409.
 */
export function checkIdempotency(
  storedRequestHash: string | null,
  requestHash: string,
): IdempotencyOutcome {
  if (storedRequestHash === null) return "new";
  if (storedRequestHash === requestHash) return "same";
  const error = new Error("Same order_uuid with a different request body") as Error & {
    status: number;
  };
  error.status = 409;
  throw error;
}

// --- Peak limiting (DESIGN.md §6.3) ---------------------------------------

export interface ShopLimits {
  max_open_orders?: number | undefined;
  max_orders_per_min?: number | undefined;
}

export interface LimitCheck {
  allowed: boolean;
  /** Human-facing reason, rendered by the caller ("now too busy, try later"). */
  reason?: string;
}

/**
 * Automatic peak limiting from settings.limits. An unset limit means
 * "no limit". The caller supplies the current counts (from D1 in M2).
 */
export function checkRateLimits(
  limits: ShopLimits,
  openOrders: number,
  ordersLastMinute: number,
): LimitCheck {
  if (limits.max_open_orders !== undefined && openOrders >= limits.max_open_orders) {
    return { allowed: false, reason: "max_open_orders reached" };
  }
  if (limits.max_orders_per_min !== undefined && ordersLastMinute >= limits.max_orders_per_min) {
    return { allowed: false, reason: "max_orders_per_min reached" };
  }
  return { allowed: true };
}
