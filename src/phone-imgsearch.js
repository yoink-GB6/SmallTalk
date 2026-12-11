// 「图片搜索接口」的纯逻辑（2026-11-29；契约 types.js 末尾「图片搜索接口」一节）：用户自己加的、可能带 key 的搜图服务。
// 不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-imgsearch.test.mjs）。存储和发请求在 src/ui/phone/imgsearch-store.js、web-image.js。
//
// 为什么做成「自定义」而不是内置几家：各家免费的图片搜索接口都在收紧（谷歌的已经关了，Pexels 不再发新 key），
// 写死哪一家都可能过几个月就不能用。所以让用户自己填「请求地址模板 + key 放哪 + 结果里图片地址在哪」，碰到哪家还开着就填哪家。
//
// 这个文件管：校验一条配置（validateProvider）、读入容错（normalizeProviders）、给界面看的公开版（publicProvider，不含 key）、
//   拼请求（buildRequest：只发给保存时那个主机）、按路径从结果里取图片地址（pickImageUrl）、抹掉 key 的文字（redactKey）、
//   整体备份里的形状（imgSearchForBackup / cleanBackupImgSearch / planImgSearchImport）。
//
// key 的规矩（和模型接口的 key 一样，CLAUDE.md「key 的规矩」）：
//   - key 只在 buildRequest 里拼进这一次请求（地址的 {key} 或请求头），只发给保存时记下的那个主机（host）；拼完再核对一次主机名。
//   - publicProvider 不含 key（只有 hasKey）；报错文字里不出现 key，也不出现带 key 的完整地址（只说主机名）。
//   - 结果里取到的图片地址里要是含着 key（原样或编码后），当没取到：那个地址会写进聊天记录、进明文备份。

import { isPublicHttpsUrl, isPrivateHost } from './phone-web.js';

const isStr = v => typeof v === 'string';
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** IndexedDB 里存这组配置的键（{version: 1, list: ImgSearchProvider[]}）。故意不以 'phone' 开头：整体备份按键名白名单读存储，不会顺手把它（含 key）原样带走 */
export const IMGSEARCH_KEY = 'imgsearch';
/** 最多加几条 */
export const MAX_PROVIDERS = 20;
/** 每个接口一次请求的超时（用户定的 10 秒） */
export const IMGSEARCH_TIMEOUT_MS = 10000;
/** 一次搜图里最多试几个自定义接口（用户定的 2：免得一张图拖很久） */
export const IMGSEARCH_MAX_PER_SEARCH = 2;
/** 「测试」按钮用的关键词 */
export const TEST_QUERY = 'cat';

/** key 放哪：不用 / 地址里的 {key} / 请求头 Authorization / 自定义请求头 */
export const KEY_IN = Object.freeze(['none', 'url', 'header', 'customHeader']);

export const LIMITS = Object.freeze({ name: 40, url: 2000, apiKey: 500, keyPrefix: 30, headerName: 64, path: 200, pathSegments: 12, note: 60 });

/** 「从模板填」：只是把表单预填好（凭记忆写的，没注册验证过——界面上写明「没验证过，填了点测试」）。不放谷歌（已关）、Pexels（不发新 key） */
export const IMGSEARCH_TEMPLATES = Object.freeze([
    Object.freeze({ id: 'pixabay', name: 'Pixabay', url: 'https://pixabay.com/api/?key={key}&q={q}&image_type=photo&per_page=5', keyIn: 'url', path: 'hits.*.webformatURL', note: '好看的摄影图和插画：风景、食物、动物、物品' }),
    Object.freeze({ id: 'unsplash', name: 'Unsplash', url: 'https://api.unsplash.com/search/photos?query={q}&per_page=5', keyIn: 'header', keyPrefix: 'Client-ID ', path: 'results.*.urls.small', note: '高质量摄影图：风景、城市、氛围照；关键词用英文' }),
]);

// 浏览器不让页面设的请求头（设了也会被丢掉或报错），以及会改变请求语义的；自定义请求头名不许是这些
const FORBIDDEN_HEADERS = new Set(['accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method', 'connection', 'content-length',
    'cookie', 'cookie2', 'date', 'dnt', 'expect', 'host', 'keep-alive', 'origin', 'referer', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'via', 'content-type']);
const HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
// key 和前缀要能放进请求头 / 地址：只收可打印的 ASCII（key 不许有空格，前缀可以有，比如「Bearer 」）
const KEY_RE = /^[\x21-\x7e]+$/;
const PREFIX_RE = /^[\x20-\x7e]*$/;
const PATH_SEG_RE = /^(\*|\d{1,4}|[A-Za-z_$][\w$-]{0,63})$/;

/**
 * 解析「结果里图片地址的位置」：点分的路径。语法（界面输入框下面给例子）：
 *   - 名字：取对象的这个字段（hits、urls、webformatURL）；
 *   - 数字：取数组的第几个（从 0 数）；
 *   - *：数组里每一个都试，取第一个取得到合格地址的；
 *   - 当前是数组、下一段却是名字（省略了下标）：当成「*.名字」——hits.webformatURL = hits.*.webformatURL。
 * @returns {string[]|null}  段的列表；语法不对 = null
 */
export function parsePath(path) {
    if (!isStr(path)) return null;
    const t = path.trim();
    if (!t || t.length > LIMITS.path) return null;
    const segs = t.split('.');
    if (segs.length > LIMITS.pathSegments || !segs.every(s => PATH_SEG_RE.test(s))) return null;
    if (segs.some(s => s === '__proto__' || s === 'constructor' || s === 'prototype')) return null;
    return segs;
}

/** 文字里出现了这个 key 吗（原样 / encodeURIComponent 之后 / JSON 转义之后）。key 太短（< 4）不搜：没有区分度 */
function containsSecret(text, key) {
    if (!isStr(text) || !isStr(key) || key.length < 4) return false;
    return text.includes(key) || text.includes(encodeURIComponent(key)) || text.includes(JSON.stringify(key).slice(1, -1));
}

/**
 * 按路径从结果（已经 JSON.parse 过）里取一张图片地址。只收 https 的公网地址（isPublicHttpsUrl），而且地址里不能含着 key。
 * 数组每层最多看前 50 个。
 * @param {any} json
 * @param {string} path
 * @param {{secret?: string}} [o]  secret：这条接口的 key（取到的地址里有它就不要）
 * @returns {string|null}
 */
export function pickImageUrl(json, path, { secret = '' } = {}) {
    const segs = parsePath(path);
    if (!segs) return null;
    const ok = v => isStr(v) && isPublicHttpsUrl(v) && !containsSecret(v, secret);
    const walk = (cur, i, depth) => {
        if (depth > 40) return null;
        if (i === segs.length) return ok(cur) ? cur : null;
        const s = segs[i];
        if (Array.isArray(cur)) {
            if (/^\d+$/.test(s)) return walk(cur[Number(s)], i + 1, depth + 1);
            // * 或者省略了下标：每个都试
            const next = s === '*' ? i + 1 : i;
            for (const x of cur.slice(0, 50)) { const r = walk(x, next, depth + 1); if (r) return r; }
            return null;
        }
        if (!isObj(cur) || s === '*') return null;
        return Object.hasOwn(cur, s) ? walk(cur[s], i + 1, depth + 1) : null;
    };
    return walk(json, 0, 0);
}

/** 把文字里的 key（原样 / 编码后 / JSON 转义后）换成「***」。报错、提示里万一要带上游的话，先过它 */
export function redactKey(text, key) {
    let t = String(text ?? '');
    if (!isStr(key) || !key) return t;
    for (const form of new Set([key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)])) if (form) t = t.split(form).join('***');
    return t;
}

const PLACEHOLDERS = /\{([A-Za-z]+)\}/g;
const clip = (s, n) => Array.from(String(s ?? '')).slice(0, n).join('');
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * 地址模板 → 保存时要记下的主机名；模板不合格返回 {error}。规则：
 *   - 必须 https://，不带用户名密码，主机名是公网的（不是本机 / 内网 / 没有点的名字）；
 *   - 必须有 {q}；{key} 只在「key 放在地址里」时有、而且必须有；别的 {xxx} 当写错了；
 *   - 占位符只能出现在主机名之后（路径或参数里）：放在主机名里的话关键词 / key 就能决定请求发到哪去。
 */
export function templateHost(url, keyIn) {
    if (!isStr(url)) return { error: '请填请求地址' };
    const t = url.trim();
    if (!t) return { error: '请填请求地址' };
    if (t.length > LIMITS.url) return { error: `请求地址太长了（最多 ${LIMITS.url} 个字）` };
    if (!/^https:\/\//i.test(t)) return { error: '请求地址必须以 https:// 开头' };
    const names = [...t.matchAll(PLACEHOLDERS)].map(m => m[1]);
    const bad = names.filter(n => n !== 'q' && n !== 'key');
    if (bad.length) return { error: `地址里只认 {q} 和 {key}，不认识 {${bad[0]}}` };
    if (!names.includes('q')) return { error: '地址里要有 {q}（代表关键词）' };
    if (keyIn === 'url' && !names.includes('key')) return { error: '选了「key 放在地址里」，地址里要有 {key}' };
    if (keyIn !== 'url' && names.includes('key')) return { error: '地址里有 {key}，但「key 放哪」没选「放在地址里的 {key}」' };
    const rest = t.slice('https://'.length);
    const hostEnd = rest.search(/[/?#]/);
    const authority = hostEnd < 0 ? rest : rest.slice(0, hostEnd);
    if (authority.includes('{')) return { error: '{q} 和 {key} 只能放在网址的路径或参数里，不能放在域名里' };
    let u;
    try { u = new URL(t.replace(/\{q\}/g, 'cat').replace(/\{key\}/g, 'KEY')); } catch { return { error: '请求地址不是一个合法的网址' }; }
    if (u.protocol !== 'https:') return { error: '请求地址必须以 https:// 开头' };
    if (u.username || u.password) return { error: '请求地址里不能带用户名或密码' };
    if (!u.hostname || isPrivateHost(u.hostname)) return { error: '请求地址必须是公网上的网站（不能是本机、内网地址或没有点的名字）' };
    return { host: u.hostname.toLowerCase(), url: t };
}

/**
 * 校验一条配置（界面上的表单 → 要存的那条）。key 的去留由调用方（imgsearch-store.js）决定，这里只校验格式。
 * @param {Object} d   {name, url, keyIn, keyPrefix?, headerName?, path, note?, apiKey?, off?}
 * @param {{needKey?: boolean}} [o]  needKey：key 放哪不是「不用」时要不要求一定有 key（保存时不要求——可以先存后填；测试时要求）
 * @returns {{ok: true, provider: Object} | {ok: false, error: string}}  provider 不含 id
 */
export function validateProvider(d, { needKey = false } = {}) {
    if (!isObj(d)) return { ok: false, error: '配置不对' };
    const keyIn = KEY_IN.includes(d.keyIn) ? d.keyIn : null;
    if (!keyIn) return { ok: false, error: '请选 key 放哪' };
    const th = templateHost(d.url, keyIn);
    if (th.error) return { ok: false, error: th.error };
    const out = { name: clip(oneLine(d.name), LIMITS.name) || th.host, url: th.url, host: th.host, keyIn };
    if (keyIn === 'header' || keyIn === 'customHeader') {
        const pre = isStr(d.keyPrefix) ? d.keyPrefix : '';
        if (pre.length > LIMITS.keyPrefix || !PREFIX_RE.test(pre)) return { ok: false, error: `前缀只能是英文字母、数字和符号（最多 ${LIMITS.keyPrefix} 个），比如「Bearer 」「Client-ID 」` };
        if (pre) out.keyPrefix = pre;
    }
    if (keyIn === 'customHeader') {
        const hn = isStr(d.headerName) ? d.headerName.trim() : '';
        if (!hn || hn.length > LIMITS.headerName || !HEADER_NAME_RE.test(hn)) return { ok: false, error: '请求头名只能是英文字母、数字和 -，比如 X-Api-Key' };
        if (FORBIDDEN_HEADERS.has(hn.toLowerCase()) || /^(proxy-|sec-)/i.test(hn)) return { ok: false, error: `浏览器不让网页设「${hn}」这个请求头，换一个名字` };
        out.headerName = hn;
    }
    if (!parsePath(d.path)) return { ok: false, error: '「图片地址的位置」格式不对：用点隔开，比如 hits.*.webformatURL' };
    out.path = d.path.trim();
    if (keyIn !== 'none' && isStr(d.apiKey) && d.apiKey.trim()) {
        const k = d.apiKey.trim();
        if (k.length > LIMITS.apiKey || !KEY_RE.test(k)) return { ok: false, error: `key 只能是英文字母、数字和符号，不能有空格（最多 ${LIMITS.apiKey} 个）` };
        out.apiKey = k;
    }
    if (needKey && keyIn !== 'none' && !out.apiKey) return { ok: false, error: '还没填 key' };
    // 「擅长什么」（2026-11-30）：一行字，给角色挑来源用（规则里「名字：擅长什么」那一行）。可选，空 = 不写字段
    const note = clip(oneLine(d.note), LIMITS.note).trim();
    if (note) out.note = note;
    if (d.off === true) out.off = true;
    return { ok: true, provider: out };
}

/**
 * 存储里的列表 → 干净的列表（读入容错）：不是数组 = []；每条重新校验，不合格的丢掉；id 缺 / 重复补新的；host 按模板重算
 * （手改的存储把 host 改成别处也没用：发请求时核对的是这里重算出来的）；最多 MAX_PROVIDERS 条。保留 apiKey。
 * @param {any} raw   存储里的值（{version: 1, list}）或直接是数组
 * @returns {Object[]}
 */
export function normalizeProviders(raw) {
    const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.list) ? raw.list : [];
    const out = [], ids = new Set();
    list.forEach((p, i) => {
        if (out.length >= MAX_PROVIDERS || !isObj(p)) return;
        const v = validateProvider(p);
        if (!v.ok) return;
        let id = isStr(p.id) && /^[\w-]{1,64}$/.test(p.id) && !ids.has(p.id) ? p.id : `s-${i}`;
        let n = 2; while (ids.has(id)) id = `s-${i}-${n++}`;
        ids.add(id);
        out.push({ id, ...v.provider });
    });
    return out;
}

/** 给界面看的一条：没有 apiKey，只有 hasKey（新对象，不和存储那份共享） */
export function publicProvider(p) {
    const { apiKey, ...rest } = p;
    return { ...rest, hasKey: isStr(apiKey) && apiKey !== '' };
}

/**
 * 拼一次请求：关键词 encodeURIComponent 后换掉 {q}，key 换掉 {key} 或放进请求头。拼完【再核对一次】主机名和保存时记下的一样、还是 https、不带用户名密码。
 * @param {Object} p   规范化过的一条（含 apiKey）
 * @param {string} q
 * @returns {{url: string, headers: Record<string, string>} | {error: string}}  error 是给人看的、不含 key 的原因
 */
export function buildRequest(p, q) {
    if (!isObj(p) || !isStr(p.url) || !isStr(p.host)) return { error: '这条配置不对' };
    const needKey = p.keyIn !== 'none';
    const key = isStr(p.apiKey) ? p.apiKey : '';
    if (needKey && !key) return { error: '还没填 key' };
    let url = p.url.replace(/\{q\}/g, encodeURIComponent(String(q ?? '')));
    if (p.keyIn === 'url') url = url.replace(/\{key\}/g, encodeURIComponent(key));
    let u;
    try { u = new URL(url); } catch { return { error: '拼出来的地址不对' }; }
    if (u.protocol !== 'https:' || u.username || u.password || u.hostname.toLowerCase() !== p.host) return { error: '拼出来的地址和保存时的网站对不上，没有发' };
    const headers = {};
    if (p.keyIn === 'header') headers.Authorization = (p.keyPrefix ?? '') + key;
    if (p.keyIn === 'customHeader') headers[p.headerName] = (p.keyPrefix ?? '') + key;
    return { url: u.href, headers };
}

/** 一次请求的失败 → 一句人话（不含 key、不含完整地址，只说主机名）。kind 见 ui/phone/web-image.js fetchProvider */
export function failText(kind, { status, host } = {}) {
    const at = host ? `（${host}）` : '';
    switch (kind) {
        case 'http': return `服务${at}返回了 HTTP ${status}${status === 401 || status === 403 ? '：多半是 key 不对或没有权限' : status === 429 ? '：请求太频繁或额度用完了' : ''}`;
        case 'network': return `请求没成功${at}：可能是这个服务不允许网页直接访问（跨域被浏览器拦了），也可能是网络不通`;
        case 'redirect': return `服务${at}要求跳转到别的地址：为了不把 key 带到别处，没有跟过去`;
        case 'timeout': return `服务${at}等了 ${IMGSEARCH_TIMEOUT_MS / 1000} 秒没回应`;
        case 'json': return `服务${at}返回的不是 JSON`;
        case 'path': return '结果里按「图片地址的位置」取不到 https 的公网图片地址（看看位置写对没有）';
        case 'aborted': return '停止了';
        default: return `请求没成功${at}`;
    }
}

// ═══════════════════════════ 整体备份 ═══════════════════════════
//
// 备份对象顶层的 imgSearch: [{name, url, keyIn, keyPrefix?, headerName?, path, note?, apiKey?}]（没有 id、host、off：id 和 host 本机重算，开关是「当前选择」）。
// 跟着「接口和 key」那一套走（ui/backup.js）：带 key 时整个文件强制加密；明文文件里不出现 apiKey（自检 exportSelfCheck 查名为 apiKey 的字段）；
// 解析时只有从加密容器里解出来的才保留 apiKey（cleanBackupImgSearch 的 allowKeys）。

/** 本机的列表 → 写进备份的形状（withKeys = false 时去掉 apiKey） */
export function imgSearchForBackup(list, { withKeys = true } = {}) {
    return normalizeProviders(list).map(p => {
        const o = { name: p.name, url: p.url, keyIn: p.keyIn, path: p.path };
        if (p.keyPrefix) o.keyPrefix = p.keyPrefix;
        if (p.headerName) o.headerName = p.headerName;
        if (p.note) o.note = p.note;   // 「擅长什么」跟着这条配置进备份（不是 key，明文备份里也带）
        if (withKeys && p.apiKey) o.apiKey = p.apiKey;
        return o;
    });
}

/** 备份里的 imgSearch → 干净的列表（坏项丢掉；allowKeys 为假时去掉 apiKey）。不是数组 = [] */
export function cleanBackupImgSearch(raw, { allowKeys = false } = {}) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const x of raw) {
        if (out.length >= MAX_PROVIDERS || !isObj(x)) continue;
        const { off: _o, ...rest } = x;
        const v = validateProvider(allowKeys ? rest : { ...rest, apiKey: undefined });
        if (!v.ok) continue;
        const { host: _h, ...p } = v.provider;
        out.push(p);
    }
    return out;
}

const FROM_BACKUP = '（来自备份）';
/** 判重：同一个地址模板 + 同一个 key 放法 + 同一个请求头 + 同一个位置 = 同一条（名字、开关、key、「擅长什么」不看） */
export const sameShape = (a, b) => a.url === b.url && a.keyIn === b.keyIn && (a.headerName ?? '') === (b.headerName ?? '') && (a.keyPrefix ?? '') === (b.keyPrefix ?? '') && a.path === b.path;

/**
 * 恢复：备份里的各条怎么并进本机（纯函数）。和模型接口一样是「内容，并集」：
 *   - 本机有同样的一条（sameShape）：名字、开关不动；本机没 key 而备份有 → 补上（fill），否则跳过；
 *   - 本机没有：新加（新 id，【开关关着】：当前选择不从备份拿，恢复后要用户自己去打开；名字撞了加「（来自备份）」）；
 *   - 加满 MAX_PROVIDERS 条后剩下的丢掉（dropped）。
 * @param {any} items     备份里的 imgSearch（parseBackup 已清洗，是否带 key 已经在那里决定）
 * @param {Object[]} mine  本机现有的（规范化过、含 key）
 * @param {{newId: () => string}} deps
 * @returns {{list: Object[], added: number, filled: number, skipped: number, dropped: number, changed: boolean}}
 */
export function planImgSearchImport(items, mine, { newId }) {
    const list = normalizeProviders(mine).map(p => ({ ...p }));
    const names = new Set(list.map(p => p.name));
    let added = 0, filled = 0, skipped = 0, dropped = 0;
    for (const c of cleanBackupImgSearch(items, { allowKeys: true })) {
        const same = list.find(p => sameShape(p, c));
        if (same) {
            if (c.apiKey && !same.apiKey) { same.apiKey = c.apiKey; filled++; } else skipped++;
            continue;
        }
        if (list.length >= MAX_PROVIDERS) { dropped++; continue; }
        let name = c.name;
        for (let i = 1; names.has(name); i++) name = clip(c.name, LIMITS.name - FROM_BACKUP.length - 3) + FROM_BACKUP + (i > 1 ? ` ${i}` : '');
        names.add(name);
        const v = validateProvider({ ...c, name, off: true });
        if (!v.ok) { dropped++; continue; }
        list.push({ id: newId(), ...v.provider });
        added++;
    }
    return { list, added, filled, skipped, dropped, changed: added > 0 || filled > 0 };
}

/** 恢复结果里的一句话（不含 key） */
export function imgSearchSummaryText({ added, filled, skipped, dropped, failed }) {
    if (failed) return `图片搜索接口没恢复成：${failed}`;
    const bits = [];
    if (added) bits.push(`新加了 ${added} 个（都先关着，到 Chat →「Me」→「接口」里打开）`);
    if (filled) bits.push(`给 ${filled} 个补上了 key`);
    if (skipped) bits.push(`${skipped} 个本机已经有了`);
    if (dropped) bits.push(`${dropped} 个没加（已经满 ${MAX_PROVIDERS} 个了）`);
    return bits.length ? `图片搜索接口：${bits.join('，')}` : '';
}
