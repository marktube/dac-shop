// Shop data layer (DESIGN.md §6.2).
// ShopDb is the only interface the web handlers talk to. Two implementations:
//   - D1ShopDb: the real one, over a D1 binding (Workers runtime).
//   - MemoryShopDb: an in-memory fake with the same semantics (same
//     uniqueness checks, same errors), used by tests.
// The D1 surface used here is a small structural interface (D1Like), so
// this file needs no Cloudflare types and stays testable under Node.
// Lookup tokens live 7 days ("a few days", DESIGN.md §6.1 — no exact
// number is specified there, so M2 fixes 7 days and documents it).

import { transitionOrder, type OrderStatus } from "../../core/order.ts";

export const LOOKUP_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Order statuses that count as "open" for peak limiting (§6.3). */
export const OPEN_ORDER_STATUSES: readonly string[] = ["created", "preparing", "ready"];

export class DbConflictError extends Error {
  readonly code = "DB_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "DbConflictError";
  }
}

/** Thrown by createOrder when a peak limit is already reached at
 *  insert time (2026-12-24 audit); the handler maps it to SHOP_BUSY. */
export class DbLimitError extends Error {
  readonly code = "DB_LIMIT";
  constructor(message: string) {
    super(message);
    this.name = "DbLimitError";
  }
}

/** Peak limits enforced atomically inside createOrder (2026-12-24
 *  audit). An absent limit means "no limit"; sinceMs is the start of
 *  the per-minute window. */
export interface CreateOrderLimits {
  maxOpenOrders?: number | undefined;
  maxOrdersPerMin?: number | undefined;
  sinceMs: number;
}

/** Thrown when a payment confirmation is impossible (already confirmed). */
export class PayStatusError extends Error {
  readonly code = "PAY_STATUS";
  constructor(message: string) {
    super(message);
    this.name = "PayStatusError";
  }
}

/** Thrown when a status move is blocked until payment is confirmed
 *  (M2.1 payment-first flow: created -> preparing needs pay confirmed). */
export class PaymentRequiredError extends Error {
  readonly code = "PAYMENT_REQUIRED";
  constructor(message: string) {
    super(message);
    this.name = "PaymentRequiredError";
  }
}

/** Minimal D1 surface used by D1ShopDb (structural: env.DB satisfies it). */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number; last_row_id?: number | string } }>;
}

export interface D1Like {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatement[],
  ): Promise<{ results: T[]; meta?: { changes?: number; last_row_id?: number | string } }[]>;
}

export interface ProductRow {
  product_id: string;
  name: string;
  name_en: string | null;
  price_amount: number;
  category: string | null;
  series: string | null;
  /** Product line this product belongs to (0007); null = ungrouped.
   *  category/series above are a denormalized cache of the line
   *  (category = line_id, series = line name), synced on save. */
  line_id: string | null;
  badge: string | null;
  /** JSON array of flavour tags. */
  tags: string;
  /** JSON array of English flavour tags (M2.3); null = fall back to tags. */
  tags_en: string | null;
  description: string | null;
  /** English description (M2.3); null = fall back to description. */
  description_en: string | null;
  /** English badge (M2.3); null = fall back to badge. */
  badge_en: string | null;
  /** JSON array of option groups (core/menu.ts MenuOptionGroup). */
  option_groups: string;
  image_key: string | null;
  available: number;
  /** M8 (FIX B): 1 = on sale (shown on customer surfaces), 0 = delisted
   *  (hidden from menu / order pages, visible only in /admin). Distinct
   *  from available (sold-out still shows, greyed). */
  listed: number;
  sort_order: number;
}

/** One product_lines row (0007): a named, described level above
 *  products. A line with no listed products is invisible on customer
 *  surfaces; deleting a line ungroups its products, never deletes them. */
export interface ProductLineRow {
  line_id: string;
  name: string;
  name_en: string | null;
  description: string | null;
  description_en: string | null;
  image_key: string | null;
  sort_order: number;
}

/** A product line as written by /admin (validated by the caller). */
export interface ProductLineInput {
  line_id: string;
  name: string;
  name_en: string | null;
  description: string | null;
  description_en: string | null;
  image_key: string | null;
  sort_order: number;
}

/** One announcements row (0008): a news item on the homepage. Two
 *  kinds — a text article (body, bilingual with zh fallback) or an
 *  HTML article (html_key names an R2 object served verbatim under a
 *  sandbox CSP). publish_date is YYYY-MM-DD and may be backdated;
 *  pinned floats above newer items; published = 0 is a draft. */
export interface AnnouncementRow {
  slug: string;
  title: string;
  title_en: string | null;
  summary: string | null;
  summary_en: string | null;
  body: string | null;
  body_en: string | null;
  html_key: string | null;
  cover_image_key: string | null;
  pinned: number;
  published: number;
  publish_date: string;
  created_at: number;
  updated_at: number;
}

/** An announcement as written by /admin (validated by the caller).
 *  Nullables are always set explicitly — D1/SQLite .bind() rejects
 *  undefined. */
export interface AnnouncementInput {
  slug: string;
  title: string;
  title_en: string | null;
  summary: string | null;
  summary_en: string | null;
  body: string | null;
  body_en: string | null;
  html_key: string | null;
  cover_image_key: string | null;
  pinned: number;
  published: number;
  publish_date: string;
}

export interface OrderItemInput {
  product_id: string;
  name_snapshot: string;
  /** Server-computed unit price (base + option deltas), minor unit. */
  unit_amount: number;
  /** Keyed by option-group id: { option_id, label, price_delta }. */
  options: Record<string, { option_id: string; label: string; price_delta: number }>;
  qty: number;
  note?: string | null;
}

export interface OrderInput {
  order_uuid: string;
  request_hash: string;
  /** Display form, e.g. "007" (see core/identity.ts formatPickupNo). */
  pickup_no: string;
  order_date: string;
  source: string;
  fulfillment_mode: string;
  customer_name?: string | null;
  contact?: string | null;
  requested_at?: number | null;
  requested_text?: string | null;
  fulfillment_fields?: Record<string, string> | null;
  currency_unit: string;
  minor_unit: number;
  total_amount: number;
  pay_level: number;
  note?: string | null;
  items: OrderItemInput[];
  created_at: number;
}

export interface OrderItemRow {
  line_no: number;
  product_id: string;
  name_snapshot: string;
  price_amount_snapshot: number;
  /** JSON object keyed by option-group id (see OrderItemInput.options). */
  options_snapshot: string;
  qty: number;
  note: string | null;
}

export interface OrderRow {
  order_uuid: string;
  request_hash: string;
  pickup_no: string;
  order_date: string;
  fulfillment_mode: string;
  customer_name: string | null;
  contact: string | null;
  requested_at: number | null;
  requested_text: string | null;
  fulfillment_fields: string | null;
  currency_unit: string;
  minor_unit: number;
  total_amount: number;
  pay_level: number;
  pay_status: string;
  order_status: string;
  note: string | null;
  created_at: number;
  updated_at: number;
  items: OrderItemRow[];
  /** Expiry of the lookup token that found this row (null when looked up by UUID). */
  token_expires_at: number | null;
}

/** One confirmed payment for the daily reconciliation (L2, DESIGN.md
 *  §8): the order's pickup number and amount plus who confirmed it
 *  and when (from the pay_confirmed order event — the audit trail). */
export interface ConfirmedPayment {
  pickup_no: string;
  total_amount: number;
  pay_level: number;
  currency_unit: string;
  minor_unit: number;
  confirmed_by: string;
  confirmed_at: number;
}

export interface ShopDb {
  getSetting(key: string): Promise<string | null>;
  /** Upserts one settings key (used by /admin for limits + the pause switch). */
  setSetting(key: string, value: string): Promise<void>;
  listSettings(): Promise<Record<string, string>>;
  listProducts(): Promise<ProductRow[]>;
  /** Storefront query (M8 FIX B): only listed = 1 products — what
   *  GET /api/menu, the order page, the showcase menu view and the AI
   *  menu text see. The admin list (listProducts) returns everything. */
  listListedProducts(): Promise<ProductRow[]>;
  /** All product lines, in display order (sort_order, then line_id). */
  listProductLines(): Promise<ProductLineRow[]>;
  /** Inserts or fully replaces a product line, and refreshes the
   *  series cache on its products (series = the line's name).
   *  Returns the stored row. */
  upsertProductLine(line: ProductLineInput, nowMs: number): Promise<ProductLineRow>;
  /** Deletes a product line; its products become ungrouped
   *  (line_id/series/category cleared) but are never deleted.
   *  Returns false when the line does not exist. */
  deleteProductLine(line_id: string, nowMs: number): Promise<boolean>;
  /** Announcements in display order (0008): pinned first, then
   *  publish_date DESC, then created_at DESC. publishedOnly hides
   *  drafts (the customer surfaces); the admin list passes false. */
  listAnnouncements(opts?: { publishedOnly?: boolean }): Promise<AnnouncementRow[]>;
  /** One announcement by slug, draft or published; null when absent.
   *  Callers serving customers must check `published` themselves. */
  getAnnouncement(slug: string): Promise<AnnouncementRow | null>;
  /** Inserts or fully replaces an announcement (created_at is kept
   *  on update). Returns the stored row. */
  upsertAnnouncement(input: AnnouncementInput, nowMs: number): Promise<AnnouncementRow>;
  /** Deletes an announcement row. Its R2 objects (html_key,
   *  cover_image_key) are NOT deleted — storage cleanup is manual.
   *  Returns false when the slug does not exist. */
  deleteAnnouncement(slug: string): Promise<boolean>;
  getPickupCounter(order_date: string): Promise<number>;
  getOrderByUuid(order_uuid: string): Promise<OrderRow | null>;
  getOrderByTokenHash(token_hash: string): Promise<OrderRow | null>;
  countOpenOrders(): Promise<number>;
  countOrdersSince(sinceMs: number): Promise<number>;
  /** Inserts the order + items + event + lookup token + alert outbox row.
   *  The caller already allocated the pickup number (see getPickupCounter);
   *  the UNIQUE(order_date, pickup_no) guard turns a race into a
   *  DbConflictError, and the caller retries the same client UUID. */
  createOrder(
    input: OrderInput,
    tokenHash: string,
    tokenExpiresAt: number,
    limits?: CreateOrderLimits,
  ): Promise<OrderRow>;
  /** Moves the order to cancelled via the core state machine.
   *  Returns null when the order does not exist; throws
   *  OrderTransitionError when the current state cannot be cancelled. */
  cancelOrder(order_uuid: string, actor: string, nowMs: number): Promise<OrderRow | null>;
  // --- Admin (M3) ---------------------------------------------------------
  /** Lists orders with filters, newest first. Line items are omitted
   *  (items: []) — use getOrderByUuid for the full order. */
  listOrders(filter: OrderListFilter): Promise<OrderListResult>;
  listOrderEvents(order_uuid: string): Promise<OrderEventRow[]>;
  /** General status move via the core state machine (owner/staff).
   *  Returns null when the order does not exist; throws
   *  OrderTransitionError on an illegal move, DbConflictError on a
   *  concurrent change. M2.1 payment-first gate: created -> preparing
   *  throws PaymentRequiredError while pay_status is not 'confirmed'. */
  transitionOrderStatus(
    order_uuid: string,
    toStatus: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null>;
  /** Confirms in-store payment (owner/staff, M2.1): pay_status
   *  unpaid -> confirmed only. Returns null when the order does not
   *  exist; throws PayStatusError otherwise. Records a 'pay_confirmed'
   *  timeline event (the event name is already listed in the 0001
   *  schema comment for order_events). */
  confirmPayment(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null>;
  /** Marks a confirmed payment refunded (L2, DESIGN.md §8): pay_status
   *  confirmed -> refunded only. Returns null when the order does not
   *  exist; throws PayStatusError otherwise. Records a 'pay_refunded'
   *  timeline event (actor = who refunded). */
  refundPayment(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null>;
  /** Confirmed payments for one shop date (order_date), oldest first,
   *  for the daily reconciliation on /admin/status (L2). An order that
   *  was confirmed and later refunded is excluded (its money is no
   *  longer received). Empty when nothing was confirmed that day. */
  listConfirmedPayments(order_date: string): Promise<ConfirmedPayment[]>;
  /** Sets a product's sold-out flag. Returns false when not found. */
  setProductAvailable(product_id: string, available: number, nowMs: number): Promise<boolean>;
  /** Sets a product's listed flag (M8 FIX B: 下架 / 上架). Returns false
   *  when not found. */
  setProductListed(product_id: string, listed: number, nowMs: number): Promise<boolean>;
  /** Inserts or fully replaces a product (validated by the caller with
   *  core/menu.ts validateProduct). Returns the stored row. */
  upsertProduct(product: ProductInput, nowMs: number): Promise<ProductRow>;
  /** Session rows: id holds the SHA-256 hash of the raw token (§12). */
  createSession(session: SessionInput): Promise<void>;
  /** Inserts an owner session only if the passphrase generation in
   *  settings (`admin.passphrase_generation`, default "0") still
   *  equals `generation` at insertion time (2026-12-24 audit): a
   *  login verified against the old secret cannot land after the
   *  rotation SQL bumps the generation and revokes owner sessions.
   *  Returns true when the session was created. */
  createOwnerSessionIfGeneration(session: SessionInput, generation: string): Promise<boolean>;
  getSessionByHash(idHash: string): Promise<SessionRow | null>;
  revokeSession(idHash: string): Promise<void>;
  revokeAllSessions(role?: string): Promise<void>;
  createBindCode(codeHash: string, identityId: string, expiresAt: number, role?: string): Promise<void>;
  /** Marks every unused bind code granting `role` as used, so issuing a
   *  fresh join code supersedes all earlier ones (2026-12-18). */
  invalidateBindCodes(role: string): Promise<void>;
  /** Validates a bind code for a join. Codes are reusable until the
   *  owner issues a new code for the role (invalidateBindCodes). When
   *  `role` is given, only a code granting that role validates — a
   *  wrong-role attempt leaves the code untouched. Returns the bound
   *  identity id plus the role the code grants, or null when the code
   *  is unknown, superseded, expired, or grants another role. */
  consumeBindCode(codeHash: string, nowMs: number, role?: string): Promise<{ identityId: string; role: string } | null>;
  /** Atomically joins with a bind code: creates the bound identity (if
   *  new) and the session only if the code is still valid (unused,
   *  unexpired, granting `role`) at the moment of insertion. Returns
   *  false when the code is not valid, creating nothing. This closes
   *  the rotation race (2026-12-24 audit): a join that validated the
   *  old code just before the owner rotated it can no longer insert
   *  its session after the rotation revoked the role's sessions —
   *  either the join lands first (and rotation revokes it) or the
   *  code is already superseded and the join inserts nothing. */
  joinWithBindCode(
    codeHash: string,
    nowMs: number,
    role: string,
    session: Omit<SessionInput, "identityId" | "role">,
  ): Promise<boolean>;
  /** Atomically rotates a role's join code: supersedes its earlier
   *  codes, revokes its joined sessions, and stores the new code, as
   *  one operation (2026-12-24 audit). */
  rotateBindCode(role: string, codeHash: string, identityId: string, expiresAt: number): Promise<void>;
  createIdentity(id: string, openidHash?: string | null): Promise<void>;
  /** Pending outbox rows, oldest first. When staleSendingBeforeMs is
   *  given, 'sending' rows claimed at or before it are included so a
   *  dead sender's rows can be reclaimed (2026-12-24 audit). */
  listPendingOutbox(limit: number, staleSendingBeforeMs?: number): Promise<OutboxRow[]>;
  /** Atomically claims one outbox row for delivery: pending (or
   *  'sending' claimed more than staleMs ago) -> 'sending'. Returns
   *  true only for the caller that won the claim, so concurrent
   *  delivery sweeps cannot send the same alert twice
   *  (2026-12-24 audit). The row's created_at doubles as the claim
   *  timestamp once claimed (no schema column for it). */
  claimOutbox(id: number, nowMs: number, staleMs: number): Promise<boolean>;
  markOutbox(id: number, status: string, attempts: number): Promise<void>;
  countPendingOutbox(): Promise<number>;
  countFailedOutbox(): Promise<number>;
  countOrdersByStatus(order_date: string): Promise<Record<string, number>>;
  countProducts(): Promise<{ total: number; available: number }>;
  countFailedAnswers(): Promise<number>;
  getLatestWxMessageAt(): Promise<number | null>;
  getLatestReportRun(): Promise<{ shop_date: string; status: string; sent_at: number | null } | null>;
  // --- WeChat Official Account (M4) ---------------------------------------
  /** Finds a previously processed callback by its dedup key (MsgId, or
   *  the event composite key). Null when this delivery is new. */
  getWxMessageByDedupKey(dedup_key: string): Promise<WxMessageRow | null>;
  /** Rewrites a stored callback's reply body (M6: the inline AI reply
   *  replaces the placeholder, so a WeChat retry replays the same AI
   *  text instead of the placeholder link). */
  updateWxMessageReplyBody(dedup_key: string, replyBody: string): Promise<void>;
  /** Inserts one wx_messages row (plain INSERT — a duplicate dedup_key
   *  throws DbConflictError so the caller can replay the stored reply). */
  insertWxMessage(input: WxMessageInput): Promise<void>;
  /** Writes the dedup row + (for long answers) the answers row + the
   *  ai_tasks row in ONE D1 batch() — atomic: a dedup conflict rolls
   *  the whole batch back and throws DbConflictError.
   *  With `caps` (2026-12-24 audit), the answer/task insert is
   *  conditional on the per-sender and global daily counts (answers
   *  created at/after `dayStartMs`) still being below both caps, so a
   *  concurrent burst cannot pass a check-then-insert race. When the
   *  caps refuse, no answer/task row is written and the wx_messages
   *  row is stored with `cappedReplyBody`, no answer_id and status
   *  'replied' — dedup/replay semantics are unchanged. Returns
   *  whether the answer was admitted (true when no caps apply). */
  insertWxMessageWithAnswer(
    input: WxMessageInput,
    answer: AnswerInput | null,
    task: AiTaskInput | null,
    caps?: AiDailyCaps | null,
  ): Promise<boolean>;
  /** Finds an answer by the hash of its 128-bit URL token. */
  getAnswerByTokenHash(token_hash: string): Promise<AnswerRow | null>;
  /** Increments an answer's view counter (ready-state reads only). */
  bumpAnswerViewCount(token_hash: string): Promise<void>;
  // --- AI long answers (M6) ----------------------------------------------
  /** Finds an ai_tasks row by task id (queue consumer). */
  getAiTaskById(task_id: string): Promise<AiTaskRow | null>;
  /** Finds an ai_tasks row by the answer it produces (retry button). */
  getAiTaskByAnswerId(answer_id: string): Promise<AiTaskRow | null>;
  /** Atomically claims a task for generation (2026-12-24 audit):
   *  the claim lands only from 'pending', or from 'processing' whose
   *  lease has expired (created_at at/before nowMs - leaseMs; a
   *  successful claim restamps created_at to nowMs, so it doubles as
   *  the lease/heartbeat timestamp — there is no heartbeat column).
   *  The lease must exceed the worst-case generation time so a live
   *  claim is never stolen, while a crashed claimer is recoverable.
   *  Returns whether THIS call claimed the task (only the claimer
   *  may generate) and the attempt count after the call. */
  markTaskProcessing(
    task_id: string,
    nowMs?: number,
    leaseMs?: number,
  ): Promise<{ claimed: boolean; attempts: number }>;
  /** Atomically writes the consumer's outcome: the answer (ready + body,
   *  or failed) and its task (done / failed + finished_at). The task is
   *  found by answer_id = the answer token hash. Conditional on the
   *  answer still being 'pending' (2026-12-24 audit), so a duplicate
   *  or late finisher never overwrites a ready/failed answer.
   *  Returns whether the outcome landed. */
  finishAiAnswer(
    token_hash: string,
    outcome: { status: "ready"; body: string } | { status: "failed" },
    nowMs: number,
  ): Promise<boolean>;
  /** Counts answers created at or after `sinceMs`; `openidHash` null
   *  counts every sender (global daily cap). */
  countAnswersCreatedSince(openidHash: string | null, sinceMs: number): Promise<number>;
  /** Marks stale pending answers and stale pending/processing tasks as
   *  failed (cron sweep). A row is stale when created before
   *  `nowMs - staleOlderThanMs`. Returns how many rows changed. */
  sweepStaleAi(nowMs: number, staleOlderThanMs: number): Promise<{ answers: number; tasks: number }>;
  /** Retries a failed answer (the /a/:token retry button): bumps the
   *  answer's retry counter, resets the answer to pending with a fresh
   *  clock (so the sweep does not fail it at once) and resets its task
   *  to pending — all atomically. The claim is conditional
   *  (2026-12-24 audit): it lands only while the answer is still
   *  failed, unexpired, and under `maxRetries`, so concurrent retry
   *  requests cannot each pass a stale check and enqueue a
   *  generation. Returns true when this call claimed the retry;
   *  the caller enqueues only then. */
  resetAnswerForRetry(token_hash: string, nowMs: number, maxRetries: number): Promise<boolean>;
}

/** One row of wx_messages (DESIGN.md §6.2). reply_body holds the
 *  plaintext reply XML so a WeChat retry re-encrypts the SAME reply;
 *  the literal string "success" marks a no-reply delivery. */
export interface WxMessageRow {
  msg_id: string;
  dedup_key: string;
  openid_hash: string;
  msg_type: string | null;
  content: string | null;
  answer_id: string | null;
  reply_body: string | null;
  received_at: number;
  status: string;
}

export type WxMessageInput = WxMessageRow;

/** Daily AI caps for the atomic admission check in
 *  insertWxMessageWithAnswer (2026-12-24 audit). Counts are answers
 *  created at/after `dayStartMs` (shop-local day start, computed by
 *  the caller); `cappedReplyBody` is the reply stored for dedup
 *  replay when admission is refused. */
export interface AiDailyCaps {
  dayStartMs: number;
  perSenderDailyCap: number;
  globalDailyCap: number;
  cappedReplyBody: string;
}

/**
 * One answers row. The URL carries a single 128-bit token and only its
 * hash is stored (DESIGN.md §4.4, Claude P0-6: drop the second
 * identifier) — so `id` and `token_hash` hold the SAME hash value.
 */
export interface AnswerInput {
  id: string;
  openid_hash: string;
  question: string | null;
  token_hash: string;
  status: "pending" | "ready" | "failed" | "expired";
  created_at: number;
  expires_at: number;
}

export interface AnswerRow extends AnswerInput {
  body: string | null;
  view_count: number;
  /** User-initiated retries via the /a/:token retry button (M6). */
  retry_count: number;
}

/** One ai_tasks row (M6 consumes `pending` rows from the Queue path). */
export interface AiTaskInput {
  task_id: string;
  openid_hash: string;
  question: string;
  answer_id: string;
  created_at: number;
}

/** One ai_tasks row with its mutable state (M6 queue consumer + sweep). */
export interface AiTaskRow extends AiTaskInput {
  status: "pending" | "processing" | "done" | "failed";
  attempts: number;
  finished_at: number | null;
}

/** A product as written by /admin (validated with core/menu.ts first). */
export interface ProductInput {
  product_id: string;
  name: string;
  name_en: string | null;
  price_amount: number;
  category: string | null;
  series: string | null;
  /** Owning product line (0007); null = ungrouped. Always set
   *  explicitly — D1/SQLite .bind() rejects undefined. */
  line_id: string | null;
  badge: string | null;
  badge_en: string | null;
  tags: string[];
  tags_en: string[];
  description: string | null;
  description_en: string | null;
  option_groups: import("../../core/menu.ts").MenuOptionGroup[];
  image_key: string | null;
  available: number;
  listed: number;
  sort_order: number;
}

export interface OrderListFilter {
  status?: string | undefined;
  order_date?: string | undefined;
  /** Substring match on the pickup number (e.g. "007"). */
  pickupNo?: string | undefined;
  /** Epoch ms: only orders updated after this (for /admin polling). */
  updatedSince?: number | undefined;
  limit: number;
  offset: number;
}

export interface OrderListResult {
  orders: OrderRow[];
  total: number;
}

export interface OrderEventRow {
  event: string;
  actor: string | null;
  created_at: number;
}

export interface SessionInput {
  idHash: string;
  identityId: string | null;
  role: string;
  expiresAt: number;
  createdAt: number;
}

export interface SessionRow {
  idHash: string;
  identity_id: string | null;
  role: string;
  expires_at: number;
  revoked: number;
  created_at: number;
}

export interface OutboxRow {
  id: number;
  order_uuid: string;
  channel: string;
  status: string;
  attempts: number;
  created_at: number;
}

/** YYYY-MM-DD for `nowMs` in the shop's timezone (settings.shop.timezone). */
export function shopDateString(nowMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs));
}

/** Timezone offset (local minus UTC) in ms for `timeZone` at `atMs`. */
function tzOffsetMs(timeZone: string, atMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(atMs));
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return asUtc - atMs;
}

/** Epoch ms of 00:00 on the shop-local date containing `nowMs` (M6:
 *  the daily AI caps count answers created since this instant). */
export function shopDayStartMs(nowMs: number, timeZone: string): number {
  const [y = 1970, m = 1, d = 1] = shopDateString(nowMs, timeZone).split("-").map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d);
  return utcMidnight - tzOffsetMs(timeZone, utcMidnight);
}

// --- D1 implementation ----------------------------------------------------

const ORDER_COLUMNS =
  "order_uuid, request_hash, pickup_no, order_date, fulfillment_mode, " +
  "customer_name, contact, requested_at, requested_text, fulfillment_fields, " +
  "currency_unit, minor_unit, total_amount, pay_level, pay_status, " +
  "order_status, note, created_at, updated_at";

/** Product columns, in ProductRow order — shared by listProducts and
 *  listListedProducts so the two can never drift apart. */
const PRODUCT_COLUMNS =
  "product_id, name, name_en, price_amount, category, series, line_id, badge, tags, " +
  "description, description_en, tags_en, badge_en, option_groups, image_key, available, listed, sort_order";

/** Announcement columns, in AnnouncementRow order (0008). */
const ANNOUNCEMENT_COLUMNS =
  "slug, title, title_en, summary, summary_en, body, body_en, html_key, " +
  "cover_image_key, pinned, published, publish_date, created_at, updated_at";

function rowToOrder(row: Record<string, unknown>, items: OrderItemRow[]): OrderRow {
  return {
    order_uuid: String(row.order_uuid),
    request_hash: String(row.request_hash),
    pickup_no: String(row.pickup_no),
    order_date: String(row.order_date),
    fulfillment_mode: String(row.fulfillment_mode),
    customer_name: (row.customer_name as string | null) ?? null,
    contact: (row.contact as string | null) ?? null,
    requested_at: (row.requested_at as number | null) ?? null,
    requested_text: (row.requested_text as string | null) ?? null,
    fulfillment_fields: (row.fulfillment_fields as string | null) ?? null,
    currency_unit: String(row.currency_unit),
    minor_unit: Number(row.minor_unit),
    total_amount: Number(row.total_amount),
    pay_level: Number(row.pay_level),
    pay_status: String(row.pay_status),
    order_status: String(row.order_status),
    note: (row.note as string | null) ?? null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    items,
    token_expires_at: null,
  };
}

export class D1ShopDb implements ShopDb {
  private readonly db: D1Like;

  constructor(db: D1Like) {
    this.db = db;
  }

  async getSetting(key: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(key)
      .first<{ value: string | null }>();
    return row?.value ?? null;
  }

  async listSettings(): Promise<Record<string, string>> {
    const { results } = await this.db
      .prepare("SELECT key, value FROM settings")
      .all<{ key: string; value: string | null }>();
    const out: Record<string, string> = {};
    for (const r of results) out[r.key] = r.value ?? "";
    return out;
  }

  async listProducts(): Promise<ProductRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${PRODUCT_COLUMNS} FROM products ORDER BY sort_order ASC, product_id ASC`,
      )
      .all<ProductRow>();
    return results;
  }

  async listListedProducts(): Promise<ProductRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${PRODUCT_COLUMNS} FROM products WHERE listed = 1 ORDER BY sort_order ASC, product_id ASC`,
      )
      .all<ProductRow>();
    return results;
  }

  async listProductLines(): Promise<ProductLineRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT line_id, name, name_en, description, description_en, image_key, sort_order " +
          "FROM product_lines ORDER BY sort_order ASC, line_id ASC",
      )
      .all<ProductLineRow>();
    return results;
  }

  async upsertProductLine(line: ProductLineInput, nowMs: number): Promise<ProductLineRow> {
    // One batch: the line row plus the series-cache refresh on its
    // products, so a rename never leaves products showing the old name.
    await this.db.batch([
      this.db
        .prepare(
          "INSERT INTO product_lines (line_id, name, name_en, description, description_en, " +
            "image_key, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(line_id) DO UPDATE SET name = excluded.name, " +
            "name_en = excluded.name_en, description = excluded.description, " +
            "description_en = excluded.description_en, image_key = excluded.image_key, " +
            "sort_order = excluded.sort_order, updated_at = excluded.updated_at",
        )
        .bind(
          line.line_id,
          line.name,
          // .bind() rejects undefined — nullables arrive as null.
          line.name_en ?? null,
          line.description ?? null,
          line.description_en ?? null,
          line.image_key ?? null,
          line.sort_order,
          nowMs,
          nowMs,
        ),
      this.db
        .prepare("UPDATE products SET series = ?, category = ? WHERE line_id = ?")
        .bind(line.name, line.line_id, line.line_id),
    ]);
    const rows = await this.listProductLines();
    const row = rows.find((r) => r.line_id === line.line_id);
    if (!row) throw new Error(`upsertProductLine: line ${line.line_id} vanished`);
    return row;
  }

  async deleteProductLine(line_id: string, nowMs: number): Promise<boolean> {
    void nowMs;
    // One batch: ungroup the products first (clearing the series
    // cache too), then drop the line. Products are never deleted
    // with their line.
    const existing = await this.db
      .prepare("SELECT line_id FROM product_lines WHERE line_id = ?")
      .bind(line_id)
      .first<{ line_id: string }>();
    if (!existing) return false;
    await this.db.batch([
      this.db
        .prepare(
          "UPDATE products SET line_id = NULL, series = NULL, category = NULL WHERE line_id = ?",
        )
        .bind(line_id),
      this.db.prepare("DELETE FROM product_lines WHERE line_id = ?").bind(line_id),
    ]);
    return true;
  }

  async listAnnouncements(opts?: { publishedOnly?: boolean }): Promise<AnnouncementRow[]> {
    const where = opts?.publishedOnly ? "WHERE published = 1 " : "";
    const { results } = await this.db
      .prepare(
        `SELECT ${ANNOUNCEMENT_COLUMNS} FROM announcements ${where}` +
          "ORDER BY pinned DESC, publish_date DESC, created_at DESC, slug ASC",
      )
      .all<AnnouncementRow>();
    return results;
  }

  async getAnnouncement(slug: string): Promise<AnnouncementRow | null> {
    const row = await this.db
      .prepare(`SELECT ${ANNOUNCEMENT_COLUMNS} FROM announcements WHERE slug = ?`)
      .bind(slug)
      .first<AnnouncementRow>();
    return row ?? null;
  }

  async upsertAnnouncement(input: AnnouncementInput, nowMs: number): Promise<AnnouncementRow> {
    await this.db
      .prepare(
        "INSERT INTO announcements (slug, title, title_en, summary, summary_en, body, " +
          "body_en, html_key, cover_image_key, pinned, published, publish_date, " +
          "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(slug) DO UPDATE SET title = excluded.title, " +
          "title_en = excluded.title_en, summary = excluded.summary, " +
          "summary_en = excluded.summary_en, body = excluded.body, " +
          "body_en = excluded.body_en, html_key = excluded.html_key, " +
          "cover_image_key = excluded.cover_image_key, pinned = excluded.pinned, " +
          "published = excluded.published, publish_date = excluded.publish_date, " +
          "updated_at = excluded.updated_at",
      )
      .bind(
        input.slug,
        input.title,
        // .bind() rejects undefined — nullables arrive as null.
        input.title_en ?? null,
        input.summary ?? null,
        input.summary_en ?? null,
        input.body ?? null,
        input.body_en ?? null,
        input.html_key ?? null,
        input.cover_image_key ?? null,
        input.pinned,
        input.published,
        input.publish_date,
        nowMs,
        nowMs,
      )
      .run();
    const row = await this.getAnnouncement(input.slug);
    if (!row) throw new Error(`upsertAnnouncement: ${input.slug} vanished`);
    return row;
  }

  async deleteAnnouncement(slug: string): Promise<boolean> {
    const existing = await this.getAnnouncement(slug);
    if (!existing) return false;
    // Row only — the R2 objects (html_key / cover) stay in storage.
    await this.db.prepare("DELETE FROM announcements WHERE slug = ?").bind(slug).run();
    return true;
  }

  async getPickupCounter(order_date: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT last_no FROM order_counters WHERE order_date = ?")
      .bind(order_date)
      .first<{ last_no: number }>();
    return row?.last_no ?? 0;
  }

  private async loadItems(order_uuid: string): Promise<OrderItemRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT line_no, product_id, name_snapshot, price_amount_snapshot, " +
          "options_snapshot, qty, note FROM order_items " +
          "WHERE order_uuid = ? ORDER BY line_no ASC",
      )
      .bind(order_uuid)
      .all<OrderItemRow>();
    return results;
  }

  async getOrderByUuid(order_uuid: string): Promise<OrderRow | null> {
    const row = await this.db
      .prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE order_uuid = ?`)
      .bind(order_uuid)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return rowToOrder(row, await this.loadItems(order_uuid));
  }

  async getOrderByTokenHash(token_hash: string): Promise<OrderRow | null> {
    const token = await this.db
      .prepare(
        "SELECT order_uuid, expires_at FROM order_lookup_tokens WHERE token_hash = ?",
      )
      .bind(token_hash)
      .first<{ order_uuid: string; expires_at: number }>();
    if (!token) return null;
    const order = await this.getOrderByUuid(token.order_uuid);
    if (!order) return null;
    order.token_expires_at = token.expires_at;
    return order;
  }

  async countOpenOrders(): Promise<number> {
    const placeholders = OPEN_ORDER_STATUSES.map(() => "?").join(",");
    const row = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM orders WHERE order_status IN (${placeholders})`)
      .bind(...OPEN_ORDER_STATUSES)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async countOrdersSince(sinceMs: number): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM orders WHERE created_at >= ?")
      .bind(sinceMs)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async createOrder(
    input: OrderInput,
    tokenHash: string,
    tokenExpiresAt: number,
    limits?: CreateOrderLimits,
  ): Promise<OrderRow> {
    const lastNo = parseInt(input.pickup_no, 10);
    // Peak limits are enforced inside the insert itself (2026-12-24
    // audit): the orders row lands only while the open-order and
    // per-minute counts are below their limits, evaluated by the
    // database within this batch — concurrent requests can no longer
    // all pass a separate count-then-insert check. Every dependent
    // row (counter, items, event, token, outbox) is conditional on
    // the order existing, so a refused order writes nothing at all.
    // A null limit means "no limit" (the pre-audit behaviour).
    const maxOpen = limits?.maxOpenOrders ?? null;
    const maxPerMin = limits?.maxOrdersPerMin ?? null;
    const sinceMs = limits?.sinceMs ?? 0;
    const openPlaceholders = OPEN_ORDER_STATUSES.map(() => "?").join(",");
    const orderExists = "EXISTS (SELECT 1 FROM orders WHERE order_uuid = ?)";
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          "INSERT INTO orders (order_uuid, request_hash, pickup_no, order_date, " +
            "identity_id, source, fulfillment_mode, customer_name, contact, " +
            "requested_at, requested_text, fulfillment_fields, currency_unit, " +
            "minor_unit, total_amount, pay_level, pay_status, order_status, " +
            "note, created_at, updated_at) " +
            "SELECT ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid', 'created', ?, ?, ? " +
            `WHERE (? IS NULL OR (SELECT COUNT(*) FROM orders WHERE order_status IN (${openPlaceholders})) < ?) ` +
            "AND (? IS NULL OR (SELECT COUNT(*) FROM orders WHERE created_at >= ?) < ?)",
        )
        .bind(
          input.order_uuid,
          input.request_hash,
          input.pickup_no,
          input.order_date,
          input.source,
          input.fulfillment_mode,
          input.customer_name ?? null,
          input.contact ?? null,
          input.requested_at ?? null,
          input.requested_text ?? null,
          input.fulfillment_fields ? JSON.stringify(input.fulfillment_fields) : null,
          input.currency_unit,
          input.minor_unit,
          input.total_amount,
          input.pay_level,
          input.note ?? null,
          input.created_at,
          input.created_at,
          maxOpen,
          ...OPEN_ORDER_STATUSES,
          maxOpen,
          maxPerMin,
          sinceMs,
          maxPerMin,
        ),
      this.db
        .prepare(
          "INSERT INTO order_counters (order_date, last_no) SELECT ?, ? " +
            `WHERE ${orderExists} ` +
            "ON CONFLICT(order_date) DO UPDATE SET last_no = excluded.last_no",
        )
        .bind(input.order_date, lastNo, input.order_uuid),
    ];
    input.items.forEach((item, i) => {
      statements.push(
        this.db
          .prepare(
            "INSERT INTO order_items (order_uuid, line_no, product_id, name_snapshot, " +
              "price_amount_snapshot, options_snapshot, qty, note) " +
              `SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${orderExists}`,
          )
          .bind(
            input.order_uuid,
            i + 1,
            item.product_id,
            item.name_snapshot,
            item.unit_amount,
            JSON.stringify(item.options),
            item.qty,
            item.note ?? null,
            input.order_uuid,
          ),
      );
    });
    statements.push(
      this.db
        .prepare(
          "INSERT INTO order_events (order_uuid, event, actor, created_at) " +
            `SELECT ?, 'created', 'customer', ? WHERE ${orderExists}`,
        )
        .bind(input.order_uuid, input.created_at, input.order_uuid),
      this.db
        .prepare(
          "INSERT INTO order_lookup_tokens (token_hash, order_uuid, expires_at) " +
            `SELECT ?, ?, ? WHERE ${orderExists}`,
        )
        .bind(tokenHash, input.order_uuid, tokenExpiresAt, input.order_uuid),
      this.db
        .prepare(
          "INSERT INTO order_alert_outbox (order_uuid, channel, status, attempts, created_at) " +
            `SELECT ?, 'wecom', 'pending', 0, ? WHERE ${orderExists}`,
        )
        .bind(input.order_uuid, input.created_at, input.order_uuid),
    );
    try {
      await this.db.batch(statements);
    } catch (e) {
      throw asDbConflict(e);
    }
    const created = await this.getOrderByUuid(input.order_uuid);
    if (!created) {
      // The conditional insert wrote nothing: a peak limit was already
      // reached when the batch ran (2026-12-24 audit).
      if (maxOpen !== null || maxPerMin !== null) {
        throw new DbLimitError("Peak order limit reached at insert time");
      }
      throw new Error("createOrder: order vanished after insert");
    }
    return created;
  }

  async cancelOrder(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    const order = await this.getOrderByUuid(order_uuid);
    if (!order) return null;
    // Throws OrderTransitionError when the current state cannot be cancelled.
    transitionOrder(order.order_status as OrderStatus, "cancelled");
    const updated = await this.db
      .prepare(
        "UPDATE orders SET order_status = 'cancelled', updated_at = ? " +
          "WHERE order_uuid = ? AND order_status = ?",
      )
      .bind(nowMs, order_uuid, order.order_status)
      .run();
    if ((updated.meta?.changes ?? 0) === 0) {
      throw new DbConflictError(`Order ${order_uuid} changed concurrently`);
    }
    await this.db
      .prepare(
        "INSERT INTO order_events (order_uuid, event, actor, created_at) VALUES (?, 'cancelled', ?, ?)",
      )
      .bind(order_uuid, actor, nowMs)
      .run();
    const cancelled = await this.getOrderByUuid(order_uuid);
    if (!cancelled) throw new Error("cancelOrder: order vanished after update");
    return cancelled;
  }

  // --- Admin (M3) ---------------------------------------------------------

  async setSetting(key: string, value: string): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO settings (key, value, version) VALUES (?, ?, 1) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, version = version + 1",
      )
      .bind(key, value)
      .run();
  }

  async listOrders(filter: OrderListFilter): Promise<OrderListResult> {
    const conds: string[] = [];
    const values: unknown[] = [];
    if (filter.status) {
      conds.push("order_status = ?");
      values.push(filter.status);
    }
    if (filter.order_date) {
      conds.push("order_date = ?");
      values.push(filter.order_date);
    }
    if (filter.pickupNo) {
      conds.push("pickup_no LIKE ?");
      values.push(`%${filter.pickupNo}%`);
    }
    if (filter.updatedSince !== undefined) {
      conds.push("updated_at > ?");
      values.push(filter.updatedSince);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const count = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM orders ${where}`)
      .bind(...values)
      .first<{ n: number }>();
    const { results } = await this.db
      .prepare(
        `SELECT ${ORDER_COLUMNS} FROM orders ${where} ` +
          "ORDER BY created_at DESC LIMIT ? OFFSET ?",
      )
      .bind(...values, filter.limit, filter.offset)
      .all<Record<string, unknown>>();
    return {
      orders: results.map((r) => rowToOrder(r, [])),
      total: count?.n ?? 0,
    };
  }

  async listOrderEvents(order_uuid: string): Promise<OrderEventRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT event, actor, created_at FROM order_events " +
          "WHERE order_uuid = ? ORDER BY id ASC",
      )
      .bind(order_uuid)
      .all<OrderEventRow>();
    return results;
  }

  async transitionOrderStatus(
    order_uuid: string,
    toStatus: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    const order = await this.getOrderByUuid(order_uuid);
    if (!order) return null;
    // Throws OrderTransitionError on an illegal move.
    transitionOrder(order.order_status as OrderStatus, toStatus as OrderStatus);
    // M2.1 payment-first gate: a created order may only start being
    // made once its in-store payment is confirmed.
    if (
      order.order_status === "created" &&
      toStatus === "preparing" &&
      order.pay_status !== "confirmed"
    ) {
      throw new PaymentRequiredError("请先确认支付，再开始制作");
    }
    const updated = await this.db
      .prepare(
        "UPDATE orders SET order_status = ?, updated_at = ? " +
          "WHERE order_uuid = ? AND order_status = ?",
      )
      .bind(toStatus, nowMs, order_uuid, order.order_status)
      .run();
    if ((updated.meta?.changes ?? 0) === 0) {
      throw new DbConflictError(`Order ${order_uuid} changed concurrently`);
    }
    await this.db
      .prepare(
        "INSERT INTO order_events (order_uuid, event, actor, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(order_uuid, toStatus, actor, nowMs)
      .run();
    const moved = await this.getOrderByUuid(order_uuid);
    if (!moved) throw new Error("transitionOrderStatus: order vanished after update");
    return moved;
  }

  async confirmPayment(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    const order = await this.getOrderByUuid(order_uuid);
    if (!order) return null;
    if (order.pay_status !== "unpaid") {
      throw new PayStatusError(
        `Order ${order_uuid} pay_status is ${order.pay_status}, not unpaid`,
      );
    }
    // M2.1.4: payment can only be confirmed while the order is still
    // created. Without this, a confirm-pay click racing a cancel could
    // mark a cancelled order as paid.
    if (order.order_status !== "created") {
      throw new PayStatusError(
        `Order ${order_uuid} is ${order.order_status}, payment can only be confirmed while created`,
      );
    }
    const updated = await this.db
      .prepare(
        "UPDATE orders SET pay_status = 'confirmed', updated_at = ? " +
          "WHERE order_uuid = ? AND pay_status = 'unpaid' AND order_status = 'created'",
      )
      .bind(nowMs, order_uuid)
      .run();
    if ((updated.meta?.changes ?? 0) === 0) {
      throw new DbConflictError(`Order ${order_uuid} changed concurrently`);
    }
    await this.db
      .prepare(
        "INSERT INTO order_events (order_uuid, event, actor, created_at) VALUES (?, 'pay_confirmed', ?, ?)",
      )
      .bind(order_uuid, actor, nowMs)
      .run();
    const confirmed = await this.getOrderByUuid(order_uuid);
    if (!confirmed) throw new Error("confirmPayment: order vanished after update");
    return confirmed;
  }

  async refundPayment(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    const order = await this.getOrderByUuid(order_uuid);
    if (!order) return null;
    if (order.pay_status !== "confirmed") {
      throw new PayStatusError(
        `Order ${order_uuid} pay_status is ${order.pay_status}, not confirmed`,
      );
    }
    const updated = await this.db
      .prepare(
        "UPDATE orders SET pay_status = 'refunded', updated_at = ? " +
          "WHERE order_uuid = ? AND pay_status = 'confirmed'",
      )
      .bind(nowMs, order_uuid)
      .run();
    if ((updated.meta?.changes ?? 0) === 0) {
      throw new DbConflictError(`Order ${order_uuid} changed concurrently`);
    }
    await this.db
      .prepare(
        "INSERT INTO order_events (order_uuid, event, actor, created_at) VALUES (?, 'pay_refunded', ?, ?)",
      )
      .bind(order_uuid, actor, nowMs)
      .run();
    const refunded = await this.getOrderByUuid(order_uuid);
    if (!refunded) throw new Error("refundPayment: order vanished after update");
    return refunded;
  }

  async listConfirmedPayments(order_date: string): Promise<ConfirmedPayment[]> {
    const { results } = await this.db
      .prepare(
        "SELECT o.pickup_no, o.total_amount, o.pay_level, o.currency_unit, o.minor_unit, " +
          "e.actor AS confirmed_by, e.created_at AS confirmed_at " +
          "FROM orders o JOIN order_events e ON e.order_uuid = o.order_uuid AND e.event = 'pay_confirmed' " +
          "WHERE o.order_date = ? AND o.pay_status = 'confirmed' ORDER BY e.created_at ASC",
      )
      .bind(order_date)
      .all<{
        pickup_no: string;
        total_amount: number;
        pay_level: number;
        currency_unit: string;
        minor_unit: number;
        confirmed_by: string;
        confirmed_at: number;
      }>();
    return results;
  }

  async setProductAvailable(
    product_id: string,
    available: number,
    nowMs: number,
  ): Promise<boolean> {
    const updated = await this.db
      .prepare("UPDATE products SET available = ?, updated_at = ? WHERE product_id = ?")
      .bind(available, nowMs, product_id)
      .run();
    return (updated.meta?.changes ?? 0) > 0;
  }

  async setProductListed(
    product_id: string,
    listed: number,
    nowMs: number,
  ): Promise<boolean> {
    const updated = await this.db
      .prepare("UPDATE products SET listed = ?, updated_at = ? WHERE product_id = ?")
      .bind(listed, nowMs, product_id)
      .run();
    return (updated.meta?.changes ?? 0) > 0;
  }

  async upsertProduct(product: ProductInput, nowMs: number): Promise<ProductRow> {
    await this.db
      .prepare(
        "INSERT INTO products (product_id, name, name_en, price_amount, category, " +
          "series, line_id, badge, tags, description, description_en, tags_en, badge_en, option_groups, image_key, available, listed, " +
          "sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(product_id) DO UPDATE SET name = excluded.name, " +
          "name_en = excluded.name_en, price_amount = excluded.price_amount, " +
          "category = excluded.category, series = excluded.series, line_id = excluded.line_id, " +
          "badge = excluded.badge, tags = excluded.tags, " +
          "description = excluded.description, description_en = excluded.description_en, " +
          "tags_en = excluded.tags_en, badge_en = excluded.badge_en, option_groups = excluded.option_groups, " +
          "image_key = excluded.image_key, available = excluded.available, listed = excluded.listed, " +
          "sort_order = excluded.sort_order, updated_at = excluded.updated_at",
      )
      .bind(
        product.product_id,
        product.name,
        // D1/SQLite .bind() rejects undefined — a missing optional must
        // arrive as null (or [] for tags_en), never undefined, or the
        // bind throws a TypeError. ProductInput promises this, but the
        // coercion here is the last line of defence.
        product.name_en ?? null,
        product.price_amount,
        product.category ?? null,
        product.series ?? null,
        product.line_id ?? null,
        product.badge ?? null,
        JSON.stringify(product.tags ?? []),
        product.description ?? null,
        product.description_en ?? null,
        JSON.stringify(product.tags_en ?? []),
        product.badge_en ?? null,
        JSON.stringify(product.option_groups ?? []),
        product.image_key ?? null,
        product.available,
        product.listed,
        product.sort_order,
        nowMs,
      )
      .run();
    const rows = await this.listProducts();
    const row = rows.find((r) => r.product_id === product.product_id);
    if (!row) throw new Error(`upsertProduct: product ${product.product_id} vanished`);
    return row;
  }

  async createSession(session: SessionInput): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO sessions (id, identity_id, role, expires_at, revoked, created_at) " +
          "VALUES (?, ?, ?, ?, 0, ?)",
      )
      .bind(session.idHash, session.identityId, session.role, session.expiresAt, session.createdAt)
      .run();
  }

  async createOwnerSessionIfGeneration(session: SessionInput, generation: string): Promise<boolean> {
    // Conditional insert (2026-12-24 audit): the row lands only while
    // the stored generation still equals the one the login read.
    const res = await this.db
      .prepare(
        "INSERT INTO sessions (id, identity_id, role, expires_at, revoked, created_at) " +
          "SELECT ?, ?, ?, ?, 0, ? WHERE COALESCE(" +
          "(SELECT value FROM settings WHERE key = 'admin.passphrase_generation'), '0') = ?",
      )
      .bind(
        session.idHash,
        session.identityId,
        session.role,
        session.expiresAt,
        session.createdAt,
        generation,
      )
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async getSessionByHash(idHash: string): Promise<SessionRow | null> {
    const row = await this.db
      .prepare(
        "SELECT id, identity_id, role, expires_at, revoked, created_at FROM sessions WHERE id = ?",
      )
      .bind(idHash)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      idHash: String(row.id),
      identity_id: (row.identity_id as string | null) ?? null,
      role: String(row.role),
      expires_at: Number(row.expires_at),
      revoked: Number(row.revoked),
      created_at: Number(row.created_at),
    };
  }

  async revokeSession(idHash: string): Promise<void> {
    await this.db
      .prepare("UPDATE sessions SET revoked = 1 WHERE id = ?")
      .bind(idHash)
      .run();
  }

  async revokeAllSessions(role?: string): Promise<void> {
    if (role) {
      await this.db.prepare("UPDATE sessions SET revoked = 1 WHERE role = ?").bind(role).run();
    } else {
      await this.db.prepare("UPDATE sessions SET revoked = 1").run();
    }
  }

  async createBindCode(codeHash: string, identityId: string, expiresAt: number, role = "staff"): Promise<void> {
    await this.db
      .prepare("INSERT INTO bind_codes (code_hash, identity_id, expires_at, used, role) VALUES (?, ?, ?, 0, ?)")
      .bind(codeHash, identityId, expiresAt, role)
      .run();
  }

  async invalidateBindCodes(role: string): Promise<void> {
    await this.db
      .prepare("UPDATE bind_codes SET used = 1 WHERE role = ? AND used = 0")
      .bind(role)
      .run();
  }

  async consumeBindCode(codeHash: string, nowMs: number, role?: string): Promise<{ identityId: string; role: string } | null> {
    // Reusable until superseded (2026-12-18): the code stays valid for
    // repeated joins until the owner issues a new code for the role,
    // which marks this row used via invalidateBindCodes. A wrong-role
    // attempt leaves the code untouched.
    const row = await this.db
      .prepare(
        role === undefined
          ? "SELECT identity_id, role FROM bind_codes WHERE code_hash = ? AND used = 0 AND expires_at > ?"
          : "SELECT identity_id, role FROM bind_codes WHERE code_hash = ? AND used = 0 AND expires_at > ? AND role = ?",
      )
      .bind(codeHash, nowMs, ...(role === undefined ? [] : [role]))
      .first<{ identity_id: string; role: string }>();
    if (!row) return null;
    return { identityId: row.identity_id, role: row.role };
  }

  async joinWithBindCode(
    codeHash: string,
    nowMs: number,
    role: string,
    session: Omit<SessionInput, "identityId" | "role">,
  ): Promise<boolean> {
    // One batch (transactional in D1): both inserts are conditional on
    // the code still being valid, so a concurrent rotation either
    // revokes the session this creates or supersedes the code first
    // and this inserts nothing.
    const results = await this.db.batch([
      this.db
        .prepare(
          "INSERT OR IGNORE INTO identities (id, openid_hash, created_at) " +
            "SELECT identity_id, NULL, ? FROM bind_codes " +
            "WHERE code_hash = ? AND used = 0 AND expires_at > ? AND role = ?",
        )
        .bind(nowMs, codeHash, nowMs, role),
      this.db
        .prepare(
          "INSERT INTO sessions (id, identity_id, role, expires_at, revoked, created_at) " +
            "SELECT ?, identity_id, role, ?, 0, ? FROM bind_codes " +
            "WHERE code_hash = ? AND used = 0 AND expires_at > ? AND role = ?",
        )
        .bind(session.idHash, session.expiresAt, session.createdAt, codeHash, nowMs, role),
    ]);
    return (results[1]?.meta?.changes ?? 0) > 0;
  }

  async rotateBindCode(role: string, codeHash: string, identityId: string, expiresAt: number): Promise<void> {
    await this.db.batch([
      this.db.prepare("UPDATE bind_codes SET used = 1 WHERE role = ? AND used = 0").bind(role),
      this.db.prepare("UPDATE sessions SET revoked = 1 WHERE role = ?").bind(role),
      this.db
        .prepare("INSERT INTO bind_codes (code_hash, identity_id, expires_at, used, role) VALUES (?, ?, ?, 0, ?)")
        .bind(codeHash, identityId, expiresAt, role),
    ]);
  }

  async createIdentity(id: string, openidHash?: string | null): Promise<void> {
    await this.db
      .prepare("INSERT OR IGNORE INTO identities (id, openid_hash, created_at) VALUES (?, ?, ?)")
      .bind(id, openidHash ?? null, Date.now())
      .run();
  }

  async listPendingOutbox(limit: number, staleSendingBeforeMs?: number): Promise<OutboxRow[]> {
    const staleBefore = staleSendingBeforeMs ?? null;
    const { results } = await this.db
      .prepare(
        "SELECT id, order_uuid, channel, status, attempts, created_at " +
          "FROM order_alert_outbox WHERE status = 'pending' " +
          "OR (status = 'sending' AND ? IS NOT NULL AND created_at <= ?) " +
          "ORDER BY id ASC LIMIT ?",
      )
      .bind(staleBefore, staleBefore, limit)
      .all<OutboxRow>();
    return results;
  }

  async claimOutbox(id: number, nowMs: number, staleMs: number): Promise<boolean> {
    // Conditional claim (2026-12-24 audit): exactly one concurrent
    // sweep flips the row to 'sending'; created_at then holds the
    // claim time, so a sender that dies mid-delivery leaves a row a
    // later sweep can reclaim once it is staleMs old.
    const updated = await this.db
      .prepare(
        "UPDATE order_alert_outbox SET status = 'sending', created_at = ? " +
          "WHERE id = ? AND (status = 'pending' " +
          "OR (status = 'sending' AND created_at <= ?))",
      )
      .bind(nowMs, id, nowMs - staleMs)
      .run();
    return (updated.meta?.changes ?? 0) > 0;
  }

  async markOutbox(id: number, status: string, attempts: number): Promise<void> {
    await this.db
      .prepare("UPDATE order_alert_outbox SET status = ?, attempts = ? WHERE id = ?")
      .bind(status, attempts, id)
      .run();
  }

  async countPendingOutbox(): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM order_alert_outbox WHERE status = 'pending'")
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async countFailedOutbox(): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM order_alert_outbox WHERE status = 'failed'")
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async countOrdersByStatus(order_date: string): Promise<Record<string, number>> {
    const { results } = await this.db
      .prepare(
        "SELECT order_status, COUNT(*) AS n FROM orders WHERE order_date = ? GROUP BY order_status",
      )
      .bind(order_date)
      .all<{ order_status: string; n: number }>();
    const out: Record<string, number> = {};
    for (const r of results) out[r.order_status] = r.n;
    return out;
  }

  async countProducts(): Promise<{ total: number; available: number }> {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN available = 1 THEN 1 ELSE 0 END) AS avail FROM products",
      )
      .first<{ total: number; avail: number }>();
    return { total: row?.total ?? 0, available: row?.avail ?? 0 };
  }

  async countFailedAnswers(): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM answers WHERE status = 'failed'")
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async getLatestWxMessageAt(): Promise<number | null> {
    const row = await this.db
      .prepare("SELECT MAX(received_at) AS t FROM wx_messages")
      .first<{ t: number | null }>();
    return row?.t ?? null;
  }

  // --- WeChat Official Account (M4) ---------------------------------------

  async getWxMessageByDedupKey(dedup_key: string): Promise<WxMessageRow | null> {
    const row = await this.db
      .prepare(
        "SELECT msg_id, dedup_key, openid_hash, msg_type, content, answer_id, " +
          "reply_body, received_at, status FROM wx_messages WHERE dedup_key = ?",
      )
      .bind(dedup_key)
      .first<WxMessageRow>();
    return row ?? null;
  }

  async updateWxMessageReplyBody(dedup_key: string, replyBody: string): Promise<void> {
    await this.db
      .prepare("UPDATE wx_messages SET reply_body = ? WHERE dedup_key = ?")
      .bind(replyBody, dedup_key)
      .run();
  }

  async insertWxMessage(input: WxMessageInput): Promise<void> {
    try {
      await this.db
        .prepare(
          "INSERT INTO wx_messages (msg_id, dedup_key, openid_hash, msg_type, content, " +
            "answer_id, reply_body, received_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          input.msg_id,
          input.dedup_key,
          input.openid_hash,
          input.msg_type,
          input.content,
          input.answer_id,
          input.reply_body,
          input.received_at,
          input.status,
        )
        .run();
    } catch (e) {
      throw asDbConflict(e);
    }
  }

  async insertWxMessageWithAnswer(
    input: WxMessageInput,
    answer: AnswerInput | null,
    task: AiTaskInput | null,
    caps: AiDailyCaps | null = null,
  ): Promise<boolean> {
    // 2026-12-24 audit: with caps, admission is decided by count
    // predicates INSIDE the batch (per-sender and global answers
    // created since day start), so concurrent callbacks cannot all
    // pass a separate count check before any of them inserts. The
    // wx_messages row is written either way (dedup/replay), carrying
    // the capped reply and no answer_id when admission is refused;
    // the task insert additionally requires the answer row to exist.
    const admitted =
      caps && answer
        ? "((SELECT COUNT(*) FROM answers WHERE openid_hash = ? AND created_at >= ?) < ? " +
          "AND (SELECT COUNT(*) FROM answers WHERE created_at >= ?) < ?)"
        : null;
    const admittedBinds =
      caps && answer
        ? [answer.openid_hash, caps.dayStartMs, caps.perSenderDailyCap, caps.dayStartMs, caps.globalDailyCap]
        : [];
    const statements: D1PreparedStatement[] = [
      admitted && caps
        ? this.db
            .prepare(
              "INSERT INTO wx_messages (msg_id, dedup_key, openid_hash, msg_type, content, " +
                "answer_id, reply_body, received_at, status) SELECT ?, ?, ?, ?, ?, " +
                `CASE WHEN ${admitted} THEN ? ELSE NULL END, ` +
                `CASE WHEN ${admitted} THEN ? ELSE ? END, ?, ` +
                `CASE WHEN ${admitted} THEN ? ELSE 'replied' END`,
            )
            .bind(
              input.msg_id,
              input.dedup_key,
              input.openid_hash,
              input.msg_type,
              input.content,
              ...admittedBinds,
              input.answer_id,
              ...admittedBinds,
              input.reply_body,
              caps.cappedReplyBody,
              input.received_at,
              ...admittedBinds,
              input.status,
            )
        : this.db
            .prepare(
              "INSERT INTO wx_messages (msg_id, dedup_key, openid_hash, msg_type, content, " +
                "answer_id, reply_body, received_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              input.msg_id,
              input.dedup_key,
              input.openid_hash,
              input.msg_type,
              input.content,
              input.answer_id,
              input.reply_body,
              input.received_at,
              input.status,
            ),
    ];
    if (answer) {
      statements.push(
        admitted
          ? this.db
              .prepare(
                "INSERT INTO answers (id, openid_hash, question, body, token_hash, status, " +
                  "created_at, expires_at, view_count) SELECT ?, ?, ?, NULL, ?, ?, ?, ?, 0 " +
                  `WHERE ${admitted}`,
              )
              .bind(
                answer.id,
                answer.openid_hash,
                answer.question,
                answer.token_hash,
                answer.status,
                answer.created_at,
                answer.expires_at,
                ...admittedBinds,
              )
          : this.db
              .prepare(
                "INSERT INTO answers (id, openid_hash, question, body, token_hash, status, " +
                  "created_at, expires_at, view_count) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0)",
              )
              .bind(
                answer.id,
                answer.openid_hash,
                answer.question,
                answer.token_hash,
                answer.status,
                answer.created_at,
                answer.expires_at,
              ),
      );
    }
    if (task) {
      statements.push(
        admitted && answer
          ? this.db
              .prepare(
                "INSERT INTO ai_tasks (task_id, openid_hash, question, answer_id, status, " +
                  // Keyed on this call's answer row (id + created_at):
                  // the cap predicate must NOT be re-evaluated here,
                  // it would count the answer inserted just above.
                  "attempts, created_at, finished_at) SELECT ?, ?, ?, ?, 'pending', 0, ?, NULL " +
                  "WHERE EXISTS (SELECT 1 FROM answers WHERE id = ? AND created_at = ?)",
              )
              .bind(
                task.task_id,
                task.openid_hash,
                task.question,
                task.answer_id,
                task.created_at,
                answer.id,
                answer.created_at,
              )
          : this.db
              .prepare(
                "INSERT INTO ai_tasks (task_id, openid_hash, question, answer_id, status, " +
                  "attempts, created_at, finished_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL)",
              )
              .bind(task.task_id, task.openid_hash, task.question, task.answer_id, task.created_at),
      );
    }
    try {
      const results = await this.db.batch(statements);
      // Statement 1 is the answer insert when an answer was supplied.
      if (admitted) return (results[1]?.meta?.changes ?? 0) > 0;
      return true;
    } catch (e) {
      throw asDbConflict(e);
    }
  }
  async getAnswerByTokenHash(token_hash: string): Promise<AnswerRow | null> {
    const row = await this.db
      .prepare(
        "SELECT id, openid_hash, question, body, token_hash, status, created_at, " +
          "expires_at, view_count, retry_count FROM answers WHERE token_hash = ?",
      )
      .bind(token_hash)
      .first<AnswerRow>();
    return row ?? null;
  }

  async bumpAnswerViewCount(token_hash: string): Promise<void> {
    await this.db
      .prepare("UPDATE answers SET view_count = view_count + 1 WHERE token_hash = ?")
      .bind(token_hash)
      .run();
  }

  // --- AI long answers (M6) -----------------------------------------------

  private static readonly AI_TASK_COLUMNS =
    "task_id, openid_hash, question, answer_id, status, attempts, created_at, finished_at";

  async getAiTaskById(task_id: string): Promise<AiTaskRow | null> {
    const row = await this.db
      .prepare(`SELECT ${D1ShopDb.AI_TASK_COLUMNS} FROM ai_tasks WHERE task_id = ?`)
      .bind(task_id)
      .first<AiTaskRow>();
    return row ?? null;
  }

  async getAiTaskByAnswerId(answer_id: string): Promise<AiTaskRow | null> {
    const row = await this.db
      .prepare(`SELECT ${D1ShopDb.AI_TASK_COLUMNS} FROM ai_tasks WHERE answer_id = ?`)
      .bind(answer_id)
      .first<AiTaskRow>();
    return row ?? null;
  }

  async markTaskProcessing(
    task_id: string,
    nowMs: number = Date.now(),
    leaseMs: number = 10 * 60 * 1000,
  ): Promise<{ claimed: boolean; attempts: number }> {
    // 2026-12-24 audit: conditional claim — only from 'pending', or
    // from a 'processing' claim whose lease expired (created_at is
    // restamped on claim, so it is the lease start; the 10-minute
    // default lease exceeds the consumer's worst case of 3 attempts
    // x 60s + backoff). Duplicate deliveries lose the claim and ack
    // without generating.
    const claimed = await this.db
      .prepare(
        "UPDATE ai_tasks SET status = 'processing', attempts = attempts + 1, created_at = ? " +
          "WHERE task_id = ? AND (status = 'pending' " +
          "OR (status = 'processing' AND created_at <= ?))",
      )
      .bind(nowMs, task_id, nowMs - leaseMs)
      .run();
    const row = await this.db
      .prepare("SELECT attempts FROM ai_tasks WHERE task_id = ?")
      .bind(task_id)
      .first<{ attempts: number }>();
    return { claimed: (claimed.meta?.changes ?? 0) > 0, attempts: row?.attempts ?? 0 };
  }

  async finishAiAnswer(
    token_hash: string,
    outcome: { status: "ready"; body: string } | { status: "failed" },
    nowMs: number,
  ): Promise<boolean> {
    // 2026-12-24 audit: conditional on the answer still being
    // 'pending' — a duplicate/late finisher cannot overwrite a
    // ready/failed answer. The task update is guarded the same way
    // (task not finished, answer now in this outcome's state), so a
    // losing finisher does not flip the task either.
    const taskStatus = outcome.status === "ready" ? "done" : "failed";
    const statements: D1PreparedStatement[] = [
      outcome.status === "ready"
        ? this.db
            .prepare(
              "UPDATE answers SET status = 'ready', body = ? " +
                "WHERE token_hash = ? AND status = 'pending'",
            )
            .bind(outcome.body, token_hash)
        : this.db
            .prepare("UPDATE answers SET status = 'failed' WHERE token_hash = ? AND status = 'pending'")
            .bind(token_hash),
      outcome.status === "ready"
        ? this.db
            .prepare(
              "UPDATE ai_tasks SET status = ?, finished_at = ? WHERE answer_id = ? " +
                "AND status IN ('pending', 'processing') AND EXISTS (" +
                "SELECT 1 FROM answers WHERE token_hash = ? AND status = 'ready' AND body = ?)",
            )
            .bind(taskStatus, nowMs, token_hash, token_hash, outcome.body)
        : this.db
            .prepare(
              "UPDATE ai_tasks SET status = ?, finished_at = ? WHERE answer_id = ? " +
                "AND status IN ('pending', 'processing') AND EXISTS (" +
                "SELECT 1 FROM answers WHERE token_hash = ? AND status = 'failed')",
            )
            .bind(taskStatus, nowMs, token_hash, token_hash),
    ];
    const results = await this.db.batch(statements);
    return (results[0]?.meta?.changes ?? 0) > 0;
  }
  async countAnswersCreatedSince(openidHash: string | null, sinceMs: number): Promise<number> {
    const row =
      openidHash === null
        ? await this.db
            .prepare("SELECT COUNT(*) AS n FROM answers WHERE created_at >= ?")
            .bind(sinceMs)
            .first<{ n: number }>()
        : await this.db
            .prepare("SELECT COUNT(*) AS n FROM answers WHERE openid_hash = ? AND created_at >= ?")
            .bind(openidHash, sinceMs)
            .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async sweepStaleAi(
    nowMs: number,
    staleOlderThanMs: number,
  ): Promise<{ answers: number; tasks: number }> {
    const cutoff = nowMs - staleOlderThanMs;
    const answerRes = await this.db
      .prepare("UPDATE answers SET status = 'failed' WHERE status = 'pending' AND created_at < ?")
      .bind(cutoff)
      .run();
    const taskRes = await this.db
      .prepare(
        "UPDATE ai_tasks SET status = 'failed', finished_at = ? " +
          "WHERE status IN ('pending', 'processing') AND created_at < ?",
      )
      .bind(nowMs, cutoff)
      .run();
    return {
      answers: answerRes.meta?.changes ?? 0,
      tasks: taskRes.meta?.changes ?? 0,
    };
  }

  async resetAnswerForRetry(token_hash: string, nowMs: number, maxRetries: number): Promise<boolean> {
    // One batch: the conditional claim (2026-12-24 audit) bumps the
    // counter and reopens the answer with a fresh clock (so the
    // sweep's staleness test does not fail it at once) only while it
    // is failed, unexpired, and under the retry cap. The task reopen
    // is guarded the same way — it fires only for the claim that just
    // landed (answer pending with this call's clock, task still
    // failed) — so a losing concurrent retry changes nothing.
    const results = await this.db.batch([
      this.db
        .prepare(
          "UPDATE answers SET status = 'pending', body = NULL, created_at = ?, " +
            "retry_count = retry_count + 1 WHERE token_hash = ? " +
            "AND status = 'failed' AND retry_count < ? AND expires_at > ?",
        )
        .bind(nowMs, token_hash, maxRetries, nowMs),
      this.db
        .prepare(
          "UPDATE ai_tasks SET status = 'pending', attempts = 0, finished_at = NULL, " +
            "created_at = ? WHERE answer_id = ? AND status = 'failed' AND EXISTS (" +
            "SELECT 1 FROM answers WHERE token_hash = ? AND status = 'pending' AND created_at = ?)",
        )
        .bind(nowMs, token_hash, token_hash, nowMs),
    ]);
    return (results[0]?.meta?.changes ?? 0) > 0;
  }

  async getLatestReportRun(): Promise<{
    shop_date: string;
    status: string;
    sent_at: number | null;
  } | null> {
    const row = await this.db
      .prepare("SELECT shop_date, status, sent_at FROM report_runs ORDER BY shop_date DESC LIMIT 1")
      .first<{ shop_date: string; status: string; sent_at: number | null }>();
    return row ?? null;
  }
}

/** Maps a D1/SQLite constraint failure to DbConflictError; rethrows the rest. */
export function asDbConflict(e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  if (/UNIQUE constraint failed|PRIMARY KEY|already exists/i.test(msg)) {
    return new DbConflictError(msg);
  }
  return e instanceof Error ? e : new Error(msg);
}

// --- In-memory fake (tests) ----------------------------------------------

interface StoredToken {
  order_uuid: string;
  expires_at: number;
}

export class MemoryShopDb implements ShopDb {
  private readonly settings = new Map<string, string>();
  private readonly products = new Map<string, ProductRow>();
  private readonly productLines = new Map<string, ProductLineRow>();
  private readonly announcements = new Map<string, AnnouncementRow>();
  private readonly orders = new Map<string, OrderRow>();
  private readonly tokens = new Map<string, StoredToken>();
  private readonly counters = new Map<string, number>();
  private readonly events = new Map<string, OrderEventRow[]>();
  private readonly sessions = new Map<string, SessionRow>();
  private readonly bindCodes = new Map<
    string,
    { identity_id: string; expires_at: number; used: number; role: string }
  >();
  private readonly identities = new Set<string>();
  private readonly outbox: OutboxRow[] = [];
  private nextOutboxId = 1;
  private readonly wxMessages = new Map<string, WxMessageRow>();
  private readonly answers = new Map<string, AnswerRow>();
  private readonly aiTasks = new Map<string, AiTaskRow>();

  constructor(seed?: {
    settings?: Record<string, string>;
    products?: ProductRow[];
    productLines?: ProductLineRow[];
    announcements?: AnnouncementRow[];
  }) {
    for (const [k, v] of Object.entries(seed?.settings ?? {})) this.settings.set(k, v);
    for (const p of seed?.products ?? []) this.products.set(p.product_id, { ...p });
    for (const l of seed?.productLines ?? []) this.productLines.set(l.line_id, { ...l });
    for (const a of seed?.announcements ?? []) this.announcements.set(a.slug, { ...a });
  }

  async setSetting(key: string, value: string): Promise<void> {
    this.settings.set(key, value);
  }

  /** Testing seam: simulates an admin moving an order (M3 owns this for real). */
  setOrderStatus(order_uuid: string, order_status: string): void {
    const order = this.orders.get(order_uuid);
    if (!order) throw new Error(`No such order: ${order_uuid}`);
    order.order_status = order_status;
  }

  addProduct(product: ProductRow): void {
    this.products.set(product.product_id, { ...product });
  }

  addProductLine(line: ProductLineRow): void {
    this.productLines.set(line.line_id, { ...line });
  }

  addAnnouncement(announcement: AnnouncementRow): void {
    this.announcements.set(announcement.slug, { ...announcement });
  }

  async getSetting(key: string): Promise<string | null> {
    return this.settings.get(key) ?? null;
  }

  async listSettings(): Promise<Record<string, string>> {
    return Object.fromEntries(this.settings);
  }

  async listProducts(): Promise<ProductRow[]> {
    return [...this.products.values()].sort(
      (a, b) => a.sort_order - b.sort_order || a.product_id.localeCompare(b.product_id),
    );
  }

  async listListedProducts(): Promise<ProductRow[]> {
    return (await this.listProducts()).filter((p) => p.listed === 1);
  }

  async listProductLines(): Promise<ProductLineRow[]> {
    return [...this.productLines.values()]
      .sort((a, b) => a.sort_order - b.sort_order || a.line_id.localeCompare(b.line_id))
      .map((l) => ({ ...l }));
  }

  async upsertProductLine(line: ProductLineInput, nowMs: number): Promise<ProductLineRow> {
    void nowMs;
    const row: ProductLineRow = {
      line_id: line.line_id,
      name: line.name,
      name_en: line.name_en ?? null,
      description: line.description ?? null,
      description_en: line.description_en ?? null,
      image_key: line.image_key ?? null,
      sort_order: line.sort_order,
    };
    this.productLines.set(line.line_id, row);
    // Series-cache refresh, same as D1ShopDb.
    for (const p of this.products.values()) {
      if (p.line_id === line.line_id) {
        p.series = line.name;
        p.category = line.line_id;
      }
    }
    return { ...row };
  }

  async deleteProductLine(line_id: string, nowMs: number): Promise<boolean> {
    void nowMs;
    if (!this.productLines.has(line_id)) return false;
    for (const p of this.products.values()) {
      if (p.line_id === line_id) {
        p.line_id = null;
        p.series = null;
        p.category = null;
      }
    }
    this.productLines.delete(line_id);
    return true;
  }

  async listAnnouncements(opts?: { publishedOnly?: boolean }): Promise<AnnouncementRow[]> {
    // Same order as D1ShopDb: pinned first, then publish_date DESC,
    // created_at DESC, slug ASC as the final tie-break.
    return [...this.announcements.values()]
      .filter((a) => !opts?.publishedOnly || a.published === 1)
      .sort(
        (a, b) =>
          b.pinned - a.pinned ||
          b.publish_date.localeCompare(a.publish_date) ||
          b.created_at - a.created_at ||
          a.slug.localeCompare(b.slug),
      )
      .map((a) => ({ ...a }));
  }

  async getAnnouncement(slug: string): Promise<AnnouncementRow | null> {
    const row = this.announcements.get(slug);
    return row ? { ...row } : null;
  }

  async upsertAnnouncement(input: AnnouncementInput, nowMs: number): Promise<AnnouncementRow> {
    const existing = this.announcements.get(input.slug);
    const row: AnnouncementRow = {
      slug: input.slug,
      title: input.title,
      title_en: input.title_en ?? null,
      summary: input.summary ?? null,
      summary_en: input.summary_en ?? null,
      body: input.body ?? null,
      body_en: input.body_en ?? null,
      html_key: input.html_key ?? null,
      cover_image_key: input.cover_image_key ?? null,
      pinned: input.pinned,
      published: input.published,
      publish_date: input.publish_date,
      created_at: existing?.created_at ?? nowMs,
      updated_at: nowMs,
    };
    this.announcements.set(input.slug, row);
    return { ...row };
  }

  async deleteAnnouncement(slug: string): Promise<boolean> {
    return this.announcements.delete(slug);
  }

  async getPickupCounter(order_date: string): Promise<number> {
    return this.counters.get(order_date) ?? 0;
  }

  async getOrderByUuid(order_uuid: string): Promise<OrderRow | null> {
    const order = this.orders.get(order_uuid);
    return order ? structuredClone(order) : null;
  }

  async getOrderByTokenHash(token_hash: string): Promise<OrderRow | null> {
    const token = this.tokens.get(token_hash);
    if (!token) return null;
    const order = await this.getOrderByUuid(token.order_uuid);
    if (!order) return null;
    order.token_expires_at = token.expires_at;
    return order;
  }

  async countOpenOrders(): Promise<number> {
    return [...this.orders.values()].filter((o) => OPEN_ORDER_STATUSES.includes(o.order_status))
      .length;
  }

  async countOrdersSince(sinceMs: number): Promise<number> {
    return [...this.orders.values()].filter((o) => o.created_at >= sinceMs).length;
  }

  async createOrder(
    input: OrderInput,
    tokenHash: string,
    tokenExpiresAt: number,
    limits?: CreateOrderLimits,
  ): Promise<OrderRow> {
    // Peak limits checked and inserted with no await in between, so
    // the check-and-insert is atomic in-process (2026-12-24 audit;
    // D1ShopDb enforces the same rule inside its insert SQL).
    if (limits?.maxOpenOrders !== undefined) {
      const open = [...this.orders.values()].filter((o) =>
        OPEN_ORDER_STATUSES.includes(o.order_status),
      ).length;
      if (open >= limits.maxOpenOrders) {
        throw new DbLimitError("Peak order limit reached at insert time");
      }
    }
    if (limits?.maxOrdersPerMin !== undefined) {
      const recent = [...this.orders.values()].filter(
        (o) => o.created_at >= limits.sinceMs,
      ).length;
      if (recent >= limits.maxOrdersPerMin) {
        throw new DbLimitError("Peak order limit reached at insert time");
      }
    }
    if (this.orders.has(input.order_uuid)) {
      throw new DbConflictError(`UNIQUE constraint failed: orders.order_uuid (${input.order_uuid})`);
    }
    for (const o of this.orders.values()) {
      if (o.order_date === input.order_date && o.pickup_no === input.pickup_no) {
        throw new DbConflictError(
          `UNIQUE constraint failed: orders.order_date, orders.pickup_no (${input.order_date}, ${input.pickup_no})`,
        );
      }
    }
    const row: OrderRow = {
      order_uuid: input.order_uuid,
      request_hash: input.request_hash,
      pickup_no: input.pickup_no,
      order_date: input.order_date,
      fulfillment_mode: input.fulfillment_mode,
      customer_name: input.customer_name ?? null,
      contact: input.contact ?? null,
      requested_at: input.requested_at ?? null,
      requested_text: input.requested_text ?? null,
      fulfillment_fields: input.fulfillment_fields
        ? JSON.stringify(input.fulfillment_fields)
        : null,
      currency_unit: input.currency_unit,
      minor_unit: input.minor_unit,
      total_amount: input.total_amount,
      pay_level: input.pay_level,
      pay_status: "unpaid",
      order_status: "created",
      note: input.note ?? null,
      created_at: input.created_at,
      updated_at: input.created_at,
      items: input.items.map((item, i) => ({
        line_no: i + 1,
        product_id: item.product_id,
        name_snapshot: item.name_snapshot,
        price_amount_snapshot: item.unit_amount,
        options_snapshot: JSON.stringify(item.options),
        qty: item.qty,
        note: item.note ?? null,
      })),
      token_expires_at: null,
    };
    this.orders.set(input.order_uuid, structuredClone(row));
    this.tokens.set(tokenHash, { order_uuid: input.order_uuid, expires_at: tokenExpiresAt });
    this.counters.set(input.order_date, parseInt(input.pickup_no, 10));
    this.events.set(input.order_uuid, [
      { event: "created", actor: "customer", created_at: input.created_at },
    ]);
    this.outbox.push({
      id: this.nextOutboxId++,
      order_uuid: input.order_uuid,
      channel: "wecom",
      status: "pending",
      attempts: 0,
      created_at: input.created_at,
    });
    return structuredClone(row);
  }

  async cancelOrder(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    void actor;
    const order = this.orders.get(order_uuid);
    if (!order) return null;
    transitionOrder(order.order_status as OrderStatus, "cancelled");
    order.order_status = "cancelled";
    order.updated_at = nowMs;
    this.orders.set(order_uuid, order);
    this.events.get(order_uuid)?.push({ event: "cancelled", actor, created_at: nowMs });
    return structuredClone(order);
  }

  // --- Admin (M3) ---------------------------------------------------------

  async listOrders(filter: OrderListFilter): Promise<OrderListResult> {
    let rows = [...this.orders.values()];
    if (filter.status) rows = rows.filter((o) => o.order_status === filter.status);
    if (filter.order_date) rows = rows.filter((o) => o.order_date === filter.order_date);
    if (filter.pickupNo) rows = rows.filter((o) => o.pickup_no.includes(filter.pickupNo as string));
    if (filter.updatedSince !== undefined) {
      rows = rows.filter((o) => o.updated_at > (filter.updatedSince as number));
    }
    rows.sort((a, b) => b.created_at - a.created_at);
    const total = rows.length;
    const page = rows.slice(filter.offset, filter.offset + filter.limit);
    return { orders: page.map((o) => ({ ...structuredClone(o), items: [] })), total };
  }

  async listOrderEvents(order_uuid: string): Promise<OrderEventRow[]> {
    return structuredClone(this.events.get(order_uuid) ?? []);
  }

  async transitionOrderStatus(
    order_uuid: string,
    toStatus: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    const order = this.orders.get(order_uuid);
    if (!order) return null;
    transitionOrder(order.order_status as OrderStatus, toStatus as OrderStatus);
    // M2.1 payment-first gate (same rule as D1ShopDb).
    if (
      order.order_status === "created" &&
      toStatus === "preparing" &&
      order.pay_status !== "confirmed"
    ) {
      throw new PaymentRequiredError("请先确认支付，再开始制作");
    }
    order.order_status = toStatus;
    order.updated_at = nowMs;
    this.orders.set(order_uuid, order);
    this.events.get(order_uuid)?.push({ event: toStatus, actor, created_at: nowMs });
    return structuredClone(order);
  }

  async confirmPayment(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    const order = this.orders.get(order_uuid);
    if (!order) return null;
    if (order.pay_status !== "unpaid") {
      throw new PayStatusError(
        `Order ${order_uuid} pay_status is ${order.pay_status}, not unpaid`,
      );
    }
    // M2.1.4: see the D1 implementation — created-only.
    if (order.order_status !== "created") {
      throw new PayStatusError(
        `Order ${order_uuid} is ${order.order_status}, payment can only be confirmed while created`,
      );
    }
    order.pay_status = "confirmed";
    order.updated_at = nowMs;
    this.orders.set(order_uuid, order);
    this.events.get(order_uuid)?.push({ event: "pay_confirmed", actor, created_at: nowMs });
    return structuredClone(order);
  }

  async refundPayment(
    order_uuid: string,
    actor: string,
    nowMs: number,
  ): Promise<OrderRow | null> {
    const order = this.orders.get(order_uuid);
    if (!order) return null;
    if (order.pay_status !== "confirmed") {
      throw new PayStatusError(
        `Order ${order_uuid} pay_status is ${order.pay_status}, not confirmed`,
      );
    }
    order.pay_status = "refunded";
    order.updated_at = nowMs;
    this.orders.set(order_uuid, order);
    this.events.get(order_uuid)?.push({ event: "pay_refunded", actor, created_at: nowMs });
    return structuredClone(order);
  }

  async listConfirmedPayments(order_date: string): Promise<ConfirmedPayment[]> {
    const out: ConfirmedPayment[] = [];
    for (const order of this.orders.values()) {
      if (order.order_date !== order_date || order.pay_status !== "confirmed") continue;
      const ev = (this.events.get(order.order_uuid) ?? []).find((e) => e.event === "pay_confirmed");
      if (!ev) continue;
      out.push({
        pickup_no: order.pickup_no,
        total_amount: order.total_amount,
        pay_level: order.pay_level,
        currency_unit: order.currency_unit,
        minor_unit: order.minor_unit,
        confirmed_by: ev.actor ?? "",
        confirmed_at: ev.created_at,
      });
    }
    return out.sort((a, b) => a.confirmed_at - b.confirmed_at);
  }

  async setProductAvailable(
    product_id: string,
    available: number,
    nowMs: number,
  ): Promise<boolean> {
    const product = this.products.get(product_id);
    if (!product) return false;
    product.available = available;
    this.products.set(product_id, product);
    void nowMs;
    return true;
  }

  async setProductListed(
    product_id: string,
    listed: number,
    nowMs: number,
  ): Promise<boolean> {
    const product = this.products.get(product_id);
    if (!product) return false;
    product.listed = listed;
    this.products.set(product_id, product);
    void nowMs;
    return true;
  }

  async upsertProduct(product: ProductInput, nowMs: number): Promise<ProductRow> {
    const row: ProductRow = {
      product_id: product.product_id,
      name: product.name,
      name_en: product.name_en,
      price_amount: product.price_amount,
      category: product.category,
      series: product.series,
      line_id: product.line_id ?? null,
      badge: product.badge,
      badge_en: product.badge_en,
      tags: JSON.stringify(product.tags),
      tags_en: JSON.stringify(product.tags_en),
      description: product.description,
      description_en: product.description_en,
      option_groups: JSON.stringify(product.option_groups),
      image_key: product.image_key,
      available: product.available,
      listed: product.listed,
      sort_order: product.sort_order,
    };
    this.products.set(product.product_id, row);
    void nowMs;
    return { ...row };
  }

  async createSession(session: SessionInput): Promise<void> {
    this.sessions.set(session.idHash, {
      idHash: session.idHash,
      identity_id: session.identityId,
      role: session.role,
      expires_at: session.expiresAt,
      revoked: 0,
      created_at: session.createdAt,
    });
  }

  async createOwnerSessionIfGeneration(session: SessionInput, generation: string): Promise<boolean> {
    // No await between the check and the insert: atomic in-process,
    // mirroring the D1 conditional insert (2026-12-24 audit).
    if ((this.settings.get("admin.passphrase_generation") ?? "0") !== generation) return false;
    await this.createSession(session);
    return true;
  }

  async getSessionByHash(idHash: string): Promise<SessionRow | null> {
    const row = this.sessions.get(idHash);
    return row ? { ...row } : null;
  }

  async revokeSession(idHash: string): Promise<void> {
    const row = this.sessions.get(idHash);
    if (row) row.revoked = 1;
  }

  async revokeAllSessions(role?: string): Promise<void> {
    for (const row of this.sessions.values()) {
      if (!role || row.role === role) row.revoked = 1;
    }
  }

  async createBindCode(codeHash: string, identityId: string, expiresAt: number, role = "staff"): Promise<void> {
    this.bindCodes.set(codeHash, { identity_id: identityId, expires_at: expiresAt, used: 0, role });
  }

  async invalidateBindCodes(role: string): Promise<void> {
    for (const code of this.bindCodes.values()) {
      if (code.role === role && code.used === 0) code.used = 1;
    }
  }

  async consumeBindCode(codeHash: string, nowMs: number, role?: string): Promise<{ identityId: string; role: string } | null> {
    const code = this.bindCodes.get(codeHash);
    if (!code || code.used !== 0 || code.expires_at <= nowMs) return null;
    if (role !== undefined && code.role !== role) return null;
    // Reusable until superseded: do not mark used here.
    return { identityId: code.identity_id, role: code.role };
  }

  async joinWithBindCode(
    codeHash: string,
    nowMs: number,
    role: string,
    session: Omit<SessionInput, "identityId" | "role">,
  ): Promise<boolean> {
    // No await between the check and the inserts: atomic in-process,
    // mirroring the D1 batch.
    const code = this.bindCodes.get(codeHash);
    if (!code || code.used !== 0 || code.expires_at <= nowMs || code.role !== role) return false;
    this.identities.add(code.identity_id);
    this.sessions.set(session.idHash, {
      idHash: session.idHash,
      identity_id: code.identity_id,
      role: code.role,
      expires_at: session.expiresAt,
      revoked: 0,
      created_at: session.createdAt,
    });
    return true;
  }

  async rotateBindCode(role: string, codeHash: string, identityId: string, expiresAt: number): Promise<void> {
    for (const code of this.bindCodes.values()) {
      if (code.role === role && code.used === 0) code.used = 1;
    }
    for (const row of this.sessions.values()) {
      if (row.role === role) row.revoked = 1;
    }
    this.bindCodes.set(codeHash, { identity_id: identityId, expires_at: expiresAt, used: 0, role });
  }

  async createIdentity(id: string, _openidHash?: string | null): Promise<void> {
    this.identities.add(id);
    void _openidHash;
  }

  async listPendingOutbox(limit: number, staleSendingBeforeMs?: number): Promise<OutboxRow[]> {
    return this.outbox
      .filter(
        (r) =>
          r.status === "pending" ||
          (r.status === "sending" &&
            staleSendingBeforeMs !== undefined &&
            r.created_at <= staleSendingBeforeMs),
      )
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async claimOutbox(id: number, nowMs: number, staleMs: number): Promise<boolean> {
    // Same conditional claim as D1ShopDb (2026-12-24 audit); no await
    // between check and flip, so exactly one caller wins in-process.
    const row = this.outbox.find((r) => r.id === id);
    if (!row) return false;
    if (row.status === "pending" || (row.status === "sending" && row.created_at <= nowMs - staleMs)) {
      row.status = "sending";
      row.created_at = nowMs;
      return true;
    }
    return false;
  }

  async markOutbox(id: number, status: string, attempts: number): Promise<void> {
    const row = this.outbox.find((r) => r.id === id);
    if (row) {
      row.status = status;
      row.attempts = attempts;
    }
  }

  async countPendingOutbox(): Promise<number> {
    return this.outbox.filter((r) => r.status === "pending").length;
  }

  async countFailedOutbox(): Promise<number> {
    return this.outbox.filter((r) => r.status === "failed").length;
  }

  async countOrdersByStatus(order_date: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const o of this.orders.values()) {
      if (o.order_date !== order_date) continue;
      out[o.order_status] = (out[o.order_status] ?? 0) + 1;
    }
    return out;
  }

  async countProducts(): Promise<{ total: number; available: number }> {
    const rows = [...this.products.values()];
    return { total: rows.length, available: rows.filter((p) => p.available === 1).length };
  }

  async countFailedAnswers(): Promise<number> {
    return [...this.answers.values()].filter((a) => a.status === "failed").length;
  }

  async getLatestWxMessageAt(): Promise<number | null> {
    let latest: number | null = null;
    for (const row of this.wxMessages.values()) {
      if (latest === null || row.received_at > latest) latest = row.received_at;
    }
    return latest;
  }

  // --- WeChat Official Account (M4) ---------------------------------------

  async getWxMessageByDedupKey(dedup_key: string): Promise<WxMessageRow | null> {
    const row = this.wxMessages.get(dedup_key);
    return row ? { ...row } : null;
  }

  async updateWxMessageReplyBody(dedup_key: string, replyBody: string): Promise<void> {
    const row = this.wxMessages.get(dedup_key);
    if (row) row.reply_body = replyBody;
  }

  async insertWxMessage(input: WxMessageInput): Promise<void> {
    if (this.wxMessages.has(input.dedup_key) || [...this.wxMessages.values()].some((r) => r.msg_id === input.msg_id)) {
      throw new DbConflictError(`Duplicate wx_messages dedup_key: ${input.dedup_key}`);
    }
    this.wxMessages.set(input.dedup_key, { ...input });
  }

  async insertWxMessageWithAnswer(
    input: WxMessageInput,
    answer: AnswerInput | null,
    task: AiTaskInput | null,
    caps: AiDailyCaps | null = null,
  ): Promise<boolean> {
    // 2026-12-24 audit: cap admission is decided synchronously with
    // the insert (no await in between), mirroring the D1 conditional
    // insert. A refused admission still stores the wx_messages row
    // (capped reply, no answer_id) for dedup/replay.
    let admitted = true;
    if (caps && answer) {
      let perSender = 0;
      let global = 0;
      for (const a of this.answers.values()) {
        if (a.created_at < caps.dayStartMs) continue;
        global += 1;
        if (a.openid_hash === answer.openid_hash) perSender += 1;
      }
      admitted = perSender < caps.perSenderDailyCap && global < caps.globalDailyCap;
    }
    // Emulate the atomic batch: check every conflict before writing any row.
    if (this.wxMessages.has(input.dedup_key) || [...this.wxMessages.values()].some((r) => r.msg_id === input.msg_id)) {
      throw new DbConflictError(`Duplicate wx_messages dedup_key: ${input.dedup_key}`);
    }
    if (admitted && answer && this.answers.has(answer.token_hash)) {
      throw new DbConflictError(`Duplicate answers token_hash: ${answer.token_hash}`);
    }
    if (admitted && answer && [...this.answers.values()].some((a) => a.id === answer.id)) {
      throw new DbConflictError(`Duplicate answers id: ${answer.id}`);
    }
    // M6 consumes pending ai_tasks rows (no list API yet); stored for parity.
    this.wxMessages.set(
      input.dedup_key,
      admitted || !caps
        ? { ...input }
        : { ...input, answer_id: null, reply_body: caps.cappedReplyBody, status: "replied" },
    );
    if (admitted && answer) {
      this.answers.set(answer.token_hash, { ...answer, body: null, view_count: 0, retry_count: 0 });
    }
    if (admitted && task) {
      this.aiTasks.set(task.task_id, {
        ...task,
        status: "pending",
        attempts: 0,
        finished_at: null,
      });
    }
    return admitted;
  }
  async getAnswerByTokenHash(token_hash: string): Promise<AnswerRow | null> {
    const row = this.answers.get(token_hash);
    return row ? { ...row } : null;
  }

  async bumpAnswerViewCount(token_hash: string): Promise<void> {
    const row = this.answers.get(token_hash);
    if (row) row.view_count += 1;
  }

  // --- AI long answers (M6) -----------------------------------------------

  async getAiTaskById(task_id: string): Promise<AiTaskRow | null> {
    const row = this.aiTasks.get(task_id);
    return row ? { ...row } : null;
  }

  async getAiTaskByAnswerId(answer_id: string): Promise<AiTaskRow | null> {
    for (const row of this.aiTasks.values()) {
      if (row.answer_id === answer_id) return { ...row };
    }
    return null;
  }

  async markTaskProcessing(
    task_id: string,
    nowMs: number = Date.now(),
    leaseMs: number = 10 * 60 * 1000,
  ): Promise<{ claimed: boolean; attempts: number }> {
    // 2026-12-24 audit: conditional claim, no await between check and
    // mutation — mirrors the D1 UPDATE (see D1ShopDb).
    const row = this.aiTasks.get(task_id);
    if (!row) return { claimed: false, attempts: 0 };
    const claimable =
      row.status === "pending" ||
      (row.status === "processing" && row.created_at <= nowMs - leaseMs);
    if (!claimable) return { claimed: false, attempts: row.attempts };
    row.status = "processing";
    row.attempts += 1;
    row.created_at = nowMs;
    return { claimed: true, attempts: row.attempts };
  }

  async finishAiAnswer(
    token_hash: string,
    outcome: { status: "ready"; body: string } | { status: "failed" },
    nowMs: number,
  ): Promise<boolean> {
    // 2026-12-24 audit: only a 'pending' answer can be finished; a
    // ready/failed answer (and its task) is never overwritten.
    const answer = this.answers.get(token_hash);
    if (!answer || answer.status !== "pending") return false;
    answer.status = outcome.status;
    if (outcome.status === "ready") answer.body = outcome.body;
    for (const task of this.aiTasks.values()) {
      if (
        task.answer_id === token_hash &&
        (task.status === "pending" || task.status === "processing")
      ) {
        task.status = outcome.status === "ready" ? "done" : "failed";
        task.finished_at = nowMs;
      }
    }
    return true;
  }
  async countAnswersCreatedSince(openidHash: string | null, sinceMs: number): Promise<number> {
    let n = 0;
    for (const a of this.answers.values()) {
      if (a.created_at < sinceMs) continue;
      if (openidHash !== null && a.openid_hash !== openidHash) continue;
      n += 1;
    }
    return n;
  }

  async sweepStaleAi(
    nowMs: number,
    staleOlderThanMs: number,
  ): Promise<{ answers: number; tasks: number }> {
    const cutoff = nowMs - staleOlderThanMs;
    let answers = 0;
    let tasks = 0;
    for (const a of this.answers.values()) {
      if (a.status === "pending" && a.created_at < cutoff) {
        a.status = "failed";
        answers += 1;
      }
    }
    for (const t of this.aiTasks.values()) {
      if ((t.status === "pending" || t.status === "processing") && t.created_at < cutoff) {
        t.status = "failed";
        t.finished_at = nowMs;
        tasks += 1;
      }
    }
    return { answers, tasks };
  }

  async resetAnswerForRetry(token_hash: string, nowMs: number, maxRetries: number): Promise<boolean> {
    // No await between the check and the mutation: atomic in-process,
    // mirroring the D1 conditional claim (2026-12-24 audit).
    const answer = this.answers.get(token_hash);
    if (
      !answer ||
      answer.status !== "failed" ||
      answer.retry_count >= maxRetries ||
      answer.expires_at <= nowMs
    ) {
      return false;
    }
    answer.retry_count += 1;
    answer.status = "pending";
    answer.body = null;
    answer.created_at = nowMs;
    for (const task of this.aiTasks.values()) {
      if (task.answer_id === token_hash && task.status === "failed") {
        task.status = "pending";
        task.attempts = 0;
        task.finished_at = null;
        task.created_at = nowMs;
      }
    }
    return true;
  }

  async getLatestReportRun(): Promise<{
    shop_date: string;
    status: string;
    sent_at: number | null;
  } | null> {
    return null; // Daily report lands in M7.
  }
}
