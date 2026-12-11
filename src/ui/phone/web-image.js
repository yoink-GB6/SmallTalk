// 角色搜图的网络部分：拿关键词搜一张位图。默认顺序（2026-11-29）：用户自己加的、开着的图片搜索接口按顺序试（最多 2 个）→ 让 r.jina.ai 去读必应图片搜索页
// （挑必应自己的缩略图）→ 维基共享资源（Commons）的公开 API → 都没有 = null（「图片加载失败」）。
// 2026-11-30：角色可以在标记里指定先用哪个来源（[图片@必应:…]），指定的先试，搜不到再按默认顺序试其余的（phone-web.js searchPlan）。
// 纯逻辑（拼地址、挑图）在 src/phone-web.js、src/phone-imgsearch.js；自定义接口的存储在 imgsearch-store.js。
//
// 规矩（用户定的，types.js「角色搜图」）：
//   - 页面直接向这两处请求，不经本地服务端；不带任何 key / cookie / referrer（credentials: 'omit'、referrerPolicy: 'no-referrer'、不加自定义请求头 → 也不会触发预检）；
//   - 必应那条 15 秒超时（要等第三方服务去读页面，比较慢）、Commons 那条 10 秒；任何失败（断网、HTTP 错误、不是 JSON、没有合格的图）都只返回 null，
//     由调用方显示成「图片加载失败」的占位——这里不抛错；
//   - 现搜不存：这里只管搜，不下载图片、不写存储。
// 搜索函数做成可替换（setWebImageSearch）：浏览器测试里换成假的，不依赖外网。

import { commonsSearchUrl, pickWebImage, bingSearchUrl, pickBingImage, buildWebSources, searchPlan } from '../../phone-web.js';
import { IMGSEARCH_MAX_PER_SEARCH } from '../../phone-imgsearch.js';
import { fetchProvider as fetchProviderHere } from '../../imgsearch-fetch.js';
import { vaultImgSearch } from '../../llm.js';
import { enabledForSearch } from './imgsearch-store.js';   // 循环依赖（imgsearch-store 也 import 这里的 fetchProvider）：只在函数体里调用

export const WEB_IMAGE_TIMEOUT_MS = 10000;
export const BING_IMAGE_TIMEOUT_MS = 15000;

/** 发一个带超时的请求，用 read(res) 取结果。fetch 在调用时才取 globalThis.fetch（测试里可以先换掉它）。!res.ok = null */
async function timedGet(url, read, { signal, timeoutMs }) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const onAbort = () => ctl.abort();
    if (signal?.aborted) ctl.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const res = await globalThis.fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors', signal: ctl.signal });
        if (!res.ok) return null;
        return await read(res);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

/**
 * 向一条用户自己加的图片搜索接口请求一次（types.js「图片搜索接口」）。永远不抛错。
 * 真正发请求的代码在 src/imgsearch-fetch.js（纯模块，规矩写在那里）；这里只决定在哪发（2026-12-11）：
 * 网页版给 key 设了密码（保险箱模式，types.js「保险箱」）时交给保险箱发——p 只用它的 id，地址和 key 都用保险箱自己那份；否则和以前一样在这个页面里发。
 * @param {Object} p   规范化过的一条（明文模式含 key；保险箱模式只有公开信息）
 * @param {string} q
 * @returns {Promise<{thumb: string} | {reason: string, kind: string}>}
 */
export async function fetchProvider(p, q, opts = {}) {
    const viaVault = await vaultImgSearch();   // null = 不走保险箱（明文模式 / 本地版）
    return viaVault ? viaVault(p, q, opts) : fetchProviderHere(p, q, opts);
}

/**
 * 真的去搜（2026-11-30 改成「由角色指定先用哪个来源」）：按 phone-web.js searchPlan 排的顺序一个一个试，第一个搜到的就用；
 *   via = 角色在标记里写的来源代号（[图片@必应:…]）；不给 / 认不出 = 默认顺序：用户自己加的接口（最多 IMGSEARCH_MAX_PER_SEARCH 个）→ 必应 → 维基。
 *   指定的来源没结果 / 出错 → 按默认顺序试其余的（跳过已经试过的）；用户的接口一次最多试 2 个（指定的那个也算）。
 * 用户的接口这里现读（含 key，只交给 fetchProvider）；代号和给角色看的规则按同一份列表算（buildWebSources），所以对得上。
 * 某个用户的接口失败只影响这一次（不自动关掉它；控制台记一行「名字 + 原因」，不含 key）。用户点了停止 = 马上不再试。
 */
async function realSearch(q, { signal, timeoutMs, via } = {}) {
    let customs = [];
    try { customs = await enabledForSearch(); } catch { customs = []; }
    const byId = new Map(customs.map(p => [p.id, p]));
    for (const s of searchPlan(via, buildWebSources(customs), IMGSEARCH_MAX_PER_SEARCH)) {
        if (signal?.aborted) return null;
        try {
            if (s.kind === 'custom') {
                const p = byId.get(s.id);
                if (!p) continue;
                const r = await fetchProvider(p, q, { signal });
                if (r.thumb) return { thumb: r.thumb, src: 'custom' };
                if (r.kind !== 'aborted') console.warn(`[图片搜索] 「${p.name}」这次没搜到：${r.reason}`);   // 只有名字和我们自己写的原因，不含 key
            } else if (s.kind === 'bing') {
                const hit = await timedGet(bingSearchUrl(q), async r => pickBingImage(await r.text()), { signal, timeoutMs: timeoutMs ?? BING_IMAGE_TIMEOUT_MS });
                if (hit) return hit;
            } else if (s.kind === 'wiki') {
                const hit = await timedGet(commonsSearchUrl(q), async r => pickWebImage(await r.json()), { signal, timeoutMs: timeoutMs ?? WEB_IMAGE_TIMEOUT_MS });
                if (hit) return hit;
            }
        } catch { /* 这一处不行就换下一处 */ }
    }
    return null;
}

let searcher = realSearch;

/** 换掉搜索函数（测试用）；不传 = 换回真的。函数签名：(关键词, {signal, via}) => Promise<{thumb, full?, page?, title?, src?}|null> */
export function setWebImageSearch(fn) { searcher = typeof fn === 'function' ? fn : realSearch; }

/**
 * 搜一张图。永远不抛错：搜不到 / 出错 / 超时 / 被停止 = null。
 * @param {string} q
 * @param {{signal?: AbortSignal, via?: string}} [o]   via：角色指定先试的来源代号（phone-web.js parseWebImageMark 的 via）
 * @returns {Promise<{thumb: string, full?: string, page?: string, title?: string, src?: 'custom'}|null>}   src: 'custom' = 来自用户自己加的接口（必应 / 维基的不写 src，照原来的约定：看地址的域名就分得出）
 */
export async function searchWebImage(q, { signal, via } = {}) {
    try { return (await searcher(q, { signal, ...(via ? { via } : {}) })) ?? null; } catch { return null; }
}

/**
 * 这一次给角色看的来源列表（规则文字用；phone-gen.js / moments-gen.js 拼提示时调）：内置的必应、维基 + 用户加的、开着的、能用的接口（名字 + 「擅长什么」）。
 * 只拿名字和说明，不碰 key。读不出来 = 只有内置的两个。
 * @returns {Promise<{code: string, kind: string, id?: string, desc: string}[]>}
 */
export async function webSourcesNow() {
    let customs = [];
    try { customs = await enabledForSearch(); } catch { customs = []; }
    return buildWebSources(customs.map(p => ({ id: p.id, name: p.name, ...(p.note ? { note: p.note } : {}) })));
}
