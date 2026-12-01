// Shop configuration (DESIGN.md §2.2).
// Everything shop-specific lives in the D1 settings table (written by the
// install wizard / /admin, never in code). This module loads those keys and
// fills in the framework's neutral defaults when a key is missing, so a
// fresh deployment with an empty settings table still serves a working
// (unbranded) shop. No single shop's identity appears here.

import type { ShopDb } from "./db.ts";
import type { ShopLimits } from "./index.ts";

export interface ShopConfig {
  brandName: string;
  brandNameEn: string;
  shortName: string;
  slogan: string;
  story: string;
  tagline: string;
  address: string;
  openingHours: string;
  contact: string;
  pickupNote: string;
  timezone: string;
  locale: string;
  currencyUnit: string;
  minorUnit: number;
  /** Fulfilment mode ids offered by this shop (data-defined, §2.2). */
  fulfillmentModes: string[];
  limits: ShopLimits;
  /** Owner pause switch (settings `shop.paused` = "1"): when on, new
   *  orders are refused with SHOP_PAUSED until the owner re-opens (§6.3). */
  paused: boolean;
  /**
   * Public base URL for links sent to customers (e.g. the order and
   * answer links in WeChat replies). From settings `shop.public_base_url`;
   * empty means "derive from the request's own origin" (correct when
   * the Worker is reached on its public domain). Never a shop domain
   * hardcoded in code — see DESIGN.md §2.2.
   */
  publicBaseUrl: string;
}

/** Generic fulfilment-mode labels (framework UI copy, not shop identity). */
export const FULFILLMENT_MODE_LABELS: Readonly<Record<string, string>> = {
  pickup: "到店自取",
  deliver_to_desk: "送餐到工位",
  dine_in: "堂食",
};

/** Field labels for the desk-delivery fulfilment fields (generic). */
export const DESK_FIELD_LABEL = "工位 / 房间号";

export const DEFAULT_CONFIG: ShopConfig = {
  brandName: "我的咖啡店",
  brandNameEn: "My Coffee Shop",
  shortName: "",
  slogan: "",
  story: "",
  tagline: "",
  address: "",
  openingHours: "",
  contact: "",
  pickupNote: "到店自取",
  timezone: "Asia/Shanghai",
  locale: "zh-CN",
  currencyUnit: "CNY",
  minorUnit: 100,
  fulfillmentModes: ["pickup"],
  limits: {},
  paused: false,
  publicBaseUrl: "",
};

function parseModes(raw: string | null): string[] | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((m) => typeof m === "string") && parsed.length > 0) {
      return parsed as string[];
    }
  } catch {
    // Fall through to null (invalid JSON in settings = fall back to default).
  }
  return null;
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Loads the shop configuration from the settings table. */
export async function loadShopConfig(db: ShopDb): Promise<ShopConfig> {
  const settings = await db.listSettings();
  const pick = (key: string): string | null => {
    const v = settings[key];
    return v === undefined || v === "" ? null : v;
  };
  const modes = parseModes(pick("fulfillment.modes"));
  const minorUnit = parsePositiveInt(pick("price.minor_unit"));
  return {
    brandName: pick("brand.name") ?? DEFAULT_CONFIG.brandName,
    brandNameEn: pick("brand.name_en") ?? DEFAULT_CONFIG.brandNameEn,
    shortName: pick("brand.short_name") ?? "",
    slogan: pick("brand.slogan") ?? "",
    story: pick("brand.story") ?? "",
    tagline: pick("brand.tagline") ?? "",
    address: pick("shop.address") ?? "",
    openingHours: pick("shop.opening_hours") ?? "",
    contact: pick("shop.contact") ?? "",
    pickupNote: pick("shop.pickup_note") ?? DEFAULT_CONFIG.pickupNote,
    timezone: pick("shop.timezone") ?? DEFAULT_CONFIG.timezone,
    locale: pick("shop.locale") ?? DEFAULT_CONFIG.locale,
    currencyUnit: pick("price.unit") ?? DEFAULT_CONFIG.currencyUnit,
    minorUnit: minorUnit ?? DEFAULT_CONFIG.minorUnit,
    fulfillmentModes: modes ?? DEFAULT_CONFIG.fulfillmentModes,
    limits: {
      max_open_orders: parsePositiveInt(pick("limits.max_open_orders")),
      max_orders_per_min: parsePositiveInt(pick("limits.max_orders_per_min")),
    },
    paused: pick("shop.paused") === "1",
    publicBaseUrl: pick("shop.public_base_url") ?? "",
  };
}

/** Formats an integer minor-unit amount for display (e.g. 1800 -> "¥18.00"). */
export function formatAmount(amount: number, currencyUnit: string, minorUnit: number): string {
  const value = amount / minorUnit;
  const symbol = currencyUnit === "CNY" ? "¥" : `${currencyUnit} `;
  return `${symbol}${value.toFixed(2)}`;
}
