// 读书评论（2026-12-29，types.js 末尾「补记：读书评论」）：Reading 里勾了的角色给书写「段评」和「总书评」。这里是纯逻辑，Node 里可测（test/reading-comments.test.mjs）：
// 自然段编号、分批、拼请求（用书评自己的预设）、解析模型的回复、把评论钉回书里的位置、读入清洗、恢复备份时取并集、手机私聊里带的那段文字。
// 存取在 ui/phone/reading/reading-comments-store.js，发请求在 ui/phone/reading/reading-comments-run.js。
// 书评预设的形状和读入清洗在 phone-data.js（和聊天预设挨着，'phone' 记录规范化时要用），从酒馆预设里挑出要用的条目和采样参数在 reading-presets.js；这里只有出厂的文字和怎么拼请求。
//
// ── 两个「段」别弄混 ──
//   seg（reading.js）：导入时切好的大块，一块几千字、常常就是一章。书里的位置（划线、进度、评论）都是「第几块 seg + 块内第几个字」。
//   自然段（para，这个文件）：seg 里的一行字。发给模型时按自然段编号 [1] [2] …，编号只在这一批请求里有意义，【不存】；
//     模型回 [12] 之后马上换算成 seg + 块内偏移存下来——以后每批字数改了、编号全变了，存下的评论照样指着原来的地方。
//
// ── 为什么让模型只回编号，而不是让它说「第三章那句……」──
//   模型复述位置很容易说错；编号是程序给的，抄一个数字几乎不会错。想评某一句时在编号后面再抄一小段原文（「」括起来），
//   程序拿这一小段在那【一个】自然段里找：正好找到一处就钉在那句上，找不到 / 有好几处就退回整段。

import { substitute } from './macros.js';
import { stripThinking } from './reasoning.js';
import { scanWorldInfo } from './worldinfo.js';
import { prepareWorldEntries, stripTemplate, stripChatTemplates } from './prompt-template.js';
import { MAX_QUOTE, normalizeBookHighlights, cleanTitle } from './reading.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = Number.isInteger;
const isId = v => typeof v === 'string' && v !== '' && v.length <= 200;
/** 不能当普通对象的键（手改的备份里可能有） */
const okKey = k => isId(k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
/** 截到 n 个字（按码点数，不会切开 emoji），截了加「…」 */
const clip = (s, n) => { const a = Array.from(String(s ?? '')); return a.length > n ? a.slice(0, n).join('') + '…' : a.join(''); };
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim();

// ═══════════════════════════ 一、数字 ═══════════════════════════

/** 每批多少字（PhoneRecord.bookBatch，用户可调）。下限：再小就是一章好几次请求、白付很多遍角色设定；上限：多数模型的上下文装不下更多 */
export const BATCH_DEFAULT = 50000;
export const BATCH_MIN = 5000;
export const BATCH_MAX = 200000;
/** 手机私聊里带书评：勾了的书全带，没有设置；这只是个保险（写了几千条段评的书不至于把聊天挤爆），超了从最旧的段评 / 备注丢起 */
export const NOTES_MAX = 60000;
/** 一个会话最多勾几本书的书评 */
export const SESSION_BOOKS_MAX = 20;
/** 一本书最多勾几个角色 */
export const BOOK_CARDS_MAX = 20;
/** 一次回复最多认几条段评；模型写的一条最多几个字（超了截断）；存下的一条段评、一篇角色总书评最多几个字；一本书一共最多几条段评 */
export const REPLY_COMMENTS_MAX = 60;
export const REPLY_COMMENT_CHARS = 500;
export const COMMENT_CHARS_MAX = 2000;
export const REVIEW_CHARS_MAX = 10000;
/** 用户自己写的总书评最多几个字（超了截断） */
export const USER_REVIEW_CHARS_MAX = 20000;
export const BOOK_COMMENTS_MAX = 5000;
/** 写段评的请求里：带多少字「它自己以前写的」、多少字「这一批范围里别人写的」；写总书评的请求里带多少字它的段评 */
export const OWN_PAST_CHARS = 12000;
export const OTHERS_CHARS = 12000;
export const REVIEW_INPUT_CHARS = 60000;
/** 写总书评的请求里还带：全书最后多少字原文（结尾只靠零散的段评写不好）；目录最多几条标题、每条最多几个字 */
export const REVIEW_TAIL_CHARS = 10000;
export const REVIEW_TOC_LINES = 300;
export const REVIEW_TOC_TITLE = 40;
/** 两种请求的 max_tokens（给会思考的模型留了余量；不超过 8000 是因为有的接口上限是 8192，多了直接报错） */
export const COMMENT_MAX_TOKENS = 8000;
export const REVIEW_MAX_TOKENS = 6000;

const intIn = (v, min, max, def) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return undefined;
    const k = Math.min(max, Math.max(min, Math.round(n)));
    return k === def ? undefined : k;
};
/** PhoneRecord.bookBatch 的规范化：夹到上下限；等于默认 / 坏值 = undefined（不写字段） */
export const normalizeBatchSize = v => intIn(v, BATCH_MIN, BATCH_MAX, BATCH_DEFAULT);
export const batchSizeOf = record => normalizeBatchSize(record?.bookBatch) ?? BATCH_DEFAULT;
/** 书评用的模型：单独设了就用（PhoneRecord.bookModelRef，形状同 modelRef），没设 = 手机用的那个（phoneRef = phone-data.js phoneModelRef 的结果） */
export const bookModelRef = (record, phoneRef) => (isObj(record?.bookModelRef) ? record.bookModelRef : phoneRef);

/** 会话上的 PhoneSession.bookNotes（带哪几本书的书评）：书 id 的数组，去重、最多 SESSION_BOOKS_MAX 本；空 / 坏 = undefined（不写字段） */
export function cleanBookNotes(v) {
    if (!Array.isArray(v)) return undefined;
    const ids = [...new Set(v.filter(isId))].slice(0, SESSION_BOOKS_MAX);
    return ids.length ? ids : undefined;
}

// ═══════════════════════════ 二、自然段、分批 ═══════════════════════════

/**
 * 书 → 自然段：每个 seg 按换行切，去掉两头空白（段首的全角空格缩进不算在内），空行不要。
 * @param {string[]} segs
 * @returns {{seg: number, start: number, end: number}[]}  按顺序；start / end 是块内位置（左闭右开）
 */
export function bookParas(segs) {
    const out = [];
    segs.forEach((s, seg) => {
        let pos = 0;
        while (pos < s.length) {
            let nl = s.indexOf('\n', pos);
            if (nl < 0) nl = s.length;
            let a = pos, b = nl;
            while (a < b && /\s/.test(s[a])) a++;
            while (b > a && /\s/.test(s[b - 1])) b--;
            if (b > a) out.push({ seg, start: a, end: b });
            pos = nl + 1;
        }
    });
    return out;
}

export const paraText = (segs, p) => segs[p.seg].slice(p.start, p.end);
/** 比较两个位置 {seg, off}：a 在前 < 0，一样 = 0 */
export const comparePos = (a, b) => a.seg - b.seg || a.off - b.off;
/** 第 i 个自然段的开头当位置；i 超过最后一段 = 书的末尾 {seg: 块数, off: 0}；i = 0 一律 {0, 0}（书开头可能有空白） */
export function posOfPara(paras, i, segCount) {
    if (i <= 0) return { seg: 0, off: 0 };
    return i < paras.length ? { seg: paras[i].seg, off: paras[i].start } : { seg: segCount, off: 0 };
}
/** 第一个开头 ≥ pos 的自然段的下标（都在它前面 = paras.length）。二分 */
export function paraFrom(paras, pos) {
    let lo = 0, hi = paras.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (paras[mid].seg < pos.seg || (paras[mid].seg === pos.seg && paras[mid].start < pos.off)) lo = mid + 1; else hi = mid;
    }
    return lo;
}
/** pos 落在第几个自然段里（= 最后一个开头 ≤ pos 的；在第一段之前 = 0） */
export const paraAt = (paras, pos) => Math.max(0, paraFrom(paras, { seg: pos.seg, off: pos.off + 1 }) - 1);

/**
 * 写全书要发哪些批：同一批原文几个人紧挨着读（用户定的：后面的人吃得到上游的提示缓存），一批里按 ids 的顺序，一个人 = 一次请求。
 * 每人从自己写到的地方接（没写过 = 从头，写到末尾 = 没他的事）。几个人写到的地方不一样时（上次停在半路、新勾了一个人）：
 * 落后的人先自己追，追到前一个人写到的地方就断开成一批，从那里起一起往下——谁都不重写已经写过的，也能尽早回到「一批几个人」。
 * 每批最多 size 字，至少一个自然段（一段比 size 还长也不切开它：编号是按段给的）。
 * @param {{seg: number, start: number, end: number}[]} paras
 * @param {string[]} ids   卡 id，按勾选顺序
 * @param {Record<string, {seg: number, off: number}>} prog   BookComments.prog
 * @param {number} size    每批字数
 * @returns {{from: number, to: number, ids: string[]}[]}   from / to 是自然段的下标 [from, to)
 */
export function planBatches(paras, ids, prog, size) {
    const at = new Map(ids.map(id => [id, prog[id] ? paraFrom(paras, prog[id]) : 0]));
    const out = [];
    for (;;) {
        const from = Math.min(paras.length, ...at.values());
        if (from >= paras.length) return out;
        const stop = Math.min(paras.length, ...[...at.values()].filter(x => x > from));
        let to = from, chars = 0;
        while (to < stop) {
            const n = paras[to].end - paras[to].start;
            if (to > from && chars + n > size) break;
            chars += n;
            to++;
        }
        const who = ids.filter(id => at.get(id) === from);
        out.push({ from, to, ids: who });
        for (const id of who) at.set(id, to);
    }
}

// ═══════════════════════════ 三、存储的形状 ═══════════════════════════

/** 一条评论的文字：去首尾空白、最长 max 字；空 = '' */
export const cleanCommentText = (v, max = COMMENT_CHARS_MAX) => (typeof v === 'string' ? Array.from(v.trim()).slice(0, max).join('').trim() : '');
export const cleanReviewText = v => cleanCommentText(v, REVIEW_CHARS_MAX);
export const cleanUserReviewText = v => cleanCommentText(v, USER_REVIEW_CHARS_MAX);

export const emptyComments = id => ({ v: 1, id, cards: [], names: {}, prog: {}, items: [], reviews: {} });

/**
 * 读入一本书的评论记录（'bookcmt:<书 id>'，types.js BookComments）：永远返回完整的形状，坏的部分丢掉，不抛。
 * 段评的位置借用划线那一套清洗（reading.js normalizeBookHighlights：段号越界、长度为 0、id 重复……）。
 * @param {any} raw
 * @param {string} id
 * @param {string[]|number} segsOrCount  书的块，或者只有块数（不读正文时）
 */
export function normalizeComments(raw, id, segsOrCount) {
    const out = emptyComments(id);
    if (!isObj(raw)) return out;
    const count = Array.isArray(segsOrCount) ? segsOrCount.length : segsOrCount;
    if (Array.isArray(raw.cards)) out.cards = [...new Set(raw.cards.filter(okKey))].slice(0, BOOK_CARDS_MAX);
    if (isObj(raw.names)) for (const [k, v] of Object.entries(raw.names).slice(0, 1000)) if (okKey(k) && typeof v === 'string' && v.trim()) out.names[k] = clip(oneLine(v), 80);
    if (isObj(raw.prog)) {
        for (const [k, p] of Object.entries(raw.prog).slice(0, 1000)) {
            if (okKey(k) && isObj(p) && isInt(p.seg) && isInt(p.off) && p.seg >= 0 && p.off >= 0 && p.seg <= count && (p.seg || p.off)) out.prog[k] = { seg: p.seg, off: p.off, ...(p.done === true ? { done: true } : {}) };
        }
    }
    // 先挑出像评论的再交给划线那套清洗：whole / note 是划线的字段，评论上不该有
    const items = (Array.isArray(raw.items) ? raw.items : []).filter(c => isObj(c) && okKey(c.card) && c.whole !== true && cleanCommentText(c.text))
        .slice(0, BOOK_COMMENTS_MAX)
        .map(({ note: _n, para, ...c }) => ({ ...c, text: cleanCommentText(c.text), ...(para === true ? { para: true } : {}) }));
    out.items = normalizeBookHighlights(items, segsOrCount);
    if (isObj(raw.reviews)) {
        for (const [k, r] of Object.entries(raw.reviews).slice(0, 1000)) {
            const text = okKey(k) && isObj(r) ? cleanReviewText(r.text) : '';
            if (text) out.reviews[k] = { text, at: typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : 0 };
        }
    }
    // 用户自己写的总书评：单独一个字段，不塞进 reviews——那里的键是卡 id，混进去「谁有总书评」「名字留谁的」都得处处排除它。没写 = 没有这个字段
    const u = raw.userReview, userText = isObj(u) ? cleanUserReviewText(u.text) : '';
    if (userText) out.userReview = { text: userText, at: typeof u.at === 'number' && Number.isFinite(u.at) ? u.at : 0 };
    return out;
}

/** 完整形状 → 要存的样子：空的部分不写；什么都没有 = null（删掉这条键，不用的人一个键都不多）。只有名字不算有东西 */
export function storedComments(c) {
    const out = { v: 1, id: c.id };
    if (c.cards.length) out.cards = c.cards;
    if (Object.keys(c.prog).length) out.prog = c.prog;
    if (c.items.length) out.items = c.items;
    if (Object.keys(c.reviews).length) out.reviews = c.reviews;
    if (c.userReview) out.userReview = c.userReview;
    if (Object.keys(out).length === 2) return null;
    // 名字只留还用得着的（勾着的、写过东西的）：角色卡删了以后，它写过的评论还能显示是谁写的
    const used = new Set([...c.cards, ...c.items.map(x => x.card), ...Object.keys(c.reviews)]);
    const names = Object.fromEntries(Object.entries(c.names).filter(([k]) => used.has(k)));
    if (Object.keys(names).length) out.names = names;
    return out;
}

/**
 * 写到哪了往前推：只有这一批【接在】已经写到的地方后面（或者盖过它）才推，中间隔着没写的不推——不然「继续」会跳过没写的部分。
 * 推了之后总书评就不算写完了（done 去掉）。原地改 c.prog。
 */
export function advanceProg(c, cardId, from, to) {
    const cur = c.prog[cardId] ?? { seg: 0, off: 0 };
    if (comparePos(from, cur) <= 0 && comparePos(to, cur) > 0) c.prog[cardId] = { seg: to.seg, off: to.off };
}

/** 判重用：谁写的 + 位置 + 文字（不看 id、时间） */
const sigOf = x => JSON.stringify([x.card, x.from.floor, x.from.offset, x.to.floor, x.to.offset, x.text]);

/**
 * 恢复备份：两边的评论取并集（内容类：本机的一条不删不改）。
 *   段评：同一个 id（用户改过文字的那条，本机的为准）或「谁写的 + 位置 + 文字」都一样 = 同一条；新的接在后面，总数封顶。
 *   总书评：每个角色一篇，本机有就留本机的，没有才用备份的。用户自己写的那篇同样。
 *   勾的角色：本机这本书有就保留本机的，没有才用备份里的。
 *   写到哪：每个角色取更靠后的那份——评论已经并进来了，进度不跟上的话「继续」会把后面重付一遍、还盖掉刚恢复的总书评。
 *     位置取了备份的（或两边一样）、备份说总书评也写了：并完真有他的总书评才跟着记 done，没有就留着让「继续」补写。
 * @param {Object} mine     normalizeComments 过的本机那份
 * @param {any} theirs      备份里那份（没清洗过也行）
 * @param {{segs: string[], mapCard?: (id: string) => string|null}} o
 *        mapCard：备份里的卡 id → 本机的；映射不到（那张卡没进备份：早就删了）返回 null = 评论原样留着（靠 names 显示是谁写的）、但不勾它、不记它写到哪
 * @returns {{value: Object, added: number, changed: boolean}}
 */
export function mergeComments(mine, theirs, { segs, mapCard = x => x }) {
    const t = normalizeComments(theirs, mine.id, segs);
    const value = { ...mine, names: { ...mine.names }, prog: { ...mine.prog }, reviews: { ...mine.reviews }, items: [...mine.items] };
    const to = id => mapCard(id) ?? id;
    const ids = new Set(value.items.map(x => x.id)), sigs = new Set(value.items.map(sigOf));
    let added = 0;
    for (const x of t.items) {
        const n = { ...x, card: to(x.card) };
        const sig = sigOf(n);
        if (ids.has(n.id) || sigs.has(sig) || value.items.length >= BOOK_COMMENTS_MAX) continue;
        ids.add(n.id); sigs.add(sig);
        value.items.push(n);
        added++;
    }
    for (const [k, r] of Object.entries(t.reviews)) if (!value.reviews[to(k)]) { value.reviews[to(k)] = r; added++; }
    if (!value.userReview && t.userReview) { value.userReview = t.userReview; added++; }
    for (const [k, v] of Object.entries(t.names)) if (!value.names[to(k)]) value.names[to(k)] = v;
    if (!value.cards.length) value.cards = [...new Set(t.cards.map(mapCard).filter(Boolean))];
    for (const [k, p] of Object.entries(t.prog)) {
        const id = mapCard(k);
        if (!id) continue;
        const cur = value.prog[id];
        if (!cur) { value.prog[id] = p; continue; }
        const d = comparePos(p, cur);
        if (d < 0 || (d === 0 && cur.done)) continue;
        value.prog[id] = { seg: p.seg, off: p.off, ...(p.done && value.reviews[id] ? { done: true } : {}) };
    }
    return { value, added, changed: JSON.stringify(storedComments(value)) !== JSON.stringify(storedComments(mine)) };
}

// ═══════════════════════════ 四、拼请求 ═══════════════════════════

/** 没闭合 / 太怪的模板照手机聊天的做法：先整块去掉，出意外退到只去配对的 */
const noTemplate = t => { try { return stripTemplate(t).text; } catch { return stripChatTemplates(t).text; } };

/** 请求里怎么叫用户（{{user}} 和划线备注的署名）。书评和手机资料、RP 人设都无关（用户定的），所以是个中性的称呼 */
export const READER_NAME = '读者';

/**
 * 出厂的「默认书评预设」的条目（phone-data.js builtinBookPreset 把它们装成酒馆预设的格式）。写段评和写总书评用的是同一套条目，所以两样都说到。
 * 故意一个 {{char}} 都不用：「这个人是谁」由程序放在原文后面，这几条对每个角色都一样，几个人才能共用前缀（见 commentMessages）。
 * 回复的格式不写在这里：它在 commentMessages / reviewMessages 末尾固定带上，用户怎么改这几条都不会让解析认不出来。
 */
export const DEFAULT_BOOK_BLOCKS = Object.freeze([
    { id: 'read', name: '在做什么', content: '现在不聊天，也不续写剧情。你要扮演一个正在读书的人：读完一段原文，边读边在书上写段评（像读书软件里挂在段落后面的那种评论）；整本读完以后，再写一篇总书评。这个人是谁，后面会告诉你。' },
    { id: 'voice', name: '按本人的样子写', content: '按这个人自己的性格、口气、见识和文化程度来写：懂多少说多少，看不懂就说看不懂，不要写成书评家。吐槽、夸、骂、走神、想起自己的事都行。' },
    { id: 'pick', name: '段评怎么写', content: '写段评时，只挑真的有话说的地方，不用每段都评。每条一两句话。接着自己以前的看法往下写，别重复说过的话；别人已经写了的评论，可以接话、反驳、附和，也可以不理。' },
    { id: 'review', name: '总书评怎么写', content: '写总书评时，看法要和自己写过的段评一致，没写到的情节不要编。几百字以内，分不分段随意。' },
    { id: 'nocliche', name: '去八股', content: [
        '写评论时避开套路：',
        '- 不复述情节，不写「这一段写得很好」「让人深思」这类放在哪都能用的话。',
        '- 不用「不是……而是……」「不仅……更……」的句式，不用「首先、其次、总的来说」的结构。',
        '- 不在句尾或结尾升华、点题，不在最后补一句总结性的感慨；说完具体的反应就停。',
        '- 不端着写读后感，用你自己平时说话的口吻，只说你对这一处具体的反应：哪句话、哪个细节、让你想到了什么。',
    ].join('\n') },
].map(Object.freeze));
/** 出厂的采样参数。回复长度不在这里（COMMENT_MAX_TOKENS / REVIEW_MAX_TOKENS） */
export const DEFAULT_BOOK_PARAMS = Object.freeze({ temperature: 0.9 });

/** 算条目「和角色有没有关系」用的假卡：每个字段都是正常文字里不会出现的样子 */
const FAKE_CARD = Object.freeze({ name: '\u0001名', description: '\u0001述', personality: '\u0001性', scenario: '\u0001景', mesExample: '\u0001例' });

const macroCtx = (card, now) => ({ user: READER_NAME, char: card?.name ?? '', description: card?.description ?? '', personality: card?.personality ?? '', scenario: card?.scenario ?? '',
    mesExamples: card?.mesExample ?? '', persona: '', chat: [], variables: { local: {}, global: {} }, outlets: {}, now, seed: 'book', stableRandom: true });

/**
 * 预设的条目算成文字，分成两堆：shared 和角色无关（每个角色算出来都一样，放在原文前面当共同前缀）、own 和角色有关（放在角色设定后面）。
 * 不去认「哪些宏和角色有关」（{{setvar::x::{{char}}}} 之后别的条目再 {{getvar::x}} 就认不出来），直接拿真卡和假卡各算一遍，结果不一样的就是有关。
 * 两遍都按原来的顺序从头算，所以前面条目里 setvar 的变量后面照样读得到，和排到哪无关。
 * 随机宏按条目固定（stableRandom）、时间用传进来的 now：同一批里几个人算出来才一样。
 * preset = reading-presets.js bookPresetForRequest 的结果（只有启用的文字条目）。
 */
function presetTexts(preset, card, now) {
    const run = c => {
        const ctx = macroCtx(c, now);
        const texts = preset.texts.map(t => noTemplate(substitute(t, ctx)).trim());
        return { ctx, texts };
    };
    const { ctx, texts } = run(card);
    const fake = run(FAKE_CARD).texts;
    return { ctx, shared: texts.filter((t, i) => t && t === fake[i]), own: texts.filter((t, i) => t && t !== fake[i]) };
}

/**
 * 这个角色是谁：卡的描述 / 性格 / 场景 / 示例对话 + 世界书【常驻】条目，别的什么都不带。
 * 世界书只留常驻的：没有聊天记录可扫；也不拿书的原文去触发，几万字里碰巧撞上关键词的条目和这本书没关系（先筛掉再扫，不然常驻条目的文字还会递归触发别的条目）。
 */
function roleText(card, entries, wi, ctx) {
    const sub = t => noTemplate(substitute(String(t ?? ''), ctx)).trim();
    const name = card?.name || 'Assistant';
    const part = (title, text) => (text ? `${title}\n${text}` : '');
    const about = [sub(card?.description), sub(card?.personality)].filter(Boolean).join('\n');
    const scene = sub(card?.scenario), examples = sub(String(card?.mesExample ?? '').replace(/<START>/gi, ''));
    const w = scanWorldInfo({ entries: prepareWorldEntries(entries).entries.filter(e => e?.constant), chat: [], settings: wi, substitute: t => substitute(String(t ?? ''), ctx) });
    const world = [w.before, w.after, ...w.anTop, ...w.anBottom, ...w.examplesBefore, ...w.examplesAfter, ...w.depth.map(d => d.content)].map(s => noTemplate(s).trim()).filter(Boolean).join('\n');
    return [`你就是${name}。`, part(`关于${name}：`, about), part('背景：', scene), part(`${name}平时说话的样子：`, examples), part('其他设定：', world)].filter(Boolean).join('\n\n');
}

/** 这一批原文，按自然段编号 */
export function batchText(segs, paras, step) {
    const lines = [];
    for (let i = step.from; i < step.to; i++) lines.push(`[${i - step.from + 1}] ${paraText(segs, paras[i])}`);
    return lines.join('\n');
}

/** 从最近的往回装，装到 max 字为止；返回按原来的顺序排的那些行 */
function newestFit(lines, max) {
    const out = [];
    let used = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        used += lines[i].length + 1;
        if (used > max) break;
        out.unshift(lines[i]);
    }
    return out;
}

/** 原文片段截短成一行（去掉自带的「」，外面会再括一层）。书架「查看」里列段评也用 */
export const quoteClip = (q, n) => clip(oneLine(q).replace(/[「」]/g, ''), n);

/**
 * 这个角色在这本书里以前写过的（不管哪一批）：一行一条「原文片段」→ 它写的话。超过 OWN_PAST_CHARS 只留最近写的。
 */
export function ownPastLines(c, cardId, max = OWN_PAST_CHARS) {
    return newestFit(c.items.filter(x => x.card === cardId).map(x => `「${quoteClip(x.q, 40)}」${oneLine(x.text)}`), max);
}

/**
 * 落在这一批原文里的、别人写的评论：别的角色的段评 + 用户在划线上写的备注（highlights 是这本书现有的划线，不另存一份）。
 * 写成和模型自己要写的一样的格式（[编号]「片段」谁：话），它能对着编号看到那句在哪。
 */
export function othersLines({ comments, highlights, cardId, paras, step, max = OTHERS_CHARS }) {
    const rows = [];
    const add = (x, who, text, whole) => {
        const i = paraAt(paras, { seg: x.from.floor, off: x.from.offset });
        if (i < step.from || i >= step.to) return;
        rows.push({ at: x.at ?? 0, line: `[${i - step.from + 1}]${whole ? '' : `「${quoteClip(x.q, 40)}」`} ${who}：${oneLine(text)}` });
    };
    for (const x of comments.items) if (x.card !== cardId) add(x, comments.names[x.card] || '另一个人', x.text, x.para === true);
    for (const x of Array.isArray(highlights) ? highlights : []) if (typeof x.note === 'string' && x.note) add(x, READER_NAME, x.note, false);
    rows.sort((a, b) => a.at - b.at);
    return newestFit(rows.map(r => r.line), max);
}

/** 请它写几条：大约三千字一条，一批 3–30 条（只是说给它听的数，多写少写都收） */
export const wantedCount = chars => Math.min(30, Math.max(3, Math.round(chars / 3000)));

/**
 * 写段评的一次请求（types.js「请求」①–⑤）：
 *   system ① 预设里和角色无关的条目
 *   system ② 这一批原文
 *   user   ③ 角色设定、预设里和角色有关的条目 → ④ 自己以前写的、别人写的 → ⑤ 固定的输出格式（放最后：离得最近，最不容易忘）
 * 为什么原文在角色设定【前面】：同一批几个人紧挨着发，上游的提示缓存只认「从头开始一样」的部分。①② 对每个人逐字节相同，几万字原文就只有第一个人付全价。
 * 为什么 ①② 是 system、后面全在一条 user 里：openai-shared.js cacheBreakpoints 把断点标在「开头那一串 system」的末尾，正好落在原文后面。
 * @param {{preset: Object, card: Object, entries: Object[], wi: Object, now: Date, title: string, segs: string[], paras: Object[], step: {from: number, to: number}, own: string[], others: string[]}} o
 *        entries = books.js entriesForCard 的结果；wi = worldinfo.js effectiveWiSettings 的结果；now：同一批里几个人给同一个时刻；own / others = ownPastLines / othersLines
 */
export function commentMessages({ preset, card, entries, wi, now, title, segs, paras, step, own, others }) {
    let chars = 0;
    for (let i = step.from; i < step.to; i++) chars += paras[i].end - paras[i].start;
    const p = presetTexts(preset, card, now);
    const name = card?.name || 'Assistant';
    const parts = [roleText(card, entries, wi, p.ctx), ...p.own];
    if (own.length) parts.push(`你读这本书时以前写过的段评：\n${own.join('\n')}`);
    if (others.length) parts.push(`上面这段原文里，别人已经写了的评论（${READER_NAME}是和你一起读这本书的人）：\n${others.join('\n')}`);
    parts.push([
        `你是${name}，刚读完上面这段原文。现在写你的段评，按下面的格式：`,
        '- 每条单独占一行，开头写它评的是哪一段的编号：[编号] 评论',
        '- 只想评其中某一句时，在编号后面用「」抄那句里的一小段原文（一字不差，十来个字就够）：[编号]「原文片段」评论',
        `- 这一段大约写 ${wantedCount(chars)} 条，多几条少几条都可以；前面另外说了写多少条的，听前面的。`,
        '- 只输出这些行。不要开场白、总结、状态栏、标签、代码块，即使前面的设定和要求里有这些格式也不要。',
    ].join('\n'));
    return messagesOf([p.shared.join('\n\n'), `《${cleanTitle(title) || '未命名'}》的一段原文，按自然段编了号（每段开头的 [数字] 是编号，不是原文）：\n${batchText(segs, paras, step)}`], parts);
}
/** 前面几条 system（空的不要）+ 最后一条 user */
const messagesOf = (systems, parts) => [...systems.filter(Boolean).map(content => ({ role: 'system', content })), { role: 'user', content: parts.join('\n\n') }];

/** 段评太多放不下时均匀地抽掉一些（不是只留最后的）：总书评要顾到整本书的开头和结尾 */
function thin(lines, max) {
    const total = lines.reduce((n, l) => n + l.length + 1, 0);
    if (total <= max) return lines;
    const keep = max / total;
    let acc = 0, used = 0;
    return lines.filter(l => {
        acc += keep;
        if (acc < 1) return false;
        acc -= 1;
        used += l.length + 1;
        return used <= max;
    });
}

/** 目录 → 一行一个标题；太多就掐掉中间。认不出章节、按字数分段的书（reading.js buildBook：标题全是「第 N 段」）= ''，这种目录什么都没说 */
function tocLines(toc) {
    const titles = toc.map(e => oneLine(e?.t)).filter(Boolean);
    if (titles.every(t => /^第 \d+ 段$/.test(t))) return '';
    let lines = titles.map(t => clip(t, REVIEW_TOC_TITLE));
    const half = Math.floor(REVIEW_TOC_LINES / 2);
    if (lines.length > REVIEW_TOC_LINES) lines = [...lines.slice(0, half), '……（中间略）', ...lines.slice(-half)];
    return lines.join('\n');
}

/**
 * 全书最后 max 字以内的原文：从末尾往前整段整段地装，所以一定从段落开头起。
 * 只有装到的还不到一半、下一段又放不下（一段就有上万字的书）时，才从那一段里某个句末之后接着取。
 * @returns {{text: string, whole: boolean}}  whole = 整本都装下了
 */
function bookTail(segs, max = REVIEW_TAIL_CHARS) {
    const paras = bookParas(segs);
    const lines = [];
    let used = 0, i = paras.length - 1;
    for (; i >= 0; i--) {
        const line = paraText(segs, paras[i]);
        if (used + line.length + 1 > max) {
            if (used < max / 2) {
                const cut = line.slice(used + 1 - max).replace(/^[\udc00-\udfff]/, '');
                const end = /[。！？!?…]+[”」』"']*|\.["']?\s/.exec(cut);
                lines.push((end && cut.slice(end.index + end[0].length).trim()) || cut);
            }
            break;
        }
        lines.push(line);
        used += line.length + 1;
    }
    return { text: lines.reverse().join('\n'), whole: i < 0 };
}

/**
 * 写总书评的一次请求：预设条目 → 角色设定 → 书名和目录 → 它自己写的全部段评（按书里的顺序，带原文片段）→ 全书结尾的原文 → 固定的输出要求。
 * 不发整本原文、不发别人的。
 * 一条段评都没有 = null。参数同 commentMessages，comments = 这本书的评论记录，segs / toc = 书的正文记录。
 */
export function reviewMessages({ preset, card, entries, wi, now, title, segs = [], toc = [], comments, cardId }) {
    const mine = comments.items.filter(x => x.card === cardId).sort((a, b) => a.from.floor - b.from.floor || a.from.offset - b.from.offset);
    if (!mine.length) return null;
    const lines = thin(mine.map(x => `「${quoteClip(x.q, 60)}」${oneLine(x.text)}`), REVIEW_INPUT_CHARS);
    const p = presetTexts(preset, card, now);
    const book = cleanTitle(title) || '未命名';
    const chapters = tocLines(toc), tail = bookTail(segs);
    return messagesOf([p.shared.join('\n\n')], [
        roleText(card, entries, wi, p.ctx), ...p.own,
        `你刚读完《${book}》。${chapters ? `它的目录：\n${chapters}` : ''}`,
        `这些是你边读边写下的段评（按书里的顺序，「」里是当时评的原文）：\n${lines.join('\n')}`,
        ...(tail.text ? [`${tail.whole ? '全书的原文' : '全书的最后一部分原文（前面的不再重复）'}：\n${tail.text}`] : []),
        `你是${card?.name || 'Assistant'}。现在把你的那些段评合成一篇你对《${book}》的总书评。第一行单独写标记 ${REVIEW_MARK}（一字不差），从下一行起写书评正文。除了这个标记和正文什么都不要输出：不要标题、状态栏、别的标签、代码块，即使前面的设定和要求里有这些格式也不要。`,
    ]);
}

/** 总书评的回复要以它开头：没有它的回复（拒答、跑题）不当书评存，免得盖掉原来那篇 */
export const REVIEW_MARK = '[总书评]';

/**
 * 这一行以标记开头 → 这一行里标记后面的文字；不是 → null。认得宽：三种方括号、前面的加粗 / 标题记号、后面的冒号。
 * 只用字符串查找、不写会回溯的正则（模型失控时一行可能是一大串空格）。
 */
function afterMark(line) {
    let i = 0;
    while (i < line.length && (line[i] === '*' || line[i] === '#' || line[i] === '>' || line[i] === '-' || !line[i].trim())) i++;
    const s = line.slice(i);
    if (!s || !'[【［'.includes(s[0])) return null;
    const end = s.slice(0, 20).search(/[\]】］]/);
    if (end < 0 || s.slice(1, end).trim() !== REVIEW_MARK.slice(1, -1)) return null;
    let rest = s.slice(end + 1).trimStart();
    if (rest.startsWith('**')) rest = rest.slice(2).trimStart();
    if (rest[0] === ':' || rest[0] === '：') rest = rest.slice(1).trimStart();
    return rest.startsWith('**') ? rest.slice(2) : rest;
}

const unfence = t => t.replace(/^```[^\n]*\n([\s\S]*?)\n?```$/, '$1');

/** 总书评的回复 → 要存的文字：去掉思考，取第一个行首标记之后的全部（不含标记），去掉包着的代码围栏；没有标记 / 后面是空的 = ''（没写出来） */
export function parseReview(reply) {
    const lines = unfence(stripThinking(String(reply ?? '')).trim()).split(/\r\n|[\n\r\u2028\u2029]/);
    for (let i = 0; i < lines.length; i++) {
        const rest = afterMark(lines[i]);
        if (rest === null) continue;
        let body = [rest, ...lines.slice(i + 1)].join('\n').trim();
        // 标记写在代码块里面、前头还有废话：开头那行围栏跟着废话丢了，剩一个落单的收尾
        if (body.endsWith('```') && body.split('```').length % 2 === 0) body = body.slice(0, -3).trim();
        return cleanReviewText(unfence(body));
    }
    return '';
}

// ═══════════════════════════ 五、解析段评、钉回书里 ═══════════════════════════

// 行首的编号：[12] / ［12］ / 【12】，也认 [第12段]、[12-14]（按第一个算）、前面带 - * 或加粗。没有括号的（「12 年后……」）不认。
// 两处 \s* 之间一定隔着一个必须出现的字（可有可无的「第」「段」「：」把后面的空白一起括进去）：写成 \s*第?\s* 的话一大段空格有平方种分法，模型失控吐空格时能卡住页面
const LINE = /^\s*(?:[-*•>]\s*)?(?:\*\*)?[[［【]\s*(?:第\s*)?(\d{1,6})\s*(?:段\s*)?(?:[-–—~～、,，]\s*\d{1,6}\s*(?:段\s*)?)?[\]］】](?:\*\*)?\s*(?:[:：]\s*)?(.*)$/;
/** 一行最多看几个字、最多看几行（模型失控时不至于算很久） */
const LINE_CHARS = 5000, LINES_MAX = 2000;

/** 开头的「……」（『』同样；里面还有一层也数得对）→ {q, rest}；不是以它开头 / 没闭合 = null */
function leadingQuote(s) {
    const close = { '「': '」', '『': '』' }[s[0]];
    if (!close) return null;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        if (s[i] === s[0]) depth++;
        else if (s[i] === close && --depth === 0) return { q: s.slice(1, i), rest: s.slice(i + 1).replace(/^[\s:：,，—\-→]+/, '') };
    }
    return null;
}

/**
 * 模型的回复 → [{n: 编号, frag: 原句片段（'' = 评整段）, soft?: true, text}]。只管写法，不管编号对不对得上。
 *   · 编号后面空着、话写在下一行的，接上；别的没有编号的行（开场白、总结）丢掉。
 *   · 片段用「」『』括；写成 “……” 的可能只是评论自己带引号，所以标 soft：在原文里找得到才当片段，找不到就当评论的一部分。
 *   · 只写了一个「……」、后面没有话：那就是评论本身。
 *   · 开头带自己名字（「小雨：……」）的去掉名字。
 */
export function parseCommentReply(reply, { charName = '' } = {}) {
    const out = [];
    let pending = null;   // 上一行只有编号（和片段）
    const push = (n, frag, text, soft) => {
        let t = text.trim().replace(/\*\*$/, '');
        for (const c of ['：', ':']) if (charName && t.startsWith(charName + c)) t = t.slice(charName.length + 1).trim();
        t = cleanCommentText(t, REPLY_COMMENT_CHARS);
        if (t) out.push({ n, frag, text: t, ...(soft ? { soft: true } : {}) });
    };
    // 单独的 \r、U+2028 / 2029 也当换行：正则的「.」不认它们，留在行里会让上面的「(.*)$」配不上、一直往回试
    for (const raw of stripThinking(String(reply ?? '')).split(/\r\n|[\n\r\u2028\u2029]/).slice(0, LINES_MAX)) {
        if (out.length >= REPLY_COMMENTS_MAX) break;
        const line = raw.slice(0, LINE_CHARS);
        const m = LINE.exec(line);
        if (!m) {
            if (pending && line.trim()) { push(pending.n, pending.frag, line, false); pending = null; }
            continue;
        }
        if (pending?.frag) push(pending.n, '', pending.frag, false);   // 「……」后面一直没有话：它就是评论
        pending = null;
        const n = Number(m[1]);
        const q = leadingQuote(m[2]);
        if (q) { if (q.rest) push(n, q.q, q.rest, false); else pending = { n, frag: q.q }; continue; }
        const s = /^[“"]([^”"]{2,200})[”"][\s:：,，]*(.+)$/.exec(m[2]);
        if (s) { push(n, s[1], m[2], true); out.at(-1).softText = s[2].trim(); continue; }
        if (m[2].trim()) push(n, '', m[2], false); else pending = { n, frag: '' };
    }
    if (pending?.frag && out.length < REPLY_COMMENTS_MAX) push(pending.n, '', pending.frag, false);
    return out;
}

/** 比对用：去掉空白和引号，全角标点换成半角、字母小写——模型抄原文时最常走样的就是这些。at[i] = 第 i 个字在原文里的位置 */
const HALF = { '，': ',', '。': '.', '！': '!', '？': '?', '：': ':', '；': ';', '（': '(', '）': ')', '～': '~' };
function loose(s) {
    let t = '';
    const at = [];
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (/[\s“”"‘’'「」『』]/.test(c)) continue;
        t += HALF[c] ?? (c >= 'A' && c <= 'Z' ? c.toLowerCase() : c);
        at.push(i);
    }
    return { t, at };
}

/** 片段在这个自然段里的位置 {start, end}（段内）：正好一处才算；找不到 / 好几处 = null。中间用「……」省略的，拿省略号隔开的最长那截找 */
export function locateFragment(para, frag) {
    const p = loose(para);
    const longest = frag.split(/…+|\.{3,}/).sort((a, b) => b.length - a.length)[0];
    for (const f of new Set([frag, longest])) {
        const t = loose(f).t;
        if (t.length < 2) continue;
        const i = p.t.indexOf(t);
        if (i < 0) continue;
        if (p.t.indexOf(t, i + 1) >= 0) return null;
        return { start: p.at[i], end: p.at[i + t.length - 1] + 1 };
    }
    return null;
}

/**
 * 解析出来的评论 → 要存的段评（BookComment）。编号不在这一批里的丢掉；片段钉不住的退回整段（para: true）；同一段里一样的话只留一条。
 * 整段超过 MAX_QUOTE 字的只圈开头那么多（和划线同一个上限：q 不能太大）。
 * @param {{n: number, frag: string, text: string}[]} parsed
 * @param {{segs: string[], paras: Object[], step: {from: number, to: number}, cardId: string, newId: () => string, now: number}} o
 */
export function placeComments(parsed, { segs, paras, step, cardId, newId, now }) {
    const out = [], seen = new Set();
    for (const c of parsed) {
        const i = step.from + c.n - 1;
        if (c.n < 1 || i >= step.to) continue;
        const p = paras[i], whole = paraText(segs, p);
        const hit = c.frag ? locateFragment(whole, c.frag) : null;
        const text = c.soft && hit && c.softText ? c.softText : c.text;
        const k = `${i}\n${text}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const start = p.start + (hit ? hit.start : 0);
        const end = Math.min(hit ? p.start + hit.end : p.end, start + MAX_QUOTE);
        out.push({ id: newId(), from: { floor: p.seg, swipe: 0, offset: start }, to: { floor: p.seg, swipe: 0, offset: end },
            q: segs[p.seg].slice(start, end), card: cardId, text, at: now, ...(hit ? {} : { para: true }) });
    }
    return out;
}

// ═══════════════════════════ 六、手机私聊里带的那段 ═══════════════════════════

// 一句话要管住各种情况（只有你写的、只有对方写的、都有），所以不说「你读过这些书」——只有对方备注的书，你不一定读过
const NOTES_HEAD = '（下面是和书有关的笔记：标着「你写的」的是你自己写的，标着「对方写的」的是正在和你聊天的人写的。「」里是当时评的原文；自然聊到时可以提，不必复述。）';
const NOTES_MINE = '你写的段评：', NOTES_USER = '对方写的：';

/**
 * 会话上勾了书评的书 → 放进这次私聊请求最后那条 system 的一段文字（phone-prompt.js args.bookReviews）。没有东西可带 = ''（请求逐字节不变）。
 * 每本书：这个角色自己的总书评 + 它的全部段评 + 用户写的总书评 + 用户在划线上写的全部备注（都按书里的顺序，原文片段截短）。哪样没有就没有那一段，全都没有的书整本不出现（连书名也没有）。别的角色的不带。
 * max 是保险：角色的总书评先占，再是用户的总书评；剩下的地方几本书的段评和备注放在一起，从最近写的往回装，装不下的（最旧的）丢掉。
 * @param {{title: string, review: string, mine: Object[], user?: Object[], userReview?: string}[]} books   mine = 这个角色的段评；user = 带备注的划线；userReview = 用户写的总书评
 */
export function bookNotesText(books, max = NOTES_MAX) {
    let left = max - NOTES_HEAD.length;
    const take = n => (n <= left ? ((left -= n), true) : false);
    const flat = s => s.replace(/\s*\n\s*/g, ' ');
    const blocks = books.filter(b => b.review || b.mine.length || b.user?.length || b.userReview).map(b => {
        const head = `《${cleanTitle(b.title) || '未命名'}》`;
        const review = b.review ? `你写的总书评：${flat(b.review)}` : '';
        const ok = take(head.length + NOTES_MINE.length + NOTES_USER.length + 3);   // 书名和两行小标题先占好地方
        return { head, ok, review: ok && review && take(review.length + 1) ? review : '', userReview: b.userReview ? `对方写的总书评：${flat(b.userReview)}` : '', kept: [], keptUser: [], mine: b.mine, user: b.user ?? [] };
    }).filter(b => b.ok);
    // 另走一遍：用户的一篇可以很长，别让前一本的把后一本里角色自己的总书评挤掉
    for (const b of blocks) if (b.userReview && !take(b.userReview.length + 1)) b.userReview = '';
    const line = (x, text) => `「${quoteClip(x.q, 40)}」${oneLine(text)}`;
    const rows = blocks.flatMap(b => [...b.mine.map(x => ({ to: b.kept, x, line: line(x, x.text) })), ...b.user.map(x => ({ to: b.keptUser, x, line: line(x, x.note) }))]);
    for (const r of rows.sort((p, q) => (q.x.at ?? 0) - (p.x.at ?? 0))) {
        if (!take(r.line.length + 1)) break;
        r.to.push(r);
    }
    const lines = (title, kept) => (kept.length ? [title, ...kept.sort((p, q) => comparePos({ seg: p.x.from.floor, off: p.x.from.offset }, { seg: q.x.from.floor, off: q.x.from.offset })).map(r => r.line)] : []);
    const out = blocks.filter(b => b.review || b.userReview || b.kept.length || b.keptUser.length).map(b =>
        [b.head, ...(b.review ? [b.review] : []), ...lines(NOTES_MINE, b.kept), ...(b.userReview ? [b.userReview] : []), ...lines(NOTES_USER, b.keptUser)].join('\n'));
    return out.length ? [NOTES_HEAD, ...out].join('\n') : '';
}
