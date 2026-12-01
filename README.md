# DAC Shop — Design Proposal (Draft v0.3)

> An edge-first shop framework for solo shop owners — one person, one laptop, and one Cloudflare account is all it takes to run a shop.
>
> Reference implementation / first dogfood deployment: see `examples/dac/` (shop name, brand story, and menu are provided by that deployment's configuration; the core contains no identifying marks of any single shop).
>
> Status: design draft v0.3 · 2026-12-01 · no code written yet. v0.3 is the fix-up pass after the Claude review of 2026-11-30 (`dac-shop_design_review__v0.2.md`): all P0 items are addressed, most P1 items are addressed, and the review verdict — "v0.2 is not ready to build M1–M3; one document pass can freeze it" — has been acted on. Changes from v0.2 are listed at the end under "Changelog".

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
            │  Queues → AI Provider                            │
            ▼  (OpenAI-compatible endpoint, pluggable)         │
        ┌────────────┐                                         │
        │ DeepSeek / │──→ long answer written to D1            │
        │ GLM / Qwen │──→ user opens the link to read it       │
        └────────────┘                                         │
                                                               │
Local dev board (RK3588) ◄─── outbound-only polling /internal ─┘
  · Heavy tasks: image production / weekly-report builds / batch jobs (deferred in v1, see §9.3)
  · Development environment · (optional) in-store display
  ※ Not on any user-visible path
```

### 2.1 Three design axioms

1. **The callback is always online**: the edge Worker always returns a 200 — either a real reply or a graceful fallback. Users never see "this Official Account is temporarily unavailable". Exception: signature / decryption failures return 4xx (see §4.4); do not hide authentication failures behind a 200.
2. **Zero `access_token`**: every interaction uses the "passive reply + fetch link" pattern and never calls a WeChat API that requires an IP allowlist (Worker egress IPs cannot be allowlisted — this is a hard platform constraint, so the design routes around it instead of fighting it). The setup wizard therefore **no longer collects AppSecret** (see §4.4, §10.1).
3. **No critical path on the board**: if a local device goes down, features degrade (slower AI answers / delayed notifications); the service does not go down.

### 2.2 Brand and shop identity: all configuration, nothing hardcoded in the core

Rule: **the core code, the D1 schema, the route table, and the document text contain no shop name, address, brand symbol, or pricing unit of any single shop**. Those live in only three places, separated by layer:

| Layer | Where | Contents | Who changes it |
|---|---|---|---|
| Deployment layer (Worker env vars / Secrets) | `wrangler.toml` / Worker Secrets | Domain, Official Account AppID, EncodingAESKey, AI key, storage-backend choice | Written once by the setup wizard |
| Shop configuration (D1 `settings` table, editable in /admin) | `settings` table, key-value | Shop name, brand, theme, opening hours, fulfillment method, pricing unit, time zone, language | The owner, in /admin, without redeploying |
| Reference deployment (`examples/dac/`) | `examples/dac/brand.json`, `seed/menu.json` | All identifying marks of this one DAC shop: name, slogan, brand story, menu, posters | Only changes this example shop, never the framework |

Concrete fields (the `settings` table, see §6):

| Key | Core default (neutral, keyed by locale) | DAC reference deployment value (only in `examples/dac/`) |
|---|---|---|
| `brand.name` | Neutral name by language (Chinese "我的咖啡店" / English "My Coffee Shop") | 第一深情咖啡厅 |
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
| `shop.timezone` | `Asia/Shanghai` (configurable) | `Asia/Shanghai` |
| `shop.locale` | `zh-CN` (configurable) | `zh-CN` |
| `price.unit` | `CNY` | `CNY` (see §2.4) |
| `price.minor_unit` | `100` (1 yuan = 100 fen) | `100` |
| `fulfillment.modes` | Defined as data (see below) | `pickup` + `deliver_to_desk` |
| `limits.max_open_orders` | Set by the owner (e.g. 20) | Set by the owner |
| `limits.max_orders_per_min` | Set by the owner (e.g. 5) | Set by the owner |
| `ai.system_prompt` | Generic template with `{{brand_name}}` and `{{menu}}` placeholders | Same template, placeholders replaced with DAC values |

Additional rules:

- Welcome text, menu copy, long-answer placeholder copy, and the AI system prompt are all rendered from templates + placeholders. Hardcoding any shop's name or slogan in code is forbidden. The `settings` table is versioned (`settings.version`); templates, currency, time zone, and language are all configurable.
- Amounts are stored in D1 as integers (`total_amount`, `price_amount`); the unit is explained by `price.unit` / `price.minor_unit`: CNY is stored in fen. Display converts them in one place; the core never assumes "prices are always CNY fen".
- Fulfillment is not a hardcoded enum — it is **defined as data**: each mode is a record (id, display name, field list, required flags). For example, `deliver_to_desk` needs desk / room-number and pickup / delivery-time fields, while `pickup` needs none. Another shop may offer pickup only, or dine-in and delivery. Option models work the same way: options are product data (option groups, options, price deltas), not hardcoded temperature / sweetness / ice.
- Switching shops = switching one `settings` set + one seed menu + one domain. No code, table, or route changes. That is what "reuse" means for this framework.
- Leak prevention: CI adds a check that `core/` and `adapters/` contain no DAC strings (shop name, slogan, address, FlareDrive account and prefix, PR, etc.). Deployment-specific values stay in `examples/dac/` only. Add a second, non-café example so the framework does not drift into being "café-only".

### 2.3 Storage: a `StorageProvider` interface. R2 is the default; FlareDrive is DAC's adapter

```ts
// core/storage.ts — the framework only knows this interface, never a specific backend
// v0.3 fix: R2 bindings cannot create presigned URLs, so getUrl becomes a streaming read
interface StorageProvider {
  put(key: string, blob: Blob, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: ReadableStream; contentType: string; contentLength: number }>;
  delete(key: string): Promise<void>;
}
```

| Implementation | For whom | Configuration |
|---|---|---|
| `R2Storage` (default) | New shops, owners with no existing storage | Bind one R2 bucket to the Worker; no extra account needed; `/assets/*` proxies the stream, keys are content-hashed and immutable |
| `FlareDriveStorage` | The DAC reference deployment; owners who already run FlareDrive | `STORAGE_PROVIDER=flaredrive`, plus `FLAREDRIVE_BASE_URL`, `FLAREDRIVE_ACCOUNT`, `FLAREDRIVE_TOKEN` (a Worker Secret), `FLAREDRIVE_PREFIX`; images are read through server-side signing |

Key points for the FlareDrive adapter (designed against FlareDrive's existing behaviour, not a newly invented protocol):

- FlareDrive blocks anonymous writes and direct reads of private `/raw/` URLs. Images are read through HMAC-signed `/raw/` URLs with an expiry. Thumbnails use a **per-file** thumbToken (`f = exact key`); do not build product-image URLs from a rawToken that only contains a directory prefix. Never redirect with a long-lived or directory-level token.
- Upload paths are isolated per shop: DAC uses the existing dedicated account (whose scope is only the top-level `openclaw/` directory), with the suggested prefix `openclaw/dac-shop/products/`. Other shops that self-host their own FlareDrive should use their own account and prefix — do not share Chao's account. The write token is limited to that prefix.
- When a product image is replaced, the old link must stop working: FlareDrive's share-etag mechanism makes the old link return 404 after a file is replaced. The adapter follows that behaviour and does not add another cache layer on top; `/assets/*` Cache-Control must line up with the signed URL's expiry.
- Directory write permission is explicitly configured: an account needs write permission for that directory in FlareDrive before it can upload. If the backend returns 401, check the permission entry in D1 first; do not bypass it in the adapter.
- If FlareDrive is down, only images degrade: menu text, prices, and sold-out status all live in D1, so `/assets/*` failures show a placeholder image on the ordering page and ordering is unaffected. Never make image availability a precondition for placing an order.
- Upload validation: size and type allowlists; refuse SVG. Never log query strings. Accept only keys under the configured prefix.
- The setup wizard must ask about storage: R2 by default; if FlareDrive is chosen, the wizard only collects four items — base URL, account, token, and prefix — and the token goes into a Worker Secret, never into any document or seed data.

The image field in the `products` table is the storage-agnostic `image_key` (shared by R2 and FlareDrive, see §6).

### 2.4 Pricing unit: CNY by default; PR is not considered (decided 2026-12-01)

- Everything defaults to CNY: `price.unit = CNY`, `price.minor_unit = 100`, amounts stored in fen.
- PR (Paper Readings) is **not considered for now**: no PR pricing, no PR settlement, no PR-to-CNY conversion. The DAC menu's 9 drinks, originally labelled 13–18 PR, are **taken directly as CNY prices**: 13–18 yuan, i.e. `price_amount` of 1300–1800 fen.
- A future virtual currency is only an extension point: the pricing unit and PaymentProvider interface do not exclude a new unit, but token issuance, exchange, and settlement rules are not designed now. If that is ever built, do a legal review first (the ban on token vouchers replacing renminbi).
- The v0.2 statement "PR is DAC's internal settlement unit" is therefore void; `examples/dac/seed/menu.json` prices are CNY prices.

### 2.5 China reachability and ICP (decided 2026-12-01: ICP filing is currently not possible)

- **ICP filing is currently not possible**: L3 (WeChat Pay JSAPI / Alipay face-to-face / H5 payment) is marked "not designed", not "unlocks after certification" — H5 payment needs an ICP-registered domain, and JSAPI needs a certified entity plus a new account, with identity migration to be discussed separately.
- Whether the domain opens inside WeChat in China, and how slow the callback is, must be tested **before M1 in a one-day spike**: measure WeChat-callback latency to the Worker from China, link opening inside WeChat, and reachability of the chosen domain. If the spike fails, do not enter M1.
- The promise is narrowed (see §10.1): "30 minutes to a web ordering site, given a Cloudflare account and a domain". WeChat, AI, and images are optional later steps.

---

## 3. Module Layout

```
dac-shop/
  core/                        # Domain logic (pure TS, zero platform APIs, unit-testable)
    order/                     #   Order state machine: created → preparing → ready → completed / cancelled
    menu/                      #   Menu and sold-out status (option model as data)
    identity/                  #   Hybrid identity: anonymous (pickup number + lookup token) / token binding
    answers/                   #   Long-answer generation and delivery (Queue-driven, see §4.2)
    storage.ts                 #   StorageProvider interface (§2.3, streaming read)
    brand.ts                   #   Brand template rendering (§2.2, placeholder substitution)
  adapters/
    wechat-mp/                 # Official Account channel: signature verification, safe-mode encryption/decryption, passive replies
    web/                       # Ordering-site API (HTTP JSON, no 5-second limit)
  ai/
    provider.ts                # OpenAI-compatible endpoint interface (base_url + key configurable)
    text.ts / vision.ts        # Text / vision dual-model slots (v1 keeps text only; vision deferred, see §9.3)
  routes.ts                    # Route table (see §5)
  migrations/                  # Versioned D1 schema
  cli/                         # Setup wizard (package name, see §10.1)
  examples/dac/                # Reference deployment (dogfood is documentation)
    brand.json                 #   DAC's shop name / slogan / brand story / theme (belongs to this shop only)
    seed/menu.json             #   DAC's seed menu (CNY prices, see §2.4)
  examples/<second-shop>/      # A second, non-café example (new v0.3 requirement, prevents café-only drift)
  docs/
```

---

## 4. WeChat Official Account Channel (wechat-mp adapter)

### 4.1 Message pipeline

```
POST /wechat (XML, safe mode)
  0. Verify before writing: signature → decrypt → AppID suffix check → ToUserName check → timestamp freshness
     Only write to any table after all of these pass; failures return 4xx, never fall back to plaintext
  1. Verify msg_signature       sha1(sort(token, timestamp, nonce, Encrypt)), constant-time comparison
  2. AES-256-CBC decrypt        Use node:crypto (nodejs_compat, auto-padding off, validate padding yourself)
                                key = Base64Decode(EncodingAESKey + "="), IV = key[:16]
                                plaintext = random(16B) + len(4B, BE) + xml + appid (PKCS#7, 32-byte blocks)
                                WebCrypto only accepts 16-byte-block padding, so pad values 17–32 fail;
                                do not use WebCrypto; test all 32 pad lengths
  3. MsgId dedup                dedup_key NOT NULL (MsgId; for events use FromUserName + CreateTime + event + event key)
                                INSERT OR IGNORE → changes = 0 means a retry packet
  4. gh_id origin check         ToUserName must equal the configured original ID (prevents messages from other accounts being injected; trust still rests on the signature and AppID)
  5. Route:
     - Short commands (menu / about / help) → synchronous passive reply (<50 ms is the target; measure p95, including China-to-edge and D1 latency)
     - "Order / my orders" → no longer order in chat; send the order URL instead (see §4.3)
     - Free text (long answer) → write the dedup row + answers row + Queue task in one D1 batch
                        + immediately reply with a short placeholder and a fetch link
  6. Encrypt the reply: same construction, response is <Encrypt><MsgSignature><TimeStamp><Nonce>
     A retry does not simply return success: rebuild and re-encrypt the same reply from the stored dedup row
```

### 4.2 Long answers: "placeholder, then fetch" (rewritten in v0.3: Queues replace waitUntil)

- The passive reply arrives within 5 seconds: `"Looking it up for you ☕ Read the full answer here: https://<domain>/a/<id>"` (domain and copy are rendered from the brand configuration in §2.2).
- `ctx.waitUntil()` is **no longer the main path for long answers**: it is cancelled 30 seconds after the reply, so slow model calls leave answers stuck in `pending` forever, and the catch block may never run. The main path is **Cloudflare Queues**: the callback only writes the task and replies with the placeholder; the Queue consumer calls the AI provider within 15 minutes (60 s timeout, two retries with backoff, a dead-letter path, one fallback model) and writes the answer back to D1. Try inline for about 3 seconds first; if it finishes, reply with the text directly, otherwise fall back to the Queue.
- The `/a/:id` page has three states: generating (auto-refresh) / done (full text) / failed (retry button; retry is POST-only, failed-state-only, and capped per answer, or strangers can burn your AI key).
- WeChat retries the same message up to 3 times on timeout; MsgId dedup absorbs the retries so no duplicate tasks are created.
- A Cron sweep marks stale `pending` rows as `failed`; failed answers are visible on the /admin status page.

### 4.3 The end state for chat ordering (decided 2026-12-01)

- The on-board `server.js` chat ordering (`点单 <item> [x<qty>]`) is **not kept**: in the Official Account, ordering and order lookup become **sending the order URL directly**, and customers order and check status in the H5 site themselves.
- The M2 port therefore shrinks: port only signature verification, safe-mode encryption/decryption, dedup, and short answers. Ordering logic, order-text generation, and `orders.jsonl` read/write are **not ported**; the H5 ordering site is authoritative.
- The "today's orders" command no longer returns order contents directly; it goes through the §6 `staff_allowlist` + admin pages.

### 4.4 Known limits and verification checklist

- If WeChat's passive-reply policy changes (e.g. links are restricted), fall back to plain text + a guiding message.
- A personal subscription account has no customer-service messages, no template messages, and no web OAuth: a passive reply is one reply per message within 5 seconds, and there is no "proactively push within a 24-hour interaction window" channel. The cost of zero `access_token` is that nothing can be pushed later, and menu and welcome setup must work without APIs; the setup wizard no longer collects AppSecret (§12 updated accordingly).
- The long-answer token and the identity token are separate (two layers, never merged into one). An answer token is valid for 72 hours and can be opened repeatedly; it is not single-use. The `/a/:id` id itself is a 128-bit random value, stored hashed, with no second identifier.
- Checklist: verify the AppID suffix after decryption; reject stale timestamps; reject plaintext mode; never use the GET `signature` on a POST; compare signatures in constant time; return 4xx on authentication failure, and only use a 200 + fallback reply after authentication passes.

---

## 5. Ordering Site and Route Table

| Route | Method | What it does |
|---|---|---|
| `/wechat` | GET/POST | WeChat callback (verify / decrypt / dedup / route) |
| `/` | GET | Ordering homepage (menu, sold-out greying, brand theme — all rendered from the §2.2 configuration) |
| `/api/menu` | GET | Menu JSON |
| `/api/orders` | POST | Place an order (bound identity or anonymous; client-generated UUID for idempotency; server computes the price from D1 prices and rejects stale / sold-out carts) |
| `/o/:token` | GET | Look up an order by a 128-bit lookup token (see §6.1; the pickup number is display only, not a credential) |
| `/api/orders/:uuid` | GET | Owner / staff lookup by order UUID (requires an /admin session; not public) |
| `/b/:code` | GET | Binding exchange: show a confirmation page first; POST consumes the code → HttpOnly session → 302 to the history page |
| `/history` | GET | Order history (product names / status / time only, no sensitive fields) |
| `/a/:id` | GET | Long-answer page (three states; the id is a 128-bit random value) |
| `/admin/*` | * | Owner: menu CRUD, sold-out switches, order progression, daily-report settings, brand settings (§2.2), status page (§12.1) |
| `/assets/*` | GET | Product images: streamed proxy through StorageProvider (§2.3); the bucket is never exposed directly, no directory listing |
| `/internal/tasks/pending` | GET | Deferred in v1 (see §9.3); if kept, it needs claim leases, result submission, retries, and idempotency |

---

## 6. Data Model (D1 schema v1, rewritten in v0.3 per the review)

### 6.1 Lookup credential (P0-1 fix)

A pickup number is a per-day sequence and can be guessed as 1, 2, 3, so it is **no longer a lookup credential**. Order creation returns a 128-bit lookup token (shown to the ordering customer once), stored hashed; customers look up orders at `/o/<token>`, which returns only that order's items and status, and the token expires after a few days. The pickup number is display only, for the counter.

### 6.2 Order contract (P0-2, P0-3, P1-5 fixes)

```sql
CREATE TABLE settings (
  key TEXT PRIMARY KEY, value TEXT, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE wx_messages (
  msg_id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL UNIQUE,    -- MsgId; for events use FromUserName + CreateTime + event + event key
  openid_hash TEXT NOT NULL,         -- HMAC (key in a Worker Secret), not a plain hash
  msg_type TEXT, content TEXT,       -- original text, desensitized, purged on a schedule; never store bank cards / passwords / verification codes
  answer_id TEXT,
  reply_body TEXT,                   -- used to rebuild the same reply on retry
  received_at INTEGER NOT NULL, status TEXT NOT NULL
);
CREATE INDEX idx_wx_messages_received ON wx_messages(received_at);
CREATE TABLE answers (
  id TEXT PRIMARY KEY,               -- the 128-bit random value in /a/:id
  openid_hash TEXT NOT NULL,         -- HMAC
  question TEXT, body TEXT,          -- body is nullable: a pending row has no body
  token_hash TEXT NOT NULL UNIQUE,   -- store only the token hash, never the plaintext token
  status TEXT NOT NULL CHECK (status IN ('pending','ready','failed','expired')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,  -- created + 72 hours, checked on every read
  view_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_answers_expires ON answers(expires_at);
CREATE INDEX idx_answers_status_created ON answers(status, created_at);
CREATE TABLE orders (
  order_uuid TEXT PRIMARY KEY,       -- client-generated UUID, the idempotency key for placing an order
  request_hash TEXT NOT NULL,        -- same UUID with a different body returns 409
  pickup_no TEXT NOT NULL,           -- pickup number, per-day sequence
  order_date TEXT NOT NULL,          -- YYYY-MM-DD; pickup numbers are numbered per day (time zone: settings.shop.timezone)
  identity_id TEXT,                  -- identity id bound for history lookup; empty for anonymous orders (v0.3: orders link only by identity_id, no openid stored)
  source TEXT NOT NULL,              -- wechat_link / direct / share
  fulfillment_mode TEXT NOT NULL,    -- pickup / deliver_to_desk / dine_in (defined as data, see §2.2)
  customer_name TEXT,                -- collected only when fulfillment needs it (see §6.3)
  contact TEXT,                      -- collected only when fulfillment needs it; purged on delivery (see §6.3)
  requested_at INTEGER,              -- requested pickup / delivery time
  fulfillment_fields TEXT,           -- JSON: desk / room number and other per-mode fields
  currency_unit TEXT NOT NULL DEFAULT 'CNY',
  minor_unit INTEGER NOT NULL DEFAULT 100,
  total_amount INTEGER NOT NULL,     -- total computed server-side from D1 prices (fen); never trust a client-sent price
  pay_level INTEGER NOT NULL,        -- 1 pay in store / 2 payment code / 3 not designed
  pay_status TEXT NOT NULL CHECK (pay_status IN ('unpaid','claimed','confirmed','refunded')),
  order_status TEXT NOT NULL CHECK (order_status IN ('created','preparing','ready','completed','cancelled','delivered')),
  note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(order_date, pickup_no)
);
CREATE INDEX idx_orders_date_status ON orders(order_date, order_status, created_at);
CREATE INDEX idx_orders_identity_created ON orders(identity_id, created_at DESC);
CREATE TABLE order_counters (
  order_date TEXT PRIMARY KEY, last_no INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_uuid TEXT NOT NULL REFERENCES orders(order_uuid),
  line_no INTEGER NOT NULL,
  product_id TEXT NOT NULL REFERENCES products(product_id),
  name_snapshot TEXT NOT NULL,
  price_amount_snapshot INTEGER NOT NULL,
  options_snapshot TEXT NOT NULL DEFAULT '{}',  -- temperature / sweetness / ice / per-item note, including price deltas
  qty INTEGER NOT NULL CHECK (qty > 0),
  UNIQUE(order_uuid, line_no)
);
CREATE INDEX idx_order_items_product ON order_items(product_id);
CREATE TABLE order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_uuid TEXT NOT NULL REFERENCES orders(order_uuid),
  event TEXT NOT NULL,               -- created / preparing / ready / completed / cancelled / delivered / pay_confirmed
  actor TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE order_lookup_tokens (
  token_hash TEXT PRIMARY KEY,       -- hash of the 128-bit lookup token
  order_uuid TEXT NOT NULL REFERENCES orders(order_uuid),
  expires_at INTEGER NOT NULL
);
CREATE TABLE products (
  product_id TEXT PRIMARY KEY,
  name TEXT NOT NULL, price_amount INTEGER NOT NULL,
  category TEXT, series TEXT,        -- series order and category
  option_groups TEXT NOT NULL DEFAULT '[]',  -- option groups as JSON (defined as data, see §2.2)
  image_key TEXT,                    -- storage-agnostic key (R2 or FlareDrive, see §2.3)
  available INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_products_available ON products(available, category, sort_order);
CREATE TABLE identities (
  id TEXT PRIMARY KEY, openid_hash TEXT UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE bind_codes (
  code_hash TEXT PRIMARY KEY,        -- hash only
  identity_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_bind_codes_expires ON bind_codes(expires_at);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,               -- random session id, hash may be stored instead
  identity_id TEXT, role TEXT,       -- owner / staff / customer
  expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
CREATE TABLE staff_allowlist (
  openid_hash TEXT PRIMARY KEY,      -- HMAC
  role TEXT NOT NULL,                -- manager / staff
  added_at INTEGER NOT NULL
);
CREATE TABLE ai_tasks (
  task_id TEXT PRIMARY KEY, openid_hash TEXT NOT NULL, question TEXT NOT NULL,
  answer_id TEXT UNIQUE, status TEXT NOT NULL,  -- pending / processing / done / failed
  attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE INDEX idx_ai_tasks_status ON ai_tasks(status, created_at);
CREATE TABLE report_runs (
  shop_date TEXT PRIMARY KEY,        -- YYYY-MM-DD (shop time zone)
  status TEXT NOT NULL, sent_at INTEGER, payload TEXT
);
CREATE TABLE order_alert_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_uuid TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'wecom',
  status TEXT NOT NULL,              -- pending / sent / failed
  attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
```

- Pickup-number allocation: `order_counters` + `UNIQUE(order_date, pickup_no)`, completed in one `D1 batch()` transaction: increment the counter only if the UUID is absent, insert the order, insert items (`UNIQUE(order_uuid, line_no)`), then select the stored order back. The same UUID with a different body returns 409.
- All times are integer epochs; the TEXT time fields in `identities` and `bind_codes` are now integers.
- Order states are unified as `created → preparing → ready → completed / cancelled`, with `delivered` added for desk delivery. Who cancelled and when is recorded in `order_events`.
- Foreign keys, NOT NULL, defaults, enum CHECKs, and `qty > 0` are all declared. D1's free tier bills by rows read, so missing indexes burn quota; the indexes are listed above.

### 6.3 Fulfillment fields and retention (decided 2026-12-01)

- Desk delivery is an optional fulfillment interface, not the default: contact information is collected per order, keyed by order number, **and purged as soon as delivery completes**. Desk / room number and pickup / delivery time live in `fulfillment_fields` JSON.
- The minimum information an anonymous desk-delivery customer must provide (name / phone / desk only) and how long it is kept are set by the owner in the /admin fulfillment configuration; the default is to keep it only until delivery completes. The retention rule must be written into the privacy-notice template.
- Peak auto-limiting (decided 2026-12-01): the Worker limits intake automatically from `settings.limits` — when unfulfilled orders reach `limits.max_open_orders` or orders per minute reach `limits.max_orders_per_min`, ordering pauses with "we're busy right now, please try again later". The owner can switch it manually in /admin. Ordering also pauses outside opening hours or when the owner switches it off.

### 6.4 Binding and sessions (P1-4 fix)

- GET on `/b/:code` only shows a confirmation page; **POST consumes the code**: `UPDATE … WHERE used=0 AND expires_at>? RETURNING`, atomically. Link previews / crawlers cannot burn the code.
- Codes and sessions are stored hashed only; the `sessions` table has expiry and revocation; `Referrer-Policy: no-referrer`; a forwarded link does not bind someone else's browser to the sender's identity.
- OpenIDs are stored everywhere with a keyed HMAC, including `staff_allowlist`, `answers`, and `ai_tasks`. A plain hash, or "may be hashed", is not enough.

---

## 7. Identity (Hybrid Model)

```
Official Account long-answer / order link → /b/<code> (10 minutes, single-use, burns on use)
  → confirmation page, POST consumes it → exchange for an HttpOnly session cookie → bind an identity → /history is available
Direct visit / shared link → anonymous order → look up at /o/<token> (the pickup number is display only)
```

- **Threat model**: the history page contains only product names / status / time, so a leaked bind code has a 10-minute window and a leaked session only leaks orders — no payment or personal information can leak. The lookup token is 128-bit and expires after a few days, so it cannot be guessed.
- Returning customers get history; new customers face zero friction. The two paths do not interfere with each other.
- Anonymous-order abuse controls: a cap on open unpaid orders per device / identity, a cap on per-item quantity, owner confirmation for unusual orders, and a pause switch. If a CAPTCHA is ever used, test it from China first.

---

## 8. Payment Ladder (PaymentProvider interface reserved; implementations unlock level by level)

| Level | Form | Prerequisite | Status |
|---|---|---|---|
| L1 | Pay in store (order + pickup number, settle at the counter) | Business and food-operation permits, privacy notice ("zero compliance burden" is retracted, see below) | **First release** |
| L2 | Merchant collection code + owner confirmation (semi-automatic reconciliation) | Merchant collection code (not a personal static code) | Backup, enable on demand |
| L3 | WeChat Pay JSAPI / Alipay face-to-face payment | Certified entity + merchant account + ICP-registered domain | **Not designed** (ICP filing is currently not possible, see §2.5) |

- L1 is not "zero compliance burden": opening a shop still needs a business license, a food-operation permit, and a privacy notice. The framework only solves the software part.
- L2 is rewritten per the 2021 central-bank notice (银发〔2021〕259号): personal static codes must not be used for remote collection; use a merchant code for business. Owners confirm only from the collection record in the merchant app, **never from a screenshot**. Show the amount and pickup number; audit who confirmed; reconcile daily; define a refund flow; check posted codes for sticker swaps.
- The interface shape is in the schema (`orders.pay_level` / `pay_status` plus the Provider interface); only L1 is implemented. `pay_status` is unified as `unpaid / claimed / confirmed / refunded`.
- **The framework never touches funds**: the documentation states "use your own merchant credentials for payment".
- Stripe is the international line (requires an overseas entity); it is not on the domestic path, but the interface does not exclude it.

---

## 9. AI Empowerment

Provider interface: an OpenAI-compatible endpoint (`base_url` + `key` configurable), with separate text / vision model slots. Default is DeepSeek; GLM / Qwen / a self-hosted gateway can be swapped in. Text and vision model IDs, base URLs, and keys are **configured separately and smoke-tested separately**; DeepSeek has retired its experimental vision ID, so vision must use a current model and its output must be validated against a schema. The AI system prompt is rendered from the §2.2 brand template (`{{brand_name}}`, `{{menu}}`) and never hardcodes a shop name.

| Scenario | Trigger | Implementation |
|---|---|---|
| AI customer service (long answers) | Free text in the Official Account | Queue → Provider → D1 → /a/ page (see §4.2) |
| Menu-listing assistant | Photo upload in /admin | Vision model → product name / description / price suggestion → owner confirms → StorageProvider (§2.3) |
| Daily operations report | Daily CF Cron | Aggregate yesterday's sales in D1 → AI wording → push to the owner via a WeCom group webhook |
| Stock forecasting | Included in the daily report | SQL statistics of the last 7 days of same-category daily sales + AI interpretation (call it a "rough hint", not a forecast) |
| Multilingual menu | One click in /admin | Text model translates name / description (for international-student scenarios) |
| Regular-customer preferences | Accumulated order history | (Long-term) AI-generated pickup hints |

### 9.1 Failure and safety (P1-10 addressed)

- Daily report: every run is recorded in `report_runs` (keyed by shop date), so reruns do not double-send. Cron is UTC; convert by shop time zone. Checking HTTP status is not enough — check WeCom's `errcode`, retry on failure, truncate over-long messages, and show failures in /admin.
- Figures come from SQL; AI only adds commentary. If AI fails, send the figures alone. Define in advance which statuses count as sales.
- Cost and safety: per-sender and daily caps, input / output limits, and a kill switch. Label AI output under China's AI-labelling rules (in force since September 2025). Check registration duties and WeChat's automation rules. The model must never state a price or stock level without checking D1.
- Privacy: tell users their questions go to a third party; purge `wx_messages.content`, answers, and tasks on a schedule; specify exactly how desensitizing works.

### 9.2 New-order alerts (P0-8 addressed)

- Every new order writes an `order_alert_outbox` row, retried to the WeCom group. /admin refreshes every 5–10 seconds, with sound and unacknowledged-order highlighting. The customer's order page polls status. Ordering pauses outside opening hours or when the owner switches it off (see §6.3).

### 9.3 v1 deferrals (P1-11 addressed)

Not in v1: board polling of `ai_tasks` / `/internal` (long answers now use Queues, so the board task entry is removed), stock forecasting (the daily report keeps only the 7-day rough hint), multilingual menus, vision listing, fine-grained staff roles, and FlareDrive thumbnails. Deferred items do not enter v1 tables or routes; they are revisited in v2. If `/internal` is ever kept, it needs claim leases, result submission, retries, and idempotency, and exactly one authentication method — HMAC or a shared request header, not both.

---

## 10. Deployment and Operations

### 10.1 Onboarding (the make-or-break point for the framework)

```bash
npx @marktube/create-dac-shop
# Package-name note: `npx dac` on npm belongs to someone else (Dynamic Assets Compiler, 0.11.2),
# so use a scoped name to avoid the wizard fetching third-party code during setup; pin the version in the docs.
# Interactive wizard:
#  1. Cloudflare API Token (auto-creates D1 / R2 / Worker / binds the domain; docs list the exact token scopes)
#  2. Shop name / brand / domain / pricing unit / fulfillment method / time zone (written to settings, not into code; see §2.2)
#  3. Storage choice: direct R2 (default) or FlareDrive (base URL + account + token + prefix, see §2.3)
#  4. Official Account AppID / EncodingAESKey (AppSecret is no longer collected, see §2.1; or guidance to apply for one)
#  5. AI provider endpoint and key (text / vision as two separate fields)
#  → Output: the callback URL / Token / AESKey trio to paste into the Official Account backend (secrets are printed once)
#  → Generates secrets, runs migrations, deploys, and runs a smoke self-check
#  → Also ships resume / doctor / upgrade / backup / rollback commands
```

- Promise: **"30 minutes to a web ordering site, given a Cloudflare account and a domain"**. WeChat, AI, and images are optional later steps. Do not promise a stranger the full setup in 30 minutes.
- End state: the owner hands the documentation to any AI agent, and the agent runs the wizard for them — but **do not paste secrets into an AI agent**; the docs must say so explicitly.
- Documentation: screenshot-based Chinese docs, tested by two non-programmers.

### 10.2 Network scenarios (built into the documentation)

- Campus / corporate networks **block low inbound ports** (0–1024) → a direct 80/443 setup is naturally infeasible, so edge deployment is required — the framework is edge-first by default, so users never have to hit this pitfall.
- Home broadband with no public IP → same as above; the edge setup is naturally immune.
- DNS-polluted environments (polluted domains such as `vercel.app` unreachable) → the domain-selection step provides a reachability self-check script.

### 10.3 Local devices (optional)

- Role: development environment, heavy-task compute (image production / weekly-report builds), in-store display.
- Access: **outbound-only polling** of `/internal/*` (HMAC-signed), no inbound connections, no tunnel dependency; deferred in v1, see §9.3.
- Degradation when offline: edge features stay fully working; only heavy tasks are delayed.

---

## 11. Integration with an Existing Project: qidi-coffee-order (verified live; conclusions filled in)

> Verified: 2026-11-30 20:11, read-only browser inspection of `https://qidi-coffee-order.vercel.app/`. No order was placed, no login was attempted, and no form was submitted. No source repository was provided, so the conclusions below concern only the **deployed site as observed**, not its source code. If the source arrives, add one more line per the dimensions in §11.1.

### 11.1 What was actually found: what it is

- **A single page only**: `/` and `/index.html` are the same page, titled "启迪第一深情咖啡馆｜正式品牌官网" ("Qidi Deepest Affection Café | Official Brand Site"), calling itself "Official Site V4 Final". `/admin`, `/login`, `/menu`, `/order`, `/cart`, `/checkout`, `/orders`, `/api/orders`, `/robots.txt`, and `/sitemap.xml` all return Vercel 404 (`DEPLOYMENT_NOT_FOUND`) — not SPA fallback.
- **Static deployment**: a Vercel static single page. No framework, database, or API endpoint was identified; the menu and prices are data baked into the page, not returned by an API.
- **Menu (9 drinks, 4 series; originally labelled PR, now priced in CNY, see §2.4)**: Geisha Lab, 4 drinks (Light-Roast Geisha Sparkling Iced Americano ¥18, Medium-Roast Geisha Dirty ¥17, Geisha Village Latte ¥16, White-Flower Citrus Geisha Latte ¥18); Tea-Milk Coffee Series, 1 drink (Cha Yan Yue Se co-branded limited edition ¥16); Inspiration Collaboration Series, 2 drinks (Blue Bottle Inspiration Latte ¥18, % Collaboration Latte ¥18); Fruity Variable Series, 2 drinks (Orange-C Americano ¥13, Banana Latte ¥14). Each drink offers temperature, quantity 1–4 cups, sweetness, ice level, and a per-item note, with an "add to order" button.
- **Ordering (in-page form, no backend submission)**: name, contact (WeChat / phone, optional), fulfillment (pickup in store / delivery to desk), pickup / delivery time, desk / room number (for delivery), and a whole-order note. Buttons: submit order / generate order text / copy order text; the order text appears in an on-page box ("the order text will appear here") for the customer to send to staff. The browser tooling did not directly observe network requests or localStorage, so "no server-side submission" is an inference from the UI and the `/api/orders` 404, not a direct packet-capture conclusion.
- **Explicitly absent**: pickup number, order lookup by pickup number, order-status page, login, an /admin page, any payment method — in-page searches for "pickup number / payment / login / management" returned no matches. The footer has only a tagline, no contact information or external links.
- **Brand and location (belonging to this DAC shop, not to the framework)**: 启迪第一深情咖啡馆 (Qidi Deepest Affection Café), Qidi Technology Building, 16th floor, "a third space for researchers". Brand symbols are pineapple × kite (pineapple texture, kite outline, books / curves / nodes); slogans are "粗砺的甜，有牵引的探索。" ("Rough sweetness, guided exploration.") and "显著提神，P < 0.01" ("Noticeably refreshing, P < 0.01").

### 11.2 Coverage comparison (against the §5 route table and §6 schema)

| Framework module | qidi site as observed | Conclusion |
|---|---|---|
| Shop display (`/`, brand page) | Present, and the site's strongest part: brand story, posters, 4 series | Usable, see §11.3 |
| Menu (`/api/menu`, products table) | Present: 9 drinks + option model (temperature / sweetness / ice / quantity / note) | Usable, as seed data |
| Ordering (`/api/orders` POST) | In-page form + generate-order-text only, no server-side submission | Interaction usable, backend missing |
| Cart | Present, an in-page panel (empty state: "Your cart is still empty. Add a cup first.") | Usable, as a web-adapter reference |
| Pickup number / lookup (`/o/:token`) | Absent | Missing; supplied by the framework |
| Order management / /admin | Absent | Missing; supplied by the framework |
| Identity (anonymous + token binding) | Absent | Missing; supplied by the framework |
| Payments (L1–L3) | Absent; originally priced in PR, now CNY (§2.4) | Missing; L3 not designed |
| Official Account channel (/wechat) | Absent | Missing; supplied by the framework |
| AI (long answers / daily report / listing assistant) | Absent | Missing; supplied by the framework |

### 11.3 Verdict on the three routes

| Route | Verdict | Reason |
|---|---|---|
| Two-cloud patchwork (keep the site on Vercel as the ordering site; Worker only for the Official Account) | ❌ Rejected | The site has no backend state to sync; two clouds would only add two state sets and consistency alignment for zero benefit |
| OpenNext move (@opennextjs/cloudflare onto Workers) | ❌ Rejected | The live site is a static single page; no Next.js app was identified, so there is no Next.js code to move. An OpenNext adapter layer would be solving a problem that does not exist |
| Borrow and rewrite (take only the interaction design and domain model; rewrite the web adapter per this design) | ✅ Adopted | The site's core value is in its interaction design and brand content, not in its code assets |

**Integration steps (route three, five steps; the first three can be done before the source arrives):**

1. **Menu seed**: extract the 9 drinks + 4 series + option model (temperature / quantity 1–4 / sweetness / ice / per-item note) into `examples/dac/seed/menu.json`, priced in CNY (¥13–18, i.e. 1300–1800 fen, see §2.4). Do not hardcode PR into the core as the default unit.
2. **Brand content**: put the pineapple × kite brand story, the four poster texts, the slogans, and the address "Qidi Technology Building, 16th floor" into `examples/dac/brand.json`. They belong to this DAC shop only, not to the framework text or core code.
3. **Make fulfillment configurable**: extract pickup in store / delivery to desk (including desk / room number and pickup / delivery time fields) into the `fulfillment.modes` configuration (see §2.2); shops that offer pickup only never see those fields.
4. **Replace the submission path**: demote "generate order text / copy order text" to a fallback. The main path becomes POST `/api/orders` → return a pickup number and a lookup token → look the order up at `/o/<token>`. The cart panel and per-drink option UI can serve directly as the web adapter's reference implementation.
5. **When the source arrives, add one line**: repository URL, tech stack, license, and data-storage method. **License unknown**: the live site shows no license. Until the author's permission is obtained, do not fork its code — only borrow the interaction design and (with the author's consent) the menu data. If the author grants another license, follow that license. **Prerequisites for content import**: written permission for menu, copy, posters, and images; permission or renaming for third-party co-branded names (Cha Yan Yue Se, Blue Bottle, %); series and option schema, field validation, closed hours and sold-out behaviour, a redirect from the Vercel URL, a cutover date, and mobile-parity checks — all as M4 acceptance items. Steps 1–3 are blocked until permission is in place, including the menu data itself.

---

## 12. Security and Privacy

- **Secrets**: EncodingAESKey / AI key / FlareDrive token all go through Worker Secrets, never into code or the frontend. **AppSecret is no longer collected** (zero `access_token`, see §2.1).
- **Data minimization**: openids are stored HMAC-hashed only; the history page contains no PII; orders use the lookup token as the anonymous credential, and the pickup number is display only.
- **Origin checks**: gh_id comparison + double signature verification (GET `signature` / POST `msg_signature`) + AppID suffix check + timestamp freshness + constant-time comparison.
- **Dedup and rate limiting**: MsgId dedup + per-origin rate limiting (starting at 60 req/min/IP) + caps on open unpaid orders per device / identity + quantity caps + a pause switch.
- **/admin authentication**: a high-entropy owner passphrase generated by the setup wizard, exchanged for a revocable, expiring `HttpOnly; Secure; SameSite` session; CSRF checks, login rate limits, and a CLI reset. Staff join with a one-time staff code from a chat command. All /admin routes fail closed.
- **The opposite of fail-open**: any parse / decrypt failure returns 4xx; never fall back to plaintext handling.
- **Storage authorization**: the FlareDrive adapter only reads images through signed URLs and never exposes bucket / account permissions to the frontend; `/assets/*` does not do directory listings; uploads are validated for size and type, and SVG is refused.
- **Logs**: OpenIDs, tokens, and message text are desensitized before logging.

### 12.1 Observability (/admin status page)

One page shows: the last callback, the last alert, the last report, failed answers, and image-backend health. Failures must be visible, not only logged.

---

## 13. Roadmap (reordered in v0.3: build the in-store loop first, then switch the WeChat callback)

| Milestone | Contents | Acceptance criteria |
|---|---|---|
| M0 | China spike (one day): WeChat-callback latency to the Worker, link opening inside WeChat, reachability of the chosen domain | Report on file; do not enter M1 if it fails |
| M1 | Repo skeleton + D1 schema v1 + core (order state machine / menu / identity) + smoke fixtures (desensitized input / output) | Unit tests pass |
| M2 | Web site v1 (menu / order / lookup / history) + qidi menu seed and brand-content import (§11.3 steps 1–3, after permission) | Full flow on a phone |
| M3 | /admin v0 (menu CRUD / sold-out / order progression / brand settings) + authentication + new-order alerts + status page | Daily owner tasks without touching the database |
| M4 | wechat-mp adapter (verify / decrypt / dedup / short answers; ordering becomes sending the order URL, see §4.3), tested on a separate callback | Smoke comparison: old and new runs give the same output for the same input |
| M5 | Switch the callback URL to the Worker (with a written rollback plan) | Full ordering flow on a real phone |
| M6 | AI long answers (Queues + /a/ three states) | Real-phone Q&A |
| M7 | Daily operations report (Cron + WeCom group) | Automatic pushes for 3 consecutive days |
| M8 | Setup wizard + docs + examples/dac (including the StorageProvider choice, §2.3) + a second, non-café example | A stranger completes a web ordering site in 30 minutes with no help (see §10.1) |
| M9 | Open-source release (license / docs / version v0.1) + CONTRIBUTING / SECURITY / privacy-notice template / asset licenses | — |

---

## 14. Decision Records

### 14.1 Locked

| # | Decision | Basis |
|---|---|---|
| D1 | Long answers use link mode (placeholder-then-fetch), not customer-service messages | Zero `access_token` → zero IP-allowlist dependency → zero self-hosting friction |
| D2 | The board leaves the critical path | Removes the local single point of failure; the edge is always online |
| D3 | Hybrid identity: anonymous (pickup number + lookup token) + token binding (history) | Returning customers get history, new customers face zero friction; the leak-surface analysis passes |
| D4 | Payments start at L1, L2 as backup, L3 not designed | L1 still needs permits; L3 is currently impossible without ICP filing |
| D5 | WeChat safe mode (encrypted send/receive) | Officially recommended; verified live |
| D6 | History page data minimization | Privacy as architecture |
| D7 | Brand and shop identity fully configurable | Switching shops means switching configuration; the core contains no single shop's identity |
| D8 | Storage abstraction via StorageProvider, R2 by default, FlareDrive adapter for DAC | DAC already has FlareDrive; no second bucket, no duplicated images |
| D9 | qidi site integration follows the "borrow and rewrite" route | Verified as a static single page with no backend to move; value is in interaction and brand content |
| D10 | Pricing unit is CNY by default; PR is not considered (2026-12-01) | Decided by Chao; the DAC menu's 9 original PR figures are taken directly as CNY prices |
| D11 | Chat ordering becomes sending the order URL (2026-12-01) | Decided by Chao; the M2 port scope shrinks |
| D12 | Peak auto-limiting (2026-12-01) | Decided by Chao; `settings.limits` + an owner manual switch |
| D13 | Long answers use Queues, not waitUntil as the main path (review P0-5) | waitUntil is cancelled 30 seconds after the reply |
| D14 | /admin uses a high-entropy passphrase + session (review P0-7) | Token links leak through chat history |
| D15 | Setup package name is scoped (review P0-10) | `npx dac` is already taken |

### 14.2 Open

| # | Item | Candidates / leaning |
|---|---|---|
| Q1 | License | Apache-2.0 (decided — see §15; the LICENSE file already contains it) |
| Q2 | Repository name | dac-shop (created: https://github.com/marktube/dac-shop) |
| Q3 | /admin authentication | Decided: high-entropy passphrase + session (D14) |
| Q4 | Dedup storage | Decided: D1 |
| Q5 | AI provider configuration granularity | Decided: text / vision separated |
| Q6 | Ordering-site subdomain vs path | Decided: same-domain path (one domain, one set of cookies, per review P2-3) |
| Q7 | qidi site source and license | Source repository URL, tech stack, and license to be provided by the author; do not fork code before permission is obtained (see §11.3) |
| Q8 | Rate-limit thresholds | Default values for `limits.max_open_orders` / `limits.max_orders_per_min`, to be set from real peak measurements |
| Q9 | Minimum information for desk delivery | Name / phone / desk-only — three options, owner to decide (see §6.3) |

### 14.3 Risk Register

| Risk | Impact | Mitigation |
|---|---|---|
| WeChat passive-reply policy changes (link restrictions, etc.) | Placeholder-then-fetch path | Fall back to plain-text guidance; watch platform announcements |
| Campus-network egress IP drift | API allowlist失效 (if WeChat APIs are used) | Current design has zero dependency; if needed later, the board can act as an API proxy |
| Cloudflare free-tier limits | High-traffic shops exceed the quota | Scale check: 100k req/day far exceeds a café; paid tier is $5/month; missing D1 indexes burn row reads, see §6.2 |
| AI generation failure / timeout | Long-answer experience | Queues + retries + dead letter + /a/ page three states + retry button; the placeholder reply never blocks |
| DNS-polluted environments | Users / owners cannot reach the site | Domain self-check script in onboarding; avoid domains on pollution lists |
| FlareDrive unavailable | Product images invisible | Images degrade to placeholders; ordering is unaffected (see §2.3) |
| qidi site license unknown | Accidentally forking someone else's code | Borrow only interaction design until permission is obtained; do not fork code (see §11.3) |
| ICP filing not possible | L3 payments and some domain options are infeasible | L3 is marked "not designed"; run the M0 China spike first |

---

## 15. Relationship to the Current State

- The existing on-board `wxbot/server.js` (Node webhook) is the **porting source for M4 (scope reduced, see §4.3)**: safe-mode encryption/decryption and command routing have already been verified live (real-phone test passed 2026-11-30); ordering logic is not ported — the H5 ordering site is authoritative.
- Existing credentials (`~/.dsh/.credentials.yaml`) migrate to Worker Secrets after M5; AppSecret is no longer needed.
- The existing domain `wx.liuyc.dpdns.org` continues as the callback entry (the Worker route and tunnel hostname allocation are adjusted together in M5).
- The existing FlareDrive (`flaredrive.liuyc.uk`) is the **storage backend for the DAC reference deployment** (§2.3), not the framework's default backend; new shops use an R2 bucket binding by default.
- Repository: https://github.com/marktube/dac-shop (LICENSE is Apache-2.0; README.md is this English design; README_CN.md is the Chinese original).

---

## Changelog

- **v0.3 (2026-12-01)**: Fix-up pass after the Claude review. All P0 items addressed: ① order lookup changed to a 128-bit token (§6.1); ② order contract completed with fulfillment, option snapshots, and server-side pricing (§6.2); ③ pickup numbering via D1 batch + counter table + time zone + request-hash 409 (§6.2); ④ dedup changed to dedup_key + one batch writing dedup / answer / task + retry rebuilds the reply (§4.1); ⑤ long answers changed to Queues, with waitUntil only as a ~3 s inline attempt (§4.2); ⑥ answers table: body nullable, id is the 128-bit token, failed state added, retry POST-only and capped (§6.2); ⑦ /admin changed to a high-entropy passphrase + session + CSRF + rate limits + CLI reset (§12); ⑧ new-order alerts via outbox + /admin refresh (§9.2); ⑨ roadmap reordered to build the in-store loop first, then switch the WeChat callback, with an M0 China spike (§13); ⑩ setup package name scoped (§10.1). P1 items addressed: WebCrypto padding changed to node:crypto (§4.1); callback verification checklist (§4.4); AppSecret no longer collected (§2.1); binding session table and atomic consumption (§6.4); indexes and foreign keys / CHECKs (§6.2); anonymous abuse controls (§7); storage changed to streaming proxy (§2.3); L2 changed to a merchant collection code, L3 marked not designed (§8); AI / daily-report failure handling (§9.1); v1 deferral list (§9.3); configuration leak prevention and a second example (§2.2); qidi permission and acceptance items (§11.3); the 30-minute promise narrowed (§10.1). Chao's five answers addressed: PR not considered, everything in CNY, the 9 original PR figures taken directly as CNY prices (§2.4); ICP filing not possible (§2.5); peak auto-limiting (§6.3); desk delivery kept, contact purged on delivery (§6.3); chat ordering changed to sending the order URL (§4.3). Also: Q1–Q6 all closed (§14.2); license is Apache-2.0; repository name is dac-shop; the ordering site uses a same-domain path.
- **v0.2 (2026-11-30 evening)**: Brand and shop identity fully configurable; storage changed to the StorageProvider interface; qidi-coffee-order integration changed from "to be added" to a verified conclusion; D1 schema aligned with the same-day review draft; removed the incorrect iLink 24h-window sentence; /admin authentication returned to undecided; route table gained `/internal/tasks/pending`.
- **v0.1 (2026-11-30)**: First draft.

*This document evolved from the DAC project discussions, covering all design decisions from 2026-11-29 to 2026-12-01. For changes, append a Decision Record entry; do not rewrite history.*

---

## License

Apache-2.0.
