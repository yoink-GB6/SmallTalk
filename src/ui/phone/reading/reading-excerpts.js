// Reading 的「摘抄」页：所有书里划过的线，按书分组（2026-11-29 用户定的；原来放在 Clippings 里，现在 Clippings 只管聊天划线）。
//
// 入口：书架顶上「导入」「选择」那一行最右边的「摘抄」（reading-shelf.js）。整个应用只有一条顶栏（reading-app.js：返回 + 「摘抄」）。
// 画面：每本有划线的书一组（书名作小标题，点它折叠 / 展开，默认展开）；每条一行：划的原文（最多几行）、备注、「约 N%」（大概在全书的哪个位置）。
//   · 单击一条 = 跳回书里那个位置并闪一下（ctx.openBook 带 seg / off / flash，和阅读画面自己的定位是同一条路）；
//   · 每条右边的「备注」= 改备注（弹文字框，清空 = 去掉备注）；
//   · 「选择」= 批量：每条前出现勾选框，点整行 = 勾 / 取消；书名那一行的勾选框 = 勾这本书全部；「全选 / 删除 / 取消」，删除前确认一次、一个事务（全成或全不成）；
//   · 没有划线 = 一句「还没有划线」。
// 数据：reading-store.js listBookHighlightGroups（只读书架里 hl > 0 的书的划线小记录，不读正文；划线上记着原文 q，所以不用正文就能显示）、
//   editBookHighlights（删 / 改备注，一个事务）。写入被拒（只读标签页、停止保存、恢复中）：删除 / 备注禁用并写明原因。
//
// UI 模块之间有故意保留的循环依赖：本文件顶层只放声明，兄弟 ui 模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { askConfirm, askText } from '../chat/chat-ui.js';
import { listBookHighlightGroups, editBookHighlights, readingWriteBlocked } from './reading-store.js';

const el = {};
let ctx = null;                       // {openBook(id, {seg, off, flash})}
let groups = [];                      // [{book, items}]
let selecting = false;
const picked = new Set();             // 键 = `${书 id}/${划线 id}`
const folded = new Set();             // 折叠起来的书 id（只在内存里）
let drawing = 0;                      // 防止慢的一次读取把新的结果盖掉
let busy = false;

const keyOf = (book, hl) => `${book.id}/${hl.id}`;
const flat = text => String(text ?? '').replace(/\s+/g, ' ').trim();

export function buildExcerpts(c) {
    ctx = c;
    el.tools = h('div', { class: 'rd-tools', 'data-fk': 'rdx-tools' });
    el.list = h('div', { class: 'rdx-list', 'data-fk': 'rdx-list' });
    el.pane = h('div', { class: 'rd-excerpts', 'data-fk': 'rd-excerpts', hidden: true }, el.tools, el.list);
    return el.pane;
}

export function leaveExcerptSelect() { selecting = false; picked.clear(); }

/** 进摘抄页 / 数据变了 / 手机重新显示时重读重画 */
export async function renderExcerpts() {
    if (!el.list) return;
    const n = ++drawing;
    let list = [];
    try { list = await listBookHighlightGroups(); } catch (e) { console.warn('书的划线读不出来', e?.message ?? e); }
    if (n !== drawing) return;
    groups = list;
    const live = new Set(groups.flatMap(g => g.items.map(hl => keyOf(g.book, hl))));
    for (const k of [...picked]) if (!live.has(k)) picked.delete(k);
    draw();
}

const allKeys = () => groups.flatMap(g => g.items.map(hl => keyOf(g.book, hl)));

function drawTools() {
    const why = readingWriteBlocked();
    if (!groups.length) { el.tools.replaceChildren(); return; }
    if (!selecting) {
        el.tools.replaceChildren(...[
            h('button', { type: 'button', class: 'btn rd-tbtn', 'data-fk': 'rdx-select', title: '勾选几条划线，一次删除', onclick: () => { selecting = true; picked.clear(); draw(); } }, '选择'),
            why ? h('span', { class: 'dim rd-why', 'data-fk': 'rdx-why' }, why) : null,
        ].filter(Boolean));
        return;
    }
    const keys = allKeys();
    const all = keys.length > 0 && keys.every(k => picked.has(k));
    el.tools.replaceChildren(
        h('button', { type: 'button', class: 'btn rd-tbtn', 'data-fk': 'rdx-select-all', onclick: () => { if (all) picked.clear(); else for (const k of keys) picked.add(k); draw(); } }, all ? '全不选' : '全选'),
        h('span', { class: 'dim rd-count', 'data-fk': 'rdx-count' }, `已选 ${picked.size} 条`),
        h('button', { type: 'button', class: 'btn rd-tbtn danger', 'data-fk': 'rdx-delete', disabled: !picked.size || !!why || busy, title: why || '删除勾选的划线', onclick: doDelete }, '删除'),
        h('button', { type: 'button', class: 'btn rd-tbtn ghost', 'data-fk': 'rdx-cancel', onclick: () => { leaveExcerptSelect(); draw(); } }, '取消'));
}

function draw() {
    if (!groups.length) leaveExcerptSelect();
    drawTools();
    if (!groups.length) {
        el.list.replaceChildren(h('div', { class: 'ph-empty rd-empty', 'data-fk': 'rdx-empty' }, icon('reading'), h('p', null, '还没有划线。'),
            h('p', { class: 'dim' }, '读书时选中一段文字，点「划线」，它就会记在这里。')));
        return;
    }
    const why = readingWriteBlocked();
    el.list.replaceChildren(...groups.map(g => {
        const open = !folded.has(g.book.id);
        const keys = g.items.map(hl => keyOf(g.book, hl));
        const n = keys.filter(k => picked.has(k)).length;
        const head = h('div', { class: `rdx-head${selecting ? ' batch' : ''}`, 'data-fk': 'rdx-book', 'data-id': g.book.id, 'data-open': String(open), role: 'button', tabindex: 0,
            'aria-expanded': String(open),
            onclick: e => {
                if (e.target.closest('input')) return;
                if (selecting) { const on = n !== keys.length; for (const k of keys) { if (on) picked.add(k); else picked.delete(k); } draw(); return; }
                if (open) folded.add(g.book.id); else folded.delete(g.book.id);
                draw();
            },
            onkeydown: e => { if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('input')) { e.preventDefault(); e.currentTarget.click(); } } },
            selecting ? h('input', { type: 'checkbox', class: 'rd-pick', 'data-fk': 'rdx-pick-book', checked: n === keys.length, indeterminate: n > 0 && n < keys.length, 'aria-label': `选中《${g.book.title}》的全部划线`,
                onchange: e => { for (const k of keys) { if (e.target.checked) picked.add(k); else picked.delete(k); } draw(); } }) : null,
            h('span', { class: 'rdx-arrow', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
            h('span', { class: 'rdx-book-title' }, g.book.title),
            h('span', { class: 'dim rdx-count' }, `${g.items.length} 条`));
        const rows = open ? g.items.map(hl => itemRow(g.book, hl, why)) : [];
        return h('div', { class: 'rdx-group', 'data-fk': 'rdx-group', 'data-id': g.book.id }, head, ...rows);
    }));
}

function itemRow(book, hl, why) {
    const key = keyOf(book, hl);
    const on = picked.has(key);
    const where = `约 ${Math.min(99, Math.floor(hl.from.floor / Math.max(1, book.segs) * 100))}%`;
    const text = flat(hl.q) || '（空白）';
    return h('div', { class: `rdx-item${selecting ? ' selecting' : ''}${on ? ' picked' : ''}`, 'data-fk': 'rdx-item', 'data-id': hl.id, 'data-book': book.id, role: 'button', tabindex: 0,
        title: `${hl.q ?? ''}${hl.note ? `\n\n备注：${hl.note}` : ''}`,
        onclick: e => {
            if (e.target.closest('input, button')) return;
            if (selecting) { if (on) picked.delete(key); else picked.add(key); draw(); return; }
            ctx.openBook(book.id, { seg: hl.from.floor, off: hl.from.offset, flash: hl.id });
        },
        onkeydown: e => { if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('input, button')) { e.preventDefault(); e.currentTarget.click(); } } },
        selecting ? h('input', { type: 'checkbox', class: 'rd-pick', 'data-fk': 'rdx-pick', checked: on, 'aria-label': '选中这条划线',
            onchange: e => { if (e.target.checked) picked.add(key); else picked.delete(key); draw(); } }) : null,
        h('span', { class: 'rdx-main' },
            h('span', { class: 'rdx-quote', 'data-fk': 'rdx-quote' }, text),
            hl.note ? h('span', { class: 'rdx-note', 'data-fk': 'rdx-note' }, `备注：${hl.note}`) : null,
            h('span', { class: 'dim rdx-where', 'data-fk': 'rdx-where' }, where)),
        selecting ? null : h('button', { type: 'button', class: 'rd-rename', 'data-fk': 'rdx-note-btn', title: why || '改备注', 'aria-label': '改备注', disabled: !!why,
            onclick: () => editNote(book, hl) }, '备注'));
}

async function editNote(book, hl) {
    const t = await askText({ title: '划线备注', value: hl.note ?? '', hint: '清空 = 去掉备注', rows: 3, maxLength: 500, ok: '保存' });
    if (t === null) return;
    try { await editBookHighlights([{ chatId: book.id, notes: { [hl.id]: t } }]); } catch (e) { toast(e?.message ?? String(e), 'error'); }
    renderExcerpts();
}

async function doDelete() {
    const ks = new Set(picked);
    if (!ks.size) return;
    const edits = [];
    for (const g of groups) {
        const remove = g.items.filter(hl => ks.has(keyOf(g.book, hl))).map(hl => hl.id);
        if (remove.length) edits.push({ chatId: g.book.id, remove });
    }
    const count = edits.reduce((n, e) => n + e.remove.length, 0);
    if (!count) return;
    const ok = await askConfirm({ title: '删除划线', ok: '删除', text: `删除选中的 ${count} 条划线（涉及 ${edits.length} 本书）？删掉就找不回来了。` });
    if (!ok) return;
    busy = true;
    try {
        const r = await editBookHighlights(edits);
        toast(`已删除 ${r.removed} 条划线`, 'ok');
        leaveExcerptSelect();
    } catch (e) { toast(e?.message ?? String(e), 'error'); }
    busy = false;
    renderExcerpts();
}
