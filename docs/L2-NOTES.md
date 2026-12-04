# L2 — 商户收款码支付 (DESIGN.md §8)

Branch: `l2-merchant-pay`. Status: built, tests pass, **not yet deployed**
(owner still needs to open the merchant account and upload the code
image(s); see "What the owner still needs to do" below).

## What L2 is

L2 is the second rung of the payment ladder (DESIGN.md §8):

| 级别 | 形态 | 状态 |
|---|---|---|
| L1 | 到店付（订单 + 取餐号，柜台结算） | 首发，已上线 |
| **L2** | **商户收款码 + 店长确认（半自动对账）** | **本分支** |
| L3 | 微信支付 JSAPI / 支付宝当面付 | 未设计（不能备 ICP） |

The framework never touches money: the customer scans the shop's own
merchant payment code and pays the merchant directly; the shop only
records the payment and confirms it. L1 behaviour is unchanged while
`pay.level` is 1 (the default).

## What was built

### Settings

- `pay.level` — "1" = L1 pay in store, "2" = L2 merchant code.
  Default 1; only an explicit "2" enables L2. Editable on the
  /admin settings page （接单控制 → 支付方式 dropdown). Server-side
  validation rejects anything other than "1"/"2" (400).
- `brand.pay_qr_wechat_image_key` — WeChat Pay merchant-code image
  key under `/assets/*` (empty = not set).
- `brand.pay_qr_alipay_image_key` — Alipay merchant-code image key
  (empty = not set).
- Both QR keys are editable brand fields on /admin settings (same
  pattern as `brand.wechat_qr_image_key`: paste the R2 key, max 200
  chars, storage-key shape validated). They are also mapped in
  `seed.ts` from `brand.json`, so a future example can ship them;
  the live example has no keys yet, so the seed adds nothing.

### Order creation

`handleCreateOrder` sets `pay_level` from `config.payLevel`
(previously hardcoded to 1). New orders on L2 carry `pay_level=2`;
L1 orders are unchanged.

### Order status page (`/o/:token`)

The hardcoded "到店付" line is replaced by a level-aware block:

- **L1**: the old line, unchanged — "到店付（取餐时柜台结算）".
- **L2, unpaid, code(s) set**: the set merchant code image(s)
  (WeChat / Alipay, labelled, side by side when both are set) plus
  the amount and the pickup number, with "付款后请等待店家确认，
  确认后开始制作。"
- **L2, unpaid, no code set**: no image at all — "请到店扫码付款：
  金额 …，取餐号 …" plus "付款后请等待店家确认。" Never a broken
  image.
- **L2, confirmed**: "支付已确认（商户收款码）".
- **L2, refunded**: "已退款（商户收款码）".

Code images keep their natural ratio (width 150px, height auto).

### Pay confirm (audit)

The existing `POST /api/admin/orders/:uuid/pay` (unpaid → confirmed)
is unchanged and already satisfies DESIGN §8's audit rule: it
records a `pay_confirmed` row in `order_events` with the actor
(`owner` / `staff`), visible in the order detail timeline. The
detail page's confirm hint is now level-aware: on L2 it reads
"请先核对商户 App 到账记录再确认支付（不认截图），确认后再开始
制作。" — screenshots are not accepted as proof of payment.

The detail page's pay row now names the level: "到店付（L1）" or
"商户收款码（L2）" instead of the hardcoded "到店付，L1".

### Refund

- New endpoint `POST /api/admin/orders/:uuid/refund` (owner + staff).
  `confirmed → refunded` only; an unpaid order gets 409
  "只有已确认支付的订单可以退款". A second refund on the same order
  also 409s. The actor is recorded as a `pay_refunded` timeline
  event. The money itself moves in the merchant App — the endpoint
  only records the refund in the shop.
- New "确认退款" button on the admin order detail, shown only while
  `pay_status` is confirmed, with a confirm dialog ("请先在商户 App
  里完成退款操作。"). It joins the M2.1.4 race guard: all action
  buttons disable while a request runs.
- New `ShopDb.refundPayment` (D1 + Memory implementations) and the
  `pay_refunded` timeline label ("确认退款").

### Daily reconciliation

- New `ShopDb.listConfirmedPayments(order_date)` — today's confirmed
  payments (pickup number, amount, level, confirmer, confirmed time),
  oldest first. An order confirmed and later refunded is excluded
  (its money is no longer received).
- `/admin/status` (owner-only) gains a "今日收款对账" section listing
  those payments plus the day total, so the owner can check them one
  by one against the merchant App's receipt record. Empty days show
  "今日暂无已确认收款。" This is a read-only view; the M7 daily
  report (Cron → SQL → AI → WeCom) is a separate deferred item.

## Tests

`test/l2.test.ts` — 11 tests, all passing (suite total 188):

- pay.level=2 → new orders pay_level=2; default / invalid → 1.
- Order page: both codes set (both images + amount + pickup no +
  wait-for-confirmation); one code set (only that one, no broken
  image); none set (in-store note, no image); L1 keeps the old line;
  confirmed / refunded L2 orders state it and hide the QR.
- Pay confirm records the actor (`owner`) in `order_events`.
- Refund: confirmed → refunded 200 + audit event; unpaid → 409;
  second refund → 409; missing order → 404.
- Admin detail: L2 label, merchant-App hint, refund button only
  once confirmed.
- Reconciliation: `listConfirmedPayments` returns only the
  still-confirmed payment (a refunded one drops out) with the right
  fields; `/admin/status` shows the section and the day total.
- Settings: `pay_level` "3" → 400, "2" → 200 and stored; the
  settings form offers the select and both QR key fields.
- D1: `refundPayment` + `listConfirmedPayments` against real SQL
  (node:sqlite via `liveDb`): confirm two orders, refund one, only
  the still-confirmed payment is listed with the right fields.

Full suite: `npm test` 188 pass / 0 fail. `npm run typecheck` 0
errors. `bash scripts/check-no-dac-leak.sh` OK. `npm run db:check`
schema OK (no migration — `pay_level` / `pay_status` / `order_events`
already exist).

## What the owner still needs to do

1. **Open the merchant account** and get the merchant payment code(s)
   (WeChat Pay merchant code and/or Alipay merchant code). A personal
   static code must NOT be used for business collection (银发
   〔2021〕259 号）.
2. **Send the code image(s)** to Muse (or upload via the admin image
   upload and paste the returned key): each image goes to R2 under
   `images/…`, then set `brand.pay_qr_wechat_image_key` and/or
   `brand.pay_qr_alipay_image_key` on /admin settings (brand section).
3. **Flip `pay.level` to 2** on /admin settings （接单控制 → 支付方式
   → 商户收款码（L2）) once the code(s) are in place. Until then the
   shop stays on L1 and nothing changes for customers.
4. **Daily routine (L2)**: confirm payments only against the merchant
   App's receipt record (never a screenshot); reconcile each day on
   /admin/status （今日收款对账）; refunds are done in the merchant App
   first, then recorded with the 确认退款 button.

## Notes / follow-ups

- The merchant code image is displayed as-is from R2; if the code is
  ever replaced (e.g. a new merchant account), upload the new image
  and update the key — the old key keeps working until then.
- "张贴的收款码要防贴纸调换" (DESIGN §8) applies to a physically
  posted code; the L2 code here is shown digitally on the order page,
  so there is no posted code to tamper with. If the shop later prints
  a code for the counter, that copy needs the usual physical checks.
- L3 (online payment) stays un-designed: it needs a certified entity,
  a merchant number, and ICP filing for dac.liuyc.uk.

## Live verification (2026-12-04 ~09:05, main HEAD 49ba9e8)

- `/__health`, `/`, `/order` all 200 after the Workers Builds deploy.
- /admin/settings (throwaway owner session, deleted after): HTTP 200, 支付方式 dropdown present with 到店付（L1） selected, 商户收款码（L2） option present; 微信商户收款码图片 key and 支付宝商户收款码图片 key fields present.
- /admin/status (same session): HTTP 200, 今日收款对账 section present.
- Live D1 has no `pay.*` settings yet, so `pay.level` defaults to 1 — L1 behaviour unchanged until the owner uploads the merchant QR code(s) and flips the dropdown to 2.
- Note: the first two live-check attempts returned 302 because the throwaway-session script hashed the token as raw bytes (`sha256(bytes.fromhex(token))`); the real `hashSessionToken` is SHA-256 of the token string as UTF-8. Fixed in the check script; the two orphan wrong-hash sessions were deleted.

## Merchant code wired in + L2 enabled (2026-12-04 ~12:10)

- Owner's WeChat Pay merchant code (第一深情咖啡厅, 经营 badge) uploaded to R2 as `images/d56a82a818cc-wechat-pay-qr.jpg` (JPEG 1170x1618, 199,708 bytes; GET-back sha256 identical).
- Live D1: `brand.pay_qr_wechat_image_key` set to that key; `pay.level` flipped to `2`.
- End-to-end live verification (test order inserted directly in D1, deleted after): /o/:token for an L2 unpaid order returns 200 with the QR image, amount + pickup number, and "付款后请等待店家确认"; /admin/settings shows pay.level=2 selected and the QR key field filled.
- Alipay merchant code not yet provided (only WeChat so far); `brand.pay_qr_alipay_image_key` still empty. New orders from now on are pay_level=2. Existing L1 orders (#026/#027) are unaffected.
