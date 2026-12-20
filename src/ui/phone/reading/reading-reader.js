// Reading 的阅读画面：滚动着读、目录、记住读到哪、选中文字 → 划线 / 发给好友。
//
// ─────────────────────────── 大书怎么不卡（窗口化渲染） ───────────────────────────
// 书导入时已经切成一串「段」（reading.js；每段几千字）。页面里【只放眼前附近的几段】：
//   .rd-scroll（滚动容器）里依次是  .rd-top（顶部垫高）+ .rd-win（真正渲染的那几段）+ .rd-bot（底部垫高）。
//   垫高 = 没渲染的那些段的高度之和：量过的用量出来的真高度（hs），没量过的用估算（按字数 / 一行几个字 / 行高，再乘一个「估算校准系数」，
//   每量到一段就把系数往真实比例上挪一点），所以滚动条长度大致对、拖动滚动条能到大概的位置，真到了那里再把那几段渲染出来、量真高度、纠正。
//   滚动时（rAF 合并）：视口上下各留 1.5 个屏高的缓冲，缓冲里没渲染的段补上；离视口超过 4.5 个屏高的段摘掉（摘掉时它的真高度已经量过，垫高加上它，所以不会跳）。
//   窗口里的段数因此有上限（段比屏幕高时通常 3–4 段），和书有多大无关。
// 往上补一段时它的真高度和估算不同，内容会被顶开：每次改窗口都「钉住」当前屏上的一段（量它距容器顶部的位置），改完把 scrollTop 补回去——
//   这是手动做的滚动锚定（.rd-scroll 上写了 overflow-anchor: none，免得浏览器的自动锚定和这里打架）。
//
// ─────────────────────────── 位置怎么记 ───────────────────────────
// 进度 = {seg, off}：屏幕顶边落在第 seg 段、占这一段高度的比例换成「段内第几个字」（off = 比例 × 段长）。
// 不用像素：字号、屏宽一变像素就全错了；比例 → 字数再换回来，换字号后能回到差不多的位置。
// 停止滚动 700 毫秒后落盘（只写书架那条小记录，见 reading-store.js）；离开书、手机切到别的画面、页面隐藏时立刻补写。
// 手机收起时容器是 display:none，浏览器会丢掉滚动位置：再显示时（readerShown）按记着的进度重新定位。
//
// ─────────────────────────── 选字 → 划线 ───────────────────────────
// 每段渲染成【一个文字节点】（white-space: pre-wrap，换行就是 \n），所以选区端点（节点, 偏移）里的偏移就是段内第几个字，不用换算。
// 高亮用 CSS Custom Highlight API（和聊天划线同一个办法，不改 DOM；名字 rd-hl / rd-hl-note / rd-hl-flash，不和聊天的 st-hl 撞）。
// 不支持这套 API 的浏览器：划线照样存、摘抄页照样看，只是正文里不画底色，也点不了已划的字（第一次划线时说一句）。
// 划线的数据、位置运算全是 highlight.js 的（楼 = 段）；对不上文字的划线（reading.js anchorOk）不画、但不删。
// 选中文字后在选区下方冒出小工具条「划线 / 发给…」（画在手机屏幕里面，不是 body 上，免得盖住手机或被手机裁掉）。
// 只读标签页 / 停止保存 / 恢复中：能读、能发给好友，不能划线、不能改备注 / 删划线、进度不保存（静默）。
//
// UI 模块之间有故意保留的循环依赖：本文件顶层只放声明，兄弟 ui 模块的函数只在函数体里调用。

import { h, toast, uid } from '../../dom.js';
import { confirmDeleteNotedHighlight } from '../../dialog.js';   // 页内确认框（和聊天里删带备注的划线同一句）
import { addHighlight, removeHighlight, setHighlightNote, visibleHighlights } from '../../../highlight.js';
import {
    READ_FONT_PX, MAX_QUOTE, bookDoc, anchorOk, highlightFromSpan, prefixLengths, progressPct, spanText, tocIndexAt,
} from '../../../reading.js';
import { getBook, getHighlights, updateHighlights, saveProgress, readingWriteBlocked } from './reading-store.js';
import { sendToFriend } from './reading-send.js';
import { textBefore } from '../../../phone-bookctx.js';   // 「发给…」带的前文（2026-12-20）
import { phoneNavChanged } from '../phone.js';   // 后退键：目录开 / 关时让手机重算层（循环依赖：只在函数体里调用）

const BUF_SCREENS = 1.5;      // 视口上下各留几个屏高的缓冲（缓冲里没渲染的段补上）
const KEEP_SCREENS = 4.5;     // 离视口超过几个屏高的段摘掉
const SAVE_DELAY = 700;       // 停止滚动多久后落盘
const NAME_ALL = 'rd-hl', NAME_NOTE = 'rd-hl-note', NAME_FLASH = 'rd-hl-flash';
const supported = () => typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight !== 'undefined';

const el = {};     // 节点
let ctx = null;    // reading-app.js 给的 {toShelf, setHeader}
/** 当前打开的书：{id, entry, title, segs, toc, prefix, nl, hl, okHl, pos} */
let cur = null;
// 窗口状态
let first = 0, last = -1;
const els = new Map();      // 段号 → 它的 div
let hs = [];                // 量过的高度（0 = 没量过）
let raw = [];               // 估算的原始高度（还没乘校准系数）
let calib = 1;              // 估算校准系数
let metrics = { cpl: 20, lineH: 30, pad: 24 };
let entries = [];           // 现在画着的划线：[{id, seg, range}]
let raf = 0, saveTimer = 0, selTimer = 0;
let dragging = false;
let lastWidth = 0;
let tocBuilt = null;        // 目录节点是给哪本书建的

const visible = () => !!el.box && el.box.clientHeight > 0;
export const readerOpen = () => !!cur;

// ───────────────────────────── 建节点 ─────────────────────────────

export function buildReader(c) {
    ctx = c;
    el.top = h('div', { class: 'rd-top', 'aria-hidden': 'true' });
    el.win = h('div', { class: 'rd-win', 'data-fk': 'rd-win' });
    el.bot = h('div', { class: 'rd-bot', 'aria-hidden': 'true' });
    el.box = h('div', { class: 'rd-scroll', 'data-fk': 'rd-scroll', tabindex: 0, role: 'document', 'aria-label': '正文' }, el.top, el.win, el.bot);
    el.pct = h('div', { class: 'rd-pct', 'data-fk': 'rd-pct', 'aria-hidden': 'true' });
    el.toc = h('div', { class: 'rd-toc', 'data-fk': 'rd-toc', hidden: true, role: 'dialog', 'aria-label': '目录' });
    el.bar = h('div', { class: 'pop rd-selbar', 'data-fk': 'rd-selbar', hidden: true, role: 'toolbar', 'aria-label': '选中文字的操作' },
        h('button', { type: 'button', class: 'rd-selbtn', 'data-fk': 'rd-hl-btn', title: '把选中的文字划线（可以加备注，之后在 Clippings 里集中看）', onclick: () => commit('highlight') }, '划线'),
        h('button', { type: 'button', class: 'rd-selbtn', 'data-fk': 'rd-send-btn', title: '把选中的文字发给一个好友（先填进输入框，由你自己点发送）', onclick: () => commit('send') }, '发给…'));
    // 点按钮不能让选区塌掉（鼠标 / 触摸的「按下」默认会清选区）：拦掉，真正的动作在 click 里、用存下的选区副本
    el.bar.addEventListener('mousedown', e => e.preventDefault());
    el.bar.addEventListener('touchstart', e => e.preventDefault(), { passive: false });
    // 触屏：touchstart 被拦掉后浏览器不再补发 click（安卓 Chrome / Via），在 touchend 里替它点一下
    el.bar.addEventListener('touchend', e => { e.preventDefault(); e.target.closest?.('button')?.click(); });
    el.pop = null;
    el.pane = h('div', { class: 'rd-reader', 'data-fk': 'rd-reader', hidden: true }, el.box, el.pct, el.toc, el.bar);

    el.box.addEventListener('scroll', onScroll, { passive: true });
    el.win.addEventListener('mousedown', e => { if (e.button === 0) dragging = true; });
    document.addEventListener('mouseup', () => { if (dragging) { dragging = false; updateBar(); } });
    document.addEventListener('selectionchange', () => { clearTimeout(selTimer); selTimer = setTimeout(updateBar, 90); });
    document.addEventListener('touchend', () => { clearTimeout(selTimer); selTimer = setTimeout(updateBar, 150); }, true);
    el.win.addEventListener('click', onWinClick);
    // 点浮层外面关掉（备注有改动会自动保存）；Esc 关浮层 / 目录 / 工具条
    document.addEventListener('pointerdown', e => { if (el.pop && !el.pop.root.contains(e.target)) closePop(); }, true);
    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !visible()) return;
        if (el.pop) { e.preventDefault(); e.stopPropagation(); closePop(); }
        else if (!el.toc.hidden) { e.preventDefault(); e.stopPropagation(); setTocHidden(true); }
    }, true);
    // 宽度变了（宽屏 / 窄屏切换、手机从收起变成显示）：一行放几个字变了，估算和量过的高度都作废，按记着的进度重新定位
    new ResizeObserver(() => {
        const w = el.box.clientWidth;
        if (!cur?.segs || !w || Math.abs(w - lastWidth) < 2) return;
        lastWidth = w;
        relayoutAll(cur.pos);
    }).observe(el.box);
    addEventListener('pagehide', flushProgress);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushProgress(); });
    return el.pane;
}

// ───────────────────────────── 打开 / 关闭 ─────────────────────────────

/**
 * 打开一本书（调用方已经把阅读画面显示出来了：要量尺寸）。
 * @param {Object} entry 书架条目
 * @param {{seg?: number, off?: number, flash?: string}} [o]  不给 seg = 从上次读到的地方；flash = 到了之后让这条划线闪一下
 */
export async function openReader(entry, { seg, off, flash } = {}) {
    closeReader();
    const token = {};
    cur = { loading: token };
    const book = await getBook(entry.id);
    if (cur?.loading !== token) return false;   // 等的时候用户退出 / 开了别的书
    if (!book) { cur = null; toast('这本书的内容读不出来（数据可能坏了）；可以在书架里删掉它', 'error'); ctx.toShelf(); return false; }
    const hl = await getHighlights(entry.id);
    if (cur?.loading !== token) return false;
    const nl = book.segs.map(s => { let n = 0; for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) n++; return n; });
    const pos = Number.isInteger(seg)
        ? { seg: clamp(seg, 0, book.segs.length - 1), off: Math.max(0, off | 0) }
        : (entry.pos ? { seg: clamp(entry.pos.seg, 0, book.segs.length - 1), off: entry.pos.off } : { seg: 0, off: 0 });
    cur = { id: entry.id, entry, title: entry.title, segs: book.segs, toc: book.toc, prefix: prefixLengths(book.segs), nl, hl, okHl: [], pos };
    cur.okHl = hl.filter(x => anchorOk(x, cur.segs));
    tocBuilt = null;
    setTocHidden(true);
    lastWidth = el.box.clientWidth;
    applyFontVar();
    computeRaw();
    hs = new Array(book.segs.length).fill(0);
    calib = 1;
    jumpTo(pos.seg, pos.off);
    if (flash) flashHighlight(flash);
    return true;
}

/** 关掉阅读：把读到哪补写一次，清掉窗口 */
export function closeReader() {
    flushProgress();
    clearTimeout(saveTimer);
    closePop();
    hideBar();
    setTocHidden(true);
    cur = null;
    els.clear();
    el.win?.replaceChildren();
    first = 0; last = -1;
    if (supported()) { CSS.highlights.delete(NAME_ALL); CSS.highlights.delete(NAME_NOTE); CSS.highlights.delete(NAME_FLASH); }
    entries = [];
}

/** 阅读画面重新显示出来（收起手机再打开、从别的画面回来）：容器被 display:none 过，滚动位置丢了——按记着的进度重新定位；划线可能在摘抄页里删了，重读 */
export async function readerShown() {
    if (!cur?.id || !visible()) return;
    const id = cur.id;
    jumpTo(cur.pos.seg, cur.pos.off);
    const hl = await getHighlights(id);
    if (cur?.id !== id) return;
    setHighlights(hl);
}

/** 手机切到别的画面：把读到哪补写一次 */
export function readerHidden() { flushProgress(); closePop(); hideBar(); }

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// ───────────────────────────── 窗口 ─────────────────────────────

function applyFontVar() {
    el.box.style.setProperty('--rd-fs', `${READ_FONT_PX}px`);
    return READ_FONT_PX;
}

/** 估算每段的原始高度：一行放几个字（中文约 1em 一个字）× 行高；换行按半行算；再加段间距 */
function computeRaw() {
    const px = READ_FONT_PX;
    const cs = getComputedStyle(el.box);
    const w = Math.max(60, el.box.clientWidth - parseFloat(cs.paddingLeft || 0) - parseFloat(cs.paddingRight || 0));
    const cpl = Math.max(6, Math.floor(w / px));
    metrics = { cpl, lineH: px * 1.85, pad: px * 1.4 };
    raw = cur.segs.map((s, i) => ((s.length + cur.nl[i] * cpl * 0.5) / cpl) * metrics.lineH + metrics.pad);
}

const hOf = i => hs[i] || raw[i] * calib;

/** 垫高 = 窗口外各段的高度之和 */
function syncSpacers() {
    let t = 0, b = 0;
    for (let i = 0; i < first; i++) t += hOf(i);
    for (let i = last + 1; i < cur.segs.length; i++) b += hOf(i);
    el.top.style.height = `${t}px`;
    el.bot.style.height = `${b}px`;
}

function makeSeg(i) {
    const d = h('div', { class: 'rd-seg', 'data-seg': i });
    d.textContent = cur.segs[i];   // 一个文字节点（见文件头）；正文是不可信内容，只当文字放
    els.set(i, d);
    return d;
}

/** 量一段的真高度；第一次量到时顺手校准估算系数 */
function measureSeg(i) {
    const d = els.get(i);
    const v = d?.offsetHeight ?? 0;
    if (!v) return;
    if (!hs[i] && raw[i]) calib = clamp(calib * 0.7 + 0.3 * (v / raw[i]), 0.25, 4);
    hs[i] = v;
}

/** 屏幕上现在占着顶边的那一段（钉住它，改窗口后补回 scrollTop） */
function anchorSeg() {
    const top = el.box.scrollTop;
    for (let i = first; i <= last; i++) {
        const d = els.get(i);
        if (d && d.offsetTop + d.offsetHeight > top) return d;
    }
    return els.get(last) ?? null;
}

/** 改窗口：钉住屏上一段、执行 fn（改 first / last 和 DOM）、重算垫高、补回 scrollTop */
function relayout(fn) {
    const ref = anchorSeg();
    const before = ref ? ref.offsetTop : 0;
    fn();
    syncSpacers();
    if (ref && ref.isConnected) {
        const delta = ref.offsetTop - before;
        if (delta) el.box.scrollTop += delta;
    }
}

/** 把窗口重建成「只有第 seg 段」，定位到它的第 off 个字，再补满上下缓冲 */
function jumpTo(seg, off = 0) {
    if (!cur?.segs) return;
    seg = clamp(seg | 0, 0, cur.segs.length - 1);
    els.clear();
    el.win.replaceChildren();
    first = last = seg;
    el.win.append(makeSeg(seg));
    syncSpacers();
    measureSeg(seg);
    syncSpacers();
    const d = els.get(seg);
    const len = cur.segs[seg].length;
    const frac = len ? clamp(off / len, 0, 1) : 0;
    if (visible()) el.box.scrollTop = Math.max(0, d.offsetTop + frac * (hs[seg] || d.offsetHeight));
    cur.pos = { seg, off: Math.min(Math.max(0, off | 0), len) };
    fill();
    updatePct();
}

/**
 * 视口整个落在窗口外面（拖滚动条、一下子滚很远）：按垫高估出视口顶边落在第几段，直接把窗口重建到那里。
 * 不能靠下面的「一次补一段」慢慢爬过去：隔着几百段要补几百次，窗口会越爬越大。
 */
function farJump() {
    const fEl = els.get(first), lEl = els.get(last);
    if (!fEl || !lEl) return false;
    const vTop = el.box.scrollTop, vBot = vTop + el.box.clientHeight;
    if (vTop <= lEl.offsetTop + lEl.offsetHeight && vBot >= fEl.offsetTop) return false;
    let y = vTop - el.top.offsetTop;   // 顶部垫高的上沿 = 内容的起点；垫高 = 前面各段（量过的用真高度、没量过的用估算）
    let i = 0;
    for (; i < cur.segs.length - 1; i++) {
        const hh = hOf(i);
        if (y < hh) break;
        y -= hh;
    }
    jumpTo(i, clamp(y / Math.max(1, hOf(i)), 0, 1) * cur.segs[i].length);
    return true;
}

/** 按当前视口把窗口补满 / 摘掉远处的段 */
function fill() {
    if (!cur?.segs || !visible()) return;
    for (const i of els.keys()) measureSeg(i);
    if (farJump()) return;   // jumpTo 里已经 fill 过一遍
    const vh = el.box.clientHeight;
    const buf = vh * BUF_SCREENS, keep = vh * KEEP_SCREENS;
    let dirty = false;
    for (let guard = 0; guard < 16; guard++) {
        const vTop = el.box.scrollTop, vBot = vTop + vh;
        const fEl = els.get(first), lEl = els.get(last);
        if (!fEl || !lEl) break;
        let changed = false;
        if (first > 0 && fEl.offsetTop > vTop - buf) {
            relayout(() => { first--; el.win.insertBefore(makeSeg(first), el.win.firstChild); measureSeg(first); });
            changed = true;
        } else if (last < cur.segs.length - 1 && lEl.offsetTop + lEl.offsetHeight < vBot + buf) {
            relayout(() => { last++; el.win.append(makeSeg(last)); measureSeg(last); });
            changed = true;
        } else if (first < last && fEl.offsetTop + fEl.offsetHeight < vTop - keep) {
            relayout(() => { els.get(first).remove(); els.delete(first); first++; });
            changed = true;
        } else if (last > first && lEl.offsetTop > vBot + keep) {
            relayout(() => { els.get(last).remove(); els.delete(last); last--; });
            changed = true;
        }
        if (!changed) break;
        dirty = true;
    }
    if (dirty) paint();
    else if (!entries.length && cur.okHl.length) paint();
}

/** 字号 / 宽度变了：量过的高度和估算全部作废，按 pos 重新定位 */
function relayoutAll(pos) {
    if (!cur?.segs) return;
    hs = new Array(cur.segs.length).fill(0);
    calib = 1;
    computeRaw();
    jumpTo(pos.seg, pos.off);
}

// ───────────────────────────── 滚动、进度 ─────────────────────────────

/** 屏幕顶边现在读到哪：{seg, off}；滚到书尾 = 最后一段的末尾（所以读完是 100%） */
function currentPos() {
    const b = el.box;
    if (last === cur.segs.length - 1 && b.scrollTop + b.clientHeight >= b.scrollHeight - 2) return { seg: last, off: cur.segs[last].length };
    const top = b.scrollTop;
    for (let i = first; i <= last; i++) {
        const d = els.get(i);
        if (d && d.offsetTop + d.offsetHeight > top) {
            const frac = clamp((top - d.offsetTop) / Math.max(1, d.offsetHeight), 0, 1);
            return { seg: i, off: Math.round(frac * cur.segs[i].length) };
        }
    }
    return { seg: last, off: cur.segs[last].length };
}

function updatePct() {
    if (!cur?.prefix) return;
    const p = progressPct(cur.prefix, cur.pos.seg, cur.pos.off);
    el.pct.textContent = `${p}%`;
    el.pct.dataset.pct = String(p);
}

function onScroll() {
    if (raf || !cur?.segs) return;
    raf = requestAnimationFrame(() => {
        raf = 0;
        if (!cur?.segs || !visible()) return;   // 手机收起 / 切走时容器被 display:none，会有一次被重置的滚动，别当成读到了开头
        fill();
        cur.pos = currentPos();
        updatePct();
        if (!el.pop) positionBar();
        clearTimeout(saveTimer);
        saveTimer = setTimeout(flushProgress, SAVE_DELAY);
    });
}

/** 把读到哪写下去（只写书架那条小记录）。没有变化 / 只读 / 手机没显示 = 不写 */
export function flushProgress() {
    clearTimeout(saveTimer);
    if (!cur?.segs || !cur.pos) return;
    const { seg, off } = cur.pos;
    const key = `${seg}:${off}`;
    if (cur.saved === key) return;
    cur.saved = key;
    const pct = progressPct(cur.prefix, seg, off);
    saveProgress(cur.id, seg, off, pct).then(ok => { if (!ok && cur) cur.saved = null; });
}

// ───────────────────────────── 目录 ─────────────────────────────

function buildToc() {
    if (tocBuilt === cur.id) return;
    tocBuilt = cur.id;
    el.toc.replaceChildren(
        h('div', { class: 'rd-toc-head' }, h('b', null, '目录'),
            h('button', { type: 'button', class: 'rd-toc-close', 'data-fk': 'rd-toc-close', 'aria-label': '关闭目录', onclick: () => { setTocHidden(true); } }, '✕')),
        h('div', { class: 'rd-toc-list', 'data-fk': 'rd-toc-list' }, cur.toc.map((e, i) =>
            h('button', { type: 'button', class: 'rd-toc-item', 'data-fk': 'rd-toc-item', 'data-s': e.s, 'data-i': i, onclick: () => { setTocHidden(true); jumpTo(e.s, 0); } }, e.t))));
}

/** 目录的开 / 关都走这里：顺手让手机重算后退键的层（目录开着算一层，见 reading-app.js readingLayers） */
function setTocHidden(v) {
    if (el.toc.hidden === v) return;
    el.toc.hidden = v;
    phoneNavChanged();
}
/** 目录开着吗 / 关掉目录（后退键用） */
export const tocOpen = () => !!el.toc && !el.toc.hidden;
export function closeToc() { if (el.toc) setTocHidden(true); }

/** 标题栏的「目录」：开 / 关；开时把当前章标出来、滚到中间 */
export function toggleToc() {
    if (!cur?.segs) return;
    if (!el.toc.hidden) { setTocHidden(true); return; }
    closePop(); hideBar();
    buildToc();
    setTocHidden(false);
    const at = tocIndexAt(cur.toc, cur.pos.seg);
    const list = el.toc.querySelector('.rd-toc-list');
    for (const b of list.children) b.classList.toggle('on', Number(b.dataset.i) === at);
    const item = list.children[at];
    if (item) list.scrollTop = item.offsetTop - list.clientHeight / 2 + item.offsetHeight / 2;
}

// ───────────────────────────── 画高亮 ─────────────────────────────

/** 换一份划线列表（划线 / 改备注 / 删除之后、从摘抄页回来重读之后） */
function setHighlights(list) {
    cur.hl = list;
    cur.okHl = list.filter(x => anchorOk(x, cur.segs));
    paint();
}

/** 按现在窗口里的段重画高亮（DOM 一个字不动；Range 绑在文字节点上，窗口一变就要重建） */
function paint() {
    entries = [];
    if (!supported() || !cur?.segs) return;
    const all = new Highlight(), noted = new Highlight();
    if (cur.okHl.length) {
        for (const p of visibleHighlights(cur.okHl, bookDoc(cur.segs))) {
            const d = els.get(p.floor);
            const t = d?.firstChild;
            if (!t) continue;
            const r = document.createRange();
            r.setStart(t, p.start);
            r.setEnd(t, p.end);
            entries.push({ id: p.id, seg: p.floor, range: r });
            all.add(r);
            if (p.note !== undefined && p.last) noted.add(r);   // 带备注的加下划线（跨段的只在最后一段标）
        }
    }
    CSS.highlights.set(NAME_ALL, all);
    CSS.highlights.set(NAME_NOTE, noted);
    if (el.pop && !cur.hl.some(x => x.id === el.pop.id)) closePop();
}

/** 跳转后让这条划线闪一下（1.6 秒） */
function flashHighlight(id) {
    paint();
    const hit = entries.filter(e => e.id === id);
    if (!supported() || !hit.length) return;
    CSS.highlights.set(NAME_FLASH, new Highlight(...hit.map(e => e.range)));
    setTimeout(() => CSS.highlights.delete(NAME_FLASH), 1600);
}

// ───────────────────────────── 选字 → 工具条 ─────────────────────────────

let saved = null;   // 工具条对应的选区副本

function hideBar() { el.bar && (el.bar.hidden = true); saved = null; }

/** 选区变了：该出工具条就出（两端都在正文里、选了字、手没有正拖着） */
function updateBar() {
    if (!cur?.segs || !visible() || el.pop || !el.toc.hidden) return hideBar();
    const sel = getSelection();
    if (dragging || !sel || !sel.rangeCount || sel.isCollapsed) return hideBar();
    const r = sel.getRangeAt(0);
    if (!el.win.contains(r.startContainer) || !el.win.contains(r.endContainer)) return hideBar();
    if (!sel.toString().trim()) return hideBar();
    saved = r.cloneRange();
    el.bar.hidden = false;
    positionBar();
}

/** 工具条放在选区末端下面（手机上再让开一截：系统的拖动把手在那里）；下面放不下放上面。坐标是相对阅读画面的 */
function positionBar() {
    if (el.bar.hidden || !saved) return;
    const rects = [...saved.getClientRects()].filter(r => r.width > 0 || r.height > 0);
    if (!rects.length) return hideBar();
    const pane = el.pane.getBoundingClientRect();
    const lastR = rects[rects.length - 1], firstR = rects[0];
    const touch = matchMedia('(pointer: coarse)').matches;
    const w = el.bar.offsetWidth, hh = el.bar.offsetHeight;
    let top = lastR.bottom - pane.top + (touch ? 34 : 8);
    if (top + hh > pane.height - 6) top = Math.max(6, firstR.top - pane.top - hh - (touch ? 44 : 8));
    const left = clamp(lastR.right - pane.left - w / 2, 6, Math.max(6, pane.width - w - 6));
    el.bar.style.left = `${Math.round(left)}px`;
    el.bar.style.top = `${Math.round(top)}px`;
    // 选区被滚出屏幕：收起（不让它悬在半空）
    if (lastR.bottom < pane.top || firstR.top > pane.bottom) hideBar();
}

/** 选区 → 起止点 {seg, offset}（只看窗口里渲染着的段；见文件头） */
function spansOf(range) {
    let a = null, b = null;
    for (let i = first; i <= last; i++) {
        const d = els.get(i);
        if (!d || !range.intersectsNode(d)) continue;
        const len = cur.segs[i].length, t = d.firstChild;
        const s = t && range.startContainer === t ? range.startOffset : (range.startContainer === d ? (range.startOffset ? len : 0) : 0);
        const e = t && range.endContainer === t ? range.endOffset : (range.endContainer === d ? (range.endOffset ? len : 0) : len);
        if (!a) a = { seg: i, offset: Math.min(s, len) };
        b = { seg: i, offset: Math.min(e, len) };
    }
    return a && b ? { a, b } : null;
}

async function commit(what) {
    const range = saved;
    if (!range || !cur?.segs) return hideBar();
    const sp = spansOf(range);
    if (!sp) { hideBar(); return toast('没有选到可以用的文字', 'error'); }
    if (what === 'send') {
        const text = spanText(cur.segs, sp.a, sp.b);
        if (!text) { hideBar(); return toast('没有选到可以发的文字', 'error'); }
        getSelection()?.removeAllRanges();
        hideBar();
        // 选中位置之前的一段正文（字数按 Me →「聊天设置」里的设置，从段落 / 句子边界起；phone-bookctx.js textBefore）作为隐藏前文一起带过去，对方能接着聊（2026-12-20）。
        // 字数要等手机的数据读进来才知道，所以把「段 + 位置」交给 sendToFriend，它在读完会话列表之后再取
        return sendToFriend(cur.title, text, { before: len => textBefore(cur.segs, sp.a, len) });
    }
    const why = readingWriteBlocked();
    if (why) return toast(why, 'error');
    const r = highlightFromSpan(cur.segs, sp.a, sp.b, { newId: uid });
    if (r.error === 'long') return toast(`一次最多划 ${MAX_QUOTE} 字，选短一点再划`, 'error');
    if (r.error) return toast('没有选到可以划的文字', 'error');
    const id = cur.id;
    let dup = false;
    let list;
    try {
        list = await updateHighlights(id, l => { const n = addHighlight(l, r.highlight); dup = n === l; return dup ? null : n; });
    } catch (e) { return toast(e?.message ?? String(e), 'error'); }
    if (cur?.id !== id) return;
    getSelection()?.removeAllRanges();
    hideBar();
    if (dup) return toast('这一段已经划过了');
    if (!list) return toast('这本书已经不在了', 'error');
    setHighlights(list);
    if (!supported() && !commit.warned) { commit.warned = true; toast('已划线。这个浏览器不支持画高亮（需要较新的浏览器），划过的内容可以在 Clippings 里看', 'ok'); }
}

// ───────────────────────────── 点已划的字 → 备注 / 删除 ─────────────────────────────

function onWinClick(e) {
    if (!entries.length || getSelection()?.isCollapsed === false) return;
    let best = null;
    for (const en of entries) {
        if (!en.range.startContainer.isConnected) continue;
        const rects = [...en.range.getClientRects()];
        if (!rects.some(r => e.clientX >= r.left - 1 && e.clientX <= r.right + 1 && e.clientY >= r.top - 1 && e.clientY <= r.bottom + 1)) continue;
        const len = en.range.toString().length;
        if (!best || len < best.len) best = { id: en.id, len };   // 几条重叠时取最短的（最里面那条）
    }
    if (best) openPop(best.id, e.clientX, e.clientY);
}

export function closePop(saveNote = true) {
    if (!el.pop) return;
    const p = el.pop;
    el.pop = null;   // 先置空：下面的保存会重画，重画里会检查它
    if (saveNote && !p.ta.disabled && p.ta.value.trim() !== p.saved && cur?.id === p.bookId && readingWriteBlocked() === null) {
        updateHighlights(p.bookId, l => setHighlightNote(l, p.id, p.ta.value)).then(list => { if (list && cur?.id === p.bookId) setHighlights(list); }).catch(() => {});
    }
    p.root.remove();
}

function openPop(id, x, y) {
    closePop();
    hideBar();
    const hl = cur.hl.find(k => k.id === id);
    if (!hl) return;
    const bookId = cur.id;
    const why = readingWriteBlocked();
    const savedNote = hl.note ?? '';
    const ta = h('textarea', { class: 'rd-note', 'data-fk': 'rd-note', rows: 3, maxLength: 5000, placeholder: '备注（可以留空）', disabled: why !== null });
    ta.value = savedNote;
    const act = fn => async () => {
        const w = readingWriteBlocked();
        if (w) return toast(w, 'error');
        try { const list = await fn(); if (list && cur?.id === bookId) setHighlights(list); } catch (e) { toast(e?.message ?? String(e), 'error'); }
    };
    const root = h('div', { class: 'pop rd-pop', 'data-fk': 'rd-pop', role: 'dialog', 'aria-label': '划线' },
        ta,
        why ? h('div', { class: 'dim rd-pop-why' }, why) : null,
        h('div', { class: 'rd-pop-row' },
            h('button', { type: 'button', class: 'btn rd-popbtn primary', 'data-fk': 'rd-note-save', disabled: why !== null,
                onclick: act(async () => { const list = await updateHighlights(bookId, l => setHighlightNote(l, id, ta.value)); if (el.pop) el.pop.saved = ta.value.trim(); closePop(false); return list; }) }, '保存备注'),
            h('button', { type: 'button', class: 'btn rd-popbtn', 'data-fk': 'rd-hl-del', disabled: why !== null,
                onclick: act(async () => {
                    if (hl.note) {
                        if (!await confirmDeleteNotedHighlight()) return null;
                        // 确认框开着的时候可能变了（只读 / 正在恢复 / 换了一本书）：重新判断；这条已经不在了 removeHighlight 什么都不做
                        const w = readingWriteBlocked();
                        if (w) { toast(w, 'error'); return null; }
                        if (cur?.id !== bookId) return null;
                    }
                    const list = await updateHighlights(bookId, l => removeHighlight(l, id));
                    if (el.pop?.id === id) closePop(false);   // 浮层多半已经因为点确认框关了；只关还是这条的浮层
                    return list;
                }) }, '删除划线'),
            h('button', { type: 'button', class: 'btn rd-popbtn ghost', 'data-fk': 'rd-pop-close', title: '关闭（Esc；改了的备注会自动保存）', onclick: () => closePop() }, '✕')));
    el.pop = { id, root, ta, saved: savedNote.trim(), bookId };
    el.pane.append(root);
    const pane = el.pane.getBoundingClientRect();
    const w = root.offsetWidth, hh = root.offsetHeight;
    const px = x - pane.left, py = y - pane.top;
    root.style.left = `${Math.round(clamp(px - w / 2, 6, Math.max(6, pane.width - w - 6)))}px`;
    root.style.top = `${Math.round(py + 14 + hh > pane.height - 6 ? Math.max(6, py - hh - 14) : py + 14)}px`;
    if (!why) ta.focus({ preventScroll: true });
}
