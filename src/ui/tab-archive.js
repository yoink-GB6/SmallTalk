// 检查器「存档」页：所有角色卡和它们的存档，一棵树。浏览、切换、新建、改名、删除、导入导出都在这里。
//
// 这一页只管画和接线，真正的操作全部是 archive.js 里现成的函数（它们负责落盘、切换保护、只读、
// 生成中拒绝、同步拆掉旧存档的界面、维护目录）。这里不碰 state，也不自己读写存储。
//
// 数据来源：
//   - 卡列表：listCards()（卡记录 + 存档键的个数；不读任何存档）
//   - 当前卡的存档：内存里的目录（liveChats，楼数 / 名字随 state 实时变）
//   - 其它卡的存档：只在展开时读它的目录 'index:<卡id>'（cardChats），不读存档整条记录
// 画的时候用缓存（model），只有「存储里的东西变了」（invalidateArchiveTab）才重新读。

import { $, h, toast } from './dom.js';
import { confirmBox, askChoice } from './dialog.js';   // 页内确认框 / 选择框（叶子模块，代替原生 confirm）
import { attachCardSwipe, resetCardSwipe, recentTouch } from './card-swipe.js';   // 触屏上卡片左滑 / 右滑露出「新对话」/「删除」（叶子模块）
import { state, persist } from './state.js';
import { store } from '../store.js';
import { cardKey, indexKey } from '../migrate.js';
import { detectJsonKind } from '../card.js';
import { exportCardFile } from './export-st.js';
import {
    listCards, cardChats, liveChats, openChat, newChat, renameChat, deleteChat, exportChat,
    deleteCard,
} from './archive.js';
import { importFiles, importBlockedReason } from './importer.js';   // 循环依赖（importer 导入 archive）：只在函数体里调用
import { importChatFiles } from './import-chats.js';   // 同上：只在函数体里调用
import { openImportMenu, closeImportMenu } from './import-menu.js';
import { displayAvatar, onThumbReady } from './card-thumbs.js';
import { guideCardPresent, importGuideCard } from './guide-card.js';   // 循环依赖（guide-card.js → archive.js → 本文件）：只在函数体里调用
import { sessionsUsingCard } from './phone/phone-store.js';   // 只在函数体里调用（和 archive.js 同样的循环依赖顾虑）
import { scrollChatToEnd } from './chat.js';   // 循环依赖：只在函数体里调用
import { closePhoneToHome, isMeetupShown } from './phone/phone.js';   // 这一页现在住在手机的 Meetup 里；进入 RP = 收起手机（规则见 enterRp）
import { writerOwnsTab, drawWriter, openWriter, editCard } from './card-writer.js';   // 循环依赖：只在函数体里调用
import { bindMeetupSearch, searchBarNodes, applyMeetupFilter, searchButton, meetupNameShown } from './meetup-search.js';   // 按名字搜卡（叶子模块，不绕圈）

// ───────────────────────────── 运行期界面状态（不持久化，刷新页面就没了） ─────────────────────────────

const open = new Set();     // 展开着的卡 id
const auto = new Set();     // 其中是「因为它成了当前卡」自动展开的（用户自己点开的不在这里）：换卡后自动收回去
let lastActive;             // 上一次画的时候的当前卡
let model = null;           // {cards: listCards() 的结果, chats: Map<卡id, 目录里的存档列表>}（非当前卡的存档列表只在展开后才有）
let dirty = true;           // 存储里的东西变了，下次画之前要重新读
let loadSeq = 0;            // 防止慢的读取把新的结果盖掉
const fetching = new Set(); // 正在读目录的卡 id

const RO_TIP = '这里是只读的（这个网站在别处也开着，或存储出了问题），不能操作';
const timeText = iso => (iso ? new Date(iso).toLocaleString() : '—');
/** 年-月-日（本地时间）；没有或不是合法时间返回 '' */
function dayText(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** 一批存档里最近的更新时间（ISO 字符串能直接比大小）；没有返回 '' */
const latestOf = list => list.reduce((m, x) => (typeof x?.updatedAt === 'string' && x.updatedAt > m ? x.updatedAt : m), '');

// 选择模式（顶上的「选择」按钮；代码里沿用旧名 batch。运行期状态，不持久化）：开着时每张卡、每个展开着的存档前有勾选框，
// 顶上是「全选 / 编辑 / 导出 / 删除 / 取消」。删除只能从这里走（存档行上的 ✕ 去掉了，用户定的：防误触）
let batch = false;
const picked = new Set();     // 勾选的卡 id
/** 勾选的单独存档：'卡id\n存档id' → {cardId, chatId, name}（名字只给确认框用；卡 id 和存档 id 都是我们生成的，不会含换行） */
const pickedChats = new Map();
const chatPickKey = (cardId, chatId) => `${cardId}\n${chatId}`;
let batchBusy = false;        // 批量导出 / 删除正在跑：别重复点
// 批量导出的格式不再记在这里：点「导出」时现问一次（askBatchFormat），每次都问、不记上次的

/**
 * 「导入」按钮点开的菜单有两项，各有一个文件选择框：
 *   导入角色 → importPicker：只收角色卡（PNG / JSON），可多选。世界书、正则、预设、人设的文件请到各自的页导入。
 *     拖文件进页面的总入口（importer.js importFiles）认所有类型，不受这里限制；这里先按类型挑出合格的，
 *     再原样交给 importFiles（阻挡条件、同名卡的询问、提示都在它里面）。
 *   导入聊天记录 → chatPicker：只收 .jsonl，可多选；每个文件按角色名自动对到卡（import-chats.js）。
 */
const importPicker = h('input', { type: 'file', id: 'archive-import-input', accept: '.png,.json', multiple: true, hidden: true });
importPicker.addEventListener('change', async () => {
    const files = [...importPicker.files];
    importPicker.value = '';
    if (!files.length) return;
    const why = importBlockedReason();
    if (why) return void toast(why, 'error');
    const good = [], skipped = [];
    for (const f of files) {
        if (/\.(png|jsonl)$/i.test(f.name) || f.type === 'image/png') { good.push(f); continue; }
        if (/\.json$/i.test(f.name)) {
            try { if (detectJsonKind(JSON.parse(await f.text())) === 'card') { good.push(f); continue; } } catch { /* 读不出来：当作不合格 */ }
        }
        skipped.push(f.name);
    }
    if (skipped.length) toast(`「${skipped.join('」「')}」不是角色卡或聊天记录，请到对应的页（世界书、正则、预设、人设）导入`, 'error');
    if (good.length) await act(() => importFiles(good, { single: files.length === 1 }));   // 选了几个按原数算（筛掉的也算）：多选时不问「应用全局美化」
});

const chatPicker = h('input', { type: 'file', id: 'archive-file-input', accept: '.jsonl', multiple: true, hidden: true });
chatPicker.addEventListener('change', () => {
    const files = [...chatPicker.files];
    chatPicker.value = '';
    if (files.length) act(() => importChatFiles(files));   // 能不能导（只读 / 生成中…）由 importChatFiles 查并提示
});

// ───────────────────────────── 读和画 ─────────────────────────────

/** 这一页现在是不是正显示在屏幕上（手机开着且在 Meetup 视图）。不显示时不白画，打开时 app.js 的 onPhoneView 会补一次 */
const tabIsActive = () => isMeetupShown();
bindMeetupSearch({ redraw: () => { if (model) draw(); }, writer: () => writerOwnsTab() });

/**
 * 「进入 RP」：收起手机，露出后面的聊天画面。规则：
 *   会换存档的操作成功之后收起——点存档（点的就是当前存档也一样）、「新对话」；导入聊天记录切到新存档那一支在 import-chats.js 里收；
 *   点卡只是展开 / 收起它的存档列表（2026-11-29 用户改的），不切换、不收起；
 *   做不成（生成中、只读……：op 返回 false，原因已经弹过）不收；
 *   导入角色、改名、删除、导出、选择模式、写卡都留在 Meetup 里。选择模式下点行是勾选，根本不会走到这里。
 * @param {unknown} ok 切换函数的返回值（archive.js op：true = 做完了）
 */
const enterRp = ok => { if (ok) closePhoneToHome(); };   // 收起并回桌面：再点手机图标不该还停在选存档这一页

// 「进存档」的操作（点存档、新对话）正在跑：这期间只标脏、不重画（见 actEnter）。是计数不是布尔：理论上能叠两个
let holdDraw = 0;

/** 存储里的卡 / 存档变了（任何存档操作之后、消息写完之后）：下次画之前重新读；这一页正开着就马上读（进存档的操作期间只标脏，见 actEnter） */
export function invalidateArchiveTab() {
    dirty = true;
    if (!holdDraw && tabIsActive()) renderArchiveTab();
}

/** 操作之后刷新：不管操作成没成功都重读一次（失败也可能改了点什么，比如导入到一半） */
async function act(fn) {
    try { return await fn(); } finally { invalidateArchiveTab(); }
}

/**
 * 「进存档」专用的 act（点存档、新对话；2026-12-11 性能修复，docs/perf-notes-20261211.md 第 5 节 ⑥）：
 * 以前用 act：它的 finally 在 Meetup 还是当前页时就 invalidateArchiveTab → listCards（整条读所有卡记录，连几 MB 的头像）+ 整棵树重画，
 * 画完手机马上就收起了，这一遍白画；卡多、头像大时每次进存档多卡 2–4 秒。切换过程中存档落盘（persist.onFlushed）也会来要求重画，同样白画。
 * 现在：操作期间和成功之后都只标脏（dirty），成功就直接收起手机——下次真的显示 Meetup 时 app.js onPhoneView 会 renderArchiveTab(true) 重读，看到的照样是最新的。
 * 做不成（op 返回 false：生成中、只读……原因已经提示过）或抛错：手机没收起、Meetup 还在屏幕上，立刻按原来的规矩重读重画一次（失败也可能改了点什么）。
 * 留在 Meetup 里的操作（展开、选择、改名、删除、导入……）仍走 act，照旧立刻反映。
 * @param {() => Promise<unknown>} fn 切换函数（archive.js op：true = 做完了）
 */
async function actEnter(fn) {
    holdDraw++;
    let ok = false;
    try { ok = await fn(); return ok; }
    finally {
        holdDraw--;
        dirty = true;
        if (ok) enterRp(ok);
        else invalidateArchiveTab();
    }
}

let loadingNow = false;     // 正在重读存储（见 renderArchiveTab 的 force 去重）
async function load() {
    const mine = ++loadSeq;
    loadingNow = true;
    try { await loadInner(mine); } finally { if (mine === loadSeq) loadingNow = false; }
}
async function loadInner(mine) {
    const cards = await listCards();
    const chats = new Map();
    await Promise.all(cards.filter(c => open.has(c.id) && c.id !== persist.cardId)
        .map(async c => chats.set(c.id, await cardChats(c.id))));
    // 每张卡「最后聊天的日期」：直接读它的目录记录（小）取最近的 updatedAt；不用 cardChats，那个目录对不上时会把存档整条重读重建。
    // 读不出来 / 没有目录就不显示日期。当前卡用内存里的（draw 里算），这里不读
    const last = new Map();
    await Promise.all(cards.filter(c => c.id !== persist.cardId).map(async c => {
        try { const t = latestOf(Object.values((await store.get(indexKey(c.id)))?.chats ?? {})); if (t) last.set(c.id, t); } catch (e) { console.error(e); }
    }));
    if (mine !== loadSeq) return;
    model = { cards, chats, last };
    dirty = false;
    draw();
}

/** @param {boolean} [force] 从别的页切进来时为 true：重新读一遍 */
export function renderArchiveTab(force = false) {
    // 打开 Meetup 时两条路各来一次 force（app.js onPhoneView 和 shell.js renderInspector）：读已经在跑就不再读第二遍、画第二遍
    // （实测第二次打开起每张卡的目录读两次）。不带 force 的重画（invalidateArchiveTab：存储里真的变了）不受影响
    if (force && loadingNow && !writerOwnsTab()) return;
    if (force) dirty = true;
    // 进存档的操作正在跑（actEnter）：切换途中的 renderAll（shell.js renderInspector 见 Meetup 开着就来画）也只标脏——成功了手机马上收起，画了也白画；
    // 失败时 actEnter 自己补画
    if (holdDraw) { dirty = true; return; }
    // 写卡页 / 挑对比的角色 / 对比视图（card-writer.js）不用这里的卡列表：不读存储，直接画（每次落盘都会来一次，写卡时不该每次都把所有卡读一遍）。
    // dirty 留着，回到列表时再读
    if (writerOwnsTab()) {
        const tab = $('#tab-archive');
        if (tab) { parkGreeting(); drawWriter(tab); }
        return;
    }
    // 重读存储期间页面上还是上一次画的旧内容（旧节点的按钮点了会作用到旧的卡）：标 aria-busy，画完（draw）才去掉；读失败也去掉
    if (dirty || !model) {
        $('#tab-archive')?.setAttribute('aria-busy', 'true');
        load().catch(e => { console.error(e); const t = $('#tab-archive'); t?.removeAttribute('aria-busy'); t?.replaceChildren(h('div', { class: 'empty' }, `读取存档列表失败：${e.message}`)); });
    }
    else draw();
}

/** 展开 / 收起（不切换卡；展开非当前卡时只读它的目录） */
function toggle(cardId) {
    auto.delete(cardId);   // 手动点过：不再自动收起
    if (open.has(cardId)) open.delete(cardId); else open.add(cardId);
    draw();
}

/** 展开着的非当前卡里还没读过目录的，读一次（draw 里调用，所以不管从哪条路展开都会补上） */
function fetchMissing() {
    for (const id of open) {
        if (id === persist.cardId || model.chats.has(id) || fetching.has(id)) continue;
        fetching.add(id);
        cardChats(id).then(list => { model?.chats.set(id, list); }, e => { console.error(e); model?.chats.set(id, []); })
            .finally(() => { fetching.delete(id); draw(); });
    }
}

/** 开场白下拉框挪回 index.html 里的停放处（理由见 draw 末尾的注释） */
function parkGreeting() {
    const sel = $('#greeting-select'), home = $('#greeting-home');
    if (sel && home && !home.contains(sel)) home.append(sel);
}

function draw() {
    const tab = $('#tab-archive');
    if (!tab || !model) return;
    tab.removeAttribute('aria-busy');
    if (writerOwnsTab()) { parkGreeting(); drawWriter(tab); return; }   // 慢的 load() 回来时已经进了写卡页
    if (persist.cardId !== lastActive) {
        // 换了当前卡：新的当前卡默认展开；上一张是自动展开的就收回去（手动展开的留着）
        if (auto.delete(lastActive)) open.delete(lastActive);
        lastActive = persist.cardId;
        if (persist.cardId && !open.has(persist.cardId)) { open.add(persist.cardId); auto.add(persist.cardId); }
    }
    fetchMissing();
    if (document.querySelector('.import-menu [data-fk^="ctx-"]')) closeImportMenu();   // 卡头右键菜单开着：重画会换掉它所属的卡，一起关
    resetCardSwipe();   // 重画会换掉所有卡的节点：滑开着的状态作废（列表重画 / 进选择模式 / 开搜索都会走到这里）

    const ro = persist.readOnly;
    const cards = model.cards.map(c => c.id === persist.cardId
        ? { ...c, name: state.card?.name ?? c.name, avatar: state.avatar == null ? c.avatar : displayAvatar(c, state.avatar), chats: liveChats(), active: true }   // 列表用小头像；刚换还没存的才用内存里的原图
        : { ...c, chats: model.chats.get(c.id) ?? null, active: false });
    // 没卡状态下发了第一条消息：占位卡的记录还没落盘，列表里先用内存里的
    if (persist.cardId && !cards.some(c => c.active)) {
        cards.unshift({ id: persist.cardId, name: state.card?.name ?? 'Assistant', avatar: displayAvatar(undefined, state.avatar), usedAt: persist.cardMeta?.usedAt, chats: liveChats(), active: true });
    }
    for (const c of cards) {
        if (c.chats) c.chatCount = c.chats.length;
        c.lastDay = dayText((c.chats ? latestOf(c.chats) : '') || model.last?.get(c.id));
    }
    // 选择模式：卡没了（删掉了）就从勾选里去掉；存档没了（它的卡没了，或卡的存档列表已经读到、里面没有它）同样去掉；一张卡都没有就退出。
    // 卡收起来了、存档列表看不见的，勾着的存档照样留着、照样算（同 Clippings：勾上后被藏起来的照样删）
    for (const id of [...picked]) if (!cards.some(c => c.id === id)) picked.delete(id);
    for (const [k, x] of [...pickedChats]) {
        const c = cards.find(cc => cc.id === x.cardId);
        if (!c || (c.chats && !c.chats.some(y => y.id === x.chatId))) pickedChats.delete(k);
    }
    if (!cards.length) { batch = false; pickedChats.clear(); }

    // 重画会把按钮换成新的：原来焦点在这一页的哪个按钮上，画完放回去（焦点在别处就不碰）
    const fk = tab.contains(document.activeElement) ? document.activeElement.dataset?.fk : null;

    const importCard = h('button', { class: 'primary', 'data-fk': 'import-card', disabled: ro, 'aria-haspopup': 'menu', 'aria-expanded': 'false',
        title: ro ? RO_TIP : '导入角色（PNG / JSON，作为新卡添加）或聊天记录（.jsonl，按角色名自动放进对应角色卡的新存档），可一次选多个。世界书、正则、预设、人设请到各自的页导入；也可以直接把文件拖进页面',
        // 「导入说明书」（ui/guide-card.js）只在现在没有说明书卡时出现：每次打开菜单时现查（要读一遍卡记录，所以先 await 再开菜单；
        // 菜单项的 onSelect 是在之后那次点击里同步调的，弹文件选择框仍在用户手势里）
        onclick: async e => {
            const anchor = e.currentTarget;
            const noGuide = !await guideCardPresent();
            openImportMenu(anchor, [
                { label: '导入角色', fk: 'import-menu-card', title: '角色卡（PNG / JSON），作为新卡添加；同名卡会问是否更新', onSelect: () => importPicker.click() },
                { label: '导入聊天记录', fk: 'import-menu-chat', title: '酒馆的聊天记录（.jsonl），按角色名自动放进对应角色卡的新存档', onSelect: () => chatPicker.click() },
                ...(noGuide ? [{ label: '导入说明书', fk: 'import-menu-guide', title: '把自带的说明书卡「帝pseek」加回来（教你怎么用这个网站）', onSelect: () => importGuideCard() }] : [])]);
        } }, '导入');
    // 「写卡」（card-writer.js）：排在这一行最后面（导入、选择、写卡）。新建一张空白卡（已经有一张没动过的空白卡就打开它）并进写卡页；
    // 改已有的卡：「选择」里只勾一张卡时工具条上出现的「编辑」（每行的「编辑」按钮 2026-11-29 去掉了）。
    // 只读标签页里禁用（写卡页里全是写操作），和这一页别的操作按钮一样
    const writeBtn = h('button', { 'data-fk': 'card-writer', type: 'button', disabled: ro,
        title: ro ? RO_TIP : '写卡：新建一张空白角色卡并打开写卡页（已经有一张没动过的空白卡时直接打开它）', onclick: () => act(openWriter) }, '写卡');
    // 整体备份 / 恢复在手机 Settings（src/ui/backup.js 的 backupSection），这一页不再有备份那一行
    const kids = [...searchBarNodes()];
    if (!cards.length) {
        kids.push(h('div', { class: 'empty' }, '还没有角色卡。导入一张 PNG / JSON 角色卡后，它和它的聊天存档会按卡列在这里；'
            + '也可以不导入，直接和 Assistant 聊（发出第一条消息后会自动建一张占位卡），或者点「写卡」从零写一张。'),
        h('div', { class: 'row', style: 'justify-content:center' }, importCard, writeBtn));
    } else {
        // 顶上的「新对话」去掉了：每张卡那一行自己有「新对话」（当前卡的那个和以前顶上的一样，读同一个开场白下拉框）
        // 「全选」只管卡（用户定的，和以前一样）；单独勾的存档不受它影响
        const chatN = loosePicks().length;
        const onlyCard = picked.size === 1 && !chatN ? [...picked][0] : null;   // 恰好一张卡、没有单独的存档：才有「编辑」
        const bar = batch
            ? [h('button', { 'data-fk': 'batch-all', disabled: batchBusy, title: '把所有角色卡全部勾上；已经全勾时再点就全不选（单独勾的存档不受影响）',
                // 搜索开着时只管看得见的卡（所见即所得）：全选后勾着的恰好是眼前这些，被搜索藏起来的不会被悄悄带上（之前勾过的也清掉）
                onclick: () => { const vis = cards.filter(c => meetupNameShown(c.name)); const all = vis.length > 0 && vis.every(c => picked.has(c.id)); picked.clear(); if (!all) for (const c of vis) picked.add(c.id); draw(); } },
                (() => { const vis = cards.filter(c => meetupNameShown(c.name)); return vis.length > 0 && vis.every(c => picked.has(c.id)); })() ? '全不选' : '全选'),
            onlyCard ? h('button', { 'data-fk': 'batch-edit', disabled: ro || batchBusy,
                title: ro ? RO_TIP : `在写卡页改这张卡的名字、头像、人设、开场白${onlyCard === persist.cardId ? '' : '（会先切到这张卡）'}`,
                onclick: () => editPicked(onlyCard) }, '编辑') : null,
            h('button', { class: 'primary', 'data-fk': 'batch-export', disabled: batchBusy || !picked.size,
                title: '把勾选的卡逐张导出为酒馆角色卡（点了会先问格式：有头像的默认是 PNG，没有头像的是 JSON；也可以选全部 JSON）。单独勾的存档不导出：存档的导出在它那一行', onclick: () => batchExport(cards) }, '导出'),
            h('button', { class: 'danger', 'data-fk': 'batch-delete', disabled: ro || batchBusy || (!picked.size && !chatN),
                title: ro ? RO_TIP : '删除勾选的角色卡（连同它们的全部存档）和勾选的单独存档', onclick: () => batchDelete(cards) }, '删除'),
            h('button', { 'data-fk': 'batch-cancel', disabled: batchBusy, onclick: () => { exitBatch(); draw(); } }, '取消'),
            h('span', { class: 'dim', 'data-fk': 'batch-count' }, `已选 ${picked.size} 张卡${chatN ? `、${chatN} 个存档` : ''}`)]
            : [importCard,
                h('button', { 'data-fk': 'batch', title: '选择模式：勾选角色卡或存档，一次导出、删除；只勾一张卡时可以编辑它', onclick: () => { batch = true; draw(); } }, '选择'),
                writeBtn, searchButton()];   // 导入、选择、写卡、搜索（选择模式下换成工具条，搜索按钮跟另外三个一起不显示；已开的搜索框照常）
        // 以前这一行右边有「N 张卡 · M 个存档」的统计，用户定的去掉
        kids.push(h('div', { class: 'summary' }, ...bar));
        kids.push(...cards.map(c => cardBlock(c, ro)));
    }
    kids.push(chatPicker, importPicker);
    // 开场白下拉框 #greeting-select 是全页唯一的常驻元素（别处直接读它的值）：重画前先挪回 index.html 里的停放处，
    // 免得被 replaceChildren 一起丢掉；cardBlock 给当前卡那一行画好后再把它挪进去（做法同人设页的 #persona-fields）
    const sel = $('#greeting-select'), home = $('#greeting-home');
    if (sel && home && !home.contains(sel)) home.append(sel);
    tab.replaceChildren(...kids);
    applyMeetupFilter(tab);
    const slot = tab.querySelector('.arch-greeting-slot');
    if (slot && sel) slot.append(sel);
    if (fk) tab.querySelector(`[data-fk="${CSS.escape(fk)}"]:not(:disabled)`)?.focus({ preventScroll: true });
}

// ───────────────────────────── 树的节点 ─────────────────────────────

/** 一个操作按钮：只读时禁用并说明原因 */
const actionBtn = (label, title, fk, ro, onclick, cls = 'ghost') =>
    h('button', { class: cls, 'data-fk': fk, disabled: ro, title: ro ? RO_TIP : title, onclick }, label);

/**
 * 导出一张卡为酒馆格式。
 * - 当前卡：直接取运行时的 state.card / state.avatar。用户在「世界书」页的改动是原地改在这个对象上的，
 *   保存只是有 400ms 防抖的落盘，所以内存里的永远是最新的，不用等落盘，也不写存储。
 * - 其它卡：只读存储里的 'card:<id>' 记录（和 archive.js 里切卡前读卡记录的方式一样），不切换当前卡、不写任何东西。
 */
async function exportCard(c, asJson) {
    try {
        let card, avatar;
        if (c.active) ({ card, avatar } = state);
        else {
            const rec = await store.get(cardKey(c.id));
            if (!rec) return void toast('这张卡已经不在了', 'error');
            ({ card, avatar } = rec);
        }
        await exportCardFile(card, avatar, { asJson });
    } catch (e) {
        console.error(e);
        toast(`导出角色卡失败：${e.message}`, 'error');
    }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 批量导出：勾选的卡按列表顺序逐张导出（不写任何东西，只读标签页也能用）。连着下载多个文件，中间留一小段，免得浏览器当成一次性弹出拦掉 */
async function batchExport(cards) {
    const list = cards.filter(c => picked.has(c.id));
    if (!list.length || batchBusy) return;
    // 格式只对角色卡有意义（单独勾的存档固定导出 .jsonl，不在这里导出）；勾了卡才问，取消 = 什么都不做、留在选择模式
    const fmt = await askBatchFormat();
    if (fmt === null || batchBusy) return;   // 框开着的时候又被点了一下：第一次的已经在导了
    batchBusy = true; draw();
    try {
        for (const [i, c] of list.entries()) {
            if (i) await sleep(350);
            await exportCard(c, fmt === 'json');
        }
    } finally {
        batchBusy = false; exitBatch();
        invalidateArchiveTab();
    }
}

/** 批量导出前问格式：'auto' = 默认格式（有头像的 PNG、没有的 JSON，和单张导出一样）/ 'json' = 全部 JSON / null = 取消（每次都问，不记上次选的） */
const askBatchFormat = () => askChoice({
    fk: 'batch-format-dlg', title: '导出格式',
    body: [h('p', null, '默认格式：有头像的卡导出成 PNG（卡数据写在图里），没有头像的导出成 JSON。'), h('p', null, '全部 JSON：不管有没有头像，都导出成 JSON 文件。')],
    buttons: [
        { text: '默认格式', value: 'auto', fk: 'batch-fmt-auto', primary: true },
        { text: '全部 JSON', value: 'json', fk: 'batch-fmt-json' },
        { text: '取消', value: null, fk: 'batch-fmt-cancel' }],
});

/** 退出选择模式，勾选全清 */
function exitBatch() { batch = false; picked.clear(); pickedChats.clear(); }

/**
 * 单独勾的存档里「真要单独删的」：它的卡也被勾上了的不算（用户定的：同时勾了卡和它下面的存档，按删卡算，存档不重复处理）。
 * 计数文字、删除按钮、确认框、删除本身都用它，几处说的是同一批
 */
const loosePicks = () => [...pickedChats.values()].filter(x => !picked.has(x.cardId));

/** 工具条上的「编辑」（只勾了一张卡时才有）：走写卡页的 editCard（不是当前卡先切过去，被拒就留在列表）；真进了写卡页才退出选择模式 */
async function editPicked(cardId) {
    if (batchBusy) return;
    await act(() => editCard(cardId));
    if (writerOwnsTab()) { exitBatch(); invalidateArchiveTab(); }
}

/**
 * 删除选中的：先统一确认一次（几张卡连同它们的全部存档、几个单独的存档），再
 *   1. 逐个删单独的存档：archive.js deleteChat（confirmed：不再逐个问）。删的是当前存档 / 这张卡最后一个存档时它怎么做就怎么做
 *      （当前存档：切到这张卡最近的另一个；最后一个：当前卡进草稿（显示开场白、不存档），别的卡就变成没有存档、切到它时也是草稿）；
 *   2. 逐张删卡：deleteCard（confirmed：不再逐张问，但带启用正则的卡照旧弹三选一框）。
 * 先存档后卡：存档都是用户一个个点出来的，先把它们做完；卡那一步可能停在正则的三选一框上。
 * 任何一步被拒（只读、生成中、切换中、恢复备份中——op 会弹原因）或取消、失败，就在那一步停下，提示删了什么、停在哪，剩下的不动、勾选留着。
 * 拒绝条件本身都在 archive.js 的 op 里（canSwitch），这里不另写一套。
 */
const batchDelete = cards => deleteThese(cards.filter(c => picked.has(c.id)), loosePicks(), true);

/**
 * 删掉这几张卡（list）和这几个单独的存档（loose）：「选择 → 勾 → 删除」和卡片右滑露出的「删除」（只删这一张卡，loose 为空）共用这一条路，
 * 确认框、手机会话提示、正则三选一、停在哪一步的提示都一样。
 * @param {boolean} viaBatch 从选择模式来的：删完退出选择模式；确认框开着时若已退出选择模式就不再做
 */
async function deleteThese(list, loose, viaBatch) {
    if ((!list.length && !loose.length) || batchBusy) return;
    const chats = list.reduce((n, c) => n + (c.chatCount ?? 0), 0);
    // 手机里用到这些卡的会话（和单张删卡 archive.js deleteCard 同一句话）：不删，留着只能看。按卡数了再加起来；数不出来就不说，不挡删卡
    let phoneN = 0;
    try { for (const c of list) phoneN += await sessionsUsingCard(c.id); } catch (e) { console.warn('数手机会话失败', e?.message ?? e); phoneN = 0; }
    const names = loose.slice(0, 5).map(x => `「${x.name}」`).join('') + (loose.length > 5 ? ` 等` : '');
    const what = [
        list.length ? `· ${list.length} 张角色卡，连同它们共 ${chats} 个存档` : null,
        loose.length ? `· ${loose.length} 个单独的存档：${names}` : null,
    ].filter(Boolean).join('\n');
    if (!await confirmBox(`删除选中的：\n${what}\n删掉就找不回来了。`
        + (phoneN ? `\n有 ${phoneN} 个手机会话用到它们：会话会留着、能看，但不能再聊。` : ''), { title: '删除', ok: '删除', danger: true })) return;
    // 确认框开着的时候：连点两下会叠两个框，第一个确定后这一批已经在删了；或者已经退出了选择模式。都不再做。
    // 每个存档 / 每张卡真正删之前还会在 archive.js 的 op 里再核对一遍（只读、生成中、已经不在了……）
    if (batchBusy || (viaBatch && !batch)) return;
    batchBusy = true; draw();
    let chatsDone = 0, cardsDone = 0, stoppedAt = null;
    try {
        for (const x of loose) {
            // deleteChat 返回 op 的结果：true = 做完了（确认过了不会再问；存档已经不在了也只是提示一句，同样算完）；被拒 / 失败是 false
            const ok = await deleteChat(x.cardId, x.chatId, { confirmed: true });
            if (!ok) { stoppedAt = `存档「${x.name}」`; break; }
            chatsDone++; pickedChats.delete(chatPickKey(x.cardId, x.chatId));
        }
        if (stoppedAt === null) for (const c of list) {
            const ok = await deleteCard(c.id, { confirmed: true });
            // deleteCard 里点了取消也会正常返回，所以以「卡还在不在」为准
            const still = (await listCards()).some(x => x.id === c.id);
            if (!ok || still) { stoppedAt = `「${c.name}」`; break; }
            cardsDone++; picked.delete(c.id);
            for (const [k, x] of [...pickedChats]) if (x.cardId === c.id) pickedChats.delete(k);   // 跟着卡一起没了的存档
        }
    } catch (e) {
        console.error(e);
        toast(`批量删除出错：${e.message}`, 'error');
        stoppedAt ??= '出错的那一步';
    } finally {
        batchBusy = false;
        if (stoppedAt === null && viaBatch) exitBatch();
        invalidateArchiveTab();
    }
    if (stoppedAt !== null) {
        const done = [loose.length ? `${chatsDone} 个存档` : null, list.length ? `${cardsDone} 张卡` : null].filter(Boolean).join('、');
        toast(`已删除 ${done}，停在${stoppedAt}（取消或没能删除），剩下的没有动`, 'error');
    }
}

function avatarOf(c) {
    // loading / decoding 写在 src 前面（h() 按顺序设属性，lazy 要在设 src 之前才管用）：.arch-avatar 是固定 32px，懒加载不改布局。
    // 头像多是整张 PNG 的 data URL：decoding=async 让解码不挡这一帧的绘制；data URL 的 loading=lazy 在各浏览器里是否真推迟解码需要真机确认
    // 列表用的是小头像（card-thumbs.js）；小头像还没补好时 c.avatar 是 ''，先画名字首字的占位，补好一张换一张（下面的 onThumbReady，只换这一个元素、不整页重画）
    return c.avatar ? h('img', { class: 'arch-avatar', 'data-avatar-of': c.id, loading: 'lazy', decoding: 'async', src: c.avatar, alt: '' }) : h('span', { class: 'arch-avatar arch-avatar-none', 'data-avatar-of': c.id }, (c.name ?? '?').slice(0, 1));
}

onThumbReady((id, url) => {
    const c = model?.cards?.find(x => x.id === id);
    if (c) c.avatar = url;   // 之后的重画直接用小头像
    for (const el of document.querySelectorAll('#tab-archive [data-avatar-of]')) {
        if (el.dataset.avatarOf === id && el.tagName === 'SPAN') el.replaceWith(h('img', { class: 'arch-avatar', 'data-avatar-of': id, loading: 'lazy', decoding: 'async', src: url, alt: '' }));
    }
});

function cardBlock(c, ro) {
    const isOpen = open.has(c.id);
    const sub = `${c.chatCount ?? '…'} 个存档 · 上次使用 ${timeText(c.usedAt)}`;
    // 「新对话」「删除」三条入口（触屏滑动露出的按钮、鼠标右键菜单）共用这两个函数。删除 = 和选择模式里只勾这一张卡再点「删除」同一条路（deleteThese）
    const goNew = () => actEnter(() => newChat(c.active ? (Number($('#greeting-select').value) || 0) : 0, c.id));
    const goDel = () => { resetCardSwipe(); closeImportMenu(); deleteThese([c], [], false); };
    const head = h('header', { class: `arch-head${batch ? ' batch-row' : ''}${batch && picked.has(c.id) ? ' batch-picked' : ''}` },
        // 勾选框外面包一层 32px 见方的 label 当命中区（手机上好点）；卡的勾选只靠它（点卡行别处 = 展开 / 收起）
        batch ? h('label', { class: 'arch-pick-hit' },
            h('input', { type: 'checkbox', class: 'arch-pick', 'data-fk': `pick:${c.id}`, checked: picked.has(c.id), disabled: batchBusy,
                title: `选中「${c.name}」（连同它的全部存档）`, 'aria-label': `选中「${c.name}」`,
                onchange: e => { if (e.target.checked) picked.add(c.id); else picked.delete(c.id); draw(); } })) : null,
        // 卡名这块是展开 / 收起它的存档列表的开关（2026-11-29 起点卡不再切换；原来最左边的 ▸ 小按钮去掉了，整行就是开关，见下面的 click 监听）。
        // 它是个 button：键盘能聚焦，Enter / 空格会触发 click，于是走同一个监听。只读标签页里也能展开（不写任何东西）
        h('button', { class: 'arch-main', 'data-fk': `card:${c.id}`, 'aria-expanded': String(isOpen),
            title: `${c.active ? `当前角色卡：${c.name}。` : ''}${isOpen ? '收起' : '展开'}「${c.name}」的存档列表（点存档才会切过去）` },
        avatarOf(c),
        h('span', { class: 'arch-text' }, h('b', { class: 'arch-name' }, c.name), h('span', { class: 'dim arch-sub' }, sub))),
        // 以前这里有个「当前」小标记：当前卡已经有 .current 的高亮边框（Princesse 主题是左侧一条线），用户定的去掉；
        // 读屏的信息留在 aria-current 和卡名按钮的 title（「当前角色卡：…」）上
        // 这两个按钮在任何设备上都不在行里显示（style.css）：触屏靠左滑 / 右滑（card-swipe.js）才露出来，鼠标靠右键菜单（下面的 contextmenu）；
        // DOM 里留着（同一个 data-fk），用脚本 .click() 的地方（测试、harness）照旧能点
        actionBtn('新对话', `和「${c.name}」开一段新对话：先显示开场白，发了第一条消息才存成存档`, `new:${c.id}`, ro, goNew, 'ghost arch-swipe-act arch-swipe-new'),
        actionBtn('删除', `删除「${c.name}」（连同它的全部存档）`, 'card-swipe-del', ro, goDel, 'btn danger arch-swipe-act arch-swipe-del'),
        // 当前卡这一行的开场白下拉框落脚处（draw 里把 #greeting-select 挪进来；只有一个开场白时它自己是 hidden 的）
        c.active ? h('span', { class: 'arch-greeting-slot' }) : null,
        // 每卡的「编辑」挪到了选择模式的工具条（只勾一张卡时出现），导出 / 删除也在那里。这个位置显示这张卡最后聊天的日期（没有存档记录就不显示）
        c.lastDay ? h('span', { class: 'dim arch-last', title: '最后聊天的日期' }, c.lastDay) : null);

    // 点头部（空白处或卡名）= 展开 / 收起，选择模式里也一样（用户 2026-11-29 定：点卡永远是展开，选择模式里勾卡只靠勾选框）。
    // 用捕获阶段拦：卡名是个按钮，键盘的 Enter / 空格也会变成它上面的 click。头部里别的控件（新对话、开场白下拉框、勾选框 / 它的 label）照常工作。
    // 这样选择模式里也能展开卡、勾到下面的存档（存档行的点击见 chatRow：选择模式下 = 勾选存档）
    // 触屏滑动：必须在下面的点击监听之前挂（同一节点同阶段按挂的顺序跑，它要先拦住「滑完松手那一下」和「滑开着时点卡行」）；选择模式里不滑
    if (!batch) attachCardSwipe(head);
    // 鼠标右键卡头 → 在鼠标位置弹小菜单「新对话 / 删除」（复用「导入」那个菜单 import-menu.js）。只拦卡头这一行（存档行、别处不拦）；
    // 选择模式里不出；触屏（含安卓长按派发的 contextmenu）不出——那里靠左滑 / 右滑，免得和滑动、长按选字打架
    head.addEventListener('contextmenu', e => {
        if (batch || e.pointerType === 'touch' || recentTouch()) return;
        if (e.target.closest?.('select, input, textarea, a')) return;
        e.preventDefault();
        const tip = ro ? RO_TIP : '';
        openImportMenu(head, [
            { label: '新对话', fk: `ctx-new:${c.id}`, title: tip || `和「${c.name}」开一段新对话`, disabled: ro, onSelect: goNew },
            { label: '删除', fk: `ctx-del:${c.id}`, title: tip || `删除「${c.name}」（连同它的全部存档）`, disabled: ro, danger: true, onSelect: goDel }],
        { at: { x: e.clientX, y: e.clientY } });
    });
    head.addEventListener('click', e => {
        const t = e.target.closest('button, a, input, select, textarea, label, summary');
        if (t && t !== head && !t.classList.contains('arch-main')) return;
        e.preventDefault(); e.stopPropagation();
        toggle(c.id);
    }, true);

    let body = null;
    if (isOpen) {
        body = h('div', { class: 'body' },
            c.chats === null ? h('div', { class: 'dim' }, '读取中…')
                : !c.chats.length ? h('div', { class: 'dim' },   // 没存档的卡：只留一句怎么开新对话（用户 2026-12-14 定的文案）
                    // 「新对话」藏起来了：触屏写左滑、鼠标设备写右键（两个 span 由 style.css 的媒体查询切换）
                    h('span', { class: 'arch-hint-mouse' }, '右键开启新对话'), h('span', { class: 'arch-hint-touch' }, '左滑开启新对话'),
                    )
                    : h('div', { class: 'plist' }, c.chats.map(x => chatRow(c, x, ro))));
    }
    return h('div', { class: `card arch-card${c.active ? ' current' : ''}`, 'data-card': c.id, 'data-card-name': c.name, 'aria-current': c.active ? 'true' : null }, head, body);
}

function chatRow(c, x, ro) {
    const active = c.active && x.id === persist.chatId;
    const key = chatPickKey(c.id, x.id);
    // 选择模式下：卡已经整张勾上了，它下面的存档显示成勾着、不能单独取消（删卡会连它们一起删）；自己单独勾的照常
    const byCard = batch && picked.has(c.id);
    const on = byCard || pickedChats.has(key);
    const togglePick = () => {
        if (batchBusy || byCard) return;
        if (pickedChats.has(key)) pickedChats.delete(key); else pickedChats.set(key, { cardId: c.id, chatId: x.id, name: x.name });
        draw();
    };
    // 改名 / 导出 / 删除三条入口（滑动露出的按钮、右键菜单、留给脚本的隐藏按钮）共用。删除 = 和选择模式里只勾这一个存档再点「删除」同一条路（deleteThese，照样弹确认）
    const goRen = () => { resetCardSwipe(); closeImportMenu(); act(() => renameChat(c.id, x.id)); };
    const goExp = () => { closeImportMenu(); exportChat(c.id, x.id); };
    const goDel = () => { resetCardSwipe(); closeImportMenu(); deleteThese([], [{ cardId: c.id, chatId: x.id, name: x.name }], false); };
    const head = h('header', { class: batch ? `batch-row${on ? ' batch-picked' : ''}` : null },
        batch ? h('input', { type: 'checkbox', class: 'arch-pick-chat', 'data-fk': `pickchat:${x.id}`, checked: on, disabled: batchBusy || byCard,
            title: byCard ? `整张卡「${c.name}」已经勾上了：会连这个存档一起删` : `选中存档「${x.name}」`, 'aria-label': `选中存档「${x.name}」`,
            onchange: togglePick }) : null,
        // 只读标签页里切不了别的存档，但选择模式下点它是勾选，所以那时不禁用
        h('button', { class: 'arch-main', 'data-fk': `chat:${x.id}`, disabled: ro && !active && !batch,
            title: batch ? `选中 / 取消存档「${x.name}」` : active ? `当前存档：${x.name}` : (ro ? RO_TIP : `切换到存档「${x.name}」${c.active ? '' : `（角色卡「${c.name}」）`}`),
            onclick: () => { if (c.id === persist.cardId && x.id === persist.chatId) { closePhoneToHome(); scrollChatToEnd(); } else actEnter(() => openChat(c.id, x.id)); } },   // 点的就是当前存档：直接收起手机，并回到最后一条（之前可能被 Clippings 跳转 / 搜索滚到了别处）
            // 时间放进悬停提示；楼数拿出来显示在改名按钮左边（当前存档的数字取 state.chat.length，见 archive.js liveChats）
            h('span', { class: 'arch-text' }, h('span', { class: 'arch-name', title: timeText(x.updatedAt) }, x.name))),
        // 「当前」小标记去掉了（同卡那一行）：靠 .current 的边框、aria-current 和 title（「当前存档：…」）认
        h('span', { class: 'dim arch-count', 'data-fk': `count:${x.id}`, title: '楼层数' }, `${x.count ?? 0} 楼`),
        // 行里只剩靠右的楼数（2026-12-15 用户定的）。改名 / 删除 / 导出三个按钮都不在行里显示（style.css），和卡头那两个一个做法：
        // 触屏右滑露出「改名」、左滑露出「删除」（card-swipe.js，和卡共用"同时只有一行滑开"）；鼠标右键出菜单（下面的 contextmenu）；
        // 导出触屏上走「选择 → 勾 → 导出」。DOM 里留着原来的 data-fk，脚本 .click()（测试）照旧能点
        actionBtn('改名', '给这个存档改名', `ren:${x.id}`, ro, goRen, 'ghost arch-swipe-act arch-swipe-start'),
        actionBtn('删除', `删除存档「${x.name}」`, `chat-swipe-del:${x.id}`, ro, goDel, 'btn danger arch-swipe-act arch-swipe-end'),
        actionBtn('导出', '导出为酒馆的聊天记录（.jsonl）', `exp:${x.id}`, ro, goExp, 'ghost arch-row-hid'));
    if (!batch) attachCardSwipe(head);   // 要在下面的点击监听之前挂（同卡头）；选择模式里不滑
    head.addEventListener('contextmenu', e => {
        if (batch || e.pointerType === 'touch' || recentTouch()) return;
        if (e.target.closest?.('select, input, textarea, a')) return;
        e.preventDefault();
        const tip = ro ? RO_TIP : '';
        openImportMenu(head, [
            { label: '改名', fk: `ctx-ren:${x.id}`, title: tip || '给这个存档改名', disabled: ro, onSelect: goRen },
            { label: '导出', fk: `ctx-exp:${x.id}`, title: tip || '导出为酒馆的聊天记录（.jsonl）', disabled: ro, onSelect: goExp },
            { label: '删除', fk: `ctx-chatdel:${x.id}`, title: tip || `删除存档「${x.name}」`, disabled: ro, danger: true, onSelect: goDel }],
        { at: { x: e.clientX, y: e.clientY } });
    });
    // 行尾的 ✕ 去掉了（用户定的：删除只能经「选择 → 勾 → 删除」，防误触）。
    // 选择模式下点存档行（空白处或名字）= 勾选 / 取消，不切换存档；同卡头，用捕获阶段拦住名字按钮自己的 onclick。改名、导出照常
    head.addEventListener('click', e => {
        if (!batch) return;
        const t = e.target.closest('button, a, input, select, textarea, label, summary');
        if (t && t !== head && !t.classList.contains('arch-main')) return;
        e.preventDefault(); e.stopPropagation();
        togglePick();
    }, true);
    return h('div', { class: `pitem arch-chat${active ? ' current' : ''}`, 'data-chat': x.id, 'aria-current': active ? 'true' : null }, head);
}
