// 手机 Music 应用用到的纯函数（不碰页面、不碰存储，Node 里直接能测）。契约见 types.js 末尾「音乐」一节。
//
//   · ID3v2 标签解析（parseID3v2）：歌名 / 歌手 / 专辑 / 封面 / 内嵌歌词。够用就行，不追求覆盖所有写法；坏标签一律不抛错，读不到的字段是 null。
//   · LRC 歌词解析（parseLrc）和「现在唱到哪一句」（currentLine）。
//   · 文件名拆「歌手 - 歌名」（splitFileName）、文本解码（decodeText）。
//   · 播放顺序（makeOrder / stepTrack）：顺序 / 单曲循环 / 随机。
//   · 读入存储时的容错（normalizeMusicIndex / normalizeMusicState）。
//
// 为什么自己写 ID3 解析而不是引库：项目零依赖；而且我们只要 5 样东西，帧格式很简单。

import { pad2 } from './util-small.js';

/** 单曲上限（字节）。浏览器存二进制没有硬上限，但 iPhone 上额度紧、读写大文件也慢，40 MB 够一首无损之外的歌 */
export const MUSIC_MAX_BYTES = 40 * 1024 * 1024;
/** 歌词文本上限（字符）。.lrc 通常几 KB，超过 200K 肯定不是歌词 */
export const LYRIC_MAX_CHARS = 200000;
/** 一个文件头里的标签最多读这么多字节（封面可能很大，但再大也不读 16 MB 以上） */
export const ID3_MAX_BYTES = 16 * 1024 * 1024;
/** 认作音频的扩展名（真能不能播以浏览器为准，添加时还会试播一下） */
export const AUDIO_EXTS = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac', 'oga', 'weba', 'mp4'];

const extOf = name => { const m = /\.([A-Za-z0-9]+)$/.exec(String(name ?? '')); return m ? m[1].toLowerCase() : ''; };
const baseOf = name => String(name ?? '').replace(/\.[^.]*$/, '');
export { extOf, baseOf };

/** 看着像音频文件吗（只看 MIME 和扩展名；挡掉明显不是音频的，真播不播得了由调用方试播） */
export function looksLikeAudio({ name, type }) {
    return String(type ?? '').startsWith('audio/') || AUDIO_EXTS.includes(extOf(name));
}

/** 秒数 → m:ss（超过一小时 h:mm:ss）；不是有限数 → 0:00 */
export function fmtTime(sec) {
    const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
    return s >= 3600 ? `${Math.floor(s / 3600)}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}` : `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

/** 字节数 → 人话（KB / MB / GB） */
export function fmtBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

// ───────────────────────────── 文本解码 ─────────────────────────────

/**
 * 字节 → 文字，给歌词文件和「标成 Latin-1 的标签」用。
 * 顺序：UTF-16 BOM → UTF-8（严格）→ GBK（严格；中文歌词 / 标签老文件常见）→ Latin-1 兜底。
 * 为什么要猜：.lrc 没有编码声明，国内的老文件很多是 GBK；严格解码失败才换下一个，所以正常 UTF-8 不会被误判。
 */
export function decodeText(bytes) {
    let b = bytes;
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
    if (!b.some(x => x >= 0x80)) return latin1(b);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { /* 不是 UTF-8，试 GBK */ }
    // GBK 要先自己验一遍字节结构：有的实现（Node）对非法字节不报错、悄悄丢掉，那样会把 Latin-1 的文字吃掉字
    if (looksGbk(b)) { try { return new TextDecoder('gbk', { fatal: true }).decode(b); } catch { /* 兜底 */ } }
    return latin1(b);
}
/** 每个 ≥0x80 的字节都是「首字节 0x81–0xFE + 次字节 0x40–0xFE（不含 0x7F）」的一半 */
function looksGbk(b) {
    for (let i = 0; i < b.length; i++) {
        if (b[i] < 0x80) continue;
        if (b[i] === 0x80 || b[i] === 0xff || i + 1 >= b.length || b[i + 1] < 0x40 || b[i + 1] === 0x7f || b[i + 1] === 0xff) return false;
        i++;
    }
    return true;
}
const latin1 = b => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };

// ───────────────────────────── ID3v2 ─────────────────────────────

const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const be24 = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];

/**
 * 一个文件开头 10 个字节够不够认出 ID3v2 头；认得出就返回【整个标签要读多少字节】（含 10 字节头），否则 0。
 * 调用方只需要先读文件头 10 字节、再读这么多字节交给 parseID3v2，不用把 40 MB 的歌整个读进内存解析。
 */
export function id3TagLength(head) {
    if (!head || head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return 0;   // 'ID3'
    if (head[3] < 2 || head[3] > 4) return 0;
    if ((head[6] | head[7] | head[8] | head[9]) & 0x80) return 0;                                           // syncsafe 的最高位必须是 0
    const n = 10 + syncsafe(head, 6) + (head[5] & 0x10 ? 10 : 0);                                          // 有 footer 标志时再加 10
    return Math.min(n, ID3_MAX_BYTES);
}

/** 去掉 unsynchronisation：每个 FF 00 还原成 FF（标签层面或帧层面标了才做） */
function unsync(b) {
    const out = new Uint8Array(b.length);
    let n = 0;
    for (let i = 0; i < b.length; i++) {
        out[n++] = b[i];
        if (b[i] === 0xff && b[i + 1] === 0x00) i++;
    }
    return out.subarray(0, n);
}

/** 按 ID3 的编码字节解一段文字：0 = Latin-1（其实常是 GBK / UTF-8，交给 decodeText 猜）、1 = UTF-16（有 BOM）、2 = UTF-16BE、3 = UTF-8 */
function decodeEnc(enc, b) {
    if (enc === 1) {
        if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
        if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
        return new TextDecoder('utf-16le').decode(b);   // 没有 BOM 的 enc 1：不合规，按小端试
    }
    if (enc === 2) return new TextDecoder('utf-16be').decode(b);
    if (enc === 3) return new TextDecoder('utf-8').decode(b);
    return decodeText(b);
}

/** 从 from 开始找这个编码的字符串结束符，返回 [结束符之前的末尾下标, 下一段开始的下标]；找不到 = 到结尾 */
function findEnd(enc, b, from) {
    if (enc === 1 || enc === 2) {
        for (let i = from; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return [i, i + 2];
        return [b.length, b.length];
    }
    const i = b.indexOf(0, from);
    return i < 0 ? [b.length, b.length] : [i, i + 1];
}

/** 文本帧：可能有多个值（用 0 分隔），合成一个 " / " 连起来的字符串；空 = null */
function textFrame(b) {
    if (b.length < 2) return null;
    const enc = b[0];
    const vals = [];
    let pos = 1;
    while (pos < b.length) {
        const [end, next] = findEnd(enc, b, pos);
        const s = decodeEnc(enc, b.subarray(pos, end)).replace(/\0/g, '').trim();
        if (s) vals.push(s);
        if (next <= pos) break;
        pos = next;
    }
    return vals.length ? vals.join(' / ') : null;
}

/** USLT（内嵌歌词）：编码 1 字节 + 语言 3 字节 + 描述（以编码对应的结束符结尾）+ 歌词正文 */
function usltFrame(b) {
    if (b.length < 5) return null;
    const enc = b[0];
    const [, next] = findEnd(enc, b, 4);
    const s = decodeEnc(enc, b.subarray(next)).replace(/\0/g, '').trim();
    return s || null;
}

/** APIC（封面）：编码 + MIME（Latin-1，0 结尾；v2.2 的 PIC 是固定 3 字符格式）+ 图类型 + 描述 + 图片字节 */
function apicFrame(b, v22) {
    if (b.length < 6) return null;
    const enc = b[0];
    let pos = 1;
    let mime;
    if (v22) {
        mime = { JPG: 'image/jpeg', PNG: 'image/png' }[String.fromCharCode(b[1], b[2], b[3])] ?? 'image/jpeg';
        pos = 4;
    } else {
        const e = b.indexOf(0, 1);
        if (e < 0) return null;
        mime = String.fromCharCode(...b.subarray(1, e)).toLowerCase();
        pos = e + 1;
    }
    const type = b[pos++];
    const [, next] = findEnd(enc, b, pos);
    const data = b.subarray(next);
    if (data.length < 8) return null;
    // 文件头认出来的类型比声明可靠（有的文件 MIME 写成 "image/jpg" 或 "-->"）
    const sniff = data[0] === 0x89 && data[1] === 0x50 ? 'image/png' : data[0] === 0xff && data[1] === 0xd8 ? 'image/jpeg' : null;
    if (!sniff && !/^image\//.test(mime)) return null;
    return { mime: sniff ?? (mime === 'image/jpg' ? 'image/jpeg' : mime), data: data.slice(), type };
}

/**
 * 解析 ID3v2（v2.2 / v2.3 / v2.4）标签。输入是文件开头的字节（至少 id3TagLength 那么多）。
 * 永不抛错：不是 ID3、头不对、帧越界、编码错乱，都只是读不到——字段保持 null。
 * @param {Uint8Array} bytes
 * @returns {{title: string|null, artist: string|null, album: string|null, lyrics: string|null, cover: {mime: string, data: Uint8Array}|null}}
 */
export function parseID3v2(bytes) {
    const out = { title: null, artist: null, album: null, lyrics: null, cover: null };
    try {
        if (!(bytes instanceof Uint8Array) || !id3TagLength(bytes)) return out;
        const ver = bytes[3];
        const flags = bytes[5];
        const total = Math.min(bytes.length, 10 + syncsafe(bytes, 6));
        let body = bytes.subarray(10, total);
        if (flags & 0x80 && ver < 4) body = unsync(body);          // v2.2 / 2.3 的 unsync 作用在整个标签上；v2.4 是每帧自己标
        let pos = 0;
        if (flags & 0x40 && ver >= 3 && body.length >= 6) {        // 扩展头：v2.3 的大小不含自己的 4 字节，v2.4 是 syncsafe 且含自己
            const sz = ver === 4 ? syncsafe(body, 0) : be32(body, 0) + 4;
            pos = sz > 0 && sz < body.length ? sz : 0;
        }
        const idLen = ver === 2 ? 3 : 4;
        const hdr = ver === 2 ? 6 : 10;
        let coverRank = -1;
        while (pos + hdr <= body.length) {
            if (body[pos] === 0) break;                              // 补白：后面都是 0
            const id = String.fromCharCode(...body.subarray(pos, pos + idLen));
            if (!/^[A-Z0-9]+$/.test(id)) break;
            const size = ver === 2 ? be24(body, pos + 3) : ver === 4 ? syncsafe(body, pos + 4) : be32(body, pos + 4);
            const fl = ver >= 3 ? (body[pos + 8] << 8) | body[pos + 9] : 0;
            const start = pos + hdr;
            const end = start + size;
            if (size < 0 || end > body.length) break;                // 越界：标签坏了，到此为止
            pos = end;
            let data = body.subarray(start, end);
            // 加密 / 压缩的帧读不了，跳过（v2.3：0x0080 压缩 0x0040 加密；v2.4：0x0008 压缩 0x0004 加密）
            if (ver === 3 && fl & 0x00c0) continue;
            if (ver === 4) {
                if (fl & 0x000c) continue;
                if (fl & 0x0001) data = data.subarray(4);            // data length indicator：前面多 4 字节原始长度，不要
                if (fl & 0x0002) data = unsync(data);
            }
            const key = ver === 2 ? { TT2: 'TIT2', TP1: 'TPE1', TAL: 'TALB', ULT: 'USLT', PIC: 'APIC' }[id] : id;
            if (key === 'TIT2' && out.title == null) out.title = textFrame(data);
            else if (key === 'TPE1' && out.artist == null) out.artist = textFrame(data);
            else if (key === 'TALB' && out.album == null) out.album = textFrame(data);
            else if (key === 'USLT' && out.lyrics == null) out.lyrics = usltFrame(data);
            else if (key === 'APIC') {
                const pic = apicFrame(data, ver === 2);
                // 优先「封面（3）」，其次第一张
                const rank = pic ? (pic.type === 3 ? 2 : 1) : -1;
                if (pic && rank > coverRank) { out.cover = { mime: pic.mime, data: pic.data }; coverRank = rank; }
            }
        }
    } catch { /* 不抛：标签坏了就当没有 */ }
    return out;
}

// ───────────────────────────── 文件名 ─────────────────────────────

/**
 * 文件名 → 歌名 / 歌手。「歌手 - 歌名」拆开（第一个 " - "，也认 –、—）；开头的曲目号（"01 - "、"03. "）去掉；
 * 拆不出来就整个当歌名。下划线不动（可能是名字的一部分）。
 */
export function splitFileName(fileName) {
    let base = baseOf(fileName).trim();
    base = base.replace(/^\d{1,3}\s*[.\-]\s+(?=\S)/, '');
    const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(base);
    if (m) return { artist: m[1].trim(), title: m[2].trim() };
    return { artist: '', title: base || String(fileName ?? '').trim() || '未命名' };
}

// ───────────────────────────── LRC ─────────────────────────────

/**
 * 解析歌词文本。
 *   带时间戳的行：[mm:ss.xx] / [mm:ss] / [mm:ss:xx] / [m:ss.xxx]，一行可以有多个时间戳（副歌重复），时间戳后面的文字就是这一句。
 *   头信息 [ti:] [ar:] [al:] [by:] [offset:±毫秒]：offset 为正表示歌词要提前（照常见播放器：实际时间 = 写的时间 - offset）。
 *   逐字时间 <mm:ss.xx> 去掉，只留整句。
 *   整份没有任何时间戳 = 纯文本歌词（timed = false，只显示、不滚动）。有时间戳时，没时间戳的行忽略（多半是作者署名之类的杂项）。
 * @returns {{timed: boolean, lines: Array<{t: number, text: string}>, plain: string[], meta: Record<string,string>}}
 *   lines 按时间升序（同时间保持原顺序）；plain 是纯文本时的行（timed 时是各句的文字，方便统一显示）。
 */
export function parseLrc(text) {
    const lines = [];
    const raw = [];
    const meta = {};
    let offset = 0;
    const src = String(text ?? '').replace(/^\uFEFF/, '').slice(0, LYRIC_MAX_CHARS);
    for (const row of src.split(/\r\n|\r|\n/)) {
        let rest = row.trim();
        const stamps = [];
        let m;
        // 一行开头连续的 [..] 标签：时间戳或头信息
        while ((m = /^\[([^\]]*)\]/.exec(rest))) {
            const inner = m[1].trim();
            const t = /^(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?$/.exec(inner);   // 分:秒、分:秒.小数、分:秒:小数（最后一种也有人这么写）
            if (t) {
                stamps.push(Number(t[1]) * 60 + Number(t[2]) + (t[3] != null ? Number('0.' + t[3]) : 0));
            } else {
                const k = /^([A-Za-z]+)\s*:(.*)$/.exec(inner);
                if (!k) break;                                   // 不认识的 [..]：当歌词正文
                const key = k[1].toLowerCase();
                const val = k[2].trim();
                if (key === 'offset') { const n = Number(val); if (Number.isFinite(n)) offset = n; }
                else if (['ti', 'ar', 'al', 'by', 'au', 'length'].includes(key)) meta[key] = val;
                else break;
            }
            rest = rest.slice(m[0].length).trimStart();
        }
        const body = rest.replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
        if (stamps.length) for (const s of stamps) lines.push({ t: s, text: body });
        else if (!/^\[[A-Za-z]+\s*:/.test(row.trim())) raw.push(row.trim());
    }
    if (!lines.length) {
        // 纯文本：去掉首尾空行，连续空行压成一个
        const plain = [];
        for (const r of raw) if (r || (plain.length && plain.at(-1))) plain.push(r);
        while (plain.length && !plain.at(-1)) plain.pop();
        return { timed: false, lines: [], plain, meta };
    }
    const shift = offset / 1000;
    const out = lines.map((l, i) => ({ t: Math.max(0, l.t - shift), text: l.text, i }))
        .sort((a, b) => a.t - b.t || a.i - b.i)
        .map(({ t, text }) => ({ t, text }));
    return { timed: true, lines: out, plain: out.map(l => l.text), meta };
}

/**
 * 现在（秒）唱到第几句：最后一个 t ≤ 现在的下标；还没到第一句 = -1。lines 必须按 t 升序（parseLrc 保证）。二分查找，进度每秒来几次也不费事。
 */
export function currentLine(lines, now) {
    if (!lines?.length || !(now >= 0)) return -1;
    let lo = 0, hi = lines.length - 1, ans = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid].t <= now + 1e-6) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
}

/** 歌词种类：0 没有，1 纯文本，2 带时间戳 */
export function lyricKind(text) {
    if (!text || !String(text).trim()) return 0;
    const p = parseLrc(text);
    if (p.timed) return 2;
    return p.plain.some(Boolean) ? 1 : 0;
}

// ───────────────────────────── 播放顺序 ─────────────────────────────

/** 播放模式：seq 顺序（放到最后停）、one 单曲循环、shuffle 随机 */
export const PLAY_MODES = ['seq', 'one', 'shuffle'];

/**
 * 这一轮的播放顺序（id 数组）。seq / one：照歌单的顺序；shuffle：洗牌（Fisher–Yates），当前这首放第一个——
 * 所以「一轮之内不重复」，且切到随机模式不会把正在放的这首换掉。rand 默认 Math.random，测试里可以传固定的。
 */
export function makeOrder(ids, mode, curId, rand = Math.random) {
    const list = [...ids];
    if (mode !== 'shuffle') return list;
    for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
    }
    const at = list.indexOf(curId);
    if (at > 0) { list.splice(at, 1); list.unshift(curId); }
    return list;
}

/**
 * 下一首 / 上一首是哪首（返回 id；null = 不再播）。
 *   auto = true 是「这首自然放完了」：单曲循环 → 还是这首；顺序模式放到最后一首 → null（停）；随机模式一轮放完 → 回到开头（调用方可以重新洗牌）。
 *   auto = false 是用户按了上一首 / 下一首：到头了就绕回另一头（用户明确要切歌，不该没反应）。
 * dir：+1 下一首，-1 上一首。当前这首不在顺序里（比如从别的歌单切过来）= 从头开始。
 */
export function stepTrack(order, curId, dir, { mode = 'seq', auto = false } = {}) {
    if (!order.length) return null;
    if (auto && mode === 'one') return order.includes(curId) ? curId : order[0];
    const at = order.indexOf(curId);
    if (at < 0) return order[dir < 0 ? order.length - 1 : 0];
    const n = at + dir;
    if (n >= 0 && n < order.length) return order[n];
    if (auto && mode === 'seq') return null;
    return order[(n + order.length) % order.length];
}

// ───────────────────────────── 存储里读出来的东西：容错 ─────────────────────────────

/** 内置默认歌单的 id 和名字：歌曲不独立于歌单存在，每首歌至少在一个歌单里，没有别的归处的歌就在这里。不能删、不能改名 */
export const DEFAULT_LIST_ID = 'default';
export const DEFAULT_LIST_NAME = 'default';

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v, d = 0) => (Number.isFinite(v) && v >= 0 ? v : d);

/**
 * 曲库索引（存储键 musicindex）读入时的整理：坏条目丢掉、字段补默认值、歌单里指向不存在的歌的 id 去掉、重复 id 去掉。永不抛错。
 * 默认歌单（DEFAULT_LIST_ID）永远在、排第一、名字固定；凡是不在任何歌单里的歌（旧数据里「全部歌曲」才看得到的）自动归进它（幂等：整理两遍结果一样）。
 * 内存里的结果总带着默认歌单，但存储里只有真的写过索引（加歌 / 建歌单……）才会有这条键，没用过 Music 的人仍然一个键都不多。
 * @returns {{version: 1, tracks: Array<{id: string, title: string, artist: string, album: string, dur: number, bytes: number, type: string, cover: boolean, lyric: 0|1|2, addedAt: number}>, lists: Array<{id: string, name: string, ids: string[]}>}}
 */
export function normalizeMusicIndex(raw) {
    const out = { version: 1, tracks: [], lists: [] };
    if (!raw || typeof raw !== 'object') raw = {};
    const seen = new Set();
    for (const t of Array.isArray(raw.tracks) ? raw.tracks : []) {
        if (!t || typeof t !== 'object' || typeof t.id !== 'string' || !t.id || t.id.length > 64 || seen.has(t.id)) continue;
        seen.add(t.id);
        out.tracks.push({
            id: t.id, title: str(t.title, 200) || '未命名', artist: str(t.artist, 200), album: str(t.album, 200),
            dur: num(t.dur), bytes: num(t.bytes), type: str(t.type, 80), cover: t.cover === true,
            lyric: t.lyric === 1 || t.lyric === 2 ? t.lyric : 0, addedAt: num(t.addedAt),
        });
    }
    const listIds = new Set();
    let def = null;
    for (const l of Array.isArray(raw.lists) ? raw.lists : []) {
        if (!l || typeof l !== 'object' || typeof l.id !== 'string' || !l.id || listIds.has(l.id)) continue;
        listIds.add(l.id);
        const ids = [];
        for (const id of Array.isArray(l.ids) ? l.ids : []) if (typeof id === 'string' && seen.has(id) && !ids.includes(id)) ids.push(id);
        if (l.id === DEFAULT_LIST_ID) def = { id: l.id, name: DEFAULT_LIST_NAME, ids };
        else out.lists.push({ id: l.id, name: str(l.name, 60).trim() || '未命名歌单', ids });
    }
    def ??= { id: DEFAULT_LIST_ID, name: DEFAULT_LIST_NAME, ids: [] };
    out.lists.unshift(def);
    const inSome = new Set(out.lists.flatMap(l => l.ids));
    for (const t of out.tracks) if (!inSome.has(t.id)) def.ids.push(t.id);
    return out;
}

/**
 * 上次播放的状态（存储键 musicstate）读入时的整理：{trackId, listId, pos, mode}（旧版本存过的 volume 忽略，音量调节已去掉）。
 * 不存在 / 坏了 = 空对象（什么都不记得）。trackId 对不上曲库时调用方自己丢掉。
 */
export function normalizeMusicState(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    if (typeof raw.trackId === 'string' && raw.trackId) out.trackId = raw.trackId.slice(0, 64);
    if (typeof raw.listId === 'string' && raw.listId) out.listId = raw.listId.slice(0, 64);
    if (Number.isFinite(raw.pos) && raw.pos >= 0) out.pos = raw.pos;
    if (PLAY_MODES.includes(raw.mode)) out.mode = raw.mode;
    return out;
}
