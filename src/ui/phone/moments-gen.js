// 朋友圈的请求（2026-11-29；契约 types.js 末尾「朋友圈」一节，纯逻辑 src/phone-moments.js，数据 moments-store.js）。
//
// 只有四种请求，每一种都是「一次一个、发之前先落盘、失败不重试、不打扰」：
//   - 'round'：每天的自动「刷朋友圈」（phone-auto.js runAutoCheck 里轮到谁之后调 runMomentsRound）。一轮 = 给一个角色发一次请求。
//   - 'react'：用户发了帖子，看得见的好友各一次（publishPost 写待发清单 → 这里的 drainReactions 一个一个发）。
//   - 'reply'：用户评论了角色的帖子 / 回复了角色的评论，给那个角色一次（addMyComment 写待发清单 → drainReactions）。
//   - 'mention'（2026-12-05）：被点名 / 被回复的好友一次——用户评论里 @ 到的（addMyComment），或者 round / react / reply 那次的回复里角色 @ 到 / 回复了另一个角色的
//     （moments-store.js applyActions 在写动作的同一个事务里排，整次最多 2 个）。'mention' 的回复里再 @ 谁、再回复谁都只显示、不再排任何请求——最多触发别人一次。
//   除此之外角色发帖 / 评论 / 点赞都不触发别的请求（不链式）。
// 怎么发：和平时的手机聊天【同一条路】——phone-gen.js phonePromptFor（同一个手机模型、同一套 key 规矩、同样不带图不抓网页的「自动请求」拼法）+ buildPhonePrompt
//   + llm.js generate（usageLog: false），说明放在最末尾（args.autoNote），前面的前缀和这个角色平时的请求一样（提示缓存）。忙碌标记也是同一个 phoneGen.busy：
//   同一时间整个手机只有一个请求。朋友圈的请求进行时用户在手机聊天里发的消息照常显示、回复请求排队（2026-12-03，phone-gen.js replyQueue），
//   这个请求结束后先发排着的；反过来，有人在排队时朋友圈的请求也等着（排着的优先）。
// 回复：只认动作标记（phone-moments.js parseMomentsReply），其余文字全部丢掉；不产生约定、不换头像（2026-11-30 起那两条规则照拼——为了前缀和平时一致、命中提示缓存——
//   但回复里的那两种标记一律不看）。总超时见 phone-gen.js AUTO_TIMEOUT_MS。
//   新帖可以带一行 [配图:关键词]：走角色搜图那条路搜一张（web-image.js searchWebImage），只记关键词和地址（现搜不存）。
// 「发了」的次数（2026-12-03，PhoneRecord.autoUsage.sent）：只有刷朋友圈那一轮（'round'）里角色真的发了一条帖子才算，写入之后 sent +1（一次请求算 1）；
//   只点赞 / 评论 / 回复不算，用户帖子 / 评论引来的回应（'react' / 'reply'）也不算。朋友圈不占主动消息「问」的次数（used）。写失败吞掉。
// 回应的待发清单（2026-12-03 用户改的）：像手机 Chat 的排队一样，页面开着就一直排着——忙（手机在回复、有用户消息排队、RP 在生成 / 切存档、接口列表还在读）
//   就每秒看一眼、空了接着发，不设时限；每个好友的结果写进去就显示（不再攒到整批结束）。只读 / 停止保存 / 正在恢复、模型没配好、「让好友回应」关着不是「忙」：不发、清掉清单。
// 诊断（2026-12-03，不花钱）：每个请求的结果分成 outcome（见 OUTCOMES），console 记一行（不含 key；原文最多前 100 字），lastMomentsResults() 带上。界面上不显示。
//
// UI 模块之间有故意保留的循环依赖：这个文件顶层只放声明，从兄弟 ui 模块导入的函数只在函数体里调用。

import { generate } from '../../llm.js';
import { state } from '../state.js';
import { phoneGen, phonePromptFor, AUTO_TIMEOUT_ERROR, phoneAutoBlocked, phoneBusyReason, claimPhone, logAutoFail } from './phone-gen.js';
import { phoneMem, ensurePhoneLoaded, getSession, sessionLocked, phoneWriteBlocked, bumpAutoSent } from './phone-store.js';
import { momMem, ensureMomentsLoaded, takePending, clearPending, applyActions, cardNames, authorsOf, requeuePending, mentionRoster } from './moments-store.js';
import { searchWebImage } from './web-image.js';
import { autoClock } from './phone-auto.js';
import { endpointsLoading } from '../model-picker.js';
import { buildPhonePrompt } from '../../phone-prompt.js';
import { phonePersona, ruleOn } from '../../phone-data.js';
import { scrubImageData } from '../../phone-photo.js';
import { isPrivateChat } from '../../phone-kind.js';
import { momentsView, parseMomentsReply, momentsSettings } from '../../phone-moments.js';

/** 回应清单在等「忙」过去时多久看一眼（不限时，页面开着就一直等） */
const WAIT_POLL_MS = 1000;

let inFlight = false;      // 正在发的这个请求是朋友圈的（停止回应时只停朋友圈的那一个，不碰用户手动发的聊天）
let draining = null;       // 正在一个一个发待发清单
let stopAsked = false;
const results = [];        // 最近的结果（测试 / 调试看），最多 50 条

/**
 * 每个朋友圈请求的结果分类（诊断用）：
 *   acted 回应了（真的写进了动作）；skip 回了 [不发]；malformed 格式不对（有像标记但不合格的、或非空 / 空回复却一个合格标记都没有）；
 *   blocked 标记合格、写入时全被规则挡掉（已经点过赞、同帖说满 2 句、帖子没了……）；failed 请求失败（含超时、停止）；notSent 没发出（发请求之前就返回了）。
 */
export const OUTCOMES = Object.freeze({ acted: '回应了', skip: '回了 [不发]', malformed: '格式不对', blocked: '写入时被规则挡掉', failed: '失败', notSent: '没发出' });

/** 最近几次朋友圈请求的结果：[{kind, cardId, ok, sent, outcome, added?, skipped?, dropped?, error?}]（新的在后；outcome 见 OUTCOMES） */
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

/** 原文的一小段（日志用）：压成一行，最多前 100 字 */
const preview = text => { const t = String(text ?? '').replace(/\s+/g, ' ').trim(); return t.length > 100 ? `${t.slice(0, 100)}…` : t; };

/** 给结果补上 outcome（没给的才补）并记一行日志 */
function classify(r) {
    if (!r.outcome) r.outcome = r.error ? (r.sent ? 'failed' : 'notSent') : r.sent ? 'malformed' : 'notSent';
    const head = `[朋友圈] ${r.kind} ${r.cardId}：${OUTCOMES[r.outcome] ?? r.outcome}`;
    const bits = [];
    if (r.error) bits.push(r.error);
    if (r.added && r.outcome === 'acted') bits.push(`帖 ${r.added.posts} / 评论 ${r.added.comments} / 赞 ${r.added.likes}`);
    if (r.dropped) bits.push(`丢掉 ${r.dropped} 个不合格的标记`);
    if (r.preview !== undefined) bits.push(`原文：${r.preview || '（空）'}`);
    console.info(bits.length ? `${head}（${bits.join('；')}）` : head);
    return r;
}

function remember(r) { classify(r); results.push(r); if (results.length > 50) results.splice(0, results.length - 50); }

/**
 * 发一次朋友圈请求，把回复里的动作写进去。永远不抛错（失败记在返回值里）。
 * @param {{kind: 'round'|'react'|'reply', cardId: string, postId?: string, commentId?: string}} job
 * @param {{clock: () => Date, rand: () => number}} o   clock：说明里的「现在」和动作的时间戳都从它拿（测试注入）
 * @returns {Promise<{kind: string, cardId: string, ok: boolean, sent: boolean, added?: {posts: number, comments: number, likes: number}, skipped?: boolean, error?: string}>}
 *   sent：真的发了请求（花了额度）
 */
export async function momentsRequest(job, { clock, rand }) {
    const out = { kind: job.kind, cardId: job.cardId, ok: false, sent: false };
    // 和别的自动请求同一个判断（phone-gen.js phoneAutoBlocked，2026-12-07）。
    // 「自动消息」的开关（2026-12-08）：只管 'round'（每天自动刷朋友圈 = 总开关 +「刷朋友圈」勾选，即 auto.moments）；
    // 'react' / 'reply' / 'mention' 是用户发帖 / 评论引起的，归「让好友回应」开关管，总开关不管。
    // 以前这里只查写入闸和 phoneGen.busy、别的靠调用方先查（调用方查完到这里之间有 await）；现在紧挨着占手机再全查一遍，只会更保守。
    // busy：「忙」（手机在回复 / 用户消息在排队 / RP 在生成或切存档 / 接口列表还在读）= 没发、只是被占了（回应清单据此放回去等下一次）
    const blocked = phoneAutoBlocked({ kind: job.kind === 'round' ? 'moments' : null });
    if (blocked) return { ...out, error: blocked, ...(phoneBusyReason() || endpointsLoading() ? { busy: true } : {}) };
    const sessionId = sessionForCard(job.cardId);
    if (!sessionId) return { ...out, error: '不是好友了' };
    // 占住手机（phone-gen.js claimPhone）：朋友圈的请求全是自动的（sessionId 是 null、聊天画面上没有停止键）：总超时，到点 abort、当失败（2026-11-30，AUTO_TIMEOUT_MS）
    const claim = claimPhone({ timeout: true });
    const timer = claim;
    inFlight = true;
    try {
        const why = await sessionLocked(sessionId);
        if (why) return { ...out, error: why };
        const session = await getSession(sessionId);
        if (!session) return { ...out, error: '这个会话已经不在了' };
        await ensureMomentsLoaded();
        const persona = phonePersona(phoneMem.record?.profile, session.intro, { myName: session.myName });
        // 「让对方可以发网上的图片」（2026-12-05 起是全局的 PhoneRecord.rules.webImage，不在预设里）
        const webImage = ruleOn(phoneMem.record, 'webImage');
        const now = clock();
        // friends：说明里点名那一句列出能 @ 的名字（2026-12-05），所以名字表要连好友一起查
        // candidates：认「用户 @ 到了它」用（卡名和备注名），被 @ 到的那次说明里要求必须回复
        const { friends, candidates } = await mentionRoster();
        const names = await cardNames([...authorsOf(momMem.record), ...friends]);
        const view = momentsView(momMem.record, job.cardId, { ...job, userName: persona.name, names, now, webImage, friends, candidates });
        if (!view) return { ...out, ok: true, skipped: true, error: '那条朋友圈已经不在了 / 看不见了' };   // 不发
        const ctx = await phonePromptFor(session, { auto: { note: view.note, now } });
        const prompt = buildPhonePrompt(ctx.args);
        out.sent = true;
        let text = '';
        try {
            text = await generate(prompt.messages, {
                signal: claim.signal, endpoint: ctx.modelRef.endpoint, model: ctx.modelRef.model || undefined,
                params: ctx.args.preset.params, promptCache: state.promptCache !== false, usageLog: false,
            });
        } catch (e) {
            return { ...out, error: timer.timedOut() ? AUTO_TIMEOUT_ERROR : e?.name === 'AbortError' ? '停止了' : scrubImageData(e?.message ?? String(e)) };
        }
        const parsed = parseMomentsReply(text, { refs: view.refs, kind: job.kind, ...(ctx.args.webSources ? { sources: ctx.args.webSources } : {}) });
        const diag = { ...(parsed.dropped ? { dropped: parsed.dropped } : {}) };
        if (!parsed.actions.length) {
            // 回了 [不发]（且没有不合格的标记）= skip；其余（有像标记但不合格的、非空却没有一个合格标记、空回复）= 格式不对，带原文前 100 字
            const outcome = parsed.skipped && !parsed.dropped ? 'skip' : 'malformed';
            return { ...out, ok: true, skipped: true, added: { posts: 0, comments: 0, likes: 0 }, outcome, ...diag, ...(outcome === 'malformed' ? { preview: preview(text) } : {}) };
        }
        // 新帖的配图：走角色搜图那条路（自定义接口 → 必应 → 维基），只记关键词和地址；「规则」里关了「让对方可以发网上的图片」（全局的 PhoneRecord.rules.webImage）就不搜（parseMomentsReply 照样认，这里丢掉）
        for (const a of parsed.actions) {
            if (a.type !== 'post' || !a.q) continue;
            if (!webImage) { delete a.q; continue; }
            const hit = await searchWebImage(a.q, { signal: claim.signal, via: a.via }).catch(() => null);
            a.webimg = hit ? { q: a.q, ...hit } : { q: a.q };
            delete a.q;
            delete a.via;
        }
        const added = await applyActions(job.cardId, parsed.actions, { kind: job.kind, now: clock(), rand });
        const acted = (added.posts ?? 0) + (added.comments ?? 0) + (added.likes ?? 0) > 0;
        // 刷朋友圈那一轮真的发了帖 = 「发了」一次（2026-12-03 用户定的口径：只点赞 / 评论不算，回应用户的不算）：写入之后记，写失败吞掉（最坏主动消息那边多强制一次）
        if (job.kind === 'round' && (added.posts ?? 0) > 0) await bumpAutoSent(clock()).catch(e => console.warn('[朋友圈] 「发了」的次数没记上（不影响上限）', e?.message ?? e));
        return { ...out, ok: true, added, outcome: acted ? 'acted' : 'blocked', ...diag };
    } catch (e) {
        return { ...out, error: timer.timedOut() ? AUTO_TIMEOUT_ERROR : scrubImageData(e?.message ?? String(e)) };
    } finally {
        inFlight = false;
        claim.release();   // 清忙碌标记、disarm、用户排着的发送轮到下一个（2026-12-03，chat-room.js pumpQueue）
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
    if (r.error) logAutoFail('刷朋友圈的一轮', r.error);   // 界面上什么都不出现（2026-12-08）：只这一行 console
    return r;
}

/**
 * 把待发清单里的回应请求一个一个发掉（moments-store.js publishPost / addMyComment 写完清单后调；已经在发 = 返回那一次的 Promise）。
 *   - 手机在回复、有用户消息排队、RP 正在生成 / 切存档、接口列表还在读：每秒看一次，一直等（不限时，2026-12-03）；页面关了 / 刷新了才算完（剩下的下次读进来时丢掉）。
 *   - 每发一个之前：只读 / 停止保存 / 正在恢复、模型没配好、反应开关关了 → 不发，丢掉剩下的（能写的话）；
 *     否则先从清单里划掉这一个（落盘成功才发）——刷新 / 崩溃不会让同一个好友再被问一次。
 *   - 一个失败不影响下一个；失败不重试、不弹东西（控制台记一行）。
 * @returns {Promise<Object[]>} 这次发了的那些的结果
 */
export function drainReactions() {
    // 刚点了「停」、上一轮还没退出：等它退出再开一轮（不然停之后新发的帖子的回应会被那句「停」一起吞掉）
    if (draining) return stopAsked ? draining.then(() => drainReactions()) : draining;
    stopAsked = false;
    draining = doDrain().finally(() => { draining = null; });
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
            // 「忙」= phone-gen.js phoneBusyReason（手机在回复 / 排队 / RP 生成 / 切存档）或接口列表还在读：等；别的不行（只读、模型没配好、开关关着）= 放弃
            const waiting = () => !!phoneBusyReason() || endpointsLoading();
            while (waiting()) {
                await sleep(WAIT_POLL_MS);
                if (stopAsked) return done;
            }
            // 和别的自动请求同一个判断（phoneAutoBlocked）+「让好友回应」开关。刚等完、中间没有 await，所以「忙」那几条此刻一定不成立，走到这里的都是该放弃的原因
            const why = phoneAutoBlocked({ extra: () => (!momentsSettings(phoneMem.record).react ? '「让好友回应」关着' : null) });
            if (why) { await giveUp(why); return done; }
            let job;
            try { job = await takePending(); } catch (e) { console.warn('[朋友圈] 待发清单没写成，不发', e?.message ?? e); return done; }
            if (!job) return done;
            const r = await momentsRequest(job, { clock: () => autoClock.now(), rand: () => autoClock.rand() });
            // 划掉到发请求之间手机被别的请求占了（没发、没花钱）：放回最前面，回到上面接着等（排队不丢）；放不回去就算了（不重试，记一行）
            if (r.busy && !r.sent && !stopAsked) {
                try { await requeuePending(job); continue; } catch (e) { console.warn('[朋友圈] 回应请求没放回清单（这一个不发了）', e?.message ?? e); }
            }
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
