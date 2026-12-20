// 把模型的回复切成手机里的气泡（splitReply）。纯函数，Node 里可测（test/phone-reply.test.mjs）。规则的契约见 types.js SplitReply。
//
// 为什么「一行一条」，不用分隔符或 JSON：
//   - 每个模型都写得出换行；流式时每写完一行就能冒出一个气泡，像对方在一条一条地发；
//   - 写坏了最多是切多切少（两句挤在一行 = 一个长气泡），不会像 JSON 那样一个括号没配上就整段解析失败；
//   - 分隔符（比如 |||）模型常常忘写，忘了就整段变成一个气泡，比换行更不稳。
//
// 界面怎么用（流式）：每收到一段就对「到目前为止的全文」调一次 splitReply(text, {partial: true})。
//   bubbles = 已经写完整的那几行（画成普通气泡）；pending = 最后那行还没写完的部分（画成「正在输入」的气泡，空串就不画）。
//   每次都是从头切一遍全文，不做增量状态：全文最多几千字，切一遍是微秒级；这样不会有「上一次切错了、后面一直错」的问题。
//   流式结束（或停止）时再调一次不带 partial 的：最后那行也算完整的，得到最终要存的气泡。

import { findSticker, stickerToken, splitInput } from './phone-data.js';
import { stripThinking } from './reasoning.js';
import { parseWebImageMark, webImageToken, BUILTIN_SOURCES } from './phone-web.js';
import { stripAppointTokens } from './phone-calendar.js';
import { stripAvatarTokens, isAvatarTokenPrefix } from './phone-avatar.js';
import { isMomentEchoLine, stripChatMomentTokens, isChatMomentTokenPrefix } from './phone-moments.js';
import { speakerOf, isGroupEchoLine, stripMemberTokens, isMemberTokenPrefix } from './phone-group.js';
import { isTimeGapLine } from './phone-pace.js';
import { parseTransfer, stripReceiptToken, isReceiptTokenPrefix, stripKinToken, isKinTokenPrefix } from './phone-transfer.js';
import { parseTakeout, stripTakeoutReceiptToken, isTakeoutReceiptTokenPrefix } from './phone-takeout.js';
import { stripPatToken, isPatTokenPrefix, isPatEchoLine } from './phone-pat.js';
import { parseQuoteMark } from './phone-quote.js';
import { stripGuessTokens, isGuessTokenPrefix, isGuessEchoLine } from './phone-guess.js';
import { stripBookTokens, isBookTokenPrefix } from './phone-booklook.js';

/** 一行里的表情标记：[表情:名字] 或 [表情：名字]（全角冒号）。名字里不能有 ] 和换行 */
export const STICKER_TOKEN = /\[表情[:：]\s*([^\]\n]*?)\s*\]/g;

/** 硬上限：超过 max(maxBubbles × 2, MIN_HARD_CAP) 行时，多出来的并进最后一个气泡 */
export const MIN_HARD_CAP = 12;

const LINE_SPLIT = /\r\n|\r|\n|\u2028|\u2029/;
// 整行被一对引号包着：ASCII 双引号、中文弯引号、直角引号、双直角引号
const QUOTE_PAIRS = [['"', '"'], ['“', '”'], ['「', '」'], ['『', '』']];

/**
 * 第 1 步：去掉思维链、状态栏和整段的代码围栏。
 *   思考：交给 reasoning.js stripThinking（2026-12-08，和 RP 聊天区拆思考是同一套规则）——<think>…</think> / <thinking>…</thinking>
 *     整段去掉（不分大小写，可以有好几段）；还有开头却没有结尾（还在想 / 被截断）→ 从那里到末尾都不算；
 *     只有结尾 </think>、前面没有开头（模型模板把 <think> 放在提示里）→ 结尾之前的全部不算。
 *   <details>…</details> 同样处理（2026-11-29）：RP 卡的角色设定常要求模型在回复末尾带一个折叠的「状态栏」，手机里不该冒出来；
 *     只有开头没有结尾 = 从那里到末尾都不算（流式中状态栏写到一半，也不先冒半截）。
 *   之后单独出现的 <summary>…</summary>（没被 details 包着的）整段去掉。
 *   整段被 ``` 围起来（有些模型爱这样包回复）→ 去掉第一行的 ```xxx 和最后的 ```；流式中只出现了开头的 ``` 也先把开头那行去掉。
 * 只认这几个具体的标签名，不做通用的 HTML 清洗：聊天里正常的尖括号（1 < 2、<3）不能被误伤。
 */
export function stripWrappers(text) {
    let t = stripThinking(String(text ?? ''))
        .replace(/<details\b[^>]*>[\s\S]*?<\/details\s*>/gi, '');
    // 没写完的状态栏：从开头起后面都不算（没写完的思考 stripThinking 已经切掉了）
    const open = t.search(/<details\b[^>]*>/i);
    if (open >= 0) t = t.slice(0, open);
    t = t.replace(/<summary\b[^>]*>[\s\S]*?<\/summary\s*>/gi, '');
    const trimmed = t.trim();
    if (trimmed.startsWith('```')) {
        const nl = trimmed.indexOf('\n');
        let body = nl < 0 ? '' : trimmed.slice(nl + 1);
        if (/```\s*$/.test(body)) body = body.replace(/```\s*$/, '');
        // 保留原文末尾是否换行：流式中判断「最后一行写完没有」要看它
        t = body + (/\n\s*$/.test(t) && !body.endsWith('\n') ? '\n' : '');
    }
    return t;
}

// 整行被一对反引号包着（`你好。`、``你好``）：模型有时把每条消息当成行内代码写。两头的个数要一样，里面不能再有反引号
const BACKTICK_WRAP = /^(`+)([^`]+)\1$/;
// 整行只是一个 HTML 标签（<br>、</div>、<div class="x">、<br/>）：状态栏去掉之后常剩下的零碎。
// 要求 < 后面紧跟字母（或 /字母），所以 <3、< 2 这种聊天里的尖括号不算
const TAG_LINE = /^<\/?[A-Za-z][\w-]*(?:\s[^<>]*)?\/?>$/;
/** 一行（已经 cleanLine 过）是不是只有一个 HTML 标签：是就整行丢掉 */
export const isTagLine = s => TAG_LINE.test(s);

/** 第 3 步：去掉「卡名：」前缀（和 charName 完全相同才去）、整行的反引号和整行的引号 */
export function cleanLine(line, charName) {
    let s = line.trim();
    if (charName) {
        for (const sep of ['：', ':']) {
            const p = charName + sep;
            if (s.startsWith(p)) { s = s.slice(p.length).trim(); break; }
        }
    }
    // 先剥反引号再剥引号：`"你好"` 两层都去掉。行中间的反引号不动
    const bt = BACKTICK_WRAP.exec(s);
    if (bt) s = bt[2].trim();
    for (const [a, b] of QUOTE_PAIRS) {
        if (s.length >= 2 && s.startsWith(a) && s.endsWith(b)) {
            const inner = s.slice(a.length, s.length - b.length);
            // 里面还有同样的引号（"他说"好""这种）就不剥，免得剥错
            if (!inner.includes(a) && !inner.includes(b)) { s = inner.trim(); break; }
        }
    }
    return s;
}

/**
 * 第 4 步：一行里的表情标记切成单独的气泡。认得出的名字写成规范的「[表情:库里的名字]」并带上 sticker id；认不出的原样留着（显示成灰色文字）。
 * @returns {{content: string, sticker?: string}[]}
 */
export function splitStickers(line, stickers) {
    const out = [];
    let last = 0;
    for (const m of line.matchAll(STICKER_TOKEN)) {
        const before = line.slice(last, m.index).trim();
        if (before) out.push({ content: before });
        const hit = findSticker(stickers, m[1]);
        out.push(hit ? { content: stickerToken(hit.name), sticker: hit.id } : { content: m[0] });
        last = m.index + m[0].length;
    }
    const rest = line.slice(last).trim();
    if (rest) out.push({ content: rest });
    return out;
}

/**
 * 用户输入框里的文字 → 要写的用户气泡（2026-11-29：表情可以作为输入里的一行）。
 *   先按 phone-data.js splitInput 切行（发送方式 PHONE_CHOICES.sendMode）；
 *   一行【整行恰好】是一个认得出的表情标记（splitStickers 的结果只有一段、而且带 sticker id）→ 表情气泡（规范的 content + sticker）；
 *   别的一律原样当文字——包括库里没有的名字、以及「哈哈 [表情:开心]」这种夹在话里的（用户自己打的字不替他拆开）。
 * 识别规则和模型回复用的是同一份（splitStickers / findSticker），不另写一套。
 * @param {string} text
 * @param {{id: string, name: string}[]} stickers   表情库
 * @param {{mode?: 'lines'|'single'}} [opts]
 * @returns {{content: string, sticker?: string}[]}
 */
export function userParts(text, stickers, opts) {
    return splitInput(text, opts).map(line => {
        const parts = splitStickers(line, stickers);
        return parts.length === 1 && parts[0].sticker ? parts[0] : { content: line };
    });
}

/**
 * 把回复切成气泡。规则按顺序见 types.js SplitReply。
 * @param {string} text   到目前为止的全文
 * webImage（2026-11-29，角色搜图开关开着时传 true）：整行恰好是 [图片:关键词] 的行切成一个带 webq（关键词）的气泡，
 *   content 是规范的「[图片:关键词]」；真的去搜、把结果写成 webimg 是 phone-gen.js 的事（这里是纯函数，不碰网络）。关着时这种行和普通文字一样。
 *   2026-11-30：也认带来源的 [图片@来源:关键词]（webSources = 这一次认得的来源，phone-web.js buildWebSources；不给 = 只认必应、维基）：
 *   认得的来源记在 webvia（代号），content 写成「[图片@代号:关键词]」——历史里模型看到的就是它自己写的那种写法。
 * 约定（2026-11-29，types.js「主动消息、约定」）：每一行里的 [约定:…] 标记【不管开关】一律去掉（写到一半没有右括号的也算），永远不显示成气泡；
 *   去掉的原文放进 appointments（只收已经写完的行里的；冒号后面那段原文，认不认得出、存不存由 phone-gen.js 决定）。去掉后这行空了就整行不要。
 * 换头像（2026-11-29，types.js「头像」）：[换头像:…] / [搜图换头像:…] / [换回头像] 同样【不管开关】一律去掉、永远不显示（写到一半的也算），
 *   已经写完的行里的放进 avatar（{kind, arg}[]，执不执行、执行哪一个由 phone-gen.js 决定）。
 * 聊天里的朋友圈点赞 / 评论（2026-12-03，phone-moments.js stripChatMomentTokens）：[朋友圈点赞:…] / [朋友圈评论:…] 在行里任何位置一律去掉、永远不显示，
 *   写完的放进 momentMarks（{type, code?, text?, from?}[]，群里 from = 说这行话的成员；没有就不带这个字段），执不执行由 phone-gen.js 决定。
 * @param {{maxBubbles?: number, stickers?: {id: string, name: string}[], charName?: string, partial?: boolean, webImage?: boolean, webSources?: {code: string, kind: string}[]}} [opts]
 * @returns {{bubbles: {content: string, sticker?: string, webq?: string, webvia?: string}[], pending: string, appointments: string[], avatar: {kind: string, arg: string}[]}}
 */
export function splitReply(text, { maxBubbles = 5, stickers = [], charName = '', partial = false, webImage = false, webSources = BUILTIN_SOURCES, members = null, lastSpeaker = null, userName = '', quote = false } = {}) {
    const body = stripWrappers(text);
    const lines = body.split(LINE_SPLIT);
    // 流式中：最后一段还没遇到换行 = 没写完，单独放进 pending（它可能是半个表情标记，先不切）
    let pendingRaw = '';
    if (partial) pendingRaw = lines.pop() ?? '';
    const bubbles = [], appointments = [], avatar = [], memberMarks = [];
    let receipts = 0;   // 单独一行的 [收款] 标记数（隐藏标记，一律去掉；执不执行由 phone-gen.js 定）
    let takeoutReceipts = 0;   // 单独一行的 [收到外卖] 标记数（同上，phone-takeout.js）
    let kin = null;   // 单独一行的 [绑定亲属卡] → 'bind'、[解绑亲属卡] → 'unbind'（只认私聊；执不执行由 phone-gen.js 定）
    const pats = [];          // 单独一行的 [拍一拍]（2026-12-09）：每个一项 {from?}（群里带说话人）
    let patSuffix = null;     // 单独一行的 [拍一拍后缀:…]：私聊才记；null = 没写
    const momentMarks = [];   // [朋友圈点赞:…] / [朋友圈评论:…]（2026-12-03，phone-moments.js「聊天里让角色去点赞 / 评论」）：一律去掉不显示；群里带说话人 from
    // 群聊（2026-11-30，types.js「群聊」的「说话人归属」）：members = [{id, label}]。每行先认开头的「名字：」（phone-group.js speakerOf），
    // 认出来的记成当前说话人、去掉前缀再走下面同一套切法；认不出名字的行归给当前说话人（这一批里上一个说话的人），
    // 这一批第一行就认不出 → 会话里最近说过话、而且还是成员的那位（lastSpeaker），再没有 → 第一个成员。
    // 模型替用户说话的行（「<用户名>：……」）整行丢掉。切出来的每个气泡带 from（卡 id）。私聊（members 为 null）完全照旧
    const group = Array.isArray(members) && members.length ? members : null;
    const fallback = group ? (group.some(m => m.id === lastSpeaker) ? lastSpeaker : group[0].id) : null;
    let cur = null;
    let carryQ = null;   // 单独一行的引用标记，等着挂到下一个气泡上：{q: 片段, who: 说话人（群里）}
    // 猜猜看（2026-12-17，phone-guess.js）：[出题:谜底] / [揭晓] 在行里任何位置一律去掉、永远不显示；私聊里记下来（index = 卡片插在这批第几个气泡前面），
    // 执不执行由 phone-gen.js / phone-store.js 定。群里写了就当普通隐藏标记丢掉。标记前面这行已经有字的，卡片放在这行的气泡后面（after，等这行切完再定位置）
    const guessMarks = [];
    let guessAfter = [];
    const flushGuessAfter = () => { for (const g of guessAfter) guessMarks.push({ ...g, index: bubbles.length }); guessAfter = []; };
    // 查书（2026-12-20，phone-booklook.js）：[查书:书名｜关键词] 在行里任何位置一律去掉、永远不显示；写完的行里的按顺序记下来（私聊群聊一样），
    // 执不执行、只认第一个由 phone-gen.js 定
    const bookMarks = [];
    for (const line0 of lines) {
        flushGuessAfter();
        let raw0 = line0;
        if (group) {
            const sp = speakerOf(raw0, group, userName);
            if (sp?.user) continue;
            if (sp) { cur = sp.id; raw0 = sp.rest; }
            else if (!cur && raw0.trim()) cur = fallback;
        }
        const n0 = bubbles.length;
        const st = stripAppointTokens(raw0);
        appointments.push(...st.tokens);
        const av = stripAvatarTokens(st.line);
        avatar.push(...av.tokens);
        const rc = stripReceiptToken(av.line);
        receipts += rc.n;
        const tr = stripTakeoutReceiptToken(rc.line);
        takeoutReceipts += tr.n;
        // 亲属卡（2026-12-09，phone-transfer.js）：[绑定亲属卡] / [解绑亲属卡] 一律去掉不显示；只在私聊里记下来（最后写的那个算），群里写了就当普通隐藏行丢掉
        const kt = stripKinToken(tr.line);
        if (kt.kin && !group) kin = kt.kin;
        // 拍一拍（2026-12-09，phone-pat.js）：[拍一拍] / [拍一拍后缀:…] 一律去掉不显示；[拍一拍] 记下是谁拍的（群里 = 当前说话人，私聊不带 from）、
        // 后缀只在私聊记（最后写的那个算，'' = 清掉）。执不执行由 phone-gen.js 定
        const pt = stripPatToken(kt.line);
        if (pt.pat) pats.push(group ? { from: cur ?? fallback } : {});
        if (pt.suffix !== null && !group) patSuffix = pt.suffix;
        const gt = stripGuessTokens(pt.line);
        if (!group) for (const g of gt.marks) { const { after, ...mk } = g; if (after) guessAfter.push(mk); else guessMarks.push({ ...mk, index: n0 }); }
        const bk = stripBookTokens(gt.line);
        bookMarks.push(...bk.marks);
        const cm = stripChatMomentTokens(bk.line);
        for (const mk of cm.marks) momentMarks.push(group ? { ...mk, from: cur ?? fallback } : mk);
        let raw = cm.line;
        // 群里演绎的成员变动（2026-12-03，phone-group.js「演绎里的成员变动」）：[踢出:…] / [退群] / [拉进群:…] / [申请进群:…] 一律去掉不显示；
        // 写完的行里的记下来（位置 = 前面已经有几个气泡、说话人 = 当前说话人），执不执行由 phone-gen.js 决定。私聊里不认（照普通文字）
        if (group) {
            const mt = stripMemberTokens(raw);
            for (const m of mt.marks) memberMarks.push({ ...m, from: cur ?? fallback, index: n0 });
            raw = mt.line;
        }
        let line = cleanLine(raw, charName);
        // 引用（2026-12-15，phone-quote.js）：quote 选项开着时，一行【开头】的 [引用:原文片段] 认出来、从正文里去掉，片段记成这行第一个文字气泡的 quoteQ
        // （找原消息、写成 quote 是 phone-gen.js attachQuotes 的事：这里是纯切分，不看会话）。一行只有标记没有正文 = 记下来、挂到同一批里同一个说话人的下一个气泡上，没有就丢。
        // 选项 quote 不给 / false 时不认（标记原样留在文字里）；phone-gen.js 恒传 true（「引用消息」规则开关只管教不教模型，不管解析）
        let qfrag = '';
        if (quote) {
            const qm = parseQuoteMark(line);
            if (qm) {
                qfrag = qm.frag; line = qm.rest;
                if (!line) { carryQ = { q: qfrag, who: group ? (cur ?? fallback) : null }; continue; }
            }
        }
        if (!line || isTagLine(line)) continue;
        // 朋友圈（2026-11-29）：历史里有「[朋友圈] ……」这种事件行，模型偶尔会照抄一行到聊天回复里——这种行不是聊天，不变成气泡
        if (isMomentEchoLine(line) || isGroupEchoLine(line) || isTimeGapLine(line) || line.startsWith('[群通知]') || isPatEchoLine(line) || isGuessEchoLine(line)) continue;   // 拍一拍那一行（「[拍一拍通知] …」，2026-12-09）同理   // 群消息事件行（「[群聊 …] …」，2026-11-30）、历史里的时间分隔行（「—— 过了 5 小时 ——」，2026-12-03）同理
        // 这一行要挂的引用：自己开头写的 > 上一行单独写的标记（同一个说话人才接）；用过 / 这一行不是文字气泡（转账、外卖、搜图、纯表情）= 丢掉
        const wantQ = qfrag || (carryQ && carryQ.who === (group ? (cur ?? fallback) : null) ? carryQ.q : '');
        carryQ = null;
        const tm = parseTransfer(line);   // 转账：整行恰好是 [转账:金额 备注] → 一个气泡，content 原样（画成卡片是界面的事，phone-transfer.js）
        if (tm) { bubbles.push({ content: line }); if (group) bubbles[bubbles.length - 1].from = cur ?? fallback; continue; }
        if (parseTakeout(line)) { bubbles.push({ content: line }); if (group) bubbles[bubbles.length - 1].from = cur ?? fallback; continue; }   // 外卖：同转账，content 原样（phone-takeout.js）
        const wm = webImage ? parseWebImageMark(line, webSources) : null;
        if (wm) bubbles.push({ content: webImageToken(wm.q, wm.via), webq: wm.q, ...(wm.via ? { webvia: wm.via } : {}) });
        else {
            bubbles.push(...splitStickers(line, stickers));
            if (wantQ) { const first = bubbles.slice(n0).find(b => !b.sticker); if (first) first.quoteQ = wantQ; }
        }
        if (group) for (let i = n0; i < bubbles.length; i++) bubbles[i].from = cur ?? fallback;
    }
    flushGuessAfter();
    // 第 5 步：不硬卡 maxBubbles（模型常多一两条，丢了反而怪）；太多了才把多出来的并进最后一个
    // maxBubbles === null = 预设里「一次最多几条」没填 = 不限：不并（max_tokens 才是真正的上限）
    const cap = Math.max((Number(maxBubbles) || 0) * 2, MIN_HARD_CAP);
    if (maxBubbles !== null && bubbles.length > cap) {
        const extra = bubbles.splice(cap - 1);
        // 群聊里并起来的那个气泡算【最后一个被并进去的行的说话人】（2026-11-30 复核后；以前算第一个——几个人的话塞进一个人的气泡，换人说话的最后一段更接近「现在谁在说」）
        bubbles.push({ content: extra.map(b => b.content).join('\n'), ...(group ? { from: extra[extra.length - 1].from } : {}) });   // 并起来的那个不再是表情气泡
    }
    // 群聊：没写完的那行也先认一下说话人（界面把「正在输入」画在这个人头上）；名字还没写完（「阿」）的照样当「正在输入」
    let pendingFrom = group ? (cur ?? fallback) : null;
    if (group && partial) {
        const sp = speakerOf(pendingRaw, group, userName);
        if (sp?.user) pendingRaw = '';
        else if (sp) { pendingFrom = sp.id; pendingRaw = sp.rest; }
    }
    // 没写完的那行：已经是一个完整标签、或像是标签写到一半（<di、</div）→ 先不画「正在输入」，等这行写完再判断
    let pending = partial ? cleanLine(stripAvatarTokens(stripAppointTokens(pendingRaw).line).line, charName) : '';
    if (pending && (isTagLine(pending) || /^<\/?[A-Za-z][^<>]*$/.test(pending))) pending = '';
    // 写到一半的「[约」「[约定」（冒号还没来）：也先不当「正在输入」的内容（它多半是约定标记，界面上只画三个点，这里只是不把半截字交出去）
    if (/^[[［【]\s*约?定?$/.test(pending)) pending = '';
    if (pending) pending = stripChatMomentTokens(pending).line.trim();   // 写完整了的聊天朋友圈标记先去掉（这行还没完，不执行）
    if (pending && stripKinToken(pending).kin) pending = '';   // 写完整了的亲属卡标记（这行还没完，不执行）
    if (pending && stripPatToken(pending).line === '') pending = '';   // 写完整了的拍一拍标记（同上）
    if (pending) pending = stripGuessTokens(pending).line.trim();   // 写完整了的猜猜看标记先去掉（这行还没完，不执行）
    if (isGuessTokenPrefix(pending)) pending = '';                   // 「[出题:苹」「[揭」：写到一半，同样不交出去
    if (pending) pending = stripBookTokens(pending).line.trim();     // 写完整了的查书标记先去掉（这行还没完，不执行）
    if (isBookTokenPrefix(pending)) pending = '';                    // 「[查书:三体｜叶」：写到一半，同样不交出去
    if (isAvatarTokenPrefix(pending) || isReceiptTokenPrefix(pending) || isTakeoutReceiptTokenPrefix(pending) || isChatMomentTokenPrefix(pending) || isKinTokenPrefix(pending) || isPatTokenPrefix(pending)) pending = '';   // 「[换」「[搜图换头」：换头像标记写到一半，同样不交出去
    if (group && pending) { pending = stripMemberTokens(pending).line.trim(); if (isMemberTokenPrefix(pending)) pending = ''; }   // 成员变动标记写到一半，同样不交出去
    const extra = { ...(receipts ? { receipts } : {}), ...(takeoutReceipts ? { takeoutReceipts } : {}), ...(momentMarks.length ? { momentMarks } : {}), ...(kin ? { kin } : {}),
        ...(pats.length ? { pats } : {}), ...(patSuffix !== null ? { patSuffix } : {}), ...(guessMarks.length ? { guessMarks } : {}),
        // bookLook：这一批里第一个 [查书:…]（{title, keys}；后面再有的不要——一批只查一次）。没有 = 不带这个字段（返回值形状和以前一样）
        ...(bookMarks.length ? { bookLook: bookMarks[0] } : {}) };
    return group ? { bubbles, pending, appointments, avatar, pendingFrom, memberMarks, ...extra } : { bubbles, pending, appointments, avatar, ...extra };
}
