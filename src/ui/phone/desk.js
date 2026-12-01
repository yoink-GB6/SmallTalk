// 手机桌面：图标自由摆放（长按拖动）+ 两套主题的连片装饰（2026-12-02）。
//
// 纯逻辑（格子尺寸、规范化、移动 / 交换、分组、叠放次序、连接件）在 src/phone-desk.js；这里只管 DOM、拖动和存储。
//
// 摆法：.ph-grid 是一张 CSS grid（列数 / 行数 = DESK_COLS / DESK_ROWS，样式在 phone.css「桌面」），每个图标用内联的
//   grid-row / grid-column 放进自己那一格；装饰（bubble gum 的全息面板、mi vida 的连接小袋子、拖动时的目标格高亮）也是这张 grid 里的元素，
//   用 grid-area 跨格子放——所以不用量任何尺寸，宽屏手机壳 / 窄屏铺满、窗口缩放都由 CSS 自己排齐，没有 resize 监听。
//   DOM 顺序 = 装饰在前、图标按视觉位置（行优先）在后：键盘 Tab 顺序、phone.js「焦点落在第一个应用（.ph-tile）上」都自然按视觉位置。
//
// 存储：localStorage['smalltalk.deskLayout'] = JSON { 应用 id: 格子序号 }。这台设备上的界面偏好（data-inventory.js LOCAL_STORAGE_PREFS）：
//   不进整体备份、恢复时不动；默认布局时不存这个键（删掉）。读写都包 try/catch；读出来的东西一律过 normalizeLayout（坏数据、缺应用、
//   重叠、越界都能回到合法布局，桌面不会空、不会丢应用）。只读标签页也能摆（只是界面偏好，不写 IndexedDB）。
//
// 长按拖动（Pointer Events，鼠标 / 手指 / 笔一样）：
//   · 按下后 LONG_MS 内手指移动超过 SLOP（像素）= 不是长按（取消计时，照常当点按 / 什么都不是）；到时还没动 = 进入拖动。
//   · 进入拖动后：图标跟手（transform），松手前每换一个目标格就按"如果现在松手"的布局重排别的图标和装饰（交换的那个先挪到原位），
//     目标格画一个虚线框；手指在格子外 = 预览回到原布局。松手：格子里 = 移过去 / 交换并存下；格子外 = 回原位。pointercancel = 回原位。
//   · 拖动过的这一次按压吞掉随后的 click（不打开应用）；没进入拖动的普通点按完全照旧（按下不 preventDefault，click 原样到按钮的 onclick）。
//   · 不弹右键菜单 / 不选字 / 不拖图片：图标上的 contextmenu、dragstart 一律 preventDefault；phone.css 给 .ph-grid 设了 touch-action: none
//     （触屏上拖动时页面不滚——桌面本来就不滚动），图标 -webkit-touch-callout: none。
//   · 和状态栏拖动手机壳（phone.js bindDrag）不冲突：那是状态栏自己的 pointer 事件，这里只听 .ph-grid 里的图标。
//   · 拖动不是后退键的层（nav-history.js 不知道它）。
//
// 装饰只在对应主题下生成（看 <html data-theme>，主题一变由 MutationObserver 重画）：
//   · bubble gum：deskPanels(布局) 的每个矩形一个 .ph-desk-panel（样子是 style.css 那条全息面板公共规则，偏移投影在 phone.css），
//     z-index 按叠放次序 1、2、3……（越靠右下越高），图标在它们上面。
//   · mi vida：joints4(布局) 的每个连接件一个 .ph-desk-joint（data-dir="h" | "v"），上面印一行 001。
//   · 都是 aria-hidden、pointer-events: none、不可聚焦。元素按位置复用（同类的只改 grid 位置），面板的慢流光动画不会因为重排从头放。

import { h } from '../dom.js';
import { defaultLayout, normalizeLayout, sameLayout, moveApp, deskPanels, joints4, visualOrder, cellRC, DESK_COLS } from '../../phone-desk.js';

export const DESK_KEY = 'smalltalk.deskLayout';
const LONG_MS = 450;     // 长按多久进入拖动
const SLOP = 8;          // 长按计时期间手指允许的抖动（像素），超过 = 不是长按

let grid = null;
let appIds = [];
const tiles = new Map();         // 应用 id → .ph-tile
let layout = null;               // 当前（存下的）布局
let decoEls = [];                // 当前的装饰元素（按顺序复用）
let targetEl = null;             // 拖动时的目标格高亮
let press = null;                // 按下还没进入拖动：{id, tile, pid, x, y, timer}
let drag = null;                 // 拖动中：{id, tile, pid, dx, dy, cell, preview}
let swallowClick = false;        // 拖动过的这一次按压：吞掉随后的 click

const theme = () => document.documentElement.getAttribute('data-theme') ?? '';

function readStored() {
    try {
        const s = localStorage.getItem(DESK_KEY);
        return normalizeLayout(s ? JSON.parse(s) : null, appIds);
    } catch { return defaultLayout(appIds); }
}

function store(l) {
    try {
        if (sameLayout(l, defaultLayout(appIds), appIds)) localStorage.removeItem(DESK_KEY);   // 默认布局不存
        else localStorage.setItem(DESK_KEY, JSON.stringify(l));
    } catch { /* 用不了 localStorage（无痕窗口等）：这次摆放只在这个页面里有效 */ }
}

const area = (r1, c1, r2 = r1, c2 = c1) => ({ gridRow: `${r1 + 1} / ${r2 + 2}`, gridColumn: `${c1 + 1} / ${c2 + 2}` });
function put(el, a) { el.style.gridRow = a.gridRow; el.style.gridColumn = a.gridColumn; }

/** 按布局把图标放进各自的格子 */
function place(l) {
    for (const [id, tile] of tiles) {
        const n = l[id];
        tile.hidden = n === undefined;   // 放不下（不会发生）：藏起来而不是叠在别人身上
        if (n === undefined) continue;
        const { r, c } = cellRC(n);
        put(tile, area(r, c));
    }
}

/** DOM 顺序 = 视觉顺序（行优先）。拖动中不调：挪 DOM 会让正在拖的图标丢掉 pointer capture */
function orderDom(l) {
    const want = visualOrder(l).map(id => tiles.get(id)).filter(Boolean);
    const now = [...grid.querySelectorAll(':scope > .ph-tile')];
    if (want.every((t, i) => now[i] === t)) return;   // 已经是这个顺序：不挪（挪节点会丢焦点）
    for (const t of want) grid.append(t);
}

/** 这个主题下要画哪些装饰：[{cls, dir?, a, z?}] */
function decoSpecs(l) {
    const t = theme();
    if (t === 'bubblegum') return deskPanels(l).map((x, i) => ({ cls: 'ph-desk-panel', a: area(x.r1, x.c1, x.r2, x.c2), z: i + 1 }));
    if (t === 'mivida') return joints4(l).map(j => ({ cls: 'ph-desk-joint', dir: j.dir, a: j.dir === 'h' ? area(j.r, j.c, j.r, j.c + 1) : area(j.r, j.c, j.r + 1, j.c) }));
    return [];
}

function makeDeco(cls) {
    const el = h('div', { class: 'ph-desk-deco ' + cls, 'aria-hidden': 'true' });
    if (cls === 'ph-desk-joint') el.append(h('span', { class: 'ph-desk-lot' }, '001'));   // 连包中间空袋子上的批号
    return el;
}

/** 画装饰：同类的元素按顺序复用，只改位置；多的删掉、少的补上（插在图标前面） */
function renderDeco(l) {
    const specs = decoSpecs(l);
    const next = [];
    specs.forEach((s, i) => {
        let el = decoEls[i];
        if (!el || !el.classList.contains(s.cls)) { el?.remove(); el = makeDeco(s.cls); }
        put(el, s.a);
        if (s.dir) el.dataset.dir = s.dir; else delete el.dataset.dir;
        el.style.zIndex = s.z ? String(s.z) : '';
        next.push(el);
    });
    for (const el of decoEls.slice(specs.length)) el.remove();
    decoEls = next;
    // 新元素插在图标前面（DOM 顺序；图标的 z-index 另外比它们高）。已经在 DOM 里的不挪：挪节点会让面板的流光动画从头放
    const firstTile = grid.querySelector(':scope > .ph-tile');
    for (const el of decoEls) if (!el.isConnected) grid.insertBefore(el, firstTile);
    grid.dataset.deskDeco = specs.length ? specs[0].cls.replace('ph-desk-', '') : '';
}

function showTarget(cell) {
    if (cell === null) { targetEl?.remove(); return; }
    if (!targetEl) targetEl = h('div', { class: 'ph-desk-target', 'aria-hidden': 'true', 'data-fk': 'desk-target' });
    const { r, c } = cellRC(cell);
    put(targetEl, area(r, c));
    if (!targetEl.isConnected) grid.prepend(targetEl);
}

function refresh(l) { place(l); orderDom(l); renderDeco(l); }

/** 视口坐标落在哪一格（按 grid 实际的轨道尺寸算）；在格子外 = null */
function cellAt(x, y) {
    const cs = getComputedStyle(grid);
    const gr = grid.getBoundingClientRect();
    const tracks = s => s.split(/\s+/).map(parseFloat).filter(n => n >= 0);
    const cols = tracks(cs.gridTemplateColumns), rows = tracks(cs.gridTemplateRows);
    const pick = (v, list) => {
        if (v < 0) return -1;
        let acc = 0;
        for (let i = 0; i < list.length; i++) { acc += list[i]; if (v < acc) return i; }
        return -1;
    };
    const c = pick(x - gr.left - grid.clientLeft - parseFloat(cs.paddingLeft), cols);
    const r = pick(y - gr.top - grid.clientTop - parseFloat(cs.paddingTop), rows);
    return c < 0 || r < 0 ? null : r * DESK_COLS + c;
}

/** 让拖着的图标停在手指下面（它在 grid 里的格子可能已经因为预览换了，所以每次按它当前的未变换位置算） */
function follow(x, y) {
    const gr = grid.getBoundingClientRect();
    const t = drag.tile;
    const bx = gr.left + grid.clientLeft + t.offsetLeft, by = gr.top + grid.clientTop + t.offsetTop;
    t.style.transform = `translate(${x - drag.dx - bx}px, ${y - drag.dy - by}px) scale(1.08)`;
}

function onMove(e) {
    if (press && e.pointerId === press.pid) {
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > SLOP) cancelPress();
        return;
    }
    if (!drag || e.pointerId !== drag.pid) return;
    e.preventDefault();
    const cell = cellAt(e.clientX, e.clientY);
    if (cell !== drag.cell) {
        drag.cell = cell;
        drag.preview = cell === null ? layout : moveApp(layout, drag.id, cell);
        place(drag.preview);
        renderDeco(drag.preview);
        showTarget(cell);
    }
    follow(e.clientX, e.clientY);
}

function onUp(e) {
    if (press && e.pointerId === press.pid) { cancelPress(); return; }   // 没到长按：普通点按，click 照常
    if (!drag || e.pointerId !== drag.pid) return;
    const cell = e.type === 'pointercancel' ? null : cellAt(e.clientX, e.clientY);
    finishDrag(cell === null ? layout : moveApp(layout, drag.id, cell));
}

function listen(on) {
    const f = on ? addEventListener : removeEventListener;
    f('pointermove', onMove, { passive: false });
    f('pointerup', onUp);
    f('pointercancel', onUp);
}

function cancelPress() {
    if (!press) return;
    clearTimeout(press.timer);
    press = null;
    if (!drag) listen(false);
}

function startDrag() {
    const p = press;
    press = null;
    if (!p || !p.tile.isConnected || p.tile.closest('[hidden]')) { listen(false); return; }
    const rect = p.tile.getBoundingClientRect();
    drag = { id: p.id, tile: p.tile, pid: p.pid, dx: p.x - rect.left, dy: p.y - rect.top, cell: layout[p.id], preview: layout };
    swallowClick = true;
    try { p.tile.setPointerCapture(p.pid); } catch { /* 指针已经抬起等：下面的事件照样从 window 收 */ }
    grid.classList.add('ph-desk-dragging');
    p.tile.classList.add('ph-desk-lifted');
    showTarget(layout[p.id]);
    follow(p.x, p.y);
}

function finishDrag(next) {
    const t = drag.tile;
    drag = null;
    listen(false);
    t.style.transform = '';
    t.classList.remove('ph-desk-lifted');
    grid.classList.remove('ph-desk-dragging');
    showTarget(null);
    if (!sameLayout(next, layout, appIds)) { layout = next; store(layout); }
    refresh(layout);
    // 吞掉这次按压随后的 click（同一个任务里紧跟 pointerup 派发）；保险起见过一会儿自动解除，下一次按下也会解除
    setTimeout(() => { swallowClick = false; }, 400);
}

function onDown(e) {
    const tile = e.target.closest?.('.ph-tile');
    swallowClick = false;
    if (!tile || !grid.contains(tile) || !e.isPrimary || drag || press) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    press = { id: tile.dataset.app, tile, pid: e.pointerId, x: e.clientX, y: e.clientY, timer: setTimeout(startDrag, LONG_MS) };
    listen(true);
}

/**
 * phone.js 建好桌面后调一次：读存下的布局、摆好、接上拖动和主题变化。
 * @param {HTMLElement} gridEl .ph-grid（里面是各个 .ph-tile[data-app]）
 * @param {string[]} ids 应用清单的顺序（= 默认布局的顺序）
 */
export function initDesk(gridEl, ids) {
    if (grid) return;
    grid = gridEl;
    appIds = [...ids];
    for (const t of grid.querySelectorAll('.ph-tile[data-app]')) tiles.set(t.dataset.app, t);
    layout = readStored();
    refresh(layout);
    grid.addEventListener('pointerdown', onDown);
    grid.addEventListener('click', e => { if (swallowClick) { e.preventDefault(); e.stopPropagation(); swallowClick = false; } }, true);
    grid.addEventListener('contextmenu', e => { if (e.target.closest?.('.ph-tile')) e.preventDefault(); });
    grid.addEventListener('dragstart', e => e.preventDefault());
    new MutationObserver(() => renderDeco(drag ? drag.preview : layout)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

/** 现在是不是默认排列（Settings「桌面」页的「恢复默认排列」按钮据此灰掉） */
export const isDeskDefault = () => !layout || sameLayout(layout, defaultLayout(appIds), appIds);

/** 恢复默认排列（Settings「桌面」页的按钮）：删掉存的键、按清单顺序重排 */
export function resetDeskLayout() {
    if (!grid) return;
    if (drag) finishDrag(layout);
    layout = defaultLayout(appIds);
    store(layout);
    refresh(layout);
}
