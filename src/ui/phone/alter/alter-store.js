// Alter 的读写（2027-01-02；契约 types.js「补记：Alter」）：会话和设置、取素材、图标什么时候出现、寄信和送信。
// 纯逻辑在 src/alter-{data,sample,prompt,letter}.js；会话本身是手机的一个普通会话，发消息 / 回复 / 重说 / 记忆都走 phone-store.js、phone-gen.js 现成的。
// 写都经 phone-store.js 的 updateSession / updateRecord（写前有闸：只读 / 停止保存 / 正在恢复 = 抛带原因的 Error）。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { store } from '../../../store.js';
import { uid } from '../../dom.js';
import { patchPhone } from '../../state.js';
import { phoneMem, ensurePhoneLoaded, getSession, updateSession, updateRecord, phoneWriteBlocked, phoneWriteGuard, onPhoneChange, notifyPhoneChange } from '../phone-store.js';
import { momMem, ensureMomentsLoaded } from '../moments-store.js';
import { isAlterChat } from '../../../phone-kind.js';
import { newAlterSession, sessionIndexEntry, sortIndex, normalizeImage, appendMessages, markRead } from '../../../phone-data.js';
import { paceFloor } from '../../../phone-pace.js';
import { PHONE_INDEX_KEY, sessionKey } from '../../../phone-backup.js';
import { normalizeAlter, normalizeAlterBlocks, alterSettings, isBuiltinAlterBlock, ALTER_APPEAR_CHARS, DEFAULT_ALTER_HOW } from '../../../alter-data.js';
import { sessionItems, momentItems, noteItems, reviewItems, totalChars, buildSample } from '../../../alter-sample.js';
import {
    ALTER_LETTERS_KEY, videoKey, normalizeLetters, storedLetters, normalizeLetter, takeDue, letterRoom, letterDueAt,
    LETTER_UNITS, LETTER_N_MAX, LETTER_TEXT_MAX, LETTER_IMAGES_MAX, LETTER_STICKERS_MAX, LETTER_VIDEO_MAX, LETTER_SENT_TEXT,
} from '../../../alter-letter.js';
import { showAlterApp, alterAppShown } from './alter-app.js';   // 循环依赖：只在函数体里调用
import { setAppBadge } from '../phone.js';                      // 同上

/** 「现在几点」从这里拿（测试换掉它就能拨钟） */
export const alterClock = { now: () => Date.now() };

// ───────────────────────────── 会话和设置 ─────────────────────────────

/** Alter 的会话 id；还没开始 = null。同步，看内存里的目录（手机的数据要先读进来） */
export const alterSessionId = () => sortIndex(phoneMem.index).find(([, e]) => isAlterChat(e))?.[0] ?? null;

/** 改 PhoneRecord.alter：fn(现在生效的设置 {shown, limit, blocks}) 返回要改的那几样 */
function updateAlter(fn) {
    return updateRecord(r => {
        const next = { ...r };
        const a = normalizeAlter({ ...alterSettings(r), ...fn(alterSettings(r)) });
        if (a) next.alter = a; else delete next.alter;
        return JSON.stringify(next) === JSON.stringify(r) ? null : { record: next };
    });
}

/** 现在的设置：{shown, limit, blocks}（默认值补齐的一份拷贝）。同步 */
export const getAlterSettings = () => alterSettings(phoneMem.record);
/** 存条目（整个数组，界面改完 / 拖完 / 开关之后调）：默认七条缺了会补回来 */
export const setAlterBlocks = blocks => updateAlter(() => ({ blocks: normalizeAlterBlocks(blocks) ?? undefined }));
/** 三类素材一共最多多少字（1000–30000，超出夹回）。下次进应用时按新的取 */
export const setAlterLimit = limit => updateAlter(() => ({ limit }));
/** 改一条的文字 / 名字 / 开关：patch = {name?, content?, enabled?}（默认条目的名字改不了） */
export const editAlterBlock = (id, patch) => updateAlter(a => ({ blocks: a.blocks.map(b => (b.id === id ? { ...b, ...patch, id: b.id } : b)) }));
/** 加一条自己的文字条目（放最后），返回它的 id */
export async function addAlterBlock({ name = '', content = '' } = {}) {
    const id = uid();
    await updateAlter(a => ({ blocks: [...a.blocks, { id, name, content, enabled: true }] }));
    return id;
}
/** 删一条自己的条目；默认七条 = 抛错 */
export async function deleteAlterBlock(id) {
    if (isBuiltinAlterBlock(id)) throw new Error('默认的条目不能删，可以关掉');
    await updateAlter(a => ({ blocks: a.blocks.filter(b => b.id !== id) }));
}
/** 「怎么照」恢复默认文字 */
export const resetAlterHow = () => editAlterBlock('how', { content: DEFAULT_ALTER_HOW });

/**
 * 开场：介绍存进「关于我」条目、建会话（介绍非空时也是第一个气泡）、让对面回第一句（亲手发的一次请求，不等它回完）。
 * 已经有会话 = 只返回它的 id，不改介绍、不发请求。
 * @param {string} intro   可以是空的
 * @returns {Promise<string>} 会话 id
 */
export async function startAlter(intro = '') {
    phoneWriteGuard();
    await ensurePhoneLoaded();
    const had = alterSessionId();
    if (had) return had;
    await editAlterBlock('about', { content: String(intro ?? '').trim() });
    const s = newAlterSession({ id: uid(), intro, now: new Date(), newId: uid });
    let index = null, other = null;
    await patchPhone([PHONE_INDEX_KEY], ([idx]) => {
        const sessions = idx?.sessions ?? phoneMem.index.sessions;
        other = Object.entries(sessions).find(([, e]) => isAlterChat(e))?.[0] ?? null;   // 连点两下：只建一个
        if (other) return [];
        index = { sessions: { ...sessions, [s.id]: sessionIndexEntry(s) } };
        return [{ set: sessionKey(s.id), value: s }, { set: PHONE_INDEX_KEY, value: index }];
    });
    if (other) return other;
    phoneMem.sessions.set(s.id, s);
    phoneMem.index = index;
    notifyPhoneChange('index');
    const { startReply } = await import('../chat/chat-room.js');   // 失败提示、排队、重试都照聊天室的老规矩
    startReply(s.id);
    return s.id;
}

// ───────────────────────────── 素材 ─────────────────────────────

const safeGet = key => store.get(key).catch(() => null);

/**
 * 一处一处给出用户亲手写的条目（便宜的在前：内存里已有的会话和朋友圈 → 别的会话 → 书 → RP 存档的划线）。只读，不往缓存里塞东西。
 * max：每一处最多要多少字（alter-sample.js）。
 */
async function* sources(max) {
    const ids = Object.entries(phoneMem.index.sessions).filter(([, e]) => !isAlterChat(e)).map(([id]) => id);
    const loaded = ids.filter(id => phoneMem.sessions.has(id));
    for (const id of loaded) yield sessionItems(phoneMem.sessions.get(id).messages, max);
    await ensureMomentsLoaded().catch(() => {});
    yield momentItems(momMem.record, max);
    for (const id of ids) if (!loaded.includes(id)) yield sessionItems((await safeGet(sessionKey(id)))?.messages, max);
    for (const b of (await safeGet('bookindex'))?.books ?? []) {
        if (b?.hl > 0) yield noteItems((await safeGet(`bookmeta:${b.id}`))?.highlights, max);
        yield reviewItems((await safeGet(`bookcmt:${b?.id}`))?.userReview);
    }
    // RP 存档：先看目录（很小），只读有划线的存档
    for (const k of await store.keys('index:').catch(() => [])) {
        const cardId = k.slice('index:'.length);
        for (const [chatId, c] of Object.entries((await safeGet(k))?.chats ?? {})) if (c?.hl > 0) yield noteItems((await safeGet(`chat:${cardId}:${chatId}`))?.highlights, max);
    }
}

let sample = null;      // 这次进应用取的那一份（只在内存）
let sampling = null;    // 正在取

/** 重新取一次素材（进应用时调） */
export function refreshAlterSample() {
    const p = (async () => {
        await ensurePhoneLoaded();
        const { limit } = getAlterSettings();
        const items = [];
        for await (const list of sources(limit)) items.push(...list);
        return buildSample(items, limit);
    })();
    sampling = p;
    p.then(s => { if (sampling === p) { sample = s; sampling = null; } }, e => { if (sampling === p) sampling = null; console.warn('[Alter] 素材没取出来', e?.message ?? e); });
    return p;
}
/** 现在用的素材 {chat: string[], post: string[], think: string[], total}（phone-gen.js 拼请求、条目页显示用）：正在取就等它，没取过就现取 */
export const ensureAlterSample = async () => (sampling ? sampling : sample ?? refreshAlterSample());

// ───────────────────────────── 图标什么时候出现 ─────────────────────────────

// 【给测试留的开关】有这个 cookie 就当作已经出现（不写存储）。真实用户的浏览器里没有
const TEST_COOKIE = 'smalltalk_test_alter=1';
const testShown = () => { try { return document.cookie.split(/;\s*/).includes(TEST_COOKIE); } catch { return false; } };

/** 该出现了吗：出现过（记着 shown）/ 字数够了 = 把图标建出来。字数够了先记下再出现；只读 / 恢复中不记，也先不出现 */
export async function checkAppear() {
    await ensurePhoneLoaded();
    if (alterAppShown()) return true;
    if (getAlterSettings().shown || testShown()) { showAlterApp(); syncBadge(); return true; }
    let n = 0;
    for await (const list of sources(ALTER_APPEAR_CHARS)) { n += totalChars(list); if (n >= ALTER_APPEAR_CHARS) break; }
    if (n < ALTER_APPEAR_CHARS || phoneWriteBlocked()) return false;
    await updateAlter(() => ({ shown: true }));
    showAlterApp();
    syncBadge();
    return true;
}

/** 桌面图标的红点 = 有没打开的信 */
function syncBadge() {
    setAppBadge('alter', Object.values(phoneMem.index.sessions).some(e => isAlterChat(e) && e.letters > 0));
}

// ───────────────────────────── 信 ─────────────────────────────

/**
 * 寄出一封「致 x 天后」。一个事务：信、图、视频、会话里一条「寄出了一封信」。
 * @param {{text?: string, photos?: {dataUrl: string, w?: number, h?: number}[], stickers?: string[], video?: Blob|null, n: number, unit: 'day'|'week'|'month'}} o
 *   photos：界面已经按聊天图片处理好的（pick-image.js fileToPhoneImage），≤ 9；stickers：表情库里的 id，≤ 9；video：用户选的文件，≤ 50 MB；n：1–999
 * 内容全空、超出上限、时间不对、还没开始聊 = 抛错（message 给人看）
 */
export async function sendLetter({ text = '', photos = [], stickers = [], video = null, n, unit }) {
    phoneWriteGuard();
    await ensurePhoneLoaded();
    const sid = alterSessionId();
    if (!sid) throw new Error('还没开始聊，寄不出去');
    if (!Number.isInteger(n) || n < 1 || n > LETTER_N_MAX || !LETTER_UNITS.includes(unit)) throw new Error('选一个寄到的时间');
    if (Array.from(text.trim()).length > LETTER_TEXT_MAX) throw new Error(`最多写 ${LETTER_TEXT_MAX} 字`);
    if (photos.length > LETTER_IMAGES_MAX) throw new Error(`最多放 ${LETTER_IMAGES_MAX} 张图片`);
    if (stickers.length > LETTER_STICKERS_MAX) throw new Error(`最多放 ${LETTER_STICKERS_MAX} 个表情`);
    if (video && !/^video\//i.test(video.type)) throw new Error('这不是视频文件');
    if (video && video.size > LETTER_VIDEO_MAX) throw new Error(`视频最大 ${LETTER_VIDEO_MAX / 1024 / 1024} MB`);
    const imgs = photos.map(p => normalizeImage({ id: uid(), dataUrl: p?.dataUrl, w: p?.w, h: p?.h }));
    if (imgs.some(x => !x)) throw new Error('只能放 PNG、JPEG、WebP、GIF 图片');
    const lib = new Map((phoneMem.record?.stickers ?? []).map(s => [s.id, s.name]));
    const sentAt = alterClock.now();
    const vid = video ? uid() : null;
    const letter = normalizeLetter({
        id: uid(), sentAt, dueAt: letterDueAt(sentAt, n, unit), text, images: imgs.map(x => x.id),
        stickers: stickers.filter(id => lib.has(id)).map(id => ({ id, name: lib.get(id) })),
        ...(vid ? { video: { id: vid, type: video.type, bytes: video.size } } : {}),
    });
    if (!letter) throw new Error('信里还什么都没有');
    let full = false;
    await updateSession(sid, (s, raw) => {
        full = !letterRoom(normalizeLetters(raw));
        if (full) return s;
        return markRead(appendMessages(s, [{ id: uid(), role: 'system', content: LETTER_SENT_TEXT, at: paceFloor(s, sentAt) }], { now: new Date(), newId: uid }));
    }, {
        newImages: imgs,
        extra: { key: ALTER_LETTERS_KEY, ops: raw => {
            const rec = normalizeLetters(raw);
            return [{ set: ALTER_LETTERS_KEY, value: storedLetters({ ...rec, letters: [...rec.letters, letter] }) }, ...(vid ? [{ set: videoKey(vid), value: video }] : [])];
        } },
    });
    if (full) throw new Error('在路上的信太多了，等几封到了再寄');
}

let checking = null;
/**
 * 送到点的信（不发任何请求）。没有 Alter 会话 / 不能写 = 这次不送。
 * 时机：启动就绪、页面回到可见、恢复备份之后（initAlter）、进 Alter 应用（alter-app.js）。同一时间只跑一次。
 * @returns {Promise<number>} 送到了几封
 */
export function checkLetters() {
    checking ??= deliver().catch(e => { console.warn('[Alter] 这次没送成信（下次再看）', e?.message ?? e); return 0; }).finally(() => { checking = null; });
    return checking;
}
async function deliver() {
    await ensurePhoneLoaded();
    const sid = alterSessionId();
    if (!sid || phoneWriteBlocked()) return 0;
    const now = alterClock.now();
    if (!takeDue(normalizeLetters(await store.get(ALTER_LETTERS_KEY)), now).messages.length) return 0;
    let count = 0;
    await updateSession(sid, (s, raw) => {
        // 会话里已经有同一封（恢复备份带来的）就不再放一次，只从没到的里去掉
        const have = new Set(s.messages.map(m => m.id));
        const msgs = takeDue(normalizeLetters(raw), now).messages.filter(m => !have.has(m.id));
        count = msgs.length;
        return count ? appendMessages(s, msgs, { now: new Date(), newId: uid }) : { ...s };
    }, { extra: { key: ALTER_LETTERS_KEY, ops: raw => [{ set: ALTER_LETTERS_KEY, value: storedLetters(takeDue(normalizeLetters(raw), now).rest) }] } });
    return count;
}

/** 贺卡翻开了（界面在用户点开那一刻调）。已经开过 / 不是信 = 不写 */
export async function markLetterOpened(messageId) {
    const sid = alterSessionId();
    if (!sid) return;
    await updateSession(sid, s => {
        const i = s.messages.findIndex(m => m.id === messageId);
        if (!s.messages[i]?.letter || s.messages[i].letter.opened) return s;
        return { ...s, messages: s.messages.map((m, k) => (k === i ? { ...m, letter: { ...m.letter, opened: true } } : m)) };
    });
}

/** 信里的视频文件（letter.video.id）。不在这台设备上（恢复时没带过来）= null */
export async function getLetterVideo(id) {
    const v = id ? await store.get(videoKey(id)) : null;
    return v instanceof Blob ? v : null;
}

// ───────────────────────────── 启动 ─────────────────────────────

let inited = false;
/** 启动时挂一次（app.js） */
export function initAlter() {
    if (inited) return;
    inited = true;
    onPhoneChange(({ what }) => {
        syncBadge();
        if (what !== 'reload') return;
        sample = null;   // 恢复备份之后：素材重取、备份里出现过的图标跟着出现、到点的信送来
        checkAppear().catch(() => {});
        checkLetters();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkLetters(); });
    ensurePhoneLoaded().then(() => {
        checkLetters();
        // 出现过的马上放上桌面；没出现过的等页面闲下来再数字数
        if (getAlterSettings().shown || testShown()) return checkAppear();
        const idle = globalThis.requestIdleCallback ?? (fn => setTimeout(fn, 3000));
        idle(() => checkAppear().catch(e => console.warn('[Alter] 没数成', e?.message ?? e)), { timeout: 15000 });
    }).catch(e => console.warn('[Alter] 启动时没读出手机的数据', e?.message ?? e));
}
