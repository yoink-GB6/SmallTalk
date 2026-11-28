// 顶部通知：手机收着、或者开着但没在看那个会话时，回复到了 → 页面顶上滑下一条（头像、名字、第一条气泡的预览），几秒后自己收起，点它进那个会话。
// 写成独立的小模块，入口只有 showPhoneNotice：以后的「主动消息」也用它。
//
// 层级：z-index 24——高于手机（19），低于页内弹框（25）和提示条 #toasts（30），所以不会挡住确认框和提示条。
// 一次只有一条：新的来了替换旧的（同一时间整个手机只有一次生成，几乎不会撞上）。
// prefers-reduced-motion：不做滑动，直接出现 / 消失（phone.css 里处理）。
// 只读不写：显示通知不改任何数据（点进去之后由聊天画面去标已读）。
//
// UI 模块之间有故意保留的循环依赖（chat-app.js → chat-room.js → 本文件 → chat-app.js）：顶层只放声明，openChatSession 只在点击时调用。

import { h } from '../../dom.js';
import { avatarEl } from './chat-ui.js';
import { openChatSession } from './chat-app.js';   // 循环依赖：只在函数体里调用

const SHOW_MS = 4500;
let el = null;
let timer = null;

function hide() {
    clearTimeout(timer);
    timer = null;
    if (!el) return;
    el.dataset.show = '0';
    const node = el;
    el = null;
    // 等收起的动画放完再摘掉（reduced-motion 时 CSS 没有过渡，transitionend 不会来，所以另有一个兜底的计时器）
    const done = () => node.remove();
    node.addEventListener('transitionend', done, { once: true });
    setTimeout(done, 400);
}

/**
 * 顶上滑下一条通知。
 * @param {{sessionId: string, title: string, text: string, avatar?: string}} n
 *   title：对方的名字；text：预览（调用方已经压成一行、截好长度）；avatar：data URL（没有 = 画名字的第一个字）
 */
export function showPhoneNotice({ sessionId, title, text, avatar = '' }) {
    if (el) { el.remove(); el = null; clearTimeout(timer); }
    const node = h('button', {
        type: 'button', class: 'ph-notice', 'data-fk': 'ph-notice', 'data-session': sessionId, 'data-show': '0',
        'aria-label': `${title}：${text}（点开聊天）`,
        onclick: () => { hide(); openChatSession(sessionId); },
    },
        avatarEl(avatar, title),
        h('span', { class: 'ph-notice-main' },
            h('b', { class: 'ph-notice-title' }, title),
            h('span', { class: 'ph-notice-text' }, text)));
    // 鼠标停在上面时不自己收起（正在看 / 正要点）
    node.addEventListener('pointerenter', () => { clearTimeout(timer); timer = null; });
    node.addEventListener('pointerleave', () => { if (el === node) timer = setTimeout(hide, 2000); });
    document.body.append(node);
    el = node;
    // 先量一次尺寸（强制浏览器把「收起」的样子算出来），再改成「显示」：这样 CSS 的过渡是从收起的位置滑下来的；
    // 不量的话同一帧里加上去再改，浏览器会直接画成终点。不用 requestAnimationFrame：页面在后台时它不跑，通知就出不来
    node.getBoundingClientRect();
    node.dataset.show = '1';
    timer = setTimeout(hide, SHOW_MS);
}

/** 现在顶上有没有通知（测试 / 调试用） */
export const noticeShown = () => !!el;
