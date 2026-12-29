// 手机里的 Prepreset 应用（types.js「补记：Prepreset」）：从已有的预设里勾条目，拼成一套新预设。
//
// 三个画面：读取中 → 选种类 → 主页（正在编的这套，一切以它显示的为准）。来源在右侧抽屉里（prepreset-drawer.js）。
// 草稿只在内存：回桌面、收起手机都留着，再进来还在主页；刷新才丢（点过「暂存」的那一格除外，进应用时问要不要接着编）。
// 后退键：只有抽屉开着时多一层；主页后退 = 回桌面。这个应用不发任何模型请求。
// 删条目：行左滑露出右边的删除（card-swipe.js），鼠标右键出菜单；占位条目不能删。
//
// UI 模块之间有故意保留的循环依赖（phone.js → apps.js → 本文件 → phone.js 等）：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast, download } from '../../dom.js';
import { icon } from '../icons.js';
import { askChoice, askConfirm } from '../../dialog.js';
import { attachDragSort, dragHandle } from '../../drag-sort.js';
import { keepView } from '../../keep-view.js';
import { attachCardSwipe, resetCardSwipe, recentTouch } from '../../card-swipe.js';   // 叶子模块
import { openImportMenu, closeImportMenu } from '../../import-menu.js';
import { onPhoneShown, onAppHome, onAppBack, onAppLayers, phoneNavChanged, phoneView } from '../phone.js';
import { newPreDraft, listSources, savePreDraft, exportPreDraft, stashPreDraft, loadStashedPreDraft, clearStashedPreDraft } from './prepreset-store.js';
import { movePreEntry, editPreEntry, removePreEntry, resetPreParams, isPreParamsFrom, preDraftName, BUILTIN_ID, PRE_KINDS } from '../../../prepreset.js';
import { buildDrawer, paramsText, KIND_TAB } from './prepreset-drawer.js';

const KIND_NAME = { rp: 'RP 预设', chat: '聊天预设', book: '书评预设' };

let draft = null;            // 正在编的草稿（PreDraft）
let loading = false;         // 正在读暂存 / 问要不要继续
let drawerOpen = false;
let working = false;         // 保存 / 暂存 / 导出进行中
let names = new Map();       // 'kind:id' → 预设名（条目上的「来自」用）
const openKeys = new Set();  // 主页展开着的条目
const el = {};
let drawer = null;

const message = e => e?.message ?? String(e);

function setDrawer(on) {
    on = Boolean(on && draft);
    if (on === drawerOpen) return;
    drawerOpen = on;
    el.stage.classList.toggle('open', on);
    el.toggle.setAttribute('aria-expanded', String(on));
    if (on) drawer.refresh().then(refreshNames);
    phoneNavChanged();
}

/** 读一遍三个库的预设名（条目上标来源用）；变了才重画。抽屉导入了新的一套之后也要调 */
export async function refreshNames() {
    let lists;
    try { lists = await listSources(); } catch (e) { console.warn('预设名没读出来', message(e)); return; }
    const next = new Map(Object.values(lists).flat().map(s => [`${s.kind}:${s.id}`, s.name]));
    if (next.size === names.size && [...next].every(([k, v]) => names.get(k) === v)) return;
    names = next;
    if (draft && !el.body.contains(document.activeElement)) paint();
}

const sourceLabel = (kind, id) => `${KIND_TAB[kind]} · ${names.get(`${kind}:${id}`) ?? '（已经删掉的预设）'}`;
/** 底子自己的条目不标来源 */
const isBase = from => from.kind === draft.kind && from.id === BUILTIN_ID;

// ───────────────────────────── 画面 ─────────────────────────────

function paint() {
    el.toggle.hidden = !draft;
    el.body.dataset.page = draft ? 'main' : loading ? 'loading' : 'pick';
    resetCardSwipe();   // 旧行马上被换掉，滑开着的状态作废
    if (draft) keepView(el.body, () => el.body.replaceChildren(topBar(), summary(), entryList(), paramsBox()));
    else if (loading) el.body.replaceChildren(h('div', { class: 'dim' }, '正在读取……'));
    else el.body.replaceChildren(h('div', { class: 'pre-kinds' },
        h('p', { class: 'dim' }, '选择编辑：'),
        PRE_KINDS.map(kind => h('button', { type: 'button', class: 'btn pre-kind', 'data-fk': `pre-kind-${kind}`, onclick: () => start(newPreDraft(kind)) }, KIND_NAME[kind]))));
}

/** 换草稿（新开、接着暂存的那份、null = 回到选种类） */
function start(next) {
    setDrawer(false);
    draft = next;
    openKeys.clear();
    if (draft) drawer.reset(draft.kind);
    paint();
    el.body.scrollTop = 0;
    if (draft) refreshNames();
}

function topBar() {
    return h('div', { class: 'pre-top' },
        h('button', { type: 'button', class: 'btn', 'data-fk': 'pre-discard', onclick: discard }, '丢弃'),
        h('input', { type: 'text', class: 'pre-name', 'data-fk': 'pre-name', value: draft.name, placeholder: preDraftName({ ...draft, name: '' }), 'aria-label': '新预设的名字',
            oninput: e => { draft.name = e.target.value; } }),
        h('button', { type: 'button', class: 'btn primary', 'data-fk': 'pre-save', onclick: save }, '保存'),
        h('button', { type: 'button', class: 'btn', 'data-fk': 'pre-stash', onclick: stash }, '暂存'));
}

const summary = () => h('div', { class: 'dim pre-summary' }, `${KIND_NAME[draft.kind]} · ${draft.entries.filter(e => e.enabled).length} / ${draft.entries.length} 个条目启用`);

function entryList() {
    const list = h('div', { class: 'plist', 'data-fk': 'pre-list' }, draft.entries.map(entryRow));
    attachDragSort(list, { item: '.pitem', handle: '.drag-handle', onMove: (from, to) => { if (movePreEntry(draft, from, to)) paint(); },
        ids: () => draft?.entries.map(e => e.key) ?? [], scope: () => draft });
    return list;
}

function entryRow(entry) {
    const { key } = entry, open = openKeys.has(key);
    const label = h('span', { class: 'pre-label' }, entry.name || '（没有名字）');
    const locked = entry.marker && draft.kind === 'chat';   // Chat 的占位不能开关
    const remove = () => {
        resetCardSwipe(); closeImportMenu();
        if (removePreEntry(draft, key)) { openKeys.delete(key); paint(); }
    };
    const head = h('header', null,
        h('input', { type: 'checkbox', checked: entry.enabled, disabled: locked, 'aria-label': '启用',
            onchange: e => { editPreEntry(draft, key, { enabled: e.target.checked }); paint(); } }),
        h('span', { class: 'name', onclick: () => { if (open) openKeys.delete(key); else openKeys.add(key); paint(); } },
            label, entry.from && !isBase(entry.from) ? h('small', { class: 'dim pre-from' }, `来自：${sourceLabel(entry.from.kind, entry.from.id)}`) : null),
        entry.marker ? h('span', { class: 'badge' }, '占位') : draft.kind === 'chat' ? null : h('span', { class: `badge role-${entry.role}` }, entry.role),
        entry.depth === null ? null : h('span', { class: 'badge on' }, `@深度 ${entry.depth}`),
        dragHandle(draft.entries.length < 2),
        entry.marker ? null : h('button', { type: 'button', class: 'btn danger arch-swipe-act arch-swipe-end', 'data-fk': 'pre-remove', title: '删除', 'aria-label': '删除', onclick: remove }, icon('trash')));
    if (!entry.marker) {
        attachCardSwipe(head);   // 要在别的点击监听之前挂
        head.addEventListener('contextmenu', e => {
            if (e.pointerType === 'touch' || recentTouch()) return;
            e.preventDefault();
            openImportMenu(head, [{ label: '删除', fk: `ctx-pre-del:${key}`, danger: true, onSelect: remove }], { at: { x: e.clientX, y: e.clientY } });
        });
    }
    const row = h('div', { class: `pitem${entry.enabled ? '' : ' disabled'}`, 'data-key': key }, head);
    if (open) row.append(entryEditor(entry, label));
    return row;
}

function entryEditor(entry, label) {
    if (entry.marker) return h('div', { class: 'body' }, h('div', { class: 'dim' }, '占位条目：内容在拼装时自动填入（角色描述、世界书、聊天记录等），这里只决定它放在哪。'));
    const { key } = entry;
    // 每个字立刻进草稿、不整页重画（重画会把正点着的按钮换掉）：名字只改行头那几个字
    const name = h('input', { value: entry.name, 'data-fk': 'pre-entry-name', oninput: e => { editPreEntry(draft, key, { name: e.target.value }); label.textContent = entry.name || '（没有名字）'; } });
    const text = h('textarea', { spellcheck: false, 'data-fk': 'pre-entry-text', oninput: e => {
        const r = editPreEntry(draft, key, { content: e.target.value });
        if (!r.ok) { toast(r.error, 'error'); e.target.value = entry.content; }
    } });
    text.value = entry.content;
    return h('div', { class: 'body' },
        h('div', { class: 'row pre-edit-row' }, h('label', { class: 'inline' }, '名称', name)),
        text);
}

function paramsBox() {
    const { kind, id } = draft.paramsFrom;
    const base = isPreParamsFrom(draft, draft.kind, BUILTIN_ID);
    return h('div', { class: 'card pre-params', 'data-fk': 'pre-params' },
        h('b', null, '采样参数'),
        h('div', { class: 'dim', 'data-fk': 'pre-params-from' }, `取自：${base ? '底子（默认预设）' : sourceLabel(kind, id)}`),
        h('div', { 'data-fk': 'pre-params-list' }, paramsText(draft.params)),
        h('button', { type: 'button', class: 'btn', 'data-fk': 'pre-params-reset', disabled: base, onclick: () => { resetPreParams(draft); paint(); } }, '恢复底子的'));
}

// ───────────────────────────── 顶上那一排 ─────────────────────────────

async function once(fn) {
    if (working) return;
    working = true;
    try { await fn(); } catch (e) { toast(message(e), 'error'); } finally { working = false; }
}

const discard = () => once(async () => {
    const mine = draft;
    if (!await askConfirm({ title: '丢弃这份草稿？', text: '这份草稿和已经暂存的那份都会删掉。', ok: '丢弃', fk: 'pre-discard-dialog', okFk: 'pre-discard-ok', cancelFk: 'pre-discard-cancel', panelClass: '' })) return;
    if (draft !== mine) return;
    // 清不掉（只读、正在恢复……）：说原因；内存里的这份照样扔掉，不然只读时永远回不到选种类那一页
    try { await clearStashedPreDraft(); } catch (e) { toast(`暂存的那份没删掉：${message(e)}`, 'error'); }
    start(null);
});

const save = () => once(async () => {
    const mine = draft;
    const choice = await askChoice({ fk: 'pre-save-dialog', title: '保存', buttons: [
        { text: `保存至 ${KIND_NAME[mine.kind]}库`, value: 'library', fk: 'pre-save-library', primary: true },
        { text: '导出文件', value: 'export', fk: 'pre-save-export' },
        { text: '取消', value: null, fk: 'pre-save-cancel' },
    ] });
    if (!choice || draft !== mine) return;
    if (choice === 'export') {
        const { file, fileName } = await exportPreDraft(mine);
        download(fileName, JSON.stringify(file, null, 2));
        return;
    }
    const saved = await savePreDraft(mine);
    toast(`已保存为《${saved.name}》`, 'ok');
    start(null);
});

const stash = () => once(async () => {
    await stashPreDraft(draft);
    toast('已暂存', 'ok');
});

// ───────────────────────────── 进应用 ─────────────────────────────

/** 进到应用：内存里有草稿就接着编；没有而有暂存的就直接进那一份；都没有才是选种类。想新开 = 点「丢弃」 */
async function enter() {
    if (draft) { paint(); refreshNames(); return; }
    if (loading) return;
    loading = true;
    paint();
    let next = null;
    try { next = await loadStashedPreDraft(); } finally { loading = false; }
    start(next);
}

/** apps.js 遇到 prepreset 时调：建整个应用的画面（只建一次） */
export function buildPrepresetView(app, nav) {
    el.back = h('button', { class: 'ph-back', type: 'button', 'aria-label': '返回桌面', title: '返回桌面', onclick: nav.back }, icon('back'));
    el.toggle = h('button', { class: 'ph-back pre-toggle', type: 'button', hidden: true, 'data-fk': 'pre-toggle', 'aria-label': '来源预设', title: '来源预设', 'aria-expanded': 'false', onclick: () => setDrawer(!drawerOpen) }, '☰');
    el.body = h('div', { class: 'ph-app-body ph-settings pre-body' });
    drawer = buildDrawer({ draft: () => draft, changed: paint, isOpen: () => drawerOpen });
    el.stage = h('div', { class: 'pre-stage' }, el.body, h('div', { class: 'pre-mask', 'data-fk': 'pre-mask', onclick: () => setDrawer(false) }), drawer.el);
    const section = h('section', { class: 'ph-view ph-app ph-prepreset-app', 'data-view': app.id, hidden: true },
        h('header', { class: 'ph-app-head' }, el.back, h('h2', { class: 'ph-app-title' }, app.name), el.toggle), el.stage);
    onPhoneShown(view => { if (view === app.id && phoneView() === app.id) enter().catch(e => { loading = false; toast(message(e), 'error'); paint(); }); });
    onAppHome(app.id, () => setDrawer(false));
    onAppBack(app.id, () => { if (!drawerOpen) return false; setDrawer(false); return true; });
    onAppLayers(app.id, () => (drawerOpen ? [{ id: 'drawer', close: () => setDrawer(false) }] : []));
    return section;
}
