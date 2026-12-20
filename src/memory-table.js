// 外置记忆的「表格」（2026-12-11，记忆页的「记忆表格」开关，默认关）。纯模块：不碰页面、不碰 state，Node 里直接单元测试（test/memory-table.test.mjs）。
//
// 思路（借鉴酒馆插件 st-memory-enhancement 的想法，代码和提示词都是自己写的——那个插件没有许可证，不能照搬）：
//   每轮一句的摘要记的是「发生了什么」，时间一长，像「她答应下周陪我去看海」「他手里有那把钥匙」这种以后还会被提起的要点，
//   会淹没在几百行摘要里，或者在再压缩时被合并掉。表格把这类要点按固定的几列存下来，每次发给聊天模型时单独一条、插在最后一条消息之前
//   （聊天记录深度 1；放这么靠后是为了不让每轮都变的表格打断前面那一大段的提示缓存，见 ui/pipeline.js computePrompt）。
//
// ───── 唯一的定义处：TABLES ─────
// 表名、列名、列数、给模型看的填表说明，只在下面的 TABLES 里写一次。提示词、解析、「记忆」页的表格、发给聊天模型的文本全部从它生成，
// 别的文件里不写任何具体的表 / 列。以后加表、加列、改列名：只改 TABLES。
//   id   稳定的 ASCII，存在数据里（改动按 id 记）——所以改 name 不影响旧数据；删掉的表 / 列，旧数据里指向它们的改动读到就忽略。
//   name 给人和模型看的中文。name / note 里的 {user} 换成用户的人设名（和压缩提示里「xx 的输入」用的同一个名字）。
//
// ───── 存储：改动挂在回复上，表格现算（types.js ChatMessage.memoryTable / memoryTableEdit） ─────
// 不另存一份整表。每条回复上可以有：
//   memoryTable      这一轮压缩时，压缩模型交回的改动列表（和这一轮的摘要 memory 一起写；换候选 / 重新生成时跟摘要一起作废）
//   memoryTableEdit  用户在「记忆」页手改表格时追加的改动（追加在当时最后一条没隐藏的回复上；排在本楼 memoryTable 之后执行；换候选不清）
// 一条改动（types.js MemoryTableOp）：
//   {t: 表 id, op: 'add', id: 行 id, v: {列 id: 文字}}   在表末尾加一行（v 里没写的列是空的）
//   {t: 表 id, op: 'set', id: 行 id, v: {列 id: 文字}}   改那一行的几格（v 里写了的列才改；空串 = 清空那一格）
//   {t: 表 id, op: 'del', id: 行 id}                     删掉那一行
// 【为什么按行 id、不按行号】（独立复核查出来的）：表格是逐楼重放出来的。前面某一楼的 memoryTable 会被整份换掉——重压某一轮、失败后补压、
//   合并段拆了以后重压、前端卡删掉中间的楼；最后一楼换候选后手改还留着……这些时候前面多一行少一行，后面按行号写的「修改 / 删除」
//   就会落到别的行上，改错人、删掉用户手填的行。行 id 在生成改动的那一刻定好、存进 add 里，重放时不重新生成，所以前面怎么变，
//   后面的修改都只认它自己那一行；那一行不在了（比如加它的那一轮被换掉了），修改就跳过。
//   行 id 由调用方给的 newId() 生成（默认 bytes.js randomToken：16 字节随机十六进制，整个聊天里不会撞；单元测试注入确定的）。
//   给压缩模型看的表格、它交回的改动仍然用行号（对小模型友好）：parseTableOps 按「这一楼之前的表格」把行号换成行 id 再存。
// 当前表格 = 从第 0 楼起把每楼的 memoryTable、memoryTableEdit 依次执行一遍（tablesOf）；隐藏着的楼跳过（2026-12-11，见 tablesOf）。
// 这样删楼、分支、备份恢复、导出 .jsonl 都不用另外处理：改动跟着消息走，删掉的楼它的改动也就不算了。
// 执行时一律容错：不认识的表 / 列、找不到的行 id、重复的行 id（后来的忽略）、形状不对的改动直接跳过，绝不抛错（坏数据不能让页面打不开）。
//
// ───── 谁来填：压缩模型在逐轮压缩时顺便填（不多发请求） ─────
// 开关开着时，ui/memory.js 的逐轮压缩请求在 system 后面多一段 tableInstructions、正文后面多一段「当前表格」（这一楼之前的表格，带行号）。
// 模型的输出：第一行照旧是那句摘要；后面可以有一段
//   <表格改动>
//   新增|角色|小林|同桌|有点好奇|30|
//   修改|角色|1|好感=45
//   删除|重要的事|3
//   </表格改动>
// 选这种写法是照顾小模型：一行一条、竖线分隔、表名和列名都用中文原样写，不用 JSON（小模型很容易写坏括号和引号）。
// 解析（splitTableOutput / parseTableOps）：认不出的行跳过；整段没有或写坏 → 只留摘要、改动为空，不算失败。容错细节见 splitTableOutput。

import { randomToken } from './bytes.js';
import { memoryWithheld } from './memory-fold.js';   // 隐藏着的楼，它的表格改动这次不算（唯一的判断在那边）

/** 每格默认最多多少字（列上没写 maxLen 时） */
export const CELL_MAX_DEFAULT = 200;
/** 每张表的硬上限（防模型失控地加行）：没填行数上限 = 这个数；用户填了 N 行 = max(这个数, 2N)。超了的 add 忽略 */
export const ROWS_HARD_DEFAULT = 100;
/** 用户填的行数上限的最大值（只是防手滑填个天文数字） */
export const TABLE_MAX_LIMIT = 10000;
/** 行 id 最长多少（只是防坏数据；正常是 32 位十六进制） */
const ROW_ID_MAX = 64;

/** 唯一的定义处（见文件头）。第一版三张表 */
export const TABLES = Object.freeze([
    {
        id: 'people', name: '角色',
        note: '出场过的角色（卡里本来就有的角色也照记）。重点记和{user}的关系这条线怎么变，不记外貌、职业这类设定。关系、态度、好感变了就改那一行。',
        columns: [
            { id: 'name', name: '角色名', maxLen: 30 },
            { id: 'relation', name: '和{user}的关系', maxLen: 60 },
            { id: 'attitude', name: '对{user}的态度', maxLen: 80 },
            { id: 'favor', name: '好感', maxLen: 20 },
            { id: 'other', name: '其他', maxLen: 300 },   // 120 → 300：导入酒馆插件的「角色特征」会把好几列拼进这一格（memory-table-import.js）
        ],
    },
    {
        id: 'events', name: '重要的事',
        note: '只记以后还会被提起的事：承诺、约定、转折、秘密。日常经过不记（那是摘要的事）。约定办完了就把状态改成已完成，或者删掉那一行。',
        columns: [
            { id: 'who', name: '相关角色', maxLen: 60 },
            { id: 'what', name: '什么事', maxLen: 120 },
            { id: 'when', name: '时间或期限', maxLen: 40 },
            // status = 这是「状态列」：超出行数上限时（trimTables）先去掉格子里含 done 的行。别处不写死列名
            { id: 'state', name: '状态（待办 / 已发生 / 已完成）', maxLen: 20, status: { done: '已完成' } },
        ],
    },
    {
        id: 'items', name: '重要物品',
        note: '对剧情有意义的物品（信物、钥匙、礼物、证据……），随手用的东西不记。',
        columns: [
            { id: 'owner', name: '拥有人', maxLen: 30 },
            { id: 'item', name: '物品名', maxLen: 40 },
            { id: 'desc', name: '描述', maxLen: 120 },
            { id: 'why', name: '为什么重要', maxLen: 120 },
        ],
    },
]);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** name / note 里的 {user} 换成用户的名字（替换参数用函数：名字里的 $& 之类不能被当成替换模式） */
export const fillUser = (text, user) => String(text ?? '').replaceAll('{user}', () => user || '用户');

/**
 * 用户填的行数上限（存在 state.memory.tableMax = {表 id: N}）→ 干净的 {表 id: N}：只留认识的表、N 是 1..TABLE_MAX_LIMIT 的整数，其余丢掉。
 * 读到哪都先过一遍（备份 / 手改过的存储里可能是任何东西），所以没有别的地方需要再校验。
 */
export function cleanTableMax(raw, def = TABLES) {
    const out = {};
    if (!isObj(raw)) return out;
    for (const t of def) {
        const n = raw[t.id];
        if (Number.isInteger(n) && n > 0 && n <= TABLE_MAX_LIMIT) out[t.id] = n;
    }
    return out;
}

/** 这张表最多存几行（硬上限）：没填 = ROWS_HARD_DEFAULT，填了 N = max(ROWS_HARD_DEFAULT, 2N)。limits = cleanTableMax 的结果 */
export function rowCap(t, limits) {
    const n = limits?.[t.id];
    return Number.isInteger(n) && n > 0 ? Math.max(ROWS_HARD_DEFAULT, n * 2) : ROWS_HARD_DEFAULT;
}

/** 按码点截断（不切开 emoji 这类占两个 UTF-16 单元的字） */
const cutChars = (s, max) => (s.length <= max ? s : Array.from(s).slice(0, max).join(''));

/** 一格的文字：只收字符串和数字，去掉换行（表格一行一条，换行会把发给模型的文本弄乱）、两头空白，按列的 maxLen 截断 */
function cellText(col, v) {
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    return cutChars(String(v).replace(/\s*[\r\n]+\s*/g, ' ').trim(), col.maxLen ?? CELL_MAX_DEFAULT);
}

/**
 * 一行 → 多行文本（给界面的编辑框用）：一格一行，按列的固定顺序，空格留空行占位，所以总是「列数」行。
 * @param {{columns: {id: string}[]}} t
 * @param {Record<string,string>} [v]  这一行的 {列 id: 文字}（新增时不给）
 */
export const rowToLines = (t, v = {}) => t.columns.map(c => String(v?.[c.id] ?? '')).join('\n');

/**
 * 多行文本 → 相对原来这一行的改动：第 i 行 → 第 i 列；多出来的行并进最后一列（空格接起来），少的列当空。
 * 每格走和执行改动时同一套整理（去换行 / 两头空白 / 按列 maxLen 截断），所以和原值比较的是"存下来会变成什么"。
 * @returns {{empty: boolean, cells: Record<string,string>, changed: Record<string,string>}}
 *   empty = 所有格子都是空的（界面上 = 删掉这一行）；cells = 全部列整理后的文字；changed = 只含和 v 不同的列
 */
export function linesToRow(t, text, v = {}) {
    const lines = String(text ?? '').split(/\r\n|\r|\n/);
    const n = t.columns.length;
    const cells = {}, changed = {};
    t.columns.forEach((c, i) => {
        const raw = i < n - 1 ? (lines[i] ?? '') : lines.slice(i).join(' ');
        cells[c.id] = cellText(c, raw) ?? '';
        if (cells[c.id] !== String(v?.[c.id] ?? '')) changed[c.id] = cells[c.id];
    });
    return { empty: t.columns.every(c => cells[c.id] === ''), cells, changed };
}

const validId = id => typeof id === 'string' && id !== '' && id.length <= ROW_ID_MAX;

/** 空表格：{表 id: []}。每一行是 {id: 行 id, v: {列 id: 文字}} */
export function emptyTables(def = TABLES) {
    const out = {};
    for (const t of def) out[t.id] = [];
    return out;
}

/**
 * 把一批改动依次执行到 tables 上（原地改，也返回它）。规则见文件头；任何不对的改动都跳过、不抛错。
 * @param {Record<string, {id: string, v: Record<string,string>}[]>} tables
 * @param {unknown} ops
 * @param {readonly object[]} [def]
 * @param {Record<string, number>} [limits]  用户填的行数上限（cleanTableMax 的结果），只用来算硬上限 rowCap
 */
export function applyTableOps(tables, ops, def = TABLES, limits) {
    if (!Array.isArray(ops)) return tables;
    for (const op of ops) {
        try { applyOne(tables, op, def, limits); } catch { /* 坏数据：跳过这一条 */ }
    }
    return tables;
}

function applyOne(tables, op, def, limits) {
    if (!isObj(op) || !validId(op.id)) return;
    const t = def.find(x => x.id === op.t);
    const rows = t && tables[t.id];
    if (!rows) return;
    const v = isObj(op.v) ? op.v : {};
    if (op.op === 'add') {
        if (rows.length >= rowCap(t, limits) || rows.some(r => r.id === op.id)) return;   // 满了 / 重复的行 id：后来的忽略
        const cells = {};
        for (const c of t.columns) cells[c.id] = cellText(c, v[c.id]) ?? '';
        rows.push({ id: op.id, v: cells });
        return;
    }
    const k = rows.findIndex(r => r.id === op.id);
    if (k < 0) return;   // 那一行不在了（加它的那一轮被换掉 / 删掉了）：跳过
    if (op.op === 'del') { rows.splice(k, 1); return; }
    if (op.op === 'set') {
        const cells = rows[k].v;
        for (const c of t.columns) {
            if (!Object.hasOwn(v, c.id)) continue;   // 没写的列不动；不认识的列（以前删掉的）自然被跳过
            const s = cellText(c, v[c.id]);
            if (s !== null) cells[c.id] = s;
        }
    }
}

/**
 * 当前表格：第 0 楼到第 upto - 1 楼的改动依次执行（每楼先 memoryTable、再 memoryTableEdit）。upto 不给 = 整个聊天。
 * 压缩第 i 楼时给的「当前表格」是 tablesOf(chat, i)（这一楼之前的）。
 * 隐藏着的楼（memory-fold.js memoryWithheld，2026-12-11 的规矩）：它上面的两种改动都跳过——发给聊天模型的表格、压缩模型看到的表格、
 * 「记忆」页显示的表格都从这里来，所以三处一致。被跳过的「新增」那一行，后面别的楼对它的修改 / 删除找不到行，按 applyOne 的「行不在就跳过」处理。
 * 存储里的改动一个字不删：取消隐藏后重放，自然恢复。
 * @param {object[]} chat
 * @param {number} [upto]
 * @param {readonly object[]} [def]
 * @param {Record<string, number>} [limits]  用户填的行数上限，只影响硬上限（防失控）；「多出来的行不显示」是 trimTables 的事，这里一行不少
 * @returns {Record<string, {id: string, v: Record<string,string>}[]>}
 */
export function tablesOf(chat, upto, def = TABLES, limits) {
    const tables = emptyTables(def);
    if (!Array.isArray(chat)) return tables;
    const end = Number.isInteger(upto) ? Math.min(Math.max(upto, 0), chat.length) : chat.length;
    for (let i = 0; i < end; i++) {
        const m = chat[i];
        if (!isObj(m) || memoryWithheld(m)) continue;
        applyTableOps(tables, m.memoryTable, def, limits);
        applyTableOps(tables, m.memoryTableEdit, def, limits);
    }
    return tables;
}

/**
 * 行数上限（用户手动填的，默认不限）：超出的行「不显示、也不发给聊天模型」，存储里的改动一条不动，上限改大 / 清空它们就回来。
 * 挑哪些留下：表有状态列（列上 status.done 声明）时，先去掉状态含「已完成」的（旧的先去），还不够再去掉最旧的其他行；没有状态列直接去掉最旧的。
 * 留下的行保持原顺序。不改传进来的表。
 * @param {Record<string, {id: string, v: Record<string,string>}[]>} tables  完整的表
 * @param {Record<string, number>} limits  cleanTableMax 的结果（这里会再清一遍，传脏的也不要紧）
 * @returns {{tables: Record<string, {id: string, v: Record<string,string>}[]>, hidden: Record<string, number>}}  hidden = 每张表被藏起来的行数（没藏的表不出现）
 */
export function trimTables(tables, limits, def = TABLES) {
    const lim = cleanTableMax(limits, def);
    const out = {}, hidden = {};
    for (const t of def) {
        const rows = tables?.[t.id] ?? [];
        const n = lim[t.id];
        if (!n || rows.length <= n) { out[t.id] = rows.slice(); continue; }
        let drop = rows.length - n;
        const gone = new Set();
        const sc = t.columns.find(c => c.status && c.status.done);
        if (sc) {
            for (let k = 0; k < rows.length && gone.size < drop; k++) {
                if (String(rows[k]?.v?.[sc.id] ?? '').includes(sc.status.done)) gone.add(k);
            }
        }
        for (let k = 0; k < rows.length && gone.size < drop; k++) gone.add(k);   // 还不够：最旧的其他行
        out[t.id] = rows.filter((_, k) => !gone.has(k));
        hidden[t.id] = gone.size;
    }
    return { tables: out, hidden };
}

/** 整个表格是不是空的（没有任何一行有字） */
export function tablesEmpty(tables, def = TABLES) {
    return def.every(t => !(tables?.[t.id] ?? []).some(r => rowHasText(t, r)));
}

const rowHasText = (t, r) => t.columns.some(c => (r?.v?.[c.id] ?? '') !== '');
const rowCells = (t, r) => t.columns.map(c => r?.v?.[c.id] ?? '');

// ───────────────────────────── 给压缩模型看的 ─────────────────────────────

/** 输出里表格那一段的标签 */
export const TABLE_TAG = '表格改动';

/**
 * 接在压缩提示词（memory-fold.js memorySystem）后面的填表说明。tables = 这一楼之前的表格（「重要的事」满了要提醒先合并 / 删旧的）。
 * 说明里的列顺序就是「新增」那一行各格的顺序。
 */
export function tableInstructions(user, tables, def = TABLES, limits) {
    const lim = cleanTableMax(limits, def);   // 用户填的行数上限；没填的表不写「最多 N 行」和「到上限了」那两句
    const lines = [
        '',
        '另外，你还负责维护几张记忆表格（正文最后的【当前表格】是现在的样子，行号从 1 数）。看完这一轮，如果有需要记下或更新的要点，',
        `在摘要那一行之后另起一行写 <${TABLE_TAG}>，每条改动占一行，最后写 </${TABLE_TAG}>。摘要本身仍然只写一行。没有要改的就不写这一段。`,
        '三种写法（用竖线 | 分隔；表名、列名照下面原样写）：',
        '新增|表名|第1列|第2列|……（按下面列的顺序，空着的格子也要留竖线）',
        '修改|表名|行号|列名=新内容|列名=新内容（只写要改的格子）',
        '删除|表名|行号',
        '行号都按【当前表格】里的写；同一行不要既改又删。只记真正重要、以后还会用到的，宁缺毋滥；已有的行优先修改，不要重复新增。',
        '',
        '表格：',
    ];
    for (const t of def) {
        lines.push(`【${t.name}】列：${t.columns.map(c => fillUser(c.name, user)).join('｜')}${lim[t.id] ? `（最多 ${lim[t.id]} 行）` : ''}`);
        lines.push(`  ${fillUser(t.note, user)}`);
        const n = (tables?.[t.id] ?? []).length;
        if (lim[t.id] && n >= lim[t.id]) lines.push(`  这张表已经有 ${n} 行，到上限了：要新增之前，先把已完成的、不再重要的删掉，或者把相近的几行合并成一行。`);
    }
    return lines.join('\n');
}

/** 发给压缩模型的「当前表格」：每张表都列出来（空表写「（空）」），每行带行号（从 1 数，和「修改 / 删除」里的行号一致） */
export function tablesForCompressor(tables, user, def = TABLES) {
    const out = ['【当前表格】'];
    for (const t of def) {
        out.push(`【${t.name}】（列：${t.columns.map(c => fillUser(c.name, user)).join('｜')}）`);
        const rows = tables?.[t.id] ?? [];
        if (!rows.length) out.push('（空）');
        rows.forEach((r, k) => out.push(`${k + 1}. ${rowCells(t, r).join('｜')}`));
    }
    return out.join('\n');
}

/** 「像一条改动」的行：以 新增 / 修改 / 删除 加竖线（全角半角都算）开头，前面可以有列表符号 / 序号 */
const OP_LINE = /^(?:[-*•]|\d+[.、)])?\s*(?:新增|修改|删除)\s*[|｜]/;
const isOpLine = line => OP_LINE.test(line.trim());

/**
 * 压缩模型的输出（已经去掉开头的思考）→ {summary: 去掉表格相关内容之后的文字（交给原来的「取第一行」逻辑）, block: 改动行（没有 = null）}。
 *   - 认 <表格改动>…</表格改动>，有好几段就都收；
 *   - 没写结尾标签（小模型常忘）：只收到最后一条「像改动」的行为止，后面的文字还给摘要（表格段写在前面、摘要写在后面时不会把摘要吞掉）；
 *   - 标签外面「像改动」的行（模型不写标签直接列改动）也收进改动，并且不留在摘要里（免得 `新增|角色|…` 被存成摘要）；
 *   - 输出里一点表格相关的内容都没有时，summary 就是原文，摘要结果和不开表格时逐字一样。
 * 只在开关开着时调用（ui/memory.js）。
 */
export function splitTableOutput(text) {
    const src = String(text ?? '');
    const openRe = new RegExp(`<\\s*${TABLE_TAG}\\s*>`);
    const closeRe = new RegExp(`<\\s*/\\s*${TABLE_TAG}\\s*>`);
    let s = src;
    const blocks = [];
    for (let guard = 0; guard < 50; guard++) {
        const m = openRe.exec(s);
        if (!m) break;
        const before = s.slice(0, m.index), after = s.slice(m.index + m[0].length);
        const c = closeRe.exec(after);
        if (c) { blocks.push(after.slice(0, c.index)); s = before + '\n' + after.slice(c.index + c[0].length); continue; }
        const lines = after.split('\n');
        let last = -1;
        lines.forEach((l, k) => { if (isOpLine(l)) last = k; });
        blocks.push(lines.slice(0, last + 1).join('\n'));
        s = before + '\n' + lines.slice(last + 1).join('\n');
    }
    s = s.replace(new RegExp(closeRe.source, 'g'), '');   // 落单的结尾标签
    const keep = [], loose = [];
    for (const l of s.split('\n')) (isOpLine(l) ? loose : keep).push(l);
    if (loose.length) blocks.push(loose.join('\n'));
    if (!blocks.length && s === src) return { summary: src, block: null };
    return { summary: keep.join('\n'), block: blocks.length ? blocks.join('\n') : null };
}

const findTable = (name, def) => {
    const n = String(name ?? '').replace(/[【】\[\]]/g, '').trim();
    return def.find(t => t.name === n || t.id === n) ?? null;
};
/** 列名：认完整的名字、id、或括号前那一截（「状态（待办…）」写成「状态」也认）；{user} 换过名字的、没换的都认 */
function findColumn(t, name, user) {
    const n = String(name ?? '').trim();
    const short = x => x.replace(/[（(].*$/, '').trim();
    return t.columns.find(c => [c.id, c.name, fillUser(c.name, user), short(c.name), short(fillUser(c.name, user))].includes(n)) ?? null;
}

/**
 * 改动行 → 要存的改动列表。before = 这一楼之前的表格：模型写的行号按它换成行 id（越界的丢掉）；新增的行在这里用 newId() 起 id。
 * 换成 id 之后先后顺序不再影响落在哪一行，所以按模型写的顺序存（同一行重复的删除只留一条）。
 * @param {string|null} block
 * @param {Record<string, {id: string}[]>} before
 * @param {string} user
 * @param {readonly object[]} [def]
 * @param {() => string} [newId]  新行的 id（默认随机串；单元测试注入确定的）
 * @returns {{t: string, op: 'add'|'set'|'del', id: string, v?: Record<string,string>}[]}
 */
export function parseTableOps(block, before, user, def = TABLES, newId = randomToken) {
    if (typeof block !== 'string' || !block.trim()) return [];
    const out = [];
    for (const raw of block.split(/\r?\n/)) {
        // 去掉行首的列表符号 / 序号；全角竖线当半角
        const line = raw.trim().replace(/^(?:[-*•]|\d+[.、)])\s*/, '').replaceAll('｜', '|');
        if (!line) continue;
        const parts = line.split('|').map(x => x.trim());
        const kind = parts[0];
        const t = findTable(parts[1], def);
        if (!t) continue;
        if (kind === '新增') {
            const cells = parts.slice(2);
            if (cells.length && cells.at(-1) === '' && cells.length > t.columns.length) cells.pop();   // 行尾多写的那根竖线
            const v = {};
            t.columns.forEach((c, k) => { const s = cellText(c, cells[k] ?? ''); if (s) v[c.id] = s; });
            if (Object.keys(v).length) out.push({ t: t.id, op: 'add', id: newId(), v });
            continue;
        }
        const row = Number(String(parts[2] ?? '').replace(/^第|行$/g, '')) - 1;
        const target = Number.isInteger(row) && row >= 0 ? before?.[t.id]?.[row] : undefined;
        if (!target || !validId(target.id)) continue;
        if (kind === '删除') { if (!out.some(o => o.op === 'del' && o.t === t.id && o.id === target.id)) out.push({ t: t.id, op: 'del', id: target.id }); continue; }
        if (kind === '修改') {
            const v = {};
            for (const kv of parts.slice(3)) {
                const eq = kv.search(/[=＝]/);
                if (eq < 0) continue;
                const c = findColumn(t, kv.slice(0, eq), user);
                if (!c) continue;
                v[c.id] = cellText(c, kv.slice(eq + 1)) ?? '';
            }
            if (Object.keys(v).length) out.push({ t: t.id, op: 'set', id: target.id, v });
        }
    }
    return out;
}

// ───────────────────────────── 发给聊天模型的 ─────────────────────────────

/**
 * 发给聊天模型的表格文本（单独一条 system，ui/pipeline.js 交给 assemble 的 depthMessages 插在深度 1）。空表不出、全空的行不出；整个都空返回 ''（调用方据此什么都不加）。
 * 写法尽量紧凑：一张表一个小标题 + 列名一行，每行一条，格子之间用全角竖线。
 */
export function tablesForChat(tables, user, def = TABLES) {
    const parts = [];
    for (const t of def) {
        const rows = (tables?.[t.id] ?? []).filter(r => rowHasText(t, r));
        if (!rows.length) continue;
        parts.push(`【${t.name}】${t.columns.map(c => fillUser(c.name, user)).join('｜')}\n` + rows.map(r => '- ' + rowCells(t, r).join('｜')).join('\n'));
    }
    return parts.length ? '[记忆表格：从此前剧情里整理出的要点]\n' + parts.join('\n') : '';
}
