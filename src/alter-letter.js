// Alter 的「致 x 天后」：信的校验、到期时刻、发给模型的文字（2027-01-02；契约 types.js「补记：Alter」）。
// 不 import 别的手机模块（phone-data.js、phone-photo.js 都要用这里，免得绕圈）。纯函数，Node 里可测（test/alter.test.mjs）。

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const isTime = v => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** 没到的信的存储键、视频的键前缀 */
export const ALTER_LETTERS_KEY = 'alterletters';
export const ALTER_VIDEO_PREFIX = 'altervid:';
export const videoKey = id => `${ALTER_VIDEO_PREFIX}${id}`;

export const LETTER_TEXT_MAX = 5000;
export const LETTER_IMAGES_MAX = 9;
export const LETTER_STICKERS_MAX = 9;
export const LETTER_VIDEO_MAX = 50 * 1024 * 1024;
/** 选时间用的单位；数量的上限 */
export const LETTER_UNITS = Object.freeze(['day', 'week', 'month']);
export const LETTER_N_MAX = 999;
/** 在路上的信最多几封；「送到过」的 id 最多记几个 */
const PENDING_MAX = 500, DONE_MAX = 5000;

/** 到了的信那条消息的 content（预览、收藏、旧版本页面看到的就是它） */
export const LETTER_TOKEN = '[信]';
/** 寄出后会话里那条 system 的字 */
export const LETTER_SENT_TEXT = '寄出了一封信';

/** 寄出时刻 + N 天 / 周 / 月（按本地日历，时刻不变；目标月没有这一天 = 那个月最后一天） */
export function letterDueAt(sentAt, n, unit) {
    const d = new Date(sentAt);
    if (unit === 'month') {
        const day = d.getDate();
        d.setDate(1);
        d.setMonth(d.getMonth() + n);
        d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    } else d.setDate(d.getDate() + n * (unit === 'week' ? 7 : 1));
    return d.getTime();
}

/** 寄出到送到隔了几个日历天 */
export function letterDays({ sentAt, dueAt }) {
    const day = t => { const d = new Date(t); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); };
    return Math.max(0, Math.round((day(dueAt) - day(sentAt)) / 86400000));
}

/** 信的正文部分（没到的信和消息上的 letter 共用）：{sentAt, dueAt, text, images?, stickers?, video?}；时间不对 / 一样内容都没有 = null */
function cleanBody(v) {
    if (!isObj(v) || !isTime(v.sentAt) || !isTime(v.dueAt)) return null;
    const out = { sentAt: v.sentAt, dueAt: v.dueAt, text: Array.from(typeof v.text === 'string' ? v.text.trim() : '').slice(0, LETTER_TEXT_MAX).join('') };
    const images = Array.isArray(v.images) ? [...new Set(v.images.filter(isNonEmptyStr))].slice(0, LETTER_IMAGES_MAX) : [];
    if (images.length) out.images = images;
    const stickers = (Array.isArray(v.stickers) ? v.stickers : []).filter(s => isObj(s) && isNonEmptyStr(s.id)).slice(0, LETTER_STICKERS_MAX)
        .map(s => ({ id: s.id, name: typeof s.name === 'string' ? s.name : '' }));
    if (stickers.length) out.stickers = stickers;
    if (isObj(v.video) && isNonEmptyStr(v.video.id)) out.video = { id: v.video.id, type: typeof v.video.type === 'string' ? v.video.type : '', bytes: isTime(v.video.bytes) ? v.video.bytes : 0 };
    return out.text || out.images || out.stickers || out.video ? out : null;
}

/** 一封没到的信；坏的 = null */
export function normalizeLetter(v) {
    const body = isObj(v) && isNonEmptyStr(v.id) ? cleanBody(v) : null;
    return body && { id: v.id, ...body };
}

/** 消息上的 letter；坏的 = null */
export function normalizeMessageLetter(v) {
    const body = cleanBody(v);
    return body && { ...body, opened: v.opened === true };
}

/** 'alterletters' 的规范化（坏的那封丢掉，不抛）：永远给完整形状 {letters, done} */
export function normalizeLetters(v) {
    const letters = [], ids = new Set();
    for (const raw of isObj(v) && Array.isArray(v.letters) ? v.letters : []) {
        const l = normalizeLetter(raw);
        if (!l || ids.has(l.id)) continue;
        ids.add(l.id);
        letters.push(l);
    }
    const done = isObj(v) && Array.isArray(v.done) ? [...new Set(v.done.filter(isNonEmptyStr))].slice(-DONE_MAX) : [];
    return { letters, done };
}
/** 写进存储的样子；什么都没有 = null（删掉这个键） */
export const storedLetters = ({ letters, done }) => (letters.length || done.length
    ? { v: 1, ...(letters.length ? { letters } : {}), ...(done.length ? { done: done.slice(-DONE_MAX) } : {}) } : null);

/** 还能再寄吗（在路上的封数有个上限，免得这条记录无限长） */
export const letterRoom = rec => rec.letters.length < PENDING_MAX;

/** 到点了的信 → 会话里的消息（按 dueAt 先后），和剩下的记录 */
export function takeDue(rec, now) {
    const due = rec.letters.filter(l => l.dueAt <= now).sort((a, b) => a.dueAt - b.dueAt || a.sentAt - b.sentAt);
    const messages = due.map(({ id, ...body }) => ({ id, role: 'assistant', content: LETTER_TOKEN, at: body.dueAt, letter: { ...body, opened: false } }));
    return { messages, rest: { letters: rec.letters.filter(l => l.dueAt > now), done: [...rec.done, ...due.map(l => l.id)] } };
}

/** 发给模型的历史里这条消息的字。stickerName：表情 id → 现在的名字（不在了 = undefined，用信里记的） */
export function letterPromptText(letter, stickerName = () => undefined) {
    return [`[过去的你在 ${letterDays(letter)} 天前写给现在的信]`, letter.text,
        ...(letter.images ?? []).map(() => '[图片]'), ...(letter.stickers ?? []).map(s => `[表情:${stickerName(s.id) ?? s.name}]`),
        letter.video ? '[视频]' : '', '[信结束]'].filter(Boolean).join('\n');
}

const lettersOf = s => (Array.isArray(s?.messages) ? s.messages : []).map(m => m?.letter).filter(isObj);
/** 一个会话里到了的信引用的图 / 视频的 id */
export const letterImageIds = s => lettersOf(s).flatMap(l => l.images ?? []);
export const letterVideoIds = s => lettersOf(s).flatMap(l => (l.video ? [l.video.id] : []));
/** 没打开的封数 */
export const unopenedLetters = s => lettersOf(s).filter(l => l.opened !== true).length;

// ───────────────────────────── 视频文件 ─────────────────────────────
const VIDEO_EXT = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-m4v': 'm4v', 'video/ogg': 'ogv', 'video/3gpp': '3gp', 'video/x-matroska': 'mkv' };
const EXT_VIDEO = Object.fromEntries(Object.entries(VIDEO_EXT).map(([t, e]) => [e, t]));
export const videoExt = type => VIDEO_EXT[String(type ?? '').toLowerCase().split(';')[0].trim()] ?? 'bin';
export const videoTypeOfExt = ext => EXT_VIDEO[String(ext ?? '').toLowerCase()] ?? '';
/** 完整备份 zip 里一个视频的路径，和反过来认 id（不是我们的写法 = null） */
export const videoZipPath = (id, type) => `videos/${id}.${videoExt(type)}`;
export function parseVideoPath(path) {
    const m = /^videos\/([A-Za-z0-9_-]{1,80})\.([a-z0-9]{2,5})$/.exec(String(path ?? ''));
    return m ? { id: m[1], type: videoTypeOfExt(m[2]) } : null;
}
