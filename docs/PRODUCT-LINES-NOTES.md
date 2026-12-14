# Product lines （产品线） — 2026-12-14

A product line is a first-class level above products: it has its own
name, description and optional banner image (bilingual), and products
belong to a line. Before this, a "series" was only a string on each
product (`products.series` = display name, `products.category` =
series id slug) — no description, no image, and renaming meant
editing every product.

## ⚠️ Deploy order

**Migration `0007_product_lines.sql` must be applied to live D1
BEFORE the new code serves traffic.** `listProductLines()` runs on
every menu render (`/`, `/order`, `/api/menu`) and on the admin menu
page, so new code against the old schema 500s the storefront. Apply
the migration first, then deploy. (The reverse — migration first,
old code still serving — is safe: the old code never references
`product_lines` or `products.line_id`.)

Re-applying `scripts/seed.sql` after the migration is optional: it
refreshes the four seeded lines' names/descriptions/sort order and
each seeded product's `line_id`. It never touches a line's
`image_key`, so an image uploaded in /admin survives a seed re-apply.
It still contains no `brand.wechat_qr_image_key` row.

## Schema + backfill

- `product_lines(line_id PK, name, name_en, description,
  description_en, image_key, sort_order, created_at, updated_at)`.
  No `listed` flag on lines.
- `products.line_id` (nullable FK): ungrouped products are allowed.
- The migration backfills generically (any deployment, no
  shop-specific data): one line per distinct non-null
  `products.category`, `name = COALESCE(series, category)`,
  `sort_order = MIN(products.sort_order)` for that category,
  timestamps 0; then `products.line_id = category`. Products with a
  NULL/empty category stay ungrouped. A shop that already created a
  new series by hand in /admin (series/category typed into the old
  form) gets that series as a line automatically.
- `products.series` / `products.category` stay as a denormalized
  cache, synced from the line on every product save
  (`series = line.name`, `category = line.line_id`; both NULL when
  ungrouped). Client-sent series/category values are ignored.
  Renaming a line refreshes the cache on all its products.

## Customer surfaces

- Showcase menu view (`/?view=menu`) and `/order` render one section
  per line: sections in line `sort_order` (tie-break `line_id`),
  products within a section in product `sort_order`. Section header:
  line name, description paragraph when set, banner image when set
  (`object-fit: cover`, bounded height — never stretched).
- **A line with zero listed products is invisible** on both pages
  and in `/api/menu` (create the line first, add products, it appears
  when the first one is listed). Sold-out products still show
  (greyed, controls disabled); delisted products still hide.
- Ungrouped products (no line, or a line that no longer exists) form
  one final section, headed 其他产品 / "More" — but only when line
  sections also exist; a shop with no lines sees the same flat menu
  as before, with no header.
- English pages: `name_en` / `description_en`, falling back to
  Chinese. The name has one extra legacy step — `line.name_en` →
  the old `menu.series_en` setting → Chinese — so a deployment that
  has not re-applied its seed keeps its English headings.
- `/api/menu` gains `line_id` on each product and a top-level
  `product_lines` array (id, name, name_en, description,
  description_en, image_key, sort_order) for lines with ≥1 listed
  product. Existing fields are unchanged.
- Ordering is untouched: same cards, same cart, no extra step.

## Admin / manager UI

The menu page (owner `/admin/menu`, product manager `/manager`)
gains a 产品线 section above the product list:

- Each line: name, product count, sort order; edit form with name,
  English name, description, English description, sort order, and
  image upload (the existing `/api/admin/upload-image` flow; a
  清除当前图片 checkbox removes the image). Save is in place with a
  persistent "✓ 已保存" — no page reload — and the product forms'
  line dropdowns gain/rename the option immediately.
- ＋ 新增产品线 form (line_id slug, same pattern as product_id).
- 删除产品线 button with a confirm dialog. **Deleting a line never
  deletes products**: its products become ungrouped
  (`line_id`/`series`/`category` cleared), stay listed, and stay
  orderable.
- Product create/edit forms replace the old 系列/分类 text inputs
  with a 产品线 dropdown （不属于任何产品线 + all lines).

API (owner + manager; staff 403; CSRF + JSON body as elsewhere):

- `POST /api/admin/product-lines` — create or update (line_id in the
  body; 201 created / 200 updated). Validation: slug pattern, name
  required (≤100 chars), descriptions ≤1000 chars, `image_key` must
  match `^images/[A-Za-z0-9._-]+$` (absent/empty keeps the current
  image; `clear_image: true` removes it).
- `POST /api/admin/product-lines/:line_id/delete` — 404 when missing.
- Product save: `line_id` string must name an existing line (400
  otherwise); `null`/`""` ungroups; **absent preserves the current
  assignment** so partial API updates don't ungroup by accident.

## Seed files

`examples/*/seed/menu.json` series entries accept optional
`description` / `description_en` (the existing four DAC series have
none — no descriptions were invented for them; add them in the seed
file or in /admin). The seed emits `product_lines` upserts before
the product upserts and sets each product's `line_id` to its series
id. The install wizard picks migration 0007 up automatically (it
applies every file in `migrations/`), and `doctor` now expects the
`product_lines` table.

## How to add a line (owner/manager)

1. Open 菜单 （产品经理模式 or 店主菜单）, scroll to 产品线 → ＋ 新增产品线.
2. Fill in ID （英文小写 + 连字符）, 名称， 描述， 排序 (smaller = earlier),
   optionally upload a banner image. 保存 — "✓ 已保存" means it's in.
3. Edit each product, pick the line in the 产品线 dropdown, 保存.
   The line appears on the customer menu as soon as one listed
   product belongs to it.

## Live deployment (2026-12-14)

- Migration 0007 applied to live D1 BEFORE the code deploy. Backfill
  created 5 lines from the live products: `milk-tea`/启遇 (the owner had
  already added 晴风初度 via admin with series=启遇, category=milk-tea,
  so the new line appeared automatically and sorts first), `geisha-lab`/
  瑰夏研究所， `tea-milk-coffee`/茶味奶咖系列， `inspiration-collab`/
  灵感联名系列， `fruity-variable`/果味变量系列. All 10 products assigned.
- 启遇 line copy filled directly in D1 (owner-supplied Chinese
  description verbatim; name_en `Qiyu` + English description approved by
  the owner). `name_en` also set for the four existing lines from
  menu.json. Full seed re-apply deliberately NOT done (would upsert the
  9 seeded products over any admin edits).
- Live verification (throwaway sessions, deleted after): menu view shows
  启遇 section first with description + 晴风初度； 茶味奶咖系列 hidden
  (its only product is delisted); /order sections render; English menu
  shows Qiyu + English description + Geisha Lab; `/api/menu` returns 4
  product_lines (empty line excluded) and 晴风初度 line_id=milk-tea;
  admin menu page has the 产品线 section with 启遇 listed; staff POST
  /api/admin/product-lines → 403.
- 晴风初度 remains available=0 (sold out) by the owner's choice.

## Follow-up fixes (2026-12-14, branch en-fields-header-fix)

Two issues spotted on the live shop right after the product-lines
deploy; code-only, no migration, no seed change.

- **English menu heading clipped under the header.** `.showcase-header`
  is absolutely positioned over the full-screen `.view-panel` scroll
  containers, whose `padding-top` was a fixed CSS guess (84px, 112px
  on mobile). On mobile English the header wraps taller (brand two
  lines + nav row + Order/中文 row ≈150px), so the panel's "Menu"
  heading slid under the solid header background. The showcase script
  now measures `header.offsetHeight` and sets every panel's
  `padding-top` to that + 16px — immediately, on resize, on load, and
  after each view switch. The CSS values remain the no-JS fallback.
  (Any fixed number breaks again with a longer brand name or another
  language; measure, don't guess.)
- **Admin product form had no English badge/tags/description fields**,
  so a product created in admin （晴风初度） could never get English
  badge/tags/description and showed Chinese copy on the English menu
  and order pages. Edit + create forms now carry 英文徽章 (`badge_en`,
  50), 英文风味标签（逗号分隔） (`tags_en`, 200, pre-filled joined with
  ，), 英文描述 (`description_en`, textarea 2000); 描述 changed from a
  200-char single-line input to a 2000-char textarea. Form JS splits
  `tags_en` on commas like `tags`.
- **Server semantics** (`productInputFromBody`): for `badge_en` /
  `tags_en` / `description_en`, a field ABSENT from the body preserves
  the stored value (partial API updates), PRESENT-but-empty ("" / [])
  clears it — previously empty also preserved, so English copy could
  never be removed through the form. `name_en` could be cleared but
  also cleared on absent; aligned to the same absent-preserves rule.
  Length caps added matching the form maxlengths (validateProduct had
  none): description/description_en ≤ 2000, badge/badge_en ≤ 50, else
  400 with a clear message.
- Tests: `test/en-fields-header-fix.test.ts` (6 new; 229 total) —
  showcase measurement logic present; form fields rendered pre-filled;
  create with English fields persists via the real SQL path;
  present-empty clears; absent preserves; caps reject/accept at the
  boundary.

## Live verification (2026-12-14, commit 0660b14)

- English menu page serves the header-measurement script (offsetHeight +
  resize/load/view-switch re-measure); the "Menu" heading can no longer
  slide under the wrapped English header.
- Admin menu page (throwaway owner session, deleted after) shows
  badge_en/tags_en/description_en fields with 英文徽章/英文描述 labels,
  pre-filled with 晴风初度's English copy (filled via D1 earlier the same
  day with the owner's approval); 描述 is now a textarea.
- The four existing lines' descriptions were also filled the same day:
  expanded from the one-line paraphrases in the qidi extraction doc,
  zh+en approved by the owner (茶味奶咖's stays hidden until its product
  is relisted).
