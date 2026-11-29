// 主动消息和约定的纯逻辑（2026-11-29；契约 types.js 末尾「主动消息、约定」一节）。不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-auto.test.mjs）。
// 调度（什么时候检查、串行发请求、先落盘再发）在 src/ui/phone/phone-auto.js；这里只回答「轮到谁」「几点」「这行是不是约定」这类问题。
//
// 这是唯一会在用户没点发送时自动花额度的功能，所以这里的每个函数都是「宁可不发」：拿不准的情况（数据坏了、时间不对）一律当不够资格。
// 要「现在几点」「随机数」的函数都从参数拿（now / rand），测试可以随便造时间，不用真等。

// 不 import 别的模块：phone-data.js（规范化会话时要用 normalizeAppointments）、phone-reply.js、phone-prompt.js 都要 import 这里，反过来会成环。

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const pad2 = n => String(n).padStart(2, '0');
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
/** 每天主动消息判断的默认次数（用户定的 2）和可调范围（0 = 不做主动消息判断，约定照常） */
export const AUTO_DAILY_DEFAULT = 2;
export const AUTO_DAILY_MIN = 0;
export const AUTO_DAILY_MAX = 10;
/** 朋友圈：每天最多几个角色轮到一次「刷朋友圈」（用户定的默认 2；0 = 关），和主动消息的每日次数分开计、分开设（2026-11-29，types.js「朋友圈」） */
export const MOMENTS_DAILY_DEFAULT = 2;
export const MOMENTS_DAILY_MIN = 0;
export const MOMENTS_DAILY_MAX = 10;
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

/** 每个好友最多挂几条约定（用户定的 3）。满了再来新的 = 顶掉最早存进来的那条（先进先出，2026-11-29 用户改的） */
export const APPOINT_MAX = 3;
/** 一条约定一生最多发几次请求（用户 2026-11-29 定的：失败了下一次检查再试一次，只再试这一次） */
export const APPOINT_MAX_TRIES = 2;
/** 一次检查最多处理几条到点的约定（防异常数据一口气连发） */
export const APPOINT_PER_CHECK = 3;
/** 事由最长几个字 */
export const APPOINT_WHAT_MAX = 60;
/** 约定时间至少要在多久以后（2026-11-29 复核后加的）：「一分钟后」这种不收——不然模型能每次检查都给自己续一条马上到点的约定 */
export const APPOINT_MIN_LEAD_MS = 10 * MINUTE;
/** 约定触发的请求每天最多几次（按本地日期，和每日主动消息的次数分开计；2026-11-29 复核后加的硬上限）。到上限后当天到点的约定留着不动，第二天再说 */
export const APPOINT_DAILY_MAX = 6;
/** 约定时间最远到多久以后（再远的多半是模型算错了年份，当认不出） */
export const APPOINT_MAX_AHEAD_MS = 366 * 24 * HOUR;

/** 模型不想发时回的那一行 */
export const SKIP_TOKEN = '[不发]';

// ═══════════════════════════ 发给模型的固定文字 ═══════════════════════════

/**
 * 约定的规则（功能开着时，phone-prompt.js 把它放在系统提示里「怎么回」/ 搜图规则之后）。
 * 【每次一样的字】：例子里的日期是写死的，不随今天变——变了就会让接口的前缀缓存每天断一次。
 */
export const APPOINT_RULE = '如果你们在聊天里约好了之后（比如明天、下周）要做的事，在这次回复的最后单独加一行 [约定:YYYY-MM-DD HH:MM 事由]：'
    + '时间按最后那条「现在是……」推算，用 24 小时制，事由写短一点，比如 [约定:2026-11-30 08:00 叫对方起床]。'
    + '这一行对方看不到，到时间了会提醒你；没有约好什么就不要写。';

/** 主动消息判断那次请求的末尾说明（放在最后那条 system 的最末尾；只有这种请求才有） */
export function proactiveNote(now) {
    return `（这不是对方发来的消息。）对方已经有一阵没说话了，现在是 ${phoneTimeText(now)}。`
        + `你可以按你的性格和你们的关系主动给对方发消息；如果现在不适合打扰，就只回一行 ${SKIP_TOKEN}，别的什么都不写。`;
}

/** 约定到点那次请求的末尾说明 */
export function appointNote(appt, now) {
    return `（这不是对方发来的消息。）你们之前约好了：${appt.what}（约定的时间是 ${phoneTimeText(new Date(appt.at))}）。`
        + `现在是 ${phoneTimeText(now)}，请自然地给对方发消息；如果觉得不合适，也可以只回一行 ${SKIP_TOKEN}，别的什么都不写。`;
}

// ═══════════════════════════ 设置和每日次数（PhoneRecord.auto / autoUsage） ═══════════════════════════

const clampDaily = v => (typeof v === 'number' && Number.isFinite(v) ? Math.min(AUTO_DAILY_MAX, Math.max(AUTO_DAILY_MIN, Math.round(v))) : AUTO_DAILY_DEFAULT);
const clampMoments = v => (typeof v === 'number' && Number.isFinite(v) ? Math.min(MOMENTS_DAILY_MAX, Math.max(MOMENTS_DAILY_MIN, Math.round(v))) : MOMENTS_DAILY_DEFAULT);
const clampKeep = v => (typeof v === 'number' && Number.isFinite(v) ? Math.min(MOMENTS_KEEP_MAX, Math.max(MOMENTS_KEEP_MIN, Math.round(v))) : MOMENTS_KEEP_DEFAULT);

/**
 * PhoneRecord.auto 的规范化：{off?: true, daily?: 整数, moments?: 整数, react?: false, keep?: 整数}。默认值不写（开、2 次；朋友圈每天 2 轮、发帖后让好友反应）；都是默认 = null（不写这个键）。
 * off 只认 true（别的一律当开）；daily / moments 不是数字 = 默认，超范围夹回来；react 只认 false（别的一律当开）。
 * moments / react（2026-11-29，types.js「朋友圈」）：朋友圈自己的两样设置，和主动消息的总开关互不相干（总开关关着不管朋友圈）。
 */
export function normalizeAutoSettings(v) {
    if (!isObj(v)) return null;
    const out = {};
    if (v.off === true) out.off = true;
    const d = clampDaily(v.daily);
    if (d !== AUTO_DAILY_DEFAULT) out.daily = d;
    const m = clampMoments(v.moments);
    if (m !== MOMENTS_DAILY_DEFAULT) out.moments = m;
    if (v.react === false) out.react = false;
    const k = clampKeep(v.keep);
    if (k !== MOMENTS_KEEP_DEFAULT) out.keep = k;   // 朋友圈最多保留的帖子数，默认 200 不写
    return Object.keys(out).length ? out : null;
}

/** 朋友圈的设置（读 PhoneRecord；没有 = 默认）：{daily: 每天几轮（0 = 关）, react: 用户发帖 / 评论后让好友回应, keep: 最多保留几条帖子} */
export function momentsSettings(record) {
    const s = normalizeAutoSettings(record?.auto) ?? {};
    return { daily: s.moments ?? MOMENTS_DAILY_DEFAULT, react: s.react !== false, keep: s.keep ?? MOMENTS_KEEP_DEFAULT };
}

/** 现在的设置（读 PhoneRecord；没有 = 默认）：{on, daily} */
export function autoSettings(record) {
    const s = normalizeAutoSettings(record?.auto) ?? {};
    return { on: s.off !== true, daily: s.daily ?? AUTO_DAILY_DEFAULT };
}

/** 本地日期 'YYYY-MM-DD'（每日次数按它翻日） */
export function localDay(now) {
    const p = n => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** PhoneRecord.autoUsage 的规范化：{day, used, who?, appts?}；形状不对 = null（= 今天还没问过）。appts = 今天约定触发了几次请求（2026-11-29） */
export function normalizeAutoUsage(v) {
    if (!isObj(v) || !/^\d{4}-\d{2}-\d{2}$/.test(v.day ?? '')) return null;
    const used = typeof v.used === 'number' && Number.isFinite(v.used) && v.used > 0 ? Math.floor(v.used) : 0;
    const who = Array.isArray(v.who) ? [...new Set(v.who.filter(isNonEmptyStr))].slice(-USAGE_WHO_MAX) : [];
    const out = { day: v.day, used };
    if (who.length) out.who = who;
    const appts = typeof v.appts === 'number' && Number.isFinite(v.appts) && v.appts > 0 ? Math.floor(v.appts) : 0;
    if (appts) out.appts = appts;
    return out;
}

/** 今天的用量：记录上是别的日子（翻日了）/ 没有 / 坏了 → 今天从 0 算 */
export function usageToday(usage, now) {
    const day = localDay(now);
    const u = normalizeAutoUsage(usage);
    return u && u.day === day ? { day, used: u.used, who: u.who ?? [], appts: u.appts ?? 0 } : { day, used: 0, who: [], appts: 0 };
}

/** 今天还能问几次（总开关关着 = 0） */
export function remainingToday(record, now) {
    const s = autoSettings(record);
    if (!s.on) return 0;
    return Math.max(0, s.daily - usageToday(record?.autoUsage, now).used);
}

/**
 * 要问一次之前：用量 +1、记下轮到了谁（调度在发请求【之前】把它写下去）。返回新的 autoUsage（翻日时整个换成新的一天）。
 */
export function bumpUsage(usage, sessionId, now) {
    const u = usageToday(usage, now);
    const who = [...u.who.filter(x => x !== sessionId), sessionId].slice(-USAGE_WHO_MAX);
    return { day: u.day, used: u.used + 1, who, ...(u.appts ? { appts: u.appts } : {}) };
}

/** 今天约定触发的请求还能发几次（APPOINT_DAILY_MAX 减去今天已经发的） */
export const apptRemainingToday = (record, now) => Math.max(0, APPOINT_DAILY_MAX - usageToday(record?.autoUsage, now).appts);

/** 要为一条到点的约定发请求之前：今天的约定计数 +1（调度在发请求【之前】写下去；翻日时整个换成新的一天）。不动主动消息的次数 */
export function bumpApptUsage(usage, now) {
    const u = usageToday(usage, now);
    return { day: u.day, used: u.used, ...(u.who.length ? { who: u.who } : {}), appts: u.appts + 1 };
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

/** 约定功能对这个会话开着吗：总开关开 + 这个好友的开关开 */
export const appointOn = (record, session) => autoSettings(record).on && friendAutoOn(session);

/** 单聊、而且卡还在 */
const liveSingle = (s, cardIds) => Array.isArray(s?.cards) && s.cards.length === 1 && isNonEmptyStr(s.cards[0]) && cardIds.has(s.cards[0]);

/**
 * 这次检查里有资格被问「要不要主动找对方」的会话，按谁先轮到排好（契约「主动消息」的资格 1–5 和排序）。
 * 不看每日剩下几次（调用方按 remainingToday 取前几个）；总开关关着 = []。
 * @param {Object[]} sessions   规范化过的会话
 * @param {{now: Date, record: Object|null, cardIds: Set<string>, skip?: Set<string>}} o   skip：这次不考虑的会话（正显示在屏幕上的）
 * @returns {Object[]}
 */
export function proactiveCandidates(sessions, { now, record, cardIds, skip = new Set() }) {
    if (!autoSettings(record).on) return [];
    const t = now.getTime();
    const who = new Set(usageToday(record?.autoUsage, now).who);
    return (Array.isArray(sessions) ? sessions : [])
        .filter(s => s && liveSingle(s, cardIds) && friendAutoOn(s) && !skip.has(s.id) && !who.has(s.id)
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

const SKIP_LINE = /^[[［【]\s*不发\s*[\]］】]$/;
/** 这一个气泡是不是 [不发]（全角括号也认） */
export const isSkipBubble = b => typeof b?.content === 'string' && SKIP_LINE.test(b.content.trim());

// ═══════════════════════════ 约定的标记行 ═══════════════════════════

/** 一行里的约定标记：[约定:…]（也认全角括号 / 冒号、【】）；写到一半没有右括号的，从开头到行尾都算 */
const APPOINT_TOKEN = /[[［【]\s*约定\s*[:：]([^\]］】\n]*)(?:[\]］】]|$)/g;

/**
 * 从一行里去掉所有约定标记（不管功能开没开：标记永远不显示）。
 * @param {string} line
 * @returns {{line: string, tokens: string[]}}   line：去掉之后的（首尾空白去掉）；tokens：每个标记冒号后面的原文
 */
export function stripAppointTokens(line) {
    const tokens = [];
    const rest = String(line ?? '').replace(APPOINT_TOKEN, (_m, body) => { tokens.push(body); return ''; });
    return { line: tokens.length ? rest.trim() : String(line ?? ''), tokens };
}

// 日期：2026-11-30 / 2026/11/30 / 2026.11.30 / 2026年11月30日；时间 H:MM 或 HH:MM（全角冒号也认）；后面是事由
const APPOINT_BODY = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?\s*[T\s]?\s*(\d{1,2})\s*[:：]\s*(\d{2})\s*(.*)$/;

/**
 * 认一条约定：冒号后面的原文 → {at, what}；认不出 → null（整条丢掉，同样不显示）。
 * 认不出的情况：日期 / 时间不对（2 月 30 日、25:00）、事由是空的、时间不在「现在 + 10 分钟之后、一年之内」（APPOINT_MIN_LEAD_MS）。
 * 事由：压成一行、去掉开头的分隔符、最长 APPOINT_WHAT_MAX 字。
 * @param {string} body
 * @param {Date} now
 */
export function parseAppointment(body, now) {
    const m = APPOINT_BODY.exec(String(body ?? '').trim());
    if (!m) return null;
    const [y, mo, d, hh, mm] = m.slice(1, 6).map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) return null;
    const at = new Date(y, mo - 1, d, hh, mm, 0, 0);
    // 2 月 30 日这种：Date 会自己进位到 3 月 2 日，对不上就是不存在的日子
    if (at.getFullYear() !== y || at.getMonth() !== mo - 1 || at.getDate() !== d) return null;
    const t = at.getTime(), n = now.getTime();
    if (!(t > n + APPOINT_MIN_LEAD_MS) || t - n > APPOINT_MAX_AHEAD_MS) return null;   // 至少 10 分钟以后（APPOINT_MIN_LEAD_MS）、一年以内
    const what = Array.from(m[6].replace(/\s+/g, ' ').replace(/^[\s,，、:：;；\-—~～]+/, '').trim()).slice(0, APPOINT_WHAT_MAX).join('').trim();
    if (!what) return null;
    return { at: t, what };
}

/**
 * 只留最近存进来的 APPOINT_MAX 条（先进先出：按 made 从早到晚，made 一样按传进来的顺序），再按 at 排。
 * 「最早存进来的」不管它失败没失败、到没到期（用户 2026-11-29 定的）。
 */
function keepNewest(list) {
    const ranked = list.map((a, k) => ({ a, k })).sort((x, y) => x.a.made - y.a.made || x.k - y.k);
    return ranked.slice(Math.max(0, ranked.length - APPOINT_MAX)).map(x => x.a).sort((a, b) => a.at - b.at);
}

/**
 * PhoneSession.appointments 的规范化：不是数组 = []；坏项（不是对象、at 不是有限数、事由空）丢掉；id 缺 / 重复补 'a-<下标>'；
 * tries（已经开始过几次请求）只认 1–APPOINT_MAX_TRIES 的整数（更大的夹到上限 = 不再发，宁可不发）；failed 只认 true。
 * 多于 APPOINT_MAX 留最近存进来的那几条（keepNewest）；按 at 排。
 * @returns {{id: string, at: number, what: string, made: number, tries?: number, failed?: true}[]}
 */
export function normalizeAppointments(list) {
    if (!Array.isArray(list)) return [];
    const out = [], ids = new Set();
    list.forEach((a, k) => {
        if (!isObj(a) || typeof a.at !== 'number' || !Number.isFinite(a.at) || typeof a.what !== 'string') return;
        const what = Array.from(a.what.replace(/\s+/g, ' ').trim()).slice(0, APPOINT_WHAT_MAX).join('').trim();
        if (!what) return;
        let id = isNonEmptyStr(a.id) && !ids.has(a.id) ? a.id : `a-${k}`;
        let n = 2; while (ids.has(id)) id = `a-${k}-${n++}`;
        ids.add(id);
        const one = { id, at: a.at, what, made: typeof a.made === 'number' && Number.isFinite(a.made) ? a.made : 0 };
        if (typeof a.tries === 'number' && Number.isFinite(a.tries) && a.tries >= 1) one.tries = Math.min(APPOINT_MAX_TRIES, Math.floor(a.tries));
        if (a.failed === true) one.failed = true;
        out.push(one);
    });
    return keepNewest(out);
}

/**
 * 加几条新约定：同一时间同一事由的算重复；多于 APPOINT_MAX 时顶掉最早存进来的那几条（先进先出，不管它失败没失败）；按时间排。
 * 同一次回复里认出来的好几条按出现的顺序算先后：made 依次 +1 毫秒（一次来了 4 条 = 留后 3 条）。
 * @param {any} list          现在的 appointments
 * @param {{at: number, what: string}[]} found   parseAppointment 认出来的
 * @param {{now: number, newId: () => string}} deps
 */
export function addAppointments(list, found, { now, newId }) {
    const cur = normalizeAppointments(list);
    const all = [...cur];
    let k = 0;
    for (const f of Array.isArray(found) ? found : []) {
        if (!f || !Number.isFinite(f.at) || !isNonEmptyStr(f.what)) continue;
        if (all.some(a => a.at === f.at && a.what === f.what)) continue;
        // 同一次回复里的几条：made 每条 +1 毫秒，存下来以后（按 at 排了序）也认得出谁先出现
        all.push({ id: newId(), at: f.at, what: f.what, made: now + k++ });
    }
    return keepNewest(all);
}

/** 会话换上新的约定列表（空了删键）；没变 = 原对象 */
export function withAppointments(session, list) {
    const { appointments: old, ...rest } = session;
    if (!list.length) return old === undefined ? session : rest;
    return JSON.stringify(old ?? []) === JSON.stringify(list) ? session : { ...rest, appointments: list };
}

/** 去掉一条约定（触发成功之后；清空 / 删好友走别的路） */
export const removeAppointment = (session, id) => withAppointments(session, normalizeAppointments(session?.appointments).filter(a => a.id !== id));

/** 这条约定还能不能再发请求（开始过的次数没到 APPOINT_MAX_TRIES） */
export const appointCanTry = a => !((a?.tries ?? 0) >= APPOINT_MAX_TRIES);

/**
 * 要为一条到点的约定发请求之前：把「第几次尝试」写上（tries + 1），调度【落盘成功之后】才发。
 * 约定不在了 / 已经试满 APPOINT_MAX_TRIES 次 → null（不发）。
 * 为什么在发之前写：请求挂着时刷新 / 崩溃，回来看到的 tries 已经是这一次，最多只会再试一次，一条约定一生最多 2 次请求。
 * @returns {{session: Object, tries: number}|null}
 */
export function startAppointmentTry(session, id) {
    const list = normalizeAppointments(session?.appointments);
    const a = list.find(x => x.id === id);
    if (!a || !appointCanTry(a)) return null;
    const tries = (a.tries ?? 0) + 1;
    return { session: withAppointments(session, list.map(x => (x.id === id ? { ...x, tries } : x))), tries };
}

/**
 * 这一次请求失败了（报错 / 网络失败 / 回复是空的）：约定留着、标上 failed（tries 已经在发之前写过了）。
 * tries 还没到上限 = 下一次检查再试一次；到了 = 留着占位、不再发（dueAppointments 不再选它）。约定不在了 = 原对象。
 */
export function failAppointment(session, id) {
    const list = normalizeAppointments(session?.appointments);
    if (!list.some(x => x.id === id)) return session;
    return withAppointments(session, list.map(x => (x.id === id ? { ...x, failed: true } : x)));
}

/**
 * 一次约定请求的结果算不算成功（成功 = 删掉约定；不成功 = failAppointment）。
 * 成功：模型正常回了 [不发]（skipped），或者写下了至少一个气泡（added > 0，含流到一半出错但已经收到内容的——气泡已经发到了，再试会重复）。
 * 其余（报错、网络失败、回复是空的、被停止且一个字没收到）都是失败。
 */
export const appointAttemptOk = r => !!r && (r.skipped === true || (Number.isFinite(r.added) && r.added > 0));

/**
 * 这次检查要处理的到点约定：功能对那个会话开着（总开关 + 好友开关）、单聊、卡还在、不在 skip 里，约定时间 ≤ 现在，
 * 而且还能再试（appointCanTry：试满两次的留着占位、不再选）。
 * 按约定时间先后，最多 APPOINT_PER_CHECK 条。
 * @returns {{sessionId: string, appt: {id: string, at: number, what: string, tries?: number}}[]}
 */
export function dueAppointments(sessions, { now, record, cardIds, skip = new Set() }) {
    if (!autoSettings(record).on) return [];
    const t = now.getTime();
    const out = [];
    for (const s of Array.isArray(sessions) ? sessions : []) {
        if (!s || !liveSingle(s, cardIds) || !friendAutoOn(s) || skip.has(s.id)) continue;
        for (const a of normalizeAppointments(s.appointments)) if (a.at <= t && appointCanTry(a)) out.push({ sessionId: s.id, appt: a });
    }
    return out.sort((a, b) => a.appt.at - b.appt.at || (a.sessionId < b.sessionId ? -1 : 1)).slice(0, APPOINT_PER_CHECK);
}
