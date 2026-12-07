// Ideas 里「仅自己可见」的条目：只存本机，【从不上传】，永远不出现在任何对 Supabase 的请求里。
// 存在全局记录的 ideasMine 字段（数组，一条都没有时不写；契约见 src/ideas.js「私人条目」、src/data-inventory.js 的 ideasMine）。
// 写入口和便签（tab-notes.js）一模一样：改 state（setIdeasMineField）再 save()，存到哪由存档层管；
// 只读标签页、停止保存之后、正在恢复备份时拒绝（返回 {ok:false, error}，不抛）。
// 注意 save() 是防抖落盘：这里的「成功」= 已经写进内存里的 state、并排上了保存（和便签一样），不是已经写进 IndexedDB。
import { uid } from '../../dom.js';
import { state, save, persist, setIdeasMineField, flushNow } from '../../state.js';
import { phoneWriteBlocked } from '../phone-store.js';   // 只在函数体里调用

/**
 * 等私人条目真的写进存储（save() 只是排上防抖保存）。「公开 → 私人」在删表里那条之前要先等它：
 * 否则表里删了、本机这份恰好没落盘（被顶掉写入权 / 写失败后关页面），两边就都没了。
 * @returns {Promise<boolean>} false = 没能确认落盘，调用方不要去删表里的
 */
export async function flushMine(ms = 10000) {
    // 加一个兜底超时：存储层万一一直不回，不能让弹框跟着卡死；超时当「没确认落盘」（调用方两边都留着）
    const ok = await Promise.race([flushNow(), new Promise(r => setTimeout(() => r(false), ms))]);
    return ok === true && !mineBlocked();
}
import { MINE_PREFIX, CONTENT_MAX, cleanTags, cleanAuthor } from '../../../ideas.js';

/** 现在的私人条目（原始形状，没有 mine 标记） */
export const mineList = () => (Array.isArray(state.ideasMine) ? state.ideasMine : []);

/** 界面里用的样子：加 mine: true、likes: 0（这两个只在内存里，不存） */
export const mineView = m => ({ ...m, mine: true, likes: 0 });

/** 现在能不能改私人条目；能返回 null，不能返回原因 */
// 2026-12-07：和手机其它数据同一套（phone-store.js phoneWriteBlocked：只读用 readOnlyText()、正在恢复看 restoreActive()，覆盖得比 persist.paused 广）。
// persist.paused 仍另查一次：它还包括恢复之外的短暂停写（backup.js 补「正在用的接口」那一下），多查只会更保守。
export function mineBlocked() {
    return phoneWriteBlocked() ?? (persist.paused ? '正在恢复备份，请稍等' : null);
}

const clean = ({ content, author, tags, unsent }) => ({
    content: String(content ?? '').slice(0, CONTENT_MAX), author: cleanAuthor(String(author ?? '').trim().slice(0, 60)), tags: cleanTags(tags),
    ...(unsent === true ? { unsent: true } : {}),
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
    const c = clean(fields);
    const item = { ...list[i], ...c, updatedAt: Date.now() };
    // unsent：改了内容就去掉（不再是「那次上传的内容」）；没改内容保持原样；fields 里明确给了 unsent 就听它的（私人 → 公开传之前打标记）
    if (fields.unsent === true) item.unsent = true;
    else if (list[i].unsent && String(c.content).trim() !== String(list[i].content).trim()) delete item.unsent;
    else if (!list[i].unsent) delete item.unsent;
    commit(list.map((x, k) => (k === i ? item : x)));
    return { ok: true, item: mineView(item) };
}
/** 整份换掉（unsent 清理用，一次写入）；list 应该是在现有列表上删过东西的结果 */
export function replaceMine(list) {
    const why = mineBlocked();
    if (why) return { ok: false, error: why };
    commit(list);
    return { ok: true };
}
export function removeMine(id) {
    const why = mineBlocked();
    if (why) return { ok: false, error: why };
    if (!mineList().some(x => x.id === id)) return { ok: true };
    commit(mineList().filter(x => x.id !== id));
    return { ok: true };
}
