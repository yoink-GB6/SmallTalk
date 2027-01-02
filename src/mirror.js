// 镜像文件夹（2026-12-08，types.js「镜像文件夹」）的纯逻辑：哪些存储键进镜像、每个键拆成哪几个文件、文件名（安全、稳定、撞名加序号）、
// 内容指纹、清单的形状、「已删除」的路径、每日整包该不该写、恢复时把散文件拼回存储键值。
// 不碰 DOM / IndexedDB / 文件系统，Node 里可测（test/mirror.test.mjs）。写文件、对账、权限、界面在 src/ui/mirror.js。
//
// 为什么 JSON 文件是「信封」{format, v, key, part?, order?, data}：恢复时不靠清单（清单可能比文件旧：写了文件、还没来得及写清单就关了页面），
// 扫一遍目录、认信封就知道每个文件是哪个存储键的；二进制文件（图片、音频、封面、歌词）的存储键从文件名里的 id 读出来。
// data 是存储里的值去掉「当前选择 / 本机状态」后的原样（不另造格式）：恢复时拼回键值表，再交给现成的 buildBackup → importBackupFile。
//
// 为什么没用酒馆格式（.png 卡 / .jsonl 聊天）当恢复依据：酒馆的 .jsonl 装不下划线（serializeChatFile 不写）、卡记录里的开关 / 停在哪个存档也没处放，
// 拿它恢复会丢东西、还会让判重认不出同一个存档（多出重复的）。要给酒馆用，手机 Settings 里「导出成酒馆目录 zip」照旧能用。

import { pad2 } from './util-small.js';
import { globalForBackup } from './backup.js';
import { sanitizePreset, isSensitivePresetField } from './preset-sanitize.js';
import { safeFileName } from './card-export.js';
import { fnv1a } from './backup-remind.js';
import { cleanBackupEndpoints, BACKUP_FORMAT, BACKUP_VERSION } from './backup.js';
import { cleanBackupImgSearch, sameShape } from './phone-imgsearch.js';
import { normalizeCardBg } from './cardbg.js';
import { ALTER_LETTERS_KEY, ALTER_VIDEO_PREFIX, videoExt } from './alter-letter.js';   // Alter 的信和视频（2027-01-02）
import { ALTER_NAME } from './alter-data.js';
import { isAlterChat } from './phone-kind.js';
import { PREDRAFT_KEY, packPreDraft, unpackPreDraft } from './prepreset.js';   // Prepreset 暂存的草稿（2026-12-30）：不进整体备份、只进镜像的唯一一种

export const MIRROR_FORMAT = 'smalltalk-mirror';
export const ITEM_FORMAT = 'smalltalk-mirror-item';
export const MIRROR_VERSION = 1;
export const MANIFEST_NAME = '.smalltalk-mirror.json';
export const README_NAME = '镜像说明.txt';
/** 空文件：安卓的媒体扫描看到它就跳过这个目录和所有子目录（不然镜像里的图片会全进相册）。不是数据，不进清单 */
export const NOMEDIA_NAME = '.nomedia';
export const TRASH_DIR = '已删除';
export const BUNDLE_DIR = '整体备份';
export const BUNDLE_NAME = 'Juttu 整体备份.json.gz';
export const BUNDLE_NAME_PLAIN = 'Juttu 整体备份.json';   // 浏览器不支持压缩时
/** 改名前（应用叫 SmallTalk 时）写下的每日整包：只在恢复时作为退路去找，从不写、从不删 */
export const LEGACY_BUNDLE_NAMES = ['SmallTalk 整体备份.json.gz', 'SmallTalk 整体备份.json'];
/** 默认的时长（测试里可以调小，见 ui/mirror.js 的测试钩子） */
export const QUIET_MS = 8000;
export const MAX_WAIT_MS = 60000;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** 名字截到多少个字（路径太长 Windows 会写不进去） */
const NAME_CHARS = 60;
/** 名字截到多少字节（UTF-8）：safeRel 要求单段 ≤ 200 字节，给扩展名、「 (n)」和保留名前面的下划线留余量。
 *  只按字数截不够：60 个 emoji / 生僻字（每个 4 字节）就有 240 字节，加上扩展名过不了 safeRel，以前这样的条目会被悄悄跳过 */
const NAME_BYTES = 180;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// ───────────────────────────── 哪些键进镜像 ─────────────────────────────

/**
 * 存储键 → 它在镜像里的种类；不进镜像 = null。和整体备份的白名单一致（ui/backup.js isBackupKey + 音乐 / 书 + 两种接口列表），只多一种 predraft（Prepreset 暂存的草稿，用户定的：不进整体备份、进镜像）。
 * 不进的：meta、writer、index:*、phoneindex、musicstate、ideasCache（已删除的 Ideas 留下的）、state / state.v1.bak*（data-inventory.js 里 backup: 'no' 的）。
 * 'endpoints'（网页版接口，含 key）和 'imgsearch'（图片搜索接口，含 key）不按存储里的值写：ui/mirror.js 换成去掉 key 的导出列表。
 * @param {string} key
 */
export function mirrorKind(key) {
    if (typeof key !== 'string') return null;
    if (key === 'global') return 'global';
    if (key === 'phone') return 'phone';
    if (key === 'phonemoments') return 'phonemoments';
    if (key === 'phonecal') return 'phonecal';
    if (key === 'endpoints') return 'endpoints';
    if (key === 'imgsearch') return 'imgsearch';
    if (key === 'vault') return 'vault';   // 加密的 key：变了要叫醒镜像，但【不进任何散文件】（itemsForKey 给空列表），只由 ui/mirror.js writeVaultFile 写进 KEYS_NAME
    if (key === 'musicindex') return 'musicindex';
    if (key === 'bookindex') return 'bookindex';
    if (key === 'petfood') return 'petfood';   // 桌宠「吃什么」的候选菜（2026-12-21 第四步）
    if (key === PREDRAFT_KEY) return 'predraft';
    if (key === ALTER_LETTERS_KEY) return 'alterletters';   // Alter 没到的信（2027-01-02）
    for (const p of ['altervid', 'card', 'cardvars', 'cardbg', 'chat', 'preset', 'phonechat', 'phoneimg', 'music', 'musicart', 'musiclrc', 'book', 'bookmeta', 'bookcmt', 'theme', 'pet', 'pettalk']) {
        if (key.startsWith(p + ':') && key.length > p.length + 1) return p;
    }
    return null;
}

/**
 * data-inventory.js 里每一种「进整体备份」的数据在镜像里的去处（给人看 + 测试守住「进备份的都有去处」：
 * test/mirror.test.mjs 遍历 GLOBAL_FIELDS / STORE_KEYS 里 backup = 'yes' 的条目，这里必须有同名的一项）。
 */
export const MIRROR_PLACES = Object.freeze({
    // GLOBAL_FIELDS（global 去掉当前选择后拆开写）
    preset: '其它/全局设置和变量.json（旧版本 global 里的预设本体，sanitizePreset 过）',
    presetName: '其它/全局设置和变量.json',
    books: '世界书/<书名>.json（一本一个）',
    globalRegex: '全局正则/全局正则.json',
    persona: '人设/人设.json',
    personas: '人设/人设.json',
    notes: '其它/便签.json',
    globalVariables: '其它/全局设置和变量.json',
    wi: '其它/全局设置和变量.json',
    memory: '其它/全局设置和变量.json（去掉 modelRef 等当前选择）',
    contextLimit: '其它/全局设置和变量.json',
    // STORE_KEYS
    card: '角色卡/<卡名>.json + 角色卡/头像/<卡 id>.<扩展名>',
    cardvars: '角色卡/<卡名>（变量）.json',
    cardbg: '角色卡/<卡名>（背景）.json（整条记录：图是 data URL，连同清晰度和明暗）',
    chat: '聊天记录/<卡名>/<存档名>.json',
    endpoints: '其它/接口列表（不含 key）.json',
    imgSearch: '其它/图片搜索接口（不含 key）.json',
    vault: '接口和key（加密）.json（密文原样；只有这一个文件，不进清单，开着「一起备份」才写）',
    serverConfig: '其它/接口列表（不含 key）.json',
    phone: '手机/手机设置.json + 手机/聊天预设/<名字>.json',
    phoneWallpaper: '手机/手机设置.json（wallpaper 里的图 id）+ 图片/',
    phoneProfile: '手机/手机设置.json（profile）+ 图片/',
    phoneChat: '手机/手机设置.json（rules / defaultPresetId / groupDefaultPresetId）',
    phoneBookPresets: '手机/手机设置.json（bookPresets；不另拆文件：旧版本读镜像时把不认识的「手机」部分当成整份手机设置，拆了会读坏）',
    phonechat: '手机/会话/<会话名>.json',
    phoneGroup: '手机/会话/<群名>.json',
    phoneMemory: '手机/会话/<会话名>.json（会话上的 mem、消息上的 bookCtx，跟着会话整份写）',
    phoneimg: '图片/<图 id>_<宽>x<高>.<扩展名>',
    phonemoments: '手机/朋友圈.json',
    phonecal: '手机/日历.json',
    bookindex: '书/书架.json',
    book: '书/正文/<书 id>.json',
    bookmeta: '书/划线/<书 id>.json',
    bookcmt: '书/书评/<书 id>.json（角色写的段评和总书评）',
    sessionBookNotes: '手机/会话/<会话名>.json（会话上的 bookNotes，跟着会话整份写）',
    music: '音乐/<歌 id>.<扩展名>',
    musicindex: '音乐/曲库.json',
    musicart: '音乐/封面/<歌 id>.<扩展名>',
    musiclrc: '音乐/歌词/<歌 id>.lrc',
    theme: '主题/<主题名>.json（整条记录：样式 + 内嵌的图）',
    pet: '桌宠/<桌宠名>.json（整条记录：格子画或图片包（图是 data URL，在记录里）；自带的狐狸不写）',
    pettalk: '桌宠/语录/<桌宠 id>.json（语录和绑定的卡，含自带狐狸的 fox）',
    petfood: '桌宠/吃什么.json（「吃什么」的候选菜；没改过 = 没有这个文件）',
    alter: '手机/手机设置.json（alter：条目、素材字数、图标出现过没有）',
    alterSession: '手机/会话/Alter.json（就是一个会话；到了的信在消息上）',
    alterletters: '手机/在路上的信.json（信里的图在 图片/、视频在 视频/）',
    altervid: '视频/<视频 id>.<扩展名>',
    preDraft: 'Prepreset/暂存.json（暂存的草稿；没有暂存 = 没有这个文件。不进整体备份，只在这里）',
});

// ───────────────────────────── 文件名 ─────────────────────────────

/** 一段名字 → 安全的文件名（不带扩展名）：截到 60 个字且 ≤ 180 字节（按字符截，不切半个字）、NFC、过 safeFileName（去非法字符、首尾点和空格、保留名加下划线） */
export function safeStem(name, fallback = '未命名') {
    const s = String(name ?? '').normalize('NFC');
    let out = '', bytes = 0, n = 0;
    for (const ch of s) {   // for...of 按码点走：emoji 的代理对不会被拆开
        const b = utf8Len(ch);
        if (n >= NAME_CHARS || bytes + b > NAME_BYTES) break;
        out += ch; bytes += b; n++;
    }
    return safeFileName(out, '', fallback);
}
const utf8Len = ch => { const c = ch.codePointAt(0); return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; };

/** id 能不能直接放进文件名（我们生成的 id 是 uuid；别的形状的 id 换成摘要，免得路径里出现奇怪的字符） */
export const safeId = id => (typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : `id-${fnv1a(String(id))}`);

/**
 * 理想路径不安全时的退路（safeStem 已经按字节截了，正常走不到这里；万一还是过不了 safeRel，也不能悄悄跳过这个条目）：
 * 文件名主体换成条目 id 的摘要，目录和扩展名不变。目录本身不安全（不该发生）就放进「其它/」。
 * @param {string} want
 * @param {string} id   条目 id
 */
export function fallbackWant(want, id) {
    const slash = want.lastIndexOf('/');
    const dir = slash >= 0 ? want.slice(0, slash) : '';
    const file = want.slice(slash + 1);
    const dot = file.lastIndexOf('.');
    const ext = dot > 0 && /^\.[A-Za-z0-9]{1,8}$/.test(file.slice(dot)) ? file.slice(dot) : '';
    const name = `id-${fnv1a(String(id))}${ext}`;
    const p = dir ? `${dir}/${name}` : name;
    return safeRel(p) && !isReservedPath(p) ? p : `其它/${name}`;
}

/** 相对路径的每一段都安全：不空、不是 . / ..、没有 \ / : * ? " < > | 和控制字符、不以点或空格结尾、单段 ≤ 200 字节。不安全返回 false */
export function safeRel(path) {
    if (typeof path !== 'string' || !path || path.length > 1000) return false;
    const enc = new TextEncoder();
    return path.split('/').every(seg => seg && seg !== '.' && seg !== '..' && !/[\\:*?"<>|\x00-\x1f]/.test(seg) && !/[ .]$/.test(seg) && enc.encode(seg).length <= 200);
}

/** 在扩展名前加「 (n)」：角色卡/A.json → 角色卡/A (2).json；聊天记录/A/B.json → 聊天记录/A/B (2).json */
export function withSuffix(path, n) {
    const slash = path.lastIndexOf('/');
    const dir = path.slice(0, slash + 1), file = path.slice(slash + 1);
    const dot = file.lastIndexOf('.');
    return dot > 0 ? `${dir}${file.slice(0, dot)} (${n})${file.slice(dot)}` : `${dir}${file} (${n})`;
}

/** 路径的文件名去掉扩展名（角色卡/A (2).json → A (2)） */
export const stemOf = path => { const f = path.slice(path.lastIndexOf('/') + 1); const d = f.lastIndexOf('.'); return d > 0 ? f.slice(0, d) : f; };

/** 比较路径时用的样子：Windows / macOS 默认不分大小写 */
export const pathKey = p => p.normalize('NFC').toLowerCase();

/**
 * 给一个条目定路径（稳定）：清单里它原来的理想路径（want）没变 → 照用原来的路径；变了（改名）或是新的 → 从理想路径起找一个没被别的条目占的（不分大小写），
 * 占了就加「 (2)」「 (3)」……。taken：路径（pathKey）→ 条目 id，调用方维护（定好后要更新）。
 * @param {string} id
 * @param {string} want
 * @param {Record<string, {path: string, want: string}>} items   清单里的条目
 * @param {Map<string, string>} taken
 */
export function assignPath(id, want, items, taken) {
    const cur = items[id];
    if (cur && cur.want === want && taken.get(pathKey(cur.path)) === id) return cur.path;
    let p = want, n = 2;
    while (taken.has(pathKey(p)) && taken.get(pathKey(p)) !== id) p = withSuffix(want, n++);
    return p;
}

// ───────────────────────────── 指纹 ─────────────────────────────

/** 文字的指纹：长度 + FNV-1a（整段） */
export const textFp = s => `t${s.length}:${fnv1a(s)}`;
/** 大字符串（data URL）的指纹：长度 + 均匀抽 64 段（每段 256 个字符）的摘要——图换了长度或内容几乎一定变，又不用整段算 */
export function sampleFp(s) {
    const n = s.length, parts = [];
    if (n <= 64 * 256) parts.push(s);
    else for (let i = 0; i < 64; i++) { const at = Math.floor((n - 256) * i / 63); parts.push(s.slice(at, at + 256)); }
    return `s${n}:${fnv1a(parts.join(''))}`;
}
/** Blob 的指纹：大小 + 类型（同一个键的音频 / 封面写进去之后不会改，换了就是新的键） */
export const blobFp = b => `b${b?.size ?? 0}:${b?.type ?? ''}`;

// ───────────────────────────── data URL / 扩展名 ─────────────────────────────

const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/bmp': 'bmp' };
const EXT_TYPE = Object.fromEntries(Object.entries(IMAGE_EXT).map(([t, e]) => [e, t]));
const AUDIO_EXT = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg',
    'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/webm': 'weba' };
/** data URL 的 MIME 类型（不是 base64 的 data URL 返回 null：只认 data:<type>;base64,） */
export function dataUrlType(s) {
    const m = typeof s === 'string' ? /^data:([\w.+/-]{1,80});base64,/i.exec(s) : null;
    return m ? m[1].toLowerCase() : null;
}
export const imageExtOf = type => IMAGE_EXT[String(type ?? '').toLowerCase()] ?? 'bin';
export const imageTypeOfExt = ext => EXT_TYPE[String(ext ?? '').toLowerCase()] ?? 'application/octet-stream';
export const audioExtOf = type => AUDIO_EXT[String(type ?? '').toLowerCase().split(';')[0].trim()] ?? 'bin';

// ───────────────────────────── 一个键 → 几个文件 ─────────────────────────────

/**
 * @typedef {Object} MirrorItem
 * @property {string} id        条目 id（= 存储键，一个键拆成几个文件时加 #部分）
 * @property {string} key       存储键（endpoints / imgsearch 是假的键）
 * @property {string} want      理想路径（按现在的名字算；真正的路径由 assignPath 定）
 * @property {'json'|'text'|'dataurl'|'blob'} type
 * @property {string|Blob} body JSON / 文字是要写的字符串；dataurl 是 data URL；blob 是 Blob
 * @property {string} fp
 * @property {string} [card]    这个文件的路径跟着哪张卡的名字（卡改名时要重算的那些：存档、变量）
 */

const envelope = (key, data, extra = {}) => JSON.stringify({ format: ITEM_FORMAT, v: MIRROR_VERSION, key, ...extra, data }, null, 1);
const jsonItem = (id, key, want, data, extra) => { const body = envelope(key, data, extra); return { id, key, want, type: 'json', body, fp: textFp(body) }; };

/** 'chat:<卡 id>:<存档 id>' → 卡 id（按记录里的 id 切，同 backup.js buildBackup） */
export function chatCardId(key, value) {
    if (!isObj(value) || typeof value.id !== 'string') return null;
    const cardId = key.slice(5, key.length - value.id.length - 1);
    return cardId && `chat:${cardId}:${value.id}` === key ? cardId : null;
}

/** 'phone' 记录里不进镜像的部分（当前选择 / 本机状态，data-inventory.js phoneSelection / phoneAuto / phoneAutoUsage / phoneMemorySettings（2026-12-20，含 bookCtxLen）） */
const PHONE_DROP = ['presets', 'modelRef', 'lastPresetId', 'auto', 'autoUsage', 'memory', 'bookCtxLen', 'bookModelRef', 'bookBatch', 'bookPresetId'];

/**
 * 一个存储键的值 → 它在镜像里的文件（值是 undefined / 不认识 = 没有文件：原来有的会被挪进「已删除」）。
 * @param {string} key
 * @param {any} value
 * @param {{cardStem: (cardId: string) => string|null, cardName: (cardId: string) => string|null}} ctx
 *        cardStem：这张卡在镜像里的文件名主体（存档的文件夹名、变量文件名跟着它）；cardName：卡名（会话起名用）
 * @returns {MirrorItem[]}
 */
export function itemsForKey(key, value, ctx) {
    const kind = mirrorKind(key);
    if (!kind || value === undefined || value === null) return [];
    const stemOfCard = cid => ctx.cardStem(cid) ?? `未知角色卡（${String(cid).slice(0, 8)}）`;
    switch (kind) {
        case 'card': {
            if (!isObj(value) || `card:${value.id}` !== key) return [];
            const cid = value.id;
            const { avatar, ...rec } = value;
            const out = [];
            const type = dataUrlType(avatar);
            if (type) {
                out.push({ id: `${key}#avatar`, key, want: `角色卡/头像/${safeId(cid)}.${imageExtOf(type)}`, type: 'dataurl', body: avatar, fp: sampleFp(avatar) });
                out.unshift(jsonItem(key, key, `角色卡/${safeStem(value.card?.name, '未命名角色卡')}.json`, rec, { avatarFile: true }));
            } else {
                out.unshift(jsonItem(key, key, `角色卡/${safeStem(value.card?.name, '未命名角色卡')}.json`, { ...rec, ...(avatar !== undefined ? { avatar } : {}) }));
            }
            return out;
        }
        case 'cardvars': {
            const cid = key.slice('cardvars:'.length);
            return [{ ...jsonItem(key, key, `角色卡/${stemOfCard(cid)}（变量）.json`, value), card: cid }];
        }
        case 'cardbg': {
            // RP 聊天页按角色卡的背景图（cardbg.js）：坏记录不写；恢复时原样放回键，buildBackup 挂到卡那一项上
            const cid = key.slice('cardbg:'.length), bg = normalizeCardBg(value);
            // 后缀别再加长：卡名最多占 180 字节，单段文件名上限 200（safeRel）
            return bg ? [{ ...jsonItem(key, key, `角色卡/${stemOfCard(cid)}（背景）.json`, bg), card: cid }] : [];
        }
        case 'chat': {
            const cid = chatCardId(key, value);
            if (!cid) return [];
            return [{ ...jsonItem(key, key, `聊天记录/${stemOfCard(cid)}/${safeStem(value.name, '未命名存档')}.json`, value), card: cid }];
        }
        case 'preset': {
            if (!isObj(value) || `preset:${value.id}` !== key || !isObj(value.preset)) return [];
            const s = sanitizePreset(value.preset);
            return [jsonItem(key, key, `预设/${safeStem(value.name, '未命名预设')}.json`, s.removed.length ? { ...value, preset: s.preset } : value)];
        }
        case 'global': {
            const g = globalForBackup(value);
            if (!g) return [];
            const out = [];
            // ideasMine（已删除的 Ideas 的私人条目，2026-12-22）：globalForBackup 已按 SELECTION_KEYS 去掉，不再写「其它/Ideas 私人条目.json」；
            // 以前写过的那个文件按通常的规矩在下次写 global 时挪进「已删除」
            const { books, personas, persona, globalRegex, notes, ...rest } = g;
            if (Array.isArray(books)) {
                const seen = new Map();
                books.forEach((b, i) => {
                    const name = typeof b?.name === 'string' ? b.name : '';
                    const n = (seen.get(name) ?? 0) + 1;
                    seen.set(name, n);
                    out.push(jsonItem(`global#book:${name}#${n}`, key, `世界书/${safeStem(name, '未命名世界书')}.json`, b, { part: 'book', order: i }));
                });
            }
            if (persona !== undefined || personas !== undefined) out.push(jsonItem('global#personas', key, '人设/人设.json', { ...(persona !== undefined ? { persona } : {}), ...(personas !== undefined ? { personas } : {}) }, { part: 'personas' }));
            if (globalRegex !== undefined) out.push(jsonItem('global#regex', key, '全局正则/全局正则.json', globalRegex, { part: 'regex' }));
            if (notes !== undefined) out.push(jsonItem('global#notes', key, '其它/便签.json', notes, { part: 'notes' }));
            out.push(jsonItem('global#rest', key, '其它/全局设置和变量.json', rest, { part: 'rest' }));
            return out;
        }
        case 'phone': {
            if (!isObj(value)) return [];
            const rest = {};
            for (const [k, v] of Object.entries(value)) if (!PHONE_DROP.includes(k)) rest[k] = v;
            const out = [jsonItem('phone#rest', key, '手机/手机设置.json', rest, { part: 'rest' })];
            if (Array.isArray(value.presets)) {
                value.presets.forEach((p, i) => {
                    if (!isObj(p)) return;
                    out.push(jsonItem(`phone#preset:${typeof p.id === 'string' ? p.id : i}`, key, `手机/聊天预设/${safeStem(p.name, '未命名聊天预设')}.json`, p, { part: 'preset', order: i }));
                });
            }
            return out;
        }
        case 'phonechat': {
            if (!isObj(value) || `phonechat:${value.id}` !== key) return [];
            const { handledUntil: _h, ...s } = value;
            const cards = Array.isArray(value.cards) ? value.cards : [];
            const name = (typeof value.title === 'string' && value.title.trim()) || (typeof value.group?.name === 'string' && value.group.name.trim())
                || (isAlterChat(value) ? ALTER_NAME : cards.map(c => ctx.cardName(c) ?? '').filter(Boolean).join('、')) || `会话 ${String(value.id).slice(0, 8)}`;
            return [jsonItem(key, key, `手机/会话/${safeStem(name, '未命名会话')}.json`, s)];
        }
        case 'phonemoments':
            return isObj(value) && Array.isArray(value.posts) ? [jsonItem(key, key, '手机/朋友圈.json', { posts: value.posts })] : [];
        case 'phonecal':
            return isObj(value) ? [jsonItem(key, key, '手机/日历.json', value)] : [];
        case 'alterletters':
            return isObj(value) ? [jsonItem(key, key, '手机/在路上的信.json', value)] : [];
        case 'altervid':
            return value instanceof Blob ? [{ id: key, key, want: `视频/${safeId(key.slice(ALTER_VIDEO_PREFIX.length))}.${videoExt(value.type)}`, type: 'blob', body: value, fp: blobFp(value) }] : [];
        case 'phoneimg': {
            if (!isObj(value) || `phoneimg:${value.id}` !== key) return [];
            const type = dataUrlType(value.dataUrl);
            if (!type) return [];
            const size = Number.isInteger(value.w) && Number.isInteger(value.h) && value.w > 0 && value.h > 0 ? `_${value.w}x${value.h}` : '';
            return [{ id: key, key, want: `图片/${safeId(value.id)}${size}.${imageExtOf(type)}`, type: 'dataurl', body: value.dataUrl, fp: sampleFp(value.dataUrl) }];
        }
        case 'endpoints':
            return Array.isArray(value) ? [jsonItem(key, key, '其它/接口列表（不含 key）.json', cleanBackupEndpoints(value, { allowKeys: false }))] : [];
        case 'imgsearch':
            return Array.isArray(value) ? [jsonItem(key, key, '其它/图片搜索接口（不含 key）.json', cleanBackupImgSearch(value, { allowKeys: false }))] : [];
        case 'musicindex':
            return [jsonItem(key, key, '音乐/曲库.json', value)];
        case 'music': {
            if (!(value instanceof Blob)) return [];
            return [{ id: key, key, want: `音乐/${safeId(key.slice(6))}.${audioExtOf(value.type)}`, type: 'blob', body: value, fp: blobFp(value) }];
        }
        case 'musicart': {
            if (!(value instanceof Blob)) return [];
            return [{ id: key, key, want: `音乐/封面/${safeId(key.slice(9))}.${imageExtOf(value.type)}`, type: 'blob', body: value, fp: blobFp(value) }];
        }
        case 'musiclrc':
            return typeof value === 'string' ? [{ id: key, key, want: `音乐/歌词/${safeId(key.slice(9))}.lrc`, type: 'text', body: value, fp: textFp(value) }] : [];
        case 'bookindex':
            return [jsonItem(key, key, '书/书架.json', value)];
        case 'book':
            return [jsonItem(key, key, `书/正文/${safeId(key.slice(5))}.json`, value)];
        case 'bookmeta':
            return [jsonItem(key, key, `书/划线/${safeId(key.slice(9))}.json`, value)];
        case 'bookcmt':
            return [jsonItem(key, key, `书/书评/${safeId(key.slice(8))}.json`, value)];
        case 'theme':
            // 导入的主题（2026-12-17）：整条记录一个文件（图是 data URL，在记录里）；恢复时 assembleEntries 原样放回键，再按 id 取并集
            return isObj(value) && `theme:${value.id}` === key ? [jsonItem(key, key, `主题/${safeStem(value.name, '未命名主题')}.json`, value)] : [];
        case 'pet':
            // 导入的桌宠（2026-12-21）：整条记录一个文件；恢复时 assembleEntries 原样放回键，再按内容取并集（pet-store-format.js planPetImport）
            return isObj(value) && `pet:${value.id}` === key ? [jsonItem(key, key, `桌宠/${safeStem(value.name, '未命名桌宠')}.json`, value)] : [];
        case 'pettalk':
            // 桌宠语录（2026-12-21 第三步，pet-talk.js）：一只一个文件；恢复时原样放回键，buildBackup 收进 petTalk，再按桌宠 id 对照表并进本机的
            return isObj(value) && `pettalk:${value.id}` === key ? [jsonItem(key, key, `桌宠/语录/${safeId(value.id)}.json`, value)] : [];
        case 'petfood':
            // 「吃什么」的候选菜（2026-12-21 第四步，pet-food.js）：一个文件；恢复时原样放回键，buildBackup 收进 petFood，再和本机的取并集
            return isObj(value) ? [jsonItem(key, key, '桌宠/吃什么.json', value)] : [];
        case 'predraft': {
            // Prepreset 暂存的草稿：坏的当没有；连接信息在存的时候就去过，写之前再过一遍。恢复时 assembleEntries 单独交出来，不进备份对象
            const d = unpackPreDraft(value);
            return d ? [jsonItem(key, key, 'Prepreset/暂存.json', packPreDraft(d))] : [];
        }
        case 'vault':   // 没有散文件（见 mirrorKind）
        default:
            return [];
    }
}

// ───────────────────────────── 写之前的最后一道：不许出现 key ─────────────────────────────

const MIN_SECRET = 8;   // 同 backup.js exportSelfCheck：太短的 key 搜了只会误拦
/**
 * 要写的文字（JSON / 歌词）能不能写：里面出现了某个 key（原样或 JSON 转义后的形式）→ 'key-in-text'；
 * 接口列表 / 图片搜索接口的条目里还带着 apiKey 字段 → 'apikey-field'；预设本体顶层有酒馆连接信息字段 → 'preset-sensitive'。能写 → null。
 * @param {MirrorItem} item
 * @param {string[]} secrets
 */
export function itemLeak(item, secrets) {
    if (item.type !== 'json' && item.type !== 'text') return null;
    const text = item.body;
    for (const k of secrets) {
        if (typeof k !== 'string' || k.length < MIN_SECRET) continue;
        if (text.includes(k) || text.includes(JSON.stringify(k).slice(1, -1))) return 'key-in-text';
    }
    if (item.key === 'endpoints' || item.key === 'imgsearch') {
        try { const d = JSON.parse(text).data; if (Array.isArray(d) && d.some(e => isObj(e) && 'apiKey' in e)) return 'apikey-field'; } catch { return 'apikey-field'; }
    }
    if (item.key.startsWith('preset:') || item.key === PREDRAFT_KEY || item.id.startsWith('phone#preset:')) {
        try {
            const d = JSON.parse(text).data;
            const body = item.key.startsWith('preset:') ? d?.preset : item.key === PREDRAFT_KEY ? d?.draft?.rest : d;
            if (isObj(body) && Object.keys(body).some(isSensitivePresetField)) return 'preset-sensitive';
        } catch { return 'preset-sensitive'; }
    }
    return null;
}

// ───────────────────────────── 清单 ─────────────────────────────

/**
 * 读进来的清单 → 规范化（坏的 / 不是我们的 = 空清单；条目的路径不安全的丢掉）。
 * 卡的条目多一个 nm（卡名：会话文件起名用）。
 * @returns {{format: string, v: number, device: string, name: string, items: Record<string, {key: string, path: string, want: string, fp: string, at: number, card?: string, nm?: string}>, at: number}}
 */
export function normalizeManifest(raw, { device = '', name = '' } = {}) {
    const out = { format: MIRROR_FORMAT, v: MIRROR_VERSION, device: '', name: '', items: {}, at: 0 };
    if (!isObj(raw) || raw.format !== MIRROR_FORMAT) return { ...out, device, name };
    out.device = typeof raw.device === 'string' ? raw.device.slice(0, 80) : device;
    out.name = typeof raw.name === 'string' ? raw.name.slice(0, 200) : name;
    out.at = Number.isFinite(raw.at) ? raw.at : 0;
    if (isObj(raw.items)) {
        for (const [id, it] of Object.entries(raw.items)) {
            if (!isObj(it) || typeof it.key !== 'string' || !mirrorKind(it.key) || !safeRel(it.path) || isReservedPath(it.path)) continue;
            out.items[id] = { key: it.key, path: it.path, want: typeof it.want === 'string' ? it.want : it.path, fp: typeof it.fp === 'string' ? it.fp : '', at: Number.isFinite(it.at) ? it.at : 0,
                ...(typeof it.card === 'string' ? { card: it.card } : {}), ...(typeof it.nm === 'string' ? { nm: it.nm.slice(0, 200) } : {}) };
        }
    }
    return out;
}

/** 镜像自己管的、不会是某个条目的路径（清单、说明、加密的接口和 key、整体备份、已删除） */
export const isReservedPath = p => p === MANIFEST_NAME || p === README_NAME || p === NOMEDIA_NAME || p === KEYS_NAME || p.startsWith(TRASH_DIR + '/') || p.startsWith(BUNDLE_DIR + '/');

// ───────────────────────────── 加密的接口和 key（2026-12-11，只有网页版） ─────────────────────────────
//
// 镜像本身是明文、绝不含 key。设了密码之后，设备子文件夹根上多一个固定名字的文件 KEYS_NAME：一个加密备份容器（和「完整备份」加密时同一种格式，
// backup-crypto.js encryptBackupWithKey），里面是一份【只有接口的】普通备份对象（keysBackupObject）。
// 它是保留路径（isReservedPath）：不进清单、对账不碰它、恢复扫散文件时跳过；只由 ui/mirror.js 自己写 / 删。
// 恰好是一份合法的加密备份：就算拿到别处，「从备份恢复」选它、输密码也能恢复（只恢复接口）。

// 保险箱模式的设备（给 key 设了密码，2026-12-31）写的是另一种内容，靠 format 区分：外面不套加密容器（format 是普通备份的 'smalltalk-backup'），
// 里面是 vaultBackupObject——锁屏密码加密过的那份密文原样（vault）+ 公开列表 + 正在用的接口模型。同样可以直接拿去「从备份恢复」。

export const KEYS_NAME = '接口和key（加密）.json';

/**
 * 要加密进 KEYS_NAME 的那份备份对象：普通备份的形状（format / version / exportedAt / cards: []），只带
 * endpoints（带 key，endpointsForExport 的形状）、imgSearch（带 key）、selection（正在用的接口 + 模型，不含 key）。没有的不写。
 * 恢复时 parseBackup(明文, {fromEncrypted: true}) 原样校验它（只有从加密容器里出来的才保留 apiKey）。
 * @param {{endpoints?: Object[], imgSearch?: Object[], selection?: Object|null, now: Date}} o
 */
export function keysBackupObject({ endpoints = [], imgSearch = [], selection = null, now }) {
    return {
        format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt: now.toISOString(), cards: [],
        ...(endpoints.length ? { endpoints } : {}), ...(imgSearch.length ? { imgSearch } : {}), ...(selection ? { selection } : {}),
    };
}

/** 保险箱模式写进 KEYS_NAME 的那份：普通备份的形状，只带 vault / vaultList（src/vault-backup.js vaultForBackup 给的）和 selection。没有明文 key */
export function vaultBackupObject({ vault, vaultList, selection = null, now }) {
    return { ...keysBackupObject({ selection, now }), vault, vaultList };
}

/**
 * 恢复时把加密文件里的 key 并进主体（镜像散文件 / 每日整包拼出的备份）。纯函数，不改入参。
 * 为什么不整份替换：加密文件和散文件不一定一样新（加密文件写失败过、或是别的设备 / 更早写的），整份换成加密文件里的会丢掉主体里新加的接口。
 * 规则：
 *   · 接口：主体里的条目全部留着（顺序不变）。加密文件里【带 key】的条目按地址（已规范化的 baseUrl）找主体里同地址、还没有 key 的条目，
 *     同地址多条时按顺序一一对应（和 backup.js planEndpointImport 的「同地址多条」同一个思路）；主体里根本没有这个地址的 → 这条追加进来；
 *     主体里有这个地址但都已配上了（加密文件里同地址的条目比主体多）→ 不追加（主体更新、多出来的多半是后来删掉的）。加密文件里不带 key 的条目不用（主体里已有它的信息）。
 *   · 图片搜索接口：同理，判重用 phone-imgsearch.js sameShape（地址模板、key 放法、请求头、位置）。
 *   · selection：主体有就用主体的，没有才用加密文件里的。
 * 两边都要是 parseBackup 清洗过的（主体是明文来源：本来就没有 apiKey；加密文件是 fromEncrypted：保留 apiKey）。
 * @param {{endpoints?: Object[], imgSearch?: Object[], selection?: Object}} main
 * @param {{endpoints?: Object[], imgSearch?: Object[], selection?: Object}} keys
 * @returns {{endpoints: Object[], imgSearch: Object[], selection: Object|null}}
 */
export function mergeKeysBackup(main, keys) {
    const fill = (mainList, keyList, same) => {
        const out = (Array.isArray(mainList) ? mainList : []).map(e => ({ ...e }));
        const used = new Set();
        for (const k of Array.isArray(keyList) ? keyList : []) {
            if (!isObj(k) || typeof k.apiKey !== 'string' || !k.apiKey) continue;
            const matches = out.filter(e => same(e, k));
            if (!matches.length) { out.push({ ...k }); used.add(out[out.length - 1]); continue; }
            const slot = matches.find(e => !used.has(e) && !e.apiKey);
            if (slot) { slot.apiKey = k.apiKey; used.add(slot); }
        }
        return out;
    };
    return {
        endpoints: fill(main?.endpoints, keys?.endpoints, (a, b) => a.baseUrl === b.baseUrl),
        imgSearch: fill(main?.imgSearch, keys?.imgSearch, sameShape),
        selection: main?.selection ?? keys?.selection ?? null,
    };
}

/** 那份对象里有没有 key（写进加密容器的明文头 hasKeys，只用于提示） */
export const keysObjectHasKeys = o => [...(o.endpoints ?? []), ...(o.imgSearch ?? [])].some(e => typeof e?.apiKey === 'string' && e.apiKey);

/** 「已删除」里的路径：已删除/<本地日期 YYYY-MM-DD>/<原路径> */
export function trashPath(path, now) {
    const d = new Date(now);
    return `${TRASH_DIR}/${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}/${path}`;
}

/** 每日整包该不该写：开着、距上次 ≥ 一天（从没写过 = 该写）、这期间有过改动 */
export const bundleDue = ({ lastAt = 0, dirty = false, now, dayMs = DAY_MS }) => !!dirty && (!lastAt || now - lastAt >= dayMs);

/** 退避：第 n 次连续失败后等多久再试（30 秒起翻倍，最长 10 分钟） */
export const backoffMs = n => Math.min(10 * 60 * 1000, 30 * 1000 * 2 ** Math.max(0, n - 1));
/** 连续失败几次就暂停、等用户点 */
export const FAIL_PAUSE = 5;

/** 设备子文件夹的默认名字：Juttu 镜像（Edge 3f9a） */
export function defaultSubName(userAgent, code) {
    const ua = String(userAgent ?? '');
    const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '浏览器';
    const os = /Android/.test(ua) ? ' 安卓' : /Windows/.test(ua) ? ' Windows' : /Mac OS X/.test(ua) ? ' Mac' : /Linux/.test(ua) ? ' Linux' : '';
    return `Juttu 镜像（${browser}${os} ${code}）`;
}

/** 镜像说明.txt 的内容 */
export function readmeText(name) {
    return [
        `这个文件夹（${name}）是 Juttu 自动写的「镜像」：页面里的数据按类别拆成一个个文件，改了哪个就重写哪个。`,
        '',
        '· 只从页面往这里写，这里的文件改了不会读回页面。要把数据拿回 Juttu：手机 Settings →「备份」→「从备份文件夹恢复」，选这个镜像。',
        `· 内容是明文，不含任何 API key（接口只记了名字、地址和模型名单）。唯一的例外是下面说的「${KEYS_NAME}」，没有它的话恢复后要到「接口」页重新填 key。`,
        '· 页面里删掉的东西，这里对应的文件挪进「已删除」文件夹（按日期分），不会直接删掉；不需要了可以自己清。',
        '· 「整体备份」文件夹里是每天最多更新一次的一整份备份（.json.gz，带上一份），不含音乐和书。',
        '· .smalltalk-mirror.json 是清单（记着哪个文件对应哪条数据），请不要改它。',
        '· .nomedia 是个空文件，告诉安卓别把这里的图片收进相册，请不要删它。在相册里删图等于删掉镜像里的文件（下次对账会补回来，但最好别删）。',
        `· 「${KEYS_NAME}」只在网页版设了密码后才有：接口和 key 用那个密码加密后存在这里，恢复时要输密码；忘了密码它就解不开，只能重新填 key。给 key 设过锁屏密码的，用的就是锁屏密码，恢复后重新加载页面、在锁屏上输。`,
        '· 每台设备 / 每个浏览器用自己的子文件夹；别让两台设备往同一个子文件夹里写。',
        '',
    ].join('\r\n');
}

// ───────────────────────────── 恢复：散文件 → 存储键值 ─────────────────────────────

/**
 * 镜像里一个二进制文件的路径 → 它是什么（id 从文件名读）；不认识 = null。
 * @param {string} rel  相对设备子文件夹的路径
 */
export function classifyBinary(rel) {
    let m;
    if ((m = /^角色卡\/头像\/([A-Za-z0-9_-]{1,80})\.([a-z0-9]{2,5})$/i.exec(rel))) return { kind: 'avatar', id: m[1], ext: m[2] };
    if ((m = /^图片\/([A-Za-z0-9_-]{1,80}?)(?:_(\d{1,6})x(\d{1,6}))?\.([a-z0-9]{2,5})$/i.exec(rel))) return { kind: 'phoneimg', id: m[1], w: m[2] ? +m[2] : 0, h: m[3] ? +m[3] : 0, ext: m[4] };
    if ((m = /^音乐\/封面\/([A-Za-z0-9_-]{1,80})\.([a-z0-9]{2,5})$/i.exec(rel))) return { kind: 'musicart', id: m[1], ext: m[2] };
    if ((m = /^音乐\/歌词\/([A-Za-z0-9_-]{1,80})\.lrc$/i.exec(rel))) return { kind: 'musiclrc', id: m[1] };
    if ((m = /^音乐\/([A-Za-z0-9_-]{1,80})\.([a-z0-9]{2,5})$/i.exec(rel))) return { kind: 'music', id: m[1], ext: m[2] };
    if ((m = /^视频\/([A-Za-z0-9_-]{1,80})\.([a-z0-9]{2,5})$/i.exec(rel))) return { kind: 'altervid', id: m[1], ext: m[2] };
    return null;
}

/**
 * 读进来的信封们 + 二进制文件 → 存储键值表（给 buildBackup）+ 接口列表 + 媒体（给虚拟 zip）。
 * @param {Array<{path: string, env: any}>} jsons     解析好的 JSON 文件（不是信封的会被跳过并记一条）
 * @param {{avatars: Map<string, string>, images: Map<string, {dataUrl: string, w?: number, h?: number}>}} bins
 *        avatars：卡 id → data URL；images：图 id → 图
 * @returns {{entries: Record<string, any>, endpoints: Object[], imgSearch: Object[], media: {musicindex: any, bookindex: any, books: Map<string, {rec?: any, meta?: any}>}, preDraft: Object|null, skipped: string[]}}
 *        preDraft：Prepreset 暂存的草稿（存储值的原样）；整体备份里没有它的位置，所以单独交出来
 */
export function assembleEntries(jsons, bins) {
    const entries = {}, skipped = [];
    let endpoints = [], imgSearch = [], preDraft = null;
    const media = { musicindex: undefined, bookindex: undefined, books: new Map() };
    const globalParts = { rest: null, books: [], personas: null, regex: undefined, notes: undefined };
    let phoneRest = null;
    const phonePresets = [];
    let anyGlobal = false;
    const book = id => { if (!media.books.has(id)) media.books.set(id, {}); return media.books.get(id); };
    for (const { path, env } of jsons) {
        if (!isObj(env) || env.format !== ITEM_FORMAT || typeof env.key !== 'string' || !mirrorKind(env.key)) { skipped.push(`${path}：不是镜像写的文件，跳过`); continue; }
        if (Number.isInteger(env.v) && env.v > MIRROR_VERSION) { skipped.push(`${path}：是更新版本的 Juttu 写的，跳过`); continue; }
        const { key, data } = env;
        const order = Number.isFinite(env.order) ? env.order : 0;
        switch (mirrorKind(key)) {
            case 'card': {
                if (!isObj(data) || `card:${data.id}` !== key) { skipped.push(`${path}：卡记录的形状不对`); break; }
                const avatar = bins.avatars.get(data.id) ?? (typeof data.avatar === 'string' ? data.avatar : '');
                if (env.avatarFile && !bins.avatars.has(data.id)) skipped.push(`${path}：头像文件不见了，这张卡恢复后没有头像`);
                entries[key] = { ...data, avatar };
                break;
            }
            case 'global':
                anyGlobal = true;
                if (env.part === 'book') globalParts.books.push({ order, data });
                else if (env.part === 'personas') globalParts.personas = isObj(data) ? data : null;
                else if (env.part === 'regex') globalParts.regex = data;
                else if (env.part === 'notes') globalParts.notes = data;
                // 旧镜像里的 part 'ideasMine'（「其它/Ideas 私人条目.json」，已删除的 Ideas 应用）：安静地不要
                else if (env.part === 'rest') globalParts.rest = isObj(data) ? data : null;
                break;
            case 'phone':
                if (env.part === 'preset') { if (isObj(data)) phonePresets.push({ order, data }); }
                else if (isObj(data)) phoneRest = data;
                break;
            case 'endpoints': endpoints = Array.isArray(data) ? cleanBackupEndpoints(data, { allowKeys: false }) : []; break;
            case 'imgsearch': imgSearch = Array.isArray(data) ? cleanBackupImgSearch(data, { allowKeys: false }) : []; break;
            case 'vault': skipped.push(`${path}：不是镜像写的文件，跳过`); break;   // 我们从不写这样的散文件
            case 'musicindex': media.musicindex = data; break;
            case 'bookindex': media.bookindex = data; break;
            case 'book': book(key.slice(5)).rec = data; break;
            case 'bookmeta': book(key.slice(9)).meta = data; break;
            case 'bookcmt': book(key.slice(8)).comments = data; break;
            case 'predraft': {
                const d = unpackPreDraft(data);
                if (d) preDraft = packPreDraft(d); else skipped.push(`${path}：暂存的草稿形状不对`);
                break;
            }
            default:
                // card vars / cardbg / chat / preset / phonechat / phonemoments / phonecal：原样
                entries[key] = data;
        }
    }
    if (anyGlobal) {
        // 人设那个文件只拿 persona / personas 两个字段（别的键不许借它混进 global）
        const pp = globalParts.personas ?? {};
        let g = { ...(globalParts.rest ?? {}) };
        if (globalParts.books.length) g.books = globalParts.books.sort((a, b) => a.order - b.order).map(b => b.data);
        g = { ...g, ...('persona' in pp ? { persona: pp.persona } : {}), ...('personas' in pp ? { personas: pp.personas } : {}) };
        if (globalParts.regex !== undefined) g.globalRegex = globalParts.regex;
        if (globalParts.notes !== undefined) g.notes = globalParts.notes;
        entries.global = g;
    }
    if (phoneRest || phonePresets.length) {
        entries.phone = { ...(phoneRest ?? {}), ...(phonePresets.length ? { presets: phonePresets.sort((a, b) => a.order - b.order).map(p => p.data) } : {}) };
    }
    for (const [id, img] of bins.images) entries[`phoneimg:${id}`] = { id, dataUrl: img.dataUrl, ...(img.w ? { w: img.w } : {}), ...(img.h ? { h: img.h } : {}) };
    return { entries, endpoints, imgSearch, media, preDraft, skipped };
}
