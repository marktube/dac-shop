-- Product lines (2026-12-14): a first-class level above products.
-- Before this, a "series" was only a string on each product
-- (products.series = display name, products.category = series id
-- slug) — no description, no image, and renaming meant editing every
-- product. A product line has its own row: name + description (+
-- optional image), bilingual, with its own sort order. Products point
-- at a line via products.line_id (nullable: ungrouped products are
-- allowed and render in a final header-less section).
--
-- The old series/category columns stay as a denormalized cache,
-- synced from the line on every product save (series = line.name,
-- category = line.line_id; both NULL when ungrouped).
--
-- Generic backfill (any deployment, no shop-specific data): one line
-- per distinct non-null products.category, named from the series
-- string, sorted by the earliest product in that category. Products
-- whose category is NULL stay ungrouped.
--
-- Apply to live D1 BEFORE deploying code that reads product_lines:
-- listProductLines() runs on every menu render, so the new code
-- against the old schema would 500 the storefront.
CREATE TABLE product_lines (
  line_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_en TEXT,
  description TEXT,
  description_en TEXT,
  image_key TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
ALTER TABLE products ADD COLUMN line_id TEXT REFERENCES product_lines(line_id);
INSERT INTO product_lines (line_id, name, name_en, description, description_en, image_key, sort_order, created_at, updated_at)
  SELECT category, COALESCE(MAX(series), category), NULL, NULL, NULL, NULL, MIN(sort_order), 0, 0
  FROM products
  WHERE category IS NOT NULL AND category <> ''
  GROUP BY category;
UPDATE products SET line_id = category WHERE category IS NOT NULL AND category <> '';
