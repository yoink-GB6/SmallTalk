// 窄屏抽屉里左右滑动切换右侧面板的页签（记忆 / 人设 / 预设 / 世界书 / 正则 / 拼装）。
// 手指横着拖的时候，当前页跟着手指走、相邻那一页从旁边一起滑进来（像相册 / 微信页签）；
// 松手后拖过约 1/3 宽度（或一次快速甩动）就顺滑滑到相邻页，否则弹回。到头（第一页往右、最后一页往左）带阻尼拖一小段再弹回，不切换、不关抽屉。
//
// 为什么「最终切换」仍然是点页签按钮：和用手点页签走完全同一条路（app.js 的 #tabs 处理器 + drawer.js 的兜底），
// 这里不另写一套切换逻辑，也不 pushState、不碰后退层栈。拖动期间只是视觉：
//   · 不挪任何面板的 DOM 位置（面板里可能有 iframe，挪 DOM 会重载），只加临时标记（属性）+ 内联 transform / transition；
//   · 相邻面板临时显示出来（data-swipe-peer，绝对定位叠在当前页旁边，见 style.css），两个面板一起 translateX；
//   · 松手后 transition 滑到位，transitionend（外加超时兜底）之后清掉所有临时标记 / 内联样式，再 click()。
//   · 标记一律用属性（data-swipe-armed / -dragging / -peer）、不用 class：有的卡的美化带 :not([class*=…] *) 这种看祖先 class 的选择器，
//     #inspector 的 class 一变，抽屉里每个元素的样式都要重算（drawer.js 文件头、types.js「补记：抽屉开合不改 body」）。
// 相邻页的内容：右侧面板平时只画当前页（shell.js renderInspector），所以方向锁定成横向的那一刻用 renderTab 回调把相邻页现画一遍，
//   滑进来的就是最新内容（「拼装」页只拿现成的结果重画，不重拼）；松手切过去后照常再画一次。
//
// 方向锁定（全部监听都是 passive，不 preventDefault）：
//   · 按下后位移够 6px 才判定一次：横向 ≥ 纵向 1.5 倍 → 锁定横向拖动；否则 → 这一划交还给纵向滚动，不再管。
//   · 锁定那一刻页面位移为 0、落后手指 dx（被浏览器吞掉的起手那段）；这段落后量按时间指数衰减（CATCH_TAU_MS，每帧上限 CATCH_MAX_PX）柔柔补上，之后严格 1:1。
//     松手时没补完就从当前显示位置直接接松手动画。松手翻不翻页仍按手指实际走的总距离 / 速度。减少动态效果时不追赶（页面从锁定点起算）。
//   · 为什么可以 passive：style.css 在 #inspector 和里面的 .tab 上声明了 touch-action: pan-y——浏览器自己只处理纵向滚动，横向的手势它根本不碰，
//     所以不需要 preventDefault 去挡，touchmove 不用再等主线程才能放行滚动。touch-action 是按下时就定的，所以真能横向滚动的东西（有自己 overflow-x 的元素，
//     以及单行输入框）在 css 里保留横向手势；它们滚到头后继续拖就翻页仍靠 JS 在锁定那一刻判（touchmove 照样收得到，浏览器没有接管）。
//   · 位移写入放进 requestAnimationFrame（一帧最多写一次 transform）；宽度、相邻页的 top 在按下时读一次缓存，touchmove 里不读布局。
// 相邻页提前画好：切页签后 / 当前页被 renderInspector 重画后，趁空闲（requestIdleCallback，没有就 setTimeout）把左右相邻页画好（shell.js 的 inspectorTabFresh 记着每页是不是
//   已经是这一代的内容）；锁定那一刻只有相邻页还没画过才同步补画。只在窄屏 + 触屏 + 抽屉开着时才预画。
// 图层预热：窄屏触屏抽屉开着时 #inspector 带 data-swipe-armed（当前页 will-change: transform），关了就撤掉。
// 这些情况不触发（起点在滑块上、起点在拖动排序的把手上 / 正在拖动排序、起点在页签栏、锁定时有文字选区 / 文字框里正选着字、页内弹框开着、多指、非窄屏、抽屉没开）：
//   各自都是「用户这一划本来是干别的的」。
// 起点在"用户真能看出来在横向滚动"的元素里（可滚距离 ≥ 8px 的宽表格 / 代码块 / 内容溢出的单行输入框）：
//   方向锁定那一刻看手指往哪边拖——它在这个方向上还没滚到头就让给它，滚到头了继续拖就是翻页。
//   普通文字框（多行、自动换行）不算：触屏上在里面横着划本来就不干任何事，面板里一大半是文字框，不能一碰就拖不动。
// 动画进行中再按下手指：把上一次立刻收尾（该切的页马上切好），这一划当成新的一划，每一下都跟手。
// 起手元素上同时挂一份 touchmove / touchend：触摸事件永远发给起手元素，它所在的页中途被重画、脱离文档后事件就不再冒泡到 #inspector。
// 页面根上另有 style.css 的 overscroll-behavior-x:none：没人接管的横向拖动，浏览器会拿去做"滑动后退"并把整个页面跟着手指平移。
// 本模块只用 DOM，不导入任何兄弟 ui 模块，不涉及循环依赖。

const NARROW = '(max-width: 900px)';   // 必须和 drawer.js、style.css 里抽屉块的断点一致
const LOCK_PX = 6;           // 位移够这么多才判定方向
const RATIO = 1.5;           // 横向至少是纵向的几倍才算横向拖动
const COMMIT_FRAC = 1 / 3;   // 拖过面板宽度的这一份，松手就切
const FLING_V = 0.5;         // 甩动速度（px/ms）
const FLING_MIN = 40;        // 甩动至少要拖这么远（px），免得手抖一下就切
const EDGE_DAMP = 0.3;       // 到头时的阻尼
const ANIM_MS = 230;         // 松手后的滑动时长
const SAMPLE_MS = 100;       // 估速度只看最后这么久
// 「开头追上手指」：浏览器会吞掉按下后 touch slop 里的 touchmove，所以锁定那一刻页面其实已经落后手指 15–18px（页面位移从锁定点起算）。
// 一次性补上会"跳一下"，所以把这段落后量当成一个衰减项：显示位移 = 手指总位移 − 落后量 × exp(−t/CATCH_TAU_MS)，t 是锁定后的真实时间（rAF 里取 performance.now，
// 不依赖 touchmove 频率，手指停住时也继续补完）。落后量只衰减、不变号，所以手指反向也不会抖动或过冲；补完后严格 1:1。
const CATCH_TAU_MS = 100;    // 落后量的衰减时间常数：约 100ms 补掉 63%、300ms 基本补完——够快追上手指，又看不出是"拽过去"
const CATCH_MAX_PX = 3.5;    // 落后量每帧最多补这么多：保证任何一帧的位移变化 ≤ 手指这一帧的移动 + 3.5px（落后量特别大时拉长补的时间，不一次补）
const CATCH_EPS = 0.3;       // 落后量小于这个就直接清零，免得拖着一条看不见的尾巴一直占 rAF

/** 文字框 / 可编辑区：右侧面板里一大半是它们（人设描述、便签……），所以起手在里面不能一概不理，
 *  否则"翻到人设页后第二下拖不动"。触屏上在文字框里横着划本来不会干任何事（光标靠点、选字靠长按），除非下面几种情况（见 scrollersFrom / selectingInField） */
const FIELD_SEL = 'input, textarea, [contenteditable]:not([contenteditable="false"])';
/** 滑块：横着拖就是在调它，一律不触发 */
const SLIDER_SEL = 'input[type="range"]';
/** 拖动排序的把手（drag-sort.js）：按在它上面横竖怎么划都是在排序，不翻页；拖动进行中 <body> 带 .drag-sorting，也不翻页 */
const DRAG_HANDLE_SEL = '.drag-handle';
/** 横向可滚距离小于这么多（px）就不算"真的在横向滚动"（1~几 px 的溢出用户看不出来，也滚不动） */
const SCROLL_MIN = 8;

/**
 * 从 el 往上（到面板为止）找"用户真能看出来在横向滚动"的元素：
 *   · overflow-x 是 auto / scroll 且可滚距离 ≥ SCROLL_MIN（很宽的表格、代码块）；
 *   · 文字框 / 可编辑区自己的内容横向溢出 ≥ SCROLL_MIN（单行输入框里很长的字）。
 * 只收集，不在这里下结论：要不要让给它，等方向锁定那一刻看手指往哪边拖、它在那个方向上还能不能滚（canScrollToward）。
 */
function scrollersFrom(el, root) {
    const out = [];
    for (let n = el; n && n !== root && n.nodeType === 1; n = n.parentElement) {
        if (n.scrollWidth - n.clientWidth < SCROLL_MIN) continue;
        if (n.matches(FIELD_SEL)) { out.push(n); continue; }
        const ox = getComputedStyle(n).overflowX;
        if (ox === 'auto' || ox === 'scroll') out.push(n);
    }
    return out;
}

/** 手指往 dx 方向拖时，这个元素里的内容还能不能跟着滚（滚到头了就不能：这时继续拖就该翻页） */
function canScrollToward(el, dx) {
    const max = el.scrollWidth - el.clientWidth;
    return dx < 0 ? el.scrollLeft < max - 1 : el.scrollLeft > 1;
}

/** 文字框里正选着字（非空选区）：这一划是在拖选区的手柄 */
function selectingInField() {
    const a = document.activeElement;
    try { return !!a?.matches?.(FIELD_SEL) && a.selectionStart != null && a.selectionStart !== a.selectionEnd; } catch { return false; }
}

/**
 * @param {{renderTab?: (name: string) => boolean}} [opts]  renderTab：只画指定一页（shell.js renderInspectorTab，app.js 传进来；
 *   本模块不导入兄弟 ui 模块）。方向锁定成横向的那一刻用它把相邻页先画好，免得滑进来的是空白 / 旧内容。
 *   下面几项是给别处的抽屉用的（手机 Prepreset，2026-12-30），不给 = 右侧面板：
 *   root 抽屉、tabs 页签栏（按钮带 data-tab，对应的页 id 是 tab-<data-tab>）、panelClass 页的 class、
 *   media 只在这个断点下生效（null = 不看宽窄）、
 *   yields(起手元素, dx) 方向锁定那一刻问一次：这一划要不要让给它自己的横滑（行上滑出按钮）。
 *   isOpen 抽屉现在开着没有（必给）、onOpenChange(fn) 开合之后叫一声（右侧面板给 drawer.js 的 isDrawerOpen / onDrawerChange；预画和图层预热靠它，Prepreset 两样都不用，不给）。
 */
export function initDrawerSwipe({ renderTab, isFresh, onDrawn, root, tabs: tabBar, panelClass = 'tab', media = NARROW, yields, isOpen, onOpenChange }) {
    const inspector = root ?? document.querySelector('#inspector');
    const tabs = tabBar ?? document.querySelector('#tabs');
    if (!inspector || !tabs) return;
    const mq = media ? matchMedia(media) : { matches: true };
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    const isTouch = () => navigator.maxTouchPoints > 0 || 'ontouchstart' in window;
    /** 窄屏 + 触屏 + 抽屉开着：预画相邻页、图层预热才有意义 */
    const armed = () => mq.matches && isTouch() && isOpen();
    // s：这一划的状态。null = 不算数；phase = pending（还没判定方向）/ drag（横向拖动中）/ ignore（交还给纵向滚动）/ anim（松手后动画中）
    let s = null;
    let animating = false;
    let flushAnim = null;   // 松手后的滑动动画还在播时，指向"立刻收尾"的函数

    const btnsOf = () => [...tabs.querySelectorAll('button[data-tab]')];
    const curPanel = () => inspector.querySelector(`.${panelClass}.active`);

    const blocked = target => {
        if (!(target instanceof Element)) return true;
        if (tabs.contains(target)) return true;                 // 页签栏自己可能横向滚
        if (target.closest(SLIDER_SEL)) return true;
        if (target.closest(DRAG_HANDLE_SEL)) return true;       // 按在拖动排序的把手上：这一划是在排序（drag-sort.js）
        return false;
    };

    /** 清掉所有临时标记 / 内联样式（不碰 DOM 位置） */
    function cleanup() {
        inspector.removeAttribute('data-swipe-dragging');
        for (const el of inspector.querySelectorAll(`.${panelClass}`)) {
            el.removeAttribute('data-swipe-peer');
            el.style.transform = ''; el.style.transition = ''; el.style.top = '';
        }
    }

    // ── 相邻页预画（空闲时）──
    let preTimer = 0;
    const idle = fn => (typeof requestIdleCallback === 'function' ? requestIdleCallback(fn, { timeout: 600 }) : setTimeout(fn, 60));
    /** 每次空闲只画一页（块要小）；抽屉关着 / 非窄屏 / 非触屏不画；正在拖或动画中等一等再来 */
    function prerenderNeighbors() {
        preTimer = 0;
        if (!renderTab || !isFresh || !armed()) return;
        if (s || animating) { schedulePre(); return; }
        const btns = btnsOf();
        const i = btns.findIndex(b => b.classList.contains('active'));
        if (i < 0) return;
        const todo = [btns[i - 1], btns[i + 1]].filter(b => b && !isFresh(b.dataset.tab));
        if (!todo.length) return;
        try { renderTab(todo[0].dataset.tab); } catch (err) { console.warn('drawer-swipe: 预画相邻页失败', err); }
        if (todo.length > 1) schedulePre();
    }
    function schedulePre() {
        if (preTimer || !renderTab || !isFresh || !armed()) return;
        preTimer = 1;
        setTimeout(() => idle(prerenderNeighbors), 120);        // 去抖：连续重画只预画一次
    }
    /** 图层预热的开关 + 抽屉刚开 / 窄屏刚变时触发一次预画 */
    function syncArmed() {
        const on = armed();
        inspector.toggleAttribute('data-swipe-armed', on);
        if (on) schedulePre();
    }
    onDrawn?.(schedulePre);                                     // 当前页被 renderInspector 重画后（shell.js）
    onOpenChange?.(syncArmed);
    if (media) mq.addEventListener?.('change', syncArmed);
    syncArmed();

    // ── 位移写入：一帧最多写一次 ──
    function flushPlace() {
        if (!s) return;
        if (s.raf) { cancelAnimationFrame(s.raf); s.raf = 0; }
        if (s.phase === 'drag') place(shownNow());
    }

    /** 此刻该显示的位移 = 手指总位移 − 还没补上的落后量（减少动态效果时落后量不衰减，等于"从锁定点起算"） */
    function shownNow() {
        if (!reduce.matches) {
            const target = Math.abs(s.lockDx) * Math.exp(-(performance.now() - s.lockT) / CATCH_TAU_MS);
            let a = Math.max(target, Math.abs(s.lag) - CATCH_MAX_PX);   // 每帧最多补 CATCH_MAX_PX（同一帧内多次调用也只会再补一点，不会累积跳变）
            if (a < CATCH_EPS) a = 0;
            if (a < Math.abs(s.lag)) s.lag = s.lockDir * a;
        }
        return s.rawDx - s.lag;
    }

    /** 排一次 rAF：写一次位移；还有落后量没补完就接着排（手指停住不动也继续补） */
    function schedulePlace() {
        if (s.raf) return;
        s.raf = requestAnimationFrame(() => {
            if (!s) return;
            s.raf = 0;
            if (s.phase !== 'drag') return;
            place(shownNow());
            if (s.lag !== 0 && !reduce.matches) schedulePlace();
        });
    }

    /** 拖动中：按 disp（从锁定那一刻起算的位移）摆好当前页和相邻页（方向中途改了就换相邻页） */
    function place(disp) {
        const { cur, W, btns, i } = s;
        const dir = disp !== 0 ? Math.sign(disp) : s.lockDir;
        const nextBtn = btns[i + (dir < 0 ? 1 : -1)];
        const peerId = nextBtn ? `tab-${nextBtn.dataset.tab}` : null;
        if (s.peer?.id !== peerId) {
            s.peer?.removeAttribute('data-swipe-peer');
            if (s.peer) { s.peer.style.transform = ''; s.peer.style.top = ''; }
            s.peer = peerId ? document.getElementById(peerId) : null;
            // 相邻页平时已经在空闲时画好了；只有还没画过（刚改了数据、预画还没轮到）才在这里同步补画。
            // 画法只用现有数据，不发请求、不写存储；先画再显示，画失败也不影响拖动
            if (s.peer && renderTab && !(isFresh && isFresh(nextBtn.dataset.tab))) { try { renderTab(nextBtn.dataset.tab); } catch (err) { console.warn('drawer-swipe: 画相邻页失败', err); } }
            if (s.peer) { s.peer.style.top = s.top + 'px'; s.peer.setAttribute('data-swipe-peer', ''); }
        }
        s.btn = nextBtn || null;
        s.dir = dir;
        const shown = s.peer ? disp : disp * EDGE_DAMP;        // 到头：阻尼
        cur.style.transform = `translateX(${shown}px)`;
        if (s.peer) s.peer.style.transform = `translateX(${disp + (dir < 0 ? W : -W)}px)`;
        s.disp = disp;
    }

    /** 松手：commit = 滑到相邻页后点页签按钮；否则弹回 */
    function release(commit) {
        flushPlace();                                           // 还没写出去的最后一次位移先落下
        const { cur, peer, W, btn } = s;
        const dx = s.dir;                                       // 只用方向（-1 往左 / 1 往右）
        const go = commit && btn;
        endStroke(); s = null;
        const finish = () => {
            if (!animating) return;
            animating = false;
            cleanup();
            if (go) btn.click();                                // 和手点页签同一条路
        };
        animating = true;
        const curEnd = go ? (dx < 0 ? -W : W) : 0;
        const peerEnd = go ? 0 : (dx < 0 ? W : -W);
        if (reduce.matches) {                                   // 减少动态效果：不做过渡，直接收尾
            finish();
            return;
        }
        const tr = `transform ${ANIM_MS}ms ease-out`;
        cur.style.transition = tr;
        cur.style.transform = `translateX(${curEnd}px)`;
        if (peer) { peer.style.transition = tr; peer.style.transform = `translateX(${peerEnd}px)`; }
        let done = false;
        const once = () => { if (done) return; done = true; flushAnim = null; cur.removeEventListener('transitionend', onEnd); finish(); };
        flushAnim = once;                                       // 动画中又按下手指：马上收尾（见 touchstart），不让这一划落空
        const onEnd = e => { if (e.target === cur && e.propertyName === 'transform') once(); };
        cur.addEventListener('transitionend', onEnd);
        setTimeout(once, ANIM_MS + 120);                        // 兜底：没位移 / 被打断时 transitionend 不会来
    }

    inspector.addEventListener('touchstart', e => {
        endStroke(); s = null;
        // 松手后的滑动动画还在播（只有 ~0.23 秒）时又按下：直接把上一次收尾（该切的页马上切好、清掉临时样式），这一划当成新的一划，
        // 不能忽略它——否则这一划没人接管，浏览器会拿去做横向过度滚动（整页跟着手指平移）
        if (animating) flushAnim?.();
        if (!mq.matches || !isOpen()) return;
        if (e.touches.length !== 1) return;                     // 多指（捏合等）不算
        if (blocked(e.target)) return;
        const cur = curPanel();
        const btns = btnsOf();
        const i = btns.findIndex(b => b.classList.contains('active'));
        if (!cur || i < 0) return;
        const t = e.touches[0];
        // 宽度和相邻页要对齐的 top 在按下时读一次缓存；touchmove 里不再读布局
        s = { phase: 'pending', target: e.target, x: t.clientX, y: t.clientY, cur, btns, i, W: cur.clientWidth || inspector.clientWidth, top: cur.offsetTop,
              peer: null, btn: null, dir: 0, lockDir: 0, lockDx: 0, lockT: 0, lag: 0, rawDx: 0, disp: 0, raf: 0, samples: [],
              scrollers: scrollersFrom(e.target, inspector) };   // 起手位置往上"真在横向滚动"的元素，方向锁定时再看让不让
        // 触摸事件永远发给起手的那个元素：这一划中途它所在的页被重画（定时重画、切页补画……）而脱离文档后，
        // 后续的 touchmove / touchend 不再冒泡到 #inspector。所以同时挂一份在起手元素上，这一划结束再摘掉
        const tg = e.target;
        if (tg !== inspector && tg instanceof Element) {
            tg.addEventListener('touchmove', onMove, { passive: true });
            tg.addEventListener('touchend', onEnd, { passive: true });
            tg.addEventListener('touchcancel', onCancel, { passive: true });
            s.detach = () => { tg.removeEventListener('touchmove', onMove); tg.removeEventListener('touchend', onEnd); tg.removeEventListener('touchcancel', onCancel); };
        }
    }, { passive: true });

    // 同一个事件可能经过两处监听（#inspector 上一份、起手元素上一份）：只处理一次
    const seen = new WeakSet();
    const once1 = e => { if (seen.has(e)) return false; seen.add(e); return true; };
    const endStroke = () => { s?.detach?.(); };

    // passive：不 preventDefault（横向的手势由 css touch-action: pan-y 挡在浏览器之外，见文件头）
    const onMove = e => {
        if (!once1(e)) return;
        if (!s || s.phase === 'ignore' || s.phase === 'anim') return;
        if (e.touches.length !== 1) { // 中途来了第二根手指：收尾
            if (s.phase === 'drag') release(false); else { endStroke(); s = null; }
            return;
        }
        const t = e.touches[0];
        const dx = t.clientX - s.x, dy = t.clientY - s.y;
        if (s.phase === 'pending') {
            if (Math.max(Math.abs(dx), Math.abs(dy)) < LOCK_PX) return;
            if (Math.abs(dx) < Math.abs(dy) * RATIO) { s.phase = 'ignore'; return; }   // 纵向为主（或不够横）：交还给纵向滚动
            if (document.querySelector('.bk-overlay')) { s.phase = 'ignore'; return; }  // 页内弹框开着
            if (document.body.classList.contains('drag-sorting')) { s.phase = 'ignore'; return; }  // 正在拖动排序
            if (String(getSelection?.() ?? '').trim() || selectingInField()) { s.phase = 'ignore'; return; }  // 正在选字：这一划是调选区
            // 起手位置往上有真在横向滚动的元素、而且它在手指这个方向上还没滚到头：这一划让给它；滚到头了继续拖就是翻页
            if (s.scrollers.some(el => canScrollToward(el, dx))) { s.phase = 'ignore'; return; }
            if (yields?.(s.target, dx)) { s.phase = 'ignore'; return; }
            s.phase = 'drag';
            s.lockDx = dx; s.lockDir = Math.sign(dx);           // 锁定时页面位移为 0（落后量 = dx），之后落后量按时间衰减到 0，不会一下子跳到 dx
            s.lag = dx; s.lockT = performance.now();
            inspector.setAttribute('data-swipe-dragging', '');
        }
        const now = performance.now();
        s.samples.push({ x: t.clientX, t: now });
        while (s.samples.length > 2 && now - s.samples[0].t > SAMPLE_MS) s.samples.shift();
        s.rawDx = dx;                                           // 手指实际走的总距离（松手判断用）
        schedulePlace();
    };

    const onCancel = e => {
        if (!once1(e)) return;
        if (s?.phase === 'drag') release(false); else { endStroke(); s = null; }
    };

    const onEnd = e => {
        if (!once1(e)) return;
        if (!s) return;
        if (s.phase !== 'drag') { endStroke(); s = null; return; }
        let v = 0;                                              // 最后一小段的速度（px/ms，带符号）
        // 补一个"松手这一刻"的采样：手指停住不动再抬起时，速度应当算成 0，而不是沿用停住之前最后一次移动的速度
        const nowT = performance.now();
        s.samples.push({ x: s.samples.length ? s.samples[s.samples.length - 1].x : s.x, t: nowT });
        while (s.samples.length > 2 && nowT - s.samples[0].t > SAMPLE_MS) s.samples.shift();
        const a = s.samples[0], b = s.samples[s.samples.length - 1];
        if (a && b && b.t > a.t) v = (b.x - a.x) / (b.t - a.t);
        flushPlace();                                           // 方向（相邻页）按最后一次位移定
        const dx = s.rawDx, dir = s.dir;
        const far = Math.abs(dx) >= s.W * COMMIT_FRAC && Math.sign(dx) === dir;
        const fling = Math.abs(dx) >= FLING_MIN && Math.abs(v) >= FLING_V && Math.sign(v) === dir && Math.sign(dx) === dir;
        release(far || fling);
    };

    inspector.addEventListener('touchmove', onMove, { passive: true });
    inspector.addEventListener('touchcancel', onCancel, { passive: true });
    inspector.addEventListener('touchend', onEnd, { passive: true });
}
