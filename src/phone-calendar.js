// 手机 Chat 里的日历（Calendar）的纯逻辑（2026-11-30；契约 types.js 末尾「Calendar」一节）。不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-calendar.test.mjs）。
// 存储和读写入口在 src/ui/phone/calendar-store.js，调度（到点了给谁发请求）在 src/ui/phone/phone-auto.js，界面在 src/ui/phone/chat/calendar.js、calendar-edit.js。
//
// 这原来是「约定」（偷偷存在会话上、到点发一次、失败再试一次、每天最多 6 次……）。2026-11-30 用户改成看得见的日历，规则也换成了一条：
//   一个事项（或重复事项的某一次）的时间 ≤ 这个好友会话的「已处理到」时刻 = 已结束。
//   「已处理到」= max(会话最后一条消息的时间, handledUntil, 建会话的时间)。
//   每次检查时，时间落在（已处理到, 现在] 之间的那几次 = 到点了，给这个好友发【一次】请求；发之前先把 handledUntil 推到「现在」并落盘，
//   所以不管请求成功、失败、[不发]、刷新、崩溃，这一批都不会再触发第二次（失败不重试，用户同意的）。
//   另外每个事项有个 since（存下 / 改时间 / 恢复进来的时刻）：早于它的各次一律算已结束——
//   用户加一个「昨天 8 点」的事项、恢复一份别人的备份，都不会因此花一次钱。
//
// 要「现在几点」的函数都从参数拿（now），测试可以随便造时间。重复事项按本地时间展开（每天 8 点就是本地的 8 点；夏令时的那一小时不特别处理）。
// 只 import phone-auto.js（它不 import 任何东西）：phone-data.js 要 import 这里（会话的规范化），反过来会成环。

import { phoneTimeText, lastActivityAt, autoSettings, friendAutoOn, SKIP_TOKEN, unansweredAutoBatches, AUTO_MAX_UNANSWERED, liveChat } from './phone-auto.js';
import { isPrivateChat, isGroupTarget, sessionTarget } from './phone-kind.js';
import { PACE_LEAD_MAX, PACE_SPAN_MAX } from './phone-pace.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ═══════════════════════════ 常量 ═══════════════════════════

/** IndexedDB 里存日历的键（{v: 1, events: CalEvent[]}）。以 phone 开头：整体备份按键名白名单走（phone-backup.js isPhoneBackupKey 认它） */
export const CAL_KEY = 'phonecal';
/** 事由最长几个字 */
export const WHAT_MAX = 60;
/** 事项总数上限（防呆）：超了先丢最早的已结束的（不重复、时间已经过了的），还超就丢最早存下的 */
export const MAX_EVENTS = 500;
/** 读入时的兜底上限（读入不按 MAX_EVENTS 裁：恢复取并集时不能顺手删本机的东西；只防坏数据把它撑爆） */
export const READ_MAX_EVENTS = 5000;
/** 角色在一次回复里最多订几个事项（多的丢掉） */
export const MARKS_PER_REPLY = 3;
/** 角色订的事项时间至少要在多久以后（保留原来约定的规则：「一分钟后」这种不收，不然模型能每次都给自己订一个马上到点的） */
export const MIN_LEAD_MS = 10 * MINUTE;
/** 角色订的事项最远到多久以后（再远的多半是模型算错了年份，当认不出） */
export const MAX_AHEAD_MS = 366 * DAY;
/** 「每 N 小时」的 N：最少 1（重复间隔最短 1 小时），最多 720（30 天） */
export const HOUR_N_MIN = 1;
export const HOUR_N_MAX = 720;
/** 平时请求末尾「接下来的事项」：最多几条、只列多少天内的 */
export const AGENDA_MAX = 5;
export const AGENDA_DAYS = 7;
/** 一次检查里因事项触发的请求总数的硬顶（另外每个好友最多一次） */
export const CAL_PER_CHECK = 10;
/** 展开重复事项时最多走多少步（防坏数据卡死页面：每天一次的事项走 10 万步 = 270 年） */
const MAX_STEPS = 100000;

/** 重复的单位 */
export const REP_UNITS = Object.freeze(['hour', 'day', 'week', 'month']);

// ═══════════════════════════ 规范化 ═══════════════════════════

/** 事由：压成一行、去首尾空白、最长 WHAT_MAX 字；空 = ''（调用方当认不出） */
export function cleanWhat(v) {
    if (!isStr(v)) return '';
    return Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, WHAT_MAX).join('').trim();
}

/** 重复规则：{unit: 'hour', n: 1–720} / {unit: 'day'|'week'|'month'}；不认得 / 不重复 = null */
export function normalizeRep(v) {
    if (!isObj(v) || !REP_UNITS.includes(v.unit)) return null;
    if (v.unit !== 'hour') return { unit: v.unit };
    const n = Number(v.n);
    if (!Number.isInteger(n) || n < HOUR_N_MIN || n > HOUR_N_MAX) return null;
    return { unit: 'hour', n };
}

/** 给谁：'all'（所有好友，含以后加的）或卡 id 的列表（去重、去空）；空列表 / 坏的 = null */
export function normalizeWho(v) {
    if (v === 'all') return 'all';
    if (!Array.isArray(v)) return null;
    const list = [...new Set(v.filter(isNonEmptyStr))];
    return list.length ? list : null;
}

/**
 * 一个事项的规范化（读入容错）：不是对象 / 时间不是有限数 / 事由空 / 给谁不对 = null（丢掉）。
 * by 只认 'char'（角色在聊天里订的），别的一律 'me'（用户自己加的）。since 坏了 = 0（= 不限制，宁可照规则判断）。
 * @returns {{id: string, at: number, what: string, who: 'all'|string[], rep?: Object, by: 'me'|'char', since: number}|null}
 */
export function normalizeEvent(e) {
    if (!isObj(e) || !isNonEmptyStr(e.id) || !isNum(e.at)) return null;
    const what = cleanWhat(e.what);
    const who = normalizeWho(e.who);
    if (!what || !who) return null;
    const out = { id: e.id, at: Math.round(e.at), what, who: who === 'all' ? 'all' : who };
    const rep = normalizeRep(e.rep);
    if (rep) out.rep = rep;
    out.by = e.by === 'char' ? 'char' : 'me';
    out.since = isNum(e.since) ? Math.round(e.since) : 0;
    return out;
}

/**
 * 'phonecal' 记录的规范化：不是对象 = null；events 里的坏项丢掉、id 重复丢后一个；兜底最多 READ_MAX_EVENTS 条；一条都没有 = null（= 没有这个键）。
 * 不认识的顶层字段丢掉（这条记录只有 events）。
 * @returns {{v: 1, events: Object[]}|null}
 */
export function normalizeCalendar(raw) {
    if (!isObj(raw) || !Array.isArray(raw.events)) return null;
    const events = [], ids = new Set();
    for (const x of raw.events) {
        if (events.length >= READ_MAX_EVENTS) break;
        const e = normalizeEvent(x);
        if (!e || ids.has(e.id)) continue;
        ids.add(e.id);
        events.push(e);
    }
    return events.length ? { v: 1, events } : null;
}
export const calendarEmpty = rec => !rec?.events?.length;

/** PhoneSession.handledUntil（「已处理到」里由我们写的那一部分，毫秒）：有限正数才算，别的 = undefined（不写） */
export const normalizeHandledUntil = v => (isNum(v) && v > 0 ? Math.round(v) : undefined);

// ═══════════════════════════ 重复展开 ═══════════════════════════

/** 一个月有几天（m 是 0–11，可以超出范围，Date 自己进位） */
const daysIn = (y, m) => new Date(y, m + 1, 0).getDate();

/**
 * 第 k 次（k = 0 是 at 本身）的时间。每天 / 每周 / 每月按本地时间（几点几分不变）；
 * 每月遇到没有那一天的月份（31 号 → 2 月）取那个月的最后一天（暂定的取舍，见报告）。不重复的只有 k = 0。
 */
export function occurrenceAt(ev, k) {
    const rep = ev.rep;
    if (!rep) return k === 0 ? ev.at : NaN;
    if (rep.unit === 'hour') return ev.at + k * rep.n * HOUR;
    const d = new Date(ev.at);
    const y = d.getFullYear(), m = d.getMonth(), day = d.getDate(), hh = d.getHours(), mm = d.getMinutes(), ss = d.getSeconds(), ms = d.getMilliseconds();
    if (rep.unit === 'day') return new Date(y, m, day + k, hh, mm, ss, ms).getTime();
    if (rep.unit === 'week') return new Date(y, m, day + 7 * k, hh, mm, ss, ms).getTime();
    const ty = y + Math.floor((m + k) / 12), tm = ((m + k) % 12 + 12) % 12;
    return new Date(ty, tm, Math.min(day, daysIn(ty, tm)), hh, mm, ss, ms).getTime();
}

/** 大概的周期（只用来估算从第几次开始走，不用于结果） */
const approxPeriod = rep => (rep.unit === 'hour' ? rep.n * HOUR : rep.unit === 'day' ? DAY : rep.unit === 'week' ? 7 * DAY : 28 * DAY);

/**
 * 时间落在 (lo, hi] 里的各次：{count, first, last}（一次都没有 = count 0，first / last = null）。
 * 每 N 小时直接算；每天 / 每周 / 每月从估算的那一次往后走（估算按最短的周期，所以不会跳过）。
 */
export function occurrencesIn(ev, lo, hi) {
    const none = { count: 0, first: null, last: null };
    if (!(hi > lo)) return none;
    if (!ev.rep) return ev.at > lo && ev.at <= hi ? { count: 1, first: ev.at, last: ev.at } : none;
    if (ev.rep.unit === 'hour') {
        const p = ev.rep.n * HOUR;
        const k0 = lo < ev.at ? 0 : Math.floor((lo - ev.at) / p) + 1;
        const k1 = hi < ev.at ? -1 : Math.floor((hi - ev.at) / p);
        return k1 >= k0 ? { count: k1 - k0 + 1, first: ev.at + k0 * p, last: ev.at + k1 * p } : none;
    }
    let k = lo <= ev.at ? 0 : Math.max(0, Math.floor((lo - ev.at) / approxPeriod(ev.rep)) - 2);
    // 估算用了偏小的周期（每月按 28 天）可能走到 lo 后面太远——往回退到 lo 之前（每月最多退几步）
    while (k > 0 && occurrenceAt(ev, k) > lo) k = Math.max(0, k - 3);
    let count = 0, first = null, last = null;
    for (let steps = 0; steps < MAX_STEPS; steps++, k++) {
        const t = occurrenceAt(ev, k);
        if (t > hi) break;
        if (t > lo) { count++; if (first === null) first = t; last = t; }
    }
    return { count, first, last };
}

/** 晚于 t 的第一次（没有 = null：不重复、而且已经过了） */
export function nextAfter(ev, t) {
    if (!ev.rep) return ev.at > t ? ev.at : null;
    if (ev.at > t) return ev.at;
    if (ev.rep.unit === 'hour') { const p = ev.rep.n * HOUR; return ev.at + (Math.floor((t - ev.at) / p) + 1) * p; }
    let k = Math.max(0, Math.floor((t - ev.at) / approxPeriod(ev.rep)) - 2);
    while (k > 0 && occurrenceAt(ev, k) > t) k = Math.max(0, k - 3);
    for (let steps = 0; steps < MAX_STEPS; steps++, k++) { const x = occurrenceAt(ev, k); if (x > t) return x; }
    return null;
}

/** 不晚于 t 的最后一次（没有 = null：第一次都还没到） */
export function lastAtOrBefore(ev, t) {
    if (ev.at > t) return null;
    return occurrencesIn(ev, ev.at - 1, t).last;
}

// ═══════════════════════════ 「已结束」「到点了」 ═══════════════════════════

/** 这个事项和这张卡有关吗（所有好友 / 列表里有它） */
// 2026-11-30 拉群：对象可以是卡 id（私聊好友）或 'g:<会话 id>'（群，phone-kind.js groupTarget）。「所有好友」【不包含群】（用户定的），群要单独勾上
export const eventFor = (ev, target) => (ev.who === 'all' ? !isGroupTarget(target) : Array.isArray(ev.who) && ev.who.includes(target));

/** 会话建的时间（毫秒；读不出来 = 0） */
const createdMs = s => { const t = Date.parse(s?.createdAt ?? ''); return Number.isFinite(t) ? t : 0; };

/**
 * 这个好友会话的「已处理到」：max(最后一条消息的时间（不算 system 灰字）, handledUntil, 建会话的时间)。
 * 时间 ≤ 它的各次都算已结束。新加的好友从加好友那一刻起（建会话的时间）：「所有好友」的旧事项不会对它补触发。
 */
export function handledAt(session) {
    return Math.max(realCap(lastActivityAt(session), session, lastTalk(session)), normalizeHandledUntil(session?.handledUntil) ?? 0, createdMs(session));
}

/**
 * 气泡时间错开之后（2026-12-03，phone-pace.js）：一批回复的时间可能比它真正写下的那一刻超前几分钟。「已处理到」要的是【真的聊到了什么时候】，
 * 不能让超前的时间把那几分钟里到点的事悄悄算成「已经提过」。会话的 updatedAt 是最后一次改消息时的真实时间（写回复 / 发消息 / 编辑 / 删除都会更新），
 * 所以拿它给消息时间封个顶：min(消息时间, updatedAt)。以前的数据消息时间本来就 ≤ updatedAt，结果和原来一模一样；读不出 updatedAt = 不封顶。
 * 只会让「已处理到」比原来晚（≥ 错开之前的写入时刻），不会更早——不会因此多触发。
 */
function realCap(msgAt, session, msg) {
    // 只给「被错开过的」那种消息封顶：主动消息 / 日历到点的气泡（auto）用的是给定的时间（模拟的 / 事项的时间），本来就不超前，不动；
    // 往前挪最多 PACE_LEAD_MAX + PACE_SPAN_MAX（错开最多能攒出来的超前量，8 分钟）——别的原因（时钟出过问题、测试里造的将来时间）造成的差距不在这里补，
    // 免得「已处理到」往前挪太多、把早就处理过的事又算成没提过（多花钱）
    if (msg?.auto === true) return msgAt;
    const u = Date.parse(session?.updatedAt ?? '');
    return Number.isFinite(u) ? Math.max(Math.min(msgAt, u), msgAt - PACE_LEAD_MAX - PACE_SPAN_MAX) : msgAt;
}

/** 最后一条不是 system 的消息（realCap 要看它是不是 auto） */
function lastTalk(session) {
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.role !== 'system' && isNum(msgs[i]?.at)) return msgs[i];
    return null;
}

/**
 * 平时那次请求拼「到点了」时用的「已处理到」：和 handledAt 一样，但不算末尾这一批还没被回过的用户气泡——
 * 正聊着的时候到点了（角色 7:58 回了一句，8:00 到点，用户 8:01 又说了一句），用户的这一句不该让「8:00 的事」算已经提过了：
 * 这一次请求正是角色提它的机会。等这次回复写下来，最后一条就越过它了。
 */
export function promptHandledAt(session) {
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    let i = msgs.length - 1;
    while (i >= 0 && (msgs[i]?.role === 'user' || msgs[i]?.role === 'system')) i--;
    let last = 0, lastMsg = null;
    for (; i >= 0; i--) if (msgs[i]?.role !== 'system' && isNum(msgs[i]?.at)) { last = msgs[i].at; lastMsg = msgs[i]; break; }
    return Math.max(realCap(last, session, lastMsg), normalizeHandledUntil(session?.handledUntil) ?? 0, createdMs(session));
}

/** 一个事项对「已处理到 = floor」的这个好友来说，(floor, now] 里到点的各次；早于 since 的不算 */
export function dueOf(ev, floor, now) {
    return occurrencesIn(ev, Math.max(floor, ev.since ?? 0), now);
}

/**
 * 这个好友（卡 id）现在到点了的事项：[{ev, count, last}]，按最近一次的时间先后。
 * @param {Object[]} events
 * @param {string} cardId
 * @param {number} floor   「已处理到」（handledAt / promptHandledAt）
 * @param {number} now
 */
export function dueFor(events, cardId, floor, now) {
    const out = [];
    for (const ev of Array.isArray(events) ? events : []) {
        if (!eventFor(ev, cardId)) continue;
        const r = dueOf(ev, floor, now);
        if (r.count) out.push({ ev, count: r.count, last: r.last });
    }
    return out.sort((a, b) => a.last - b.last || (a.ev.id < b.ev.id ? -1 : 1));
}

/** 能收日历提醒的会话的「对象」：私聊且卡还在 → 卡 id；群里至少还有一个成员的卡在 → 'g:<会话 id>'（phone-auto.js liveChat）；别的 = null */
const liveTarget = (s, cardIds) => (s && liveChat(s, cardIds) ? sessionTarget(s) : null);

/** 这个好友连着 AUTO_MAX_UNANSWERED 批自动消息没回：日历到点也先不发（见 dueSessions） */
export const calendarHeld = s => unansweredAutoBatches(s?.messages) >= AUTO_MAX_UNANSWERED;

/**
 * 这次检查要因事项发请求的好友（每个好友最多一个，契约「Calendar」的触发规则）：
 *   总开关开着、这个好友的主动消息开关开着、单聊且卡还在、不在 skip 里（正显示在屏幕上的）；
 *   同一张卡有好几个会话（恢复备份带来的）时只算第一个；到点集合不空。
 *   连着没回（2026-11-30 用户定的）：这个好友最近连续 AUTO_MAX_UNANSWERED（2）批自动发来的消息用户都没回（主动消息和日历到点触发的合在一起数，
 *   phone-auto.js unansweredAutoBatches；回 [不发] 的那次不产生气泡、不算一批）→ 不选它：不发请求、也【不推进】「已处理到」。
 *   用户在这个会话里回了消息之后，最后一条消息的时间越过那些到点的事，它们按原规则算已结束（不补发）。
 * 按最近一次到点的时间先后，最多 max 个（CAL_PER_CHECK）。
 * @param {Object[]} events
 * @param {Object[]} sessions
 * @param {{now: Date, record: Object|null, cardIds: Set<string>, skip?: Set<string>, max?: number}} o
 * @returns {{sessionId: string, cardId: string, items: {ev: Object, count: number, last: number}[], latest: number}[]}
 */
export function dueSessions(events, sessions, { now, record, cardIds, skip = new Set(), max = CAL_PER_CHECK }) {
    if (!autoSettings(record).on || !events?.length) return [];
    const t = now.getTime();
    const seen = new Set(), out = [];
    for (const s of Array.isArray(sessions) ? sessions : []) {
        // cardId 沿用旧名字，值是「对象」：私聊 = 卡 id，群 = 'g:<会话 id>'（2026-11-30 拉群）
        const cardId = liveTarget(s, cardIds);
        if (!cardId || seen.has(cardId)) continue;
        seen.add(cardId);
        if (!friendAutoOn(s) || skip.has(s.id) || calendarHeld(s)) continue;
        const items = dueFor(events, cardId, handledAt(s), t);
        if (items.length) out.push({ sessionId: s.id, cardId, items, latest: items[items.length - 1].last });
    }
    return out.sort((a, b) => a.latest - b.latest || (a.sessionId < b.sessionId ? -1 : 1)).slice(0, Math.max(0, max));
}

/**
 * 因事项触发的那次请求，气泡用什么时间：到点事项里最晚那一次，但不晚于现在（写回时 phone-auto.js autoBaseAt 还会再保证不早于会话最后一条 +1）。
 */
export const dueBubbleAt = (items, now) => Math.min(Math.max(...items.map(x => x.last)), now.getTime());

/**
 * Calendar 页的议程（界面用，纯函数）：每个事项放进「还没到 / 到点了」或「已结束」。
 *   还没到：有晚于现在的下一次（重复的永远在这里；显示下一次的时间）；
 *   到点了（pending）：不重复、时间已过，但还有哪个相关的好友没「处理到」它（等着下次检查去提醒，或等用户发消息时角色提起）——也放在上面，排最前；
 *   已结束：不重复、时间已过、相关的好友都处理过了（或者一个相关的好友都没有了）。
 * 「相关的好友」= 单聊、卡还在的会话里和它有关的（所有好友 = 全部）；同一张卡只看第一个会话。
 * @param {Object[]} events
 * @param {Object[]} sessions   规范化过的会话
 * @param {{now: number, cardIds: Set<string>}} o
 * @returns {{upcoming: {ev: Object, at: number, pending: boolean}[], ended: {ev: Object, at: number}[]}}
 *   upcoming 按时间先后（到点了的在最前）；ended 新的在前
 */
export function agendaView(events, sessions, { now, cardIds }) {
    const friends = [], seen = new Set();
    for (const s of Array.isArray(sessions) ? sessions : []) {
        const target = liveTarget(s, cardIds);
        if (!target || seen.has(target)) continue;
        seen.add(target);
        friends.push({ cardId: target, floor: handledAt(s) });
    }
    const upcoming = [], ended = [];
    for (const ev of Array.isArray(events) ? events : []) {
        const next = nextAfter(ev, now);
        if (next !== null) { upcoming.push({ ev, at: next, pending: false }); continue; }
        const pending = friends.some(f => eventFor(ev, f.cardId) && dueOf(ev, f.floor, now).count > 0);
        if (pending) upcoming.push({ ev, at: ev.at, pending: true }); else ended.push({ ev, at: ev.at });
    }
    upcoming.sort((a, b) => (b.pending - a.pending) || a.at - b.at || (a.ev.id < b.ev.id ? -1 : 1));
    ended.sort((a, b) => b.at - a.at || (a.ev.id < b.ev.id ? -1 : 1));
    return { upcoming, ended };
}

// ═══════════════════════════ 给人 / 给模型看的文字 ═══════════════════════════

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const pad2 = n => String(n).padStart(2, '0');
/** 「12月1日 星期二 08:00」（不是今年的带上年份） */
export function shortWhen(t, now = new Date()) {
    const d = new Date(t);
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`} ${WEEKDAYS[d.getDay()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 重复规则的说法：每天 / 每周 / 每月 / 每小时 / 每 3 小时；不重复 = '' */
export function repText(rep) {
    if (!rep) return '';
    if (rep.unit === 'hour') return rep.n === 1 ? '每小时' : `每 ${rep.n} 小时`;
    return rep.unit === 'day' ? '每天' : rep.unit === 'week' ? '每周' : '每月';
}

/** 一条到点的事在说明里的写法（重复的写「错过了 N 次，最近一次是 …」） */
function dueItemText({ ev, count, last }, now) {
    const who = ev.by === 'char' ? '你们约好的' : '对方在日历上记的';
    if (!ev.rep) return `${who}：${ev.what}（${shortWhen(ev.at, now)}）`;
    const times = count > 1 ? `错过了 ${count} 次，最近一次是 ${shortWhen(last, now)}` : `这一次是 ${shortWhen(last, now)}`;
    return `${who}：${ev.what}（${repText(ev.rep)}，${times}）`;
}

/**
 * 因事项触发的那次请求末尾的说明（放在最后那条 system 的最末尾，同主动消息的 autoNote）。
 * 允许 [不发]。不让它一次次补「错过的」：攒了很多次的每小时提醒，说一次就够了。
 */
export function calendarDueNote(items, now) {
    return [`（这不是对方发来的消息。）现在是 ${phoneTimeText(now)}。日历上到点了：`,
        ...items.map(x => `- ${dueItemText(x, now)}`),
        `请按你的性格和你们的关系，自然地来找对方（提醒、问候或者聊起这件事都行；错过了好几次的不用一次次补）；如果觉得现在不合适，也可以只回一行 ${SKIP_TOKEN}，别的什么都不写。`].join('\n');
}

/**
 * 平时那次请求最后那条 system 里的日程（放在「现在是……」之后）：
 *   「接下来的日程」：和这个好友有关、下一次在 (现在, 现在 + 7 天] 里的，最近的最多 5 条；
 *   「到点了」：时间已经过了「已处理到」（promptHandledAt）但还没触发的（比如正聊着的时候到点了）。
 * 两样都没有 = ''（调用方不放，请求和以前逐字节一样）。
 * @param {Object[]} events
 * @param {Object} session   规范化过的会话（重新生成时调用方先去掉要替换的那批）
 * @param {Date} now
 */
export function calendarPromptNote(events, session, now) {
    const cardId = sessionTarget(session);   // 私聊 = 卡 id；群 = 'g:<会话 id>'（2026-11-30）
    if (!cardId || !events?.length) return '';
    const t = now.getTime();
    const mine = events.filter(ev => eventFor(ev, cardId));
    if (!mine.length) return '';
    const lines = [];
    const due = dueFor(mine, cardId, promptHandledAt(session), t);
    if (due.length) lines.push(`（日历上已经到点、还没提过的事：${due.map(x => dueItemText(x, now)).join('；')}。可以在这次回复里自然地提一下。）`);
    const next = mine.map(ev => ({ ev, at: nextAfter(ev, t) })).filter(x => x.at !== null && x.at <= t + AGENDA_DAYS * DAY)
        .sort((a, b) => a.at - b.at || (a.ev.id < b.ev.id ? -1 : 1)).slice(0, AGENDA_MAX);
    if (next.length) lines.push(`（日历上接下来的事：${next.map(x => `${shortWhen(x.at, now)} ${x.ev.what}${x.ev.rep ? `（${repText(x.ev.rep)}）` : ''}`).join('；')}。）`);
    return lines.join('\n');
}

// ═══════════════════════════ 角色在回复里订事项的标记 ═══════════════════════════

/**
 * 规则（平时的请求、总开关和好友开关都开着时，phone-prompt.js 放在系统提示里搜图规则之后）。
 * 【每次一样的字】：例子里的日期是写死的，不随今天变（变了接口的前缀缓存每天断一次）。
 * 2026-11-30：原来的「约定」规则加上重复写法；说明这一行不会显示成消息、会记进日历。
 */
export const CALENDAR_RULE = '如果你们在聊天里约好了之后（比如明天、下周）要做的事，在这次回复的最后单独加一行 [约定:YYYY-MM-DD HH:MM 事由]：'
    + '时间按最后那条「现在是……」推算，用 24 小时制，事由写短一点，比如 [约定:2026-11-30 08:00 叫对方起床]。'
    + '要重复的在时间后面写「每天」「每周」「每月」或「每N小时」（至少每 1 小时），比如 [约定:2026-11-30 08:00 每天 叫对方起床]。'
    + '这一行不会显示成消息，会记进你们共同的日历，到时间了会提醒你；没有约好什么就不要写。';
/** 旧名字（以前的约定规则），别处的 import 不用改 */
export const APPOINT_RULE = CALENDAR_RULE;

/** 一行里的约定标记：[约定:…]（也认全角括号 / 冒号、【】）；写到一半没有右括号的，从开头到行尾都算 */
const MARK_TOKEN = /[[［【]\s*约定\s*[:：]([^\]］】\n]*)(?:[\]］】]|$)/g;

/**
 * 从一行里去掉所有约定标记（不管功能开没开：标记永远不显示成气泡）。
 * @returns {{line: string, tokens: string[]}}   line：去掉之后的（首尾空白去掉）；tokens：每个标记冒号后面的原文
 */
export function stripAppointTokens(line) {
    const tokens = [];
    const rest = String(line ?? '').replace(MARK_TOKEN, (_m, body) => { tokens.push(body); return ''; });
    return { line: tokens.length ? rest.trim() : String(line ?? ''), tokens };
}

// 日期：2026-11-30 / 2026/11/30 / 2026.11.30 / 2026年11月30日；时间 H:MM 或 HH:MM（全角冒号也认）；后面是（可选的重复写法 +）事由
const MARK_BODY = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?\s*[T\s]?\s*(\d{1,2})\s*[:：]\s*(\d{2})\s*(.*)$/;
// 重复写法：后面要跟空白或分隔符（「每天都要……」这种不算重复，整个当事由）
const REP_HEAD = /^(每天|每日|每周|每星期|每礼拜|每月|每小时|每\s*(\d{1,4})\s*个?\s*小时)(?:\s+|[,，、:：;；]\s*)(.*)$/;

/**
 * 认一条标记：冒号后面的原文 → {at, what, rep?}；认不出 → null（整条丢掉，同样不显示）。
 * 认不出：日期 / 时间不对（2 月 30 日、25:00）、事由是空的、时间不在「现在 + 10 分钟之后、一年之内」。
 * 重复写法认不出（「每两天」）= 当不重复，那几个字留在事由里；「每 0 小时」「每 1000 小时」= 当不重复（间隔最短 1 小时）。
 * @param {string} body
 * @param {Date} now
 */
export function parseCalendarMark(body, now) {
    const m = MARK_BODY.exec(String(body ?? '').trim());
    if (!m) return null;
    const [y, mo, d, hh, mm] = m.slice(1, 6).map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) return null;
    const at = new Date(y, mo - 1, d, hh, mm, 0, 0);
    if (at.getFullYear() !== y || at.getMonth() !== mo - 1 || at.getDate() !== d) return null;   // 2 月 30 日这种：Date 自己进位了
    const t = at.getTime(), n = now.getTime();
    if (!(t > n + MIN_LEAD_MS) || t - n > MAX_AHEAD_MS) return null;
    let rest = m[6].replace(/^[\s,，、:：;；\-—~～]+/, '');
    let rep = null;
    const r = REP_HEAD.exec(rest);
    if (r) {
        const w = r[1];
        const cand = w === '每天' || w === '每日' ? { unit: 'day' } : /^每(周|星期|礼拜)$/.test(w) ? { unit: 'week' } : w === '每月' ? { unit: 'month' }
            : w === '每小时' ? { unit: 'hour', n: 1 } : { unit: 'hour', n: Number(r[2]) };
        rep = normalizeRep(cand);
        if (rep) rest = r[3];
    }
    const what = cleanWhat(rest.replace(/^[\s,，、:：;；\-—~～]+/, ''));
    if (!what) return null;
    return rep ? { at: t, what, rep } : { at: t, what };
}

// ═══════════════════════════ 改记录的纯函数 ═══════════════════════════

/** 判重用的「内容」：给谁 + 时间 + 事由 + 重复规则（不看 id、谁订的、since） */
export function eventSig(ev) {
    const who = ev.who === 'all' ? 'all' : [...ev.who].sort().join(',');
    const rep = ev.rep ? `${ev.rep.unit}${ev.rep.n ?? ''}` : '';
    return JSON.stringify([who, ev.at, ev.what, rep]);
}

/**
 * 超出 MAX_EVENTS 时裁（写的时候才裁）：先丢最早的「已经过了的不重复事项」（按时间），还超就丢最早存下的（按 since）。返回新数组。
 */
export function capEvents(events, now) {
    const list = [...events];
    if (list.length <= MAX_EVENTS) return list;
    const over = list.length - MAX_EVENTS;
    const past = list.map((e, i) => ({ e, i })).filter(x => !x.e.rep && x.e.at <= now).sort((a, b) => a.e.at - b.e.at).slice(0, over);
    const drop = new Set(past.map(x => x.i));
    if (drop.size < over) {
        list.map((e, i) => ({ e, i })).filter(x => !drop.has(x.i)).sort((a, b) => a.e.since - b.e.since).slice(0, over - drop.size).forEach(x => drop.add(x.i));
    }
    return list.filter((_, i) => !drop.has(i));
}

/** 记录换上新的事项列表（空了 = null = 删键） */
const withEvents = events => (events.length ? { v: 1, events } : null);

/**
 * 角色在一次回复里订的事项并进记录：给这张卡（who = [卡 id]）、by 'char'、since = 现在；同样内容的不重复加；一次最多 MARKS_PER_REPLY 条。
 * @param {Object|null} rec
 * @param {{at: number, what: string, rep?: Object}[]} found   parseCalendarMark 认出来的
 * @param {{cardId: string, now: number, newId: () => string}} deps
 * @returns {Object|null}  新记录（没加任何东西 = 原对象）
 */
export function addCharEvents(rec, found, { cardId, now, newId }) {
    const cur = rec?.events ?? [];
    const sigs = new Set(cur.map(eventSig));
    const add = [];
    for (const f of (Array.isArray(found) ? found : []).slice(0, MARKS_PER_REPLY)) {
        const ev = normalizeEvent({ id: newId(), at: f?.at, what: f?.what, who: [cardId], rep: f?.rep, by: 'char', since: now });
        if (!ev || sigs.has(eventSig(ev))) continue;
        sigs.add(eventSig(ev));
        add.push(ev);
    }
    if (!add.length) return rec;
    return withEvents(capEvents([...cur, ...add], now));
}

/**
 * 界面上的草稿（添加 / 编辑页）→ 校验后的字段：{at, what, who, rep?}；不对 = {error}。时间可以是过去（那就直接是已结束的记录）。
 * @param {{what: string, at: number, who: 'all'|string[], rep?: Object|null}} d
 */
export function validateDraft(d) {
    if (!isObj(d)) return { error: '内容不对' };
    const what = cleanWhat(d.what);
    if (!what) return { error: '请写事由' };
    if (!isNum(d.at)) return { error: '请选日期和时间' };
    const who = normalizeWho(d.who);
    if (!who) return { error: '请选给谁' };
    if (d.rep && !normalizeRep(d.rep)) return { error: '重复的写法不对（每 N 小时的 N 是 1 到 720 的整数）' };
    const out = { at: Math.round(d.at), what, who };
    const rep = normalizeRep(d.rep);
    if (rep) out.rep = rep;
    return out;
}

/** 用户加一个事项（by 'me'、since = 现在） */
export function addUserEvent(rec, draft, { now, newId }) {
    const v = validateDraft(draft);
    if (v.error) return { error: v.error };
    const ev = { id: newId(), ...v, by: 'me', since: now };
    return { rec: withEvents(capEvents([...(rec?.events ?? []), ev], now)), event: ev };
}

/**
 * 改一个事项（角色订的、用户加的都能改）。时间或重复规则改了 → since = 现在（改到过去的时间 = 直接是已结束；改到将来的照常到点）；只改事由 / 给谁 → since 不动。
 * 事项不在了 = {error}。
 */
export function updateEvent(rec, id, draft, { now }) {
    const list = rec?.events ?? [];
    const i = list.findIndex(e => e.id === id);
    if (i < 0) return { error: '这个事项已经不在了' };
    const v = validateDraft(draft);
    if (v.error) return { error: v.error };
    const old = list[i];
    const timeChanged = old.at !== v.at || JSON.stringify(old.rep ?? null) !== JSON.stringify(v.rep ?? null);
    const ev = { id, ...v, by: old.by, since: timeChanged ? now : old.since };
    const next = [...list];
    next[i] = ev;
    return { rec: withEvents(next), event: ev };
}

/** 删一个事项（不在了 = 原对象） */
export function removeEvent(rec, id) {
    const list = rec?.events ?? [];
    return list.some(e => e.id === id) ? withEvents(list.filter(e => e.id !== id)) : rec;
}

/**
 * 删好友（这张卡最后一个单聊会话）：只属于它的事项删掉；几个好友的去掉它（剩下没人了就删掉）；「所有好友」的留着。没变 = 原对象。
 */
export function removeFriendEvents(rec, cardId) {
    const list = rec?.events ?? [];
    let changed = false;
    const next = [];
    for (const e of list) {
        if (e.who === 'all' || !e.who.includes(cardId)) { next.push(e); continue; }
        changed = true;
        const who = e.who.filter(x => x !== cardId);
        if (who.length) next.push({ ...e, who });
    }
    return changed ? withEvents(next) : rec;
}

// ═══════════════════════════ 旧数据：会话上的「约定」迁移过来 ═══════════════════════════

/**
 * 旧的 PhoneSession.appointments（2026-11-29 那一版：[{id, at, what, made, tries?, failed?}]）的读入容错：只留认得出的项（不裁数量）。
 * 只给迁移用（phone-data.js normalizeSession 读到时原样留着这份，等 calendar-store.js 迁走后会话上就没有这个字段了）。
 */
export function normalizeLegacyAppointments(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    list.forEach((a, k) => {
        if (!isObj(a) || !isNum(a.at)) return;
        const what = cleanWhat(a.what);
        if (!what) return;
        const one = { id: isNonEmptyStr(a.id) ? a.id : `a-${k}`, at: a.at, what, made: isNum(a.made) ? a.made : 0 };
        if (isNum(a.tries) && a.tries >= 1) one.tries = Math.floor(a.tries);
        if (a.failed === true) one.failed = true;
        out.push(one);
    });
    return out;
}

/**
 * 一个会话上的旧约定 → 新形状的事项（给这张卡、by 'char'、不重复）。
 * since：没试过的 = 存下的时间（到点了照常触发一次，和旧规则一样）；试过的（tries ≥ 1）= 约定时间（= 已结束：旧规则下它已经花过一次了，新规则不重试）。
 * @param {Object} session   带 appointments 的会话
 * @param {string} cardId    这个会话的卡（恢复时是换算后的）
 * @param {() => string} newId
 * @param {number} [sinceFloor]   给了就让 since 至少是它（恢复备份进来的：= 恢复那一刻，不触发任何请求）
 */
export function legacyToEvents(session, cardId, newId, sinceFloor = 0) {
    return normalizeLegacyAppointments(session?.appointments).map(a => ({
        id: newId(), at: a.at, what: a.what, who: [cardId], by: 'char',
        since: Math.max(a.tries ? Math.max(a.made, a.at) : a.made, sinceFloor),
    })).map(normalizeEvent).filter(Boolean);
}

/**
 * 迁移（幂等）：把这些会话上的旧约定并进日历（判重：eventSig），会话去掉 appointments 字段。
 * @param {Object|null} rec
 * @param {Object[]} sessions   规范化过的会话（只看带 appointments 的；单聊的才迁，群聊没有约定）
 * @param {{newId: () => string}} deps
 * @returns {{rec: Object|null, sessions: Object[]}}  sessions = 要写回的会话（去掉了 appointments）；什么都不用做 = sessions 是 []
 */
export function migrateAppointments(rec, sessions, { newId }) {
    const todo = (Array.isArray(sessions) ? sessions : []).filter(s => Array.isArray(s?.appointments) && s.appointments.length);
    if (!todo.length) return { rec, sessions: [] };
    const events = [...(rec?.events ?? [])];
    const sigs = new Set(events.map(eventSig));
    const out = [];
    for (const s of todo) {
        const cardId = isPrivateChat(s) ? s.cards[0] : null;
        if (cardId) for (const ev of legacyToEvents(s, cardId, newId)) { if (!sigs.has(eventSig(ev))) { sigs.add(eventSig(ev)); events.push(ev); } }
        const { appointments: _a, ...rest } = s;
        out.push(rest);
    }
    return { rec: withEvents(events), sessions: out };
}

// ═══════════════════════════ 整体备份 ═══════════════════════════

/**
 * 本机的日历 → 备份里的 phone.calendar：{events: [{at, what, who, rep?, by}]}（没有 id、since：id 本机重给，since 是这台设备的状态——恢复进来的一律从恢复那一刻起算）。
 * 没有事项 = null（不写这个字段：没用过的人备份和以前逐字相同）。
 */
export function calendarForBackup(rec) {
    const list = rec?.events ?? [];
    if (!list.length) return null;
    return { events: list.map(e => ({ at: e.at, what: e.what, who: e.who === 'all' ? 'all' : [...e.who], ...(e.rep ? { rep: { ...e.rep } } : {}), by: e.by })) };
}

/**
 * 恢复：备份里的事项（+ 旧备份会话上的约定转出来的）并进本机。并集：判重 = 给谁（换算后）+ 时间 + 事由 + 重复规则；本机的一条不删不改。
 * 进来的 since = 恢复那一刻（【恢复进来的数据不触发任何请求】：它们早于这一刻的各次都算已结束）。给谁里的卡 id 用 mapCard 换算（映射不到的原样留着）。
 * 上限（2026-11-30，复核查出的）：以前不裁，并完超过 MAX_EVENTS 时下一次写日历按 capEvents 裁——恢复进来的 since 都是「现在」，
 *   裁「最早存下的」那一步丢的正好是本机原有的。现在恢复时就把总数控制在 MAX_EVENTS 以内，而且【只丢备份里带进来的】：
 *   先丢已经结束的（不重复、时间已过，最早的先丢），还放不下再丢剩下的（时间最早的先丢）；本机的一条不丢。over = 丢了几条。
 *   本机原有的就已经 ≥ MAX_EVENTS：备份里的一条都不进来。
 * @param {any} backupCal   备份里的 phone.calendar
 * @param {Object|null} local   本机的 'phonecal'（规范化过）
 * @param {{mapCard: (id: string) => string, newId: () => string, now: number, extra?: Object[]}} deps   extra：旧会话上的约定转出来的事项（已经换算过卡 id）
 * @returns {{rec: Object|null, added: number, dup: number, over: number}}  rec = 要写的新记录（null = 不用写）
 */
export function planCalendarImport(backupCal, local, { mapCard = x => x, newId, now, extra = [] }) {
    const events = [...(local?.events ?? [])];
    const sigs = new Set(events.map(eventSig));
    let dup = 0;
    const raw = isObj(backupCal) && Array.isArray(backupCal.events) ? backupCal.events : [];
    const incoming = [
        ...raw.map(x => (isObj(x) ? { ...x, id: 'tmp', who: x.who === 'all' ? 'all' : Array.isArray(x.who) ? x.who.map(id => (isNonEmptyStr(id) ? mapCard(id) : id)) : null } : null)),
        ...extra,
    ];
    const fresh = [];
    for (const x of incoming.slice(0, READ_MAX_EVENTS)) {
        const ev = normalizeEvent(x);
        if (!ev) continue;
        if (sigs.has(eventSig(ev))) { dup++; continue; }
        sigs.add(eventSig(ev));
        fresh.push(ev);
    }
    // 放得下几条：只丢进来的（见上）
    const room = Math.max(0, MAX_EVENTS - events.length);
    let keep = fresh;
    if (fresh.length > room) {
        const order = fresh.map((e, i) => ({ e, i, ended: !e.rep && e.at <= now }))
            .sort((a, b) => (a.ended === b.ended ? a.e.at - b.e.at || a.i - b.i : a.ended ? -1 : 1));   // 已结束的在前，各自按时间从早到晚
        const drop = new Set(order.slice(0, fresh.length - room).map(x => x.i));
        keep = fresh.filter((_, i) => !drop.has(i));
    }
    for (const ev of keep) events.push({ ...ev, id: newId(), since: now });
    return { rec: keep.length ? withEvents(events) : null, added: keep.length, dup, over: fresh.length - keep.length };
}
