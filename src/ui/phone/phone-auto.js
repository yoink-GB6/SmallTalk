// 主动消息和约定的调度（2026-11-29；契约 types.js 末尾「主动消息、约定」一节，纯逻辑 src/phone-auto.js）。
//
// 这是唯一会在用户没点发送时自动花模型额度的地方，所以写法全是「宁可不发」：
//   - 只有两个入口会自动检查：页面启动就绪后一次（initPhoneAuto）、页面从后台回到可见时（距上一次检查 ≥ 10 分钟）。没有定时器，页面没开就什么都不发生。
//   - 每发一个请求之前都把「能不能发」的条件全查一遍（gate）：只读 / 停止保存 / 正在恢复、手机或 RP 正忙、总开关关着、手机用的模型没配好——任一条不满足就停下整次检查。
//   - 一次只发一个请求（runAutoCheck 自己防重入，phoneReply 也有全手机唯一的忙碌标记）；同一次检查里任何失败都不当场重试，记一行 console.warn，不弹东西打扰用户。
//     唯一的「再试」是约定（2026-11-29 用户改的）：失败了留着，【下一次检查】再试一次，一条约定一生最多 2 次请求。
//   - 花钱之前先落盘：主动消息先把「今天用了几次、轮到过谁」写下去，约定先把「这是第几次尝试」写下去；写不成就不发。刷新 / 崩溃最多让约定多试一次（总数仍 ≤ 2）。
//   - 请求一律走 phone-gen.js phoneReply（opts.auto），不另写发请求的代码：同一个模型、同一套 key 规矩。
//
// 给测试留的入口（模块导出，不挂 window）：autoClock（换掉「现在几点」和随机数）、runAutoCheck({now, rand})（手动触发一次检查，走的是同一条路）、lastAutoCheck()。
//
// UI 模块之间有故意保留的循环依赖：这个文件顶层只放声明，从兄弟 ui 模块导入的函数只在函数体里调用。

import { state, ui } from '../state.js';
import { endpointById, endpointsLoading, endpointsUnavailable, refProblem, onEndpointsChange } from '../model-picker.js';
import { phoneMem, ensurePhoneLoaded, getSession, existingCardIds, phoneWriteBlocked, startAppointment, finishAppointment, bumpAutoUsage, bumpApptCount } from './phone-store.js';
import { phoneReply, isPhoneBusy } from './phone-gen.js';
import { isShowingSession } from './chat/chat-app.js';
import { roomRefresh } from './chat/chat-room.js';
import { showPhoneNotice } from './chat/chat-notify.js';
import { cardInfo, themAvatarUrl } from './chat/chat-ui.js';
import { phoneModelRef, previewOf } from '../../phone-data.js';
import {
    autoSettings, remainingToday, apptRemainingToday, proactiveCandidates, dueAppointments, simulatedAt, lastActivityAt, proactiveNote, appointNote, appointAttemptOk, AUTO_RECHECK_MS,
} from '../../phone-auto.js';

/** 「现在几点」和随机数从这里拿（测试换掉它们就能造时间，不用真等） */
export const autoClock = { now: () => new Date(), rand: () => Math.random() };

let inited = false;
let running = null;           // 正在进行的那次检查（防重入：同一时间只有一次）
let lastCheckAt = -Infinity;  // 上一次检查开始的时间（毫秒，按 autoClock）。只在内存里
let last = null;              // 上一次检查的结果（测试 / 调试看）

/** 上一次检查的结果：{reason, stop, sent: [{kind, sessionId, added, skipped, error}]}；还没检查过 = null */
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

/** 现在能不能自动发一个请求：能 = null，否则是原因。每个请求之前都查一遍 */
function gate() {
    return phoneWriteBlocked()
        ?? (isPhoneBusy() ? '手机正在回复' : null)
        ?? (ui.busy ? 'RP 正在生成' : null)
        ?? (ui.switching ? 'RP 正在切换存档' : null)
        ?? (!autoSettings(phoneMem.record).on ? '主动消息的总开关关着' : null)
        ?? modelProblem();
}

/** 现在有哪些单聊好友（会话 id；按目录算，不用把会话整条读出来） */
const singleIds = () => Object.entries(phoneMem.index.sessions ?? {}).filter(([, e]) => Array.isArray(e?.cards) && e.cards.length === 1).map(([id]) => id);

/** 回复到了、人不在这个会话：顶上滑下一条通知（和手动发送时同一个通知） */
async function notify(id, added) {
    const s = await getSession(id).catch(() => null);
    if (!s) return;
    const first = s.messages[s.messages.length - added];
    const c = (await cardInfo().catch(() => new Map())).get(s.cards[0]);
    showPhoneNotice({ sessionId: id, title: s.title || c?.name || '新消息', text: previewOf(first) || '发来一条消息', avatar: await themAvatarUrl(s.chatAvatar?.img, c?.avatar ?? '') });
}

/** 发一次自动请求（phoneReply 的 auto），结果只记日志；不抛错 */
async function sendAuto(id, auto) {
    const p = phoneReply(id, { auto });
    try { roomRefresh(); } catch (e) { console.error(e); }   // 开着的聊天画面：发送键灰掉（「手机里正在给别的好友回复」）
    let r;
    try { r = await p; } catch (e) { r = { ok: false, added: 0, error: e?.message ?? String(e) }; }
    try { roomRefresh(); } catch (e) { console.error(e); }   // 忙完了：发送键恢复
    if (r.error) console.warn(`[主动消息] ${auto.kind === 'appointment' ? '约定' : '主动消息'}的请求没成（主动消息不重试；约定留到下一次检查再试一次）：${r.error}`);
    if (r.added > 0 && !isShowingSession(id)) notify(id, r.added).catch(() => {});
    return { kind: auto.kind, sessionId: id, added: r.added ?? 0, skipped: !!r.skipped, ...(r.error ? { error: r.error } : {}) };
}

/**
 * 做一次检查：先处理到点的约定（最多 3 个），再按今天剩下的次数问几个好友要不要主动发消息。串行，不重试。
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
        let why = gate();
        if (why) return stop(why);
        const ids = singleIds();
        if (!ids.length) return stop('一个好友都没有');
        const cardIds = await existingCardIds();
        const load = async () => (await Promise.all(ids.map(id => getSession(id).catch(() => null)))).filter(Boolean);
        const skip = () => new Set(ids.filter(id => isShowingSession(id)));   // 正显示在屏幕上的好友这次跳过（用户正看着 / 正在打字）

        // ── 1. 到点的约定：先把「第几次尝试」写下（落盘）再发；成功删掉、失败留着（下次再试一次，最多 2 次）；不算每日次数 ──
        for (const { sessionId, appt } of dueAppointments(await load(), { now: clock(), record: phoneMem.record, cardIds, skip: skip() })) {
            if ((why = gate())) return stop(why);
            if (isShowingSession(sessionId)) continue;
            const t = clock();
            // 约定触发的请求每天的硬上限（APPOINT_DAILY_MAX，2026-11-29 复核后加的）：到了 = 今天到点的约定都留着不动（不加 tries、不算失败），第二天再说
            if (apptRemainingToday(phoneMem.record, t) <= 0) { out.apptCapped = true; break; }
            try { await bumpApptCount(t); } catch (e) { return stop(`约定的每日次数没写成：${e?.message ?? e}`); }   // 先落盘再花钱
            let tries = 0;
            try { tries = await startAppointment(sessionId, appt.id); } catch (e) { return stop(`约定的尝试次数没写成：${e?.message ?? e}`); }
            if (!tries) continue;   // 已经不在了（别处清空了）/ 已经试满了：不发
            const res = await sendAuto(sessionId, { kind: 'appointment', note: appointNote(appt, t), at: appt.at, now: t, apptId: appt.id });
            res.tries = tries;
            out.sent.push(res);
            // 成功 = 删掉（写下了气泡的那种已经在同一次写里删过了）；失败 = 标上 failed 留着。这一步写不成不要紧：tries 已经落过盘
            try { await finishAppointment(sessionId, appt.id, appointAttemptOk(res)); } catch (e) { console.warn('[主动消息] 约定的结果没写成', e?.message ?? e); }
        }

        // ── 2. 主动消息判断：轮到谁在本地定；先记次数（落盘）再发 ──
        if (remainingToday(phoneMem.record, clock()) <= 0) return out;
        const order = proactiveCandidates(await load(), { now: clock(), record: phoneMem.record, cardIds, skip: skip() });
        for (const s0 of order) {
            if ((why = gate())) return stop(why);
            if (remainingToday(phoneMem.record, clock()) <= 0) break;
            // 前面的请求花了点时间：按现读的会话再确认一次资格（期间用户可能回了消息 / 关了开关）
            const s = await getSession(s0.id).catch(() => null);
            const t = clock();
            if (!s || !proactiveCandidates([s], { now: t, record: phoneMem.record, cardIds: await existingCardIds(), skip: skip() }).length) continue;
            try { await bumpAutoUsage(s.id, t); } catch (e) { return stop(`次数没写成：${e?.message ?? e}`); }
            const at = simulatedAt({ now: t, lastAt: lastActivityAt(s), rand: random });
            out.sent.push(await sendAuto(s.id, { kind: 'proactive', note: proactiveNote(t), at, now: t }));
        }
        return out;
    } catch (e) {
        console.warn('[主动消息] 这次检查出错了（不重试）', e?.message ?? e);
        out.stop = `出错：${e?.message ?? e}`;
        return out;
    }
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
