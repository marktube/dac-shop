# DAC Shop 框架设计方案（草案 v0.3）

> 面向个人店主的边缘优先开店框架 —— 一人、一台笔记本、一个 Cloudflare 账号，即可运营一家店。
>
> 参考实现 / 首个 dogfood 部署：见 `examples/dac/`（店名、品牌故事、菜单均由该部署的配置提供，核心代码不含任何一家店的标识）
>
> 状态：设计草案 v0.3 · 2026-12-01 · 未开始编码。v0.3 是 Claude 评审（2026-11-30，`dac-shop_design_review__v0.2.md`）后的修复版：P0 全部收进，P1 大部分收进，评审结论“v0.2 不能直接开工 M1–M3，改一轮文档可冻住”已按此执行。改动见文末“变更记录”。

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
            │  Queues → AI Provider             │
            ▼  (OpenAI 兼容端点，可插拔)          │
        ┌────────────┐                          │
        │ DeepSeek / │──→ 长答写入 D1            │
        │ GLM / Qwen │──→ 用户点链接查看           │
        └────────────┘                          │
                                                │
本地开发板 (RK3588) ◄─── 纯出站轮询 /internal ────┘
  · 重任务：图片生产/周报构建/批量处理（v1 延期，见 §9.3）
  · 开发环境 · （可选）店内显示屏
  ※ 不在任何用户可见链路上
```

### 2.1 三条设计公理

1. **回调永远在线**：边缘 Worker 永远给出 200 应答——要么真实回复，要么优雅兜底。用户永远看不到"该公众号暂时无法提供服务"。例外：验签/解密失败时返回 4xx（见 §4.4），不要用 200 兜底去掩盖认证失败。
2. **零 access_token**：所有交互走"被动回复 + 提取链接"模式，不调用任何需要 IP 白名单的微信 API（Worker 出网 IP 无法加白名单，这是平台硬约束，设计上绕开而非对抗）。因此 `dac init` **不再收集 AppSecret**（见 §4.4、§10.1）。
3. **板上无关键路径**：本地设备宕机 = 功能降级（AI 慢答/通知延迟），不 = 服务不可用。

### 2.2 品牌与店标识：全部是配置，核心不写死

规则：**核心代码、D1 schema、路由表、文档正文里不出现任何一家店的店名、地址、品牌符号、价格单位**；这些只活在三个地方，按层级分开：

| 层 | 放哪里 | 内容 | 谁改 |
|---|---|---|---|
| 部署层（Worker 环境变量 / Secrets） | `wrangler.toml` / Worker Secrets | 域名、公众号 AppID、EncodingAESKey、AI key、存储后端选择 | 安装向导写一次 |
| 店铺配置（D1 `settings` 表，/admin 可改） | `settings` 表，key-value | 店名、品牌、主题、营业时间、取餐方式、价格单位、时区、语言 | 店主在 /admin 改，不用重新部署 |
| 参考部署（`examples/dac/`） | `examples/dac/brand.json`、`seed/menu.json` | DAC 这一家店的全部标识：店名、口号、品牌故事、菜单、海报 | 只改这一家店的示例，不动框架 |

具体字段（`settings` 表，见 §6）：

| key | 核心默认值（中性，按 locale 取） | DAC 参考部署的值（只在 `examples/dac/` 里） |
|---|---|---|
| `brand.name` | 按语言取中性名（中文“我的咖啡店”/英文“My Coffee Shop”） | 第一深情咖啡厅 |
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
| `shop.timezone` | `Asia/Shanghai`（可配） | `Asia/Shanghai` |
| `shop.locale` | `zh-CN`（可配） | `zh-CN` |
| `price.unit` | `CNY` | `CNY`（见 §2.4） |
| `price.minor_unit` | `100`（1 元 = 100 分） | `100` |
| `fulfillment.modes` | 数据化定义（见下） | `pickup` + `deliver_to_desk` |
| `limits.max_open_orders` | 由店主填（如 20） | 由店主填 |
| `limits.max_orders_per_min` | 由店主填（如 5） | 由店主填 |
| `ai.system_prompt` | 通用模板，含 `{{brand_name}}`、`{{menu}}` 占位符 | 同模板，只把占位符换成 DAC 的值 |

规则补充：

- 欢迎语、菜单文案、长答占位文案、AI 系统提示词一律用模板 + 占位符渲染，禁止在代码里拼一家店的店名或口号。`settings` 表做版本化（`settings.version`），模板、货币、时区、语言均可配。
- 金额在 D1 里存整数（`total_amount`、`price_amount`），单位由 `price.unit` / `price.minor_unit` 解释：人民币按分存；展示时由同一处换算，核心不假设“价格一定是人民币分”。
- 取餐方式不是写死的枚举，而是**数据化定义**：每种方式是一条记录（id、展示名、字段列表、必填标志），例如 `deliver_to_desk` 需要工位/房间号与取餐/送达时间字段，`pickup` 不需要；别的店可以只开到店自取，或开堂食、外卖。选项模型同理：选项是商品数据（选项组、选项、价格增量），不是写死的温度/甜度/冰量。
- 换店 = 换一套 `settings` + 一套种子菜单 + 一个域名，代码、表结构、路由一张都不用改；这就是本框架“复用”的含义。
- 防泄漏：CI 加一条检查，`core/` 与 `adapters/` 里不出现 DAC 字样（店名、口号、地址、FlareDrive 账号与前缀、PR 等）；部署相关的具体值只留在 `examples/dac/`。另加第二个非咖啡店示例，避免框架长成“咖啡店专用”。

### 2.3 存储：StorageProvider 接口，R2 是默认，FlareDrive 是 DAC 的适配器

```ts
// core/storage.ts —— 框架只认这个接口，不认具体后端
// v0.3 修正：R2 绑定做不出 presigned URL，所以 getUrl 改为流式读取
interface StorageProvider {
  put(key: string, blob: Blob, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: ReadableStream; contentType: string; contentLength: number }>;
  delete(key: string): Promise<void>;
}
```

| 实现 | 适用 | 配置 |
|---|---|---|
| `R2Storage`（默认） | 新店、没有现成存储的店主 | Worker 绑定一个 R2 桶即可，零额外账号；`/assets/*` 经 Worker 流式代理返回，key 用内容哈希、不可变 |
| `FlareDriveStorage` | DAC 参考部署；已有 FlareDrive 的店主 | `STORAGE_PROVIDER=flaredrive`，另配 `FLAREDRIVE_BASE_URL`、`FLAREDRIVE_ACCOUNT`、`FLAREDRIVE_TOKEN`（Worker Secret）、`FLAREDRIVE_PREFIX`；服务端签名读图 |

FlareDrive 适配器的要点（按 FlareDrive 现有行为设计，不是新造协议）：

- FlareDrive 匿名写和私有 `/raw/` 直接读是被禁的，读图要走服务端签名的 `/raw/` URL；缩略图用**按文件**的 thumbToken（`f = 精确 key`），不要用只含目录前缀的 rawToken 去拼商品图；不要用长效或目录级 token 做重定向。
- 上传路径按店隔离：DAC 用已有专用账号（权限范围仅顶层 `openclaw/`），前缀建议 `openclaw/dac-shop/products/`；别的店自托管自己的 FlareDrive 时换自己的账号与前缀，不要共用 Chao 的账号。写 token 只限该前缀。
- 商品图替换后旧链接要失效：FlareDrive 的 share etag 机制是“文件替换后旧链接 404”，适配器在替换图片时按此行为处理，不要自己再叠一层缓存；`/assets/*` 的 Cache-Control 要与签名 URL 的过期时间对齐。
- 目录写权限是显式配置的：FlareDrive 里账号需要该目录的写权限才可上传，后台 401 时先查 D1 里的权限条目，不要在适配器里绕过。
- FlareDrive 挂了只降级图片：菜单文字、价格、售罄状态都在 D1，`/assets/*` 失败时点单页显示占位图，下单不受影响；不要把图片可用性做成下单的前置条件。
- 上传校验：大小与类型白名单，拒绝 SVG；永不记录 query string；只接受配置前缀下的 key。
- `dac init` 要问存储选择：默认 R2；选 FlareDrive 时向导只收 base URL、账号、token、前缀四项，token 进 Worker Secret，不写进任何文档或种子数据。

`products` 表里的图片字段是存储无关的 `image_key`（R2 与 FlareDrive 共用同一字段，见 §6）。

### 2.4 价格单位：人民币默认，PR 不考虑（2026-12-01 Chao 定）

- 全部按人民币默认：`price.unit = CNY`，`price.minor_unit = 100`，金额按分存。
- PR（Paper Readings）**目前不考虑**：不做 PR 计价、不做 PR 结算、不做 PR 与人民币的换算。DAC 那 9 款原来标的 13–18 PR，**直接当人民币价格**：13–18 元，即 `price_amount` 为 1300–1800 分。
- 未来虚拟货币只留扩展口：价格单位与 PaymentProvider 接口不排除新单位，但现在不设计代币发行、兑换与结算规则；若未来真要做，先做法务评估（代币券替代人民币的禁令风险）再设计。
- 因此 v0.2 里“PR 是 DAC 内部结算单位”的说法作废；`examples/dac/seed/menu.json` 里的价格就是人民币价。

### 2.5 中国可达性与 ICP（2026-12-01 Chao 定：目前不能备 ICP）

- 目前**不能备 ICP**：L3（微信支付 JSAPI / 支付宝当面付 / H5 支付）标为“未设计”，不是“认证后解锁”——H5 支付需要 ICP 备案域名，JSAPI 需要认证主体与新账号，身份迁移另议。
- 域名在中国微信内能不能打开、回调延迟多少，**M1 之前先做一日 spike**：从中国实测微信回调到 Worker 的延迟、链接在微信内打开情况、所选域名的可达性；spike 不通过不进 M1。
- 承诺口径收窄（见 §10.1）：“30 分钟部署”只承诺“已有 Cloudflare 账号与域名时 30 分钟出一个网页点单站”，微信、AI、图片是后续可选步骤。

---

## 3. 模块划分

```
dac-shop/
  core/                        # 领域逻辑（纯 TS，零平台 API，可单测）
    order/                     #   订单状态机：created → preparing → ready → completed / cancelled
    menu/                      #   菜单与售罄（含选项模型，数据化）
    identity/                  #   混合身份：匿名（取餐号 + 查单 token）/ token 绑定
    answers/                   #   长答生成与交付（Queues 驱动，见 §4.2）
    storage.ts                 #   StorageProvider 接口（§2.3，流式读取）
    brand.ts                   #   品牌模板渲染（§2.2，占位符替换）
  adapters/
    wechat-mp/                 # 公众号渠道：验签、安全模式加解密、被动回复
    web/                       # 点单站 API（HTTP JSON，无 5s 限制）
  ai/
    provider.ts                # OpenAI 兼容端点接口（base_url + key 可配）
    text.ts / vision.ts        # 文本 / 视觉双模型位（v1 只留文本，视觉延期，见 §9.3）
  routes.ts                    # 路由表（见 §5）
  migrations/                  # D1 schema 版本化
  cli/                         # 安装向导（包名见 §10.1）
  examples/dac/                # 参考部署（dogfood 即文档）
    brand.json                 #   DAC 的店名/口号/品牌故事/主题（只属于这家店）
    seed/menu.json             #   DAC 的菜单种子（人民币价，见 §2.4）
  examples/<second-shop>/      # 第二个非咖啡店示例（v0.3 新增要求，防框架长偏）
  docs/
```

---

## 4. 公众号渠道（wechat-mp adapter）

### 4.1 消息处理流水线

```
POST /wechat (XML, 安全模式)
  0. 先校验后写入：验签 → 解密 → AppID 后缀校验 → ToUserName 校验 → 时间戳新鲜度
     全部通过才写任何表；失败一律 4xx，不降级为明文处理
  1. msg_signature 验签        sha1(sort(token, timestamp, nonce, Encrypt))，常数时间比较
  2. AES-256-CBC 解密          用 node:crypto（nodejs_compat，auto-padding 关，自行校验填充）
                              key=Base64Decode(EncodingAESKey+"=")，IV=key[:16]
                              明文 = random(16B)+len(4B, BE)+xml+appid（PKCS#7 按 32 字节块）
                              WebCrypto 只接受 16 字节块填充，17–32 的填充值会失败，故不用 WebCrypto；
                              32 种填充长度全部要测
  3. MsgId 去重                dedup_key NOT NULL（MsgId；事件消息用 FromUserName + CreateTime + 事件 + 事件 key）
                              INSERT OR IGNORE → changes=0 即为重试包
  4. gh_id 来源校验            ToUserName 必须等于配置的原始 ID（防他人消息注入；信任主体仍是签名与 AppID）
  5. 路由：
     - 短指令（菜单/关于/帮助）→ 同步被动回复（<50ms 是目标，实测以 p95 为准，含中国到边缘与 D1 延迟）
     - “点单 / 订单” → 不再聊天里下单，改发订单网址（见 §4.5）
     - 自由文本（长答）→ 写 dedup 行 + answers 行 + Queue 任务，三者在一次 D1 batch 里完成
                        + 立即被动回复占位短文案与提取链接
  6. 回复加密：同构造加密，回包 <Encrypt><MsgSignature><TimeStamp><Nonce>
     重试包不直接回 success：按存储的 dedup 行重建并重新加密同一份回复再回
```

### 4.2 长答「占位取」（v0.3 改写：Queues 替代 waitUntil）

- 被动回复在 5 秒内给出：`"正在为你查阅 ☕ 完整回答稍后点此查看：https://<域名>/a/<id>"`（域名与文案均由 §2.2 的品牌配置渲染）
- `ctx.waitUntil()` **不再作为长答的主路径**：它在响应后 30 秒就被取消，慢模型调用会让答案永远卡在 `pending`，且 catch 可能跑不到。主路径改用 **Cloudflare Queues**：回调里只写任务、立即回占位；Queue 消费者在 15 分钟内调 AI Provider（60 秒超时、两次退避重试、死信路径、一路备用模型），写回 D1。先 inline 试约 3 秒，跑完了直接回正文，跑不完再走 Queue。
- `/a/:id` 页面三态：生成中（自动刷新） / 完成（全文） / 失败（重试按钮；重试只走 POST、仅失败态、每答案有次数上限，否则陌生人能刷爆 AI key）
- 微信超时重试推 3 遍同一消息 → 由 MsgId 去重兜住，不产生重复任务
- Cron 扫尾：超时的 `pending` 行标为 `failed`；`/admin` 状态页可见失败答案

### 4.3 聊天点单的终态（2026-12-01 Chao 定）

- 板上 `server.js` 的聊天点单（`点单 品名 [x数量]`）**后续不再保留**：公众号里点单、查单统一改成**直接发送订单网址**，顾客自己在 H5 里点餐、查看状态。
- 因此 M2 平移的范围缩小：只平移验签、安全模式加解密、去重、短答；点单逻辑、订单文本生成、`orders.jsonl` 读写**不平移**，以 H5 点单站为准。
- “今日订单”指令也不再直接回订单内容，改走 §6 的 `staff_allowlist` + 管理页。

### 4.4 已知边界与校验清单

- 微信被动回复策略若变化（如链接封禁），降级为纯文案 + 引导语。
- 个人订阅号没有客服消息、模板消息、网页授权 OAuth：被动回复是每条消息 5 秒内回一条，不存在“24 小时互动窗口内可主动推”的通道。零 access_token 的代价是：之后什么都推不出去，菜单与欢迎语的设置也必须在不调 API 的前提下完成；`dac init` 不再收集 AppSecret（§12 同步删除）。
- 长答 token 与身份 token 分开（两层，不混成一个），答案 token 72 小时可重复打开，不是一次性；`/a/:id` 的 id 本身就是 128 位随机值，存哈希，不另设第二个标识。
- 校验清单：解密后校验 AppID 后缀；拒绝过期时间戳；拒绝明文模式；GET 的 `signature` 绝不用于 POST；签名比较用常数时间；认证失败回 4xx，认证通过后才可用 200 加兜底回复。

---

## 5. 点单站与路由表

| 路由 | 方法 | 功能 |
|---|---|---|
| `/wechat` | GET/POST | 微信回调（验签/解密/去重/路由） |
| `/` | GET | 点单首页（菜单、售罄置灰、品牌主题，均由 §2.2 配置渲染） |
| `/api/menu` | GET | 菜单 JSON |
| `/api/orders` | POST | 下单（绑定身份或匿名；客户端 UUID 幂等；服务端算价，拒绝过期/售罄购物车） |
| `/o/:token` | GET | 按 128 位查单 token 查单（见 §6.1；取餐号只做展示，不作凭证） |
| `/api/orders/:uuid` | GET | 店主/店员按订单 UUID 查单（需 /admin 会话，不对外） |
| `/b/:code` | GET | 绑定交换：先显示确认页，POST 才消费 code → HttpOnly session → 302 历史页 |
| `/history` | GET | 历史订单（仅品名/状态/时间，无敏感字段） |
| `/a/:id` | GET | 长答页（三态；id 为 128 位随机值） |
| `/admin/*` | * | 店长：菜单 CRUD、售罄、订单推进、日报配置、品牌配置（§2.2）、状态页（§12.1） |
| `/assets/*` | GET | 商品图：经 StorageProvider 流式代理（§2.3），不直接暴露桶，不做目录列表 |
| `/internal/tasks/pending` | GET | v1 延期（见 §9.3）；如保留，需认领租约、结果提交、重试与幂等 |

---

## 6. 数据模型（D1 schema v1，v0.3 按评审重写）

### 6.1 查单凭证（P0-1 修复）

取餐号是当天序号，可被 1、2、3 猜到，**不再作查单凭证**。下单成功返回一个 128 位查单 token（只给下单者看一次），存哈希；顾客凭 `/o/<token>` 查单，token 只含该单的品名与状态，几日后过期。取餐号只做柜台展示。

### 6.2 订单契约（P0-2、P0-3、P1-5 修复）

```sql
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
```

- 取餐号分配：`order_counters` + `UNIQUE(order_date, pickup_no)`，在一次 `D1 batch()` 事务里完成：UUID 不存在才自增计数、插订单、插明细（`UNIQUE(order_uuid, line_no)`）、再查回已存订单；同一 UUID 不同请求体回 409。
- 时间一律整数 epoch；`identities` 与 `bind_codes` 原先的 TEXT 时间字段已改整数。
- 订单状态统一为 `created → preparing → ready → completed / cancelled`，送餐到工位另加 `delivered`；取消人与取消时机在 `order_events` 里留痕。
- 外键、NOT NULL、默认值、枚举 CHECK、`qty > 0` 全部声明；D1 免费档按行读计费，缺索引会烧额度，索引表见上。

### 6.3 履行字段与留存（2026-12-01 Chao 定）

- 送餐到工位是可选的履行接口，不是默认：订单表按**单号**加联系方式，联系方式只为履行收，**送完即清**，不长期留存；工位/房间号、取餐/送达时间放在 `fulfillment_fields` JSON 里。
- 匿名顾客做送餐到工位最少要留什么（姓名/电话/仅工位号）与留多久，由店主在 /admin 的履行配置里定，默认只留到订单完成送餐；留存规则要写进隐私提示模板。
- 高峰自动限单（2026-12-01 Chao 定）：Worker 按 `settings.limits` 自动限流——未完成单数达 `limits.max_open_orders` 或每分钟下单达 `limits.max_orders_per_min` 即暂停接单，回“现在太忙了，稍后再试”；店主可在 /admin 手动开关；营业时间外或店主关闭时同样暂停接单。

### 6.4 绑定与会话（P1-4 修复）

- `/b/:code` 的 GET 只显示确认页，**POST 才消费**：`UPDATE … WHERE used=0 AND expires_at>? RETURNING`，原子抢占；链接预览/爬虫扫到也不会烧掉 code。
- code 与 session 只存哈希；`sessions` 表有过期与吊销；`Referrer-Policy: no-referrer`；转发出去的链接不会把别人的浏览器绑到发件人的身份上。
- openid 一律用带密钥的 HMAC 存，含 `staff_allowlist`、`answers`、`ai_tasks`；裸哈希与“可哈希”不够。

---

## 7. 身份体系（混合模型）

```
公众号长答/下单链接 → /b/<code>（10 分钟、单次、即焚）
  → 确认页 POST 消费 → 换 HttpOnly session cookie → 绑 identity → /history 可查
直接进站 / 分享链接 → 匿名下单 → 凭 /o/<token> 查单（取餐号只做展示）
```

- **威胁建模**：历史页只含品名/状态/时间 → 绑定码泄露窗口 10 分钟、session 泄露仅漏订单，无支付与个人信息可漏；查单 token 128 位、几日过期，猜不到。
- 回头客有历史，新客零门槛，两条路径互不干扰。
- 匿名订单防刷：每设备/每身份的未付订单数设上限，单品数量设上限，异常单需店主确认，另有暂停开关；验证码如要用，先在中国实测再上。

---

## 8. 支付阶梯（PaymentProvider 接口预留，实现按级解锁）

| 级别 | 形态 | 前置条件 | 状态 |
|---|---|---|---|
| L1 | 到店付（订单 + 取餐号，柜台结算） | 营业与食品经营许可、隐私提示（“零合规负担”说法作废，见下） | **首发** |
| L2 | 商户收款码 + 店长确认（半自动对账） | 商户收款码（不是个人静态码） | 备用，按需开启 |
| L3 | 微信支付 JSAPI / 支付宝当面付 | 认证主体 + 商户号 + ICP 备案域名 | **未设计**（目前不能备 ICP，见 §2.5） |

- L1 不是“零合规负担”：开店仍需营业执照、食品经营许可与隐私提示，框架只解决软件部分。
- L2 按银发〔2021〕259 号改写：个人静态码不得用于远程收款，营业用商户码；店长只按商户 App 里的收款记录确认，**不认截图**；展示金额与取餐号；谁确认的要审计；每日对账；退款有流程；张贴的收款码要防贴纸调换。
- 接口形状进 schema（`orders.pay_level` / `pay_status` 字段 + Provider 接口），实现只有 L1；`pay_status` 取值统一为 `unpaid / claimed / confirmed / refunded`。
- **框架永不接触资金**：文档明确"支付请使用你自己的商户资质"。
- Stripe 属国际线（需境外主体），不在境内路径上，接口不排除。

---

## 9. AI 赋能

Provider 接口：OpenAI 兼容端点（`base_url` + `key` 可配），文本 / 视觉双模型位。默认 DeepSeek，可换 GLM / Qwen / 自建网关。文本与视觉的模型 ID、base URL、key **分开配、分开冒烟测试**；DeepSeek 已下线实验性 vision ID，视觉要配现行模型并按 schema 校验输出。AI 系统提示词用 §2.2 的品牌模板渲染（`{{brand_name}}`、`{{menu}}`），不写死店名。

| 场景 | 触发 | 实现 |
|---|---|---|
| AI 客服（长答） | 公众号自由文本 | Queue → Provider → D1 → /a/ 页（见 §4.2） |
| 菜单上架助手 | /admin 拍照上传 | 视觉模型 → 品名/描述/价格建议 → 店主确认 → StorageProvider（§2.3） |
| 经营日报 | CF Cron 每日 | D1 聚合昨日销量 → AI 措辞 → 企业微信群 webhook 推老板 |
| 备货预测 | 日报内附带 | 近 7 天同类日销量 SQL 统计 + AI 解读（叫“粗略提示”，不叫预测） |
| 多语言菜单 | /admin 一键 | 文本模型翻译 name/description（留学生场景） |
| 常客偏好 | 历史订单累积 | （远期）AI 生成取餐提示 |

### 9.1 失败与安全（P1-10 收进）

- 日报：每次运行记 `report_runs`（按店所在日期主键），重跑不重复发；Cron 是 UTC，按店时区换算；只看 HTTP 状态不够，要查企微 `errcode`，失败重试、超长截断、失败在 /admin 可见。
- 数字由 SQL 出，AI 只加评语；AI 失败只发数字；哪些状态算销售额要事先定义。
- 成本与安全：每发送者与每日上限、输入输出上限、一键停用开关；AI 输出要按中国 AI 标识规定（2025 年 9 月起施行）标注；注册义务与微信自动化规则要核查；模型绝不凭空报价格或库存，一律查 D1。
- 隐私：告知用户问题会发给第三方；`wx_messages.content`、answers、任务按计划清理；脱敏规则要写明。

### 9.2 新单提醒（P0-8 收进）

- 每单新单写 `order_alert_outbox`，带重试推企微群；`/admin` 5–10 秒刷新、有声、未确认单高亮；顾客的订单页轮询状态；营业时间外或店主关闭时暂停接单（见 §6.3）。

### 9.3 v1 延期清单（P1-11 收进）

以下不在 v1：板子轮询 `ai_tasks` / `/internal`（长答已改 Queues，板子任务入口先删）、备货预测（日报里只留 7 天粗略提示）、多语言菜单、视觉上架、店员角色细分、FlareDrive 缩略图。延期项不进 v1 的表与路由，留到 v2 再议；如保留 `/internal`，需认领租约、结果提交、重试与幂等，且 HMAC 与共享请求头的鉴权方式二选一、只留一种。

---

## 10. 部署与运维

### 10.1 Onboarding（框架的成败点）

```bash
npx @marktube/create-dac-shop
# 包名说明：`npx dac` 在 npm 上已被他人占用（Dynamic Assets Compiler，0.11.2），
# 用带 scope 的名字，避免向导在装机时拉到第三方代码；版本在文档里 pin 死。
# 交互向导：
#  1. Cloudflare API Token（自动建 D1/R2/Worker/绑定域名；文档列出精确的 token scopes）
#  2. 店名/品牌/域名/价格单位/取餐方式/时区（写入 settings，不是写进代码；见 §2.2）
#  3. 存储选择：R2 直连（默认）或 FlareDrive（base URL + 账号 + token + 前缀，见 §2.3）
#  4. 公众号 AppID/EncodingAESKey（不再收 AppSecret，见 §2.1；或引导申请）
#  5. AI Provider 端点与 Key（文本/视觉分两个字段）
#  → 输出：需要粘贴到公众号后台的 回调URL/Token/AESKey 三件套（secret 只打印一次）
#  → 生成 secrets、跑 migrations、部署、冒烟自检
#  → 另有 resume / doctor / upgrade / backup / rollback 命令
```

- 承诺口径：**“已有 Cloudflare 账号与域名时，30 分钟出一个网页点单站”**；微信、AI、图片是后续可选步骤。不要承诺陌生人 30 分钟全套跑通。
- 终极形态：店主把文档丢给任意 AI Agent，由 Agent 代跑安装向导——但**不要把 secret 粘贴给 AI Agent**，文档要明说这一点。
- 文档：带截图的中文文档，找两名非程序员实测部署。

### 10.2 网络场景说明（文档内置）

- 校园网/企业网**低端口阻断**（0-1024 入站封禁）→ 80/443 直连方案天然不可行，必须边缘化——框架默认即如此，无需用户踩坑
- 家庭宽带无公网 IP → 同上，边缘方案天然免疫
- DNS 污染高发环境（vercel.app 等被污染域名不可达）→ 选域名时提供可达性自检脚本

### 10.3 本地设备（可选件）

- 角色：开发环境、重任务算力（图片生产/周报构建）、店内显示屏
- 接入方式：**纯出站轮询** `/internal/*`（HMAC 签名），无入站、无 tunnel 依赖；v1 延期，见 §9.3
- 不在线时的降级：边缘功能完整，仅重任务延迟

---

## 11. 与现有项目的集成：qidi-coffee-order（已实测，结论已填）

> 实测：2026-11-30 20:11，浏览器只读巡查 `https://qidi-coffee-order.vercel.app/`，未下单、未登录、未提交表单。源码仓库未提供，以下结论只针对**线上已部署的站**，不是对其源码的判断；源码到位后按 §11.1 的维度再补一行。

### 11.1 实测结果：它是什么

- **只有一页**：`/` 与 `/index.html` 是同一页，标题“启迪第一深情咖啡馆｜正式品牌官网”，自称“官网 V4 Final”；`/admin`、`/login`、`/menu`、`/order`、`/cart`、`/checkout`、`/orders`、`/api/orders`、`/robots.txt`、`/sitemap.xml` 全部返回 Vercel 404（`DEPLOYMENT_NOT_FOUND`），不是 SPA 回退。
- **静态部署**：Vercel 静态单页，未识别出框架、数据库或 API 端点；菜单与价格是页面自带的数据，不是接口返回的。
- **菜单（9 款，4 个系列；原标 PR，现按人民币计价，见 §2.4）**：瑰夏研究所 4 款（浅烘瑰夏气泡冰美式 18 元、中烘瑰夏 Dirty 17 元、瑰夏村庄拿铁 16 元、白花柑橘瑰夏拿铁 18 元）、茶味奶咖系列 1 款（茶颜悦色联名限定款 16 元）、灵感联名系列 2 款（蓝瓶子灵感拿铁 18 元、% 联名拿铁 18 元）、果味变量系列 2 款（橙 C 美式 13 元、香蕉拿铁 14 元）。每款可选温度、数量 1–4 杯、甜度、冰量、单品备注，有“加入点单”按钮。
- **点单（页内表单，无后端提交）**：称呼、联系方式（微信/电话，选填）、取餐方式（到店自取 / 送餐到工位）、取餐/送达时间、工位/房间号（送餐用）、整单备注；按钮是提交订单 / 生成订单文本 / 复制订单文本，订单文本显示在页内框里（“订单文本会显示在这里”），由顾客把文本发给店员处理。浏览器工具未直接看到网络请求与 localStorage，以上“无服务端提交”是据 UI 与 `/api/orders` 404 推断的，不是直接抓包结论。
- **明确没有的东西**：取餐号、按取餐号查单、订单状态页、登录、/admin 管理页、支付方式——页内搜“取餐号 / 支付 / 登录 / 管理”均无命中；页脚只有一句标语，无联系方式与外链。
- **品牌与地点（属于 DAC 这家店，不是框架）**：启迪第一深情咖啡馆，启迪科技大厦 16 楼，科研人的第三空间；品牌符号是菠萝 × 风筝（菠萝果纹、风筝轮廓、书本/曲线/节点），口号“粗砺的甜，有牵引的探索。”“显著提神，P < 0.01”。

### 11.2 覆盖度对照（对照 §5 路由表与 §6 schema）

| 框架模块 | qidi 站现状 | 结论 |
|---|---|---|
| 商家展示（`/`、品牌页） | 有，且是该站最强的部分：品牌故事、海报、4 个系列 | 可用，见 §11.3 |
| 菜单（`/api/menu`、products 表） | 有，9 款 + 选项模型（温度/甜度/冰量/数量/备注） | 可用，作种子数据 |
| 点单（`/api/orders` POST） | 只有页内表单 + 生成订单文本，无服务端提交 | 交互可用，后端缺失 |
| 购物车 | 有，页内面板（空态“购物车还是空的。先加入一杯吧。”） | 可用，作 web adapter 参考 |
| 取餐号 / 查单（`/o/:token`） | 无 | 缺失，由框架补 |
| 订单管理 / /admin | 无 | 缺失，由框架补 |
| 身份（匿名 + token 绑定） | 无 | 缺失，由框架补 |
| 支付（L1–L3） | 无；原价是 PR，现按人民币计价（§2.4） | 缺失；L3 未设计 |
| 公众号渠道（/wechat） | 无 | 缺失，由框架补 |
| AI（长答/日报/上架助手） | 无 | 缺失，由框架补 |

### 11.3 三条路线的裁决

| 路线 | 裁决 | 理由 |
|---|---|---|
| 双云拼图（该站留 Vercel 当点单站，Worker 只做公众号侧） | ❌ 否决 | 该站没有后端状态可同步，双云只会多出两套状态与一致性对齐，收益为零 |
| OpenNext 搬家（@opennextjs/cloudflare 上 Workers） | ❌ 否决 | 实测是静态单页，未识别出 Next.js 应用，没有可搬的 Next.js 代码；OpenNext 适配层是无的放矢 |
| 借鉴重写（只取交互设计与领域模型，按本方案重写 web adapter） | ✅ 采用 | 该站的核心价值在交互设计与品牌内容，不在代码资产 |

**集成做法（按路线三，五步，源码到位前也可先做前三步）：**

1. **菜单种子**：9 款饮品 + 4 个系列 + 选项模型（温度/数量 1–4/甜度/冰量/单品备注）抽成 `examples/dac/seed/menu.json`，价格按人民币存（13–18 元，即 1300–1800 分，见 §2.4）；不要把 PR 写进核心当默认单位。
2. **品牌内容**：菠萝 × 风筝品牌故事、四张海报文案、口号、地址“启迪科技大厦 16 楼”全部进 `examples/dac/brand.json`，只属于 DAC 这家店，不进框架正文与核心代码。
3. **取餐方式配置化**：到店自取 / 送餐到工位（含工位/房间号、取餐/送达时间字段）抽成 `fulfillment.modes` 配置（见 §2.2），别的店只开到店自取时这些字段不出现。
4. **提交链路替换**：点单页的“生成订单文本 / 复制订单文本”降级为兜底，主链路改成 POST `/api/orders` → 返回取餐号与查单 token → 凭 `/o/<token>` 查单；购物车面板与每杯选项 UI 可直接作 web adapter 的参考实现。
5. **源码到位后补一行**：仓库地址、技术栈、License、数据存储方式四项写进本节；**License 未知**：线上站未展示 License，在未获作者许可前不得 fork 其代码，只能借鉴交互设计与（经作者同意的）菜单数据；若作者另有许可，按许可执行。**内容导入的前提**：菜单、文案、海报、图片的书面许可，第三方联名款（茶颜悦色、蓝瓶子、%）的许可或改名，系列与选项 schema、字段校验、闭店时间与售罄行为、Vercel 旧址重定向、切流日期、移动端一致性检查，全部作为 M4 的验收项；步骤 1–3 的内容导入在许可到位前视为阻塞。

---

## 12. 安全与隐私

- **Secrets**：EncodingAESKey / AI key / FlareDrive token 全部走 Worker Secrets，不落代码与前端；**AppSecret 不再收集**（零 access_token，见 §2.1）
- **数据最小化**：openid 一律 HMAC 存储；历史页无 PII；订单以查单 token 为匿名凭证，取餐号只做展示
- **来源校验**：gh_id 比对 + 双重验签（GET signature / POST msg_signature）+ AppID 后缀校验 + 时间戳新鲜度 + 常数时间比较
- **去重防刷**：MsgId 去重 + 每来源限频（60 req/min/IP 起步）+ 每设备/身份未付单上限 + 数量上限 + 暂停开关
- **/admin 鉴权**：`dac init` 生成高熵店主口令，换可吊销、可过期的 `HttpOnly; Secure; SameSite` 会话；CSRF 检查、登录限频、CLI 重置；店员凭公众号指令拿一次性 staff code 加入；所有 /admin 路由默认拒绝
- **失败开放原则的反面**：任何解析/解密失败一律 4xx，绝不降级为明文处理
- **存储鉴权**：FlareDrive 适配器只用签名 URL 读图，不把桶 / 账号权限暴露给前端；`/assets/*` 不做目录列表；上传校验大小与类型，拒绝 SVG
- **日志**：OpenID、token、消息正文脱敏后才记

### 12.1 可观测性（/admin 状态页）

一页可见：最近一次回调、最近一次提醒、最近一次日报、失败答案、图片后端健康；失败要可见，不要只记日志。

---

## 13. 路线图（v0.3 重排：先做店内闭环，再切微信回调）

| 里程碑 | 内容 | 验收标准 |
|---|---|---|
| M0 | 中国 spike（一日）：微信回调到 Worker 的延迟、链接在微信内打开、所选域名可达性 | 报告在案，不通过不进 M1 |
| M1 | repo 骨架 + D1 schema v1 + core（订单状态机/菜单/身份）+ 冒烟夹具（脱敏输入输出） | 单测通过 |
| M2 | web 站 v1（菜单/下单/查单/历史）+ qidi 菜单种子与品牌内容导入（§11.3 步骤 1–3，许可到位后） | 手机全流程 |
| M3 | /admin v0（菜单 CRUD/售罄/订单推进/品牌配置）+ 鉴权 + 新单提醒 + 状态页 | 店主日常操作免登录数据库 |
| M4 | wechat-mp 适配器（验签/解密/去重/短答；点单改发订单网址，见 §4.3），在独立回调上测试 | 冒烟对比：新旧双跑同输入同输出 |
| M5 | 切回调 URL 至 Worker（带书面回滚方案） | 真机点单全流程 |
| M6 | AI 长答（Queues + /a/ 三态） | 真机问答 |
| M7 | 经营日报（Cron + 企微群） | 连续 3 天自动推送 |
| M8 | 安装向导 + 文档 + examples/dac（含 StorageProvider 选择，§2.3）+ 第二个非咖啡店示例 | 陌生人在无协助下 30 分钟完成网页点单站（见 §10.1） |
| M9 | 开源发布（License/docs/版本 v0.1）+ CONTRIBUTING / SECURITY / 隐私提示模板 / 资产许可 | — |

---

## 14. 决策记录

### 14.1 已锁定

| # | 决策 | 依据 |
|---|---|---|
| D1 | 长答走链接模式（占位取），不走客服消息 | 零 access_token → 零 IP 白名单依赖 → 自托管零摩擦 |
| D2 | 板子退出关键路径 | 消除本地单点；边缘永远在线 |
| D3 | 混合身份：匿名（取餐号 + 查单 token）+ token 绑定（历史） | 回头客有历史、新客零门槛；泄露面分析通过 |
| D4 | 支付 L1 起步、L2 备用、L3 未设计 | 零合规负担起步是错的，L1 仍需许可；L3 目前不能备 ICP |
| D5 | 微信安全模式（加密收发） | 官方推荐；已实测通过 |
| D6 | 历史页数据最小化 | 隐私即架构 |
| D7 | 品牌与店标识全部配置化 | 换店只换配置；核心不含任何一家店的标识 |
| D8 | 存储抽象 StorageProvider，默认 R2，DAC 用 FlareDrive 适配器 | DAC 已有 FlareDrive，不另建桶、不重复存图 |
| D9 | qidi 站集成走“借鉴重写”路线 | 实测为静态单页，无后端可搬；价值在交互与品牌内容 |
| D10 | 价格单位人民币默认，PR 不考虑（2026-12-01） | Chao 定；DAC 9 款原 PR 数直接当人民币价 |
| D11 | 聊天点单改为发订单网址（2026-12-01） | Chao 定；M2 平移范围缩小 |
| D12 | 高峰自动限单（2026-12-01） | Chao 定；settings.limits + 店主手动开关 |
| D13 | 长答改 Queues，不用 waitUntil 主路径（评审 P0-5） | waitUntil 响应后 30 秒取消 |
| D14 | /admin 用高熵口令 + 会话（评审 P0-7） | token 链接会在聊天记录里泄露 |
| D15 | 安装包名带 scope（评审 P0-10） | `npx dac` 已被占用 |

### 14.2 待定

| # | 事项 | 候选 / 倾向 |
|---|---|---|
| Q1 | License | Apache-2.0（已定，见 §15；LICENSE 文件已有） |
| Q2 | 仓库名 | dac-shop（已建：https://github.com/marktube/dac-shop） |
| Q3 | /admin 鉴权 | 已定：高熵口令 + 会话（D14） |
| Q4 | 去重存储 | 已定：D1 |
| Q5 | AI provider 配置粒度 | 已定：文本/视觉分离 |
| Q6 | 点单站子域 vs 路径 | 已定：同域路径（一个域名、一套 cookie，见评审 P2-3） |
| Q7 | qidi 站源码与 License | 源码仓库地址、技术栈、License 待作者提供；未获许可前不 fork 代码（见 §11.3） |
| Q8 | 限单阈值 | `limits.max_open_orders` / `limits.max_orders_per_min` 的默认值，待店主按高峰实测定 |
| Q9 | 送餐到工位的最少信息 | 姓名/电话/仅工位号三选一，待店主定（见 §6.3） |

### 14.3 风险登记

| 风险 | 影响 | 缓解 |
|---|---|---|
| 微信被动回复策略变化（链接限制等） | 占位取链路 | 降级为纯文案引导；关注平台公告 |
| 校园网出口 IP 漂移 | API 白名单失效（若用微信 API） | 当前设计零依赖；若未来需要，板子可作 API 代理 |
| CF 免费额度 | 高流量店超限 | 量级评估：10 万 req/天远超咖啡厅；付费档 $5/月；D1 行读缺索引会烧额度，见 §6.2 |
| AI 生成失败/超时 | 长答体验 | Queues + 重试 + 死信 + /a/ 页三态 + 重试按钮；占位回复不阻塞 |
| DNS 污染环境 | 用户/店主不可达 | 域名自检脚本入 onboarding；避免污染名单域名 |
| FlareDrive 不可用 | 商品图不可见 | 图片降级为占位图，下单不受影响（见 §2.3） |
| qidi 站 License 未知 | 误 fork 他人代码 | 未获许可前只借鉴交互设计，代码不 fork（见 §11.3） |
| 不能备 ICP | L3 支付与部分域名方案不可行 | L3 标未设计；先做 M0 中国 spike |

---

## 15. 与现状的关系

- 现有板上 `wxbot/server.js`（Node webhook）为 **M4 的平移源（范围缩小，见 §4.3）**：安全模式加解密、指令路由均已在生产验证（2026-11-30 真机跑通），点单逻辑不平移，以 H5 点单站为准
- 现有凭据（`~/.dsh/.credentials.yaml`）在 M5 后迁移为 Worker Secrets；AppSecret 不再需要
- 现有域名 `wx.liuyc.dpdns.org` 继续作为回调入口（Worker route 与 tunnel hostname 的分配在 M5 一并调整）
- 现有 FlareDrive（`flaredrive.liuyc.uk`）为 **DAC 参考部署的存储后端**（§2.3），不是框架的默认后端；新店默认用 R2 桶绑定
- 仓库：https://github.com/marktube/dac-shop（LICENSE 为 Apache-2.0，README.md 为英文版设计，README_CN.md 为中文原版）

---

## 变更记录

- **v0.3（2026-12-01）**：Claude 评审后的修复版。P0 全收：① 查单改 128 位 token（§6.1）；② 订单契约补齐履行、选项快照、服务端算价（§6.2）；③ 取餐号用 D1 batch + 计数表 + 时区 + 请求哈希 409（§6.2）；④ 去重改 dedup_key + 一次 batch 写 dedup/答案/任务 + 重试重建回复（§4.1）；⑤ 长答改 Queues，waitUntil 只作 3 秒 inline 尝试（§4.2）；⑥ answers 表 body 可空、id 即 128 位 token、加 failed 态、重试 POST 限次（§6.2）；⑦ /admin 改高熵口令 + 会话 + CSRF + 限频 + CLI 重置（§12）；⑧ 新单提醒走 outbox + /admin 刷新（§9.2）；⑨ 路线图重排，先做店内闭环再切微信回调，加 M0 中国 spike（§13）；⑩ 安装包名改带 scope（§10.1）。P1 收进：WebCrypto 填充改 node:crypto（§4.1）；回调校验清单（§4.4）；AppSecret 不再收（§2.1）；绑定会话表与原子消费（§6.4）；索引与外键/CHECK（§6.2）；匿名防刷（§7）；存储改流式代理（§2.3）；L2 改商户收款码、L3 未设计（§8）；AI/日报失败处理（§9.1）；v1 延期清单（§9.3）；配置化防泄漏与第二示例（§2.2）；qidi 许可与验收项（§11.3）；30 分钟承诺收窄（§10.1）。Chao 五答收进：PR 不考虑、全人民币、9 款原 PR 数直接当人民币价（§2.4）；不能备 ICP（§2.5）；高峰自动限单（§6.3）；送餐到工位保留、联系方式送完即清（§6.3）；聊天点单改发订单网址（§4.3）。另：Q1–Q6 全部关闭（§14.2），License 为 Apache-2.0，仓库名 dac-shop，点单站同域路径。
- **v0.2（2026-11-30 晚）**：品牌与店标识全部配置化；存储改为 StorageProvider 接口；qidi 集成评估由“待补”改为已实测结论；D1 schema 与同日评审稿对齐；删 iLink 24h 窗口错误说法；/admin 鉴权改回待定；路由表补 `/internal/tasks/pending`。
- **v0.1（2026-11-30）**：初稿。

*本文档由 DAC 项目讨论演化而来，覆盖 2026-11-29 ~ 12-01 全部设计决策。变更请追加 Decision Record 条目，不要改写历史。*
