// 把写入权「顶」过来（2026-12-02，types.js「写入约束」）：同一时间只有一个页面能写（archive.js 的 Web Lock）。
// 两种情况下这个页面会用 steal 把锁从别的页面手里抢过来：
//   1. 点了「有新版本 → 更新」之后重新加载出来的页面（pwa-ui.js startUpdate 在切换前打一个标记）；
//   2. 用户在只读提示里点「在这里用」（页面顶上的只读横幅、手机状态栏「只读」点开的说明）：页内确认之后打标记、整页刷新。
// 两种都是「打标记 → 重新加载 → 新页面启动时读到标记（读完立刻清掉）→ 拿不到锁就 steal」：
//   steal 发生在新页面启动的最开头，走的仍是「拿到锁 → 先从存储读 → 再可写」的正常启动路径，不在原页面里原地转正
//   （原地转正会把只读期间留在内存里的旧东西当成新改动写进去，理由见 archive.js「写入锁」一节）。
// 标记放 sessionStorage：只属于这个标签页（别的标签页读不到）、刷新后还在；一分钟内有效，用过即清，所以再刷新一次不会再 steal。
// 被顶的那个页面怎么停下来见 archive.js writerLockLost 和 store.js 文件头。
//
// 本模块只导入 dom.js（不导入别的 ui 模块），archive.js、phone.js、pwa-ui.js 都来调它。

import { h } from './dom.js';

const STEAL_KEY = 'smalltalk.stealOnBoot';
const STEAL_TTL_MS = 60000;
const LOCAL_TTL_MS = 20000;   // localStorage 那份退路的有效期（别的标签页也读得到，所以短）

/** 打标记：下一次加载这个页面时，拿不到写入锁就 steal。why：'update' | 'button'（只用于日志 / 测试） */
export function markStealOnNextBoot(why) {
    const v = JSON.stringify({ at: Date.now(), why });
    try { sessionStorage.setItem(STEAL_KEY, v); } catch { /* 存不进去就不 steal：照旧只读 */ }
    // 2026-12-03（用户：Via 里点「更新」/「在这里用」之后还是只读，关掉标签页重开才好）：没能在真机上确认，推断是
    // 这类用系统 WebView 的浏览器重新加载时换了一个新的 WebView（旧的那个留在后台还活着、还拿着锁），sessionStorage 不跟过去，
    // 新页面读不到标记就不 steal。所以同一份标记在 localStorage 里也放一份当退路：它所有标签页都读得到，
    // 因此有效期短得多（LOCAL_TTL_MS），而且仍然只有看得见的页面才 steal（acquireWriterLock）。
    try { localStorage.setItem(STEAL_KEY, v); } catch { /* 同上 */ }
}
/** 撤掉标记（更新没切成时） */
export function clearStealMark() {
    try { sessionStorage.removeItem(STEAL_KEY); } catch { /* 没有就算了 */ }
    try { localStorage.removeItem(STEAL_KEY); } catch { /* 没有就算了 */ }
}
const fresh = (raw, ttl) => {
    try {
        const m = JSON.parse(raw);
        if (m && typeof m.at === 'number' && Date.now() - m.at >= 0 && Date.now() - m.at < ttl) return String(m.why || 'update');
    } catch { /* 坏了就当没有 */ }
    return null;
};
/**
 * 启动时读标记并立刻清掉。返回 why（'update' | 'button'），没有 / 过期 / 坏了 = null。
 * @returns {string|null}
 */
export function takeStealMark() {
    let raw = null, rawLocal = null;
    try { raw = sessionStorage.getItem(STEAL_KEY); sessionStorage.removeItem(STEAL_KEY); } catch { /* 用不了就看 localStorage 那份 */ }
    // localStorage 那份所有页面都读得到：看不见的页面不碰它（它反正不 steal，见 acquireWriterLock）。
    // 不然点「更新」时所有页面一起重载，后台那个旧页面可能先启动、把标记读走删掉，前台的新页面就读不到了
    if (globalThis.document?.visibilityState === 'visible') {
        try { rawLocal = localStorage.getItem(STEAL_KEY); localStorage.removeItem(STEAL_KEY); } catch { /* 用不了就算了 */ }
    }
    return fresh(raw, STEAL_TTL_MS) ?? fresh(rawLocal, LOCAL_TTL_MS);
}

/** 浏览器能不能 steal（有 Web Locks 才行；退路模式下不给按钮） */
export const canTakeOver = () => !!globalThis.navigator?.locks?.request;

let asking = false;
/**
 * 「在这里用」：页内确认（不用原生 confirm），确定后打标记、整页刷新。
 * @returns {Promise<boolean>} 用户点了确定
 */
export function askTakeOver() {
    if (asking) return Promise.resolve(false);
    asking = true;
    return new Promise(resolve => {
        const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(false); } };
        const close = ok => {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
            asking = false;
            resolve(ok);
            if (ok) { markStealOnNextBoot('button'); location.reload(); }
        };
        const cancel = h('button', { type: 'button', 'data-fk': 'takeover-cancel', onclick: () => close(false) }, '取消');
        const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'takeover-ok', onclick: () => close(true) }, '在这里用');
        const overlay = h('div', { class: 'bk-overlay imp-overlay', 'data-fk': 'takeover-dialog', onmousedown: e => { if (e.target === overlay) close(false); } },
            h('div', { class: 'bk-panel imp-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': '在这里用' },
                h('div', { class: 'bk-head' }, h('b', null, '在这里用')),
                h('div', { class: 'bk-body imp-body' },
                    h('p', { class: 'imp-lead' }, '另一处会变成只读；它那边没保存完的内容可能会丢。'),
                    h('p', { class: 'dim' }, '确定后这个页面会重新加载，接着用存储里最新的内容。')),
                h('div', { class: 'bk-foot' }, cancel, ok)));
        document.addEventListener('keydown', onKey, true);
        document.body.append(overlay);
        cancel.focus();   // 初始焦点在「取消」：手滑按回车什么都不会发生
    });
}

/** 一个「在这里用」按钮（只读横幅、手机里的只读说明各放一个） */
export function takeOverButton(extra = {}) {
    return h('button', { type: 'button', class: 'ro-takeover', 'data-fk': 'ro-takeover', ...extra, onclick: e => { e.stopPropagation(); askTakeOver(); } }, '在这里用');
}
