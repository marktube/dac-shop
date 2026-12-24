import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../adapters/web/config.ts";
import {
  renderAdminOrders,
  renderAdminSettings,
  type AdminPageContext,
} from "../adapters/web/admin-render.ts";

function ctx(paused: boolean): AdminPageContext {
  return {
    config: { ...DEFAULT_CONFIG, paused },
    role: "owner",
    csrfToken: "test-csrf",
    version: "test",
    webhookConfigured: false,
  };
}

test("settings page shows the current pause state", () => {
  const pausedHtml = renderAdminSettings(ctx(true), { "shop.paused": "1" }, {}, true);
  assert.match(pausedHtml, /当前接单状态：已暂停接单/);
  assert.match(pausedHtml, /id="shop_paused" checked/);
  const openHtml = renderAdminSettings(ctx(false), { "shop.paused": "0" }, {}, false);
  assert.match(openHtml, /当前接单状态：正常接单中/);
  assert.doesNotMatch(openHtml, /id="shop_paused" checked/);
});

test("settings save shows a persistent confirmation instead of reloading", () => {
  const html = renderAdminSettings(ctx(false), {}, {}, false);
  // No auto-reload: the old 600ms reload wiped the "已保存" message
  // before the user could see it. The success message now stays, and
  // the read-only config table is updated in place.
  assert.doesNotMatch(html, /window\.location\.reload\(\)/);
  assert.match(html, /✓ 已保存/);
  assert.match(html, /updateConfigRow\(/);
});

test("orders page: staff base path puts every link under /staff", () => {
  const filter = { status: "", order_date: "2026-12-02", q: "", page: 1 };
  const staffCtx = { ...ctx(false), role: "staff" as const, basePath: "/staff" };
  const html = renderAdminOrders(staffCtx, [], 0, filter, 0);
  assert.match(html, /href="\/staff"/);
  assert.match(html, /<form method="post" action="\/staff\/logout">/);
  assert.match(html, /action="\/staff"/);
  assert.doesNotMatch(html, /href="\/admin/);
  assert.doesNotMatch(html, /href="\/admin"/);
  // Without a basePath the same renderer defaults to the owner area.
  const ownerHtml = renderAdminOrders(ctx(false), [], 0, filter, 0);
  assert.match(ownerHtml, /href="\/admin"/);
  assert.match(ownerHtml, /<form method="post" action="\/admin\/logout">/);
});

test("orders page: owner gets staff + manager join-code buttons, staff gets neither", () => {
  const filter = { status: "", order_date: "2026-12-02", q: "", page: 1 };
  const ownerHtml = renderAdminOrders(ctx(false), [], 0, filter, 0);
  assert.match(ownerHtml, /生成加入码/);
  assert.match(ownerHtml, /issue-staff-code/);
  assert.match(ownerHtml, /\/api\/admin\/staff-codes/);
  assert.match(ownerHtml, /产品经理加入码/);
  assert.match(ownerHtml, /issue-manager-code/);
  assert.match(ownerHtml, /\/api\/admin\/manager-codes/);
  assert.match(ownerHtml, /\/manager\/join/);
  // The admin API parses every POST body as JSON — the buttons must send
  // a JSON body, or the server 400s with "Request body is not valid JSON".
  // (The shared wire() helper sends it for both buttons.)
  assert.match(ownerHtml, /body:JSON\.stringify\(\{\}\)/);
  const staffCtx = { ...ctx(false), role: "staff" as const };
  const staffHtml = renderAdminOrders(staffCtx, [], 0, filter, 0);
  assert.doesNotMatch(staffHtml, /生成加入码/);
  assert.doesNotMatch(staffHtml, /issue-staff-code/);
  assert.doesNotMatch(staffHtml, /issue-manager-code/);
});

test("orders list shows a banner while paused", () => {
  const filter = { status: "", order_date: "2026-12-02", q: "", page: 1 };
  const pausedHtml = renderAdminOrders(ctx(true), [], 0, filter, 0);
  assert.match(pausedHtml, /当前已暂停接单，新单将被拒绝/);
  const openHtml = renderAdminOrders(ctx(false), [], 0, filter, 0);
  assert.doesNotMatch(openHtml, /当前已暂停接单/);
});
