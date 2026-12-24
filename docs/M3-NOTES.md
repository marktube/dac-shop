# M3 交付说明（DESIGN.md v0.3 §13 的 M3）

> README.md / README_CN.md 未动 —— 那是设计文档。
> 本文件只说明 M3 /admin v0 交付了什么、没交付什么、以及部署后要做的三步。

## 交付了什么

| 文件 | 内容 |
|---|---|
| `adapters/web/auth.ts` | 会话/CSRF/限频/口令校验：128 位 session token（只存 SHA-256 哈希）、CSRF 由 session token 派生（`SHA-256(token + ":csrf")`，无需额外列）、登录按 IP 限频（5 次 / 15 分钟，per-isolate 内存）、口令校验为加盐 SHA-256 + 常数时间比较 |
| `adapters/web/admin.ts` | /admin 路由与 API：登录/登出、订单列表与详情、状态推进、售罄开关、菜单 CRUD、设置（限单 + 暂停接单）、店员加入码签发、提醒推送触发；全部默认拒绝，未登录 HTML 302 到登录页、API 回 401；店员只能看订单与推进状态 |
| `adapters/web/admin-render.ts` | 管理页服务端 HTML：订单列表（待确认高亮 + 7 秒轮询 + 新单蜂鸣）、订单详情（含姓名/联系方式/工位号/时间线，仅管理页可见）、菜单管理（售罄开关 + JSON 选项组编辑）、设置页、状态页、登录页、店员加入页 |
| `adapters/notify/wecom.ts` | 企微群提醒：`sendWecomText`（查 `errcode` 不只看 HTTP）+ `deliverPendingAlerts`（逐条发 outbox，成功标 sent、失败留 pending 待重试）；提醒文本只有取餐号、品名、合计、取餐方式、工位号、称呼与备注，**不含电话/联系方式与 token** |
| `adapters/web/db.ts` | ShopDb 扩展（两实现同语义）：订单列表/事件/状态推进、商品售罄与 upsert、settings upsert、sessions/bind_codes/identities、outbox 读写、状态页计数；MemoryShopDb 同步补齐（含 createOrder 写 outbox 行与事件） |
| `adapters/web/config.ts` + `handlers.ts` | `shop.paused` 暂停接单开关：开时新单回 429 `SHOP_PAUSED`；管理页可切换 |
| `adapters/web/render.ts` | `pageShell` 导出，供管理页复用同一页面骨架 |
| `src/index.ts` + `src/version.ts` | 入口按路径分流（/admin* 与 /api/admin* 走 admin handler，其余走 web handler）；`APP_VERSION` 常量（默认 `"dev"`，发布时改），状态页显示 |
| `scripts/gen-admin-passphrase.mjs` | 生成店主口令 + 盐 + 加盐哈希，只打印一次，不写盘、不进仓库（见下“部署后三步”） |
| `test/helpers.ts` + `test/m3.test.ts` | 共享的 node:sqlite D1  harness + 16 个 M3 测试（见“测试”） |
| `package.json` | 描述改为 M3；新增 `admin:passphrase` 脚本 |

## 鉴权设计（§12 / P0-7，按 v0.3 定稿）

- **口令只存加盐哈希**：`ADMIN_PASSPHRASE_HASH = SHA-256(salt + ":" + passphrase)`，
  `ADMIN_PASSPHRASE_SALT` 为随机盐；两个值都是 Worker Secret，口令本身除打印
  出来的那一次外不存在于任何地方。未配置任一 Secret 时登录页显示“尚未配置”，
  POST 登录回 503，管理页全部拒绝——默认关闭，不降级。
- **会话**：登录成功建 `sessions` 行（id 存 token 的 SHA-256 哈希，role owner，
  12 小时过期，revoked 标志）；Cookie 为 `__Host-admin_session=<token>; HttpOnly;
  Secure; SameSite=Lax; Path=/; Max-Age=43200`。登出即吊销行并清 Cookie。
- **CSRF**：登录后所有 POST（表单除外——登录/加入本身无已认证状态可保护，
  但有 IP 限频）都要 `x-csrf-token` 头或 `_csrf` 字段，值为
  `SHA-256(session_token + ":csrf")`，服务端用同一派生值常数时间比较。
- **限频**：登录与店员加入各按 IP 记失败次数，5 次 / 15 分钟后回 429。
  计数在 Worker 内存里（per-isolate，尽力而为）；高熵口令本身是主防线。
- **店员**：店主在管理页签发 8 位一次性码（`POST /api/admin/staff-codes`，
  响应里只显示一次；库里只存码的哈希 + 10 分钟过期 + used 标志），店员在
  `/staff/join` 输入码（2026-12-04 前是 `/admin/staff/join`，现 302 到
  `/staff/join`），原子消费（`UPDATE … WHERE used = 0 AND
  expires_at > now`，改动 1 行才算成功）后建 staff 会话。店员只能看订单
  列表/详情与推进状态，进菜单/设置/状态页与签发加入码一律 403。店员
  工作区在 `/staff`（见 STAFF-MODE-NOTES.md 的 staff-path 一节）。
  店员角色不做更细的区分（§9.3 延期项）。

## 新单提醒（§9.2）

- M2 下单时已写 `order_alert_outbox` 行（channel wecom，pending）；M3 接上
  发送：`POST /api/admin/alerts/deliver`（店主 + CSRF）逐条发；管理页轮询
  脚本每 60 秒最多调一次该接口；新单同时在管理页列表里高亮“待确认”并蜂鸣。
- 企微 webhook 未配时 outbox 行保持 pending，`deliver` 回 `skipped:
  "no-webhook"`，管理页轮询就是提醒链路；状态页明示“未配置”。
- **Cron 扫尾本次未做**（见“没交付什么”）：v1 的重试靠管理页轮询触发，
  店主不打开管理页时 pending 行会一直等着；M7 日报接 Cron 时一并补扫尾。
- 蜂鸣用 WebAudio，首次点击/输入后解锁（浏览器自动播放策略）；7 秒轮询，
  10 秒内无交互才自动刷新页面，否则只显示横幅。

## 状态页（§12.1）

`/admin/status` 一页可见：版本、店铺日期、今日订单分状态、商品在售数、
提醒待发送/失败数、企微是否配置、失败 AI 答案数、最近一次微信回调
（M4 前恒为“暂无”）、最近一次日报（M7 前恒为“暂无”）。只含计数，
不含 token、联系方式、openid 与消息正文。

## Schema 决策：没有 0003

M3 不需要新迁移：口令哈希/盐在 env，会话/绑定码/身份沿用 0001 的
`sessions` / `bind_codes` / `identities` 表，暂停开关与限单是 `settings`
表的 key（`shop.paused`、`limits.*`），提醒沿用 0001 的
`order_alert_outbox`。`npm run db:check` 仍只校验 0001+0002。

## 部署后要做的三步（需 owner 操作）

```bash
# 1. 生成口令（只打印一次；口令进密码管理器，两个值设为 Secret）
npm run admin:passphrase
wrangler secret put ADMIN_PASSPHRASE_HASH   # 粘贴打印的 HASH
wrangler secret put ADMIN_PASSPHRASE_SALT   # 粘贴打印的 SALT

# 2. 可选：企微群提醒（不配也能用，提醒只走管理页轮询）
wrangler secret put WECOM_WEBHOOK_URL       # 粘贴企微群机器人 webhook 全址

# 3. 推 main，Workers Builds 自动部署；然后打开 https://dac.liuyc.uk/admin 登录
git push origin HEAD:main
```

轮换口令：重跑 `npm run admin:passphrase`，替换两个 Secret，再跑下面这一条
SQL——它把口令代数（`admin.passphrase_generation`）加一并吊销店主会话
（2026-12-24 审计）：登录时会话插入绑定读到的代数，轮换前已验证旧口令、
还在途中的登录请求会因代数变化插入失败，不会在吊销之后再拿到新会话。

```bash
wrangler d1 execute dac-shop --remote --command "INSERT INTO settings (key, value, version) VALUES ('admin.passphrase_generation', '1', 1) ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(settings.value AS INTEGER) + 1 AS TEXT); UPDATE sessions SET revoked = 1 WHERE role = 'owner'"
```

只吊销全部会话（店主 + 店员）：去掉 `WHERE role = 'owner'`。

## 测试

```bash
npm test        # node --test "test/*.test.ts"
npm run db:check
npm run check   # 防泄漏
```

实测结果（2026-12-02，Node v24.22.1，sqlite3 3.45.1）：

- `npm test`：**65 通过 / 0 失败**（M2 的 49 个全过；新增 16 个 M3：
  默认拒绝、登录错口令 + 限频、登录成功与 Cookie 属性 + 只存哈希、
  列表与 12 小时过期、登出吊销、CSRF 与状态机、售罄开关、菜单 CRUD、
  店员码一次使用与权限边界、设置与暂停开关、列表轮询过滤与详情、
  状态页无联系方式、未配置口令、outbox 真实 SQL 发送/失败/无 webhook、
  推送端点鉴权）。
  - `test/m3.test.ts` 的 outbox 测试用 `test/helpers.ts` 的 node:sqlite
    harness 在**真实 SQL** 上跑；其余用 `MemoryShopDb`。
  - 管理页 4 段内联 JS（列表轮询、详情推进、菜单、设置）已抽出并通过
    `node --check`（渲染后提取校验）。
- `npm run db:check`：0001+0002 顺序应用通过，`schema OK`（无 0003）。
- `bash scripts/check-no-dac-leak.sh`：`OK: no shop identity in core/ or adapters/`。
- `src/index.ts` 可正常 import（入口分流无语法问题）；生成脚本实测可跑。

## 没交付什么（M4 及以后 / 明确延期）

- Cron 扫尾 outbox：未加 `[triggers]`（无 scheduled 处理函数时加了也是死
  配置）；v1 靠管理页轮询触发推送；M7 接 Cron 时补。
- 品牌字段编辑（店名/口号/地址/营业时间/联系方式）：设置页只读展示，
  编辑随 M8 向导补；限单与暂停开关已可改。
- 日报配置：M7 的事；状态页只显示最近一次日报记录。
- `/b/:code` 绑定换历史页（§6.4）：M4 的事；店员加入码是同一张
  `bind_codes` 表、另一条消费路径，两者不冲突。
- 菜单选项组的图形化编辑器：目前以 JSON 文本框编辑，格式错回 400；
  视觉上架助手（拍照上架）属 M6/M8 远期。
- `/api/orders/:uuid`（M1 路由表里的店主查单）：未单挂，管理页的
  `/api/admin/orders/:uuid` 已覆盖同一需求。
- 审计日志表（谁在何时推了哪个单）：未建，`order_events` 已记事件与
  操作人（owner/staff），够 v0 追溯。
- 未跑 `tsc --noEmit`（仍需 `@types/node`，M1 已记，M8 装依赖时补）；
  未跑 wrangler（未装依赖、无 token）；未部署、未推仓库（在本地 `m3` 分支）。

## 线上部署验证（2026-12-02 00:30 CST，已通过）

- 店主口令由 `npm run admin:passphrase` 生成；哈希/盐经 Cloudflare REST API
  设为 Worker Secret（`ADMIN_PASSPHRASE_HASH` / `ADMIN_PASSPHRASE_SALT`，
  wrangler 拿不到 vault token，见 docs/m0-spike.md 的 surrogate 模式）。
  口令只在生成时打印一次，仓库与聊天记录外不另存。
- main 推到 0bf72fe 后自动部署；线上实测：`/admin/login` 200、未登录
  `/admin` 302、`/api/admin/orders` 401（fail-closed）；口令登录 302 +
  会话 cookie，登录后 `/admin` 200、`/api/admin/orders` 200（空单）、
  `/admin/status` 200；登出后会话失效。`WECOM_WEBHOOK_URL` 未设，
  新单提醒走 /admin 轮询路径。
