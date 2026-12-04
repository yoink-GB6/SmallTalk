// Ideas 应用（手机里的「番外指令奇思妙想广场」，2026-12-05）：一张所有人共用的公开表，卡片列表 + 搜索 / 作者 / 标签 / 排序 + 新建 / 编辑 / 点赞。
//
// 数据在 Supabase 上的一张公开表里，用浏览器自带 fetch 直接读写（src/ideas-api.js，请求里只有公开 key 和用户亲手填的内容）。
// 进入应用时拉一次（从桌面点进来每次都重拉并重洗随机序；加载失败时列表里有「重试」；没有刷新按钮）。
// 自己的新建 / 编辑 / 删除是【乐观更新】：弹框点了就关、列表马上变，请求在后台走；失败时不丢用户写的东西、也不产生重复（见下面 ops）。
// 不缓存到本机、不新增 IndexedDB 数据；本机只记两个 localStorage 小键（见 ideas-store.js）。
// 【安全】表里的内容人人可写，一律当不可信文本：卡片和弹框里全用文本节点 / textContent（见 ideas-dialogs.js 文件头）；
// 不自动发给模型、不自动填进任何输入框，只有用户点了才复制到剪贴板。
//
// 接缝：apps.js 的 buildAppView 遇到 'ideas' 调 buildIdeasBody() 要内容区（标题栏用通用的）；
// 这里自己登记 onAppHome（从桌面点图标 = 重新拉一次）和 onPhoneShown（第一次进入时拉）。后退键：弹框归 app.js 统一管，应用内没有别的层。
import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { onAppHome, onPhoneShown, onAppLayers, phoneNavChanged } from '../phone.js';
import { onLongPress, copyText } from '../chat/chat-ui.js';
import { ideasApi } from '../../../ideas-api.js';
import { clip, filterItems, sortItems, shuffleOrder, tagCounts, authorSuggestions, emptyMessage, settleUnsent, mineKey, cleanAuthor } from '../../../ideas.js';
import { loadLiked, saveLiked } from './ideas-store.js';
import { mineList, mineView, addMine, updateMine, removeMine, replaceMine, flushMine } from './ideas-mine.js';
import { openPreview, openEditor } from './ideas-dialogs.js';

const SHOW_STEP = 100;   // 一次最多画这么多张卡（点「再显示一些」加一页）；几千条全画出来手机会卡
const SORTS = [
    { id: 'likes', label: '♥ 点赞', title: '当前：按点赞数排序，点一下换成时间排序' },
    { id: 'created', label: '◷ 时间', title: '当前：按时间排序（新的在前），点一下换成随机排序' },
    { id: 'random', label: '⁂ 随机', title: '当前：随机排序，点一下重新洗牌，再点换成点赞排序' },
];

// 状态都在模块里（应用的画面只建一次）
const S = {
    api: ideasApi,
    items: [], status: 'idle',        // idle | loading | ready | error
    error: '', started: false, seq: 0,
    keyword: '', author: null, tags: [], onlyMine: false, sort: 'likes', order: null,
    liked: new Set(), inflight: new Set(), shown: SHOW_STEP, ctl: null,
    // 进行中的乐观更新（都只在内存里；刷新列表时重新叠上去，所以不会被新拉下来的数据冲掉、也不会变成两份）
    creating: new Map(),     // 临时 id（u-N）→ 正在上传的新公开条目（视图项，pending: 'upload'）
    editing: new Map(),      // 公开条目 id → 正在保存的新内容（视图项，pending: 'save'）
    deleting: new Set(),     // 正在删的公开条目 id（先从列表里藏起来）
    uploadingMine: new Set(),// 正在「私人 → 公开」上传的私人条目 id（锁标记留着，另加「上传中」）
    seqTmp: 0,
};
const el = {};

/** 测试用：换掉数据层（页面里不用） */
export function _setIdeasApi(api) { S.api = api; }

/** 列表里的全部：本机私人的（mine: true）+ 表里公开的。私人的永远不会进任何请求 */
/**
 * 表里公开的部分 + 进行中的叠加：正在保存的换成新内容、正在删的藏起来、正在上传的新条目排在后面。
 * 正在上传的新条目要是内容已经出现在拉下来的数据里（请求其实已经成功了、只是回包还没到），就不再重复画它。
 */
function publicView() {
    const out = S.items.filter(x => !S.deleting.has(x.id)).map(x => S.editing.get(x.id) ?? x);
    const have = new Set(S.items.map(mineKey));
    for (const it of S.creating.values()) if (!have.has(mineKey(it))) out.push(it);
    return out;
}
const allItems = () => [...mineList().map(m => ({ ...mineView(m), pending: S.uploadingMine.has(m.id) ? 'upload' : null })), ...publicView()];
function reshuffle() { S.order = shuffleOrder(allItems()); }

async function load() {
    const my = ++S.seq;
    S.ctl?.abort();             // 上一次还没回来就先取消它，别让两次并发互相覆盖
    S.ctl = new AbortController();
    S.status = 'loading';
    S.liked = loadLiked();
    paint();
    const r = await S.api.list({ signal: S.ctl.signal });
    if (my !== S.seq) return;   // 又点了一次刷新：以新的为准
    if (r.ok) {
        S.items = r.items; S.status = 'ready'; S.error = ''; reshuffle(); S.shown = SHOW_STEP;
        // 任何一次列表加载成功（进入应用、重试都算）：带 unsent 标记、且和公开条目内容相同的私人条目 = 其实已经传上去了，悄悄删掉本机这条（一次写入）
        const settled = settleUnsent(mineList(), r.items);
        if (settled.removed) replaceMine(settled.list);
    } else {
        S.error = r.error;
        S.status = S.items.length ? 'ready' : 'error';   // 已经有一份旧的就留着，只提示一下
        if (S.items.length) toast(`加载失败：${r.error}`, 'error');
    }
    paint();
}

/** 进入应用（从桌面点图标、或第一次打开）：重拉一次 */
function enter() {
    S.started = true;
    S.shown = SHOW_STEP;
    if (S.sort === 'random') reshuffle();
    load();
}

const visible = () => sortItems(filterItems(allItems(), { keyword: S.keyword, author: S.author, tags: S.tags, onlyMine: S.onlyMine }), S.sort, S.order);

// ───────────────────────────── 动作 ─────────────────────────────

async function copyItem(it) {
    toast((await copyText(it.content)) ? '已复制到剪贴板' : '复制失败，请手动复制', 'ok');
}

async function toggleLike(it) {
    if (S.inflight.has(it.id)) return;
    S.inflight.add(it.id);
    const was = S.liked.has(it.id);
    const prevLikes = it.likes;
    // 乐观更新：先改界面，失败再回滚
    it.likes = Math.max(0, it.likes + (was ? -1 : 1));
    S.liked = saveLiked(it.id, !was);
    paintGrid();
    const r = await S.api.like(it.id, was ? -1 : 1);
    S.inflight.delete(it.id);
    if (r.ok) it.likes = r.likes; else {
        it.likes = prevLikes;
        S.liked = saveLiked(it.id, was);
        toast(`没点成：${r.error}`, 'error');
    }
    paintGrid();
}

function preview(it) { openPreview(it, { onEdit: editItem }); }
/** draft：编辑失败后重新打开时，弹框里放用户刚才改的字（而不是原内容） */
function editItem(it, draft = null) {
    openEditor({ item: it, items: allItems(), draft, ops, onView: preview });
}
function newItem() {
    openEditor({ item: null, items: allItems(), ops, onView: preview });
}

// ───────────────────────────── 乐观更新（ops）─────────────────────────────
// 弹框点保存 / 删除就关，列表马上变，请求在后台走。每个操作失败（含 15 秒超时）时：用户写的东西不丢、也不产生重复。
// 数据层（ideas-api.js）的超时是底下的保险：请求挂住不回，到点当失败，所以下面每条路径都一定会走到「成功」或「失败」之一。
// 同步的（本机的）操作返回 {ok, error}（被拒时弹框留着）；异步的（要上传的）立刻返回、结果走 toast 和列表。

const repaint = () => paint();
const newTmpId = () => `u-${++S.seqTmp}`;
const fieldsOf = it => ({ content: it.content, author: it.author, tags: it.tags });

const ops = {
    /** 新建私人条目（纯本机，同步） */
    createMine(f) { const r = addMine(f); if (r.ok) { S.order?.set(r.item.id, -1); repaint(); toast('已保存', 'ok'); } return r; },
    /** 改私人条目（纯本机，同步） */
    editMine(id, f) { const r = updateMine(id, f); if (r.ok) repaint(); if (r.ok) toast('已保存', 'ok'); return r; },
    /** 删私人条目（纯本机，同步） */
    deleteMine(id) { const r = removeMine(id); if (r.ok) { repaint(); toast('已删除', 'ok'); } return r; },

    /** 新建公开：卡片马上出现（带「上传中」）；成功换成服务端那一行；失败 / 超时 → 自动转成私人条目存本机（带 unsent 标记防重复） */
    createPublic(f) {
        // 数据层防重复：同样内容已经有一条在上传的，忽略（弹框已关，连点不了；这是第二道）
        for (const it of S.creating.values()) if (mineKey(it) === mineKey(f)) return;
        const tid = newTmpId(), now = Date.now();
        S.creating.set(tid, { id: tid, content: f.content, author: cleanAuthor(f.author), tags: f.tags, likes: 0, createdAt: now, updatedAt: now, pending: 'upload' });
        S.order?.set(tid, -1);
        repaint();
        (async () => {
            const r = await S.api.create(f);
            S.creating.delete(tid);
            if (r.ok) {
                const i = S.items.findIndex(x => x.id === r.item.id);
                if (i >= 0) S.items[i] = r.item; else { S.items.push(r.item); S.order?.set(r.item.id, -1); }
                repaint();
                return;
            }
            // 失败：自动转成私人条目存本机。请求其实可能已经成功了（回包丢了），所以带 unsent，下次列表加载时发现公开的里已经有同内容就悄悄删掉这条
            const m = addMine({ ...f, unsent: true });
            repaint();
            if (m.ok) { S.order?.set(m.item.id, -1); toast('没传上去，先存成仅自己可见了，稍后可以再改成公开', 'error'); } else {
                toast(`没传上去，本机也没存成（${m.error}）`, 'error');
                editItem(null, { ...f, vis: 'public' });   // 实在存不下：把用户写的字放回新建弹框，不丢
            }
        })();
    },

    /** 改公开（范围没变）：卡片马上显示新内容（带「保存中」）；成功用返回的行替换；失败 / 超时 → 卡片恢复原内容，重新打开编辑弹框（里面是用户刚才改的字） */
    editPublic(item, f) {
        S.editing.set(item.id, { ...item, ...f, author: cleanAuthor(f.author), pending: 'save' });
        repaint();
        (async () => {
            const r = await S.api.update(item.id, f);
            S.editing.delete(item.id);
            if (r.ok) {
                const i = S.items.findIndex(x => x.id === item.id);
                if (i >= 0) S.items[i] = r.item; else S.items.push(r.item);
                repaint();
                return;
            }
            repaint();
            toast('没保存上，再试一次', 'error');
            editItem(S.items.find(x => x.id === item.id) ?? item, { ...f, vis: 'public' });
        })();
    },

    /** 删公开：卡片马上消失；失败 / 超时 → 放回原位 */
    deletePublic(item) {
        S.deleting.add(item.id);
        repaint();
        (async () => {
            const r = await S.api.remove(item.id);
            S.deleting.delete(item.id);
            if (r.ok) S.items = S.items.filter(x => x.id !== item.id); else toast(`没删成功：${r.error}`, 'error');
            repaint();
        })();
    },

    /** 私人 → 公开：先把改动存本机（并打上 unsent：万一上传其实成功了而回包丢了，下次加载能对上），卡片显示「上传中」（锁标记留着）；
     *  成功 → 删本机那条、换成公开的行；失败 / 超时 → 仍是私人的 */
    mineToPublic(item, f) {
        const u = updateMine(item.id, { ...f, unsent: true });
        if (!u.ok) return u;
        S.uploadingMine.add(item.id);
        repaint();
        (async () => {
            const r = await S.api.create(f);
            S.uploadingMine.delete(item.id);
            if (r.ok) {
                removeMine(item.id);
                const i = S.items.findIndex(x => x.id === r.item.id);
                if (i >= 0) S.items[i] = r.item; else { S.items.push(r.item); S.order?.set(r.item.id, -1); }
                repaint();
                toast('已上传', 'ok');
            } else {
                repaint();
                toast('没传上去，还是仅自己可见', 'error');
            }
        })();
        return { ok: true };
    },

    /** 公开 → 私人（弹框里已经确认过）：本机先存、卡片立刻变成带锁的；后台等本机落盘确认后再 DELETE 表里那条；
     *  DELETE 失败 / 超时 / 落盘没确认 → 公开那条重新出现（两边都在，不丢） */
    publicToMine(item, f) {
        const m = addMine(f);
        if (!m.ok) return m;
        S.order?.set(m.item.id, -1);
        S.deleting.add(item.id);
        repaint();
        (async () => {
            let ok = false;
            if (await flushMine()) ok = (await S.api.remove(item.id)).ok;
            S.deleting.delete(item.id);
            if (ok) S.items = S.items.filter(x => x.id !== item.id); else toast('本机已存一份，公开的那条没删掉。两边现在都有这条', 'error');
            repaint();
        })();
        return { ok: true };
    },
};

// ───────────────────────────── 画面 ─────────────────────────────

function card(it) {
    let longAt = 0;
    const liked = S.liked.has(it.id);
    const c = h('div', {
        class: 'card ideas-item', 'data-fk': 'ideas-item', 'data-id': String(it.id), role: 'button', tabindex: '0',
        title: '点一下复制全文；长按（电脑右键）预览',
        onclick: () => { if (Date.now() - longAt < 800) return; copyItem(it); },   // 触屏长按抬手后会补一个 click，别当成复制
        onkeydown: e => { if (e.key === 'Enter') copyItem(it); },
    },
        h('div', { class: 'ideas-text' }, clip(it.content)),
        it.tags.length ? h('div', { class: 'ideas-meta' }, it.tags.map(t => h('span', { class: 'badge ideas-tag' }, t))) : null,
        h('div', { class: 'ideas-foot-row' },
            h('span', { class: 'ideas-by dim' }, it.author ? `by ${it.author}` : ''),
            h('span', { class: 'ideas-badges' },
                it.mine ? h('span', { class: 'badge ideas-lock', title: '仅自己可见（只存在这台设备上）' }, icon('ideas-lock'), ' 仅自己') : null,
                it.pending ? h('span', { class: 'badge dim ideas-pending', 'data-fk': 'ideas-pending' }, it.pending === 'upload' ? '上传中' : '保存中') : null),
            it.mine || it.pending ? null : h('button', {
                type: 'button', class: `${liked ? 'primary on' : 'ghost'} ideas-like`, 'data-fk': 'ideas-like', 'aria-pressed': String(liked),
                title: liked ? '取消赞' : '赞',
                onclick: e => { e.stopPropagation(); toggleLike(it); },
                onkeydown: e => e.stopPropagation(),
            }, `${liked ? '♥' : '♡'} ${it.likes}`)));
    onLongPress(c, () => { longAt = Date.now(); preview(it); });
    return c;
}

function paintGrid() {
    const g = el.grid;
    const list = visible();
    // 公开部分没拿到（还在加载 / 失败）时，在它的位置（列表末尾）放一句提示；私人条目不受影响，照常显示。只看「我的」时不需要公开部分
    const publicNote = (() => {
        if (S.onlyMine) return null;
        if (S.status === 'loading' && !S.items.length) return h('div', { class: 'ideas-empty dim', 'data-fk': 'ideas-loading' }, '加载中……');
        if (S.status === 'error') {
            return h('div', { class: 'ideas-empty dim', 'data-fk': 'ideas-error' },
                h('p', null, `没加载出来：${S.error}`),
                h('button', { type: 'button', 'data-fk': 'ideas-retry', onclick: load }, '重试'));
        }
        return null;
    })();
    if (!list.length) {
        g.replaceChildren(publicNote ?? h('div', { class: 'ideas-empty dim', 'data-fk': 'ideas-empty' }, allItems().length ? emptyMessage({ keyword: S.keyword, author: S.author, tags: S.tags, onlyMine: S.onlyMine }) : 'wandering……'));
        return;
    }
    const part = list.slice(0, S.shown);
    const kids = part.map(card);
    if (list.length > part.length) {
        kids.push(h('button', { type: 'button', class: 'ideas-more', 'data-fk': 'ideas-more', onclick: () => { S.shown += SHOW_STEP; paintGrid(); } }, `再显示一些（还有 ${list.length - part.length} 条）`));
    }
    if (publicNote) kids.push(publicNote);
    g.replaceChildren(...kids);
}

/** 现在生效的筛选条件的文字说明（没有条件 = ''） */
function activeText() {
    const f = [];
    if (S.keyword.trim()) f.push(`包含「${S.keyword.trim()}」`);
    if (S.author) f.push(`作者：${S.author}`);
    if (S.tags.length) f.push(`标签：${S.tags.join('、')}`);
    if (S.onlyMine) f.push('只看仅自己可见的');
    return f.join('；');
}
const activeCount = () => (S.keyword.trim() ? 1 : 0) + (S.author ? 1 : 0) + S.tags.length + (S.onlyMine ? 1 : 0);

function clearFilters() {
    S.keyword = ''; S.author = null; S.tags = []; S.onlyMine = false; S.shown = SHOW_STEP;
    el.search.value = '';
    paint();
}

// ── 抽屉：新建 / 排序 / 刷新 / 搜索 / 标签都在里面，从应用画面的右边滑出（在手机壳里面，不盖到手机外） ──
// 抽屉和遮罩挂在 .ph-view（应用整屏的那个 section，position:absolute）上，所以盖得住标题栏和列表、盖不到状态栏和手机外面。
// 后退键：开着就是一层（onAppLayers），后退 = 关抽屉；这里不 pushState。
let drawerIsOpen = false;
function setDrawer(open) {
    drawerIsOpen = open;
    el.mask.hidden = !open;
    el.drawer.hidden = !open;
    el.openBtn.setAttribute('aria-expanded', String(open));
    phoneNavChanged();
    if (open) el.drawerClose.focus({ preventScroll: true });
}
const closeDrawer = () => { if (drawerIsOpen) setDrawer(false); };

function paintFilters() {
    // 作者筛选片 / 作者建议
    const chips = [];
    if (S.author) chips.push(h('button', { type: 'button', class: 'badge primary ideas-chip', 'data-fk': 'ideas-author-chip', title: '取消作者筛选', onclick: () => { S.author = null; paint(); } }, `作者：${S.author} ✕`));
    el.chips.replaceChildren(...chips);
    const sug = S.author ? [] : authorSuggestions(allItems(), S.keyword);
    el.sug.hidden = !sug.length;
    el.sug.replaceChildren(...sug.map(a => h('button', {
        type: 'button', class: 'badge ideas-sug', 'data-fk': 'ideas-author-sug', 'data-author': a.name,
        onclick: () => { S.author = a.name; S.keyword = ''; el.search.value = ''; paint(); },
    }, `by ${a.name}`, h('small', null, `${a.count} 条`))));
    // 标签列表（抽屉里常驻）
    const tc = tagCounts(allItems());   // 标签条数：公开和私人合计
    el.tagbox.replaceChildren(...(tc.length ? tc.map(t => h('button', {
        type: 'button', class: `badge ideas-badge ideas-tag${S.tags.includes(t.name) ? ' primary' : ''}`, 'data-fk': 'ideas-tag-filter', 'data-tag': t.name, 'aria-pressed': String(S.tags.includes(t.name)),
        onclick: () => { S.tags = S.tags.includes(t.name) ? S.tags.filter(x => x !== t.name) : [...S.tags, t.name]; S.shown = SHOW_STEP; paint(); },
    }, t.name, h('small', null, String(t.count)))) : [h('span', { class: 'dim' }, 'wandering……')]));
    const s = SORTS.find(x => x.id === S.sort);
    el.onlyMine.classList.toggle('primary', S.onlyMine);
    el.onlyMine.setAttribute('aria-pressed', String(S.onlyMine));
    el.sort.textContent = s.label;
    el.sort.title = s.title;
    el.sort.dataset.sort = s.id;
    // 主页上的提示：打开抽屉的按钮上的数字、列表上方的「已筛选」一行
    const n = activeCount();
    el.dot.hidden = !n;
    el.dot.textContent = String(n);
    el.active.hidden = !n;
    el.activeText.textContent = n ? `已筛选：${activeText()}` : '';
}

function paint() { paintFilters(); paintGrid(); }

/** apps.js 遇到 Ideas 时调：建内容区（只建一次）。抽屉要等内容区挂进 .ph-view 才能接上去，见 attachDrawer */
export function buildIdeasBody() {
    el.search = h('input', {
        type: 'text', class: 'ideas-search', 'data-fk': 'ideas-search', placeholder: '搜索内容……', 'aria-label': '搜索内容',
        oninput: () => { S.keyword = el.search.value; S.shown = SHOW_STEP; paint(); },
    });
    el.sort = h('button', {
        type: 'button', 'data-fk': 'ideas-sort',
        onclick: () => {
            const i = SORTS.findIndex(x => x.id === S.sort);
            S.sort = SORTS[(i + 1) % SORTS.length].id;
            if (S.sort === 'random') reshuffle();   // 洗一次，之后重画沿用，不会每次都乱跳
            S.shown = SHOW_STEP;
            paint();
        },
    });
    el.onlyMine = h('button', { type: 'button', 'data-fk': 'ideas-only-mine', 'aria-pressed': 'false', title: '只显示仅自己可见的条目', onclick: () => { S.onlyMine = !S.onlyMine; S.shown = SHOW_STEP; paint(); } }, icon('ideas-lock'), ' 只看我的');
    el.chips = h('div', { class: 'ideas-chips' });
    el.sug = h('div', { class: 'ideas-sugs', 'data-fk': 'ideas-author-sugs', hidden: true });
    el.tagbox = h('div', { class: 'ideas-tagbox', 'data-fk': 'ideas-tagbox' });
    el.grid = h('div', { class: 'ideas-grid', 'data-fk': 'ideas-grid' });
    // 主页：标题一行（右端是打开抽屉的按钮）+ 已筛选提示 + 列表
    el.dot = h('span', { class: 'badge primary ideas-dot', hidden: true });
    el.openBtn = h('button', { type: 'button', class: 'ghost ideas-open', 'data-fk': 'ideas-drawer-open', title: '新建、排序、搜索、标签', 'aria-label': '新建、排序、搜索、标签', 'aria-expanded': 'false', onclick: () => setDrawer(true) }, icon('settings'), el.dot);
    el.activeText = h('span', { class: 'dim' });
    el.active = h('div', { class: 'ideas-active', 'data-fk': 'ideas-active', hidden: true }, el.activeText, h('button', { type: 'button', class: 'ghost', 'data-fk': 'ideas-clear', onclick: clearFilters }, '清除'));
    const root = h('div', { class: 'ph-ideas ph-settings' },
        h('div', { class: 'ideas-titlebar' }, h('span'), h('h3', { class: 'ideas-title' }, '番外指令奇思妙想广场'), el.openBtn),
        el.active, el.grid);
    // 抽屉 + 遮罩：先不挂，等 root 进了 .ph-view（apps.js 建完画面）再挂（attachDrawer）
    el.drawerClose = h('button', { type: 'button', class: 'ghost', 'data-fk': 'ideas-drawer-close', 'aria-label': '关闭', onclick: closeDrawer }, '关闭');
    el.mask = h('div', { class: 'ideas-mask', 'data-fk': 'ideas-drawer-mask', hidden: true, onclick: closeDrawer });
    el.drawer = h('aside', { class: 'bk-panel ph-settings ideas-drawer', 'data-fk': 'ideas-drawer', 'aria-label': '新建、排序、搜索、标签', hidden: true },
        h('div', { class: 'bk-head ideas-drawer-head' }, h('b', null, 'Ideas'), el.drawerClose),
        h('div', { class: 'ideas-drawer-body' },
            h('button', { type: 'button', class: 'primary', 'data-fk': 'ideas-new', onclick: () => { closeDrawer(); newItem(); } }, '＋ 新建'),
            el.sort, el.search, el.sug, el.chips, el.onlyMine,
            h('div', { class: 'ideas-drawer-sub dim' }, '标签（可多选，同时满足）'), el.tagbox));
    paint();
    onAppHome('ideas', () => { closeDrawer(); if (S.status !== 'loading') enter(); });
    onPhoneShown(view => {
        if (view === 'ideas') attachDrawer(root);
        else closeDrawer();
        if (view === 'ideas' && !S.started) enter();
    });
    onAppLayers('ideas', () => (drawerIsOpen ? [{ id: 'drawer', close: closeDrawer }] : []));
    return root;
}

/** 抽屉和遮罩挂到应用整屏的 .ph-view 上（第一次进来时；之后已经在了） */
function attachDrawer(root) {
    const view = root.closest('.ph-view');
    if (view && el.mask.parentNode !== view) view.append(el.mask, el.drawer);
}
