// Server-rendered HTML for the web ordering site (DESIGN.md §5).
// No framework, no external assets: one inline stylesheet + one inline
// script per page, mobile-first (customers order from phones, often
// inside WeChat). All shop-derived strings are escaped; the lookup page
// never shows a customer name or contact details (§6.1 — items/status
// only; the pickup number is display-only, never a credential).

import type { AnnouncementRow, OrderRow, ProductLineRow, ProductRow } from "./db.ts";
import type { ShopConfig } from "./config.ts";
import { formatAmount, FULFILLMENT_MODE_LABELS, FULFILLMENT_MODE_LABELS_EN } from "./config.ts";
import { toggleHref, ui, type Lang } from "./i18n.ts";
import { TURNSTILE_SITE_KEY } from "./turnstile.ts";

export type { Lang };

export function esc(value: string | null | undefined): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface DisplayOption {
  id: string;
  label: string;
  label_en?: string;
  price_delta: number;
}

export interface DisplayOptionGroup {
  id: string;
  name: string;
  name_en?: string;
  required: boolean;
  default_option_id?: string;
  options: DisplayOption[];
}

export interface DisplayProduct {
  product_id: string;
  name: string;
  name_en: string | null;
  price_amount: number;
  category: string | null;
  series: string | null;
  /** Owning product line (0007); null = ungrouped. */
  line_id: string | null;
  badge: string | null;
  badge_en: string | null;
  tags: string[];
  tags_en: string[];
  description: string | null;
  description_en: string | null;
  /** Storage key under /assets/* (null = no image; renders without one). */
  image_key: string | null;
  available: number;
  sort_order: number;
  option_groups: DisplayOptionGroup[];
}

function safeJsonArray<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Turns D1 product rows into render-ready products (bad JSON degrades to empty). */
export function displayProducts(rows: readonly ProductRow[]): DisplayProduct[] {
  return rows.map((r) => ({
    product_id: r.product_id,
    name: r.name,
    name_en: r.name_en,
    price_amount: r.price_amount,
    category: r.category,
    series: r.series,
    line_id: r.line_id ?? null,
    badge: r.badge,
    badge_en: r.badge_en,
    tags: safeJsonArray<string[]>(r.tags, []),
    tags_en: safeJsonArray<string[]>(r.tags_en, []),
    description: r.description,
    description_en: r.description_en,
    image_key: r.image_key ?? null,
    available: r.available,
    sort_order: r.sort_order,
    option_groups: safeJsonArray<DisplayOptionGroup[]>(r.option_groups, []),
  }));
}

/** A product line as rendered (0007) — the DB row is already
 *  render-ready (plain strings, no JSON columns). */
export type DisplayProductLine = ProductLineRow;

/** One menu section: a product line and its products, or (line null)
 *  the final section of ungrouped products. */
export interface MenuSection {
  line: DisplayProductLine | null;
  products: DisplayProduct[];
}

/**
 * Groups products into product-line sections (0007): lines in
 * sort_order (tie-break line_id), products within a section in
 * sort_order (tie-break product_id). A line with no products in the
 * given list produces no section — callers pass listed products only,
 * so an empty (or fully delisted) line is invisible to customers.
 * Ungrouped products (line_id null, or pointing at a line that no
 * longer exists) form one final section with line = null.
 */
export function groupByLine(
  products: readonly DisplayProduct[],
  lines: readonly DisplayProductLine[],
): MenuSection[] {
  const bySort = (a: DisplayProduct, b: DisplayProduct): number =>
    a.sort_order - b.sort_order || a.product_id.localeCompare(b.product_id);
  const known = new Map(lines.map((l) => [l.line_id, l]));
  const sections: MenuSection[] = [];
  const sortedLines = [...lines].sort(
    (a, b) => a.sort_order - b.sort_order || a.line_id.localeCompare(b.line_id),
  );
  for (const line of sortedLines) {
    const inLine = products.filter((p) => p.line_id === line.line_id).sort(bySort);
    if (inLine.length > 0) sections.push({ line, products: inLine });
  }
  const ungrouped = products
    .filter((p) => p.line_id === null || !known.has(p.line_id))
    .sort(bySort);
  if (ungrouped.length > 0) sections.push({ line: null, products: ungrouped });
  return sections;
}

/** Section header for one menu section: line name, description and
 *  banner image when set. English name falls back line.name_en ->
 *  the legacy menu.series_en setting -> the Chinese name, so a
 *  deployment that has not re-applied its seed keeps its English
 *  headings. The ungrouped section gets a plain header only when
 *  line sections also exist (otherwise the page title already says
 *  it is the menu). */
function sectionHeaderHtml(
  config: ShopConfig,
  section: MenuSection,
  lang: Lang,
  hasLineSections: boolean,
): string {
  const t = ui(lang);
  const line = section.line;
  if (!line) {
    return hasLineSections ? `<h2 class="series">${esc(t.otherProducts)}</h2>` : "";
  }
  const name =
    lang === "en"
      ? (line.name_en ?? config.seriesNamesEn[line.line_id] ?? line.name)
      : line.name;
  const description =
    lang === "en" ? (line.description_en ?? line.description) : line.description;
  // Editorial line head (2026-12-16): on Chinese pages the English
  // line name sits under the serif Chinese name as a letter-spaced
  // accent label; on English pages the name already is English.
  const nameEn = line.name_en ?? config.seriesNamesEn[line.line_id] ?? null;
  return (
    `<h2 class="series">${esc(name)}</h2>` +
    (lang === "zh" && nameEn && nameEn !== name
      ? `<div class="series-en">${esc(nameEn)}</div>`
      : "") +
    (description ? `<p class="line-desc">${esc(description)}</p>` : "") +
    (line.image_key
      ? `<img class="line-img" src="/assets/${esc(line.image_key)}" alt="${esc(name)}" loading="lazy">`
      : "")
  );
}

export const ORDER_STATUS_LABELS: Readonly<Record<string, string>> = {
  created: "已下单",
  preparing: "制作中",
  ready: "可取餐",
  completed: "已完成",
  cancelled: "已取消",
  delivered: "已送达",
};

/** Human labels for pay_status (never show the raw value to staff). */
export const PAY_STATUS_LABELS: Readonly<Record<string, string>> = {
  unpaid: "未支付",
  claimed: "待确认",
  confirmed: "已确认",
  refunded: "已退款",
};

/** Timeline labels for order_events that are not status moves. */
export const ORDER_EVENT_LABELS: Readonly<Record<string, string>> = {
  pay_confirmed: "确认支付",
  pay_refunded: "确认退款",
};

const CSS = [
  // ---- Theme tokens: 暖纸编辑部 warm-paper editorial (2026-12-16,
  // owner-chosen direction B; see docs/STYLE-NOTES.md). A future shop
  // re-themes by changing these variables only. ----
  ":root{color-scheme:light;--paper:#faf7f2;--ink:#2b2118;--soft:#6f6152;--accent:#8a5a2b;--rule:#e7dccb;--tint:#f3ecdf;--card:#fff;--serif:'Songti SC','STSong','Noto Serif CJK SC',serif}",
  "*{box-sizing:border-box}",
  "body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;color:var(--ink);background:var(--paper)}",
  "a{color:var(--accent)}",
  "header.hero{padding:28px 16px 20px;text-align:center;background:var(--paper);border-bottom:1px solid var(--rule)}",
  "header.hero h1{margin:0;font-size:24px;font-family:var(--serif);letter-spacing:.14em}",
  "header.hero .slogan{margin:8px 0 0;color:var(--accent);font-size:15px}",
  "header.hero .story,.meta{margin:6px 0 0;color:var(--soft);font-size:13px}",
  "main{max-width:640px;margin:0 auto;padding:12px 12px 120px}",
  // Product-line head (editorial): 2px ink rule above, serif line
  // name, letter-spaced accent English label under it (zh pages).
  ".inner h2.series,main h2.series{margin:26px 4px 4px;padding-top:14px;border-top:2px solid var(--ink);font-size:19px;font-family:var(--serif);letter-spacing:.06em}",
  ".series-en{margin:0 4px 6px;color:var(--accent);font-size:11px;letter-spacing:.22em;text-transform:uppercase}",
  ".line-desc{margin:2px 4px 10px;color:var(--soft);font-size:13px;line-height:1.65;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}",
  ".line-img{width:100%;height:180px;object-fit:cover;border-radius:4px;display:block;margin:4px 0 10px}",
  ".card{background:var(--card);border:1px solid var(--rule);border-radius:4px;padding:14px;margin:10px 0}",
  ".card.soldout{opacity:.55}",
  ".card img.product-img{width:100%;border-radius:4px;display:block;margin-bottom:8px}",
  ".req{color:#b3261e;font-weight:700}",
  ".card h3{margin:0 0 4px;font-size:16px}",
  ".badge{display:inline-block;background:var(--tint);color:var(--accent);border-radius:2px;font-size:12px;padding:1px 6px;margin-left:6px}",
  ".tags{color:var(--soft);font-size:12px;margin:2px 0 6px}",
  ".desc-clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;cursor:pointer}",
  ".line-desc,.menu-row .desc{cursor:pointer}",
  ".line-desc.open,.menu-row .desc.open,.desc-clamp.open{-webkit-line-clamp:unset}",
  ".price{font-weight:700;font-size:16px;color:var(--accent)}",
  ".soldout-tag{color:#b3261e;font-weight:700;margin-left:8px}",
  ".opt-group{margin:8px 0}",
  ".opt-group .label{font-size:13px;color:var(--soft);margin-bottom:4px}",
  ".opt-group label{display:inline-block;border:1px solid var(--rule);border-radius:4px;padding:5px 12px;margin:0 6px 6px 0;font-size:14px;cursor:pointer;background:var(--card)}",
  ".opt-group input{position:absolute;opacity:0;pointer-events:none}",
  ".opt-group input:checked+span{font-weight:700}",
  ".opt-group label:has(input:checked){border-color:var(--accent);background:var(--tint)}",
  ".qty-row{display:flex;align-items:center;gap:10px;margin:8px 0}",
  ".qty-row button{width:32px;height:32px;font-size:18px;border:1px solid var(--rule);background:var(--card);border-radius:4px;color:var(--ink)}",
  ".note-input{width:100%;border:1px solid var(--rule);border-radius:4px;padding:8px;font-size:14px;margin-top:6px;background:var(--card);color:var(--ink)}",
  ".add-btn{width:100%;margin-top:10px;padding:11px;background:var(--accent);color:#fff;border:0;border-radius:4px;font-size:16px}",
  ".add-btn:disabled{background:#d8cbb4}",
  "#cart{position:fixed;left:0;right:0;bottom:0;background:var(--card);border-top:1px solid var(--rule);padding:10px 12px;max-width:640px;margin:0 auto}",
  "#cart .line{font-size:14px;padding:3px 0;border-bottom:1px dashed var(--rule)}",
  "#cart .line button{float:right;border:0;background:none;color:#b3261e;font-size:14px}",
  "#cart .total{font-weight:700;margin:6px 0}",
  "#cart .checkout-btn{width:100%;padding:12px;background:var(--ink);color:var(--paper);border:0;border-radius:4px;font-size:17px}",
  "#cart .checkout-btn:disabled{background:#d8cbb4;color:#fff}",
  "form.checkout label{display:block;font-size:14px;margin:10px 0 4px}",
  "form.checkout input[type=text],form.checkout input[type=tel],form.checkout input[type=time],form.checkout textarea{width:100%;border:1px solid var(--rule);border-radius:4px;padding:9px;font-size:15px;background:var(--card);color:var(--ink)}",
  "form.checkout textarea{min-height:56px}",
  ".radio-row label{display:inline-block;margin:0 12px 6px 0;font-size:15px}",
  "#order-error{color:#b3261e;font-size:14px;min-height:20px;margin:8px 0}",
  // M2.10: Turnstile widget spacing in the checkout form.
  ".cf-turnstile{margin:10px 0}",
  ".pickup{font-size:44px;font-weight:800;text-align:center;letter-spacing:4px;margin:8px 0;font-family:var(--serif)}",
  ".status{text-align:center;font-size:18px;font-weight:700}",
  ".status.cancelled{color:#b3261e}",
  // L2 merchant-code payment block on the order lookup page: the code
  // image keeps its natural ratio (width set, height auto); two codes
  // sit side by side, one code stays centred.
  ".pay-block{margin:12px 0}",
  ".pay-qrs{display:flex;gap:16px;justify-content:center;flex-wrap:wrap;margin:10px 0}",
  ".pay-qr{display:flex;flex-direction:column;align-items:center;gap:6px}",
  ".pay-qr img{width:150px;height:auto;display:block;border:1px solid var(--rule);border-radius:4px}",
  ".pay-qr span{font-size:13px;color:var(--soft)}",
  ".kv{font-size:14px;color:var(--soft);margin:4px 0}",
  ".item{border-bottom:1px dashed var(--rule);padding:8px 0;font-size:15px}",
  ".item .opts{color:var(--soft);font-size:13px}",
  ".center{text-align:center}",
  ".muted{color:var(--soft);font-size:13px}",
  ".lang-toggle{position:fixed;top:10px;right:12px;z-index:50;background:var(--card);border:1px solid var(--rule);border-radius:4px;padding:5px 12px;font-size:13px;text-decoration:none;color:var(--accent);box-shadow:0 1px 4px rgba(43,33,24,.08)}",
  ".intro p{font-size:15px;line-height:1.7;color:var(--ink);margin:8px 0}",
  ".intro .meta{font-size:13px;color:var(--soft)}",
  // ---- Team section (M2.2, redesigned M2.4): name large on its own
  // line, role small and muted below it; two-column grid on wider
  // screens, single column with hairline separators on phones. ----
  ".team h2{margin:0 0 6px;font-size:19px;font-family:var(--serif);letter-spacing:.06em}",
  ".team ul{list-style:none;padding:0;margin:6px 0 0;display:grid;grid-template-columns:1fr 1fr;gap:0 28px}",
  ".team li{padding:12px 0}",
  ".team li strong{display:block;font-size:17px;line-height:1.35;font-family:var(--serif)}",
  ".team .role{display:block;color:var(--soft);font-size:13px;margin-top:3px}",
  // M2.6: referral-code line under a member's roles (Muse only) — same
  // muted treatment, one size smaller so it reads as a footnote.
  ".team .referral{display:block;color:var(--soft);font-size:12px;margin-top:2px}",
  ".team li strong a{color:inherit;text-decoration:underline;text-underline-offset:2px}",
  // ---- Single-screen showcase (M2.3, SEM-style /) ----
  "body.showcase{height:100vh;height:100dvh;overflow:hidden}",
  ".showcase{position:relative;height:100vh;height:100dvh;overflow:hidden;background:var(--paper)}",
  ".showcase-header{position:absolute;top:0;left:0;right:0;z-index:30;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 16px;background:var(--paper);color:var(--ink);box-shadow:0 1px 0 var(--rule)}",
  ".showcase-brand{line-height:1.25;text-decoration:none;color:inherit;flex:none}",
  ".showcase-brand .name{font-size:18px;font-weight:700;display:block;font-family:var(--serif);letter-spacing:.14em}",
  ".showcase-brand .name-en{font-size:11px;opacity:.85;display:block;letter-spacing:.08em}",
  ".showcase-nav{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}",
  ".showcase-nav button,.showcase-nav a.nav-link{background:none;border:0;color:inherit;font:inherit;font-size:15px;padding:8px 9px;cursor:pointer;border-radius:4px;text-decoration:none;white-space:nowrap}",
  ".showcase-nav button.active{font-weight:800;text-decoration:underline;text-underline-offset:4px}",
  // Editorial nav: the current tab is accent on the paper header.
  ".showcase-header .showcase-nav button.active{color:var(--accent)}",
  // M2.4: the order CTA sits 14px clear of the language toggle
  // (6px flex gap + 14px margin = 20px between the two buttons).
  ".showcase-nav a.order-cta{background:var(--ink);color:var(--paper);border-radius:999px;padding:8px 14px;font-weight:700;text-shadow:none;margin-right:14px}",
  ".showcase-nav a.lang{border:1px solid currentColor;border-radius:4px;padding:4px 10px;font-size:13px}",
  ".showcase-view{position:absolute;inset:0}",
  ".showcase-view[hidden]{display:none}",
  // ---- Homepage editorial (2026-12-16 home redesign): big serif
  // headline (second line accent), meta line, pill CTA, then the
  // NEWS section. Same B warm-paper language as the menu: serif
  // display, letter-spaced labels, hairline rules, 4px radii. ----
  ".home-headline{margin:30px 0 16px;font-family:var(--serif);font-weight:600;font-size:34px;line-height:1.32;letter-spacing:.04em}",
  ".home-headline span{display:block}",
  ".home-headline .accent-line{color:var(--accent)}",
  ".home-meta{color:var(--soft);font-size:14px;margin:0 0 24px}",
  ".sec-label{margin:48px 0 6px;color:var(--accent);font-size:12px;letter-spacing:.22em;text-transform:uppercase}",
  ".inner-home{display:flex;flex-direction:column;min-height:100%}",
  ".inner-home .hero-cta{align-self:flex-start}",
  ".home-footer{display:flex;align-items:center;gap:16px;margin:auto 0 2px;padding-top:64px;color:var(--soft);font-size:13px;letter-spacing:.14em}",
  ".home-footer::before,.home-footer::after{content:'';flex:1;border-top:1px solid var(--rule)}",
  ".news-grid{display:grid;grid-template-columns:1fr}",
  // ---- About Us intro (the old homepage copy, moved 2026-12-16):
  // hero image as a plain banner, copy typeset on paper below it. ----
  ".about-hero{display:block;width:100%;height:auto;border-radius:4px;margin:20px 0}",
  ".about-eyebrow{color:var(--accent);font-size:12px;letter-spacing:.22em;margin:0 0 8px}",
  ".view-panel h2.about-tagline{margin:0 0 6px;font-size:26px;line-height:1.35}",
  ".about-slogan{color:var(--accent);font-size:16px;margin:0 0 8px}",
  ".about-story,.about-p{font-size:15px;line-height:1.75;color:var(--ink);margin:8px 0}",
  ".about-meta{color:var(--soft);font-size:13px;margin:14px 0 22px}",
  ".hero-cta{display:inline-block;background:var(--ink);color:var(--paper);padding:11px 26px;border-radius:999px;font-size:16px;font-weight:700;text-decoration:none;margin-top:8px}",
  // padding-top here (84px, 112px on mobile below) is only the no-JS
  // fallback: the showcase script measures the real header height and
  // overrides it inline (see showcaseScriptHtml) — a fixed guess
  // clipped the English "Menu" heading under the taller wrapped
  // mobile header (2026-12-14).
  ".view-panel{position:absolute;inset:0;overflow-y:auto;padding:84px 16px 28px;background:var(--paper)}",
  ".view-panel .inner{max-width:640px;margin:0 auto}",
  ".view-panel h2{margin:0 0 12px;font-size:20px;font-family:var(--serif);letter-spacing:.06em}",
  ".magic img{width:100%;border-radius:4px;display:block;margin:0 0 14px}",
  ".magic p{font-size:15px;line-height:1.75;color:var(--ink);margin:8px 0}",
  ".menu-row{display:flex;gap:12px;background:var(--card);border:1px solid var(--rule);border-radius:4px;padding:12px;margin:10px 0}",
  ".menu-row>div{min-width:0}",
  ".menu-row img{width:84px;height:84px;object-fit:cover;border-radius:4px;flex:none}",
  ".menu-row h3{margin:0 0 2px;font-size:16px}",
  ".menu-row .sub{color:var(--soft);font-size:12px}",
  ".menu-row .desc{color:var(--soft);font-size:13px;line-height:1.55;margin:4px 0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}",
  // Desktop menu view: product cards grid within each line section
  // (2 cols from 720px, 3 cols + wider panel from 1080px). The /order
  // list stays single-column — ordering flow, not browsing.
  "@media (min-width:720px){.menu-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.menu-grid .menu-row{margin:0}.news-grid{grid-template-columns:1fr 1fr;gap:0 40px}}",
  "@media (min-width:1080px){.menu-grid{grid-template-columns:repeat(3,1fr)}.view-panel .inner-wide{max-width:1020px}.view-panel .inner.inner-home{max-width:none}#view-intro .view-panel{padding-left:40px;padding-right:40px}}",
  // ---- News list + text article (0008), editorial treatment:
  // rule-separated items on paper (no cards), accent dates. ----
  ".news-item{display:block;border-top:1px solid var(--rule);padding:16px 2px;margin:0;text-decoration:none;color:var(--ink)}",
  ".news-item img{width:100%;height:180px;object-fit:cover;border-radius:4px;display:block;margin-bottom:10px}",
  ".news-item .news-meta{color:var(--accent);font-size:12px;margin-bottom:4px;letter-spacing:.04em}",
  ".news-item h3{margin:0 0 4px;font-size:17px;font-family:var(--serif);letter-spacing:.03em}",
  ".news-item .news-summary{color:var(--soft);font-size:14px;line-height:1.6;margin:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}",
  ".news-pin{display:inline-block;background:var(--tint);color:var(--accent);border-radius:2px;font-size:12px;padding:1px 6px;margin-left:6px;vertical-align:2px}",
  ".article h2{margin:0 0 6px;font-size:22px;line-height:1.35;font-family:var(--serif)}",
  ".article .news-meta{color:var(--accent);font-size:13px;margin:0 0 14px}",
  ".article img.cover{width:100%;border-radius:4px;display:block;margin-bottom:14px}",
  ".article p{font-size:15px;line-height:1.8;color:var(--ink);margin:10px 0}",
  // ---- Responsive (M2.4) ----
  // Phone: the header wraps to two rows (brand on top, nav below on its
  // own row, left-aligned); the panel's top padding (112px) clears the
  // taller two-row header. The team grid collapses to one column with
  // hairline separators. Nothing here has a fixed width that can force
  // horizontal overflow at 360px.
  "@media (max-width:560px){.showcase-header{padding:10px 12px 8px;flex-wrap:wrap}.showcase-brand .name{font-size:17px}.showcase-nav{flex:1 1 100%;justify-content:flex-start;gap:6px}.showcase-nav button,.showcase-nav a.nav-link{padding:6px 7px;font-size:14px}.menu-row img{width:64px;height:64px}.view-panel{padding-top:112px}.team ul{grid-template-columns:1fr}.team li{padding:12px 0;border-bottom:1px solid var(--rule)}.team li:last-child{border-bottom:0}}",
  // Narrow phone: smaller drink thumbnails so the row text keeps room.
  "@media (max-width:400px){.menu-row{gap:10px;padding:10px}.menu-row img{width:56px;height:56px}.menu-row h3{font-size:15px}}",
  // Desktop: roomier header, wider panel content, bigger home
  // headline and about banner (2026-12-16 home redesign).
  "@media (min-width:900px){.showcase-header{padding:14px 32px}.home-headline{font-size:60px;margin-top:52px}.home-meta{font-size:16px}.sec-label{font-size:13px;margin-top:80px}.home-news .news-item h3{font-size:20px}.home-news .news-summary{font-size:15px}.home-news .news-meta{font-size:13px}.view-panel .inner{max-width:720px}}",
  // WeChat QR: a centred card inside the About Us view. The image
  // keeps its natural aspect ratio (width set, height auto) — the QR
  // poster is portrait (1074x1431), so a forced square would stretch
  // it. Smaller on phones.
  ".wechat-qr{margin:28px auto 8px;display:flex;flex-direction:column;align-items:center;gap:8px;background:var(--card);border:1px solid var(--rule);border-radius:4px;padding:14px 14px 10px;max-width:220px}",
  ".wechat-qr img{width:160px;height:auto;display:block;border-radius:2px}",
  ".wechat-qr span{font-size:13px;color:var(--ink);text-align:center}",
  "@media (max-width:560px){.wechat-qr{margin:20px auto 6px;padding:10px 10px 8px}.wechat-qr img{width:120px}.wechat-qr span{font-size:12px}}",
  // ---- Night theme: A 深空启遇 deep-space (2026-12-16, owner-chosen
  // direction A as the dark theme; follows the system setting).
  // Token overrides re-theme every customer surface (showcase, menu,
  // /order, article); the rules after them fix the few hard-coded
  // colours tokens cannot reach. Light mode is untouched. ----
  "@media (prefers-color-scheme:dark){" +
    ":root{color-scheme:dark;--paper:#07151f;--ink:#f3f5f8;--soft:#9aafc1;--accent:#f1d29c;--rule:#29404e;--tint:#0d2233;--card:#091c2b}" +
    "body,.showcase,.view-panel{background:radial-gradient(ellipse at 75% 0,#12293c 0,transparent 55%),var(--paper)}" +
    ".hero-cta,.showcase-nav a.order-cta,#cart .checkout-btn,.add-btn{background:#f1d29c;color:#07151f}" +
    ".add-btn:disabled,#cart .checkout-btn:disabled{background:#29404e;color:#9aafc1}" +
    ".badge{background:rgba(241,210,156,.14);color:#f1d29c}" +
    ".sec-label,.news-item .news-meta,.article .news-meta{color:#a6dcfb}" +
    ".news-pin{background:rgba(166,220,251,.14);color:#a6dcfb}" +
    ".req,.soldout-tag,#order-error,.status.cancelled,#cart .line button{color:#ff9d94}" +
    ".lang-toggle{box-shadow:none}" +
    "}",
].join("\n");

export function pageShell(config: ShopConfig, title: string, body: string, extraHead = "", extraBody = "", lang: Lang = "zh", bodyClass = ""): string {
  const brandName = lang === "en" && config.brandNameEn ? config.brandNameEn : config.brandName;
  // M8: the showcase passes title = the brand name itself — don't
  // repeat it (the tab would read the brand name twice).
  const titleText = title === brandName ? esc(title) : `${esc(title)} - ${esc(brandName)}`;
  return (
    "<!DOCTYPE html>\n" +
    `<html lang="${lang === "en" ? "en" : "zh-CN"}">\n<head>\n<meta charset="utf-8">\n` +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
    `<meta name="referrer" content="no-referrer">\n<title>${titleText}</title>\n` +
    `<style>${CSS}</style>\n${extraHead}</head>\n<body${bodyClass ? ` class="${esc(bodyClass)}"` : ""}>\n${body}\n${extraBody}</body>\n</html>`
  );
}

/** Showcase view ids (M2.3): intro = home, team, menu. M2.7 adds magic
 *  ("萃取魔法", Flair Go photo + intro). The 0008 news view was
 *  removed 2026-12-16 — the news list lives on the homepage now, so
 *  legacy ?view=news links fall back to intro like anything unknown. */
export type ShowcaseView = "intro" | "team" | "magic" | "menu";

export function parseShowcaseView(raw: string | null | undefined): ShowcaseView {
  return raw === "team" ? "team" : raw === "magic" ? "magic" : raw === "menu" ? "menu" : "intro";
}

function heroHtml(config: ShopConfig, lang: Lang): string {
  const t = ui(lang);
  const name = lang === "en" && config.brandNameEn ? config.brandNameEn : config.brandName;
  const slogan = lang === "en" && config.sloganEn ? config.sloganEn : config.slogan;
  const tagline = lang === "en" && config.taglineEn ? config.taglineEn : config.tagline;
  const story = lang === "en" && config.storyEn ? config.storyEn : config.story;
  const pickupNote = lang === "en" && config.pickupNoteEn ? config.pickupNoteEn : config.pickupNote;
  const address = lang === "en" && config.addressEn ? config.addressEn : config.address;
  const parts = [`<header class="hero"><h1>${esc(name)}</h1>`];
  if (slogan) parts.push(`<p class="slogan">${esc(slogan)}</p>`);
  if (tagline) parts.push(`<p class="meta">${esc(tagline)}</p>`);
  if (story) parts.push(`<p class="story">${esc(story)}</p>`);
  const meta: string[] = [];
  if (address) meta.push(esc(address));
  if (config.openingHours) meta.push(`${esc(t.openingHoursLabel)}${lang === "en" ? ": " : "："}${esc(config.openingHours)}`);
  if (pickupNote) meta.push(esc(pickupNote));
  if (meta.length > 0) parts.push(`<p class="meta">${meta.join(" · ")}</p>`);
  parts.push("</header>");
  return parts.join("\n");
}

/** Display name for the team list: a two-character Chinese name gets an
 *  ideographic space (U+3000, exactly one character wide) between its
 *  characters, so it occupies the same width as a three-character name
 *  and the list aligns. Stored data keeps the real name; only the
 *  rendering pads it. */
function displayTeamName(name: string): string {
  const chars = [...name];
  if (chars.length === 2 && chars.every((c) => /[\u4e00-\u9fff]/.test(c))) {
    return chars[0] + "　" + chars[1];
  }
  return name;
}

/** Team section (M2.2, layout redesigned M2.4, multi-role M2.5): name
 *  and roles are stacked blocks — the name large, the roles small and
 *  muted below it, joined with " · ". No alias/note is ever rendered
 *  (the 初号机 parenthetical was removed from the team data in M2.4).
 *  M2.6: a member with a link has its name wrapped in <a>; a member
 *  with a referral code shows it on a small muted line under the roles
 *  ("推荐码 A5NL5O" / "Referral code A5NL5O"). Only Muse has either. */
function teamHtml(config: ShopConfig, lang: Lang): string {
  const t = ui(lang);
  const items = config.team
    .map((m) => {
      const roles = lang === "en" ? m.rolesEn : m.roles;
      const displayName = displayTeamName(m.name);
      const name = m.link
        ? `<a href="${esc(m.link)}">${esc(displayName)}</a>`
        : esc(displayName);
      const referral = m.referralCode
        ? `<span class="referral">${esc(t.referralCodeLabel)} ${esc(m.referralCode)}</span>`
        : "";
      return `<li><strong>${name}</strong><span class="role">${esc(roles.join(" · "))}</span>${referral}</li>`;
    })
    .join("");
  return `<section class="card team"><h2>${esc(t.teamHeading)}</h2><ul>${items}</ul></section>`;
}

/** Compact read-only menu rows for the showcase menu view (M2.3):
 *  name, image, price, description — no options, no qty, no ordering. */
function menuDisplayHtml(
  config: ShopConfig,
  products: readonly DisplayProduct[],
  lines: readonly DisplayProductLine[],
  lang: Lang,
): string {
  const t = ui(lang);
  const sections = groupByLine(products, lines);
  const hasLineSections = sections.some((sec) => sec.line !== null);
  return sections
    .map((g) => {
      const rows = g.products
        .map((p) => {
          const soldOut = p.available === 0;
          const displayName = lang === "en" && p.name_en ? p.name_en : p.name;
          // M2.4: on the English page the grey secondary (Chinese) name is
          // gone; on the Chinese page the grey English name stays.
          const secondaryName = lang === "en" ? null : p.name_en;
          // M2.3: English badge/tags/description on ?lang=en, Chinese fallback.
          const badge = lang === "en" ? (p.badge_en ?? p.badge) : p.badge;
          const tags = lang === "en" && p.tags_en.length > 0 ? p.tags_en : p.tags;
          const description = lang === "en" ? (p.description_en ?? p.description) : p.description;
          return (
            `<article class="menu-row${soldOut ? " soldout" : ""}">` +
            (p.image_key
              ? `<img src="/assets/${esc(p.image_key)}" alt="${esc(displayName)}" loading="lazy">`
              : "") +
            `<div><h3>${esc(displayName)}${badge ? `<span class="badge">${esc(badge)}</span>` : ""}</h3>` +
            (secondaryName ? `<div class="sub">${esc(secondaryName)}</div>` : "") +
            (tags.length > 0 ? `<div class="sub">${tags.map(esc).join(" · ")}</div>` : "") +
            (description ? `<div class="desc">${esc(description)}</div>` : "") +
            `<div><span class="price">${esc(formatAmount(p.price_amount, config.currencyUnit, config.minorUnit))}</span>` +
            (soldOut ? `<span class="soldout-tag">${esc(t.soldOutTag)}</span>` : "") +
            `</div></div></article>`
          );
        })
        .join("");
      // .menu-grid: single column on phones, card grid on desktop
      // (CSS only — the rows themselves are unchanged).
      return `${sectionHeaderHtml(config, g, lang, hasLineSections)}<div class="menu-grid">${rows}</div>`;
    })
    .join("");
}

/** "萃取魔法" view (M2.7): the owner's Flair Go photo + introduction,
 *  both config-driven (brand.magic_* settings). Same view-panel + order
 *  CTA shape as the team/menu views; hidden unless ?view=magic. The
 *  heading falls back to the nav label when no magic title is set. */
function magicCard(
  title: string,
  text: string,
  imageKey: string,
  fallbackHeading: string,
): string {
  const heading = title || fallbackHeading;
  const parts: string[] = [`<section class="card magic"><h2>${esc(heading)}</h2>`];
  if (imageKey) {
    parts.push(`<img src="/assets/${esc(imageKey)}" alt="${esc(heading)}" loading="lazy">`);
  }
  for (const para of text.split(/\n\s*\n/)) {
    const trimmed = para.trim();
    if (trimmed) parts.push(`<p>${esc(trimmed)}</p>`);
  }
  parts.push("</section>");
  return parts.join("");
}

function magicHtml(config: ShopConfig, lang: Lang): string {
  const t = ui(lang);
  const pick = (en: string, zh: string): string => (lang === "en" && en ? en : zh);
  const cards = [
    magicCard(
      pick(config.magicTitleEn, config.magicTitle),
      pick(config.magicTextEn, config.magicText),
      config.magicImageKey,
      t.navMagic,
    ),
  ];
  // Second device (2026-12-23), shown only when configured.
  if (config.magic2Title || config.magic2Text || config.magic2ImageKey) {
    cards.push(
      magicCard(
        pick(config.magic2TitleEn, config.magic2Title),
        pick(config.magic2TextEn, config.magic2Text),
        config.magic2ImageKey,
        t.navMagic,
      ),
    );
  }
  return cards.join("");
}

/** News list (0008): published announcements in display order (pinned
 *  first — the DB layer sorts), each a card linking to /news/:slug.
 *  English title/summary fall back to the Chinese text. The caller
 *  passes published rows only; drafts never reach this renderer. */
function newsListHtml(announcements: readonly AnnouncementRow[], lang: Lang): string {
  const t = ui(lang);
  if (announcements.length === 0) {
    return `<p class="center muted">${esc(t.newsEmpty)}</p>`;
  }
  return announcements
    .map((a) => {
      const title = lang === "en" ? (a.title_en ?? a.title) : a.title;
      const summary = lang === "en" ? (a.summary_en ?? a.summary) : a.summary;
      const href = `/news/${esc(a.slug)}${lang === "en" ? "?lang=en" : ""}`;
      return (
        `<a class="news-item" href="${href}">` +
        (a.cover_image_key
          ? `<img src="/assets/${esc(a.cover_image_key)}" alt="${esc(title)}" loading="lazy">`
          : "") +
        `<div class="news-meta">${esc(a.publish_date)}` +
        (a.pinned === 1 ? ` · ${esc(t.newsPinned)}` : "") +
        `</div><h3>${esc(title)}</h3>` +
        (summary ? `<p class="news-summary">${esc(summary)}</p>` : "") +
        `</a>`
      );
    })
    .join("");
}

/** View-switch script for the showcase (M2.3): click a nav button and
 *  the stage swaps views in place — no scroll, no reload. The hero +
 *  intro view is the server-rendered default, so with JS off the page
 *  still shows it (team/menu stay hidden). The language toggle href is
 *  kept in sync with the active view.
 *
 *  Panel offset (2026-12-14): .showcase-header is absolutely
 *  positioned over the full-screen .view-panel scroll containers, so
 *  each panel needs padding-top at least the header's height or its
 *  heading slides under the solid header background. The CSS values
 *  (84px / 112px on mobile) are only a no-JS fallback guess — on
 *  mobile English the header wraps taller (brand two lines + nav row
 *  + Order/中文 row ≈150px) and the "Menu" heading was clipped. Any
 *  fixed number breaks again with a longer brand name or another
 *  language, so measure the real header height instead: immediately,
 *  on resize, on load (font swap can rewrap the header), and after
 *  every view switch. */
function showcaseScriptHtml(): string {
  const js = [
    "(function(){",
    "var header=document.querySelector('.showcase-header');",
    "var buttons=document.querySelectorAll('[data-view-btn]');",
    "var views=document.querySelectorAll('.showcase-view');",
    "var panels=document.querySelectorAll('.view-panel');",
    "var langToggle=document.getElementById('lang-toggle');",
    "var langBase=langToggle?langToggle.getAttribute('data-lang-base'):'';",
    "function fitPanels(){",
    "  if(!header){return;}",
    "  var top=header.offsetHeight+16;",
    "  panels.forEach(function(p){p.style.paddingTop=top+'px';});",
    "}",
    "function show(view){",
    "  views.forEach(function(v){v.hidden=(v.id!=='view-'+view);});",
    "  buttons.forEach(function(b){",
    "    var on=b.getAttribute('data-view-btn')===view;",
    "    b.classList.toggle('active',on);",
    "    b.setAttribute('aria-pressed',on?'true':'false');",
    "  });",
    "  if(langToggle&&langBase){langToggle.setAttribute('href',langBase+(view==='intro'?'':'&view='+view));}",
    "  fitPanels();",
    "}",
    "buttons.forEach(function(b){b.addEventListener('click',function(){show(b.getAttribute('data-view-btn'));});});",
    "document.addEventListener('click',function(ev){var el=ev.target.closest('.line-desc,.menu-row .desc');if(el){el.classList.toggle('open');}});",
    "fitPanels();",
    "window.addEventListener('resize',fitPanels);",
    "window.addEventListener('load',fitPanels);",
    "})();",
  ].join("\n");
  return `<script>${js}</script>`;
}

/** Single-screen showcase (`/`, M2.3): a top bar with the shop names
 *  on the left and view tabs on the right; clicking a tab swaps the
 *  stage between intro (home) / team / magic / menu. Home is an
 *  editorial page (2026-12-16): big serif headline, meta line, order
 *  CTA, then the news list. The old full-bleed hero intro moved to
 *  About Us (team). Ordering lives only on /order; this page has no
 *  cart, no checkout form and no order JS. */
export function renderShowcasePage(
  config: ShopConfig,
  products: readonly DisplayProduct[],
  opts: {
    lang?: Lang;
    view?: ShowcaseView;
    lines?: readonly DisplayProductLine[];
    /** Published announcements for the homepage news section (0008). */
    announcements?: readonly AnnouncementRow[];
  },
): string {
  const lang: Lang = opts.lang ?? "zh";
  const view: ShowcaseView = opts.view ?? "intro";
  const t = ui(lang);
  const brandName = lang === "en" && config.brandNameEn ? config.brandNameEn : config.brandName;
  const otherName = lang === "en" ? config.brandName : config.brandNameEn;
  const tagline = lang === "en" && config.taglineEn ? config.taglineEn : config.tagline;
  const slogan = lang === "en" && config.sloganEn ? config.sloganEn : config.slogan;
  const story = lang === "en" && config.storyEn ? config.storyEn : config.story;
  const intro = lang === "en" && config.introEn ? config.introEn : config.intro;
  const contact = lang === "en" && config.contactEn ? config.contactEn : config.contact;
  const orderHref = `/order${lang === "en" ? "?lang=en" : ""}`;
  const langBase = toggleHref("/", lang);
  const langHref = langBase + (view === "intro" ? "" : `&view=${view}`);
  const navBtn = (v: ShowcaseView, label: string): string =>
    `<button type="button" data-view-btn="${v}" aria-pressed="${v === view ? "true" : "false"}"${v === view ? ' class="active"' : ""}>${esc(label)}</button>`;
  const introParas = intro
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((p) => `<p class="about-p">${esc(p)}</p>`)
    .join("");
  // Home headline: brand.headline (en falls back to it), else the
  // tagline. Newlines split display lines; a single line containing
  // "，" breaks after the first comma. Lines after the first are
  // accent-coloured.
  const headlineRaw =
    (lang === "en" ? config.headlineEn || config.headline : config.headline) || tagline;
  const headlineLines = (
    headlineRaw.includes("\n")
      ? headlineRaw.split("\n")
      : headlineRaw.includes("，")
        ? [headlineRaw.slice(0, headlineRaw.indexOf("，") + 1), headlineRaw.slice(headlineRaw.indexOf("，") + 1)]
        : [headlineRaw]
  )
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const headlineHtml =
    headlineLines.length > 0
      ? `<h1 class="home-headline">` +
        headlineLines
          .map((l, i) => `<span${i > 0 ? ' class="accent-line"' : ""}>${esc(l)}</span>`)
          .join("") +
        `</h1>`
      : "";
  // Home meta line: address · hours · fulfilment note (screenshot
  // order, no labels); missing parts are skipped.
  const pickupNote = lang === "en" && config.pickupNoteEn ? config.pickupNoteEn : config.pickupNote;
  const address = lang === "en" && config.addressEn ? config.addressEn : config.address;
  const homeMeta: string[] = [];
  if (address) homeMeta.push(esc(address));
  if (config.openingHours) homeMeta.push(esc(config.openingHours));
  if (pickupNote) homeMeta.push(esc(pickupNote));
  const meta: string[] = [];
  if (address) meta.push(esc(address));
  if (config.openingHours) meta.push(`${esc(t.openingHoursLabel)}${lang === "en" ? ": " : "："}${esc(config.openingHours)}`);
  if (contact) meta.push(esc(contact));
  const header =
    `<header class="showcase-header">` +
    `<a class="showcase-brand" href="/"><span class="name">${esc(brandName)}</span>` +
    (otherName ? `<span class="name-en">${esc(otherName)}</span>` : "") +
    `</a><nav class="showcase-nav" aria-label="showcase">` +
    navBtn("intro", t.navHome) +
    navBtn("team", t.navTeam) +
    navBtn("magic", t.navMagic) +
    navBtn("menu", t.navMenu) +
    `<a class="nav-link order-cta" href="${esc(orderHref)}">${esc(t.orderNow)}</a>` +
    `<a class="nav-link lang" id="lang-toggle" data-lang-base="${esc(langBase)}" href="${esc(langHref)}">${esc(t.toggleLabel)}</a>` +
    `</nav></header>`;
  const announcements = opts.announcements ?? [];
  const introView =
    `<section class="showcase-view" id="view-intro"${view === "intro" ? "" : " hidden"}>` +
    `<div class="view-panel"><div class="inner inner-wide inner-home">` +
    headlineHtml +
    (homeMeta.length > 0 ? `<p class="home-meta">${homeMeta.join(" · ")}</p>` : "") +
    `<a class="hero-cta" href="${esc(orderHref)}">${esc(t.orderNow)}</a>` +
    `<section class="home-news"><p class="sec-label">${lang === "en" ? "NEWS" : "NEWS · 新闻"}</p>` +
    (announcements.length > 0
      ? `<div class="news-grid">${newsListHtml(announcements, lang)}</div>`
      : newsListHtml(announcements, lang)) +
    `</section>` +
    `<p class="home-footer"><span>${lang === "en" ? "I have a bottom line" : "我是有底线的"}</span></p>` +
    `</div></div></section>`;
  // About Us: the old homepage intro (hero banner + eyebrow/tagline/
  // slogan/story/intro paragraphs/meta) on top, team + QR after it.
  const aboutIntro =
    `<p class="about-eyebrow">${esc(t.introHeading)}</p>` +
    (tagline ? `<h2 class="about-tagline">${esc(tagline)}</h2>` : "") +
    (slogan ? `<p class="about-slogan">${esc(slogan)}</p>` : "") +
    (story ? `<p class="about-story">${esc(story)}</p>` : "") +
    introParas +
    (meta.length > 0 ? `<p class="about-meta">${meta.join(" · ")}</p>` : "");
  const teamView =
    `<section class="showcase-view" id="view-team"${view === "team" ? "" : " hidden"}>` +
    `<div class="view-panel"><div class="inner">` +
    aboutIntro +
    // Full hero image (uncropped) between the café intro and the team.
    (config.heroImageKey
      ? config.heroImageKeyDesktop
        ? `<picture><source media="(min-width: 900px)" srcset="/assets/${esc(config.heroImageKeyDesktop)}"><img class="about-hero" src="/assets/${esc(config.heroImageKey)}" alt="${esc(brandName)}"></picture>`
        : `<img class="about-hero" src="/assets/${esc(config.heroImageKey)}" alt="${esc(brandName)}">`
      : "") +
    (config.team.length > 0 ? teamHtml(config, lang) : "") +
    // WeChat QR — lives in the About Us view (moved off the homepage
    // 2026-12-03); rendered only when brand.wechat_qr_image_key is
    // set, empty key renders nothing.
    (config.wechatQrImageKey
      ? `<div class="wechat-qr"><img src="/assets/${esc(config.wechatQrImageKey)}" alt="${esc(t.followWechat)}"><span>${esc(t.followWechat)}</span></div>`
      : "") +
    `<p class="center"><a class="hero-cta" href="${esc(orderHref)}">${esc(t.orderNow)}</a></p>` +
    `</div></div></section>`;
  const menuView =
    `<section class="showcase-view" id="view-menu"${view === "menu" ? "" : " hidden"}>` +
    `<div class="view-panel"><div class="inner inner-wide"><h2>${esc(t.navMenu)}</h2>` +
    (products.length === 0
      ? `<p class="center muted">${esc(t.menuPreparing)}</p>`
      : menuDisplayHtml(config, products, opts.lines ?? [], lang)) +
    `<p class="center"><a class="hero-cta" href="${esc(orderHref)}">${esc(t.orderNow)}</a></p>` +
    `</div></div></section>`;
  const magicView =
    `<section class="showcase-view" id="view-magic"${view === "magic" ? "" : " hidden"}>` +
    `<div class="view-panel"><div class="inner">` +
    magicHtml(config, lang) +
    `<p class="center"><a class="hero-cta" href="${esc(orderHref)}">${esc(t.orderNow)}</a></p>` +
    `</div></div></section>`;
  const body =
    `<div class="showcase">${header}${introView}${teamView}${magicView}${menuView}</div>` +
    showcaseScriptHtml();
  return pageShell(config, brandName, body, "", "", lang, "showcase");
}

function productCardHtml(config: ShopConfig, p: DisplayProduct, lang: Lang): string {
  const t = ui(lang);
  const soldOut = p.available === 0;
  const displayName = lang === "en" && p.name_en ? p.name_en : p.name;
  // M2.4: on the English page the grey secondary (Chinese) name is gone;
  // on the Chinese page the grey English name stays.
  const secondaryName = lang === "en" ? null : p.name_en;
  // M2.3: English badge/tags/description on ?lang=en, Chinese fallback.
  const badge = lang === "en" ? (p.badge_en ?? p.badge) : p.badge;
  const tags = lang === "en" && p.tags_en.length > 0 ? p.tags_en : p.tags;
  const description = lang === "en" ? (p.description_en ?? p.description) : p.description;
  const groups = p.option_groups
    .map((g) => {
      const groupName = lang === "en" && g.name_en ? g.name_en : g.name;
      const opts = g.options
        .map(
          (o) =>
            // Paid options show their delta on the label (2026-12-24
            // audit): the charged price must never surprise at lookup.
            `<label><input type="radio" name="opt-${esc(p.product_id)}-${esc(g.id)}" value="${esc(o.id)}"${o.id === g.default_option_id ? " checked" : ""}${soldOut ? " disabled" : ""}><span>${esc(lang === "en" && o.label_en ? o.label_en : o.label)}${o.price_delta > 0 ? ` +${esc(formatAmount(o.price_delta, config.currencyUnit, config.minorUnit))}` : ""}</span></label>`,
        )
        .join("");
      return `<div class="opt-group" data-group="${esc(g.id)}"><div class="label">${esc(groupName)}</div>${opts}</div>`;
    })
    .join("");
  return (
    `<article class="card${soldOut ? " soldout" : ""}" data-product-id="${esc(p.product_id)}" data-price="${p.price_amount}">` +
    (p.image_key
      ? `<img class="product-img" src="/assets/${esc(p.image_key)}" alt="${esc(displayName)}" loading="lazy">`
      : "") +
    `<h3>${esc(displayName)}${badge ? `<span class="badge">${esc(badge)}</span>` : ""}</h3>` +
    (secondaryName ? `<div class="tags">${esc(secondaryName)}</div>` : "") +
    (tags.length > 0 ? `<div class="tags">${tags.map(esc).join(" · ")}</div>` : "") +
    (description ? `<div class="tags desc-clamp">${esc(description)}</div>` : "") +
    `<div><span class="price">${esc(formatAmount(p.price_amount, config.currencyUnit, config.minorUnit))}</span>` +
    (soldOut ? `<span class="soldout-tag">${esc(t.soldOutTag)}</span>` : "") +
    `</div>${groups}` +
    `<div class="qty-row"><span>${esc(t.quantity)}</span><button type="button" data-qty="-1" aria-label="${esc(t.decreaseAria)}"${soldOut ? " disabled" : ""}>−</button><span class="qty" data-qty-value>1</span><button type="button" data-qty="+1" aria-label="${esc(t.increaseAria)}"${soldOut ? " disabled" : ""}>＋</button><span class="muted">${esc(t.maxPerDrink)}</span></div>` +
    `<input class="note-input" type="text" placeholder="${esc(t.lineNotePlaceholder)}" maxlength="200" data-line-note${soldOut ? " disabled" : ""}>` +
    `<button type="button" class="add-btn" data-add${soldOut ? " disabled" : ""}>${soldOut ? esc(t.soldOut) : esc(t.addToOrder)}</button>` +
    `</article>`
  );
}

/** Inline cart + checkout script (no framework, no external files).
 *  All user-visible strings come from the i18n table (JSON-encoded so
 *  quotes can never break out of the script); the cart shows the
 *  English product name on the ?lang=en page. */
function orderScriptHtml(config: ShopConfig, lang: Lang): string {
  const t = ui(lang);
  const jsStr = (s: string): string => JSON.stringify(s);
  const js = [
    "(function(){",
    `var LANG=${jsStr(lang)};`,
    "var menuEl=document.getElementById('menu-data');",
    "var MENU=JSON.parse(menuEl.textContent);",
    "var cart=[];",
    "var cartEl=document.getElementById('cart-lines');",
    "var totalEl=document.getElementById('cart-total');",
    "var checkoutBtn=document.getElementById('checkout-btn');",
    "var errorEl=document.getElementById('order-error');",
    // Money formatting follows the shop config, not a hardcoded
    // ¥/100 (2026-12-24 audit).
    `var MINOR_UNIT=${JSON.stringify(config.minorUnit)};var CURRENCY_SYMBOL=${jsStr(config.currencyUnit === "CNY" ? "¥" : config.currencyUnit + " ")};`,
    "function money(amount){return CURRENCY_SYMBOL+(amount/MINOR_UNIT).toFixed(2);}",
    "function displayName(p){return (LANG==='en'&&p.name_en)?p.name_en:p.name;}",
    // Product names are manager-writable stored strings; escape before
    // innerHTML (2026-12-24 audit: stored XSS via cart line).
    "function escHtml(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\"/g,'&quot;').replace(/'/g,'&#39;');}",
    // Returns the bare option ids the server contract expects, plus
    // group:option keys so renderCart can sum each selected option's
    // price delta from the menu JSON (2026-12-24 audit) — option ids
    // alone are not unique across groups.
    "function selectedOptions(card){",
    "  var ids=[];var keys=[];",
    "  var groups=card.querySelectorAll('.opt-group');",
    "  for(var i=0;i<groups.length;i++){",
    "    var checked=groups[i].querySelector('input:checked');",
    "    if(checked){ids.push(checked.value);keys.push(groups[i].getAttribute('data-group')+':'+checked.value);}",
    "  }",
    "  return {ids:ids,keys:keys};",
    "}",
    "function renderCart(){",
    `  if(cart.length===0){cartEl.innerHTML='<div class="muted">'+${jsStr(t.cartEmpty)}+'</div>';totalEl.textContent='';checkoutBtn.disabled=true;return;}`,
    "  var total=0;var html='';",
    "  cart.forEach(function(line,idx){",
    "    var p=MENU[line.product_id];",
    // Cart total includes paid option deltas, matching server pricing
    // (2026-12-24 audit) — it used to understate the charged amount.
    "    var unit=p.price_amount;",
    "    (line.option_keys||[]).forEach(function(k){unit+=(p.option_deltas&&p.option_deltas[k])||0;});",
    "    var lineTotal=unit*line.qty;total+=lineTotal;",
    `    html+='<div class="line">'+escHtml(displayName(p))+' × '+line.qty+' · '+money(lineTotal)+' <button type="button" data-remove="'+idx+'">'+${jsStr(t.remove)}+'</button></div>';`,
    "  });",
    `  cartEl.innerHTML=html;totalEl.textContent=${jsStr(t.total)}+' '+money(total);checkoutBtn.disabled=false;`,
    "}",
    "document.addEventListener('click',function(ev){",
    "  var t=ev.target;",
    "  var dsc=t.closest('.desc-clamp,.line-desc');if(dsc){dsc.classList.toggle('open');}",
    "  if(t.hasAttribute('data-qty')){",
    "    var card=t.closest('.card');var qtyEl=card.querySelector('[data-qty-value]');",
    "    var q=parseInt(qtyEl.textContent,10)+(t.getAttribute('data-qty')==='-1'?-1:1);",
    "    if(q<1)q=1;if(q>4)q=4;qtyEl.textContent=String(q);return;",
    "  }",
    "  if(t.hasAttribute('data-remove')){",
    "    cart.splice(parseInt(t.getAttribute('data-remove'),10),1);renderCart();return;",
    "  }",
    "  if(t.hasAttribute('data-add')){",
    "    var card2=t.closest('.card');",
    "    var pid=card2.getAttribute('data-product-id');",
    "    var qty2=parseInt(card2.querySelector('[data-qty-value]').textContent,10);",
    "    var noteEl=card2.querySelector('[data-line-note]');",
    "    var note=noteEl?noteEl.value.trim():'';",
    "    var sel=selectedOptions(card2);var opts=sel.ids;",
    "    var key=pid+'|'+opts.join(',');",
    "    var found=null;",
    "    for(var i=0;i<cart.length;i++){if(cart[i].key===key){found=cart[i];break;}}",
    "    if(found){found.qty=Math.min(4,found.qty+qty2);}",
    "    else{cart.push({key:key,product_id:pid,qty:qty2,options:opts,option_keys:sel.keys,note:note});}",
    "    if(noteEl){noteEl.value='';}",
    "    renderCart();",
    "    document.getElementById('cart').scrollIntoView({behavior:'smooth'});",
    "  }",
    "});",
    "var deskField=document.getElementById('desk-field');",
    "var modeInputs=document.querySelectorAll('input[name=fulfillment_mode]');",
    "function syncDesk(){",
    "  var mode='pickup';",
    "  for(var i=0;i<modeInputs.length;i++){if(modeInputs[i].checked){mode=modeInputs[i].value;}}",
    "  if(deskField){deskField.style.display=(mode==='deliver_to_desk')?'block':'none';}",
    "}",
    "for(var m=0;m<modeInputs.length;m++){modeInputs[m].addEventListener('change',syncDesk);}",
    "syncDesk();",
    "document.getElementById('checkout-form').addEventListener('submit',function(ev){",
    "  ev.preventDefault();",
    "  errorEl.textContent='';",
    `  if(cart.length===0){errorEl.textContent=${jsStr(t.cartEmptyShort)};return;}`,
    "  var mode='pickup';",
    "  for(var i=0;i<modeInputs.length;i++){if(modeInputs[i].checked){mode=modeInputs[i].value;}}",
    "  var fields={};",
    "  var deskInput=document.getElementById('desk_no');",
    "  if(deskInput&&deskInput.value.trim()){fields.desk_no=deskInput.value.trim();}",
    "  var body={",
    "    order_uuid:(window.crypto&&crypto.randomUUID)?crypto.randomUUID():'00000000-0000-4000-8000-'+Date.now().toString(16),",
    "    lines:cart.map(function(l){var line={product_id:l.product_id,qty:l.qty,options:l.options};if(l.note){line.note=l.note;}return line;}),",
    "    fulfillment_mode:mode,",
    "    source:'direct',",
    "    fulfillment_fields:fields",
    "  };",
    "  var name=document.getElementById('customer_name').value.trim();",
    "  var contact=document.getElementById('contact').value.trim();",
    "  var reqText=document.getElementById('requested_text').value.trim();",
    "  var note=document.getElementById('note').value.trim();",
    `  if(!name||!contact||!reqText){errorEl.textContent=${jsStr(t.fillRequired)};return;}`,
    `  if(name.length>20||/[\\u0000-\\u001F\\u007F-\\u009F]/.test(name)){errorEl.textContent=${jsStr(t.invalidName)};return;}`,
    `  if(!/^1[3-9]\\d{9}$/.test(contact)){errorEl.textContent=${jsStr(t.invalidContact)};return;}`,
    `  if(!/^([01]\\d|2[0-3]):[0-5]\\d$/.test(reqText)){errorEl.textContent=${jsStr(t.invalidTime)};return;}`,
    "  body.customer_name=name;",
    "  body.contact=contact;",
    "  body.requested_text=reqText;",
    "  if(note){body.note=note;}",
    // M2.10 — Turnstile: read the token the widget injected (the hidden
    // input cf-turnstile-response, or the explicit API as a fallback).
    // Without a token there is no point sending the order — the server
    // would 400 it. Tokens are single-use, so the widget is reset
    // after every submit attempt (success or failure).
    "  var turnstileToken='';",
    "  var turnstileInput=document.querySelector('input[name=\"cf-turnstile-response\"]');",
    "  if(turnstileInput){turnstileToken=turnstileInput.value;}",
    "  if(!turnstileToken&&window.turnstile&&window.turnstile.getResponse){try{turnstileToken=window.turnstile.getResponse()||'';}catch(e){turnstileToken='';}}",
    `  if(!turnstileToken){errorEl.textContent=${jsStr(t.turnstileRequired)};return;}`,
    "  body.turnstileToken=turnstileToken;",
    `  checkoutBtn.disabled=true;checkoutBtn.textContent=${jsStr(t.submitting)};`,
    "  fetch('/api/orders',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})",
    "    .then(function(res){return res.json().then(function(data){return {status:res.status,data:data};});})",
    "    .then(function(out){",
    "      if(window.turnstile&&window.turnstile.reset){try{window.turnstile.reset();}catch(e){}}",
    "      if(out.status===201||out.status===200){window.location.href=out.data.lookup_url;return;}",
    `      if(out.status===429){errorEl.textContent=${jsStr(t.busy)};}`,
    `      else if(out.data&&out.data.error==='TURNSTILE_REQUIRED'){errorEl.textContent=${jsStr(t.turnstileRequired)};}`,
    `      else if(out.data&&out.data.error==='TURNSTILE_FAILED'){errorEl.textContent=${jsStr(t.turnstileFailed)};}`,
    `      else if(out.data&&out.data.error==='TURNSTILE_UNAVAILABLE'){errorEl.textContent=${jsStr(t.turnstileUnavailable)};}`,
    `      else{errorEl.textContent=(out.data&&out.data.message)||${jsStr(t.orderFailed)};}`,
    `      checkoutBtn.disabled=false;checkoutBtn.textContent=${jsStr(t.submitOrder)};`,
    "    })",
    `    .catch(function(){if(window.turnstile&&window.turnstile.reset){try{window.turnstile.reset();}catch(e){}}errorEl.textContent=${jsStr(t.networkError)};checkoutBtn.disabled=false;checkoutBtn.textContent=${jsStr(t.submitOrder)};});`,
    "});",
    "renderCart();",
    "})();",
  ].join("\n");
  return `<script>${js}</script>`;
}

/** Turnstile widget loader (M2.10): Cloudflare's script, async + defer,
 *  placed at the end of <body> via pageShell's extraBody — after the
 *  checkout form, so the widget div already exists when it runs.
 *  (Page scripts must never go through extraHead: M2.1.2 — inline
 *  scripts there ran before <body> existed and no handlers attached.) */
function turnstileScriptHtml(): string {
  return '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>';
}

/** Compact order page (`/order`, M2.3): menu + cart + checkout only.
 *  `lang` selects the rendered language (M2.2, ?lang=en). The
 *  storefront intro/team live on the showcase page (`/`) now; this page
 *  is the only place ordering happens. */
export function renderOrderPage(
  config: ShopConfig,
  products: readonly DisplayProduct[],
  opts: { lang?: Lang; lines?: readonly DisplayProductLine[] },
): string {
  const lang: Lang = opts.lang ?? "zh";
  const t = ui(lang);
  const sectionsList = groupByLine(products, opts.lines ?? []);
  const hasLineSections = sectionsList.some((sec) => sec.line !== null);
  const menuJson = JSON.stringify(
    Object.fromEntries(
      products.map((p) => [
        p.product_id,
        {
          name: p.name,
          name_en: p.name_en,
          price_amount: p.price_amount,
          // Per-option price deltas keyed "group:option" so the cart
          // can total paid options exactly as the server prices them
          // (2026-12-24 audit).
          option_deltas: Object.fromEntries(
            p.option_groups.flatMap((g) =>
              g.options.map((o) => [`${g.id}:${o.id}`, o.price_delta]),
            ),
          ),
        },
      ]),
    ),
  ).replace(/</g, "\\u003c");
  const modeLabel = (mode: string): string =>
    lang === "en"
      ? (FULFILLMENT_MODE_LABELS_EN[mode] ?? FULFILLMENT_MODE_LABELS[mode] ?? mode)
      : (FULFILLMENT_MODE_LABELS[mode] ?? mode);
  const modeRadios = config.fulfillmentModes
    .map(
      (mode, i) =>
        `<label><input type="radio" name="fulfillment_mode" value="${esc(mode)}"${i === 0 ? " checked" : ""}> ${esc(modeLabel(mode))}</label>`,
    )
    .join("");
  const sections = sectionsList
    .map(
      (g) =>
        sectionHeaderHtml(config, g, lang, hasLineSections) +
        g.products.map((p) => productCardHtml(config, p, lang)).join(""),
    )
    .join("");
  const brandName = lang === "en" && config.brandNameEn ? config.brandNameEn : config.brandName;
  const body =
    `<a class="lang-toggle" href="${esc(toggleHref("/order", lang))}">${esc(t.toggleLabel)}</a>` +
    `<header class="hero"><h1>${esc(brandName)}</h1></header>` +
    "<main>" +
    (products.length === 0
      ? `<p class="center muted">${esc(t.menuPreparing)}</p>`
      : sections) +
    `<section class="card"><h3>${esc(t.checkoutTitle)}</h3><form class="checkout" id="checkout-form">` +
    `<div class="radio-row">${modeRadios}</div>` +
    // Desk number only exists for deliver_to_desk; when that mode is
    // disabled the field — and its desk-delivery placeholder — must not
    // render at all.
    (config.fulfillmentModes.includes("deliver_to_desk")
      ? `<div id="desk-field" style="display:none"><label for="desk_no">${esc(t.deskLabel)}</label><input type="text" id="desk_no" maxlength="100" placeholder="${esc(t.deskPlaceholder)}"></div>`
      : "") +
    `<label for="customer_name">${esc(t.nameLabel)} <span class="req">*</span></label><input type="text" id="customer_name" maxlength="20" placeholder="${esc(t.namePlaceholder)}" required>` +
    `<label for="contact">${esc(t.contactLabel)} <span class="req">*</span></label><input type="tel" id="contact" maxlength="11" inputmode="numeric" pattern="1[3-9][0-9]{9}" placeholder="${esc(t.contactPlaceholder)}" required>` +
    `<label for="requested_text">${esc(t.timeLabel)} <span class="req">*</span></label><input type="time" id="requested_text" required>` +
    `<label for="note">${esc(t.orderNoteLabel)}</label><textarea id="note" maxlength="500"></textarea>` +
    // M2.10: Turnstile widget (Managed mode is the default — no
    // data-theme/data-size needed). The widget injects the hidden
    // cf-turnstile-response input the submit handler reads.
    `<div class="cf-turnstile" data-sitekey="${esc(TURNSTILE_SITE_KEY)}"></div>` +
    `<div id="order-error" role="alert"></div>` +
    `</form></section></main>` +
    `<div id="cart"><div id="cart-lines"></div><div class="total" id="cart-total"></div>` +
    `<button type="submit" form="checkout-form" class="checkout-btn" id="checkout-btn" disabled>${esc(t.submitOrder)}</button></div>` +
    `<script type="application/json" id="menu-data">${menuJson}</script>` +
    orderScriptHtml(config, lang);
  return pageShell(config, t.orderTitle, body, "", turnstileScriptHtml(), lang);
}

export function renderLookupPage(
  config: ShopConfig,
  order: OrderRow,
  opts: { autoRefresh: boolean },
): string {
  const statusLabel = ORDER_STATUS_LABELS[order.order_status] ?? order.order_status;
  const items = order.items
    .map((item) => {
      const opts = safeJsonArray<Record<string, { label: string }>>(item.options_snapshot, {});
      const labels = Object.values(opts)
        .map((o) => o.label)
        .join(" · ");
      return (
        `<div class="item"><div>${esc(item.name_snapshot)} × ${item.qty} · ${esc(formatAmount(item.price_amount_snapshot * item.qty, order.currency_unit, order.minor_unit))}</div>` +
        (labels ? `<div class="opts">${esc(labels)}</div>` : "") +
        (item.note ? `<div class="opts">备注：${esc(item.note)}</div>` : "") +
        `</div>`
      );
    })
    .join("");
  const created = new Date(order.created_at).toLocaleString("zh-CN", { timeZone: config.timezone });
  const refresh = opts.autoRefresh
    ? '<meta http-equiv="refresh" content="30">'
    : "";
  const body =
    heroHtml(config, "zh") +
    "<main><section class=\"card\">" +
    `<div class="pickup">${esc(order.pickup_no)}</div>` +
    `<div class="status${order.order_status === "cancelled" ? " cancelled" : ""}">${esc(statusLabel)}</div>` +
    `<p class="kv center">${esc(FULFILLMENT_MODE_LABELS[order.fulfillment_mode] ?? order.fulfillment_mode)}` +
    (order.requested_text ? ` · ${esc(order.requested_text)}` : "") +
    `</p>` +
    `<p class="kv center">下单时间：${esc(created)}</p>` +
    items +
    `<p class="total" style="font-weight:700">合计 ${esc(formatAmount(order.total_amount, order.currency_unit, order.minor_unit))}</p>` +
    (order.note ? `<p class="kv">整单备注：${esc(order.note)}</p>` : "") +
    payBlockHtml(config, order) +
    `<p class="center"><a href="/order">再来一单</a></p>` +
    `</section></main>`;
  return pageShell(config, `取餐号 ${order.pickup_no}`, body, refresh);
}

/** Payment block on the order lookup page (L2, DESIGN.md §8).
 *  L1 keeps the old "到店付" line. L2 shows the merchant code(s) the
 *  shop has set, the amount and the pickup number, so the customer can
 *  scan to pay; the shop confirms the payment in /admin. When no code
 *  is set yet, an in-store scan note replaces the QR — never a broken
 *  image. A confirmed / refunded order states that plainly instead. */
function payBlockHtml(config: ShopConfig, order: OrderRow): string {
  const amount = formatAmount(order.total_amount, order.currency_unit, order.minor_unit);
  // Terminal non-payable states never show a payment code
  // (2026-12-24 audit): a cancelled order soliciting scan payment
  // invites paying for an order that will not be fulfilled.
  if (order.order_status === "cancelled") {
    return `<p class="kv">订单已取消，无需付款。</p>`;
  }
  if (order.pay_level !== 2) {
    return `<p class="kv">到店付（取餐时柜台结算）</p>`;
  }
  if (order.pay_status === "confirmed") {
    return `<p class="kv">支付已确认（商户收款码）</p>`;
  }
  if (order.pay_status === "refunded") {
    return `<p class="kv">已退款（商户收款码）</p>`;
  }
  if (order.order_status === "completed") {
    return `<p class="kv">订单已完成，无需再付款。</p>`;
  }
  const codes: { key: string; label: string }[] = [];
  if (config.payQrWechatImageKey) codes.push({ key: config.payQrWechatImageKey, label: "微信" });
  if (config.payQrAlipayImageKey) codes.push({ key: config.payQrAlipayImageKey, label: "支付宝" });
  if (codes.length === 0) {
    return (
      `<p class="kv">请到店扫码付款：金额 ${esc(amount)}，取餐号 ${esc(order.pickup_no)}</p>` +
      `<p class="kv muted">付款后请等待店家确认。</p>`
    );
  }
  const imgs = codes
    .map(
      (c) =>
        `<div class="pay-qr"><img src="/assets/${esc(c.key)}" alt="${esc(c.label)}商户收款码"><span>${esc(c.label)}扫码付款</span></div>`,
    )
    .join("");
  return (
    `<div class="pay-block"><p class="kv">扫码付款：金额 ${esc(amount)}，取餐号 ${esc(order.pickup_no)}</p>` +
    `<div class="pay-qrs">${imgs}</div>` +
    `<p class="kv muted">付款后请等待店家确认，确认后开始制作。</p></div>`
  );
}

export function renderErrorPage(config: ShopConfig, status: number, message: string): string {
  const body =
    `<header class="hero"><h1>${esc(config.brandName)}</h1></header>` +
    `<main><section class="card center"><h3>${status}</h3><p>${esc(message)}</p>` +
    `<p><a href="/">回首页</a></p></section></main>`;
  return pageShell(config, String(status), body);
}

/** Text announcement page (/news/:slug, 0008) in the site chrome.
 *  The body is plain text: blank lines split paragraphs, single
 *  newlines become <br>, and everything is escaped — announcement
 *  bodies can never inject markup (rich pages are the HTML kind,
 *  served verbatim under a sandbox CSP instead). English title/body
 *  fall back to the Chinese text. */
export function renderAnnouncementPage(
  config: ShopConfig,
  announcement: AnnouncementRow,
  lang: Lang = "zh",
): string {
  const t = ui(lang);
  const title = lang === "en" ? (announcement.title_en ?? announcement.title) : announcement.title;
  const text = lang === "en" ? (announcement.body_en ?? announcement.body) : announcement.body;
  const paragraphs = (text ?? "")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  const backHref = lang === "en" ? "/?lang=en" : "/";
  const body =
    heroHtml(config, lang) +
    `<a class="lang-toggle" href="${esc(toggleHref(`/news/${announcement.slug}`, lang))}">${esc(t.toggleLabel)}</a>` +
    `<main><section class="card article">` +
    `<h2>${esc(title)}` +
    (announcement.pinned === 1 ? `<span class="news-pin">${esc(t.newsPinned)}</span>` : "") +
    `</h2><p class="news-meta">${esc(announcement.publish_date)}</p>` +
    (announcement.cover_image_key
      ? `<img class="cover" src="/assets/${esc(announcement.cover_image_key)}" alt="${esc(title)}">`
      : "") +
    paragraphs +
    `<p><a href="${esc(backHref)}">${esc(t.newsBack)}</a></p>` +
    `</section></main>`;
  return pageShell(config, title, body, "", "", lang);
}
