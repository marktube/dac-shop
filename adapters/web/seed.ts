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
    /** Product-line description (0007), shown under the section
     *  heading. Optional — absent means no description paragraph. */
    description?: string;
    description_en?: string;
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
      badge_en?: string;
      tags?: string[];
      tags_en?: string[];
      description?: string;
      description_en?: string;
      option_groups?: MenuOptionGroup[];
    }[];
  }[];
}

export interface SeedTeamMember {
  name: string;
  /** Roles in display order (M2.5: arrays; a member may hold several). */
  roles: string[];
  roles_en?: string[];
  /** Optional personal link for the member's name (M2.6: Muse only). */
  link?: string;
  /** Optional referral code shown under the member's roles (M2.6). */
  referral_code?: string;
}

export interface SeedBrandFile {
  brand?: Record<string, string | null>;
  shop?: Record<string, string | null>;
  price?: { unit?: string; minor_unit?: number };
  fulfillment?: { modes?: string[] };
  limits?: Record<string, number | null>;
  /** Shop team (public page, M2.2): ordered list, names as given. */
  team?: SeedTeamMember[];
}

/** One product line from a seed menu file (0007): the series entry
 *  itself, reshaped to the product_lines row. */
export interface SeedProductLine {
  line_id: string;
  name: string;
  name_en: string | null;
  description: string | null;
  description_en: string | null;
  /** Seed files carry no line image; /admin uploads one later. */
  image_key: string | null;
  sort_order: number;
}

/** The product lines a seed menu file defines, in display order. */
/** Sort fields are interpolated into seed SQL unquoted, so they must
 *  be integers before they get anywhere near a statement
 *  (2026-12-24 audit): a crafted menu.json sort string could
 *  otherwise inject SQL into the shop database during seeding. */
function validateSort(value: unknown, label: string): number {
  if (!Number.isInteger(value)) {
    throw new Error(`seed ${label} sort must be an integer, got ${JSON.stringify(value)}`);
  }
  return value as number;
}

export function productLinesFromSeedMenu(menu: SeedMenuFile): SeedProductLine[] {
  return menu.series.map((series) => ({
    line_id: series.id,
    name: series.name,
    name_en: series.name_en ?? null,
    description: series.description ?? null,
    description_en: series.description_en ?? null,
    image_key: null,
    sort_order: validateSort(series.sort, `series ${series.id}`),
  }));
}

export interface SeedProduct {
  product_id: string;
  name: string;
  name_en: string | null;
  price_amount: number;
  category: string;
  series: string;
  /** Owning product line (= the series id, 0007). */
  line_id: string;
  badge: string | null;
  badge_en: string | null;
  tags: string[];
  tags_en: string[];
  description: string | null;
  description_en: string | null;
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
        line_id: series.id,
        badge: p.badge ?? null,
        badge_en: p.badge_en ?? null,
        tags: p.tags ?? [],
        tags_en: p.tags_en ?? [],
        description: p.description ?? null,
        description_en: p.description_en ?? null,
        option_groups: p.option_groups ?? [],
        image_key: p.image_key ?? null,
        available: p.available,
        sort_order:
          validateSort(series.sort, `series ${series.id}`) * 100 +
          validateSort(p.sort, `product ${p.id}`),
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
    badge_en: p.badge_en ?? undefined,
    tags: p.tags,
    tags_en: p.tags_en,
    description: p.description ?? undefined,
    description_en: p.description_en ?? undefined,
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
  set("brand.slogan_en", brand.brand?.slogan_en);
  set("brand.story", brand.brand?.story);
  set("brand.story_en", brand.brand?.story_en);
  set("brand.tagline", brand.brand?.tagline);
  set("brand.tagline_en", brand.brand?.tagline_en);
  set("brand.headline", brand.brand?.headline);
  set("brand.headline_en", brand.brand?.headline_en);
  set("brand.intro", brand.brand?.intro);
  set("brand.intro_en", brand.brand?.intro_en);
  set("brand.hero_image_key", brand.brand?.hero_image_key);
  set("brand.hero_image_key_desktop", brand.brand?.hero_image_key_desktop);
  set("brand.wechat_qr_image_key", brand.brand?.wechat_qr_image_key);
  set("brand.pay_qr_wechat_image_key", brand.brand?.pay_qr_wechat_image_key);
  set("brand.pay_qr_alipay_image_key", brand.brand?.pay_qr_alipay_image_key);
  set("brand.magic_title", brand.brand?.magic_title);
  set("brand.magic_text", brand.brand?.magic_text);
  set("brand.magic_title_en", brand.brand?.magic_title_en);
  set("brand.magic_text_en", brand.brand?.magic_text_en);
  set("brand.magic_image_key", brand.brand?.magic_image_key);
  set("brand.magic2_title", brand.brand?.magic2_title);
  set("brand.magic2_text", brand.brand?.magic2_text);
  set("brand.magic2_title_en", brand.brand?.magic2_title_en);
  set("brand.magic2_text_en", brand.brand?.magic2_text_en);
  set("brand.magic2_image_key", brand.brand?.magic2_image_key);
  if (Array.isArray(brand.team) && brand.team.length > 0) {
    out["brand.team"] = JSON.stringify(brand.team);
  }
  set("shop.address", brand.shop?.address);
  set("shop.address_en", brand.shop?.address_en);
  set("shop.opening_hours", brand.shop?.opening_hours);
  // New installs enforce opening hours on order intake by default
  // (2026-12-24 audit); existing shops without the key are unaffected.
  set("shop.enforce_opening_hours", brand.shop?.enforce_opening_hours);
  set("shop.contact", brand.shop?.contact);
  set("shop.contact_en", brand.shop?.contact_en);
  set("shop.pickup_note", brand.shop?.pickup_note);
  set("shop.pickup_note_en", brand.shop?.pickup_note_en);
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

/**
 * Series English names from a seed menu file (M2.2): series id ->
 * English name, for the bilingual series headings. The products table
 * stores only the Chinese series name, so this map is seeded as the
 * `menu.series_en` settings key (see scripts/make-seed-sql.mjs).
 */
export function seriesNamesEnFromSeedMenu(menu: SeedMenuFile): Record<string, string> {
  const out: Record<string, string> = {};
  for (const series of menu.series) {
    if (series.name_en) out[series.id] = series.name_en;
  }
  return out;
}

const sqlStr = (value: string | number): string => `'${String(value).replace(/'/g, "''")}'`;
const sqlNull = (value: string | number | null | undefined): string =>
  value === null || value === undefined ? "NULL" : sqlStr(value);

/**
 * Emits the full seed SQL for one example shop (settings upserts +
 * product upserts), in the same shape `scripts/make-seed-sql.mjs`
 * used to write `scripts/seed.sql` — the generator script and the M8
 * install wizard both call this, so a new shop seeded by the wizard
 * gets byte-identical rows to a shop seeded from `scripts/seed.sql`.
 * `sourceLabel` names the example in the header comment only.
 * Statements are upserts, so re-running only refreshes the same rows.
 */
export function seedSql(
  brand: SeedBrandFile,
  menu: SeedMenuFile,
  nowMs: number,
  sourceLabel: string,
): string {
  const settings = settingsFromSeedBrand(brand);
  const seriesEn = seriesNamesEnFromSeedMenu(menu);
  if (Object.keys(seriesEn).length > 0) {
    settings["menu.series_en"] = JSON.stringify(seriesEn);
  }
  const products = productsFromSeedMenu(menu);
  const productLines = productLinesFromSeedMenu(menu);
  const lines = [
    "-- dac-shop seed data — GENERATED, do not hand-edit.",
    `-- Source: ${sourceLabel}.`,
    "-- Apply with: wrangler d1 execute dac-shop --remote --file scripts/seed.sql",
    "",
  ];
  for (const [key, value] of Object.entries(settings)) {
    lines.push(
      `INSERT INTO settings (key, value, version) VALUES (${sqlStr(key)}, ${sqlStr(value)}, 1) ` +
        `ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    );
  }
  lines.push("");
  // Product lines first (0007): products.line_id references them.
  // The upsert deliberately does not touch image_key, so re-applying
  // the seed never wipes a line image uploaded in /admin.
  for (const l of productLines) {
    lines.push(
      `INSERT INTO product_lines (line_id, name, name_en, description, description_en, image_key, sort_order, created_at, updated_at) VALUES (` +
        [
          sqlStr(l.line_id),
          sqlStr(l.name),
          sqlNull(l.name_en),
          sqlNull(l.description),
          sqlNull(l.description_en),
          "NULL",
          l.sort_order,
          nowMs,
          nowMs,
        ].join(", ") +
        `) ON CONFLICT(line_id) DO UPDATE SET name = excluded.name, name_en = excluded.name_en, ` +
        `description = excluded.description, description_en = excluded.description_en, ` +
        `sort_order = excluded.sort_order, updated_at = excluded.updated_at;`,
    );
  }
  lines.push("");
  for (const p of products) {
    lines.push(
      `INSERT INTO products (product_id, name, name_en, price_amount, category, series, line_id, badge, tags, description, description_en, tags_en, badge_en, option_groups, image_key, available, sort_order, updated_at) VALUES (` +
        [
          sqlStr(p.product_id),
          sqlStr(p.name),
          sqlNull(p.name_en),
          p.price_amount,
          sqlStr(p.category),
          sqlStr(p.series),
          sqlStr(p.line_id),
          sqlNull(p.badge),
          sqlStr(JSON.stringify(p.tags)),
          sqlNull(p.description),
          sqlNull(p.description_en),
          sqlStr(JSON.stringify(p.tags_en)),
          sqlNull(p.badge_en),
          sqlStr(JSON.stringify(p.option_groups)),
          sqlNull(p.image_key),
          p.available,
          p.sort_order,
          nowMs,
        ].join(", ") +
        `) ON CONFLICT(product_id) DO UPDATE SET name = excluded.name, name_en = excluded.name_en, ` +
        `price_amount = excluded.price_amount, category = excluded.category, series = excluded.series, line_id = excluded.line_id, ` +
        `badge = excluded.badge, tags = excluded.tags, description = excluded.description, ` +
        `description_en = excluded.description_en, tags_en = excluded.tags_en, badge_en = excluded.badge_en, ` +
        `option_groups = excluded.option_groups, image_key = excluded.image_key, ` +
        `available = excluded.available, sort_order = excluded.sort_order, updated_at = excluded.updated_at;`,
    );
  }
  return lines.join("\n");
}
