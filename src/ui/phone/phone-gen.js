// 手机聊天的一次生成：拼提示（src/phone-prompt.js）→ 请求模型（llm.js generate）→ 切气泡（src/phone-reply.js）→ 写回会话（phone-store.js appendReply）。
// 界面（C 阶段的 Chat 应用）只调 phoneReply / cancelPhoneReply / isPhoneBusy / phonePromptFor。
//
// 并发（用户定的：RP 正在生成时手机照样能发，互不影响）：
//   - 手机自己一个忙碌标记 phoneGen.busy，【不用 ui.busy】（RP 的；记忆、隐藏、前端卡、恢复备份都看它）。同一时间整个手机只有一次生成。
//   - 恢复备份在手机正在回复时拒绝（ui/backup.js importBlocked 问 isPhoneBusy）。
//   - 手机正忙时用户在别的会话点发送：气泡照写，回复请求排进 replyQueue（2026-12-03，见 replyQueue 的注释和 chat-room.js pumpQueue）；
//     每次请求结束调 phoneWentIdle 让排着的接上；自动请求把「队列不空」也当成忙（排着的优先）。
//     本会话自己正在回复时也一样（2026-12-03 第二版，界面上没有「停止」了）：用户的气泡照写，这个会话排一项，回复结束后用一次请求接着回。
//     在途的请求没看到这些消息：写回时记在新气泡的 unseen 上（appendReply 的 seen 参数），它们仍算「还没被回过」，排着的那次里图和网页照样给模型（phone-queue.js freshUserMessages）。
//   - 生成开始时记下会话 id；写回时按 id 走 phone-store.js（事务里读最新的记录、接在末尾），不管现在打开的是哪个会话、RP 那边在干什么。
//   - 写回的规矩：一个字没收到（出错 / 马上停止）或回复切完是空的 → 什么都不写，用户的气泡留着，可以空发送或重新生成；
//     收到了内容（正常结束、中途停止、流到一半出错）→ 收到的全部留下（同 RP「停止时留下收到的部分」）。
//     自动请求例外（2026-12-08）：出错（含总超时）就什么都不写——自动请求失败在界面上什么都不出现。
//   - 重新生成（2026-11-29 改的）：发请求之前【不删】旧的一批，只记下它们的 id；拼提示时从历史里去掉；
//     按上一条的规矩真要写回时，在同一次写里删掉旧的、接上新的（phone-store.js appendReply 的 replaceIds）。什么都不写的情况下旧回复和收藏原样都在。
// 用户量：generate 带 usageLog: false，手机的请求不顶掉「拼装」页「上次请求」那一行（那是 RP 的）。
// 发图片（2026-11-29，types.js「发图片」）：phonePromptFor 按「通道能不能看图」（phone-photo.js canSeeImages）把还没被回过的图（phone-queue.js freshUserMessages 里的图片气泡）读出来放进 args.images；
//   不能看图 → 不读、不发，notes 里一句提示；带了图却失败 → 错误后面补一句「这个模型可能不能看图」，不自动重发不带图的。报错文字里的 base64 一律换掉（scrubImageData）。
// 角色搜图 / 发网址（2026-11-29，types.js「角色搜图」「发网址」；开关是聊天预设的 webImage / webPage，默认开）：
//   发网址：phonePromptFor 认出这一批还没被回过的用户气泡里的网址（args.webPages 先是占位）；phoneReply 在发请求【之前】抓（fetchWebPages，带缓存），
//     抓到的正文只附在这一次请求的最后一条用户消息后面；抓不到的把【原因】（HTTP 状态码 / 超时 / 内容是空的 / 要登录）附给模型，请求照发；界面上不出任何提示（2026-11-29 用户定的）。
//   角色搜图：splitReply 认出 [图片:关键词] 行（带 webq），回复结束后【搜一次】（searchWebImage，最多几张见 WEB_IMAGE_MAX_PER_REPLY），
//     结果写进气泡的 webimg（只有关键词和地址，不下载、不存图）；搜不到的 webimg 只有关键词。
// 主动消息 / 约定（2026-11-29，types.js「主动消息、约定」）：
//   - 自动请求（opts.auto，只有 phone-auto.js 的调度会传）走的就是这一条路：同一套拼提示、同一个模型、同一套 key 规矩，没有另写的发请求代码。
//     和平时的区别：不抓网页、不带图（那两样只认用户刚发的一批）；最后那条 system 的末尾多一段说明（auto.note）；回复里的 [不发] 行去掉，
//     只剩它 = 不写任何东西；写回的气泡带 auto: true、时间用 auto.at（事务里再夹一次，见 phone-store.js appendReply）。
//   - 日历（2026-11-30，types.js「Calendar」；原来的「约定」）：总开关和这个好友的开关都开着时（phone-auto.js appointOn），平时的请求也在系统提示里拼固定的规则（CALENDAR_RULE）、
//     末尾一定带「现在是……」；回复里的 [约定:…] 行 splitReply 不管开关一律去掉不显示，开着时认得出的和气泡在同一个事务里存进日历（appendReply 的 calendarMarks）。
//     2026-12-15 改：会话的聊天预设关了「跟随现实时间」（timeHint false）时，约定当关着算（不拼规则、标记不存），「现在是……」和日程也不带（types.js「补记：跟随现实时间」）。
//     平时的请求（不管开关）末尾带这个好友的日程（calendarPromptNote：接下来的事、已经到点还没提过的事）；一个事项都没有 = 不带，请求逐字节不变。
// 头像（2026-11-29，types.js「头像」）：
//   - 请求里拼换头像的规则（avatarRule；2026-11-30 起自动请求也拼，好让前缀和平时一致、命中提示缓存）；回复里单独占一行的换头像标记 splitReply 一律去掉不显示，
//     平时的请求里第一个认得出的由这里执行（resolveAvatar），结果和气泡在同一次写里换上（appendReply 的 avatar）。自动请求（主动消息 / 日历 / 朋友圈）【不执行】标记。
//   - 自动请求有总超时（AUTO_TIMEOUT_MS，2026-11-30），到点 abort、当失败；用户亲手发的没有。
//   - 角色聊天头像的描述进「关于角色」那段；用户头像的描述进「关于我」那段（phone-data.js phonePersona）；
//     用户换了头像后，每个好友的下一次请求末尾带一句提醒（avatarNoteDue），写回时记 avatarSeen，只带这一次。
//   - describeMyAvatar：用户换头像那一刻的「看头像写描述」请求——本模块里除 phoneReply 以外唯一发请求的地方，规矩见那个函数。
// 朋友圈（2026-11-29，types.js「朋友圈」）：phonePromptFor 把这个角色能看见的朋友圈动态（moments-store.js momentEventsFor）放进 args.momentEvents，
//   和聊天气泡按时间并进历史；没有动态 = 不放，请求和以前逐字节一致。朋友圈自己的请求在 moments-gen.js（同一个 phonePromptFor、同一个 phoneGen 忙碌标记）。
//   聊天里让角色去点赞 / 评论（2026-12-03）：回复里的 [朋友圈点赞:编号] / [朋友圈评论:编号:内容] 在平时的请求和重新生成里、气泡写完后执行（moments-store.js applyChatMoments）。

import { store } from '../../store.js';
import { cardKey, chatKey } from '../../migrate.js';
import { cleanRpChat, rpMemoryTexts, linkedMemoryNote } from '../../phone-link.js';
import { generate } from '../../llm.js';
import { effectiveWiSettings } from '../../worldinfo.js';
import { entriesForCard } from '../../books.js';
import { buildPhonePrompt, fixedRules } from '../../phone-prompt.js';
import { splitReply } from '../../phone-reply.js';
import { attachQuotes } from '../../phone-quote.js';
import { cleanKinCard, kinPayNote } from '../../phone-transfer.js';
import { normalizePat, patReplyNote } from '../../phone-pat.js';
import { isGroupChat, isPrivateChat, isAlterChat } from '../../phone-kind.js';
import { alterSettings } from '../../alter-data.js';   // Alter（2027-01-02）
import { alterPromptArgs, alterRules } from '../../alter-prompt.js';
import { ensureAlterSample } from './alter/alter-store.js';   // 循环依赖：只在函数体里调用
import { memberLabels, groupPromptName, worldItems, selectedWorldEntries, groupEvents, groupMaxBubbles, unnamedGroupLabels, memberSpans, cleanGroupName, normalizeNotice, noticeText, memberChangeNote, memberPingNote, formerMembers } from '../../phone-group.js';
import { phoneTimeText } from '../../phone-auto.js';
import { anonRound, anonRule, anonSpeakers, anonUserLabels, ANON_ME } from '../../phone-anon.js';   // 群聊匿名（2026-12-17）
import { guessOf, guessNote, GUESS_PEEK_NOTE } from '../../phone-guess.js';   // 私聊猜猜看（2026-12-17）
import { memorySettings, chatMemoryNote } from '../../phone-memory.js';   // 聊天记忆（2026-12-20）
import { matchBook, bookLookNote } from '../../phone-booklook.js';   // 查书（2026-12-20）
import { loadIndex as loadBookIndex, getBook } from './reading/reading-store.js';   // 查书读书架 / 全文（循环依赖规矩：只在函数体里调用）
import { chatNotesFor } from './reading/reading-comments-store.js';   // 私聊带书评（同上）
import { uid } from '../dom.js';

/**
 * 猜猜看的「偷看了还没告诉模型」（2026-12-17，用户定的：偷看要让模型知道）：会话 id → 那一局的 mid。只在内存里（刷新就丢，无所谓），不写存储。
 * 聊天室点「偷看」时记（markGuessPeeked）；下一次用户亲手发的请求里带一次 GUESS_PEEK_NOTE，真发出去时删掉（phoneReply）。
 */
const guessPeeks = new Map();
export function markGuessPeeked(sessionId, mid) { if (sessionId && mid) guessPeeks.set(sessionId, mid); }
import { resolvePreset, phonePersona, phoneModelRef, regenerateIds, withoutMessageIds, ruleOn as presetRuleOn, followsRealTime, PHONE_USER_FALLBACK } from '../../phone-data.js';
import { isPhotoMessage, canSeeImages, NO_VISION_NOTE, photoErrorHint, scrubImageData } from '../../phone-photo.js';
import { extractUrls, WEB_IMAGE_MAX_PER_REPLY } from '../../phone-web.js';
import { appointOn, isSkipBubble, autoSettings, autoKindOn } from '../../phone-auto.js';
import { parseCalendarMark, calendarPromptNote } from '../../phone-calendar.js';
import { calMem, ensureCalendarLoaded } from './calendar-store.js';   // 循环依赖：只在函数体里调用
import { searchWebImage, webSourcesNow } from './web-image.js';
import { avatarNoteDue, avatarChangedNote, pickAvatarAction, recentUserPhoto, avatarDescMessages, AVATAR_DESC_PARAMS, descFromReply } from '../../phone-avatar.js';
import { dataUrlToAvatarImage, webHitToAvatarImage } from './avatar-image.js';
import { endpointById, endpointsLoading, endpointsUnavailable, refProblem, modelCtxOf } from '../model-picker.js';
import { fetchWebPages } from './web-page.js';
import { state, persist, ui } from '../state.js';
import { phoneMem, ensurePhoneLoaded, getSession, getImage, sessionLocked, appendReply, phoneWriteBlocked, markAvatarAsked, setAvatarDesc, existingCardIds, setSessionOptions } from './phone-store.js';
import { momentEventsFor, applyChatMoments } from './moments-store.js';   // 循环依赖（moments-store → moments-gen → 这里）：只在函数体里调用
import { createReplyQueue, freshUserMessages } from '../../phone-queue.js';
import { vaultLocked } from '../../vault-state.js';   // 保险箱这次没解锁（纯模块）

/**
 * splitReply 切出来的 [图片:关键词] 气泡（带 webq）：搜图，写成 webimg（{q, thumb, full?, page?, title?}；没搜到 / 出错 / 被停止 / 超出一次回复的上限 = 只有 {q}），并去掉 webq。
 * 最多 WEB_IMAGE_MAX_PER_REPLY 张并行搜；被停止时搜索会马上返回 null，气泡照样保存（显示成「没找到」那句）。原地改 bubbles。
 */
async function resolveWebImages(bubbles, signal) {
    const todo = bubbles.filter(b => b.webq);
    if (!todo.length) return;
    await Promise.all(todo.map(async (b, k) => {
        const q = b.webq;
        // webvia（2026-11-30）：角色在标记里指定的来源，先试它（web-image.js searchPlan）
        const hit = k < WEB_IMAGE_MAX_PER_REPLY ? await searchWebImage(q, { signal, via: b.webvia }) : null;
        b.webimg = hit ? { q, ...hit } : { q };
        delete b.webq;
        delete b.webvia;
    }));
}

/** 手机的忙碌标记（和 RP 的 ui.busy 分开）。sessionId：正在给哪个会话回；abort：停止用 */
export const phoneGen = { busy: false, sessionId: null, abort: null, discard: false };
export const isPhoneBusy = () => phoneGen.busy;

/**
 * 用户发送的排队（2026-12-03，docs/NOTES.md「手机：发送排队」）：手机正忙时用户在某个会话点发送，气泡照常写进去，回复请求排进这里（会话 id，每个会话最多一项，先进先出，只在内存里）。
 * 发队列的是 chat-room.js（pumpQueue）；放在这里是为了让自动请求（phone-auto.js 的 gate、朋友圈的回应、成员变动后的接话、头像描述）不 import 聊天画面也能看到「有人在排队」= 当成忙：
 * 排着的优先于自动请求。
 */
export const replyQueue = createReplyQueue();
export const phoneQueued = () => replyQueue.size() > 0;

/**
 * 「手机的一次请求结束了」的通知（2026-12-03）：phoneReply 和朋友圈的 momentsRequest 在 finally 里清掉忙碌标记后调 phoneWentIdle，
 * 订阅者（chat-room.js 的 pumpQueue）在下一个宏任务里收到——让发起那次请求的调用方先把自己的收尾（live = null、失败提示……）做完。
 */
const idleFns = new Set();
export function onPhoneIdle(fn) { idleFns.add(fn); return () => idleFns.delete(fn); }
export function phoneWentIdle() {
    setTimeout(() => { for (const fn of idleFns) { try { fn(); } catch (e) { console.error(e); } } }, 0);
}

// 写入权被别的页面顶走（archive.js 派发，2026-12-02）：正在进行的手机回复 / 朋友圈回应 / 自动请求一并 abort。
// 收到的部分照「停止」处理，但写回会被拒（只读），所以什么都不落盘。只挂 window 事件、不调别的 ui 模块的函数（顶层规矩）
// 排着的发送一并清掉（2026-12-03：被顶走后这一页再也发不出去，排着也没用）
if (typeof window !== 'undefined') window.addEventListener('smalltalk:writer-lost', () => { replyQueue.clear(); try { phoneGen.abort?.abort(); } catch { /* 已经停了 */ } });

/** 停止正在进行的手机回复（已经收到的会留下）。2026-12-03 起界面上没有「停止」按钮了，这个函数留着给内部用 */
export function stopPhoneReply() { phoneGen.abort?.abort(); }

/**
 * 作废正在给这个会话进行的回复（2026-12-03，没有「停止」按钮之后给「清空聊天记录」「删除好友 / 群聊」用）：abort，并且收到的部分【不写】
 * （清空了还把半截回复写进去 = 白清；会话删了写不进去还会冒出失败提示）。不是这个会话在回复 = 什么都不做。返回 true = 真的作废了一次。
 * @param {string} sessionId
 */
export function cancelPhoneReply(sessionId) {
    if (!phoneGen.busy || phoneGen.sessionId !== sessionId || !phoneGen.abort) return false;
    phoneGen.discard = true;
    try { phoneGen.abort.abort(); } catch { /* 已经停了 */ }
    return true;
}

/**
 * 自动请求（主动消息、日历到点、朋友圈三种）的总超时（2026-11-30 复核查出的）：流在中途卡住时，整个手机一直「正在给别的好友回复」、没有停止键，
 * 只能刷新；自动检查的 running 也一直不清。到点就 abort，当失败处理（不重试；各自「先落盘再花钱」的规则不变，所以不会因此再发一次）。
 * 用户亲手发的请求不加这个（以前它们有停止键；2026-12-03 起界面上没有停止了，卡住时只能刷新 / 清空 / 删除会话——这一条没改，见 docs/NOTES.md 排队那节）。autoLimits.timeoutMs 是给测试改短用的。
 */
export const AUTO_TIMEOUT_MS = 3 * 60 * 1000;
export const autoLimits = { timeoutMs: AUTO_TIMEOUT_MS };
export const AUTO_TIMEOUT_ERROR = '自动请求超过 3 分钟没完成，停了（不重试）';

/**
 * 给一个自动请求的 AbortController 挂上总超时。返回 {disarm, timedOut()}：请求结束（finally）一定要 disarm。
 * @param {AbortController} ctl
 */
export function armAutoTimeout(ctl) {
    let fired = false;
    const t = setTimeout(() => { fired = true; try { ctl.abort(); } catch { /* 已经结束 */ } }, autoLimits.timeoutMs);
    return { disarm: () => clearTimeout(t), timedOut: () => fired };
}

// ───────────────────────────── 「手机现在能不能发自动请求」和「占住手机」（2026-12-07 收成一份） ─────────────────────────────
// 以前 phone-auto.js（baseGate / gate）、memberChangeBlocked、moments-gen.js（回应清单的等待 + momentsRequest）、头像描述各写一遍，条件不完全一样。
// 现在都调下面两个；各处只是选项不同（属于「自动消息」的哪一种 kind、有没有额外条件）。用户亲手发的 phoneReply 不走 phoneAutoBlocked
// （它只查写入闸和手机自己的忙碌标记：RP 正在生成时手机照样能发，是用户定的）。

/** 总开关关着时 phoneAutoBlocked 给的原因（日志 / 测试看；测试按「总开关」三个字认） */
export const AUTO_MASTER_OFF = '自动消息的总开关关着';

/**
 * 自动请求失败时记的那一行（2026-12-08，用户定的「自动请求失败界面上什么都不出现」）：只进 console，报错文字最多前 200 字。
 * 报错文字来自 llm.js / 服务端，本来就不带 key（它们各自抹过）；这里不带提示内容。
 */
export function logAutoFail(what, error) {
    const t = String(error ?? '').replace(/\s+/g, ' ').trim();
    console.warn(`[自动请求] ${what}没成（不重试、界面上不提示）：${t.length > 200 ? `${t.slice(0, 200)}…` : t}`);
}

/** 有没有「忙」：手机正在回复 / 有用户消息在排队 / RP 正在生成 / RP 正在切换存档。不忙 = null。这几样都是「等一会儿就好」的 */
export function phoneBusyReason() {
    return (phoneGen.busy ? '手机正在回复' : null)
        ?? (phoneQueued() ? '有用户发的消息在排队' : null)   // 排着的优先（2026-12-03）
        ?? (ui.busy ? 'RP 正在生成' : null)
        ?? (ui.switching ? 'RP 正在切换存档' : null);
}

/**
 * 现在能不能发一个【自动】请求（主动消息、日历到点、朋友圈、成员变动后的接话、头像描述）：能 = null，否则是原因（只给日志 / 测试看）。
 * 顺序固定：写入闸（只读 / 停止保存 / 正在恢复）→ 忙（phoneBusyReason）→ [kind] 自动消息的开关 → [extra] 调用方的额外条件 → 手机用的模型。
 * @param {{kind?: 'proactive'|'calendar'|'moments'|null, extra?: () => (string|null)}} [o]
 *   kind（2026-12-08）：这条路径属于「自动消息」的哪一种——Me →「聊天设置」最上面的总开关（PhoneRecord.auto.off）+ 下面三个勾选（auto.proactive / calendar / moments）
 *     只管这三种：主动消息传 'proactive'、日历到点传 'calendar'、刷朋友圈的每日轮传 'moments'。
 *     不受它们管的传 null（默认）：头像描述、群成员变动后的接话（都是用户自己换头像 / 拉人直接引起的）、用户发帖 / 评论后好友的回应（归「让好友回应」）；
 *   extra：额外条件（在查模型之前），返回原因或 null。
 *   session（2026-12-15）：要发给哪个会话（会话本身或会话目录里的条目，只看 presetId）。给了就再查这个会话自己挡不挡这一种（sessionAutoBlocked：
 *     预设不跟随现实时间时，主动消息 / 日历到点不发）。不给 = 只查全局的条件（调度在挑人之前先这样查一遍「整次检查能不能开始」）。
 */
export function phoneAutoBlocked({ kind = null, extra = null, session = null } = {}) {
    return phoneWriteBlocked()
        ?? phoneBusyReason()
        ?? (kind ? autoKindBlocked(kind) : null)
        ?? (kind && session ? sessionAutoBlocked(kind, session) : null)
        ?? (extra ? extra() : null)
        ?? phoneModelProblem();
}

/** 会话的聊天预设不跟随现实时间时，sessionAutoBlocked 给的原因（日志 / 测试看） */
export const AUTO_TIME_OFF = '这个会话的聊天预设不跟随现实时间';
/** 跟着现实时间走的两种自动请求：主动消息（「隔了 4 小时没说话」）、日历到点（「到 8 点了」）——没有现实时间，它们就没有触发的理由 */
const TIME_KINDS = new Set(['proactive', 'calendar']);

/**
 * 这一种自动请求对【这个会话】挡不挡：挡 = 原因，不挡 = null（2026-12-15，types.js「补记：跟随现实时间」）。
 * 现在只有一条：会话实际用的聊天预设关了「跟随现实时间」（timeHint false，phone-data.js followsRealTime）→ 主动消息、日历到点都不发。
 * 朋友圈（'moments'，另一个应用，照现实的每天一轮走）、头像描述、拉人后接话（kind 为 null）都不归它管。
 * 调度（ui/phone/phone-auto.js）在【挑人之前】用它把这样的会话筛掉——所以不会为它们记次数、推「已处理到」、写任何东西；
 * phoneReply 在占手机之前再经 phoneAutoBlocked({session}) 查一次（只会更保守）。新的「会话级」不发理由也加在这里，别在各条路径上各写一份。
 * @param {string} kind
 * @param {{presetId?: string}|null} session
 */
export function sessionAutoBlocked(kind, session) {
    if (!TIME_KINDS.has(kind) || !session) return null;
    return followsRealTime(phoneMem.record, session) ? null : AUTO_TIME_OFF;
}

/** 这一种自动请求被开关挡住的原因（总开关优先说）；允许 = null */
function autoKindBlocked(kind) {
    if (!autoSettings(phoneMem.record).on) return AUTO_MASTER_OFF;
    return autoKindOn(phoneMem.record, kind) ? null : `「${AUTO_KIND_LABEL[kind] ?? kind}」没勾`;
}
const AUTO_KIND_LABEL = { proactive: '主动消息', calendar: '日历到点', moments: '刷朋友圈' };

/**
 * 占住手机（整个手机同一时间只有一个请求）：设 phoneGen 的忙碌标记 / 会话 id / AbortController，按需挂总超时。
 * 调用方必须在 finally 里调 release()（清标记、disarm、通知排着的发送接上 phoneWentIdle）。占之前自己先查好能不能发，查和占之间不能有 await。
 * @param {{sessionId?: string|null, timeout?: boolean}} [o]   timeout：挂 AUTO_TIMEOUT_MS 总超时（自动请求都要；用户亲手发的不挂）
 * @returns {{signal: AbortSignal, timedOut: () => boolean, release: () => void}}
 */
export function claimPhone({ sessionId = null, timeout = true } = {}) {
    phoneGen.busy = true;
    phoneGen.sessionId = sessionId;
    phoneGen.abort = new AbortController();
    phoneGen.discard = false;
    const timer = timeout ? armAutoTimeout(phoneGen.abort) : null;
    const signal = phoneGen.abort.signal;
    let released = false;
    return {
        signal,
        timedOut: () => !!timer?.timedOut(),
        release() {
            if (released) return;
            released = true;
            timer?.disarm();
            phoneGen.busy = false;
            phoneGen.sessionId = null;
            phoneGen.abort = null;
            phoneGen.discard = false;
            phoneWentIdle();   // 排着的发送轮到下一个（chat-room.js pumpQueue）
        },
    };
}

/**
 * 一个会话这次生成要用的全部东西（BuildPhonePrompt 的参数）+ 用哪个模型。也给以后「看看发了什么」的调试界面用。
 * 卡：是当前 RP 卡就用内存里的（可能有还没保存的改动），否则读存储。世界书：和 RP 通的，按这张卡现在生效的现算（books.js entriesForCard）。
 * 图片（2026-11-29）：通道能看图（canSeeImages）时，把还没被回过的图片气泡（phone-queue.js freshUserMessages 筛出来的）的图读出来放进 args.images（读不到的不放，那个气泡就只是「[图片]」）；
 *   不能看图时不读，notes 里加 NO_VISION_NOTE。photos = 这次本来该带几张（不管能不能看）。
 * 自动请求（auto，2026-11-29）：不认网址、不读图（发网址 / 发图片只认用户刚发的一批）；args.autoNote = auto.note；args.now = auto.now（测试注入的时钟）。
 * 约定功能对这个会话开着（appointOn）：args.appointRule = CALENDAR_RULE（自动请求也拼，2026-11-30）；平时的请求另有 args.forceTime = true、appoint = true（自动请求 appoint = false：标记不存）。
 *   2026-12-15：预设不跟随现实时间（followsRealTime 为假）时约定当关着算（没有 appointRule、appoint = false）。
 * 换头像规则 args.avatarRule：平时、自动都拼（phone-prompt.js fixedRules）。
 * 日历（2026-11-30）：平时的请求 args.calendarNote = 这个好友的日程（有才放）；自动请求不放（因事项触发的那次自己的说明在 auto.note 里）。
 * @param {Object} session
 * @param {{auto?: {note: string, now?: Date}}} [o]
 * @returns {Promise<{args: import('../../types.js').PhonePromptArgs, modelRef: {endpoint: string, model: string}, notes: string[], photos: number, urls: string[], appoint: boolean}>}
 *          notes：给人看的提醒（原来选的聊天预设已删除，改用了默认；这个接口不能看图）
 */
/** 读一张卡：是当前 RP 卡就用内存里的（可能有还没保存的改动），否则读存储；不在 = null。读书评论（reading-comments-run.js）也用 */
export async function readCard(id) {
    if (id === persist.cardId && state.card) return state.card;
    return (await store.get(cardKey(id)).catch(() => null))?.card ?? null;
}

/**
 * 群聊这次要用的成员和世界书（2026-11-30，types.js「群聊」）：
 *   成员 = 现在的 cards 里卡还在的（卡删了的成员不进提示；一个都不剩 = 抛错，界面上这个群本来就是「只能看」）；
 *   labels = 成员和历史里出现过的说话人（含退了群的、卡还在的）的名字（phone-group.js memberLabels：重名加「（2）」）；
 *   世界书 = 成员各自能用到的条目去重后、没被勾掉的（phone-group.js worldItems / selectedWorldEntries）。
 */
async function groupPromptParts(session) {
    const members = [];
    for (const id of session.cards) { const card = await readCard(id); if (card) members.push({ id, card }); }
    if (!members.length) throw new Error('这个群里的角色卡都删了');
    // 退了群的人：说过话的（from）和群通知里提到的（2026-12-03：被移出、没说过话的人在「[群通知] X被移出群聊」那行里也要有名字）
    const exIds = [...new Set([...Object.keys(session.group?.spans ?? {}), ...session.messages.flatMap(m => [m.from, ...(normalizeNotice(m.notice)?.cards ?? [])])].filter(id => id && !session.cards.includes(id)))];
    const ex = [];
    for (const id of exIds) { const card = await readCard(id); if (card) ex.push({ id, name: card.name }); }
    const labels = memberLabels([...members.map(m => ({ id: m.id, name: m.card.name })), ...ex]);
    const noDesc = new Set(session.group?.noDesc ?? []);
    const group = {
        name: groupPromptName(session, new Map(members.map(m => [m.id, labels.get(m.id)]))),
        realName: session.group?.name ?? '',   // 用户起的群名（没起 = ''，开头那句不写名字）
        members: members.map(m => ({ id: m.id, label: labels.get(m.id), description: m.card.description ?? '', personality: m.card.personality ?? '', scenario: m.card.scenario ?? '', withDesc: !noDesc.has(m.id) })),
        labels,
        ...(session.chatAvatar?.desc ? { avatarDesc: session.chatAvatar.desc } : {}),
    };
    const worldEntries = selectedWorldEntries(worldItems(members, state.books), session.group?.noWi);
    // 「这一批第一行就认不出名字」时归给谁：会话里最近说过话、还是成员的那位（phone-reply.js splitReply 的 lastSpeaker）
    const lastSpeaker = [...session.messages].reverse().find(m => m.role === 'assistant' && m.from && members.some(x => x.id === m.from))?.from ?? null;
    return { group, cards: members.map(m => m.card), worldEntries, lastSpeaker };
}

/**
 * 私聊请求里要并进时间线的群消息（2026-11-30，types.js「群聊」：成员私聊时知道群里聊了什么）：这张卡【在群期间】（群的 group.spans，没有记录 = 现成员从头就在）的那些消息。
 * 被移出的成员也要找得到它在群期间的消息，所以读的是【全部群】（群很少，读会话记录很便宜），再由 groupEvents 按它的在群区间筛。
 * 群的称呼：群名；没起群名 = 固定序号（unnamedGroupLabels，要看全部群的建群顺序，所以这里读全部群）。
 * 没有群 / 读不出来 = []（请求和没有群时逐字节一致；群坏了不能让私聊发不出去）。
 */
async function groupEventsFor(cardId, userName, session = null) {
    try {
        const ids = Object.entries(phoneMem.index.sessions ?? {}).filter(([, e]) => isGroupChat(e)).map(([id]) => id);
        if (!ids.length) return [];
        const groups = (await Promise.all(ids.map(id => getSession(id).catch(() => null)))).filter(g => g && isGroupChat(g));
        const mine = groups.filter(g => memberSpans(g, cardId).length);
        if (!mine.length) return [];
        const all = [...new Set(mine.flatMap(g => [...g.cards, ...g.messages.flatMap(m => [m.from, ...(normalizeNotice(m.notice)?.cards ?? [])]).filter(Boolean)]))];
        const names = new Map();
        for (const id of all) { const c = await readCard(id); if (c?.name) names.set(id, c.name); }
        const suffix = unnamedGroupLabels(groups);
        // 写进这个成员私聊里的「被移出 / 加回群」通知（notice.pv.src = 群里那条的消息 id）：私聊自己已经有一行，群那一份不再重复并进来（2026-12-20）
        const skipNoticeIds = new Set((session?.messages ?? []).flatMap(m => (m.role === 'system' && normalizeNotice(m.notice)?.pv ? [normalizeNotice(m.notice).pv.src] : [])));
        return groupEvents(mine, cardId, { userName, names, skipNoticeIds, groupName: g => cleanGroupName(g.group?.name) || suffix.get(g.id) || '' });
    } catch (e) {
        console.warn('[群聊] 群消息没读出来，这次私聊请求不带', e?.message ?? e);
        return [];
    }
}

/**
 * 关联的 RP 存档的记忆（2026-12-09，phone-link.js；只在私聊上）：那个存档里已有的摘要按时间顺序拼成一段（linkedMemoryNote，超长丢最老的）。
 * 不发任何请求、不新做摘要；只读，绝不写 RP 的存档：当前开着的存档用内存里的 state.chat（可能有还没落盘的新内容），别的存档从存储读上次落盘的内容。
 * 只在真要发请求 / 打开「拼装」时调（phonePromptFor），画界面时不读。
 * 返回 {note, dead}：note = '' 表示不带（没关联 / 没有摘要 / 读不出来）；dead = 记的存档确实不在了（目录里没有、记录读出来是空的）——当作没关联，调用方顺手清掉字段。
 * 读存储出错（不是「不在」）不算 dead：不能因为一次读失败就把用户的关联清掉。
 */
export async function linkedMemoryFor(session) {
    const chatId = cleanRpChat(session?.rpChat);
    if (!chatId || !isPrivateChat(session)) return { note: '', dead: false };
    const cardId = session.cards[0];
    let messages = null;
    if (cardId === persist.cardId && chatId === persist.chatId && !persist.draft && Array.isArray(state.chat)) messages = state.chat;
    else {
        let rec;
        try { rec = await store.get(chatKey(cardId, chatId)); } catch (e) { console.warn('[关联存档] 读存档失败，这次不带 RP 记忆', e?.message ?? e); return { note: '', dead: false }; }
        if (!rec || !Array.isArray(rec.messages)) return { note: '', dead: true };
        messages = rec.messages;
    }
    return { note: linkedMemoryNote(rpMemoryTexts(messages)), dead: false };
}

/**
 * 聊天记忆整理请求（ui/phone/phone-memory-run.js）要的称呼：和聊天请求同一套（phonePersona 的「我」、群里 memberLabels 的成员名字），
 * 所以整理时的转写和发给聊天模型的历史里名字一样。只读，不发请求。卡删光了的会话抛错（调用方当这次不整理）。
 * @returns {Promise<{userName: string, charName: string, labels: Map<string, string>|null, groupName: string|null}>}
 *   groupName：群 = 用户起的群名（没起 = ''），私聊 = null
 */
export async function memorySpeakers(session) {
    // Alter（2027-01-02）：条目以后是以「你记得的事」发给它的，所以它自己写「你」、用户写「对方」（和它请求里的称呼一样）
    if (isAlterChat(session)) return { userName: PHONE_USER_FALLBACK, charName: '你', labels: null, groupName: null };
    const persona = phonePersona(phoneMem.record?.profile, session.intro, { myName: session.myName });
    const userName = persona.name || 'User';
    if (isGroupChat(session)) {
        const gp = await groupPromptParts(session);
        return { userName, charName: gp.group.members.map(m => m.label).join('、'), labels: gp.group.labels, groupName: gp.group.realName ?? '' };
    }
    const card = await readCard(session.cards[0]);
    if (!card) throw new Error('这个会话用到的角色卡已经删了');
    return { userName, charName: card.name || 'Assistant', labels: null, groupName: null };
}

/**
 * 这次要给模型看的图（通道能看图时）：还没被回过的图片气泡、用户揭晓时答案卡片上的图。读出来放进 args.images；不能看图 = 不读，notes 里说一句。
 * 返回这次本来该带几张（不管能不能看）
 */
async function attachFreshImages(args, freshMsgs, modelRef, notes) {
    const fresh = new Set(freshMsgs.filter(isPhotoMessage).map(m => m.image));
    // 猜猜看：用户揭晓时答案卡片上的图（还没被回过的那一次）照图片气泡的规矩读出来给模型看一次（2026-12-17）
    for (const m of freshMsgs) if (m.guess?.kind === 'end' && typeof m.guess.img === 'string' && m.guess.img) fresh.add(m.guess.img);
    if (fresh.size) {
        if (!canSeeImages(modelRef?.endpoint)) notes.push(NO_VISION_NOTE);
        else {
            const images = new Map();
            for (const id of fresh) { const img = await getImage(id).catch(() => null); if (img) images.set(id, img.dataUrl); }
            if (images.size) args.images = images;
        }
    }
    return fresh.size;
}

/** 书架上至少有一本书吗（「查书」规则教不教）。读不出来 = 没有 */
const hasBooks = async () => (await loadBookIndex().catch(() => null))?.books?.length > 0;

/**
 * Alter 的会话这次要用的全部东西（2027-01-02，types.js「补记：Alter」；拼法在 alter-prompt.js），形状同 phonePromptFor。
 * 条数、上限、温度这些数字用私聊默认的那套聊天预设；没有的东西（卡、世界书、个人资料、朋友圈、群消息、日程、听歌、书评）一样都不查。
 */
async function alterPromptFor(session, bookNote) {
    const record = phoneMem.record, notes = [];
    const pr = resolvePreset(record, session.presetId, false);
    const rules = alterRules(record?.rules);
    const on = id => presetRuleOn({ rules }, id);
    const freshMsgs = freshUserMessages(session.messages);
    const urls = on('webPage') ? extractUrls(freshMsgs.filter(m => typeof m.content === 'string').map(m => m.content)) : [];
    const args = {
        ...alterPromptArgs({ session, preset: pr.preset, blocks: alterSettings(record).blocks, sample: await ensureAlterSample() }),
        webImage: on('webImage'), webPages: urls.map(url => ({ url, pending: true })), stickers: on('sticker') ? (record?.stickers ?? []) : [],
        seed: `phone:${session.id}`, now: new Date(),
    };
    if (args.webImage) args.webSources = await webSourcesNow();
    Object.assign(args, fixedRules({ appoint: false, webImage: args.webImage, rules, books: await hasBooks(), alter: true }));
    const gm = guessOf(session);
    if (gm?.by === 'char' && session.messages.some(m => m.id === gm.mid)) {
        args.guessNote = guessNote(gm.answer);
        if (guessPeeks.get(session.id) === gm.mid) args.guessPeekNote = GUESS_PEEK_NOTE;
    }
    if (bookNote) args.bookNote = bookNote;
    if (memorySettings(record).on && session.mem?.items?.length) {
        const note = chatMemoryNote(session.mem.items, { withDate: followsRealTime(record, session) });
        if (note) args.chatMemory = note;
    }
    const modelRef = phoneModelRef(record, state.chatModel);
    const mctx = modelCtxOf(modelRef);
    if (mctx) args.modelCtx = mctx;
    const photos = await attachFreshImages(args, freshMsgs, modelRef, notes);
    return { args, modelRef, notes, photos, urls, appoint: false, avatarNoteAt: 0, lastSpeaker: null, rules, presetId: pr.id, kinSkip: false, patSkip: false, anon: null };
}

export async function phonePromptFor(session, { auto = null, bookNote = null } = {}) {
    await ensurePhoneLoaded();
    if (isAlterChat(session)) return alterPromptFor(session, bookNote);
    const isGroup = isGroupChat(session);
    const cardId = session.cards[0];
    const gp = isGroup ? await groupPromptParts(session) : null;
    const card = gp ? gp.cards[0] : await readCard(cardId);
    if (!card) throw new Error('这个会话用到的角色卡已经删了');
    const notes = [];
    // 「我」：手机里的个人资料（网名、个性签名）+ 这个会话的好友验证消息（intro）；没填网名 = 「对方」。
    // 2026-11-29 用户定的：手机和 RP 的人设分开，RP 人设的名字和描述都不读（phone-data.js phonePersona）
    const persona = phonePersona(phoneMem.record?.profile, session.intro, { myName: session.myName });
    // 预设（2026-12-05 预设库）：这个会话的 presetId → 私聊默认 / 群聊默认（2026-12-30 起分开）→ 'default'（phone-data.js resolvePreset）。平时 / 自动请求都走这里，拿到的是同一套。
    // 指向的预设不在了 = 当作没写（跟默认），不提示
    const pr = resolvePreset(phoneMem.record, session.presetId, isGroupChat(session));
    // 「规则」一节的九个开关（2026-12-05 起是 PhoneRecord.rules，全局，不跟着预设变）：这一刻的一份，执行隐藏标记时也按它（runPhoneReply）
    const rules = phoneMem.record?.rules ?? null;
    const on = id => presetRuleOn({ rules }, id);
    // 发网址：开关开着才认。网址先当占位放进 args.webPages（「拼装」直接用，显示成「这次会抓取」）；真的抓在 phoneReply 里，抓完把它换成结果
    // 「还没被回过」按 phone-queue.js freshUserMessages 判断（2026-12-03：回复中也能发，在途请求没看到的消息记在回复的 unseen 上，仍算新的）
    const freshMsgs = auto ? [] : freshUserMessages(session.messages);
    const urls = auto || !on('webPage') ? [] : extractUrls(freshMsgs.filter(m => typeof m.content === 'string').map(m => m.content));
    const args = {
        webImage: on('webImage'), webPages: urls.map(url => ({ url, pending: true })),
        preset: pr.preset, cards: gp ? gp.cards : [card], persona, messages: session.messages,
        worldEntries: gp ? gp.worldEntries : entriesForCard(card, cardId, state.books),
        ...(gp ? { group: gp.group } : {}),
        stickers: on('sticker') ? (phoneMem.record?.stickers ?? []) : [],
        wi: effectiveWiSettings(state.wi), globalVariables: state.variables.global ?? {},
        seed: `phone:${session.id}`, now: auto?.now instanceof Date ? auto.now : new Date(),
    };
    // 搜图的来源（2026-11-30）：规则里列出这一次能用的来源（必应、维基 + 用户加的、开着的接口的名字和「擅长什么」），切气泡时按同一份认 [图片@来源:…]
    if (args.webImage) args.webSources = await webSourcesNow();
    // 约定（日历）：开着时拼固定的规则（位置固定，见 phone-prompt.js），平时的请求末尾一定带时间（角色要靠它算日期）。关着时都没有，请求和以前逐字节一致
    // 2026-11-30（复核查出的花钱问题）：规则【自动请求也照拼】（phone-prompt.js fixedRules），让第一条 system 和这个会话平时的请求逐字节一致、命中提示缓存。
    // 但自动请求（主动消息判断、日历到点、朋友圈）里【回复里的约定标记一律不存】（appoint = false；2026-11-29 复核：约定触发的那次若还能写新约定，
    // 模型每次都给自己续一条，约定触发的请求又不计每日次数——每次检查都会花钱）。自动请求里都不产生新约定
    // 「规则」一节的开关（PhoneRecord.rules）：关掉的规则不拼，对应的隐藏标记也不执行（见 runPhoneReply 里各标记）。「记日程」关着 = 不拼约定规则、不存约定标记（日历本身照常）
    // 跟随现实时间（2026-12-15，预设的 timeHint）关着：没有「现在」，角色算不出约好的日子，所以【不教】约定规则；回复里万一写了 [约定:…]
    // 就照「记日程」规则开关关着时的现成处理走（appoint = false：splitReply 照旧把那一行去掉不显示，不存进日历）。平时 / 自动请求一致，前缀照旧相同
    const followsTime = followsRealTime(phoneMem.record, session);
    const ruleOn = appointOn(phoneMem.record, session) && on('appoint') && followsTime;
    const appoint = !auto && ruleOn;
    // 查书（2026-12-20）：书架上至少有一本书才教（fixedRules 的 books）。平时 / 自动请求都按这同一份书架算（loadIndex 有缓存、读不出来当空书架，不抛），前缀照旧一致
    const books = await hasBooks();
    Object.assign(args, fixedRules({ appoint: ruleOn, webImage: args.webImage, group: isGroup, rules, books }));   // appointRule（开着才有）+ avatarRule（群里是换群头像的那一版）
    // 群聊匿名（2026-12-17，phone-anon.js）：这个群开着匿名 = 第一条 system 的固定规则最后多一条匿名规则（对照表 + 不许自报 / 点破 + 用代号开头）。
    // 平时 / 自动请求一致（前缀照旧相同）；没开匿名 = 不放这个参数，请求逐字节不变。仍是一次请求演全群（用户定的做法一）
    const anon = gp ? anonRound(session) : null;
    if (anon) args.anonRule = anonRule(anon, gp.group.members);
    // 猜猜看（2026-12-17，phone-guess.js）：【角色出题】的局进行中 → 最后一条 system 悄悄带一句谜底提醒（平时 / 自动请求都带；第一条 system 和历史不动）。
    // 用户出题的局绝不带（谜底只在会话的 guess 上，别处都读不到）；没有局 = 不放，请求逐字节不变
    const gm = !isGroup ? guessOf(session) : null;
    // 重新生成时传进来的会话已经去掉了要被换掉的那批：开始卡片就在那批里（这一局是被换掉的那条回复开的）= 当没有局
    if (gm?.by === 'char' && session.messages.some(m => m.id === gm.mid)) {
        args.guessNote = guessNote(gm.answer);
        // 用户偷看过（markGuessPeeked，只在内存里）：亲手发的请求带一次「对方刚才偷看了一个字」；消耗在 phoneReply 真发出去时（预览不消耗），自动请求不带
        if (!auto && guessPeeks.get(session.id) === gm.mid) args.guessPeekNote = GUESS_PEEK_NOTE;
    }
    if (appoint) args.forceTime = true;   // 只动最后那条 system；自动请求的说明里自己带时间
    if (!auto) {
        try { await ensureCalendarLoaded(); } catch { /* 日历读不出来：当没有日程 */ }
        const note = calendarPromptNote(calMem.record?.events ?? [], session, args.now);
        if (note) args.calendarNote = note;
    }
    if (auto?.note) args.autoNote = auto.note;
    // 查书之后再问的那一次（2026-12-20，phoneReply 的第 1 轮给 bookNote）：查到的说明放在整个提示的最末尾（buildPhonePrompt args.bookNote），不进存储的历史
    if (!auto && typeof bookNote === 'string' && bookNote) args.bookNote = bookNote;
    // Reading 带的前文（2026-12-20）：只在用户亲手发 / 重说那条消息的请求里给模型看一次；自动请求（主动消息、日历、接话、ping）里一律不带
    if (auto) args.skipBookCtx = true;
    // 群里加人 / 移人之后让成员接话（2026-12-03，auto.kind 'member'，auto.notice = 那条通知 {kind, cards}）：说明里的名字用提示里的称呼现拼
    if (auto?.kind === 'member' && gp && auto.notice) {
        const nt = normalizeNotice(auto.notice);
        // 群的预设不跟随现实时间（2026-12-15）：说明里不写「现在是…」（这次接话照发，它和时间无关）
        if (nt) args.autoNote = memberChangeNote(noticeText(nt.kind, nt.cards.map(id => gp.group.labels.get(id) || '一位成员')), followsTime ? phoneTimeText(args.now) : '', nt.kind === 'join');
    }
    // 被移出 / 加回群的人，要不要立刻私聊用户（2026-12-20，auto.kind 'ping'，auto.notice = {kind, groupName}；私聊上）：说明只在最末尾，前缀不动；这里保留 [不发]
    if (auto?.kind === 'ping' && !gp && auto.notice) args.autoNote = memberPingNote(auto.notice.kind, auto.notice.groupName, followsTime ? phoneTimeText(args.now) : '');
    // 头像：角色聊天头像的描述（有才带）；平时的请求拼换头像的规则（自动请求不拼）；用户刚换了头像、这个好友还没被告知过 → 末尾带一句（只这一次）
    // 群的头像描述在 args.group.avatarDesc 里（进开头那段「现在的群头像」），不当「你现在的聊天头像」
    if (!isGroup && session.chatAvatar?.desc) args.charAvatarDesc = session.chatAvatar.desc;
    // 朋友圈动态：它看得见的帖子 / 评论 / 点赞，每件事一行，并进历史（看不见的一条都不带）。群不是朋友圈里的角色，不带
    if (!isGroup) {
        const events = await momentEventsFor(cardId, persona.name);
        if (events.length) args.momentEvents = events;
        // 群消息（2026-11-30）：它所在的群里聊了什么，并进私聊的时间线（和私聊自己的气泡分开计数）；没有群 = 不放，请求逐字节不变
        // 「群聊记忆」关了（session.groupMem === false）= 不带
        if (session.groupMem !== false) {
            const gev = await groupEventsFor(cardId, persona.name, session);
            if (gev.length) args.groupEvents = gev;
        }
    }
    // 用户正在听什么（Music 的 nowPlaying()）：只给用户亲手触发的请求（平时发送 / 重新生成 / 「拼装」），自动请求不带。动态 import 放在函数体里
    // （UI 模块顶层不能调兄弟模块；音乐模块本身没有加载副作用）；取不到就当没在听
    if (!auto) {
        try { const np = (await import('./music/player.js')).nowPlaying(); if (np) args.nowPlaying = np; } catch { /* 当没在听 */ }
    }
    // 读书评论（2026-12-29，types.js「补记：读书评论」）：这个私聊勾了哪几本书 → 带上这个角色自己在那几本书里写的总书评和全部段评，加上用户在划线上写的备注。
    // 规矩同听歌那句：只给用户亲手触发的请求，放在最后一条 system 里；没勾 / 没东西可带 / 读不出来 = 不放，请求逐字节不变
    if (!auto && !isGroup && session.bookNotes?.length) {
        try { const t = await chatNotesFor(session); if (t) args.bookReviews = t; } catch (e) { console.warn('[书评] 没读出来，这次不带', e?.message ?? e); }
    }
    // 亲属卡（2026-12-09，phone-transfer.js）：
    //   （payBy 2026-12-12 起不进任何提示：收款方不知道是谁的卡，见 phone-transfer.js「亲属卡支付对两头都是遮住的」）
    //   kinBound：私聊、角色把亲属卡绑给了用户、转账规则开着 → 最后一条 system 提一句（状态会变，不放第一条 system）
    //   kinNote：私聊、会话最后一条是扣款通知（用户刚用这个角色的卡付了钱，排队给它发的这一次）→ 最后一条 system 里说明，并允许只回 [不发]（kinSkip）
    let kinSkip = false, patSkip = false;
    {
        if (!isGroup && on('transfer') && cleanKinCard(session.kinCard)) args.kinBound = true;
        const last = session.messages[session.messages.length - 1];
        if (!isGroup && !auto && last?.role === 'system' && last.kinpay === true) {
            const withUser = freshMsgs.length > 0;
            args.kinNote = kinPayNote(withUser);
            kinSkip = !withUser;
        }
        // 拍一拍（2026-12-12，用户定的：拍一拍像发了一条消息，对方会收到、可以回应）：会话最后一条是用户拍了拍谁的通知（亲手发的这一次，不是自动请求）
        // → 最后一条 system 里说明一句（patReplyNote），没有别的新消息时允许只回 [不发]（patSkip，同扣款通知那次）。第一条 system 和历史不动（提示缓存）
        if (!auto && last?.role === 'system') {
            const pt = normalizePat(last.pat);
            if (pt && pt.from === 'me') {
                const withUser = freshMsgs.length > 0;
                // 匿名期间拍的（通知上带 anonNames）：说明里被拍的人也写代号
                args.patNote = patReplyNote({ group: isGroup, withUser, target: isGroup ? (last.anonNames?.[pt.to] || gp.group.labels.get(pt.to) || '') : '' });
                if (!withUser) patSkip = true;
            }
        }
    }
    // 关联的 RP 存档（2026-12-09，phone-link.js）：平时 / 自动请求都带，放在最后一条 system（buildPhonePrompt args.rpMemory）。
    // 记的存档不在了 = 当作没关联，顺手把字段清掉（写不成就算了，下次再清；不在这里等它）
    if (!isGroup && session.rpChat) {
        const lm = await linkedMemoryFor(session);
        if (lm.note) args.rpMemory = lm.note;
        if (lm.dead && !phoneWriteBlocked()) setSessionOptions(session.id, { rpChat: null }).catch(e => console.warn('[关联存档] 清掉失效的关联没成', e?.message ?? e));
    }
    // 聊天记忆（2026-12-20，phone-memory.js，types.js「补记：手机聊天记忆」）：开关开着、这个会话有条目 → 最后一条 system 里关联存档的记忆后面带「你记得的事：」。
    // 私聊群聊一样；平时 / 自动请求（主动消息、日历、接话、ping）都带、位置一致；不跟随现实时间的会话不写日期。开关关着 / 没有条目 = 不放，请求逐字节不变
    if (memorySettings(phoneMem.record).on && session.mem?.items?.length) {
        const note = chatMemoryNote(session.mem.items, { withDate: followsTime });
        if (note) args.chatMemory = note;
    }
    const profile = phoneMem.record?.profile ?? null;
    const avatarNoteAt = avatarNoteDue(profile, session);
    if (avatarNoteAt) args.avatarNote = avatarChangedNote(profile.avatarDesc);
    const modelRef = phoneModelRef(phoneMem.record, state.chatModel);
    const mctx = modelCtxOf(modelRef);   // 模型在服务端实际的上下文（有就让 buildPhonePrompt 按 85% 封顶，没有 = 请求不变）
    if (mctx) args.modelCtx = mctx;
    // 自动请求不带图（图只在用户发它的那一次请求里给模型看；自动请求不是那一次）
    const photos = await attachFreshImages(args, freshMsgs, modelRef, notes);
    return { args, modelRef, notes, photos, urls, appoint, avatarNoteAt, lastSpeaker: gp?.lastSpeaker ?? null, rules, presetId: pr.id, kinSkip, patSkip, anon };
}

/**
 * 回复里的换头像标记 → 要写的 avatar（appendReply 的参数）；做不成 = null（什么都不做、不提示）。
 *   photo：这个会话里用户最近发的一张图（最近 30 个气泡内）另存一份；找不到 / 图不在 / 处理不了 = null。
 *   search：「让对方可以发网上的图片」开着才认（pickAvatarAction 已经挡了）；走角色搜图那条路搜一张、下载下来另存一份；搜不到 / 下载不了 = null。描述用关键词。
 *   reset：会话现在有聊天头像才有事做。
 */
async function resolveAvatar(action, session, signal) {
    if (!action) return null;
    if (action.kind === 'reset') return session?.chatAvatar ? { clear: true } : null;
    if (action.kind === 'photo') {
        const id = recentUserPhoto(session?.messages);
        const src = id ? await getImage(id).catch(() => null) : null;
        const img = src ? await dataUrlToAvatarImage(src.dataUrl) : null;
        return img ? { img, ...(action.desc ? { desc: action.desc } : {}) } : null;
    }
    if (action.kind === 'search') {
        const hit = await searchWebImage(action.q, { signal, via: action.via });
        if (signal?.aborted) return null;
        const img = hit ? await webHitToAvatarImage(hit, { signal }) : null;
        return img ? { img, desc: action.q } : null;
    }
    return null;
}

/**
 * 给一个会话生成一批回复。
 * @param {string} sessionId
 * @param {{regenerate?: boolean, markAsRead?: boolean, auto?: {kind: string, note: string, at: number, now?: Date},onNotes?: (notes: string[]) => void, onProgress?: (p: {bubbles: {content: string, sticker?: string}[], pending: string, replaces: string[]}) => void}} [opts]
 *   regenerate：替换最后一批（PHONE_CHOICES.regenerate）——请求成功拿到非空回复时才在写回的同一次里删旧的，失败 / 空回复时旧的原样留着；
 *   markAsRead：会话正开着时传 true（新气泡不算未读）；
 *   onNotes：提示（notes）一算出来、请求发出去【之前】就调一次（2026-11-29：以前要等整次回复结束才看得到，用户以为没提示）；返回值里的 notes 照旧也给；
 *   auto（2026-11-29，只有 phone-auto.js 的调度传）：{kind: 'proactive'|'calendar', note: 末尾说明, at: 气泡想要的时间, now?: 现在（测试注入）}。
 *     见文件头「主动消息 / 约定」；回复只有 [不发] = 什么都不写，返回 {ok: true, added: 0, skipped: true}。
 *   onProgress：流式中每来一段调一次（splitReply partial 的结果），界面据此画「已经写完的气泡 + 正在输入」。
 *     replaces = 这次要替换掉的旧气泡 id（不是重新生成 = []）：流式期间它们【还在会话里】，界面想在流式时把它们藏起来 / 画淡可以按这个认
 *   expectReplace（2026-12-03，排队的重新生成用）：要换掉的那批的 id；和现读的最后一批对不上 = 不发，返回 {stale: true}
 * @returns {Promise<{ok: boolean, added: number, replaced: number, aborted?: boolean, error?: string, skipped?: boolean, stale?: boolean, notes: string[]}>}
 *   ok = false 且 added = 0：什么都没写（被拒 / 出错 / 回复是空的），error 是给人看的原因；replaced：这次替换掉了几个旧气泡（没写 = 0）
 */
export async function phoneReply(sessionId, { regenerate = false, markAsRead = false, auto = null, onProgress, onNotes, expectReplace = null } = {}) {
    const blocked = phoneWriteBlocked();
    if (blocked) return { ok: false, added: 0, replaced: 0, error: blocked, notes: [] };
    // 用户亲手发的请求【故意】只查写入闸和手机自己的忙碌标记、不走 phoneAutoBlocked：RP 生成 / 切存档时手机照样能发（用户定的）。
    if (phoneGen.busy) return { ok: false, added: 0, replaced: 0, error: '手机里正在回复，等这次结束再发', notes: [] };
    // 自动请求（opts.auto：主动消息 / 日历 / 成员变动后的接话）：调用方已经查过 phoneAutoBlocked（phone-auto.js gate / memberChangeBlocked），
    // 但查完到这里之间有 await（落盘计数、读会话），这里紧挨着占手机之前再查一次（2026-12-07，只会更保守：期间 RP 开始生成 / 开关被关 = 这次不发）。
    // 主动消息、日历各查自己那一种的开关（2026-12-08）；接话（'member'）不受「自动消息」的开关管（这个群自己的开关由 memberChangeBlocked 查过）
    // 2026-12-15：顺带查这个会话自己挡不挡（session：会话目录里的条目就够，它带 presetId；预设不跟随现实时间 = 主动消息 / 日历到点不发）
    if (auto) {
        if (isAlterChat(phoneMem.index.sessions?.[sessionId])) return { ok: false, added: 0, replaced: 0, error: 'Alter 不发自动请求', notes: [] };
        const why = phoneAutoBlocked({ kind: auto.kind === 'proactive' || auto.kind === 'calendar' ? auto.kind : null, session: phoneMem.index.sessions?.[sessionId] ?? null });
        if (why) return { ok: false, added: 0, replaced: 0, error: why, notes: [] };
    }
    // 自动请求：总超时（见 AUTO_TIMEOUT_MS）。超时 = abort，下面按「出错」处理（error 换成 AUTO_TIMEOUT_ERROR）；finally 里 release（disarm、清忙碌标记、通知排队）
    const claim = claimPhone({ sessionId, timeout: !!auto });
    const timer = auto ? claim : null;
    let text = '', notes = [], stickers = [], maxBubbles = 5, charName = '';
    // 查书（2026-12-20，phone-booklook.js，types.js「补记：查书」）：一次 phoneReply 最多两轮请求——
    //   第 0 轮照旧；它的回复里有 [查书:书名｜关键词]（只在用户亲手发的 / 重说的请求里认，自动请求不认）→ 先把这一轮的气泡照常写下，
    //   在本机书架上查（lookUpBook），再用同一个会话、同一套提示发第 1 轮，查到的东西放在请求最末尾的说明里（bookNote）。
    //   第 1 轮的回复里再有 [查书] 不执行（只有第 0 轮会走到「再问一次」，见 replyRound 末尾的 round === 0）——每次用户发送最多追加一次请求，不连锁。
    //   两轮写下的气泡用同一个 gen = 同一批回复（↻ 整批换掉、翻页候选按整批记）。手机整段时间都占着（claim 只在最后 release），所以标题一直是「正在输入中…」，
    //   用户这时发的消息照常进排队、自动请求看见忙不发。
    const gen = uid();
    let lookAt = null;   // 第 0 轮认出、要去查的那个标记（{title, keys}）；null = 不再问
    let done = null;     // 第 0 轮写下了几个气泡、换掉了几个（第 1 轮的结果要加上它们）
    // 第 1 轮的返回值加上第 0 轮写下的数（第 0 轮的气泡已经在会话里了：第 1 轮失败也不会把它们弄没，错误照「亲手发的请求失败」的方式提示）
    const fin = r => (done ? { ...r, added: done.added + (r.added ?? 0), replaced: done.replaced + (r.replaced ?? 0) } : r);
    try {
        const why = await sessionLocked(sessionId);
        if (why) return { ok: false, added: 0, replaced: 0, error: why, notes };
        const session = await getSession(sessionId);
        if (!session) return { ok: false, added: 0, replaced: 0, error: '这个会话已经不在了', notes };
        // 重新生成：只记下要换掉的那批，发给模型的历史里去掉它们；真删在写回时（见文件头）
        const replaceIds = regenerate && !auto ? regenerateIds(session) : [];
        // 排队的重新生成（2026-12-03，chat-room.js pumpQueue）：点 ↻ 那一刻的最后一批 = expectReplace。现读的最后一批对不上（期间清空 / 删了 / 插进来新的一批 / 用户发了新的）
        // = 什么都不发、不写，返回 stale（界面上不提示）——绝不换错批
        if (regenerate && Array.isArray(expectReplace) && (!replaceIds.length || replaceIds.join(',') !== expectReplace.join(','))) return { ok: false, added: 0, replaced: 0, stale: true, notes };
        const first = await replyRound(session, replaceIds, 0, null);
        if (!lookAt) return first;
        // ── 查书：再问一次 ──
        done = { added: first.added, replaced: first.replaced };
        const bookNote = (await lookUpBook(lookAt)).note;
        if (phoneGen.abort.signal.aborted || phoneGen.discard) return fin({ ok: first.ok, added: 0, replaced: 0, aborted: true, notes });
        const again = await getSession(sessionId);
        if (!again) return fin({ ok: false, added: 0, replaced: 0, error: '这个会话已经不在了', notes });
        // 第 0 轮只写了隐藏标记、没写气泡（比如只有一行 [查书]）：要换掉的旧批还在，第 1 轮接着换；写了气泡的话旧批已经换掉了，这里自然筛成空
        const still = new Set(again.messages.map(m => m.id));
        const replace1 = replaceIds.filter(id => still.has(id));
        // 界面上第 0 轮流式画的气泡已经写进会话了：清掉「正在生成」那一截，第 1 轮从空的开始画（标题照旧「正在输入中…」）
        text = '';
        try { onProgress?.({ bubbles: [], pending: '', replaces: replace1 }); } catch (e) { console.error(e); }
        return fin(await replyRound(again, replace1, 1, bookNote));
    } catch (e) {
        return fin({ ok: false, added: 0, replaced: 0, error: timer?.timedOut() ? AUTO_TIMEOUT_ERROR : scrubImageData(e?.message ?? String(e)), notes });
    } finally {
        claim.release();   // 清忙碌标记、disarm 总超时、排着的发送轮到下一个（chat-room.js pumpQueue）
    }

    /**
     * 一轮请求：拼提示 → 请求 → 切气泡 → 执行标记 → 写回。round 0 = 平时那一次；round 1 = 查书之后再问的那一次（bookNote = 查到的说明）。
     * 第 1 轮里各种隐藏标记的执行和【重新生成】同一条线（收款、外卖、换头像、朋友圈、亲属卡、拍一拍、Sphinx、日历执行；群里的成员变动不执行），
     * 因为它和重说一样是「同一批回复的又一次生成」；[查书] 不再执行。
     * 返回值同 phoneReply；第 0 轮要接着查书时把标记记在 lookAt 上。
     */
    async function replyRound(session, replaceIds, round, bookNote) {
        const ctx = await phonePromptFor(withoutMessageIds(session, replaceIds), { auto, ...(bookNote ? { bookNote } : {}) });
        // 这次请求「看到了」哪些消息（2026-12-03）：写回时会话里多出来的用户消息（回复中用户又发的）记到新气泡的 unseen 上（phone-store.js appendReply）
        const seen = new Set(session.messages.map(m => m.id));
        notes = ctx.notes;
        if (notes.length) { try { onNotes?.(notes); } catch (e) { console.error(e); } }
        // 发网址：发请求之前先抓（最多 15 秒；用户点停止就整次不发）。抓不到的在 notes 里加一句，请求照发（提示里会告诉模型链接没打开）
        if (ctx.urls.length) {
            const pages = await fetchWebPages(ctx.urls, { signal: phoneGen.abort.signal });
            if (phoneGen.abort.signal.aborted) return { ok: false, added: 0, replaced: 0, aborted: true, notes };
            ctx.args.webPages = pages;   // 没抓到的带 reason，pagesBlock 把原因写给模型；界面上什么都不提示
        }
        const g = ctx.args.group;
        stickers = ctx.args.stickers; maxBubbles = g ? groupMaxBubbles(ctx.args.preset.maxBubbles) : ctx.args.preset.maxBubbles; charName = g ? '' : ctx.args.cards[0].name ?? '';
        const prompt = buildPhonePrompt(ctx.args);
        if (ctx.args.guessPeekNote) guessPeeks.delete(sessionId);   // 猜猜看：「偷看了」这一句这次带上了，下次不再带
        // 群聊：切气泡时按「名字：」认说话人（members），认不出的规则见 phone-reply.js splitReply
        // quote：回复里的 [引用:…] 恒认，不看「引用消息」规则开关（开关只管第一条 system 里拼不拼 QUOTE_RULE；phone-quote.js；平时 / 重新生成 / 自动请求一样认——它只改显示，不花钱、不改别的状态）
        const opts = { stickers, maxBubbles, charName, webImage: ctx.args.webImage, quote: true, ...(ctx.args.webSources ? { webSources: ctx.args.webSources } : {}),
            // 群：认说话人时也认【以前在过这个群】的人（2026-12-03：演绎里刚被拉回来的人这批里就会说话；没被拉回来的，它的行在下面丢掉）。现成员在前（兜底归属只落在现成员上）
            // 匿名（2026-12-17）：现成员的代号（和「emoji + 代号」）排在最前面也认；用户的代号和真名一样，模型替用户说的行丢掉
            ...(g ? { members: [...(ctx.anon ? anonSpeakers(ctx.anon, g.members) : []), ...g.members.map(m => ({ id: m.id, label: m.label })), ...formerMembers(session).filter(id => g.labels.has(id)).map(id => ({ id, label: g.labels.get(id) }))],
                lastSpeaker: ctx.lastSpeaker, userName: ctx.anon ? [ctx.args.persona.name, ...anonUserLabels(ctx.anon)] : ctx.args.persona.name } : {}) };
        let error = null, aborted = false;
        try {
            text = await generate(prompt.messages, {
                signal: phoneGen.abort.signal,
                endpoint: ctx.modelRef.endpoint,
                model: ctx.modelRef.model || undefined,
                params: ctx.args.preset.params,
                promptCache: state.promptCache !== false,
                usageLog: false,
                onDelta: soFar => { text = soFar; try { onProgress?.({ ...splitReply(soFar, { ...opts, partial: true }), replaces: replaceIds }); } catch (e) { console.error(e); } },
            });
        } catch (e) {
            aborted = e?.name === 'AbortError';
            // 自动请求到了总超时：不算「用户停的」，算失败（收到的部分照「流到一半出错」的规矩留下）
            if (timer?.timedOut()) { aborted = false; error = AUTO_TIMEOUT_ERROR; }
            // 报错里可能回显了请求内容（有的上游会）：base64 一律换掉；这次带了图就补一句「可能不能看图」
            else if (!aborted) error = scrubImageData(e?.message ?? String(e));
            if (error && prompt.photos) error = photoErrorHint(error);
        }
        // 自动请求（主动消息 / 日历 / 成员变动后的接话）出错（含总超时）：流到一半收到的也【不写】（2026-12-08，用户定的「自动请求失败界面上什么都不出现」：
        // 半截气泡 + 顶部通知就是一种冒出来的失败）。不影响花费：请求已经发过了，计数照旧算用掉、不重试。用户亲手发的仍按「收到多少存多少」
        if (auto && error) return { ok: false, added: 0, replaced: 0, error, notes };
        // 结束（或停止 / 出错）：收到多少存多少。最后一行也算写完了（不带 partial）
        const split = splitReply(text, opts);
        // 模型回的 [不发] 行（含全角括号）去掉：自动请求里只剩它 = 不想发，下面按「什么都不写」走，但不算出错；
        // 平时的请求里（2026-11-30）也去掉——以前会显示成一个写着「[不发]」的气泡；去掉后一个都不剩 = 按「回复是空的」处理
        // 群里不是现成员的人（以前在过、这批没被拉回来）说的行：丢掉（不然会以「前成员」的名义冒出来）。有成员变动标记要执行时交给 planMemberMarks 按顺序判断
        const preset = { rules: ctx.rules };   // 「规则」开关（PhoneRecord.rules，拼提示那一刻的一份）：关掉的规则对应的隐藏标记不执行（标记行 splitReply 照旧去掉、不显示）
        // 第 1 轮（查书之后再问）照重新生成：成员变动不执行
        const willPlan = g && !auto && round === 0 && !replaceIds.length && split.memberMarks?.length && presetRuleOn(preset, 'member');
        // 查书（2026-12-20）：只在第 0 轮、用户亲手发的 / 重说的请求里、这一轮正常结束（没出错没被停）时认，一批只认第一个（splitReply 给的 bookLook）。
        // 不看「查书」规则开关（开关只管教不教模型）。自动请求（主动消息、日历、接话、ping、记忆整理不走这里）和第 1 轮：标记行 splitReply 已经去掉了，直接丢
        const wantLook = round === 0 && !auto && !!split.bookLook && !error && !aborted;
        if (g && !willPlan) split.bubbles = split.bubbles.filter(b => !b.from || session.cards.includes(b.from));
        const skipLines = split.bubbles.filter(isSkipBubble).length;
        const bubbles = skipLines ? split.bubbles.filter(b => !isSkipBubble(b)) : split.bubbles;
        // 群里演绎的成员变动标记（2026-12-03，phone-group.js「演绎里的成员变动」）：只在用户亲手发消息的那次回复里执行——自动请求（含成员变动后的接话）、
        // 重新生成都不执行（标记行 splitReply 已经去掉了，这里直接丢）。位置换算成去掉 [不发] 行之后的下标
        const memberMarks = willPlan
            ? split.memberMarks.map(m => ({ ...m, index: split.bubbles.slice(0, m.index).filter(b => !isSkipBubble(b)).length }))
            : [];
        // 日历的标记：功能开着才认、才存（关着时 / 自动请求里 splitReply 已经把标记行去掉了，这里直接丢）。认不出的整条丢掉
        const calendarMarks = ctx.appoint ? split.appointments.map(b => parseCalendarMark(b, ctx.args.now)).filter(Boolean) : [];
        // 引用：回复里 [引用:片段] 认出的，在【这次回复之前】的消息里找原消息（重新生成时不算要被换掉的那批）；找不到静默当普通消息（phone-quote.js attachQuotes）
        attachQuotes(bubbles, withoutMessageIds(session, replaceIds).messages);
        await resolveWebImages(bubbles, phoneGen.abort.signal);   // [图片:关键词] 的行：搜图，把结果记进气泡（没有这种行 = 什么都不做）
        // 换头像的标记：只在平时的请求里、而且这次真的要写下气泡时才执行（一次回复只认第一个）
        const avatar = !auto && bubbles.length && presetRuleOn(preset, 'avatar') ? await resolveAvatar(pickAvatarAction(split.avatar, { webImage: ctx.args.webImage, ...(ctx.args.webSources ? { sources: ctx.args.webSources } : {}) }), session, phoneGen.abort.signal) : null;
        // 一个气泡都没有：什么都不写——重新生成时旧的一批也不删
        if (!bubbles.length && skipLines && auto && !error) return { ok: true, added: 0, replaced: 0, aborted, skipped: true, notes };
        // 亲属卡扣款通知那一次（2026-12-09，ctx.kinSkip）：用户亲手触发、但角色可以选择不回——只回了 [不发] = 什么都不写、不算出错（界面不出「回复是空的」）
        // 拍一拍那一次（2026-12-12，ctx.patSkip）同理：被拍的人可以不理
        if (!bubbles.length && skipLines && (ctx.kinSkip || ctx.patSkip) && !error && !split.kin && !split.pats && !wantLook) return { ok: true, added: 0, replaced: 0, aborted, skipped: true, notes };
        // [收款]（2026-12-03，phone-transfer.js）：平时的请求里（含重新生成：它不像成员变动那样不可逆，和换头像标记同一条线）执行；自动请求 / 接话请求不执行
        const receipt = !auto && presetRuleOn(preset, 'transfer') && split.receipts > 0;
        // [收到外卖]（2026-12-03，phone-takeout.js）：同 [收款]，各管各的；只对已到送达时间的生效（写入时在 phone-store.js 判断）
        const takeoutReceipt = !auto && presetRuleOn(preset, 'takeout') && split.takeoutReceipts > 0;
        // 聊天里让角色去给朋友圈点赞 / 评论（2026-12-03，phone-moments.js）：同 [收款]——平时的请求和重新生成里执行，自动请求 / 接话请求不执行（标记行 splitReply 已经去掉了）
        // 群里只认这次请求开始时的成员说的（以前在过、这批没被拉回来的人的行本来就丢掉）
        const momentMarks = !auto && presetRuleOn(preset, 'moment') && split.momentMarks?.length ? split.momentMarks.filter(mk => !g || session.cards.includes(mk.from)) : [];
        // 亲属卡（2026-12-09，phone-transfer.js）：[绑定亲属卡] / [解绑亲属卡] 同 [收款]——平时的请求和重新生成里执行，自动请求 / 接话请求不执行；只在私聊（群里 splitReply 不记）；跟着转账的开关
        const kin = !auto && !g && presetRuleOn(preset, 'transfer') && (split.kin === 'bind' || split.kin === 'unbind') ? split.kin : null;
        // 拍一拍（2026-12-09，phone-pat.js）：[拍一拍] / [拍一拍后缀:…] 同 [收款]——平时的请求和重新生成里执行，自动请求 / 接话请求不执行；不跟任何规则开关。
        // 私聊 = 这个好友拍（显示名：备注 > 卡名）；群里 = 说那一行的成员（只认这次请求开始时的成员，显示名用卡名）。后缀只有私聊有
        const pats = !auto && split.pats?.length
            ? split.pats.map(p => (g ? p.from : session.cards[0])).filter(from => from && (!g || session.cards.includes(from)))
                .map(from => ({ from, name: g ? (g.labels.get(from) || '') : (session.title || charName) }))
            : [];
        const patSuffix = !auto && !g && typeof split.patSuffix === 'string' ? split.patSuffix : null;
        // 猜猜看（2026-12-17，phone-guess.js）：[出题:…] / [揭晓] 同 [收款]——平时的请求和重新生成里执行，自动请求（主动消息、日历……）只去掉不执行；只在私聊（群里 splitReply 不记）。
        // 不看「猜猜看」规则开关（开关只管教不教模型）。位置换算成去掉 [不发] 行之后的下标；真正开局 / 结束在 appendReply 的事务里按现读的会话定（planGuessMarks）
        const guessMarks = !auto && !g && split.guessMarks?.length
            ? split.guessMarks.map(m => ({ ...m, index: split.bubbles.slice(0, m.index).filter(b => !isSkipBubble(b)).length }))
            : [];
        // 只写了一行 [查书]（什么都不用写）：不算「回复是空的」，直接去查（wantLook）
        if (!bubbles.length && !memberMarks.length && !receipt && !takeoutReceipt && !momentMarks.length && !kin && !pats.length && patSuffix === null && !guessMarks.length) {
            if (wantLook) { lookAt = split.bookLook; return { ok: true, added: 0, replaced: 0, notes }; }
            return { ok: false, added: 0, replaced: 0, aborted, error: error ?? (aborted ? undefined : '回复是空的'), notes };
        }
        // 旧的一批里期间被用户删掉的 id 不算（replaceBatch 只删还在的）
        const before = await getSession(sessionId);
        const still = new Set((before?.messages ?? []).map(m => m.id));
        const replaced = replaceIds.filter(id => still.has(id)).length;
        // 成员变动后的接话（auto.kind 'member'，2026-12-03）：是用户亲手操作引起的——气泡【不标 auto】（不算「连着主动发了几批没回」）、时间照平时的回复错开（不给 at）、
        // 正看着这个群就算已读；其余（不执行标记、总超时、[不发] = 不写）照自动请求的规矩
        const member = auto?.kind === 'member' || auto?.kind === 'ping';   // 'ping'（被移出 / 加回的人私聊用户，2026-12-20）同接话：用户动作引起的，气泡不标 auto
        const members = memberMarks.length ? {
            marks: memberMarks,
            // 匿名时规则让模型在标记里也写代号：代号 → 卡 id 一起认（真名照认）
            idOf: Object.fromEntries([...[...g.labels].map(([cid, label]) => [label, cid]), ...(ctx.anon ? Object.entries(ctx.anon.map).filter(([k]) => k !== ANON_ME).map(([cid, c]) => [c, cid]) : [])]),
            names: Object.fromEntries(g.labels),
            cardIds: await existingCardIds(),
        } : null;
        // 被作废了（cancelPhoneReply：清空 / 删除这个会话）：收到的也不写。从这里到 appendReply 发起写入之间没有 await
        if (phoneGen.discard) return { ok: false, added: 0, replaced: 0, aborted: true, notes };
        // gen：两轮用同一个（查书再问的那次接在同一批后面）；extend：第 1 轮、第 0 轮写下过气泡 = 接在同一批后面，翻页候选跟着留（phone-store.js appendReply）
        await appendReply(sessionId, bubbles, { gen, markAsRead: markAsRead && (!auto || member), replaceIds, calendarMarks, avatar, avatarSeen: ctx.avatarNoteAt, members, receipt, takeoutReceipt, kin, seen, pats, patSuffix, guessMarks,
            ...(round === 1 && done?.added > 0 ? { extend: true } : {}),
            ...(auto && !member ? { auto: true, at: auto.at } : {}) });
        // 气泡写成了（被拒会在上一句抛错）才去点赞 / 评论：另一个事务（朋友圈是另一条记录），失败了只记日志——气泡已经存下，不能因为朋友圈写不进去当整次失败
        if (momentMarks.length) {
            try { await applyChatMoments(momentMarks, { defaultCard: g ? null : session.cards[0] }); }
            catch (e) { console.warn('[朋友圈] 聊天里答应的点赞 / 评论没写成', e?.message ?? e); }
        }
        // 查书：这一轮写完了，记下要去查的标记，phoneReply 接着发第 1 轮（这里是唯一设 lookAt 的另一处，同样要求 round === 0，见 wantLook）
        if (wantLook) lookAt = split.bookLook;
        return { ok: !error, added: bubbles.length, replaced, aborted, ...(error ? { error } : {}), notes };
    }
}

/**
 * 查书（2026-12-20）：拿标记 {title, keys} 在本机 Reading 书架上找书、取全文、搜，返回给模型的说明（phone-booklook.js bookLookNote）。
 * 书架读不出来 / 正文读不出来都当「书架上对不上」那条路告诉模型，不抛错。全文只在这个函数里用一下，不写进任何存储、日志。
 * @param {{title: string, keys: string[]}} query
 * @returns {Promise<{note: string, kind: string, bookId?: string}>}
 */
export async function lookUpBook(query) {
    let books = null;
    try { books = (await loadBookIndex()).books; } catch { books = null; }
    const hit = books ? matchBook(query?.title, books) : null;
    let full = null;
    if (hit) {
        try { const rec = await getBook(hit.id); if (rec && Array.isArray(rec.segs)) full = rec.segs.join('\n'); } catch { full = null; }
    }
    return bookLookNote(query, { books, text: b => (b === hit ? full : null) });
}

// ───────────────────────────── 「看头像写描述」（2026-11-29，types.js「头像」A） ─────────────────────────────

/** 手机用的模型现在能不能用：能 = null，否则是原因（朋友圈的回应请求发之前问它） */
export const phoneModelProblem = () => modelProblem(phoneModelRef(phoneMem.record, state.chatModel));

/**
 * 群里加人 / 移人之后，那一次「让成员接话」的请求现在能不能发（2026-12-03）：能 = null，否则是原因（只记日志，不打扰用户）。
 * 通知条不管这里，照写；这里不行 = 这次不发、不排队、不补发。条件同自动请求的「不发」：只读 / 停止保存 / 正在恢复、手机或 RP 正在生成 / 切换存档、
 * 这个群的「主动消息」开关关着（用户关了 = 不想它们自己说话）、手机用的模型没配好。不算每日主动消息次数。
 * 2026-12-08（用户定的）：【不归「自动消息」的总开关和三个勾选管】——拉人 / 移人是用户自己的动作直接引起的，一直开着、界面上不给选项（线上版本以前受总开关管）。
 * 失败（2026-12-08）：只记 console（chat-room.js startReply），收到的半截也不写（phoneReply 里自动请求出错不写）。
 * @param {Object} session   规范化过的群会话
 */
export function memberChangeBlocked(session) {
    return phoneAutoBlocked({
        extra: () => (!isGroupChat(session) ? '不是群聊' : null) ?? (session.autoMsg === false ? '这个群的主动消息关着' : null),
    });
}

/**
 * 被移出 / 加回群的角色「要不要立刻私聊用户」那一次请求现在能不能发（2026-12-20）：能 = null，否则是原因（只记日志）。
 * 条件同 memberChangeBlocked（写入闸、忙、模型），只是对象换成它的私聊：不受「自动消息」总开关管（用户动作引起的）、不算每日主动消息次数，
 * 但这个私聊自己的「主动消息」开关关着就不发。
 * @param {Object} session   规范化过的私聊会话
 */
export function memberPingBlocked(session) {
    return phoneAutoBlocked({
        extra: () => (!isPrivateChat(session) ? '不是私聊' : null) ?? (session.autoMsg === false ? '这个会话的主动消息关着' : null),
    });
}

/** 手机用的模型能不能用：能 = null。phoneModelProblem / phoneAutoBlocked / 头像描述 / 读书评论都用这一份（phone-auto.js 以前另有一份，2026-12-07 收掉了） */
export function modelProblem(ref) {
    // 保险箱模式、这次在锁屏上点了跳过（2026-12-11）：要 key 的请求都发不了。放在最前面——phoneAutoBlocked 在落盘计数之前问这里，
    // 所以没解锁时主动消息 / 日历 / 朋友圈 / 头像描述 / 接话一律不发、不计数、不记失败
    if (vaultLocked()) return '保险箱没解锁';
    if (endpointsLoading()) return '接口列表还在读';
    if (endpointsUnavailable()) return '接口列表读不出来';
    if (!ref || !endpointById(ref.endpoint)) return '手机用的模型没配好';
    return refProblem(ref);
}

/** 正在进行的那一次（测试等它做完）；没有 = null */
export let avatarDescWork = null;
/** 手机 / RP 正在生成时最多等多久（之后放弃这一次，不再问） */
export const AVATAR_DESC_WAIT_MS = 120000;

/**
 * 用户换了自己的头像之后（me.js 换头像成功时调，不 await）：让手机用的模型看一眼这张头像、写一句简短的中文描述，存到个人资料上（界面任何地方都不显示）。
 * 花钱的规矩：
 *   - 一次换头像最多一次请求：发之前先把「这张头像问过了」写进个人资料（phone-store.js markAvatarAsked，写成功才发）；已经问过 / 头像又换了 = 不发。
 *     只有换头像那一下会调到这里，启动 / 刷新时不会补问，所以刷新、崩溃都不会重发；
 *   - 手机或 RP 正在生成 / 切存档、有用户消息在排队（phoneBusyReason）：每秒看一次，等它们结束（最多 AVATAR_DESC_WAIT_MS），等不到就放弃这一次（不再问，没有描述）；
 *   - 不受「自动消息」的总开关管（2026-12-08）；
 *   - 不发：只读 / 停止保存 / 正在恢复、手机用的模型没配好、这个接口不能看图（phone-photo.js canSeeImages）、图读不出来（判断同别的自动请求，phoneAutoBlocked）；
 *   - 和别的自动请求一样（2026-12-07）：发的时候占住手机（phoneGen.busy，claimPhone）——这期间别的自动请求不发、用户发的消息进排队、结束后排着的接上；
 *     总超时 AUTO_TIMEOUT_MS（测试可用 autoLimits.timeoutMs 改短），到点 abort、当失败；写入权被顶走时一并 abort；
 *   - 失败（报错、超时、回答是空的）：没有描述，不重试、不提示（控制台记一行，不带图片数据）。
 *   - 和平时一样走 llm.js generate（同一个手机模型、同一套 key 规矩），usageLog: false。
 * @param {string} avatarId   刚换上的头像的图片 id
 * @returns {Promise<'done'|'skipped'|'failed'>}
 */
export function describeMyAvatar(avatarId) {
    const p = runDescribe(avatarId).catch(e => { logAutoFail('头像描述', scrubImageData(e?.message ?? String(e))); return 'failed'; });
    avatarDescWork = p;
    p.finally(() => { if (avatarDescWork === p) avatarDescWork = null; });
    return p;
}

async function runDescribe(avatarId) {
    await ensurePhoneLoaded();
    // 忙（手机在回复 / 用户消息在排队 / RP 在生成 / RP 在切存档，phoneBusyReason）：每秒看一次，最多等 AVATAR_DESC_WAIT_MS，等不到就放弃这一次
    for (let t = 0; phoneBusyReason() && t < AVATAR_DESC_WAIT_MS; t += 1000) await new Promise(r => setTimeout(r, 1000));
    const prof = phoneMem.record?.profile;
    if (!avatarId || prof?.avatar !== avatarId || prof.avatarAsked === avatarId) return 'skipped';
    const ref = phoneModelRef(phoneMem.record, state.chatModel);
    // 和别的自动请求同一个判断（2026-12-07）：写入闸 + 忙 + 模型；外加这个接口要能看图。
    // 不归「自动消息」的总开关和三个勾选管（2026-12-08 用户定的：换头像是用户自己的动作直接引起的，一直开着、界面上不给选项）
    if (phoneAutoBlocked({ extra: () => (ref && !canSeeImages(ref.endpoint) ? '这个接口不能看图' : null) })) return 'skipped';
    // 占住手机（2026-12-07，以前不占：它在跑时自动检查 / 排队 / 朋友圈回应都看不见它，可能同时再发一个）：查完到这里没有 await。
    // 占着时用户发的消息照常写、回复进排队（replyQueue），release 里的 phoneWentIdle 让排着的接上。总超时同别的自动请求（AUTO_TIMEOUT_MS），到点 abort、当失败。
    const claim = claimPhone({ timeout: true });
    try {
        const img = await getImage(avatarId).catch(() => null);
        if (!img) return 'skipped';
        if (!await markAvatarAsked(avatarId)) return 'skipped';   // 先落盘再花钱；写不成（被拒）会抛错 = 不发
        let text;
        try {
            text = await generate(avatarDescMessages(img.dataUrl), {
                signal: claim.signal,
                endpoint: ref.endpoint, model: ref.model || undefined, params: { ...AVATAR_DESC_PARAMS },
                promptCache: state.promptCache !== false, usageLog: false,
            });
        } catch (e) {
            // 超时 / 被停（写入权被顶走）/ 出错：没有描述，不重试（已经记了「问过」，不会再发）
            logAutoFail('头像描述', claim.timedOut() ? AUTO_TIMEOUT_ERROR : scrubImageData(e?.message ?? String(e)));
            return 'failed';
        }
        const desc = descFromReply(text);
        if (!desc) return 'failed';
        await setAvatarDesc(avatarId, desc);
        return 'done';
    } finally {
        claim.release();
    }
}
