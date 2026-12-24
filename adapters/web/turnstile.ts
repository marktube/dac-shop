// Cloudflare Turnstile bot protection for the checkout (M2.10).
// The prober that filled the 3 open-order slots with fake orders
// (2026-12-02/03, docs/SECURITY-PROBE-20261203.md) submits through the
// public POST /api/orders endpoint, so every order must carry a
// Turnstile token that the server verifies before creating the order.
//
// Two halves, kept separate on purpose:
// - the SITE KEY is public — it is embedded in the /order page and
//   lives here so the frontend and the tests share one value;
// - the SECRET KEY is a Worker Secret (env TURNSTILE_SECRET_KEY, set
//   by the owner in the Cloudflare dashboard). It is NEVER in this
//   repo, never logged, and only ever sent to Cloudflare's siteverify
//   endpoint over HTTPS, in the POST body.
//
// Verification is fail-closed: anything the server cannot positively
// confirm (no secret configured, siteverify unreachable, garbage
// response) throws TurnstileUnavailableError and the handler answers
// 500 without creating an order. A token Cloudflare rejects is a
// plain false (400) — that is a bad token, not a broken service.

/** Public site key of the shop's Turnstile site (safe to embed in HTML). */
export const TURNSTILE_SITE_KEY = "0x4AAAAAAGdmW2ggGpS_2qrG";

/** Cloudflare's token-verification endpoint. */
export const TURNSTILE_SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** The only hostname a token for this shop may be issued for. The
 *  siteverify response carries it; when it is present it must match. */
export const TURNSTILE_EXPECTED_HOSTNAME = "dac.liuyc.uk";

/** Thrown when the siteverify endpoint cannot be reached or returns an
 *  unusable response. The caller must fail closed (500) — never skip
 *  verification because the service is down. */
export class TurnstileUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnstileUnavailableError";
  }
}

/**
 * Verifies a Turnstile token with Cloudflare.
 * Returns true when the token is valid (and, when the response carries
 * a hostname, it is dac.liuyc.uk); false when Cloudflare rejects the
 * token. Throws TurnstileUnavailableError when the endpoint cannot be
 * reached or answers something unusable.
 *
 * `fetchImpl` is injectable so tests can stub the siteverify call
 * without touching the network; production passes the global fetch.
 */
/** Token length cap (2026-12-24 audit): oversized tokens are rejected
 *  locally and never forwarded to siteverify. */
export const MAX_TURNSTILE_TOKEN_LEN = 2048;

/** siteverify fetch timeout (2026-12-24 audit): a hung endpoint must
 *  fail closed quickly instead of holding the invocation. */
export const TURNSTILE_FETCH_TIMEOUT_MS = 5_000;

export async function verifyTurnstileToken(
  token: string,
  secret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (token.length === 0 || token.length > MAX_TURNSTILE_TOKEN_LEN) return false;
  const body = new URLSearchParams({ secret, response: token });
  let res: Response;
  try {
    res = await fetchImpl(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(TURNSTILE_FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    throw new TurnstileUnavailableError(
      `Turnstile siteverify request failed: ${(e as Error).message}`,
    );
  }
  if (!res.ok) {
    throw new TurnstileUnavailableError(
      `Turnstile siteverify answered HTTP ${res.status}`,
    );
  }
  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new TurnstileUnavailableError("Turnstile siteverify answered non-JSON");
  }
  if (data.success !== true) return false;
  if (typeof data.hostname === "string" && data.hostname !== TURNSTILE_EXPECTED_HOSTNAME) {
    return false;
  }
  return true;
}
