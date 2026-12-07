// 角色的聊天头像（2026-11-29，types.js「头像」）：把一张图变成「另存的一份头像」（新图片 id，过 imagePlan 的 'avatar' 规则缩到头像尺寸）。
// 两个来源：用户在这个会话里发过的一张图片（本机的 data URL）、角色搜图搜到的一张网上的图（要下载下来）。
// 失败（下载不了、不是认得的图片、太大）一律返回 null：调用方（phone-gen.js）就什么都不做，不提示。
//
// 下载网上的图（只在「搜图换头像」那一下）：
//   - 只下这几类地址：必应 / 维基共享资源的图片域名（phone-web.js isWebImageUrl），或用户自己加的图片搜索接口给的 https 公网地址（src === 'custom'，isPublicHttpsUrl）；
//   - credentials: 'omit'、referrerPolicy: 'no-referrer'、mode: 'cors'（图床要回跨域头才读得到字节；不回的 = 下载不了 = 什么都不做）；
//   - 15 秒超时、最多 8 MB，超了当下载不了。下载下来的字节只进 phoneimg:，不发给任何别处。
//   - 2026-11-30（复核查出的）：没有 content-length 时以前是整个 res.blob() 读完再判断大小——现在用流读、累计超过 8 MB 马上中止；
//     解码之前先从文件头读像素尺寸（phone-avatar.js imageDimsFromHeader），宽或高超过 AVATAR_FETCH_MAX_PX（8000）、或读不出尺寸，就放弃（不解码）。

import { uid } from '../dom.js';
import { dataUrlToBlob } from '../../bytes.js';
import { normalizeImage } from '../../phone-data.js';
import { isWebImageUrl, isPublicHttpsUrl } from '../../phone-web.js';
import { AVATAR_FETCH_TIMEOUT_MS, AVATAR_FETCH_MAX_BYTES, AVATAR_FETCH_MAX_PX, imageDimsFromHeader } from '../../phone-avatar.js';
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
    try { return await blobToAvatarImage(dataUrlToBlob(dataUrl)); } catch { return null; }   // 手动解码不用 fetch：不受页面连接策略影响（解不出来是 null，blobToAvatarImage 会返回 null）
}

/**
 * 响应体按流读成 Blob，累计超过 max 字节就中止（abort 掉请求）、返回 null。没有 body（老浏览器）= 退回 res.blob() 再判断。
 * @param {Response} res
 * @param {number} max
 * @param {AbortController} ctl
 */
export async function readCapped(res, max, ctl) {
    const type = res.headers.get('content-type') ?? '';
    if (!res.body?.getReader) { const b = await res.blob(); return b.size > max ? null : b; }
    const reader = res.body.getReader();
    const parts = [];
    let n = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
        if (n > max) { try { ctl?.abort(); } catch { /* 已经结束 */ } try { await reader.cancel(); } catch { /* 同上 */ } return null; }
        parts.push(value);
    }
    return new Blob(parts, { type: type.split(';')[0].trim() });
}

/** 这张图的文件头里写的尺寸是否在上限内（读不出尺寸 = 不收） */
export async function dimsOk(blob, maxPx = AVATAR_FETCH_MAX_PX) {
    // JPEG 的 SOF 可能排在很大的 EXIF 后面：看前 512 KB（图本身最多 8 MB，已经在内存里）
    const d = imageDimsFromHeader(new Uint8Array(await blob.slice(0, 512 * 1024).arrayBuffer()));
    return !!d && d.w > 0 && d.h > 0 && d.w <= maxPx && d.h <= maxPx;
}

/**
 * 搜图的结果（web-image.js searchWebImage 的返回）→ 下载下来的头像图；地址不在允许的范围 / 下载不了 / 太大 = null。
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
        const blob = await readCapped(res, AVATAR_FETCH_MAX_BYTES, ctl);
        if (!blob || !await dimsOk(blob)) return null;
        return await blobToAvatarImage(blob);
    } catch { return null; }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}
