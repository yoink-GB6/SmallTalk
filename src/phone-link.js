// 手机私聊关联一个 RP 存档（2026-12-09）。纯函数，Node 里可测（test/phone-link.test.mjs）。契约见 types.js「关联存档」。
//
// 为什么：手机里的 TA 和 RP 里的 TA 互相不知道对方那边发生了什么。关联后，这个私聊每次请求的最后一条 system 里带上那个存档的 RP 记忆。
// 规矩：
//   - 只用 RP 外置记忆【已有的】摘要（挂在各轮回复上的 memory、合并段的 memoryMerged.text），按时间顺序拼；不为此发任何请求、不新做摘要。
//     存档没有任何摘要（没开外置记忆 / 还没压缩过）= 什么都不带。隐藏着的回复的摘要不带（和 RP 那边同一个规矩，见 rpMemoryTexts）。
//   - 放在最后一条 system（会随 RP 推进而变：放进第一条 system 会让提示缓存每次失效；自动请求和平时请求的第一条 system 也必须逐字节一致）。
//   - 长度上限 LINK_MEMORY_MAX（按字符）：从最近的摘要往前凑，放不下的最老的丢掉。
//   - 读存档只读（phone-gen.js linkedMemoryFor）：当前开着的存档用内存里的 state.chat，别的从存储读上次落盘的内容。

import { mergedSegments, MEMORY_SKIP, memoryWithheld, segmentWithheld } from './memory-fold.js';

/** 带进提示的 RP 记忆最多多少字（按码点；超出丢最老的） */
export const LINK_MEMORY_MAX = 3000;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** PhoneSession.rpChat 的规范化：非空字符串（存档 id）、不超过 200 字才认；别的 = undefined（不写） */
export const cleanRpChat = v => (typeof v === 'string' && v !== '' && v.length <= 200 ? v : undefined);

/**
 * 一个 RP 存档里的全部记忆摘要（旧 → 新）。不看切点（foldCut 决定的是 RP 那边发不发原文；手机这边要的是「发生过什么」）、不看「发原文」标记；
 * 隐藏照 RP 那边同一个规矩（memory-fold.js memoryWithheld / segmentWithheld，2026-12-11）：回复隐藏着，它的摘要不带；
 *   - 已换上的合并段（没有 wait）：整段只出一行，在锚的位置（成员各自的摘要已经删了）；成员全隐藏才不带，有一条没隐藏就整段照带；
 *   - 待换上的段（有 wait）：成员各自的行照旧（段只是一份提议）；
 *   - 别的回复：没隐藏、自己的 memory 是非空字符串、不是「-」（MEMORY_SKIP：压缩判断这一轮不值得记）才算一行。
 * @param {Object[]} chat   RP 存档的 messages
 * @returns {string[]}
 */
export function rpMemoryTexts(chat) {
    const list = Array.isArray(chat) ? chat.filter(isObj) : [];
    if (!list.length) return [];
    let segs = [];
    try { segs = list.some(m => m.memoryMerged !== undefined || m.memoryIn !== undefined) ? mergedSegments(list).segs : []; } catch { segs = []; }
    const inUse = new Map();   // 已换上的段：锚 → 段
    const covered = new Set(); // 已换上的段里的成员（锚以外）
    for (const s of segs) {
        if (s.pending) continue;
        inUse.set(s.anchor, s);
        for (const k of s.members) if (k !== s.anchor) covered.add(k);
    }
    const out = [];
    list.forEach((m, i) => {
        if (m.role !== 'assistant') return;
        const seg = inUse.get(i);
        if (seg) { const t = String(seg.text ?? '').trim(); if (t && !segmentWithheld(list, seg)) out.push(t); return; }
        if (covered.has(i) || memoryWithheld(m)) return;
        if (typeof m.memory === 'string' && m.memory.trim() && m.memory.trim() !== MEMORY_SKIP) out.push(m.memory.trim());
    });
    return out;
}

/** 最后一条 system 里那段的开头说明 */
export const LINK_MEMORY_HEAD = '（以下是你和对方在另一条故事线里最近发生的事，按先后顺序，供你知道；不必复述，也不用在聊天里提起，除非自然地聊到。）';

/**
 * 拼成最后一条 system 里的那一段：说明 + 每条一行。从最新的往前放，加上这一条超过 max 字就停（最老的丢掉）；
 * 最新的一条本身就超过 max：截到 max 字。没有摘要 = ''（不带）。
 * @param {string[]} texts   旧 → 新
 * @param {number} [max]
 */
export function linkedMemoryNote(texts, max = LINK_MEMORY_MAX) {
    const list = (Array.isArray(texts) ? texts : []).map(t => String(t ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (!list.length) return '';
    const len = s => Array.from(s).length;
    const kept = [];
    let used = 0;
    for (let i = list.length - 1; i >= 0; i--) {
        const line = `- ${list[i]}`;
        const n = len(line) + (kept.length ? 1 : 0);
        if (used + n > max) {
            if (!kept.length) kept.push(Array.from(line).slice(0, max).join(''));
            break;
        }
        kept.unshift(line);
        used += n;
    }
    return `${LINK_MEMORY_HEAD}\n${kept.join('\n')}`;
}

/**
 * 「关联存档」选择里列出的存档（从存档目录 'index:<cardId>' 读，不读整份存档）：最近更新的在前。
 * @param {{chats?: Record<string, {name?: string, updatedAt?: string}>}|null} index
 * @returns {{id: string, name: string}[]}
 */
export function linkChoices(index) {
    const chats = isObj(index?.chats) ? index.chats : {};
    return Object.entries(chats)
        .filter(([id, e]) => cleanRpChat(id) && isObj(e))
        .sort(([, a], [, b]) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
        .map(([id, e]) => ({ id, name: typeof e.name === 'string' && e.name.trim() ? e.name.trim() : '新对话' }));
}
