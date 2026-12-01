// Menu validation (DESIGN.md §2.2, §6.2).
// Option groups are data, not hard-coded temperature / sweetness / ice
// fields: a group is { id, name, options: [{ id, label, price_delta }] }.
// Pure TypeScript: no platform APIs, no I/O.

export interface MenuOption {
  id: string;
  label: string;
  /** Price delta in the minor unit; 0 for a free option. */
  price_delta: number;
}

export interface MenuOptionGroup {
  id: string;
  name: string;
  /** True when the customer must pick exactly one option in this group. */
  required: boolean;
  options: MenuOption[];
}

export interface MenuProduct {
  product_id: string;
  name: string;
  /** Price in the minor unit (integer). */
  price_amount: number;
  category?: string;
  series?: string;
  option_groups?: MenuOptionGroup[];
  image_key?: string | null;
  available?: number;
  sort_order?: number;
}

export type MenuErrorCode =
  | "DUPLICATE_PRODUCT_ID"
  | "INVALID_PRICE"
  | "INVALID_PRODUCT"
  | "DUPLICATE_OPTION_GROUP"
  | "DUPLICATE_OPTION"
  | "INVALID_OPTION_DELTA"
  | "EMPTY_OPTION_GROUP";

export class MenuError extends Error {
  readonly code: MenuErrorCode;
  constructor(code: MenuErrorCode, message: string) {
    super(message);
    this.name = "MenuError";
    this.code = code;
  }
}

/** Validates one product, including its option groups. Throws MenuError. */
export function validateProduct(product: MenuProduct): void {
  if (!product.product_id || typeof product.product_id !== "string") {
    throw new MenuError("INVALID_PRODUCT", "product_id must be a non-empty string");
  }
  if (!product.name || typeof product.name !== "string") {
    throw new MenuError("INVALID_PRODUCT", `Product ${product.product_id} has no name`);
  }
  if (!Number.isInteger(product.price_amount) || product.price_amount < 0) {
    throw new MenuError(
      "INVALID_PRICE",
      `Product ${product.product_id} has an invalid price_amount: ${product.price_amount}`,
    );
  }
  if (product.available !== undefined && product.available !== 0 && product.available !== 1) {
    throw new MenuError(
      "INVALID_PRODUCT",
      `Product ${product.product_id} has an invalid available flag: ${product.available}`,
    );
  }
  const groupIds = new Set<string>();
  for (const group of product.option_groups ?? []) {
    if (groupIds.has(group.id)) {
      throw new MenuError(
        "DUPLICATE_OPTION_GROUP",
        `Product ${product.product_id} repeats option group ${group.id}`,
      );
    }
    groupIds.add(group.id);
    if (group.options.length === 0) {
      throw new MenuError(
        "EMPTY_OPTION_GROUP",
        `Option group ${group.id} of ${product.product_id} has no options`,
      );
    }
    const optionIds = new Set<string>();
    for (const option of group.options) {
      if (optionIds.has(option.id)) {
        throw new MenuError(
          "DUPLICATE_OPTION",
          `Option group ${group.id} repeats option ${option.id}`,
        );
      }
      optionIds.add(option.id);
      if (!Number.isInteger(option.price_delta) || option.price_delta < 0) {
        throw new MenuError(
          "INVALID_OPTION_DELTA",
          `Option ${option.id} has an invalid price_delta: ${option.price_delta}`,
        );
      }
    }
  }
}

/** Validates a whole menu (no duplicate product ids). Throws MenuError. */
export function validateMenu(products: readonly MenuProduct[]): void {
  const ids = new Set<string>();
  for (const product of products) {
    if (ids.has(product.product_id)) {
      throw new MenuError("DUPLICATE_PRODUCT_ID", `Duplicate product_id: ${product.product_id}`);
    }
    ids.add(product.product_id);
    validateProduct(product);
  }
}

/** Builds the option-delta lookup the pricing code needs, from a product. */
export function optionDeltas(product: MenuProduct): Record<string, number> {
  const deltas: Record<string, number> = {};
  for (const group of product.option_groups ?? []) {
    for (const option of group.options) {
      deltas[option.id] = option.price_delta;
    }
  }
  return deltas;
}

/** Display state for the storefront: sold-out items are greyed out, never hidden. */
export type ProductDisplayState = "available" | "sold_out";

export function displayState(product: Pick<MenuProduct, "available">): ProductDisplayState {
  return product.available === 0 ? "sold_out" : "available";
}
