// 「新增样式」窗口（主题试穿，2026-12-21）的纯函数：从模型的回复里分出主题 JSON 和聊天文字、拼多轮对话的那次请求。
// 不碰 DOM、不碰存储、不导入任何 ui 模块，单元测试直接跑（test/theme-tryon-format.test.mjs）。界面在 src/ui/theme-tryon.js，契约见 src/types.js「补记：主题试穿」。
import { scanCss, IMG_NAME_RE, DATA_URL_RE, LIMITS } from './theme-pack.js';   // 纯模块
//
// 聊天和代码怎么分（和 themes/theme-ai-prompt.md 开头的输出要求是同一个约定）：模型把完整的主题 JSON 放在一个 ```json 代码块里，代码块外面是写给用户看的话。
// llm.js complete 只收 (system, prompt) 一问一答，不收多条消息，所以多轮对话拼进 prompt（buildTryOnRequest 定格式）。

/** 回复最长认多少字：再长就不去找 JSON 了（格式文件让模型别内嵌图片，正常的主题 JSON 只有几万字） */
export const TRYON_TEXT_MAX = 2_000_000;
/**
 * 「生成」那次请求的输出上限（max_tokens，只对 OpenAI 兼容接口生效；命令行类接口不认这个参数）。
 * 一套不带图的主题 JSON 实测几千 token；8192 是常见模型的输出上限（DeepSeek 等超过就直接报错），所以取它，不往上加。
 */
export const TRYON_MAX_TOKENS = 8192;
/** 「生成」那次请求的总时长上限：到点中止、当失败（几千 token 的慢模型要两三分钟，留够余量） */
export const TRYON_TIMEOUT_MS = 5 * 60 * 1000;
/** 发回去的历史：最多最近这么多轮（一问一答算一轮）、总字数上限（超了丢最早的）、单条上限（太长的截掉后半） */
export const HISTORY_TURNS = 12;
export const HISTORY_CHARS = 20_000;
export const HISTORY_ITEM_CHARS = 4_000;
/** 没附带格式文件时的 system：只说清"代码块放 JSON、外面写话"、占位别动，不带格式说明 */
export const SHORT_SYSTEM = '你在帮用户修改一个 Juttu 主题文件。每次都把完整的主题 JSON 放在一个 ```json 代码块里（给完整文件，不给片段或差异）；代码块外面用一两句话告诉用户改了什么。images / preview 里形如「<图片 名字，省略>」的占位不要改动，原样照抄；样式里可以用 url(\'img:名字\') 引用 images 里已有的键。用户可能附参考图，参考它的配色和气质；你不能把图片本身放进主题，除非文件的 images 里已经有对应的键。';
// ───────── 参考图 / 主题里的图（「新增样式」窗口的「＋」菜单）─────────
/** 参考图最多几张（只给模型看一次，不进主题文件） */
export const REF_MAX = 3;
/** 参考图缩到长边多少像素再编码（控制花费：看图按图的像素计费，1024 足够看配色和气质） */
export const REF_LONG_SIDE = 1024;
/** 放进主题文件的位图缩到长边多少像素再编码成 webp（gif / svg 不转码） */
export const THEME_IMG_LONG_SIDE = 2048;
/** 选进来的原图上限：文件大小、像素数（再大的不收：解码本身就可能把手机内存撑爆） */
export const SRC_MAX_BYTES = 25 * 1024 * 1024;
export const SRC_MAX_PIXELS = 40_000_000;
/** 放进主题文件的单张图（编码后的 data URL 字数）上限；gif / svg 不转码，也按它卡。整个文件的上限照 theme-pack.js LIMITS.fileBytes，张数照 LIMITS.images */
export const THEME_IMG_MAX_CHARS = 3 * 1024 * 1024;

/**
 * 文件名 → images 表里的键名：去掉扩展名，不合规的字符换成 -，开头不是字母数字下划线的去掉，最长 40；空了或撞名 → img1、img2…
 * @param {string} fileName
 * @param {Iterable<string>} taken  已有的键
 */
export function imageKeyFor(fileName, taken) {
    const have = new Set(taken);
    const stem = String(fileName ?? '').slice(0, 200).replace(/\.[A-Za-z0-9]{1,5}$/, '');
    let k = stem.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9_]+/, '').slice(0, 40).replace(/[.-]+$/, '');
    if (k && IMG_NAME_RE.test(k) && !have.has(k)) return k;
    for (let n = 1; n < 100000; n++) if (!have.has(`img${n}`)) return `img${n}`;
    return `img${Date.now()}`;
}

/**
 * 往主题文件文字的 images 表里加一张图。不是 JSON 对象 = {error}；张数 / 单张 / 整个文件超限 = {error}（给人看的原因）。
 * @param {string} jsonText
 * @param {string} key       已经按 imageKeyFor 起好的名字
 * @param {string} dataUrl   data:image/...;base64,...
 * @returns {{ok: true, text: string} | {ok: false, error: string}}
 */
export function addThemeImage(jsonText, key, dataUrl) {
    let obj;
    try { obj = JSON.parse(String(jsonText ?? '')); } catch { return { ok: false, error: '代码框里不是合法的 JSON，先把代码修好再加图片' }; }
    if (!isPlainObj(obj)) return { ok: false, error: '代码框里不是一个主题文件（JSON 对象），先把代码修好再加图片' };
    if (!IMG_NAME_RE.test(String(key))) return { ok: false, error: `图片的名字不合规矩：${String(key).slice(0, 40)}` };
    if (typeof dataUrl !== 'string' || !/^data:image\//.test(dataUrl) || !DATA_URL_RE.test(dataUrl)) return { ok: false, error: '不是能用的图片数据（只收 png / jpeg / webp / gif / svg）' };
    if (dataUrl.length > THEME_IMG_MAX_CHARS) return { ok: false, error: `这张图太大了（编码后 ${Math.round(dataUrl.length / 1024)} KB，单张最多 ${THEME_IMG_MAX_CHARS / 1024 / 1024} MB）` };
    if (obj.images !== undefined && !isPlainObj(obj.images)) return { ok: false, error: '主题文件里的 images 不是对象，先把代码修好再加图片' };
    const images = { ...(obj.images ?? {}) };
    if (!Object.hasOwn(images, key) && Object.keys(images).length >= LIMITS.images) return { ok: false, error: `图太多了（一个主题最多 ${LIMITS.images} 张）` };
    images[key] = dataUrl;
    obj.images = images;
    const text = JSON.stringify(obj, null, 2);
    if (text.length > LIMITS.fileBytes) return { ok: false, error: `加上这张图后主题文件太大了（最多 ${LIMITS.fileBytes / 1024 / 1024} MB）` };
    return { ok: true, text };
}

/**
 * 从主题文件文字里删一张图：images 里去掉这个键，css / cssOuter 里 url("img:这个键") 换成 none（theme-pack.js scanCss，和清洗同一个扫描），
 * decoPick 里用它的项去掉。不是 JSON 对象 / 样式扫不过（括号不配对之类）= {error}。
 * @returns {{ok: true, text: string} | {ok: false, error: string}}
 */
export function removeThemeImage(jsonText, key) {
    let obj;
    try { obj = JSON.parse(String(jsonText ?? '')); } catch { return { ok: false, error: '代码框里不是合法的 JSON，先把代码修好' }; }
    if (!isPlainObj(obj)) return { ok: false, error: '代码框里不是一个主题文件' };
    const ref = 'img:' + key;
    for (const f of ['css', 'cssOuter']) {
        if (typeof obj[f] !== 'string') continue;
        const r = scanCss(obj[f], v => (String(v).trim() === ref ? null : v));
        if (!r.ok) return { ok: false, error: `样式改不了：${r.error}` };
        obj[f] = r.text;
    }
    if (isPlainObj(obj.images)) delete obj.images[key];
    if (isPlainObj(obj.decoPick) && Array.isArray(obj.decoPick.images)) obj.decoPick.images = obj.decoPick.images.filter(p => !(p && p.src === ref));
    return { ok: true, text: JSON.stringify(obj, null, 2) };
}

/**
 * 带参考图的那次请求的消息（llm.js generate 收的 messages，OpenAI 兼容的内容块；和手机「看头像」phone-avatar.js avatarDescMessages 同一种写法）：
 *   [{role: 'system', content: system}, {role: 'user', content: [{type: 'text', text: prompt}, {type: 'image_url', image_url: {url}} …]}]
 * system / prompt 和不带图时 complete(system, prompt) 发的两段一字不差（complete 在上游也是拼成 system + user 两条）。
 * @param {{system: string, prompt: string, images: string[]}} o   images：data URL
 */
export function buildTryOnMessages({ system, prompt, images }) {
    return [
        { role: 'system', content: String(system ?? '') },
        { role: 'user', content: [{ type: 'text', text: String(prompt ?? '') }, ...(images ?? []).map(url => ({ type: 'image_url', image_url: { url } }))] },
    ];
}

/** 主题文件文字里 images 表的 [键, 值]（不是 JSON / 没有 images = []）。给窗口里的图片列表用 */
export function themeImagesOf(jsonText) {
    try {
        const o = JSON.parse(String(jsonText ?? ''));
        return isPlainObj(o) && isPlainObj(o.images) ? Object.entries(o.images).filter(([, v]) => typeof v === 'string') : [];
    } catch { return []; }
}
/** 摘掉图片之后的主题文件还超过这么多字就不发（一次请求几十万字既贵又会超上下文） */
export const ELIDED_MAX = 120_000;
/** 附带格式文件、但通道放不下长 system（Claude Code：命令行参数，服务端限 4000 字）时的 system；格式文件挪进 prompt 开头 */
const INLINE_SYSTEM = '按用户消息里【格式文件】一节的要求，帮用户生成 / 修改一个 Juttu 主题。完整的主题 JSON 放在一个 ```json 代码块里，代码块外面写给用户看的话。';
/** 回复里最多看几段代码块（防一大串 ``` 拖慢；每段都是线性扫一遍） */
const MAX_FENCES = 50;

const tryParse = s => { try { const v = JSON.parse(s); return v !== null && typeof v === 'object' && !Array.isArray(v); } catch { return false; } };
/** 代码块前后两段文字合成聊天文字 */
const joinChat = (a, b) => [String(a).trim(), String(b).trim()].filter(Boolean).join('\n\n');

/**
 * 从 i（必须是 {）起找配对的 }：只认 JSON 的写法（字符串是双引号、里面有反斜杠转义），字符串里的括号不算。线性，一遍扫完。
 * 没配上（到结尾深度还不是 0）= -1。
 */
export function matchBrace(t, i) {
    let depth = 0, inStr = false;
    for (let j = i; j < t.length; j++) {
        const c = t.charCodeAt(j);
        if (inStr) {
            if (c === 92) j++;            // \ 跳过下一个字符
            else if (c === 34) inStr = false;   // "
            continue;
        }
        if (c === 34) inStr = true;
        else if (c === 123) depth++;      // {
        else if (c === 125) { depth--; if (depth === 0) return j; }   // }
    }
    return -1;
}

/**
 * 模型回复（已经去掉开头的思维链）→ 主题 JSON + 聊天文字。取法依次是：
 *   1. 整段本身就是 { … }（去掉首尾空白）→ 聊天文字为空；
 *   2. 代码块围栏 ``` 里、内容以 { 开头的那段（有几段就取第一段能解析的）→ 代码块前后的文字是聊天；
 *   3. 第一个 { 到它配对的 }（字符串里的括号不算）；不能解析的话，再试一次"某一行开头的 {"（前面的说明文字里可能有个零散的 {）→ 括号外的文字是聊天。
 * 只认解析得出一个对象的；都不行 = {ok: false, error, chat: 整段}（给人看的原因；整段都当聊天文字）。全程线性扫描，不用会回溯的正则。
 * @param {string} text
 * @returns {{ok: true, json: string, chat: string} | {ok: false, error: string, chat: string}}
 */
export function extractThemeJson(text) {
    const t = String(text ?? '');
    if (t.length > TRYON_TEXT_MAX) return { ok: false, error: `回复太长了（超过 ${TRYON_TEXT_MAX / 10000} 万字），没去找里面的 JSON`, chat: t.slice(0, 2000) + '…' };
    const whole = t.trim();
    if (!whole) return { ok: false, error: '模型什么都没回', chat: '' };
    if (whole[0] === '{' && whole[whole.length - 1] === '}' && tryParse(whole)) return { ok: true, json: whole, chat: '' };
    let sawCandidate = false;
    // 代码块：``` 成对出现，开头那行 ``` 后面可以跟语言名（json）
    let pos = 0;
    for (let n = 0; n < MAX_FENCES; n++) {
        const open = t.indexOf('```', pos);
        if (open < 0) break;
        const lineEnd = t.indexOf('\n', open + 3);
        if (lineEnd < 0) break;
        const close = t.indexOf('```', lineEnd + 1);
        if (close < 0) break;
        const body = t.slice(lineEnd + 1, close).trim();
        if (body[0] === '{') {
            sawCandidate = true;
            if (tryParse(body)) return { ok: true, json: body, chat: joinChat(t.slice(0, open), t.slice(close + 3)) };
        }
        pos = close + 3;
    }
    // 第一个 {，以及第一个"在行首的 {"
    const starts = [];
    const first = t.indexOf('{');
    if (first >= 0) starts.push(first);
    const lineStart = t.indexOf('\n{');
    if (lineStart >= 0 && lineStart + 1 !== first) starts.push(lineStart + 1);
    for (const s of starts) {
        const e = matchBrace(t, s);
        sawCandidate = true;
        if (e < 0) continue;
        const body = t.slice(s, e + 1);
        if (tryParse(body)) return { ok: true, json: body, chat: joinChat(t.slice(0, s), t.slice(e + 1)) };
    }
    return { ok: false, error: sawCandidate ? '回复里的 JSON 不完整或有写错的地方，解析不了（可能是输出太长被截断了）' : '回复里没有主题代码', chat: whole };
}

// ───────── 发给模型前摘掉图片、回来后补回去 ─────────
// 带图的主题（随包的 Princesse 约 34 万字、señorita 约 58 万字）几乎全是 images / preview 里的 base64，整份拼进 prompt 不行。
// 发之前：images 每个值、preview 每个值换成占位「<图片 名字，省略>」/「<预览图 light，省略>」，原数据留在 kept；其余一字不动（但会重新排版成两格缩进的 JSON）。
// 回来后（取出 JSON 之后、校验和预览之前）：
//   · images 里值仍是占位的 → 按占位里写的名字（找不到再按键名）从 kept 补回；占位指向的图本来就没有 → 这个键去掉；
//   · 模型删掉了某个键 = 真删（不补）；只有整个 images 字段都不见了才整份补回（模型多半是嫌长省掉了，不是想删光所有图——这是有意的取舍）；
//   · 模型新写的不是占位的值原样留着（后面 checkThemeText 会校验）；preview 同理。
// 线性：只有一次 JSON.parse / stringify。
const PH_RE = /^<(图片|预览图) ([^<>\n]{1,100})，省略>$/;
/** 占位字符串（常量格式，restoreImages 认得出） */
export const imagePlaceholder = (kind, name) => `<${kind === 'preview' ? '预览图' : '图片'} ${String(name).slice(0, 100)}，省略>`;
/** 是不是占位：{kind: 'image'|'preview', name} / null */
export function parsePlaceholder(v) {
    if (typeof v !== 'string' || v.length > 130) return null;
    const m = PH_RE.exec(v);
    return m ? { kind: m[1] === '预览图' ? 'preview' : 'image', name: m[2] } : null;
}
const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 主题文件文字 → 摘掉图片后的文字 + 摘下来的数据。不是 JSON 对象 / 没有可摘的图 = 原文、kept 为 null。
 * @param {string} jsonText
 * @returns {{text: string, kept: {images: Record<string,string>, preview: Record<string,string>} | null}}
 */
export function elideImages(jsonText) {
    const src = String(jsonText ?? '');
    let obj;
    try { obj = JSON.parse(src); } catch { return { text: src, kept: null }; }
    if (!isPlainObj(obj)) return { text: src, kept: null };
    const kept = { images: {}, preview: {} };
    let n = 0;
    if (isPlainObj(obj.images)) for (const [k, v] of Object.entries(obj.images)) if (typeof v === 'string' && !parsePlaceholder(v)) { kept.images[k] = v; obj.images[k] = imagePlaceholder('image', k); n++; }
    if (isPlainObj(obj.preview)) for (const [k, v] of Object.entries(obj.preview)) if (typeof v === 'string' && !parsePlaceholder(v)) { kept.preview[k] = v; obj.preview[k] = imagePlaceholder('preview', k); n++; }
    if (!n) return { text: src, kept: null };
    return { text: JSON.stringify(obj, null, 2), kept };
}

/**
 * 回复里取出的 JSON 文字 + elideImages 留下的数据 → 补回图片后的文字。kept 为空 / 回复不是 JSON 对象 = 原样返回（解析失败的走原来"校验不过"的路）。
 * @param {string} replyJsonText
 * @param {{images: Record<string,string>, preview: Record<string,string>} | null} kept
 * @returns {string}
 */
export function restoreImages(replyJsonText, kept) {
    const src = String(replyJsonText ?? '');
    if (!kept) return src;
    let obj;
    try { obj = JSON.parse(src); } catch { return src; }
    if (!isPlainObj(obj)) return src;
    let changed = false;
    const fix = (field, kind) => {
        const store = kept[field] ?? {};
        if (!Object.keys(store).length) return;
        if (obj[field] === undefined) { obj[field] = { ...store }; changed = true; return; }   // 整个字段不见了：整份补回
        if (!isPlainObj(obj[field])) return;   // 形状不对：交给校验去拒
        for (const [k, v] of Object.entries(obj[field])) {
            const ph = parsePlaceholder(v);
            if (!ph) continue;
            const data = (ph.kind === kind && Object.hasOwn(store, ph.name)) ? store[ph.name] : Object.hasOwn(store, k) ? store[k] : null;
            if (data === null) delete obj[field][k]; else obj[field][k] = data;
            changed = true;
        }
    };
    fix('images', 'image');
    fix('preview', 'preview');
    return changed ? JSON.stringify(obj, null, 2) : src;
}

/**
 * 这次窗口里的聊天记录 → 要发回去的那几条：只要用户的话和 AI 的聊天文字（AI 回复里的旧代码本来就没存在聊天记录里，不重复带；系统小字不带）。
 * 最多最近 HISTORY_TURNS 轮、总字数 HISTORY_CHARS（超了从最早的丢），单条超过 HISTORY_ITEM_CHARS 截掉后半。
 * @param {{role: 'user'|'ai'|'sys', text: string}[]} history
 * @returns {{role: 'user'|'ai', text: string}[]}
 */
export function trimHistory(history) {
    const list = (Array.isArray(history) ? history : [])
        .filter(m => m && (m.role === 'user' || m.role === 'ai') && typeof m.text === 'string' && m.text.trim())
        .map(m => ({ role: m.role, text: m.text.length > HISTORY_ITEM_CHARS ? m.text.slice(0, HISTORY_ITEM_CHARS) + '…（后面省略）' : m.text }));
    // 从后往前收：用户消息数到 HISTORY_TURNS 条或总字数到上限就停
    const out = [];
    let users = 0, chars = 0;
    for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m.role === 'user' && users >= HISTORY_TURNS) break;
        if (chars + m.text.length > HISTORY_CHARS) break;
        chars += m.text.length;
        if (m.role === 'user') users++;
        out.unshift(m);
    }
    // 轮数到了上限时，最前面落单的 AI 回复属于更早那一轮：去掉
    while (users >= HISTORY_TURNS && out.length && out[0].role !== 'user') out.shift();
    return out;
}

/**
 * 「生成」那次请求的两段文字（complete 的 system + prompt）。
 *   system：附带了格式文件 = 格式文件全文（themes/theme-ai-prompt.md）；没附带 = SHORT_SYSTEM 一句话。
 *     Claude Code（inlineSystem）放不下长 system：格式文件挪进 prompt 开头的【格式文件】一节，system 换成一句短的。
 *   prompt：【之前的对话】（trimHistory 之后，"用户：" / "AI："开头）→【当前的主题文件】（代码框里的 JSON，放在 ```json 代码块里；代码框空着就写"还没有"）→【这次的要求】。
 *     没有历史就不写第一节。
 * @param {{promptText?: string, attach?: boolean, history?: Array, current?: string, ask: string, inlineSystem?: boolean}} o
 * @returns {{system: string, prompt: string}}
 */
export function buildTryOnRequest({ promptText = '', attach = true, history = [], current = '', ask, inlineSystem = false }) {
    const parts = [];
    const fmt = String(promptText ?? '');
    let system = SHORT_SYSTEM;
    if (attach && fmt) {
        if (inlineSystem) { system = INLINE_SYSTEM; parts.push(`【格式文件】\n${fmt}`); }
        else system = fmt;
    }
    const hist = trimHistory(history);
    if (hist.length) parts.push(`【之前的对话】\n${hist.map(m => `${m.role === 'user' ? '用户' : 'AI'}：${m.text}`).join('\n\n')}`);
    const cur = String(current ?? '');
    parts.push(cur.trim() ? `【当前的主题文件】\n\`\`\`json\n${cur}\n\`\`\`` : '【当前的主题文件】\n（还没有，请从头生成一个完整的主题）');
    parts.push(`【这次的要求】\n${String(ask ?? '').trim()}`);
    return { system, prompt: parts.join('\n\n') };
}
