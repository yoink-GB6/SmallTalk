// Music 的播放器：一个 <audio> 放在 #phone 的常驻层 .ph-persist 里（phone.js 文件头那条「给音乐留的约定」），
// 所以离开 Music 应用、回桌面、去别的应用、收起手机回 RP，都不会停——#phone 从不销毁，收起只是 display:none，<audio> 在里面照常播放。
//
// 谁用它：music-app.js（曲库 / 播放画面）、now-bar.js（桌面和锁屏上的「正在播放」小条）、以后的聊天（nowPlaying，只读）。
// 状态都在本模块的变量 P 里；界面通过 onPlayerChange 订阅变化，不直接碰 <audio>。
//
// 音频来源：曲库里存的 Blob（music-store.js getAudio），用 URL.createObjectURL 播，切歌 / 删歌 / 停止时 revokeObjectURL。
// 页面刷新后不会自动开始播放（浏览器不允许）；restoreLast 只是把上次的歌和进度准备好（<audio> 载好、停在那个位置），点播放才继续。
// 播放位置每 5 秒、暂停时、页面隐藏时存一次（music-store.js saveState：只写一个很小的键；只读标签页静默不写）。
//
// Media Session：系统的媒体键 / 锁屏控制 / 蓝牙耳机按键。浏览器不支持就整段跳过。

import { toast } from '../../dom.js';
import { currentLine, parseLrc, makeOrder, stepTrack, PLAY_MODES, DEFAULT_LIST_ID } from '../../../music.js';
import { ensureMusicLoaded, getTrack, getIndex, listTrackIds, getSavedState, getAudio, getCover, getLyric, saveState, onMusicChange } from './music-store.js';

const P = {
    audio: null,
    id: null,            // 现在装着的歌（可能在放，可能暂停，可能只是刚刷新后准备好的）
    listId: DEFAULT_LIST_ID,   // 从哪个歌单开始放的：上一首 / 下一首在这个歌单里走
    mode: 'seq',
    order: [],           // 这一轮的播放顺序（id）
    url: '', coverUrl: '',
    lyric: null,         // parseLrc 的结果
    started: false,      // 这次打开页面之后真的放过（桌面小条只在 started 时出现）
    seq: 0,              // 每次载入加一：慢的读盘结果回来时发现已经换歌了就丢掉
    restored: false,
    lastSave: 0, lastPos: 0,
};

const listeners = new Set();
/** 订阅播放器的变化：fn(what)；what = 'track'（换歌 / 停了）| 'state'（播放 / 暂停）| 'time'（进度，约每 250ms 一次）| 'cover' | 'lyric' | 'mode' */
export function onPlayerChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(what) { for (const fn of listeners) { try { fn(what); } catch (e) { console.error(e); } } }

// ── 对外读 ──
export const currentId = () => P.id;
export const currentTrack = () => (P.id ? getTrack(P.id) : null);
export const currentListId = () => P.listId;
export const playMode = () => P.mode;
export const isPlaying = () => !!P.audio && !!P.id && !P.audio.paused && !P.audio.ended;
export const hasStarted = () => P.started && !!P.id;
export const coverUrl = () => P.coverUrl;
export const lyricData = () => P.lyric;
export const position = () => (P.audio ? P.audio.currentTime : 0);
export function duration() {
    const d = P.audio?.duration;
    return Number.isFinite(d) && d > 0 ? d : (currentTrack()?.dur ?? 0);
}
/** 现在唱到第几句（只有带时间戳的歌词才有；没有 / 还没唱到 = -1） */
export const lyricIndex = () => (P.lyric?.timed ? currentLine(P.lyric.lines, position()) : -1);

/**
 * 【给以后的聊天用的只读接口，这次不接进任何提示】正在听什么。
 * 没在放（暂停、放完了、什么都没载）→ null；在放 → {title, artist, lyric?, playing: true}。
 * lyric 是此刻这一句歌词（只有带时间戳的歌词、而且已经唱到某句、那句不是空的才有）；artist 没有时是空字符串。
 */
export function nowPlaying() {
    if (!isPlaying()) return null;
    const t = currentTrack();
    if (!t) return null;
    const out = { title: t.title, artist: t.artist, playing: true };
    const i = lyricIndex();
    const line = i >= 0 ? P.lyric.lines[i].text : '';
    if (line) out.lyric = line;
    return out;
}

// ── 启动 ──

/** phone.js 建好 #phone 后调一次：把 <audio> 放进常驻层，接事件。重复调用无害 */
export function initPlayer(host) {
    if (P.audio || !host) return;
    const a = document.createElement('audio');
    a.preload = 'metadata';
    a.dataset.fk = 'mu-audio';
    host.append(a);
    P.audio = a;
    let lastTick = 0;
    a.addEventListener('timeupdate', () => {
        const now = Date.now();
        if (now - lastTick < 200) return;   // 浏览器大约每 250ms 发一次，别在一次里重复
        lastTick = now;
        emit('time');
        persistPos(false);
        syncPositionState();
    });
    a.addEventListener('play', () => { P.started = true; syncSession(); sessionState(); emit('state'); });
    a.addEventListener('pause', () => { persistPos(true); sessionState(); emit('state'); });
    a.addEventListener('loadedmetadata', () => emit('time'));
    a.addEventListener('seeked', () => emit('time'));
    a.addEventListener('ended', () => advance(true));
    a.addEventListener('error', () => {
        if (!P.id || !a.src) return;
        toast(`「${currentTrack()?.title ?? '这首歌'}」播不出来（文件可能已损坏）`, 'error');
        emit('state');
    });
    // 页面被收起 / 关闭时补存一次进度（IndexedDB 在 pagehide 里不一定写得完，所以平时也每 5 秒存）
    addEventListener('pagehide', () => persistPos(true));
    document.addEventListener('visibilitychange', () => { if (document.hidden) persistPos(true); });
    // 曲库变了：正在放的歌被删了 → 停掉；歌词被改了 → 重读
    onMusicChange(ev => {
        if (P.id && !getTrack(P.id)) stop();
        else if (ev.what === 'lyric' && ev.id === P.id) loadLyric(P.id, P.seq);
    });
    initMediaSession();
}

/**
 * 页面刷新后把上次的歌准备好（只准备，不播放）：载入音频、跳到记着的位置、恢复播放模式和音量。
 * 只做一次；这期间用户已经点了别的歌就不去抢。曲库没读进来会先读。
 */
export async function restoreLast() {
    if (P.restored || !P.audio) return;
    P.restored = true;
    try { await ensureMusicLoaded(); } catch { P.restored = false; return; }
    const st = getSavedState();
    if (st.mode) { P.mode = st.mode; P.audio.loop = P.mode === 'one'; }
    if (P.id || !st.trackId || !getTrack(st.trackId)) return;
    // 记着的歌单还在就用它；不在了（删了 / 旧版本存的 'all'）= 第一个含这首歌的歌单，再不行就默认歌单
    P.listId = st.listId && getIndex().lists.some(l => l.id === st.listId) ? st.listId : (getIndex().lists.find(l => l.ids.includes(st.trackId))?.id ?? DEFAULT_LIST_ID);
    P.order = makeOrder(listTrackIds(P.listId), P.mode, st.trackId);
    await load(st.trackId, st.pos ?? 0, false);
}

// ── 载入 / 播放 ──

function revoke(url) { if (url) { try { URL.revokeObjectURL(url); } catch { /* 忽略 */ } } }

async function load(id, pos, autoplay) {
    const mine = ++P.seq;
    if (!getTrack(id)) return false;
    let blob = null;
    try { blob = await getAudio(id); } catch (e) { console.warn('音频读不出来', e); }
    if (mine !== P.seq) return false;   // 读盘的时候又选了别的歌
    if (!blob) { toast('这首歌的音频数据不见了，可以删掉重新添加', 'error'); return false; }
    const a = P.audio;
    revoke(P.url);
    P.url = URL.createObjectURL(blob);
    P.id = id;
    P.lyric = null;
    revoke(P.coverUrl); P.coverUrl = '';
    a.src = P.url;
    P.lastPos = pos;
    if (pos > 0) a.addEventListener('loadedmetadata', () => { try { a.currentTime = Math.min(pos, a.duration || pos); } catch { /* 忽略 */ } }, { once: true });
    emit('track');
    syncSession();
    loadLyric(id, mine);
    loadCover(id, mine);
    if (autoplay) await play();
    return true;
}

async function loadLyric(id, mine) {
    let text = '';
    try { text = await getLyric(id); } catch { /* 当没有 */ }
    if (mine !== P.seq || id !== P.id) return;
    P.lyric = text ? parseLrc(text) : null;
    emit('lyric');
}
async function loadCover(id, mine) {
    if (!getTrack(id)?.cover) return;
    let blob = null;
    try { blob = await getCover(id); } catch { /* 当没有 */ }
    if (mine !== P.seq || id !== P.id || !blob) return;
    revoke(P.coverUrl);
    P.coverUrl = URL.createObjectURL(blob);
    syncSession();
    emit('cover');
}

/** 播放（不抛错：浏览器不让自动播放时安静地停着，等用户点） */
export async function play() {
    if (!P.audio || !P.id) return;
    try { await P.audio.play(); } catch (e) { if (e?.name !== 'AbortError') emit('state'); }
}
export function pause() { P.audio?.pause(); }
export function toggle() { if (isPlaying()) pause(); else play(); }

/** 从某个歌单里开始放一首歌 */
export async function playTrack(id, listId = DEFAULT_LIST_ID, { keepIfCurrent = false } = {}) {
    // 点的就是当前这首：不重播、不动播放状态和进度；只在它所在的列表和当前队列不同时把队列换成这个列表（当前位置对到这首）
    if (keepIfCurrent && P.id === id) {
        if (P.listId !== listId) {
            P.listId = listId;
            P.order = makeOrder(listTrackIds(listId), P.mode, id);
            persistPos(true);
            emit('track');   // 让「来自哪个歌单」之类跟着刷新；换的只是队列，音频没动
        }
        return true;
    }
    P.listId = listId;
    P.order = makeOrder(listTrackIds(listId), P.mode, id);
    return load(id, 0, true);
}

/** 顺序要跟着歌单现在的内容走（有歌被删 / 加进来）：非随机直接重排；随机保持这一轮的洗牌，只去掉没了的、把新的接在后面 */
function syncOrder() {
    const ids = listTrackIds(P.listId);
    if (P.mode !== 'shuffle') { P.order = ids; return; }
    const has = new Set(ids);
    P.order = P.order.filter(i => has.has(i));
    for (const i of ids) if (!P.order.includes(i)) P.order.push(i);
}

/** auto = 这首自然放完了；false = 用户按了下一首 */
function advance(auto) {
    if (!P.id) return;
    syncOrder();
    const wasLast = P.order.at(-1) === P.id;
    const next = stepTrack(P.order, P.id, 1, { mode: P.mode, auto });
    if (next == null) { emit('state'); return; }       // 顺序模式放到最后：停
    if (P.mode === 'shuffle' && wasLast) P.order = makeOrder(listTrackIds(P.listId), 'shuffle', next);   // 随机一轮放完：重新洗牌
    if (next === P.id) { P.audio.currentTime = 0; play(); return; }
    load(next, 0, true);
}
export const next = () => advance(false);

/** 上一首：放了 3 秒以上先回到开头（和常见播放器一样），否则上一首 */
export function prev() {
    if (!P.id) return;
    if (position() > 3) { seek(0); return; }
    syncOrder();
    const to = stepTrack(P.order, P.id, -1, { mode: P.mode, auto: false });
    if (to && to !== P.id) load(to, 0, true); else seek(0);
}

export function seek(sec) {
    if (!P.audio || !P.id) return;
    const d = duration();
    P.audio.currentTime = Math.max(0, d ? Math.min(sec, d) : sec);
    emit('time');
    persistPos(true);
}

export function setMode(mode) {
    if (!PLAY_MODES.includes(mode) || !P.audio) return;
    P.mode = mode;
    P.audio.loop = mode === 'one';        // 单曲循环交给 <audio> 自己，不会触发 ended
    P.order = makeOrder(listTrackIds(P.listId), mode, P.id);
    saveState({ mode });
    emit('mode');
}
export function cycleMode() { setMode(PLAY_MODES[(PLAY_MODES.indexOf(P.mode) + 1) % PLAY_MODES.length]); }

/** 停掉并清空（正在放的歌被删时用） */
function stop() {
    const a = P.audio;
    P.seq++;
    a.pause();
    a.removeAttribute('src');
    a.load();
    revoke(P.url); revoke(P.coverUrl);
    P.url = ''; P.coverUrl = ''; P.id = null; P.lyric = null; P.started = false;
    if ('mediaSession' in navigator) { try { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; } catch { /* 忽略 */ } }
    emit('track');
}

// ── 记进度 ──

function persistPos(force) {
    if (!P.id || !P.audio) return;
    const now = Date.now();
    if (!force && now - P.lastSave < 5000) return;
    P.lastSave = now;
    saveState({ trackId: P.id, listId: P.listId, pos: P.audio.currentTime, mode: P.mode });
}

// ── Media Session ──

function initMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* 这个动作不支持 */ } };
    on('play', () => play());
    on('pause', () => pause());
    on('previoustrack', () => prev());
    on('nexttrack', () => next());
    on('seekto', d => { if (d && Number.isFinite(d.seekTime)) seek(d.seekTime); });
}
/** 告诉系统现在是播放还是暂停（锁屏控制上显示的图标）。事件触发时 paused 已经是新值，所以直接读它 */
function sessionState() {
    if (!('mediaSession' in navigator) || !P.id) return;
    try { navigator.mediaSession.playbackState = P.audio.paused ? 'paused' : 'playing'; } catch { /* 忽略 */ }
}
function syncSession() {
    if (!('mediaSession' in navigator) || !P.id) return;
    const t = currentTrack();
    if (!t) return;
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: t.title, artist: t.artist, album: t.album,
            artwork: P.coverUrl ? [{ src: P.coverUrl, sizes: '512x512', type: 'image/jpeg' }] : [],
        });
    } catch { /* 不支持的字段 / 版本：跳过 */ }
}
function syncPositionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const d = P.audio?.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(P.audio.currentTime, d), playbackRate: P.audio.playbackRate || 1 }); } catch { /* 忽略 */ }
}
