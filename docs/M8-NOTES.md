# M8 — 安装向导 + 发布准备（2026-12-03，分支 `m8-wizard`）

M8 做了两件事：① 让一个陌生人能自己装出一个店（`create-dac-shop` 向导）；
② 把三处店主刚报的店面问题和两处新报的问题一起修了（下架、售罄卡片、标题、商品图、公众号二维码）。
M7（企业微信日报）仍被阻塞——店主 2026-12-03 说企业微信暂时不接。

> **部署前必读（公众号二维码）：** 店主 2026-12-03 已把公众号二维码图片传到 R2
> （`images/56271eb2934e-wechat-qr.jpg`），并把线上 D1 的 `brand.wechat_qr_image_key`
> 设成了这个 key。M8 的首页渲染读的正是这个 setting 名，所以 M8 代码一上线，
> 首页就会出现二维码，不用再改 D1。
>
> **种子不会洗掉它：** 现在的 `scripts/seed.sql` 里根本没有 `brand.wechat_qr_image_key`
> 这一行（`settingsFromSeedBrand` 会跳过空值，而示例 brand.json 里没有这个 key），
> 而且种子用的是 `INSERT … ON CONFLICT(key) DO UPDATE`——只动种子里有的 key。
> 所以把完整种子应用到线上 D1 **不会**洗掉线上的二维码 key。向导的 provision 步骤
> 也一样：它只覆盖 brand.name / brand.name_en / price.unit / price.minor_unit /
> fulfillment.modes / shop.timezone / shop.locale 这 7 个 key。
>
> 但要留个心眼：**如果以后某个示例的 brand.json 里给 `wechat_qr_image_key` 填了非空值，
> 再把那份种子应用到线上，就会覆盖线上的 key。** 部署清单里应加一条：应用种子后，
> 检查 `brand.wechat_qr_image_key` 还是不是 `images/56271eb2934e-wechat-qr.jpg`，
> 不是就重新设回去。全新安装的种子里二维码 key 是空的（店主还没给图的时候就是这样设计的），
> 新店主需要在 `/admin` → 设置里自己填。

## 1. 向导 `cli/`（`@marktube/create-dac-shop`，不是 `dac`——npm 上已被占）

- 只有 `node:readline`，零新依赖。`cli/src/`：`validate.ts`（token 40 字符、域名、IANA 时区、
  价格单位、AppID `wx`+16 hex、AESKey 43 位、存储 key、取餐方式）、`secrets.ts`（生成
  WeChat Token 32 hex、店长口令，沿用 `scripts/gen-admin-passphrase.mjs` 的 SHA-256 加盐方案）、
  `sql.ts`（能认字符串/反引号/注释/`''` 转义的 SQL 切分器）、`state.ts`（步骤机 + 状态文件）、
  `prompts.ts`（ReadlinePrompter，TTY 下 secret 输入不回显；StaticPrompter 供测试）、
  `cf.ts`（Cloudflare REST 客户端：验 token、D1/R2/Queue、Worker Secrets 只读名字、版本、
  部署）、`mock.ts`（内存 mock，D1 查询返回真实的“语句数组”形状）、`runner.ts`、
  `wizard.ts`（9 步：token / shop / storage / wechat / ai / provision / deploy / smoke / finish；
  secret 只在内存里，finish 步骤打印一次）、`doctor.ts`（体检）、`commands.ts`
  （upgrade / backup / rollback / restore）、`index.ts`（init / resume / doctor / upgrade /
  backup / rollback，`--dry-run` / `--non-interactive` / `--state` / `--dir` / `--example` /
  `--version` / `--file` / `--restore` / `--template`）。
- 向导不收 AppSecret（零 access_token 设计）；不碰线上 D1 / Worker / 任何线上 secret；
  dry-run 全程走内存 mock，磁盘上什么都不写（连 `/tmp/demo-shop` 目录都不会建出来）。
- `DRY_RUN_TOKEN` / `DEFAULT_DRY_RUN_ANSWERS` 本来放在 `cli/src/index.ts` 里——但那个文件
  顶层就跑 `main()`，测试一 import 就会挂起。M8 把它俩移到了无副作用的 `cli/src/dry-run.ts`，
  `index.ts` 改为 import。

## 2. /admin 品牌编辑

- 新文件 `adapters/web/brand-settings.ts`：`BRAND_SETTINGS_FIELDS`（17 个字段：
  brand.name / name_en / slogan / slogan_en / story / story_en / tagline / tagline_en /
  intro / intro_en / hero_image_key / hero_image_key_desktop / **wechat_qr_image_key** /
  shop.address / opening_hours / contact / contact_en）+ `validateBrandFieldValue`。
  一个列表同时驱动设置表单和服务端校验，两边不会漂移。
- `parseSettingsBody` 接受这些 key（空值=清空该字段）；`renderAdminSettings` 多了一个
  `brand-form`，走现有的 settings 保存路径。price.unit / minor_unit / timezone 故意不放进来
  （前者是装机时的货币配置，后者改了会影响所有时间戳的渲染）。
- 种子重构：`seedSql(brand, menu, nowMs, sourceLabel)` 成了唯一的种子 SQL 来源；
  `scripts/make-seed-sql.mjs` 改为调它并接受示例目录参数；`scripts/seed.sql` 重新生成，
  和之前逐字节相同（只差表头和时间戳）。第二个示例的种子生成 21 行 / 16 条 INSERT，
  内容行里没有咖啡词。

## 3. 类型检查（`npm run typecheck`）

- 加了 `typescript@5` + `@types/node@24`（devDependencies）和 `typecheck` 脚本；
  `tsconfig.json` 的 include 加了 `cli/**/*.ts`，`allowImportingTsExtensions: true`
  （仓库 import 都带 `.ts` 后缀）。
- 从 75 个错误修到 0。顺带修了一个真 bug：`adapters/web/handlers.ts` 里订单项的
  options 快照展开的是 `found`（`{group_id, label, price_delta}`），丢了选中的
  `option_id`——现在存 `{ option_id, label, price_delta }`。
- 修的过程中发现的两个向导 bug（见 §7）也在这次一起修了。

## 4. 店面修复（本次一起进分支）

### 4.1 Tab 标题去重（`adapters/web/render.ts` `pageShell`）

首页标题原来是“第一深情咖啡厅 - 第一深情咖啡厅”。`pageShell` 现在判断：
`title` 和当前语言的品牌名相等时，不加 ` - {brandName}` 后缀。
其他页（点单、订单详情）照常带后缀。英文首页同样去重。

### 4.2 /admin 菜单加商品图片（`admin-render.ts` + `admin.ts`）

- 新增、编辑表单都有了文件选择框（PNG / JPEG / WebP，5 MB 以内），编辑表单还预览当前图片。
- 新接口 `POST /api/admin/upload-image`（店长 session + CSRF，和其他 admin API 同款）：
  multipart/form-data、一个图片文件，非图片 / 超 5 MB / 没文件都 400；
  key 是 `images/<12 位 hex>-<处理过的文件名>`，PUT 到 R2，返回 `{ "image_key": "<key>" }`。
  没有配 R2 绑定时返回 503。表单 JS 先上传（只在选了文件时），再把返回的 key 以 `image_key`
  放进商品创建/更新的 body 里。
- `productInputFromBody` 接受 `body.image_key`（字符串、≤200 字符、非空时必须匹配
  `^images/[A-Za-z0-9._-]+$`，否则 400）；更新时不传就保留旧 key，新建时不传就是 null。
- 注意：上传接口是 multipart，不走 JSON body 的解析路径——`handleAdminRequest` 里在 JSON
  解析之前单独分流，CSRF 只认 `x-csrf-token` header（multipart 表单没有 JSON 的 `_csrf` 字段）。

### 4.3 公众号二维码（只准备，不造图）

- 新品牌设置 `brand.wechat_qr_image_key`（默认空），走现有的 brand-settings 模式，
  在 `/admin` → 设置里和其他品牌图片 key 一样可编辑。
- 只有 key 非空时首页才渲染：intro 区联系方式那行附近一个小块“关注公众号”+ 图片
  （`/assets/<key>`），中英文页都有。key 为空时什么都不渲染（无破图、无占位符）。
- 店主已提供二维码图并设好线上 D1（见文首的部署前必读）；M8 代码上线即显示。

### 4.4 FIX A：售罄卡片的输入框还可点（`render.ts` `productCardHtml`，纯 UX）

加入按钮本来就是 disabled 的，但选项 radio、数量 +/− 按钮、单品备注框还能点、能打字。
现在 `soldOut` 时这三处都加 `disabled`。**服务端本来就会拒绝含售罄行的订单，
所以这只是 UX 修复，不是安全修复。**

### 4.5 FIX B：下架 / 上架（新状态，区别于售罄）

- 新 migration `migrations/0005_m8_listed.sql`：`ALTER TABLE products ADD COLUMN listed
  INTEGER NOT NULL DEFAULT 1;`。已加进 `package.json` 的 `db:check` 和 4 处测试里
  手写 migration 列表（`test/helpers.ts`、`test/d1.test.ts`、`test/m4.test.ts`、
  `test/seed.test.ts`——这四处是重复的手写列表，见 §8 的跟进项）。
- `ProductRow` / `ProductInput` 加 `listed: number`；`ShopDb` 新增
  `listListedProducts()`（只返回 `listed = 1`）和 `setProductListed()`；
  D1 和内存实现都改了；`upsertProduct` 写 `listed`。
- 店面查询（`GET /api/menu`、`/order`、首页 `?view=menu`、`POST /api/orders` 的菜单索引、
  AI 菜单文本）一律用 `listListedProducts()`；`/admin` 菜单列表仍用 `listProducts()`（全量）。
- 新接口 `POST /api/admin/products/:id/listed`（`{listed: 0|1}`，店长 + CSRF，
  和 `/available` 同款；商品不存在 404）。`/admin` 菜单里每个商品多了 下架/上架 按钮，
  摘要行在 `listed === 0` 时显示 已下架。编辑商品不改 `listed`（下架状态不会被编辑悄悄恢复）。
- 售罄和下架的区别：售罄（available=0）还显示、置灰；下架直接不出现，随时可上架恢复。

## 5. 文档

- `docs/cf-auto-deploy.md` 新增 §6 两条教训：① workerd 的 `node:crypto` 不是全的
  （`createDecipheriv` 没实现，只有真机测试能发现；Node 测试过不算过）；
  ② secret 写入后要 3–5 分钟才全网生效——只看 200 不算，要看行为。
- 新 `docs/ONBOARDING.md`（中文）：承诺原话是“已有 Cloudflare 账号与域名时，30 分钟出一个网页点单站”
  （公众号、AI、图片是之后的可选步骤，不承诺 30 分钟全装完）；列了向导需要的
  Cloudflare API token 权限；重点警告：**永远不要把 secret 贴给 AI Agent**——
  可以把文档交给任何 AI Agent 跑向导，但 secret 只由店主自己在终端里输。
- `examples/second-shop` 已验证：街角纸间书店（Corner Paper Bookshop），只到店自取，
  笔记本/笔/书，没有咖啡商品、没有 dac-shop 身份泄露（“咖啡”二字只出现在 meta 里
  声明“这是非咖啡示例”的注释中）。不用改。

## 6. 测试与验证（命令与结果）

```bash
npm test                # 174 pass, 0 fail（原来 157 + M8 新增 17）
npm run typecheck       # 通过（tsc --noEmit，0 错误）
npm run db:check        # schema OK（0001–0005 全量建表）
bash scripts/check-no-dac-leak.sh   # OK: no shop identity in core/ or adapters/
node cli/src/index.ts --dry-run --non-interactive --dir /tmp/demo-shop
```

新增 `test/m8.test.ts`（17 个）：校验规则（token 40 字符、域名、时区、价格单位、
AppID、AESKey、存储 key、取餐方式）；状态机推进 + resume；状态文件含 secret key 被拒绝；
doctor 全绿 mock / token 失效 fast-fail / 缺表提示 / secrets 只报名字不报值；
dry-run 端到端（9 步全走完、mock 里真的建了 D1 并写了种子、磁盘上什么都没写、
would-be 的 wrangler.toml 里不含 secret）；品牌设置保存 + 坏图片 key 400；
标题去重（中英）；上传接口（接受小 PNG 返回合规 key；拒非图片/超大/缺文件/无 CSRF；
无 R2 绑定 503）；upsert 存 image_key / 不传保留旧 key / 坏 key 400 且不覆盖；
二维码（空 key 不渲染、有 key 渲染 `/assets/` URL，中英）；FIX A（售罄卡片全部 disabled，
在售卡片一个都没有）；FIX B（migration 0005 内容 + 种子默认 listed=1；
下架后菜单/点单页消失、`/admin` 还在且标 已下架、listed=1 恢复、404/400；
售罄仍显示置灰、编辑不恢复下架）。

Dry-run 向导输出（`--dry-run --non-interactive --dir /tmp/demo-shop`，secret 值已打码——
向导只打印一次，文档里不复现）：

```
(dry-run) 会从 <仓库根目录> 脚手架：package.json, wrangler.toml, tsconfig.json, src, core,
adapters, migrations, examples, scripts, README.md, README_CN.md, LICENSE

== token == … Token OK (account mock-account-id).
== shop == Shop: 我的咖啡店 / shop.example.com / CNY / pickup / Asia/Shanghai
== storage == 存储：R2 直连。
== wechat == 公众号信息已收（只在内存中，provision 步骤会把它设为 Worker Secret）。
== ai == AI：Workers AI（不用 key）。
== provision == D1 已建：dac-shop (mock-d1-1)。R2 桶已建：dac-shop-assets。
Queue 已建：dac-shop-ai。Queue 已建：dac-shop-ai-dlq。
迁移已跑：0001_schema.sql（26 条语句）。0002_m2_ordering.sql（6 条）。
0003_m2_3_i18n.sql（3 条）。0004_m6_ai.sql（1 条）。0005_m8_listed.sql（1 条）。
种子已写入（示例：dac）。店铺配置已按你的回答写入 settings。wrangler.toml 已按新资源写好。
Secret 已设：ADMIN_PASSPHRASE_HASH / ADMIN_PASSPHRASE_SALT / WECHAT_APPID /
WECHAT_ENCODING_AES_KEY / WECHAT_TOKEN（只记名字，不打印值）。
== deploy == Worker 已部署。
== smoke == 冒烟自检通过：https://shop.example.com/__health 200，https://shop.example.com/ 200。
== finish == 安装完成。下面这组信息只打印一次……（店长口令、公众号 Token、EncodingAESKey
三项均已打码，见终端原输出）
完成 9 步：token, shop, storage, wechat, ai, provision, deploy, smoke, finish。
(dry-run) 以上全部走内存 mock，没有建任何真实资源。
```

干跑后检查：`/tmp/demo-shop` 目录根本不存在（什么都没写到磁盘）。

## 7. 修的过程中发现并修掉的 bug（不在原计划内）

1. **`DRY_RUN_TOKEN` 只有 38 个字符**（校验要 40 个）：向导 token 步骤死循环提问，
   把 11 个静态答案耗光后崩溃（`Invalid array length`）。已补到 40 字符并加了校验。
   教训：静态答案耗尽时 `StaticPrompter` 默默返回 `""`，带 `while (!isValid…)` 的步骤会无限循环——
   以后给 StaticPrompter 加答案耗尽就抛错的保护（未做，见 §8）。
2. **dry-run 读不到 migration**：dry-run 只宣布脚手架、不真拷文件，但 provision 步骤
   直接去目标目录读 `migrations/`，报 `ENOENT … scandir '/tmp/demo-shop/migrations'`。
   修法：向导新增 `sourceDir`——dry-run 时只读输入（migration / 示例种子 / wrangler.toml 模板）
   从模板目录（仓库根目录）读；写操作（渲染好的 wrangler.toml、状态文件）仍以项目目录为准，
   dry-run 下只记录、不写入。真实运行时 sourceDir 就是项目目录（脚手架拷过去的副本，店主可改）。
3. **`loadState` 的 secret 检查是子串扫描**：它对整个序列化后的 state 做
   `includes('"token"')`，而合法 state 的 `done: ["token", …]` 里就有这个字符串——
   导致**任何跑完 token 步骤的 resume 都会被拒绝**。改成递归只查 key，不查 value。
   另：`adminPassphrase` 这个 key 名不在禁用列表里（列表只有 `passphrase`），测试已改用
   列表里的 key；如需更严，应把 `*passphrase*` 这类后缀匹配也加进去（未做，见 §8）。
4. **测试里手写 migration 列表漏了 0005**：`test/d1.test.ts` 有自己的 `liveDb()`，
   只跑 0001–0004，导致 `listListedProducts()` 在真实 SQL 上报 `no such column: listed`、
   两个 d1 测试 500。`test/m4.test.ts`、`test/seed.test.ts` 同样漏了。已全部补上。
5. **`MenuError` 构造参数顺序**：`new MenuError(code, message)`，不是 `(message)`——
   新写的 `imageKeyFromBody` 一开始写反了，typecheck 抓到，已改。

## 8. 故意没做的 / 没法验证的（店主侧验证）

- **没有在真实 Cloudflare 账号上跑过向导**：dry-run 只证明了 mock 路径。第一次真跑
  建议店主先用一个测试域名 / 测试 Worker 名走一遍 `init`，确认 token 权限无误后再给正式域名。
- **没有做“两个不会编程的人部署测试”**：ONBOARDING.md 是按向导实际行为写的，
  但是否真能让非程序员 30 分钟装出来，需要店主找人实测。
- **没有发布到 npm**：`@marktube/create-dac-shop` 还没 publish，`npx` 命令现在跑不起来；
  仓库内用 `node cli/src/index.ts`。发布是 M9 的事。
- **没有在微信里点开验证**：上传接口、标题去重、下架、二维码渲染都只在 Node 测试里验证了
  HTML/JSON；真机（尤其微信内置浏览器）的表现需要店主在手机上看一眼。
- **StaticPrompter 答案耗尽不报错**（§7 第 1 条的教训）：没加保护，后续可加。
- **migration 列表四处手写**（§7 第 4 条）：`test/helpers.ts`、`test/d1.test.ts`、
  `test/m4.test.ts`、`test/seed.test.ts` 各写了一份 0001–0005 的列表；下次加 migration
  还会漏。后续应抽成一个共用的 `applyMigrations(db)` helper。
- **M7 仍阻塞**：企业微信日报需要 `WECOM_WEBHOOK_URL`，店主已说企业微信暂时不接。
- **Secret 轮换仍 pending**：公众号 Token + EncodingAESKey 2026-12-02 漏进过聊天记录，
  店主当时说先不要变；本次 M8 没有动它。

## Live verification (2026-12-03 ~21:11, main 9d0cb1b)

- Migration 0005 applied to live D1 (`listed` column, all 9 products listed=1). Seed 40/40 ok; `brand.wechat_qr_image_key` survived the seed (`images/56271eb2934e-wechat-qr.jpg`).
- Homepage: `<title>第一深情咖啡厅</title>` — duplication gone. QR block present (4 matches for `wechat-qr` / 关注公众号）. Menu API: 9 products, all listed.
- FIX A verified live: banana-latte temporarily set available=0, /order showed its card with note input disabled, all 5 option radios disabled, both qty buttons disabled, add button disabled; restored to available=1 afterwards (D1 confirms).
- New endpoints exist and require admin auth: `POST /api/admin/upload-image` and `POST /api/admin/products/:id/listed` both return 401 UNAUTHORIZED without a session.
- Not yet verified live: a real admin image upload through the form, a real delist/relist round-trip through /admin, the wizard against a real Cloudflare account, the two-non-programmer deploy test. Those are owner-side or M9 items.
