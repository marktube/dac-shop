// New-order alerts via a WeCom group webhook (DESIGN.md §9.2).
// The webhook URL is an optional Worker Secret (WECOM_WEBHOOK_URL); when
// it is unset the outbox rows stay pending and /admin polling is the alert
// path (see docs/M3-NOTES.md). Messages carry only what the floor needs
// to make and hand over the order — pickup number, items, total,
// fulfilment mode, requested time, desk number and customer name for desk
// delivery. No phone/contact details and no tokens are ever sent.
// The fetch implementation is injectable so tests can stub it.

import { formatAmount, FULFILLMENT_MODE_LABELS} from "../web/config.ts";
import type { OrderRow, ShopDb} from "../web/db.ts";

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** WeCom group-robot text limit is 2048 UTF-8 bytes; stay under it
 *  (2026-12-24 audit: an oversized alert was rejected forever and
 *  head-of-line blocked the oldest-first outbox). */
export const MAX_WECOM_TEXT_BYTES = 2040;

/** Delivery attempts before an outbox row is marked failed so later
 *  rows can progress (2026-12-24 audit). */
export const MAX_OUTBOX_ATTEMPTS = 10;

/** Truncates text to at most `maxBytes` UTF-8 bytes on a character
 *  boundary, appending an ellipsis when anything was cut. */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  const ellipsis = "…";
  const budget = maxBytes - encoder.encode(ellipsis).length;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const n = encoder.encode(ch).length;
    if (bytes + n > budget) break;
    out += ch;
    bytes += n;
  }
  return out + ellipsis;
}

export interface WecomResult {
ok: boolean;
errcode?: number;
error?: string;
}

/** Posts a plain-text message to a WeCom group webhook. */
export async function sendWecomText(
webhookUrl: string,
text: string,
fetchFn: FetchFn = fetch,
): Promise<WecomResult> {
let res: Response;
try {
res = await fetchFn(webhookUrl, {
method: "POST",
headers: { "content-type": "application/json"},
body: JSON.stringify({ msgtype: "text", text: { content: truncateUtf8Bytes(text, MAX_WECOM_TEXT_BYTES)}}),
});
} catch (e) {
return { ok: false, error: e instanceof Error? e.message: String(e)};
}
if (!res.ok) return { ok: false, error: `HTTP ${res.status}`};
let data: Record<string, unknown>;
try {
data = (await res.json()) as Record<string, unknown>;
} catch {
return { ok: false, error: "invalid JSON from WeCom"};
}
const errcode = typeof data.errcode === "number"? data.errcode: -1;
if (errcode!== 0) {
return { ok: false, errcode, error: String(data.errmsg?? "WeCom error")};
}
return { ok: true, errcode: 0};
}

/** One-line summary of an order's items (names + quantities + option labels). */
export function orderAlertText(order: OrderRow): string {
const lines = order.items.map((item) => {
let labels = "";
try {
const opts = JSON.parse(item.options_snapshot) as Record<string, { label: string}>;
labels = Object.values(opts)
.map((o) => o.label)
.join(" / ");
} catch {
// A malformed snapshot degrades to no labels.
}
const note = item.note? `（${item.note}）`: "";
return `${item.name_snapshot} × ${item.qty}${labels? `（${labels}）`: ""}${note}`;
});
const fulfilment = FULFILLMENT_MODE_LABELS[order.fulfillment_mode]?? order.fulfillment_mode;
const parts = [`取餐号 ${order.pickup_no} · ${formatAmount(order.total_amount, order.currency_unit, order.minor_unit)}`];
parts.push(...lines);
let meta = fulfilment;
const fields = (() => {
try {
return JSON.parse(order.fulfillment_fields?? "null") as Record<string, string> | null;
} catch {
return null;
}
})();
if (fields?.desk_no) meta += ` · 工位 ${fields.desk_no}`;
if (order.requested_text) meta += ` · ${order.requested_text}`;
parts.push(meta);
if (order.customer_name) parts.push(`称呼：${order.customer_name}`);
if (order.note) parts.push(`整单备注：${order.note}`);
return parts.join("\n");
}

export interface DeliverSummary {
attempted: number;
sent: number;
failed: number;
skipped: string | null;
}

/** Sends pending outbox rows (limit at a time). Rows for orders that no
* longer exist are marked failed (nothing to retry for). A failed send
* stays pending with attempts + 1 so the next sweep retries it, until
* MAX_OUTBOX_ATTEMPTS, when the row is marked failed so a poison row
* cannot head-of-line block later alerts (2026-12-24 audit). */
export async function deliverPendingAlerts(
db: ShopDb,
opts: { webhookUrl?: string | undefined; fetchFn?: FetchFn | undefined; limit?: number | undefined},
): Promise<DeliverSummary> {
if (!opts.webhookUrl) {
return { attempted: 0, sent: 0, failed: 0, skipped: "no-webhook"};
}
const fetchFn = opts.fetchFn?? fetch;
const pending = await db.listPendingOutbox(opts.limit?? 10);
let sent = 0;
let failed = 0;
for (const row of pending) {
const order = await db.getOrderByUuid(row.order_uuid);
if (!order) {
await db.markOutbox(row.id, "failed", row.attempts + 1);
failed += 1;
continue;
}
const result = await sendWecomText(opts.webhookUrl, orderAlertText(order), fetchFn);
if (result.ok) {
await db.markOutbox(row.id, "sent", row.attempts + 1);
sent += 1;
} else {
const attempts = row.attempts + 1;
await db.markOutbox(row.id, attempts >= MAX_OUTBOX_ATTEMPTS? "failed": "pending", attempts);
failed += 1;
}
}
return { attempted: pending.length, sent, failed, skipped: null};
}
