// Ideas 的纯逻辑：筛选、排序、查重、user⇌char 互换、本机点赞列表的整理。不碰 DOM、不碰存储、不发请求（可以在 Node 里直接测）。
//
// 条目形状（src/ideas-api.js normalizeItem 出来的）：{id, content, author, tags: string[], likes, createdAt, updatedAt}（时间是毫秒数）。
// 表里的内容是任何人都能写的公开内容：这里只当字符串处理，渲染时一律 textContent（见 src/ui/phone/ideas/）。

export const PREVIEW_CHARS = 150;
export const LIKED_MAX = 2000;

/**
 * 保存时的作者：去掉首尾空白后为空 → 'unknown'（和 Moon 那页一样；表里 author 是 not null，也不能发 null）。公开和私人条目都用它，格式统一。
 * 只用在【写】的时候；读入时表里 / 本机已有的空作者不改写（显示时没有作者就不显示 by）。
 */
export const DEFAULT_AUTHOR = 'unknown';
export const cleanAuthor = a => String(a ?? '').trim() || DEFAULT_AUTHOR;

/** 卡片上显示的前 150 个字（按字符，不劈开代理对）；超出加「…」 */
export function clip(text, n = PREVIEW_CHARS) {
    const chars = Array.from(String(text ?? ''));
    return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('');
}

/**
 * 筛选：内容不分大小写子串；作者精确；标签「同时满足」。
 * @param {object[]} items
 * @param {{keyword?: string, author?: string|null, tags?: string[]}} f
 */
export function filterItems(items, { keyword = '', author = null, tags = [], onlyMine = false } = {}) {
    const kw = String(keyword ?? '').trim().toLowerCase();
    return items.filter(it => {
        if (onlyMine && !it.mine) return false;
        if (kw && !it.content.toLowerCase().includes(kw)) return false;
        if (author && it.author !== author) return false;
        return tags.every(t => it.tags.includes(t));
    });
}

/** 排序（不改原数组）。likes：赞多的在前、同赞数新的在前；created：新的在前；random：按 order（id → 序号，shuffleOrder 洗出来的）排，没登记的排最后 */
export function sortItems(items, mode, order = null) {
    // id 公开的是数字、私人的是字符串（'p-…'）：同时间时数字比数字、其余按字符串比，保证排序稳定
    const byId = (a, b) => (typeof a.id === 'number' && typeof b.id === 'number' ? b.id - a.id : String(b.id).localeCompare(String(a.id)));
    const byNew = (a, b) => b.createdAt - a.createdAt || byId(a, b);
    const out = [...items];
    // 点赞排序：私人条目没有赞，排在最前面（按时间新的在前），后面才是公开的按赞数
    if (mode === 'likes') out.sort((a, b) => (b.mine ? 1 : 0) - (a.mine ? 1 : 0) || (a.mine ? 0 : b.likes - a.likes) || byNew(a, b));
    else if (mode === 'random') {
        const pos = id => (order && order.has(id) ? order.get(id) : Infinity);
        out.sort((a, b) => pos(a.id) - pos(b.id) || byNew(a, b));
    } else out.sort(byNew);
    return out;
}

/** 洗一遍：返回 Map(id → 序号)。rand 可替换（测试用）。每次进入 / 点按钮时洗一次，之后重画沿用这份，所以列表不会每次重画都乱跳 */
export function shuffleOrder(items, rand = Math.random) {
    const ids = items.map(it => it.id);
    for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    return new Map(ids.map((id, i) => [id, i]));
}

/** 标签 / 作者的计数，按条数多的在前、同数按名字排。空的不算 */
function countBy(items, pick) {
    const m = new Map();
    for (const it of items) for (const k of pick(it)) if (k) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
export const tagCounts = items => countBy(items, it => it.tags);
export const authorCounts = items => countBy(items, it => [it.author]);

/** 输入时的作者建议：名字里含输入（不分大小写）的作者，带条数；输入为空 = 不建议 */
export function authorSuggestions(items, typed, limit = 8) {
    const q = String(typed ?? '').trim().toLowerCase();
    if (!q) return [];
    return authorCounts(items).filter(a => a.name.toLowerCase().includes(q)).slice(0, limit);
}

/** 查重：和别的条目 content.trim() 完全相同的那一条（excludeId = 正在编辑的这一条自己）；没有返回 null */
export function findDuplicate(items, content, excludeId = null) {
    const c = String(content ?? '').trim();
    if (!c) return null;
    return items.find(it => it.id !== excludeId && it.content.trim() === c) ?? null;
}

/**
 * 把文字里的 user 和 char 互换（和 Moon 一样：子串也换，users → chars、{{user}} → {{char}}），匹配不分大小写；
 * 换过去后保持原来的大小写样子：全大写 → 全大写，首字母大写 → 首字母大写，其余小写。
 */
export function swapUserChar(text) {
    return String(text ?? '').replace(/user|char/gi, m => {
        const to = m.toLowerCase() === 'user' ? 'char' : 'user';
        if (m === m.toUpperCase()) return to.toUpperCase();
        if (m[0] === m[0].toUpperCase()) return to[0].toUpperCase() + to.slice(1);
        return to;
    });
}

/** 标签整理：去空白、去空的、去重、保持顺序 */
export function cleanTags(tags) {
    const seen = new Set();
    const out = [];
    for (const t of Array.isArray(tags) ? tags : []) {
        const s = String(t ?? '').trim();
        if (s && !seen.has(s)) { seen.add(s); out.push(s); }
    }
    return out;
}

/** 本机点过赞的 id 列表：读入容错（只留正整数、去重、最多 LIKED_MAX 个，超出留最新的） */
export function normalizeLiked(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const v of raw) if (Number.isInteger(v) && v > 0 && !seen.has(v)) { seen.add(v); out.push(v); }
    return out.slice(-LIKED_MAX);
}
/** 点赞 / 取消赞后的新列表（新的放最后；满了丢最老的） */
export function withLiked(list, id, liked) {
    const rest = normalizeLiked(list).filter(x => x !== id);
    if (liked) rest.push(id);
    return rest.slice(-LIKED_MAX);
}

/** 筛不到时的说明（用了哪些条件）；没有任何条件 = 'wandering……' */
export function emptyMessage({ keyword = '', author = null, tags = [], onlyMine = false } = {}) {
    const f = [];
    if (onlyMine) f.push('仅自己可见');
    if (String(keyword ?? '').trim()) f.push(`包含「${String(keyword).trim()}」`);
    if (author) f.push(`作者为「${author}」`);
    if (tags.length) f.push('同时有所选标签');
    return f.length ? `没有${f.join('且')}的指令` : 'wandering……';
}

// ───────────────────────────── 私人条目（只存本机，从不上传） ─────────────────────────────
// 形状和公开的统一，只是没有 likes：{id: 'p-…', content, author, tags[], createdAt, updatedAt}（时间是毫秒数）。
// 存在全局记录的 ideasMine 字段（数组）；一条都没有时【不写】这个字段（migrate.js OPTIONAL_GLOBAL_KEYS，和便签同一个规矩）。
// 界面里的列表把它们和公开的混在一起，靠 mine: true 区分（那个标记只在内存里，不存）。

const isObjM = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTimeM = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
export const MINE_PREFIX = 'p-';
export const CONTENT_MAX = 20000;   // 表上的约束：1–20000 字（ideas-api.js 转出口）
/** 内容的比较口径（查重 / 并集共用）：去首尾空白后完全相同 */
export const mineKey = it => String(it?.content ?? '').trim();

/** 读进来的一条私人条目整理成标准形状；认不出来（不是对象、内容不是非空文字）返回 null。内容超长截断到上限。id 缺 / 不带前缀时用 newId() 生成带前缀的 */
export function normalizeMine(raw, { newId, now }) {
    if (!isObjM(raw) || typeof raw.content !== 'string' || !raw.content.trim()) return null;
    const createdAt = isTimeM(raw.createdAt) ? raw.createdAt : now;
    const out = {
        id: typeof raw.id === 'string' && raw.id.startsWith(MINE_PREFIX) && raw.id.length > MINE_PREFIX.length ? raw.id : MINE_PREFIX + newId(),
        content: raw.content.slice(0, CONTENT_MAX),
        author: typeof raw.author === 'string' ? raw.author.trim().slice(0, 60) : '',
        tags: Array.isArray(raw.tags) ? cleanTags(raw.tags.filter(t => typeof t === 'string')) : [],
        createdAt,
        updatedAt: isTimeM(raw.updatedAt) ? raw.updatedAt : createdAt,
    };
    // unsent：「可能其实已经传上去了」的标记（上传失败 / 超时兜底转成私人的、或私人 → 公开传到一半的）。默认不写，只认 true；
    // 之后任何一次列表加载成功时，带它的条目要是和某条公开条目 content.trim() 相同，就说明其实传上去了，本机这条悄悄删掉（settleUnsent）
    if (raw.unsent === true) out.unsent = true;
    return out;
}

/** 整个列表的容错：不是数组 → []；坏的丢掉；id 重复的后面那条换新 id（内容不丢） */
export function normalizeMineList(raw, deps) {
    if (!Array.isArray(raw)) return [];
    const out = [], seen = new Set();
    for (const r of raw) {
        const n = normalizeMine(r, deps);
        if (!n) continue;
        while (seen.has(n.id)) n.id = MINE_PREFIX + deps.newId();
        seen.add(n.id);
        out.push(n);
    }
    return out;
}

/**
 * 列表加载成功后清理 unsent：带 unsent 标记、且和某条公开条目 content.trim() 相同的私人条目 = 其实已经传上去了（只是回包丢了 / 超时），删掉本机这条。
 * @returns {{list: object[], removed: number}}
 */
export function settleUnsent(mine, publicItems) {
    const have = new Set((publicItems ?? []).map(mineKey));
    const list = (mine ?? []).filter(m => !(m.unsent === true && have.has(mineKey(m))));
    return { list, removed: (mine ?? []).length - list.length };
}

/**
 * 恢复备份时取并集：本机的原样在前（不删不改）；备份里的逐条容错，content.trim() 和已有的（含本次已加进来的）相同就跳过
 * （作者 / 标签不同也算同一条，保留本机那份）；id 撞了换新的。
 * @returns {{list: object[], added: number, skipped: number, invalid: number}}
 */
export function mergeMine(list, items, deps) {
    const out = [...list];
    const have = new Set(out.map(mineKey));
    const ids = new Set(out.map(n => n.id));
    let added = 0, skipped = 0, invalid = 0;
    for (const raw of Array.isArray(items) ? items : []) {
        const n = normalizeMine(raw, { newId: () => deps.newId(), now: deps.now });
        if (!n) { invalid++; continue; }
        const k = mineKey(n);
        if (have.has(k)) { skipped++; continue; }
        while (ids.has(n.id)) n.id = MINE_PREFIX + deps.newId();
        have.add(k); ids.add(n.id);
        out.push(n);
        added++;
    }
    return { list: out, added, skipped, invalid };
}
