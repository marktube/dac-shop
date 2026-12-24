import test from "node:test";
import assert from "node:assert/strict";
import {
  transitionOrder,
  isTerminal,
  priceOrder,
  PricingError,
  OrderTransitionError,
  type MenuProductForPricing,
} from "../core/order.ts";

test("state machine: legal path created -> preparing -> ready -> completed", () => {
  assert.equal(transitionOrder("created", "preparing"), "preparing");
  assert.equal(transitionOrder("preparing", "ready"), "ready");
  assert.equal(transitionOrder("ready", "completed"), "completed");
  assert.equal(isTerminal("completed"), true);
});

test("state machine: desk delivery goes ready -> delivered -> completed", () => {
  assert.equal(transitionOrder("ready", "delivered"), "delivered");
  assert.equal(transitionOrder("delivered", "completed"), "completed");
});

test("state machine: illegal jumps throw OrderTransitionError", () => {
  assert.throws(() => transitionOrder("created", "ready"), OrderTransitionError);
  assert.throws(() => transitionOrder("created", "completed"), OrderTransitionError);
  assert.throws(() => transitionOrder("preparing", "completed"), OrderTransitionError);
  assert.throws(() => transitionOrder("ready", "preparing"), OrderTransitionError);
  assert.throws(() => transitionOrder("delivered", "ready"), OrderTransitionError);
  assert.throws(() => transitionOrder("completed", "cancelled"), OrderTransitionError);
  assert.throws(() => transitionOrder("cancelled", "preparing"), OrderTransitionError);
});

test("state machine: cancel is allowed from created / preparing / ready only", () => {
  assert.equal(transitionOrder("created", "cancelled"), "cancelled");
  assert.equal(transitionOrder("preparing", "cancelled"), "cancelled");
  assert.equal(transitionOrder("ready", "cancelled"), "cancelled");
  assert.throws(() => transitionOrder("delivered", "cancelled"), OrderTransitionError);
  assert.equal(isTerminal("cancelled"), true);
});

const menu: Record<string, MenuProductForPricing> = {
  americano: {
    product_id: "americano",
    price_amount: 1300,
    available: 1,
    option_groups: [
      { id: "temperature", required: false, options: [{ id: "hot", price_delta: 0 }] },
      { id: "size", required: false, options: [{ id: "large", price_delta: 200 }] },
    ],
  },
  latte: { product_id: "latte", price_amount: 1600, available: 1, option_groups: [] },
  soldout: { product_id: "soldout", price_amount: 1800, available: 0, option_groups: [] },
};

test("pricing: base price + option delta, times quantity", () => {
  const result = priceOrder(
    [{ product_id: "americano", qty: 2, options: [{ option_id: "large", price_delta: 200 }] }],
    menu,
  );
  assert.equal(result.total_amount, (1300 + 200) * 2);
  // Priced lines carry the exact priced selections (2026-12-24 audit)
  // so the stored snapshot is built from them.
  assert.deepEqual(result.lines, [
    {
      product_id: "americano",
      qty: 2,
      unit_amount: 1500,
      line_total: 3000,
      options: [{ option_id: "large", group_id: "size", price_delta: 200 }],
    },
  ]);
});

test("pricing: sold-out product is rejected with PRODUCT_UNAVAILABLE", () => {
  assert.throws(
    () => priceOrder([{ product_id: "soldout", qty: 1 }], menu),
    (e: unknown) => e instanceof PricingError && e.code === "PRODUCT_UNAVAILABLE",
  );
});

test("pricing: unknown product is rejected with PRODUCT_NOT_FOUND", () => {
  assert.throws(
    () => priceOrder([{ product_id: "nope", qty: 1 }], menu),
    (e: unknown) => e instanceof PricingError && e.code === "PRODUCT_NOT_FOUND",
  );
});

test("pricing: stale client total is rejected with STALE_CART", () => {
  assert.throws(
    () => priceOrder([{ product_id: "latte", qty: 1, client_total: 9999 }], menu),
    (e: unknown) => e instanceof PricingError && e.code === "STALE_CART",
  );
  // Matching client total passes (not trusted, just consistent).
  assert.equal(priceOrder([{ product_id: "latte", qty: 1, client_total: 1600 }], menu).total_amount, 1600);
});

test("pricing: stale option delta is rejected with STALE_CART", () => {
  assert.throws(
    () => priceOrder(
      [{ product_id: "americano", qty: 1, options: [{ option_id: "large", price_delta: 0 }] }],
      menu,
    ),
    (e: unknown) => e instanceof PricingError && e.code === "STALE_CART",
  );
});

test("pricing: unknown option is rejected with OPTION_INVALID", () => {
  assert.throws(
    () => priceOrder(
      [{ product_id: "americano", qty: 1, options: [{ option_id: "nope", price_delta: 0 }] }],
      menu,
    ),
    (e: unknown) => e instanceof PricingError && e.code === "OPTION_INVALID",
  );
});

test("pricing: quantity cap is enforced (default 10)", () => {
  assert.throws(
    () => priceOrder([{ product_id: "latte", qty: 11 }], menu),
    (e: unknown) => e instanceof PricingError && e.code === "QUANTITY_INVALID",
  );
  assert.equal(priceOrder([{ product_id: "latte", qty: 10 }], menu).total_amount, 16000);
  assert.throws(
    () => priceOrder([{ product_id: "latte", qty: 5 }], menu, { maxQtyPerLine: 4 }),
    (e: unknown) => e instanceof PricingError && e.code === "QUANTITY_INVALID",
  );
});

test("pricing: empty cart is rejected with EMPTY_CART", () => {
  assert.throws(
    () => priceOrder([], menu),
    (e: unknown) => e instanceof PricingError && e.code === "EMPTY_CART",
  );
});
