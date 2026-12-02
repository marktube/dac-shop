// Server-rendered HTML for the web ordering site (DESIGN.md §5).
// No framework, no external assets: one inline stylesheet + one inline
// script per page, mobile-first (customers order from phones, often
// inside WeChat). All shop-derived strings are escaped; the lookup page
// never shows a customer name or contact details (§6.1 — items/status
// only; the pickup number is display-only, never a credential).

import type { OrderRow, ProductRow } from "./db.ts";
import type { ShopConfig } from "./config.ts";
import { formatAmount, FULFILLMENT_MODE_LABELS } from "./config.ts";

export function esc(value: string | null | undefined): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface DisplayOption {
  id: string;
  label: string;
  price_delta: number;
}

export interface DisplayOptionGroup {
  id: string;
  name: string;
  required: boolean;
  default_option_id?: string;
  options: DisplayOption[];
}

export interface DisplayProduct {
  product_id: string;
  name: string;
  name_en: string | null;
  price_amount: number;
  category: string | null;
  series: string | null;
  badge: string | null;
  tags: string[];
  description: string | null;
  /** Storage key under /assets/* (null = no image; renders without one). */
  image_key: string | null;
  available: number;
  sort_order: number;
  option_groups: DisplayOptionGroup[];
}

function safeJsonArray<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Turns D1 product rows into render-ready products (bad JSON degrades to empty). */
export function displayProducts(rows: readonly ProductRow[]): DisplayProduct[] {
  return rows.map((r) => ({
    product_id: r.product_id,
    name: r.name,
    name_en: r.name_en,
    price_amount: r.price_amount,
    category: r.category,
    series: r.series,
    badge: r.badge,
    tags: safeJsonArray<string[]>(r.tags, []),
    description: r.description,
    image_key: r.image_key ?? null,
    available: r.available,
    sort_order: r.sort_order,
    option_groups: safeJsonArray<DisplayOptionGroup[]>(r.option_groups, []),
  }));
}

/** Groups products by series, preserving first-seen series order. */
export function groupBySeries(products: readonly DisplayProduct[]): { series: string; products: DisplayProduct[] }[] {
  const groups: { series: string; products: DisplayProduct[] }[] = [];
  for (const p of products) {
    const name = p.series ?? "";
    let group = groups.find((g) => g.series === name);
    if (!group) {
      group = { series: name, products: [] };
      groups.push(group);
    }
    group.products.push(p);
  }
  return groups;
}

export const ORDER_STATUS_LABELS: Readonly<Record<string, string>> = {
  created: "已下单",
  preparing: "制作中",
  ready: "可取餐",
  completed: "已完成",
  cancelled: "已取消",
  delivered: "已送达",
};

/** Human labels for pay_status (never show the raw value to staff). */
export const PAY_STATUS_LABELS: Readonly<Record<string, string>> = {
  unpaid: "未支付",
  claimed: "待确认",
  confirmed: "已确认",
  refunded: "已退款",
};

/** Timeline labels for order_events that are not status moves. */
export const ORDER_EVENT_LABELS: Readonly<Record<string, string>> = {
  pay_confirmed: "确认支付",
};

const CSS = [
  "*{box-sizing:border-box}",
  "body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;color:#222;background:#faf7f2}",
  "a{color:#8a5a2b}",
  "header.hero{padding:28px 16px 20px;text-align:center;background:#fff;border-bottom:1px solid #eadfce}",
  "header.hero h1{margin:0;font-size:24px}",
  "header.hero .slogan{margin:8px 0 0;color:#8a5a2b;font-size:15px}",
  "header.hero .story,.meta{margin:6px 0 0;color:#777;font-size:13px}",
  "main{max-width:640px;margin:0 auto;padding:12px 12px 120px}",
  "h2.series{margin:22px 4px 8px;font-size:17px;border-left:4px solid #c89b6a;padding-left:8px}",
  ".card{background:#fff;border:1px solid #eadfce;border-radius:12px;padding:14px;margin:10px 0}",
  ".card.soldout{opacity:.55}",
  ".card img.product-img{width:100%;border-radius:10px;display:block;margin-bottom:8px}",
  ".req{color:#b3261e;font-weight:700}",
  ".card h3{margin:0 0 4px;font-size:16px}",
  ".badge{display:inline-block;background:#f3e3c8;color:#7a4d16;border-radius:4px;font-size:12px;padding:1px 6px;margin-left:6px}",
  ".tags{color:#999;font-size:12px;margin:2px 0 6px}",
  ".price{font-weight:700;font-size:16px}",
  ".soldout-tag{color:#b3261e;font-weight:700;margin-left:8px}",
  ".opt-group{margin:8px 0}",
  ".opt-group .label{font-size:13px;color:#666;margin-bottom:4px}",
  ".opt-group label{display:inline-block;border:1px solid #ddd;border-radius:16px;padding:5px 12px;margin:0 6px 6px 0;font-size:14px;cursor:pointer}",
  ".opt-group input{position:absolute;opacity:0;pointer-events:none}",
  ".opt-group input:checked+span{font-weight:700}",
  ".opt-group label:has(input:checked){border-color:#8a5a2b;background:#fdf3e3}",
  ".qty-row{display:flex;align-items:center;gap:10px;margin:8px 0}",
  ".qty-row button{width:32px;height:32px;font-size:18px;border:1px solid #ddd;background:#fff;border-radius:8px}",
  ".note-input{width:100%;border:1px solid #ddd;border-radius:8px;padding:8px;font-size:14px;margin-top:6px}",
  ".add-btn{width:100%;margin-top:10px;padding:11px;background:#8a5a2b;color:#fff;border:0;border-radius:10px;font-size:16px}",
  ".add-btn:disabled{background:#bbb}",
  "#cart{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #eadfce;padding:10px 12px;max-width:640px;margin:0 auto}",
  "#cart .line{font-size:14px;padding:3px 0;border-bottom:1px dashed #eee}",
  "#cart .line button{float:right;border:0;background:none;color:#b3261e;font-size:14px}",
  "#cart .total{font-weight:700;margin:6px 0}",
  "#cart .checkout-btn{width:100%;padding:12px;background:#8a5a2b;color:#fff;border:0;border-radius:10px;font-size:17px}",
  "#cart .checkout-btn:disabled{background:#bbb}",
  "form.checkout label{display:block;font-size:14px;margin:10px 0 4px}",
  "form.checkout input[type=text],form.checkout input[type=tel],form.checkout textarea{width:100%;border:1px solid #ddd;border-radius:8px;padding:9px;font-size:15px}",
  "form.checkout textarea{min-height:56px}",
  ".radio-row label{display:inline-block;margin:0 12px 6px 0;font-size:15px}",
  "#order-error{color:#b3261e;font-size:14px;min-height:20px;margin:8px 0}",
  ".pickup{font-size:44px;font-weight:800;text-align:center;letter-spacing:4px;margin:8px 0}",
  ".status{text-align:center;font-size:18px;font-weight:700}",
  ".status.cancelled{color:#b3261e}",
  ".kv{font-size:14px;color:#555;margin:4px 0}",
  ".item{border-bottom:1px dashed #eee;padding:8px 0;font-size:15px}",
  ".item .opts{color:#888;font-size:13px}",
  ".center{text-align:center}",
  ".muted{color:#888;font-size:13px}",
].join("\n");

export function pageShell(config: ShopConfig, title: string, body: string, extraHead = "", extraBody = ""): string {
  return (
    "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
    `<meta name="referrer" content="no-referrer">\n<title>${esc(title)} - ${esc(config.brandName)}</title>\n` +
    `<style>${CSS}</style>\n${extraHead}</head>\n<body>\n${body}\n${extraBody}</body>\n</html>`
  );
}

function heroHtml(config: ShopConfig): string {
  const parts = [`<header class="hero"><h1>${esc(config.brandName)}</h1>`];
  if (config.slogan) parts.push(`<p class="slogan">${esc(config.slogan)}</p>`);
  if (config.tagline) parts.push(`<p class="meta">${esc(config.tagline)}</p>`);
  if (config.story) parts.push(`<p class="story">${esc(config.story)}</p>`);
  const meta: string[] = [];
  if (config.address) meta.push(esc(config.address));
  if (config.openingHours) meta.push(`营业时间：${esc(config.openingHours)}`);
  if (config.pickupNote) meta.push(esc(config.pickupNote));
  if (meta.length > 0) parts.push(`<p class="meta">${meta.join(" · ")}</p>`);
  parts.push("</header>");
  return parts.join("\n");
}

function productCardHtml(config: ShopConfig, p: DisplayProduct): string {
  const soldOut = p.available === 0;
  const groups = p.option_groups
    .map((g) => {
      const opts = g.options
        .map(
          (o) =>
            `<label><input type="radio" name="opt-${esc(p.product_id)}-${esc(g.id)}" value="${esc(o.id)}"${o.id === g.default_option_id ? " checked" : ""}><span>${esc(o.label)}</span></label>`,
        )
        .join("");
      return `<div class="opt-group" data-group="${esc(g.id)}"><div class="label">${esc(g.name)}</div>${opts}</div>`;
    })
    .join("");
  return (
    `<article class="card${soldOut ? " soldout" : ""}" data-product-id="${esc(p.product_id)}" data-price="${p.price_amount}">` +
    (p.image_key
      ? `<img class="product-img" src="/assets/${esc(p.image_key)}" alt="${esc(p.name)}" loading="lazy">`
      : "") +
    `<h3>${esc(p.name)}${p.badge ? `<span class="badge">${esc(p.badge)}</span>` : ""}</h3>` +
    (p.name_en ? `<div class="tags">${esc(p.name_en)}</div>` : "") +
    (p.tags.length > 0 ? `<div class="tags">${p.tags.map(esc).join(" · ")}</div>` : "") +
    (p.description ? `<div class="tags">${esc(p.description)}</div>` : "") +
    `<div><span class="price">${esc(formatAmount(p.price_amount, config.currencyUnit, config.minorUnit))}</span>` +
    (soldOut ? `<span class="soldout-tag">售罄</span>` : "") +
    `</div>${groups}` +
    `<div class="qty-row"><span>数量</span><button type="button" data-qty="-1" aria-label="减一杯">−</button><span class="qty" data-qty-value>1</span><button type="button" data-qty="+1" aria-label="加一杯">＋</button><span class="muted">每款最多 4 杯</span></div>` +
    `<input class="note-input" type="text" placeholder="单品备注（可选）" maxlength="200" data-line-note>` +
    `<button type="button" class="add-btn" data-add${soldOut ? " disabled" : ""}>${soldOut ? "已售罄" : "加入点单"}</button>` +
    `</article>`
  );
}

/** Inline cart + checkout script (no framework, no external files). */
function orderScriptHtml(): string {
  const js = [
    "(function(){",
    "var menuEl=document.getElementById('menu-data');",
    "var MENU=JSON.parse(menuEl.textContent);",
    "var cart=[];",
    "var cartEl=document.getElementById('cart-lines');",
    "var totalEl=document.getElementById('cart-total');",
    "var checkoutBtn=document.getElementById('checkout-btn');",
    "var errorEl=document.getElementById('order-error');",
    "function money(fen){return '¥'+(fen/100).toFixed(2);}",
    "function selectedOptions(card){",
    "  var out=[];",
    "  var groups=card.querySelectorAll('.opt-group');",
    "  for(var i=0;i<groups.length;i++){",
    "    var checked=groups[i].querySelector('input:checked');",
    "    if(checked){out.push(checked.value);}",
    "  }",
    "  return out;",
    "}",
    "function renderCart(){",
    "  if(cart.length===0){cartEl.innerHTML='<div class=\"muted\">购物车还是空的，先加入一杯吧。</div>';totalEl.textContent='';checkoutBtn.disabled=true;return;}",
    "  var total=0;var html='';",
    "  cart.forEach(function(line,idx){",
    "    var p=MENU[line.product_id];",
    "    var lineTotal=p.price_amount*line.qty;total+=lineTotal;",
    "    html+='<div class=\"line\">'+p.name+' × '+line.qty+' · '+money(lineTotal)+' <button type=\"button\" data-remove=\"'+idx+'\">移除</button></div>';",
    "  });",
    "  cartEl.innerHTML=html;totalEl.textContent='合计 '+money(total);checkoutBtn.disabled=false;",
    "}",
    "document.addEventListener('click',function(ev){",
    "  var t=ev.target;",
    "  if(t.hasAttribute('data-qty')){",
    "    var card=t.closest('.card');var qtyEl=card.querySelector('[data-qty-value]');",
    "    var q=parseInt(qtyEl.textContent,10)+(t.getAttribute('data-qty')==='-1'?-1:1);",
    "    if(q<1)q=1;if(q>4)q=4;qtyEl.textContent=String(q);return;",
    "  }",
    "  if(t.hasAttribute('data-remove')){",
    "    cart.splice(parseInt(t.getAttribute('data-remove'),10),1);renderCart();return;",
    "  }",
    "  if(t.hasAttribute('data-add')){",
    "    var card2=t.closest('.card');",
    "    var pid=card2.getAttribute('data-product-id');",
    "    var qty2=parseInt(card2.querySelector('[data-qty-value]').textContent,10);",
    "    var noteEl=card2.querySelector('[data-line-note]');",
    "    var note=noteEl?noteEl.value.trim():'';",
    "    var opts=selectedOptions(card2);",
    "    var key=pid+'|'+opts.join(',');",
    "    var found=null;",
    "    for(var i=0;i<cart.length;i++){if(cart[i].key===key){found=cart[i];break;}}",
    "    if(found){found.qty=Math.min(4,found.qty+qty2);}",
    "    else{cart.push({key:key,product_id:pid,qty:qty2,options:opts,note:note});}",
    "    if(noteEl){noteEl.value='';}",
    "    renderCart();",
    "    document.getElementById('cart').scrollIntoView({behavior:'smooth'});",
    "  }",
    "});",
    "var deskField=document.getElementById('desk-field');",
    "var modeInputs=document.querySelectorAll('input[name=fulfillment_mode]');",
    "function syncDesk(){",
    "  var mode='pickup';",
    "  for(var i=0;i<modeInputs.length;i++){if(modeInputs[i].checked){mode=modeInputs[i].value;}}",
    "  if(deskField){deskField.style.display=(mode==='deliver_to_desk')?'block':'none';}",
    "}",
    "for(var m=0;m<modeInputs.length;m++){modeInputs[m].addEventListener('change',syncDesk);}",
    "syncDesk();",
    "document.getElementById('checkout-form').addEventListener('submit',function(ev){",
    "  ev.preventDefault();",
    "  errorEl.textContent='';",
    "  if(cart.length===0){errorEl.textContent='购物车还是空的。';return;}",
    "  var mode='pickup';",
    "  for(var i=0;i<modeInputs.length;i++){if(modeInputs[i].checked){mode=modeInputs[i].value;}}",
    "  var fields={};",
    "  var deskInput=document.getElementById('desk_no');",
    "  if(deskInput&&deskInput.value.trim()){fields.desk_no=deskInput.value.trim();}",
    "  var body={",
    "    order_uuid:(window.crypto&&crypto.randomUUID)?crypto.randomUUID():'00000000-0000-4000-8000-'+Date.now().toString(16),",
    "    lines:cart.map(function(l){var line={product_id:l.product_id,qty:l.qty,options:l.options};if(l.note){line.note=l.note;}return line;}),",
    "    fulfillment_mode:mode,",
    "    source:'direct',",
    "    fulfillment_fields:fields",
    "  };",
    "  var name=document.getElementById('customer_name').value.trim();",
    "  var contact=document.getElementById('contact').value.trim();",
    "  var reqText=document.getElementById('requested_text').value.trim();",
    "  var note=document.getElementById('note').value.trim();",
    "  if(!name||!contact||!reqText){errorEl.textContent='请填写称呼、联系方式和取餐 / 送达时间。';return;}",
    "  body.customer_name=name;",
    "  body.contact=contact;",
    "  body.requested_text=reqText;",
    "  if(note){body.note=note;}",
    "  checkoutBtn.disabled=true;checkoutBtn.textContent='提交中…';",
    "  fetch('/api/orders',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})",
    "    .then(function(res){return res.json().then(function(data){return {status:res.status,data:data};});})",
    "    .then(function(out){",
    "      if(out.status===201||out.status===200){window.location.href=out.data.lookup_url;return;}",
    "      if(out.status===429){errorEl.textContent='现在太忙了，稍后再试。';}",
    "      else{errorEl.textContent=(out.data&&out.data.message)||'下单失败，请重试。';}",
    "      checkoutBtn.disabled=false;checkoutBtn.textContent='提交订单';",
    "    })",
    "    .catch(function(){errorEl.textContent='网络异常，请重试。';checkoutBtn.disabled=false;checkoutBtn.textContent='提交订单';});",
    "});",
    "renderCart();",
    "})();",
  ].join("\n");
  return `<script>${js}</script>`;
}

/** Storefront (`/`) or compact order page (`/order`): menu + cart + checkout. */
export function renderOrderPage(
  config: ShopConfig,
  products: readonly DisplayProduct[],
  opts: { hero: boolean },
): string {
  const groups = groupBySeries(products);
  const menuJson = JSON.stringify(
    Object.fromEntries(products.map((p) => [p.product_id, { name: p.name, price_amount: p.price_amount }])),
  ).replace(/</g, "\\u003c");
  const modeRadios = config.fulfillmentModes
    .map(
      (mode, i) =>
        `<label><input type="radio" name="fulfillment_mode" value="${esc(mode)}"${i === 0 ? " checked" : ""}> ${esc(FULFILLMENT_MODE_LABELS[mode] ?? mode)}</label>`,
    )
    .join("");
  const sections = groups
    .map(
      (g) =>
        `<h2 class="series">${esc(g.series || "菜单")}</h2>` +
        g.products.map((p) => productCardHtml(config, p)).join(""),
    )
    .join("");
  const body =
    (opts.hero ? heroHtml(config) : `<header class="hero"><h1>${esc(config.brandName)}</h1></header>`) +
    "<main>" +
    (products.length === 0
      ? '<p class="center muted">菜单正在准备中，稍后再来。</p>'
      : sections) +
    `<section class="card"><h3>结账信息</h3><form class="checkout" id="checkout-form">` +
    `<div class="radio-row">${modeRadios}</div>` +
    `<div id="desk-field" style="display:none"><label for="desk_no">工位 / 房间号</label><input type="text" id="desk_no" maxlength="100" placeholder="送餐到工位时填写"></div>` +
    `<label for="customer_name">称呼 <span class="req">*</span></label><input type="text" id="customer_name" maxlength="50" placeholder="怎么称呼你" required>` +
    `<label for="contact">联系方式 <span class="req">*</span></label><input type="tel" id="contact" maxlength="100" placeholder="微信 / 电话" required>` +
    `<label for="requested_text">取餐 / 送达时间 <span class="req">*</span></label><input type="text" id="requested_text" maxlength="100" placeholder="例如：现在做 / 10 分钟后 / 15:30" required>` +
    `<label for="note">整单备注（可选）</label><textarea id="note" maxlength="500"></textarea>` +
    `<div id="order-error" role="alert"></div>` +
    `</form></section></main>` +
    `<div id="cart"><div id="cart-lines"></div><div class="total" id="cart-total"></div>` +
    `<button type="submit" form="checkout-form" class="checkout-btn" id="checkout-btn" disabled>提交订单</button></div>` +
    `<script type="application/json" id="menu-data">${menuJson}</script>` +
    orderScriptHtml();
  return pageShell(config, opts.hero ? config.brandName : "点单", body);
}

export function renderLookupPage(
  config: ShopConfig,
  order: OrderRow,
  opts: { autoRefresh: boolean },
): string {
  const statusLabel = ORDER_STATUS_LABELS[order.order_status] ?? order.order_status;
  const items = order.items
    .map((item) => {
      const opts = safeJsonArray<Record<string, { label: string }>>(item.options_snapshot, {});
      const labels = Object.values(opts)
        .map((o) => o.label)
        .join(" · ");
      return (
        `<div class="item"><div>${esc(item.name_snapshot)} × ${item.qty} · ${esc(formatAmount(item.price_amount_snapshot * item.qty, order.currency_unit, order.minor_unit))}</div>` +
        (labels ? `<div class="opts">${esc(labels)}</div>` : "") +
        (item.note ? `<div class="opts">备注：${esc(item.note)}</div>` : "") +
        `</div>`
      );
    })
    .join("");
  const created = new Date(order.created_at).toLocaleString("zh-CN", { timeZone: config.timezone });
  const refresh = opts.autoRefresh
    ? '<meta http-equiv="refresh" content="30">'
    : "";
  const body =
    heroHtml(config) +
    "<main><section class=\"card\">" +
    `<div class="pickup">${esc(order.pickup_no)}</div>` +
    `<div class="status${order.order_status === "cancelled" ? " cancelled" : ""}">${esc(statusLabel)}</div>` +
    `<p class="kv center">${esc(FULFILLMENT_MODE_LABELS[order.fulfillment_mode] ?? order.fulfillment_mode)}` +
    (order.requested_text ? ` · ${esc(order.requested_text)}` : "") +
    `</p>` +
    `<p class="kv center">下单时间：${esc(created)}</p>` +
    items +
    `<p class="total" style="font-weight:700">合计 ${esc(formatAmount(order.total_amount, order.currency_unit, order.minor_unit))}</p>` +
    (order.note ? `<p class="kv">整单备注：${esc(order.note)}</p>` : "") +
    `<p class="kv">到店付（取餐时柜台结算）</p>` +
    `<p class="center"><a href="/">再来一单</a></p>` +
    `</section></main>`;
  return pageShell(config, `取餐号 ${order.pickup_no}`, body, refresh);
}

export function renderErrorPage(config: ShopConfig, status: number, message: string): string {
  const body =
    `<header class="hero"><h1>${esc(config.brandName)}</h1></header>` +
    `<main><section class="card center"><h3>${status}</h3><p>${esc(message)}</p>` +
    `<p><a href="/">回首页</a></p></section></main>`;
  return pageShell(config, String(status), body);
}
