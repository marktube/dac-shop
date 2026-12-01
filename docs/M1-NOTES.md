# M1 交付说明（DESIGN.md v0.3 §13 的 M1）

> README.md / README_CN.md 未动 —— 那是设计文档，已在仓库。
> 本文件只说明本次 M1 骨架交付了什么、没交付什么。

## 交付了什么

| 文件 | 内容 |
|---|---|
| `package.json` | 纯 TypeScript，零运行时依赖；`wrangler` 只在 devDependencies；`npm test` = `node --test test/` |
| `tsconfig.json` | strict + `erasableSyntaxOnly`（Node 24 类型剥离可用）；`tsc --noEmit` 需另装 `@types/node`（见“已知缺口”） |
| `wrangler.toml` | Worker 名 dac-shop，compatibility_date 2026-12-01，nodejs_compat；D1 绑定 DB、R2 绑定 ASSETS、Queues 绑定 AI_QUEUE，全部是占位 id/名，无真实账号、域名、密钥 |
| `migrations/0001_schema.sql` | DESIGN.md §6.2 的 D1 schema v1 逐字照抄（16 张表 + 全部索引/UNIQUE/CHECK/FK），本地 sqlite3 校验通过 |
| `core/order.ts` | 订单状态机 created→preparing→ready→completed/cancelled，另加 delivered；非法跃迁抛错；服务端算价（D1 现价 + 选项增量，拒绝售罄/过期购物车，错误码见代码） |
| `core/menu.ts` | 菜单校验（商品、选项组、价格增量、售罄置灰逻辑） |
| `core/identity.ts` | 128 位查单 token（randomBytes 16 字节，base64url/hex）、SHA-256 哈希、取餐号按天递增纯函数、HMAC openid（密钥由调用方传入，不读环境） |
| `core/storage.ts` | StorageProvider 接口（put/get 流式/delete，DESIGN.md §2.3），无具体后端实现 |
| `core/brand.ts` | 品牌模板渲染（{{brand_name}}、{{menu}} 占位符替换，缺占位符不崩、原样保留） |
| `adapters/web/index.ts` | 点单站 API 纯函数/路由表草稿：/api/menu、POST /api/orders 请求校验与幂等（客户端 UUID + request_hash，同一 UUID 不同请求体回 409）、按 settings.limits 的限流检查；不接 D1、不写 HTTP 服务器 |
| `src/index.ts` | Worker 入口占位：全部请求回 501，避免半成品被当成可用商店 |
| `test/*.test.ts` | node:test 单测（见下） |
| `examples/dac/seed/menu.json` | 9 款按 v0.3 §2.4 改成人民币：price.unit CNY、minor_unit 100、价格 1300–1800 分（原数直接当元数）；PR 计价说法已删；source 与 license 未知的 GAP 保留 |
| `examples/dac/brand.json` | 只放 DESIGN.md §2.2 表里已有的 DAC 值（店名、口号、品牌故事、地址、主题占位）；海报文案、主题配色、营业时间、联系方式、限单阈值缺失的写进 gaps，不编造 |
| `examples/second-shop/` | 第二个非咖啡店示例（书店/文具店）：brand.json + seed/menu.json，取餐只开到店自取，证明核心不含咖啡店假设 |
| `docs/m0-spike.md` | M0 中国 spike 执行计划与记录表（未执行）：测回调延迟 p95、微信内打开、域名可达性；失败不进 M2；写明当前部署阻塞（见下） |
| `scripts/check-no-dac-leak.sh` | CI 检查：grep core/ 与 adapters/ 不出现店名等字样 |

## 测试

```bash
node --test "test/*.test.ts"  # 或 npm test
sqlite3 :memory: < migrations/0001_schema.sql   # 或 npm run db:check
bash scripts/check-no-dac-leak.sh               # 或 npm run check
```

实测结果（2026-12-01，Node v24.22.1，sqlite3 3.45.1）：

- `node --test "test/*.test.ts"`：**31 通过 / 0 失败**（4 个测试文件：order 12、menu 6、identity-brand 8、web 5）。注：`node --test test/` 在 Node 24 下会把目录当模块报错，故 package.json 的 test 脚本已改用显式 glob。
- sqlite3 建表：**16 张表全部建出**（settings、wx_messages、answers、orders、order_counters、order_items、order_events、order_lookup_tokens、products、identities、bind_codes、sessions、staff_allowlist、ai_tasks、report_runs、order_alert_outbox），另有 29 个索引对象（含 sqlite_autoindex）。
- 防泄漏检查：`bash scripts/check-no-dac-leak.sh` → `OK: no shop identity in core/ or adapters/`；大小写不敏感复查 core/adapters/src 亦干净。

## 没交付什么（M2/M3/M4 未做）

- M2 web 站 v1（菜单/下单/查单/历史页面 + Worker 接线 + D1 写入）未做
- M3 /admin（菜单 CRUD/售罄/订单推进/品牌配置）+ 鉴权 + 新单提醒 + 状态页未做
- M4 wechat-mp 适配器（验签/解密/去重/短答）未做；板上 server.js 的 test-enc.js / setup-menu.mjs 仍未读
- M6 AI 长答（Queues 消费者）、M7 日报、M8 安装向导未做
- 未部署、未建 D1/R2、未绑域名、未装任何依赖（未运行 npm install）

## 下一步与阻塞

1. **M0 spike 是部署的前置关**：按 `docs/m0-spike.md` 执行，四项全过才进 M2。
2. **部署阻塞**：现有 Cloudflare token 经实测只含 Workers AI 权限
   （list-accounts 返回空），部署 Worker/D1/R2 需要带相应编辑权限的
   token 或 wrangler 登录，待店主提供（见 docs/m0-spike.md §7）。
3. **需要店主拍板**（DESIGN.md §14.2 未决项，本次未擅自定）：
   - Q7：qidi 站源码仓库、技术栈、License —— 未提供，菜单/文案/海报
     导入仍属阻塞，examples/dac 里只留了 GAP 提示。
   - Q8：`limits.max_open_orders` / `limits.max_orders_per_min` 默认值
     —— 待按高峰实测定；代码里未设默认值（未设 = 不限流）。
   - Q9：送餐到工位最少要留什么（姓名/电话/仅工位号）—— 待定；
     订单表字段已按 §6.3 留好，留存默认“送完即清”。
   - 海报文案与主题配色：实测未抄录，examples/dac/brand.json 里写
     gaps 待补，未编造。

## 已知缺口（与 DESIGN.md 的不一致 / 待确认）

- `tsconfig.json` 的 `tsc --noEmit` 需要 `@types/node` 才能解析
  `node:crypto` 等内置模块类型；M1 未装依赖，所以未跑 tsc，只跑了
  Node 24 类型剥离下的 `node --test`。`@types/node` 应在 M8 向导
  装依赖时作为 dev 依赖加入，不属于运行时依赖。
- `wrangler.toml` 的 `main = "src/index.ts"` 指向的入口目前是 501
  占位；M2/M4 挂路由时再换成真实入口。这是故意的，不是遗漏。
- `wrangler.toml` 里 D1 的 `database_id` 是全零占位符，需向导或手工
  填入真实 id；R2 桶名 `dac-shop-assets` 与 Queue 名 `dac-shop-ai`
  是默认名，未在任何账号里创建。
- DESIGN.md §13 原文说“M0 不通过不进 M1”；本次 M1 只写了本地代码、
  未做任何部署，所以 M1 骨架先行、M0 仍卡住 M2 起的部署工作。
  若店主要求严格按字面等 spike 通过再写 M1 代码，需另行说明。
- 取餐号显示格式：`formatPickupNo` 用 3 位零填充（007）是本次
  M1 自定的显示约定，DESIGN.md 未规定位数；如店主想要其他位数
  或不填充，改一处即可。
