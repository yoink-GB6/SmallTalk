// Reading（读书）的存取：书架、书的正文、划线、读到哪、字号。纯逻辑在 src/reading.js，契约在 types.js「读书」一节。
//
// ── 存什么、存在哪（三种键）──
//   'bookindex'      书架：{v:1, books: BookEntry[], font?}。每本书一条小记录（书名、字数、读到哪、百分比、上次读的时间、划线条数）。
//                    【翻页 / 滚动时只写这一条】——所以它必须小：不放正文、不放划线。
//   'book:<id>'      一本书的正文：{v:1, id, segs: string[], toc: [{t, s}]}。导入时写一次，之后只读不写（几 MB，别重写）。
//   'bookmeta:<id>'  这本书的划线：{v:1, id, highlights: Highlight[]}（形状同聊天划线，多一个 q，见 reading.js）。没有划线时没有这条键。
// 没用过 Reading 的人存储里一个键都不多：书架是空的时候 bookindex 也不存在（删光最后一本书时连它一起删）。
//
// ── 写入 ──
//   全部走 state.js patchPhone（和手机的写入共用一条写入链：排队、一个事务里先读再写、只读标签页 / 停止保存 / 正在恢复备份时拒绝）。
//   为什么借手机的链：它已经把「写之前再看一次能不能写」「不和恢复备份交错」做对了，读书没必要再造一套。
//   每次写都是「事务里读到什么就在什么上改」（fn 收到的是存储里现在的值），不是拿内存缓存去覆盖——所以内存缓存读坏了也不会把书架写成空的。
//   书已经被删了（事务里读到书架里没有它）= 什么都不写，不会把删掉的书复活。
//   被拒 = 抛带原因的 Error（界面 toast）；「保存进度」例外：被拒就静默不写（只读标签页里照样能读书，不该一直弹错）。
//
// ── 摘抄页 ──
//   listBookHighlightGroups 给 Clippings 读：只读书架里 hl > 0 的书的 bookmeta，不读几 MB 的正文（q 里存着原文）。
//   editBookHighlights 给 Clippings 删 / 改备注：一个事务改完所有涉及的书，全成或全不成。
//
// 整体备份这一版还没接（登记在 data-inventory.js：暂不进备份）：isBackupKey 的白名单里没有这三种键，备份不带、恢复不碰。

import { store } from '../../../store.js';
import { uid } from '../../dom.js';
import { patchPhone } from '../../state.js';
import { phoneWriteBlocked } from '../phone-store.js';
import { editHighlights } from '../../../highlight.js';
import {
    MAX_BOOKS, DEFAULT_FONT, FONT_LEVELS, normalizeBookIndex, normalizeBookRecord, normalizeBookHighlights, newBookEntry, cleanTitle,
} from '../../../reading.js';

export const INDEX_KEY = 'bookindex';
export const bookKey = id => `book:${id}`;
export const metaKey = id => `bookmeta:${id}`;

/** 现在能不能改（和手机同一套条件）：能 = null，否则是给人看的原因 */
export const readingWriteBlocked = () => phoneWriteBlocked();

/** 内存里的书架（读过一次就缓存；只在写成功之后换成新值，所以写失败时它和存储一样）。null = 还没读 */
let mem = null;
/** 字号：写失败（只读标签页）时也记在这里，本次打开期间照样生效，只是不落盘 */
let fontLocal = null;

const emptyIndex = () => normalizeBookIndex(null);

/**
 * 读书架。读不出来（存储坏了）= 空书架，并在控制台说一声；不抛：手机打不开比少显示几本书严重得多。
 * @param {{fresh?: boolean}} [o]  fresh：忽略缓存重读
 */
export async function loadIndex({ fresh = false } = {}) {
    if (!mem || fresh) {
        try { mem = normalizeBookIndex(await store.get(INDEX_KEY)); } catch (e) { console.warn('书架读不出来，先当成空的', e?.message ?? e); mem = emptyIndex(); }
    }
    return mem;
}

export const listBooksNow = () => mem?.books ?? [];
export const bookEntry = id => mem?.books.find(b => b.id === id) ?? null;

/** 书架记录要写成什么：书和字号都没有（都是默认）= 删掉这条键 */
const indexOp = next => (next.books.length || next.font !== undefined ? { set: INDEX_KEY, value: next } : { del: INDEX_KEY });

// ───────────────────────────── 字号 ─────────────────────────────

export const fontLevel = () => fontLocal ?? mem?.font ?? DEFAULT_FONT;

/** 换字号：马上生效；能写就落盘（被拒不提示——字号不是什么要紧的东西） */
export async function setFont(level) {
    if (!Number.isInteger(level) || level < 0 || level >= FONT_LEVELS.length) return;
    fontLocal = level;
    if (readingWriteBlocked()) return;
    let next = null;
    try {
        await patchPhone([INDEX_KEY], ([raw]) => {
            const idx = normalizeBookIndex(raw);
            const { font: _old, ...rest } = idx;
            next = level === DEFAULT_FONT ? rest : { ...rest, font: level };
            return [indexOp(next)];
        });
        mem = next;
    } catch (e) { console.warn('字号没存下来', e?.message ?? e); }
}

// ───────────────────────────── 书 ─────────────────────────────

/**
 * 加一本书（导入）。book = buildBook 的结果（{segs, toc, chars}）。一个事务里写正文 + 书架条目。
 * @returns {Promise<Object>} 新的书架条目
 */
export async function addBook({ title, segs, toc, chars }) {
    const id = uid();
    const entry = newBookEntry({ id, title, chars, segs: segs.length, now: Date.now() });
    let next = null;
    await patchPhone([INDEX_KEY], ([raw]) => {
        const idx = normalizeBookIndex(raw);
        if (idx.books.length >= MAX_BOOKS) throw new Error(`书架最多放 ${MAX_BOOKS} 本`);
        next = { ...idx, books: [...idx.books, entry] };
        return [{ set: bookKey(id), value: { v: 1, id, segs, toc } }, indexOp(next)];
    });
    mem = next;
    return entry;
}

/** 读一本书的正文。不在 / 坏了 = null（界面说一句读不出来，不影响别的书） */
export async function getBook(id) {
    try { return normalizeBookRecord(await store.get(bookKey(id))); } catch (e) { console.warn('书的正文读不出来', e?.message ?? e); return null; }
}

/** 改书名（空名字不改，返回 false） */
export async function renameBook(id, title) {
    const t = cleanTitle(title);
    if (!t) return false;
    let next = null;
    await patchPhone([INDEX_KEY], ([raw]) => {
        const idx = normalizeBookIndex(raw);
        if (!idx.books.some(b => b.id === id)) return [];
        next = { ...idx, books: idx.books.map(b => (b.id === id ? { ...b, title: t } : b)) };
        return [indexOp(next)];
    });
    if (next) mem = next;
    return !!next;
}

/** 删书：正文、划线、进度（书架条目）一起删，一个事务。返回删掉几本（id 不在书架里的不算） */
export async function deleteBooks(ids) {
    const gone = new Set(ids);
    let next = null, n = 0;
    await patchPhone([INDEX_KEY], ([raw]) => {
        const idx = normalizeBookIndex(raw);
        const hit = idx.books.filter(b => gone.has(b.id));
        n = hit.length;
        if (!n) { next = null; return []; }
        next = { ...idx, books: idx.books.filter(b => !gone.has(b.id)) };
        return [...hit.flatMap(b => [{ del: bookKey(b.id) }, { del: metaKey(b.id) }]), indexOp(next)];
    });
    if (next) mem = next;
    return n;
}

// ───────────────────────────── 读到哪 ─────────────────────────────

/**
 * 记下读到哪：书架条目上的 pos / pct / readAt（只写 bookindex 这一条小记录）。
 * 写不了（只读标签页、停止保存、恢复中）或失败 = 静默返回 false：读书不该因为存不下进度一直弹错。
 */
export async function saveProgress(id, seg, off, pct) {
    if (readingWriteBlocked()) return false;
    let next = null;
    try {
        await patchPhone([INDEX_KEY], ([raw]) => {
            const idx = normalizeBookIndex(raw);
            if (!idx.books.some(b => b.id === id)) { next = null; return []; }
            next = { ...idx, books: idx.books.map(b => (b.id === id ? { ...b, pos: { seg, off }, pct, readAt: Date.now() } : b)) };
            return [indexOp(next)];
        });
    } catch (e) { console.warn('读到哪没存下来', e?.message ?? e); return false; }
    if (next) mem = next;
    return !!next;
}

// ───────────────────────────── 划线 ─────────────────────────────

/** 一本书的划线（清洗过；书不在书架里 = []） */
export async function getHighlights(id) {
    const e = (await loadIndex()).books.find(b => b.id === id);
    if (!e) return [];
    try {
        const raw = await store.get(metaKey(id));
        return normalizeBookHighlights(raw?.highlights, e.segs);
    } catch (e2) { console.warn('划线读不出来', e2?.message ?? e2); return []; }
}

/**
 * 改一本书的划线：fn 收到存储里现在的划线列表（清洗过），返回新列表（或 null = 不改）。一个事务里读、改、写，同时更新书架条目上的条数。
 * 书已经不在了：什么都不写，返回 null。
 * @param {string} id
 * @param {(list: Object[]) => Object[]|null} fn
 * @returns {Promise<Object[]|null>}  写进去的新列表；没写 = null
 */
export async function updateHighlights(id, fn) {
    let out = null, next = null;
    await patchPhone([INDEX_KEY, metaKey(id)], ([rawIdx, rawMeta]) => {
        const idx = normalizeBookIndex(rawIdx);
        const e = idx.books.find(b => b.id === id);
        out = null; next = null;
        if (!e) return [];
        const cur = normalizeBookHighlights(rawMeta?.highlights, e.segs);
        const list = fn(cur);
        if (!list) return [];
        out = list;
        next = { ...idx, books: idx.books.map(b => (b.id === id ? { ...b, hl: list.length } : b)) };
        return [list.length ? { set: metaKey(id), value: { v: 1, id, highlights: list } } : { del: metaKey(id) }, indexOp(next)];
    });
    if (next) mem = next;
    return out;
}

/**
 * 摘抄页要的：每本有划线的书一组 [{book: BookEntry, items: Highlight[]}]（按书架顺序）。只读 hl > 0 的书的 bookmeta。
 * 读不出来的那本跳过（不挡别的）。
 */
export async function listBookHighlightGroups() {
    const idx = await loadIndex({ fresh: true });
    const out = [];
    for (const book of idx.books.filter(b => b.hl > 0)) {
        try {
            const raw = await store.get(metaKey(book.id));
            const items = normalizeBookHighlights(raw?.highlights, book.segs);
            if (items.length) out.push({ book, items });
        } catch (e) { console.warn('一本书的划线读不出来，先跳过', e?.message ?? e); }
    }
    return out;
}

/**
 * 摘抄页的删除 / 改备注：edits = [{chatId: 书 id, remove?: 划线 id[], notes?: {划线 id: 新备注}}]（形状同聊天划线的 edits，chatId 当书 id 用）。
 * 一个事务里改完所有涉及的书，全成或全不成。
 * @returns {Promise<{removed: number, noted: number, gone: number}>}  gone：已经不在书架里、跳过的书数
 */
export async function editBookHighlights(edits) {
    const byBook = new Map();
    for (const e of edits) byBook.set(e.chatId, [...(byBook.get(e.chatId) ?? []), e]);
    const ids = [...byBook.keys()];
    let res = { removed: 0, noted: 0, gone: 0 }, next = null;
    await patchPhone([INDEX_KEY, ...ids.map(metaKey)], values => {
        const idx = normalizeBookIndex(values[0]);
        const books = new Map(idx.books.map(b => [b.id, b]));
        const ops = [];
        let removed = 0, noted = 0, gone = 0, changed = false;
        ids.forEach((id, i) => {
            const e = books.get(id);
            if (!e) { gone++; return; }
            let list = normalizeBookHighlights(values[i + 1]?.highlights, e.segs);
            let touched = false;
            for (const ed of byBook.get(id)) {
                const r = editHighlights(list, { remove: ed.remove, notes: ed.notes });
                list = r.list; removed += r.removed; noted += r.noted;
                if (r.changed) touched = true;
            }
            if (!touched) return;   // 这本书没有任何变化：不写它
            changed = true;
            books.set(id, { ...e, hl: list.length });
            ops.push(list.length ? { set: metaKey(id), value: { v: 1, id, highlights: list } } : { del: metaKey(id) });
        });
        res = { removed, noted, gone };
        if (!changed) { next = null; return []; }
        next = { ...idx, books: idx.books.map(b => books.get(b.id) ?? b) };
        ops.push(indexOp(next));
        return ops;
    });
    if (next) mem = next;
    return res;
}
