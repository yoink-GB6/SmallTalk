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
// 角色写的评论（2026-12-29）同一套办法画双线（名字 rd-cmt，位置形状和划线一样）；点线的浮层里先列评论（只读）、下面才是自己那条划线的备注。进度条 / 评论列表在 reading-comments-ui.js；生成只从书架点，这里没有入口。
// 浮层开着时正文不能滚（用户定的）：阅读画面上盖一层看不见的 .rd-veil（滚轮 / 手指滑动落在它上面，点一下 = 关浮层），键盘翻页键在 keydown 里拦掉。
// 书内搜索（2026-12-30）：搜索栏和高亮在 reading-find.js，这里只给它位置运算（topPos / visibleAt / revealAt）；窗口一变（jumpTo / paint）叫它重画。
// 书末的总书评列表 .rd-end 在正文后面（.rd-bot 之后），每本书都有（最下面是用户自己写总书评的一行）；书刚打开、评论还没读回来那一下是藏着的。算「读到哪」时正文的尽头是它的上沿，不是容器的最底下（见 currentPos / jumpTo / farJump）。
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
import { getBookComments, onCommentsChange } from './reading-comments-store.js';
import { onCommentRun } from './reading-comments-run.js';
import { buildRunBar, fillComments, fillReviewList } from './reading-comments-ui.js';
import { textBefore } from '../../../phone-bookctx.js';   // 「发给…」带的前文（2026-12-20）
import { phoneNavChanged } from '../phone.js';   // 后退键：目录开 / 关时让手机重算层（循环依赖：只在函数体里调用）
import { buildFind, closeFind, findOpen, openFind, paintFind } from './reading-find.js';   // 书内搜索（2026-12-30）

const BUF_SCREENS = 1.5;      // 视口上下各留几个屏高的缓冲（缓冲里没渲染的段补上）
const KEEP_SCREENS = 4.5;     // 离视口超过几个屏高的段摘掉
const SAVE_DELAY = 700;       // 停止滚动多久后落盘
const NAME_ALL = 'rd-hl', NAME_NOTE = 'rd-hl-note', NAME_FLASH = 'rd-hl-flash', NAME_CMT = 'rd-cmt';
const supported = () => typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight !== 'undefined';
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' ']);

const el = {};     // 节点
let ctx = null;    // reading-app.js 给的 {toShelf, setHeader}
/** 当前打开的书：{id, entry, title, segs, toc, prefix, nl, hl, okHl, cmt, okCmt, pos}（cmt = 这本书的评论记录） */
let cur = null;
// 窗口状态
let first = 0, last = -1;
const els = new Map();      // 段号 → 它的 div
let hs = [];                // 量过的高度（0 = 没量过）
let raw = [];               // 估算的原始高度（还没乘校准系数）
let calib = 1;              // 估算校准系数
let metrics = { cpl: 20, lineH: 30, pad: 24 };
let entries = [];           // 现在画着的划线：[{id, seg, range}]
let cmtEntries = [];        // 现在画着的角色评论，同样的形状（id = 评论 id）
let cmtSeq = 0;             // 评论连着变的时候只认最后一次读到的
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
    el.end = h('div', { class: 'rd-end', 'data-fk': 'rd-end', hidden: true });
    el.box = h('div', { class: 'rd-scroll', 'data-fk': 'rd-scroll', tabindex: 0, role: 'document', 'aria-label': '正文' }, el.top, el.win, el.bot, el.end);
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
    el.run = buildRunBar();
    const find = buildFind({
        segs: () => cur?.segs,
        rendered: () => [...els.keys()],
        textNode: i => els.get(i)?.firstChild,
        top: topPos,
        visibleAt,
        reveal: revealAt,
        changed: () => phoneNavChanged(),
    });
    el.pane = h('div', { class: 'rd-reader', 'data-fk': 'rd-reader', hidden: true }, find, el.box, el.run.bar, el.pct, el.toc, el.bar);
    onCommentRun(() => el.run.render(cur?.id));
    onCommentsChange(id => { if (cur?.id === id) refreshComments(); });

    el.box.addEventListener('scroll', onScroll, { passive: true });
    el.win.addEventListener('mousedown', e => { if (e.button === 0) dragging = true; });
    document.addEventListener('mouseup', () => { if (dragging) { dragging = false; updateBar(); } });
    document.addEventListener('selectionchange', () => { clearTimeout(selTimer); selTimer = setTimeout(updateBar, 90); });
    document.addEventListener('touchend', () => { clearTimeout(selTimer); selTimer = setTimeout(updateBar, 150); }, true);
    el.win.addEventListener('click', onWinClick);
    // 点浮层外面关掉（备注有改动会自动保存）；Esc 关浮层 / 目录 / 工具条。
    // 盖在正文上的 .rd-veil 例外：它等 click 再关——按下就关的话，接着的这一划会落到正文上把书翻走
    document.addEventListener('pointerdown', e => { if (el.pop && !el.pop.root.contains(e.target) && e.target !== el.pop.veil) closePop(); }, true);
    document.addEventListener('keydown', e => {
        // 浮层开着：翻页键不许滚正文（在备注框里打字、在评论列表里滚、用空格按按钮照常）
        if (el.pop && visible() && SCROLL_KEYS.has(e.key)) {
            const t = e.target;
            if (!(t.closest?.('textarea, input, select, [contenteditable="true"], .rd-cmt-list') || (e.key === ' ' && t.closest?.('button')))) e.preventDefault();
            return;
        }
        if (e.key !== 'Escape' || !visible()) return;
        if (el.pop) { e.preventDefault(); e.stopPropagation(); closePop(); }
        else if (!el.toc.hidden) { e.preventDefault(); e.stopPropagation(); setTocHidden(true); }
        else if (findOpen()) { e.preventDefault(); e.stopPropagation(); closeFind(); }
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
    const [hl, cmt] = await Promise.all([getHighlights(entry.id), getBookComments(entry.id)]);
    if (cur?.loading !== token) return false;
    const nl = book.segs.map(s => { let n = 0; for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) n++; return n; });
    const pos = Number.isInteger(seg)
        ? { seg: clamp(seg, 0, book.segs.length - 1), off: Math.max(0, off | 0) }
        : (entry.pos ? { seg: clamp(entry.pos.seg, 0, book.segs.length - 1), off: entry.pos.off } : { seg: 0, off: 0 });
    cur = { id: entry.id, entry, title: entry.title, segs: book.segs, toc: book.toc, prefix: prefixLengths(book.segs), nl, hl, okHl: [], cmt, okCmt: [], pos };
    cur.okHl = hl.filter(x => anchorOk(x, cur.segs));
    cur.okCmt = cmt.items.filter(x => anchorOk(x, cur.segs));
    el.run.render(cur.id);
    tocBuilt = null;
    setTocHidden(true);
    lastWidth = el.box.clientWidth;
    applyFontVar();
    computeRaw();
    hs = new Array(book.segs.length).fill(0);
    calib = 1;
    jumpTo(pos.seg, pos.off);
    if (flash) flashHighlight(flash);
    renderEnd();   // 不等它：要读角色卡；它出现在视口下面，不动现在的位置
    return true;
}

/** 关掉阅读：把读到哪补写一次，清掉窗口 */
export function closeReader() {
    flushProgress();
    clearTimeout(saveTimer);
    closePop();
    closeFind();
    hideBar();
    setTocHidden(true);
    cur = null;
    els.clear();
    el.win?.replaceChildren();
    if (el.end) { el.end.hidden = true; el.end.replaceChildren(); }
    el.run?.render(null);
    first = 0; last = -1;
    if (supported()) { for (const n of [NAME_ALL, NAME_NOTE, NAME_FLASH, NAME_CMT]) CSS.highlights.delete(n); }
    entries = [];
    cmtEntries = [];
}

/** 阅读画面重新显示出来（收起手机再打开、从别的画面回来）：容器被 display:none 过，滚动位置丢了——按记着的进度重新定位；划线可能在摘抄页里删了，重读 */
export async function readerShown() {
    if (!cur?.id || !visible()) return;
    const id = cur.id;
    jumpTo(cur.pos.seg, cur.pos.off);
    const hl = await getHighlights(id);
    if (cur?.id !== id) return;
    setHighlights(hl);
    refreshComments();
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
    entries = [];       // 旧节点上的 Range 作废了：清掉，下面的 fill 才会重画
    cmtEntries = [];
    first = last = seg;
    el.win.append(makeSeg(seg));
    syncSpacers();
    measureSeg(seg);
    syncSpacers();
    const d = els.get(seg);
    const len = cur.segs[seg].length;
    const frac = len ? clamp(off / len, 0, 1) : 0;
    if (visible()) {
        // 记着的是「读完了」而书末有总书评那一块：停在正文最后一屏（和没有那一块时一样），别把正文顶出屏幕只剩列表
        el.box.scrollTop = !el.end.hidden && seg === cur.segs.length - 1 && off >= len
            ? Math.max(0, el.end.offsetTop - el.box.clientHeight)
            : Math.max(0, d.offsetTop + frac * (hs[seg] || d.offsetHeight));
    }
    cur.pos = { seg, off: Math.min(Math.max(0, off | 0), len) };
    fill();
    updatePct();
    paintFind();   // 节点全换过了；fill 没有补段时不会走到 paint()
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
    // 滚进了书末的总书评那一块（它比屏幕高时视口会整个离开正文）：下面没有段可补，不是「跳远了」——当成跳远会把人拽回正文
    if (last === cur.segs.length - 1 && !el.end.hidden && vBot >= fEl.offsetTop) return false;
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
    else if (!entries.length && !cmtEntries.length && (cur.okHl.length || cur.okCmt.length)) paint();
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

/** 屏幕顶边现在读到哪：{seg, off}；滚到书尾 = 最后一段的末尾（所以读完是 100%；书末的总书评那一块不算正文） */
function currentPos() {
    const b = el.box;
    const textEnd = el.end.hidden ? b.scrollHeight : el.end.offsetTop;
    if (last === cur.segs.length - 1 && b.scrollTop + b.clientHeight >= textEnd - 2) return { seg: last, off: cur.segs[last].length };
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

// ───────────────────────────── 书内搜索要用的位置运算（界面在 reading-find.js） ─────────────────────────────

/** 第 seg 段第 off 个字起 len 个字的 Range；那一段没渲染 = null */
function rangeAt(seg, off, len) {
    const t = els.get(seg)?.firstChild;
    if (!t || off + len > t.length) return null;
    const r = document.createRange();
    r.setStart(t, off);
    r.setEnd(t, off + len);
    return r;
}

/** 屏幕顶边的第一个字（二分找；currentPos 的 off 是按高度比例估的，挑「往后第一处」不够准） */
function topPos() {
    const top = el.box.getBoundingClientRect().top;
    for (let i = first; i <= last; i++) {
        const d = els.get(i);
        if (!d || d.getBoundingClientRect().bottom <= top + 1) continue;
        let lo = 0, hi = cur.segs[i].length;
        while (lo < hi) {
            const m = (lo + hi) >> 1;
            const r = rangeAt(i, m, 1)?.getBoundingClientRect();
            if (r && r.bottom <= top + 1) lo = m + 1; else hi = m;
        }
        return { seg: i, off: lo };
    }
    return { ...cur.pos };
}

function visibleAt(seg, off, len) {
    const r = rangeAt(seg, off, len)?.getBoundingClientRect();
    const b = el.box.getBoundingClientRect();
    return !!r && r.bottom > b.top && r.top < b.bottom;
}

/** 滚到这一处，让它落在屏幕偏上（约三成高的地方）；那一段没画就照点目录的做法 jumpTo 过去。返回它的 Range */
function revealAt(seg, off, len) {
    if (!cur?.segs || !visible()) return null;
    if (!els.has(seg)) jumpTo(seg, off);
    const place = () => {
        const rect = rangeAt(seg, off, len)?.getClientRects()[0];
        if (!rect) return;
        const b = el.box.getBoundingClientRect();
        el.box.scrollTop += (rect.top - b.top) / (b.height / el.box.offsetHeight || 1) - el.box.clientHeight * 0.3;
    };
    place();
    fill();
    place();   // 补段 / 量到真高度之后再对一次
    cur.pos = currentPos();
    updatePct();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushProgress, SAVE_DELAY);
    return rangeAt(seg, off, len);
}

/** 标题栏的「搜索」：开 / 关。开之前先收掉浮层和目录（它们盖着正文） */
export function toggleFind() {
    if (!cur?.segs) return;
    if (findOpen() && el.toc.hidden) { closeFind(); return; }
    closePop(); hideBar();
    setTocHidden(true);
    openFind();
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
/**
 * 后退键用（reading-app.js readingLayers 的第二层）：阅读画面上盖着的那一层开着吗 / 关掉它。
 * 这一层 = 目录或点线的浮层（两个不会同时开：开目录先关浮层，目录盖着时点不到正文）。
 */
export const tocOpen = () => (!!el.toc && !el.toc.hidden) || !!el.pop;
export function closeToc() { if (el.pop) closePop(); else if (el.toc) setTocHidden(true); }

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
    cmtEntries = [];
    if (!supported() || !cur?.segs) return;
    const all = new Highlight(), noted = new Highlight(), commented = new Highlight();
    const each = (list, fn) => {
        if (!list.length) return;
        for (const p of visibleHighlights(list, bookDoc(cur.segs))) {
            const t = els.get(p.floor)?.firstChild;
            if (!t) continue;
            const r = document.createRange();
            r.setStart(t, p.start);
            r.setEnd(t, p.end);
            fn(p, r);
        }
    };
    each(cur.okHl, (p, r) => {
        entries.push({ id: p.id, seg: p.floor, range: r });
        all.add(r);
        if (p.note !== undefined && p.last) noted.add(r);   // 带备注的加下划线（跨段的只在最后一段标）
    });
    each(cur.okCmt, (p, r) => { cmtEntries.push({ id: p.id, seg: p.floor, range: r }); commented.add(r); });
    CSS.highlights.set(NAME_ALL, all);
    CSS.highlights.set(NAME_NOTE, noted);
    CSS.highlights.set(NAME_CMT, commented);
    paintFind();
    if (el.pop?.id && !cur.hl.some(x => x.id === el.pop.id)) closePop();
}

/** 评论记录变了（跑着时又写下一批、改了、删了）：重读、重画线（不动滚动位置）；开着的浮层里的列表跟着换 */
async function refreshComments() {
    const id = cur?.id, seq = ++cmtSeq;
    if (!id) return;
    const cmt = await getBookComments(id);
    if (cur?.id !== id || seq !== cmtSeq) return;
    cur.cmt = cmt;
    cur.okCmt = cmt.items.filter(x => anchorOk(x, cur.segs));
    paint();
    renderEnd();
    const p = el.pop;
    if (!p?.list) return;
    const n = fillComments(p.list, { data: cmt, ids: p.cmtIds });
    if (!n) {
        if (!p.id) return closePop();
        p.list.remove();
        p.list = null;
    }
    placePop();
}

/** 书末的总书评列表（角色写的 + 用户自己写的那一行；每本书都有） */
function renderEnd() {
    const id = cur?.id, data = cur?.cmt;
    if (!data) return;
    fillReviewList(el.end, data, () => cur?.id === id && cur.cmt === data);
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
    if ((!entries.length && !cmtEntries.length) || getSelection()?.isCollapsed === false) return;
    const hit = en => en.range.startContainer.isConnected
        && [...en.range.getClientRects()].some(r => e.clientX >= r.left - 1 && e.clientX <= r.right + 1 && e.clientY >= r.top - 1 && e.clientY <= r.bottom + 1);
    let best = null;
    for (const en of entries.filter(hit)) {
        const len = en.range.toString().length;
        if (!best || len < best.len) best = { id: en.id, len };   // 几条重叠时取最短的（最里面那条）
    }
    const cmtIds = [...new Set(cmtEntries.filter(hit).map(en => en.id))];   // 评论：点到的这个位置上的全列出来
    if (best || cmtIds.length) openPop(best?.id ?? null, cmtIds, e.clientX, e.clientY);
}

export function closePop(saveNote = true) {
    if (!el.pop) return;
    const p = el.pop;
    el.pop = null;   // 先置空：下面的保存会重画，重画里会检查它
    if (saveNote && p.ta && !p.ta.disabled &&p.ta.value.trim() !== p.saved && cur?.id === p.bookId && readingWriteBlocked() === null) {
        updateHighlights(p.bookId, l => setHighlightNote(l, p.id, p.ta.value)).then(list => { if (list && cur?.id === p.bookId) setHighlights(list); }).catch(() => {});
    }
    p.root.remove();
    p.veil.remove();
    phoneNavChanged();   // 后退键的层少了一层
}

/** 点线弹出的浮层：这个位置的角色评论（有的话，只读）+ 自己那条划线的备注 / 删除（id = null 表示这里没有自己的划线）。没有关闭按钮：点外面 / 后退 / Esc */
function openPop(id, cmtIds, x, y) {
    closePop();
    hideBar();
    const hl = id ? cur.hl.find(k => k.id === id) : null;
    if (!hl && !cmtIds.length) return;
    const bookId = cur.id;
    const why = readingWriteBlocked();
    const savedNote = hl?.note ?? '';
    const ta = hl ? h('textarea', { class: 'rd-note', 'data-fk': 'rd-note', rows: 3, maxLength: 5000, placeholder: '备注（可以留空）', disabled: why !== null }) : null;
    if (ta) ta.value = savedNote;
    let list = cmtIds.length ? h('div', { class: 'rd-cmt-list', 'data-fk': 'rd-cmt-list' }) : null;
    if (list && !fillComments(list, { data: cur.cmt, ids: cmtIds })) list = null;
    const act = fn => async () => {
        const w = readingWriteBlocked();
        if (w) return toast(w, 'error');
        try { const list = await fn(); if (list && cur?.id === bookId) setHighlights(list); } catch (e) { toast(e?.message ?? String(e), 'error'); }
    };
    const root = h('div', { class: `pop rd-pop${list ? ' rd-pop-cmt' : ''}`, 'data-fk': 'rd-pop', role: 'dialog', 'aria-label': list ? '评论' : '划线' },
        list,
        ta,
        why && hl ? h('div', { class: 'dim rd-pop-why' }, why) : null,
        hl && h('div', { class: 'rd-pop-row' },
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
                }) }, '删除划线')));
    const veil = h('div', { class: 'rd-veil', 'data-fk': 'rd-veil', 'aria-hidden': 'true', onclick: () => closePop() });
    for (const type of ['wheel', 'touchmove']) veil.addEventListener(type, e => e.preventDefault(), { passive: false });
    el.pop = { id: hl ? id : null, root, veil, ta, saved: savedNote.trim(), bookId, list, cmtIds, x, y };
    el.pane.append(veil, root);
    placePop();
    phoneNavChanged();   // 后退键：浮层算一层
    if (ta && !why && !list) ta.focus({ preventScroll: true });   // 有评论时是来看评论的，别一点就弹键盘
}

/** 浮层放在点的那一下下面；放不下放上面 */
function placePop() {
    const { root, x, y } = el.pop;
    const pane = el.pane.getBoundingClientRect();
    const w = root.offsetWidth, hh = root.offsetHeight;
    const px = x - pane.left, py = y - pane.top;
    root.style.left = `${Math.round(clamp(px - w / 2, 6, Math.max(6, pane.width - w - 6)))}px`;
    root.style.top = `${Math.round(py + 14 + hh > pane.height - 6 ? Math.max(6, py - hh - 14) : py + 14)}px`;
}
