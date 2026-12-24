// Server-rendered /admin pages (DESIGN.md §5, §12, §12.1).
// No framework, no external assets; the same page shell as the customer
// site plus admin CSS. Admin pages may show customer names and contact
// details (unlike the public lookup page) — they are behind the owner /
// staff session and never linked publicly. All shop-derived strings are
// escaped. The orders list polls /api/admin/orders for new orders and
// beeps (WebAudio, after a user gesture unlocks audio) on new
// unacknowledged orders; auto-reload only when the admin has not
// interacted with the page in the last 10 seconds.

import { esc, ORDER_EVENT_LABELS, ORDER_STATUS_LABELS, PAY_STATUS_LABELS, pageShell } from "./render.ts";
import { formatAmount, FULFILLMENT_MODE_LABELS } from "./config.ts";
import { BRAND_SETTINGS_FIELDS } from "./brand-settings.ts";
import type { ShopConfig } from "./config.ts";
import { shopDateString } from "./db.ts";
import type { AnnouncementRow, ConfirmedPayment, OrderEventRow, OrderRow, ProductLineRow, ProductRow } from "./db.ts";

export interface AdminPageContext {
  config: ShopConfig;
  role: "owner" | "staff" | "manager";
  csrfToken: string;
  version: string;
  webhookConfigured: boolean;
  /**
   * Area the page is served under: "/admin" (owner area), "/staff"
   * (staff area) or "/manager" (manager area). All page links (nav,
   * order rows, pagination, logout) are built off this so a role's
   * pages never point at another area. Defaults to "/admin" when absent.
   */
  basePath?: string;
}

/** Display name for a session role, shown in the admin nav. */
const ROLE_LABELS: Record<AdminPageContext["role"], string> = {
  owner: "店主",
  staff: "店员",
  manager: "产品经理",
};

/** The area a page belongs to — "/admin" unless the context says otherwise. */
function areaBase(ctx: AdminPageContext): string {
  return ctx.basePath ?? "/admin";
}

const ADMIN_CSS = [
  ".admin-nav{display:flex;gap:14px;flex-wrap:wrap;background:#fff;border-bottom:1px solid #eadfce;padding:10px 16px;font-size:15px}",
  ".admin-nav a{text-decoration:none}",
  ".admin-nav form{display:inline}",
  ".admin-nav .logout-btn{background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer}",
  ".admin-nav .spacer{flex:1}",
  "table.admin{width:100%;border-collapse:collapse;background:#fff;font-size:14px}",
  "table.admin th,table.admin td{border-bottom:1px solid #eee;padding:8px 6px;text-align:left;vertical-align:top}",
  "table.admin th{color:#777;font-size:13px}",
  "tr.unack{background:#fff4d6}",
  ".tag{display:inline-block;border-radius:4px;font-size:12px;padding:1px 6px;background:#eee}",
  ".tag.unack{background:#f3d38a;color:#6b4a00}",
  ".tag.paid{background:#dcefe0;color:#2c6b34}",
  ".btn{display:inline-block;border:1px solid #8a5a2b;background:#8a5a2b;color:#fff;border-radius:8px;padding:7px 14px;font-size:14px;cursor:pointer;text-decoration:none}",
  ".btn.ghost{background:#fff;color:#8a5a2b}",
  ".btn.danger{background:#b3261e;border-color:#b3261e}",
  ".btn:disabled{background:#bbb;border-color:#bbb}",
  ".btn-row{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}",
  "form.admin label{display:block;font-size:14px;margin:10px 0 4px}",
  "form.admin input[type=text],form.admin input[type=number],form.admin input[type=password],form.admin input[type=date],form.admin textarea,form.admin select{width:100%;border:1px solid #ddd;border-radius:8px;padding:9px;font-size:15px}",
  "form.admin textarea{min-height:90px;font-family:monospace}",
  ".error{color:#b3261e;font-size:14px;margin:8px 0}",
  ".ok{color:#2c6b34;font-size:14px;margin:8px 0}",
  "details.product{margin:10px 0}",
  "details.product summary{cursor:pointer;font-weight:700}",
  "details.line{margin:10px 0}",
  "details.line summary{cursor:pointer;font-weight:700}",
  "details.news{margin:10px 0}",
  "details.news summary{cursor:pointer;font-weight:700}",
  ".kv-table{width:100%;border-collapse:collapse;background:#fff;font-size:14px}",
  ".kv-table td{border-bottom:1px solid #eee;padding:8px 6px;vertical-align:top;word-break:break-all}",
  ".kv-table td:first-child{color:#777;white-space:nowrap}",
  "#new-order-banner{display:none;background:#f3d38a;border-radius:8px;padding:10px;margin:10px 0;font-size:15px}",
].join("\n");

function navHtml(ctx: AdminPageContext, active: string): string {
  const base = areaBase(ctx);
  // Each area shows only its own links — the staff area (/staff) only
  // orders, the manager area (/manager) the menu and news; settings
  // and status live in the owner area and other roles are redirected
  // there anyway. Links are built off the area base so a role's page
  // never points at another area (and vice versa).
  const links =
    base === "/staff"
      ? `<a href="/staff"${active === "orders" ? " style='font-weight:700'" : ""}>订单</a>`
      : base === "/manager"
        ? `<a href="/manager"${active === "menu" ? " style='font-weight:700'" : ""}>菜单</a>` +
          `<a href="/manager/news"${active === "news" ? " style='font-weight:700'" : ""}>公告</a>`
        : ctx.role === "owner"
          ? `<a href="/admin"${active === "orders" ? " style='font-weight:700'" : ""}>订单</a>` +
            `<a href="/admin/menu"${active === "menu" ? " style='font-weight:700'" : ""}>菜单</a>` +
            `<a href="/admin/news"${active === "news" ? " style='font-weight:700'" : ""}>公告</a>` +
            `<a href="/admin/settings"${active === "settings" ? " style='font-weight:700'" : ""}>设置</a>` +
            `<a href="/admin/status"${active === "status" ? " style='font-weight:700'" : ""}>状态</a>`
          : `<a href="/admin" style="font-weight:700">订单</a>`;
  return (
    `<nav class="admin-nav">${links}<span class="spacer"></span>` +
    `<span class="muted">店长管理 · ${ROLE_LABELS[ctx.role]}</span>` +
    // Logout is a POST form carrying the session CSRF token
    // (2026-12-24 audit): a bare GET link let any cross-site
    // top-level navigation revoke the victim's session.
    `<form method="post" action="${base}/logout">` +
    `<input type="hidden" name="_csrf" value="${esc(ctx.csrfToken)}">` +
    `<button class="logout-btn" type="submit">退出</button></form></nav>`
  );
}

function adminShell(ctx: AdminPageContext, title: string, active: string, body: string, extra = ""): string {
  // M2.1.2: inline scripts MUST run after <body> exists. They used to be
  // injected into <head> via pageShell's extraHead, so every top-level
  // getElementById('…') returned null and the whole script died before
  // registering its handlers — settings save silently did nothing (the
  // form fell back to a native GET reload) and every button on the order
  // detail page (confirm pay / start making / cancel) was dead. Only
  // delegated document listeners (menu page) and the customer checkout
  // script (already appended at the end of <body>) survived. Scripts
  // now go in as extraBody, after the markup they touch.
  return pageShell(
    ctx.config,
    title,
    navHtml(ctx, active) + `<main>${body}</main>`,
    `<style>${ADMIN_CSS}</style>\n<meta name="csrf-token" content="${esc(ctx.csrfToken)}">`,
    extra,
  );
}

/** Format an epoch-ms timestamp in the shop's configured timezone.
 *  Without an explicit timeZone, toLocaleString falls back to the
 *  runtime default — UTC on a Cloudflare Worker — so every admin
 *  timestamp must go through here (M2.8.1: the order-detail times
 *  were showing UTC, 8h behind Asia/Shanghai). */
function shopTime(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleString("zh-CN", { timeZone });
}

function orderRowHtml(order: OrderRow, timeZone: string, basePath: string): string {
  const unack = order.order_status === "created";
  const label = ORDER_STATUS_LABELS[order.order_status] ?? order.order_status;
  const created = shopTime(order.created_at, timeZone);
  // M2.1: the list tag names the next action — payment first, then making.
  const tag =
    order.order_status === "created" && order.pay_status === "unpaid"
      ? ' <span class="tag unack">待确认支付</span>'
      : order.order_status === "created"
        ? ' <span class="tag unack">待制作</span>'
        : "";
  return (
    `<tr class="${unack ? "unack" : ""}" data-updated="${order.updated_at}">` +
    `<td><a href="${basePath}/orders/${esc(order.order_uuid)}">${esc(order.pickup_no)}</a>${tag}</td>` +
    `<td>${esc(label)}</td>` +
    `<td>${esc(FULFILLMENT_MODE_LABELS[order.fulfillment_mode] ?? order.fulfillment_mode)}</td>` +
    `<td>${esc(formatAmount(order.total_amount, order.currency_unit, order.minor_unit))}</td>` +
    `<td>${esc(order.customer_name ?? "")}</td>` +
    `<td>${esc(created)}</td></tr>`
  );
}

function pollScriptHtml(): string {
  const js = [
    "(function(){",
    "var sinceEl=document.getElementById('poll-since');",
    "var since=sinceEl?parseInt(sinceEl.textContent,10):0;",
    "var banner=document.getElementById('new-order-banner');",
    "var audioCtx=null;",
    "function unlockAudio(){if(!audioCtx){try{audioCtx=new (window.AudioContext||window.webkitAudioContext)();}catch(e){}}if(audioCtx&&audioCtx.state==='suspended'){audioCtx.resume();}}",
    "document.addEventListener('click',unlockAudio);",
    "document.addEventListener('input',unlockAudio);",
    "var lastInteract=Date.now();",
    "document.addEventListener('click',function(){lastInteract=Date.now();});",
    "document.addEventListener('input',function(){lastInteract=Date.now();});",
    "function beep(){if(!audioCtx){return;}var t=audioCtx.currentTime;[0,0.25].forEach(function(d){var o=audioCtx.createOscillator();var g=audioCtx.createGain();o.connect(g);g.connect(audioCtx.destination);o.frequency.value=880;g.gain.setValueAtTime(0.15,t+d);g.gain.exponentialRampToValueAtTime(0.001,t+d+0.2);o.start(t+d);o.stop(t+d+0.22);});}",
    "function poll(){",
    "  var qs='updated_since='+since;",
    "  var dateEl=document.querySelector('input[name=\"date\"]');",
    "  var statusEl=document.querySelector('select[name=\"status\"]');",
    "  var qEl=document.querySelector('input[name=\"q\"]');",
    "  if(dateEl&&dateEl.value){qs+='&date='+encodeURIComponent(dateEl.value);}",
    "  if(statusEl&&statusEl.value){qs+='&status='+encodeURIComponent(statusEl.value);}",
    "  if(qEl&&qEl.value){qs+='&q='+encodeURIComponent(qEl.value);}",
    "  fetch('/api/admin/orders?'+qs,{credentials:'same-origin'})",
    "    .then(function(res){return res.json();})",
    "    .then(function(data){",
    "      if(!data||!data.orders){return;}",
    "      var fresh=data.orders.filter(function(o){return o.updated_at>since;});",
    "      if(fresh.length===0){return;}",
    "      var newest=Math.max.apply(null,fresh.map(function(o){return o.updated_at;}));",
    "      var hasNew=fresh.some(function(o){return o.order_status==='created';});",
    "      if(hasNew){beep();}",
    "      if(Date.now()-lastInteract>10000){window.location.reload();return;}",
    "      banner.style.display='block';",
    "      banner.textContent='有 '+fresh.length+' 个订单更新，点击刷新查看。';",
    "      since=newest;",
    "    })",
    "    .catch(function(){});",
    "}",
    "setInterval(poll,7000);",
    "})();",
  ].join("\n");
  return `<script>${js}</script>`;
}

/** Orders list (default view of /admin and /staff — same UI, links off the area base). */
export function renderAdminOrders(
  ctx: AdminPageContext,
  orders: OrderRow[],
  total: number,
  filter: { status: string; order_date: string; q: string; page: number },
  maxUpdatedAt: number,
): string {
  const base = areaBase(ctx);
  const statusOptions = ["", "created", "preparing", "ready", "completed", "delivered", "cancelled"]
    .map(
      (s) =>
        `<option value="${s}"${s === filter.status ? " selected" : ""}>${s === "" ? "全部状态" : esc(ORDER_STATUS_LABELS[s] ?? s)}</option>`,
    )
    .join("");
  const rows = orders.map((o) => orderRowHtml(o, ctx.config.timezone, base)).join("");
  const body =
    `<h2>订单</h2>` +
    (ctx.config.paused
      ? `<p role="alert"><strong>当前已暂停接单，新单将被拒绝。如需恢复接单，请到“设置”取消暂停。</strong></p>`
      : "") +
    `<div id="new-order-banner" role="alert"></div>` +
    `<span id="poll-since" style="display:none">${maxUpdatedAt}</span>` +
    `<form class="admin" method="get" action="${base}"><div class="btn-row">` +
    `<input type="date" name="date" value="${esc(filter.order_date)}">` +
    `<select name="status">${statusOptions}</select>` +
    `<input type="text" name="q" value="${esc(filter.q)}" placeholder="取餐号，如 007" maxlength="10">` +
    `<button class="btn" type="submit">筛选</button></div></form>` +
    `<p class="muted">共 ${total} 单 · “待确认支付”指刚下单、还没确认收款的单，请先确认支付再开始制作；“待制作”指已确认支付、等着做的单。</p>` +
    (orders.length === 0
      ? `<p class="muted">没有符合条件的订单。</p>`
      : `<table class="admin"><thead><tr><th>取餐号</th><th>状态</th><th>方式</th><th>合计</th><th>称呼</th><th>下单时间</th></tr></thead><tbody>${rows}</tbody></table>`) +
    (total > orders.length
      ? `<div class="btn-row"><a class="btn ghost" href="${base}?date=${esc(filter.order_date)}&status=${esc(filter.status)}&q=${esc(filter.q)}&page=${filter.page + 1}">下一页</a></div>`
      : "") +
    // Staff join code (owner only): the staff session itself is created at
    // /staff/join, but the one-time code has to be issued from here —
    // without this button the owner had no way to let a staff member in.
    // The manager code below is the same flow for the manager role.
    (ctx.role === "owner"
      ? `<details><summary>店员加入码</summary>` +
        `<p class="muted">生成一个 16 位加入码，店员到 <code>/staff/join</code> 输入即可进入店员模式（只能看单、确认付款、取消订单、推订单状态）。码只显示一次，可多人共用、长期有效，直到你生成新的店员加入码为止——生成新码时，旧码和已加入的店员会话会同时失效。</p>` +
        `<div class="btn-row"><button class="btn" type="button" id="issue-staff-code">生成加入码</button></div>` +
        `<div class="ok" id="staff-code-ok"></div><div class="error" id="staff-code-error" role="alert"></div></details>` +
        `<details><summary>产品经理加入码</summary>` +
        `<p class="muted">生成一个 16 位加入码，产品经理到 <code>/manager/join</code> 输入即可进入产品经理模式（只能查看和修改菜单、发布公告，不能看单、改设置）。码只显示一次，可多人共用、长期有效，直到你生成新的产品经理加入码为止——生成新码时，旧码和已加入的产品经理会话会同时失效。</p>` +
        `<div class="btn-row"><button class="btn" type="button" id="issue-manager-code">生成加入码</button></div>` +
        `<div class="ok" id="manager-code-ok"></div><div class="error" id="manager-code-error" role="alert"></div></details>`
      : "");
  return adminShell(
    ctx,
    "订单",
    "orders",
    body,
    pollScriptHtml() + (ctx.role === "owner" ? joinCodesScriptHtml() : ""),
  );
}

/** Wires the "生成加入码" buttons (owner only, orders page). Each button
 *  posts an empty JSON object: the admin API parses every POST body as
 *  JSON, and a fetch with no body 400s with "Request body is not valid
 *  JSON" (the staff button did exactly that on 2026-12-04). */
function joinCodesScriptHtml(): string {
  const js = [
    "(function(){",
    "var csrf=document.querySelector('meta[name=csrf-token]').content;",
    "function wire(btnId,okId,errId,endpoint){",
    "  var btn=document.getElementById(btnId);",
    "  if(!btn){return;}",
    "  var ok=document.getElementById(okId);",
    "  var err=document.getElementById(errId);",
    "  btn.addEventListener('click',function(){",
    "    btn.disabled=true;ok.textContent='';err.textContent='';",
    "    fetch(endpoint,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify({})})",
    "      .then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});})",
    "      .then(function(out){btn.disabled=false;if(out.status===200){ok.textContent='加入码：'+out.data.code+'（长期有效，只显示一次；生成新码后旧码与已加入会话失效）';return;}err.textContent=(out.data&&out.data.message)||'生成失败。';})",
    "      .catch(function(){btn.disabled=false;err.textContent='网络异常，请重试。';});",
    "  });",
    "}",
    "wire('issue-staff-code','staff-code-ok','staff-code-error','/api/admin/staff-codes');",
    "wire('issue-manager-code','manager-code-ok','manager-code-error','/api/admin/manager-codes');",
    "})();",
  ].join("\n");
  return `<script>${js}</script>`;
}

/** Order detail: full order incl. customer name/contact (admin-only view). */
export function renderAdminOrderDetail(
  ctx: AdminPageContext,
  order: OrderRow,
  events: OrderEventRow[],
  nextStatuses: string[],
): string {
  const label = ORDER_STATUS_LABELS[order.order_status] ?? order.order_status;
  const fields = (() => {
    try {
      return JSON.parse(order.fulfillment_fields ?? "null") as Record<string, string> | null;
    } catch {
      return null;
    }
  })();
  const items = order.items
    .map((item) => {
      let labels = "";
      try {
        const opts = JSON.parse(item.options_snapshot) as Record<string, { label: string }>;
        labels = Object.values(opts)
          .map((o) => o.label)
          .join(" · ");
      } catch {
        // Degrades to no labels.
      }
      return (
        `<div class="item"><div>${esc(item.name_snapshot)} × ${item.qty} · ${esc(formatAmount(item.price_amount_snapshot * item.qty, order.currency_unit, order.minor_unit))}</div>` +
        (labels ? `<div class="opts">${esc(labels)}</div>` : "") +
        (item.note ? `<div class="opts">备注：${esc(item.note)}</div>` : "") +
        `</div>`
      );
    })
    .join("");
  const timeline = events
    .map(
      (e) =>
        `<tr><td>${esc(ORDER_EVENT_LABELS[e.event] ?? ORDER_STATUS_LABELS[e.event] ?? e.event)}</td><td>${esc(e.actor ?? "")}</td><td>${esc(shopTime(e.created_at, ctx.config.timezone))}</td></tr>`,
    )
    .join("");
  const created = shopTime(order.created_at, ctx.config.timezone);
  // M2.1: action verbs, not status nouns — and the payment-first gate.
  // "开始制作" stays visible while unpaid so the flow is discoverable,
  // but disabled, with the reason printed next to the buttons.
  const ACTION_LABELS: Readonly<Record<string, string>> = {
    preparing: "开始制作",
    ready: "可取餐",
    completed: "已完成",
    delivered: "已送达",
    cancelled: "取消订单",
  };
  const isCreated = order.order_status === "created";
  const paid = order.pay_status === "confirmed";
  // L2 (DESIGN.md §8): the pay row names the level, not just the
  // status — L1 is pay in store, L2 is the merchant payment code.
  const payLevelLabel = order.pay_level === 2 ? "商户收款码（L2）" : "到店付（L1）";
  const buttons: string[] = [];
  if (isCreated && order.pay_status === "unpaid") {
    buttons.push(`<button class="btn" type="button" data-pay>确认支付</button>`);
  }
  // L2: refund a confirmed payment (the money moves in the merchant
  // App; this only records the refund). Only from confirmed, and
  // owner-only (2026-12-04 staff-mode change) — staff never see the
  // button, since the API would 403 them.
  if (order.pay_status === "confirmed" && ctx.role === "owner") {
    buttons.push(`<button class="btn" type="button" data-refund>确认退款</button>`);
  }
  for (const s of nextStatuses) {
    const label = ACTION_LABELS[s] ?? ORDER_STATUS_LABELS[s] ?? s;
    if (s === "preparing" && isCreated && !paid) {
      buttons.push(`<button class="btn" type="button" data-status="${esc(s)}" disabled>${esc(label)}</button>`);
    } else {
      buttons.push(`<button class="btn" type="button" data-status="${esc(s)}">${esc(label)}</button>`);
    }
  }
  const buttonsHtml = buttons.join("");
  // L2: the confirm-pay hint names the check — the merchant App's
  // receipt record, never a screenshot.
  const payHint =
    isCreated && !paid
      ? order.pay_level === 2
        ? `<p class="muted">请先核对商户 App 到账记录再确认支付（不认截图），确认后再开始制作。</p>`
        : `<p class="muted">请先确认支付后再开始制作。</p>`
      : "";
  const js = [
    "(function(){",
    "var csrf=document.querySelector('meta[name=csrf-token]').content;",
    "var uuid=document.getElementById('order-uuid').textContent;",
    "var err=document.getElementById('admin-error');",
    "function post(url,body){return fetch(url,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)}).then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});});}",
    "function setButtons(dis){var bs=document.querySelectorAll('[data-pay],[data-status],[data-refund]');for(var i=0;i<bs.length;i++){bs[i].disabled=dis;}}",
    "document.addEventListener('click',function(ev){",
    "  var t=ev.target;",
    "  if(t.hasAttribute('data-pay')){",
    "    setButtons(true);",
    "    post('/api/admin/orders/'+uuid+'/pay',{})",
    "      .then(function(out){if(out.status===200){window.location.reload();return;}err.textContent=(out.data&&out.data.message)||'操作失败，请重试。';setButtons(false);})",
    "      .catch(function(){err.textContent='网络异常，请重试。';setButtons(false);});",
    "    return;",
    "  }",
    "  if(t.hasAttribute('data-refund')){",
    "    if(!confirm('确认退款吗？请先在商户 App 里完成退款操作。')){return;}",
    "    setButtons(true);",
    "    post('/api/admin/orders/'+uuid+'/refund',{})",
    "      .then(function(out){if(out.status===200){window.location.reload();return;}err.textContent=(out.data&&out.data.message)||'操作失败，请重试。';setButtons(false);})",
    "      .catch(function(){err.textContent='网络异常，请重试。';setButtons(false);});",
    "    return;",
    "  }",
    "  if(!t.hasAttribute('data-status')){return;}",
    "  var to=t.getAttribute('data-status');",
    "  setButtons(true);",
    "  post('/api/admin/orders/'+uuid+'/status',{to_status:to})",
    "    .then(function(out){if(out.status===200){window.location.reload();return;}err.textContent=(out.data&&out.data.message)||'操作失败，请重试。';setButtons(false);})",
    "    .catch(function(){err.textContent='网络异常，请重试。';setButtons(false);});",
    "});",
    "})();",
  ].join("\n");
  const body =
    `<span id="order-uuid" style="display:none">${esc(order.order_uuid)}</span>` +
    `<h2>取餐号 ${esc(order.pickup_no)} · ${esc(label)}</h2>` +
    `<div id="admin-error" class="error" role="alert"></div>` +
    `<section class="card"><table class="kv-table"><tbody>` +
    `<tr><td>订单号</td><td>${esc(order.order_uuid)}</td></tr>` +
    `<tr><td>下单时间</td><td>${esc(created)}</td></tr>` +
    `<tr><td>取餐方式</td><td>${esc(FULFILLMENT_MODE_LABELS[order.fulfillment_mode] ?? order.fulfillment_mode)}</td></tr>` +
    (fields?.desk_no ? `<tr><td>工位 / 房间号</td><td>${esc(fields.desk_no)}</td></tr>` : "") +
    (order.requested_text ? `<tr><td>取餐 / 送达时间</td><td>${esc(order.requested_text)}</td></tr>` : "") +
    (order.customer_name ? `<tr><td>称呼</td><td>${esc(order.customer_name)}</td></tr>` : "") +
    (order.contact ? `<tr><td>联系方式</td><td>${esc(order.contact)}</td></tr>` : "") +
    (order.note ? `<tr><td>整单备注</td><td>${esc(order.note)}</td></tr>` : "") +
    `<tr><td>支付</td><td>${esc(PAY_STATUS_LABELS[order.pay_status] ?? order.pay_status)}（${esc(payLevelLabel)}）</td></tr>` +
    `<tr><td>合计</td><td>${esc(formatAmount(order.total_amount, order.currency_unit, order.minor_unit))}</td></tr>` +
    `</tbody></table>${items}</section>` +
    (buttonsHtml
      ? `<div class="btn-row">${buttonsHtml}</div>${payHint}`
      : `<p class="muted">该订单已到终态，不可再推进。</p>`) +
    `<h3>时间线</h3>` +
    (timeline
      ? `<table class="admin"><thead><tr><th>事件</th><th>操作人</th><th>时间</th></tr></thead><tbody>${timeline}</tbody></table>`
      : `<p class="muted">暂无记录。</p>`) +
    `<p><a href="${areaBase(ctx)}">← 回订单列表</a></p>`;
  return adminShell(ctx, `订单 ${order.pickup_no}`, "orders", body, `<script>${js}</script>`);
}

/** Menu manager: product-line section + product list with sold-out
 *  toggles + edit/add forms. Shared by /admin/menu (owner) and
 *  /manager (product manager) — same page, different area base. */
export function renderAdminMenu(
  ctx: AdminPageContext,
  products: ProductRow[],
  lines: ProductLineRow[] = [],
): string {
  const lineById = new Map(lines.map((l) => [l.line_id, l]));
  const lineOptions = (selected: string | null): string =>
    `<option value=""${selected === null ? " selected" : ""}>不属于任何产品线</option>` +
    lines
      .map(
        (l) =>
          `<option value="${esc(l.line_id)}"${l.line_id === selected ? " selected" : ""}>${esc(l.name)}</option>`,
      )
      .join("");
  const lineSelect = (selected: string | null): string =>
    `<label>产品线 <select name="line_id">${lineOptions(selected)}</select></label>`;
  const lineFormFields = (l: ProductLineRow | null): string =>
    (l
      ? `<p class="muted">产品线 ID：<code>${esc(l.line_id)}</code>（创建后不可改）</p>`
      : `<label>产品线 ID（英文小写 + 连字符，如 qiyu；创建后不可改） <input type="text" name="line_id" required maxlength="100" pattern="[a-z0-9-]+"></label>`) +
    `<label>名称 <input type="text" name="name" value="${esc(l?.name ?? "")}" required maxlength="100"></label>` +
    `<label>英文名 <input type="text" name="name_en" value="${esc(l?.name_en ?? "")}" maxlength="100"></label>` +
    `<label>描述（显示在菜单页该产品线标题下） <textarea name="description" maxlength="300">${esc(l?.description ?? "")}</textarea></label>` +
    `<label>英文描述 <textarea name="description_en" maxlength="1000">${esc(l?.description_en ?? "")}</textarea></label>` +
    `<label>排序 <input type="number" name="sort_order" value="${l?.sort_order ?? 99}" required></label>` +
    (l?.image_key
      ? `<p class="muted">当前图片：<a href="/assets/${esc(l.image_key)}" target="_blank" rel="noreferrer">${esc(l.image_key)}</a><br><img src="/assets/${esc(l.image_key)}" alt="${esc(l.name)}" style="max-width:160px;max-height:120px;border-radius:8px"></p>` +
        `<label><input type="checkbox" name="clear_image"> 清除当前图片</label>`
      : "") +
    `<label>产品线图片（PNG / JPEG / WebP，不超过 5 MB；不选则保持当前图片） <input type="file" name="image_file" accept="image/png,image/jpeg,image/webp"></label>`;
  const lineRows = lines
    .map((l) => {
      const count = products.filter((p) => p.line_id === l.line_id).length;
      return (
        `<details class="line"><summary data-line-summary="${esc(l.line_id)}">${esc(l.name)} · ${count} 款商品 · 排序 ${l.sort_order}</summary>` +
        `<form class="admin" data-line-form="${esc(l.line_id)}" data-line-count="${count}">` +
        lineFormFields(l) +
        `<div class="btn-row"><button class="btn" type="submit">保存</button>` +
        `<button class="btn danger" type="button" data-line-delete="${esc(l.line_id)}" data-line-name="${esc(l.name)}">删除产品线</button></div>` +
        `<div class="ok" data-line-ok></div><div class="error" data-line-error role="alert"></div></form></details>`
      );
    })
    .join("");
  const linesSection =
    `<h3>产品线</h3>` +
    `<p class="muted">产品线是商品上面的一层：菜单页和点单页按产品线分段，段头显示名称、描述和图片。没有上架商品的产品线不会出现在顾客页面上；删除产品线不会删商品，线下商品会变成不属于任何产品线。</p>` +
    (lines.length === 0 ? `<p class="muted">还没有产品线，先在下面新建一条，再把商品挂上去。</p>` : lineRows) +
    `<details class="line"><summary>＋ 新增产品线</summary>` +
    `<form class="admin" id="add-line-form">` +
    lineFormFields(null) +
    `<div class="btn-row"><button class="btn" type="submit">创建产品线</button></div>` +
    `<div class="ok" data-line-ok></div><div class="error" data-line-error role="alert"></div></form></details>` +
    `<h3>商品</h3>`;
  const rows = products
    .map((p) => {
      const groups = (() => {
        try {
          return JSON.parse(p.option_groups) as { id: string; name: string; options: { id: string; label: string }[] }[];
        } catch {
          return [];
        }
      })();
      const groupSummary = groups.map((g) => `${g.name}（${g.options.length} 项）`).join("、");
      return (
        `<details class="product"><summary>${esc(p.name)} · ${esc(formatAmount(p.price_amount, ctx.config.currencyUnit, ctx.config.minorUnit))} · ${p.listed === 0 ? "已下架" : p.available === 1 ? "在售" : "售罄"}${p.line_id && lineById.has(p.line_id) ? ` · ${esc(lineById.get(p.line_id)?.name ?? "")}` : ""}</summary>` +
        `<form class="admin" data-product-form="${esc(p.product_id)}">` +
        `<label>品名 <input type="text" name="name" value="${esc(p.name)}" required maxlength="100"></label>` +
        `<label>英文名 <input type="text" name="name_en" value="${esc(p.name_en ?? "")}" maxlength="100"></label>` +
        `<label>价格（分，如 1800 = ¥18.00） <input type="number" name="price_amount" value="${p.price_amount}" min="0" required></label>` +
        (p.image_key
          ? `<p class="muted">当前图片：<a href="/assets/${esc(p.image_key)}" target="_blank" rel="noreferrer">${esc(p.image_key)}</a><br><img src="/assets/${esc(p.image_key)}" alt="${esc(p.name)}" style="max-width:120px;max-height:120px;border-radius:8px"></p>`
          : "") +
        `<label>商品图片（PNG / JPEG / WebP，不超过 5 MB；不选则保持当前图片） <input type="file" name="image_file" accept="image/png,image/jpeg,image/webp"></label>` +
        lineSelect(p.line_id && lineById.has(p.line_id) ? p.line_id : null) +
        `<label>徽章 <input type="text" name="badge" value="${esc(p.badge ?? "")}" maxlength="50"></label>` +
        `<label>英文徽章 <input type="text" name="badge_en" value="${esc(p.badge_en ?? "")}" maxlength="50"></label>` +
        `<label>风味标签（逗号分隔） <input type="text" name="tags" value="${esc((() => { try { return (JSON.parse(p.tags) as string[]).join("，"); } catch { return ""; } })())}" maxlength="200"></label>` +
        `<label>英文风味标签（逗号分隔） <input type="text" name="tags_en" value="${esc((() => { try { return (JSON.parse(p.tags_en ?? "[]") as string[]).join("，"); } catch { return ""; } })())}" maxlength="200"></label>` +
        `<label>描述 <textarea name="description" maxlength="200">${esc(p.description ?? "")}</textarea></label>` +
        `<label>英文描述 <textarea name="description_en" maxlength="2000">${esc(p.description_en ?? "")}</textarea></label>` +
        `<label>排序 <input type="number" name="sort_order" value="${p.sort_order}" required></label>` +
        `<label>选项组（JSON；改动前请先核对格式，见 M3 说明） <textarea name="option_groups">${esc(p.option_groups)}</textarea></label>` +
        `<div class="btn-row"><button class="btn" type="submit">保存</button>` +
        `<button class="btn ${p.available === 1 ? "danger" : ""}" type="button" data-toggle="${esc(p.product_id)}" data-available="${p.available === 1 ? 0 : 1}">${p.available === 1 ? "设为售罄" : "恢复在售"}</button>` +
        `<button class="btn ${p.listed === 1 ? "danger" : ""}" type="button" data-listed="${esc(p.product_id)}" data-listed-value="${p.listed === 1 ? 0 : 1}">${p.listed === 1 ? "下架" : "上架"}</button></div>` +
        `<div class="error" data-form-error></div></form>` +
        (groupSummary ? `<p class="muted">选项：${esc(groupSummary)}</p>` : "") +
        `</details>`
      );
    })
    .join("");
  const js = [
    "(function(){",
    "var csrf=document.querySelector('meta[name=csrf-token]').content;",
    "function post(url,body){return fetch(url,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)}).then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});});}",
    "document.addEventListener('click',function(ev){",
    "  var t=ev.target;",
    "  if(t.hasAttribute('data-toggle')){",
    "    t.disabled=true;",
    "    post('/api/admin/products/'+t.getAttribute('data-toggle')+'/available',{available:parseInt(t.getAttribute('data-available'),10)})",
    "      .then(function(out){if(out.status===200){window.location.reload();return;}alert((out.data&&out.data.message)||'操作失败');t.disabled=false;})",
    "      .catch(function(){alert('网络异常');t.disabled=false;});",
    "    return;",
    "  }",
    "  if(t.hasAttribute('data-listed')){",
    "    t.disabled=true;",
    "    post('/api/admin/products/'+t.getAttribute('data-listed')+'/listed',{listed:parseInt(t.getAttribute('data-listed-value'),10)})",
    "      .then(function(out){if(out.status===200){window.location.reload();return;}alert((out.data&&out.data.message)||'操作失败');t.disabled=false;})",
    "      .catch(function(){alert('网络异常');t.disabled=false;});",
    "  }",
    "});",
    "document.addEventListener('submit',function(ev){",
    "  var f=ev.target;",
    "  if(!f.hasAttribute('data-product-form')&&f.id!=='add-form'){return;}",
    "  ev.preventDefault();",
    "  var err=f.querySelector('[data-form-error]');",
    "  var fd=new FormData(f);",
    "  var body={};",
    "  fd.forEach(function(v,k){if(k==='image_file'){return;}body[k]=v;});",
    "  body.price_amount=parseInt(body.price_amount,10);",
    "  body.sort_order=parseInt(body.sort_order,10);",
    "  body.tags=String(body.tags||'').split(/[,，]/).map(function(s){return s.trim();}).filter(Boolean);",
    "  body.tags_en=String(body.tags_en||'').split(/[,，]/).map(function(s){return s.trim();}).filter(Boolean);",
    "  try{body.option_groups=JSON.parse(String(body.option_groups||'[]'));}catch(e){err.textContent='选项组 JSON 解析失败：'+e.message;return;}",
    "  var pid=f.getAttribute('data-product-form');",
    "  var url=pid?('/api/admin/products/'+pid):'/api/admin/products';",
    "  if(!pid){body.product_id=String(fd.get('product_id')||'').trim();body.available=1;}",
    "  function sendProduct(){",
    "    post(url,body).then(function(out){",
    "      if(out.status===200||out.status===201){window.location.reload();return;}",
    "      err.textContent=(out.data&&out.data.message)||'保存失败，请检查字段。';",
    "    }).catch(function(){err.textContent='网络异常，请重试。';});",
    "  }",
    "  var fileInput=f.querySelector('input[name=image_file]');",
    "  var file=fileInput&&fileInput.files&&fileInput.files[0];",
    "  if(!file){sendProduct();return;}",
    "  var uf=new FormData();uf.append('file',file);",
    "  fetch('/api/admin/upload-image',{method:'POST',credentials:'same-origin',headers:{'x-csrf-token':csrf},body:uf})",
    "    .then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});})",
    "    .then(function(out){",
    "      if(out.status!==200){err.textContent=(out.data&&out.data.message)||'图片上传失败';return;}",
    "      body.image_key=out.data.image_key;sendProduct();",
    "    })",
    "    .catch(function(){err.textContent='图片上传网络异常，请重试。';});",
    "});",
    // Product lines (0007): save in place with a persistent
    // "✓ 已保存" (no reload — the settings-page lesson), buttons in
    // the form disabled while a request is in flight (the M2.1.4
    // race guard), and the product forms' line dropdowns updated so
    // a just-created/renamed line is selectable without a reload.
    "function setLineButtons(f,dis){var bs=f.querySelectorAll('button');for(var i=0;i<bs.length;i++){bs[i].disabled=dis;}}",
    "function syncLineOptions(lineId,name){",
    "  var selects=document.querySelectorAll('select[name=line_id]');",
    "  for(var i=0;i<selects.length;i++){",
    "    var found=null;",
    "    for(var j=0;j<selects[i].options.length;j++){if(selects[i].options[j].value===lineId){found=selects[i].options[j];break;}}",
    "    if(found){found.textContent=name;}",
    "    else{var opt=document.createElement('option');opt.value=lineId;opt.textContent=name;selects[i].appendChild(opt);}",
    "  }",
    "}",
    "document.addEventListener('submit',function(ev){",
    "  var f=ev.target;",
    "  if(!f.hasAttribute('data-line-form')&&f.id!=='add-line-form'){return;}",
    "  ev.preventDefault();",
    "  var err=f.querySelector('[data-line-error]');",
    "  var ok=f.querySelector('[data-line-ok]');",
    "  err.textContent='';ok.textContent='';",
    "  var fd=new FormData(f);",
    "  var lineId=f.getAttribute('data-line-form')||String(fd.get('line_id')||'').trim();",
    "  var body={line_id:lineId,name:String(fd.get('name')||'').trim(),name_en:String(fd.get('name_en')||''),description:String(fd.get('description')||''),description_en:String(fd.get('description_en')||''),sort_order:parseInt(String(fd.get('sort_order')||'0'),10)};",
    "  if(fd.get('clear_image')){body.clear_image=true;}",
    "  function sendLine(){",
    "    post('/api/admin/product-lines',body).then(function(out){",
    "      setLineButtons(f,false);",
    "      if(out.status===200||out.status===201){",
    "        ok.textContent='✓ 已保存';",
    "        syncLineOptions(out.data.line_id,out.data.name);",
    "        var summary=document.querySelector('[data-line-summary=\"'+out.data.line_id+'\"]');",
    "        if(summary){summary.textContent=out.data.name+' · '+(f.getAttribute('data-line-count')||'0')+' 款商品 · 排序 '+out.data.sort_order;}",
    "        if(f.id==='add-line-form'){f.setAttribute('data-line-form',out.data.line_id);f.removeAttribute('id');var idInput=f.querySelector('input[name=line_id]');if(idInput){idInput.disabled=true;}}",
    "        return;",
    "      }",
    "      err.textContent=(out.data&&out.data.message)||'保存失败，请检查字段。';",
    "    }).catch(function(){setLineButtons(f,false);err.textContent='网络异常，请重试。';});",
    "  }",
    "  setLineButtons(f,true);",
    "  var fileInput=f.querySelector('input[name=image_file]');",
    "  var file=fileInput&&fileInput.files&&fileInput.files[0];",
    "  if(!file){sendLine();return;}",
    "  var uf=new FormData();uf.append('file',file);",
    "  fetch('/api/admin/upload-image',{method:'POST',credentials:'same-origin',headers:{'x-csrf-token':csrf},body:uf})",
    "    .then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});})",
    "    .then(function(out){",
    "      if(out.status!==200){setLineButtons(f,false);err.textContent=(out.data&&out.data.message)||'图片上传失败';return;}",
    "      body.image_key=out.data.image_key;sendLine();",
    "    })",
    "    .catch(function(){setLineButtons(f,false);err.textContent='图片上传网络异常，请重试。';});",
    "});",
    "document.addEventListener('click',function(ev){",
    "  var t=ev.target;",
    "  if(!t.hasAttribute('data-line-delete')){return;}",
    "  var lineId=t.getAttribute('data-line-delete');",
    "  var name=t.getAttribute('data-line-name')||lineId;",
    "  if(!confirm('删除产品线「'+name+'」？线下商品不会被删除，会变成不属于任何产品线。')){return;}",
    "  var f=t.closest('form');",
    "  var err=f.querySelector('[data-line-error]');",
    "  setLineButtons(f,true);",
    "  post('/api/admin/product-lines/'+lineId+'/delete',{})",
    "    .then(function(out){",
    "      if(out.status===200){",
    "        var details=t.closest('details');if(details){details.remove();}",
    "        var selects=document.querySelectorAll('select[name=line_id]');",
    "        for(var i=0;i<selects.length;i++){for(var j=selects[i].options.length-1;j>=0;j--){if(selects[i].options[j].value===lineId){selects[i].remove(j);}}}",
    "        return;",
    "      }",
    "      setLineButtons(f,false);err.textContent=(out.data&&out.data.message)||'删除失败。';",
    "    })",
    "    .catch(function(){setLineButtons(f,false);err.textContent='网络异常，请重试。';});",
    "});",
    "})();",
  ].join("\n");
  const body =
    `<h2>菜单</h2>` +
    `<p class="muted">售罄开关立即生效（点单页置灰、下单拒绝）；下架后商品不在点单页出现，可随时上架恢复；改价只影响之后的新单，已下单按快照结算。选项组目前以 JSON 编辑，图形化编辑器以后再做。</p>` +
    linesSection +
    rows +
    `<details class="product"><summary>＋ 新增商品</summary>` +
    `<form class="admin" id="add-form">` +
    `<label>商品 ID（英文小写 + 连字符，如 banana-latte；创建后不可改） <input type="text" name="product_id" required maxlength="100" pattern="[a-z0-9-]+"></label>` +
    `<label>品名 <input type="text" name="name" required maxlength="100"></label>` +
    `<label>英文名 <input type="text" name="name_en" maxlength="100"></label>` +
    `<label>价格（分） <input type="number" name="price_amount" min="0" required></label>` +
    `<label>商品图片（PNG / JPEG / WebP，不超过 5 MB） <input type="file" name="image_file" accept="image/png,image/jpeg,image/webp"></label>` +
    lineSelect(null) +
    `<label>徽章 <input type="text" name="badge" maxlength="50"></label>` +
    `<label>英文徽章 <input type="text" name="badge_en" maxlength="50"></label>` +
    `<label>风味标签（逗号分隔） <input type="text" name="tags" maxlength="200"></label>` +
    `<label>英文风味标签（逗号分隔） <input type="text" name="tags_en" maxlength="200"></label>` +
    `<label>描述 <textarea name="description" maxlength="200"></textarea></label>` +
    `<label>英文描述 <textarea name="description_en" maxlength="2000"></textarea></label>` +
    `<label>排序 <input type="number" name="sort_order" value="99" required></label>` +
    `<label>选项组（JSON，默认为空数组） <textarea name="option_groups">[]</textarea></label>` +
    `<div class="btn-row"><button class="btn" type="submit">创建商品</button></div>` +
    `<div class="error" data-form-error></div></form></details>`;
  return adminShell(ctx, "菜单", "menu", body, `<script>${js}</script>`);
}

/** News management (0008): announcement list (drafts included,
 *  marked) with edit/add forms. Shared by /admin/news (owner) and
 *  /manager/news (product manager) — same page, different area base.
 *  Two article kinds: plain-text body edited here, or an uploaded
 *  standalone HTML page served verbatim under a sandbox CSP. */
export function renderAdminNews(
  ctx: AdminPageContext,
  announcements: AnnouncementRow[],
): string {
  const today = shopDateString(Date.now(), ctx.config.timezone);
  const summaryOf = (a: AnnouncementRow): string =>
    `${a.title} · ${a.publish_date} · ${a.published === 1 ? "已发布" : "草稿"}` +
    `${a.pinned === 1 ? " · 置顶" : ""}${a.html_key ? " · 专题" : ""}`;
  const formFields = (a: AnnouncementRow | null): string =>
    (a
      ? `<p class="muted">公告 slug：<code>${esc(a.slug)}</code>（创建后不可改）· 链接 <code>/news/${esc(a.slug)}</code></p>`
      : `<label>公告 slug（英文小写 + 连字符，如 founding-story；创建后不可改） <input type="text" name="slug" required maxlength="100" pattern="[a-z0-9-]+"></label>`) +
    `<label>标题 <input type="text" name="title" value="${esc(a?.title ?? "")}" required maxlength="200"></label>` +
    `<label>英文标题 <input type="text" name="title_en" value="${esc(a?.title_en ?? "")}" maxlength="200"></label>` +
    `<label>发布日期 <input type="date" name="publish_date" value="${esc(a?.publish_date ?? today)}" required></label>` +
    `<label>摘要（显示在新闻列表） <textarea name="summary" maxlength="500">${esc(a?.summary ?? "")}</textarea></label>` +
    `<label>英文摘要 <textarea name="summary_en" maxlength="500">${esc(a?.summary_en ?? "")}</textarea></label>` +
    `<label>正文（纯文本，空行分段；专题公告可留空） <textarea name="body" maxlength="20000">${esc(a?.body ?? "")}</textarea></label>` +
    `<label>英文正文 <textarea name="body_en" maxlength="20000">${esc(a?.body_en ?? "")}</textarea></label>` +
    `<input type="hidden" name="cover_image_key" value="${esc(a?.cover_image_key ?? "")}">` +
    (a?.cover_image_key
      ? `<p class="muted">当前封面图：<a href="/assets/${esc(a.cover_image_key)}" target="_blank" rel="noreferrer">${esc(a.cover_image_key)}</a><br><img src="/assets/${esc(a.cover_image_key)}" alt="${esc(a.title)}" style="max-width:160px;max-height:120px;border-radius:8px"></p>` +
        `<label><input type="checkbox" name="clear_cover"> 清除当前封面图</label>`
      : "") +
    `<label>封面图（PNG / JPEG / WebP，不超过 5 MB；不选则保持当前封面） <input type="file" name="cover_file" accept="image/png,image/jpeg,image/webp"></label>` +
    `<input type="hidden" name="html_key" value="${esc(a?.html_key ?? "")}">` +
    (a?.html_key
      ? `<p class="muted">当前专题 HTML：<code>${esc(a.html_key)}</code>（发布后整页原样呈现，隔离运行，碰不到站点登录状态）</p>` +
        `<label><input type="checkbox" name="clear_html"> 清除专题 HTML（改回普通公告）</label>`
      : "") +
    `<label>专题 HTML（.html 文件，不超过 5 MB；上传后这篇公告整页按该文件呈现） <input type="file" name="html_file" accept=".html,text/html"></label>` +
    `<label><input type="checkbox" name="pinned"${a?.pinned === 1 ? " checked" : ""}> 置顶（排在所有公告最前面）</label>` +
    `<label><input type="checkbox" name="published"${a?.published === 1 ? " checked" : ""}> 发布（不勾选是草稿，顾客看不到）</label>`;
  const rows = announcements
    .map(
      (a) =>
        `<details class="news"><summary data-news-summary="${esc(a.slug)}">${esc(summaryOf(a))}</summary>` +
        `<form class="admin" data-news-form="${esc(a.slug)}">` +
        formFields(a) +
        `<div class="btn-row"><button class="btn" type="submit">保存</button>` +
        `<button class="btn danger" type="button" data-news-delete="${esc(a.slug)}" data-news-title="${esc(a.title)}">删除公告</button></div>` +
        `<div class="ok" data-news-ok></div><div class="error" data-news-error role="alert"></div></form></details>`,
    )
    .join("");
  const js = [
    "(function(){",
    "var csrf=document.querySelector('meta[name=csrf-token]').content;",
    "function post(url,body){return fetch(url,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)}).then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});});}",
    "function upload(url,file){var uf=new FormData();uf.append('file',file);return fetch(url,{method:'POST',credentials:'same-origin',headers:{'x-csrf-token':csrf},body:uf}).then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});});}",
    // Save in place with a persistent "✓ 已保存" (no reload — the
    // settings-page lesson); buttons disabled while a request is in
    // flight (the M2.1.4 race guard).
    "function setNewsButtons(f,dis){var bs=f.querySelectorAll('button');for(var i=0;i<bs.length;i++){bs[i].disabled=dis;}}",
    "function summaryText(d){return d.title+' · '+d.publish_date+' · '+(d.published===1?'已发布':'草稿')+(d.pinned===1?' · 置顶':'')+(d.html_key?' · 专题':'');}",
    "document.addEventListener('submit',function(ev){",
    "  var f=ev.target;",
    "  if(!f.hasAttribute('data-news-form')&&f.id!=='add-news-form'){return;}",
    "  ev.preventDefault();",
    "  var err=f.querySelector('[data-news-error]');",
    "  var ok=f.querySelector('[data-news-ok]');",
    "  err.textContent='';ok.textContent='';",
    "  var fd=new FormData(f);",
    "  var isCreate=f.id==='add-news-form';",
    "  var slug=f.getAttribute('data-news-form')||String(fd.get('slug')||'').trim();",
    "  var body={slug:slug,title:String(fd.get('title')||'').trim(),title_en:String(fd.get('title_en')||''),summary:String(fd.get('summary')||''),summary_en:String(fd.get('summary_en')||''),body:String(fd.get('body')||''),body_en:String(fd.get('body_en')||''),publish_date:String(fd.get('publish_date')||''),pinned:!!fd.get('pinned'),published:!!fd.get('published'),cover_image_key:fd.get('clear_cover')?'':String(fd.get('cover_image_key')||''),html_key:fd.get('clear_html')?'':String(fd.get('html_key')||'')};",
    "  if(isCreate){body.create=true;}",
    "  function fail(msg){setNewsButtons(f,false);err.textContent=msg;}",
    "  function sendNews(){",
    "    post('/api/admin/announcements',body).then(function(out){",
    "      setNewsButtons(f,false);",
    "      if(out.status===200||out.status===201){",
    "        ok.textContent='✓ 已保存';",
    "        var coverHidden=f.querySelector('input[name=cover_image_key]');if(coverHidden){coverHidden.value=out.data.cover_image_key||'';}",
    "        var htmlHidden=f.querySelector('input[name=html_key]');if(htmlHidden){htmlHidden.value=out.data.html_key||'';}",
    "        var summary=document.querySelector('[data-news-summary=\"'+out.data.slug+'\"]');",
    "        if(summary){summary.textContent=summaryText(out.data);}",
    "        if(isCreate){f.setAttribute('data-news-form',out.data.slug);f.removeAttribute('id');var slugInput=f.querySelector('input[name=slug]');if(slugInput){slugInput.disabled=true;}}",
    "        return;",
    "      }",
    "      err.textContent=(out.data&&out.data.message)||'保存失败，请检查字段。';",
    "    }).catch(function(){fail('网络异常，请重试。');});",
    "  }",
    "  setNewsButtons(f,true);",
    "  var coverInput=f.querySelector('input[name=cover_file]');",
    "  var coverFile=coverInput&&coverInput.files&&coverInput.files[0];",
    "  var htmlInput=f.querySelector('input[name=html_file]');",
    "  var htmlFile=htmlInput&&htmlInput.files&&htmlInput.files[0];",
    "  function sendHtml(){",
    "    if(!htmlFile){sendNews();return;}",
    "    upload('/api/admin/upload-html',htmlFile).then(function(out){",
    "      if(out.status!==200){fail((out.data&&out.data.message)||'HTML 上传失败');return;}",
    "      body.html_key=out.data.html_key;sendNews();",
    "    }).catch(function(){fail('HTML 上传网络异常，请重试。');});",
    "  }",
    "  if(!coverFile){sendHtml();return;}",
    "  upload('/api/admin/upload-image',coverFile).then(function(out){",
    "    if(out.status!==200){fail((out.data&&out.data.message)||'封面图上传失败');return;}",
    "    body.cover_image_key=out.data.image_key;sendHtml();",
    "  }).catch(function(){fail('封面图上传网络异常，请重试。');});",
    "});",
    "document.addEventListener('click',function(ev){",
    "  var t=ev.target;",
    "  if(!t.hasAttribute('data-news-delete')){return;}",
    "  var slug=t.getAttribute('data-news-delete');",
    "  var title=t.getAttribute('data-news-title')||slug;",
    "  if(!confirm('删除公告「'+title+'」？顾客将看不到这篇，上传的封面图和专题 HTML 文件仍留在存储里。')){return;}",
    "  var f=t.closest('form');",
    "  var err=f.querySelector('[data-news-error]');",
    "  setNewsButtons(f,true);",
    "  post('/api/admin/announcements/'+slug+'/delete',{})",
    "    .then(function(out){",
    "      if(out.status===200){var details=t.closest('details');if(details){details.remove();}return;}",
    "      setNewsButtons(f,false);err.textContent=(out.data&&out.data.message)||'删除失败。';",
    "    })",
    "    .catch(function(){setNewsButtons(f,false);err.textContent='网络异常，请重试。';});",
    "});",
    "})();",
  ].join("\n");
  const body =
    `<h2>公告</h2>` +
    `<p class="muted">公告出现在首页“新闻”页签，置顶的排最前，其余按发布日期倒序。普通公告填正文即可；专题公告上传一个 .html 文件，整页按该文件呈现（隔离运行，碰不到站点登录状态）。草稿顾客看不到。</p>` +
    (announcements.length === 0 ? `<p class="muted">还没有公告，先在下面新建一篇。</p>` : rows) +
    `<details class="news"><summary>＋ 新增公告</summary>` +
    `<form class="admin" id="add-news-form">` +
    formFields(null) +
    `<div class="btn-row"><button class="btn" type="submit">创建公告</button></div>` +
    `<div class="ok" data-news-ok></div><div class="error" data-news-error role="alert"></div></form></details>`;
  return adminShell(ctx, "公告", "news", body, `<script>${js}</script>`);
}

/** Settings: editable limits / pause switch + editable brand fields (M8),
 *  plus the read-only table of every settings key. */
export function renderAdminSettings(
  ctx: AdminPageContext,
  settings: Record<string, string>,
  limits: { max_open_orders?: number | undefined; max_orders_per_min?: number | undefined },
  paused: boolean,
): string {
  const rows = Object.entries(settings)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`)
    .join("");
  // L2 (DESIGN.md §8): payment level — only an explicit "2" means
  // merchant-code payment; anything else (including unset) is L1.
  const payLevel = settings["pay.level"] === "2" ? "2" : "1";
  const js = [
    "(function(){",
    "var csrf=document.querySelector('meta[name=csrf-token]').content;",
    // Updates one row of the read-only config table in place, so a save
    // shows its result without a page reload (the old 600ms reload wiped
    // the "已保存" message before the user could see it).
    "function updateConfigRow(key,value){var rows=document.querySelectorAll('.kv-table tbody tr');for(var i=0;i<rows.length;i++){var cells=rows[i].querySelectorAll('td');if(cells.length>=2&&cells[0].textContent===key){cells[1].textContent=value;return;}}}",
    "var err=document.getElementById('settings-error');",
    "var ok=document.getElementById('settings-ok');",
    "document.getElementById('settings-form').addEventListener('submit',function(ev){",
    "  ev.preventDefault();",
    "  var body={",
    "    max_open_orders:document.getElementById('max_open_orders').value.trim(),",
    "    max_orders_per_min:document.getElementById('max_orders_per_min').value.trim(),",
    "    shop_paused:document.getElementById('shop_paused').checked?'1':'0',",
    "    pay_level:document.getElementById('pay_level').value",
    "  };",
    "  fetch('/api/admin/settings',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)})",
    "    .then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});})",
    "    .then(function(out){if(out.status===200){ok.textContent='✓ 已保存';err.textContent='';updateConfigRow('limits.max_open_orders',body.max_open_orders);updateConfigRow('limits.max_orders_per_min',body.max_orders_per_min);updateConfigRow('shop.paused',body.shop_paused);updateConfigRow('pay.level',body.pay_level);document.getElementById('shop-status-line').textContent='当前接单状态：'+(body.shop_paused==='1'?'已暂停接单':'正常接单中');return;}err.textContent=(out.data&&out.data.message)||'保存失败。';})",
    "    .catch(function(){err.textContent='网络异常，请重试。';});",
    "});",
    // Brand form (M8): posts the settings keys directly; empty clears a field.
    "var berr=document.getElementById('brand-error');",
    "var bok=document.getElementById('brand-ok');",
    "document.getElementById('brand-form').addEventListener('submit',function(ev){",
    "  ev.preventDefault();",
    "  var body={};",
    ...BRAND_SETTINGS_FIELDS.map(
      (f) =>
        `  body[${JSON.stringify(f.key)}]=document.getElementById(${JSON.stringify(brandFieldId(f.key))}).value;`,
    ),
    "  fetch('/api/admin/settings',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)})",
    "    .then(function(res){return res.json().then(function(d){return {status:res.status,data:d};});})",
    "    .then(function(out){if(out.status===200){bok.textContent='✓ 已保存';berr.textContent='';Object.keys(body).forEach(function(k){updateConfigRow(k,body[k]);});return;}berr.textContent=(out.data&&out.data.message)||'保存失败。';})",
    "    .catch(function(){berr.textContent='网络异常，请重试。';});",
    "});",
    "})();",
  ].join("\n");
  const brandInputs = BRAND_SETTINGS_FIELDS.map((f) => {
    const value = esc(settings[f.key] ?? "");
    const id = brandFieldId(f.key);
    const input = f.multiline
      ? `<textarea id="${id}" name="${esc(f.key)}" maxlength="${f.maxLength}" rows="3">${value}</textarea>`
      : `<input type="text" id="${id}" name="${esc(f.key)}" maxlength="${f.maxLength}" value="${value}">`;
    return `<label>${esc(f.label)} ${input}</label>`;
  }).join("");
  const body =
    `<h2>设置</h2>` +
    `<p><strong id="shop-status-line">当前接单状态：${paused ? "已暂停接单" : "正常接单中"}</strong></p>` +
    `<h3>接单控制</h3>` +
    `<form class="admin" id="settings-form">` +
    `<label>同时未完成单上限（留空 = 不限） <input type="text" id="max_open_orders" value="${limits.max_open_orders ?? ""}" inputmode="numeric" placeholder="如 20"></label>` +
    `<label>每分钟下单上限（留空 = 不限） <input type="text" id="max_orders_per_min" value="${limits.max_orders_per_min ?? ""}" inputmode="numeric" placeholder="如 10"></label>` +
    `<label>支付方式 <select id="pay_level"><option value="1"${payLevel === "1" ? " selected" : ""}>到店付（L1）</option><option value="2"${payLevel === "2" ? " selected" : ""}>商户收款码（L2）</option></select></label>` +
    `<label><input type="checkbox" id="shop_paused"${paused ? " checked" : ""}> 暂停接单（勾选后新单全部拒绝，顾客看到“暂停接单”）</label>` +
    `<div class="btn-row"><button class="btn" type="submit">保存接单控制</button></div>` +
    `<div class="error" id="settings-error" role="alert"></div><div class="ok" id="settings-ok"></div></form>` +
    `<h3>品牌</h3>` +
    `<p class="muted">改完保存即生效，不用重新部署；留空表示恢复默认。</p>` +
    `<form class="admin" id="brand-form">` +
    brandInputs +
    `<div class="btn-row"><button class="btn" type="submit">保存品牌</button></div>` +
    `<div class="error" id="brand-error" role="alert"></div><div class="ok" id="brand-ok"></div></form>` +
    `<h3>全部配置（只读）</h3>` +
    (rows
      ? `<table class="kv-table"><tbody>${rows}</tbody></table>`
      : `<p class="muted">暂无配置。</p>`);
  return adminShell(ctx, "设置", "settings", body, `<script>${js}</script>`);
}

/** DOM id for a brand field input: "brand.name" -> "brand-name". */
function brandFieldId(key: string): string {
  return key.replaceAll(".", "-");
}

export interface StatusData {
  version: string;
  shopDate: string;
  ordersByStatus: Record<string, number>;
  products: { total: number; available: number };
  outboxPending: number;
  outboxFailed: number;
  failedAnswers: number;
  latestWxMessageAt: number | null;
  latestReportRun: { shop_date: string; status: string; sent_at: number | null } | null;
  /** Today's confirmed payments, oldest first (L2 reconciliation). */
  payments: ConfirmedPayment[];
}

/** Observability page (§12.1): counts only — no tokens, no contact info,
 *  no openids, no message text. */
export function renderAdminStatus(ctx: AdminPageContext, data: StatusData): string {
  const totalOrders = Object.values(data.ordersByStatus).reduce((a, b) => a + b, 0);
  const statusRows = Object.entries(data.ordersByStatus)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([s, n]) => `<tr><td>${esc(ORDER_STATUS_LABELS[s] ?? s)}</td><td>${n}</td></tr>`)
    .join("");
  const wxLine =
    data.latestWxMessageAt === null
      ? "暂无（微信回调在 M4 接入后显示）"
      : shopTime(data.latestWxMessageAt, ctx.config.timezone);
  const reportLine =
    data.latestReportRun === null
      ? "暂无（经营日报在 M7 接入后显示）"
      : `${esc(data.latestReportRun.shop_date)} · ${esc(data.latestReportRun.status)}`;
  // L2 (DESIGN.md §8): daily reconciliation — today's confirmed
  // payments, to check against the merchant App's receipt record.
  // Refunded orders are excluded (their money is no longer received).
  // All amounts share the shop currency, so the total adds plainly.
  const paymentsTotal = data.payments.reduce((a, p) => a + p.total_amount, 0);
  const paymentRows = data.payments
    .map(
      (p) =>
        `<tr><td>${esc(p.pickup_no)}</td><td>${esc(formatAmount(p.total_amount, p.currency_unit, p.minor_unit))}</td>` +
        `<td>${esc(p.pay_level === 2 ? "商户收款码" : "到店付")}</td><td>${esc(p.confirmed_by)}</td>` +
        `<td>${esc(shopTime(p.confirmed_at, ctx.config.timezone))}</td></tr>`,
    )
    .join("");
  const reconciliation =
    `<h3>今日收款对账</h3>` +
    `<p class="muted">与商户 App 里的到账记录逐笔核对；退款的不在其中。</p>` +
    (data.payments.length > 0
      ? `<table class="admin"><thead><tr><th>取餐号</th><th>金额</th><th>方式</th><th>确认人</th><th>确认时间</th></tr></thead><tbody>${paymentRows}` +
        `<tr><td>合计</td><td>${esc(formatAmount(paymentsTotal, data.payments[0]?.currency_unit ?? "CNY", data.payments[0]?.minor_unit ?? 100))}</td><td colspan="3">${data.payments.length} 笔</td></tr></tbody></table>`
      : `<p class="muted">今日暂无已确认收款。</p>`);
  const body =
    `<h2>状态</h2>` +
    `<section class="card"><table class="kv-table"><tbody>` +
    `<tr><td>版本</td><td>${esc(data.version)}</td></tr>` +
    `<tr><td>店铺日期</td><td>${esc(data.shopDate)}</td></tr>` +
    `<tr><td>今日订单</td><td>${totalOrders} 单</td></tr>` +
    `<tr><td>商品</td><td>${data.products.total} 款，其中在售 ${data.products.available} 款</td></tr>` +
    `<tr><td>提醒待发送</td><td>${data.outboxPending} 条${data.outboxFailed > 0 ? `（失败 ${data.outboxFailed} 条）` : ""}</td></tr>` +
    `<tr><td>企微提醒</td><td>${ctx.webhookConfigured ? "已配置" : "未配置（只靠管理页轮询提醒）"}</td></tr>` +
    `<tr><td>失败的 AI 答案</td><td>${data.failedAnswers} 条</td></tr>` +
    `<tr><td>最近一次微信回调</td><td>${wxLine}</td></tr>` +
    `<tr><td>最近一次日报</td><td>${reportLine}</td></tr>` +
    `</tbody></table></section>` +
    reconciliation +
    (statusRows
      ? `<h3>今日订单分状态</h3><table class="admin"><thead><tr><th>状态</th><th>数量</th></tr></thead><tbody>${statusRows}</tbody></table>`
      : `<p class="muted">今天还没有订单。</p>`);
  return adminShell(ctx, "状态", "status", body);
}

/** Login page (public). */
export function renderAdminLogin(
  config: ShopConfig,
  opts: { configured: boolean; error?: string; csrfToken?: string },
): string {
  const body =
    `<main><section class="card" style="max-width:420px;margin:40px auto">` +
    `<h2>店长登录</h2>` +
    (opts.configured
      ? `<form class="admin" method="post" action="/admin/login">` +
        // Double-submit token (2026-12-24 audit), matched against
        // the __Host-form_csrf cookie set with this page.
        `<input type="hidden" name="_csrf" value="${esc(opts.csrfToken ?? "")}">` +
        `<label>店主口令 <input type="password" name="passphrase" required autocomplete="current-password"></label>` +
        `<div class="btn-row"><button class="btn" type="submit">登录</button></div></form>`
      : `<p class="error">管理员口令尚未配置：请按 docs/M3-NOTES.md 生成口令并设为 Worker Secret 后再登录。</p>`) +
    (opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : "") +
    `<p class="muted">口令由安装向导生成，只打印一次；登录后 12 小时过期，可随时退出吊销。</p>` +
    `</section></main>`;
  return pageShell(config, "店长登录", body, `<style>${ADMIN_CSS}</style>`);
}

/** Join page (public): consume a one-time code. Shared by staff and
 *  manager — only the title, scope copy and form action differ. */
function renderJoinPage(
  config: ShopConfig,
  opts: { title: string; action: string; hint: string; error?: string | undefined; csrfToken?: string | undefined },
): string {
  const body =
    `<main><section class="card" style="max-width:420px;margin:40px auto">` +
    `<h2>${esc(opts.title)}</h2>` +
    `<p class="muted">${esc(opts.hint)}</p>` +
    `<form class="admin" method="post" action="${esc(opts.action)}">` +
    // Double-submit token (2026-12-24 audit), matched against the
    // __Host-form_csrf cookie set with this page.
    `<input type="hidden" name="_csrf" value="${esc(opts.csrfToken ?? "")}">` +
    `<label>加入码 <input type="text" name="code" required maxlength="16" autocomplete="off" style="text-transform:uppercase"></label>` +
    `<div class="btn-row"><button class="btn" type="submit">加入</button></div></form>` +
    (opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : "") +
    `</section></main>`;
  return pageShell(config, opts.title, body, `<style>${ADMIN_CSS}</style>`);
}

/** Staff join page (public): consume a one-time staff code. */
export function renderStaffJoin(
  config: ShopConfig,
  opts: { error?: string | undefined; csrfToken?: string | undefined },
): string {
  return renderJoinPage(config, {
    title: "店员加入",
    action: "/staff/join",
    hint: "输入店主在管理页发给你的 16 位加入码，加入后可在本设备上查看订单、推进状态。加入后长期有效，直到店主生成新的加入码为止。",
    error: opts.error,
    csrfToken: opts.csrfToken,
  });
}

/** Manager join page (public): consume a one-time manager code. */
export function renderManagerJoin(
  config: ShopConfig,
  opts: { error?: string | undefined; csrfToken?: string | undefined },
): string {
  return renderJoinPage(config, {
    title: "产品经理加入",
    action: "/manager/join",
    hint: "输入店主在管理页发给你的 16 位加入码，加入后可在本设备上查看和修改菜单（商品、售罄、下架、图片）、发布公告。加入后长期有效，直到店主生成新的加入码为止。",
    error: opts.error,
    csrfToken: opts.csrfToken,
  });
}
