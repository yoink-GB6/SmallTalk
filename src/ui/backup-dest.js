// 整体备份的两个「去处」（2026-12-02，types.js「备份的去处：固定文件夹、系统分享」）：
//   A. 固定的备份文件夹（File System Access API：showDirectoryPicker）——一键备份 / 完整备份直接写进去、覆盖同名文件；也能从里面挑一个恢复。
//   B. 系统分享面板（navigator.share 带文件）——「发送到…」：iPhone 存到「文件」/ iCloud，安卓分享给网盘 / 文件管理器。
// 都只在本机：文件不经过任何我们的服务器。这里只管「放到哪」，备份内容本身（加密、压缩、zip、自检）一点不变，全在 ui/backup.js。
// 纯逻辑（文件名、认备份文件、报错文字）在 src/backup-dest.js。
//
// 文件夹句柄存在哪：FileSystemDirectoryHandle 只能结构化克隆进 IndexedDB。不放进主库 smalltalk/kv，单独开一个极小的库
// 'smalltalk-backupdest'（对象仓库 kv，只有一个键 'dir'），原因：
//   · 主库的写入有「写入闸门」（store.js：只读 / 被顶走的标签页一律不能写），而备份文件夹是「这台设备的当前选择」，只读标签页也能备份、也该能连文件夹；
//   · 提醒备份的数据指纹（ui/backup-remind.js dataFingerprint）包含主库的全部键名，放进去会让「连一下文件夹」被当成「数据变了」。
// 它属于「当前选择」：不进备份、恢复时不动；「清空所有数据」时清掉（tab-misc.js resetAll 调 forgetDir）。
//
// 权限：浏览器记住的只是句柄，读写权限每次打开页面后多半要重新问（Chrome 有「每次访问都允许」的选项）。
//   每次写之前 queryPermission({mode: 'readwrite'})，不是 granted 就 requestPermission——它必须在用户点击的「激活」有效期里调，
//   所以一键备份在点击一开始就先要权限（ui/backup.js runExport），写的时候再查一次。被拒 / 文件夹没了 / 写失败 → 提示原因并退回普通下载，绝不让一次备份白做。
//
// 测试钩子（浏览器测试驱动不了系统的选文件夹对话框）：页面里设 globalThis.__smalltalkTestDest = {
//   pick?: () => Promise<FileSystemDirectoryHandle>   代替 showDirectoryPicker（测试里给 OPFS 下的一个子目录：它是真的目录句柄）
//   pickRead?: () => Promise<FileSystemDirectoryHandle> 没连文件夹时「从文件夹恢复」用的（只读、不保存）；没有就用 pick
//   permission?: 'granted' | 'denied'                  代替 query / requestPermission 的结果
//   failWrite?: string                                 写文件时抛这个名字的 DOMException（在「上一份」改名之后、写新文件之前）
// }。正常使用时没有这个变量。

import { h, toast } from './dom.js';
import { pad2 } from '../util-small.js';
import { persist, readOnlyText } from './state.js';
import { openShell } from './dialog.js';   // 页内弹框的公共外壳（叶子模块）
import { importBackupFile, restoreBlocked, backupRow } from './backup.js';   // 循环依赖：只在函数体里调用
import { previousName, sortBackupFiles, recognizeBackupName, destErrorText, sizeText, NAME_PREFIX } from '../backup-dest.js';
// 镜像文件夹（2026-12-08，types.js「镜像文件夹」）：状态挂在这一行下面；选了文件夹就开镜像（2026-12-09），断开 / 换文件夹时镜像跟着关；从备份文件夹恢复时也列出镜像子文件夹
import { mirrorBlock, mirrorDirForgotten, listMirrorFolders, restoreFromMirror, enableMirror, mirrorIsOn } from './mirror.js';   // 循环依赖：只在函数体里调用

const testHook = () => globalThis.__smalltalkTestDest ?? null;

/** 这个浏览器能不能用「备份文件夹」（安卓 Chrome、电脑上的 Chrome / Edge 能；iPhone、Firefox、Via 这类系统 WebView 不能） */
export const dirAvailable = () => typeof globalThis.showDirectoryPicker === 'function' || typeof testHook()?.pick === 'function';

// ───────────────────────────── 句柄的存取（单独的小库） ─────────────────────────────

const DB_NAME = 'smalltalk-backupdest';
const OS = 'kv';
const KEY = 'dir';
let dbp = null;

function openDb() {
    if (!dbp) {
        dbp = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(OS);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => { dbp = null; reject(req.error); };
        });
    }
    return dbp;
}

async function idb(mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(OS, mode);
        const req = fn(tx.objectStore(OS));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('事务被中止'));
    });
}

/** 这个小库里别的键（镜像的本机状态 'mirror'，ui/mirror.js）：读 / 写 / 删 */
export const destKv = {
    get: k => idb('readonly', os => os.get(k)),
    set: (k, v) => idb('readwrite', os => os.put(v, k)),
    del: k => idb('readwrite', os => os.delete(k)),
};

let cached;   // undefined = 还没读过；null = 没连；否则是句柄

/** 现在连着的备份文件夹（没连 / 这个浏览器不支持 = null）。读不出来当没连 */
export async function getDir() {
    if (!dirAvailable()) return null;
    if (cached === undefined) {
        let v = null;
        try { v = (await idb('readonly', os => os.get(KEY))) ?? null; } catch (e) { console.warn('读不出备份文件夹的记录', e?.message ?? e); v = null; }
        // 读的途中用户刚选了文件夹（pickDir 已经设好 cached）：别拿读到的旧值（多半是 null）把它盖掉
        if (cached === undefined) cached = v;
    }
    return cached;
}

/** 断开（也是「清空所有数据」时调的）：只忘掉句柄，文件夹里的文件一个不动 */
export async function forgetDir() {
    cached = null;
    try { await idb('readwrite', os => os.delete(KEY)); } catch (e) { console.warn('删不掉备份文件夹的记录', e?.message ?? e); }
    try { await mirrorDirForgotten(); } catch (e) { console.warn('关镜像失败', e?.message ?? e); }   // 镜像跟着关（文件夹里的文件不动）
}

// ───────────────────────────── 权限、写、列 ─────────────────────────────

/**
 * 有没有读写权限；ask = true 时没有就问（要在用户点击的激活有效期里调）。
 * @param {FileSystemDirectoryHandle} handle
 * @param {'read'|'readwrite'} mode
 */
export async function dirPermission(handle, mode = 'readwrite', { ask = true } = {}) {
    const t = testHook();
    if (t?.permission) return t.permission === 'granted';
    const opts = { mode };
    try {
        if (typeof handle.queryPermission !== 'function') return true;   // 没有这套接口的实现（老的 OPFS）：能拿到句柄就能写
        if (await handle.queryPermission(opts) === 'granted') return true;
        if (!ask) return false;
        return await handle.requestPermission(opts) === 'granted';
    } catch (e) {
        console.warn('问备份文件夹的权限失败', e?.name);
        return false;
    }
}

/**
 * 把一个备份文件写进文件夹，覆盖同名文件。
 *   1. 同名文件已经在：先改名成「…-上一份」（handle.move；更早的上一份先删掉）。move 不可用就跳过这一步——不为它整份复制大文件。
 *   2. createWritable() 写新文件。它写的是一个临时文件（Chromium 叫 xxx.crswap），close 时才原子地替换成目标文件：
 *      写到一半失败 / 关页面 = 临时文件被丢掉，目标文件不会是半截的。
 *   3. Blob 用 blob.stream().pipeTo(writable) 流式写：几百 MB 的 zip 不会在内存里再拷一份（zip 本身也是由 IndexedDB 里的音频 Blob 拼起来的，不全在内存里）。
 * 不抛错：失败返回 {ok: false, why}（给人看的原因），调用方退回普通下载。
 * @param {FileSystemDirectoryHandle} handle
 * @param {string} name   固定文件名（undatedName 之后的）
 * @param {Blob} blob
 * @returns {Promise<{ok: true, name: string, bytes: number, dir: string, kept: boolean} | {ok: false, why: string}>}
 */
export async function writeToDir(handle, name, blob) {
    try {
        if (!await dirPermission(handle, 'readwrite')) return { ok: false, why: '没有得到这个文件夹的读写权限' };
        let kept = false;
        let old = null;
        try { old = await handle.getFileHandle(name); } catch (e) { if (e?.name !== 'NotFoundError' && e?.name !== 'TypeMismatchError') throw e; }
        if (old && typeof old.move === 'function') {
            const prev = previousName(name);
            let cleared = true;
            try { await handle.removeEntry(prev); } catch (e) { if (e?.name !== 'NotFoundError') { cleared = false; console.warn('删不掉更早的上一份', e?.name); } }
            if (cleared) {
                try { await old.move(prev); kept = true; } catch (e) { console.warn('把上一份改名失败（照样覆盖写）', e?.name); }
            }
        }
        const fail = testHook()?.failWrite;
        if (fail) throw new DOMException('测试：模拟写失败', fail);
        const fh = await handle.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        // pipeTo 成功时会 close（这时才替换目标文件），出错时会 abort（临时文件丢掉）
        try { await blob.stream().pipeTo(w); } catch (e) { try { await w.abort(); } catch { /* 已经中止 */ } throw e; }
        return { ok: true, name, bytes: blob.size, dir: handle.name, kept };
    } catch (e) {
        console.warn('写备份文件夹失败', e?.name, e?.message);
        return { ok: false, why: destErrorText(e) };
    }
}

/**
 * 文件夹里认得出的备份文件（名字以 smalltalk-备份 开头的 .json / .json.gz / .zip），新的在前。需要读权限（没有就问）。
 * @param {FileSystemDirectoryHandle} handle
 * @returns {Promise<Array<{name: string, lastModified: number, size: number, file: File}>>}
 */
export async function listDirBackups(handle) {
    if (!await dirPermission(handle, 'read')) throw new DOMException('没有权限', 'NotAllowedError');
    const out = [];
    for await (const [name, entry] of handle.entries()) {
        if (entry.kind !== 'file' || !recognizeBackupName(name)) continue;
        try {
            const f = await entry.getFile();
            out.push({ name, lastModified: f.lastModified, size: f.size, file: f });
        } catch (e) { console.warn('读不了备份文件夹里的一个文件', name, e?.name); }
    }
    return sortBackupFiles(out);
}

/** 弹系统的选文件夹对话框（要在点击里调）。选好了记下来并返回句柄；取消 / 失败返回 null */
export async function pickDir() {
    const t = testHook();
    let handle = null;
    try {
        handle = t?.pick ? await t.pick() : await globalThis.showDirectoryPicker({ id: 'smalltalk-backup', mode: 'readwrite' });
    } catch (e) {
        if (e?.name !== 'AbortError') toast(`没能选择文件夹：${destErrorText(e)}`, 'error');
        return null;
    }
    if (!handle) return null;
    const prev = cached;
    cached = handle;
    // 换了一个文件夹：镜像关掉（要用户在新文件夹上重新开）。同一个文件夹（isSameEntry）不动
    if (prev && !(await prev.isSameEntry?.(handle).catch(() => false))) { try { await mirrorDirForgotten(); } catch { /* 无所谓 */ } }
    try { await idb('readwrite', os => os.put(handle, KEY)); } catch (e) {
        console.warn('记不住备份文件夹', e?.message ?? e);
        toast('这个浏览器记不住选的文件夹：刷新页面之前还能用，刷新后要重新选', 'error');
    }
    return handle;
}

// ───────────────────────────── 系统分享 ─────────────────────────────

/**
 * 这个浏览器能不能「发送到…」带文件：拿一个小的假备份文件问 canShare。
 * 注意（凭记忆，没在真机核对）：安卓 Chrome 据说只许分享一份白名单里的文件类型（图片、音视频、pdf、txt……），可能不含 .json / .gz / .zip，
 * 那样这里是 false、按钮不出现；iPhone Safari 不限类型。电脑上的无头 Edge 实测对 .json / .json.gz / .zip 都回答 true。
 * 所以真正发送前还要对实际那个文件再问一次（canShareFile）。
 */
export function shareAvailable() {
    try {
        return typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
            && !!navigator.canShare({ files: [new File(['{}'], `${NAME_PREFIX}.json`, { type: 'application/json' })] });
    } catch { return false; }
}

/** 对【实际那个文件】再问一次（.json.gz / .zip 在某些平台可能不行） */
export function canShareFile(file) {
    try { return typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [file] }); } catch { return false; }
}

/**
 * 「准备好了」对话框：生成备份是异步的（加密、压缩），生成完再调 share 可能已经过了点击的激活有效期，
 * 所以停下来让用户再点一次「发送」，在那次点击里调 navigator.share。
 *   发送成功 → 'shared'；用户在分享面板里取消（AbortError）→ 留在框里，可以再点或取消；别的错误 → 框里说原因，提供「改为下载」。
 *   「改为下载」→ 'download'（调用方下载）；取消 / Esc → 'cancelled'（不算备份过）。
 * @param {File} file
 * @returns {Promise<'shared'|'download'|'cancelled'>}
 */
export function askShare(file) {
    // 外壳：ui/dialog.js。Esc / 点遮罩 / 后退 / 取消 = 'cancelled'；分享面板开着的时候（忙）这些都不响应，三个按钮禁用，遮罩带 aria-busy
    const shell = openShell({ fk: 'bks-dialog', title: '备份准备好了', panelClass: 'bkx-panel', cancelValue: 'cancelled' });
    const { overlay, close } = shell;
    const note = h('p', { class: 'bkx-error', 'data-fk': 'bks-error', role: 'alert', hidden: true });
    const say = t => { note.textContent = t || ''; note.hidden = !t; };
    const cancelBtn = h('button', { type: 'button', 'data-fk': 'bks-cancel' }, '取消');
    const dlBtn = h('button', { type: 'button', 'data-fk': 'bks-download' }, '改为下载');
    const goBtn = h('button', { type: 'button', class: 'primary', 'data-fk': 'bks-send' }, '发送');
    shell.panel.append(
        h('div', { class: 'bk-body imp-body' },
            h('p', { class: 'imp-lead', 'data-fk': 'bks-lead' }, `${file.name}（${sizeText(file.size)}）。点「发送」选要存到哪里：iPhone 选「存储到文件」（可以存进 iCloud 云盘），安卓选网盘或文件管理器。`),
            h('p', { class: 'dim imp-note' }, '文件名每次都一样，存到同一个位置时会问要不要替换，替换就是只留最新的一份。'),
            note),
        h('div', { class: 'bk-foot' }, cancelBtn, dlBtn, goBtn));
    cancelBtn.addEventListener('click', () => { if (!shell.busy()) close('cancelled'); });
    dlBtn.addEventListener('click', () => { if (!shell.busy()) close('download'); });
    goBtn.addEventListener('click', async () => {
        if (shell.busy()) return;
        say('');
        shell.setBusy(true);
        try {
            await navigator.share({ files: [file] });
            close('shared');
            return;
        } catch (e) {
            if (e?.name === 'AbortError') say('没有发送（分享面板关掉了）。可以再点「发送」，或者改为下载。');
            else say(`发送失败（${e?.name === 'NotAllowedError' ? '浏览器不让发送这个文件' : String(e?.message ?? e).slice(0, 120)}）。可以点「改为下载」。`);
        }
        shell.setBusy(false);
    });
    document.body.append(overlay);
    goBtn.focus();
    return shell.result;
}

// ───────────────────────────── 「备份」页里的「备份文件夹」一节 ─────────────────────────────

/**
 * 没连备份文件夹时的「从文件夹恢复」（2026-12-11）：换了浏览器 / 网址（空存储）想从网盘文件夹取回数据，不用先答应往里写。
 * 只要读权限（mode: 'read'）；选到的句柄【不保存、不开镜像、不往里写任何东西】，用完就丢，接着走和已连文件夹时同一个 restoreFromDir。
 * 测试钩子：__smalltalkTestDest.pickRead（没有就用 pick）。
 */
async function pickDirForRestore() {
    const why = restoreBlocked();
    if (why) return void toast(why, 'error');
    const t = testHook();
    let handle = null;
    try {
        const p = t?.pickRead ?? t?.pick;
        handle = p ? await p() : await globalThis.showDirectoryPicker({ id: 'smalltalk-backup', mode: 'read' });
    } catch (e) {
        if (e?.name !== 'AbortError') toast(`没能选择文件夹：${destErrorText(e)}`, 'error');
        return;
    }
    if (handle) await restoreFromDir(handle);
}

/**
 * 「从备份文件夹恢复」：列出认得出的备份文件和镜像子文件夹，选一个交给现有的恢复流程（importBackupFile 吃 File；镜像走 restoreFromMirror）。
 * @param {FileSystemDirectoryHandle} [given]  从哪个文件夹读：不给 = 连着的备份文件夹；给 = 没连时临时选的那个（pickDirForRestore，只读、不保存）
 */
async function restoreFromDir(given) {
    const why = restoreBlocked();
    if (why) return void toast(why, 'error');
    const dir = given ?? await getDir();
    if (!dir) return;
    let files, mirrors = [];
    try { files = await listDirBackups(dir); } catch (e) { return void toast(`读不了备份文件夹「${dir.name}」：${destErrorText(e)}`, 'error'); }
    try { mirrors = await listMirrorFolders(dir); } catch (e) { console.warn('列不出镜像子文件夹', e?.name); }
    if (!files.length && !mirrors.length) return void toast(`备份文件夹「${dir.name}」里没有认得出的备份文件（名字以「${NAME_PREFIX}」开头的 .json / .json.gz / .zip），也没有镜像`, 'error');
    const f = await askPickFile(dir.name, files, mirrors);
    if (f?.mirror) await restoreFromMirror(f.mirror.handle);
    else if (f) await importBackupFile(f.file);
}

/** 选一个备份文件的小框：每行一个按钮（名字、修改时间、大小）。取消返回 null */
function askPickFile(dirName, files, mirrors = []) {
    // 外壳：ui/dialog.js（Esc / 点遮罩 / 后退 / 取消 = null）
    const { overlay, panel, close, result } = openShell({ fk: 'bkd-pick-dialog', title: '从备份文件夹恢复', cancelValue: null });
    const fmt = t => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
    const rows = files.map(f => h('button', { type: 'button', class: 'bkd-file', 'data-fk': 'bkd-file', 'data-name': f.name, onclick: () => close(f) },
        h('span', { class: 'bkd-file-name' }, f.name),
        h('span', { class: 'dim bkd-file-meta' }, `${fmt(f.lastModified)} · ${sizeText(f.size)}`)));
    // 镜像子文件夹（2026-12-08）：排在前面，用散文件恢复（最新）；读不通时自动退回它里面的每日整包
    rows.unshift(...mirrors.map(m => h('button', { type: 'button', class: 'bkd-file', 'data-fk': 'bkd-mirror', 'data-name': m.name, onclick: () => close({ mirror: m }) },
        h('span', { class: 'bkd-file-name' }, `镜像：${m.name}`),
        h('span', { class: 'dim bkd-file-meta' }, '散文件，最新；不含 API key'))));
    const cancel = h('button', { type: 'button', 'data-fk': 'bkd-pick-cancel', onclick: () => close(null) }, '取消');
    panel.append(
        h('div', { class: 'bk-body imp-body' },
            h('p', { class: 'imp-lead' }, `「${dirName}」里的备份，新的在前。选一个恢复（加密的会先问密码）：`),
            h('div', { class: 'bkd-files' }, ...rows)),
        h('div', { class: 'bk-foot' }, cancel));
    document.body.append(overlay);
    rows[0]?.focus();
    return result;
}

/**
 * 「备份」页里「自动散装备份所有」那一行（ui/backup.js backupSection 调；版式是 backup.js backupRow）。这个浏览器不支持 → null（没有这一行）。
 * 句柄要从小库里读（异步），所以先返回一个空壳，读到了再填。
 * 选了文件夹 = 开镜像（2026-12-09 用户定：没有单独的镜像开关，关掉靠「断开」）：pickDir 之后接着走 ui/mirror.js enableMirror（问子文件夹名 / 可以「接着用」）；
 * 那个框里点了取消，镜像就没开，状态行里有「开启自动备份」按钮（老用户：连着文件夹但镜像没开的也是这样，启动时不弹框）。
 */
export function destSection() {
    if (!dirAvailable()) return null;
    const box = h('div', { class: 'bkd-section', 'data-fk': 'bkd-section' });
    fillSection(box);
    return box;
}

/** 选好文件夹之后：镜像还没开就开（在这次点击里接着走，选文件夹时浏览器已经给了读写权限） */
async function pickAndMirror(redraw) {
    if (!await pickDir()) return;
    redraw();
    if (!await mirrorIsOn()) await enableMirror();
    redraw();
}

async function fillSection(box) {
    const dir = await getDir();
    const ro = persist.readOnly;
    // 重画页面上现在的那一行（不只是这个 box：「备份」页可能在选文件夹的途中整页重画过，旧的 box 已经不在页面上）
    const redraw = () => { const live = [...document.querySelectorAll('[data-fk="bkd-section"]')]; for (const b of live.length ? live : [box]) fillSection(b); };
    if (!dir) {
        box.replaceChildren(backupRow('bkd-row',
            h('div', null, '自动散装备份所有',
                h('div', { class: 'dim bkx-row-sub', 'data-fk': 'bkd-desc' }, '选一个文件夹（比如网盘 App 同步的文件夹），数据改了就自动按类别写成一个个文件；一键备份和完整备份也存进去')),
            // 没连也能直接从文件夹恢复（2026-12-11）：只读、不保存这个文件夹、不开自动备份
            h('button', { class: 'btn', 'data-fk': 'bkd-restore-pick', disabled: ro, title: ro ? (readOnlyText() ?? '这个标签页是只读的，不能恢复') : '选一个文件夹，从里面的备份或镜像恢复（只读，不会往里写，也不会开自动备份）',
                onclick: () => pickDirForRestore() }, '从文件夹恢复'),
            h('button', { class: 'btn', 'data-fk': 'bkd-pick', onclick: () => pickAndMirror(redraw) }, '选择备份文件夹')));
        return;
    }
    box.replaceChildren(
        backupRow('bkd-row',
            h('div', null, '自动散装备份所有',
                h('div', { class: 'dim bkx-row-sub', 'data-fk': 'bkd-name' }, `备份存到：「${dir.name}」`)),
            h('button', { class: 'btn', 'data-fk': 'bkd-restore', disabled: ro, title: ro ? (readOnlyText() ?? '这个标签页是只读的，不能恢复') : '列出这个文件夹里的备份和镜像，选一个恢复',
                onclick: () => restoreFromDir() }, '从备份文件夹恢复'),
            h('button', { class: 'btn', 'data-fk': 'bkd-change', onclick: () => pickAndMirror(redraw) }, '换一个'),
            h('button', { class: 'btn', 'data-fk': 'bkd-forget', title: '不再往这里存、自动备份关掉，文件夹里的文件不动', onclick: async () => { await forgetDir(); redraw(); } }, '断开')),
        mirrorBlock());
}
