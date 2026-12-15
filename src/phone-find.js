// 手机 Chat 的聊天内搜索：纯匹配逻辑（不碰界面、不碰存储）。
//
// 规矩：按字面匹配（不是正则、不分词），不区分大小写；system 通知条不搜；
// 表情气泡（内容是单独一行 [表情:名字]）只按名字搜（不然搜「表情」会命中所有表情气泡）；
// 其余气泡（文字、转账 / 外卖卡片的文字部分、图片气泡的说明）按 content 原文搜。
// 返回的摘录只是字符串片段 {before, hit, after}，界面用拆节点的方式显示，不拼 HTML。

import { forwardSearchText } from './phone-forward.js';

export const FIND_LIMIT = 200;   // 结果条数上限
const CONTEXT = 18;                // 命中前后各留多少字

/** 一条消息里用来被搜的文字；不搜的（system）= '' */
export function searchableText(m) {
    if (!m || m.role === 'system' || typeof m.content !== 'string') return '';
    // 转发的聊天记录（2026-12-15）：content 是空串，按快照里的来源和每条「名字：内容」搜（phone-forward.js forwardSearchText，线性）
    if (m.forward) return forwardSearchText(m.forward);
    const sk = /^\[表情[:：]\s*(.+?)\s*\]$/.exec(m.content.trim());
    return sk ? sk[1] : m.content;
}

/**
 * 在一段文字里找关键词，给出摘录；找不到 = null。
 * @returns {{before: string, hit: string, after: string}|null}
 */
export function excerpt(text, keyword) {
    const k = keyword.toLowerCase();
    if (!k) return null;
    const flat = text.replace(/\s+/g, ' ');
    const at = flat.toLowerCase().indexOf(k);
    if (at < 0) return null;
    const from = Math.max(0, at - CONTEXT), to = Math.min(flat.length, at + k.length + CONTEXT * 2);
    return {
        before: (from > 0 ? '…' : '') + flat.slice(from, at),
        hit: flat.slice(at, at + k.length),
        after: flat.slice(at + k.length, to) + (to < flat.length ? '…' : ''),
    };
}

/**
 * 搜一批会话。
 * @param {Array<{id: string, name: string, messages: Array<Object>}>} sessions
 * @param {string} keyword   已经 trim 过；空 = 没有结果
 * @param {number} [limit]
 * @returns {{hits: Array<{sessionId: string, index: number, msg: Object, ex: Object}>, more: boolean}}
 *   hits 按时间新 → 旧（同一时刻按会话、楼层倒序）
 */
export function findInSessions(sessions, keyword, limit = FIND_LIMIT) {
    const hits = [];
    if (!keyword) return { hits, more: false };
    for (const s of sessions) {
        (s.messages ?? []).forEach((msg, index) => {
            const ex = excerpt(searchableText(msg), keyword);
            if (ex) hits.push({ sessionId: s.id, index, msg, ex });
        });
    }
    hits.sort((a, b) => (b.msg.at ?? 0) - (a.msg.at ?? 0) || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : b.index - a.index));
    return { hits: hits.slice(0, limit), more: hits.length > limit };
}

/** 联系人命中：名字（备注名 / 卡名 / 群名）里含关键词的会话 id（保持传入顺序） */
export function findContacts(entries, keyword) {
    const k = keyword.toLowerCase();
    if (!k) return [];
    return entries.filter(e => (e.name ?? '').toLowerCase().includes(k)).map(e => e.id);
}
