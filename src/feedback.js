// Feedback（意见箱）的纯逻辑和数据层：请求封装、返回数据的规范化、错误文字、时间线合并、短代号。不碰 DOM、不碰存储。
//
// 【数据在哪】一个 Supabase 项目（地址和公开 anon key 在 src/supabase-config.js；以前和已删除的 Ideas 共用），用的是下面几张表：
//   表本身对匿名完全关着（开了行级安全、一条策略都没有），页面只能调几个 security definer 的函数（PostgREST 的 /rest/v1/rpc/<函数名>），
//   函数里自己校验身份。建表和函数的 SQL 在 docs/feedback/setup.sql（用户自己去 Supabase 跑）；返回形状见 src/types.js「Feedback（意见箱）」。
// 【身份】访客 = 浏览器里随机生成的暗号（p_token，库里只存它的 sha256）；管理员 = 口令（p_pass，库里只存 sha256）。
//   两样都只放在请求体里发给这个地址，别处一概不出现：不进 URL、不进日志、不进 toast / 报错文字（admin 请求的报错里万一回显了口令，下面 scrub 会抹掉）。
// 【请求里有什么】两个头 apikey / Authorization（公开的 anon key）+ Content-Type，体是 {p_token | p_pass, 用户亲手写的内容 / id}。
//   credentials 'omit'、referrerPolicy 'no-referrer'。SmallTalk 的模型 key、聊天、人设等任何别的数据都不经过这里；这个应用不发任何模型请求。
// 【失败】所有函数返回 {ok:true, ...} 或 {ok:false, error, code?}，不抛（断网、超时、4xx / 5xx、坏 JSON、服务端说不行都一样）；没有自动重试。
// 【超时】写 15 秒、读 20 秒（「赛跑」做法：假 fetch 不认 signal、res.text() 挂住也照样到点算失败）。
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase-config.js';

export const CONTENT_MAX = 2000;          // 一条消息 / 公告的字数上限（和 SQL 里的检查一致；按码点数，和 PG 的 char_length 一致）
export const TOKEN_MIN = 32;              // 暗号最短长度（SQL 里同样检查）
export const PASS_MIN = 6;                // 口令最短长度（SQL 里同样检查；本地先拦，免得白发一次请求、白记一次试错）
export const WRITE_TIMEOUT_MS = 15000;
export const READ_TIMEOUT_MS = 20000;
export const TIMEOUT_TEXT = '连接超时，稍后再试';
// 附件（2026-12-16）：一条消息最多带一个 {name, text}。上限和 docs/feedback/setup.sql 的检查一致（都按码点数，和 PG 的 char_length 一致）：
//   名字 1–100 字（去首尾空白、不含控制字符）；正文 1–200000 字，原样发、原样存，只当一段文字（不解析、不渲染、不导入）。
export const ATTACH_NAME_MAX = 100;
export const ATTACH_TEXT_MAX = 200000;

/** 服务端约定的错误代号 → 给人看的话（不认识的代号走 fallback） */
const ERROR_TEXT = {
    empty: '内容不能是空的',
    too_long: `内容太长了（最多 ${CONTENT_MAX} 字）`,
    rate_limited: '发得太快了，过一会儿再发',
    bad_token: '本机的匿名暗号坏了',
    denied: '口令不对（试错太多次时要等十分钟）',
    not_found: '这一条已经不在了',
    bad_vote: '参数不对',
    bad_thread: '参数不对',
    attach_too_big: `附件太大了（最多 ${ATTACH_TEXT_MAX} 字）`,
    bad_attach: '附件不对（只能是一段文字）',
    no_attach: '对面还不支持附件（站长还没更新服务端），先只发文字吧',
};
export const errorText = code => ERROR_TEXT[code] ?? '服务器回的内容读不懂';

const toMs = v => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : 0; };
const posId = v => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const count = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
const THREAD_RE = /^[0-9a-f]{64}$/;

/**
 * 一条消息 → {id, fromAdmin, content, at, attach?: {name, size}}；坏的（不是对象 / id 不是正整数 / 内容不是非空字符串）→ null。
 * attach 只在 has_attach === true 且名字是非空字符串时才有（老库的返回里没有这几个字段 = 没附件，形状和以前完全一样）；
 * 列表里永远没有附件正文，要下载时另调 attach / adminAttach。
 */
export function normalizeMessage(row) {
    if (!row || typeof row !== 'object') return null;
    const id = posId(row.id);
    if (!id || typeof row.content !== 'string' || !row.content.trim()) return null;
    const out = { id, fromAdmin: row.from_admin === true, content: row.content, at: toMs(row.created_at) };
    if (row.has_attach === true && typeof row.attach_name === 'string' && row.attach_name.trim()) {
        out.attach = { name: Array.from(row.attach_name).slice(0, ATTACH_NAME_MAX).join(''), size: count(row.attach_len) };
    }
    return out;
}

/**
 * 一条公告 → {id, content, hasVote, at, myVote, up?, down?}；坏的 → null。
 * myVote 只认 1 / -1，别的都是 0（没投）。up / down 只有管理员拿到的数据里有（访客那份服务端根本不给票数）。
 */
export function normalizePost(row) {
    if (!row || typeof row !== 'object') return null;
    const id = posId(row.id);
    if (!id || typeof row.content !== 'string' || !row.content.trim()) return null;
    const v = Number(row.my_vote);
    const out = { id, content: row.content, hasVote: row.has_vote === true, at: toMs(row.created_at), myVote: v === 1 || v === -1 ? v : 0 };
    if ('up' in row || 'down' in row) { out.up = count(row.up); out.down = count(row.down); }
    return out;
}

/** 管理员会话列表的一行 → {thread, lastAt, lastFromAdmin, lastContent, count}；thread 不是 64 位小写十六进制 → null */
export function normalizeThread(row) {
    if (!row || typeof row !== 'object' || typeof row.thread !== 'string' || !THREAD_RE.test(row.thread)) return null;
    return {
        thread: row.thread, lastAt: toMs(row.last_at), lastFromAdmin: row.last_from_admin === true,
        lastContent: typeof row.last_content === 'string' ? row.last_content : '', count: count(row.count),
    };
}

const list = (v, fn) => (Array.isArray(v) ? v.map(fn).filter(Boolean) : []);
/** 去重（同 id 只留第一个）+ 按时间、id 排 */
function sortUnique(items) {
    const seen = new Set();
    return items.filter(x => (seen.has(x.id) ? false : (seen.add(x.id), true))).sort((a, b) => a.at - b.at || a.id - b.id);
}
export const normalizeMessages = v => sortUnique(list(v, normalizeMessage));
export const normalizePosts = v => sortUnique(list(v, normalizePost));
/** 会话列表：最近活动的在前 */
export const normalizeThreads = v => {
    const seen = new Set();
    return list(v, normalizeThread).filter(t => (seen.has(t.thread) ? false : (seen.add(t.thread), true))).sort((a, b) => b.lastAt - a.lastAt);
};

/**
 * 由会话 id（暗号的 sha256 十六进制）派生给管理员看的短代号：前 8 位十六进制 → 36 进制，取 4 位大写字母数字。
 * 只是方便认人的标签，不保证不撞（几十个访客时撞的概率很小）；真正区分会话靠完整的 thread。
 */
export function shortCode(thread) {
    if (typeof thread !== 'string' || !THREAD_RE.test(thread)) return '????';
    return parseInt(thread.slice(0, 8), 16).toString(36).toUpperCase().padStart(4, '0').slice(-4);
}

/** 本地先拦：空的 / 太长的不发请求。通过 → null，否则 {ok:false, error, code} */
export function refuseContent(content) {
    const c = String(content ?? '').trim();
    if (!c) return { ok: false, code: 'empty', error: errorText('empty') };
    if (Array.from(c).length > CONTENT_MAX) return { ok: false, code: 'too_long', error: errorText('too_long') };
    return null;
}

// ───────────────────────────── 附件 ─────────────────────────────
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const cps = s => Array.from(String(s ?? ''));

/** 发出去之前的附件名：去控制字符、去首尾空白、截到 ATTACH_NAME_MAX 字；剩空 → 'attachment.txt' */
export function cleanAttachName(name) {
    const s = cps(String(name ?? '').replace(CTRL_RE, '').trim()).slice(0, ATTACH_NAME_MAX).join('').trim();
    return s || 'attachment.txt';
}

/**
 * 本地先拦附件：不是 {name, text} / 正文空 / 含 NUL（不是文字文件，PG 的 text 也存不了）→ bad_attach；超上限 → attach_too_big。
 * 通过 → null，否则 {ok:false, error, code}
 */
export function refuseAttach(attach) {
    if (!attach || typeof attach !== 'object' || typeof attach.text !== 'string' || typeof attach.name !== 'string') return { ok: false, code: 'bad_attach', error: errorText('bad_attach') };
    if (!attach.text.length || attach.text.includes('\u0000')) return { ok: false, code: 'bad_attach', error: errorText('bad_attach') };
    if (cps(attach.text).length > ATTACH_TEXT_MAX) return { ok: false, code: 'attach_too_big', error: errorText('attach_too_big') };
    return null;
}

/** 只选了附件没写字时自动填的那句（服务端要求 content 非空） */
export const attachOnlyContent = name => cps(`[附件] ${cleanAttachName(name)}`).slice(0, CONTENT_MAX).join('');

/** 正文是不是恰好就是这条消息自己的附件自动填的那句（是的话气泡里只画附件行，不重复写文件名） */
export const isAttachOnlyText = (content, attachName) =>
    typeof content === 'string' && typeof attachName === 'string' && !!attachName && content.trim() === attachOnlyContent(attachName);

/**
 * 下载时的文件名：附件名是别人写的，只留字母 / 数字（含中日韩等文字）/ 空格 / - _ . ( )，别的全去掉；
 * 空格换下划线、开头的点去掉、最多 80 字；结尾强制是 .json 或 .txt（原来就是这两种之一就保留，否则补 .txt）。
 */
export function safeAttachFileName(name) {
    let base = String(name ?? '').normalize('NFC').replace(/[^\p{L}\p{N} ._()-]/gu, '').replace(/\s+/g, '_');
    const m = /\.(json|txt)$/i.exec(base);
    const ext = m ? m[1].toLowerCase() : 'txt';
    if (m) base = base.slice(0, -m[0].length);
    base = cps(base.replace(/^[._]+/, '').replace(/[._]+$/, '')).slice(0, 80).join('').replace(/[._]+$/, '');
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base = `_${base}`;   // Windows 保留名
    return `${base || 'attachment'}.${ext}`;
}

/**
 * 附件里像不像带着密钥（只是提醒，不拦死）：sk- 开头的长串、Bearer 长串、"api_key" / "apiKey" / "key" 后面跟一长串，
 * 以及各家固定前缀的 key 和 Authorization / x-api-key 请求头。
 * 宁可多问一句；正则 / 脚本的正常字段（findRegex、replaceString、content 等）不会命中。
 * 前缀类都要求后面跟够长的一串、前面是单词边界：`my_hf_x`、`gsk`、`task-1` 这类普通词 / 短变量名不算。
 */
const SECRET_RES = [
    /\bsk-[A-Za-z0-9_-]{16,}/,                  // OpenAI；Anthropic 的 sk-ant-…、OpenRouter 的 sk-or-… 也走这条
    /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
    /["']?(?:api[_-]?key|apikey|x-api-key|secret[_-]?key|access[_-]?token)["']?\s*[:=]\s*["'`][^"'`\s]{8,}/i,
    /["']key["']\s*:\s*["'`][A-Za-z0-9_\-.+/=]{20,}/i,
    /\bAIza[0-9A-Za-z_-]{35}/,                  // Google / Gemini
    /\bgsk_[A-Za-z0-9]{20,}/,                   // Groq
    /\bxai-[A-Za-z0-9]{20,}/,                   // xAI
    /\bhf_[A-Za-z0-9]{30,}/,                    // HuggingFace
    /\bgh[pousr]_[A-Za-z0-9]{36,}/,             // GitHub 经典 token
    /\bgithub_pat_[A-Za-z0-9_]{40,}/,           // GitHub 细粒度 token
    // 请求头写法（不带引号也算）：Authorization: xxx / x-api-key = xxx；值里得有数字，免得 `x-api-key: process.env.KEY_NAME` 这种也报
    /\b(?:authorization|x-api-key|x-goog-api-key|api-key)["']?\s*[:=]\s*["'`]?(?:(?:bearer|basic|token)\s+)?(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/i,
];
export const looksLikeSecret = text => typeof text === 'string' && SECRET_RES.some(re => re.test(text));

// ───────────────────────────── 附件合集（2026-12-17）─────────────────────────────
// 服务端一条消息只收一个文本附件，所以「从 Juttu 中选择」选了多项时，把各项的标准导出内容装进一个 JSON 文本（合集）当作那一个附件。
// 形状：{format:'smalltalk-attach-bundle', version:1, items:[{card, kind:'regex'|'scripts', name, text}]}；text 是该项导出文件的原文（字符串）。
export const BUNDLE_FORMAT = 'smalltalk-attach-bundle';
export const BUNDLE_ITEMS_MAX = 200;        // 认合集时最多收这么多项（再多当普通文件，不卡页面）
const BUNDLE_KINDS = new Set(['regex', 'scripts']);

/**
 * 把选中的各项装成一个附件 {name, text}：只有一项 = 那一项自己（名字、内容原样）；多项 = 合集（名字「Juttu附件合集-N项.json」）。
 * 没有项 → {ok:false, code:'empty'}；合集超过 ATTACH_TEXT_MAX → {ok:false, code:'attach_too_big', over: 超出的字数}。
 * @param {{card: string, kind: 'regex'|'scripts', name: string, text: string}[]} items
 */
export function makeAttachBundle(items) {
    const list = (Array.isArray(items) ? items : []).filter(it => it && typeof it.text === 'string' && it.text);
    if (!list.length) return { ok: false, code: 'empty' };
    if (list.length === 1) return { ok: true, attach: { name: String(list[0].name ?? ''), text: list[0].text } };
    const text = JSON.stringify({ format: BUNDLE_FORMAT, version: 1, items: list.map(it => ({ card: String(it.card ?? ''), kind: it.kind, name: String(it.name ?? ''), text: it.text })) }, null, 2);
    const n = cps(text).length;
    if (n > ATTACH_TEXT_MAX) return { ok: false, code: 'attach_too_big', over: n - ATTACH_TEXT_MAX };
    return { ok: true, attach: { name: `Juttu附件合集-${list.length}项.json`, text } };
}

/** 认合集：能解析、format 对、items 形状对（每项 kind 合法、name / text 是字符串、text 非空）且不超过 BUNDLE_ITEMS_MAX 项 → 返回 items；否则 null（当普通文件存） */
export function parseAttachBundle(text) {
    if (typeof text !== 'string' || text.length > ATTACH_TEXT_MAX * 4 || !text.includes(BUNDLE_FORMAT)) return null;
    let o;
    try { o = JSON.parse(text); } catch { return null; }
    if (!o || typeof o !== 'object' || o.format !== BUNDLE_FORMAT || !Array.isArray(o.items)) return null;
    if (!o.items.length || o.items.length > BUNDLE_ITEMS_MAX) return null;
    const out = [];
    for (const it of o.items) {
        if (!it || typeof it !== 'object' || !BUNDLE_KINDS.has(it.kind) || typeof it.name !== 'string' || typeof it.text !== 'string' || !it.text) return null;
        out.push({ card: typeof it.card === 'string' ? it.card : '', kind: it.kind, name: it.name, text: it.text });
    }
    return out;
}

/** 合集 → zip 里的文件：[{name, text}]。文件名过 safeAttachFileName（只会是安全字符的 .json / .txt）；同名加 (2)、(3) */
export function bundleFiles(items) {
    const used = new Set(), out = [];
    for (const it of items) {
        const base = safeAttachFileName(it.name);
        const m = /^(.*)(\.(?:json|txt))$/.exec(base);
        const stem = m ? m[1] : base, ext = m ? m[2] : '';
        let name = base, n = 1;
        while (used.has(name.toLowerCase())) name = `${stem}(${++n})${ext}`;
        used.add(name.toLowerCase());
        out.push({ name, text: it.text });
    }
    return out;
}

/**
 * 访客的时间线：消息和公告按时间合在一起（公告是所有人都看得到的卡片）。
 * @returns {{kind: 'msg'|'post', at: number, item: object}[]}
 */
export function timeline(messages, posts) {
    const out = [...messages.map(m => ({ kind: 'msg', at: m.at, item: m })), ...posts.map(p => ({ kind: 'post', at: p.at, item: p }))];
    return out.sort((a, b) => a.at - b.at || (a.kind === b.kind ? a.item.id - b.item.id : a.kind === 'post' ? -1 : 1));
}

/**
 * 访客有没有没看过的东西：管理员回给自己的消息或公告里，有比 seen（上次看到的最新时间，毫秒）更新的。
 * 第一次（seen 为 0）只要有就算未读。
 */
export function visitorUnread(messages, posts, seen) {
    const s = Number(seen) || 0;
    return messages.some(m => m.fromAdmin && m.at > s) || posts.some(p => p.at > s);
}
/** 访客这边「看到哪了」= 管理员发来的东西里最新的时间（自己发的不算） */
export function visitorLatest(messages, posts) {
    let t = 0;
    for (const m of messages) if (m.fromAdmin && m.at > t) t = m.at;
    for (const p of posts) if (p.at > t) t = p.at;
    return t;
}
/** 管理员有没有没看过的：最后一条是访客发的（没回复），且比 seen 新 */
export const adminUnread = (threads, seen) => threads.some(t => !t.lastFromAdmin && t.lastAt > (Number(seen) || 0));
export const adminLatest = threads => threads.reduce((t, x) => (!x.lastFromAdmin && x.lastAt > t ? x.lastAt : t), 0);

/** 合法的暗号（本机存的那个读出来时校验用；不对就当没有，重新生成） */
export const validToken = t => typeof t === 'string' && t.length >= TOKEN_MIN && t.length <= 128 && /^[A-Za-z0-9_-]+$/.test(t);

/**
 * @param fetchImpl 可替换的 fetch（测试用）；默认用全局 fetch
 * @param {{writeMs?: number, readMs?: number}} [timeouts] 每次请求时现读（测试把超时调小）
 */
export function makeFeedbackApi(fetchImpl, timeouts = {}) {
    const doFetch = (...a) => (fetchImpl ?? globalThis.fetch)(...a);
    const base = `${SUPABASE_URL}/rest/v1/rpc`;

    /** 报错文字里万一带了口令 / 暗号原文（比如服务端把参数回显在 message 里），抹掉再交出去 */
    const scrub = (text, secret) => (secret && typeof text === 'string' ? text.split(secret).join('***') : text);
    const reasonOf = text => {
        try {
            const m = JSON.parse(text)?.message;
            return typeof m === 'string' && m.trim() ? `：${Array.from(m.trim()).slice(0, 80).join('')}` : '';
        } catch { return ''; }
    };

    /**
     * 调一个函数。read = true 用读的超时（20 秒），否则写的（15 秒）。secret = 这次请求体里的暗号 / 口令（只用来从报错文字里抹掉它）。
     * 返回 {ok:true, json}（json 是函数返回的那个对象，还没检查 ok 字段）或 {ok:false, error}
     */
    async function rpc(fn, body, { read = false, secret = '' } = {}) {
        const ms = (read ? timeouts.readMs : timeouts.writeMs) ?? (read ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);
        const ctl = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, ms);
        const aborted = new Promise((_, rej) => ctl.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
        aborted.catch(() => {});
        const work = (async () => {
            const res = await doFetch(`${base}/${fn}`, {
                method: 'POST',
                headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body), credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctl.signal,
            });
            const text = await res.text();
            if (!res.ok) return { ok: false, status: res.status, error: scrub(`服务器回了 ${res.status}${reasonOf(text)}`, secret) };
            let json = null;
            try { json = text ? JSON.parse(text) : null; } catch { return { ok: false, error: errorText() }; }
            return { ok: true, json };
        })();
        work.catch(() => {});
        try {
            return await Promise.race([work, aborted]);
        } catch {
            return timedOut ? { ok: false, error: TIMEOUT_TEXT, timeout: true } : { ok: false, error: '连不上（网络不通？）' };
        } finally {
            clearTimeout(timer);
        }
    }

    /** 函数自己说的成败：{ok:false, error:'代号'} → 换成人话；不是对象 → 读不懂 */
    function unwrap(r, pick) {
        if (!r.ok) return r;
        const j = r.json;
        if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, error: errorText() };
        if (j.ok !== true) { const code = typeof j.error === 'string' ? j.error : ''; return { ok: false, code, error: errorText(code) }; }
        return pick(j);
    }
    const badToken = () => ({ ok: false, code: 'bad_token', error: errorText('bad_token') });
    const badPass = p => (typeof p !== 'string' || Array.from(p).length < PASS_MIN ? { ok: false, code: 'denied', error: errorText('denied') } : null);
    const oneMessage = j => { const m = normalizeMessage(j.message); return m ? { ok: true, message: m } : { ok: false, error: errorText() }; };
    /**
     * 发消息 / 回复的请求体：没附件时和以前【逐字段一样】（老库的函数不认新参数，多一个就 404）；有附件才加 p_attach_name / p_attach_text。
     * 没写字只有附件时 content 自动填「[附件] 文件名」。返回 {body} 或 {bad}
     */
    function messageBody(base, content, attach) {
        if (attach == null) { const bad = refuseContent(content); return bad ? { bad } : { body: { ...base, p_content: String(content).trim() } }; }
        const badA = refuseAttach(attach);
        if (badA) return { bad: badA };
        const name = cleanAttachName(attach.name);
        const c = String(content ?? '').trim() || attachOnlyContent(name);
        const bad = refuseContent(c);
        return bad ? { bad } : { body: { ...base, p_content: c, p_attach_name: name, p_attach_text: attach.text } };
    }
    /** 带附件的请求被服务端拒在门外（老库：函数签名对不上 → PostgREST 404 / 300）→ 换成「对面还不支持附件」 */
    const noAttach = r => (!r.ok && !r.code && (r.status === 404 || r.status === 300) ? { ok: false, code: 'no_attach', error: errorText('no_attach') } : r);
    const oneAttach = j => {
        const a = j.attach;
        return a && typeof a === 'object' && typeof a.text === 'string' && typeof a.name === 'string'
            ? { ok: true, attach: { name: a.name, text: a.text } } : { ok: false, error: errorText() };
    };

    return {
        // ── 访客 ──
        /** 拉自己的对话 + 所有公告（公告只带自己的投票） → {ok, messages, posts} */
        async fetch(token) {
            if (!validToken(token)) return badToken();
            return unwrap(await rpc('feedback_fetch', { p_token: token }, { read: true, secret: token }),
                j => ({ ok: true, messages: normalizeMessages(j.messages), posts: normalizePosts(j.posts) }));
        },
        /** 发一条（attach 可选：{name, text}）→ {ok, message}；带附件而服务端还是老版本 → {ok:false, code:'no_attach'} */
        async send(token, content, attach = null) {
            if (!validToken(token)) return badToken();
            const { body, bad } = messageBody({ p_token: token }, content, attach);
            if (bad) return bad;
            const r = unwrap(await rpc('feedback_send', body, { secret: token }), oneMessage);
            return attach == null ? r : noAttach(r);
        },
        /** 取自己会话里一条消息的附件正文 → {ok, attach: {name, text}} */
        async attach(token, messageId) {
            if (!validToken(token)) return badToken();
            if (!posId(messageId)) return { ok: false, code: 'not_found', error: errorText('not_found') };
            return noAttach(unwrap(await rpc('feedback_attach', { p_token: token, p_message_id: Number(messageId) }, { read: true, secret: token }), oneAttach));
        },
        /** 投票：vote 1 支持 / -1 反对 / 0 取消 → {ok, myVote} */
        async vote(token, postId, vote) {
            if (!validToken(token)) return badToken();
            if (![1, -1, 0].includes(vote) || !posId(postId)) return { ok: false, code: 'bad_vote', error: errorText('bad_vote') };
            return unwrap(await rpc('feedback_vote', { p_token: token, p_post_id: Number(postId), p_vote: vote }, { secret: token }), j => {
                const v = Number(j.my_vote);
                return { ok: true, myVote: v === 1 || v === -1 ? v : 0 };
            });
        },

        // ── 管理员（每个请求都带口令，服务端每次核对；口令不对一律 code 'denied'）──
        async adminCheck(pass) {
            const bad = badPass(pass); if (bad) return bad;
            return unwrap(await rpc('feedback_admin_check', { p_pass: pass }, { read: true, secret: pass }), () => ({ ok: true }));
        },
        /** 会话列表 → {ok, threads}（最近活动的在前） */
        async adminThreads(pass) {
            const bad = badPass(pass); if (bad) return bad;
            return unwrap(await rpc('feedback_admin_threads', { p_pass: pass }, { read: true, secret: pass }), j => ({ ok: true, threads: normalizeThreads(j.threads) }));
        },
        /** 一个会话的全部消息 → {ok, messages} */
        async adminThread(pass, thread) {
            const bad = badPass(pass); if (bad) return bad;
            if (!THREAD_RE.test(String(thread))) return { ok: false, code: 'bad_thread', error: errorText('bad_thread') };
            return unwrap(await rpc('feedback_admin_thread', { p_pass: pass, p_thread: thread }, { read: true, secret: pass }), j => ({ ok: true, messages: normalizeMessages(j.messages) }));
        },
        /** 回复某个访客（attach 可选）→ {ok, message} */
        async adminReply(pass, thread, content, attach = null) {
            const bp = badPass(pass); if (bp) return bp;
            const { body, bad } = messageBody({ p_pass: pass, p_thread: thread }, content, attach);
            if (bad) return bad;
            if (!THREAD_RE.test(String(thread))) return { ok: false, code: 'bad_thread', error: errorText('bad_thread') };
            const r = unwrap(await rpc('feedback_admin_reply', body, { secret: pass }), oneMessage);
            return attach == null ? r : noAttach(r);
        },
        /** 取任何一条消息的附件正文 → {ok, attach: {name, text}} */
        async adminAttach(pass, messageId) {
            const bad = badPass(pass); if (bad) return bad;
            if (!posId(messageId)) return { ok: false, code: 'not_found', error: errorText('not_found') };
            return noAttach(unwrap(await rpc('feedback_admin_attach', { p_pass: pass, p_message_id: Number(messageId) }, { read: true, secret: pass }), oneAttach));
        },
        /** 所有公告，带票数 → {ok, posts} */
        async adminPosts(pass) {
            const bad = badPass(pass); if (bad) return bad;
            return unwrap(await rpc('feedback_admin_posts', { p_pass: pass }, { read: true, secret: pass }), j => ({ ok: true, posts: normalizePosts(j.posts) }));
        },
        /** 发公告（hasVote = 带支持 / 反对）→ {ok, post} */
        async adminPost(pass, content, hasVote) {
            const bad = badPass(pass) ?? refuseContent(content); if (bad) return bad;
            return unwrap(await rpc('feedback_admin_post', { p_pass: pass, p_content: String(content).trim(), p_has_vote: !!hasVote }, { secret: pass }), j => {
                const p = normalizePost(j.post);
                return p ? { ok: true, post: p } : { ok: false, error: errorText() };
            });
        },
        async adminDeletePost(pass, postId) {
            const bad = badPass(pass); if (bad) return bad;
            return unwrap(await rpc('feedback_admin_delete_post', { p_pass: pass, p_post_id: Number(postId) }, { secret: pass }), () => ({ ok: true }));
        },
        async adminDeleteMessage(pass, messageId) {
            const bad = badPass(pass); if (bad) return bad;
            return unwrap(await rpc('feedback_admin_delete_message', { p_pass: pass, p_message_id: Number(messageId) }, { secret: pass }), () => ({ ok: true }));
        },
    };
}

/** 页面用的那一份（全局 fetch）；feedbackTimeouts 空 = 默认值，浏览器测试把它调小 */
export const feedbackTimeouts = {};
export const feedbackApi = makeFeedbackApi(null, feedbackTimeouts);
