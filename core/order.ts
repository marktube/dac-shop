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
  // Same-state moves are rejected, not silently accepted (2026-12-24
  // audit): a no-op transition used to append an audit event and churn
  // updated_at on every repeat, including on terminal orders.
  if (from === to) throw new OrderTransitionError(from, to);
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
  /** Owning option group id, when the caller resolved it. Pricing
   *  scopes the option to this group (2026-12-24 audit). */
  group_id?: string | undefined;
  /** Price delta in the minor unit (0 if the option is free). */
  price_delta: number;
}

/** One option group as pricing sees it (2026-12-24 audit): selection
 *  rules are enforced per group, not on a flattened option map. */
export interface PricingOptionGroup {
  id: string;
  required: boolean;
  options: readonly { id: string; price_delta: number }[];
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
  /** Option groups from the product's option_groups JSON, with their
   *  required flags — pricing enforces exactly-one per required
   *  group and at-most-one per optional group (2026-12-24 audit). */
  option_groups: readonly PricingOptionGroup[];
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
  /** Max total units across all lines of one order (2026-12-24 audit).
   *  Default 40 — one order counts as one open-order slot for peak
   *  limiting, so its unit count needs its own aggregate cap. */
  maxTotalQty?: number | undefined;
}

export interface PricedLine {
  product_id: string;
  qty: number;
  unit_amount: number;
  line_total: number;
  /** The exact selections that were priced (2026-12-24 audit): the
   *  stored snapshot is built from this list, so what the kitchen
   *  sees can never diverge from what was charged. */
  options: { option_id: string; group_id: string; price_delta: number }[];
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
  const maxTotalQty = opts.maxTotalQty ?? 40;
  if (lines.length === 0) {
    throw new PricingError("EMPTY_CART", "Cart is empty");
  }
  if (lines.length > maxLines) {
    throw new PricingError("QUANTITY_INVALID", `Too many lines: ${lines.length} > ${maxLines}`);
  }
  // Aggregate quantity caps (2026-12-24 audit): duplicate lines of one
  // product sum toward the per-item cap, and the whole order has a
  // total-units cap — repeating a line can no longer multiply either.
  const qtyByProduct = new Map<string, number>();
  let totalQty = 0;
  for (const line of lines) {
    if (Number.isInteger(line.qty) && line.qty > 0) {
      qtyByProduct.set(line.product_id, (qtyByProduct.get(line.product_id) ?? 0) + line.qty);
      totalQty += line.qty;
    }
  }
  if (totalQty > maxTotalQty) {
    throw new PricingError(
      "QUANTITY_INVALID",
      `Too many units in one order: ${totalQty} > ${maxTotalQty}`,
    );
  }
  for (const [productId, qty] of qtyByProduct) {
    if (qty > maxQtyPerLine) {
      throw new PricingError(
        "QUANTITY_INVALID",
        `Invalid quantity for ${productId}: ${qty} across duplicate lines (allowed 1..${maxQtyPerLine})`,
        productId,
      );
    }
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
    // Option-group selection rules (2026-12-24 audit): each option is
    // scoped to its group, duplicates are rejected, a group takes at
    // most one selection, and every required group must have exactly
    // one — a crafted cart can no longer omit a required paid option
    // or stack mutually exclusive ones.
    const seenOptions = new Set<string>();
    const selectedGroups = new Set<string>();
    const pricedOptions: PricedLine["options"] = [];
    for (const opt of line.options ?? []) {
      if (seenOptions.has(opt.option_id)) {
        throw new PricingError(
          "OPTION_INVALID",
          `Duplicate option ${opt.option_id} for product ${line.product_id}`,
          line.product_id,
        );
      }
      seenOptions.add(opt.option_id);
      const matches = product.option_groups.filter(
        (g) =>
          (opt.group_id === undefined || g.id === opt.group_id) &&
          g.options.some((o) => o.id === opt.option_id),
      );
      if (matches.length !== 1) {
        throw new PricingError(
          "OPTION_INVALID",
          `Unknown option ${opt.option_id} for product ${line.product_id}`,
          line.product_id,
        );
      }
      const group = matches[0] as PricingOptionGroup;
      if (selectedGroups.has(group.id)) {
        throw new PricingError(
          "OPTION_INVALID",
          `Multiple options from group ${group.id} for product ${line.product_id}`,
          line.product_id,
        );
      }
      selectedGroups.add(group.id);
      const delta = group.options.find((o) => o.id === opt.option_id)?.price_delta as number;
      if (opt.price_delta !== delta) {
        // Client and server disagree on the option price: the cart is stale.
        throw new PricingError(
          "STALE_CART",
          `Stale option price for ${line.product_id}/${opt.option_id}: client ${opt.price_delta}, server ${delta}`,
          line.product_id,
        );
      }
      unit += delta;
      pricedOptions.push({ option_id: opt.option_id, group_id: group.id, price_delta: delta });
    }
    for (const group of product.option_groups) {
      if (group.required && !selectedGroups.has(group.id)) {
        throw new PricingError(
          "OPTION_INVALID",
          `Missing required option group ${group.id} for product ${line.product_id}`,
          line.product_id,
        );
      }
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
    priced.push({
      product_id: line.product_id,
      qty: line.qty,
      unit_amount: unit,
      line_total: lineTotal,
      options: pricedOptions,
    });
  }
  return { total_amount: total, lines: priced };
}
