# dac-shop 安装向导（给店主）

**已有 Cloudflare 账号与域名时，30 分钟出一个网页点单站。**

这 30 分钟只包括：装好向导 → 建好 D1 / R2 / Worker → 部署上线 → 打开域名能点单。
公众号接入、AI 回答、商品图片、公众号二维码，都是之后的可选步骤，不在这 30 分钟里——
不要指望一次装完所有东西。

## 开始前准备

1. **Cloudflare 账号**一个（免费套餐即可），和一个**已经接入 Cloudflare 的域名**
   （域名在 Cloudflare 控制台能看到；向导不帮你注册域名、也不改 DNS）。
2. **Node.js 24+**（`node -v` 看一眼；向导用 Node 自带的 readline 提问，不装别的依赖）。
3. 一台能联网的电脑。向导全程在你的电脑上跑，资源建在**你自己的** Cloudflare 账号里，
   框架本身不碰你的钱、不收你的数据。

## 第一步：建一个 API Token（在 Cloudflare 控制台做，3 分钟）

Cloudflare 控制台 → My Profile → API Tokens → Create Token → **Create Custom Token**
（不要用 `Edit Cloudflare Workers` 模板，它默认漏掉 D1 / Queues）。

权限（Account 级，全部 Edit，除注明外；Account Resources 只选你这一个账号）：

| 权限 | 用途 |
|---|---|
| Account · Workers Scripts · Edit | 部署 Worker、读写 Worker Secrets、查版本 |
| Account · D1 · Edit | 建库、跑 migration、写种子数据 |
| Account · Workers R2 Storage · Edit | 建图片桶 |
| Account · Queues · Edit | 建 AI 回答用的 Queue |
| Account · Workers AI · Read + Edit | 部署带 `[ai]` 绑定的 Worker（token 界面里 Workers AI 只有 Read/Edit 两档，没有 Run；按 Cloudflare 官方 REST 指南，手工建 token 要同时勾 Read 和 Edit） |
| Account · Account Settings · Read | 读账号信息 |
| User · User Details · Read | 向导第一步先校验 token 是否有效（只调 `/user/tokens/verify`） |

Token 只显示一次，复制后立即存进你自己的密码管理器。**不要发给任何人，不要贴进聊天记录，
不要贴给 AI Agent**（见下面的安全警告）。

权限缺了会怎样：向导在 token 步骤就会报 Cloudflare 返回的 403，照着缺的接口把权限补上、
重新生成 token 即可，不会建出一半资源。

## 第二步：跑向导

```bash
npx @marktube/create-dac-shop
```

向导会一步步问你（都有默认值，直接回车就是默认）：

1. **Cloudflare API Token**——粘贴上一步建的 token，只用来调 Cloudflare 的 API，
   不写进任何文件。
2. **店名 / 英文店名 / 域名 / 价格单位（默认 CNY）/ 取餐方式 / 时区（默认 Asia/Shanghai）**——
   这些只写进数据库的 settings 表，不进代码，之后随时能在 `/admin` 里改。
3. **存储**——默认 R2 直连；已有 FlareDrive 的也可以选 FlareDrive（要填 base URL、账号、token、前缀）。
4. **公众号（可选，跳过也行）**——只问 AppID 和 EncodingAESKey。**不问 AppSecret**：
   框架是零 access_token 设计，不调需要 IP 白名单的微信接口，所以根本不需要它。
5. **AI（可选）**——默认 Workers AI，不用 key；也可以填自己的 OpenAI 兼容接口。

跑完向导会打印一次、且只打印一次：

- 店铺地址、店长后台地址和**店长口令**（`/admin` 的登录口令，只显示这一次）
- 公众号后台要填的三项：服务器地址（URL）、令牌（Token）、消息加解密密钥（EncodingAESKey）

**请当场记下来，存进密码管理器。** 向导不把这些写进任何文件，关掉终端就找不回来了，
只能重新生成（见“出了问题”）。

然后向导会自动：建 D1 / R2 / Queue → 跑 migration → 写种子菜单 → 部署 Worker → 冒烟自检
（`/__health` 和首页都返回 200 才算通过）。

中途断了怎么办：`npx @marktube/create-dac-shop resume`，从上次断的地方继续，
不用重头来。已经设好的 secret 不会存文件，resume 时会重新问你要一次（只问缺的）。

## 第三步：打开域名验证

店铺只在自定义域名上提供服务：`wrangler.toml` 里 `workers_dev = false`、
`preview_urls = false`（2026-12-24 安全审计），`*.workers.dev` 地址打不开是
故意的——这样挂在自定义域名上的 Access / WAF / 限流规则才不会被绕开。
如果域名还没绑到 Worker，先在 Cloudflare 控制台 → Workers → 你的 Worker →
Settings → Domains & Routes 里把域名加为 Custom Domain，再打开验证。

浏览器打开 `https://你的域名/`，应该看到店铺首页；点“去点单”，下一单，
再到 `https://你的域名/admin` 用刚才的口令登录，看订单进来没有。

**注意：** Cloudflare 的 secret 写入后要 3–5 分钟才全网生效。刚装完如果公众号回调验证失败、
或者后台登录提示口令不对，先等几分钟再试，不要反复改配置（见 `docs/cf-auto-deploy.md` §6.2）。

## 30 分钟之后（可选步骤，不着急）

- **公众号**：把向导最后打印的三项填进公众号后台 → 设置与开发 → 服务器配置，
  再在公众号里发“菜单”试试。
- **AI 回答**：默认的 Workers AI 已经能答长问题；想换模型或换接口，在 `/admin` 设置或
  Worker Secrets 里改，不用重装。
- **商品图片**：在 `/admin` → 菜单里点商品，上传图片（PNG / JPEG / WebP，5 MB 以内），
  图片存在你自己的 R2 桶里。
- **公众号二维码**：在 `/admin` → 设置里填 `公众号二维码图片 key`（先把二维码图片传到 R2，
  再把 key 填进去），首页就会出现“关注公众号”小块。没填之前首页什么都不显示，
  不会有破图、不会有占位符。

## 常用命令

```bash
npx @marktube/create-dac-shop doctor    # 体检：token、D1、R2、Worker、Secrets（只查名字）、域名可达
npx @marktube/create-dac-shop upgrade   # 拉最新代码、补 migration、重新部署
npx @marktube/create-dac-shop backup    # 把 D1 的订单和设置导出到本地文件
npx @marktube/create-dac-shop rollback  # 回到上一个 Worker 版本 / 从备份恢复
```

先演练一遍（不建任何真实资源）：

```bash
npx @marktube/create-dac-shop --dry-run --non-interactive --dir /tmp/demo-shop
```

## ⚠️ 安全警告：永远不要把 secret 贴给 AI Agent

**不要把 Cloudflare API Token、公众号的 Token / EncodingAESKey / AppSecret、
店长口令、任何 API Key，粘贴到和 AI Agent 的聊天里——包括向导本身的聊天。**

为什么：聊天记录会被保存、被转发、被用来训练、被截屏；一旦贴出去就收不回来，
只能全部轮换。你可以把**这份文档**交给任何一个 AI Agent，让它替你跑向导、
读报错、改配置——但 secret 永远只由你自己在终端里输入，或者走操作系统的
环境变量（`CLOUDFLARE_API_TOKEN`），不要经过聊天。

向导自己的规矩（你可以拿来对照）：

- Token 和 secret 只在内存里停留，**不写进状态文件**（`.dac-shop-init.json`
  里只有 id、名字和“哪步做完了”；文件里一旦出现 secret 的 key，向导会拒绝加载它）。
- Secret 只在终端里**打印一次**（最后那组信息），不记日志、不进仓库。
- `doctor` 查 Secrets 时**只查名字**，Cloudflare 本来就不返回 secret 的值。
- 轮换 secret 时，新旧两端要一起改（公众号后台 + Worker Secrets），改完等 3–5 分钟再生效。

如果你已经不小心把某个 secret 贴进过聊天：立即去 Cloudflare 控制台轮换它
（API Token 直接删了重建；公众号的 Token / EncodingAESKey 在公众号后台重新生成，
再同步改 Worker Secrets；店长口令用向导重新生成）。轮换完之前不要再用旧值。

## 出了问题

- **向导报 403**：token 权限缺了，对照上面的表补权限、重新生成 token。
- **部署报 `wrangler deploy` 失败**：先看报错的前两行；常见的是 `wrangler.toml`
  里的 id 和实际建出来的资源对不上——`doctor` 会告诉你是 D1、R2 还是 Queue 那一步缺了。
- **公众号回调验证失败**：先等 3–5 分钟（secret 生效延迟）；再检查三项是不是原样粘贴的，
  有没有多出空格或换行。
- **`/admin` 登录不上**：口令只打印一次，找不回来就只能重新生成（跑 `resume` 会重新生成口令并打印一次）。
- **想换店名 / 改价格 / 下架商品**：都在 `/admin` 里做，不用跑向导、不用重新部署。
  下架和售罄是两回事：售罄还显示（置灰），下架直接从点单页消失，随时可以上架恢复。
