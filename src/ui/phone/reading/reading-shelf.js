// Reading 的书架（应用首页）：列出导入的书、「导入」txt、改书名、「选择」模式里勾选后删除。
//
// 一行一本：封面（书名第一个字）、书名、「N.N 万字 · 读到 37%」、「上次读：今天 14:03」、一根细进度条。点一行 = 打开阅读；
// 选择模式（和 Meetup / Clippings 一致，用户定的）：每行前出现勾选框，点整行 = 勾 / 取消勾；「全选」「删除」「取消」；删除前确认一次。
// 每行没有删除按钮（用户定的）；有一个「改名」小按钮（书名默认是文件名，可以改）。
// 排序：最近读过的在前（没读过的按导入时间）。
//
// 导入：选 .txt（可多选）→ 逐本解码（BOM → 严格 UTF-8 → GB18030，见 reading.js）、整理、分章分段、写进存储。
//   单本超过 20 MB 拒绝并说明；解不出来 / 不是文本 / 没有内容 → 这一本跳过并说原因，不挡其它的；最后汇总一句。
//   几 MB 的书切分要一点时间（同步的计算），每本之间让出一下主线程，状态行上写着「正在导入…」。
// 只读标签页 / 停止保存 / 恢复中：导入、改名、删除按钮灰着并写明原因（能看书架、能读）。
//
// 「导入」「选择」那一行的最右边是「摘抄」：进摘抄页（reading-excerpts.js），所有书的划线按书分组。
// 书架底部一行小字：书和书里的划线暂时不在整体备份里（整体备份这一版没接，见 data-inventory.js）。
//
// UI 模块之间有故意保留的循环依赖：本文件顶层只放声明，兄弟 ui 模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { askConfirm, askText } from '../chat/chat-ui.js';
import {
    MAX_BOOK_BYTES, decodeBook, normalizeText, buildBook, titleFromFilename, fmtChars, fmtReadAt,
} from '../../../reading.js';
import { loadIndex, addBook, renameBook, deleteBooks, readingWriteBlocked } from './reading-store.js';

const el = {};
let ctx = null;                 // {openBook(id)}
let books = [];                 // 现在列出来的书（已排序）
let selecting = false;
const picked = new Set();
let drawing = 0;                // 防止慢的一次读取把新的结果盖掉
let importing = false;

const tick = () => new Promise(r => setTimeout(r, 0));   // 让出主线程，状态行才画得出来

export function buildShelf(c) {
    ctx = c;
    el.file = h('input', { type: 'file', multiple: true, accept: '.txt,text/plain', hidden: true, 'data-fk': 'rd-file',
        onchange: () => { const fs = [...el.file.files]; el.file.value = ''; if (fs.length) importFiles(fs); } });
    el.tools = h('div', { class: 'rd-tools', 'data-fk': 'rd-tools' });
    el.status = h('div', { class: 'rd-status dim', 'data-fk': 'rd-status', role: 'status', hidden: true });
    el.list = h('div', { class: 'rd-list', 'data-fk': 'rd-list' });
    el.pane = h('div', { class: 'rd-shelf', 'data-fk': 'rd-shelf' },
        el.tools, el.status, el.list,
        h('p', { class: 'dim rd-foot', 'data-fk': 'rd-foot' }, '书和书里的划线暂时不在整体备份里。'),
        el.file);
    return el.pane;
}

/** 回到书架时（进 Reading、从阅读返回、数据变了）重画；退出选择模式由 leaveSelect 做 */
export async function renderShelf() {
    if (!el.list) return;
    const n = ++drawing;
    if (!importing) setStatus('');   // 上一次导入的失败说明只留到下一次回到书架
    const idx = await loadIndex({ fresh: true });
    if (n !== drawing) return;
    books = [...idx.books].sort((a, b) => Math.max(b.readAt, b.added) - Math.max(a.readAt, a.added));
    for (const id of [...picked]) if (!books.some(b => b.id === id)) picked.delete(id);
    draw();
}

export function leaveSelect() { selecting = false; picked.clear(); }

function setStatus(text) {
    el.status.hidden = !text;
    el.status.textContent = text || '';
}

// ───────────────────────────── 画 ─────────────────────────────

function drawTools() {
    const why = readingWriteBlocked();
    if (!selecting) {
        // 注意：原生 replaceChildren(null) 会把 null 当文字画出来（显示成字面的「null」），所以可能是 null 的那一项要先滤掉
        el.tools.replaceChildren(...[
            h('button', { type: 'button', class: 'rd-tbtn primary', 'data-fk': 'rd-import', disabled: !!why || importing, title: why || '选 .txt 文件放进书架（可以一次选多本）', onclick: () => el.file.click() }, '导入'),
            h('button', { type: 'button', class: 'rd-tbtn', 'data-fk': 'rd-select', disabled: !books.length, title: '勾选几本书，一次删除', onclick: () => { selecting = true; picked.clear(); draw(); } }, '选择'),
            why ? h('span', { class: 'dim rd-why', 'data-fk': 'rd-why' }, why) : null,
            h('button', { type: 'button', class: 'rd-tbtn rd-tbtn-end', 'data-fk': 'rd-excerpts', title: '所有书里划过的线', onclick: () => ctx.openExcerpts() }, '摘抄'),
        ].filter(Boolean));
        return;
    }
    const all = books.length > 0 && books.every(b => picked.has(b.id));
    el.tools.replaceChildren(
        h('button', { type: 'button', class: 'rd-tbtn', 'data-fk': 'rd-select-all', disabled: !books.length, onclick: () => { if (all) picked.clear(); else for (const b of books) picked.add(b.id); draw(); } }, all ? '全不选' : '全选'),
        h('span', { class: 'dim rd-count', 'data-fk': 'rd-count' }, `已选 ${picked.size} 本`),
        h('button', { type: 'button', class: 'rd-tbtn danger', 'data-fk': 'rd-delete', disabled: !picked.size || !!why, title: why || '删除勾选的书（连同书里的划线和读到哪）', onclick: doDelete }, '删除'),
        h('button', { type: 'button', class: 'rd-tbtn ghost', 'data-fk': 'rd-select-cancel', onclick: () => { leaveSelect(); draw(); } }, '取消'));
}

function draw() {
    drawTools();
    if (!books.length) {
        leaveSelect();
        el.list.replaceChildren(h('div', { class: 'ph-empty rd-empty', 'data-fk': 'rd-empty' }, icon('reading'),
            h('p', null, '书架是空的。'),
            h('p', { class: 'dim' }, '点上面的「导入」，选 .txt 文件放进来。读到哪会自己记住，选中文字可以划线、或发给好友聊。')));
        return;
    }
    const now = new Date();
    const why = readingWriteBlocked();
    el.list.replaceChildren(...books.map(b => {
        const on = picked.has(b.id);
        const row = h('div', { class: `rd-book${selecting ? ' selecting' : ''}${on ? ' picked' : ''}`, 'data-fk': 'rd-book', 'data-id': b.id, 'data-title': b.title,
            role: 'button', tabindex: 0, 'aria-label': `${b.title}，读到 ${b.pct}%`,
            onclick: e => { if (e.target.closest('input, button')) return; activate(b); },
            onkeydown: e => { if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('input, button')) { e.preventDefault(); activate(b); } } },
            selecting ? h('input', { type: 'checkbox', class: 'rd-pick', 'data-fk': 'rd-pick', checked: on, 'aria-label': `选中《${b.title}》`,
                onchange: e => { if (e.target.checked) picked.add(b.id); else picked.delete(b.id); draw(); } }) : null,
            h('span', { class: 'rd-cover', 'aria-hidden': 'true' }, Array.from(b.title)[0] ?? '书'),
            h('span', { class: 'rd-book-main' },
                h('span', { class: 'rd-book-title', 'data-fk': 'rd-book-title' }, b.title),
                h('span', { class: 'rd-book-meta dim', 'data-fk': 'rd-book-meta' }, `${fmtChars(b.chars)} · 读到 ${b.pct}%`),
                h('span', { class: 'rd-book-meta dim', 'data-fk': 'rd-book-last' }, `上次读：${fmtReadAt(b.readAt, now)}`),
                h('span', { class: 'rd-bar', 'aria-hidden': 'true' }, h('span', { class: 'rd-bar-fill', style: `width:${b.pct}%` }))),
            selecting ? null : h('button', { type: 'button', class: 'rd-rename', 'data-fk': 'rd-rename', title: why || '改书名', 'aria-label': `给《${b.title}》改名`, disabled: !!why,
                onclick: () => doRename(b) }, '改名'));
        return row;
    }));
}

function activate(b) {
    if (selecting) {
        if (picked.has(b.id)) picked.delete(b.id); else picked.add(b.id);
        draw();
        return;
    }
    ctx.openBook(b.id);
}

// ───────────────────────────── 操作 ─────────────────────────────

async function doRename(b) {
    const t = await askText({ title: '改书名', value: b.title, rows: 1, maxLength: 200, ok: '保存' });
    if (t === null) return;
    try {
        if (!await renameBook(b.id, t)) toast(t.trim() ? '这本书已经不在了' : '书名不能是空的', 'error');
    } catch (e) { toast(e?.message ?? String(e), 'error'); }
    renderShelf();
}

async function doDelete() {
    const ids = [...picked];
    if (!ids.length) return;
    const names = ids.map(id => books.find(b => b.id === id)?.title).filter(Boolean);
    const ok = await askConfirm({
        title: '删除书', ok: '删除',
        text: `删除选中的 ${ids.length} 本书（${names.slice(0, 3).map(n => `《${n}》`).join('、')}${names.length > 3 ? '等' : ''}）？书里的划线和读到哪也会一起删，删掉就找不回来了。`,
    });
    if (!ok) return;
    try {
        const n = await deleteBooks(ids);
        toast(`已删除 ${n} 本书`, 'ok');
        leaveSelect();
    } catch (e) { toast(e?.message ?? String(e), 'error'); }
    renderShelf();
}

/** 导入一批文件（逐本；失败的跳过并记下原因） */
async function importFiles(files) {
    const why = readingWriteBlocked();
    if (why) { toast(why, 'error'); return; }
    if (importing) return;
    importing = true;
    drawTools();
    let added = 0;
    const bad = [];
    try {
        for (const f of files) {
            const name = f.name || '（无名文件）';
            try {
                if (!/\.txt$/i.test(name) && f.type !== 'text/plain') { bad.push(`${name}：只支持 .txt 文件`); continue; }
                if (f.size > MAX_BOOK_BYTES) { bad.push(`${name}：超过 ${MAX_BOOK_BYTES / 1024 / 1024} MB 的上限（${(f.size / 1024 / 1024).toFixed(1)} MB）`); continue; }
                setStatus(`正在导入《${titleFromFilename(name)}》…`);
                await tick();
                const d = decodeBook(await f.arrayBuffer());
                if (!d.ok) { bad.push(`${name}：${d.reason}`); continue; }
                await tick();
                const text = normalizeText(d.text);
                if (!text) { bad.push(`${name}：里面没有文字`); continue; }
                const book = buildBook(text);
                if (!book.segs.length) { bad.push(`${name}：里面没有文字`); continue; }
                await tick();
                await addBook({ title: titleFromFilename(name), ...book });
                added++;
            } catch (e) { bad.push(`${name}：${e?.message ?? e}`); }
        }
    } finally {
        importing = false;
        setStatus('');
    }
    await renderShelf();
    if (bad.length) {
        // 失败原因留在状态行里不自动消失（toast 3.5 秒就没了，多本时看不完）；toast 只说个数
        setStatus(`有 ${bad.length} 本没导入：${bad.join('；')}`);
        toast(`${added ? `导入了 ${added} 本；` : ''}${bad.length} 本没导入，原因在书架上方`, 'error');
    } else toast(`导入了 ${added} 本`, 'ok');
}
