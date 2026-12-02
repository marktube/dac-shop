import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../adapters/web/config.ts";
import {
  renderAdminMenu,
  renderAdminOrderDetail,
  renderAdminOrders,
  renderAdminSettings,
  type AdminPageContext,
} from "../adapters/web/admin-render.ts";
import type { OrderRow, ProductRow } from "../adapters/web/db.ts";

// M2.1.2 regression: admin inline scripts used to be injected into <head>
// (pageShell's extraHead), so every top-level getElementById('…') ran
// before <body> existed, returned null, and killed the whole script
// before it registered any handler. Symptoms, exactly as reported
// 2026-12-02: settings save silently did nothing (native GET reload,
// pause still "正常接单中"), and every order-detail button (confirm pay
// / start making / cancel) did nothing on click. The API endpoints were
// fine, so API-level tests passed while the UI was dead. These tests pin
// the placement: every admin <script> must come after <body> and after
// the element it touches at load time.

function ctx(paused: boolean): AdminPageContext {
  return {
    config: { ...DEFAULT_CONFIG, paused },
    role: "owner",
    csrfToken: "test-csrf",
    version: "test",
    webhookConfigured: false,
  };
}

/** Index of the first inline <script> that is not the JSON data block. */
function scriptIndex(html: string): number {
  const idx = html.indexOf("<script>");
  assert.notEqual(idx, -1, "expected an inline <script> in the page");
  return idx;
}

function assertScriptAfterBody(html: string, marker: string): void {
  const bodyIdx = html.indexOf("<body>");
  const markerIdx = html.indexOf(marker);
  const scriptIdx = scriptIndex(html);
  assert.notEqual(bodyIdx, -1, "expected <body>");
  assert.notEqual(markerIdx, -1, `expected marker ${marker}`);
  assert.ok(scriptIdx > bodyIdx, `script must be after <body>, got ${scriptIdx} vs ${bodyIdx}`);
  assert.ok(
    scriptIdx > markerIdx,
    `script must come after ${marker} (script@${scriptIdx}, marker@${markerIdx})`,
  );
  assert.ok(
    html.indexOf("</head>") < scriptIdx,
    "script must not be inside <head>",
  );
}

test("settings script runs after the form exists", () => {
  const html = renderAdminSettings(ctx(false), {}, {}, false);
  assertScriptAfterBody(html, 'id="settings-form"');
});

test("order detail script runs after the uuid/error elements exist", () => {
  const order: OrderRow = {
    order_uuid: "11111111-2222-4333-8444-555555555555",
    request_hash: "x",
    pickup_no: "002",
    order_date: "2026-12-02",
    fulfillment_mode: "pickup",
    customer_name: "测试",
    contact: "13800000000",
    requested_at: null,
    requested_text: "现在做",
    fulfillment_fields: null,
    currency_unit: "CNY",
    minor_unit: 2,
    total_amount: 1800,
    pay_level: 1,
    pay_status: "unpaid",
    order_status: "created",
    note: null,
    created_at: Date.parse("2026-12-02T10:00:00+08:00"),
    updated_at: Date.parse("2026-12-02T10:00:00+08:00"),
    items: [],
    token_expires_at: null,
  };
  const html = renderAdminOrderDetail(ctx(false), order, [], ["preparing", "cancelled"]);
  assert.match(html, /取消订单/);
  assert.match(html, /确认支付/);
  assertScriptAfterBody(html, 'id="order-uuid"');
});

test("orders list poll script runs after the poll marker exists", () => {
  const html = renderAdminOrders(
    ctx(false),
    [],
    0,
    { status: "", order_date: "2026-12-02", q: "", page: 1 },
    0,
  );
  assertScriptAfterBody(html, 'id="poll-since"');
});

test("menu script runs after <body>", () => {
  const product: ProductRow = {
    product_id: "dirty",
    name: "中烘瑰夏 Dirty",
    name_en: "Dirty",
    price_amount: 1700,
    category: null,
    series: null,
    badge: null,
    tags: "[]",
    description: null,
    option_groups: "[]",
    image_key: null,
    available: 1,
    sort_order: 1,
  };
  const html = renderAdminMenu(ctx(false), [product]);
  assertScriptAfterBody(html, 'data-product-form="dirty"');
});
