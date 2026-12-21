// 主题试穿（2026-12-21）的纯函数：从模型的回复里取出主题 JSON、拼「生成 / 修改主题」那次请求的两段文字。
// 不碰 DOM、不碰存储、不导入任何 ui 模块，单元测试直接跑（test/theme-tryon-format.test.mjs）。界面在 src/ui/theme-tryon.js，契约见 src/types.js「补记：主题试穿」。

/** 回复最长认多少字：再长就不去找 JSON 了（主题提示词让模型别内嵌图片，正常的主题 JSON 只有几万字） */
export const TRYON_TEXT_MAX = 2_000_000;
/**
 * 「生成」那次请求的输出上限（max_tokens，只对 OpenAI 兼容接口生效；命令行类接口不认这个参数）。
 * 一套不带图的主题 JSON 实测几千 token；8192 是常见模型的输出上限（DeepSeek 等超过就直接报错），所以取它，不往上加。
 */
export const TRYON_MAX_TOKENS = 8192;
/** 「生成」那次请求的总时长上限：到点中止、当失败（几千 token 的慢模型要两三分钟，留够余量） */
export const TRYON_TIMEOUT_MS = 5 * 60 * 1000;
/** 回复里最多看几段代码块（防一大串 ``` 拖慢；每段都是线性扫一遍） */
const MAX_FENCES = 50;

const tryParse = s => { try { const v = JSON.parse(s); return v !== null && typeof v === 'object' && !Array.isArray(v); } catch { return false; } };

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
 * 模型回复（已经去掉开头的思维链）→ 里面的主题 JSON 文字。取法依次是：
 *   1. 整段本身就是 { … }（去掉首尾空白）；
 *   2. 代码块围栏 ``` 里、内容以 { 开头的那段（有几段就取第一段能解析的）；
 *   3. 第一个 { 到它配对的 }（字符串里的括号不算）；不能解析的话，再试一次"某一行开头的 {"（前面的说明文字里可能有个零散的 {）。
 * 只认解析得出一个对象的；都不行 = {ok: false, error}（给人看的原因）。全程线性扫描，不用会回溯的正则。
 * @param {string} text
 * @returns {{ok: true, json: string} | {ok: false, error: string}}
 */
export function extractThemeJson(text) {
    const t = String(text ?? '');
    if (t.length > TRYON_TEXT_MAX) return { ok: false, error: `回复太长了（超过 ${TRYON_TEXT_MAX / 10000} 万字），没去找里面的 JSON` };
    const whole = t.trim();
    if (!whole) return { ok: false, error: '模型什么都没回' };
    if (whole[0] === '{' && whole[whole.length - 1] === '}' && tryParse(whole)) return { ok: true, json: whole };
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
            if (tryParse(body)) return { ok: true, json: body };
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
        if (e < 0) { sawCandidate = true; continue; }
        const body = t.slice(s, e + 1);
        sawCandidate = true;
        if (tryParse(body)) return { ok: true, json: body };
    }
    return { ok: false, error: sawCandidate ? '回复里的 JSON 不完整或有写错的地方，解析不了（可能是输出太长被截断了）' : '回复里没找到 JSON（{ … }）' };
}

/**
 * 「生成」那次请求的两段文字。
 *   system = 给 AI 的主题提示词全文（themes/theme-ai-prompt.md）；
 *   prompt = 文本框是空的 → 用户写的那句需求；文本框里有内容 → 当前的主题文件 + 修改要求。
 * inlineSystem：聊天模型是 Claude Code（命令行类接口，system 走命令行参数、服务端限 4000 字，提示词全文超了）时，
 *   把提示词全文挪到 prompt 的开头，system 换成一句短的。别的接口（OpenAI 兼容、Codex）system 照放全文。
 * @param {{promptText: string, current?: string, ask: string, inlineSystem?: boolean}} o
 * @returns {{system: string, prompt: string}}
 */
export function buildTryOnRequest({ promptText, current = '', ask, inlineSystem = false }) {
    const want = String(ask ?? '').trim();
    const cur = String(current ?? '');
    const user = cur.trim()
        ? `这是当前的主题文件：\n${cur}\n\n请按下面的要求修改，仍然输出完整的 JSON：\n${want}`
        : want;
    if (!inlineSystem) return { system: String(promptText ?? ''), prompt: user };
    return {
        system: '按用户消息里「主题说明」一节的要求，输出一个完整的 Juttu 主题 JSON。',
        prompt: `【主题说明】\n${String(promptText ?? '')}\n\n【我的要求】\n${user}`,
    };
}
