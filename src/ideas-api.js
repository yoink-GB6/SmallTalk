// Ideas 的数据层：用浏览器自带的 fetch 直接读写 Supabase 上那张公开表（PostgREST 接口），不引 supabase-js。
//
// 【请求里有什么】只有两个头 apikey / Authorization（都是 src/ideas-config.js 里那个公开的 anon key）、
// 按需的 Prefer / Range / Content-Type 这类协议头，以及用户在 Ideas 里亲手填的内容（content / author / tags、点赞的 id 和 ±1）。
// credentials 'omit'（不带 cookie）、referrerPolicy 'no-referrer'。SmallTalk 的模型 key、聊天、人设等任何别的数据都不会经过这里。
// 【失败】所有函数返回 {ok:true, ...} 或 {ok:false, error}，不抛到外面（断网、4xx / 5xx、坏 JSON 都一样）；也没有任何自动重试。
// 【测试】makeIdeasApi(fetchImpl) 接收可替换的 fetch；默认用全局 fetch。
import { IDEAS_URL, IDEAS_ANON_KEY, IDEAS_TABLE, IDEAS_LIKE_FN } from './ideas-config.js';
import { cleanTags, cleanAuthor, CONTENT_MAX } from './ideas.js';

export const PAGE = 1000;           // 一次取多少行（Range: 0-999）
export const MAX_ITEMS = 5000;      // 最多取多少条
export { CONTENT_MAX };   // 定义在 ideas.js（表上的约束：1–20000 字），这里转出口

const toMs = v => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };

/** 一行 → 条目；坏行（不是对象、id 不是正整数、content 不是非空字符串）返回 null。tags 不是数组 = 空 */
export function normalizeItem(row) {
    if (!row || typeof row !== 'object') return null;
    const id = Number(row.id);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (typeof row.content !== 'string' || !row.content.trim()) return null;
    const likes = Number(row.likes);
    return {
        id,
        content: row.content,
        author: typeof row.author === 'string' ? row.author.trim() : '',
        tags: Array.isArray(row.tags) ? cleanTags(row.tags.filter(t => typeof t === 'string')) : [],
        likes: Number.isFinite(likes) && likes > 0 ? Math.floor(likes) : 0,
        createdAt: toMs(row.created_at),
        updatedAt: toMs(row.updated_at),
    };
}

export const IN_BATCH = 150;        // listByIds 每批多少个 id

/** 「只有 id（+ likes，可能还有 author / tags）」的清单行 → {id, likes, author?, tags?}；坏行 null */
export function normalizeIdRow(row) {
    if (!row || typeof row !== 'object') return null;
    const id = Number(row.id);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const likes = Number(row.likes);
    const out = { id, likes: Number.isFinite(likes) && likes > 0 ? Math.floor(likes) : 0 };
    if ('author' in row) out.author = typeof row.author === 'string' ? row.author.trim() : '';
    if ('tags' in row) out.tags = Array.isArray(row.tags) ? cleanTags(row.tags.filter(t => typeof t === 'string')) : [];
    return out;
}

export const WRITE_TIMEOUT_MS = 15000;   // 写请求（POST / PATCH / DELETE / RPC）
export const READ_TIMEOUT_MS = 20000;    // 读列表，每一页
export const TIMEOUT_TEXT = '连接超时，稍后再试';
export const CANCEL_TEXT = '已取消';

/**
 * @param fetchImpl 可替换的 fetch（测试用）；不认 signal 的假 fetch 也能用——超时 / 取消靠自己和 abort 赛跑，不靠 fetch 配合
 * @param {{writeMs?: number, readMs?: number}} [timeouts]  每次请求时现读，所以事后改它就生效（测试把超时调小用）
 */
export function makeIdeasApi(fetchImpl, timeouts = {}) {
    const doFetch = (...a) => (fetchImpl ?? globalThis.fetch)(...a);
    const base = `${IDEAS_URL}/rest/v1`;
    const headers = extra => ({ apikey: IDEAS_ANON_KEY, Authorization: `Bearer ${IDEAS_ANON_KEY}`, ...extra });

    /** PostgREST 出错时回的 JSON 里的 message（最多 80 字，当纯文字用）→ '：message'；读不出来 = '' */
    const reasonOf = text => {
        try {
            const m = JSON.parse(text)?.message;
            return typeof m === 'string' && m.trim() ? `：${Array.from(m.trim()).slice(0, 80).join('')}` : '';
        } catch { return ''; }
    };

    /**
     * 一次请求。每次都有超时（写 15 秒 / 读每页 20 秒），调用方还可以传 signal 中途取消；两种都走和别的失败一样的 {ok:false, error}，不抛。
     * 为什么要「赛跑」而不只是 abort：假 fetch 可能不认 signal、永不返回；而且 res.text() 也可能在拿到响应头之后挂住。
     * 所以整个「发请求 + 读正文」包成一个 promise，和「被 abort」赛，谁先到算谁。
     */
    async function call(url, { method = 'GET', body, extra, signal } = {}) {
        if (signal?.aborted) return { ok: false, error: CANCEL_TEXT, aborted: true };
        const ms = (method === 'GET' ? timeouts.readMs : timeouts.writeMs) ?? (method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);
        const ctl = new AbortController();
        let why = null;
        const onExt = () => { why = 'cancel'; ctl.abort(); };
        signal?.addEventListener('abort', onExt, { once: true });
        const timer = setTimeout(() => { why = 'timeout'; ctl.abort(); }, ms);
        const aborted = new Promise((_, rej) => ctl.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
        aborted.catch(() => {});
        const work = (async () => {
            const init = { method, headers: headers(extra), credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctl.signal };
            if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
            const res = await doFetch(url, init);
            const text = await res.text();
            if (!res.ok) return { ok: false, error: `服务器回了 ${res.status}${reasonOf(text)}` };
            let json = null;
            if (text) { try { json = JSON.parse(text); } catch { return { ok: false, error: '服务器回的内容读不懂' }; } }
            return { ok: true, json };
        })();
        work.catch(() => {});   // 被赛跑淘汰之后它自己再出错，不要变成未处理的 rejection
        try {
            return await Promise.race([work, aborted]);
        } catch {
            if (why === 'timeout') return { ok: false, error: TIMEOUT_TEXT, timeout: true };
            if (why === 'cancel') return { ok: false, error: CANCEL_TEXT, aborted: true };
            return { ok: false, error: '连不上（网络不通？）' };
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onExt);
        }
    }

    /** 只留三个可写的列 */
    const writable = ({ content, author, tags }) => ({
        content: String(content ?? ''), author: cleanAuthor(author), tags: cleanTags(tags),   // 作者留空 → 'unknown'（cleanAuthor）：表里 author 是 not null，发 null 会被拒成 HTTP 400
    });
    /** 本地先拦住表不接受的值（空内容、超过 20000 字），不发出去吃 400；通过返回 null */
    const refuse = ({ content }) => {
        const c = String(content ?? '');
        if (!c.trim()) return { ok: false, error: '内容不能是空的' };
        if (Array.from(c).length > CONTENT_MAX) return { ok: false, error: `内容太长了（最多 ${CONTENT_MAX} 字）` };
        return null;
    };
    const one = r => {
        if (!r.ok) return r;
        const it = normalizeItem(Array.isArray(r.json) ? r.json[0] : r.json);
        return it ? { ok: true, item: it } : { ok: false, error: '服务器回的内容读不懂' };
    };

    /** 一条读请求分页取完（Range，最多 MAX_ITEMS 行）→ {ok, rows}（原始行，由调用方规范化） */
    async function pageAll(url, signal) {
        const rows = [];
        for (let from = 0; from < MAX_ITEMS; from += PAGE) {
            const to = Math.min(from + PAGE, MAX_ITEMS) - 1;
            const r = await call(url, { extra: { Range: `${from}-${to}` }, signal });
            if (!r.ok) return r;
            const got = Array.isArray(r.json) ? r.json : [];
            rows.push(...got);
            if (got.length < to - from + 1) break;
        }
        return { ok: true, rows };
    }

    return {
        /** 取全部（分页到取完，最多 MAX_ITEMS） → {ok, items} */
        async list({ signal } = {}) {
            const items = [];
            for (let from = 0; from < MAX_ITEMS; from += PAGE) {
                const to = Math.min(from + PAGE, MAX_ITEMS) - 1;
                const r = await call(`${base}/${IDEAS_TABLE}?select=*&order=id.asc`, { extra: { Range: `${from}-${to}` }, signal });
                if (!r.ok) return r;
                const rows = Array.isArray(r.json) ? r.json : [];
                for (const row of rows) { const it = normalizeItem(row); if (it) items.push(it); }
                if (rows.length < to - from + 1) break;
            }
            return { ok: true, items };
        },
        /**
         * 增量同步用的三个读（2026-12-08；都是读请求：每页 20 秒超时、不抛；请求形状见 docs/NOTES.md「手机：Ideas」增量同步一节）：
         *   listSince(ms)    改过 / 新增的行的全文：updated_at=gte.<服务器给的最大 updated_at>（用 gte：同一毫秒的行不漏，代价是边界那一行每次再取一遍）
         *   listIds(meta)    只有 id 和 likes 的清单（很小；缓存里有、这里没有 = 被删了）；meta = true 时再带 author、tags（表上没有 updated_at 时靠它判断「改过没」）
         *   listByIds(ids)   一批 id 的全文（每批 150 个，URL 不会太长）
         */
        async listSince(ms, { signal } = {}) {
            const q = `select=*&updated_at=gte.${encodeURIComponent(new Date(ms).toISOString())}&order=id.asc`;
            const r = await pageAll(`${base}/${IDEAS_TABLE}?${q}`, signal);
            return r.ok ? { ok: true, items: r.rows.map(normalizeItem).filter(Boolean) } : r;
        },
        async listIds(meta = false, { signal } = {}) {
            const r = await pageAll(`${base}/${IDEAS_TABLE}?select=${meta ? 'id,likes,author,tags' : 'id,likes'}&order=id.asc`, signal);
            return r.ok ? { ok: true, rows: r.rows.map(normalizeIdRow).filter(Boolean) } : r;
        },
        async listByIds(ids, { signal } = {}) {
            const out = [];
            const all = [...new Set((ids ?? []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
            for (let i = 0; i < all.length; i += IN_BATCH) {
                const r = await pageAll(`${base}/${IDEAS_TABLE}?select=*&id=in.(${all.slice(i, i + IN_BATCH).join(',')})&order=id.asc`, signal);
                if (!r.ok) return r;
                for (const row of r.rows) { const it = normalizeItem(row); if (it) out.push(it); }
            }
            return { ok: true, items: out };
        },
        async create(fields, { signal } = {}) {
            const bad = refuse(fields);
            if (bad) return bad;
            return one(await call(`${base}/${IDEAS_TABLE}`, { method: 'POST', body: writable(fields), extra: { Prefer: 'return=representation' }, signal }));
        },
        async update(id, fields, { signal } = {}) {
            const bad = refuse(fields);
            if (bad) return bad;
            return one(await call(`${base}/${IDEAS_TABLE}?id=eq.${encodeURIComponent(Number(id))}`, { method: 'PATCH', body: writable(fields), extra: { Prefer: 'return=representation' }, signal }));
        },
        async remove(id, { signal } = {}) {
            const r = await call(`${base}/${IDEAS_TABLE}?id=eq.${encodeURIComponent(Number(id))}`, { method: 'DELETE', signal });
            return r.ok ? { ok: true } : r;
        },
        /** 点赞 / 取消（delta 1 或 -1） → {ok, likes} */
        async like(id, delta, { signal } = {}) {
            if (delta !== 1 && delta !== -1) return { ok: false, error: '参数不对' };
            const r = await call(`${base}/rpc/${IDEAS_LIKE_FN}`, { method: 'POST', body: { item_id: Number(id), delta }, signal });
            if (!r.ok) return r;
            const n = Number(r.json);
            return Number.isFinite(n) ? { ok: true, likes: Math.max(0, Math.floor(n)) } : { ok: false, error: '服务器回的内容读不懂' };
        },
    };
}

/** 页面用的那一份（用全局 fetch） */
export const ideasTimeouts = {};   // 空 = 用默认值；浏览器测试把它调小
export const ideasApi = makeIdeasApi(null, ideasTimeouts);
