// 主动消息和日历事项的调度（2026-11-29；契约 types.js 末尾「主动消息、约定」「Calendar」两节，纯逻辑 src/phone-auto.js、src/phone-calendar.js）。
//
// 这是唯一会在用户没点发送时自动花模型额度的地方，所以写法全是「宁可不发」：
//   - 只有两个入口会自动检查：页面启动就绪后一次（initPhoneAuto）、页面从后台回到可见时（距上一次检查 ≥ 10 分钟）。没有定时器，页面没开就什么都不发生。
//   - 每发一个请求之前都把「能不能发」的条件全查一遍（gate）：只读 / 停止保存 / 正在恢复、手机或 RP 正忙、用户发的消息在排队（2026-12-03）、总开关关着、手机用的模型没配好——任一条不满足就停下整次检查。
//   - 一次只发一个请求（runAutoCheck 自己防重入，phoneReply 也有全手机唯一的忙碌标记）；任何失败都不重试（当场不试、以后也不试），记一行 console.warn，不弹东西打扰用户。
//   - 花钱之前先落盘：主动消息先把「今天用了几次、轮到过谁」写下去；日历事项先把这个会话的「已处理到」（handledUntil）推到现在写下去；写不成就不发。
//     所以刷新 / 崩溃 / 请求失败 / [不发] 都不会让同一批到点的事再花第二次钱（2026-11-30 用户定的：失败不重试）。
//   - 请求一律走 phone-gen.js phoneReply（opts.auto），不另写发请求的代码：同一个模型、同一套 key 规矩。
//   - 朋友圈的自动轮次（2026-11-29，types.js「朋友圈」；2026-12-03 起每个好友每天最多一轮、没有总轮数，两轮之间至少 30 分钟）也并在这次检查里（第 3 步，在日历事项和主动消息之后）：每次检查最多一轮、轮到谁在本地定
//     （phone-moments.js roundCandidates），先把轮次落盘（moments-store.js bumpRoundCount）再发（moments-gen.js runMomentsRound）。
//     【主动消息的总开关不管它】（用户定的）：总开关关着时只跳过第 1、2 步；朋友圈自己的开关 = auto.moments 设 0（「聊天设置」里的开关）。其余「不检查」的条件（只读、忙、模型没配好）照样挡它。
//   - 每天的次数是范围「最少–最多」（2026-12-03）：「问」的池子只有主动消息（上限 auto.daily，计 autoUsage.used，先落盘再发）；
//     「发了」（autoUsage.sent）由主动消息写入气泡、刷朋友圈那一轮真的发了帖各 +1（写入之后记，写失败无所谓；只点赞评论、回应用户的帖子都不算）。今天 sent < dailyMin 时主动消息的说明用强制版
//     （phone-auto.js proactiveNote force：不给 [不发] 选项）；模型仍回 [不发] / 空就照常不写，算问过没发，不重试。朋友圈和日历不占「问」的次数。
//
// 给测试留的入口（模块导出，不挂 window）：autoClock（换掉「现在几点」和随机数）、runAutoCheck({now, rand})（手动触发一次检查，走的是同一条路）、lastAutoCheck()。
//
// UI 模块之间有故意保留的循环依赖：这个文件顶层只放声明，从兄弟 ui 模块导入的函数只在函数体里调用。

import { state, ui } from '../state.js';
import { endpointById, endpointsLoading, endpointsUnavailable, refProblem, onEndpointsChange } from '../model-picker.js';
import { phoneMem, ensurePhoneLoaded, getSession, existingCardIds, phoneWriteBlocked, bumpAutoUsage, bumpAutoSent, setHandledUntil } from './phone-store.js';
import { calMem, ensureCalendarLoaded } from './calendar-store.js';
import { phoneReply, isPhoneBusy, phoneQueued } from './phone-gen.js';
import { momMem, ensureMomentsLoaded, bumpRoundCount } from './moments-store.js';
import { runMomentsRound, reactionsBusy } from './moments-gen.js';
import { roundCandidates, momentsSettings } from '../../phone-moments.js';
import { isShowingSession } from './chat/chat-app.js';
import { roomRefresh, noticeFor } from './chat/chat-room.js';
import { isGroupChat, isPrivateChat } from '../../phone-kind.js';
import { showPhoneNotice } from './chat/chat-notify.js';
import { cardInfo, themAvatarUrl } from './chat/chat-ui.js';
import { phoneModelRef, previewOf } from '../../phone-data.js';
import {
    autoSettings, remainingToday, proactiveCandidates, simulatedAt, lastActivityAt, proactiveNote, forceToday, AUTO_RECHECK_MS,
} from '../../phone-auto.js';
import { dueSessions, dueFor, handledAt, dueBubbleAt, calendarDueNote, CAL_PER_CHECK, calendarHeld } from '../../phone-calendar.js';

/** 「现在几点」和随机数从这里拿（测试换掉它们就能造时间，不用真等） */
export const autoClock = { now: () => new Date(), rand: () => Math.random() };

let inited = false;
let running = null;           // 正在进行的那次检查（防重入：同一时间只有一次）
let lastCheckAt = -Infinity;  // 上一次检查开始的时间（毫秒，按 autoClock）。只在内存里
let last = null;              // 上一次检查的结果（测试 / 调试看）

/** 上一次检查的结果：{reason, stop, sent: [{kind: 'calendar'|'proactive'|'moments', sessionId, added, skipped, error, items?}]}；还没检查过 = null */
export const lastAutoCheck = () => last;
/** 现在没有检查在进行（测试等启动那一次做完用） */
export const autoIdle = () => !running;

/** 手机用的模型能不能用：能 = null，否则是原因（只给日志 / 测试看，不打扰用户） */
function modelProblem() {
    if (endpointsLoading()) return '接口列表还在读';
    if (endpointsUnavailable()) return '接口列表读不出来';
    const ref = phoneModelRef(phoneMem.record, state.chatModel);
    if (!ref || !endpointById(ref.endpoint)) return '手机用的模型没配好';
    return refProblem(ref);
}

/**
 * 现在能不能自动发一个请求（不看主动消息的总开关）：能 = null，否则是原因。每个请求之前都查一遍。
 * 朋友圈的轮次只看它（2026-11-29：主动消息的总开关不管朋友圈）；主动消息和日历事项再加上总开关（gate）。
 */
function baseGate() {
    return phoneWriteBlocked()
        ?? (isPhoneBusy() ? '手机正在回复' : null)
        ?? (phoneQueued() ? QUEUED : null)
        ?? (ui.busy ? 'RP 正在生成' : null)
        ?? (ui.switching ? 'RP 正在切换存档' : null)
        ?? modelProblem();
}
const OFF = '主动消息的总开关关着';
/** 用户在手机 Chat 里发的消息在排队等回复（2026-12-03，phone-gen.js replyQueue）：排着的优先，自动请求这次不发（和「手机正在回复」一样停下整次检查） */
const QUEUED = '有用户发的消息在排队';
/** 主动消息 / 日历事项的请求之前：baseGate + 总开关 */
function gate() {
    return phoneWriteBlocked()
        ?? (isPhoneBusy() ? '手机正在回复' : null)
        ?? (phoneQueued() ? QUEUED : null)
        ?? (ui.busy ? 'RP 正在生成' : null)
        ?? (ui.switching ? 'RP 正在切换存档' : null)
        ?? (!autoSettings(phoneMem.record).on ? OFF : null)
        ?? modelProblem();
}

/**
 * 现在有哪些会话能进轮换（会话 id；按目录算，不用把会话整条读出来）：私聊好友 + 群聊（2026-11-30 拉群：群整体当一个会话加入同一个轮换、共用每日次数）。
 * 卡还在不在由 proactiveCandidates / dueSessions 按现读的会话再判断（phone-auto.js liveChat）。
 */
const chatIds = () => Object.entries(phoneMem.index.sessions ?? {}).filter(([, e]) => isPrivateChat(e) || isGroupChat(e)).map(([id]) => id);

/** 回复到了、人不在这个会话：顶上滑下一条通知（和手动发送时同一个通知；群聊的标题是群名、内容带说话人，chat-room.js noticeFor） */
async function notify(id, added) {
    const s = await getSession(id).catch(() => null);
    if (!s) return;
    showPhoneNotice(await noticeFor(s, added));
}

/** 发一次自动请求（phoneReply 的 auto），结果只记日志；不抛错 */
async function sendAuto(id, auto) {
    const p = phoneReply(id, { auto });
    try { roomRefresh(); } catch (e) { console.error(e); }   // 开着的聊天画面：发送键灰掉（「手机里正在给别的好友回复」）
    let r;
    try { r = await p; } catch (e) { r = { ok: false, added: 0, error: e?.message ?? String(e) }; }
    try { roomRefresh(); } catch (e) { console.error(e); }   // 忙完了：发送键恢复
    if (r.error) console.warn(`[主动消息] ${auto.kind === 'calendar' ? '日历事项' : '主动消息'}的请求没成（不重试）：${r.error}`);
    if (r.added > 0 && !isShowingSession(id)) notify(id, r.added).catch(() => {});
    return { kind: auto.kind, sessionId: id, added: r.added ?? 0, skipped: !!r.skipped, ...(r.error ? { error: r.error } : {}) };
}

/**
 * 做一次检查：先处理日历上到点的事（每个好友最多一次请求、一次检查最多 CAL_PER_CHECK 个），再按今天剩下的次数问几个好友要不要主动发消息，最后朋友圈的一轮。串行，不重试。
 * @param {{now?: Date, rand?: () => number, reason?: string}} [o]   now / rand：测试注入；不给就用 autoClock
 * @returns {Promise<{reason: string, stop: string|null, sent: Object[]}>}  stop：为什么停下 / 没开始（null = 正常做完）
 */
export function runAutoCheck({ now, rand, reason = 'manual' } = {}) {
    if (running) return Promise.resolve({ reason, stop: '上一次检查还没结束', sent: [] });
    running = doCheck({ now, rand, reason }).finally(() => { running = null; });
    return running;
}

async function doCheck({ now, rand, reason }) {
    const clock = () => (now instanceof Date ? now : autoClock.now());
    const random = rand ?? (() => autoClock.rand());
    lastCheckAt = clock().getTime();
    const out = { reason, stop: null, sent: [] };
    last = out;
    try {
        await ensurePhoneLoaded();
        const stop = why => { out.stop = why; return out; };
        let why = baseGate();
        if (why) return stop(why);
        const ids = chatIds();
        if (!ids.length) return stop('一个好友都没有');
        // 主动消息的总开关关着、朋友圈的轮次也是 0（或今天用完了）：什么都不用做
        const autoOn = autoSettings(phoneMem.record).on;
        await ensureMomentsLoaded();
        const momentsWanted = momentsSettings(phoneMem.record).on;   // 开着 = 每个好友每天最多一轮（今天还有没有没轮到的，roundCandidates 自己算）
        if (!autoOn && !momentsWanted) return stop(`${OFF}，朋友圈的自动轮次也关着`);
        const cardIds = await existingCardIds();
        const load = async () => (await Promise.all(ids.map(id => getSession(id).catch(() => null)))).filter(Boolean);
        const skip = () => new Set(ids.filter(id => isShowingSession(id)));   // 正显示在屏幕上的好友这次跳过（用户正看着 / 正在打字）
        if (autoOn) {
            const r = await proactivePart({ out, clock, random, load, skip, cardIds });
            if (r) return stop(r);
        }
        // ── 3. 朋友圈的一轮（2026-11-29，types.js「朋友圈」）：每次检查最多一轮、轮到谁在本地定；先把轮次落盘再发；它的回复不触发任何别的请求 ──
        if (momentsWanted) {
            if ((why = baseGate())) return stop(why);
            if (reactionsBusy()) return out;   // 用户刚发的帖子还在一个一个等回应：这次不轮（下次检查再说）
            const t = clock();
            const pick = roundCandidates(await load(), { now: t, phoneRecord: phoneMem.record, moments: momMem.record, cardIds })[0];
            if (pick) {
                try { await bumpRoundCount(pick.cardId, t); } catch (e) { return stop(`朋友圈的轮次没写成：${e?.message ?? e}`); }   // 先落盘再花钱
                const r = await runMomentsRound(pick.cardId, { now: t, rand: random });
                try { roomRefresh(); } catch (e) { console.error(e); }
                out.sent.push({ kind: 'moments', sessionId: pick.sessionId, cardId: pick.cardId, sent: r.sent, added: r.added ?? null, skipped: !!r.skipped, ...(r.error ? { error: r.error } : {}) });
            }
        }
        return out;
    } catch (e) {
        console.warn('[主动消息] 这次检查出错了（不重试）', e?.message ?? e);
        out.stop = `出错：${e?.message ?? e}`;
        return out;
    }
}

/**
 * 检查里的第 1、2 步：日历上到点的事、主动消息判断（总开关开着才走到这里）。返回 null = 做完了（往下走朋友圈）；字符串 = 停下整次检查的原因。
 */
async function proactivePart({ out, clock, random, load, skip, cardIds }) {
    let why;
    // ── 1. 日历上到点的事（2026-11-30，types.js「Calendar」）：每个好友最多一次请求；先把「已处理到」推到现在（落盘）再发；失败 / [不发] / 刷新都不再发 ──
    const triggered = new Set();   // 这次检查里因事项发过请求的好友：同一次检查里不再问它主动消息（一个好友一次检查最多一次请求）
    try { await ensureCalendarLoaded(); } catch (e) { console.warn('[日历] 读不出来，这次不看到点的事', e?.message ?? e); }
    const events = () => calMem.record?.events ?? [];
    if (events().length) {
        let sent = 0;
        for (const d of dueSessions(events(), await load(), { now: clock(), record: phoneMem.record, cardIds, skip: skip(), max: CAL_PER_CHECK })) {
            if ((why = gate())) return why;
            if (sent >= CAL_PER_CHECK) break;
            if (isShowingSession(d.sessionId)) continue;   // 正看着这个会话：这次不插进去、也不推进（之后用户发了消息，事项自然算已结束）
            // 前面的请求花了点时间：按现读的会话再算一次（期间用户可能发了消息 = 已经越过了）
            const t = clock();
            const s = await getSession(d.sessionId).catch(() => null);
            const items = s && s.autoMsg !== false && !calendarHeld(s) ? dueFor(events(), d.cardId, handledAt(s), t.getTime()) : [];   // 连着 2 批没回：不发、不推进（calendarHeld）
            if (!items.length) continue;
            let okWrite = false;
            try { okWrite = await setHandledUntil(d.sessionId, t.getTime()); } catch (e) { return `「已处理到」没写成：${e?.message ?? e}`; }   // 先落盘再花钱
            if (!okWrite) continue;
            sent++;
            triggered.add(d.sessionId);
            const res = await sendAuto(d.sessionId, { kind: 'calendar', note: calendarDueNote(items, t), at: dueBubbleAt(items, t), now: t });
            res.items = items.map(x => ({ id: x.ev.id, count: x.count, last: x.last }));
            out.sent.push(res);
        }
    }

    // ── 2. 主动消息判断：轮到谁在本地定；先记次数（落盘）再发 ──
    if (remainingToday(phoneMem.record, clock()) <= 0) return null;
    const skipNow = () => new Set([...skip(), ...triggered]);
    const order = proactiveCandidates(await load(), { now: clock(), record: phoneMem.record, cardIds, skip: skipNow() });
    for (const s0 of order) {
        if ((why = gate())) return why;
        if (remainingToday(phoneMem.record, clock()) <= 0) break;
        // 前面的请求花了点时间：按现读的会话再确认一次资格（期间用户可能回了消息 / 关了开关）
        const s = await getSession(s0.id).catch(() => null);
        const t = clock();
        if (!s || !proactiveCandidates([s], { now: t, record: phoneMem.record, cardIds: await existingCardIds(), skip: skipNow() }).length) continue;
        // 强制版说明（今天「发了」的还没到最少次数）：在记次数之前按现读的记录定（记次数不动 sent，前后一样）
        const force = forceToday(phoneMem.record, t);
        try { await bumpAutoUsage(s.id, t); } catch (e) { return `次数没写成：${e?.message ?? e}`; }
        const at = simulatedAt({ now: t, lastAt: lastActivityAt(s), rand: random });
        const res = await sendAuto(s.id, { kind: 'proactive', note: proactiveNote(t, { force }), at, now: t });
        res.force = force;
        // 真的写入了气泡 = 「发了」一次（流到一半出错、已写下的也算）；写失败无所谓（最坏下一次多强制一次，「问」的次数照样被上限封住）
        if (res.added > 0) await bumpAutoSent(clock()).catch(e => console.warn('[主动消息] 「发了」的次数没记上（不影响上限）', e?.message ?? e));
        out.sent.push(res);
    }
    return null;
}

/** 接口列表读回来（不再是「还在读」）之后才 resolve：刚打开页面时列表是异步读的，读回来之前判断不了模型能不能用 */
function endpointsReady() {
    if (!endpointsLoading()) return Promise.resolve();
    return new Promise(resolve => {
        let done = false;
        onEndpointsChange(() => { if (!done && !endpointsLoading()) { done = true; resolve(); } });
    });
}

/**
 * 启动时挂一次（app.js）：就绪后检查一次；之后页面从后台回到可见、距上一次检查 ≥ 10 分钟时再查。没有定时器。
 */
export function initPhoneAuto() {
    if (inited) return;
    inited = true;
    Promise.all([ensurePhoneLoaded(), endpointsReady()])
        .then(() => runAutoCheck({ reason: 'start' }))
        .catch(e => console.warn('[主动消息] 启动时没检查成（不重试）', e?.message ?? e));
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (autoClock.now().getTime() - lastCheckAt < AUTO_RECHECK_MS) return;
        runAutoCheck({ reason: 'visible' });
    });
}
