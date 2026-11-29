// 发网址的网络部分：把一个网页抓成文字。纯逻辑（认网址、清理、截断、拼进提示）在 src/phone-web.js。
//
// 规矩（用户定的，types.js「发网址」）：
//   - 本地版和网页版同一套：页面直接 fetch 第三方「网页转文字」服务 r.jina.ai（2026-11-29 curl 实测：匿名可用、允许跨域、返回纯文本）。
//     不经本地服务端；不带 key / cookie / referrer（credentials: 'omit'、referrerPolicy: 'no-referrer'、不加自定义请求头）。那个服务会知道网址——开关的说明里写了；
//   - 15 秒超时；正文截到 8000 字；失败（超时、HTTP 错误、空内容、看起来要登录、服务回了「目标站拒绝」的警告）= 抓不到，不抛错；
//     抓不到时带一句原因（HTTP 状态码 / 超时 / 内容是空的 / 要登录），附给模型让它用自己的口吻告诉对方；界面上不出任何系统提示（2026-11-29 用户定的）；
//   - 同一次页面打开期间的内存缓存（只存成功的）：重新生成 / 重试时同一个网址不重复抓。不写存储。
// 日志和报错里不出现正文。

import { jinaUrl, pageFetchResult, truncatePageText } from '../../phone-web.js';

export const WEB_PAGE_TIMEOUT_MS = 15000;

const cache = new Map();   // 网址 → 截断后的正文（只存成功的）

/** 真的去抓一个网址。返回 {text}（截断后的文字）或 {reason}（抓不到的原因，一句人话） */
async function jinaFetch(url, { signal, timeoutMs = WEB_PAGE_TIMEOUT_MS } = {}) {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
    const onAbort = () => ctl.abort();
    if (signal?.aborted) ctl.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const res = await globalThis.fetch(jinaUrl(url), { credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors', signal: ctl.signal });
        if (!res.ok) return { reason: `网页转文字服务返回了 HTTP ${res.status}（多半是目标网站不让读，或服务限速了）` };
        const r = pageFetchResult(await res.text());
        return r.text ? { text: truncatePageText(r.text) } : r;
    } catch (e) {
        if (signal?.aborted) throw e;   // 用户点了停止：交给调用方
        return { reason: timedOut ? `等了 ${Math.round(timeoutMs / 1000)} 秒没有回应（超时）` : '网络请求失败了（断网或被拦住）' };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

let fetcher = jinaFetch;

/** 换掉抓取函数（测试用）；不传 = 换回真的。函数签名：(网址, {signal}) => Promise<{text}|{reason}|string|null>（直接给字符串 = 抓到的正文，null = 没抓到、原因不明） */
export function setWebPageFetch(fn) { fetcher = typeof fn === 'function' ? fn : jinaFetch; }

/** 清掉内存缓存（测试用） */
export const clearWebPageCache = () => cache.clear();

/**
 * 抓一批网址（并行）。永远不抛错。
 * @param {string[]} urls
 * @param {{signal?: AbortSignal}} [o]
 * @returns {Promise<{url: string, text?: string, reason?: string}[]>}   没有 text = 没抓到（reason 是原因，可能没有）
 */
export function fetchWebPages(urls, { signal } = {}) {
    return Promise.all(urls.map(async url => {
        if (cache.has(url)) return { url, text: cache.get(url) };
        let r = null;
        try { r = await fetcher(url, { signal }); } catch { r = null; }
        const text = typeof r === 'string' ? r : r && typeof r === 'object' ? r.text : null;
        if (typeof text === 'string' && text) { cache.set(url, text); return { url, text }; }
        const reason = r && typeof r === 'object' && typeof r.reason === 'string' && r.reason ? r.reason : '读回来的内容是空的';
        return { url, reason };
    }));
}
