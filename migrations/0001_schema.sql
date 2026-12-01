-- D1 schema v1 — DESIGN.md §6.2, copied verbatim (statements only; this
-- header comment is the only addition). Applied with
-- `wrangler d1 migrations apply dac-shop` (M1/M8) or, for a local check,
-- `sqlite3 :memory: < migrations/0001_schema.sql`.
-- Times are integer epoch everywhere. Amounts are integers in the minor
-- unit named by settings price.unit / price.minor_unit (CNY/fen by default).

CREATE TABLE settings (
  key TEXT PRIMARY KEY, value TEXT, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE wx_messages (
  msg_id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL UNIQUE,    -- MsgId；事件消息用 FromUserName + CreateTime + 事件 + 事件 key
  openid_hash TEXT NOT NULL,         -- HMAC（密钥放 Worker Secret），不是裸哈希
  msg_type TEXT, content TEXT,       -- 原文脱敏后存，定期清理；不存银行卡/密码/验证码类内容
  answer_id TEXT,
  reply_body TEXT,                   -- 重试时重建同一份回复用
  received_at INTEGER NOT NULL, status TEXT NOT NULL
);
CREATE INDEX idx_wx_messages_received ON wx_messages(received_at);
CREATE TABLE answers (
  id TEXT PRIMARY KEY,               -- /a/:id 中的 128 位随机值
  openid_hash TEXT NOT NULL,         -- HMAC
  question TEXT, body TEXT,          -- body 可空：pending 行无正文
  token_hash TEXT NOT NULL UNIQUE,   -- 只存 token 哈希，不存明文
  status TEXT NOT NULL CHECK (status IN ('pending','ready','failed','expired')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,  -- 创建 + 72 小时，每次读都校验
  view_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_answers_expires ON answers(expires_at);
CREATE INDEX idx_answers_status_created ON answers(status, created_at);
CREATE TABLE orders (
  order_uuid TEXT PRIMARY KEY,       -- 客户端生成的 UUID，下单幂等键
  request_hash TEXT NOT NULL,        -- 同一 UUID 不同请求体回 409
  pickup_no TEXT NOT NULL,           -- 取餐号，当天序号
  order_date TEXT NOT NULL,          -- YYYY-MM-DD，取餐号按天编号（时区见 settings.shop.timezone）
  identity_id TEXT,                  -- 绑定历史查询的身份 id；匿名单为空（v0.3：订单只挂 identity_id，不存 openid）
  source TEXT NOT NULL,              -- wechat_link / direct / share
  fulfillment_mode TEXT NOT NULL,    -- pickup / deliver_to_desk / dine_in（数据化定义，见 §2.2）
  customer_name TEXT,                -- 履行必需时才收（见 §6.3）
  contact TEXT,                      -- 履行必需时才收，送完即清（见 §6.3）
  requested_at INTEGER,              -- 顾客要的取餐/送达时间
  fulfillment_fields TEXT,           -- JSON：工位/房间号等按履行方式定的字段
  currency_unit TEXT NOT NULL DEFAULT 'CNY',
  minor_unit INTEGER NOT NULL DEFAULT 100,
  total_amount INTEGER NOT NULL,     -- 服务端按 D1 现价算出的总价（分），不信任客户端传价
  pay_level INTEGER NOT NULL,        -- 1 到店付 / 2 收款码 / 3 未设计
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
  options_snapshot TEXT NOT NULL DEFAULT '{}',  -- 温度/甜度/冰量/单品备注等选项快照，含价格增量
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
  token_hash TEXT PRIMARY KEY,       -- 128 位查单 token 的哈希
  order_uuid TEXT NOT NULL REFERENCES orders(order_uuid),
  expires_at INTEGER NOT NULL
);
CREATE TABLE products (
  product_id TEXT PRIMARY KEY,
  name TEXT NOT NULL, price_amount INTEGER NOT NULL,
  category TEXT, series TEXT,        -- 系列顺序与分类
  option_groups TEXT NOT NULL DEFAULT '[]',  -- 选项组 JSON（数据化，见 §2.2）
  image_key TEXT,                    -- 存储无关的 key（R2 或 FlareDrive，见 §2.3）
  available INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_products_available ON products(available, category, sort_order);
CREATE TABLE identities (
  id TEXT PRIMARY KEY, openid_hash TEXT UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE bind_codes (
  code_hash TEXT PRIMARY KEY,        -- 只存哈希
  identity_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_bind_codes_expires ON bind_codes(expires_at);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,               -- 随机 session id，只存哈希亦可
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
  shop_date TEXT PRIMARY KEY,        -- YYYY-MM-DD（店所在时区）
  status TEXT NOT NULL, sent_at INTEGER, payload TEXT
);
CREATE TABLE order_alert_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_uuid TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'wecom',
  status TEXT NOT NULL,              -- pending / sent / failed
  attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
