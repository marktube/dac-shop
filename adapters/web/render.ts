// Server-rendered HTML for the web ordering site (DESIGN.md §5).
// No framework, no external assets: one inline stylesheet + one inline
// script per page, mobile-first (customers order from phones, often
// inside WeChat). All shop-derived strings are escaped; the lookup page
// never shows a customer name or contact details (§6.1 — items/status
// only; the pickup number is display-only, never a credential).

import type { OrderRow, ProductRow } from "./db.ts";
import type { ShopConfig } from "./config.ts";
import { formatAmount, FULFILLMENT_MODE_LABELS, FULFILLMENT_MODE_LABELS_EN } from "./config.ts";
import { toggleHref, ui, type Lang } from "./i18n.ts";

export type { Lang };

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
  label_en?: string;
  price_delta: number;
}

export interface DisplayOptionGroup {
  id: string;
  name: string;
  name_en?: string;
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
  ".lang-toggle{position:fixed;top:10px;right:12px;z-index:50;background:#fff;border:1px solid #ddd;border-radius:16px;padding:5px 12px;font-size:13px;text-decoration:none;color:#8a5a2b;box-shadow:0 1px 4px rgba(0,0,0,.08)}",
  ".intro p{font-size:15px;line-height:1.7;color:#444;margin:8px 0}",
  ".intro .meta{font-size:13px;color:#777}",
  ".team ul{list-style:none;padding:0;margin:4px 0}",
  ".team li{padding:7px 0;border-bottom:1px dashed #eee;font-size:15px}",
  ".team li:last-child{border-bottom:0}",
  ".team .role{color:#888;font-size:14px}",
].join("\n");

export function pageShell(config: ShopConfig, title: string, body: string, extraHead = "", extraBody = "", lang: Lang = "zh"): string {
  return (
    "<!DOCTYPE html>\n" +
    `<html lang="${lang === "en" ? "en" : "zh-CN"}">\n<head>\n<meta charset="utf-8">\n` +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
    `<meta name="referrer" content="no-referrer">\n<title>${esc(title)} - ${esc(lang === "en" && config.brandNameEn ? config.brandNameEn : config.brandName)}</title>\n` +
    `<style>${CSS}</style>\n${extraHead}</head>\n<body>\n${body}\n${extraBody}</body>\n</html>`
  );
}

function heroHtml(config: ShopConfig, lang: Lang): string {
  const t = ui(lang);
  const name = lang === "en" && config.brandNameEn ? config.brandNameEn : config.brandName;
  const slogan = lang === "en" && config.sloganEn ? config.sloganEn : config.slogan;
  const tagline = lang === "en" && config.taglineEn ? config.taglineEn : config.tagline;
  const story = lang === "en" && config.storyEn ? config.storyEn : config.story;
  const pickupNote = lang === "en" && config.pickupNoteEn ? config.pickupNoteEn : config.pickupNote;
  const parts = [`<header class="hero"><h1>${esc(name)}</h1>`];
  if (slogan) parts.push(`<p class="slogan">${esc(slogan)}</p>`);
  if (tagline) parts.push(`<p class="meta">${esc(tagline)}</p>`);
  if (story) parts.push(`<p class="story">${esc(story)}</p>`);
  const meta: string[] = [];
  if (config.address) meta.push(esc(config.address));
  if (config.openingHours) meta.push(`${esc(t.openingHoursLabel)}${lang === "en" ? ": " : "："}${esc(config.openingHours)}`);
  if (pickupNote) meta.push(esc(pickupNote));
  if (meta.length > 0) parts.push(`<p class="meta">${meta.join(" · ")}</p>`);
  parts.push("</header>");
  return parts.join("\n");
}

/** Café-intro section (M2.2, full page only): brand story + address/hours/contact. */
function introHtml(config: ShopConfig, lang: Lang): string {
  const t = ui(lang);
  const intro = lang === "en" && config.introEn ? config.introEn : config.intro;
  const contact = lang === "en" && config.contactEn ? config.contactEn : config.contact;
  const paras = intro
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((p) => `<p>${esc(p)}</p>`)
    .join("");
  const meta: string[] = [];
  if (config.address) meta.push(esc(config.address));
  if (config.openingHours) meta.push(`${esc(t.openingHoursLabel)}${lang === "en" ? ": " : "："}${esc(config.openingHours)}`);
  if (contact) meta.push(esc(contact));
  return (
    `<section class="card intro"><h2>${esc(t.introHeading)}</h2>${paras}` +
    (meta.length > 0 ? `<p class="meta">${meta.join(" · ")}</p>` : "") +
    `</section>`
  );
}

/** Team section (M2.2, full page only): names as given, roles translated. */
function teamHtml(config: ShopConfig, lang: Lang): string {
  const t = ui(lang);
  const items = config.team
    .map((m) => {
      const name = m.note ? `${m.name}（${m.note}）` : m.name;
      const role = lang === "en" ? m.roleEn : m.role;
      return `<li><strong>${esc(name)}</strong> <span class="role">— ${esc(role)}</span></li>`;
    })
    .join("");
  return `<section class="card team"><h2>${esc(t.teamHeading)}</h2><ul>${items}</ul></section>`;
}

function productCardHtml(config: ShopConfig, p: DisplayProduct, lang: Lang): string {
  const t = ui(lang);
  const soldOut = p.available === 0;
  const displayName = lang === "en" && p.name_en ? p.name_en : p.name;
  const secondaryName = lang === "en" && p.name_en ? p.name : p.name_en;
  const groups = p.option_groups
    .map((g) => {
      const groupName = lang === "en" && g.name_en ? g.name_en : g.name;
      const opts = g.options
        .map(
          (o) =>
            `<label><input type="radio" name="opt-${esc(p.product_id)}-${esc(g.id)}" value="${esc(o.id)}"${o.id === g.default_option_id ? " checked" : ""}><span>${esc(lang === "en" && o.label_en ? o.label_en : o.label)}</span></label>`,
        )
        .join("");
      return `<div class="opt-group" data-group="${esc(g.id)}"><div class="label">${esc(groupName)}</div>${opts}</div>`;
    })
    .join("");
  return (
    `<article class="card${soldOut ? " soldout" : ""}" data-product-id="${esc(p.product_id)}" data-price="${p.price_amount}">` +
    (p.image_key
      ? `<img class="product-img" src="/assets/${esc(p.image_key)}" alt="${esc(displayName)}" loading="lazy">`
      : "") +
    `<h3>${esc(displayName)}${p.badge ? `<span class="badge">${esc(p.badge)}</span>` : ""}</h3>` +
    (secondaryName ? `<div class="tags">${esc(secondaryName)}</div>` : "") +
    (p.tags.length > 0 ? `<div class="tags">${p.tags.map(esc).join(" · ")}</div>` : "") +
    (p.description ? `<div class="tags">${esc(p.description)}</div>` : "") +
    `<div><span class="price">${esc(formatAmount(p.price_amount, config.currencyUnit, config.minorUnit))}</span>` +
    (soldOut ? `<span class="soldout-tag">${esc(t.soldOutTag)}</span>` : "") +
    `</div>${groups}` +
    `<div class="qty-row"><span>${esc(t.quantity)}</span><button type="button" data-qty="-1" aria-label="${esc(t.decreaseAria)}">−</button><span class="qty" data-qty-value>1</span><button type="button" data-qty="+1" aria-label="${esc(t.increaseAria)}">＋</button><span class="muted">${esc(t.maxPerDrink)}</span></div>` +
    `<input class="note-input" type="text" placeholder="${esc(t.lineNotePlaceholder)}" maxlength="200" data-line-note>` +
    `<button type="button" class="add-btn" data-add${soldOut ? " disabled" : ""}>${soldOut ? esc(t.soldOut) : esc(t.addToOrder)}</button>` +
    `</article>`
  );
}

/** Inline cart + checkout script (no framework, no external files).
 *  All user-visible strings come from the i18n table (JSON-encoded so
 *  quotes can never break out of the script); the cart shows the
 *  English product name on the ?lang=en page. */
function orderScriptHtml(lang: Lang): string {
  const t = ui(lang);
  const jsStr = (s: string): string => JSON.stringify(s);
  const js = [
    "(function(){",
    `var LANG=${jsStr(lang)};`,
    "var menuEl=document.getElementById('menu-data');",
    "var MENU=JSON.parse(menuEl.textContent);",
    "var cart=[];",
    "var cartEl=document.getElementById('cart-lines');",
    "var totalEl=document.getElementById('cart-total');",
    "var checkoutBtn=document.getElementById('checkout-btn');",
    "var errorEl=document.getElementById('order-error');",
    "function money(fen){return '¥'+(fen/100).toFixed(2);}",
    "function displayName(p){return (LANG==='en'&&p.name_en)?p.name_en:p.name;}",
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
    `  if(cart.length===0){cartEl.innerHTML='<div class="muted">'+${jsStr(t.cartEmpty)}+'</div>';totalEl.textContent='';checkoutBtn.disabled=true;return;}`,
    "  var total=0;var html='';",
    "  cart.forEach(function(line,idx){",
    "    var p=MENU[line.product_id];",
    "    var lineTotal=p.price_amount*line.qty;total+=lineTotal;",
    `    html+='<div class="line">'+displayName(p)+' × '+line.qty+' · '+money(lineTotal)+' <button type="button" data-remove="'+idx+'">'+${jsStr(t.remove)}+'</button></div>';`,
    "  });",
    `  cartEl.innerHTML=html;totalEl.textContent=${jsStr(t.total)}+' '+money(total);checkoutBtn.disabled=false;`,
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
    `  if(cart.length===0){errorEl.textContent=${jsStr(t.cartEmptyShort)};return;}`,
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
    `  if(!name||!contact||!reqText){errorEl.textContent=${jsStr(t.fillRequired)};return;}`,
    "  body.customer_name=name;",
    "  body.contact=contact;",
    "  body.requested_text=reqText;",
    "  if(note){body.note=note;}",
    `  checkoutBtn.disabled=true;checkoutBtn.textContent=${jsStr(t.submitting)};`,
    "  fetch('/api/orders',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})",
    "    .then(function(res){return res.json().then(function(data){return {status:res.status,data:data};});})",
    "    .then(function(out){",
    "      if(out.status===201||out.status===200){window.location.href=out.data.lookup_url;return;}",
    `      if(out.status===429){errorEl.textContent=${jsStr(t.busy)};}`,
    `      else{errorEl.textContent=(out.data&&out.data.message)||${jsStr(t.orderFailed)};}`,
    `      checkoutBtn.disabled=false;checkoutBtn.textContent=${jsStr(t.submitOrder)};`,
    "    })",
    `    .catch(function(){errorEl.textContent=${jsStr(t.networkError)};checkoutBtn.disabled=false;checkoutBtn.textContent=${jsStr(t.submitOrder)};});`,
    "});",
    "renderCart();",
    "})();",
  ].join("\n");
  return `<script>${js}</script>`;
}

/** Storefront (`/`) or compact order page (`/order`): menu + cart + checkout.
 *  `lang` selects the rendered language (M2.2, ?lang=en). The full page
 *  (`/`, hero) adds the café-intro and team sections above the menu;
 *  the compact page (`/order`) is menu + checkout only. */
export function renderOrderPage(
  config: ShopConfig,
  products: readonly DisplayProduct[],
  opts: { hero: boolean; lang?: Lang },
): string {
  const lang: Lang = opts.lang ?? "zh";
  const t = ui(lang);
  const path = opts.hero ? "/" : "/order";
  const groups = groupBySeries(products);
  const menuJson = JSON.stringify(
    Object.fromEntries(
      products.map((p) => [p.product_id, { name: p.name, name_en: p.name_en, price_amount: p.price_amount }]),
    ),
  ).replace(/</g, "\\u003c");
  const modeLabel = (mode: string): string =>
    lang === "en"
      ? (FULFILLMENT_MODE_LABELS_EN[mode] ?? FULFILLMENT_MODE_LABELS[mode] ?? mode)
      : (FULFILLMENT_MODE_LABELS[mode] ?? mode);
  const modeRadios = config.fulfillmentModes
    .map(
      (mode, i) =>
        `<label><input type="radio" name="fulfillment_mode" value="${esc(mode)}"${i === 0 ? " checked" : ""}> ${esc(modeLabel(mode))}</label>`,
    )
    .join("");
  const sections = groups
    .map((g) => {
      const first = g.products[0];
      const seriesName =
        lang === "en" && first && config.seriesNamesEn[first.category ?? ""]
          ? (config.seriesNamesEn[first.category ?? ""] as string)
          : g.series || t.menuFallback;
      return (
        `<h2 class="series">${esc(seriesName)}</h2>` +
        g.products.map((p) => productCardHtml(config, p, lang)).join("")
      );
    })
    .join("");
  const brandName = lang === "en" && config.brandNameEn ? config.brandNameEn : config.brandName;
  const body =
    `<a class="lang-toggle" href="${esc(toggleHref(path, lang))}">${esc(t.toggleLabel)}</a>` +
    (opts.hero
      ? heroHtml(config, lang)
      : `<header class="hero"><h1>${esc(brandName)}</h1></header>`) +
    "<main>" +
    (opts.hero ? introHtml(config, lang) + (config.team.length > 0 ? teamHtml(config, lang) : "") : "") +
    (products.length === 0
      ? `<p class="center muted">${esc(t.menuPreparing)}</p>`
      : sections) +
    `<section class="card"><h3>${esc(t.checkoutTitle)}</h3><form class="checkout" id="checkout-form">` +
    `<div class="radio-row">${modeRadios}</div>` +
    `<div id="desk-field" style="display:none"><label for="desk_no">${esc(t.deskLabel)}</label><input type="text" id="desk_no" maxlength="100" placeholder="${esc(t.deskPlaceholder)}"></div>` +
    `<label for="customer_name">${esc(t.nameLabel)} <span class="req">*</span></label><input type="text" id="customer_name" maxlength="50" placeholder="${esc(t.namePlaceholder)}" required>` +
    `<label for="contact">${esc(t.contactLabel)} <span class="req">*</span></label><input type="tel" id="contact" maxlength="100" placeholder="${esc(t.contactPlaceholder)}" required>` +
    `<label for="requested_text">${esc(t.timeLabel)} <span class="req">*</span></label><input type="text" id="requested_text" maxlength="100" placeholder="${esc(t.timePlaceholder)}" required>` +
    `<label for="note">${esc(t.orderNoteLabel)}</label><textarea id="note" maxlength="500"></textarea>` +
    `<div id="order-error" role="alert"></div>` +
    `</form></section></main>` +
    `<div id="cart"><div id="cart-lines"></div><div class="total" id="cart-total"></div>` +
    `<button type="submit" form="checkout-form" class="checkout-btn" id="checkout-btn" disabled>${esc(t.submitOrder)}</button></div>` +
    `<script type="application/json" id="menu-data">${menuJson}</script>` +
    orderScriptHtml(lang);
  const title = opts.hero ? brandName : t.orderTitle;
  return pageShell(config, title, body, "", "", lang);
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
    heroHtml(config, "zh") +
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
