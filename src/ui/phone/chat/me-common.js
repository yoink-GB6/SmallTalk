// 「Me」栏各个下一页共用的几个小工具：错误提示、「现在不能改」的灰掉、时间格式、要用的两个小图标。
// 为什么单独放一个文件：几个下一页（收藏 / 背景 / 表情 / 预设 / 接口）各是一个文件，都要做同样的几件事，
// 放在 me.js 里会让它们反过来依赖 me.js（me.js 又要导入它们），变成循环依赖。这里不导入兄弟 ui 模块里的任何会在顶层被调用的东西。

import { h, toast } from '../../dom.js';
import { phoneWriteBlocked } from '../phone-store.js';
import { pad2 } from '../../../util-small.js';

/** store 函数抛的 Error 一律把 message 当提示条弹出来（message 是写给人看的原因） */
export function sayError(e) {
    toast(e?.message ? String(e.message) : String(e), 'error');
}

/** 跑一个会写数据的动作：出错就弹原因，返回 undefined；成功返回动作的结果 */
export async function attempt(fn) {
    try { return await fn(); } catch (e) { sayError(e); return undefined; }
}

/**
 * 一页顶上的「现在不能改」说明条（平时藏着）。要灰掉的控件加 data-w 属性，之后调 applyBlocked(这一页的根节点)。
 */
export function blockNote() {
    return h('p', { class: 'ph-me-block', role: 'status', hidden: true });
}

/**
 * 现在不能写手机数据（只读标签页 / 停止保存后 / 正在恢复备份）时：这一页里所有带 data-w 的控件灰掉、title 写明原因，说明条显示原因；
 * 能写了就还原。每次画完页、数据变了都调一次（便宜）。
 * @param {HTMLElement} root
 */
export function applyBlocked(root) {
    const why = phoneWriteBlocked();
    for (const el of root.querySelectorAll('[data-w]')) {
        if (el.dataset.t === undefined) el.dataset.t = el.getAttribute('title') ?? '';
        el.disabled = !!why;
        if (why) el.title = why; else if (el.dataset.t) el.title = el.dataset.t; else el.removeAttribute('title');
    }
    for (const n of root.querySelectorAll('.ph-me-block')) { n.hidden = !why; n.textContent = why ?? ''; }
    return why;
}

/** 时间戳 → 「3/14 09:05」（今年）或「2025/3/14 09:05」 */
export function fmtTime(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms);
    const day = d.getFullYear() === new Date().getFullYear() ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    return `${day} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// 两个小图标：默认头像（人形）和铅笔。和 icons.js 同一种画法（描边、currentColor、自己画的通用图形）。
// 字符串是写死的常量，不含外来内容，所以可以用 innerHTML。没往 icons.js 里加是为了不和别人改同一个文件。
const svg = body => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
const MY_ICONS = {
    person: svg('<circle cx="12" cy="8.5" r="4"/><path d="M4.5 20.5c.6-4 3.6-6.5 7.5-6.5s6.9 2.5 7.5 6.5"/>'),
    pencil: svg('<path d="M4 20l1-4.2L16.3 4.5a1.6 1.6 0 0 1 2.3 0l.9.9a1.6 1.6 0 0 1 0 2.3L8.2 19Z"/><path d="M14.5 6.3l3.2 3.2"/>'),
};
export function meIcon(name) {
    const span = document.createElement('span');
    span.className = 'ph-ico';
    span.innerHTML = MY_ICONS[name] ?? '';   // 常量字符串，见上
    return span;
}
