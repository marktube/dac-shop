// Editable brand / shop fields on the /admin settings page (M8,
// DESIGN.md §2.2). One list drives both the settings form
// (admin-render.ts) and the server-side validation (admin.ts), so the
// two can never drift apart. These are all plain display strings that
// live in the D1 settings table — changing them needs no redeploy.
// Deliberately NOT here: price.unit / price.minor_unit (money config,
// set by the install wizard's seed) and shop.timezone (changes how
// every stored timestamp renders — a deployment-time choice, not a
// brand edit). Team members are edited through the seed, not this form.

export interface BrandSettingsField {
  /** Settings-table key, e.g. "brand.name". */
  key: string;
  /** Form label (Chinese; the admin page is Chinese-only). */
  label: string;
  /** Max characters after trimming; longer input is rejected (400). */
  maxLength: number;
  /** Rendered as a <textarea> instead of a one-line <input>. */
  multiline?: boolean;
  /** The value must be a storage key (no "..", no leading "/", no
   *  whitespace) — used for hero image keys. */
  imageKey?: boolean;
}

export const BRAND_SETTINGS_FIELDS: BrandSettingsField[] = [
  { key: "brand.name", label: "店名", maxLength: 50 },
  { key: "brand.name_en", label: "店名（英文）", maxLength: 100 },
  { key: "brand.slogan", label: "口号", maxLength: 200 },
  { key: "brand.slogan_en", label: "口号（英文）", maxLength: 200 },
  { key: "brand.story", label: "品牌故事", maxLength: 1000, multiline: true },
  { key: "brand.story_en", label: "品牌故事（英文）", maxLength: 1000, multiline: true },
  { key: "brand.tagline", label: "标语", maxLength: 200 },
  { key: "brand.tagline_en", label: "标语（英文）", maxLength: 200 },
  // Homepage editorial headline (2026-12-16 home redesign); a newline
  // in the value is a line break on the page, lines after the first
  // render in the accent colour. Empty = fall back to the tagline.
  { key: "brand.headline", label: "首页大标题（换行分行）", maxLength: 100, multiline: true },
  { key: "brand.headline_en", label: "首页大标题（英文，换行分行）", maxLength: 100, multiline: true },
  { key: "brand.intro", label: "关于我们介绍", maxLength: 2000, multiline: true },
  { key: "brand.intro_en", label: "关于我们介绍（英文）", maxLength: 2000, multiline: true },
  { key: "brand.hero_image_key", label: "关于我们主图 key", maxLength: 200, imageKey: true },
  {
    key: "brand.hero_image_key_desktop",
    label: "关于我们主图 key（桌面横版）",
    maxLength: 200,
    imageKey: true,
  },
  {
    key: "brand.wechat_qr_image_key",
    label: "公众号二维码图片 key",
    maxLength: 200,
    imageKey: true,
  },
  {
    key: "brand.pay_qr_wechat_image_key",
    label: "微信商户收款码图片 key（L2）",
    maxLength: 200,
    imageKey: true,
  },
  {
    key: "brand.pay_qr_alipay_image_key",
    label: "支付宝商户收款码图片 key（L2）",
    maxLength: 200,
    imageKey: true,
  },
  { key: "brand.magic_title", label: "萃取魔法·设备一标题", maxLength: 100 },
  { key: "brand.magic_title_en", label: "萃取魔法·设备一标题（英文）", maxLength: 100 },
  { key: "brand.magic_text", label: "萃取魔法·设备一说明", maxLength: 2000, multiline: true },
  { key: "brand.magic_text_en", label: "萃取魔法·设备一说明（英文）", maxLength: 2000, multiline: true },
  { key: "brand.magic_image_key", label: "萃取魔法·设备一图片 key", maxLength: 200, imageKey: true },
  { key: "brand.magic2_title", label: "萃取魔法·设备二标题", maxLength: 100 },
  { key: "brand.magic2_title_en", label: "萃取魔法·设备二标题（英文）", maxLength: 100 },
  { key: "brand.magic2_text", label: "萃取魔法·设备二说明", maxLength: 2000, multiline: true },
  { key: "brand.magic2_text_en", label: "萃取魔法·设备二说明（英文）", maxLength: 2000, multiline: true },
  { key: "brand.magic2_image_key", label: "萃取魔法·设备二图片 key", maxLength: 200, imageKey: true },
  { key: "shop.address", label: "地址", maxLength: 200 },
  { key: "shop.address_en", label: "地址（英文）", maxLength: 200 },
  { key: "shop.opening_hours", label: "营业时间", maxLength: 200 },
  { key: "shop.contact", label: "联系方式", maxLength: 100 },
  { key: "shop.contact_en", label: "联系方式（英文）", maxLength: 100 },
];

/** Storage-key shape: relative, no parent traversal, no whitespace. */
export function isImageKey(value: string): boolean {
  if (value === "" || value.length > 200) return false;
  if (value.startsWith("/") || value.includes("..") || /\s/.test(value)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value);
}

/** Validates one submitted brand-field value. Returns an error message
 *  (Chinese, shown on the settings page) or null when the value is
 *  fine. An empty value is allowed — it clears the field, and the
 *  shop falls back to the neutral default for that key. */
export function validateBrandFieldValue(field: BrandSettingsField, raw: unknown): string | null {
  if (typeof raw !== "string") return `${field.label}必须是字符串`;
  const value = raw.trim();
  if (value.length > field.maxLength) return `${field.label}最多 ${field.maxLength} 个字符`;
  if (field.imageKey && value !== "" && !isImageKey(value)) {
    return `${field.label}必须是存储 key（字母、数字、. _ - /，不能含 .. 或空格）`;
  }
  return null;
}
