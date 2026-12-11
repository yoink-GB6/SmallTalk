// 向一条用户自己加的图片搜索接口请求一次（types.js「图片搜索接口」）。纯模块：不碰 DOM / 存储，主页面和保险箱（src/vault/）共用同一份。
// 2026-12-11 从 src/ui/phone/web-image.js 挪出来（代码没改，只多了可注入的 fetchFn）：保险箱开着时这个函数在保险箱里跑，
// 主页面那边 web-image.js 的 fetchProvider 只负责决定"在哪跑"。

import { buildRequest, pickImageUrl, failText, IMGSEARCH_TIMEOUT_MS } from './phone-imgsearch.js';

/**
 * 永远不抛错。安全上的几件事：
 *   - 地址和请求头由 phone-imgsearch.js buildRequest 拼，它会再核对一次主机名和保存时一样（key 只发给它所在那条的网站）；
 *   - redirect: 'manual'：不跟重定向（跟过去的话带着 key 的请求就到了别处）。浏览器里这时拿到的是 type 'opaqueredirect' 的响应，当失败；
 *   - credentials: 'omit'、referrerPolicy: 'no-referrer'、cache: 'no-store'（地址里可能有 key，不进 HTTP 缓存）；
 *   - 取到的图片地址必须是 https 的公网地址、而且不含 key（pickImageUrl）；
 *   - 失败原因（reason）是我们自己写的人话，只带主机名，不带上游回的原文、不带完整地址。
 * @param {Object} p   规范化过的一条（含 key）
 * @param {string} q
 * @param {{signal?: AbortSignal, timeoutMs?: number, fetchFn?: typeof fetch}} [o]  fetchFn 默认调用时现取 globalThis.fetch（测试里可以先换掉它）
 * @returns {Promise<{thumb: string} | {reason: string, kind: string}>}
 */
export async function fetchProvider(p, q, { signal, timeoutMs = IMGSEARCH_TIMEOUT_MS, fetchFn = (...a) => globalThis.fetch(...a) } = {}) {
    const req = buildRequest(p, q);
    if (req.error) return { reason: req.error, kind: 'config' };
    const host = p.host;
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
    const onAbort = () => ctl.abort();
    if (signal?.aborted) ctl.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
    try {
        let res;
        try {
            res = await fetchFn(req.url, { method: 'GET', headers: req.headers, credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors',
                redirect: 'manual', cache: 'no-store', signal: ctl.signal });
        } catch {
            const kind = timedOut ? 'timeout' : signal?.aborted ? 'aborted' : 'network';
            return { reason: failText(kind, { host }), kind };
        }
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return { reason: failText('redirect', { host }), kind: 'redirect' };
        if (!res.ok) return { reason: failText('http', { status: res.status, host }), kind: 'http' };
        let json;
        try { json = await res.json(); } catch { return timedOut ? { reason: failText('timeout', { host }), kind: 'timeout' } : { reason: failText('json', { host }), kind: 'json' }; }
        const thumb = pickImageUrl(json, p.path, { secret: p.apiKey ?? '' });
        return thumb ? { thumb } : { reason: failText('path'), kind: 'path' };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}
