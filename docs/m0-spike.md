# M0 中国 spike — 实测报告（2026-12-01）

> 状态：**部署成功，VM 侧可达；中国侧板上实测未完成，微信内打开未测。**
> M0 的三项验收（回调延迟、微信内打开、域名可达）只过了其中一项半，
> 按 DESIGN.md §13「spike 不通过不进 M1」的字面要求，M2 起的部署工作仍算阻塞；
> M1 本地代码已先行（见 docs/M1-NOTES.md），不依赖这次部署。

## 部署结果（全部走 Cloudflare REST API，不用 wrangler CLI）

token 只在 security store 里，经 surrogate 交换调用 `api.cloudflare.com`，
wrangler 拿不到它，所以首次部署全程用 REST API（脚本在 /tmp，未进仓库）。

| 资源 | 结果 |
|---|---|
| Worker `dac-shop` | 上传成功，HTTP 200，etag `dd0cb401…`（上传时 bindings 即带上） |
| 部署 URL | https://dac-shop.liuych.workers.dev |
| D1 数据库 `dac-shop` | 创建成功，HTTP 200，uuid `2d50080b-e351-440e-ab7e-99006acd501b`（已写回 `wrangler.toml`） |
| R2 桶 `dac-shop-assets` | 创建成功，HTTP 200，location WNAM |
| Queue `dac-shop-ai` | 创建成功，HTTP 200，queue_id `7572a11a60684f869c5da418e7700685` |
| Migration `migrations/0001_schema.sql` | 26 条语句逐条执行，26 ok / 0 fail；核对建出 16 张业务表（另有系统表 `_cf_KV`、`sqlite_sequence`） |

部署中遇到的三个坑（M8 向导要记）：

1. **Queue 建队字段是 `queue_name` 不是 `name`**：第一次 POST `{"name": "dac-shop-ai"}`
   回 400（code 11003，queue name 为空）；改 `{"queue_name": "dac-shop-ai"}` 后 200。
2. **D1 query API 不接受语句数组**：一次 POST 一个语句数组回 400（code 7400，
   Expected object）；改成逐条 POST 单个 `{"sql": ...}` 后 26 条全过。
3. **workers.dev 路由默认是关的**：Worker 上传成功后 VM curl 全是 404，body 只有
   `error code: 1042`。查 `GET …/workers/scripts/dac-shop/subdomain` 得
   `{"enabled": false}`。PUT 改开关回 405（code 10405，account token 不许用 PUT）；
   **POST 同一地址 `{"enabled": true}` 回 200**，之后立即 200。向导里首次部署后
   必须补这一步，不然 workers.dev 一直 404。

账号里已有的旧资源（D1 `app_db`、Worker `cfw`、Worker `web3app`、R2 `storage`）
全程未动；新建资源名全部是 `dac-shop` 专用。

## spike Worker

`spike/worker.js`（最小探针，不覆盖 `src/index.ts` 的 M1 501 占位）：
`GET /__health` 回 `{"ok":true,"ts":<epoch ms>}`，其余路径回 501 JSON。
上传时绑定的 bindings：D1 `DB`（id 即上面 uuid）、R2 `ASSETS`（dac-shop-assets）、
Queue `AI_QUEUE`（dac-shop-ai）。

## VM 侧实测（本 VM，2026-12-01 23:2x CST）

`curl https://dac-shop.liuych.workers.dev/__health`，5 次全部 HTTP 200：

| 次 | HTTP | time_total |
|---|---|---|
| 1 | 200 | 0.429 s |
| 2 | 200 | 0.254 s |
| 3 | 200 | 0.402 s |
| 4 | 200 | 0.312 s |
| 5 | 200 | 0.378 s |

子域名开启前同一地址 5 次全是 404（`error code: 1042`，0.35–0.59 s），见上面第 3 条。

## 中国侧实测（Rock5B+ 板上，校园网出口）

**未完成。** 2026-12-01 23:2x 一次 SSH 会话即失败：
`kex_exchange_identification: read: Connection reset by peer`，
`Connection reset by 198.19.0.1 port 3128`（出口代理重置，见 AGENTS.md 的 SSH 纪律）。
按计划停下，未循环重试。板上 5 次 curl 未跑，需等代理恢复后在一次 SSH 会话里补测，
或改由店主手机直接测。

## 微信内打开

未测。需店主在手机微信里打开 https://dac-shop.liuych.workers.dev/__health，
确认能打开、能看到 `{"ok":true,...}`，再算通过。

## 结论

- 部署链路：通过。Worker/D1/R2/Queue 全建好，migration 已跑，VM 侧 200。
- 回调延迟（VM 侧）：0.25–0.43 s，5 次全 200。
- 中国侧可达（板上 curl）：**未测**，SSH 代理重置阻断。
- 微信内打开：**未测**，待店主手机验证。

下一步：补测板上 curl（SSH 恢复后一次会话）+ 店主手机微信内打开；两项都通过
才算 M0 通过，再进 M2。Workers Builds 自动部署的控制台连接（Settings → Builds）
也待首次部署之后做，见 docs/cf-auto-deploy.md。
