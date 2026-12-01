# M2 交付说明（DESIGN.md v0.3 §13 的 M2）

> README.md / README_CN.md 未动 —— 那是设计文档。
> 本文件只说明 M2 web 站 v1 交付了什么、没交付什么、以及部署前要做的两步。

## 交付了什么

| 文件 | 内容 |
|---|---|
| `migrations/0002_m2_ordering.sql` | M2 迁移（见下“schema 决策”）；0001 未动 |
| `examples/dac/seed/menu.json` | 9 款补齐逐款选项约束：温度/甜度/冰量可选值 + 默认值、徽章、风味标签（来源：`workspace/dac-shop-seed-menu-qidi-20261130.md` §2）；价格仍为人民币分 |
| `core/menu.ts` | `MenuOptionGroup.default_option_id`（须指向组内已有选项）、`MenuProduct.name_en / badge / tags / description` + 校验 |
| `adapters/web/index.ts` | 请求校验扩展：行选项（裸 id 或带价对象）、单品备注、requested_text、字段长度上限、source 枚举；路由表补 `/order`、`/api/orders/:uuid/cancel`、`/\_health` |
| `adapters/web/db.ts` | `ShopDb` 接口 + `D1ShopDb`（真实 D1，用结构化 `D1Like` 接口，不依赖 Cloudflare 类型）+ `MemoryShopDb`（同语义内存实现，含同样的 UNIQUE 检查，供测试）；`shopDateString`（店时区日期）；查单 token 有效期 7 天 |
| `adapters/web/config.ts` | `loadShopConfig`：读 settings 表、缺失时用框架中性默认值（未品牌化的店仍可开张）；`formatAmount` |
| `adapters/web/seed.ts` | 种子映射：`productsFromSeedMenu`（扁平化 + validateMenu）、`settingsFromSeedBrand`（跳过 null） |
| `adapters/web/render.ts` | 服务端 HTML：点单页（品牌 hero + 按系列分组的菜单 + 选项单选 + 数量 1–4 + 购物车 + 结账表单）、查单页、错误页；移动端优先、无外部资源；查单页只显示品名/状态/取餐号，不显示姓名与联系方式 |
| `adapters/web/handlers.ts` | 路由与业务编排：`GET /`、`/order`、`/api/menu`、`POST /api/orders`、`GET /o/:token`（HTML 或 JSON 按 Accept）、`POST /api/orders/:uuid/cancel`、`GET /__health`；服务端算价、UUID 幂等（同体 replay / 异体 409）、取餐号分配（`order_counters` + `UNIQUE(order_date, pickup_no)`，一次 D1 batch）、settings.limits 限流（未设 = 不限） |
| `src/index.ts` | 真实 Worker 入口：`env.DB` 接 `D1ShopDb`，取代 M1 的 501 占位 |
| `scripts/make-seed-sql.mjs` + `scripts/seed.sql` | 由 example 文件生成种子 SQL（13 条 settings + 9 条 products，upsert 形式）；`npm run seed:sql` 可重新生成 |
| `test/m2.test.ts`、`test/d1.test.ts`、`test/seed.test.ts` | 见“测试” |
| `package.json` | `db:check` 改为同时校验 0001+0002；新增 `seed:sql`、`db:seed`；描述改为 M2 |

## Schema 决策（0002 只补 0001 装不下的）

- **没有新建 `menu_options` 表**：0001 的 `products.option_groups` JSON
  本来就是逐款选项约束的数据模型（温度/甜度/冰量 + 默认值），再建一张
  表会造成两个事实来源。0002 只补 0001 缺的展示列：`name_en`、`badge`、
  `tags`（JSON 数组）、`description`。
- **履行字段大部已在 0001**：`fulfillment_mode`、`customer_name`、`contact`、
  `requested_at`、`fulfillment_fields`（工位/房间号等）、`note`（整单备注）、
  `options_snapshot` 均已存在。0002 只补两项：`order_items.note`（单品备注
  单独成列，不必解析 JSON）和 `orders.requested_text`（顾客手填的取餐/送达
  时间原文，如 “15:30”“10 分钟后”；`requested_at` 仍是整数 epoch，只在
  客户端传了 epoch 时才填——M2 不解析自由文本时间，见“未做”）。
- **取餐号**：仍按 §6.2，`order_counters` + `UNIQUE(order_date, pickup_no)`，
  一次 `D1 batch()` 内完成计数自增 + 订单 + 明细 + 事件 + 查单 token +
  提醒 outbox。并发撞号时 batch 失败 → 409 `ORDER_CONFLICT`，客户端用
  同一 UUID 重试即走到幂等 replay。

## 路由与行为要点

- `GET /` 是带品牌 hero 的点单页；`GET /order` 是同一菜单 + 购物车的
  紧凑版（无品牌故事），供公众号“发订单网址”用（§4.3）。表单数量上限
  每款 4 杯（qidi 站的购物车约定；API 侧上限仍是 core 定价的默认 10）。
- `POST /api/orders` 201 返回 `pickup_no`（如 "001"）、`lookup_token` 与
  `lookup_url`；同一 UUID 同体 replay 回 200（`replayed: true`，token 为
  null——token 只在首次返回时给一次，库里只存哈希）；同一 UUID 异体回 409。
- `GET /o/:token`：token 128 位、7 天过期；过期与未知均回 404（不区分，
  防枚举）。页面含取餐号、状态、品名/数量/选项标签、合计、取餐方式与
  要求时间；**不含称呼与联系方式**。未完成单（created/preparing/ready）
  每 30 秒自动刷新。
- `POST /api/orders/:uuid/cancel`：body 带 `lookup_token`；状态机决定可
  取消的状态（created / preparing / ready，见下“与任务描述的一处出入”）。
  已取消单重复取消回 200（幂等，移动端重试不报错）。
- `GET /__health` 恢复为 200 `{"ok":true,"ts":...}`（M0 探针约定；部署的
  v2 曾回 501 “M1 skeleton”，M2 部署后恢复）。

## 测试

```bash
npm test        # node --test "test/*.test.ts"
npm run db:check
npm run check   # 防泄漏
```

实测结果（2026-12-02，Node v24.22.1，sqlite3 3.45.1）：

- `npm test`：**49 通过 / 0 失败**（M1 的 31 个全过；新增 18 个：m2
  12、d1 2、seed 4）。
  - `test/d1.test.ts` 用 `node:sqlite` 搭了一个最小 D1 绑定，在**真实
    SQL** 上跑完整流程（菜单 → 下单 → 查单 → 取消 → 取餐号递增），
    覆盖 `D1ShopDb` 的全部语句；其余 handler 测试用 `MemoryShopDb`。
  - `test/seed.test.ts` 校验 0001+0002 建出 16 张表与新增列、种子菜单
    的逐款约束（Dirty 无冰量组、茶颜悦色/香蕉拿铁无无糖）、seed.sql
    可应用且与重新生成一致（updated_at 归一化后比较）。
- `npm run db:check`：0001+0002 顺序应用通过，`schema OK`。
- `bash scripts/check-no-dac-leak.sh`：`OK: no shop identity in core/ or adapters/`；
  大小写不敏感复查 core/adapters/src 亦干净。
- 内联购物车 JS 已抽出并通过 `node --check`。

## 部署前要做的两步（需 token，M2 未跑）

```bash
wrangler d1 migrations apply dac-shop --remote   # 应用 0002（0001 已在库里）
npm run db:seed                                  # wrangler d1 execute … --file scripts/seed.sql
git push origin HEAD:main                        # Workers Builds 自动部署
```

部署后核对：`https://dac.liuyc.uk/__health` 回 200，`/` 能看到 9 款菜单，
下一单、凭 `/o/<token>` 查单、取消，全流程走一遍。注意：部署的 v2 仍是
M1 占位入口，M2 部署后 `/__health` 才恢复 200。

## 与任务描述的一处出入（请确认）

- 任务写取消“only from created/preparing states per the state machine”，
  但 M1 的状态机（`core/order.ts`，DESIGN §6.2）实际允许
  created / preparing / **ready** → cancelled（§6.2 原文也是
  “created → preparing → ready → completed / cancelled”）。M2 按状态机
  实现：ready 单也可由顾客取消（还没取餐，取消合理），completed /
  delivered 单不可取消。若店主要求 ready 单不可取消，改一处
  `ORDER_TRANSITIONS` 即可，测试会跟着变。

## 没交付什么（M3/M4 及以后）

- M3 /admin（菜单 CRUD/售罄开关/订单推进/品牌配置）+ 鉴权 + 新单提醒
  + 状态页：/admin 目前 404；售罄、订单推进现阶段只能改 D1。
- M4 wechat-mp 适配器：`/wechat` 目前 404；公众号仍走板上 server.js。
- `/assets/*` 商品图代理：种子里 `image_key` 全为 null（图片未提取，
  GAP 2），路由未挂；图片由 M8 的 StorageProvider 选择时再接。
- `/history`、`/b/:code`、`/a/:id`、`/api/orders/:uuid`（店主查单）：
  均未挂，分别属 M3/M4/M6。
- “生成订单文本 / 复制订单文本”兜底（qidi 站的提交方式）：主链路已是
  POST 下单，复制文本兜底未做。
- 自由文本取餐时间（如 “15:30”）未解析成 epoch：只原文存
  `requested_text`；若 M3 需要按时间排序/提醒，再补解析。
- 购物车不持久化（刷新页面即清空）；未做 localStorage。
- 未跑 `tsc --noEmit`（仍需 `@types/node`，M1 已记，M8 装依赖时补）；
  未跑 wrangler（未装依赖、无 token）；未部署、未推仓库。

## 未擅自定的事（DESIGN §14.2 未决项）

- Q7 qidi 源码/License：仍未提供；种子菜单的 GAP 1 保留在
  `examples/dac/seed/menu.json` 里，只按公开页面展示内容重录，未 fork 代码。
- Q8 限单阈值：仍无默认值（未设 = 不限流）；`brand.json` 的 limits 为 null。
- Q9 送餐到工位最少信息：仍未定；M2 不强制要求姓名/电话/工位号，缺
  工位号的送餐单也能下（店员在管理页可见缺失）；联系方式默认只留到
  订单完成送餐（清理任务属 M3 运营，M2 未建清理 cron）。

## 线上部署验证（2026-12-02 00:17 CST，已通过）

- 迁移 0002 与种子经 D1 REST API 写入线上库（0002 6/6，种子 22/22；wrangler
  拿不到 vault token，所以不用 `wrangler d1 migrations apply/execute`，见
  docs/m0-spike.md 的 surrogate 模式；脚本 /tmp/cf-apply.py，未进仓库）。
- 远程核对：settings 13 条、products 9 条（13–18 元）、新列齐全。
- main 推到 8a54134 后自动部署出版本 4；线上实测：`/__health` 200、
  `/api/menu` 9 款、`POST /api/orders` 201（取餐号 001，Dirty ¥17）、
  `/o/:token` 200、取消 200 全通过；测试单已从 D1 清掉（orders 回到 0），
  但 `order_counters` 当天计数停在 1，下一单取餐号从 002 起。
