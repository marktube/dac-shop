// Canned dry-run inputs (M8). This module has no side effects, so
// tests can import it — cli/src/index.ts runs the CLI on import and
// must never be imported by a test.

/** 40-char placeholder token for --dry-run --non-interactive runs.
 *  It is only ever sent to the in-memory mock, never to Cloudflare.
 *  Must satisfy isValidCfToken (40 chars, [A-Za-z0-9_-]). */
export const DRY_RUN_TOKEN = "dryrun0000000000000000000000000000000000";

/** Canned answers that walk the whole wizard on its defaults (used
 *  by --dry-run --non-interactive and by the M8 dry-run test). */
export const DEFAULT_DRY_RUN_ANSWERS: string[] = [
  "", // 店名 -> 我的咖啡店
  "", // 店名（英文） -> My Coffee Shop
  "shop.example.com", // 域名
  "", // 价格单位 -> CNY
  "", // 取餐方式 -> pickup
  "", // 时区 -> Asia/Shanghai
  "1", // 存储 -> R2
  "y", // 接公众号
  "wx0000000000000000", // AppID
  "A".repeat(43), // EncodingAESKey
  "1", // AI -> Workers AI
];
