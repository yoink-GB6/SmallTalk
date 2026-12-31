// 划线的界面（2026-11-28 第二段）：选中文字 → 冒出「划线」按钮 → 存下来 → 在聊天区画出高亮；点高亮冒出备注 / 删除小浮层。
// 数据和纯逻辑在 ../highlight.js（第一段），存取在 state.js 的「划线」一节；摘抄页签在 tab-excerpts.js。
//
// ─────────────────────────── 为什么这么画（高亮只画在显示层） ───────────────────────────
// 用 CSS Custom Highlight API（CSS.highlights + ::highlight()，style.css 末尾「划线」一块）：
//   给浏览器一组 DOM Range，它在文字上叠一层底色，【不改 DOM 一个节点】。所以
//   · 不会被带进编辑框 / 存档（编辑取的是 state.chat[i].content，本来就不读 DOM）；
//   · 酒馆助手脚本 / 前端卡读 .mes_text 的 innerHTML 看不到任何标记；
//   · 和聊天内搜索的 <mark>（chat-search.js 会拆开文字节点）互不干扰——Range 每次重画都按「现在的」文字节点重新建。
// 代价：Range 绑在具体的文字节点上，消息重画（编辑、切候选、换存档、流式结束……）后旧 Range 就塌了，所以每次聊天重画后都要重建：
//   renderChat 末尾直接调 repaintHighlights()；另外盯着 #chat 的 DOM 变动（搜索的 <mark> 之类），变了就防抖重建。
// 不支持这套 API 的浏览器（Safari < 17.2 等）：不画高亮，也不做「点高亮」，其余照常（划线照样存、摘抄页照常用）；
//   第一次划线时弹一句说明。不用 <mark> 包字当兜底：那会改 DOM，上面三条好处就都没了。
//
// ─────────────────────────── 选区怎么对回原文 ───────────────────────────
// 每一楼先拼出「可见文字」：.mes_text 里所有文字节点按顺序连起来，跳过 <style> / <script> / 前端卡（.smalltalk-frontend）里的——
// 拼法必须和 browser-tests/highlight-data-ui.mjs 的 VIS、types.js FloorMap 的约定完全一样，highlight.js mapFloor 才对得上。
// 记下每个文字节点在可见文字里从第几个字开始（starts），就能把 DOM 的 (节点, 偏移) 换成可见文字的下标，反过来也一样。
// 对照表（FloorMap）按楼缓存：原文、渲染文字、可见文字都没变就不重算（Myers 差分不便宜）。
// 显示正则里有 {{random}} 这类每次渲染都不同的内容时，displayMapOf 重跑出来的文字可能和页面上实际显示的不同（ui.rendered 里记的是
// 实际显示的），这一楼的对照表就不可信：不画、也不让划，提示原因。
//
// ─────────────────────────── 手机上 ───────────────────────────
// 手机上长按选字 → 系统弹自己的菜单（通常在选区上方）+ 两个拖动把手（在选区两端的下方）。我们的按钮放在选区【下方再往下一截】，
// 避开系统菜单和把手；下面放不下就放到选区上方。选区一变（拖把手）按钮跟着挪，选区没了按钮就消失。
// 点按钮时 mousedown / touchstart 都 preventDefault，选区不会因为点了按钮而塌掉；点击时用的是按钮出现时存下的选区副本，
// 不依赖点击那一刻的 getSelection()（有的手机浏览器点按钮会先清选区）。点高亮不需要键盘 / 选区，靠点击坐标和 Range 的外框比对。
//
// ─────────────────────────── 前端卡（iframe）里的划线（2026-12-14） ───────────────────────────
// 前端卡画在 sandbox iframe 里（不给同源权限，这是保护 key 的边界，不动），主页面看不见里面的选区和文字。做法（纯逻辑在 highlight.js 第三部分，
// 消息契约在 types.js「划线」一节的「前端卡里的划线」，iframe 那头在 frame-stub.js「6. 划线」）：
//   - 选中：桩报 hlsel（选中的字、前后文、第几处、指纹、选区在 iframe 视口里的位置）→ 这里记成 current = {frame}，按钮照旧是那一个，
//     位置 = iframe 的位置 + 报来的选区矩形；点了在这一块的可见文字里找（locateInFrame）→ 换成原文下标 → 和正文同一个 addChatHighlight。
//   - 画：每次重画时，落在某个前端卡源码区间里的划线算成「画哪段字」发给那个 iframe（hl，内容没变不重发）；iframe 晚建 / 重建后桩发 hlready，再补发一次。
//   - 点已划的字：桩报 hlclick（只认这次发给它的 id）→ 开和正文里同一个备注 / 删除浮层。
//   - Clippings 跳转：滚到那个 iframe（桩报的 hlpainted 里有每条划线在 iframe 里的纵坐标），让桩闪一下（hlflash）；iframe 还没建好就等它画好再闪。
// 桩发来的一切都当不可信数据：限长、只当字符串比较、只认这个 iframe 自己的消息（render.js 的来源校验）、不插进页面也不执行。
//
// UI 模块之间有故意保留的循环依赖：本文件顶层只放声明，不调用兄弟 ui 模块的函数。

import { $, h, toast } from './dom.js';
import { confirmDeleteNotedHighlight } from './dialog.js';   // 页内确认框（叶子模块）
import {
    state, ui, persist, currentHighlights, addChatHighlight, removeChatHighlight, setChatHighlightNote,
} from './state.js';
import { displayMapOf } from './pipeline.js';
import { chatWriteBlocked, ensureFloorDrawn, drawFloorsInView, floorShift } from './chat.js';          // 循环依赖：只在函数体里调用
import { highlightsListChanged } from './tab-excerpts.js';   // 循环依赖：只在函数体里调用
import { frontendInfoOf, setFrameHighlightHandler, postFrameHighlight } from '../render.js';
import {
    chatDoc, mapFloor, rangeFromSelection, rawToVisible, visibleHighlights,
    frameMap, locateInFrame, frameSelectionToRaw, frameRawToVisible, frameMark, snapToFrameText, htmlReadable, normWs, FRAME_SEL_MAX, FRAME_CTX,
} from '../highlight.js';

export const SKIP = 'style, script, .smalltalk-frontend';   // 这些里面的文字不算「可见文字」
const NAME_ALL = 'st-hl', NAME_NOTE = 'st-hl-note', NAME_FLASH = 'st-hl-flash';
const supported = () => typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight !== 'undefined';

// ───────────────────────────── 一楼的「可见文字」和对照表 ─────────────────────────────

/**
 * 一楼 .mes_text 里的文字节点（跳过 SKIP）和它们在可见文字里的起点。
 * skip 默认 SKIP；Clippings 的「原貌」（clip-look.js）多跳过它自己的前端卡占位，拼法其余完全一样。
 */
export function collectText(body, skip = SKIP) {
    const nodes = [];
    let visible = '';
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
        acceptNode: n => n.parentElement?.closest(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    while (w.nextNode()) { nodes.push({ node: w.currentNode, start: visible.length }); visible += w.currentNode.data; }
    return { nodes, visible };
}

const fmCache = new Map();   // 楼号 → {content, rendered, visible, fm}
let cacheEpoch = -1;

/**
 * 第 i 楼现在能不能用来划线 / 画高亮：能就返回 {row, body, nodes, visible, fm}，不能返回 {err}。
 * err：'gone' 这一楼不在 / 'busy' 正在编辑或生成（里面是输入框 / 会被整段覆盖）/ 'dynamic' 显示里有每次都变的内容 / 'map' 算对照表出错
 */
function viewOf(i) {
    const row = $('#chat')?.children[i], msg = state.chat[i];
    if (!row || !msg) return { err: 'gone' };
    if (row.classList.contains('mes-pending')) return { err: 'pending' };   // 长存档里内容还没补的旧楼（chat.js「楼层内容晚补」）：先不画，补的时候 floorsFilled 会叫重画
    if (row.classList.contains('editing') || row.classList.contains('streaming')) return { err: 'busy' };
    // 正在用旧楼层的候选查看器看别的候选（chat.js peekSwipe）：显示的不是存档里选中的原文，划线的位置对不上——不画、不让新划
    if (row.classList.contains('mes-peeking')) return { err: 'peek' };
    const body = $('.mes_text', row);
    const { nodes, visible } = collectText(body);
    const rendered = ui.rendered.get(i);
    const c = fmCache.get(i);
    if (c && c.content === msg.content && c.rendered === rendered && c.visible === visible) return { row, body, nodes, visible, fm: c.fm, dm: c.dm };
    let dm;
    try { dm = displayMapOf(msg, i); } catch (e) { console.error(e); return { err: 'map' }; }
    if (dm.text !== rendered) return { err: 'dynamic' };
    const fm = mapFloor(msg.content, visible, { display: dm });
    fmCache.set(i, { content: msg.content, rendered, visible, fm, dm });   // dm 留着给这一楼的前端卡用（frameMapFor）
    return { row, body, nodes, visible, fm, dm };
}

/** 前端卡包裹 → {dm, code, fm}：这一楼的显示文字（dm 换了 = 原文 / 渲染变了）和源码都没变就不重算 */
const frameCache = new WeakMap();

/** 第 i 楼（viewOf 的结果 view）里这个前端卡的对照表（highlight.js frameMap）；对不回原文 = null */
function frameMapFor(view, wrapper) {
    const info = frontendInfoOf(wrapper);
    if (!info || !view?.dm) return null;
    const c = frameCache.get(wrapper);
    if (c && c.dm === view.dm && c.code === info.code) return c.fm;
    let fm = null;
    try { fm = frameMap(view.dm, info.code, info.frameIndex); } catch (e) { console.error(e); }
    frameCache.set(wrapper, { dm: view.dm, code: info.code, fm });
    return fm;
}

/** 包裹里已经建好的 iframe（晚建还没建 = null） */
const frameOf = wrapper => wrapper?.querySelector(':scope > iframe.smalltalk-frontend-frame') ?? null;
/** 这个元素在聊天区第几楼（不在 #chat 里 = -1） */
const floorOfEl = el => { const row = el?.closest?.('.mes'); const box = $('#chat'); return row && box && row.parentElement === box ? [...box.children].indexOf(row) : -1; };

/** DOM 边界点 (node, offset) → 这一楼可见文字的下标。点在某个文字节点里就是它的起点 + 偏移；在元素之间就取它前面所有文字节点的总长 */
function toVisibleIndex(view, node, offset) {
    const hit = view.nodes.find(n => n.node === node);
    if (hit) return hit.start + Math.min(offset, node.data.length);
    const at = document.createRange();
    at.setStart(node, offset);
    at.collapse(true);
    for (const n of view.nodes) {
        if (at.comparePoint(n.node, n.node.data.length) < 0) continue;   // 这个文字节点整个在边界点之前
        return at.comparePoint(n.node, 0) < 0 ? n.start + n.node.data.length : n.start;   // 边界点正好卡在它的末尾 / 在它之前
    }
    return view.visible.length;
}

/** 可见文字的 [s, e) → DOM Range（空区间返回 null）。view 只用到 nodes（collectText 的结果）；Clippings 的「原貌」也用 */
export function makeRange(view, s, e) {
    if (e <= s) return null;
    let a = null, b = null;
    for (const n of view.nodes) {
        const len = n.node.data.length;
        if (!a && s < n.start + len) a = [n.node, Math.max(0, s - n.start)];
        if (!b && e <= n.start + len && e > n.start) { b = [n.node, e - n.start]; break; }
    }
    if (!a || !b) return null;
    const r = document.createRange();
    r.setStart(...a);
    r.setEnd(...b);
    return r;
}

// ───────────────────────────── 画高亮 ─────────────────────────────

/** 当前画着的每一段：{id, floor, range}。点高亮时拿它比对；摘抄页「跳转」闪一下也用它 */
let entries = [];
let paintTimer = 0;
let lastList = null;

/** 按当前存档的划线重画全部高亮（幂等，便宜到可以随便调；DOM 一个字不动） */
export function repaintHighlights() {
    clearTimeout(paintTimer);
    clearTimeout(fillTimer); fillTimer = 0; fillAt = Infinity;
    if (cacheEpoch !== persist.epoch) { fmCache.clear(); cacheEpoch = persist.epoch; closePop(); hideBtn(); }
    entries = [];
    const list = currentHighlights();
    if (list !== lastList) { lastList = list; highlightsListChanged(); }   // 摘抄页开着就跟着刷新
    if (!supported()) return;
    const all = new Highlight(), noted = new Highlight();
    const views = new Map();   // 楼号 → viewOf 的结果（这一轮里同一楼只算一次）
    const view = f => { if (!views.has(f)) views.set(f, viewOf(f)); return views.get(f); };
    const shown = list.length ? visibleHighlights(list, chatDoc(state.chat)) : [];
    if (list.length) {
        for (const p of shown) {
            const v = view(p.floor);
            if (v.err) continue;
            let span = { start: 0, end: v.visible.length };   // 整楼的划线：画整楼
            if (!p.whole) span = rawToVisible(v.fm, p.start, p.end);
            const range = span && makeRange(v, span.start, span.end);
            if (!range) continue;   // 划的这一段渲染后一个字都看不见（整段被正则吃了）
            entries.push({ id: p.id, floor: p.floor, range });
            all.add(range);
            if (p.note !== undefined && p.last) noted.add(range);   // 带备注的在最后一段加下划线（跨楼时只在最后一楼标）
        }
    }
    CSS.highlights.set(NAME_ALL, all);
    CSS.highlights.set(NAME_NOTE, noted);
    paintFrames(shown, view);
    if (pop && !currentHighlights().some(x => x.id === pop.id)) closePop();   // 浮层开着、这条被别处删了
}

// ── 长存档的楼层内容是晚补的（chat.js「楼层内容晚补」）：补一批就会动一批 DOM。照平时那样每次变动都整份重建高亮太贵，所以补楼时
//    先不让观察器看见（quietly），补完由 floorsFilled 看这几楼上有没有划线，有才安排一次重建 ──
let chatObserver = null;
let fillTimer = 0, fillAt = Infinity;   // 排着的那次重建和它的时刻
const onChatMutations = ms => {
    if (ms.some(m => !(m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest?.('.streaming'))) scheduleRepaint();
};
/** 跑 fn()，它在聊天区里做的 DOM 变动不触发重建高亮（之前攒着的变动照常处理） */
export function quietly(fn) {
    const before = chatObserver?.takeRecords() ?? [];
    if (before.length) onChatMutations(before);
    try { fn(); } finally { chatObserver?.takeRecords(); }
}
/** chat.js 刚补完这几楼的内容。soon：用户正要看它们（跳转、滚到眼前），很快就画；否则（空闲时补的）攒着，最多 400ms 画一次 */
export function floorsFilled(floors, soon) {
    if (!floors.length || !supported()) return;
    const lo = Math.min(...floors), hi = Math.max(...floors);
    if (!currentHighlights().some(x => x.from?.floor <= hi && x.to?.floor >= lo)) return;
    const at = performance.now() + (soon ? 30 : 400);
    if (at >= fillAt) return;   // 已经排了更早的
    clearTimeout(fillTimer);
    fillAt = at;
    fillTimer = setTimeout(repaintHighlights, soon ? 30 : 400);
}

// ───────────────────────────── 前端卡里的划线：画 ─────────────────────────────

/** 现在落在前端卡里的每一段：{id, floor, wrapper}（跳转 / 闪一下用；iframe 没建也有，按源码算的） */
let frameEntries = [];
/** iframe → {sig, ids}：上次发给它的列表的签名和里面的 id（没变不重发；点划线时只认这些 id） */
const frameSent = new WeakMap();
/** iframe → Map(id → 纵坐标)：桩画好后报上来的每条划线在 iframe 里的位置 */
const frameSpots = new WeakMap();
let pendingFlash = null;   // {id, until}：要闪的那条在 iframe 里还没画好（晚建），画好了再闪
let pendingJump = null;    // {id, place, until}：Clippings 跳转时 iframe 还没画好，画好了再校正一次位置

/** 划线颜色（当前主题的计算值）：iframe 读不到主页面的变量，发过去 */
function hlColors() {
    const cs = getComputedStyle($('#chat') ?? document.documentElement);
    return { line: cs.getPropertyValue('--hl-line').trim(), flash: cs.getPropertyValue('--hl-flash-bg').trim() };
}

/** 一段划线（visibleHighlights 的一项）在这个前端卡里要画什么（types.js FrameMark）；不在这一块里 / 一个可见字都没有 = null */
function markFor(fm, p) {
    if (p.end <= fm.rawMin || p.start >= fm.rawMax) return null;
    const note = p.note !== undefined && p.last;
    // 整楼划线、跨楼时中间被整个盖住的前端卡：整块可见文字都画
    if (p.whole || (p.start <= fm.rawMin && p.end >= fm.rawMax)) return { id: p.id, all: true, note };
    const r = frameRawToVisible(fm, p.start, p.end);
    const mk = r && frameMark(fm, r.vs, r.ve);
    if (!mk || mk.text.length > FRAME_SEL_MAX) return null;
    return { id: p.id, ...mk, note };
}

/** 第 floor 楼这个前端卡要画的全部（parts = 这一楼看得见的划线段） */
function marksFor(wrapper, floor, parts, view) {
    if (!parts.length) return [];
    const v = view(floor);
    const fm = v.err ? null : frameMapFor(v, wrapper);
    if (!fm) return [];
    return parts.map(p => markFor(fm, p)).filter(Boolean);
}

/** 发给 iframe（和上次一样就不发；force：桩刚准备好，有东西就发） */
function sendMarks(iframe, marks, colors, force = false) {
    const sig = JSON.stringify([marks, colors.line, colors.flash]);
    const prev = frameSent.get(iframe);
    if (!force && prev?.sig === sig) return;
    frameSent.set(iframe, { sig, ids: new Set(marks.map(m => m.id)) });
    if (!marks.length && !prev?.ids.size) return;   // 从没画过、现在也没有要画的：桩那边本来就是空的
    postFrameHighlight(iframe, { kind: 'hl', marks, line: colors.line, flash: colors.flash });
}

/** 聊天区里每个前端卡：算出要画的、发给建好的 iframe */
function paintFrames(shown, view) {
    frameEntries = [];
    const box = $('#chat');
    const wrappers = box ? [...box.querySelectorAll('.mes_text .smalltalk-frontend')].filter(w => frontendInfoOf(w)) : [];
    if (!wrappers.length) return;
    const byFloor = new Map();
    for (const p of shown) { if (!byFloor.has(p.floor)) byFloor.set(p.floor, []); byFloor.get(p.floor).push(p); }
    // 楼号一次排好，不用每个前端卡都把整个聊天区数一遍；一条划线都没有就不用知道楼号
    const floors = byFloor.size ? new Map([...box.children].map((row, i) => [row, i])) : null;
    let colors = null;
    for (const w of wrappers) {
        const floor = floors?.get(w.closest('.mes')) ?? -1;
        const marks = floor >= 0 ? marksFor(w, floor, byFloor.get(floor) ?? [], view) : [];
        for (const m of marks) frameEntries.push({ id: m.id, floor, wrapper: w });
        const iframe = frameOf(w);
        if (!iframe) continue;
        // 现在没有要画的、上次也没发过什么：桩那边本来就是空的，不用发。也就不用读颜色——读计算样式会让浏览器把整个聊天区的样式当场重算一遍
        if (!marks.length && !frameSent.get(iframe)?.ids.size) continue;
        sendMarks(iframe, marks, colors ??= hlColors());
    }
}

/**
 * 用户此刻是不是真的在这个 iframe 里操作（选字 / 点划线）。iframe 里卡的代码能随时伪造 hlsel / hlclick，
 * 不能让它在用户没碰它的时候摆按钮、弹浮层、清主页面的选区。判据都由主页面自己看，不信 iframe 报的：
 *   - 焦点在这个 iframe 上（用户点 / 触摸进 iframe，主页面的 activeElement 就是这个 iframe 元素；在主页面输入框里打字时不是）；
 *   - 而且有「用户刚动过」的激活（navigator.userActivation：点进子框架的手势会传到主页面；iframe 自己调 focus() 没有手势，不算）。
 * 不支持 userActivation 的浏览器只看焦点。
 */
function userInFrame(iframe) {
    if (document.activeElement !== iframe) return false;
    const ua = navigator.userActivation;
    return ua ? ua.isActive : true;
}

/** 桩报的、iframe 视口里的坐标夹到这个 iframe 在页面上露出来的那块里（聊天区和窗口的交集）。返回页面坐标 */
function clampToFrame(iframe, x, y) {
    const r = iframe.getBoundingClientRect();
    const box = $('#chat')?.getBoundingClientRect();
    const left = Math.max(r.left, box?.left ?? 0, 0), right = Math.min(r.right, box?.right ?? innerWidth, innerWidth);
    const top = Math.max(r.top, box?.top ?? 0, 0), bottom = Math.min(r.bottom, box?.bottom ?? innerHeight, innerHeight);
    if (right < left || bottom < top) return null;   // 整个 iframe 都不在视野里
    return { x: Math.min(Math.max(r.left + x, left), right), y: Math.min(Math.max(r.top + y, top), bottom) };
}

/** 桩发来的划线消息（render.js 已经核对过来源是这个 iframe 自己）。字段一律当不可信：限长、只当字符串 / 数字用 */
function onFrameMessage(iframe, d) {
    const floor = floorOfEl(iframe);
    if (floor < 0) return;   // 不在聊天区里（Clippings 的原貌不建 iframe，别处的前端卡不管）
    const num = v => (Number.isFinite(v) ? Math.max(-1e5, Math.min(1e5, v)) : 0);
    const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    switch (d.kind) {
        case 'hlready': {
            if (!supported()) return;
            const wrapper = iframe.closest('.smalltalk-frontend');
            const parts = visibleHighlights(currentHighlights(), chatDoc(state.chat), { floor });
            const views = new Map();
            sendMarks(iframe, marksFor(wrapper, floor, parts, f => { if (!views.has(f)) views.set(f, viewOf(f)); return views.get(f); }), hlColors(), true);
            return;
        }
        case 'hlsel': {
            const text = str(d.text, FRAME_SEL_MAX + 1);
            if (!text) { if (current?.frame?.iframe === iframe && !pressing) hideBtn(); return; }
            if (!userInFrame(iframe)) return;   // 用户没在这个 iframe 里动：不认（不摆按钮、不清主页面的选区）
            const int = v => (Number.isInteger(v) && v >= 0 && v <= 1e6 ? v : -1);
            const sel = { text, before: str(d.before, FRAME_CTX * 2), after: str(d.after, FRAME_CTX * 2),
                nth: int(d.nth), count: int(d.count), sum: Number.isInteger(d.sum) ? d.sum : -1,
                top: num(d.top), bottom: num(d.bottom), right: num(d.right) };
            // 主页面这边的选区清掉（两个文档各有一份选区；留着的话主页面的按钮逻辑会以为还在选正文）
            const ms = getSelection();
            if (ms && !ms.isCollapsed) ms.removeAllRanges();
            if (current?.frame && current.frame.iframe !== iframe) postFrameHighlight(current.frame.iframe, { kind: 'hlunselect' });
            current = { frame: { iframe, sel }, epoch: persist.epoch };
            placeFrameBtn();
            return;
        }
        case 'hlclick': {
            const id = str(d.id, 200);
            if (!frameSent.get(iframe)?.ids.has(id) || getSelection()?.isCollapsed === false || !userInFrame(iframe)) return;
            const at = clampToFrame(iframe, num(d.x), num(d.y));
            // 由 iframe 触发的浮层不自动把焦点放进备注框（免得抢走别处的输入）：要写备注点一下框
            if (at) openPop(id, at.x, at.y, { focus: false });
            return;
        }
        case 'hlpainted': {
            const ids = frameSent.get(iframe)?.ids;
            if (!ids || !Array.isArray(d.spots)) return;
            const spots = new Map();
            for (const s of d.spots.slice(0, 500)) if (s && ids.has(s.id) && Number.isFinite(s.y)) spots.set(s.id, num(s.y));
            frameSpots.set(iframe, spots);
            if (pendingJump && Date.now() < pendingJump.until && spots.has(pendingJump.id)) { const j = pendingJump; pendingJump = null; j.place(); }
            if (pendingFlash && Date.now() < pendingFlash.until && spots.has(pendingFlash.id)) {
                postFrameHighlight(iframe, { kind: 'hlflash', id: pendingFlash.id });
                pendingFlash = null;
            }
            return;
        }
    }
}

/** 防抖版：DOM 变了（搜索的 <mark>、流式结束……）后重建。流式输出中的楼层本来就不画，它的内容变动不触发 */
function scheduleRepaint() {
    clearTimeout(paintTimer);
    paintTimer = setTimeout(repaintHighlights, 40);
}

/**
 * 摘抄页「跳转」：把这条划线滚到聊天区可视范围的中间偏上（第一行距顶部约 30%）。跨楼的按第一楼那一段。
 * id 传 null（调用方已知它画不出来）或画不出来（在别的候选上、整段被显示正则吃掉、浏览器不支持高亮 API）→ 退回到把那一楼的顶部滚到聊天区顶上。返回是否定位到了划线本身。
 * 为什么要校正：消息里的图片、前端卡 iframe 晚一点才撑开高度，上面的楼变高会把位置顶走；高亮也可能在 DOM 变动后被重建（Range 换了新的）。
 * 所以每次都按 id 从当前画着的高亮里重新找 Range 再算：滚完之后下一帧校正一次、400 ms 后再一次，聊天区里还没加载完的图片 / iframe
 * 加载完各校正一次（3 秒内）。期间用户自己动了滚动条就不再校正。
 */
export function scrollToHighlight(id, row) {
    const box = $('#chat');
    if (!box) return false;
    const find = () => {
        const hits = entries.filter(e => e.id === id && e.range.startContainer.isConnected);
        return hits.length ? hits.reduce((a, b) => (b.floor < a.floor ? b : a)) : null;
    };
    // 落在前端卡 iframe 里的（正文里没有这条的 Range）：按 iframe（还没建就是它的占位）的位置 + 桩报来的纵坐标
    const findFrame = () => {
        const hits = frameEntries.filter(e => e.id === id && e.wrapper.isConnected);
        return hits.length ? hits.reduce((a, b) => (b.floor < a.floor ? b : a)) : null;
    };
    if (id != null && !find() && !findFrame() && supported()) repaintHighlights();   // 刚换过存档 / 重画过、还没重建：先重建一次
    let last = -1;   // 上次滚到的位置，已经减掉「补楼自动挪的量」（chat.js floorShift）：长存档里补上方的楼也会改 scrollTop，不能当成用户滚的
    const at = () => box.scrollTop - floorShift();
    const place = () => {
        const e = find(), fe = e ? null : findFrame();
        const b = box.getBoundingClientRect();
        let target;
        if (e) {
            const rects = e.range.getClientRects();
            const r = rects.length ? rects[0] : e.range.getBoundingClientRect();
            target = box.scrollTop + (r.top - b.top) - box.clientHeight * 0.3;
        } else if (fe) {
            const iframe = frameOf(fe.wrapper);
            const y = iframe ? frameSpots.get(iframe)?.get(id) ?? 0 : 0;
            target = box.scrollTop + ((iframe ?? fe.wrapper).getBoundingClientRect().top + y - b.top) - box.clientHeight * 0.3;
        } else if (row?.isConnected) {
            target = box.scrollTop + (row.getBoundingClientRect().top - b.top) - 8;
        } else return false;
        box.scrollTop = Math.max(0, Math.min(target, box.scrollHeight - box.clientHeight));
        last = at();
        return !!(e || fe);
    };
    const found = place();
    if (drawFloorsInView()) place();   // 跳过去后露出来的、内容还没补的楼当场补上，再对一次位置
    // iframe 还没画好（晚建、刚建）：桩报上来位置后再校正一次（onFrameMessage 的 hlpainted）
    pendingJump = id != null && !find() && findFrame() ? { id, place: () => { if (Math.abs(at() - last) <= 2) place(); }, until: Date.now() + 5000 } : null;
    const until = Date.now() + 3000;
    const again = () => { if (Date.now() > until || Math.abs(at() - last) > 2) return; place(); };
    requestAnimationFrame(() => requestAnimationFrame(again));
    setTimeout(again, 400);
    for (const el of box.querySelectorAll('img, iframe')) {
        if (el.tagName === 'IMG' && el.complete) continue;
        el.addEventListener('load', again, { once: true });
    }
    return found;
}

/** 摘抄页「跳转」之后让这条划线闪一下：换一层更醒目的高亮，1.6 秒后撤掉。滚动由调用方做 */
export function flashHighlight(id) {
    const hit = entries.filter(e => e.id === id);
    for (const e of hit) {
        e.range.startContainer.parentElement?.closest('.mes')?.classList.add('hl-flash-row');
        setTimeout(() => e.range.startContainer.parentElement?.closest('.mes')?.classList.remove('hl-flash-row'), 1700);
    }
    // 前端卡里的：让桩在 iframe 里闪；iframe 还没画好就等它画好（onFrameMessage 的 hlpainted）
    for (const fe of frameEntries.filter(e => e.id === id && e.wrapper.isConnected)) {
        const row = fe.wrapper.closest('.mes');
        row?.classList.add('hl-flash-row');
        setTimeout(() => row?.classList.remove('hl-flash-row'), 1700);
        const iframe = frameOf(fe.wrapper);
        if (iframe && frameSpots.get(iframe)?.has(id)) postFrameHighlight(iframe, { kind: 'hlflash', id });
        else pendingFlash = { id, until: Date.now() + 5000 };
    }
    if (!supported() || !hit.length) return;
    CSS.highlights.set(NAME_FLASH, new Highlight(...hit.map(e => e.range)));
    setTimeout(() => CSS.highlights.delete(NAME_FLASH), 1600);
}

// ───────────────────────────── 选中文字 → 「划线」按钮 ─────────────────────────────

let btn = null;
let current = null;   // 按钮对应的选区副本：{range, epoch}
let dragging = false; // 鼠标正按着拖选：先不出按钮，松手再出（免得按钮追着光标跑）
let pressing = false; // 正在按按钮：这期间选区变化不收按钮
let selTimer = 0;

function ensureBtn() {
    if (btn) return btn;
    btn = h('button', { class: 'hl-btn', 'data-fk': 'hl-btn', type: 'button', hidden: true, title: '把选中的文字划线（可以加备注，之后在手机里的 Clippings 集中看）' }, '划线');
    // 点按钮不能让选区塌掉：鼠标 / 触摸的「按下」默认会清选区，拦掉；真正的动作在 click 里，用存下的选区副本
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('touchstart', e => { pressing = true; e.preventDefault(); }, { passive: false });
    // 触屏：上面把 touchstart 拦掉以后，浏览器就不再补发 click（安卓 Chrome / Via 都是），所以动作要在 touchend 里自己做。
    // 做完 current 被清空，万一哪个环境还是补了 click，第二次也是空操作
    btn.addEventListener('touchend', e => { e.preventDefault(); pressing = false; commitSelection(); });
    btn.addEventListener('pointerdown', () => { pressing = true; });
    btn.addEventListener('click', () => { pressing = false; commitSelection(); });
    document.body.append(btn);
    return btn;
}

function hideBtn() {
    if (btn) btn.hidden = true;
    current = null;
}

/** 收起「前端卡里的选区」那个按钮，并让 iframe 里的选区也清掉（不然同样的字再选一次，桩以为没变、不再报） */
function dropFrameSel() {
    if (current?.frame) postFrameHighlight(current.frame.iframe, { kind: 'hlunselect' });
    hideBtn();
}

/** 这个节点所在的 .mes_text（聊天区里的），没有 = null */
const bodyOf = node => (node?.nodeType === 1 ? node : node?.parentElement)?.closest('#chat .mes_text') ?? null;

/** 选区变了（或滚动 / 改窗口大小）：该出按钮就出、位置跟着选区，不该出就收 */
function updateBtn() {
    clearTimeout(selTimer);
    if (pressing) return;
    const sel = getSelection();
    const mainSel = sel && sel.rangeCount && !sel.isCollapsed;
    // 选区在前端卡 iframe 里（主页面这边的选区本来就是空的）：按钮跟着 iframe 的位置走
    if (!mainSel && current?.frame) return void placeFrameBtn();
    if (dragging || !mainSel) return void hideBtn();
    const range = sel.getRangeAt(0);
    // 开头必须在聊天正文里；结尾可以在正文外面但还在聊天区里（三击选一段，结尾常落到下一个元素的开头，commitSelection 里会往回收）。
    // 一端在聊天区外面、或在楼层的名字 / 按钮上（开头落在那里）：不出按钮
    if (!bodyOf(range.startContainer) || !$('#chat').contains(range.endContainer)) return void hideBtn();
    if (!sel.toString().trim()) return void hideBtn();
    const rects = [...range.getClientRects()].filter(r => r.width > 0 || r.height > 0);
    if (!rects.length) return void hideBtn();
    ensureBtn();
    current = { range: range.cloneRange(), epoch: persist.epoch };
    const last = rects[rects.length - 1], first = rects[0];
    placeBtn(first.top, last.bottom, last.right);
}

/** 前端卡里的选区：按钮位置 = iframe 在页面上的位置 + 桩报来的选区矩形（iframe 视口里的坐标） */
function placeFrameBtn() {
    const f = current?.frame;
    if (!f || !f.iframe.isConnected) return void hideBtn();
    // 坐标夹到这个 iframe 露出来的那块里（报来的不可信，不能把按钮摆到页面任意位置、叠到别的按钮上）；整个 iframe 滚出视野就收起
    const a = clampToFrame(f.iframe, f.sel.right, f.sel.top), b = clampToFrame(f.iframe, f.sel.right, f.sel.bottom);
    if (!a || !b) return void hideBtn();
    ensureBtn();
    placeBtn(a.y, b.y, a.x);
}

/** 摆按钮（正文和前端卡共用）：选区下方（手机上再往下一截），下面放不下放上面；横向贴着选区末尾、不出屏幕 */
function placeBtn(firstTop, lastBottom, lastRight) {
    const b = ensureBtn();
    b.hidden = false;
    const first = { top: firstTop }, last = { bottom: lastBottom, right: lastRight };
    const touch = matchMedia('(pointer: coarse)').matches;
    const gap = touch ? 34 : 6;   // 手机：系统的拖动把手在选区末端下面，再让开一截
    const w = b.offsetWidth, hh = b.offsetHeight;
    let top = last.bottom + gap;
    if (top + hh > innerHeight - 8) top = Math.max(8, first.top - hh - (touch ? 44 : 6));   // 下面放不下：放上面（手机上再高一点，避开系统菜单）
    const left = Math.min(Math.max(8, last.right - w / 2), innerWidth - w - 8);
    b.style.left = `${Math.round(left)}px`;
    b.style.top = `${Math.round(top)}px`;
}

const scheduleUpdate = () => { clearTimeout(selTimer); selTimer = setTimeout(updateBtn, 80); };

const FAIL = {
    start: f => `这里划不了：选区的开头（第 ${f} 楼）落在了正则替换出来的内容里（比如状态栏），请从普通文字开始选`,
    end: f => `这里划不了：选区的结尾（第 ${f} 楼）落在了正则替换出来的内容里（比如状态栏），请在普通文字上结束`,
    empty: () => '这里划不了：没有选到可以划的文字',
};
const BAD_FLOOR = {
    busy: f => `这里划不了：第 ${f} 楼正在编辑或生成，等它结束再划`,
    peek: f => `这里划不了：第 ${f} 楼现在只是在查看别的候选，切回存档里选中的那个再划`,
    dynamic: f => `这里划不了：第 ${f} 楼的显示里有每次渲染都会变的内容（比如 {{random}}），位置对不回原文`,
    gone: f => `这里划不了：第 ${f} 楼已经不在了`,
    map: f => `这里划不了：第 ${f} 楼的显示内容算不出对照关系（详情见控制台）`,
};

/**
 * 选区的一端 → {floor, offset}（可见文字下标）或 {err}。
 * @param {boolean} isEnd  结尾落在正文外面（但在聊天区里）时往回收：取它前面最近一段正文的末尾
 */
function endpoint(range, isEnd) {
    const node = isEnd ? range.endContainer : range.startContainer, off = isEnd ? range.endOffset : range.startOffset;
    let body = bodyOf(node), atEnd = false;
    if (!body && isEnd) {
        const at = document.createRange();
        at.setStart(node, off);
        at.collapse(true);
        const bodies = [...$('#chat').querySelectorAll('.mes_text')];
        for (let k = bodies.length - 1; k >= 0; k--) {
            if (at.comparePoint(bodies[k], bodies[k].childNodes.length) <= 0) { body = bodies[k]; atEnd = true; break; }
        }
    }
    if (!body) return { err: 'empty' };
    const floor = [...$('#chat').children].indexOf(body.closest('.mes'));
    ensureFloorDrawn(floor);   // 选区能跨到很远的楼：那一楼的内容可能还没补
    // 端点落在前端卡 / 样式块里：那里面的文字不在「可见文字」里，对不回去
    if (!atEnd &&(node.nodeType === 1 ? node : node.parentElement)?.closest(SKIP)) return { err: 'frontend', floor };
    const view = viewOf(floor);
    if (view.err) return { err: view.err, floor };
    return { floor, view, offset: atEnd ? view.visible.length : toVisibleIndex(view, node, off) };
}

/** 点「划线」：把存下的选区副本对回原文，存成一条划线 */
function commitSelection() {
    const cur = current;
    if (!cur || cur.epoch !== persist.epoch) { hideBtn(); return; }
    const why = chatWriteBlocked(cur.epoch, '划线');   // 只读标签页 / 正在生成 / 正在恢复备份 / 已停止保存：和别的写操作同一套拒绝条件
    if (why !== null) { if (why) toast(why, 'error'); return; }
    if (cur.frame) return void commitFrameSelection(cur.frame);
    const a = endpoint(cur.range, false), b = endpoint(cur.range, true);
    for (const p of [a, b]) {
        if (p.err === 'frontend') return void toast(`这里划不了：第 ${p.floor} 楼的选区落在前端卡 / 样式里，对不回原文`, 'error');
        if (p.err) return void toast((BAD_FLOOR[p.err] ?? FAIL.empty)(p.floor), 'error');
    }
    const doc = chatDoc(state.chat);
    const r = rangeFromSelection(
        { floor: a.floor, swipe: doc.current(a.floor), map: a.view.fm, offset: a.offset },
        { floor: b.floor, swipe: doc.current(b.floor), map: b.view.fm, offset: b.offset });
    if (!r.ok) return void toast(FAIL[r.reason](r.floor), 'error');
    const added = addChatHighlight({ from: r.from, to: r.to });
    getSelection().removeAllRanges();
    hideBtn();
    if (!added) { toast('这一段已经划过了'); return; }
    repaintHighlights();
    if (!supported() && !commitSelection.warned) {
        commitSelection.warned = true;
        toast('已划线。这个浏览器不支持画高亮（需要较新的浏览器），划过的内容可以在手机里的 Clippings 看', 'ok');
    }
}

const FRAME_FAIL = {
    notfound: f => `这里划不了：第 ${f} 楼前端卡里选中的字是卡的脚本现生成的，原文里没有`,
    ambiguous: f => `这里划不了：第 ${f} 楼前端卡里一模一样的字有好几处，分不清是哪一处，多选几个字再试`,
    changed: f => `这里划不了：第 ${f} 楼前端卡里的字被卡的脚本改动过，分不清选中的是不是原文里写的那一处（脚本现生成的字划不了），换一段或多选几个字再试`,
    empty: () => FAIL.empty(),
    long: () => `这里划不了：一次最多划 ${FRAME_SEL_MAX} 个字`,
    map: f => `这里划不了：第 ${f} 楼这个前端卡对不回原文（它不是原文里写着的代码块，可能是正则生成的）`,
};

/**
 * 点「划线」、选区在前端卡 iframe 里：在这一块的可见文字里找选中的字（highlight.js locateInFrame）→ 原文区间 → 规整 → 核对 → 存。
 * 拒绝条件和正文完全一样（上面已经过了 chatWriteBlocked；viewOf 的 busy / peek / dynamic 等），存走同一个 addChatHighlight。
 */
function commitFrameSelection({ iframe, sel }) {
    const floor = iframe.isConnected ? floorOfEl(iframe) : -1;
    if (floor < 0) { hideBtn(); return void toast(FAIL.empty(), 'error'); }
    const view = viewOf(floor);
    if (view.err) return void toast((BAD_FLOOR[view.err] ?? FAIL.empty)(floor), 'error');
    const fm = frameMapFor(view, iframe.closest('.smalltalk-frontend'));
    if (!fm) return void toast(FRAME_FAIL.map(floor), 'error');
    const loc = locateInFrame(fm, sel);
    if (!loc.ok) return void toast(FRAME_FAIL[loc.reason](floor), 'error');
    const r = frameSelectionToRaw(fm, loc.vs, loc.ve);
    if (!r.ok) return void toast(FRAME_FAIL.notfound(floor), 'error');
    const raw = state.chat[floor].content;
    const snapped = snapToFrameText(raw, r.start, r.end);   // 两端不切开标签 / 实体（对出来的本来就在字上，这里兜底）
    if (!snapped) return void toast(FRAME_FAIL.notfound(floor), 'error');
    const [start, end] = snapped;
    // 核对：按位置从原文切出来、去标签，必须就是选中的那些字（显示正则改过字等对不上的情况在这里挡住，宁可不记也不划歪）
    if (htmlReadable(raw.slice(start, end)) !== normWs(sel.text).t) return void toast(FRAME_FAIL.notfound(floor), 'error');
    const swipe = chatDoc(state.chat).current(floor);
    const added = addChatHighlight({ from: { floor, swipe, offset: start }, to: { floor, swipe, offset: end } });
    dropFrameSel();
    if (!added) { toast('这一段已经划过了'); return; }
    repaintHighlights();
    if (!supported() && !commitSelection.warned) {
        commitSelection.warned = true;
        toast('已划线。这个浏览器不支持画高亮（需要较新的浏览器），划过的内容可以在手机里的 Clippings 看', 'ok');
    }
}

// ───────────────────────────── 点高亮 → 备注 / 删除浮层 ─────────────────────────────

let pop = null;   // {id, el, ta, saved, epoch}

export function closePop(save = true) {
    if (!pop) return;
    const p = pop;
    pop = null;   // 先置空：下面的保存会重画，重画里会检查 pop
    if (save && !p.ta.disabled && p.ta.value.trim() !== p.saved && chatWriteBlocked(p.epoch, '改备注') === null) {
        setChatHighlightNote(p.id, p.ta.value);
        repaintHighlights();
    }
    p.el.remove();
}

function openPop(id, x, y, { focus = true } = {}) {
    closePop();
    const hl = currentHighlights().find(k => k.id === id);
    if (!hl) return;
    const epoch = persist.epoch;
    const why = chatWriteBlocked(epoch, '改划线');
    const saved = hl.note ?? '';
    const ta = h('textarea', { class: 'hl-note', 'data-fk': 'hl-note', rows: 3, maxLength: 5000, placeholder: '备注（可以留空）', disabled: why !== null });
    ta.value = saved;
    const done = fn => () => {
        const w = chatWriteBlocked(epoch, '改划线');
        if (w !== null) { if (w) toast(w, 'error'); return; }
        fn();
    };
    const el = h('div', { class: 'pop hl-pop', 'data-fk': 'hl-pop', role: 'dialog', 'aria-label': '划线' },
        ta,
        why ? h('div', { class: 'dim hl-pop-why' }, why || '') : null,
        h('div', { class: 'row' },
            h('button', { class: 'primary', 'data-fk': 'hl-save', type: 'button', disabled: why !== null,
                onclick: done(() => { setChatHighlightNote(id, ta.value); pop.saved = ta.value.trim(); repaintHighlights(); closePop(false); }) }, '保存备注'),
            h('button', { 'data-fk': 'hl-del', type: 'button', disabled: why !== null,
                onclick: done(async () => {
                    if (hl.note) {
                        if (!await confirmDeleteNotedHighlight()) return;
                        // 确认框开着的时候可能切了存档 / 开始生成 / 这条已经被别处删了：重新判断
                        const w2 = chatWriteBlocked(epoch, '改划线');
                        if (w2 !== null) { if (w2) toast(w2, 'error'); return; }
                        if (!currentHighlights().some(k => k.id === id)) return;
                    }
                    removeChatHighlight(id);
                    if (pop?.id === id) closePop(false);   // 点确认框时浮层多半已经因为「点外面」关了；只关还是这条的浮层
                    repaintHighlights();
                }) }, '删除划线'),
            h('button', { class: 'ghost', type: 'button', title: '关闭（Esc；改了的备注会自动保存）', onclick: () => closePop() }, '✕')));
    pop = { id, el, ta, saved: saved.trim(), epoch };
    document.body.append(el);
    const w = el.offsetWidth, hh = el.offsetHeight;
    el.style.left = `${Math.round(Math.min(Math.max(8, x - w / 2), innerWidth - w - 8))}px`;
    el.style.top = `${Math.round(y + 14 + hh > innerHeight - 8 ? Math.max(8, y - hh - 14) : y + 14)}px`;
    if (!why && focus) ta.focus({ preventScroll: true });
}

/** 点在聊天里：落在某条高亮的文字上（Range 的外框里）就开浮层。选着字的时候（选区非空）不算 */
function onChatClick(e) {
    if (!entries.length || (getSelection()?.isCollapsed === false)) return;
    if (e.target.closest?.('a, button, input, textarea, select, iframe, .smalltalk-frontend')) return;
    const row = e.target.closest?.('.mes');
    if (!row) return;
    const floor = [...$('#chat').children].indexOf(row);
    let best = null;
    for (const en of entries) {
        if (en.floor !== floor) continue;
        const hit = [...en.range.getClientRects()].some(r => e.clientX >= r.left - 1 && e.clientX <= r.right + 1 && e.clientY >= r.top - 1 && e.clientY <= r.bottom + 1);
        // 几条重叠时取字数最少的（最里面那条）
        if (hit && (!best || en.range.toString().length < best.len)) best = { id: en.id, len: en.range.toString().length };
    }
    if (best) openPop(best.id, e.clientX, e.clientY);
}

// ───────────────────────────── 接线 ─────────────────────────────

export function bindHighlights() {
    const chat = $('#chat');
    document.addEventListener('selectionchange', scheduleUpdate);
    chat.addEventListener('mousedown', e => { if (e.button === 0) dragging = true; });
    document.addEventListener('mouseup', () => { if (dragging) { dragging = false; updateBtn(); } });
    document.addEventListener('touchend', () => { pressing = false; scheduleUpdate(); }, true);
    document.addEventListener('keyup', e => { if (e.key.startsWith('Arrow') || e.key === 'Shift') scheduleUpdate(); });
    // 聊天滚动 / 改窗口大小：按钮跟着选区的新位置走（capture：scroll 不冒泡）
    chat.addEventListener('scroll', () => { if (btn && !btn.hidden) updateBtn(); }, { passive: true });
    addEventListener('resize', () => { if (btn && !btn.hidden) updateBtn(); });
    chat.addEventListener('click', onChatClick);
    // 点浮层外面关掉（备注有改动会自动保存）；Esc 关
    document.addEventListener('pointerdown', e => {
        if (pop && !pop.el.contains(e.target)) closePop();
        // 前端卡里选着字、点了主页面别处（不是按钮）：收起按钮、清掉 iframe 里的选区
        if (current?.frame && !(btn && btn.contains(e.target))) dropFrameSel();
    }, true);
    setFrameHighlightHandler(onFrameMessage);   // 前端卡 iframe 里的划线消息（render.js 过完来源校验后转来）
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && pop) { e.preventDefault(); closePop(); } });
    // 聊天 DOM 变了就重建高亮（renderChat 末尾已经直接调过一次；这里补搜索的 <mark>、前端卡挂载、切存档清空这类不经过它的变动）。
    // 流式输出中的那一楼不触发：每个片段都重建会拖慢长聊天
    // 长存档补旧楼内容的变动也不经过这里（quietly / floorsFilled）
    chatObserver = new MutationObserver(onChatMutations);
    chatObserver.observe(chat, { childList: true, subtree: true, characterData: true });
    scheduleRepaint();
}
