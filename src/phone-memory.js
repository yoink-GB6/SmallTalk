// 手机聊天记忆（2026-12-20，types.js「补记：手机聊天记忆」）：只记条目——「谁 + 做了 / 说了什么」一行一条，不要表格、不要整段摘要（用户定的形状）。
// 纯逻辑，Node 里可测（test/phone-memory.test.mjs）。不碰 DOM / 存储；读写在 ui/phone/phone-store.js，整理请求在 ui/phone/phone-memory-run.js。
//
// ── 数据 ──
//   会话上可选的 PhoneSession.mem = {items: [{id, at, text, by?: 'me'}], upto?, uptoAt?}（没有条目、也没整理过 = 不写字段）
//     items：条目（text 一行、≤ MEM_TEXT_MAX 字；at = 记的是哪天的事（那批消息最后一条的时间，毫秒；手写的 = 写的那一刻）；by: 'me' = 用户手写 / 手改过的，模型整理时不动、修剪时最后去）
//     upto：已经整理到哪条消息（消息 id）；uptoAt：那条消息的时间。那条消息后来被删了（删气泡、重说换掉）就按 uptoAt 认：
//       只有比它新的消息才算「还没整理」——绝不因为找不到 upto 就把整段聊天当成新的重发一大批。（清空聊天记录时整个 mem 连条目一起去掉，见 phone-store.js clearSessionMessages）
//   手机的全局设置 PhoneRecord.memory = {on?: true, every?, pick?, max?, merge?: false, mergeTake?, since?}（默认值不写；全默认 = 不写字段）
//     on 总开关（默认关）；every 每攒多少条新消息整理一次（默认 100，20–300）；pick 每次最多记几条（默认 3，1–20）；
//     max 每个会话最多留几条（默认 100；0 = 不限，要明写，因为「不写」= 默认 100）；
//     merge 满了怎么办（默认开，只在关掉时写 false）：开 = 不删，整理完再发一次请求把最早的几条合并（下面「满了合并最早的」）；关 = 超出时去掉最旧的，用户手写的最后去——真删；
//     mergeTake 一次合并最早的几条（默认 50，10–500，而且要比 max 小）；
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
/** 满了合并最早的：一次拿几条模型记的去合并（用户 2026-12-22 定的默认：满 100 合并前 50）。下限 10：再少省不出几条，白花一次请求 */
export const MEM_MERGE_TAKE_DEFAULT = 50, MEM_MERGE_TAKE_MIN = 10, MEM_MERGE_TAKE_MAX = 500;
/**
 * n 条要合并成几条：最多三分之一（50 → 17），最少六分之一（50 → 9）。
 * 最少是防丢记忆的：几十条「合」成一两行，多半不是合并，而是模型拒答、或中转站把报错当正文回了。
 */
export const mergeBounds = n => ({ min: Math.ceil(n / 6), max: Math.min(Math.ceil(n / 3), n - 1) });
/** 读入时一个会话最多认多少条（防手改的数据把页面 / 请求撑爆；满了合并 / 修剪，一般到不了这里） */
export const MEM_ITEMS_HARD = 1000;
/** 模型说「没有值得记的」的那句 */
export const MEM_NONE = '[无]';
/**
 * 整理请求的 max_tokens = pick × MEM_ITEM_TOKENS + MEM_THINK_ROOM：每条一行短句用不了 80，余下的给会先思考的模型（同 RP 外置记忆的 THINK_ROOM 4000）。
 * 留得不够时思考写到一半被截断，stripThinking 之后是空的 = 这批就没记上（不重试），所以宁可给宽。
 */
export const MEM_ITEM_TOKENS = 80, MEM_THINK_ROOM = 4000;
/** 合并请求 max_tokens 的封顶：一次合并几百条时按条数算会到一万多，不少模型的输出上限是 8192，填超了直接报错 */
export const MEM_MERGE_TOKENS_MAX = 8000;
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
 * mergeTake：夹到 10–500，再夹到 max − 1 以内（一次就把全部条目合掉没有意义）；max 不限 / 小到夹不下（< 11）时本来就不合并，值照留。
 * @returns {{on?: true, every?: number, pick?: number, max?: number, merge?: false, mergeTake?: number, since?: number}|null}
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
    const tk = num(v.mergeTake);
    if (Number.isFinite(tk)) { const n = takeUnder(clampInt(tk, MEM_MERGE_TAKE_MIN, MEM_MERGE_TAKE_MAX), out.max ?? MEM_MAX_DEFAULT); if (n !== MEM_MERGE_TAKE_DEFAULT) out.mergeTake = n; }
    if (out.on && typeof v.since === 'number' && Number.isFinite(v.since) && v.since > 0) out.since = Math.round(v.since);
    return Object.keys(out).length ? out : null;
}

/** 这个上限下能不能合并：有上限，而且「比上限小、又不少于 10 条」放得下（max ≥ 11） */
export const canMergeAt = max => !!max && max > MEM_MERGE_TAKE_MIN;
/** 一次合并几条夹到比上限小；上限不限 / 太小（canMergeAt 为假）= 原样 */
const takeUnder = (take, max) => (canMergeAt(max) ? Math.min(take, max - 1) : take);

/**
 * 现在生效的设置（缺的补默认）。max：不限（存的是 0）在这里给 null。
 * mergeTake 没写 = 默认 50，也夹到比 max 小（上限改成 40 的人 = 39，不用自己再改一处；存储里仍不写）。
 * @param {Object|null} record   PhoneRecord
 * @returns {{on: boolean, every: number, pick: number, max: number|null, merge: boolean, mergeTake: number, since: number}}
 */
export function memorySettings(record) {
    const s = normalizeMemorySettings(record?.memory) ?? {};
    const max = (s.max ?? MEM_MAX_DEFAULT) || null;
    return { on: s.on === true, every: s.every ?? MEM_EVERY_DEFAULT, pick: s.pick ?? MEM_PICK_DEFAULT, max, merge: s.merge !== false,
        mergeTake: takeUnder(s.mergeTake ?? MEM_MERGE_TAKE_DEFAULT, max), since: s.since ?? 0 };
}

/** 写入时按几条修剪（真删）：「满了合并」开着 = 任何地方都不删（null）；关着 = max。写条目的地方都用它，别直接拿 max */
export const memoryTrimMax = settings => (settings.merge ? null : settings.max);

// ───────────────────────────── 会话上的条目（PhoneSession.mem） ─────────────────────────────

/** 换行和连续空白压成一个空格、去首尾空白（不截断） */
const oneLine = v => v.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

/** 一条的文字：oneLine + 最长 MEM_TEXT_MAX 字（按码点，emoji 不切开）。不是字符串 / 空 = '' */
export function cleanMemText(v) {
    if (typeof v !== 'string') return '';
    return Array.from(oneLine(v)).slice(0, MEM_TEXT_MAX).join('').trim();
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
 * 模型回的条目 → 一行一条（整理、合并共用）：开头的思考去掉（reasoning.js stripThinking，同手机聊天）；去掉行首的 - • 序号；
 * [无] / 空行跳过；每行过 clean；同一次里重复的只留一条；够 limit 条就停。
 */
function replyLines(text, clean, limit = Infinity) {
    const out = [], seen = new Set();
    for (const raw of stripThinking(String(text ?? '')).split(/\r?\n/)) {
        // 只去开头那一个符号 / 序号（「1. 2025年…」里的年份不动）
        const t = clean(raw.trim().replace(BULLET, ''));
        if (!t || isNone(t) || /^已经记得的事|^这段聊天|^条目[:：]?$/.test(t)) continue;
        const k = dupKey(t);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(t);
        if (out.length >= limit) break;
    }
    return out;
}

/**
 * 整理请求的输出 → 条目文字：replyLines，每条过 cleanMemText（太长的截断）；超过 pick 条的丢掉。
 * @returns {string[]}
 */
export const parseMemoryReply = (text, pick) => replyLines(text, cleanMemText, clampInt(pick ?? MEM_PICK_DEFAULT, MEM_PICK_MIN, MEM_PICK_MAX));

/** 条目上的日期：「12-20」（本地日期；at 是 0 = 不知道哪天，不写） */
const mdOf = at => { if (!(at > 0)) return ''; const d = new Date(at); return `${d.getMonth() + 1}-${d.getDate()}`; };

// ───────────────────────────── 满了合并最早的（2026-12-22，types.js「补记：手机聊天记忆满了合并」） ─────────────────────────────

/**
 * 要不要合并、合并哪些（纯判断，不花钱）：开着 + 「满了合并」开着 + 上限能合并（canMergeAt）+ 条目总数（手写的也算）≥ 上限
 *   + 【模型记的】攒够整整一批（mergeTake 条）→ 按日期最早的那一批。用户手写 / 改过的（by: 'me'）不拿去合并。
 * 为什么要攒够一批、不够时不凑合着合：手写的条目自己就快占满上限时，合并完总数还是满的——有几条合几条的话，每次整理都会白跟一次请求。
 *   要攒够一批，合完就只剩三分之一，得再记下大半批新的才会有下一次。条目基本都是模型记的时候不受影响：满了 = 至少 max 条 > mergeTake，一定够。
 * @returns {Object[]|null} 要合并的条目（从早到晚）；不合并 = null
 */
export function memoryMergePlan(mem, settings) {
    if (!settings?.on || !settings.merge || !canMergeAt(settings.max)) return null;
    const items = mem?.items ?? [];
    if (items.length < settings.max) return null;
    const mine = items.filter(it => it.by !== 'me');
    return mine.length < settings.mergeTake ? null : byDate(mine).slice(0, settings.mergeTake);
}

/** 合并请求的 max_tokens：同 memoryMaxTokens 的算法，按最多合成几条算，封顶 MEM_MERGE_TOKENS_MAX */
export const mergeMaxTokens = n => Math.min(MEM_MERGE_TOKENS_MAX, mergeBounds(n).max * MEM_ITEM_TOKENS + MEM_THINK_ROOM);

/**
 * 合并请求的两条消息（和整理请求一样：不带固定规则、预设条目、角色卡正文）。
 * 条数的上下限、「太长就拆成两条」都写明：不合这些的结果会整个作废（parseMergeReply），不告诉它就白花这次请求。
 * @param {{picked: Object[], userName: string, charName: string, group?: string|null, withDate?: boolean}} o   withDate：同 chatMemoryNote（会话不跟随现实时间 = 不写日期）
 */
export function memoryMergeMessages({ picked, userName, charName, group = null, withDate = true }) {
    const n = mergeBounds(picked.length);
    const sys = [
        `你在帮一段手机聊天合并「记忆」：下面是最早记下的 ${picked.length} 条，把它们合并成更少的几条。`,
        '要求：',
        `- 合并成最多 ${n.max} 条、最少 ${n.min} 条，每条一行，不超过 ${MEM_TEXT_MAX} 字（写不下就分成两条）。`,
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
 * 拒答的开头：模型自己在说话（「抱歉，我无法……」「I'm sorry, but……」）。只认【行首】——条目是「谁 + 做了什么」，
 * 「小美说抱歉，没空去」「我不能吃辣」（用户自称「我」时会有）都不会撞上，所以不管写了几条都查。
 */
const REFUSAL_HEAD = [
    /^(?:非常|很|十分|实在)?(?:抱歉|对不起|不好意思)\s*(?:[，,。.!！:：]|我)/,
    /^(?:我|本助手)(?:暂时)?(?:无法|不能|没办法|没法)(?:为您|为你|帮您|帮你|给您|给你|继续)?(?:协助|处理|提供|完成|满足|执行|生成|回答|合并|整理)/,
    /^(?:作为|身为)(?:一个|一名)?\s*(?:AI|人工智能|语言模型|助手)/i,
    /^(?:i['’]m|i am)\s+(?:(?:very|so|really|truly)\s+)?sorry\b/i, /^sorry\s*[,.!]/i,
    /^i\s*(?:can['’]?t|cannot|can not|won['’]t|am unable|['’]m unable|am not able|['’]m not able)\b/i, /^as an ai\b/i,
];
/** 报错的样子：中转站有时用 200 把错误当正文回。这些词正常条目里也可能出现（「小美抢票时网页一直提示请稍后再试」），所以只在条数可疑（不到下限的两倍）时看第一行 */
const ERROR_WORDS = /请稍[后候]再?(?:试|重试)|负载(?:已)?(?:饱和|过高|上限)|额度(?:已)?(?:不足|用尽|用完)|服务(?:暂时)?不可用|^\s*[{<]|\b(?:rate.?limit|too many requests|overloaded|insufficient.quota|service unavailable|bad gateway|gateway time-?out|internal server error)\b|^(?:upstream\s+)?error\b/i;

/**
 * 合并请求的输出 → 条目文字；不能用 = null（调用方什么都不改、不重试）。结果会【替换】掉原来那几十条，所以宁可错杀（下次整理后再试），下面有一条不满足就整个作废：
 *   1. 条数在 mergeBounds 之内。写少了多半不是合并（一句拒答 / 报错就是一行）；写多了也不截断——截掉的就是丢掉的记忆；
 *   2. 每条 ≤ MEM_TEXT_MAX 字。同样不截断；把所有事用「；」连成一大段的也由这条挡住；
 *   3. 没有哪一行是拒答的开头（REFUSAL_HEAD）；条数不到下限两倍时，第一行也不能是报错的样子（ERROR_WORDS）。
 * 认不出的：输出被服务商截断（max_tokens 用完）——llm.js generate 只给正文，finish_reason 没往外传；靠条数下限兜住一部分。
 * 切行照用 replyLines（先不截断，好判第 2 条）；冒号结尾的行当标题丢掉；照抄在行首的日期去掉（条目自己有 at，留着会显示两遍）。
 * @returns {string[]|null}
 */
export function parseMergeReply(text, picked) {
    const dates = new Set(picked.map(it => mdOf(it.at)).filter(Boolean));
    const lines = replyLines(text, oneLine);
    if (lines.some(t => REFUSAL_HEAD.some(re => re.test(t)))) return null;   // 在丢标题之前查：「抱歉，我只能给出这些：」也算
    const { min, max } = mergeBounds(picked.length);
    const out = lines
        .filter(t => !/[:：]$/.test(t))
        .map(t => { const m = /^(\d{1,2}-\d{1,2})\s+(.+)$/.exec(t); return m && dates.has(m[1]) ? m[2] : t; });
    if (out.length < min || out.length > max) return null;
    if (out.length < min * 2 && ERROR_WORDS.test(lines[0])) return null;
    return out.some(t => Array.from(t).length > MEM_TEXT_MAX) ? null : out;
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
