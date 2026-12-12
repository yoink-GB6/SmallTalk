// 窄屏抽屉里左右滑动切换右侧面板的页签（记忆 / 人设 / 预设 / 世界书 / 正则 / 拼装）。
// 往左滑 = 下一个页签，往右滑 = 上一个；到头什么也不做（不循环，往右滑到第一个也不关抽屉）。
// 切换就是点一下页签按钮：和用手点页签走完全同一条路（app.js 的 #tabs 处理器 + drawer.js 的兜底），这里不另写一套，也不 pushState、不碰后退层栈。
//
// 判定（touchstart / touchend 都是 passive，不挡纵向滚动）：
//   · 只认触屏的单指（用 touch 事件，鼠标拖动本来就不会触发）；抽屉开着、窄屏（≤ 900px，和 drawer.js 同一个断点）才生效；
//   · 横向位移 ≥ 60px，且横向 ≥ 纵向的 2 倍，按下到抬起 ≤ 600ms。
// 这些情况不触发（起点在输入控件里、起点在自己能横向滚动的元素里、起点在页签栏、松手时有文字选区、页内弹框开着）：
//   各自都是「用户这一划本来是干别的的」。
// 本模块只用 DOM，不导入任何兄弟 ui 模块，不涉及循环依赖。

const NARROW = '(max-width: 900px)';   // 必须和 drawer.js、style.css 里抽屉块的断点一致
const MIN_DX = 60;       // 最小横向位移（px）
const RATIO = 2;         // 横向至少是纵向的几倍
const MAX_MS = 600;      // 按下到抬起最长多久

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

export function initDrawerSwipe() {
    const inspector = document.querySelector('#inspector');
    const tabs = document.querySelector('#tabs');
    if (!inspector || !tabs) return;
    const mq = matchMedia(NARROW);
    let start = null;   // {x, y, t}；null = 这一划不算数

    const blocked = target => {
        if (!(target instanceof Element)) return true;
        if (tabs.contains(target)) return true;                 // 页签栏自己可能横向滚
        if (target.closest(INPUT_SEL)) return true;
        if (inHorizontalScroller(target, inspector)) return true;
        return false;
    };

    inspector.addEventListener('touchstart', e => {
        start = null;
        if (!mq.matches || !document.body.classList.contains('drawer-open')) return;
        if (e.touches.length !== 1) return;                     // 多指（捏合等）不算
        if (blocked(e.target)) return;
        const t = e.touches[0];
        start = { x: t.clientX, y: t.clientY, t: performance.now() };
    }, { passive: true });

    inspector.addEventListener('touchcancel', () => { start = null; }, { passive: true });

    inspector.addEventListener('touchend', e => {
        const s = start; start = null;
        if (!s || !e.changedTouches.length) return;
        if (!mq.matches || !document.body.classList.contains('drawer-open')) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - s.x, dy = t.clientY - s.y;
        if (Math.abs(dx) < MIN_DX || Math.abs(dx) < Math.abs(dy) * RATIO) return;
        if (performance.now() - s.t > MAX_MS) return;
        if (document.querySelector('.bk-overlay')) return;      // 页内弹框开着
        if (String(getSelection?.() ?? '').trim()) return;      // 正在选字：这一划是调选区
        const btns = [...tabs.querySelectorAll('button[data-tab]')];
        const i = btns.findIndex(b => b.classList.contains('active'));
        const next = btns[i + (dx < 0 ? 1 : -1)];
        if (i < 0 || !next) return;                             // 到头：什么都不做
        next.click();
    }, { passive: true });
}
