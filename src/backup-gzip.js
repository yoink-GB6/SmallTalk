// 整体备份的压缩 / 解压（2026-12-02）：浏览器自带的 CompressionStream / DecompressionStream('gzip')。
// 纯函数模块：不碰 DOM、存储、网络；浏览器和 Node 22 都有这两个类，所以能在 Node 里做单元测试（test/backup-gzip.test.mjs）。
// 契约见 types.js「备份文件的压缩」一节；调用方是 src/backup-crypto.js（先压缩再加密）和 src/ui/backup.js（明文备份、恢复时认文件头）。
//
// 为什么是 gzip（而不是自己定一个容器）：
//   · 浏览器原生支持，零依赖；同一份数据导出端压、恢复端解，不用写任何压缩算法。
//   · .json.gz 是通用格式：用户在电脑上用任何解压工具都能把它还原成那份可读的 .json（旧版本的 Juttu 读不了 .gz，解开后照样能恢复）。
//   · 文件头固定是 1F 8B 08（gzip 魔数 + deflate），一眼认得出，不靠扩展名。
//
// 防解压炸弹：解压是流式的，边解边数字节，超过上限（MAX_UNPACKED_BYTES）立刻取消读取并拒绝——不会先整个解出来再判断。
// 坏的 / 被截断的数据：DecompressionStream 会在读的途中或结尾报错（gzip 尾部带 CRC32 和长度，截断、改字节都过不了），
// 这里统一换成看得懂的中文 GzipError；解出来不是合法的 UTF-8 也拒绝。这一步只产出文字，后面照旧走 parseBackup 校验和恢复事务。

/**
 * 解压后最多多少字节。200 MiB（2026-12-02 复核后从 500 MiB 降下来：实测默认上限下，拒绝之前已经累积约 500 MB 的字符串、
 *   进程内存涨到约 680 MB，手机上可能先把标签页撑崩）：
 *   · 正常的备份远到不了（几千条聊天 + 几百个表情图也就几十 MB）；
 *   · 再大，JS 的字符串本身有上限（V8 约 5.36 亿个字符），JSON.parse 也会把手机撑爆——不如早点说清楚。
 */
export const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;

/** 压缩 / 解压的错误：code 给程序判断，message 是给人看的中文（不含任何文件内容） */
export class GzipError extends Error {
    /** @param {'unavailable'|'too-big'|'corrupt'|'not-text'|'mismatch'|'too-big-to-restore'} code */
    constructor(code, message) {
        super(message);
        this.name = 'GzipError';
        this.code = code;
    }
}

// ───────────────────────────── 导出前：这么大恢复得了吗（2026-12-31） ─────────────────────────────
// 恢复时解压超过上限就拒绝。导出要是不管，用户会拿到一个「备份成功」、真要用时却恢复不了的文件。
// 所以每条会撞上限的导出路都在写文件之前量一遍，超了抛 'too-big-to-restore'（和恢复时的 'too-big' 分开：那个说的是「文件可能被改过」）。

/**
 * 这段文字存成 UTF-8 有多少字节；不超过 maxBytes 返回 0（= 恢复得了），超过返回字节数。
 * 一个 UTF-16 码元最多占 3 字节：绝大多数备份看长度就知道没事，不用真的编码一遍。
 */
export function bytesOver(text, maxBytes) {
    if (text.length * 3 <= maxBytes) return 0;
    const n = new Blob([text]).size;
    return n > maxBytes ? n : 0;
}

const mbUp = n => Math.ceil(n / 1024 / 1024 * 10) / 10;   // 往上取：刚超一点也不会显示成和上限一样大

/** 恢复不了的大备份：给人看的第一句。怎么办由界面接着说（ui/backup.js tooBigAdvice），这里不知道用户还有哪些选项 */
export const tooBigText = (bytes, maxBytes) => `备份内容太大（约 ${mbUp(bytes)} MB，上限 ${Math.round(maxBytes / 1024 / 1024 * 10) / 10} MB），这个文件以后恢复不了，所以没有存`;

/** 超过上限就抛 GzipError('too-big-to-restore') */
export function assertRestorable(text, maxBytes = MAX_UNPACKED_BYTES) {
    const n = bytesOver(text, maxBytes);
    if (n) throw new GzipError('too-big-to-restore', tooBigText(n, maxBytes));
}

/** 这个环境有没有 gzip 的压缩 / 解压（旧浏览器没有：导出时退回不压缩，恢复 .gz 时说明原因） */
export function compressionAvailable() {
    try {
        return typeof CompressionStream === 'function' && typeof DecompressionStream === 'function'
            && !!new CompressionStream('gzip') && !!new DecompressionStream('gzip');
    } catch { return false; }
}

/** 前 3 个字节是不是 gzip（1F 8B 08：魔数 + 压缩方法 deflate）。恢复入口按文件头分流，不看扩展名 */
export const isGzipHead = b => !!b && b.length >= 3 && b[0] === 0x1f && b[1] === 0x8b && b[2] === 0x08;

/**
 * 文字 → gzip 字节（UTF-8 编码后压缩）。
 * @param {string} text
 * @returns {Promise<Uint8Array>}
 */
export async function gzipText(text) {
    if (typeof text !== 'string') throw new GzipError('corrupt', '要压缩的内容不是文字');
    if (!compressionAvailable()) throw new GzipError('unavailable', '这个浏览器不支持压缩');
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * gzip 字节（Uint8Array 或 Blob / File）→ 文字。流式解压，边解边数，超过 maxBytes 立刻取消并抛 GzipError('too-big')。
 * 数据坏了 / 被截断 → GzipError('corrupt')；解出来不是 UTF-8 → GzipError('not-text')。
 * @param {Uint8Array|Blob} input
 * @param {{maxBytes?: number}} [opts]
 * @returns {Promise<string>}
 */
export async function gunzipText(input, { maxBytes = MAX_UNPACKED_BYTES } = {}) {
    if (!compressionAvailable()) throw new GzipError('unavailable', '这个浏览器不支持解压 .gz 文件（版本太旧），请换用新版的 Chrome / Edge / Safari / Firefox 再恢复');
    const blob = input instanceof Blob ? input : new Blob([input]);
    let reader;
    try { reader = blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader(); } catch {
        throw new GzipError('corrupt', '压缩的备份文件打不开，文件可能已损坏');
    }
    const dec = new TextDecoder('utf-8', { fatal: true });
    const parts = [];
    let got = 0, notText = false;
    for (;;) {
        let r;
        try { r = await reader.read(); } catch {
            throw new GzipError('corrupt', '压缩的备份文件已损坏或不完整（可能没下载完），解压失败');
        }
        if (r.done) break;
        got += r.value.length;
        if (got > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new GzipError('too-big', `压缩的备份文件解压出来超过 ${Math.round(maxBytes / 1024 / 1024)} MB，为了不把浏览器撑爆，没有继续（文件可能被改过）`);
        }
        // 解出来不是 UTF-8：先不下结论，接着读完——数据被改坏时 gzip 尾部的 CRC 会在最后报错，那时说「损坏」比说「不是文字」准确
        if (!notText) { try { parts.push(dec.decode(r.value, { stream: true })); } catch { notText = true; parts.length = 0; } }
    }
    if (!notText) { try { parts.push(dec.decode()); } catch { notText = true; } }
    if (notText) throw new GzipError('not-text', '压缩的备份文件里解出来的不是文字，不像 Juttu 的备份');
    return parts.join('');
}

/**
 * 压缩并【当场核对】：压好的字节再解一遍，必须和原文一字不差，才交出去下载。
 * 下载前的自检（backup.js exportSelfCheck）是对原文做的；这一步保证真正下载的就是自检过的那份（压缩出错不会悄悄写出坏文件）。
 * 核对用的上限就是恢复时的上限（不放宽）：明文超过它 → GzipError('too-big-to-restore')，不交出文件。
 * @param {string} text
 * @param {{maxBytes?: number}} [opts]   maxBytes 只给测试改小
 * @returns {Promise<Uint8Array>}
 */
export async function gzipVerified(text, { maxBytes = MAX_UNPACKED_BYTES } = {}) {
    if (typeof text === 'string') assertRestorable(text, maxBytes);
    const bytes = await gzipText(text);
    let back;
    try { back = await gunzipText(bytes, { maxBytes }); } catch { back = null; }
    if (back !== text) throw new GzipError('mismatch', '压缩后核对不一致（浏览器的压缩功能出了问题），没有下载');
    return bytes;
}
