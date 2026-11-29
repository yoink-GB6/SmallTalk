// 手机聊天里「对外取网上东西」的纯逻辑（2026-11-29；契约 types.js「手机第一步」末尾的「角色搜图」「发网址」两节）。
// 不碰 DOM / 网络，Node 里可测（test/phone-web.test.mjs）。真的发请求的两个小模块在 src/ui/phone/web-image.js、web-page.js。
//
// 两件事都是「页面直接向第三方请求」，不经本地服务端、不带 key / cookie / referrer：
//   A. 角色搜图：角色在回复里单独写一行 [图片:关键词] → 拿关键词去维基共享资源（Commons）搜一张图，显示成图片气泡。
//   B. 发网址：用户消息里有网址 → 发请求那一刻把网页正文抓成文字，附在这一次请求里（只看一次）。
// 这个文件管：认 [图片:…] 行、从 Commons 的返回里挑图、校验气泡里记的地址、认网址、网页正文的清理 / 截断、拼进提示的文字块。
// 无 import：phone-data.js 要用这里的 cleanWebImg，反过来 import 会成环。

const isStr = v => typeof v === 'string';
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// ═══════════════════════════ A. 角色搜图 ═══════════════════════════

/** 关键词最长多少字（模型有时会把一整句话塞进来，当查询词没意义） */
export const WEB_IMAGE_KEYWORD_MAX = 80;

/** 一次回复里最多真的去搜几张（再多的行也只当没找到：别让一次回复变成一串外网请求） */
export const WEB_IMAGE_MAX_PER_REPLY = 3;

/**
 * 气泡里记下的图片地址只认这几个开头（读入时校验，防止手改的备份 / 聊天文件让页面去加载别的地方）：
 *   upload.wikimedia.org = 原图；thumb.wikimedia.org = Commons 的 API 给的缩略图地址（2026-11-29 curl 实测：thumburl 在这个域名下）；
 *   commons.wikimedia.org = 文件页（署名链接）。
 */
export const WIKI_IMAGE_PREFIXES = Object.freeze(['https://upload.wikimedia.org/', 'https://thumb.wikimedia.org/']);
export const WIKI_PAGE_PREFIX = 'https://commons.wikimedia.org/';
const startsWithAny = (s, list) => isStr(s) && list.some(p => s.startsWith(p));
export const isWikiImageUrl = u => startsWithAny(u, WIKI_IMAGE_PREFIXES);
export const isWikiPageUrl = u => isStr(u) && u.startsWith(WIKI_PAGE_PREFIX);

/** 整行恰好是 [图片:关键词]（半角 / 全角冒号都认）。注意「[图片]」（没有冒号）是用户发的图片气泡的原文，不匹配 */
const WEB_IMAGE_LINE = /^\[图片[:：]\s*([^\]\n]+?)\s*\]$/;

/** 一行（已经 cleanLine 过）是不是 [图片:关键词]：是 → 关键词（去首尾空白、压缩连续空白、截到上限），不是 / 关键词是空的 → null */
export function parseWebImageLine(line) {
    const m = WEB_IMAGE_LINE.exec(String(line ?? '').trim());
    if (!m) return null;
    const q = Array.from(m[1].replace(/\s+/g, ' ').trim()).slice(0, WEB_IMAGE_KEYWORD_MAX).join('');
    return q || null;
}

/** 气泡的原文：规范的「[图片:关键词]」（也是发给模型的历史里的样子） */
export const webImageToken = q => `[图片:${q}]`;

/** 搜不到 / 出错 / 超时 / 地址失效时气泡显示的一句话 */
export const webImageMissText = q => `（想给你看一张“${q}”的图，没找到）`;

/** 「来源」那行小字（看大图层里） */
export const WEB_IMAGE_SOURCE_NOTE = '来源：维基共享资源';

/**
 * 开关开着时，发送那一刻拼进提示的规则（放在系统提示里「怎么回」之后：每次一样的字、一样的位置，不破坏接口的前缀缓存）。
 * 不写进聊天预设正文：用户可能改过预设，开关又是单独的；关掉开关就整段不拼。
 */
export const WEB_IMAGE_RULE = '想给对方看一张网上的图片时（风景、食物、动物、物品之类），单独写一行 [图片:关键词]，关键词用简短的英文或中文名词，比如 [图片:Kyoto]、[图片:柴犬]。'
    + '只在确实想分享图片时才这样，不要每次都发，一次回复最多一张；这一行里不要写别的字。';

/** Commons 搜图的请求地址。参数照 2026-11-29 curl 实测：generator=search 在文件命名空间(6)里搜，imageinfo 给缩略图（宽 640）和 mime */
export function commonsSearchUrl(q) {
    const p = new URLSearchParams({
        action: 'query', generator: 'search', gsrnamespace: '6', gsrsearch: q, gsrlimit: '8',
        prop: 'imageinfo', iiprop: 'url|mime', iiurlwidth: '640', format: 'json', formatversion: '2', origin: '*',
    });
    return `https://commons.wikimedia.org/w/api.php?${p}`;
}

const BITMAP_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/**
 * 从 Commons 的返回里挑一张图：只要位图（jpeg / png / webp / gif；svg、pdf、音视频都不要），按搜索相关度（index）排，取第一张地址都合格的。
 * 兼容 formatversion=2（pages 是数组）和旧的（pages 是以 id 为键的对象）。没有合格的 = null。
 * @returns {{thumb: string, full?: string, page?: string, title?: string}|null}
 */
export function pickWebImage(json) {
    const raw = json?.query?.pages;
    const pages = Array.isArray(raw) ? raw : isObj(raw) ? Object.values(raw) : [];
    const sorted = pages.filter(isObj).sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
    for (const pg of sorted) {
        const ii = Array.isArray(pg.imageinfo) ? pg.imageinfo[0] : null;
        if (!isObj(ii) || !BITMAP_MIMES.has(ii.mime)) continue;
        const thumb = isWikiImageUrl(ii.thumburl) ? ii.thumburl : isWikiImageUrl(ii.url) ? ii.url : null;
        if (!thumb) continue;
        const out = { thumb };
        if (isWikiImageUrl(ii.url)) out.full = ii.url;
        if (isWikiPageUrl(ii.descriptionurl)) out.page = ii.descriptionurl;
        if (isStr(pg.title)) out.title = pg.title.replace(/^File:/i, '').replace(/\.[A-Za-z0-9]{2,5}$/, '').slice(0, 200);
        return out;
    }
    return null;
}

/**
 * 气泡上 webimg 字段的读入容错（phone-data.js normalizeMessages 调它）。
 *   不是对象 / 没有关键词 → null（字段丢掉，气泡就是普通文字）；
 *   缩略图地址不合格（不是上面三个域名开头）→ 只剩 {q}（= 「没找到」，显示成那句话，不出坏图）；
 *   full / page 各自不合格就丢掉那一项。不认识的字段丢掉。
 * @returns {{q: string, thumb?: string, full?: string, page?: string, title?: string}|null}
 */
export function cleanWebImg(v) {
    if (!isObj(v) || !isStr(v.q)) return null;
    const q = Array.from(v.q.replace(/\s+/g, ' ').trim()).slice(0, WEB_IMAGE_KEYWORD_MAX).join('');
    if (!q) return null;
    if (!isWikiImageUrl(v.thumb)) return { q };
    const out = { q, thumb: v.thumb };
    if (isWikiImageUrl(v.full)) out.full = v.full;
    if (isWikiPageUrl(v.page)) out.page = v.page;
    if (isStr(v.title) && v.title.trim()) out.title = v.title.trim().slice(0, 200);
    return out;
}

