// 整体备份的两个「去处」（2026-12-02，types.js「备份的去处：固定文件夹、系统分享」）里的纯逻辑：
// 固定文件名、「上一份」的名字、认得出的备份文件、报错说人话。读写文件夹 / 分享 / 界面在 src/ui/backup-dest.js。
//
// 为什么文件名固定（不带日期）：存进同一个文件夹时每次覆盖同一个文件，文件夹里不会越堆越多；
// iPhone「存储到文件」看到同名文件会问「替换」。日期去掉，其余（含 key 时的警示词、扩展名）和下载时的名字一模一样，
// 所以「这个文件里有没有 key、是不是加密的、是不是 zip」从名字上照样看得出来。

/** 备份文件名的开头（backup.js backupFileName 的规矩） */
export const NAME_PREFIX = 'juttu-备份';
/** 改名前（应用叫 SmallTalk 时）写下的备份文件名开头：恢复时仍认得，但新写的一律用 NAME_PREFIX，旧文件不动不删 */
export const LEGACY_NAME_PREFIX = 'smalltalk-备份';
/** 上一份的标记：smalltalk-备份-上一份.json.gz */
export const PREV_TAG = '-上一份';

/** 认得出的扩展名（长的在前：.json.gz 要先于 .json 匹配） */
const EXTS = ['.json.gz', '.json', '.zip'];
const extOf = name => EXTS.find(e => name.toLowerCase().endsWith(e)) ?? '';

/**
 * 下载用的文件名 → 固定文件名：去掉日期那一段（-YYYYMMDD-HHMM），别的原样。
 *   smalltalk-备份-20261202-1530.json.gz            → smalltalk-备份.json.gz
 *   smalltalk-备份-含APIkey-谨慎传播-20261202-1530.json → smalltalk-备份-含APIkey-谨慎传播.json
 *   smalltalk-备份-已加密-20261202-1530.zip          → smalltalk-备份-已加密.zip
 * 名字里没有日期就原样返回。
 * @param {string} name
 */
export function undatedName(name) {
    const ext = extOf(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    return stem.replace(/-\d{8}-\d{4}$/, '') + ext;
}

/**
 * 固定文件名 → 「上一份」的名字：扩展名前面加 -上一份。
 * @param {string} name
 */
export function previousName(name) {
    const ext = extOf(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    return stem + PREV_TAG + ext;
}

/**
 * 文件夹里的这个文件是不是我们的备份（只看名字：smalltalk-备份 开头，.json / .json.gz / .zip 结尾；
 * 带日期的下载文件、-上一份 都算）。是 → {ext, previous}；不是 → null。
 * 真正是不是备份由恢复流程按文件头和内容判断（importBackupFile），这里只是挑出给人选的那几个。
 * @param {string} name
 * @returns {{ext: string, previous: boolean} | null}
 */
export function recognizeBackupName(name) {
    if (typeof name !== 'string' || !(name.startsWith(NAME_PREFIX) || name.startsWith(LEGACY_NAME_PREFIX))) return null;
    const ext = extOf(name);
    if (!ext) return null;
    if (name.endsWith('.crswap')) return null;   // Chromium 写到一半的临时文件（createWritable 的 swap 文件）
    return { ext, previous: name.slice(0, -ext.length).endsWith(PREV_TAG) };
}

/**
 * 给「从备份文件夹恢复」的列表排序：新的在前（修改时间），同时间按名字。
 * @param {Array<{name: string, lastModified: number, size: number}>} files
 */
export function sortBackupFiles(files) {
    return files.filter(f => recognizeBackupName(f.name))
        .sort((a, b) => (b.lastModified - a.lastModified) || a.name.localeCompare(b.name));
}

/**
 * 分享 / 写文件时用的 MIME 类型（按扩展名）
 * @param {string} name
 */
export function mimeOf(name) {
    const ext = extOf(name);
    return ext === '.json.gz' ? 'application/gzip' : ext === '.zip' ? 'application/zip' : 'application/json';
}

/** 字节数 → 给人看的大小（和 ui/backup.js 里的同一个写法） */
export function sizeText(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${Math.round(bytes / 1024 / 1024 * 10) / 10} MB`;
}

/**
 * 文件夹读写失败的原因 → 给人看的一句话（不带路径以外的任何东西；错误对象里本来也没有 key / 密码）。
 * @param {any} e
 */
export function destErrorText(e) {
    switch (e?.name) {
        case 'NotAllowedError': case 'SecurityError': return '没有得到这个文件夹的读写权限';
        case 'NotFoundError': return '找不到这个文件夹了（可能被删了、改名了或挪走了）';
        case 'QuotaExceededError': return '磁盘空间不够';
        case 'NoModificationAllowedError': return '文件正被别的程序占用，或者文件夹是只读的';
        case 'InvalidStateError': return '文件夹的状态变了（比如刚被别的程序改过）';
        case 'TypeMismatchError': return '文件夹里有一个同名的东西不是文件';
        default: return `写入失败（${String(e?.message ?? e).slice(0, 120)}）`;
    }
}
