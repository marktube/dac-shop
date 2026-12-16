# News / announcements （新闻公告） — 2026-12-16

The homepage gains a 新闻 (News) section: announcements the owner or
product manager publishes from the admin area. Two article kinds:

- **Text article （普通公告）** — title + plain-text body edited in
  admin, bilingual (`title_en` / `summary_en` / `body_en` fall back
  to the Chinese text). The body is plain text: blank lines split
  paragraphs, everything is escaped, so a body can never inject
  markup.
- **HTML article （专题公告）** — an uploaded standalone `.html` file
  served verbatim as a full page at `/news/:slug`, keeping its own
  design and scripts (the founding blog post and the 启遇 brand-story
  page are this kind). It is served with
  `Content-Security-Policy: sandbox allow-scripts` — an opaque
  origin, so the page's scripts run but cannot read site cookies or
  storage, and cannot call the admin APIs as the logged-in owner.
  `X-Content-Type-Options: nosniff` rides along. HTML files live in
  R2 under `announcements/` and are only ever served through
  `/news/:slug` (never `/assets/*`, which is `images/` only).

## ⚠️ Deploy order

**Migration `0008_announcements.sql` must be applied to live D1
BEFORE the new code serves traffic.** `listAnnouncements()` runs on
every homepage render (the news panel), so new code against the old
schema 500s the storefront. Apply the migration first, then deploy.
(The reverse — migration first, old code still serving — is safe:
the old code never references `announcements`.)

No seed rows: announcements are shop-specific content and the
framework ships the table empty. `scripts/seed.sql` is unchanged.

## Schema

`announcements(slug PK, title, title_en, summary, summary_en, body,
body_en, html_key, cover_image_key, pinned, published, publish_date,
created_at, updated_at)` (migration 0008).

- `slug` is the URL name (`/news/<slug>`), `[a-z0-9-]` like
  `product_id`; fixed at creation.
- `publish_date` is a `YYYY-MM-DD` display/ordering date and may be
  backdated — founding articles predate the module.
- `pinned = 1` floats above newer announcements; `published = 0` is
  a draft, invisible on the homepage list and 404 at `/news/:slug`
  (indistinguishable from a missing slug).
- Display order everywhere: pinned first, then `publish_date` DESC,
  then `created_at` DESC.
- Deleting an announcement deletes the row only. Its R2 objects
  (`html_key`, `cover_image_key`) stay in storage — cleanup is
  manual, so an accidental delete never destroys the uploaded page.

## Public surfaces

- The news list lives in the homepage NEWS section (2026-12-16 home
  redesign; the old 新闻 nav tab/view is gone, legacy `?view=news`
  links fall back to the homepage). Showcase nav: 首页 / 关于我们 /
  萃取魔法 / 菜单. The list shows date (· 置顶 when pinned), serif
  title, 2-line-clamped summary and cover image, linking to
  `/news/:slug` (preserving `?lang=en`); two columns ≥720px.
- `GET /news/:slug` — text articles render in the site chrome with a
  back link to the news list and a language toggle; HTML articles
  serve the R2 object verbatim (404 if the object is missing).
  Routed explicitly in `src/index.ts` with a router-level test
  (the /staff 404 lesson).

## Admin

- 公告管理 page at `/admin/news` (owner) and `/manager/news`
  (product manager) — same page, area-base links; the two
  cross-redirect to each other's copy, staff are redirected to
  `/staff`. Nav: owner 订单 / 菜单 / 公告 / 设置 / 状态， manager
  菜单 / 公告.
- The page lists drafts and published together (marked 草稿 /
  已发布 / 置顶 / 专题）, with create/edit forms: slug (create-only),
  title/title_en, summary/summary_en, body/body_en textareas, cover
  image upload (reuses `/api/admin/upload-image`), HTML file upload,
  pinned/published checkboxes, publish_date. Save is in place with
  the persistent "✓ 已保存" and the button race guard; delete asks
  for confirmation and removes the entry in place.
- APIs (owner + manager; staff 403 on all three):
  `POST /api/admin/announcements` (create/update — the add form
  sends `create: true`, so a slug collision is a 409 instead of an
  overwrite), `POST /api/admin/announcements/:slug/delete`,
  `POST /api/admin/upload-html` (multipart, `.html` only, ≤ 5 MB,
  stored as `announcements/<12-hex>-<sanitized>.html`).
- Validation: title required (≤ 200), summary ≤ 500, body ≤ 20000,
  `publish_date` a real `YYYY-MM-DD` date (absent on create defaults
  to today in the shop timezone), `html_key` must match
  `announcements/*.html`, `cover_image_key` the usual `images/`
  rule. A published announcement must have a body or an `html_key`;
  drafts may be empty. Optional fields follow the product `_en`
  absent-vs-empty rule: absent preserves, present-empty clears.

## How to publish

- **Text article**: 公告管理 → 新增公告 → fill slug/title/body,
  tick 发布， save. It appears in the homepage NEWS section immediately.
- **HTML article**: 公告管理 → 新增公告 → fill slug/title/summary,
  choose the `.html` file under 专题 HTML， tick 发布 (and 置顶 if it
  should stay on top), save. The list entry links to the page
  served verbatim. Re-uploading a file on edit replaces the page;
  清除专题 HTML turns it back into a text announcement.

## Live verification (2026-12-16)

Migration 0008 applied to live D1 before push (b273d34); Workers Builds
deployed, nav tab 新闻 appeared after ~1 min propagation. First two
articles published through the real admin API (throwaway owner session,
deleted after): `founding` （建站博文《咖啡馆接单系统三迁其址》,
2026-12-02, unpinned) and `qiyu-star-chart` （启遇星图， 2026-12-08,
pinned). List order pinned-first confirmed on the homepage; both
`/news/:slug` pages return 200 with `Content-Security-Policy: sandbox
allow-scripts` + nosniff, HTML served verbatim (qiyu page byte-identical
to the uploaded file). Same day: 陈业昕 promoted 实习咖啡师→咖啡师，
赵若男 gained 启遇产品线主理人 (brand.team single-setting update).
