// 读书评论的存取（2026-12-29，types.js「补记：读书评论」；纯逻辑 src/reading-comments.js）：'bookcmt:<书 id>' 一本书一条。
// 写的规矩和 reading-store.js 一样：全走 state.js patchPhone，一个事务里「读到什么就在什么上改」，书已经不在书架上 = 什么都不写（不会把删掉的书的评论复活）；
// 只读 / 停止保存 / 正在恢复 = 抛带原因的 Error。不缓存：读一次就一条记录，评论在跑的过程中一直在变，缓存只会给出旧的。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { store } from '../../../store.js';
import { patchPhone } from '../../state.js';
import { phoneWriteGuard } from '../phone-store.js';
import { readCard } from '../phone-gen.js';
import { normalizeBookIndex } from '../../../reading.js';
import { INDEX_KEY, commentsKey, loadIndex, getHighlights } from './reading-store.js';
import { commentRun } from './reading-comments-run.js';   // 循环依赖：只在函数体里调用
import {
    normalizeComments, storedComments, emptyComments, advanceProg, cleanCommentText, cleanReviewText, bookNotesText,
    BOOK_CARDS_MAX, BOOK_COMMENTS_MAX,
} from '../../../reading-comments.js';

const listeners = new Set();
/** 某本书的评论记录变了（写成功之后）：fn(bookId)。返回取消函数 */
export function onCommentsChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
const emit = id => { for (const fn of listeners) { try { fn(id); } catch (e) { console.error(e); } } };

/** 一本书的评论（永远是完整形状；没有 / 坏了 / 书不在书架上 = 全空） */
export async function getBookComments(bookId) {
    const e = (await loadIndex()).books.find(b => b.id === bookId);
    if (!e) return emptyComments(bookId);
    try { return normalizeComments(await store.get(commentsKey(bookId)), bookId, e.segs); } catch (err) { console.warn('书评读不出来', err?.message ?? err); return emptyComments(bookId); }
}

/**
 * 改一本书的评论：fn 收到存储里现在的那份（完整形状，可以原地改），返回 false = 不写。
 * 没有实际变化也不写。书不在书架上 = null，否则返回改完的那份。
 */
async function updateComments(bookId, fn) {
    phoneWriteGuard();
    let out = null, wrote = false;
    await patchPhone([INDEX_KEY, commentsKey(bookId)], ([rawIdx, raw]) => {
        out = null; wrote = false;
        const e = normalizeBookIndex(rawIdx).books.find(b => b.id === bookId);
        if (!e) return [];
        const cur = normalizeComments(raw, bookId, e.segs);
        const before = JSON.stringify(storedComments(cur));
        out = cur;
        if (fn(cur) === false) return [];
        const next = storedComments(cur);
        if (JSON.stringify(next) === before) return [];
        wrote = true;
        return [next ? { set: commentsKey(bookId), value: next } : { del: commentsKey(bookId) }];
    });
    if (wrote) emit(bookId);
    return out;
}

/** 换掉这本书勾的角色（顺序 = 发请求的顺序）。顺手记下名字；取消勾选不删它写过的东西和写到哪 */
export async function setBookCards(bookId, cardIds) {
    const ids = [...new Set(cardIds)].slice(0, BOOK_CARDS_MAX);
    const names = {};
    for (const id of ids) { const c = await readCard(id); if (c?.name) names[id] = c.name; }
    return updateComments(bookId, c => { c.cards = ids; Object.assign(c.names, names); });
}

/** 改一条段评的文字。空文字 / 没这条 = false */
export async function editComment(bookId, commentId, text) {
    const t = cleanCommentText(text);
    if (!t) return false;
    let hit = false;
    await updateComments(bookId, c => {
        hit = false;
        c.items = c.items.map(x => { if (x.id !== commentId) return x; hit = true; return { ...x, text: t }; });
    });
    return hit;
}

/** 删段评，返回真删了几条 */
export async function deleteComments(bookId, commentIds) {
    const gone = new Set(commentIds);
    let n = 0;
    await updateComments(bookId, c => { const keep = c.items.filter(x => !gone.has(x.id)); n = c.items.length - keep.length; c.items = keep; });
    return n;
}

/**
 * 清掉一个角色在这本书的全部段评和它写到哪（再点生成 = 从头重新写它的，别的角色不动）；总书评留着。返回删了几条。
 * 正在写书评时拒绝：跑着的那一轮按旧进度排好了，清掉以后它再写下一批会和「从头」接不上，之后还得重付一遍。
 */
export async function clearCardComments(bookId, cardId) {
    if (commentRun()) throw new Error('正在写书评，等它结束（或先停下）再清');
    let n = 0;
    await updateComments(bookId, c => {
        const keep = c.items.filter(x => x.card !== cardId);
        n = c.items.length - keep.length;
        c.items = keep;
        delete c.prog[cardId];
    });
    return n;
}

/**
 * 用户改总书评：'' = 删掉。没有这篇 = false。
 * was = 打开编辑框那一刻的原文：编辑框开着时可能又生成好了一篇新的，存储里的和 was 对不上就拒绝（抛错），不拿旧的盖掉刚花钱写的。不给 = 不核对。
 */
export async function setReview(bookId, cardId, text, was) {
    const t = cleanReviewText(text);
    let hit = false, moved = false;
    await updateComments(bookId, c => {
        const cur = c.reviews[cardId];
        hit = !!cur;
        moved = hit && was !== undefined && cur.text !== was;
        if (!hit || moved) return false;
        if (t) c.reviews[cardId] = { ...cur, text: t }; else delete c.reviews[cardId];
    });
    if (moved) throw new Error('这篇刚被重新生成过，先关掉再打开看');   // 出了事务再抛：在里面抛会被当成写存储失败
    return hit;
}

// ───────────────────────────── 给 reading-comments-run.js 用的（界面不要直接调） ─────────────────────────────

/**
 * 一次段评请求写成了：评论接在后面 + 这个角色「写到哪」往前推，一个事务。写成功了才会发下一次请求。
 * @returns {Promise<number|null>} 真写进去几条（到了一本书的上限就只写得下的那些）；书已经删了 = null
 */
export async function saveBatch(bookId, { cardId, name, items, from, to }) {
    let n = 0;
    const r = await updateComments(bookId, c => {
        const add = items.slice(0, Math.max(0, BOOK_COMMENTS_MAX - c.items.length));
        n = add.length;
        c.items = [...c.items, ...add];
        if (name) c.names[cardId] = name;
        advanceProg(c, cardId, from, to);
    });
    return r ? n : null;
}

/** 写成了一篇总书评（覆盖旧的）。全书已经写到末尾的，记下「总书评也写了」——一键全书再点「继续」时就不会又写一遍。书已经删了 = false */
export async function saveReview(bookId, { cardId, name, text, segCount }) {
    const r = await updateComments(bookId, c => {
        c.reviews[cardId] = { text, at: Date.now() };
        if (name) c.names[cardId] = name;
        const p = c.prog[cardId];
        if (p && p.seg >= segCount) p.done = true;
    });
    return !!r;
}

// ───────────────────────────── 手机私聊带书评 ─────────────────────────────

/** 一本书里这个角色自己写过的 + 用户在划线上写了备注的（别的角色写的不带） */
async function notesOf(book, cardId) {
    const c = await getBookComments(book.id);
    const user = (await getHighlights(book.id)).filter(x => typeof x.note === 'string' && x.note.trim());
    return { title: book.title, review: c.reviews[cardId]?.text ?? '', mine: c.items.filter(x => x.card === cardId), user };
}

/** 「+」面板里能勾的书：书架上全部的书，各有多少东西可带（全是 0 的也列，用户定的）。只读书架和小记录，不读正文 */
export async function listCommentedBooks(cardId) {
    return Promise.all((await loadIndex()).books.map(async b => {
        const n = await notesOf(b, cardId);
        return { id: b.id, title: b.title, mine: n.mine.length, review: !!n.review, user: n.user.length };
    }));
}

/** 这个私聊这次请求要带的书评文字（phone-gen.js phonePromptFor）：会话上勾的、还在书架上的书，按勾的顺序；没有 = '' */
export async function chatNotesFor(session) {
    if (!session.bookNotes?.length) return '';
    const books = (await loadIndex()).books;
    const list = [];
    for (const id of session.bookNotes) { const b = books.find(x => x.id === id); if (b) list.push(await notesOf(b, session.cards[0])); }
    return bookNotesText(list);
}
