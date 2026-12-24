import test from "node:test";
import assert from "node:assert/strict";
import { MemoryShopDb } from "../adapters/web/db.ts";
import { hashToken } from "../core/identity.ts";
import { DEFAULT_CONFIG } from "../adapters/web/config.ts";
import { renderOrderPage, type DisplayProduct } from "../adapters/web/render.ts";

// Regression tests for the two high findings of the 2026-12-24
// security audit (Cloudflare security-audit skill, commit 927cdb5).

const NOW = Date.parse("2026-12-24T10:00:00+08:00");
const FAR = NOW + 100 * 365 * 24 * 60 * 60 * 1000;

test("audit-high: join is atomic against code rotation", async () => {
  const db = new MemoryShopDb();
  await db.rotateBindCode("staff", hashToken("CODEONE"), "identity-1", FAR);

  // Join with the current code lands.
  const joined = await db.joinWithBindCode(hashToken("CODEONE"), NOW, "staff", {
    idHash: "session-1",
    expiresAt: FAR,
    createdAt: NOW,
  });
  assert.equal(joined, true);
  assert.equal((await db.getSessionByHash("session-1"))?.revoked, 0);
  assert.equal((await db.getSessionByHash("session-1"))?.identity_id, "identity-1");

  // Wrong role never joins.
  assert.equal(
    await db.joinWithBindCode(hashToken("CODEONE"), NOW, "manager", {
      idHash: "session-x",
      expiresAt: FAR,
      createdAt: NOW,
    }),
    false,
  );
  assert.equal(await db.getSessionByHash("session-x"), null);

  // Rotation revokes the joined session and supersedes the code.
  await db.rotateBindCode("staff", hashToken("CODETWO"), "identity-2", FAR);
  assert.equal((await db.getSessionByHash("session-1"))?.revoked, 1);

  // The race the audit found: a join carrying the old code after
  // rotation must insert nothing (previously validation and session
  // creation were separate steps, so the session could land after
  // the revoke and survive).
  const late = await db.joinWithBindCode(hashToken("CODEONE"), NOW, "staff", {
    idHash: "session-2",
    expiresAt: FAR,
    createdAt: NOW,
  });
  assert.equal(late, false);
  assert.equal(await db.getSessionByHash("session-2"), null);

  // The new code still joins, bound to the new identity.
  assert.equal(
    await db.joinWithBindCode(hashToken("CODETWO"), NOW, "staff", {
      idHash: "session-3",
      expiresAt: FAR,
      createdAt: NOW,
    }),
    true,
  );
  assert.equal((await db.getSessionByHash("session-3"))?.identity_id, "identity-2");
});

test("audit-high: cart script escapes the stored product name", () => {
  const evil = '<img src=x onerror="alert(1)">';
  const product: DisplayProduct = {
    product_id: "evil",
    name: evil,
    name_en: evil,
    price_amount: 1600,
    category: null,
    series: null,
    line_id: null,
    badge: null,
    tags: [],
    description: null,
    description_en: null,
    tags_en: [],
    badge_en: null,
    option_groups: [],
    image_key: null,
    available: 1,
    sort_order: 1,
  };
  const html = renderOrderPage(DEFAULT_CONFIG, [product], {});
  // The cart line builder must escape the display name before innerHTML.
  assert.match(html, /escHtml\(displayName\(p\)\)/);
  assert.doesNotMatch(html, /'<div class="line">'\+displayName\(p\)/);
  // The raw payload never appears unescaped anywhere on the page
  // (card HTML is esc()'d, menu JSON escapes < as <).
  assert.ok(!html.includes(evil), "raw product-name payload leaked into order page");
});
