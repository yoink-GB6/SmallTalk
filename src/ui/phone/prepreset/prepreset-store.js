// Prepreset 的读写（2026-12-30，types.js「补记：Prepreset」）：从三个预设库里取来源、把拼好的草稿存成新的一套。拼装本身在 src/prepreset.js。
// 自己的存储只有一条键 'predraft'：用户点「暂存」才写的那一格草稿。
// UI 模块之间有故意保留的循环依赖：顶层只放声明，不调用兄弟模块的函数。

import { store } from '../../../store.js';
import { presetKey, isPresetRecord } from '../../../migrate.js';
import { presetLibrary, bookPresetLibrary, builtinPreset, builtinBookPreset, DEFAULT_PRESET_ID } from '../../../phone-data.js';
import { state, presets, listPresets, addPresetQuietly, patchPhone, DEFAULT_PRESET } from '../../state.js';
import { phoneMem, ensurePhoneLoaded, phoneWriteGuard, chatPresets, bookPresets, saveChatPreset, saveBookPreset } from '../phone-store.js';
import { BUILTIN_ID, PREDRAFT_KEY, createPreDraft, makePreSource, preDraftBody, preDraftFile, preDraftName, packPreDraft, unpackPreDraft } from '../../../prepreset.js';

/** 新草稿，底子是这一种的出厂默认 */
export const newPreDraft = kind => createPreDraft(kind, { rpDefault: DEFAULT_PRESET });

/**
 * 三个库各有哪些预设：出厂那套永远在第一个；Chat / 读书的默认被用户改过时，改过的那份另列一行（id 'default'）。
 * @returns {Promise<Record<'rp'|'chat'|'book', {kind: string, id: string, name: string, builtin: boolean}[]>>}
 */
export async function listSources() {
    await ensurePhoneLoaded();
    const phone = (kind, stored, library, factory) => {
        const changed = stored.some(p => p.id === DEFAULT_PRESET_ID);
        return [{ kind, id: BUILTIN_ID, name: factory.name + (changed ? '（出厂）' : ''), builtin: true },
            ...library.filter(p => changed || p.id !== DEFAULT_PRESET_ID).map(p => ({ kind, id: p.id, name: p.name, builtin: false }))];
    };
    return {
        rp: [{ kind: 'rp', id: BUILTIN_ID, name: '内置默认预设', builtin: true }, ...listPresets().map(p => ({ kind: 'rp', id: p.id, name: p.name, builtin: false }))],
        chat: phone('chat', chatPresets(), presetLibrary(phoneMem.record), builtinPreset()),
        book: phone('book', bookPresets(), bookPresetLibrary(phoneMem.record), builtinBookPreset()),
    };
}

/** RP 预设的本体。正在用的那套取内存里的（可能还有没落盘的改动），拷一份：用户还能在右侧面板接着改它 */
async function rpBody(id) {
    if (id === presets.activeId && state.preset) return structuredClone(state.preset);
    const rec = await store.get(presetKey(id));
    return isPresetRecord(rec) && rec.id === id ? rec.preset : null;
}

/** 取一套来源（条目 + 采样参数）。不在了 = 抛 Error。返回 PreSource */
export async function loadSource(kind, id) {
    const src = (await listSources())[kind]?.find(s => s.id === id);
    let body = null;
    if (src?.builtin) body = kind === 'rp' ? DEFAULT_PRESET : kind === 'chat' ? builtinPreset() : builtinBookPreset().preset;
    else if (src && kind === 'rp') body = await rpBody(id);
    else if (src) body = kind === 'chat' ? presetLibrary(phoneMem.record).find(p => p.id === id) : bookPresetLibrary(phoneMem.record).find(p => p.id === id)?.preset;
    if (!body) throw new Error('这套预设已经不在了');
    return makePreSource(kind, { ...src, body });
}

/**
 * 存成对应库里【新的一套】：不覆盖已有的，不动当前选中 / 默认。撞名照各库的规矩加「 (2)」。写不了（只读、正在恢复……）= 抛带原因的 Error。
 * 存成了就清空暂存那一格。
 * @returns {Promise<{id: string, name: string}>}   name = 实际用的名字
 */
export async function savePreDraft(draft) {
    phoneWriteGuard();
    await ensurePhoneLoaded();
    const name = preDraftName(draft), body = preDraftBody(draft);
    const p = draft.kind === 'rp' ? await addPresetQuietly(body, name)
        : draft.kind === 'chat' ? await saveChatPreset({ ...body, name }) : await saveBookPreset({ name, preset: body });
    // 新的一套已经在库里了：清暂存没成也不能报「没保存」，不然用户会再存一遍
    await clearStashedPreDraft().catch(e => console.warn('暂存的草稿没清掉', e?.message ?? e));
    // 右侧面板的「预设」页可能正开着：选择器里要多出这一套。用到时才取，手机模块不在顶层导入右侧面板
    if (draft.kind === 'rp') import('../../shell.js').then(m => m.renderInspector()).catch(e => console.warn(e));
    return { id: p.id, name: p.name };
}

/** 暂存：整份草稿存进唯一的一格，覆盖上次的。写不了（只读、正在恢复……）= 抛带原因的 Error */
export async function stashPreDraft(draft) {
    phoneWriteGuard();
    const value = packPreDraft(draft);
    await patchPhone([], () => [{ set: PREDRAFT_KEY, value }]);
}

/** 上次暂存的草稿；没有 / 坏了 / 读不出来 = null */
export async function loadStashedPreDraft() {
    try { return unpackPreDraft(await store.get(PREDRAFT_KEY)); } catch (e) { console.warn('暂存的草稿没读出来', e?.message ?? e); return null; }
}

/** 清空暂存那一格（「丢弃」用；本来就没有 = 什么都不写）。写不了 = 抛带原因的 Error */
export async function clearStashedPreDraft() {
    phoneWriteGuard();
    await patchPhone([PREDRAFT_KEY], ([cur]) => (cur === undefined ? [] : [{ del: PREDRAFT_KEY }]));
}

/** 导出：{file: 对象, fileName}，格式和对应的库自己导出的一样。太大 = 抛 Error。只读时也能导 */
export const exportPreDraft = async draft => preDraftFile(draft);
