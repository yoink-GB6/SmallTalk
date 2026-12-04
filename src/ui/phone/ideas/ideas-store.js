// Ideas 在本机存的两个小东西（都在 localStorage，不进备份、不进 IndexedDB；见 src/data-inventory.js LOCAL_STORAGE_PREFS）：
//   smalltalk.ideasLiked   这台设备点过赞的条目 id（JSON 数组，最多 2000 个）——用来显示「已赞」、再点 = 取消赞
//   smalltalk.ideasAuthor  上次填的作者名（新建时默认填上）
// 读写都包 try/catch：用不了 localStorage（无痕窗口等）时不记就是了。读入容错在 src/ideas.js normalizeLiked。
import { normalizeLiked, withLiked } from '../../../ideas.js';

const LIKED_KEY = 'smalltalk.ideasLiked';
const AUTHOR_KEY = 'smalltalk.ideasAuthor';

export function loadLiked() {
    try { return new Set(normalizeLiked(JSON.parse(localStorage.getItem(LIKED_KEY) ?? '[]'))); } catch { return new Set(); }
}
/** 记下某条点赞 / 取消赞；返回最新的 Set */
export function saveLiked(id, liked) {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(LIKED_KEY) ?? '[]'); } catch { /* 坏了就当空 */ }
    const next = withLiked(list, id, liked);
    try { localStorage.setItem(LIKED_KEY, JSON.stringify(next)); } catch { /* 记不下就算了 */ }
    return new Set(next);
}
export function loadAuthor() {
    try { const v = localStorage.getItem(AUTHOR_KEY); return typeof v === 'string' ? v.slice(0, 60) : ''; } catch { return ''; }
}
export function saveAuthor(name) {
    try {
        const v = String(name ?? '').trim().slice(0, 60);
        if (v) localStorage.setItem(AUTHOR_KEY, v); else localStorage.removeItem(AUTHOR_KEY);
    } catch { /* 记不下就算了 */ }
}
