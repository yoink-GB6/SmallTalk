// 手机桌面：图标自由摆放（长按拖动）+ 两套主题的连片装饰（2026-12-02，第二版）。
//
// 纯逻辑（格子按屏幕算、规范化、按列数分别记、旧格式迁移、移动 / 交换、分组、叠放次序、左右相接）在 src/phone-desk.js；这里只管 DOM、拖动和存储。
//
// 格子：ResizeObserver 盯着 .ph-grid，按它内容区的宽高算列数 / 行数（gridSize），写进内联的 grid-template-columns / -rows，
//   并把一格的宽 / 高写成 --desk-cell-w / --desk-row-h（phone.css 用它们缩放图标、算 mi vida 方包向邻居延伸多少）。
//   窗口缩放、横竖屏切换、宽屏 / 窄屏切换都走这一条；同一帧里多次变化合并成一次（requestAnimationFrame）；拖动中不重排，松手后补。
//   手机收着或桌面不显示时量出来是 0，不理（保留上一次的格子）。
//   每个图标用内联的 grid-row / grid-column 放进自己那一格；bubble gum 的面板、拖动时的目标格也是这张 grid 里的元素（grid-area 跨格子）。
//   DOM 顺序 = 装饰在前、图标按视觉位置（行优先）在后：键盘 Tab 顺序、phone.js「焦点落在第一个应用（.ph-tile）上」都自然按视觉位置。
//
// 存储：localStorage['smalltalk.deskLayout'] = JSON { "<列数>": { 应用 id: [行, 列] } }，按列数分别记（规则见 phone-desk.js 文件头）。
//   这台设备上的界面偏好（data-inventory.js LOCAL_STORAGE_PREFS）：不进整体备份、恢复时不动。在某个列数下拖过一次就记下这个列数的整份布局；
//   没拖过的列数不写（显示时从最接近的列数推）。界面上没有「恢复默认排列」入口（2026-12-14 删了；想复位就清掉这个键）。第一版的旧格式 { 应用 id: 格子序号 } 读入时按 4 列转换，下次保存写成新格式。
//   读写都包 try/catch；读出来的东西一律过 parseStore / layoutFor（坏数据、缺应用、重叠、越界都能回到合法布局）。只读标签页也能摆。
//   行数不够、存着的位置在可见行之外：显示时挪进第一个空格（visibleLayout），存储不改；拖动后只有显示位置变了的应用记新位置（applyVisibleMove）。
//
// 长按拖动（Pointer Events，鼠标 / 手指 / 笔一样）：
//   · 按下后 LONG_MS 内手指移动超过 SLOP（像素）= 不是长按（取消计时，照常当点按）；到时还没动 = 进入拖动。
//   · 进入拖动后：图标跟手（transform），每换一个目标格就按"如果现在松手"的布局重排别的图标和装饰（交换的那个先挪到原位），目标格画一个虚线框；
//     手指在格子外 = 预览回到原布局。松手：格子里 = 移过去 / 交换并存下；格子外 = 回原位。pointercancel = 回原位。
//   · 拖动过的这一次按压吞掉随后的 click（不打开应用）；没进入拖动的普通点按完全照旧（按下不 preventDefault，click 原样到按钮的 onclick）。
//   · 不弹右键菜单 / 不选字 / 不拖图片：图标上的 contextmenu、dragstart 一律 preventDefault；phone.css 给 .ph-grid 设了 touch-action: none。
//   · 和状态栏拖动手机壳（phone.js bindDrag）不冲突：那是状态栏自己的 pointer 事件。拖动不是后退键的层。
//
// 装饰只在对应主题下生成（看 <html data-theme>，主题一变由 MutationObserver 重画）：
//   · bubble gum：deskPanels(显示布局) 的每个矩形一个 .ph-desk-panel（样子是 style.css 那条全息面板公共规则，投影 / 透明度在 phone.css），
//     z-index 按叠放次序 1、2、3……（越靠右下越高），图标在它们上面。元素按位置复用（只改 grid 位置），面板的慢流光不会因为重排从头放。
//   · mi vida：给每个图标标 data-join-l / data-join-r（同一行左 / 右紧挨着有图标），phone.css 让方包向那一侧延伸到格子边、边对边相接。
//   · 都是 aria-hidden / 不拦点击、不可聚焦；别的主题什么都不加。

import { h } from '../dom.js';
import { themeDesk } from '../../themes.js';   // 纯数据叶子模块
import { haptic } from '../haptics.js';   // 叶子模块（只依赖浏览器接口），拎起图标时震一下
import { gridSize, parseStore, layoutFor, visibleLayout, sameLayout, moveApp, applyVisibleMove, deskPanels, joinsH, visualOrder, MIN_COLS, MIN_ROWS } from '../../phone-desk.js';

export const DESK_KEY = 'smalltalk.deskLayout';
const LONG_MS = 450;     // 长按多久进入拖动
const SLOP = 8;          // 长按计时期间手指允许的抖动（像素），超过 = 不是长按

let grid = null;
let appIds = [];
const tiles = new Map();         // 应用 id → .ph-tile
let store = {};                  // { 列数: 原始布局 }（parseStore 的结果，加上这次会话里拖过的）
let cols = MIN_COLS, rows = MIN_ROWS;
let stored = null;               // 当前列数下（存储层面的）布局，行号可以超出可见行
let visible = null;              // 显示用的布局
let decoEls = [];                // bubble gum 面板元素（按顺序复用）
let targetEl = null;             // 拖动时的目标格高亮
let press = null;                // 按下还没进入拖动：{id, tile, pid, x, y, timer}
let drag = null;                 // 拖动中：{id, tile, pid, dx, dy, cell, preview}
let swallowClick = false;        // 拖动过的这一次按压：吞掉随后的 click
let sizePending = false;         // 拖动中来了尺寸变化：松手后补

// 桌面装饰模式读主题登记表的 desk 字段（src/themes.js）；默认主题没有 data-theme，id 为空串 = 'plain'
const deskMode = () => themeDesk(document.documentElement.getAttribute('data-theme') ?? '');

function readStore() {
    try { const s = localStorage.getItem(DESK_KEY); return parseStore(s ? JSON.parse(s) : null); } catch { return {}; }
}
function writeStore() {
    try {
        if (!Object.keys(store).length) localStorage.removeItem(DESK_KEY);
        else localStorage.setItem(DESK_KEY, JSON.stringify(store));
    } catch { /* 用不了 localStorage（无痕窗口等）：这次摆放只在这个页面里有效 */ }
}

const area = (r1, c1, r2 = r1, c2 = c1) => ({ gridRow: `${r1 + 1} / ${r2 + 2}`, gridColumn: `${c1 + 1} / ${c2 + 2}` });
function put(el, a) { el.style.gridRow = a.gridRow; el.style.gridColumn = a.gridColumn; }

/** 按布局把图标放进各自的格子；joined 模式（现在只有 mi vida 用）下顺便标上左右邻居 */
function place(l) {
    const joins = deskMode() === 'joined' ? joinsH(l) : null;
    for (const [id, tile] of tiles) {
        const p = l[id];
        tile.hidden = !p;   // 可见格子都满了（不会发生）：藏起来而不是叠在别人身上
        if (!p) continue;
        put(tile, area(p[0], p[1]));
        tile.toggleAttribute('data-join-l', !!joins?.[id]?.l);
        tile.toggleAttribute('data-join-r', !!joins?.[id]?.r);
    }
}

/** DOM 顺序 = 视觉顺序（行优先）。拖动中不调：挪 DOM 会让正在拖的图标丢掉 pointer capture */
function orderDom(l) {
    const want = visualOrder(l).map(id => tiles.get(id)).filter(Boolean);
    const now = [...grid.querySelectorAll(':scope > .ph-tile')];
    if (want.every((t, i) => now[i] === t)) return;   // 已经是这个顺序：不挪（挪节点会丢焦点）
    for (const t of want) grid.append(t);
}

/** panels 模式（现在只有 bubble gum 用）的面板：同类元素按顺序复用，只改位置；多的删掉、少的补上（插在图标前面）。别的主题一个都没有 */
function renderDeco(l) {
    const rects = deskMode() === 'panels' ? deskPanels(l) : [];
    const next = rects.map((x, i) => {
        const el = decoEls[i] ?? h('div', { class: 'ph-desk-deco ph-desk-panel', 'aria-hidden': 'true' });
        put(el, area(x.r1, x.c1, x.r2, x.c2));
        el.style.zIndex = String(i + 1);
        return el;
    });
    for (const el of decoEls.slice(rects.length)) el.remove();
    decoEls = next;
    const firstTile = grid.querySelector(':scope > .ph-tile');
    for (const el of decoEls) if (!el.isConnected) grid.insertBefore(el, firstTile);   // 已在 DOM 里的不挪：挪节点会让流光动画从头放
}

function showTarget(pos) {
    if (!pos) { targetEl?.remove(); return; }
    if (!targetEl) targetEl = h('div', { class: 'ph-desk-target', 'aria-hidden': 'true', 'data-fk': 'desk-target' });
    put(targetEl, area(pos[0], pos[1]));
    if (!targetEl.isConnected) grid.prepend(targetEl);
}

function show(l) { place(l); renderDeco(l); }
function refresh() {
    stored = layoutFor(store, appIds, cols);
    visible = visibleLayout(stored, rows, cols);
    show(visible);
    orderDom(visible);
}

/** 量 .ph-grid 的内容区，算格子；列数 / 行数变了才重排 */
function measure() {
    if (!grid) return;
    // 桌面被收起 / 切走（量出来是 0）时手指还「按着」= 这次手势的 pointerup 多半不会来了（手机收起、切到别的应用、后退键）：收尾，别留着拿起的图标
    if ((drag || press) && !grid.clientWidth) abortGesture();
    if (drag || press) { sizePending = true; return; }
    const cs = getComputedStyle(grid);
    const w = grid.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const hh = grid.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (!(w > 0 && hh > 0)) return;   // 收着 / 不显示：不理
    const g = gridSize(w, hh);
    grid.style.setProperty('--desk-cell-w', (w / g.cols).toFixed(2) + 'px');
    grid.style.setProperty('--desk-row-h', (hh / g.rows).toFixed(2) + 'px');
    if (g.cols === cols && g.rows === rows) return;
    cols = g.cols; rows = g.rows;
    setTracks();
    refresh();
}
function setTracks() {
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    grid.dataset.cols = String(cols);
    grid.dataset.rows = String(rows);
}
let rafId = 0;
const scheduleMeasure = () => { if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; measure(); }); };

/** 视口坐标落在哪一格（按 grid 实际的轨道尺寸算）；在格子外 = null */
function cellAt(x, y) {
    const cs = getComputedStyle(grid);
    const gr = grid.getBoundingClientRect();
    const tracks = s => s.split(/\s+/).map(parseFloat).filter(n => n >= 0);
    const pick = (v, list) => {
        if (v < 0) return -1;
        let acc = 0;
        for (let i = 0; i < list.length; i++) { acc += list[i]; if (v < acc) return i; }
        return -1;
    };
    const c = pick(x - gr.left - grid.clientLeft - parseFloat(cs.paddingLeft), tracks(cs.gridTemplateColumns));
    const r = pick(y - gr.top - grid.clientTop - parseFloat(cs.paddingTop), tracks(cs.gridTemplateRows));
    return c < 0 || r < 0 ? null : [r, c];
}

/** 让拖着的图标停在手指下面（它在 grid 里的格子可能已经因为预览换了，所以每次按它当前的未变换位置算） */
function follow(x, y) {
    const gr = grid.getBoundingClientRect();
    const t = drag.tile;
    const bx = gr.left + grid.clientLeft + t.offsetLeft, by = gr.top + grid.clientTop + t.offsetTop;
    t.style.transform = `translate(${x - drag.dx - bx}px, ${y - drag.dy - by}px) scale(1.08)`;
}

const samePos = (a, b) => (!a && !b) || (a && b && a[0] === b[0] && a[1] === b[1]);

function onMove(e) {
    if (press && e.pointerId === press.pid) {
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > SLOP) cancelPress();
        return;
    }
    if (!drag || e.pointerId !== drag.pid) return;
    e.preventDefault();
    const cell = cellAt(e.clientX, e.clientY);
    if (!samePos(cell, drag.cell)) {
        drag.cell = cell;
        drag.preview = cell ? moveApp(visible, drag.id, cell, cols) : visible;
        show(drag.preview);
        showTarget(cell);
    }
    follow(e.clientX, e.clientY);
}

function onUp(e) {
    if (press && e.pointerId === press.pid) { cancelPress(); return; }   // 没到长按：普通点按，click 照常
    if (!drag || e.pointerId !== drag.pid) return;
    const cell = e.type === 'pointercancel' ? null : cellAt(e.clientX, e.clientY);
    finishDrag(cell ? moveApp(visible, drag.id, cell, cols) : visible);
}

function listen(on) {
    const f = on ? addEventListener : removeEventListener;
    f('pointermove', onMove, { passive: false });
    f('pointerup', onUp);
    f('pointercancel', onUp);
}

/**
 * 不管手势是怎么断的（pointerup / pointercancel 没来：页面失焦、切到别的标签页 / 应用、手机被收起、被新的按下顶掉），都走这一个收尾；可重复调用。
 * 没到长按 = 当普通点按放掉；已经拿起 = 图标回原位（不存）。window 上的 pointermove / up / cancel 监听、grid 的拖动 class、目标格元素、
 * 图标的 transform 都在这里还原——这些残留是「拖动之后别处点不动」那类问题的第一嫌疑，所以收尾只留这一条路。
 */
function abortGesture() {
    if (drag) finishDrag(visible);
    else if (press) cancelPress();
    swallowClick = false;   // 没有 click 要吞了（手势断了，不会再有这次按压的 click）
}

function cancelPress() {
    if (!press) return;
    clearTimeout(press.timer);
    press = null;
    if (!drag) listen(false);
    if (sizePending) { sizePending = false; scheduleMeasure(); }
}

function startDrag() {
    const p = press;
    press = null;
    if (!p || !p.tile.isConnected || p.tile.closest('[hidden]')) { listen(false); return; }
    const rect = p.tile.getBoundingClientRect();
    drag = { id: p.id, tile: p.tile, pid: p.pid, dx: p.x - rect.left, dy: p.y - rect.top, cell: visible[p.id], preview: visible };
    swallowClick = true;
    haptic('lift');   // 真正拎起的这一刻震一下（startDrag 每次长按只会进来一次）
    try { p.tile.setPointerCapture(p.pid); } catch { /* 指针已经抬起等：下面的事件照样从 window 收 */ }
    grid.classList.add('ph-desk-dragging');
    p.tile.classList.add('ph-desk-lifted');
    showTarget(visible[p.id]);
    follow(p.x, p.y);
}

function finishDrag(nextVisible) {
    const t = drag.tile;
    drag = null;
    listen(false);
    t.style.transform = '';
    t.classList.remove('ph-desk-lifted');
    grid.classList.remove('ph-desk-dragging');
    showTarget(null);
    if (!sameLayout(nextVisible, visible, appIds)) {
        store = { ...store, [cols]: applyVisibleMove(stored, visible, nextVisible) };   // 这个列数下记整份布局
        writeStore();
    }
    refresh();
    if (sizePending) { sizePending = false; scheduleMeasure(); }
    // 吞掉这次按压随后的 click（同一个任务里紧跟 pointerup 派发）；保险起见过一会儿自动解除，下一次按下也会解除
    setTimeout(() => { swallowClick = false; }, 400);
}

function onDown(e) {
    const tile = e.target.closest?.('.ph-tile');
    swallowClick = false;
    if (!tile || !grid.contains(tile) || !e.isPrimary) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (drag || press) abortGesture();   // 又来了一个主指针的按下 = 上一次的 pointerup 丢了（真机上被系统打断时会这样）：先收尾再开始新的，不然桌面永远卡在「拖动中」
    press = { id: tile.dataset.app, tile, pid: e.pointerId, x: e.clientX, y: e.clientY, timer: setTimeout(startDrag, LONG_MS) };
    listen(true);
}

/** 启动之后才出现的图标（phone.js addApp）：存着它的位置就放那儿，没有就是第一个空格 */
export function addDeskApp(id, tile) {
    if (!grid || tiles.has(id)) return;
    if (drag || press) abortGesture();
    appIds.push(id);
    tiles.set(id, tile);
    grid.append(tile);
    refresh();
}

/**
 * phone.js 建好桌面后调一次：读存下的布局、摆好、接上尺寸变化、拖动和主题变化。
 * @param {HTMLElement} gridEl .ph-grid（里面是各个 .ph-tile[data-app]）
 * @param {string[]} ids 应用清单的顺序（= 默认排列的顺序）
 */
export function initDesk(gridEl, ids) {
    if (grid) return;
    grid = gridEl;
    appIds = [...ids];
    for (const t of grid.querySelectorAll('.ph-tile[data-app]')) tiles.set(t.dataset.app, t);
    store = readStore();
    setTracks();   // 量到之前先用最小的 4 × 5
    refresh();
    if (typeof ResizeObserver === 'function') new ResizeObserver(scheduleMeasure).observe(grid);
    grid.addEventListener('pointerdown', onDown);
    grid.addEventListener('click', e => { if (swallowClick) { e.preventDefault(); e.stopPropagation(); swallowClick = false; } }, true);
    grid.addEventListener('contextmenu', e => { if (e.target.closest?.('.ph-tile')) e.preventDefault(); });
    grid.addEventListener('dragstart', e => e.preventDefault());
    // 手势被系统打断时 pointerup / pointercancel 不一定会来（切到别的应用、下拉通知栏、页面失焦）：这两条兜底，走同一个收尾
    addEventListener('blur', abortGesture);
    document.addEventListener('visibilitychange', () => { if (document.hidden) abortGesture(); });
    new MutationObserver(() => show(drag ? drag.preview : visible)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}
