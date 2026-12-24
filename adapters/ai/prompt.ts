// AI system-prompt rendering (M6, DESIGN.md §2.2, §9).
// The prompt template lives in settings (`ai.system_prompt`) with the
// framework-neutral default in adapters/web/config.ts. It is rendered
// with two placeholders and nothing else — the shop's name and menu are
// data, never code, so no shop identity appears in this module.
// The menu text is built from the live products table: the model only
// ever sees prices that D1 actually has, so it cannot invent a price.

import type { ProductRow, ShopDb } from "../web/db.ts";
import { formatAmount, type ShopConfig } from "../web/config.ts";

/** Renders a system-prompt template: {{brand_name}} and {{menu}} are
 *  replaced; any other {{...}} placeholder is left untouched (so a
 *  misconfigured template fails visibly rather than silently). */
export function renderSystemPrompt(template: string, brandName: string, menuText: string): string {
  return template
    .replaceAll("{{brand_name}}", brandName)
    .replaceAll("{{menu}}", menuText);
}

/** Hard cap on menu text rendered into the system prompt
 *  (2026-12-24 audit): product names/descriptions are manager-written,
 *  and the menu rides along on every generation — an inflated menu
 *  multiplies per-answer input cost. Normal menus are far below. */
export const MAX_MENU_TEXT_CHARS = 8000;

/** One line per available product: name, price, and description when
 *  the product has one. Unavailable products are omitted — the model
 *  must not offer something the shop cannot sell. The joined text is
 *  truncated at MAX_MENU_TEXT_CHARS with an ellipsis marker. */
export function buildMenuText(
  products: ProductRow[],
  currencyUnit: string,
  minorUnit: number,
): string {
  const lines: string[] = [];
  for (const p of products) {
    if (p.available !== 1) continue;
    const price = formatAmount(p.price_amount, currencyUnit, minorUnit);
    const desc = p.description ? ` — ${p.description}` : "";
    lines.push(`- ${p.name}：${price}${desc}`);
  }
  if (lines.length === 0) return "(菜单暂未公布)";
  const text = lines.join("\n");
  return text.length > MAX_MENU_TEXT_CHARS
    ? `${text.slice(0, MAX_MENU_TEXT_CHARS)}…（菜单过长，已截断）`
    : text;
}

/** Renders the system prompt for one question from the live config +
 *  live menu. The shop's name comes from config, the menu from D1 —
 *  the prompt never names a shop in code. */
export async function buildSystemPrompt(db: ShopDb, config: ShopConfig): Promise<string> {
  // M8 FIX B: the AI menu text uses the storefront query, so delisted
  // products are never recommended.
  const products = await db.listListedProducts();
  const menuText = buildMenuText(products, config.currencyUnit, config.minorUnit);
  return renderSystemPrompt(config.ai.systemPrompt, config.brandName, menuText);
}
