// 手机聊天里的「查书」（2026-12-20，types.js 末尾「补记：查书」）：纯逻辑——教模型的规则、回复里 [查书:书名｜关键词] 的解析、
// 按书名在书架上认书、在全文里搜关键词取段落、给模型的那几句说明。不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-booklook.test.mjs）。
// 读书架、取全文、发第二次请求是 ui/phone/phone-gen.js 的事（lookUpBook、phoneReply 里「查书：再问一次」那段）。
//
// 用户定的做法：模型想知道某本书里的具体内容时，单独写一行 [查书:书名｜关键词]；程序在用户本机的 Reading 书架上按书名粗暴地字符串匹配找书、
//   在全文里搜关键词，把命中的段落放进请求最末尾的说明里【再问模型一次】（同一个会话、同一套提示）。三种结果（找到 / 书里没有这些词 / 书架上没这本）
//   都如实告诉模型——对不上不许静默，让模型去问用户。查到的段落不存（消息上不加字段），之后要再看就再查。
//
// 为什么搜索不用正则：关键词是模型写的，拼进正则既要转义又可能写出回溯灾难；indexOf 循环天然线性，再给命中次数和耗时设上限，几 MB 的书也稳。

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clip = (s, n) => Array.from(String(s ?? '')).slice(0, n).join('');

/** 规则开关的 id（PhoneRecord.rules.book，phone-data.js RULE_IDS），界面上叫「查书」 */
export const BOOK_RULE_ID = 'book';

/**
 * 固定规则（第一条 system，phone-prompt.js fixedRules 的 bookRule）：只在【书架上至少有一本书】时拼（书架空的人请求逐字节不变）；
 * 私聊群聊同一版，平时 / 自动请求一致（前缀照旧相同）。跟 PhoneRecord.rules.book 走，默认开；开关只管教不教——关着时回复里的标记照常解析、照常查。
 */
export const BOOK_RULE = '对方聊到某本书、而你需要知道书里的具体内容时，可以单独一行写 [查书:书名｜关键词]（关键词可以写几个，用空格隔开；对方看不到这一行），'
    + '程序会把书里相关的段落找给你，你再接着回答；一次只查一本。';

// ═══════════════════════════ 回复里的标记 ═══════════════════════════

// 行里任何位置的 [查书:…]（半角 / 全角方括号、【】、中英文冒号都认）。[^\]］】\n]* 不跨行、遇到右括号就停，没有能互相让字的两段量词，不回溯成灾（照 phone-guess.js 的 MARK）
const MARK = /[[［【]\s*查书\s*[:：]([^\]］】\n]*)[\]］】]/g;
/** 书名 / 关键词之间的分隔：半角 | 或全角 ｜（只认第一个；后面再有就当关键词里的分隔） */
const SEP = /[|｜]/;
/** 关键词之间：空白、顿号、中英文逗号 */
const KEY_SEP = /[\s、，,]+/;
/** 关键词最多几个、每个最多几个字（按码点；模型写长了就截） */
export const BOOK_KEYS_MAX = 8;
export const BOOK_KEY_LEN_MAX = 30;
/** 标记里的书名最多几个字 */
export const BOOK_TITLE_MAX = 100;

/**
 * 标记里冒号后面那段原文 → {title, keys}：书名两边的《》去掉、压空白；关键词按空格 / 顿号 / 逗号拆，去重，最多 BOOK_KEYS_MAX 个。
 * 没有分隔符 = 只有书名、关键词为空（也认）。
 */
export function parseBookQuery(raw) {
    const s = String(raw ?? '');
    const at = s.search(SEP);
    const t0 = at < 0 ? s : s.slice(0, at);
    const k0 = at < 0 ? '' : s.slice(at + 1);
    const title = clip(t0.replace(/[《》〈〉]/g, '').replace(/\s+/g, ' ').trim(), BOOK_TITLE_MAX).trim();
    const keys = [];
    for (const k of k0.split(/[|｜]/).join(' ').split(KEY_SEP)) {
        const w = clip(k.replace(/^["“”'‘’「」『』]+|["“”'‘’「」『』]+$/g, ''), BOOK_KEY_LEN_MAX).trim();
        if (w && !keys.includes(w)) keys.push(w);
        if (keys.length >= BOOK_KEYS_MAX) break;
    }
    return { title, keys };
}

/**
 * splitReply 用：一行（还没 cleanLine）里的 [查书:…] 一律去掉（永远不显示），认出来的按顺序放进 marks。
 * 执不执行、认哪一个（一批只认第一个）由 phone-gen.js 定。没有标记 = 原行原样。
 * @returns {{line: string, marks: {title: string, keys: string[]}[]}}
 */
export function stripBookTokens(line) {
    const src = String(line ?? '');
    if (!/[[［【]\s*查书/.test(src)) return { line: src, marks: [] };
    const marks = [];
    let out = '', last = 0;
    for (const m of src.matchAll(MARK)) {
        out += src.slice(last, m.index);
        last = m.index + m[0].length;
        marks.push(parseBookQuery(m[1]));
    }
    out += src.slice(last);
    return { line: marks.length ? out.replace(/\s{2,}/g, ' ') : src, marks };
}

/** 流式中没写完的那一行像是标记的开头（「[查」「[查书:三体｜叶」）：先不当「正在输入」的内容交出去 */
export const isBookTokenPrefix = pending => /^[[［【]\s*查(?:书(?:\s*[:：][^\]］】\n]*)?)?$/.test(String(pending ?? ''));

// ═══════════════════════════ 认书 ═══════════════════════════

/** 书名的比较用写法：去掉《》、扩展名、空白、标点 / 符号，转小写。只用于比较，不显示 */
export function bookNameKey(s) {
    return String(s ?? '')
        .replace(/\.(?:txt|text|md|epub|pdf|docx?)\s*$/i, '')
        .replace(/[\s\p{P}\p{S}]/gu, '')
        .toLowerCase();
}

/**
 * 按书名在书架上认书（粗暴的字符串匹配，用户定的）：两边都过 bookNameKey，相等或互相包含就算中；
 * 每本书比它的书名（导入时默认就是文件名去掉扩展名）和作者（有 author 字段才比）。多本都中时取最接近的：
 *   完全相等（3 分）> 互相包含（1 + 短的 / 长的，越接近 1 越像）；同分取书架上靠前的。书名为空 / 一本都没中 = null。
 * @param {string} title   标记里的书名
 * @param {{id: string, title: string, author?: string}[]} books   书架（reading.js BookEntry）
 * @returns {Object|null}  中的那本书架条目
 */
export function matchBook(title, books) {
    const q = bookNameKey(title);
    if (!q || !Array.isArray(books)) return null;
    let best = null, bestScore = 0;
    for (const b of books) {
        if (!isObj(b)) continue;
        let score = 0;
        for (const name of [b.title, b.author]) {
            const n = bookNameKey(name);
            if (!n) continue;
            const s = n === q ? 3 : n.includes(q) ? 1 + q.length / n.length : q.includes(n) ? 1 + n.length / q.length : 0;
            if (s > score) score = s;
        }
        if (score > bestScore) { best = b; bestScore = score; }
    }
    return best;
}

// ═══════════════════════════ 搜 ═══════════════════════════

/** 一次查书最多带回几个字、几段；单个片段命中处前后各带多少字；段落比这个长才截窗口 */
export const BOOK_LOOK_TOTAL = 6000;
export const BOOK_LOOK_SNIPS = 8;
export const BOOK_LOOK_SIDE = 300;
export const BOOK_LOOK_PARA_MAX = BOOK_LOOK_SIDE * 2 + 100;
/** 没给关键词时给书的开头多少字 */
export const BOOK_LOOK_HEAD = 1000;
/** 每个关键词最多记几处命中、整次搜索最多花多少毫秒（到了就用已经找到的） */
export const BOOK_LOOK_HITS_PER_KEY = 500;
export const BOOK_LOOK_MS = 400;

/** 句子边界（片段从这些后面开始、到这些为止，免得半句话） */
const isSentEnd = c => '。！？!?…；;」』”\n'.includes(c);

/** 在 [lo, hi) 里把一个片段的起点往后挪到句子边界后面、终点往前挪到句子边界（都只在窗口的前 / 后三分之一里找，找不到就原样） */
function snapWindow(text, lo, hi, paraLo, paraHi) {
    let a = lo, b = hi;
    if (a > paraLo) {
        const lim = Math.min(hi, a + Math.floor((hi - lo) / 3));
        for (let i = a; i < lim; i++) if (isSentEnd(text[i])) { a = i + 1; break; }
    }
    if (b < paraHi) {
        const lim = Math.max(a, b - Math.floor((hi - lo) / 3));
        for (let i = b - 1; i >= lim; i--) if (isSentEnd(text[i])) { b = i + 1; break; }
    }
    return [a, b];
}

/**
 * 在全文里搜关键词，取命中的段落（纯函数；线性：每个关键词一个 indexOf 循环）。
 *   段落 = 两个换行之间的一行（Reading 的正文按行存）；段落不长于 BOOK_LOOK_PARA_MAX 整段取，过长就取第一处命中前后各约 BOOK_LOOK_SIDE 字、在句子边界截。
 *   排序：同一段里命中的关键词越多越靠前，其余按在书里的先后；挑到 BOOK_LOOK_SNIPS 段或总字数到 BOOK_LOOK_TOTAL 为止。
 *   挑好的按在书里的先后排，重叠的、紧挨着的（中间只隔一个换行）合成一段；每段标上大致位置 pct（0–100）。
 *   英文字母的关键词不分大小写（在小写的全文副本里搜，只在有这种关键词时才做副本）。
 * @param {string} text   全文
 * @param {string[]} keys
 * @param {{now?: () => number}} [o]   now：测试注入的钟（耗时上限）
 * @returns {{snips: {text: string, pct: number, start: number}[], hits: number, truncated: boolean}}
 *   hits = 命中了几个不同的段落；truncated = 碰到了命中次数 / 耗时上限
 */
export function searchBook(text, keys, { now = Date.now } = {}) {
    const src = typeof text === 'string' ? text : '';
    const words = (Array.isArray(keys) ? keys : []).filter(k => typeof k === 'string' && k).slice(0, BOOK_KEYS_MAX);
    if (!src || !words.length) return { snips: [], hits: 0, truncated: false };
    const t0 = now();
    let lower = null;
    let truncated = false;
    // 段落起点 → {lo, hi, keys: Set, at: 第一处命中}
    const paras = new Map();
    for (const w0 of words) {
        const ascii = /[A-Za-z]/.test(w0);
        // 只把 A–Z 换成小写（长度不变，下标和原文一一对应；toLowerCase 对个别字符会变长）
        const hay = ascii ? (lower ??= src.replace(/[A-Z]+/g, c => c.toLowerCase())) : src;
        const w = ascii ? w0.toLowerCase() : w0;
        let from = 0, n = 0;
        for (;;) {
            const at = hay.indexOf(w, from);
            if (at < 0) break;
            const lo = src.lastIndexOf('\n', at - 1) + 1;
            let hi = src.indexOf('\n', at);
            if (hi < 0) hi = src.length;
            const p = paras.get(lo);
            if (p) p.keys.add(w0);
            else paras.set(lo, { lo, hi, keys: new Set([w0]), at });
            // 同一段里后面的命中不再一处处数：直接跳到段尾（长段落里一个词出现上千次也只算一次）
            from = Math.max(at + w.length, hi);
            if (++n >= BOOK_LOOK_HITS_PER_KEY || now() - t0 > BOOK_LOOK_MS) { truncated = true; break; }
        }
        if (now() - t0 > BOOK_LOOK_MS) { truncated = true; break; }
    }
    const ranked = [...paras.values()].sort((x, y) => (y.keys.size - x.keys.size) || (x.lo - y.lo));
    // 挑：每段先算出要取的范围，总字数到上限就停
    const picked = [];
    let total = 0;
    for (const p of ranked) {
        if (picked.length >= BOOK_LOOK_SNIPS) break;
        let a = p.lo, b = p.hi;
        if (b - a > BOOK_LOOK_PARA_MAX) [a, b] = snapWindow(src, Math.max(p.lo, p.at - BOOK_LOOK_SIDE), Math.min(p.hi, p.at + BOOK_LOOK_SIDE), p.lo, p.hi);
        const len = b - a;
        if (total + len > BOOK_LOOK_TOTAL) {
            if (picked.length) break;
            b = a + BOOK_LOOK_TOTAL;   // 第一段就超了：截到上限（极少见，段落窗口本来不到七百字）
        }
        picked.push({ a, b });
        total += b - a;
    }
    // 按在书里的先后排，重叠 / 紧挨着的合并
    picked.sort((x, y) => x.a - y.a);
    const merged = [];
    for (const r of picked) {
        const prev = merged[merged.length - 1];
        if (prev && r.a <= prev.b + 1) prev.b = Math.max(prev.b, r.b);
        else merged.push({ ...r });
    }
    const snips = merged.map(r => ({ text: src.slice(r.a, r.b).trim(), pct: Math.round((r.a / src.length) * 100), start: r.a })).filter(s => s.text);
    return { snips, hits: paras.size, truncated };
}

/** 没给关键词：书的开头约 BOOK_LOOK_HEAD 字（在句子边界截；去掉开头的空行） */
export function bookHead(text, max = BOOK_LOOK_HEAD) {
    const src = typeof text === 'string' ? text.replace(/^\s+/, '') : '';
    if (src.length <= max) return src.trim();
    let b = max;
    for (let i = max - 1; i >= Math.floor(max * 2 / 3); i--) if (isSentEnd(src[i])) { b = i + 1; break; }
    return src.slice(0, b).trim();
}

// ═══════════════════════════ 给模型的说明 ═══════════════════════════

/** 列书架时最多列几本 */
export const BOOK_SHELF_LIST = 10;
const NOT_USER = '（这不是对方发来的消息。）';
const keyText = keys => `“${keys.join('、')}”`;
const bookTitle = t => `《${String(t ?? '').replace(/[《》]/g, '') || '未命名'}》`;

/** 找到书且有命中 */
export function bookFoundNote(title, keys, snips) {
    const body = snips.map(s => `【约 ${s.pct}% 处】\n${s.text}`).join('\n\n');
    return `${NOT_USER}你查了${bookTitle(title)}里的${keyText(keys)}，找到这些段落：\n\n${body}\n\n接着回答对方；这些段落对方看不到，需要的话自己转述或引用。`;
}
/** 找到书但没命中 */
export function bookMissNote(title, keys) {
    return `${NOT_USER}你查了${bookTitle(title)}里的${keyText(keys)}，书里没有找到这些词。可以换个说法再问问对方，或者照实说没查到。`;
}
/** 没给关键词：给开头 */
export function bookHeadNote(title, head) {
    return head
        ? `${NOT_USER}你查了${bookTitle(title)}，没写关键词，这是书的开头：\n\n${head}\n\n接着回答对方；这段对方看不到，需要的话自己转述或引用。想看别处就写关键词再查。`
        : `${NOT_USER}你查了${bookTitle(title)}，没写关键词，这本书的正文是空的。照实告诉对方。`;
}
/**
 * 书架上对不上（含书名为空、书架读不出来）：列出书架上的书（最多 BOOK_SHELF_LIST 本，多了写「等 N 本」），让模型问用户
 * @param {string} title
 * @param {string[]} shelf   书架上的书名
 */
export function bookNoBookNote(title, shelf) {
    const list = (Array.isArray(shelf) ? shelf : []).filter(t => typeof t === 'string' && t);
    const head = title ? `书架上没有找到${bookTitle(title)}。` : '你没写要查哪本书。';
    const has = list.length
        ? `对方的书架上有：${list.slice(0, BOOK_SHELF_LIST).map(bookTitle).join('、')}${list.length > BOOK_SHELF_LIST ? `等 ${list.length} 本` : ''}。问问对方说的是哪一本。`
        : '对方的书架上现在一本书都没有。可以问问对方说的是哪本书，或者照实说没法查。';
    return `${NOT_USER}${head}${has}`;
}

/**
 * 一次查书的说明（phone-gen.js 拿书架和全文调；纯函数）：
 * @param {{title: string, keys: string[]}} query   标记解析的结果
 * @param {{books: Object[]|null, text?: (book) => string|null}} o   books：书架（读不出来 = null）；
 *   text：同步取「中的那本书的全文」（取不到 = null）。调用方（phone-gen.js）先用 matchBook 认好书、await 读好正文，再包成这个函数传进来——这里保持纯函数、可测。
 * @returns {{note: string, kind: 'found'|'miss'|'head'|'nobook', bookId?: string}}
 */
export function bookLookNote(query, { books, text = null }) {
    const title = String(query?.title ?? '');
    const keys = Array.isArray(query?.keys) ? query.keys : [];
    const shelf = Array.isArray(books) ? books : [];
    const hit = matchBook(title, shelf);
    const full = hit && typeof text === 'function' ? text(hit) : null;
    if (!hit || typeof full !== 'string') return { note: bookNoBookNote(title, shelf.map(b => b?.title)), kind: 'nobook' };
    if (!keys.length) return { note: bookHeadNote(hit.title, bookHead(full)), kind: 'head', bookId: hit.id };
    const r = searchBook(full, keys);
    return r.snips.length
        ? { note: bookFoundNote(hit.title, keys, r.snips), kind: 'found', bookId: hit.id }
        : { note: bookMissNote(hit.title, keys), kind: 'miss', bookId: hit.id };
}
