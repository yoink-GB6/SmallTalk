// 手机 Reading（读书）应用的纯逻辑：把 txt 解码、分章 / 分段、划线怎么锚在书里、读到哪换算成百分比、书架条目的读入清洗。
// 不碰 DOM / IndexedDB，Node 里可测（test/reading.test.mjs）。契约见 types.js「读书」一节，界面在 ui/phone/reading/，存取在 ui/phone/reading/reading-store.js。
//
// ─────────────────────────── 一本书长什么样 ───────────────────────────
// 导入时把全文切成一串「段」（segs: string[]）：界面一次只把眼前附近的几段放进 DOM（大书不能整本塞进页面），
// 划线、进度都以「第几段 + 段内第几个字」为坐标。段是导入时一次切好、存下来的，之后不再变，所以这些坐标永远有效。
//   · 认得出章节（「第 X 章 / 回 / 节 / 卷」「Chapter N」「序章 / 楔子 / 尾声」这类单独成行的短标题，至少两处）：一章一段；
//     太长的章（> SEG_MAX 字）再按段落边界切成几段（每段约 SEG_TARGET 字）。目录 toc = 每章第一段的位置。
//   · 认不出：整本按 SEG_TARGET 字一段，目录写「第 N 段」。
// 段里的换行原样保留（界面用 white-space: pre-wrap 画，所以「选区在文字节点里的位置」就等于「段内第几个字」，不用再换算）。
//
// ─────────────────────────── 划线怎么锚（复用聊天划线那套，src/highlight.js） ───────────────────────────
// 聊天划线记的是「第几楼、第几个候选、楼内第几个字」；书里：楼 = 段，候选永远是 0（textsDoc 就是为这种「不分候选的使用者」留的）。
// 所以位置的运算（读入清洗、增删备注、切文字、可见性）全是 highlight.js 的函数，这里只补两样：
//   1. 划线上多记一个 q = 划的那段原文（聊天划线不存文字是因为原文会被编辑；书不会被编辑，存下来有两个好处：
//      摘抄页不用读几 MB 的书正文就能显示；打开书时拿 q 和按位置切出来的文字比对，对不上就不画——坐标万一和文字脱节也不会划到别的字上）。
//      对不上的划线不显示，但【不删】（任务规定）：它还在 bookmeta 里，摘抄页照样列出来。
//   2. 一条划线最多 MAX_QUOTE 字（防一次把整章划进去、q 把小记录撑大）。

import { pad2 } from './util-small.js';
import { textsDoc, normalizeHighlights, newHighlight, sliceHighlight, visibleHighlights } from './highlight.js';

/** 单本书的文件大小上限（字节） */
export const MAX_BOOK_BYTES = 20 * 1024 * 1024;
/** 切段：一段大约多少字 / 一章超过多少字就要再切 */
export const SEG_TARGET = 3000;
export const SEG_MAX = 4000;
/** 一条划线最多多少字（UTF-16 单位） */
export const MAX_QUOTE = 5000;
/** 「发给…」最多带多少字 */
export const MAX_SEND = 2000;
/** 书架最多多少本（读入时多出来的丢掉；防手改的数据把页面拖死） */
export const MAX_BOOKS = 2000;
/** 至少认出几处章节标题才当作「有章节」（只有一处多半是误认） */
export const MIN_HEADINGS = 2;

/** 正文字号（px）。固定一个舒服的值，不提供调节（2026-11-29 用户定的；要更大 / 更小用浏览器缩放） */
export const READ_FONT_PX = 17;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = Number.isInteger;

// ═══════════════════════════ 一、解码 ═══════════════════════════

/**
 * txt 的字节 → 文字。编码规则（用户定的）：有 BOM 按 BOM；否则先按严格的 UTF-8 解，失败再按 GB18030（GBK 的超集）；都不行 = 读不了。
 * 为什么 UTF-8 要排在前面：中文的 GBK 字节串几乎不可能碰巧是合法的 UTF-8（严格解码会失败），反过来 UTF-8 的字节串多半也是合法的 GB18030，
 * 所以必须先试 UTF-8，不然所有 UTF-8 的书都会被当 GBK 解成乱码。
 * @param {ArrayBuffer|Uint8Array} buf
 * @returns {{ok: true, text: string, encoding: string} | {ok: false, reason: string}}
 */
export function decodeBook(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (!u8.length) return { ok: false, reason: '文件是空的' };
    let bom = null, skip = 0;
    if (u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) { bom = 'utf-8'; skip = 3; }
    else if (u8[0] === 0xFF && u8[1] === 0xFE) { bom = 'utf-16le'; skip = 2; }
    else if (u8[0] === 0xFE && u8[1] === 0xFF) { bom = 'utf-16be'; skip = 2; }
    const body = skip ? u8.subarray(skip) : u8;
    const tryDecode = enc => { try { return new TextDecoder(enc, { fatal: true }).decode(body); } catch { return null; } };
    let text = null, encoding = bom;
    if (bom) text = tryDecode(bom);
    else {
        text = tryDecode('utf-8'); encoding = 'utf-8';
        if (text === null) { text = tryDecode('gb18030'); encoding = 'gb18030'; }
    }
    if (text === null) return { ok: false, reason: '编码认不出来（不是 UTF-8 / GBK 的文本）' };
    // 二进制文件（图片、压缩包改了扩展名）偶尔也能被 GB18030 勉强解开：里面有空字符的一律不当文本
    if (text.includes('\u0000')) return { ok: false, reason: '看起来不是文本文件' };
    return { ok: true, text, encoding };
}

/** 文件名 → 默认书名：去掉扩展名 .txt（不分大小写），去首尾空白，空了叫「未命名」 */
export function titleFromFilename(name) {
    const t = String(name ?? '').replace(/\.txt$/i, '').trim();
    return cleanTitle(t) || '未命名';
}

/** 书名：字符串才要；压空白、去首尾空白；最长 200 字；空 = 空串 */
export function cleanTitle(v) {
    if (typeof v !== 'string') return '';
    return v.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * 正文整理：去 BOM 字符和空字符、统一成 \n、去行尾空白、连续三个以上的换行压成两个（一个空行）、去首尾空白。
 * 行首的空白（中文段首的全角空格缩进）保留。
 */
export function normalizeText(text) {
    return String(text ?? '')
        .replace(/^﻿/, '').replace(/\u0000/g, '')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t　]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// ═══════════════════════════ 二、分章 / 分段 ═══════════════════════════

const NUM = '[0-9０-９零〇一二三四五六七八九十百千万两]+';
const RE_CN = new RegExp(`^第\\s*${NUM}\\s*[章回节卷集部篇幕]`);
const RE_VOL = new RegExp(`^卷\\s*${NUM}(?:[\\s:：、.．]|$)`);
const RE_SPECIAL = /^(?:序章|序言|楔子|引子|前言|后记|后序|尾声|终章|番外|附录)(?:[\s:：、.．]|$)/;
const RE_EN = /^(?:chapter|part|book)\s+(?:\d+|[ivxlcdm]+|[a-z]+)(?![a-z])/i;
const RE_EN_SPECIAL = /^(?:prologue|epilogue|preface|foreword|afterword)$/i;

/**
 * 这一行是不是章节标题。规则偏保守（宁可少认）：整行（去首尾空白，含全角空格）不超过 40 字（英文 60），
 * 且不含句号——正文里碰巧以「第三章的内容……」开头的句子几乎都带标点，标题几乎不带。
 * 「第X章」后面紧跟「的 / 了 / 是 / 里 / 中」又没有分隔符的（「第三章的内容很有意思」）也不算。
 */
export function isHeadingLine(line) {
    const t = String(line).replace(/^[\s　]+|[\s　]+$/g, '');
    if (!t) return false;
    if (/[a-z]/i.test(t) && !/[一-鿿]/.test(t)) {
        return t.length <= 60 && (RE_EN.test(t) || RE_EN_SPECIAL.test(t));
    }
    if (t.length > 40 || t.includes('。')) return false;
    const m = RE_CN.exec(t);
    if (m) {
        const rest = t.slice(m[0].length);
        return !(rest && /^[的了是里中内]/.test(rest));
    }
    return RE_VOL.test(t) || RE_SPECIAL.test(t) || RE_EN.test(t);
}

/**
 * 找章节：逐行看，标题行就是一章的开头（标题行本身算这一章的第一行）。
 * 第一个标题之前还有正文（不是空白）就算一章，叫「开头」。认出的标题少于 MIN_HEADINGS 个 = 认不出章节，返回 []。
 * @returns {{title: string, start: number, end: number}[]}  start / end 是 text 里的位置（左闭右开），首尾相接
 */
export function splitChapters(text) {
    const heads = [];
    let pos = 0;
    while (pos <= text.length) {
        let nl = text.indexOf('\n', pos);
        if (nl < 0) nl = text.length;
        if (nl > pos) {
            const line = text.slice(pos, nl);
            if (isHeadingLine(line)) heads.push({ title: line.replace(/^[\s　]+|[\s　]+$/g, '').slice(0, 60), start: pos });
        }
        pos = nl + 1;
    }
    if (heads.length < MIN_HEADINGS) return [];
    const out = [];
    if (heads[0].start > 0 && text.slice(0, heads[0].start).trim()) out.push({ title: '开头', start: 0, end: heads[0].start });
    heads.forEach((hd, i) => out.push({ title: hd.title, start: hd.start, end: i + 1 < heads.length ? heads[i + 1].start : text.length }));
    return out;
}

const SENTENCE_END = '。！？…”」』.!?';

/** 在 ideal 附近找一个切点：先找最近的换行（±800 字），再找最近的句末标点（±300 字），都没有就切在 ideal。保证 start < 返回值 ≤ text.length，且不切开 emoji */
function findCut(text, start, ideal) {
    const n = text.length;
    const lo = Math.max(start + 1, ideal - 800), hi = Math.min(n - 1, ideal + 800);
    for (let d = 0; d <= 800; d++) {
        const a = ideal - d, b = ideal + d;
        if (a >= lo && a <= hi && text[a] === '\n') return a;
        if (d && b >= lo && b <= hi && text[b] === '\n') return b;
    }
    for (let d = 0; d <= 300; d++) {
        const a = ideal - d, b = ideal + d;
        if (a > start && a <= n - 1 && SENTENCE_END.includes(text[a - 1] ?? '') && a - 1 >= start) return a;
        if (d && b > start && b <= n - 1 && SENTENCE_END.includes(text[b - 1] ?? '')) return b;
    }
    let cut = Math.min(Math.max(ideal, start + 1), n);
    const prev = text.charCodeAt(cut - 1);
    if (cut < n && prev >= 0xD800 && prev <= 0xDBFF) cut++;   // 高代理项在前、低代理项在后：别把一个字切成两半
    return cut;
}

const trimNl = s => s.replace(/^\n+|\n+$/g, '');

/**
 * 把一段长文字切成若干段（每段约 target 字）：不超过 max 就原样一段；否则估计要几段、在每个理想切点附近找换行 / 句末切。
 * 切点处的换行丢掉（段与段之间界面本来就留间距）；空段不要。
 */
export function splitPieces(text, target = SEG_TARGET, max = SEG_MAX) {
    if (text.length <= max) return text ? [text] : [];
    const out = [];
    let start = 0;
    while (text.length - start > max) {
        const remaining = text.length - start;
        const k = Math.ceil(remaining / target);
        const cut = findCut(text, start, start + Math.round(remaining / k));
        const piece = trimNl(text.slice(start, cut));
        if (piece) out.push(piece);
        start = cut;
    }
    const last = trimNl(text.slice(start));
    if (last) out.push(last);
    return out;
}

/**
 * 整本书：文字 → {segs, toc, chars}。text 要先过 normalizeText。
 * toc: [{t: 标题, s: 这一章第一段的下标}]（认不出章节时每段一项，标题「第 N 段」）。
 */
export function buildBook(text) {
    const segs = [];
    const toc = [];
    const chapters = splitChapters(text);
    if (!chapters.length) {
        for (const p of splitPieces(text)) { toc.push({ t: `第 ${segs.length + 1} 段`, s: segs.length }); segs.push(p); }
    } else {
        for (const ch of chapters) {
            const pieces = splitPieces(trimNl(text.slice(ch.start, ch.end)));
            if (!pieces.length) continue;
            toc.push({ t: ch.title, s: segs.length });
            for (const p of pieces) segs.push(p);
        }
    }
    let chars = 0;
    for (const s of segs) chars += s.length;
    return { segs, toc, chars };
}

/**
 * 正文记录的形状上限（2026-11-30 复核查出的：手改的 zip / 坏数据能塞进一本把阅读页卡死的书——几百万个空段、一段几 MB、上百万条目录）。
 * 正常导入的书远到不了：一段约 SEG_TARGET 字（最长 SEG_MAX + 800 左右），20 MB 的书也就一万段上下；buildBook 不产生空段，目录不比段多。
 */
export const MAX_BOOK_SEGS = 200000;
export const MAX_BOOK_TOC = 50000;
export const MAX_SEG_CHARS = 50000;
/** 空段比非空段多出这么多就算坏数据 */
export const MAX_EXTRA_EMPTY_SEGS = 1000;

/** 正文记录超出上面的上限：返回原因（给人看）；没问题 = null。形状不对（不是字符串数组）不归这里管 */
export function bookRecordProblem(raw) {
    const segs = raw?.segs;
    if (!Array.isArray(segs)) return null;
    if (segs.length > MAX_BOOK_SEGS) return `段数太多（${segs.length} 段，最多 ${MAX_BOOK_SEGS}）`;
    if (Array.isArray(raw.toc) && raw.toc.length > MAX_BOOK_TOC) return `目录太长（${raw.toc.length} 条，最多 ${MAX_BOOK_TOC}）`;
    let empty = 0;
    for (const s of segs) {
        if (typeof s !== 'string') continue;
        if (s.length > MAX_SEG_CHARS) return `有一段太长（超过 ${MAX_SEG_CHARS} 字）`;
        if (!s) empty++;
    }
    if (empty > segs.length - empty + MAX_EXTRA_EMPTY_SEGS) return `空段太多（${empty} 个）`;
    return null;
}

/** 读入一本书的正文记录（book:<id>）：形状不对 / 超出上限（bookRecordProblem）返回 null；toc 里坏的项丢掉、越界的丢掉 */
export function normalizeBookRecord(raw) {
    if (!isObj(raw) || !Array.isArray(raw.segs) || !raw.segs.length) return null;
    if (!raw.segs.every(s => typeof s === 'string')) return null;
    if (bookRecordProblem(raw)) return null;   // 坏数据不能卡死阅读页：当读不出来
    const segs = raw.segs;
    const toc = (Array.isArray(raw.toc) ? raw.toc : [])
        .filter(e => isObj(e) && typeof e.t === 'string' && isInt(e.s) && e.s >= 0 && e.s < segs.length)
        .map(e => ({ t: e.t.slice(0, 60), s: e.s }));
    if (!toc.length) toc.push({ t: '第 1 段', s: 0 });
    return { segs, toc };
}

// ═══════════════════════════ 三、划线 ═══════════════════════════

/** 书的 HighlightDoc（楼 = 段，候选 0） */
export const bookDoc = segs => textsDoc(segs);

/** 一条划线对应的原文（按位置从书里切出来；段与段之间用换行连）。位置越界 = null */
export function quoteOf(h, segs) {
    const cut = sliceHighlight(h, bookDoc(segs), '\n');
    return cut ? cut.text : null;
}

/** 划线和书对得上吗：记着 q 的，按位置切出来必须和 q 一模一样（对不上就不画、但不删）；没记 q 的（不该有）算对得上 */
export function anchorOk(h, segs) {
    if (typeof h?.q !== 'string') return quoteOf(h, segs) !== null;
    return quoteOf(h, segs) === h.q;
}

/**
 * 现在能画的划线，拆成每段一块：[{id, floor(段), start, end, note?, first, last}]（形状同 highlight.js visibleHighlights，坐标是段内的字）。
 * 先去掉对不上的（anchorOk）。
 */
export function paintableHighlights(list, segs) {
    const ok = (Array.isArray(list) ? list : []).filter(h => anchorOk(h, segs));
    return visibleHighlights(ok, bookDoc(segs));
}

/**
 * 读入划线：用 highlight.js 的 normalizeHighlights 做形状清洗（楼号越界 / 候选不是 0 / 长度为 0 / id 缺失重复……）；
 * q 不是字符串的去掉（留着别的字段不动）。
 * segs 不给时（摘抄页只读 bookmeta、不读几 MB 的正文）：只核对段号在 [0, segCount) 里，段内位置的上界先不查（对不上的等打开书时 anchorOk 把关）。
 * @param {any} raw
 * @param {string[]|number} segsOrCount  segs 数组，或者只有段数
 */
export function normalizeBookHighlights(raw, segsOrCount) {
    const doc = Array.isArray(segsOrCount) ? bookDoc(segsOrCount) : {
        count: Math.max(0, segsOrCount | 0),
        current: () => 0,
        // 只借 .length 做上界检查：给个无穷大 = 不查上界。不会拿它切文字（没有正文）
        text: (floor, swipe) => (swipe === 0 ? { length: Number.MAX_SAFE_INTEGER } : null),
    };
    const { list } = normalizeHighlights(raw, doc);
    return list.map(h => {
        if ('q' in h && typeof h.q !== 'string') { const { q: _drop, ...rest } = h; return rest; }
        return h;
    });
}

const isSpace = ch => /\s/.test(ch);

/**
 * 界面选中的一段 → 要存的划线（含 q），或 {error}。
 * 做的整理：端点落在 emoji 中间时往外扩一格；两端的空白（含换行）往里缩——三击选一段时选区常常带着结尾的换行；缩完没字了 = 空选区。
 * @param {string[]} segs
 * @param {{seg: number, offset: number}} a  选区开头（段号 + 段内第几个字）
 * @param {{seg: number, offset: number}} b  选区结尾
 * @param {{newId: () => string, now?: number}} deps
 * @returns {{highlight: Object} | {error: 'empty' | 'long'}}
 */
export function highlightFromSpan(segs, a, b, deps) {
    const n = segs.length;
    if (!isObj(a) || !isObj(b) || !isInt(a.seg) || !isInt(b.seg) || a.seg < 0 || b.seg >= n || a.seg > b.seg) return { error: 'empty' };
    let { seg: s1, offset: o1 } = a, { seg: s2, offset: o2 } = b;
    const hi = c => c >= 0xD800 && c <= 0xDBFF, lo = c => c >= 0xDC00 && c <= 0xDFFF;
    if (o1 > 0 && lo(segs[s1].charCodeAt(o1)) && hi(segs[s1].charCodeAt(o1 - 1))) o1--;
    if (o2 < segs[s2].length && lo(segs[s2].charCodeAt(o2)) && hi(segs[s2].charCodeAt(o2 - 1))) o2++;
    // 开头往后缩
    for (;;) {
        if (s1 > s2 || (s1 === s2 && o1 >= o2)) return { error: 'empty' };
        if (o1 >= segs[s1].length) { s1++; o1 = 0; continue; }
        if (isSpace(segs[s1][o1])) { o1++; continue; }
        break;
    }
    // 结尾往前缩
    for (;;) {
        if (s1 > s2 || (s1 === s2 && o1 >= o2)) return { error: 'empty' };
        if (o2 <= 0) { s2--; o2 = s2 >= 0 ? segs[s2].length : 0; continue; }
        if (isSpace(segs[s2][o2 - 1])) { o2--; continue; }
        break;
    }
    const doc = bookDoc(segs);
    const h = newHighlight({ from: { floor: s1, swipe: 0, offset: o1 }, to: { floor: s2, swipe: 0, offset: o2 } }, doc, deps);
    if (!h) return { error: 'empty' };
    const q = quoteOf(h, segs);
    if (q === null || !q.trim()) return { error: 'empty' };
    if (q.length > MAX_QUOTE) return { error: 'long' };
    return { highlight: { ...h, q } };
}

/**
 * 选区对应的原文（段与段之间用换行连，去首尾空白）：「发给…」用——它不存下来，所以不受 MAX_QUOTE 限制，也不要求选区合法成一条划线。
 * 位置不合法 = ''。最多只切出 limit 字就停（选了几万字也不会白切）。
 */
export function spanText(segs, a, b, limit = MAX_SEND + 10) {
    if (!isObj(a) || !isObj(b) || !isInt(a.seg) || !isInt(b.seg) || a.seg < 0 || b.seg >= segs.length || a.seg > b.seg) return '';
    const parts = [];
    let total = 0;
    for (let i = a.seg; i <= b.seg && total <= limit; i++) {
        const from = i === a.seg ? a.offset : 0, to = i === b.seg ? b.offset : segs[i].length;
        const t = segs[i].slice(Math.max(0, from), Math.max(0, to));
        parts.push(t);
        total += t.length + 1;
    }
    return parts.join('\n').trim();
}

// ═══════════════════════════ 四、进度 ═══════════════════════════

/** 每段之前一共多少字：prefix[i] = 前 i 段的总字数，prefix[n] = 全书字数 */
export function prefixLengths(segs) {
    const prefix = new Array(segs.length + 1);
    prefix[0] = 0;
    for (let i = 0; i < segs.length; i++) prefix[i + 1] = prefix[i] + segs[i].length;
    return prefix;
}

/** 读到第 seg 段的第 off 个字，是全书的百分之几（0–100，一位小数；空书 = 0） */
export function progressPct(prefix, seg, off) {
    const total = prefix[prefix.length - 1];
    if (!total) return 0;
    const s = Math.min(Math.max(0, seg | 0), prefix.length - 2);
    const at = prefix[s] + Math.min(Math.max(0, off | 0), prefix[s + 1] - prefix[s]);
    return Math.round(at / total * 1000) / 10;
}

/** 目录里「当前在哪一章」：最后一个开头不超过 seg 的目录项的下标（没有 = 0） */
export function tocIndexAt(toc, seg) {
    let at = 0;
    for (let i = 0; i < toc.length; i++) { if (toc[i].s <= seg) at = i; else break; }
    return at;
}

// ═══════════════════════════ 五、书架条目 ═══════════════════════════

/**
 * 书架条目 BookEntry：{id, title, chars, segs, added, readAt, pct, hl, pos?}
 *   chars 全书字数；segs 一共几段；added 导入时间（毫秒）；readAt 上次读的时间（毫秒，0 = 没读过）；
 *   pct 读到百分之几；hl 这本书有几条划线（摘抄页据此决定要不要读它的 bookmeta）；pos = {seg, off} 读到哪（没读过没有）。
 */
export function newBookEntry({ id, title, chars, segs, now }) {
    return { id, title: cleanTitle(title) || '未命名', chars, segs, added: now, readAt: 0, pct: 0, hl: 0 };
}

const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function normalizeEntry(raw) {
    if (!isObj(raw) || typeof raw.id !== 'string' || !raw.id) return null;
    const segs = isInt(raw.segs) && raw.segs >= 0 ? raw.segs : 0;
    const out = {
        id: raw.id,
        title: cleanTitle(raw.title) || '未命名',
        chars: isInt(raw.chars) && raw.chars >= 0 ? raw.chars : 0,
        segs,
        added: num(raw.added),
        readAt: Math.max(0, num(raw.readAt)),
        pct: Math.min(100, Math.max(0, num(raw.pct))),
        hl: isInt(raw.hl) && raw.hl > 0 ? raw.hl : 0,
    };
    if (isObj(raw.pos) && isInt(raw.pos.seg) && isInt(raw.pos.off) && raw.pos.seg >= 0 && raw.pos.off >= 0 && raw.pos.seg < Math.max(segs, 1)) {
        out.pos = { seg: raw.pos.seg, off: raw.pos.off };
    }
    return out;
}

/**
 * 读入书架记录 bookindex：{v: 1, books: BookEntry[]}。坏数据 = 空书架（不抛）；坏条目丢掉、id 重复的留第一个。
 * 旧版本存过的 font（字号档）读入时忽略、下次写书架时自然去掉。
 */
export function normalizeBookIndex(raw) {
    const books = [];
    const seen = new Set();
    if (isObj(raw) && Array.isArray(raw.books)) {
        for (const r of raw.books) {
            const e = normalizeEntry(r);
            if (!e || seen.has(e.id)) continue;
            seen.add(e.id);
            books.push(e);
            if (books.length >= MAX_BOOKS) break;
        }
    }
    return { v: 1, books };
}

// ═══════════════════════════ 书内搜索（2026-12-30，界面在 ui/phone/reading/reading-find.js） ═══════════════════════════
// 按原文字面匹配、不分大小写（不做正则、不做分词）。坐标和划线一样是「第几段 + 段内第几个字」；跨段的不匹配（段是按换行 / 句末切的）。

/** 一次搜索最多列多少处（超过显示「2000+」） */
export const BOOK_FIND_MAX = 2000;

/** 转小写但不改长度（个别字符 toLowerCase 会变长，下标就和原文对不上了：那几个字原样留着） */
export function foldCase(s) {
    const lower = s.toLowerCase();
    if (lower.length === s.length) return lower;
    let out = '';
    for (const c of s) { const l = c.toLowerCase(); out += l.length === c.length ? l : c; }
    return out;
}

/** 一段里所有命中的起点（不重叠）。hay / needle 都要先过 foldCase；needle 空 = 没有 */
export function findInText(hay, needle, max = Infinity) {
    const out = [];
    if (!needle) return out;
    for (let at = hay.indexOf(needle); at >= 0 && out.length < max; at = hay.indexOf(needle, at + needle.length)) out.push(at);
    return out;
}

/**
 * 在整本书里搜。从 from（现在读到的位置）往后扫、到书尾再绕回开头，最多收 max 处——命中太多时留下的是眼前往后的那些；
 * 全列下了 = 按在书里的先后排；超过 max = 按扫的顺序（from 起绕一圈）。每扫一阵（超过 slice 毫秒）await pause() 让出主线程，cancelled() 为真就放弃。
 * @param {string[]} segs
 * @param {string} needle   已经过 foldCase 的关键词
 * @param {{from?: {seg: number, off: number}, max?: number, fold?: (i: number) => string, slice?: number, now?: () => number, pause?: () => Promise<void>, cancelled?: () => boolean}} [o]
 *   fold(i) = 第 i 段的 foldCase 结果（调用方可以缓存）
 * @returns {Promise<{hits: {seg: number, off: number}[], more: boolean, at: number} | null>}  at = from 之后第一处的下标（没有就 0；more 时恒为 0）；取消了 = null
 */
export async function findInBook(segs, needle, {
    from = { seg: 0, off: 0 }, max = BOOK_FIND_MAX, fold = i => foldCase(segs[i]),
    slice = 12, now = Date.now, pause = () => new Promise(r => setTimeout(r, 0)), cancelled = () => false,
} = {}) {
    const hits = [];
    let more = false;
    const n = needle ? segs.length : 0;
    const start = Math.min(Math.max(0, from.seg | 0), Math.max(0, segs.length - 1));
    let head = [];      // 起点那一段里排在 from 前面的命中：绕一圈回来才轮到它们
    let t = now();
    for (let k = 0; k <= n && n && !more; k++) {
        const seg = (start + k) % n;
        let found;
        if (k === n) found = head;            // 绕回起点段（此时 seg === start）
        else if (k > 0) found = findInText(fold(seg), needle, max + 1);
        else {                                // 起点段整段找，再按 from 分成前后两半
            const all = findInText(fold(seg), needle);
            head = all.filter(off => off < from.off);
            found = all.filter(off => off >= from.off);
        }
        for (const off of found) {
            if (hits.length >= max) { more = true; break; }
            hits.push({ seg, off });
        }
        if (now() - t >= slice) {
            await pause();
            if (cancelled()) return null;
            t = now();
        }
    }
    // 列全了：按在书里的先后编号（3 / 27）。没列全：就保持扫的顺序（从 from 起、绕回开头），第一处是 1，不然会冒出「1997 / 2000+」
    if (more) return { hits, more, at: 0 };
    hits.sort((a, b) => a.seg - b.seg || a.off - b.off);
    const at = hits.findIndex(x => x.seg > start || (x.seg === start && x.off >= from.off));
    return { hits, more, at: Math.max(0, at) };
}

// ═══════════════════════════ 六、显示用的小格式 ═══════════════════════════

/** 字数：不到一万显示「N 字」，否则「N.N 万字」 */
export function fmtChars(n) {
    return n < 10000 ? `${n} 字` : `${(n / 10000).toFixed(1)} 万字`;
}

/** 上次读的时间：没读过 → 「还没读过」；今天 → 「今天 14:03」；昨天 → 「昨天」；今年 → 「11月3日」；更早 → 「2025年11月3日」 */
export function fmtReadAt(ms, now = new Date()) {
    if (!ms) return '还没读过';
    const d = new Date(ms);
    const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    if (diff === 0) return `今天 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (diff === 1) return '昨天';
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/**
 * 「发给…」要预填进输入框的文字：《书名》：\n「选中的原文」\n。原文去首尾空白、超过 MAX_SEND 字截断（不切开 emoji）。
 * @returns {{text: string, truncated: boolean}}
 */
export function sendText(title, quote) {
    let q = String(quote ?? '').trim();
    let truncated = false;
    if (q.length > MAX_SEND) {
        let end = MAX_SEND;
        const c = q.charCodeAt(end - 1);
        if (c >= 0xD800 && c <= 0xDBFF) end--;
        q = q.slice(0, end);
        truncated = true;
    }
    return { text: `《${cleanTitle(title) || '未命名'}》：\n「${q}」\n`, truncated };
}
