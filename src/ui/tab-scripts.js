// 检查器「脚本」页：当前角色卡自带的酒馆助手脚本（第 1 期：看、开关、新增、删除、改代码、导入导出；第 2 期：运行状态、日志、重新运行）。
// 数据层在 src/scripts.js（解析、规范化、导出时合并回卡的原始 JSON），契约见 types.js Card.scripts。
// 运行在 ui/script-host.js（一张卡一个沙箱）：这里改完脚本调 restartScripts()（启用的脚本或代码变了才重建沙箱）。
//
// 数据存在哪：卡记录的 state.card.scripts。【缺省 = 跟着 raw】：没有这个键时现场从卡的原始 JSON 解析（cardScripts），
// 第一次改动时（ownTree）才把整棵树写进 state.card.scripts，之后照常 save()。导出卡时 card-export.js 合并回 data.extensions.tavern_helper。
// 脚本不进拼装，所以改完只存盘、重画本页、通知 script-host，不用让聊天区 / 预览 / 记忆失效。
//
// 界面（照「人设」「世界书」页精简后的样子）：首行「新增」「导入」「批量」「重新运行」；一行灰字安全告知（用户定的，不弹窗）；
// 只读标签页再多一行「只读标签页不运行脚本」；
// 每个脚本一个可折叠的框（框头：启用开关、名字、按钮数、没保存的标记 •），文件夹是一个带开关的框，里面是它的脚本。
// 框头还有一个运行状态的小点（运行中 / 出错 / 没启用 / 这个标签页不运行，悬停看文字）。页面最下面一个可折叠的「日志」：按脚本过滤、可清空，
// 条目就是手机 Settings 前端卡日志的同一份 ui.frameLog（带 scriptId 的那些），不另造一套。
// 展开后：名字、说明、代码编辑器、「保存」「还原」「导出」「删除」。名字 / 说明 / 代码先改在草稿里（drafts，内存里，刷新就丢），点「保存」或 Ctrl+S 才写进卡。
// 批量：进入后点框头整块即选中，工具条换成「全选」「导出」「删除」「取消」。
//
// 代码编辑器是零依赖的 textarea：Tab 缩进两格、选中多行时整块缩进，Shift+Tab 反缩进，Esc 之后的下一次 Tab 让出焦点（键盘用户能离开），
// Ctrl / Cmd+S 保存。不做语法高亮。几百 KB 的代码只在展开时才放进 textarea。
//
// 重画：后台的 renderAll 会频繁调到这里。框里有打到一半的草稿、点「保存」前焦点刚离开文本框（app.js 的 focusout 会补一次重画）——
// 整页重建会把按钮换掉、点击落空。所以先比一份「画面签名」（树、开关状态、展开、批量勾选），没变就不重建（lastSig）。
// UI 模块之间有循环依赖：这个文件顶层不调用任何从兄弟 ui 模块导入的函数。

import { $, h, toast, uid, download } from './dom.js';
import { confirmBox } from './dialog.js';   // 页内确认框（叶子模块，代替原生 confirm）
import { selectBar } from './select-bar.js';   // 批量模式那一排按钮（叶子模块，人设页 / 世界书页共用）
import { state, ui, save, persist, STOPPED_TEXT } from './state.js';
import { restoreActive } from './backup.js';   // 循环依赖：只在函数体里调用
import { cardScripts, newScript, parseScriptFile, scriptFileObject, flattenScripts, enabledScriptsOf } from '../scripts.js';
import { safeFileName } from '../card-export.js';
import { restartScripts, reconcileScripts, scriptStatus, scriptsRunState, floatHidden, setFloatHidden, trustedNow, setTrusted, retrust } from './script-host.js';   // 循环依赖：只在函数体里调用
import { askTrust, inSealedVaultMode, canOfferVaultHint } from './trust-confirm.js';
import { scriptsWantPage } from '../script-trust.js';
import { logLineText, renderMiscLog } from './tab-misc.js';   // 同上

/** 每张卡（state.card 对象）一份的界面状态：展开的 id、草稿。换卡 / 重新读档换了对象，自然清掉 */
const perCard = new WeakMap();
function cardView() {
    let v = perCard.get(state.card);
    if (!v) { v = { open: new Set(), drafts: new Map() }; perCard.set(state.card, v); }
    return v;
}
/** 批量模式（不分卡；换卡时勾选里不存在的 id 自动去掉） */
const batch = { on: false, picked: new Set() };
let lastSig = null;

/** 现在能不能改脚本；能返回 null，不能返回原因 */
export function scriptsBlocked() {
    if (!state.card) return '还没有角色卡';
    if (persist.readOnly) return '存储处于只读状态（另一个标签页正在写，见页面顶上的说明），不能改脚本';
    if (persist.stopped) return STOPPED_TEXT;
    if (persist.paused || restoreActive()) return '正在从备份恢复，稍等一下再改脚本';
    if (ui.switching) return '正在切换存档，稍等一下';
    if (ui.busy) return '正在生成回复，等它结束（或点「停止」）再改脚本';
    return null;
}

function guarded(fn) {
    return (...args) => {
        const why = scriptsBlocked();
        if (why) { toast(why, 'error'); renderScriptsTab(true); return; }
        fn(...args);
    };
}

/** 要改了：把现在的树写进 state.card.scripts（第一次改动时才写，之前一直跟着 raw）。script-host.js 写回脚本自己改的按钮时也用它 */
function ownTree() {
    if (!Array.isArray(state.card.scripts)) state.card.scripts = structuredClone(cardScripts(state.card));
    return state.card.scripts;
}
export const ownScriptTree = ownTree;

/** 在树里找一个条目：{item, list（它所在的数组）, folder（所在文件夹，顶层为 null）} */
function locate(tree, id) {
    for (const t of tree) {
        if (t.id === id) return { item: t, list: tree, folder: null };
        if (t.type === 'folder') for (const s of t.scripts) if (s.id === id) return { item: s, list: t.scripts, folder: t };
    }
    return null;
}

function commit() { save(); renderScriptsTab(true); restartScripts(); }

const displayName = s => s.name || '(未命名)';
const isDirty = (s, d) => !!d && (d.name !== s.name || d.info !== s.info || d.content !== s.content);

// ───────────────────────────── 操作 ─────────────────────────────

const toggleEnabled = guarded((id, on) => {
    const hit = locate(ownTree(), id);
    if (hit) hit.item.enabled = on;
    commit();
});

/** 改一个脚本的按钮设置（整体开关、每个按钮的名字 / 显示 / 删除 / 新增）：马上写进卡，不重建沙箱（script-host 只推过去、重画按钮排） */
const setButtons = guarded((id, fn) => {
    const hit = locate(ownTree(), id);
    if (!hit) return;
    const b = hit.item.button ?? {};
    hit.item.button = fn({ ...b, enabled: b.enabled !== false, buttons: (Array.isArray(b.buttons) ? b.buttons : []).map(x => ({ ...x })) });
    commit();
});

const addScript = guarded(() => {
    const s = newScript(uid());
    ownTree().push(s);
    cardView().open.add(s.id);
    commit();
});

/** 保存草稿（名字、说明、代码）。不重画整页：焦点可能还在代码框里（Ctrl+S），只更新框头 */
function saveDraft(id) {
    const why = scriptsBlocked();
    if (why) { toast(why, 'error'); return null; }
    const v = cardView();
    const d = v.drafts.get(id);
    const hit = locate(ownTree(), id);
    if (!d || !hit) return null;
    // 「允许直接操作页面」开着时：用户自己改的代码不算「没看过的新代码」，保存后按新代码重记指纹（否则一保存就被自动关掉）。
    // 改之前先问清楚现在是不是有效的——改完再问就已经对不上了
    const wasTrusted = trustedNow();
    hit.item.name = d.name; hit.item.info = d.info; hit.item.content = d.content;
    v.drafts.delete(id);
    save();
    retrust(wasTrusted);
    restartScripts();   // 这个脚本在运行就重建沙箱；没开的不动（script-host 比较启用的脚本和代码）
    return hit.item;   // 写进卡里的那个对象（第一次改动时树刚被拷进 state.card.scripts，和画面上的不是同一个）
}

async function deleteOne(id) {
    const why = scriptsBlocked();
    if (why) { toast(why, 'error'); return; }
    const hit = locate(cardScripts(state.card), id);
    if (!hit) return;
    const askedCard = persist.cardId;
    if (!await confirmBox(`删除脚本「${displayName(hit.item)}」？删掉就找不回来了（可以先点「导出」留一份）。`, { title: '删除脚本', ok: '删除', danger: true })) return;
    // 确认框开着的时候可能切了卡 / 变只读 / 开始生成：重新判断，并在现在的树里重新找这个脚本
    const why2 = scriptsBlocked();
    if (why2) { toast(why2, 'error'); return; }
    if (persist.cardId !== askedCard) return void toast('角色卡已经换了，这次没有删除', 'error');
    if (!locate(cardScripts(state.card), id)) return;
    removeIds([id]);
    commit();
}

/** 从树里删掉这些 id（文件夹连同里面的脚本） */
function removeIds(ids) {
    const set = new Set(ids);
    const tree = ownTree();
    const v = cardView();
    for (let i = tree.length - 1; i >= 0; i--) {
        const t = tree[i];
        if (set.has(t.id)) { tree.splice(i, 1); v.drafts.delete(t.id); if (t.type === 'folder') for (const s of t.scripts) v.drafts.delete(s.id); continue; }
        if (t.type === 'folder') for (let j = t.scripts.length - 1; j >= 0; j--) if (set.has(t.scripts[j].id)) { v.drafts.delete(t.scripts[j].id); t.scripts.splice(j, 1); }
    }
}

const fileNameOf = item => safeFileName(`酒馆助手脚本-${item.name || '未命名'}`, 'json');
/** 导出成酒馆助手的脚本 / 文件夹文件（导出的是已保存的版本，不含草稿）。不改数据，只读时也能用 */
const exportItem = item => download(fileNameOf(item), JSON.stringify(scriptFileObject(item), null, 2));

/** 导入酒馆助手导出的脚本 / 文件夹 JSON（可多选）：加在最外层末尾，导入的先关着（酒馆助手也这样）、id 换新 */
const importFiles = guarded(() => {
    const input = h('input', { type: 'file', accept: '.json,application/json', multiple: true });
    input.addEventListener('change', async () => {
        const files = [...input.files];
        if (!files.length) return;
        const why = scriptsBlocked();   // 选文件这段时间里可能开始了生成 / 恢复
        if (why) { toast(why, 'error'); return; }
        const cardAtStart = state.card;
        const got = [], bad = [];
        for (const f of files) {
            try {
                const items = parseScriptFile(JSON.parse(await f.text()), uid);
                if (items) got.push(...items); else bad.push(`「${f.name}」不是酒馆助手的脚本文件`);
            } catch (e) { bad.push(`「${f.name}」读不出来：${e.message}`); }
        }
        if (state.card !== cardAtStart || scriptsBlocked()) { toast('读文件期间换了卡或开始了别的操作，没有导入', 'error'); return; }
        if (got.length) {
            ownTree().push(...got);
            commit();
        }
        const n = got.reduce((k, t) => k + (t.type === 'folder' ? t.scripts.length : 1), 0);
        if (got.length) toast(`已导入 ${n} 个脚本${got.some(t => t.type === 'folder') ? '（含文件夹）' : ''}，导入的先关着`, 'ok');
        for (const b of bad) toast(b, 'error');
    });
    input.click();
});

// ───────────────────────────── 批量 ─────────────────────────────

function leaveBatch() { batch.on = false; batch.picked.clear(); }

function batchExport() {
    const tree = cardScripts(state.card);
    const items = [];
    for (const t of tree) {
        if (batch.picked.has(t.id)) { items.push(t); continue; }   // 选了文件夹：整个文件夹一个文件
        if (t.type === 'folder') for (const s of t.scripts) if (batch.picked.has(s.id)) items.push(s);
    }
    if (!items.length) { toast('先勾选要导出的脚本', 'error'); return; }
    for (const it of items) exportItem(it);
    leaveBatch();
    renderScriptsTab(true);
}

const batchDelete = guarded(async () => {
    const askedCard = persist.cardId;
    const tree = cardScripts(state.card);
    const names = [];
    for (const t of tree) {
        if (batch.picked.has(t.id)) names.push(t.type === 'folder' ? `文件夹「${displayName(t)}」（${t.scripts.length} 个脚本）` : `「${displayName(t)}」`);
        else if (t.type === 'folder') for (const s of t.scripts) if (batch.picked.has(s.id)) names.push(`「${displayName(s)}」`);
    }
    if (!names.length) { toast('先勾选要删除的脚本', 'error'); return; }
    if (!await confirmBox(`删除 ${names.join('、')}？删掉就找不回来了（可以先导出留一份）。`, { title: '删除脚本', ok: '删除', danger: true })) return;
    // 确认框开着的时候可能切了卡 / 变只读 / 开始生成：重新判断（removeIds 按 id 在现在的树里删，已经不在的跳过）
    const why2 = scriptsBlocked();
    if (why2) { toast(why2, 'error'); return; }
    if (persist.cardId !== askedCard) return void toast('角色卡已经换了，这次没有删除', 'error');
    removeIds([...batch.picked]);
    leaveBatch();
    commit();
});

// ───────────────────────────── 代码编辑器 ─────────────────────────────

/** 在光标处插入文字：优先 execCommand（能撤销），不行再 setRangeText（不进撤销栈，手动发 input） */
function insertText(ta, text) {
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch { ok = false; }
    if (!ok) {
        ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

/** Tab / Shift+Tab：没选中时插两个空格；选中了（或反缩进）时把涉及的整行一起缩进 / 反缩进两格 */
function indent(ta, outdent) {
    const v = ta.value, a = ta.selectionStart, b = ta.selectionEnd;
    if (!outdent && a === b) { insertText(ta, '  '); return; }
    const start = v.lastIndexOf('\n', a - 1) + 1;
    const stop = b > a && v[b - 1] === '\n' ? b - 1 : b;   // 选区停在下一行行首：那一行不算
    const nl = v.indexOf('\n', stop);
    const end = nl < 0 ? v.length : nl;
    const lines = v.slice(start, end).split('\n');
    const out = lines.map(l => (outdent ? l.replace(/^( {1,2}|\t)/, '') : '  ' + l));
    const block = out.join('\n');
    if (block === lines.join('\n')) return;
    ta.setSelectionRange(start, end);
    insertText(ta, block);
    const d0 = out[0].length - lines[0].length;
    const na = Math.max(start, a + d0);
    const nb = a === b ? na : b + (block.length - (end - start));
    ta.setSelectionRange(na, Math.max(na, nb));
}

/** 代码框：等宽、不换行、行数够用（最多 30 行，再多滚动）。tabOut：按过 Esc，下一次 Tab 让浏览器挪焦点 */
function codeEditor(value, locked, onInput, onSave) {
    const lines = Math.min(30, Math.max(6, (value.match(/\n/g)?.length ?? 0) + 2));
    const ta = h('textarea', { class: 'scr-code', 'data-fk': 'scr-code', rows: lines, readOnly: locked,
        autocomplete: 'off', 'aria-label': '脚本代码', oninput: onInput });
    ta.setAttribute('wrap', 'off');
    ta.spellcheck = false;   // h() 会跳过值为 false 的属性，这里直接设
    ta.value = value;
    let tabOut = false;
    ta.addEventListener('blur', () => { tabOut = false; });
    ta.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'S')) { e.preventDefault(); onSave(); return; }
        if (e.key === 'Escape') { tabOut = true; return; }
        if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) { if (e.key !== 'Shift') tabOut = false; return; }
        if (tabOut || ta.readOnly) { tabOut = false; return; }   // 让出 Tab：焦点照常移走
        e.preventDefault();
        indent(ta, e.shiftKey);
    });
    return ta;
}

// ───────────────────────────── 画 ─────────────────────────────

/** 框头上和批量有关的处理：批量模式下点框头（空白、名字）= 勾选 / 取消，不展开；开关、复选框照常 */
function batchHead(head, id) {
    head.addEventListener('click', e => {
        if (!batch.on) return;
        const t = e.target.closest('button, a, input, select, textarea, label');
        if (t && t !== head) return;
        e.preventDefault(); e.stopPropagation();
        const on = !batch.picked.has(id);
        if (on) batch.picked.add(id); else batch.picked.delete(id);
        const cb = head.querySelector('[data-fk="scr-pick"]');
        if (cb) cb.checked = on;
        head.classList.toggle('batch-picked', on);
        renderBar(!!scriptsBlocked());
        lastSig = viewSig();
    }, true);
}

function pickBox(id) {
    return batch.on ? h('input', { type: 'checkbox', 'data-fk': 'scr-pick', checked: batch.picked.has(id), 'aria-label': '选中',
        onchange: e => { e.target.checked ? batch.picked.add(id) : batch.picked.delete(id); e.target.closest('summary')?.classList.toggle('batch-picked', e.target.checked); renderBar(!!scriptsBlocked()); lastSig = viewSig(); } }) : null;
}

function enableBox(item, locked) {
    return h('input', { type: 'checkbox', 'data-fk': 'scr-enable', checked: item.enabled, disabled: locked,
        title: item.enabled ? '已启用' : '已关闭', 'aria-label': '启用',
        onchange: e => toggleEnabled(item.id, e.target.checked) });
}

/** 一个脚本的框 */
function scriptBox(s, locked) {
    const v = cardView();
    const nameEl = h('span', { class: 'scr-name', 'data-fk': 'scr-name' }, displayName(s));
    const dot = h('span', { class: 'scr-dirty', 'data-fk': 'scr-dirty', title: '有没保存的改动', hidden: !isDirty(s, v.drafts.get(s.id)) }, '•');
    const nBtn = s.button?.buttons?.length ?? 0;
    const head = h('summary', { class: `scr-head${batch.on ? ' batch-row' : ''}${batch.on && batch.picked.has(s.id) ? ' batch-picked' : ''}`, title: s.info ? s.info.slice(0, 200) : null },
        pickBox(s.id), enableBox(s, locked), statusDot(s.id), nameEl,
        nBtn ? h('span', { class: 'badge', 'data-fk': 'scr-btn-count', title: '这个脚本带的按钮（运行时显示在输入框上方）' }, `按钮 ${nBtn}`) : null,
        dot);
    batchHead(head, s.id);
    const box = h('details', { class: `pitem scr-item${s.enabled ? '' : ' off'}`, 'data-fk': 'scr-item', 'data-id': s.id, open: v.open.has(s.id) }, head);
    const build = () => { if (!box.querySelector(':scope > .scr-body')) box.append(scriptBody(s, locked, nameEl, dot)); };
    box.addEventListener('toggle', () => {
        if (box.open) { v.open.add(s.id); build(); } else v.open.delete(s.id);
        lastSig = viewSig();
    });
    if (box.open) build();
    return box;
}

/** 展开后的编辑区：名字、说明、代码 + 保存 / 还原 / 导出 / 删除 */
function scriptBody(s, locked, nameEl, dot) {
    const v = cardView();
    let base = s;   // 已保存的版本；保存后换成写进卡里的那个对象
    const draft = () => v.drafts.get(s.id) ?? { name: base.name, info: base.info, content: base.content };
    const cur = draft();
    const saveBtn = h('button', { type: 'button', class: 'primary', 'data-fk': 'scr-save', title: 'Ctrl+S', onclick: () => doSave() }, '保存');
    const revertBtn = h('button', { type: 'button', 'data-fk': 'scr-revert', title: '丢掉没保存的改动', onclick: () => { v.drafts.delete(s.id); renderScriptsTab(true); } }, '还原');
    const paint = () => {
        const d = v.drafts.get(s.id);
        const dirty = isDirty(base, d);
        dot.hidden = !dirty;
        saveBtn.disabled = locked || !dirty;
        revertBtn.disabled = !dirty;
        nameEl.textContent = displayName(base);
    };
    const edit = (field, value) => { const d = draft(); d[field] = value; v.drafts.set(s.id, d); paint(); };
    const doSave = () => { const it = saveDraft(s.id); if (it) { base = it; paint(); lastSig = viewSig(); } };
    const onKey = e => { if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'S')) { e.preventDefault(); doSave(); } };

    const name = h('input', { type: 'text', 'data-fk': 'scr-name-input', autocomplete: 'off', readOnly: locked, onkeydown: onKey,
        oninput: e => edit('name', e.target.value) });
    name.value = cur.name;
    name.spellcheck = false;
    const info = h('textarea', { class: 'scr-info', 'data-fk': 'scr-info', rows: 2, readOnly: locked, placeholder: '说明', onkeydown: onKey,
        oninput: e => edit('info', e.target.value) });
    info.value = cur.info;
    const code = codeEditor(cur.content, locked, e => edit('content', e.target.value), doSave);
    const body = h('div', { class: 'scr-body' },
        h('label', { class: 'inline scr-row' }, '名字', name),
        info,
        buttonEditor(s, locked),
        code,
        h('div', { class: 'scr-actions' },
            saveBtn, revertBtn,
            h('button', { type: 'button', 'data-fk': 'scr-export', title: '导出成酒馆助手的脚本文件（已保存的版本）', onclick: () => exportItem(locate(cardScripts(state.card), s.id)?.item ?? s) }, '导出'),
            h('button', { type: 'button', class: 'danger', 'data-fk': 'scr-del', disabled: locked, onclick: () => deleteOne(s.id) }, '删除')),
    );
    paint();
    return body;
}

/** 脚本按钮（第 4 期）：整体开关 + 每个按钮一行（名字、显示、删除）+「加一个按钮」。显示在输入框上方（只在脚本运行时） */
function buttonEditor(s, locked) {
    const b = s.button ?? {};
    const list = Array.isArray(b.buttons) ? b.buttons : [];
    const rows = list.map((btn, i) => {
        const nameIn = h('input', { type: 'text', class: 'scr-btn-name', 'data-fk': 'scr-btn-name', readOnly: locked, 'aria-label': '按钮名字',
            onchange: e => setButtons(s.id, x => { if (x.buttons[i]) x.buttons[i].name = e.target.value.slice(0, 100); return x; }) });
        nameIn.value = String(btn?.name ?? '');
        return h('div', { class: 'scr-btn-row', 'data-fk': 'scr-btn-row' }, nameIn,
            h('label', { class: 'inline', title: '不勾 = 这个按钮先不显示（脚本可以之后再让它出来）' },
                h('input', { type: 'checkbox', 'data-fk': 'scr-btn-visible', checked: btn?.visible !== false, disabled: locked,
                    onchange: e => setButtons(s.id, x => { if (x.buttons[i]) x.buttons[i].visible = e.target.checked; return x; }) }), '显示'),
            h('button', { type: 'button', class: 'ghost', 'data-fk': 'scr-btn-del', title: '删掉这个按钮', disabled: locked,
                onclick: () => setButtons(s.id, x => { x.buttons.splice(i, 1); return x; }) }, '✕'));
    });
    return h('div', { class: 'scr-btns', 'data-fk': 'scr-btns' },
        h('div', { class: 'scr-btn-head' },
            h('label', { class: 'inline', title: '关掉 = 这个脚本的按钮都不显示' },
                h('input', { type: 'checkbox', 'data-fk': 'scr-btn-enabled', checked: b.enabled !== false, disabled: locked,
                    onchange: e => setButtons(s.id, x => ({ ...x, enabled: e.target.checked })) }), '按钮'),
            h('button', { type: 'button', class: 'ghost', 'data-fk': 'scr-btn-add', disabled: locked,
                onclick: () => setButtons(s.id, x => { x.buttons.push({ name: '新按钮', visible: true }); return x; }) }, '＋ 加一个')),
        ...rows);
}

/** 一个文件夹的框：头部开关 + 名字 + 脚本数；展开后是它的脚本 */
function folderBox(f, locked) {
    const v = cardView();
    const head = h('summary', { class: `scr-head${batch.on ? ' batch-row' : ''}${batch.on && batch.picked.has(f.id) ? ' batch-picked' : ''}` },
        pickBox(f.id), enableBox(f, locked),
        h('span', { class: 'scr-name', 'data-fk': 'scr-name' }, displayName(f)),
        h('span', { class: 'badge', 'data-fk': 'scr-folder-count', title: '文件夹里的脚本数；文件夹关着时里面的脚本都不会运行' }, `${f.scripts.length} 个`));
    batchHead(head, f.id);
    const box = h('details', { class: `pitem scr-folder${f.enabled ? '' : ' off'}`, 'data-fk': 'scr-folder', 'data-id': f.id, open: v.open.has(f.id) }, head,
        h('div', { class: 'plist scr-children' }, f.scripts.length ? f.scripts.map(s => scriptBox(s, locked)) : h('div', { class: 'dim scr-empty-folder' }, '空文件夹')));
    box.addEventListener('toggle', e => {
        if (e.target !== box) return;   // 里面的脚本框的 toggle 冒泡上来，不算
        box.open ? v.open.add(f.id) : v.open.delete(f.id);
        lastSig = viewSig();
    });
    return box;
}

/** 首行工具条 */
function renderBar(locked) {
    const bar = $('#tab-scripts [data-fk="scr-bar"]');
    if (!bar) return;
    const why = scriptsBlocked();
    if (!batch.on) {
        bar.replaceChildren(
            h('button', { type: 'button', 'data-fk': 'scr-add', disabled: locked, title: locked ? why : '新建一个脚本', onclick: addScript }, '新增'),
            h('button', { type: 'button', 'data-fk': 'scr-import', disabled: locked, title: locked ? why : '导入酒馆助手导出的脚本 / 文件夹 JSON（可多选）', onclick: importFiles }, '导入'),
            h('button', { type: 'button', 'data-fk': 'scr-batch', title: '勾选几个脚本，一起导出或删除',
                onclick: () => { batch.on = true; batch.picked.clear(); renderScriptsTab(true); } }, '批量'),
            h('button', { type: 'button', 'data-fk': 'scr-rerun', disabled: scriptsRunState() !== 'running', title: '把这张卡启用的脚本全部重新运行一遍',
                onclick: () => { reconcileScripts({ force: true }); toast('已重新运行这张卡的脚本', 'ok'); } }, '重新运行'));
        return;
    }
    const tree = cardScripts(state.card);
    const ids = [];
    for (const t of tree) { ids.push(t.id); if (t.type === 'folder') for (const s of t.scripts) ids.push(s.id); }
    const n = batch.picked.size;
    bar.replaceChildren(...selectBar({
        items: ids, picked: batch.picked, rerender: () => renderScriptsTab(true), count: n, unit: '个',
        delDisabled: locked || !n, onExport: batchExport, onDelete: batchDelete, onCancel: () => { leaveBatch(); renderScriptsTab(true); },
        attrs: {
            all: { type: 'button', 'data-fk': 'scr-pick-all' },
            export: { type: 'button', 'data-fk': 'scr-batch-export', title: '每个脚本 / 文件夹导出成一个酒馆助手的脚本文件' },
            del: { type: 'button', class: 'danger', 'data-fk': 'scr-batch-delete', title: locked ? why : null },
            cancel: { type: 'button', 'data-fk': 'scr-batch-cancel' },
            count: { 'data-fk': 'scr-picked' },
        },
    }));
}

/** 画面签名：这些都没变就不重建（见文件头「重画」） */
let cardSeq = 0;
const cardIds = new WeakMap();
function viewSig() {
    if (!state.card) return 'none';
    if (!cardIds.has(state.card)) cardIds.set(state.card, ++cardSeq);
    const v = cardView();
    return JSON.stringify([cardIds.get(state.card), scriptsBlocked() ?? '', batch.on, [...batch.picked], [...v.open], cardScripts(state.card), floatHidden(), trustedNow()]);
}

/**
 * 「允许直接操作页面」（直通模式，契约 types.js ScriptTrust，运行时 script-host.js）：按卡、默认关、只记在这台设备上。
 * 打开前弹页内确认框（trust-confirm.js），取消 = 不开；关掉不用确认。下面一行红色小字常驻（用户定的文案）。
 * 只读标签页 / 生成中等不能改脚本的时候一起禁用（scriptsBlocked）：只读标签页本来就不运行脚本。
 */
let trustAsking = false;

/**
 * 弹确认框 → 用户点了「打开」→ 重新核对 → 打开。勾选框和导入后主动问（offerTrustAfterImport）走的是这同一段，
 * 所以两边的核对条件、提示、重画完全一样。调用方先查过 scriptsBlocked()。
 * 没点「打开」（不用 / 取消 / Esc / 点遮罩 / 后退）= 什么都不做、不提示、不记任何东西。
 * @param {boolean} fromImport  true = 导入后程序主动问的（确认框多一句为什么问，取消按钮叫「不用」）
 * @param {boolean} [byUser]  勾选框这次是不是用户真的点出来的（click 事件的 isTrusted，见 trustRow）。保险箱模式下手动开不弹框，
 *   这条不弹框的路只认真的点击：页面上的代码（开着全局美化的卡的脚本、它塞进主页面的代码）用 .click() / jQuery 的
 *   .trigger('click') 点到这个勾选框时 isTrusted 为假，那样就照常弹确认框，不悄悄打开（2026-12-17）
 */
async function askAndTrust(fromImport, byUser = false) {
    if (trustAsking || !state.card) return;
    const cardAtStart = state.card;
    const names = enabledScriptsOf(cardScripts(state.card)).map(s => displayName(s));
    trustAsking = true;
    let yes;
    try {
        // 保险箱模式（key 已加密、主页面读不到）：用户真的点勾选框（byUser）就直接应用不弹框；导入后主动问的框保留、只是没有「能读到 key」那句
        const sealed = await inSealedVaultMode();
        yes = (sealed && !fromImport && byUser) ? true : await askTrust({ cardName: state.card.name || '(未命名)', scriptNames: names, fromImport, noKeyWarn: sealed,
            vaultHint: !sealed && await canOfferVaultHint() });
    } finally { trustAsking = false; }
    if (yes !== true) return;
    if (state.card !== cardAtStart || scriptsBlocked()) { toast('确认期间换了卡或开始了别的操作，没有打开', 'error'); renderScriptsTab(true); return; }
    if (!setTrusted(true)) toast('这台设备存不了设置（浏览器禁用了本地存储？），没有打开', 'error');
    else toast(names.length ? '已对这张卡应用全局美化' : '已打开；这张卡现在没有启用的脚本', 'ok');
    renderScriptsTab(true);
}

// 【给测试留的开关】浏览器测试（browser-tests/harness.mjs 的 setNoBootPhone，startEdge 默认调）在整个测试浏览器里放 cookie「smalltalk_test_no_trust_ask=1」，
//   页面看到它就不在导入时主动问（不然导入带直通写法夹具卡的那些脚本都会被确认框挡住）。和 guide-card.js 的 smalltalk_test_no_guide 同一个做法；
//   真实用户的浏览器里没有这个 cookie（页面自己从不写它）。要测的脚本用 harness.mjs 的 trustAsk(h, true) 删掉它（不用刷新，每次导入时现读）。
const TEST_NO_TRUST_ASK_COOKIE = 'smalltalk_test_no_trust_ask=1';
const testNoTrustAsk = () => { try { return document.cookie.split(/;\s*/).includes(TEST_NO_TRUST_ASK_COOKIE); } catch { return false; } };

/**
 * 导入单张卡之后（importer.js importFiles 在导入做完、页面画好之后调，不 await）：脚本看起来想改整个页面
 *（script-trust.js scriptsWantPage，只是猜）就直接弹「应用全局美化」的确认框，省得用户自己翻到脚本区去勾。
 * 只问这一次：点「不用」不记「问过了」，以后也不会再自动问（只有导入时才问）；想开就去脚本区勾。
 * 不问：当前卡已经不是导入的那张（导入后又切走了）、只读 / 停止保存 / 恢复中 / 切换中 / 生成中（scriptsBlocked）、已经是信任状态、
 *   没有启用的脚本或看着不像要改页面、测试开关在、别的确认框（勾选框那个）正开着。
 * 调用方自己管「只在单个文件、经界面导入时」：一次导入多个文件、酒馆 zip、整体备份 / 镜像恢复、说明书卡都不走这里。
 * @param {{card: Object, cardId: string}} target  导入完那一刻的 state.card 和 persist.cardId
 */
export function offerTrustAfterImport(target) {
    // 放到下一轮再看：导入的那把锁（archive.js op）早已放开，这一轮里跟着的重画（tab-archive.js act）也做完了；确认框开着时不占任何锁
    setTimeout(() => {
        if (testNoTrustAsk()) return;
        if (!target?.card || state.card !== target.card || persist.cardId !== target.cardId) return;
        if (scriptsBlocked() || trustedNow()) return;
        if (!scriptsWantPage(enabledScriptsOf(cardScripts(state.card)))) return;
        askAndTrust(true).catch(e => console.error(e));
    }, 0);
}

function trustRow(locked) {
    const on = trustedNow();
    // 这次勾选是不是用户真的点出来的：看 click 事件的 isTrusted，不看 change 的——页面代码 box.click() 时 Chrome 发的 change 也是 isTrusted 的，
    // 只有 click 分得清（用户点那几个字时浏览器转给勾选框的 click、键盘空格也都是真的）。click 先于 change 到，change 里取用后清掉
    let clickByUser = false;
    const box = h('input', { type: 'checkbox', 'data-fk': 'scr-trust', checked: on, disabled: locked,
        onclick: e => { clickByUser = e.isTrusted === true; },
        onchange: async e => {
            const byUser = clickByUser;
            clickByUser = false;
            const want = e.target.checked;
            e.target.checked = on;   // 先恢复成原样：确认之后由重画画出真正的状态
            const why = scriptsBlocked();
            if (why) { toast(why, 'error'); return; }
            if (!want) { setTrusted(false); toast('已关闭「应用全局美化」，脚本回到沙箱里运行', 'ok'); renderScriptsTab(true); return; }
            await askAndTrust(false, byUser);
        } });
    return h('div', { class: 'scr-trust', 'data-fk': 'scr-trust-row' },
        h('label', { class: 'inline', title: '不勾脚本也会运行，只是关在沙箱里、改不了页面本身；勾上后这张卡的脚本能直接改整个页面（和酒馆里一样）。只记在这台设备上' }, box, '应用全局美化'));   // 能读到什么写在确认框里（trust-confirm.js），页面上不再常驻红字（用户 2026-12-10 定）
}

/** @param {boolean} [force]  true = 不管签名，一定重建（本页自己的操作之后） */
export function renderScriptsTab(force = false) {
    const tab = $('#tab-scripts');
    if (!tab) return;
    if (!state.card) {
        leaveBatch();
        lastSig = 'none';
        tab.replaceChildren(h('div', { class: 'empty', 'data-fk': 'scr-empty' }, '还没有角色卡。'));
        return;
    }
    const tree = cardScripts(state.card);
    // 勾选里只留还在的 id（别处删卡 / 恢复备份换掉了的）
    const ids = new Set();
    for (const t of tree) { ids.add(t.id); if (t.type === 'folder') for (const s of t.scripts) ids.add(s.id); }
    for (const id of batch.picked) if (!ids.has(id)) batch.picked.delete(id);
    const sig = viewSig();
    if (force !== true && sig === lastSig && tab.firstChild) return;
    lastSig = sig;
    const locked = !!scriptsBlocked();
    tab.replaceChildren(...[   // replaceChildren 不像 h() 那样跳过 null，先滤掉
        h('div', { class: 'row scr-bar', 'data-fk': 'scr-bar' }),
        persist.readOnly ? h('div', { class: 'dim scr-note', 'data-fk': 'scr-readonly' }, '只读标签页不运行脚本') : null,
        tree.length ? trustRow(locked) : null,   // 顺序（用户 2026-12-10 定）：小标题 → 一排按钮 → 「应用全局美化」
        // 「隐藏悬浮界面」（第 5 期）：脚本照常运行，只是它画在聊天区上的东西不显示（防止挡住聊天又关不掉）。这台设备上按卡记，不进存储
        tree.length ? h('label', { class: 'inline scr-float', title: trustedNow() ? '「应用全局美化」开着时脚本直接画在页面上，没有悬浮界面，这个开关不起作用' : '脚本照常运行，只是它画在聊天区上的界面不显示、不挡点击（只记在这台设备上）' },
            h('input', { type: 'checkbox', 'data-fk': 'scr-float-hide', checked: floatHidden(), disabled: trustedNow(),
                onchange: e => { setFloatHidden(e.target.checked); lastSig = viewSig(); } }), '隐藏悬浮界面') : null,
        tree.length
            ? h('div', { class: 'plist scr-list', 'data-fk': 'scr-list' }, tree.map(t => (t.type === 'folder' ? folderBox(t, locked) : scriptBox(t, locked))))
            : h('div', { class: 'empty', 'data-fk': 'scr-empty' }, '这张卡没有脚本。'),
        tree.length ? logSection() : null].filter(Boolean));
    renderBar(locked);
    paintScriptStatus();
    renderScriptLog();
}

// ───────────────────────────── 运行状态 / 日志（第 2 期）─────────────────────────────

const STATUS_TEXT = {
    running: '运行中', loading: '正在加载', error: '出错了', off: '没在运行（没启用，或所在的文件夹关着）',
    readonly: '这个标签页是只读的，不运行脚本', restoring: '正在恢复备份，脚本暂停', stopped: '已停止保存，不运行脚本',
};

/** 框头上的运行状态小点（颜色用 class 区分；文字在 title 里）。内容由 paintScriptStatus 填 */
function statusDot(id) {
    return h('span', { class: 'scr-status', 'data-fk': 'scr-status', 'data-id': id, role: 'img' });
}

/**
 * 把每个脚本的运行状态画到框头的小点上（就地改，不重建整页：脚本状态变化时焦点可能正在代码框里）。
 * script-host.js 在沙箱报状态 / 建 / 拆时调它
 */
export function paintScriptStatus() {
    const tab = $('#tab-scripts');
    if (!tab) return;
    for (const dot of tab.querySelectorAll('[data-fk="scr-status"]')) {
        const { status, text } = scriptStatus(dot.dataset.id);
        dot.dataset.status = status;
        const label = STATUS_TEXT[status] ?? status;
        dot.title = (status === 'error' || status === 'running') && text ? `${label}：${text}` : label;   // running 带字 = MVU 本体换成了内置实现（script-host.js bootScript）
        dot.setAttribute('aria-label', dot.title);
    }
    const rerun = tab.querySelector('[data-fk="scr-rerun"]');
    if (rerun) rerun.disabled = scriptsRunState() !== 'running';
}

/** 日志区的过滤：'' = 全部脚本，否则是脚本 id（选中的脚本不在当前卡里就当作全部） */
let logFilter = '';
let logOpen = false;

/** 当前卡的脚本日志（ui.frameLog 里带 scriptId、属于当前卡的那些） */
const scriptEntries = () => ui.frameLog.filter(l => l.scriptId !== undefined && l.cardId === persist.cardId);

function logSection() {
    const ids = flattenScripts(cardScripts(state.card));
    if (logFilter && !ids.some(s => s.id === logFilter)) logFilter = '';
    const sel = h('select', { 'data-fk': 'scr-log-filter', 'aria-label': '只看某个脚本的日志',
        onchange: e => { logFilter = e.target.value; renderScriptLog(); } },
        h('option', { value: '' }, '全部'), ...ids.map(s => h('option', { value: s.id }, displayName(s))));
    sel.value = logFilter;
    const box = h('details', { class: 'scr-log', 'data-fk': 'scr-log', open: logOpen },
        h('summary', { class: 'scr-log-head' }, '日志'),
        h('div', { class: 'row scr-log-bar' }, sel,
            h('button', { type: 'button', 'data-fk': 'scr-log-clear', title: '清空这张卡的脚本日志',
                onclick: () => {
                    for (let i = ui.frameLog.length - 1; i >= 0; i--) { const l = ui.frameLog[i]; if (l.scriptId !== undefined && l.cardId === persist.cardId) ui.frameLog.splice(i, 1); }
                    renderScriptLog(); renderMiscLog();
                } }, '清空')),
        h('div', { class: 'scr-log-box', 'data-fk': 'scr-log-box' }));
    box.addEventListener('toggle', () => { logOpen = box.open; });
    return box;
}

/** 重画日志区（就地，只换日志行）。frame-host.js 记了一条脚本日志后调它 */
export function renderScriptLog() {
    const box = $('#tab-scripts [data-fk="scr-log-box"]');
    if (!box) return;
    const list = scriptEntries().filter(l => !logFilter || l.scriptId === logFilter).slice(-200);
    box.replaceChildren(...(list.length ? list.map(l => h('div', { class: `log-line ${l.level}` }, logLineText(l))) : [h('span', { class: 'dim' }, '（暂无）')]));
    box.scrollTop = box.scrollHeight;
}
