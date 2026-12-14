import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryShopDb, type ProductRow } from "../adapters/web/db.ts";
import { handleWebRequest } from "../adapters/web/handlers.ts";
import { productLinesFromSeedMenu, productsFromSeedMenu, settingsFromSeedBrand } from "../adapters/web/seed.ts";
import {
  TURNSTILE_EXPECTED_HOSTNAME,
  TURNSTILE_SITE_KEY,
  TURNSTILE_SITEVERIFY_URL,
  TurnstileUnavailableError,
  verifyTurnstileToken,
} from "../adapters/web/turnstile.ts";

const ROOT = new URL("..", import.meta.url).pathname;
// 2026-12-02 10:00:00 +08:00 — a fixed "now" so order dates are stable.
const NOW = Date.parse("2026-12-02T10:00:00+08:00");
const UUID = "123e4567-e89b-12d3-a456-426614174000";

function seedDb(): MemoryShopDb {
  const menu = JSON.parse(readFileSync(`${ROOT}examples/dac/seed/menu.json`, "utf8"));
  const brand = JSON.parse(readFileSync(`${ROOT}examples/dac/brand.json`, "utf8"));
  const products: ProductRow[] = productsFromSeedMenu(menu).map((p) => ({
    product_id: p.product_id,
    name: p.name,
    name_en: p.name_en,
    price_amount: p.price_amount,
    category: p.category,
    series: p.series,
    line_id: p.line_id,
    badge: p.badge,
    tags: JSON.stringify(p.tags),
    description: p.description,
    description_en: p.description_en,
    tags_en: JSON.stringify(p.tags_en),
    badge_en: p.badge_en,
    option_groups: JSON.stringify(p.option_groups),
    image_key: p.image_key,
    available: p.available,
    listed: 1,
    sort_order: p.sort_order,
  }));
  return new MemoryShopDb({ settings: settingsFromSeedBrand(brand), products, productLines: productLinesFromSeedMenu(menu) });
}

function req(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Request {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json", ...headers },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`https://shop.test${path}`, init);
}

interface TurnstileStub {
  secret?: string;
  verify?: (token: string) => Promise<boolean>;
}

/** Default stub: secret configured, verification always passes — the
 *  happy path. Individual tests override `turnstile` to simulate the
 *  failure modes. */
async function call(
  db: MemoryShopDb,
  request: Request,
  nowMs: number = NOW,
  turnstile: TurnstileStub = { secret: "test-secret", verify: async () => true },
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const res = await handleWebRequest(request, db, {
    now: () => nowMs,
    turnstileSecret: turnstile.secret,
    turnstileVerify: turnstile.verify,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // HTML pages are not JSON.
  }
  return { status: res.status, json, text };
}

const ORDER_BODY = {
  order_uuid: UUID,
  lines: [
    { product_id: "geisha-sparkling-americano", qty: 1, options: ["standard-ice", "no-sugar"] },
  ],
  fulfillment_mode: "pickup",
  source: "direct",
  customer_name: "阿超",
  contact: "13800000000",
  requested_text: "15:30",
  turnstileToken: "test-token",
};

test("m2.10: /order renders the Turnstile widget + loader script", async () => {
  const db = seedDb();
  const zh = await call(db, req("GET", "/order"));
  assert.equal(zh.status, 200);
  assert.ok(
    zh.text.includes("https://challenges.cloudflare.com/turnstile/v0/api.js"),
    "Turnstile loader script present",
  );
  assert.ok(zh.text.includes('class="cf-turnstile"'), "widget div present");
  assert.ok(
    zh.text.includes(`data-sitekey="${TURNSTILE_SITE_KEY}"`),
    "widget carries the public site key",
  );
  // The submit script reads the injected token and resets the widget
  // after each attempt (tokens are single-use).
  assert.ok(zh.text.includes('input[name="cf-turnstile-response"]'), "reads the token input");
  assert.ok(zh.text.includes("turnstile.reset()"), "resets the widget after an attempt");
  assert.ok(zh.text.includes("请完成人机验证"), "zh empty-token message embedded");
  const en = await call(db, req("GET", "/order?lang=en"));
  assert.equal(en.status, 200);
  assert.ok(en.text.includes('class="cf-turnstile"'), "widget present on the English page");
  assert.ok(
    en.text.includes("Please complete the human verification"),
    "en empty-token message embedded",
  );
  // The showcase page has no ordering and no widget (the shared CSS
  // mentions .cf-turnstile, so assert on the widget div / loader,
  // not the bare string).
  const home = await call(db, req("GET", "/"));
  assert.ok(!home.text.includes('class="cf-turnstile"'), "no widget div on /");
  assert.ok(
    !home.text.includes("challenges.cloudflare.com/turnstile"),
    "no Turnstile loader on /",
  );
});

test("m2.10: missing token → 400 TURNSTILE_REQUIRED, verifier never called", async () => {
  const db = seedDb();
  let calls = 0;
  const body = { ...ORDER_BODY };
  delete (body as Record<string, unknown>).turnstileToken;
  const out = await call(db, req("POST", "/api/orders", body), NOW, {
    secret: "test-secret",
    verify: async () => {
      calls += 1;
      return true;
    },
  });
  assert.equal(out.status, 400);
  assert.equal(out.json?.error, "TURNSTILE_REQUIRED");
  assert.equal(calls, 0, "no siteverify call for a missing token");
  assert.equal(await db.getOrderByUuid(UUID), null, "no order created");
});

test("m2.10: rejected token → 400 TURNSTILE_FAILED, no order created", async () => {
  const db = seedDb();
  const out = await call(db, req("POST", "/api/orders", ORDER_BODY), NOW, {
    secret: "test-secret",
    verify: async () => false,
  });
  assert.equal(out.status, 400);
  assert.equal(out.json?.error, "TURNSTILE_FAILED");
  assert.equal(await db.getOrderByUuid(UUID), null, "no order created");
});

test("m2.10: verified token → 201, order proceeds normally", async () => {
  const db = seedDb();
  const seen: string[] = [];
  const out = await call(db, req("POST", "/api/orders", ORDER_BODY), NOW, {
    secret: "test-secret",
    verify: async (token) => {
      seen.push(token);
      return true;
    },
  });
  assert.equal(out.status, 201);
  assert.equal(out.json?.pickup_no, "001");
  assert.deepEqual(seen, ["test-token"], "the submitted token is what gets verified");
  assert.notEqual(await db.getOrderByUuid(UUID), null, "order created");
});

test("m2.10: secret not configured → 500 TURNSTILE_UNAVAILABLE (fail closed)", async () => {
  const db = seedDb();
  const out = await call(db, req("POST", "/api/orders", ORDER_BODY), NOW, {});
  assert.equal(out.status, 500);
  assert.equal(out.json?.error, "TURNSTILE_UNAVAILABLE");
  assert.equal(await db.getOrderByUuid(UUID), null, "no order created");
});

test("m2.10: verifier unavailable → 500 TURNSTILE_UNAVAILABLE (fail closed)", async () => {
  const db = seedDb();
  const out = await call(db, req("POST", "/api/orders", ORDER_BODY), NOW, {
    secret: "test-secret",
    verify: async () => {
      throw new TurnstileUnavailableError("siteverify down");
    },
  });
  assert.equal(out.status, 500);
  assert.equal(out.json?.error, "TURNSTILE_UNAVAILABLE");
  assert.equal(await db.getOrderByUuid(UUID), null, "no order created");
});

test("m2.10: invalid body 400s before Turnstile (validation first)", async () => {
  const db = seedDb();
  let calls = 0;
  const out = await call(
    db,
    req("POST", "/api/orders", { ...ORDER_BODY, lines: [] }),
    NOW,
    {
      secret: "test-secret",
      verify: async () => {
        calls += 1;
        return true;
      },
    },
  );
  assert.equal(out.status, 400);
  assert.equal(out.json?.error, "INVALID_REQUEST");
  assert.equal(calls, 0, "no siteverify call for a malformed body");
});

test("m2.10: verifyTurnstileToken posts form-encoded secret + token to siteverify", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const stubFetch: typeof fetch = async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ success: true, hostname: "dac.liuyc.uk" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  assert.equal(await verifyTurnstileToken("tok-1", "secret-1", stubFetch), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.url, TURNSTILE_SITEVERIFY_URL);
  assert.equal(seen[0]?.init.method, "POST");
  assert.equal(
    (seen[0]?.init.headers as Record<string, string>)["content-type"],
    "application/x-www-form-urlencoded",
  );
  const params = new URLSearchParams(String(seen[0]?.init.body));
  assert.equal(params.get("secret"), "secret-1");
  assert.equal(params.get("response"), "tok-1");
});

test("m2.10: verifyTurnstileToken — success without hostname still passes", async () => {
  const stubFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  assert.equal(await verifyTurnstileToken("tok", "secret", stubFetch), true);
});

test("m2.10: verifyTurnstileToken — rejected token and wrong hostname fail", async () => {
  const rejected: typeof fetch = async () =>
    new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  assert.equal(await verifyTurnstileToken("tok", "secret", rejected), false);

  const wrongHost: typeof fetch = async () =>
    new Response(
      JSON.stringify({ success: true, hostname: "evil.example.com" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  assert.equal(await verifyTurnstileToken("tok", "secret", wrongHost), false);
  assert.equal(
    TURNSTILE_EXPECTED_HOSTNAME,
    "dac.liuyc.uk",
    "the expected hostname is the shop domain",
  );
});

test("m2.10: verifyTurnstileToken — network error / HTTP 500 / non-JSON throw (fail closed)", async () => {
  const down: typeof fetch = async () => {
    throw new Error("connection reset");
  };
  await assert.rejects(
    () => verifyTurnstileToken("tok", "secret", down),
    TurnstileUnavailableError,
  );
  const http500: typeof fetch = async () =>
    new Response("boom", { status: 500, headers: { "content-type": "text/plain" } });
  await assert.rejects(
    () => verifyTurnstileToken("tok", "secret", http500),
    TurnstileUnavailableError,
  );
  const notJson: typeof fetch = async () =>
    new Response("not json", { status: 200, headers: { "content-type": "text/plain" } });
  await assert.rejects(
    () => verifyTurnstileToken("tok", "secret", notJson),
    TurnstileUnavailableError,
  );
});
