-- D1 schema migration 0003 — M2.3 English descriptions/tags/badges.
-- Applies on top of migrations/0001_schema.sql + 0002_m2_ordering.sql.
-- Verify locally with `npm run db:check`.
--
-- The English storefront (?lang=en) was rendering drink descriptions,
-- flavour tags and badges in Chinese (M2.2 known gap): the products
-- table had no English slots for them. 0003 adds three nullable
-- columns; the seed fills them from examples/dac/seed/menu.json and the
-- renderer falls back to the Chinese field when an _en value is missing
-- (so a shop that never seeds them keeps working).
-- No tables are renamed, no 0001/0002 statements are touched.

ALTER TABLE products ADD COLUMN description_en TEXT;
ALTER TABLE products ADD COLUMN tags_en TEXT;
ALTER TABLE products ADD COLUMN badge_en TEXT;
