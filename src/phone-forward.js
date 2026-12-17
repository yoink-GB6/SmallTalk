// 手机 Chat 的「转发聊天记录」（2026-12-15，多选 → 转发）：纯函数，不碰 DOM、不碰存储，Node 里可测（test/phone-forward.test.mjs）。
// 契约见 types.js「补记：转发聊天记录」。界面（多选、选人、卡片、详情）在 chat-room.js「多选、转发、截图」一节。
//
// 一条转发 = 目标会话里的【一条用户消息】：content 是空串，带 forward = {from, items}。
//   from  = 来源会话当时的显示名（私聊 = 对方显示名，群 = 群名）；
//   items = 选中的那几条，按【原聊天里的先后】（不是勾选的先后），每条 {role: 'user'|'char', name: 当时显示的名字, text: 文字或占位}。
// 为什么存快照、不存「指向原消息的 id」：转发出去的东西就该定格（像微信），原消息之后删了改了，转发卡片不变；
//   而且目标会话的提示词只由目标会话自己的数据决定，不用跨会话去读（提示缓存稳定、恢复备份时也不用换算）。
// 为什么 content 是空串而不是把整段文字塞进 content：那样「编辑」「搜索」「预览」「复制」都会把它当成一段普通文字处理，
//   而它其实是结构化的一组条目；用 forward 字段，各处按「这是一条转发」统一处理（都在下面的函数里），不会漏、也不会各写一份。
//
// 发给模型的文字只由 forwardPromptText 一个函数生成：平时请求、自动请求、「拼装」预览都走 phone-prompt.js historyMessages → 这里，
//   所以三条路径逐字节一致（自动请求的第一条 system 和历史必须和平时一样，提示缓存才命中）。
// 不设条数上限（用户定的），所以这里的每个函数都是对 items 的一次线性扫描，没有排序、没有嵌套循环、没有会回溯的正则。

import { parseTransfer } from './phone-transfer.js';
import { parseTakeout } from './phone-takeout.js';
import { WHOLE_STICKER } from './phone-marks.js';   // 整条恰好是一个 [表情:名字]（同 chat-room.js 用的那条）
import { GUESS_TOKEN } from './phone-guess.js';   // 猜猜看的卡片只转占位（2026-12-17）

/** 一条转发在各处的短形式：会话列表预览、通知、引用快照、群消息事件行、「对方又发了这些」…… */
export const FORWARD_TOKEN = '[聊天记录]';
/** 发给模型的那段文字的开头 / 结尾标记（开头里接「来自：<from>」） */
export const FORWARD_HEAD = '[转发的聊天记录｜来自：';
export const FORWARD_END = '[转发结束]';

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';

/**
 * 一条原消息在转发里的文字：
 *   图片 / 搜来的图 → [图片]；表情 → [表情:名字]（名字取不到就 [表情]）；转账 → [转账 ¥金额]；外卖 → [外卖]；
 *   被转发的转发卡片本身 → [聊天记录]；其余（文字气泡）= 原文——带引用的只取正文，引用块不带（引用快照在 m.quote 上，content 里本来就没有）。
 * 为什么图片只给占位：图不跟着转发走（目标会话里也不会把图发给模型），只告诉对方「这里有一张图」。
 * @param {{content?: string, image?: string, webimg?: any, sticker?: string, forward?: any}} m
 * @param {{stickerName?: (m: object) => string|null}} [o]   stickerName：界面按表情库查到的【现在】的名字（表情改过名时用新名字）；不给 = 从 content 里认
 * @returns {string}
 */
export function forwardItemText(m, { stickerName = null } = {}) {
    if (!m) return '';
    if (normalizeForward(m.forward)) return FORWARD_TOKEN;
    if (m.guess) return GUESS_TOKEN;   // 猜猜看的卡片（2026-12-17）：只转占位，谜底不跟着走
    if ((isStr(m.image) && m.image) || m.webimg) return '[图片]';
    const c = isStr(m.content) ? m.content : '';
    const tr = parseTransfer(c);
    if (tr) return `[转账 ¥${tr.text}]`;
    if (parseTakeout(c)) return '[外卖]';
    const whole = WHOLE_STICKER.exec(c);
    if (m.sticker || whole) {
        const name = (stickerName ? stickerName(m) : null) || whole?.[1] || '';
        return name ? `[表情:${name}]` : '[表情]';
    }
    return c;
}

/**
 * 从一个会话里选中的消息建转发的快照。
 * @param {object[]} messages   来源会话的消息（数组顺序就是时间先后，会话里的 at 是单调的）
 * @param {Iterable<string>} ids  选中的消息 id（勾选的先后无所谓：按 messages 的顺序取）
 * @param {{from: string, nameOf: (m: object) => string, stickerName?: (m: object) => string|null}} o
 *   from：来源会话现在的显示名；nameOf：一条消息现在显示的说话人名字（界面算，和聊天室 / 引用条里一样）
 * @returns {{from: string, items: {role: 'user'|'char', name: string, text: string}[]}|null}   一条能转的都没有 = null
 */
export function buildForward(messages, ids, { from, nameOf, stickerName = null }) {
    const want = new Set(ids);
    const items = [];
    for (const m of Array.isArray(messages) ? messages : []) {
        if (!m || !want.has(m.id)) continue;
        if (m.role !== 'user' && m.role !== 'assistant') continue;   // 日期条不是消息；通知条（system）不能选，这里再挡一次
        items.push({ role: m.role === 'user' ? 'user' : 'char', name: String(nameOf(m) ?? ''), text: forwardItemText(m, { stickerName }) });
    }
    return items.length ? { from: String(from ?? ''), items } : null;
}

/**
 * 读入 / 写入前的清洗：形状对 = 只留认识的字段的一份新对象；形状不对 = null（调用方丢掉 forward 这个字段、消息本身留着，会话照常打开）。
 * 形状：from 是字符串；items 是非空数组，每个成员是对象，role 是 'user' 或 'char'，name、text 都是字符串。任何一项不对 = 整个不认（不去猜坏数据的意思）。
 */
export function normalizeForward(f) {
    if (!isObj(f) || !isStr(f.from) || !Array.isArray(f.items) || !f.items.length) return null;
    const items = [];
    for (const it of f.items) {
        if (!isObj(it) || (it.role !== 'user' && it.role !== 'char') || !isStr(it.name) || !isStr(it.text)) return null;
        items.push({ role: it.role, name: it.name, text: it.text });
    }
    return { from: f.from, items };
}

/** 一行化：多行的文字（一个气泡里有换行）在「名字：内容」里压成一行，换行处换成一个空格。按行切再拼，线性，不用会回溯的正则。
 *  （Unicode 的行分隔符 U+2028 / U+2029 也算换行：LINE_BREAKS 用 \\u 转义写在字符串里再建正则，免得源码里出现这两个看不见的字符） */
const LINE_BREAKS = new RegExp('\\r\\n|[\\r\\n\\u2028\\u2029]');
const oneLine = s => String(s ?? '').split(LINE_BREAKS).map(x => x.trim()).filter(Boolean).join(' ');
/** 开头标记里的 from：压成一行，「]」换成全角，免得提前把标记闭上 */
const headFrom = s => oneLine(s).replaceAll(']', '］');

/**
 * 发给模型的文字（历史里这条用户消息的内容）。【平时请求、自动请求、「拼装」预览都只走这一个函数】：
 *   [转发的聊天记录｜来自：<from>]
 *   <name>：<text>
 *   ……
 *   [转发结束]
 * 每个条目一行（条目里的换行压成空格）。不教模型自己转发、也不解析模型回复里类似的标记（它只是用户发出去的一种消息）。
 * forward 坏了 = ''（调用方退回原文 content）。
 */
export function forwardPromptText(fwd) {
    const f = normalizeForward(fwd);
    if (!f) return '';
    const lines = [`${FORWARD_HEAD}${headFrom(f.from)}]`];
    for (const it of f.items) lines.push(`${oneLine(it.name)}：${oneLine(it.text)}`);
    lines.push(FORWARD_END);
    return lines.join('\n');
}

/** 卡片标题：「<from> 的聊天记录」（from 空 = 「聊天记录」） */
export function forwardTitle(fwd) {
    const f = normalizeForward(fwd);
    const from = f ? oneLine(f.from) : '';
    return from ? `${from} 的聊天记录` : '聊天记录';
}

/** 卡片上预览的前 n 行「名字：内容」（每行一行化；只看前 n 条，不扫整个列表） */
export function forwardPreviewLines(fwd, n = 3) {
    const f = normalizeForward(fwd);
    if (!f) return [];
    return f.items.slice(0, n).map(it => `${oneLine(it.name)}：${oneLine(it.text)}`);
}

/** 菜单「复制」：标题一行 + 全部条目的纯文字（每条一行「名字：内容」） */
export function forwardCopyText(fwd) {
    const f = normalizeForward(fwd);
    if (!f) return '';
    return [forwardTitle(f), ...f.items.map(it => `${oneLine(it.name)}：${oneLine(it.text)}`)].join('\n');
}

/** 聊天搜索（phone-find.js searchableText）用：来源 + 每条的名字和内容，空格连起来（线性） */
export function forwardSearchText(fwd) {
    const f = normalizeForward(fwd);
    if (!f) return '';
    return [f.from, ...f.items.map(it => `${it.name}：${it.text}`)].join(' ');
}

/** Me →「收藏」里这一条的文字：「[聊天记录] <from> 的聊天记录」 */
export function forwardFavText(fwd) {
    return `${FORWARD_TOKEN} ${forwardTitle(fwd)}`;
}
