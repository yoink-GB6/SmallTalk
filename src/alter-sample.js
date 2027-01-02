// Alter 的素材：从各处挑出用户亲手写的字，分三类（2027-01-02；契约 types.js「补记：Alter」的「素材」）。
// 纯函数，Node 里可测（test/alter.test.mjs）；去哪读在 ui/phone/alter/alter-store.js。
//
// 每个 xxxItems 返回 {kind, text, at}[]，新的在前；给了 max 就凑够 max 字停下——要的只是「最近的」，
// 每个来源最多也就用得上「总上限」那么多字，几十万条消息的会话不用条条都收。

import { parseTransfer } from './phone-transfer.js';
import { parseTakeout } from './phone-takeout.js';

/** 三类和各自的份额 */
export const SAMPLE_SHARE = Object.freeze({ chat: 0.6, post: 0.15, think: 0.25 });
export const SAMPLE_KINDS = Object.freeze(Object.keys(SAMPLE_SHARE));
/** 单条最多几个字 */
export const SAMPLE_ITEM_MAX = 500;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const flat = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
/** 字数（按码点，emoji 算一个） */
export const charCount = s => { let n = 0; for (const _ of s) n++; return n; };

/** 从新到旧收一批：push 返回 false = 够了 */
function collector(kind, max) {
    const items = [];
    let n = 0;
    return { items, push(text, at) { const t = flat(text); if (t) { items.push({ kind, text: t, at: Number.isFinite(at) ? at : 0 }); n += charCount(t); } return n < max; } };
}

const BOOK_LINE = /^《[^《》]*》：$/;                       // Reading「发给…」的第一行（reading.js sendText），下一行起是书里的原文
const STICKER_LINE = /^\[表情[:：][^\]]*\]$/;
const URL_ONLY = /^https?:\/\/\S+$/i;

/** 一个会话里用户发的文字消息 */
export function sessionItems(messages, max = Infinity) {
    const list = Array.isArray(messages) ? messages : [];
    // 「发给…」带的书名和原文是一行一个气泡：书名那条后面，同一次发出的（时间逐条 +1 毫秒）里从「开头的、到最后一条」结尾的为止都是书里的话，
    // 再后面才是用户自己补的。（取最后一条而不是第一条：小说对白里也有「」）
    const quoted = new Set();
    for (let i = 0; i < list.length; i++) {
        if (list[i]?.role !== 'user' || !BOOK_LINE.test(list[i].content)) continue;
        quoted.add(i);
        if (!flat(list[i + 1]?.content).startsWith('「')) continue;
        let end = i + 1;
        for (let j = i + 1; j < list.length && list[j]?.role === 'user' && list[j].at - list[j - 1].at <= 1; j++) if (flat(list[j].content).endsWith('」')) end = j;
        for (let j = i + 1; j <= end; j++) quoted.add(j);
        i = end;
    }
    const c = collector('chat', max);
    for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m?.role !== 'user' || quoted.has(i) || typeof m.content !== 'string') continue;
        const t = m.content.trim();
        if (m.sticker || m.image || m.forward || m.guess || STICKER_LINE.test(t) || URL_ONLY.test(t) || parseTransfer(t) || parseTakeout(t)) continue;
        if (!c.push(t, m.at)) break;
    }
    return c.items;
}

/** 朋友圈：用户的帖子（post）和评论（chat） */
export function momentItems(moments, max = Infinity) {
    const posts = Array.isArray(moments?.posts) ? moments.posts : [];
    const mine = (kind, list) => {
        const c = collector(kind, max);
        for (const x of list.filter(x => isObj(x) && x.by === 'me').sort((a, b) => b.at - a.at)) if (!c.push(x.text, x.at)) break;
        return c.items;
    };
    return [...mine('post', posts), ...mine('chat', posts.flatMap(p => (Array.isArray(p?.comments) ? p.comments : [])))];
}

/** 划线上的备注（书里的、RP 存档里的，形状一样） */
export function noteItems(highlights, max = Infinity) {
    const c = collector('think', max);
    for (const h of (Array.isArray(highlights) ? highlights : []).filter(h => isObj(h) && flat(h.note)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))) if (!c.push(h.note, h.at)) break;
    return c.items;
}

/** 用户给一本书写的总书评（BookComments.userReview） */
export function reviewItems(userReview) {
    const c = collector('think', Infinity);
    c.push(userReview?.text, userReview?.at);
    return c.items;
}

/** 总字数（图标出不出现看它） */
export const totalChars = items => items.reduce((n, it) => n + charCount(it.text), 0);

/** 各类分到多少字：先按份额；哪一类用不完，省下的按份额比例分给还不够的 */
export function allot(need, limit) {
    const got = {};
    let open = [...SAMPLE_KINDS], left = limit;
    for (;;) {
        const share = open.reduce((n, k) => n + SAMPLE_SHARE[k], 0);
        const quota = k => Math.floor(left * SAMPLE_SHARE[k] / share);
        const fit = open.filter(k => need[k] <= quota(k));
        if (!fit.length) { for (const k of open) got[k] = quota(k); return got; }
        for (const k of fit) got[k] = need[k];
        left -= fit.reduce((n, k) => n + need[k], 0);
        open = open.filter(k => !fit.includes(k));
        if (!open.length) return got;
    }
}

/**
 * 收来的条目 → 发给模型的三类样本。每类取最近的、旧的在前；放不下下一条就停（一条都放不下时把最近那条截短）。
 * @param {{kind: string, text: string, at: number}[]} items
 * @param {number} limit
 * @returns {{chat: string[], post: string[], think: string[], total: number}}   total = 实际取了多少字
 */
export function buildSample(items, limit) {
    const by = {}, need = {};
    for (const k of SAMPLE_KINDS) {
        by[k] = items.filter(it => it.kind === k).sort((a, b) => b.at - a.at).map(it => Array.from(it.text).slice(0, SAMPLE_ITEM_MAX));
        need[k] = by[k].reduce((n, t) => n + t.length, 0);
    }
    const quota = allot(need, limit);
    const out = { total: 0 };
    for (const k of SAMPLE_KINDS) {
        const picked = [];
        let left = quota[k];
        for (const t of by[k]) {
            if (t.length > left) { if (!picked.length && left > 0) { picked.push(t.slice(0, left)); left = 0; } break; }
            picked.push(t);
            left -= t.length;
        }
        out[k] = picked.reverse().map(t => t.join(''));
        out.total += quota[k] - left;
    }
    return out;
}
