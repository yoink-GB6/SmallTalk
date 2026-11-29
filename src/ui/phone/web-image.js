// 角色搜图的网络部分：拿关键词搜一张位图。先让 r.jina.ai 去读必应图片搜索页（挑必应自己的缩略图），搜不到再退回维基共享资源（Commons）的公开 API。
// 纯逻辑（拼地址、挑图）在 src/phone-web.js。
//
// 规矩（用户定的，types.js「角色搜图」）：
//   - 页面直接向这两处请求，不经本地服务端；不带任何 key / cookie / referrer（credentials: 'omit'、referrerPolicy: 'no-referrer'、不加自定义请求头 → 也不会触发预检）；
//   - 必应那条 15 秒超时（要等第三方服务去读页面，比较慢）、Commons 那条 10 秒；任何失败（断网、HTTP 错误、不是 JSON、没有合格的图）都只返回 null，
//     由调用方显示成「图片加载失败」的占位——这里不抛错；
//   - 现搜不存：这里只管搜，不下载图片、不写存储。
// 搜索函数做成可替换（setWebImageSearch）：浏览器测试里换成假的，不依赖外网。

import { commonsSearchUrl, pickWebImage, bingSearchUrl, pickBingImage } from '../../phone-web.js';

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

/** 真的去搜：先必应（经 r.jina.ai），没有结果 / 出错（用户没点停止时）再 Commons */
async function realSearch(q, { signal, timeoutMs } = {}) {
    if (!signal?.aborted) {
        try {
            const hit = await timedGet(bingSearchUrl(q), async r => pickBingImage(await r.text()), { signal, timeoutMs: timeoutMs ?? BING_IMAGE_TIMEOUT_MS });
            if (hit) return hit;
        } catch { /* 这一处不行就换下一处 */ }
    }
    if (signal?.aborted) return null;
    return timedGet(commonsSearchUrl(q), async r => pickWebImage(await r.json()), { signal, timeoutMs: timeoutMs ?? WEB_IMAGE_TIMEOUT_MS });
}

let searcher = realSearch;

/** 换掉搜索函数（测试用）；不传 = 换回真的。函数签名：(关键词, {signal}) => Promise<{thumb, full?, page?, title?}|null> */
export function setWebImageSearch(fn) { searcher = typeof fn === 'function' ? fn : realSearch; }

/**
 * 搜一张图。永远不抛错：搜不到 / 出错 / 超时 / 被停止 = null。
 * @param {string} q
 * @param {{signal?: AbortSignal}} [o]
 * @returns {Promise<{thumb: string, full?: string, page?: string, title?: string}|null>}
 */
export async function searchWebImage(q, { signal } = {}) {
    try { return (await searcher(q, { signal })) ?? null; } catch { return null; }
}
