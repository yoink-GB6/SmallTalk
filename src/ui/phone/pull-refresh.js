// 下拉刷新（手机应用共用；2026-12-09 从 Ideas 抽出来给 Feedback 一起用，每个应用各用一份状态、同一套手感。Ideas 2026-12-22 已删除，现在只有 Feedback 在用）。
// 触屏：列表在最顶（scrollTop 为 0）时手指继续往下拉 → 出提示，拉过一段距离松手 = 做一次刷新。只在一开始就在顶部、并且是向下拉时才接管
// （touchmove 里 preventDefault 挡住浏览器自己的下拉刷新 / 回弹），往上滑、没在顶部、被挡住（blocked）、多指都不管；
// 点按和长按不受影响（没有移动 / 移动不到 8px 就不算拉）。调用方要给滚动容器加 overscroll-behavior-y: contain（phone.css）。
// 桌面：在顶部继续往上滚滚轮，累计到阈值也触发一次（滚轮没有「松手」，所以不接管滚动，只是计量）。
// 提示条状态 data-state：hidden / pull（下拉中）/ ready（松手就刷新）/ sync（刷新中）。提示条自己由调用方建（class 'badge dim ph-ptr'）并挂进 .ph-view。
import { haptic } from '../haptics.js';   // 叶子模块：拉到位震一下

export const PULL_AT = 56;         // 提示条最多跟着下来这么远（滚轮那条路也按它换算）
export const PULL_DIST = 70;        // 手指实际向下移动这么多（px）才算拉够；提示条跟着走 0.6 倍
export const DEAD = 8;              // 死区：移动不到这么多不画提示条、松手也不触发
export const WHEEL_AT = 140;        // 滚轮累计这么多（deltaY 之和）触发

/** 画提示条。state = hidden / pull / ready / sync；dy = 提示条跟着下来的距离；syncText = 刷新中那行字 */
export function setPtr(ptr, state, dy = 0, syncText = '同步中……') {
    if (!ptr) return;
    ptr.dataset.state = state;
    ptr.hidden = state === 'hidden';
    if (state === 'hidden') { ptr.style.transform = ''; return; }
    ptr.textContent = state === 'sync' ? syncText : state === 'ready' ? '松开刷新' : '下拉刷新';
    const off = state === 'sync' ? 8 : Math.max(0, Math.min(dy, PULL_AT + 12));
    ptr.style.transform = `translate(-50%, ${off}px)`;
}

/**
 * 给滚动容器 sc 接上下拉刷新。opts：
 *   ptr        提示条节点
 *   blocked()  true = 现在不接管（如抽屉开着）
 *   busy()     true = 刷新正在进行（只管滚轮不再累计；触屏照样能拉，pull() 自己复用正在进行的那一次）
 *   pulling()  true = 这一次是用户拉出来的刷新（刷新中提示条别被「收起」抹掉）
 *   pull()     拉够了：由调用方去做刷新（并自己把提示条切到 sync）
 *   syncText   （给 setPtr 用，这里只是转一下）
 */
export function bindPullRefresh(sc, { ptr, blocked = () => false, busy = () => false, pulling = () => false, pull, syncText }) {
    if (!sc) return;
    const set = (state, dy) => setPtr(ptr, state, dy, syncText);
    // t = {x0, y0, claimed, dy, on}。claimed = 这一下手势我们接管了（已 preventDefault）；on = 拉过了 DEAD 死区，才画提示条 / 才算拉。
    // 【为什么第一下 touchmove 就接管】真机（安卓 Chrome）上，浏览器在最初几个像素里就会把手势当普通滚动 / 它自己的下拉刷新接走，
    // 之后 touchmove 不可取消、甚至直接 touchcancel，这次下拉就作废了（用户反馈「要试好几次」）。所以起手在顶部、第一下是向下就立刻 preventDefault；
    // 死区只管「算不算拉」，不管「接不接管」：没移动或移动很小就松手，既不触发刷新，也没动过 click（点按复制、长按预览不受影响）。
    // 起手条件 scrollTop < 1（高分屏会停在 0.5 这种小数）；忙着（busy）时也照样能拉，松手时 pull() 自己去复用正在进行的那一次。
    let t = null;
    sc.addEventListener('touchstart', e => {
        t = (e.touches.length === 1 && sc.scrollTop < 1 && !blocked()) ? { x0: e.touches[0].clientX, y0: e.touches[0].clientY, claimed: false, dy: 0, on: false } : null;
    }, { passive: true });
    sc.addEventListener('touchmove', e => {
        if (!t) return;
        if (e.touches.length !== 1 || sc.scrollTop >= 1) { if (t.on) set('hidden'); t = null; return; }
        const dx = e.touches[0].clientX - t.x0, dy = e.touches[0].clientY - t.y0;
        if (!t.claimed) {
            if (dy === 0 && dx === 0) return;
            if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) { t = null; return; }   // 第一下向上 / 横着滑：放手让浏览器滚
            t.claimed = true;
        }
        if (e.cancelable) e.preventDefault();
        t.dy = dy;
        if (dy < DEAD) { if (t.on) { t.on = false; set('hidden'); } return; }
        t.on = true;
        // 第一次越过触发阈值那一刻震一下；t.ready 记着「现在在阈值以上」，退回阈值以下再拉过去才可以再震，停在上面继续拖不连震
        const over = dy >= PULL_DIST;
        if (over && !t.ready) haptic('reach');
        t.ready = over;
        set(over ? 'ready' : 'pull', dy * 0.6);
    }, { passive: false });
    const end = () => {
        const was = t; t = null;
        if (!was?.on) return;
        if (was.dy >= PULL_DIST) pull(); else set('hidden');
    };
    sc.addEventListener('touchend', end, { passive: true });
    sc.addEventListener('touchcancel', () => { if (t?.on) set('hidden'); t = null; }, { passive: true });
    let acc = 0, idle = null, fired = false;
    sc.addEventListener('wheel', e => {
        if (blocked() || e.deltaY >= 0 || sc.scrollTop > 0) { acc = 0; if (!pulling() && ptr.dataset.state !== 'hidden') set('hidden'); return; }
        clearTimeout(idle);
        idle = setTimeout(() => { acc = 0; fired = false; if (!pulling()) set('hidden'); }, 450);   // 停手 0.45 秒：清零，下一次重新累计
        if (fired || busy()) return;   // 一次连续的滚动只触发一次
        acc += -e.deltaY;
        if (acc >= WHEEL_AT) { fired = true; acc = 0; pull(); } else set('pull', (acc / WHEEL_AT) * PULL_AT);
    }, { passive: true });
}
