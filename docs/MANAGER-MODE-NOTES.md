# Manager mode （产品经理） — 2026-12-04

A third role, parallel to staff: the product manager may only touch the
menu. Owner (everything) and staff (orders only) are unchanged.

## Role & paths

| Role | Display | Home area | Can do |
|---|---|---|---|
| owner 店主 | 店主 | `/admin` | everything |
| staff 店员 | 店员 | `/staff` | view orders, confirm pay, cancel, move order status |
| manager 产品经理 | 产品经理 | `/manager` | view/create/edit products, sold-out toggle, delist/relist, image upload |

- **Join:** owner issues an 8-digit one-time code from the
  "产品经理加入码" section on the orders page (next to "店员加入码");
  the manager joins at GET/POST `/manager/join` and lands on `/manager`.
  Session 12h, logout at `/manager/logout` → `/manager/join`.
- **API:** manager calls the existing `/api/admin/*` product endpoints
  (role-checked); the API path does not move.
- **Routing:** `src/index.ts` routes `/manager` and `/manager/*` to the
  admin handler — the /staff move once 404d live because this condition
  was missed; router-level tests in `test/router.test.ts` cover both
  areas now so a routing gap cannot slip through again.

## Permissions (server-side)

- Menu endpoints (`/api/admin/products*`, `/available`, `/listed`,
  `/api/admin/upload-image`): owner + manager. Staff still 403.
- Everything else is closed to the manager: order pay/status/refund and
  the order list/detail APIs → 403; settings, alerts, both code
  endpoints → 403 (owner only). HTML pages in other areas redirect a
  manager session home to `/manager` (staff → `/staff`, owner → `/admin`).
- Deny messages name the role ("产品经理账号没有…权限"), via
  `roleLabel()` in `adapters/web/admin.ts`.

## Codes are role-bound

Migration `0006_manager_role.sql` adds `bind_codes.role`
(`'staff'` default; existing codes keep working). `consumeBindCode`
takes the expected role and only consumes a matching code — a
wrong-role attempt does NOT burn the code (the first version of this
change consumed before checking the role, and a staff code used at
`/manager/join` was destroyed; the role filter is now inside the atomic
UPDATE). **Apply migration 0006 to live D1 BEFORE deploying**: the
INSERT lists the role column explicitly.

## Verification

- Tests: 210 pass (12 new in `test/manager-mode.test.ts`, 2 new in
  `test/router.test.ts`); typecheck 0 errors; `db:check` schema OK;
  leak check OK.
- Covered: join page + full join flow + logout; manager menu powers
  (create/edit/toggle/delist/upload); manager 403s on every order /
  settings / code route; role-bound codes both ways; staff cannot reach
  `/manager`; owner behaviour unchanged.
- Not verified live: branch not pushed or deployed (parent to verify
  after applying migration 0006 to live D1).

## Live verification (2026-12-04, after deploy 6e7448a)

Migration 0006 applied to live D1 first (bind_codes.role column added;
existing codes default to 'staff'). Then:
- `/manager/join` → 200 (form posts to /manager/join); unauthenticated
  `/manager` → 302 to /manager/join.
- Issue manager code → 200 (8 digits); issue staff code → 200.
- Staff code at /manager/join → 403 "码无效…" and the code was NOT burned
  (it still joined at /staff/join afterwards → 302). Role-bound codes work.
- Manager code at /manager/join → 302; manager `/manager` → 200 (shows
  产品经理 + 菜单）.
- Manager `/staff` → 302 to /manager; manager `/admin` → 302 to /manager;
  manager `/api/admin/orders` → 403.
- Manager menu write verified live: banana-latte available 0 → 200, then
  back to 1 → 200; final state confirmed available=1 via /api/menu.
- All test sessions deleted after verification.
