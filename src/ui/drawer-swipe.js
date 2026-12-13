// 窄屏抽屉里左右滑动切换右侧面板的页签（记忆 / 人设 / 预设 / 世界书 / 正则 / 拼装）。
// 手指横着拖的时候，当前页跟着手指走、相邻那一页从旁边一起滑进来（像相册 / 微信页签）；
// 松手后拖过约 1/3 宽度（或一次快速甩动）就顺滑滑到相邻页，否则弹回。到头（第一页往右、最后一页往左）带阻尼拖一小段再弹回，不切换、不关抽屉。
//
// 为什么「最终切换」仍然是点页签按钮：和用手点页签走完全同一条路（app.js 的 #tabs 处理器 + drawer.js 的兜底），
// 这里不另写一套切换逻辑，也不 pushState、不碰后退层栈。拖动期间只是视觉：
//   · 不挪任何面板的 DOM 位置（面板里可能有 iframe，挪 DOM 会重载），只加临时 class + 内联 transform / transition；
//   · 相邻面板临时显示出来（.swipe-peer，绝对定位叠在当前页旁边，见 style.css），两个面板一起 translateX；
//   · 松手后 transition 滑到位，transitionend（外加超时兜底）之后清掉所有临时 class / 内联样式，再 click()。
// 相邻页的内容：右侧面板平时只画当前页（shell.js renderInspector），所以方向锁定成横向的那一刻用 renderTab 回调把相邻页现画一遍，
//   滑进来的就是最新内容（「拼装」页只拿现成的结果重画，不重拼）；松手切过去后照常再画一次。
//
// 方向锁定（touchstart 是 passive，touchmove 不是：要在横向拖动时 preventDefault 挡掉纵向滚动）：
//   · 按下后位移够 10px 才判定一次：横向 ≥ 纵向 1.5 倍 → 锁定横向拖动，此后 preventDefault；否则 → 这一划交还给纵向滚动，不再管。
//   · 判定前不 preventDefault，所以纵向滚动手感不受影响。
// 这些情况不触发（起点在输入控件里、起点在自己能横向滚动的元素里、起点在页签栏、锁定时有文字选区、页内弹框开着、多指、非窄屏、抽屉没开）：
//   各自都是「用户这一划本来是干别的的」。
// 动画进行中再按下手指：直接忽略这一划（动画只有 ~0.2 秒）。
// 本模块只用 DOM，不导入任何兄弟 ui 模块，不涉及循环依赖。

const NARROW = '(max-width: 900px)';   // 必须和 drawer.js、style.css 里抽屉块的断点一致
const LOCK_PX = 10;          // 位移够这么多才判定方向
const RATIO = 1.5;           // 横向至少是纵向的几倍才算横向拖动
const COMMIT_FRAC = 1 / 3;   // 拖过面板宽度的这一份，松手就切
const FLING_V = 0.5;         // 甩动速度（px/ms）
const FLING_MIN = 40;        // 甩动至少要拖这么远（px），免得手抖一下就切
const EDGE_DAMP = 0.3;       // 到头时的阻尼
const ANIM_MS = 230;         // 松手后的滑动时长
const SAMPLE_MS = 100;       // 估速度只看最后这么久

/** 起点本身就是在输入 / 拖动的控件：文字框、下拉、滑块、可编辑区 */
const INPUT_SEL = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** 从 el 往上（到面板为止）有没有一个自己能横向滚动的元素 */
function inHorizontalScroller(el, root) {
    for (let n = el; n && n !== root && n.nodeType === 1; n = n.parentElement) {
        if (n.scrollWidth <= n.clientWidth) continue;
        const ox = getComputedStyle(n).overflowX;
        if (ox === 'auto' || ox === 'scroll') return true;
    }
    return false;
}

/**
 * @param {{renderTab?: (name: string) => boolean}} [opts]  renderTab：只画指定一页（shell.js renderInspectorTab，app.js 传进来；
 *   本模块不导入兄弟 ui 模块）。方向锁定成横向的那一刻用它把相邻页先画好，免得滑进来的是空白 / 旧内容。
 */
export function initDrawerSwipe({ renderTab } = {}) {
    const inspector = document.querySelector('#inspector');
    const tabs = document.querySelector('#tabs');
    if (!inspector || !tabs) return;
    const mq = matchMedia(NARROW);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    // s：这一划的状态。null = 不算数；phase = pending（还没判定方向）/ drag（横向拖动中）/ ignore（交还给纵向滚动）/ anim（松手后动画中）
    let s = null;
    let animating = false;

    const btnsOf = () => [...tabs.querySelectorAll('button[data-tab]')];
    const curPanel = () => inspector.querySelector('.tab.active');

    const blocked = target => {
        if (!(target instanceof Element)) return true;
        if (tabs.contains(target)) return true;                 // 页签栏自己可能横向滚
        if (target.closest(INPUT_SEL)) return true;
        if (inHorizontalScroller(target, inspector)) return true;
        return false;
    };

    /** 清掉所有临时 class / 内联样式（不碰 DOM 位置） */
    function cleanup() {
        inspector.classList.remove('swipe-dragging');
        for (const el of inspector.querySelectorAll('.tab')) {
            el.classList.remove('swipe-peer');
            el.style.transform = ''; el.style.transition = ''; el.style.top = '';
        }
    }

    /** 拖动中：按 dx 摆好当前页和相邻页（方向中途改了就换相邻页） */
    function place(dx) {
        const { cur, W, btns, i } = s;
        const nextBtn = btns[i + (dx < 0 ? 1 : -1)];
        const peerId = nextBtn ? `tab-${nextBtn.dataset.tab}` : null;
        if (s.peer?.id !== peerId) {
            s.peer?.classList.remove('swipe-peer');
            if (s.peer) { s.peer.style.transform = ''; s.peer.style.top = ''; }
            s.peer = peerId ? document.getElementById(peerId) : null;
            // 相邻页先画好（每次拖动、每次换相邻页都画，保证是最新的；画法只用现有数据，不发请求、不写存储）；先画再显示，画失败也不影响拖动
            if (s.peer && renderTab) { try { renderTab(nextBtn.dataset.tab); } catch (err) { console.warn('drawer-swipe: 画相邻页失败', err); } }
            if (s.peer) { s.peer.style.top = cur.offsetTop + 'px'; s.peer.classList.add('swipe-peer'); }
        }
        s.btn = nextBtn || null;
        const shown = s.peer ? dx : dx * EDGE_DAMP;            // 到头：阻尼
        cur.style.transform = `translateX(${shown}px)`;
        if (s.peer) s.peer.style.transform = `translateX(${dx + (dx < 0 ? W : -W)}px)`;
        s.dx = dx;
    }

    /** 松手：commit = 滑到相邻页后点页签按钮；否则弹回 */
    function release(commit) {
        const { cur, peer, W, dx, btn } = s;
        const go = commit && btn;
        s = null;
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
        const once = () => { if (done) return; done = true; cur.removeEventListener('transitionend', onEnd); finish(); };
        const onEnd = e => { if (e.target === cur && e.propertyName === 'transform') once(); };
        cur.addEventListener('transitionend', onEnd);
        setTimeout(once, ANIM_MS + 120);                        // 兜底：没位移 / 被打断时 transitionend 不会来
    }

    inspector.addEventListener('touchstart', e => {
        s = null;
        if (animating) return;                                  // 动画进行中：忽略这一划
        if (!mq.matches || !document.body.classList.contains('drawer-open')) return;
        if (e.touches.length !== 1) return;                     // 多指（捏合等）不算
        if (blocked(e.target)) return;
        const cur = curPanel();
        const btns = btnsOf();
        const i = btns.findIndex(b => b.classList.contains('active'));
        if (!cur || i < 0) return;
        const t = e.touches[0];
        s = { phase: 'pending', x: t.clientX, y: t.clientY, cur, btns, i, W: cur.clientWidth || inspector.clientWidth, peer: null, btn: null, dx: 0, samples: [] };
    }, { passive: true });

    // 非 passive：横向锁定之后要 preventDefault 挡掉纵向滚动；锁定之前（pending）和 ignore 一律不挡
    inspector.addEventListener('touchmove', e => {
        if (!s || s.phase === 'ignore' || s.phase === 'anim') return;
        if (e.touches.length !== 1) { // 中途来了第二根手指：收尾
            if (s.phase === 'drag') release(false); else s = null;
            return;
        }
        const t = e.touches[0];
        const dx = t.clientX - s.x, dy = t.clientY - s.y;
        if (s.phase === 'pending') {
            if (Math.max(Math.abs(dx), Math.abs(dy)) < LOCK_PX) return;
            if (Math.abs(dx) < Math.abs(dy) * RATIO) { s.phase = 'ignore'; return; }   // 纵向为主（或不够横）：交还给纵向滚动
            if (document.querySelector('.bk-overlay')) { s.phase = 'ignore'; return; }  // 页内弹框开着
            if (String(getSelection?.() ?? '').trim()) { s.phase = 'ignore'; return; }  // 正在选字：这一划是调选区
            s.phase = 'drag';
            inspector.classList.add('swipe-dragging');
        }
        if (e.cancelable) e.preventDefault();
        const now = performance.now();
        s.samples.push({ x: t.clientX, t: now });
        while (s.samples.length > 2 && now - s.samples[0].t > SAMPLE_MS) s.samples.shift();
        place(dx);
    }, { passive: false });

    inspector.addEventListener('touchcancel', () => {
        if (s?.phase === 'drag') release(false); else s = null;
    }, { passive: true });

    inspector.addEventListener('touchend', e => {
        if (!s) return;
        if (s.phase !== 'drag') { s = null; return; }
        let v = 0;                                              // 最后一小段的速度（px/ms，带符号）
        // 补一个"松手这一刻"的采样：手指停住不动再抬起时，速度应当算成 0，而不是沿用停住之前最后一次移动的速度
        const nowT = performance.now();
        s.samples.push({ x: s.samples.length ? s.samples[s.samples.length - 1].x : s.x, t: nowT });
        while (s.samples.length > 2 && nowT - s.samples[0].t > SAMPLE_MS) s.samples.shift();
        const a = s.samples[0], b = s.samples[s.samples.length - 1];
        if (a && b && b.t > a.t) v = (b.x - a.x) / (b.t - a.t);
        const dx = s.dx;
        const far = Math.abs(dx) >= s.W * COMMIT_FRAC;
        const fling = Math.abs(dx) >= FLING_MIN && Math.abs(v) >= FLING_V && Math.sign(v) === Math.sign(dx);
        release(far || fling);
    }, { passive: true });
}
