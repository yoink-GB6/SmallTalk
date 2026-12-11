// 角色卡列表的数据：卡目录 + 小头像（派生数据，契约见 types.js「卡头像缩略图」、纯逻辑见 src/card-thumb.js）。
//
// 读：listCardEntries() 只读 cardlist:<id> 和 thumb:<id>（都很小），不读整条卡记录；读过的放在内存里（entryMem / thumbMem），
//   第二次打开 Meetup 不再碰存储。卡记录一写（store.js setOnCardsWritten）对应的内存项就作废。
//   · 目录项在 → 名字 / 时间 / 头像指纹直接用；小头像和指纹对得上 → 用小头像；
//   · 小头像没有 / 过期 → avatar 给 ''（列表画占位：名字首字），后台补好后一张张换上——【不再塞原图顶着】：
//     实测 30 张 1 MB 原图塞进 <img> 光设 src + 解码就近 1 秒（4 倍降速），补小图之前的列表只要名字；
//   · 目录项没有（老用户升级后第一次）→ 读这一张卡记录（【整条记录最多读一遍】：读出来立刻建目录项、
//     顺手把原图字符串暂存在 held 里给后台补小图用，补小图时不再读第二遍；当前卡直接用内存里的，一遍都不读）；
//   · 生成失败过（图坏了 / 浏览器解不开）→ 记 failed，之后不再试，列表一直是占位（名字首字）。
// 写：scheduleThumbs() 在空闲时一张一张补：
//   · 解码放在主线程之外（createImageBitmap 解码时直接缩小 + OffscreenCanvas.convertToBlob），不支持的浏览器退回 Image + canvas；
//   · 一张一让；用户在滚动 / 点按 / 打字时先等（quietWait），不和手指抢主线程；
//   · 写入走 store.set（过写入闸门：只读标签页写不进去，会收到 WriterLostError，这时只记在内存里，不再试写）。不回头读卡记录核对（见 ensureOne）。
import { store, isWriterLost, setOnCardsWritten } from '../store.js';
import { cardKey } from '../migrate.js';
import {
    LIST_PREFIX, THUMB_PREFIX, CARD_PREFIX, SMALL_AVATAR_CHARS, THUMB_SIZE, cardListEntry, validListEntry, thumbMatches, avatarSig,
} from '../card-thumb.js';

/** 读过的目录项（卡 id → 目录项）。卡记录一写就作废（见文件底部的 setOnCardsWritten） */
const entryMem = new Map();
/** 读到 / 生成过的小头像（卡 id → {sig, url, persisted}）。persisted = 存储里确有这条；只读标签页生成的是 false */
const thumbMem = new Map();
/** 已经知道生成不出来的（卡 id → sig）：不再试 */
const failedMem = new Map();
/** 读卡记录时顺手留下的原图（卡 id → {sig, avatar}），后台补小图用，用完就丢；最多留 40 张，免得几十 MB 一直占着 */
const held = new Map();
const HELD_MAX = 40;
/** 正在读的卡记录（卡 id → Promise）：列表、说明书检查、补小图同时要同一张卡时只读一遍 */
const loading = new Map();

let noWrite = false;          // 写过一次被拒（只读标签页 / 写入权丢了）后不再试写
/** 当前卡在内存里的记录（archive.js 登记）：当前卡的目录项和头像直接用它，不读存储 */
let recProvider = null;
export const setCardRecProvider = fn => { recProvider = typeof fn === 'function' ? fn : null; };
/** 补好一张小图的通知（tab-archive 只换那一个 <img>；手机的卡信息缓存同理）。可以登记多个 */
const readyListeners = new Set();
export const onThumbReady = fn => { readyListeners.add(fn); return () => readyListeners.delete(fn); };
const emitReady = (id, url) => { for (const fn of readyListeners) { try { fn(id, url); } catch { /* 界面出错不影响 */ } } };

const idle = fn => (typeof requestIdleCallback === 'function' ? requestIdleCallback(() => fn(), { timeout: 3000 }) : setTimeout(fn, 400));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ───────────────────────────── 用户在操作时先别补 ─────────────────────────────
let lastInput = 0;
if (typeof document !== 'undefined') {
    for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'touchmove', 'scroll']) {
        document.addEventListener(ev, () => { lastInput = performance.now(); }, { passive: true, capture: true });
    }
}
const QUIET_MS = 500;
/** 最近 QUIET_MS 毫秒内有过输入就等一等（每 250 ms 看一次，不是忙等） */
async function quietWait() { while (performance.now() - lastInput < QUIET_MS) await sleep(250); }

// ───────────────────────────── 读列表 ─────────────────────────────

/** 读一张卡记录并建目录项（同时只读一遍，读出来的原图暂存给补小图）。卡不在 = null */
function loadEntryFromRecord(id) {
    const mine = recProvider?.(id);
    if (mine) return Promise.resolve(takeRecord(id, mine));
    let p = loading.get(id);
    if (!p) {
        p = store.get(cardKey(id)).then(rec => (rec ? takeRecord(id, rec) : null), () => null).finally(() => loading.delete(id));
        loading.set(id, p);
    }
    return p;
}
/** 卡记录 → 目录项，存进内存；有头像就把原图暂存（补小图要用） */
function takeRecord(id, rec) {
    const e = { ...cardListEntry(rec), id };
    entryMem.set(id, e);
    if (e.sig && typeof rec.avatar === 'string' && held.size < HELD_MAX) held.set(id, { sig: e.sig, avatar: rec.avatar });
    return e;
}

/**
 * 这些卡的目录项：内存里有的直接用；没有的一个事务读存储（目录项 + 小头像）；还没有的（老数据）读卡记录建，并补写进存储。
 * @param {string[]} ids
 * @returns {Promise<Map<string, any>>} 卡不存在的不在里面
 */
async function resolveEntries(ids) {
    const needMeta = ids.filter(id => !entryMem.has(id));
    const needThumb = ids.filter(id => !thumbMem.has(id) && !failedMem.has(id));
    let pre = [];
    const keys = [...needMeta.map(id => LIST_PREFIX + id), ...needThumb.map(id => THUMB_PREFIX + id)];
    if (keys.length) { try { pre = await store.getMany(keys); } catch { /* 读不出来按没有算，下面逐张退回读卡记录 */ } }
    const thumbRec = new Map(needThumb.map((id, i) => [id, pre[needMeta.length + i] ?? null]));
    const backfill = [];
    await Promise.all(needMeta.map(async (id, i) => {
        const meta = pre[i];
        if (validListEntry(meta) && meta.id === id) { entryMem.set(id, meta); return; }
        if (entryMem.has(id)) return;   // 等 getMany 的这段时间里，另一个调用（列表 / 补小图 / 说明书检查）已经读卡记录建好了：不再读第二遍

        // 目录项缺 / 坏（老数据）：读这一张卡记录，建目录项
        const e = await loadEntryFromRecord(id);
        if (e) backfill.push({ set: LIST_PREFIX + id, value: e });
    }));
    for (const id of needThumb) {
        const e = entryMem.get(id), th = thumbRec.get(id);
        if (!e?.sig) continue;
        if (th && th.sig === e.sig && th.failed) failedMem.set(id, e.sig);
        else if (thumbMatches(th, e.sig) && th.url) { thumbMem.set(id, { sig: e.sig, url: th.url, persisted: true }); held.delete(id); }
    }
    if (backfill.length && !noWrite) store.batch(backfill).catch(e => { if (isWriterLost(e)) noWrite = true; });   // 补写失败不影响列表
    return new Map(ids.filter(id => entryMem.has(id)).map(id => [id, entryMem.get(id)]));
}

/**
 * 所有卡的列表项（不含存档数、没排序）：[{id, name, avatar, sig, createdAt, usedAt, guide?}]。
 * avatar = 小头像；还没有小头像 / 没头像 = ''（列表画名字首字的占位）。
 * @param {string[]} [allKeys]  调用方已经读过的全部键名（省一次扫库）
 */
export async function listCardEntries(allKeys) {
    const ids = (allKeys ?? await store.keys(CARD_PREFIX)).filter(k => k.startsWith(CARD_PREFIX)).map(k => k.slice(CARD_PREFIX.length));
    const entries = await resolveEntries(ids);
    const lack = [];
    const rows = ids.filter(id => entries.has(id)).map(id => {
        const e = entries.get(id);
        const tm = thumbMem.get(id);
        const url = tm && tm.sig === e.sig ? tm.url : '';
        if (e.sig && !url && failedMem.get(id) !== e.sig) lack.push(id);
        return { id, name: e.name ?? '?', sig: e.sig, createdAt: e.createdAt, usedAt: e.usedAt ?? e.createdAt, ...(e.guide ? { guide: e.guide } : {}), avatar: url };
    });
    if (lack.length) scheduleThumbs(lack);
    return rows;
}

/**
 * 每张卡的说明书版本（不是说明书卡 = 0）：ui/guide-card.js 启动时找说明书卡用，不再把每张卡整条读一遍。
 * @param {string[]} ids
 * @returns {Promise<Map<string, number>>}
 */
export async function guideVersions(ids) {
    const m = await resolveEntries(ids);
    return new Map(ids.filter(id => m.has(id)).map(id => [id, m.get(id).guide ?? 0]));
}

/**
 * 当前卡的头像在内存里（state.avatar，可能刚换、还没落盘）：指纹和列表项一致就用列表项的小头像（还没有就是 ''，画占位），
 * 不一致（刚换还没存的）才用内存里的原图。
 * @param {{avatar?: string, sig?: string}|undefined} entry  listCards 的一项
 * @param {string} memAvatar
 */
export function displayAvatar(entry, memAvatar) {
    if (!memAvatar) return '';
    if (entry && entry.sig && entry.sig === avatarSig(memAvatar)) return entry.avatar;
    return memAvatar;
}

// ───────────────────────────── 后台补小头像 ─────────────────────────────

let timer = null, running = false, again = false;
let onlyIds = new Set();   // 只补这几张；fullScan 为真 = 全部扫一遍（启动时，顺便清孤儿）
let fullScan = false;
/** 后台补小头像还有没有活（已安排或正在做）。测试轮询用：false 了才能断言「没写 / 都补齐了」 */
export const thumbsBusy = () => !!timer || running;

/**
 * 安排一次后台补小头像（已经安排 / 在补了就不重复；补的过程中又有新需求会再补一轮）。
 * @param {string[]} [ids]  只看这几张卡；不给 = 全部扫一遍（启动时）
 */
export function scheduleThumbs(ids) {
    if (ids) for (const id of ids) onlyIds.add(id); else fullScan = true;
    if (running) { again = true; return; }
    if (timer) return;
    // 先等一等再进空闲回调：刚启动 / 刚点开列表时别和画界面抢主线程（老用户升级后要补一批）；卡刚写过的（导入 / 换头像）等得短一点
    timer = setTimeout(() => idle(() => { timer = null; run(); }), ids && !fullScan ? 600 : 3000);
}

async function run() {
    running = true;
    try {
        do {
            again = false;
            const all = fullScan, only = onlyIds;
            fullScan = false; onlyIds = new Set();
            let allKeys = null, ids = [...only];
            if (all) { allKeys = await store.keys(''); ids = allKeys.filter(k => k.startsWith(CARD_PREFIX)).map(k => k.slice(CARD_PREFIX.length)); }
            const entries = await resolveEntries(ids);   // 一次读完这些卡的目录项 / 小头像（老数据在这里读卡记录建目录项，原图留在 held 里）
            for (const id of ids) {
                if (!entries.has(id)) continue;
                try { await quietWait(); await new Promise(r => idle(r)); await ensureOne(id, entries.get(id)); } catch (e) { console.warn('小头像生成失败（列表照旧显示占位）', e?.message ?? e); }
            }
            if (all && !noWrite) await sweepOrphans(allKeys, new Set(ids));
        } while (again);
    } finally { running = false; held.clear(); }
}

/** 一张卡：需要小头像就生成并写进去 */
async function ensureOne(id, e) {
    const sig = e.sig;
    if (!sig) return;
    const tm = thumbMem.get(id);
    if (failedMem.get(id) === sig || (tm?.sig === sig && (tm.persisted || noWrite))) return;
    // 原图：读目录项时顺手留下的 → 当前卡的内存记录 → 最后才读一遍存储（只有「目录项在、小头像缺」的情况才会走到这里，卡记录这是第一次读）
    let avatar = held.get(id)?.sig === sig ? held.get(id).avatar : null;
    if (avatar == null) { const mine = recProvider?.(id); if (mine && avatarSig(mine.avatar) === sig) avatar = mine.avatar; }
    let url;
    if (tm?.sig === sig) url = tm.url;   // 本页生成过但存储里没有 / 写失败了：用内存里的重写，不重画
    else {
        if (avatar == null) {
            const rec = await store.get(cardKey(id));
            if (!rec || avatarSig(rec.avatar) !== sig) return;   // 卡没了 / 头像又换了：下一轮再说
            avatar = rec.avatar;
        }
        url = await makeThumb(avatar);
    }
    held.delete(id);
    const record = url ? { v: 1, sig, url } : { v: 1, sig, url: '', failed: true };
    if (url) thumbMem.set(id, { sig, url, persisted: false }); else failedMem.set(id, sig);
    if (!noWrite) {
        try {
            // 直接写，不用 store.transact 回头核对卡记录：transact 要在事务里把整条卡记录（带 1 MB 头像）再读一遍，这就是「整条记录读两遍」的第二遍。
            // 不核对也安全：生成期间头像换了，写进去的小头像指纹和新目录项对不上，列表当它过期；卡刚被删则留下一条孤儿，下次启动的全量扫描清掉
            await store.set(THUMB_PREFIX + id, record);
            if (url) thumbMem.set(id, { sig, url, persisted: true });
        } catch (err) {
            if (isWriterLost(err)) noWrite = true; else console.warn('小头像写入失败（列表照旧显示占位）', err?.message ?? err);
        }
    }
    if (url) emitReady(id, url);
}

/** 卡已经删了留下的目录项 / 小头像（比如旧版本的清理没带上）：清掉。键名用启动那次扫库读到的，不再扫 */
async function sweepOrphans(allKeys, live) {
    const ops = [];
    for (const k of allKeys) {
        if (k.startsWith(LIST_PREFIX) && !live.has(k.slice(LIST_PREFIX.length))) ops.push({ del: k });
        else if (k.startsWith(THUMB_PREFIX) && !live.has(k.slice(THUMB_PREFIX.length))) ops.push({ del: k });
    }
    if (ops.length) await store.batch(ops).catch(e => { if (isWriterLost(e)) noWrite = true; });
}

// ───────────────────────────── 画小头像 ─────────────────────────────

/** 先读 blob 再解码缩小（主线程之外）；不支持就返回 null 让调用方退回 Image + canvas */
async function thumbViaBitmap(avatar) {
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') return undefined;
    let bmp = null;
    try {
        const blob = await (await fetch(avatar)).blob();
        // 只给宽度、让浏览器按比例算高度：解码时就缩到 2 倍目标宽（再从中间裁正方形），不需要先知道原图尺寸。
        // 极扁的图（宽高比 < 1:2）缩完短边不到 128，清晰度略降，头像里不会有
        bmp = await createImageBitmap(blob, { resizeWidth: THUMB_SIZE * 2, resizeQuality: 'medium' });
        const side = Math.min(bmp.width, bmp.height), size = Math.min(THUMB_SIZE, side);
        const cv = new OffscreenCanvas(size, size);
        cv.getContext('2d').drawImage(bmp, Math.floor((bmp.width - side) / 2), Math.floor((bmp.height - side) / 2), side, side, 0, 0, size, size);
        const out = await cv.convertToBlob({ type: 'image/webp', quality: 0.85 });   // 不支持 webp 编码时浏览器给 png，照用
        const url = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsDataURL(out); });
        return typeof url === 'string' && url.length > 100 ? url : null;
    } catch { return undefined; }   // 任何一步不行：退回老办法
    finally { try { bmp?.close(); } catch { /* 没有 close */ } }
}

/**
 * 头像（data URL）→ 小头像 data URL；失败 = null。
 * 原图本来就小（≤ SMALL_AVATAR_CHARS 个字符）就原样当小头像，不解码不重编码。
 * 优先 createImageBitmap（解码 + 缩小都不在主线程）；不支持时退回 Image + canvas。
 * @param {string} avatar
 * @returns {Promise<string|null>}
 */
export async function makeThumb(avatar) {
    if (typeof avatar !== 'string' || !avatar.startsWith('data:image/')) return null;
    if (avatar.length <= SMALL_AVATAR_CHARS) return avatar;
    const viaBitmap = await thumbViaBitmap(avatar);
    if (viaBitmap !== undefined) return viaBitmap;
    return thumbViaImage(avatar);
}

function thumbViaImage(avatar) {
    return new Promise(resolve => {
        const im = new Image();
        const done = v => { clearTimeout(t); im.onload = im.onerror = null; resolve(v); };
        const t = setTimeout(() => done(null), 20000);
        im.onload = () => {
            try {
                const w = im.naturalWidth, h = im.naturalHeight;
                if (!w || !h) return done(null);
                const side = Math.min(w, h), size = Math.min(THUMB_SIZE, side);
                const c = document.createElement('canvas');
                c.width = c.height = size;
                c.getContext('2d').drawImage(im, Math.floor((w - side) / 2), Math.floor((h - side) / 2), side, side, 0, 0, size, size);
                let url = c.toDataURL('image/webp', 0.85);
                if (!url.startsWith('data:image/webp')) url = c.toDataURL('image/png');
                done(url.length > 100 ? url : null);
            } catch { done(null); }
        };
        im.onerror = () => done(null);
        im.decoding = 'async';
        im.src = avatar;
    });
}

// 卡记录一写 / 一删：对应的目录项内存项作废（存储里的目录项已经在同一个事务里更新了），并安排给这几张补小头像。
// 没换头像的卡补之前核对一下指纹就过了（ensureOne 里 thumbMem 的 sig 对得上就直接返回）
setOnCardsWritten(ids => {
    for (const id of ids) { entryMem.delete(id); held.delete(id); }
    scheduleThumbs(ids);
});
