// Ideas 里「仅自己可见」的条目：只存本机，【从不上传】，永远不出现在任何对 Supabase 的请求里。
// 存在全局记录的 ideasMine 字段（数组，一条都没有时不写；契约见 src/ideas.js「私人条目」、src/data-inventory.js 的 ideasMine）。
// 写入口和便签（tab-notes.js）一模一样：改 state（setIdeasMineField）再 save()，存到哪由存档层管；
// 只读标签页、停止保存之后、正在恢复备份时拒绝（返回 {ok:false, error}，不抛）。
// 注意 save() 是防抖落盘：这里的「成功」= 已经写进内存里的 state、并排上了保存（和便签一样），不是已经写进 IndexedDB。
import { uid } from '../../dom.js';
import { state, save, persist, setIdeasMineField, STOPPED_TEXT, flushNow } from '../../state.js';

/**
 * 等私人条目真的写进存储（save() 只是排上防抖保存）。「公开 → 私人」在删表里那条之前要先等它：
 * 否则表里删了、本机这份恰好没落盘（被顶掉写入权 / 写失败后关页面），两边就都没了。
 * @returns {Promise<boolean>} false = 没能确认落盘，调用方不要去删表里的
 */
export async function flushMine() {
    const ok = await flushNow();
    return ok === true && !persist.readOnly && !persist.stopped && !persist.paused;
}
import { MINE_PREFIX, CONTENT_MAX, cleanTags } from '../../../ideas.js';

/** 现在的私人条目（原始形状，没有 mine 标记） */
export const mineList = () => (Array.isArray(state.ideasMine) ? state.ideasMine : []);

/** 界面里用的样子：加 mine: true、likes: 0（这两个只在内存里，不存） */
export const mineView = m => ({ ...m, mine: true, likes: 0 });

/** 现在能不能改私人条目；能返回 null，不能返回原因 */
export function mineBlocked() {
    if (persist.readOnly) return '存储处于只读状态（另一个标签页正在写），不能改仅自己可见的条目';
    if (persist.stopped) return STOPPED_TEXT;
    if (persist.paused) return '正在从备份恢复，稍等一下再改';
    return null;
}

const clean = ({ content, author, tags }) => ({
    content: String(content ?? '').slice(0, CONTENT_MAX), author: String(author ?? '').trim().slice(0, 60), tags: cleanTags(tags),
});
function commit(list) { setIdeasMineField(list); save(); }

/** 新建一条私人条目 → {ok, item} | {ok:false, error} */
export function addMine(fields) {
    const why = mineBlocked();
    if (why) return { ok: false, error: why };
    const now = Date.now();
    const item = { id: MINE_PREFIX + uid(), ...clean(fields), createdAt: now, updatedAt: now };
    commit([...mineList(), item]);
    return { ok: true, item: mineView(item) };
}
/** 改一条（只改内容 / 作者 / 标签，updatedAt 跟着变） */
export function updateMine(id, fields) {
    const why = mineBlocked();
    if (why) return { ok: false, error: why };
    const list = mineList();
    const i = list.findIndex(x => x.id === id);
    if (i < 0) return { ok: false, error: '这条已经不在了' };
    const item = { ...list[i], ...clean(fields), updatedAt: Date.now() };
    commit(list.map((x, k) => (k === i ? item : x)));
    return { ok: true, item: mineView(item) };
}
export function removeMine(id) {
    const why = mineBlocked();
    if (why) return { ok: false, error: why };
    if (!mineList().some(x => x.id === id)) return { ok: true };
    commit(mineList().filter(x => x.id !== id));
    return { ok: true };
}
