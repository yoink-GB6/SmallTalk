// 朋友圈（Moments）的纯逻辑（2026-11-29；契约 types.js 末尾「朋友圈」一节）。不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-moments.test.mjs）。
// 存储读写在 src/ui/phone/moments-store.js，生成和调度在 src/ui/phone/moments-gen.js 和 ui/phone/phone-auto.js（并进主动消息的那次检查）。
//
// 这又是一个会自动花模型额度的功能，所以这里凡是「轮到谁」「这一行算不算数」「还能不能再回」的判断都是「宁可不做」：
//   数据坏了、拿不准、超出上限 → 一律当不够资格 / 丢掉。要「现在几点」「随机数」「新 id」的函数都从参数拿，测试可以随便造。
//
// 谁是谁：帖子 / 评论 / 点赞的作者 by = 'me'（用户自己）或【卡 id】（角色）。用卡 id 不用会话 id：恢复备份时会话换新 id，卡有现成的映射（planBackupImport 的 maps.cards）；
//   一张卡只有一个会话（「好友」），所以卡 id 就认得出是哪个好友。
//
// 只 import phone-web.js（搜图气泡的地址清洗）和 phone-auto.js（时间、本地日期、模拟时间戳）：phone-reply.js / phone-prompt.js / phone-backup.js 都要 import 这里，反过来会成环。

import { cleanWebImg, parseSourced, BUILTIN_SOURCES } from './phone-web.js';
import { stripThinking } from './reasoning.js';
import { pad2 } from './util-small.js';
import { SKIP_TOKEN, SKIP_LINE, MARK_L, MARK_R, MARK_C } from './phone-marks.js';
import { isPrivateChat } from './phone-kind.js';   // 群聊不参与朋友圈（2026-11-30 拉群：群不是朋友圈里的角色，成员各自作为好友照旧参与）
import { localDay, phoneTimeText, simulatedAt, MOMENTS_KEEP_DEFAULT, MOMENTS_KEEP_MIN, MOMENTS_KEEP_MAX, momentsSettings } from './phone-auto.js';

export { MOMENTS_KEEP_DEFAULT, MOMENTS_KEEP_MIN, MOMENTS_KEEP_MAX, momentsSettings };

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** 不认识的字段原样保留（以后的版本加的），只挡 __proto__ 之类 */
function keepUnknown(out, src, known) {
    for (const k of Object.keys(src)) if (!known.has(k) && !BAD_KEYS.has(k) && !(k in out)) out[k] = src[k];
    return out;
}
const cut = (s, max) => Array.from(s).slice(0, max).join('');

// ═══════════════════════════ 常量（改规则多半只改这里） ═══════════════════════════

/** 存储键：一条记录放全部帖子（和几样只在本机的状态）。没用过朋友圈的人没有这个键 */
export const MOMENTS_KEY = 'phonemoments';
/** 最多留几条帖子（超出丢最老的，连同它的图）。只在写的时候裁（capMoments），读入不裁：恢复备份取并集时不能顺手删掉本机的 */
export const MAX_POSTS = 200;
/** 每条帖子最多留几条评论（超出丢最老的） */
export const MAX_COMMENTS = 50;
/** 读入时的兜底上限（坏数据 / 手改的备份撑大时不至于卡死页面） */
export const HARD_MAX_POSTS = 2000;
export const HARD_MAX_COMMENTS = 500;
/** 帖子正文 / 评论最长几个字（按码点） */
export const POST_TEXT_MAX = 1000;
export const COMMENT_TEXT_MAX = 300;
/** 用户一条帖子最多几张图（同发图片的一次最多 9 张） */
export const MAX_POST_PHOTOS = 9;
/** 同一条帖子下，同一个角色最多回几次（评论 + 回复别人的评论合计；点赞不算）。用户定的 2。回复【用户】的评论不算在内（2026-12-31：用户问的都要回，见 repliesBy） */
export const REPLIES_PER_POST = 2;
/** 一次「刷朋友圈」的回复里最多几条新帖、几个评论 / 点赞（合计） */
export const ROUND_MAX_POSTS = 1;
export const ROUND_MAX_REACTS = 3;
/** 一条帖子最多触发几个好友的反应请求（防呆：用户亲手触发的也要有上限） */
export const REACT_MAX_TARGETS = 30;
/** 待发的回应请求清单最多几条（防坏数据） */
export const PENDING_MAX = 60;
/** 新加的好友过多久才参与「刷朋友圈」的轮次（刚加就轮到太突兀；也让刷新页面、测试里刚加的好友不会立刻花钱） */
export const MOMENTS_FRIEND_MIN_AGE_MS = 2 * HOUR;
/**
 * 两次轮次（不管轮到谁）之间至少隔多久；一次检查最多一轮。这样一天的几轮会散开，而不是打开页面那一下全做完。
 * 2026-12-03 改成每个好友每天一轮之后从 2 小时缩到 30 分钟：2 小时一天最多 12 轮，好友多时轮不完；30 分钟理论上一天最多 48 轮
 * （实际还受「只在启动 / 从后台回来且距上次检查 ≥ 10 分钟时才检查」限制，页面没开就一轮都没有）。rounds.who 上限 WHO_MAX = 50 ≥ 48，同一天不会因为名单被挤掉而重复轮到。
 */
export const MOMENTS_ROUND_GAP_MS = 30 * MINUTE;
/** 「刷朋友圈」的请求里最多列几条帖子、每条最多列几条评论（最近的） */
export const PROMPT_MAX_POSTS = 15;
export const PROMPT_MAX_COMMENTS = 20;
/** 用户发帖 / 评论后各好友回应的时间：落在 [被回应的那条之后, 现在] 里、最多往回 3 分钟（看起来不是同一秒） */
export const REACT_WINDOW_MS = 3 * MINUTE;
/** rounds.who / lastRound 最多记几个卡 id（防坏数据撑大） */
export const WHO_MAX = 50;
/** 历史里朋友圈事件那一行的开头（也用来认出模型在聊天回复里照抄的这种行，phone-reply.js 丢掉它们） */
export const EVENT_PREFIX = '[朋友圈]';
/** 帖子在事件 / 列表里的摘要最长几个字 */
export const EXCERPT_MAX = 12;
/** 模型什么都不想做时回的那一行（和主动消息同一个写法；常量在 phone-marks.js，这里 re-export） */
export { SKIP_TOKEN };

// ═══════════════════════════ 规范化 ═══════════════════════════

/** 正文：去首尾空白、压掉三个以上的连续换行、最长 max 字；空 = '' */
export function cleanPostText(v, max = POST_TEXT_MAX) {
    if (!isStr(v)) return '';
    return cut(v.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), max).trim();
}
/** 一行的短文字（评论、角色发的帖子）：压成一行、去首尾空白、最长 max 字 */
export function cleanOneLine(v, max = COMMENT_TEXT_MAX) {
    if (!isStr(v)) return '';
    return cut(v.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim(), max).trim();
}

const validBy = v => v === 'me' || isNonEmptyStr(v);

/**
 * 一条评论：{id, by, text, at, re?, to?}；坏的 = null。
 *   re：回复的是哪条评论（评论 id）；to（2026-12-05）：被回复的是谁——'me'（用户）或卡 id。回复时和 re 一起写下（addComment），
 *   被回复的那条后来删了 / 滚出上限了也还知道是「回复谁」。旧数据没有 to：照旧按 re 现查（查不到 = 普通评论）。to 形状不对 = 丢掉这个字段（评论照留）。
 */
function normalizeComment(c) {
    if (!isObj(c) || !isNonEmptyStr(c.id) || !validBy(c.by) || !isNum(c.at)) return null;
    const text = cleanOneLine(c.text);
    if (!text) return null;
    const out = { id: c.id, by: c.by, text, at: c.at };
    if (isNonEmptyStr(c.re) && c.re !== c.id) out.re = c.re;
    if (validBy(c.to) && !BAD_KEYS.has(c.to)) out.to = c.to;
    return keepUnknown(out, c, new Set(['id', 'by', 'text', 'at', 're', 'to']));
}

/** 这条评论回复的是谁（'me' / 卡 id）；不是回复 = undefined。有 to 用 to；旧数据没有 to 就按 re 在 byId（这条帖子的评论 id → 评论）里现查 */
export function replyToOf(c, byId) {
    if (c?.to !== undefined) return c.to;
    return c?.re ? byId?.get(c.re)?.by : undefined;
}

const POST_KNOWN = new Set(['id', 'by', 'text', 'at', 'images', 'webimg', 'vis', 'likes', 'comments']);

/**
 * 一条帖子的规范化：不是对象 / 没有 id / 作者不对 / 时间不是数 → null；正文、图、搜图都没有（空帖）→ null。
 *   images（只有用户的帖子有）：'phoneimg:<id>' 的 id，去重、最多 9 张；webimg（只有角色的帖子有）：同 PhoneMessage.webimg（cleanWebImg）；
 *   vis（只有用户的帖子有）：看得见的卡 id 列表；没有 = 所有好友（含以后加的）；[] = 谁都看不见（只自己看）；
 *   likes：[{by, at}]，同一个人只留第一个；comments：坏的丢掉、id 重复的丢掉、按时间排（时间一样按原来的顺序）、最多 HARD_MAX_COMMENTS 条（最新的）。
 */
export function normalizePost(p) {
    if (!isObj(p) || !isNonEmptyStr(p.id) || !validBy(p.by) || !isNum(p.at)) return null;
    const mine = p.by === 'me';
    const text = mine ? cleanPostText(p.text) : cleanOneLine(p.text, POST_TEXT_MAX);
    const out = { id: p.id, by: p.by, text, at: p.at };
    if (mine && Array.isArray(p.images)) {
        const imgs = [...new Set(p.images.filter(isNonEmptyStr))].slice(0, MAX_POST_PHOTOS);
        if (imgs.length) out.images = imgs;
    }
    if (!mine && p.webimg !== undefined) { const w = cleanWebImg(p.webimg); if (w) out.webimg = w; }
    if (!out.text && !out.images && !out.webimg) return null;
    if (mine && Array.isArray(p.vis)) out.vis = [...new Set(p.vis.filter(isNonEmptyStr))];
    if (Array.isArray(p.likes)) {
        const seen = new Set(), likes = [];
        for (const l of p.likes) {
            if (!isObj(l) || !validBy(l.by) || !isNum(l.at) || seen.has(l.by)) continue;
            seen.add(l.by); likes.push({ by: l.by, at: l.at });
        }
        if (likes.length) out.likes = likes;
    }
    if (Array.isArray(p.comments)) {
        const ids = new Set(), list = [];
        p.comments.forEach((c, k) => { const n = normalizeComment(c); if (n && !ids.has(n.id)) { ids.add(n.id); list.push({ n, k }); } });
        list.sort((a, b) => a.n.at - b.n.at || a.k - b.k);
        const comments = list.map(x => x.n).slice(-HARD_MAX_COMMENTS);
        if (comments.length) out.comments = comments;
    }
    return keepUnknown(out, p, POST_KNOWN);
}

/** 帖子列表：坏的丢掉、id 重复的丢掉、按时间从旧到新排（一样按原来的顺序）、最多 HARD_MAX_POSTS 条（最新的） */
export function normalizePosts(list) {
    if (!Array.isArray(list)) return [];
    const ids = new Set(), out = [];
    list.forEach((p, k) => { const n = normalizePost(p); if (n && !ids.has(n.id)) { ids.add(n.id); out.push({ n, k }); } });
    out.sort((a, b) => a.n.at - b.n.at || a.k - b.k);
    return out.map(x => x.n).slice(-HARD_MAX_POSTS);
}

/** 今天的轮次用量 {day, used, who?} 的规范化；形状不对 = null（= 今天还没轮过） */
export function normalizeRounds(v) {
    if (!isObj(v) || !/^\d{4}-\d{2}-\d{2}$/.test(v.day ?? '')) return null;
    const used = isNum(v.used) && v.used > 0 ? Math.floor(v.used) : 0;
    const who = Array.isArray(v.who) ? [...new Set(v.who.filter(isNonEmptyStr))].slice(-WHO_MAX) : [];
    return { day: v.day, used, ...(who.length ? { who } : {}) };
}

/**
 * 待发的回应请求：[{kind: 'react'|'reply'|'mention', cardId, postId, commentId?}]，坏的丢掉，最多 PENDING_MAX 条。
 *   'mention'（2026-12-05）：被点名（评论 / 回复里 @ 到）或被别的角色回复的那个好友的一次请求；commentId = 点到它的那条评论（必须有）。
 *   这一种请求的回复【不再触发任何请求】（最多触发别人一次，见 mentionJobs）。
 */
export function normalizePending(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const j of list) {
        if (!isObj(j) || !['react', 'reply', 'mention'].includes(j.kind) || !isNonEmptyStr(j.cardId) || !isNonEmptyStr(j.postId)) continue;
        if (j.kind === 'mention' && !isNonEmptyStr(j.commentId)) continue;
        out.push({ kind: j.kind, cardId: j.cardId, postId: j.postId, ...(isNonEmptyStr(j.commentId) ? { commentId: j.commentId } : {}) });
        if (out.length >= PENDING_MAX) break;
    }
    return out;
}

const RECORD_KNOWN = new Set(['v', 'posts', 'readAt', 'rounds', 'lastRound', 'roundAt', 'pending']);

/**
 * 'phonemoments' 记录的规范化。不是对象 = null（还没有这条记录）。可选字段规范化后是空的就不写。不认识的字段原样保留。
 *   posts（内容）；readAt / rounds / lastRound / roundAt / pending（只在本机的状态，不进备份）。
 */
export function normalizeMoments(v) {
    if (!isObj(v)) return null;
    const out = { v: 1 };
    const posts = normalizePosts(v.posts);
    if (posts.length) out.posts = posts;
    if (isNum(v.readAt) && v.readAt > 0) out.readAt = v.readAt;
    const rounds = normalizeRounds(v.rounds);
    if (rounds) out.rounds = rounds;
    if (isObj(v.lastRound)) {
        const e = Object.entries(v.lastRound).filter(([k, t]) => isNonEmptyStr(k) && !BAD_KEYS.has(k) && isNum(t)).sort((a, b) => a[1] - b[1]).slice(-WHO_MAX);
        if (e.length) out.lastRound = Object.fromEntries(e);
    }
    if (isNum(v.roundAt) && v.roundAt > 0) out.roundAt = v.roundAt;
    const pending = normalizePending(v.pending);
    if (pending.length) out.pending = pending;
    return keepUnknown(out, v, RECORD_KNOWN);
}

/** 记录里没有任何东西了（可以整条删掉）：只剩 {v: 1} */
export const momentsEmpty = rec => !rec || Object.keys(rec).every(k => k === 'v');

/**
 * 写之前的裁剪：只留最新的 keep 条帖子（默认 MAX_POSTS；用户在「聊天设置」里可调，auto.keep）、每条最新的 MAX_COMMENTS 条评论。返回新记录（没变就是原对象）。
 * 被裁掉的帖子里的图由调用方按 momentsImageIds 前后对比、在同一个事务里删掉。
 */
export function capMoments(rec, keep = MAX_POSTS) {
    if (!rec?.posts) return rec;
    let changed = false;
    let posts = rec.posts;
    if (posts.length > keep) { posts = posts.slice(-keep); changed = true; }
    posts = posts.map(p => {
        if (!p.comments || p.comments.length <= MAX_COMMENTS) return p;
        changed = true;
        return { ...p, comments: p.comments.slice(-MAX_COMMENTS) };
    });
    return changed ? { ...rec, posts } : rec;
}

/** 记录里帖子引用的全部图片 id（用户的帖子才有图）。「谁引用谁删」和孤儿图判断用 */
export function momentsImageIds(rec) {
    const out = new Set();
    for (const p of Array.isArray(rec?.posts) ? rec.posts : []) for (const id of Array.isArray(p?.images) ? p.images : []) if (isNonEmptyStr(id)) out.add(id);
    return out;
}
/** 改之前 → 改之后，不再被引用的图（要在同一个事务里删的）。keep：别处还在用的 id（兜底，正常不会撞） */
export function droppedMomentImages(before, after, keep = new Set()) {
    const still = momentsImageIds(after);
    return [...momentsImageIds(before)].filter(id => !still.has(id) && !keep.has(id));
}

// ═══════════════════════════ 可见性 ═══════════════════════════

/**
 * 这个角色看不看得见这条帖子（连同它下面的评论、点赞）：
 *   角色发的帖子：所有好友都看得见（好友之间互相看得见）；用户的帖子：vis 没有 = 所有好友，有 = 只有勾了的。
 */
export function canSee(post, cardId) {
    if (!post || !isNonEmptyStr(cardId)) return false;
    if (post.by !== 'me') return true;
    return !Array.isArray(post.vis) || post.vis.includes(cardId);
}

/**
 * 这个角色在这条帖子下已经说了几句（评论 + 回复；点赞不算）。回复用户评论的那几条不算（2026-12-31）：回复的是谁看 replyToOf
 * （有 to 用 to，旧数据按 re 现查；查不到 = 普通评论，照算）。
 */
export function repliesBy(post, cardId) {
    const list = Array.isArray(post?.comments) ? post.comments : [];
    const byId = new Map(list.map(c => [c.id, c]));
    return list.filter(c => c.by === cardId && replyToOf(c, byId) !== 'me').length;
}
/** 还能不能在这条帖子下再说一句（同帖最多 REPLIES_PER_POST 次；回复用户的评论不受这条管，调用方自己放行） */
export const canReply = (post, cardId) => canSee(post, cardId) && repliesBy(post, cardId) < REPLIES_PER_POST;

// ═══════════════════════════ 时间线事件（并进每个角色平时的聊天历史） ═══════════════════════════

/** 帖子的摘要（事件里指代「哪一条」）：正文前 EXCERPT_MAX 字；没有字 = 「[图片]」 */
export function excerptOf(post) {
    const t = cleanOneLine(post?.text ?? '', POST_TEXT_MAX);
    if (!t) return '[图片]';
    const a = Array.from(t);
    return a.length > EXCERPT_MAX ? `${a.slice(0, EXCERPT_MAX).join('')}…` : t;
}
/**
 * 帖子的稳定编号（2026-12-03，聊天里让角色给某条朋友圈点赞 / 评论用）：帖子 id 的 FNV-1a 32 位哈希取模 36⁴，写成 4 位小写 base36（「k3x9」）。
 * 为什么用 id 派生、不存序号：编号【只由这条帖子自己的 id 决定】，别的帖子新增 / 删除 / 滚出保留窗口都不影响它，历史行逐字节不变（提示缓存）；
 *   不新增存储字段，备份 / 恢复不用管（恢复进来的帖子换了新 id，编号跟着变——那是另一台设备上的新历史，无所谓）。
 * 撞号（两条看得见的帖子编号相同）的概率很小；撞了时解析会因为「对不上唯一一条」而悄悄不做（chatMomentActions）。
 */
export function postCode(id) {
    let h = 0x811c9dc5;
    for (const ch of String(id ?? '')) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
    return (h % 1679616).toString(36).padStart(4, '0');
}
/** 事件行里跟在帖子后面的编号：「（编号 k3x9）」 */
const codeTag = p => `（编号 ${postCode(p.id)}）`;

/** 帖子附带的东西怎么说：用户的图「（配了 N 张图）」、角色搜的图「（配图：关键词）」 */
function attachText(post) {
    if (post.images?.length) return `（配了 ${post.images.length} 张图）`;
    if (post.webimg?.q) return `（配图：${post.webimg.q}）`;
    return '';
}

/**
 * 某个角色（viewer）能看见的全部朋友圈动态，每一件事一条事件（帖子、评论、点赞各一条），按时间排。
 * 【事件的文字只由这件事本身的数据决定】：之后新来的评论 / 点赞是新的一条事件，不会回头改旧的那一行——历史的前缀稳定，提示缓存命中得上。
 * 看不见的帖子（连同它下面的评论和点赞）一条都不出现。别的角色的人设、和用户的聊天都不进来：只有名字和公开的帖子 / 评论。
 * @param {Object|null} rec        'phonemoments' 记录（规范化过）
 * @param {string} viewer          这个角色的卡 id
 * @param {{userName: string, names?: Map<string, string>}} o   userName：发给模型的「我」的名字（profile.name，没有是「对方」）；names：卡 id → 卡名
 * @returns {{at: number, text: string}[]}
 */
export function momentEvents(rec, viewer, { userName, names = new Map() }) {
    const posts = Array.isArray(rec?.posts) ? rec.posts : [];
    const who = by => (by === viewer ? '我' : by === 'me' ? (userName || '对方') : (names.get(by) || '一位好友'));
    const whose = by => (by === viewer ? '我的' : `${who(by)}的`);
    const out = [];
    let k = 0;
    for (const p of posts) {
        if (!canSee(p, viewer)) continue;
        const body = p.text ? `：${cleanOneLine(p.text, POST_TEXT_MAX)}` : '';
        // 每一行都带这条帖子的稳定编号（postCode，2026-12-03）：角色在聊天里写 [朋友圈点赞:编号] 时指的就是它；帖子那行滚出窗口了，评论 / 点赞那行里也有
        const tag = codeTag(p);
        out.push({ at: p.at, k: k++, text: `${EVENT_PREFIX} ${who(p.by)}发了一条朋友圈${tag}${body}${attachText(p)}` });
        const ex = excerptOf(p);
        const byId = new Map((p.comments ?? []).map(c => [c.id, c]));
        for (const c of p.comments ?? []) {
            // 回复谁：有 to（2026-12-05 起的新评论）用 to，旧评论照旧按 re 现查——两者指向同一个人时拼出来的字一模一样（旧行逐字节不变，提示缓存）；
            // 区别只在被回复的那条删了以后：带 to 的仍写「回复 Y」，旧的退回「评论了」（和以前一样）
            const toBy = replyToOf(c, byId);
            const text = toBy !== undefined
                ? `${EVENT_PREFIX} ${who(c.by)}在${whose(p.by)}朋友圈「${ex}」${tag}下回复${toBy === viewer ? '我' : who(toBy)}：${c.text}`
                : `${EVENT_PREFIX} ${who(c.by)}评论了${whose(p.by)}朋友圈「${ex}」${tag}：${c.text}`;
            out.push({ at: c.at, k: k++, text });
        }
        for (const l of p.likes ?? []) out.push({ at: l.at, k: k++, text: `${EVENT_PREFIX} ${who(l.by)}赞了${whose(p.by)}朋友圈「${ex}」${tag}` });
    }
    return out.sort((a, b) => a.at - b.at || a.k - b.k).map(({ at, text }) => ({ at, text }));
}

/**
 * 聊天气泡和朋友圈事件合在一起按时间排（phone-prompt.js buildPhonePrompt 用；不改输入）。
 * 事件变成 {role: 'moment', content, at}；气泡保持原来的顺序，事件插在第一条时间比它晚的气泡前面（时间一样时气泡在前）。没有事件 = 原数组。
 */
export function mergeTimeline(messages, events) {
    const msgs = Array.isArray(messages) ? messages : [];
    if (!Array.isArray(events) || !events.length) return msgs;
    const out = [];
    let i = 0;
    for (const m of msgs) {
        while (i < events.length && events[i].at < (isNum(m?.at) ? m.at : 0)) { out.push({ role: 'moment', content: events[i].text, at: events[i].at }); i++; }
        out.push(m);
    }
    for (; i < events.length; i++) out.push({ role: 'moment', content: events[i].text, at: events[i].at });
    return out;
}

/** 聊天回复里模型照抄的朋友圈事件行（「[朋友圈] 我发了一条……」）：这种行不该变成气泡（phone-reply.js splitReply 丢掉它们） */
export const isMomentEchoLine = line => isStr(line) && line.trim().startsWith(EVENT_PREFIX);

// ═══════════════════════════ 未读 ═══════════════════════════

/**
 * 朋友圈的未读条数：角色发的新帖、角色给用户的帖子点的赞 / 写的评论、角色回复用户的评论，时间晚于 readAt 的。
 * （角色之间互相评论 / 点赞不算——那不是冲着用户来的。）
 */
export function momentsUnread(rec) {
    const read = isNum(rec?.readAt) ? rec.readAt : 0;
    let n = 0;
    for (const p of Array.isArray(rec?.posts) ? rec.posts : []) {
        if (p.by !== 'me' && p.at > read) n++;
        const byId = new Map((p.comments ?? []).map(c => [c.id, c]));
        for (const c of p.comments ?? []) {
            if (c.by === 'me' || c.at <= read) continue;
            if (p.by === 'me' || replyToOf(c, byId) === 'me') n++;
        }
        if (p.by === 'me') for (const l of p.likes ?? []) if (l.by !== 'me' && l.at > read) n++;
    }
    return n;
}

/** 最新一件事的时间（标已读时设成它；没有 = 0） */
export function latestAt(rec) {
    let t = 0;
    for (const p of Array.isArray(rec?.posts) ? rec.posts : []) {
        t = Math.max(t, p.at);
        for (const c of p.comments ?? []) t = Math.max(t, c.at);
        for (const l of p.likes ?? []) t = Math.max(t, l.at);
    }
    return t;
}

// ═══════════════════════════ 用户的操作（纯函数：返回新记录；不用变 = 原对象） ═══════════════════════════

const withPosts = (rec, posts) => {
    const next = { ...(rec ?? { v: 1 }) };
    if (posts.length) next.posts = posts; else delete next.posts;
    return next;
};
const mapPost = (rec, postId, fn) => {
    const posts = rec?.posts ?? [];
    const i = posts.findIndex(p => p.id === postId);
    if (i < 0) return rec;
    const np = fn(posts[i]);
    if (!np || np === posts[i]) return rec;
    const list = [...posts];
    list[i] = np;
    return withPosts(rec, list);
};

/**
 * 用户发一条帖子。visibleTo：null = 所有好友；数组 = 只给勾了的这几个（卡 id）。时间晚于现有的最后一条（保持从旧到新）。
 * @returns {{rec: Object, post: Object}|{error: string}}
 */
export function addUserPost(rec, { id, text, images = [], visibleTo = null, at }) {
    const t = cleanPostText(text);
    const imgs = [...new Set((Array.isArray(images) ? images : []).filter(isNonEmptyStr))];
    if (imgs.length > MAX_POST_PHOTOS) return { error: `一条朋友圈最多 ${MAX_POST_PHOTOS} 张图` };
    if (!t && !imgs.length) return { error: '写点什么，或者配张图' };
    if (Array.isArray(visibleTo) && !visibleTo.filter(isNonEmptyStr).length) return { error: '至少选一个能看见的好友' };
    const posts = rec?.posts ?? [];
    const last = posts.length ? posts[posts.length - 1].at : -Infinity;
    const post = { id, by: 'me', text: t, at: Math.max(at, last + 1) };
    if (imgs.length) post.images = imgs;
    if (Array.isArray(visibleTo)) post.vis = [...new Set(visibleTo.filter(isNonEmptyStr))];
    return { rec: withPosts(rec, [...posts, post]), post };
}

/**
 * 改自己帖子的文字（2026-12-20）：只改 text，id / at / 图 / 可见范围 / 赞 / 评论一概不动（at 不动 = 时间线次序不变）；
 * 改后没字了且没有图 = 报错（和发帖同一条规矩）；文字没变 = 原对象。只认用户自己的帖子。
 * 为什么不碰 pending：改文字不该让好友重新回应，已排队的回应请求照旧（它们按帖子 id 找帖子，读到的是新文字，无所谓）。
 * @returns {{rec: Object}|{error: string}}
 */
export function editPostText(rec, postId, text) {
    const p = (rec?.posts ?? []).find(x => x.id === postId);
    if (!p) return { error: '这条朋友圈已经不在了' };
    if (p.by !== 'me') return { error: '只能改自己发的朋友圈' };
    const t = cleanPostText(text);
    if (!t && !p.images?.length) return { error: '写点什么，或者配张图' };
    if (t === p.text) return { rec };
    return { rec: mapPost(rec, postId, x => ({ ...x, text: t })) };
}

/** 删一条帖子（连同评论、点赞；图由调用方按前后对比删）。不在 = 原对象 */
export function removePost(rec, postId) {
    const posts = rec?.posts ?? [];
    if (!posts.some(p => p.id === postId)) return rec;
    const next = withPosts(rec, posts.filter(p => p.id !== postId));
    const pending = normalizePending(next.pending).filter(j => j.postId !== postId);
    if (pending.length) next.pending = pending; else delete next.pending;
    return next;
}

/** 点赞 / 取消点赞（by 点过就取消）。返回 {rec, on} */
export function toggleLike(rec, postId, by, at) {
    let on = false;
    const next = mapPost(rec, postId, p => {
        const likes = p.likes ?? [];
        if (likes.some(l => l.by === by)) {
            const rest = likes.filter(l => l.by !== by);
            const { likes: _l, ...base } = p;
            return rest.length ? { ...base, likes: rest } : base;
        }
        on = true;
        return { ...p, likes: [...likes, { by, at: Math.max(at, p.at + 1) }] };
    });
    return { rec: next, on: next !== rec && on };
}

/**
 * 加一条评论（用户或角色；角色的「同帖最多 2 次」由调用方先查）。re：回复的是哪条评论（不在这条帖子下 = 当普通评论）。
 * 时间不早于帖子和这条帖子下已有的最后一条评论（+1），评论永远按时间接在后面。
 * @returns {{rec: Object, comment: Object|null}}
 */
export function addComment(rec, postId, { id, by, text, at, re }) {
    const t = cleanOneLine(text);
    if (!t) return { rec, comment: null };
    let comment = null;
    const next = mapPost(rec, postId, p => {
        const list = p.comments ?? [];
        const floor = Math.max(p.at, list.length ? list[list.length - 1].at : -Infinity) + 1;
        comment = { id, by, text: t, at: Math.max(isNum(at) ? at : floor, floor) };
        const target = isNonEmptyStr(re) ? list.find(c => c.id === re) : null;
        if (target) { comment.re = re; comment.to = target.by; }   // to（2026-12-05）：被回复的是谁，和 re 一起写
        return { ...p, comments: [...list, comment] };
    });
    return { rec: next, comment };
}

/** 删一条评论（回复它的评论留着，显示成普通评论）。不在 = 原对象 */
export function removeComment(rec, postId, commentId) {
    return mapPost(rec, postId, p => {
        const list = p.comments ?? [];
        if (!list.some(c => c.id === commentId)) return p;
        const rest = list.filter(c => c.id !== commentId);
        const { comments: _c, ...base } = p;
        return rest.length ? { ...base, comments: rest } : base;
    });
}

/**
 * 删好友时（这张卡已经没有任何会话了）：它发的帖子（连同下面所有评论）、它在别人帖子下的评论和点赞、轮次记录、给它的待发请求一起去掉。
 * 角色的帖子没有本机存的图（只有搜图的地址），所以这一步不会删图；用户帖子的 vis 里留着这个卡 id 不要紧（看不见的人不在了）。
 */
export function removeAuthor(rec, cardId) {
    if (!rec) return rec;
    const posts = (rec.posts ?? []).filter(p => p.by !== cardId).map(p => {
        let n = p;
        if (p.comments?.some(c => c.by === cardId)) {
            const rest = p.comments.filter(c => c.by !== cardId);
            const { comments: _c, ...base } = n;
            n = rest.length ? { ...base, comments: rest } : base;
        }
        if (p.likes?.some(l => l.by === cardId)) {
            const rest = p.likes.filter(l => l.by !== cardId);
            const { likes: _l, ...base } = n;
            n = rest.length ? { ...base, likes: rest } : base;
        }
        return n;
    });
    const next = withPosts(rec, posts);
    const pending = normalizePending(rec.pending).filter(j => j.cardId !== cardId);
    if (pending.length) next.pending = pending; else delete next.pending;
    if (rec.lastRound?.[cardId] !== undefined) {
        const { [cardId]: _x, ...rest } = rec.lastRound;
        if (Object.keys(rest).length) next.lastRound = rest; else delete next.lastRound;
    }
    if (rec.rounds?.who?.includes(cardId)) {
        const who = rec.rounds.who.filter(x => x !== cardId);
        next.rounds = { day: rec.rounds.day, used: rec.rounds.used, ...(who.length ? { who } : {}) };
    }
    return JSON.stringify(next) === JSON.stringify(rec) ? rec : next;
}

// ═══════════════════════════ 用户亲手触发的请求：会发几次、发给谁 ═══════════════════════════

/**
 * 一条用户帖子发出去后要给哪些好友各发一次「反应」请求：看得见它的好友，按传进来的顺序，最多 REACT_MAX_TARGETS 个。
 * @param {{vis?: string[]}} post      （或者只给 {vis}）
 * @param {string[]} friends           现在能聊的好友的卡 id（单聊、卡还在）
 */
export function reactionTargets(post, friends) {
    const list = [...new Set((Array.isArray(friends) ? friends : []).filter(isNonEmptyStr))];
    return list.filter(id => canSee({ by: 'me', vis: post?.vis }, id)).slice(0, REACT_MAX_TARGETS);
}

/**
 * 界面在「发布」按钮旁写「会发 N 次请求」用的 N：反应开关关着 = 0；否则 = 看得见的好友数（上限 REACT_MAX_TARGETS）。
 * @param {{visibleTo: string[]|null, friends: string[], react: boolean}} o   visibleTo：null = 所有好友
 */
export function reactionRequestCount({ visibleTo = null, friends = [], react = true }) {
    if (!react) return 0;
    return reactionTargets({ vis: Array.isArray(visibleTo) ? visibleTo : undefined }, friends).length;
}

/**
 * 用户刚写的这条评论要不要给某个角色发一次请求、发给谁：
 *   回复的是某个角色的评论 → 那个角色；不是回复、帖子是角色发的 → 发帖的角色；其余（用户在自己的帖子下自言自语、回复自己）→ null。
 *   那个角色还得看得见这条帖子、是现在能聊的好友。说满 2 次了也照发（2026-12-31：回复用户的评论不占上限）。
 * @returns {string|null} 卡 id
 */
export function replyTarget(post, comment, friends) {
    if (!post || !comment) return null;
    const target = comment.re ? (post.comments ?? []).find(c => c.id === comment.re) : null;
    const who = target ? (target.by !== 'me' ? target.by : null) : (post.by !== 'me' ? post.by : null);
    if (!who || !(Array.isArray(friends) && friends.includes(who))) return null;
    return canSee(post, who) ? who : null;
}

// ═══════════════════════════ 点名（@名字）和「被点到的人再来一次」（2026-12-05） ═══════════════════════════
// 评论 / 回复的内容里写「@名字」= 点名某个好友；程序在内容里认（不新增标记写法），认到的、或者角色回复的是另一个角色的评论 → 那个好友得到【一次】'mention' 请求。
// 防连锁（写死）：'mention' 请求的回复里再 @ 谁、再回复谁，都只显示、不再入队（moments-store.js applyActions 只在 kind 不是 'mention' 时才算 mentionJobs）。
// 用户自己评论里 @ 到的好友也是 'mention'（所以那一次同样不再往下触发）。

/** 一条评论最多点到几个人（多了只认前几个）；也是一次朋友圈请求里角色最多触发几个「被点到」的请求 */
export const MENTION_MAX = 2;

/**
 * 内容里「@名字」出现的位置：每个 @（半角 / 全角）后面紧跟着的、names 里【最长】的那个名字（「阿明」「阿明明」都在时 @阿明明 认后者）。
 * 中文没有词边界，「@阿明你好」也认「阿明」。只管文字，不管名字是谁的（界面高亮 / findMentions 共用）。
 * @param {string} text
 * @param {Iterable<string>} names
 * @returns {{start: number, end: number, name: string}[]}   start 指向 @，end 是名字末尾的下一个位置（UTF-16 下标）
 */
export function mentionSpans(text, names) {
    const s = String(text ?? '');
    const list = [...new Set([...(names ?? [])].filter(isNonEmptyStr).map(n => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
    const out = [];
    if (!list.length) return out;
    for (let i = 0; i < s.length; i++) {
        if (s[i] !== '@' && s[i] !== '＠') continue;
        const name = list.find(n => s.startsWith(n, i + 1));
        if (!name) continue;
        out.push({ start: i, end: i + 1 + name.length, name });
        i += name.length;
    }
    return out;
}

/**
 * 内容里 @ 到的好友（按出现顺序、去重；不检查看不看得见、是不是自己——那是 commentMentionTargets 的事）。
 * candidates：[{cardId, name}]，同一张卡可以有好几条（卡名、备注名）。一个名字对应好几张卡（同名）= 拿不准，这一处不认（宁可不触发）。
 * @returns {string[]} 卡 id
 */
export function findMentions(text, candidates) {
    const byName = new Map();
    for (const c of Array.isArray(candidates) ? candidates : []) {
        if (!isNonEmptyStr(c?.cardId) || !isNonEmptyStr(c?.name) || !c.name.trim()) continue;
        const n = c.name.trim();
        if (!byName.has(n)) byName.set(n, new Set());
        byName.get(n).add(c.cardId);
    }
    const out = [];
    for (const sp of mentionSpans(text, byName.keys())) {
        const ids = byName.get(sp.name);
        if (ids?.size !== 1) continue;
        const id = [...ids][0];
        if (!out.includes(id)) out.push(id);
    }
    return out;
}

/**
 * 这个好友能不能被这条评论「点到」：现在的好友、不是写这条评论的人、看得见这条帖子。
 * 用户写的评论：说满了也照样点得到（它回复用户不占上限，2026-12-31）；角色写的评论：还得没说满 REPLIES_PER_POST 句（满了被点到也回不了，不花这次钱）。
 */
const mentionable = (post, comment, id, friends) => isNonEmptyStr(id) && id !== 'me' && id !== comment?.by && Array.isArray(friends) && friends.includes(id)
    && (comment?.by === 'me' ? canSee(post, id) : canReply(post, id));

/**
 * 一条评论里 @ 到的、合格的好友（按出现顺序，最多 MENTION_MAX 个；不合格的不占名额）。exclude：已经因为别的原因要请求的（如被回复的那个），不重复。
 * @param {Object} post   评论所在的帖子（评论已经加进去之后的）
 * @param {Object} comment
 * @param {{friends: string[], candidates: {cardId: string, name: string}[], exclude?: string[]}} o
 * @returns {string[]}
 */
export function commentMentionTargets(post, comment, { friends, candidates, exclude = [] }) {
    if (!post || !comment) return [];
    return findMentions(comment.text, candidates).filter(id => !exclude.includes(id) && mentionable(post, comment, id, friends)).slice(0, MENTION_MAX);
}

/**
 * 角色在一次朋友圈请求里新写的评论 / 回复 → 要排的 'mention' 请求（纯函数；moments-store.js applyActions 在同一个事务里按写完之后的记录调）。
 *   每条新评论：它回复的是另一个角色（to 是卡 id）→ 那个角色；内容里 @ 到的合格好友 → 那几个（每条最多 MENTION_MAX 个）。
 *   整次请求合计最多 max 个（默认 MENTION_MAX）；同一个好友对同一条帖子只排一次（这次里重复的、清单里已经有一个 'mention' 排着的都跳过）。
 * 【调用方保证】：发出这些评论的那次请求本身不是 'mention'（最多触发别人一次）、「让好友回应」开着。
 * @param {Object} rec          写完之后的记录
 * @param {{postId: string, commentId: string}[]} made   这次新写的评论
 * @param {{friends: string[], candidates: {cardId: string, name: string}[], max?: number}} o
 * @returns {{kind: 'mention', cardId: string, postId: string, commentId: string}[]}
 */
export function mentionJobs(rec, made, { friends, candidates, max = MENTION_MAX }) {
    const out = [];
    const queued = new Set(normalizePending(rec?.pending).filter(j => j.kind === 'mention').map(j => `${j.cardId}\n${j.postId}`));
    for (const m of Array.isArray(made) ? made : []) {
        const post = (rec?.posts ?? []).find(p => p.id === m?.postId);
        const c = post?.comments?.find(x => x.id === m.commentId);
        if (!c) continue;
        const ids = [];
        if (c.to !== undefined && mentionable(post, c, c.to, friends)) ids.push(c.to);
        ids.push(...commentMentionTargets(post, c, { friends, candidates, exclude: ids }));
        for (const id of ids) {
            if (out.length >= max) return out;
            const key = `${id}\n${post.id}`;
            if (queued.has(key)) continue;
            queued.add(key);
            out.push({ kind: 'mention', cardId: id, postId: post.id, commentId: c.id });
        }
    }
    return out;
}

// ═══════════════════════════ 自动的「刷朋友圈」轮次 ═══════════════════════════

/** 今天的轮次用量（翻日了 / 没有 / 坏了 → 今天从 0 算） */
export function roundsToday(rounds, now) {
    const day = localDay(now);
    const r = normalizeRounds(rounds);
    return r && r.day === day ? { day, used: r.used, who: r.who ?? [] } : { day, used: 0, who: [] };
}

/**
 * 今天还有没轮到的好友吗（开关关着 = 0）。2026-12-03 起没有「每天总共几轮」：开着时 = 今天还没轮过的好友数（friends：现在的好友卡 id；不给就只看开关，返回 Infinity）。
 */
export function roundsRemaining(phoneRecord, rec, now, friends) {
    if (!momentsSettings(phoneRecord).on) return 0;
    if (!Array.isArray(friends)) return Infinity;
    const who = new Set(roundsToday(rec?.rounds, now).who);
    return new Set(friends.filter(c => !who.has(c))).size;
}

/**
 * 这次检查里轮到谁「刷朋友圈」（本地决定，不花钱；调用方只取第一个）。每一条都要满足：
 *   1. 朋友圈的自动轮次开着（auto.moments 不是 0；2026-12-03 起没有每天总轮数，每个好友每天最多一轮——第 4 条）；
 *   2. 距上一轮（不管轮到谁）至少 MOMENTS_ROUND_GAP_MS（一次检查最多一轮，一天的几轮散开）；
 *   3. 单聊、卡还在（不是「只能看」）；加好友已经过了 MOMENTS_FRIEND_MIN_AGE_MS；
 *   4. 今天还没轮到过它（同一天不重复）。
 * 排序：最久没轮到的优先（从没轮到过的最先），一样时按卡 id。同一张卡有好几个会话（恢复备份带来的）时只算一次，用最早建的那个。
 * 主动消息的总开关、这个好友的主动消息开关【不管】朋友圈（用户定的：朋友圈自己的开关 = auto.moments 设 0）。
 * @param {Object[]} sessions   规范化过的会话
 * @param {{now: Date, phoneRecord: Object|null, moments: Object|null, cardIds: Set<string>}} o
 * @returns {{cardId: string, sessionId: string}[]}
 */
export function roundCandidates(sessions, { now, phoneRecord, moments, cardIds }) {
    if (!momentsSettings(phoneRecord).on) return [];
    const t = now.getTime();
    if (isNum(moments?.roundAt) && t - moments.roundAt < MOMENTS_ROUND_GAP_MS) return [];
    const who = new Set(roundsToday(moments?.rounds, now).who);
    const last = isObj(moments?.lastRound) ? moments.lastRound : {};
    const byCard = new Map();
    const list = (Array.isArray(sessions) ? sessions : []).filter(Boolean)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || (a.id < b.id ? -1 : 1));
    for (const s of list) {
        if (!isPrivateChat(s) || !cardIds.has(s.cards[0])) continue;
        const cardId = s.cards[0];
        if (byCard.has(cardId) || who.has(cardId)) continue;
        const made = Date.parse(s.createdAt ?? '');
        if (!Number.isFinite(made) || t - made < MOMENTS_FRIEND_MIN_AGE_MS) continue;
        byCard.set(cardId, s.id);
    }
    return [...byCard].map(([cardId, sessionId]) => ({ cardId, sessionId }))
        .sort((a, b) => (isNum(last[a.cardId]) ? last[a.cardId] : -Infinity) - (isNum(last[b.cardId]) ? last[b.cardId] : -Infinity) || (a.cardId < b.cardId ? -1 : 1));
}

/** 要发一轮之前：今天用量 +1、记下轮到了谁、它这次轮到的时间、这一轮的时间（调度在发请求【之前】写下去）。返回新记录 */
export function bumpRound(rec, cardId, now) {
    const t = now.getTime();
    const u = roundsToday(rec?.rounds, now);
    const who = [...u.who.filter(x => x !== cardId), cardId].slice(-WHO_MAX);
    const lastRound = { ...(isObj(rec?.lastRound) ? rec.lastRound : {}), [cardId]: t };
    return { ...(rec ?? { v: 1 }), rounds: { day: u.day, used: u.used + 1, who }, lastRound, roundAt: t };
}

// ═══════════════════════════ 发给模型的「朋友圈」请求 ═══════════════════════════

const shortTime = t => { const d = new Date(t); return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

/**
 * 一次朋友圈请求末尾的说明（放进最后那条 system 的最末尾，同主动消息的 autoNote）+ 这次的临时编号表。
 * 编号【只在这一次请求里有效】：帖子是 1、2、3……（新的在前），评论是「帖子编号-第几条」（按这条帖子下的全部评论数，稳定）。
 *   kind 'round'：它能看见的最近 PROMPT_MAX_POSTS 条帖子（含自己的，好回别人在自己帖子下的评论）；可以发一条新帖、评论 / 回复 / 点赞。
 *   kind 'react'：用户刚发的那一条（postId），只能点赞 / 评论它；
 *   kind 'reply'：用户刚写的那条评论（commentId）所在的帖子（postId），只能回复 / 评论 / 点赞这一条。
 *   kind 'mention'（2026-12-05）：点到它的那条评论（commentId，谁写的都行）所在的帖子，只能回复 / 评论 / 点赞这一条。
 * 帖子不在 / 看不见 / 评论不在（react / reply / mention）→ null（调用方就不发请求）。
 * friends（可选）：现在的好友卡 id——给了就在说明里加点名那一句（mentionHint），列出能 @ 的名字（names 里要有它们的名字）。
 * candidates（可选，认 @ 用的名单，moments-store.js mentionRoster）：reply / mention 里那条评论是【用户】写的、且 @ 到了这个角色 → 说明里不给 [不发]，要求必须回复（2026-12-31）。
 * @param {Object|null} rec
 * @param {string} viewer   卡 id
 * @param {{kind: 'round'|'react'|'reply'|'mention', postId?: string, commentId?: string, userName: string, names?: Map<string, string>, now: Date, webImage?: boolean, friends?: string[], candidates?: {cardId: string, name: string}[]}} o
 * @returns {{note: string, refs: {posts: Map<string, string>, comments: Map<string, {postId: string, commentId: string}>}}|null}
 */
export function momentsView(rec, viewer, { kind, postId, commentId, userName, names = new Map(), now, webImage = true, friends = null, candidates = [] }) {
    const all = (Array.isArray(rec?.posts) ? rec.posts : []).filter(p => canSee(p, viewer));
    const who = by => (by === viewer ? '我' : by === 'me' ? (userName || '对方') : (names.get(by) || '一位好友'));
    let shown;
    if (kind === 'round') shown = all.slice(-PROMPT_MAX_POSTS).reverse();
    else {
        const p = all.find(x => x.id === postId);
        if (!p) return null;
        if ((kind === 'reply' || kind === 'mention') && !(p.comments ?? []).some(c => c.id === commentId)) return null;
        shown = [p];
    }
    // 点名那一句（2026-12-05）：能 @ 的 = 现在的好友里除了自己的（round 里不分帖子，单条帖子时只列也看得见它的）、有名字的。没人可 @ = 不写这句
    const atNames = Array.isArray(friends)
        ? [...new Set(friends.filter(id => id !== viewer && names.get(id) && (kind === 'round' || canSee(shown[0], id))).map(id => names.get(id)))]
        : [];
    const atHint = atNames.length ? mentionHint(atNames) : null;
    const refs = { posts: new Map(), comments: new Map() };
    const lines = [];
    shown.forEach((p, i) => {
        const n = String(i + 1);
        refs.posts.set(n, p.id);
        lines.push(`【${n}】${who(p.by)}（${shortTime(p.at)}）${p.text ? `：${cleanOneLine(p.text, POST_TEXT_MAX)}` : ''}${attachText(p)}`);
        const comments = p.comments ?? [];
        const byId = new Map(comments.map(c => [c.id, c]));
        comments.forEach((c, k) => {
            if (k < comments.length - PROMPT_MAX_COMMENTS) return;
            const ref = `${n}-${k + 1}`;
            refs.comments.set(ref, { postId: p.id, commentId: c.id });
            const toBy = replyToOf(c, byId);
            lines.push(`  【${ref}】${who(c.by)}${toBy !== undefined ? `回复${who(toBy)}` : ''}：${c.text}`);
        });
        if (p.likes?.length) lines.push(`  赞：${p.likes.map(l => who(l.by)).join('、')}`);
    });
    const time = phoneTimeText(now);
    // 用户 @ 到了这个角色（2026-12-31 用户定的：被 @ 了必须回）：reply / mention 那次不给「不回」的余地。模型硬回 [不发] 照旧处理（什么都不写、不重试）
    const asked = kind === 'reply' || kind === 'mention' ? (shown[0].comments ?? []).find(c => c.id === commentId) : null;
    const mustReply = asked?.by === 'me' && findMentions(asked.text, candidates).includes(viewer);
    const mustLine = ref => `${who('me')} @ 了你，这次必须回复这条：按你的人设和你们的关系写 [回复:${ref}:内容]（最多 1 条），想点赞可以另外加 [点赞:1]。`;
    const tail = '这次不是聊天：不要写聊天消息，只写上面说的标记，别的什么都不要写。';
    let note;
    if (kind === 'round') {
        note = [`（这不是对方发来的消息。）现在是 ${time}，你在刷朋友圈。你能看到的最近的朋友圈（编号只在这一次有效，新的在前）：`,
            ...(lines.length ? lines : ['（现在没有能看到的朋友圈）']),
            '按你的人设和你们的关系，决定要做下面哪几样（想做几样就写几样）：',
            `自己发一条朋友圈：[发朋友圈:内容]（最多 ${ROUND_MAX_POSTS} 条）${webImage ? '；想配一张网上的图，再单独写一行 [配图@来源:关键词]（来源和关键词的写法和发图片一样）' : ''}`,
            '评论一条：[评论:编号:内容]，比如 [评论:1:真好看]；回复一条评论：[回复:编号:内容]，比如 [回复:1-2:哈哈]；点赞：[点赞:编号]',
            `评论、回复和点赞加起来最多 ${ROUND_MAX_REACTS} 个；同一条朋友圈下你最多说 ${REPLIES_PER_POST} 句话（之前说过的也算；回复${who('me')}的评论不算在内）。一样都不想做，才只回一行 ${SKIP_TOKEN}。`,
            ...(atHint ? [atHint] : []),
            tail].join('\n');
    } else if (kind === 'react') {
        note = [`（这不是对方发来的消息。）现在是 ${time}，${who('me')}刚发了一条朋友圈：`, ...lines,
            `按你的人设和你们的关系决定点不点赞、评不评论：点赞写 [点赞:1]，评论写 [评论:1:内容]（最多 1 条）；都不想做才只回一行 ${SKIP_TOKEN}。`,
            ...(atHint ? [atHint] : []), tail].join('\n');
    } else if (kind === 'mention') {
        // 被点名 / 被回复（2026-12-05）：谁在哪条朋友圈下对它说了什么；可以回复那条、点个赞，或者不理。这次的回复里再 @ 谁都不会再叫来别人（程序管，不用告诉它）
        const p = shown[0];
        const c = (p.comments ?? []).find(x => x.id === commentId);
        const ref = [...refs.comments].find(([, v]) => v.commentId === commentId)?.[0] ?? '';
        const byId = new Map((p.comments ?? []).map(x => [x.id, x]));
        const how = replyToOf(c, byId) === viewer ? '回复了你' : '@了你';
        const whosePost = p.by === viewer ? '你的' : `${who(p.by)}的`;
        note = [`（这不是对方发来的消息。）现在是 ${time}，${who(c.by)}在${whosePost}朋友圈下${how}：「${c.text}」。这条朋友圈：`, ...lines,
            mustReply ? mustLine(ref) : `按你的人设和你们的关系决定理不理：回复写 [回复:${ref}:内容]（最多 1 条），也可以只点个赞 [点赞:1]；不想理才只回一行 ${SKIP_TOKEN}。`,
            ...(atHint ? [atHint] : []), tail].join('\n');
    } else {
        const p = shown[0];
        const c = (p.comments ?? []).find(x => x.id === commentId);
        const ref = [...refs.comments].find(([, v]) => v.commentId === commentId)?.[0] ?? '';
        const byId = new Map((p.comments ?? []).map(x => [x.id, x]));
        const toBy = c ? replyToOf(c, byId) : undefined;
        const what = toBy !== undefined ? `回复了${toBy === viewer ? '你' : who(toBy)}` : `评论了${p.by === viewer ? '你' : `${who(p.by)}`}的朋友圈`;
        note = [`（这不是对方发来的消息。）现在是 ${time}，${who('me')}在朋友圈里${what}：「${c?.text ?? ''}」。这条朋友圈：`, ...lines,
            mustReply ? mustLine(ref) : `按你的人设和你们的关系决定回不回对方：回复写 [回复:${ref}:内容]（最多 1 条）；不想回才只回一行 ${SKIP_TOKEN}。`,
            ...(atHint ? [atHint] : []), tail].join('\n');
    }
    return { note, refs };
}

/**
 * 朋友圈请求说明里点名的那一句（2026-12-05；写在每次请求最末尾的说明里，不进用户可编辑的聊天预设——这是程序要认的写法）。措辞收着，不鼓励每条都 @。
 * @param {string[]} atNames   能 @ 的名字
 */
export function mentionHint(atNames) {
    return `评论或回复里想让某个朋友也来看看，可以在内容里写 @名字（只能 @ 也看得见这条朋友圈的朋友：${atNames.join('、')}）；不需要就别 @，大多数时候用不着。`;
}

// ═══════════════════════════ 回复里的动作标记 ═══════════════════════════

const L = MARK_L, R = MARK_R, C = MARK_C;   // 括号字符类在 phone-marks.js
const BODY = `([^${R}\\n]+)`;
const RE_POST = new RegExp(`^[${L}]\\s*发朋友圈\\s*${C}${BODY}[${R}]$`);
// 配图（2026-11-30）：同角色搜图可以指定来源——[配图@必应:关键词] / [配图:必应:关键词]；「配图」后面那一整段交给 phone-web.js parseSourced
const RE_IMG = new RegExp(`^[${L}]\\s*配图\\s*([@＠:：][^${R}\\n]*)[${R}]$`);
const RE_COMMENT = new RegExp(`^[${L}]\\s*评论\\s*${C}\\s*[#＃【]?\\s*(\\d+)\\s*】?\\s*${C}${BODY}[${R}]$`);
const RE_REPLY = new RegExp(`^[${L}]\\s*回复\\s*${C}\\s*[#＃【]?\\s*(\\d+)\\s*[-－—–]\\s*(\\d+)\\s*】?\\s*${C}${BODY}[${R}]$`);
const RE_LIKE = new RegExp(`^[${L}]\\s*点赞\\s*${C}\\s*[#＃【]?\\s*(\\d+)\\s*】?\\s*[${R}]$`);
const RE_SKIP = SKIP_LINE;   // 和 new RegExp(`^[${L}]\s*不发\s*[${R}]$`) 同一条（phone-marks.js）
// 一行里可以有好几个标记（2026-12-03，如 [点赞:1][评论:1:好看]）：在每个「像标记的开头」处，用上面这几条的「粘在这个位置、不要求到行尾」版试
const sticky = re => new RegExp(re.source.replace(/^\^/, '').replace(/\$$/, ''), 'y');
const MARKS = [['post', RE_POST], ['img', RE_IMG], ['comment', RE_COMMENT], ['reply', RE_REPLY], ['like', RE_LIKE], ['skip', RE_SKIP]].map(([t, re]) => [t, sticky(re)]);
const MARK_START = new RegExp(`[${L}]\\s*(?:发朋友圈|配图|评论|回复|点赞|不发)`, 'g');
const R_CHAR = new RegExp(`[${R}]`);

/**
 * 一行 → 里面的标记 [{type, m}]（m 是那条正则的匹配结果）+ 像标记、但格式不对的个数 bad。标记之外的文字（闲话）不管。
 * 一个标记后面、到下一个标记开头（或行尾）之间如果还有右括号，说明正文里夹了括号被截断了（如 [发朋友圈:天气[晴]真好]）→ 当格式不对，不收下半截。
 */
function marksInLine(line) {
    const out = [];
    let bad = 0, pos = 0;
    const starts = [...line.matchAll(MARK_START)].map(x => x.index);
    for (const i of starts) {
        if (i < pos) continue;   // 落在上一个标记的正文里
        let hit = null;
        for (const [type, re] of MARKS) {
            re.lastIndex = i;
            const m = re.exec(line);
            if (m) { hit = { type, m }; break; }
        }
        if (!hit) { bad++; continue; }
        const end = i + hit.m[0].length;
        const next = starts.find(x => x >= end) ?? line.length;
        pos = end;
        if (R_CHAR.test(line.slice(end, next))) { bad++; pos = next; continue; }
        out.push(hit);
    }
    return { marks: out, bad };
}

/** 去掉思维链 / 状态栏（<think>…</think>、<details>…</details>，没写完的从开头到末尾都不算）和整段的代码块外壳 */
function stripNoise(text) {
    // 思考交给 reasoning.js stripThinking（2026-12-08：补上 <thinking> 和「只有结尾 </think>」，和 RP、手机聊天同一套规则）
    let s = stripThinking(String(text ?? ''));
    for (const tag of ['details']) {
        s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), '');
        const open = s.search(new RegExp(`<${tag}\\b`, 'i'));
        if (open >= 0) s = s.slice(0, open);
    }
    return s.replace(/^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/, '$1');
}

/**
 * 朋友圈请求的回复 → 动作。【只认标记，其余文字全部丢掉】（它不是聊天，一个字都不会变成气泡或别的东西）。
 * 2026-12-03 起一行里有几个合格的标记就认几个（[点赞:1][评论:1:好看]、「好看！[点赞:1]」里的那个），不再要求整行只有一个；上限照旧按先后裁。
 * 格式不对的标记丢掉；编号在这次的编号表里找不到的丢掉；按 kind 的上限裁：
 *   round：新帖最多 ROUND_MAX_POSTS 条（[配图:…] 只跟着这次的新帖，最多一张；没有新帖时丢掉），评论 + 回复 + 点赞合计最多 ROUND_MAX_REACTS 个；
 *   react / reply：不能发新帖；评论 + 回复最多 1 条、点赞最多 1 个；只认这次给的那一条帖子。
 * 「同帖最多 2 次」「看不看得见」「已经点过赞」在写入时按现读的记录再查（applyMomentActions），这里不查。
 * @param {string} text
 * @param {{refs: {posts: Map<string, string>, comments: Map<string, {postId: string, commentId: string}>}, kind: string}} o
 * @returns {{actions: ({type: 'post', text: string, q?: string}|{type: 'comment', postId: string, text: string, re?: string}|{type: 'like', postId: string})[], dropped: number, skipped: boolean}}
 *   dropped：认不出 / 超出上限丢掉的标记个数（不算普通文字）；skipped：回了 [不发]
 */
export function parseMomentsReply(text, { refs, kind, sources = BUILTIN_SOURCES }) {
    const lines = stripNoise(text).split(/\r\n|\n|\u2028/).map(s => s.trim().replace(/^[`"“「『]+|[`"”」』]+$/g, '').trim()).filter(Boolean);
    const actions = [];
    let dropped = 0, skipped = false, posts = 0, reacts = 0, comments = 0, likes = 0, q = null;
    const round = kind === 'round';
    const marks = [];
    for (const line of lines) {
        const r = marksInLine(line);
        dropped += r.bad;   // 像标记、但格式不对：丢掉
        marks.push(...r.marks);
        // 标记之外的文字（闲话、解释）：丢掉，不计数
    }
    for (const { type, m } of marks) {
        if (type === 'skip') { skipped = true; continue; }
        if (type === 'post') {
            const t = cleanOneLine(m[1], POST_TEXT_MAX);
            if (!round || !t || posts >= ROUND_MAX_POSTS) { dropped++; continue; }
            posts++; actions.push({ type: 'post', text: t });
        } else if (type === 'img') {
            const kw = parseSourced(m[1], sources);
            if (!round || !kw || q) { dropped++; continue; }
            q = kw;
        } else if (type === 'comment') {
            const postId = refs.posts.get(m[1]);
            const t = cleanOneLine(m[2]);
            if (!postId || !t || (round ? reacts >= ROUND_MAX_REACTS : comments >= 1)) { dropped++; continue; }
            reacts++; comments++; actions.push({ type: 'comment', postId, text: t });
        } else if (type === 'reply') {
            const ref = refs.comments.get(`${m[1]}-${m[2]}`);
            const t = cleanOneLine(m[3]);
            if (!ref || !t || (round ? reacts >= ROUND_MAX_REACTS : comments >= 1)) { dropped++; continue; }
            reacts++; comments++; actions.push({ type: 'comment', postId: ref.postId, text: t, re: ref.commentId });
        } else {
            const postId = refs.posts.get(m[1]);
            if (!postId || (round ? reacts >= ROUND_MAX_REACTS : likes >= 1) || actions.some(a => a.type === 'like' && a.postId === postId)) { dropped++; continue; }
            reacts++; likes++; actions.push({ type: 'like', postId });
        }
    }
    if (q) { const p = actions.find(a => a.type === 'post'); if (p) { p.q = q.q; if (q.via) p.via = q.via; } else dropped++; }
    return { actions, dropped, skipped };
}

/**
 * 动作的时间戳（模拟的，用户定的）：
 *   kind 'round'：同主动消息——[现在 − 2 小时, 现在 − 1 分钟] 里的随机一刻（phone-auto.js simulatedAt），但不早于它回应的那条内容（after + 1）；
 *   react / reply：[max(after + 1, 现在 − REACT_WINDOW_MS), 现在] 里的随机一刻（各好友错开一点，不是同一秒）。
 *   最后再夹一次：不早于 readAt + 1（一定算未读；同主动消息不早于已读位置）。
 * @param {{kind: string, now: Date, rand?: () => number, after?: number, readAt?: number}} o
 */
export function actionAt({ kind, now, rand = Math.random, after = 0, readAt = 0 }) {
    const t = now.getTime();
    const a = isNum(after) ? after : 0;
    let desired;
    if (kind === 'round') desired = simulatedAt({ now, lastAt: a, rand });
    else {
        const lo = Math.max(a + 1, t - REACT_WINDOW_MS);
        const hi = Math.max(lo, t);
        let r = Number(rand());
        if (!Number.isFinite(r) || r < 0) r = 0;
        if (r >= 1) r = 0.999999;
        desired = lo + Math.floor(r * (hi - lo + 1));
    }
    return Math.max(desired, a + 1, (isNum(readAt) ? readAt : 0) + 1);
}

/**
 * 把一次朋友圈请求解析出来的动作写进记录（纯函数；moments-store.js 在事务里按【现读的】记录调它）。每一条再查一遍：
 *   帖子还在、这个角色看得见；评论 / 回复：这条帖子下它还没说满 REPLIES_PER_POST 次（这次前面几条也算；回复用户评论的不算、也不受拦）；回复的评论还在（不在了 = 当普通评论）；
 *   点赞：没点过。新帖：作者是这个角色，webimg 是调用方搜好的（没搜到只有 {q}）。不满足的丢掉。
 * @param {Object|null} rec
 * @param {string} cardId
 * @param {Object[]} actions    parseMomentsReply 的 actions（post 上可带 webimg）
 * @param {{kind: string, now: Date, rand?: () => number, newId: () => string}} deps
 * @returns {{rec: Object, added: {posts: number, comments: number, likes: number}, made: {postId: string, commentId: string}[]}}   made：真写进去的评论
 */
export function applyMomentActions(rec, cardId, actions, { kind, now, rand = Math.random, newId }) {
    let next = rec ?? { v: 1 };
    const added = { posts: 0, comments: 0, likes: 0 };
    const made = [];   // 这次真写进去的评论 {postId, commentId}（2026-12-05：调用方据此算「被点到的人」mentionJobs）
    const readAt = isNum(next.readAt) ? next.readAt : 0;
    for (const a of Array.isArray(actions) ? actions : []) {
        if (a?.type === 'post') {
            const text = cleanOneLine(a.text, POST_TEXT_MAX);
            const webimg = a.webimg ? cleanWebImg(a.webimg) : null;
            if (!text && !webimg) continue;
            const posts = next.posts ?? [];
            const last = posts.length ? posts[posts.length - 1].at : 0;
            // 新帖接在时间线最后（保持从旧到新）：不早于现有的最后一条
            const post = { id: newId(), by: cardId, text, at: Math.max(actionAt({ kind, now, rand, after: 0, readAt }), last + 1) };
            if (webimg) post.webimg = webimg;
            next = withPosts(next, [...posts, post]);
            added.posts++;
        } else if (a?.type === 'comment') {
            const p = (next.posts ?? []).find(x => x.id === a.postId);
            if (!p || !canSee(p, cardId)) continue;
            const target = a.re ? (p.comments ?? []).find(c => c.id === a.re) : null;
            if (target?.by !== 'me' && !canReply(p, cardId)) continue;   // 回复用户的评论不受上限拦
            const list = p.comments ?? [];
            const after = Math.max(p.at, target?.at ?? -Infinity, list.length ? list[list.length - 1].at : -Infinity);
            const r = addComment(next, p.id, { id: newId(), by: cardId, text: a.text, at: actionAt({ kind, now, rand, after, readAt }), re: target ? target.id : undefined });
            if (r.comment) { next = r.rec; added.comments++; made.push({ postId: p.id, commentId: r.comment.id }); }
        } else if (a?.type === 'like') {
            const p = (next.posts ?? []).find(x => x.id === a.postId);
            if (!p || !canSee(p, cardId) || (p.likes ?? []).some(l => l.by === cardId)) continue;
            const r = toggleLike(next, p.id, cardId, actionAt({ kind, now, rand, after: p.at, readAt }));
            if (r.on) { next = r.rec; added.likes++; }
        }
    }
    return { rec: next, added, made };
}

// ═══════════════════════════ 聊天里让角色去点赞 / 评论（2026-12-03） ═══════════════════════════
// 用户在手机聊天（私聊 / 群聊）里让角色去给某条朋友圈点赞或评论，角色按人设决定答不答应；答应了就在回复里写隐藏标记，程序执行。
//   [朋友圈点赞:编号]、[朋友圈评论:编号:内容]（编号 = 历史事件行里的「（编号 k3x9）」，postCode）；
//   不写编号的 [朋友圈点赞]、[朋友圈评论:内容] = 对方（用户）最新的、这个角色看得见的一条（群聊的历史里没有朋友圈事件行，只能这么指）。
// 名字用「朋友圈点赞 / 朋友圈评论」而不是朋友圈请求里的「点赞 / 评论」：聊天里不能和那套「只在这一次有效」的数字编号混；
//   也不以「[朋友圈]」开头（那是事件行，phone-reply.js 当照抄的行丢掉）；朋友圈请求的解析（MARK_START）也认不到它，不会误执行。
// 执行：phone-reply.js splitReply 一律去掉不显示、收进 momentMarks；phone-gen.js 只在用户亲手发消息的那次回复和重新生成里执行
//   （自动请求、接话请求不执行），走 applyMomentActions 那套校验；被挡掉就悄悄不做，不另发请求、不触发别的角色的回应。

/** 固定规则（第一条 system，转账规则后面；平时 / 自动请求都拼，私聊一版、群聊一版；措辞里不要出现「头像」） */
export const MOMENT_CHAT_RULE = '对方让你去给某条朋友圈点赞或评论时，按你的性格决定答不答应：答应了就必须在这次回复里单独一行写 [朋友圈点赞:编号] 或 [朋友圈评论:编号:内容]，不答应就不写。'
    + '编号是聊天记录里那条朋友圈后面写的编号；不写编号（[朋友圈点赞]、[朋友圈评论:内容]）就是对方最新的一条。你自己想给聊天里提到的朋友圈点赞、评论也可以这样写。这一行不会显示成消息。';
export const GROUP_MOMENT_CHAT_RULE = '对方让某位成员去给朋友圈点赞或评论时，那位按自己的性格决定答不答应：答应了就必须在这次回复里由他单独一行写 [朋友圈点赞] 或 [朋友圈评论:内容]（指对方最新的一条朋友圈；对方说了编号就写 [朋友圈点赞:编号]、[朋友圈评论:编号:内容]），不答应就不写。这一行不会显示成消息。';

/** 一次回复里最多执行几个（点赞 + 评论合计；超出的丢掉） */
export const CHAT_MOMENT_MAX = 3;

// 完整的标记：[朋友圈点赞] / [朋友圈点赞:编号] / [朋友圈评论:内容] / [朋友圈评论:编号:内容]；半角全角括号 / 冒号、【】都认
const CM_FULL = new RegExp(`[${L}]\\s*朋友圈(点赞|评论)\\s*(?:${C}([^${R}\\n]*))?[${R}]`, 'g');
// 写到一半、没有右括号的（在行尾）：去掉、不执行
const CM_OPEN = new RegExp(`[${L}]\\s*朋友圈(?:点赞|评论)[^${R}\\n]*$`);
const CODE = /^[#＃]?\s*([0-9a-z]{4})$/i;

/**
 * 一行里的聊天朋友圈标记一律去掉（不管在行里什么位置；写到一半的也去掉），写完整的收进 marks。
 * @returns {{line: string, marks: ({type: 'like', code?: string}|{type: 'comment', code?: string, text: string})[]}}
 */
export function stripChatMomentTokens(line) {
    const src = String(line ?? '');
    if (!/朋友圈(?:点赞|评论)/.test(src)) return { line: src, marks: [] };
    const marks = [];
    let out = src.replace(CM_FULL, (_all, word, body) => {
        const b = String(body ?? '').trim();
        if (word === '点赞') {
            const m = CODE.exec(b);
            if (!b) marks.push({ type: 'like' });
            else if (m) marks.push({ type: 'like', code: m[1].toLowerCase() });
            // 别的写法（点赞后面跟了一段不是编号的字）：格式不对，丢掉
        } else {
            // 「编号:内容」：冒号前那段像编号才算编号；否则整段都是内容（指最新一条）
            const k = b.search(/[:：]/);
            const head = k >= 0 ? CODE.exec(b.slice(0, k).trim()) : null;
            const code = head ? head[1].toLowerCase() : undefined;
            const text = cleanOneLine(head ? b.slice(k + 1) : b);
            if (text) marks.push({ type: 'comment', ...(code ? { code } : {}), text });
        }
        return '';
    });
    out = out.replace(CM_OPEN, '');
    return { line: out.trim() ? out : '', marks };
}

/** 流式中没写完的那一行像是聊天朋友圈标记的开头（「[朋友圈点」「[朋友圈评论:k3」）：先不当「正在输入」的内容交出去 */
export function isChatMomentTokenPrefix(pending) {
    const s = String(pending ?? '');
    if (CM_OPEN.test(s)) return true;
    const m = /^[[［【]\s*(\S*)$/.exec(s);
    return !!m && m[1].length > 0 && ['朋友圈点赞', '朋友圈评论'].some(w => w.startsWith(m[1]));
}

/**
 * 标记 → applyMomentActions 认的动作（按【现读的】记录，这个角色看得见的帖子里找）：
 *   有编号：看得见的帖子里 postCode 等于它的【恰好一条】（没有 / 撞号 = 丢掉）；
 *   没编号：用户自己发的、它看得见的最新一条（没有 = 丢掉）。
 * 同一条帖子的点赞只留一个；合计最多 CHAT_MOMENT_MAX 个。「同帖最多 2 句」「已经点过赞」由 applyMomentActions 再查。
 * @param {Object|null} rec
 * @param {string} cardId
 * @param {{type: string, code?: string, text?: string}[]} marks
 * @returns {({type: 'like', postId: string}|{type: 'comment', postId: string, text: string})[]}
 */
export function chatMomentActions(rec, cardId, marks) {
    const visible = (Array.isArray(rec?.posts) ? rec.posts : []).filter(p => canSee(p, cardId));
    const latestMine = [...visible].reverse().find(p => p.by === 'me') ?? null;
    const out = [];
    for (const mk of Array.isArray(marks) ? marks : []) {
        if (out.length >= CHAT_MOMENT_MAX) break;
        let post = null;
        if (mk?.code) {
            const hits = visible.filter(p => postCode(p.id) === mk.code);
            post = hits.length === 1 ? hits[0] : null;
        } else post = latestMine;
        if (!post) continue;
        if (mk.type === 'like') {
            if (!out.some(a => a.type === 'like' && a.postId === post.id)) out.push({ type: 'like', postId: post.id });
        } else if (mk.type === 'comment' && cleanOneLine(mk.text)) out.push({ type: 'comment', postId: post.id, text: cleanOneLine(mk.text) });
    }
    return out;
}

// ═══════════════════════════ 备份和恢复 ═══════════════════════════

/** 备份里的样子：{posts}（只有内容；readAt、轮次、待发清单是这台设备的状态，不带）。没有帖子 = null（不写这个字段） */
export function momentsForBackup(rec) {
    const posts = normalizePosts(rec?.posts);
    return posts.length ? { posts: structuredClone(posts) } : null;
}

/** 键排好序的 JSON（同 phone-backup.js canonical；这里不 import 它，那边要 import 这里） */
const canon = v => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));
/** 帖子的「内容」：作者（换算后）+ 正文 + 时间（不看 id、图、评论、点赞、可见范围） */
export const postSig = (p, mapBy = x => x) => canon([mapBy(p.by), p.text, p.at]);
/** 评论的「内容」：作者（换算后）+ 文字 + 时间 */
const commentSig = (c, mapBy = x => x) => canon([mapBy(c.by), c.text, c.at]);

/**
 * 备份里的朋友圈并进本机（取并集；纯函数，不改输入）。
 *   帖子判重 = 作者（换算后）+ 正文 + 时间。重复的：备份里多出来的评论（作者 + 文字 + 时间判重）和点赞（按作者）并进本机那条；别的一律不动。
 *   新的：换新 id；作者 / 可见范围里的卡 id 用 mapCard 换算（映射不到的原样留着）；评论换新 id（回复关系跟着换）；
 *     图：每张各给一个新图片 id（备份里有这张图 → 写进去；没有 → 指向不存在的 id，显示「图片不在这台设备上」）。
 *   readAt：有新东西进来时设成「本机的 readAt 和所有进来的东西的时间里最大的」——恢复进来的都算已读，不冒一堆红点。
 *   不检查 MAX_POSTS / 保留条数（并集不能顺手删本机的东西）；恢复后的总数超过保留条数时，调用方（phone-backup.js planPhoneImport）在同一次恢复里把保留条数调高。
 *   硬上限 HARD_MAX_POSTS（2026-11-30）：放不下时丢的是备份里带进来的、最旧的那些（本机的一条不丢），summary.postsOver 记丢了几条。
 *   轮次、待发清单都不从备份拿，所以恢复【不会触发任何请求】。
 * @param {any} theirs   备份里的 phone.moments（{posts}）
 * @param {Object|null} local   本机的 'phonemoments'（规范化过）
 * @param {{mapCard: (id: string) => string, newId: () => string, newImageId: () => string, photoData: Map<string, Object>}} deps
 * @returns {{rec: Object|null, images: Object[], summary: {postsAdded: number, postsDup: number, commentsAdded: number, likesAdded: number, photosAdded: number, photosMissing: number}}}
 */
export function planMomentsImport(theirs, local, { mapCard = x => x, newId, newImageId, photoData = new Map() }) {
    const summary = { postsAdded: 0, postsDup: 0, postsOver: 0, commentsAdded: 0, likesAdded: 0, photosAdded: 0, photosMissing: 0 };
    const out = { rec: null, images: [], summary };
    const incoming = normalizePosts(theirs?.posts);
    if (!incoming.length) return out;
    const mapBy = by => (by === 'me' ? 'me' : mapCard(by));
    const posts = (local?.posts ?? []).map(p => p);
    const bySig = new Map(posts.map((p, i) => [postSig(p), i]));
    // 2026-11-30（复核查出的）：并集超过硬上限 HARD_MAX_POSTS 时，normalizePosts 会只留最新的那些——本机的旧帖会被挤掉。
    // 所以先数一遍「真正新的」帖子（本机没有、备份里也是第一次出现），放不下的从【备份里带进来的、最旧的】开始丢（本机的一条都不丢），
    // 丢掉的帖子连同它的评论、点赞、图都不进来（图不写进存储，不留孤儿图）；摘要里说「有 N 条更早的朋友圈没有带进来」（postsOver）
    const newSigs = [];
    { const seen = new Set(bySig.keys()); for (const p of incoming) { const s = postSig(p, mapBy); if (!seen.has(s)) { seen.add(s); newSigs.push(s); } } }   // incoming 已按时间从旧到新
    const room = Math.max(0, HARD_MAX_POSTS - posts.length);
    const overSigs = new Set(newSigs.slice(0, Math.max(0, newSigs.length - room)));
    summary.postsOver = overSigs.size;
    const taken = new Set(posts.map(p => p.id));
    const fresh = () => { let id = newId(); while (taken.has(id)) id = newId(); taken.add(id); return id; };
    let changed = false, newest = 0;
    for (const p of incoming) {
        const sig = postSig(p, mapBy);
        if (overSigs.has(sig)) continue;   // 放不下的（连同备份里和它重复的那几条）
        const hit = bySig.get(sig);
        if (hit !== undefined) {
            summary.postsDup++;
            const mine = posts[hit];
            const have = new Set((mine.comments ?? []).map(c => commentSig(c)));
            const liked = new Set((mine.likes ?? []).map(l => l.by));
            const idMap = new Map((p.comments ?? []).map(c => [c.id, (mine.comments ?? []).find(x => commentSig(x) === commentSig(c, mapBy))?.id ?? null]));
            let comments = mine.comments ?? [], likes = mine.likes ?? [], more = false;
            for (const c of p.comments ?? []) {
                if (have.has(commentSig(c, mapBy))) continue;
                const id = fresh(); idMap.set(c.id, id);
                const n = { id, by: mapBy(c.by), text: c.text, at: c.at };
                const re = c.re ? idMap.get(c.re) : null;
                if (re) n.re = re;
                if (c.to !== undefined) n.to = mapBy(c.to);   // 被回复的是谁（2026-12-05）：卡 id 一样要换算
                comments = [...comments, n]; summary.commentsAdded++; more = true; newest = Math.max(newest, c.at);
            }
            for (const l of p.likes ?? []) {
                const by = mapBy(l.by);
                if (liked.has(by)) continue;
                liked.add(by); likes = [...likes, { by, at: l.at }]; summary.likesAdded++; more = true; newest = Math.max(newest, l.at);
            }
            if (more) {
                posts[hit] = { ...mine, ...(comments.length ? { comments: [...comments].sort((a, b) => a.at - b.at) } : {}), ...(likes.length ? { likes } : {}) };
                changed = true;
            }
            continue;
        }
        const idMap = new Map();
        for (const c of p.comments ?? []) idMap.set(c.id, fresh());
        const n = { ...structuredClone(p), id: fresh(), by: mapBy(p.by) };
        if (n.vis) n.vis = [...new Set(n.vis.map(mapCard))];
        if (n.likes) n.likes = n.likes.map(l => ({ by: mapBy(l.by), at: l.at }));
        if (n.comments) n.comments = n.comments.map(c => { const x = { ...c, id: idMap.get(c.id), by: mapBy(c.by) }; if (c.to !== undefined) x.to = mapBy(c.to); if (c.re) { if (idMap.has(c.re)) x.re = idMap.get(c.re); else delete x.re; } return x; });
        if (n.images) n.images = n.images.map(oldId => {
            const img = photoData.get(oldId);
            const nid = newImageId();
            if (img) { out.images.push({ ...img, id: nid }); summary.photosAdded++; } else summary.photosMissing++;
            return nid;
        });
        posts.push(n);
        bySig.set(sig, posts.length - 1);
        summary.postsAdded++;
        newest = Math.max(newest, latestAt({ posts: [n] }));
        changed = true;
    }
    if (!changed) return out;
    const rec = { ...(local ?? { v: 1 }), posts: normalizePosts(posts) };
    const read = Math.max(isNum(local?.readAt) ? local.readAt : 0, newest);
    if (read > 0) rec.readAt = read;
    out.rec = rec;
    return out;
}

/** 摘要里朋友圈那几句（没有变化 = []） */
export function momentsSummaryBits(s) {
    if (!isObj(s)) return [];
    const bits = [];
    if (s.postsAdded) bits.push(`新增 ${s.postsAdded} 条朋友圈`);
    if (s.commentsAdded || s.likesAdded) bits.push(`${s.commentsAdded + s.likesAdded} 条朋友圈评论 / 点赞并进了这里已有的朋友圈`);
    if (s.postsDup && !s.postsAdded) bits.push(`${s.postsDup} 条朋友圈这里已经有了，跳过`);
    if (s.photosAdded) bits.push(`带进来 ${s.photosAdded} 张朋友圈图片`);
    if (s.photosMissing) bits.push(`${s.photosMissing} 张朋友圈图片备份里没有，会显示「图片不在这台设备上」`);
    if (s.postsOver) bits.push(`朋友圈最多存 ${HARD_MAX_POSTS} 条，有 ${s.postsOver} 条更早的朋友圈没有带进来`);
    if (s.keepRaised) bits.push(`朋友圈保留条数已调到 ${s.keepRaised}，免得刚恢复的被清掉`);
    return bits;
}
