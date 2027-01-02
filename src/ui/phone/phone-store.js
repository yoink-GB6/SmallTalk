// 手机数据层：内存里的缓存 + 所有写入口（契约见 types.js「手机第一步」；纯逻辑在 src/phone-data.js、src/phone-backup.js）。
// 界面（C 阶段的 Chat 应用、Settings 里的壁纸 / 表情库 / 模型、「预设」页的聊天预设一节、摘抄页）只调这里导出的函数，不直接碰存储。
//
// ── 存什么、存在哪 ──
//   'phone'            PhoneRecord（聊天预设、表情目录、三张壁纸、个人资料、手机用的模型、上次选的预设）
//   'phonechat:<id>'   一个会话；'phoneindex' 会话目录；'phoneimg:<id>' 一张图
// 内存里（phoneMem）：record、index 常驻；会话按需读进来、读过就缓存；图片按需读、缓存 data URL。
// 缓存只在【写成功之后】才换成新值：写失败时内存和存储一样，不会出现「页面上看得到、刷新就没了」。
//
// ── 写入 ──
//   每个改动立刻写（不防抖：手机里的改动都是点一下一次，不是逐字）。全部经 ui/state.js patchPhone：排在写入链后面、
//   一个事务里先读再写（会话 + 目录，需要时加 'phone' 和图片），读到的会话已经不在了就什么都不写（不复活）。
//   拒绝条件（phoneWriteBlocked，每个写入口先问）：只读标签页、停止保存之后、正在恢复备份。被拒 = 抛 Error（message 是给人看的原因），界面 toast 出来。
//   引用的卡被删了的会话（用户定的：留着、只能看）：能看、能删会话、能删 / 改收藏、能删气泡，不能发、不能重新生成、不能编辑（sessionLocked）。
//   这个「只能看」不落盘，每次按「现在存储里有哪些卡」现算（phone-data.js sessionCardsMissing）：卡从备份里回来了，会话自己就又能聊了。
//
// ── 2026-11-29 用户改的（契约 types.js「手机第一步」开头那段）──
//   一张卡一个会话（addFriend 拒绝第二个；cardsWithSession 给「添加朋友」列表用）；会话不再选 RP 人设，改成 intro + profile；
//   clearSessionMessages；聊天背景 = setWallpaper('chat', …)；输入里整行的「[表情:名字]」发成表情气泡；unreadTotal；listFavorites。
//
// ── 和 RP 的关系 ──
//   手机的键和 RP 的保存（state.js buildWrites）没有重叠；RP 正在生成（ui.busy）、切换存档（ui.switching）都不挡手机，反过来也一样。
//   恢复备份：ui/backup.js 在手机正在回复时拒绝恢复（phone-gen.js isPhoneBusy），恢复写完后调 reloadPhoneFromStore。
//
// UI 模块之间有故意保留的循环依赖（backup.js ↔ 本文件）：顶层只放声明，不调用兄弟模块的函数。

import { store } from '../../store.js';
import { uid } from '../dom.js';
import { persist, state, patchPhone, STOPPED_TEXT, readOnlyText } from '../state.js';
import { cardKey, indexKey } from '../../migrate.js';
import { makePatMessage, alreadyPatted, cleanPatSuffix } from '../../phone-pat.js';
import { cleanRpChat, linkChoices } from '../../phone-link.js';
import { isGroupChat, isPrivateChat, isAlterChat, isOneToOne, groupTarget, sessionTarget } from '../../phone-kind.js';
import { letterVideoIds, videoKey } from '../../alter-letter.js';   // Alter 收到的信（2027-01-02）
import { removeGroupMember, setGroupSettings, addGroupMembers, worldItems, itemLabel, groupCandidateList, makeNotice, planMemberMarks, makePrivateNotice, normalizeNotice, cleanGroupName, PRIVATE_NOTICE_KINDS } from '../../phone-group.js';
import { paceFloor, replyTimes, sessionLastAt } from '../../phone-pace.js';
import { unseenUserIds } from '../../phone-queue.js';
import { restoreActive } from '../backup.js';   // 循环依赖：只在函数体里调用
import {
    normalizePhoneRecord, normalizeSession, normalizeImage, normalizeChatPreset, normalizeWallpaper, normalizeProfile, newSession, sessionIndexEntry, buildPhoneIndex,
    phoneIndexValid, sortIndex, sessionCardsMissing, makeBubbles, appendMessages, editMessage, deleteMessages, truncateFrom, clearMessages,
    replaceBatch, lastBatch, toggleFavorite, editFavorites, favoriteItems, markRead, addSticker, addStickerLinks, renameSticker, setStickersFolder, removeStickers, usedImageIds,
    cardsWithSession as cardsWithSessionIn, cleanIntro, cleanMyName, newGroupSession, cleanProfileName, cleanSignature,
    DEFAULT_PRESET_ID, DEFAULT_PRESET_NAME, WALLPAPER_SLOTS, builtinPreset, stickerPart,
} from '../../phone-data.js';
import { presetLibrary, globalPresetId, effectivePresetId, ALL_RULE_IDS, normalizeChatRules } from '../../phone-data.js';
import { presetBody, cleanPresetName, uniquePresetName, presetFile, presetFileName, parsePresetFile, planPresetImport, sessionsUsing, deletePresetPlan, globalPresetPlan } from '../../phone-presets.js';
import { userParts } from '../../phone-reply.js';
import { parseTransfer, markLatestReceived, cleanReceived } from '../../phone-transfer.js';
import { parseTakeout, takeoutDelivered, markEarliestTakeoutReceived } from '../../phone-takeout.js';
import { normalizeQuote } from '../../phone-quote.js';
import { normalizeForward } from '../../phone-forward.js';   // 转发聊天记录（2026-12-15）
import { normalizeBookCtx, normalizeBookCtxLen } from '../../phone-bookctx.js';   // Reading 分享时带的前文（2026-12-20）
import { cleanBookNotes, normalizeBatchSize } from '../../reading-comments.js';   // 读书评论（2026-12-29）
import { bookPresetLibrary, builtinBookPreset, normalizeBookPreset } from '../../phone-data.js';   // 书评预设库（2026-12-30）
import { parseBookPresetFile } from '../../reading-presets.js';
import { bookPresetSig } from '../../phone-backup.js';
import { stampAnon, anonRound, newAnonRound, anonStartMessage, anonEndMessage, anonRevealList, ANON_ME } from '../../phone-anon.js';   // 群聊匿名（2026-12-17）
import { guessGate, guessOf, cleanGuessAnswer, guessStartMessage, guessEndMessage, planGuessMarks } from '../../phone-guess.js';   // 私聊猜猜看（2026-12-17）
import { cleanStickerUrl } from '../../phone-data.js';
import { normalizeMemorySettings, memorySettings, normalizeSessionMemory, withMemoryUpto, addMemoryItems, addMyMemoryItem, editMemoryItem, deleteMemoryItem, trimMemoryItems, memoryTrimMax, mergeMemoryItems } from '../../phone-memory.js';   // 聊天记忆（2026-12-20）
import { autoBaseAt, normalizeAutoSettings, bumpUsage, bumpSent } from '../../phone-auto.js';
import { CAL_KEY, normalizeCalendar, addCharEvents, removeFriendEvents, normalizeHandledUntil } from '../../phone-calendar.js';
import { adoptCalendar, reloadCalendarFromStore } from './calendar-store.js';   // 循环依赖（calendar-store 也 import 这里）：只在函数体里调用
import { photoPart, droppedPhotoIds, photoIdsOf, isPhotoMessage, MAX_PHOTOS_PER_SEND } from '../../phone-photo.js';
import { cleanAvatarDesc } from '../../phone-avatar.js';
import { PHONE_KEY, PHONE_INDEX_KEY, SESSION_PREFIX, sessionKey, imageKey, unionStickers, stickersFile, parseStickersFile, stickerLibraryFile } from '../../phone-backup.js';
import { MOMENTS_KEY, normalizeMoments, removeAuthor, momentsEmpty } from '../../phone-moments.js';
import { ensureMomentsLoaded, reloadMomentsFromStore, adoptMoments, momentsUnreadCount } from './moments-store.js';   // 循环依赖：只在函数体里调用

/** 内存里的手机数据。别的模块只读它；改一律走下面的函数 */
export const phoneMem = {
    loaded: false,
    /** @type {Object|null} PhoneRecord（规范化过）；null = 还没有这条记录 */
    record: null,
    /** @type {{sessions: Record<string, Object>}} */
    index: { sessions: {} },
    /** @type {Map<string, Object>} 读过的会话（规范化过） */
    sessions: new Map(),
    /** @type {Map<string, Object>} 读过的图（PhoneImage） */
    images: new Map(),
};

const listeners = new Set();
/**
 * 订阅「手机的数据变了」（第一次读进来、写成功之后、恢复备份重读之后）。fn({what, id?})：
 *   what = 'load'（第一次读完）| 'session'（一个会话变了，id = 会话 id；目录也跟着变了）| 'index'（会话增删）| 'record'（'phone' 记录变了）| 'reload'（恢复备份后重读）。
 * 未读数（unreadTotal）只会在 'load' / 'session' / 'index' / 'reload' 之后变：角标在这几种通知里重算即可（偷懒每次都算也行，它只是把目录里的数加起来）。
 * 返回取消订阅的函数。界面用它重画；回调出错不影响写入。
 */
export function onPhoneChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(what, id) { for (const fn of listeners) { try { fn({ what, id }); } catch (e) { console.error(e); } } }
/** 朋友圈（moments-store.js）的数据变了：发一次 what 'moments' 的通知（角标跟着重算未读总数）。Alter（alter-store.js）建会话时也用它发 'index' */
export const notifyPhoneChange = what => emit(what);

/** 现在能不能改手机里的东西：能 = null，否则是给人看的原因 */
export function phoneWriteBlocked() {
    if (persist.readOnly) return readOnlyText();   // 手机铺满全屏时看不见页面顶上的横幅：原因和办法写在这句里（state.js）
    if (persist.stopped) return STOPPED_TEXT;
    if (restoreActive()) return '正在恢复备份，请稍等';
    return null;
}
/** 写之前的闸：不能写就抛带原因的 Error。phone-store / moments-store / calendar-store 三个 store 共用这一份（各自 import 成 guard） */
export function phoneWriteGuard() { const why = phoneWriteBlocked(); if (why) throw new Error(why); }
const guard = phoneWriteGuard;

// ───────────────────────────── 读 ─────────────────────────────

let loading = null;

/** 第一次用到手机的数据时读进来（只读一次；恢复备份后 reloadPhoneFromStore 重读）。只读标签页也能读 */
export function ensurePhoneLoaded() {
    if (!loading) loading = loadAll().catch(e => { loading = null; throw e; });
    return loading;
}

/** 一个事务里读出这些键（同一时刻的快照） */
async function readKeys(keys) {
    let values = [];
    await store.transact(keys, v => { values = v; return []; });
    return values;
}

async function loadAll() {
    const keys = await store.keys('');
    const sessionIds = keys.filter(k => k.startsWith(SESSION_PREFIX)).map(k => k.slice(SESSION_PREFIX.length));
    const [rec, idx] = await readKeys([PHONE_KEY, PHONE_INDEX_KEY]);
    phoneMem.record = normalizePhoneRecord(rec, { newId: uid });
    if (phoneIndexValid(idx, sessionIds)) {
        phoneMem.index = await repairGroupFlags(idx);
    } else {
        // 目录丢了 / 对不上：把所有会话读一遍重建（同 archive.js loadIndex）。有写权限就顺手写回去，写不成也不要紧（下次再建）
        const raws = await readKeys(sessionIds.map(sessionKey));
        const good = raws.map((r, i) => (r && r.id === sessionIds[i] ? r : null)).filter(Boolean);
        phoneMem.index = buildPhoneIndex(good);
        for (const s of good.map(normalizeSession).filter(Boolean)) phoneMem.sessions.set(s.id, s);
        if (sessionIds.length && !phoneWriteBlocked()) {
            const next = phoneMem.index;
            patchPhone([PHONE_INDEX_KEY], () => [{ set: PHONE_INDEX_KEY, value: next }]).catch(e => console.warn('重建手机会话目录没写成', e?.message ?? e));
        }
    }
    phoneMem.loaded = true;
    // 角标（未读总数）要在第一次读完时画出来；恢复后的重读由 reloadPhoneFromStore 发 'reload'，这里不重复发
    if (!reloading) emit('load');
    // 朋友圈（2026-11-29）：顺手读进来（只读；未读数也算进角标）。读完它自己发 'moments' 通知；不等它
    if (!reloading) ensureMomentsLoaded().catch(e => console.warn('朋友圈的数据没读出来', e?.message ?? e));
}
let reloading = false;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 启动时对一下目录里的「群」标记（2026-11-30 复核后）：【数据以会话记录为准，目录只是缓存】。
 * 离线缓存没更新的旧页面写回目录条目时会丢掉 group: true（旧代码不认识这个字段），而「一卡一私聊」、删好友的 stillFriend、主动消息 / 日历 / 群消息并进私聊都只信目录。
 * 只读【可疑】的条目的会话记录，不把所有会话都读一遍：没有群标记、而且 cards 不是恰好一张（多成员的群）、或者同一张卡有两个以上没标记的单卡条目（一卡一私聊被破坏，
 * 多半是只剩一个成员的群丢了标记；恢复备份也可能造成，那时读两条记录而已）。记录上有 group 对象 = 补回条目（照 sessionIndexEntry 重算）。
 * 补完顺手写回目录（写不成不要紧，下次启动再补）。群在两边同时丢标记又只剩一个成员、且那张卡只有这一个单卡条目——认不出来，也不会误判成两个私聊（和以前版本一样）。
 */
async function repairGroupFlags(idx) {
    const ents = Object.entries(idx.sessions ?? {});
    const single = new Map();
    // Alter 的条目（2027-01-02）没有卡：带着 alter 标记的不算可疑；标记被旧页面写丢了的，同群标记一样从会话记录补回
    for (const [, e] of ents) if (!e?.group && Array.isArray(e?.cards) && e.cards.length === 1) single.set(e.cards[0], (single.get(e.cards[0]) ?? 0) + 1);
    const sus = ents.filter(([, e]) => !e?.group && !isAlterChat(e) && (!Array.isArray(e?.cards) || e.cards.length !== 1 || single.get(e.cards[0]) > 1)).map(([id]) => id);
    if (!sus.length) return idx;
    try {
        const raws = await readKeys(sus.map(sessionKey));
        const fixed = {};
        raws.forEach((r, i) => {
            if (!r || r.id !== sus[i] || (!isObj(r.group) && !isAlterChat(r))) return;
            const ns = normalizeSession(r);
            if (ns && (isGroupChat(ns) || isAlterChat(ns))) { fixed[ns.id] = sessionIndexEntry(ns); phoneMem.sessions.set(ns.id, ns); }
        });
        const ids = Object.keys(fixed);
        if (!ids.length) return idx;
        if (!phoneWriteBlocked()) {
            patchPhone([PHONE_INDEX_KEY], ([cur]) => {
                const base = cur?.sessions ?? {};
                const upd = Object.fromEntries(ids.filter(id => base[id] && !base[id].group && !isAlterChat(base[id])).map(id => [id, fixed[id]]));
                return Object.keys(upd).length ? [{ set: PHONE_INDEX_KEY, value: { ...cur, sessions: { ...base, ...upd } } }] : [];
            }).catch(e => console.warn('补回手机会话目录里的群标记没写成', e?.message ?? e));
        }
        return { ...idx, sessions: { ...idx.sessions, ...fixed } };
    } catch (e) {
        console.warn('核对目录里的群标记没成', e?.message ?? e);
        return idx;
    }
}

/** 恢复备份写完之后：缓存全部作废、从存储重读，通知界面 */
export async function reloadPhoneFromStore() {
    dropAllAlts();   // 翻页候选只在内存：恢复备份后全清（恢复中写入被挡，候选里的图来不及删的留成孤儿）
    loading = null;
    phoneMem.loaded = false;
    phoneMem.record = null;
    phoneMem.index = { sessions: {} };
    phoneMem.sessions.clear();
    phoneMem.images.clear();
    reloading = true;
    try { await ensurePhoneLoaded(); } finally { reloading = false; }
    await reloadMomentsFromStore().catch(e => console.warn('朋友圈的数据没重读出来', e?.message ?? e));
    // 日历（2026-11-30）：同样重读（恢复进来的事项、会话的 handledUntil = 恢复那一刻，不触发请求）
    await reloadCalendarFromStore().catch(e => console.warn('日历没重读出来', e?.message ?? e));
    emit('reload');
}

/**
 * 全部会话的未读条数之和（桌面 Chat 图标、顶栏手机图标的角标）。同步：只把内存里目录的 unread 加起来；还没读进来 = 0
 * （界面启动时调一次 ensurePhoneLoaded，读完会发 'load' 通知）。
 */
export function unreadTotal() {
    let n = 0;
    for (const e of Object.values(phoneMem.index.sessions)) n += Number.isFinite(e?.unread) && !isAlterChat(e) ? e.unread : 0;   // Alter 不在 Chat 里，它的红点另算（alter-store.js）
    return n + momentsUnreadCount();   // 朋友圈的未读（2026-11-29）也算进 Chat 图标 / 顶栏手机图标的角标
}

/** 一个会话（规范化过）；不在了 = null */
export async function getSession(id) {
    await ensurePhoneLoaded();
    if (phoneMem.sessions.has(id)) return phoneMem.sessions.get(id);
    const raw = await store.get(sessionKey(id));
    const s = raw && raw.id === id ? normalizeSession(raw) : null;
    if (s) phoneMem.sessions.set(id, s);
    return s;
}

/** 一张图（PhoneImage）；不在了 / 坏了 = null */
export async function getImage(id) {
    if (!id) return null;
    if (phoneMem.images.has(id)) return phoneMem.images.get(id);
    const raw = await store.get(imageKey(id));
    const img = raw && raw.id === id ? normalizeImage(raw) : null;
    if (img) phoneMem.images.set(id, img);
    return img;
}

/**
 * 把一个表情的图填进 <img>（表情包库、聊天室表情页、聊天气泡、收藏都走这里，「按表情取图」只有这一个入口）：
 * 有 url 的表情（从列表导入，图不在本机）直接指向那个网址——不带 referrer（no-referrer；<img> 没设 crossorigin，cookie 照浏览器默认规则带）、懒加载；否则读本机的图（'phoneimg:<id>'）。
 * 图读不到 / 网址加载失败 → 调 onLost()（各处自己换成「图丢了」的占位；onLost 里换掉节点即可）。
 * @param {HTMLImageElement} img
 * @param {{id: string, url?: string}} sticker   目录项
 * @param {(img: HTMLImageElement) => void} onLost
 */
export function loadStickerImg(img, sticker, onLost) {
    if (sticker?.url) {
        img.referrerPolicy = 'no-referrer';
        img.loading = 'lazy';
        img.addEventListener('error', () => onLost(img), { once: true });
        img.src = sticker.url;
        return;
    }
    getImage(sticker?.id).then(x => { if (x) img.src = x.dataUrl; else onLost(img); }, () => onLost(img));
}

/** 现在存储里有哪些卡 id（判断会话是不是「只能看」用） */
export async function existingCardIds() {
    return new Set((await store.keys('card:')).map(k => k.slice('card:'.length)));
}

/**
 * 会话列表（Chat 应用的首页、搜索、朋友圈的好友、Reading「发给…」）：目录里的每一项 + id + locked（引用的卡不在了 = 只能看），置顶的在前、然后新的在前。
 * Alter 的会话不在里面（它不算好友，types.js「补记：Alter」）。
 * @returns {Promise<Array<Object>>}
 */
export async function listSessions() {
    await ensurePhoneLoaded();
    const cards = await existingCardIds();
    return sortIndex(phoneMem.index).filter(([, e]) => !isAlterChat(e)).map(([id, e]) => ({ id, ...e, locked: sessionCardsMissing(e, cards).length > 0 }));
}

/** 这个会话现在能不能聊：能 = null，否则是原因（卡被删了） */
export async function sessionLocked(sessionOrId) {
    const s = typeof sessionOrId === 'string' ? await getSession(sessionOrId) : sessionOrId;
    if (!s) return '这个会话已经不在了';
    return sessionCardsMissing(s, await existingCardIds()).length ? '这个会话用到的角色卡已经删了：会话留着能看，但不能再聊' : null;
}

/** 有几个会话用到这张卡（删卡的确认框里说一句） */
export async function sessionsUsingCard(cardId) {
    await ensurePhoneLoaded();
    return Object.values(phoneMem.index.sessions).filter(e => Array.isArray(e.cards) && e.cards.includes(cardId)).length;
}

// ───────────────────────────── 会话的写 ─────────────────────────────

/** 目录里换掉 / 去掉一个会话的条目。tx 里读到的目录形状不对时用内存里那份当底子 */
function indexWith(idx, id, entry) {
    const base = idx && typeof idx === 'object' && idx.sessions && typeof idx.sessions === 'object' ? idx.sessions : phoneMem.index.sessions;
    const sessions = { ...base };
    if (entry) sessions[id] = entry; else delete sessions[id];
    return { sessions };
}

/**
 * 改一个会话：事务里现读、规范化、交给 mutate（纯函数，返回新会话；返回 null / 原对象 = 不用写）。会话和目录一起写。
 * 聊天图片（2026-11-29，types.js「发图片」）「谁引用谁删」：改之前引用、改之后不再引用的图片（phone-photo.js droppedPhotoIds）在【同一个事务】里删掉——
 *   删气泡、从这条往后全删、清空聊天记录都自动带上，不用各自记得删图。被表情 / 壁纸 / 头像指着的 id 不删（兜底）。
 * newImages：这次要一起写进去的新图（发图片时），只在会话真的写了的时候写。
 * calendar（2026-11-30）：要和这个会话在【同一个事务】里一起改的日历（'phonecal'）：calendar(现读的日历记录, 改完的会话) 返回新记录（原对象 = 不用改；null = 删键）。只在会话真的写了的时候写。
 * extra（2027-01-02，只有 alter-store.js 用）：{key, ops(现读的值)}——另一条记录和会话在【同一个事务】里一起改。mutate 的第二个参数是它现读的值，会话真的写了才调 ops 拿要写的。
 * @param {string} id
 * @param {(s: Object, extraValue?: any) => Object|null} mutate
 * @param {{newImages?: Object[], calendar?: (rec: Object|null, next: Object) => Object|null, extra?: {key: string, ops: (value: any) => Object[]}}} [o]
 * @returns {Promise<Object|null>} 写完之后的会话（没写就是读到的那份；会话不在了 = null）
 */
export async function updateSession(id, mutate, { newImages = [], calendar = null, alts = null, extra = null } = {}) {
    guard();
    await ensurePhoneLoaded();
    let result = null, index = null, dropped = [], calNext, before = null;
    const wrote = await patchPhone([sessionKey(id), PHONE_INDEX_KEY, ...(calendar ? [CAL_KEY] : []), ...(extra ? [extra.key] : [])], ([raw, idx, ...more]) => {
        const calRaw = calendar ? more[0] : undefined, extraRaw = extra ? more.at(-1) : undefined;
        result = null; index = null; dropped = []; calNext = undefined; before = null;
        const s = raw && raw.id === id ? normalizeSession(raw) : null;
        if (!s) return [];
        result = s; before = s;
        const next0 = mutate(s, extraRaw);
        if (!next0 || next0 === s) return [];
        // 群聊匿名（2026-12-17，phone-anon.js stampAnon）：这个群开着匿名时，这一次新写进来的消息盖上代号、匿名期间新进群的人补抽代号。
        // 放在这里（所有改会话的写都经过它）而不是各个写函数里：发消息、回复、重新生成、拍一拍、加人、转发进来的……一处都不会漏。没开匿名 = 原对象
        // 猜猜看（2026-12-17，phone-guess.js guessGate）：进行中那一局的开始卡片不在了（删了 / 清空 / 往后全删 / 重新生成换掉了）= 局跟着没。没有局 = 原对象
        const next = guessGate(stampAnon(s, next0));
        result = next;
        index = indexWith(idx, id, sessionIndexEntry(next));
        // 内存里的翻页候选（altMem）还引用着的图先不删；重说 / 翻页这一次（alts）被换下的那批里的图也先不删（它们马上进候选）。候选被清掉时 releaseAltImages 再删
        const keep = new Set([...usedImageIds(phoneMem.record), ...altImageIds(id)]);
        if (alts) for (const x of photoIdsOf(s)) keep.add(x);
        dropped = droppedPhotoIds(s, next, keep);
        const calOps = [];
        if (calendar) {
            const cur = normalizeCalendar(calRaw);
            const n = calendar(cur, next);
            if (n !== cur) { calNext = n; calOps.push(n ? { set: CAL_KEY, value: n } : { del: CAL_KEY }); }
        }
        return [{ set: sessionKey(id), value: next }, { set: PHONE_INDEX_KEY, value: index },
            ...newImages.map(img => ({ set: imageKey(img.id), value: img })), ...dropped.map(x => ({ del: imageKey(x) })), ...calOps,
            ...droppedVideoOps(s, next), ...(extra ? extra.ops(extraRaw) : [])];
    });
    if (result) phoneMem.sessions.set(id, result); else phoneMem.sessions.delete(id);
    if (wrote) {
        phoneMem.index = index;
        for (const img of newImages) phoneMem.images.set(img.id, img);
        for (const x of dropped) phoneMem.images.delete(x);
        if (calNext !== undefined) adoptCalendar(calNext);
        // 翻页候选（只在内存，见下面「最后一批回复的候选」）：重说 / 翻页这一次由 alts 给出新的候选；别的写 = 最后一批变了就清掉
        // 这次先留着没删的图（换下那批里的）如果最后没进候选，也在 setAlts 里一起释放
        // alts 返回 undefined = 这次其实没换最后一批（比如重说只回了隐藏标记）：照别的写处理
        const ne = alts ? alts(altMem.get(id) ?? null, before, result) : undefined;
        if (ne !== undefined) setAlts(id, ne, result, before ? [...photoIdsOf(before)] : []);
        else checkAlts(id, result);
        emit('session', id);
        // 群里有人被移出 / 退群 / 加回（这一次新写进来的通知条）→ 在它自己的私聊里也留一条（见下面）。失败不影响群的写入
        if (before && result && isGroupChat(result)) await noteMembersPrivately(before, result).catch(e => console.warn('[群聊] 没能通知被移出 / 加回的成员', e?.message ?? e));
    } else if (!result) dropAlts(id);
    return result;
}

/** Alter 收到的信里的视频（2027-01-02）：同图片「谁引用谁删」——改之前有、改之后没有的，同一个事务删掉。next = null：整个会话删了 */
function droppedVideoOps(s, next) {
    const still = new Set(next ? letterVideoIds(next) : []);
    return letterVideoIds(s).filter(x => !still.has(x)).map(x => ({ del: videoKey(x) }));
}

/**
 * 通知被移出 / 加回的人（2026-12-20，phone-group.js「通知被移出 / 加回的人」）：群会话这一次写之后，新出现的 removed / left / join 通知条里的每个成员，
 * 在【它和用户的私聊会话】里追加一条同样的通知（notice.pv）。放在 updateSession 的写成功之后（所有改群的路径都经过它：手动加人 / 移人、演绎里的 [踢出] / [退群] / [拉进群]），一处不漏。
 * 没有私聊会话就不写、不新建；不发请求；system 行不算未读。同一条群通知（pv.src）已经写过就跳过（翻页候选把旧批换回来时不会重复）。
 */
async function noteMembersPrivately(before, after) {
    const had = new Set(before.messages.map(m => m.id));
    const fresh = after.messages.filter(m => m.role === 'system' && !had.has(m.id)).map(m => ({ m, nt: normalizeNotice(m.notice) }))
        .filter(x => x.nt && !x.nt.pv && PRIVATE_NOTICE_KINDS.includes(x.nt.kind));
    if (!fresh.length) return;
    const gname = cleanGroupName(after.group?.name);
    for (const { m, nt } of fresh) {
        for (const cardId of nt.cards) {
            const privId = Object.entries(phoneMem.index.sessions ?? {}).find(([, e]) => isPrivateChat(e) && e.cards[0] === cardId)?.[0];
            if (!privId) continue;
            let wrote = false;
            await updateSession(privId, s => {
                wrote = false;
                if (s.messages.some(x => x.role === 'system' && normalizeNotice(x.notice)?.pv?.src === m.id)) return s;
                const note = makePrivateNotice({ id: uid(), kind: nt.kind, cardId, groupName: gname, src: m.id, at: paceFloor(s, m.at) });
                wrote = true;
                return appendMessages(s, [note], { now: new Date(), newId: uid });
            });
            // 通知条写成了：告诉订阅者（chat-room.js），它再决定要不要让这个角色立刻私聊用户（见 phone-group.js memberPingNote）。这里不发请求
            if (wrote) for (const fn of nudgeFns) { try { fn({ sessionId: privId, kind: nt.kind, cardId, groupName: gname }); } catch (e) { console.error(e); } }
        }
    }
}
const nudgeFns = new Set();
/** 订阅「某个成员的私聊里刚写了一条被移出 / 加回群的通知」：回调 {sessionId, kind, cardId, groupName}（chat-room.js 用它排「要不要私聊用户」的请求）。返回取消订阅 */
export function onMemberNudge(fn) { nudgeFns.add(fn); return () => nudgeFns.delete(fn); }

// ───────────────────────────── 最后一批回复的候选（2026-12-17，types.js「补记：最后一批回复的候选」；只在内存） ─────────────────────────────
// 重说成功后，被换下的那批消息对象留在这里；翻页 = 再做一次「替换最后一批」的写（把当前批换成目标候选，换下来的进候选）。
// 存储里永远只有正显示的那一批，形状和以前一样（没有任何新字段）：刷新 / 关掉重开 / 换设备 = 候选没了（用户接受的）。
// 只保留到「下一句话」：每次写会话之后核对最后一批（id 和原文逐条相同）还是不是记下的那批，不是（接了新消息、删 / 改 / 截掉这批、清空）= 清掉。
// 会话 id → {batches: PhoneMessage[][]（不含正显示的那批，按生成先后）, cur: 正显示的那批在全部里的位置, snap: [[id, content]]（正显示那批的快照）}
const altMem = new Map();
/** 最多留几批（含正显示的那批） */
export const ALTS_MAX = 20;
const batchSnap = s => { const msgs = s?.messages ?? []; return lastBatch(msgs).map(i => [msgs[i].id, msgs[i].content]); };
const sameSnap = (a, b) => a.length === b.length && a.every((x, k) => x[0] === b[k][0] && x[1] === b[k][1]);
/** 一个会话的候选里引用着的图（图片气泡、答案卡片上的图） */
function altImageIds(id) {
    const e = altMem.get(id);
    return e ? e.batches.flatMap(b => [...photoIdsOf({ messages: b })]) : [];
}
function setAlts(id, entry, s, extra = []) {
    const old = [...altImageIds(id), ...extra];
    if (entry && entry.batches.length && lastBatch(s?.messages ?? []).length) altMem.set(id, { ...entry, snap: batchSnap(s) });
    else altMem.delete(id);
    releaseAltImages(id, old);
}
function dropAlts(id) {
    if (!altMem.has(id)) return;
    const old = altImageIds(id);
    altMem.delete(id);
    releaseAltImages(id, old);
}
function checkAlts(id, s) {
    const e = altMem.get(id);
    if (e && !(s && sameSnap(e.snap, batchSnap(s)))) dropAlts(id);
}
/**
 * 候选不再引用的图：会话本身（现读）也不引用、别的候选也不引用、表情 / 壁纸 / 头像也不指着 = 删掉（另一个小事务，失败只记日志）。
 * 只读 / 停止保存 / 恢复中不删（留成孤儿：孤儿图不导出、也不自动删，同 phone-data.js orphanImageIds 的说明）
 */
function releaseAltImages(id, ids) {
    const left = new Set(altImageIds(id));
    const cand = [...new Set(ids)].filter(x => !left.has(x));
    if (!cand.length || phoneWriteBlocked()) return;
    let gone = [];
    patchPhone([sessionKey(id), ...cand.map(imageKey)], ([raw]) => {
        const s = raw && raw.id === id ? normalizeSession(raw) : null;
        const used = new Set([...(s ? photoIdsOf(s) : []), ...usedImageIds(phoneMem.record)]);
        gone = cand.filter(x => !used.has(x));
        return gone.map(x => ({ del: imageKey(x) }));
    }).then(() => { for (const x of gone) phoneMem.images.delete(x); }, e => console.warn('翻页候选的图没删成', e?.message ?? e));
}

/**
 * 重说写成之后的候选（appendReply 的 alts）：before 里 replaceIds 还在的那几条（按原顺序）= 换下来的旧批；
 * 原来就有对着这批的候选（记下的快照就是旧批）= 旧批插回它原来的位置，否则从这一批重新开始；新的一批排在最后、成为正显示的。
 * 总批数超过 ALTS_MAX 丢最旧的。旧批一条都不在了 / 结果里旧批还在（这次没替换）= undefined（照别的写处理）
 */
function stashedAlts(prev, before, after, replaceIds) {
    const want = new Set(replaceIds);
    const old = (before?.messages ?? []).filter(m => want.has(m.id));
    if (!old.length || !after || after.messages.some(m => want.has(m.id))) return undefined;
    const snap = old.map(m => [m.id, m.content]);
    const full = prev && sameSnap(prev.snap, snap) ? [...prev.batches.slice(0, prev.cur), old, ...prev.batches.slice(prev.cur)] : [old];
    while (full.length > ALTS_MAX - 1) full.shift();
    return { batches: full, cur: full.length };
}

/**
 * 同一批回复接上后半截之后的候选（appendReply 的 extend，查书「再问一次」）：原来的候选对着的正是写之前的最后一批（前半截）→ 原样留着
 * （setAlts 会把快照换成写之后的整批）；对不上 / 本来没有 = undefined（照别的写处理：最后一批变了就清）
 */
function extendedAlts(prev, before) {
    if (!prev || !before || !sameSnap(prev.snap, batchSnap(before))) return undefined;
    return { batches: prev.batches, cur: prev.cur };
}

/** 恢复备份重读 / 删会话之后：候选全清（图按规矩释放） */
function dropAllAlts() { for (const id of [...altMem.keys()]) dropAlts(id); }

/** 翻页器上的「n / m」：没有候选 = null；有 = {n: 正显示第几批（1 起）, m: 一共几批} */
export function replyAltsOf(id) {
    const e = altMem.get(id);
    return e ? { n: e.cur + 1, m: e.batches.length + 1 } : null;
}

/** 候选里第 t 批（0 起，在全部 m 批里；正显示的那批不在 batches 里）的消息；t 就是当前 = null */
export function replyAltBatch(id, t) {
    const e = altMem.get(id);
    if (!e || !Number.isInteger(t) || t < 0 || t > e.batches.length || t === e.cur) return null;
    return e.batches[t < e.cur ? t : t - 1];
}

/**
 * 翻页：显示第 target 批（0 起）。= 一次「替换最后一批」的写（replaceBatch：当前批换成目标候选里存着的消息对象，同一次写），换下来的那批进候选。
 * 不发请求、不动任何计数；写回的是已经解析好的消息，【隐藏标记不会再执行一遍】；附带行为和重说一样（换下的那批上的收藏跟着没、开始卡片被换下 = 局结束）。
 * 只读 / 停止保存 / 正在恢复被闸门挡（抛带原因的错）；没有候选 / 越界 / 就是当前那批 / 最后一批和记下的对不上 = 不写。会话正开着，顺手标已读。
 */
export async function flipReplyAlt(id, target) {
    const e = altMem.get(id);
    const pick = replyAltBatch(id, target);
    if (!e || !pick) return getSession(id);
    let cut = null;
    return updateSession(id, s => {
        cut = null;
        const idx = lastBatch(s.messages);
        if (!idx.length || !sameSnap(e.snap, batchSnap(s)) || altMem.get(id) !== e) return s;
        cut = idx.map(i => s.messages[i]);
        return markRead(replaceBatch(s, cut.map(m => m.id), pick, { now: new Date(), newId: uid }));
    }, { alts: prev => {
        if (!cut || prev !== e) return undefined;
        const full = [...e.batches.slice(0, e.cur), cut, ...e.batches.slice(e.cur)];
        return { batches: full.filter((_, k) => k !== target), cur: target };
    } });
}

/** 调 updateSession 之前先确认会话能聊（卡还在） */
async function requireUnlocked(id) {
    const why = await sessionLocked(id);
    if (why) throw new Error(why);
}

/**
 * 哪些卡已经有会话（「添加朋友」只列这之外的卡；一张卡只有一个会话，用户 2026-11-29 定的）。按内存里的目录算。
 * @returns {Promise<Set<string>>}
 */
export async function cardsWithSession() {
    await ensurePhoneLoaded();
    return cardsWithSessionIn(phoneMem.index);
}

/**
 * 加好友 = 新建一个会话（单聊一张卡）。【一个事务】里：建会话（带 intro）+ intro 非空时把它作为第一个用户气泡写进去 + 目录 +（需要时）上次选的预设。
 * 之后要不要请求一次回复由界面决定（调 phone-gen.js phoneReply）。
 * 拒绝（抛 Error，message 是给人看的原因）：只读 / 停止保存 / 正在恢复（phoneWriteBlocked）；卡已经不在了；这张卡已经有会话了
 *   （在事务里按现读的目录再查一次，两次点击连着来也只会建一个）。
 * presetId：不给 / 'default' = 默认聊天预设；也记成「上次选的预设」（PhoneRecord.lastPresetId，当前选择）。
 * intro：好友验证消息（去首尾空白、最长 500 字；空 = 不写、也不加气泡）。
 * @param {{cardId: string, intro?: string, presetId?: string}} spec
 * @returns {Promise<Object>} 新会话
 */
export async function addFriend({ cardId, intro, presetId, myName, rpChat }) {
    // rpChat（2026-12-09，phone-link.js）：「添加朋友」页选的关联存档（这张卡的存档 id）；不选 = 不关联、不写
    guard();
    await ensurePhoneLoaded();
    if (!(await existingCardIds()).has(cardId)) throw new Error('这张角色卡已经不在了');
    const ALREADY = '已经加过这个好友了（一张角色卡只有一个会话）';
    if (cardsWithSessionIn(phoneMem.index).has(cardId)) throw new Error(ALREADY);
    const s = newSession({ id: uid(), cardId, intro, presetId, myName, rpChat, now: new Date(), newId: uid });
    let index = null, record = null;
    const want = presetId && presetId !== DEFAULT_PRESET_ID ? presetId : null;
    await patchPhone([PHONE_INDEX_KEY, PHONE_KEY], ([idx, rec]) => {
        // 事务里现读的目录：内存里那份可能落后（比如上一次加好友还在排队）。抛错 = 整个事务不写
        if (idx && typeof idx === 'object' && cardsWithSessionIn(idx).has(cardId)) throw new Error(ALREADY);
        index = indexWith(idx, s.id, sessionIndexEntry(s));
        const ops = [{ set: sessionKey(s.id), value: s }, { set: PHONE_INDEX_KEY, value: index }];
        record = null;
        const r = normalizePhoneRecord(rec, { newId: uid }) ?? { v: 1 };
        if ((r.lastPresetId ?? null) !== want) {
            record = { ...r };
            if (want) record.lastPresetId = want; else delete record.lastPresetId;
            ops.push({ set: PHONE_KEY, value: record });
        }
        return ops;
    });
    phoneMem.sessions.set(s.id, s);
    phoneMem.index = index;
    if (record) phoneMem.record = record;
    emit('index');
    return s;
}

/**
 * 删一个会话（连同它的收藏和聊天图片：图片气泡引用的图在同一个事务里删掉，2026-11-29）。卡被删了的会话也能删。
 * 日历（2026-11-30，types.js「Calendar」）：同样在删好友时，只属于它的事项删掉、几个好友的去掉它，「所有好友」的留着（removeFriendEvents）。
 * 朋友圈（2026-11-29，types.js「朋友圈」）：删的是这张卡最后一个会话（= 删好友）时，它发的朋友圈（连同下面的评论）、它在别人帖子下的评论和点赞、
 *   给它的待发回应请求在【同一个事务】里一起去掉（phone-moments.js removeAuthor；角色的帖子没有本机存的图，不涉及删图）。
 */
export async function deleteSession(id) {
    guard();
    await ensurePhoneLoaded();
    await ensureMomentsLoaded().catch(() => {});
    // 群聊（2026-11-30，types.js「群聊」）：删好友（这张卡最后一个私聊）时把它从所有群里移除。要改的群按内存里的目录先挑出来，事务里现读核对
    const old0 = phoneMem.index.sessions[id];
    const cardId0 = isPrivateChat(old0) ? old0.cards[0] : null;
    const groupIds = cardId0 ? Object.entries(phoneMem.index.sessions).filter(([gid, e]) => gid !== id && isGroupChat(e) && e.cards?.includes(cardId0)).map(([gid]) => gid) : [];
    let index = null, dropped = [], moments, cal, groupsChanged = [], groupsGone = [];
    await patchPhone([PHONE_INDEX_KEY, sessionKey(id), MOMENTS_KEY, CAL_KEY, ...groupIds.map(sessionKey)], ([idx, raw, momRaw, calRaw, ...groupRaws]) => {
        index = indexWith(idx, id, null);
        moments = undefined; cal = undefined; groupsChanged = []; groupsGone = [];
        // 会话记录事务里现读：坏记录（读不出来）就没有图可删，照样把记录和目录条目删掉
        const s = raw && raw.id === id ? normalizeSession(raw) : null;
        dropped = s ? droppedPhotoIds(s, null, usedImageIds(phoneMem.record)) : [];
        const ops = [{ del: sessionKey(id) }, { set: PHONE_INDEX_KEY, value: index }, ...dropped.map(x => ({ del: imageKey(x) })), ...(s ? droppedVideoOps(s, null) : [])];
        const old = phoneMem.index.sessions[id];
        const cardId = isPrivateChat(s) ? s.cards[0] : (!s && isPrivateChat(old) ? old.cards[0] : null);
        // 同一张卡还有别的私聊（恢复备份带来的）：它还是好友，朋友圈 / 日历 / 群都不动
        const stillFriend = cardId && Object.values(index.sessions).some(e => isPrivateChat(e) && e.cards[0] === cardId);
        const cur = normalizeMoments(momRaw);
        if (cardId && !stillFriend && cur) {
            const next = removeAuthor(cur, cardId);
            if (next !== cur) { moments = next; ops.push(momentsEmpty(next) ? { del: MOMENTS_KEY } : { set: MOMENTS_KEY, value: next }); }
        }
        // 日历（2026-11-30）：只属于它的事项删掉、几个好友的去掉它；「所有好友」的留着。删的是群：给这个群的事项同样处理（对象是 'g:<会话 id>'）。同一个事务
        let curCal = normalizeCalendar(calRaw);
        const targets = [];
        if (cardId && !stillFriend) targets.push(cardId);
        if (isGroupChat(s ?? old)) targets.push(groupTarget(id));
        // 群：删好友时把它从这些群里移除；移到一个成员都不剩的群一起删掉（连同它的图、给它的事项）——界面在删好友的确认框里说了会这样
        if (cardId && !stillFriend) {
            groupRaws.forEach((gr, i) => {
                const g = gr && gr.id === groupIds[i] ? normalizeSession(gr) : null;
                if (!isGroupChat(g) || !g.cards.includes(cardId)) return;
                const next = removeGroupMember(g, cardId);
                if (next.cards.length) {
                    groupsChanged.push(next);
                    index = indexWith(index, next.id, sessionIndexEntry(next));
                    ops.push({ set: sessionKey(next.id), value: next });
                } else {
                    groupsGone.push(g.id);
                    index = indexWith(index, g.id, null);
                    const gd = droppedPhotoIds(g, null, usedImageIds(phoneMem.record));
                    dropped.push(...gd);
                    ops.push({ del: sessionKey(g.id) }, ...gd.map(x => ({ del: imageKey(x) })));
                    targets.push(groupTarget(g.id));
                }
            });
            ops[1] = { set: PHONE_INDEX_KEY, value: index };
        }
        if (curCal && targets.length) {
            let next = curCal;
            for (const t of targets) next = next ? removeFriendEvents(next, t) : next;
            if (next !== curCal) { cal = next; ops.push(next ? { set: CAL_KEY, value: next } : { del: CAL_KEY }); }
        }
        return ops;
    });
    phoneMem.sessions.delete(id);
    dropAlts(id);   // 翻页候选（内存）跟着没，候选里的图一起删
    for (const gid of groupsGone) dropAlts(gid);
    for (const g of groupsChanged) phoneMem.sessions.set(g.id, g);
    for (const gid of groupsGone) phoneMem.sessions.delete(gid);
    for (const x of dropped) phoneMem.images.delete(x);
    phoneMem.index = index;
    if (moments !== undefined) adoptMoments(moments);
    if (cal !== undefined) adoptCalendar(cal);
    emit('index');
    for (const g of groupsChanged) emit('session', g.id);
}

/**
 * 删好友之前问一句用：这张卡在哪些群里、其中哪些群删掉它之后就一个成员都不剩（会一起删掉）。按内存里的目录算。
 * @returns {Promise<{groups: string[], emptied: string[]}>}  会话 id
 */
export async function groupsAffectedByUnfriend(cardId) {
    await ensurePhoneLoaded();
    const still = Object.values(phoneMem.index.sessions).filter(e => isPrivateChat(e) && e.cards[0] === cardId).length > 1;
    if (still) return { groups: [], emptied: [] };
    const groups = Object.entries(phoneMem.index.sessions).filter(([, e]) => isGroupChat(e) && e.cards?.includes(cardId));
    return { groups: groups.map(([id]) => id), emptied: groups.filter(([, e]) => e.cards.length === 1).map(([id]) => id) };
}

// ───────────────────────────── 群聊（2026-11-30，types.js「群聊」） ─────────────────────────────

/**
 * 建群 / 加人的候选：现在存储里有的全部卡（2026-12-03：没加好友的也能拉进群）。好友（有私聊、卡还在）在前、没加好友的在后（phone-group.js groupCandidateList）。
 * 「是不是好友」不存，按目录里有没有它的私聊现算。{cardId, sessionId: string|null, friend: boolean}[]
 */
export async function groupCandidates() {
    await ensurePhoneLoaded();
    return groupCandidateList(phoneMem.index, await existingCardIds());
}

/** 这些卡里有哪个已经不在了：有 = 抛错（建群、加人能选任何还在的卡，好友不好友都行） */
async function requireCards(cardIds) {
    const ok = await existingCardIds();
    if (cardIds.some(id => !ok.has(id))) throw new Error('有一张角色卡已经不在了');
}

/**
 * 建群：成员 = 选的卡（2–9 个，卡都要还在；好友和没加好友的都行，2026-12-03）；name、intro（我的介绍：非空时作为第一个用户气泡）、勾选（noDesc / noWi，默认全勾 = 不写）。
 * 没加好友的成员只存在于群里：不建私聊；之后在「添加朋友」里加它才有私聊（它在群期间的群消息照 group.spans 并进私聊）。
 * 一个事务：会话 + 目录。之后要不要请求一次回复由界面决定（同加好友）。
 * @param {{cardIds: string[], name?: string, intro?: string, noDesc?: string[], noWi?: string[]}} spec
 * @returns {Promise<Object>} 新会话
 */
export async function createGroup(spec) {
    guard();
    await ensurePhoneLoaded();
    const cardIds = [...new Set(spec?.cardIds ?? [])];
    await requireCards(cardIds);
    const now = new Date();
    const s0 = newGroupSession({ id: uid(), cardIds, name: spec.name, intro: spec.intro, myName: spec.myName, noDesc: spec.noDesc, noWi: spec.noWi, now, newId: uid });
    // 群通知（2026-12-03）：开头一条「A、B、C加入了群聊」（时间 = 建群那一刻），我的介绍（有的话）排在它后面 +1 毫秒。建群【不发】请求（这条只是记录）
    const notice = makeNotice({ id: uid(), kind: 'join', cards: s0.cards, names: await cardNames(s0.cards), at: now.getTime() });
    const s = { ...s0, messages: [notice, ...s0.messages.map(m => ({ ...m, at: m.at + 1 }))] };
    let index = null;
    await patchPhone([PHONE_INDEX_KEY], ([idx]) => {
        index = indexWith(idx, s.id, sessionIndexEntry(s));
        return [{ set: sessionKey(s.id), value: s }, { set: PHONE_INDEX_KEY, value: index }];
    });
    phoneMem.sessions.set(s.id, s);
    phoneMem.index = index;
    emit('index');
    return s;
}

/** 改群设定（群名、不进提示的成员描述、没勾的世界书条目）。给了哪样改哪样；之后的请求就按新的来。不动 updatedAt */
export function setGroupOptions(id, patch) {
    return updateSession(id, s => (isGroupChat(s) ? setGroupSettings(s, patch) : s));
}

/** 往群里加人（卡还在、还不在群里；好友不好友都行，2026-12-03；最多 9 个成员）。新成员照常记在群区间 group.spans（不管是不是好友） */
export async function addGroupMembersTo(id, cardIds) {
    await requireCards(cardIds);
    const names = new Map((await cardNames(cardIds)).map((n, i) => [cardIds[i], n]));
    let err = null;
    const r = await updateSession(id, s => {
        err = null;
        if (!isGroupChat(s)) return s;
        // 群通知（2026-12-03）：进群时刻和通知的时间都用「不早于会话最后一条 + 1 秒」（phone-pace.js paceFloor）——
        // 最后一批回复的时间可能比真实时间超前几分钟，新成员不该因此「看见」进群之前那批气泡（group.spans 按时间比）
        const t = paceFloor(s, Date.now());
        const x = addGroupMembers(s, cardIds, t);
        if (x.error) { err = x.error; return s; }
        const added = x.session.cards.filter(c => !s.cards.includes(c));
        if (!added.length) return x.session;
        const notice = makeNotice({ id: uid(), kind: 'join', cards: added, names: added.map(c => names.get(c) ?? ''), at: t });
        return appendMessages(x.session, [notice], { now: new Date(), newId: uid });
    });
    if (err) throw new Error(err);
    return r;
}

/**
 * 从群里移除一个成员：它以前说过的话留着。移到一个都不剩时【不在这里删群】，抛错让界面先确认、再调 deleteSession（用户定的：自动删群要先确认）。
 */
export async function removeGroupMemberFrom(id, cardId) {
    const cur = await getSession(id);
    if (isGroupChat(cur) && cur.cards.length === 1 && cur.cards[0] === cardId) throw new Error('群里只剩这一个成员了：要移除就删除群聊');
    const [name] = await cardNames([cardId]);
    return updateSession(id, s => {
        if (!isGroupChat(s) || !s.cards.includes(cardId) || (s.cards.length === 1 && s.cards[0] === cardId)) return s;
        // 群通知（2026-12-03）：通知时间 t = 不早于会话最后一条 + 1 秒；它的离开时刻 = t + 1（在群区间是「加入（含）到离开（不含）」）——
        //   它之前那批可能超前于真实时间的气泡仍在它的区间里（不会突然「看不见」自己说过的话），它也看得到自己被移出这一条，之后的消息（≥ t + 1 秒）看不到
        const t = paceFloor(s, Date.now());
        const next = removeGroupMember(s, cardId, t + 1);
        return appendMessages(next, [makeNotice({ id: uid(), kind: 'removed', cards: [cardId], names: [name], at: t })], { now: new Date(), newId: uid });
    });
}

/**
 * 群聊匿名（2026-12-17，phone-anon.js；types.js「补记：群聊匿名」）：开启一轮。
 * 一次写：group.anon = 新抽的对照表（用户 'me' + 现在每个成员，同一轮不重复，避开成员的名字）+ 一条「匿名已开启」通知条。
 * 已经开着 / 不是群 = 什么都不写。卡删了的群（只能看）不让开（requireUnlocked）。只读 / 停止保存 / 正在恢复被 updateSession 的闸门挡。
 * 不发请求（开个匿名不该花钱；角色等用户下一句话时才看到规则）。
 */
export async function startAnon(id) {
    await requireUnlocked(id);
    const cur = await getSession(id);
    const avoid = isGroupChat(cur) ? (await cardNames(cur.cards)).filter(Boolean) : [];
    return updateSession(id, s => {
        if (!isGroupChat(s) || anonRound(s)) return s;
        const at = paceFloor(s, Date.now());
        const next = { ...s, group: { ...s.group, anon: newAnonRound(s.cards, { at, avoid }) } };
        return appendMessages(next, [anonStartMessage({ id: uid(), at })], { now: new Date(), newId: uid });
    });
}

/**
 * 结束这一轮：reveal = true 时落一张揭晓卡片（谁是谁，名字是这一刻的：用户 = 这个群的「我的姓名」→ 手机网名 →「我」，成员 = 卡名），否则只落「匿名已结束」通知条；
 * 然后清掉 group.anon。已经发出去的消息上的代号（PhoneMessage.anon）不动——回看那一段仍是面具。没开着 = 什么都不写。卡删了的群也能结束。
 */
export async function endAnon(id, { reveal = false } = {}) {
    const cur = await getSession(id);
    const round = anonRound(cur);
    if (!round) return cur;
    const ids = Object.keys(round.map).filter(k => k !== ANON_ME);
    const names = new Map();
    if (reveal) (await cardNames(ids)).forEach((n, i) => names.set(ids[i], n));
    return updateSession(id, s => {
        const r = anonRound(s);
        if (!r) return s;
        const me = s.myName || phoneMem.record?.profile?.name || '我';
        const list = reveal ? anonRevealList(r, s.cards, k => (k === ANON_ME ? me : names.get(k) || '已删除的角色')) : null;
        const { anon: _a, ...group } = s.group;
        const at = paceFloor(s, Date.now());
        return appendMessages({ ...s, group }, [anonEndMessage({ id: uid(), at, reveal: list })], { now: new Date(), newId: uid });
    });
}

/** 这些卡现在的名字（群通知写入时的兜底文字用；读不到 = ''）。当前 RP 卡用内存里的 */
async function cardNames(ids) {
    const out = [];
    for (const id of ids) {
        const card = id === persist.cardId && state.card ? state.card : (await store.get(cardKey(id)).catch(() => null))?.card ?? null;
        out.push(typeof card?.name === 'string' ? card.name : '');
    }
    return out;
}

/**
 * 建群 / 群设定页的世界书勾选列表：这些成员能用到的条目（和私聊同一个函数逐成员取），去重后的。
 * 卡：是当前 RP 卡就用内存里的，否则读存储（同 phone-gen.js）。
 * @param {string[]} cardIds
 * @returns {Promise<{keys: string[], label: string, sources: {cardId: string, book?: string}[]}[]>}
 */
export async function groupWorldChoices(cardIds) {
    const members = [];
    for (const id of cardIds) {
        const card = id === persist.cardId && state.card ? state.card : (await store.get(cardKey(id)).catch(() => null))?.card ?? null;
        members.push({ id, card });
    }
    return worldItems(members, state.books).map(it => ({ keys: [...it.keys], label: itemLabel(it), sources: it.sources.map(x => ({ ...x })) }));
}

/**
 * 改会话的设置：intro（好友验证消息；'' = 去掉）、presetId（null / '' = 跟全局默认；界面走 setSessionPreset）、title（'' = 去掉，显示卡名）、pinned、
 * autoMsg（这个好友的主动消息开关，2026-11-29：false = 关；true = 开，开是默认、不写字段）。
 * 改 intro 只改「每次发送都带上的那段」，不动加好友时写进去的那个气泡。
 * 不动 updatedAt（不算「消息变了」）。卡被删了的会话也能改。
 * @param {string} id
 * @param {{intro?: string, myName?: string, presetId?: string|null, title?: string, pinned?: boolean, autoMsg?: boolean}} patch
 */
export function setSessionOptions(id, patch) {
    return updateSession(id, s => {
        const next = { ...s };
        if ('intro' in patch) { const t = cleanIntro(patch.intro); if (t) next.intro = t; else delete next.intro; }
        if ('myName' in patch) { const t = cleanMyName(patch.myName); if (t) next.myName = t; else delete next.myName; }
        // presetId（2026-12-05）：null / '' = 跟全局默认（不写）；'default' 也是明确的选择（全局默认换成别的套时可以单独选回默认）
        if ('presetId' in patch) { if (patch.presetId) next.presetId = patch.presetId; else delete next.presetId; }
        if ('title' in patch) { const t = String(patch.title ?? '').trim(); if (t) next.title = t; else delete next.title; }
        if ('pinned' in patch) { if (patch.pinned) next.pinned = true; else delete next.pinned; }
        if ('autoMsg' in patch) { if (patch.autoMsg === false) next.autoMsg = false; else delete next.autoMsg; }
        // 群聊记忆（私聊开关）：false = 关（写 false）；true = 开（删字段）；群会话上忽略（不写）
        if ('groupMem' in patch) { if (patch.groupMem === false && isPrivateChat(s)) next.groupMem = false; else delete next.groupMem; }
        // 关联的 RP 存档（2026-12-09，phone-link.js）：存档 id = 关联；null / '' = 不关联（删字段）。只有私聊有，群聊上一律不写
        if ('rpChat' in patch) { const v = cleanRpChat(patch.rpChat); if (v && isPrivateChat(s)) next.rpChat = v; else delete next.rpChat; }
        // 带哪几本书的书评（2026-12-29）：书 id 的数组；空 = 不带（删字段）。只有私聊有，群聊上一律不写
        if ('bookNotes' in patch) { const v = cleanBookNotes(patch.bookNotes); if (v && isPrivateChat(s)) next.bookNotes = v; else delete next.bookNotes; }
        return JSON.stringify(next) === JSON.stringify(s) ? s : next;
    });
}

/**
 * 「关联存档」选择里列的存档（2026-12-09）：这张卡的存档目录（'index:<cardId>'，只有名字和时间，不读整份存档）。
 * 当前 RP 卡用内存里的目录（persist.index，草稿不在里面）。读不出来 = []（只剩「不关联」）。
 * @returns {Promise<{id: string, name: string}[]>}
 */
export async function rpChatChoices(cardId) {
    if (!cardId) return [];
    const idx = cardId === persist.cardId && persist.index ? persist.index : await store.get(indexKey(cardId)).catch(() => null);
    return linkChoices(idx);
}

/**
 * 用户拍了拍角色（2026-12-09，phone-pat.js；聊天室里双击对方头像）：往会话里写一条拍一拍通知（role 'system' + pat），【不发请求】。
 * toCard：被拍的那张卡（私聊 = 这个好友；群 = 那个成员，必须还在群里）。私聊带上角色自己的后缀（PhoneSession.patSuffix），群里不带。
 * 显示名：私聊 = 备注 > 卡名；群 = 卡名（写进 content 的那一刻的；界面上按现在的名字现拼）。时间同用户发消息（不早于会话最后一条 + 1 秒）。
 */
export async function patFriend(id, toCard) {
    await requireUnlocked(id);
    const [name] = await cardNames([toCard]);
    let ok = false;
    const r = await updateSession(id, s => {
        ok = false;
        if (!toCard || !s.cards.includes(toCard)) return s;
        const now = new Date();
        const priv = isPrivateChat(s);
        const disp = (priv && s.title) || name;
        const m = makePatMessage({ id: uid(), from: 'me', to: toCard, suffix: priv ? s.patSuffix : undefined, at: paceFloor(s, now.getTime()), nameOf: () => disp });
        if (!m) return s;
        ok = true;
        return markRead(appendMessages(s, [m], { now, newId: uid }));
    });
    if (!ok) throw new Error('拍不到 TA 了');
    return r;
}

/**
 * 角色拍用户的通知（appendReply 用）：pats = [{from: 卡 id, name: 显示名}]；suffix = 我的后缀（PhoneRecord.profile.patSuffix）。
 * 重新生成时，被换掉的那批前面已经有这个人拍过的就不再拍（alreadyPatted）。at0 = 第一条的时间，之后每条 +1 毫秒
 */
function patNotices(s, pats, replaceIds, at0) {
    const suffix = cleanPatSuffix(phoneMem.record?.profile?.patSuffix);
    const out = [];
    for (const p of pats) {
        if (alreadyPatted(s.messages, replaceIds, p.from) || out.some(x => x.pat.from === p.from)) continue;
        const m = makePatMessage({ id: uid(), from: p.from, to: 'me', suffix, at: at0 + out.length, nameOf: () => p.name });
        if (m) out.push(m);
    }
    return out;
}

/** 角色自己的拍一拍后缀（[拍一拍后缀:…]）：只动私聊；'' = 清掉；null = 没写 = 原对象 */
function withPatSuffix(s, sfx) {
    if (sfx === null || sfx === undefined || !isPrivateChat(s)) return s;
    const v = cleanPatSuffix(sfx);
    if ((s.patSuffix ?? undefined) === v) return s;
    if (v) return { ...s, patSuffix: v };
    const { patSuffix: _p, ...rest } = s;
    return rest;
}

/**
 * 猜猜看（2026-12-17，phone-guess.js）：回复里的 [出题:…] / [揭晓] 按现读的会话排（planGuessMarks），卡片（role assistant，带同一个 gen：重新生成时和这批气泡一起被换掉）
 * 插在 msgs 里标记指的位置。只在私聊。返回 {msgs, guess}：guess = undefined（局不用动）| null（结束了）| 新开的局（mid = 开始卡片的 id）。
 * 现在进行中的局如果它的开始卡片正要被重新生成换掉（replaceIds），当作没有局（随后 guessGate 也会把它去掉）。
 * @param {Object} s   现读的会话
 * @param {Object[]} msgs   这批新消息（私聊里和气泡一一对应）
 * @param {{kind: string, answer?: string, index: number}[]} marks
 * @param {string[]} replaceIds
 * @param {{gen: string, at: number}} o   at = 没有后续气泡时卡片的时间
 */
function withGuessCards(s, msgs, marks, replaceIds, { gen, at }) {
    if (!marks.length || !isOneToOne(s)) return { msgs, guess: undefined };
    let cur = guessOf(s);
    if (cur && replaceIds.includes(cur.mid)) cur = null;
    const plan = planGuessMarks(cur, marks);
    if (!plan.cards.length) return { msgs, guess: undefined };
    const cards = plan.cards.map(c => ({ ...c, id: uid(), index: Math.max(0, Math.min(msgs.length, Number.isInteger(c.index) ? c.index : msgs.length)) }));
    const out = [];
    let startMsg = null;
    for (let i = 0; i <= msgs.length; i++) {
        for (const c of cards) {
            if (c.index !== i) continue;
            // 时间：前面有消息 = 它 + 1 毫秒；这批的最前面 = 下一个气泡 - 1 毫秒；一个气泡都没有 = 给的 at（气泡之间隔着秒级，顺序不会乱）
            const t = out.length ? out[out.length - 1].at + 1 : i < msgs.length ? msgs[i].at - 1 : at;
            const m = c.kind === 'start' ? guessStartMessage({ id: c.id, by: 'char', at: t }) : guessEndMessage({ id: c.id, by: 'char', at: t, answer: c.answer });
            if (gen) m.gen = gen;
            if (plan.next && c === cards[plan.next.startCard]) startMsg = m;
            out.push(m);
        }
        if (i < msgs.length) out.push(msgs[i]);
    }
    const guess = plan.next && startMsg ? { by: 'char', answer: plan.next.answer, at: startMsg.at, mid: startMsg.id } : plan.changed ? null : undefined;
    return { msgs: out, guess };
}

/** 会话的 guess 换成 g（undefined = 不动；null = 去掉） */
function withGuess(s, g) {
    if (g === undefined) return s;
    if (g) return { ...s, guess: g };
    if (s.guess === undefined) return s;
    const { guess: _g, ...rest } = s;
    return rest;
}

/**
 * 用户出题（猜猜看 A，2026-12-17）：会话上记下这一局（by 'me'，谜底文字 + 可选一张图）+ 一张开始卡片（role user，卡片上没有谜底），同一次写。【不发请求】（界面接着 startReply）。
 * img = {dataUrl, w, h}（pick-image.js fileToPhoneImage 处理过的，和发图片同一套）→ 存成新的一条 phoneimg:，guess.img 指过去；文字和图至少有一样。
 * 只在私聊；已经有进行中的局 = 拒绝（抛错）。卡删了 / 只读 / 停止保存 / 正在恢复被挡。
 */
export async function startGuess(id, { answer = '', img = null } = {}) {
    await requireUnlocked(id);
    const a = cleanGuessAnswer(answer);
    let image = null;
    if (img) {
        image = normalizeImage({ id: uid(), dataUrl: img.dataUrl, w: img.w, h: img.h });
        if (!image) throw new Error('只能用 PNG、JPEG、WebP、GIF 图片');
    }
    if (!a && !image) throw new Error('谜底要写几个字或者选一张图');
    let why = '';
    const r = await updateSession(id, s => {
        why = '';
        if (!isOneToOne(s)) { why = '只有私聊里能玩'; return s; }
        if (guessOf(s)) { why = '已经有一局在进行了'; return s; }
        const now = new Date();
        const at = paceFloor(s, now.getTime());
        const mid = uid();
        const next = { ...s, guess: { by: 'me', answer: a, ...(image ? { img: image.id } : {}), at, mid } };
        return markRead(appendMessages(next, [guessStartMessage({ id: mid, by: 'me', at })], { now, newId: uid }));
    }, { newImages: image ? [image] : [] });
    if (why) throw new Error(why);
    return r;
}

/**
 * 用户揭晓自己出的题：一张答案卡片（role user，谜底 + 图），去掉会话上的局，同一次写。图从会话的 guess 挪到卡片上（同一个 id，不删不复制）。
 * 【不发请求】（界面接着 startReply：这一次模型才看到谜底）。没有进行中的、用户出题的局 = 抛错。
 */
export async function revealGuess(id) {
    await requireUnlocked(id);
    let why = '';
    const r = await updateSession(id, s => {
        why = '';
        const g = guessOf(s);
        if (!g || g.by !== 'me') { why = '这一局已经结束了'; return s; }
        const now = new Date();
        const at = paceFloor(s, now.getTime());
        const { guess: _g, ...rest } = s;
        return markRead(appendMessages(rest, [guessEndMessage({ id: uid(), by: 'me', at, answer: g.answer, img: g.img })], { now, newId: uid }));
    });
    if (why) throw new Error(why);
    return r;
}

/**
 * 用户中止角色出的题（小面板「中止游戏」，2026-12-17 用户定的）：直接出一张角色这边的答案卡片（guess.stopped: true，写谜底），去掉会话上的局，同一次写。
 * 【不发请求】、不问确认：用户下次说话时模型从历史里那行「对方中止了游戏」看到。卡片算已读（用户自己点出来的）。没有进行中的、角色出题的局 = 抛错。
 */
export async function abortGuess(id) {
    await requireUnlocked(id);
    let why = '';
    const r = await updateSession(id, s => {
        why = '';
        const g = guessOf(s);
        if (!g || g.by !== 'char') { why = '这一局已经结束了'; return s; }
        const now = new Date();
        const at = paceFloor(s, now.getTime());
        const { guess: _g, ...rest } = s;
        return markRead(appendMessages(rest, [guessEndMessage({ id: uid(), by: 'char', at, answer: g.answer, stopped: true })], { now, newId: uid }));
    });
    if (why) throw new Error(why);
    return r;
}

/**
 * 用户发消息：输入框的文字按「一行一个气泡」（PHONE_CHOICES.sendMode）加进去。空输入不加（界面接着调 phone-gen.js phoneReply = 「让 TA 接着说」）。
 * 整行恰好是「[表情:名字]」且库里有这个名字的那一行发成表情气泡（phone-reply.js userParts，2026-11-29）；库里没有的照普通文字。
 * photos（2026-11-29，types.js「发图片」）：已经按 imagePlan({kind: 'photo'}) 处理好的图 {dataUrl, w?, h?}[]（pick-image.js fileToPhoneImage 的结果），一次最多 MAX_PHOTOS_PER_SEND 张。
 *   每张一个图片气泡，按数组顺序排在文字气泡【前面】；所有图和所有气泡在同一个事务里写（图换新 id，气泡里只存 id）。只有图没有字也行。
 *   任何一张不合格（不是 PNG / JPEG / WebP / GIF）、或超过上限 = 整次不写。photo（单张）是旧写法，等于 photos: [photo]。
 * @param {string} id
 * @param {string} text
 * @param {{photos?: {dataUrl: string, w?: number, h?: number}[], photo?: {dataUrl: string, w?: number, h?: number}}} [o]
 * @returns {Promise<Object>} 写完的会话
 */
export async function sendUserText(id, text, { photos, photo, payBy, quote, bookCtx } = {}) {
    // bookCtx（2026-12-20，phone-bookctx.js）：Reading 分享时带的前文 {title, before}。和引用一样只挂在这次发出的【第一个普通文字气泡】上；形状不对 = 不带
    // quote（2026-12-15，phone-quote.js）：引用的那条消息 {id, role, from?, text}。只挂在这次发出的【第一个普通文字气泡】上（表情 / 转账 / 外卖 / 图片气泡不带）；
    //   没有文字气泡（只发了图 / 表情）= 不带。形状不对（normalizeQuote）= 当没引用
    // payBy（2026-12-09，亲属卡）：用了谁的亲属卡（卡主的卡 id）。只记在这次写进去的转账气泡上（转账弹框发的就是一行转账），别的气泡不带
    await requireUnlocked(id);
    let parts = userParts(text, phoneMem.record?.stickers ?? []);
    if (typeof payBy === 'string' && payBy) parts = parts.map(p => (!p.sticker && !p.image && parseTransfer(p.content) ? { ...p, payBy } : p));
    const qt = normalizeQuote(quote);
    if (qt) { const k = parts.findIndex(p => !p.sticker && !p.image && !parseTransfer(p.content) && !parseTakeout(p.content)); if (k >= 0) parts = parts.map((p, i) => (i === k ? { ...p, quote: qt } : p)); }
    const bc = normalizeBookCtx(bookCtx);
    if (bc) { const k = parts.findIndex(p => !p.sticker && !p.image && !parseTransfer(p.content) && !parseTakeout(p.content)); if (k >= 0) parts = parts.map((p, i) => (i === k ? { ...p, bookCtx: bc } : p)); }
    const list = Array.isArray(photos) ? photos : photo ? [photo] : [];
    if (list.length > MAX_PHOTOS_PER_SEND) throw new Error(`一次最多发 ${MAX_PHOTOS_PER_SEND} 张图片`);
    const imgs = list.map(x => normalizeImage({ id: uid(), dataUrl: x?.dataUrl, w: x?.w, h: x?.h }));
    if (imgs.some(x => !x)) throw new Error('只能发 PNG、JPEG、WebP、GIF 图片');
    parts.unshift(...imgs.map(x => photoPart(x.id)));
    if (!parts.length) return getSession(id);
    const now = new Date();
    // 时间单调（2026-12-03，phone-pace.js）：不早于会话最后一条 + 1 秒——上一批回复的时间可能比真实时间超前，用户马上回话时他的气泡照样排在后面
    // makeBubbles 不认 payBy：建完再按下标补上（parts 和气泡一一对应）
    const build = s => { const b = makeBubbles('user', parts, { newId: uid, now: paceFloor(s, now.getTime()) }); return b.map((m, i) => (parts[i].payBy ? { ...m, payBy: parts[i].payBy } : m)); };
    return updateSession(id, s => markRead(appendMessages(s, build(s), { now, newId: uid })), { newImages: imgs });
}

/**
 * 用户把别的会话里选中的几条转发到这个会话（2026-12-15，phone-forward.js「转发聊天记录」）：写【一条】用户消息，content 是空串，带 forward 快照。
 * 写入口和平时发消息一样：卡删了的会话不让发（requireUnlocked）、只读 / 停止保存 / 正在恢复被闸门挡（updateSession 里的 guard）；时间不早于会话最后一条 + 1 秒（paceFloor）。
 * 不顺手标已读：目标会话可能不是用户正开着的那个，里面没看过的回复不该因为转发了一条就算看过了（sendUserText 标已读是因为那个会话就开在眼前）。
 * 让对方回（花额度）是界面接着调 startReply 的事，和平时发消息一样，这里只管写。
 * @param {string} id   目标会话
 * @param {{from: string, items: {role: string, name: string, text: string}[]}} forward
 * @returns {Promise<Object>} 写完的会话
 */
export async function sendForward(id, forward) {
    await requireUnlocked(id);
    const fw = normalizeForward(forward);
    if (!fw) throw new Error('没有可以转发的消息');
    const now = new Date();
    return updateSession(id, s => appendMessages(s, makeBubbles('user', [{ content: '', forward: fw }], { newId: uid, now: paceFloor(s, now.getTime()) }), { now, newId: uid }));
}

/** 用户从表情面板发一个表情 */
export async function sendUserSticker(id, stickerId) {
    await requireUnlocked(id);
    await ensurePhoneLoaded();
    const st = (phoneMem.record?.stickers ?? []).find(s => s.id === stickerId);
    if (!st) throw new Error('这个表情已经不在了');
    const now = new Date();
    return updateSession(id, s => markRead(appendMessages(s, makeBubbles('user', [stickerPart(st)], { newId: uid, now: paceFloor(s, now.getTime()) }), { now, newId: uid })));
}

/**
 * 把一批回复的气泡接到会话末尾（phone-gen.js 在回复结束 / 停止时调）。parts 是 splitReply 的 bubbles。
 * 不检查卡在不在：生成开始时检查过，这一刻卡被删了也照样把已经花了额度的回复存下来。
 * markAsRead：会话正开着（用户看得到）时传 true。
 * replaceIds：重新生成时要替换掉的旧气泡 id（phone-data.js regenerateIds）。删旧的和接新的在【同一次】写里（replaceBatch）；
 *   期间用户已经删掉的 id 就跳过。parts 为空时什么都不做——旧的一批也不删（失败 / 空回复不能把旧回复弄丢）。
 * 主动消息 / 日历事项（2026-11-29，types.js「主动消息、约定」）：
 *   at：这批气泡想要的时间（模拟的 / 事项到点的时间；不给 = 现在）。在事务里按【现读的】会话再夹一次（phone-auto.js autoBaseAt：不早于最后一条、不早于已读位置），顺序不会乱；
 *   auto：气泡标上 auto: true（数「连着主动发了几批没回」用）；
 *   calendarMarks（2026-11-30，types.js「Calendar」）：这次回复里角色订的事项（phone-calendar.js parseCalendarMark 的结果），和气泡在【同一个事务】里存进日历（给这个会话的卡）。parts 为空时同样不存。
 * 头像（2026-11-29，types.js「头像」）：
 *   avatar：角色在这次回复里换了聊天头像——{img: PhoneImage（新 id，另存的一份）, desc?} = 换上；{clear: true} = 换回角色卡的头像。
 *     和气泡在同一次写里；旧头像图（不再被这个会话引用）由 updateSession 在同一个事务里删掉。parts 为空时同样不换。
 *   avatarSeen：这次请求带了「对方刚换了头像」的提醒（值 = 那次换头像的时间）：记到会话上，下一次就不再带。
 */
export function appendReply(id, parts, { gen = uid(), markAsRead = false, replaceIds = [], at = null, auto = false, calendarMarks = [], avatar = null, avatarSeen = 0, members = null, receipt = false, takeoutReceipt = false, kin = null, seen = null, pats = [], patSuffix = null, guessMarks = [], extend = false } = {}) {
    // extend（2026-12-20，查书「再问一次」的第二次写，phone-gen.js 给）：这批气泡接在【同一批】后面（调用方传同一个 gen，lastBatch 认成一批，↻ 整批换掉）。
    //   只多做一件事：翻页候选（altMem）原来对着的就是这批的前半截 → 候选留着，快照换成整批（不然接上后半截会被当成「最后一批变了」清掉）。
    //   不给 / false = 和以前完全一样
    // guessMarks（2026-12-17，phone-guess.js「猜猜看」）：[{kind: 'start'|'end', answer?, index}]——这次回复里的 [出题:…] / [揭晓]（index = 插在这批第几个气泡前面）。
    //   在【这个事务里】按现读的会话排（withGuessCards）：开局 / 结束和气泡一起写，卡片在标记的位置。只有标记没有气泡也写。只有平时的请求 / 重新生成给（phone-gen.js 判断）
    const gMarks = Array.isArray(guessMarks) ? guessMarks.filter(m => m && (m.kind === 'start' || m.kind === 'end')) : [];
    // pats（2026-12-09，phone-pat.js「拍一拍」）：[{from: 卡 id, name: 显示名}]——这次回复里 [拍一拍] 的人；在同一次写里各写一条拍一拍通知，放在这批新气泡的【最前面】
    //   （「阿明 拍了拍你」再接它说的话；最后一条仍是回复，↻ 照常能用），只有标记没有气泡也写（接在末尾）。只有平时的请求 / 重新生成给（phone-gen.js 判断）。
    // patSuffix：[拍一拍后缀:…] 设的角色后缀（'' = 清掉；null = 没写）；只动私聊
    const patList = Array.isArray(pats) ? pats.filter(p => typeof p?.from === 'string' && p.from) : [];
    const patSfx = typeof patSuffix === 'string' ? patSuffix : null;
    // kin（2026-12-09，phone-transfer.js「亲属卡」）：'bind' = 这个私聊记上 kinCard（绑定时间）、'unbind' = 去掉；和气泡同一次写，只有标记没有气泡也写。群会话不动
    // seen（2026-12-03）：这次请求拼提示时会话里的消息 id（Set）。写回时现读的会话里不在其中的用户消息 = 请求没看到的，记到新气泡的 unseen 上
    // receipt（2026-12-03，phone-transfer.js）：回复里有 [收款] 标记 → 在同一次写里把「最近一条还没领取的、我发的转账」标成已领取（没有就忽略）；只有标记没有气泡也写
    // members（2026-12-03，phone-group.js「演绎里的成员变动」）：{marks, idOf: {称呼: 卡 id}, names: {卡 id: 称呼}, cardIds: Set} —— 只有用户亲手发消息的那次群聊回复（不是重新生成）才给。
    //   在【这个事务里】按现读的会话排（planMemberMarks）：变动和气泡一起写，通知条在它出现的位置；被踢 / 退群的人这批里后面的话丢掉。只有标记没有气泡也写。
    const marks = members?.marks?.length && at == null ? members.marks : [];
    // takeoutReceipt（2026-12-03，phone-takeout.js）：回复里有 [收到外卖] → 同一次写里把「这次请求看到了的、已到送达时间的、还没确认的最早一单」标成已确认；没有就忽略
    if (!parts.length && !marks.length && !receipt && !takeoutReceipt && !kin && !patList.length && patSfx === null && !gMarks.length) return getSession(id);
    const now = new Date();
    const newImages = avatar?.img ? [avatar.img] : [];
    return updateSession(id, s => {
        // 时间（2026-12-03，phone-pace.js）：
        //   给了 at（主动消息 / 日历：模拟的 / 到点的时间）：照旧 autoBaseAt 夹一次，再保证不早于会话最后一条 + 1 秒；同一批每条 +1 毫秒（和以前一样）；
        //   没给（平时的回复、成员变动后的接话、重新生成）：按「读消息 + 打字」的节奏错开（replyTimes），基准 = max(现在, 被换掉那批的第一条)，
        //   「会话最后一条」不算要被换掉的那批；一批总跨度 ≤ 3 分钟，会话已经超前 ≥ 5 分钟时不错开。
        const skip = replaceIds.length ? new Set(replaceIds) : null;
        let msgs;
        let base = s;
        if (at == null) {
            const oldFirst = skip ? s.messages.find(m => skip.has(m.id))?.at : undefined;
            // 演绎里的成员变动：排成「气泡 / 变动」的序列，变动也占一个时间位（通知条的时间夹在前后气泡之间、严格递增）
            const plan = marks.length && isGroupChat(s)
                ? planMemberMarks(s, parts, marks, { idOf: name => members.idOf?.[name] ?? null, cardExists: cid => !!members.cardIds?.has(cid) })
                : { items: parts.map(b => ({ bubble: b })), ops: 0 };
            if (!plan.items.length) {
                // 只有隐藏标记、没有气泡：拍一拍通知接在末尾（时间同用户发消息：不早于最后一条 + 1 秒）
                let n0 = withReceipts(s, { receipt, takeoutReceipt, kin }, now.getTime(), seen);
                const pm = patList.length ? patNotices(n0, patList, replaceIds, paceFloor(n0, now.getTime())) : [];
                if (pm.length) n0 = appendMessages(n0, pm, { now, newId: uid });
                n0 = withPatSuffix(n0, patSfx);
                // 猜猜看：只有标记、没有气泡——卡片接在末尾（时间同上）
                const gc = withGuessCards(n0, [], gMarks, replaceIds, { gen, at: paceFloor(n0, now.getTime()) });
                if (gc.msgs.length) n0 = withGuess(appendMessages(n0, gc.msgs, { now, newId: uid }), gc.guess);
                return markAsRead && n0 !== s ? markRead(n0) : n0;
            }
            const times = replyTimes(plan.items.map(x => x.bubble ?? { notice: true }), { now: now.getTime(), lastAt: sessionLastAt(s, { skipIds: skip }), start: oldFirst, rand: paceRand });
            msgs = [];
            plan.items.forEach((x, i) => {
                const t = times[i];
                if (x.bubble) { msgs.push({ ...makeBubbles('assistant', [x.bubble], { newId: uid, now: t, gen, auto })[0], at: t }); return; }
                const { kind, cardId } = x.op;
                // 进群时刻 = 通知时间（含）；离开时刻 = 通知时间 + 1（看得到自己被移出 / 退群那条），同手动加人 / 移人
                if (kind === 'join') base = addGroupMembers(base, [cardId], t).session ?? base;
                else if (kind === 'removed' || kind === 'left') base = removeGroupMember(base, cardId, t + 1);
                msgs.push(makeNotice({ id: uid(), kind, cards: [cardId], names: [members.names?.[cardId] ?? ''], at: t }));
            });
        } else {
            msgs = makeBubbles('assistant', parts, { newId: uid, now: Math.max(autoBaseAt(at, s), paceFloor(s, -Infinity, { skipIds: skip })), gen, auto });
        }
        // 请求发出去之后才写进来的用户消息（2026-12-03，本会话回复中也能发）：新气泡记下 unseen，这些消息仍算「还没被回过」（phone-queue.js freshUserMessages），
        // 排着的下一次请求里图和网页照样给模型。没有 = 不写字段（平时的回复存储形状不变）
        const unseen = unseenUserIds(base.messages, seen);
        // 猜猜看（2026-12-17）：卡片插在标记的位置（这时 msgs 和 parts 一一对应：群里不执行，成员变动的通知条只在群里）；局的变化在 replaceBatch 之后写上
        const gc = withGuessCards(base, msgs, gMarks, replaceIds, { gen, at: msgs.length ? msgs[msgs.length - 1].at + 1 : paceFloor(base, now.getTime()) });
        msgs = gc.msgs;
        if (unseen.length) msgs = msgs.map(m => (m.role === 'assistant' ? { ...m, unseen } : m));
        // 拍一拍（2026-12-09）：通知放在这批新气泡最前面，时间比第一条早几毫秒（第一条本来就不早于会话最后一条 + 几秒，顺序不会乱）
        if (patList.length && msgs.length) {
            const pm = patNotices(base, patList, replaceIds, msgs[0].at - patList.length);
            if (pm.length) msgs = [...pm, ...msgs];
        }
        let n = replaceBatch(base, replaceIds, msgs, { now, newId: uid });
        n = withGuess(n, gc.guess);
        n = withPatSuffix(n, patSfx);
        n = withChatAvatar(n, avatar);
        n = withReceipts(n, { receipt, takeoutReceipt, kin }, now.getTime(), seen);
        if (avatarSeen > (n.avatarSeen ?? 0)) n = { ...n, avatarSeen };
        return markAsRead ? markRead(n) : n;
    }, { newImages, ...(replaceIds.length ? { alts: (prev, before, after) => stashedAlts(prev, before, after, replaceIds) } : extend ? { alts: extendedAlts } : {}), ...(calendarMarks.length ? { calendar: (rec, s) => (sessionTarget(s) ? addCharEvents(rec, calendarMarks, { cardId: sessionTarget(s), now: now.getTime(), newId: uid }) : rec) } : {}) });   // 群里订的事 = 和这个群约的（对象 'g:<会话 id>'，2026-11-30）
}

/**
 * 最近一条还没领的、我发的转账标成已领取；没有 = 原对象。
 * seen（2026-12-03，回复中也能发）：只在这次请求【看到了】的用户消息里找——在途时用户又发的转账模型没看到，[收款] 不能领到它头上（留给排着的下一次）
 */
function withReceipt(s, at, seen = null) {
    if (!(seen instanceof Set)) {
        const msgs = markLatestReceived(s.messages, at);
        return msgs ? { ...s, messages: msgs } : s;
    }
    const marked = markLatestReceived(s.messages.filter(m => m.role !== 'user' || seen.has(m.id)), at);
    if (!marked) return s;
    const byId = new Map(marked.map(m => [m.id, m]));
    return { ...s, messages: s.messages.map(m => byId.get(m.id) ?? m) };
}

/** [收款]、[收到外卖]、亲属卡标记各管各的：哪个标记写了就执行哪个（都没写 = 原对象） */
function withReceipts(s, { receipt, takeoutReceipt, kin = null }, at, seen) {
    let n = s;
    if (receipt) n = withReceipt(n, at, seen);
    if (takeoutReceipt) n = withTakeoutReceipt(n, at, seen);
    if (kin) n = withKinCard(n, kin, at);
    return n;
}

/** 亲属卡绑定 / 解绑（2026-12-09）：只动私聊；已经是这个状态 = 原对象（绑着时再绑不改时间） */
function withKinCard(s, kin, at) {
    if (!isPrivateChat(s)) return s;
    if (kin === 'bind') return s.kinCard ? s : { ...s, kinCard: at };
    if (kin === 'unbind' && s.kinCard) { const { kinCard: _k, ...rest } = s; return rest; }
    return s;
}

/**
 * 亲属卡的扣款通知（2026-12-09，phone-transfer.js「亲属卡」）：往卡主的私聊里接一条 role 'system' + kinpay: true 的消息（content = kinPayNoticeText），
 * 时间同用户发消息（不早于会话最后一条 + 1 秒）。卡主的会话不在 / 不是私聊 / 卡删了 / 只读 = 抛错（调用方不排队发请求）。
 * 不发请求：发不发、怎么发由界面（chat-room.js doTransfer）走平时的发送排队决定。
 */
export async function appendKinNotice(id, text) {
    await requireUnlocked(id);
    const content = String(text ?? '').trim();
    if (!content) throw new Error('扣款通知是空的');
    let ok = false;
    const r = await updateSession(id, s => {
        if (!isPrivateChat(s)) return s;
        ok = true;
        const now = new Date();
        return appendMessages(s, [{ id: uid(), role: 'system', content, at: paceFloor(s, now.getTime()), kinpay: true }], { now, newId: uid });
    });
    if (!ok) throw new Error('这个角色的私聊不在了');
    return r;
}

/**
 * 最早的一单「我发的、还没确认的、已到送达时间的」外卖标成已确认；没有 = 原对象。「已到点」按写入这一刻（at）算。
 * seen 的规矩同 withReceipt：只在这次请求看到了的用户消息里找
 */
function withTakeoutReceipt(s, at, seen = null) {
    if (!(seen instanceof Set)) {
        const msgs = markEarliestTakeoutReceived(s.messages, at, at);
        return msgs ? { ...s, messages: msgs } : s;
    }
    const marked = markEarliestTakeoutReceived(s.messages.filter(m => m.role !== 'user' || seen.has(m.id)), at, at);
    if (!marked) return s;
    const byId = new Map(marked.map(m => [m.id, m]));
    return { ...s, messages: s.messages.map(m => byId.get(m.id) ?? m) };
}

/** 确认收到对方发的外卖（用户点卡片）：第 i 个气泡必须是对方发的、合法的、已到送达时间的、还没确认的外卖；不发任何请求。返回 true = 这次真的确认了 */
export async function receiveTakeout(id, i) {
    await requireUnlocked(id);
    let done = false;
    await updateSession(id, s => {
        const m = s.messages[i];
        if (!m || m.role !== 'assistant' || !parseTakeout(m.content) || cleanReceived(m.received) || !takeoutDelivered(m.content, m.at, Date.now())) return s;
        done = true;
        return { ...s, messages: s.messages.map((x, k) => (k === i ? { ...x, received: Date.now() } : x)) };
    });
    return done;
}

/**
 * 把搜到的外卖配图地址记在这条外卖气泡上（2026-12-05，chat-room.js takeoutPic）：以后画卡片直接用，不再搜。
 * 一条消息只写一次（已有 pic 就不动）；会话不在 / 卡不在 / 只读 / 消息不在 / 不是外卖 / 地址不合格 = 悄悄不写，永远不抛错。返回 true = 这次真的写了。
 * 只改 pic 一个字段，不碰 received 等；pic 不进发给模型的提示。
 * url === null（2026-12-12）= 搜过了、没搜到（含网络错误）：记 picNone: true，之后不再搜（用户定的「就搜那一次」，同 [图片:…] 没搜到时 webimg 只留关键词）。
 * 已有 pic 或 picNone 的都不动（先记下的那次结果为准）。
 */
export async function setTakeoutPic(id, msgId, url) {
    const none = url === null;
    const pic = none ? undefined : cleanStickerUrl(url);
    if ((!none && !pic) || phoneWriteBlocked()) return false;
    let done = false;
    try {
        await requireUnlocked(id);
        await updateSession(id, s => {
            const k = s.messages.findIndex(m => m.id === msgId);
            const m = s.messages[k];
            if (!m || m.pic || m.picNone || !parseTakeout(m.content)) return s;
            done = true;
            return { ...s, messages: s.messages.map((x, j) => (j === k ? { ...x, ...(none ? { picNone: true } : { pic }) } : x)) };
        });
    } catch { return false; }
    return done;
}

/** 领取对方发的转账（用户点卡片）：第 i 个气泡必须是对方发的、合法的、还没领的转账；不发任何请求。返回 true = 这次真的领了 */
export async function receiveTransfer(id, i) {
    await requireUnlocked(id);
    let done = false;
    await updateSession(id, s => {
        const m = s.messages[i];
        if (!m || m.role !== 'assistant' || !parseTransfer(m.content) || cleanReceived(m.received)) return s;
        done = true;
        return { ...s, messages: s.messages.map((x, k) => (k === i ? { ...x, received: Date.now() } : x)) };
    });
    return done;
}

/** 错开气泡时间用的随机数 */
const paceClock = { rand: () => Math.random() };
const paceRand = () => paceClock.rand();

/** 会话换上 / 去掉聊天头像（avatar 见 appendReply）；不用变 = 原对象 */
function withChatAvatar(s, avatar) {
    if (avatar?.img) {
        const desc = cleanAvatarDesc(avatar.desc);
        return { ...s, chatAvatar: { img: avatar.img.id, ...(desc ? { desc } : {}) } };
    }
    if (avatar?.clear && s.chatAvatar) { const { chatAvatar: _a, ...rest } = s; return rest; }
    return s;
}

/**
 * 日历的事项到点、要给这个好友发请求之前（phone-auto.js）：把「已处理到」（PhoneSession.handledUntil）推到 t，【落盘成功才返回 true】（调用方拿到 true 才发）。
 * 这样不管请求成功、失败、[不发]、刷新、崩溃，这一批到点的事都不会再触发第二次（失败不重试，用户 2026-11-30 同意的）。会话不在了 = false（不发）。
 * 已经 ≥ t = 不写，照样返回 true。不动 updatedAt。
 */
export async function setHandledUntil(id, t) {
    const s = await updateSession(id, cur => ((normalizeHandledUntil(cur.handledUntil) ?? 0) >= t ? cur : { ...cur, handledUntil: Math.round(t) }));
    return !!s && (normalizeHandledUntil(s.handledUntil) ?? 0) >= t;
}

/** 编辑第 i 个气泡（收藏不动）。卡被删了的会话不能编辑；图片气泡不能编辑（2026-11-29） */
export async function editBubble(id, i, content) {
    await requireUnlocked(id);
    const cur = await getSession(id);
    if (isPhotoMessage(cur?.messages?.[i])) throw new Error('图片消息不能编辑（可以删掉重发）');
    return updateSession(id, s => editMessage(s, i, content, { now: new Date() }).session);
}

/** 删第 i 个气泡（收藏跟着挪 / 没）。卡被删了的会话也能删 */
export const deleteBubble = (id, i) => updateSession(id, s => deleteMessages(s, [i], { now: new Date() }).session);

/** 从第 i 个气泡往后全删 */
export const truncateBubbles = (id, i) => updateSession(id, s => truncateFrom(s, i, { now: new Date() }).session);

/**
 * 清空聊天记录（2026-11-29）：消息清空、收藏跟着没；intro、预设、标题、置顶留着。卡被删了的会话也能清（和删气泡一样）。
 * 日历的事项不动，但 handledUntil 设成现在（phone-data.js clearMessages），清空后旧事项不会再触发一遍。
 * 本来就是空的 = 不写。「删除好友」是另一回事 = deleteSession。
 */
export const clearSessionMessages = id => updateSession(id, s => {
    const next = clearMessages(s, { now: new Date() }).session;
    // 聊天记忆（2026-12-20，用户定的）：清空聊天记录 = 记忆也一起清空（整个 mem 去掉：条目和 upto / uptoAt 都没了；记忆页没有单独的「清空」，这是唯一的整体清空入口）。
    // upto / uptoAt 必须一起去：回复的时间常比真实时间超前几分钟，留着 uptoAt 会让清空后马上发的消息被当成「整理过了」少算。
    // 消息本来就空时 clearMessages 原样返回，但手写的条目还在，也要清
    if (!s.mem) return next;
    const { mem: _m, ...rest } = next;
    return rest;
});

// ───────────────────────────── 聊天记忆（2026-12-20，phone-memory.js；types.js「补记：手机聊天记忆」） ─────────────────────────────
// 条目在会话上（PhoneSession.mem，随会话进备份 / 镜像、删会话跟着没），设置在 'phone' 记录上（PhoneRecord.memory）。
// 写会话都走 updateSession（写前 guard：只读 / 停止保存 / 正在恢复被拒、抛带原因的 Error）；不动 updatedAt（不算「消息变了」，不把会话顶到列表最前）。
// 卡删了的会话（只能看）也能看能改条目（同收藏）——它本来就不会再整理（发不了消息）。

/** 改一个会话的 mem：fn(现在的 mem（规范化过，没有 = null）, 会话) 返回新的（null = 删字段；原对象 = 不写） */
function updateMemory(id, fn) {
    return updateSession(id, s => {
        const cur = normalizeSessionMemory(s.mem);
        const want = fn(cur, s);
        if (want === cur) return s;
        const n = normalizeSessionMemory(want);
        if (JSON.stringify(n) === JSON.stringify(cur)) return s;
        const { mem: _old, ...rest } = s;
        return n ? { ...rest, mem: n } : rest;
    });
}

/**
 * 整理请求发出去【之前】把 upto 推到这批的末尾（先落盘再花钱）。只有写成功、而且现读的会话里「整理到哪」还是算这批时的那个（from）、
 * 这批的最后一条（upto）也还在，才返回 true——调用方拿到 true 才发请求；false / 抛错 = 这次不发（也就没推）。
 * @param {string} id
 * @param {{from: string|null, upto: string, uptoAt: number}} o   from：算这批时 mem.upto 的值（没有 = null）
 */
export async function advanceMemoryUpto(id, { from, upto, uptoAt }) {
    let moved = false;
    const r = await updateMemory(id, (cur, s) => {
        moved = false;
        if ((cur?.upto ?? null) !== from || !s.messages.some(m => m.id === upto)) return cur;   // 期间别处已经整理过 / 那条没了：不推、不发
        moved = true;
        return withMemoryUpto(cur, upto, uptoAt);
    });
    return moved && r?.mem?.upto === upto;
}

/**
 * Reading 分享划线时附带前文的字数（2026-12-20，PhoneRecord.bookCtxLen；Me →「聊天设置」）。0 = 不带；默认 10000 = 不写字段；超范围夹回。没变 = 不写。
 * 当前选择（同「自动消息」那组）：存本机、不进备份 / 镜像。
 */
export function setBookCtxLen(n) {
    return updateRecord(r => {
        const v = normalizeBookCtxLen(n);
        const next = { ...r };
        if (v === undefined) delete next.bookCtxLen; else next.bookCtxLen = v;
        return JSON.stringify(next) === JSON.stringify(r) ? null : { record: next };
    });
}

/** 改 'phone' 记录上一个可选字段：value 是 undefined = 去掉（回到默认）。没变 = 不写 */
const setRecordField = (key, value) => updateRecord(r => {
    const next = { ...r };
    if (value === undefined) delete next[key]; else next[key] = value;
    return JSON.stringify(next) === JSON.stringify(r) ? null : { record: next };
});

// 读书评论的两个设置（2026-12-29，types.js「补记：读书评论」）：当前选择，存本机、不进备份 / 镜像
/** 书评模型（null = 跟手机模型） */
export const setBookModelRef = ref => setRecordField('bookModelRef', ref && typeof ref.endpoint === 'string' ? { endpoint: ref.endpoint, model: String(ref.model ?? '') } : undefined);
/** 每批发多少字原文（夹到上下限；默认不写） */
export const setBookBatch = n => setRecordField('bookBatch', normalizeBatchSize(n));

// ── 书评预设库（2026-12-30，types.js「书评预设库」；形状在 phone-data.js，文件在 reading-presets.js）──
// 和下面的聊天预设库同形：改的是库里那一份，下一次书评请求就用新的。没有「会话各选各的」，所以删一套不用动会话。

/** 存下来的书评预设（不含没改过的内置默认）。完整的库用 phone-data.js bookPresetLibrary(phoneMem.record) */
export const bookPresets = () => phoneMem.record?.bookPresets ?? [];

/** 存一套（没有 id = 新建）：只改给了的字段（name / preset = 酒馆预设本体，整个换），清洗后存。撞名自动加「 (2)」。返回存下来的那份 */
export function saveBookPreset(preset) {
    const iso = new Date().toISOString();
    const id = preset?.id || uid();
    return updateRecord(r => {
        const lib = bookPresetLibrary(r), old = lib.find(p => p.id === id);
        const want = cleanPresetName(preset?.name);
        const name = old && (!want || want === old.name) ? old.name : uniquePresetName(lib, want || '新的书评预设', id);
        const body = structuredClone(preset?.preset ?? (old ?? builtinBookPreset()).preset);   // 拷一份：调用方手里的那份还在接着改
        const p = normalizeBookPreset({ id, name, preset: body, createdAt: old?.createdAt || iso, updatedAt: iso });
        const stored = r.bookPresets ?? [];
        const list = stored.some(x => x.id === id) ? stored.map(x => (x.id === id ? p : x)) : [...stored, p];
        return { record: { ...r, bookPresets: list }, result: p };
    });
}

/** 新建一套：内容 = 出厂的那份 */
export const createBookPreset = () => saveBookPreset({ name: '新的书评预设' });

/** 从库里去掉一套；选中的正好是它 = 选中改回默认那套（删掉字段） */
const dropBookPreset = id => updateRecord(r => {
    const list = (r.bookPresets ?? []).filter(p => p.id !== id);
    if (list.length === (r.bookPresets ?? []).length) return null;
    const next = { ...r, bookPresets: list };
    if (!list.length) delete next.bookPresets;
    if (next.bookPresetId === id) delete next.bookPresetId;
    return { record: next };
});
/** 删一套（'default' 不能删） */
export const deleteBookPreset = async id => { if (id === DEFAULT_PRESET_ID) throw new Error('默认书评预设不能删（可以恢复出厂）'); return dropBookPreset(id); };
/** 默认那套恢复出厂 */
export const resetDefaultBookPreset = () => dropBookPreset(DEFAULT_PRESET_ID);

/** 选中一套（所有书、所有角色共用）。不在库里 = 抛错 */
export async function setBookPreset(id) {
    await ensurePhoneLoaded();
    if (!bookPresetLibrary(phoneMem.record).some(p => p.id === id)) throw new Error('这套预设已经不在了');
    return setRecordField('bookPresetId', id === DEFAULT_PRESET_ID ? undefined : id);
}

/**
 * 导入一个酒馆预设文件：加成新的一套，不改选中（要用它再调 setBookPreset）。认不出 = 抛错。
 * dup = 已经有同名且内容一样的，没有再加一份，preset 是已有的那套；note = 给人看的一句（去掉了连接信息），没有 = ''
 */
export async function importBookPresetText(text, fileName = '') {
    await ensurePhoneLoaded();
    const parsed = parseBookPresetFile(text, fileName);
    if (!parsed.ok) throw new Error(parsed.error);
    const { name, preset, note } = parsed;
    // planPresetImport 把 preset 的字段摊开、补个 id 再算内容签名：书评的一套是 {id, preset: 本体}，所以多包一层
    const plan = planPresetImport(bookPresetLibrary(phoneMem.record), { name, preset: { preset } }, bookPresetSig);
    if (plan.dup) return { dup: true, preset: plan.existing, note };
    return { dup: false, preset: await saveBookPreset({ name: plan.name, preset }), note };
}

/**
 * 恢复备份时，书并进来都换了新 id（media-backup.js importBooks）：把【这次刚恢复进来的】会话上的 bookNotes 换成本机的书 id。
 * 只动给的这些会话（本机原有的会话指的本来就是本机的书）；对照表里没有的 id 原样留着（发请求时书架上没有就忽略）。
 * 不走 updateSession：这时恢复还没结束，它的闸（phoneWriteGuard「正在恢复备份」）会拒绝；直接用 patchPhone（书和音乐并进来也是这样写的）。目录条目上没有这个字段，不用动。
 * @param {string[]} ids   这次恢复新加的会话 id
 * @param {Map<string, string>} bookMap   备份里的书 id → 本机的
 */
export async function remapSessionBooks(ids, bookMap) {
    if (!bookMap.size || !ids.length) return;
    let changed = [];
    await patchPhone(ids.map(sessionKey), raws => {
        changed = raws.map((raw, i) => (raw && raw.id === ids[i] ? normalizeSession(raw) : null))
            .filter(s => s?.bookNotes?.some(b => bookMap.has(b)))
            .map(s => ({ ...s, bookNotes: cleanBookNotes(s.bookNotes.map(b => bookMap.get(b) ?? b)) }));
        return changed.map(s => ({ set: sessionKey(s.id), value: s }));
    });
    for (const s of changed) { if (phoneMem.sessions.has(s.id)) phoneMem.sessions.set(s.id, s); emit('session', s.id); }
}

/** 整理请求成功后加条目（重复的跳过；「满了合并」关着才按「每个会话最多保留」修剪，开着不删——memoryTrimMax）。at = 这批最后一条消息的时间 */
export function addModelMemoryItems(id, texts, at) {
    const max = memoryTrimMax(memorySettings(phoneMem.record));
    return updateMemory(id, cur => addMemoryItems(cur, texts, { at, newId: uid, max }));
}

/**
 * 合并请求回来后写结果（2026-12-22）：现读的会话里再核对一遍——聊天记忆 / 「满了合并」还开着、被合并的那批一条没少没改（mergeMemoryItems）——对不上就不写。
 * @returns {Promise<boolean>} 真的换上了
 */
export async function applyMemoryMerge(id, picked, texts) {
    let done = false;
    await updateMemory(id, cur => {
        const st = memorySettings(phoneMem.record);
        const next = st.on && st.merge ? mergeMemoryItems(cur, picked, texts, { newId: uid }) : cur;
        done = next !== cur;
        return next;
    });
    return done;
}

/** 记忆页「添加」：手写一条（和模型记的一视同仁，不打标记）。at = 用户选的那天（毫秒；不给 = 现在） */
export function addMyMemory(id, text, at = Date.now()) {
    const max = memoryTrimMax(memorySettings(phoneMem.record));
    return updateMemory(id, cur => addMyMemoryItem(cur, text, { at, newId: uid, max }));
}
/** 记忆页「改」：换文字（at 给了就连日期一起换） */
export const editMyMemory = (id, itemId, text, at) => updateMemory(id, cur => editMemoryItem(cur, itemId, text, at));
/** 记忆页「删」（划掉一行，不确认）。没有「清空」入口：整体清空 = 清空聊天记录（clearSessionMessages 连记忆一起去） */
export const deleteMemory = (id, itemId) => updateMemory(id, cur => deleteMemoryItem(cur, itemId));

/**
 * 改聊天记忆的设置（Me →「聊天设置」→「聊天记忆」）。patch：{on?, every?, pick?, max?: number|null, merge?: boolean, mergeTake?: number|null}（max：null / '' / 0 = 不限，存成 0；mergeTake：null = 回到默认 50）。默认值不写；没变 = 不写。
 * 打开（on 从关变开）时记 since = 现在——比它早的消息永远不算「还没整理」，
 * 所以刚打开不会把以前的聊天一口气补整理（不回填）；关掉时 since 一起去掉，下次打开重新从那一刻算。
 * 「满了合并」关着时，max 改成一个数之后，已经超出的会话【当场】按它修剪（真删：去掉日期最旧的，不分谁写的）；开着时改 max 不删任何东西，等下一次整理完再合并。
 * 只是把「满了合并」关掉不当场删（万一是误点）：之后有条目写进来时才按上限修剪。
 */
export async function setMemorySettings(patch) {
    let trimTo = null;
    // 从关变开：【先】把每个会话的 upto 定在它现在的末尾（只是标「整理到这了」，不发请求），再存开关——
    // 反过来的话，两步之间要是有一次回复结束，那个会话会把以前的聊天当新的整理一批。since 是第二道保险（某个会话没标成也不会回填打开之前的）
    if (patch.on && !memorySettings(phoneMem.record).on) {
        guard();
        for (const sid of Object.keys(phoneMem.index.sessions ?? {})) {
            const s = await getSession(sid).catch(() => null);
            const last = s ? [...s.messages].reverse().find(m => m.role === 'user' || m.role === 'assistant') : null;
            if (!last) continue;
            await updateMemory(sid, cur => withMemoryUpto(cur, last.id, last.at)).catch(e => console.warn('[聊天记忆] 打开时标「整理到这」没成', e?.message ?? e));
        }
    }
    await updateRecord(r => {
        const cur = normalizeMemorySettings(r.memory) ?? {};
        const want = { ...cur };
        if ('on' in patch) {
            // 只用「现在」，不和各会话最后一条的时间取大：回复的时间可能比真实时间超前几分钟，拿它当全局的起点会让别的会话接下来几分钟的消息都不算。
            // 代价：打开那一刻某个会话最后一批回复要是超前着，那一两条会算进第一批（不花额外的钱，只是那一批多看一两句）
            if (patch.on && !cur.on) { want.on = true; want.since = Date.now(); }
            else if (!patch.on) { delete want.on; delete want.since; }
        }
        for (const k of ['every', 'pick', 'mergeTake']) if (k in patch) want[k] = patch[k];
        if ('max' in patch) want.max = Number(patch.max) >= 1 ? Number(patch.max) : 0;   // 空 / 0 / 坏值 = 不限（明写 0；不写 = 默认 100）
        if ('merge' in patch) { if (patch.merge) delete want.merge; else want.merge = false; }
        const n = normalizeMemorySettings(want);
        const next = { ...r };
        if (n) next.memory = n; else delete next.memory;
        const eff = memorySettings({ memory: n });
        trimTo = 'max' in patch && eff.max !== memorySettings({ memory: cur }).max ? memoryTrimMax(eff) : null;
        return JSON.stringify(next) === JSON.stringify(r) ? null : { record: next };
    });
    if (trimTo) {
        // 已经超出的会话当场修剪：一个一个读（会话不多），没超的不写
        for (const sid of Object.keys(phoneMem.index.sessions ?? {})) {
            const s = await getSession(sid).catch(() => null);
            if ((s?.mem?.items?.length ?? 0) <= trimTo) continue;
            await updateMemory(sid, cur => (cur ? { ...cur, items: trimMemoryItems(cur.items, trimTo) } : cur)).catch(e => console.warn('[聊天记忆] 按新的上限修剪没成', e?.message ?? e));
        }
    }
}

/**
 * 换 / 去掉这个会话自己的聊天背景（2026-12-15，types.js「按会话的聊天背景」；私聊群聊一样）。照聊天头像的路数：
 *   img = {dataUrl, w, h}（界面已经按 imagePlan 处理好，和 Me 里的默认聊天背景同一套）→ 新图写成新的一条 phoneimg:，会话 chatBg 指过去；
 *   img = null → 去掉 chatBg。旧图不用在这里删：photoIdsOf 把 chatBg.img 算作这个会话引用的图，updateSession 在同一个事务里把不再被引用的删掉。
 * 会话不在 = 返回 null；没有可去掉的 = 不写。不动 updatedAt（换背景不该把会话顶到列表最前）。
 */
export async function setSessionBg(id, img) {
    if (!img) return updateSession(id, s => { if (!s.chatBg) return s; const { chatBg: _b, ...rest } = s; return rest; });
    const nid = uid();
    const image = normalizeImage({ id: nid, dataUrl: img.dataUrl, w: img.w, h: img.h });
    if (!image) throw new Error('只能用 PNG、JPEG、WebP、GIF 图片');
    return updateSession(id, s => ({ ...s, chatBg: { img: nid } }), { newImages: [image] });
}

/**
 * 角色卡的头像原图（data URL；没有 / 读不到 = ''）。只读，给「用角色卡的图当聊天背景」用——卡目录里的头像是列表用的小图，当背景太糊，所以读卡自己的那张。
 * 当前正在 RP 里的卡用内存里的（可能有还没存盘的新头像），和 chat-ui.js cardInfo 同一个规矩。
 */
export async function cardAvatarData(cardId) {
    if (!cardId) return '';
    const av = cardId === persist.cardId && state.avatar ? state.avatar : (await store.get(cardKey(cardId)).catch(() => null))?.avatar;
    return typeof av === 'string' && av.startsWith('data:image/') ? av : '';
}

// 「重新生成」以前在发请求之前就把最后一批删了（prepareRegenerate），请求失败时旧回复和收藏就没了（2026-11-29 复核实测）。
// 现在改成写回时一起替换：phone-gen.js 记下 regenerateIds，appendReply 的 replaceIds。

/** 收藏 / 取消收藏第 i 个气泡。返回 {session, on} */
export async function toggleBubbleFavorite(id, i) {
    let on = false;
    const session = await updateSession(id, s => { const r = toggleFavorite(s, i, { newId: uid, now: Date.now() }); on = r.on; return r.session; });
    return { session, on };
}

/** 标已读（打开会话时）。已经是已读的不写 */
export const markSessionRead = id => updateSession(id, s => markRead(s));

/**
 * 所有会话的收藏（Chat 应用个人设置 →「收藏」页；2026-11-29：手机的收藏不进 Clippings）。
 * 只读目录里 fav > 0 的会话，再把它们整条读出来（同 'index:<cardId>' 的 hl）。会话按最后一条的时间新的在前（同会话列表）；每个会话里按气泡先后。
 * 只读标签页也能看。
 * @returns {Promise<{sessionId: string, cardId: string, cards: string[], title?: string,
 *   items: {id: string, index: number, text: string, sticker?: string, image?: string, role: string, at: number, favAt: number, note?: string}[]}[]>}
 *   items[].id = 收藏 id（删 / 改备注时交给 editPhoneFavorites）；index = 气泡下标；at = 气泡的时间；favAt = 收藏的时间
 */
export async function listFavorites() {
    await ensurePhoneLoaded();
    const out = [];
    for (const [id, e] of sortIndex(phoneMem.index)) {
        if (!(e.fav > 0)) continue;
        const s = await getSession(id);
        if (!s) continue;
        const items = favoriteItems(s);
        // 群聊（2026-11-30）：多带 group / gname，收藏页的小标题显示群名（备注 > 群名 > 成员名字）
        if (items.length) out.push({ sessionId: id, cardId: s.cards[0] ?? '', cards: [...s.cards], ...(s.title ? { title: s.title } : {}),
            ...(isGroupChat(s) ? { group: true, ...(s.group.name ? { gname: s.group.name } : {}) } : {}), ...(isAlterChat(s) ? { alter: true } : {}), items });
    }
    return out;
}

/**
 * 「收藏」页的删除 / 改备注（可以跨好几个会话）：edits = [{sessionId, remove?: id[], notes?: {id: 备注}}]。【一个事务】，要么全成要么全不成。
 * 会话不在了的跳过（gone 计数）。生成中也能改：生成写回也是事务里读-改-写，互相不会盖掉对方。
 * @returns {Promise<{removed: number, noted: number, gone: number}>}
 */
export async function editPhoneFavorites(edits) {
    guard();
    await ensurePhoneLoaded();
    const keys = edits.map(e => sessionKey(e.sessionId));
    let changed = [], index = null, removed = 0, noted = 0, gone = 0;
    await patchPhone([...keys, PHONE_INDEX_KEY], values => {
        changed = []; removed = 0; noted = 0; gone = 0; index = null;
        const idx = values.at(-1);
        let sessions = null;
        edits.forEach((e, i) => {
            const s = values[i] && values[i].id === e.sessionId ? normalizeSession(values[i]) : null;
            if (!s) { gone++; return; }
            const r = editFavorites(s, { remove: e.remove ?? [], notes: e.notes ?? {} });
            if (!r.changed) return;
            removed += r.removed; noted += r.noted;
            changed.push(r.session);
            sessions = indexWith(sessions ?? idx, s.id, sessionIndexEntry(r.session));
        });
        if (!changed.length) return [];
        index = sessions;
        return [...changed.map(s => ({ set: sessionKey(s.id), value: s })), { set: PHONE_INDEX_KEY, value: index }];
    });
    for (const s of changed) { phoneMem.sessions.set(s.id, s); emit('session', s.id); }
    if (index) phoneMem.index = index;
    return { removed, noted, gone };
}

// ───────────────────────────── 'phone' 记录的写（预设、表情、壁纸、模型） ─────────────────────────────

/**
 * 改 'phone' 记录：事务里现读、规范化，mutate(record, values) 返回 {record, ops?}（record = null 表示不用写；ops 是另外要一起写的图片等）。
 * extraKeys：要一起读的别的键（mutate 的 values 里跟在 'phone' 后面）。
 */
export async function updateRecord(mutate, extraKeys = []) {
    guard();
    await ensurePhoneLoaded();
    let next = null, extra = null;
    await patchPhone([PHONE_KEY, ...extraKeys], values => {
        next = null; extra = null;
        const cur = normalizePhoneRecord(values[0], { newId: uid }) ?? { v: 1 };
        const r = mutate(cur, values.slice(1));
        if (!r || !r.record) return [];
        next = r.record; extra = r;
        return [{ set: PHONE_KEY, value: next }, ...(r.ops ?? [])];
    });
    if (next) {
        phoneMem.record = next;
        for (const op of extra.ops ?? []) {
            const id = (op.set ?? op.del).slice('phoneimg:'.length);
            if (op.set) phoneMem.images.set(id, op.value); else phoneMem.images.delete(id);
        }
        emit('record');
    }
    return extra?.result ?? next;
}

// ── 聊天预设库（2026-12-05，docs/NOTES.md「手机：聊天预设库」；纯逻辑在 phone-data.js / phone-presets.js）──

/** 现在存下来的聊天预设（不含没改过的内置默认）。完整的预设库（'default' 永远在第一个）用 phone-data.js presetLibrary(phoneMem.record) */
export const chatPresets = () => phoneMem.record?.presets ?? [];

/**
 * 存一个聊天预设（新建或改）：没有 id = 新建（给新 id）；id 是 'default' = 改默认（存成 id 'default' 的一项）。
 * 改的是库里那一份：所有用它的会话一起变。只认正文字段和 name（别的忽略）；规范化后存完整的一份，updatedAt 换成现在。返回存下来的那份。
 * name 会去首尾空白、撞名自动加「 (2)」（新建 / 改名都一样）；不给 name = 不改名。
 */
export function saveChatPreset(preset) {
    const iso = new Date().toISOString();
    const id = preset?.id || uid();
    return updateRecord(r => {
        const list = [...(r.presets ?? [])];
        const i = list.findIndex(p => p.id === id);
        const base = i >= 0 ? list[i] : (id === DEFAULT_PRESET_ID ? builtinPreset() : { createdAt: iso });
        const lib = presetLibrary(r);
        const name = typeof preset?.name === 'string' && cleanPresetName(preset.name)
            ? (cleanPresetName(preset.name) === base.name ? base.name : uniquePresetName(lib, preset.name, id))
            : base.name ?? (id === DEFAULT_PRESET_ID ? DEFAULT_PRESET_NAME : uniquePresetName(lib, '新的聊天预设'));
        const p = normalizeChatPreset({ ...base, ...presetBody(preset), id, name, createdAt: base.createdAt || iso, updatedAt: iso });
        if (i >= 0) list[i] = p; else list.push(p);
        return { record: { ...r, presets: list }, result: p };
    });
}

/**
 * 新建一套：from 给了 = 复制那一套的正文（名字「X 的副本」），没给 = 内置默认的正文（名字「新的聊天预设」）。返回存下来的那份。
 * @param {{from?: string, name?: string}} [o]
 */
export function createChatPreset({ from, name } = {}) {
    const src = from ? presetLibrary(phoneMem.record).find(p => p.id === from) : null;
    if (from && !src) return Promise.reject(new Error('要复制的那套预设已经不在了'));
    const body = presetBody(src ?? builtinPreset());
    return saveChatPreset({ ...body, name: name ?? (src ? `${src.name} 的副本` : '新的聊天预设') });
}

/** 内置默认那套恢复出厂（删掉存下来的 'default'）。用它的会话一起回到出厂的文字 */
export function resetDefaultPreset() {
    return updateRecord(r => {
        const list = (r.presets ?? []).filter(p => p.id !== DEFAULT_PRESET_ID);
        if (list.length === (r.presets ?? []).length) return null;
        const next = { ...r };
        if (list.length) next.presets = list; else delete next.presets;
        return { record: next };
    });
}

/**
 * 'phone' 记录 + 几个会话 + 目录一起改（【一个事务】：全成或全不成）。mutate(现读的记录, 现读的会话[]（不在了 = null）)
 * 返回 {record?: 新记录（不给 = 不改）, sessions?: 改过的会话[]}；返回 null = 什么都不写。
 */
async function updateRecordAndSessions(ids, mutate) {
    guard();
    await ensurePhoneLoaded();
    let rec = null, changed = [], index = null;
    await patchPhone([PHONE_KEY, PHONE_INDEX_KEY, ...ids.map(sessionKey)], ([raw, idx, ...raws]) => {
        rec = null; changed = []; index = null;
        const cur = normalizePhoneRecord(raw, { newId: uid }) ?? { v: 1 };
        const sessions = raws.map((x, i) => (x && x.id === ids[i] ? normalizeSession(x) : null));
        const r = mutate(cur, sessions);
        if (!r) return [];
        rec = r.record ?? null;
        changed = r.sessions ?? [];
        let next = idx;
        for (const s of changed) next = indexWith(next, s.id, sessionIndexEntry(s));
        if (changed.length) index = next;
        return [...(rec ? [{ set: PHONE_KEY, value: rec }] : []), ...changed.map(s => ({ set: sessionKey(s.id), value: s })), ...(index ? [{ set: PHONE_INDEX_KEY, value: index }] : [])];
    });
    if (rec) phoneMem.record = rec;
    for (const s of changed) phoneMem.sessions.set(s.id, s);
    if (index) phoneMem.index = index;
    if (rec) emit('record');
    for (const s of changed) emit('session', s.id);
}

/** 会话目录里写了 presetId 的会话（filter 再筛） */
const sessionsWithPresetId = (filter = () => true) => Object.entries(phoneMem.index.sessions ?? {}).filter(([, e]) => e?.presetId && filter(e.presetId)).map(([id]) => id);

/**
 * 删一套聊天预设（'default' 不能删，见 resetDefaultPreset）。一个事务里：从库里去掉；它是私聊默认 → 改回 'default'；它是群聊默认 → 改成跟私聊默认；
 * 会话上 presetId 指着它的 → 清掉（跟默认）。全成或全不成。确认框里的「有 N 个会话在用」见 sessionsUsingPreset。
 */
export async function deleteChatPreset(id) {
    if (id === DEFAULT_PRESET_ID) throw new Error('默认聊天预设不能删（可以恢复出厂）');
    await ensurePhoneLoaded();
    const ids = sessionsWithPresetId(p => p === id);
    return updateRecordAndSessions(ids, (r, sessions) => deletePresetPlan(r, sessions, id));
}

/**
 * Me →「聊天预设」的「设为私聊默认」「设为群聊默认」（group 真 = 群聊）：只改那一个默认 id，不动任何会话的 presetId（单独选过的保持原样，没选过的跟着新默认走）。
 */
export async function setGlobalPreset(id, { group = false } = {}) {
    await ensurePhoneLoaded();
    return updateRecordAndSessions([], (r) => globalPresetPlan(r, id, group));
}

/**
 * 这个会话改用 id 这套（会话菜单的「聊天预设」面板）。用户明确选的就原样记下来（包括正好等于当前全局默认、包括 'default'），
 * 以后全局默认怎么换，这个会话都不变；「跟全局默认」只在从没选过（没有字段）时成立。
 */
export function setSessionPreset(sessionId, id) {
    return setSessionOptions(sessionId, { presetId: id });
}

/** 有几个会话在用这套（按解析链算实际用的：会话的 presetId → 私聊 / 群聊各自的默认 → 'default'） */
export async function sessionsUsingPreset(presetId) {
    await ensurePhoneLoaded();
    return sessionsUsing(phoneMem.index.sessions, presetId, (p, group) => effectivePresetId(phoneMem.record, p, group)).length;
}

/** 导出一套：文件对象（phone-presets.js presetFile）和文件名。不在了 = null */
export function exportChatPreset(id) {
    const p = presetLibrary(phoneMem.record).find(x => x.id === id);
    return p ? { file: presetFile(p), fileName: presetFileName(p.name) } : null;
}

/**
 * 导入一个手机聊天预设文件（文字）：自家的 version 1 / 2，或另一个手机聊天应用导出的聊天预设（phone-presets.js parsePresetFile）。别的格式拒收（抛 Error，message 是给人看的原因）。
 * 同名且内容完全相同 = 跳过，返回 {dup: true, name}；否则加成新的一套（撞名自动加后缀；不切换任何会话的选择），
 * 返回 {dup: false, preset, renamed, count: 文字条目数, enabled: 开着的条目数, notes: 给人看的补充（回复长度沿用默认、正则没导入……）}。
 */
export async function importChatPresetText(text) {
    await ensurePhoneLoaded();
    const parsed = parsePresetFile(text);
    if (!parsed.ok) throw new Error(parsed.error);
    const plan = planPresetImport(presetLibrary(phoneMem.record), parsed);
    if (plan.dup) return { dup: true, name: plan.existing.name };
    const preset = await saveChatPreset({ ...parsed.preset, name: plan.name });
    return { dup: false, preset, renamed: plan.renamed, count: parsed.count, enabled: parsed.enabled, notes: parsed.notes ?? [] };
}

/**
 * 「规则」一节的一个开关（Me →「聊天设置」→「规则」；2026-12-05 起是全局的 PhoneRecord.rules，不在预设里）。
 * id：phone-data.js ALL_RULE_IDS 之一；on = false 才写，全开 = 删掉 rules 键（默认不写字段）。没变 = 不写。
 */
export function setChatRule(id, on) {
    if (!ALL_RULE_IDS.includes(id)) return Promise.reject(new Error(`不认识的规则：${id}`));
    return updateRecord(r => {
        const want = { ...(r.rules ?? {}) };
        if (on) delete want[id]; else want[id] = false;
        const n = normalizeChatRules(want);
        const next = { ...r };
        if (n) next.rules = n; else delete next.rules;
        return JSON.stringify(next) === JSON.stringify(r) ? null : { record: next };
    });
}

// ── 主动消息的设置和今天的用量（2026-11-29，types.js「主动消息、约定」）──

/**
 * 改主动消息的总开关 / 每天的判断次数（Me →「聊天设置」→「自动消息」）。当前选择：存本机、不进备份。默认值不写（都是默认 = 删掉 auto 键）；没变 = 不写。
 * 朋友圈的两样（2026-11-29，types.js「朋友圈」；界面走 moments-store.js setMomentsSettings）：moments = 每天几轮「刷朋友圈」（0–10，默认 2）、
 *   react = 用户发帖 / 评论后让好友回应（默认开；false = 关）。和主动消息的总开关互不相干。
 * @param {{on?: boolean, daily?: number, moments?: number, react?: boolean, keep?: number}} patch   keep：朋友圈最多保留几条帖子（20–2000，默认 200，默认不写）
 */
export function setAutoSettings(patch) {
    return updateRecord(r => {
        const cur = normalizeAutoSettings(r.auto) ?? {};
        const want = { ...cur };
        if ('on' in patch) { if (patch.on === false) want.off = true; else delete want.off; }
        // 「自动消息」下面的两个勾选（2026-12-08）：只在关掉时写 false，开 = 不写
        if ('proactive' in patch) { if (patch.proactive === false) want.proactive = false; else delete want.proactive; }
        if ('calendar' in patch) { if (patch.calendar === false) want.calendar = false; else delete want.calendar; }
        if ('daily' in patch) want.daily = patch.daily;
        if ('dailyMin' in patch) want.dailyMin = patch.dailyMin;   // 最少（2026-12-03）：规范化时夹到 0…daily
        if ('moments' in patch) want.moments = patch.moments;
        if ('react' in patch) { if (patch.react === false) want.react = false; else delete want.react; }
        if ('keep' in patch) want.keep = patch.keep;
        const n = normalizeAutoSettings(want);
        const next = { ...r };
        if (n) next.auto = n; else delete next.auto;
        return JSON.stringify(next) === JSON.stringify(r) ? null : { record: next };
    });
}

/**
 * 要发一次主动消息判断之前：今天的用量 +1、记下轮到了谁，【写成功才返回】（调度拿到 true 才发请求；写失败 = 抛错 = 不发）。
 * 当前状态：不进备份。翻日时整个换成新的一天（phone-auto.js bumpUsage）。
 */
export async function bumpAutoUsage(sessionId, now) {
    await updateRecord(r => ({ record: { ...r, autoUsage: bumpUsage(r.autoUsage, sessionId, now) } }));
    return true;
}

/**
 * 角色真的发了一次（2026-12-03，autoUsage.sent）：只有主动消息真的写入了气泡、刷朋友圈那一轮真的发了帖这两种（只点赞 / 评论、回应用户的都不算）——【写入之后】调，+1。
 * 只决定主动消息的说明用不用强制版，不影响「还能问几次」。写失败由调用方吞掉（最坏多强制一次，总次数仍被上限封住）。
 */
export async function bumpAutoSent(now) {
    await updateRecord(r => ({ record: { ...r, autoUsage: bumpSent(r.autoUsage, now) } }));
    return true;
}

/** 手机聊天用的「接口 + 模型」（null = 跟着 RP 的 chatModel）。当前选择：存本机、不进备份 */
export function setPhoneModelRef(ref) {
    return updateRecord(r => {
        const next = { ...r };
        if (ref && typeof ref.endpoint === 'string') next.modelRef = { endpoint: ref.endpoint, model: String(ref.model ?? '') }; else delete next.modelRef;
        return JSON.stringify(next) === JSON.stringify(r) ? null : { record: next };
    });
}

/**
 * 加一个表情。图片界面已经按 phone-data.js imagePlan 处理好（缩放 / 原样 / 拒收）。名字撞了拒绝（抛错，message 是原因）。
 * 目录和图片在同一个事务里写。返回新的表情（PhoneStickerMeta）。
 * @param {{name: string, folder?: string, dataUrl: string, w?: number, h?: number}} spec
 */
export async function addStickerImage({ name, folder, dataUrl, w, h }) {
    const id = uid();
    const img = normalizeImage({ id, dataUrl, w, h });
    if (!img) throw new Error('只能用 PNG、JPEG、WebP、GIF 图片');
    let error = null;
    const out = await updateRecord(r => {
        error = null;
        const a = addSticker(r.stickers ?? [], { id, name, folder, at: Date.now() });
        if (a.error) { error = a.error; return null; }
        return { record: { ...r, stickers: a.list }, ops: [{ set: imageKey(id), value: img }], result: a.sticker };
    });
    if (error) throw new Error(error);
    return out;
}

/**
 * 从「名字 + 网址」列表一次加一批表情，只记链接、不下载图（一次写入，没有 'phoneimg:' 的写入）。
 * 已有同名 / 同链接的跳过，同批重名加序号，库满了的跳过（规则在 phone-data.js addStickerLinks）。
 * @param {{name: string, url: string, folder?: string}[]} items
 * @returns {Promise<{added: number, dup: number, skipped: number, renamed: number}>}
 */
export async function addStickerUrls(items) {
    let res = null;
    await updateRecord(r => {
        res = addStickerLinks(r.stickers ?? [], items, { newId: uid, now: Date.now() });
        return res.added ? { record: { ...r, stickers: res.list } } : null;
    });
    return { added: res.added, dup: res.dup, skipped: res.skipped, renamed: res.renamed };
}

/** 表情改名（撞名拒绝） */
export async function renameStickerById(id, name) {
    let error = null;
    await updateRecord(r => { error = null; const x = renameSticker(r.stickers ?? [], id, name); if (x.error) { error = x.error; return null; } return { record: { ...r, stickers: x.list } }; });
    if (error) throw new Error(error);
}

/** 删一批表情（目录项和图片一个事务：全成或全不成）。已经发过它们的消息显示成文字 */
export function deleteStickers(ids) {
    return updateRecord(r => {
        const list = removeStickers(r.stickers ?? [], ids);
        if (list.length === (r.stickers ?? []).length) return null;
        const next = { ...r };
        if (list.length) next.stickers = list; else delete next.stickers;
        // 壁纸碰巧指着同一个 id（不会发生：两者 id 各自生成）时不删图
        const used = usedImageIds(next);
        // 有链接的表情没有本机图，不用删
        const withUrl = new Set((r.stickers ?? []).filter(s => s.url).map(s => s.id));
        return { record: next, ops: ids.filter(id => !used.has(id) && !withUrl.has(id)).map(id => ({ del: imageKey(id) })) };
    });
}

/** 把一批表情挪进某个文件夹（空 / 「未分组」= 移出）。一次写入 */
export function moveStickers(ids, folder) {
    return updateRecord(r => {
        const next = setStickersFolder(r.stickers ?? [], ids, folder);
        return JSON.stringify(next) === JSON.stringify(r.stickers ?? []) ? null : { record: { ...r, stickers: next } };
    });
}

/**
 * 换一个位置的壁纸（'lock' 锁屏 / 'home' 桌面 / 'chat' 聊天背景，所有会话共用；规则三个一样）。位置不对 → 抛错。图片界面已经按 imagePlan 处理好（静态图缩到 2048 存 JPEG；动图原样，最多 5 MB）。
 * 新图写进去、记录指过去、旧图（没有别的位置在用的话）删掉，一个事务。
 */
export async function setWallpaper(slot, { dataUrl, w, h }) {
    if (!WALLPAPER_SLOTS.includes(slot)) throw new Error('壁纸位置不对');
    const id = uid();
    const img = normalizeImage({ id, dataUrl, w, h });
    if (!img) throw new Error('只能用 PNG、JPEG、WebP、GIF 图片');
    return updateRecord(r => {
        const wp = { ...(normalizeWallpaper(r.wallpaper) ?? {}), [slot]: id };
        const next = { ...r, wallpaper: wp };
        const old = normalizeWallpaper(r.wallpaper)?.[slot];
        const ops = [{ set: imageKey(id), value: img }];
        if (old && !usedImageIds(next).has(old)) ops.push({ del: imageKey(old) });
        return { record: next, ops };
    });
}

/** 去掉一个位置的壁纸（回到主题自带的） */
export function clearWallpaper(slot) {
    return updateRecord(r => {
        const cur = normalizeWallpaper(r.wallpaper);
        if (!cur?.[slot]) return null;
        const wp = { ...cur };
        delete wp[slot];
        const next = { ...r };
        if (Object.keys(wp).length) next.wallpaper = wp; else delete next.wallpaper;
        return { record: next, ops: usedImageIds(next).has(cur[slot]) ? [] : [{ del: imageKey(cur[slot]) }] };
    });
}

/** 一个位置的壁纸图（PhoneImage）；没设 = null（用主题的） */
export async function wallpaperImage(slot) {
    await ensurePhoneLoaded();
    return getImage(normalizeWallpaper(phoneMem.record?.wallpaper)?.[slot]);
}

// ───────────────────────────── 个人资料（2026-11-29：网名、个性签名、头像） ─────────────────────────────

/** 现在的个人资料（同步，读内存；没有 = {}）。name 是网名 / 昵称，不是真名（真名写在各个会话的 intro 里） */
export const phoneProfile = () => ({ ...(phoneMem.record?.profile ?? {}) });

/**
 * 改网名 / 个性签名：patch 里给了哪个改哪个，'' = 去掉。规则见 types.js PhoneProfile（压成一行、去首尾空白、40 / 100 字）。
 * 没变 = 不写。返回写完后的个人资料（没有 = {}）。
 * @param {{name?: string, signature?: string}} patch
 */
export async function setPhoneProfile(patch) {
    await updateRecord(r => {
        const p = { ...(r.profile ?? {}) };
        if ('name' in patch) { const v = cleanProfileName(patch.name); if (v) p.name = v; else delete p.name; }
        if ('signature' in patch) { const v = cleanSignature(patch.signature); if (v) p.signature = v; else delete p.signature; }
        // 拍一拍的后缀（2026-12-09，phone-pat.js）：别人拍我时显示在后面的字；'' = 去掉
        if ('patSuffix' in patch) { const v = cleanPatSuffix(patch.patSuffix); if (v) p.patSuffix = v; else delete p.patSuffix; }
        return withProfile(r, p);
    });
    return phoneProfile();
}

/** 记录换上新的个人资料（规范化后空了就删掉 profile 键）；没变 = null（不写） */
function withProfile(r, p) {
    const next = { ...r };
    const n = normalizeProfile(p);
    if (n) next.profile = n; else delete next.profile;
    return JSON.stringify(next) === JSON.stringify(r) ? null : { record: next };
}

/**
 * 换头像。图片界面已经按 phone-data.js imagePlan({kind: 'avatar', …}) 处理好（同表情：静态图缩到 512 存 PNG；动图原样，最多 1 MB）。
 * 新图写进去、资料指过去、旧图（没有别处在用的话）删掉，一个事务。
 */
export async function setPhoneAvatar({ dataUrl, w, h }) {
    const id = uid();
    const img = normalizeImage({ id, dataUrl, w, h });
    if (!img) throw new Error('只能用 PNG、JPEG、WebP、GIF 图片');
    return updateRecord(r => {
        const old = normalizeProfile(r.profile)?.avatar;
        // 头像（2026-11-29，types.js「头像」）：旧头像的描述、「问过模型了」的记号作废；记下换头像的时间（每个好友的下一次请求据此带一句提醒）
        const { avatarDesc: _d, avatarAsked: _q, ...base } = r.profile ?? {};
        const next = { ...r, profile: { ...base, avatar: id, avatarAt: Date.now() } };
        const ops = [{ set: imageKey(id), value: img }];
        if (old && !usedImageIds(next).has(old)) ops.push({ del: imageKey(old) });
        return { record: next, ops };
    });
}

/** 去掉头像（回到默认的占位头像），旧图同一个事务删掉 */
export function clearPhoneAvatar() {
    return updateRecord(r => {
        const old = normalizeProfile(r.profile)?.avatar;
        if (!old) return null;
        const { avatar: _a, ...rest } = r.profile;
        const res = withProfile(r, rest);
        if (!res) return null;
        return { ...res, ops: usedImageIds(res.record).has(old) ? [] : [{ del: imageKey(old) }] };
    });
}

/**
 * 「看头像写描述」那次请求之前（phone-gen.js describeMyAvatar）：在个人资料上记下「这张头像已经问过了」（avatarAsked = 图片 id），【写成功才发】。
 * 头像已经换了 / 这张已经问过 → 不写，返回 false（调用方就不发）。一次换头像最多问一次，刷新 / 崩溃也不会再问。
 */
export async function markAvatarAsked(avatarId) {
    let ok = false;
    await updateRecord(r => {
        ok = false;
        const p = normalizeProfile(r.profile);
        if (!p?.avatar || p.avatar !== avatarId || p.avatarAsked === avatarId) return null;
        ok = true;
        return { record: { ...r, profile: { ...r.profile, avatarAsked: avatarId } } };
    });
    return ok;
}

/** 存头像的描述（只在个人资料现在还是这张头像时存；换掉了就丢掉这次的结果）。界面上哪都不显示 */
export function setAvatarDesc(avatarId, desc) {
    const d = cleanAvatarDesc(desc);
    if (!d) return Promise.resolve(null);
    return updateRecord(r => {
        const p = normalizeProfile(r.profile);
        if (!p?.avatar || p.avatar !== avatarId || p.avatarDesc === d) return null;
        return { record: { ...r, profile: { ...r.profile, avatarDesc: d } } };
    });
}

/** 头像图（PhoneImage）；没设 / 图丢了 = null */
export async function avatarImage() {
    await ensurePhoneLoaded();
    return getImage(normalizeProfile(phoneMem.record?.profile)?.avatar);
}

// ───────────────────────────── 表情包的单独导出 / 导入 ─────────────────────────────

/** 表情包文件的对象（界面 JSON.stringify 后下载）。只读标签页也能导出 */
export async function exportStickers() {
    await ensurePhoneLoaded();
    const images = new Map();
    for (const s of phoneMem.record?.stickers ?? []) { if (s.url) continue; const img = await getImage(s.id); if (img) images.set(s.id, img); }
    return stickersFile(phoneMem.record, images);
}

/** 选中的表情导出成带分类的列表对象（界面 JSON.stringify 后下载）；只读标签页也能用 */
export async function exportStickerSelection(ids) {
    await ensurePhoneLoaded();
    const want = new Set(ids), images = new Map();
    const picked = (phoneMem.record?.stickers ?? []).filter(s => want.has(s.id));
    for (const s of picked) { if (s.url) continue; const img = await getImage(s.id); if (img) images.set(s.id, img); }
    return stickerLibraryFile(picked, images);
}

/**
 * 导入表情包文件（并集：图一样的跳过，撞名加「 (2)」）。目录和新图一个事务。
 * @returns {Promise<{added: number, dup: number, skipped: number, renamed: string[]}>}
 */
export async function importStickers(text) {
    const parsed = parseStickersFile(text);
    if (!parsed.ok) throw new Error(parsed.error);
    await ensurePhoneLoaded();
    const ids = (phoneMem.record?.stickers ?? []).map(s => s.id);
    // 判重要比图片：先把本机的图读进来（事务外读；事务里核对目录没变，变了就中止重来）
    const images = new Map();
    const withUrl = new Set((phoneMem.record?.stickers ?? []).filter(s => s.url).map(s => s.id));
    for (const id of ids) { if (withUrl.has(id)) continue; const img = await getImage(id); if (img) images.set(id, img); }
    let res = null;
    await updateRecord(r => {
        if (JSON.stringify((r.stickers ?? []).map(s => s.id)) !== JSON.stringify(ids)) throw new Error('表情库刚刚被改过，请再导入一次');
        res = unionStickers(r.stickers ?? [], images, parsed.stickers, { newId: uid, now: Date.now() });
        if (!res.added) return null;
        return { record: { ...r, stickers: res.list }, ops: res.newImages.map(img => ({ set: imageKey(img.id), value: img })) };
    });
    return { added: res.added, dup: res.dup, skipped: res.skipped, renamed: res.renamed };
}
