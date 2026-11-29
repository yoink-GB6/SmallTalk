// 角色搜图的网络部分：拿关键词去维基共享资源（Commons）的公开 API 搜一张位图。纯逻辑（拼地址、挑图）在 src/phone-web.js。
//
// 规矩（用户定的，types.js「角色搜图」）：
//   - 页面直接向 Commons 请求，不经本地服务端；不带任何 key / cookie / referrer（credentials: 'omit'、referrerPolicy: 'no-referrer'、不加自定义请求头 → 也不会触发预检）；
//   - 10 秒超时；任何失败（断网、HTTP 错误、不是 JSON、没有合格的图）都只返回 null，由调用方显示成一句文字——这里不抛错；
//   - 现搜不存：这里只管搜，不下载图片、不写存储。
// 搜索函数做成可替换（setWebImageSearch）：浏览器测试里换成假的，不依赖外网。

import { commonsSearchUrl, pickWebImage } from '../../phone-web.js';

export const WEB_IMAGE_TIMEOUT_MS = 10000;

/** 真的去 Commons 搜。fetch 在调用时才取 globalThis.fetch（测试里可以先换掉它） */
async function commonsSearch(q, { signal, timeoutMs = WEB_IMAGE_TIMEOUT_MS } = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const onAbort = () => ctl.abort();
    if (signal?.aborted) ctl.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const res = await globalThis.fetch(commonsSearchUrl(q), { credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors', signal: ctl.signal });
        if (!res.ok) return null;
        return pickWebImage(await res.json());
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

let searcher = commonsSearch;

/** 换掉搜索函数（测试用）；不传 = 换回真的。函数签名：(关键词, {signal}) => Promise<{thumb, full?, page?, title?}|null> */
export function setWebImageSearch(fn) { searcher = typeof fn === 'function' ? fn : commonsSearch; }

/**
 * 搜一张图。永远不抛错：搜不到 / 出错 / 超时 / 被停止 = null。
 * @param {string} q
 * @param {{signal?: AbortSignal}} [o]
 * @returns {Promise<{thumb: string, full?: string, page?: string, title?: string}|null>}
 */
export async function searchWebImage(q, { signal } = {}) {
    try { return (await searcher(q, { signal })) ?? null; } catch { return null; }
}
