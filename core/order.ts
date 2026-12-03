// Order state machine + server-side pricing (DESIGN.md §6.2).
// Pure TypeScript: no platform APIs, no I/O, unit-testable.
// States: created -> preparing -> ready -> completed / cancelled,
// plus delivered (desk-delivery fulfilment) after ready, then completed.
// The pickup number is display-only; it is never a credential (§6.1).

export type OrderStatus =
  | "created"
  | "preparing"
  | "ready"
  | "completed"
  | "cancelled"
  | "delivered";

/** Allowed transitions. Terminal states (completed, cancelled) have none. */
export const ORDER_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  created: ["preparing", "cancelled"],
  preparing: ["ready", "cancelled"],
  ready: ["completed", "delivered", "cancelled"],
  delivered: ["completed"],
  completed: [],
  cancelled: [],
};

export class OrderTransitionError extends Error {
  readonly from: OrderStatus;
  readonly to: OrderStatus;
  constructor(from: OrderStatus, to: OrderStatus) {
    super(`Illegal order transition: ${from} -> ${to}`);
    this.name = "OrderTransitionError";
    this.from = from;
    this.to = to;
  }
}

/** Returns the next status, or throws OrderTransitionError. */
export function transitionOrder(from: OrderStatus, to: OrderStatus): OrderStatus {
  if (from === to) return from;
  const allowed = ORDER_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) throw new OrderTransitionError(from, to);
  return to;
}

export function isTerminal(status: OrderStatus): boolean {
  return ORDER_TRANSITIONS[status].length === 0;
}

// --- Server-side pricing -------------------------------------------------

export interface PricedOption {
  /** Option value id, e.g. the selected value inside an option group. */
  option_id: string;
  /** Price delta in the minor unit (0 if the option is free). */
  price_delta: number;
}

export interface CartLine {
  product_id: string;
  qty: number;
  /** Selected options; the server re-prices them from the menu, never trusting the client. */
  options?: PricedOption[] | undefined;
  /** Client-claimed line total, if any — used only to detect a stale cart. */
  client_total?: number | undefined;
}

export interface MenuProductForPricing {
  product_id: string;
  /** Current price in the minor unit, from the products table. */
  price_amount: number;
  /** 1 = sellable, 0 = sold out / unavailable. */
  available: number;
  /** option_id -> price delta, from the product's option_groups JSON. */
  option_deltas: Readonly<Record<string, number>>;
}

export type PricingErrorCode =
  | "PRODUCT_NOT_FOUND"
  | "PRODUCT_UNAVAILABLE"
  | "OPTION_INVALID"
  | "QUANTITY_INVALID"
  | "STALE_CART"
  | "EMPTY_CART";

export class PricingError extends Error {
  readonly code: PricingErrorCode;
  readonly product_id?: string | undefined;
  constructor(code: PricingErrorCode, message: string, product_id?: string) {
    super(message);
    this.name = "PricingError";
    this.code = code;
    this.product_id = product_id;
  }
}

export interface PricingOptions {
  /** Max units of one line (per-item cap, DESIGN.md §7). Default 10. */
  maxQtyPerLine?: number | undefined;
  /** Max lines per order. Default 50. */
  maxLines?: number | undefined;
}

export interface PricedLine {
  product_id: string;
  qty: number;
  unit_amount: number;
  line_total: number;
}

export interface PricingResult {
  total_amount: number;
  lines: PricedLine[];
}

/**
 * Computes the order total from the server's own menu data.
 * The client price is never trusted: every line is re-priced from
 * `price_amount` + option deltas. Throws PricingError with an explicit
 * code for sold-out, unknown, or stale carts.
 */
export function priceOrder(
  lines: readonly CartLine[],
  menu: Readonly<Record<string, MenuProductForPricing>>,
  opts: PricingOptions = {},
): PricingResult {
  const maxQtyPerLine = opts.maxQtyPerLine ?? 10;
  const maxLines = opts.maxLines ?? 50;
  if (lines.length === 0) {
    throw new PricingError("EMPTY_CART", "Cart is empty");
  }
  if (lines.length > maxLines) {
    throw new PricingError("QUANTITY_INVALID", `Too many lines: ${lines.length} > ${maxLines}`);
  }
  let total = 0;
  const priced: PricedLine[] = [];
  for (const line of lines) {
    const product = menu[line.product_id];
    if (!product) {
      throw new PricingError(
        "PRODUCT_NOT_FOUND",
        `Unknown product: ${line.product_id}`,
        line.product_id,
      );
    }
    if (product.available !== 1) {
      throw new PricingError(
        "PRODUCT_UNAVAILABLE",
        `Product is sold out: ${line.product_id}`,
        line.product_id,
      );
    }
    if (!Number.isInteger(line.qty) || line.qty <= 0 || line.qty > maxQtyPerLine) {
      throw new PricingError(
        "QUANTITY_INVALID",
        `Invalid quantity for ${line.product_id}: ${line.qty} (allowed 1..${maxQtyPerLine})`,
        line.product_id,
      );
    }
    let unit = product.price_amount;
    for (const opt of line.options ?? []) {
      const delta = product.option_deltas[opt.option_id];
      if (delta === undefined) {
        throw new PricingError(
          "OPTION_INVALID",
          `Unknown option ${opt.option_id} for product ${line.product_id}`,
          line.product_id,
        );
      }
      if (opt.price_delta !== delta) {
        // Client and server disagree on the option price: the cart is stale.
        throw new PricingError(
          "STALE_CART",
          `Stale option price for ${line.product_id}/${opt.option_id}: client ${opt.price_delta}, server ${delta}`,
          line.product_id,
        );
      }
      unit += delta;
    }
    const lineTotal = unit * line.qty;
    if (line.client_total !== undefined && line.client_total !== lineTotal) {
      throw new PricingError(
        "STALE_CART",
        `Stale cart total for ${line.product_id}: client ${line.client_total}, server ${lineTotal}`,
        line.product_id,
      );
    }
    total += lineTotal;
    priced.push({ product_id: line.product_id, qty: line.qty, unit_amount: unit, line_total: lineTotal });
  }
  return { total_amount: total, lines: priced };
}
