// 手机聊天里的「外卖」气泡（帮对方点外卖）：结构和转账（phone-transfer.js）同款——没有真的订单、没有余额，只是个样式 + 一个「确认收到」状态（纯函数，Node 里可单测）。
//
// 表示方式：消息内容里【单独一行】的 [外卖:物品及数量|金额|多久送达（分钟）|备注]，例如 [外卖:奶茶x2、炸鸡x1|46.50|30|趁热吃]。
//   - 竖线半角全角都认，括号半角 / 全角 / 【】都认，冒号半角全角都认；
//   - 物品及数量是【一个字符串】（不一定是吃的，可以好几样），最多 40 字（多出来的截掉）；
//   - 金额同转账的规则（>0、≤ 9999999、最多两位小数，可带 ¥ / ￥ / 元）；【可省】（2026-12-05）：那一段留空 = 没有金额，如 [外卖:奶茶x2||8|趁热吃]；写了不合法 = 整行不认；
//   - 分钟可省（省掉 = 30；写成空的也算省）；写了就必须是 1–600 的整数（可带「分钟」两个字），否则整行不认、当普通文字；
//   - 备注可无，最多 30 字（后面还有竖线的并起来）；
//   - 【到付】（货到付款，由收的人付钱）：最后一段恰好是「到付」= 标志，解析结果多一个 cod: true（没写就【没有这个键】，旧消息的解析结果完全不变）。
//     写法 [外卖:奶茶x2|46.50|30|趁热吃|到付]、空备注 [外卖:奶茶x2|46.50|30||到付]、[外卖:奶茶x2|46.50|30|到付]、省分钟 [外卖:奶茶x2|46.50|到付] 都认。
// 不新增存储字段：气泡的 content 就是这行原文；认不出就当普通文字。确认收到的状态复用转账的 received（毫秒时间，phone-data.js 规范化认转账或外卖）。
// 送达时刻 = 这条气泡的 at + 分钟数，【现算不存】；「配送中 / 已送达」这种随时间变的状态只在界面上现算，不进发给模型的历史（会破提示缓存）。

import { cleanReceived } from './phone-transfer.js';

export const TAKEOUT_MAX = 9999999;
export const TAKEOUT_ITEMS_MAX = 40;
export const TAKEOUT_NOTE_MAX = 30;
export const TAKEOUT_DEFAULT_MINUTES = 30;
export const TAKEOUT_MINUTES_MAX = 600;

const clipChars = (s, n) => Array.from(String(s ?? '')).slice(0, n).join('');

// 整行恰好是一个外卖标记；里面是不含括号 / 换行的一串，按竖线切
const LINE = /^\s*[[［【]\s*外卖\s*[:：]([^\]］】\n]*)[\]］】]\s*$/;
const BAR = /[|｜]/;

/** 金额文字（可带 ¥ / ￥ / 元）→ 数字；不合法 = null */
function amountOf(v) {
    const m = /^[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*元?$/.exec(String(v ?? '').trim());
    if (!m) return null;
    const n = Number(m[1]);
    return n > 0 && n <= TAKEOUT_MAX ? n : null;
}
/** 分钟文字 → 整数；空 = 默认 30；写了但不合法 = null */
function minutesOf(v) {
    const s = String(v ?? '').trim();
    if (!s) return TAKEOUT_DEFAULT_MINUTES;
    const m = /^(\d{1,4})\s*(?:分钟|分|min)?$/i.exec(s);
    if (!m) return null;
    const n = Number(m[1]);
    return n >= 1 && n <= TAKEOUT_MINUTES_MAX ? n : null;
}

/**
 * 物品字符串里第一样东西的名字（去掉数量），拿去搜图用：「奶茶x2、炸鸡x1」→「奶茶」；「3杯美式咖啡」→「美式咖啡」；「麻辣烫（微辣）」→「麻辣烫」。
 * 取不出来 = 整个字符串的前 20 字。
 */
export function firstItemName(items) {
    const whole = String(items ?? '').trim();
    let s = whole.split(/[、,，;；\/\n+＋]|\s+和\s+|\s{2,}/)[0].trim();
    s = s.replace(/[（(][^）)]*[）)]/g, '')                                // 括号里的口味 / 说明
        .replace(/\s*[xX×*＊]\s*\d+\s*(?:份|杯|个|碗|盒|只|瓶|袋|串|块|片|条|张|双|件|罐|桶|根|套|包|斤|两)?\s*$/, '')   // 结尾的 x2
        .replace(/^\d+\s*(?:份|杯|个|碗|盒|只|瓶|袋|串|块|片|条|张|双|件|罐|桶|根|套|包|斤|两)\s*/, '')   // 开头的 3 杯
        .replace(/\s*\d+\s*(?:份|杯|个|碗|盒|只|瓶|袋|串|块|片|条|张|双|件|罐|桶|根|套|包|斤|两)\s*$/, '')   // 结尾的 3 杯
        .trim();
    return s || clipChars(whole, 20);
}

/** 外卖卡片配图最多试几样东西（一张卡片最多发这么多次搜图；同一个关键词页面这次打开期间只搜一次，见 chat-room.js takeoutPic） */
export const TAKEOUT_PIC_TRIES = 4;
// 一样东西的名字里要去掉的：数量（x2、×3、*1、3杯、两份）、单价 / 金额（¥12、12元、12.5）、@ 后面的价格、括号里的口味说明
const UNIT = '(?:份|杯|个|碗|盒|只|瓶|袋|串|块|片|条|张|双|件|罐|桶|根|套|包|斤|两|支|听|颗|粒|束|枝)';
/** 一样东西 → 干净的名字（搜图用）；洗完什么都不剩 = '' */
function cleanItemName(raw) {
    let s = String(raw ?? '').trim();
    s = s.replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ' ')                                   // 括号里的口味 / 说明
        .replace(/[@＠]\s*[¥￥]?\s*\d+(?:\.\d+)?\s*元?/g, ' ')                          // 「奶茶@12」这种写法里的单价
        .replace(/[¥￥]\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*元/g, ' ')                       // ¥12 / 12元
        .replace(new RegExp(`\\s*[xX×*＊]\\s*\\d+\\s*${UNIT}?`, 'g'), ' ')              // x2 / ×3（在哪都去掉：表单拼出来的是「名字x个数」）
        .replace(new RegExp(`(?:^|\\s)\\d+\\s*${UNIT}`, 'g'), ' ')                       // 开头 / 空格后的「3杯」
        .replace(new RegExp(`\\d+\\s*${UNIT}\\s*$`), ' ')                               // 结尾的「3杯」
        .replace(new RegExp(`^[一二两三四五六七八九十]+\\s*${UNIT}`), ' ')                // 「两杯奶茶」
        .replace(/^\d+(?:\.\d+)?\s+|\s+\d+(?:\.\d+)?$/g, ' ')                            // 孤零零的数字（「奶茶 12」）
        .replace(/[|｜:：,，、;；/\\]+/g, ' ')
        .replace(/\s+/g, ' ').trim();
    return /[\p{L}]/u.test(s) ? s : '';   // 只剩数字 / 符号 = 不是名字
}
/**
 * 外卖卡片配图要按顺序试的关键词（2026-12-09）：物品字符串里每一样东西洗干净的名字，去重，最多 max 个。
 * 「奶茶x2、炸鸡x1」→ [奶茶, 炸鸡]；「¥12 美式咖啡 ×2 / 蛋挞（葡式）3个」→ [美式咖啡, 蛋挞]。一个都洗不出来 = [firstItemName 的结果]（老规矩兜底）。
 * 为什么不只搜第一样：用户反馈「自己下的单没有图」——用户的单常是好几样、第一样又常是搜不到的东西（必应只认英文，中文词多半靠维基），
 * 只试第一样就整张卡片没图；挨个试、搜到就停，后面的东西还有机会。
 */
export function takeoutSearchNames(items, max = TAKEOUT_PIC_TRIES) {
    const parts = String(items ?? '').split(/[、,，;；\/\n+＋]|\s+和\s+|\s{2,}/);
    const out = [];
    for (const p of parts) {
        const n = clipChars(cleanItemName(p), 20).trim();
        if (n && !out.includes(n)) out.push(n);
        if (out.length >= max) break;
    }
    if (!out.length) { const f = firstItemName(items); if (f) out.push(f); }
    return out;
}

/**
 * 认一行文字是不是外卖标记。
 * @param {string} line
 * @returns {{items: string, first: string, amount?: number, text?: string, minutes: number, note: string, cod?: true} | null}
 *   text = 固定两位小数的金额文字；first = 第一样东西的名字（搜图用）；note 已截到 30 字
 *   金额可省（2026-12-05：用户发的外卖不带金额）：金额那一段是空的 = 解析结果【没有】amount / text 这两个键；写了但不合法仍然整行不认
 */
export function parseTakeout(line) {
    const m = LINE.exec(String(line ?? ''));
    if (!m) return null;
    const parts = m[1].split(BAR);
    if (parts.length < 2) return null;
    const items = clipChars(parts[0].trim(), TAKEOUT_ITEMS_MAX).trim();
    if (!items) return null;
    const hasAmount = parts[1].trim() !== '';
    const amount = hasAmount ? amountOf(parts[1]) : null;
    if (hasAmount && amount == null) return null;
    // 到付：最后一段（第三段起）恰好是「到付」；先摘掉，再按原规则认分钟 / 备注
    let cod = false;
    if (parts.length >= 3 && parts[parts.length - 1].trim() === '到付') { cod = true; parts.pop(); }
    const minutes = minutesOf(parts[2]);
    if (minutes == null) return null;
    const note = clipChars(parts.slice(3).join(' ').trim(), TAKEOUT_NOTE_MAX);
    return { items, first: firstItemName(items), ...(amount != null ? { amount, text: amount.toFixed(2) } : {}), minutes, note, ...(cod ? { cod: true } : {}) };
}

/** 用户表单确认后拼标记行：[外卖:奶茶x2||8|趁热吃]（金额 null / 空 = 不写那一段；物品 / 备注里的竖线、括号、换行压成空格；备注空就不写那一段） */
export function takeoutToken(items, amount, minutes = TAKEOUT_DEFAULT_MINUTES, note = '', cod = false) {
    const clean = (s, n) => clipChars(String(s ?? '').replace(/[|｜\[\]［］【】\s]+/g, ' ').trim(), n);
    const min = Math.min(TAKEOUT_MINUTES_MAX, Math.max(1, Math.round(Number(minutes)) || TAKEOUT_DEFAULT_MINUTES));
    const n = clean(note, TAKEOUT_NOTE_MAX);
    const amt = amount == null || amount === '' || !Number.isFinite(Number(amount)) ? '' : Number(amount).toFixed(2);
    return `[外卖:${clean(items, TAKEOUT_ITEMS_MAX)}|${amt}|${min}${n || cod ? `|${n}` : ''}${cod ? '|到付' : ''}]`;
}

/** 下单表单的两个送达档（用户定的）：闪送（＜10 分钟）、常规（20–30 分钟）；下单时在范围里随机取一个整数分钟 */
export const TAKEOUT_SPEEDS = Object.freeze({ fast: Object.freeze({ min: 5, max: 9 }), normal: Object.freeze({ min: 20, max: 30 }) });
/** 按档位随机一个整数分钟（rand 可换，测试用）；认不出的档位当「常规」 */
export function pickTakeoutMinutes(speed, rand = Math.random) {
    const r = TAKEOUT_SPEEDS[speed] ?? TAKEOUT_SPEEDS.normal;
    return r.min + Math.min(r.max - r.min, Math.floor(rand() * (r.max - r.min + 1)));
}

export const TAKEOUT_ROWS_MAX = 8;
export const TAKEOUT_QTY_MAX = 99;
/** 个数文字 → 正整数（空 = 1；不合法 = null；最多 99） */
export function parseTakeoutQtyInput(v) {
    const s = String(v ?? '').trim();
    if (!s) return 1;
    if (!/^\d{1,3}$/.test(s)) return null;
    const n = Number(s);
    return n >= 1 && n <= TAKEOUT_QTY_MAX ? n : null;
}
/**
 * 下单表单的物品行 → 物品字符串和合计（纯函数，表单实时算合计也用它；2026-12-05 一度去掉单价、当天又恢复）。
 * rows: [{name, price, qty}]（都是输入框里的文字）；名字和单价都空的行忽略。
 * 返回 {items, total, error}：error 非空 = 不能下单（文字给用户看）；total 是已填好的行的合计（按分算，两位小数的数字），error 时也尽量给。
 * 物品串 = 「名字x个数、名字x个数」（名字里的竖线 / 括号 / 换行压成空格，和 takeoutToken 一致）；超过 40 字报错、不截断。
 */
export function buildTakeoutOrder(rows) {
    const clean = s => String(s ?? '').replace(/[|｜\[\]［］【】、\s]+/g, ' ').trim();
    const parts = [];
    let cents = 0;
    let error = '';
    for (const r of rows ?? []) {
        const name = clean(r?.name);
        const priceText = String(r?.price ?? '').trim();
        if (!name && !priceText) continue;
        const price = priceText ? amountOf(priceText) : null;
        const qty = parseTakeoutQtyInput(r?.qty);
        if (price != null && qty != null) cents += Math.round(price * 100) * qty;
        if (error) continue;
        if (!name) error = '有一行没写购买物品';
        else if (price == null) error = `「${name}」的单价要填大于 0 的金额（最多两位小数）`;
        else if (qty == null) error = `「${name}」的个数要填 1–${TAKEOUT_QTY_MAX} 的整数`;
        else parts.push(`${name}x${qty}`);
    }
    const total = cents / 100;
    if (!error && !parts.length) error = '请至少填一样物品';
    const items = parts.join('、');
    if (!error && Array.from(items).length > TAKEOUT_ITEMS_MAX) error = `物品太多了（最多 ${TAKEOUT_ITEMS_MAX} 个字，现在 ${Array.from(items).length} 个），请减少几样或写短点`;
    if (!error && !(total > 0 && total <= TAKEOUT_MAX)) error = total > TAKEOUT_MAX ? `合计超过上限 ¥${TAKEOUT_MAX}` : '合计要大于 0';
    return { items, total, error };
}

/** 表单里金额输入的校验：返回数字，不合法 = null（规则同转账） */
export function parseTakeoutAmountInput(v) { return amountOf(v); }
/** 表单里分钟输入的校验：空 = 默认 30；不合法 = null */
export function parseTakeoutMinutesInput(v) { return minutesOf(v); }

/** 固定规则（第一条 system 里，转账规则后面；平时 / 自动请求都拼，私聊群聊都有；措辞里不要出现「头像」） */
export const TAKEOUT_RULE = '可以帮对方点外卖：单独一行写 [外卖:物品及数量|金额|多久送到（分钟）|备注]，备注可不写，最后还可以加一段「到付」表示货到付款、由收的人付钱，比如 [外卖:奶茶x2、炸鸡x1|46.50|30|趁热吃]、[外卖:奶茶x2|46.50|30||到付]；物品不一定是吃的，可以好几样，金额和送达时间按常识估。对方发来的外卖在聊天记录里也是这样一行（确认收到了的后面会注明「已收到」）。外卖要到送达时间之后才能确认收到：对方给你点的，送到之后你收到了就单独一行写 [收到外卖]，还没送到就不要写。只在聊天里真的要给对方点东西时才用，不要每次都发。';

// ───────────────────────────── 送达时间和确认 ─────────────────────────────

/** 送达时刻（毫秒）= 气泡时间 + 分钟数；content 不是外卖行 = null */
export function takeoutDueAt(content, at) {
    const t = parseTakeout(content);
    return t && typeof at === 'number' && Number.isFinite(at) ? at + t.minutes * 60000 : null;
}
/** 到点了吗（含正好到点） */
export function takeoutDelivered(content, at, now) {
    const d = takeoutDueAt(content, at);
    return d != null && now >= d;
}

/** 发给模型的历史里这条气泡的文字：已确认的外卖在原文后面加「（已收到）」，别的原样（不写配送中 / 已送达这类随时间变的状态） */
export function takeoutHistoryText(content, received) {
    return cleanReceived(received) && parseTakeout(content) ? `${content}（已收到）` : content;
}

// 整行恰好是 [收到外卖]
const RECEIPT = /^\s*[[［【]\s*收到外卖\s*[\]］】]\s*$/;
/** 一行是不是 [收到外卖] 标记：是 → 去掉（line: ''）并记 n: 1 */
export function stripTakeoutReceiptToken(line) {
    const src = String(line ?? '');
    return RECEIPT.test(src) ? { line: '', n: 1 } : { line: src, n: 0 };
}
/** 流式中没写完的那一行像是 [收到外卖] 的开头（「[收到」「[收到外」）：先不当「正在输入」的内容交出去 */
export const isTakeoutReceiptTokenPrefix = pending => /^[[［【]\s*收(?:到(?:外卖?)?)?$/.test(String(pending ?? ''));

/**
 * 「最早的一单：我发的、还没确认的、已到送达时间的」外卖在消息列表里的下标。没有 = null。
 * @param {{role: string, content: string, at?: number, received?: number}[]} messages
 * @param {number} now   现在（毫秒）
 */
export function earliestDueOpenTakeoutIndex(messages, now) {
    for (let i = 0; i < (messages?.length ?? 0); i++) {
        const m = messages[i];
        if (m?.role === 'user' && parseTakeout(m.content) && !cleanReceived(m.received) && takeoutDelivered(m.content, m.at, now)) return i;
    }
    return null;
}
/** 把它标成已确认（received = at）；没有这样的 = null（不用写） */
export function markEarliestTakeoutReceived(messages, now, at) {
    const i = earliestDueOpenTakeoutIndex(messages, now);
    return i == null ? null : messages.map((m, k) => (k === i ? { ...m, received: at } : m));
}
