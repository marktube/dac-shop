# Staff mode + customer-cancel removal + desk-delivery removal (2026-12-04)

Three changes on branch `staff-mode-no-desk`, all in one deploy. No D1
migration (no schema change). Tests: 194 pass, typecheck 0 errors, leak
check OK.

## 1. Customer cancel removed

- The public `POST /api/orders/:uuid/cancel` endpoint is gone. It now
  answers **410 Gone** (`CUSTOMER_CANCEL_DISABLED`, "顾客取消已关闭，请联
  系店家取消订单") for any order, token, or body — a client can tell it
  was deliberately removed, not mistyped.
- The DB `cancelOrder` is untouched (admin cancel uses it). Cancellation
  is owner/staff only, via `POST /api/admin/orders/:uuid/status` with
  `to_status: "cancelled"` (same state-machine guard: created / preparing
  / ready only, never delivered / completed).
- The customer lookup page (`/o/:token`) never had a cancel button, so no
  UI change was needed there.

## 2. Staff mode — audited and enforced

Staff (one-time-code join, unchanged) may ONLY do order operations:

| Allowed | Route |
|---|---|
| View orders list / detail | `GET /admin`, `GET /admin/orders/:uuid`, `GET /api/admin/orders`, `GET /api/admin/orders/:uuid` |
| Confirm payment | `POST /api/admin/orders/:uuid/pay` |
| Cancel an order | `POST /api/admin/orders/:uuid/status` with `to_status: "cancelled"` |
| Move order status | `POST /api/admin/orders/:uuid/status` (preparing / ready / completed / delivered) |

Staff may NOT (403 `FORBIDDEN`):

- Edit menu/products (`POST /api/admin/products*`, `/available`,
  `/listed`, image upload), change any settings (`POST
  /api/admin/settings` — incl. pay.level, limits, paused, brand), manage
  staff codes (`POST /api/admin/staff-codes`), view `/admin/status`
  (incl. the 今日收款对账 reconciliation section) or the alerts
  endpoints, or refund a payment.
- **Refund is now owner-only** (was owner+staff). A refund is a payment
  operation, not an order-status operation. The refund button on the
  order-detail page is hidden from staff (the API 403s them anyway).
- Audit result: refund was the only gap. Menu, settings, staff-codes,
  status page, alerts, and image upload were already owner-only; the
  order list/detail, pay, and status-move routes were already correctly
  open to staff.

## 3. Desk delivery disabled

- `examples/dac/brand.json`: `fulfillment.modes` is now `["pickup"]`
  (was `["pickup","deliver_to_desk"]`); `shop.pickup_note` is now
  "到店自取" and `shop.pickup_note_en` "Pickup in store" (the
  送餐到工位 mention is gone). The `intro` / `intro_en` copy was
  updated the same way.
- `scripts/seed.sql` was regenerated from brand.json, so a future seed
  re-apply carries `["pickup"]` and does not re-enable desk delivery.
- The /order form renders from config: it now shows the pickup radio
  only. The desk-number field is only rendered when `deliver_to_desk`
  is an enabled mode (its "送餐到工位" placeholder is gone with it).
  Server validation already rejected modes outside config, so a
  `deliver_to_desk` order now gets 400 `INVALID_FULFILLMENT_MODE`.
- Existing `deliver_to_desk` orders (if any) are untouched: no data
  migration, no breaking rows. They stay viewable on the lookup page
  and in /admin, and can still be paid and run to completed (verified
  by a test that inserts one directly at the DB layer).

## Owner steps after deploy

Items 1–2 need nothing in D1. Item 3 does: **the deploy alone does not
change the live setting** — live D1 still has
`fulfillment.modes = ["pickup","deliver_to_desk"]` until it is set.
Apply this D1 upsert (functional — without it the shop still offers
desk delivery):

```sql
INSERT INTO settings (key, value, version) VALUES ('fulfillment.modes', '["pickup"]', 1)
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
```

Copy clean-up (cosmetic — the same D1 upsert shape; `brand.intro` /
`brand.intro_en` can also be edited in /admin settings under 首页介绍）:

```sql
INSERT INTO settings (key, value, version) VALUES ('shop.pickup_note', '到店自取', 1)
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
INSERT INTO settings (key, value, version) VALUES ('shop.pickup_note_en', 'Pickup in store', 1)
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
```

(`shop.pickup_note` is not an /admin-editable field, so it needs the D1
upsert. The seed already carries the new values, so a future full seed
re-apply would set them too — but do not re-apply a full seed just for
this.)

## Live verification (2026-12-04, after deploy e5b25af)

- `/__health` 200; `/order` 200 — pickup radio only, `deliver_to_desk` radio
  gone, "送餐到工位" count 0 (the one remaining `deliver_to_desk` string
  is the generic desk-field JS toggle, not an option).
- Live D1: `fulfillment.modes = ["pickup"]`, `shop.pickup_note = 到店自取`,
  `shop.pickup_note_en = Pickup in store`, `pay.level = 2` (unchanged).
- Customer cancel: `POST /api/orders/:uuid/cancel` → **410
  `CUSTOMER_CANCEL_DISABLED`** ("顾客取消已关闭，请联系店家取消订单").
- Settings page (throwaway owner session, deleted after): contains
  `✓ 已保存` ×2, `updateConfigRow` ×3, `shop-status-line` ×2,
  `location.reload` ×0.

## Brand-save feedback fix (commit e5b25af, same deploy)

Root cause of the user's "保存品牌没反馈" report: the save DID work, but
the success message `已保存，正在刷新…` showed for only 600 ms before
`window.location.reload()` wiped it — too brief to notice, and after the
reload the page looked identical, so it felt like nothing happened.
Fix: both forms (接单控制 + 品牌） now show a persistent `✓ 已保存` and
update the read-only config table (and the pause status line) in place,
with no reload. Test `settings form reloads after a successful save`
updated to assert the new behaviour.

## Staff join-code button (commit 19e1fa1, live 2026-12-04)

Gap found when the owner asked how staff mode is entered: the join flow
(`/admin/staff/join` + 8-digit one-time code, 10 min expiry) existed since
M3, but the owner had no UI to issue a code — `POST /api/admin/staff-codes`
was only reachable by hand. The orders page now has an owner-only
"店员加入码" section with a "生成加入码" button (code shown once, 10 min
validity noted). Live-verified end to end: issue code → 200 (8 digits);
join with the code → 302 + staff session cookie; staff `/admin` → 200
(shows 店员， no join-code button); staff `/admin/settings` and
`/admin/menu` → 403. All test sessions deleted after verification.
Tests: 195 pass.

## Join-code button JSON-body fix (commit 2f42c50, live 2026-12-04)

The owner reported clicking "生成加入码" showed "Request body is not valid
JSON". Root cause: the button's fetch sent no body, but the admin API
parses every POST body as JSON (`JSON.parse("")` throws). The button now
posts an empty JSON object, like every other admin API call. Lesson: the
earlier live check issued the code by hand with `-d '{}'`, so it never
exercised the button's actual request — a button must be verified through
its own request shape. Re-verified end to end after the fix: issue code
→ 200 (8 digits); join → 302; staff `/admin` → 200; staff
`/admin/settings` → 403. Test sessions deleted. Regression test asserts
the rendered script contains `body:JSON.stringify({})`. Tests: 195 pass.

## Staff area moves to /staff (branch staff-path, 2026-12-04, not yet live)

The owner asked staff login to live outside /admin. New layout:

- **Join**: `GET/POST /staff/join` (form posts to `/staff/join`, success
  redirects to `/staff`). `GET/POST /admin/staff/join` 302-redirects to
  `/staff/join` so the old URL does not break.
- **Working area**: `/staff` (orders list) and `/staff/orders/:uuid`
  (detail) — same orders UI, but every link (nav, order rows, filter
  form, pagination, logout) points under `/staff`, never `/admin`. The
  detail action buttons still call `/api/admin/*` (API path unchanged,
  role-checked).
- **/admin is owner-only for pages**: a staff session hitting any /admin
  HTML page (orders, detail, menu, settings, status) is 302-redirected
  to `/staff`, not shown a 403 page. Owner sessions are unaffected;
  unauthenticated visitors still go to `/admin/login`. Unauthenticated
  visitors to `/staff*` go to `/staff/join`.
- **Logout**: `/staff/logout` revokes the session and redirects to
  `/staff/join`; `/admin/logout` stays for the owner (`/admin/login`).
- **Rendering**: `AdminPageContext.basePath` ("/admin" default, "/staff"
  in the staff area) drives all page links via `areaBase()`; the orders
  list/detail rendering is shared, not duplicated. Role checks are
  unchanged (staff 403 on menu/settings/status APIs and staff-codes).
- **Copy**: the orders-page "店员加入码" hint now names `/staff/join`.

Tests: 199 pass (3 new staff-path tests: join page + old-path redirect,
full join flow + staff logout, owner keeps /admin + login routing).

## Router fix for /staff (commit 486ee59, live 2026-12-04)

The /staff move first deployed with the routes live in handleAdminRequest
but the Worker entry point (src/index.ts) still only routed /admin* there
— so /staff/join 404d live while every handler-level test passed. Fix:
src/index.ts now routes /staff and /staff/* to handleAdminRequest. Added
test/router.test.ts, which goes through the real Worker fetch entry point
so a routing gap cannot slip through again (a new area path must be added
to the router condition AND covered by a router-level test). Re-verified
end to end after the fix: /staff/join → 200 (form posts to /staff/join);
issue code → 200 (8 digits); join at /staff/join → 302; staff /staff →
200 (shows 店员， zero /admin hrefs); staff /admin → 302 to /staff.
Test sessions deleted. Tests: 202 pass.

## Poll false "N 个订单更新" banner — bug + fix (2026-12-10, commit 9210ebd)

- Symptom (user report): after filtering the orders list to a view with no
  matches, the page kept showing "有 50 个订单更新，点击刷新查看。" and
  re-showing it after a while. The user suspected order status updates not
  being handled — close: the status updates WERE recorded (updated_at is
  bumped on cancel/status/pay/refund), but the poll re-reported them as new.
- Root cause, two parts: (1) `ordersList` computed the poll baseline
  `maxUpdatedAt` as the max `updated_at` of the current page — 0 when the
  filtered list is empty — so the poll fetched `updated_since=0` and every
  historical order counted as fresh (all 50 cancelled Dec 2–4 orders).
  Idle >10s, the poll auto-reloads the page, which resets the baseline to
  0 again — the false banner looped forever. (2) The poll fetched only
  `updated_since`, ignoring the active date/status/q filter, so updates
  outside the current view raised the banner too.
- Fix: (1) fall back to `nowMs` when the filtered list is empty, so only
  changes after this render count; (2) the poll script reads the filter
  form (date/status/q) and appends it to the feed URL (the API already
  accepted those params). Regression tests in m3.test.ts (212 pass).
- Live verification (throwaway owner session, deleted after): filtered
  view `?date=2026-12-10&status=created` shows "没有符合条件的订单",
  `poll-since` is the render time (not 0), the poll script carries the
  filter readers, and the feed with the new baseline returns 0 orders.
