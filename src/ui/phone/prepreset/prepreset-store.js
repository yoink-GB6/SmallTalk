// Prepreset 的读写（2026-12-30，types.js「补记：Prepreset」）：从三个预设库里取来源、把拼好的草稿存成新的一套。拼装本身在 src/prepreset.js。
// 自己的存储只有一条键 'predraft'：用户点「暂存」才写的那一格草稿。
// UI 模块之间有故意保留的循环依赖：顶层只放声明，不调用兄弟模块的函数。

import { store } from '../../../store.js';
import { presetKey, isPresetRecord } from '../../../migrate.js';
import { presetLibrary, bookPresetLibrary, builtinPreset, builtinBookPreset, DEFAULT_PRESET_ID } from '../../../phone-data.js';
import { state, presets, listPresets, addPresetQuietly, replacePreset, patchPhone, DEFAULT_PRESET } from '../../state.js';
import { phoneMem, ensurePhoneLoaded, phoneWriteGuard, chatPresets, bookPresets, saveChatPreset, saveBookPreset, deleteBookPreset, importBookPresetText } from '../phone-store.js';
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
    const { src, body } = await readSource(kind, id);
    return makePreSource(kind, { ...src, body });
}

/** 新草稿，底子是库里已有的一套（出厂那套也算）：复制一份，原来那套不动。不在了 = 抛 Error */
export async function copyPreDraft(kind, id) {
    const { src, body } = await readSource(kind, id);
    return createPreDraft(kind, { base: { id: src.id, name: src.name, body } });
}

/** 一套来源的列表项和本体（不拷贝，用的人自己拷） */
async function readSource(kind, id) {
    const src = (await listSources())[kind]?.find(s => s.id === id);
    let body = null;
    if (src?.builtin) body = kind === 'rp' ? DEFAULT_PRESET : kind === 'chat' ? builtinPreset() : builtinBookPreset().preset;
    else if (src && kind === 'rp') body = await rpBody(id);
    else if (src) body = kind === 'chat' ? presetLibrary(phoneMem.record).find(p => p.id === id) : bookPresetLibrary(phoneMem.record).find(p => p.id === id)?.preset;
    if (!body) throw new Error('这套预设已经不在了');
    return { src, body };
}

/**
 * 「替换原本的预设」能换哪一套：草稿的底子在库里的那一行（名字是它现在的）。null = 没有可换的：底子是出厂默认（三个库都不许改写它），或者那套已经不在了。
 * 库里列得出来的（含 Chat / 读书改过的「默认」）在各自的页面都能改，所以都能换。
 */
export async function replaceTarget(draft) {
    if (draft.baseId === BUILTIN_ID) return null;
    return (await listSources())[draft.kind].find(s => s.id === draft.baseId) ?? null;
}

/**
 * 存进对应的库。写不了（只读、正在恢复……）= 抛带原因的 Error。存成了就清空暂存那一格。
 *   平时 = 【新的一套】：不覆盖已有的，不动当前选中 / 默认，撞名照各库的规矩加「 (2)」；
 *   replace = 把底子那套（replaceTarget）的内容整份换成草稿的，id 和名字不变，草稿上的名字不用。
 * @returns {Promise<{id: string, name: string}>}   name = 实际用的名字
 */
export async function savePreDraft(draft, { replace = false } = {}) {
    phoneWriteGuard();
    await ensurePhoneLoaded();
    const name = preDraftName(draft), body = preDraftBody(draft);
    const p = replace ? await replaceBase(draft, body) : draft.kind === 'rp' ? await addPresetQuietly(body, name)
        : draft.kind === 'chat' ? await saveChatPreset({ ...body, name }) : await saveBookPreset({ name, preset: body });
    // 新的一套已经在库里了：清暂存没成也不能报「没保存」，不然用户会再存一遍
    await clearStashedPreDraft().catch(e => console.warn('暂存的草稿没清掉', e?.message ?? e));
    // 右侧面板的「预设」页可能正开着：选择器里要多出这一套。用到时才取，手机模块不在顶层导入右侧面板
    if (draft.kind === 'rp') import('../../shell.js').then(m => m.renderInspector()).catch(e => console.warn(e));
    return { id: p.id, name: p.name };
}

/** 整份换掉底子那套，走各库自己的写入。先查它还在不在：聊天和读书的存入口遇到没有的 id 会当成新建，把删掉的那套又弄出来 */
async function replaceBase(draft, body) {
    const target = await replaceTarget(draft);
    if (!target) throw new Error('原来那套预设已经不在了，没有替换；可以改选「另存为新预设」');
    const { id } = target;
    if (draft.kind === 'rp') return replacePreset(id, body);
    if (draft.kind === 'chat') return (await import('../chat/me-preset.js')).replaceChatPreset(id, body);
    // 原来那套带着的扩展（导入的酒馆预设里的正则等）留着，理由同 state.js replacePreset
    const old = bookPresets().find(p => p.id === id)?.preset.extensions;
    return saveBookPreset({ id, preset: old === undefined ? body : { ...body, extensions: old } });
}

/**
 * 抽屉的「导入预设」：给对应库现成的导入多开一个入口，认格式、清洗、重名、上限都是那个库自己的函数，提示也是那个库的原话。
 * 只往库里加，不改任何「当前选中 / 默认」（所以 RP 不走 importFiles：它会切过去），草稿不动。一个文件失败不影响别的。
 * 写不了（只读、正在恢复……）= 抛带原因的 Error。
 * @param {'rp'|'chat'|'book'} kind
 * @param {File[]} files
 * @returns {Promise<{ok: boolean, id: string|null, text: string}[]>}   id = 来源列表里的那一套（跳过的重复 = 已有的那套）
 */
export async function importPresetFiles(kind, files) {
    phoneWriteGuard();
    await ensurePhoneLoaded();
    const one = await importer(kind);
    const out = [];
    for (const file of files) {
        try {
            const { id, text } = await one(file);
            out.push({ ok: true, id, text });
        } catch (e) {
            console.warn('预设没导入', e?.message ?? e);
            out.push({ ok: false, id: null, text: `导入「${file.name}」失败：${e?.message ?? e}` });
        }
    }
    // 来源列表里「没改过的默认」不单列，只有出厂那一行
    if (kind !== 'rp') {
        const listed = (await listSources())[kind];
        for (const r of out) if (r.id === DEFAULT_PRESET_ID && !listed.some(s => s.id === r.id)) r.id = BUILTIN_ID;
    }
    // 同 savePreDraft：右侧面板的「预设」页选择器里要多出新的那套
    else if (out.some(r => r.ok)) import('../../shell.js').then(m => m.renderInspector()).catch(e => console.warn(e));
    return out;
}

/** 一种库的「读一个文件进库」：file → {id, text}。用到时才取，这几个模块不在顶层导入 */
async function importer(kind) {
    if (kind === 'rp') {
        const [{ cleanImportedPreset, presetImportedText }, { detectJsonKind }] = await Promise.all([import('../../importer.js'), import('../../../card.js')]);
        return async file => {
            const json = JSON.parse(await file.text());
            if (detectJsonKind(json) !== 'preset') throw new Error('这不是酒馆预设文件');
            const c = cleanImportedPreset(json);
            const p = await addPresetQuietly(c.preset, file.name.replace(/\.json$/i, ''));
            return { id: p.id, text: presetImportedText(p.name, c) };
        };
    }
    if (kind === 'chat') {
        const { importChatPresetFile, chatPresetImportedText } = await import('../chat/me-preset.js');
        return async file => {
            const r = await importChatPresetFile(file);
            const id = r.dup ? presetLibrary(phoneMem.record).find(p => p.name === r.name)?.id ?? null : r.preset.id;
            return { id, text: chatPresetImportedText(r) };
        };
    }
    const { bookPresetImportedText } = await import('../reading/reading-preset-page.js');
    return async file => {
        const r = await importBookPresetText(await file.text(), file.name);
        return { id: r.preset.id, text: bookPresetImportedText(r) };
    };
}

/** 这套能不能从库里删：出厂的不行，Chat / 读书的默认（改过的那份）在自己库里也只能恢复出厂 */
export const canDeleteSource = info => !info.builtin && (info.kind === 'rp' || info.id !== DEFAULT_PRESET_ID);

/**
 * 从对应的库里真的删掉一套：确认框、连带处理、提示全是那个库自己的删除（RP 是当前那套才会切到别的，不是就只删那条记录）。
 * 草稿不动（勾来的条目是复制件）。写不了（只读、正在恢复……）= 抛带原因的 Error，不弹确认框。
 * @returns {Promise<boolean>}  false = 用户取消，或者那个库拒绝了（原因它自己提示过）
 */
export async function deleteSourcePreset(kind, id) {
    phoneWriteGuard();
    const info = (await listSources())[kind]?.find(s => s.id === id);
    if (!info) throw new Error('这套预设已经不在了');
    if (!canDeleteSource(info)) throw new Error('默认预设不能删');
    if (kind === 'rp') return (await import('../../tab-preset.js')).removeRpPreset(id);
    if (kind === 'chat') return await (await import('../chat/me-preset.js')).removeChatPreset(info) === true;
    if (!await (await import('../reading/reading-preset-page.js')).confirmDeleteBookPreset(info.name)) return false;
    await deleteBookPreset(id);
    return true;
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

/** 导出：{file: 对象, fileName}，格式和对应的库自己导出的一样。name 给了 = 用它，不给 = 草稿上的名字。太大 = 抛 Error。只读时也能导 */
export const exportPreDraft = async (draft, name = draft.name) => preDraftFile({ ...draft, name });
