// 把我们的记忆表格（memory-table.js 的三张表）导成酒馆插件 st-memory-enhancement 的文件格式。纯模块：不碰页面，Node 里直接单元测试。
// 是 memory-table-import.js 的反方向，文件格式的说明、六张表的认法都在那边的文件头；只认文件格式，那个插件的代码和提示词我们没看、没搬。
//
// ───── 三张并进六张（用户定：并进插件原有的表，不丢内容；和导入那张映射表对照着看） ─────
//   角色（people）   → 「角色与<user>社交表格」一行：角色名 / 关系 / 态度 / 好感。
//                      other 非空时再在「角色特征表格」写一行：角色名 + 「其他重要信息」= other，其余特征列留空
//                      （我们的「其他」本来就是不成列的杂项，放进插件里最像的那一列）。
//   重要的事（events）→ 状态含「待办」→「任务、命令或者约定表格」：角色 = who，任务 = what，地点空，持续时间 = when；
//                      其余 →「重要事件历史表格」：角色 = who，事件简述 = what，日期 = when，地点 / 情绪空。
//                      状态既不是空、也不含「待办」「已发生」（比如「已完成」）时，在事件简述后面补「（状态）」，免得丢。
//                      （状态为空的行导回来会变成「已发生」：插件的事件历史表没有状态这一列，这是两边模型的差别。）
//   重要物品（items） → 「重要物品表格」：拥有人 / 物品描述 = desc / 物品名 = item / 重要原因 = why（注意表头顺序是描述在名字前面）。
//   时空表格           → 我们没有对应的表，只放表头。
// 格子里出现的用户人设名不反向换成 <user>（原样写）；表头里的 <user> 是字面占位符，插件自己会换。
// 导出的是完整的表（不受记忆页「行数上限」的修剪）：上限只决定显示和发送，不是删数据。

import { TABLES } from './memory-table.js';
import { randomToken } from './bytes.js';

/** 六张表：key = 导入时认的名字关键词对应的那张；required 照插件的默认（时空 / 特征 / 社交 / 事件必需，任务 / 物品可选） */
const SHEETS = Object.freeze([
    { key: 'space', name: '时空表格', required: true, header: ['日期', '时间', '地点（当前描写）', '此地角色'],
        note: '记录当前的日期、时间和所在地点，以及此地有哪些角色。' },
    { key: 'traits', name: '角色特征表格', required: true, header: ['角色名', '身体特征', '性格', '职业', '爱好', '喜欢的事物（作品、虚拟人物、物品等）', '住所', '其他重要信息'],
        note: '每个角色一行，记录角色本身的设定和特点。' },
    { key: 'social', name: '角色与<user>社交表格', required: true, header: ['角色名', '对<user>关系', '对<user>态度', '对<user>好感'],
        note: '每个角色一行，记录角色和用户之间的关系、态度和好感。' },
    { key: 'task', name: '任务、命令或者约定表格', required: false, header: ['角色', '任务', '地点', '持续时间'],
        note: '记录还没办完的任务、命令和约定。' },
    { key: 'event', name: '重要事件历史表格', required: true, header: ['角色', '事件简述', '日期', '地点', '情绪'],
        note: '记录已经发生、以后还会被提起的重要事件。' },
    { key: 'item', name: '重要物品表格', required: false, header: ['拥有人', '物品描述', '物品名', '重要原因'],
        note: '记录对剧情有意义的物品。' },
]);

const rowHas = (t, r) => t.columns.some(c => (r?.v?.[c.id] ?? '') !== '');

/**
 * 我们的表 → 六张表的格子（不含开头的 null）：{sheet key: string[][]}
 * @param {Record<string, {id: string, v: Record<string,string>}[]>} tables  完整的表（tablesOf 的结果）
 */
export function mapToSheetRows(tables, def = TABLES) {
    const out = Object.fromEntries(SHEETS.map(s => [s.key, []]));
    const tbl = id => def.find(t => t.id === id);
    const rowsOf = id => { const t = tbl(id); return t ? (tables?.[id] ?? []).filter(r => rowHas(t, r)) : []; };
    const g = (r, k) => String(r?.v?.[k] ?? '');

    for (const r of rowsOf('people')) {
        out.social.push([g(r, 'name'), g(r, 'relation'), g(r, 'attitude'), g(r, 'favor')]);
        if (g(r, 'other')) out.traits.push([g(r, 'name'), '', '', '', '', '', '', g(r, 'other')]);
    }
    for (const r of rowsOf('events')) {
        const state = g(r, 'state').trim();
        if (state.includes('待办')) {
            out.task.push([g(r, 'who'), g(r, 'what'), '', g(r, 'when')]);
        } else {
            const tag = state && !state.includes('已发生') ? `（${state}）` : '';
            out.event.push([g(r, 'who'), g(r, 'what') + tag, g(r, 'when'), '', '']);
        }
    }
    for (const r of rowsOf('items')) out.item.push([g(r, 'owner'), g(r, 'desc'), g(r, 'item'), g(r, 'why')]);
    return out;
}

/** 没有任何一行内容 = 空（导出按钮据此提示「表格是空的」） */
export function sheetsAllEmpty(tables, def = TABLES) {
    const m = mapToSheetRows(tables, def);
    return Object.values(m).every(rows => rows.length === 0);
}

/**
 * 做出整份文件的对象（调用方 JSON.stringify，不写 BOM）。
 * @param {Record<string, {id: string, v: Record<string,string>}[]>} tables
 * @param {{userName?: string, newUid?: () => string, def?: readonly object[]}} [opts]  userName 目前没用上（格子原样写），留着给以后；newUid = 表键名的 8 位随机串（单测注入确定的）
 */
export function buildSheetsFile(tables, { newUid = () => randomToken().slice(0, 8), def = TABLES } = {}) {
    const rows = mapToSheetRows(tables, def);
    const file = {};
    for (const s of SHEETS) {
        let key;
        do { key = 'sheet_' + newUid(); } while (Object.hasOwn(file, key));
        file[key] = {
            uid: key, name: s.name, domain: 'chat', type: 'dynamic', enable: true, required: s.required, tochat: true,
            triggerSend: false, triggerSendDeep: 1,
            config: { toChat: true, useCustomStyle: false, triggerSendToChat: false, alternateTable: false, insertTable: false, alternateLevel: 0, skipTop: false, selectedCustomStyleKey: '', customStyles: {} },
            sourceData: { note: s.note, initNode: '', insertNode: '', updateNode: '', deleteNode: '' },
            content: [[null, ...s.header], ...rows[s.key].map(r => [null, ...r])],
        };
    }
    file.mate = { type: 'chatSheets', version: 1 };
    return file;
}
