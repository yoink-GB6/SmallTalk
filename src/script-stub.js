// 酒馆助手脚本沙箱里运行的桩（docs/tavern-helper-plan.md §3.1、§3.2、§3.5；宿主一侧是 src/ui/script-host.js）。
//
// 一张卡一个沙箱（iframe sandbox="allow-scripts …"，绝不给 allow-same-origin），这张卡所有启用的脚本都在里面，共用一个 window（能互通）。
// scriptStubMain 是【自包含】函数：buildScriptSrcdoc 用 toString() 把它（连同 vars-ops.js / script-sync.js 的两个自包含工厂）
// 原样内联进 srcdoc，所以函数体里不能引用本模块的任何变量，也不能出现字面的 `</script` 或 `<!--`（test/script-stub.test.mjs 检查）。
//
// 启动顺序：
//   1. srcdoc 的 <head>：本桩（装好消息监听、存储替身、错误转发、全局 API）→ 库（jQuery、lodash、Vue、Font Awesome，和前端卡同一批本地文件）
//      → 一小段 __smalltalkLibsReady()：包一层 $ / jQuery（找酒馆页面元素的检测），告诉宿主 {kind:'ready'}。
//   2. 宿主回 {kind:'boot', ops, scripts}：ops 是整份副本（聊天、各作用域变量、卡、上下文），scripts 是 [{id, name, info, button, code}]。
//   3. 每个脚本一个 <script type="module" src="blob:…">（代码不经过 HTML 解析，`</script>` 不是问题；报错的 filename 就是这个 blob 地址，
//      于是知道是哪个脚本）。代码前面加【同一行】前缀 `const {getScriptId, eventOn, …} = __smalltalkApi("<脚本 id>");`（行号不变），
//      模块顶层的 const 遮住同名全局，函数里都闭包着这个脚本的 id——同一个 window 里各自的 getScriptId、日志归属、事件监听都分得开。
//      脚本自己也声明了同名的顶层变量时，把那个名字从前缀里去掉（否则重复声明报错），它用到时拿到的是全局版本（按调用栈认是谁）。
//   4. 全部加载完（成功或失败）后本地发一次 APP_READY。
//
// 原型验证（2026-11-23，无头 Edge 146 / Chromium，sandbox="allow-scripts" 的 srcdoc iframe，父页面是 http://127.0.0.1）：
//   - Blob URL 的 module 脚本能加载，地址是 blob:null/<uuid>；一个 blob 模块 import 另一个 blob 模块也行；
//   - 顶层抛错、语法错、顶层 await 之后抛错：window 的 error 事件都能收到，filename = 那个 blob 地址，lineno / colno 对；
//   - 相对路径的 import（'./x.js'）：解析失败，error 事件的 filename 是 about:srcdoc（不是 blob 地址）→ 按报错里的模块名去脚本代码里找是谁；
//   - import 外部地址失败（网络不通 / 没有跨域头）：<script> 元素上的 error 事件（没有 message）→ 按元素上的 data-script-id 归属；
//   - iframe 从 DOM 里移除时，里面会收到 pagehide（之后定时器全停）；unload 不会发。所以拆沙箱不用我们另外派发 pagehide；
//   - 沙箱里 localStorage / indexedDB.open 都抛 SecurityError，parent.document 抛跨源错误。
//   Firefox / Safari 手头没有，没验。
//
// 同步读（getChatMessages、getVariables、getLastMessageId、getCharData、SillyTavern.getContext()…）直接读本地副本 M。
// 写：改聊天的函数（酒馆助手里本来就返回 Promise）走 RPC；变量写（酒馆助手里是同步的）先改本地副本、立刻返回，同时 RPC 给宿主。
//   宿主是唯一权威：应用之后（或者拒绝了）先把这个作用域的权威值推过来、再回结果。同一作用域还有没回结果的写时，推来的值先存着，
//   等最后一个写回了结果再换上——不然「连写两次」时，第一次的回推会把第二次的乐观值盖掉一瞬间。

import { FRAME_LIBS, frameLibTag, embedJson } from './render.js';
import { varOpsFactory } from './vars-ops.js';
import { chatSyncFactory } from './script-sync.js';
import { STORAGE_LIMIT } from './cardvars.js';
import { mvuFactory } from './mvu.js';
import { mvuFormatsFactory } from './mvu-formats.js';
import { remoteImports, isMvuUrl } from './mvu-detect.js';

/**
 * @param {{frameId: string, unimplemented: Record<string, string>, versions: {helper: string, tavern: string}}} BOOT
 * @param {{varOps: ReturnType<import('./vars-ops.js').varOpsFactory>, sync: ReturnType<import('./script-sync.js').chatSyncFactory>}} LIB
 */
export function scriptStubMain(BOOT, LIB) {
    'use strict';
    var W = window;
    var HOST = W.parent;   // parent 是可以被改掉的属性，先抓住真正的父窗口
    var FRAME_ID = BOOT.frameId;
    // 遮蔽 parent（2026-12，产品负责人定的；和 frame-stub.js 同一做法）：酒馆助手的脚本 iframe 和酒馆同源，卡里大量写
    // window.parent.Mvu / window.parent.$ / window.parent.SillyTavern / parent.eventOn……沙箱里读真的 parent 只会拿到跨源错误。
    // 把 window.parent（裸写的 parent 也是它）换成沙箱自己的 window：这些写法拿到的就是这里提供的同名东西；parent.document 是沙箱自己的文档。
    // 不改变安全边界（没有 allow-same-origin）。桩自己和宿主通信只用上面抓住的 HOST，下面任何地方都不再读 window.parent。
    // top 是 [LegacyUnforgeable]，换不了：window.top.X 照旧是跨源错误。直通模式不换（同源 iframe，parent 就是真的主页面，和酒馆里一样）。
    if (BOOT.trusted !== true) { try { Object.defineProperty(W, 'parent', { get: function () { return W; }, set: function () {}, configurable: true, enumerable: true }); } catch (e) { /* 换不了就算了 */ } }
    var V = LIB.varOps;
    var applyOps = LIB.sync.applyOps;
    var hasOwn = Object.prototype.hasOwnProperty;

    /** 副本：宿主推来的，同步读函数只读它 */
    var M = { chat: [], vars: { chat: {}, global: {}, character: {}, script: Object.create(null) }, card: { raw: null, avatar: '', name: '' }, ctx: {} };
    var SCRIPTS = Object.create(null);   // 脚本 id → {id, name, info, button, code, url, status}
    var ORDER = [];
    var URL2ID = Object.create(null);    // blob 地址 → 脚本 id
    var booted = false, libsReady = false, bootData = null, appReadyFired = false;

    // 直通模式（「允许直接操作页面」，宿主一侧见 ui/script-host.js 文件头「直通模式」）：iframe 和主页面同源、不设沙箱。
    // 协议、副本、API 表面和沙箱完全同一套（就是这个函数），只换「传输」：不走 postMessage，宿主把一个桥对象挂在 iframe 元素上
    // （frameElement.__smalltalkBridge），两边直接调用——宿主 → 这里同步送达（副本补丁、RPC 结果当场生效；事件推迟到微任务里分发，
    // 免得脚本的回调在宿主自己的代码中间跑），这里 → 宿主由宿主排进微任务处理。同步读之前先让宿主把攒着的改动推过来（fresh），
    // 所以同步读真的是「现在」的值。只有沙箱才需要的替身（localStorage、原生对话框、新窗口、悬浮区的测量、找酒馆元素的检测）都不装。
    var TRUSTED = BOOT.trusted === true;
    var BRIDGE = null;
    if (TRUSTED) { try { BRIDGE = W.frameElement && W.frameElement.__smalltalkBridge; } catch (e) { BRIDGE = null; } }

    function post(msg) {
        msg.smalltalk = true;
        msg.frameId = FRAME_ID;
        // 直通：宿主那边当场做结构化克隆（参数里有函数 / DOM 节点时和 postMessage 一样同步抛 DataCloneError）
        if (TRUSTED) { if (!BRIDGE) throw new Error('Juttu：找不到宿主'); BRIDGE.receive(msg); return; }
        HOST.postMessage(msg, '*');
    }
    /** 直通模式：同步读之前让宿主把攒着的改动先推过来（同步送达）。沙箱模式什么都不做 */
    function fresh() {
        if (!TRUSTED || !BRIDGE || !booted) return;
        try { BRIDGE.pull(); } catch (e) { /* 宿主已经拆了 */ }
    }

    function toText(v) {
        try {
            if (v instanceof Error) return v.name + ': ' + v.message;
            if (typeof v === 'string') return v;
            if (typeof v === 'function') return '[function]';
            var s = JSON.stringify(v);
            return s === undefined ? String(v) : s;
        } catch (e) { return String(v); }
    }
    function argsText(args) {
        var parts = [];
        for (var i = 0; i < args.length; i++) parts.push(toText(args[i]));
        var s = parts.join(', ');
        return s.length > 300 ? s.slice(0, 300) + '…' : s;
    }

    // ───────── 日志（按脚本归属；宿主那边还会限频）─────────

    var logBudget = 2000;
    function log(sid, level, text) {
        if (logBudget <= 0) return;
        logBudget--;
        if (logBudget === 0) { text = '这个沙箱的日志太多，后续日志已省略'; sid = null; }
        try { post({ kind: 'log', scriptId: sid == null ? null : String(sid), level: level, text: String(text).slice(0, 2000) }); } catch (e) { /* 父窗口不在了 */ }
    }
    var said = Object.create(null);
    function logOnce(sid, level, text) {
        var k = String(sid) + '|' + text;
        if (said[k]) return;
        said[k] = 1;
        log(sid, level, text);
    }
    function nameOf(sid) { return sid != null && SCRIPTS[sid] ? (SCRIPTS[sid].name || '(未命名)') : '某个脚本'; }

    /**
     * 从错误栈里认出是哪个脚本（栈里有它的 blob 地址）；认不出 → null。
     * 2026-12：只有一行「import 远程地址」的脚本（MVU 生态常见），远程模块里调 getScriptId / 抛错时栈里只有远程地址、没有 blob 地址——
     * 宿主把每个脚本 import 的远程地址列在 boot 里（script-host.js bootScript 的 remote），这里按地址认回那个脚本。
     * 同一个地址被两个脚本 import 时（浏览器只加载一次），算第一个脚本的
     */
    var REMOTE2ID = Object.create(null);
    /**
     * 地址的规范写法（2026-12-12，对着一张真卡查出来的）：卡里 import 的地址常带中文路径（…/某某-动态世界书管理/index.js），
     * 浏览器加载时按 URL 规范把它百分号编码（%E8%B8%8F…），错误栈 / error 事件里的也是编码后的样子；原样拿卡里写的字去比永远对不上，
     * getScriptId 就认不出是哪个脚本。两边都过一遍 new URL().href（编码、去掉默认端口、补斜杠……和浏览器一致）再比
     */
    function canonUrl(u) {
        u = String(u || '');
        try { return new URL(u).href; } catch (e) { return u; }
    }
    function sidFromUrl(u) {
        u = String(u || '');
        if (URL2ID[u] !== undefined) return URL2ID[u];
        if (REMOTE2ID[u] !== undefined) return REMOTE2ID[u];
        var c = canonUrl(u);
        if (REMOTE2ID[c] !== undefined) return REMOTE2ID[c];
        return null;
    }
    function sidFromStack(stack) {
        var s = String(stack || '');
        var re = /(?:blob:|https?:\/\/)[^\s)]+?(?=:\d+:\d+|\)|\s|$)/g, m;
        while ((m = re.exec(s))) {
            var hit = sidFromUrl(m[0]);
            if (hit !== null) return hit;
        }
        return null;
    }
    /** 现在是谁在调（全局版本的函数用：没经过前缀的调用不知道是哪个脚本） */
    function caller() {
        try { throw new Error('who'); } catch (e) { return sidFromStack(e.stack); }
    }
    function setStatus(sid, status, text) {
        var s = SCRIPTS[sid];
        if (!s) return;
        if (status === 'running' && s.status === 'error') return;   // 先报了错的，加载完也算出错
        s.status = status;
        try { post({ kind: 'status', scriptId: sid, status: status, text: text ? String(text).slice(0, 500) : '' }); } catch (e) { /* ignore */ }
    }

    // ───────── opaque origin 的存储 / cookie：内存替身（和前端卡一样；按卡持久化是第 6 期）─────────

    function makeStorage() {
        var map = new Map();
        var api = {
            getItem: function (k) { k = String(k); return map.has(k) ? map.get(k) : null; },
            setItem: function (k, v) { map.set(String(k), String(v)); },
            removeItem: function (k) { map.delete(String(k)); },
            clear: function () { map.clear(); },
            key: function (i) { var keys = Array.from(map.keys()); return i in keys ? keys[i] : null; },
        };
        Object.defineProperty(api, 'length', { get: function () { return map.size; } });
        return new Proxy(api, {
            get: function (t, p) { if (p in t || typeof p !== 'string') return t[p]; return map.has(p) ? map.get(p) : undefined; },
            set: function (t, p, v) { if (p in t || typeof p !== 'string') return false; map.set(p, String(v)); return true; },
            deleteProperty: function (t, p) { map.delete(String(p)); return true; },
            has: function (t, p) { return p in t || map.has(String(p)); },
            ownKeys: function () { return Array.from(map.keys()); },
            getOwnPropertyDescriptor: function (t, p) { return map.has(String(p)) ? { value: map.get(String(p)), enumerable: true, configurable: true, writable: true } : undefined; },
        });
    }
    ['sessionStorage'].forEach(function (name) {
        try { void W[name].length; return; } catch (e) { /* SecurityError：装内存替身 */ }
        try { Object.defineProperty(W, name, { value: makeStorage(), configurable: true, enumerable: true, writable: false }); } catch (e) { /* ignore */ }
    });
    // localStorage（第 6 期，提前做了）：按卡持久化到 cardvars:<卡 id>.storage。宿主在 boot 里给这张卡的整份初值（只这一次传大值），
    // getItem / key / length 同步读本地；setItem / removeItem / clear 先改本地，300ms 内的改动合并成一次只含改了的键的 RPC（storageWrite）。
    // 总量上限 STORAGE_LIMIT 个字符（和宿主 cardvars.js 一样），超了 setItem 抛 QuotaExceededError（和真 localStorage 一样）。
    // 宿主拒绝（只读标签页等）时本地这次的改动只在这次运行里有效，记一条日志。消息里的前端卡还是各自的内存替身（没接这一份）
    var LS = new Map(), lsTotal = 0, lsPending = null, lsTimer = null;
    function lsSize(k, v) { return k.length + v.length; }
    function lsQueue(k, v) {
        if (!lsPending) lsPending = { set: Object.create(null), del: Object.create(null), clear: false };
        if (k === null) { lsPending = { set: Object.create(null), del: Object.create(null), clear: true }; }
        else if (v === null) { delete lsPending.set[k]; lsPending.del[k] = 1; }
        else { delete lsPending.del[k]; lsPending.set[k] = v; }
        if (!lsTimer) lsTimer = setTimeout(lsFlush, 300);
    }
    function lsFlush() {
        lsTimer = null;
        var p = lsPending; lsPending = null;
        if (!p || !booted) return;
        rpc('storageWrite', [{ clear: p.clear, set: Object.assign({}, p.set), del: Object.keys(p.del) }], null).then(null, function (err) {
            log(null, 'warn', 'localStorage 没有存下来：' + (err && err.message) + '（这次运行里照样能读到）');
        });
    }
    W.addEventListener('pagehide', function () { if (lsTimer) { clearTimeout(lsTimer); lsFlush(); } });
    var lsApi = {
        getItem: function (k) { k = String(k); return LS.has(k) ? LS.get(k) : null; },
        setItem: function (k, v) {
            k = String(k); v = String(v);
            var old = LS.has(k) ? lsSize(k, LS.get(k)) : 0, next = lsTotal - old + lsSize(k, v);
            if (next > BOOT.storageLimit) throw new DOMException('Setting the value of \'' + k.slice(0, 50) + '\' exceeded the quota.', 'QuotaExceededError');
            if (LS.get(k) === v) return;
            LS.set(k, v); lsTotal = next; lsQueue(k, v);
        },
        removeItem: function (k) { k = String(k); if (!LS.has(k)) return; lsTotal -= lsSize(k, LS.get(k)); LS.delete(k); lsQueue(k, null); },
        clear: function () { if (!LS.size) return; LS.clear(); lsTotal = 0; lsQueue(null, null); },
        key: function (i) { var keys = Array.from(LS.keys()); i = Number(i); return i >= 0 && i < keys.length ? keys[i] : null; },
    };
    Object.defineProperty(lsApi, 'length', { get: function () { return LS.size; } });
    var lsProxy = new Proxy(lsApi, {
        get: function (t, p) { if (p in t || typeof p !== 'string') return t[p]; return LS.has(p) ? LS.get(p) : undefined; },
        set: function (t, p, v) { if (p in t || typeof p !== 'string') return false; lsApi.setItem(p, v); return true; },
        deleteProperty: function (t, p) { lsApi.removeItem(String(p)); return true; },
        has: function (t, p) { return p in t || LS.has(String(p)); },
        ownKeys: function () { return Array.from(LS.keys()); },
        getOwnPropertyDescriptor: function (t, p) { return LS.has(String(p)) ? { value: LS.get(String(p)), enumerable: true, configurable: true, writable: true } : undefined; },
    });
    // 直通模式：脚本拿到的就是真的 localStorage（和主页面同源、同一个存储，和酒馆里一样），不装替身（sessionStorage / cookie 在同源下本来就能用，上面的检测自然跳过）
    if (!TRUSTED) { try { Object.defineProperty(W, 'localStorage', { value: lsProxy, configurable: true, enumerable: true, writable: false }); } catch (e) { /* ignore */ } }
    function lsBoot(init) {
        if (!init || typeof init !== 'object') return;
        Object.keys(init).forEach(function (k) { var v = init[k]; if (typeof v === 'string' && lsTotal + lsSize(k, v) <= BOOT.storageLimit) { LS.set(k, v); lsTotal += lsSize(k, v); } });
    }
    try { void document.cookie; } catch (e) {
        var jar = new Map();
        try {
            Object.defineProperty(document, 'cookie', {
                configurable: true,
                get: function () { var out = []; jar.forEach(function (v, k) { out.push(k + '=' + v); }); return out.join('; '); },
                set: function (s) {
                    var first = String(s).split(';')[0], eq = first.indexOf('=');
                    if (eq < 0) return;
                    var k = first.slice(0, eq).trim(), v = first.slice(eq + 1).trim();
                    if (/;\s*max-age=0|;\s*expires=Thu, 01 Jan 1970/i.test(String(s))) jar.delete(k); else jar.set(k, v);
                },
            });
        } catch (e2) { /* 放弃 */ }
    }

    // ───────── 原生对话框 / 新窗口 / 表单：沙箱只有 allow-scripts（render.js SCRIPT_SANDBOX）─────────
    // 原生的 alert / confirm / prompt 看起来像主页面自己弹的，能骗用户输入 key，所以沙箱不给 allow-modals；这里换成「记一条日志、返回空」，
    // 免得调用它们的脚本直接报错。window.open 和链接的点击改走宿主（宿主只认 http(s)、自己先问用户、noopener 打开）；表单提交不支持。
    function noDialog(name, ret) {
        return function () { logOnce(caller(), 'unsupported', '脚本想弹出原生对话框（' + name + '），Juttu 不支持：可以用 toastr 或在自己的界面里显示'); return ret; };
    }
    if (!TRUSTED) { try { W.alert = noDialog('alert', undefined); W.confirm = noDialog('confirm', false); W.prompt = noDialog('prompt', null); W.print = noDialog('print', undefined); } catch (e) { /* ignore */ } }
    function openViaHost(url) {
        var href;
        try { href = new URL(String(url), 'https://invalid.invalid/').href; } catch (e) { return null; }
        if (!/^https?:/i.test(href) || /^https:\/\/invalid\.invalid\//.test(href)) { logOnce(caller(), 'unsupported', '脚本想打开 ' + String(url).slice(0, 200) + '：只能打开完整的 http / https 链接'); return null; }
        rpc('openUrl', [href], caller()).then(null, function () {});
        return null;
    }
    // 直通模式：原生对话框、window.open、链接、表单都是浏览器原样的（和酒馆里一样），下面这几个替身只在沙箱里装
    if (!TRUSTED) try { W.open = function (url) { return openViaHost(url); }; } catch (e) { /* ignore */ }
    if (!TRUSTED) document.addEventListener('click', function (e) {
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a || e.defaultPrevented) return;
        var raw = a.getAttribute('href') || '';
        if (raw.charAt(0) === '#' || /^javascript:/i.test(raw)) return;
        e.preventDefault();   // 不让沙箱自己导航走（那样这张卡的脚本全没了），也开不了新窗口
        openViaHost(a.href);
    });
    if (!TRUSTED) document.addEventListener('submit', function (e) {
        e.preventDefault();
        logOnce(caller(), 'unsupported', '脚本的表单想提交，Juttu 不支持（沙箱里不能提交表单；脚本可以自己监听 submit 处理）');
    });

    // ───────── 悬浮区：量脚本画的东西占的矩形，报给宿主裁剪（第 5 期，宿主一侧见 ui/script-host.js「悬浮区」）─────────
    // 遍历 body 下所有元素：看得见（不是 display:none / visibility:hidden / 透明度 0）、有尺寸的，取 getBoundingClientRect（已含 transform），
    // 四周加边距（4px + 阴影的大小，最多 40px）——宁可多裁进来一点，也别把按钮的边裁掉。完全落在已经量过的祖先矩形里的不重复记。
    // 合并：先去掉被包含的、把重叠的并起来，还多于 32 个就反复合并「并起来面积增加最少」的一对。元素超过 4000 个时只取 body 子元素的外接矩形。
    // 什么时候量：DOM 变了（MutationObserver）、窗口尺寸变了、过渡 / 动画开始结束、有动画在跑时每 32ms 一次、图片等加载完、每 500ms 兜底一次；
    //   都合并到一个 16ms 的定时器里（不用 rAF，见 scheduleRegions），变了才发。
    // 已知漏量：::before / ::after 伪元素超出元素本身的部分、超过 40px 的阴影 / 滤镜、overflow 裁掉的部分（多量，不是漏量）、
    //   嵌套 iframe 里面的东西超出 iframe 框的部分（浏览器本来也画不出来）；没有显示出来但能接收点击的（opacity:0 的透明遮罩）不算区域。
    // 拖动：按下（pointerdown）时立刻报「整块」（drag: true），宿主放开裁剪，松开 / 取消 / 宿主说在外面松开了（release）后再量真实区域。
    var SHADOWS = new WeakMap();
    var shadowMO = null;
    if (!TRUSTED) try {   // 直通模式没有悬浮区（脚本直接画在主页面上），这一节的测量都不装
        var origAttach = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function () {
            var root = origAttach.apply(this, arguments);
            try { SHADOWS.set(this, root); if (shadowMO) shadowMO.observe(root, { subtree: true, childList: true, attributes: true, characterData: true }); scheduleRegions(); } catch (e) { /* ignore */ }
            return root;
        };
    } catch (e) { /* ignore */ }
    var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, LINK: 1, META: 1, TEMPLATE: 1, NOSCRIPT: 1, TITLE: 1, BASE: 1 };
    function shadowPad(cs) {
        var t = (cs.boxShadow && cs.boxShadow !== 'none' ? cs.boxShadow : '') + ' ' + (cs.filter && cs.filter !== 'none' ? cs.filter : '');
        var m = t.match(/-?\d+(\.\d+)?px/g);
        if (!m) return 0;
        var sum = 0;
        m.forEach(function (x) { sum += Math.abs(parseFloat(x)); });
        return Math.min(40, sum);
    }
    function measureRegions() {
        var body = document.body;
        if (!body) return [];
        var vw = W.innerWidth, vh = W.innerHeight, out = [], count = 0, tooMany = false;
        function inside(r, list) {
            for (var i = 0; i < list.length; i++) { var a = list[i]; if (r[0] >= a[0] && r[1] >= a[1] && r[0] + r[2] <= a[0] + a[2] && r[1] + r[3] <= a[1] + a[3]) return true; }
            return false;
        }
        function walk(el, anc) {
            for (var c = el.firstElementChild; c; c = c.nextElementSibling) {
                if (++count > 4000) { tooMany = true; return; }
                if (SKIP_TAGS[c.tagName]) continue;
                var cs = getComputedStyle(c);
                if (cs.display === 'none') continue;
                if (Number(cs.opacity) === 0) continue;   // 整棵子树都看不见
                var mine = anc;
                if (cs.display !== 'contents' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse') {
                    var b = c.getBoundingClientRect();
                    if (b.width > 0 && b.height > 0) {
                        var p = 4 + shadowPad(cs);
                        var r = [Math.floor(b.left - p), Math.floor(b.top - p), Math.ceil(b.width + 2 * p), Math.ceil(b.height + 2 * p)];
                        if (r[0] < vw && r[1] < vh && r[0] + r[2] > 0 && r[1] + r[3] > 0 && !inside(r, anc)) { out.push(r); mine = anc.concat([r]); }
                    }
                }
                if (c.firstElementChild) walk(c, mine);
                // 很多浮窗脚本把界面放进 shadow root（宿主元素自己常常是 0×0）：钻进去量
                var sr = c.shadowRoot || SHADOWS.get(c);
                if (sr && sr.firstElementChild) walk(sr, mine);
                if (tooMany) return;
            }
        }
        walk(body, []);
        if (tooMany) {
            out = [];
            for (var t = body.firstElementChild; t; t = t.nextElementSibling) {
                if (SKIP_TAGS[t.tagName]) continue;
                var bb = t.getBoundingClientRect();
                if (bb.width > 0 && bb.height > 0) out.push([Math.floor(bb.left - 8), Math.floor(bb.top - 8), Math.ceil(bb.width + 16), Math.ceil(bb.height + 16)]);
            }
        }
        return mergeRects(out.map(function (r) {
            var x1 = Math.max(0, r[0]), y1 = Math.max(0, r[1]), x2 = Math.min(vw, r[0] + r[2]), y2 = Math.min(vh, r[1] + r[3]);
            return [x1, y1, x2 - x1, y2 - y1];
        }).filter(function (r) { return r[2] > 0 && r[3] > 0; }));
    }
    function union(a, b) { var x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]); return [x, y, Math.max(a[0] + a[2], b[0] + b[2]) - x, Math.max(a[1] + a[3], b[1] + b[3]) - y]; }
    function overlap(a, b) { return a[0] <= b[0] + b[2] && b[0] <= a[0] + a[2] && a[1] <= b[1] + b[3] && b[1] <= a[1] + a[3]; }
    function mergeRects(list) {
        var changed = true;
        while (changed && list.length > 1 && list.length <= 400) {
            changed = false;
            for (var i = 0; i < list.length && !changed; i++) for (var j = i + 1; j < list.length; j++) {
                if (overlap(list[i], list[j])) { list[i] = union(list[i], list[j]); list.splice(j, 1); changed = true; break; }
            }
        }
        while (list.length > 32) {
            var best = null, bi = 0, bj = 1;
            for (var a = 0; a < list.length; a++) for (var b = a + 1; b < list.length; b++) {
                var u = union(list[a], list[b]), cost = u[2] * u[3] - list[a][2] * list[a][3] - list[b][2] * list[b][3];
                if (best === null || cost < best) { best = cost; bi = a; bj = b; }
                if (list.length > 200) break;   // 太多时不求最优，先粗合并
            }
            list[bi] = union(list[bi], list[bj]); list.splice(bj, 1);
        }
        return list;
    }
    var lastRegions = '', regionQueued = false, dragging = false, dragTarget = null, dragPointer = null;
    function postRegions(rects, drag) {
        var j = JSON.stringify(rects) + (drag ? 'd' : '');
        if (j === lastRegions) return;
        lastRegions = j;
        try { post({ kind: 'regions', rects: rects, drag: !!drag }); } catch (e) { /* ignore */ }
    }
    function scheduleRegions() {
        if (regionQueued) return;
        regionQueued = true;
        // 不用 requestAnimationFrame：覆盖层被裁成空（还没画东西）时浏览器认为这个跨源 iframe 看不见，会暂停它的 rAF（实测），区域就永远报不上来
        setTimeout(function () {
            regionQueued = false;
            if (dragging) return;
            try { postRegions(measureRegions(), false); } catch (e) { logOnce(null, 'warn', '量悬浮界面的区域出错：' + toText(e)); }
        }, 16);
    }
    function startDrag(e) {
        if (dragging || (e.pointerType === 'mouse' && e.button !== 0)) return;
        dragging = true; dragTarget = e.target; dragPointer = e.pointerId;
        postRegions([[0, 0, W.innerWidth, W.innerHeight]], true);
    }
    /** 松开了。fromHost：宿主说指针在覆盖层外面松开了——沙箱没收到 pointerup，替脚本补发一个，免得它的拖动状态卡住 */
    function endDrag(fromHost) {
        if (!dragging) return;
        dragging = false;
        if (fromHost && dragTarget && dragTarget.isConnected) {
            try { dragTarget.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, pointerId: dragPointer, isPrimary: true, pointerType: 'mouse' })); } catch (e2) { /* ignore */ }
            try { dragTarget.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true })); } catch (e3) { /* ignore */ }
        }
        dragTarget = null;
        lastRegions = '';
        scheduleRegions();
    }
    if (!TRUSTED) {
        W.addEventListener('pointerdown', startDrag, true);
        W.addEventListener('pointerup', function () { endDrag(false); }, true);
        W.addEventListener('pointercancel', function () { endDrag(false); }, true);
    }
    function watchRegions() {
        try { shadowMO = new MutationObserver(scheduleRegions); shadowMO.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true }); } catch (e) { /* ignore */ }
        W.addEventListener('resize', scheduleRegions);
        ['transitionrun', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'animationcancel', 'load'].forEach(function (n) { document.addEventListener(n, scheduleRegions, true); });
        // 有动画 / 过渡在跑时每 32ms 量一次（同上，不用 rAF）
        setInterval(function () { if (document.getAnimations && document.getAnimations().length) scheduleRegions(); }, 32);
        setInterval(scheduleRegions, 500);
        scheduleRegions();
    }

    // ───────── 错误归属 ─────────

    function hint(msg) {
        if (/cross-origin|Blocked a frame|跨源|Permission denied to access/i.test(msg)) return ' —— 脚本访问了 parent / top（酒馆的页面），被沙箱拦截：Juttu 里脚本运行在独立的沙箱里，碰不到主页面';
        if (/Failed to resolve module specifier|Invalid relative url|bare specifier/i.test(msg)) return ' —— import 的地址不对：沙箱里没有相对路径（./x.js），外部模块要写完整的 https:// 地址';
        var m = /ReferenceError:\s*(?:Can't find variable:\s*)?([\w$]+)/.exec(msg);
        if (m) return ' —— 脚本用到了 Juttu 没有提供的全局变量 ' + m[1];
        if (/SecurityError/.test(msg)) return ' —— 沙箱（opaque origin）拦截了这次访问';
        return '';
    }
    /** 报错的 filename 不是 blob 地址时（比如模块名解析失败）：拿报错里引号中的名字去各脚本代码里找 */
    function sidFromMessage(msg) {
        var m = /["'“]([^"'”]+)["'”]/.exec(String(msg));
        if (!m) return null;
        var hit = null;
        ORDER.forEach(function (id) { if (hit === null && SCRIPTS[id].code.indexOf(m[1]) >= 0) hit = id; });
        return hit;
    }
    /**
     * 模块加载失败时说清楚断在哪（2026-12-12）。浏览器给模块脚本元素的 error 事件不带原因，所以对【这个脚本自己写的】远程 import 地址
     * 逐个再取一次：
     *   - 回了 404 / 别的错误码 → 「对方那边没有这个文件」/「返回 HTTP n」（卡里的地址过期了，在酒馆里一样加载不了）；
     *   - 回了 200 但 content-type 不是 JavaScript → 浏览器不按模块执行；
     *   - 普通（跨域）请求失败、no-cors 请求能到 → 对方没有允许跨域；两种都失败 → 连不上（网络不通 / 被拦）；8 秒没回应 → 超时；
     *   - 都取得到 → 断在更下一层（那个模块自己又 import 的东西）或者代码本身有错。
     * 只在加载失败时探、每个脚本一次（error 事件只来一次）、最多 5 个地址；沙箱是 opaque origin，不带 cookie / 凭据（credentials: 'omit'）。
     * 没有远程 import（比如写了相对路径）→ null，调用方用原来的笼统说法
     */
    function diagnoseImports(urls) {
        var list = (urls || []).slice(0, 5);
        if (!list.length || typeof fetch !== 'function') return Promise.resolve(null);
        function withTimeout(p, ms) {
            return new Promise(function (resolve, reject) {
                var t = setTimeout(function () { reject({ smalltalkTimeout: true }); }, ms);
                p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
            });
        }
        function one(u) {
            var short = u.length > 160 ? u.slice(0, 160) + '…' : u;
            try { short = decodeURI(short); } catch (e) { /* 留编码的 */ }
            return withTimeout(fetch(u, { credentials: 'omit', redirect: 'follow' }), 8000).then(function (r) {
                if (r.status === 404 || r.status === 410) return '地址 ' + short + ' 返回 ' + r.status + '（对方那边没有这个文件，多半是作者改了名或删了；在酒馆里也一样加载不了）';
                if (!r.ok) return '地址 ' + short + ' 返回 HTTP ' + r.status;
                var ct = String(r.headers.get('content-type') || '');
                if (ct && !/javascript|ecmascript/i.test(ct)) return '地址 ' + short + ' 取到了，但对方说它不是 JavaScript（content-type: ' + ct.slice(0, 60) + '），浏览器不按模块执行';
                return null;
            }, function (e) {
                if (e && e.smalltalkTimeout) return '地址 ' + short + ' 等了 8 秒没有回应（超时）';
                return withTimeout(fetch(u, { mode: 'no-cors', credentials: 'omit' }), 8000).then(function () {
                    return '地址 ' + short + ' 连得上，但对方没有允许跨域（没给 Access-Control-Allow-Origin），浏览器不让沙箱用这个模块';
                }, function () {
                    return '地址 ' + short + ' 连不上（网络不通、被拦截，或者域名写错了）';
                });
            });
        }
        return Promise.all(list.map(one)).then(function (rs) {
            var bad = rs.filter(function (x) { return x; });
            if (bad.length) return bad.join('；');
            return '它直接 import 的地址都取得到，断在更下一层（那些模块自己又 import 的东西拿不到）或者模块代码本身有错';
        }, function () { return null; });
    }
    W.addEventListener('error', function (e) {
        var t = e.target;
        if (t && t !== W && t.tagName) {
            var sid0 = t.getAttribute && t.getAttribute('data-script-id');
            if (sid0 !== null && sid0 !== undefined && SCRIPTS[sid0]) {
                var sid1 = sid0;
                var why = '加载失败：它 import 的外部模块没能加载';
                setStatus(sid1, 'error', why);
                // 浏览器不告诉模块是怎么失败的（脚本元素的 error 事件没有原因），自己去它声明的地址探一下再写日志（diagnoseImports）
                diagnoseImports(SCRIPTS[sid1].remote || []).then(function (detail) {
                    var full = why + (detail ? '：' + detail : '（网络不通、地址不对，或对方没有允许跨域）');
                    log(sid1, 'error', full);
                    setStatus(sid1, 'error', full);
                });
            } else {
                log(caller(), 'error', '资源加载失败：<' + t.tagName.toLowerCase() + '> ' + (t.src || t.href || ''));
            }
            return;
        }
        var msg = e.message || (e.error ? toText(e.error) : 'Script error');
        // filename 是 blob 地址（脚本自己）或远程模块的地址（2026-12：远程模块求值抛错也认得到是哪个脚本，状态点如实变成「出错」）
        var sid = (e.filename && sidFromUrl(e.filename) !== null) ? sidFromUrl(e.filename)
            : (sidFromStack(e.error && e.error.stack) ?? sidFromMessage(msg));
        var where = e.lineno ? '（第 ' + e.lineno + ' 行）' : '';
        log(sid, 'error', msg + where + hint(msg));
        if (sid !== null) setStatus(sid, 'error', msg);
    }, true);
    W.addEventListener('unhandledrejection', function (e) {
        var r = e.reason;
        var msg = '没有处理的 Promise 拒绝：' + toText(r);
        var sid = r && r.smalltalkScriptId !== undefined ? r.smalltalkScriptId : sidFromStack(r && r.stack);
        log(sid, 'error', msg + hint(msg));
    });
    ['error', 'warn'].forEach(function (level) {
        var orig = console[level];
        console[level] = function () {
            var text = argsText(arguments);
            log(caller(), 'console', level + ': ' + text);
            return orig.apply(console, arguments);
        };
    });

    // ───────── RPC ─────────

    var seq = 0;
    var pending = new Map();
    var pendingVar = Object.create(null);   // 作用域 → 还没回结果的变量写的个数
    var stashed = Object.create(null);      // 作用域 → 这期间宿主推来的最新值（等写都回了再换上）
    function rpc(method, args, sid, varKey) {
        return new Promise(function (resolve, reject) {
            var id = ++seq;
            var timer = setTimeout(function () {
                if (pending.has(id)) { settleVar(pending.get(id)); pending.delete(id); reject(new Error('Juttu: ' + method + ' 超过 120 秒没有回应')); }
            }, 120000);
            var rec = { resolve: resolve, reject: reject, timer: timer, varKey: varKey, sid: sid };
            if (varKey) pendingVar[varKey] = (pendingVar[varKey] || 0) + 1;
            pending.set(id, rec);
            try {
                post({ kind: 'call', id: id, method: method, args: args, scriptId: sid == null ? null : String(sid) });
            } catch (e) {
                clearTimeout(timer);
                pending.delete(id);
                settleVar(rec);
                reject(new TypeError('Juttu: ' + method + ' 的参数没法传给宿主（不能含函数、DOM 节点等）：' + toText(e)));
            }
        });
    }
    function settleVar(rec) {
        var k = rec && rec.varKey;
        if (!k) return;
        pendingVar[k] = Math.max(0, (pendingVar[k] || 0) - 1);
        if (pendingVar[k] === 0 && stashed[k]) { var op = stashed[k]; delete stashed[k]; applyAll([op]); }
    }
    var varKeyOf = function (op) { return op.op === 'buttons' ? 'b:' + op.id : op.scope === 'script' ? 's:' + op.id : op.scope; };
    /** 补丁：按钮、主题是桩自己的东西，别的交给 script-sync.js 的 applyOps */
    function applyAll(ops) {
        var rest = [];
        ops.forEach(function (op) {
            if (op && op.op === 'buttons') {
                var sc = SCRIPTS[String(op.id)], v = op.value || {};
                if (sc) sc.button = { enabled: v.enabled !== false, buttons: cleanButtons(Array.isArray(v.buttons) ? v.buttons : []) };
            } else if (op && op.op === 'theme') applyTheme(op.value);
            else rest.push(op);
        });
        applyOps(M, rest);
    }
    /** 主页面的深浅和几个主题变量（只读的展示信息）：color-scheme 必须和主页面一致，不然浏览器给覆盖层画不透明的底 */
    var THEME_VARS = ['bg', 'panel', 'text', 'dim', 'accent', 'accent-text', 'line', 'font', 'radius'];
    function applyTheme(t) {
        if (!t || typeof t !== 'object') return;
        var root = document.documentElement;
        if (t.scheme === 'dark' || t.scheme === 'light') root.style.colorScheme = t.scheme;
        var v = t.vars && typeof t.vars === 'object' ? t.vars : {};
        THEME_VARS.forEach(function (k) { if (typeof v[k] === 'string') root.style.setProperty('--smalltalk-' + k, v[k].slice(0, 200)); });
    }

    // ───────── 事件（本地分发；宿主推 {kind:'event'}）─────────

    var listeners = new Map();   // 事件名 → [{fn, once, sid}]
    function on(sid, name, fn, opts) {
        name = String(name);
        if (typeof fn !== 'function') return { stop: function () {} };
        var list = listeners.get(name);
        if (!list) { list = []; listeners.set(name, list); }
        var exists = list.some(function (l) { return l.fn === fn; });   // 酒馆助手：同一个函数重复注册无效
        if (!exists) {
            var entry = { fn: fn, once: !!(opts && opts.once), sid: sid };
            if (opts && opts.first) list.unshift(entry); else list.push(entry);
            // 酒馆的 eventSource 对 APP_READY 是「发过之后再注册的也立刻调一次」（autoFireAfterEmit）
            if (name === 'app_ready' && appReadyFired) { if (entry.once) off(name, fn); try { fn(); } catch (err) { log(sid, 'error', '事件 app_ready 的监听器出错：' + toText(err)); } }
        }
        if (name === 'worldinfo_entries_loaded') wiListenCheck();
        return { stop: function () { off(name, fn); } };
    }
    function off(name, fn) {
        var list = listeners.get(String(name));
        if (!list) return;
        listeners.set(String(name), list.filter(function (l) { return l.fn !== fn; }));
        if (String(name) === 'worldinfo_entries_loaded') wiListenCheck();
    }
    // 世界书（2026-12 复核）：WORLDINFO_ENTRIES_LOADED 的监听器从无到有 / 从有到无时告诉宿主（wbListen），没人听时宿主真发送前就不请求沙箱。
    // 合并到一个微任务里报；脚本都加载完时（maybeStart）也报一次，让宿主知道「这个沙箱没人听」
    var wiListenSent = null, wiListenQueued = false;
    function wiListenCheck(force) {
        if (wiListenQueued) return;
        wiListenQueued = true;
        queueMicrotask(function () {
            wiListenQueued = false;
            var on = (listeners.get('worldinfo_entries_loaded') || []).length > 0;
            if (!force && on === wiListenSent) return;
            wiListenSent = on;
            try { rpc('wbListen', [on], null).then(null, function () {}); } catch (e) { /* ignore */ }
        });
    }
    function fire(name, args) {
        var list = listeners.get(String(name));
        if (!list) return;
        list.slice().forEach(function (l) {
            if (l.once) off(name, l.fn);
            var fail = function (err) { var t = '事件 ' + name + ' 的监听器出错：' + toText(err); log(l.sid ?? sidFromStack(err && err.stack), 'error', t + hint(toText(err))); };
            try {
                var r = l.fn.apply(null, args);
                if (r && typeof r.then === 'function') r.then(null, fail);
            } catch (err) { fail(err); }
        });
    }

    /**
     * 依次 await 每个监听器（2026-12，MVU 用）：酒馆的 eventSource.emit 是逐个 await 的，MVU 也是 `await eventEmit(...)` 等监听器跑完，
     * 变量守卫 / MVU zod 靠「原地改参数对象」生效，必须等它们改完再往下算。一个监听器出错只记日志，后面的照跑（同酒馆）
     */
    function fireAwait(name, args) {
        var list = (listeners.get(String(name)) || []).slice();
        var i = 0;
        function next() {
            if (i >= list.length) return Promise.resolve();
            var l = list[i++];
            if (l.once) off(name, l.fn);
            var fail = function (err) { log(l.sid ?? sidFromStack(err && err.stack), 'error', '事件 ' + name + ' 的监听器出错：' + toText(err) + hint(toText(err))); };
            var r;
            try { r = l.fn.apply(null, args); } catch (err) { fail(err); return next(); }
            if (r && typeof r.then === 'function') return Promise.resolve(r).then(null, fail).then(next);
            return next();
        }
        return next();
    }

    // ───────── 宿主的消息 ─────────

    if (!TRUSTED) W.addEventListener('message', function (e) {
        if (e.source !== HOST) return;
        onHost(e.data);
    });
    // 直通模式：宿主直接调这个（同步送达）。事件、release 推到微任务里再分发：宿主是在自己的代码中间发的事件（比如生成到一半），
    // 脚本的回调不能插在那中间跑（postMessage 本来也是异步到达的）；补丁和结果当场生效、不跑脚本的代码，所以不用推迟
    if (TRUSTED && BRIDGE) BRIDGE.toStub = function (d) {
        if (d && (d.kind === 'event' || d.kind === 'release')) queueMicrotask(function () { onHost(d); });
        else onHost(d);
    };
    function onHost(d) {
        if (!d || d.smalltalk !== true || d.frameId !== FRAME_ID) return;
        if (d.kind === 'result') {
            var p = pending.get(d.id);
            if (!p) return;
            pending.delete(d.id);
            clearTimeout(p.timer);
            settleVar(p);
            if (d.ok) p.resolve(d.value);
            else { var err = new Error(String(d.error)); err.smalltalkScriptId = p.sid; p.reject(err); }   // 记下是谁调的：没接住的拒绝也能归属
        } else if (d.kind === 'sync') {
            var ops = Array.isArray(d.ops) ? d.ops : [];
            var now = [];
            ops.forEach(function (op) {
                if (op && (op.op === 'vars' || op.op === 'buttons') && pendingVar[varKeyOf(op)] > 0) stashed[varKeyOf(op)] = op;
                else now.push(op);
            });
            applyAll(now);
        } else if (d.kind === 'event') {
            fire(String(d.name), Array.isArray(d.args) ? d.args : []);
        } else if (d.kind === 'release') {
            endDrag(true);
        } else if (d.kind === 'mvuRun') {
            mvuRun(d);
        } else if (d.kind === 'boot' && !booted) {
            bootData = d;
            maybeStart();
        }
    }

    // ───────── 同步读 ─────────

    function clone(v) { return v === undefined ? undefined : structuredClone(v); }
    function parseRange(range) {
        var last = M.chat.length - 1;
        var norm = function (n) { return n < 0 ? last + 1 + n : n; };
        var text = String(range === undefined || range === null ? '0-' + last : range).split('{{lastMessageId}}').join(String(last));
        var m = /^\s*(-?\d+)\s*(?:-\s*(-?\d+))?\s*$/.exec(text);
        if (!m) return [];
        var a = norm(Number(m[1])), b = m[2] === undefined ? a : norm(Number(m[2]));
        var out = [];
        for (var i = Math.max(0, Math.min(a, b)); i <= Math.min(last, Math.max(a, b)); i++) out.push(i);
        return out;
    }
    function getChatMessages(range, option) {
        fresh();
        var o = option && typeof option === 'object' ? option : {};
        var role = ['system', 'assistant', 'user'].indexOf(o.role) >= 0 ? o.role : null;
        var hs = o.hide_state === 'hidden' || o.hide_state === 'unhidden' ? o.hide_state : 'all';
        return parseRange(range).map(function (i) {
            var m = M.chat[i];
            if (o.include_swipes === true) {
                // 酒馆助手的 ChatMessageSwiped（2026-12 补）：所有候选的正文。swipes_data 只有当前候选那一格是真的（副本里只带当前候选的楼层变量），别的格是 {}
                var sw = Array.isArray(m.swipes) && m.swipes.length ? m.swipes.slice() : [m.message];
                var sid = Math.min(Math.max(0, m.swipe_id | 0), sw.length - 1);
                return { message_id: i, name: m.name, role: m.role, is_hidden: m.is_hidden, swipe_id: sid, swipes: sw,
                    swipes_data: sw.map(function (x, k) { return k === sid ? clone(m.data || {}) : {}; }), swipes_info: sw.map(function () { return {}; }) };
            }
            return { message_id: i, name: m.name, role: m.role, is_hidden: m.is_hidden, message: m.message, data: clone(m.data || {}), extra: clone(m.extra || {}) };
        }).filter(function (m) { return (!role || m.role === role) && (hs === 'all' || m.is_hidden === (hs === 'hidden')); });
    }
    function resolveMessageId(id, len) {
        var n;
        if (typeof id === 'number') n = id;
        else if (typeof id === 'string' && /^\s*-?\d+\s*$/.test(id)) n = Number(id);
        else return null;
        if (!Number.isInteger(n)) return null;
        if (n < 0) n = len + n;
        return n >= 0 && n < len ? n : null;
    }

    /** option → {key, get(), set(v)}；写和读对 message 的 'latest' 不一样（照酒馆助手） */
    function scopeOf(option, sid, method, write) {
        fresh();
        var o = option && typeof option === 'object' && !Array.isArray(option) ? option : {};
        var type = o.type === undefined ? 'chat' : o.type;
        if (type === 'chat' || type === 'global' || type === 'character') {
            return { key: type, get: function () { return M.vars[type] || {}; }, set: function (v) { M.vars[type] = v; } };
        }
        if (type === 'script') {
            if (sid == null) throw new Error(method + '：Juttu 没法确定是哪个脚本在调用（请直接在脚本里调，不要经过别的库）');
            return { key: 's:' + sid, get: function () { return M.vars.script[sid] || {}; }, set: function (v) { M.vars.script[sid] = v; } };
        }
        if (type === 'message') {
            var len = M.chat.length, index = -1;
            if (!len) throw new Error(method + '：聊天里还没有消息，没有楼层变量');
            if (o.message_id === undefined || o.message_id === 'latest') {
                if (write) index = len - 1;
                else for (var i = len - 1; i >= 0; i--) if (!M.chat[i].is_hidden) { index = i; break; }
                if (index < 0) return { key: 'empty', get: function () { return {}; }, set: function () {} };
            } else {
                index = resolveMessageId(o.message_id, len);
                if (index === null) throw new Error(method + "：提供的消息楼层号 '" + o.message_id + "' 超出了范围 [" + (-len) + ', ' + len + ')');
            }
            return { key: 'm:' + index, get: function () { return (M.chat[index] && M.chat[index].data) || {}; },
                set: function (v) { if (M.chat[index]) M.chat[index] = Object.assign({}, M.chat[index], { data: v }); } };
        }
        if (type === 'preset' || type === 'extension') return { key: 'empty', get: function () { return {}; }, set: function () {} };
        throw new Error(method + '：不认识的变量类型 ' + toText(type));
    }
    function cleanTable(vars, method) {
        if (!V.isPlain(vars)) throw new TypeError(method + '：变量必须是一个对象');
        var r = V.sanitize(vars);
        if (!r.ok) throw new Error(method + '：' + r.error);
        return r.value;
    }
    /** 变量写：先改本地副本、立刻得到结果，同时告诉宿主（宿主拒绝时它会把权威值推回来，这里记一条日志） */
    function varWrite(sid, method, option, args, compute) {
        var sc = scopeOf(option, sid, method, true);
        var r = compute(sc.get());
        if (r.next !== undefined) sc.set(r.next);
        var o = option && typeof option === 'object' ? option : {};
        var varKey = sc.key === 'empty' || sc.key.indexOf('m:') === 0 ? null : sc.key;
        rpc(method, [args[0], o], sid, varKey).then(null, function (err) {
            log(sid, 'warn', method + ' 没有生效：' + (err && err.message) + '（本地的值已经换回宿主那边的）');
        });
        return r.result;
    }

    function makeApi(fixedSid) {
        var sidOf = function () { return fixedSid !== null ? fixedSid : caller(); };
        var need = function (fn) {
            var s = sidOf();
            if (s == null) throw new Error(fn + '：Juttu 没法确定是哪个脚本在调用（请直接在脚本里调，不要经过别的库）');
            return s;
        };
        var api = {};
        api.getScriptId = function () { return need('getScriptId'); };
        api.getScriptName = function () { return SCRIPTS[need('getScriptName')].name; };
        api.getScriptInfo = function () { return SCRIPTS[need('getScriptInfo')].info; };
        api.replaceScriptInfo = function (info) { var s = need('replaceScriptInfo'); SCRIPTS[s].info = String(info === undefined ? '' : info).slice(0, 10000); logOnce(s, 'unimplemented', 'replaceScriptInfo：改动只在这一次运行里有效（不写回卡里）'); };
        api.getIframeName = function () { var s = need('getIframeName'); return 'TH-script--' + SCRIPTS[s].name + '--' + s; };
        // 脚本按钮（第 4 期）。事件名照酒馆助手：脚本 id + '_' + getStringHash(按钮名)（非字符串 → 0）。
        // 改按钮：先改本地、立刻返回，同时告诉宿主写回卡里（card.scripts）；宿主拒绝时把权威的按钮推回来（同变量写）。
        // replaceScriptButtons / appendInexistentScriptButtons 的第一个参数可以是脚本 id（旧写法），酒馆助手也忽略它、永远改调用者自己的
        api.getButtonEvent = function (name) { return need('getButtonEvent') + '_' + (typeof name === 'string' ? cyrb53(name) : 0); };
        api.getScriptButtons = function () { var s = need('getScriptButtons'); return clone(SCRIPTS[s].button.buttons); };
        function setButtons(s, list, method) {
            var next = cleanButtons(list);
            if (JSON.stringify(next) === JSON.stringify(SCRIPTS[s].button.buttons)) return;
            SCRIPTS[s].button.buttons = next;
            rpc('replaceScriptButtons', [next], s, 'b:' + s).then(null, function (err) { log(s, 'warn', method + ' 没有生效：' + (err && err.message)); });
        }
        api.replaceScriptButtons = function (a, b) {
            var s = need('replaceScriptButtons');
            var list = typeof a === 'string' ? b : a;
            if (!Array.isArray(list)) throw new TypeError('replaceScriptButtons：按钮必须是数组');
            setButtons(s, list, 'replaceScriptButtons');
        };
        api.appendInexistentScriptButtons = function (a, b) {
            var s = need('appendInexistentScriptButtons');
            var list = typeof a === 'string' ? b : a;
            if (!Array.isArray(list)) throw new TypeError('appendInexistentScriptButtons：按钮必须是数组');
            var cur = SCRIPTS[s].button.buttons;
            setButtons(s, cur.concat(list.filter(function (x) { return x && !cur.some(function (y) { return y.name === String(x.name); }); })), 'appendInexistentScriptButtons');
        };
        api.updateScriptButtonsWith = function (fn) {
            var s = need('updateScriptButtonsWith');
            var r = fn(clone(SCRIPTS[s].button.buttons));
            var done = function (list) { if (Array.isArray(list)) setButtons(s, list, 'updateScriptButtonsWith'); return list; };
            return r && typeof r.then === 'function' ? r.then(done) : done(r);
        };
        api.eventOn = function (n, fn) { return on(sidOf(), n, fn); };
        api.eventOnce = function (n, fn) { return on(sidOf(), n, fn, { once: true }); };
        api.eventMakeFirst = function (n, fn) { off(n, fn); return on(sidOf(), n, fn, { first: true }); };
        api.eventMakeLast = function (n, fn) { off(n, fn); return on(sidOf(), n, fn); };
        api.eventOnButton = function (n, fn) { return api.eventOn(api.getButtonEvent(n), fn); };
        api.eventRemoveListener = function (n, fn) { off(n, fn); };
        api.eventClearEvent = function (n) { listeners.delete(String(n)); if (String(n) === 'worldinfo_entries_loaded') wiListenCheck(); };
        api.eventClearListener = function (fn) { Array.from(listeners.keys()).forEach(function (n) { off(n, fn); }); };
        // 只清这个脚本自己注册的（酒馆助手里每个脚本一个 iframe，eventClearAll 清的也只是自己的）
        api.eventClearAll = function () {
            var s = sidOf();
            listeners.forEach(function (list, n) { listeners.set(n, list.filter(function (l) { return l.sid !== s; })); });
            wiListenCheck();
        };
        api.eventEmit = function (name) {
            var args = Array.prototype.slice.call(arguments, 1);
            fire(String(name), args);
            return rpc('eventEmit', [String(name)].concat(args), sidOf());
        };
        api.eventEmitAndWait = api.eventEmit;

        api.getVariables = function (option) { return clone(scopeOf(option, sidOf(), 'getVariables', false).get()); };
        api.replaceVariables = function (vars, option) {
            var s = sidOf(), v = cleanTable(vars, 'replaceVariables');
            varWrite(s, 'replaceVariables', option, [v], function () { return { next: v, result: undefined }; });
        };
        api.insertOrAssignVariables = function (vars, option) {
            var s = sidOf(), v = cleanTable(vars, 'insertOrAssignVariables');
            return varWrite(s, 'insertOrAssignVariables', option, [v], function (cur) { var next = V.merge(cur, v); return { next: next, result: clone(next) }; });
        };
        api.insertVariables = function (vars, option) {
            var s = sidOf(), v = cleanTable(vars, 'insertVariables');
            return varWrite(s, 'insertVariables', option, [v], function (cur) { var next = V.insert(cur, v); return { next: next, result: clone(next) }; });
        };
        api.deleteVariable = function (path, option) {
            var s = sidOf();
            return varWrite(s, 'deleteVariable', option, [path], function (cur) {
                var r = V.unset(cur, path);
                return { next: r.deleted ? r.value : undefined, result: { variables: clone(r.value), delete_occurred: r.occurred } };   // 照 lodash unset：没有的路径也是 true
            });
        };
        api.updateVariablesWith = function (fn, option) {
            var cur = api.getVariables(option);
            var r = fn(cur);
            var done = function (next) { next = next === undefined ? cur : next; api.replaceVariables(next, option); return next; };
            return r && typeof r.then === 'function' ? r.then(done) : done(r);
        };
        api.getAllVariables = function () {
            fresh();
            var s = sidOf(), out = {};
            var add = function (t) { Object.keys(t || {}).forEach(function (k) { if (k !== '__proto__') out[k] = t[k]; }); };
            add(M.vars.global); add(M.vars.character);
            if (s != null) add(M.vars.script[s]);
            add(M.vars.chat);
            return clone(out);
        };
        api.registerVariableSchema = function () { /* 只影响酒馆助手的变量管理器界面，对代码没有作用 */ };

        api.setChatMessages = function (msgs, opt) { return rpc('setChatMessages', [msgs, opt], sidOf()); };
        api.setChatMessage = function (v, id, opt) { return rpc('setChatMessage', [v, id, opt], sidOf()); };
        api.createChatMessages = function (msgs, opt) { return rpc('createChatMessages', [msgs, opt], sidOf()); };
        api.deleteChatMessages = function (ids, opt) { return rpc('deleteChatMessages', [ids, opt], sidOf()); };
        api.triggerSlash = function (cmd) { return rpc('triggerSlash', [String(cmd)], sidOf()); };
        api.triggerSlashWithResult = api.triggerSlash;
        api.substitudeMacros = function (text) { return rpc('substitudeMacros', [String(text === undefined ? '' : text)], sidOf()); };
        api.reloadIframe = function () { rpc('reloadIframe', [], sidOf()).then(null, function () {}); };
        api.errorCatched = function (fn) {
            return function () {
                var s = sidOf();
                try {
                    var r = fn.apply(this, arguments);
                    if (r && typeof r.then === 'function') return r.then(null, function (err) { log(s, 'error', toText(err) + hint(toText(err))); throw err; });
                    return r;
                } catch (err) { log(s, 'error', toText(err) + hint(toText(err))); throw err; }
            };
        };
        api.$ = jqFor(fixedSid);
        api.jQuery = api.$;
        return api;
    }

    function cleanButtons(list) {
        var out = [];
        list.forEach(function (b) {
            if (out.length >= 50 || !b || typeof b !== 'object') return;
            out.push({ name: String(b.name === undefined ? '' : b.name).slice(0, 100), visible: b.visible !== false });
        });
        return out;
    }
    /** 酒馆 utils.js getStringHash 用的 cyrb53（公有领域的 53 位字符串哈希，按算法自己写的）；酒馆助手的按钮事件名 = 脚本 id + '_' + 它 */
    function cyrb53(str) {
        var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
        for (var i = 0; i < str.length; i++) {
            var ch = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return 4294967296 * (2097151 & h2) + (h1 >>> 0);
    }

    // ───────── 找酒馆页面元素：只报告、不改返回值 ─────────
    // 酒馆里脚本的 $ 是酒馆主页面的 jQuery，下面这些都是酒馆页面上的元素；Juttu 的沙箱里没有它们
    var TAVERN = [
        ['#send_textarea', '输入框'], ['#send_but', '发送按钮'], ['#send_form', '输入区'], ['#chat', '聊天区'], ['.mes_text', '楼层的正文'],
        ['.mes_buttons', '楼层的按钮'], ['.mes', '楼层'], ['#extensionsMenu', '扩展菜单'], ['#qr--bar', '快速回复栏'], ['#leftSendForm', '输入区左边的按钮'],
        ['#rightSendForm', '输入区右边的按钮'], ['#options', '选项菜单'], ['#top-bar', '顶栏'], ['#top-settings-holder', '顶栏的设置'],
        ['#character_popup', '角色卡弹窗'], ['#sheld', '聊天栏'], ['#expression-wrapper', '表情立绘'], ['#movingDivs', '浮动面板'],
        ['#extensions_settings', '扩展设置面板'], ['#extensions_settings2', '扩展设置面板'], ['#form_sheld', '输入区'], ['#chat_header', '聊天区顶部'],
    ];
    function tavernHit(sel) {
        if (typeof sel !== 'string') return null;
        for (var i = 0; i < TAVERN.length; i++) {
            var k = TAVERN[i][0], at = sel.indexOf(k);
            while (at >= 0) {
                var after = sel.charAt(at + k.length);
                if (!/[\w-]/.test(after)) return TAVERN[i];
                at = sel.indexOf(k, at + 1);
            }
        }
        return null;
    }
    function domCheck(sel, sid) {
        var hit = tavernHit(sel);
        if (!hit) return;
        if (sid === undefined) sid = caller();
        logOnce(sid, 'unsupported', '脚本「' + nameOf(sid) + '」想操作酒馆页面的 ' + hit[0] + '（' + hit[1] + '），Juttu 不支持：脚本运行在独立的沙箱里，没有酒馆的页面元素');
    }
    var JQ = null;
    var jqCache = Object.create(null);
    function jqFor(sid) {
        // 直通模式：$ 就是绑着主页面的那份 jQuery 本身（照酒馆助手），不包检测——主页面上本来就有这些元素，也不该报「不支持」。
        // 全局那份 api（GLOBAL = makeApi(null)）在 jQuery 装好之前就建了，拿到的还是下面的代理；代理在直通时同样不检测
        if (TRUSTED && JQ) return JQ;
        var k = sid === null ? '\u0000global' : sid;
        if (jqCache[k]) return jqCache[k];
        var p = new Proxy(function () {}, {
            apply: function (t, self, args) {
                if (!JQ) throw new Error('jQuery 还没加载');
                var r = JQ.apply(self, args);
                var sel = args[0];
                if (!TRUSTED && typeof sel === 'string' && sel.trim().charAt(0) !== '<' && r && r.length === 0) domCheck(sel, sid === null ? undefined : sid);
                return r;
            },
            get: function (t, prop) { return JQ ? JQ[prop] : undefined; },
            set: function (t, prop, v) { if (JQ) JQ[prop] = v; return true; },
            has: function (t, prop) { return JQ ? prop in JQ : false; },
        });
        jqCache[k] = p;
        return p;
    }
    // 直通模式不装：脚本查的是主页面（window.parent.document 或 $），查自己这个隐藏文档查不到东西是正常的，不该报「不支持」
    if (!TRUSTED) ['querySelector', 'querySelectorAll', 'getElementById'].forEach(function (fnName) {
        var orig = Document.prototype[fnName];
        Document.prototype[fnName] = function (s) {
            var r = orig.apply(this, arguments);
            var empty = fnName === 'querySelectorAll' ? r.length === 0 : !r;
            if (empty && this === document) domCheck(fnName === 'getElementById' ? '#' + s : s);
            return r;
        };
    });

    // ───────── 全局：没实现的、SillyTavern、TavernHelper ─────────

    var unimpl = Object.create(null);
    function unimplemented(name) {
        if (!unimpl[name]) {
            var why = BOOT.unimplemented[name] || 'Juttu 暂不支持';
            unimpl[name] = function () {
                var s = caller();
                logOnce(s, why.indexOf('不支持') === 0 && why.indexOf('暂') < 0 ? 'unsupported' : 'unimplemented', '脚本「' + nameOf(s) + '」调用了 ' + name + '：' + why);
                return Promise.resolve(undefined);
            };
        }
        return unimpl[name];
    }

    function saveChat() { return Promise.resolve(); }
    function context() {
        fresh();
        var c = {
            // variables：酒馆聊天数组里每楼的 variables（按候选的数组）。MVU 生态的代码会直接读 SillyTavern.chat[i].variables[swipe_id]；
            // 副本里只有当前候选那一格（别的格是 {}），给的是副本里的对象本身（不拷贝，和酒馆一样是「活的」；改了只影响沙箱自己的副本）
            chat: M.chat.map(function (m) {
                var vars = []; for (var k = 0; k <= (m.swipe_id | 0); k++) vars.push(k === (m.swipe_id | 0) ? (m.data || {}) : {});
                return { name: m.name, is_user: m.role === 'user', is_system: m.is_hidden, mes: m.message, message_id: m.message_id, swipe_id: m.swipe_id, swipes: m.swipes.slice(), variables: vars };
            }),
            name1: M.ctx.name1, name2: M.ctx.name2, characterId: 0, chatId: M.ctx.chatId, groupId: null,
            characters: [{ name: M.ctx.name2, avatar: '', data: clone(M.card.raw && M.card.raw.data) }],
            chatMetadata: { variables: clone(M.vars.chat) },
            getCurrentChatId: function () { return M.ctx.chatId; },
            onlineStatus: 'connected',
            // saveChat / saveChatConditional（2026-12）：Juttu 每次改动都自动存盘，没有「手动存一下聊天文件」；MVU 生态的脚本改完楼层会调它
            saveChat: saveChat, saveChatConditional: saveChat,
        };
        return new Proxy(c, {
            get: function (t, p) {
                if (typeof p === 'string' && !(p in t) && p !== 'then' && p !== 'toJSON') logOnce(caller(), 'unsupported', 'Juttu 没有提供 SillyTavern.getContext().' + p + '（读到的是 undefined）');
                return t[p];
            },
        });
    }
    var SillyTavern = new Proxy({}, {
        get: function (t, p) {
            if (p === 'getContext') return context;
            if (typeof p !== 'string' || p === 'then' || p === 'toJSON') return undefined;
            return context()[p];
        },
    });

    var GLOBAL = makeApi(null);
    var impl = {};
    Object.keys(GLOBAL).forEach(function (k) { impl[k] = GLOBAL[k]; });
    impl.getChatMessages = getChatMessages;
    impl.getLastMessageId = function () { fresh(); return M.chat.length - 1; };
    impl.getCurrentMessageId = function () { throw new Error('getCurrentMessageId 只能在消息里的前端卡里用（脚本不在任何一楼里）'); };
    impl.getMessageId = function (name) {
        var m = /^TH-message--(\d+)--\d+$/.exec(String(name));
        if (!m) throw new Error('getMessageId: 无法从 ' + name + ' 解析出楼层号');
        return Number(m[1]);
    };
    impl.getCharData = function (name) {
        fresh();
        if (name === undefined || name === null || name === 'current' || name === M.ctx.name2) return clone(M.card.raw);
        return null;
    };
    impl.getCharAvatarPath = function (name) {
        fresh();
        if (name === undefined || name === null || name === 'current' || name === M.ctx.name2) return M.card.avatar || null;
        return null;
    };
    impl.getCurrentCharacterName = function () { fresh(); return M.ctx.name2; };
    impl.getCharacterNames = function () { fresh(); return [M.ctx.name2]; };
    impl.getCurrentPersonaName = function () { fresh(); return M.ctx.name1; };
    impl.getTavernHelperVersion = function () { return BOOT.versions.helper; };
    impl.getFrontendVersion = impl.getTavernHelperVersion;
    impl.getTavernVersion = function () { return BOOT.versions.tavern; };
    impl.initializeGlobal = function (name, value) {
        name = String(name);
        try { Object.defineProperty(W, name, { value: value, configurable: true, writable: true, enumerable: false }); } catch (e) { /* ignore */ }
        fire('global_' + name + '_initialized', []);
    };
    impl.waitGlobalInitialized = function (name) {
        name = String(name);
        // 酒馆助手：等 'Mvu' 时还要等到第 0 楼或最近 10 楼里有 stat_data（global.ts waitMvu；waitUntil 默认最多 5 秒，超时也照常返回）
        var after = function () { return name === 'Mvu' ? waitMvuData().then(function () { return W[name]; }) : W[name]; };
        if (name in W) return Promise.resolve(after());
        return new Promise(function (resolve) { on(null, 'global_' + name + '_initialized', function () { resolve(after()); }, { once: true }); });
    };
    function hasMvuData() {
        var ok = function (m) { return !!(m && m.data && typeof m.data === 'object' && m.data.stat_data !== undefined); };
        if (ok(M.chat[0])) return true;
        for (var i = Math.max(0, M.chat.length - 10); i < M.chat.length; i++) if (ok(M.chat[i])) return true;
        return false;
    }
    function waitMvuData() {
        return new Promise(function (resolve) {
            var t0 = Date.now();
            (function poll() { fresh(); if (hasMvuData() || Date.now() - t0 > 5000) resolve(); else setTimeout(poll, 100); })();
        });
    }
    impl.getAllEnabledScriptButtons = function () {
        var out = {};
        ORDER.forEach(function (id) {
            var b = SCRIPTS[id].button;
            var vis = b && b.enabled ? b.buttons.filter(function (x) { return x.visible; }) : [];
            if (vis.length) out[id] = vis.map(function (x) { return { button_id: id + '_' + cyrb53(x.name), button_name: x.name }; });
        });
        return out;
    };
    impl.iframe_events = {
        MESSAGE_IFRAME_RENDER_STARTED: 'message_iframe_render_started', MESSAGE_IFRAME_RENDER_ENDED: 'message_iframe_render_ended',
        GENERATION_REQUESTED: 'js_generation_requested', GENERATION_STARTED: 'js_generation_started',
        STREAM_TOKEN_RECEIVED_FULLY: 'js_stream_token_received_fully', STREAM_TOKEN_RECEIVED_INCREMENTALLY: 'js_stream_token_received_incrementally',
        GENERATION_ENDED: 'js_generation_ended',
    };
    impl.tavern_events = Object.assign({}, BOOT.tavernEvents);   // 酒馆 event_types 的全集（名字 → 值）；Juttu 真的会发的见 script-host.js emitTavernEvent 的调用方
    function toast(type) {
        return function (message, title) { rpc('toastr', [type, toText(message), title === undefined ? '' : toText(title)], caller()).then(null, function () {}); };
    }
    impl.toastr = { info: toast('info'), success: toast('success'), warning: toast('warning'), error: toast('error'), clear: function () {}, remove: function () {}, options: {} };

    // ───────── 世界书（2026-12；宿主 ui/worldbook-host.js，格式对应 src/worldbook-format.js，契约 types.js「卡脚本的世界书接口」）─────────
    // 名字和签名照酒馆助手公开的类型定义（@types/function/worldbook.d.ts、lorebook.d.ts、lorebook_entry.d.ts）。
    // 同步的（getWorldbookNames、getCharWorldbookNames、getLorebookSettings……）读副本里的书名（M.ctx.worldbooks）；读写条目走 RPC（Promise，酒馆助手里也是）。
    // 带函数参数的（updateWorldbookWith、deleteWorldbookEntries……）函数过不了 postMessage：在这里拆成「读 → 调函数 → 整本写回 → 再读」，同酒馆助手的做法。
    // 写入只在这张卡自带的书和绑定到这张卡的书里允许（宿主判断，拒绝时 Promise reject、脚本日志里有原因）。
    var WBN = function () {
        fresh();
        var w = M.ctx && M.ctx.worldbooks;
        return w && typeof w === 'object' ? w : { names: [], global: [], primary: null, additional: [], settings: {} };
    };
    var notCurrentChar = function (who, fn) { if (who !== undefined && who !== null && who !== 'current' && who !== M.ctx.name2) throw new Error(fn + '：Juttu 只能查当前角色卡的世界书'); };
    var wbRpc = function (method, args) { return rpc(method, args, caller()); };
    // 写回时带上「脚本读到时的原样」（2026-12 复核）：宿主按 uid 三方合并（worldbook-format.js mergeScriptEdits），只落下脚本相对读到时改过的字段 /
    // 增删的条目，其余以存储里现在的为准（读到写回之间用户在「世界书」页改的不会被冲掉，我们不认识的字段也不会丢）。
    // 直接调 getWorldbook / getLorebookEntries 读到的，记在 WB_READ 里（按格式 + 书名，一份拷贝），之后 replaceWorldbook 写这本书时带上；写过就清掉
    // （之后没再读就写 = 宿主拿现在的条目当原样）
    var WB_READ = Object.create(null);
    var wbKey = function (f, n) { return f + '\u0000' + String(n); };
    var wbGet = function (name, f, s) { return rpc('wbGet', [name, f], s).then(function (d) { WB_READ[wbKey(f, name)] = clone(d); return d; }); };
    var wbPut = function (name, next, f, s, base) {
        var b = base !== undefined ? base : WB_READ[wbKey(f, name)];
        delete WB_READ[wbKey(f, name)];
        return rpc('wbReplace', [name, next, f, b === undefined ? null : b], s);
    };
    /** 读 → 调函数（函数可以原地改它拿到的数组，所以原样先拷一份）→ 写回 → 再读 */
    var wbUpdate = function (name, f, s, fn) {
        var base;
        return rpc('wbGet', [name, f], s).then(function (d) { base = clone(d); return fn(d); })
            .then(function (next) { return wbPut(name, next, f, s, base); })
            .then(function () { return wbGet(name, f, s); });
    };
    impl.getWorldbookNames = function () { return clone(WBN().names || []); };
    impl.getGlobalWorldbookNames = function () { return clone(WBN().global || []); };
    impl.getCharWorldbookNames = function (who) { notCurrentChar(who, 'getCharWorldbookNames'); var w = WBN(); return { primary: w.primary == null ? null : w.primary, additional: clone(w.additional || []) }; };
    impl.getChatWorldbookName = function () { return null; };   // Juttu 没有聊天绑定的世界书
    impl.rebindGlobalWorldbooks = function (names) { return wbRpc('wbRebindGlobal', [names]); };
    impl.rebindCharWorldbooks = function (who, binding) { return wbRpc('wbRebindChar', [who, binding]); };
    impl.rebindChatWorldbook = function () { return wbRpc('wbChat', ['rebindChatWorldbook']); };
    impl.getOrCreateChatWorldbook = function () { return wbRpc('wbChat', ['getOrCreateChatWorldbook']); };
    impl.getWorldbook = function (name) { return wbGet(name, 'new', caller()); };
    impl.createWorldbook = function (name, entries) { return wbRpc('wbCreate', [name, entries || [], 'new', 'create']); };
    impl.createOrReplaceWorldbook = function (name, entries) { return wbRpc('wbCreate', [name, entries || [], 'new', 'replace']); };
    impl.deleteWorldbook = function (name) { return wbRpc('wbDelete', [name]); };
    impl.replaceWorldbook = function (name, entries) { return wbPut(name, entries, 'new', caller()).then(function () {}); };
    impl.updateWorldbookWith = function (name, updater) { return wbUpdate(name, 'new', caller(), function (data) { return updater(data); }); };
    impl.createWorldbookEntries = function (name, newEntries) {
        var start = 0, before = null;
        return wbUpdate(name, 'new', caller(), function (data) {
            start = data.length;
            before = {}; data.forEach(function (e) { before[e.uid] = 1; });
            return data.concat(Array.isArray(newEntries) ? newEntries : []);
        }).then(function (wb) { return { worldbook: wb, new_entries: wb.filter(function (e) { return !before[e.uid]; }) }; });
    };
    impl.deleteWorldbookEntries = function (name, predicate) {
        var deleted = [];
        return wbUpdate(name, 'new', caller(), function (data) {
            var keep = [];
            data.forEach(function (e) { if (predicate(e)) deleted.push(e); else keep.push(e); });
            return keep;
        }).then(function (wb) { return { worldbook: wb, deleted_entries: deleted }; });
    };
    // 旧的 lorebook 接口（酒馆助手标了 @deprecated，但很多卡还在用）
    impl.getLorebooks = function () { return clone(WBN().names || []); };
    impl.getCharLorebooks = function (o) { notCurrentChar(o && o.name, 'getCharLorebooks'); var w = WBN(); return { primary: w.primary == null ? null : w.primary, additional: clone(w.additional || []) }; };
    impl.getCurrentCharPrimaryLorebook = function () { var p = WBN().primary; return p == null ? null : p; };
    impl.getChatLorebook = function () { return null; };
    impl.setChatLorebook = function () { return wbRpc('wbChat', ['setChatLorebook']); };
    impl.getOrCreateChatLorebook = function () { return wbRpc('wbChat', ['getOrCreateChatLorebook']); };
    impl.setCurrentCharLorebooks = function (lb) { return wbRpc('wbRebindChar', ['current', lb]); };
    impl.createLorebook = function (name) { return wbRpc('wbCreate', [name, [], 'old', 'create']); };
    impl.deleteLorebook = function (name) { return wbRpc('wbDelete', [name]); };
    impl.getLorebookSettings = function () { return clone(WBN().settings || {}); };
    impl.setLorebookSettings = function () { wbRpc('wbSetSettings', []).then(null, function () {}); };   // 酒馆助手里是同步的、返回 void；宿主拒绝并记日志
    impl.getLorebookEntries = function (name, o) {
        var filter = o && o.filter && o.filter !== 'none' && typeof o.filter === 'object' ? o.filter : null;
        return wbGet(name, 'old', caller()).then(function (list) {
            if (!filter) return list;
            // 酒馆助手的 filter：数组字段要包含给的每一项、字符串字段要包含给的子串、别的要相等
            return list.filter(function (e) {
                return Object.keys(filter).every(function (f) {
                    var v = e[f], want = filter[f];
                    if (Array.isArray(v)) return [].concat(want).every(function (x) { return v.indexOf(x) >= 0; });
                    if (typeof v === 'string') return v.indexOf(String(want)) >= 0;
                    return v === want;
                });
            });
        });
    };
    impl.replaceLorebookEntries = function (name, entries) { return wbPut(name, entries, 'old', caller()).then(function () {}); };
    impl.updateLorebookEntriesWith = function (name, updater) { return wbUpdate(name, 'old', caller(), function (d) { return updater(d); }); };
    impl.setLorebookEntries = function (name, entries) {
        return impl.updateLorebookEntriesWith(name, function (data) {
            (Array.isArray(entries) ? entries : []).forEach(function (p) {
                var t = p && data.find(function (e) { return e.uid === p.uid; });
                if (t) Object.keys(p).forEach(function (k) { if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && p[k] !== undefined) t[k] = p[k]; });
            });
            return data;
        });
    };
    impl.createLorebookEntries = function (name, entries) {
        var newUids = [];
        return impl.updateLorebookEntriesWith(name, function (data) {
            var used = {}; data.forEach(function (e) { used[e.uid] = 1; });
            var next = 0;
            var add = (Array.isArray(entries) ? entries : []).map(function (p) {
                while (used[next]) next++;
                used[next] = 1; newUids.push(next);
                return Object.assign({}, p, { uid: next });
            });
            return data.concat(add);
        }).then(function (list) { return { entries: list, new_uids: newUids }; });
    };
    impl.deleteLorebookEntries = function (name, uids) {
        var drop = {}, hit = false;
        (Array.isArray(uids) ? uids : []).forEach(function (u) { drop[u] = 1; });
        return impl.updateLorebookEntriesWith(name, function (data) {
            return data.filter(function (e) { if (drop[e.uid]) { hit = true; return false; } return true; });
        }).then(function (list) { return { entries: list, delete_occurred: hit }; });
    };
    /**
     * WORLDINFO_ENTRIES_LOADED（宿主 ui/worldbook-host.js wiEntriesForSend 在真发送、世界书扫描之前请求）：
     * 参数照酒馆 getSortedEntries：{globalLore, characterLore, chatLore, personaLore}，每项是条目数组（酒馆世界书文件的字段 + world = 书名）。
     * 依次 await 每个监听器（它们原地改数组 / 条目），然后把改过的四个数组交回去；宿主拿它扫描这一次（不落盘）。
     */
    function wiLoaded(d) {
        scriptsSettled.then(function () {
            var arg = d.lists && typeof d.lists === 'object' ? d.lists : {};
            ['globalLore', 'characterLore', 'chatLore', 'personaLore'].forEach(function (k) { if (!Array.isArray(arg[k])) arg[k] = []; });
            var n = (listeners.get('worldinfo_entries_loaded') || []).length;
            return fireAwait('worldinfo_entries_loaded', [arg]).then(function () { post({ kind: 'mvuDone', id: d.id, ok: true, results: [arg, n] }); });
        }).then(null, function (err) {
            try { post({ kind: 'mvuDone', id: d.id, ok: false, error: toText(err) }); } catch (e) { /* ignore */ }
        });
    }

    var TavernHelper = new Proxy(impl, {
        get: function (t, p) {
            if (p in t) return t[p];
            if (typeof p !== 'string' || p === 'then' || p === 'toJSON' || p === 'constructor') return undefined;
            return unimplemented(p);
        },
    });
    function define(name, value, writable) {
        try { Object.defineProperty(W, name, { value: value, configurable: true, writable: writable !== false, enumerable: false }); } catch (e) { /* ignore */ }
    }
    Object.keys(impl).forEach(function (name) { if (name !== '$' && name !== 'jQuery') define(name, impl[name]); });
    Object.keys(BOOT.unimplemented).forEach(function (name) { if (!(name in W)) define(name, unimplemented(name)); });
    define('TavernHelper', TavernHelper);
    define('SillyTavern', SillyTavern);

    // ───────── MVU（2026-12 第二批；宿主一侧 ui/mvu-sync.js、ui/script-host.js requestMvu，纯逻辑 src/mvu.js）─────────
    // 我们不跑 MVU 本体（卡里那条 import 由宿主去掉，见 mvu-detect.js），在这里给出它对外的全局 Mvu 和事件。
    // 这张卡用 MVU（宿主 BOOT.mvu / boot.mvu）时 LIB.mvu 是内联进来的 mvu.js（mvuFactory，和宿主同一份代码）。
    //   - Mvu 在任何脚本运行之前就挂好（真 MVU 是它的脚本加载完才 initializeGlobal；waitGlobalInitialized('Mvu') 的写法两边都能等到）。
    //   - 宿主请求 {kind:'mvuRun'}：等全部脚本加载完（监听器都注册了）再算——宿主已经先算过一遍（没有监听器）、和回复一起落盘了，
    //     这一遍带着卡脚本的监听器（依次 await，原地改参数生效），结果回给宿主盖上。出错 / 超时宿主保留自己那份。
    //   op 'run'：[{messageId, swipeId, assistant, skip, text, processed, content}] 依次算，第 k 楼的结果是第 k+1 楼的起点；
    //     assistant 楼算完发 BEFORE_MESSAGE_UPDATE({variables, message_id, swipe_id, message_content})，监听器改了 message_content 就带回去。
    //   op 'init'：第 0 楼（开场白）初始化：先发 VARIABLE_INITIALIZED(data, 开场白下标)，再对开场白正文跑更新（MVU variable_init.ts 的顺序）。
    var MVU = BOOT.mvu === true && LIB.mvu ? LIB.mvu : null;
    var settleScripts = null;
    var scriptsSettled = new Promise(function (r) { settleScripts = r; });   // 全部脚本加载完（成功或失败）后 resolve（maybeStart）
    function mvuHooks() {
        var H = {};
        Object.keys(MVU.HOOK_EVENTS).forEach(function (k) { H[k] = function () { return fireAwait(MVU.HOOK_EVENTS[k], Array.prototype.slice.call(arguments)); }; });
        return H;
    }
    function mvuRun(d) {
        // 这条通道不只给 MVU 用（2026-12）：op 'wiLoaded' = 宿主真发送之前请沙箱发 WORLDINFO_ENTRIES_LOADED（见下面「世界书」），和有没有 MVU 无关
        if (d.op === 'wiLoaded') { wiLoaded(d); return; }
        if (!MVU) { try { post({ kind: 'mvuDone', id: d.id, ok: false, error: '这个沙箱没有 MVU' }); } catch (e) { /* ignore */ } return; }
        scriptsSettled.then(function () {
            // 监听器常在 await waitGlobalInitialized('Mvu') 之后才注册：脚本都加载完之后再让一个宏任务，给它们的 await 链走完
            return new Promise(function (r) { setTimeout(r, 50); });
        }).then(function () {
            var H = mvuHooks(), results = [];
            if (d.op === 'init') {
                var data = d.pre && typeof d.pre === 'object' ? d.pre : {};
                return fireAwait(MVU.MVU_EVENTS.VARIABLE_INITIALIZED, [data, d.swipeId | 0]).then(function () {
                    return MVU.updateVariablesAsync(String(d.text || ''), data, { macros: function () { return String(d.processed || ''); }, hooks: H });
                }).then(function () { return [{ variables: data }]; });
            }
            var items = Array.isArray(d.items) ? d.items : [];
            var base = d.base && typeof d.base === 'object' ? d.base : null;
            var k = 0;
            function step() {
                if (k >= items.length || !base) return Promise.resolve(results);
                var it = items[k++];
                if (it.skip) { results.push(null); return step(); }
                var vars = clone(base);
                return MVU.updateVariablesAsync(String(it.text || ''), vars, { macros: function () { return String(it.processed || ''); }, hooks: H }).then(function () {
                    if (!it.assistant) return null;
                    var ctx = { variables: vars, message_id: it.messageId, swipe_id: it.swipeId | 0, message_content: String(it.content || '') };
                    return fireAwait(MVU.MVU_EVENTS.BEFORE_MESSAGE_UPDATE, [ctx]).then(function () { return ctx.message_content !== it.content ? String(ctx.message_content) : null; });
                }).then(function (content) {
                    results.push(content === null ? { variables: vars } : { variables: vars, content: content });
                    base = vars;
                    return step();
                });
            }
            return step();
        }).then(function (results) {
            post({ kind: 'mvuDone', id: d.id, ok: true, results: results });
        }).then(null, function (err) {
            log(null, 'warn', 'MVU 的变量更新（带脚本的监听器那一遍）出错了，用的是不带监听器算的结果：' + toText(err));
            try { post({ kind: 'mvuDone', id: d.id, ok: false, error: toText(err) }); } catch (e) { /* ignore */ }
        });
    }
    if (MVU) {
        var isVWD = function (v) { return Array.isArray(v) && v.length === 2 && typeof v[1] === 'string'; };
        var catData = function (data, category) { return !data ? undefined : category === 'display' ? data.display_data : category === 'delta' ? data.delta_data : data.stat_data; };
        // MagVarUpdate src/function/global/index.ts createMvu 的成员。getMvuData / replaceMvuData 就是 getVariables / replaceVariables（不传 option = 聊天变量）
        define('Mvu', Object.freeze({
            events: MVU.MVU_EVENTS,
            getMvuData: function (option) { return GLOBAL.getVariables(option); },
            replaceMvuData: function (data, option) { GLOBAL.replaceVariables(data, option); return Promise.resolve(); },
            // 在 old 的副本上跑一遍更新（会发 MVU 的事件、等监听器，同真 MVU），不写楼层。宏照 MVU 先替换（宿主算）
            parseMessage: function (message, old) {
                var result = clone(old && typeof old === 'object' ? old : {});
                var text = String(message === undefined ? '' : message);
                return rpc('substitudeMacros', [text], caller()).then(null, function () { return text; }).then(function (processed) {
                    return MVU.updateVariablesAsync(text, result, { macros: function () { return String(processed); }, hooks: mvuHooks() });
                }).then(function () { return result; });
            },
            getCurrentMvuData: function () { return impl.getCurrentMessageId(); },   // 已废弃；脚本里没有「当前楼」，和酒馆助手一样抛错
            replaceCurrentMvuData: function () { return Promise.reject(new Error('replaceCurrentMvuData 只能在消息里的前端卡里用（已废弃的接口）')); },
            reloadInitVar: function () { logOnce(caller(), 'unimplemented', 'Mvu.reloadInitVar：Juttu 不支持（已废弃的接口；初始值由 Juttu 在开场白 / 生成开始时自动读）'); return Promise.resolve(false); },
            setMvuVariable: function (data, path, value) {
                // 已废弃（MVU updateVariable）：按 set 的规矩改 data.stat_data（[值, "说明"] 只改第 0 项），不发事件
                if (!data || typeof data !== 'object' || !data.stat_data || !MVU.hasPath(data.stat_data, path)) return Promise.resolve(false);
                var old = MVU.getPath(data.stat_data, path);
                if (isVWD(old)) old[0] = value; else MVU.setPath(data.stat_data, path, value);
                return Promise.resolve(true);
            },
            getMvuVariable: function (data, path, o) {
                o = o || {};
                var v = MVU.getPath(catData(data, o.category), path);
                if (v === undefined) v = o.default_value;
                return isVWD(v) ? v[0] : v;
            },
            getRecordFromMvuData: function (data, category) { return catData(data, category); },
            isDuringExtraAnalysis: function () { return false; },
            invokeExtraModelWithStrategy: function () { logOnce(caller(), 'unimplemented', 'Mvu.invokeExtraModelWithStrategy：Juttu 不支持「额外模型解析」，返回 null'); return Promise.resolve(null); },
        }));
    }
    define('__VUE_PROD_DEVTOOLS__', false);
    define('__VUE_OPTIONS_API__', true);
    define('__VUE_PROD_HYDRATION_MISMATCH_DETAILS__', false);

    // 每个脚本一份的函数（前缀里解构出来的就是这个对象）。只认启动时登记过的脚本 id
    var PREFIX_NAMES = Object.keys(GLOBAL);
    define('__smalltalkApi', function (sid) {
        sid = String(sid);
        if (!SCRIPTS[sid]) throw new Error('__smalltalkApi：不认识的脚本 id ' + sid);
        if (!SCRIPTS[sid].api) SCRIPTS[sid].api = makeApi(sid);
        return SCRIPTS[sid].api;
    }, false);

    /** 脚本自己声明了同名的顶层变量 / 函数 / import：这个名字不能放进前缀（会重复声明） */
    function declared(code, name) {
        var n = name.replace(/\$/g, '\\$');
        var re = new RegExp('(?:^|[^.\\w$])(?:(?:const|let|var)\\s+' + n + '(?![\\w$])|function\\s*\\*?\\s*' + n + '\\s*\\(|class\\s+' + n + '(?![\\w$])|import\\s+' + n + '(?![\\w$])|\\bas\\s+' + n + '(?![\\w$])|(?:const|let|var)\\s*[{[][^}\\]]*(?:^|[^.\\w$])' + n + '(?![\\w$]))');
        return re.test(code);
    }

    // ───────── 启动：库加载完 + 宿主的 boot 都到了才装脚本 ─────────

    function maybeStart() {
        if (booted || !libsReady || !bootData) return;
        booted = true;
        applyAll(Array.isArray(bootData.ops) ? bootData.ops : []);
        lsBoot(bootData.storage);
        var list = Array.isArray(bootData.scripts) ? bootData.scripts : [];
        list.forEach(function (s) {
            var id = String(s.id);
            if (SCRIPTS[id]) return;
            SCRIPTS[id] = { id: id, name: String(s.name || ''), info: String(s.info || ''), code: String(s.code || ''),
                button: { enabled: !!(s.button && s.button.enabled !== false), buttons: cleanButtons((s.button && Array.isArray(s.button.buttons)) ? s.button.buttons : []) },
                status: 'loading', api: null, skip: s.skip === true, note: typeof s.note === 'string' ? s.note.slice(0, 200) : '' };
            ORDER.push(id);
            // 这个脚本 import 的远程地址 → 它（见 sidFromStack）；已经登记过的地址不改（算第一个脚本的）
            SCRIPTS[id].remote = [];
            (Array.isArray(s.remote) ? s.remote : []).forEach(function (u) {
                if (typeof u !== 'string') return;
                var c = canonUrl(u);
                if (SCRIPTS[id].remote.indexOf(c) < 0) SCRIPTS[id].remote.push(c);
                if (REMOTE2ID[c] === undefined) REMOTE2ID[c] = id;
            });
        });
        var left = ORDER.length;
        var settle = settleScripts;
        // 都加载完时报一次「有没有人听 WORLDINFO_ENTRIES_LOADED」（监听器常在 await 之后才注册：晚一个宏任务再报；之后有变化时 on / off 会再报）
        var doneOne = function () { left--; if (left === 0) { appReadyFired = true; fire('app_ready', []); settle(); setTimeout(function () { wiListenCheck(true); }, 300); } };
        if (!left) { settle(); wiListenCheck(true); return; }
        ORDER.forEach(function (id) {
            var s = SCRIPTS[id];
            // MVU 本体（宿主认出来、整个不跑的，script-host.js bootScript）：不加载，状态点显示「运行中：MVU：内置实现」
            if (s.skip) { setStatus(id, 'running', s.note || 'MVU：内置实现'); doneOne(); return; }
            var skip = PREFIX_NAMES.filter(function (n) { return declared(s.code, n); });
            if (skip.length) log(id, 'warn', '脚本自己声明了 ' + skip.join('、') + '：这几个名字用的是全局版本（getScriptId 等按调用栈认是哪个脚本，认不出来时会报错）');
            var names = PREFIX_NAMES.filter(function (n) { return skip.indexOf(n) < 0; });
            var prefix = 'const {' + names.join(', ') + '} = __smalltalkApi(' + JSON.stringify(id) + ');';
            var url = URL.createObjectURL(new Blob([prefix + s.code], { type: 'text/javascript' }));
            s.url = url;
            URL2ID[url] = id;
            var el = document.createElement('script');
            el.type = 'module';
            el.setAttribute('data-script-id', id);
            el.onload = function () { setStatus(id, 'running', s.note); doneOne(); };
            el.onerror = function () { doneOne(); };   // 原因由上面的 error 监听（捕获阶段）记
            el.src = url;
            document.head.appendChild(el);
        });
    }

    var libsStarted = false;
    function libsDone() {
        libsReady = true;
        if (!TRUSTED) watchRegions();
        if (JQ) { define('$', TRUSTED ? JQ : jqFor(null)); define('jQuery', TRUSTED ? JQ : jqFor(null)); }
        try { post({ kind: 'ready' }); } catch (e) { /* ignore */ }
        maybeStart();
    }
    define('__smalltalkLibsReady', function () {
        if (libsStarted) return;
        libsStarted = true;
        if (!TRUSTED) { JQ = typeof W.jQuery === 'function' ? W.jQuery : null; libsDone(); return; }
        // 直通模式：要一份「在这个 iframe 里运行、但绑着主页面 window / document」的 jQuery（酒馆助手里脚本的 $ 是酒馆页面的 jQuery）。
        // 做法：拿 jQuery 的源码，当成 CommonJS 模块执行，实参 window = 主页面。jQuery 的 UMD 头看到 module.exports 就走 factory(global, true)：
        //   noGlobal = true，不往主页面挂 window.$ / jQuery（主页面不被污染，拆的时候也不用收拾）；它内部的 document 就是主页面的 document。
        // 函数对象、事件回调都属于这个 iframe 的 realm：iframe 一移除，它在主页面上注册的监听、MutationObserver、定时器都不会再被调用（原型实测）。
        // $(window) 里的 window 是脚本自己的 window（这个 iframe），所以 $(window).on('pagehide') 在拆的时候能收到。
        // 地址是宿主算好的本站 vendor 文件（同源），不经过任何别的站点
        fetch(BOOT.jqueryUrl).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.text();
        }).then(function (text) {
            var mod = { exports: {} };
            new Function('window', 'module', 'exports', text)(HOST, mod, mod.exports);
            JQ = typeof mod.exports === 'function' ? mod.exports : null;
            if (!JQ) log(null, 'error', 'jQuery 没装上（脚本里的 $ 用不了）');
            libsDone();
        }, function (e) {
            log(null, 'error', '没能加载 jQuery（脚本里的 $ 用不了）：' + toText(e));
            libsDone();
        });
    }, false);
}

/**
 * 脚本里调用时只记一条日志、resolve(undefined) 的名字，以及日志里怎么说（「暂不支持」= 用户说先不做或以后会做；「不支持」= 注定做不了）。
 * 摘自酒馆助手 4.12.2 的 TavernHelper 全集里我们没实现的那些（只是名字，用来让「typeof xxx === 'function'」的脚本不直接 ReferenceError，
 * 也让用户在日志里看到卡要什么）。
 */
const LATER = 'Juttu 暂不支持（以后的版本可能会做）';
const NOT_NOW = 'Juttu 暂不支持（这一类功能先不做：脚本改世界书 / 预设、往发送内容里插东西、注册新的宏）';
const NEVER_SERVER = '不支持：它要用酒馆的服务器 / 酒馆主页面，Juttu 没有';
const NEVER_KEY = '不支持：它要用别的接口地址和 key，Juttu 只用你在手机 Settings 的「接口」页选的接口';
export const SCRIPT_UNIMPLEMENTED = Object.freeze({
    ...Object.fromEntries(['audioEnable', 'audioImport', 'audioMode', 'audioPlay', 'audioSelect', 'playAudio', 'pauseAudio', 'getAudioList', 'replaceAudioList',
        'appendAudioList', 'getAudioSettings', 'setAudioSettings', 'getCurrentAudio', 'rotateChatMessages', 'formatAsDisplayedMessage', 'refreshOneMessage',
        'generate', 'generateRaw', 'stopAllGeneration', 'stopGenerationById', 'getScriptTrees', 'replaceScriptTrees', 'updateScriptTreesWith',
        'formatAsTavernRegexedString', 'getTavernRegexes', 'isCharacterTavernRegexesEnabled', 'getCharacterIds', 'getCurrentCharacterId', 'getCharacter',
        'getPersonaNames', 'getPersonaIds', 'getCurrentPersonaId', 'getPersona', 'getPersonaAvatarPath'].map(n => [n, LATER])),
    // 世界书 / lorebook 那一组 2026-12 起实现了（见 scriptStubMain「世界书」），不在这里
    ...Object.fromEntries([
        'getPreset', 'getPresetNames', 'getLoadedPresetName', 'loadPreset', 'createPreset', 'createOrReplacePreset', 'deletePreset', 'renamePreset',
        'replacePreset', 'updatePresetWith', 'setPreset', 'injectPrompts', 'uninjectPrompts', 'registerMacroLike', 'unregisterMacroLike',
        'replaceTavernRegexes', 'updateTavernRegexesWith', 'createCharacter', 'createOrReplaceCharacter', 'replaceCharacter', 'updateCharacterWith',
        'deleteCharacter', 'createPersona', 'createOrReplacePersona', 'replacePersona', 'updatePersonaWith', 'deletePersona'].map(n => [n, NOT_NOW])),
    ...Object.fromEntries(['retrieveDisplayedMessage', 'getChatHistoryBrief', 'getChatHistoryDetail', 'isAdmin', 'getTavernHelperExtensionId',
        'getExtensionType', 'getExtensionStatus', 'isInstalledExtension', 'installExtension', 'uninstallExtension', 'reinstallExtension', 'updateExtension',
        'getTavernFile', 'uploadTavernFile', 'deleteTavernFile', 'importRawCharacter', 'importRawPreset', 'importRawChat', 'importRawWorldbook',
        'importRawTavernRegex', 'updateTavernHelper', 'builtin'].map(n => [n, NEVER_SERVER])),
    ...Object.fromEntries(['getModelList', 'getProxyPresetNames'].map(n => [n, NEVER_KEY])),
});

/** 脚本能 RPC 到宿主的方法（白名单）。变量的读、聊天的读都在沙箱里同步做，不在这里 */
export const SCRIPT_BRIDGED = Object.freeze(['setChatMessages', 'setChatMessage', 'createChatMessages', 'deleteChatMessages',
    'replaceVariables', 'insertOrAssignVariables', 'insertVariables', 'deleteVariable', 'triggerSlash', 'substitudeMacros', 'eventEmit', 'toastr', 'reloadIframe', 'replaceScriptButtons', 'openUrl', 'storageWrite',
    // 世界书（2026-12，ui/worldbook-host.js）：沙箱里的 getWorldbook / updateWorldbookWith / 旧的 lorebook 接口……都拆成这几个
    'wbGet', 'wbReplace', 'wbCreate', 'wbDelete', 'wbRebindChar', 'wbRebindGlobal', 'wbChat', 'wbSettings', 'wbSetSettings', 'wbListen']);

/** 酒馆 1.19.0 public/scripts/events.js 的 event_types 全集（只是名字 → 值；脚本里 tavern_events.X 要拿到对的字符串）。Juttu 真的会发哪些见 ui/script-host.js emitTavernEvent 的调用方 */
export const TAVERN_EVENTS = Object.freeze({
    APP_INITIALIZED: 'app_initialized', APP_READY: 'app_ready', EXTRAS_CONNECTED: 'extras_connected', MESSAGE_SWIPED: 'message_swiped', MESSAGE_SENT: 'message_sent',
    MESSAGE_RECEIVED: 'message_received', MESSAGE_EDITED: 'message_edited', MESSAGE_DELETED: 'message_deleted', MESSAGE_UPDATED: 'message_updated', MESSAGE_FILE_EMBEDDED: 'message_file_embedded',
    MESSAGE_REASONING_EDITED: 'message_reasoning_edited', MESSAGE_REASONING_DELETED: 'message_reasoning_deleted', MESSAGE_SWIPE_DELETED: 'message_swipe_deleted', MORE_MESSAGES_LOADED: 'more_messages_loaded', IMPERSONATE_READY: 'impersonate_ready',
    CHAT_CHANGED: 'chat_id_changed', GENERATION_STARTED: 'generation_started', GENERATION_STOPPED: 'generation_stopped', GENERATION_ENDED: 'generation_ended', SD_PROMPT_PROCESSING: 'sd_prompt_processing',
    EXTENSIONS_FIRST_LOAD: 'extensions_first_load', EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded', SETTINGS_LOADED: 'settings_loaded', SETTINGS_UPDATED: 'settings_updated', GROUP_UPDATED: 'group_updated',
    MOVABLE_PANELS_RESET: 'movable_panels_reset', SETTINGS_LOADED_BEFORE: 'settings_loaded_before', SETTINGS_LOADED_AFTER: 'settings_loaded_after', CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed', CHATCOMPLETION_MODEL_CHANGED: 'chatcompletion_model_changed',
    OAI_PRESET_CHANGED_BEFORE: 'oai_preset_changed_before', OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after', OAI_PRESET_EXPORT_READY: 'oai_preset_export_ready', OAI_PRESET_IMPORT_READY: 'oai_preset_import_ready', WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
    WORLDINFO_UPDATED: 'worldinfo_updated', CHARACTER_EDITOR_OPENED: 'character_editor_opened', CHARACTER_EDITED: 'character_edited', CHARACTER_PAGE_LOADED: 'character_page_loaded', CHARACTER_GROUP_OVERLAY_STATE_CHANGE_BEFORE: 'character_group_overlay_state_change_before',
    CHARACTER_GROUP_OVERLAY_STATE_CHANGE_AFTER: 'character_group_overlay_state_change_after', USER_MESSAGE_RENDERED: 'user_message_rendered', CHARACTER_MESSAGE_RENDERED: 'character_message_rendered', FORCE_SET_BACKGROUND: 'force_set_background', CHAT_DELETED: 'chat_deleted',
    CHAT_CREATED: 'chat_created', CHAT_RENAMED: 'chat_renamed', GROUP_CHAT_DELETED: 'group_chat_deleted', GROUP_CHAT_CREATED: 'group_chat_created', GENERATE_BEFORE_COMBINE_PROMPTS: 'generate_before_combine_prompts',
    GENERATE_AFTER_COMBINE_PROMPTS: 'generate_after_combine_prompts', GENERATE_AFTER_DATA: 'generate_after_data', GROUP_MEMBER_DRAFTED: 'group_member_drafted', GROUP_WRAPPER_STARTED: 'group_wrapper_started', GROUP_WRAPPER_FINISHED: 'group_wrapper_finished',
    WORLD_INFO_ACTIVATED: 'world_info_activated', TEXT_COMPLETION_SETTINGS_READY: 'text_completion_settings_ready', CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready', CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready', CHARACTER_FIRST_MESSAGE_SELECTED: 'character_first_message_selected',
    CHARACTER_DUPLICATED: 'character_duplicated', CHARACTER_RENAMED: 'character_renamed', CHARACTER_RENAMED_IN_PAST_CHAT: 'character_renamed_in_past_chat', SMOOTH_STREAM_TOKEN_RECEIVED: 'stream_token_received', STREAM_TOKEN_RECEIVED: 'stream_token_received',
    STREAM_REASONING_DONE: 'stream_reasoning_done', FILE_ATTACHMENT_DELETED: 'file_attachment_deleted', WORLDINFO_FORCE_ACTIVATE: 'worldinfo_force_activate', OPEN_CHARACTER_LIBRARY: 'open_character_library', ONLINE_STATUS_CHANGED: 'online_status_changed',
    IMAGE_SWIPED: 'image_swiped', CONNECTION_PROFILE_LOADED: 'connection_profile_loaded', CONNECTION_PROFILE_CREATED: 'connection_profile_created', CONNECTION_PROFILE_DELETED: 'connection_profile_deleted', CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
    TOOL_CALLS_PERFORMED: 'tool_calls_performed', TOOL_CALLS_RENDERED: 'tool_calls_rendered', SECRET_WRITTEN: 'secret_written', SECRET_DELETED: 'secret_deleted', SECRET_ROTATED: 'secret_rotated',
    SECRET_EDITED: 'secret_edited', PRESET_CHANGED: 'preset_changed', PRESET_DELETED: 'preset_deleted', PRESET_RENAMED: 'preset_renamed', PRESET_RENAMED_BEFORE: 'preset_renamed_before',
    MAIN_API_CHANGED: 'main_api_changed', WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded', WORLDINFO_SCAN_DONE: 'worldinfo_scan_done', MEDIA_ATTACHMENT_DELETED: 'media_attachment_deleted', PERSONA_CHANGED: 'persona_changed',
    PERSONA_CREATED: 'persona_created', PERSONA_UPDATED: 'persona_updated', PERSONA_RENAMED: 'persona_renamed', PERSONA_DELETED: 'persona_deleted', TTS_JOB_STARTED: 'tts_job_started',
    TTS_AUDIO_READY: 'tts_audio_ready', TTS_JOB_COMPLETE: 'tts_job_complete', ITEMIZED_PROMPTS_LOADED: 'itemized_prompts_loaded', ITEMIZED_PROMPTS_SAVED: 'itemized_prompts_saved', ITEMIZED_PROMPTS_DELETED: 'itemized_prompts_deleted',
});

/** 兼容版本号（脚本常用来判断版本）：照着学的酒馆助手 / 酒馆版本 */
export const COMPAT_VERSIONS = Object.freeze({ helper: '4.12.2', tavern: '1.19.0' });

/** 脚本的库：和前端卡同一批本地文件，去掉 Tailwind（酒馆助手的脚本 iframe 也不带它），lodash 总是带（酒馆助手给脚本的 _ 是父页面的 lodash） */
const SCRIPT_LIBS = ['fontawesome', 'jquery', 'lodash', 'vue'];
/** 按需加的（2026-12）：脚本代码里用到才加 */
const SCRIPT_EXTRA_LIBS = ['zod', 'yaml', 'klona'];

/**
 * 沙箱的 srcdoc（纯函数，Node 里可测）。只有桩和库，【没有】脚本代码——代码在 boot 消息里，用 Blob URL 加载（见 script-stub.js 文件头）。
 * 直通模式（trusted: true，见 types.js ScriptTrust）：BOOT 带 trusted 和 jqueryUrl（桩自己 fetch 来绑到主页面上，见 __smalltalkLibsReady）；
 * 不放 jQuery / Font Awesome 的标签（Font Awesome 由宿主挂到主页面的 <head>，脚本画的图标在主页面上），也不要覆盖层那段透明样式（iframe 是隐藏的）。
 * @param {{frameId: string, assetBase?: string, colorScheme?: string, trusted?: boolean, jqueryUrl?: string}} opts
 */
export function buildScriptSrcdoc({ frameId, assetBase, colorScheme = 'light', trusted = false, jqueryUrl = '', mvu = false, libCode = '' }) {
    const boot = { frameId: String(frameId), unimplemented: SCRIPT_UNIMPLEMENTED, versions: COMPAT_VERSIONS, tavernEvents: TAVERN_EVENTS, storageLimit: STORAGE_LIMIT };
    if (trusted === true) { boot.trusted = true; boot.jqueryUrl = String(jqueryUrl); }
    if (mvu === true) boot.mvu = true;
    const scheme = colorScheme === 'dark' ? 'dark' : 'light';
    // 这张卡用 MVU：把 mvu.js / mvu-formats.js 的自包含工厂内联进来（约 80 KB；只有用 MVU 的卡的沙箱才带），沙箱里的更新流程和宿主同一份代码
    const mvuLib = mvu === true ? `, mvu: (${mvuFactory.toString()})((${mvuFormatsFactory.toString()})())` : '';
    const lib = `{varOps: (${varOpsFactory.toString()})(), sync: (${chatSyncFactory.toString()})()${mvuLib}}`;
    const stub = `<script data-smalltalk-script-stub>(${scriptStubMain.toString()})(${embedJson(boot)}, ${lib});</script>`;
    // z / YAML / klona：只在这张卡启用的脚本代码里看起来用到时才加（render.js FRAME_LIBS 的 when，规则在 mvu-detect.js LIB_WHEN）
    // 只要有任何（不是 MVU 本体的）远程 import，三个都加（2026-12 复核）：远程模块里用全局 YAML / klona / z 时，它的代码不在卡里、看不出来；
    // 脚本沙箱每张卡只有一个，多背几百 KB 可以接受。前端卡 iframe 仍只按自己的代码判断
    const code = String(libCode ?? '');
    const anyRemote = remoteImports(code).some(x => !isMvuUrl(x.url));
    const extra = FRAME_LIBS.filter(l => SCRIPT_EXTRA_LIBS.includes(l.name) && (anyRemote || (l.when instanceof RegExp && l.when.test(code)))).map(l => l.name);
    const libs = [...SCRIPT_LIBS, ...extra].filter(n => trusted !== true || (n !== 'jquery' && n !== 'fontawesome'))
        .map(n => FRAME_LIBS.find(l => l.name === n)).filter(Boolean)
        .map(l => (assetBase === undefined ? frameLibTag(l) : frameLibTag(l, assetBase))).join('\n');
    if (trusted === true) {
        return `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n${stub}\n${libs}\n`
            + `<script>window.__smalltalkLibsReady && window.__smalltalkLibsReady();</script>\n</head>\n<body></body>\n</html>\n`;
    }
    return `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1.0">\n`
        // 覆盖层：透明（color-scheme 和主页面一致，否则 Chromium 给 iframe 画不透明的底）；body 的背景强制透明——脚本 $('body').css('background', …)
        // 在酒馆里改的是酒馆页面的背景，到这里会铺满整个聊天区，拖动时（裁剪放开）会闪一下。默认文字色跟主题，脚本没设颜色的字也看得见。
        // html / body 撑满（height:100%）：有的脚本启动时用 document.body.clientHeight > 0 判断「这个文档能不能挂界面」（真卡里的播放器就是），空 body 的高度是 0 会被判成不能用
        + `<style>:root{color-scheme:${scheme};}html,body{margin:0;padding:0;height:100%;background:transparent!important;}body{color:var(--smalltalk-text,CanvasText);font-family:var(--smalltalk-font,system-ui,sans-serif);}</style>\n${stub}\n${libs}\n`
        + `<script>window.__smalltalkLibsReady && window.__smalltalkLibsReady();</script>\n</head>\n<body></body>\n</html>\n`;
}
