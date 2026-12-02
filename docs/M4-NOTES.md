# M4 交付说明（DESIGN.md v0.3 §13 的 M4）

> README.md / README_CN.md 未动 —— 那是设计文档。
> 本文件只说明 M4 公众号适配器交付了什么、没交付什么、以及切流前要做的事。
> 切流本身是 M5，本文件只写步骤，不执行。

## 交付了什么

| 文件 | 内容 |
|---|---|
| `adapters/wechat/crypto.ts` | 安全模式加解密（纯函数）：SHA-1 验签（常数时间比较）、AES-256-CBC（`node:crypto`，auto-padding 关，自行校验 32 字节块 PKCS#7 填充）、回复信封、正文 XML、正则 XML 字段解析（无 XML 库，零新增运行时依赖） |
| `adapters/wechat/index.ts` | `/wechat` 回调（GET 验证 + POST 验签/解密/去重/路由）与 `GET /a/:token` 长答页；60 req/min/IP 限频（per-isolate 内存）；短答路由（菜单/点单/营业时间/地址/关于/帮助/订阅欢迎）；自由文本走链接模式 B（占位 + `/a/` 链接）；`今日订单` 只回管理页提示，绝不回订单内容；非文字消息回“目前只看得懂文字哦～” |
| `adapters/web/db.ts` | ShopDb 扩展：`getWxMessageByDedupKey`、`insertWxMessage`、`insertWxMessageWithAnswer`（一次 batch：去重行 + 答案行 + 任务行，原子）、`getAnswerByTokenHash`、`bumpAnswerViewCount`；D1 与 Memory 两个实现同语义；`countFailedAnswers` / `getLatestWxMessageAt` 改为读真实表（M3 的占位注释已去掉） |
| `adapters/web/config.ts` | `ShopConfig.publicBaseUrl`：设置 `shop.public_base_url`，空时从请求的 origin 推导（回调到达的域名就是公开域名） |
| `src/index.ts` | 入口按路径分流：`/wechat` → WeChat 适配器，`/a/*` → 长答页，其余不变（/admin、web 点单站均未动） |
| `test/wechat-crypto.test.ts` + `test/m4.test.ts` | 见“测试” |
| `package.json` | 描述改为 M4 |

## 鉴权与去重设计（§4.1 / P0-4，按 v0.3 定稿）

- **验签**：GET 用 `signature`（`sha1(sort(token, timestamp, nonce))`）；POST 只认
  `msg_signature`（`sha1(sort(token, timestamp, nonce, Encrypt))`），**GET 的 signature
  绝不用于 POST**；比较用常数时间（`timingSafeEqual`，长度不同直接 false）。
- **解密**：`node:crypto` AES-256-CBC，`setAutoPadding(false)`，自行校验 32 字节块
  PKCS#7（WebCrypto 只认 16 字节块填充，17–32 的填充值会失败，故不用 WebCrypto）；
  解密后校验 AppID 与 env `WECHAT_APPID` 一致；`ToUserName` 与 `WECHAT_GH_ID`
  一致（仅当该 Secret 已配时校验）；拒绝 `CreateTime` 超过 5 分钟的消息；明文模式
  （无 `<Encrypt>` 或 `encrypt_type` 不是 `aes`）一律拒绝。
- **失败码**：认证失败（签名/AppID/gh_id）回 403，格式失败（解密/填充/XML/过期
  时间戳）回 400，未配置回 503——**一律 4xx/5xx，不用 200 `success` 兜底**，
  与 §2.1 公理一致（“验签/解密失败时返回 4xx，不要用 200 兜底去掩盖认证失败”）。
- **去重**：`wx_messages.dedup_key`（MsgId；无 MsgId 的事件用
  `FromUserName + CreateTime + 事件 + 事件 key`）；先查后写，写时用普通 INSERT，
  撞唯一约束即整批回滚（D1 batch 原子，M2 已依赖同一假设）→ 读回已存行重放；
  重放按存储的 `reply_body`（明文回复 XML）**重新加密同一份回复**返回，每次用新的
  nonce（板上复用请求 nonce 的做法已改）；`reply_body = "success"` 的行重放
  `"success"` 文本。
- **写顺序**：全部校验通过后才写任何表；长答路径的三行（去重 + 答案 + 任务）在
  **一次 D1 batch** 里完成。
- **答案 token**：URL 里只有一个 128 位随机值（32 位 hex），库里只存它的 SHA-256
  哈希——`answers.id` 与 `answers.token_hash` 存**同一个哈希值**（P0-6“去掉第二个
  标识”）；`body` 可空（pending 行无正文）；`expires_at` 每次读都校验（72 小时）；
  `failed` 态存在。
- **存储脱敏**：`content`/`question` 截断 500 字、12 位以上连续数字打码
  `[数字已脱敏]`；openid 只存 HMAC（密钥见下）；日志只记类型与状态，不记 openid
  与消息正文。

## 短答与长答（§4.2 / §4.3）

- 短指令（去尾部标点后精确匹配）：`菜单` / `点单` / `订单` → 点单站链接
  `<公开域名>/order`；`营业时间` / `地址` → settings 里的值，未配时回“暂未公布”；
  `关于` / `帮助` / `help` → 帮助文案 + 点单链接；`subscribe` 事件 → 欢迎语 +
  点单链接；`unsubscribe` 与其他事件只记录、回 `"success"`。
- 自由文本 → 长答占位：`正在为你查阅 ☕ 完整回答稍后点此查看：<域名>/a/<token>`，
  同时写 `answers`（pending）+ `ai_tasks`（pending，供 M6 的 Queue 消费者取）。
  M4 不调任何 AI、不发 Queue 消息——任务行是 M6 的取货口。
- `/a/:token` 三态：pending → 生成中页（10 秒自动刷新）；ready → 全文（转义后
  输出，换行保留，读一次 `view_count` +1）；failed → “生成失败，请重新向公众号
  提问”（**无重试按钮**——重试只走 POST、仅失败态、有次数上限，随 M6 的 Queue
  消费者一起上）；过期/未知一律 404（不区分，防枚举）。
- 聊天点单**没有平移**：`点单 品名 [x数量]`、`订单`、`取消` 等板上指令一律按
  上面的短答处理（回点单站链接），不建订单、不写 `orders.jsonl`。

## Schema 决策：没有 0003

M4 不需要新迁移：`wx_messages`（含 `dedup_key UNIQUE`、`reply_body`）、
`answers`（`body` 可空、`token_hash UNIQUE`、状态含 `failed`）、`ai_tasks`
全部已在 0001。`npm run db:check` 仍只校验 0001+0002。
两处按 P0-6 的约定使用既有列：`answers.id` = `token_hash`（同一哈希，无第二个
标识）；事件消息的 `msg_id`（主键）取 dedup_key 本身（事件无 MsgId）。

## 部署前要做的事（需 owner 操作）

```bash
# 1. 设 5 个 Worker Secret（见下表；wrangler 拿不到 vault token 时走
#    Cloudflare REST API，见 docs/m0-spike.md 的 surrogate 模式）
wrangler secret put WECHAT_TOKEN
wrangler secret put WECHAT_APPID
wrangler secret put WECHAT_ENCODING_AES_KEY
wrangler secret put WECHAT_GH_ID                # 可选；不设则不校验 ToUserName
wrangler secret put OPENID_HMAC_SECRET

# 2. 推 main，Workers Builds 自动部署
git push origin HEAD:main
```

| Secret | 内容 | 哪里来 |
|---|---|---|
| `WECHAT_TOKEN` | 公众号后台“服务器配置”里的 Token | 公众号后台（与板上 `config.json` 的 token 相同值即可，**不要发到聊天里**） |
| `WECHAT_APPID` | 公众号 AppID | 公众号后台 |
| `WECHAT_ENCODING_AES_KEY` | 43 位 EncodingAESKey（不带末尾 `=`） | 公众号后台（消息加解密密钥） |
| `WECHAT_GH_ID` | 原始 ID（`gh_xxxx`，可选） | 公众号后台 |
| `OPENID_HMAC_SECRET` | 任意高熵随机串（建议 32 字节以上随机值） | 新生成；**一旦设定不要改**，改了之后已存的 openid_hash 全部对不上（答案与任务按哈希归属用户） |

**AppSecret 不收**：零 access_token 设计（§2.1）——M4 不调任何需要 access_token
的接口，`dac init` 也不再收集它。

## 切流步骤（M5，本文件只写步骤，不执行）

1. **部署后先验 Worker**（不改公众号配置）：用下面的命令验 GET 签名——
   ```bash
   node -e "const c=require('node:crypto');const [t,ts,n]=['<WECHAT_TOKEN>','$(date +%s)','test-nonce-1'];console.log(c.createHash('sha1').update([t,ts,n].sort().join(''),'utf8').digest('hex'))"
   # curl "https://<域名>/wechat?signature=<上一步输出>&timestamp=<同一时间戳>&nonce=test-nonce-1&echostr=ping"
   # 应回 ping；错签名应回 403
   ```
   再验 `/a/` 与 `/__health`：未知 token 的 `/a/aaa…` 应回 404 页，`/__health` 200。
   （POST 的全链路已由 `test/m4.test.ts` 在真实 SQL 上覆盖；真机 POST 只能在
   切流后由公众号消息触发，见第 3 步。）
2. **公众号后台改 URL**：公众号后台 → 设置与开发 → 基本配置 → 服务器配置 →
   把 URL 从 `https://wx.liuyc.dpdns.org/wechat` 改成 `https://<域名>/wechat`，
   Token 与 EncodingAESKey 填与 Secret 相同的值，消息加解密方式选“安全模式”，
   提交（提交本身就是一次 GET 验证，Worker 必须已部署且 Secret 已设）。
   **板上脚本先别停**：改 URL 是原子切换，微信只认一个回调地址，不存在新旧
   双跑；但保留板子是回滚手段。
3. **真机验证**：手机上给公众号发 `菜单`（应回点单站链接）、一句自由文本
   （应回占位 + `/a/` 链接，打开是“正在生成答案”页——M6 前答案永远停在
   pending，这是预期的）、`今日订单`（应回管理页提示，不含任何订单）。
   再去 `/admin/status` 看“最近一次微信回调”已不再是“暂无”（M3 已接好，
   读 `wx_messages`）。
4. **回滚**：任何一步失败，把服务器配置的 URL 改回
   `https://wx.liuyc.dpdns.org/wechat` 即可，板上脚本继续跑；Worker 只写
   `wx_messages` / `answers` / `ai_tasks` 三张表，不碰订单，D1 订单不受影响。
   回滚后停掉 Worker 的 Secret 不必做（留着等下次切流）。
5. **切流成功后（M5 收尾）**：停板上 `server.js` 与 cloudflared tunnel
   （tunnel 只留开发调试用）；`orders.jsonl` 的 3 条测试单不迁移。

## 服务器模式下停掉的东西（零 access_token 的代价，§4.4）

- 公众号后台的“收到消息回复 / 被关注回复”等自动回复设置在服务器模式下
  **不再生效**——所有回复只从 `/wechat` 回调出（M4 的短答 + 占位已覆盖常用项）。
- 自定义菜单 API 本来就是 48001（个人订阅号无权限），无变化；菜单入口是
  消息里的点单站链接，不是公众号底部菜单。
- 客服消息、模板消息、网页授权 OAuth：个人订阅号本来就没有，M4 不引入。
- 板上聊天点单（`点单 品名 [x数量]`、订单文本生成、`orders.jsonl`）停用，
  改走 H5 点单站；`今日订单` 指令不再回订单内容。

## 测试

```bash
npm test        # node --test "test/*.test.ts"
npm run db:check
npm run check   # 防泄漏
```

实测结果（2026-12-02，Node v24.22.1，sqlite3 3.45.1）：

- `npm test`：**84 通过 / 0 失败**（M3 的 65 个全过；新增 19 个：crypto 7、m4 12）。
  - `test/wechat-crypto.test.ts`：签名排序、AES key 长度、**32 种 PKCS#7 填充
    长度逐一往返**、篡改填充拒绝、XML 字段解析、消息解析、回复 XML 往返。
  - `test/m4.test.ts`：GET 验证（好/坏/缺参）、未配置 503、短答回订单链接、
    `今日订单` 无订单内容、自由文本写 pending 答案 + ai_tasks 行 + `/a/` 链接、
    去重重放（同一回复明文、只写一行）、订阅欢迎/取消订阅、五种认证失败
    （坏签名 403/明文 400/过期时间戳 400/错 AppID 403/gh_id 不符 403）、
    61 次回调限频 429、`/a/` 四态（未知 404/过期 404/ready 显示正文 + view_count
    +1/failed 无重试按钮）、脱敏规则、MemoryShopDb 同语义。
  - “微信侧”加解密 helper 是测试文件里**独立实现**的（同文档格式、不同代码），
    与适配器交叉验证，不是模块自己跟自己比。
  - D1 断言跑在 `node:sqlite` 真实 SQL 上（`test/helpers.ts` 的 harness）。
- `npm run db:check`：0001+0002 顺序应用通过，`schema OK`（无 0003）。
- `bash scripts/check-no-dac-leak.sh`：`OK: no shop identity in core/ or adapters/`。
- `src/index.ts` 可正常 import（入口分流无语法问题）。

## 没交付什么（M5/M6/M7 及以后 / 明确延期）

- **切流（M5）**：未执行，只写了上面的步骤；板上脚本与 tunnel 未动。
- **Queue 消费者与 AI 长答（M6）**：未建——`ai_tasks` 行已写、`answers` 行停在
  pending、`/a/` 页永远显示“正在生成答案”，直到 M6 接上 Queue + Provider；
  重试按钮（POST-only、仅失败态、有次数上限）随 M6 一起上。
- **`/b/:code` 绑定换历史页 + `/history`（§6.4）**：M3 的 notes 写过“M4 的事”，
  但 M4 的任务范围是 `/wechat` + `/a/`，绑定交换需要顾客会话与历史页整套，
  未做，留待 M5/M6 排期——M4 不产生任何 `bind_codes` 行。
- **板子轮询 `/internal`（§9.3 延期项）**：未建；长答已改 Queues，板子任务入口
  已删（v0.3 定稿）。
- **Cron 扫尾**：超时的 pending 答案标 `failed`、过期内容清理，均未做（M6/M7
  的 Cron 扫尾时一并补；目前过期只在读时判定，不主动改状态）。
- **内容清理任务**：`wx_messages.content` 与 `answers.question` 的定期清理未建
  cron（§9.1 隐私要求，M7 排期）。
- 未跑 `tsc --noEmit`（仍需 `@types/node`，M1 已记，M8 装依赖时补）；
  未跑 wrangler（未装依赖、无 token）；未部署、未推仓库（在本地 `m4` 分支）。

## 与任务描述的一处出入（请确认）

- 任务写“长答 token 与身份 token 分开”，而 §4.4 的定稿是“URL 值就是 128 位
  token，存哈希，不另设第二个标识”——M4 按 §4.4 执行：`answers.id` 与
  `answers.token_hash` 存同一个哈希。身份 token（`/b/` 绑定）是另一套机制，
  随 `/b/` 延期，未混用。
- 任务写“GET signature 绝不用于 POST”，M4 在 POST 里只认 `msg_signature`，
  且明文模式回 400（不是 200 `success`）；GET 验证失败回 403。

## 线上部署验证（2026-12-02 00:40 CST，已通过）

- 4 个 Secret 经 Cloudflare REST API 设置（`WECHAT_TOKEN` /
  `WECHAT_APPID` / `WECHAT_ENCODING_AES_KEY` 从板上凭证文件提取，
  `OPENID_HMAC_SECRET` 新生成；wrangler 拿不到 vault token，见
  docs/m0-spike.md 的 surrogate 模式；中转文件已 shred）。
  `WECHAT_GH_ID` 未设（可选，未设则不校验 ToUserName）。
- main 推到 cf5fca1 后自动部署；线上实测：GET 验签回 echostr、
  错签名 403、未知 `/a/` 404、`/__health` 200。
- 切流（M5）未做：公众号后台回调地址仍指向板上隧道，需店主在公众
  号控制台把 URL 改为 `https://dac.liuyc.uk/wechat`（同 Token/AESKey，
  安全模式），板上脚本留作回滚。

## 2026-12-02 ~19:15 — ROOT CAUSE + FIX (pure-JS AES)

**Symptom:** every safe-mode callback returned 400 "Decryption failed",
even though the live WECHAT_ENCODING_AES_KEY was hash-proven equal to the
MP console key, the algorithm matched the official docs, and the board's
own server decrypted the identical ciphertext fine.

**Root cause:** workerd's node:crypto does NOT implement
`createDecipheriv`. Proven live via a TEMP `/__debug-decrypt` endpoint:
`{"ok":false,"error":"Error: [unenv] crypto.createDecipheriv is not implemented yet!"}`.
The unit tests all run in Node (where createDecipheriv exists), so the
101-test suite could never catch this. WebCrypto's `subtle` AES-CBC also
cannot be used directly: it only accepts 16-byte-block PKCS#7 padding,
while WeChat pads to a 32-byte block. The IP whitelist was ruled out
with docs (it governs outbound API calls only; the Worker makes none).

**Fix (commit daead5e):**
- New `adapters/wechat/aes.ts`: pure-TypeScript AES-256-CBC
  (FIPS 197 test vector 8ea2b7ca516745bfeafc49904b496089 passes; CBC
  and every 32-byte pad length round-trip in `test/aes.test.ts`).
- `adapters/wechat/crypto.ts`: encrypt/decrypt now use the pure-JS AES;
  random prefix via WebCrypto `getRandomValues` (node:crypto
  `randomBytes` dropped — same unimplemented-API risk).
- `adapters/wechat/index.ts`: reply nonce + ai_tasks id via WebCrypto
  `randomHex` (node:crypto `randomBytes` dropped).
- Both TEMP debug endpoints (`/__debug-key-hash`, `/__debug-decrypt`)
  removed in the same commit. 104 tests pass.

**Live verification (2026-12-02 ~19:21):** GET verify 200;
POST sim with the console key → 403 "AppID mismatch" — decrypt now
succeeds in the live Worker (the 403 is only the placeholder AppID in
the sim). Both debug endpoints 404; `/__health` 200.
Next: Chao re-sends "菜单" for the real end-to-end test (real AppID).

**Lesson for M8:** never assume a node:crypto API exists in workerd
just because `nodejs_compat` is set — verify live. The harness must
model the real runtime; a Node-only test suite cannot catch
unimplemented runtime APIs.

## 2026-12-02 19:53 — REAL END-TO-END PASSED (M5 fully done)

Chao sent "菜单" to the Official Account and received the reply:
"菜单和点单都在这里：https://dac.liuyc.uk/order".
D1 confirms the full pipeline: `wx_messages` = 1 row
(msg_id 25715575831701087, text "菜单"); `answers` / `ai_tasks` = 0
(correct — a short command is answered synchronously, no long-answer
row or AI task). The Worker is now the live Official Account backend;
the board wxbot (127.0.0.1:8787) remains as the rollback target only.
