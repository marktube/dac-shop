# DAC Shop 框架设计方案（草案 v0.2）

> 面向个人店主的边缘优先开店框架 —— 一人、一台笔记本、一个 Cloudflare 账号，即可运营一家店。
>
> 参考实现 / 首个 dogfood 部署：见 `examples/dac/`（店名、品牌故事、菜单均由该部署的配置提供，核心代码不含任何一家店的标识）
>
> 状态：设计草案 v0.2 · 2026-11-30 · 未开始编码。v0.2 相对 v0.1 的改动见文末“变更记录”。

---

## 1. 愿景与定位

**让一个不会后端的人，用一条命令把店的"接单大脑"架到全球边缘网络上。**

- **开源自托管**：每店一套部署（BYO Cloudflare 账号 / 域名 / 公众号），框架不集中托管、不碰资金流
- **一人可运营**：AI 覆盖客服、上架、日报、备货预测，店主只做"确认"和"做咖啡"
- **边缘优先**：所有用户可见的功能跑在 Cloudflare Workers 上，回调永远在线
- **硬件零依赖**：没有服务器也能开店；本地设备（开发板/NAS）只承担开发与重任务
- **换店只换配置**：店名、品牌、菜单、价格单位、取餐方式全部是配置，核心代码里没有写死任何一家店

### 1.1 非目标（明确不做）

- 不做多租户 SaaS（一个部署 = 一家店；多家店 = 多次部署）
- 不做支付资金归集（框架永不接触资金，支付由店主自己的商户资质完成）
- 不做页面构建器（一套模板 + 品牌变量换肤）

---

## 2. 总体架构

```
                    ┌── 微信用户（公众号对话）──┐
                    │                          │
微信服务器 ──POST──→ ▼                          │
        ┌───────────────────────────────┐      │
        │  Cloudflare Worker（边缘，常在）│      │
        │  /wechat  验签·解密·去重·路由   │      │
        │  /a/:id   长答页（占位取）      │      │
        │  /b/:code 绑定交换             │      │
        │  /       点单站 + API          │      │
        │  /admin   店长管理             │      │
        └───┬──────────────┬────────────┘      │
            ▼              ▼                   │
        ┌────────┐   ┌──────────────────┐      │
        │   D1   │   │ StorageProvider  │      │
        │ 订单/菜单│  │  默认：R2 桶绑定   │      │
        │ 答案/状态│  │  DAC：FlareDrive │      │
        └────────┘   │  适配器（见 §2.3） │      │
            │        └──────────────────┘      │
            │  ctx.waitUntil() → AI Provider    │
            ▼  (OpenAI 兼容端点，可插拔)          │
        ┌────────────┐                          │
        │ DeepSeek / │──→ 长答写入 D1            │
        │ GLM / Qwen │──→ 用户点链接查看           │
        └────────────┘                          │
                                                │
本地开发板 (RK3588) ◄─── 纯出站轮询 /internal ────┘
  · 重任务：图片生产/周报构建/批量处理
  · 开发环境 · （可选）店内显示屏
  ※ 不在任何用户可见链路上
```

### 2.1 三条设计公理

1. **回调永远在线**：边缘 Worker 永远给出 200 应答——要么真实回复，要么优雅兜底。用户永远看不到"该公众号暂时无法提供服务"
2. **零 access_token**：所有交互走"被动回复 + 提取链接"模式，不调用任何需要 IP 白名单的微信 API（Worker 出网 IP 无法加白名单，这是平台硬约束，设计上绕开而非对抗）
3. **板上无关键路径**：本地设备�机 = 功能降级（AI 慢答/通知延迟），不 = 服务不可用

### 2.2 品牌与店标识：全部是配置，核心不写死（v0.2 新增）

v0.1 把第一深情咖啡厅（DAC）的店名、口号、品牌故事直接写进了正文和示例，这是框架最容易被污染的地方。v0.2 的规则：**核心代码、D1 schema、路由表、文档正文里不出现任何一家店的店名、地址、品牌符号、价格单位**；这些只活在三个地方，按层级分开：

| 层 | 放哪里 | 内容 | 谁改 |
|---|---|---|---|
| 部署层（Worker 环境变量 / Secrets） | `wrangler.toml` / Worker Secrets | 域名、公众号 AppID、EncodingAESKey、AI key、存储后端选择 | `dac init` 向导写一次 |
| 店铺配置（D1 `settings` 表，/admin 可改） | `settings` 表，key-value | 店名、品牌、主题、营业时间、取餐方式、价格单位 | 店主在 /admin 改，不用重新部署 |
| 参考部署（`examples/dac/`） | `examples/dac/brand.json`、`seed/menu.json` | DAC 这一家店的全部标识：店名、口号、品牌故事、菜单、海报 | 只改这一家店的示例，不动框架 |

具体字段（`settings` 表，见 §6）：

| key | 核心默认值（中性） | DAC 参考部署的值（只在 `examples/dac/` 里） |
|---|---|---|
| `brand.name` | 我的咖啡店 | 第一深情咖啡厅 |
| `brand.name_en` | My Coffee Shop | Deepest Affection Café |
| `brand.short_name` | — | DAC |
| `brand.slogan` | （空） | 粗砺的甜，有牵引的探索。 |
| `brand.story` | （空） | 菠萝 × 风筝：菠萝果纹、风筝轮廓、书本/曲线/节点 |
| `brand.tagline` | （空） | 显著提神，P < 0.01 |
| `brand.logo_key` | （空） | 存储里的 logo key（见 §2.3） |
| `brand.theme_primary` / `theme_accent` | 中性配色 | DAC 配色 |
| `shop.address` | （空） | 启迪科技大厦 16 楼 |
| `shop.pickup_note` | 到店自取 | 到店自取 / 送餐到工位 |
| `shop.opening_hours` | （空） | 由店主在 /admin 填 |
| `shop.contact` | （空） | 店主在 /admin 填 |
| `price.unit` | `CNY` | `PR`（Paper Readings，DAC 内部结算单位，见 §11） |
| `price.minor_unit` | `100`（1 元 = 100 分） | `1`（PR 无分位，整数计价） |
| `fulfillment.modes` | `["pickup"]` | `["pickup", "deliver_to_desk"]` |
| `ai.system_prompt` | 通用模板，含 `{{brand_name}}`、`{{menu}}` 占位符 | 同模板，只把占位符换成 DAC 的值 |

规则补充：

- 欢迎语、菜单文案、长答占位文案、AI 系统提示词一律用模板 + 占位符渲染，禁止在代码里拼一家店的店名或口号。
- 金额在 D1 里存整数（`total_amount`、`price_amount`），单位由 `price.unit` / `price.minor_unit` 解释：人民币按分存，PR 按整数存；展示时由同一处换算，核心不假设“价格一定是人民币分”。
- 取餐方式不是写死的“到店自取 / 送餐到工位”，而是 `fulfillment.modes` 配置：送餐到工位是 DAC 的场景（工位/房间号字段），别的店可以只开到店自取，或开堂食、外卖。
- 换店 = 换一套 `settings` + 一套种子菜单 + 一个域名，代码、表结构、路由一张都不用改；这就是本框架“复用”的含义。

### 2.3 存储：StorageProvider 接口，R2 是默认，FlareDrive 是 DAC 的适配器（v0.2 改写）

v0.1 写的是“R2 存商品图”。v0.2 改为存储抽象，原因是 DAC 已有现成的自托管存储 FlareDrive（`flaredrive.liuyc.uk`，Cloudflare R2 后端），商品图不应再另建一套桶、再拷一份图。

```ts
// core/storage.ts —— 框架只认这个接口，不认具体后端
interface StorageProvider {
  put(key: string, blob: Blob, contentType: string): Promise<void>;
  getUrl(key: string, expiresSeconds: number): Promise<string>; // 返回可直接访问的 URL（签名/重定向均可）
  delete(key: string): Promise<void>;
}
```

| 实现 | 适用 | 配置 |
|---|---|---|
| `R2Storage`（默认） | 新店、没有现成存储的店主 | Worker 绑定一个 R2 桶即可，零额外账号 |
| `FlareDriveStorage` | DAC 参考部署；已有 FlareDrive 的店主 | `STORAGE_PROVIDER=flaredrive`，另配 `FLAREDRIVE_BASE_URL`、`FLAREDRIVE_ACCOUNT`、`FLAREDRIVE_TOKEN`（Worker Secret）、`FLAREDRIVE_PREFIX` |

FlareDrive 适配器的要点（按 FlareDrive 现有行为设计，不是新造协议）：

- FlareDrive 匿名写和私有 `/raw/` 直接读是被禁的，读图要走 HMAC 签名、带过期时间的 `/raw/` URL；缩略图用**按文件**的 thumbToken（`f = 精确 key`），不要用只含目录前缀的 rawToken 去拼商品图。
- 上传路径按店隔离：DAC 用已有专用账号 `openclaw`（权限范围仅顶层 `openclaw/`），前缀建议 `openclaw/dac-shop/products/`；别的店自托管自己的 FlareDrive 时换自己的账号与前缀，不要共用 Chao 的账号。
- 商品图替换后旧链接要失效：FlareDrive 的 share etag 机制是“文件替换后旧链接 404”，适配器在替换图片时按此行为处理，不要自己再叠一层缓存；`/assets/*` 的 Cache-Control 要与签名 URL 的过期时间对齐。
- 目录写权限是显式配置的：FlareDrive 里账号需要该目录的写权限才可上传，后台 401 时先查 D1 里的权限条目，不要在适配器里绕过。
- FlareDrive 挂了只降级图片：菜单文字、价格、售罄状态都在 D1，`/assets/*` 失败时点单页显示占位图，下单不受影响；不要把图片可用性做成下单的前置条件。
- `dac init` 要问存储选择：默认 R2；选 FlareDrive 时向导只收 base URL、账号、token、前缀四项，token 进 Worker Secret，不写进任何文档或种子数据。

`products` 表里的图片字段因此改名：`photo_key`（v0.1，隐含 R2）→ `image_key`（v0.2，存储无关的 key，R2 与 FlareDrive 共用同一字段，见 §6）。

---

## 3. 模块划分

```
dac-shop/                      # 仓库名待定（中性名，见 §14.2 Q2）
  core/                        # 领域逻辑（纯 TS，零平台 API，可单测）
    order/                     #   订单状态机：新单→制作中→可取→完成/取消
    menu/                      #   菜单与售罄
    identity/                  #   混合身份：匿名（取餐号）/ token 绑定
    answers/                   #   长答生成与交付
    storage.ts                 #   StorageProvider 接口（§2.3）
    brand.ts                   #   品牌模板渲染（§2.2，占位符替换）
  adapters/
    wechat-mp/                 # 公众号渠道：验签、安全模式加解密、被动回复
    web/                       # 点单站 API（HTTP JSON，无 5s 限制）
  ai/
    provider.ts                # OpenAI 兼容端点接口（base_url + key 可配）
    text.ts / vision.ts        # 文本 / 视觉双模型位
  routes.ts                    # 路由表（见 §5）
  migrations/                  # D1 schema 版本化
  cli/                         # dac init 安装向导
  examples/dac/                # 参考部署（dogfood 即文档）
    brand.json                 #   DAC 的店名/口号/品牌故事/主题（只属于这家店）
    seed/menu.json             #   DAC 的菜单种子（含 PR 计价，见 §11）
  docs/
```

---

## 4. 公众号渠道（wechat-mp adapter）

### 4.1 消息处理流水线

```
POST /wechat (XML, 安全模式)
  1. msg_signature 验签        sha1(sort(token, timestamp, nonce, Encrypt))
  2. AES-256-CBC 解密          key=Base64Decode(EncodingAESKey+"=")，IV=key[:16]
                              明文 = random(16B)+len(4B, BE)+xml+appid（PKCS#7 按 32 字节块）
  3. MsgId 去重                INSERT OR IGNORE → changes=0 即为重试包，直接回 success
  4. gh_id 来源校验            ToUserName 必须等于配置的原始 ID（防他人消息注入）
  5. 路由：
     - 短指令（菜单/关于/订单/取消/帮助）→ 同步被动回复（<50ms）
     - 自由文本（长答）→ answers 表登记 + ctx.waitUntil() 调 AI
                        + 立即被动回复占位短文案与提取链接
  6. 回复加密：同构造加密，回包 <Encrypt><MsgSignature><TimeStamp><Nonce>
```

### 4.2 长答「占位取」

- 被动回复在 5 秒内给出：`"正在为你查阅 ☕ 完整回答稍后点此查看：https://<域名>/a/<id>"`（域名与文案均由 §2.2 的品牌配置渲染）
- `ctx.waitUntil()` 在响应返回后继续执行：调 AI Provider → 写入 D1
- `/a/:id` 页面三态：生成中（自动刷新） / 完成（全文） / 失败（重试按钮）
- 微信超时重试推 3 遍同一消息 → 由 MsgId 去重兜住，不产生重复任务

### 4.3 已知边界（v0.2 修正）

- 微信被动回复策略若变化（如链接封禁），降级为纯文案 + 引导语。
- 个人订阅号没有客服消息、模板消息、网页授权 OAuth：被动回复是每条消息 5 秒内回一条，不存在“24 小时互动窗口内可主动推”的通道；v0.1 §4.3 里“连发频率限制（10 条窗口 / 24h 互动窗口）为 iLink 通道特性”一句是错的，那是个人微信号 watcher / iLink 的语境，与公众号回调无关，本版删除。
- 长答 token 与身份 token 分开（两层，不混成一个），答案 token 72 小时可重复打开，不是一次性。

---

## 5. 点单站与路由表

| 路由 | 方法 | 功能 |
|---|---|---|
| `/wechat` | GET/POST | 微信回调（验签/解密/去重/路由） |
| `/` | GET | 点单首页（菜单、售罄置灰、品牌主题，均由 §2.2 配置渲染） |
| `/api/menu` | GET | 菜单 JSON |
| `/api/orders` | POST | 下单（绑定身份或匿名；客户端 UUID 幂等） |
| `/api/orders/:id` | GET | 取餐号查单（匿名唯一凭证） |
| `/b/:code` | GET | 绑定交换：一次性 code → HttpOnly session → 302 历史页 |
| `/history` | GET | 历史订单（仅品名/状态/时间，无敏感字段） |
| `/a/:id` | GET | 长答页（三态） |
| `/admin/*` | * | 店长：菜单 CRUD、售罄、订单推进、日报配置、品牌配置（§2.2） |
| `/assets/*` | GET | 商品图：经 StorageProvider 签名 URL 重定向/代理（§2.3），不直接暴露桶 |
| `/internal/tasks/pending` | GET | 板子轮询：取 pending 的 `ai_tasks`（共享密钥请求头鉴权，密钥放 Worker Secret） |

---

## 6. 数据模型（D1 schema v1，与 2026-11-30 评审稿对齐，v0.2 改写）

v0.1 的 schema 有三处与同日评审稿（`~/workspace/wx-oa-worker-d1-design-20261130.md`）不一致，本版按评审稿改齐：订单主键不是取餐号，去重表不是笼统的 `dedup`，且缺店员白名单与 AI 任务表。

```sql
CREATE TABLE settings (              -- 单店配置（§2.2：品牌/营业时间/主题/价格单位/取餐方式）
  key TEXT PRIMARY KEY, value TEXT
);
CREATE TABLE wx_messages (           -- MsgId 去重：先插先赢
  msg_id TEXT PRIMARY KEY,
  openid TEXT NOT NULL,              -- 哈希后存亦可
  msg_type TEXT, content TEXT,       -- 原文脱敏后存，不存银行卡/密码/验证码类内容
  answer_id TEXT,                    -- 重复推送直接回同一份答案
  received_at INTEGER, status TEXT   -- received / replied / task_created
);
CREATE TABLE answers (               -- 长答交付（链接模式 B）
  id TEXT PRIMARY KEY,               -- /a/:id 中的短码
  openid TEXT NOT NULL,
  question TEXT, body TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,   -- 只存 token 哈希，不存明文
  status TEXT,                       -- pending / ready / expired
  created_at INTEGER, expires_at INTEGER,  -- 创建 + 72 小时
  view_count INTEGER DEFAULT 0      -- 可重复打开
);
CREATE TABLE orders (
  order_uuid TEXT PRIMARY KEY,       -- 客户端生成的 UUID，下单幂等键
  pickup_no TEXT NOT NULL,           -- 取餐号，当天唯一：UNIQUE(order_date, pickup_no)
  order_date TEXT NOT NULL,          -- YYYY-MM-DD，取餐号按天编号
  openid TEXT,                       -- 公众号链接进来才有；直接进站为空（匿名）
  identity_token_hash TEXT,          -- 绑定历史查询的 token 哈希；匿名单为空
  source TEXT,                       -- wechat_link / direct / share
  total_amount INTEGER NOT NULL,     -- 总价（整数最小单位；单位见 settings.price.unit，见 §2.2）
  pay_level INTEGER NOT NULL,        -- 1 到店付 / 2 收款码 / 3 认证后在线支付
  pay_status TEXT,                   -- unpaid / paid / confirmed
  order_status TEXT NOT NULL,        -- created → preparing → ready → picked_up / cancelled
  note TEXT, created_at INTEGER, updated_at INTEGER
);
-- 取餐号序号的原子性机制（计数行 + 唯一约束冲突重试）在实现时确认，本稿不定实现细节。
CREATE TABLE order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_uuid TEXT NOT NULL,          -- 外键 → orders.order_uuid
  product_id TEXT NOT NULL,          -- 外键 → products.product_id
  name_snapshot TEXT NOT NULL,       -- 下单时的商品名（改名改价不影响历史单）
  price_amount_snapshot INTEGER NOT NULL,
  qty INTEGER NOT NULL
);
CREATE TABLE products (              -- 菜单（D1 存菜单，StorageProvider 存商品图）
  product_id TEXT PRIMARY KEY,
  name TEXT NOT NULL, price_amount INTEGER NOT NULL,
  category TEXT, image_key TEXT,     -- 存储无关的 key（R2 或 FlareDrive，见 §2.3）
  available INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, updated_at INTEGER
);
CREATE TABLE identities (
  id TEXT PRIMARY KEY, openid_hash TEXT UNIQUE, created_at TEXT
);
CREATE TABLE bind_codes (
  code TEXT PRIMARY KEY, identity_id TEXT,
  expires_at TEXT, used INTEGER DEFAULT 0   -- 10 分钟、单次、即焚
);
CREATE TABLE staff_allowlist (       -- 店员鉴权：“今日订单”与管理页先查这张表
  openid TEXT PRIMARY KEY, role TEXT,  -- manager / staff
  added_at INTEGER
);
CREATE TABLE ai_tasks (              -- 长答任务队列（板子纯出站轮询的接口）
  task_id TEXT PRIMARY KEY, openid TEXT NOT NULL, question TEXT NOT NULL,
  answer_id TEXT, status TEXT,       -- pending / processing / done / failed
  created_at INTEGER, finished_at INTEGER
);
```

- openid 只存哈希；绑定码与 session 均不含可逆身份信息；历史页无 PII。
- D1 建库时设 **location hint: APAC**（避免主库落北美，用户体感 +200ms）。
- 金额以**整数最小单位**存储，单位由 `settings.price.unit` 解释，规避浮点（见 §2.2）。
- v0.1 的 `orders.id = 取餐号（如 mx2v5vko）` 已废弃：`Date.now().toString(36)` 同一毫秒两单会撞号，且取餐号是业务号，不应作主键；本版主键是客户端 UUID，取餐号是当天序号。

---

## 7. 身份体系（混合模型）

```
公众号长答/下单链接 → /b/<code>（10 分钟、单次、即焚）
  → 换 HttpOnly session cookie → 绑 identity → /history 可查
直接进站 / 分享链接 → 匿名下单 → 仅凭取餐号查单
```

- **威胁建模**：历史页只含品名/状态/时间 → 绑定码泄露窗口 10 分钟、session 泄露仅漏订单，无支付与个人信息可漏
- 回头客有历史，新客零门槛，两条路径互不干扰

---

## 8. 支付阶梯（PaymentProvider 接口预留，实现按级解锁）

| 级别 | 形态 | 前置条件 | 状态 |
|---|---|---|---|
| L1 | 到店付（订单 + 取餐号，柜台结算） | 无 | **首发** |
| L2 | 收款码 + 店长确认（半自动对账） | 个人收款码 | 备用，按需开启 |
| L3 | 微信支付 JSAPI / 支付宝当面付 | 认证主体 + 商户号 | 认证后解锁 |

- 接口形状进 schema（`orders.pay_level` / `pay_status` 字段 + Provider 接口），实现只有 L1
- **框架永不接触资金**：文档明确"支付请使用你自己的商户资质"
- Stripe 属国际线（需境外主体），不在境内路径上，接口不排除

---

## 9. AI 赋能

Provider 接口：OpenAI 兼容端点（`base_url` + `key` 可配），文本 / 视觉双模型位。默认 DeepSeek，可换 GLM / Qwen / 自建网关。AI 系统提示词用 §2.2 的品牌模板渲染（`{{brand_name}}`、`{{menu}}`），不写死店名。

| 场景 | 触发 | 实现 |
|---|---|---|
| AI 客服（长答） | 公众号自由文本 | waitUntil → Provider → D1 → /a/ 页 |
| 菜单上架助手 | /admin 拍照上传 | 视觉模型 → 品名/描述/价格建议 → 店主确认 → StorageProvider（§2.3） |
| 经营日报 | CF Cron 每日 | D1 聚合昨日销量 → AI 措辞 → 企业微信群 webhook 推老板 |
| 备货预测 | 日报内附带 | 近 7 天同类日销量 SQL 统计 + AI 解读 |
| 多语言菜单 | /admin 一键 | 文本模型翻译 name/description（留学生场景） |
| 常客偏好 | 历史订单累积 | （远期）AI 生成取餐提示 |

成本量级：DeepSeek 文本调用单次 <¥0.01，咖啡厅日询 <100 次，月成本可忽略。

---

## 10. 部署与运维

### 10.1 Onboarding（框架的成败点）

```bash
npx dac init
# 交互向导：
#  1. Cloudflare API Token（自动建 D1/R2/Worker/绑定域名）
#  2. 店名/品牌/域名/价格单位/取餐方式（写入 settings，不是写进代码；见 §2.2）
#  3. 存储选择：R2 直连（默认）或 FlareDrive（base URL + 账号 + token + 前缀，见 §2.3）
#  4. 公众号 AppID/Secret/EncodingAESKey（或引导申请）
#  5. AI Provider 端点与 Key（文本/视觉分两个字段）
#  → 输出：需要粘贴到公众号后台的 回调URL/Token/AESKey 三件套
#  → 生成 secrets、跑 migrations、部署、冒烟自检
```

终极形态：店主把文档丢给任意 AI Agent，由 Agent 代跑 `dac init`——这条本身是框架卖点。

### 10.2 网络场景说明（文档内置）

- 校园网/企业网**低端口阻断**（0-1024 入站封禁）→ 80/443 直连方案天然不可行，必须边缘化——框架默认即如此，无需用户踩坑
- 家庭宽带无公网 IP → 同上，边缘方案天然免疫
- DNS 污染高发环境（vercel.app 等被污染域名不可达）→ 选域名时提供可达性自检脚本

### 10.3 本地设备（可选件）

- 角色：开发环境、重任务算力（图片生产/周报构建）、店内显示屏
- 接入方式：**纯出站轮询** `/internal/*`（HMAC 签名），无入站、无 tunnel 依赖
- 不在线时的降级：边缘功能完整，仅重任务延迟

---

## 11. 与现有项目的集成：qidi-coffee-order（已实测，结论已填，不再是“待补”）

> 实测：2026-11-30 20:11，浏览器只读巡查 `https://qidi-coffee-order.vercel.app/`，未下单、未登录、未提交表单。源码仓库未提供，以下结论只针对**线上已部署的站**，不是对其源码的判断；源码到位后按 §11.1 的维度再补一行。

### 11.1 实测结果：它是什么

- **只有一页**：`/` 与 `/index.html` 是同一页，标题“启迪第一深情咖啡馆｜正式品牌官网”，自称“官网 V4 Final”；`/admin`、`/login`、`/menu`、`/order`、`/cart`、`/checkout`、`/orders`、`/api/orders`、`/robots.txt`、`/sitemap.xml` 全部返回 Vercel 404（`DEPLOYMENT_NOT_FOUND`），不是 SPA 回退。
- **静态部署**：Vercel 静态单页，未识别出框架、数据库或 API 端点；菜单与价格是页面自带的数据，不是接口返回的。
- **菜单（9 款，4 个系列，计价单位是 PR，不是人民币）**：瑰夏研究所 4 款（浅烘瑰夏气泡冰美式 18 PR、中烘瑰夏 Dirty 17 PR、瑰夏村庄拿铁 16 PR、白花柑橘瑰夏拿铁 18 PR）、茶味奶咖系列 1 款（茶颜悦色联名限定款 16 PR）、灵感联名系列 2 款（蓝瓶子灵感拿铁 18 PR、% 联名拿铁 18 PR）、果味变量系列 2 款（橙 C 美式 13 PR、香蕉拿铁 14 PR）。每款可选温度、数量 1–4 杯、甜度、冰量、单品备注，有“加入点单”按钮。
- **点单（页内表单，无后端提交）**：称呼、联系方式（微信/电话，选填）、取餐方式（到店自取 / 送餐到工位）、取餐/送达时间、工位/房间号（送餐用）、整单备注；按钮是提交订单 / 生成订单文本 / 复制订单文本，订单文本显示在页内框里（“订单文本会显示在这里”），由顾客把文本发给店员处理。浏览器工具未直接看到网络请求与 localStorage，以上“无服务端提交”是据 UI 与 `/api/orders` 404 推断的，不是直接抓包结论。
- **明确没有的东西**：取餐号、按取餐号查单、订单状态页、登录、/admin 管理页、支付方式、人民币价格——页内搜“取餐号 / 支付 / 登录 / 管理”均无命中；页脚只有一句标语，无联系方式与外链。
- **品牌与地点（属于 DAC 这家店，不是框架）**：启迪第一深情咖啡馆，启迪科技大厦 16 楼，科研人的第三空间；品牌符号是菠萝 × 风筝（菠萝果纹、风筝轮廓、书本/曲线/节点），口号“粗砺的甜，有牵引的探索。”“显著提神，P < 0.01”，结算单位 PR = 读一篇论文的心智能量单位。

### 11.2 覆盖度对照（对照 §5 路由表与 §6 schema）

| 框架模块 | qidi 站现状 | 结论 |
|---|---|---|
| 商家展示（`/`、品牌页） | 有，且是该站最强的部分：品牌故事、海报、4 个系列 | 可用，见 §11.3 |
| 菜单（`/api/menu`、products 表） | 有，9 款 + 选项模型（温度/甜度/冰量/数量/备注） | 可用，作种子数据 |
| 点单（`/api/orders` POST） | 只有页内表单 + 生成订单文本，无服务端提交 | 交互可用，后端缺失 |
| 购物车 | 有，页内面板（空态“购物车还是空的。先加入一杯吧。”） | 可用，作 web adapter 参考 |
| 取餐号 / 查单（`/api/orders/:id`） | 无 | 缺失，由框架补 |
| 订单管理 / /admin | 无 | 缺失，由框架补 |
| 身份（匿名 + token 绑定） | 无 | 缺失，由框架补 |
| 支付（L1–L3） | 无；价格是 PR，不是人民币 | 缺失；PR 计价由 §2.2 的 `price.unit` 承接 |
| 公众号渠道（/wechat） | 无 | 缺失，由框架补 |
| AI（长答/日报/上架助手） | 无 | 缺失，由框架补 |

### 11.3 三条路线的裁决（v0.1 的预设路线已裁决，不再是开放选项）

| 路线 | 裁决 | 理由 |
|---|---|---|
| 双云拼图（该站留 Vercel 当点单站，Worker 只做公众号侧） | ❌ 否决 | 该站没有后端状态可同步，双云只会多出两套状态与一致性对齐，收益为零 |
| OpenNext 搬家（@opennextjs/cloudflare 上 Workers） | ❌ 否决 | 实测是静态单页，未识别出 Next.js 应用，没有可搬的 Next.js 代码；OpenNext 适配层是无的放矢 |
| 借鉴重写（只取交互设计与领域模型，按本方案重写 web adapter） | ✅ 采用 | 该站的核心价值在交互设计与品牌内容，不在代码资产 |

**集成做法（按路线三，五步，源码到位前也可先做前三步）：**

1. **菜单种子**：9 款饮品 + 4 个系列 + 选项模型（温度/数量 1–4/甜度/冰量/单品备注）抽成 `examples/dac/seed/menu.json`，价格按 PR 整数存（`price.unit=PR`，`price.minor_unit=1`，见 §2.2）；不要把 PR 写进核心当默认单位。
2. **品牌内容**：菠萝 × 风筝品牌故事、四张海报文案、口号、地址“启迪科技大厦 16 楼”全部进 `examples/dac/brand.json`，只属于 DAC 这家店，不进框架正文与核心代码。
3. **取餐方式配置化**：到店自取 / 送餐到工位（含工位/房间号、取餐/送达时间字段）抽成 `fulfillment.modes` 配置（见 §2.2），别的店只开到店自取时这些字段不出现。
4. **提交链路替换**：点单页的“生成订单文本 / 复制订单文本”降级为兜底，主链路改成 POST `/api/orders` → 返回取餐号 → 按取餐号查单；购物车面板与每杯选项 UI 可直接作 web adapter 的参考实现。
5. **源码到位后补一行**：仓库地址、技术栈、License、数据存储方式四项写进本节；**License 未知**：线上站未展示 License，在未获作者许可前不得 fork 其代码，只能借鉴交互设计与（经作者同意的）菜单数据；若作者另有许可，按许可执行。

---

## 12. 安全与隐私

- **Secrets**：appsecret / EncodingAESKey / AI key / FlareDrive token 全部走 Worker Secrets，不落代码与前端
- **数据最小化**：openid 哈希存储；历史页无 PII；订单以取餐号为匿名凭证
- **来源校验**：gh_id 比对 + 双重验签（GET signature / POST msg_signature）
- **去重防刷**：MsgId 去重 + 每来源限频（60 req/min/IP 起步）
- **/admin 鉴权**：待定（见 §14.2 Q3；2026-11-30 评审稿的唯一未定项是“店长 token 链接 vs 固定口令”，本稿不预设结论）
- **失败开放原则的反面**：任何解析/解密失败一律 4xx，绝不降级为明文处理
- **存储鉴权**：FlareDrive 适配器只用签名 URL 读图，不把桶 / 账号权限暴露给前端；`/assets/*` 不做目录列表

---

## 13. 路线图

| 里程碑 | 内容 | 验收标准 |
|---|---|---|
| M1 | repo 骨架 + D1 schema v1 + core（订单状态机/菜单/身份） | 单测通过 |
| M2 | wechat-mp 适配器平移（行为与现有 server.js 1:1） | 冒烟对比：新旧双跑同输入同输出 |
| M3 | 切回调 URL 至 Worker | 真机点单全流程 |
| M4 | web 站 v1（菜单/下单/查单/历史）+ qidi 菜单种子与品牌内容导入（§11.3 步骤 1–3） | 手机全流程 |
| M5 | /admin v0（菜单 CRUD/售罄/订单推进/品牌配置） | 店主日常操作免登录数据库 |
| M6 | AI 长答（waitUntil + /a/ 三态） | 真机问答 |
| M7 | 经营日报（Cron + 企微群） | 连续 3 天自动推送 |
| M8 | dac init 向导 + 文档 + examples/dac（含 StorageProvider 选择，§2.3） | 陌生人在无协助下 30 分钟完成部署 |
| M9 | 开源发布（License/docs/版本 v0.1） | — |

---

## 14. 决策记录

### 14.1 已锁定

| # | 决策 | 依据 |
|---|---|---|
| D1 | 长答走链接模式（占位取），不走客服消息 | 零 access_token → 零 IP 白名单依赖 → 自托管零摩擦 |
| D2 | 板子退出关键路径 | 消除本地单点；边缘永远在线 |
| D3 | 混合身份：匿名（取餐号）+ token 绑定（历史） | 回头客有历史、新客零门槛；泄露面分析通过 |
| D4 | 支付 L1 起步、L2 备用、L3 待认证 | 零合规负担起步，路径平滑 |
| D5 | 微信安全模式（加密收发） | 官方推荐；已实测通过 |
| D6 | 历史页数据最小化 | 隐私即架构 |
| D7 | 品牌与店标识全部配置化（v0.2） | 换店只换配置；核心不含任何一家店的标识 |
| D8 | 存储抽象 StorageProvider，默认 R2，DAC 用 FlareDrive 适配器（v0.2） | DAC 已有 FlareDrive，不另建桶、不重复存图 |
| D9 | qidi 站集成走“借鉴重写”路线（v0.2） | 实测为静态单页，无后端可搬；价值在交互与品牌内容 |

### 14.2 待定

| # | 事项 | 候选 / 倾向 |
|---|---|---|
| Q1 | License | Apache-2.0（倾向）/ MIT |
| Q2 | 仓库名 | 中性名（面向所有店主）vs dac-shop |
| Q3 | /admin 鉴权 | 店长 token 链接（评审稿倾向）vs 固定口令；2026-11-30 评审稿的唯一未定项，等 Chao 定 |
| Q4 | 去重存储 | D1（倾向，状态一处收齐）vs KV |
| Q5 | AI provider 配置粒度 | 文本/视觉分离（倾向） |
| Q6 | 点单站子域 vs 路径 | 子域（倾向，SSL 通配符覆盖）vs 同域路径 |
| Q7 | qidi 站源码与 License | 源码仓库地址、技术栈、License 待作者提供；未获许可前不 fork 代码（见 §11.3） |

### 14.3 风险登记

| 风险 | 影响 | 缓解 |
|---|---|---|
| 微信被动回复策略变化（链接限制等） | 占位取链路 | 降级为纯文案引导；关注平台公告 |
| 校园网出口 IP 漂移 | API 白名单失效（若用微信 API） | 当前设计零依赖；若未来需要，板子可作 API 代理 |
| CF 免费额度 | 高流量店超限 | 量级评估：10 万 req/天远超咖啡厅；付费档 $5/月 |
| AI 生成失败/超时 | 长答体验 | /a/ 页三态 + 重试按钮；占位回复不阻塞 |
| DNS 污染环境 | 用户/店主不可达 | 域名自检脚本入 onboarding；避免污染名单域名 |
| FlareDrive 不可用 | 商品图不可见 | 图片降级为占位图，下单不受影响（见 §2.3） |
| qidi 站 License 未知 | 误 fork 他人代码 | 未获许可前只借鉴交互设计，代码不 fork（见 §11.3） |

---

## 15. 与现状的关系

- 现有板上 `wxbot/server.js`（Node webhook）为 **M2 的平移源**：安全模式加解密、指令路由、点单逻辑均已在生产验证（2026-11-30 真机跑通），平移时行为保持 1:1，以冒烟对比为验收
- 现有凭据（`~/.dsh/.credentials.yaml`）在 M3 后迁移为 Worker Secrets
- 现有域名 `wx.liuyc.dpdns.org` 继续作为回调入口（Worker route 与 tunnel hostname 的分配在 M3 一并调整）
- 现有 FlareDrive（`flaredrive.liuyc.uk`）为 **DAC 参考部署的存储后端**（§2.3），不是框架的默认后端；新店默认用 R2 桶绑定

---

## 变更记录

- **v0.2（2026-11-30 晚）**：① 品牌与店标识全部配置化（§2.2 新增）：店名、口号、品牌故事、地址、价格单位、取餐方式改为 `settings` 表 + `examples/dac/brand.json`，核心不再写死 DAC；② 存储改为 StorageProvider 接口（§2.3 改写）：默认 R2，DAC 用现有 FlareDrive 适配器，含签名 URL、thumbToken、权限与降级规则；③ qidi-coffee-order 集成评估由“待补”改为已实测结论（§11 全节改写）：静态单页、无后端，裁决为借鉴重写路线，菜单与品牌内容抽成 DAC 种子数据；④ D1 schema 与同日评审稿对齐（§6 改写）：订单主键改为客户端 UUID + 当天取餐号，去重表改为 `wx_messages`，新增 `staff_allowlist` 与 `ai_tasks`，图片字段改为存储无关的 `image_key`；⑤ 删 v0.1 §4.3 的 iLink 24h 窗口错误说法；⑥ /admin 鉴权改回待定（§12、§14.2 Q3），与评审稿一致；⑦ 路由表补 `/internal/tasks/pending`，路线图 M4/M8 补 qidi 导入与存储选择。
- **v0.1（2026-11-30）**：初稿。

*本文档由 DAC 项目讨论演化而来，覆盖 2026-11-29 ~ 11-30 全部设计决策。变更请追加 Decision Record 条目，不要改写历史。*
