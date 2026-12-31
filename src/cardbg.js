// RP 聊天页按角色卡的背景图：存储键 'cardbg:<cardId>' → CardBg {img, blur?, light?}（契约见 types.js「补记：RP 页按角色卡的背景图」）。
// 纯函数，浏览器和 Node 都能加载。存取在 ui/card-bg-store.js，画在 ui/card-bg.js。
// 单独一个键、不放进卡记录：卡记录会被整条读（列表、判重、导出），图可能有好几 MB。

export const CARDBG_PREFIX = 'cardbg:';
export const cardBgKey = cardId => `${CARDBG_PREFIX}${cardId}`;

/** 模糊像素（界面叫「清晰度」）：0 = 原样；明暗：0 = 原图，负 = 压暗，正 = 提亮 */
export const BLUR_MAX = 20;
export const LIGHT_MAX = 100;

const clampInt = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v))) : 0);

/**
 * 读入容错 + 写之前的规范化：img 不是位图的 base64 data URL = 整条当没有（null）；blur / light 坏了当默认、越界夹住，默认值 0 不写字段。
 * 只认这四种位图：存储 / 备份文件里的东西可能被手改过，不让别的网址混进样式里。只看开头，不扫整张图（几 MB）。
 * @param {any} v
 * @returns {{img: string, blur?: number, light?: number}|null}
 */
export function normalizeCardBg(v) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
    if (typeof v.img !== 'string' || !/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]/.test(v.img)) return null;
    const blur = clampInt(v.blur, 0, BLUR_MAX), light = clampInt(v.light, -LIGHT_MAX, LIGHT_MAX);
    return { img: v.img, ...(blur ? { blur } : {}), ...(light ? { light } : {}) };
}

/**
 * 「明暗」→ 盖在图上的一层半透明黑 / 白：{v: 0 黑 | 255 白, a: 不透明度}。拉到头是 0.85，图还隐约看得见（全黑全白等于没有图）。
 * 顶栏跟色也用它算，两边一定对得上。
 */
export const shadeOf = light => ({ v: light < 0 ? 0 : 255, a: Math.abs(light) / LIGHT_MAX * 0.85 });

/**
 * 透明图垫底用的颜色：不透明像素的平均色（按不透明度加权，全透明的像素不算）。整块都透明 = 白。
 * @param {ArrayLike<number>} px   RGBA
 * @returns {[number, number, number]}
 */
export function backingColor(px) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let i = 0; i + 3 < px.length; i += 4) { const w = px[i + 3]; r += px[i] * w; g += px[i + 1] * w; b += px[i + 2] * w; a += w; }
    return a ? [r, g, b].map(c => Math.round(c / a)) : [255, 255, 255];
}

/**
 * 一块像素（canvas getImageData 的 data，RGBA）的平均色，再叠上明暗。大半透明（平均不透明度 < 一半）的图说不出颜色 → null。
 * @param {ArrayLike<number>} px
 * @param {number} light
 * @returns {[number, number, number]|null}
 */
export function averageColor(px, light = 0) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let i = 0; i + 3 < px.length; i += 4) { const w = px[i + 3]; r += px[i] * w; g += px[i + 1] * w; b += px[i + 2] * w; a += w; }
    if (!a || a / (px.length / 4) < 128) return null;
    const s = shadeOf(light);
    return [r, g, b].map(c => Math.round(c / a * (1 - s.a) + s.v * s.a));
}
