// 把酒馆插件 st-memory-enhancement 导出的「记忆表格」文件并进我们的记忆表格（memory-table.js 的三张表）。纯模块：不碰页面，Node 里直接单元测试。
//
// 只认它的【文件格式】（那个插件没有许可证，它的代码和提示词我们一行没看、没搬）：
//   {"sheet_xxx": {"uid", "name", "content": [[null, 列名…], [null, 格子…], ["空数据", …]]}, …, "mate": {"type": "chatSheets", "version": 1}}
//   content 第 0 行是表头，每行第 0 格固定是 null（不用）；整行都是「空数据」的是占位行。
//
// 导入不是新的数据：算出来的是一批 MemoryTableOp（add / set），交给「记忆」页当成一次用户手改，
// 追加到 memoryTableEdit（见 memory-table.js 文件头、ui/memory.js commitTableEdits）。不加任何新的存储字段。
//
// ───── 六张并进三张（用户定：尽量不丢条目）。映射规则全在下面 SHEET_KINDS 和 planSheetsImport 里 ─────
//   角色特征 + 社交   → 角色表，按角色名合并成一行（只在其中一张里出现的角色也有一行）。
//                       为什么：我们的「角色」表一人一行，那两张表本来就是同一批人的两个侧面。
//                       关系 / 态度 / 好感 = 社交表三列；其他 = 特征表各列拼成「列名：值；…」（我们没有这么多列，拼起来不丢）。
//   时空              → 重要的事，一格一条「当前所在：地点」，时间 = 日期 + 时间，已发生。
//   任务 / 命令 / 约定 → 重要的事，状态 待办，时间或期限 = 持续时间。
//   重要事件历史      → 重要的事，已发生，地点 / 情绪放进括号。
//   重要物品          → 重要物品。
//   认得出的表里认不出的列：「列名：值」拼进那一行最宽的文字列；整张认不出的表（用户改了名）：每行拼成一句放进「重要的事」。
// 按【表头文字】认列、按表名里的关键词认表，不按位置：用户可能改过列顺序（物品表里「物品描述」就在「物品名」前面）。
//
// 不覆盖用户已有的内容：和现有行逐格相同的不重复加；角色同名时只填现在为空的格子，「其他」接在后面。
// 放不下的（表满了）、被截短的格子都数出来给界面报，不静默丢。

import { TABLES, rowCap, CELL_MAX_DEFAULT } from './memory-table.js';
import { randomToken } from './bytes.js';

export const NOT_SHEETS_FILE = '不是记忆表格文件';
const PLACEHOLDER = '空数据';
const SEP = '；';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
/** 源文件里的一格 → 文字：只收字符串，去掉换行和两头空白，「空数据」= 空 */
const clean = v => {
    if (typeof v !== 'string') return '';
    const s = v.replace(/\s*[\r\n]+\s*/g, ' ').trim();
    return s === PLACEHOLDER ? '' : s;
};

/**
 * 文件文字 → {ok: true, sheets: [{name, header: string[], rows: string[][]}]} 或 {ok: false, error}。
 * 去掉开头的 BOM；坏的格子 / 行跳过、不抛错。认格式：顶层是对象，mate.type === 'chatSheets'；没有 mate 时要有一张形如上面的表（有表头）。
 */
export function parseSheetsFile(text) {
    let s = String(text ?? '');
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    let o;
    try { o = JSON.parse(s); } catch { return { ok: false, error: NOT_SHEETS_FILE }; }
    if (!isObj(o)) return { ok: false, error: NOT_SHEETS_FILE };
    const sheets = [];
    for (const [key, val] of Object.entries(o)) {
        if (key === 'mate' || !isObj(val) || !Array.isArray(val.content)) continue;
        const rows = val.content.filter(Array.isArray);
        const header = (rows[0] ?? []).slice(1).map(clean);
        const body = [];
        for (const r of rows.slice(1)) {
            const cells = r.slice(1).map(clean);
            if (cells.some(c => c !== '')) body.push(cells);   // 整行都是「空数据」/ 空的：跳过
        }
        sheets.push({ name: clean(val.name) || key, header, rows: body });
    }
    const typed = isObj(o.mate) && o.mate.type === 'chatSheets';
    if (!typed && !sheets.some(x => x.header.length)) return { ok: false, error: NOT_SHEETS_FILE };
    return { ok: true, sheets };
}

// ───── 认表、认列 ─────
// roles：[角色, 表头正则]，按顺序各挑一个还没被占用的表头；先写更具体的（物品描述先于物品名，免得「物品描述」被当成名字）
const NAME_RE = /角色名|名字|姓名|^角色$/;
const SHEET_KINDS = [
    { key: 'space', nameRe: /时空/, roles: [['date', /日期/], ['time', /时间/], ['loc', /地点/], ['who', /角色|人物/]] },
    { key: 'traits', nameRe: /特征/, roles: [['name', NAME_RE]] },
    { key: 'social', nameRe: /社交/, roles: [['name', NAME_RE], ['relation', /关系/], ['attitude', /态度/], ['favor', /好感/]] },
    { key: 'task', nameRe: /任务|命令|约定/, roles: [['who', /角色|人物/], ['what', /任务|命令|约定|内容/], ['loc', /地点/], ['when', /时间|期限|持续/]] },
    { key: 'event', nameRe: /事件/, roles: [['who', /角色|人物/], ['what', /事件|简述|内容/], ['date', /日期/], ['loc', /地点/], ['mood', /情绪/]] },
    { key: 'item', nameRe: /物品/, roles: [['owner', /拥有|持有|所有/], ['desc', /描述/], ['item', /物品名|名称|^物品$/], ['why', /原因|重要/]] },
];

/** 表头里挑出各角色对应的列号；没被挑中的列 = extras（兜底拼进文字） */
function assignRoles(header, roles) {
    const at = {}, used = new Set();
    for (const [role, re] of roles) {
        const k = header.findIndex((hd, i) => !used.has(i) && re.test(hd));
        if (k >= 0) { at[role] = k; used.add(k); }
    }
    return { at, extras: header.map((_, i) => i).filter(i => !used.has(i)) };
}

const norm = s => String(s).replace(/\s*[\r\n]+\s*/g, ' ').trim();

/**
 * 把解析好的表算成一批改动。currentTables = 当前表格（tablesOf 的结果）；不改它。
 * @param {{name: string, header: string[], rows: string[][]}[]} sheets
 * @param {Record<string, {id: string, v: Record<string,string>}[]>} currentTables
 * @param {{userName?: string, newId?: () => string, def?: readonly object[], limits?: Record<string, number>}} [opts]  limits = 用户填的行数上限（只用来算硬上限）
 * @returns {{ops: object[], stats: {added: number, merged: number, skippedDup: number, skippedFull: number, truncated: number},
 *            counts: Record<string, number>, total: number}}  counts = 每张表要新增 + 合并的行数
 */
export function planSheetsImport(sheets, currentTables, { userName = '', newId = randomToken, def = TABLES, limits } = {}) {
    const user = userName || '用户';
    const fillU = s => String(s).replace(/<user>|\{\{user\}\}/gi, () => user);
    const stats = { added: 0, merged: 0, skippedDup: 0, skippedFull: 0, truncated: 0 };
    const counts = Object.fromEntries(def.map(t => [t.id, 0]));
    const ops = [];
    const tbl = id => def.find(t => t.id === id);
    // 模拟「已有的行 + 这次要加的行」，去重和算容量都在它上面（不改传进来的表）
    const sim = Object.fromEntries(def.map(t => [t.id, (currentTables?.[t.id] ?? []).map(r => ({ id: r.id, v: { ...r.v } }))]));

    /** 一格按列的 maxLen 截断；被截短了就数一次 */
    const fit = (col, s) => {
        const a = Array.from(norm(s)), max = col.maxLen ?? CELL_MAX_DEFAULT;
        if (a.length <= max) return a.join('');
        stats.truncated++;
        return a.slice(0, max).join('');
    };
    const col = (t, id) => t.columns.find(c => c.id === id);
    const sameRow = (t, a, b) => t.columns.every(c => (a[c.id] ?? '') === (b[c.id] ?? ''));

    /** 往重要的事 / 重要物品加一行（去重 → 容量 → 出改动） */
    const addRow = (tid, raw) => {
        const t = tbl(tid);
        if (!t) return;
        const v = {};
        for (const c of t.columns) v[c.id] = fit(c, raw[c.id] ?? '');
        if (t.columns.every(c => v[c.id] === '')) return;
        if (sim[tid].some(r => sameRow(t, r.v, v))) { stats.skippedDup++; return; }
        if (sim[tid].length >= rowCap(t, limits)) { stats.skippedFull++; return; }
        const id = newId();
        sim[tid].push({ id, v });
        const out = {};
        for (const c of t.columns) if (v[c.id] !== '') out[c.id] = v[c.id];
        ops.push({ t: tid, op: 'add', id, v: out });
        stats.added++; counts[tid]++;
    };
    const join = (...parts) => parts.filter(Boolean).join(SEP);
    /** 兜底：认不出的列拼成「列名：值」 */
    const extrasOf = (header, cells, idxs) => idxs.map(i => (cells[i] ? `${header[i] || `列${i + 1}`}：${cells[i]}` : '')).filter(Boolean);

    const people = new Map();   // 角色名 → {relation, attitude, favor, other: string[]}
    const personOf = name => {
        let p = people.get(name);
        if (!p) people.set(name, p = { relation: '', attitude: '', favor: '', other: [] });
        return p;
    };
    const pushOther = (p, parts) => { for (const x of parts) if (!p.other.includes(x)) p.other.push(x); };

    for (const sh of sheets ?? []) {
        const header = (sh.header ?? []).map(fillU);
        const kind = SHEET_KINDS.find(k => k.nameRe.test(fillU(sh.name ?? '')));
        const { at, extras } = kind ? assignRoles(header, kind.roles) : { at: {}, extras: [] };
        const peopleKind = kind && (kind.key === 'traits' || kind.key === 'social');
        for (const r of sh.rows ?? []) {
            const cells = r.map(c => fillU(clean(c)));
            const get = role => (at[role] === undefined ? '' : cells[at[role]] ?? '');
            const ex = kind ? extrasOf(header, cells, extras) : [];
            if (!kind || (peopleKind && !get('name'))) {
                // 整张认不出的表（或角色表里这一行没有名字）：每行拼成一句，who 留空
                const all = extrasOf(header, cells, cells.map((_, i) => i));
                addRow('events', { what: all.join(SEP), state: '已发生' });
                continue;
            }
            switch (kind.key) {
                case 'traits': case 'social': {
                    const p = personOf(get('name'));
                    if (kind.key === 'social') {
                        for (const k of ['relation', 'attitude', 'favor']) if (!p[k] && get(k)) p[k] = get(k);
                    }
                    pushOther(p, ex);
                    break;
                }
                case 'space':
                    addRow('events', { who: get('who'), what: join(get('loc') ? `当前所在：${get('loc')}` : '', ...ex), when: [get('date'), get('time')].filter(Boolean).join(' '), state: '已发生' });
                    break;
                case 'task':
                    addRow('events', { who: get('who'), what: join(get('what') + (get('loc') ? `（地点：${get('loc')}）` : ''), ...ex), when: get('when'), state: '待办' });
                    break;
                case 'event': {
                    const note = join(get('loc') ? `地点：${get('loc')}` : '', get('mood') ? `情绪：${get('mood')}` : '');
                    addRow('events', { who: get('who'), what: join(get('what') + (note ? `（${note}）` : ''), ...ex), when: get('date'), state: '已发生' });
                    break;
                }
                case 'item':
                    addRow('items', { owner: get('owner'), item: get('item'), desc: join(get('desc'), ...ex), why: get('why') });
                    break;
            }
        }
    }

    // 角色：同名合并成一行。已有同名角色 → 只填空格子（「其他」接在后面）；没有 → 新增
    const pt = tbl('people');
    if (pt) {
        for (const [rawName, p] of people) {
            const name = fit(col(pt, 'name'), rawName);
            const imp = { relation: p.relation, attitude: p.attitude, favor: p.favor, other: p.other.join(SEP) };
            const have = sim.people.find(r => (r.v.name ?? '') === name);
            if (have) {
                const set = {};
                for (const k of ['relation', 'attitude', 'favor']) {
                    if (imp[k] && !(have.v[k] ?? '')) set[k] = fit(col(pt, k), imp[k]);
                }
                if (imp.other) {
                    const old = have.v.other ?? '', max = col(pt, 'other').maxLen ?? CELL_MAX_DEFAULT;
                    const fitted = norm(imp.other);
                    if (!old) set.other = fit(col(pt, 'other'), imp.other);
                    else if (!old.includes(fitted)) {
                        const raw = Array.from(old + SEP + fitted);
                        if (raw.length > max) stats.truncated++;
                        const merged = raw.slice(0, max).join('');
                        if (merged !== old) set.other = merged;
                    }
                }
                if (!Object.keys(set).length) { stats.skippedDup++; continue; }
                Object.assign(have.v, set);
                ops.push({ t: 'people', op: 'set', id: have.id, v: set });
                stats.merged++; counts.people++;
            } else {
                const v = { name };
                for (const k of ['relation', 'attitude', 'favor', 'other']) v[k] = imp[k] ? fit(col(pt, k), imp[k]) : '';
                if (sim.people.length >= rowCap(pt, limits)) { stats.skippedFull++; continue; }
                const id = newId();
                sim.people.push({ id, v });
                const out = {};
                for (const c of pt.columns) if (v[c.id]) out[c.id] = v[c.id];
                ops.push({ t: 'people', op: 'add', id, v: out });
                stats.added++; counts.people++;
            }
        }
    }
    return { ops, stats, counts, total: stats.added + stats.merged };
}
