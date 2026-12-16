// 字节 / 随机数 / data URL 的小工具。纯函数、不依赖任何别的模块（依赖图的叶子），png.js、tavern-convert.js、render.js、dom.js 等都从这里取。

/** 字节 → base64。浏览器没有 Buffer；btoa 只吃「每字符一个字节」的字符串，先分段拼出来（一次 apply 太多参数会爆栈）。btoa 在浏览器和 Node 22 都是全局函数 */
export function bytesToBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
}

/** 字节（Uint8Array 或数字数组）→ 小写十六进制串，每个字节两位 */
export function toHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 16 个随机字节的十六进制串（32 位）。用作握手口令之类，不需要 uuid 的格式 */
export function randomToken() {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return toHex(bytes);
}

/**
 * 生成 uuid v4。Node 22 和浏览器都有 globalThis.crypto；但浏览器的 randomUUID 只在「安全上下文」（https / localhost）里有，
 * 用 http://局域网IP 打开页面时没有它，所以退回用 getRandomValues 自己拼（getRandomValues 不受这个限制）。
 */
export function uuidV4() {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; // 版本 4
    b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 变体
    const hex = toHex(b);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** data URL → Blob（手动解码，不用 fetch：不受页面连接策略影响）。不是 data URL 返回 null */
export function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl);
    if (!m) return null;
    const bin = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: m[1] });
}
