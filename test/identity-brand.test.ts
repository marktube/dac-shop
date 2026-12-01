import test from "node:test";
import assert from "node:assert/strict";
import {
  generateLookupToken,
  generateLookupTokenHex,
  hashToken,
  nextPickupNo,
  formatPickupNo,
  hmacIdentifier,
} from "../core/identity.ts";
import { renderTemplate, templatePlaceholders, renderSystemPrompt } from "../core/brand.ts";

test("identity: lookup token is 128-bit, base64url, unpredictable", () => {
  const a = generateLookupToken();
  const b = generateLookupToken();
  assert.equal(a.length, 22); // 16 bytes -> base64url without padding
  assert.match(a, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(a, b);
  const seen = new Set(Array.from({ length: 100 }, () => generateLookupToken()));
  assert.equal(seen.size, 100);
});

test("identity: hex token is 128-bit (32 hex chars)", () => {
  const token = generateLookupTokenHex();
  assert.equal(token.length, 32);
  assert.match(token, /^[0-9a-f]{32}$/);
});

test("identity: token hash is SHA-256 hex and deterministic", () => {
  const token = generateLookupToken();
  const h1 = hashToken(token);
  const h2 = hashToken(token);
  assert.equal(h1, h2);
  assert.equal(h1.length, 64);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.notEqual(hashToken(generateLookupToken()), h1);
});

test("identity: pickup numbers increment per day from last_no", () => {
  assert.equal(nextPickupNo(0), 1);
  assert.equal(nextPickupNo(7), 8);
  assert.equal(nextPickupNo(99), 100);
  assert.throws(() => nextPickupNo(-1), RangeError);
  assert.throws(() => nextPickupNo(1.5), RangeError);
  assert.equal(formatPickupNo(7), "007");
  assert.equal(formatPickupNo(123), "123");
});

test("identity: HMAC is keyed and deterministic, empty secret rejected", () => {
  const a = hmacIdentifier("some-openid", "secret-one");
  const b = hmacIdentifier("some-openid", "secret-one");
  assert.equal(a, b);
  assert.equal(a.length, 64);
  assert.notEqual(hmacIdentifier("some-openid", "secret-two"), a);
  assert.notEqual(hmacIdentifier("other-openid", "secret-one"), a);
  assert.throws(() => hmacIdentifier("x", ""), /non-empty secret/);
});

test("brand: template placeholders are replaced", () => {
  assert.equal(
    renderTemplate("Welcome to {{brand_name}}! {{menu}}", { brand_name: "My Shop", menu: "Latte 16" }),
    "Welcome to My Shop! Latte 16",
  );
  assert.deepEqual(templatePlaceholders("{{brand_name}} and {{menu}} and {{brand_name}}"), [
    "brand_name",
    "menu",
  ]);
});

test("brand: missing placeholder does not crash — it is left in place", () => {
  assert.equal(renderTemplate("Hello {{missing}}!", {}), "Hello {{missing}}!");
  assert.equal(renderTemplate("Hello {{brand_name}} {{missing}}", { brand_name: "Shop" }), "Hello Shop {{missing}}");
});

test("brand: system prompt renders brand name and menu", () => {
  const out = renderSystemPrompt("You run {{brand_name}}. Menu: {{menu}}", "My Shop", "Latte");
  assert.equal(out, "You run My Shop. Menu: Latte");
});
