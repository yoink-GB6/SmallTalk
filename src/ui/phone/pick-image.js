// 手机里所有"选一张图存进来"的地方（表情、头像、三张壁纸、聊天里发的图片）共用的一步：把用户选的文件变成能直接交给 phone-store.js 的 {dataUrl, w, h}。
// 该不该收、要不要缩、缩到多大、存成什么格式，规则都在 src/phone-data.js 的 imagePlan（纯函数）；这里只负责照它说的去读文件、量尺寸、用 canvas 缩。
//
// 【接缝，2026-11-29 定的签名】
//   调用方自己放 <input type="file" accept="image/*">，拿到 File 之后调这里；被拒时抛带原因的 Error（message 直接给人看），调用方 toast。

import { imagePlan, isAnimatedImage, isAnimatedPng } from '../../phone-data.js';
import { backingColor } from '../../cardbg.js';
import { readDataUrl } from '../dom.js';

/** 文件头认出来的类型（比扩展名和 file.type 可靠；有的系统给 .webp 的 type 是空的）。认不出 = ''。 */
function sniffType(b) {
    const a = (at, n) => String.fromCharCode(...b.subarray(at, at + n));
    if (b.length >= 8 && b[0] === 0x89 && a(1, 3) === 'PNG') return 'image/png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length >= 6 && a(0, 4) === 'GIF8') return 'image/gif';
    if (b.length >= 12 && a(0, 4) === 'RIFF' && a(8, 4) === 'WEBP') return 'image/webp';
    return '';
}

/** 量尺寸。图坏了（头对但解不出来）时 decode 会 reject，转成人话；最多等 10 秒，免得卡住不返回 */
async function measure(file) {
    const src = URL.createObjectURL(file);
    try {
        const img = new Image();
        img.src = src;
        await Promise.race([img.decode(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000))]);
        if (!img.naturalWidth || !img.naturalHeight) throw new Error('size0');
        return { img, w: img.naturalWidth, h: img.naturalHeight };
    } catch {
        URL.revokeObjectURL(src);
        throw new Error('这张图读不出来（文件可能已损坏）');
    }
    // 成功时 src 不在这里回收：缩放还要用 img，调用方用完调 done()
}

/** 图里不透明部分的平均色（CSS 颜色）：缩到 32×32 上算，不扫全尺寸 */
function backingOf(img) {
    const c = document.createElement('canvas');
    c.width = c.height = 32;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, 32, 32);
    return `rgb(${backingColor(ctx.getImageData(0, 0, 32, 32).data).join(' ')})`;
}

/**
 * @param {File} file
 * @param {'sticker'|'avatar'|'wallpaper'|'photo'|'cardbg'} kind   对应 imagePlan 的 kind（'photo' = 聊天里发的图片，2026-11-29；'cardbg' = RP 页角色卡的背景图，2026-12-31）
 * @returns {Promise<{dataUrl: string, w: number, h: number, name: string}>}  name = 文件名去掉扩展名（表情的默认名字）
 */
export async function fileToPhoneImage(file, kind) {
    if (!file) throw new Error('没有选到文件');
    const name = String(file.name ?? '').replace(/\.[^.]*$/, '');
    const head = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
    const type = sniffType(head);
    const animated = isAnimatedImage(head) || (kind === 'cardbg' && isAnimatedPng(head));
    // 不认识的类型不用量尺寸，直接让 imagePlan 给原因
    if (!type) {
        const plan = imagePlan({ kind, type: file.type || 'application/octet-stream', bytes: file.size, w: 0, h: 0, animated: false });
        throw new Error(plan.reason ?? '只能用 PNG、JPEG、WebP、GIF 图片');
    }
    // 动图要原样存：不能过 canvas（过了就只剩一帧），而且不必量尺寸（尺寸只用来记录，量不出来时记 0 也行——但多数浏览器能量出来）
    const { img, w, h } = await measure(file);
    const src = img.src;
    try {
        // 大小按真实字节数算；动图 isAnimatedImage 看的是文件头前 64KB，够用
        const plan = imagePlan({ kind, type, bytes: file.size, w, h, animated });
        if (plan.action === 'reject') throw new Error(plan.reason);
        // 原样存：data URL 的类型取自 Blob.type，而 file.type 可能是空的 / 不对（有的系统给 .webp 空类型，改过扩展名的文件类型是错的），
        // 存下去会被 normalizeImage 当坏图拒掉。所以用文件头认出来的 type 重新包一层再读
        if (plan.action === 'keep') return { dataUrl: await readDataUrl(new Blob([file], { type })), w, h, name };
        const canvas = document.createElement('canvas');
        canvas.width = plan.w;
        canvas.height = plan.h;
        const ctx = canvas.getContext('2d');
        if (plan.type === 'image/jpeg') { ctx.fillStyle = kind === 'cardbg' ? backingOf(img) : '#fff'; ctx.fillRect(0, 0, plan.w, plan.h); }   // JPEG 没有透明：透明处铺白，免得变黑（角色卡背景图垫图片自己的颜色）
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, plan.w, plan.h);
        const dataUrl = plan.type === 'image/jpeg' ? canvas.toDataURL('image/jpeg', plan.quality) : canvas.toDataURL('image/png');
        return { dataUrl, w: plan.w, h: plan.h, name };
    } finally {
        URL.revokeObjectURL(src);
    }
}
