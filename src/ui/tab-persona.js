// 检查器「人设」页：首行工具条（新建 / 导入 / 批量）+ 人设列表（每个人设一个可折叠的框）+ 下方的便签（tab-notes.js）。
// 纯逻辑（列表的增删改切、和 persona 的对齐规则、备注的规范化）在 src/personas.js；这里只管界面和「改完存起来、刷新」。
//
// 和别的模块的约定没变：state.persona 永远是当前人设的 {name, description, remark?}，别的模块（宏、拼装、发送时取名字）照旧只读名字和描述。
// 多人设的列表放在 state.personas / state.activePersonaId——只有用户新建了第二个人设才会出现，
// 平时 state 上没有这两个键（原因见 types.js GlobalRecord）。
//
// 界面精简（2026-11-22 用户定）后的样子：
//   - 没有小标题和说明文字；首行「新建」「导入」「批量」。「批量」进入多选模式，工具条换成「导出」「删除」「取消」。
//   - 每个人设一个 <details> 框：框头显示备注（没有备注就显示名字；有备注时名字作为小字跟在后面）；当前那个靠框头的颜色看出来。
//     展开后有名字、备注、描述三个输入框，名字行最右侧是「当前」标记或「用它」按钮（useControl）。默认只展开当前在用的那个；之后用户展开 / 收起了哪几个记在 view.open（运行期的，不存盘）。
//
// 控件分两类：
//   常驻的（index.html 里写死，不随页签重画）：当前人设的名字 #persona-name、备注 #persona-remark、描述 #persona-desc（包在 #persona-fields 里）。
//     事件在 bindPersonaTab（app.js 启动时调一次）；shell.js 的 renderTopbar 不管哪一页打开都会同步 #persona-name 的值，所以它们必须一直在文档里。
//     平时待在隐藏的 #persona-fields-home，每次重画时被挪进当前人设那个框的展开区里（挪的是同一个元素，事件和正在输入的状态都还在）。
//   每次打开重画的：工具条 #persona-bar、列表 #persona-list（非当前人设的三个输入框是现建的）、便签 #notes-box。
// UI 模块之间有循环依赖：这里从 shell.js 导入的 renderAll 只在函数体里用，顶层语句不调用兄弟模块的函数。

import { $, h, toast, uid, download } from './dom.js';
import { confirmBox } from './dialog.js';   // 页内确认框（叶子模块，代替原生 confirm）
import { state, ui, save, persist, setPersonaFields, notePersonaInChat, STOPPED_TEXT } from './state.js';
import { refreshPreview } from './pipeline.js';
import { renderAll } from './shell.js';
import { renderNotesTab } from './tab-notes.js';
import { mountNoteBox, noteBoxHasFocus } from './author-note.js';   // 只在函数体里调用
import { listPersonas, addPersona, switchPersona, updateCurrent, updatePersona, deletePersonas, exportPersonasFile, parsePersonasFile, mergePersonas,
    personasFileName, MAX_REMARK } from '../personas.js';
import { pickJson } from './importer.js';   // 循环依赖：只在函数体里调用

/** 界面状态（运行期的）：open = 展开着的人设 id（null = 还没画过，第一次画时只展开当前那个）；batch = 是否在多选模式；picked = 勾选的 id */
const view = { open: null, batch: false, picked: new Set() };

// ───────────────────────────── 搜索（只在内存，不写任何存储） ─────────────────────────────
// 搜索栏是模块里常驻的两个节点（输入框所在的一行 + 「没有找到」），重画时不会被换掉，所以打字不丢焦点；
// 过滤只是给现有的 <details> 藏 / 显并重排（appendChild 把节点挪到列表末尾，按顺序挪一遍就排好了），不重画。
const search = { open: false, bar: null, input: null, none: null };
const normQ = s => String(s ?? '').trim().toLowerCase();
/** 匹配层级：0 = 名字，1 = 备注，2 = 描述，-1 = 不匹配；空关键词 = 0（全匹配、不改顺序） */
function matchTier(p, q) {
    if (q === '') return 0;
    if (normQ(p.name).includes(q)) return 0;
    if (normQ(p.remark).includes(q)) return 1;
    if (normQ(p.description).includes(q)) return 2;
    return -1;
}
const searchQuery = () => (search.open && search.input ? normQ(search.input.value) : '');
/** 现在看得见的人设（按搜索关键词；搜索关着 = 全部）。批量「全选」用它：所见即所得 */
function shownPersonas(list) {
    const q = searchQuery();
    return list.filter(p => matchTier(p, q) >= 0);
}
/** 按关键词藏 / 显并按层级重排现有列表（同层保持原顺序）；不重画，所以输入框不丢焦点、展开区里正在改的字也不受影响 */
function applySearch() {
    const listEl = $('#persona-list');
    if (!listEl) return;
    const q = searchQuery();
    const list = listPersonas(state);
    const rows = list.map((p, i) => ({ p, i, t: matchTier(p, q), el: [...listEl.children].find(n => n.dataset?.id === p.id) })).filter(r => r.el);
    rows.sort((a, b) => (a.t < 0 ? 9 : a.t) - (b.t < 0 ? 9 : b.t) || a.i - b.i);
    for (const r of rows) { r.el.hidden = r.t < 0; listEl.append(r.el); }
    if (search.none) search.none.hidden = !(q !== '' && rows.length > 0 && rows.every(r => r.t < 0));
}
function buildSearch() {
    if (search.bar) return;
    search.input = h('input', { type: 'search', class: 'ph-me-input ph-find-input', 'data-fk': 'persona-search-input', placeholder: '搜索人设', 'aria-label': '搜索人设',
        autocomplete: 'off', enterkeyhint: 'search', oninput: () => applySearch() });
    const close = h('button', { type: 'button', class: 'btn ph-find-clear', 'data-fk': 'persona-search-close', 'aria-label': '关闭搜索', onclick: () => toggleSearch(false) }, '取消');
    search.bar = h('div', { class: 'ph-find-bar', 'data-fk': 'persona-search-bar' }, search.input, close);
    search.none = h('p', { class: 'dim', 'data-fk': 'persona-search-none', hidden: true, style: 'text-align:center;margin:12px 0' }, '没有找到');
}
function toggleSearch(on) {
    if (on === search.open) return;
    search.open = on;
    if (on) {
        buildSearch();
        $('#persona-bar').after(search.bar);
        $('#persona-list').before(search.none);
        search.input.focus({ preventScroll: true });
    } else {
        if (search.input) search.input.value = '';
        search.bar?.remove(); search.none?.remove();
    }
    document.querySelectorAll('[data-fk="persona-search"]').forEach(b => b.setAttribute('aria-pressed', String(on)));
    applySearch();
}

/** 现在能不能切换 / 新建 / 删除人设；能返回 null，不能返回原因（和 state.js 的 presetBlocked 同一个风格） */
export function personaBlocked() {
    if (ui.busy) return '正在生成回复，等它结束（或点「停止」）再切换人设';
    if (ui.switching) return '正在切换存档，稍等一下';
    if (persist.readOnly) return '存储处于只读状态（见页面顶上的说明），不能切换、新建或删除人设';
    if (persist.stopped) return STOPPED_TEXT;
    return null;
}

/**
 * 换了人设之后的善后：存起来、重画聊天区和预览。ui.rendered.clear 和以前改名字时一样——楼层按当前名字重新渲染。
 * 人设跟着存档走（types.js ChatRecord.personaId）：当前人设真的换成了另一个（「用它」、删掉当前的落到别的上；新建传 switched = true），
 * 当前存档改记新的那个（state.js notePersonaInChat）。只改名字 / 描述 / 备注不算；导入人设文件不换当前人设，也不算
 *（只有一个人设时导入会让第一项有了 id，那不是「换」）。
 */
function commit(r, { switched = false } = {}) {
    const before = state.activePersonaId;
    setPersonaFields(r);
    if (switched || (before !== undefined && state.activePersonaId !== undefined && before !== state.activePersonaId)) notePersonaInChat();
    ui.rendered.clear();
    save();
    renderAll();
}

function tryOp(fn) {
    const why = personaBlocked();
    if (why) { toast(why, 'error'); return; }
    fn();
}

/** 新人设的默认名字：「新人设」，重名就加序号 */
function freshName() {
    const names = new Set(listPersonas(state).map(p => p.name));
    if (!names.has('新人设')) return '新人设';
    let n = 2;
    while (names.has(`新人设 ${n}`)) n++;
    return `新人设 ${n}`;
}

/**
 * 导入酒馆「人设管理 → 备份」的文件（来自「人设」页的按钮，或拖进页面 / 「存档」页的导入…，由 importer.js 转进来）。
 * 合并而不是替换，不切换当前人设；导入名字、描述和备注（酒馆的 title）。形状不对、或现在不允许改人设时什么都不改。
 */
export function importPersonasJson(json) {
    const why = personaBlocked();
    if (why) { toast(why, 'error'); return; }
    const items = parsePersonasFile(json);
    if (!items) { toast('这不是酒馆的人设备份文件（要有 personas 和 persona_descriptions 两部分）', 'error'); return; }
    const { rec, added, skipped } = mergePersonas(state, items, uid);
    if (added) commit(rec);
    toast(`人设导入完成：新增 ${added} 个${skipped ? `，跳过 ${skipped} 个（本机已有名字、描述和备注都相同的）` : ''}。只导入了名字、描述和备注，头像、位置、绑定的世界书等没有导入`, added ? 'ok' : '');
}

// ───────────────────────────── 批量：导出 / 删除 ─────────────────────────────

function leaveBatch() {
    view.batch = false;
    view.picked.clear();
}

/** 导出勾选的那几个，放进同一个酒馆人设备份文件（酒馆的格式本来就是一个文件装多个人设，恢复时一次全读进去）。不改数据，只读标签页里也能用 */
function exportPicked() {
    const ids = [...view.picked];
    if (!ids.length) { toast('先勾选要导出的人设', 'error'); return; }
    const file = exportPersonasFile(state, ids);
    const n = Object.keys(file.personas).length;
    download(personasFileName(), JSON.stringify(file, null, 2));
    toast(`已导出 ${n} 个人设，格式和酒馆「人设管理 → 备份」一样（备注写在 title 里；没有头像，酒馆恢复时会补默认头像）`, 'ok');
    leaveBatch();
    renderPersonaTab();
}

/** 删除勾选的那几个：先确认一次；不能删到一个不剩（personas.js deletePersonas） */
function deletePicked() {
    tryOp(async () => {
        const list = listPersonas(state);
        const hit = list.filter(p => view.picked.has(p.id));
        if (!hit.length) { toast('先勾选要删除的人设', 'error'); return; }
        const ids = hit.map(p => p.id);
        if (!deletePersonas(state, ids)) { toast('至少要保留一个人设：不能把人设全删掉', 'error'); return; }
        const names = hit.map(p => `「${p.remark ? `${p.remark}（${p.name}）` : p.name}」`).join('');
        if (!await confirmBox(`删除 ${hit.length} 个人设：${names}？删掉之后找不回来（已经发出的楼层不受影响）。`, { title: '删除人设', ok: '删除', danger: true })) return;
        // 确认框开着的时候可能开始生成 / 变只读 / 人设被改过：重新判断，并按【现在】的 state 重新算删除结果（不用确认前算好的旧结果）
        const why = personaBlocked();
        if (why) { toast(why, 'error'); return; }
        const r = deletePersonas(state, ids);
        if (!r) { toast('至少要保留一个人设：不能把人设全删掉', 'error'); return; }
        for (const id of ids) view.open?.delete(id);
        leaveBatch();
        commit(r);
    });
}

// ───────────────────────────── 画 ─────────────────────────────

/** 首行工具条：平时是「新建」「导入」「批量」；多选模式下是「导出」「删除」「取消」和已选几个 */
function renderBar(locked) {
    const bar = $('#persona-bar');
    if (!view.batch) {
        bar.replaceChildren(
            h('button', { type: 'button', id: 'persona-new', disabled: locked, onclick: () => tryOp(() => {
                const id = uid();
                view.open = new Set([id]);   // 新建的那个就是当前的：只展开它
                commit(addPersona(state, { id, name: freshName() }), { switched: true });
            }) }, '新建'),
            h('button', { type: 'button', id: 'persona-import', disabled: locked, title: '导入酒馆的人设备份：合并进来，名字、描述和备注都相同的跳过',
                onclick: () => tryOp(() => pickJson(json => importPersonasJson(json))) }, '导入'),
            h('button', { type: 'button', id: 'persona-batch', title: '勾选几个人设，一起导出或删除', onclick: () => { view.batch = true; view.picked.clear(); renderPersonaTab(); } }, '批量'),
            h('button', { type: 'button', id: 'persona-search', 'data-fk': 'persona-search', 'aria-pressed': String(search.open), title: '搜索人设（名字、备注、描述）',
                onclick: () => toggleSearch(!search.open) }, '搜索'),
        );
        return;
    }
    const n = view.picked.size;
    const list = shownPersonas(listPersonas(state));   // 搜索开着时只算看得见的
    const all = list.length > 0 && list.every(p => view.picked.has(p.id));
    bar.replaceChildren(
        h('button', { type: 'button', id: 'persona-pick-all', disabled: !list.length, title: '全部勾上；已经全勾时再点就全不选',
            onclick: () => { view.picked.clear(); if (!all) for (const p of list) view.picked.add(p.id); renderPersonaTab(); } }, all ? '全不选' : '全选'),
        h('button', { type: 'button', id: 'persona-export', disabled: !n, title: '把勾选的人设导出成一个酒馆「人设管理 → 备份」文件', onclick: exportPicked }, '导出'),
        h('button', { type: 'button', id: 'persona-del', disabled: locked || !n, onclick: deletePicked }, '删除'),
        h('button', { type: 'button', id: 'persona-batch-cancel', onclick: () => { leaveBatch(); renderPersonaTab(); } }, '取消'),
        h('span', { class: 'dim', 'data-fk': 'persona-picked' }, `已选 ${n} 个`),
    );
}

/** 展开区里名字行最右侧的「当前」标记 / 「用它」按钮（收起的框头上不再放；当前是哪个靠框头的颜色看） */
function useControl(p, locked) {
    return p.active
        ? h('span', { class: 'persona-cur', 'data-fk': 'persona-cur' }, '当前')
        : h('button', { type: 'button', class: 'ghost persona-use', 'data-fk': 'persona-use', disabled: locked, title: '切换到这个人设',
            onclick: () => tryOp(() => { view.open = new Set([p.id]); commit(switchPersona(state, p.id)); }) }, '用它');
}

/** 非当前人设的三个输入框（现建的）：直接改列表里那一项，不切换当前人设 */
function otherFields(p, locked) {
    const edit = (patch, rerender) => {
        if (persist.readOnly || persist.stopped) return;   // 控件已禁用；这里只防万一（save 在只读时本来也什么都不写）
        setPersonaFields(updatePersona(state, p.id, patch));
        save();
        if (rerender) renderPersonaTab();   // 名字、备注改完要更新框头；描述每个字都存，不重画（不然光标会丢）
    };
    const name = h('input', { 'data-fk': 'persona-edit-name', size: 14, autocomplete: 'off', disabled: locked, onchange: e => edit({ name: e.target.value }, true) });
    name.value = p.name;
    const remark = h('input', { 'data-fk': 'persona-edit-remark', size: 14, autocomplete: 'off', maxLength: MAX_REMARK, placeholder: '可不填，用来区分重名的人设', disabled: locked,
        onchange: e => edit({ remark: e.target.value }, true) });
    remark.value = p.remark ?? '';
    const desc = h('textarea', { 'data-fk': 'persona-edit-desc', rows: 6, placeholder: '人设描述', disabled: locked, oninput: e => edit({ description: e.target.value }, false) });
    desc.value = p.description;
    return h('div', { class: 'persona-fields' },
        h('label', { class: 'inline' }, '名字 ', name, useControl(p, locked)),
        h('label', { class: 'inline' }, '备注 ', remark),
        desc);
}

/** 一个人设的框 */
function personaBox(p, locked) {
    const head = h('summary', { class: `persona-head${view.batch ? ' batch-row' : ''}${view.batch && view.picked.has(p.id) ? ' batch-picked' : ''}`, title: p.description ? p.description.slice(0, 120) : '（没有描述）' },
        view.batch ? h('input', { type: 'checkbox', 'data-fk': 'persona-pick', checked: view.picked.has(p.id), 'aria-label': '选中这个人设',
            onchange: e => { e.target.checked ? view.picked.add(p.id) : view.picked.delete(p.id); renderBar(locked); } }) : null,
        h('span', { class: 'persona-label', 'data-fk': 'persona-label' }, p.remark || p.name),
        p.remark ? h('span', { class: 'dim persona-sub', 'data-fk': 'persona-sub' }, p.name) : null,
    );
    // 批量模式下点框头（空白处或名字）= 切换勾选，不展开 / 收起；复选框自己照常工作
    head.addEventListener('click', e => {
        if (!view.batch) return;
        const t = e.target.closest('button, a, input, select, textarea, label');
        if (t && t !== head) return;
        e.preventDefault(); e.stopPropagation();   // <summary> 的默认动作是展开 / 收起
        const on = !view.picked.has(p.id);
        if (on) view.picked.add(p.id); else view.picked.delete(p.id);
        const cb = head.querySelector('input[type=checkbox]');
        if (cb) cb.checked = on;
        head.classList.toggle('batch-picked', on);
        renderBar(locked);
    }, true);
    const box = h('details', { class: p.active ? 'persona-item active' : 'persona-item', 'data-fk': 'persona-item', 'data-id': p.id,
        open: view.open.has(p.id) }, head);
    box.addEventListener('toggle', () => { box.open ? view.open.add(p.id) : view.open.delete(p.id); });
    // 当前那个：把常驻的输入框挪进来（名字行最右侧的「当前」每次重画时换新）；别的：现建一组
    if (p.active) {
        const nameRow = $('#persona-fields').querySelector('label.inline');
        nameRow.querySelectorAll('.persona-cur, .persona-use').forEach(n => n.remove());
        nameRow.append(useControl(p, locked));
    }
    box.append(h('div', { class: 'persona-body' }, p.active ? $('#persona-fields') : otherFields(p, locked)));
    return box;
}

export function renderPersonaTab() {
    const list = listPersonas(state);
    const locked = persist.readOnly || persist.stopped;   // 只读标签页：会改数据的控件整体禁用（导出照常）
    const ids = new Set(list.map(p => p.id));
    if (!view.open) view.open = new Set(list.filter(p => p.active).map(p => p.id));   // 第一次画：只展开当前在用的那个
    for (const id of view.picked) if (!ids.has(id)) view.picked.delete(id);            // 别处删掉 / 恢复备份换掉了的，不留在勾选里
    renderBar(locked);
    $('#persona-list').replaceChildren(...list.map(p => personaBox(p, locked)));
    if (search.open && search.bar && !search.bar.isConnected) { $('#persona-bar').after(search.bar); $('#persona-list').before(search.none); }
    applySearch();
    // 正在输入时不覆盖：后台触发的重画会把用户打到一半的字冲掉
    const name = $('#persona-name'), desc = $('#persona-desc'), remark = $('#persona-remark');
    if (document.activeElement !== name) name.value = state.persona.name;
    if (document.activeElement !== desc) desc.value = state.persona.description;
    if (document.activeElement !== remark) remark.value = state.persona.remark ?? '';
    name.disabled = desc.disabled = remark.disabled = locked;
    renderNotesTab();
    // 作者注释（当前存档的）：常驻小框挂在本页最下面。正在框里打字时不刷新（会打断输入法组字）；
    // 这期间要是存档换了，框自己在下一次输入时发现并改填成新存档的值（author-note.js commit）
    if (!noteBoxHasFocus()) mountNoteBox($('#an-slot'));
}

/** 绑定常驻控件的事件（app.js 的 bind() 里调一次） */
export function bindPersonaTab() {
    // 名字：改完（失焦 / 回车）才生效；空名字回到 User（和以前一样）
    $('#persona-name').addEventListener('change', e => commit(updateCurrent(state, { name: e.target.value })));
    // 备注：同样改完才生效（personas.js cleanRemark 去首尾空白、压成一行；空 = 去掉备注）。不影响发给模型的内容，但框头要跟着变，所以也走 commit
    $('#persona-remark').addEventListener('change', e => commit(updateCurrent(state, { remark: e.target.value })));
    // 描述：每个字都立刻写进 state（保存本身有防抖）：打完字马上切换存档的话，最后几个字才赶得上切换前的那次落盘
    $('#persona-desc').addEventListener('input', e => {
        setPersonaFields(updateCurrent(state, { description: e.target.value }));
        save(); refreshPreview();
    });
}
