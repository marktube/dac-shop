// Cron sweep for stale AI answers (M6, DESIGN.md §4.2).
// The queue consumer normally finishes every task within minutes. A
// task that is still pending/processing long after that means the
// queue message was lost, the consumer crashed, or the provider never
// answered — the customer would otherwise wait on "正在生成答案…" for
// the full 72h link lifetime. The sweep fails those rows so the /a/
// page shows the failure state (with its retry button) and /admin
// sees the failure count.

import type { ShopDb } from "../web/db.ts";

/** A pending answer / pending-or-processing task older than this is
 *  stale. 15 minutes is far past the consumer's worst case (60s
 *  timeout + 2 backoff retries ≈ 4 minutes) and far short of the 72h
 *  answer lifetime, so a genuinely in-flight generation is never
 *  swept. */
export const AI_STALE_AFTER_MS = 15 * 60 * 1000;

/** Marks stale pending answers and stale pending/processing tasks as
 *  failed. Returns how many rows changed. */
export async function sweepStaleAi(
  db: ShopDb,
  nowMs: number,
  staleOlderThanMs: number = AI_STALE_AFTER_MS,
): Promise<{ answers: number; tasks: number }> {
  return db.sweepStaleAi(nowMs, staleOlderThanMs);
}
