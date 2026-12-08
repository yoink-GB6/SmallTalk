// 回复开头的「思考」（<think>…</think>）：认出来、和正文拆开。纯函数（叶子模块），单元测试 test/reasoning.test.mjs。
//
// ───────────────────────────── 酒馆是怎么做的（1.19.0 public/scripts/reasoning.js） ─────────────────────────────
// 正文里的思考只有打开「自动解析」（power_user.reasoning.auto_parse，默认关）才处理。parseReasoningFromString 默认 strict：
//   new RegExp('^\\s*?' + 前缀 + '(.*?)' + 后缀, 's') —— 只认【消息开头】（前面可以有空白）的第一段 前缀…后缀，前后缀可配置（默认 <think> / </think>）。
//   解析出来的放进消息的 extra.reasoning，正文里删掉（两边都 trim）；显示成正文上方一个默认收起的折叠块（auto_expand 默认 false）；
//   默认不发回给模型（add_to_prompts 默认 false）。流式时（ReasoningHandler #autoParseReasoningFromMessage）开头是前缀就把收到的全部算思考，
//   等后缀出现再把后缀之后的当正文。
//
// ───────────────────────────── 我们的规则（和酒馆的差别逐条写在这里） ─────────────────────────────
// · 前后缀写死两组：<think>…</think> 和 <thinking>…</thinking>（用户导入的预设里有让模型写后一种的），不分大小写，开头和结尾要同一组。
// · 只认开头（允许前面有空白），正文中间的 <think> 不处理（同酒馆 strict）；代码块里的不在开头，自然不受影响。
// · 【酒馆没有的】只有结尾、没有开头：开头（去掉空白后）不是开头标签、而原文里有 </think>（或 </thinking>），并且它前面没有任何开头标签
//   → 它之前的全部算思考。有的模型模板把 <think> 写在提示里，模型输出只剩后半段。
//   这条容易误伤（正文里偶然写到「</think>」字样，前面整段正文会被当思考丢掉，不发给模型），所以只认模型真这么输出时的形状：
//   结尾标签后面到行尾只有空白（或文本到此结束）、不在行内代码里、它前面没有 <details / <div / <table / 代码围栏；
//   只看第一个结尾标签，它不合格就整条不认。流式中标签后面还没收到换行时先不认。细节见 closeOnlyShape。
// · 【酒馆没有的】开头好几段连着的思考块（<think>a</think><think>b</think>正文）：都认，思考之间空一行接起来（酒馆只认第一段，第二段会留在正文里）。
// · 【酒馆没有的】还没闭合：只有开头标签、还没出现结尾 → 此刻全部算思考、正文为空，open: true（流式显示用；生成被停在半路也是这样）。
//   流式时（streaming: true）开头只收到半个标签（"<thi"）也先当作开头，结尾只收到半个（"…</thi"）先不显示那半个——免得一闪一闪。
// · 空的思考块（<think></think>）：found 为 true、reasoning 为 ''——等于没有思考，只去掉标签（酒馆也不显示空的）。
// · 正文 = 原文从 offset 起的那一段（思考块后面紧跟的空白也跳过）。【只去开头、不 trim 末尾】：正文一定是原文的一个后缀，
//   所以「原文里的位置 = 正文里的位置 + offset」，划线对回原文只要加一个常数（ui/pipeline.js displayMapOf）。
//   思考本身两头的空白去掉（同酒馆 trimSpaces）。

const OPENERS = [{ open: '<think>', close: '</think>' }, { open: '<thinking>', close: '</thinking>' }];
// 原文里任意位置的开头标签（判断「只有结尾」时要求结尾前面没有它们）
const ANY_OPEN = /<think(?:ing)?>/i;
const ANY_CLOSE = /<\/think(?:ing)?>/i;

/**
 * @typedef {{reasoning: string, content: string, offset: number, found: boolean, open: boolean}} SplitReasoning
 *   reasoning：思考（两头空白去掉；没有 = ''）；content：正文 = text.slice(offset)；
 *   found：认出了思考块（空块也算）；open：开头的思考还没闭合（此刻 content 为 ''）
 */

/**
 * 把回复开头的思考和正文拆开。规则见文件头。
 * @param {unknown} text  原文（不是字符串当作 ''）
 * @param {{streaming?: boolean}} [opts]  streaming：流式进行中（半个标签也认，见文件头）
 * @returns {SplitReasoning}
 */
export function splitReasoning(text, { streaming = false } = {}) {
    const s = typeof text === 'string' ? text : '';
    const none = { reasoning: '', content: s, offset: 0, found: false, open: false };
    const lead = s.length - s.trimStart().length;
    if (lead === s.length) return none;
    const low = s.toLowerCase();
    const parts = [];
    let pos = lead;
    let found = false;
    // 1. 开头的一段或连着的几段 <think>…</think>
    for (;;) {
        const tag = OPENERS.find(t => low.startsWith(t.open, pos));
        if (!tag) break;
        const from = pos + tag.open.length;
        const end = low.indexOf(tag.close, from);
        if (end < 0) {
            // 没闭合：从这里到末尾全是思考
            let body = s.slice(from);
            if (streaming) body = dropPartialTail(body, tag.close);
            parts.push(body);
            return { reasoning: joinParts(parts), content: '', offset: s.length, found: true, open: true };
        }
        parts.push(s.slice(from, end));
        found = true;
        pos = end + tag.close.length;
        pos += s.length - pos - s.slice(pos).trimStart().length;   // 跳过块后面的空白
    }
    if (found) return { reasoning: joinParts(parts), content: s.slice(pos), offset: pos, found: true, open: false };
    // 流式中开头只收到半个开头标签（"<", "<thi"）：先当作思考开始了，什么都不显示
    if (streaming) {
        const rest = low.slice(lead);
        if (OPENERS.some(t => t.open.startsWith(rest))) return { reasoning: '', content: '', offset: s.length, found: true, open: true };
    }
    // 2. 只有结尾（规则见文件头「只有结尾」那条，收得很紧：误认 = 静默丢掉正文）
    const close = ANY_CLOSE.exec(s);
    if (close && closeOnlyShape(s, close, streaming)) {
        let at = close.index + close[0].length;
        at += s.length - at - s.slice(at).trimStart().length;
        return { reasoning: s.slice(lead, close.index).trim(), content: s.slice(at), offset: at, found: true, open: false };
    }
    return none;
}

// 「只有结尾」时结尾标签之前不许出现的东西：明显是正文排版（状态栏、代码块……），出现了说明前面是正文，不是思考
const BODY_MARKUP = /<details|<div|<table|```|~~~/i;

/**
 * 第一个结尾标签 close 是不是模型「只输出了后半段思考」的形状（全部满足才算）：
 *  (a) 标签后面到行尾只有空白，或直接是文本结尾（`…想法\n</think>\n\n正文`、`…想法</think>\n正文`）；同一行后面还跟着字的不算；
 *  (b) 不在行内代码里（标签所在行、标签之前的反引号是单数 = 在一对反引号中间）；代码围栏里的由 (d) 挡掉（围栏开头在它前面）；
 *  (c) 它之前没有任何开头标签（只看文本里第一个结尾标签，它不合格就整条不认，不往后找）；
 *  (d) 它之前的内容里没有 <details / <div / <table / ``` / ~~~。
 * 流式中标签后面还没收到换行（只有空白或什么都没有）：还不知道是不是行尾，先不认（等看到换行或流结束再说）。
 */
function closeOnlyShape(s, close, streaming) {
    const before = s.slice(0, close.index);
    if (ANY_OPEN.test(before) || BODY_MARKUP.test(before)) return false;
    const lineStart = before.lastIndexOf('\n') + 1;
    if (((before.slice(lineStart).match(/`/g) || []).length) % 2) return false;
    const after = s.slice(close.index + close[0].length);
    const nl = after.indexOf('\n');
    const restOfLine = nl < 0 ? after : after.slice(0, nl);
    if (restOfLine.trim()) return false;
    if (streaming && nl < 0) return false;
    return true;
}

/** 几段思考接成一段：各自去掉两头空白，空的不要，中间空一行 */
function joinParts(parts) {
    return parts.map(p => p.trim()).filter(Boolean).join('\n\n');
}

/** 流式中思考的末尾正好是结尾标签的前半截（"…</thi"）：先不显示那半截 */
function dropPartialTail(body, close) {
    const low = body.toLowerCase();
    for (let n = Math.min(close.length - 1, body.length); n > 0; n--) {
        if (close.startsWith(low.slice(-n))) return body.slice(0, -n);
    }
    return body;
}

/**
 * 手机用：去掉回复里的思考，只剩正文（手机里不显示思考）。
 * 先按上面的规则拆掉开头的（含「只有结尾」、没闭合 = 整条都是思考），再把正文里别处成对的 <think>…</think> / <thinking>…</thinking>
 * 整段去掉、还有没闭合的开头标签就从那里起都不算（手机原来的做法：比 RP 宽，因为手机里一行就是一个气泡，冒出思考气泡更难看）。
 * @param {unknown} text
 * @returns {string}
 */
export function stripThinking(text) {
    const r = splitReasoning(text);
    let t = r.open ? '' : r.content;
    t = t.replace(/<(think(?:ing)?)>[\s\S]*?<\/\1>/gi, '');
    const open = t.search(ANY_OPEN);
    if (open >= 0) t = t.slice(0, open);
    return t;
}

// ───────────────────────────── 开关（「杂项」页，当前选择类，不进备份） ─────────────────────────────

/** localStorage 键：只在关掉时写 '0'（默认开，不存这个键）。data-inventory.js LOCAL_STORAGE_PREFS 登记 */
export const SPLIT_THINK_KEY = 'smalltalk.splitThink';

/** RP 聊天区「把回复开头的思考折叠起来（不再发回给模型）」开着吗。读不到 localStorage（单元测试、隐私模式）按默认开 */
export function splitThinkOn() {
    try { return globalThis.localStorage?.getItem(SPLIT_THINK_KEY) !== '0'; } catch { return true; }
}
