import test from "node:test";
import assert from "node:assert/strict";
import {
  validateMenu,
  validateProduct,
  optionDeltas,
  displayState,
  MenuError,
  type MenuProduct,
} from "../core/menu.ts";

const good: MenuProduct = {
  product_id: "latte",
  name: "Latte",
  price_amount: 1600,
  option_groups: [
    {
      id: "temp",
      name: "Temperature",
      required: true,
      options: [
        { id: "hot", label: "Hot", price_delta: 0 },
        { id: "iced", label: "Iced", price_delta: 0 },
      ],
    },
    {
      id: "size",
      name: "Size",
      required: false,
      options: [{ id: "large", label: "Large", price_delta: 200 }],
    },
  ],
};

test("menu: valid product and menu pass", () => {
  validateProduct(good);
  validateMenu([good, { product_id: "tea", name: "Tea", price_amount: 1200 }]);
  assert.deepEqual(optionDeltas(good), { hot: 0, iced: 0, large: 200 });
});

test("menu: duplicate product ids are rejected", () => {
  assert.throws(
    () => validateMenu([good, good]),
    (e: unknown) => e instanceof MenuError && e.code === "DUPLICATE_PRODUCT_ID",
  );
});

test("menu: negative or non-integer price is rejected", () => {
  assert.throws(
    () => validateProduct({ ...good, price_amount: -1 }),
    (e: unknown) => e instanceof MenuError && e.code === "INVALID_PRICE",
  );
  assert.throws(
    () => validateProduct({ ...good, price_amount: 16.5 }),
    (e: unknown) => e instanceof MenuError && e.code === "INVALID_PRICE",
  );
});

test("menu: duplicate option group / option ids are rejected", () => {
  assert.throws(
    () =>
      validateProduct({
        ...good,
        option_groups: [good.option_groups![0]!, good.option_groups![0]!],
      }),
    (e: unknown) => e instanceof MenuError && e.code === "DUPLICATE_OPTION_GROUP",
  );
  assert.throws(
    () =>
      validateProduct({
        ...good,
        option_groups: [
          {
            id: "temp",
            name: "Temperature",
            required: true,
            options: [
              { id: "hot", label: "Hot", price_delta: 0 },
              { id: "hot", label: "Hot again", price_delta: 0 },
            ],
          },
        ],
      }),
    (e: unknown) => e instanceof MenuError && e.code === "DUPLICATE_OPTION",
  );
});

test("menu: empty option group and negative delta are rejected", () => {
  assert.throws(
    () =>
      validateProduct({
        ...good,
        option_groups: [{ id: "empty", name: "Empty", required: false, options: [] }],
      }),
    (e: unknown) => e instanceof MenuError && e.code === "EMPTY_OPTION_GROUP",
  );
  assert.throws(
    () =>
      validateProduct({
        ...good,
        option_groups: [
          {
            id: "size",
            name: "Size",
            required: false,
            options: [{ id: "large", label: "Large", price_delta: -100 }],
          },
        ],
      }),
    (e: unknown) => e instanceof MenuError && e.code === "INVALID_OPTION_DELTA",
  );
});

test("menu: sold-out display state greys out, never hides", () => {
  assert.equal(displayState({ available: 1 }), "available");
  assert.equal(displayState({ available: 0 }), "sold_out");
  assert.equal(displayState({}), "available");
});
