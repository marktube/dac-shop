# Style notes — 暖纸编辑部 warm-paper editorial

Chosen by the owner 2026-12-16 from three directions (A 深空启遇
deep-space, B 暖纸编辑部 warm-paper editorial, C 清透茶室 clear tea
room; mockup kept with the project work files). The founding news
article page already used this palette; the customer site now matches
it. This is a CSS-only restyle: class names, DOM structure (plus two
additive wrappers, below), view switching, ordering flow and bilingual
strings are unchanged.

## Tokens

All customer-facing CSS lives in the `CSS` array in
`adapters/web/render.ts`, driven by variables declared once at the top:

| Token | Value | Role |
|---|---|---|
| `--paper` | `#faf7f2` | page background |
| `--ink` | `#2b2118` | body text, primary buttons, line-head rule |
| `--soft` | `#6f6152` | secondary copy only (descriptions, meta, roles) |
| `--accent` | `#8a5a2b` | prices, labels, dates, links, add-to-cart |
| `--rule` | `#e7dccb` | hairlines, card/input borders |
| `--tint` | `#f3ecdf` | badge / selected-option background |
| `--card` | `#fff` | card and input background |
| `--serif` | `'Songti SC','STSong','Noto Serif CJK SC',serif` | display headings |

Body text stays on the system sans stack. Serif is for display only:
brand name, hero headline, view headings （菜单/新闻/团队）, product-line
names, team member names, article titles, pickup number.

**Re-theming a future shop:** change the `:root` variables in
`render.ts` — every customer surface follows. Semantic red
(`#b3261e`, errors/sold-out/cancelled) and the over-photo hero whites
are deliberately not tokens.

## Component rules

- **Product-line head:** 2px ink rule above, serif line name,
  letter-spaced uppercase accent English label under it on Chinese
  pages (`.series-en`, added 2026-12-16; English pages already show
  the English name as the heading), soft description below.
- **Cards** (products, checkout, team, magic, article): white, 1px
  `--rule` border, 4px radius — editorial, not pill/rounded-app.
- **Badges / 置顶 pin:** `--tint` background, accent text, 2px radius.
- **Prices** accent bold. **Primary buttons** (checkout submit, order
  CTA, hero CTA) ink background, paper text, 4px radius.
  **Add-to-cart** accent background. Disabled buttons `#d8cbb4`.
- **Option pills** become 4px-radius chips; selected = accent border +
  tint background.
- **Nav:** current tab accent on the solid (paper) header; over the
  hero photo it stays white bold-underlined for contrast.
- **News list:** rule-separated items on paper (no cards), accent
  dates, soft summaries. Text-article page: serif title, accent date,
  ink body at 1.8 line-height — same reading treatment as the
  founding article page.
- **Desktop menu view:** product cards grid inside each line section
  (`.menu-grid` wrapper added 2026-12-16): 2 columns ≥720px, 3
  columns ≥1080px with the panel widened to 1020px (`.inner-wide`,
  menu view only). `/order` stays single-column at every width —
  ordering flow, not browsing. Mobile single column, no fixed widths
  (360px-safe, as before).

## Intentionally not restyled

- **Admin / manager / staff pages** (`ADMIN_CSS` in
  `adapters/web/admin-render.ts`): layout and colours untouched. They
  share `pageShell`, so the `:root` variables exist there but nothing
  references them. Login/join pages render through the same shell and
  pick up the paper background + ink text only.
- **Hero photo behaviour:** desktop landscape ≥900px / mobile
  portrait, copy bottom-left — unchanged.
- **Hero meta line** (address · hours · contact over the photo):
  colour and weight unchanged per the owner's 2026-12-03 decision not
  to make it white/bold. A test pins the exact rule.
- **HTML news articles** serve verbatim under the sandbox CSP; their
  own design (e.g. the deep-space 启遇星图 page) is theirs to keep.

## Guard test

`test/style.test.ts` asserts the tokens and serif stack ship in
`render.ts` and that the hero meta rule is byte-identical, so a
refactor can't silently drop the theme or the owner's decision.

## Live verification (2026-12-16)

Merged ff-only (ddd6a68) and pushed; Workers Builds deployed in ~1 min.
Live menu page carries the B tokens (--paper/--accent), .menu-grid
sections and .series-en labels; /order 200; news list unchanged.
Owner visual check on phone + desktop pending at time of writing.

## Home redesign + night theme (2026-12-16, later same day)

Owner-directed, superseding the hero notes above:

- **Homepage** is now an editorial page in the same B language: big
  serif headline (`brand.headline` / `brand.headline_en` settings,
  newline = line break, lines after the first accent; empty falls
  back to the tagline), meta line (address · hours · fulfilment
  note), pill order CTA, then the NEWS · 新闻 section (news list,
  two columns ≥720px, one column on phones). The 新闻 nav tab/view
  is removed; `?view=news` falls back to the homepage.
- **About Us** carries the old homepage intro on top: hero image as
  a plain banner (220px phones / 340px ≥900px, `object-fit:cover`,
  desktop landscape key still honoured), eyebrow, tagline, slogan,
  story, intro paragraphs and meta typeset on paper — no more
  white-over-photo copy, so the hero-meta pin is retired with it.
- **Night theme = direction A 深空启遇**, following the system
  (`@media (prefers-color-scheme: dark)`): token overrides
  (`--paper:#07151f --ink:#f3f5f8 --soft:#9aafc1 --accent:#f1d29c
  --rule:#29404e --tint:#0d2233 --card:#091c2b`), deep-space radial
  gradient, gold primary buttons, sky `#a6dcfb` news dates/labels,
  lighter semantic red. Applies to every customer surface including
  /order; admin untouched. Light mode is pixel-identical to before
  outside the home/about layout change.
