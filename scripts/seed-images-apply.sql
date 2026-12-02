-- M2.1 live update: set image_key + description for the 9 live products.
-- Apply AFTER the M2.1 deploy (the code reads products.image_key; the
-- /assets/* route serves the R2 objects). Safe to re-run (plain UPDATEs).
--   wrangler d1 execute dac-shop --remote --file scripts/seed-images-apply.sql
-- (The wrangler step needs the deploy token — run it from the parent session.)

UPDATE products SET image_key = 'images/9a7525846c93-brand_img_06.webp', description = '浅烘瑰夏的花果明亮感，叠加气泡的轻盈与清醒。' WHERE product_id = 'geisha-sparkling-americano';
UPDATE products SET image_key = 'images/1aa64f9ca64a-brand_img_07.webp', description = '中烘瑰夏带来更稳的甜感与厚度，入口分层清晰。' WHERE product_id = 'geisha-dirty';
UPDATE products SET image_key = 'images/a3e5bd28ccf9-brand_img_08.webp', description = '瑰夏村庄豆制作的稳定型拿铁，香气柔和，甜感饱满。' WHERE product_id = 'geisha-village-latte';
UPDATE products SET image_key = 'images/a4e1dccaee63-brand_img_01.webp', description = '班奇玛吉瑰夏豆的细腻风味版本，白花与柑橘更突出。' WHERE product_id = 'geisha-citrus-latte';
UPDATE products SET image_key = 'images/23b61965f426-brand_img_09.webp', description = '茶味奶咖系列的代表款，茶叶的清雅与奶咖的顺滑交织。' WHERE product_id = 'chayanyuese-limited';
UPDATE products SET image_key = 'images/ba303d7c9f94-brand_img_10.webp', description = '保留灵感来源识别度，同时加入启迪第一深情咖啡馆的包装语境。' WHERE product_id = 'blue-bottle-latte';
UPDATE products SET image_key = 'images/6fb31e7e6da1-brand_img_11.webp', description = '整体轮廓更简洁、更国际感，适合作为精品拿铁线。' WHERE product_id = 'percent-collab-latte';
UPDATE products SET image_key = 'images/42cf3d345ee2-brand_img_12.webp', description = '橙子让美式更清爽，适合作为第一次尝试本店的选择。' WHERE product_id = 'orange-c-americano';
UPDATE products SET image_key = 'images/73ecf0d3e50f-brand_img_13.webp', description = '香蕉让拿铁更柔和。香甜但不喧闹，适合需要稳定续航的时候。' WHERE product_id = 'banana-latte';
