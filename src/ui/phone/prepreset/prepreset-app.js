// 手机里的 Prepreset 应用（types.js「补记：Prepreset」）：从已有的预设里勾条目，拼成一套新预设。
//
// 三个画面：读取中 → 选编哪个（三个「新建」+ 三个库里已有的预设，点一套 = 复制它当底子）→ 主页（正在编的这套，一切以它显示的为准）。
// 来源在右侧抽屉里（prepreset-drawer.js）。
// 草稿在内存：回桌面、收起手机都留着，再进来还在主页。改过就自动暂存（见「自动暂存」一节），刷新后进应用直接接着编。
// 后退键：只有抽屉开着时多一层；主页后退 = 回桌面。这个应用不发任何模型请求。
// 删条目：行左滑露出右边的删除（card-swipe.js），鼠标右键出菜单；占位条目不能删。
//
// UI 模块之间有故意保留的循环依赖（phone.js → apps.js → 本文件 → phone.js 等）：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast, download } from '../../dom.js';
import { icon } from '../icons.js';
import { askPicks, askConfirm } from '../../dialog.js';
import { attachDragSort, dragHandle } from '../../drag-sort.js';
import { keepView } from '../../keep-view.js';
import { attachCardSwipe, resetCardSwipe, recentTouch } from '../../card-swipe.js';   // 叶子模块
import { openImportMenu, closeImportMenu } from '../../import-menu.js';
import { onPhoneShown, onAppHome, onAppBack, onAppLayers, phoneNavChanged, phoneView } from '../phone.js';
import { newPreDraft, copyPreDraft, listSources, replaceTarget, savePreDraft, exportPreDraft, stashPreDraft, loadStashedPreDraft, clearStashedPreDraft } from './prepreset-store.js';
import { movePreEntry, editPreEntry, removePreEntry, resetPreParams, isPreParamsFrom, listPreParams, preDraftName, packPreDraft, BUILTIN_ID, PRE_KINDS } from '../../../prepreset.js';
import { buildDrawer, paramsText, KIND_TAB } from './prepreset-drawer.js';

const KIND_NAME = { rp: 'RP 预设', chat: '聊天预设', book: '书评预设' };
const NEW_BUTTON = { rp: '新建 RP 预设', chat: '新建聊天预设', book: '新建书评预设' };

let draft = null;            // 正在编的草稿（PreDraft）
let loading = false;         // 正在读暂存 / 问要不要继续
let drawerOpen = false;
let working = false;         // 保存 / 暂存 / 导出进行中
let names = new Map();       // 'kind:id' → 预设名（条目上的「来自」用）
let pickLists = null;        // 选择页上列的已有预设（listSources()）；null = 还没读回来
let pickRound = 0;           // 每次重读 + 1：旧的那一轮读回来的作废
let autoTimer = 0;           // 还没触发的自动暂存
let stashed = null;          // 存储里那一格（或这份草稿刚建好时）的内容指纹：一样就不写；null = 上次没写成
let autoHold = false;        // 正在保存进库 / 丢弃：这期间不许把草稿又存回去
const AUTO_STASH_MS = 1000;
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
const isBase = from => from.kind === draft.kind && from.id === draft.baseId;

// ───────────────────────────── 画面 ─────────────────────────────

function paint() {
    el.toggle.hidden = !draft;
    el.body.dataset.page = draft ? 'main' : loading ? 'loading' : 'pick';
    resetCardSwipe();   // 旧行马上被换掉，滑开着的状态作废
    if (draft) keepView(el.body, () => el.body.replaceChildren(topBar(), summary(), entryList(), paramsBox()));
    else if (loading) el.body.replaceChildren(h('div', { class: 'dim' }, '正在读取……'));
    else el.body.replaceChildren(h('div', { class: 'pre-kinds' },
        h('p', { class: 'dim' }, '选择编辑：'),
        PRE_KINDS.map(kind => h('button', { type: 'button', class: 'btn pre-kind', 'data-fk': `pre-kind-${kind}`, onclick: () => start(newPreDraft(kind)) }, NEW_BUTTON[kind])),
        pickLists ? PRE_KINDS.map(baseSection) : null));
    if (draft) touched();   // 勾、删、拖、开关、恢复参数之后都会走到这里；内容没变的重画到时候自己跳过
}

// ───────────────────────────── 自动暂存 ─────────────────────────────

const fingerprint = d => JSON.stringify(packPreDraft(d));

/** 草稿可能改了：停手一会儿再存（连续改动只存最后一次） */
function touched() {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(autoStash, AUTO_STASH_MS);
}

/** 现在就存（定时器到了；或者离开应用、弹保存框、页面切到后台时补上）。和那一格里的一样就不写；写不了不打扰，草稿还在内存里 */
function autoStash() {
    clearTimeout(autoTimer);
    if (!draft || autoHold) return;
    const now = fingerprint(draft);
    if (now === stashed) return;
    stashed = now;
    // stashPreDraft 在返回前就把写入排进队了，之后的清空一定排在它后面
    stashPreDraft(draft).catch(e => { if (stashed === now) stashed = null; console.info('草稿没自动暂存上', message(e)); });
}

/** 选择页的一段：一个库里已有的预设。行的样子和抽屉里收起的预设行一样，点了就复制它当底子 */
function baseSection(kind) {
    const list = pickLists[kind];
    if (!list.length) return null;
    return h('section', { class: 'pre-bases', 'data-fk': `pre-bases-${kind}` },
        h('h3', null, KIND_NAME[kind]),
        h('div', { class: 'plist' }, list.map(info => {
            const pick = () => copy(info);
            return h('div', { class: 'pitem pre-src', 'data-source': `${kind}:${info.id}` },
                h('header', { role: 'button', tabIndex: 0, 'data-fk': 'pre-base', onclick: pick, onkeydown: e => { if (e.key === 'Enter') pick(); } },
                    h('span', { class: 'name' }, info.name),
                    info.builtin ? h('span', { class: 'badge' }, '默认') : null));
        })));
}

/** 读三个库给选择页用；每次回到这一页都重读 */
async function loadPickLists() {
    const mine = ++pickRound;
    let lists;
    try { lists = await listSources(); } catch (e) { toast(message(e), 'error'); return; }
    if (mine !== pickRound || draft || loading) return;
    pickLists = lists;
    paint();
}

const copy = ({ kind, id }) => once(async () => {
    let next;
    try { next = await copyPreDraft(kind, id); } catch (e) { loadPickLists(); throw e; }   // 多半是这套刚被删了：列表跟上
    if (!draft) start(next);   // 读的这会儿已经点了别的：不盖掉
});

/** 换草稿（新开、接着暂存的那份、null = 回到选种类） */
function start(next) {
    setDrawer(false);
    clearTimeout(autoTimer);
    draft = next;
    stashed = draft ? fingerprint(draft) : null;   // 刚建的、刚读回来的：改过第一处才开始自动存
    openKeys.clear();
    if (draft) drawer.reset(draft.kind);
    pickLists = null;
    paint();
    el.body.scrollTop = 0;
    if (draft) refreshNames(); else loadPickLists();
}

function topBar() {
    return h('div', { class: 'pre-top' },
        h('button', { type: 'button', class: 'btn', 'data-fk': 'pre-discard', onclick: discard }, '丢弃'),
        h('input', { type: 'text', class: 'pre-name', 'data-fk': 'pre-name', value: draft.name, placeholder: preDraftName({ ...draft, name: '' }), 'aria-label': '新预设的名字',
            oninput: e => { draft.name = e.target.value; touched(); } }),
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
    const name = h('input', { value: entry.name, 'data-fk': 'pre-entry-name', oninput: e => { editPreEntry(draft, key, { name: e.target.value }); label.textContent = entry.name || '（没有名字）'; touched(); } });
    const text = h('textarea', { spellcheck: false, 'data-fk': 'pre-entry-text', oninput: e => {
        const r = editPreEntry(draft, key, { content: e.target.value });
        if (!r.ok) { toast(r.error, 'error'); e.target.value = entry.content; }
        else touched();
    } });
    text.value = entry.content;
    return h('div', { class: 'body' },
        h('div', { class: 'row pre-edit-row' }, h('label', { class: 'inline' }, '名称', name)),
        text);
}

function paramsBox() {
    const { kind, id } = draft.paramsFrom;
    // 从抽屉里重新勾底子那套时拿到的是它现在的数字（可能后来改过），和记下的不一样就还能点「恢复底子的」
    const base = isPreParamsFrom(draft, draft.kind, draft.baseId) && JSON.stringify(listPreParams(draft.params)) === JSON.stringify(listPreParams(draft.baseParams));
    return h('div', { class: 'card pre-params', 'data-fk': 'pre-params' },
        h('b', null, '采样参数'),
        h('div', { class: 'dim', 'data-fk': 'pre-params-from' }, `取自：${base ? `底子（${draft.baseId === BUILTIN_ID ? '默认预设' : draft.baseName}）` : sourceLabel(kind, id)}`),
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
    clearTimeout(autoTimer);
    autoHold = true;
    try { await clearStashedPreDraft(); } catch (e) { toast(`暂存的那份没删掉：${message(e)}`, 'error'); } finally { autoHold = false; }
    start(null);
});

const save = () => once(async () => {
    const mine = draft;
    autoStash();
    const target = await replaceTarget(mine);   // 没有可替换的 = 那个选项灰着
    const picks = await askPicks({ fk: 'pre-save-dialog', title: '保存', okFk: 'pre-save-ok', cancelFk: 'pre-save-cancel', rows: [
        { label: '替换还是另存', options: [
            { text: target ? `替换原本的「${target.name}」预设` : '替换原本的预设', value: true, fk: 'pre-save-replace', disabled: !target },
            { text: '另存为新预设', value: false, fk: 'pre-save-new' }] },
        { label: '存到哪里', options: [
            { text: `保存到${mine.kind === 'rp' ? ' ' : ''}${KIND_NAME[mine.kind]}库`, value: 'library', fk: 'pre-save-library' },
            { text: '导出', value: 'export', fk: 'pre-save-export' }] },
    ] });
    if (!picks || draft !== mine) return;
    const [replace, where] = picks;
    if (where === 'export') {
        const { file, fileName } = await exportPreDraft(mine, replace ? target.name : undefined);   // 「替换」只借用原来的名字，库不动
        download(fileName, JSON.stringify(file, null, 2));
        return;
    }
    clearTimeout(autoTimer);
    autoHold = true;
    let saved;
    try { saved = await savePreDraft(mine, { replace }); }
    catch (e) { autoHold = false; touched(); throw e; }   // 没存进库：草稿照常自动暂存
    autoHold = false;
    toast(replace ? `已替换《${saved.name}》` : `已保存为《${saved.name}》`, 'ok');
    start(null);
});

const stash = () => once(async () => {
    clearTimeout(autoTimer);
    const now = fingerprint(draft);
    await stashPreDraft(draft);
    stashed = now;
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
    onPhoneShown(view => {
        if (view === app.id && phoneView() === app.id) enter().catch(e => { loading = false; toast(message(e), 'error'); paint(); });
        else if (view !== app.id) autoStash();   // 回桌面 / 后退出去
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') autoStash(); });
    onAppHome(app.id, () => setDrawer(false));
    onAppBack(app.id, () => { if (!drawerOpen) return false; setDrawer(false); return true; });
    onAppLayers(app.id, () => (drawerOpen ? [{ id: 'drawer', close: () => setDrawer(false) }] : []));
    return section;
}
