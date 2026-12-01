// Seed-data mapping (DESIGN.md §11.3 steps 1–3).
// Turns the reference deployment's example files (seed/menu.json and
// brand.json under examples/) into the rows the shop tables need.
// (scripts/make-seed-sql.mjs) and by tests. The seed files themselves stay
// the single source of truth; this module only reshapes them.

import { validateMenu, type MenuOptionGroup, type MenuProduct } from "../../core/menu.ts";

export interface SeedMenuFile {
  series: {
    id: string;
    name: string;
    name_en?: string;
    sort: number;
    products: {
      id: string;
      name: string;
      name_en?: string;
      price_amount: number;
      available: number;
      image_key: string | null;
      sort: number;
      badge?: string;
      tags?: string[];
      description?: string;
      option_groups?: MenuOptionGroup[];
    }[];
  }[];
}

export interface SeedBrandFile {
  brand?: Record<string, string | null>;
  shop?: Record<string, string | null>;
  price?: { unit?: string; minor_unit?: number };
  fulfillment?: { modes?: string[] };
  limits?: Record<string, number | null>;
}

export interface SeedProduct {
  product_id: string;
  name: string;
  name_en: string | null;
  price_amount: number;
  category: string;
  series: string;
  badge: string | null;
  tags: string[];
  description: string | null;
  option_groups: MenuOptionGroup[];
  image_key: string | null;
  available: number;
  sort_order: number;
}

/** Flattens a seed menu file into validated products, in display order. */
export function productsFromSeedMenu(menu: SeedMenuFile): SeedProduct[] {
  const out: SeedProduct[] = [];
  for (const series of menu.series) {
    for (const p of series.products) {
      out.push({
        product_id: p.id,
        name: p.name,
        name_en: p.name_en ?? null,
        price_amount: p.price_amount,
        category: series.id,
        series: series.name,
        badge: p.badge ?? null,
        tags: p.tags ?? [],
        description: p.description ?? null,
        option_groups: p.option_groups ?? [],
        image_key: p.image_key ?? null,
        available: p.available,
        sort_order: series.sort * 100 + p.sort,
      });
    }
  }
  const asMenuProducts: MenuProduct[] = out.map((p) => ({
    product_id: p.product_id,
    name: p.name,
    name_en: p.name_en ?? undefined,
    price_amount: p.price_amount,
    category: p.category,
    series: p.series,
    badge: p.badge ?? undefined,
    tags: p.tags,
    description: p.description ?? undefined,
    option_groups: p.option_groups,
    image_key: p.image_key,
    available: p.available,
    sort_order: p.sort_order,
  }));
  validateMenu(asMenuProducts);
  return out;
}

/** Maps a seed brand file to settings-table key/value pairs (nulls skipped). */
export function settingsFromSeedBrand(brand: SeedBrandFile): Record<string, string> {
  const out: Record<string, string> = {};
  const set = (key: string, value: string | number | null | undefined): void => {
    if (value === null || value === undefined || value === "") return;
    out[key] = String(value);
  };
  set("brand.name", brand.brand?.name);
  set("brand.name_en", brand.brand?.name_en);
  set("brand.short_name", brand.brand?.short_name);
  set("brand.slogan", brand.brand?.slogan);
  set("brand.story", brand.brand?.story);
  set("brand.tagline", brand.brand?.tagline);
  set("shop.address", brand.shop?.address);
  set("shop.opening_hours", brand.shop?.opening_hours);
  set("shop.contact", brand.shop?.contact);
  set("shop.pickup_note", brand.shop?.pickup_note);
  set("shop.timezone", brand.shop?.timezone);
  set("shop.locale", brand.shop?.locale);
  set("price.unit", brand.price?.unit);
  set("price.minor_unit", brand.price?.minor_unit);
  if (brand.fulfillment?.modes && brand.fulfillment.modes.length > 0) {
    out["fulfillment.modes"] = JSON.stringify(brand.fulfillment.modes);
  }
  set("limits.max_open_orders", brand.limits?.max_open_orders);
  set("limits.max_orders_per_min", brand.limits?.max_orders_per_min);
  return out;
}
