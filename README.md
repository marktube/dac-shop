# DAC Shop — Design Proposal (Draft v0.2)

> An edge-first shop framework for solo shop owners — one person, one laptop, and one Cloudflare account is all it takes to run a shop.
>
> Reference implementation / first dogfood deployment: see `examples/dac/` (shop name, brand story, and menu are provided by that deployment's configuration; the core contains no identifying marks of any single shop).
>
> Status: design draft v0.2 · 2026-11-30 · no code written yet. Changes from v0.1 are listed at the end under "Changelog".

---

## 1. Vision and Positioning

**Let someone who knows no backend set up their shop's "order-taking brain" on the global edge network with a single command.**

- **Open source, self-hosted**: one deployment per shop (bring your own Cloudflare account / domain / WeChat Official Account). The framework does not centrally host anything and never touches money flows.
- **Operable by one person**: AI covers customer service, menu listing, daily reports, and stock forecasting; the owner only has to "confirm" and "make coffee".
- **Edge-first**: everything users see runs on Cloudflare Workers, so the callback is always online.
- **Zero hardware dependency**: a shop can open with no server at all; local devices (a dev board / NAS) only handle development and heavy tasks.
- **Switching shops means switching configuration**: shop name, brand, menu, pricing unit, and pickup method are all configuration. No single shop is hardcoded into the core.

### 1.1 Non-goals (explicitly out of scope)

- No multi-tenant SaaS (one deployment = one shop; multiple shops = multiple deployments).
- No payment aggregation (the framework never touches funds; payments are completed under the owner's own merchant credentials).
- No page builder (one template + brand variables for theming).

---

## 2. Overall Architecture

```
                    ┌── WeChat user (Official Account chat) ──┐
                    │                                         │
WeChat server ─POST─→ ▼                                         │
        ┌───────────────────────────────────────┐             │
        │  Cloudflare Worker (edge, always on)  │             │
        │  /wechat  verify · decrypt · dedup · route │         │
        │  /a/:id   long-answer page (placeholder-then-fetch) │
        │  /b/:code binding exchange            │             │
        │  /       ordering site + API          │             │
        │  /admin   shop-owner management       │             │
        └───┬──────────────┬────────────────────┘             │
            ▼              ▼                                  │
        ┌────────┐   ┌──────────────────┐                     │
        │   D1   │   │ StorageProvider  │                     │
        │ orders │   │  Default: R2     │                     │
        │ menu / │   │  DAC: FlareDrive │                     │
        │ answers│   │  adapter (§2.3)  │                     │
        └────────┘   └──────────────────┘                     │
            │                                                  │
            │  ctx.waitUntil() → AI Provider                   │
            ▼  (OpenAI-compatible endpoint, pluggable)         │
        ┌────────────┐                                         │
        │ DeepSeek / │──→ long answer written to D1            │
        │ GLM / Qwen │──→ user opens the link to read it       │
        └────────────┘                                         │
                                                               │
Local dev board (RK3588) ◄─── outbound-only polling /internal ─┘
  · Heavy tasks: image production / weekly-report builds / batch jobs
  · Development environment · (optional) in-store display
  ※ Not on any user-visible path
```

### 2.1 Three design axioms

1. **The callback is always online**: the edge Worker always returns a 200 — either a real reply or a graceful fallback. Users never see "this Official Account is temporarily unavailable".
2. **Zero `access_token`**: every interaction uses the "passive reply + fetch link" pattern and never calls a WeChat API that requires an IP allowlist (Worker egress IPs cannot be allowlisted — this is a hard platform constraint, so the design routes around it instead of fighting it).
3. **No critical path on the board**: if a local device goes down, features degrade (slower AI answers / delayed notifications); the service does not go down.

### 2.2 Brand and shop identity: all configuration, nothing hardcoded in the core (new in v0.2)

v0.1 wrote the Deepest Affection Café (DAC) shop name, slogan, and brand story directly into the text and examples — the easiest place for a framework to get polluted. The v0.2 rule: **the core code, the D1 schema, the route table, and the document text contain no shop name, address, brand symbol, or pricing unit of any single shop**. Those live in only three places, separated by layer:

| Layer | Where | Contents | Who changes it |
|---|---|---|---|
| Deployment layer (Worker env vars / Secrets) | `wrangler.toml` / Worker Secrets | Domain, Official Account AppID, EncodingAESKey, AI key, storage-backend choice | Written once by the `dac init` wizard |
| Shop configuration (D1 `settings` table, editable in /admin) | `settings` table, key-value | Shop name, brand, theme, opening hours, fulfillment method, pricing unit | The owner, in /admin, without redeploying |
| Reference deployment (`examples/dac/`) | `examples/dac/brand.json`, `seed/menu.json` | All identifying marks of this one DAC shop: name, slogan, brand story, menu, posters | Only changes this example shop, never the framework |

Concrete fields (the `settings` table, see §6):

| Key | Core default (neutral) | DAC reference deployment value (only in `examples/dac/`) |
|---|---|---|
| `brand.name` | My Coffee Shop | 第一深情咖啡厅 |
| `brand.name_en` | My Coffee Shop | Deepest Affection Café |
| `brand.short_name` | — | DAC |
| `brand.slogan` | (empty) | 粗砺的甜，有牵引的探索。 ("Rough sweetness, guided exploration.") |
| `brand.story` | (empty) | Pineapple × kite: pineapple texture, kite outline, books / curves / nodes |
| `brand.tagline` | (empty) | 显著提神，P < 0.01 ("Noticeably refreshing, P < 0.01") |
| `brand.logo_key` | (empty) | Logo key in storage (see §2.3) |
| `brand.theme_primary` / `theme_accent` | Neutral palette | DAC palette |
| `shop.address` | (empty) | 启迪科技大厦 16 楼 (Qidi Technology Building, 16th floor) |
| `shop.pickup_note` | Pickup in store | Pickup in store / delivery to desk |
| `shop.opening_hours` | (empty) | Filled in by the owner in /admin |
| `shop.contact` | (empty) | Filled in by the owner in /admin |
| `price.unit` | `CNY` | `PR` (Paper Readings, DAC's internal settlement unit, see §11) |
| `price.minor_unit` | `100` (1 yuan = 100 fen) | `1` (PR has no sub-unit; integer pricing) |
| `fulfillment.modes` | `["pickup"]` | `["pickup", "deliver_to_desk"]` |
| `ai.system_prompt` | Generic template with `{{brand_name}}` and `{{menu}}` placeholders | Same template, placeholders replaced with DAC values |

Additional rules:

- Welcome text, menu copy, long-answer placeholder copy, and the AI system prompt are all rendered from templates + placeholders. Hardcoding any shop's name or slogan in code is forbidden.
- Amounts are stored in D1 as integers (`total_amount`, `price_amount`); the unit is explained by `price.unit` / `price.minor_unit`: CNY is stored in fen, PR in whole integers. Display converts them in one place; the core never assumes "prices are always CNY fen".
- Fulfillment is not hardcoded as "pickup in store / delivery to desk" — it is the `fulfillment.modes` configuration. Delivery to desk is DAC's scenario (desk / room-number fields); another shop may offer pickup only, or dine-in and delivery.
- Switching shops = switching one `settings` set + one seed menu + one domain. No code, table, or route changes. That is what "reuse" means for this framework.

### 2.3 Storage: a `StorageProvider` interface. R2 is the default; FlareDrive is DAC's adapter (rewritten in v0.2)

v0.1 said "product images live in R2". v0.2 changes this to a storage abstraction, because DAC already has a self-hosted storage service, FlareDrive (`flaredrive.liuyc.uk`, backed by Cloudflare R2), and product images should not be put in a second bucket and copied a second time.

```ts
// core/storage.ts — the framework only knows this interface, never a specific backend
interface StorageProvider {
  put(key: string, blob: Blob, contentType: string): Promise<void>;
  getUrl(key: string, expiresSeconds: number): Promise<string>; // returns a directly accessible URL (signed URL or redirect)
  delete(key: string): Promise<void>;
}
```

| Implementation | For whom | Configuration |
|---|---|---|
| `R2Storage` (default) | New shops, owners with no existing storage | Bind one R2 bucket to the Worker; no extra account needed |
| `FlareDriveStorage` | The DAC reference deployment; owners who already run FlareDrive | `STORAGE_PROVIDER=flaredrive`, plus `FLAREDRIVE_BASE_URL`, `FLAREDRIVE_ACCOUNT`, `FLAREDRIVE_TOKEN` (a Worker Secret), `FLAREDRIVE_PREFIX` |

Key points for the FlareDrive adapter (designed against FlareDrive's existing behaviour, not a newly invented protocol):

- FlareDrive blocks anonymous writes and direct reads of private `/raw/` URLs. Images are read through HMAC-signed `/raw/` URLs with an expiry. Thumbnails use a **per-file** thumbToken (`f = exact key`); do not build product-image URLs from a rawToken that only contains a directory prefix.
- Upload paths are isolated per shop: DAC uses the existing dedicated account `openclaw` (whose scope is only the top-level `openclaw/` directory), with the suggested prefix `openclaw/dac-shop/products/`. Other shops that self-host their own FlareDrive should use their own account and prefix — do not share Chao's account.
- When a product image is replaced, the old link must stop working: FlareDrive's share-etag mechanism makes the old link return 404 after a file is replaced. The adapter follows that behaviour and does not add another cache layer on top; `/assets/*` Cache-Control must line up with the signed URL's expiry.
- Directory write permission is explicitly configured: an account needs write permission for that directory in FlareDrive before it can upload. If the backend returns 401, check the permission entry in D1 first; do not bypass it in the adapter.
- If FlareDrive is down, only images degrade: menu text, prices, and sold-out status all live in D1, so `/assets/*` failures show a placeholder image on the ordering page and ordering is unaffected. Never make image availability a precondition for placing an order.
- `dac init` must ask about storage: R2 by default; if FlareDrive is chosen, the wizard only collects four items — base URL, account, token, and prefix — and the token goes into a Worker Secret, never into any document or seed data.

The image field in the `products` table is therefore renamed: `photo_key` (v0.1, implicitly R2) → `image_key` (v0.2, a storage-agnostic key shared by R2 and FlareDrive, see §6).

---

## 3. Module Layout

```
dac-shop/
  core/                        # Domain logic (pure TS, zero platform APIs, unit-testable)
    order/                     #   Order state machine: new → preparing → ready → done / cancelled
    menu/                      #   Menu and sold-out status
    identity/                  #   Hybrid identity: anonymous (pickup number) / token binding
    answers/                   #   Long-answer generation and delivery
    storage.ts                 #   StorageProvider interface (§2.3)
    brand.ts                   #   Brand template rendering (§2.2, placeholder substitution)
  adapters/
    wechat-mp/                 # Official Account channel: signature verification, safe-mode encryption/decryption, passive replies
    web/                       # Ordering-site API (HTTP JSON, no 5-second limit)
  ai/
    provider.ts                # OpenAI-compatible endpoint interface (base_url + key configurable)
    text.ts / vision.ts        # Text / vision dual-model slots
  routes.ts                    # Route table (see §5)
  migrations/                  # Versioned D1 schema
  cli/                         # `dac init` setup wizard
  examples/dac/                # Reference deployment (dogfood is documentation)
    brand.json                 #   DAC's shop name / slogan / brand story / theme (belongs to this shop only)
    seed/menu.json             #   DAC's seed menu (priced in PR, see §11)
  docs/
```

---

## 4. WeChat Official Account Channel (wechat-mp adapter)

### 4.1 Message pipeline

```
POST /wechat (XML, safe mode)
  1. Verify msg_signature       sha1(sort(token, timestamp, nonce, Encrypt))
  2. AES-256-CBC decrypt        key = Base64Decode(EncodingAESKey + "="), IV = key[:16]
                                plaintext = random(16B) + len(4B, BE) + xml + appid (PKCS#7, 32-byte blocks)
  3. MsgId dedup                INSERT OR IGNORE → changes = 0 means a retry packet; reply success directly
  4. gh_id origin check         ToUserName must equal the configured original ID (prevents messages from other accounts being injected)
  5. Route:
     - Short commands (menu / about / orders / cancel / help) → synchronous passive reply (<50 ms)
     - Free text (long answer) → register in the answers table + call AI via ctx.waitUntil()
                        + immediately reply with a short placeholder and a fetch link
  6. Encrypt the reply: same construction, response is <Encrypt><MsgSignature><TimeStamp><Nonce>
```

### 4.2 Long answers: "placeholder, then fetch"

- The passive reply arrives within 5 seconds: `"Looking it up for you ☕ Read the full answer here: https://<domain>/a/<id>"` (domain and copy are rendered from the brand configuration in §2.2).
- `ctx.waitUntil()` keeps running after the response is returned: it calls the AI provider and writes the answer to D1.
- The `/a/:id` page has three states: generating (auto-refresh) / done (full text) / failed (retry button).
- WeChat retries the same message up to 3 times on timeout; MsgId dedup absorbs the retries so no duplicate tasks are created.

### 4.3 Known limits (corrected in v0.2)

- If WeChat's passive-reply policy changes (e.g. links are restricted), fall back to plain text + a guiding message.
- A personal subscription account has no customer-service messages, no template messages, and no web OAuth: a passive reply is one reply per message within 5 seconds, and there is no "proactively push within a 24-hour interaction window" channel. The v0.1 §4.3 sentence claiming a "10-message window / 24h interaction window" as an iLink-channel property was wrong — that belongs to the personal-WeChat watcher / iLink context, not to Official Account callbacks — and is removed in this version.
- The long-answer token and the identity token are separate (two layers, never merged into one). An answer token is valid for 72 hours and can be opened repeatedly; it is not single-use.

---

## 5. Ordering Site and Route Table

| Route | Method | What it does |
|---|---|---|
| `/wechat` | GET/POST | WeChat callback (verify / decrypt / dedup / route) |
| `/` | GET | Ordering homepage (menu, sold-out greying, brand theme — all rendered from the §2.2 configuration) |
| `/api/menu` | GET | Menu JSON |
| `/api/orders` | POST | Place an order (bound identity or anonymous; client-generated UUID for idempotency) |
| `/api/orders/:id` | GET | Look up an order by pickup number (the only credential for anonymous orders) |
| `/b/:code` | GET | Binding exchange: one-time code → HttpOnly session → 302 to the history page |
| `/history` | GET | Order history (product names / status / time only, no sensitive fields) |
| `/a/:id` | GET | Long-answer page (three states) |
| `/admin/*` | * | Owner: menu CRUD, sold-out switches, order progression, daily-report settings, brand settings (§2.2) |
| `/assets/*` | GET | Product images: redirect / proxy through a signed StorageProvider URL (§2.3); the bucket is never exposed directly |
| `/internal/tasks/pending` | GET | Board polling: fetch pending `ai_tasks` (shared-secret request header; the secret lives in a Worker Secret) |

---

## 6. Data Model (D1 schema v1, aligned with the 2026-11-30 review draft, rewritten in v0.2)

v0.1's schema differed from the same-day review draft (`~/workspace/wx-oa-worker-d1-design-20261130.md`) in three places; this version aligns with that draft: the order primary key is not the pickup number, the dedup table is not a generic `dedup`, and the staff allowlist and AI task tables were missing.

```sql
CREATE TABLE settings (              -- Per-shop configuration (§2.2: brand / opening hours / theme / pricing unit / fulfillment)
  key TEXT PRIMARY KEY, value TEXT
);
CREATE TABLE wx_messages (           -- MsgId dedup: first insert wins
  msg_id TEXT PRIMARY KEY,
  openid TEXT NOT NULL,              -- may be stored hashed
  msg_type TEXT, content TEXT,       -- original text, desensitized; never store bank cards / passwords / verification codes
  answer_id TEXT,                    -- a repeated push returns the same answer
  received_at INTEGER, status TEXT   -- received / replied / task_created
);
CREATE TABLE answers (               -- Long-answer delivery (link mode B)
  id TEXT PRIMARY KEY,               -- the short code in /a/:id
  openid TEXT NOT NULL,
  question TEXT, body TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,   -- store only the token hash, never the plaintext token
  status TEXT,                       -- pending / ready / expired
  created_at INTEGER, expires_at INTEGER,  -- created + 72 hours
  view_count INTEGER DEFAULT 0      -- can be opened repeatedly
);
CREATE TABLE orders (
  order_uuid TEXT PRIMARY KEY,       -- client-generated UUID, the idempotency key for placing an order
  pickup_no TEXT NOT NULL,           -- pickup number, unique per day: UNIQUE(order_date, pickup_no)
  order_date TEXT NOT NULL,          -- YYYY-MM-DD; pickup numbers are numbered per day
  openid TEXT,                       -- present only for orders arriving via an Official Account link; empty for direct visits (anonymous)
  identity_token_hash TEXT,          -- hash of the token bound for history lookup; empty for anonymous orders
  source TEXT,                       -- wechat_link / direct / share
  total_amount INTEGER NOT NULL,     -- total (integer smallest unit; the unit is settings.price.unit, see §2.2)
  pay_level INTEGER NOT NULL,        -- 1 pay in store / 2 payment code / 3 online payment after certification
  pay_status TEXT,                   -- unpaid / paid / confirmed
  order_status TEXT NOT NULL,        -- created → preparing → ready → picked_up / cancelled
  note TEXT, created_at INTEGER, updated_at INTEGER
);
-- The atomicity mechanism for pickup-number sequencing (counter row + unique-constraint conflict retry)
-- is to be confirmed at implementation time; this draft does not fix implementation details.
CREATE TABLE order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_uuid TEXT NOT NULL,          -- FK → orders.order_uuid
  product_id TEXT NOT NULL,          -- FK → products.product_id
  name_snapshot TEXT NOT NULL,       -- product name at order time (renames / repricing do not affect past orders)
  price_amount_snapshot INTEGER NOT NULL,
  qty INTEGER NOT NULL
);
CREATE TABLE products (              -- Menu (D1 stores the menu; StorageProvider stores product images)
  product_id TEXT PRIMARY KEY,
  name TEXT NOT NULL, price_amount INTEGER NOT NULL,
  category TEXT, image_key TEXT,     -- storage-agnostic key (R2 or FlareDrive, see §2.3)
  available INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, updated_at INTEGER
);
CREATE TABLE identities (
  id TEXT PRIMARY KEY, openid_hash TEXT UNIQUE, created_at TEXT
);
CREATE TABLE bind_codes (
  code TEXT PRIMARY KEY, identity_id TEXT,
  expires_at TEXT, used INTEGER DEFAULT 0   -- 10 minutes, single-use, burns on use
);
CREATE TABLE staff_allowlist (       -- Staff authorization: "today's orders" and the admin pages check this table first
  openid TEXT PRIMARY KEY, role TEXT,  -- manager / staff
  added_at INTEGER
);
CREATE TABLE ai_tasks (              -- Long-answer task queue (the interface for outbound-only board polling)
  task_id TEXT PRIMARY KEY, openid TEXT NOT NULL, question TEXT NOT NULL,
  answer_id TEXT, status TEXT,       -- pending / processing / done / failed
  created_at INTEGER, finished_at INTEGER
);
```

- Store only hashed openids; bind codes and sessions contain no reversible identity information; the history page contains no PII.
- When creating the D1 database, set the **location hint: APAC** (otherwise the primary may land in North America, adding ~200 ms of user-perceived latency).
- Amounts are stored as **integer smallest units**, with the unit explained by `settings.price.unit` (see §2.2), avoiding floating point.
- v0.1's `orders.id = pickup number (e.g. mx2v5vko)` is retired: `Date.now().toString(36)` collides when two orders land in the same millisecond, and a pickup number is a business identifier that should not be a primary key. In this version the primary key is a client UUID and the pickup number is a per-day sequence number.

---

## 7. Identity (Hybrid Model)

```
Official Account long-answer / order link → /b/<code> (10 minutes, single-use, burns on use)
  → exchange for an HttpOnly session cookie → bind an identity → /history is available
Direct visit / shared link → anonymous order → look up by pickup number only
```

- **Threat model**: the history page contains only product names / status / time, so a leaked bind code has a 10-minute window and a leaked session only leaks orders — no payment or personal information can leak.
- Returning customers get history; new customers face zero friction. The two paths do not interfere with each other.

---

## 8. Payment Ladder (PaymentProvider interface reserved; implementations unlock level by level)

| Level | Form | Prerequisite | Status |
|---|---|---|---|
| L1 | Pay in store (order + pickup number, settle at the counter) | None | **First release** |
| L2 | Payment code + owner confirmation (semi-automatic reconciliation) | Personal payment code | Backup, enable on demand |
| L3 | WeChat Pay JSAPI / Alipay face-to-face payment | Certified entity + merchant account | Unlocks after certification |

- The interface shape is in the schema (`orders.pay_level` / `pay_status` plus the Provider interface); only L1 is implemented.
- **The framework never touches funds**: the documentation states "use your own merchant credentials for payment".
- Stripe is the international line (requires an overseas entity); it is not on the domestic path, but the interface does not exclude it.

---

## 9. AI Empowerment

Provider interface: an OpenAI-compatible endpoint (`base_url` + `key` configurable), with separate text / vision model slots. Default is DeepSeek; GLM / Qwen / a self-hosted gateway can be swapped in. The AI system prompt is rendered from the §2.2 brand template (`{{brand_name}}`, `{{menu}}`) and never hardcodes a shop name.

| Scenario | Trigger | Implementation |
|---|---|---|
| AI customer service (long answers) | Free text in the Official Account | waitUntil → Provider → D1 → /a/ page |
| Menu-listing assistant | Photo upload in /admin | Vision model → product name / description / price suggestion → owner confirms → StorageProvider (§2.3) |
| Daily operations report | Daily CF Cron | Aggregate yesterday's sales in D1 → AI wording → push to the owner via a WeCom group webhook |
| Stock forecasting | Included in the daily report | SQL statistics of the last 7 days of same-category daily sales + AI interpretation |
| Multilingual menu | One click in /admin | Text model translates name / description (for international-student scenarios) |
| Regular-customer preferences | Accumulated order history | (Long-term) AI-generated pickup hints |

Cost scale: a single DeepSeek text call costs < ¥0.01; a café sees < 100 queries a day, so the monthly cost is negligible.

---

## 10. Deployment and Operations

### 10.1 Onboarding (the make-or-break point for the framework)

```bash
npx dac init
# Interactive wizard:
#  1. Cloudflare API Token (auto-creates D1 / R2 / Worker / binds the domain)
#  2. Shop name / brand / domain / pricing unit / fulfillment method (written to settings, not into code; see §2.2)
#  3. Storage choice: direct R2 (default) or FlareDrive (base URL + account + token + prefix, see §2.3)
#  4. Official Account AppID / Secret / EncodingAESKey (or guidance to apply for one)
#  5. AI provider endpoint and key (text / vision as two separate fields)
#  → Output: the callback URL / Token / AESKey trio to paste into the Official Account backend
#  → Generates secrets, runs migrations, deploys, and runs a smoke self-check
```

End state: the owner hands the documentation to any AI agent, and the agent runs `dac init` for them — that itself is a selling point of the framework.

### 10.2 Network scenarios (built into the documentation)

- Campus / corporate networks **block low inbound ports** (0–1024) → a direct 80/443 setup is naturally infeasible, so edge deployment is required — the framework is edge-first by default, so users never have to hit this pitfall.
- Home broadband with no public IP → same as above; the edge setup is naturally immune.
- DNS-polluted environments (polluted domains such as `vercel.app` unreachable) → the domain-selection step provides a reachability self-check script.

### 10.3 Local devices (optional)

- Role: development environment, heavy-task compute (image production / weekly-report builds), in-store display.
- Access: **outbound-only polling** of `/internal/*` (HMAC-signed), no inbound connections, no tunnel dependency.
- Degradation when offline: edge features stay fully working; only heavy tasks are delayed.

---

## 11. Integration with an Existing Project: qidi-coffee-order (verified live; conclusions filled in, no longer "to be added")

> Verified: 2026-11-30 20:11, read-only browser inspection of `https://qidi-coffee-order.vercel.app/`. No order was placed, no login was attempted, and no form was submitted. No source repository was provided, so the conclusions below concern only the **deployed site as observed**, not its source code. If the source arrives, add one more line per the dimensions in §11.1.

### 11.1 What was actually found: what it is

- **A single page only**: `/` and `/index.html` are the same page, titled "启迪第一深情咖啡馆｜正式品牌官网" ("Qidi Deepest Affection Café | Official Brand Site"), calling itself "Official Site V4 Final". `/admin`, `/login`, `/menu`, `/order`, `/cart`, `/checkout`, `/orders`, `/api/orders`, `/robots.txt`, and `/sitemap.xml` all return Vercel 404 (`DEPLOYMENT_NOT_FOUND`) — not SPA fallback.
- **Static deployment**: a Vercel static single page. No framework, database, or API endpoint was identified; the menu and prices are data baked into the page, not returned by an API.
- **Menu (9 drinks, 4 series, priced in PR, not CNY)**: Geisha Lab, 4 drinks (Light-Roast Geisha Sparkling Iced Americano 18 PR, Medium-Roast Geisha Dirty 17 PR, Geisha Village Latte 16 PR, White-Flower Citrus Geisha Latte 18 PR); Tea-Milk Coffee Series, 1 drink (Cha Yan Yue Se co-branded limited edition 16 PR); Inspiration Collaboration Series, 2 drinks (Blue Bottle Inspiration Latte 18 PR, % Collaboration Latte 18 PR); Fruity Variable Series, 2 drinks (Orange-C Americano 13 PR, Banana Latte 14 PR). Each drink offers temperature, quantity 1–4 cups, sweetness, ice level, and a per-item note, with an "add to order" button.
- **Ordering (in-page form, no backend submission)**: name, contact (WeChat / phone, optional), fulfillment (pickup in store / delivery to desk), pickup / delivery time, desk / room number (for delivery), and a whole-order note. Buttons: submit order / generate order text / copy order text; the order text appears in an on-page box ("the order text will appear here") for the customer to send to staff. The browser tooling did not directly observe network requests or localStorage, so "no server-side submission" is an inference from the UI and the `/api/orders` 404, not a direct packet-capture conclusion.
- **Explicitly absent**: pickup number, order lookup by pickup number, order-status page, login, an /admin page, any payment method, and any CNY price — in-page searches for "pickup number / payment / login / management" returned no matches. The footer has only a tagline, no contact information or external links.
- **Brand and location (belonging to this DAC shop, not to the framework)**: 启迪第一深情咖啡馆 (Qidi Deepest Affection Café), Qidi Technology Building, 16th floor, "a third space for researchers". Brand symbols are pineapple × kite (pineapple texture, kite outline, books / curves / nodes); slogans are "粗砺的甜，有牵引的探索。" ("Rough sweetness, guided exploration.") and "显著提神，P < 0.01" ("Noticeably refreshing, P < 0.01"); the settlement unit PR is the mental-energy unit of reading one paper.

### 11.2 Coverage comparison (against the §5 route table and §6 schema)

| Framework module | qidi site as observed | Conclusion |
|---|---|---|
| Shop display (`/`, brand page) | Present, and the site's strongest part: brand story, posters, 4 series | Usable, see §11.3 |
| Menu (`/api/menu`, products table) | Present: 9 drinks + option model (temperature / sweetness / ice / quantity / note) | Usable, as seed data |
| Ordering (`/api/orders` POST) | In-page form + generate-order-text only, no server-side submission | Interaction usable, backend missing |
| Cart | Present, an in-page panel (empty state: "Your cart is still empty. Add a cup first.") | Usable, as a web-adapter reference |
| Pickup number / lookup (`/api/orders/:id`) | Absent | Missing; supplied by the framework |
| Order management / /admin | Absent | Missing; supplied by the framework |
| Identity (anonymous + token binding) | Absent | Missing; supplied by the framework |
| Payments (L1–L3) | Absent; prices are in PR, not CNY | Missing; PR pricing is carried by `price.unit` in §2.2 |
| Official Account channel (/wechat) | Absent | Missing; supplied by the framework |
| AI (long answers / daily report / listing assistant) | Absent | Missing; supplied by the framework |

### 11.3 Verdict on the three routes (the v0.1 preset routes are now decided, no longer open options)

| Route | Verdict | Reason |
|---|---|---|
| Two-cloud patchwork (keep the site on Vercel as the ordering site; Worker only for the Official Account) | ❌ Rejected | The site has no backend state to sync; two clouds would only add two state sets and consistency alignment for zero benefit |
| OpenNext move (@opennextjs/cloudflare onto Workers) | ❌ Rejected | The live site is a static single page; no Next.js app was identified, so there is no Next.js code to move. An OpenNext adapter layer would be solving a problem that does not exist |
| Borrow and rewrite (take only the interaction design and domain model; rewrite the web adapter per this design) | ✅ Adopted | The site's core value is in its interaction design and brand content, not in its code assets |

**Integration steps (route three, five steps; the first three can be done before the source arrives):**

1. **Menu seed**: extract the 9 drinks + 4 series + option model (temperature / quantity 1–4 / sweetness / ice / per-item note) into `examples/dac/seed/menu.json`, priced as PR integers (`price.unit=PR`, `price.minor_unit=1`, see §2.2). Do not hardcode PR into the core as the default unit.
2. **Brand content**: put the pineapple × kite brand story, the four poster texts, the slogans, and the address "Qidi Technology Building, 16th floor" into `examples/dac/brand.json`. They belong to this DAC shop only, not to the framework text or core code.
3. **Make fulfillment configurable**: extract pickup in store / delivery to desk (including desk / room number and pickup / delivery time fields) into the `fulfillment.modes` configuration (see §2.2); shops that offer pickup only never see those fields.
4. **Replace the submission path**: demote "generate order text / copy order text" to a fallback. The main path becomes POST `/api/orders` → return a pickup number → look the order up by pickup number. The cart panel and per-drink option UI can serve directly as the web adapter's reference implementation.
5. **When the source arrives, add one line**: repository URL, tech stack, license, and data-storage method. **License unknown**: the live site shows no license. Until the author's permission is obtained, do not fork its code — only borrow the interaction design and (with the author's consent) the menu data. If the author grants another license, follow that license.

---

## 12. Security and Privacy

- **Secrets**: AppSecret / EncodingAESKey / AI key / FlareDrive token all go through Worker Secrets, never into code or the frontend.
- **Data minimization**: openids are stored hashed; the history page contains no PII; orders use the pickup number as the anonymous credential.
- **Origin checks**: gh_id comparison + double signature verification (GET `signature` / POST `msg_signature`).
- **Dedup and rate limiting**: MsgId dedup + per-origin rate limiting (starting at 60 req/min/IP).
- **/admin authentication**: undecided (see §14.2 Q3 — the single open item in the 2026-11-30 review draft is "owner token link vs fixed password"; this draft does not pre-decide it).
- **The opposite of fail-open**: any parse / decrypt failure returns 4xx; never fall back to plaintext handling.
- **Storage authorization**: the FlareDrive adapter only reads images through signed URLs and never exposes bucket / account permissions to the frontend; `/assets/*` does not do directory listings.

---

## 13. Roadmap

| Milestone | Contents | Acceptance criteria |
|---|---|---|
| M1 | Repo skeleton + D1 schema v1 + core (order state machine / menu / identity) | Unit tests pass |
| M2 | wechat-mp adapter port (behaviour 1:1 with the existing server.js) | Smoke comparison: old and new runs give the same output for the same input |
| M3 | Switch the callback URL to the Worker | Full ordering flow on a real phone |
| M4 | Web site v1 (menu / order / lookup / history) + qidi menu seed and brand-content import (§11.3 steps 1–3) | Full flow on a phone |
| M5 | /admin v0 (menu CRUD / sold-out / order progression / brand settings) | Daily owner tasks without touching the database |
| M6 | AI long answers (waitUntil + /a/ three states) | Real-phone Q&A |
| M7 | Daily operations report (Cron + WeCom group) | Automatic pushes for 3 consecutive days |
| M8 | `dac init` wizard + docs + examples/dac (including the StorageProvider choice, §2.3) | A stranger completes deployment in 30 minutes with no help |
| M9 | Open-source release (license / docs / version v0.1) | — |

---

## 14. Decision Records

### 14.1 Locked

| # | Decision | Basis |
|---|---|---|
| D1 | Long answers use link mode (placeholder-then-fetch), not customer-service messages | Zero `access_token` → zero IP-allowlist dependency → zero self-hosting friction |
| D2 | The board leaves the critical path | Removes the local single point of failure; the edge is always online |
| D3 | Hybrid identity: anonymous (pickup number) + token binding (history) | Returning customers get history, new customers face zero friction; the leak-surface analysis passes |
| D4 | Payments start at L1, L2 as backup, L3 after certification | Zero compliance burden to start, smooth path forward |
| D5 | WeChat safe mode (encrypted send/receive) | Officially recommended; verified live |
| D6 | History page data minimization | Privacy as architecture |
| D7 | Brand and shop identity fully configurable (v0.2) | Switching shops means switching configuration; the core contains no single shop's identity |
| D8 | Storage abstraction via StorageProvider, R2 by default, FlareDrive adapter for DAC (v0.2) | DAC already has FlareDrive; no second bucket, no duplicated images |
| D9 | qidi site integration follows the "borrow and rewrite" route (v0.2) | Verified as a static single page with no backend to move; value is in interaction and brand content |

### 14.2 Open

| # | Item | Candidates / leaning |
|---|---|---|
| Q1 | License | Apache-2.0 (preferred) / MIT |
| Q2 | Repository name | Neutral name (for all shop owners) vs dac-shop |
| Q3 | /admin authentication | Owner token link (preferred in the review draft) vs fixed password; the single open item in the 2026-11-30 review draft, awaiting Chao's decision |
| Q4 | Dedup storage | D1 (preferred — all state in one place) vs KV |
| Q5 | AI provider configuration granularity | Text / vision separated (preferred) |
| Q6 | Ordering-site subdomain vs path | Subdomain (preferred, wildcard SSL covers it) vs same-domain path |
| Q7 | qidi site source and license | Source repository URL, tech stack, and license to be provided by the author; do not fork code before permission is obtained (see §11.3) |

### 14.3 Risk Register

| Risk | Impact | Mitigation |
|---|---|---|
| WeChat passive-reply policy changes (link restrictions, etc.) | Placeholder-then-fetch path | Fall back to plain-text guidance; watch platform announcements |
| Campus-network egress IP drift | API allowlist失效 (if WeChat APIs are used) | Current design has zero dependency; if needed later, the board can act as an API proxy |
| Cloudflare free-tier limits | High-traffic shops exceed the quota | Scale check: 100k req/day far exceeds a café; paid tier is $5/month |
| AI generation failure / timeout | Long-answer experience | /a/ page three states + retry button; the placeholder reply never blocks |
| DNS-polluted environments | Users / owners cannot reach the site | Domain self-check script in onboarding; avoid domains on pollution lists |
| FlareDrive unavailable | Product images invisible | Images degrade to placeholders; ordering is unaffected (see §2.3) |
| qidi site license unknown | Accidentally forking someone else's code | Borrow only interaction design until permission is obtained; do not fork code (see §11.3) |

---

## 15. Relationship to the Current State

- The existing on-board `wxbot/server.js` (Node webhook) is the **porting source for M2**: safe-mode encryption/decryption, command routing, and ordering logic have already been verified live (real-phone test passed 2026-11-30); the port keeps behaviour 1:1, with the smoke comparison as acceptance.
- Existing credentials (`~/.dsh/.credentials.yaml`) migrate to Worker Secrets after M3.
- The existing domain `wx.liuyc.dpdns.org` continues as the callback entry (the Worker route and tunnel hostname allocation are adjusted together in M3).
- The existing FlareDrive (`flaredrive.liuyc.uk`) is the **storage backend for the DAC reference deployment** (§2.3), not the framework's default backend; new shops use an R2 bucket binding by default.

---

## Changelog

- **v0.2 (2026-11-30 evening)**: ① Brand and shop identity fully configurable (§2.2 added): shop name, slogan, brand story, address, pricing unit, and fulfillment method moved to the `settings` table + `examples/dac/brand.json`; the core no longer hardcodes DAC. ② Storage changed to the StorageProvider interface (§2.3 rewritten): R2 by default, DAC uses the existing FlareDrive adapter, including signed URLs, thumbTokens, permissions, and degradation rules. ③ qidi-coffee-order integration changed from "to be added" to a verified conclusion (§11 fully rewritten): a static single page with no backend; the verdict is the borrow-and-rewrite route, with menu and brand content extracted into DAC seed data. ④ D1 schema aligned with the same-day review draft (§6 rewritten): order primary key changed to a client UUID + per-day pickup number, dedup table changed to `wx_messages`, `staff_allowlist` and `ai_tasks` added, image field changed to the storage-agnostic `image_key`. ⑤ Removed the incorrect iLink 24h-window sentence from v0.1 §4.3. ⑥ /admin authentication returned to undecided (§12, §14.2 Q3), consistent with the review draft. ⑦ Route table gained `/internal/tasks/pending`; roadmap M4/M8 gained the qidi import and storage choice.
- **v0.1 (2026-11-30)**: First draft.

*This document evolved from the DAC project discussions, covering all design decisions from 2026-11-29 to 2026-11-30. For changes, append a Decision Record entry; do not rewrite history.*

---

## License

Apache-2.0 (preferred — see §14.2 Q1; to be confirmed when the repository is published).
