// 一键备份的「上次的选择」、提醒备份的判断（2026-12-02）。纯函数，不碰 DOM / 存储，Node 里可测（test/backup-remind.test.mjs）。
// 读写 localStorage、算数据指纹、提醒条在 src/ui/backup-remind.js；一键备份的流程在 src/ui/backup.js。契约见 types.js「一键备份、提醒备份」。
//
// 两个 localStorage 键都是「这台设备的偏好」（src/data-inventory.js LOCAL_STORAGE_PREFS）：不进整体备份、恢复时不动、清站点数据就回到默认。
//   smalltalk.backupPrefs  上次【完整备份】时的选择：{v: 1, keys, encrypt, music, books, stickers}。
//                          【绝不记密码】，任何形式都不存（连长度、提示都不存）：encrypt 只记「上次设了密码」这一件事。
//   smalltalk.backupState  上次成功备份的时间和当时的数据指纹：{v: 1, at?, sig?, firstAt?, snoozeUntil?}（毫秒时间戳）。

export const PREFS_KEY = 'smalltalk.backupPrefs';
export const STATE_KEY = 'smalltalk.backupState';

/** 距上次备份超过这么多天才提醒（用户说天数不用可配置，写成常量） */
export const REMIND_DAYS = 7;
/** 「过几天再说」之后这么多天内不再提醒 */
export const SNOOZE_DAYS = 3;
export const DAY_MS = 24 * 60 * 60 * 1000;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const time = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/**
 * 第一次用一键备份（还没有记录）时用的选择：不带 key、不带音乐和书、带图片表情、不设密码。
 * 这样一定能「点一下就下载」，带 key / 音乐 / 书要用完整备份（提示里会说）。
 */
export const DEFAULT_QUICK_PREFS = Object.freeze({ keys: false, encrypt: false, music: false, books: false, stickers: true });

/**
 * localStorage 里读出来的字符串 → 选择；没有 / 坏了（不是 JSON、不是对象、版本不对）→ null（= 没有记录，用默认）。
 * 单个字段缺失或类型不对：用默认值补（不因为一个字段坏了就丢掉整条记录）。只认这五个字段，别的一律不要——
 * 万一以后有人往里写了别的（比如密码），读的时候也会被扔掉，不会被用到。
 * @param {string|null|undefined} raw
 * @returns {{keys: boolean, encrypt: boolean, music: boolean, books: boolean, stickers: boolean}|null}
 */
export function parsePrefs(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    let o;
    try { o = JSON.parse(raw); } catch { return null; }
    if (!isObj(o) || o.v !== 1) return null;
    const d = DEFAULT_QUICK_PREFS;
    return { keys: bool(o.keys, d.keys), encrypt: bool(o.encrypt, d.encrypt), music: bool(o.music, d.music), books: bool(o.books, d.books), stickers: bool(o.stickers, d.stickers) };
}

/** 选择 → 存进 localStorage 的字符串（只有这五个布尔值 + 版本号） */
export function serializePrefs(p) {
    const d = DEFAULT_QUICK_PREFS;
    return JSON.stringify({ v: 1, keys: bool(p?.keys, d.keys), encrypt: bool(p?.encrypt, d.encrypt), music: bool(p?.music, d.music), books: bool(p?.books, d.books), stickers: bool(p?.stickers, d.stickers) });
}

/**
 * 完整备份成功后要记下的选择。对话框里没出现的那一项（没有 key / 没有音乐 / 没有书 / 没有表情图时不显示那个勾）沿用上一次的记录，
 * 没有上一次就用默认——这样「这次恰好没有音乐」不会把「上次说要带音乐」冲掉。
 * keys：这个文件里真的带了 key 才算 true（没有 key 时勾没出现：沿用上一次）。
 * @param {{keys?: boolean, encrypt: boolean, music?: boolean, books?: boolean, stickers?: boolean}} shown  出现过的勾的值（没出现的不给 / undefined）
 * @param {ReturnType<typeof parsePrefs>} prev
 */
export function prefsAfterFull(shown, prev) {
    const base = prev ?? DEFAULT_QUICK_PREFS;
    const pick = k => (typeof shown?.[k] === 'boolean' ? shown[k] : base[k]);
    return { keys: pick('keys'), encrypt: !!shown?.encrypt, music: pick('music'), books: pick('books'), stickers: pick('stickers') };
}

/**
 * 一键备份这次怎么做。
 * @param {ReturnType<typeof parsePrefs>} prefs   null = 第一次（用默认）
 * @param {{hasKeys: boolean, tracks: number, books: number, stickers: number}} have   这次备份里实际有什么
 * @returns {{withKeys: boolean, password: boolean, withMusic: boolean, withBooks: boolean, withStickers: boolean, first: boolean}}
 *          withKeys：带 key（一定要密码）；password：要弹密码框（带 key，或上次设过密码）；first：没有记录，用的是默认
 */
export function quickPlan(prefs, have) {
    const p = prefs ?? DEFAULT_QUICK_PREFS;
    const withKeys = !!(p.keys && have.hasKeys);
    return {
        withKeys,
        password: withKeys || p.encrypt,
        withMusic: !!(p.music && have.tracks > 0),
        withBooks: !!(p.books && have.books > 0),
        withStickers: p.stickers,
        first: !prefs,
    };
}

/** 读入「上次备份」的状态：坏了 = 空对象（当作从没备份过；不抛） */
export function parseState(raw) {
    if (typeof raw !== 'string' || !raw) return {};
    let o;
    try { o = JSON.parse(raw); } catch { return {}; }
    if (!isObj(o) || o.v !== 1) return {};
    const out = {};
    for (const k of ['at', 'firstAt', 'snoozeUntil']) { const t = time(o[k]); if (t) out[k] = t; }
    if (typeof o.sig === 'string' && o.sig.length <= 200) out.sig = o.sig;
    return out;
}

/** 状态 → 存进 localStorage 的字符串（只留认识的字段，过一遍 parseState 的清洗） */
export const serializeState = s => JSON.stringify({ v: 1, ...parseState(JSON.stringify({ ...s, v: 1 })) });

/**
 * 要不要出提醒条。纯函数：「现在」由调用方传进来（测试里可以随便给）。
 * 条件（全部满足才提醒）：
 *   · 有内容（至少一张卡或一个存档）；
 *   · 浏览器没有答应长期保留本站数据（persisted !== true；不支持 / 被拒 / 查不到都照常提醒）；
 *   · 不在「过几天再说」的期限内；
 *   · 距上次成功备份超过 REMIND_DAYS 天；从没备份过 → 从「第一次看到有内容」那天（firstAt）算起；firstAt 还没记 → 这次先不提醒（调用方记下 firstAt）；
 *   · 这期间数据有变化：备份过的，现在的数据指纹和备份时记下的不一样；从没备份过的，有内容就算有变化。
 * @param {{state: ReturnType<typeof parseState>, now: number, hasContent: boolean, sig: string, persisted: any}} o
 * @returns {{show: boolean, days?: number, why: string}}   why 只给测试 / 控制台看
 */
export function shouldRemind({ state, now, hasContent, sig, persisted }) {
    if (!hasContent) return { show: false, why: 'empty' };
    if (persisted === true) return { show: false, why: 'persisted' };
    if (state.snoozeUntil && now < state.snoozeUntil) return { show: false, why: 'snoozed' };
    const since = state.at ?? state.firstAt;
    if (!since) return { show: false, why: 'first-sight' };
    const days = Math.floor((now - since) / DAY_MS);
    if (days < REMIND_DAYS) return { show: false, why: 'recent' };
    if (state.at && state.sig && state.sig === sig) return { show: false, why: 'unchanged' };
    return { show: true, days, why: state.at ? 'stale' : 'never' };
}

/**
 * 字符串的 32 位 FNV-1a 摘要（十六进制）。数据指纹用：只要求「内容变了，摘要几乎一定变」，不需要抗碰撞，
 * 而且要同步、快（启动时几 MB 的全局记录算一遍也就十几毫秒），所以不用 crypto.subtle。
 */
export function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * 数据指纹：把「能代表内容变没变」的几样东西拼起来求摘要。调用方（ui/backup-remind.js dataFingerprint）负责读存储、给出这些部件。
 * 部件是有序的 [名字, 字符串] 列表；同样的部件得到同样的指纹。前缀 'v1:' 是算法版本：以后改了部件，旧记录自然对不上（最多多提醒一次）。
 * @param {Array<[string, string]>} parts
 */
export function fingerprintOf(parts) {
    // 每个部件先各自摘要（带上长度，碰撞更难），再对「名字=长度:摘要」的清单整体摘要一次
    const list = parts.map(([name, text]) => `${name}=${text.length}:${fnv1a(text)}`).join('|');
    return `v1:${fnv1a(list)}:${parts.length}`;
}
