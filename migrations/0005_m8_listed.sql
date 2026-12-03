-- M8 (FIX B): 下架状态 — distinct from sold-out (available).
-- listed = 1: on sale, shown on the menu / order pages and in the
-- showcase menu view. listed = 0: delisted — hidden from every
-- customer surface, visible only in /admin, restorable with 上架.
-- A sold-out product (available = 0) still shows, greyed; a delisted
-- one does not show at all.
ALTER TABLE products ADD COLUMN listed INTEGER NOT NULL DEFAULT 1;
