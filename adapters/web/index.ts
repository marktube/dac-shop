// Web ordering-site API — pure functions / route table draft (DESIGN.md §5, §6.2).
// M1 scope only: request validation, idempotency, rate-limit checks.
// No D1 access and no HTTP server here; the Worker wiring lands in M2.
// Route table is data so M2 can mount it without re-deriving the design.

import { createHash } from "node:crypto";
import type { CartLine } from "../../core/order.ts";

export interface RouteEntry {
  method: "GET" | "POST";
  path: string;
  /** Auth needed: none = public, session = /admin or bound-customer session. */
  auth: "none" | "session";
  description: string;
}

export const WEB_ROUTES: readonly RouteEntry[] = [
  { method: "GET", path: "/", auth: "none", description: "Storefront: menu, sold-out greying, brand theme" },
  { method: "GET", path: "/api/menu", auth: "none", description: "Menu JSON" },
  { method: "POST", path: "/api/orders", auth: "none", description: "Place an order (anonymous or bound identity; client UUID idempotency; server-side pricing)" },
  { method: "GET", path: "/o/:token", auth: "none", description: "Look up an order by its 128-bit lookup token" },
  { method: "GET", path: "/api/orders/:uuid", auth: "session", description: "Owner/staff order lookup by UUID (admin session required, not public)" },
  { method: "GET", path: "/history", auth: "session", description: "Bound-identity order history (names/status/time only)" },
  { method: "GET", path: "/assets/*", auth: "none", description: "Product images via StorageProvider streaming proxy" },
];

// --- POST /api/orders -----------------------------------------------------

export interface CreateOrderRequest {
  order_uuid: string;
  lines: CartLine[];
  fulfillment_mode: string;
  source: string;
  customer_name?: string;
  contact?: string;
  requested_at?: number;
  fulfillment_fields?: Record<string, string>;
  note?: string;
}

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
  }
  if (typeof b.fulfillment_mode !== "string" || b.fulfillment_mode.length === 0) {
    throw new OrderRequestError("fulfillment_mode is required");
  }
  if (typeof b.source !== "string" || b.source.length === 0) {
    throw new OrderRequestError("source is required");
  }
  return b as unknown as CreateOrderRequest;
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
  max_open_orders?: number;
  max_orders_per_min?: number;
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
