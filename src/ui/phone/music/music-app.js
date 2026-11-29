// 手机 Music 应用的界面：曲库 / 歌单 / 歌曲详情 / 播放画面。数据在 music-store.js，播放在 player.js，纯函数在 src/music.js。
// 契约见 types.js 末尾「音乐」一节。
//
// 画面（同一时间一个，ui.screen）：
//   library  曲库：顶上「歌曲 | 歌单」两个页签 + 添加 + 选择；歌曲页 = 全部歌曲；歌单页 = 歌单列表 + 新建；底部小字说明 + 「正在播放」小条
//   list     一个歌单里的歌：播放全部、添加歌曲、改名、上移 / 下移、选择（移除）
//   detail   歌曲详情：改歌名 / 歌手 / 专辑，挂歌词（选 .lrc 文件 / 粘贴文本 / 清除）
//   player   播放画面：封面、进度条、上一首 / 播放 / 下一首、模式、音量、滚动歌词
// 删除一律走「选择」模式（和 Meetup / Clippings 一致），行上没有删除按钮。
// 从桌面点进来每次回曲库首页（phone.js onAppHome）；收起手机再打开保持原位。
//
// 为什么画面一变就整屏重建（render）：曲库不大，写起来简单；有焦点的输入框（详情页）不重建——详情页只在自己的按钮动作之后才重画。
// 播放画面的进度 / 歌词每秒几次的变化只改节点，不重建。
//
// 写入被拒（只读标签页、停止保存、正在恢复备份）：能播放已有的歌，添加 / 删除 / 改歌单 / 挂歌词的入口禁用并写明原因；播放位置静默不存。
// 不发任何模型请求，不出外网：歌词不会自动从网上找。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { onPhoneShown, onAppHome, isPhoneOpen, phoneView } from '../phone.js';
import { askConfirm, openDialog } from '../chat/chat-ui.js';
import * as MS from './music-store.js';
import * as PL from './player.js';
import { createNowBar } from './now-bar.js';
import {
    fmtTime, fmtBytes, looksLikeAudio, MUSIC_MAX_BYTES, id3TagLength, parseID3v2, splitFileName, decodeText, lyricKind, extOf, baseOf, currentLine,
} from '../../../music.js';

const MIME_BY_EXT = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', weba: 'audio/webm', mp4: 'audio/mp4' };
const LRC_MAX_BYTES = 1024 * 1024;   // .lrc 文件一般几 KB；超过 1 MB 肯定不是歌词

const ui = { screen: 'library', tab: 'songs', listId: null, selecting: false, sel: new Set(), detailId: null, back: 'library' };
let root = null, fileInput = null, lrcInput = null, mini = null;
let pl = null;            // 播放画面的节点引用（renderPlayer 时建）
let lastScreen = null;
let adding = false;

/** 换掉整屏内容。原生 replaceChildren 遇到 null 会把它画成文字「null」，所以先滤掉（条件出现的节点直接传 null 就行） */
const setRoot = (...kids) => root.replaceChildren(...kids.filter(Boolean));
const shown = () => isPhoneOpen() && phoneView() === 'music';
const blockedWhy = () => MS.musicWriteBlocked();

/** 从别处（桌面小条）跳到播放画面：phone.js 已经打开了 Music，这里只切画面 */
export function showPlayerScreen() {
    if (!root) return;
    ui.screen = 'player'; ui.back = 'library'; ui.selecting = false; ui.sel.clear();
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
    onAppHome('music', () => { ui.screen = 'library'; ui.tab = 'songs'; ui.selecting = false; ui.sel.clear(); });
    MS.onMusicChange(ev => { if (shown()) onIndexChange(ev); });
    PL.onPlayerChange(what => { if (shown()) onPlayerEvent(what); });
    return h('div', { class: 'mu-wrap' }, root, fileInput, lrcInput);
}

// ───────────────────────────── 总调度 ─────────────────────────────

function render() {
    if (!root) return;
    if (!MS.musicLoaded()) {
        setRoot(h('p', { class: 'dim mu-note' }, '读取中…'));
        MS.ensureMusicLoaded().then(() => render(), e => setRoot(h('p', { class: 'dim mu-note' }, `音乐库读不出来：${e?.message ?? e}`)));
        return;
    }
    PL.restoreLast();   // 刷新后把上次的歌准备好（不播放）；只做一次，不等它
    // 画面指向的东西没了就退回曲库
    if (ui.screen === 'list' && !MS.getList(ui.listId)) { ui.screen = 'library'; ui.tab = 'lists'; }
    if (ui.screen === 'detail' && !MS.getTrack(ui.detailId)) ui.screen = ui.back === 'list' ? 'list' : 'library';
    const keep = ui.screen === lastScreen ? root.querySelector('.mu-scroll')?.scrollTop : 0;
    lastScreen = ui.screen;
    root.dataset.screen = ui.screen;
    pl = null;
    ({ library: renderLibrary, list: renderList, detail: renderDetail, player: renderPlayer })[ui.screen]();
    const sc = root.querySelector('.mu-scroll');
    if (sc && keep) sc.scrollTop = keep;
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
    type: 'button', class: `mu-btn${o.primary ? ' primary' : ''}${o.danger ? ' danger' : ''}`, 'data-fk': fk, onclick, disabled: !!o.disabled, title: o.title ?? label,
}, o.icon ? icon(o.icon) : null, o.icon && !o.text ? null : label);
const iconBtn = (name, label, fk, onclick, o = {}) => h('button', {
    type: 'button', class: 'mu-ibtn', 'data-fk': fk, 'aria-label': label, title: label, onclick, disabled: !!o.disabled,
}, icon(name));

function subHead(title, onBack, ...right) {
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
    ui.back = listId && listId !== 'all' ? 'list' : 'library';
    ui.screen = 'player';
    render();
    PL.playTrack(id, listId ?? 'all');
}

function toggleSel(id) {
    if (ui.sel.has(id)) ui.sel.delete(id); else ui.sel.add(id);
    render();
}
function endSelect() { ui.selecting = false; ui.sel.clear(); render(); }

/** 选择模式的顶栏（已选几个、全选、取消）和底部的操作条 */
function selectHead(allIds) {
    return h('div', { class: 'mu-head mu-sel-head' },
        h('span', { class: 'mu-sel-count', 'data-fk': 'mu-sel-count' }, `已选 ${ui.sel.size}`),
        h('span', { class: 'mu-spacer' }),
        btn(ui.sel.size === allIds.length && allIds.length ? '全不选' : '全选', 'mu-sel-all', () => {
            if (ui.sel.size === allIds.length) ui.sel.clear(); else for (const i of allIds) ui.sel.add(i);
            render();
        }),
        btn('取消', 'mu-sel-cancel', endSelect));
}
const actionBar = (...kids) => h('div', { class: 'mu-actions' }, kids);

async function errToast(fn) {
    try { return await fn(); } catch (e) { toast(e?.message ?? String(e), 'error'); return undefined; }
}

// ───────────────────────────── 曲库 ─────────────────────────────

function renderLibrary() {
    const idx = MS.getIndex();
    const why = blockedWhy();
    const songs = ui.tab === 'songs';
    const scrollKids = [];
    if (songs) {
        if (!idx.tracks.length) scrollKids.push(h('div', { class: 'mu-empty', 'data-fk': 'mu-empty' }, icon('music'), h('p', null, '还没有歌。'), h('p', { class: 'dim' }, '点右上的「添加」，选本机的音频文件（可以多选）。')));
        for (const t of idx.tracks) scrollKids.push(songRow(t, { listId: 'all' }));
    } else {
        scrollKids.push(h('div', { class: 'mu-row mu-list-row', role: 'button', tabindex: '0', 'data-fk': 'mu-list-all', onclick: () => { if (ui.selecting) return; ui.tab = 'songs'; render(); } },
            h('span', { class: 'mu-row-ico' }, icon('mu-disc')),
            h('span', { class: 'mu-row-text' }, h('span', { class: 'mu-row-title' }, '全部歌曲'), h('span', { class: 'mu-row-sub' }, `${idx.tracks.length} 首（内置，不能删）`))));
        for (const l of idx.lists) {
            scrollKids.push(h('div', {
                class: `mu-row mu-list-row${ui.sel.has(l.id) ? ' selected' : ''}`, role: 'button', tabindex: '0', 'data-id': l.id, 'data-fk': 'mu-list-row',
                onclick: () => { if (ui.selecting) toggleSel(l.id); else { ui.listId = l.id; ui.screen = 'list'; ui.back = 'library'; render(); } },
            },
                ui.selecting ? h('input', { type: 'checkbox', class: 'mu-check', checked: ui.sel.has(l.id), tabindex: '-1', 'aria-label': '选中' }) : h('span', { class: 'mu-row-ico' }, icon('mu-seq')),
                h('span', { class: 'mu-row-text' }, h('span', { class: 'mu-row-title' }, l.name), h('span', { class: 'mu-row-sub' }, `${l.ids.length} 首`))));
        }
        if (!ui.selecting) scrollKids.push(h('div', { class: 'mu-new-list' }, btn('新建歌单', 'mu-new-list', newList, { icon: 'mu-add', text: true, disabled: !!why, title: why ?? '新建歌单' })));
    }
    const selIds = songs ? idx.tracks.map(t => t.id) : idx.lists.map(l => l.id);
    const head = ui.selecting ? selectHead(selIds) : h('div', { class: 'mu-head' },
        h('div', { class: 'mu-tabs', role: 'tablist' },
            ['songs', 'lists'].map(k => h('button', { type: 'button', class: 'mu-tab', role: 'tab', 'data-fk': `mu-tab-${k}`, 'aria-selected': ui.tab === k ? 'true' : 'false', onclick: () => { ui.tab = k; render(); } }, k === 'songs' ? '歌曲' : '歌单'))),
        h('span', { class: 'mu-spacer' }),
        btn('添加', 'mu-add', () => fileInput.click(), { icon: 'mu-add', text: true, disabled: !!why || adding, title: why ?? '选本机的音频文件' }),
        btn('选择', 'mu-select', () => { ui.selecting = true; ui.sel.clear(); render(); }, { disabled: !!why || !selIds.length, title: why ?? '选择要删除的' + (songs ? '歌' : '歌单') }));
    const bar = ui.selecting ? actionBar(
        songs ? btn('加入歌单', 'mu-sel-addlist', addSelectedToList, { disabled: !ui.sel.size }) : null,
        btn(songs ? '删除' : '删除歌单', 'mu-sel-delete', songs ? deleteSelectedSongs : deleteSelectedLists, { danger: true, disabled: !ui.sel.size })) : null;
    const usage = h('div', { class: 'mu-usage dim', 'data-fk': 'mu-usage' }, `音乐占用 ${fmtBytes(MS.totalBytes())}（${idx.tracks.length} 首）`);
    const status = h('div', { class: 'mu-status dim', 'data-fk': 'mu-status', hidden: true });
    setRoot(head, why ? h('div', { class: 'mu-note dim', 'data-fk': 'mu-blocked' }, `${why}。现在只能听已有的歌。`) : null,
        h('div', { class: 'mu-scroll' }, usage, status, scrollKids,
            h('p', { class: 'mu-foot dim' }, '歌词不会自动从网上找：添加歌曲时一起选同名的 .lrc 文件，或在歌曲详情里挂歌词。'),
            h('p', { class: 'mu-foot dim', 'data-fk': 'mu-backup-note' }, '音乐暂时不在整体备份里。')),
        bar, mini);
    if (statusText) setStatus(statusText);   // 添加中途曲库变化会重画页面：状态说明接着显示
    fillQuota(usage);
}

/** 浏览器的存储额度（拿得到才显示；iOS 上的数字只是参考） */
async function fillQuota(el) {
    try {
        const e = await navigator.storage?.estimate?.();
        if (!e?.quota || !el.isConnected) return;
        el.textContent += ` · 浏览器还能放约 ${fmtBytes(Math.max(0, e.quota - (e.usage ?? 0)))}`;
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

// ── 曲库里的操作 ──

async function newList() {
    const name = await askName({ title: '新建歌单', placeholder: '歌单名字', ok: '新建' });
    if (!name) return;
    await errToast(async () => { await MS.createList(name); });
}

async function deleteSelectedSongs() {
    const ids = [...ui.sel];
    if (!ids.length) return;
    const ok = await askConfirm({ title: `删除 ${ids.length} 首歌？`, text: '音频、封面、歌词都会从这个浏览器里删掉，也会从所有歌单里去掉，找不回来。', ok: '删除' });
    if (!ok) return;
    const done = await errToast(async () => { await MS.deleteTracks(ids); return true; });
    if (done) toast(`已删除 ${ids.length} 首`, 'ok');
    endSelect();
}
async function deleteSelectedLists() {
    const ids = [...ui.sel];
    if (!ids.length) return;
    const ok = await askConfirm({ title: `删除 ${ids.length} 个歌单？`, text: '只删歌单本身，里面的歌都还在。', ok: '删除歌单' });
    if (!ok) return;
    await errToast(() => MS.deleteLists(ids));
    endSelect();
}
async function addSelectedToList() {
    const ids = [...ui.sel];
    const pick = await chooseList();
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
        endSelect();
    });
}

// ───────────────────────────── 歌单 ─────────────────────────────

function renderList() {
    const l = MS.getList(ui.listId);
    const why = blockedWhy();
    const tracks = l.ids.map(id => MS.getTrack(id)).filter(Boolean);
    const rows = tracks.map((t, i) => songRow(t, { listId: l.id, canMove: !why, index: i, count: tracks.length }));
    const head = ui.selecting ? selectHead(tracks.map(t => t.id)) : subHead(l.name, () => { ui.screen = 'library'; ui.tab = 'lists'; render(); },
        btn('改名', 'mu-rename', renameCurrentList, { disabled: !!why, title: why ?? '改歌单的名字' }),
        btn('选择', 'mu-select', () => { ui.selecting = true; ui.sel.clear(); render(); }, { disabled: !!why || !tracks.length, title: why ?? '选择要移出歌单的歌' }));
    setRoot(head,
        ui.selecting ? null : h('div', { class: 'mu-list-tools' },
            btn('播放全部', 'mu-play-all', () => { if (tracks.length) { ui.back = 'list'; ui.screen = 'player'; render(); PL.playTrack(tracks[0].id, l.id); } }, { icon: 'mu-play', text: true, disabled: !tracks.length }),
            btn('添加歌曲', 'mu-list-add', addSongsToCurrentList, { icon: 'mu-add', text: true, disabled: !!why, title: why ?? '从曲库里挑歌加进这个歌单' })),
        h('div', { class: 'mu-scroll' },
            tracks.length ? rows : h('div', { class: 'mu-empty', 'data-fk': 'mu-empty' }, h('p', null, '这个歌单还是空的。'), h('p', { class: 'dim' }, '点「添加歌曲」，从曲库里挑。')),
            h('p', { class: 'mu-foot dim' }, '歌单只是一份排好的清单；移出歌单不会删歌。')),
        ui.selecting ? actionBar(btn('移出歌单', 'mu-sel-remove', async () => {
            const ids = [...ui.sel];
            if (!ids.length) return;
            await errToast(() => MS.listRemove(l.id, ids));
            endSelect();
        }, { danger: true, disabled: !ui.sel.size })) : null,
        mini);
}

async function renameCurrentList() {
    const l = MS.getList(ui.listId);
    const name = await askName({ title: '歌单改名', value: l.name });
    if (!name) return;
    await errToast(() => MS.renameList(l.id, name));
}
async function moveInList(id, dir) { await errToast(() => MS.listMove(ui.listId, id, dir)); }

async function addSongsToCurrentList() {
    const l = MS.getList(ui.listId);
    const rest = MS.getIndex().tracks.filter(t => !l.ids.includes(t.id));
    if (!rest.length) { toast(MS.getIndex().tracks.length ? '曲库里的歌都已经在这个歌单里了' : '曲库里还没有歌，先去「歌曲」页添加', ''); return; }
    const ids = await pickSongs(rest);
    if (ids?.length) await errToast(() => MS.listAdd(l.id, ids));
}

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

/** 挑一个歌单（或「新建歌单…」）。返回歌单 id / 'new' / null */
function chooseList() {
    const { overlay, panel, close, result } = openDialog('mu-pick-list-dialog', '加入哪个歌单');
    const lists = MS.getIndex().lists;
    panel.append(h('div', { class: 'bk-body imp-body mu-pick' },
        lists.map(l => h('button', { type: 'button', class: 'mu-pick-row', 'data-fk': 'mu-pick-list', 'data-id': l.id, onclick: () => close(l.id) }, `${l.name}（${l.ids.length}）`)),
        h('button', { type: 'button', class: 'mu-pick-row', 'data-fk': 'mu-pick-new', onclick: () => close('new') }, '新建歌单…')),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'mu-pick-cancel', onclick: () => close(null) }, '取消')));
    document.body.append(overlay);
    return result;
}

/** 从一批歌里勾几首。返回勾选的 id 数组；取消 = null */
function pickSongs(tracks) {
    const { overlay, panel, close, result } = openDialog('mu-pick-songs-dialog', '添加歌曲');
    const chosen = new Set();
    const okBtn = h('button', { type: 'button', class: 'primary', 'data-fk': 'mu-pick-ok', disabled: true, onclick: () => close([...chosen]) }, '添加');
    const sync = () => { okBtn.disabled = !chosen.size; okBtn.textContent = chosen.size ? `添加 ${chosen.size} 首` : '添加'; };
    panel.append(h('div', { class: 'bk-body imp-body mu-pick' }, tracks.map(t => {
        const cb = h('input', { type: 'checkbox', 'data-id': t.id });
        cb.addEventListener('change', () => { if (cb.checked) chosen.add(t.id); else chosen.delete(t.id); sync(); });
        return h('label', { class: 'mu-pick-row mu-pick-song' }, cb, h('span', null, `${t.title}${t.artist ? ` — ${t.artist}` : ''}`));
    })), h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'mu-pick-cancel', onclick: () => close(null) }, '取消'), okBtn));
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
    adding = true;
    render();   // 「添加」按钮在添加期间禁用
    let ok = 0;
    const bad = [];
    try {
        for (const [i, f] of audios.entries()) {
            setStatus(`正在添加 ${i + 1} / ${audios.length}：${f.name}`);
            try { await addOne(f, lrcs.get(baseOf(f.name).trim().toLowerCase())); ok++; } catch (e) { bad.push(`${f.name}：${e?.message ?? e}`); }
        }
    } finally { adding = false; setStatus(''); }
    if (ok) toast(`已添加 ${ok} 首`, 'ok');
    if (bad.length) toast(`${bad.length} 个文件没能添加：${bad.slice(0, 3).join('；')}${bad.length > 3 ? '……' : ''}`, 'error');
    if (shown()) render();
}

async function addOne(file, lrcFile) {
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
    });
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

const LYRIC_KIND_TEXT = ['没有歌词', '纯文本歌词（只显示，不会滚动）', '带时间戳的歌词（播放时会滚动、高亮当前这句）'];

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
    const back = () => { ui.screen = ui.back === 'player' ? 'player' : ui.back === 'list' && MS.getList(ui.listId) ? 'list' : 'library'; render(); };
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
            h('div', { class: 'section-title mu-sec' }, '歌词'),
            h('div', { class: 'mu-info', 'data-fk': 'mu-d-lyric-kind' }, LYRIC_KIND_TEXT[t.lyric]),
            h('p', { class: 'mu-foot dim' }, '歌词不会自动从网上找。可以选本机的 .lrc 文件，或把歌词粘贴进下面的框里再点「保存歌词」。'),
            h('div', { class: 'mu-row-btns' }, btn('选 .lrc 文件', 'mu-d-pick-lrc', () => lrcInput.click(), { disabled: dis })),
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
    const back = () => { ui.screen = ui.back === 'list' && MS.getList(ui.listId) ? 'list' : 'library'; render(); };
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
    const vol = h('input', { type: 'range', class: 'mu-vol', 'data-fk': 'mu-vol', min: 0, max: 100, step: 1, value: Math.round(PL.volume() * 100), 'aria-label': '音量' });
    vol.addEventListener('input', () => PL.setVolume(Number(vol.value) / 100));
    pl.wrap.replaceChildren(
        pl.art, pl.title, pl.artist, pl.ly,
        h('div', { class: 'mu-prog' }, pl.cur, pl.seek, pl.dur),
        h('div', { class: 'mu-ctl' }, pl.mode, iconBtn('mu-prev', '上一首', 'mu-prev', () => PL.prev()), pl.play, iconBtn('mu-next', '下一首', 'mu-next', () => PL.next()), h('span', { class: 'mu-ctl-pad' })),
        h('div', { class: 'mu-volrow' }, icon('mu-vol'), vol));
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
