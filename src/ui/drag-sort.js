// 拖动排序（2026-12-16）：右侧面板里四处列表（预设条目、正则、便签、卡设页的开场白）原来每行一对「↑ ↓」，
// 换成一个六个点的把手：按住把手上下拖，松手落到哪就排到哪。四处共用这一个模块，各处只告诉它「哪些是行、哪个是把手、落下后怎么挪」。
//
// 用法：
//   attachDragSort(listEl, { item: '.pitem', handle: '.drag-handle', onMove(from, to) { ... }, canDrag(i) { return ... } })
//   · listEl：装着各行的容器；item 选择器只认它的【直接子元素】，所以 from / to 就是"第几个这样的子元素"（从 0 数）。
//   · onMove(from, to)：松手且位置真的变了才调，只调一次（调用方在里面一次性挪好、存一次、重画一次）。
//   · canDrag(i)：可选，返回假 = 这一行此刻不能拖（只读、生成中……）。把手上的 aria-disabled="true" 也算不能拖。
//   列表每次重画都是新的 listEl，所以每次画完都要再 attach 一次；监听挂在 listEl 自己身上，旧的随旧节点一起扔掉。
//
// 为什么这样做：
//   · 用 Pointer Events：鼠标、触屏、触控笔一套代码。只有按在把手上才起拖，而且按下即起（不用长按）——
//     把手本身就表达了"我要拖"，长按反而会和触屏的选字 / 右键菜单抢。把手上写了 touch-action:none（style.css），
//     浏览器就不会把这一按当成滚动 / 横滑后退；抽屉里的左右滑切页签（drawer-swipe.js）也把把手排除在外。
//   · setPointerCapture：手指 / 鼠标拖出把手、甚至拖出列表，事件照样发给把手，松手一定收得到。
//   · 拖动中【不挪 DOM】：被拖的那一行用 transform 跟着指针走，其它行用 transform 让位。挪 DOM 会让被拖的元素离开再回到文档，
//     pointer capture 随之丢失（拖到一半就断了），里面有 iframe 的话还会重载。松手时清掉所有 transform，再交给 onMove 真正挪数据、重画。
//   · 坐标都按"列表内部"算（指针 Y − 列表此刻的 top）：列表跟着滚动容器一起滚，这样自动滚动时不用另算滚了多少。
//   · 让位的距离 = 被拖那一行的高度 + 行间距（按开始时量到的相邻两行算）：每行高度不一样也对。
//   · 靠近滚动容器上下边缘时自动滚动（rAF 循环，越靠边越快），手不用离开就能拖到很远。
//   · 取消（pointercancel、Esc、窗口失焦、页面切到后台、拖到一半列表 / 那一行被重画掉）= 一切回原位，不调 onMove。
//     被重画掉时把手上的事件可能再也收不到：document 捕获阶段另听 pointerup / pointercancel / lostpointercapture，
//     rAF 每帧也查一次 isConnected，哪条先到哪条收尾（收尾幂等）。
//   · 把手上的 click 一律吞掉：把手可能在 <summary> / 能点开的行头里，拖完松手不能顺带把条目展开 / 折起。
//   · 拖动中 <body> 带 .drag-sorting：禁止选字（style.css）、抽屉横滑看到它就不接管；shell.js 的 renderInspector 用 whenSortIdle 把这段时间的后台重画推到松手后。
//   · 减少动态效果（prefers-reduced-motion）时，让位不做过渡动画（style.css）。
// 撤销（2026-12-17）：拖动真的改了顺序后弹「已调整顺序」+「撤销」（约 6 秒）。调用方多给两个可选项就开启：
//   ids()：返回这个列表【此刻】的顺序（元素用 === 比较：id 字符串或对象本身；要从数据读，不能读 DOM——重画后 DOM 是新的）
//   scope()：可选，返回"这是哪一份列表"的标记（卡 id、预设对象、某一组的数组……用 === 比）；撤销时标记变了 = 换了卡 / 预设，拒绝
//   撤销 = 用拖动前的顺序，一步步再调同一个 onMove（和拖动落盘同一条路，各页自己的只读 / 生成中检查照旧生效）。
//   只能撤最近一次：再拖一次，旧提示收掉、旧撤销作废；撤销期间列表成员有增删就拒绝（「列表变了，撤不回去了」）。
// 本模块是叶子：只依赖浏览器接口、haptics.js、icons.js、dom.js（都是叶子），不导入任何别的 ui 模块。

import { haptic } from './haptics.js';
import { toast } from './dom.js';   // 叶子模块：撤销提示
import { icon } from './phone/icons.js';   // 线条图标集（叶子模块）

/**
 * 画一个把手：<span class="drag-handle" data-fk="drag-handle">六个点</span>。
 * 用 span 不用 button：它不是"点一下做什么"的按钮（点了什么都不做），也就不吃各主题给按钮加的包装样式。
 * disabled：这一行此刻不能拖（只读、生成中、被锁……）——降不透明度、aria-disabled，按了没反应（见 pointerdown）。
 */
export function dragHandle(disabled = false) {
    const el = icon('drag');
    el.className = 'ph-ico drag-handle';
    el.dataset.fk = 'drag-handle';
    el.title = '按住拖动排序';
    if (disabled) el.setAttribute('aria-disabled', 'true');
    return el;
}

const EDGE_PX = 48;        // 指针离滚动容器上下边缘这么近就开始自动滚
const EDGE_MAX_SPEED = 14; // 自动滚动每帧最多滚这么多 px（贴着边缘时）

/** 正在拖的那一次（同一时间只可能有一次）：null = 没在拖 */
let active = null;
/** 拖动期间被推迟的回调（shell.js 的后台重画），松手 / 取消后依次跑 */
const afterSort = [];

/** 现在是不是正在拖动排序 */
export function isDragSorting() { return !!active; }

/** 正在拖：把 fn 推到拖完之后再跑（同一个 fn 只排一次）；没在拖：马上跑 */
export function whenSortIdle(fn) {
    if (!active) { fn(); return; }
    if (!afterSort.includes(fn)) afterSort.push(fn);
}

/** 往上找第一个真能竖着滚的祖先；没有就用整页 */
function scrollParentOf(el) {
    for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
        const oy = getComputedStyle(n).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n;
    }
    return document.scrollingElement || document.documentElement;
}

const UNDO_MS = 6000;
/** 最近一次可撤销的拖动（只有一个）：{ before, scope, ids, scopeOf, onMove, note } */
let undoable = null;

const sameSeq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
/** 两个数组元素相同（不管顺序；重复的按个数算） */
function sameMembers(a, b) {
    if (a.length !== b.length) return false;
    const rest = [...b];
    for (const x of a) { const i = rest.indexOf(x); if (i < 0) return false; rest.splice(i, 1); }
    return true;
}

/** 拖动落下后：顺序真的变了就弹「已调整顺序 · 撤销」，并让它成为唯一可撤销的那一次 */
function offerUndo(before, o) {
    let after;
    try { after = o.ids(); } catch { return; }
    if (sameSeq(before, after)) return;                                  // 被拒绝 / 没变：不弹
    undoable?.note?.dismiss();
    const tok = { before, scope: o.scopeOf ? o.scopeOf() : undefined, ...o, note: null };
    undoable = tok;
    tok.note = toast('已调整顺序', '', { ms: UNDO_MS, action: { label: '撤销', onClick: () => undoMove(tok) } });
}

function undoMove(tok) {
    if (undoable !== tok) return;                                        // 已经有更新的一次拖动
    undoable = null;
    let cur;
    try { cur = tok.ids(); } catch { cur = null; }
    if (!cur || (tok.scopeOf && tok.scopeOf() !== tok.scope) || !sameMembers(cur, tok.before)) {
        toast('列表变了，撤不回去了', 'error');
        return;
    }
    const target = tok.before;
    for (let i = 0; i < target.length; i++) {
        cur = tok.ids();
        if (cur[i] === target[i]) continue;
        const j = cur.indexOf(target[i], i);
        if (j < 0) break;
        tok.onMove(j, i);                                                // 同一条写入路径；被拒绝时它自己会提示
        if (tok.ids()[i] !== target[i]) break;                           // 没挪成（只读 / 生成中……）：不硬来
    }
}

/**
 * @param {HTMLElement} listEl
 * @param {{item: string, handle: string, onMove: (from: number, to: number) => void, canDrag?: (index: number) => boolean, ids?: () => any[], scope?: () => any}} opts
 */
export function attachDragSort(listEl, { item, handle, onMove, canDrag, ids, scope }) {
    if (!listEl || listEl.dataset.dragSort) return;
    listEl.dataset.dragSort = '1';
    const itemsOf = () => [...listEl.children].filter(el => el.matches(item));

    // 把手上的 click 吞掉（理由见文件头）。捕获阶段：比 <summary> 的默认动作、行头的 onclick 都早
    listEl.addEventListener('click', e => {
        const hd = e.target instanceof Element ? e.target.closest(handle) : null;
        if (hd && listEl.contains(hd)) { e.preventDefault(); e.stopPropagation(); }
    }, true);

    listEl.addEventListener('pointerdown', e => {
        if (active) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;      // 只认左键
        if (!e.isPrimary) return;                                     // 多指：第二根手指不起拖
        const hd = e.target instanceof Element ? e.target.closest(handle) : null;
        if (!hd || !listEl.contains(hd)) return;
        const items = itemsOf();
        const row = items.find(el => el.contains(hd));
        if (!row) return;                                             // 把手不在本列表的直接行里（比如嵌套的别的列表）
        const from = items.indexOf(row);
        if (hd.getAttribute('aria-disabled') === 'true' || items.length < 2 || (canDrag && !canDrag(from))) return;
        e.preventDefault();                                           // 不选字、不抢焦点、触屏上不再合成鼠标事件
        start(e, hd, row, items, from);
    });

    function start(e, hd, row, items, from) {
        const listTop = listEl.getBoundingClientRect().top;
        // 各行在列表里的上下边（开始时量一次；拖动中只用 transform，不改布局，所以一直有效）
        const box = items.map(el => { const r = el.getBoundingClientRect(); return { top: r.top - listTop, bottom: r.bottom - listTop }; });
        const me = box[from];
        const gap = from + 1 < box.length ? box[from + 1].top - me.bottom : from > 0 ? me.top - box[from - 1].bottom : 0;
        const shift = (me.bottom - me.top) + Math.max(0, gap);        // 别的行让位要挪的距离
        try { hd.setPointerCapture(e.pointerId); } catch { /* 拿不到也能拖，只是拖出把手后可能收不到事件 */ }
        active = {
            hd, row, items, from, to: from, box, shift, pointerId: e.pointerId,
            grabY: e.clientY - listTop,                               // 按下时指针在列表里的位置
            lastY: e.clientY, scroller: scrollParentOf(listEl), raf: 0,
        };
        listEl.classList.add('drag-sort-active');
        row.classList.add('drag-sort-lifted');
        document.body.classList.add('drag-sorting');
        haptic('lift');
        hd.addEventListener('pointermove', onPointerMove);
        hd.addEventListener('pointerup', onPointerUp);
        hd.addEventListener('pointercancel', onCancel);
        hd.addEventListener('lostpointercapture', onLost);
        // 兜底：拖到一半把手被别的路径重画掉（离开文档）时 pointer capture 跟着丢，之后的 pointerup 发给指针下面的元素、
        // lostpointercapture 按规范发给 document —— 只挂在把手上就再也收不到，active 永不清
        // （isDragSorting 恒真 → renderInspector 一直被推迟、body.drag-sorting 一直挂着）。document 捕获阶段也听一份；
        // 和把手上那份重复到达时 finish 幂等，第二次什么都不做
        document.addEventListener('pointerup', onPointerUp, true);
        document.addEventListener('pointercancel', onCancel, true);
        document.addEventListener('lostpointercapture', onLost, true);
        window.addEventListener('keydown', onKey, true);
        window.addEventListener('blur', onCancel);
        document.addEventListener('visibilitychange', onHidden);
        tick();
    }

    /** 按指针现在的 Y 摆好被拖的行和让位的行，算出落点 */
    function layout(clientY) {
        const a = active;
        if (!listEl.isConnected) { finish(false); return; }           // 拖到一半列表被重画掉了：当取消
        const listTop = listEl.getBoundingClientRect().top;
        const me = a.box[a.from];
        // 被拖的行最多拖到列表的头尾（不让它跑出列表很远）
        const listH = a.box[a.box.length - 1].bottom;
        let dy = (clientY - listTop) - a.grabY;
        dy = Math.max(-me.top, Math.min(listH - me.bottom, dy));
        // 落点：往下拖时看被拖行的【下边】越过了谁的中线、往上拖时看【上边】，越过了谁谁就让位。
        // 不用被拖行的中心：展开着的条目可能很高，它的中心哪怕拖到列表最顶上也越不过第一行的中线，就永远到不了头
        const top = me.top + dy, bottom = me.bottom + dy;
        const mid = i => (a.box[i].top + a.box[i].bottom) / 2;
        let to = a.from;
        if (dy > 0) { for (let i = a.from + 1; i < a.box.length; i++) if (bottom > mid(i)) to = i; }
        else if (dy < 0) { for (let i = a.from - 1; i >= 0; i--) if (top < mid(i)) to = i; }
        a.row.style.transform = `translateY(${dy}px)`;
        a.items.forEach((el, i) => {
            if (i === a.from) return;
            const y = a.from < to && i > a.from && i <= to ? -a.shift : to < a.from && i >= to && i < a.from ? a.shift : 0;
            el.style.transform = y ? `translateY(${y}px)` : '';
        });
        a.to = to;
    }

    /** 把手 / 被拖的行 / 列表有谁已经不在文档里了（被别的路径重画掉）：这次拖动只能当取消 */
    const detached = a => !a.hd.isConnected || !a.row.isConnected || !listEl.isConnected;

    /** 自动滚动：每帧看一眼指针离滚动容器上下边缘多近；顺带每帧查一次有没有被重画掉（断开 = 取消，不调 onMove） */
    function tick() {
        const a = active;
        if (!a) return;
        if (detached(a)) { finish(false); return; }
        const sc = a.scroller;
        const isPage = sc === document.scrollingElement || sc === document.documentElement;
        const r = isPage ? { top: 0, bottom: innerHeight } : sc.getBoundingClientRect();
        const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, innerHeight);
        let v = 0;
        if (a.lastY < top + EDGE_PX) v = -EDGE_MAX_SPEED * Math.min(1, (top + EDGE_PX - a.lastY) / EDGE_PX);
        else if (a.lastY > bottom - EDGE_PX) v = EDGE_MAX_SPEED * Math.min(1, (a.lastY - (bottom - EDGE_PX)) / EDGE_PX);
        if (v) {
            const before = sc.scrollTop;
            sc.scrollTop += v;
            if (sc.scrollTop !== before) layout(a.lastY);            // 列表跟着滚了：按同一个指针位置重摆
        }
        if (active) a.raf = requestAnimationFrame(tick);
    }

    function onPointerMove(e) {
        if (!active || e.pointerId !== active.pointerId) return;
        if (detached(active)) { finish(false); return; }
        active.lastY = e.clientY;
        layout(e.clientY);
    }
    function onPointerUp(e) {
        if (!active || e.pointerId !== active.pointerId) return;
        if (detached(active)) { finish(false); return; }             // 行已经被换掉：落点没意义，当取消
        layout(e.clientY);
        if (active) finish(true);
    }
    function onCancel(e) {
        if (!active) return;
        if (e?.type === 'pointercancel' && e.pointerId !== active.pointerId) return;   // 别的手指的 cancel 不管
        finish(false);
    }
    function onLost(e) {                                               // 松手时 pointerup 先到、已经收尾，这里只管"中途丢了"
        if (!active || (e && e.pointerId !== active.pointerId)) return;
        // 只认把手自己丢了 capture（或把手已经不在文档里、事件改发给 document）：
        // 触屏按下时的隐式 capture 可能落在把手里的子元素上，setPointerCapture 换到把手时子元素收到的那一次不算
        if (e && e.target !== active.hd && active.hd.isConnected) return;
        finish(false);
    }
    function onHidden() { if (document.hidden) onCancel(); }
    function onKey(e) {
        if (e.key !== 'Escape') return;
        e.preventDefault(); e.stopPropagation();                      // 这一下 Esc 只用来取消拖动，不再去关弹框 / 抽屉
        onCancel();
    }

    /** 收尾（幂等：已经收过就什么都不做）：清掉所有临时样式和监听；commit 且位置变了才调 onMove（只调一次） */
    function finish(commit) {
        const a = active;
        if (!a) return;
        active = null;
        cancelAnimationFrame(a.raf);
        a.hd.removeEventListener('pointermove', onPointerMove);
        a.hd.removeEventListener('pointerup', onPointerUp);
        a.hd.removeEventListener('pointercancel', onCancel);
        a.hd.removeEventListener('lostpointercapture', onLost);
        document.removeEventListener('pointerup', onPointerUp, true);
        document.removeEventListener('pointercancel', onCancel, true);
        document.removeEventListener('lostpointercapture', onLost, true);
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('blur', onCancel);
        document.removeEventListener('visibilitychange', onHidden);
        try { a.hd.releasePointerCapture(a.pointerId); } catch { /* 已经没了 */ }
        for (const el of a.items) el.style.transform = '';
        a.row.classList.remove('drag-sort-lifted');
        listEl.classList.remove('drag-sort-active');
        document.body.classList.remove('drag-sorting');
        try {
            if (commit && a.to !== a.from && listEl.isConnected) {
                const before = ids ? ids() : null;
                onMove(a.from, a.to);
                if (before) offerUndo(before, { ids, scopeOf: scope, onMove });
            }
        } finally {
            // 拖动期间推迟的后台重画：onMove 之后再跑（onMove 一般已经重画过，这里再画一次也只是同样的内容）
            for (const fn of afterSort.splice(0)) { try { fn(); } catch (err) { console.error(err); } }
        }
    }
}
