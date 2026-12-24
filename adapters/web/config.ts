// Shop configuration (DESIGN.md §2.2).
// Everything shop-specific lives in the D1 settings table (written by the
// install wizard / /admin, never in code). This module loads those keys and
// fills in the framework's neutral defaults when a key is missing, so a
// fresh deployment with an empty settings table still serves a working
// (unbranded) shop. No single shop's identity appears here.

import type { ShopDb } from "./db.ts";
import type { ShopLimits } from "./index.ts";

/** One public team member (M2.2; multi-role since M2.5): name as given,
 *  roles in both languages, in display order. An optional link wraps
 *  the name (M2.6) and an optional referral code is shown under the
 *  roles; both are absent for every member except Muse. */
export interface TeamMember {
  name: string;
  roles: string[];
  rolesEn: string[];
  link?: string | undefined;
  referralCode?: string | undefined;
}

/** AI long-answer configuration (M6, DESIGN.md §9). All keys live in the
 *  settings table (`ai.*`) and are optional — the defaults below apply
 *  when a key is absent, so a fresh deployment works with no AI setup
 *  beyond the Workers AI binding in wrangler.toml. */
export interface AiConfig {
  /** Kill switch: when false, long questions get a polite "paused" reply
   *  instead of queueing (settings `ai.enabled`, "1" = on). */
  enabled: boolean;
  /** Provider id (settings `ai.provider`). M6 only ships "workers-ai";
   *  a future OpenAI-compatible provider slots in beside it. */
  provider: string;
  /** Primary text model (settings `ai.text_model`). */
  textModel: string;
  /** Fallback text model, tried once when the primary fails
   *  (settings `ai.fallback_model`). */
  fallbackModel: string;
  /** System-prompt template (settings `ai.system_prompt`); rendered
   *  with {{brand_name}} and {{menu}} — never a hardcoded shop name. */
  systemPrompt: string;
  /** Per-sender AI answers per shop-local day (settings
   *  `ai.per_sender_daily_cap`). */
  perSenderDailyCap: number;
  /** AI answers per shop-local day across all senders (settings
   *  `ai.daily_cap`). */
  dailyCap: number;
  /** User-initiated retries allowed per failed answer (settings
   *  `ai.max_retries_per_answer`). */
  maxRetriesPerAnswer: number;
}

/** Neutral system-prompt template (DESIGN.md §2.2, §9): the shop's name
 *  and menu are rendered in at call time — this text names no shop. */
export const DEFAULT_AI_SYSTEM_PROMPT =
  "You are the customer-service assistant of {{brand_name}}. " +
  "Answer the customer's question concisely and helpfully, in the customer's language. " +
  "Use the menu below when the question is about products or prices — never invent a price, " +
  "a product, or availability that is not listed. If you do not know the answer, say so honestly instead of guessing.\n\n" +
  "Menu:\n{{menu}}";

export const DEFAULT_AI_CONFIG: AiConfig = {
  enabled: true,
  provider: "workers-ai",
  textModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  fallbackModel: "@cf/mistralai/mistral-small-3.1-24b-instruct",
  systemPrompt: DEFAULT_AI_SYSTEM_PROMPT,
  perSenderDailyCap: 10,
  dailyCap: 100,
  maxRetriesPerAnswer: 2,
};

export interface ShopConfig {
  brandName: string;
  brandNameEn: string;
  shortName: string;
  slogan: string;
  sloganEn: string;
  story: string;
  storyEn: string;
  tagline: string;
  taglineEn: string;
  /** Homepage editorial headline (brand.headline / brand.headline_en,
   *  2026-12-16); "\n" splits display lines, "" = fall back to tagline. */
  headline: string;
  headlineEn: string;
  /** Café-intro paragraphs (brand.intro / brand.intro_en, "\n\n"-separated). */
  intro: string;
  introEn: string;
  /** Hero image key under /assets/* (brand.hero_image_key, M2.3); "" = no hero. */
  heroImageKey: string;
  /** Desktop (landscape) hero image key under /assets/* (brand.hero_image_key_desktop, M2.12); "" = reuse the portrait hero. */
  heroImageKeyDesktop: string;
  /** WeChat Official Account QR image key under /assets/*
   *  (brand.wechat_qr_image_key, M8); "" = no QR block on the homepage. */
  wechatQrImageKey: string;
  /** Payment level (DESIGN.md §8): 1 = L1 pay in store, 2 = L2
   *  merchant payment code + shop confirmation. From settings
   *  `pay.level`; anything other than 2 means 1, so a fresh
   *  deployment and every existing shop stay on L1 until the owner
   *  flips it. */
  payLevel: number;
  /** Merchant payment-code image keys under /assets/* (L2):
   *  brand.pay_qr_wechat_image_key (WeChat Pay merchant code) and
   *  brand.pay_qr_alipay_image_key (Alipay merchant code); "" = not
   *  set. The owner uploads the code image(s) and pastes the key(s)
   *  in /admin settings; until set, the order page shows no QR. */
  payQrWechatImageKey: string;
  payQrAlipayImageKey: string;
  /** "萃取魔法" view title/text/image (brand.magic_* keys, M2.7); "" = unset. */
  magicTitle: string;
  magicText: string;
  magicTitleEn: string;
  magicTextEn: string;
  magicImageKey: string;
  /** Second device on the magic view (brand.magic2_* keys, 2026-12-23). */
  magic2Title: string;
  magic2Text: string;
  magic2TitleEn: string;
  magic2TextEn: string;
  magic2ImageKey: string;
  /** Public team list, in display order (brand.team, M2.2). */
  team: TeamMember[];
  /** Series id -> English series name (menu.series_en, M2.2). */
  seriesNamesEn: Record<string, string>;
  address: string;
  addressEn: string;
  openingHours: string;
  /** Enforce openingHours on order intake (settings
   *  `shop.enforce_opening_hours` = "1", 2026-12-24 audit). Unset =
   *  not enforced, so existing shops keep accepting orders at any
   *  hour until the owner opts in; new installs seed "1". */
  enforceOpeningHours: boolean;
  contact: string;
  contactEn: string;
  pickupNote: string;
  pickupNoteEn: string;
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
  /** AI long-answer configuration (M6, DESIGN.md §9). */
  ai: AiConfig;
}

/** Generic fulfilment-mode labels (framework UI copy, not shop identity). */
export const FULFILLMENT_MODE_LABELS: Readonly<Record<string, string>> = {
  pickup: "到店自取",
  deliver_to_desk: "送餐到工位",
  dine_in: "堂食",
};

/** English fulfilment-mode labels (M2.2). */
export const FULFILLMENT_MODE_LABELS_EN: Readonly<Record<string, string>> = {
  pickup: "Pickup in store",
  deliver_to_desk: "Delivery to desk",
  dine_in: "Dine in",
};

/** Field labels for the desk-delivery fulfilment fields (generic). */
export const DESK_FIELD_LABEL = "工位 / 房间号";

export const DEFAULT_CONFIG: ShopConfig = {
  brandName: "我的咖啡店",
  brandNameEn: "My Coffee Shop",
  shortName: "",
  slogan: "",
  sloganEn: "",
  story: "",
  storyEn: "",
  tagline: "",
  taglineEn: "",
  headline: "",
  headlineEn: "",
  intro: "",
  introEn: "",
  heroImageKey: "",
  heroImageKeyDesktop: "",
  wechatQrImageKey: "",
  payLevel: 1,
  payQrWechatImageKey: "",
  payQrAlipayImageKey: "",
  magicTitle: "",
  magicText: "",
  magicTitleEn: "",
  magicTextEn: "",
  magicImageKey: "",
  magic2Title: "",
  magic2Text: "",
  magic2TitleEn: "",
  magic2TextEn: "",
  magic2ImageKey: "",
  team: [],
  seriesNamesEn: {},
  address: "",
  addressEn: "",
  openingHours: "",
  enforceOpeningHours: false,
  contact: "",
  contactEn: "",
  pickupNote: "到店自取",
  pickupNoteEn: "Pickup in store",
  timezone: "Asia/Shanghai",
  locale: "zh-CN",
  currencyUnit: "CNY",
  minorUnit: 100,
  fulfillmentModes: ["pickup"],
  limits: {},
  paused: false,
  publicBaseUrl: "",
  ai: { ...DEFAULT_AI_CONFIG },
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

/** Parses the brand.team settings JSON; malformed entries are dropped.
 *  M2.5: members carry roles/roles_en arrays. A legacy single
 *  role/role_en string (pre-M2.5 seed) is accepted as a one-role list,
 *  so the new code still renders if it deploys before the seed is
 *  re-applied. */
function parseTeam(raw: string | null): TeamMember[] {
  if (raw === null || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: TeamMember[] = [];
    for (const m of parsed as Record<string, unknown>[]) {
      if (typeof m !== "object" || m === null) continue;
      const name = m["name"];
      if (typeof name !== "string" || name === "") continue;
      const asRoles = (v: unknown): string[] | null =>
        Array.isArray(v) && v.length > 0 && v.every((r) => typeof r === "string" && r !== "")
          ? (v as string[])
          : null;
      // New shape first, legacy single-role string as fallback.
      const roles =
        asRoles(m["roles"]) ??
        (typeof m["role"] === "string" && m["role"] !== "" ? [m["role"]] : null);
      if (roles === null) continue;
      const rolesEn =
        asRoles(m["roles_en"]) ??
        (typeof m["role_en"] === "string" && m["role_en"] !== "" ? [m["role_en"]] : roles);
      // M2.6: optional link + referral code (Muse only). A link must be
      // an https URL; anything else is dropped rather than rendered.
      const link =
        typeof m["link"] === "string" && m["link"].startsWith("https://") ? m["link"] : undefined;
      const referralCode =
        typeof m["referral_code"] === "string" && m["referral_code"] !== ""
          ? m["referral_code"]
          : undefined;
      out.push({ name, roles, rolesEn, link, referralCode });
    }
    return out;
  } catch {
    return [];
  }
}

/** Parses a string->string JSON map; invalid JSON degrades to empty. */
function parseStringMap(raw: string | null): Record<string, string> {
  if (raw === null || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v !== "") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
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
    sloganEn: pick("brand.slogan_en") ?? "",
    story: pick("brand.story") ?? "",
    storyEn: pick("brand.story_en") ?? "",
    tagline: pick("brand.tagline") ?? "",
    taglineEn: pick("brand.tagline_en") ?? "",
    headline: pick("brand.headline") ?? "",
    headlineEn: pick("brand.headline_en") ?? "",
    intro: pick("brand.intro") ?? "",
    introEn: pick("brand.intro_en") ?? "",
    heroImageKey: pick("brand.hero_image_key") ?? "",
    heroImageKeyDesktop: pick("brand.hero_image_key_desktop") ?? "",
    wechatQrImageKey: pick("brand.wechat_qr_image_key") ?? "",
    // L2 (DESIGN.md §8): only an explicit "2" enables merchant-code
    // payment; any other value (including a missing key) means L1.
    payLevel: pick("pay.level") === "2" ? 2 : 1,
    payQrWechatImageKey: pick("brand.pay_qr_wechat_image_key") ?? "",
    payQrAlipayImageKey: pick("brand.pay_qr_alipay_image_key") ?? "",
    magicTitle: pick("brand.magic_title") ?? "",
    magicText: pick("brand.magic_text") ?? "",
    magicTitleEn: pick("brand.magic_title_en") ?? "",
    magicTextEn: pick("brand.magic_text_en") ?? "",
    magicImageKey: pick("brand.magic_image_key") ?? "",
    magic2Title: pick("brand.magic2_title") ?? "",
    magic2Text: pick("brand.magic2_text") ?? "",
    magic2TitleEn: pick("brand.magic2_title_en") ?? "",
    magic2TextEn: pick("brand.magic2_text_en") ?? "",
    magic2ImageKey: pick("brand.magic2_image_key") ?? "",
    team: parseTeam(pick("brand.team")),
    seriesNamesEn: parseStringMap(pick("menu.series_en")),
    address: pick("shop.address") ?? "",
    addressEn: pick("shop.address_en") ?? "",
    openingHours: pick("shop.opening_hours") ?? "",
    enforceOpeningHours: pick("shop.enforce_opening_hours") === "1",
    contact: pick("shop.contact") ?? "",
    contactEn: pick("shop.contact_en") ?? "",
    pickupNote: pick("shop.pickup_note") ?? DEFAULT_CONFIG.pickupNote,
    pickupNoteEn: pick("shop.pickup_note_en") ?? DEFAULT_CONFIG.pickupNoteEn,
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
    ai: {
      enabled: pick("ai.enabled") !== "0",
      provider: pick("ai.provider") ?? DEFAULT_AI_CONFIG.provider,
      textModel: pick("ai.text_model") ?? DEFAULT_AI_CONFIG.textModel,
      fallbackModel: pick("ai.fallback_model") ?? DEFAULT_AI_CONFIG.fallbackModel,
      systemPrompt: pick("ai.system_prompt") ?? DEFAULT_AI_CONFIG.systemPrompt,
      perSenderDailyCap:
        parsePositiveInt(pick("ai.per_sender_daily_cap")) ?? DEFAULT_AI_CONFIG.perSenderDailyCap,
      dailyCap: parsePositiveInt(pick("ai.daily_cap")) ?? DEFAULT_AI_CONFIG.dailyCap,
      maxRetriesPerAnswer:
        parsePositiveInt(pick("ai.max_retries_per_answer")) ?? DEFAULT_AI_CONFIG.maxRetriesPerAnswer,
    },
  };
}

/** Parses an opening-hours range like "9:00-17:00" (also "09:00–17:00"
 *  with an en dash, spaces tolerated) into minutes-from-midnight
 *  [open, close]. Returns null when the text is not such a range —
 *  callers must then NOT enforce (fail open, 2026-12-24 audit): a
 *  free-text display string must never lock a shop out of orders.
 *  A close at or before open means the range wraps past midnight
 *  (e.g. "18:00-02:00"); equal open/close means open around the clock. */
export function parseOpeningHours(raw: string): { openMin: number; closeMin: number } | null {
  const m = /^\s*(\d{1,2}):([0-5]\d)\s*[-–—~]\s*(\d{1,2}):([0-5]\d)\s*$/.exec(raw);
  if (!m) return null;
  const openH = Number(m[1]);
  const closeH = Number(m[3]);
  if (openH > 23 || closeH > 24) return null;
  if (closeH === 24 && Number(m[4]) !== 0) return null;
  return { openMin: openH * 60 + Number(m[2]), closeMin: closeH * 60 + Number(m[4]) };
}

/** True when `nowMs` falls inside the shop's opening hours in its own
 *  timezone. Unparseable hours return true (fail open — see
 *  parseOpeningHours); enforcement itself is gated by
 *  ShopConfig.enforceOpeningHours at the call site. */
export function isWithinOpeningHours(
  openingHours: string,
  timeZone: string,
  nowMs: number,
): boolean {
  const range = parseOpeningHours(openingHours);
  if (!range) return true;
  const { openMin, closeMin } = range;
  if (openMin === closeMin) return true;
  let localMin: number;
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(nowMs));
    const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
    const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
    localMin = hour * 60 + minute;
  } catch {
    return true; // Unknown timezone in settings: fail open, never lock out.
  }
  if (closeMin > openMin) return localMin >= openMin && localMin < closeMin;
  // Overnight range (close wraps past midnight).
  return localMin >= openMin || localMin < closeMin;
}

/** Formats an integer minor-unit amount for display (e.g. 1800 -> "¥18.00"). */
export function formatAmount(amount: number, currencyUnit: string, minorUnit: number): string {
  const value = amount / minorUnit;
  const symbol = currencyUnit === "CNY" ? "¥" : `${currencyUnit} `;
  return `${symbol}${value.toFixed(2)}`;
}
