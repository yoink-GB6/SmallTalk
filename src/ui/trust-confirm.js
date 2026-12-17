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
import { backendKind } from '../llm.js';
import { openSettings } from './phone/phone.js';   // 同 model-picker.js：只在函数体里调用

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
 * 该不该在确认框里多提示一句「设了密码后脚本读不到 key」：网页版（direct）且这次是明文模式（vaultInfo.mode === 'plain'）。
 * 本地版没有保险箱（key 在服务端）；已经是保险箱模式的（含明文密文并存的半迁移）不提示。
 * 后端种类还没探测出来 / 出错 = 不提示（宁可少说，别误报）；vaultInfo 在启动锁屏阶段就定了，这里不会读到"还没定"的值。
 * @returns {Promise<boolean>}
 */
export async function canOfferVaultHint() {
    if (vaultInfo.mode !== 'plain') return false;
    try { return (await backendKind()) === 'direct'; } catch { return false; }
}

/** 去手机 Settings 的「接口」页，滚到「给 key 设个密码」那一行（照 model-picker.js gotoAddEndpoint：先跳静态容器，等那一行画出来再滚；只在函数体里用 openSettings） */
function gotoVaultSetup() {
    openSettings('#provider-panel');
    let tries = 0;
    const settle = () => {
        const btn = document.querySelector('#provider-panel [data-fk="vault-setup"]');
        if (!btn) { if (++tries < 60) setTimeout(settle, 50); return; }
        const body = btn.closest('.ph-app-body');   // 手动算偏移，不用 scrollIntoView（会连手机外面的页面一起滚）
        if (body) body.scrollTop += btn.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
    };
    settle();
}

/**
 * 问一次：要不要对这张卡「应用全局美化」（直通模式）。勾选框和导入单张卡后主动问（tab-scripts.js offerTrustAfterImport）是同一个框。
 * 用户 2026-12-10 定的样子：标题就一句问话，正文只有一行警告（只说 API key），按钮只有「不用」「应用」；初始焦点在「不用」。
 * cardName / scriptNames / fromImport 现在不显示了，参数留着（调用方不用改）。
 * noKeyWarn：保险箱模式（inSealedVaultMode）下传 true，去掉 key 那一行（正文留空），其余不变。
 * vaultHint：网页版还没设密码（canOfferVaultHint）时传 true，key 那句下面多一行小字 +「去设置」；点它 = 按「不用」关掉框，再跳去接口页。
 * @param {{cardName?: string, scriptNames?: string[], fromImport?: boolean, noKeyWarn?: boolean, vaultHint?: boolean}} [o]
 * @returns {Promise<boolean>} true = 用户点了「应用」；Esc / 点遮罩 / 后退 / 不用 / 去设置 = false
 */
export async function askTrust(o = {}) {
    let goVault = false;
    let cancel = () => {};
    const hint = (o.vaultHint && !o.noKeyWarn)
        ? h('p', { class: 'trust-vault-hint', 'data-fk': 'trust-vault-hint' }, '给 key 设个密码后，这张卡的脚本就读不到 key 了。',
            h('button', { type: 'button', class: 'linkbtn', 'data-fk': 'trust-goto-vault', onclick: () => { goVault = true; cancel(); } }, '去设置'))
        : null;
    // 导入后主动问（2026-12-17 起有启用的脚本就问）：多一句为什么问——没放行的卡脚本不运行
    const why = o.fromImport ? h('p', { class: 'imp-question', 'data-fk': 'trust-why' }, '这张卡带脚本，不应用就不会运行。') : null;
    // 外壳：ui/dialog.js
    const r = await askChoice({
        fk: 'trust-dialog', title: '是否应用全局美化？', cancelValue: false,
        body: [why, ...(o.noKeyWarn ? [] : [h('p', { class: 'imp-question trust-warn', 'data-fk': 'trust-warn' }, '应用后，这张卡的脚本能读到你的 API key。'), hint])].filter(Boolean),
        buttons: [
            { text: '不用', value: null, fk: 'trust-cancel' },
            { text: '应用', value: true, fk: 'trust-ok', danger: true }],
        // 「去设置」走和「不用」同一条关闭路径（点它的取消按钮）
        onOpen: ({ overlay }) => { cancel = () => overlay.querySelector('[data-fk="trust-cancel"]')?.click(); },
    });
    if (goVault) { gotoVaultSetup(); return false; }
    return r;
}
