// 整体备份带上音乐和书时的「zip 形态」：zip 里的目录结构、清单的形状和校验、判重用的指纹、并集的计划。
// 纯函数（不碰页面、不碰 IndexedDB），浏览器和 Node 22 里都能跑、都能测。读写存储、弹框在 src/ui/media-backup.js 和 src/ui/backup.js。
// 契约见 types.js「整体备份的 zip 形态」一节（2026-11-30）。
//
// ── 为什么是 zip、为什么音乐和书不加密（用户定的方向，docs/new-features-plan.md 第 8 节）──
//   音乐一首几 MB，几百首就是几百 MB。整个塞进 JSON 再加密要把几百 MB 读进内存、转 base64，手机直接撑不住；
//   而且音频本来就是公开的东西，没有加密的必要。所以：普通备份（卡、聊天、设置、接口和 key……）照旧是那一个文件、照旧加密，
//   原样放在 zip 里；音乐和书放在旁边的文件夹里，不加密，音频原样（stored，不再压缩：mp3 / m4a 本来就压缩过）。
//   没有音乐也没有书（或导出时都没勾）= 和以前一模一样的单个 .json 文件，不是 zip。
//
// ── zip 里有什么（所有路径都是我们自己定的固定写法，恢复时不在这个白名单形状里的路径一律不认）──
//   smalltalk-media.json       标记 + 目录：{format: 'smalltalk-media-backup', version: 1, exportedAt, backup: '<普通备份的文件名>', music: bool, books: bool}
//                              恢复入口靠它认出「这是我们的 zip」（酒馆的整体备份 zip 里没有它，见 tavern-backup.js）
//   <普通备份的文件名>.json    和单文件备份逐字节相同的那份（加密的就是加密容器），文件名规矩照旧（带 key 时有警示词）
//   music/music.json           曲库清单（MusicManifest，见下）：歌名、歌手……都在这里，音频文件名只是序号
//   music/0001.mp3 …           音频原样（stored）。文件名 = 4 位以上序号 + 按 MIME 定的扩展名，不用歌名（路径穿越、非法字符、重名都不用操心）
//   music/art/0001.jpg …       封面（有才有）
//   music/lrc/0001.lrc …       歌词原文 UTF-8（有才有）
//   videos/<视频 id>.mp4 …     Alter 信里的视频，原样（2027-01-02，types.js「补记：Alter」；和音乐同一个勾，没有清单，id 就是文件名）
//   books/books.json           书的清单 {v: 1, books: [{n, file}]}
//   books/0001.json …          一本书一个 JSON：{v: 1, title, segs, toc, added, readAt, pct, pos?, highlights?, id?, comments?}
//                              id = 导出那台浏览器里的书 id（只用来换算会话上勾的书，不当存储键用）；comments = 角色写的评论（2026-12-29，types.js「补记：读书评论」）
//                              存「切好的段」而不是原文再重新切：划线和进度的坐标是「第几段 + 段内第几个字」，切法以后要是改了，原文重切会让坐标全错；
//                              原样存段，往返一个字都不会变。

import { DEFAULT_LIST_ID, MUSIC_MAX_BYTES, LYRIC_MAX_CHARS } from './music.js';
import { normalizeBookRecord, bookRecordProblem, normalizeBookHighlights, MAX_BOOK_BYTES, cleanTitle } from './reading.js';
import { normalizeComments, storedComments } from './reading-comments.js';
import { crc32 } from './zip.js';
import { toHex } from './bytes.js';

export const MEDIA_FORMAT = 'smalltalk-media-backup';
export const MEDIA_VERSION = 1;
/** zip 根目录里的标记文件 */
export const MEDIA_MARKER = 'smalltalk-media.json';
export const MUSIC_MANIFEST = 'music/music.json';
export const BOOKS_MANIFEST = 'books/books.json';

/** 清单里最多认多少首歌 / 多少本书（手改的清单写个一千万项，不该把页面拖死） */
export const MAX_MANIFEST_TRACKS = 20000;
export const MAX_MANIFEST_BOOKS = 2000;
/** 清单 JSON 本身最多多大（字节） */
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
/** 封面最多多大（我们自己存的封面是长边 512 的 JPEG，几十 KB；放宽到 4 MB） */
export const MAX_COVER_BYTES = 4 * 1024 * 1024;
/** 一本书的 JSON 最多多大：正文上限 20 MB，JSON 转义（换行、引号）会多一点，再加划线 */
export const MAX_BOOK_JSON_BYTES = MAX_BOOK_BYTES * 3;
/** 歌词文件最多多少字节（20 万字，UTF-8 一个汉字 3 字节） */
export const MAX_LRC_BYTES = LYRIC_MAX_CHARS * 4;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = v => Number.isInteger(v);
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

// ───────────────────────────── 文件名 ─────────────────────────────

/** 序号 → 4 位以上的文件名主体（1 → '0001'） */
export const seqName = n => String(n).padStart(4, '0');

const AUDIO_EXT = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg',
    'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/webm': 'weba' };
/** 音频的扩展名：按 MIME 定（不认识的 = bin；扩展名只是给人在解压后看的，恢复时按文件头认，不按扩展名） */
export const audioExt = type => AUDIO_EXT[String(type ?? '').toLowerCase().split(';')[0].trim()] ?? 'bin';
const IMAGE_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
export const imageExt = type => IMAGE_EXT[String(type ?? '').toLowerCase()] ?? 'jpg';

// 恢复时只认这几种形状的路径（清单里写别的 = 这一项跳过）。safeEntryPath 之外再卡一道：不可能指到 zip 里别的文件（比如那份普通备份）
const AUDIO_PATH = /^music\/\d{4,6}\.[a-z0-9]{1,5}$/;
const COVER_PATH = /^music\/art\/\d{4,6}\.(jpg|png|webp|gif)$/;
const LRC_PATH = /^music\/lrc\/\d{4,6}\.lrc$/;
const BOOK_PATH = /^books\/\d{4,6}\.json$/;

/** zip 外层的文件名：普通备份的文件名把 .json 换成 .zip（带 key 时的警示词跟着留着） */
export const zipNameFor = innerName => String(innerName).replace(/\.json$/i, '') + '.zip';
/** 普通备份在 zip 里的名字是不是合法：根目录下、我们的命名规矩（smalltalk-备份…json），不能带路径 */
export const okInnerName = n => typeof n === 'string' && n.length <= 200 && /^(?:juttu|smalltalk)-备份[^/\\]*\.json$/.test(n) && !/[\x00-\x1f\x7f]/.test(n);

// ───────────────────────────── 认文件头 ─────────────────────────────

/** 前 4 个字节是不是 zip 的签名（本地文件头 PK\3\4，或空 zip 的 PK\5\6）。恢复入口按文件头分流，不按扩展名 */
export const isZipHead = b => b?.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6));

const ascii = (b, at, s) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));
/**
 * 看文件头像不像音频（至少给 12 个字节）。认得出返回猜的 MIME，否则 null。
 * 认：ID3 标签、MPEG / AAC 的帧同步（FF Ex / FF Fx）、fLaC、OggS、RIFF…WAVE、…ftyp（m4a / mp4）、WebM（1A 45 DF A3）。
 * 只是挡掉「明显不是音频」的东西（手改的 zip 把一张图片或一段脚本说成歌），真能不能播以浏览器为准。
 */
export function sniffAudio(b) {
    if (!b || b.length < 12) return null;
    if (ascii(b, 0, 'ID3')) return 'audio/mpeg';
    if (ascii(b, 0, 'fLaC')) return 'audio/flac';
    if (ascii(b, 0, 'OggS')) return 'audio/ogg';
    if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return 'audio/wav';
    if (ascii(b, 4, 'ftyp')) return 'audio/mp4';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
    if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'audio/aac';    // ADTS：12 位同步 + layer 00
    if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'audio/mpeg';   // MPEG 音频帧：11 位同步
    return null;
}
/** 看文件头像不像图片（封面用）：PNG / JPEG / GIF / WebP。返回 MIME 或 null */
export function sniffImage(b) {
    if (!b || b.length < 12) return null;
    if (b[0] === 0x89 && ascii(b, 1, 'PNG')) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (ascii(b, 0, 'GIF8')) return 'image/gif';
    if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'image/webp';
    return null;
}

// ───────────────────────────── 指纹（判重） ─────────────────────────────
//
// 音乐：浏览器的 crypto.subtle.digest 不能「分块累加」地算 SHA-256（要一次给全部字节），几百 MB 的歌全读进来不行。
// 所以用折中的指纹：「字节数 + 开头 1 MB 和结尾 1 MB 的 SHA-256」（不到 2 MB 的文件 = 整个文件的 SHA-256）。
// 两首不同的歌字节数一样、开头结尾各 1 MB 又一字不差的可能性小到可以不管（同一首歌不同的压制版本，长度和开头基本都会不同）；
// 万一真撞了，后果是「备份里的那首被当成本机已有的、没再存一份」，本机的数据不受影响。
// 书：「书名 + 段的 SHA-256」（JSON.stringify(segs)，切法也算在里面：同样的字切法不同，划线坐标就对不上，不能当成同一本）。
//
// crypto.subtle 只在安全上下文（https、localhost / 127.0.0.1）里有；局域网用 http 打开时没有，这时退回 CRC32（弱一些，但本机这一边和备份这一边用的是同一种，比较照样成立）。

/** 指纹里读多少：开头 / 结尾各这么多字节 */
export const FP_EDGE = 1024 * 1024;

/** 一段字节的十六进制摘要：有 crypto.subtle 用 SHA-256，没有用 CRC32（前面带上算法名，两种永远不会被误认成相等） */
export async function digestHex(bytes) {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
        const d = new Uint8Array(await subtle.digest('SHA-256', bytes));
        return 'sha256:' + toHex(d);
    }
    return 'crc32:' + crc32(bytes).toString(16).padStart(8, '0');
}

/**
 * 一首歌的指纹（见上面的说明）。blob 可以是 IndexedDB 里读出来的 Blob，也可以是 zip 里的切片。只读开头和结尾，最多 2 MB 进内存
 * @param {Blob} blob
 * @returns {Promise<string>}  '<字节数>:<摘要>'
 */
export async function audioFingerprint(blob) {
    const size = blob.size;
    let bytes;
    if (size <= FP_EDGE * 2) bytes = new Uint8Array(await blob.arrayBuffer());
    else {
        const head = new Uint8Array(await blob.slice(0, FP_EDGE).arrayBuffer());
        const tail = new Uint8Array(await blob.slice(size - FP_EDGE, size).arrayBuffer());
        bytes = new Uint8Array(FP_EDGE * 2);
        bytes.set(head, 0); bytes.set(tail, FP_EDGE);
    }
    return `${size}:${await digestHex(bytes)}`;
}

/** 一本书的指纹：书名（cleanTitle 之后）+ 段的摘要 */
export async function bookFingerprint(title, segs) {
    return `${cleanTitle(title)}\n${await digestHex(new TextEncoder().encode(JSON.stringify(segs)))}`;
}

// ───────────────────────────── 导出：清单 ─────────────────────────────

/**
 * 曲库索引（normalizeMusicIndex 的结果）→ 清单 + 每首歌要放进 zip 的文件。纯函数：调用方再按 files 读出 Blob / 文字放进 zip。
 * @param {ReturnType<import('./music.js').normalizeMusicIndex>} index
 * @param {{hasCover: (id: string) => boolean, hasLyric: (id: string) => boolean, coverType?: (id: string) => string}} has  这首歌的封面 / 歌词真的读到了没有
 * @returns {{manifest: Object, files: Array<{id: string, n: number, audio: string, cover?: string, lyric?: string}>}}
 */
export function musicManifest(index, has) {
    const files = [];
    const nOf = new Map();
    const tracks = index.tracks.map((t, i) => {
        const n = i + 1;
        nOf.set(t.id, n);
        const f = { id: t.id, n, audio: `music/${seqName(n)}.${audioExt(t.type)}` };
        if (has.hasCover(t.id)) f.cover = `music/art/${seqName(n)}.${imageExt(has.coverType?.(t.id))}`;
        if (has.hasLyric(t.id)) f.lyric = `music/lrc/${seqName(n)}.lrc`;
        files.push(f);
        return { n, file: f.audio, title: t.title, artist: t.artist, album: t.album, dur: t.dur, type: t.type, addedAt: t.addedAt,
            ...(f.cover ? { cover: f.cover } : {}), ...(f.lyric ? { lyric: f.lyric } : {}) };
    });
    const lists = index.lists.map(l => ({ name: l.name, ...(l.id === DEFAULT_LIST_ID ? { default: true } : {}), tracks: l.ids.map(id => nOf.get(id)).filter(Boolean) }));
    return { manifest: { v: 1, tracks, lists }, files };
}

/** 一本书 → 放进 zip 的 JSON 对象（书架条目 + 正文记录 + 划线 + 角色写的评论（存储里 'bookcmt:<id>' 的值，这里清洗；没有就不写）） */
export function bookFileObject(entry, record, highlights, comments = null) {
    const { v: _v, id: _id, ...cmt } = (comments && storedComments(normalizeComments(comments, entry.id, record.segs))) || {};
    return {
        v: 1, title: entry.title, segs: record.segs, toc: record.toc, added: entry.added, readAt: entry.readAt, pct: entry.pct,
        ...(entry.pos ? { pos: entry.pos } : {}), ...(Array.isArray(highlights) && highlights.length ? { highlights } : {}),
        ...(entry.id ? { id: entry.id } : {}), ...(Object.keys(cmt).length ? { comments: cmt } : {}),
    };
}

// ───────────────────────────── 恢复：校验 ─────────────────────────────

/**
 * 标记文件 → {ok: true, marker} 或 {ok: false, error}（给人看的中文）。
 * @param {any} raw  JSON.parse 的结果
 */
export function parseMarker(raw) {
    if (!isObj(raw) || raw.format !== MEDIA_FORMAT) return { ok: false, error: '这个 zip 里的标记文件不对，不像 Juttu 的整体备份' };
    if (!isInt(raw.version) || raw.version < 1) return { ok: false, error: '这个 zip 的版本号不对，文件可能损坏了' };
    if (raw.version > MEDIA_VERSION) return { ok: false, error: `这个备份是更新版本的 Juttu 导出的（zip 版本 ${raw.version}），这个版本只认识 ${MEDIA_VERSION}。为了不写坏数据，没有导入` };
    if (!okInnerName(raw.backup)) return { ok: false, error: '这个 zip 的标记文件里，普通备份的文件名不对，文件可能被改过' };
    return { ok: true, marker: { backup: raw.backup, music: raw.music === true, books: raw.books === true } };
}

/**
 * 音乐清单读入时的清洗。坏的项丢掉并记一条原因（skipped），整体坏了 = 空清单（不抛）。
 * 只认我们写的路径形状（PATH_RULES）；序号重复、文件名重复的只留第一个。
 * @param {any} raw
 * @returns {{tracks: Array<{n: number, file: string, title: string, artist: string, album: string, dur: number, type: string, addedAt: number, cover?: string, lyric?: string}>,
 *            lists: Array<{name: string, isDefault: boolean, tracks: number[]}>, skipped: string[]}}
 */
export function cleanMusicManifest(raw) {
    const out = { tracks: [], lists: [], skipped: [] };
    if (!isObj(raw) || !Array.isArray(raw.tracks)) { out.skipped.push('音乐清单的形状不对'); return out; }
    const ns = new Set(), paths = new Set();
    for (const t of raw.tracks.slice(0, MAX_MANIFEST_TRACKS)) {
        if (!isObj(t) || !isInt(t.n) || t.n < 1 || ns.has(t.n)) { out.skipped.push('清单里有一首歌的序号不对'); continue; }
        const title = str(t.title, 200).trim() || '未命名';
        if (typeof t.file !== 'string' || !AUDIO_PATH.test(t.file) || paths.has(t.file)) { out.skipped.push(`「${title}」：清单里的文件路径不对`); continue; }
        ns.add(t.n); paths.add(t.file);
        const item = { n: t.n, file: t.file, title, artist: str(t.artist, 200).trim(), album: str(t.album, 200).trim(), dur: num(t.dur),
            type: typeof t.type === 'string' && /^audio\/[\w.+-]{1,60}$/i.test(t.type) ? t.type : '', addedAt: num(t.addedAt) };
        if (typeof t.cover === 'string' && COVER_PATH.test(t.cover) && !paths.has(t.cover)) { item.cover = t.cover; paths.add(t.cover); }
        if (typeof t.lyric === 'string' && LRC_PATH.test(t.lyric) && !paths.has(t.lyric)) { item.lyric = t.lyric; paths.add(t.lyric); }
        out.tracks.push(item);
    }
    if (raw.tracks.length > MAX_MANIFEST_TRACKS) out.skipped.push(`清单里的歌超过 ${MAX_MANIFEST_TRACKS} 首，多出来的没有读`);
    let sawDefault = false;
    for (const l of (Array.isArray(raw.lists) ? raw.lists : []).slice(0, 2000)) {
        if (!isObj(l)) continue;
        const isDefault = l.default === true && !sawDefault;
        if (isDefault) sawDefault = true;
        const tracks = [];
        for (const n of Array.isArray(l.tracks) ? l.tracks : []) if (isInt(n) && ns.has(n) && !tracks.includes(n)) tracks.push(n);
        out.lists.push({ name: isDefault ? DEFAULT_LIST_ID : (str(l.name, 60).trim() || '未命名歌单'), isDefault, tracks });
    }
    return out;
}

/** 书的清单：{v, books: [{n, file}]} → [{n, file}]；坏的项丢掉 */
export function cleanBooksManifest(raw) {
    const out = { books: [], skipped: [] };
    if (!isObj(raw) || !Array.isArray(raw.books)) { out.skipped.push('书的清单形状不对'); return out; }
    const seen = new Set();
    for (const b of raw.books.slice(0, MAX_MANIFEST_BOOKS)) {
        if (!isObj(b) || !isInt(b.n) || typeof b.file !== 'string' || !BOOK_PATH.test(b.file) || seen.has(b.file)) { out.skipped.push('清单里有一本书的文件路径不对'); continue; }
        seen.add(b.file);
        out.books.push({ n: b.n, file: b.file });
    }
    if (raw.books.length > MAX_MANIFEST_BOOKS) out.skipped.push(`清单里的书超过 ${MAX_MANIFEST_BOOKS} 本，多出来的没有读`);
    return out;
}

/**
 * zip 里一本书的 JSON（已 parse）→ 能写进本机的形状，或 {error}。
 * 正文用 reading.js normalizeBookRecord 的同一套规矩（段必须是非空的字符串数组）；划线用 normalizeBookHighlights（坏的丢掉）；
 * 进度：pos 越界的丢掉，pct 夹到 0–100。字数超过单本书的上限 = 拒绝。
 * @returns {{book: {title: string, segs: string[], toc: Object[], chars: number, added: number, readAt: number, pct: number, pos?: {seg: number, off: number}, highlights: Object[]}} | {error: string}}
 */
export function cleanBookFile(raw) {
    if (!isObj(raw)) return { error: '不是一个对象' };
    // 段数 / 目录条数 / 单段长度 / 空段数的上限（reading.js bookRecordProblem，2026-11-30）：超了这本跳过、原因进报告
    const problem = bookRecordProblem(raw);
    if (problem) return { error: problem };
    const rec = normalizeBookRecord(raw);
    if (!rec) return { error: '正文的形状不对' };
    let chars = 0;
    for (const s of rec.segs) chars += s.length;
    if (chars > MAX_BOOK_BYTES) return { error: '正文太长了' };
    const book = { title: cleanTitle(raw.title) || '未命名', segs: rec.segs, toc: rec.toc, chars, added: num(raw.added), readAt: num(raw.readAt),
        pct: Math.min(100, num(raw.pct)), highlights: normalizeBookHighlights(raw.highlights, rec.segs) };
    if (isObj(raw.pos) && isInt(raw.pos.seg) && isInt(raw.pos.off) && raw.pos.seg >= 0 && raw.pos.seg < rec.segs.length && raw.pos.off >= 0) book.pos = { seg: raw.pos.seg, off: raw.pos.off };
    // 备份里的书 id：只当对照表的键用（会话上勾的书换算），写进存储的 id 永远是新生成的；评论这里不清洗，并进去时 mergeComments 会过一遍
    if (typeof raw.id === 'string' && raw.id && raw.id.length <= 200) book.oldId = raw.id;
    if (isObj(raw.comments)) book.comments = raw.comments;
    return { book };
}

// ───────────────────────────── 恢复：音乐的并集计划 ─────────────────────────────
//
// 规则（内容类：本机已有的不删不改）：
//   · 歌：指纹（audioFingerprint）一样 = 同一首。本机已有的不再存一份；备份里自己重复的也只存第一首。
//   · 歌单：按名字合并（去首尾空白后完全相同；本机有同名的多个时并进第一个）。备份里的默认歌单并进本机的默认歌单（id 'default'）。
//     本机没有同名的就新建一个（新 id）。同名歌单取歌的并集：本机原有的歌和顺序不动，备份里新增的接在后面、彼此保持备份里的顺序。
//   · 重复的歌（本机已有的那首）在备份里所在的歌单关系也并进来（它被加进对应的歌单，本机的其它歌单关系不动）。
//   · 一首新歌在备份里不在任何歌单里（不该有，我们写出的每首都至少在 default）= 放进本机的默认歌单（types.js「音乐」：每首歌至少在一个歌单里）。
//   · 默认歌单的规矩（名字固定、不能删、永远在最前）不受影响：并进来的只是它的 ids；新建的歌单排在本机已有歌单的后面。

/**
 * @param {{tracks: Object[], lists: Object[]}} manifest   cleanMusicManifest 的结果（只含通过了文件检查的歌，见 ui/media-backup.js）
 * @param {ReturnType<import('./music.js').normalizeMusicIndex>} local   本机的曲库索引
 * @param {{backupFp: Map<number, string>, localFp: Map<string, string>, newId: () => string}} deps
 *        backupFp：备份里每首（序号）的指纹；localFp：本机每首（id）的指纹（只需要给可能撞上的那些——字节数一样的）
 * @returns {{tracks: Array<{n: number, id: string, dup: 'local'|'backup'|null}>, lists: Array<{id: string, name: string, create: boolean, seq: string[], orig: string[]}>}}
 *          tracks：每首备份里的歌落到哪个本机 id（dup = 'local' 是本机已有的那首，'backup' 是备份里前面已经出现过的那首，null = 新歌，要存）；
 *          lists：每个要动的本机歌单：seq = 备份里这个歌单（们）的歌换算成本机 id 后的顺序（已去重），orig = 本机这个歌单原有的 id（插入顺序用）
 */
export function planMusicMerge(manifest, local, { backupFp, localFp, newId }) {
    const byFp = new Map();   // 指纹 → 本机 id（本机已有的先登记）
    for (const t of local.tracks) { const fp = localFp.get(t.id); if (fp && !byFp.has(fp)) byFp.set(fp, t.id); }
    const tracks = [];
    const idOfN = new Map();
    const fresh = new Set();
    for (const t of manifest.tracks) {
        const fp = backupFp.get(t.n);
        let id, dup = null;
        if (fp && byFp.has(fp)) { id = byFp.get(fp); dup = fresh.has(id) ? 'backup' : 'local'; } else { id = newId(); fresh.add(id); if (fp) byFp.set(fp, id); }
        idOfN.set(t.n, id);
        tracks.push({ n: t.n, id, dup });
    }
    const lists = [];
    const byName = new Map();   // 歌单名 → lists 里的那一项（同名的备份歌单并进同一个）
    const localByName = new Map();
    for (const l of local.lists) if (l.id !== DEFAULT_LIST_ID && !localByName.has(l.name.trim())) localByName.set(l.name.trim(), l);
    const target = (name, isDefault) => {
        const key = isDefault ? '\u0000default' : name.trim();
        if (byName.has(key)) return byName.get(key);
        const mine = isDefault ? local.lists.find(l => l.id === DEFAULT_LIST_ID) : localByName.get(key);
        const item = mine ? { id: mine.id, name: mine.name, create: false, seq: [], orig: [...mine.ids] }
            : { id: isDefault ? DEFAULT_LIST_ID : newId(), name: isDefault ? DEFAULT_LIST_ID : name.trim(), create: !isDefault, seq: [], orig: [] };
        byName.set(key, item);
        lists.push(item);
        return item;
    };
    const inSomeList = new Set();
    for (const l of manifest.lists) {
        const t = target(l.name, l.isDefault);
        for (const n of l.tracks) {
            const id = idOfN.get(n);
            if (id && !t.seq.includes(id)) t.seq.push(id);
            if (id) inSomeList.add(id);
        }
    }
    // 不在任何歌单里的新歌：进默认歌单
    const homeless = tracks.filter(t => !t.dup && !inSomeList.has(t.id)).map(t => t.id);
    if (homeless.length) { const d = target(DEFAULT_LIST_ID, true); for (const id of homeless) if (!d.seq.includes(id)) d.seq.push(id); }
    return { tracks, lists };
}

/**
 * 把 id 插进歌单 ids（原地改）：已经在里面 = 不动。位置：本机原有的（orig）永远在前、顺序不动；
 * 并进来的彼此按 seq（备份里的顺序）排——插在「第一个不是本机原有、且在 seq 里排在它后面」的那首前面，没有就接在最后。
 * 这样不管一首一首按什么顺序并进来（每首一个事务），结果都是「本机原有 + 备份新增（按备份顺序）」。
 * @returns {boolean} 改了没有
 */
export function insertInOrder(ids, id, seq, orig) {
    if (ids.includes(id)) return false;
    const origSet = orig instanceof Set ? orig : new Set(orig);
    const at = seq.indexOf(id);
    const pos = ids.findIndex(x => !origSet.has(x) && seq.indexOf(x) > at);
    if (pos < 0) ids.push(id); else ids.splice(pos, 0, id);
    return true;
}

/**
 * 在一个（事务里读出来、整理过的）曲库索引上，把计划里的歌单关系应用到给定的这些歌（ids）上：
 * 缺的歌单先建（create 的、本机还没有这个 id 的），再把这些歌按 insertInOrder 插进它们所在的歌单。原地改，返回改了没有。
 * 只碰 ids 里的歌：别的歌、本机原有的顺序都不动。歌不在曲库里（还没写进去 / 已经被删了）的不插。
 */
export function applyListPlan(idx, plan, ids) {
    const want = new Set(ids);
    const have = new Set(idx.tracks.map(t => t.id));
    let changed = false;
    for (const l of plan.lists) {
        const hits = l.seq.filter(id => want.has(id) && have.has(id));
        let mine = idx.lists.find(x => x.id === l.id);
        if (!mine) {
            if (!l.create) continue;   // 计划时本机有、现在没了（不该发生：恢复期间别处不能改）——不替它复活
            mine = { id: l.id, name: l.name, ids: [] };
            idx.lists.push(mine);
            changed = true;
        }
        const orig = new Set(l.orig);
        for (const id of hits) if (insertInOrder(mine.ids, id, l.seq, orig)) changed = true;
    }
    return changed;
}

// ───────────────────────────── 恢复：书 ─────────────────────────────
//
// 规则：书名 + 正文指纹一样 = 同一本（bookFingerprint）。重复的书不再存一份，但：
//   · 划线取并集（highlight.js mergeHighlights：位置相同 = 同一条；正文一样，位置相同就是同一段原文）。本机的一条不删不改，只给没备注的补上备份里的备注。
//   · 读到哪：本机读过（有 pos）就保留本机的；本机这本一页没读过、备份里读过 = 用备份里的进度（只是补上，不算「改」）。
// 新书：换新 id 写进来，进度、划线照备份里的。

/** 摘要文字：音乐 / 书各一句（没有就不出现） */
export function mediaSummaryText(m) {
    const bits = [];
    if (m.music) {
        const s = m.music;
        const parts = [`并入 ${s.added} 首`];
        if (s.dup) parts.push(`跳过 ${s.dup} 首重复的`);
        if (s.listsAdded) parts.push(`新建 ${s.listsAdded} 个歌单`);
        if (s.failed.length) parts.push(`失败 ${s.failed.length} 首（${s.failed.slice(0, 3).join('；')}${s.failed.length > 3 ? '……' : ''}）`);
        bits.push('音乐：' + parts.join('、'));
    }
    if (m.books) {
        const s = m.books;
        const parts = [`并入 ${s.added} 本`];
        const into = [s.hlAdded ? `${s.hlAdded} 条划线` : '', s.cmtAdded ? `${s.cmtAdded} 条书评` : ''].filter(Boolean).join('、');
        if (s.dup) parts.push(`跳过 ${s.dup} 本重复的${into ? `（并进 ${into}）` : ''}`);
        if (s.failed.length) parts.push(`失败 ${s.failed.length} 本（${s.failed.slice(0, 3).join('；')}${s.failed.length > 3 ? '……' : ''}）`);
        bits.push('书：' + parts.join('、'));
    }
    if (m.videos?.failed.length) bits.push(`有 ${m.videos.failed.length} 个视频没能并入（${m.videos.failed[0]}）`);
    if (m.stopped) bits.push(m.stopped);
    return bits.join('；');
}

/** 这个浏览器里有没有音乐 / 书（「空浏览器」判定用：有用户自己导入的歌或书就不是空的。只看有没有音频 / 正文的键，曲库索引里只剩空歌单不算） */
export const hasMediaData = keys => keys.some(k => k.startsWith('music:') || k.startsWith('book:'));

export { MUSIC_MAX_BYTES };
