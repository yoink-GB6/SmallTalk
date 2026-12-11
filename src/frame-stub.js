// 前端卡 iframe 里运行的桩（stub）。
//
// frameStubMain 是一个**自包含**函数：render.js 用 frameStubMain.toString() 把它的源码原样内联进
// srcdoc（`(源码)(BOOT)`），所以函数体里不能引用本模块的任何变量，也不能出现字面的 `</script` 或 `<!--`
// （测试会检查）。这样 iframe 不需要从我们的服务器 fetch 任何文件——srcdoc + 沙箱下它的 origin 是 opaque 的。
//
// 它做的事：
//   1. opaque origin 的坑：localStorage / sessionStorage / document.cookie 访问会抛 SecurityError，换成内存实现；
//      window.parent.xxx / top.xxx 属性访问会抛错，没法修，但 error / unhandledrejection 处理器会把错误
//      （附中文提示）转发到宿主日志，让用户知道卡为什么坏了。
//   2. 自动高度：ResizeObserver 量内容高度，postMessage 给宿主（对应酒馆助手的 adjust_iframe_height.js）。
//      视口高度变量 --TH-viewport-height（对应 adjust_viewport.js）：初值来自 BOOT，之后由宿主推送。
//   3. RPC 桥：酒馆助手常用的全局函数 → postMessage 给宿主 → 等宿主回 result。
//   4. 事件：eventOn 的回调留在 iframe 里，只把事件名告诉宿主；宿主推 {kind:'event'} 时在这里分发。
//   5. TavernHelper 是 Proxy：读到没实现的名字会得到一个记录 unimplemented 并 resolve(undefined) 的异步函数。

/**
 * 不要在这里引用外部变量（见文件头）。
 * @param {{frameId: string, messageId: number, frameIndex: number, context: any, viewportHeight: number,
 *          maxHeight: number, bridged: string[], unimplemented: string[]}} BOOT
 */
export function frameStubMain(BOOT) {
    'use strict';
    var W = window;
    // parent 是 [Replaceable] 属性，卡可以把它改掉；先抓住真正的父窗口。
    var HOST = W.parent;
    // 遮蔽 parent（2026-12，产品负责人定的）：酒馆助手的 iframe 和酒馆同源，卡里大量写 window.parent.Mvu / window.parent.$ /
    // window.parent.SillyTavern / parent.eventOn……在沙箱里读真的 parent 只会拿到跨源错误。把 window.parent（和裸写的 parent，
    // 它就是全局对象上的这个属性）换成 iframe 自己的 window：这些写法拿到的就是我们在这里提供的同名东西；parent.document 是它自己的文档，无害。
    // 不改变安全边界：没有 allow-same-origin，真正的主页面照样碰不到。桩自己和宿主通信只用上面抓住的 HOST，下面任何地方都不再读 window.parent。
    // top 是 [LegacyUnforgeable]（不可配置），换不了：window.top.X 照旧是跨源错误（hint 里有说明）。
    try { Object.defineProperty(W, 'parent', { get: function () { return W; }, set: function () {}, configurable: true, enumerable: true }); } catch (e) { /* 换不了就算了 */ }
    var FRAME_ID = BOOT.frameId;
    var MESSAGE_ID = BOOT.messageId;
    var logBudget = 300;

    function post(msg) {
        msg.smalltalk = true;
        msg.frameId = FRAME_ID;
        // 父页面的 origin 对我们来说是已知的，但发 '*' 也无妨：收件方只能是我们的父窗口。
        HOST.postMessage(msg, '*');
    }

    function toText(v) {
        try {
            if (v instanceof Error) return v.name + ': ' + v.message;
            if (typeof v === 'string') return v;
            if (typeof v === 'function') return '[function]';
            var s = JSON.stringify(v);
            return s === undefined ? String(v) : s;
        } catch (e) {
            return String(v);
        }
    }

    function argsText(args) {
        var parts = [];
        for (var i = 0; i < args.length; i++) parts.push(toText(args[i]));
        var s = parts.join(', ');
        return s.length > 300 ? s.slice(0, 300) + '…' : s;
    }

    function hostLog(level, text) {
        if (logBudget <= 0) return;
        logBudget--;
        if (logBudget === 0) text = '这个 iframe 的日志太多，后续日志已省略';
        try {
            post({ kind: 'log', level: level, text: String(text).slice(0, 2000) });
        } catch (e) { /* 父窗口不在了 */ }
    }

    // ───────── 1. opaque origin 的存储 / cookie ─────────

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
        // 支持 localStorage.foo = 'x' / localStorage.foo 这种写法
        return new Proxy(api, {
            get: function (t, p) {
                if (p in t || typeof p !== 'string') return t[p];
                return map.has(p) ? map.get(p) : undefined;
            },
            set: function (t, p, v) {
                if (p in t || typeof p !== 'string') return false;
                map.set(p, String(v));
                return true;
            },
            deleteProperty: function (t, p) { map.delete(String(p)); return true; },
            has: function (t, p) { return p in t || map.has(String(p)); },
            ownKeys: function () { return Array.from(map.keys()); },
            getOwnPropertyDescriptor: function (t, p) {
                if (map.has(String(p))) return { value: map.get(String(p)), enumerable: true, configurable: true, writable: true };
                return undefined;
            },
        });
    }

    ['localStorage', 'sessionStorage'].forEach(function (name) {
        try {
            void W[name].length;
            return; // 能用（理论上沙箱无同源时不会走到这里）
        } catch (e) { /* SecurityError：装内存实现 */ }
        try {
            // Window 是 [Global] 接口，localStorage 是实例上的可配置访问器属性，可以直接重定义。
            Object.defineProperty(W, name, { value: makeStorage(), configurable: true, enumerable: true, writable: false });
        } catch (e) {
            hostLog('error', name + ' 无法替换为内存实现：' + toText(e));
        }
    });

    try {
        void document.cookie;
    } catch (e) {
        var jar = new Map();
        try {
            Object.defineProperty(document, 'cookie', {
                configurable: true,
                get: function () {
                    var out = [];
                    jar.forEach(function (v, k) { out.push(k + '=' + v); });
                    return out.join('; ');
                },
                set: function (s) {
                    var first = String(s).split(';')[0];
                    var eq = first.indexOf('=');
                    if (eq < 0) return;
                    var k = first.slice(0, eq).trim();
                    var v = first.slice(eq + 1).trim();
                    if (/;\s*max-age=0|;\s*expires=Thu, 01 Jan 1970/i.test(String(s))) jar.delete(k);
                    else jar.set(k, v);
                },
            });
        } catch (e2) { /* 放弃 */ }
    }

    // ───────── 错误转发 ─────────

    function hint(msg) {
        if (/cross-origin|Blocked a frame|跨源|Permission denied to access/i.test(msg)) {
            return ' —— 这张卡访问了 top（或别的窗口），被沙箱拦截（前端卡运行在没有同源权限的沙箱 iframe 里，不能读写宿主页面；window.parent 在这里就是 iframe 自己）';
        }
        var m = /ReferenceError:\s*(?:Can't find variable:\s*)?([\w$]+)/.exec(msg);
        if (m) return ' —— 这张卡用到了 Juttu 没有提供的全局变量 ' + m[1];
        if (/SecurityError/.test(msg)) return ' —— 沙箱（opaque origin）拦截了这次访问';
        return '';
    }

    W.addEventListener('error', function (e) {
        var t = e.target;
        if (t && t !== W && t.tagName) {
            hostLog('error', '资源加载失败：<' + t.tagName.toLowerCase() + '> ' + (t.src || t.href || ''));
            return;
        }
        var msg = e.message || (e.error ? toText(e.error) : 'Script error');
        var where = e.lineno ? ' (第 ' + e.lineno + ' 行)' : '';
        hostLog('error', msg + where + hint(msg));
    }, true);

    W.addEventListener('unhandledrejection', function (e) {
        var msg = 'Unhandled rejection: ' + toText(e.reason);
        hostLog('error', msg + hint(msg));
    });

    ['error', 'warn'].forEach(function (level) {
        var orig = console[level];
        console[level] = function () {
            var text = argsText(arguments);
            // Tailwind 浏览器版每次都警告「不要用于生产」，酒馆助手的副本把它删掉了；这里不转发
            if (!/^The browser build of Tailwind CSS/.test(String(arguments[0]))) hostLog('console', level + ': ' + text);
            return orig.apply(console, arguments);
        };
    });

    // ───────── 2. 高度 / 视口 ─────────

    function setViewportHeight(h) {
        if (typeof h === 'number' && h > 0) {
            document.documentElement.style.setProperty('--TH-viewport-height', h + 'px');
        }
    }
    setViewportHeight(BOOT.viewportHeight);

    // 顶栏跟色（宿主 src/ui/topbar-tint.js）：宿主读不到我们的样式，所以把 body / html 的底色报上去，只报一个颜色字符串。
    // 不透明的 background-color 优先，其次渐变里第一个不透明（alpha >= 0.95）的色标；都没有就不报。宿主只当颜色校验、重拼后用，不会原样写进任何地方。
    var lastBg = '';
    function opaqueIn(str) {
        var m = String(str || '').match(/rgba?\([^)]*\)/g) || [];
        for (var i = 0; i < m.length; i++) {
            var p = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,\/]\s*([\d.]+%?))?\s*\)$/.exec(m[i]);
            if (!p) continue;
            var a = p[4] === undefined ? 1 : parseFloat(p[4]);
            if (p[4] && p[4].slice(-1) === '%') a /= 100;
            if (a >= 0.95) return 'rgb(' + p[1] + ', ' + p[2] + ', ' + p[3] + ')';
        }
        return '';
    }
    function reportBg() {
        try {
            var els = [document.body, document.documentElement], c = '';
            for (var i = 0; i < els.length && !c; i++) {
                if (!els[i]) continue;
                var cs = getComputedStyle(els[i]);
                var img = cs.backgroundImage;
                if (img && img.indexOf('gradient(') >= 0) c = opaqueIn(img);
                if (!c) c = opaqueIn(cs.backgroundColor);
            }
            if (c && c !== lastBg) { lastBg = c; post({ kind: 'bg', color: c }); }
        } catch (e) { /* ignore */ }
    }

    var lastHeight = -1;
    var scheduled = false;
    function measure() {
        scheduled = false;
        var body = document.body;
        var html = document.documentElement;
        if (!body || !html) return;
        reportBg();
        var h = Math.ceil(Math.max(body.scrollHeight, html.getBoundingClientRect().height));
        if (!isFinite(h) || h <= 0 || h === lastHeight) return;
        lastHeight = h;
        if (h > BOOT.maxHeight) html.style.setProperty('overflow-y', 'auto', 'important');
        try { post({ kind: 'height', height: h }); } catch (e) { /* ignore */ }
    }
    // 不用 requestAnimationFrame：Chromium 对屏幕外的跨源 iframe 会暂停 rAF（ResizeObserver 也跟着渲染节拍走），
    // 聊天里还没滚到的楼层就会一直停在初始高度。setTimeout + MutationObserver 不受影响，读 scrollHeight 会强制同步布局。
    function scheduleMeasure() {
        if (scheduled) return;
        scheduled = true;
        setTimeout(measure, 16);
    }
    function startObserving() {
        measure();
        if (typeof ResizeObserver === 'function') {
            var ro = new ResizeObserver(scheduleMeasure);
            ro.observe(document.documentElement);
            if (document.body) ro.observe(document.body);
        }
        if (typeof MutationObserver === 'function') {
            new MutationObserver(scheduleMeasure).observe(document.documentElement,
                { subtree: true, childList: true, attributes: true, characterData: true });
        }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startObserving);
    else startObserving();
    W.addEventListener('load', scheduleMeasure);
    // 图片 / 字体等子资源加载完会改变高度（load 事件不冒泡，用捕获）
    W.addEventListener('load', scheduleMeasure, true);
    if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', scheduleMeasure);

    // ───────── 3. RPC ─────────

    var seq = 0;
    var pending = new Map();
    function rpc(method, args) {
        return new Promise(function (resolve, reject) {
            var id = ++seq;
            var timer = setTimeout(function () {
                if (pending.delete(id)) reject(new Error('Juttu: ' + method + ' 超过 120 秒没有回应'));
            }, 120000);
            pending.set(id, { resolve: resolve, reject: reject, timer: timer });
            try {
                post({ kind: 'call', id: id, method: method, args: args });
            } catch (e) {
                clearTimeout(timer);
                pending.delete(id);
                reject(new TypeError('Juttu: ' + method + ' 的参数无法跨 iframe 传递（不能含函数、DOM 节点等）：' + toText(e)));
            }
        });
    }

    // ───────── 4. 事件 ─────────

    var listeners = new Map(); // name → [{fn, once}]
    function eventOn(name, fn, opts) {
        name = String(name);
        if (typeof fn !== 'function') return { stop: function () {} };
        var list = listeners.get(name);
        if (!list) {
            list = [];
            listeners.set(name, list);
            try { post({ kind: 'subscribe', name: name }); } catch (e) { /* ignore */ }
        }
        var exists = list.some(function (l) { return l.fn === fn; });
        if (!exists) {
            var entry = { fn: fn, once: !!(opts && opts.once) };
            if (opts && opts.first) list.unshift(entry); else list.push(entry);
        }
        return { stop: function () { eventRemoveListener(name, fn); } };
    }
    function dropIfEmpty(name) {
        var list = listeners.get(name);
        if (list && list.length === 0) {
            listeners.delete(name);
            try { post({ kind: 'unsubscribe', name: name }); } catch (e) { /* ignore */ }
        }
    }
    function eventRemoveListener(name, fn) {
        name = String(name);
        var list = listeners.get(name);
        if (!list) return;
        listeners.set(name, list.filter(function (l) { return l.fn !== fn; }));
        dropIfEmpty(name);
    }
    function fireLocal(name, args) {
        var list = listeners.get(name);
        if (!list) return;
        list.slice().forEach(function (l) {
            if (l.once) eventRemoveListener(name, l.fn);
            try {
                var r = l.fn.apply(null, args);
                if (r && typeof r.then === 'function') {
                    r.then(null, function (err) { hostLog('error', '事件 ' + name + ' 的监听器出错：' + toText(err) + hint(toText(err))); });
                }
            } catch (err) {
                hostLog('error', '事件 ' + name + ' 的监听器出错：' + toText(err) + hint(toText(err)));
            }
        });
    }

    W.addEventListener('message', function (e) {
        if (e.source !== HOST) return;
        var d = e.data;
        if (!d || d.smalltalk !== true || d.frameId !== FRAME_ID) return;
        if (d.kind === 'result') {
            var p = pending.get(d.id);
            if (!p) return;
            pending.delete(d.id);
            clearTimeout(p.timer);
            if (d.ok) p.resolve(d.value);
            else p.reject(new Error(String(d.error)));
        } else if (d.kind === 'event') {
            fireLocal(String(d.name), Array.isArray(d.args) ? d.args : []);
        } else if (d.kind === 'viewport') {
            setViewportHeight(d.height);
        } else if (d.kind === 'vars') {
            applyVars(d.vars);   // 变量副本的增量（见「变量：同步读本地副本」）
        }
    });

    // ───────── 5. 全局 API ─────────

    var unimplementedCache = new Map();
    function unimplemented(name) {
        if (!unimplementedCache.has(name)) {
            unimplementedCache.set(name, function () {
                hostLog('unimplemented', name + '(' + argsText(arguments) + ')');
                return Promise.resolve(undefined);
            });
        }
        return unimplementedCache.get(name);
    }

    var impl = {};
    BOOT.bridged.forEach(function (name) {
        impl[name] = function () { return rpc(name, Array.prototype.slice.call(arguments)); };
    });

    var iframeName = 'TH-message--' + MESSAGE_ID + '--' + BOOT.frameIndex;
    impl.getCurrentMessageId = function () { return MESSAGE_ID; }; // 酒馆助手里是同步的
    impl.getIframeName = function () { return iframeName; };
    impl.getMessageId = function (name) {
        var m = /^TH-message--(\d+)--\d+$/.exec(String(name));
        if (!m) throw new Error('getMessageId: 无法从 ' + name + ' 解析出楼层号');
        return Number(m[1]);
    };
    // 酒馆助手 errorCatched：记下错误（它还弹 toastr）之后【再抛出】（2026-11-23 第 2 期改：以前吞掉了）
    impl.errorCatched = function (fn) {
        return function () {
            try {
                var r = fn.apply(this, arguments);
                if (r && typeof r.then === 'function') {
                    return r.then(null, function (err) { hostLog('error', toText(err) + hint(toText(err))); throw err; });
                }
                return r;
            } catch (err) {
                hostLog('error', toText(err) + hint(toText(err)));
                throw err;
            }
        };
    };
    impl.triggerSlashWithResult = impl.triggerSlash;

    // ───────── 变量：同步读本地副本（2026-12，MVU 第二批）─────────
    // 酒馆助手里 getVariables / getAllVariables 是同步的，状态栏前端卡常写 `Mvu.getMvuData({type:'message', message_id: getCurrentMessageId()})`
    // 或 EJS 里同步调 getVariables。宿主在建 iframe 的那一刻给一份副本（BOOT.vars，见 ui/frame-host.js frameVarsSnapshot），之后变了就推
    // {kind:'vars'}（frame-host.js flushFrameVars；宿主回 RPC 结果、发事件之前都先推，所以 await 之后 / 事件回调里同步读到的是新的）。
    // 楼层变量只带：第 0 楼、本楼、最后 12 楼，以及之后变过的楼（ui/frame-host.js 文件头「前端卡的变量副本」）；别的楼读到 {} 并记一次日志。
    // 写（replaceVariables 等）照旧走 RPC；replaceVariables 先改本地副本（和酒馆助手一样写完马上读得到），宿主应用后再推权威值。
    var V0 = BOOT.vars && typeof BOOT.vars === 'object' ? BOOT.vars : {};
    var MV = { len: V0.len | 0, lastVisible: typeof V0.lastVisible === 'number' ? V0.lastVisible : -1,
        chat: V0.chat || {}, global: V0.global || {}, character: V0.character || {}, msgs: Object.create(null) };
    function takeMsgs(m) { if (m && typeof m === 'object') Object.keys(m).forEach(function (k) { if (/^\d+$/.test(k)) MV.msgs[k] = m[k]; }); }
    takeMsgs(V0.msgs);
    function applyVars(o) {
        if (!o || typeof o !== 'object') return;
        if (typeof o.len === 'number') { MV.len = o.len; Object.keys(MV.msgs).forEach(function (k) { if (Number(k) >= o.len) delete MV.msgs[k]; }); }
        if (typeof o.lastVisible === 'number') MV.lastVisible = o.lastVisible;
        ['chat', 'global', 'character'].forEach(function (k) { if (o[k] && typeof o[k] === 'object') MV[k] = o[k]; });
        takeMsgs(o.msgs);
    }
    var mvSaid = Object.create(null);
    function vclone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
    function msgIndex(id, method) {
        var len = MV.len, n;
        if (!len) throw new Error(method + '：聊天里还没有消息，没有楼层变量');
        if (typeof id === 'number') n = id; else if (typeof id === 'string' && /^\s*-?\d+\s*$/.test(id)) n = Number(id); else n = NaN;
        if (!Number.isInteger(n)) throw new Error(method + "：提供的消息楼层号 '" + id + "' 不合法");
        if (n < 0) n = len + n;
        if (n < 0 || n >= len) throw new Error(method + "：提供的消息楼层号 '" + id + "' 超出了范围 [" + (-len) + ', ' + len + ')');
        return n;
    }
    /** option → 楼层号（message）或作用域名；写的时候 'latest' = 最后一楼，读的时候 = 最后一条没隐藏的楼（照酒馆助手） */
    function scopeKey(option, method, write) {
        var o = option && typeof option === 'object' && !Array.isArray(option) ? option : {};
        var type = o.type === undefined ? 'chat' : o.type;
        if (type === 'chat' || type === 'global' || type === 'character') return type;
        if (type === 'message') {
            if (o.message_id === undefined || o.message_id === 'latest') return write ? MV.len - 1 : MV.lastVisible;
            return msgIndex(o.message_id, method);
        }
        if (type === 'script') throw new Error(method + "：{type: 'script'} 只能在酒馆助手脚本里用，前端卡里没有脚本变量");
        if (type === 'preset' || type === 'extension') return null;
        throw new Error(method + '：不认识的变量类型 ' + toText(type));
    }
    function readMsg(i) {
        if (typeof i !== 'number' || i < 0) return {};
        if (MV.msgs[i] !== undefined) return MV.msgs[i] || {};
        if (!mvSaid[i]) { mvSaid[i] = 1; hostLog('unimplemented', 'getVariables：第 ' + i + ' 楼的楼层变量不在前端卡的副本里（Juttu 只同步给前端卡第 0 楼、本楼和最近几楼），读到的是 {}'); }
        return {};
    }
    function readScope(k) { return typeof k === 'number' ? readMsg(k) : k === null ? {} : (MV[k] || {}); }
    impl.getVariables = function (option) { return vclone(readScope(scopeKey(option, 'getVariables', false))); };
    impl.getAllVariables = function () {
        // 酒馆助手 _getAllVariables（前端卡里）：全局 → 角色卡 → 聊天 → 0 楼到本楼的楼层变量，后面的同名变量盖前面的（浅合并）
        var out = {};
        var add = function (t) { Object.keys(t || {}).forEach(function (k) { if (k !== '__proto__') out[k] = t[k]; }); };
        add(MV.global); add(MV.character); add(MV.chat);
        Object.keys(MV.msgs).map(Number).sort(function (a, b) { return a - b; }).forEach(function (i) { if (i <= MESSAGE_ID) add(MV.msgs[i]); });
        return vclone(out);
    };
    var rpcReplace = impl.replaceVariables;
    impl.replaceVariables = function (vars, option) {
        var k = scopeKey(option, 'replaceVariables', true);
        if (vars && typeof vars === 'object' && !Array.isArray(vars)) {
            var v = vclone(vars);
            if (typeof k === 'number') MV.msgs[k] = v; else if (k !== null) MV[k] = v;
        }
        return rpcReplace(vars, option);
    };
    // updateVariablesWith 的参数是函数，没法跨 iframe：本地读 → 调 → replaceVariables（同酒馆助手：同步函数同步返回，异步函数返回 Promise）
    impl.updateVariablesWith = function (updater, option) {
        var cur = impl.getVariables(option);
        var r = updater(cur);
        var done = function (next) { next = next === undefined ? cur : next; impl.replaceVariables(next, option); return next; };
        return r && typeof r.then === 'function' ? r.then(done) : done(r);
    };

    // ───────── 全局等待 / MVU（2026-12）─────────
    impl.initializeGlobal = function (name, value) { name = String(name); define(name, value); fireLocal('global_' + name + '_initialized', []); };
    /** 酒馆助手：waitGlobalInitialized('Mvu') 还要等到第 0 楼或最近 10 楼里有 stat_data（最多等 5 秒，超时也照常返回） */
    function hasMvuData() {
        var ok = function (i) { var d = MV.msgs[i]; return !!(d && typeof d === 'object' && d.stat_data !== undefined); };
        if (ok(0)) return true;
        for (var i = Math.max(0, MV.len - 10); i < MV.len; i++) if (ok(i)) return true;
        return false;
    }
    function waitMvuData() {
        return new Promise(function (resolve) {
            var t0 = Date.now();
            (function poll() { if (hasMvuData() || Date.now() - t0 > 5000) resolve(); else setTimeout(poll, 100); })();
        });
    }
    impl.waitGlobalInitialized = function (name) {
        name = String(name);
        var after = function () { return name === 'Mvu' ? waitMvuData() : undefined; };
        if (name in W) return Promise.resolve(after());
        return new Promise(function (resolve) { eventOn('global_' + name + '_initialized', function () { resolve(after()); }, { once: true }); });
    };
    var rpcParse = impl.mvuParseMessage;
    delete impl.mvuParseMessage;   // 只给下面的 Mvu.parseMessage 用，不挂成全局函数
    if (BOOT.mvu) {
        // MVU 的全局对象（MagVarUpdate src/function/global/index.ts createMvu 的成员；我们不跑 MVU 本体，src/mvu.js 是自己的实现）。
        // 前端卡里没有监听器跑更新流程（那在脚本沙箱里），所以 parseMessage 交给宿主算（ui/frame-host.js mvuParseMessage，同一份 mvu.js）
        var EV = { VARIABLE_INITIALIZED: 'mag_variable_initialized', VARIABLE_UPDATE_STARTED: 'mag_variable_update_started', COMMAND_PARSED: 'mag_command_parsed',
            VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended', BEFORE_MESSAGE_UPDATE: 'mag_before_message_update', SINGLE_VARIABLE_UPDATED: 'mag_variable_updated' };
        var isVWD = function (v) { return Array.isArray(v) && v.length === 2 && typeof v[1] === 'string'; };
        var pathGet = function (obj, path) {
            var segs = String(path).replace(/\[(?:(["'])(.*?)\1|(\d+))\]/g, function (m, q, s, n) { return '.' + (q ? s : n); }).split('.').filter(function (x) { return x !== ''; });
            var cur = obj;
            for (var i = 0; i < segs.length; i++) { if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, segs[i])) return undefined; cur = cur[segs[i]]; }
            return cur;
        };
        var catData = function (data, category) { return !data ? undefined : category === 'display' ? data.display_data : category === 'delta' ? data.delta_data : data.stat_data; };
        define('Mvu', Object.freeze({
            events: Object.freeze(EV),
            getMvuData: function (option) { return impl.getVariables(option); },
            replaceMvuData: function (data, option) { return impl.replaceVariables(data, option); },
            parseMessage: function (message, old) { return rpcParse(String(message === undefined ? '' : message), old); },
            getCurrentMvuData: function () { return impl.getVariables({ type: 'message', message_id: MESSAGE_ID }); },
            replaceCurrentMvuData: function (data) { return impl.replaceVariables(data, { type: 'message', message_id: MESSAGE_ID }); },
            reloadInitVar: function () { hostLog('unimplemented', 'Mvu.reloadInitVar：Juttu 不支持（已废弃的接口）'); return Promise.resolve(false); },
            setMvuVariable: function () { hostLog('unimplemented', 'Mvu.setMvuVariable：前端卡里不支持（已废弃的接口），请用 Mvu.parseMessage + replaceMvuData'); return Promise.resolve(false); },
            getMvuVariable: function (data, path, o) {
                o = o || {};
                var v = pathGet(catData(data, o.category), path);
                if (v === undefined) v = o.default_value;
                return isVWD(v) ? v[0] : v;
            },
            getRecordFromMvuData: function (data, category) { return catData(data, category); },
            isDuringExtraAnalysis: function () { return false; },
            invokeExtraModelWithStrategy: function () { hostLog('unimplemented', 'Mvu.invokeExtraModelWithStrategy：Juttu 不支持额外模型解析'); return Promise.resolve(null); },
        }));
    }

    impl.eventOn = function (n, fn) { return eventOn(n, fn); };
    impl.eventOnButton = function (n, fn) { return eventOn(n, fn); };
    impl.eventMakeLast = function (n, fn) { eventRemoveListener(n, fn); return eventOn(n, fn); };
    impl.eventMakeFirst = function (n, fn) { eventRemoveListener(n, fn); return eventOn(n, fn, { first: true }); };
    impl.eventOnce = function (n, fn) { return eventOn(n, fn, { once: true }); };
    impl.eventRemoveListener = function (n, fn) { eventRemoveListener(n, fn); };
    impl.eventClearEvent = function (n) { listeners.set(String(n), []); dropIfEmpty(String(n)); };
    impl.eventClearListener = function (fn) {
        Array.from(listeners.keys()).forEach(function (n) { eventRemoveListener(n, fn); });
    };
    impl.eventClearAll = function () {
        Array.from(listeners.keys()).forEach(function (n) { impl.eventClearEvent(n); });
    };
    // 先发给本 iframe 自己的监听器，再交给宿主（宿主会转发给其他订阅了的 iframe，并调用 host.call('eventEmit')）
    impl.eventEmit = function (name) {
        var args = Array.prototype.slice.call(arguments, 1);
        fireLocal(String(name), args);
        return rpc('eventEmit', [String(name)].concat(args));
    };
    impl.eventEmitAndWait = impl.eventEmit;

    impl.iframe_events = {
        MESSAGE_IFRAME_RENDER_STARTED: 'message_iframe_render_started',
        MESSAGE_IFRAME_RENDER_ENDED: 'message_iframe_render_ended',
        GENERATION_STARTED: 'js_generation_started',
        STREAM_TOKEN_RECEIVED_FULLY: 'js_stream_token_received_fully',
        STREAM_TOKEN_RECEIVED_INCREMENTALLY: 'js_stream_token_received_incrementally',
        GENERATION_ENDED: 'js_generation_ended',
    };
    impl.tavern_events = {
        APP_READY: 'app_ready',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_SENT: 'message_sent',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_EDITED: 'message_edited',
        MESSAGE_DELETED: 'message_deleted',
        MESSAGE_UPDATED: 'message_updated',
        CHAT_CHANGED: 'chat_id_changed',
        GENERATION_STARTED: 'generation_started',
        GENERATION_STOPPED: 'generation_stopped',
        GENERATION_ENDED: 'generation_ended',
        USER_MESSAGE_RENDERED: 'user_message_rendered',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    };

    function toast(type) {
        return function (message, title) {
            rpc('toastr', [type, toText(message), title === undefined ? '' : toText(title)]).then(null, function () {});
        };
    }
    var toastr = { info: toast('info'), success: toast('success'), warning: toast('warning'), error: toast('error'),
        clear: function () {}, remove: function () {}, options: {} };

    var TavernHelper = new Proxy(impl, {
        get: function (t, p) {
            if (p in t) return t[p];
            if (typeof p !== 'string' || p === 'then' || p === 'toJSON' || p === 'constructor') return undefined;
            return unimplemented(p);
        },
    });

    var context = BOOT.context && typeof BOOT.context === 'object' ? BOOT.context : {};
    function getContext() { return Object.assign({}, context, { saveChat: saveChat, saveChatConditional: saveChat }); }
    // saveChat / saveChatConditional：Juttu 每次改动都自动存盘，没有「手动存一下聊天文件」这回事；MVU 生态的脚本改完楼层会调它，给个立刻完成的 Promise
    var saveChat = function () { return Promise.resolve(); };
    var SillyTavern = Object.assign({}, context, { getContext: getContext, saveChat: saveChat, saveChatConditional: saveChat });

    function define(name, value) {
        try {
            Object.defineProperty(W, name, { value: value, configurable: true, writable: true, enumerable: false });
        } catch (e) { /* ignore */ }
    }
    Object.keys(impl).forEach(function (name) { define(name, impl[name]); });
    BOOT.unimplemented.forEach(function (name) { if (!(name in W)) define(name, unimplemented(name)); });
    define('TavernHelper', TavernHelper);
    define('SillyTavern', SillyTavern);
    define('toastr', toastr);
    // 酒馆助手 predefine.js 统一设置的 Vue 标志
    define('__VUE_PROD_DEVTOOLS__', false);
    define('__VUE_OPTIONS_API__', true);
    define('__VUE_PROD_HYDRATION_MISMATCH_DETAILS__', false);
}

/**
 * 通过 RPC 转发给宿主 host.call(method, args, messageId) 的方法，以及宿主要实现的参数形状。
 * 参数 / 返回值必须能被结构化克隆（不能含函数）。形状沿用酒馆助手（JS-Slash-Runner）的签名。
 */
export const BRIDGED_API = Object.freeze([
    { name: 'getChatMessages', args: '[range: number|string, option?: {role?, hide_state?, include_swipes?}]', returns: '酒馆助手 ChatMessage[]：{message_id, name, role, is_hidden, message, data, extra}' },
    { name: 'setChatMessages', args: '[messages: {message_id, message?, name?, role?, is_hidden?, data?}[], option?: {refresh?}]', returns: 'void' },
    { name: 'setChatMessage', args: '[field_values: {message?, data?} | string, message_id: number, option?: {swipe_id?, refresh?}]', returns: 'void（旧 API）' },
    { name: 'createChatMessages', args: '[messages: {role, message, name?, is_hidden?, data?}[], option?: {insert_at?, refresh?}]', returns: 'void' },
    { name: 'deleteChatMessages', args: '[message_ids: number[], option?: {refresh?}]', returns: 'void' },
    { name: 'getLastMessageId', args: '[]', returns: 'number（酒馆助手里是同步的，这里是 Promise）' },
    { name: 'getVariables', args: '[option?: {type?: "chat"|"global"|"message"|"character", message_id?}]', returns: 'Record<string, any>。2026-12 起前端卡里同步读本地副本（同酒馆助手），不再走这个 RPC；宿主方法留着（脚本 / 旧调用）。作用域见 ui/frame-host.js 文件头' },
    { name: 'replaceVariables', args: '[variables: object, option?]', returns: 'void' },
    { name: 'insertOrAssignVariables', args: '[variables: object, option?]', returns: '新表（深合并，数组整体替换）' },
    { name: 'insertVariables', args: '[variables: object, option?]', returns: '新表（只补没有的）' },
    { name: 'deleteVariable', args: '[path: string, option?]', returns: '{variables, delete_occurred}（path 是 lodash 路径 a.b / a[0]）' },
    { name: 'getAllVariables', args: '[]', returns: '全局 → 角色卡 → 聊天 → 0 楼到本楼的楼层变量，浅合并（酒馆助手 _getAllVariables）。2026-12 起前端卡里同步读本地副本' },
    { name: 'mvuParseMessage', args: '[message: string, old_data: MvuData]', returns: 'MvuData（宿主用 mvu.js 在副本上算，不写楼层）。只给前端卡里的 Mvu.parseMessage 用，不挂成全局函数' },
    { name: 'triggerSlash', args: '[command: string]', returns: 'string（triggerSlashWithResult 是别名）' },
    { name: 'substitudeMacros', args: '[text: string]', returns: 'string（拼写沿用酒馆助手）' },
    { name: 'getCharData', args: '[name?: string]', returns: '角色卡原始 JSON 或 null' },
    { name: 'getCharAvatarPath', args: '[name?: string]', returns: 'string（注意 iframe 是 opaque origin，相对路径要换成绝对 URL）' },
    { name: 'eventEmit', args: '[name: string, ...args]', returns: 'any；桥会先转发给其他订阅了该事件的 iframe，host.call 抛错会被忽略' },
    { name: 'toastr', args: '[type: "info"|"success"|"warning"|"error", message: string, title: string]', returns: '忽略（不等待）' },
]);

/** iframe 内本地实现、不经过宿主的 API。 */
export const LOCAL_API = Object.freeze([
    'getCurrentMessageId', 'getIframeName', 'getMessageId', 'errorCatched', 'updateVariablesWith', 'getVariables', 'getAllVariables',
    'initializeGlobal', 'waitGlobalInitialized', 'Mvu', 'window.parent（= iframe 自己）',
    'triggerSlashWithResult', 'eventOn', 'eventOnButton', 'eventMakeLast', 'eventMakeFirst', 'eventOnce',
    'eventRemoveListener', 'eventClearEvent', 'eventClearListener', 'eventClearAll', 'eventEmitAndWait',
    'iframe_events', 'tavern_events', 'toastr', 'TavernHelper', 'SillyTavern',
    'localStorage', 'sessionStorage', 'document.cookie',
]);

/**
 * 酒馆助手 TavernHelper 上其余的名字（摘自 JS-Slash-Runner src/function/index.ts）。
 * 在 iframe 里它们作为全局函数存在，调用时记一条 unimplemented 日志并 resolve(undefined)，
 * 这样「typeof xxx === 'function'」的卡不会直接 ReferenceError，用户也能在日志里看到卡需要什么。
 */
export const UNIMPLEMENTED_API = Object.freeze([
    'audioEnable', 'audioImport', 'audioMode', 'audioPlay', 'audioSelect', 'playAudio', 'pauseAudio',
    'getAudioList', 'replaceAudioList', 'appendAudioList', 'getAudioSettings', 'setAudioSettings', 'getCurrentAudio',
    'getCharacterNames', 'getCharacterIds', 'getCurrentCharacterName', 'getCurrentCharacterId', 'createCharacter',
    'createOrReplaceCharacter', 'deleteCharacter', 'getCharacter', 'replaceCharacter', 'updateCharacterWith',
    'rotateChatMessages', 'formatAsDisplayedMessage', 'retrieveDisplayedMessage', 'refreshOneMessage',
    'generate', 'generateRaw', 'stopAllGeneration', 'stopGenerationById', 'getModelList',
    'getLorebooks', 'getCharLorebooks', 'getChatLorebook', 'getLorebookEntries', 'setLorebookEntries',
    'createLorebookEntries', 'deleteLorebookEntries', 'getLorebookSettings', 'setLorebookSettings',
    'getPreset', 'getPresetNames', 'getLoadedPresetName', 'loadPreset', 'replacePreset', 'updatePresetWith',
    'getCurrentPersonaName', 'getPersona', 'getChatHistoryBrief', 'getChatHistoryDetail',
    'registerMacroLike', 'unregisterMacroLike', 'getAllEnabledScriptButtons', 'getScriptTrees',
    'formatAsTavernRegexedString', 'getTavernRegexes', 'replaceTavernRegexes', 'updateTavernRegexesWith',
    'isCharacterTavernRegexesEnabled', 'registerVariableSchema', 'getTavernHelperVersion', 'getFrontendVersion',
    'getTavernVersion', 'getWorldbookNames', 'getGlobalWorldbookNames', 'getCharWorldbookNames',
    'getChatWorldbookName', 'getOrCreateChatWorldbook', 'getWorldbook', 'replaceWorldbook', 'updateWorldbookWith',
    'createWorldbookEntries', 'deleteWorldbookEntries', 'rebindGlobalWorldbooks', 'rebindCharWorldbooks',
    'rebindChatWorldbook', 'getScriptButtons', 'replaceScriptButtons',
    'getButtonEvent', 'reloadIframe',
]);
