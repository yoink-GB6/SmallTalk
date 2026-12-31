// 朋友圈的数据层：内存里的缓存 + 所有写入口（2026-11-29；契约 types.js 末尾「朋友圈」一节，纯逻辑 src/phone-moments.js）。
// 界面（下一步的 Moments 页）只调这里导出的函数，不直接碰存储；生成和调度在 moments-gen.js、phone-auto.js。
//
// ── 存什么 ──
//   'phonemoments' 一条记录：全部帖子（内容）+ 这台设备的几样状态（已读到哪、今天轮了几次、谁什么时候轮过、还没发的回应请求）。
//   用户帖子的图在 'phoneimg:<id>'（和聊天图片同一种键，imagePlan kind 'photo'）。没用过朋友圈的人：没有这个键。
//
// ── 写入 ──
//   全部经 ui/state.js patchPhone（排在写入链后面、一个事务里先读再写），和手机其它数据同一套拒绝条件（phone-store.js phoneWriteBlocked：只读 / 停止保存 / 正在恢复）。
//   被拒 = 抛 Error（message 是给人看的原因）。缓存只在写成功之后才换。
//   「谁引用谁删」：每次写都比较改之前 / 之后帖子引用的图（phone-moments.js droppedMomentImages），不再被引用的在同一个事务里删掉——删帖、超出上限被裁掉的帖子都自动带上。
//
// ── 花钱的规矩（用户发帖 / 评论引发的回应请求）──
//   「还欠哪些好友的回应」落盘成待发清单（记录上的 pending），和帖子 / 评论在【同一个事务】里写；moments-gen.js 每发一个之前先把它从清单里划掉（落盘成功才发）。
//   页面刷新 / 崩溃后清单里剩下的【不续发】：第一次读进来时丢掉（控制台记一行）。所以一条帖子的每个好友最多一次请求。
//   页面开着时清单一直排着（2026-12-03）：忙就等、空了接着发，不设时限；每个好友的回应写进去就显示（不再攒到整批结束一次出现）。
//
// UI 模块之间有故意保留的循环依赖（phone-store.js ↔ 本文件 ↔ moments-gen.js）：顶层只放声明，从兄弟 ui 模块导入的函数只在函数体里调用。

import { store } from '../../store.js';
import { cardKey } from '../../migrate.js';
import { uid } from '../dom.js';
import { state, persist, patchPhone } from '../state.js';
import { phoneMem, ensurePhoneLoaded, phoneWriteBlocked, phoneWriteGuard, getImage, existingCardIds, notifyPhoneChange, setAutoSettings } from './phone-store.js';
import { drainReactions, stopReactions as stopGenReactions, reactionsBusy } from './moments-gen.js';
import { imageKey } from '../../phone-backup.js';
import { normalizeImage, usedImageIds } from '../../phone-data.js';
import { isPrivateChat } from '../../phone-kind.js';
import {
    MOMENTS_KEY, normalizeMoments, momentsEmpty, capMoments, momentsImageIds, droppedMomentImages, addUserPost, removePost, editPostText, toggleLike, addComment, removeComment,
    reactionTargets, reactionRequestCount, replyTarget, momentsUnread, latestAt, momentEvents, bumpRound, applyMomentActions, normalizePending, momentsSettings, chatMomentActions,
    commentMentionTargets, mentionJobs,
    MAX_POST_PHOTOS, PENDING_MAX,
} from '../../phone-moments.js';

/** 内存里的朋友圈。别的模块只读它；改一律走下面的函数 */
export const momMem = {
    loaded: false,
    /** @type {Object|null} 规范化过的 'phonemoments'；null = 还没有这条记录 */
    record: null,
};

const listeners = new Set();
/**
 * 订阅「朋友圈变了」（第一次读进来、写成功之后、恢复备份重读之后）。fn({what})：what = 'load' | 'change' | 'reload'。返回取消订阅的函数。
 * 同时会发一次 phone-store.js 的 onPhoneChange（what 'moments'）：未读总数（unreadTotal，Chat 图标 / 顶栏手机图标的角标）把朋友圈的未读也算进去了。
 */
export function onMomentsChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(what) {
    for (const fn of listeners) { try { fn({ what }); } catch (e) { console.error(e); } }
    try { notifyPhoneChange('moments'); } catch (e) { console.error(e); }
}

const guard = () => phoneWriteGuard();   // 三个 store 共用 phone-store.js 那一份（循环依赖：只在函数体里调用）

// ───────────────────────────── 读 ─────────────────────────────

let loading = null;

/** 第一次用到时读进来（只读一次；恢复备份后 reloadMomentsFromStore 重读）。只读标签页也能读 */
export function ensureMomentsLoaded() {
    if (!loading) loading = loadMoments().catch(e => { loading = null; throw e; });
    return loading;
}

async function loadMoments() {
    await ensurePhoneLoaded();
    momMem.record = normalizeMoments(await store.get(MOMENTS_KEY));
    momMem.loaded = true;
    // 上次没发完的回应请求（刷新 / 崩溃时还在清单里的）：【不续发】——续发更贴心，但「请求挂着时刷新」那一个可能已经发出去了，再发就是重复花钱。
    // 丢掉并记一行日志。只读标签页不写（那边的清单由写的那个标签页管）；回应正在进行时（恢复备份后的重读）不动
    const left = momMem.record?.pending?.length ?? 0;
    // （这里不能走 updateMoments：它要先等「读进来」，而现在就在读进来的过程中——会自己等自己。所以直接写一次）
    if (left && !reactionsBusy() && !phoneWriteBlocked()) {
        console.info(`[朋友圈] 上次还有 ${left} 个好友的回应请求没发完：刷新后不续发，已丢掉`);
        let next = null;
        try {
            await patchPhone([MOMENTS_KEY], ([raw]) => {
                next = null;
                const cur = normalizeMoments(raw);
                if (!cur?.pending) return [];
                const { pending: _p, ...rest } = cur;
                next = rest;
                return [momentsEmpty(rest) ? { del: MOMENTS_KEY } : { set: MOMENTS_KEY, value: rest }];
            });
            if (next) momMem.record = momentsEmpty(next) ? null : next;
        } catch (e) { console.warn('[朋友圈] 丢掉没发完的回应请求时没写成', e?.message ?? e); }
    }
    emit('load');
}

/** 恢复备份写完之后（phone-store.js reloadPhoneFromStore 调）：缓存作废、从存储重读 */
export async function reloadMomentsFromStore() {
    loading = null;
    momMem.loaded = false;
    momMem.record = null;
    await ensureMomentsLoaded();
    emit('reload');
}

/** phone-store.js 在别的事务里改了这条记录（删好友时连带删它的帖子）：缓存换成写进去的那份 */
export function adoptMoments(rec) {
    momMem.record = rec && !momentsEmpty(rec) ? rec : null;
    emit('change');
}

/**
 * 朋友圈的时间线（界面的列表）：全部帖子，新的在前；每条是规范化后的副本：
 *   {id, by: 'me'|卡 id, text, at, images?: 图片 id[], webimg?: {q, thumb?, …}, vis?: 卡 id[], likes?: [{by, at}], comments?: [{id, by, text, at, re?}]}
 * 名字 / 头像由界面按卡 id 自己取（chat-ui.js cardInfo）；图用 momentImage。只读标签页也能看。
 */
export async function listMoments() {
    await ensureMomentsLoaded();
    return structuredClone(momMem.record?.posts ?? []).reverse();
}

/** 一张帖子里的图（PhoneImage）；不在这台设备上 = null */
export const momentImage = id => getImage(id);

/**
 * 现在的好友（能参与朋友圈的）：单聊、卡还在。「对谁可见」的勾选列表、算「会发几次请求」都用它。
 * 同一张卡有好几个会话（恢复备份带来的）时只算一次。
 * @returns {Promise<{cardId: string, sessionId: string}[]>}
 */
export async function momentsFriends() {
    await ensurePhoneLoaded();
    const cards = await existingCardIds();
    const out = new Map();
    for (const [id, e] of Object.entries(phoneMem.index.sessions ?? {})) {
        const c = isPrivateChat(e) ? e.cards[0] : null;   // 群聊不是朋友圈里的角色（2026-11-30）
        if (c && cards.has(c) && !out.has(c)) out.set(c, id);
    }
    return [...out].map(([cardId, sessionId]) => ({ cardId, sessionId }));
}

/** 朋友圈的设置：{on: 每天自动「刷朋友圈」（每个好友每天最多一轮；默认开）, react: 用户发帖 / 评论后让好友回应（默认开）, keep: 最多保留几条帖子（默认 200）}。同步，读内存 */
export const momentsSettingsNow = () => momentsSettings(phoneMem.record);

/**
 * 改朋友圈的设置（存在 PhoneRecord.auto 上，和主动消息的设置同一处；当前选择：存本机、不进备份；默认值不写）。
 * @param {{on?: boolean, react?: boolean, keep?: number}} patch   on：每天自动刷朋友圈（存成 auto.moments：关 = 0，开 = 不写）；keep：最多保留几条帖子（20–2000，默认 200）；改小以后下一次写朋友圈时才裁
 */
export function setMomentsSettings(patch) {
    const p = {};
    if ('on' in patch) p.moments = patch.on === false ? 0 : 1;   // 规范化时：0 = 关（写下）、非 0 = 开（默认，不写）
    if ('react' in patch) p.react = patch.react !== false;
    if ('keep' in patch) p.keep = patch.keep;
    return setAutoSettings(p);
}

/**
 * 「发布」按钮旁边的「会发 N 次请求」：这条帖子发出去会给几个好友各发一次回应请求（反应开关关着 = 0；上限 30）。不发请求、不写东西。
 * @param {string[]|null} visibleTo   null = 所有好友；数组 = 勾了的卡 id
 */
export async function reactionCountFor(visibleTo = null) {
    const friends = (await momentsFriends()).map(f => f.cardId);
    return reactionRequestCount({ visibleTo, friends, react: momentsSettingsNow().react });
}

/** 朋友圈的未读条数（同步，读内存；还没读进来 = 0）。角色发的新帖、角色给你的帖子点赞 / 评论、角色回复你的评论 */
export const momentsUnreadCount = () => momentsUnread(momMem.record);

// ───────────────────────────── 回应到一个显示一个（2026-12-03 用户改的） ─────────────────────────────
// 以前（2026-11-30）用户发帖 / 评论之后，好友们的赞和评论攒到这一批全部结束才一次出现；现在改成到一个显示一个：
// applyActions 写进去就 emit，界面重画、未读角标即时亮。没有压着的状态了。

/** 还欠几个好友的回应请求（待发清单的长度；正在发的那一个不算） */
export const pendingReactionCount = () => momMem.record?.pending?.length ?? 0;

// ───────────────────────────── 写 ─────────────────────────────

/**
 * 改这条记录：事务里现读、规范化，交给 mutate（纯函数，返回 {rec, result?}；rec 为 null / 原对象 = 不用写）。
 * 写之前按上限裁（capMoments）；裁掉的、删掉的帖子里的图在同一个事务里删；newImages 只写最后还被引用着的。记录空了就删键。
 * @returns {Promise<any>} mutate 给的 result
 */
async function updateMoments(mutate, { newImages = [] } = {}) {
    guard();
    await ensureMomentsLoaded();
    let next = null, result, dropped = [], written = [];
    await patchPhone([MOMENTS_KEY], ([raw]) => {
        next = null; dropped = []; written = []; result = undefined;
        const cur = normalizeMoments(raw);
        const r = mutate(cur);
        result = r?.result;
        if (!r || !r.rec || r.rec === cur) return [];
        const n = capMoments(r.rec, momentsSettings(phoneMem.record).keep);
        if (JSON.stringify(n) === JSON.stringify(cur)) return [];
        next = n;
        dropped = droppedMomentImages(cur, n, usedImageIds(phoneMem.record));
        const used = momentsImageIds(n);
        written = newImages.filter(img => used.has(img.id));
        return [momentsEmpty(n) ? { del: MOMENTS_KEY } : { set: MOMENTS_KEY, value: n },
            ...written.map(img => ({ set: imageKey(img.id), value: img })), ...dropped.map(id => ({ del: imageKey(id) }))];
    });
    if (next) {
        momMem.record = momentsEmpty(next) ? null : next;
        for (const img of written) phoneMem.images.set(img.id, img);
        for (const id of dropped) phoneMem.images.delete(id);
        emit('change');
    }
    return result;
}

/**
 * 用户发一条朋友圈。photos：已经按 imagePlan({kind: 'photo'}) 处理好的图（pick-image.js fileToPhoneImage(file, 'photo') 的结果），最多 9 张；
 * visibleTo：null = 所有好友（含以后加的）；数组 = 只给勾了的这几个好友（卡 id）。帖子、图、待发的回应请求在【同一个事务】里写。
 * 反应开关开着时，写成功后接着给看得见的好友（最多 30 个）各发一次回应请求（串行、在后台；一个失败不影响下一个、不重试、不打扰；
 * 手机 / RP 正在生成时先等它们结束，不限时；2026-12-03）。这些请求是用户亲手触发的，不算每日朋友圈轮次，也不算「发了」的次数（autoUsage.sent）。
 * 被拒（只读 / 停止保存 / 正在恢复、没字也没图、图不合格、可见范围是空的）= 抛 Error。
 * @param {{text?: string, photos?: {dataUrl: string, w?: number, h?: number}[], visibleTo?: string[]|null}} spec
 * @returns {Promise<{post: Object, requests: number}>}  requests：这次排了几个回应请求
 */
export async function publishPost({ text = '', photos = [], visibleTo = null } = {}) {
    guard();
    const list = Array.isArray(photos) ? photos : [];
    if (list.length > MAX_POST_PHOTOS) throw new Error(`一条朋友圈最多 ${MAX_POST_PHOTOS} 张图`);
    const imgs = list.map(x => normalizeImage({ id: uid(), dataUrl: x?.dataUrl, w: x?.w, h: x?.h }));
    if (imgs.some(x => !x)) throw new Error('只能发 PNG、JPEG、WebP、GIF 图片');
    const friends = (await momentsFriends()).map(f => f.cardId);
    const react = momentsSettingsNow().react;
    const id = uid();
    let error = null;
    const res = await updateMoments(cur => {
        error = null;
        const a = addUserPost(cur, { id, text, images: imgs.map(x => x.id), visibleTo, at: Date.now() });
        if (a.error) { error = a.error; return null; }
        const targets = react ? reactionTargets(a.post, friends) : [];
        const rec = { ...a.rec };
        const pending = [...normalizePending(cur?.pending), ...targets.map(cardId => ({ kind: 'react', cardId, postId: a.post.id }))].slice(0, PENDING_MAX);
        if (pending.length) rec.pending = pending;
        return { rec, result: { post: a.post, requests: targets.length } };
    }, { newImages: imgs });
    if (error) throw new Error(error);
    if (res?.requests) kickReactions();
    return { post: structuredClone(res.post), requests: res.requests };
}

/** 删自己的一条朋友圈（连同评论、点赞、图；还没发的给它的回应请求一起去掉）。不是自己的 / 不在了 = 抛错 / 不写 */
export function deleteMyPost(postId) {
    return updateMoments(cur => {
        const p = cur?.posts?.find(x => x.id === postId);
        if (!p) return null;
        if (p.by !== 'me') throw new Error('只能删自己发的朋友圈');
        return { rec: removePost(cur, postId) };
    });
}

/** 改自己帖子的文字（只改字；赞 / 评论 / 图保留；不排任何好友回应、不发请求）。被拒抛带原因的 Error */
export function editMyPost(postId, text) {
    return updateMoments(cur => {
        const r = editPostText(cur, postId, text);
        if (r.error) throw new Error(r.error);
        return r.rec === cur ? null : { rec: r.rec };
    });
}

/** 点赞 / 取消点赞（用户自己）。给角色的帖子点赞【不发请求】。返回 true = 现在是赞着的 */
export async function toggleMyLike(postId) {
    const on = await updateMoments(cur => {
        if (!cur?.posts?.some(x => x.id === postId)) return null;
        const r = toggleLike(cur, postId, 'me', Date.now());
        return { rec: r.rec, result: r.on };
    });
    return !!on;
}

/**
 * 「@名字」认人用的名单（2026-12-05）：现在的好友 + 每个好友的名字（卡名；有备注名的再加一条备注名——用户在界面上看到、照着打的是备注名，模型看到的是卡名）。
 * @returns {Promise<{friends: string[], candidates: {cardId: string, name: string}[], names: Map<string, string>}>}   names：卡 id → 卡名
 */
export async function mentionRoster() {
    const fr = await momentsFriends();
    const friends = fr.map(f => f.cardId);
    const names = await cardNames(friends);
    const candidates = [];
    for (const f of fr) {
        if (names.get(f.cardId)) candidates.push({ cardId: f.cardId, name: names.get(f.cardId) });
        const title = phoneMem.index.sessions?.[f.sessionId]?.title;
        if (title && title !== names.get(f.cardId)) candidates.push({ cardId: f.cardId, name: title });
    }
    return { friends, candidates, names };
}

/**
 * 用户写一条评论（replyTo：回复的是哪条评论的 id）。写成功后（反应开关开着才排；评论和待发请求同一个事务）：
 *   - 回复的是某个角色的评论 / 评论的是角色的帖子 → 给那个角色排一次 'reply'（它是现在的好友、看得见；说满 2 次了也照排——回复用户不占上限，2026-12-31）；
 *   - 内容里 @ 到的好友（2026-12-05；合格的前 MENTION_MAX 个，和上面那个去重）→ 各排一次 'mention'（那一次的回复不再往下触发）。
 * 所以同一个角色因同一条用户评论最多一次请求；一条用户评论最多 1 + MENTION_MAX 次。
 * @returns {Promise<{comment: Object, request: boolean, requests: number}>}   request：有没有排请求（老字段）；requests：排了几个
 */
export async function addMyComment(postId, text, { replyTo } = {}) {
    guard();
    const { friends, candidates } = await mentionRoster();
    const react = momentsSettingsNow().react;
    const id = uid();
    const res = await updateMoments(cur => {
        if (!cur?.posts?.some(x => x.id === postId)) throw new Error('这条朋友圈已经不在了');
        const r = addComment(cur, postId, { id, by: 'me', text, at: Date.now(), re: replyTo });
        if (!r.comment) throw new Error('评论是空的');
        const post = r.rec.posts.find(x => x.id === postId);
        const who = react ? replyTarget(post, r.comment, friends) : null;
        const ats = react ? commentMentionTargets(post, r.comment, { friends, candidates, exclude: who ? [who] : [] }) : [];
        const jobs = [
            ...(who ? [{ kind: 'reply', cardId: who, postId, commentId: r.comment.id }] : []),
            ...ats.map(cardId => ({ kind: 'mention', cardId, postId, commentId: r.comment.id })),
        ];
        const rec = { ...r.rec };
        if (jobs.length) rec.pending = [...normalizePending(cur.pending), ...jobs].slice(0, PENDING_MAX);
        return { rec, result: { comment: r.comment, requests: jobs.length } };
    });
    if (res?.requests) kickReactions();
    return { comment: structuredClone(res.comment), request: !!res.requests, requests: res.requests ?? 0 };
}

/** 删自己的一条评论（别人回复它的那几条留着，显示成普通评论） */
export function deleteMyComment(postId, commentId) {
    return updateMoments(cur => {
        const c = cur?.posts?.find(x => x.id === postId)?.comments?.find(x => x.id === commentId);
        if (!c) return null;
        if (c.by !== 'me') throw new Error('只能删自己写的评论');
        return { rec: removeComment(cur, postId, commentId) };
    });
}

/** 标已读（打开朋友圈时）：readAt = 现在和最新一件事里晚的那个。已经是已读的不写 */
export function markMomentsRead() {
    if (!momentsUnread(momMem.record)) return Promise.resolve();
    return updateMoments(cur => {
        if (!cur) return null;
        const t = Math.max(Date.now(), latestAt(cur));
        return t > (cur.readAt ?? 0) ? { rec: { ...cur, readAt: t } } : null;
    });
}

/** 停掉还没发的回应请求（正在发的那一个也停掉；已经回来的留着）。只读标签页里什么都不做 */
export function stopReactions() { return stopGenReactions(); }

function kickReactions() {
    try { drainReactions(); } catch (e) { console.warn('[朋友圈] 回应请求没开始', e?.message ?? e); }
}

// ───────────────────────────── 给 moments-gen.js / phone-auto.js / phone-gen.js 用的 ─────────────────────────────

/** 从待发清单里划掉第一个并返回它（落盘成功才返回；清单空了 = null）。调用方拿到才发请求 */
export async function takePending() {
    let job = null;
    await updateMoments(cur => {
        job = null;
        const list = normalizePending(cur?.pending);
        if (!list.length) return null;
        job = list[0];
        const rec = { ...cur };
        if (list.length > 1) rec.pending = list.slice(1); else delete rec.pending;
        return { rec };
    });
    return job;
}

/**
 * 刚划掉的那一个没发出去（划掉到发请求之间的那一下，手机被别的请求占了）：放回清单最前面，等下一次空下来再发（2026-12-03，回应排队不丢）。
 * 只在确定没发请求时调（momentsRequest 返回 sent: false 且是「忙」）。
 */
export async function requeuePending(job) {
    await updateMoments(cur => {
        const list = normalizePending([job, ...normalizePending(cur?.pending)]).slice(0, PENDING_MAX);
        return list.length ? { rec: { ...(cur ?? { v: 1 }), pending: list } } : null;
    });
}

/** 清掉整个待发清单（停止、刷新后丢弃、模型没配好时） */
export function clearPending() {
    return updateMoments(cur => {
        if (!cur?.pending?.length) return null;
        const { pending: _p, ...rest } = cur;
        return { rec: rest };
    });
}

/** 要发一轮「刷朋友圈」之前：今天的轮次 +1、记下轮到了谁（phone-moments.js bumpRound；每个好友每天最多一轮靠它），【写成功才返回】（写失败 = 抛错 = 不发） */
export async function bumpRoundCount(cardId, now) {
    await updateMoments(cur => ({ rec: bumpRound(cur, cardId, now) }));
    return true;
}

/**
 * 一次朋友圈请求的回复解析出来的动作写进去（phone-moments.js applyMomentActions：在事务里按现读的记录再查一遍「同帖最多 2 次（回复用户的不算）」「看得见」「点过赞」）。
 * 被点到的人（2026-12-05）：这次新写的评论里回复了另一个角色、或 @ 到了好友 → 在【同一个事务】里给那几个排 'mention'（phone-moments.js mentionJobs，整次最多 MENTION_MAX 个）。
 *   【最多触发别人一次】就靠这里：kind 是 'mention'（这次请求本身就是被点到才来的）时根本不算；「让好友回应」关着也不算。排了就叫醒待发清单。
 * 只读 / 被拒 = 抛错（这次花的额度就白花了，但不会写坏东西）。返回 {posts, comments, likes, mentions}（mentions：排了几个被点到的请求）
 */
export async function applyActions(cardId, actions, { kind, now, rand }) {
    const chain = kind !== 'mention' && momentsSettingsNow().react && Array.isArray(actions) && actions.some(a => a?.type === 'comment');
    const roster = chain ? await mentionRoster() : null;
    const res = (await updateMoments(cur => {
        const r = applyMomentActions(cur, cardId, actions, { kind, now, rand, newId: uid });
        const jobs = roster && r.made.length ? mentionJobs(r.rec, r.made, roster) : [];
        const rec = jobs.length ? { ...r.rec, pending: [...normalizePending(r.rec.pending), ...jobs].slice(0, PENDING_MAX) } : r.rec;
        return { rec, result: { ...r.added, mentions: jobs.length } };
    })) ?? { posts: 0, comments: 0, likes: 0, mentions: 0 };
    if (res.mentions) kickReactions();
    return res;
}

/**
 * 聊天回复里角色答应了的朋友圈点赞 / 评论（2026-12-03，phone-moments.js「聊天里让角色去点赞 / 评论」；phone-gen.js 在气泡写成功之后调）。
 * marks：splitReply 的 momentMarks；群里每个带 from（说这行话的成员），私聊不带、用 defaultCard（会话的卡）。
 * 只有【现在的好友】（单聊、卡还在 = momentsFriends）才做：不是好友的群成员写了也悄悄不做。
 * 一个事务里按现读的记录：标记 → 动作（chatMomentActions：编号对不上 / 撞号 / 看不见 = 丢）→ applyMomentActions（同帖 2 句、已赞不重复）。
 * 不排任何回应请求（不链式触发）。被挡掉的悄悄不做；返回 {comments, likes}（测试 / 日志用）。
 */
export async function applyChatMoments(marks, { defaultCard = null, now = new Date(), rand } = {}) {
    if (!Array.isArray(marks) || !marks.length) return { comments: 0, likes: 0 };
    const friends = new Set((await momentsFriends()).map(f => f.cardId));
    const byCard = new Map();
    for (const mk of marks) {
        const cid = mk?.from ?? defaultCard;
        if (!cid || !friends.has(cid)) continue;
        if (!byCard.has(cid)) byCard.set(cid, []);
        byCard.get(cid).push(mk);
    }
    if (!byCard.size) return { comments: 0, likes: 0 };
    return (await updateMoments(cur => {
        let rec = cur;
        const added = { comments: 0, likes: 0 };
        for (const [cid, list] of byCard) {
            const actions = chatMomentActions(rec, cid, list);
            if (!actions.length) continue;
            const r = applyMomentActions(rec, cid, actions, { kind: 'react', now, rand, newId: uid });
            rec = r.rec; added.comments += r.added.comments; added.likes += r.added.likes;
        }
        return { rec, result: added };
    })) ?? { comments: 0, likes: 0 };
}

/** 卡 id → 卡名（事件行和朋友圈请求里的名字）。当前 RP 卡用内存里的，别的读存储；读不到的不放 */
export async function cardNames(ids) {
    const out = new Map();
    for (const id of new Set(ids)) {
        if (id === 'me') continue;
        const card = id === persist.cardId && state.card ? state.card : (await store.get(cardKey(id)).catch(() => null))?.card;
        if (card?.name) out.set(id, card.name);
    }
    return out;
}

/** 一条记录里出现的全部作者（卡 id） */
export function authorsOf(rec) {
    const ids = new Set();
    for (const p of rec?.posts ?? []) {
        ids.add(p.by);
        for (const c of p.comments ?? []) ids.add(c.by);
        for (const l of p.likes ?? []) ids.add(l.by);
    }
    ids.delete('me');
    return [...ids];
}

/**
 * 某个角色平时的聊天请求里要并进历史的朋友圈动态（phone-gen.js phonePromptFor 调；phone-moments.js momentEvents）。
 * 没有朋友圈 / 它一条都看不见 = []（请求和没有朋友圈时逐字节一致）。读不出来也是 []（朋友圈坏了不能让聊天发不出去）。
 */
export async function momentEventsFor(cardId, userName) {
    try {
        await ensureMomentsLoaded();
        const rec = momMem.record;
        if (!rec?.posts?.length) return [];
        return momentEvents(rec, cardId, { userName, names: await cardNames(authorsOf(rec)) });
    } catch (e) {
        console.warn('[朋友圈] 动态没读出来，这次请求不带', e?.message ?? e);
        return [];
    }
}
