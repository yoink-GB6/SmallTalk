// 「允许直接操作页面」打开前的页内确认框（tab-scripts.js 调；写法照 regex-delete.js 的 askRegexFate）。
//
// 为什么要页内框而不是 confirm()：这是一个安全决定，要把「会发生什么」写清楚（能读到 key、改页面、脚本变了会自动关）；
// 原生 confirm 只能放一行字，而且样式上和脚本弹的东西分不清。初始焦点在「取消」：手滑按回车什么都不会发生。
//
// UI 模块之间有循环依赖：这个文件顶层不调用任何从兄弟 ui 模块导入的函数。

import { h } from './dom.js';
import { askChoice } from './dialog.js';
import { vaultInfo } from '../vault-state.js';
import { store } from '../store.js';

/**
 * 「保险箱模式」：网页版给 key 设了密码（这次页面加载是 vault 模式，解锁或跳过都算），而且本机没有明文 key 并存。
 * 这时主页面里的卡脚本直接读不到 key，所以「能读到你的 API key」那句话不准：手动开不再弹确认框，导入后主动问的框去掉那句警告。
 * 迁移做到一半（明文密文并存）= 明文 key 还在主页面能读到的地方，照旧按没设密码处理。
 * 存储键 'endpoints' / 'imgsearch' 照 vault-boot.js 的写法直接写字符串，hasPlainKeys 在函数体里才动态加载（不为这个判断让明文模式多拉模块）。
 * 读存储出错 = 当作不是（宁可多问一次）。
 * @returns {Promise<boolean>}
 */
export async function inSealedVaultMode() {
    if (vaultInfo.mode !== 'vault') return false;
    try {
        const { hasPlainKeys } = await import('../llm-vault.js');
        const [e, i] = await Promise.all([store.get('endpoints'), store.get('imgsearch')]);
        return !hasPlainKeys(e, i);
    } catch { return false; }
}

/**
 * 问一次：要不要对这张卡「应用全局美化」（直通模式）。勾选框和导入单张卡后主动问（tab-scripts.js offerTrustAfterImport）是同一个框。
 * 用户 2026-12-10 定的样子：标题就一句问话，正文只有一行警告（只说 API key），按钮只有「不用」「应用」；初始焦点在「不用」。
 * cardName / scriptNames / fromImport 现在不显示了，参数留着（调用方不用改）。
 * noKeyWarn：保险箱模式（inSealedVaultMode）下传 true，去掉 key 那一行（正文留空），其余不变。
 * @param {{cardName?: string, scriptNames?: string[], fromImport?: boolean, noKeyWarn?: boolean}} [o]
 * @returns {Promise<boolean>} true = 用户点了「应用」；Esc / 点遮罩 / 后退 / 不用 = false
 */
export function askTrust(o = {}) {
    // 外壳：ui/dialog.js
    return askChoice({
        fk: 'trust-dialog', title: '是否应用全局美化？', cancelValue: false,
        body: o.noKeyWarn ? [] : [h('p', { class: 'imp-question trust-warn', 'data-fk': 'trust-warn' }, '应用后，这张卡的脚本能读到你的 API key。')],
        buttons: [
            { text: '不用', value: null, fk: 'trust-cancel' },
            { text: '应用', value: true, fk: 'trust-ok', danger: true }],
    });
}
