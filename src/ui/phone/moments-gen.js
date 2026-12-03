// 朋友圈的请求（2026-11-29；契约 types.js 末尾「朋友圈」一节，纯逻辑 src/phone-moments.js，数据 moments-store.js）。
//
// 只有三种请求，每一种都是「一次一个、发之前先落盘、失败不重试、不打扰」：
//   - 'round'：每天的自动「刷朋友圈」（phone-auto.js runAutoCheck 里轮到谁之后调 runMomentsRound）。一轮 = 给一个角色发一次请求；它的回复不触发任何别的请求（不链式）。
//   - 'react'：用户发了帖子，看得见的好友各一次（publishPost 写待发清单 → 这里的 drainReactions 一个一个发）。
//   - 'reply'：用户评论了角色的帖子 / 回复了角色的评论，给那个角色一次（addMyComment 写待发清单 → drainReactions）。
// 怎么发：和平时的手机聊天【同一条路】——phone-gen.js phonePromptFor（同一个手机模型、同一套 key 规矩、同样不带图不抓网页的「自动请求」拼法）+ buildPhonePrompt
//   + llm.js generate（usageLog: false），说明放在最末尾（args.autoNote），前面的前缀和这个角色平时的请求一样（提示缓存）。忙碌标记也是同一个 phoneGen.busy：
//   同一时间整个手机只有一个请求。朋友圈的请求进行时用户在手机聊天里发的消息照常显示、回复请求排队（2026-12-03，phone-gen.js replyQueue），
//   这个请求结束后先发排着的；反过来，有人在排队时朋友圈的请求也等着（排着的优先）。
// 回复：只认动作标记（phone-moments.js parseMomentsReply），其余文字全部丢掉；不产生约定、不换头像（2026-11-30 起那两条规则照拼——为了前缀和平时一致、命中提示缓存——
//   但回复里的那两种标记一律不看）。总超时见 phone-gen.js AUTO_TIMEOUT_MS。
//   新帖可以带一行 [配图:关键词]：走角色搜图那条路搜一张（web-image.js searchWebImage），只记关键词和地址（现搜不存）。
//
// UI 模块之间有故意保留的循环依赖：这个文件顶层只放声明，从兄弟 ui 模块导入的函数只在函数体里调用。

import { generate } from '../../llm.js';
import { state, ui } from '../state.js';
import { phoneGen, phonePromptFor, phoneModelProblem, armAutoTimeout, AUTO_TIMEOUT_ERROR, phoneQueued, phoneWentIdle } from './phone-gen.js';
import { phoneMem, ensurePhoneLoaded, getSession, sessionLocked, phoneWriteBlocked } from './phone-store.js';
import { momMem, ensureMomentsLoaded, takePending, clearPending, applyActions, cardNames, authorsOf, releaseHoldIfDone } from './moments-store.js';
import { searchWebImage } from './web-image.js';
import { autoClock } from './phone-auto.js';
import { endpointsLoading } from '../model-picker.js';
import { buildPhonePrompt } from '../../phone-prompt.js';
import { phonePersona, resolvePreset } from '../../phone-data.js';
import { scrubImageData } from '../../phone-photo.js';
import { isPrivateChat } from '../../phone-kind.js';
import { momentsView, parseMomentsReply, momentsSettings } from '../../phone-moments.js';

/** 用户发帖 / 评论后，手机或 RP 正在生成时最多等多久再发回应（等不到就丢掉剩下的、记一行日志） */
export const REACT_WAIT_MS = 5 * 60 * 1000;

let inFlight = false;      // 正在发的这个请求是朋友圈的（停止回应时只停朋友圈的那一个，不碰用户手动发的聊天）
let draining = null;       // 正在一个一个发待发清单
let stopAsked = false;
const results = [];        // 最近的结果（测试 / 调试看），最多 50 条

/** 最近几次朋友圈请求的结果：[{kind, cardId, ok, added?, skipped?, error?}]（新的在后） */
export const lastMomentsResults = () => results.slice();
/** 现在没有朋友圈的请求在进行、也没有在排队发（测试等它做完用） */
export const momentsIdle = () => !draining && !inFlight;
/** 待发清单正在一个一个发（moments-store.js 读进来时据此判断要不要丢掉清单） */
export const reactionsBusy = () => !!draining;

/** 这张卡的单聊会话 id（好几个时取目录里排在前面的）；没有 = null */
function sessionForCard(cardId) {
    for (const [id, e] of Object.entries(phoneMem.index.sessions ?? {})) if (isPrivateChat(e) && e.cards[0] === cardId) return id;   // 群聊不算（2026-11-30）
    return null;
}

function remember(r) { results.push(r); if (results.length > 50) results.splice(0, results.length - 50); }

/**
 * 发一次朋友圈请求，把回复里的动作写进去。永远不抛错（失败记在返回值里）。
 * @param {{kind: 'round'|'react'|'reply', cardId: string, postId?: string, commentId?: string}} job
 * @param {{clock: () => Date, rand: () => number}} o   clock：说明里的「现在」和动作的时间戳都从它拿（测试注入）
 * @returns {Promise<{kind: string, cardId: string, ok: boolean, sent: boolean, added?: {posts: number, comments: number, likes: number}, skipped?: boolean, error?: string}>}
 *   sent：真的发了请求（花了额度）
 */
export async function momentsRequest(job, { clock, rand }) {
    const out = { kind: job.kind, cardId: job.cardId, ok: false, sent: false };
    const blocked = phoneWriteBlocked();
    if (blocked) return { ...out, error: blocked };
    if (phoneGen.busy) return { ...out, error: '手机里正在回复' };
    const sessionId = sessionForCard(job.cardId);
    if (!sessionId) return { ...out, error: '不是好友了' };
    phoneGen.busy = true;
    phoneGen.sessionId = null;
    phoneGen.abort = new AbortController();
    inFlight = true;
    // 朋友圈的请求全是自动的（phoneGen.sessionId 是 null、聊天画面上没有停止键）：总超时，到点 abort、当失败（2026-11-30，phone-gen.js AUTO_TIMEOUT_MS）
    const timer = armAutoTimeout(phoneGen.abort);
    try {
        const why = await sessionLocked(sessionId);
        if (why) return { ...out, error: why };
        const session = await getSession(sessionId);
        if (!session) return { ...out, error: '这个会话已经不在了' };
        await ensureMomentsLoaded();
        const persona = phonePersona(phoneMem.record?.profile, session.intro);
        const preset = resolvePreset(phoneMem.record, session.presetId).preset;
        const webImage = preset.webImage !== false;
        const now = clock();
        const view = momentsView(momMem.record, job.cardId, { ...job, userName: persona.name, names: await cardNames(authorsOf(momMem.record)), now, webImage });
        if (!view) return { ...out, ok: true, skipped: true, error: '那条朋友圈已经不在了 / 看不见了' };   // 不发
        const ctx = await phonePromptFor(session, { auto: { note: view.note, now } });
        const prompt = buildPhonePrompt(ctx.args);
        out.sent = true;
        let text = '';
        try {
            text = await generate(prompt.messages, {
                signal: phoneGen.abort.signal, endpoint: ctx.modelRef.endpoint, model: ctx.modelRef.model || undefined,
                params: ctx.args.preset.params, promptCache: state.promptCache !== false, usageLog: false,
            });
        } catch (e) {
            return { ...out, error: timer.timedOut() ? AUTO_TIMEOUT_ERROR : e?.name === 'AbortError' ? '停止了' : scrubImageData(e?.message ?? String(e)) };
        }
        const parsed = parseMomentsReply(text, { refs: view.refs, kind: job.kind, ...(ctx.args.webSources ? { sources: ctx.args.webSources } : {}) });
        if (!parsed.actions.length) return { ...out, ok: true, skipped: true, added: { posts: 0, comments: 0, likes: 0 } };
        // 新帖的配图：走角色搜图那条路（自定义接口 → 必应 → 维基），只记关键词和地址；预设里关了「让对方可以发网上的图片」就不搜（parseMomentsReply 照样认，这里丢掉）
        for (const a of parsed.actions) {
            if (a.type !== 'post' || !a.q) continue;
            if (!webImage) { delete a.q; continue; }
            const hit = await searchWebImage(a.q, { signal: phoneGen.abort.signal, via: a.via }).catch(() => null);
            a.webimg = hit ? { q: a.q, ...hit } : { q: a.q };
            delete a.q;
            delete a.via;
        }
        const added = await applyActions(job.cardId, parsed.actions, { kind: job.kind, now: clock(), rand });
        return { ...out, ok: true, added };
    } catch (e) {
        return { ...out, error: timer.timedOut() ? AUTO_TIMEOUT_ERROR : scrubImageData(e?.message ?? String(e)) };
    } finally {
        timer.disarm();
        phoneGen.busy = false;
        phoneGen.sessionId = null;
        phoneGen.abort = null;
        inFlight = false;
        phoneWentIdle();   // 用户排着的发送轮到下一个（2026-12-03，chat-room.js pumpQueue）
    }
}

/**
 * 自动的一轮「刷朋友圈」（phone-auto.js 在轮次计数落盘之后调）。不抛错。
 * @param {string} cardId
 * @param {{now: Date, rand?: () => number}} o
 */
export async function runMomentsRound(cardId, { now, rand = () => autoClock.rand() }) {
    const r = await momentsRequest({ kind: 'round', cardId }, { clock: () => now, rand });
    remember(r);
    if (r.error) console.warn(`[朋友圈] 这一轮没成（不重试）：${r.error}`);
    return r;
}

/**
 * 把待发清单里的回应请求一个一个发掉（moments-store.js publishPost / addMyComment 写完清单后调；已经在发 = 返回那一次的 Promise）。
 *   - 手机或 RP 正在生成、接口列表还在读：每秒看一次，最多等 REACT_WAIT_MS；等不到 → 丢掉剩下的（记一行日志）。
 *   - 每发一个之前：只读 / 停止保存 / 正在恢复、模型没配好、反应开关关了 → 不发，丢掉剩下的（能写的话）；
 *     否则先从清单里划掉这一个（落盘成功才发）——刷新 / 崩溃不会让同一个好友再被问一次。
 *   - 一个失败不影响下一个；失败不重试、不弹东西（控制台记一行）。
 * @returns {Promise<Object[]>} 这次发了的那些的结果
 */
export function drainReactions() {
    // 刚点了「停」、上一轮还没退出：等它退出再开一轮（不然停之后新发的帖子的回应会被那句「停」一起吞掉）
    if (draining) return stopAsked ? draining.then(() => drainReactions()) : draining;
    stopAsked = false;
    // 发完了：界面上压着的这一批回应马上放出来（moments-store.js「回应一次出现」，2026-11-30）
    draining = doDrain().finally(() => { draining = null; try { releaseHoldIfDone(); } catch (e) { console.error(e); } });
    return draining;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function doDrain() {
    const done = [];
    const giveUp = async why => {
        console.warn(`[朋友圈] 回应请求没发（${why}），剩下的丢掉`);
        if (!phoneWriteBlocked()) await clearPending().catch(() => {});
    };
    try {
        for (;;) {
            await ensurePhoneLoaded();
            await ensureMomentsLoaded();
            if (stopAsked || !momMem.record?.pending?.length) return done;
            // 用户在手机 Chat 里排着的发送（2026-12-03，phoneQueued）也算忙：排着的优先，回应等它们发完
            const waiting = () => phoneGen.busy || phoneQueued() || ui.busy || ui.switching || endpointsLoading();
            for (let t = 0; waiting() && t < REACT_WAIT_MS; t += 1000) {
                await sleep(1000);
                if (stopAsked) return done;
            }
            if (waiting()) { await giveUp('手机或 RP 一直在生成'); return done; }
            const why = phoneWriteBlocked() ?? phoneModelProblem() ?? (!momentsSettings(phoneMem.record).react ? '「让好友回应」关着' : null);
            if (why) { await giveUp(why); return done; }
            let job;
            try { job = await takePending(); } catch (e) { console.warn('[朋友圈] 待发清单没写成，不发', e?.message ?? e); return done; }
            if (!job) return done;
            const r = await momentsRequest(job, { clock: () => autoClock.now(), rand: () => autoClock.rand() });
            remember(r);
            done.push(r);
            if (r.error && r.sent) console.warn(`[朋友圈] 一个回应请求没成（不重试）：${r.error}`);
        }
    } catch (e) {
        console.warn('[朋友圈] 发回应请求时出错了（不重试）', e?.message ?? e);
        return done;
    }
}

/** 停掉回应：清单清空、正在发的朋友圈请求（只有它是朋友圈的时候）停掉；已经回来的留着 */
export async function stopReactions() {
    stopAsked = true;
    if (inFlight) phoneGen.abort?.abort();
    if (!phoneWriteBlocked()) await clearPending().catch(e => console.warn('[朋友圈] 待发清单没清成', e?.message ?? e));
}
