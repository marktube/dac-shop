# M6 — AI long answers via Workers AI

M6 finishes the M4 long-answer flow: a free-text question to the Official
Account is answered by AI. The placeholder + `/a/:token` link from M4 stays
as the fallback; M6 adds a ~3s inline attempt, a queue consumer, a cron
sweep, a retry button, per-sender/global daily caps, a kill switch, and
AI-generated labelling. Short commands and ordering are untouched.

## Provider: Workers AI (chosen 2026-12-03)

The user chose Workers AI over DeepSeek and NVIDIA NIM. It needs **no new
key and no Worker secret**: the Worker calls the AI binding
(`env.AI.run(model, { messages })`) directly. The deploy token is never a
runtime secret, and the Workers AI REST API is not called from the Worker.

**Correction to the task brief (docs-verified, not guessed):** the brief
said `[[ai]]`, but Cloudflare's wrangler reference states `[ai]` is a
single table — `[[ai]]` (array syntax) is rejected by Wrangler. This
implementation uses:

```toml
[ai]
binding = "AI"
```

**Models (verified live against the Workers AI catalog on 2026-12-03;
use exactly these IDs):**

| Role | Model | Why |
| --- | --- | --- |
| Primary | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Returns a top-level `response` with real Chinese text, finish "stop" — verified by a live inference call |
| Fallback | `@cf/mistralai/mistral-small-3.1-24b-instruct` | Same shape, real Chinese text, finish "stop" — verified by a live inference call |

Deliberately NOT used (all verified live, not just by the catalog):
- `@cf/qwen/qwen3.8-27b` — a reasoning model: it spends its tokens on
  a `reasoning` trace, returns empty `content` and no top-level
  `response`, so every call would fail over to the fallback. (It was
  the first primary; swapped out after the live smoke test.)
- `@cf/deepseek-ai/deepseek-v4.1-flash-1017` — the user flagged it timed
  out twice on NVIDIA NIM.
- `@cf/zai-org/glm-4.7-flash` — returned an empty response (finish
  "length", no content) in a live smoke test.

A model only counts when a live inference call returns real text —
being listed in the catalog is not enough. The extractor also accepts
the OpenAI-style `{ choices: [{ message: { content } }] }` shape as a
fallback, so a future model that returns only that shape still works.

Provider and model IDs are settings (`ai.provider`, `ai.text_model`,
`ai.fallback_model`) with the above as defaults, so a future swap is a
settings change, not a code change. The system prompt is rendered from
the brand template (`{{brand_name}}`, `{{menu}}`) — no hardcoded shop
name anywhere in code (the leak check enforces it).

## What was built

- `adapters/ai/workersai.ts` — provider-shaped adapter. `AiProvider`
  (`generateText({ system, question })`) is interface-shaped so a future
  OpenAI-compatible provider can slot in beside it. `WorkersAiProvider`
  calls the primary model, tries the fallback once on failure, and
  rethrows the primary error if the fallback also fails. Response shape
  handled: `{ response: "..." }`; an empty or malformed response counts
  as failure. `withTimeout` (AbortController + race) rejects at the
  deadline even if the callee ignores the signal. Timeouts:
  `AI_INLINE_TIMEOUT_MS = 3000`, `AI_CONSUMER_TIMEOUT_MS = 60000`,
  `AI_CONSUMER_MAX_RETRIES = 2`, backoff `[1000, 3000]` ms.
- `adapters/ai/prompt.ts` — `renderSystemPrompt`, `buildMenuText`
  (available products only, name + formatted price + description;
  "(菜单暂未公布)" when empty), `buildSystemPrompt` (live config + live
  menu).
- `adapters/ai/consumer.ts` — `processAiQueueBatch`. Per message:
  malformed → ack/drop; missing task/answer or already done/ready/failed
  → ack (at-least-once idempotency); no provider → finish failed + ack;
  else mark processing, build the prompt, `generateWithRetries` (1 + 2
  attempts, 60s timeout each, backoff), finish ready (body capped at
  4,000 chars) or failed + ack. A DB failure mid-message calls
  `msg.retry()` (not acked, so the queue retries up to `max_retries`
  then the dead-letter queue).
- `adapters/ai/sweep.ts` — `sweepStaleAi`, `AI_STALE_AFTER_MS = 15 min`
  (far past the consumer's worst case ~4 min, far short of the 72h
  answer lifetime). Marks stale pending answers and
  pending/processing tasks failed.
- `adapters/wechat/index.ts` —
  - **Inline ~3s attempt:** on a long question, after the D1 batch the
    handler tries generating inline. On success it marks the answer
    ready, rewrites the stored `reply_body` to the AI text + label (so a
    WeChat retry replays the same AI body, per the design's replay
    guarantee), and replies with the AI body directly. On failure or
    timeout it sends `{task_id, answer_id}` to the queue and replies
    with the placeholder + link (M4 behaviour). A queue-send failure is
    logged, never fatal to the reply.
  - **Caps + kill switch (checked before any rows are written):**
    `ai.enabled` = "0" → polite "AI 回答已暂停，欢迎到店咨询。" and no
    answer/task rows; per-sender daily cap (`ai.per_sender_daily_cap`,
    default 10) or global daily cap (`ai.daily_cap`, default 100) reached
    → "今天的 AI 回答次数用完了，明天再来问我吧。" and no rows. The day
    boundary is 00:00 in the shop timezone (`shopDayStartMs`).
  - **AI labelling:** `AI_GENERATED_LABEL = "本回答由 AI 生成，仅供参考。"`
    appears on the ready `/a/` page and on the inline reply.
  - **`/a/` retry button:** the failed state shows a retry form
    (`POST /a/:token/retry`) with remaining retries ("还可以重试 N 次")
    or "重试次数已用完，请重新向公众号提问。" when exhausted.
    `handleAnswerRetry`: POST-only (405 otherwise), failed-only (409 for
    pending/ready), capped at `ai.max_retries_per_answer` (default 2)
    per answer, AI-disabled → 409, unknown/expired token → 404. A retry
    resets the answer to pending (fresh `created_at`, `retry_count` + 1),
    resets the task to pending with attempts 0, re-queues, and 303s to
    `/a/:token`.
- `src/index.ts` — `ShopEnv` gained `AI?` and `AI_QUEUE?`; `fetch`
  passes the shared AI options to the WeChat handler and the `/a/`
  dispatcher; new `queue(batch, env)` handler (→ consumer) and
  `scheduled(_event, env)` handler (→ sweep, logs only when rows change).
- `wrangler.toml` — `[[queues.consumers]]` (queue `dac-shop-ai`,
  `max_batch_size` 5, `max_batch_timeout` 5, `max_retries` 2,
  dead-letter queue `dac-shop-ai-dlq`); `[ai] binding = "AI"`;
  `[triggers] crons = ["*/15 * * * *"]`.
- `adapters/web/db.ts` + `migrations/0004_m6_ai.sql` — `answers`
  gained `retry_count INTEGER NOT NULL DEFAULT 0`; new methods
  `getAiTaskById`, `getAiTaskByAnswerId`, `markTaskProcessing`,
  `finishAiAnswer`, `countAnswersCreatedSince`, `sweepStaleAi`,
  `resetAnswerForRetry`, `updateWxMessageReplyBody`, plus the
  `shopDayStartMs(nowMs, timeZone)` helper. D1 and MemoryShopDb
  implementations for all of them.
- `adapters/web/config.ts` — `AiConfig` (`enabled`, `provider`,
  `textModel`, `fallbackModel`, `systemPrompt`, `perSenderDailyCap`,
  `dailyCap`, `maxRetriesPerAnswer`) + `DEFAULT_AI_CONFIG` and a neutral
  default system-prompt template (placeholders only); `ShopConfig.ai`
  loaded from `ai.*` settings (`ai.enabled` "0" disables;
  `parsePositiveInt` for the numeric caps).
- Tests: `test/m6.test.ts` (23 tests) covers the adapter shape/fallback
  (incl. empty/malformed responses and timeout), the consumer's
  retry/dead-letter transitions (incl. idempotent redelivery and
  malformed messages), the retry button's POST-only/failed-only/cap
  rules, caps + kill switch (incl. no rows written when blocked), the
  cron sweep (stale fails, fresh/finished untouched), the inline attempt
  (fast → AI body + label, no queue; failing/hanging → placeholder +
  queue), and prompt rendering (placeholders replaced, no hardcoded
  shop name — the template itself is asserted free of the shop name).

## Defaults (all overridable via settings)

| Setting | Default | Meaning |
| --- | --- | --- |
| `ai.enabled` | `1` | Kill switch; `"0"` pauses AI answers |
| `ai.provider` | `workers-ai` | Provider key |
| `ai.text_model` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Primary model |
| `ai.fallback_model` | `@cf/mistralai/mistral-small-3.1-24b-instruct` | Fallback model |
| `ai.per_sender_daily_cap` | `10` | AI answers per sender per shop day |
| `ai.daily_cap` | `100` | AI answers shop-wide per shop day |
| `ai.max_retries_per_answer` | `2` | Retries per failed answer |

## Verification

- `npm test`: **156 tests pass** (133 existing + 23 new M6 tests).
- `bash scripts/check-no-dac-leak.sh`: OK (no shop identity in
  `core/` or `adapters/`).

## Still needs live verification (not done here)

1. **Workers AI binding in the deployed Worker** — the `[ai]` binding
   and the queue consumer have only been exercised with stub bindings
   and the Memory/D1 test doubles. After merge + deploy, confirm a real
   question generates a real answer (inline and/or via the queue) and
   that the consumer's `queue()` handler fires (check the Worker logs /
   the answer status flips to ready).
2. **A real-device WeChat question** — ask a long question from the
   Official Account on a phone: the placeholder + `/a/` link should
   arrive immediately, the `/a/` page should flip to the AI answer
   (with the AI-generated label), and the retry button should appear if
   the answer fails.
3. **Cron sweep in production** — the `*/15 * * * *` trigger should
   fire; verify a stale pending row is marked failed within ~15 min of
   going stale (or confirm no stale rows accumulate).
4. **Dead-letter queue** — `dac-shop-ai-dlq` is declared in
   `wrangler.toml`; confirm the queue exists in the Cloudflare account
   (it is not auto-created by the binding alone if the dashboard has
   never seen it) and that a twice-retried failure lands there.
5. **Migration 0004 on live D1** — `ALTER TABLE answers ADD COLUMN
   retry_count ...` must be applied to the live `dac-shop` D1 database
   before the new code serves (the deploy auto-runs the Worker, but D1
   migrations are applied separately).
