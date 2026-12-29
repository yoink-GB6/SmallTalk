// 手机里的 Reading 应用：外壳（标题栏 + 书架 / 阅读两个画面）和「从别处跳进某本书」的入口。
//
// 画面结构（apps.js 的 buildAppView 遇到 reading 时交给这里建）：
//   section.ph-view.ph-app.ph-reading-app[data-view=reading]
//     header.ph-app-head       标题栏（整个应用只有这一栏）：返回、标题（书架 = Reading，阅读 = 书名，摘抄页 = 摘抄）、右边（阅读时：目录）
//     div.ph-app-body.ph-reading-body
//       .rd-shelf   书架（reading-shelf.js）
//       .rd-reader  阅读画面（reading-reader.js）
//       .rd-excerpts 摘抄页：所有书的划线按书分组（reading-excerpts.js；书架顶上最右边的「摘抄」进来）
//
// 返回：阅读里 = 回书架（先把读到哪补写一次）；摘抄页里 = 回书架；书架里 = 回桌面。
// 从桌面点 Reading 图标：每次都回书架（phone.js onAppHome，2026-11-29 用户定的规矩）；收起手机再打开保持原位（readerShown 把滚动位置补回去）。
// 带目标的打开（摘抄页点一条书里的划线）：openBookAt —— 打开手机、进 Reading、打开那本书、滚到那条划线、闪一下；不走 onAppHome。
//
// 这个应用不发任何模型请求。
//
// UI 模块之间有故意保留的循环依赖（phone.js → apps.js → 本文件 → phone.js 等）：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { openPhoneApp, onPhoneShown, onAppHome, onAppLayers, phoneNavChanged } from '../phone.js';
import { loadIndex, bookEntry } from './reading-store.js';
import { buildShelf, renderShelf, leaveSelect } from './reading-shelf.js';
import { buildReader, openReader, closeReader, readerShown, readerHidden, readerOpen, toggleToc, tocOpen, closeToc, toggleFind } from './reading-reader.js';
import { findOpen, closeFind } from './reading-find.js';
import { buildExcerpts, renderExcerpts, leaveExcerptSelect } from './reading-excerpts.js';

let section = null;
let appNav = null;           // phone.js 给的 {back}：回桌面
let mode = 'shelf';          // 'shelf' | 'reader' | 'excerpts'
let titleText = 'Reading';
const el = {};

/** 重画标题栏和两个画面的显示状态 */
function paintChrome() {
    const reading = mode === 'reader';
    const title = reading ? titleText : mode === 'excerpts' ? '摘抄' : 'Reading';
    el.title.textContent = title;
    el.title.title = reading ? titleText : '';
    el.right.replaceChildren();
    if (reading) el.right.append(h('button', { type: 'button', class: 'rd-headbtn', 'data-fk': 'rd-find-btn', 'aria-label': '搜索', title: '在这本书里搜索', onclick: toggleFind }, '搜索'), h('button', { type: 'button', class: 'rd-headbtn', 'data-fk': 'rd-toc-btn', 'aria-label': '目录', title: '目录', onclick: toggleToc }, '目录'));
    const back = mode === 'shelf' ? '返回桌面' : '返回书架';
    el.back.title = back;
    el.back.setAttribute('aria-label', back);
    section.dataset.mode = mode;
    el.shelf.hidden = mode !== 'shelf';
    el.reader.hidden = !reading;
    el.excerpts.hidden = mode !== 'excerpts';
    phoneNavChanged();   // 后退键：见 readingLayers
}

/** 后退键（phone.js onAppLayers）：阅读 / 摘抄页 = 一层（后退 = 标题栏返回 = 回书架）；搜索栏开着再一层（后退 = 关搜索）；目录 / 浮层盖在最上面又一层 */
function readingLayers() {
    if (mode === 'shelf') return [];
    const out = [{ id: mode, close: onBack }];
    if (mode === 'reader' && findOpen()) out.push({ id: 'find', close: closeFind });
    if (mode === 'reader' && tocOpen()) out.push({ id: 'toc', close: closeToc });
    return out;
}

/** 回书架（离开阅读） */
function toShelf() {
    if (mode === 'reader' || readerOpen()) closeReader();
    mode = 'shelf';
    leaveSelect();
    leaveExcerptSelect();
    paintChrome();
    renderShelf();
    el.body.scrollTop = 0;
}

/** 进摘抄页（书架顶上最右边的「摘抄」） */
function toExcerpts() {
    mode = 'excerpts';
    leaveSelect();
    paintChrome();
    renderExcerpts();
    el.body.scrollTop = 0;
}

function onBack() {
    if (mode !== 'shelf') toShelf();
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
    leaveExcerptSelect();
    paintChrome();
    // 画面先显示出来再打开：窗口化渲染要量真实的高度
    return openReader(entry, o);
}

/** apps.js 遇到 Reading 时调：建整个应用的画面（只建一次） */
export function buildReadingView(app, nav) {
    appNav = nav;
    const ctx = { toShelf, openBook, openExcerpts: toExcerpts };
    el.back = h('button', { class: 'ph-back', type: 'button', onclick: onBack }, icon('back'));
    el.title = h('h2', { class: 'ph-app-title rd-title' });
    el.right = h('span', { class: 'ph-app-head-pad rd-head-right' });
    el.shelf = buildShelf(ctx);
    el.reader = buildReader(ctx);
    el.excerpts = buildExcerpts(ctx);
    el.body = h('div', { class: 'ph-app-body ph-reading-body' }, el.shelf, el.reader, el.excerpts);
    section = h('section', { class: 'ph-view ph-app ph-reading-app', 'data-view': app.id, hidden: true },
        h('header', { class: 'ph-app-head' }, el.back, el.title, el.right), el.body);
    paintChrome();
    // 从桌面点 Reading：每次都回书架
    onAppHome('reading', toShelf);
    onAppLayers('reading', readingLayers);
    // 进到 Reading：书架重画 / 阅读画面把滚动位置补回去（手机收起时容器是 display:none，滚动位置丢了）；离开 Reading：把读到哪补写一次
    onPhoneShown(view => {
        if (view !== 'reading') { readerHidden(); return; }
        if (mode === 'reader') readerShown(); else if (mode === 'excerpts') renderExcerpts(); else renderShelf();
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
