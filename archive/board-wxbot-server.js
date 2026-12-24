// 公众号 webhook（咖啡厅点单 demo）v2 —— 安全模式（消息加解密）
// 安全设计：仅监听 127.0.0.1；GET 验签 + POST msg_signature 验签；
// AES-256-CBC 加解密（EncodingAESKey 从 DSH 凭据库运行时读取，不落盘不进日志）；
// 限速 60 req/min/IP；日志脱敏截断。
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const TOKEN = cfg.token;
const PORT = cfg.port || 8787;
const CRED_FILE = path.join(process.env.HOME || '/home/lyc', '.dsh/.credentials.yaml');

// ---- 凭据加载（只进内存，不打印） ----
function loadCreds() {
  const yml = fs.readFileSync(CRED_FILE, 'utf8');
  function pick(name) {
    const m = yml.match(new RegExp('^\\s*' + name + '\\s*:\\s*["\']?([^"\'\\n]*?)["\']?\\s*$', 'm'));
    return m ? m[1].trim() : '';
  }
  return {
    appId: pick('WX_OFFICIAL_ACC_APPID'),
    aesKeyStr: pick('WX_OFFICIAL_ACC_ENC_AES_KEY'),
  };
}
const CREDS = loadCreds();
// Fail closed at startup (2026-12-24 audit): with an empty/short token
// the plaintext-mode signature is publicly computable and anyone can
// forge callbacks; without an appId the receiveid check is skipped.
// Refuse to run rather than serve an unauthenticated webhook.
if (typeof TOKEN !== 'string' || TOKEN.length < 16) {
  throw new Error('config.json token 缺失或太短（至少 16 字符），拒绝启动');
}
if (!CREDS.appId) {
  throw new Error('WX_OFFICIAL_ACC_APPID 未配置，拒绝启动');
}
let _key = null;
function aesKey() {
  if (!_key) {
    if (!CREDS.aesKeyStr) throw new Error('WX_OFFICIAL_ACC_ENC_AES_KEY 未配置');
    _key = Buffer.from(CREDS.aesKeyStr + '=', 'base64');
    if (_key.length !== 32) throw new Error('AESKey 长度异常: ' + _key.length);
  }
  return _key;
}

// ---- 微信消息加解密 ----
function sha1Of(arr) { return crypto.createHash('sha1').update(arr.slice().sort().join('')).digest('hex'); }
// 官方规范：PKCS#7 按 32 字节块填充（K=32）。手动填充/去填充，双向兼容 16/32 块。
function pad32(buf) { const b = 32, p = b - (buf.length % b); return Buffer.concat([buf, Buffer.alloc(p, p)]); }
function unpadWx(buf) { const p = buf[buf.length - 1]; if (p < 1 || p > 32) return buf; return buf.slice(0, buf.length - p); }
function decryptMsg(encryptB64) {
  const key = aesKey();
  const iv = key.slice(0, 16);
  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  d.setAutoPadding(false);
  const full = unpadWx(Buffer.concat([d.update(Buffer.from(encryptB64, 'base64')), d.final()]));
  if (full.length < 21) throw new Error('解密后长度异常');
  const len = full.readUInt32BE(16);
  const msg = full.slice(20, 20 + len).toString('utf8');
  const recvId = full.slice(20 + len).toString('utf8');
  if (CREDS.appId && recvId && recvId !== CREDS.appId) throw new Error('receiveid 不匹配');
  return msg;
}
function encryptMsg(plainXml) {
  const key = aesKey();
  const iv = key.slice(0, 16);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(Buffer.byteLength(plainXml, 'utf8'), 0);
  const full = pad32(Buffer.concat([crypto.randomBytes(16), lenBuf, Buffer.from(plainXml, 'utf8'), Buffer.from(CREDS.appId, 'utf8')]));
  const c = crypto.createCipheriv('aes-256-cbc', key, iv);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(full), c.final()]).toString('base64');
}

// ---- 业务 ----
const logStream = fs.createWriteStream(path.join(__dirname, 'log.jsonl'), { flags: 'a' });
function log(obj) { try { logStream.write(JSON.stringify({ t: new Date().toISOString(), ...obj }) + '\n'); } catch (e) {} }

function xmlGet(xml, tag) {
  const m = xml.match(new RegExp('<' + tag + '>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</' + tag + '>'));
  return m ? m[1].trim() : '';
}
function textReply(to, from, content) {
  return `<xml><ToUserName><![CDATA[${to}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName><CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${content}]]></Content></xml>`;
}

const ordersFile = path.join(__dirname, 'orders.jsonl');
function todayStr() { const d = new Date(Date.now() + 8 * 3600 * 1000); return d.toISOString().slice(0, 10); }
function loadOrders() { try { return fs.readFileSync(ordersFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch (e) { return []; } }
function saveOrder(o) { fs.appendFileSync(ordersFile, JSON.stringify(o) + '\n'); }

const MENU = ['☕ 第一深情咖啡厅 · 大肥鱼助手', '', '— 指令 —',
  '点单 品名 [x数量]   下单（如：点单 拿铁 x2）',
  '订单                看我的今日订单',
  '取消                撤销我最近一单',
  '菜单/帮助           本说明'].join('\n');

function route(msg) {
  const from = msg.FromUserName;
  const content = (msg.Content || '').trim();
  if (msg.MsgType === 'event') {
    if (msg.Event === 'subscribe') return textReply(from, msg.ToUserName, '欢迎光临第一深情咖啡厅☕\n我是大肥鱼助手🐟\n发「菜单」或点下方菜单开始点单～');
    if (msg.Event === 'CLICK') {
      switch (msg.EventKey) {
        case 'ORDER_GUIDE':
          return textReply(from, msg.ToUserName, '☕ 点单超简单，直接发消息：\n\n点单 拿铁\n点单 澳白 x2\n\n发「订单」看进度，发「取消」撤销最近一单～');
        case 'MY_ORDERS':
          return route({ MsgType: 'text', FromUserName: from, ToUserName: msg.ToUserName, Content: '订单' });
        case 'CANCEL_LAST':
          return route({ MsgType: 'text', FromUserName: from, ToUserName: msg.ToUserName, Content: '取消' });
        case 'HELP':
          return textReply(from, msg.ToUserName, MENU);
        case 'ABOUT_FISH':
          return textReply(from, msg.ToUserName, '🐟 大肥鱼助手：赖在第一深情咖啡厅不走\n的蓝色大肥鱼。会记单、会对暗号、偶尔\n碎碎念。白米饭概不接待，咖啡管够～');
        case 'ABOUT_SHOP':
          return textReply(from, msg.ToUserName, '🏪 第一深情咖啡厅\nDeepest Affection Café · DAC\n\n一家名字很深情、咖啡很认真的小店。\n营业时间 09:00 – 18:00\n（当前由 AI 助手值守，菜单以店内为准）');
      }
      return textReply(from, msg.ToUserName, '「' + (msg.EventKey || '') + '」功能开发中☕');
    }
    return 'success';
  }
  if (msg.MsgType !== 'text') return textReply(from, msg.ToUserName, '目前只看得懂文字哦～发「菜单」试试');
  const c = content;
  if (/^(菜单|帮助|help)$/i.test(c)) return textReply(from, msg.ToUserName, MENU);
  const m = c.match(/^点单\s+(.+?)(?:\s*[x×*]\s*(\d{1,2})|\s+(\d{1,2}))?$/);
  if (m) {
    const item = m[1].trim();
    const qty = Math.max(1, Math.min(20, parseInt(m[2] || m[3] || '1', 10)));
    const o = { id: Date.now().toString(36), user: from, item, qty, day: todayStr(), status: '新单', at: new Date().toISOString() };
    saveOrder(o);
    return textReply(from, msg.ToUserName, `✅ 已下单：${item} x${qty}\n单号 ${o.id}，到店报单号取餐～（demo 未接支付）`);
  }
  if (/^订单$/.test(c)) {
    const mine = loadOrders().filter(o => o.user === from && o.day === todayStr()).slice(-5);
    if (!mine.length) return textReply(from, msg.ToUserName, '你今天还没下单～发「点单 拿铁」试试');
    return textReply(from, msg.ToUserName, '你的今日订单：\n' + mine.map(o => `${o.id} ${o.item} x${o.qty} [${o.status}]`).join('\n'));
  }
  if (/^(今日订单|咖单)$/.test(c)) {
    const all = loadOrders().filter(o => o.day === todayStr());
    if (!all.length) return textReply(from, msg.ToUserName, '今天还没人来点单😴');
    return textReply(from, msg.ToUserName, '今日全部订单：\n' + all.map(o => `${o.id} ${o.item} x${o.qty}`).join('\n'));
  }
  if (/^取消$/.test(c)) {
    const all = loadOrders();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].user === from && all[i].day === todayStr() && all[i].status === '新单') {
        all[i].status = '已取消';
        fs.writeFileSync(ordersFile, all.map(o => JSON.stringify(o)).join('\n') + '\n');
        return textReply(from, msg.ToUserName, `已取消 ${all[i].id} ${all[i].item} x${all[i].qty}`);
      }
    }
    return textReply(from, msg.ToUserName, '没找到可取消的新单');
  }
  if (c) return textReply(from, msg.ToUserName, `收到：「${content}」\n（AI 模式还没接，先发「菜单」玩指令☕）`);
  return 'success';
}

// ---- HTTP ----
const rateMap = new Map();
function allow(ip) {
  const now = Date.now();
  const arr = (rateMap.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); rateMap.set(ip, arr);
  return arr.length <= 60;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/wechat') { res.writeHead(404); return res.end(); }
  if (!allow(req.socket.remoteAddress || '?')) { res.writeHead(429); return res.end(); }
  const q = Object.fromEntries(url.searchParams.entries());

  if (req.method === 'GET') {
    if (!q.signature || sha1Of([TOKEN, q.timestamp, q.nonce]) !== q.signature) {
      log({ kind: 'bad-sig', ip: req.socket.remoteAddress });
      res.writeHead(403); return res.end();
    }
    log({ kind: 'verify-ok' });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(q.echostr || '');
  }

  if (req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try {
        let plainXml = body;
        if (q.encrypt_type === 'aes') {
          const encryptB64 = xmlGet(body, 'Encrypt');
          if (!encryptB64) throw new Error('缺 Encrypt 字段');
          if (!q.msg_signature || sha1Of([TOKEN, q.timestamp, q.nonce, encryptB64]) !== q.msg_signature) {
            log({ kind: 'bad-msgsig', ip: req.socket.remoteAddress });
            res.writeHead(403); return res.end();
          }
          plainXml = decryptMsg(encryptB64);
        } else if (!q.signature || sha1Of([TOKEN, q.timestamp, q.nonce]) !== q.signature) {
          log({ kind: 'bad-sig', ip: req.socket.remoteAddress });
          res.writeHead(403); return res.end();
        }
        const msg = {
          ToUserName: xmlGet(plainXml, 'ToUserName'), FromUserName: xmlGet(plainXml, 'FromUserName'),
          MsgType: xmlGet(plainXml, 'MsgType'), Content: xmlGet(plainXml, 'Content'),
          Event: xmlGet(plainXml, 'Event'), EventKey: xmlGet(plainXml, 'EventKey'),
        };
        log({ kind: 'msg', from: msg.FromUserName, type: msg.MsgType, text: (msg.Content || msg.Event || '').slice(0, 60) });
        const reply = route(msg);
        if (!reply || reply === 'success') { res.writeHead(200); return res.end('success'); }
        if (q.encrypt_type === 'aes') {
          const enc = encryptMsg(reply);
          const ts = Math.floor(Date.now() / 1000).toString();
          const nonce = q.nonce || 'webot';
          const sig = sha1Of([TOKEN, ts, nonce, enc]);
          log({ kind: 'reply', to: msg.FromUserName, preview: reply.replace(/<[^>]+>/g, '').slice(0, 40), encLen: enc.length });
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          return res.end(`<xml><Encrypt><![CDATA[${enc}]]></Encrypt><MsgSignature><![CDATA[${sig}]]></MsgSignature><TimeStamp>${ts}</TimeStamp><Nonce><![CDATA[${nonce}]]></Nonce></xml>`);
        }
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        return res.end(reply);
      } catch (e) {
        log({ kind: 'err', err: String(e).slice(0, 200) });
        res.writeHead(200); res.end('success');
      }
    });
    return;
  }
  res.writeHead(405); res.end();
});
server.listen(PORT, '127.0.0.1', () => log({ kind: 'listening-v2-safe', port: PORT }));
console.log('listening(v2 safe-mode) on 127.0.0.1:' + PORT);
