// Ideas 的数据层：用浏览器自带的 fetch 直接读写 Supabase 上那张公开表（PostgREST 接口），不引 supabase-js。
//
// 【请求里有什么】只有两个头 apikey / Authorization（都是 src/ideas-config.js 里那个公开的 anon key）、
// 按需的 Prefer / Range / Content-Type 这类协议头，以及用户在 Ideas 里亲手填的内容（content / author / tags、点赞的 id 和 ±1）。
// credentials 'omit'（不带 cookie）、referrerPolicy 'no-referrer'。SmallTalk 的模型 key、聊天、人设等任何别的数据都不会经过这里。
// 【失败】所有函数返回 {ok:true, ...} 或 {ok:false, error}，不抛到外面（断网、4xx / 5xx、坏 JSON 都一样）；也没有任何自动重试。
// 【测试】makeIdeasApi(fetchImpl) 接收可替换的 fetch；默认用全局 fetch。
import { IDEAS_URL, IDEAS_ANON_KEY, IDEAS_TABLE, IDEAS_LIKE_FN } from './ideas-config.js';
import { cleanTags } from './ideas.js';

export const PAGE = 1000;           // 一次取多少行（Range: 0-999）
export const MAX_ITEMS = 5000;      // 最多取多少条
export const CONTENT_MAX = 20000;   // 表上的约束：1–20000 字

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

export function makeIdeasApi(fetchImpl) {
    const doFetch = (...a) => (fetchImpl ?? globalThis.fetch)(...a);
    const base = `${IDEAS_URL}/rest/v1`;
    const headers = extra => ({ apikey: IDEAS_ANON_KEY, Authorization: `Bearer ${IDEAS_ANON_KEY}`, ...extra });

    async function call(url, { method = 'GET', body, extra } = {}) {
        try {
            const init = { method, headers: headers(extra), credentials: 'omit', referrerPolicy: 'no-referrer' };
            if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
            const res = await doFetch(url, init);
            if (!res.ok) return { ok: false, error: `服务器回了 ${res.status}` };
            const text = await res.text();
            let json = null;
            if (text) { try { json = JSON.parse(text); } catch { return { ok: false, error: '服务器回的内容读不懂' }; } }
            return { ok: true, json };
        } catch (e) {
            return { ok: false, error: '连不上（网络不通？）' };
        }
    }

    /** 只留三个可写的列 */
    const writable = ({ content, author, tags }) => ({
        content: String(content ?? ''), author: String(author ?? '').trim() || null, tags: cleanTags(tags),
    });
    const one = r => {
        if (!r.ok) return r;
        const it = normalizeItem(Array.isArray(r.json) ? r.json[0] : r.json);
        return it ? { ok: true, item: it } : { ok: false, error: '服务器回的内容读不懂' };
    };

    return {
        /** 取全部（分页到取完，最多 MAX_ITEMS） → {ok, items} */
        async list() {
            const items = [];
            for (let from = 0; from < MAX_ITEMS; from += PAGE) {
                const to = Math.min(from + PAGE, MAX_ITEMS) - 1;
                const r = await call(`${base}/${IDEAS_TABLE}?select=*&order=id.asc`, { extra: { Range: `${from}-${to}` } });
                if (!r.ok) return r;
                const rows = Array.isArray(r.json) ? r.json : [];
                for (const row of rows) { const it = normalizeItem(row); if (it) items.push(it); }
                if (rows.length < to - from + 1) break;
            }
            return { ok: true, items };
        },
        async create(fields) {
            return one(await call(`${base}/${IDEAS_TABLE}`, { method: 'POST', body: writable(fields), extra: { Prefer: 'return=representation' } }));
        },
        async update(id, fields) {
            return one(await call(`${base}/${IDEAS_TABLE}?id=eq.${encodeURIComponent(Number(id))}`, { method: 'PATCH', body: writable(fields), extra: { Prefer: 'return=representation' } }));
        },
        async remove(id) {
            const r = await call(`${base}/${IDEAS_TABLE}?id=eq.${encodeURIComponent(Number(id))}`, { method: 'DELETE' });
            return r.ok ? { ok: true } : r;
        },
        /** 点赞 / 取消（delta 1 或 -1） → {ok, likes} */
        async like(id, delta) {
            if (delta !== 1 && delta !== -1) return { ok: false, error: '参数不对' };
            const r = await call(`${base}/rpc/${IDEAS_LIKE_FN}`, { method: 'POST', body: { item_id: Number(id), delta } });
            if (!r.ok) return r;
            const n = Number(r.json);
            return Number.isFinite(n) ? { ok: true, likes: Math.max(0, Math.floor(n)) } : { ok: false, error: '服务器回的内容读不懂' };
        },
    };
}

/** 页面用的那一份（用全局 fetch） */
export const ideasApi = makeIdeasApi(null);
