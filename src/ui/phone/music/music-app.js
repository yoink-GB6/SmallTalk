// 手机 Music 应用的界面：曲库 / 歌单 / 歌曲详情 / 播放画面。数据在 music-store.js，播放在 player.js，纯函数在 src/music.js。
// 契约见 types.js 末尾「音乐」一节。
//
// 画面（同一时间一个，ui.screen）：
//   library  首页 = 歌单列表（default 在最前）+ 新建歌单 / 添加 / 选择；底部「正在播放」小条。歌曲不独立于歌单存在，没有「全部歌曲」
//   list     一个歌单里的歌：播放全部、添加、改名（default 不能改名）、上移 / 下移、选择（移除 / 加入歌单）
//   detail   歌曲详情：改歌名 / 歌手 / 专辑，挂歌词（选 .lrc 文件 / 粘贴文本 / 清除）
//   player   播放画面：封面、进度条、上一首 / 播放 / 下一首、模式、滚动歌词（没有音量调节：用手机 / 系统的音量）
// 顶栏只有一条：首页用应用自己的那一栏（返回桌面 + Music）；进了歌单 / 详情 / 播放画面就只显示子页面自己的顶栏（返回 + 标题），
//   应用那一栏藏起来（render 在 .ph-view 上设 data-sub，phone.css 据此藏 .ph-app-head）；选择模式里顶栏换成「已选 / 全选 / 操作 / 取消」同一行。
// 删除一律走「选择」模式（和 Meetup / Clippings 一致），行上没有删除按钮。
// 从桌面点进来每次回首页（phone.js onAppHome）；收起手机再打开保持原位。
//
// 歌单的规矩：新添加的歌进「当前正在看的歌单」（在歌单页里 = 它，首页 = default）；一首歌可以在多个歌单里；删歌单时只在这个歌单里的歌挪进 default；
//   从歌单移出一首歌，它不在任何歌单里了就挪进 default；在 default 里「移出」= 真的删除这首歌（先确认）；default 不能删、不能改名。
//
// 为什么画面一变就整屏重建（render）：曲库不大，写起来简单；有焦点的输入框（详情页）不重建——详情页只在自己的按钮动作之后才重画。
// 播放画面的进度 / 歌词每秒几次的变化只改节点，不重建。
//
// 写入被拒（只读标签页、停止保存、正在恢复备份）：能播放已有的歌，添加 / 删除 / 改歌单 / 挂歌词的入口禁用并写明原因；播放位置静默不存。
// 不发任何模型请求，不出外网：歌词不会自动从网上找。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { onPhoneShown, onAppHome, isPhoneOpen, phoneView, onAppLayers, phoneNavChanged } from '../phone.js';
import { askConfirm, openDialog } from '../chat/chat-ui.js';
import * as MS from './music-store.js';
import * as PL from './player.js';
import { createNowBar } from './now-bar.js';
import {
    fmtTime, fmtBytes, looksLikeAudio, MUSIC_MAX_BYTES, id3TagLength, parseID3v2, splitFileName, decodeText, lyricKind, extOf, baseOf, currentLine,
} from '../../../music.js';

const MIME_BY_EXT = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', weba: 'audio/webm', mp4: 'audio/mp4' };
const LRC_MAX_BYTES = 1024 * 1024;   // .lrc 文件一般几 KB；超过 1 MB 肯定不是歌词

// back = 详情页的返回回到哪（'list' | 'player' | 'library'）；playerBack = 播放画面的返回回到哪（'list' | 'library'）。
// 两个分开记（2026-12-03）：以前播放画面也读 back，从播放画面进了详情再回来，播放画面的返回就被改成了回曲库
const ui = { screen: 'library', listId: null, selecting: false, sel: new Set(), detailId: null, back: 'library', playerBack: 'library' };
let root = null, fileInput = null, lrcInput = null, mini = null;
let pl = null;            // 播放画面的节点引用（renderPlayer 时建）
let lastScreen = null;
let adding = false;
let subBack = null;       // 当前画面顶上那个返回键的处理函数（subHead 记下；后退键用同一个，见 musicLayers）

/** 换掉整屏内容。原生 replaceChildren 遇到 null 会把它画成文字「null」，所以先滤掉（条件出现的节点直接传 null 就行） */
const setRoot = (...kids) => root.replaceChildren(...kids.filter(Boolean));
const shown = () => isPhoneOpen() && phoneView() === 'music';
const blockedWhy = () => MS.musicWriteBlocked();

/** 从别处（桌面小条）跳到播放画面：phone.js 已经打开了 Music，这里只切画面 */
export function showPlayerScreen() {
    if (!root) return;
    ui.screen = 'player'; ui.selecting = false; ui.sel.clear();
    // 返回键回到正在放的那个歌单；那个歌单不在了就回首页
    const lid = PL.currentListId();
    ui.back = ui.playerBack = MS.getList(lid) ? 'list' : 'library';
    if (ui.back === 'list') ui.listId = lid;
    render();
}

// ───────────────────────────── 建 ─────────────────────────────

/** apps.js 建 Music 应用时调用：返回要放进应用内容区的节点（只建壳，数据在第一次打开时才读） */
export function buildMusicBody() {
    root = h('div', { class: 'mu-root', 'data-screen': 'library', 'data-fk': 'mu-root' });
    fileInput = h('input', {
        type: 'file', multiple: true, hidden: true, 'data-fk': 'mu-file',
        accept: 'audio/*,.mp3,.m4a,.aac,.ogg,.opus,.wav,.flac,.lrc',
        onchange: e => { const fs = [...e.target.files]; e.target.value = ''; addFiles(fs); },
    });
    lrcInput = h('input', {
        type: 'file', hidden: true, 'data-fk': 'mu-lrc-file', accept: '.lrc,.txt,text/plain',
        onchange: e => { const f = e.target.files[0]; e.target.value = ''; if (f) attachLyricFile(f); },
    });
    mini = createNowBar({ always: true, where: 'mini' });
    onPhoneShown(v => { if (v === 'music') render(); });
    onAppHome('music', () => { ui.screen = 'library'; ui.selecting = false; ui.sel.clear(); });
    // 后退键（phone.js onAppLayers）：从曲库首页往里每进一屏算一层（screenChain：歌单 → 播放 → 详情，按返回键实际会走的路），
    // 层 id 就是屏幕名、不随别的东西变。后退 = 点最上面那一屏顶上的返回键，回到上一屏时下面的层原样还在，
    // 不会「先删后补」——以前连着进几屏只算一层、id 随屏幕变，后退回上一屏要在 popstate 里补压一条历史，
    // Chrome 会把那之前没有用户操作的条目标成可跳过（2026-12-03 改）。
    // 选择模式（曲库 / 歌单里的「选择」）再算一层，后退 = 「取消」退出选择
    onAppLayers('music', () => {
        const chain = screenChain();
        const out = chain.map((id, i) => ({
            id,
            // 最上面那屏 = 它顶上的返回键（subBack）；下面的（一次退好几条时才轮到）= 直接回到它下面那一屏
            close: i === chain.length - 1 && subBack ? subBack : () => goScreen(chain[i - 1] ?? 'library'),
        }));
        if (ui.selecting) out.push({ id: 'select', close: endSelect });
        return out;
    });
    MS.onMusicChange(ev => { if (shown()) onIndexChange(ev); });
    PL.onPlayerChange(what => { if (shown()) onPlayerEvent(what); });
    return h('div', { class: 'mu-wrap' }, root, fileInput, lrcInput);
}

// ───────────────────────────── 总调度 ─────────────────────────────

/** 播放画面的返回回到哪一屏 */
const playerBackTo = () => ui.playerBack === 'list' && MS.getList(ui.listId) ? 'list' : 'library';
/** 详情页的返回回到哪一屏 */
const detailBackTo = () => ui.back === 'player' ? 'player' : ui.back === 'list' && MS.getList(ui.listId) ? 'list' : 'library';
/** 从曲库首页到当前这一屏，一路按返回键会经过的屏（不含曲库），从下到上。后退键的层由它算 */
function screenChain() {
    const upTo = s => s === 'list' ? ['list'] : s === 'player' ? [...upTo(playerBackTo()), 'player'] : s === 'detail' ? [...upTo(detailBackTo()), 'detail'] : [];
    return upTo(ui.screen);
}
/** 切到某一屏（返回键 / 后退键共用） */
function goScreen(s) {
    ui.screen = s;
    if (s === 'library') { ui.selecting = false; ui.sel.clear(); }
    render();
}

function render() {
    if (!root) return;
    if (!MS.musicLoaded()) {
        setRoot(h('p', { class: 'dim mu-note' }, '读取中…'));
        MS.ensureMusicLoaded().then(() => render(), e => setRoot(h('p', { class: 'dim mu-note' }, `音乐库读不出来：${e?.message ?? e}`)));
        return;
    }
    PL.restoreLast();   // 刷新后把上次的歌准备好（不播放）；只做一次，不等它
    // 画面指向的东西没了就退回曲库
    if (ui.screen === 'list' && !MS.getList(ui.listId)) ui.screen = 'library';
    if (ui.screen === 'detail' && !MS.getTrack(ui.detailId)) ui.screen = ui.back === 'list' ? 'list' : 'library';
    const keep = ui.screen === lastScreen ? root.querySelector('.mu-scroll')?.scrollTop : 0;
    lastScreen = ui.screen;
    root.dataset.screen = ui.screen;
    root.closest('.ph-view')?.toggleAttribute('data-sub', ui.screen !== 'library');
    pl = null;
    subBack = null;
    ({ library: renderLibrary, list: renderList, detail: renderDetail, player: renderPlayer })[ui.screen]();
    const sc = root.querySelector('.mu-scroll');
    if (sc && keep) sc.scrollTop = keep;
    phoneNavChanged();
}

function onIndexChange() {
    // 详情页有可能正有焦点在输入框里：只有这首歌没了才重画
    if (ui.screen === 'detail') { if (!MS.getTrack(ui.detailId)) render(); return; }
    if (ui.screen === 'player') { renderPlayerBody(); return; }
    render();
}

function onPlayerEvent(what) {
    if (ui.screen === 'player' && pl) {
        if (what === 'time') updateTime();
        else updatePlayer(what);
    } else if (what === 'track' || what === 'state') {
        // 曲库 / 歌单页：只刷新「正在放」的标记，不重建（免得滚动位置、选择状态被打断）
        const cur = PL.currentId(), playing = PL.isPlaying();
        for (const r of root.querySelectorAll('.mu-row')) {
            r.classList.toggle('playing', r.dataset.id === cur);
            r.classList.toggle('running', r.dataset.id === cur && playing);
        }
    }
}

// ───────────────────────────── 小零件 ─────────────────────────────

const btn = (label, fk, onclick, o = {}) => h('button', {
    type: 'button', class: `btn mu-btn${o.primary ? ' primary' : ''}${o.danger ? ' danger' : ''}`, 'data-fk': fk, onclick, disabled: !!o.disabled, title: o.title ?? label,
}, o.icon ? icon(o.icon) : null, o.icon && !o.text ? null : label);
const iconBtn = (name, label, fk, onclick, o = {}) => h('button', {
    type: 'button', class: 'mu-ibtn', 'data-fk': fk, 'aria-label': label, title: label, onclick, disabled: !!o.disabled,
}, icon(name));

function subHead(title, onBack, ...right) {
    subBack = onBack;
    return h('div', { class: 'mu-sub-head' },
        h('button', { type: 'button', class: 'mu-ibtn', 'data-fk': 'mu-back', 'aria-label': '返回', title: '返回', onclick: onBack }, icon('back')),
        h('span', { class: 'mu-sub-title' }, title),
        h('span', { class: 'mu-sub-right' }, right));
}

const subText = t => [t.artist || '未知歌手', t.album].filter(Boolean).join(' · ');

function songRow(t, { listId, canMove, index, count }) {
    const cur = PL.currentId() === t.id;
    const row = h('div', {
        class: `mu-row${cur ? ' playing' : ''}${cur && PL.isPlaying() ? ' running' : ''}${ui.sel.has(t.id) ? ' selected' : ''}`,
        role: 'button', tabindex: '0', 'data-id': t.id, onclick: () => rowClick(t.id, listId),
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); rowClick(t.id, listId); } },
    },
        ui.selecting ? h('input', { type: 'checkbox', class: 'mu-check', checked: ui.sel.has(t.id), tabindex: '-1', 'aria-label': '选中' }) : h('span', { class: 'mu-row-ico' }, icon('mu-disc')),
        h('span', { class: 'mu-row-text' }, h('span', { class: 'mu-row-title' }, t.title), h('span', { class: 'mu-row-sub' }, subText(t))),
        h('span', { class: 'mu-row-dur' }, t.dur ? fmtTime(t.dur) : ''),
        ui.selecting ? null : [
            canMove ? iconBtn('mu-up', '上移', 'mu-up', e => { e.stopPropagation(); moveInList(t.id, -1); }, { disabled: index === 0 }) : null,
            canMove ? iconBtn('mu-down', '下移', 'mu-down', e => { e.stopPropagation(); moveInList(t.id, 1); }, { disabled: index === count - 1 }) : null,
            iconBtn('chat-more', '歌曲详情', 'mu-detail', e => { e.stopPropagation(); openDetail(t.id); })]);
    return row;
}

function rowClick(id, listId) {
    if (ui.selecting) { toggleSel(id); return; }
    ui.back = ui.playerBack = 'list';
    ui.screen = 'player';
    render();
    // 点歌 = 播放这个列表、从这首开始。点的就是当前这首：id 相同决定"不重播"，列表不同才决定"换队列"（见 player.js playTrack）
    PL.playTrack(id, listId, { keepIfCurrent: true });
}

function toggleSel(id) {
    if (ui.sel.has(id)) ui.sel.delete(id); else ui.sel.add(id);
    render();
}
function endSelect() { ui.selecting = false; ui.sel.clear(); render(); }

/**
 * 选择模式的顶栏：已选几个、全选、各个操作、取消，全在同一行（放不下时才换行）。
 * @param {string[]} allIds 能被选的 id（全选就是勾它们）
 * @param {...Node} actions 操作按钮（加入歌单 / 删除 / 移除）
 */
function selectHead(allIds, ...actions) {
    return h('div', { class: 'mu-head mu-sel-head' },
        h('span', { class: 'mu-sel-count', 'data-fk': 'mu-sel-count' }, `已选 ${ui.sel.size}`),
        h('span', { class: 'mu-spacer' }),
        btn(ui.sel.size === allIds.length && allIds.length ? '全不选' : '全选', 'mu-sel-all', () => {
            if (ui.sel.size === allIds.length) ui.sel.clear(); else for (const i of allIds) ui.sel.add(i);
            render();
        }),
        ...actions,
        btn('取消', 'mu-sel-cancel', endSelect));
}

async function errToast(fn) {
    try { return await fn(); } catch (e) { toast(e?.message ?? String(e), 'error'); return undefined; }
}

// ───────────────────────────── 首页：歌单列表 ─────────────────────────────

function renderLibrary() {
    const idx = MS.getIndex();
    const why = blockedWhy();
    const deletable = idx.lists.filter(l => l.id !== MS.DEFAULT_LIST_ID).map(l => l.id);   // default 不能删，选择模式里它没有勾选框
    const scrollKids = [];
    for (const l of idx.lists) {
        const isDef = l.id === MS.DEFAULT_LIST_ID;
        const canPick = ui.selecting && !isDef;
        scrollKids.push(h('div', {
            class: `mu-row mu-list-row${ui.sel.has(l.id) ? ' selected' : ''}${ui.selecting && isDef ? ' locked' : ''}`, role: 'button', tabindex: '0', 'data-id': l.id, 'data-fk': 'mu-list-row',
            onclick: () => { if (canPick) toggleSel(l.id); else if (!ui.selecting) { ui.listId = l.id; ui.screen = 'list'; ui.back = 'library'; render(); } },
        },
            canPick ? h('input', { type: 'checkbox', class: 'mu-check', checked: ui.sel.has(l.id), tabindex: '-1', 'aria-label': '选中' }) : h('span', { class: 'mu-row-ico' }, icon('mu-seq')),
            h('span', { class: 'mu-row-text' }, h('span', { class: 'mu-row-title' }, l.name), h('span', { class: 'mu-row-sub' }, `${l.ids.length} 首${isDef ? '（内置，不能删）' : ''}`))));
    }
    const head = ui.selecting
        ? selectHead(deletable, btn('删除歌单', 'mu-sel-delete', deleteSelectedLists, { danger: true, disabled: !ui.sel.size }))
        : h('div', { class: 'mu-head' },
            btn('新建歌单', 'mu-new-list', newList, { icon: 'mu-add', text: true, disabled: !!why, title: why ?? '新建歌单' }),
            h('span', { class: 'mu-spacer' }),
            btn('添加', 'mu-add', () => addTarget(MS.DEFAULT_LIST_ID), { icon: 'mu-add', text: true, disabled: !!why || adding, title: why ?? '选本机的音频文件，放进 default 歌单' }),
            btn('选择', 'mu-select', () => { ui.selecting = true; ui.sel.clear(); render(); }, { disabled: !!why || !deletable.length, title: why ?? '选择要删除的歌单' }));
    const usage = h('div', { class: 'mu-usage dim', 'data-fk': 'mu-usage' }, `已用空间 ${fmtBytes(MS.totalBytes())}`);
    const status = h('div', { class: 'mu-status dim', 'data-fk': 'mu-status', hidden: true });
    setRoot(head, why ? h('div', { class: 'mu-note dim', 'data-fk': 'mu-blocked' }, `${why}。现在只能听已有的歌。`) : null,
        h('div', { class: 'mu-scroll' }, usage, status, scrollKids),
        mini);
    if (statusText) setStatus(statusText);   // 添加中途曲库变化会重画页面：状态说明接着显示
    fillQuota(usage);
}

/** 浏览器给本站的存储总额度（拿得到才显示；iOS 上的数字只是参考）：「已用空间 音乐占的 / 总额度」，拿不到就只有前一个 */
async function fillQuota(el) {
    try {
        const e = await navigator.storage?.estimate?.();
        if (!e?.quota || !el.isConnected) return;
        el.textContent = `已用空间 ${fmtBytes(MS.totalBytes())} / ${fmtBytes(e.quota)}`;
    } catch { /* 拿不到就不显示 */ }
}
let statusText = '';
function setStatus(text) {
    statusText = text ?? '';
    const el = root?.querySelector('.mu-status');
    if (!el) return;
    el.hidden = !text;
    el.textContent = text ?? '';
}

/** 「添加」：记下这批歌要进哪个歌单，再打开选文件框（文件选完 addFiles 才开始，那时用户可能已经翻到别的页面） */
let addTo = MS.DEFAULT_LIST_ID;
function addTarget(listId) { addTo = listId; fileInput.click(); }

// ── 曲库里的操作 ──

async function newList() {
    const name = await askName({ title: '新建歌单', placeholder: '歌单名字', ok: '新建' });
    if (!name) return;
    await errToast(async () => { await MS.createList(name); });
}

async function deleteSelectedLists() {
    const ids = [...ui.sel];
    if (!ids.length) return;
    const ok = await askConfirm({ title: `删除 ${ids.length} 个歌单？`, text: '只删歌单本身，歌不会删：里面的歌如果不在别的歌单里，会挪进 default。', ok: '删除歌单' });
    if (!ok) return;
    await errToast(() => MS.deleteLists(ids));
    endSelect();
}
/** 选中的歌加进别的歌单（歌还留在原来的歌单里：一首歌可以同时在多个歌单里） */
const addSelectedToList = () => addIdsToList([...ui.sel], ui.screen === 'list' ? ui.listId : null, endSelect);
/** 把这些歌加进用户选的歌单（播放页的「添加至歌单」和选择模式共用）；exclude = 选单里不列的歌单 */
async function addIdsToList(ids, exclude, after) {
    const pick = await chooseList(exclude);
    if (!pick) return;
    await errToast(async () => {
        let id = pick;
        if (pick === 'new') {
            const name = await askName({ title: '新建歌单', placeholder: '歌单名字', ok: '新建' });
            if (!name) return;
            id = await MS.createList(name);
        }
        await MS.listAdd(id, ids);
        toast(`已加入「${MS.getList(id)?.name ?? '歌单'}」`, 'ok');
        after?.();
    });
}

// ───────────────────────────── 歌单 ─────────────────────────────

function renderList() {
    const l = MS.getList(ui.listId);
    const why = blockedWhy();
    const isDef = l.id === MS.DEFAULT_LIST_ID;
    const tracks = l.ids.map(id => MS.getTrack(id)).filter(Boolean);
    const rows = tracks.map((t, i) => songRow(t, { listId: l.id, canMove: !why, index: i, count: tracks.length }));
    const head = ui.selecting
        ? selectHead(tracks.map(t => t.id),
            btn('加入歌单', 'mu-sel-addlist', addSelectedToList, { disabled: !ui.sel.size }),
            btn(isDef ? '删除' : '移除', 'mu-sel-remove', removeSelected, { danger: true, disabled: !ui.sel.size, title: isDef ? '从曲库里删掉这些歌' : '移出这个歌单（不在别的歌单里的歌回到 default）' }))
        : subHead(l.name, () => goScreen('library'),
            isDef ? null : btn('改名', 'mu-rename', renameCurrentList, { disabled: !!why, title: why ?? '改歌单的名字' }),
            btn('选择', 'mu-select', () => { ui.selecting = true; ui.sel.clear(); render(); }, { disabled: !!why || !tracks.length, title: why ?? '选择要移除的歌' }));
    setRoot(head,
        ui.selecting ? null : h('div', { class: 'mu-list-tools' },
            btn('播放全部', 'mu-play-all', () => { if (tracks.length) { ui.back = ui.playerBack = 'list'; ui.screen = 'player'; render(); PL.playTrack(tracks[0].id, l.id); } }, { icon: 'mu-play', text: true, disabled: !tracks.length }),
            btn('添加', 'mu-list-add', () => addTarget(l.id), { icon: 'mu-add', text: true, disabled: !!why || adding, title: why ?? '选本机的音频文件，放进这个歌单' })),
        h('div', { class: 'mu-scroll' }, h('div', { class: 'mu-status dim', 'data-fk': 'mu-status', hidden: true }),
            tracks.length ? rows : h('div', { class: 'mu-empty', 'data-fk': 'mu-empty' }, icon('music'), h('p', null, '这个歌单还是空的。'), h('p', { class: 'dim' }, '点「添加」，选本机的音频文件（可以多选）。'))),
        mini);
    if (statusText) setStatus(statusText);
}

/** 选中的歌从这个歌单移出；default 里的「移出」= 删除这首歌，先确认 */
async function removeSelected() {
    const l = MS.getList(ui.listId);
    const ids = [...ui.sel];
    if (!l || !ids.length) return;
    if (l.id === MS.DEFAULT_LIST_ID) {
        const ok = await askConfirm({ title: `删除 ${ids.length} 首歌？`, text: '这里是 default 歌单，歌没有别的去处：音频、封面、歌词都会从这个浏览器里删掉，也会从所有歌单里去掉，找不回来。', ok: '删除' });
        if (!ok) return;
        const done = await errToast(async () => { await MS.listRemove(l.id, ids); return true; });
        if (done) toast(`已删除 ${ids.length} 首`, 'ok');
    } else {
        await errToast(() => MS.listRemove(l.id, ids));
    }
    endSelect();
}

async function renameCurrentList() {
    const l = MS.getList(ui.listId);
    const name = await askName({ title: '歌单改名', value: l.name });
    if (!name) return;
    await errToast(() => MS.renameList(l.id, name));
}
async function moveInList(id, dir) { await errToast(() => MS.listMove(ui.listId, id, dir)); }

// ───────────────────────────── 弹框 ─────────────────────────────

/** 一行文字的输入框（新建 / 改名歌单）。返回去掉首尾空格的文字；空 / 取消 = null */
function askName({ title, value = '', ok = '保存', placeholder = '' }) {
    const { overlay, panel, close, result } = openDialog('mu-name-dialog', title);
    const input = h('input', { type: 'text', class: 'mu-name-input', 'data-fk': 'mu-name', maxLength: 60, placeholder });
    input.value = value;
    const go = () => close(input.value.trim() || null);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
    panel.append(h('div', { class: 'bk-body imp-body' }, input),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'mu-name-cancel', onclick: () => close(null) }, '取消'),
            h('button', { type: 'button', class: 'primary', 'data-fk': 'mu-name-ok', onclick: go }, ok)));
    document.body.append(overlay);
    input.focus(); input.select();
    return result;
}

/** 挑一个歌单（或「新建歌单…」）；exceptId = 不列的那个（正在看的歌单）。返回歌单 id / 'new' / null */
function chooseList(exceptId = null) {
    const { overlay, panel, close, result } = openDialog('mu-pick-list-dialog', '加入哪个歌单');
    const lists = MS.getIndex().lists.filter(l => l.id !== exceptId);
    panel.append(h('div', { class: 'bk-body imp-body mu-pick' },
        lists.map(l => h('button', { type: 'button', class: 'mu-pick-row', 'data-fk': 'mu-pick-list', 'data-id': l.id, onclick: () => close(l.id) }, `${l.name}（${l.ids.length}）`)),
        h('button', { type: 'button', class: 'mu-pick-row', 'data-fk': 'mu-pick-new', onclick: () => close('new') }, '新建歌单…')),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'mu-pick-cancel', onclick: () => close(null) }, '取消')));
    document.body.append(overlay);
    return result;
}

// ───────────────────────────── 添加歌曲 ─────────────────────────────

async function addFiles(files) {
    const why = blockedWhy();
    if (why) { toast(why, 'error'); return; }
    if (adding) { toast('正在添加，请稍等'); return; }
    // 同一批里的 .lrc 按「去掉扩展名的文件名」配给同名的歌（不分大小写）
    const lrcs = new Map();
    const audios = [];
    for (const f of files) {
        if (extOf(f.name) === 'lrc') lrcs.set(baseOf(f.name).trim().toLowerCase(), f);
        else audios.push(f);
    }
    if (!audios.length) {
        toast(lrcs.size ? '歌词文件要和歌一起选；已经添加过的歌，到歌曲详情里挂歌词' : '没有选到文件', 'error');
        return;
    }
    const target = MS.getList(addTo) ? addTo : MS.DEFAULT_LIST_ID;
    adding = true;
    render();   // 「添加」按钮在添加期间禁用
    let ok = 0;
    const bad = [];
    try {
        for (const [i, f] of audios.entries()) {
            setStatus(`正在添加 ${i + 1} / ${audios.length}：${f.name}`);
            try { await addOne(f, lrcs.get(baseOf(f.name).trim().toLowerCase()), target); ok++; } catch (e) { bad.push(`${f.name}：${e?.message ?? e}`); }
        }
    } finally { adding = false; setStatus(''); }
    if (ok) toast(`已添加 ${ok} 首`, 'ok');
    if (bad.length) toast(`${bad.length} 个文件没能添加：${bad.slice(0, 3).join('；')}${bad.length > 3 ? '……' : ''}`, 'error');
    if (shown()) render();
}

async function addOne(file, lrcFile, listId) {
    if (!looksLikeAudio(file)) throw new Error('不是音频文件');
    if (!file.size) throw new Error('文件是空的');
    if (file.size > MUSIC_MAX_BYTES) throw new Error(`超过 ${fmtBytes(MUSIC_MAX_BYTES)} 的上限`);
    // 标签：只读文件开头那一小段，不把整首歌读进内存
    let tag = { title: null, artist: null, album: null, lyrics: null, cover: null };
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    const tagLen = id3TagLength(head);
    if (tagLen) tag = parseID3v2(new Uint8Array(await file.slice(0, tagLen).arrayBuffer()));
    const type = file.type && file.type.startsWith('audio/') ? file.type : (MIME_BY_EXT[extOf(file.name)] ?? 'audio/mpeg');
    const blob = new Blob([file], { type });
    const dur = await probe(blob);        // 同时当「浏览器能不能播」的检查：播不了就抛错、什么都没写
    const cover = tag.cover ? await shrinkCover(tag.cover) : null;
    let lyric = null;
    if (lrcFile) {
        if (lrcFile.size > LRC_MAX_BYTES) throw new Error('同名的 .lrc 太大了，不像歌词');
        const text = decodeText(new Uint8Array(await lrcFile.arrayBuffer()));
        if (lyricKind(text)) lyric = text;
    }
    if (!lyric && tag.lyrics && lyricKind(tag.lyrics)) lyric = tag.lyrics;
    const fromName = splitFileName(file.name);
    await MS.addTrack({
        title: tag.title || fromName.title, artist: tag.artist || fromName.artist, album: tag.album || '',
        dur, blob, cover, lyric,
    }, listId);
}

/** 试着载入一下：能读出元数据 = 浏览器能播；返回时长（秒，读不出来记 0）。10 秒还没动静当失败 */
function probe(blob) {
    return new Promise((resolve, reject) => {
        const a = document.createElement('audio');
        const url = URL.createObjectURL(blob);
        let done = false;
        const end = (err, dur) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            a.removeAttribute('src'); a.load();
            URL.revokeObjectURL(url);
            if (err) reject(err); else resolve(dur);
        };
        const timer = setTimeout(() => end(new Error('浏览器读不出这个文件（超时）')), 10000);
        a.preload = 'metadata';
        a.onloadedmetadata = () => end(null, Number.isFinite(a.duration) ? a.duration : 0);
        a.onerror = () => end(new Error('浏览器播不了这个文件（格式不支持或文件已损坏）'));
        a.src = url;
    });
}

/** 封面缩到长边 512 以内、存 JPEG（内嵌封面经常是几 MB 的大图）。解不出来就当没封面 */
async function shrinkCover({ mime, data }) {
    try {
        const bmp = await createImageBitmap(new Blob([data], { type: mime }));
        const k = Math.min(1, 512 / Math.max(bmp.width, bmp.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);   // PNG 的透明底铺成白色再存 JPEG
        g.drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close?.();
        return await new Promise(res => c.toBlob(b => res(b), 'image/jpeg', 0.85));
    } catch { return null; }
}

// ───────────────────────────── 歌曲详情 ─────────────────────────────

function openDetail(id) {
    ui.detailId = id;
    ui.back = ui.screen === 'list' ? 'list' : ui.screen === 'player' ? 'player' : 'library';
    ui.screen = 'detail';
    ui.selecting = false; ui.sel.clear();
    render();
}

const LYRIC_KIND_TEXT = ['', '纯文本歌词（只显示，不会滚动）', '带时间戳的歌词（播放时会滚动、高亮当前这句）'];

function renderDetail() {
    const t = MS.getTrack(ui.detailId);
    const why = blockedWhy();
    const dis = !!why;
    const title = h('input', { type: 'text', class: 'mu-field', 'data-fk': 'mu-d-title', maxLength: 200, disabled: dis });
    const artist = h('input', { type: 'text', class: 'mu-field', 'data-fk': 'mu-d-artist', maxLength: 200, disabled: dis });
    const album = h('input', { type: 'text', class: 'mu-field', 'data-fk': 'mu-d-album', maxLength: 200, disabled: dis });
    title.value = t.title; artist.value = t.artist; album.value = t.album;
    const lyricBox = h('textarea', { class: 'mu-field mu-lyric-box', 'data-fk': 'mu-d-lyric', rows: 7, placeholder: '把歌词粘贴在这里（带 [00:12.30] 这样时间戳的 .lrc 内容会滚动，纯文字也行）', disabled: dis });
    (t.lyric ? MS.getLyric(t.id) : Promise.resolve('')).then(text => { if (lyricBox.isConnected && !lyricBox.value) lyricBox.value = text; }, () => {});
    const back = () => goScreen(detailBackTo());
    setRoot(
        subHead('歌曲详情', back),
        h('div', { class: 'mu-scroll mu-detail' },
            why ? h('div', { class: 'mu-note dim' }, `${why}。现在只能看，不能改。`) : null,
            h('label', { class: 'mu-label' }, '歌名', title),
            h('label', { class: 'mu-label' }, '歌手', artist),
            h('label', { class: 'mu-label' }, '专辑', album),
            h('div', { class: 'mu-info dim', 'data-fk': 'mu-d-info' }, `${t.dur ? fmtTime(t.dur) : '时长未知'} · ${fmtBytes(t.bytes)}${t.type ? ` · ${t.type}` : ''}${t.cover ? ' · 有封面' : ''}`),
            h('div', { class: 'mu-row-btns' }, btn('保存', 'mu-d-save', () => errToast(async () => {
                await MS.updateTrack(t.id, { title: title.value, artist: artist.value, album: album.value });
                toast('已保存', 'ok');
            }), { primary: true, disabled: dis })),
            h('div', { class: 'mu-sec-row' }, h('div', { class: 'section-title mu-sec' }, '歌词'), btn('选 .lrc 文件', 'mu-d-pick-lrc', () => lrcInput.click(), { disabled: dis })),
            t.lyric ? h('div', { class: 'mu-info', 'data-fk': 'mu-d-lyric-kind' }, LYRIC_KIND_TEXT[t.lyric]) : null,
            lyricBox,
            h('div', { class: 'mu-row-btns' },
                btn('保存歌词', 'mu-d-lyric-save', () => errToast(async () => {
                    await MS.setLyric(t.id, lyricBox.value);
                    toast(MS.getTrack(t.id)?.lyric ? '歌词已保存' : '歌词已清掉', 'ok');
                    render();
                }), { primary: true, disabled: dis }),
                btn('清除歌词', 'mu-d-lyric-clear', () => errToast(async () => { await MS.setLyric(t.id, ''); toast('歌词已清掉', 'ok'); render(); }), { danger: true, disabled: dis || !t.lyric }))),
        mini);
}

async function attachLyricFile(file) {
    const id = ui.detailId;
    await errToast(async () => {
        if (!id || !MS.getTrack(id)) return;
        if (file.size > LRC_MAX_BYTES) throw new Error('这个文件太大了，不像歌词');
        const text = decodeText(new Uint8Array(await file.arrayBuffer()));
        if (!lyricKind(text)) throw new Error('这个文件里没有歌词');
        await MS.setLyric(id, text);
        toast('歌词已挂上', 'ok');
        if (shown() && ui.screen === 'detail' && ui.detailId === id) render();
    });
}

// ───────────────────────────── 播放画面 ─────────────────────────────

function renderPlayer() {
    const back = () => goScreen(playerBackTo());
    const wrap = h('div', { class: 'mu-player', 'data-fk': 'mu-player' });
    setRoot(subHead('正在播放', back, iconBtn('chat-more', '歌曲详情', 'mu-p-detail', () => { if (PL.currentId()) openDetail(PL.currentId()); })), wrap);
    pl = { wrap, dragging: false, lyIdx: -2, lyKey: null };
    renderPlayerBody();
}

function renderPlayerBody() {
    if (!pl) return;
    const t = PL.currentTrack();
    if (!t) {
        pl.wrap.replaceChildren(h('div', { class: 'mu-empty', 'data-fk': 'mu-p-empty' }, icon('mu-disc'), h('p', null, '没有在播放的歌。'), h('p', { class: 'dim' }, '回曲库点一首歌。')));
        pl.has = false;
        return;
    }
    pl.has = true;
    pl.art = h('div', { class: 'mu-art', 'data-fk': 'mu-art' });
    pl.title = h('div', { class: 'mu-p-title', 'data-fk': 'mu-p-title' });
    pl.artist = h('div', { class: 'mu-p-artist', 'data-fk': 'mu-p-artist' });
    pl.ly = h('div', { class: 'mu-ly', 'data-fk': 'mu-ly' });
    pl.cur = h('span', { class: 'mu-time', 'data-fk': 'mu-cur' }, '0:00');
    pl.dur = h('span', { class: 'mu-time', 'data-fk': 'mu-dur' }, '0:00');
    pl.seek = h('input', { type: 'range', class: 'mu-seek', 'data-fk': 'mu-seek', min: 0, max: 1000, step: 1, value: 0, 'aria-label': '播放进度' });
    pl.seek.addEventListener('input', () => { pl.dragging = true; pl.cur.textContent = fmtTime(Number(pl.seek.value) / 1000 * PL.duration()); });
    pl.seek.addEventListener('change', () => { pl.dragging = false; PL.seek(Number(pl.seek.value) / 1000 * PL.duration()); });
    pl.mode = iconBtn('mu-seq', '', 'mu-mode', () => PL.cycleMode());
    pl.play = h('button', { type: 'button', class: 'mu-play', 'data-fk': 'mu-play', onclick: () => PL.toggle() });
    pl.wrap.replaceChildren(
        pl.art, pl.title, pl.artist, pl.ly,
        h('div', { class: 'mu-prog' }, pl.cur, pl.seek, pl.dur),
        // 从左到右：切换播放顺序、添加至歌单、（空位）、上一首、下一首、播放 / 暂停（最右）
        h('div', { class: 'mu-ctl' }, pl.mode,
            iconBtn('mu-add', '添加至歌单', 'mu-p-addlist', () => { const id = PL.currentId(); if (id) addIdsToList([id], null); }),
            iconBtn('mu-prev', '上一首', 'mu-prev', () => PL.prev()), iconBtn('mu-next', '下一首', 'mu-next', () => PL.next()), pl.play));
    updatePlayer('track');
}

const MODE_TEXT = { seq: '顺序播放', one: '单曲循环', shuffle: '随机播放' };

/** 播放画面的节点跟着播放器变（换歌 / 播放暂停 / 封面 / 歌词 / 模式） */
function updatePlayer(what) {
    if (!pl?.has) { if (what === 'track') renderPlayerBody(); return; }
    const t = PL.currentTrack();
    if (!t) { renderPlayerBody(); return; }
    pl.title.textContent = t.title;
    pl.artist.textContent = subText(t);
    const playing = PL.isPlaying();
    pl.play.replaceChildren(icon(playing ? 'mu-pause' : 'mu-play'));
    pl.play.title = playing ? '暂停' : '播放';
    pl.play.setAttribute('aria-label', pl.play.title);
    pl.wrap.dataset.playing = playing ? '1' : '0';
    const m = PL.playMode();
    pl.mode.replaceChildren(icon({ seq: 'mu-seq', one: 'mu-one', shuffle: 'mu-shuffle' }[m]));
    pl.mode.title = MODE_TEXT[m];
    pl.mode.setAttribute('aria-label', MODE_TEXT[m]);
    pl.mode.dataset.mode = m;
    if (what === 'track' || what === 'cover') {
        const url = PL.coverUrl();
        pl.art.replaceChildren(url ? h('img', { src: url, alt: '封面' }) : icon('mu-disc'));
        pl.art.dataset.cover = url ? '1' : '0';
    }
    if (what === 'track' || what === 'lyric') paintLyrics();
    updateTime();
}

function paintLyrics() {
    const d = PL.lyricData();
    pl.lyIdx = -2;
    pl.lines = [];
    if (!d) { pl.ly.replaceChildren(h('div', { class: 'mu-ly-empty', 'data-fk': 'mu-ly-empty' }, '没有歌词')); pl.ly.dataset.kind = '0'; return; }
    if (!d.timed) {
        pl.ly.dataset.kind = '1';
        pl.ly.replaceChildren(h('div', { class: 'mu-ly-plain', 'data-fk': 'mu-ly-plain' }, d.plain.join('\n')));
        return;
    }
    pl.ly.dataset.kind = '2';
    pl.lines = d.lines.map((l, i) => (l.text
        ? h('button', { type: 'button', class: 'mu-ly-line', 'data-i': String(i), 'data-fk': 'mu-ly-line', onclick: () => PL.seek(l.t) }, l.text)
        : h('div', { class: 'mu-ly-gap', 'data-i': String(i) })));
    pl.ly.replaceChildren(...pl.lines);
    markLyric();
}

/** 高亮当前这句，并把它滚到中间 */
function markLyric() {
    const d = PL.lyricData();
    if (!d?.timed || !pl?.lines) return;
    // 当前句是空行（间奏）时高亮落在它前一句之外：直接不高亮任何一句
    const i = currentLine(d.lines, PL.position());
    if (i === pl.lyIdx) return;
    pl.lines[pl.lyIdx]?.classList?.remove('cur');
    pl.lyIdx = i;
    const el = pl.lines[i];
    if (!el || !d.lines[i].text) return;
    el.classList.add('cur');
    const box = pl.ly;
    box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.offsetHeight / 2, behavior: 'smooth' });
}

function updateTime() {
    if (!pl?.has) return;
    const dur = PL.duration();
    pl.dur.textContent = fmtTime(dur);
    if (!pl.dragging) {
        pl.cur.textContent = fmtTime(PL.position());
        pl.seek.value = dur ? String(Math.round(PL.position() / dur * 1000)) : '0';
    }
    markLyric();
}
