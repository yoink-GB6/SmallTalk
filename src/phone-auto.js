// 主动消息的纯逻辑（2026-11-29；契约 types.js 末尾「主动消息、约定」一节）。约定在 2026-11-30 改成了日历，纯逻辑搬到了 src/phone-calendar.js。不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-auto.test.mjs）。
// 调度（什么时候检查、串行发请求、先落盘再发）在 src/ui/phone/phone-auto.js；这里只回答「轮到谁」「几点」「这行是不是约定」这类问题。
//
// 这是唯一会在用户没点发送时自动花额度的功能，所以这里的每个函数都是「宁可不发」：拿不准的情况（数据坏了、时间不对）一律当不够资格。
// 要「现在几点」「随机数」的函数都从参数拿（now / rand），测试可以随便造时间，不用真等。

// 不 import 别的模块：phone-calendar.js、phone-reply.js、phone-prompt.js 都要 import 这里，反过来会成环。
// 唯一的例外是 phone-kind.js（私聊 / 群聊的判断，2026-11-30 拉群）和 util-small.js（补零的小函数）：它们自己不 import 任何东西，不会成环。
import { isGroupChat, isPrivateChat } from './phone-kind.js';
import { pad2 } from './util-small.js';
import { SKIP_TOKEN, SKIP_LINE } from './phone-marks.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
/**
 * 「2026年11月28日 星期六 21:03」：按 now 的本地时间，自己拼，不靠宏（宏的日期格式是照酒馆的，不一定是中文）。
 * 平时请求末尾的「现在是……」（phone-prompt.js 从这里 re-export）和主动消息 / 约定的说明用的是同一个写法。
 */
export function phoneTimeText(now) {
    return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${WEEKDAYS[now.getDay()]} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

// ═══════════════════════════ 常量（改规则多半只改这里） ═══════════════════════════

/** 距最后一条消息至少隔多久，才有资格被问「要不要主动找对方」（用户定的「过了一段时间」，暂定 4 小时） */
export const AUTO_GAP_MS = 4 * HOUR;
/** 页面从后台回到可见时，距上一次检查至少隔多久才再查（启动时那一次不受它限制） */
export const AUTO_RECHECK_MS = 10 * MINUTE;
/**
 * 每天主动消息判断的次数是个范围「最少–最多」（2026-12-03 用户定的，默认 2–5）：
 *   auto.daily = 最多问几次（上限，和以前一样；默认从 2 改成 5）；auto.dailyMin = 最少（默认 2）——今天「发了」的次数（autoUsage.sent）
 *   还没到它时，主动消息那次请求的说明用强制版（不给 [不发] 这个选项）。dailyMin 永远夹在 0…daily 之间。
 * AUTO_DAILY_MIN / MAX 是两个输入框的可调范围（0 = 不做主动消息判断，日历照常）。
 */
export const AUTO_DAILY_DEFAULT = 5;
export const AUTO_DAILY_MIN_DEFAULT = 2;
export const AUTO_DAILY_MIN = 0;
export const AUTO_DAILY_MAX = 10;
/** 朋友圈最多保留多少条帖子（用户定的默认 200，可调 20–2000；改小以后下一次写朋友圈时才裁，不在改设置那一刻删） */
export const MOMENTS_KEEP_DEFAULT = 200;
export const MOMENTS_KEEP_MIN = 20;
export const MOMENTS_KEEP_MAX = 2000;
/** 连着主动发了几批你都没回，就不再主动找你（用户定的 2） */
export const AUTO_MAX_UNANSWERED = 2;
/** 模拟时间戳的窗口：「最近两小时里的随机一刻」，最晚到「现在前 1 分钟」 */
export const SIM_WINDOW_MS = 2 * HOUR;
export const SIM_LATEST_MS = MINUTE;
/** autoUsage.who 最多记几个会话 id（一天最多问 10 次，50 足够；防坏数据把它撑大） */
export const USAGE_WHO_MAX = 50;

// [不发] 的常量在 phone-marks.js（原处 re-export，别处照旧从这里 import）
export { SKIP_TOKEN };
// ═══════════════════════════ 发给模型的固定文字 ═══════════════════════════

/**
 * 主动消息判断那次请求的末尾说明（放在最后那条 system 的最末尾；只有这种请求才有）。
 * force（2026-12-03）：今天「发了」的次数还没到 dailyMin 时用强制版——不出现 [不发] 这个选项，请它这次发点什么（仍按性格）。
 * 只有这一段不同：第一条 system 和历史和平时的请求逐字节一致（test/phone-prefix.test.mjs）。模型就算仍回 [不发] / 空，照常不写、算问过没发、不重试。
 */
export function proactiveNote(now, { force = false } = {}) {
    const head = `（这不是对方发来的消息。）对方已经有一阵没说话了，现在是 ${phoneTimeText(now)}。`;
    if (force) return head + '这次请你主动给对方发点什么：按你的性格和你们的关系，想到什么说什么——分享点身边的事、接着之前的话题、问问对方在干嘛，都可以。';
    return head + `你可以按你的性格和你们的关系主动给对方发消息；如果现在不适合打扰，就只回一行 ${SKIP_TOKEN}，别的什么都不写。`;
}

// ═══════════════════════════ 设置和每日次数（PhoneRecord.auto / autoUsage） ═══════════════════════════

const clampDaily = v => (typeof v === 'number' && Number.isFinite(v) ? Math.min(AUTO_DAILY_MAX, Math.max(AUTO_DAILY_MIN, Math.round(v))) : AUTO_DAILY_DEFAULT);
/** 最少次数：不是数字 = 默认 2；夹到 0…daily */
const clampMin = (v, daily) => Math.min(daily, typeof v === 'number' && Number.isFinite(v) ? Math.max(AUTO_DAILY_MIN, Math.round(v)) : AUTO_DAILY_MIN_DEFAULT);
const clampKeep = v => (typeof v === 'number' && Number.isFinite(v) ? Math.min(MOMENTS_KEEP_MAX, Math.max(MOMENTS_KEEP_MIN, Math.round(v))) : MOMENTS_KEEP_DEFAULT);

/**
 * PhoneRecord.auto 的规范化：{off?: true, proactive?: false, calendar?: false, daily?: 整数, dailyMin?: 整数, moments?: 0, react?: false, keep?: 整数}。默认值不写（开、最多 5 次、最少 2 次；朋友圈开、发帖后让好友反应）；都是默认 = null（不写这个键）。
 * off 只认 true（别的一律当开）；daily 不是数字 = 默认，超范围夹回来；react 只认 false（别的一律当开）。
 * moments（2026-12-03 改成开关语义）：只认数字 0 = 关（每天不自动刷朋友圈）；别的（以前存的 1–10 轮、不是数字）一律当开（默认，不写）。
 *   开着 = 每个好友每天最多一轮（phone-moments.js roundCandidates），不再有「每天总共几轮」的上限。
 * dailyMin（2026-12-03）：不是数字 = 默认 2；夹到 0…daily（daily 设成 0 / 1 时最少也跟着降）；夹完等于「默认 2 再夹到 0…daily」就不写——
 *   所以只存过 daily 的旧数据读出来最少 = min(2, daily)，存储形状不变。
 * moments / react（2026-11-29，types.js「朋友圈」）：朋友圈自己的两样设置，存储上和 off 互不相干。
 * 2026-12-08（用户定的）：off = 「自动消息」的总开关，下面三个勾选各管一种——proactive（主动消息，只认 false = 关）、calendar（日历到点，只认 false = 关）、
 *   moments（刷朋友圈，沿用原来的 0 = 关）。总开关和三个勾选【只管这三种】；头像描述、群成员变动后的接话、用户发帖后的回应都不归它们管。
 *   某一种允不允许看 autoKindOn。老数据：只存过 off / daily 的照旧（daily 0 = 不问，不迁移）。
 */
export function normalizeAutoSettings(v) {
    if (!isObj(v)) return null;
    const out = {};
    if (v.off === true) out.off = true;
    const d = clampDaily(v.daily);
    if (d !== AUTO_DAILY_DEFAULT) out.daily = d;
    const lo = clampMin(v.dailyMin, d);
    if (lo !== clampMin(undefined, d)) out.dailyMin = lo;
    if (v.proactive === false) out.proactive = false;   // 2026-12-08：「主动消息」勾选关（只认 false）
    if (v.calendar === false) out.calendar = false;     // 2026-12-08：「日历到点」勾选关（只认 false）
    if (v.moments === 0) out.moments = 0;
    if (v.react === false) out.react = false;
    const k = clampKeep(v.keep);
    if (k !== MOMENTS_KEEP_DEFAULT) out.keep = k;   // 朋友圈最多保留的帖子数，默认 200 不写
    return Object.keys(out).length ? out : null;
}

/** 朋友圈的设置（读 PhoneRecord；没有 = 默认）：{on: 每天自动刷朋友圈（每个好友每天最多一轮；总开关 off 时调度照样不轮，这里不管）, react: 用户发帖 / 评论后让好友回应, keep: 最多保留几条帖子} */
export function momentsSettings(record) {
    const s = normalizeAutoSettings(record?.auto) ?? {};
    return { on: s.moments !== 0, react: s.react !== false, keep: s.keep ?? MOMENTS_KEEP_DEFAULT };
}

/** 现在的设置（读 PhoneRecord；没有 = 默认）：{on, daily: 每天最多问几次, dailyMin: 每天至少要真的发几次（0…daily）} */
export function autoSettings(record) {
    const s = normalizeAutoSettings(record?.auto) ?? {};
    const daily = s.daily ?? AUTO_DAILY_DEFAULT;
    return { on: s.off !== true, daily, dailyMin: s.dailyMin ?? clampMin(undefined, daily) };
}

/** 自动请求的三种（2026-12-08，「自动消息」一节的三个勾选） */
export const AUTO_KINDS = Object.freeze(['proactive', 'calendar', 'moments']);

/**
 * 这一种自动请求现在允不允许：总开关开着 + 这一种的勾选开着（proactive / calendar 只有 false 才算关；moments 只有 0 才算关）。不认得的 kind = false。
 * 只看开关，不看每天次数 / 好友开关 / 忙不忙。注意 appointOn（平时请求里拼不拼约定规则）【故意不看】calendar 勾选：只跟总开关走，提示逐字节不变（命中缓存）。
 */
export function autoKindOn(record, kind) {
    const s = normalizeAutoSettings(record?.auto) ?? {};
    if (s.off === true) return false;
    if (kind === 'proactive') return s.proactive !== false;
    if (kind === 'calendar') return s.calendar !== false;
    if (kind === 'moments') return s.moments !== 0;
    return false;
}

/** 本地日期 'YYYY-MM-DD'（每日次数按它翻日） */
export function localDay(now) {
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

const countOf = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
/**
 * PhoneRecord.autoUsage 的规范化：{day, used, sent?, who?}；形状不对 = null（= 今天还没问过）。旧版本写过的 appts（约定每天的次数，2026-11-30 随约定一起废了）读到就丢。
 * sent（2026-12-03）：今天角色「真的发了」几次——只有两种算：主动消息真的写入了气泡、刷朋友圈那一轮真的发了帖，各算 1（一次请求算 1）。
 *   只点赞 / 评论、回应用户的帖子 / 评论都不算。
 *   > 0 才写；跨天和 used 一起清零。它只用来决定主动消息的说明用不用强制版（sent < dailyMin），不参与「还能问几次」。
 */
export function normalizeAutoUsage(v) {
    if (!isObj(v) || !/^\d{4}-\d{2}-\d{2}$/.test(v.day ?? '')) return null;
    const used = countOf(v.used);
    const sent = countOf(v.sent);
    const who = Array.isArray(v.who) ? [...new Set(v.who.filter(isNonEmptyStr))].slice(-USAGE_WHO_MAX) : [];
    const out = { day: v.day, used };
    if (sent) out.sent = sent;
    if (who.length) out.who = who;
    return out;
}

/** 今天的用量：记录上是别的日子（翻日了）/ 没有 / 坏了 → 今天从 0 算 */
export function usageToday(usage, now) {
    const day = localDay(now);
    const u = normalizeAutoUsage(usage);
    return u && u.day === day ? { day, used: u.used, sent: u.sent ?? 0, who: u.who ?? [] } : { day, used: 0, sent: 0, who: [] };
}

/** 今天还要强制吗：今天「发了」的次数还没到 dailyMin（主动消息的说明用强制版）。总开关关着也照算（调用方只在要发主动消息时问） */
export function forceToday(record, now) {
    return usageToday(record?.autoUsage, now).sent < autoSettings(record).dailyMin;
}

/** 今天还能问几次（总开关关着 = 0） */
export function remainingToday(record, now) {
    const s = autoSettings(record);
    if (!s.on || !autoKindOn(record, 'proactive')) return 0;   // 「主动消息」勾选关着（2026-12-08）也 = 0
    return Math.max(0, s.daily - usageToday(record?.autoUsage, now).used);
}

/**
 * 要问一次之前：用量 +1、记下轮到了谁（调度在发请求【之前】把它写下去）。返回新的 autoUsage（翻日时整个换成新的一天）。
 */
export function bumpUsage(usage, sessionId, now) {
    const u = usageToday(usage, now);
    const who = [...u.who.filter(x => x !== sessionId), sessionId].slice(-USAGE_WHO_MAX);
    return { day: u.day, used: u.used + 1, ...(u.sent ? { sent: u.sent } : {}), who };
}

/**
 * 角色真的发了一次（写入之后）：sent +1，其余不动（翻日时整个换成新的一天：used 0、sent 1）。返回新的 autoUsage。
 * 写失败无所谓（最坏多强制一次；总次数仍被 daily 封住）。
 */
export function bumpSent(usage, now) {
    const u = usageToday(usage, now);
    const out = { day: u.day, used: u.used, sent: u.sent + 1 };
    if (u.who.length) out.who = u.who;
    return out;
}

// ═══════════════════════════ 资格 ═══════════════════════════

/** 最后一条消息的时间（不算 system 灰字）；一条都没有 = 建会话的时间（读不出来 = 0） */
export function lastActivityAt(session) {
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.role !== 'system' && Number.isFinite(msgs[i]?.at)) return msgs[i].at;
    const t = Date.parse(session?.createdAt ?? '');
    return Number.isFinite(t) ? t : 0;
}

/**
 * 从末尾往前、到最近一条用户气泡为止，主动发来的有几批（auto: true 的 assistant 气泡，按 gen 数；没有 gen 的每条算一批）。
 * 中间夹着的普通回复（没有 auto）不打断、也不算。
 */
export function unansweredAutoBatches(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const gens = new Set();
    let loose = 0;
    for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m?.role === 'user') break;
        if (m?.role === 'assistant' && m.auto === true) { if (isNonEmptyStr(m.gen)) gens.add(m.gen); else loose++; }
    }
    return gens.size + loose;
}

/** 这个好友的开关开着吗（autoMsg 只有 false 才算关） */
export const friendAutoOn = session => session?.autoMsg !== false;

/** 这个好友的自动请求开着吗：总开关开 + 这个好友的开关开（日历事项的触发、平时请求里拼「约定」规则都看它） */
export const appointOn = (record, session) => autoSettings(record).on && friendAutoOn(session);

/**
 * 能自动发消息的会话：私聊且卡还在；或者群聊且至少还有一个成员的卡在（2026-11-30 拉群：群整体当成一个会话加入同一个轮换、共用每日次数）。
 * 群里卡被删了的成员只是不再出现在提示里（phone-gen.js），整个群只在一个成员都不剩时才「只能看」。
 */
export const liveChat = (s, cardIds) => (isGroupChat(s) ? Array.isArray(s.cards) && s.cards.some(id => isNonEmptyStr(id) && cardIds.has(id)) : isPrivateChat(s) && cardIds.has(s.cards[0]));

/**
 * 这次检查里有资格被问「要不要主动找对方」的会话，按谁先轮到排好（契约「主动消息」的资格 1–5 和排序）。
 * 不看每日剩下几次（调用方按 remainingToday 取前几个）；总开关关着 = []。
 * @param {Object[]} sessions   规范化过的会话
 * @param {{now: Date, record: Object|null, cardIds: Set<string>, skip?: Set<string>}} o   skip：这次不考虑的会话（正显示在屏幕上的）
 * @returns {Object[]}
 */
export function proactiveCandidates(sessions, { now, record, cardIds, skip = new Set() }) {
    if (!autoKindOn(record, 'proactive')) return [];   // 总开关或「主动消息」勾选关着（2026-12-08）
    const t = now.getTime();
    const who = new Set(usageToday(record?.autoUsage, now).who);
    return (Array.isArray(sessions) ? sessions : [])
        .filter(s => s && liveChat(s, cardIds) && friendAutoOn(s) && !skip.has(s.id) && !who.has(s.id)
            && t - lastActivityAt(s) >= AUTO_GAP_MS && unansweredAutoBatches(s.messages) < AUTO_MAX_UNANSWERED)
        .sort((a, b) => lastActivityAt(b) - lastActivityAt(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ═══════════════════════════ 时间戳 ═══════════════════════════

/**
 * 主动消息的模拟时间：[现在 − 2 小时, 现在 − 1 分钟] 里均匀取一刻（不早于 lastAt + 1）。
 * 资格要求距最后一条已过 4 小时，所以正常情况下这一段整个都在最后一条之后；lastAt 异常（在将来）时退成 lastAt + 1。
 * @param {{now: Date, lastAt: number, rand?: () => number}} o
 */
export function simulatedAt({ now, lastAt, rand = Math.random }) {
    const t = now.getTime();
    const floor = (Number.isFinite(lastAt) ? lastAt : 0) + 1;
    const lo = Math.max(t - SIM_WINDOW_MS, floor);
    const hi = Math.max(lo, t - SIM_LATEST_MS);
    let r = Number(rand());
    if (!Number.isFinite(r) || r < 0) r = 0;
    if (r >= 1) r = 0.999999;
    return lo + Math.floor(r * (hi - lo + 1));
}

/**
 * 写回那一刻真正用的起始时间：想要的时间，但不早于会话里最后一条（+1）、不早于已读位置（+1）——气泡顺序不乱、一定算未读。
 * （生成的这几秒里用户可能发了新消息；这时就接在它后面。）
 */
export function autoBaseAt(desired, session) {
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    const last = msgs.length ? msgs[msgs.length - 1].at : -Infinity;
    const read = Number.isFinite(session?.readAt) ? session.readAt : -Infinity;
    return Math.max(Number.isFinite(desired) ? desired : 0, last + 1, read + 1);
}

// ═══════════════════════════ 回复里的 [不发] ═══════════════════════════

/** 这一个气泡是不是 [不发]（全角括号也认） */
export const isSkipBubble = b => typeof b?.content === 'string' && SKIP_LINE.test(b.content.trim());

