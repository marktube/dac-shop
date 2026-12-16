// Bilingual storefront strings (M2.2).
// Framework UI copy only — no shop identity lives here (DESIGN.md §2.2:
// shop names, slogans, addresses and team data come from the settings
// table via ShopConfig, never from this module). The storefront language
// is chosen by the ?lang=en query param (default zh), server-rendered,
// so the pages work without JavaScript.

export type Lang = "zh" | "en";

/** Parses the ?lang= query value; anything but "en" is Chinese. */
export function parseLang(raw: string | null | undefined): Lang {
  return raw === "en" ? "en" : "zh";
}

export interface UiStrings {
  /** Page title of the compact order page. */
  orderTitle: string;
  /** Heading for the final section of products that belong to no
   *  product line (shown only when line sections also exist). */
  otherProducts: string;
  quantity: string;
  maxPerDrink: string;
  lineNotePlaceholder: string;
  addToOrder: string;
  soldOut: string;
  /** Short sold-out tag next to the price (zh differs from the button). */
  soldOutTag: string;
  /** WeChat QR block label on the showcase intro (M8). */
  followWechat: string;
  checkoutTitle: string;
  deskLabel: string;
  deskPlaceholder: string;
  nameLabel: string;
  namePlaceholder: string;
  contactLabel: string;
  contactPlaceholder: string;
  timeLabel: string;
  orderNoteLabel: string;
  submitOrder: string;
  submitting: string;
  cartEmpty: string;
  cartEmptyShort: string;
  remove: string;
  total: string;
  fillRequired: string;
  invalidContact: string;
  invalidName: string;
  invalidTime: string;
  /** Turnstile (M2.10): token empty at submit — the widget was not solved yet. */
  turnstileRequired: string;
  /** Turnstile (M2.10): the server rejected the token. */
  turnstileFailed: string;
  /** Turnstile (M2.10): verification service unavailable (fail closed). */
  turnstileUnavailable: string;
  busy: string;
  orderFailed: string;
  networkError: string;
  menuPreparing: string;
  openingHoursLabel: string;
  introHeading: string;
  teamHeading: string;
  /** Showcase nav (M2.3, single-screen /): home / team / menu views. */
  navHome: string;
  navTeam: string;
  navMenu: string;
  /** Showcase nav for the "萃取魔法" view (M2.7), right of 关于我们. */
  navMagic: string;
  /** Showcase nav + heading for the news view (0008), right of 萃取魔法. */
  navNews: string;
  /** Badge on a pinned announcement in the news list (0008). */
  newsPinned: string;
  /** News list empty state (0008). */
  newsEmpty: string;
  /** Back link on a text announcement page (0008). */
  newsBack: string;
  /** CTA to the order page (M2.3, / has no ordering of its own). */
  orderNow: string;
  decreaseAria: string;
  increaseAria: string;
  /** Label shown on the language toggle (names the OTHER language). */
  toggleLabel: string;
  /** Label before a team member's referral code (M2.6). */
  referralCodeLabel: string;
}

export const UI: Readonly<Record<Lang, UiStrings>> = {
  zh: {
    orderTitle: "点单",
    otherProducts: "其他产品",
    quantity: "数量",
    maxPerDrink: "每款最多 4 杯",
    lineNotePlaceholder: "单品备注（可选）",
    addToOrder: "加入点单",
    soldOut: "已售罄",
    soldOutTag: "售罄",
    followWechat: "关注公众号",
    checkoutTitle: "结账信息",
    deskLabel: "工位 / 房间号",
    deskPlaceholder: "送餐到工位时填写",
    nameLabel: "称呼",
    namePlaceholder: "怎么称呼你",
    contactLabel: "联系方式",
    contactPlaceholder: "11 位手机号",
    timeLabel: "取餐 / 送达时间",
    orderNoteLabel: "整单备注（可选）",
    submitOrder: "提交订单",
    submitting: "提交中…",
    cartEmpty: "购物车还是空的，先加入一杯吧。",
    cartEmptyShort: "购物车还是空的。",
    remove: "移除",
    total: "合计",
    fillRequired: "请填写称呼、联系方式和取餐 / 送达时间。",
    invalidContact: "联系方式必须是 11 位大陆手机号。",
    invalidName: "称呼最多 20 个字符，且不能包含不可打印字符。",
    invalidTime: "请选择取餐 / 送达时间（精确到分钟）。",
    turnstileRequired: "请完成人机验证。",
    turnstileFailed: "人机验证未通过，请重试。",
    turnstileUnavailable: "人机验证服务暂时不可用，请稍后再试。",
    busy: "现在太忙了，稍后再试。",
    orderFailed: "下单失败，请重试。",
    networkError: "网络异常，请重试。",
    menuPreparing: "菜单正在准备中，稍后再来。",
    openingHoursLabel: "营业时间",
    introHeading: "咖啡厅介绍",
    teamHeading: "团队-家人们",
    navHome: "首页",
    navTeam: "关于我们",
    navMenu: "菜单",
    navMagic: "萃取魔法",
    navNews: "新闻",
    newsPinned: "置顶",
    newsEmpty: "暂无公告。",
    newsBack: "← 回新闻列表",
    orderNow: "去点单",
    decreaseAria: "减一杯",
    increaseAria: "加一杯",
    toggleLabel: "EN",
    referralCodeLabel: "推荐码",
  },
  en: {
    orderTitle: "Order",
    otherProducts: "More",
    quantity: "Quantity",
    maxPerDrink: "Max 4 cups per drink",
    lineNotePlaceholder: "Note for this drink (optional)",
    addToOrder: "Add to order",
    soldOut: "Sold out",
    soldOutTag: "Sold out",
    followWechat: "Follow us on WeChat",
    checkoutTitle: "Checkout",
    deskLabel: "Desk / room number",
    deskPlaceholder: "Fill in when delivering to your desk",
    nameLabel: "Name",
    namePlaceholder: "What should we call you?",
    contactLabel: "Contact",
    contactPlaceholder: "11-digit mobile number",
    timeLabel: "Pickup / delivery time",
    orderNoteLabel: "Order note (optional)",
    submitOrder: "Place order",
    submitting: "Placing order…",
    cartEmpty: "Your cart is empty — add a drink first.",
    cartEmptyShort: "Your cart is empty.",
    remove: "Remove",
    total: "Total",
    fillRequired: "Please fill in your name, contact and pickup / delivery time.",
    invalidContact: "Contact must be an 11-digit mainland mobile number.",
    invalidName: "Name must be at most 20 printable characters.",
    invalidTime: "Select a pickup / delivery time (to the minute).",
    turnstileRequired: "Please complete the human verification.",
    turnstileFailed: "Human verification failed — please try again.",
    turnstileUnavailable: "Human verification is temporarily unavailable — please try again later.",
    busy: "We are busy right now — please try again later.",
    orderFailed: "Order failed — please try again.",
    networkError: "Network error — please try again.",
    menuPreparing: "The menu is being prepared — please come back later.",
    openingHoursLabel: "Opening hours",
    introHeading: "About the Café",
    teamHeading: "Team — Family",
    navHome: "Home",
    navTeam: "About Us",
    navMenu: "Menu",
    navMagic: "Brewing Magic",
    navNews: "News",
    newsPinned: "Pinned",
    newsEmpty: "No announcements yet.",
    newsBack: "← Back to news",
    orderNow: "Order now",
    decreaseAria: "One fewer cup",
    increaseAria: "One more cup",
    toggleLabel: "中文",
    referralCodeLabel: "Referral code",
  },
};

/** UI strings for a language. */
export function ui(lang: Lang): UiStrings {
  return UI[lang];
}

/** Href of the language toggle: same path, the other language. */
export function toggleHref(path: string, lang: Lang): string {
  return `${path}?lang=${lang === "zh" ? "en" : "zh"}`;
}
