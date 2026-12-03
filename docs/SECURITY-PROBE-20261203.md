# Probe incident 2026-12-02/03 — fake orders filled the shop

## What happened
An unknown party probed the public order endpoint (`POST /api/orders`)
and placed fake orders. It was not a pricing or data bug: every probe
order was priced correctly server-side (banana latte ¥14) and no
customer data leaked (public lookup shows only the order's own
items/status/time).

- 2026-12-02 21:43–21:52: orders 008 ("刘女士" / 15909826411 /
  "10分钟后"), 009 ("jj" / "2575876" / "hhh"), 010 ("probe" /
  "probe" / "probe", uuid `aaaaaaaa-1111-4111-8111-111111111115`).
  All cancelled by the prober the next morning.
- 2026-12-03 09:41–09:45: orders 001 ("a"), 002 ("cap2"),
  003 ("pm"), 004 ("t1"). All cancelled within minutes.
- 2026-12-03 10:59–11:01: orders 005 ("probe"), 006 ("probe"),
  007 ("p0"), all with contact 13800138000 and time "11:30" —
  valid-format data that passes the M2.9 rules (the prober adapted
  within minutes of the M2.9 deploy). Left OPEN, not cancelled.

## Impact
The three open probe orders filled `limits.max_open_orders` (3/3),
so every real order was rejected with `SHOP_BUSY` (429). Confirmed
live with a valid order attempt before the fix. The shop was
effectively closed to real customers until the fakes were cancelled.

## Remediation (2026-12-03 ~11:10)
Cancelled Dec-3 orders 005/006/007 (created -> cancelled, audit
event rows written, actor "owner"). Verified open orders = 0 and a
valid order then succeeded (pickup 008, immediately cancelled as a
test, lookup token removed). All probe orders are preserved in D1
as cancelled rows — nothing deleted. Orphaned throwaway admin
sessions from the attempt were cleaned up (0 remaining).

## Why format validation alone does not stop this
M2.9 rejects junk contacts/times, but a prober who uses a
valid-format mobile (13800138000 is the canonical test number) and
a valid HH:MM passes it. The endpoint is public by design
(anonymous customer ordering), so the defence has to be
bot/spam-focused, not format-focused.

## Recommended next step (pending owner decision)
- Cloudflare Turnstile on order submit (not Cloudflare Access on
  the whole domain — Access would lock out every customer, since
  the shop must stay public for WeChat link traffic).
- Consider a per-IP order rate limit as a complement, so one IP
  cannot exhaust the global open-order slots.
