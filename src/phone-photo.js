// 手机聊天里「用户发图片」的纯逻辑（2026-11-29；契约 types.js「手机第一步」末尾的「发图片」一节）。不碰 DOM / IndexedDB，Node 里可测（test/phone-photo.test.mjs）。
//
// 这里管四件事：
//   ① 哪张图「这次要真的发给模型」（freshPhotoIds）——模型只看一次，看过之后历史里只剩「[图片]」；
//   ② 这个通道能不能看图（canSeeImages），不能看时给什么提示；上游因为不认图片报错时补什么话（photoErrorHint）；
//   ③ 一个会话引用了哪些图、改完之后哪些图没人用了（photoIdsOf / droppedPhotoIds）——phone-store.js 据此在同一个事务里删图，不留孤儿；
//   ④ 不让 base64 跑到人看得到的地方：报错文字里的 data URL 换掉（scrubImageData），「拼装」弹框里的内容块变成一行字（promptContentText）。
// 把消息列表变成带图的请求内容在 phone-prompt.js buildPhonePrompt（它要和合并同角色气泡、上限估算放在一起）。

import { isBuiltinId } from './openai-shared.js';
import { PHOTO_TOKEN } from './phone-data.js';

const isNonEmptyStr = v => typeof v === 'string' && v !== '';

export { PHOTO_TOKEN };

/** 每张要发的图在上限估算里算多少 token（看图的计价各家不一样，1536 长边的图大多在 1000～1600 之间；只是估算，宁可少带一点历史） */
export const PHOTO_TOKENS = 1000;

/** 聊天输入区一次最多能带几张图（用户 2026-11-29 定的 9） */
export const MAX_PHOTOS_PER_SEND = 9;

/** 图片气泡的内容（交给 phone-data.js makeBubbles）：原文固定「[图片]」，图片 id 放 image */
export const photoPart = imageId => ({ content: PHOTO_TOKEN, image: imageId });

/** 是不是图片气泡 */
export const isPhotoMessage = m => isNonEmptyStr(m?.image);

/**
 * 一个会话引用的图片 id：图片气泡的图 + 角色的聊天头像（PhoneSession.chatAvatar.img，2026-11-29，types.js「头像」）。
 * 「谁引用谁删」靠它：换聊天头像 / 换回原来的 / 删好友时，旧头像图在同一个事务里删掉（头像是另存的一份，不和气泡共用 id，所以删气泡不会动头像，反过来也一样）。
 */
export function photoIdsOf(session) {
    const out = new Set();
    for (const m of Array.isArray(session?.messages) ? session.messages : []) if (isPhotoMessage(m)) out.add(m.image);
    if (isNonEmptyStr(session?.chatAvatar?.img)) out.add(session.chatAvatar.img);
    return out;
}

/**
 * 改之前 → 改之后，哪些图片 id 不再被这个会话引用（要在同一个事务里删掉的）。
 * keep：别处还在用的 id（表情 / 壁纸 / 头像，phone-data.js usedImageIds；正常不会和图片气泡撞，这里只是兜底，宁可留孤儿也不误删）。
 * after = null（整个会话删了）→ 改之前引用的全部。
 * @returns {string[]}
 */
export function droppedPhotoIds(before, after, keep = new Set()) {
    const still = after ? photoIdsOf(after) : new Set();
    return [...photoIdsOf(before)].filter(id => !still.has(id) && !keep.has(id));
}

/**
 * 这次请求里要作为真正的图片发出去的图片 id（「模型只看一次」）：
 *   一个图片气泡后面（按数组顺序）还没有任何 assistant 气泡 = 新发的、模型还没回过 → 要发；后面已经有 assistant 气泡 = 看过了 → 不发。
 *   system 气泡不算回复。重新生成时调用方先把要替换的那批去掉（phone-data.js withoutMessageIds），所以那张图又算「没回过」，照样带上。
 * @param {import('./types.js').PhoneMessage[]} messages
 * @returns {Set<string>}
 */
export function freshPhotoIds(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const out = new Set();
    for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m?.role === 'assistant') break;
        if (m?.role === 'user' && isPhotoMessage(m)) out.add(m.image);
    }
    return out;
}

/**
 * 这个通道能不能看图。命令行类内置接口（本地版的 Claude Code / Codex：我们把消息压成一段文字交给命令行，没有地方放图片）→ 不能；
 * OpenAI 兼容接口 → 当能（我们不知道上游的那个模型能不能看，不按模型名猜：猜错了要么白白不发、要么报错；不能看的上游会报错，phoneReply 给出提示）。
 * @param {string|undefined} endpointId   ModelRef.endpoint（不给 = 默认的 claude-code）
 */
export const canSeeImages = endpointId => !isBuiltinId(endpointId ?? 'claude-code');

/** 不能看图时给用户的那句提示（phoneReply 的 notes） */
// 文案里不点命令行类接口的名字（网页版里不能出现它们的字样，CLAUDE.md「容易踩的坑」）
export const NO_VISION_NOTE = '这个接口不能看图：这次图片只以「[图片]」两个字发过去了。想让 TA 看到图，到「Me」→「接口」换一个 OpenAI 兼容接口里能看图的模型';

/**
 * 带了图的请求失败时，在错误后面补一句（不自动重发不带图的：那样会多花一次钱，用户自己决定）。
 * 只对「看起来像是请求本身被拒」的错补：上游返回 HTTP 400 / 413 / 415 / 422（不认 image_url、图太大……）。断网、超时、key 不对这些不补。
 * @param {string} error   已经给人看的错误文字
 */
export function photoErrorHint(error) {
    const s = String(error ?? '');
    if (!/HTTP (400|413|415|422)\b/.test(s) && !/image|vision|multimodal|图片|图像/i.test(s)) return s;
    return `${s}（这次带了图片：这个模型可能不能看图。可以到「Me」→「接口」换一个能看图的，或者删掉这张图片再点「重试」）`;
}

// data URL（图片的）和长得像 base64 的长串：报错文字里出现了就换掉（有的上游会在错误信息里回显请求内容）
const DATA_URL_RE = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g;
const LONG_B64_RE = /[A-Za-z0-9+/]{200,}={0,2}/g;

/** 把文字里的 data URL / 长 base64 换成「（图片数据已省略）」。日志、报错、toast 里都不出现整段 base64 */
export function scrubImageData(text) {
    return String(text ?? '').replace(DATA_URL_RE, '（图片数据已省略）').replace(LONG_B64_RE, '（图片数据已省略）');
}

/** 「拼装」弹框里一条消息的文字版：字符串原样；内容块数组 → 文字块原文，图片块 →「[图片：这次会发给模型]」，按顺序用换行连起来。不打出 data URL */
export function promptContentText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(p => (p?.type === 'text' ? String(p.text ?? '') : p?.type === 'image_url' ? '[图片：这次会发给模型]' : '')).filter(Boolean).join('\n');
}
