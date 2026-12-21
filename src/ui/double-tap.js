// 双击识别（触屏上连点两下）。叶子模块：不导入任何兄弟 ui 模块，谁都能放心用。
// 以前在 phone/chat/me.js（网名 / 签名）里有一份、phone/ideas/ideas-dialogs.js（预览里临时改；Ideas 2026-12-22 已删除）里内联了一份没修键盘闪退的，2026-12-07 收成这一份。
//
// 为什么不只听 dblclick：iPhone 的 Safari 上双击常被当成缩放、不一定派发 dblclick，
// 所以自己用两次抬起的间隔判断；原生 dblclick 也留着（电脑上、以及手机浏览器真的派发时）——fn 自己要防重入（两条路都可能触发）。
// 被绑的元素在 CSS 里最好有 touch-action: manipulation，免得双击变成缩放。

/** 两次抬手最多隔多久算双击（毫秒） */
const GAP_MS = 350;

/**
 * @param {HTMLElement} target
 * @param {() => void} fn
 * @param {{maxMove?: number}} [o]   maxMove：两次抬手最多相距多少像素（不给 = 不限）
 */
export function onDoubleTap(target, fn, { maxMove = Infinity } = {}) {
    // 2026-12-02 修的「安卓上双击改签名 / 网名，键盘闪一下就没了」（经常但不是每次；实测复现）：
    //   在第二下的 pointerup 里把那行字换成输入框并 focus()；可触屏上 pointerup 之后浏览器还会补发一串兼容的鼠标事件
    //   （mousedown / mouseup / click），落在点按的位置。输入框比原来那行字矮时，点在上下沿的 mousedown 就落在输入框外面，
    //   它的默认动作把焦点挪到 body → 输入框失焦 →（失焦即保存 / 键盘收回）。
    //   现在：触屏 / 笔的双击触发后，紧接着来的那一下 mousedown（1 秒内）preventDefault()——它的默认动作（挪焦点）就不发生了。
    //   不靠 touchend.preventDefault：有的环境只派发指针事件、不派发 touch 事件；mousedown 这条路两种都管。
    let last = null;
    target.addEventListener('pointerup', e => {
        if (e.pointerType === 'mouse') return;   // 鼠标靠下面的 dblclick
        const now = { t: Date.now(), x: e.clientX, y: e.clientY };
        const hit = last && now.t - last.t < GAP_MS && Math.hypot(now.x - last.x, now.y - last.y) < maxMove;
        if (!hit) { last = now; return; }
        last = null;
        const eat = ev => { ev.preventDefault(); off(); };
        const off = () => { clearTimeout(timer); document.removeEventListener('mousedown', eat, true); };
        const timer = setTimeout(off, 1000);
        document.addEventListener('mousedown', eat, true);
        fn();
    });
    target.addEventListener('dblclick', () => fn());
}
