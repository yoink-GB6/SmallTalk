// 角色的聊天头像（2026-11-29，types.js「头像」）：把一张图变成「另存的一份头像」（新图片 id，过 imagePlan 的 'avatar' 规则缩到头像尺寸）。
// 两个来源：用户在这个会话里发过的一张图片（本机的 data URL）、角色搜图搜到的一张网上的图（要下载下来）。
// 失败（下载不了、不是认得的图片、太大）一律返回 null：调用方（phone-gen.js）就什么都不做，不提示。
//
// 下载网上的图（只在「搜图换头像」那一下）：
//   - 只下这几类地址：必应 / 维基共享资源的图片域名（phone-web.js isWebImageUrl），或用户自己加的图片搜索接口给的 https 公网地址（src === 'custom'，isPublicHttpsUrl）；
//   - credentials: 'omit'、referrerPolicy: 'no-referrer'、mode: 'cors'（图床要回跨域头才读得到字节；不回的 = 下载不了 = 什么都不做）；
//   - 15 秒超时、最多 8 MB，超了当下载不了。下载下来的字节只进 phoneimg:，不发给任何别处。

import { uid } from '../dom.js';
import { normalizeImage } from '../../phone-data.js';
import { isWebImageUrl, isPublicHttpsUrl } from '../../phone-web.js';
import { AVATAR_FETCH_TIMEOUT_MS, AVATAR_FETCH_MAX_BYTES } from '../../phone-avatar.js';
import { fileToPhoneImage } from './pick-image.js';

/** 一个 Blob → 新的头像图（PhoneImage，新 id）；不合格 = null */
export async function blobToAvatarImage(blob) {
    try {
        if (!blob || !blob.size || blob.size > AVATAR_FETCH_MAX_BYTES) return null;
        const file = new File([blob], 'avatar', { type: blob.type || 'application/octet-stream' });
        const img = await fileToPhoneImage(file, 'avatar');
        return normalizeImage({ id: uid(), dataUrl: img.dataUrl, w: img.w, h: img.h });
    } catch { return null; }
}

/** 本机的一张图（data URL）另存一份头像。不和原图共用 id：删了那个图片气泡，头像还在；换掉头像，气泡的图也不受影响 */
export async function dataUrlToAvatarImage(dataUrl) {
    try { return await blobToAvatarImage(await (await fetch(dataUrl)).blob()); } catch { return null; }
}

/**
 * 搜图的结果（web-image.js searchWebImage 的返回）→ 下载下来的头像图；地址不在允许的范围 / 下载不了 = null。
 * @param {{thumb?: string, src?: string}|null} hit
 * @param {{signal?: AbortSignal}} [o]
 */
export async function webHitToAvatarImage(hit, { signal } = {}) {
    const url = hit?.thumb;
    if (typeof url !== 'string' || !(isWebImageUrl(url) || (hit.src === 'custom' && isPublicHttpsUrl(url)))) return null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), AVATAR_FETCH_TIMEOUT_MS);
    const onAbort = () => ctl.abort();
    if (signal?.aborted) ctl.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const res = await globalThis.fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors', cache: 'no-store', signal: ctl.signal });
        if (!res.ok) return null;
        const len = Number(res.headers.get('content-length'));
        if (Number.isFinite(len) && len > AVATAR_FETCH_MAX_BYTES) return null;
        return await blobToAvatarImage(await res.blob());
    } catch { return null; }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}
