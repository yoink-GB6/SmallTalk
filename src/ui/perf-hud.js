// 诊断开关「显示性能数字」（2026-12-11，docs/perf-notes-20261211.md 第 4 节第 3 条、第 5 节 ⑫）。
//
// 为什么要它：用户在安卓上遇到"翻聊天记录时大片白屏 / 整页白掉"，无头浏览器里分不清是"主线程被前端卡 iframe 占住了"（等一会儿会自己好）
// 还是"渲染进程内存太大被系统杀了"（不会好、要刷新）。打开这个开关后屏幕角上常驻一小块数字，白屏前后看一眼 / 截个图就知道是哪一种：
//   楼层 N · iframe 已长好 K / 总数 M（，未建 P：晚建还没建的占位数）· JS 堆 X MB（只有 Chrome 系有 performance.memory）· 最近 10 秒最长的一次长任务 Y ms（支持 longtask 才有）。
// 另外页面隐藏 / 卸载时把最后一组数字存进 localStorage（PERF_HUD_LAST_KEY），下次打开且开关开着时多显示一行「上次离开时：…」——
// 进程被杀时来不及做任何事，但"切到后台"那一刻的 visibilitychange 通常来得及，所以能看到崩之前大概是什么样。
//
// 规矩：
//   - 开关在 Settings →「杂项」的 #perf-hud 勾选框（tab-misc.js initPerfHudBox 接线），存 localStorage PERF_HUD_KEY = '1'（关掉 = 删键，连「上次离开时」一起删）。
//     设备偏好，不进备份（登记在 data-inventory.js LOCAL_STORAGE_PREFS）。
//   - 关着时零开销：不建节点、不挂 PerformanceObserver、不挂定时器和事件。
//   - 只读页面状态，不改任何东西，不拦点击（pointer-events: none），样式全写在内联里（不进 style.css，不受主题影响）。
//
// 这个文件只依赖 state.js（楼层数）和 render.js（iframe 报没报过高度），没有循环依赖。

import { state } from './state.js';
import { isFrameSized } from '../render.js';

export const PERF_HUD_KEY = 'smalltalk.perfHud';
export const PERF_HUD_LAST_KEY = 'smalltalk.perfHudLast';

const WINDOW_MS = 10_000;   // 「最近 10 秒」

let node = null;        // 屏幕角上的文字块
let timer = 0;          // 每秒更新一次
let observer = null;    // longtask 观察器（浏览器不支持就是 null）
let longs = [];         // 最近的长任务：[{at: 结束时刻(performance.now), ms: 时长}]
let lastLine = '';      // 「上次离开时：…」那一行（打开时读一次）

const readOn = () => { try { return localStorage.getItem(PERF_HUD_KEY) === '1'; } catch { return false; } };

/** 现在的一组数字（存进「上次离开时」的也是它） */
function sample() {
    const frames = [...document.querySelectorAll('#chat iframe.smalltalk-frontend-frame')];
    const out = {
        at: Date.now(),
        floors: Array.isArray(state.chat) ? state.chat.length : 0,
        frames: frames.length,
        sized: frames.filter(isFrameSized).length,
        // 还没建的前端卡占位（2026-12-11 晚建：滚到附近才建 iframe，见 render.js「前端卡 iframe 晚建」）
        pending: document.querySelectorAll('#chat .smalltalk-frontend-pending').length,
    };
    const mem = performance.memory;   // 非标准，只有 Chrome 系有
    if (mem && Number.isFinite(mem.usedJSHeapSize)) out.heapMB = Math.round(mem.usedJSHeapSize / 1048576);
    if (observer) {
        const since = performance.now() - WINDOW_MS;
        longs = longs.filter(x => x.at >= since);
        out.longMs = longs.reduce((m, x) => Math.max(m, x.ms), 0);
    }
    return out;
}

/** 一组数字 → 一行字（缺的项不写） */
function lineOf(s) {
    // 「iframe 5/5，未建 44」：未建的只在有时才写（旧的「上次离开时」记录里没有这一项）
    const parts = [`楼层 ${s.floors}`, `iframe ${s.sized}/${s.frames}${s.pending > 0 ? `，未建 ${s.pending}` : ''}`];
    if (Number.isFinite(s.heapMB)) parts.push(`堆 ${s.heapMB} MB`);
    if (Number.isFinite(s.longMs)) parts.push(`10秒内最长卡 ${Math.round(s.longMs)} ms`);
    return parts.join(' · ');
}

function paint() {
    if (!node) return;
    const now = lineOf(sample());
    node.textContent = lastLine ? `${now}\n${lastLine}` : now;
}

/** 页面隐藏 / 卸载：把最后一组数字记下来（下次打开时显示「上次离开时」） */
function remember() {
    try { localStorage.setItem(PERF_HUD_LAST_KEY, JSON.stringify(sample())); } catch { /* 存不了就算了 */ }
}
const onVisibility = () => { if (document.visibilityState === 'hidden') remember(); };

function start() {
    if (node) return;
    // 上次离开时的数字：读一次、显示到关掉为止
    lastLine = '';
    try {
        const s = JSON.parse(localStorage.getItem(PERF_HUD_LAST_KEY) || 'null');
        if (s && typeof s === 'object' && Number.isFinite(s.at)) {
            const t = new Date(s.at);
            const hm = `${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
            lastLine = `上次离开时（${hm}）：${lineOf({ floors: +s.floors || 0, frames: +s.frames || 0, sized: +s.sized || 0, heapMB: s.heapMB, longMs: s.longMs })}`;
        }
    } catch { /* 坏数据：不显示这一行 */ }
    node = document.createElement('div');
    node.id = 'perf-hud-box';   // 勾选框占着 #perf-hud
    node.setAttribute('data-fk', 'perf-hud-box');
    node.setAttribute('aria-hidden', 'true');
    node.style.cssText = 'position:fixed;left:4px;bottom:4px;z-index:2147483002;pointer-events:none;white-space:pre;'
        + 'font:10px/1.35 ui-monospace,Consolas,monospace;color:#fff;background:rgba(0,0,0,.55);padding:2px 5px;border-radius:4px;max-width:calc(100vw - 8px);overflow:hidden';
    document.body.append(node);
    try {
        if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
            observer = new PerformanceObserver(list => {
                for (const e of list.getEntries()) longs.push({ at: e.startTime + e.duration, ms: e.duration });
            });
            observer.observe({ type: 'longtask', buffered: true });
        }
    } catch { observer = null; }
    timer = setInterval(paint, 1000);
    addEventListener('pagehide', remember);
    document.addEventListener('visibilitychange', onVisibility);
    paint();
}

function stop() {
    if (!node) return;
    node.remove(); node = null;
    clearInterval(timer); timer = 0;
    observer?.disconnect(); observer = null;
    longs = [];
    removeEventListener('pagehide', remember);
    document.removeEventListener('visibilitychange', onVisibility);
}

/** app.js 启动最后调一次：开关开着才建文字块（关着什么都不做） */
export function initPerfHud() {
    if (readOn()) start();
}

/** 勾选框改了（tab-misc.js）：记下偏好并立刻生效。关掉时连「上次离开时」一起删 */
export function setPerfHud(on) {
    try {
        if (on) localStorage.setItem(PERF_HUD_KEY, '1');
        else { localStorage.removeItem(PERF_HUD_KEY); localStorage.removeItem(PERF_HUD_LAST_KEY); }
    } catch { /* 存不了：只在这次页面里生效 */ }
    if (on) start(); else stop();
}

/** 勾选框的初始值 */
export const perfHudOn = readOn;
