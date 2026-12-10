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
import { exportEndpointsForBackup } from '../llm.js';
import { buildBackup, endpointsForExport, exportSelfCheck, cleanBackupEndpoints } from '../backup.js';
import { cleanBackupImgSearch } from '../phone-imgsearch.js';
import { compressionAvailable, gzipVerified } from '../backup-gzip.js';
import { dataUrlToBlob, randomToken } from '../bytes.js';
import { REMIND_DAYS } from '../backup-remind.js';
import { normalizeMusicIndex } from '../music.js';
import { normalizeBookIndex, normalizeBookRecord, normalizeBookHighlights } from '../reading.js';
import { musicManifest, bookFileObject, MUSIC_MANIFEST, BOOKS_MANIFEST, seqName } from '../media-backup.js';
import {
    mirrorKind, itemsForKey, assignPath, pathKey, stemOf, safeRel, isReservedPath, itemLeak, normalizeManifest, trashPath, withSuffix,
    bundleDue, backoffMs, FAIL_PAUSE, defaultSubName, readmeText, classifyBinary, assembleEntries, imageTypeOfExt, safeStem, fallbackWant,
    MIRROR_FORMAT, ITEM_FORMAT, MIRROR_VERSION, MANIFEST_NAME, README_NAME, NOMEDIA_NAME, TRASH_DIR, BUNDLE_DIR, BUNDLE_NAME, BUNDLE_NAME_PLAIN, LEGACY_BUNDLE_NAMES, QUIET_MS, MAX_WAIT_MS, DAY_MS,
} from '../mirror.js';

// ───────────────────────────── 测试钩子、时间 ─────────────────────────────

const T = () => globalThis.__smalltalkTestMirror ?? {};
const now = () => (typeof T().now === 'function' ? T().now() : Date.now());
const yieldNow = () => new Promise(r => setTimeout(r, 0));
const DEST_KEY = 'mirror';

// ───────────────────────────── 状态 ─────────────────────────────

/** 本机状态（小库 smalltalk-backupdest / 'mirror'）：{device, on?, sub?, lastOkAt?, lastBundleAt?, dirty?} */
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
    const blob = gz ? new Blob([await gzipVerified(text)], { type: 'application/gzip' }) : new Blob([text], { type: 'application/json' });
    text = null;
    const dir = await root.getDirectoryHandle(BUNDLE_DIR, { create: true });
    const fail = T().failWrite;
    if (fail) throw new DOMException('测试：模拟写失败', fail);
    const w = await writeToDir(dir, gz ? BUNDLE_NAME : BUNDLE_NAME_PLAIN, blob);   // 覆盖写、旧的改名成「-上一份」
    if (!w.ok) throw new Error(`每日整包没写进去（${w.why}）`);
    debug.bundles++;
    cfg.lastBundleAt = now();
    cfg.dirty = false;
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
            h('p', { class: 'bkx-warn', 'data-fk': 'mirror-sub-note' }, '镜像里是明文，不含 API key；带 key 的加密备份仍用手动的整体备份。'),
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
}

/** 「断开」/「换一个」文件夹（ui/backup-dest.js）：镜像关掉，只留设备标识 */
export async function mirrorDirForgotten() {
    if (stopped) { try { await destKv.del(DEST_KEY); } catch { /* 无所谓 */ } return; }
    await loadCfg();
    cfg = { device: cfg.device };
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
        case 'ok': return `已同步 · ${cfg?.lastOkAt ? ago(cfg.lastOkAt) : '刚刚'}`;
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

function redrawBlocks() { for (const el of document.querySelectorAll('[data-fk="mirror-block"]')) renderStatus(el); }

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
            h('div', { class: 'bkd-mirror-line' },
                h('span', { class: 'bkd-mirror-status', 'data-fk': 'mirror-status', role: 'status', 'aria-live': 'polite' }),
                h('button', { class: 'btn', 'data-fk': 'mirror-resume', hidden: true, onclick: async () => { await runNow({ full: true, ask: true }); } }, '继续'),
                h('button', { class: 'btn', 'data-fk': 'mirror-reconcile', disabled: ro, title: roTip || '把所有数据和文件夹里的文件对一遍：缺的补上、变了的重写、删了的挪进「已删除」',
                    onclick: async () => { await runNow({ full: true, verify: true, ask: true }); } }, '现在对账一遍'),
                h('button', { class: 'btn', 'data-fk': 'mirror-cancel', hidden: true, onclick: () => { cancelReq = true; } }, '取消'))));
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
        if (!prefix && (name === TRASH_DIR || name === BUNDLE_DIR || name === MANIFEST_NAME || name === README_NAME || name === NOMEDIA_NAME)) continue;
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
 * 读镜像子文件夹 → {ok, text（普通备份 JSON，不含 key）, media（虚拟 zip 或 null）, skipped, counts}。
 * 一个像样的文件都没读出来 → ok: false。
 */
export async function readMirror(sub, onProgress) {
    const files = await walk(sub);
    const jsons = [], skipped = [];
    const avatars = new Map(), images = new Map(), music = new Map(), covers = new Map(), lyrics = new Map(), bookFiles = new Map();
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
            const meta = a.media.books.get(e.id)?.meta;
            const k = list.length + 1;
            const path = `books/${seqName(k)}.json`;
            list.push({ n: k, file: path });
            zipEntries.push(lazyEntry(path, async () => {
                const env = await readEnvelope(f);
                const rec = normalizeBookRecord(env?.data);
                if (!rec) throw new Error('正文文件读不出来');
                return JSON.stringify(bookFileObject(e, rec, normalizeBookHighlights(meta?.highlights, rec.segs)));
            }));
        }
        zipEntries.push(lazyEntry(BOOKS_MANIFEST, () => JSON.stringify({ v: 1, books: list })));
        hasBooks = true;
    }
    return {
        ok: okCount > 0 || zipEntries.length > 0,
        text: JSON.stringify(backup),
        media: zipEntries.length ? { zip: { virtual: true, entries: zipEntries }, marker: { music: hasMusic, books: hasBooks } } : null,
        skipped,
    };
}

/** 「从备份文件夹恢复」里选了一个镜像子文件夹（ui/backup-dest.js）：散文件 → 现有的恢复流程；读不通退回每日整包 */
export async function restoreFromMirror(sub) {
    const why = restoreBlocked();
    if (why) return void toast(why, 'error');
    const keyNote = '镜像里没有 API key：接口和图片搜索接口的 key 要到「接口」页重新填';
    let r = null;
    try { r = await readMirror(sub); } catch (e) { console.warn('读镜像失败', e?.name, e?.message); r = null; }
    if (r?.ok) {
        const file = new File([r.text], 'juttu-备份-镜像.json', { type: 'application/json' });
        r.text = null;
        const notes = [keyNote, ...(r.skipped.length ? [`镜像里有 ${r.skipped.length} 个文件读不出来或缺了，跳过了：${r.skipped.slice(0, 5).join('；')}${r.skipped.length > 5 ? '……' : ''}`] : [])];
        if (r.skipped.length) console.warn('从镜像恢复时跳过：', r.skipped);
        await importBackupFile(file, { media: r.media, notes });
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
    await importBackupFile(bundle, { media: r?.media ?? null, notes: [keyNote, '这次用的是镜像里的每日整包（不是最新的散文件）'] });
}
