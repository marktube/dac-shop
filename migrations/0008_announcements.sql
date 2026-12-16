-- News / announcements (2026-12-16): a 新闻 section on the homepage.
-- An announcement is one of two kinds:
--   * text article — title + plain-text body edited in /admin,
--     bilingual (title_en/body_en fall back to the Chinese text);
--   * HTML article — an uploaded standalone HTML file (html_key,
--     an R2 object under announcements/) served verbatim as a full
--     page with a sandbox CSP, so its own design and scripts survive
--     but cannot touch site cookies or storage.
-- publish_date is a YYYY-MM-DD display/ordering date and may be
-- backdated (founding articles predate the module). pinned floats an
-- announcement above newer ones; published = 0 is a draft, invisible
-- on every customer surface. No seed rows: announcements are
-- shop-specific content, the framework ships the table empty.
--
-- Apply to live D1 BEFORE deploying code that reads announcements:
-- listAnnouncements() runs on every homepage render (the news
-- panel), so the new code against the old schema would 500 the
-- storefront.
CREATE TABLE announcements (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  title_en TEXT,
  summary TEXT,
  summary_en TEXT,
  body TEXT,
  body_en TEXT,
  html_key TEXT,
  cover_image_key TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 0,
  publish_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
