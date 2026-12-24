// Workers AI text provider (M6, DESIGN.md §9).
// The Worker calls the model through the Workers AI binding (`[ai]`
// binding = "AI" in wrangler.toml) — no API key, no Worker secret, no
// REST call. The adapter is provider-shaped (AiProvider) so a future
// OpenAI-compatible provider can slot in beside it with the same
// generateText() contract.
//
// Model IDs (verified live against the Workers AI catalog AND by real
// inference calls on 2026-12-03 — a model only counts when it returns
// real text, not just when it is listed):
//   primary  @cf/meta/llama-3.3-70b-instruct-fp8-fast — returns a
//            top-level `response` with real Chinese text, finish "stop"
//   fallback @cf/mistralai/mistral-small-3.1-24b-instruct — same shape,
//            real Chinese text, finish "stop"
// Deliberately NOT used:
//   @cf/qwen/qwen3.8-27b — a reasoning model: it spends its tokens on
//     a `reasoning` trace, returns empty `content` and no top-level
//     `response`, so every call would fail over to the fallback.
//   @cf/deepseek-ai/deepseek-v4.1-flash-1017 — timed out twice on the
//     owner's NIM setup, so it is neither primary nor fallback.
//   @cf/zai-org/glm-4.7-flash — returned an empty response (finish
//     "length", no content) in a live smoke test.
// Model IDs are settings (`ai.text_model` / `ai.fallback_model`);
// these constants are only the defaults.

import type { AiConfig } from "../web/config.ts";

/** Primary text model (settings `ai.text_model` default). */
export const WORKERS_AI_PRIMARY_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
/** Fallback text model (settings `ai.fallback_model` default). */
export const WORKERS_AI_FALLBACK_MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";

/** Inline attempt budget in the WeChat callback (DESIGN.md §4.2: "先
 *  inline 试约 3 秒"). The callback must answer WeChat within 5s. */
export const AI_INLINE_TIMEOUT_MS = 3_000;
/** Queue consumer budget per generation attempt (DESIGN.md §4.2: 60s). */
export const AI_CONSUMER_TIMEOUT_MS = 60_000;
/** Queue consumer retries after the first attempt (DESIGN.md §4.2:
 *  "两次退避重试"). */
export const AI_CONSUMER_MAX_RETRIES = 2;
/** Backoff before the consumer's 1st and 2nd retry. */
export const AI_CONSUMER_BACKOFF_MS = [1_000, 3_000];
/** Output cap per generation (2026-12-24 audit): stored answers are
 *  truncated to 4,000 chars, so generating beyond ~1,024 tokens only
 *  burns quota. Applied to primary and fallback alike. */
export const AI_MAX_TOKENS = 1_024;

/** Structural type of the Workers AI binding (`env.AI`). The repo has
 *  no @cloudflare/workers-types, so the binding is typed by the shape
 *  this module actually uses: run(model, inputs, options?). The
 *  options' `signal` is honoured by the binding (it forwards an
 *  AbortSignal); when it is not, the caller's timeout race still bounds
 *  the wait. */
export interface AiBindingLike {
  run(
    model: string,
    inputs: unknown,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<unknown>;
}

/** Thrown when a generation does not finish inside its timeout. The
 *  caller treats it like any other generation failure (fallback /
 *  retry / queue), never as a crash. */
export class AiTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`AI generation timed out after ${timeoutMs}ms`);
    this.name = "AiTimeoutError";
  }
}

/** Runs `work(signal)` with a timeout: the AbortSignal is passed to
 *  the work so a supporting callee can cancel, and the race rejects
 *  with AiTimeoutError at the deadline even when the callee ignores
 *  the signal. */
export async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new AiTimeoutError(timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface AiGenerateOptions {
  system: string;
  question: string;
  /** AbortSignal for cancellation (wired to the caller's timeout). */
  signal?: AbortSignal | undefined;
}

/** Provider-shaped text generation. A future OpenAI-compatible
 *  provider implements this same interface; callers never touch a
 *  binding or an API key directly. */
export interface AiProvider {
  generateText(options: AiGenerateOptions): Promise<string>;
}

/** Extracts the text from a Workers AI chat response. Chat models
 *  answer `{ response: "..." }`; some also (or instead) return the
 *  OpenAI-style `{ choices: [{ message: { content: "..." } }] }`
 *  shape. Either counts — but an empty string, a missing field, or a
 *  `reasoning`-only reply (a reasoning model that never produced an
 *  answer) is a generation failure, so the caller can fall back or
 *  retry instead of storing garbage. */
export function extractWorkersAiText(raw: unknown): string {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Workers AI returned a non-object response");
  }
  const obj = raw as Record<string, unknown>;
  const response = obj["response"];
  if (typeof response === "string" && response.trim() !== "") {
    return response.trim();
  }
  const choices = obj["choices"];
  if (Array.isArray(choices) && choices.length > 0) {
    const message = (choices[0] as Record<string, unknown> | null)?.["message"];
    const content = (message as Record<string, unknown> | null)?.["content"];
    if (typeof content === "string" && content.trim() !== "") {
      return content.trim();
    }
  }
  throw new Error("Workers AI returned an empty response");
}

/** Workers AI implementation of AiProvider. One generateText() call
 *  tries the primary model, then the fallback once on any failure
 *  (throw, empty response, timeout-abort surfaced by the caller). */
export class WorkersAiProvider implements AiProvider {
  private readonly binding: AiBindingLike;
  private readonly primaryModel: string;
  private readonly fallbackModel: string;

  constructor(binding: AiBindingLike, primaryModel: string, fallbackModel: string) {
    this.binding = binding;
    this.primaryModel = primaryModel;
    this.fallbackModel = fallbackModel;
  }

  async generateText({ system, question, signal }: AiGenerateOptions): Promise<string> {
    const inputs = {
      messages: [
        { role: "system", content: system },
        { role: "user", content: question },
      ],
      max_tokens: AI_MAX_TOKENS,
    };
    try {
      const raw = await this.binding.run(this.primaryModel, inputs, { signal });
      return extractWorkersAiText(raw);
    } catch (primaryError) {
      // The fallback is a different model, not a repeat of the same
      // call — a primary outage or capacity error must not be retried
      // against the same model here (the queue consumer owns retries).
      try {
        const raw = await this.binding.run(this.fallbackModel, inputs, { signal });
        return extractWorkersAiText(raw);
      } catch {
        throw primaryError;
      }
    }
  }
}

/** Builds the configured provider for a request. Returns null when
 *  there is no AI binding (local/dev without one) or the configured
 *  provider is not workers-ai — the caller then takes the
 *  placeholder/queue path and the sweep fails the stale rows. */
export function providerFromBinding(
  binding: AiBindingLike | null | undefined,
  ai: AiConfig,
): AiProvider | null {
  if (!binding) return null;
  if (ai.provider !== "workers-ai") return null;
  return new WorkersAiProvider(binding, ai.textModel, ai.fallbackModel);
}
