// 手机的数据在整体备份里怎么带、恢复时怎么并（纯函数，Node 里可测：test/phone-backup.test.mjs）。契约见 types.js「手机第一步」的「备份和恢复」。
// backup.js 的 buildBackup / countBackup / summaryText 调这里；ui/backup.js 在恢复的写入事务里用 planPhoneImport 的结果。
//
// 存储键（四种，都在 IndexedDB smalltalk / kv）：
//   'phone'               PhoneRecord：聊天预设（内容）、表情目录（内容）、三张壁纸和个人资料（设置）、手机用的模型和上次选的预设（当前选择）
//   'phonechat:<id>'      一个会话（内容）
//   'phoneimg:<id>'       一张图（表情、壁纸或个人头像的字节）
//   'phoneindex'          会话目录（能重建，不进备份）
//
// 备份文件里是一个可选的顶层字段 phone（PhoneBackup）；version 仍是 1。旧版本的页面不认识这个字段：parseBackup / planBackupImport 只看
// cards / presets / global / endpoints，phone 被忽略——不报错，手机以外的东西照常恢复（test/phone-backup.test.mjs 钉着）。
// 没用过手机的人：存储里没有这些键 → 备份里没有 phone 字段，和以前逐字相同。
//
// 恢复的规矩（三类）：
//   内容（会话、聊天预设库、表情）：取并集，本机的一条不删不改；判重只比内容。
//   设置（三张壁纸、个人资料、聊天规则开关 + 全局默认预设（2026-12-05））：空浏览器直接用备份的；已有数据时并进「是否应用备份中的……」那一句问话（答「是」才换：壁纸按位置换、备份里没有的位置不动；
//     个人资料整份换成备份的）。两样跟着同一个回答。
//   当前选择（手机用的模型、上次选的预设）：不导出、永不从备份拿。

import {
    normalizePhoneRecord, normalizeSession, normalizeChatPreset, normalizeImage, normalizeStickers, normalizeWallpaper, normalizeProfile, cleanStickerName, cleanFolderName, cleanStickerUrl,
    stickerNamer, buildPhoneIndex, phoneDoc, phoneRecordHasContent, usedImageIds, builtinPreset, WALLPAPER_SLOTS, DEFAULT_PRESET_ID, DEFAULT_PRESET_NAME, MAX_STICKERS,
    normalizeChatRules, legacyRulesFrom, globalPresetId, presetLibrary, FIXED_BLOCKS, normalizeBookPreset, builtinBookPreset, DEFAULT_BOOK_PRESET_NAME,
} from './phone-data.js';
import { isGroupChat, isAlterChat, isGroupTarget, targetSessionId, groupTarget } from './phone-kind.js';
import { normalizeAlter } from './alter-data.js';   // Alter（2027-01-02）
import { ALTER_LETTERS_KEY, normalizeLetters, storedLetters, letterImageIds } from './alter-letter.js';
import { normalizeSessionMemory } from './phone-memory.js';
import { guessImageIds } from './phone-guess.js';   // 猜猜看的图（2026-12-17）：进 phone.photos，恢复时换新 id
import { mergeHighlights } from './highlight.js';
import { MOMENTS_KEY, normalizeMoments, momentsForBackup, momentsImageIds, planMomentsImport, momentsSummaryBits } from './phone-moments.js';
import { makeUniqueNamer } from './migrate.js';
import { momentsSettings, normalizeAutoSettings, MOMENTS_KEEP_MAX } from './phone-auto.js';
import { CAL_KEY, normalizeCalendar, calendarForBackup, planCalendarImport, migrateAppointments, legacyToEvents, MAX_EVENTS } from './phone-calendar.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';

// ───────────────────────────── 键 ─────────────────────────────

export const PHONE_KEY = 'phone';
export const PHONE_INDEX_KEY = 'phoneindex';
export const SESSION_PREFIX = 'phonechat:';
export const IMAGE_PREFIX = 'phoneimg:';
export const sessionKey = id => `${SESSION_PREFIX}${id}`;
export const imageKey = id => `${IMAGE_PREFIX}${id}`;
/** 进整体备份的手机键（目录 'phoneindex' 能重建，不算）。朋友圈 'phonemoments'（2026-11-29）：只有帖子进备份，记录上的状态不带（phoneForBackup） */
// 日历 'phonecal'（2026-11-30）：只有事项进备份（不带 id、since），phoneForBackup 处理
// Alter 没到的信 'alterletters'（2027-01-02）也在内；视频 'altervid:*' 不在（只跟着音乐那一项进 zip，ui/media-backup.js）
export const isPhoneBackupKey = k => k === PHONE_KEY || k === MOMENTS_KEY || k === CAL_KEY || k === ALTER_LETTERS_KEY || k.startsWith(SESSION_PREFIX) || k.startsWith(IMAGE_PREFIX);
/** 所有手机键（含目录）。「空浏览器」判定、清理用 */
export const isPhoneKey = k => isPhoneBackupKey(k) || k === PHONE_INDEX_KEY;

/** 键 = 前缀 + 记录里的 id：对不上的记录（手改的）不认，同 backup.js buildBackup 对 card: / chat: 的处理 */
const idOf = (key, prefix, value) => (isObj(value) && key === `${prefix}${value.id}` ? value.id : null);

/** 键值表里拆出手机的几样（规范化过）：{record, sessions: PhoneSession[], images: Map<id, PhoneImage>, moments: 'phonemoments' 记录|null, calendar: 'phonecal' 记录|null, letters: 'alterletters' {letters, done}} */
export function phoneEntriesFrom(entries) {
    let record = null, moments = null, calendar = null, letters = normalizeLetters(null);
    const sessions = [], images = new Map();
    for (const [k, v] of Object.entries(entries ?? {})) {
        if (k === PHONE_KEY) record = normalizePhoneRecord(v, { newId: fallbackId });
        else if (k === MOMENTS_KEY) moments = normalizeMoments(v);
        else if (k === CAL_KEY) calendar = normalizeCalendar(v);
        else if (k === ALTER_LETTERS_KEY) letters = normalizeLetters(v);
        else if (k.startsWith(SESSION_PREFIX) && idOf(k, SESSION_PREFIX, v)) { const s = normalizeSession(v); if (s) sessions.push(s); }
        else if (k.startsWith(IMAGE_PREFIX) && idOf(k, IMAGE_PREFIX, v)) { const img = normalizeImage(v); if (img) images.set(img.id, img); }
    }
    sessions.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || (a.id < b.id ? -1 : 1));
    return { record, sessions, images, moments, calendar, letters };
}
// 读档时预设 id 重复（手改的数据）要换一个新 id；这里只在导出 / 计划时用到，给一个确定的就行
let fallbackSeq = 0;
const fallbackId = () => `p-dup-${++fallbackSeq}`;

/**
 * 「空浏览器」判定里手机这一项（backup.js isEmptyForRestore 的 phone 参数）：有会话、有图，或 'phone' 记录里有内容 / 设置 → 有数据。
 * 只有当前选择（选了哪个模型）的 'phone' 记录不算。
 * @param {string[]} keys   存储里全部的键
 * @param {any} phoneRecord 存储里 'phone' 的值
 */
export const hasPhoneData = (keys, phoneRecord) =>
    keys.some(k => k === MOMENTS_KEY || k === CAL_KEY || k === ALTER_LETTERS_KEY || k.startsWith(SESSION_PREFIX) || k.startsWith(IMAGE_PREFIX)) || phoneRecordHasContent(normalizePhoneRecord(phoneRecord, { newId: fallbackId }));

// ───────────────────────────── 导出 ─────────────────────────────

/**
 * 存储里的手机数据 → 备份里的 phone 字段（types.js PhoneBackup）。什么都没有 = null（不写这个字段）。
 *   presets：PhoneRecord.presets 原样（规范化过，含改过的 'default'）；sessions：全部会话（规范化过，含收藏）；
 *   wallpaper：每个位置各自的图内联成 {dataUrl, w?, h?}（图丢了的位置不带）；
 *   profile：个人资料（设置），头像的图内联成 avatar: {dataUrl, w?, h?}（图丢了就不带 avatar；剩下什么都没有就不写 profile）；
 *   stickers：带图（opts.stickers 为 false 时不带，另写 stickersOmitted: true——库是空的就不写这个标记）。图丢了的表情不带。
 *   photos（2026-11-29，types.js「发图片」）：会话里图片气泡引用的图 [{id, dataUrl, w?, h?}]（id 是本机的，和 sessions 里的 messages[].image 对得上）；
 *     和表情包跟着同一个勾：opts.stickers 为 false 时不带，另写 photosOmitted: true（本来就没有聊天图片就不写）。图丢了的不带。
 *   rules / defaultPresetId / groupDefaultPresetId（2026-12-05、12-30）：「规则」的开关（只写关掉的）和私聊默认、群聊默认预设的 id（设置；默认 / 没设过时不写）。
 *   alter / alterLetters（2027-01-02，types.js「补记：Alter」）：Alter 的设置和没到的信（信里的图也在 photos 里；视频不在这份里）。没用过 = 不写。
 *   不导出：modelRef、lastPresetId（当前选择）、'phoneindex'（能重建）、孤儿图。
 * @param {Record<string, any>} entries   键 → 存储里的值（只看手机的键，别的忽略）
 * @param {{stickers?: boolean}} [opts]
 */
export function phoneForBackup(entries, { stickers = true } = {}) {
    const { record, sessions, images, moments, calendar, letters } = phoneEntriesFrom(entries);
    const out = {};
    if (record?.alter) out.alter = structuredClone(record.alter);
    const lt = storedLetters(letters);
    if (lt) out.alterLetters = structuredClone(lt);
    if (record?.presets?.length) out.presets = structuredClone(record.presets);
    if (record?.bookPresets?.length) out.bookPresets = structuredClone(record.bookPresets);   // 书评预设库（2026-12-30）：同上；选中哪套是当前选择，不带
    // 聊天规则开关和全局默认预设（2026-12-05，设置）：默认（全开 / 'default'）时不写，没用过的人备份逐字不变
    if (record?.rules) out.rules = structuredClone(record.rules);
    if (record?.defaultPresetId) out.defaultPresetId = record.defaultPresetId;
    if (record?.groupDefaultPresetId) out.groupDefaultPresetId = record.groupDefaultPresetId;   // 群聊默认（2026-12-30）：没单独设过 = 不写
    // 会话上不带 handledUntil（日历的「已处理到」，这台设备的状态）和旧的 appointments（2026-11-30：还没迁走的旧约定转成日历事项一起带，见下面 calendar）
    if (sessions.length) out.sessions = structuredClone(sessions).map(({ handledUntil: _h, appointments: _a, ...s }) => s);
    const wp = normalizeWallpaper(record?.wallpaper);
    if (wp) {
        const w = {};
        for (const slot of WALLPAPER_SLOTS) { const img = wp[slot] && images.get(wp[slot]); if (img) w[slot] = inlineImage(img); }
        if (Object.keys(w).length) out.wallpaper = w;
    }
    const prof = profileForBackup(record?.profile, images);
    if (prof) out.profile = prof;
    // 有链接（url）的表情没有本机图：只带目录项（名字 / 文件夹 / 链接），不带图
    const lib = (record?.stickers ?? []).filter(s => s.url || images.has(s.id));
    if (lib.length) {
        if (stickers) out.stickers = lib.map(s => (s.url ? structuredClone(s) : { ...structuredClone(s), ...inlineImage(images.get(s.id)) }));
        else out.stickersOmitted = true;
    }
    // 聊天图片：按会话、按气泡的顺序，同一个 id 只带一次
    // 角色的聊天头像（2026-11-29，types.js「头像」）也跟着这一组走（同一个勾）：id 和 sessions 里的 chatAvatar.img 对得上
    // 朋友圈（2026-11-29，types.js「朋友圈」）：只带帖子（moments.posts）；用户帖子里的图也跟着这一组走（同一个勾），id 和 posts[].images 对得上
    const mom = momentsForBackup(moments);
    if (mom) out.moments = mom;
    // 日历（2026-11-30，types.js「Calendar」）：只带事项 {at, what, who, rep?, by}；会话上还没迁走的旧约定先在内存里迁过来再一起带
    let legacySeq = 0;
    const cal = calendarForBackup(migrateAppointments(calendar, sessions, { newId: () => `legacy-${++legacySeq}` }).rec);
    if (cal) out.calendar = cal;
    const photoIds = [...new Set([...sessions.flatMap(s => [...s.messages.filter(m => typeof m.image === 'string' && m.image).map(m => m.image), ...(s.chatAvatar?.img ? [s.chatAvatar.img] : []), ...(s.chatBg?.img ? [s.chatBg.img] : []), ...guessImageIds(s), ...letterImageIds(s)]),
        ...momentsImageIds(moments), ...letters.letters.flatMap(l => l.images ?? [])])].filter(id => images.has(id));
    if (photoIds.length) {
        if (stickers) out.photos = photoIds.map(id => ({ id, ...inlineImage(images.get(id)) }));
        else out.photosOmitted = true;
    }
    return Object.keys(out).length ? out : null;
}
const inlineImage = img => ({ dataUrl: img.dataUrl, ...(img.w ? { w: img.w } : {}), ...(img.h ? { h: img.h } : {}) });

/** 本机的个人资料 → 备份里的样子（头像换成内联的图；图丢了就不带头像）。什么都没有 = null */
function profileForBackup(profile, images) {
    const p = normalizeProfile(profile);
    if (!p) return null;
    // avatarAt / avatarAsked（换头像的时间、问过模型的记号，2026-11-29）是这台设备的状态，不带；头像的描述 avatarDesc 跟着头像的图走（图丢了就不带）
    const { avatar, avatarAt: _t, avatarAsked: _q, avatarDesc, ...rest } = structuredClone(p);
    const img = avatar && images.get(avatar);
    const out = { ...rest, ...(img ? { avatar: inlineImage(img), ...(avatarDesc ? { avatarDesc } : {}) } : {}) };
    return Object.keys(out).length ? out : null;
}

/** 备份里手机的东西有多少（导出框小计、恢复框的「这次将导入」） */
export function countPhone(p) {
    const ok = isObj(p);
    return {
        sessions: ok && Array.isArray(p.sessions) ? p.sessions.filter(s => !isAlterChat(s)).length : 0,
        presets: ok && Array.isArray(p.presets) ? p.presets.length : 0,
        stickers: ok && Array.isArray(p.stickers) ? p.stickers.length : 0,
        wallpapers: ok && isObj(p.wallpaper) ? WALLPAPER_SLOTS.filter(s => isObj(p.wallpaper[s])).length : 0,
        profile: ok && !!backupProfile(p.profile) ? 1 : 0,
        stickersOmitted: ok && p.stickersOmitted === true,
        photos: ok && Array.isArray(p.photos) ? p.photos.length : 0,
        photosOmitted: ok && p.photosOmitted === true,
        moments: ok && isObj(p.moments) && Array.isArray(p.moments.posts) ? p.moments.posts.length : 0,
        calendar: ok && isObj(p.calendar) && Array.isArray(p.calendar.events) ? p.calendar.events.length : 0,
    };
}

/** 表情包大概多大（导出框里「带上表情包（N 个，约 X MB）」用）：data URL 字符串的总长度，按字节算 */
export const stickersBytes = p => (isObj(p) && Array.isArray(p.stickers) ? p.stickers.reduce((n, s) => n + (typeof s.dataUrl === 'string' ? s.dataUrl.length : 0), 0) : 0);
/** 聊天图片大概多大（和表情包同一个勾，导出框里一起说） */
export const photosBytes = p => (isObj(p) && Array.isArray(p.photos) ? p.photos.reduce((n, s) => n + (typeof s?.dataUrl === 'string' ? s.dataUrl.length : 0), 0) : 0);

// ───────────────────────────── 单独导出 / 导入表情包 ─────────────────────────────

export const STICKERS_FORMAT = 'smalltalk-stickers';
/** 表情包文件：{format, version: 1, stickers: [{name, folder?, dataUrl | url}]}（明文，不含 key）。有链接的表情带 url、不带图；图丢了的本机表情不带 */
export function stickersFile(record, images) {
    const list = (normalizeStickers(record?.stickers)).filter(s => s.url || images.get(s.id)).map(s => ({ name: s.name, ...(s.folder ? { folder: s.folder } : {}), ...(s.url ? { url: s.url } : { dataUrl: images.get(s.id).dataUrl }) }));
    return { format: STICKERS_FORMAT, version: 1, stickers: list };
}
/** 读表情包文件（只认形状；每一项的清洗在 unionStickers 里） */
export function parseStickersFile(text) {
    let d;
    try { d = JSON.parse(text); } catch { return { ok: false, error: '这个文件不是 JSON' }; }
    if (!isObj(d) || d.format !== STICKERS_FORMAT || !Array.isArray(d.stickers)) return { ok: false, error: '这不是 Juttu 的表情包文件' };
    if (d.version !== 1) return { ok: false, error: '表情包文件的版本不认识' };
    return { ok: true, stickers: d.stickers };
}

// ───────────────────────────── 判重签名 ─────────────────────────────

/** 键排好序的 JSON（和 backup.js canonical 同一个写法；这里不 import backup.js，因为 backup.js 要 import 这个文件） */
export function canonical(v) {
    return JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));
}

/**
 * 聊天预设的「内容」：去掉 id、名字、时间（名字不算内容，同 RP 预设）。
 * 条目（2026-12-08 blocks）：比顺序、每条的名字 / 内容 / 开关、占位的种类；条目自己的 id 不比（两台设备上各自加的同样内容的条目 id 不同），
 * 只有三个固定 id（sys / traits / format，群聊里有特别的意义）算内容。旧形状的预设先经 normalizeChatPreset 迁移，所以旧备份里没改过的那套和本机迁移过的认成同一套。
 */
export function chatPresetSig(p) {
    const n = normalizeChatPreset(p);
    if (!n) return null;
    const { id: _i, name: _n, createdAt: _c, updatedAt: _u, blocks, ...rest } = n;
    const sigBlocks = blocks.map(b => (b.marker ? { marker: b.marker } : { fixed: FIXED_BLOCKS[b.id] ? b.id : '', name: b.name, content: b.content, enabled: b.enabled }));
    return canonical({ ...rest, blocks: sigBlocks });
}

/** 书评预设的「内容」（2026-12-30）：酒馆预设的本体，不看 id、名字、时间 */
export function bookPresetSig(p) {
    const n = normalizeBookPreset(p);
    return n && canonical(n.preset);
}

/**
 * 会话的「内容」：参与的卡（换算后）+ 每条消息的 {role, content, at, from（换算后）}。
 * 不看：id、标题、intro、预设的选择、readAt、置顶、收藏、消息 id、sticker（契约：备份里可能没带表情，sticker 可能对不上）。
 * @param {Object} s       已规范化
 * @param {(id: string) => string} mapCard   卡 id 换算（本机这一边原样）
 */
export function sessionSig(s, mapCard = x => x) {
    const body = [s.cards.map(mapCard), s.messages.map(m => [m.role, m.content, m.at, m.from ? mapCard(m.from) : null])];
    // 群聊（2026-11-30，types.js「群聊」）：签名里多一个 'group' 标记（成员集合 + 消息照旧），只剩一个成员的群不会和那张卡的私聊撞成「重复」。
    // 群名、勾选（noDesc / noWi）、备注不算内容。私聊的签名一个字不变
    return canonical(isGroupChat(s) ? [...body, 'group'] : isAlterChat(s) ? [...body, 'alter'] : body);
}

/** 群设定里的卡 id 换算：noDesc 里的卡 id；spans（成员的在群区间）的键 = 卡 id（换算后撞在一起的并起来）；noWi 的钥匙里卡自带的那种（'c:<卡 id>:<uid>'）。书名的钥匙原样 */
function mapGroup(g, mapCard) {
    if (!isObj(g)) return g;
    const out = { ...g };
    if (Array.isArray(g.noDesc)) out.noDesc = g.noDesc.map(id => (isNonEmptyStr(id) ? mapCard(id) : id));
    if (Array.isArray(g.noWi)) out.noWi = g.noWi.map(k => { const m = /^c:([^:]*):(.*)$/s.exec(String(k)); return m ? `c:${mapCard(m[1])}:${m[2]}` : k; });
    if (isObj(g.spans)) {
        const spans = {};
        for (const [id, list] of Object.entries(g.spans)) {
            const to = mapCard(id);
            if (Array.isArray(list)) spans[to] = [...(spans[to] ?? []), ...list];
        }
        out.spans = spans;
    }
    // 群聊匿名（2026-12-17）：开着匿名时这一轮的对照表 anon.map 的键是卡 id（'me' 不动）；换算后撞在一起的留第一个
    if (isObj(g.anon) && isObj(g.anon.map)) {
        const map = {};
        for (const [k, c] of Object.entries(g.anon.map)) { const to = k === 'me' ? k : mapCard(k); if (!Object.hasOwn(map, to)) map[to] = c; }
        out.anon = { ...g.anon, map };
    }
    return out;
}

// ───────────────────────────── 壁纸（设置） ─────────────────────────────

/**
 * 备份里的壁纸有哪几个位置和本机的不一样（不一样才算「一样可以应用的设置」，才进那句问话）。
 * 备份里没有的位置不算（备份里缺 = 没有，本机的不动）。
 * @param {Object} backupPhone   备份里的 phone 字段
 * @param {{record: Object|null, images: Map}} local
 * @returns {string[]}  'lock' / 'home'
 */
export function wallpaperChanges(backupPhone, local) {
    const theirs = isObj(backupPhone?.wallpaper) ? backupPhone.wallpaper : {};
    const mine = normalizeWallpaper(local?.record?.wallpaper) ?? {};
    return WALLPAPER_SLOTS.filter(slot => {
        const t = backupImage(theirs[slot]);
        if (!t) return false;
        const m = mine[slot] && local.images.get(mine[slot]);
        return !m || m.dataUrl !== t.dataUrl;
    });
}
/** 备份里内联的一张图 → PhoneImage 的形状（id 先空着）；坏的 = null */
const backupImage = v => (isObj(v) ? normalizeImage({ ...v, id: 'x' }) : null);

// ───────────────────────────── 个人资料（设置，2026-11-29） ─────────────────────────────

/**
 * 备份里的 profile → {profile: 规范化后的资料（avatar 先不填）, avatar: 头像图（PhoneImage 形状，id 先空着）|null}；什么都没有 = null。
 * 坏头像（不是认得的图片）当没有头像，名字 / 签名照样算。
 */
function backupProfile(v) {
    if (!isObj(v)) return null;
    const avatar = backupImage(v.avatar);
    const { avatar: _a, avatarAt: _t, avatarAsked: _q, ...rest } = v;
    // 头像的描述只在有头像时才认（normalizeProfile 的规则）：先拿占位 id 规范化，再把占位去掉（真的 id 由 planPhoneImport 给）
    const p = normalizeProfile(avatar ? { ...rest, avatar: 'x' } : rest);
    if (p) delete p.avatar;
    if (!p && !avatar) return null;
    return { profile: p && Object.keys(p).length ? p : {}, avatar };
}

/** 资料里能比较的部分：名字、签名、头像的图（不比图片 id——两边的 id 不会一样） */
// 拍一拍的后缀（2026-12-09，profile.patSuffix）也算：只有它不同也是「一样可以应用的设置」
const profileKey = (p, avatarData) => canonical([p?.name ?? null, p?.signature ?? null, avatarData ?? null, ...(p?.patSuffix ? [p.patSuffix] : [])]);

/**
 * 备份里的个人资料和本机的不一样吗（不一样才算「一样可以应用的设置」，才进那句问话）。备份里没有 profile = 不算。
 * @param {Object} backupPhone
 * @param {{record: Object|null, images: Map}} local
 */
export function profileChanged(backupPhone, local) {
    const theirs = backupProfile(backupPhone?.profile);
    if (!theirs) return false;
    const mine = normalizeProfile(local?.record?.profile);
    const mineImg = mine?.avatar ? local.images.get(mine.avatar) : null;
    return profileKey(theirs.profile, theirs.avatar?.dataUrl) !== profileKey(mine, mineImg?.dataUrl);
}

// ───────────────────────────── 聊天规则开关和全局默认预设（设置，2026-12-05） ─────────────────────────────

/**
 * 备份里的「设置」这一块：{rules: 关掉的开关|null（全开）, defaultId: 备份里全局默认那套的 id, defaultPreset: 那套（规范化过；是没存过的出厂默认 = null）}。
 * 旧备份（2026-12-05 以前）没有 rules 字段、开关在 'default' 预设上：照 legacyRulesFrom 读出来（和本机的旧数据同一套搬法）。
 */
export function incomingChatSettings(backupPhone) {
    const bp = isObj(backupPhone) ? backupPhone : {};
    const rules = isObj(bp.rules) ? normalizeChatRules(bp.rules) : legacyRulesFrom(bp.presets);
    const list = Array.isArray(bp.presets) ? bp.presets.map(normalizeChatPreset).filter(Boolean) : [];
    const want = isNonEmptyStr(bp.defaultPresetId) && list.some(p => p.id === bp.defaultPresetId) ? bp.defaultPresetId : DEFAULT_PRESET_ID;
    // 群聊默认（2026-12-30）：备份里没写 / 指着的那套不在 = null（这一项不算，本机的不动）。'default' 而备份里没存那一套 = 出厂默认（groupPreset null）
    const gw = bp.groupDefaultPresetId;
    const groupDefaultId = gw === DEFAULT_PRESET_ID || (isNonEmptyStr(gw) && list.some(p => p.id === gw)) ? gw : null;
    return { rules, defaultId: want, defaultPreset: list.find(p => p.id === want) ?? null, groupDefaultId, groupPreset: list.find(p => p.id === groupDefaultId) ?? null };
}

/**
 * 备份里的聊天规则 / 全局默认和本机的不一样吗（不一样才算「一样可以应用的设置」，才进那句问话；问话里叫「手机聊天规则和默认预设」）。
 * 规则：九个开关逐个比；全局默认：比两边全局默认那套的【内容】（id 两边对不上）。备份里没有 phone = 不算；备份里的全局默认是出厂默认 = 这一项不算。
 * @param {Object} backupPhone
 * @param {{record: Object|null}} local
 */
export function chatSettingsChanged(backupPhone, local) {
    if (!isObj(backupPhone)) return false;
    const theirs = incomingChatSettings(backupPhone);
    const mine = local?.record ?? null;
    if (canonical(theirs.rules ?? {}) !== canonical(normalizeChatRules(mine?.rules) ?? {})) return true;
    const mineSig = group => { const gid = globalPresetId(mine, group); return chatPresetSig((mine?.presets ?? []).find(p => p.id === gid) ?? builtinPreset()); };
    if (theirs.defaultPreset && chatPresetSig(theirs.defaultPreset) !== mineSig(false)) return true;
    // 群聊默认（2026-12-30）：备份里单独设过才比。它是出厂默认、而本机已经没有出厂内容的一套（默认那套改过了）= 应用不了，不算
    if (!theirs.groupDefaultId) return false;
    const theirSig = chatPresetSig(theirs.groupPreset ?? builtinPreset());
    if (!theirs.groupPreset && !presetLibrary(mine).some(p => chatPresetSig(p) === theirSig)) return false;
    return theirSig !== mineSig(true);
}

// ───────────────────────────── 表情并集（恢复和「导入表情包」共用） ─────────────────────────────

/**
 * 表情取并集：图片（dataUrl）一样 = 同一个表情（保留本机的名字和文件夹，记下 备份 id → 本机 id）；新的换新 id，名字撞了加「 (2)」。
 * 名字规范化后空了、图不是认得的图片 → 跳过（计入 skipped）。库满了（MAX_STICKERS）后面的跳过。
 * @param {Object[]} mine        本机的表情目录（规范化过）
 * @param {Map<string, Object>} images   本机的图（id → PhoneImage）
 * @param {any[]} theirs         备份 / 表情包文件里的 [{id?, name, folder?, dataUrl, w?, h?, at?}]
 * @param {{newId: () => string, now: number}} deps
 * @returns {{list: Object[], newImages: Object[], idMap: Map<string, string>, added: number, dup: number, renamed: string[], skipped: number}}
 */
export function unionStickers(mine, images, theirs, { newId, now }) {
    const list = [...(mine ?? [])];
    const byData = new Map();
    const byUrl = new Map();   // 有链接的表情：链接一样 = 同一个表情（没有本机图可比）
    for (const s of list) {
        if (s.url) { if (!byUrl.has(s.url)) byUrl.set(s.url, s.id); continue; }
        const img = images.get(s.id); if (img && !byData.has(img.dataUrl)) byData.set(img.dataUrl, s.id);
    }
    const nameFor = stickerNamer(list);
    const newImages = [], idMap = new Map(), renamed = [];
    let added = 0, dup = 0, skipped = 0;
    for (const t of Array.isArray(theirs) ? theirs : []) {
        const img = isObj(t) ? backupImage(t) : null;
        const url = !img && isObj(t) ? cleanStickerUrl(t.url) : undefined;
        const want = isObj(t) ? cleanStickerName(t.name) : '';
        if ((!img && url === undefined) || !want) { skipped++; continue; }
        const hit = img ? byData.get(img.dataUrl) : byUrl.get(url);
        if (hit) { dup++; if (isNonEmptyStr(t.id)) idMap.set(t.id, hit); continue; }
        if (list.length >= MAX_STICKERS) { skipped++; continue; }
        const id = newId();
        const name = nameFor(want);
        if (name !== want) renamed.push(`表情「${want}」→「${name}」`);
        const s = { id, name };
        const folder = cleanFolderName(t.folder);   // 旧文件里的 desc 不再读
        if (folder !== undefined) s.folder = folder;
        if (url !== undefined) s.url = url;
        s.at = typeof t.at === 'number' && Number.isFinite(t.at) ? t.at : now;
        list.push(s);
        if (img) { newImages.push({ ...img, id }); byData.set(img.dataUrl, id); } else byUrl.set(url, id);
        if (isNonEmptyStr(t.id)) idMap.set(t.id, id);
        added++;
    }
    return { list, newImages, idMap, added, dup, renamed, skipped };
}

// ───────────────────────────── 预设库并集（聊天预设、书评预设共用） ─────────────────────────────

const CHAT_PRESETS = { label: '聊天预设', normalize: normalizeChatPreset, sigOf: chatPresetSig, builtin: builtinPreset, defaultName: DEFAULT_PRESET_NAME };
const BOOK_PRESETS = { label: '书评预设', normalize: normalizeBookPreset, sigOf: bookPresetSig, builtin: builtinBookPreset, defaultName: DEFAULT_BOOK_PRESET_NAME };

/**
 * 备份里的一个预设库并进本机的。判重只比内容（sigOf：去掉 id / 名字 / 时间）：
 *   内容和本机某一套相同 → 就是那一套（跳过，map 换算到它）；
 *   备份里的 'default'：本机的 'default' 没改过（没存过 / 等于出厂）→ 直接用进来的当本机的默认（空浏览器也是这一条）；改过 → 另存为一套新的「默认…预设（来自备份）」，不动本机的默认；
 *   别的：id 本机没用过就照用（下次再恢复同一份按 id + 内容一眼认出），用过了（id 相同、内容不同）→ 换新 id；名字撞了加「 (2)」。
 * @param {Object[]|undefined} mine   本机的（规范化过）
 * @param {any} theirs                备份里的（没清洗过）
 * @param {typeof CHAT_PRESETS} kind
 * @param {{newId: () => string, summary: {renamed: string[], skipped: string[]}}} deps   改名 / 跳过的说明直接加进 summary
 * @returns {{presets: Object[], map: Map<string, string>, sigToId: Map<string, string>, builtinSig: string, added: number, dup: number}}   map：备份 id → 本机 id
 */
function mergePresets(mine, theirs, { label, normalize, sigOf, builtin, defaultName }, { newId, summary }) {
    const presets = [...(mine ?? [])];
    const map = new Map(), sigToId = new Map();
    let added = 0, dup = 0;
    for (const p of presets) { const s = sigOf(p); if (s && !sigToId.has(s)) sigToId.set(s, p.id); }
    const builtinSig = sigOf(builtin());
    const storedDefault = presets.find(p => p.id === DEFAULT_PRESET_ID);
    const defaultSig = sigOf(storedDefault ?? builtin());
    if (!sigToId.has(defaultSig)) sigToId.set(defaultSig, DEFAULT_PRESET_ID);
    // 本机的默认「没改过」：根本没存过，或存着但内容等于出厂【而且名字也是出厂名】（只改过名字也算改过，不能被备份冲掉名字；
    // LEGACY_* 换成新默认的那份、只因搬走规则开关而变化的那份，规范化后内容就等于出厂，照样算没改过）
    const localDefaultPristine = !storedDefault || (defaultSig === builtinSig && storedDefault.name === defaultName);
    const takenIds = new Set([DEFAULT_PRESET_ID, ...presets.map(p => p.id)]);
    const presetName = makeUniqueNamer(presets.map(p => p.name));
    // 先处理备份里的 'default'，再处理其余各套（复核 2026-12-05 查出的丢数据：本机默认被换掉之后，「出厂内容 → 'default'」那条判重映射
    // 已经不对了；若先处理了别的套，出厂内容的那套会被当成重复吞掉、用它的会话被换算到改过的默认上。所以替换要先发生、映射跟着撤）
    const incoming = Array.isArray(theirs) ? theirs : [];
    const ordered = [...incoming.filter(x => isObj(x) && x.id === DEFAULT_PRESET_ID), ...incoming.filter(x => !(isObj(x) && x.id === DEFAULT_PRESET_ID))];
    for (const raw of ordered) {
        const p = normalize(raw);
        if (!p) { summary.skipped.push(`1 个${label}（格式不对）`); continue; }
        const sig = sigOf(p);
        if (p.id === DEFAULT_PRESET_ID) {
            if (sig === defaultSig) { map.set(p.id, DEFAULT_PRESET_ID); dup++; continue; }
            if (localDefaultPristine) {
                // 本机的默认是出厂的样子（用户没改过）：备份里改过的默认直接当本机的默认（名字也用备份的）
                const i = presets.findIndex(x => x.id === DEFAULT_PRESET_ID);
                if (i >= 0) presets[i] = p; else presets.unshift(p);
                // 本机的 'default' 不再是出厂内容了：撤掉「出厂内容 → 'default'」那条，之后遇到出厂内容的预设按新的一套加进来
                if (sigToId.get(defaultSig) === DEFAULT_PRESET_ID) sigToId.delete(defaultSig);
                sigToId.set(sig, DEFAULT_PRESET_ID); map.set(p.id, DEFAULT_PRESET_ID); added++;
                continue;
            }
        }
        if (sigToId.has(sig)) { map.set(p.id, sigToId.get(sig)); dup++; continue; }
        let id = p.id;
        if (takenIds.has(id)) { id = newId(); while (takenIds.has(id)) id = newId(); }
        const want = p.id === DEFAULT_PRESET_ID ? `${defaultName}（来自备份）` : p.name;
        const name = presetName(want);
        if (name !== want) summary.renamed.push(`${label}「${want}」→「${name}」`);
        presets.push({ ...p, id, name });
        takenIds.add(id); sigToId.set(sig, id); map.set(p.id, id);
        added++;
    }
    return { presets, map, sigToId, builtinSig, added, dup };
}

/**
 * 备份里的 Alter 会话并进本机那个（2027-01-02，types.js「补记：Alter」）：本机的消息一条不动；备份里多出来的（id 不同、「角色 + 原文 + 时间」也不同）
 * 按时间插进去，都算已读；收藏跟着位置挪、取并集；聊天记忆的条目按 id 取并集。没有新东西 = 原对象。
 * 进行中的 Sphinx、整理到哪这些留本机的。
 */
function mergeAlterSession(mine, theirs, mapMessage) {
    const key = m => canonical([m.role, m.content, m.at]);
    const have = new Map(mine.messages.flatMap((m, i) => [[m.id, i], [key(m), i]]));
    const rows = mine.messages.map((m, i) => ({ m, mine: i }));   // mine / theirs：在各自原来列表里的下标（收藏挪位置用）
    const messages = [...rows];
    theirs.messages.forEach((m, i) => {
        const at = have.get(m.id) ?? have.get(key(m));
        if (at !== undefined) { rows[at].theirs = i; return; }
        let k = messages.length;
        while (k > 0 && messages[k - 1].m.at > m.at) k--;
        messages.splice(k, 0, { m: mapMessage(m), theirs: i });
    });
    const shift = (favs, side) => {
        const to = new Map(messages.flatMap((x, k) => (x[side] === undefined ? [] : [[x[side], k]])));
        return (favs ?? []).filter(h => to.has(h.from.floor)).map(h => ({ ...h, from: { ...h.from, floor: to.get(h.from.floor) }, to: { ...h.to, floor: to.get(h.from.floor) } }));
    };
    const list = messages.map(x => x.m);
    const fav = mergeHighlights(shift(mine.favorites, 'mine'), shift(theirs.favorites, 'theirs'), phoneDoc(list)).list;
    const memIds = new Set((mine.mem?.items ?? []).map(x => x.id));
    const memNew = (theirs.mem?.items ?? []).filter(x => !memIds.has(x.id));
    const { favorites: _f, mem: _m, ...rest } = mine;
    const mem = memNew.length ? normalizeSessionMemory({ ...(mine.mem ?? {}), items: [...(mine.mem?.items ?? []), ...memNew].sort((a, b) => a.at - b.at) }) : mine.mem;
    const next = { ...rest, messages: list, ...(fav.length ? { favorites: fav } : {}), ...(mem ? { mem } : {}) };
    if (canonical(next) === canonical(mine)) return mine;
    return { ...next, readAt: Math.max(mine.readAt ?? 0, ...list.slice(-1).map(m => m.at)) };
}

// ───────────────────────────── 恢复计划 ─────────────────────────────

/**
 * 备份里的手机数据要怎么并进本机。纯函数，不改输入。
 * @param {any} backupPhone   备份里的 phone 字段（没有 / 形状不对 = 什么都不做）
 * @param {{record: Object|null, sessions: Object[], images: Map<string, Object>}} local   本机的（phoneEntriesFrom 的结果；空浏览器传空的）
 * @param {{newId: () => string, now: Date, fresh?: boolean, applyWallpaper?: boolean, applyProfile?: boolean, applyChatSettings?: boolean, cardIdMap?: Map<string, string>}} deps
 *        fresh：空浏览器（壁纸、个人资料、聊天规则和全局默认预设直接用备份的）；applyWallpaper / applyProfile / applyChatSettings：已有数据时问话答了「是」（ui/backup.js 三个都传同一个回答）；
 *        cardIdMap：planBackupImport 的 maps.cards（备份里的卡 id → 本机的卡 id）；chatIdMap：maps.chats（存档 id 的换算，见函数开头）
 * @returns {{
 *   record: Object|null,        要写的新 'phone' 记录（null = 不用写）
 *   sessions: Object[],         新会话（新 id）
 *   favMerges: {id: string, session: Object}[],   要改的本机会话（整条新记录）：并进了收藏的，或补回了聊天图片的（2026-11-29）
 *   images: Object[],           新图（PhoneImage，新 id）
 *   dropImages: string[],       换壁纸 / 头像后不再有人用的旧图 id
 *   index: Object|null,         要写的新 'phoneindex'（会话有变化时；null = 不用写）
 *   wallpaperApplied: string[], 换了哪几个位置
 *   profileApplied: boolean,    个人资料换成了备份的
 *   moments: Object|null,       要写的新 'phonemoments'（朋友圈并进来了东西时；null = 不用写。2026-11-29）
 *   letters: Object|null,       要写的新 'alterletters'（Alter 没到的信；null = 不用写。2027-01-02）
 *   summary: Object,
 * }}
 */
export function planPhoneImport(backupPhone, local, { newId, now, fresh = false, applyWallpaper = false, applyProfile = false, applyChatSettings = false, cardIdMap = new Map(), chatIdMap = new Map() }) {
    // chatIdMap（2026-12-09）：planBackupImport 的 maps.chats（'备份里的卡 id\n备份里的存档 id' → {cardId, chatId} 导入后的），给私聊的 rpChat 换算
    const summary = { sessionsAdded: 0, sessionsDup: 0, favMerged: 0, presetsAdded: 0, presetsDup: 0, stickersAdded: 0, stickersDup: 0,
        stickersOmitted: false, photosAdded: 0, photosMissing: 0, photosFilled: 0, photosOmitted: false, wallpaperApplied: [], profileApplied: false, chatSettingsApplied: false, renamed: [], skipped: [], moments: null, calendarAdded: 0, calendarDup: 0 };
    const out = { record: null, sessions: [], favMerges: [], images: [], dropImages: [], index: null, wallpaperApplied: summary.wallpaperApplied, profileApplied: false, moments: null, calendar: null, letters: null, summary };
    if (!isObj(backupPhone)) return out;
    const nowMs = now.getTime();
    const mine = local?.record ?? null;
    const record = mine ? structuredClone(mine) : { v: 1 };
    const images = local?.images ?? new Map();
    let recordChanged = false;

    // ── 聊天预设库（内容，2026-12-05 起是多套、每个会话各选各的）和书评预设库（2026-12-30）：规矩一样，见 mergePresets ──
    // 旧备份（2026-12-05 以前）预设上带着规则开关：normalizeChatPreset 把它们丢掉（不算内容），开关另外按「设置」处理（见下面「聊天规则和全局默认」）
    const { presets, map: presetMap, sigToId, builtinSig, added: presetsAdded, dup: presetsDup } = mergePresets(record.presets, backupPhone.presets, CHAT_PRESETS, { newId, summary });
    Object.assign(summary, { presetsAdded, presetsDup });
    if (presets.length) record.presets = presets;
    const bp = mergePresets(record.bookPresets, backupPhone.bookPresets, BOOK_PRESETS, { newId, summary });
    summary.bookPresetsAdded = bp.added;
    if (bp.added) record.bookPresets = bp.presets;   // 选中哪套（bookPresetId）是当前选择，不动
    if (presetsAdded || bp.added) recordChanged = true;

    // ── 聊天规则和全局默认（设置，2026-12-05）：空浏览器直接用备份的；已有数据时并进「是否应用备份中的……」那句问话（applyChatSettings）──
    if (fresh || applyChatSettings) {
        const theirs = incomingChatSettings(backupPhone);
        const mineRules = normalizeChatRules(record.rules);
        if (canonical(theirs.rules ?? {}) !== canonical(mineRules ?? {})) {
            if (theirs.rules) record.rules = theirs.rules; else delete record.rules;
            summary.chatSettingsApplied = true; recordChanged = true;
        }
        // 全局默认：备份里那套（按上面的换算对到本机的 id）。备份里的全局默认是没存过的出厂默认 = 这一项不动（本机未必还有那份出厂文字）
        const to = theirs.defaultPreset ? presetMap.get(theirs.defaultId) : undefined;
        if (to && to !== globalPresetId(record)) {
            if (to === DEFAULT_PRESET_ID) delete record.defaultPresetId; else record.defaultPresetId = to;
            summary.chatSettingsApplied = true; recordChanged = true;
        }
        // 群聊默认（2026-12-30）：备份里单独设过才换；指着出厂默认时，对到本机内容是出厂的那一套（没有就不动，同上）
        const gto = !theirs.groupDefaultId ? undefined : theirs.groupPreset ? presetMap.get(theirs.groupDefaultId) : sigToId.get(builtinSig);
        if (gto && gto !== record.groupDefaultPresetId) {
            record.groupDefaultPresetId = gto;
            summary.chatSettingsApplied = true; recordChanged = true;
        }
    }

    // ── 表情 ──
    summary.stickersOmitted = backupPhone.stickersOmitted === true;
    const st = unionStickers(record.stickers ?? [], images, backupPhone.stickers, { newId, now: nowMs });
    Object.assign(summary, { stickersAdded: st.added, stickersDup: st.dup });
    summary.renamed.push(...st.renamed);
    if (st.skipped) summary.skipped.push(`${st.skipped} 个表情（格式不对或表情库满了）`);
    if (st.added) { record.stickers = st.list; out.images.push(...st.newImages); recordChanged = true; }

    // ── 壁纸（设置）──
    if (fresh || applyWallpaper) {
        const slots = wallpaperChanges(backupPhone, { record: mine, images });
        if (slots.length) {
            const wp = { ...(normalizeWallpaper(record.wallpaper) ?? {}) };
            for (const slot of slots) {
                const img = backupImage(backupPhone.wallpaper[slot]);
                const id = newId();
                out.images.push({ ...img, id });
                wp[slot] = id;
                summary.wallpaperApplied.push(slot);
            }
            record.wallpaper = wp;
            recordChanged = true;
        }
    }
    // ── 个人资料（设置）：整份换成备份的（备份里没有的字段本机的也去掉）；头像换新 id ──
    if ((fresh || applyProfile) && profileChanged(backupPhone, { record: mine, images })) {
        const theirs = backupProfile(backupPhone.profile);
        const next = { ...theirs.profile };
        if (theirs.avatar) { const id = newId(); out.images.push({ ...theirs.avatar, id }); next.avatar = id; }
        if (Object.keys(next).length) record.profile = next; else delete record.profile;
        out.profileApplied = summary.profileApplied = true;
        recordChanged = true;
    }
    // ── Alter 的设置（2027-01-02）：不问。本机没改过的才用备份的；图标两边有一边出现过就算出现过 ──
    const theirAlter = normalizeAlter(backupPhone.alter);
    if (theirAlter) {
        const a = normalizeAlter({ ...theirAlter, ...(record.alter ?? {}) });
        if (canonical(a) !== canonical(record.alter ?? null)) { record.alter = a; recordChanged = true; }
    }
    if (recordChanged) {
        out.record = record;
        // 换下来的旧壁纸 / 头像图：新记录里没人用了就删（和写新记录在同一个事务里）
        const used = usedImageIds(record);
        for (const id of usedImageIds(mine)) if (!used.has(id)) out.dropImages.push(id);
    }

    // ── 会话 ──
    // 聊天图片（2026-11-29，types.js「发图片」）：备份里的图按本机 id 找；新会话里每个图片气泡各给一个新 id（不和本机的图按内容判重：
    // 判重了两个气泡就会共用一张图，删一个会把另一个的图也删掉）。备份里没有这张图 → 新 id 也指向不存在的记录 = 显示「图片不在这台设备上」
    summary.photosOmitted = backupPhone.photosOmitted === true;
    const photoData = new Map();
    for (const raw of Array.isArray(backupPhone.photos) ? backupPhone.photos : []) {
        const img = isObj(raw) && isNonEmptyStr(raw.id) ? backupImage(raw) : null;
        if (img && !photoData.has(raw.id)) photoData.set(raw.id, img);
    }
    const takenImageIds = new Set(images.keys());
    const newImageId = () => { let id = newId(); while (takenImageIds.has(id)) id = newId(); takenImageIds.add(id); return id; };
    const mapCard = id => cardIdMap.get(id) ?? id;   // 映射不到的原样留着 = 「角色卡已删除」的会话（只能看）
    const localSessions = local?.sessions ?? [];
    const bySig = new Map();   // 签名 → {session, isNew, local}
    for (const s of localSessions) { const k = sessionSig(s); if (!bySig.has(k)) bySig.set(k, { session: s, isNew: false }); }
    const favChanged = new Map();   // 本机会话 id → 并好收藏的新记录
    const legacyEvents = [];        // 旧备份会话上的约定转出来的日历事项（2026-11-30）
    const sessionIds = new Set(localSessions.map(s => s.id));
    // 信（会话里到了的、没到的）的图和表情：同聊天图片，各给新 id；备份里没带图 = 指向不存在的新 id（显示「图片不在这台设备上」）
    const mapLetter = l => {
        const n = { ...l };
        if (n.images) n.images = n.images.map(old => {
            const img = photoData.get(old), id = newImageId();
            if (img) { out.images.push({ ...img, id }); summary.photosAdded++; } else summary.photosMissing++;
            return id;
        });
        if (n.stickers) n.stickers = n.stickers.map(s => ({ ...s, id: st.idMap.get(s.id) ?? s.id }));
        return n;
    };
    /** 一条消息换算到本机：卡 id、表情 id、图片 id（图放进 out.images） */
    const mapMessage = m => {
        const n = { ...m };
        if (n.from) n.from = mapCard(n.from);
        // 群通知（2026-12-03）：里面的成员卡 id 同样换算
        if (n.notice && Array.isArray(n.notice.cards)) n.notice = { ...n.notice, cards: n.notice.cards.map(c => (isNonEmptyStr(c) ? mapCard(c) : c)) };
        // 拍一拍（2026-12-09）：from / to 里的卡 id 同样换算（'me' 不动）
        if (n.pat) n.pat = { ...n.pat, from: n.pat.from === 'me' ? 'me' : mapCard(n.pat.from), to: n.pat.to === 'me' ? 'me' : mapCard(n.pat.to) };
        // 匿名期间的拍一拍（2026-12-17）：anonNames 的键同样是 'me' / 卡 id（代号本身是字，不用换）
        if (isObj(n.anonNames)) n.anonNames = Object.fromEntries(Object.entries(n.anonNames).map(([k, c]) => [k === 'me' ? k : mapCard(k), c]));
        // 引用（2026-12-15）：quote.id 是消息 id（恢复时消息 id 不变，照用）；群里被引用的是谁（quote.from，卡 id）同样换算
        if (n.quote && isNonEmptyStr(n.quote.from)) n.quote = { ...n.quote, from: mapCard(n.quote.from) };
        if (n.sticker && st.idMap.has(n.sticker)) n.sticker = st.idMap.get(n.sticker);
        if (n.image) {
            const img = photoData.get(n.image);
            n.image = newImageId();
            if (img) { out.images.push({ ...img, id: n.image }); summary.photosAdded++; } else summary.photosMissing++;
        }
        // 猜猜看的答案卡片上的图（2026-12-17）：同聊天头像，另给新 id；备份里没带图 = 去掉 img（卡片只剩文字）
        if (isObj(n.guess) && isNonEmptyStr(n.guess.img)) {
            const img = photoData.get(n.guess.img);
            const { img: _i, ...g } = n.guess;
            if (img) { const nid = newImageId(); out.images.push({ ...img, id: nid }); n.guess = { ...g, img: nid }; } else n.guess = g;
        }
        if (n.letter) n.letter = mapLetter(n.letter);
        return n;
    };
    const sessionIdMap = new Map();   // 备份里的会话 id → 本机的（新加的 = 新 id，重复的 = 本机那个）；日历里「给群」的事项（'g:<会话 id>'）按它换算
    for (const raw of Array.isArray(backupPhone.sessions) ? backupPhone.sessions : []) {
        const s = normalizeSession(raw);
        if (!s) { summary.skipped.push('1 个手机会话（格式不对）'); continue; }
        const sig = sessionSig(s, mapCard);
        const hit = bySig.get(sig);
        if (hit) {
            sessionIdMap.set(s.id, hit.session.id);   // 日历里给这个群的事项换算到本机那个会话（2026-11-30）
            summary.sessionsDup++;
            if (s.favorites?.length) {
                const base = hit.isNew ? hit.session : (favChanged.get(hit.session.id) ?? hit.session);
                const r = mergeHighlights(base.favorites, s.favorites, phoneDoc(base.messages));
                if (r.changed) {
                    const next = { ...base, favorites: r.list };
                    if (hit.isNew) hit.session.favorites = r.list;
                    else { favChanged.set(base.id, next); summary.favMerged += r.added + r.filled; }
                }
            }
            // 补图（复核 2026-11-29 查出的）：先恢复过一份没带聊天图片的备份、再恢复带图的同一份时，会话判重命中（签名不看 image）、整条跳过，
            // 图就永远补不回来。所以命中本机会话时：本机那个气泡是图片气泡、它的图不在本机存储里、备份里同一位置的气泡有图 → 给本机这个气泡补上图（新 id）。
            // 对应关系按下标：签名相同 = 两边每条消息的 role / content / at 逐条相同、顺序相同，所以第 i 条就是第 i 条。本机图还在的一律不动（不翻倍、不换图）。
            // 改过的会话和并收藏的走同一条路（favMerges：事务里核对快照再写，撤销时换回原样；新图是新键，撤销时删掉）
            if (!hit.isNew) {
                const base = favChanged.get(hit.session.id) ?? hit.session;
                let msgs = null;
                base.messages.forEach((lm, i) => {
                    const img = isNonEmptyStr(lm.image) && !images.has(lm.image) && isNonEmptyStr(s.messages[i]?.image) ? photoData.get(s.messages[i].image) : null;
                    if (!img) return;
                    msgs ??= [...base.messages];
                    const nid = newImageId();
                    msgs[i] = { ...lm, image: nid };
                    out.images.push({ ...img, id: nid });
                    summary.photosFilled++;
                });
                if (msgs) favChanged.set(base.id, { ...base, messages: msgs });
            }
            continue;
        }
        // Alter（2027-01-02）：只能有一个会话，本机已经有了就把备份里的消息并进去，不新增第二个
        const mineAlter = isAlterChat(s) ? localSessions.find(isAlterChat) ?? out.sessions.find(isAlterChat) : null;
        if (mineAlter) {
            const base = favChanged.get(mineAlter.id) ?? mineAlter;
            const next = mergeAlterSession(base, s, mapMessage);
            sessionIdMap.set(s.id, mineAlter.id);
            if (next === base) summary.sessionsDup++;
            else { if (out.sessions.includes(mineAlter)) Object.assign(mineAlter, next); else favChanged.set(base.id, next); summary.alterMerged = true; }
            continue;
        }
        let id = newId(); while (sessionIds.has(id)) id = newId();
        sessionIds.add(id);
        sessionIdMap.set(s.id, id);
        const lastAt = s.messages.length ? s.messages[s.messages.length - 1].at : 0;
        const rec = {
            ...s, id,
            // 群聊（2026-11-30）：成员照私聊的规矩换算（映射不到的原样留着：那个成员的卡在本机没有 = 当作卡被删了的成员，不进提示；
            // 一个成员都不剩的群「只能看」，phone-data.js sessionCardsMissing）。群设定里的卡 id 一起换算
            ...(isGroupChat(s) ? { group: mapGroup(s.group, mapCard) } : {}),
            cards: s.cards.map(mapCard),
            messages: s.messages.map(mapMessage),
            readAt: lastAt,   // 恢复进来的都算已读
        };
        // 会话选的预设（2026-12-05）：换算到本机的 id（'default' 也是明确的选择，照留）；备份里没有那一套 = 当作没选（跟全局默认）
        // 明确选了 'default' 的：按备份里那份默认换算（另存成「默认聊天预设（来自备份）」时指到那一套）；备份里没有存默认（= 出厂）才退回本机的 'default'
        if (s.presetId) { const p = s.presetId === DEFAULT_PRESET_ID ? (presetMap.get(DEFAULT_PRESET_ID) ?? DEFAULT_PRESET_ID) : presetMap.get(s.presetId); if (p) rec.presetId = p; else delete rec.presetId; }
        // 日历（2026-11-30）：旧备份会话上的约定转成日历事项（给换算后的卡、since = 恢复那一刻 = 不触发），会话上去掉；
        // 「已处理到」从恢复那一刻起（handledUntil = now）：恢复进来的数据不触发任何请求
        if (rec.appointments) { if (!isGroupChat(rec) && rec.cards.length === 1) legacyEvents.push(...legacyToEvents(rec, rec.cards[0], newId, nowMs)); delete rec.appointments; }
        rec.handledUntil = nowMs;
        // 关联的 RP 存档（2026-12-09，phone-link.js）：恢复时新增的存档都换了新 id，按 chatIdMap 换算（被判重复的存档映射到本机已有的那个）。
        // 不在映射里（那个存档没进备份 / 被跳过）或换算后的存档不属于这个会话换算后的那张卡 = 去掉。本机已有的会话（上面判重命中的）不走这里，它的 rpChat 不动
        if (rec.rpChat) {
            const hit = !isGroupChat(rec) ? chatIdMap.get(`${s.cards[0]}\n${s.rpChat}`) : null;
            if (hit && hit.cardId === rec.cards[0] && isNonEmptyStr(hit.chatId)) rec.rpChat = hit.chatId;
            else delete rec.rpChat;
        }
        // 角色的聊天头像（2026-11-29）：另给一个新图片 id；备份里没带这张图（没勾图片 / 图丢了）→ 去掉聊天头像（回到角色卡的头像）
        if (s.chatAvatar) {
            const img = photoData.get(s.chatAvatar.img);
            if (img) { const nid = newImageId(); out.images.push({ ...img, id: nid }); rec.chatAvatar = { ...s.chatAvatar, img: nid }; } else delete rec.chatAvatar;
        }
        // 这个会话自己的聊天背景（2026-12-15）：同聊天头像，另给新图片 id；备份里没带图 = 去掉（回到默认背景）
        if (s.chatBg) {
            const img = photoData.get(s.chatBg.img);
            if (img) { const nid = newImageId(); out.images.push({ ...img, id: nid }); rec.chatBg = { img: nid }; } else delete rec.chatBg;
        }
        // 进行中的猜猜看那一局的图（2026-12-17）：同上；备份里没带图 = 去掉 img（只有图没有字的局随之不成立，读档时 normalizeSessionGuess 丢掉整局）
        if (s.guess?.img) {
            const img = photoData.get(s.guess.img);
            const { img: _i, ...g } = s.guess;
            if (img) { const nid = newImageId(); out.images.push({ ...img, id: nid }); rec.guess = { ...g, img: nid }; } else if (g.answer) rec.guess = g; else delete rec.guess;
        }
        out.sessions.push(rec);
        bySig.set(sig, { session: rec, isNew: true });
        summary.sessionsAdded++;
    }
    out.favMerges = [...favChanged].map(([id, session]) => ({ id, session }));

    // ── Alter 没到的信（2027-01-02）：按 id 取并集，本机的不动；哪边已经送到过的（done / 会话里有同 id 的信）不再加 ──
    const myLetters = local?.letters ?? normalizeLetters(null), theirLetters = normalizeLetters(backupPhone.alterLetters);
    if (theirLetters.letters.length || theirLetters.done.length) {
        const done = new Set([...myLetters.done, ...theirLetters.done]);
        const arrived = new Set([...localSessions, ...out.sessions, ...favChanged.values()].flatMap(s => s.messages.filter(m => m.letter).map(m => m.id)));
        const have = new Set(myLetters.letters.map(l => l.id));
        const add = theirLetters.letters.filter(l => !have.has(l.id) && !done.has(l.id) && !arrived.has(l.id)).map(mapLetter);
        if (add.length || done.size > myLetters.done.length) out.letters = storedLetters({ letters: [...myLetters.letters, ...add], done: [...done] });
    }

    // ── 朋友圈（2026-11-29，types.js「朋友圈」）：帖子取并集（作者 + 正文 + 时间判重），作者 / 可见范围用卡 id 映射换算，图换新 id；
    // 轮次、待发清单、已读位置不从备份拿（恢复不会触发任何请求）。进来的东西都算已读 ──
    const mp = planMomentsImport(backupPhone.moments, local?.moments ?? null, { mapCard, newId, newImageId, photoData });
    if (mp.rec) { out.moments = mp.rec; out.images.push(...mp.images); }
    // 保留条数（2026-11-30，复核查出的）：恢复后帖子总数超过当前的「保留条数」（auto.keep，默认 200）时，下一次任何朋友圈写入都会按它裁掉最旧的——
    // 可能是本机原有的。所以在同一次恢复里把保留条数调高到刚好容得下（不超过上限 MOMENTS_KEEP_MAX），摘要里说一句。
    // auto.keep 是「当前选择」类的设置、平时恢复不动它；这里是恢复唯一会改它的地方（只调高、不调低），原因同上（types.js「朋友圈」、data-inventory.js 'phone'）
    if (mp.rec) {
        const total = mp.rec.posts?.length ?? 0;
        const keep = momentsSettings(record).keep;
        if (total > keep) {
            const raised = Math.min(total, MOMENTS_KEEP_MAX);
            const auto = normalizeAutoSettings({ ...(record.auto ?? {}), keep: raised });
            if (auto) record.auto = auto; else delete record.auto;
            out.record = record;
            mp.summary.keepRaised = raised;
        }
    }
    if (mp.summary.postsAdded || mp.summary.postsDup || mp.summary.commentsAdded || mp.summary.likesAdded || mp.summary.postsOver || mp.summary.keepRaised) summary.moments = mp.summary;
    // ── 日历（2026-11-30，types.js「Calendar」）：事项取并集（给谁（换算后）+ 时间 + 事由 + 重复规则判重），进来的 since = 恢复那一刻（不触发任何请求）──
    // 给群的事项（'g:<备份里的会话 id>'）换成本机的会话 id；映射不到（备份里没有这个群的会话）的原样留着 = 对不上任何群，不触发
    const mapTarget = t => (isGroupTarget(t) ? (sessionIdMap.has(targetSessionId(t)) ? groupTarget(sessionIdMap.get(targetSessionId(t))) : t) : mapCard(t));
    const cp = planCalendarImport(backupPhone.calendar, local?.calendar ?? null, { mapCard: mapTarget, newId, now: nowMs, extra: legacyEvents });
    if (cp.rec) out.calendar = cp.rec;
    summary.calendarAdded = cp.added; summary.calendarDup = cp.dup; summary.calendarOver = cp.over ?? 0;
    if (out.sessions.length || out.favMerges.length) {
        const merged = localSessions.map(s => favChanged.get(s.id) ?? s);
        out.index = buildPhoneIndex([...merged, ...out.sessions]);
    }
    return out;
}

/** 摘要里手机那几句（没有任何变化 = []） */
export function phoneSummaryBits(s) {
    if (!isObj(s)) return [];
    const bits = [];
    if (s.sessionsAdded) bits.push(`新增 ${s.sessionsAdded} 个手机会话`);
    if (s.sessionsDup) bits.push(`${s.sessionsDup} 个手机会话和这里已有的相同，跳过`);
    if (s.alterMerged) bits.push('备份里多出来的聊天并进了这里已有的 1 个手机会话');
    if (s.favMerged) bits.push(`${s.favMerged} 条收藏并进了这里已有的手机会话`);
    if (s.presetsAdded) bits.push(`新增 ${s.presetsAdded} 个聊天预设`);
    if (s.bookPresetsAdded) bits.push(`新增 ${s.bookPresetsAdded} 个书评预设`);
    if (s.stickersAdded) bits.push(`新增 ${s.stickersAdded} 个表情`);
    if (s.stickersDup) bits.push(`${s.stickersDup} 个表情这里已经有了，跳过`);
    if (s.stickersOmitted) bits.push('这份备份没带表情包（导出时取消了勾选），聊天里的表情会显示成文字');
    if (s.photosAdded) bits.push(`带进来 ${s.photosAdded} 张聊天图片`);
    if (s.photosFilled) bits.push(`给这里已有的手机会话补回了 ${s.photosFilled} 张聊天图片（之前恢复时没带）`);
    if (s.photosMissing) bits.push(s.photosOmitted
        ? `这份备份没带聊天图片（导出时取消了勾选），${s.photosMissing} 个图片气泡会显示「图片不在这台设备上」`
        : `${s.photosMissing} 张聊天图片备份里没有，会显示「图片不在这台设备上」`);
    bits.push(...momentsSummaryBits(s.moments));
    if (s.calendarAdded) bits.push(`新增 ${s.calendarAdded} 个日历事项`);
    if (s.calendarOver) bits.push(`日历最多存 ${MAX_EVENTS} 个事项，备份里有 ${s.calendarOver} 个（先丢已经过去的）没有带进来`);
    // 换了壁纸 / 个人资料不在这里说：它们是设置，summaryText 的「已应用备份里的……」那一句里已经有「手机壁纸」「手机个人资料」
    // （settingsApplied 的 'phoneWallpaper' / 'phoneProfile' / 'phoneChat'）
    return bits;
}
/** 摘要里算不算「带进来了东西」 */
export const phoneAdded = s => isObj(s) && (s.sessionsAdded + (s.alterMerged ? 1 : 0) + s.favMerged + (s.photosFilled ?? 0) + s.presetsAdded + (s.bookPresetsAdded ?? 0) + s.stickersAdded + (s.wallpaperApplied?.length ?? 0) + (s.profileApplied ? 1 : 0) + (s.chatSettingsApplied ? 1 : 0)
    + (s.moments ? s.moments.postsAdded + s.moments.commentsAdded + s.moments.likesAdded : 0) + (s.calendarAdded ?? 0)) > 0;

// ───────────────────────────── 选中的表情导出成「带分类的列表」 ─────────────────────────────

export const STICKER_LIBRARY_TYPE = 'smalltalk-sticker-library';
/**
 * 把选中的表情导成 sticker-import.js 读得回来的带分类形状：{type, version: 1, categories: [{name, content: [{name, url}]}]}。
 * 每个文件夹一个分类，没有文件夹的放 name 为 '' 的分类（读回来 = 未分组）。有链接的表情 url 是真网址；本机图没留来源网址，url 是 data URL。
 * 图丢了的本机表情不带。
 * @param {Object[]} stickers  规范化过的表情目录（要导的那些）
 * @param {Map<string, Object>} images  id → PhoneImage
 */
export function stickerLibraryFile(stickers, images) {
    const cats = new Map();
    for (const s of normalizeStickers(stickers)) {
        const img = images.get(s.id);
        if (!s.url && !img) continue;
        const key = s.folder ?? '';
        if (!cats.has(key)) cats.set(key, []);
        cats.get(key).push({ name: s.name, url: s.url ?? img.dataUrl });
    }
    return { type: STICKER_LIBRARY_TYPE, version: 1, categories: [...cats].map(([name, content]) => ({ name, content })) };
}
