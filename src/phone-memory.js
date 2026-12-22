// 手机聊天记忆（2026-12-20，types.js「补记：手机聊天记忆」）：只记条目——「谁 + 做了 / 说了什么」一行一条，不要表格、不要整段摘要（用户定的形状）。
// 纯逻辑，Node 里可测（test/phone-memory.test.mjs）。不碰 DOM / 存储；读写在 ui/phone/phone-store.js，整理请求在 ui/phone/phone-memory-run.js。
//
// ── 数据 ──
//   会话上可选的 PhoneSession.mem = {items: [{id, at, text, by?: 'me'}], upto?, uptoAt?}（没有条目、也没整理过 = 不写字段）
//     items：条目（text 一行、≤ MEM_TEXT_MAX 字；at = 记的是哪天的事（那批消息最后一条的时间，毫秒；手写的 = 写的那一刻）；by: 'me' = 用户手写 / 手改过的，模型整理时不动、修剪时最后去）
//     upto：已经整理到哪条消息（消息 id）；uptoAt：那条消息的时间。那条消息后来被删了（删气泡、重说换掉）就按 uptoAt 认：
//       只有比它新的消息才算「还没整理」——绝不因为找不到 upto 就把整段聊天当成新的重发一大批。（清空聊天记录时整个 mem 连条目一起去掉，见 phone-store.js clearSessionMessages）
//   手机的全局设置 PhoneRecord.memory = {on?: true, every?, pick?, max?, merge?: false, since?}（默认值不写；全默认 = 不写字段）
//     on 总开关（默认关）；every 每攒多少条新消息整理一次（默认 100，20–300）；pick 每次最多记几条（默认 3，1–20）；
//     max 每个会话最多留几条（默认 100；0 = 不限，要明写，因为「不写」= 默认 100）；
//     merge 满了怎么办（默认开，只在关掉时写 false）：开 = 不删，整理完再发一次请求把最早的 30 条合并（下面「满了合并最早的」）；关 = 超出时去掉最旧的，用户手写的最后去——真删；
//     since = 打开开关的那一刻（毫秒，只在开着时写）：比它早的消息永远不算「还没整理」。打开时还会先把每个已有会话的 upto 定在它现在的末尾（phone-store.js setMemorySettings），
//       两道一起保证刚打开开关不回填历史、关了再开也不补关着那段。
//
// ── 花钱的规矩（这是自动花额度的请求；执行在 phone-memory-run.js，这里只给它算）──
//   时机只有一个：用户亲手发的一次请求成功、回复写完之后看一眼这个会话；够 every 条才发【一次】，先把 upto 推到这批末尾并落盘，再发；
//   失败 / 解析不出 = 这批就算了，不重试、不回退。积压很多时只取最近的 2×every 条（memoryPlan）。
//   合并请求（2026-12-22）只跟在一次成功写完条目的整理后面、最多一次：没有自己的时机，所以次数不会超过整理的次数。

import { stripThinking } from './reasoning.js';

/** 一条最多几个字（按码点） */
export const MEM_TEXT_MAX = 100;
// 默认值 2026-12-22 用户改的：60 → 100、5 → 3、不限 → 100（原来一天能记十多条，太频繁）
export const MEM_EVERY_DEFAULT = 100, MEM_EVERY_MIN = 20, MEM_EVERY_MAX = 300;
export const MEM_PICK_DEFAULT = 3, MEM_PICK_MIN = 1, MEM_PICK_MAX = 20;
/** 「每个会话最多保留」：默认、能填的最大值；0 = 不限（存成 max: 0；界面上空着 = 0） */
export const MEM_MAX_DEFAULT = 100, MEM_MAX_MAX = 1000;
/** 满了合并最早的：一次最多拿几条模型记的去合并、合并成最多几条、不足几条就不合并 */
export const MEM_MERGE_TAKE = 30, MEM_MERGE_INTO = 10, MEM_MERGE_MIN = 10;
/** 读入时一个会话最多认多少条（防手改的数据把页面 / 请求撑爆；满了合并 / 修剪，一般到不了这里） */
export const MEM_ITEMS_HARD = 1000;
/** 模型说「没有值得记的」的那句 */
export const MEM_NONE = '[无]';
/**
 * 整理请求的 max_tokens = pick × MEM_ITEM_TOKENS + MEM_THINK_ROOM：每条一行短句用不了 80，余下的给会先思考的模型（同 RP 外置记忆的 THINK_ROOM 4000）。
 * 留得不够时思考写到一半被截断，stripThinking 之后是空的 = 这批就没记上（不重试），所以宁可给宽。
 */
export const MEM_ITEM_TOKENS = 80, MEM_THINK_ROOM = 4000;
/** 转写里每条消息最多几个字（2×every 最多 600 条；一条超长的转发 / 粘贴不该把整个请求撑大） */
export const MEM_LINE_MAX = 300;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)));
const num = v => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);

// ───────────────────────────── 设置（PhoneRecord.memory） ─────────────────────────────

/**
 * PhoneRecord.memory 的规范化：默认值不写；超范围的夹回去；since 只在 on 时留；什么都没有 = null（不写字段）。
 * max：0 = 不限，照写；正数夹到 1–1000；没有 / 负数 / 坏值 = 不写（= 默认 100）。merge：只认 false（其余 = 默认开，不写）。
 * @returns {{on?: true, every?: number, pick?: number, max?: number, merge?: false, since?: number}|null}
 */
export function normalizeMemorySettings(v) {
    if (!isObj(v)) return null;
    const out = {};
    if (v.on === true) out.on = true;
    const ev = num(v.every);
    if (Number.isFinite(ev)) { const n = clampInt(ev, MEM_EVERY_MIN, MEM_EVERY_MAX); if (n !== MEM_EVERY_DEFAULT) out.every = n; }
    const pk = num(v.pick);
    if (Number.isFinite(pk)) { const n = clampInt(pk, MEM_PICK_MIN, MEM_PICK_MAX); if (n !== MEM_PICK_DEFAULT) out.pick = n; }
    const mx = num(v.max);
    if (Number.isFinite(mx) && mx >= 0) { const n = clampInt(mx, 0, MEM_MAX_MAX); if (n !== MEM_MAX_DEFAULT) out.max = n; }
    if (v.merge === false) out.merge = false;
    if (out.on && typeof v.since === 'number' && Number.isFinite(v.since) && v.since > 0) out.since = Math.round(v.since);
    return Object.keys(out).length ? out : null;
}

/**
 * 现在生效的设置（缺的补默认）。max：不限（存的是 0）在这里给 null。
 * @param {Object|null} record   PhoneRecord
 * @returns {{on: boolean, every: number, pick: number, max: number|null, merge: boolean, since: number}}
 */
export function memorySettings(record) {
    const s = normalizeMemorySettings(record?.memory) ?? {};
    return { on: s.on === true, every: s.every ?? MEM_EVERY_DEFAULT, pick: s.pick ?? MEM_PICK_DEFAULT, max: (s.max ?? MEM_MAX_DEFAULT) || null, merge: s.merge !== false, since: s.since ?? 0 };
}

/** 写入时按几条修剪（真删）：「满了合并」开着 = 任何地方都不删（null）；关着 = max。写条目的地方都用它，别直接拿 max */
export const memoryTrimMax = settings => (settings.merge ? null : settings.max);

// ───────────────────────────── 会话上的条目（PhoneSession.mem） ─────────────────────────────

/** 一条的文字：换行和连续空白压成一个空格、去首尾空白、最长 MEM_TEXT_MAX 字（按码点，emoji 不切开）。不是字符串 / 空 = '' */
export function cleanMemText(v) {
    if (typeof v !== 'string') return '';
    return Array.from(v.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, MEM_TEXT_MAX).join('').trim();
}

/**
 * PhoneSession.mem 的规范化（phone-data.js normalizeSession 调）：坏形状丢掉、不抛错。
 *   items：不是对象 / 文字清洗后为空的丢掉；id 缺或重复补确定的 'mi-<下标>'（同样的输入永远同样的输出）；at 不是有限非负数 = 0（= 不知道哪天，显示时不写日期）；
 *     by 只认 'me'；超过 MEM_ITEMS_HARD 条留最新的。
 *   upto：非空字符串（≤ 200）；uptoAt：有限数。没有 upto 时 uptoAt 也不留。
 *   一条条目都没有、也没有 upto = null（不写字段）。
 * @returns {{items: Object[], upto?: string, uptoAt?: number}|null}
 */
export function normalizeSessionMemory(v) {
    if (!isObj(v)) return null;
    const items = [], ids = new Set();
    (Array.isArray(v.items) ? v.items : []).forEach((it, k) => {
        if (!isObj(it)) return;
        const text = cleanMemText(it.text);
        if (!text) return;
        let id = isNonEmptyStr(it.id) && it.id.length <= 64 && !ids.has(it.id) ? it.id : '';
        if (!id) { id = `mi-${k}`; let n = 2; while (ids.has(id)) id = `mi-${k}-${n++}`; }
        ids.add(id);
        const e = { id, at: typeof it.at === 'number' && Number.isFinite(it.at) && it.at >= 0 ? it.at : 0, text };
        if (it.by === 'me') e.by = 'me';
        items.push(e);
    });
    const out = { items: items.length > MEM_ITEMS_HARD ? items.slice(-MEM_ITEMS_HARD) : items };
    if (isNonEmptyStr(v.upto) && v.upto.length <= 200) {
        out.upto = v.upto;
        if (typeof v.uptoAt === 'number' && Number.isFinite(v.uptoAt)) out.uptoAt = v.uptoAt;
    }
    return out.items.length || out.upto ? out : null;
}

/**
 * 超过 max 时修剪（真删）：先去最旧的模型记的，还不够再去最旧的手写的；留下的保持原顺序。max 空 = 原样。
 * @param {Object[]} items
 * @param {number|null} max
 */
export function trimMemoryItems(items, max) {
    if (!max || items.length <= max) return items;
    let drop = items.length - max;
    const gone = new Set();
    for (const pass of [it => it.by !== 'me', it => it.by === 'me']) {
        for (const it of items) { if (!drop) break; if (pass(it) && !gone.has(it.id)) { gone.add(it.id); drop--; } }
    }
    return items.filter(it => !gone.has(it.id));
}

/** 判重用的样子：去掉空白和常见标点（「阿明说想吃火锅。」和「阿明说想吃火锅」算一条） */
const dupKey = t => t.replace(/[\s，。,.!！?？、；;：:「」『』“”"'‘’（）()…~～-]/g, '');

/**
 * 整理请求的结果并进条目：和已有的（意思相同的算不了，只认去掉标点后逐字相同）重复的跳过，其余接在后面，再按 max 修剪。
 * @param {Object|null} mem   现在的 PhoneSession.mem（规范化过）
 * @param {string[]} texts   parseMemoryReply 的结果
 * @param {{at: number, newId: () => string, max?: number|null}} o
 * @returns {Object|null} 新的 mem（没有可加的 = 原对象）
 */
export function addMemoryItems(mem, texts, { at, newId, max = null }) {
    const items = mem?.items ?? [];
    const seen = new Set(items.map(it => dupKey(it.text)));
    const add = [];
    for (const t0 of Array.isArray(texts) ? texts : []) {
        const text = cleanMemText(t0);
        const k = dupKey(text);
        if (!text || !k || seen.has(k)) continue;
        seen.add(k);
        add.push({ id: newId(), at: Number.isFinite(at) && at >= 0 ? at : 0, text });
    }
    if (!add.length) return mem;
    return { ...(mem ?? {}), items: trimMemoryItems([...items, ...add], max) };
}

/** 按日期从早到晚排（稳定：同一天的保持原来的先后；没有日期的 at = 0 排在最前）。修剪按数组顺序认「最旧」，所以用户改了日期后要重排 */
const byDate = items => items.map((it, i) => [it, i]).sort((a, b) => (a[0].at - b[0].at) || (a[1] - b[1])).map(x => x[0]);

/** 用户手写一条（by: 'me'；at = 用户指定的那天，毫秒）。文字清洗后为空 = 原对象 */
export function addMyMemoryItem(mem, text, { at, newId, max = null }) {
    const t = cleanMemText(text);
    if (!t) return mem;
    return { ...(mem ?? {}), items: trimMemoryItems(byDate([...(mem?.items ?? []), { id: newId(), at, text: t, by: 'me' }]), max) };
}

/**
 * 用户改一条：文字换掉、标 by: 'me'；at 给了（毫秒）就连日期一起改，不给 = 日期不动。
 * 找不到 / 清洗后为空 / 文字日期都没变 = 原对象（删一条走 deleteMemoryItem）
 */
export function editMemoryItem(mem, id, text, at) {
    const t = cleanMemText(text);
    const k = (mem?.items ?? []).findIndex(it => it.id === id);
    if (k < 0 || !t) return mem;
    const old = mem.items[k];
    const newAt = Number.isFinite(at) && at >= 0 ? at : old.at;
    if (old.text === t && old.by === 'me' && old.at === newAt) return mem;
    const items = mem.items.slice();
    items[k] = { ...old, at: newAt, text: t, by: 'me' };
    return { ...mem, items: newAt === old.at ? items : byDate(items) };
}

/** 删一条。找不到 = 原对象；删完一条都不剩、也没有 upto = null（不写字段） */
export function deleteMemoryItem(mem, id) {
    if (!mem?.items?.some(it => it.id === id)) return mem;
    const items = mem.items.filter(it => it.id !== id);
    return items.length || mem.upto ? { ...mem, items } : null;
}

/** 整理之前把 upto 推到这批末尾（先落盘再花钱）。已经是这条 = 原对象 */
export function withMemoryUpto(mem, upto, uptoAt) {
    if (mem?.upto === upto && mem?.uptoAt === uptoAt) return mem;
    return { ...(mem ?? { items: [] }), items: mem?.items ?? [], upto, uptoAt };
}

// ───────────────────────────── 该不该整理（纯判断，不花钱） ─────────────────────────────

/** 算「新消息」的：用户和对方的消息（通知条、拍一拍、扣款这类 system 行不算） */
const countable = m => m && (m.role === 'user' || m.role === 'assistant');

/**
 * 「还没整理」的消息：upto 那条之后的；upto 那条找不到（被删了）就按 uptoAt，只算比它新的；没整理过（没有 upto）= 全部。
 * 再去掉比 since（打开开关的那一刻）早的（不回填历史）。只数用户和对方的消息。
 * @param {Object} session
 * @param {{since?: number}} settings
 */
export function pendingMemoryMessages(session, settings) {
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    const mem = session?.mem;
    let list;
    if (isNonEmptyStr(mem?.upto)) {
        const k = msgs.findIndex(m => m.id === mem.upto);
        if (k >= 0) list = msgs.slice(k + 1);
        else {
            // 那条被删了：按它的时间认。连时间都没有（只可能是手改坏的数据）= 当作都整理过了，等以后的消息
            const t = Number.isFinite(mem.uptoAt) ? mem.uptoAt : Infinity;
            list = msgs.filter(m => m.at > t);
        }
    } else list = msgs;
    const since = settings?.since > 0 ? settings.since : 0;
    return list.filter(m => countable(m) && (!since || m.at > since));
}

/**
 * 这一次要不要整理、整理哪一批：没开 / 不够 every 条 = null；够了 = 最近的 min(积压, 2×every) 条，upto 推到它们的最后一条。
 * 积压很多（比如刚导入了一大段）也只发一次，upto 直接推到末尾（前面的不回填）。
 * @returns {{batch: Object[], upto: string, uptoAt: number}|null}
 */
export function memoryPlan(session, settings) {
    if (!settings?.on) return null;
    const pend = pendingMemoryMessages(session, settings);
    const every = settings.every ?? MEM_EVERY_DEFAULT;
    if (pend.length < every) return null;
    const batch = pend.slice(-Math.min(pend.length, 2 * every));
    const last = batch[batch.length - 1];
    return { batch, upto: last.id, uptoAt: last.at };
}

// ───────────────────────────── 整理请求 ─────────────────────────────

/** 整理请求的 max_tokens */
export const memoryMaxTokens = pick => clampInt(pick ?? MEM_PICK_DEFAULT, MEM_PICK_MIN, MEM_PICK_MAX) * MEM_ITEM_TOKENS + MEM_THINK_ROOM;

/** 请求里交代「谁和谁」的那一句（整理、合并共用）。group：群的称呼（可以是 ''），私聊 = null */
const whoLine = ({ userName, charName, group }) => (group === null ? `聊天的双方：${userName}（用户）和${charName}。` : `群聊${group ? `「${group}」` : ''}，成员：${charName}；用户是${userName}。`);

/**
 * 整理请求的两条消息（不带固定规则、不带预设条目、不带角色卡正文：这是整理，不是聊天）。
 * @param {{items: Object[], transcript: string, pick: number, userName: string, charName: string, group?: string|null, anon?: boolean}} o
 *   transcript：phone-prompt.js memoryTranscriptText 的结果（一条消息一行「名字：内容」，和发给聊天模型的历史同一套转写）；
 *   group：群聊时 = 群的称呼（可以是 ''），私聊 = null；anon：这批里有匿名期间的消息（发言人只有代号）
 * @returns {{role: string, content: string}[]}
 */
export function memoryRequestMessages({ items, transcript, pick, userName, charName, group = null, anon = false }) {
    const n = clampInt(pick ?? MEM_PICK_DEFAULT, MEM_PICK_MIN, MEM_PICK_MAX);
    const sys = [
        '你在帮一段手机聊天整理「记忆」：从下面这段聊天里挑出以后还值得记得的事，写成条目。',
        '要求：',
        '- 每条一行，是「谁 + 做了 / 说了什么」的短句，写具体的人和事（名字、东西、地方、约好的事、喜好、发生了什么），不写感想、不写评价、不写总结。',
        `- 每条不超过 ${MEM_TEXT_MAX} 字。最多 ${n} 条，宁缺毋滥；只记这段聊天里新出现的事。`,
        '- 「已经记得的事」里已经有的（意思相同的也算）不要再写。',
        ...(anon ? ['- 有的发言人只有代号（匿名），照代号写，不要猜代号背后是谁。'] : []),
        `- 没有值得记的，就只回 ${MEM_NONE}。`,
        '- 只输出条目本身：不要编号、不要标题、不要别的话。',
    ].join('\n');
    const who = whoLine({ userName, charName, group });
    const known = (items ?? []).length ? items.map(it => `- ${it.text}`).join('\n') : '（还没有）';
    const user = `${who}\n\n已经记得的事：\n${known}\n\n这段聊天：\n${transcript}`;
    return [{ role: 'system', content: sys }, { role: 'user', content: user }];
}

/** 行首的列表符号 / 序号：- • * · 、1. 1、 1) （1） ① 这类（序号后面必须紧跟分隔符：「2025年…」「3个人…」不会被当序号吃掉） */
const BULLET = /^(?:[-–—•*·●○▪]+\s*|\d{1,3}\s*[.、)）:：]\s*|[（(]\d{1,3}[)）]\s*|[①-⑳]\s*)/;
const isNone = t => /^[\[［【(（]?\s*无\s*[\]］】)）]?[。.]?$/.test(t) || t === '没有' || t === '无。';

/**
 * 整理请求的输出 → 条目文字：开头的思考去掉（reasoning.js stripThinking，同手机聊天）；一行一条，去掉行首的 - • 序号；
 * [无] / 空行跳过；每条过 cleanMemText；同一次里重复的只留一条；超过 pick 条的丢掉。
 * @returns {string[]}
 */
export function parseMemoryReply(text, pick) {
    const n = clampInt(pick ?? MEM_PICK_DEFAULT, MEM_PICK_MIN, MEM_PICK_MAX);
    const body = stripThinking(String(text ?? ''));
    const out = [], seen = new Set();
    for (const raw of body.split(/\r?\n/)) {
        // 只去开头那一个符号 / 序号（「1. 2025年…」里的年份不动）
        const t = cleanMemText(raw.trim().replace(BULLET, ''));
        if (!t || isNone(t) || /^已经记得的事|^这段聊天|^条目[:：]?$/.test(t)) continue;
        const k = dupKey(t);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(t);
        if (out.length >= n) break;
    }
    return out;
}

/** 条目上的日期：「12-20」（本地日期；at 是 0 = 不知道哪天，不写） */
const mdOf = at => { if (!(at > 0)) return ''; const d = new Date(at); return `${d.getMonth() + 1}-${d.getDate()}`; };

// ───────────────────────────── 满了合并最早的（2026-12-22，types.js「补记：手机聊天记忆满了合并」） ─────────────────────────────

/**
 * 要不要合并、合并哪些（纯判断，不花钱）：开着 + 「满了合并」开着 + 有上限 + 条目总数（手写的也算）≥ 上限 → 按日期最早的 MEM_MERGE_TAKE 条【模型记的】。
 * 用户手写 / 改过的（by: 'me'）不拿去合并。模型记的不足 MEM_MERGE_MIN 条 = 不合并（省不出多少，白花一次请求）。
 * @returns {Object[]|null} 要合并的条目（从早到晚）；不合并 = null
 */
export function memoryMergePlan(mem, settings) {
    if (!settings?.on || !settings.merge || !settings.max) return null;
    const items = mem?.items ?? [];
    if (items.length < settings.max) return null;
    const picked = byDate(items.filter(it => it.by !== 'me')).slice(0, MEM_MERGE_TAKE);
    return picked.length < MEM_MERGE_MIN ? null : picked;
}

/**
 * 合并请求的两条消息（和整理请求一样：不带固定规则、预设条目、角色卡正文）。
 * 要求的条数 = min(10, 被合并的条数 − 1)：不比原来少的结果会作废，所以拿来的只有 10 条时就别让模型以为写 10 条也行。
 * @param {{picked: Object[], userName: string, charName: string, group?: string|null, withDate?: boolean}} o   withDate：同 chatMemoryNote（会话不跟随现实时间 = 不写日期）
 */
export function memoryMergeMessages({ picked, userName, charName, group = null, withDate = true }) {
    const n = Math.min(MEM_MERGE_INTO, picked.length - 1);
    const sys = [
        `你在帮一段手机聊天合并「记忆」：下面是最早记下的 ${picked.length} 条，把它们合并成更少的几条。`,
        '要求：',
        `- 合并成最多 ${n} 条，每条一行，不超过 ${MEM_TEXT_MAX} 字。`,
        '- 同一个人、同一件事的并成一条；只保留以后还用得上的事，过时的、琐碎的可以不要。',
        '- 只能用下面条目里有的内容，不许编造、不要猜。',
        '- 仍然是「谁 + 做了 / 说了什么」的短句，写具体的人和事，不写感想、不写评价。',
        '- 行首不要写日期；日期本身要紧时写进句子里。',
        '- 只输出合并后的条目：不要编号、不要标题、不要解释。',
    ].join('\n');
    const list = picked.map(it => { const d = withDate ? mdOf(it.at) : ''; return `- ${d ? `${d} ` : ''}${it.text}`; }).join('\n');
    return [{ role: 'system', content: sys }, { role: 'user', content: `${whoLine({ userName, charName, group })}\n\n要合并的条目（从早到晚）：\n${list}` }];
}

/**
 * 合并请求的输出 → 条目文字；不能用 = null（调用方什么都不改、不重试）。
 * 切行 / 去思考 / 去序号照用 parseMemoryReply（上限给 MEM_PICK_MAX，好认出「写多了」）；冒号结尾的行当标题丢掉；照抄在行首的日期去掉（条目自己有 at，留着会显示两遍）。
 * 条数必须是 1–MEM_MERGE_INTO 而且比被合并的少：写多了不截断——截掉的就是丢掉的记忆。
 * @returns {string[]|null}
 */
export function parseMergeReply(text, picked) {
    const dates = new Set(picked.map(it => mdOf(it.at)).filter(Boolean));
    const out = parseMemoryReply(text, MEM_PICK_MAX)
        .filter(t => !/[:：]$/.test(t))
        .map(t => { const m = /^(\d{1,2}-\d{1,2})\s+(.+)$/.exec(t); return m && dates.has(m[1]) ? m[2] : t; });
    return out.length >= 1 && out.length <= MEM_MERGE_INTO && out.length < picked.length ? out : null;
}

/**
 * 用合并结果替换那一批。请求在途时用户可能删改过条目、清空过聊天：picked 里只要有一条不在了 / 文字日期变了 / 成了手写的，就整个作废（返回原对象 = 不写）。
 * 新条目放在那批第一条的位置，at = 那批里最晚的一条（不带 by），再按日期稳定排一次：比它们早的手写条目仍在前面，剩下的都在后面。
 * @param {Object|null} mem
 * @param {Object[]} picked   memoryMergePlan 的结果
 * @param {string[]} texts    parseMergeReply 的结果
 * @param {{newId: () => string}} o
 */
export function mergeMemoryItems(mem, picked, texts, { newId }) {
    const items = mem?.items ?? [];
    const byId = new Map(items.map(it => [it.id, it]));
    const same = p => { const it = byId.get(p.id); return it && it.by !== 'me' && it.text === p.text && it.at === p.at; };
    if (!picked.length || !texts.length || texts.length >= picked.length || !picked.every(same)) return mem;
    const gone = new Set(picked.map(p => p.id));
    const at = Math.max(...picked.map(p => p.at));
    const merged = texts.map(text => ({ id: newId(), at, text }));
    const first = items.findIndex(it => gone.has(it.id));
    const rest = part => part.filter(it => !gone.has(it.id));
    return { ...mem, items: byDate([...rest(items.slice(0, first)), ...merged, ...rest(items.slice(first))]) };
}

// ───────────────────────────── 用：带进聊天请求 ─────────────────────────────

/**
 * 聊天请求里那一段（buildPhonePrompt args.chatMemory；放在最后一条 system 里、关联存档的记忆旁边，不进第一条 system）：
 *   「你记得的事：」+ 每条一行「M-D 文字」。withDate = false（这个会话的预设不跟随现实时间）时不写日期。没有条目 = ''（= 不带，请求逐字节不变）。
 * @param {Object[]} items
 * @param {{withDate?: boolean}} [o]
 */
export function chatMemoryNote(items, { withDate = true } = {}) {
    const list = Array.isArray(items) ? items.filter(it => it && cleanMemText(it.text)) : [];
    if (!list.length) return '';
    return '你记得的事：\n' + list.map(it => { const d = withDate ? mdOf(it.at) : ''; return d ? `${d} ${it.text}` : it.text; }).join('\n');
}
