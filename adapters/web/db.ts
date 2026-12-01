// Shop data layer (DESIGN.md §6.2).
// ShopDb is the only interface the web handlers talk to. Two implementations:
//   - D1ShopDb: the real one, over a D1 binding (Workers runtime).
//   - MemoryShopDb: an in-memory fake with the same semantics (same
//     uniqueness checks, same errors), used by tests.
// The D1 surface used here is a small structural interface (D1Like), so
// this file needs no Cloudflare types and stays testable under Node.
// Lookup tokens live 7 days ("a few days", DESIGN.md §6.1 — no exact
// number is specified there, so M2 fixes 7 days and documents it).

import { transitionOrder, type OrderStatus } from "../../core/order.ts";

export const LOOKUP_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Order statuses that count as "open" for peak limiting (§6.3). */
export const OPEN_ORDER_STATUSES: readonly string[] = ["created", "preparing", "ready"];

export class DbConflictError extends Error {
  readonly code = "DB_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "DbConflictError";
  }
}

/** Minimal D1 surface used by D1ShopDb (structural: env.DB satisfies it). */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number; last_row_id?: number | string } }>;
}

export interface D1Like {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatement[],
  ): Promise<{ results: T[] }[]>;
}

export interface ProductRow {
  product_id: string;
  name: string;
  name_en: string | null;
  price_amount: number;
  category: string | null;
  series: string | null;
  badge: string | null;
  /** JSON array of flavour tags. */
  tags: string;
  description: string | null;
  /** JSON array of option groups (core/menu.ts MenuOptionGroup). */
  option_groups: string;
  image_key: string | null;
  available: number;
  sort_order: number;
}

export interface OrderItemInput {
  product_id: string;
  name_snapshot: string;
  /** Server-computed unit price (base + option deltas), minor unit. */
  unit_amount: number;
  /** Keyed by option-group id: { option_id, label, price_delta }. */
  options: Record<string, { option_id: string; label: string; price_delta: number }>;
  qty: number;
  note?: string | null;
}

export interface OrderInput {
  order_uuid: string;
  request_hash: string;
  /** Display form, e.g. "007" (see core/identity.ts formatPickupNo). */
  pickup_no: string;
  order_date: string;
  source: string;
  fulfillment_mode: string;
  customer_name?: string | null;
  contact?: string | null;
  requested_at?: number | null;
  requested_text?: string | null;
  fulfillment_fields?: Record<string, string> | null;
  currency_unit: string;
  minor_unit: number;
  total_amount: number;
  pay_level: number;
  note?: string | null;
  items: OrderItemInput[];
  created_at: number;
}

export interface OrderItemRow {
  line_no: number;
  product_id: string;
  name_snapshot: string;
  price_amount_snapshot: number;
  /** JSON object keyed by option-group id (see OrderItemInput.options). */
  options_snapshot: string;
  qty: number;
  note: string | null;
}

export interface OrderRow {
  order_uuid: string;
  request_hash: string;
  pickup_no: string;
  order_date: string;
  fulfillment_mode: string;
  customer_name: string | null;
  contact: string | null;
  requested_at: number | null;
  requested_text: string | null;
  fulfillment_fields: string | null;
  currency_unit: string;
  minor_unit: number;
  total_amount: number;
  pay_level: number;
  pay_status: string;
  order_status: string;
  note: string | null;
  created_at: number;
  updated_at: number;
  items: OrderItemRow[];
  /** Expiry of the lookup token that found this row (null when looked up by UUID). */
  token_expires_at: number | null;
}

export interface ShopDb {
  getSetting(key: string): Promise<string | null>;
  listSettings(): Promise<Record<string, string>>;
  listProducts(): Promise<ProductRow[]>;
  getPickupCounter(order_date: string): Promise<number>;
  getOrderByUuid(order_uuid: string): Promise<OrderRow | null>;
  getOrderByTokenHash(token_hash: string): Promise<OrderRow | null>;
  countOpenOrders(): Promise<number>;
  countOrdersSince(sinceMs: number): Promise<number>;
  /** Inserts the order + items + event + lookup token + alert outbox row.
   *  The caller already allocated the pickup number (see getPickupCounter);
   *  the UNIQUE(order_date, pickup_no) guard turns a race into a
   *  DbConflictError, and the caller retries the same client UUID. */
  createOrder(input: OrderInput, tokenHash: string, tokenExpiresAt: number): Promise<OrderRow>;
  /** Moves the order to cancelled via the core state machine.
   *  Returns null when the order does not exist; throws
   *  OrderTransitionError when the current state cannot be cancelled. */
  cancelOrder(order_uuid: string, actor: string, nowMs: number): Promise<OrderRow | null>;
}

/** YYYY-MM-DD for `nowMs` in the shop's timezone (settings.shop.timezone). */
export function shopDateString(nowMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs));
}

// --- D1 implementation ----------------------------------------------------

const ORDER_COLUMNS =
  "order_uuid, request_hash, pickup_no, order_date, fulfillment_mode, " +
  "customer_name, contact, requested_at, requested_text, fulfillment_fields, " +
  "currency_unit, minor_unit, total_amount, pay_level, pay_status, " +
  "order_status, note, created_at, updated_at";

function rowToOrder(row: Record<string, unknown>, items: OrderItemRow[]): OrderRow {
  return {
    order_uuid: String(row.order_uuid),
    request_hash: String(row.request_hash),
    pickup_no: String(row.pickup_no),
    order_date: String(row.order_date),
    fulfillment_mode: String(row.fulfillment_mode),
    customer_name: (row.customer_name as string | null) ?? null,
    contact: (row.contact as string | null) ?? null,
    requested_at: (row.requested_at as number | null) ?? null,
    requested_text: (row.requested_text as string | null) ?? null,
    fulfillment_fields: (row.fulfillment_fields as string | null) ?? null,
    currency_unit: String(row.currency_unit),
    minor_unit: Number(row.minor_unit),
    total_amount: Number(row.total_amount),
    pay_level: Number(row.pay_level),
    pay_status: String(row.pay_status),
    order_status: String(row.order_status),
    note: (row.note as string | null) ?? null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    items,
    token_expires_at: null,
  };
}

export class D1ShopDb implements ShopDb {
  private readonly db: D1Like;

  constructor(db: D1Like) {
    this.db = db;
  }

  async getSetting(key: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(key)
      .first<{ value: string | null }>();
    return row?.value ?? null;
  }

  async listSettings(): Promise<Record<string, string>> {
    const { results } = await this.db
      .prepare("SELECT key, value FROM settings")
      .all<{ key: string; value: string | null }>();
    const out: Record<string, string> = {};
    for (const r of results) out[r.key] = r.value ?? "";
    return out;
  }

  async listProducts(): Promise<ProductRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT product_id, name, name_en, price_amount, category, series, badge, tags, " +
          "description, option_groups, image_key, available, sort_order " +
          "FROM products ORDER BY sort_order ASC, product_id ASC",
      )
      .all<ProductRow>();
    return results;
  }

  async getPickupCounter(order_date: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT last_no FROM order_counters WHERE order_date = ?")
      .bind(order_date)
      .first<{ last_no: number }>();
    return row?.last_no ?? 0;
  }

  private async loadItems(order_uuid: string): Promise<OrderItemRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT line_no, product_id, name_snapshot, price_amount_snapshot, " +
          "options_snapshot, qty, note FROM order_items " +
          "WHERE order_uuid = ? ORDER BY line_no ASC",
      )
      .bind(order_uuid)
      .all<OrderItemRow>();
    return results;
  }

  async getOrderByUuid(order_uuid: string): Promise<OrderRow | null> {
    const row = await this.db
      .prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE order_uuid = ?`)
      .bind(order_uuid)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return rowToOrder(row, await this.loadItems(order_uuid));
  }

  async getOrderByTokenHash(token_hash: string): Promise<OrderRow | null> {
    const token = await this.db
      .prepare(
        "SELECT order_uuid, expires_at FROM order_lookup_tokens WHERE token_hash = ?",
      )
      .bind(token_hash)
      .first<{ order_uuid: string; expires_at: number }>();
    if (!token) return null;
    const order = await this.getOrderByUuid(token.order_uuid);
    if (!order) return null;
    order.token_expires_at = token.expires_at;
    return order;
  }

  async countOpenOrders(): Promise<number> {
    const placeholders = OPEN_ORDER_STATUSES.map(() => "?").join(",");
    const row = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM orders WHERE order_status IN (${placeholders})`)
      .bind(...OPEN_ORDER_STATUSES)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async countOrdersSince(sinceMs: number): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM orders WHERE created_at >= ?")
      .bind(sinceMs)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async createOrder(
    input: OrderInput,
    tokenHash: string,
    tokenExpiresAt: number,
  ): Promise<OrderRow> {
    const lastNo = parseInt(input.pickup_no, 10);
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          "INSERT INTO order_counters (order_date, last_no) VALUES (?, ?) " +
            "ON CONFLICT(order_date) DO UPDATE SET last_no = excluded.last_no",
        )
        .bind(input.order_date, lastNo),
      this.db
        .prepare(
          "INSERT INTO orders (order_uuid, request_hash, pickup_no, order_date, " +
            "identity_id, source, fulfillment_mode, customer_name, contact, " +
            "requested_at, requested_text, fulfillment_fields, currency_unit, " +
            "minor_unit, total_amount, pay_level, pay_status, order_status, " +
            "note, created_at, updated_at) " +
            "VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid', 'created', ?, ?, ?)",
        )
        .bind(
          input.order_uuid,
          input.request_hash,
          input.pickup_no,
          input.order_date,
          input.source,
          input.fulfillment_mode,
          input.customer_name ?? null,
          input.contact ?? null,
          input.requested_at ?? null,
          input.requested_text ?? null,
          input.fulfillment_fields ? JSON.stringify(input.fulfillment_fields) : null,
          input.currency_unit,
          input.minor_unit,
          input.total_amount,
          input.pay_level,
          input.note ?? null,
          input.created_at,
          input.created_at,
        ),
    ];
    input.items.forEach((item, i) => {
      statements.push(
        this.db
          .prepare(
            "INSERT INTO order_items (order_uuid, line_no, product_id, name_snapshot, " +
              "price_amount_snapshot, options_snapshot, qty, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            input.order_uuid,
            i + 1,
            item.product_id,
            item.name_snapshot,
            item.unit_amount,
            JSON.stringify(item.options),
            item.qty,
            item.note ?? null,
          ),
      );
    });
    statements.push(
      this.db
        .prepare(
          "INSERT INTO order_events (order_uuid, event, actor, created_at) VALUES (?, 'created', 'customer', ?)",
        )
        .bind(input.order_uuid, input.created_at),
      this.db
        .prepare(
          "INSERT INTO order_lookup_tokens (token_hash, order_uuid, expires_at) VALUES (?, ?, ?)",
        )
        .bind(tokenHash, input.order_uuid, tokenExpiresAt),
      this.db
        .prepare(
          "INSERT INTO order_alert_outbox (order_uuid, channel, status, attempts, created_at) " +
            "VALUES (?, 'wecom', 'pending', 0, ?)",
        )
        .bind(input.order_uuid, input.created_at),
    );
    try {
      await this.db.batch(statements);
    } catch (e) {
      throw asDbConflict(e);
    }
    const created = await this.getOrderByUuid(input.order_uuid);
    if (!created) throw new Error("createOrder: order vanished after insert");
    return created;
  }

  async cancelOrder(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    const order = await this.getOrderByUuid(order_uuid);
    if (!order) return null;
    // Throws OrderTransitionError when the current state cannot be cancelled.
    transitionOrder(order.order_status as OrderStatus, "cancelled");
    const updated = await this.db
      .prepare(
        "UPDATE orders SET order_status = 'cancelled', updated_at = ? " +
          "WHERE order_uuid = ? AND order_status = ?",
      )
      .bind(nowMs, order_uuid, order.order_status)
      .run();
    if ((updated.meta?.changes ?? 0) === 0) {
      throw new DbConflictError(`Order ${order_uuid} changed concurrently`);
    }
    await this.db
      .prepare(
        "INSERT INTO order_events (order_uuid, event, actor, created_at) VALUES (?, 'cancelled', ?, ?)",
      )
      .bind(order_uuid, actor, nowMs)
      .run();
    const cancelled = await this.getOrderByUuid(order_uuid);
    if (!cancelled) throw new Error("cancelOrder: order vanished after update");
    return cancelled;
  }
}

/** Maps a D1/SQLite constraint failure to DbConflictError; rethrows the rest. */
export function asDbConflict(e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  if (/UNIQUE constraint failed|PRIMARY KEY|already exists/i.test(msg)) {
    return new DbConflictError(msg);
  }
  return e instanceof Error ? e : new Error(msg);
}

// --- In-memory fake (tests) ----------------------------------------------

interface StoredToken {
  order_uuid: string;
  expires_at: number;
}

export class MemoryShopDb implements ShopDb {
  private readonly settings = new Map<string, string>();
  private readonly products = new Map<string, ProductRow>();
  private readonly orders = new Map<string, OrderRow>();
  private readonly tokens = new Map<string, StoredToken>();
  private readonly counters = new Map<string, number>();

  constructor(seed?: { settings?: Record<string, string>; products?: ProductRow[] }) {
    for (const [k, v] of Object.entries(seed?.settings ?? {})) this.settings.set(k, v);
    for (const p of seed?.products ?? []) this.products.set(p.product_id, { ...p });
  }

  setSetting(key: string, value: string): void {
    this.settings.set(key, value);
  }

  /** Testing seam: simulates an admin moving an order (M3 owns this for real). */
  setOrderStatus(order_uuid: string, order_status: string): void {
    const order = this.orders.get(order_uuid);
    if (!order) throw new Error(`No such order: ${order_uuid}`);
    order.order_status = order_status;
  }

  addProduct(product: ProductRow): void {
    this.products.set(product.product_id, { ...product });
  }

  async getSetting(key: string): Promise<string | null> {
    return this.settings.get(key) ?? null;
  }

  async listSettings(): Promise<Record<string, string>> {
    return Object.fromEntries(this.settings);
  }

  async listProducts(): Promise<ProductRow[]> {
    return [...this.products.values()].sort(
      (a, b) => a.sort_order - b.sort_order || a.product_id.localeCompare(b.product_id),
    );
  }

  async getPickupCounter(order_date: string): Promise<number> {
    return this.counters.get(order_date) ?? 0;
  }

  async getOrderByUuid(order_uuid: string): Promise<OrderRow | null> {
    const order = this.orders.get(order_uuid);
    return order ? structuredClone(order) : null;
  }

  async getOrderByTokenHash(token_hash: string): Promise<OrderRow | null> {
    const token = this.tokens.get(token_hash);
    if (!token) return null;
    const order = await this.getOrderByUuid(token.order_uuid);
    if (!order) return null;
    order.token_expires_at = token.expires_at;
    return order;
  }

  async countOpenOrders(): Promise<number> {
    return [...this.orders.values()].filter((o) => OPEN_ORDER_STATUSES.includes(o.order_status))
      .length;
  }

  async countOrdersSince(sinceMs: number): Promise<number> {
    return [...this.orders.values()].filter((o) => o.created_at >= sinceMs).length;
  }

  async createOrder(
    input: OrderInput,
    tokenHash: string,
    tokenExpiresAt: number,
  ): Promise<OrderRow> {
    if (this.orders.has(input.order_uuid)) {
      throw new DbConflictError(`UNIQUE constraint failed: orders.order_uuid (${input.order_uuid})`);
    }
    for (const o of this.orders.values()) {
      if (o.order_date === input.order_date && o.pickup_no === input.pickup_no) {
        throw new DbConflictError(
          `UNIQUE constraint failed: orders.order_date, orders.pickup_no (${input.order_date}, ${input.pickup_no})`,
        );
      }
    }
    const row: OrderRow = {
      order_uuid: input.order_uuid,
      request_hash: input.request_hash,
      pickup_no: input.pickup_no,
      order_date: input.order_date,
      fulfillment_mode: input.fulfillment_mode,
      customer_name: input.customer_name ?? null,
      contact: input.contact ?? null,
      requested_at: input.requested_at ?? null,
      requested_text: input.requested_text ?? null,
      fulfillment_fields: input.fulfillment_fields
        ? JSON.stringify(input.fulfillment_fields)
        : null,
      currency_unit: input.currency_unit,
      minor_unit: input.minor_unit,
      total_amount: input.total_amount,
      pay_level: input.pay_level,
      pay_status: "unpaid",
      order_status: "created",
      note: input.note ?? null,
      created_at: input.created_at,
      updated_at: input.created_at,
      items: input.items.map((item, i) => ({
        line_no: i + 1,
        product_id: item.product_id,
        name_snapshot: item.name_snapshot,
        price_amount_snapshot: item.unit_amount,
        options_snapshot: JSON.stringify(item.options),
        qty: item.qty,
        note: item.note ?? null,
      })),
      token_expires_at: null,
    };
    this.orders.set(input.order_uuid, structuredClone(row));
    this.tokens.set(tokenHash, { order_uuid: input.order_uuid, expires_at: tokenExpiresAt });
    this.counters.set(input.order_date, parseInt(input.pickup_no, 10));
    return structuredClone(row);
  }

  async cancelOrder(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    void actor;
    const order = this.orders.get(order_uuid);
    if (!order) return null;
    transitionOrder(order.order_status as OrderStatus, "cancelled");
    order.order_status = "cancelled";
    order.updated_at = nowMs;
    this.orders.set(order_uuid, order);
    return structuredClone(order);
  }
}
