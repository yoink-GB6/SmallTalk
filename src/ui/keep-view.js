// 右侧面板（窄屏是抽屉）里点「启用 / 关闭」开关会整页重画（replaceChildren）。重画本身是对的（顺序、徽标、统计都要跟着变），
// 但两样东西会丢：一是面板的滚动位置 / 被点那一行在屏幕上的位置（内容在重画中途高度变了，浏览器把 scrollTop 夹到别处），
// 二是焦点（被点的勾选框是旧节点，换掉后焦点落到 body）。这里不改重画机制，只在重画前后把这两样量出来、还回去。
//
// 用法：keepView(面板元素, () => 重画())。重画必须是同步的（现在三页都是）。
// 开关点下去之后会重画两次：一次是开关自己的处理函数里立刻重画，另一次是 refreshPreview 停 150 ms 后的 renderInspector 重画当前页签，
// 两次都要包（shell.js renderInspector 里也包了），不然焦点和位置在第二次重画时又丢了。
// 做法：重画前记下 ① scrollTop ② 焦点在面板里时，它是面板里第几个同类控件、它的屏幕位置；重画后把 scrollTop 还原，
// 再让「同一个序号的控件」重新拿到焦点（preventScroll），最后按它的屏幕位置补偿 scrollTop，使被点的那一行纹丝不动。
// 只靠序号认控件：这几页重画前后条目的顺序不变（开关不改顺序），所以序号就是同一个控件。

// 只认勾选框：开关点完焦点该留在它上面；别的控件（输入框等）重画的规矩各有各的，不在这里插手
const FOCUSABLE = 'input[type="checkbox"]';

/**
 * @param {HTMLElement} panel 滚动的那个容器（就是 .tab 本身）
 * @param {() => void} rerender 同步的重画函数
 */
export function keepView(panel, rerender) {
    if (!panel) { rerender(); return; }
    const top0 = panel.scrollTop;
    const active = document.activeElement;
    let idx = -1, tag = '', y0 = 0;
    if (active && active !== document.body && panel.contains(active) && active.matches(FOCUSABLE)) {
        tag = FOCUSABLE;
        idx = [...panel.querySelectorAll(tag)].indexOf(active);
        y0 = active.getBoundingClientRect().top;
    }
    rerender();
    panel.scrollTop = top0;
    if (idx >= 0) {
        const next = panel.querySelectorAll(tag)[idx];
        if (next) {
            if (!next.disabled) next.focus({ preventScroll: true });
            const dy = next.getBoundingClientRect().top - y0;
            if (dy) panel.scrollTop += dy;   // 重画后这一行的位置变了（上面有行高变化）：把差补回去
        }
    }
}
