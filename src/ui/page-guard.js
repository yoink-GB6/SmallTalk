// 「应用全局美化」（直通模式，ui/script-host.js）的「拆干净」：脚本运行期间对主页面做的改动，拆掉 iframe 之后由我们撤销；
// 撤不掉的（或撤完一查还有残留）告诉调用方，由它自动刷新页面（script-host.js scheduleTrustedReload）。
//
// 背景（2026-12-12 实测，browser-tests/trusted-leave-ui.mjs、夹具 test/fixtures/mini-card-trusted-leave.json）：
//   移除同源 iframe 时它的 pagehide 同步触发（回调里还能改主页面）；之后它的代码就再也跑不起来了——不只是它自己 window 上的定时器 / rAF，
//   连它挂在【主页面】上的东西也一样：parent.setInterval(fn)、parent.requestAnimationFrame(fn)、new parent.MutationObserver(fn)、
//   parent.addEventListener('resize', fn)、主页面 document 上的点击监听、iframe 里那份 jQuery 绑在主页面上的事件，都不再被调用
//   （回调函数属于已经卸载的那个文档，浏览器按规范不再调用它们）。所以拆完以后脚本不会再把东西改回去，我们只需要把它【已经做过的】撤掉。
//   例外是跑在主页面自己环境里的代码：脚本往主页面插 <script>（jQuery 的 .append('<script>') 也是）、用 parent.eval / new parent.Function 造的函数、
//   换掉主页面的全局函数 / 原型方法——这些拆了 iframe 也照样在。能发现的（插过 <script>、全局函数 / 原型被换）一律算「撤不掉」，刷新页面。
//
// 修之前的毛病（用户线上遇到的白屏）：脚本把 #sheld 设成 display:none、把输入区 #send_form 挪进自己加在 body 下的全屏容器、给 #chat 包了一层。
//   旧的兜底只看 html / head / body 的直接子节点：删掉它的全屏容器时把挪进去的 #send_form 一起删了，#sheld 的 display:none、#chat 外面那层都留着。
//
// 做法：建直通之前拍快照（snapshotPage）并开一个观察器（startPageWatch），拆的时候 restorePage 按快照撤销，最后 checkPage 查残留。
//   1. 我们的关键节点（RESCUE_IDS：顶栏、聊天区、输入区、右侧面板……）不在原来的父节点下了 → 放回原位（快照时记下的父节点和后面的兄弟）。
//      先做这一步：脚本可能把它们挪进了自己的容器，下一步删容器时会被一起删掉。
//   2. 容器（html / head / body、关键节点 KEY_IDS、留给脚本的空位 SLOT_IDS）里新加的直接子节点删掉。
//      「新加的」= 快照时页面上没有这个节点、也不是我们自己建的（dom.js h() 建的元素都登记过）。快照时就在页面上的节点被挪进来不删（我们自己会挪，
//      比如手机 Settings 把右侧面板的 #tab-xxx 挪进手机、关掉再挪回来）。只看直接子节点：脚本往别处深处塞的普通节点不管（会随重画消失或无害），
//      样式表 / iframe 例外（第 5 条）。
//   3. html / body / 关键节点 / 空位上的 class、属性、行内样式（含 :root 上的 CSS 变量）：恢复成快照时的样子，我们自己运行中会改的那几样除外（OWN_*、KEY_OWN）。
//      html / body 上被删掉的 class 不补（分不清是谁删的）；关键节点和空位上的 class 只有我们写，删了的补回来。
//   4. <head> 里原有的节点（标题、theme-color、样式表……）：属性、文字（<style> / <title>）恢复；它们的样式表被 insertRule / deleteRule 改过、
//      或被设了 disabled：<style> 重新解析一遍文字（规则就回到原样），<link> 的规则被改过算「撤不掉」。
//   5. 页面任何地方（.mes_text 里除外——那是楼层内容，归渲染管）新加的 <style> / <link rel=stylesheet> / <iframe> / <object> / <embed>：删掉。
//   6. document.adoptedStyleSheets 换回快照时那几张。
//   7. 运行期间被设过 on* 属性（onclick="…" 这种字符串处理函数在主页面环境里编译，拆了 iframe 也照样能跑）的元素：去掉这些属性。
//   8. 撤不掉、要刷新的（hard）：运行期间页面里插过 <script>；全局函数 / 原型方法被换（WATCH_GLOBALS、PROTO_OF，能恢复的先恢复）；
//      新加了主页面环境里的全局函数；html / head / body 被整个换掉；关键节点上被挂了 shadow root；网址的路径被改；<link> 样式表的规则被改。
// 撤完之后 script-host.js 再把我们自己的状态重新应用一遍（主题、顶栏跟色、楼层整体重画），然后调 checkPage 查残留：
//   顶栏 / 聊天区 / 输入区是不是看得见、有正常大小；页面上有没有来路不明的大块遮挡（不是快照时就有的、不是我们建的、position fixed / absolute、
//   盖住视口四分之一以上、看得见且挡点击或不透明）。查出问题同样交给调用方刷新页面。
//
// 「我们自己会改的」（运行中合法改动，不能当成脚本的撤掉）：body 的 panel-collapsed（drawer.js）、#inspector 的 data-drawer（drawer.js）和 data-swipe-*（drawer-swipe.js），
//   html 的 data-theme（theme.js）、主题装饰图那几个属性和变量（themes.js 的 DECO_*：--deco-pick、data-deco-fit / -pos / -raw）、data-hide-floor（tab-misc.js）、data-vault-locked（vault-boot.js）、
//   data-boot-cover（phone.js）、行内的 --topbar-h（drawer.js）；顶栏的 --topbar-bg / data-topbar-tone（topbar-tint.js）、data-theme-linked
//   （theme-link.js；它写的变量在 restorePage 之前已经由 stopThemeLink 撤掉）。新加这类东西时要记得加进下面的名单
//   （browser-tests/trusted-leave-ui.mjs 的「什么都不改的直通卡」一段会抓到漏掉的：那段要求撤销计数全是 0）。
// 不处理（推断，没有做成测试）：手机壳内部被改过的样子（各应用进入时自己重画）；同一个父节点里关键节点之间的先后顺序被调换；
//   脚本写进真 localStorage 的东西（和酒馆里一样，那是它自己的数据）；customElements.define 注册的自定义元素（注册表撤不掉、也查不到）；
//   用 parent.eval / new parent.Function / parent.setTimeout('字符串') 在主页面环境里跑代码但没留下全局函数——查不到。
// UI 模块之间有循环依赖：这个文件顶层不调用任何从兄弟 ui 模块导入的函数。

import { isOwnNode } from './dom.js';
import { DECO_VAR, DECO_ATTRS } from '../themes.js';

const OWN_CLASSES = new Set(['panel-collapsed']);
// 主题装饰图的属性 / 变量：所有主题共用一套固定的名字（themes.js 的 DECO_*，2026-12-16 起；以前要从每套主题的 decoPick 里收集各自的名字）
const OWN_ATTRS = new Set(['data-theme', 'data-hide-floor', 'data-vault-locked', 'data-boot-cover', 'data-boot-splash', 'data-boot-fade', 'data-boot-finish', ...DECO_ATTRS]);
const OWN_PROPS = new Set(['--topbar-h', '--splash-from', '--splash-ty', '--splash-dur', DECO_VAR]);
/** 留给脚本的空位（index.html 里的空容器，酒馆页面上同名的元素）：我们自己从来不往里放东西 */
export const SLOT_IDS = ['leftSendForm', 'rightSendForm', 'bg1'];
/** 关键节点：class / 属性 / 行内样式恢复，新加的直接子节点删掉 */
const KEY_IDS = ['top-bar', 'layout', 'sheld', 'chat', 'send_form', 'inspector', 'tabs'];
/** 关键节点上我们自己运行中会改的 */
const KEY_OWN = { 'top-bar': { attrs: new Set(['data-topbar-tone', 'data-theme-linked']), props: new Set(['--topbar-bg']) },
    sheld: { classes: new Set(['has-card-bg']) },   // 角色卡背景图（card-bg.js）：运行中可能设 / 清，也可能刚切到另一张卡
    inspector: { classes: new Set(['has-card-bg']), props: new Set(['--cbg-frost']),   // 同上：窄屏抽屉的假亚克力
        attrs: new Set(['data-drawer', 'data-swipe-armed', 'data-swipe-dragging']) } };   // 窄屏抽屉的开合（drawer.js）、左右滑切页签（drawer-swipe.js）
/** 被挪走 / 删掉要放回原位的（按文档顺序：外层先放回，里层才找得到父节点） */
const RESCUE_IDS = ['top-bar', 'layout', 'sheld', 'chat-info', 'chat', 'script-buttons', 'send_form', 'leftSendForm', 'send_textarea', 'rightSendForm', 'send_but',
    'inspector', 'tabs', 'bg1', 'toasts', 'phone', 'custom-style'];
/** 要看得见、有大小的（checkPage） */
const VISIBLE_IDS = ['top-bar', 'sheld', 'chat', 'send_form'];
/** 盯着被换掉没有的全局（window 自己的属性） */
const WATCH_GLOBALS = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame',
    'queueMicrotask', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'postMessage', 'open', 'eval', 'Function', 'Object', 'Array', 'Promise', 'JSON',
    'Reflect', 'Proxy', 'structuredClone', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'Node', 'Element', 'HTMLElement', 'Document',
    'HTMLIFrameElement', 'HTMLScriptElement', 'Request', 'Response', 'Headers', 'Blob', 'URL', 'crypto', 'indexedDB', 'localStorage', 'sessionStorage',
    'navigator', 'customElements', 'getComputedStyle', 'matchMedia', 'atob', 'btoa', 'TextEncoder', 'TextDecoder', 'CSSStyleSheet', 'DOMParser', 'Worker',
    'BroadcastChannel', 'location', 'document', 'history', 'console', 'alert', 'confirm', 'prompt'];
/** 盯着原型（这些构造函数的 prototype 上的每个属性）和几个普通对象（JSON、Reflect、console 本身） */
const PROTO_OF = ['Object', 'Array', 'Function', 'String', 'Promise', 'EventTarget', 'Node', 'Element', 'HTMLElement', 'Document', 'Window', 'HTMLIFrameElement',
    'HTMLScriptElement', 'HTMLAnchorElement', 'HTMLFormElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Storage', 'XMLHttpRequest', 'WebSocket', 'Response',
    'Request', 'Headers', 'CSSStyleSheet', 'DOMTokenList', 'MutationObserver', 'IDBFactory', 'IDBObjectStore', 'Crypto', 'SubtleCrypto', 'Navigator', 'History',
    'DOMParser', 'Range', 'ShadowRoot', 'CustomElementRegistry', 'FormData', 'Blob', 'URL'];
const PLAIN_OBJECTS = ['JSON', 'Reflect', 'console'];
/** 页面任何地方新加的这几种节点都删（.mes_text 里的除外） */
const SWEEP_SEL = 'style, link[rel~="stylesheet"], iframe, object, embed';

function styleMap(el) {
    const m = new Map();
    for (let i = 0; i < el.style.length; i++) { const p = el.style[i]; m.set(p, [el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]); }
    return m;
}
function attrMap(el) {
    const m = new Map();
    for (const a of el.attributes) if (a.name !== 'class' && a.name !== 'style') m.set(a.name, a.value);
    return m;
}
/** 一张样式表的规则数（读不到 = -1）。只数条数：几千条规则全文序列化在手机上要上百毫秒 */
function ruleCount(sheet) {
    try { return sheet ? sheet.cssRules.length : -1; } catch { return -1; }
}
const pathOf = href => { try { const u = new URL(href); return u.origin + u.pathname + u.search; } catch { return String(href); } };

/** 属性描述符的「身份」：值 / getter / setter 都是同一个才算没变 */
const sameDesc = (a, b) => (!a && !b) || (!!a && !!b && a.value === b.value && a.get === b.get && a.set === b.set);
function descMap(obj) {
    const m = new Map();
    for (const k of Reflect.ownKeys(obj)) { try { m.set(k, Object.getOwnPropertyDescriptor(obj, k)); } catch { /* 读不了就不管它 */ } }
    return m;
}
function snapshotGlobals(win) {
    const g = { win: new Map(), objs: [], keys: null };
    for (const k of WATCH_GLOBALS) { try { g.win.set(k, Object.getOwnPropertyDescriptor(win, k)); } catch { /* ignore */ } }
    for (const n of PROTO_OF) { const p = win[n]?.prototype; if (p) g.objs.push([`${n}.prototype`, p, descMap(p)]); }
    for (const n of PLAIN_OBJECTS) { const o = win[n]; if (o && typeof o === 'object') g.objs.push([n, o, descMap(o)]); }
    try { g.keys = new Set(Reflect.ownKeys(win)); } catch { g.keys = null; }
    return g;
}
/** 全局 / 原型被换掉的列表（顺手把能恢复的恢复成原来的；不管恢复成没成，都算撤不掉——它可能已经被调用过、被别处存了引用） */
function checkGlobals(win, g) {
    const bad = [];
    const put = (obj, k, d) => { try { if (d) Object.defineProperty(obj, k, d); else delete obj[k]; } catch { /* 不可配置的：恢复不了 */ } };
    for (const [k, d0] of g.win) {
        let d1;
        try { d1 = Object.getOwnPropertyDescriptor(win, k); } catch { continue; }
        if (!sameDesc(d0, d1)) { bad.push(`window.${k}`); put(win, k, d0); }
    }
    for (const [name, obj, m0] of g.objs) {
        const m1 = descMap(obj);
        for (const [k, d0] of m0) if (!sameDesc(d0, m1.get(k))) { bad.push(`${name}.${String(k)}`); put(obj, k, d0); }
        for (const k of m1.keys()) if (!m0.has(k)) { bad.push(`${name}.${String(k)}（新加）`); put(obj, k, undefined); }
    }
    // 新加的全局：值是主页面环境里的函数（脚本用 parent.eval / new parent.Function 造的）或者是 getter / setter 才算；
    // iframe 里的函数（window.parent.xxx = () => …）、普通数据无害（拆了以后那些函数调不到 DOM 回调，也不会被我们的代码调用）
    if (g.keys) {
        let now = [];
        try { now = Reflect.ownKeys(win); } catch { /* ignore */ }
        for (const k of now) {
            if (g.keys.has(k)) continue;
            let d;
            try { d = Object.getOwnPropertyDescriptor(win, k); } catch { continue; }
            if (!d) continue;
            if (d.get || d.set || (typeof d.value === 'function' && d.value instanceof win.Function)) bad.push(`window.${String(k)}（新加）`);
        }
    }
    return bad;
}

/** 开始运行之前拍快照（直通的 iframe 建之前、我们自己的 Font Awesome 挂上去之前） */
export function snapshotPage(doc = document) {
    const win = doc.defaultView;
    const els = { html: doc.documentElement, head: doc.head, body: doc.body };
    for (const id of [...KEY_IDS, ...SLOT_IDS]) { const el = doc.getElementById(id); if (el) els[id] = el; }
    const snap = { doc, els, known: new WeakSet(), cls: {}, attrs: {}, style: {}, had: {}, places: [], head: [], adopted: [], href: String(win?.location?.href ?? ''),
        mo: null, sawScript: false, onAttr: new Set(), globals: null, shadow: new Map() };
    // 快照时页面上已有的节点（元素全部；容器的直接子节点里的文字节点也算）
    for (const el of doc.querySelectorAll('*')) snap.known.add(el);
    for (const k of ['html', 'head', 'body', ...KEY_IDS, ...SLOT_IDS]) for (const n of els[k]?.childNodes ?? []) snap.known.add(n);
    for (const k of ['html', 'body', ...KEY_IDS, ...SLOT_IDS]) {
        const el = els[k];
        if (!el) continue;
        snap.had[k] = { cls: el.hasAttribute('class'), style: el.hasAttribute('style') };
        snap.cls[k] = new Set(el.classList);
        snap.attrs[k] = attrMap(el);
        snap.style[k] = styleMap(el);
        snap.shadow.set(k, el.shadowRoot ?? null);
    }
    for (const id of RESCUE_IDS) {
        const el = doc.getElementById(id);
        if (!el?.parentNode) continue;
        const after = [];
        for (let n = el.nextSibling; n; n = n.nextSibling) after.push(n);
        snap.places.push({ el, parent: el.parentNode, after });
    }
    for (const el of els.head?.children ?? []) {
        snap.head.push({ el, attrs: attrMap(el), text: el.tagName === 'STYLE' || el.tagName === 'TITLE' ? el.textContent : null,
            rules: el.sheet ? ruleCount(el.sheet) : null, disabled: el.sheet ? el.sheet.disabled : null });
    }
    try { snap.adopted = [...doc.adoptedStyleSheets]; } catch { snap.adopted = null; }
    try { snap.globals = snapshotGlobals(win); } catch (e) { console.error('直通模式：全局快照失败', e); }
    return snap;
}

/** 处理观察器记下的变化：插过 <script>、设过 on* 属性 */
function noteRecords(snap, recs) {
    for (const r of recs) {
        if (r.type === 'attributes') {
            if (/^on/i.test(r.attributeName ?? '')) snap.onAttr.add(r.target);
            continue;
        }
        for (const n of r.addedNodes) {
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'SCRIPT' || (n.firstElementChild && n.getElementsByTagName('script').length)) snap.sawScript = true;
        }
    }
}

/**
 * 开始盯着整个页面（直通运行期间）：只为了记下「插过 <script>」「设过 on* 属性」这两件快照比不出来的事——jQuery 的 .append('<script>')
 * 会插进去马上又拿掉，拆的时候页面上已经看不到了。回调里只做很便宜的判断（楼层流式输出时也在跑）。普通卡（沙箱）不建这个观察器
 */
export function startPageWatch(snap) {
    if (!snap || snap.mo) return;
    snap.mo = new MutationObserver(recs => noteRecords(snap, recs));
    snap.mo.observe(snap.doc, { childList: true, subtree: true, attributes: true });
}

/** 把一个被挪走 / 删掉的关键节点放回快照时的位置（父节点里、快照时排在它后面的第一个还在原处的兄弟之前） */
function putBack(p) {
    if (!p.parent.isConnected || p.el.parentNode === p.parent) return false;
    const ref = p.after.find(n => n.parentNode === p.parent) ?? null;
    p.parent.insertBefore(p.el, ref);
    return true;
}

/**
 * 对照快照撤销（见文件头）。keep(node)：除了 h() 建的之外，还有哪些新节点要留着。
 * @returns {{nodes: number, classes: number, attrs: number, props: number, moved: number, sheets: number, hard: string[]}}
 *   各撤销了多少（日志 / 测试用）；hard = 撤不掉的（非空时调用方刷新页面）
 */
export function restorePage(snap, keep = () => false) {
    const out = { nodes: 0, classes: 0, attrs: 0, props: 0, moved: 0, sheets: 0, hard: [] };
    if (!snap) return out;
    const { doc, els } = snap;
    // 观察器收尾：iframe 移除时 pagehide 里脚本还能改页面，这些变化也要算进来（调用方先移除 iframe 再调这里）
    if (snap.mo) { noteRecords(snap, snap.mo.takeRecords()); snap.mo.disconnect(); snap.mo = null; }
    if (doc.documentElement !== els.html || doc.head !== els.head || doc.body !== els.body) out.hard.push('页面的 <html> / <head> / <body> 被整个换掉了');
    const isNew = n => !snap.known.has(n) && !isOwnNode(n) && !keep(n);
    // 1. 关键节点放回原位
    for (const p of snap.places) { try { if (putBack(p)) out.moved++; } catch (e) { out.hard.push(`#${p.el.id} 放不回原位（${e?.message ?? e}）`); } }
    // 2. 容器里新加的直接子节点
    for (const k of ['html', 'head', 'body', ...KEY_IDS, ...SLOT_IDS]) {
        const el = els[k];
        if (!el?.isConnected) continue;
        for (const n of [...el.childNodes]) {
            if (n === els.head || n === els.body || !isNew(n)) continue;
            if (n.nodeType === 3 && !n.data.trim()) continue;   // 空白文本节点：无害，不动
            n.remove();
            out.nodes++;
        }
    }
    // 3. class / 属性 / 行内样式
    for (const k of ['html', 'body', ...KEY_IDS, ...SLOT_IDS]) {
        const el = els[k];
        if (!el?.isConnected || !snap.cls[k]) continue;
        const top = k === 'html' || k === 'body';
        const ownCls = top ? OWN_CLASSES : (KEY_OWN[k]?.classes ?? new Set());
        const ownAttr = top ? OWN_ATTRS : (KEY_OWN[k]?.attrs ?? new Set());
        const ownProp = top ? OWN_PROPS : (KEY_OWN[k]?.props ?? new Set());
        for (const c of [...el.classList]) if (!snap.cls[k].has(c) && !ownCls.has(c)) { el.classList.remove(c); out.classes++; }
        if (!top) for (const c of snap.cls[k]) if (!ownCls.has(c) && !el.classList.contains(c)) { el.classList.add(c); out.classes++; }
        if (!el.classList.length && el.hasAttribute('class') && !snap.had[k].cls) el.removeAttribute('class');
        const before = snap.attrs[k], now = attrMap(el);
        for (const [name, v] of now) {
            if (ownAttr.has(name)) continue;
            if (!before.has(name)) { el.removeAttribute(name); out.attrs++; } else if (before.get(name) !== v) { el.setAttribute(name, before.get(name)); out.attrs++; }
        }
        for (const [name, v] of before) if (!ownAttr.has(name) && !now.has(name)) { el.setAttribute(name, v); out.attrs++; }
        const s0 = snap.style[k], s1 = styleMap(el);
        for (const [p, [v, pri]] of s1) {
            if (ownProp.has(p)) continue;
            const was = s0.get(p);
            if (!was) { el.style.removeProperty(p); out.props++; } else if (was[0] !== v || was[1] !== pri) { el.style.setProperty(p, was[0], was[1]); out.props++; }
        }
        for (const [p, [v, pri]] of s0) if (!ownProp.has(p) && !s1.has(p)) { el.style.setProperty(p, v, pri); out.props++; }
        if (!el.style.length && el.hasAttribute('style') && !snap.had[k].style) el.removeAttribute('style');
        if (el.shadowRoot && el.shadowRoot !== snap.shadow.get(k)) out.hard.push(`${k} 上被挂了 shadow root`);
    }
    // 4. <head> 里原有的节点：属性、文字、样式表
    for (const x of snap.head) {
        const el = x.el;
        if (!el.isConnected) continue;
        const now = attrMap(el);
        for (const [name, v] of now) if (!x.attrs.has(name)) { el.removeAttribute(name); out.attrs++; } else if (x.attrs.get(name) !== v) { el.setAttribute(name, x.attrs.get(name)); out.attrs++; }
        for (const [name, v] of x.attrs) if (!now.has(name)) { el.setAttribute(name, v); out.attrs++; }
        if (x.text !== null && el.textContent !== x.text) { el.textContent = x.text; out.nodes++; }
        if (x.rules === null || !el.sheet) continue;
        if (el.sheet.disabled !== x.disabled) { el.sheet.disabled = x.disabled; out.sheets++; }
        if (ruleCount(el.sheet) !== x.rules) {
            // <style> 重新解析：insertRule / deleteRule 的改动没了。要真的换一次子节点（文字为空时 textContent = '' 是空操作、不会重新解析）
            if (el.tagName === 'STYLE') { el.replaceChildren(doc.createTextNode(el.textContent)); out.sheets++; }
            else out.hard.push(`样式表 ${el.getAttribute('href') ?? el.id ?? ''} 的规则被改过`);
        }
    }
    // 5. 页面任何地方新加的样式表 / iframe / object / embed（楼层内容 .mes_text 里的不管）
    for (const n of [...doc.querySelectorAll(SWEEP_SEL)]) {
        if (!isNew(n) || n.closest('.mes_text') || n.hasAttribute('data-vault') || n.classList.contains('smalltalk-frontend-frame')) continue;   // 前端卡、保险箱的 iframe 是我们的
        n.remove();
        out.nodes++;
    }
    // 6. adoptedStyleSheets
    try {
        const a = doc.adoptedStyleSheets;
        if (snap.adopted && (a.length !== snap.adopted.length || a.some((s, i) => s !== snap.adopted[i]))) { doc.adoptedStyleSheets = snap.adopted; out.sheets++; }
    } catch { /* 不支持就没有可撤的 */ }
    // 7. on* 属性
    for (const el of snap.onAttr) {
        if (!el.isConnected || el.closest?.('.mes_text')) continue;
        for (const a of [...el.attributes]) if (/^on/i.test(a.name)) { el.removeAttribute(a.name); out.attrs++; }
    }
    snap.onAttr.clear();
    // 8. 撤不掉的
    if (snap.sawScript) out.hard.push('脚本往页面里插过 <script>（那段代码在主页面里运行，拆掉 iframe 也不会停）');
    if (snap.globals) { const bad = checkGlobals(doc.defaultView, snap.globals); if (bad.length) out.hard.push(`主页面的全局函数 / 原型被改过：${bad.slice(0, 5).join('、')}${bad.length > 5 ? ' 等' : ''}`); }
    if (pathOf(doc.defaultView.location.href) !== pathOf(snap.href)) out.hard.push('网址被改过');
    return out;
}

/** 元素看不看得见（自己和祖先都不是 display:none / visibility:hidden / opacity:0） */
function shown(el) {
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) return false;
    }
    return true;
}
const transparent = c => !c || c === 'transparent' || /^rgba\(.*,\s*0\)$/.test(c);

/**
 * 撤完、我们自己的状态也重新应用过之后查残留（见文件头）。
 * @returns {string[]} 问题列表（空 = 干净）
 */
export function checkPage(snap) {
    const doc = snap?.doc ?? document;
    const bad = [];
    for (const id of VISIBLE_IDS) {
        const el = doc.getElementById(id);
        if (!el?.isConnected) { bad.push(`#${id} 不在页面上`); continue; }
        const r = el.getBoundingClientRect();
        if (!shown(el) || r.width < 1 || r.height < 1) bad.push(`#${id} 看不见（${Math.round(r.width)}×${Math.round(r.height)}）`);
    }
    // 来路不明的大块遮挡：快照时不在、不是我们建的（连同我们建的节点里面的东西）、不在楼层内容和手机壳里
    const vw = doc.defaultView.innerWidth, vh = doc.defaultView.innerHeight;
    if (snap && doc.body) {
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_ELEMENT, {
            acceptNode: n => (isOwnNode(n) || n.id === 'phone' || n.classList.contains('mes_text') || n.hasAttribute('data-vault')) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
        });
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            if (snap.known.has(n)) continue;
            const cs = getComputedStyle(n);
            if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
            const r = n.getBoundingClientRect();
            const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)), hh = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
            if (w * hh < vw * vh * 0.25 || !shown(n)) continue;
            const blocks = cs.pointerEvents !== 'none';
            const paints = !transparent(cs.backgroundColor) || cs.backgroundImage !== 'none' || cs.backdropFilter !== 'none';
            if (blocks || paints) bad.push(`来路不明的大块元素 <${n.tagName.toLowerCase()}${n.id ? ' id=' + n.id : ''}${n.className && typeof n.className === 'string' ? ' class=' + n.className.slice(0, 40) : ''}>`);
            if (bad.length > 8) break;
        }
    }
    return bad;
}

// ───────── 自动刷新的落点和防打转（script-host.js scheduleTrustedReload 写，启动时 phone.js / script-host.js 读）─────────
// sessionStorage['smalltalk.trustedReload'] = {at, card, chat, draft, greeting, why, landed?}：只在这个标签页里、一次性。
//   刷新前写下目标（卡 id、存档 id；草稿 = chat null + draft true + 用的第几个开场白）。刷新后第一个读的人把 landed 记成 true，
//   这次加载里大家都拿到同一份（takeReloadLanding 按模块缓存）：手机不停在锁屏（phone.js openPhoneAtBoot；保险箱锁屏照旧），
//   目标是草稿的话 script-host.js 再开一次那张卡的新对话（存档本身由存储里的「当前卡 / 当前存档」带回来，刷新前已经 flushNow 过）。
//   防打转：同一个目标 60 秒内只自动刷新一次（reloadAllowed）。data-inventory.js LOCAL_STORAGE_PREFS 登记过。
export const RELOAD_KEY = 'smalltalk.trustedReload';
const LAND_MS = 30000;
const AGAIN_MS = 60000;
function readReload() {
    try { const v = JSON.parse(sessionStorage.getItem(RELOAD_KEY) || 'null'); return v && typeof v === 'object' && typeof v.at === 'number' ? v : null; } catch { return null; }
}
let landing;   // undefined = 这次加载还没读过
/** 这次加载是不是「全局美化撤不干净后的自动刷新」：是就返回落点 {card, chat, draft, greeting}，否则 null。一次加载里只读一次存储 */
export function takeReloadLanding(now = Date.now()) {
    if (landing !== undefined) return landing;
    landing = null;
    const v = readReload();
    if (v && !v.landed && now - v.at < LAND_MS && v.at - now < 1000) {
        landing = { card: typeof v.card === 'string' ? v.card : null, chat: typeof v.chat === 'string' ? v.chat : null, draft: v.draft === true,
            greeting: Number.isInteger(v.greeting) && v.greeting >= 0 ? v.greeting : 0 };
        try { sessionStorage.setItem(RELOAD_KEY, JSON.stringify({ ...v, landed: true })); } catch { /* ignore */ }
    }
    return landing;
}
/** 同一个目标 60 秒内刷新过了就不再刷（防打转） */
export function reloadAllowed(target, now = Date.now()) {
    const v = readReload();
    return !(v && v.card === (target.card ?? null) && v.chat === (target.chat ?? null) && now - v.at >= 0 && now - v.at < AGAIN_MS);
}
/** 刷新前记下目标 */
export function markReload(target, why = []) {
    try {
        sessionStorage.setItem(RELOAD_KEY, JSON.stringify({ at: Date.now(), card: target.card ?? null, chat: target.chat ?? null, draft: target.draft === true,
            greeting: target.greeting ?? 0, why: why.slice(0, 5).map(s => String(s).slice(0, 200)) }));
        return true;
    } catch { return false; }
}
/** 刷新页面（网址的路径被脚本改过就回到快照时的地址；不带 # 后面的部分，免得只是跳锚点不重新加载） */
export function reloadPage(href) {
    const want = pathOf(href);
    if (href && pathOf(location.href) !== want) location.replace(want);
    else location.reload();
}
