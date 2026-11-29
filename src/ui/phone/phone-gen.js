// 手机聊天的一次生成：拼提示（src/phone-prompt.js）→ 请求模型（llm.js generate）→ 切气泡（src/phone-reply.js）→ 写回会话（phone-store.js appendReply）。
// 界面（C 阶段的 Chat 应用）只调 phoneReply / stopPhoneReply / isPhoneBusy / phonePromptFor。
//
// 并发（用户定的：RP 正在生成时手机照样能发，互不影响）：
//   - 手机自己一个忙碌标记 phoneGen.busy，【不用 ui.busy】（RP 的；记忆、隐藏、前端卡、恢复备份都看它）。同一时间整个手机只有一次生成。
//   - 恢复备份在手机正在回复时拒绝（ui/backup.js importBlocked 问 isPhoneBusy）。
//   - 生成开始时记下会话 id；写回时按 id 走 phone-store.js（事务里读最新的记录、接在末尾），不管现在打开的是哪个会话、RP 那边在干什么。
//   - 写回的规矩：一个字没收到（出错 / 马上停止）或回复切完是空的 → 什么都不写，用户的气泡留着，可以空发送或重新生成；
//     收到了内容（正常结束、中途停止、流到一半出错）→ 收到的全部留下（同 RP「停止时留下收到的部分」）。
//   - 重新生成（2026-11-29 改的）：发请求之前【不删】旧的一批，只记下它们的 id；拼提示时从历史里去掉；
//     按上一条的规矩真要写回时，在同一次写里删掉旧的、接上新的（phone-store.js appendReply 的 replaceIds）。什么都不写的情况下旧回复和收藏原样都在。
// 用户量：generate 带 usageLog: false，手机的请求不顶掉「拼装」页「上次请求」那一行（那是 RP 的）。
// 发图片（2026-11-29，types.js「发图片」）：phonePromptFor 按「通道能不能看图」（phone-photo.js canSeeImages）把还没被回过的图（freshPhotoIds）读出来放进 args.images；
//   不能看图 → 不读、不发，notes 里一句提示；带了图却失败 → 错误后面补一句「这个模型可能不能看图」，不自动重发不带图的。报错文字里的 base64 一律换掉（scrubImageData）。
// 角色搜图 / 发网址（2026-11-29，types.js「角色搜图」「发网址」；开关是聊天预设的 webImage / webPage，默认开）：
//   发网址：phonePromptFor 认出这一批还没被回过的用户气泡里的网址（args.webPages 先是占位）；phoneReply 在发请求【之前】抓（fetchWebPages，带缓存），
//     抓到的正文只附在这一次请求的最后一条用户消息后面；抓不到的给 notes 一句「它不让我看」（手机壳里输入框上方那条提示），请求照发。
//   角色搜图：splitReply 认出 [图片:关键词] 行（带 webq），回复结束后【搜一次】（searchWebImage，最多几张见 WEB_IMAGE_MAX_PER_REPLY），
//     结果写进气泡的 webimg（只有关键词和地址，不下载、不存图）；搜不到的 webimg 只有关键词。
// 主动消息 / 约定（2026-11-29，types.js「主动消息、约定」）：
//   - 自动请求（opts.auto，只有 phone-auto.js 的调度会传）走的就是这一条路：同一套拼提示、同一个模型、同一套 key 规矩，没有另写的发请求代码。
//     和平时的区别：不抓网页、不带图（那两样只认用户刚发的一批）；最后那条 system 的末尾多一段说明（auto.note）；回复里的 [不发] 行去掉，
//     只剩它 = 不写任何东西；写回的气泡带 auto: true、时间用 auto.at（事务里再夹一次，见 phone-store.js appendReply）。
//   - 约定：总开关和这个好友的开关都开着时（phone-auto.js appointOn），平时的请求也在系统提示里拼固定的约定规则、末尾一定带「现在是……」；
//     回复里的 [约定:…] 行 splitReply 不管开关一律去掉不显示，开着时认得出的和气泡在同一次写里存进会话（偷偷存，界面哪都不显示）。

import { store } from '../../store.js';
import { cardKey } from '../../migrate.js';
import { generate } from '../../llm.js';
import { effectiveWiSettings } from '../../worldinfo.js';
import { entriesForCard } from '../../books.js';
import { buildPhonePrompt } from '../../phone-prompt.js';
import { splitReply } from '../../phone-reply.js';
import { resolvePreset, phonePersona, phoneModelRef, regenerateIds, withoutMessageIds } from '../../phone-data.js';
import { freshPhotoIds, canSeeImages, NO_VISION_NOTE, photoErrorHint, scrubImageData } from '../../phone-photo.js';
import { extractUrls, freshUserTexts, WEB_PAGE_FAIL_NOTE, WEB_IMAGE_MAX_PER_REPLY } from '../../phone-web.js';
import { appointOn, APPOINT_RULE, parseAppointment, isSkipBubble } from '../../phone-auto.js';
import { searchWebImage } from './web-image.js';
import { fetchWebPages } from './web-page.js';
import { state, persist } from '../state.js';
import { phoneMem, ensurePhoneLoaded, getSession, getImage, sessionLocked, appendReply, phoneWriteBlocked } from './phone-store.js';

/** 网址缩成给人看的短形式（提示里用）：去掉协议，最长 60 字 */
function shortUrl(url) {
    const s = String(url).replace(/^https?:\/\//i, '');
    return s.length > 60 ? s.slice(0, 59) + '…' : s;
}

/**
 * splitReply 切出来的 [图片:关键词] 气泡（带 webq）：搜图，写成 webimg（{q, thumb, full?, page?, title?}；没搜到 / 出错 / 被停止 / 超出一次回复的上限 = 只有 {q}），并去掉 webq。
 * 最多 WEB_IMAGE_MAX_PER_REPLY 张并行搜；被停止时搜索会马上返回 null，气泡照样保存（显示成「没找到」那句）。原地改 bubbles。
 */
async function resolveWebImages(bubbles, signal) {
    const todo = bubbles.filter(b => b.webq);
    if (!todo.length) return;
    await Promise.all(todo.map(async (b, k) => {
        const q = b.webq;
        const hit = k < WEB_IMAGE_MAX_PER_REPLY ? await searchWebImage(q, { signal }) : null;
        b.webimg = hit ? { q, ...hit } : { q };
        delete b.webq;
    }));
}

/** 手机的忙碌标记（和 RP 的 ui.busy 分开）。sessionId：正在给哪个会话回；abort：停止用 */
export const phoneGen = { busy: false, sessionId: null, abort: null };
export const isPhoneBusy = () => phoneGen.busy;

/** 停止正在进行的手机回复（已经收到的会留下） */
export function stopPhoneReply() { phoneGen.abort?.abort(); }

/**
 * 一个会话这次生成要用的全部东西（BuildPhonePrompt 的参数）+ 用哪个模型。也给以后「看看发了什么」的调试界面用。
 * 卡：是当前 RP 卡就用内存里的（可能有还没保存的改动），否则读存储。世界书：和 RP 通的，按这张卡现在生效的现算（books.js entriesForCard）。
 * 图片（2026-11-29）：通道能看图（canSeeImages）时，把还没被回过的图片气泡（freshPhotoIds）的图读出来放进 args.images（读不到的不放，那个气泡就只是「[图片]」）；
 *   不能看图时不读，notes 里加 NO_VISION_NOTE。photos = 这次本来该带几张（不管能不能看）。
 * 自动请求（auto，2026-11-29）：不认网址、不读图（发网址 / 发图片只认用户刚发的一批）；args.autoNote = auto.note；args.now = auto.now（测试注入的时钟）。
 * 约定功能对这个会话开着（appointOn）：args.appointRule = APPOINT_RULE、args.forceTime = true；appoint = true。
 * @param {Object} session
 * @param {{auto?: {note: string, now?: Date}}} [o]
 * @returns {Promise<{args: import('../../types.js').PhonePromptArgs, modelRef: {endpoint: string, model: string}, notes: string[], photos: number, urls: string[], appoint: boolean}>}
 *          notes：给人看的提醒（原来选的聊天预设已删除，改用了默认；这个接口不能看图）
 */
export async function phonePromptFor(session, { auto = null } = {}) {
    await ensurePhoneLoaded();
    const cardId = session.cards[0];
    const card = cardId === persist.cardId && state.card ? state.card : (await store.get(cardKey(cardId)))?.card;
    if (!card) throw new Error('这个会话用到的角色卡已经删了');
    const notes = [];
    // 「我」：手机里的个人资料（网名、个性签名）+ 这个会话的好友验证消息（intro）；没填网名 = 「对方」。
    // 2026-11-29 用户定的：手机和 RP 的人设分开，RP 人设的名字和描述都不读（phone-data.js phonePersona）
    const persona = phonePersona(phoneMem.record?.profile, session.intro);
    const pr = resolvePreset(phoneMem.record, session.presetId);
    if (pr.missing) notes.push('原来选的聊天预设已删除，这次用的是默认聊天预设');
    // 发网址：开关开着才认。网址先当占位放进 args.webPages（「拼装」直接用，显示成「这次会抓取」）；真的抓在 phoneReply 里，抓完把它换成结果
    const urls = auto || pr.preset.webPage === false ? [] : extractUrls(freshUserTexts(session.messages));
    const args = {
        webImage: pr.preset.webImage !== false, webPages: urls.map(url => ({ url, pending: true })),
        preset: pr.preset, cards: [card], persona, messages: session.messages,
        worldEntries: entriesForCard(card, cardId, state.books),
        stickers: pr.preset.stickers ? (phoneMem.record?.stickers ?? []) : [],
        wi: effectiveWiSettings(state.wi), globalVariables: state.variables.global ?? {},
        seed: `phone:${session.id}`, now: auto?.now instanceof Date ? auto.now : new Date(),
    };
    // 约定：开着时拼固定的规则（位置固定，见 phone-prompt.js），末尾一定带时间（角色要靠它算日期）。关着时这两样都没有，请求和以前逐字节一致
    const appoint = appointOn(phoneMem.record, session);
    if (appoint) { args.appointRule = APPOINT_RULE; args.forceTime = true; }
    if (auto?.note) args.autoNote = auto.note;
    const modelRef = phoneModelRef(phoneMem.record, state.chatModel);
    // 自动请求不带图（图只在用户发它的那一次请求里给模型看；自动请求不是那一次）
    const fresh = auto ? new Set() : freshPhotoIds(session.messages);
    if (fresh.size) {
        if (!canSeeImages(modelRef?.endpoint)) notes.push(NO_VISION_NOTE);
        else {
            const images = new Map();
            for (const id of fresh) { const img = await getImage(id).catch(() => null); if (img) images.set(id, img.dataUrl); }
            if (images.size) args.images = images;
        }
    }
    return { args, modelRef, notes, photos: fresh.size, urls, appoint };
}

/**
 * 给一个会话生成一批回复。
 * @param {string} sessionId
 * @param {{regenerate?: boolean, markAsRead?: boolean, auto?: {kind: string, note: string, at: number, now?: Date}, onNotes?: (notes: string[]) => void, onProgress?: (p: {bubbles: {content: string, sticker?: string}[], pending: string, replaces: string[]}) => void}} [opts]
 *   regenerate：替换最后一批（PHONE_CHOICES.regenerate）——请求成功拿到非空回复时才在写回的同一次里删旧的，失败 / 空回复时旧的原样留着；
 *   markAsRead：会话正开着时传 true（新气泡不算未读）；
 *   onNotes：提示（notes）一算出来、请求发出去【之前】就调一次（2026-11-29：以前要等整次回复结束才看得到，用户以为没提示）；返回值里的 notes 照旧也给；
 *   auto（2026-11-29，只有 phone-auto.js 的调度传）：{kind: 'proactive'|'appointment', note: 末尾说明, at: 气泡想要的时间, now?: 现在（测试注入）}。
 *     见文件头「主动消息 / 约定」；回复只有 [不发] = 什么都不写，返回 {ok: true, added: 0, skipped: true}。
 *   onProgress：流式中每来一段调一次（splitReply partial 的结果），界面据此画「已经写完的气泡 + 正在输入」。
 *     replaces = 这次要替换掉的旧气泡 id（不是重新生成 = []）：流式期间它们【还在会话里】，界面想在流式时把它们藏起来 / 画淡可以按这个认
 * @returns {Promise<{ok: boolean, added: number, replaced: number, aborted?: boolean, error?: string, skipped?: boolean, notes: string[]}>}
 *   ok = false 且 added = 0：什么都没写（被拒 / 出错 / 回复是空的），error 是给人看的原因；replaced：这次替换掉了几个旧气泡（没写 = 0）
 */
export async function phoneReply(sessionId, { regenerate = false, markAsRead = false, auto = null, onProgress, onNotes } = {}) {
    const blocked = phoneWriteBlocked();
    if (blocked) return { ok: false, added: 0, replaced: 0, error: blocked, notes: [] };
    if (phoneGen.busy) return { ok: false, added: 0, replaced: 0, error: '手机里正在回复，等这次结束再发', notes: [] };
    phoneGen.busy = true;
    phoneGen.sessionId = sessionId;
    phoneGen.abort = new AbortController();
    let text = '', notes = [], stickers = [], maxBubbles = 5, charName = '';
    try {
        const why = await sessionLocked(sessionId);
        if (why) return { ok: false, added: 0, replaced: 0, error: why, notes };
        const session = await getSession(sessionId);
        if (!session) return { ok: false, added: 0, replaced: 0, error: '这个会话已经不在了', notes };
        // 重新生成：只记下要换掉的那批，发给模型的历史里去掉它们；真删在写回时（见文件头）
        const replaceIds = regenerate && !auto ? regenerateIds(session) : [];
        const ctx = await phonePromptFor(withoutMessageIds(session, replaceIds), { auto });
        notes = ctx.notes;
        if (notes.length) { try { onNotes?.(notes); } catch (e) { console.error(e); } }
        // 发网址：发请求之前先抓（最多 15 秒；用户点停止就整次不发）。抓不到的在 notes 里加一句，请求照发（提示里会告诉模型链接没打开）
        if (ctx.urls.length) {
            const pages = await fetchWebPages(ctx.urls, { signal: phoneGen.abort.signal });
            if (phoneGen.abort.signal.aborted) return { ok: false, added: 0, replaced: 0, aborted: true, notes };
            ctx.args.webPages = pages;
            const failed = pages.filter(p => !p.text);
            if (failed.length) {
                notes = [...notes, ...failed.map(p => `${WEB_PAGE_FAIL_NOTE}：${shortUrl(p.url)}`)];
                try { onNotes?.(notes); } catch (e) { console.error(e); }
            }
        }
        stickers = ctx.args.stickers; maxBubbles = ctx.args.preset.maxBubbles; charName = ctx.args.cards[0].name ?? '';
        const prompt = buildPhonePrompt(ctx.args);
        const opts = { stickers, maxBubbles, charName, webImage: ctx.args.webImage };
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
            // 报错里可能回显了请求内容（有的上游会）：base64 一律换掉；这次带了图就补一句「可能不能看图」
            if (!aborted) error = scrubImageData(e?.message ?? String(e));
            if (error && prompt.photos) error = photoErrorHint(error);
        }
        // 结束（或停止 / 出错）：收到多少存多少。最后一行也算写完了（不带 partial）
        const split = splitReply(text, opts);
        // 自动请求：模型回的 [不发] 行去掉（只剩它 = 不想发，下面按「什么都不写」走，但不算出错）
        const skipLines = auto ? split.bubbles.filter(isSkipBubble).length : 0;
        const bubbles = skipLines ? split.bubbles.filter(b => !isSkipBubble(b)) : split.bubbles;
        // 约定：功能开着才认、才存（关着时 splitReply 已经把标记行去掉了，这里直接丢）。认不出的整条丢掉
        const appointNow = ctx.args.now;
        const appointments = ctx.appoint ? split.appointments.map(b => parseAppointment(b, appointNow)).filter(Boolean) : [];
        await resolveWebImages(bubbles, phoneGen.abort.signal);   // [图片:关键词] 的行：搜图，把结果记进气泡（没有这种行 = 什么都不做）
        // 一个气泡都没有：什么都不写——重新生成时旧的一批也不删
        if (!bubbles.length && skipLines && !error) return { ok: true, added: 0, replaced: 0, aborted, skipped: true, notes };
        if (!bubbles.length) return { ok: false, added: 0, replaced: 0, aborted, error: error ?? (aborted ? undefined : '回复是空的'), notes };
        // 旧的一批里期间被用户删掉的 id 不算（replaceBatch 只删还在的）
        const before = await getSession(sessionId);
        const still = new Set((before?.messages ?? []).map(m => m.id));
        const replaced = replaceIds.filter(id => still.has(id)).length;
        await appendReply(sessionId, bubbles, { markAsRead: markAsRead && !auto, replaceIds, appointments, ...(auto ? { auto: true, at: auto.at } : {}) });
        return { ok: !error, added: bubbles.length, replaced, aborted, ...(error ? { error } : {}), notes };
    } catch (e) {
        return { ok: false, added: 0, replaced: 0, error: scrubImageData(e?.message ?? String(e)), notes };
    } finally {
        phoneGen.busy = false;
        phoneGen.sessionId = null;
        phoneGen.abort = null;
    }
}
