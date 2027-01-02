// 手机聊天预设库（2026-12-05）的纯逻辑：单独导出 / 导入的文件格式、导入时的去重和起名、新建 / 复制 / 改名的起名。
// 不碰 DOM / IndexedDB，Node 里可测（test/phone-presets.test.mjs）。读写在 ui/phone/phone-store.js，契约在 docs/NOTES.md「手机：聊天预设库」。
//
// 存储形状（都在 'phone' 记录上，phone-data.js 规范化）：
//   presets:          聊天预设的数组（'default' 是内置那套改过之后存下来的样子；没改过就不在数组里，用内置常量）
//   defaultPresetId:  私聊默认用哪一套（不写 = 'default'；2026-12-30 以前是私聊群聊共用的「全局默认」）
//   groupDefaultPresetId: 群聊默认用哪一套（不写 = 跟私聊默认；明确选过就写，哪怕是 'default' 或正好等于私聊默认）
//   会话上的 presetId: 这个会话单独选的那套（不写 = 跟这一种会话的默认）
//
// 文件格式（一次一套）：{type: 'smalltalk-phone-preset', version: 2, name, preset: {blocks, maxBubbles, history, contextTokens, timeHint, params}}
//   （version 1 = 2026-12-08 以前：preset 里是 system / traits / format 三格文字；仍能导入，规范化时迁移成条目）
//   只有正文字段（PRESET_BODY_KEYS）：条目、数字、一个开关、采样参数。手机聊天预设本来就没有 key / 连接信息；导入时也只挑这几个键，别的一律丢掉。
//   另外认另一个手机聊天应用导出的聊天预设（phone-preset-import.js）。和 RP 预设（酒馆格式）不互通：别的文件一律拒收。

import { normalizeChatPreset, PRESET_BODY_KEYS, PRESET_LEGACY_TEXT_KEYS, DEFAULT_PRESET_ID, DEFAULT_PRESET_NAME } from './phone-data.js';
import { chatPresetSig } from './phone-backup.js';
import { isGroupChat, isAlterChat } from './phone-kind.js';
import { makeUniqueNamer } from './migrate.js';
import { isNuojijiPreset, parseNuojijiPreset } from './phone-preset-import.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export const PHONE_PRESET_FILE_TYPE = 'smalltalk-phone-preset';
/** 2：preset 里是条目 blocks（2026-12-08）；1：旧的三格文字 system / traits / format（仍能导入，走同一个迁移） */
export const PHONE_PRESET_FILE_VERSION = 2;
const READABLE_VERSIONS = Object.freeze([1, 2]);
export const PRESET_NAME_MAX = 40;

/**
 * 只挑正文字段（不改输入）。导出、导入、复制都只经这里拿正文。
 * 旧形状的三格文字（PRESET_LEGACY_TEXT_KEYS）也挑出来：旧文件 / 旧调用交来的是它们，交给 normalizeChatPreset 迁移成条目；规范化过的预设上没有它们，所以导出不会带
 */
export function presetBody(p) {
    const out = {};
    if (!isObj(p)) return out;
    for (const k of [...PRESET_BODY_KEYS, ...PRESET_LEGACY_TEXT_KEYS]) if (k in p) out[k] = structuredClone(p[k]);
    return out;
}

/** 预设名：压成一行、去首尾空白、最长 PRESET_NAME_MAX 字（按码点）；空 = '' */
export function cleanPresetName(v) {
    if (typeof v !== 'string') return '';
    return Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, PRESET_NAME_MAX).join('').trim();
}

/** 导出文件的对象（一套预设）。p = 规范化过的预设 */
export function presetFile(p) {
    const n = normalizeChatPreset(p);
    return { type: PHONE_PRESET_FILE_TYPE, version: PHONE_PRESET_FILE_VERSION, name: n?.name ?? DEFAULT_PRESET_NAME, preset: presetBody(n) };
}

/** 下载用的文件名：「手机聊天预设-名字.json」（名字里文件系统不认的字符换成 -） */
export const presetFileName = name => `手机聊天预设-${String(name ?? '').replace(/[\\/:*?"<>|\r\n]+/g, '-').trim() || '未命名'}.json`;

const NOT_OURS = '这不是 Juttu 的手机聊天预设文件，也不是能认的别的应用的聊天预设（酒馆预设 / RP 预设请到右侧面板的「预设」页导入）';
const TAVERN = '这不是 Juttu 的手机聊天预设文件：它是酒馆 / RP 的预设，手机聊天不认（请到右侧面板的「预设」页导入）';

/** 规范化过的预设里有几条文字条目、开着几条（导入完的提示用） */
export function blockStats(p) {
    const texts = (p?.blocks ?? []).filter(b => !b.marker);
    return { count: texts.length, enabled: texts.filter(b => b.enabled).length };
}

/**
 * 读一个手机聊天预设文件。认两种：
 *   自家的 {type: PHONE_PRESET_FILE_TYPE, version: 1 | 2, preset: {…}}（version 1 是旧的三格文字，规范化时迁移成条目）；
 *   另一个手机聊天应用导出的聊天预设（顶层 __nuojijiChatPreset: true，phone-preset-import.js）。
 * 别的（酒馆预设、RP 预设、表情包文件、坏 JSON）一律拒收。
 * 成功 = {ok: true, name, preset: 规范化过的正文（id 先空着）, notes: 给人看的几句补充（可能是空数组）, count, enabled}；失败 = {ok: false, error: 给人看的一句}。
 */
export const PRESET_FILE_MAX_BYTES = 1024 * 1024;
export function parsePresetFile(text) {
    // 大小上限：一套手机预设只有些文字，正常远小于 1 MB；超了多半是选错了文件
    if (typeof text !== 'string' || new Blob([text]).size > PRESET_FILE_MAX_BYTES) return { ok: false, error: '文件太大了（手机聊天预设文件不会超过 1 MB），没有导入' };
    let d;
    try { d = JSON.parse(text); } catch { return { ok: false, error: '这个文件不是 JSON' }; }
    let name, raw, notes = [];
    if (isNuojijiPreset(d)) {
        const r = parseNuojijiPreset(d);
        if (!r.ok) return r;
        ({ name, preset: raw, notes } = r);
    } else {
        if (isObj(d) && Array.isArray(d.prompts) && (Array.isArray(d.prompt_order) || 'temperature' in d)) return { ok: false, error: TAVERN };
        if (!isObj(d) || d.type !== PHONE_PRESET_FILE_TYPE || !isObj(d.preset)) return { ok: false, error: NOT_OURS };
        if (!READABLE_VERSIONS.includes(d.version)) return { ok: false, error: '手机聊天预设文件的版本不认识（可能是更新的版本导出的）' };
        name = d.name; raw = d.preset;
    }
    const n = normalizeChatPreset({ ...presetBody(raw), id: 'import' });
    const body = presetBody(n);
    return { ok: true, name: cleanPresetName(name) || '导入的聊天预设', preset: body, notes, ...blockStats(n) };
}

/**
 * 导入时怎么并进库（纯函数）：同名的——内容完全相同就跳过（dup），不同就自动换一个不撞的名字（加「 (2)」）；不同名的直接加。
 * @param {Object[]} library   现在的库（presetLibrary 的结果，含 'default'）
 * @param {{name: string, preset: Object}} incoming   parsePresetFile 的结果
 * @param {(p: Object) => string|null} [sigOf]   怎么算「内容」（书评预设传 phone-backup.js bookPresetSig）
 * @returns {{dup: true, existing: Object} | {dup: false, name: string, renamed: boolean}}
 */
export function planPresetImport(library, incoming, sigOf = chatPresetSig) {
    const same = library.find(p => p.name === incoming.name);
    if (same && sigOf({ ...incoming.preset, id: 'x' }) === sigOf(same)) return { dup: true, existing: same };
    const name = makeUniqueNamer(library.map(p => p.name))(incoming.name);
    return { dup: false, name, renamed: name !== incoming.name };
}

/** 新建 / 复制时起名：想要的名字撞了加「 (2)」 */
export const uniquePresetName = (library, want, exceptId = null) =>
    makeUniqueNamer(library.filter(p => p.id !== exceptId).map(p => p.name))(cleanPresetName(want) || '新的聊天预设');

/**
 * 哪些会话「在用」某一套（删除前的确认框说「有 N 个会话在用」）：会话目录里每一项按解析链算出实际用的那套。
 * @param {Record<string, {presetId?: string, group?: true}>} indexSessions   会话目录 sessions
 * @param {(presetId: string|undefined, group: boolean) => string} effective   phone-data.js effectivePresetId 绑好记录
 */
export function sessionsUsing(indexSessions, id, effective) {
    return Object.entries(indexSessions ?? {}).filter(([, e]) => !isAlterChat(e) && effective(e?.presetId, isGroupChat(e)) === id).map(([sid]) => sid);
}

/**
 * 删一套预设要写什么（纯函数；phone-store.js deleteChatPreset 在一个事务里照它写，全成或全不成）：
 * 从库里去掉；它是私聊默认 → 改回 'default'（删掉字段）；它是群聊默认 → 删掉字段（跟私聊默认）；会话上 presetId 指着它的 → 清掉（跟默认）。'default' 不能删（抛错）。
 * @param {Object} record     规范化过的 PhoneRecord
 * @param {(Object|null)[]} sessions   要看的会话（规范化过；不在了 = null）
 * @returns {{record: Object, sessions: Object[]}|null}   null = 库里本来就没有这一套，什么都不写
 */
export function deletePresetPlan(record, sessions, id) {
    if (id === DEFAULT_PRESET_ID) throw new Error('默认聊天预设不能删（可以恢复出厂）');
    const list = (record?.presets ?? []).filter(p => p.id !== id);
    if (list.length === (record?.presets ?? []).length) return null;
    const next = { ...record };
    if (list.length) next.presets = list; else delete next.presets;
    if (next.defaultPresetId === id) delete next.defaultPresetId;
    if (next.groupDefaultPresetId === id) delete next.groupDefaultPresetId;
    if (next.lastPresetId === id) delete next.lastPresetId;
    const changed = (sessions ?? []).filter(s => s && s.presetId === id).map(s => { const n = { ...s }; delete n.presetId; return n; });
    return { record: next, sessions: changed };
}

/**
 * 「设为私聊默认」「设为群聊默认」要写什么（纯函数；phone-store.js setGlobalPreset 照它写）：只改那一个默认 id。
 *   私聊（group 假）：写 defaultPresetId（'default' = 删掉字段）；群聊默认的字段不碰——设过的不变，没设过的群聊继续跟着私聊默认走。
 *   群聊（group 真）：写 groupDefaultPresetId，【一律照写】，包括 'default' 和正好等于私聊默认的（用户明确选过，私聊默认以后换了群聊不跟着变）。
 * 单独选过预设的会话（presetId）一概不动——没单独选过的会话自然跟着新默认走；某会话的 presetId 恰好等于新默认也保持原样。
 * 这一套不在库里（又不是 'default'）= 抛错。什么都不用改 = null。
 * @returns {{record: Object, sessions: Object[]}|null}   sessions 永远是空数组（保留形状，updateRecordAndSessions 用）
 */
export function globalPresetPlan(record, id, group = false) {
    if (id !== DEFAULT_PRESET_ID && !(record?.presets ?? []).some(p => p.id === id)) throw new Error('这套预设已经不在了');
    if (group) return record?.groupDefaultPresetId === id ? null : { record: { ...record, groupDefaultPresetId: id }, sessions: [] };
    const next = { ...record };
    if (id === DEFAULT_PRESET_ID) delete next.defaultPresetId; else next.defaultPresetId = id;
    if ((record?.defaultPresetId ?? null) === (next.defaultPresetId ?? null)) return null;
    return { record: next, sessions: [] };
}

export { DEFAULT_PRESET_ID };
