// 「允许直接操作页面」打开前的页内确认框（tab-scripts.js 调；写法照 regex-delete.js 的 askRegexFate）。
//
// 为什么要页内框而不是 confirm()：这是一个安全决定，要把「会发生什么」写清楚（能读到 key、改页面、脚本变了会自动关）；
// 原生 confirm 只能放一行字，而且样式上和脚本弹的东西分不清。初始焦点在「取消」：手滑按回车什么都不会发生。
//
// UI 模块之间有循环依赖：这个文件顶层不调用任何从兄弟 ui 模块导入的函数。

import { h } from './dom.js';
import { askChoice } from './dialog.js';

/**
 * 问一次：要不要对这张卡「应用全局美化」（直通模式）。勾选框和导入单张卡后主动问（tab-scripts.js offerTrustAfterImport）是同一个框。
 * 用户 2026-12-10 定的样子：标题就一句问话，正文只有一行警告（只说 API key），按钮只有「不用」「应用」；初始焦点在「不用」。
 * cardName / scriptNames / fromImport 现在不显示了，参数留着（调用方不用改）。
 * @param {{cardName?: string, scriptNames?: string[], fromImport?: boolean}} [o]
 * @returns {Promise<boolean>} true = 用户点了「应用」；Esc / 点遮罩 / 后退 / 不用 = false
 */
export function askTrust(o = {}) {
    // 外壳：ui/dialog.js
    return askChoice({
        fk: 'trust-dialog', title: '是否应用全局美化？', cancelValue: false,
        body: [h('p', { class: 'imp-question trust-warn', 'data-fk': 'trust-warn' }, '应用后，这张卡的脚本能读到你的 API key。')],
        buttons: [
            { text: '不用', value: null, fk: 'trust-cancel' },
            { text: '应用', value: true, fk: 'trust-ok', danger: true }],
    });
}
