// 角色卡列表的数据：卡目录 + 小头像（派生数据，契约见 types.js「卡头像缩略图」、纯逻辑见 src/card-thumb.js）。
//
// 读：listCardEntries() 只读 cardlist:<id> 和 thumb:<id>（都很小），不读整条卡记录。
//   · 目录项在 → 名字 / 时间 / 头像指纹直接用；小头像和指纹对得上 → 用小头像；
//   · 小头像没有 / 过期 → 这一张退回读卡记录拿原图顶着，并安排后台补小头像；
//   · 目录项没有（老用户第一次打开）→ 读卡记录，顺手把目录项补写进去；
//   · 生成失败过（图坏了 / 浏览器解不开）→ 记 failed，之后不再试，列表照旧用原图（和以前一样，不会空白也不会卡死）。
// 写：scheduleThumbs() 在空闲时一张一张补，补一张让出一次主线程，不挡启动和滚动。
//   写入走 store.transact（过写入闸门：只读标签页写不进去，会收到 WriterLostError，这时只记在内存里，不再试写）。
//   transact 里重新核对卡记录的头像指纹：生成期间用户换了头像 / 删了卡就不写。
import { store, isWriterLost, setOnCardsWritten } from '../store.js';
import { cardKey } from '../migrate.js';
import {
    LIST_PREFIX, THUMB_PREFIX, CARD_PREFIX, SMALL_AVATAR_CHARS, cardListEntry, validListEntry, thumbMatches, avatarSig, cropPlan,
} from '../card-thumb.js';

/** 本页生成过的小头像（卡 id → {sig, url}）：只读标签页写不进存储时靠它不重复生成 */
const mem = new Map();
/** 已经知道生成不出来的（卡 id → sig）：本页内不再试（存储里的 failed 记录同理） */
const failedMem = new Map();
let noWrite = false;          // 写过一次被拒（只读标签页 / 写入权丢了）后不再试写
let onReady = null;           // 补完一批后通知（archive.js 登记：让 Meetup 重画）
export const setOnThumbsReady = fn => { onReady = typeof fn === 'function' ? fn : null; };

const idle = fn => (typeof requestIdleCallback === 'function' ? requestIdleCallback(() => fn(), { timeout: 3000 }) : setTimeout(fn, 400));

/**
 * 所有卡的列表项（不含存档数、没排序）：[{id, name, avatar, sig, createdAt, usedAt}]。
 * avatar = 小头像；还没有小头像的是原图（顶着）；没头像 = ''。
 */
export async function listCardEntries(allKeys) {
    const ids = (allKeys ?? await store.keys(CARD_PREFIX)).filter(k => k.startsWith(CARD_PREFIX)).map(k => k.slice(CARD_PREFIX.length));
    // 目录项和小头像一个事务读完（逐个 get 各开一个事务，几十张卡时就是几十个事务）
    let pre = [];
    try { pre = await store.getMany([...ids.map(id => LIST_PREFIX + id), ...ids.map(id => THUMB_PREFIX + id)]); } catch { /* 读不出来按没有算，下面逐张退回读卡记录 */ }
    const backfill = [];
    let needThumb = false;
    const rows = await Promise.all(ids.map(async (id, i) => {
        const meta = pre[i] ?? null, th = pre[ids.length + i] ?? null;
        if (validListEntry(meta) && meta.id === id) {
            const base = { id, name: meta.name ?? '?', sig: meta.sig, createdAt: meta.createdAt, usedAt: meta.usedAt ?? meta.createdAt };
            if (!meta.sig) return { ...base, avatar: '' };
            if (thumbMatches(th, meta.sig) && th.url && !th.failed) return { ...base, avatar: th.url };
            const m = mem.get(id);
            if (m?.sig === meta.sig) return { ...base, avatar: m.url };
            // 小头像没有 / 过期：读卡记录拿原图顶着
            const rec = await store.get(cardKey(id)).catch(() => null);
            if (!rec) return null;
            if (!(th?.sig === meta.sig && th.failed) && failedMem.get(id) !== meta.sig) needThumb = true;
            return { ...base, avatar: rec.avatar ?? '' };
        }
        // 目录项缺 / 坏（老数据）：读卡记录，顺手补目录项
        const rec = await store.get(cardKey(id)).catch(() => null);
        if (!rec) return null;
        const e = cardListEntry(rec);
        backfill.push({ set: LIST_PREFIX + id, value: { ...e, id } });
        if (e.sig) needThumb = true;
        return { id, name: e.name, sig: e.sig, createdAt: e.createdAt, usedAt: e.usedAt, avatar: rec.avatar ?? '' };
    }));
    if (backfill.length && !noWrite) store.batch(backfill).catch(e => { if (isWriterLost(e)) noWrite = true; });   // 补写失败不影响列表
    if (needThumb || backfill.length) scheduleThumbs();
    return rows.filter(Boolean);
}

/**
 * 当前卡的头像在内存里（state.avatar，可能刚换、还没落盘）：指纹和列表项一致就用列表项的小头像，不一致（刚换的）才用内存里的原图。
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
let onlyIds = new Set();   // 只补这几张（卡记录刚写过的）；scheduleThumbs() 不带参数 = 全部扫一遍
let fullScan = false;
/** 后台补小头像还有没有活（已安排或正在做）。测试轮询用：false 了才能断言「没写 / 都补齐了」 */
export const thumbsBusy = () => !!timer || running;
/**
 * 安排一次后台补小头像（已经安排 / 在补了就不重复；补的过程中又有新需求会再补一轮）。
 * @param {string[]} [ids]  只看这几张卡（卡记录刚写过）；不给 = 全部扫一遍（启动、列表发现缺小头像时）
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
    let wrote = 0;
    try {
        do {
            again = false;
            const all = fullScan, only = onlyIds;
            fullScan = false; onlyIds = new Set();
            const ids = (await store.keys(CARD_PREFIX)).map(k => k.slice(CARD_PREFIX.length));
            for (const id of ids) {
                if (!all && !only.has(id)) continue;
                try { if (await ensureOne(id)) wrote++; } catch (e) { console.warn('小头像生成失败（列表照旧用原图）', e?.message ?? e); }
                await new Promise(r => idle(r));   // 一张一让：不挡主线程
            }
            if (all && !noWrite) await sweepOrphans(new Set(ids));
        } while (again);
    } finally { running = false; }
    if (wrote && onReady) { try { onReady(); } catch { /* 界面重画出错不影响 */ } }
}

/** 一张卡：需要小头像就生成并写进去。返回有没有产生新的小头像（要通知界面重画） */
async function ensureOne(id) {
    const [meta, th] = await Promise.all([store.get(LIST_PREFIX + id), store.get(THUMB_PREFIX + id)]);
    let rec = null;
    let sig = validListEntry(meta) ? meta.sig : null;
    if (sig === null) {   // 目录项缺：读一次卡记录
        rec = await store.get(cardKey(id));
        if (!rec) return false;
        sig = avatarSig(rec.avatar);
        if (!noWrite) await store.set(LIST_PREFIX + id, { ...cardListEntry(rec), id }).catch(e => { if (isWriterLost(e)) noWrite = true; });
    }
    if (!sig) return false;
    if (thumbMatches(th, sig) || (noWrite && (mem.get(id)?.sig === sig || failedMem.get(id) === sig))) return false;
    rec = rec ?? await store.get(cardKey(id));
    if (!rec || avatarSig(rec.avatar) !== sig) return false;   // 这时候头像又换了：下一轮再说
    // 本页生成过但存储里没有 / 坏了（被清掉、之前写失败）：用内存里的重写一遍，不重新画
    const m = mem.get(id);
    const url = m?.sig === sig ? m.url : failedMem.get(id) === sig ? null : await makeThumb(rec.avatar);
    const record = url ? { v: 1, sig, url } : { v: 1, sig, url: '', failed: true };
    if (url) mem.set(id, { sig, url }); else failedMem.set(id, sig);
    if (noWrite) return !!url;
    try {
        await store.transact([cardKey(id)], ([cur]) => (cur && avatarSig(cur.avatar) === sig ? [{ set: THUMB_PREFIX + id, value: record }] : []));
    } catch (e) {
        if (isWriterLost(e)) noWrite = true; else console.warn('小头像写入失败（列表照旧用原图）', e?.message ?? e);
    }
    return !!url;
}

/** 卡已经删了留下的目录项 / 小头像（比如旧版本的清理没带上）：清掉 */
async function sweepOrphans(live) {
    const [lists, thumbs] = await Promise.all([store.keys(LIST_PREFIX), store.keys(THUMB_PREFIX)]);
    const ops = [];
    for (const k of lists) if (!live.has(k.slice(LIST_PREFIX.length))) ops.push({ del: k });
    for (const k of thumbs) if (!live.has(k.slice(THUMB_PREFIX.length))) ops.push({ del: k });
    if (ops.length) await store.batch(ops).catch(e => { if (isWriterLost(e)) noWrite = true; });
}

// ───────────────────────────── 画小头像 ─────────────────────────────

/**
 * 头像（data URL）→ 小头像 data URL；失败 = null。
 * 原图本来就小（≤ SMALL_AVATAR_CHARS 个字符）就原样当小头像，不解码不重编码。
 * 优先 webp（体积小、保留透明）；浏览器不支持 webp 编码时 toDataURL 会悄悄给 png，照用。
 * @param {string} avatar
 * @returns {Promise<string|null>}
 */
export function makeThumb(avatar) {
    if (typeof avatar !== 'string' || !avatar.startsWith('data:image/')) return Promise.resolve(null);
    if (avatar.length <= SMALL_AVATAR_CHARS) return Promise.resolve(avatar);
    return new Promise(resolve => {
        const im = new Image();
        const done = v => { clearTimeout(t); im.onload = im.onerror = null; resolve(v); };
        const t = setTimeout(() => done(null), 20000);
        im.onload = () => {
            try {
                const w = im.naturalWidth, h = im.naturalHeight;
                if (!w || !h) return done(null);
                const { sx, sy, side, size } = cropPlan(w, h);
                const c = document.createElement('canvas');
                c.width = c.height = size;
                c.getContext('2d').drawImage(im, sx, sy, side, side, 0, 0, size, size);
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

// 卡记录一写进去就安排给这几张补小头像（导入 / 换头像 / 恢复备份 / 酒馆 zip 导入都是写卡记录）；没换头像的卡，补之前核对一下就过了
setOnCardsWritten(ids => scheduleThumbs(ids));
