// 镜像文件夹（2026-12-08，types.js「镜像文件夹」）：把数据按类别拆成一个个文件写进「备份文件夹」里本设备的子文件夹，改了哪个只重写哪个。
// 纯逻辑（哪些键、拆成哪些文件、文件名、指纹、清单、恢复时拼回键值）在 src/mirror.js；这里管：
//   · 变更通知 → 防抖 → 读存储 → 写文件（store.js setOnStoreChanged，只在写事务提交之后通知，监听方出错不冒到写入方）；
//   · 对账（启动时、开启时、「现在对账一遍」）、删除挪进「已删除」、改名跟着走、每日整包；
//   · 权限（启动时只查不问，没有就暂停等用户点）、失败退避、只读 / 停止保存 / 恢复中 / 生成中不写；
//   · 「备份文件夹」那一节里的开关和状态；从镜像恢复（拼回备份对象交给 importBackupFile，音乐和书拼成虚拟 zip 交给 importMedia）。
//
// 为什么不会拖慢 / 影响正常保存：store.js 只是在提交之后 queueMicrotask 调一下 onChanged，onChanged 只往一个 Set 里加键名、重设一个定时器；
// 真正的读存储、算指纹、写文件都在定时器到点之后另起的异步流程里，flushNow / save 从不等它；这里任何地方抛错都被接住，变成状态文字。
// 镜像只读存储（store.get / store.keys / 只读的 transact 快照），从不写主库。

import { store, setOnStoreChanged } from '../store.js';
import { h, toast, readDataUrl } from './dom.js';
import { persist, ui, readOnlyText } from './state.js';
import { openShell } from './dialog.js';
import { getDir, dirPermission, destKv, writeToDir } from './backup-dest.js';                 // 循环依赖：只在函数体里调用
import { restoreActive, restoreBlocked, importBackupFile, isBackupKey } from './backup.js';    // 同上
import { isPhoneBusy } from './phone/phone-gen.js';                                            // 同上
import { setSettingsBadge } from './phone/phone.js';                                           // 同上
import { exportImgSearchForBackup } from './phone/imgsearch-store.js';                         // 同上
import { exportEndpointsForBackup, backendKind, listEndpoints } from '../llm.js';
import { vaultInfo } from '../vault-state.js';   // 保险箱模式（纯模块）
import { buildBackup, endpointsForExport, exportSelfCheck, cleanBackupEndpoints, parseBackup } from '../backup.js';
// 加密的接口和 key（2026-12-11，只有网页版；见下面「加密的接口和 key」一节）
import { deriveBackupKey, encryptBackupWithKey, backupKeyProblem, cryptoAvailable, isEncryptedBackup, encryptedHeaderProblem } from '../backup-crypto.js';
import { selectionForBackup } from '../backup-selection.js';
import { confirmBox } from './dialog.js';
import { cleanBackupImgSearch } from '../phone-imgsearch.js';
import { compressionAvailable, gzipVerified, GzipError } from '../backup-gzip.js';
import { dataUrlToBlob, randomToken, toHex } from '../bytes.js';
import { REMIND_DAYS } from '../backup-remind.js';
import { normalizeMusicIndex } from '../music.js';
import { normalizeBookIndex, normalizeBookRecord, normalizeBookHighlights } from '../reading.js';
import { musicManifest, bookFileObject, MUSIC_MANIFEST, BOOKS_MANIFEST, seqName } from '../media-backup.js';
import {
    mirrorKind, itemsForKey, assignPath, pathKey, stemOf, safeRel, isReservedPath, itemLeak, normalizeManifest, trashPath, withSuffix,
    bundleDue, backoffMs, FAIL_PAUSE, defaultSubName, readmeText, classifyBinary, assembleEntries, imageTypeOfExt, safeStem, fallbackWant,
    MIRROR_FORMAT, ITEM_FORMAT, MIRROR_VERSION, MANIFEST_NAME, README_NAME, NOMEDIA_NAME, TRASH_DIR, BUNDLE_DIR, BUNDLE_NAME, BUNDLE_NAME_PLAIN, LEGACY_BUNDLE_NAMES, QUIET_MS, MAX_WAIT_MS, DAY_MS,
    KEYS_NAME, keysBackupObject, keysObjectHasKeys, vaultBackupObject,
} from '../mirror.js';

// ───────────────────────────── 测试钩子、时间 ─────────────────────────────

const T = () => globalThis.__smalltalkTestMirror ?? {};
const now = () => (typeof T().now === 'function' ? T().now() : Date.now());
const yieldNow = () => new Promise(r => setTimeout(r, 0));
const DEST_KEY = 'mirror';

// ───────────────────────────── 状态 ─────────────────────────────

/** 本机状态（小库 smalltalk-backupdest / 'mirror'）：{device, on?, sub?, lastOkAt?, lastBundleAt?, bundleTooBig?, dirty?, vaultKeys?（保险箱模式下带不带加密的 key）, vaultMark?（上次写进文件夹的是哪一份密文）} */
let cfg = null;
let man = null;          // 清单（这次会话里第一次写之前从子文件夹读进来）
let root = null;         // 设备子文件夹的句柄
const pending = new Set();
let firstAt = 0, timer = null, retryTimer = null, bundleTimer = null;
let running = false, again = false, againFull = false;
let fails = 0;
let stopped = false;     // 「清空所有数据」：之后什么都不做
let cancelReq = false;
let firstRun = false;
let inited = false;
let dirtyMem = false;
/** {state: 'off'|'ok'|'pending'|'writing'|'paused'|'error'|'readonly', done, total, why, retryAt} */
let status = { state: 'off', done: 0, total: 0, why: '', retryAt: 0 };
const debug = { writes: [], moves: [], removes: [], runs: 0, bundles: 0, skipped: [] };

/** 给浏览器测试看的：状态、本机状态、写过 / 挪过 / 删过的文件（相对路径） */
export function mirrorDebug() {
    return { status: { ...status }, cfg: cfg ? { ...cfg } : null, pending: [...pending], writes: [...debug.writes], moves: [...debug.moves], removes: [...debug.removes],
        runs: debug.runs, bundles: debug.bundles, skipped: [...debug.skipped], running, items: man ? Object.keys(man.items).length : 0 };
}

async function loadCfg() {
    if (cfg) return cfg;
    let v = null;
    try { v = await destKv.get(DEST_KEY); } catch (e) { console.warn('读不出镜像的设置', e?.message ?? e); }
    cfg = v && typeof v === 'object' ? { ...v } : {};
    if (typeof cfg.device !== 'string' || !cfg.device) cfg.device = randomToken().slice(0, 16);
    return cfg;
}
async function saveCfg() {
    if (stopped || !cfg) return;
    try { await destKv.set(DEST_KEY, cfg); } catch (e) { console.warn('记不住镜像的设置', e?.message ?? e); }
}

function setStatus(s) {
    status = { done: 0, total: 0, why: '', retryAt: 0, ...s };
    try { setSettingsBadge('backup', status.state === 'paused'); } catch { /* 手机还没建好 */ }
    for (const el of document.querySelectorAll('[data-fk="mirror-block"]')) renderStatus(el);
}

// ───────────────────────────── 启动、通知、防抖 ─────────────────────────────

/** app.js 启动就绪后调用一次（不 await、不挡启动） */
export async function initMirror() {
    if (inited) return;
    inited = true;
    setOnStoreChanged(onChanged);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSoon(); });
    window.addEventListener('pagehide', flushSoon);
    try {
        await loadCfg();
        if (!cfg.on || stopped) return;
        if (!await getDir()) { cfg.on = false; await saveCfg(); return; }   // 文件夹已经断开了
        setStatus({ state: 'pending' });
        // 启动时对账：所有进镜像的键 ∪ 清单里的键，指纹一样的跳过（第一次写文件前会读清单）
        await runNow({ full: true, verify: true });
    } catch (e) { console.warn('镜像启动出错（不影响别的）', e?.message ?? e); }
}

function onChanged(keys) {
    if (stopped || !cfg?.on) return;
    let any = false;
    for (const k of keys) if (mirrorKind(k)) { pending.add(k); any = true; }
    if (!any) return;
    dirtyMem = true;
    if (status.state === 'ok') setStatus({ state: 'pending' });
    schedule();
}

function schedule(delay = null) {
    if (stopped || !cfg?.on) return;
    const t = now();
    if (!firstAt) firstAt = t;
    const quiet = T().quietMs ?? QUIET_MS, max = T().maxMs ?? MAX_WAIT_MS;
    const wait = delay ?? Math.max(0, Math.min(quiet, firstAt + max - t));
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; runNow({}); }, wait);
}

/** 页面隐藏 / 关掉之前：有积压就马上写（写不完也没关系，下次打开时对账补上） */
function flushSoon() {
    if (stopped || !cfg?.on || !pending.size) return;
    clearTimeout(timer); timer = null;
    runNow({});
}

/** 现在能不能写：不能写时返回原因代号（'readonly' / 'busy'），能写返回 null */
function blocked() {
    if (persist.readOnly || persist.stopped) return 'readonly';
    let busy = false;
    try { busy = restoreActive() || ui.busy || ui.switching || isPhoneBusy(); } catch { busy = false; }
    return busy ? 'busy' : null;
}

// ───────────────────────────── 句柄、权限、清单 ─────────────────────────────

/** 设备子文件夹（没权限 / 没连 → null）。ask：没权限时问（要在用户点击里） */
async function ensureRoot({ ask = false } = {}) {
    const dir = await getDir();
    if (!dir || !cfg?.sub) return null;
    if (!await dirPermission(dir, 'readwrite', { ask })) return null;
    if (!root) {
        root = await dir.getDirectoryHandle(cfg.sub, { create: true });
        man = null;
    }
    if (!man) {
        let raw = null;
        try { raw = JSON.parse(await (await (await root.getFileHandle(MANIFEST_NAME)).getFile()).text()); } catch { raw = null; }
        man = normalizeManifest(raw, { device: cfg.device, name: cfg.sub });
    }
    return root;
}

async function dirOf(base, rel, create) {
    const segs = rel.split('/');
    const name = segs.pop();
    let d = base;
    for (const s of segs) d = await d.getDirectoryHandle(s, { create });
    return [d, name];
}

/** 写一个文件（createWritable 写临时文件、close 时原子替换：写到一半失败不会弄坏原文件） */
async function writeRel(rel, type, body) {
    const fail = T().failWrite;
    if (fail) throw new DOMException('测试：模拟写失败', fail);
    const [d, name] = await dirOf(root, rel, true);
    const fh = await d.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    try {
        if (type === 'blob') { await body.stream().pipeTo(w); }   // 流式写：音频不整个读进内存；pipeTo 成功时 close、失败时 abort
        else {
            await w.write(type === 'dataurl' ? (dataUrlToBlob(body) ?? new Blob([])) : body);
            await w.close();
        }
    } catch (e) { try { await w.abort(); } catch { /* 已经中止 */ } throw e; }
    debug.writes.push(rel);
}

async function fileAt(rel) {
    try { const [d, name] = await dirOf(root, rel, false); return await (await d.getFileHandle(name)).getFile(); } catch (e) {
        if (e?.name === 'NotFoundError' || e?.name === 'TypeMismatchError') return null;
        throw e;
    }
}

/** 设备子文件夹根目录放一个空 .nomedia（安卓相册不收录镜像里的图）。写不了（浏览器不让建 / 没权限）就悄悄算了：不抛、不计失败 */
async function ensureNoMedia() {
    try {
        if (T().failWrite) return;
        if (await fileAt(NOMEDIA_NAME)) return;
        const fh = await root.getFileHandle(NOMEDIA_NAME, { create: true });
        const w = await fh.createWritable();
        await w.close();
        debug.writes.push(NOMEDIA_NAME);
    } catch (e) { console.warn('镜像：没能写 .nomedia（忽略）', e?.name); }
}

/** 一个目录里现有的文件名（对账时「清单里有、磁盘上没有」的存在性检查用：每个目录只列一次，比一个个 getFile 快） */
async function namesIn(cache, dirRel) {
    if (cache.has(dirRel)) return cache.get(dirRel);
    const names = new Set();
    try {
        let d = root;
        if (dirRel) for (const s of dirRel.split('/')) d = await d.getDirectoryHandle(s, { create: false });
        for await (const [name, entry] of d.entries()) if (entry.kind === 'file') names.add(name);
    } catch (e) { if (e?.name !== 'NotFoundError' && e?.name !== 'TypeMismatchError') throw e; }
    cache.set(dirRel, names);
    return names;
}

async function removeRel(rel) {
    try { const [d, name] = await dirOf(root, rel, false); await d.removeEntry(name); debug.removes.push(rel); } catch (e) {
        if (e?.name !== 'NotFoundError' && e?.name !== 'TypeMismatchError') throw e;
    }
}

/** 挪进「已删除/<日期>/原路径」：复制过去再删原文件（File System Access 没有跨目录移动的通用办法）。原文件不在了就什么都不做 */
async function trashRel(rel) {
    const f = await fileAt(rel);
    if (!f) return;
    let dest = trashPath(rel, now()), n = 2;
    while (await fileAt(dest)) dest = withSuffix(trashPath(rel, now()), n++);
    const [d, name] = await dirOf(root, dest, true);
    const w = await (await d.getFileHandle(name, { create: true })).createWritable();
    try { await f.stream().pipeTo(w); } catch (e) { try { await w.abort(); } catch { /* 已经中止 */ } throw e; }
    await removeRel(rel);
    debug.moves.push(`${rel} → ${dest}`);
}

/**
 * 写清单。清单里的 device 是「这个子文件夹现在归哪台设备」：接着用别的设备的子文件夹时，它在交接完成之前一直是原来那台的
 * （runNow 看到它 ≠ 本机，就只做不删文件的全量对账）；只有一次全量对账完整做完才传 handover: true 改成本机。
 * 这样交接中途失败、刷新、关页面，下次接着按「不删」来，不会因为内存里的标志丢了就把别人的文件挪走。
 */
async function writeManifest({ handover = false } = {}) {
    if (!man.device || handover) man.device = cfg.device;
    man.format = MIRROR_FORMAT; man.v = MIRROR_VERSION; man.name = cfg.sub; man.at = now();
    await writeRel(MANIFEST_NAME, 'text', JSON.stringify(man, null, 1));
}

/** 清单里的子文件夹是不是还归别的设备（接着用、交接还没完成） */
const foreignManifest = () => !!(man && man.device && cfg?.device && man.device !== cfg.device);

/**
 * 目标路径上已经有的文件是不是「这个条目自己的旧版本」（可以直接覆盖）：
 *   JSON 信封 → 里面的 key 是同一个存储键；二进制 / 歌词 → 文件名里就是 id，路径一样就是同一条数据。
 * 不是（用户自己的文件、清单丢了的别的条目、别的设备写的另一张同名卡……）→ 先挪进「已删除」再写，绝不直接盖掉。
 */
async function isOwnFile(file, it) {
    if (it.type !== 'json') return true;
    if (file.size > 64 * 1024 * 1024) return false;
    try { const env = JSON.parse(await file.text()); return env?.format === ITEM_FORMAT && env.key === it.key; } catch { return false; }
}

// ───────────────────────────── 读存储 ─────────────────────────────

/** 本机所有 key（写文件前最后一道搜索用；只在这次写的流程里活着，不记日志） */
async function loadSecrets() {
    const out = [];
    try { for (const e of await exportEndpointsForBackup()) if (typeof e?.apiKey === 'string' && e.apiKey) out.push(e.apiKey); } catch { /* 读不到就只靠结构检查 */ }
    try { for (const e of await exportImgSearchForBackup()) if (typeof e?.apiKey === 'string' && e.apiKey) out.push(e.apiKey); } catch { /* 同上 */ }
    return out;
}

const SKIP = Symbol('skip');
/** 一个键现在的值。接口和图片搜索接口换成导出列表（itemsForKey 再去掉 key）；读不到它们 = SKIP（这次不动那个文件） */
async function readValue(key) {
    if (key === 'endpoints') {
        try { const l = endpointsForExport(await exportEndpointsForBackup()); return l.length ? l : undefined; } catch { return SKIP; }
    }
    if (key === 'imgsearch') {
        try { const l = await exportImgSearchForBackup(); return l.length ? l : undefined; } catch { return SKIP; }
    }
    return store.get(key);
}

// ───────────────────────────── 写一批 ─────────────────────────────

class Cancelled extends Error { constructor() { super('取消了'); this.name = 'Cancelled'; } }

/**
 * 处理一批键：每个键算出它的文件，和清单比指纹 / 路径，变了才写；这个键原来有、现在没有的文件挪进「已删除」（allowDelete 为假时只从清单里去掉）。
 * 卡的文件名变了（改名 / 撞名）→ 它的存档、变量也重算路径（跟着改名，不留两份）。
 */
async function processKeys(keys, { allowDelete = true, verify = false, progress = false, gone = new Set(), handover = false } = {}) {
    const secrets = await loadSecrets();
    const taken = new Map(Object.entries(man.items).map(([id, it]) => [pathKey(it.path), id]));
    const idsByKey = new Map();
    for (const [id, it] of Object.entries(man.items)) { if (!idsByKey.has(it.key)) idsByKey.set(it.key, []); idsByKey.get(it.key).push(id); }
    // 已经不在存储里的键先处理（先腾出它们占的文件名，接着用别人的子文件夹时新卡才拿得到原来的名字），然后是卡（存档的路径跟着卡名），再是别的
    const rank = k => (gone.has(k) ? -1 : k.startsWith('card:') ? 0 : k === 'global' ? 1 : 2);
    const queue = [...new Set(keys)].sort((a, b) => rank(a) - rank(b));
    const queued = new Set(queue);
    const ctx = {
        cardStem: cid => { const it = man.items[`card:${cid}`]; return it ? stemOf(it.path) : null; },
        cardName: cid => man.items[`card:${cid}`]?.nm ?? null,
    };
    let wrote = 0, sinceSave = 0;
    const dirCache = new Map();
    const leaks = [];
    // 单个文件写失败（2026-12-09）：不再整批中止——记下这个键（留在 pending 里下次再写）、接着写后面的，最后汇总成一次失败交给 runNow 的退避 / 暂停。
    // 例外：取消、权限没了（后面的文件也一定写不进去）照旧整批中止；key 泄漏的检查本来就是「不写这个、接着写别的」
    const failedKeys = new Set();
    let firstErr = null;
    const fileFailed = (key, e) => {
        if (e instanceof Cancelled || e?.name === 'NotAllowedError' || e?.name === 'SecurityError') throw e;
        failedKeys.add(key);
        firstErr ??= e;
        console.warn('镜像：一个文件没写进去（接着写别的）', e?.name, e?.message);
    };
    for (let i = 0; i < queue.length; i++) {
        if (cancelReq || stopped) throw new Cancelled();
        const key = queue[i];
        const value = await readValue(key);
        if (value === SKIP) continue;
        const items = itemsForKey(key, value, ctx);
        const seen = new Set();
        for (const it of items) {
            const cur = man.items[it.id];
            let path = assignPath(it.id, it.want, man.items, taken);
            if (!safeRel(path) || isReservedPath(path)) {
                // 名字怎么都安全不了（safeStem 按字节截过，正常走不到）：换成按 id 起的名字，不跳过
                debug.skipped.push(path);
                const fb = fallbackWant(it.want, it.id);
                it.want = fb;
                path = assignPath(it.id, fb, man.items, taken);
                if (!safeRel(path)) continue;
            }
            seen.add(it.id);
            const oldStem = cur ? stemOf(cur.path) : null;
            try {
                let same = cur && cur.path === path && cur.fp === it.fp;
                // 启动对账 / 「现在对账一遍」：文件被人删了（比如在安卓相册里删了图）就补写
                if (same && verify) {
                    const i = path.lastIndexOf('/');
                    if (!(await namesIn(dirCache, i < 0 ? '' : path.slice(0, i))).has(path.slice(i + 1))) same = false;
                }
                if (!same) {
                    const leak = itemLeak(it, secrets);
                    if (leak) { leaks.push(path); console.error('镜像：这个文件没写（安全检查没通过）', leak); continue; }
                    // 目标路径上已经有文件、又不是这个条目原来的那个：不是它自己的旧版本就先挪进「已删除」（接着用别人的子文件夹、清单丢了、用户放了同名文件）
                    if (!cur || pathKey(cur.path) !== pathKey(path)) {
                        const there = await fileAt(path);
                        if (there && !await isOwnFile(there, it)) await trashRel(path);
                    }
                    await writeRel(path, it.type, it.body);
                    // 改名：旧文件挪进「已删除」（以前是直接删掉）
                    if (cur && pathKey(cur.path) !== pathKey(path)) { await trashRel(cur.path); }
                    if (cur && taken.get(pathKey(cur.path)) === it.id) taken.delete(pathKey(cur.path));
                    taken.set(pathKey(path), it.id);
                    man.items[it.id] = { key, path, want: it.want, fp: it.fp, at: now(), ...(it.card ? { card: it.card } : {}) };
                    wrote++; sinceSave++;
                } else if (cur.want !== it.want) {
                    cur.want = it.want;
                }
            } catch (e) { fileFailed(key, e); continue; }
            if (key.startsWith('card:') && it.id === key) {
                man.items[it.id].nm = typeof value?.card?.name === 'string' ? value.card.name : '';
                // 卡的文件名主体变了：存档的文件夹、变量文件名跟着变
                if (oldStem !== null && oldStem !== stemOf(path)) {
                    const cid = value.id;
                    for (const [id, x] of Object.entries(man.items)) if (x.card === cid && !queued.has(x.key)) { queue.push(x.key); queued.add(x.key); void id; }
                }
            }
            if (sinceSave >= 25) { await writeManifest(); sinceSave = 0; }
        }
        for (const id of idsByKey.get(key) ?? []) {
            if (seen.has(id) || !man.items[id]) continue;
            const old = man.items[id];
            if (allowDelete) {
                // 挪不动：条目留在清单里（下次再挪），文件名也还占着
                try { await trashRel(old.path); wrote++; } catch (e) { fileFailed(key, e); continue; }
            }
            if (taken.get(pathKey(old.path)) === id) taken.delete(pathKey(old.path));
            delete man.items[id];
            sinceSave++;
        }
        if (progress) setStatus({ state: 'writing', done: i + 1, total: queue.length });
        await yieldNow();   // 让出主线程：几百个存档也不卡界面
        if (T().slowMs) await new Promise(r => setTimeout(r, T().slowMs));   // 测试 / 截图看「正在写」用
    }
    // 交接（接着用别的设备的子文件夹）：这次全量对账一个文件都没失败，才把清单改成归本机
    await writeManifest({ handover: handover && !failedKeys.size });
    if (failedKeys.size) throw Object.assign(firstErr instanceof Object ? firstErr : new Error(String(firstErr)), { failedKeys: [...failedKeys] });
    if (leaks.length) throw Object.assign(new Error(`有 ${leaks.length} 个文件里出现了和 API key 一样的文字，为了安全没有写`), { leak: true });
    return wrote;
}

/**
 * 跑一次：full = 对账（所有进镜像的键 ∪ 清单里的键）；否则只写攒着的键。之后看每日整包。
 * 同一时间只跑一个；跑的时候又来了 → 跑完再来一遍。
 */
async function runNow({ full = false, allowDelete = true, verify = false, ask = false } = {}) {
    if (stopped || !cfg?.on) return;
    if (running) { again = true; againFull ||= full; return; }
    const why = blocked();
    if (why === 'readonly') { setStatus({ state: 'readonly' }); return; }
    if (why === 'busy') { clearTimeout(retryTimer); retryTimer = setTimeout(() => runNow({ full, allowDelete, verify }), T().busyMs ?? 2000); return; }
    running = true;
    debug.runs++;
    let keys = [], gone = new Set(), handover = false;
    try {
        if (!await ensureRoot({ ask })) { setStatus({ state: 'paused', why: 'permission' }); return; }
        // 子文件夹还归别的设备（「接着用」了别人的镜像、交接还没完成——标志在清单里，刷新 / 失败重试都还在）：
        // 不管是哪条路进来的（启动、开启、失败重试、跑完再来一遍、攒着的改动），一律做一次不删任何文件的全量对账，做完才交接
        if (full) await ensureNoMedia();
        if (foreignManifest()) { full = true; allowDelete = false; handover = true; }
        if (full) {
            const all = (await store.keys('')).filter(k => mirrorKind(k));
            // 对账前的保险：存储里一张卡都没有、清单里却有卡 → 这次不挪任何东西进「已删除」（多半是数据被清掉了，那时最需要这些文件）
            const noCards = !all.some(k => k.startsWith('card:')) && Object.values(man.items).some(it => it.key.startsWith('card:'));
            if (noCards) allowDelete = false;
            keys = [...new Set([...all, 'endpoints', 'imgsearch', ...Object.values(man.items).map(it => it.key), ...pending])];
            const live = new Set([...all, 'endpoints', 'imgsearch']);
            gone = new Set(keys.filter(k => !live.has(k)));
        } else {
            keys = [...pending];
        }
        pending.clear();
        firstAt = 0;
        if (keys.length) {
            if (full || keys.length > 20) setStatus({ state: 'writing', done: 0, total: keys.length });
            const wrote = await processKeys(keys, { allowDelete, verify, gone, handover, progress: full || keys.length > 20 });
            if (wrote) dirtyMem = true;
        } else if (handover) {
            await writeManifest({ handover: true });
        }
        if (dirtyMem) { cfg.dirty = true; dirtyMem = false; }
        await maybeBundle();
        // 加密的接口和 key（只有网页版、设了密码才写；没变就跳过）。失败照镜像的失败处理（退避 / 暂停），但不把刚写好的散文件的键重新排进待写
        try { await writeKeysFile(); } catch (e) {
            if (e instanceof Cancelled) throw e;
            throw Object.assign(e instanceof Error ? e : new Error(String(e)), { failedKeys: [] });
        }
        fails = 0;
        cfg.lastOkAt = now();
        firstRun = false;
        await saveCfg();
        setStatus({ state: pending.size ? 'pending' : 'ok' });
    } catch (e) {
        if (e instanceof Cancelled) {
            for (const k of keys) pending.add(k);
            if (!cfg?.on) { pending.clear(); return; }   // 断开了文件夹（mirrorDirForgotten）：什么都不留
            if (firstRun && !stopped) { firstRun = false; cfg.on = false; pending.clear(); await saveCfg(); setStatus({ state: 'off' }); toast('镜像已取消（已经写进去的文件留着）'); redrawBlocks(); }
            return;
        }
        // 只有部分文件没写进去（processKeys 汇总的 failedKeys）：只把那些键留在 pending，别的已经写好了
        if (!stopped && cfg?.on) for (const k of (Array.isArray(e?.failedKeys) ? e.failedKeys : keys)) pending.add(k);
        if (!cfg?.on) return;
        fails++;
        const text = e?.leak ? e.message : errText(e);
        console.warn('镜像写入失败（不影响正常保存）', e?.name, e?.message);
        if (fails >= FAIL_PAUSE || e?.name === 'NotAllowedError' || e?.name === 'SecurityError') {
            setStatus({ state: 'paused', why: text });
        } else {
            const wait = T().backoffMs ?? backoffMs(fails);
            setStatus({ state: 'error', why: text, retryAt: now() + wait });
            clearTimeout(retryTimer);
            retryTimer = setTimeout(() => runNow({ full: true }), wait);
        }
    } finally {
        running = false;
        cancelReq = false;
        armBundleTimer();
        if (again && !stopped && cfg?.on) { const f = againFull; again = false; againFull = false; if (f) runNow({ full: true }); else schedule(); }
    }
}

function errText(e) {
    switch (e?.name) {
        case 'NotAllowedError': case 'SecurityError': return '没有这个文件夹的读写权限了';
        case 'NotFoundError': return '找不到这个文件夹了（可能被删了、改名了，或者网盘没挂上）';
        case 'QuotaExceededError': return '磁盘空间不够';
        case 'NoModificationAllowedError': return '文件正被别的程序占用，或者文件夹是只读的';
        case 'InvalidStateError': return '文件夹的状态变了';
        default: return `写入失败（${String(e?.message ?? e).slice(0, 100)}）`;
    }
}

// ───────────────────────────── 每日整包 ─────────────────────────────

function armBundleTimer() {
    clearTimeout(bundleTimer);
    bundleTimer = null;
    // 上一次失败了（fails > 0，含已经「暂停」）就不排：否则整包到期时这里每 1 秒重跑一次，绕过失败退避和暂停，永不停。
    // 重试归 runNow 里的退避定时器 / 用户点「继续」管，成功后 fails 归零，这里自然会再排上。
    if (stopped || !cfg?.on || !cfg.dirty || fails > 0) return;
    const day = T().dayMs ?? DAY_MS;
    const wait = cfg.lastBundleAt ? Math.max(1000, cfg.lastBundleAt + day - now()) : 1000;
    bundleTimer = setTimeout(() => { bundleTimer = null; runNow({}); }, Math.min(wait, 2 ** 31 - 1));
}

/** 一个事务里读出这些键的值（同 ui/backup.js readSnapshot：只读的 transact） */
async function readSnapshot(keys) {
    let values = [];
    await store.transact(keys, v => { values = v; return []; });
    return Object.fromEntries(keys.map((k, i) => [k, values[i]]));
}

async function maybeBundle() {
    if (!bundleDue({ lastAt: cfg.lastBundleAt ?? 0, dirty: !!cfg.dirty, now: now(), dayMs: T().dayMs ?? DAY_MS })) return;
    const keys = await store.keys('');
    const entries = await readSnapshot(keys.filter(isBackupKey));
    const { backup } = buildBackup(entries, { now: new Date(now()) });
    const secrets = await loadSecrets();
    try { const eps = cleanBackupEndpoints(endpointsForExport(await exportEndpointsForBackup()), { allowKeys: false }); if (eps.length) backup.endpoints = eps; } catch { /* 读不到接口：整包里不带 */ }
    try { const iss = cleanBackupImgSearch(await exportImgSearchForBackup(), { allowKeys: false }); if (iss.length) backup.imgSearch = iss; } catch { /* 同上 */ }
    let text = JSON.stringify(backup);
    const why = exportSelfCheck(text, { encrypted: false, hasKeys: false, secrets });
    if (why) throw Object.assign(new Error(`每日整包没通过安全检查（${why}），没有写`), { leak: true });
    const gz = compressionAvailable();
    let blob;
    try { blob = gz ? new Blob([await gzipVerified(text)], { type: 'application/gzip' }) : new Blob([text], { type: 'application/json' }); } catch (e) {
        if (!(e instanceof GzipError) || e.code !== 'too-big-to-restore') throw e;
        // 整包大到以后恢复不了（2026-12-31）：不写（文件夹里原来那份留着）。【不算镜像失败】：散文件已经写好、恢复用的就是它们，
        // 抛出去会让整个镜像退避、暂停，后面「接口和 key」那一份也写不成。记一笔给状态行说，明天有改动再试（每次都要把全部数据读一遍，不能一直试）
        console.warn('每日整包没有写：', e.message);
        cfg.bundleTooBig = true;
        cfg.lastBundleAt = now();
        cfg.dirty = false;
        return;
    }
    text = null;
    const dir = await root.getDirectoryHandle(BUNDLE_DIR, { create: true });
    const fail = T().failWrite;
    if (fail) throw new DOMException('测试：模拟写失败', fail);
    const w = await writeToDir(dir, gz ? BUNDLE_NAME : BUNDLE_NAME_PLAIN, blob);   // 覆盖写、旧的改名成「-上一份」
    if (!w.ok) throw new Error(`每日整包没写进去（${w.why}）`);
    debug.bundles++;
    delete cfg.bundleTooBig;
    cfg.lastBundleAt = now();
    cfg.dirty = false;
}

// ───────────────────────────── 加密的接口和 key（2026-12-11，只有网页版） ─────────────────────────────
//
// 为什么：镜像是明文、常被网盘同步上云，所以散文件和每日整包里绝不写 key；可用户换浏览器 / 换网址后从文件夹恢复时，想让接口和 key 一起回来。
// 做法（用户同意的）：设一次密码 → 本机只存一把由密码推导出的【不可导出】钥匙 + 盐 + 迭代次数（backup-crypto.js deriveBackupKey），【不存密码】；
//   之后跟着镜像的正常节奏，接口 / key / 正在用的模型变了就悄悄用这把钥匙重新加密、写设备子文件夹里的 KEYS_NAME（每次新的随机 IV），不再问；
//   恢复时输一次密码（现成的 decryptBackup 照文件头里的盐重新推导）。文件格式和「完整备份」的加密容器完全一样。
// 只在网页版：本地版的 key 在服务端，页面拿不到（exportEndpointsForBackup 不给 apiKey），这一行不显示、不写。
// 钥匙记录存在小库 smalltalk-backupdest 的 'mirrorkeys'（data-inventory.js STORE_KEYS.mirrorKeys）：不进备份、不进镜像、不在 localStorage。
//   「断开」/「换一个」文件夹时【留着】：重新连上、开了镜像就接着写（不用再设一遍密码，简单）；「清空所有数据」「不再备份 key」时删掉。
// 「变没变」：不存明文 key、也不存它的可逆形式——把要加密的内容用一把【这次打开页面时随机生成、不可导出】的 HMAC 钥匙算个摘要，只留在内存里比较。
//   刷新页面后摘要没了，于是每次打开页面后的第一轮会重写一次这个小文件（简单，代价可以忽略）。
// 明文（带 key 的对象和它的 JSON）只活在 writeKeysFile 的局部变量里，用完置空；不进日志、不进提示、不挂在任何全局对象上。

const MAX_KEYS_FILE = 32 * 1024 * 1024;   // KEYS_NAME 最多读多大（正常几十 KB）
const KEYS_KV = 'mirrorkeys';
let keysRec;              // undefined = 还没读；null = 没设；否则 {key: CryptoKey（不可导出）, salt, iterations}
let keysDigest = null;    // 上次写进文件的内容的 HMAC（十六进制，只在内存里）
let hmacKey = null;       // 这次页面会话的随机 HMAC 钥匙（不可导出，只在内存里）
// 这次页面会话里已经核对过「文件夹里原有那份是不是本机这把钥匙写的」的设备子文件夹句柄（换文件夹 / 接着用别人的子文件夹时 root 会换成新的句柄，就要重新核对）。
// 为什么要核对：接着用别的设备的子文件夹、或换了文件夹时，那里原有的加密文件可能是别的密码写的、甚至是唯一一份 key 备份（比如恢复时点了「跳过」），
// 不能一上来就直接盖掉。判断办法：读它的容器头，kdf.salt 和本机钥匙记录的盐一样 = 本机这把写的（直接覆盖）；不一样或读不出头 = 别人的，先挪进「已删除」再写。
// 盐是设密码时随机生成的 16 字节，两次设密码撞上的概率可以忽略。「已删除」里多一份密文不算泄露。
let keysCheckedRoot = null;

/** 这个页面能不能用「加密的接口和 key」（另设密码的那套）：网页版 + 有 WebCrypto，而且主页面有明文 key 可加密 */
async function keysCapable() {
    // 保险箱模式：主页面根本没有明文 key，走下面「锁屏密码加密过的 key」那一套（writeVaultFile），不用 mirrorkeys
    if (vaultInfo.mode === 'vault') return false;
    try { return cryptoAvailable() && await backendKind() === 'direct'; } catch { return false; }
}

async function loadKeysRec() {
    if (keysRec !== undefined) return keysRec;
    let v = null;
    try { v = await destKv.get(KEYS_KV); } catch (e) { console.warn('读不出加密钥匙的记录', e?.name); }
    // 读回来的记录不对（不是不可导出的 AES-GCM 钥匙……）就当没设：绝不拿一把来路不明的钥匙去加密
    if (keysRec === undefined) keysRec = v && !backupKeyProblem(v) ? v : null;
    return keysRec;
}

async function digestOf(text) {
    hmacKey ??= await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(text)));
    return toHex(sig);
}

/** 要加密的内容（带 key）：接口（endpointsForExport 的形状）、图片搜索接口、正在用的接口 + 模型（selection，同完整备份）。读不到接口列表就抛（这次不写） */
async function keysPayload() {
    const endpoints = endpointsForExport(await exportEndpointsForBackup());
    let imgSearch = [];
    try { imgSearch = await exportImgSearchForBackup(); } catch { imgSearch = []; }
    let selection = null;
    if (endpoints.length) {
        try {
            const g = await store.get('global'), phone = await store.get('phone');
            selection = selectionForBackup({ chat: g?.chatModel, memory: g?.memory?.modelRef, phone: phone?.modelRef }, await listEndpoints(), endpoints);
        } catch { selection = null; }
    }
    return { endpoints, imgSearch, selection };
}

/**
 * runNow 每轮跑一次（写完散文件、每日整包之后）：网页版、设了密码、内容变了（或文件不在了）才写。
 * 设 / 改密码后把 keysDigest 清空，下一轮就一定重写。失败抛出，交给 runNow 的失败处理；摘要没更新，下一轮再写。
 */
async function writeKeysFile() {
    if (vaultInfo.mode === 'vault') return writeVaultFile();
    if (!await keysCapable()) return;
    const rec = await loadKeysRec();
    if (!rec) {
        // 明文模式、没设镜像密码：文件夹里要是留着保险箱模式写的那种（「不再加密」之后），它不会再更新，恢复时会拿旧的接口盖过新的 → 挪进「已删除」。
        // 设了镜像密码的走下面：第一次写时盐对不上，同样先挪走
        if (await vaultInFile(await fileAt(KEYS_NAME))) { await trashRel(KEYS_NAME); redrawBlocks(); }
        return;
    }
    // 这个子文件夹这次还没核对过（刚打开页面、换了文件夹、接着用了别人的）：不管内容变没变都要走到下面的核对 + 写
    if (keysCheckedRoot !== root) keysDigest = null;
    let p = await keysPayload();
    let text = JSON.stringify([p.endpoints, p.imgSearch, p.selection]);
    const dg = await digestOf(text);
    text = null;
    if (dg === keysDigest && await fileAt(KEYS_NAME)) { p = null; return; }
    const at = new Date(now());
    let obj = keysBackupObject({ ...p, now: at });
    p = null;
    const hasKeys = keysObjectHasKeys(obj);
    const secrets = await loadSecrets();
    let plain = JSON.stringify(obj);
    const file = await encryptBackupWithKey(plain, rec, { hasKeys, now: at, compress: compressionAvailable() });
    plain = null;
    const out = JSON.stringify(file);
    // 写之前最后一道（同完整备份的导出自检）：必须是只有已知头部 + 密文的容器，头部里搜不到任何 key
    const why = exportSelfCheck(out, { encrypted: true, hasKeys, secrets, plain: obj });
    obj = null;
    if (why) throw Object.assign(new Error(`加密的接口和 key 没通过安全检查（${why}），没有写`), { leak: true });
    // 这次会话里第一次写这个子文件夹：原有的那份不是本机这把钥匙写的 → 先挪进「已删除」，不直接盖掉（见 keysCheckedRoot 的注释）
    if (keysCheckedRoot !== root) {
        const there = await fileAt(KEYS_NAME);
        if (there && await keysFileSalt(there) !== rec.salt) await trashRel(KEYS_NAME);
        keysCheckedRoot = root;
    }
    await writeRel(KEYS_NAME, 'text', out);
    // 写的途中用户点了「不再备份 key」或改了密码：这份是旧钥匙加密的，删掉（改了密码的话下一轮用新钥匙重写）
    if (keysRec !== rec) { await removeRel(KEYS_NAME); keysDigest = null; return; }
    keysDigest = dg;
}

// ── 保险箱模式（给 key 设了密码，2026-12-31，types.js「补记：保险箱模式的备份（带密文 key）」）──
// 同一个文件 KEYS_NAME，内容换成锁屏密码加密过的那份密文原样（mirror.js vaultBackupObject），不用另设密码、不碰 mirrorkeys。密文只进这一个文件。
// 开关记在本机状态 cfg.vaultKeys；没点过 = 看这台设备以前设没设过镜像的加密密码（设过 = 本来就在备份 key，设锁屏密码不该让它停下；没设过 = 照旧不带，等用户点）。

async function vaultKeysOn() {
    await loadCfg();
    return typeof cfg?.vaultKeys === 'boolean' ? cfg.vaultKeys : !!(await loadKeysRec());
}

/** 文件夹里那个 key 文件要是保险箱模式写的那种（带 vault），返回里面的密文；没有文件 / 不是那种 / 读不出 = null */
async function vaultInFile(file) {
    try { return (file && file.size <= MAX_KEYS_FILE && JSON.parse(await file.text())?.vault) || null; } catch { return null; }
}

/** 一份密文的记号：每次重新加密正文、每次改密码，对应的随机 iv 都会换，所以记号一样 = 同一份。不是秘密 */
const vaultMark = v => [v?.vaultId, v?.body?.iv, v?.wraps?.[0]?.iv].join('/');

/**
 * 忘掉「上次往文件夹里写的是哪一份」（ui/backup.js 恢复备份、可能收下一份更旧的密文之前调）：
 * 之后第一次写，文件里的密文只要和本机的不一样，就先挪进「已删除」
 */
export async function forgetVaultMark() {
    await loadCfg();
    if (!cfg?.vaultMark) return;
    delete cfg.vaultMark;
    await saveCfg();
}

/**
 * 能不能直接盖掉文件夹里原有的那份：里面的密文和本机现在的一样，或者正是本机自己上次写的那份（cfg.vaultMark，之后本机又改过接口）。
 * 别的一律先挪进「已删除」——只看 vaultId 不行：同一份备份恢复出来的两台设备 vaultId 相同，文件里的可能比本机的新（多了后来加的 key）。
 * 本机自己写的要认出来，是因为每次改接口、每次拉模型列表密文都会变，全挪的话「已删除」里会越堆越多。
 */
async function canReplaceKeysFile(file, mine) {
    const v = await vaultInFile(file);
    if (!v) return false;
    if (JSON.stringify(v) === JSON.stringify(mine)) return true;
    return v.vaultId === mine.vaultId && !!cfg?.vaultMark && cfg.vaultMark === vaultMark(v);
}

async function writeVaultFile() {
    if (!await vaultKeysOn()) return;
    if (keysCheckedRoot !== root) keysDigest = null;
    const vm = await import('../vault-backup.js');
    const { readPublicEndpoints } = await import('../llm-vault.js');
    // 密文、公开缓存、正在用的模型：一个事务里读，保证互相对得上
    const keys = [...vm.VAULT_BACKUP_KEYS, 'global', 'phone'];
    const snap = await readSnapshot(keys);
    const v = vm.vaultForBackup(vm.VAULT_BACKUP_KEYS.map(k => snap[k]));
    if (!v || v.why) { if (v) console.warn('镜像：加密的 key 没写', v.why); return; }
    // 设密码没做完（明文和密文并存）：密文可能缺最近新加的接口和 key，先不写，文件夹里原来那份留着；下次在锁屏上解锁补完后再写
    if (v.pending) return;
    const selection = selectionForBackup({ chat: snap.global?.chatModel, memory: snap.global?.memory?.modelRef, phone: snap.phone?.modelRef },
        readPublicEndpoints(snap.endpoints), v.vaultList.endpoints);
    const dg = await digestOf(JSON.stringify(['vault', v.vault, v.vaultList, selection]));
    if (dg === keysDigest && await fileAt(KEYS_NAME)) return;
    const out = JSON.stringify(vaultBackupObject({ vault: v.vault, vaultList: v.vaultList, selection, now: new Date(now()) }));
    // 结构检查：不许有 apiKey 字段（主页面本来就没有明文 key，这是防我们自己写错）
    const why = exportSelfCheck(out, { encrypted: false, hasKeys: false, secrets: await loadSecrets() });
    if (why) throw Object.assign(new Error(`加密的接口和 key 没通过安全检查（${why}），没有写`), { leak: true });
    // 每次写都看一眼现有的（不只是这次会话的第一次）：文件夹是同步盘时，别的设备随时可能写进来一份
    const there = await fileAt(KEYS_NAME);
    if (there && !await canReplaceKeysFile(there, v.vault)) await trashRel(KEYS_NAME);
    keysCheckedRoot = root;
    await writeRel(KEYS_NAME, 'text', out);
    // 写的途中用户点了「不再备份 key」：删掉
    if (cfg && !await vaultKeysOn()) { await removeRel(KEYS_NAME); keysDigest = null; return; }
    keysDigest = dg;
    if (cfg) { cfg.vaultMark = vaultMark(v.vault); await saveCfg(); }
}

/** 保险箱模式下「一起备份」/「不再备份 key」。关 = 记下选择、删掉文件夹里的文件；本机的 mirrorkeys 不动 */
async function setVaultKeys(on) {
    if (persist.readOnly || persist.stopped) return void toast(readOnlyText() ?? '这个标签页是只读的', 'error');
    if (!on && !await confirmBox(`会删掉文件夹里的「${KEYS_NAME}」，之后自动备份里就不带接口的 key 了（别的文件照旧）。`, { title: '不再备份 key', ok: '删掉', danger: true })) return;
    await loadCfg();
    cfg.vaultKeys = on;
    keysDigest = null;
    await saveCfg();
    redrawBlocks();
    if (on) { await runNow({ ask: true }); return; }
    let why = '';
    try {
        if (!await ensureRoot({ ask: true })) why = '没有这个文件夹的读写权限';
        else { await removeRel(KEYS_NAME); if (await fileAt(KEYS_NAME)) why = '删了但它还在'; }
    } catch (e) { why = errText(e); }
    if (why) toast(`之后不再备份 key，但文件夹里的「${KEYS_NAME}」还在（${why}）：可以自己到文件夹里删掉它`, 'error');
    else toast(`不再备份 key：文件夹里的「${KEYS_NAME}」删掉了`);
}

/** 一个加密文件头里的盐（读不出 / 不是我们的加密容器 = null）。只读明文头部，不解密 */
async function keysFileSalt(file) {
    try {
        if (file.size > 16 * 1024 * 1024) return null;
        const o = JSON.parse(await file.text());
        return isEncryptedBackup(o) && !encryptedHeaderProblem(o) ? o.kdf.salt : null;
    } catch { return null; }
}

/** 镜像开着时，设备子文件夹里有没有【别的镜像密码写的】加密文件（本机没设密码时，状态行要如实说「这里有一份别人的」）。保险箱模式写的那种不算：这一轮就会被挪走。只查不问权限 */
async function keysFileThere() {
    try {
        if (!cfg?.on || !await ensureRoot({ ask: false })) return false;
        const f = await fileAt(KEYS_NAME);
        return !!f && !await vaultInFile(f);
    } catch { return false; }
}

/**
 * 设 / 改密码的框：两个 type="password" 的框（至少 8 位、两遍一样），确认后在框里推导钥匙（PBKDF2 60 万次，手机上一两秒）。
 * 返回 deriveBackupKey 的结果（钥匙记录）；取消返回 null。不管怎么关的，两个框都先清空（密码不留在 DOM 里）。
 */
function askKeysPassword(changing) {
    const shell = openShell({ fk: 'mirror-keys-dialog', title: changing ? '改密码' : '设置密码', panelClass: 'bkx-panel', cancelValue: null });
    const pw = (fk, label) => h('input', { type: 'password', class: 'bkx-pw', 'data-fk': fk, 'aria-label': label, autocomplete: 'new-password', autocapitalize: 'off' });
    const p1 = pw('mirror-keys-pw1', '密码'), p2 = pw('mirror-keys-pw2', '再输一遍');
    shell.result.then(() => { p1.value = ''; p2.value = ''; });
    const err = h('p', { class: 'bkx-error', 'data-fk': 'mirror-keys-error', role: 'alert', hidden: true });
    const busy = h('p', { class: 'bkx-busy', 'data-fk': 'mirror-keys-busy', 'aria-live': 'polite', hidden: true }, '正在生成钥匙…（手机上可能要一两秒）');
    const say = t => { err.textContent = t || ''; err.hidden = !t; };
    const go = async () => {
        if (shell.busy() || shell.closed()) return;
        const a = p1.value, b = p2.value;
        if (!a) return say('请输入密码');
        if ([...a].length < 8) return say('密码太短：至少 8 位');
        if (a !== b) return say('两次输入的密码不一样');
        say('');
        shell.setBusy(true); busy.hidden = false;
        await new Promise(r => setTimeout(r, 30));   // 让「正在生成钥匙…」先画出来
        try { const rec = await deriveBackupKey(a); shell.close(rec); } catch (e) {
            shell.setBusy(false); busy.hidden = true;
            say(`没设成：${e instanceof Error && e.name === 'BackupCryptoError' ? e.message : '浏览器的加密功能报错了'}`);
        }
    };
    shell.panel.append(
        h('div', { class: 'bk-body imp-body' },
            h('p', { class: 'imp-lead' }, '设了密码后，自动备份会把接口和 key 用这个密码加密后一起存进文件夹；从文件夹恢复时要输这个密码。'),
            h('p', { class: 'bkx-warn' }, '忘了密码这个文件就解不开（没有任何找回办法），只能重新填 key。密码本身不会保存在任何地方。'),
            h('div', { class: 'bkx-pwrow' }, h('label', null, h('span', null, '密码'), p1)),
            h('div', { class: 'bkx-pwrow' }, h('label', null, h('span', null, '再输一遍'), p2)),
            err, busy),
        h('div', { class: 'bk-foot' },
            h('button', { type: 'button', 'data-fk': 'mirror-keys-cancel', onclick: () => { if (!shell.busy()) shell.close(null); } }, '取消'),
            h('button', { type: 'button', class: 'primary', 'data-fk': 'mirror-keys-ok', onclick: go }, '确定')));
    shell.overlay.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement && !e.isComposing) { e.preventDefault(); go(); } });
    document.body.append(shell.overlay);
    p1.focus();
    return shell.result;
}

/** 「设置密码」/「改密码」：推导钥匙 → 存本机 → 立刻重写加密文件（在这次点击里，没权限就问） */
async function setKeysPassword(changing) {
    if (persist.readOnly || persist.stopped) return void toast(readOnlyText() ?? '这个标签页是只读的', 'error');
    if (!await keysCapable()) return;
    const rec = await askKeysPassword(changing);
    if (!rec) return;
    try { await destKv.set(KEYS_KV, rec); } catch (e) {
        console.warn('存不下加密钥匙', e?.name);
        return void toast('这个浏览器存不下加密钥匙，密码没有设上', 'error');
    }
    keysRec = rec;
    keysDigest = null;   // 下一轮一定重写（改密码 = 用新钥匙重写，旧密码就解不开新文件了）
    redrawBlocks();
    toast(changing ? '密码改好了：接口和 key 会用新密码重新加密写进文件夹' : '密码设好了：接口和 key 会加密后跟着自动备份写进文件夹');
    await runNow({ ask: true });
}

/** 「不再备份 key」：删掉本机的钥匙，再把文件夹里的加密文件直接删掉（不挪进「已删除」）；删不掉要说文件还在 */
async function dropKeys() {
    const yes = await confirmBox(`删掉本机记着的加密钥匙，并删掉文件夹里的「${KEYS_NAME}」。之后自动备份里就不带接口的 key 了（别的文件照旧）。`, { title: '不再备份 key', ok: '删掉', danger: true });
    if (!yes) return;
    try { await destKv.del(KEYS_KV); } catch (e) { console.warn('删不掉加密钥匙', e?.name); return void toast('删不掉本机的加密钥匙，什么都没改', 'error'); }
    keysRec = null;
    keysDigest = null;
    redrawBlocks();
    let why = '';
    try {
        if (!await ensureRoot({ ask: true })) why = '没有这个文件夹的读写权限';
        else { await removeRel(KEYS_NAME); if (await fileAt(KEYS_NAME)) why = '删了但它还在'; }
    } catch (e) { why = errText(e); }
    if (why) toast(`本机的钥匙删掉了，但文件夹里的「${KEYS_NAME}」还在（${why}）：可以自己到文件夹里删掉它`, 'error');
    else toast(`不再备份 key：本机的钥匙和文件夹里的「${KEYS_NAME}」都删掉了`);
}

/** 镜像状态那块里「接口和 key」那一行（只在网页版画；本地版整块藏着）。异步：要先问后端种类、读钥匙记录 */
async function renderKeys(el) {
    if (!el) return;
    if (vaultInfo.mode === 'vault') {
        const on = await vaultKeysOn();
        const ro = persist.readOnly;
        const tip = ro ? (readOnlyText() ?? '这个标签页是只读的') : '';
        el.hidden = false;
        el.replaceChildren(
            h('div', { class: 'bkd-mirror-line', 'data-fk': 'mirror-keys-vault' },
                h('span', { class: 'bkd-mirror-status', 'data-fk': 'mirror-keys-state' }, on ? '接口和 key 已加密备份（用锁屏密码）' : '接口和 key 没有备份'),
                on ? h('button', { class: 'btn', 'data-fk': 'mirror-vault-off', disabled: ro, title: tip, onclick: () => setVaultKeys(false) }, '不再备份 key')
                    : h('button', { class: 'btn', 'data-fk': 'mirror-vault-on', disabled: ro, title: tip, onclick: () => setVaultKeys(true) }, '一起备份')),
            h('div', { class: 'dim bkx-row-sub', 'data-fk': 'mirror-keys-note' }, '接口和 key 用你的锁屏密码加密后一起存，不用另外设密码；换设备恢复后，在锁屏上输这个密码。'));
        return;
    }
    if (!await keysCapable()) { el.hidden = true; el.replaceChildren(); return; }
    const rec = await loadKeysRec();
    const ro = persist.readOnly;
    const roTip = ro ? (readOnlyText() ?? '这个标签页是只读的') : '';
    el.hidden = false;
    if (!rec) {
        // 本机没设密码，但文件夹里已经有一份（别的设备 / 以前设的密码写的）：如实说。点「设置密码」后第一次写会先把它挪进「已删除」
        const foreign = await keysFileThere();
        el.replaceChildren(
            h('div', { class: 'bkd-mirror-line' },
                h('span', { class: 'bkd-mirror-status', 'data-fk': 'mirror-keys-state' }, foreign ? '这个文件夹里有一份加密的接口和 key（不是这台设备设的密码）' : '接口和 key 没有备份'),
                h('button', { class: 'btn', 'data-fk': 'mirror-keys-set', disabled: ro, title: roTip, onclick: () => setKeysPassword(false) }, '设置密码')),
            h('div', { class: 'dim bkx-row-sub', 'data-fk': 'mirror-keys-note' }, '设了密码后，自动备份会把接口和 key 加密后一起存；恢复时要输这个密码。忘了密码这个文件就解不开，只能重新填 key。'));
    } else {
        el.replaceChildren(
            h('div', { class: 'bkd-mirror-line' },
                h('span', { class: 'bkd-mirror-status', 'data-fk': 'mirror-keys-state' }, '接口和 key 已加密备份'),
                h('button', { class: 'btn', 'data-fk': 'mirror-keys-change', disabled: ro, title: roTip, onclick: () => setKeysPassword(true) }, '改密码'),
                h('button', { class: 'btn', 'data-fk': 'mirror-keys-drop', disabled: ro, title: roTip, onclick: () => dropKeys() }, '不再备份 key')));
    }
}

/**
 * 从镜像恢复时（restoreFromMirror）：子文件夹里有加密的接口和 key 就读出来（只读文件、不解密；头部不对 = 当没有）。
 * @returns {Promise<{keysFile: Object|null, vaultFile: Object|null}>}
 *   keysFile：加密容器（JSON.parse 后的，恢复时要问密码）；vaultFile：保险箱模式的设备写的那种（普通备份形状，带 vault；内容由 ui/backup.js takeVault 校验）
 */
async function readKeysFile(sub) {
    const none = { keysFile: null, vaultFile: null };
    try {
        const f = await (await sub.getFileHandle(KEYS_NAME)).getFile();
        if (f.size > MAX_KEYS_FILE) return none;
        const text = await f.text();
        const o = JSON.parse(text);
        if (isEncryptedBackup(o)) return encryptedHeaderProblem(o) ? none : { ...none, keysFile: o };
        const p = parseBackup(text);
        return p.ok && p.backup.vault !== undefined ? { ...none, vaultFile: p.backup } : none;
    } catch { return none; }
}

// ───────────────────────────── 开 / 关 / 断开 ─────────────────────────────

/** 选好的文件夹里已有的镜像子文件夹：[{name, device}]（读它们的清单；最多看 500 项） */
export async function listMirrorFolders(dir) {
    const out = [];
    let n = 0;
    for await (const [name, entry] of dir.entries()) {
        if (++n > 500) break;
        if (entry.kind !== 'directory') continue;
        try {
            const raw = JSON.parse(await (await (await entry.getFileHandle(MANIFEST_NAME)).getFile()).text());
            if (raw?.format === MIRROR_FORMAT) out.push({ name, device: typeof raw.device === 'string' ? raw.device : '', handle: entry });
        } catch { /* 不是镜像子文件夹 */ }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 开启时问子文件夹：新建（可以改名）还是接着用已有的。返回 {name, adopt} 或 null（取消） */
function askSub(found, suggested) {
    const shell = openShell({ fk: 'mirror-sub-dialog', title: '开启镜像', cancelValue: null });
    const input = h('input', { type: 'text', 'data-fk': 'mirror-sub-name', value: suggested, maxlength: 60, 'aria-label': '子文件夹的名字' });
    input.value = suggested;
    const err = h('p', { class: 'bkx-error', role: 'alert', hidden: true });
    const go = () => {
        const name = safeStem(input.value.trim(), '');
        if (!name) { err.textContent = '起一个名字'; err.hidden = false; return; }
        shell.close({ name, adopt: found.some(f => f.name.toLowerCase() === name.toLowerCase()) });
    };
    shell.panel.append(
        h('div', { class: 'bk-body imp-body' },
            h('p', { class: 'imp-lead' }, '数据会按类别拆成一个个文件写进一个子文件夹，改了哪个就只重写哪个。每台设备 / 每个浏览器用自己的子文件夹。'),
            h('p', { class: 'bkx-warn', 'data-fk': 'mirror-sub-note' }, '镜像里是明文，不含 API key；带 key 的备份用手动的完整备份（网页版也可以开启后在这里设个密码，把接口和 key 加密后一起存）。'),
            h('div', { class: 'bkx-pwrow' }, h('label', null, h('span', null, '子文件夹'), input)),
            found.length ? h('p', { class: 'dim imp-note' }, '这个文件夹里已经有镜像了（可能是别的设备的）。接着用会往那里写；同一个子文件夹别让两台设备一起写：') : null,
            found.length ? h('div', { class: 'bkd-files' }, ...found.map(f => h('button', { type: 'button', class: 'bkd-file', 'data-fk': 'mirror-adopt', 'data-name': f.name,
                onclick: () => shell.close({ name: f.name, adopt: true }) }, h('span', { class: 'bkd-file-name' }, `接着用「${f.name}」`)))) : null,
            err),
        h('div', { class: 'bk-foot' },
            h('button', { type: 'button', 'data-fk': 'mirror-sub-cancel', onclick: () => shell.close(null) }, '取消'),
            h('button', { type: 'button', class: 'primary', 'data-fk': 'mirror-sub-ok', onclick: go }, '新建并开始')));
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
    document.body.append(shell.overlay);
    input.focus();
    return shell.result;
}

/** 镜像开着没有（ui/backup-dest.js：选完文件夹后决定要不要接着 enableMirror） */
export async function mirrorIsOn() {
    try { await loadCfg(); return !!cfg?.on; } catch { return false; }
}

/**
 * 开启镜像（在用户点击里调：要权限）。2026-12-09 起没有开关：ui/backup-dest.js 选好文件夹就调它；
 * 镜像没开（问子文件夹那个框点了取消、老用户连着文件夹但从没开过）时状态行里的「开启自动备份」按钮也调它。
 */
export async function enableMirror() {
    if (persist.readOnly || persist.stopped) return void toast(readOnlyText() ?? '这个标签页是只读的', 'error');
    const dir = await getDir();
    if (!dir) return;
    if (!await dirPermission(dir, 'readwrite')) return void toast('没有得到这个文件夹的读写权限，镜像没有开', 'error');
    await loadCfg();
    let found = [];
    try { found = await listMirrorFolders(dir); } catch (e) { console.warn('列不出已有的镜像子文件夹', e?.name); }
    const mine = found.find(f => f.device && f.device === cfg.device);
    let pick;
    if (mine) pick = { name: mine.name, adopt: false };
    else {
        const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
        pick = await askSub(found, defaultSubName(ua, randomToken().slice(0, 4)));
        if (!pick) return;
    }
    cfg.on = true; cfg.sub = pick.name; cfg.dirty = true;
    delete cfg.lastBundleAt;
    delete cfg.bundleTooBig;
    stopped = false;
    root = null; man = null;
    await saveCfg();
    try {
        if (!await ensureRoot({ ask: false })) return void setStatus({ state: 'paused', why: 'permission' });
        if (!await fileAt(README_NAME)) await writeRel(README_NAME, 'text', readmeText(cfg.sub));
        await ensureNoMedia();
    } catch (e) { setStatus({ state: 'paused', why: errText(e) }); redrawBlocks(); return; }
    // 接着用别人的子文件夹：清单里的 device 还是原来那台的，runNow 看到它 ≠ 本机就只做不删文件的全量对账，
    // 完整做完一次才把清单交接给本机（标志在清单里：中途失败 / 刷新也不会丢）
    firstRun = true;
    redrawBlocks();
    await runNow({ full: true, allowDelete: !pick.adopt });
}

/**
 * 「清空所有数据」（tab-misc.js resetAll）删存储之前同步调：从这一刻起镜像什么都不做（之后的删除通知一律不管），文件夹里的东西一个不动。
 * 本机状态整条删掉：之后要用户重新开启（开启到已有内容的子文件夹时会问接着用 / 新建）。
 */
export function stopMirrorNow() {
    stopped = true;
    pending.clear();
    clearTimeout(timer); clearTimeout(retryTimer); clearTimeout(bundleTimer);
    cancelReq = true;
    cfg = null;
    destKv.del(DEST_KEY).catch(() => {});
    // 加密的接口和 key 的钥匙也删掉（文件夹里的加密文件不动：同「文件夹内容一个不动」）
    keysRec = null; keysDigest = null;
    destKv.del(KEYS_KV).catch(() => {});
}

/** 「断开」/「换一个」文件夹（ui/backup-dest.js）：镜像关掉，只留设备标识。加密的接口和 key 的钥匙（'mirrorkeys'）留着：重新连上、开了镜像就接着写 */
export async function mirrorDirForgotten() {
    if (stopped) { try { await destKv.del(DEST_KEY); } catch { /* 无所谓 */ } return; }
    await loadCfg();
    cfg = { device: cfg.device, ...(typeof cfg.vaultKeys === 'boolean' ? { vaultKeys: cfg.vaultKeys } : {}) };   // 「一起备份 key」的选择留着（同 mirrorkeys）
    root = null; man = null;
    pending.clear();
    clearTimeout(timer); clearTimeout(retryTimer); clearTimeout(bundleTimer);
    // 正在跑的那次停下（下一个键之前就抛 Cancelled；runNow 看到镜像已经关了，什么都不留、不提示「镜像已取消」）
    if (running) cancelReq = true;
    firstRun = false;
    await saveCfg();
    setStatus({ state: 'off' });
}

/** 提醒备份（ui/backup-remind.js）：镜像开着且 7 天内成功写过 = 不用提醒 */
export async function mirrorCoversRemind(t) {
    try {
        await loadCfg();
        return !!(cfg?.on && cfg.lastOkAt && t - cfg.lastOkAt < REMIND_DAYS * DAY_MS);
    } catch { return false; }
}

// ───────────────────────────── 「备份文件夹」那一节里的一块 ─────────────────────────────

function ago(t) {
    const s = Math.max(0, Math.round((now() - t) / 1000));
    if (s < 60) return '刚刚';
    if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
    return `${Math.round(s / 86400)} 天前`;
}

function statusText() {
    switch (status.state) {
        case 'ok': return `已同步 · ${cfg?.lastOkAt ? ago(cfg.lastOkAt) : '刚刚'}${cfg?.bundleTooBig ? '（「整体备份」太大，那一份没有写；拆开的文件都在，恢复用它们）' : ''}`;
        case 'pending': return '有改动，稍后写入';
        case 'writing': return status.total ? `正在写 ${status.done}/${status.total}` : '正在写…';
        case 'paused': return status.why === 'permission' ? '暂停了：点一下继续' : `暂停了（${status.why}）：点一下继续`;
        case 'error': return `写入出错（${status.why}），稍后自动重试`;
        case 'readonly': return '这个标签页是只读的，镜像由正在写的那个标签页负责';
        default: return '';
    }
}

function renderStatus(block) {
    const on = !!cfg?.on;
    const st = block.querySelector('[data-fk="mirror-status"]');
    const rest = block.querySelector('[data-fk="mirror-on-rest"]');
    if (rest) rest.hidden = !on;
    const offRow = block.querySelector('[data-fk="mirror-off-row"]');
    if (offRow) offRow.hidden = on;
    if (st) { st.textContent = statusText(); st.dataset.state = status.state; }
    const resume = block.querySelector('[data-fk="mirror-resume"]');
    if (resume) resume.hidden = status.state !== 'paused';
    const cancel = block.querySelector('[data-fk="mirror-cancel"]');
    if (cancel) cancel.hidden = !(firstRun && running);
    const sub = block.querySelector('[data-fk="mirror-sub"]');
    if (sub) sub.textContent = cfg?.sub ? `写到子文件夹「${cfg.sub}」` : '';
}

function redrawBlocks() {
    for (const el of document.querySelectorAll('[data-fk="mirror-block"]')) { renderStatus(el); renderKeys(el.querySelector('[data-fk="mirror-keys"]')); }
}

/**
 * 「自动散装备份所有」那一行下面（连着文件夹时）的镜像状态（2026-12-09：没有开关了，选了文件夹就开、断开就关）：
 *   开着 → 子文件夹名、状态一行（已同步 / 正在写 / 暂停 +「继续」）、「现在对账一遍」；
 *   没开（问子文件夹的框点了取消、老用户从没开过）→ 一句「自动备份没开」+「开启自动备份」按钮（data-fk 沿用 mirror-on）。
 * 按钮一律 class="btn"；小字 .dim。
 */
export function mirrorBlock() {
    const ro = persist.readOnly;
    const roTip = ro ? (readOnlyText() ?? '这个标签页是只读的') : '';
    const block = h('div', { class: 'bkd-mirror', 'data-fk': 'mirror-block' },
        h('div', { class: 'dim bkx-row-sub', 'data-fk': 'mirror-note' }, '自动备份：按类别拆成一个个文件写进本设备的子文件夹，改了哪个只重写哪个；明文，不含 API key。'),
        h('div', { class: 'bkd-mirror-line', 'data-fk': 'mirror-off-row', hidden: true },
            h('span', { class: 'bkd-mirror-status' }, '自动备份没开'),
            h('button', { class: 'btn', 'data-fk': 'mirror-on', disabled: ro, title: roTip, onclick: async () => { await enableMirror(); renderStatus(block); } }, '开启自动备份')),
        h('div', { 'data-fk': 'mirror-on-rest', hidden: true },
            h('div', { class: 'dim bkx-row-sub', 'data-fk': 'mirror-sub' }),
            // 加密的接口和 key（2026-12-11，只有网页版；renderKeys 异步填）。放在状态行上面（2026-12-12 用户定）：
            // 最后一行留给「自动备份：…」+「继续 / 现在对账一遍」，免得每次点「继续」时误点到紧挨着的「改密码」
            h('div', { 'data-fk': 'mirror-keys', hidden: true }),
            h('div', { class: 'bkd-mirror-line' },
                h('span', { class: 'bkd-mirror-status', 'data-fk': 'mirror-status', role: 'status', 'aria-live': 'polite' }),
                h('button', { class: 'btn', 'data-fk': 'mirror-resume', hidden: true, onclick: async () => { await runNow({ full: true, ask: true }); } }, '继续'),
                h('button', { class: 'btn', 'data-fk': 'mirror-reconcile', disabled: ro, title: roTip || '把所有数据和文件夹里的文件对一遍：缺的补上、变了的重写、删了的挪进「已删除」',
                    onclick: async () => { await runNow({ full: true, verify: true, ask: true }); } }, '现在对账一遍'),
                h('button', { class: 'btn', 'data-fk': 'mirror-cancel', hidden: true, onclick: () => { cancelReq = true; } }, '取消'))));
    renderKeys(block.querySelector('[data-fk="mirror-keys"]'));
    loadCfg().then(() => {
        if (cfg?.on && status.state === 'off') status = { ...status, state: 'pending' };
        renderStatus(block);
    }, () => {});
    renderStatus(block);
    return block;
}

// ───────────────────────────── 从镜像恢复 ─────────────────────────────

const MAX_JSON_BYTES = 512 * 1024 * 1024;

/** 递归列出子文件夹里的文件（跳过「已删除」「整体备份」、清单、说明）：[{rel, file}] */
async function walk(dir, prefix = '', out = []) {
    for await (const [name, entry] of dir.entries()) {
        const rel = prefix + name;
        if (!prefix && (name === TRASH_DIR || name === BUNDLE_DIR || name === MANIFEST_NAME || name === README_NAME || name === NOMEDIA_NAME || name === KEYS_NAME)) continue;
        if (entry.kind === 'directory') await walk(entry, rel + '/', out);
        else if (!name.endsWith('.crswap')) { try { out.push({ rel, file: await entry.getFile() }); } catch { /* 读不了的文件跳过 */ } }
    }
    return out;
}

/** 一个虚拟 zip 条目（ui/media-backup.js 认 zip.virtual：readBytes / blob 代替 readEntry / entryBlob） */
function fileEntry(path, file, size = file.size) {
    return {
        path, isDirectory: false, size, method: 0,
        readBytes: async ({ maxSize } = {}) => { if (maxSize && file.size > maxSize) throw new Error('文件太大'); return new Uint8Array(await file.arrayBuffer()); },
        blob: async ({ maxSize, type = '' } = {}) => { if (maxSize && file.size > maxSize) throw new Error('文件太大'); return file.slice(0, file.size, type || file.type); },
    };
}
const enc = new TextEncoder();
function lazyEntry(path, make) {
    return {
        path, isDirectory: false, size: 1, method: 0,
        readBytes: async () => enc.encode(await make()),
        blob: async ({ type = '' } = {}) => new Blob([await make()], { type }),
    };
}

/** 读一个信封 JSON 文件；坏了返回 null */
async function readEnvelope(file) {
    if (file.size > MAX_JSON_BYTES) return null;
    try { return JSON.parse(await file.text()); } catch { return null; }
}

/**
 * 读镜像子文件夹 → {ok, text（普通备份 JSON，不含 key）, media（虚拟 zip 或 null）, preDraft（Prepreset 暂存的草稿或 null）, skipped, counts}。
 * 一个像样的文件都没读出来 → ok: false。
 */
export async function readMirror(sub, onProgress) {
    const files = await walk(sub);
    const jsons = [], skipped = [];
    const avatars = new Map(), images = new Map(), music = new Map(), covers = new Map(), lyrics = new Map(), bookFiles = new Map(), videos = new Map();
    let n = 0;
    for (const { rel, file } of files) {
        if (++n % 20 === 0) { onProgress?.(`正在读镜像：${n} / ${files.length}`); await yieldNow(); }
        if (/^书\/正文\/[A-Za-z0-9_-]{1,80}\.json$/.test(rel)) { bookFiles.set(rel.slice(6, -5), file); continue; }   // 书的正文晚点再读（一本可能 20 MB）
        if (rel.toLowerCase().endsWith('.json')) {
            const env = await readEnvelope(file);
            if (env === null) { skipped.push(`${rel}：读不出来（不是完整的 JSON）`); continue; }
            jsons.push({ path: rel, env });
            continue;
        }
        const b = classifyBinary(rel);
        if (!b) continue;
        try {
            if (b.kind === 'avatar') avatars.set(b.id, await readDataUrl(file.slice(0, file.size, imageTypeOfExt(b.ext))));
            else if (b.kind === 'phoneimg') images.set(b.id, { dataUrl: await readDataUrl(file.slice(0, file.size, imageTypeOfExt(b.ext))), w: b.w, h: b.h });
            else if (b.kind === 'music') music.set(b.id, file);
            else if (b.kind === 'musicart') covers.set(b.id, file.slice(0, file.size, imageTypeOfExt(b.ext)));
            else if (b.kind === 'musiclrc') lyrics.set(b.id, file);
            else if (b.kind === 'altervid') videos.set(b.id, file);
        } catch (e) { skipped.push(`${rel}：读不出来（${e?.name ?? e}）`); }
    }
    const a = assembleEntries(jsons, { avatars, images });
    skipped.push(...a.skipped);
    const { backup } = buildBackup(a.entries, { now: new Date() });
    if (a.endpoints.length) backup.endpoints = a.endpoints;
    if (a.imgSearch.length) backup.imgSearch = a.imgSearch;
    const okCount = jsons.length - a.skipped.length;
    // 音乐 / 书 → 虚拟 zip（路径照 zip 形态的清单起：music/0001.mp3……）
    const zipEntries = [];
    let hasMusic = false, hasBooks = false;
    if (a.media.musicindex !== undefined) {
        const idx = normalizeMusicIndex(a.media.musicindex);
        const avail = { ...idx, tracks: idx.tracks.filter(t => music.has(t.id)), lists: idx.lists.map(l => ({ ...l, ids: l.ids.filter(id => music.has(id)) })) };
        const missing = idx.tracks.length - avail.tracks.length;
        if (missing) skipped.push(`音乐：有 ${missing} 首歌的音频文件不在镜像里`);
        const { manifest, files: mf } = musicManifest(avail, { hasCover: id => covers.has(id), hasLyric: id => lyrics.has(id), coverType: id => covers.get(id)?.type });
        zipEntries.push(lazyEntry(MUSIC_MANIFEST, () => JSON.stringify(manifest)));
        for (const f of mf) {
            zipEntries.push(fileEntry(f.audio, music.get(f.id)));
            if (f.cover) zipEntries.push(fileEntry(f.cover, covers.get(f.id)));
            if (f.lyric) zipEntries.push(fileEntry(f.lyric, lyrics.get(f.id)));
        }
        hasMusic = true;
    }
    if (a.media.bookindex !== undefined) {
        const idx = normalizeBookIndex(a.media.bookindex);
        const list = [];
        for (const e of idx.books) {
            const f = bookFiles.get(e.id);
            if (!f) { skipped.push(`《${e.title}》：正文文件不在镜像里`); continue; }
            const { meta, comments } = a.media.books.get(e.id) ?? {};
            const k = list.length + 1;
            const path = `books/${seqName(k)}.json`;
            list.push({ n: k, file: path });
            zipEntries.push(lazyEntry(path, async () => {
                const env = await readEnvelope(f);
                const rec = normalizeBookRecord(env?.data);
                if (!rec) throw new Error('正文文件读不出来');
                return JSON.stringify(bookFileObject(e, rec, normalizeBookHighlights(meta?.highlights, rec.segs), comments));
            }));
        }
        zipEntries.push(lazyEntry(BOOKS_MANIFEST, () => JSON.stringify({ v: 1, books: list })));
        hasBooks = true;
    }
    // Alter 信里的视频（2027-01-02）：路径同 zip 形态
    for (const [id, f] of videos) zipEntries.push(fileEntry(`videos/${id}.${f.name.slice(f.name.lastIndexOf('.') + 1).toLowerCase()}`, f));
    return {
        ok: okCount > 0 || zipEntries.length > 0,
        text: JSON.stringify(backup),
        media: zipEntries.length ? { zip: { virtual: true, entries: zipEntries }, marker: { music: hasMusic, books: hasBooks } } : null,
        preDraft: a.preDraft,
        skipped,
    };
}

/** 「从备份文件夹恢复」里选了一个镜像子文件夹（ui/backup-dest.js）：散文件 → 现有的恢复流程；读不通退回每日整包 */
export async function restoreFromMirror(sub) {
    const why = restoreBlocked();
    if (why) return void toast(why, 'error');
    // 加密的接口和 key（2026-12-11）：有就交给 importBackupFile，主体恢复完后问一次密码（可以跳过）；没有 / 跳过了才说「key 要重新填」
    // 保险箱模式的设备写的那种（vaultFile）不问密码，收不收、说什么都由 importBackupFile 定
    const { keysFile, vaultFile } = await readKeysFile(sub);
    const keyNote = vaultFile ? null : keysFile ? '没有输密码解开「接口和key（加密）」：接口和图片搜索接口的 key 要到「接口」页重新填'
        : '镜像里没有 API key：接口和图片搜索接口的 key 要到「接口」页重新填';
    let r = null;
    try { r = await readMirror(sub); } catch (e) { console.warn('读镜像失败', e?.name, e?.message); r = null; }
    if (r?.ok) {
        const file = new File([r.text], 'juttu-备份-镜像.json', { type: 'application/json' });
        r.text = null;
        const notes = r.skipped.length ? [`镜像里有 ${r.skipped.length} 个文件读不出来或缺了，跳过了：${r.skipped.slice(0, 5).join('；')}${r.skipped.length > 5 ? '……' : ''}`] : [];
        if (r.skipped.length) console.warn('从镜像恢复时跳过：', r.skipped);
        await importBackupFile(file, { media: r.media, notes, keyNotes: keyNote ? [keyNote] : [], keysFile, vaultFile, preDraft: r.preDraft });
        return;
    }
    // 散文件读不出一份像样的备份：用子文件夹里的每日整包
    let bundle = null;
    try {
        const d = await sub.getDirectoryHandle(BUNDLE_DIR);
        for (const n of [BUNDLE_NAME, BUNDLE_NAME_PLAIN, ...LEGACY_BUNDLE_NAMES]) { try { bundle = await (await d.getFileHandle(n)).getFile(); break; } catch { /* 没有这个 */ } }
    } catch { /* 没有整体备份文件夹 */ }
    if (!bundle) return void toast(`「${sub.name}」里没有读得出来的镜像文件，也没有每日整包，什么都没有恢复`, 'error');
    toast(`「${sub.name}」的散文件读不出来，改用每日整包恢复`);
    await importBackupFile(bundle, { media: r?.media ?? null, notes: ['这次用的是镜像里的每日整包（不是最新的散文件）'], keyNotes: keyNote ? [keyNote] : [], keysFile, vaultFile });
}
