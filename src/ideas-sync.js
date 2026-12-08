// Ideas 公开条目的「本机缓存 + 增量同步」的纯逻辑（2026-12-08）：不碰 DOM、不碰存储、不发请求（可以在 Node 里直接测）。
//
// 为什么有缓存：公开表可能有几千条、全文拉一遍很慢也费流量。进入应用先画缓存里的，再后台只问「新增 / 改过 / 被删」的，
// 其余的都存在本机。缓存是【可以重新拉的副本】：不进整体备份、不进任何导出（备份里仍然只有用户自己的私人条目 ideasMine）。
//
// 同步怎么问（请求在 src/ideas-api.js，调度在 src/ui/phone/ideas/ideas-app.js）：
//   模式 A（缓存里的行带 updated_at）：
//     ① listSince(缓存里最大的 updated_at)  → 新增 / 改过的行的全文（时间取自服务器给的行，不用本机时钟）
//     ② listIds()                           → 只有 id、likes 的清单：缓存里有、清单里没有 = 被删了；清单里有、缓存和 ① 里都没有 = 漏掉的，补取
//   模式 B（行里没有 updated_at，表上没这一列 / 没人维护）：
//     ② listIds(带 author、tags)             → 和缓存对比：新 id、或 author / tags 变了的，才取全文（listByIds）
//     内容本身被改而作者和标签没变的，模式 B 看不出来——所以超过 FULL_RESYNC_MS 没做过全量时，下一次同步改成全量（两种模式都一样，兜底）。
//   第一次（没有缓存）= 全量（list）。
//   点赞数变化不算「改过」：只随清单顺带更新 likes（数字已经不显示，点赞排序要用）。
//
// 缓存记录（IndexedDB 全局键 ideasCache，src/data-inventory.js STORE_KEYS.ideasCache）：
//   {version: 1, fullAt: <毫秒，上一次全量同步的本机时间，只用来判断「是不是太久没全量了」>, items: [{id, content, author, tags, likes, createdAt, updatedAt}]}
// 读入容错：不是对象 / 版本不对 / items 不是数组 = 没有缓存；坏条目丢掉；内容一律当不可信的纯文字（渲染时 textContent，和刚拉下来的一样）。
import { normalizeItem } from './ideas-api.js';

export const CACHE_KEY = 'ideasCache';
export const CACHE_VERSION = 1;
export const CACHE_MAX_ITEMS = 5000;          // 和 ideas-api.js MAX_ITEMS 一致（一次最多取这么多）
export const CACHE_MAX_CHARS = 6_000_000;     // 缓存里所有内容加起来最多这么多个字（每条上限 20000 字，5000 条最坏 1 亿字，不能全存）；超了丢最旧的（id 小的）
export const FULL_RESYNC_MS = 24 * 3600 * 1000;   // 超过这么久没全量同步过，下一次同步改成全量（兜底：表上 updated_at 没人维护 / 模式 B 时内容改动看不出来）

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 读缓存：认不出来 = null（当作没有缓存）。条目重新走一遍 normalizeItem（把存储里的东西当不可信的） */
export function normalizeCache(raw) {
    if (!isObj(raw) || raw.version !== CACHE_VERSION || !Array.isArray(raw.items)) return null;
    const items = [], seen = new Set();
    for (const x of raw.items) {
        const it = normalizeItem(isObj(x) ? { ...x, created_at: x.createdAt, updated_at: x.updatedAt } : null);
        if (!it || seen.has(it.id)) continue;
        // normalizeItem 读的是 ISO 字符串；缓存里存的是毫秒数，这里直接用存的毫秒（上面的 created_at / updated_at 经 Date.parse(数字) 会出错）
        it.createdAt = Number.isFinite(x.createdAt) && x.createdAt >= 0 ? x.createdAt : 0;
        it.updatedAt = Number.isFinite(x.updatedAt) && x.updatedAt >= 0 ? x.updatedAt : 0;
        seen.add(it.id);
        items.push(it);
    }
    items.sort((a, b) => a.id - b.id);
    const fullAt = Number.isFinite(raw.fullAt) && raw.fullAt > 0 ? raw.fullAt : 0;
    return { items, fullAt };
}

/** 写缓存的记录：最多 CACHE_MAX_ITEMS 条、内容总字数不超过 CACHE_MAX_CHARS，超了丢最旧的（id 小的） */
export function buildCacheRecord(items, fullAt) {
    const newestFirst = [...items].sort((a, b) => b.id - a.id);
    const keep = [];
    let chars = 0;
    for (const it of newestFirst) {
        if (keep.length >= CACHE_MAX_ITEMS) break;
        chars += it.content.length;
        if (chars > CACHE_MAX_CHARS) break;
        keep.push({ id: it.id, content: it.content, author: it.author, tags: it.tags, likes: it.likes, createdAt: it.createdAt, updatedAt: it.updatedAt });
    }
    keep.reverse();
    return { version: CACHE_VERSION, fullAt: Number(fullAt) > 0 ? Number(fullAt) : 0, items: keep };
}

/** 缓存里最大的 updated_at（毫秒，服务器给的）；0 = 没有一行带它 = 模式 B */
export const sinceOf = items => items.reduce((m, it) => Math.max(m, it.updatedAt || 0), 0);

/** 这一次该做全量吗：没有缓存内容、或太久没全量过 */
export const needFull = (items, fullAt, now) => !items.length || !(fullAt > 0) || now - fullAt > FULL_RESYNC_MS;

const sameTags = (a, b) => a.length === b.length && a.every((t, i) => t === b[i]);

/**
 * 清单对比之后，还要补取全文的 id：清单里有、缓存里没有、listSince 也没给的（新增但时间戳没跟上、或者模式 B 的新条目）；
 * 模式 B（清单行带 author / tags）里 author 或 tags 变了的也要取。
 * @param {object[]} cache  缓存里的条目
 * @param {object[]} idRows listIds 的结果
 * @param {object[]} changed listSince 的结果（模式 B 没有这一步 = []）
 */
export function idsToFetch(cache, idRows, changed) {
    const have = new Map(cache.map(it => [it.id, it]));
    const got = new Set(changed.map(it => it.id));
    const out = [];
    for (const r of idRows) {
        if (got.has(r.id)) continue;
        const old = have.get(r.id);
        if (!old) out.push(r.id);
        else if (('author' in r && r.author !== old.author) || ('tags' in r && !sameTags(r.tags, old.tags))) out.push(r.id);
    }
    return out;
}

/**
 * 把这次问到的合并进现有条目。
 * @param {object[]} current 现在内存里的公开条目（同步期间用户自己的新建 / 编辑已经落在里面了）
 * @param {{changed?: object[], fetched?: object[], idRows: object[], keep?: Set<number>}} got
 *    changed / fetched：取回来的全文行；idRows：现在服务器上有哪些 id（带 likes）；
 *    keep：同步期间用户自己动过的 id（新建 / 改完的）——不被「清单里没有」删掉、也不被刚取回来的（可能是旧的）覆盖
 * @returns {{items: object[], added: number[], modified: number[], removed: number[]}}  items 按 id 升序；added / modified / removed 是 id 列表
 */
export function applySync(current, { changed = [], fetched = [], idRows, keep = new Set() }) {
    const remote = new Map(idRows.map(r => [r.id, r]));
    const incoming = new Map();
    for (const it of [...changed, ...fetched]) incoming.set(it.id, it);
    const before = new Map(current.map(it => [it.id, it]));
    const out = new Map();
    const removed = [], modified = [], added = [];
    for (const it of current) {
        if (!remote.has(it.id) && !keep.has(it.id)) { removed.push(it.id); continue; }
        const inc = keep.has(it.id) ? null : incoming.get(it.id);
        const next = { ...(inc ?? it) };
        const r = remote.get(it.id);
        if (r) next.likes = r.likes;                 // 点赞数随清单顺带更新，不算「改过」
        if (inc && (inc.content !== it.content || inc.author !== it.author || !sameTags(inc.tags, it.tags))) modified.push(it.id);
        out.set(it.id, next);
    }
    for (const [id, it] of incoming) {
        if (before.has(id) || out.has(id)) continue;
        if (!remote.has(id)) continue;               // 取回来之后又被删了
        const next = { ...it };
        next.likes = remote.get(id).likes;
        out.set(id, next);
        added.push(id);
    }
    return { items: [...out.values()].sort((a, b) => a.id - b.id), added, modified, removed };
}
