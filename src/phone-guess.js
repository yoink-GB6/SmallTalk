// 手机私聊里的「猜猜看」（猜东西的小游戏，2026-12-17）：纯逻辑——内置的谜底池子、会话 / 消息上字段的清洗、教模型的规则、隐藏标记的解析、
// 发给模型的那几行字、「偷看」露一个字。不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-guess.test.mjs）。
// 契约见 types.js 末尾「补记：猜猜看」，用法见 docs/NOTES.md「手机：猜猜看」。只 import phone-kind.js（叶子）。
//
// 玩法（用户定的）：不做单独的游戏界面，只有「开始」「揭晓」两张卡片，中间全是正常聊天。一个私聊同一时间最多一局。
//   用户出题：「+」面板「猜猜看」→ 表单（随机 / 自己写 + 可选一张图）→ 会话上记下这一局、聊天里一张开始卡片（不显示谜底）→ 照常让对方回；
//     发给模型的只有「我想好了一个东西，你来提问猜」——【进行中谜底绝不进任何发给模型的内容】。用户点「揭晓」→ 答案卡片（谜底 + 图），这时才发给模型。
//   角色出题：角色在回复里写 [出题:谜底] → 开始卡片（不显示谜底）；进行中每次请求末尾悄悄带一句提醒（含谜底，模型自己出的题它当然知道）；
//     角色写 [揭晓] → 答案卡片、结束。用户这边只能「偷看」露出谜底里的一个字（只在内存里，不告诉模型、不写存储）。
//
// 为什么卡片消息的 content 写成「[猜猜看]」：列表预览、引用、转发、收藏、搜索、旧页面看到的都是这个占位，谜底不会因为这些地方读了 content 而露出来；
//   发给模型的那一行由 guessPromptText 按 guess 字段现拼（不读 content）。名字以后改了，旧消息上的占位还是旧名字（只影响显示，无害）。

import { isGroupChat, isPrivateChat } from './phone-kind.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const clip = (s, n) => Array.from(String(s ?? '')).slice(0, n).join('');

/** 界面上的名字（所有界面文字、规则文案里的名字都从这里来；用户可能要改名） */
export const GUESS_NAME = 'Sphinx';   // 2026-12-17 用户定的名字（原来叫「猜猜看」）
/** 两种卡片消息的 content（占位，见文件头） */
export const GUESS_TOKEN = `[${GUESS_NAME}]`;
/** 谜底最长几个字（按码点） */
export const GUESS_ANSWER_MAX = 40;
/** 最多几问（规则和提醒里告诉模型的数；程序不数） */
export const GUESS_MAX_QUESTIONS = 20;

/**
 * 内置的谜底池子（「随机」从这里抽）：都是普通名词，不放真人、不放有版权的角色 / 作品 / 品牌。分几类只是为了好维护，抽的时候不分类。
 */
export const GUESS_POOL = Object.freeze([
    { cat: '动物', items: ['熊猫', '长颈鹿', '企鹅', '袋鼠', '刺猬', '章鱼', '蜗牛', '猫头鹰', '海豚', '骆驼', '松鼠', '乌龟', '孔雀', '狐狸', '蝴蝶', '大象', '仓鼠', '火烈鸟', '螃蟹', '萤火虫'] },
    { cat: '食物', items: ['饺子', '西瓜', '汤圆', '披萨', '冰淇淋', '火锅', '月饼', '爆米花', '寿司', '煎饼', '巧克力', '粽子', '棉花糖', '烤红薯', '奶茶', '包子', '榴莲', '蛋挞', '糖葫芦', '方便面'] },
    { cat: '日用品', items: ['雨伞', '牙刷', '枕头', '闹钟', '剪刀', '镜子', '钥匙', '台灯', '拖鞋', '保温杯', '梳子', '吹风机', '眼镜', '扫把', '指甲刀', '手电筒', '衣架', '橡皮擦', '订书机', '晾衣夹'] },
    { cat: '交通工具', items: ['自行车', '热气球', '潜水艇', '地铁', '直升机', '帆船', '火车', '滑板', '摩托车', '缆车', '救护车', '消防车', '独木舟', '雪橇', '三轮车'] },
    { cat: '自然', items: ['彩虹', '火山', '瀑布', '沙漠', '冰山', '闪电', '月亮', '流星', '雪花', '珊瑚礁', '仙人掌', '向日葵', '竹子', '蘑菇', '露珠'] },
    { cat: '乐器', items: ['钢琴', '小提琴', '吉他', '架子鼓', '笛子', '二胡', '口琴', '萨克斯', '竖琴', '古筝', '手风琴', '三角铁', '唢呐', '尤克里里', '琵琶'] },
    { cat: '运动', items: ['乒乓球', '篮球', '游泳', '跳绳', '滑雪', '羽毛球', '拔河', '射箭', '冲浪', '跳水', '踢毽子', '保龄球', '攀岩', '马拉松', '击剑'] },
]);
/** 摊平的池子（120 个，去重） */
export const GUESS_WORDS = Object.freeze([...new Set(GUESS_POOL.flatMap(c => c.items))]);

/** 随机抽一个（avoid = 现在显示着的那个：「换一个」不会抽回同一个） */
export function pickGuessWord(rand = Math.random, avoid = '') {
    const pool = GUESS_WORDS.filter(w => w !== avoid);
    return pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))] ?? GUESS_WORDS[0];
}

/** 谜底文字的规范化：压成一行、去首尾空白、最长 GUESS_ANSWER_MAX 字；不是字符串 / 空 = '' */
export function cleanGuessAnswer(v) {
    if (typeof v !== 'string') return '';
    return clip(v.replace(/\s+/g, ' ').trim(), GUESS_ANSWER_MAX).trim();
}

const cleanId = v => (isNonEmptyStr(v) && v.length <= 200 ? v : '');

// ═══════════════════════════ 存储字段 ═══════════════════════════

/**
 * PhoneSession.guess（进行中的这一局，只在进行中存在）的规范化：{by: 'me'|'char', answer, img?, at, mid}。
 *   by = 谁出的题；answer = 谜底文字（用户出题时可以是 ''，但那时必须有 img）；img = 用户出题时配的图（phoneimg: 的 id，只有 by 'me' 才有）；
 *   at = 开始时刻（毫秒）；mid = 开始卡片那条消息的 id（那条被删 = 这一局跟着没，见 guessGate）。
 * 不合格 = null（= 没有进行中的局）。
 */
export function normalizeSessionGuess(v) {
    if (!isObj(v) || (v.by !== 'me' && v.by !== 'char') || !Number.isFinite(v.at)) return null;
    const mid = cleanId(v.mid);
    if (!mid) return null;
    const answer = cleanGuessAnswer(v.answer);
    const img = v.by === 'me' ? cleanId(v.img) : '';
    if (!answer && !img) return null;
    return { by: v.by, answer, ...(img ? { img } : {}), at: v.at, mid };
}

/**
 * PhoneMessage.guess（两种卡片）的规范化：{kind: 'start'|'end', by: 'me'|'char', answer?, img?}。
 *   start：不带谜底（answer / img 一律丢掉——开始卡片上永远没有谜底）；
 *   end：answer = 谜底文字（可以是 ''，只有图时）；img 只有 by 'me' 才有。
 * 不合格 = null（调用方丢掉这个字段，消息本身留着，显示成「[猜猜看]」灰字气泡）。
 */
export function normalizeMessageGuess(v) {
    if (!isObj(v) || (v.kind !== 'start' && v.kind !== 'end') || (v.by !== 'me' && v.by !== 'char')) return null;
    if (v.kind === 'start') return { kind: 'start', by: v.by };
    const img = v.by === 'me' ? cleanId(v.img) : '';
    // stopped（只 by 'char'）：用户在小面板点了「中止游戏」出的答案卡片（发给模型的那行写明是对方中止的）
    return { kind: 'end', by: v.by, answer: cleanGuessAnswer(v.answer), ...(img ? { img } : {}), ...(v.by === 'char' && v.stopped === true ? { stopped: true } : {}) };
}

/** 这个会话进行中的那一局（不是私聊 / 没有 = null） */
export function guessOf(s) {
    return s && isPrivateChat(s) ? normalizeSessionGuess(s.guess) : null;
}

/** 开始卡片（by 'me' = 用户这边发的，role user；'char' = 角色这边，role assistant） */
export function guessStartMessage({ id, by, at }) {
    return { id, role: by === 'me' ? 'user' : 'assistant', content: GUESS_TOKEN, at, guess: { kind: 'start', by } };
}

/** 答案卡片：用户出题的局由用户揭晓（role user，带图）；角色出题的局由角色写 [揭晓]（role assistant） */
export function guessEndMessage({ id, by, at, answer, img, stopped = false }) {
    const a = cleanGuessAnswer(answer);
    const i = by === 'me' ? cleanId(img) : '';
    return { id, role: by === 'me' ? 'user' : 'assistant', content: GUESS_TOKEN, at, guess: { kind: 'end', by, answer: a, ...(i ? { img: i } : {}), ...(by === 'char' && stopped ? { stopped: true } : {}) } };
}

/**
 * 写会话的闸门（phone-store.js updateSession 每次写之前调，纯函数）：会话上有 guess，但它不是私聊、或者开始卡片（guess.mid）已经不在消息里了 → 去掉 guess。
 * 删开始卡片、清空聊天记录、从前面往后全删、重新生成换掉了角色那张开始卡片……都靠这一处让局跟着没。没变 = 原对象。
 */
export function guessGate(s) {
    if (!s || s.guess === undefined) return s;
    const g = normalizeSessionGuess(s.guess);
    const alive = g && !isGroupChat(s) && isPrivateChat(s) && (s.messages ?? []).some(m => m?.id === g.mid && m.guess?.kind === 'start');
    if (alive) return s;
    const { guess: _g, ...rest } = s;
    return rest;
}

/** 一个会话引用的图（phone-photo.js photoIdsOf 并进去）：进行中那一局的图 + 答案卡片上的图 */
export function guessImageIds(s) {
    const out = [];
    if (isNonEmptyStr(s?.guess?.img)) out.push(s.guess.img);
    for (const m of Array.isArray(s?.messages) ? s.messages : []) if (isNonEmptyStr(m?.guess?.img)) out.push(m.guess.img);
    return out;
}

// ═══════════════════════════ 发给模型 ═══════════════════════════

/**
 * 固定规则（第一条 system，phone-prompt.js fixedRules 的 guessRule；只在私聊拼，平时 / 自动请求一致；跟 PhoneRecord.rules.guess 走，默认开）。
 * 开关只管教不教：关着时用户照样能出题，回复里的标记照常解析（同引用消息）。
 */
export const GUESS_RULE = `可以和对方玩「${GUESS_NAME}」：对方想让你出题、或你自己想出题时，在回复里写 [出题:谜底]（对方看不到方括号里的字），之后对方提问你就照实回答、不说出谜底，但游戏期间照常聊天就好，可以打趣、闲聊、说题外话，不必每句都是问答；`
    + `闲聊不算一问，只有对方真的在猜 / 提问才算，最多${GUESS_MAX_QUESTIONS}问，对方猜中了或${GUESS_MAX_QUESTIONS}问用完，就写 [揭晓] 公布答案。`
    + `对方出题时你直接提问来猜就行，不用写标记，边猜边闲聊也可以。`;

/** 角色出题的局进行中，每次请求最后一条 system 里悄悄带的一句（只有 by 'char' 才带；用户出题时绝不带） */
export function guessNote(answer) {
    return `（你正在和对方玩「${GUESS_NAME}」：你出的题，谜底是「${cleanGuessAnswer(answer)}」。对方提问就照实回答，不要说出谜底，其余时候可以照常闲聊、打趣、说题外话（闲聊不算一问，只数真的在猜 / 提问的）；对方猜中了或${GUESS_MAX_QUESTIONS}问用完，就写 [揭晓]。）`;
}

/**
 * 用户在角色出题的局里点了「偷看」之后，下一次【用户亲手发的】请求里带一次的话（紧挨着 guessNote 之后；不说是哪个字）。
 * 「待告知」只记在内存里（phone-gen.js），带过一次就不再带；自动请求不带、也不消耗；「拼装」预览看得到但不消耗。
 */
export const GUESS_PEEK_NOTE = '（对方刚才偷看了一点点谜底。）';

/**
 * 卡片在发给模型的历史里的那一行（不读 content；用户出题的开始卡片里没有谜底）。不是卡片 = null。
 *   用户出题开始：「[猜猜看开始｜我心里想好了一个东西，你来提问猜它是什么]」
 *   角色出题开始：「[猜猜看开始｜你出的题，谜底已经想好]」（不重复谜底：谜底在最后的提醒里）
 *   结束：「[猜猜看结束｜我公布了谜底：X]」（用户揭晓）/「[猜猜看结束｜谜底公布：X]」（角色揭晓）/「[猜猜看结束｜对方中止了游戏，谜底公布：X]」（用户中止角色出的题）；
 *     只有图没有字时写「（一张图片）」（「猜猜看」处实际是 GUESS_NAME）
 */
export function guessPromptText(m) {
    const g = normalizeMessageGuess(m?.guess);
    if (!g) return null;
    if (g.kind === 'start') return g.by === 'me' ? `[${GUESS_NAME}开始｜我心里想好了一个东西，你来提问猜它是什么]` : `[${GUESS_NAME}开始｜你出的题，谜底已经想好]`;
    const a = g.answer || (g.img ? '（一张图片）' : '（没有写）');
    if (g.by === 'me') return `[${GUESS_NAME}结束｜我公布了谜底：${a}]`;
    return g.stopped ? `[${GUESS_NAME}结束｜对方中止了游戏，谜底公布：${a}]` : `[${GUESS_NAME}结束｜谜底公布：${a}]`;
}

// ═══════════════════════════ 回复里的标记 ═══════════════════════════

// 行里任何位置的 [出题:谜底] / [揭晓]（半角 / 全角括号、【】、中英文冒号都认）；[^\]］】\n]* 不跨行、不回溯成灾
const MARK = /[[［【]\s*(?:出题\s*[:：]([^\]］】\n]*)|(揭晓))\s*[\]］】]/g;
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ECHO = new RegExp(`^[[［【]\\s*${escRe(GUESS_NAME)}`, 'i');

/**
 * splitReply 用：一行（还没 cleanLine）里的标记一律去掉。
 * @returns {{line: string, marks: {kind: 'start'|'end', answer?: string, after: boolean}[]}}   after = 标记前面这行已经有字（卡片放在这行的气泡后面）
 */
export function stripGuessTokens(line) {
    const src = String(line ?? '');
    if (!/[[［【]\s*(?:出题|揭晓)/.test(src)) return { line: src, marks: [] };
    const marks = [];
    let out = '', last = 0;
    for (const m of src.matchAll(MARK)) {
        out += src.slice(last, m.index);
        last = m.index + m[0].length;
        const after = out.trim() !== '';
        marks.push(m[2] ? { kind: 'end', after } : { kind: 'start', answer: cleanGuessAnswer(m[1]), after });
    }
    out += src.slice(last);
    return { line: marks.length ? out.replace(/\s{2,}/g, ' ') : src, marks };
}

/** 流式中没写完的那一行像是标记的开头（「[出」「[出题:苹」「[揭」）：先不当「正在输入」的内容交出去 */
export const isGuessTokenPrefix = pending => /^[[［【]\s*(?:出题?(?:\s*[:：][^\]］】\n]*)?|揭晓?)$/.test(String(pending ?? ''));

/** 模型照抄历史里的「[猜猜看开始｜…]」「[猜猜看结束｜…]」这种行：不是聊天，不变成气泡 */
export const isGuessEchoLine = line => ECHO.test(String(line ?? '').trim());

/**
 * 回复里的标记按顺序执行（phone-store.js appendReply 的事务里，按现读的会话调）：
 *   [出题:X]：现在没有进行中的局、X 不空 → 开一局（角色出题），在它的位置放开始卡片；已经有局（谁出的都一样）/ X 是空的 = 静默丢掉；
 *   [揭晓]：现在有进行中的、角色出题的局 → 在它的位置放答案卡片、结束；没有 / 是用户出题的 = 静默丢掉。
 * 同一条回复里先出题后揭晓也照顺序来（开了马上又结束）。
 * @param {{by: string, answer: string}|null} cur   现在进行中的局（已经去掉了「开始卡片要被重新生成换掉」的情况）
 * @param {{kind: string, answer?: string, index: number}[]} marks
 * @returns {{cards: {kind: 'start'|'end', answer?: string, index: number}[], changed: boolean, next: {answer: string, startCard: number}|null}}
 *   cards：要插的卡片（index = 插在这批第几个气泡前面）；changed = 局的状态变了；next = 最后开着的局（startCard = cards 里开始卡片的下标），null = 没有
 */
export function planGuessMarks(cur, marks) {
    let state = cur ? { by: cur.by, answer: cur.answer, startCard: -1 } : null;
    const cards = [];
    let changed = false;
    for (const mk of Array.isArray(marks) ? marks : []) {
        if (mk?.kind === 'start') {
            const a = cleanGuessAnswer(mk.answer);
            if (state || !a) continue;
            cards.push({ kind: 'start', index: mk.index });
            state = { by: 'char', answer: a, startCard: cards.length - 1 };
            changed = true;
        } else if (mk?.kind === 'end') {
            if (!state || state.by !== 'char') continue;
            cards.push({ kind: 'end', answer: state.answer, index: mk.index });
            state = null;
            changed = true;
        }
    }
    return { cards, changed, next: state && state.startCard >= 0 ? { answer: state.answer, startCard: state.startCard } : null };
}

// ═══════════════════════════ 偷看（只在界面上，不写存储、不发请求） ═══════════════════════════

/** 谜底里能露的位置（按码点；空白不算） */
export function peekPositions(answer) {
    return Array.from(String(answer ?? '')).map((ch, i) => (/\s/.test(ch) ? -1 : i)).filter(i => i >= 0);
}
/** 随机挑一个能露的位置；一个都没有 = -1 */
export function pickPeekPos(answer, rand = Math.random) {
    const ps = peekPositions(answer);
    return ps.length ? ps[Math.min(ps.length - 1, Math.floor(rand() * ps.length))] : -1;
}
/** 遮住的谜底：每个字一个「●」（长度如实），空白原样；pos 那一个字露出来（-1 = 全遮） */
export function maskAnswer(answer, pos = -1) {
    return Array.from(String(answer ?? '')).map((ch, i) => (/\s/.test(ch) ? ch : i === pos ? ch : '●')).join('');
}
