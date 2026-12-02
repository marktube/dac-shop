# Board wxbot backup

`board-wxbot-server.js` is a verbatim copy of the original Official Account
webhook server that ran on the Rock5B+ at
`/home/lyc/.dsh-qqbot/workspace/wxbot/server.js` (Node, 127.0.0.1:8787,
behind a Cloudflare named tunnel at `wx.liuyc.dpdns.org/wechat`).

Copied into the repo on 2026-12-02, after the M5 cutover made the
Cloudflare Worker (`https://dac.liuyc.uk/wechat`) the live backend and
the board server became rollback-only. Kept here as the rollback
reference and as the record of the original implementation (safe-mode
AES-256-CBC, echo-only AI, append-only `orders.jsonl`).

**No secrets in this file:** the Token is read from `wxbot/config.json`
and the AppID / EncodingAESKey from `~/.dsh/.credentials.yaml` at
runtime; only the key *names* appear here. Do not add credentials to
this directory.
