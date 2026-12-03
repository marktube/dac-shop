import test from "node:test";
import assert from "node:assert/strict";
import {
  WEB_ROUTES,
  validateCreateOrderRequest,
  OrderRequestError,
  canonicalJson,
  computeRequestHash,
  checkIdempotency,
  checkRateLimits,
} from "../adapters/web/index.ts";

test("web: route table covers the DESIGN.md §5 web routes", () => {
  const keys = WEB_ROUTES.map((r) => `${r.method} ${r.path}`);
  assert.ok(keys.includes("GET /api/menu"));
  assert.ok(keys.includes("POST /api/orders"));
  assert.ok(keys.includes("GET /o/:token"));
  assert.ok(keys.includes("GET /history"));
  // Staff lookup by UUID is session-gated, never public.
  const staff = WEB_ROUTES.find((r) => r.path === "/api/orders/:uuid");
  assert.equal(staff?.auth, "session");
});

test("web: valid order request passes validation", () => {
  const req = validateCreateOrderRequest({
    order_uuid: "123e4567-e89b-12d3-a456-426614174000",
    lines: [{ product_id: "latte", qty: 2 }],
    fulfillment_mode: "pickup",
    source: "direct",
    customer_name: "阿超",
    contact: "13800000000",
    requested_text: "15:30",
  });
  assert.equal(req.order_uuid, "123e4567-e89b-12d3-a456-426614174000");
});

test("web: checkout identity rules — 11-digit mainland mobile, 20 printable chars, HH:MM time", () => {
  const base = {
    order_uuid: "123e4567-e89b-12d3-a456-426614174000",
    lines: [{ product_id: "latte", qty: 1 }],
    fulfillment_mode: "pickup",
    source: "direct",
    customer_name: "阿超",
    contact: "13800000000",
    requested_text: "15:30",
  };
  // Valid: 11-digit mobile, short name, HH:MM.
  assert.doesNotThrow(() => validateCreateOrderRequest(base));
  // Contact: WeChat id / short / wrong prefix / 12 digits / spaced all rejected.
  for (const bad of ["wechat123", "1380000000", "23800000000", "138000000000", "138 0000 0000"]) {
    assert.throws(() => validateCreateOrderRequest({ ...base, contact: bad }), OrderRequestError, `contact ${bad}`);
  }
  // Name: over 20 chars / control character rejected.
  assert.throws(
    () => validateCreateOrderRequest({ ...base, customer_name: "一二三四五六七八九十一二三四五六七八九十一" }),
    OrderRequestError,
  );
  assert.throws(() => validateCreateOrderRequest({ ...base, customer_name: "阿超\u0007" }), OrderRequestError);
  // Time: free text / seconds / bad hour / single-digit hour rejected; HH:MM accepted.
  for (const bad of ["现在做", "10 分钟后", "15:30:00", "25:00", "9:30"]) {
    assert.throws(() => validateCreateOrderRequest({ ...base, requested_text: bad }), OrderRequestError, `time ${bad}`);
  }
  assert.doesNotThrow(() => validateCreateOrderRequest({ ...base, requested_text: "09:05" }));
});

test("web: bad UUID / empty lines / missing fulfilment are rejected", () => {
  assert.throws(
    () =>
      validateCreateOrderRequest({
        order_uuid: "not-a-uuid",
        lines: [{ product_id: "latte", qty: 1 }],
        fulfillment_mode: "pickup",
        source: "direct",
      }),
    OrderRequestError,
  );
  assert.throws(
    () =>
      validateCreateOrderRequest({
        order_uuid: "123e4567-e89b-12d3-a456-426614174000",
        lines: [],
        fulfillment_mode: "pickup",
        source: "direct",
      }),
    OrderRequestError,
  );
  assert.throws(
    () =>
      validateCreateOrderRequest({
        order_uuid: "123e4567-e89b-12d3-a456-426614174000",
        lines: [{ product_id: "latte", qty: 1 }],
        fulfillment_mode: "",
        source: "direct",
      }),
    OrderRequestError,
  );
});

test("web: idempotency — new, same, and 409 on same UUID + different body", () => {
  const body = { order_uuid: "u", lines: [{ product_id: "latte", qty: 1 }] };
  const hash = computeRequestHash(body);
  assert.equal(checkIdempotency(null, hash), "new");
  assert.equal(checkIdempotency(hash, hash), "same");
  // Key order must not change the hash.
  assert.equal(computeRequestHash({ b: 1, a: 2 }), computeRequestHash({ a: 2, b: 1 }));
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: 2 }));
  assert.throws(
    () => checkIdempotency(hash, computeRequestHash({ ...body, lines: [{ product_id: "tea", qty: 1 }] })),
    (e: unknown) => (e as Error & { status: number }).status === 409,
  );
});

test("web: rate limits — unset means no limit, set limits block", () => {
  assert.deepEqual(checkRateLimits({}, 999, 999), { allowed: true });
  assert.deepEqual(checkRateLimits({ max_open_orders: 20 }, 19, 0), { allowed: true });
  assert.equal(checkRateLimits({ max_open_orders: 20 }, 20, 0).allowed, false);
  assert.equal(checkRateLimits({ max_orders_per_min: 5 }, 0, 5).allowed, false);
  assert.equal(checkRateLimits({ max_orders_per_min: 5 }, 0, 4).allowed, true);
});
