// Music 的数据层：曲库索引、歌单、歌词、封面、上次播放的位置；音频本体按需读。契约见 types.js 末尾「音乐」一节。
//
// ── 存什么、存在哪（都是 IndexedDB 里的键；没用过 Music 的人一个都没有）──
//   musicindex      曲库索引 {version, tracks: [{id, title, artist, album, dur, bytes, type, cover, lyric, addedAt}], lists: [{id, name, ids}]}（小，几百首也就几十 KB）。
//                   歌曲不独立于歌单存在：内置默认歌单 DEFAULT_LIST_ID（名字固定、不能删、不能改名），每首歌至少在一个歌单里（music.js normalizeMusicIndex 读入时整理）
//   musicstate      上次播放到哪 {trackId, listId, pos, mode}（很小；播放中每隔几秒写一次，所以单独一个键，不去重写整个索引）
//   music:<id>      音频本体（Blob；一首一个键）
//   musicart:<id>   封面（缩到 512 以内的 JPEG Blob；没有封面就没这个键）
//   musiclrc:<id>   歌词原文（字符串；没有歌词就没这个键）
// 原则：播放、切歌、改歌单、改名只写小记录（索引 / 状态），绝不重写音频。
//
// ── 写入 ──
//   全部走 ui/state.js 的 patchPhone（和手机聊天同一条写入链、同样的拒绝条件：只读标签页、停止保存之后、正在恢复备份；
//   被拒 = 抛带原因的 Error，界面 toast 出来）。一首歌的「索引 + 音频 + 封面 + 歌词」在【同一个事务】里写：
//   配额满时事务整个作废，不会出现「索引里有、音频没写进去」的半截数据。
//   读到的索引是事务里读出来的最新值（不是内存里那份），所以两个标签页各写各的也不会互相覆盖对方的曲目。
// 内存缓存只在写成功之后才换成新值（写失败时页面和存储一致）。
//
// 整体备份（2026-11-30）：带音乐时备份是 zip，音频原样放在 music/ 文件夹里（ui/media-backup.js、src/media-backup.js）；
// 恢复时一首一个事务并进来（不经过这里的 mutate，但同样走 patchPhone、同样「索引 + 音频 + 封面 + 歌词」一个事务），之后调 reloadMusicFromStore。
// 「清空所有数据」是删库里的全部键，音乐也在其中。
// UI 模块之间有故意保留的循环依赖：顶层只放声明，不调用兄弟模块的函数。

import { store } from '../../../store.js';
import { uid } from '../../dom.js';
import { patchPhone } from '../../state.js';
import { phoneWriteBlocked } from '../phone-store.js';
import { normalizeMusicIndex, normalizeMusicState, lyricKind, LYRIC_MAX_CHARS, DEFAULT_LIST_ID } from '../../../music.js';

export { DEFAULT_LIST_ID };

export const INDEX_KEY = 'musicindex';
export const STATE_KEY = 'musicstate';
export const audioKey = id => `music:${id}`;
export const artKey = id => `musicart:${id}`;
export const lrcKey = id => `musiclrc:${id}`;

const mem = { loaded: false, index: normalizeMusicIndex(null), state: {} };
const listeners = new Set();

/**
 * 登记曲库变化的回调：fn({what, id?})。what = 'load'（第一次读完）| 'index'（曲目 / 歌单变了）| 'lyric'（某首歌的歌词变了，id = 它）。
 * 返回取消订阅的函数。播放状态本身的变化不走这里（见 player.js onPlayerChange）。
 */
export function onMusicChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(what, id) { for (const fn of listeners) { try { fn({ what, id }); } catch (e) { console.error(e); } } }

let loading = null;
/** 第一次用到时把索引和上次播放的状态读进来（只读，不写任何键）。读失败（存储坏了）会 reject，下次再调会重试 */
export function ensureMusicLoaded() {
    if (!loading) {
        loading = (async () => {
            const [idx, st] = await Promise.all([store.get(INDEX_KEY), store.get(STATE_KEY)]);
            mem.index = normalizeMusicIndex(idx);
            mem.state = normalizeMusicState(st);
            // 记着的那首已经不在曲库里（别的标签页删了）：忘掉
            if (mem.state.trackId && !mem.index.tracks.some(t => t.id === mem.state.trackId)) { delete mem.state.trackId; delete mem.state.pos; }
            mem.loaded = true;
            emit('load');
        })().catch(e => { loading = null; throw e; });
    }
    return loading;
}

/**
 * 存储里的曲库被别处改了（恢复整体备份并进了歌，ui/media-backup.js）：重读索引、通知界面。
 * 只读不写；还没读过（没打开过 Music）就什么都不做——第一次打开时自然读到新的。上次播放的状态不动（恢复不碰 musicstate）
 */
export async function reloadMusicFromStore() {
    if (!mem.loaded) return;
    mem.index = normalizeMusicIndex(await store.get(INDEX_KEY));
    emit('index');
}

export const musicLoaded = () => mem.loaded;
export const getIndex = () => mem.index;
export const getTrack = id => mem.index.tracks.find(t => t.id === id) ?? null;
export const getList = id => mem.index.lists.find(l => l.id === id) ?? null;
export const getSavedState = () => mem.state;
/** 一个歌单里的歌 id，按顺序；歌单不存在（删了 / 旧状态里的 'all'）= 默认歌单 */
export function listTrackIds(listId) {
    return [...(getList(listId) ?? getList(DEFAULT_LIST_ID)).ids];
}
/** 现在能不能改（添加 / 删除 / 改歌单 / 挂歌词）：能 = null，否则是给人看的原因 */
export const musicWriteBlocked = () => phoneWriteBlocked();
/** 曲库里音频总字节数（索引里记的） */
export const totalBytes = () => mem.index.tracks.reduce((n, t) => n + t.bytes, 0);

/** 配额满之类的底层错误换成人话；别的（比如「这个标签页是只读的」）原样 */
function humanError(e) {
    if (e?.name === 'QuotaExceededError' || /quota/i.test(String(e?.message ?? ''))) {
        return new Error('浏览器给 SmallTalk 的存储空间不够了，这首歌没有存进去（已经存的歌不受影响）。可以先删掉一些歌，或清理浏览器里别的网站数据。');
    }
    return e instanceof Error ? e : new Error(String(e));
}

/**
 * 一次索引改动：在事务里读最新索引 → mut(索引, 其它键的值) 原地改它、返回要附带的写 / 删 → 一起写。
 * extraKeys：事务里需要一起读的别的键（比如删歌时要看 musicstate）。mut 抛错 = 事务作废、什么都不写。
 */
async function mutate(mut, extraKeys = []) {
    let next = null, nextState;
    try {
        await patchPhone([INDEX_KEY, ...extraKeys], values => {
            const idx = normalizeMusicIndex(values[0]);
            const res = mut(idx, values.slice(1)) ?? [];
            next = idx;
            nextState = res.state;   // mut 可以顺便让内存里的状态也改（删歌时清掉 trackId）
            return [{ set: INDEX_KEY, value: idx }, ...(res.ops ?? res)];
        });
    } catch (e) { throw humanError(e); }
    mem.index = next;
    if (nextState !== undefined) mem.state = nextState;
    emit('index');
}

/**
 * 加一首歌，进 listId 指的歌单（当前正在看的歌单）；没给 / 那个歌单已经不在了 = 默认歌单。
 * @param {{title: string, artist?: string, album?: string, dur: number, blob: Blob, cover?: Blob|null, lyric?: string|null}} t
 * @param {string} [listId]
 * @returns {Promise<string>} 新歌的 id
 */
export async function addTrack(t, listId) {
    const id = uid();
    const lyric = t.lyric && String(t.lyric).trim() ? String(t.lyric).slice(0, LYRIC_MAX_CHARS) : null;
    const entry = {
        id, title: String(t.title || '').trim().slice(0, 200) || '未命名', artist: String(t.artist ?? '').trim().slice(0, 200), album: String(t.album ?? '').trim().slice(0, 200),
        dur: Number.isFinite(t.dur) && t.dur > 0 ? t.dur : 0, bytes: t.blob.size, type: String(t.blob.type ?? '').slice(0, 80),
        cover: !!t.cover, lyric: lyric ? lyricKind(lyric) : 0, addedAt: Date.now(),
    };
    await mutate(idx => {
        idx.tracks.push(entry);
        (idx.lists.find(l => l.id === listId) ?? idx.lists.find(l => l.id === DEFAULT_LIST_ID)).ids.push(id);
        const ops = [{ set: audioKey(id), value: t.blob }];
        if (t.cover) ops.push({ set: artKey(id), value: t.cover });
        if (lyric) ops.push({ set: lrcKey(id), value: lyric });
        return ops;
    });
    return id;
}

/** 改歌名 / 歌手 / 专辑（只改给出的字段；歌名不能空） */
export async function updateTrack(id, patch) {
    await mutate(idx => {
        const t = idx.tracks.find(x => x.id === id);
        if (!t) throw new Error('这首歌已经不在了');
        if (patch.title != null && String(patch.title).trim()) t.title = String(patch.title).trim().slice(0, 200);
        if (patch.artist != null) t.artist = String(patch.artist).trim().slice(0, 200);
        if (patch.album != null) t.album = String(patch.album).trim().slice(0, 200);
        return [];
    });
}

/** 给一首歌挂歌词 / 换歌词；text 空 = 清掉歌词 */
export async function setLyric(id, text) {
    const s = String(text ?? '');
    if (s.length > LYRIC_MAX_CHARS) throw new Error('这段歌词太长了，不像歌词');
    const kind = lyricKind(s);
    await mutate(idx => {
        const t = idx.tracks.find(x => x.id === id);
        if (!t) throw new Error('这首歌已经不在了');
        t.lyric = kind;
        return [kind ? { set: lrcKey(id), value: s } : { del: lrcKey(id) }];
    });
    emit('lyric', id);
}

/** 删歌：索引、所有歌单、音频、封面、歌词在同一个事务里去掉；正好记着的「上次播放」也清掉 */
export async function deleteTracks(ids) {
    const gone = new Set(ids);
    await mutate((idx, [st]) => {
        const before = idx.tracks.length;
        idx.tracks = idx.tracks.filter(t => !gone.has(t.id));
        if (idx.tracks.length === before) throw new Error('这些歌已经不在了');
        for (const l of idx.lists) l.ids = l.ids.filter(i => !gone.has(i));
        const ops = [];
        for (const id of gone) ops.push({ del: audioKey(id) }, { del: artKey(id) }, { del: lrcKey(id) });
        const cur = normalizeMusicState(st);
        let state;
        if (cur.trackId && gone.has(cur.trackId)) {
            delete cur.trackId; delete cur.pos;
            ops.push({ set: STATE_KEY, value: cur });
            state = cur;
        }
        return { ops, state };
    }, [STATE_KEY]);
}

// ── 歌单 ──

/** 新建歌单，返回它的 id。重名也允许（只是名字） */
export async function createList(name) {
    const id = uid();
    await mutate(idx => { idx.lists.push({ id, name: String(name ?? '').trim().slice(0, 60) || '未命名歌单', ids: [] }); return []; });
    return id;
}
export async function renameList(id, name) {
    if (id === DEFAULT_LIST_ID) throw new Error('默认歌单不能改名');
    await mutate(idx => {
        const l = idx.lists.find(x => x.id === id);
        if (!l) throw new Error('这个歌单已经不在了');
        l.name = String(name ?? '').trim().slice(0, 60) || l.name;
        return [];
    });
}
/**
 * 删歌单（默认歌单不能删，传了也忽略）。歌不删：里面的歌如果不在别的歌单里，挪进默认歌单。
 */
export async function deleteLists(ids) {
    const gone = new Set(ids.filter(id => id !== DEFAULT_LIST_ID));
    await mutate(idx => {
        idx.lists = idx.lists.filter(l => !gone.has(l.id));
        rehome(idx);
        return [];
    });
}
/** 不在任何歌单里的歌挪进默认歌单（删歌单 / 移出歌单之后调用；事务里的 idx 已经整理过，默认歌单一定在） */
function rehome(idx) {
    const inSome = new Set(idx.lists.flatMap(l => l.ids));
    const def = idx.lists.find(l => l.id === DEFAULT_LIST_ID);
    for (const t of idx.tracks) if (!inSome.has(t.id)) def.ids.push(t.id);
}
/** 往歌单里加歌（已经在里面的跳过；不在曲库里的忽略），按给的顺序追加到末尾 */
export async function listAdd(listId, ids) {
    await mutate(idx => {
        const l = idx.lists.find(x => x.id === listId);
        if (!l) throw new Error('这个歌单已经不在了');
        const have = new Set(idx.tracks.map(t => t.id));
        for (const id of ids) if (have.has(id) && !l.ids.includes(id)) l.ids.push(id);
        return [];
    });
}
/**
 * 把歌从歌单里移出来。移出后不在任何歌单里的歌挪进默认歌单（不删歌）。
 * 在默认歌单里「移出」没有别的去处 = 真的删除这首歌（deleteTracks：音频、封面、歌词、所有歌单一起去掉）——调用方要先让用户确认。
 */
export async function listRemove(listId, ids) {
    if (listId === DEFAULT_LIST_ID) { await deleteTracks(ids); return; }
    const gone = new Set(ids);
    await mutate(idx => {
        const l = idx.lists.find(x => x.id === listId);
        if (!l) throw new Error('这个歌单已经不在了');
        l.ids = l.ids.filter(i => !gone.has(i));
        rehome(idx);
        return [];
    });
}
/** 在歌单里把一首歌往前（dir = -1）或往后（+1）挪一格；到头了什么都不做 */
export async function listMove(listId, id, dir) {
    await mutate(idx => {
        const l = idx.lists.find(x => x.id === listId);
        if (!l) throw new Error('这个歌单已经不在了');
        const at = l.ids.indexOf(id), to = at + dir;
        if (at < 0 || to < 0 || to >= l.ids.length) return [];
        [l.ids[at], l.ids[to]] = [l.ids[to], l.ids[at]];
        return [];
    });
}

// ── 上次播放的状态：尽力而为，写不了（只读、停止保存、恢复中、出错）就静默不写，内存里照样记着 ──

let warned = false;
export async function saveState(patch) {
    Object.assign(mem.state, patch);
    if (musicWriteBlocked()) return;
    try {
        await patchPhone([STATE_KEY], v => [{ set: STATE_KEY, value: { ...normalizeMusicState(v[0]), ...patch } }]);
    } catch (e) {
        if (!warned) { warned = true; console.warn('音乐的播放位置没存下来', e?.message ?? e); }
    }
}

// ── 读二进制 / 歌词（不缓存，用完交给调用方） ──
export async function getAudio(id) { const v = await store.get(audioKey(id)); return v instanceof Blob ? v : null; }
export async function getCover(id) { const v = await store.get(artKey(id)); return v instanceof Blob ? v : null; }
export async function getLyric(id) { const v = await store.get(lrcKey(id)); return typeof v === 'string' ? v : ''; }
