// 整体备份的 zip 形态（带音乐 / 书时）：读存储、打 zip、恢复时一首一首 / 一本一本并进来。
// 纯逻辑（清单的形状、校验、指纹、并集计划）在 src/media-backup.js；整体流程（弹框、密码、普通那份的恢复）在 ui/backup.js，它在合适的时候调这里。
// 契约见 types.js「整体备份的 zip 形态」。
//
// ── 导出（buildMediaZip）──
//   ui/backup.js 先照旧算出普通备份的文本（该加密就加密、自检通过），再交给这里：
//   读曲库索引 → 每首歌读出音频 / 封面 / 歌词（IndexedDB 给的 Blob 只是个句柄，不读进内存）→ 清单；读书架 → 每本书的正文 + 划线 → 一本一个 JSON；
//   所有「不加密的文字」（清单、歌词、书）里搜一遍 key（和单文件的自检同一条规矩：≥ 8 个字符的 key 原样和 JSON 转义后的形式），搜到就不导出；
//   zip.js buildZip 按段组装：音频是 Blob 条目（stored，CRC 分块算），最后的 zip 是 new Blob([…])，不是一整个大 ArrayBuffer。
//
// ── 恢复（openMediaZip → ui/backup.js 走普通那份 → importMedia）──
//   openMediaZip：只读 zip 末尾的目录；认标记文件 smalltalk-media.json；读出里面那份普通备份的文本（交给 ui/backup.js 照常问密码、解密、恢复）。
//   普通那份恢复成功之后才调 importMedia（为什么先普通那份：所有要问的——密码、「是否应用设置」——都在它那里，取消 = 什么都没写；
//   要是先并音乐，用户在密码框点了取消，歌却已经进来了，违反「取消 = 什么都不写」）。
//   importMedia：
//     音乐：读清单、清洗 → 每首歌先做便宜的检查（文件在不在、大小、文件头像不像音频、指纹）→ 和本机比指纹、出计划（src/media-backup.js planMusicMerge）→
//       一个事务建歌单、把「本机已有的那首」并进备份里的歌单 → 每首新歌：读一遍校验 CRC、读封面歌词 → 【一首一个事务】写「索引条目 + 音频 + 封面 + 歌词 + 歌单关系」。
//     书：读清单 → 每本：读 JSON、清洗、算指纹 → 重复的并划线（一个事务）/ 新的写正文 + 划线 + 书架条目（一个事务）。
//   一首 / 一本失败只记下原因，接着下一个；存储空间满了（QuotaExceededError）就停下，说清已经并进来多少（已经进来的各自完整，不会有半首歌）。
//   中途关页面：已经提交的事务都是完整的一首 / 一本，没提交的那一个整个作废。
//   写入走 state.js patchPhone（和手机、音乐、读书同一条写入链；只读标签页 / 停止保存时拒绝）。这期间 restoreActive() 为真（ui/backup.js 的 importing），
//   所以音乐 / 读书自己的写入入口（musicWriteBlocked / readingWriteBlocked）都是拒绝的，不会和这里交错。
//
// zip 里除了那份普通备份之外的东西【不可能】带进 key、接口配置、设置：这里只写 musicindex / music:* / musicart:* / musiclrc:* / bookindex / book:* / bookmeta:* / bookcmt:* / altervid:* 这几种键，
// 键名全由我们生成（新 id；视频照用原来的 id，但只认本机的信指着的），清单里的任何字符串都只当成歌名、书名、正文这类内容。

import { store } from '../store.js';
import { uid } from './dom.js';
import { patchPhone } from './state.js';
import { openZip, readEntry, entryBlob, buildZip, ZipError } from '../zip.js';
import { assertRestorable } from '../backup-gzip.js';
import { normalizeMusicIndex, lyricKind, LYRIC_MAX_CHARS, DEFAULT_LIST_ID } from '../music.js';
import { normalizeBookIndex, normalizeBookRecord, normalizeBookHighlights, newBookEntry, bookDoc, MAX_BOOKS } from '../reading.js';
import { mergeHighlights } from '../highlight.js';
import {
    MEDIA_FORMAT, MEDIA_VERSION, MEDIA_MARKER, MUSIC_MANIFEST, BOOKS_MANIFEST, MAX_MANIFEST_BYTES, MAX_COVER_BYTES, MAX_BOOK_JSON_BYTES, MAX_LRC_BYTES, MUSIC_MAX_BYTES,
    seqName, musicManifest, bookFileObject, parseMarker, cleanMusicManifest, cleanBooksManifest, cleanBookFile, sniffAudio, sniffImage,
    audioFingerprint, bookFingerprint, planMusicMerge, applyListPlan,
} from '../media-backup.js';
import { INDEX_KEY as MUSIC_INDEX, audioKey, artKey, lrcKey, reloadMusicFromStore } from './phone/music/music-store.js';   // 循环依赖：只在函数体里调用
import { INDEX_KEY as BOOK_INDEX, bookKey, metaKey, commentsKey, loadIndex as loadBookIndex } from './phone/reading/reading-store.js';
import { renderShelf } from './phone/reading/reading-shelf.js';
import { ALTER_LETTERS_KEY, ALTER_VIDEO_PREFIX, LETTER_VIDEO_MAX, videoKey, videoZipPath, parseVideoPath, normalizeLetters, letterVideoIds } from '../alter-letter.js';   // Alter 信里的视频（2027-01-02）
import { isAlterChat } from '../phone-kind.js';
import { SESSION_PREFIX } from '../phone-backup.js';
import { normalizeComments, storedComments, mergeComments, emptyComments } from '../reading-comments.js';   // 角色写的书评（2026-12-29）

const enc = new TextEncoder();
const isQuota = e => e?.name === 'QuotaExceededError' || /quota/i.test(String(e?.message ?? ''));
/** 连着几首歌 / 几本书写入失败就停（认不出名字的配额错误兜底，2026-11-30） */
export const WRITE_FAIL_STOP = 3;
/** 恢复时 zip 里那份普通备份最多读多大（openMediaZip）。导出时用同一个数核对，超了不打包。单文件形态的上限小得多（backup-gzip.js MAX_UNPACKED_BYTES） */
export const MAX_ZIP_INNER_BYTES = 1024 * 1024 * 1024;

// ───────────────────────────── 导出 ─────────────────────────────

/**
 * 导出对话框要显示的数：几首歌、多大，几本书、多大（只读两个小索引，不读音频和正文）。读不出来 = 0（不挡导出）。
 * 书的大小按「字数 × 3」估（中文 UTF-8 一个字 3 字节；英文会估大，所以叫「约」）。
 * Alter 信里的视频（2027-01-02，types.js「补记：Alter」）和音乐是同一个勾：music = 有歌或有视频，videoBytes = 视频多大。
 * @returns {Promise<{tracks: number, trackBytes: number, books: number, bookBytes: number, videoBytes: number, music: boolean}>}
 */
export async function mediaInfo() {
    let tracks = 0, trackBytes = 0, books = 0, bookBytes = 0, videoBytes = 0;
    try { for (const k of await store.keys(ALTER_VIDEO_PREFIX)) videoBytes += (await store.get(k))?.size ?? 0; } catch (e) { console.warn('读不到视频', e?.message ?? e); }
    try {
        const idx = normalizeMusicIndex(await store.get(MUSIC_INDEX));
        tracks = idx.tracks.length;
        trackBytes = idx.tracks.reduce((n, t) => n + t.bytes, 0);
    } catch (e) { console.warn('读不到曲库索引', e?.message ?? e); }
    try {
        const idx = normalizeBookIndex(await store.get(BOOK_INDEX));
        books = idx.books.length;
        bookBytes = idx.books.reduce((n, b) => n + b.chars * 3, 0);
    } catch (e) { console.warn('读不到书架', e?.message ?? e); }
    return { tracks, trackBytes, books, bookBytes, videoBytes, music: tracks > 0 || videoBytes > 0 };
}

/** 一段文字里有没有出现某个 key（原样或 JSON 转义后的形式）。短于 8 个字符的 key 不搜（和 backup.js exportSelfCheck 同一条规矩：太短会误拦） */
const leaks = (text, secrets) => secrets.some(k => typeof k === 'string' && k.length >= 8 && (text.includes(k) || text.includes(JSON.stringify(k).slice(1, -1))));

/**
 * 打 zip。innerText 是已经算好、自检过的普通备份文本（加密的就是加密容器）。
 * @param {{innerName: string, innerText: string, withMusic: boolean, withBooks: boolean, secrets: string[], now: Date, onProgress?: (text: string) => void}} o
 * @returns {Promise<{blob: Blob, tracks: number, books: number, missing: number}>}  missing：索引里有、音频 / 正文却读不到而没带的
 * 不加密的部分里搜到 key 时抛 Error（code 'key-in-media'，消息不含 key）；innerText 超过恢复时读得了的大小 → GzipError('too-big-to-restore')
 */
export async function buildMediaZip({ innerName, innerText, withMusic, withBooks, secrets, now, onProgress }) {
    assertRestorable(innerText, MAX_ZIP_INNER_BYTES);
    const entries = [];
    const plainTexts = [];   // zip 里不加密的文字：最后搜一遍 key
    let tracks = 0, books = 0, missing = 0, videos = 0;

    if (withMusic) {
        onProgress?.('正在读取音乐…');
        const idx = normalizeMusicIndex(await store.get(MUSIC_INDEX));
        const got = new Map();   // id → {audio: Blob, cover?: Blob, lyric?: string}
        for (const t of idx.tracks) {
            const audio = await store.get(audioKey(t.id));
            if (!(audio instanceof Blob)) { missing++; continue; }   // 索引里有、音频没了（不该有）：不带这首
            const cover = await store.get(artKey(t.id));
            const lyric = await store.get(lrcKey(t.id));
            got.set(t.id, { audio, ...(cover instanceof Blob ? { cover } : {}), ...(typeof lyric === 'string' && lyric.trim() ? { lyric } : {}) });
        }
        const avail = { ...idx, tracks: idx.tracks.filter(t => got.has(t.id)), lists: idx.lists.map(l => ({ ...l, ids: l.ids.filter(id => got.has(id)) })) };
        const { manifest, files } = musicManifest(avail, { hasCover: id => !!got.get(id)?.cover, hasLyric: id => !!got.get(id)?.lyric, coverType: id => got.get(id)?.cover?.type });
        // Alter 信里的视频：videos/<id>.<扩展名>，原样；id 就在文件名里，不另写清单
        for (const k of await store.keys(ALTER_VIDEO_PREFIX)) {
            const v = await store.get(k);
            if (v instanceof Blob) { entries.push({ name: videoZipPath(k.slice(ALTER_VIDEO_PREFIX.length), v.type), blob: v }); videos++; }
        }
        const text = JSON.stringify(manifest);
        plainTexts.push(text);
        if (files.length || !videos) entries.push({ name: MUSIC_MANIFEST, data: enc.encode(text) });   // 只有视频、没有歌：不放空的曲库清单
        for (const f of files) {
            const g = got.get(f.id);
            entries.push({ name: f.audio, blob: g.audio });
            if (f.cover) entries.push({ name: f.cover, blob: g.cover });
            if (f.lyric) { plainTexts.push(g.lyric); entries.push({ name: f.lyric, data: enc.encode(g.lyric) }); }
        }
        tracks = files.length;
    }

    if (withBooks) {
        onProgress?.('正在读取书…');
        const idx = normalizeBookIndex(await store.get(BOOK_INDEX));
        const list = [];
        for (const e of idx.books) {
            const rec = normalizeBookRecord(await store.get(bookKey(e.id)));
            if (!rec) { missing++; continue; }
            const meta = e.hl > 0 ? await store.get(metaKey(e.id)) : null;
            const n = list.length + 1;
            const file = `books/${seqName(n)}.json`;
            const text = JSON.stringify(bookFileObject(e, rec, normalizeBookHighlights(meta?.highlights, rec.segs), await store.get(commentsKey(e.id))));
            plainTexts.push(text);
            entries.push({ name: file, data: enc.encode(text) });
            list.push({ n, file });
        }
        const text = JSON.stringify({ v: 1, books: list });
        entries.push({ name: BOOKS_MANIFEST, data: enc.encode(text) });
        books = list.length;
    }

    // 不加密的那部分里出现了 key（只可能是用户自己把 key 贴进了歌词 / 书 / 歌名里）：不导出。只说是哪一类，不说值
    if (plainTexts.some(t => leaks(t, secrets))) {
        const e = new Error('为了安全没有下载：音乐或书里（歌名、歌词、书的正文）出现了一段和 API key 一模一样的文字，它们在 zip 里不加密。可以取消勾选「带上音乐」「带上书」再导出，或者先把那段文字改掉');
        e.code = 'key-in-media';
        throw e;
    }
    plainTexts.length = 0;

    const marker = { format: MEDIA_FORMAT, version: MEDIA_VERSION, exportedAt: now.toISOString(), backup: innerName, music: withMusic && (tracks > 0 || !videos), books: books > 0 || withBooks };
    entries.unshift({ name: MEDIA_MARKER, data: enc.encode(JSON.stringify(marker)) }, { name: innerName, data: enc.encode(innerText) });
    onProgress?.('正在打包…（音乐多时要一会儿）');
    const total = entries.length;
    let last = 0;
    const blob = await buildZip(entries, { onEntry: i => { if (Date.now() - last > 300) { last = Date.now(); onProgress?.(`正在打包…（${i + 1} / ${total}）`); } } });
    return { blob, tracks, videos, books, missing };
}

// ───────────────────────────── 恢复：打开 ─────────────────────────────

/** 文件头是不是 zip（读前 4 个字节） */
export async function fileIsZip(file) {
    try {
        const b = new Uint8Array(await file.slice(0, 4).arrayBuffer());
        return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6));
    } catch { return false; }
}

const ZIP_TEXT = { 'not-zip': '这不是一个完整的 zip 文件，可能下载不完整或已损坏', zip64: '这个 zip 太大或文件太多（需要 ZIP64），暂不支持', 'multi-volume': '这是分卷压缩包，暂不支持' };

// 「虚拟 zip」（2026-12-08，镜像文件夹恢复，ui/mirror.js readMirror）：zip.virtual 为真时条目自带 readBytes / blob，内容来自文件夹里的散文件。
// 只有读条目的这两处换了来源，下面的检查、指纹、并集、事务一点不变
const readBytes = (zip, entry, o) => (zip.virtual ? entry.readBytes(o) : readEntry(zip, entry, o));

/** 读一个小的 JSON 条目（清单、标记）。失败抛 Error（中文） */
async function readJsonEntry(zip, entry, maxSize) {
    const bytes = await readBytes(zip, entry, { maxSize });
    try { return JSON.parse(new TextDecoder('utf-8').decode(bytes)); } catch { throw new Error(`「${entry.path}」不是合法的 JSON`); }
}

/**
 * 打开我们自己的 zip 备份：认标记、读出里面那份普通备份的文本。
 * 酒馆的整体备份 zip（没有标记文件、有 characters/ chats/ settings.json……）不认，并说清楚该去哪导入。
 * @returns {Promise<{ok: true, zip: Object, marker: {backup: string, music: boolean, books: boolean}, innerText: string} | {ok: false, error: string}>}
 */
export async function openMediaZip(file) {
    let zip;
    try { zip = await openZip(file); } catch (e) { return { ok: false, error: e instanceof ZipError ? (ZIP_TEXT[e.code] ?? e.message) : `读不了这个文件（${e?.message ?? e}）` }; }
    const byPath = pathMap(zip);
    const m = byPath.get(MEDIA_MARKER);
    if (!m) {
        const tavern = zip.entries.some(e => e.path === 'settings.json' || /^(characters|chats|worlds|OpenAI Settings)\//.test(e.path ?? ''));
        return { ok: false, error: tavern ? '这是酒馆（SillyTavern）的整体备份 zip，不是 Juttu 的。请到 Settings「备份」页的「和酒馆整体互通」里导入'
            : '这个 zip 不是 Juttu 的整体备份（里面没有 smalltalk-media.json）' };
    }
    let marker;
    try {
        const r = parseMarker(await readJsonEntry(zip, m, 64 * 1024));
        if (!r.ok) return { ok: false, error: r.error };
        marker = r.marker;
    } catch (e) { return { ok: false, error: `这个 zip 的标记文件读不出来（${e?.message ?? e}）` }; }
    const inner = byPath.get(marker.backup);
    if (!inner) return { ok: false, error: '这个 zip 里缺了那份普通备份文件，文件可能不完整' };
    let innerText;
    try { innerText = new TextDecoder('utf-8').decode(await readEntry(zip, inner, { maxSize: MAX_ZIP_INNER_BYTES })); } catch (e) {
        return { ok: false, error: `zip 里的普通备份读不出来（${e instanceof ZipError ? e.message : (e?.message ?? e)}）` };
    }
    return { ok: true, zip, marker, innerText };
}

/** 路径 → 条目（只要安全的文件条目；同名的留第一个） */
function pathMap(zip) {
    const m = new Map();
    for (const e of zip.entries) if (e.path && !e.isDirectory && !m.has(e.path)) m.set(e.path, e);
    return m;
}

/** 一个条目的内容当 Blob：stored 的直接切片（不读进内存），deflate 的（不是我们写的，宽容一下）解出来。verify：校验 CRC */
async function asBlob(zip, entry, { maxSize, type = '', verify = true }) {
    if (zip.virtual) return entry.blob({ maxSize, type });
    if (entry.method === 0) return entryBlob(zip, entry, { maxSize, type, verify });
    return new Blob([await readEntry(zip, entry, { maxSize })], { type });
}

// ───────────────────────────── 恢复：并入 ─────────────────────────────

/**
 * 普通那份恢复成功之后，把 zip 里的音乐和书并进来。永不抛错：每一项的失败都记进结果。
 * @param {Object} zip  openMediaZip 的 zip
 * @param {{music: boolean, books: boolean}} marker
 * @param {{onProgress?: (text: string) => void, cardMap?: Map<string, string>}} [o]   cardMap：备份里的卡 id → 本机的（planBackupImport 的 maps.cards），书评上的卡 id 按它换算
 * @returns {Promise<{music: Object|null, books: Object|null, stopped: string, bookMap: Map<string, string>}>}
 *          stopped：存储满了停下时的说明（'' = 没停）；bookMap：备份里的书 id → 本机的（调用方拿去换算会话上勾的书）
 */
export async function importMedia(zip, marker, { onProgress, cardMap = new Map() } = {}) {
    const byPath = pathMap(zip);
    const out = { music: null, books: null, videos: null, stopped: '', bookMap: new Map() };
    const hasMusic = marker.music || byPath.has(MUSIC_MANIFEST);
    const hasBooks = marker.books || byPath.has(BOOKS_MANIFEST);
    if (hasMusic) {
        try { out.music = await importMusic(zip, byPath, out, onProgress); } catch (e) { out.music = { added: 0, dup: 0, listsAdded: 0, failed: [`出错了：${e?.message ?? e}`] }; }
        try { await reloadMusicFromStore(); } catch (e) { console.warn('重读曲库失败', e?.message ?? e); }
    }
    if (hasBooks && !out.stopped) {
        try { out.books = await importBooks(zip, byPath, out, onProgress, id => cardMap.get(id) ?? null); } catch (e) { out.books = { added: 0, dup: 0, hlAdded: 0, failed: [`出错了：${e?.message ?? e}`] }; }
        try { await loadBookIndex({ fresh: true }); renderShelf(); } catch (e) { console.warn('重读书架失败', e?.message ?? e); }
    }
    if (!out.stopped) {
        try { out.videos = await importVideos(zip); } catch (e) { out.videos = { added: 0, failed: [`出错了：${e?.message ?? e}`] }; }
    }
    return out;
}

/**
 * Alter 信里的视频（2027-01-02）：普通那份已经恢复完，只收有信指着的（到了的 / 没到的）；本机已有同 id 的跳过。一个一个事务。
 * 没有视频 = null
 */
async function importVideos(zip) {
    const list = zip.entries.map(e => ({ e, v: !e.isDirectory && parseVideoPath(e.path) })).filter(x => x.v);
    if (!list.length) return null;
    const s = { added: 0, failed: [] };
    const want = new Set(normalizeLetters(await store.get(ALTER_LETTERS_KEY)).letters.flatMap(l => (l.video ? [l.video.id] : [])));
    for (const k of await store.keys(SESSION_PREFIX)) { const ses = await store.get(k); if (isAlterChat(ses)) for (const id of letterVideoIds(ses)) want.add(id); }
    const have = new Set(await store.keys(ALTER_VIDEO_PREFIX));
    for (const { e, v } of list) {
        if (!want.has(v.id) || have.has(videoKey(v.id))) continue;
        try {
            const blob = await asBlob(zip, e, { maxSize: LETTER_VIDEO_MAX, type: v.type, verify: true });
            await patchPhone([videoKey(v.id)], ([old]) => (old === undefined ? [{ set: videoKey(v.id), value: blob }] : []));
            s.added++;
        } catch (err) { s.failed.push(err?.message ?? String(err)); if (isQuota(err)) break; }
    }
    return s;
}

async function importMusic(zip, byPath, out, onProgress) {
    const s = { added: 0, dup: 0, listsAdded: 0, failed: [] };
    const me = byPath.get(MUSIC_MANIFEST);
    if (!me) { s.failed.push('zip 里没有音乐的清单'); return s; }
    let raw;
    try { raw = await readJsonEntry(zip, me, MAX_MANIFEST_BYTES); } catch (e) { s.failed.push(`音乐清单读不出来（${e?.message ?? e}）`); return s; }
    const man = cleanMusicManifest(raw);
    s.failed.push(...man.skipped);

    // 1. 每首歌的便宜检查：文件在不在、大小、文件头、指纹（只读开头结尾各 1 MB）
    // 2026-11-30（复核查出的）：这里【不保留】音频的 Blob，只留指纹、大小和条目位置。stored 的条目切片不占内存无所谓，
    // 但被压缩过的（用户解压后用系统工具重新压缩）要整首解压进内存才能看文件头 / 算指纹——以前这些解压出来的数据一直留在数组里，
    // 几十首就能撑爆内存。现在解压出来、算完就丢；真正写入那一首时（第 4 步）再解压一次，写完即放：内存里一次最多一首
    const ok = [];   // {t, size, entry, type, fp}
    for (const [i, t] of man.tracks.entries()) {
        onProgress?.(`正在检查音乐：${i + 1} / ${man.tracks.length}`);
        const e = byPath.get(t.file);
        if (!e) { s.failed.push(`「${t.title}」：zip 里没有它的音频文件`); continue; }
        if (e.size === 0) { s.failed.push(`「${t.title}」：音频文件是空的`); continue; }
        if (e.size > MUSIC_MAX_BYTES) { s.failed.push(`「${t.title}」：音频超过 ${Math.round(MUSIC_MAX_BYTES / 1024 / 1024)} MB`); continue; }
        try {
            let blob = await asBlob(zip, e, { maxSize: MUSIC_MAX_BYTES, verify: false });
            const sniff = sniffAudio(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
            if (!sniff) { s.failed.push(`「${t.title}」：不像音频文件`); continue; }
            const item = { t, size: blob.size, entry: e, type: t.type || sniff, fp: await audioFingerprint(blob) };
            blob = null;   // 不留着（见上）
            ok.push(item);
        } catch (err) { s.failed.push(`「${t.title}」：${err instanceof ZipError ? err.message : (err?.message ?? err)}`); }
    }

    // 2. 和本机比指纹：只给字节数和某首备份里的歌一样的本机歌算指纹（每首只读开头结尾 2 MB）
    const local = normalizeMusicIndex(await store.get(MUSIC_INDEX));
    const sizes = new Set(ok.map(x => x.size));
    const localFp = new Map();
    for (const t of local.tracks) {
        if (!sizes.has(t.bytes)) continue;
        const b = await store.get(audioKey(t.id));
        if (b instanceof Blob) localFp.set(t.id, await audioFingerprint(b));
    }
    const plan = planMusicMerge({ tracks: ok.map(x => x.t), lists: man.lists }, local, { backupFp: new Map(ok.map(x => [x.t.n, x.fp])), localFp, newId: uid });
    const byN = new Map(ok.map(x => [x.t.n, x]));
    const willCreate = plan.lists.filter(l => l.create).length;

    // 3. 一个事务：建歌单、把本机已有的那几首并进备份里的歌单（只改索引里的歌单）
    const dupIds = plan.tracks.filter(t => t.dup === 'local').map(t => t.id);
    s.dup = plan.tracks.filter(t => t.dup).length;
    try {
        await patchPhone([MUSIC_INDEX], ([rawIdx]) => {
            const idx = normalizeMusicIndex(rawIdx);
            return applyListPlan(idx, plan, dupIds) ? [{ set: MUSIC_INDEX, value: idx }] : [];
        });
        s.listsAdded = willCreate;
    } catch (e) {
        if (isQuota(e)) { out.stopped = '存储空间满了，音乐一首都没有并入，书也没有并入'; return s; }
        s.failed.push(`歌单没能并入（${e?.message ?? e}）`);
    }

    // 4. 新歌：一首一个事务
    const fresh = plan.tracks.filter(t => !t.dup);
    let streak = 0;   // 连着几首写入失败
    for (const [i, p] of fresh.entries()) {
        const x = byN.get(p.n), t = x.t;
        onProgress?.(`正在并入音乐：第 ${i + 1} / ${fresh.length} 首`);
        try {
            const audio = await asBlob(zip, x.entry, { maxSize: MUSIC_MAX_BYTES, type: x.type, verify: true });   // 读一遍校验 CRC：坏了的不存
            let cover = null, lyric = null;
            const ce = t.cover ? byPath.get(t.cover) : null;
            if (ce && ce.size > 0 && ce.size <= MAX_COVER_BYTES) {
                try {
                    const bytes = await readBytes(zip, ce, { maxSize: MAX_COVER_BYTES });
                    const it = sniffImage(bytes);
                    if (it) cover = new Blob([bytes], { type: it });
                } catch { /* 封面坏了：这首歌照样进来，只是没有封面 */ }
            }
            const le = t.lyric ? byPath.get(t.lyric) : null;
            if (le && le.size > 0 && le.size <= MAX_LRC_BYTES) {
                try {
                    const txt = new TextDecoder('utf-8').decode(await readBytes(zip, le, { maxSize: MAX_LRC_BYTES })).slice(0, LYRIC_MAX_CHARS);
                    if (txt.trim()) lyric = txt;
                } catch { /* 歌词坏了：同上 */ }
            }
            const entry = { id: p.id, title: t.title, artist: t.artist, album: t.album, dur: t.dur, bytes: audio.size, type: x.type.slice(0, 80),
                cover: !!cover, lyric: lyric ? lyricKind(lyric) : 0, addedAt: t.addedAt || Date.now() };
            await patchPhone([MUSIC_INDEX], ([rawIdx]) => {
                const idx = normalizeMusicIndex(rawIdx);
                if (idx.tracks.some(z => z.id === p.id)) return [];   // 不会发生（新 id）；万一 transact 重跑也不会存两遍
                idx.tracks.push(entry);
                applyListPlan(idx, plan, [p.id]);
                if (!idx.lists.some(l => l.ids.includes(p.id))) idx.lists.find(l => l.id === DEFAULT_LIST_ID).ids.push(p.id);
                const ops = [{ set: MUSIC_INDEX, value: idx }, { set: audioKey(p.id), value: audio }];
                if (cover) ops.push({ set: artKey(p.id), value: cover });
                if (lyric) ops.push({ set: lrcKey(p.id), value: lyric });
                return ops;
            });
            s.added++;
            streak = 0;
        } catch (e) {
            if (isQuota(e)) { out.stopped = `存储空间满了，停在第 ${i + 1} 首：前面的 ${s.added} 首已经并入，后面的${fresh.length - i} 首和书没有并入。可以删掉一些东西再恢复一次（已经进来的会自动跳过）`; break; }
            s.failed.push(`「${t.title}」：${e instanceof ZipError ? e.message : (e?.message ?? e)}`);
            // 连着 WRITE_FAIL_STOP 首写入失败（不管错误名：有的浏览器配额满了报 UnknownError 之类，isQuota 认不出）→ 当成空间可能满了，停下（zip 本身坏了的 ZipError 不算写入失败）
            if (!(e instanceof ZipError) && ++streak >= WRITE_FAIL_STOP) {
                out.stopped = `连着 ${WRITE_FAIL_STOP} 首歌没能写进去，存储空间可能满了，先停下：前面的 ${s.added} 首已经并入，后面的 ${fresh.length - i - 1} 首和书没有并入。可以删掉一些东西再恢复一次（已经进来的会自动跳过）`;
                break;
            }
        }
    }
    // 5. 这次新建、备份里本来有歌、最后却一首都没进来的歌单删掉（默认歌单除外）：不留因失败而空着的歌单，摘要里的「新建 N 个歌单」相应减掉（2026-11-30 复核查出的）。
    //    备份里本来就是空的歌单（用户建了还没放歌）照样建出来、不删
    const created = new Set(plan.lists.filter(l => l.create && l.id !== DEFAULT_LIST_ID && l.seq?.length).map(l => l.id));
    if (created.size && s.listsAdded) {
        try {
            let removed = 0;
            await patchPhone([MUSIC_INDEX], ([rawIdx]) => {
                const idx = normalizeMusicIndex(rawIdx);
                const keep = idx.lists.filter(l => !(created.has(l.id) && !l.ids.length));
                removed = idx.lists.length - keep.length;
                return removed ? [{ set: MUSIC_INDEX, value: { ...idx, lists: keep } }] : [];
            });
            s.listsAdded = Math.max(0, s.listsAdded - removed);
        } catch (e) { console.warn('空歌单没删成', e?.message ?? e); }
    }
    return s;
}

async function importBooks(zip, byPath, out, onProgress, mapCard) {
    const s = { added: 0, dup: 0, hlAdded: 0, cmtAdded: 0, failed: [] };
    const me = byPath.get(BOOKS_MANIFEST);
    if (!me) { s.failed.push('zip 里没有书的清单'); return s; }
    let raw;
    try { raw = await readJsonEntry(zip, me, MAX_MANIFEST_BYTES); } catch (e) { s.failed.push(`书的清单读不出来（${e?.message ?? e}）`); return s; }
    const man = cleanBooksManifest(raw);
    s.failed.push(...man.skipped);

    // 本机的书：指纹按需算（只算和备份里某本同名的，要读它的正文）
    const local = normalizeBookIndex(await store.get(BOOK_INDEX));
    const localFp = new Map();   // 本机书 id → 指纹
    const fpToId = new Map();    // 指纹 → 本机书 id（含这次刚并进来的）
    const fpOf = async e => {
        if (!localFp.has(e.id)) {
            const rec = normalizeBookRecord(await store.get(bookKey(e.id)));
            localFp.set(e.id, rec ? await bookFingerprint(e.title, rec.segs) : null);
        }
        return localFp.get(e.id);
    };

    let streak = 0;   // 连着几本写入失败（只数写入那一步；文件坏了 / 形状不对的不算）
    for (const [i, item] of man.books.entries()) {
        onProgress?.(`正在并入书：第 ${i + 1} / ${man.books.length} 本`);
        const e = byPath.get(item.file);
        if (!e) { s.failed.push(`第 ${item.n} 本：zip 里没有它的文件`); continue; }
        let book;
        try {
            const r = cleanBookFile(await readJsonEntry(zip, e, MAX_BOOK_JSON_BYTES));
            if (r.error) { s.failed.push(`第 ${item.n} 本：${r.error}`); continue; }
            book = r.book;
        } catch (err) { s.failed.push(`第 ${item.n} 本：${err instanceof ZipError ? err.message : (err?.message ?? err)}`); continue; }
        try {
            const fp = await bookFingerprint(book.title, book.segs);
            let dupId = fpToId.get(fp) ?? null;
            if (!dupId) for (const le of local.books) if (le.title === book.title && await fpOf(le) === fp) { dupId = le.id; break; }
            if (dupId) {
                // 同一本：划线取并集，读到哪本机没读过才用备份的
                let added = 0, cmtAdded = 0;
                await patchPhone([BOOK_INDEX, metaKey(dupId), commentsKey(dupId)], ([rawIdx, rawMeta, rawCmt]) => {
                    const idx = normalizeBookIndex(rawIdx);
                    const le = idx.books.find(b => b.id === dupId);
                    added = 0; cmtAdded = 0;
                    if (!le) return [];   // 这期间被删了（不该发生）：不复活它
                    const mine = normalizeBookHighlights(rawMeta?.highlights, book.segs);
                    const m = mergeHighlights(mine, book.highlights, bookDoc(book.segs));
                    const list = normalizeBookHighlights(m.list, book.segs);
                    const takePos = !le.pos && !!book.pos;
                    // 角色写的评论：另一条键，同一个事务里并（没带评论的旧备份 = 不碰它）
                    const c = book.comments ? mergeComments(normalizeComments(rawCmt, dupId, book.segs), book.comments, { segs: book.segs, mapCard }) : null;
                    const ops = [];
                    if (c?.changed) { ops.push({ set: commentsKey(dupId), value: storedComments(c.value) }); cmtAdded = c.added; }
                    if (!m.changed && !takePos) return ops;
                    added = m.added;
                    const next = { ...le, hl: list.length, ...(takePos ? { pos: book.pos, pct: book.pct, readAt: Math.max(le.readAt, book.readAt) } : {}) };
                    ops.push({ set: BOOK_INDEX, value: { ...idx, books: idx.books.map(b => (b.id === dupId ? next : b)) } });
                    if (m.changed) ops.push(list.length ? { set: metaKey(dupId), value: { v: 1, id: dupId, highlights: list } } : { del: metaKey(dupId) });
                    return ops;
                });
                s.dup++; s.hlAdded += added; s.cmtAdded += cmtAdded;
                if (book.oldId) out.bookMap.set(book.oldId, dupId);
                fpToId.set(fp, dupId);
                continue;
            }
            const id = uid();
            const entry = { ...newBookEntry({ id, title: book.title, chars: book.chars, segs: book.segs.length, now: book.added || Date.now() }),
                readAt: book.readAt, pct: book.pct, hl: book.highlights.length, ...(book.pos ? { pos: book.pos } : {}) };
            await patchPhone([BOOK_INDEX], ([rawIdx]) => {
                const idx = normalizeBookIndex(rawIdx);
                if (idx.books.length >= MAX_BOOKS) throw new Error(`书架最多放 ${MAX_BOOKS} 本`);
                const ops = [{ set: bookKey(id), value: { v: 1, id, segs: book.segs, toc: book.toc } }];
                if (book.highlights.length) ops.push({ set: metaKey(id), value: { v: 1, id, highlights: book.highlights } });
                const cmt = book.comments ? storedComments(mergeComments(emptyComments(id), book.comments, { segs: book.segs, mapCard }).value) : null;
                if (cmt) ops.push({ set: commentsKey(id), value: cmt });
                ops.push({ set: BOOK_INDEX, value: { ...idx, books: [...idx.books, entry] } });
                return ops;
            });
            s.added++;
            if (book.oldId) out.bookMap.set(book.oldId, id);
            fpToId.set(fp, id);
            streak = 0;
        } catch (err) {
            if (isQuota(err)) { out.stopped = `存储空间满了，停在第 ${i + 1} 本书：前面的已经并入，后面的没有并入。可以删掉一些东西再恢复一次（已经进来的会自动跳过）`; break; }
            s.failed.push(`《${book.title}》：${err?.message ?? err}`);
            if (++streak >= WRITE_FAIL_STOP) {   // 同音乐：认不出名字的配额错误兜底
                out.stopped = `连着 ${WRITE_FAIL_STOP} 本书没能写进去，存储空间可能满了，先停下：停在第 ${i + 1} 本，后面的没有并入。可以删掉一些东西再恢复一次（已经进来的会自动跳过）`;
                break;
            }
        }
    }
    return s;
}
