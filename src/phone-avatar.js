// 手机聊天里的头像（2026-11-29；契约 types.js 末尾「头像」一节）。纯函数，不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-avatar.test.mjs）。
//
// 三件事：
//   A. 头像的描述：用户换了自己的头像，页面自动让手机用的模型看一眼、写一句简短的描述（请求在 ui/phone/phone-gen.js describeMyAvatar），
//      之后每次发给角色的提示里「关于我」那段多一行「头像：…」；角色自己的聊天头像（下面 B）有描述时，「关于角色」那段多一行。
//   B. 角色在 Chat 里的聊天头像：界面上没有入口，只能聊出来——角色在回复里单独写一行标记，页面替它执行：
//        [换头像:描述]      用对方（用户）最近发的一张图片当头像（描述由角色顺手写，可以空着：[换头像]）
//        [搜图换头像:关键词] 自己去网上搜一张（走角色搜图那条路，下载下来另存一份）；「让对方可以发网上的图片」关着时无效
//        [换回头像]         回到角色卡的头像
//      标记行和约定标记一样：永远不显示成气泡、写到一半也不显示、格式不对整行丢掉；一次回复只认第一个。
//   C. 用户换了头像之后，对每个好友的下一次请求在最末尾带一句提醒（只这一次，按会话记「已告知」）。
//
// 不 import phone-data.js：phone-data.js 规范化会话 / 个人资料时要用这里的函数，反过来会成环。（phone-web.js 不 import 任何东西，可以用）

import { parseSourced, BUILTIN_SOURCES } from './phone-web.js';
import { stripThinking } from './reasoning.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const LINE_BREAKS = new RegExp(`[\r\n\v\f${String.fromCharCode(0x85, 0x2028, 0x2029)}]+`, 'g');   // 换行类字符；用 fromCharCode 拼，源码里不直接写看不见的字符（同 phone-data.js）

/** 头像描述最长几个字（按码点）。模型被要求写二三十字，这里留点余量 */
export const AVATAR_DESC_MAX = 60;
/** 「用对方刚发的图」往回找多远（气泡条数） */
export const AVATAR_PHOTO_LOOKBACK = 30;
/** 搜图换头像时，下载一张图最多等多久、最大多少字节（超过的当下载不了；之后还要过 imagePlan 'avatar' 缩成头像尺寸） */
export const AVATAR_FETCH_TIMEOUT_MS = 15000;
export const AVATAR_FETCH_MAX_BYTES = 8 * 1024 * 1024;
/** 搜图换头像下载下来的图，宽或高超过这个就放弃（解码前从文件头读尺寸；防一张几 MB 的图解码成几亿像素把页面拖死，2026-11-30） */
export const AVATAR_FETCH_MAX_PX = 8000;

/**
 * 从图片文件头读宽高（不解码）：PNG（IHDR）、GIF（逻辑屏幕）、WebP（VP8 / VP8L / VP8X）、JPEG（第一个 SOF 段）。读不出 = null。
 * @param {Uint8Array} b   文件开头的若干字节（JPEG 的 SOF 可能排在很大的 EXIF 后面，调用方给得越多越好）
 * @returns {{w: number, h: number}|null}
 */
export function imageDimsFromHeader(b) {
    if (!(b instanceof Uint8Array) || b.length < 10) return null;
    const u16be = i => (b[i] << 8) | b[i + 1], u16le = i => b[i] | (b[i + 1] << 8);
    const u32be = i => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
    const asc = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
    if (b.length >= 24 && b[0] === 0x89 && asc(1, 3) === 'PNG' && asc(12, 4) === 'IHDR') return { w: u32be(16), h: u32be(20) };
    if (asc(0, 4) === 'GIF8') return { w: u16le(6), h: u16le(8) };
    if (b.length >= 30 && asc(0, 4) === 'RIFF' && asc(8, 4) === 'WEBP') {
        const k = asc(12, 4);
        if (k === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { w: u16le(26) & 0x3fff, h: u16le(28) & 0x3fff };
        if (k === 'VP8L' && b[20] === 0x2f) { const v = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24); return { w: (v & 0x3fff) + 1, h: ((v >>> 14) & 0x3fff) + 1 }; }
        if (k === 'VP8X') return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
        return null;
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
        let i = 2;
        while (i + 9 < b.length) {
            if (b[i] !== 0xff) return null;
            const mk = b[i + 1];
            if (mk === 0xff) { i++; continue; }   // 填充字节
            if (mk === 0xd8 || (mk >= 0xd0 && mk <= 0xd7) || mk === 0x01) { i += 2; continue; }   // 没有长度的标记
            // SOF0–SOF15（去掉 DHT C4、JPG C8、DAC CC）
            if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return { w: u16be(i + 7), h: u16be(i + 5) };
            if (mk === 0xda || mk === 0xd9) return null;   // 到了扫描数据还没见到 SOF
            i += 2 + u16be(i + 2);
        }
        return null;
    }
    return null;
}

/** 一句描述的规范化：压成一行、去首尾空白和包着的引号、最长 AVATAR_DESC_MAX 字；空 = undefined（不写） */
export function cleanAvatarDesc(v) {
    if (typeof v !== 'string') return undefined;
    let t = v.replace(LINE_BREAKS, ' ').replace(/\s+/g, ' ').trim();
    t = t.replace(/^["“「『'‘]+|["”」』'’]+$/g, '').trim();
    t = Array.from(t).slice(0, AVATAR_DESC_MAX).join('').trim();
    return t || undefined;
}

// ═══════════════════════════ 会话上的聊天头像（PhoneSession.chatAvatar） ═══════════════════════════

/**
 * {img: 图片 id, desc?: 描述} 的规范化：不是对象 / img 不是非空字符串 = null（= 用角色卡的头像）。
 * @returns {{img: string, desc?: string}|null}
 */
export function normalizeChatAvatar(v) {
    if (!isObj(v) || !isNonEmptyStr(v.img)) return null;
    const out = { img: v.img };
    const d = cleanAvatarDesc(v.desc);
    if (d) out.desc = d;
    return out;
}

/** PhoneSession.avatarSeen（已经告诉过它「对方换了头像」的那一次换头像的时间，毫秒）：有限正数才算，别的 = undefined */
export const normalizeAvatarSeen = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

// ═══════════════════════════ 回复里的标记行 ═══════════════════════════

// 半角 / 全角方括号、【】都认；冒号半角全角都认；没有右括号（写到一半 / 写坏了）从开头到行尾都算。
// 换回头像 / 搜图换头像 / 换头像 三个词互不为前缀（「换回头像」第二个字就不同），按这个顺序试
// 2026-11-30：搜图换头像可以指定来源 [搜图换头像@必应:关键词]（同角色搜图）：词后面可以跟一段 @来源（第 2 组），冒号后面是第 3 组
// 2026-11-30（复核查出的）：标记必须【单独占一行】——去首尾空白后整行就是一个标记才算（同约定 / 朋友圈标记）；
// 以前嵌在句子里也会被执行（「我才不会[换回头像]呢」也换了）。句子里夹着的现在当普通文字原样显示
const AVATAR_LINE = /^[[［【]\s*(换回头像|搜图换头像|换头像)\s*(?:[@＠]([^:：\]］】\n]*))?\s*(?:[:：]([^\]］】\n]*))?(?:[\]］】]|$)$/;
const KIND = { 换头像: 'photo', 搜图换头像: 'search', 换回头像: 'reset' };

/**
 * 一行如果整行（去首尾空白后）就是一个换头像标记：去掉它（不管能不能执行：标记永远不显示），返回空行 + 这个标记；否则原样返回、tokens 为空。
 * 名字沿用 strip 是因为调用方（phone-reply.js splitReply）还是「先剥标记、剩下的当气泡」的写法：剥掉后整行空了 = 不成气泡。
 * @param {string} line
 * @returns {{line: string, tokens: {kind: 'photo'|'search'|'reset', arg: string, via?: string}[]}}   via：@ 后面那段来源名的原文（没写 = 没有这个字段）
 */
export function stripAvatarTokens(line) {
    const src = String(line ?? '');
    const m = AVATAR_LINE.exec(src.trim());
    if (!m) return { line: src, tokens: [] };
    const [, word, via, arg] = m;
    const tk = { kind: KIND[word], arg: String(arg ?? '').trim() };
    if (via !== undefined) tk.via = String(via).trim();
    return { line: '', tokens: [tk] };
}

/** 流式中没写完的那一行是不是一个换头像标记的开头（「[换」「[搜图换头」……）：是就先不当「正在输入」的内容交出去 */
export function isAvatarTokenPrefix(pending) {
    const m = /^[[［【]\s*(\S*)$/.exec(String(pending ?? ''));
    if (!m) return false;
    return ['换回头像', '搜图换头像', '换头像'].some(w => w.startsWith(m[1]) && m[1].length > 0);
}

/**
 * 一次回复里的标记 → 要执行的那一个（只认第一个格式对的）：
 *   photo  → {kind: 'photo', desc?}（描述可以空）；
 *   search → {kind: 'search', q, via?}（关键词空 = 格式不对，看下一个）；webImage 关着时 search 一律无效（也看下一个）；
 *            来源（2026-11-30）的认法同角色搜图（phone-web.js parseSourced）：[搜图换头像@必应:x]、[搜图换头像:必应:x] 都认，认不出的来源不给 via；
 *   reset  → {kind: 'reset'}（后面写了字也照样算）。
 * 没有 = null。
 * @param {{kind: string, arg: string}[]} tokens
 * @param {{webImage?: boolean, sources?: {code: string, kind: string}[]}} [o]   sources：这一次认得的来源（phone-web.js buildWebSources）
 */
export function pickAvatarAction(tokens, { webImage = true, sources = BUILTIN_SOURCES } = {}) {
    for (const t of Array.isArray(tokens) ? tokens : []) {
        if (t?.kind === 'reset') return { kind: 'reset' };
        if (t?.kind === 'photo') { const desc = cleanAvatarDesc(t.arg); return desc ? { kind: 'photo', desc } : { kind: 'photo' }; }
        if (t?.kind === 'search' && webImage) {
            const r = parseSourced(`${t.via !== undefined ? `@${t.via}` : ''}:${t.arg ?? ''}`, sources);
            if (r) return r.via ? { kind: 'search', q: r.q, via: r.via } : { kind: 'search', q: r.q };
        }
    }
    return null;
}

/**
 * 「用对方刚发的图」：从末尾往前、最近 AVATAR_PHOTO_LOOKBACK 个气泡里，用户发的最近一张图片气泡的图片 id；没有 = null。
 * @param {{role: string, image?: string}[]} messages
 */
export function recentUserPhoto(messages, lookback = AVATAR_PHOTO_LOOKBACK) {
    const list = Array.isArray(messages) ? messages : [];
    for (let i = list.length - 1, n = 0; i >= 0 && n < lookback; i--, n++) {
        const m = list[i];
        if (m?.role === 'user' && isNonEmptyStr(m.image)) return m.image;
    }
    return null;
}

// ═══════════════════════════ 发给模型的固定文字 ═══════════════════════════

/**
 * 换头像的规则（平时的请求才拼，phone-prompt.js 放在系统提示里约定规则之后；自动请求不拼）。
 * 【每次一样的字】：只随「让对方可以发网上的图片」那个开关有两种（关着时不提搜图那种）。
 */
export function avatarRule(webImage) {
    return '你可以换自己在聊天软件里的头像，但只有对方明确提出让你换头像、或者你们商量好了要换时才用，每次回复最多一个，单独占一行：'
        + '用对方刚发给你的那张图片当头像，写 [换头像:一句对这张图的简短描述]；'
        + (webImage ? '自己去网上找一张，写 [搜图换头像@来源:关键词]（来源和关键词的写法和发网上的图片一样）；' : '')
        + '换回原来的头像，写 [换回头像]。这一行对方看不到，页面会替你换好。';
}

/**
 * 群聊里的换头像规则（2026-11-30，types.js「群聊」）：同样的三个标记，换的是【这个群的群头像】（存在群会话的 chatAvatar 上），
 * 「换回」= 回到成员头像拼的九宫格。不影响任何成员在私聊里的头像。固定的字，只随 webImage 两种。
 */
export function groupAvatarRule(webImage) {
    return '群成员可以换这个群的群头像，但只有对方明确提出、或者大家商量好了要换时才用，每次回复最多一个，单独占一行（前面照样写说话人的名字）：'
        + '用对方刚发的那张图片当群头像，写 [换头像:一句对这张图的简短描述]；'
        + (webImage ? '去网上找一张，写 [搜图换头像@来源:关键词]（来源和关键词的写法和发网上的图片一样）；' : '')
        + '换回默认的群头像，写 [换回头像]。这一行对方看不到，页面会替你们换好。';
}

/** 「关于我」那段的一行（PhonePromptArgs.persona.description 里，个性签名之后） */
export const userAvatarLine = desc => `头像：${desc}`;
/** 「关于角色」那段的一行（接在卡的 description 后面） */
export const charAvatarLine = desc => `你现在的聊天头像：${desc}`;

/** 用户换了头像之后，对这个好友下一次请求最末尾的那句（只这一次） */
export const avatarChangedNote = desc => (desc ? `（对方刚换了头像：${desc}。）` : '（对方刚换了头像。）');

/**
 * 这个会话的下一次请求要不要带「对方刚换了头像」：个人资料现在有头像、记了换头像的时间 avatarAt，
 * 而且这个会话还没被告知过这一次（avatarSeen 比它早）、会话是在这次换头像之前建的（换完头像才加的好友不算「刚换」）。
 * @param {{avatar?: string, avatarAt?: number}|null} profile
 * @param {{avatarSeen?: number, createdAt?: string}|null} session
 * @returns {number} 要带 = 这次换头像的时间（写回时记成 avatarSeen）；不带 = 0
 */
export function avatarNoteDue(profile, session) {
    const at = profile?.avatar && typeof profile.avatarAt === 'number' && Number.isFinite(profile.avatarAt) ? profile.avatarAt : 0;
    if (!at) return 0;
    const seen = normalizeAvatarSeen(session?.avatarSeen) ?? 0;
    const created = Date.parse(session?.createdAt ?? '');
    if (seen >= at || (Number.isFinite(created) && created >= at)) return 0;
    return at;
}

// ═══════════════════════════ 「看头像写描述」那一次请求 ═══════════════════════════

/** 发给模型的消息（OpenAI 兼容的内容块；图是 data URL）。只描述画面，不猜身份 */
export function avatarDescMessages(dataUrl) {
    return [
        { role: 'system', content: '你会看到一张聊天软件里的头像图片。用一句简短的中文描述画面里有什么（二三十字以内）：只描述画面本身，不猜测是谁，不加引号、前缀或任何别的话。' },
        { role: 'user', content: [{ type: 'text', text: '这是头像：' }, { type: 'image_url', image_url: { url: dataUrl } }] },
    ];
}
/** 这次请求的采样参数：短、稳 */
export const AVATAR_DESC_PARAMS = Object.freeze({ temperature: 0.3, max_tokens: 200 });

/** 模型的回答 → 描述：去掉思维链、取第一行有字的、去掉「描述：」之类的前缀，再 cleanAvatarDesc；什么都没有 = undefined */
export function descFromReply(text) {
    const t = stripThinking(String(text ?? ''));   // 思考的规则在 reasoning.js（含 <thinking>、只有结尾 </think>）
    const line = t.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
    return cleanAvatarDesc(line.replace(/^(描述|头像|画面)\s*[:：]\s*/, ''));
}
