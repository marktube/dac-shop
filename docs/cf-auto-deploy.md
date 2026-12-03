# Cloudflare 自动部署（Workers Builds + 首次部署）

目标：push 到 `main` 就自动部署到 Cloudflare Worker，不再手敲 `wrangler deploy`。
M0 的 token 只以环境变量 secret 的形式给，不进聊天、不进仓库、不进代码。

## 两条线，别混了

| 线 | 用途 | 凭证 |
|---|---|---|
| 首次部署（M0 spike 用） | 在本机/CI 外跑 `wrangler deploy`，建 Worker、D1、R2、Queue | Cloudflare API token，放环境变量 `CLOUDFLARE_API_TOKEN`（+ `CLOUDFLARE_ACCOUNT_ID`） |
| 自动部署（Workers Builds） | 接好之后每次 push 到 `main`，Cloudflare 自己拉代码、构建、部署 | 不需要 token。Cloudflare 用自己的凭证跑，仓库里不存任何 Cloudflare 凭证 |

Workers Builds 不能做首次部署：Worker 必须先存在，才能在控制台里连仓库。
所以顺序是：先用 token 做一次首次部署 → 再连 Workers Builds → 以后全自动。

## 1. 建 token（店主在 Cloudflare 控制台做）

Cloudflare 控制台 → My Profile → API Tokens → Create Token → **Create Custom Token**
（不要用 `Edit Cloudflare Workers` 模板，它默认漏掉 D1 / Queues。）

权限（Account 级，全部 Edit，除注明外）：

- Account · Workers Scripts · Edit（部署 Worker）
- Account · D1 · Edit（建库、跑 migration）
- Account · Workers R2 Storage · Edit（建桶）
- Account · Queues · Edit（建 Queue，M6 才用，先备好）
- Account · Workers AI · Read + Edit（注意：token 创建界面里 Workers AI 只有 Read/Edit 两档，没有 Run；按 Cloudflare 官方 REST 指南，手工建 token 要同时勾 Read 和 Edit 才能调模型。M6/M7 的 AI 调用和现有的 MeloTTS 都要它）
- Account · Account Settings · Read

Account Resources 只选这一个账号，不要选 All accounts。TTL 能设就设一个过期时间，
用完 M0 也可以轮换。token 只显示一次，复制后立即存进 secret，不要发聊天、不要贴仓库。

## 2. token 怎么给（环境变量 secret）

token 的唯一入口是操作系统的环境变量，不是文件、不是代码：

```bash
export CLOUDFLARE_API_TOKEN="<token>"
export CLOUDFLARE_ACCOUNT_ID="<account id>"
```

给 Muse 的方式：用安全卡片提交，Muse 只在跑 wrangler 的那一刻把它当环境变量注入，
不打印、不记文件、不进聊天记录。轮换时换 secret 即可，仓库和代码不用动。

## 3. 首次部署（M0 spike 用，token 到位后跑）

```bash
npm install
npm run db:create        # wrangler d1 create dac-shop，拿到 database_id 后写回 wrangler.toml
npm run db:migrate       # wrangler d1 migrations apply dac-shop --remote
npm run deploy           # wrangler deploy，得到 https://dac-shop.<subdomain>.workers.dev
```

`wrangler.toml` 里故意不写 `database_id`：写假 id 会让部署失败，首次部署按名字建库后
再把真实 id 写回来提交。M1 的 `src/index.ts` 目前全部回 501（占位），首次部署只验证
“Worker 能上线、D1/R2/Queue 绑定能建、域名能打开”，不验证商店功能。

## 4. 接 Workers Builds（首次部署成功后再做）

**已连接：2026-12-01 23:39，店主在控制台完成连接。** 构建设置：生产分支 `main`，
根目录空，Build command 空，Deploy command `npx wrangler deploy`，非生产分支构建 Off。
注意：连接后第一次 push（8ff7dc5，23:39）未触发构建，Deployments 里仍只有首次 API
部署；第二次 push（2c03906，23:48）同样未触发。原因：GitHub App 装好后还需在 GitHub
侧授权仓库访问权限，未授权时 Cloudflare 收不到 push webhook。2026-12-02 00:01 店主
在 GitHub 上补授权后恢复；第三次 push 再验证触发。**已验证：2026-12-02 00:02
第一次构建成功**（push f4cf632 → 版本 2，source wrangler，部署后 `/__health`
回 501 “M1 skeleton: no routes yet”——这是 M1 占位入口的预期行为，不是故障；
spike 探针已被仓库代码替换，真实路由等 M2）。

1. Cloudflare 控制台 → Workers & Pages → 选 `dac-shop` → Settings → Builds → Connect。
2. 装 **Cloudflare Workers & Pages** GitHub App，只给 `marktube/dac-shop` 这一个仓库的权限。
3. 构建设置：

   | 项 | 值 |
   |---|---|
   | Production branch | `main` |
   | Root directory | （空，仓库根目录） |
   | Build command | （空，无构建步骤；wrangler 自己打包 TS） |
   | Deploy command | `npx wrangler deploy` |
   | 非生产分支构建 | Off（先关掉，M4 以后再开预览） |

4. push 一次到 `main`，看 Deployments 里出现构建记录即接通。以后每次 push 自动部署，
   PR 会收到构建状态评论和 Preview URL（预览只在开了非生产分支构建后才有）。

注意：构建环境里没有 D1/R2 的写权限问题——资源是首次部署时建好的，构建只做
`wrangler deploy` 上传代码和绑定，不重建资源。`wrangler secret`（AI key、EncodingAESKey
等）同样在控制台里设，不进仓库，构建时自动带上。

## 5. 域名

M0 spike 先用 `*.workers.dev` 测可达性和延迟；自定义域名等 spike 通过后再在
Workers & Pages → Custom Domains 里绑。自定义域名不要写进 `wrangler.toml`，
绑域名是控制台操作，换域名不用改代码。

## 6. 两条血泪教训（M5、M6 实测）

### 6.1 workerd 不是 Node：`nodejs_compat` 也补不全 node:crypto

2026-12-02 的 M5 联调：公众号回调解密在 Node 测试里全过，上线后一直失败。
根因是 workerd 的 `node:crypto` 没有实现 `createDecipheriv`——`nodejs_compat`
只打开了兼容旗标，并不保证每个 API 都有实现。最后改用纯 JS 实现的 AES-256
才修好（commit daead5e）。

教训：**凡是跑在 Worker 里的代码，只用 Node 测试通过不算通过。** 凡是碰到
Node 内置模块（crypto、fs、Buffer 边缘用法、timers），上线前必须用一次真实
请求验证——`/wechat` 回调、`/api/orders`、`/a/:token` 这种关键路径都要走一遍
真机流量。Mock 只能证明逻辑，不能证明运行时存在这个 API。

### 6.2 Secret 写入后要 3–5 分钟才全网生效

Cloudflare 返回 200 只代表“收到了”，不代表“全网都读到新值了”。
2026-12-02/03 多次出现：刚 `PUT` 完 secret 立即验证，回调仍报旧值/失败，
等几分钟再试就好了。向导的 finish 步骤也会打印这句提醒。

教训：**改完任何 Worker Secret（ADMIN_PASSPHRASE_HASH、WECHAT_TOKEN、
EncodingAESKey、TURNSTILE_SECRET_KEY……）后，先等 3–5 分钟再验证；**
验证只看行为（回调通不通、登录进不进），不要只看 API 返回的 200。
同样的，轮换 secret 时新旧值要同时在两端改完、等生效后再测，不要逐个改逐个测。
