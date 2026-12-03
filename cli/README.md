# create-dac-shop — 安装向导

dac-shop 的安装向导（DESIGN.md §10.1）。一个命令，把这套框架装成你自己的店：

```bash
npx @marktube/create-dac-shop
```

向导会依次问五件事，然后建资源、跑迁移、部署、冒烟自检：

1. **Cloudflare API Token** —— 自动建 D1 / R2 / Worker / 绑定域名
2. **店名 / 品牌 / 域名 / 价格单位 / 取餐方式 / 时区** —— 写进 settings，不是写进代码
3. **存储** —— R2 直连（默认）或 FlareDrive（base URL + 账号 + token + 前缀）
4. **公众号 AppID / EncodingAESKey** —— 不收 AppSecret（零 access_token 设计）；可跳过
5. **AI Provider 端点与 Key** —— 文本 / 视觉分两个字段，都可选；默认 Workers AI（不用 key）

最后只打印一次：公众号后台要填的回调 URL / Token / AESKey 三件套，和店长后台口令。
**请当场记下来，不要发给任何人、不要贴进聊天记录。**

## 其它命令

```bash
create-dac-shop resume     # 中断后从上次断点继续（状态文件 .dac-shop-init.json）
create-dac-shop doctor     # 体检：token、D1/R2/Worker、迁移、Secrets（只查名字）、域名可达
create-dac-shop upgrade    # 拉最新代码，补跑新迁移，重新部署
create-dac-shop backup --file backup.json   # 备份 settings/products/orders 到本地文件
create-dac-shop rollback   # 回滚到上一个已部署的 Worker 版本
create-dac-shop rollback --restore backup.json  # 从备份文件恢复 settings/products/orders
```

## --dry-run

```bash
create-dac-shop --dry-run --non-interactive
```

全部步骤走内存 mock，不建任何真实资源、不写状态文件。适合先看一遍流程，也适合本仓库的测试。

## 关于 secret 的规矩

- Token、公众号 AESKey、FlareDrive token、AI key、店长口令：只在本次运行的内存里，设为 Cloudflare Worker Secret 后就不再出现。
- 状态文件（`.dac-shop-init.json`）只存 id、名字和“哪步做完了”，绝不存 secret 值；读到可疑 key 会直接拒绝。
- **不要把 secret 粘贴给任何 AI Agent**：你可以把安装文档丢给 Agent 代跑向导，但 secret 自己在向导提问时输入，不要贴进聊天。

## 开发（本仓库内）

```bash
node cli/src/index.ts --dry-run --non-interactive --dir /tmp/demo-shop
npm test            # 含向导的单测（test/m8.test.ts）
npm run typecheck   # 含 cli/ 的类型检查
```

Node >= 24（向导用 Node 自带的类型剥离直接跑 TypeScript，不需要构建步骤）。
