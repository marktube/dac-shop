# M0 中国 spike — 实测报告（2026-12-01）

> 状态：**M0 通过。** 2026-12-01 23:35 店主在手机微信里打开
> https://dac.liuyc.uk/__health，看到了 `{"ok":true,...}`。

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

## 中国侧实测（Rock5B+ 板上，校园网出口，2026-12-01 23:31 CST）

SSH 恢复后一次会话跑完。自定义域名 `https://dac.liuyc.uk/__health`，5 次全部 HTTP 200：

| 次 | HTTP | time_total |
|---|---|---|
| 1 | 200 | 0.722 s |
| 2 | 200 | 0.488 s |
| 3 | 200 | 0.377 s |
| 4 | 200 | 0.488 s |
| 5 | 200 | 0.323 s |

同一次会话里对照组 `https://dac-shop.liuych.workers.dev/__health`：3 次全部超时（000，
15 s 上限），确认 workers.dev 在中国被墙——自定义域名是必需的，不是可选的。

VM 侧同时间对照 `https://dac.liuyc.uk/__health` 5 次全部 200：0.415 / 0.379 / 0.243 /
0.329 / 0.380 s；`{"ok":true,"ts":...}` 正文两侧一致。

## 微信内打开

**通过。** 2026-12-01 23:35 店主在手机微信里打开 https://dac.liuyc.uk/__health，
看到了 `{"ok":true,...}`（发到文件传输助手后点链接，用微信自带浏览器打开；
Safari 打开同样正常，说明手机网络下域名可达）。

## 结论

- 部署链路：通过。Worker/D1/R2/Queue 全建好，migration 已跑，VM 侧 200。
- 回调延迟（VM 侧）：0.25–0.43 s，5 次全 200；中国侧（板上，自定义域名）：0.32–0.72 s，5 次全 200，远在微信 5 秒回调窗口内。
- 中国侧可达（板上 curl）：**通过**（自定义域名；workers.dev 对照组全超时，确认被墙）。
- 微信内打开：**通过**（2026-12-01 23:35，店主手机微信看到 `{"ok":true,...}`）。

**M0 通过，可以进 M2。** Workers Builds 自动部署的控制台连接（Settings → Builds）
见 docs/cf-auto-deploy.md。
