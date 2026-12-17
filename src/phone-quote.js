// 手机 Chat 的「引用消息」（参照 WhatsApp）：纯函数，Node 里可测（test/phone-quote.test.mjs）。契约见 types.js「补记：引用消息」。
//
// 两条路：
//   用户引用：界面（chat-room.js）左滑 / 菜单选一条消息 → 发送时数据层把 {id, role, from?, text} 写在这次发出的文字气泡的 quote 上。
//   角色引用：模型在一行开头写 [引用:原文片段]（QUOTE_RULE 教的），phone-reply.js splitReply 只负责把标记认出来、记成气泡上的 quoteQ（原样的片段），
//     回复结束后 phone-gen.js 调 attachQuotes：在这个会话里【这次回复之前】的消息里找那句话（找不到 = 静默当普通消息），找到才把 quote 写上。
//     为什么找原消息放在这里、不放 splitReply：splitReply 是纯的切气泡（流式里每来一段就整段重切一次），不该看会话；找人要看历史，历史只有 phone-gen.js 拿得到。
//
// 引用只存快照（text）不联动：原消息之后被删 / 编辑，引用条照旧显示当时的样子。名字不存，界面按现在的名字现算。
// 被模型的输出放大的计算（片段长度、扫描条数）都有上限。

import { parseTransfer } from './phone-transfer.js';
import { parseTakeout } from './phone-takeout.js';
import { FORWARD_TOKEN } from './phone-forward.js';
import { cleanAnonCode } from './phone-anon.js';
import { GUESS_TOKEN } from './phone-guess.js';

/** 快照最多多少个字（按码点）；模型写的片段也不超过这个数 */
export const QUOTE_TEXT_MAX = 80;
/** 找原消息时最多往回看多少条 user / assistant 消息 */
export const QUOTE_SCAN_MAX = 500;

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const clip = (s, n) => { const a = Array.from(String(s ?? '')); return a.length > n ? a.slice(0, n).join('') : a.join(''); };
/** 去掉所有空白：比较「忽略空白差异」用 */
const squash = s => String(s ?? '').replace(/\s+/g, '');

/**
 * 固定规则（第一条 system 里，phone-prompt.js fixedRules 的 quoteRule；平时的请求和自动请求都拼，私聊群聊同一版；跟 PhoneRecord.rules.quote 走，默认开）。
 * 执行（把标记变成气泡上的引用条）在 phone-reply.js / phone-gen.js；它只改显示、不花钱、不改别的状态，所以平时 / 重新生成 / 自动请求里都解析。
 */
export const QUOTE_RULE = '想针对之前的某一句话回复时，可以在那条回复的最前面写 [引用:那句话里的几个字]，后面直接接你要说的话，比如 [引用:晚上吃什么]吃火锅吧。方括号里照抄那句话里的几个字到十几个字，不要改写。只在确实要接着某句旧话说时才用，别每条都引用。';

/**
 * 一条消息的引用快照文字：表情 =「[表情:名字]」（消息里存的就是这个）、图片 / 搜来的图 =「[图片]」、转账 =「[转账]」、外卖 =「[外卖]」，
 * 其余 = 原文（空白压成一个空格）；最后按码点截到 QUOTE_TEXT_MAX。
 * @param {{content?: string, image?: string, webimg?: any, sticker?: string}} m
 */
export function quoteSnapshotText(m) {
    if (!m) return '';
    if (m.forward) return FORWARD_TOKEN;   // 转发的聊天记录（2026-12-15，phone-forward.js）：content 是空串，引用快照写「[聊天记录]」
    if (m.guess) return GUESS_TOKEN;       // 猜猜看的卡片（2026-12-17）：只写占位，谜底不进快照
    if (typeof m.image === 'string' && m.image) return '[图片]';
    if (m.webimg) return '[图片]';
    const c = String(m.content ?? '');
    if (parseTransfer(c)) return '[转账]';
    if (parseTakeout(c)) return '[外卖]';
    return clip(c.replace(/\s+/g, ' ').trim(), QUOTE_TEXT_MAX);
}

/**
 * 引用的规范化（读入清洗 / 写入前都用）：形状不对 = null（调用方丢掉 quote、消息本身留着）。
 * 只留 id（非空字符串，≤ 200）、role（'user' | 'assistant'）、from（只有 assistant 才可能有；非空字符串 ≤ 200）、text（字符串，非空，按码点截到 80）。
 * 不认识的字段丢掉。
 * @returns {{id: string, role: 'user'|'assistant', from?: string, text: string}|null}
 */
export function normalizeQuote(q) {
    if (!isObj(q)) return null;
    if (!isNonEmptyStr(q.id) || q.id.length > 200) return null;
    if (q.role !== 'user' && q.role !== 'assistant') return null;
    if (typeof q.text !== 'string') return null;
    const text = clip(q.text, QUOTE_TEXT_MAX);
    if (!text.trim()) return null;
    const out = { id: q.id, role: q.role };
    if (q.role === 'assistant' && isNonEmptyStr(q.from) && q.from.length <= 200) out.from = q.from;
    // anon（2026-12-17，群聊匿名）：被引用的那条是匿名期间发的 = 它的代号（快照，引用条上的名字显示它）；没有 = 不写，形状和以前一样
    const ac = cleanAnonCode(q.anon);
    if (ac) out.anon = ac;
    out.text = text;
    return out;
}

/** 从一条消息造出它被引用时的 quote（界面选中引用、角色引用找到原消息都走它）；系统行 / 没有 id = null */
export function quoteOf(m) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || !isNonEmptyStr(m.id)) return null;
    return normalizeQuote({ id: m.id, role: m.role, ...(m.role === 'assistant' && m.from ? { from: m.from } : {}), ...(m.anon ? { anon: m.anon } : {}), text: quoteSnapshotText(m) });
}

/**
 * 发给模型的历史里，带引用的那一条前面加的一小段：「[引用:快照片段]」，和 QUOTE_RULE 教模型输出的格式一致。没有引用 = ''。
 * 快照里的「]」换成全角，免得提前把标记闭上（模型照这个格式抄回来时也不会写坏）。
 */
export function quoteHistoryPrefix(m) {
    const q = normalizeQuote(m?.quote);
    return q ? `[引用:${q.text.replaceAll(']', '］')}]` : '';
}

// 一行开头的引用标记（半角 / 全角括号、中英文冒号都认）；[^\]］】\n]* 不会跨行、不会回溯成灾
const QUOTE_LINE = /^\s*[[［【]\s*引用\s*[:：]([^\]］】\n]*)[\]］】]\s*/;

/**
 * splitReply 用：一行（已经 cleanLine 过）开头是不是引用标记。是 → {frag: 片段（去首尾空白，按码点截到 QUOTE_TEXT_MAX）, rest: 去掉标记后的正文}；不是 = null。
 */
export function parseQuoteMark(line) {
    const m = QUOTE_LINE.exec(String(line ?? ''));
    if (!m) return null;
    return { frag: clip(m[1].trim(), QUOTE_TEXT_MAX), rest: line.slice(m[0].length).trim() };
}

/**
 * 在这个会话里找模型引用的那句话：从新到旧、只看 user / assistant、最多看最近 QUOTE_SCAN_MAX 条，第一条「原文包含这个片段」的（比较时忽略空白差异）。
 * @param {{id: string, role: string, content?: string}[]} messages   这次回复之前的消息（重新生成时调用方先去掉要被换掉的那批）
 * @returns {object|null} 原消息
 */
export function findQuoted(messages, frag) {
    const f = squash(clip(String(frag ?? '').trim(), QUOTE_TEXT_MAX));
    if (!f || !Array.isArray(messages)) return null;
    let seen = 0;
    for (let i = messages.length - 1; i >= 0 && seen < QUOTE_SCAN_MAX; i--) {
        const m = messages[i];
        if (m?.role !== 'user' && m?.role !== 'assistant') continue;
        seen++;
        if (typeof m.content === 'string' && squash(m.content).includes(f)) return m;
    }
    return null;
}

/**
 * 回复切出来的气泡里带 quoteQ（splitReply 认出的片段）的，找到原消息就写上 quote、没找到静默当普通消息；quoteQ 一律去掉。
 * 就地改（这些气泡是刚切出来的新对象）。返回同一个数组。
 */
export function attachQuotes(bubbles, messages) {
    for (const b of bubbles) {
        if (!('quoteQ' in b)) continue;
        const frag = b.quoteQ;
        delete b.quoteQ;
        const q = quoteOf(findQuoted(messages, frag));
        if (q) b.quote = q;
    }
    return bubbles;
}
