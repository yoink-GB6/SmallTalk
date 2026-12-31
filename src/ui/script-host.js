// 酒馆助手脚本的宿主侧（2026-11-23 第 2 期：沙箱运行时 + 同步副本 + 变量作用域；方案 docs/tavern-helper-plan.md §3.1、§3.5–§3.7）。
// 沙箱里的桩在 src/script-stub.js，副本的比对 / 补丁在 src/script-sync.js，宿主方法（和消息里的前端卡共用）在 ui/frame-host.js。
//
// ── 只在放行后运行（2026-12-17 起，用户定的）──
//   酒馆助手脚本只有两档：不跑（默认，wanted() 返回 'untrusted'）/ 用户在「脚本」区勾上「应用全局美化」后在主页面里跑（下面「直通模式」）。
//   以前默认在一个 sandbox iframe 里跑、画在盖着聊天区的悬浮层上；整页特效在那层里要么挡住聊天页的点击、要么画不出来，2026-12-17 起不再这样跑，
//   那套代码（悬浮区裁剪、postMessage 通道、沙箱 localStorage 替身……）已删。下文里的「沙箱」多指这个脚本 iframe（rec），名字沿用。
//
// ── 通信（都带 smalltalk: true 和这个 iframe 的随机 frameId，经桥直接调用，见下面「直通模式」）──
//   桩 → 宿主：ready（库加载完）、call（RPC，方法白名单 SCRIPT_BRIDGED、脚本 id 只认登记过的，见 script-args.js）、log、status（某个脚本跑起来了 / 出错了）
//   宿主 → 桩：boot（整份副本 + 脚本代码）、sync（补丁）、event（事件）、result（RPC 结果）
//   两条保序规则：先推副本再发事件（emitScriptEvent 里先 flush）；先推副本再回结果（handleCall 里先 flush）。
//   所以脚本在事件回调里、在 await setChatMessages(...) 之后同步读到的一定是新的。
//
// ── 副本什么时候推（flushScripts）──
//   state.js save() 每次被调都通知这里（persist.onSave），合并到一个微任务里做一次：聊天做首尾比对（script-sync.js diffChat），
//   变量按作用域和上次推出去的 JSON 比，卡和上下文按引用 / JSON 比，有变化才发一条 sync。不去追几十个改动入口——它们最后都会 save()。
//   事件和 RPC 结果之前也各 flush 一次（见上面的保序规则）。
//
// ── 生命周期（reconcileScripts，shell.js renderAll 末尾调；改了脚本的地方调 restartScripts）──
//   页面打开 / 换卡 / 「更新」同名卡（卡对象换了）  → 拆掉旧的，按新卡建（新卡没有启用的脚本就不建）
//   同一张卡换存档 / 新对话 / 删当前存档落到另一个   → 不重建：推整份新聊天 + 新的聊天变量，然后发 CHAT_CHANGED(存档 id)
//   「脚本」页开关 / 保存代码 / 改名 / 增删 / 重新运行、脚本自己 reloadIframe() → 重建（restartScripts：启用的脚本和代码都没变就不动）
//   删卡 / 没卡                                       → 拆
//   恢复整体备份 / 酒馆 zip 导入期间                   → 拆（ui/backup.js 一开始就调 stopScripts），结束后按当前卡重建
//   只读标签页 / 已停止保存                            → 不建（两个标签页各跑一份，自动总结之类的脚本会重复触发、重复花额度）
//   正在切换（ui.switching）                          → 先不动，切换完再来（这期间沙箱发来的调用 callHost 本来就拒绝）
//   生成中                                            → 照常运行，改聊天的调用被拒（frame-host.js writeBlocked）
//   页面关掉                                          → iframe 跟着没了
//   拆 = 把 iframe 从 DOM 里移除：它的文档整个卸载，定时器、监听、Blob URL（Blob URL 跟着创建它的文档走）一起没了；
//   宿主这边的监听用 AbortController 一起摘掉。原型里核实过：移除时 iframe 里会收到 pagehide，之后定时器不再触发。
//
// ── 上下文 ──
//   每次 RPC 的 ctx = {kind: 'script', cardId: 建沙箱时的卡, scriptId: 沙箱说是哪个脚本（只认登记过的）, scriptName}。
//   换卡后迟到的调用：cardId 对不上，callHost 拒绝。
//
// ── 直通模式（「允许直接操作页面」，2026-11-24；契约 types.js ScriptTrust）──
//   起因：有的卡的美化脚本直接拿 window.parent.document、往 <head> 塞 CSS、往 #leftSendForm 挂按钮。用户知情后选了
//   按卡放行（酒馆里本来就这样），接受这种模式下脚本能读到页面上的一切、包括 key。
//   只对「有信任记录且指纹覆盖现在启用的脚本」的那张卡生效（wanted()；指纹对不上时哪些算用户自己改的、哪些自动关见 carriesTrust）。
//   【2026-12-17 起没开的卡脚本不跑】，这是脚本唯一的运行方式。
//   - 主页面 window 上挂一组全局（2026-12-17）：TavernHelper、SillyTavern、Mvu、eventOn、waitGlobalInitialized、$、_ ……（桩 expose，同酒馆主页面上有的那些，
//     卡里 window.parent.Mvu 一类写法要用）；名字和值记在桥的 exposed 上，拆的时候这里摘（teardown），不算卡留下的东西。
//   - iframe：同源、【不设 sandbox】、隐藏（1×1、透明、不拦点击；不用 display:none——那样 rAF 会停），挂在 <body> 下。
//   - 传输：不走 postMessage。iframe 元素上挂一个桥 __smalltalkBridge（桩用 frameElement 拿到）：
//       桩 → 宿主 receive(msg)：先结构化克隆（和 postMessage 一样：参数里有函数 / DOM 节点就同步抛错，脚本那边的 rpc 会接住），
//         再排进微任务交给 dispatch（和沙箱同一套 parseSandboxMessage、frameId、白名单、拒绝条件）；
//       宿主 → 桩 toStub(msg)：用 iframe 自己的 structuredClone 克隆一份（脚本拿到的是它自己 realm 的对象，改不到宿主的），同步送达；
//         桩里补丁 / 结果当场生效，事件推迟到微任务分发（脚本回调不能插在宿主自己的代码中间跑）；
//       pull()：桩同步读之前调，宿主当场 flushScripts——同步读读到的就是「现在」。
//   - 建之前拍主页面快照（page-guard.js），在 <head> 挂 Font Awesome（脚本画在主页面上的图标要用）。
//   - 颜色联动（ui/theme-link.js，2026-11-27）：脚本改了 --SmartTheme* 等酒馆变量，聊天这一侧（#top-bar、#sheld）的我们的变量跟着变，右侧面板不跟。
//   - 拆（2026-12-12 起「拆干净」，规则在 page-guard.js 文件头）：移除 iframe（浏览器同步发 pagehide，脚本在里面收拾自己；之后它的回调——
//     包括挂在主页面上的定时器、监听、观察器——都不会再被调用，实测）→ 停掉颜色联动、撤销写过的变量 → 摘掉 Font Awesome →
//     restorePage 按快照撤销（关键节点放回原位、新加的节点 / 样式表删掉、属性和行内样式恢复）→ repairAfterTrusted 把我们自己的状态再应用一遍
//     （主题、顶栏跟色、楼层整体重画）→ checkPage 查残留。撤不掉的、查出残留的 → scheduleTrustedReload 自动刷新一次、
//     落在目标存档上（同一目标 60 秒内只刷一次）。同一张卡换存档不拆不重建（见上面「生命周期」），这些都不发生。
//     没放行的卡什么都不建，没有任何额外开销。
//   - 只读标签页 / 已停止保存 / 恢复中照旧不建（wanted() 先判这些）。
//
// UI 模块之间有循环依赖：这个文件顶层不调用任何从兄弟 ui 模块导入的函数。

import { FRAME_LIBS, emitFrameEvent } from '../render.js';
import { TRUST_KEY, parseTrustList, serializeTrustList, withTrust, scriptFingerprint } from '../script-trust.js';
import { snapshotPage, startPageWatch, restorePage, checkPage, takeReloadLanding, reloadAllowed, markReload, reloadPage } from './page-guard.js';
import { THEME_STORAGE_KEY, themeOrDefault } from '../themes.js';
import { applyTheme, pickThemeDecos } from './theme.js';            // 循环依赖：只在函数体里调用
import { syncTopbarTint } from './topbar-tint.js';                 // 同上
import { renderChat, scrollChatToEnd, noteFloorHeights } from './chat.js';          // 同上
import { paintManualBadge } from './shell.js';                     // 同上
import { unmountMessage } from '../render.js';
import { flushNow } from './state.js';
import { newChat } from './archive.js';                             // 同上
import { startThemeLink, stopThemeLink, themeLinkInfo } from './theme-link.js';   // 不依赖兄弟 ui 模块，但照规矩只在函数体里调用
import { h, toast } from './dom.js';
import { buildScriptSrcdoc } from '../script-stub.js';
import { randomToken } from '../bytes.js';
import { gateOpen } from '../vault-state.js';   // 保险箱的闸门（纯模块）
import { diffChat } from '../script-sync.js';
import { parseSandboxMessage, scrubSecrets, cleanButtonList } from '../script-args.js';
import { cardScripts, enabledScriptsOf, stripCodeFence, flattenScripts } from '../scripts.js';
import { state, ui, persist, card, cardVarsReady, save } from './state.js';
import { callHost, frameHost, readScope, queueFrameVars, flushFrameVars } from './frame-host.js';   // 循环依赖：只在函数体里调用
import { mvuCardWanted } from './mvu-sync.js';                    // 同上
import { worldbookNamesNow, noteForceActivate } from './worldbook-host.js';   // 同上
import { mvuScriptKind, remoteImports, isMvuUrl } from '../mvu-detect.js';
import { isGuideCard } from '../guide-card.js';
import { restoreActive } from './backup.js';                        // 同上
import { paintScriptStatus, ownScriptTree, renderScriptsTab } from './tab-scripts.js';   // 同上
import { renderScriptButtons } from './script-buttons.js';          // 同上
import { refreshCardBg } from './card-bg.js';                       // 同上

const UNSAFE_IDS = new Set(['__proto__', 'constructor', 'prototype']);
// ───────────────────────────── 状态 ─────────────────────────────

/** 当前沙箱；null = 没有 */
let rec = null;
/** 为什么没在跑（给「脚本」页看）：'running' | 'nocard' | 'none' | 'untrusted'（没放行，2026-12-17 起默认）| 'readonly' | 'stopped' | 'restoring' | 'locked' */
let runState = 'nocard';
let flushQueued = false;
let retryTimer = null;

/**
 * 启用的脚本（按卡对象缓存：renderAll 很频繁，没改过的卡每次从 raw 解析一遍不划算）。
 * 「脚本」页原地改 state.card.scripts（开关等），所以它改完调 restartScripts，那里先清掉缓存
 */
let enabledCache = { cardObj: null, scriptsRef: undefined, list: [], fp: null };
function enabledNow() {
    const c = state.card;
    if (enabledCache.cardObj !== c || enabledCache.scriptsRef !== c?.scripts) {
        enabledCache = { cardObj: c, scriptsRef: c?.scripts, list: c ? enabledScriptsOf(cardScripts(c)).filter(s => !UNSAFE_IDS.has(s.id)) : [], fp: null };
    }
    return enabledCache.list;
}
/** 现在启用的脚本的指纹（SHA-256 是纯 JS 算的，几百 KB 的代码要几毫秒：跟着上面的缓存走，「脚本」区每次重画都要问） */
function enabledFp() {
    const list = enabledNow();
    if (!enabledCache.fp) enabledCache.fp = scriptFingerprint(list);
    return enabledCache.fp;
}

// ───────────────────────────── 信任记录（直通模式，见文件头）─────────────────────────────

function readTrust() {
    try { return parseTrustList(localStorage.getItem(TRUST_KEY)); } catch { return []; }
}
function writeTrust(list) {
    try {
        const s = serializeTrustList(list);
        if (s === null) localStorage.removeItem(TRUST_KEY); else localStorage.setItem(TRUST_KEY, s);
        return true;
    } catch { return false; }   // 存不了（无痕窗口等）：这次不开，免得「以为开了、刷新就没了」
}
const trustEntry = cardId => readTrust().find(x => x.id === cardId) ?? null;
/** 记录还覆盖得了现在启用的脚本吗（每个哈希都在记下的集合里；规则同 script-trust.js trustCovers，这里用缓存的指纹） */
function entryCovers(entry) {
    if (!entry) return false;
    const have = new Set(entry.fp);
    return enabledFp().every(x => have.has(x));
}

/**
 * 这张卡现在是不是「允许直接操作页面」。当前卡：有信任记录且覆盖当前启用的脚本（只读，不删记录）；
 * 别的卡：只看有没有记录（指纹要等它成为当前卡时再核对）
 */
export function trustedNow(cardId = persist.cardId) {
    if (!cardId) return false;
    if (cardId !== persist.cardId || !state.card) return !!trustEntry(cardId);
    const entry = trustEntry(cardId);
    return entryCovers(entry) || (!!entry && carriesTrust());   // 用户刚在脚本区改过、还没 reconcile（下一次 wanted() 会重记指纹）：仍算开着
}

/**
 * 对当前卡打开 / 关掉直通模式，然后按新状态重建（restartScripts）。打开 = 按现在启用的脚本记指纹。
 * 确认框由调用方（tab-scripts.js → trust-confirm.js）先弹过。
 * @returns {boolean} 记下来了没有（localStorage 用不了时 false）
 */
export function setTrusted(on) {
    const id = persist.cardId;
    if (!id || !state.card) return false;
    const ok = writeTrust(withTrust(readTrust(), id, on ? { fp: enabledFp() } : null));
    restartScripts();
    refreshCardBg();   // 没设过背景的卡：开着全局美化就不拿卡面图当背景，关掉又回来
    return ok;
}
/** 删掉某张卡的信任记录（删卡时 archive.js 调；不重建：卡已经不在了） */
export function forgetTrust(cardId) {
    const list = readTrust();
    if (list.some(x => x.id === cardId)) writeTrust(withTrust(list, cardId, null));
}
/**
 * 用户自己在「脚本」区保存了代码（tab-scripts.js saveDraft）：保存前信任有效的话，按保存后的脚本重记指纹——
 * 是用户自己写的，不算「没看过的新代码」。trustedBefore 由调用方在改之前用 trustedNow() 取
 */
export function retrust(trustedBefore) {
    enabledCache = { cardObj: null, scriptsRef: undefined, list: [], fp: null };
    if (!trustedBefore || !persist.cardId) return;
    writeTrust(withTrust(readTrust(), persist.cardId, { fp: enabledFp() }));
}

/**
 * 现在该不该跑；该跑返回 {list, trusted: true}（要装的脚本），不该返回原因。
 * 2026-12-17 起（用户定的）：脚本只有两档——不跑（默认）、用户手动放行后在主页面里跑（直通模式）。没有有效放行记录 → 'untrusted'，什么都不建；
 * 不再有「默认在沙箱里跑」那一档（那层盖在聊天区上的悬浮 iframe 不再创建：整页特效在它里面要么挡住聊天页的点击、要么画不出来，两头不讨好）。
 */
function wanted() {
    // 保险箱的闸门（src/vault-state.js，2026-12-11 第 ② 阶段）：锁屏上解锁 / 跳过、保险箱封存之前，卡的脚本一个都不跑——
    // 沙箱和直通模式（跑在主页面里，能改我们的函数、能拿到端口）都在这之后才建。闸门打开后 app.js 的 renderAll 末尾会再 reconcile 一次
    if (!gateOpen()) return 'locked';
    if (!state.card || !persist.cardId) return 'nocard';
    if (persist.readOnly) return 'readonly';
    if (persist.stopped) return 'stopped';
    if (persist.paused || restoreActive()) return 'restoring';
    const list = enabledNow();
    const entry = trustEntry(persist.cardId);
    let trusted = false;
    if (entry) {
        trusted = entryCovers(entry);
        if (!trusted && carriesTrust()) {
            // 用户自己在「脚本」区改的（启用 / 停用、编辑、新建、删除、排序、导入脚本文件、批量……，都是原地改 state.card.scripts），
            // 或说明书卡升版：按新的脚本集合重记指纹，不关（2026-12-17 用户定：开和关只能是用户手动）
            writeTrust(withTrust(readTrust(), persist.cardId, { fp: enabledFp() }));
            trusted = true;
        }
        if (trusted) trustSeen = state.card;
        if (!trusted) {
            // 只剩这一种自动关：卡的内容被从外面整个换掉（导入同名卡「更新那张卡」、恢复备份 / 镜像、酒馆 zip 导入覆盖），换进来的脚本和放行时不一样——
            // 没看过的新代码，信任作废（只说一次：记录删了，下次就不会再进来）
            writeTrust(withTrust(readTrust(), persist.cardId, null));
            const text = '这张卡被导入 / 恢复换成了不同的脚本，已关闭「应用全局美化」，这张卡的脚本不再运行（检查过后可重新打开）';
            try { toast(text, 'error'); } catch { /* ignore */ }
            try { frameHost.log({ scriptId: null, scriptName: '脚本沙箱', cardId: persist.cardId, level: 'warn', text }); } catch { /* ignore */ }
            // 「脚本」区的开关跟着变成关的：它只在右侧面板重画时才重画，而这一轮面板是在删记录之前画的（renderAll 先画面板、最后才 reconcile）
            queueMicrotask(() => { try { renderScriptsTab(); } catch { /* 页签没开 */ } });
        }
    }
    if (!list.length) return 'none';
    if (!trusted) return 'untrusted';
    return { list, trusted: true };
}

/**
 * 放行状态下脚本集合变了，算不算「用户自己的操作」（重记指纹、不关）——2026-12-17 起：
 *   - 内存里还是放行确认过的那个卡对象（trustSeen）：「脚本」区所有改动都是原地改这个对象的 scripts（tab-scripts.js ownTree），
 *     脚本经接口改自己的按钮也是（setScriptButtons）。从外面整个换内容的入口（archive.js 导入「更新那张卡」、恢复备份 / 镜像、酒馆 zip）
 *     都会换成新的卡对象（state.card = 新记录的卡），所以对不上 → 照旧自动关。不在各个入口挨个加调用，是怕以后加新入口时漏掉（漏了 = 静默跑没看过的代码）；
 *     反过来新加的「用户在界面上原地改脚本」入口不用管，原地改就对得上。
 *   - 说明书卡（卡里带 smalltalk_guide 标识，archive.js replaceCardContent 升版时换成了新对象）：自带的卡升版也重记。
 *     已知：导入一张带同样标识的卡「更新」到已放行的说明书卡上也会被当成升版（标识认不出真假，和 guide-card.js 认卡同一个口径）。
 */
let trustSeen = null;
function carriesTrust() {
    if (state.card && state.card === trustSeen) return true;
    try { return isGuideCard(state.card); } catch { return false; }
}

const signature = (list, trusted) => JSON.stringify([trusted === true, list.map(s => [s.id, s.name, s.content])]);

// ───────────────────────────── 建 / 拆 ─────────────────────────────

/** 最近一次直通模式拆掉时的撤销结果、残留检查结果（测试 / 调试用，scriptSandboxInfo 里给出） */
let lastRestore = null;
let lastCheck = null;
/** 拆直通时正在把我们自己的状态重新应用一遍（repairAfterTrusted）：这期间 renderChat 等不许再触发建 / 拆 */
let repairing = false;

function teardown() {
    if (!rec) return;
    const r = rec;
    rec = null;
    for (const p of r.mvuPending.values()) { clearTimeout(p.timer); p.resolve(null); }   // 在途的 MVU 那一遍：当失败（宿主自己算的结果留着）
    r.mvuPending.clear();
    r.ac.abort();
    r.ro?.disconnect();
    if (r.bridge) { r.bridge.receive = () => {}; r.bridge.pull = () => {}; }   // 拆了以后脚本（已经没有了）再调也不进宿主
    // 直通：移除 iframe 时浏览器同步发 pagehide（脚本在里面收拾自己，回调里还能改主页面）；之后再对照快照兜底清理。
    // 不另外补发 pagehide（补发会让脚本的清理跑两遍）
    r.iframe.remove();
    if (r.bridge?.exposed) {
        // 桩挂到主页面上的那一组全局（见 build 里桥的 exposed）：我们挂的我们摘。在 restorePage / checkPage 之前做，它们不会被算成卡留下的新全局
        for (const name of r.bridge.exposed.keys()) { try { delete window[name]; } catch { /* ignore */ } }
        r.bridge.exposed.clear();
    }
    if (r.trusted) {
        // 颜色联动先停（撤掉写在 #top-bar / #sheld 上的我们的变量），再撤销：撤销时 <html> 上的变化不用再触发一轮重算。
        // Font Awesome 是我们自己挂的（h() 建的，撤销时不会删），自己摘
        try { stopThemeLink(); } catch (e) { console.error('颜色联动撤销出错', e); }
        r.faLink?.remove();
        let res;
        try { res = restorePage(r.snap); } catch (e) { console.error('直通模式的撤销出错', e); res = { hard: [`撤销出错：${e?.message ?? e}`] }; }
        lastRestore = res;
        repairAfterTrusted();
        let probs = [];
        try { probs = checkPage(r.snap); } catch (e) { probs = [`残留检查出错：${e?.message ?? e}`]; }
        lastCheck = [...(res.hard ?? []), ...probs];
        if (lastCheck.length) scheduleTrustedReload(lastCheck, r.snap?.href ?? location.href);
    }
    pendingOpen = null;
    paintButtons();
}

/**
 * 直通模式撤销之后，把我们自己的状态重新应用一遍（同步做完：紧接着可能就要给下一张直通卡拍快照，得拍到修好的页面）：
 *   主题和装饰图（脚本可能动过 <html data-theme>，那是「我们自己会改的」属性、撤销时不碰）→ 按存着的主题重设；
 *   楼层整体重画（脚本可能往楼层里加过 class / 节点 / 行内样式。换了存档也要：切换期间 reconcileScripts 等切完才来，新存档的楼层在那之前
 *   已经画出来了，脚本的观察器 / 定时器有几十毫秒能碰到它们，实测）。有楼正在编辑时不重画（编辑框会丢）；正在生成时不重画（流式输出写在旧的楼层节点上）；
 *   恢复备份期间不重画（恢复完自己会整页重画）。这三种情况下楼层里脚本加的东西留到下一次重画；
 *   顶栏跟色重算。
 */
function repairAfterTrusted() {
    repairing = true;
    try {
        try { applyTheme(themeOrDefault(localStorage.getItem(THEME_STORAGE_KEY))); pickThemeDecos(); } catch (e) { console.error(e); }
        try { paintManualBadge(); } catch (e) { console.error(e); }   // #chat 上的 smalltalk-manual：运行期间切过手动模式的话，刚才按快照撤回去了
        const box = document.getElementById('chat');
        if (box && !restoreActive() && !ui.busy && !box.querySelector('.mes.editing')) {
            const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
            const top = box.scrollTop;
            try {
                noteFloorHeights();   // 重画时长存档的旧楼先放空壳：按现在的高度占位，滚动位置不跑
                for (const el of box.querySelectorAll('.mes_text')) unmountMessage(el);
                box.replaceChildren();
                ui.rendered.clear();
                renderChat();
                if (atEnd) scrollChatToEnd(); else box.scrollTop = top;
            } catch (e) { console.error('直通模式撤销后重画楼层出错', e); }
        }
        try { syncTopbarTint(); } catch (e) { console.error(e); }
    } finally { repairing = false; }
}

/**
 * 撤不掉 / 查出残留：自动刷新一次页面，落在目标存档上（规则见 page-guard.js 末尾「自动刷新的落点和防打转」）。
 * 等手上的事做完再刷：正在切换 / 生成 / 恢复备份 / 保存暂停时每 200ms 再看一次（最多等 10 分钟）。刷新前 flushNow，写不下去就不刷（宁可留着残留也不丢数据）。
 * 同一个目标 60 秒内刷过了就不再刷，只记一条日志。不弹提示（刷新本身就是提示；日志里有原因）
 */
let reloadPending = false;
function scheduleTrustedReload(probs, href) {
    const why = probs.slice(0, 3).join('；');
    const log = (level, text) => { try { frameHost.log({ scriptId: null, scriptName: '脚本沙箱', cardId: persist.cardId, level, text }); } catch { /* ignore */ } };
    console.warn('「应用全局美化」拆掉后没收干净：', probs);
    if (reloadPending) return;
    reloadPending = true;
    const started = Date.now();
    const tick = async () => {
        if (ui.switching || ui.busy || restoreActive() || persist.paused) {
            if (Date.now() - started < 600000) { setTimeout(tick, 200); return; }
            reloadPending = false;
            return;
        }
        const target = { card: persist.cardId ?? null, chat: persist.draft ? null : (persist.chatId ?? null), draft: !!persist.draft,
            greeting: persist.chatMeta?.greeting?.index ?? 0 };
        if (!reloadAllowed(target)) {
            reloadPending = false;
            log('warn', `「应用全局美化」留下的改动没能完全撤掉（${why}）；刚才已经自动刷新过一次，这次不再刷新，可以手动刷新页面`);
            return;
        }
        let ok = false;
        try { ok = await flushNow(); } catch (e) { console.error(e); }
        if (!ok) {
            reloadPending = false;
            log('error', `「应用全局美化」留下的改动没能完全撤掉（${why}），本该自动刷新页面，但当前内容没能保存，所以没有刷新`);
            return;
        }
        markReload(target, probs);
        reloadPage(href);
    };
    setTimeout(tick, 0);
}

/**
 * 自动刷新之后的落点（page-guard.js takeReloadLanding）：存档靠存储里的「当前卡 / 当前存档」带回来；目标是草稿（新对话还没发过消息）的，
 * 草稿不在存储里，这里给那张卡再开一次新对话（同一个开场白）。保险箱锁着时等闸门开了再做。只做一次
 */
let landingDone = false;
function landAfterReload() {
    if (landingDone || !gateOpen() || !persist.cardId) return;
    landingDone = true;
    const L = takeReloadLanding();
    if (!L?.draft || L.card !== persist.cardId || persist.draft || persist.readOnly) return;
    setTimeout(() => { try { void newChat(L.greeting, L.card); } catch (e) { console.error(e); } }, 0);
}

/** 主页面现在的深浅（推给桩，脚本读主题时用） */
const pageScheme = () => (getComputedStyle(document.documentElement).colorScheme.includes('dark') ? 'dark' : 'light');
/** 本站 vendor 里某个库的绝对地址（jQuery 给桩 fetch，Font Awesome 挂到主页面） */
const libUrl = name => new URL(FRAME_LIBS.find(l => l.name === name).path, document.baseURI).href;

/**
 * 建一个新的脚本 iframe 装 list 里的脚本（先拆旧的）。2026-12-17 起只有直通模式这一种（见文件头）；
 * 以前的沙箱 / 悬浮区那套（sandbox 属性、裁剪 / 布局、postMessage 收消息、沙箱的 localStorage 替身）已删。
 */
function build(list) {
    if (!gateOpen()) return;   // 兜底：调用方都先过 wanted()，这里再挡一次（保险箱封存之前不建任何跑卡代码的 iframe）
    teardown();
    const trusted = true;
    const frameId = randomToken();
    // 快照要在我们自己往页面上加东西（iframe、Font Awesome）之前拍——那两样拆的时候我们自己摘
    const snap = snapshotPage();
    startPageWatch(snap);   // 记下运行期间插过 <script>、设过 on* 属性（拆的时候 restorePage 收尾、断开）
    const iframe = document.createElement('iframe');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    // 自动播放：脚本的音乐播放器 new Audio().play() 要靠权限策略委托才能出声
    iframe.setAttribute('allow', 'autoplay');
    iframe.setAttribute('title', '酒馆助手脚本（应用全局美化）');
    iframe.className = 'script-sandbox';   // class / data-fk 名字沿用（测试和日志按它认）
    iframe.dataset.fk = 'script-sandbox';
    iframe.dataset.trusted = '1';
    // 隐藏但不 display:none（那样里面的 requestAnimationFrame 会停，靠它的脚本就不动了）
    iframe.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;';
    const scheme = pageScheme();
    iframe.style.colorScheme = scheme;
    const ac = new AbortController();
    const scripts = new Map(list.map(s => [s.id, { id: s.id, name: s.name || '(未命名)' }]));
    rec = {
        cardId: persist.cardId, cardObj: state.card, frameId, iframe, ac, list, sig: signature(list, trusted), scripts, ids: new Set(scripts.keys()),
        status: new Map(list.map(s => [s.id, { status: 'loading', text: '' }])),
        booted: false, epoch: persist.epoch, shadow: null, pushed: new Map(), cardRef: null, avatarRef: null, ctxJson: null,
        logTimes: [], logMuted: false,
        pushedButtons: new Map(), themeJson: null,
        rate: { sec: 0, n: 0, said: false }, toastTimes: [],
        trusted, snap, bridge: null, faLink: null,
        mvu: false, mvuSeq: 0, mvuPending: new Map(),   // MVU 那一遍的请求（requestMvu）：id → {resolve, timer}
    };
    const me = rec;
    {
        // 桥（见文件头「直通模式」）。桩在自己的第一段脚本里经 frameElement 拿到它、并填上 toStub
        me.bridge = {
            receive(msg) {
                const d = structuredClone(msg);   // 同步克隆：带函数 / DOM 节点的参数在这里抛 DataCloneError，桩那边的 rpc 接住
                queueMicrotask(() => { if (me === rec) dispatch(me, d); });
            },
            pull() { if (me === rec) flushScripts(); },
            toStub: null,
            // 桩挂到主页面 window 上的全局（名字 → 值；script-stub.js expose：TavernHelper、SillyTavern、Mvu、eventOn、$、_ ……，同酒馆主页面上有的那些）。
            // 拆的时候这里摘（teardown），在 page-guard 撤销 / 查残留之前——它们是我们挂的，不算卡留下的东西
            exposed: new Map(),
        };
        iframe.__smalltalkBridge = me.bridge;
        me.faLink = h('link', { rel: 'stylesheet', href: libUrl('fontawesome'), 'data-smalltalk': 'script-fa' });
        document.head.append(me.faLink);
        // 颜色联动（ui/theme-link.js）：脚本改了酒馆的主题变量，聊天这一侧跟着变。要在脚本代码跑起来之前开始（拍下 --mainFontSize 的原值）
        startThemeLink();
    }
    // 系统深浅切换 / 手机 Settings 换主题：把新的 color-scheme 和主题变量推过去
    try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (me === rec) flushScripts(); }, { signal: ac.signal }); } catch { /* ignore */ }
    const themeMo = new MutationObserver(() => { if (me === rec) flushScripts(); else themeMo.disconnect(); });
    themeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    ac.signal.addEventListener('abort', () => themeMo.disconnect());
    // MVU（2026-12）：这张卡用 MVU 时把 mvu.js 内联进脚本 iframe（Mvu 对象和带监听器的更新流程在那里跑）；z / YAML / klona 只在脚本代码里用到时才加
    let mvu = false;
    try { mvu = !!mvuCardWanted(list.map(s => stripCodeFence(s.content))); } catch (e) { console.error(e); }
    me.mvu = mvu;
    const libCode = list.map(s => String(s.content ?? '')).join('\n');
    iframe.srcdoc = buildScriptSrcdoc({ frameId, colorScheme: scheme, trusted: true, jqueryUrl: libUrl('jquery'), mvu, libCode });
    document.body.append(iframe);
    runState = 'running';
    paintTab();
    paintButtons();
}

// ───────────────────────────── 悬浮区（已删）─────────────────────────────
// 2026-12-17 以前没放行的卡在一个盖着聊天区的沙箱覆盖层里跑（按脚本画出的区域裁剪、命中穿透、拖动时放开裁剪、「隐藏悬浮界面」开关）。
// 脚本改成只在放行后跑之后这整套没有调用方了，已删（以前的设计和原型结论看 git 历史里 033b5a3 的这个文件）。
// localStorage 里老用户留着的 smalltalk.scriptFloatHidden（「隐藏悬浮界面」开关）无害，没人读（data-inventory.js 那条登记删了，留了注释）。

/** 推给桩的主题（只读的展示信息：深浅、几个颜色和字体。没有任何接口 / key / 地址） */
function themeNow() {
    const cs = getComputedStyle(document.documentElement);
    const v = n => cs.getPropertyValue(n).trim().slice(0, 200);
    return { scheme: pageScheme(), vars: { bg: v('--bg'), panel: v('--panel'), text: v('--text'), dim: v('--dim'), accent: v('--accent'), 'accent-text': v('--accent-text'), line: v('--line'), font: v('--font-ui'), radius: v('--radius-control') } };
}

/** 停掉（恢复备份开始时 ui/backup.js 调；结束后 reconcileScripts 按当前卡重建） */
export function stopScripts() {
    teardown();
    runState = 'restoring';
    paintTab();
}

/**
 * 按现在的状态决定沙箱该不该在、要不要重建、要不要推「换了存档」。shell.js renderAll 末尾调（便宜：只比引用），也给各处的「结束之后」用。
 * @param {{force?: boolean}} [o]  force：不管变没变都重建（「重新运行」、reloadIframe）
 */
export function reconcileScripts({ force = false } = {}) {
    if (repairing) return;   // 拆直通后的重画（repairAfterTrusted）里：外面那次建 / 拆还没做完，别插进来
    landAfterReload();
    if (ui.switching) {
        // 切换的中间态：等切完（这期间旧沙箱发来的调用都会被拒绝）
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => reconcileScripts({ force }), 50);
        return;
    }
    const sameCard = rec && rec.cardId === persist.cardId && rec.cardObj === state.card;
    if (sameCard && !force && !persist.readOnly && !persist.stopped && !persist.paused && !restoreActive()) {
        // 同一张卡：只看是不是换了存档（换了就整份重推并发 CHAT_CHANGED，见 syncEpoch）
        if (rec.booted && (rec.epoch !== persist.epoch || pendingOpen)) syncEpoch(rec);
        else flushScripts();
        paintButtons();
        return;
    }
    const w = wanted();
    if (typeof w === 'string') { teardown(); runState = w; paintTab(); return; }
    build(w.list);
}

/**
 * 存档操作告诉这里「刚开了一个存档」（archive.js）：下一次 reconcile 整份重推并发酒馆的那组事件（见 syncEpoch）。
 * created：新对话（酒馆里新对话就是新聊天文件，发 CHAT_CREATED）；「原地换开场白」时存档 id 不变，也靠这个触发。
 * deleted：删掉了当前存档（先发 CHAT_DELETED(它的 id)）
 */
let pendingOpen = null;
export function noteChatOpened({ created = false, deleted = null } = {}) {
    if (!rec) return;
    pendingOpen = { created: created || pendingOpen?.created === true, deleted: deleted ?? pendingOpen?.deleted ?? null };
}

/** 「脚本」页改了脚本（开关、代码、名字、增删）：启用的脚本或它们的代码变了才重建 */
export function restartScripts() {
    if (repairing) return;
    enabledCache = { cardObj: null, scriptsRef: undefined, list: [] };
    const w = wanted();
    if (typeof w === 'string') { teardown(); runState = w; paintTab(); return; }
    if (rec && rec.cardId === persist.cardId && rec.cardObj === state.card && rec.sig === signature(w.list, w.trusted)) { flushScripts(); paintButtons(); return; }   // 只改了按钮之类：推过去、重画按钮排，不重建
    if (ui.switching) { reconcileScripts({ force: true }); return; }
    build(w.list);
}

// ───────────────────────────── 副本 ─────────────────────────────

/** 现在的上下文（脚本同步读的那些「不是聊天、不是变量」的东西）。不含任何接口 / 模型 / key 相关的东西 */
// worldbooks（2026-12）：书名信息，沙箱里同步的 getWorldbookNames / getCharWorldbookNames 等读它（ui/worldbook-host.js worldbookNamesNow；只有名字，没有条目）
const ctxNow = () => ({ name1: state.persona?.name ?? 'User', name2: card().name, chatId: persist.chatId ?? null, chatName: persist.chatMeta?.name ?? '', worldbooks: wbNames() });
function wbNames() { try { return worldbookNamesNow(); } catch (e) { console.error(e); return { names: [], global: [], primary: null, additional: [] }; } }

/** 要推的变量作用域：[推送用的键, 作用域] */
function varScopes(r) {
    const out = [['chat', { kind: 'chat' }], ['global', { kind: 'global' }]];
    // 角色卡 / 脚本变量要等 cardvars 读回来；没读回来就先不推（读回来后下一次 flush 会推）
    if (persist.cardVars !== undefined) {
        out.push(['character', { kind: 'character' }]);
        for (const id of r.ids) out.push([`s:${id}`, { kind: 'script', scriptId: id }]);
    }
    return out;
}

/** 算出要推的补丁（不发），以及推成功之后要记下的东西 */
function collectOps(r) {
    const ops = [];
    const chat = diffChat(r.shadow, state.chat);
    ops.push(...chat.ops);
    const pushed = [];
    for (const [key, scope] of varScopes(r)) {
        const v = readScope(scope);
        const json = JSON.stringify(v);
        if (r.pushed.get(key) === json) continue;
        ops.push(scope.kind === 'script' ? { op: 'vars', scope: 'script', id: scope.scriptId, value: v } : { op: 'vars', scope: scope.kind, value: v });
        pushed.push([key, json]);
    }
    let cardChanged = false;
    if (r.cardRef !== state.card || r.avatarRef !== state.avatar) {
        ops.push({ op: 'card', value: { raw: card().raw ?? null, avatar: state.avatar || '', name: card().name } });
        cardChanged = true;
    }
    const ctx = ctxNow();
    const ctxJson = JSON.stringify(ctx);
    if (ctxJson !== r.ctxJson) ops.push({ op: 'ctx', value: ctx });
    // 脚本按钮（第 4 期）：卡里这几个脚本现在的 button（「脚本」页改了、或宿主拒绝了脚本的改动时，把权威值推回去）
    const btnPushed = [];
    const tree = flattenScripts(cardScripts(state.card));
    for (const id of r.ids) {
        const s = tree.find(x => x.id === id);
        const value = { enabled: s?.button?.enabled !== false, buttons: cleanButtonList(s?.button?.buttons ?? []) };
        const j = JSON.stringify(value);
        if (r.pushedButtons.get(id) === j) continue;
        ops.push({ op: 'buttons', id, value });
        btnPushed.push([id, j]);
    }
    const theme = themeNow();
    const themeJson = JSON.stringify(theme);
    if (themeJson !== r.themeJson) { ops.push({ op: 'theme', value: theme }); r.iframe.style.colorScheme = theme.scheme; }
    const commit = () => {
        r.shadow = chat.shadow;
        for (const [k, j] of pushed) r.pushed.set(k, j);
        for (const [k, j] of btnPushed) r.pushedButtons.set(k, j);
        if (cardChanged) { r.cardRef = state.card; r.avatarRef = state.avatar; }
        r.ctxJson = ctxJson;
        r.themeJson = themeJson;
    };
    return { ops, commit };
}

function post(r, msg) {
    const win = r.iframe.contentWindow;
    if (!win) return false;
    // 用 iframe 自己的 structuredClone 克隆（脚本拿到的是它 realm 里的对象，改不到宿主的这份），桥同步送达（见文件头）
    const to = r.bridge?.toStub;
    if (typeof to !== 'function') return false;   // 桩还没起来（ready 之前不会走到这里）
    const full = { smalltalk: true, frameId: r.frameId, ...msg };
    let c;
    try { c = win.structuredClone(full); } catch (e) {
        if (msg.kind === 'result') { try { to(win.structuredClone({ smalltalk: true, frameId: r.frameId, kind: 'result', id: msg.id, ok: false, error: '宿主的返回值没法传给脚本（不能结构化克隆）' })); } catch { /* ignore */ } }
        console.error('推给脚本失败', e?.message ?? e);
        return false;
    }
    try { to(c); return true; } catch (e) { console.error('推给脚本失败', e?.message ?? e); return false; }
}

/** 把改动推给沙箱（同步做完）。没有沙箱 / 还没 boot / 卡已经换了：什么都不做 */
export function flushScripts() {
    flushQueued = false;
    const r = rec;
    if (!r || !r.booted || r.cardId !== persist.cardId) return;
    if (r.epoch !== persist.epoch) return;   // 换了存档：由 reconcileScripts 整份重推并发 CHAT_CHANGED
    const { ops, commit } = collectOps(r);
    if (!ops.length) return;
    if (post(r, { kind: 'sync', ops })) commit();
}

/** state.js save() 的回调：排一个微任务合并推送 */
persist.onSave = () => {
    try { queueFrameVars(); } catch (e) { console.error(e); }   // 前端卡的变量副本（ui/frame-host.js「前端卡的变量副本」）也在这里排
    if (!rec || flushQueued) return;
    flushQueued = true;
    queueMicrotask(flushScripts);
};

/** 某个作用域下次一定重推（变量写之后：不管宿主应用了还是拒绝了，沙箱里的乐观值都要换成权威值） */
function invalidateVars(r, scriptId) {
    r.pushed.delete('chat'); r.pushed.delete('global'); r.pushed.delete('character');
    if (scriptId) r.pushed.delete(`s:${scriptId}`);
}

/**
 * 只给脚本沙箱发一个事件（先推副本）。还没 boot 的沙箱收不到（那时脚本还没开始监听）。
 * 宿主自己的酒馆事件用 emitTavernEvent（沙箱 + 消息前端卡都发）；这个只给「前端卡 eventEmit 转过来的」用（前端卡那边 render.js 已经转发过）
 */
export function emitScriptEvent(name, ...args) {
    const r = rec;
    if (!r || !r.booted || r.cardId !== persist.cardId) return;
    if (r.epoch !== persist.epoch) syncEpoch(r);   // 换了存档还没来得及通知：先通知，再发这个事件
    else flushScripts();
    post(r, { kind: 'event', name: String(name), args });
}

/**
 * 宿主发一个酒馆事件（第 3 期，方案 §1.4；事件名、参数照酒馆 1.19.0 public/script.js）：脚本沙箱和消息里的前端卡【统一从这里发】。
 * 沙箱先推副本再发（回调里同步读到新值）；前端卡只发给 eventOn 订阅了这个名字的 iframe（render.js emitFrameEvent），
 * 前端卡读数据本来就是 RPC 到宿主现取，所以读到的也是新值。发事件不碰 DOM，前端卡不会因此重画。
 */
export function emitTavernEvent(name, ...args) {
    emitScriptEvent(name, ...args);
    try { flushFrameVars(); emitFrameEvent(String(name), args); } catch (e) { console.error(e); }   // 先推变量副本：回调里同步读到新的
}

/**
 * STREAM_TOKEN_RECEIVED(到目前为止的全文)：酒馆每收到一段就发一次；我们最多 100ms 一次（流式时每秒可能几十段，
 * 每次都要推一遍最后一楼的副本），最后一段一定发（generateReply 结束时 flushStreamToken）
 */
let streamLast = 0, streamTimer = null, streamPending = null;
export function emitStreamToken(text) {
    streamPending = String(text);
    const wait = 100 - (Date.now() - streamLast);
    if (wait <= 0) { flushStreamToken(); return; }
    if (!streamTimer) streamTimer = setTimeout(flushStreamToken, wait);
}
export function flushStreamToken() {
    clearTimeout(streamTimer); streamTimer = null;
    if (streamPending === null) return;
    const t = streamPending;
    streamPending = null;
    streamLast = Date.now();
    emitTavernEvent('stream_token_received', t);
}
/**
 * 同一张卡换了存档 / 开了新对话：整份新聊天（和新的聊天变量、上下文）推过去，然后照酒馆 getChatResult 的顺序发：
 *   [CHAT_DELETED(旧存档 id)]、CHAT_CHANGED(存档 id)、[新对话：CHAT_CREATED]、[聊天只有 1 楼：MESSAGE_RECEIVED(0,'first_message')、CHARACTER_MESSAGE_RENDERED(0,'first_message')]
 * （酒馆每次打开聊天、只有一楼时都发 first_message 那两个，不只是新对话）
 */
function syncEpoch(r) {
    r.epoch = persist.epoch;
    r.shadow = null;
    const p = pendingOpen;
    pendingOpen = null;
    const { ops, commit } = collectOps(r);
    if (post(r, { kind: 'sync', ops })) commit();
    const send = (name, ...args) => { post(r, { kind: 'event', name, args }); try { emitFrameEvent(name, args); } catch { /* ignore */ } };
    if (p?.deleted) send('chat_deleted', p.deleted);
    send('chat_id_changed', persist.chatId);
    if (p?.created) send('chat_created');
    if (state.chat.length === 1) { send('message_received', 0, 'first_message'); send('character_message_rendered', 0, 'first_message'); }
}

/** 消息里的前端卡 eventEmit 了一个事件：也发给脚本（frame-host.js eventEmit 调） */
export function forwardFrameEvent(name, args) {
    emitScriptEvent(name, ...(Array.isArray(args) ? args : []));
}

// ───────────────────────────── 收消息 ─────────────────────────────

/** 一个沙箱 10 秒里最多记 60 条日志（死循环里 console.error 的脚本不能把日志刷屏、把别的脚本的日志挤掉） */
function logAllowed(r) {
    const now = Date.now();
    while (r.logTimes.length && now - r.logTimes[0] > 10000) r.logTimes.shift();
    if (r.logTimes.length >= 60) {
        if (!r.logMuted) { r.logMuted = true; frameHost.log({ scriptId: null, scriptName: '脚本沙箱', cardId: r.cardId, level: 'warn', text: '脚本的日志太多，10 秒内的后续日志已省略' }); }
        return false;
    }
    r.logMuted = false;
    r.logTimes.push(now);
    return true;
}

function scriptLog(r, scriptId, level, text) {
    if (r !== rec || !logAllowed(r)) return;
    const name = scriptId === null ? '脚本沙箱' : (r.scripts.get(scriptId)?.name ?? scriptId);
    frameHost.log({ scriptId, scriptName: name, cardId: r.cardId, level, text: scrubSecrets(text) });
}

/** 每个脚本 iframe 每秒最多处理 200 条消息（RPC、日志……），多的直接丢掉并记一条（去重）：写坏的脚本用循环狂发时主页面不能被拖死 */
function rateOk(r) {
    const sec = Math.floor(Date.now() / 1000);
    if (r.rate.sec !== sec) { r.rate.sec = sec; r.rate.n = 0; }
    if (++r.rate.n <= 200) return true;
    if (!r.rate.said) { r.rate.said = true; frameHost.log({ scriptId: null, scriptName: '脚本沙箱', cardId: r.cardId, level: 'warn', text: '脚本 1 秒内发来的调用超过 200 次，多出来的已丢弃（这条只记一次）' }); }
    return false;
}

/** 桩经桥发来的一条消息（receive 已经克隆过）。frameId、格式、白名单、限频照样过 */
function dispatch(r, raw) {
    if (r !== rec) return;
    if (!raw || typeof raw !== 'object' || raw.smalltalk !== true || raw.frameId !== r.frameId) return;
    const d = parseSandboxMessage(raw, r.ids);
    if (!d || !rateOk(r)) return;
    if (d.kind === 'ready') void sendBoot(r);
    else if (d.kind === 'log') scriptLog(r, d.scriptId, d.level, d.text);
    else if (d.kind === 'status') { r.status.set(d.scriptId, { status: d.status, text: d.text }); paintTab(); }
    else if (d.kind === 'call') void handleCall(r, d);
    else if (d.kind === 'mvuDone') mvuDone(r, d);
}

/** 脚本改了自己的按钮（replaceScriptButtons 等）：写回卡里的脚本（card.scripts，第一次改时整棵树拷进去），存盘，重画按钮排。不重建沙箱 */
function setScriptButtons(r, scriptId, list) {
    if (typeof scriptId !== 'string') throw new Error('Juttu 没法确定是哪个脚本在调用');
    const why = r.cardId !== persist.cardId ? '角色卡已经换了' : ui.switching ? '正在切换存档' : restoreActive() ? '正在恢复，请稍等'
        : persist.stopped ? '已停止保存' : persist.readOnly ? '这个标签页是只读的' : null;
    if (why) throw new Error(`按钮没有改：${why}`);
    const buttons = cleanButtonList(Array.isArray(list) ? list : []);
    const s = flattenScripts(ownScriptTree()).find(x => x.id === scriptId);
    if (!s) throw new Error('这个脚本已经不在卡里了');
    if (JSON.stringify(cleanButtonList(s.button?.buttons ?? [])) === JSON.stringify(buttons)) return;   // 酒馆助手：一样就不改
    s.button = { ...(s.button ?? { enabled: true }), buttons };
    save();
    paintButtons();
    try { renderScriptsTab(); } catch { /* 页签没开 */ }
}

async function sendBoot(r) {
    if (r.booted) return;
    try { await cardVarsReady(); } catch (e) {
        scriptLog(r, null, 'error', `没有启动脚本：${e.message}`);
        return;
    }
    if (r !== rec || r.booted) return;
    r.epoch = persist.epoch;
    r.shadow = null;
    const { ops, commit } = collectOps(r);
    const scripts = r.list.map(s => bootScript(s));
    r.booted = true;
    // 脚本用的是浏览器真的 localStorage（和主页面同源，和酒馆里一样）。以前沙箱里的替身存在 cardvars.storage，那份数据还在存储 / 备份里（没人再读）
    if (post(r, { kind: 'boot', ops, scripts, mvu: r.mvu })) commit();
    drainMvuWaiting();
}

/**
 * 一个脚本 → boot 里的样子（2026-12 起多了 MVU 和远程 import 的处理，规则见 mvu-detect.js）：
 *   - MVU 本体（一行 import MagVarUpdate 的地址 / 整份打包代码）：不加载它的远程代码。只有那几条 import → skip（整个不跑），
 *     还有别的代码 → 去掉那几条 import（等长空白，行号不变）照常跑。note 显示在状态点上「MVU：内置实现」。
 *   - remote：代码里别的远程 import 的地址。沙箱拿它把「远程模块里调 getScriptId / 抛错」认到这个脚本头上（错误栈里只有远程地址，没有 blob 地址）
 */
function bootScript(s) {
    const code = stripCodeFence(s.content);
    const base = { id: s.id, name: s.name, info: s.info, button: s.button };
    const k = mvuScriptKind(code);
    if (k.kind === 'bundle' || (k.kind === 'import' && k.only)) return { ...base, code: '', skip: true, note: 'MVU：内置实现' };
    const run = k.kind === 'import' ? k.code : code;
    const remote = [...new Set(remoteImports(run).map(x => x.url).filter(u => !isMvuUrl(u)))].slice(0, 50);
    return { ...base, code: run, remote, ...(k.kind === 'import' ? { note: 'MVU：内置实现（其余代码照常运行）' } : {}) };
}

// ───────────────────────────── MVU 那一遍（2026-12，ui/mvu-sync.js 发起） ─────────────────────────────
// 宿主先自己算（没有监听器的结果，和回复同一次落盘），然后请沙箱带着卡脚本的监听器（变量守卫、MVU zod……）再算一遍，结果回来再盖上。
// 这里只管传话：{kind:'mvuRun', id, op, …} 发进去，等 {kind:'mvuDone', id, ok, results}。沙箱没起来 / 不用 MVU / 超时 / 被拆 → null（调用方保留宿主的结果）。
// 沙箱还在建（刚换卡 / 刚打开存档）：请求先排着，boot 之后发；排到超时就当失败。

const mvuWaiting = [];   // {cardId, payload, resolve, deadline, timer}

/**
 * @param {Object} payload  {op: 'run' | 'init', …}（形状见 script-stub.js「MVU」的 mvuRun）
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok: boolean, results?: any[], error?: string, timeout?: boolean} | null>}  null = 没有第二遍可做；{timeout: true} = 发出去了、没等到
 */
export function requestMvu(payload, timeoutMs = 15000, { any = false } = {}) {
    // any：不要求这张卡用 MVU（世界书事件 WORLDINFO_ENTRIES_LOADED 也走这条通道，ui/worldbook-host.js wiEntriesForSend）
    return new Promise(resolve => {
        // 保险箱锁着 / 只读 / 停止保存 / 恢复中：卡的脚本不跑（同 wanted() 的前几条），这一遍不做
        if (!gateOpen() || !state.card || !persist.cardId || persist.readOnly || persist.stopped || persist.paused || restoreActive()) return resolve(null);
        const deadline = Date.now() + timeoutMs;
        const r = rec;
        if (r && r.cardId === persist.cardId && r.cardObj === state.card) {
            if (!r.mvu && !any) return resolve(null);
            if (r.booted) return sendMvu(r, payload, resolve, deadline);
        } else if (!enabledNow().length || !trustedNow()) return resolve(null);   // 这张卡没有启用的脚本 / 没放行（2026-12-17 起不跑）：不会有沙箱，别排队空等
        const w = { cardId: persist.cardId, payload, resolve, deadline, timer: 0, any };
        w.timer = setTimeout(() => { const at = mvuWaiting.indexOf(w); if (at >= 0) mvuWaiting.splice(at, 1); resolve(null); }, timeoutMs);
        mvuWaiting.push(w);
    });
}
function sendMvu(r, payload, resolve, deadline) {
    const id = ++r.mvuSeq;
    // 超时：告诉调用方是「超时」而不是「没有沙箱」（ui/mvu-sync.js 记下没补上的楼，下一遍一起重算）
    const timer = setTimeout(() => { if (r.mvuPending.delete(id)) resolve({ ok: false, timeout: true, error: '沙箱超时没算完' }); }, Math.max(0, deadline - Date.now()));
    r.mvuPending.set(id, { resolve, timer });
    flushScripts();   // 先推副本（沙箱里的监听器同步读到的是现在的聊天和变量）
    if (!post(r, { kind: 'mvuRun', id, ...payload })) { clearTimeout(timer); r.mvuPending.delete(id); resolve(null); }
}
/** boot 之后：把排着的、属于这个沙箱的那张卡的请求发出去（不用 MVU 的沙箱 → 都当失败） */
function drainMvuWaiting() {
    const r = rec;
    for (const w of mvuWaiting.splice(0)) {
        clearTimeout(w.timer);
        if (!r || r.cardId !== w.cardId || (!r.mvu && !w.any) || Date.now() >= w.deadline) { w.resolve(null); continue; }
        sendMvu(r, w.payload, w.resolve, w.deadline);
    }
}
/** 沙箱回来的结果 */
function mvuDone(r, d) {
    const p = r.mvuPending.get(d.id);
    if (!p) return;
    r.mvuPending.delete(d.id);
    clearTimeout(p.timer);
    p.resolve(d);
}

/** 会改聊天 / 触发生成的调用：日志里记一行（用户能看到是谁在改、是谁在花额度）。变量写太频繁，不记 */
const LOGGED_CALLS = new Set(['setChatMessages', 'setChatMessage', 'createChatMessages', 'deleteChatMessages', 'triggerSlash']);
const VAR_CALLS = new Set(['replaceVariables', 'insertOrAssignVariables', 'insertVariables', 'deleteVariable']);

function shortArgs(args) {
    let s;
    try { s = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(', '); } catch { s = '…'; }
    return s.length > 160 ? s.slice(0, 160) + '…' : s;
}

async function handleCall(r, d) {
    const reply = (ok, v) => {
        if (r !== rec) return;
        post(r, ok ? { kind: 'result', id: d.id, ok: true, value: v } : { kind: 'result', id: d.id, ok: false, error: scrubSecrets(String(v)) });
    };
    if (d.reject) {
        scriptLog(r, d.scriptId, 'unimplemented', `${d.method}：${d.reject}`);
        return reply(false, d.reject);
    }
    const ctx = { kind: 'script', cardId: r.cardId, scriptId: d.scriptId, scriptName: d.scriptId === null ? '脚本沙箱' : r.scripts.get(d.scriptId)?.name };
    if (d.method === 'reloadIframe') {
        scriptLog(r, d.scriptId, 'call', 'reloadIframe()：重新运行这张卡的全部脚本');
        reply(true, undefined);
        setTimeout(() => { if (r === rec) reconcileScripts({ force: true }); }, 0);
        return;
    }
    if (d.method === 'eventEmit') {
        // 转给消息里的前端卡（沙箱里的脚本自己已经在本地分发过了）
        const [name, ...rest] = d.args;
        if (typeof name === 'string') { try { emitFrameEvent(name, rest); } catch { /* 前端卡收不到就算了 */ } }
        if (name === 'worldinfo_force_activate') { try { noteForceActivate(rest[0]); } catch (e) { console.error(e); } }   // 酒馆 world-info.js 自己监听这个事件：下一次扫描强制激活
        return reply(true, undefined);
    }
    if (d.method === 'replaceScriptButtons') {
        try {
            const v = setScriptButtons(r, d.scriptId, d.args[0]);
            flushScripts();
            reply(true, v);
        } catch (err) {
            const text = String(err?.message ?? err);
            scriptLog(r, d.scriptId, 'warn', `改按钮没有执行：${text}`);
            r.pushedButtons.delete(d.scriptId);   // 把权威的按钮推回去（桩里先改了的要换回来）
            flushScripts();
            reply(false, text);
        }
        return;
    }
    if (d.method === 'toastr') {
        // 提示条按沙箱限频：10 秒最多 5 条，多的只记日志
        const now = Date.now();
        r.toastTimes = r.toastTimes.filter(t => now - t < 10000);
        if (r.toastTimes.length >= 5) { scriptLog(r, d.scriptId, 'info', `提示条太多，没显示：${String(d.args[1] ?? '').slice(0, 200)}`); return reply(true, undefined); }
        r.toastTimes.push(now);
    }
    if (LOGGED_CALLS.has(d.method)) scriptLog(r, d.scriptId, 'call', `${d.method}(${shortArgs(d.args)})`);
    try {
        const value = await callHost(d.method, d.args, ctx);
        if (r !== rec) return;
        if (VAR_CALLS.has(d.method)) invalidateVars(r, d.scriptId);
        flushScripts();
        reply(true, value);
    } catch (err) {
        if (r !== rec) return;
        const text = String(err?.message ?? err);
        if (!/没有执行/.test(text)) scriptLog(r, d.scriptId, 'error', `${d.method} 失败：${text}`);   // 「没有执行」的原因宿主方法已经记过了
        if (VAR_CALLS.has(d.method)) invalidateVars(r, d.scriptId);
        flushScripts();
        reply(false, text);
    }
}

// ───────────────────────────── 给「脚本」页的 ─────────────────────────────

/** 现在整体的运行状态：'running' | 'nocard' | 'none'（没有启用的脚本）| 'untrusted'（没放行，不跑）| 'readonly' | 'stopped' | 'restoring' | 'locked' */
export const scriptsRunState = () => runState;

/**
 * 一个脚本的运行状态：'running' | 'loading' | 'error' | 'off'（没启用 / 不在这个沙箱里）| 'readonly' | 'stopped' | 'restoring'
 * @returns {{status: string, text: string}}
 */
export function scriptStatus(id) {
    if (runState === 'readonly' || runState === 'stopped' || runState === 'restoring') return { status: runState, text: '' };
    if (runState === 'untrusted') return { status: enabledNow().some(s => s.id === id) ? 'untrusted' : 'off', text: '' };   // 启用了、只是没放行：「未运行」
    if (!rec || rec.cardId !== persist.cardId || !rec.status.has(id)) return { status: 'off', text: '' };
    return rec.status.get(id);
}

/** 测试 / 调试用：现在有没有沙箱、属于哪张卡、装了哪些脚本 */
export function scriptSandboxInfo() {
    return { live: !!rec, cardId: rec?.cardId ?? null, ids: rec ? [...rec.ids] : [], booted: !!rec?.booted, runState,
        trusted: !!rec?.trusted, lastRestore: lastRestore ? { ...lastRestore } : null, lastCheck: lastCheck ? [...lastCheck] : null, reloadPending,
        watching: !!rec?.snap?.mo, themeLink: themeLinkInfo(),
        frames: document.querySelectorAll('iframe.script-sandbox').length };
}

/** 按钮排要画的：沙箱在跑时，按「脚本」页的顺序，每个运行中的脚本 {id, name, buttons: 看得见的按钮名}（button.enabled 关着的整组不要） */
export function runningButtons() {
    if (!rec || rec.cardId !== persist.cardId || runState !== 'running') return [];
    const tree = flattenScripts(cardScripts(state.card));
    const out = [];
    for (const s of rec.list) {
        const cur = tree.find(x => x.id === s.id);
        if (!cur || cur.button?.enabled === false) continue;
        const names = cleanButtonList(cur.button?.buttons ?? []).filter(b => b.visible).map(b => b.name);
        if (names.length) out.push({ id: s.id, name: cur.name || '(未命名)', buttons: names });
    }
    return out;
}
/** 点了脚本按钮：发事件（酒馆助手：eventSource.emit(按钮事件名)，不带参数、不管有没有人订阅） */
export function clickScriptButton(scriptId, eventName) {
    if (!rec || !rec.ids.has(scriptId)) return;
    emitTavernEvent(eventName);
}
function paintButtons() { try { renderScriptButtons(); } catch (e) { console.error(e); } }

let paintQueued = false;
function paintTab() {
    if (paintQueued) return;
    paintQueued = true;
    queueMicrotask(() => { paintQueued = false; try { paintScriptStatus(); } catch (e) { console.error(e); } });
}
