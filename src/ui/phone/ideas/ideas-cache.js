// Ideas 公开条目的本机缓存的读写（IndexedDB 全局键 ideasCache；形状和为什么见 src/ideas-sync.js 文件头）。
// 缓存是可以重新拉的副本：不进整体备份、不进任何导出；「清空所有数据」会跟着删（resetAll 删全部键）。
// 读：随时能读（只读标签页也一样）。写：和手机别的数据同一套闸门（phone-store.js phoneWriteBlocked：只读标签页 / 正在恢复备份时不写），
// 所以只读页面照样能看、能拉，只是不落盘；写失败（被顶掉写入权、磁盘满……）一律吞掉——缓存丢了无非多拉一次。
import { store } from '../../../store.js';
import { normalizeCache, buildCacheRecord, CACHE_KEY } from '../../../ideas-sync.js';
import { mineBlocked } from './ideas-mine.js';

/** 读缓存 → {items, fullAt} | null（没有 / 坏了 / 版本不对 = null，页面照常打开） */
export async function loadCache() {
    try { return normalizeCache(await store.get(CACHE_KEY)); } catch { return null; }
}

let writing = Promise.resolve();
/** 写缓存（排队一个一个写，后写的盖前面的）；被拒 / 失败返回 false，不抛 */
export function saveCache(items, fullAt) {
    if (mineBlocked()) return Promise.resolve(false);
    const rec = buildCacheRecord(items, fullAt);
    writing = writing.then(async () => {
        if (mineBlocked()) return false;
        try { await store.set(CACHE_KEY, rec); return true; } catch { return false; }
    });
    return writing;
}
