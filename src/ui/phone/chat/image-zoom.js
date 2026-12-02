// 朋友圈「看大图」层的手势：缩放、平移、点一下关。纯手写，用 Pointer Events（鼠标、触屏、笔一套代码），不引库。
//
// 用法：attachImageZoom(viewer, img, { onClose })
//   viewer = 盖满的黑色层（图片在里面用 CSS 居中、contain 显示）；img = 里面那张图；onClose = 该关了的回调。
//   返回 { reset }：每次打开 / 关闭层时调一下，把缩放和位置回到「居中、适应屏幕」，并撤掉还没触发的"单击关闭"。
//
// 画法：只改 img 的 transform（translate + scale，原点在图片自己的中心）。图片布局上的大小和位置不变，
//   所以"居中、contain"全靠 CSS，缩放只是在它上面叠一层，缩回 1 倍、平移归零就一定回到居中。
//
// 手势规则：
//   - 缩放范围 1–5 倍。触屏：双指捏合（以两指中点为中心，同时跟着中点平移）；电脑：滚轮（以指针位置为中心）。
//   - 平移：放大之后单指 / 鼠标按住拖动。有边界：图片比层大的那一边最多拖到图片边缘贴住层边缘，
//     比层小的那一边不能动，所以永远不会把图拖出可视区。
//   - 双击（双触）：在「适应屏幕」和 2.5 倍之间切换，以点的位置为中心。
//   - 点一下关闭：一次"没有移动"的抬手才算点击。判定 = 全程只有一个指针、位移不超过 TAP_SLOP(8px)、没发生过捏合、是主键。
//     拖动 / 捏合结束时的抬手不满足这几条，所以不会误关。
//   - 双击和单击的冲突：第一下点完不立刻关，等 DOUBLE_MS(250ms)；这段时间里来了第二下 = 双击缩放，没来 = 关闭。
//     代价是单击关闭有 0.25 秒延迟（和手机上的"双击缩放"通用做法一样）。
//   - 浏览器自己合成的 click 事件一律忽略（真实的鼠标 / 触摸 click 的 detail ≥ 1，会和上面的指针判定重复）；
//     只认 detail === 0 的 click（键盘回车、代码里 .click()，比如手机壳的"后退键"关层就是对这一层 .click()）= 立刻关。
//   - 页面本身的缩放 / 滚动手势靠 CSS 的 touch-action: none 关掉（phone.css），否则整页会跟着缩放。

const MIN_SCALE = 1, MAX_SCALE = 5, DOUBLE_SCALE = 2.5;
const TAP_SLOP = 8, DOUBLE_MS = 250;

export function attachImageZoom(viewer, img, { onClose }) {
    let s = 1, x = 0, y = 0;              // 缩放、平移（相对"居中"的位置，单位 px）
    const ptrs = new Map();               // pointerId → {x, y}（屏幕坐标）
    let moved = false, multi = false;     // 本轮手势（从第一个指针按下到全部抬起）里有没有明显移动 / 有没有出现过第二个指针
    let downPt = null;                    // 单指按下的位置，用来算位移
    let pinch = null;                     // 捏合起点：{dist, s}，只在两个指针都在时有
    let lastTap = 0, closeTimer = 0;

    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

    /** 以层中心为原点的坐标（transform 的原点就在图片中心 ≈ 层中心） */
    function local(px, py) {
        const r = viewer.getBoundingClientRect();
        return { x: px - (r.left + r.width / 2), y: py - (r.top + r.height / 2) };
    }
    /** 平移的边界：图片放大后比层大多少，就能拖多少的一半 */
    function limit() {
        const vw = viewer.clientWidth, vh = viewer.clientHeight;
        return { x: Math.max(0, (img.offsetWidth * s - vw) / 2), y: Math.max(0, (img.offsetHeight * s - vh) / 2) };
    }
    function apply() {
        if (s <= MIN_SCALE + 1e-3) { s = 1; x = 0; y = 0; }   // 缩回 1 倍 = 回到居中
        else { const l = limit(); x = clamp(x, -l.x, l.x); y = clamp(y, -l.y, l.y); }
        img.style.transform = s === 1 && !x && !y ? '' : `translate(${x}px, ${y}px) scale(${s})`;
        viewer.dataset.zoomed = s > 1 ? '1' : '';
        img.dataset.scale = String(+s.toFixed(3));   // 给测试看
    }
    /** 缩放到 ns，让 (fx, fy)（相对层中心）那一点在屏幕上不动 */
    function zoomAt(ns, fx, fy) {
        ns = clamp(ns, MIN_SCALE, MAX_SCALE);
        const k = ns / s;
        x = fx - (fx - x) * k;
        y = fy - (fy - y) * k;
        s = ns;
        apply();
    }

    function reset() {
        clearTimeout(closeTimer); closeTimer = 0; lastTap = 0;
        ptrs.clear(); pinch = null; downPt = null; moved = multi = false;
        s = 1; x = 0; y = 0;
        apply();
    }

    function pinchStart() {
        const [a, b] = [...ptrs.values()];
        pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, s };
    }

    viewer.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        try { viewer.setPointerCapture(e.pointerId); } catch { /* 合成事件没有活动指针，忽略 */ }
        if (ptrs.size === 0) { moved = multi = false; downPt = { x: e.clientX, y: e.clientY }; }
        ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (ptrs.size === 2) { multi = true; pinchStart(); }
    });

    viewer.addEventListener('pointermove', e => {
        const p = ptrs.get(e.pointerId);
        if (!p) return;
        const dx = e.clientX - p.x, dy = e.clientY - p.y;
        if (ptrs.size >= 2 && pinch) {
            const other = [...ptrs.entries()].find(([id]) => id !== e.pointerId)[1];
            const mid0 = { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 };
            p.x = e.clientX; p.y = e.clientY;
            const mid1 = { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 };
            const dist = Math.hypot(p.x - other.x, p.y - other.y) || 1;
            // 先跟着两指中点平移，再以新的中点为中心缩放到 起点缩放 × 当前指距比
            x += mid1.x - mid0.x; y += mid1.y - mid0.y;
            const f = local(mid1.x, mid1.y);
            zoomAt(pinch.s * dist / pinch.dist, f.x, f.y);
            moved = true;
            return;
        }
        p.x = e.clientX; p.y = e.clientY;
        if (!moved && downPt && Math.hypot(e.clientX - downPt.x, e.clientY - downPt.y) > TAP_SLOP) moved = true;
        if (moved && s > 1) { x += dx; y += dy; apply(); }
    });

    function up(e, cancelled) {
        if (!ptrs.delete(e.pointerId)) return;
        if (ptrs.size === 1) {   // 捏合松开一指：剩下那只手指接着拖，不要跳；它的抬手不算点击（multi 已置位）
            pinch = null;
            return;
        }
        if (ptrs.size > 0) return;
        pinch = null;
        const tap = !cancelled && !moved && !multi && e.button <= 0;
        if (!tap) return;
        const now = performance.now();
        if (closeTimer && now - lastTap < DOUBLE_MS) {          // 第二下：双击缩放，撤掉待关闭
            clearTimeout(closeTimer); closeTimer = 0; lastTap = 0;
            const f = local(e.clientX, e.clientY);
            if (s > 1) { s = 1; apply(); } else zoomAt(DOUBLE_SCALE, f.x, f.y);
            return;
        }
        lastTap = now;
        closeTimer = setTimeout(() => { closeTimer = 0; lastTap = 0; onClose(); }, DOUBLE_MS);
    }
    viewer.addEventListener('pointerup', e => up(e, false));
    viewer.addEventListener('pointercancel', e => up(e, true));

    viewer.addEventListener('wheel', e => {
        e.preventDefault();
        const f = local(e.clientX, e.clientY);
        const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        zoomAt(s * Math.exp(-dy * 0.0015), f.x, f.y);
    }, { passive: false });

    // 只认"不是真实指针产生的" click（detail 0）：立刻关。真实点击由上面的指针判定管。
    viewer.addEventListener('click', e => { if (e.detail === 0) { reset(); onClose(); } });

    return { reset };
}
