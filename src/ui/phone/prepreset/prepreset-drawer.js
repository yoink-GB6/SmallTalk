// Prepreset 的抽屉 = 来源（types.js「补记：Prepreset」）：从右侧滑出、盖在主页上，三个页签列三个预设库，展开一套可以勾它的条目和采样参数。
// 和 RP 页右侧那个抽屉同一套机制（左右滑切页签 = drawer-swipe.js），只是长在手机应用里面。勾选只改内存里的草稿；
// 会写存储的只有「导入预设」和右滑「删除」，两样都走那个库自己现成的函数（prepreset-store.js）。

import { h, toast } from '../../dom.js';
import { keepView } from '../../keep-view.js';
import { initDrawerSwipe } from '../../drawer-swipe.js';
import { attachCardSwipe, resetCardSwipe, recentTouch } from '../../card-swipe.js';   // 叶子模块
import { openImportMenu, closeImportMenu } from '../../import-menu.js';
import { listSources, loadSource, importPresetFiles, canDeleteSource, deleteSourcePreset } from './prepreset-store.js';
import { phoneWriteBlocked } from '../phone-store.js';
import { refreshNames } from './prepreset-app.js';   // 循环依赖：只在函数体里调用
import { listPreParams, checkPreEntry, uncheckPreEntry, checkPreParams, resetPreParams, checkedPreEntries, isPreParamsFrom } from '../../../prepreset.js';

export const KIND_TAB = { rp: 'RP', chat: '聊天', book: '读书' };
const KINDS = Object.keys(KIND_TAB);

/** 采样参数 → 一行小字 */
export const paramsText = params => listPreParams(params).map(p => `${p.label} ${p.value}`).join(' · ') || '什么都没设';

/**
 * @param {{draft: () => Object|null, changed: () => void, isOpen: () => boolean}} ctx
 *   draft：现在正在编的草稿；changed：勾 / 取消之后调（主页跟着重画）；isOpen：抽屉现在是不是开着（给左右滑判断）
 */
export function buildDrawer(ctx) {
    let tab = 'rp';
    let lists = null;                 // listSources() 的结果
    let round = 0;                    // 每次重新读 + 1：旧的那一轮读回来的东西作废
    const loaded = new Map();         // 'kind:id' → PreSource | {error}
    const openSources = new Set();    // 展开着的预设 'kind:id'
    const openEntries = new Set();    // 展开看内容的条目 'kind:id:entry'

    const tabButtons = KINDS.map(kind => h('button', { type: 'button', class: 'btn', 'data-tab': `pre-${kind}`, 'data-fk': `pre-tab-${kind}`, onclick: () => select(kind) }, KIND_TAB[kind]));
    const nav = h('nav', { class: 'pre-tabs' }, tabButtons);
    // 页的 class 不能叫 .tab：app.js 点右侧面板的页签时会给全文档的 .tab 换 active
    const panes = Object.fromEntries(KINDS.map(kind => [kind, h('div', { class: 'pre-pane', id: `tab-pre-${kind}`, 'data-fk': `pre-pane-${kind}` })]));
    // 三页叠在同一块地方（不用 display:none 藏，见 phone.css）；「导入预设」在它们下面、不跟着任何一页滚，翻页时纹丝不动
    const pages = h('div', { class: 'pre-pages' }, Object.values(panes));
    const importButton = h('button', { type: 'button', class: 'btn pre-import', 'data-fk': 'pre-import', onclick: () => pickFiles(tab) }, '导入预设');
    const root = h('aside', { class: 'pre-drawer ph-settings', 'data-fk': 'pre-drawer', 'aria-label': '从哪套预设里勾' }, nav, pages, h('div', { class: 'pre-foot' }, importButton));

    function select(kind) {
        tab = kind;
        resetCardSwipe();   // 滑开着的「删除」按钮是强制可见的，不收起来会从藏着的那页透出来
        KINDS.forEach((k, i) => {
            const on = k === kind;
            tabButtons[i].classList.toggle('primary', on);
            tabButtons[i].classList.toggle('active', on);
            tabButtons[i].setAttribute('aria-pressed', String(on));
            panes[k].classList.toggle('active', on);
        });
    }

    function paint(kind) {
        resetCardSwipe();   // 旧行马上被换掉，滑开着的状态作废
        keepView(panes[kind], () => {
            const draft = ctx.draft();
            if (!draft || !lists) { panes[kind].replaceChildren(h('div', { class: 'dim' }, '正在读取……')); return; }
            panes[kind].replaceChildren(h('div', { class: 'plist' }, lists[kind].map(src => sourceRow(draft, src))));
        });
    }
    const paintAll = () => KINDS.forEach(paint);

    async function load(kind, id) {
        const key = `${kind}:${id}`, mine = round;
        let value;
        try { value = await loadSource(kind, id); } catch (e) { value = { error: e?.message ?? String(e) }; }
        if (mine !== round) return;
        loaded.set(key, value);
        paint(kind);
    }

    function sourceRow(draft, info) {
        const key = `${info.kind}:${info.id}`, open = openSources.has(key);
        const toggle = () => {
            if (open) openSources.delete(key); else openSources.add(key);
            paint(info.kind);
            if (!open && !loaded.has(key)) load(info.kind, info.id);
        };
        const head = h('header', { role: 'button', tabIndex: 0, 'aria-expanded': String(open), onkeydown: e => { if (e.key === 'Enter' && e.target === head) toggle(); } },
            h('span', { class: 'name' }, info.name),
            info.builtin ? h('span', { class: 'badge' }, '默认') : null);
        if (canDeleteSource(info)) {   // 触屏右滑露出左边的「删除」，鼠标右键出菜单（同主页条目行）；默认那套两样都没有
            head.append(h('button', { type: 'button', class: 'btn danger arch-swipe-act arch-swipe-start', 'data-fk': 'pre-src-del', onclick: e => { e.stopPropagation(); remove(info); } }, '删除'));
            attachCardSwipe(head);   // 要在别的点击监听之前挂
            head.addEventListener('contextmenu', e => {
                if (e.pointerType === 'touch' || recentTouch()) return;
                e.preventDefault();
                openImportMenu(head, [{ label: '删除', fk: `ctx-src-del:${key}`, danger: true, onSelect: () => remove(info) }], { at: { x: e.clientX, y: e.clientY } });
            });
        }
        head.addEventListener('click', toggle);
        const row = h('div', { class: 'pitem pre-src', 'data-source': key }, head);
        if (open) row.append(sourceBody(draft, loaded.get(key)));
        return row;
    }

    let removing = false;

    /** 从库里删掉这一套（问和删都是那个库自己的）；草稿里从它勾来的条目留着，来源那行字变成「已经删掉的预设」 */
    async function remove({ kind, id }) {
        resetCardSwipe();
        closeImportMenu();
        if (removing) return;
        removing = true;
        try {
            if (!await deleteSourcePreset(kind, id)) return;
            openSources.delete(`${kind}:${id}`);
            await refresh();
            refreshNames();
        } catch (e) { toast(e?.message ?? String(e), 'error'); } finally { removing = false; }
    }

    function sourceBody(draft, source) {
        const body = h('div', { class: 'body' });
        if (!source || source.error) { body.append(h('div', { class: 'dim' }, source ? source.error : '正在读取……')); return body; }
        const { kind, id } = source, key = `${kind}:${id}`;
        const from = isPreParamsFrom(draft, kind, id);
        const base = kind === draft.kind && id === draft.baseId;   // 底子那套：取消勾 = 回到底子 = 还是它，勾着时就不给点
        // 一行三段：左 = 这条在它那套预设里开没开（只读），中间名字，右 = 加不加进主页。采样参数没有开关，左边留同宽的空位
        body.append(h('label', { class: 'pre-pick pre-pick-params' },
            h('span', { class: 'pre-nocheck', 'aria-hidden': 'true' }),
            h('span', { class: 'pre-pick-text' }, h('b', null, '采样参数'), h('small', { class: 'dim' }, paramsText(source.params))),
            h('span', { class: 'pre-add' }, h('input', { type: 'checkbox', 'data-fk': 'pre-check-params', 'aria-label': '用这套的采样参数', checked: from, disabled: from && base,
                onchange: e => { if (e.target.checked) checkPreParams(draft, source); else resetPreParams(draft); ctx.changed(); paintAll(); } }))));
        const checked = checkedPreEntries(draft, kind, id);
        for (const e of source.entries) {
            const ek = `${key}:${e.id}`, seen = openEntries.has(ek);
            const state = h('input', { type: 'checkbox', class: 'pre-src-on', 'data-fk': 'pre-src-on', checked: e.enabled, disabled: true, 'aria-label': `「${e.name}」在原预设里${e.enabled ? '开着' : '关着'}` });
            const add = e.marker ? h('span', { class: 'pre-add', 'aria-hidden': 'true' }) : h('label', { class: 'pre-add' }, h('input', { type: 'checkbox', 'data-fk': 'pre-check', 'aria-label': `把「${e.name}」加进主页`, checked: checked.has(e.id),
                onchange: ev => {
                    if (ev.target.checked) { const r = checkPreEntry(draft, source, e.id); if (!r.ok) toast(r.error, 'error'); }
                    else uncheckPreEntry(draft, kind, id, e.id);
                    ctx.changed();
                    paintAll();   // 去重可能把别的来源（别的页签）里的一条顶掉了，它的勾要跟着没
                } }));
            const name = h('button', { type: 'button', class: 'pre-entry-name', 'aria-expanded': String(seen),
                onclick: () => { if (seen) openEntries.delete(ek); else openEntries.add(ek); paint(kind); } }, e.name);
            body.append(h('div', { class: `pre-entry${e.marker ? ' marker' : ''}${e.enabled ? '' : ' off'}`, 'data-entry': e.id }, h('div', { class: 'pre-pick' }, state, name, e.marker ? h('span', { class: 'badge' }, '占位') : null, add),
                seen ? h('div', { class: 'pre-content dim' }, e.marker ? '占位条目：内容在拼装时自动填入。' : e.content || '（空的）') : null));
        }
        return body;
    }

    /** 打开抽屉时调：重读三个库（在别处改过的预设这里跟上），展开着的那几套也重读 */
    async function refresh() {
        const mine = ++round;
        paintAll();
        let next;
        try { next = await listSources(); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
        if (mine !== round) return;
        lists = next;
        // 收着的丢掉、下次展开再读；展开着的先留着旧内容，读回来再换 —— 整个清掉会让列表瞬间变短，滚动位置就回到顶上了
        for (const key of [...loaded.keys()]) if (!openSources.has(key)) loaded.delete(key);
        paintAll();
        for (const key of openSources) {
            const at = key.indexOf(':'), kind = key.slice(0, at), id = key.slice(at + 1);
            if (lists[kind]?.some(s => s.id === id)) load(kind, id);
        }
    }

    let importing = false;

    /** 「导入预设」：选文件（可多选）→ 进这个页签对应的库 */
    function pickFiles(kind) {
        const why = phoneWriteBlocked();
        if (why) { toast(why, 'error'); return; }
        const input = h('input', { type: 'file', accept: '.json,application/json', multiple: true, 'data-fk': 'pre-import-file' });
        input.addEventListener('change', () => { if (input.files.length) importInto(kind, [...input.files]); });
        input.click();
    }

    /** 导完：列表重读，导入的那几套展开，滚到最后一套 */
    async function importInto(kind, files) {
        if (importing) return;
        importing = true;
        try {
            const results = await importPresetFiles(kind, files);
            const keys = results.filter(r => r.id).map(r => `${kind}:${r.id}`);
            if (keys.length) {
                for (const key of keys) openSources.add(key);
                await refresh();
                await Promise.all(keys.map(key => load(kind, key.slice(kind.length + 1))));
                const pane = panes[kind], row = pane.querySelector(`[data-source="${CSS.escape(keys.at(-1))}"]`);
                // 只动这一页的滚动（scrollIntoView 会连着外面几层一起挪）
                if (row) pane.scrollTop += row.getBoundingClientRect().top - pane.getBoundingClientRect().top - 8;
                refreshNames();
            }
            for (const r of results) toast(r.text, r.ok ? 'ok' : 'error');
        } catch (e) { toast(e?.message ?? String(e), 'error'); } finally { importing = false; }
    }

    /** 换了一份草稿：展开状态清掉，默认停在和草稿同一种的页签上 */
    function reset(kind) {
        openSources.clear();
        openEntries.clear();
        loaded.clear();
        select(kind);
        for (const k of KINDS) panes[k].scrollTop = 0;
    }

    select(tab);
    // 在能删的那行上：往右划、或者它正滑开着，归这一行（露出 / 收起「删除」）；往左划它没东西可露，照旧切页签
    const yields = (target, dx) => {
        const head = target.closest?.('.pre-src > header');
        return !!head?.querySelector('.arch-swipe-act') && (dx > 0 || !!head.parentElement.dataset.swipe);
    };
    initDrawerSwipe({ root, tabs: nav, panelClass: 'pre-pane', media: null, isOpen: ctx.isOpen, yields });
    // 已经在切页签了：手指再往回划也不许把行滑开（行的手势走 pointer 事件，在这里拦住）
    root.addEventListener('pointermove', e => { if (root.hasAttribute('data-swipe-dragging')) e.stopPropagation(); }, true);
    return { el: root, refresh, reset };
}
