// 角色卡的「列表用小头像」和「卡目录」——纯逻辑（不碰浏览器 / 存储），契约见 types.js「卡头像缩略图」。
//
// 为什么有这个：卡记录（card:<id>）里存的是整张原图的 data URL（导入 PNG 卡时就是原文件，常常 1–2 MB）。
// Meetup / 导入选卡 / 手机 Chat 的各种列表只要「名字 + 32px 的头像」，却要把所有卡整条读出来、再解码原尺寸（实测 30 张大头像首开 19 秒）。
// 所以另存两份【派生数据】（都能从卡记录重建，不进备份 / 镜像 / 酒馆导出）：
//   cardlist:<id>  卡目录项 {v, id, name, createdAt, usedAt, sig}：和卡记录在【同一个事务】里写（store.js 的 derivedCardOps），所以永远和卡记录对得上；
//   thumb:<id>     小头像   {v, sig, url, failed?}：异步生成（要用 canvas），sig 对不上 cardlist 的 sig 就算过期、列表退回读原图。
// sig = 头像字符串的指纹（长度 + 32 位哈希）：头像变了 sig 就变，小头像自动作废，不用在每个「改头像」的入口各处理一遍。

import { guideVersionOf } from './guide-card.js';

export const LIST_PREFIX = 'cardlist:';
export const THUMB_PREFIX = 'thumb:';
export const CARD_PREFIX = 'card:';
/** 派生键（备份提醒的指纹、存储占用等要把它们排除 / 归类） */
export const isDerivedCardKey = k => typeof k === 'string' && (k.startsWith(LIST_PREFIX) || k.startsWith(THUMB_PREFIX));

/** 小头像边长（像素）。手机 DPR 2.75 下 32–40px 的框约要 110px，128 够用 */
export const THUMB_SIZE = 128;
/** 头像字符串不超过这个长度就不缩了（原图本来就小，直接当小头像用） */
export const SMALL_AVATAR_CHARS = 24000;

/**
 * 头像的指纹。空头像 = ''。【不扫全串】：长度 + 开头 / 结尾各 64 个字符 + 中间均匀取 256 个字符的 FNV-1a 32 位哈希。
 * 为什么不全扫：头像是 1–2 MB 的 data URL，全扫一遍在手机 4 倍降速下约 27 ms，30 张卡就是近 1 秒（实测）；
 * 换了图却长度、首尾、256 个抽样点全一样的概率可以忽略，而指纹只是派生数据（小头像）的有效期标记，撞了最坏是多显示一张旧小图，下次写卡记录就对上了。
 * @param {unknown} avatar
 * @returns {string}
 */
export function avatarSig(avatar) {
    if (typeof avatar !== 'string' || !avatar) return '';
    const n = avatar.length;
    let h = 0x811c9dc5;
    const eat = i => { h ^= avatar.charCodeAt(i); h = Math.imul(h, 0x01000193); };
    for (let i = 0; i < Math.min(64, n); i++) eat(i);
    for (let i = Math.max(64, n - 64); i < n; i++) eat(i);
    if (n > 192) { const step = (n - 128) / 256; for (let k = 0; k < 256; k++) eat(64 + Math.floor(k * step)); }
    return `${n}.${(h >>> 0).toString(36)}`;
}

/**
 * 卡记录 → 卡目录项。只留画列表要的几样（名字、时间、头像指纹），不含头像本身。
 * @param {any} rec  CardRecord
 * v 2：加了 guide（说明书卡的版本号，不是说明书卡就没有这个字段）——启动时找说明书卡不用再把每张卡整条读一遍（ui/guide-card.js guideCards）。
 * @returns {{v: 2, id: string, name: string, createdAt: any, usedAt: any, sig: string, guide?: number}}
 */
export function cardListEntry(rec) {
    const guide = guideVersionOf(rec?.card?.raw);
    return {
        v: 2, id: String(rec?.id ?? ''), name: rec?.card?.name ?? '?',
        createdAt: rec?.createdAt, usedAt: rec?.usedAt ?? rec?.createdAt, sig: avatarSig(rec?.avatar),
        ...(guide > 0 ? { guide } : {}),
    };
}

/** 读回来的目录项能不能用（坏数据 / 旧形状 = 不能，退回读卡记录） */
export const validListEntry = e => !!e && typeof e === 'object' && e.v === 2 && typeof e.id === 'string' && typeof e.sig === 'string';

/** 读回来的小头像和目录项对得上吗（过期 / 坏数据 = 不能用） */
export const thumbMatches = (t, sig) => !!t && typeof t === 'object' && t.v === 1 && t.sig === sig && typeof t.url === 'string';

/**
 * 一批写 / 删（store.js 的 ops 格式）里涉及卡记录的，派生出要【一起】写的目录项 / 要一起删的小头像。
 * 写卡记录 → 写目录项（小头像不动，过期了列表自己会发现）；删卡记录 → 目录项和小头像都删。
 * @param {Array<{set: string, value: any} | {del: string}>} ops
 * @returns {Array<{set: string, value: any} | {del: string}>}
 */
export function derivedCardOps(ops) {
    const out = [];
    for (const op of ops) {
        const key = 'set' in op ? op.set : op.del;
        if (typeof key !== 'string' || !key.startsWith(CARD_PREFIX) || key.length === CARD_PREFIX.length) continue;
        const id = key.slice(CARD_PREFIX.length);
        if ('set' in op) {
            if (op.value && typeof op.value === 'object') out.push({ set: LIST_PREFIX + id, value: { ...cardListEntry(op.value), id } });
        } else {
            out.push({ del: LIST_PREFIX + id }, { del: THUMB_PREFIX + id });
        }
    }
    return out;
}

/**
 * 画布上要画的区域：居中取正方形（和列表里 object-fit: cover 的裁法一致），目标边长不放大。
 * @param {number} w @param {number} h
 * @returns {{sx: number, sy: number, side: number, size: number}}
 */
export function cropPlan(w, h) {
    const side = Math.max(1, Math.min(w, h));
    return { sx: Math.floor((w - side) / 2), sy: Math.floor((h - side) / 2), side, size: Math.min(THUMB_SIZE, side) };
}
