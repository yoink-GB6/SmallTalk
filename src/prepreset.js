// Prepreset（2026-12-30，types.js「补记：Prepreset」）：从已有的预设里勾条目，拼成一套新预设。这里是纯逻辑，Node 里可测（test/prepreset.test.mjs）；
// 三个预设库的读写在 ui/phone/prepreset/prepreset-store.js。
//
// 两种原格式：RP 和读书 = 酒馆预设（prompts + prompt_order）；Chat = 条目式 blocks。草稿里统一成一个有序列表 entries，保存 / 导出时才变回目标那种的原格式。
// 草稿平时只在内存，用户点「暂存」才整份存下来（只有一格，见文件末尾）。这里的函数都【原地改】传进来的草稿，来源（PreSource）从不改。

import { cleanPresetBody } from './migrate.js';
import { sanitizePreset } from './preset-sanitize.js';
import { pickParams } from './openai-shared.js';
import { presetFile, presetFileName, cleanPresetName, PRESET_FILE_MAX_BYTES } from './phone-presets.js';
import { BOOK_PRESET_FILE_MAX_BYTES } from './reading-presets.js';
import { builtinPreset, builtinBookPreset, normalizeChatPreset, normalizeBookPreset, cleanBlockName, FIXED_BLOCKS, MARKER_LABELS, MARKER_IDS, BLOCKS_MAX, BLOCK_TEXT_MAX } from './phone-data.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = v => typeof v === 'number' && Number.isFinite(v);

export const PRE_KINDS = Object.freeze(['rp', 'chat', 'book']);
/** 出厂那套作为来源时的 id（三种都是它）。Chat / 读书里改过的默认是另一套来源，id 是 'default' */
export const BUILTIN_ID = '@builtin';
const NEW_NAME = { rp: '新的预设', chat: '新的聊天预设', book: '新的书评预设' };

/** 采样参数：[统一的键, 显示名]。草稿和来源里都用统一的键；酒馆格式里有两个键名字不同，见 TAVERN_KEY */
export const PRE_PARAMS = Object.freeze([
    ['temperature', '温度'], ['top_p', 'Top P'], ['top_k', 'Top K'], ['min_p', 'Min P'], ['repetition_penalty', '重复惩罚'],
    ['frequency_penalty', '频率惩罚'], ['presence_penalty', '存在惩罚'], ['max_tokens', '回复长度上限'], ['max_context', '上下文上限'],
]);
/** 三种都认的。回复长度不算：各种的合适长度差太多（RP 几千、气泡几百，读书的由程序定） */
const SHARED = PRE_PARAMS.slice(0, 7).map(([k]) => k);
const KIND_PARAMS = { rp: PRE_PARAMS.map(([k]) => k), chat: [...SHARED, 'max_tokens'], book: SHARED };
const TAVERN_KEY = { max_tokens: 'openai_max_tokens', max_context: 'openai_max_context' };
const tavernKey = k => TAVERN_KEY[k] ?? k;

const isTavern = kind => kind !== 'chat';
const needKind = kind => { if (!PRE_KINDS.includes(kind)) throw new Error('不认识的预设种类'); };

/** 从一套预设里读采样参数（统一的键；只要有限数字） */
function readParams(kind, body) {
    const from = isTavern(kind) ? body : body.params;
    const out = {};
    for (const k of KIND_PARAMS[kind]) { const v = from?.[isTavern(kind) ? tavernKey(k) : k]; if (isNum(v)) out[k] = v; }
    return out;
}

// ───────────────────────────── 来源 ─────────────────────────────

/** 酒馆格式：顺序表里的条目，按顺序。定义重名的认第一个（同 assemble.js）；没有顺序表 = 按条目自己的顺序；不在顺序表里的、找不到定义的不列 */
function tavernEntries(body) {
    const byId = new Map();
    for (const p of Array.isArray(body.prompts) ? body.prompts : []) if (isObj(p) && typeof p.identifier === 'string' && p.identifier && !byId.has(p.identifier)) byId.set(p.identifier, p);
    const lists = (Array.isArray(body.prompt_order) ? body.prompt_order : []).filter(o => isObj(o) && Array.isArray(o.order));
    const order = (lists.find(o => o.character_id === 100001) ?? lists[0])?.order ?? [...byId.keys()].map(identifier => ({ identifier, enabled: true }));
    const out = [], seen = new Set();
    for (const o of order) {
        const p = byId.get(o?.identifier);
        if (!p || seen.has(p.identifier)) continue;
        seen.add(p.identifier);
        out.push({
            id: p.identifier, name: typeof p.name === 'string' && p.name ? p.name : p.identifier, content: p.marker || typeof p.content !== 'string' ? '' : p.content,
            enabled: Boolean(o.enabled), marker: Boolean(p.marker), role: ['user', 'assistant'].includes(p.role) ? p.role : 'system',
            depth: p.injection_position === 1 ? (isNum(p.injection_depth) ? p.injection_depth : 4) : null, raw: p,
        });
    }
    return out;
}

const chatEntries = preset => preset.blocks.map(b => ({
    id: b.id, name: b.marker ? MARKER_LABELS[b.marker] : b.name, content: b.marker ? '' : b.content,
    enabled: b.marker ? true : b.enabled, marker: Boolean(b.marker), role: 'system', depth: null, raw: b,
}));

/**
 * 一套预设 → 来源：能勾哪些条目、采样参数是什么。marker 为真的不能勾。
 * @param {'rp'|'chat'|'book'} kind
 * @param {{id: string, name: string, builtin?: boolean, body: Object}} p   body：RP / 读书 = 酒馆预设本体；Chat = ChatPreset
 * @returns {import('./types.js').PreSource}
 */
export function makePreSource(kind, { id, name, builtin = false, body }) {
    needKind(kind);
    const clean = isTavern(kind) ? cleanPresetBody(body).preset : normalizeChatPreset({ ...body, id });
    return { kind, id, name, builtin, entries: isTavern(kind) ? tavernEntries(clean) : chatEntries(clean), params: readParams(kind, clean) };
}

/** 采样参数 → 给人看的列表（来源和草稿的 params 都能传） */
export const listPreParams = params => PRE_PARAMS.filter(([k]) => k in params).map(([key, label]) => ({ key, label, value: params[key] }));

// ───────────────────────────── 草稿 ─────────────────────────────

/** 新条目的 key（酒馆格式里它同时是新的 identifier）。跳过草稿里已经在用的：底子是一套以前拼出来的预设时，它自带的 identifier 就是 pre-N */
function nextKey(draft) {
    let key;
    do key = `pre-${++draft.seq}`; while (draft.entries.some(e => e.prompt?.identifier === key));
    return key;
}

/** 草稿里的一条（from 之外的字段从来源的条目来） */
function makeEntry(draft, src, e) {
    const out = { key: nextKey(draft), name: e.name, content: e.content, enabled: e.enabled, marker: e.marker, role: 'system', depth: null,
        from: e.marker ? null : { kind: src.kind, id: src.id, entry: e.id } };
    // 底子自己的条目：认得回来，用原来的 identifier（底子那套后来改过、这个 identifier 已经被别的条目占着时除外）
    const own = src.kind === draft.kind && src.id === draft.baseId && !draft.entries.some(x => x.prompt?.identifier === e.id);
    if (draft.kind === 'chat') {
        if (e.marker) out.block = { ...e.raw };
        else {
            out.name = cleanBlockName(e.name);
            // 开头设定 / 性子和习惯 / 怎么回：这三个 id 在程序里有特别的意思（phone-data.js），换一套的「开头设定」要顶得上
            if (src.kind === 'chat' && Object.hasOwn(FIXED_BLOCKS, e.id)) out.fixed = e.id;
        }
        return out;
    }
    if (src.kind === 'chat') {
        out.prompt = { identifier: out.key, name: e.name, system_prompt: false, role: 'system', content: '', marker: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false };
    } else {
        const { content: _c, ...rest } = structuredClone(e.raw);
        out.prompt = own ? rest : { ...rest, identifier: out.key, system_prompt: false };
        out.role = e.role;
        out.depth = e.depth;
    }
    return out;
}

/**
 * 新草稿。底子 = 这一种的出厂默认，或者传进来的某一套已有预设（占位、文字条目、顺序、开关、采样参数、别的设置整份复制；来源对象不改）。
 * 预设上挂的扩展（正则、酒馆助手脚本等插件数据）不带。
 * @param {'rp'|'chat'|'book'} kind
 * @param {{rpDefault?: Object, base?: {id: string, name: string, body: Object}}} [o]
 *   rpDefault：RP 的出厂预设本体（state.js DEFAULT_PRESET；它在界面模块里，由调用方给），kind 是 'rp' 且没给 base 时必须给；
 *   base：拿哪一套当底子（body 和 makePreSource 的 body 一样；出厂那套的 id 是 BUILTIN_ID）。给了它，草稿名字是「原名 副本」
 * @returns {import('./types.js').PreDraft}
 */
export function createPreDraft(kind, { rpDefault, base } = {}) {
    needKind(kind);
    if (kind === 'rp' && !rpDefault && !base) throw new Error('没有给 RP 的默认预设');
    const raw = structuredClone(base ? base.body : kind === 'rp' ? rpDefault : kind === 'book' ? builtinBookPreset().preset : builtinPreset());
    const id = base?.id ?? BUILTIN_ID;
    const body = isTavern(kind) ? cleanPresetBody(raw).preset : normalizeChatPreset({ ...raw, id });
    const src = makePreSource(kind, { id, name: base?.name ?? '', builtin: id === BUILTIN_ID, body });
    const rest = { ...body };
    // 这一种不认的参数（读书的回复长度、上下文上限）留在 rest 里原样带走
    const drop = isTavern(kind) ? ['prompts', 'prompt_order', ...KIND_PARAMS[kind].map(tavernKey)] : ['id', 'name', 'createdAt', 'updatedAt', 'blocks', 'params'];
    for (const k of drop) delete rest[k];
    if (isTavern(kind) && 'extensions' in rest) rest.extensions = { regex_scripts: [] };
    const draft = { kind, name: base ? `${base.name} 副本` : NEW_NAME[kind], entries: [], params: { ...src.params }, paramsFrom: { kind, id }, baseParams: { ...src.params },
        baseId: id, baseName: id === BUILTIN_ID ? '' : base.name, rest, seq: 0 };
    draft.entries = src.entries.map(e => makeEntry(draft, src, e));
    return draft;
}

const sameFrom = (f, kind, id, entry) => f !== null && f.kind === kind && f.id === id && f.entry === entry;

/** 这套来源里已经勾上的条目 id（一次算好给整页用） */
export const checkedPreEntries = (draft, kind, id) => new Set(draft.entries.filter(e => e.from?.kind === kind && e.from.id === id).map(e => e.from.entry));
/** 现在的采样参数是不是这套的 */
export const isPreParamsFrom = (draft, kind, id) => draft.paramsFrom.kind === kind && draft.paramsFrom.id === id;

const textError = (draft, text) => (draft.kind === 'chat' && text.length > BLOCK_TEXT_MAX ? `这一条太长了（聊天预设一条最多 ${BLOCK_TEXT_MAX} 字）` : null);

/**
 * 没有路标可用时插在哪。RP / 读书：「聊天记录」占位前面；没有这个占位 = 最后一个文字条目后面（一个都没有放最后）。
 * Chat：最后一个文字条目后面；一个文字条目都没有放「程序规则」前。
 */
function defaultSpot(draft) {
    if (draft.kind !== 'chat') {
        const history = draft.entries.findIndex(e => e.prompt?.identifier === 'chatHistory');
        if (history >= 0) return history;
    }
    const last = draft.entries.findLastIndex(e => !e.marker);
    if (last >= 0) return last + 1;
    const at = draft.kind === 'chat' ? draft.entries.findIndex(e => e.block?.marker === 'rules') : -1;
    return at < 0 ? draft.entries.length : at;
}

/** 草稿里占位的身份，和来源里占位条目的 id 对得上：酒馆格式 = identifier，Chat = 固定条目的 id */
const anchorId = (draft, e) => (draft.kind === 'chat' ? MARKER_IDS[e.block.marker] : e.prompt.identifier);
const historyId = kind => (isTavern(kind) ? 'chatHistory' : MARKER_IDS.history);
/** 第 i 条之后的第一个占位的下标；没有 = 末尾。i = -1 就是第一个占位 */
function segmentEnd(entries, i) {
    for (let k = i + 1; k < entries.length; k++) if (entries[k].marker) return k;
    return entries.length;
}

/**
 * 来源的第 at 条插进草稿的哪个下标。
 * 一条提示词起什么作用，很大程度看它挨着什么发出去（角色设定之前还是之后、聊天记录之前还是之后）。条目的绝对序号换一套预设就没有意义了，
 * 占位（世界书、角色描述、聊天记录……由程序固定发送的那些）却是两边都有的，所以拿它们当路标：让这条在草稿里落在和来源里一样的两个路标之间。
 * 只算插入点，草稿里已有条目的顺序（用户拖过的也算）一概不动。
 */
function insertAt(draft, source, at) {
    const list = draft.entries, src = source.entries;
    const marks = new Map();
    list.forEach((e, i) => { if (e.marker) marks.set(anchorId(draft, e), i); });
    if (!marks.size || !src.some(e => e.marker)) return defaultSpot(draft);

    // 酒馆格式和 Chat 的占位是两套，只有「聊天记录」两边都有：分之前、之后
    if (isTavern(source.kind) !== isTavern(draft.kind)) {
        const srcHistory = src.findIndex(e => e.marker && e.id === historyId(source.kind));
        const history = marks.get(historyId(draft.kind));
        if (srcHistory < 0 || history === undefined) return defaultSpot(draft);
        return at < srcHistory ? history : segmentEnd(list, history);
    }

    // 先定是哪一段（草稿下标 start 和 end 之间，两头是占位或列表的头尾）：往前找最近的、草稿里也有的占位
    let start, end, hasEarlierMark = false;
    for (let i = at - 1; i >= 0 && start === undefined; i--) {
        if (!src[i].marker) continue;
        hasEarlierMark = true;
        start = marks.get(src[i].id);
    }
    if (start !== undefined) end = segmentEnd(list, start);
    else {
        // 来源里它前面根本没有占位：看它后面最近的那个；草稿里对不上任何一个 = 草稿开头那段
        const next = hasEarlierMark ? undefined : src.find((e, i) => i > at && e.marker);
        end = marks.get(next?.id) ?? segmentEnd(list, -1);
        start = end - 1;
        while (start >= 0 && !list[start].marker) start--;
    }

    // 段里同一套来源的条目保持来源里的先后；一条都没有就放段尾
    const earlier = new Set(src.slice(0, at).map(e => e.id)), later = new Set(src.slice(at + 1).map(e => e.id));
    const fromSame = (i, ids) => list[i].from?.kind === source.kind && list[i].from.id === source.id && ids.has(list[i].from.entry);
    for (let i = end - 1; i > start; i--) if (fromSame(i, earlier)) return i + 1;
    for (let i = start + 1; i < end; i++) if (fromSame(i, later)) return i;
    return end;
}

/**
 * 草稿里第一条和它「一样」的文字条目：名字（去掉首尾空白）和正文都完全相等，来自哪套预设、开没开不算。没有 = -1。
 * 只同名、正文不同的是两条不同的条目（很多预设都有叫同一个名字、写法各异的条目）。
 */
function duplicateAt(draft, name, content) {
    const want = name.trim();
    return draft.entries.findIndex(e => !e.marker && e.name.trim() === want && e.content === content);
}

/**
 * 新勾的条目顶掉一样的那条：开关、角色、深度、来源都用新的；但「这个位置是谁」还留着旧的 ——
 * 酒馆的 identifier（main、jailbreak……角色卡的覆盖按它认位置）和 Chat 的固定 id（开头设定等，程序按 id 认）。
 * 换掉它们的话，文字一个没变，程序却会当成这个位置没了。
 */
function takeSlot(draft, old, added) {
    if (draft.kind !== 'chat') added.prompt = { ...added.prompt, identifier: old.prompt.identifier, system_prompt: old.prompt.system_prompt ?? false };
    else if (old.fixed && !added.fixed) added.fixed = old.fixed;
    return added;
}

/**
 * 勾上一条：复制进草稿，开关照来源里的（关着的复制过来也关着，跨格式一样）。已经勾着 = 什么都不做，返回原来那条的 key。
 * 草稿里已有一样的文字条目 = 原地换成这一条（条目自动去重），不新增。
 * 草稿里已有同名的文字条目 = 原地换成这一条（条目自动去重），不新增。
 * @returns {{ok: true, key: string} | {ok: false, error: string}}
 */
export function checkPreEntry(draft, source, entryId) {
    const at = source.entries.findIndex(x => x.id === entryId);
    const e = source.entries[at];
    if (!e) return { ok: false, error: '这一条已经不在了' };
    if (e.marker) return { ok: false, error: '占位条目不能勾' };
    const had = draft.entries.find(x => sameFrom(x.from, source.kind, source.id, entryId));
    if (had) return { ok: true, key: had.key };
    const long = textError(draft, e.content);
    if (long) return { ok: false, error: long };
    // 按进了草稿以后的名字比（Chat 会清洗、截短名字）
    const dup = duplicateAt(draft, draft.kind === 'chat' ? cleanBlockName(e.name) : e.name, e.content);
    if (dup < 0 && draft.kind === 'chat' && draft.entries.length >= BLOCKS_MAX) return { ok: false, error: `条目太多了（聊天预设最多 ${BLOCKS_MAX} 条）` };
    const added = makeEntry(draft, source, e);
    if (dup >= 0) draft.entries[dup] = takeSlot(draft, draft.entries[dup], added);
    else draft.entries.splice(insertAt(draft, source, at), 0, added);
    return { ok: true, key: added.key };
}

/** 取消勾选：按来源拿掉那条（改过文字的也拿掉）。返回有没有拿掉 */
export function uncheckPreEntry(draft, kind, id, entryId) {
    const i = draft.entries.findIndex(e => sameFrom(e.from, kind, id, entryId));
    if (i < 0) return false;
    draft.entries.splice(i, 1);
    return true;
}

/**
 * 勾上一套的采样参数，后勾的为准。
 *   同一种：整组换掉（那套没写的项 = 去掉）；
 *   跨种类：只取三种都认的七项里那套写了的，别的保留现在的值。换进 Chat 时「等于没设」的（top_k 0、min_p 0、重复惩罚 1）= 去掉那一项：
 *     Chat 存着就会发出去，正规接口可能不认（同 llm.js samplerParamsFromPreset）。
 */
export function checkPreParams(draft, source) {
    if (source.kind === draft.kind) draft.params = { ...source.params };
    else {
        const next = { ...draft.params };
        for (const k of SHARED) if (k in source.params) next[k] = source.params[k];
        draft.params = next;
        if (draft.kind === 'chat') {
            if (next.repetition_penalty === 1) delete next.repetition_penalty;
            draft.params = readParams('chat', { params: pickParams(next) });
        }
    }
    draft.paramsFrom = { kind: source.kind, id: source.id };
}

/** 取消勾选采样参数：回到底子的那组 */
export function resetPreParams(draft) {
    draft.params = { ...draft.baseParams };
    draft.paramsFrom = { kind: draft.kind, id: draft.baseId };
}

/** 主页上直接去掉一条。占位条目不能去掉（返回 false）：来源里勾不回来，而且酒馆会把缺的占位补到聊天记录后面 */
export function removePreEntry(draft, key) {
    const i = draft.entries.findIndex(e => e.key === key);
    if (i < 0 || draft.entries[i].marker) return false;
    draft.entries.splice(i, 1);
    return true;
}

/** 拖动排序：第 from 条挪到第 to 条（占位也能挪）。越界 / 没动 = false */
export function movePreEntry(draft, from, to) {
    const n = draft.entries.length;
    if (from === to || !(from >= 0 && from < n && to >= 0 && to < n)) return false;
    draft.entries.splice(to, 0, ...draft.entries.splice(from, 1));
    return true;
}

/**
 * 改一条：name / content / enabled，给了哪个改哪个。占位条目：Chat 的什么都不能改；RP 的只能开关。
 * @returns {{ok: true} | {ok: false, error: string}}   没改成 = 整个没改
 */
export function editPreEntry(draft, key, patch) {
    const e = draft.entries.find(x => x.key === key);
    if (!e) return { ok: false, error: '这一条已经不在了' };
    if (e.marker && (draft.kind === 'chat' || 'name' in patch || 'content' in patch)) return { ok: false, error: '占位条目由程序填，不能改' };
    if ('content' in patch) {
        const long = textError(draft, String(patch.content));
        if (long) return { ok: false, error: long };
        e.content = String(patch.content);
    }
    if ('name' in patch) e.name = draft.kind === 'chat' ? cleanBlockName(String(patch.name)) : String(patch.name).trim();
    if ('enabled' in patch) e.enabled = Boolean(patch.enabled);
    return { ok: true };
}

// ───────────────────────────── 草稿 → 目标的形状 ─────────────────────────────

/** 草稿的名字，按目标库的规矩清洗；空 = 出厂的新建名 */
export function preDraftName(draft) {
    const raw = String(draft.name ?? '');
    return (draft.kind === 'rp' ? raw.trim() : cleanPresetName(raw)) || NEW_NAME[draft.kind];
}

const tooBig = (value, max) => new Blob([JSON.stringify(value, null, 2)]).size > max;

/**
 * 草稿 → 目标库存的正文（新造一份，已过各库自己的清洗）：RP / 读书 = 酒馆预设本体；Chat = 正文字段 {blocks, maxBubbles, history, contextTokens, timeHint, params}。
 * 书评预设超过库的上限（5 MB）= 抛 Error。
 */
export function preDraftBody(draft) {
    if (draft.kind === 'chat') {
        const used = new Set();
        const blocks = draft.entries.map(e => {
            if (e.marker) return { ...e.block };
            let id = e.key;
            if (e.fixed && !used.has(e.fixed)) { id = e.fixed; used.add(id); }   // 同一个固定 id 只能有一条：排在最前面的那条
            return { id, name: e.name, content: e.content, enabled: e.enabled };
        });
        const { id: _i, name: _n, createdAt: _c, updatedAt: _u, ...body } = normalizeChatPreset({ ...structuredClone(draft.rest), id: 'draft', blocks, params: { ...draft.params } });
        return body;
    }
    const params = {};
    for (const k of KIND_PARAMS[draft.kind]) if (k in draft.params) params[tavernKey(k)] = draft.params[k];
    const body = cleanPresetBody({
        ...structuredClone(draft.rest), ...params,
        // 占位的定义原样；文字条目用主页上的名字和文字
        prompts: draft.entries.map(e => (e.marker ? structuredClone(e.prompt) : { ...structuredClone(e.prompt), name: e.name, content: e.content })),
        prompt_order: [{ character_id: 100001, order: draft.entries.map(e => ({ identifier: e.prompt.identifier, enabled: e.enabled })) }],
    }).preset;
    if (draft.kind === 'rp') return body;
    const book = normalizeBookPreset({ id: 'draft', preset: body }).preset;
    if (tooBig(book, BOOK_PRESET_FILE_MAX_BYTES)) throw new Error('这套书评预设太大了（超过 5 MB），去掉几条再试');
    return book;
}

/**
 * 草稿 → 导出文件：{file: 对象（界面自己 JSON.stringify(file, null, 2)）, fileName}。格式和对应的库自己导出的一样，能导回去。
 * 大到导不回去（聊天预设 1 MB、书评预设 5 MB）= 抛 Error。
 */
export function preDraftFile(draft) {
    const name = preDraftName(draft), body = preDraftBody(draft);
    if (draft.kind !== 'chat') return { file: body, fileName: `${name.replace(/[\\/:*?"<>|\r\n]+/g, '-').trim() || 'preset'}.json` };
    const file = presetFile({ ...body, id: 'draft', name });
    if (tooBig(file, PRESET_FILE_MAX_BYTES)) throw new Error('这套聊天预设太大了（文件超过 1 MB，导不回来），去掉几条再导出');
    return { file, fileName: presetFileName(name) };
}

// ───────────────────────────── 暂存 ─────────────────────────────

/** 暂存的草稿：主库里一条键，只有一格。不进整体备份、进镜像（data-inventory.js preDraft） */
export const PREDRAFT_KEY = 'predraft';

/** 草稿 → 存下来的值（拷一份；去掉酒馆的连接信息） */
export const packPreDraft = draft => ({ v: 1, draft: structuredClone({ ...draft, rest: sanitizePreset(draft.rest).preset }) });

const isStr = v => typeof v === 'string';
const okParams = p => isObj(p) && Object.entries(p).every(([k, v]) => isNum(v) && PRE_PARAMS.some(([x]) => x === k));
const okFrom = f => isObj(f) && PRE_KINDS.includes(f.kind) && isStr(f.id);

/** 存下来的值 → 草稿；哪里不对 = null（整份当没有：缺了几条的草稿比没有更糟）。不抛错 */
export function unpackPreDraft(raw) {
    const d = isObj(raw) && raw.v === 1 ? raw.draft : null;
    if (!isObj(d) || !PRE_KINDS.includes(d.kind) || !isStr(d.name) || !Array.isArray(d.entries) || !isObj(d.rest)
        || !okParams(d.params) || !okParams(d.baseParams) || !okFrom(d.paramsFrom) || !Number.isSafeInteger(d.seq)) return null;
    // 没记底子的是以前存的：那时底子只有出厂默认
    const baseId = d.baseId ?? BUILTIN_ID, baseName = d.baseName ?? '';
    if (!isStr(baseId) || !isStr(baseName)) return null;
    const keys = new Set(), ids = new Set();
    for (const e of d.entries) {
        if (!isObj(e) || !isStr(e.key) || keys.has(e.key) || !isStr(e.name) || !isStr(e.content) || typeof e.enabled !== 'boolean' || typeof e.marker !== 'boolean'
            || !['system', 'user', 'assistant'].includes(e.role) || !(e.depth === null || isNum(e.depth))
            || !(e.from === null || (okFrom(e.from) && isStr(e.from.entry)))) return null;
        keys.add(e.key);
        if (Number(e.key.slice(4)) > d.seq) return null;   // 之后勾的条目会用到重复的 key
        if (d.kind === 'chat') {
            if (e.marker && (!isObj(e.block) || !Object.hasOwn(MARKER_LABELS, e.block.marker))) return null;
        } else {
            if (!isObj(e.prompt) || !isStr(e.prompt.identifier) || !e.prompt.identifier || ids.has(e.prompt.identifier)) return null;
            ids.add(e.prompt.identifier);
        }
    }
    return { ...d, baseId, baseName, rest: sanitizePreset(d.rest).preset };
}
