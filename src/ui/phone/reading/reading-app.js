// 手机里的 Reading 应用：外壳（标题栏 + 书架 / 阅读两个画面）和「从别处跳进某本书」的入口。
//
// 画面结构（apps.js 的 buildAppView 遇到 reading 时交给这里建）：
//   section.ph-view.ph-app.ph-reading-app[data-view=reading]
//     header.ph-app-head       标题栏：返回、标题（书架 = Reading，阅读 = 书名）、右边（阅读时：目录、Aa 字号）
//     div.ph-app-body.ph-reading-body
//       .rd-shelf   书架（reading-shelf.js）
//       .rd-reader  阅读画面（reading-reader.js）
//
// 返回：阅读里 = 回书架（先把读到哪补写一次）；书架里 = 回桌面。
// 从桌面点 Reading 图标：每次都回书架（phone.js onAppHome，2026-11-29 用户定的规矩）；收起手机再打开保持原位（readerShown 把滚动位置补回去）。
// 带目标的打开（摘抄页点一条书里的划线）：openBookAt —— 打开手机、进 Reading、打开那本书、滚到那条划线、闪一下；不走 onAppHome。
//
// 这个应用不发任何模型请求。
//
// UI 模块之间有故意保留的循环依赖（phone.js → apps.js → 本文件 → phone.js 等）：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { openPhoneApp, onPhoneShown, onAppHome } from '../phone.js';
import { loadIndex, bookEntry } from './reading-store.js';
import { buildShelf, renderShelf, leaveSelect } from './reading-shelf.js';
import { buildReader, openReader, closeReader, readerShown, readerHidden, readerOpen, toggleToc, openFontMenu } from './reading-reader.js';

let section = null;
let appNav = null;           // phone.js 给的 {back}：回桌面
let mode = 'shelf';          // 'shelf' | 'reader'
let titleText = 'Reading';
const el = {};

/** 重画标题栏和两个画面的显示状态 */
function paintChrome() {
    const reading = mode === 'reader';
    el.title.textContent = reading ? titleText : 'Reading';
    el.title.title = reading ? titleText : '';
    el.right.replaceChildren();
    if (reading) {
        const font = h('button', { type: 'button', class: 'rd-headbtn', 'data-fk': 'rd-font', 'aria-label': '字号', title: '字号', onclick: () => openFontMenu(font) }, 'Aa');
        el.right.append(
            h('button', { type: 'button', class: 'rd-headbtn', 'data-fk': 'rd-toc-btn', 'aria-label': '目录', title: '目录', onclick: toggleToc }, '目录'),
            font);
    }
    const back = reading ? '返回书架' : '返回桌面';
    el.back.title = back;
    el.back.setAttribute('aria-label', back);
    section.dataset.mode = mode;
    el.shelf.hidden = reading;
    el.reader.hidden = !reading;
}

/** 回书架（离开阅读） */
function toShelf() {
    if (mode === 'reader' || readerOpen()) closeReader();
    mode = 'shelf';
    leaveSelect();
    paintChrome();
    renderShelf();
    el.body.scrollTop = 0;
}

function onBack() {
    if (mode === 'reader') toShelf();
    else appNav.back();
}

/**
 * 打开一本书（书架里点一行、摘抄页跳转）。
 * @param {string} id
 * @param {{seg?: number, off?: number, flash?: string}} [o]
 */
async function openBook(id, o = {}) {
    await loadIndex();
    const entry = bookEntry(id);
    if (!entry) { toast('这本书已经不在了', 'error'); toShelf(); return false; }
    mode = 'reader';
    titleText = entry.title;
    leaveSelect();
    paintChrome();
    // 画面先显示出来再打开：窗口化渲染要量真实的高度
    return openReader(entry, o);
}

/** apps.js 遇到 Reading 时调：建整个应用的画面（只建一次） */
export function buildReadingView(app, nav) {
    appNav = nav;
    const ctx = { toShelf, openBook };
    el.back = h('button', { class: 'ph-back', type: 'button', onclick: onBack }, icon('back'));
    el.title = h('h2', { class: 'ph-app-title rd-title' });
    el.right = h('span', { class: 'ph-app-head-pad rd-head-right' });
    el.shelf = buildShelf(ctx);
    el.reader = buildReader(ctx);
    el.body = h('div', { class: 'ph-app-body ph-reading-body' }, el.shelf, el.reader);
    section = h('section', { class: 'ph-view ph-app ph-reading-app', 'data-view': app.id, hidden: true },
        h('header', { class: 'ph-app-head' }, el.back, el.title, el.right), el.body);
    paintChrome();
    // 从桌面点 Reading：每次都回书架
    onAppHome('reading', toShelf);
    // 进到 Reading：书架重画 / 阅读画面把滚动位置补回去（手机收起时容器是 display:none，滚动位置丢了）；离开 Reading：把读到哪补写一次
    onPhoneShown(view => {
        if (view !== 'reading') { readerHidden(); return; }
        if (mode === 'reader') readerShown(); else renderShelf();
    });
    return section;
}

/**
 * 摘抄页点一条书里的划线：打开手机、进 Reading、打开那本书、定位到划线、闪一下。
 * @param {string} bookId
 * @param {{seg: number, off: number, flash?: string}} where  划线开头所在的段和段内第几个字
 */
export async function openBookAt(bookId, { seg, off, flash } = {}) {
    if (!section) return false;
    openPhoneApp('reading');
    return openBook(bookId, { seg, off, flash });
}
