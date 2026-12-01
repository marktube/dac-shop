-- D1 schema migration 0002 — M2 web ordering (DESIGN.md v0.3 §6.2, §11.3).
-- Applies on top of migrations/0001_schema.sql. Verify locally with:
--   sqlite3 :memory: < migrations/0001_schema.sql
--   sqlite3 :memory: < migrations/0002_m2_ordering.sql   (or `npm run db:check`)
--
-- What 0002 adds, and what it deliberately does NOT add:
-- (a) Menu series/badge/tags/option constraints (qidi extraction gaps):
--     - products.series + products.option_groups already exist in 0001.
--       Per-drink option constraints (temperature / sweetness / ice values
--       + defaults, which differ per drink, e.g. Dirty has no ice group and
--       no sweetness choice) live in option_groups JSON — that IS the
--       data model, so no separate menu_options table is created (one
--       source of truth, no join to keep in sync).
--     - 0002 adds only the display columns 0001 lacked: name_en, badge,
--       tags (JSON array of flavour tags), description.
-- (b) Order fulfilment fields: orders already has fulfilment_mode,
--     customer_name, contact, requested_at (integer epoch),
--     fulfilment_fields (JSON: desk/room number, etc.), note, currency
--     and pay columns, and order_items already has options_snapshot.
--     0002 adds only the two fields 0001 could not hold:
--     - order_items.note: the per-drink note (separate from the options
--       snapshot, so it stays readable without parsing JSON).
--     - orders.requested_text: the requested pickup/delivery time exactly
--       as the customer typed it ("15:30", "10分钟后", "现在做").
--       The qidi order form takes free text; requested_at stays the
--       integer epoch and is only set when an epoch value is supplied.
--       M2 does not parse free text into an epoch (deferred to M3/admin).
-- No tables are renamed, no 0001 statements are touched.
-- Times stay integer epoch; amounts stay integers in the minor unit.

ALTER TABLE products ADD COLUMN name_en TEXT;
ALTER TABLE products ADD COLUMN badge TEXT;
ALTER TABLE products ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE products ADD COLUMN description TEXT;

ALTER TABLE order_items ADD COLUMN note TEXT;

ALTER TABLE orders ADD COLUMN requested_text TEXT;
