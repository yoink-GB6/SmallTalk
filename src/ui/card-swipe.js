// Meetup 里卡片的触屏滑动操作（像聊天软件对联系人那样）：
//   左滑 → 卡片内容向左移开，右边露出「新对话」；右滑 → 向右移开，左边露出「删除」。
//
// 本模块只管手势和样式状态，不碰任何数据：露出来的两个按钮是 tab-archive.js 画在卡片头部（header.arch-head）里的
// .arch-swipe-new / .arch-swipe-del，点了做什么由 tab-archive.js 的 onclick 决定（新对话 = 原来那个按钮；删除 = 和选择模式删一张卡同一条路）。
//
// 做法：
//   - 头部整体用 transform: translateX 跟手移动（不触发布局）；两个按钮绝对定位在头部盒子的左右两侧外面（left:100% / right:100%），
//     跟着头部一起平移，卡片 .arch-card 在触屏下 overflow:hidden 把它们藏住，滑开多少就露出多少（style.css「触屏滑动」一段）。
//   - 只在「没有鼠标」的设备上生效（媒体查询 not all and (hover:hover) and (pointer:fine)，和 CSS 里那一段是同一个条件）；
//     有鼠标的设备按钮照常显示在行尾、没有滑动。
//   - 手势：用 Pointer Events + CSS touch-action: pan-y。横向位移 ≥ 纵向的 2 倍（且超过 8px）才算滑动，之后捕获这根手指、跟手；
//     否则让给浏览器纵向滚动（我们没有 preventDefault，监听也不挡滚动；浏览器接管后会发 pointercancel，什么都不用做）。
//   - 松手：看当前位置加一点速度外推，过半（或甩得够快）就吸附到露出，否则回弹；用 CSS transition 动画。
//   - 同时只有一张卡滑开：点别处 / 开始滑另一张 / 任何滚动 / 重画列表（tab-archive.js draw 调 resetCardSwipe）/ 媒体特性变化都会收起。
//   - 滑完松手那一下 click、以及滑开着时点卡头本身的 click，都在捕获阶段拦掉（不触发卡头的展开 / 收起）；点露出的按钮不拦。
//
// 叶子模块：不导入任何兄弟 ui 模块。

const TOUCH_MQ = 'not all and (hover: hover) and (pointer: fine)';
const mq = typeof matchMedia === 'function' ? matchMedia(TOUCH_MQ) : null;
const isTouchMode = () => !!mq?.matches;

const START_PX = 8;          // 手指动了多少才判断方向
const AXIS_RATIO = 2;        // 横向要是纵向的几倍才算滑动
const FLING_MS = 150;        // 速度外推多久

/** 现在滑开着（或正在拖）的那张卡的头部：{head, x, wNew, wDel}。同一时间只有一个 */
let cur = null;
let eatClickUntil = 0;       // 滑动结束后这个时刻之前的 click 不算（松手那一下）
let installed = false;
let lastDownTouch = false;   // 最近一次按下是不是手指（安卓长按会派发 contextmenu，tab-archive.js 的右键菜单据此不出）

/** 最近一次按下是手指（触屏长按）：卡头的右键菜单不该出 */
export const recentTouch = () => lastDownTouch;

// 存档行也用这一套（2026-12-15）：存档行的头部（.arch-chat > header）左滑露出「删除」、右滑露出「改名」。
// 所以"这一行的容器"不能再用 closest('.arch-card')（存档行在卡里面，会找到外面那张卡）：就是头部的父节点（卡头 → .arch-card，存档行 → .arch-chat）。
// 两侧的按钮按位置认：停在右边、左滑露出的 = .arch-swipe-new（卡）/ .arch-swipe-end（存档行）；停在左边、右滑露出的 = .arch-swipe-del / .arch-swipe-start。
// cur 是模块里唯一的一个，所以卡和存档行合起来同一时间也只有一行滑开着。
const SEL_END = '.arch-swipe-new, .arch-swipe-end';
const SEL_START = '.arch-swipe-del, .arch-swipe-start';
const cardOf = head => head.parentElement;

function paint(head, x) {
    head.style.transform = x ? `translateX(${x}px)` : '';
    const card = cardOf(head);
    if (!card) return;
    if (x) card.dataset.swipe = x < 0 ? 'left' : 'right'; else delete card.dataset.swipe;
}

/** 收起滑开着的卡。animate = false：直接复位不要动画（重画列表时用，旧节点马上就被换掉） */
export function closeCardSwipe(animate = true) {
    const c = cur;
    cur = null;
    if (!c) return;
    const { head } = c;
    head.classList.remove('arch-swiping');
    if (!animate) { head.classList.add('arch-swipe-instant'); paint(head, 0); head.getBoundingClientRect(); head.classList.remove('arch-swipe-instant'); return; }
    paint(head, 0);
}
/** tab-archive.js 的 draw() 开头调：列表要整个重画了，滑开着的状态作废 */
export const resetCardSwipe = () => closeCardSwipe(false);

function install() {
    if (installed) return;
    installed = true;
    // 点在别处（不是滑开着的那张的头部）→ 收起；不拦这次点击
    document.addEventListener('pointerdown', e => { lastDownTouch = e.pointerType === 'touch'; }, true);
    document.addEventListener('pointerdown', e => { if (cur && !cur.head.contains(e.target)) closeCardSwipe(); }, true);
    // 任何滚动（列表纵向滚动）→ 收起。scroll 不冒泡，用捕获才能听到各个容器的
    document.addEventListener('scroll', () => { if (cur && !cur.dragging) closeCardSwipe(); }, true);
    // 设备特性变了（接上 / 拔掉鼠标）：收起
    mq?.addEventListener?.('change', () => closeCardSwipe(false));
}

/** 给一张卡的头部挂上滑动手势（tab-archive.js cardBlock 里画完头部就调；选择模式里不调）。要在头部自己的点击监听之前挂 */
export function attachCardSwipe(head) {
    install();
    let g = null;   // 这一次手势：{id, x0, y0, base, mode: ''|'swipe'|'scroll', wNew, wDel, samples}

    head.addEventListener('pointerdown', e => {
        if (e.pointerType !== 'touch' || !e.isPrimary || !isTouchMode()) return;
        if (e.target.closest?.('.arch-swipe-act, .drag-handle, select, input, textarea')) return;   // 按在露出的按钮 / 开场白下拉框 / 拖动排序把手（Prepreset 条目行）上：不是滑动
        g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, base: cur?.head === head ? cur.x : 0, mode: '', wNew: 0, wDel: 0, samples: [] };
    });

    head.addEventListener('pointermove', e => {
        if (!g || e.pointerId !== g.id) return;
        const dx = e.clientX - g.x0, dy = e.clientY - g.y0;
        if (!g.mode) {
            if (Math.abs(dx) < START_PX && Math.abs(dy) < START_PX) return;
            if (Math.abs(dx) < AXIS_RATIO * Math.abs(dy)) { g.mode = 'scroll'; return; }   // 纵向：让给浏览器滚动
            g.mode = 'swipe';
            g.wNew = head.querySelector(SEL_END)?.offsetWidth || 0;
            g.wDel = head.querySelector(SEL_START)?.offsetWidth || 0;
            if (cur && cur.head !== head) closeCardSwipe();
            cur = { head, x: g.base, wNew: g.wNew, wDel: g.wDel, dragging: true };
            head.classList.add('arch-swiping');
            try { head.setPointerCapture(e.pointerId); } catch { /* 捕获不了也能滑，只是出了头部就收不到了 */ }
        }
        if (g.mode !== 'swipe') return;
        const x = Math.max(-g.wNew, Math.min(g.wDel, g.base + dx));
        cur.x = x;
        paint(head, x);
        g.samples.push([e.timeStamp, x]);
        if (g.samples.length > 8) g.samples.shift();
    });

    const finish = e => {
        if (!g || e.pointerId !== g.id) return;
        const was = g; g = null;
        if (was.mode !== 'swipe' || !cur || cur.head !== head) return;
        eatClickUntil = performance.now() + 400;   // 松手那一下 click（若有）不触发展开 / 收起
        cur.dragging = false;
        head.classList.remove('arch-swiping');
        // 速度（px/ms）：取最近 FLING_MS 内的第一个采样到现在；然后往前外推一小段再就近吸附
        const now = was.samples[was.samples.length - 1];
        const from = was.samples.find(s => now && now[0] - s[0] <= FLING_MS) ?? now;
        const v = now && from && now[0] > from[0] ? (now[1] - from[1]) / (now[0] - from[0]) : 0;
        const projected = cur.x + v * FLING_MS;
        const target = e.type === 'pointercancel' ? 0
            : projected < -was.wNew / 2 && was.wNew ? -was.wNew
            : projected > was.wDel / 2 && was.wDel ? was.wDel : 0;
        if (target === 0) { closeCardSwipe(); return; }
        cur.x = target;
        paint(head, target);
    };
    head.addEventListener('pointerup', finish);
    head.addEventListener('pointercancel', finish);

    // 捕获阶段、先于 tab-archive.js 挂的展开 / 收起监听：滑完松手的那一下、以及滑开着时点卡头本身，都只收起 / 吞掉，不展开
    head.addEventListener('click', e => {
        if (e.target.closest?.('.arch-swipe-act')) return;   // 点露出的按钮：照常
        if (performance.now() < eatClickUntil) { e.preventDefault(); e.stopImmediatePropagation(); return; }
        if (cur?.head === head && cur.x) { e.preventDefault(); e.stopImmediatePropagation(); closeCardSwipe(); }
    }, true);
}
