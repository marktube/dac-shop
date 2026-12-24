// Queue consumer for long AI answers (M6, DESIGN.md §4.2).
// The WeChat callback only writes the pending answer + task and sends
// one queue message; this consumer does the slow work: load the task,
// generate with a 60s timeout and 2 backoff retries, write the result
// back to D1. Every message is acked exactly once it is accounted for
// — success, final failure, duplicate delivery, or a malformed body —
// so nothing retries forever at the queue level (the dead-letter path
// is the D1 `failed` state, visible on /admin).

import { loadShopConfig, type ShopConfig } from "../web/config.ts";
import type { ShopDb } from "../web/db.ts";
import { buildSystemPrompt } from "./prompt.ts";
import {
  AI_CONSUMER_BACKOFF_MS,
  AI_CONSUMER_MAX_RETRIES,
  AI_CONSUMER_TIMEOUT_MS,
  providerFromBinding,
  withTimeout,
  type AiBindingLike,
  type AiProvider,
} from "./workersai.ts";

/** The queue message the WeChat callback sends (one per long answer). */
export interface AiQueueMessage {
  task_id: string;
  answer_id: string;
}

/** Structural queue batch/message types (the repo has no
 *  @cloudflare/workers-types; the real MessageBatch satisfies these). */
export interface QueueMessageLike<Body> {
  body: Body;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike<Body> {
  messages: QueueMessageLike<Body>[];
}

export interface AiConsumerDeps {
  db: ShopDb;
  /** Workers AI binding (production); null when unbound. */
  aiBinding?: AiBindingLike | null | undefined;
  /** Ready provider (tests inject a stub); wins over aiBinding. */
  aiProvider?: AiProvider | null | undefined;
  /** Clock override (tests). */
  now?: (() => number) | undefined;
  /** Backoff delays before the 1st/2nd retry; tests pass [0, 0]. */
  backoffMs?: number[] | undefined;
  /** Per-attempt generation timeout; tests pass a small value. */
  timeoutMs?: number | undefined;
}

const MAX_ANSWER_BODY_CHARS = 4_000;

/** Processing-claim lease (2026-12-24 audit): a 'processing' task may
 *  be reclaimed only once its claim is this old. 10 minutes exceeds
 *  the worst-case generation (3 attempts x 60s timeout + 1s/3s
 *  backoff ≈ 3.1 min), so a live claim is never stolen, while a
 *  crashed claimer does not strand the answer until the 15-minute
 *  sweep. The claim restamps ai_tasks.created_at (see db.ts). */
export const AI_TASK_CLAIM_LEASE_MS = 10 * 60 * 1000;

function isAiQueueMessage(body: unknown): body is AiQueueMessage {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Record<string, unknown>;
  return typeof b["task_id"] === "string" && typeof b["answer_id"] === "string";
}

/** Generates one answer with the consumer's budget: up to 1 + 2
 *  attempts, each with a 60s timeout, with backoff between attempts.
 *  A single attempt already tries primary then fallback inside the
 *  provider; these retries are for transient failures of the whole
 *  generation (timeout, capacity, 5xx). */
export async function generateWithRetries(
  provider: AiProvider,
  system: string,
  question: string,
  opts: { timeoutMs?: number | undefined; backoffMs?: number[] | undefined } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? AI_CONSUMER_TIMEOUT_MS;
  const backoffMs = opts.backoffMs ?? AI_CONSUMER_BACKOFF_MS;
  let lastError: unknown = new Error("AI generation failed");
  for (let attempt = 0; attempt <= AI_CONSUMER_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1] ?? 0),
      );
    }
    try {
      return await withTimeout(
        (signal) => provider.generateText({ system, question, signal }),
        timeoutMs,
      );
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

/** Processes one queue batch. Config is reloaded per message
 *  (2026-12-24 audit) so the ai.enabled kill switch and model choice
 *  are never stale across a long sequential batch; messages are
 *  handled in turn (one generation at a time keeps the per-message
 *  budget predictable). */
export async function processAiQueueBatch(
  batch: QueueBatchLike<AiQueueMessage>,
  deps: AiConsumerDeps,
): Promise<void> {
  const db = deps.db;
  const now = (): number => (deps.now ? deps.now() : Date.now());

  for (const msg of batch.messages) {
    if (!isAiQueueMessage(msg.body)) {
      console.error("AI queue consumer: malformed message, dropping it");
      msg.ack();
      continue;
    }
    const { task_id, answer_id } = msg.body;
    try {
      const task = await db.getAiTaskById(task_id);
      const answer = await db.getAnswerByTokenHash(answer_id);
      if (!task || !answer) {
        msg.ack();
        continue;
      }
      // 2026-12-24 audit: the message must name the answer the task
      // actually produces — never write one customer's generation
      // into another customer's answer row.
      if (task.answer_id !== answer_id) {
        console.error(
          `AI queue consumer: task ${task_id} does not belong to answer ${answer_id}, dropping it`,
        );
        msg.ack();
        continue;
      }
      // At-least-once delivery: a redelivery of an already finished
      // task, or a task whose answer is already ready/failed, is a
      // no-op — ack without generating again.
      if (task.status === "done" || answer.status === "ready" || answer.status === "failed") {
        msg.ack();
        continue;
      }
      // Reload config for THIS message (2026-12-24 audit): the kill
      // switch must stop queued work, not just new questions.
      const config: ShopConfig = await loadShopConfig(db);
      if (!config.ai.enabled) {
        // Fail the queued answer closed without calling the provider;
        // the /a/ retry button can re-queue it once AI is back on.
        await db.finishAiAnswer(answer_id, { status: "failed" }, now());
        msg.ack();
        continue;
      }
      const provider =
        deps.aiProvider ?? providerFromBinding(deps.aiBinding ?? null, config.ai);
      if (!provider) {
        // No AI configured: fail closed, do not leave the customer
        // waiting on a pending answer the sweep would only fail later.
        await db.finishAiAnswer(answer_id, { status: "failed" }, now());
        msg.ack();
        continue;
      }
      const system = await buildSystemPrompt(db, config);
      // Atomic claim (2026-12-24 audit): only the claim winner of a
      // duplicate delivery generates; losers ack without spending.
      const claim = await db.markTaskProcessing(task_id, now(), AI_TASK_CLAIM_LEASE_MS);
      if (!claim.claimed) {
        msg.ack();
        continue;
      }
      const question = task.question || answer.question || "";
      let text: string;
      try {
        text = await generateWithRetries(provider, system, question, {
          timeoutMs: deps.timeoutMs,
          backoffMs: deps.backoffMs,
        });
      } catch (e) {
        console.error(`AI queue consumer: generation failed for task ${task_id}:`, e);
        await db.finishAiAnswer(answer_id, { status: "failed" }, now());
        msg.ack();
        continue;
      }
      await db.finishAiAnswer(
        answer_id,
        { status: "ready", body: text.slice(0, MAX_ANSWER_BODY_CHARS) },
        now(),
      );
      msg.ack();
    } catch (e) {
      // A DB failure mid-message must not kill the whole batch — but
      // the message is NOT acked, so the queue retries it (up to
      // max_retries, then the dead-letter queue). The D1 write that
      // failed is retried, not silently dropped. A claimed task whose
      // finish write failed becomes reclaimable after the lease.
      console.error(`AI queue consumer: failed to process task ${task_id}:`, e);
      msg.retry();
    }
  }
}
