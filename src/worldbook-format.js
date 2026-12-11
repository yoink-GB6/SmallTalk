// 卡脚本的世界书接口：条目格式的对应、清洗和上限、书名和写入范围（2026-12；纯函数，Node 里可测：test/worldbook-format.test.mjs）。
// 宿主一侧的接线在 src/ui/worldbook-host.js，沙箱里的函数在 src/script-stub.js「世界书」。契约在 types.js「卡脚本的世界书接口」。
//
// 三套条目格式（字段对应照酒馆助手公开的类型定义 @types/function/worldbook.d.ts / lorebook_entry.d.ts，只学格式，没有搬代码）：
//   · 我们的 WorldEntry（types.js；字段名就是酒馆世界书文件里条目的原名：uid / key / keysecondary / comment / content / constant / selective /
//     selectiveLogic / order / position / depth / role / disable / probability / useProbability / scanDepth / caseSensitive / matchWholeWords /
//     excludeRecursion / preventRecursion / delayUntilRecursion / outletName / book）
//   · 酒馆助手新接口的 WorldbookEntry：{uid, name, enabled, strategy:{type, keys, keys_secondary:{logic, keys}, scan_depth},
//     position:{type, role, depth, order}, content, probability, recursion:{prevent_incoming, prevent_outgoing, delay_until}, effect:{sticky, cooldown, delay}, extra}
//   · 旧接口的 LorebookEntry：{uid, display_index, comment, enabled, type, position（含 at_depth_as_system/assistant/user）, depth, order, probability,
//     key/keys, logic, filter/filters, scan_depth, case_sensitive, match_whole_words, use_group_scoring, automation_id, exclude_recursion,
//     prevent_recursion, delay_until_recursion, content, group, group_prioritized, group_weight, sticky, cooldown, delay}
//
// 我们的扫描器不支持的（worldinfo.js 文件头）：向量化、定时效果（sticky / cooldown / delay）、包含组和组评分、automation id、角色过滤、生成类型触发。
// 这些字段照样存在条目上（vectorized / sticky / cooldown / delay / group / groupOverride / groupWeight / useGroupScoring / automationId / extra），
// 读回来还是脚本写进去的值，只是扫描时不起作用。

import { defaultEntry } from './card.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);

// ───────────────────────────── 上限 ─────────────────────────────

/** 一本书最多几条、一条正文最多几个字、整本 JSON 最多多大、关键词个数 / 长度、extra 的大小、书名长度 */
export const WB_LIMITS = Object.freeze({
    entries: 2000, content: 200000, book: 4 * 1024 * 1024, keys: 200, keyLen: 1000, extra: 50000, name: 200, comment: 1000,
});

// ───────────────────────────── 位置 / 逻辑 / 身份的对应 ─────────────────────────────

const POS_NEW = { 0: 'before_character_definition', 1: 'after_character_definition', 2: 'before_author_note', 3: 'after_author_note', 4: 'at_depth', 5: 'before_example_messages', 6: 'after_example_messages', 7: 'outlet' };
const POS_NUM = Object.fromEntries(Object.entries(POS_NEW).map(([k, v]) => [v, Number(k)]));
const LOGIC = ['and_any', 'not_all', 'not_any', 'and_all'];
const ROLE = ['system', 'user', 'assistant'];

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const posNum = (v, d = null) => (v === null || v === undefined || v === 0 ? d : num(v, d));
/** 转字符串：只认字符串 / 数 / 布尔，别的（对象……）当空串（String(对象) 可能抛错或给出 [object Object]） */
const str = (v, max) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').slice(0, max);

/** "/pattern/flags" → RegExp（照酒馆 parseRegexFromString：能编译才算）；不是就原样 */
export function keyToScript(k) {
    const s = String(k);
    const m = /^\/([\w\W]+?)\/([gimsuy]*)$/.exec(s);
    if (!m) return s;
    try { return new RegExp(m[1], m[2]); } catch { return s; }
}
/** 脚本给的关键词 → 我们存的字符串（RegExp → "/source/flags"） */
const keyFromScript = k => (k instanceof RegExp ? String(k) : typeof k === 'string' ? k : typeof k === 'number' ? String(k) : null);
function keyList(v) {
    if (!Array.isArray(v)) return [];
    const out = [];
    for (const k of v) {
        const s = keyFromScript(k);
        if (s === null) continue;
        if (out.length >= WB_LIMITS.keys) break;
        out.push(s.slice(0, WB_LIMITS.keyLen));
    }
    return out;
}

/** 条目上额外保存的字段（扫描器不用，原样往返；见文件头） */
const KEEP_RAW = ['vectorized', 'sticky', 'cooldown', 'delay', 'group', 'groupOverride', 'groupWeight', 'useGroupScoring', 'automationId'];

/** extra：只收能 JSON 化、不超过上限的普通对象；危险键丢掉 */
function cleanExtra(v) {
    if (!isObj(v)) return undefined;
    let s;
    try { s = JSON.stringify(v, (k, x) => (UNSAFE.has(k) ? undefined : x)); } catch { return undefined; }
    if (!s || s.length > WB_LIMITS.extra) return undefined;
    return JSON.parse(s);
}

// ───────────────────────────── 我们的 → 脚本看到的 ─────────────────────────────

/**
 * 酒馆助手新接口的「隐含字段」（它的 toWorldbookEntry 把这些原名字段也放在条目顶层给脚本，_default_implicit_keys）：
 * 我们照样给出去，脚本改了就照原名写回（见 mergeScriptEdits）。没有的用酒馆世界书的默认值（card-export.js WORLD_ENTRY_TEMPLATE 同一组）
 */
const IMPLICIT = Object.freeze({
    addMemo: false, matchPersonaDescription: false, matchCharacterDescription: false, matchCharacterPersonality: false, matchCharacterDepthPrompt: false,
    matchScenario: false, matchCreatorNotes: false, group: '', groupOverride: false, groupWeight: 100, caseSensitive: null, matchWholeWords: null,
    useGroupScoring: null, automationId: '', ignoreBudget: false, outletName: '', triggers: [],
    characterFilter: { isExclude: false, names: [], tags: [] },
});

/** WorldEntry → 酒馆助手新接口的 WorldbookEntry（能表达的字段都给出去：结构化的那组 + 顶层的隐含字段） */
export function toNewEntry(e) {
    const out = {
        uid: num(e.uid, 0),
        name: str(e.comment, Infinity),
        enabled: e.disable !== true,
        strategy: {
            type: e.constant ? 'constant' : e.vectorized ? 'vectorized' : 'selective',
            keys: (e.key ?? []).map(keyToScript),
            keys_secondary: { logic: LOGIC[e.selectiveLogic] ?? 'and_any', keys: (e.keysecondary ?? []).map(keyToScript) },
            scan_depth: e.scanDepth ?? 'same_as_global',
        },
        position: { type: POS_NEW[e.position] ?? 'before_character_definition', role: ROLE[e.role ?? 0] ?? 'system', depth: num(e.depth, 4), order: num(e.order, 100) },
        content: String(e.content ?? ''),
        probability: e.useProbability === false ? 100 : num(e.probability, 100),
        recursion: {
            prevent_incoming: e.excludeRecursion === true,
            prevent_outgoing: e.preventRecursion === true,
            delay_until: typeof e.delayUntilRecursion === 'number' && e.delayUntilRecursion > 0 ? e.delayUntilRecursion : null,
        },
        effect: { sticky: posNum(e.sticky), cooldown: posNum(e.cooldown), delay: posNum(e.delay) },
    };
    if (isObj(e.extra)) out.extra = structuredClone(e.extra);
    for (const [k, d] of Object.entries(IMPLICIT)) out[k] = structuredClone(e[k] !== undefined ? e[k] : d);
    return out;
}

/** WorldEntry → 旧接口的 LorebookEntry */
export function toOldEntry(e, displayIndex = 0) {
    const pos = num(e.position, 0);
    return {
        uid: num(e.uid, 0),
        display_index: Number.isInteger(e.displayIndex) ? e.displayIndex : displayIndex,
        comment: String(e.comment ?? ''),
        enabled: e.disable !== true,
        type: e.constant ? 'constant' : e.vectorized ? 'vectorized' : 'selective',
        position: pos === 4 ? `at_depth_as_${ROLE[e.role ?? 0] ?? 'system'}` : (POS_NEW[pos] === 'outlet' ? 'before_character_definition' : POS_NEW[pos] ?? 'before_character_definition'),
        depth: pos === 4 ? num(e.depth, 4) : null,
        order: num(e.order, 100),
        probability: num(e.probability, 100),
        key: [...(e.key ?? [])], keys: [...(e.key ?? [])],
        logic: LOGIC[e.selectiveLogic] ?? 'and_any',
        filter: [...(e.keysecondary ?? [])], filters: [...(e.keysecondary ?? [])],
        scan_depth: e.scanDepth ?? 'same_as_global',
        case_sensitive: e.caseSensitive ?? 'same_as_global',
        match_whole_words: e.matchWholeWords ?? 'same_as_global',
        use_group_scoring: e.useGroupScoring ?? 'same_as_global',
        automation_id: e.automationId || null,
        exclude_recursion: e.excludeRecursion === true,
        prevent_recursion: e.preventRecursion === true,
        delay_until_recursion: e.delayUntilRecursion ?? 0,
        content: String(e.content ?? ''),
        group: String(e.group ?? ''),
        group_prioritized: e.groupOverride === true,
        group_weight: num(e.groupWeight, 100),
        sticky: posNum(e.sticky), cooldown: posNum(e.cooldown), delay: posNum(e.delay),
    };
}

/** WorldEntry → 酒馆世界书文件里的原样子（WORLDINFO_ENTRIES_LOADED / WORLD_INFO_ACTIVATED 给监听器的，带 world = 书名） */
export function toRawEntry(e) {
    const out = { ...defaultEntry(), ...structuredClone(e) };
    delete out.book;
    out.world = String(e.book ?? '');
    return out;
}

// ───────────────────────────── 脚本给的 → 我们的 ─────────────────────────────

/** 把一个 WorldEntry 上的字段规整一遍（类型不对的回到默认值、字符串截长），返回新对象 */
function normalizeOurs(e, book) {
    const d = defaultEntry();
    const out = {
        ...d,
        uid: Number.isInteger(e.uid) && e.uid >= 0 ? e.uid : 0,
        key: keyList(e.key), keysecondary: keyList(e.keysecondary),
        comment: str(e.comment, WB_LIMITS.comment), content: str(e.content, WB_LIMITS.content),
        constant: e.constant === true, selective: e.selective !== false,
        selectiveLogic: [0, 1, 2, 3].includes(e.selectiveLogic) ? e.selectiveLogic : 0,
        order: num(e.order, 100), position: [0, 1, 2, 3, 4, 5, 6, 7].includes(e.position) ? e.position : 0,
        depth: Math.max(0, num(e.depth, 4)), role: [0, 1, 2].includes(e.role) ? e.role : (e.role === null ? null : 0),
        disable: e.disable === true,
        probability: Math.min(100, Math.max(0, num(e.probability, 100))), useProbability: e.useProbability !== false,
        scanDepth: typeof e.scanDepth === 'number' && Number.isFinite(e.scanDepth) ? Math.max(0, e.scanDepth) : null,
        caseSensitive: typeof e.caseSensitive === 'boolean' ? e.caseSensitive : null,
        matchWholeWords: typeof e.matchWholeWords === 'boolean' ? e.matchWholeWords : null,
        excludeRecursion: e.excludeRecursion === true, preventRecursion: e.preventRecursion === true,
        delayUntilRecursion: typeof e.delayUntilRecursion === 'number' || typeof e.delayUntilRecursion === 'boolean' ? e.delayUntilRecursion : 0,
        outletName: str(e.outletName, 200),
        book: String(book ?? ''),
    };
    for (const k of KEEP_RAW) {
        const v = e[k];
        if (v === undefined || v === null) continue;
        if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
        else if (typeof v === 'string') out[k] = v.slice(0, 200);
    }
    const ex = cleanExtra(e.extra);
    if (ex !== undefined) out.extra = ex;
    return out;
}

/**
 * 新接口的（部分）条目 → WorldEntry。缺的字段照酒馆助手 fromWorldbookEntry 的默认值：启用、蓝灯（没写 strategy.type 时是常驻）、
 * 位置 @深度 / system / 深度 4 / 顺序 100、概率 100、不禁递归。uid 由调用方分配好再传进来
 */
export function fromNewEntry(p, book) {
    const s = isObj(p.strategy) ? p.strategy : {};
    const ks = isObj(s.keys_secondary) ? s.keys_secondary : {};
    const pos = isObj(p.position) ? p.position : {};
    const rec = isObj(p.recursion) ? p.recursion : {};
    const eff = isObj(p.effect) ? p.effect : {};
    const type = s.type;
    return normalizeOurs({
        uid: p.uid,
        comment: p.name ?? '',
        disable: p.enabled === false,
        constant: type ? type === 'constant' : true,
        selective: type === 'selective',
        vectorized: type === 'vectorized' ? true : undefined,
        key: s.keys ?? [],
        keysecondary: ks.keys ?? [],
        selectiveLogic: Math.max(0, LOGIC.indexOf(ks.logic ?? 'and_any')),
        scanDepth: s.scan_depth === 'same_as_global' || s.scan_depth === undefined ? null : s.scan_depth,
        position: POS_NUM[pos.type ?? 'at_depth'] ?? 4,
        role: Math.max(0, ROLE.indexOf(pos.role ?? 'system')),
        depth: pos.depth ?? 4,
        order: pos.order ?? 100,
        content: p.content ?? '',
        useProbability: true,
        probability: p.probability ?? 100,
        excludeRecursion: rec.prevent_incoming === true,
        preventRecursion: rec.prevent_outgoing === true,
        delayUntilRecursion: rec.delay_until ?? false,
        sticky: eff.sticky, cooldown: eff.cooldown, delay: eff.delay,
        extra: p.extra,
        // 新接口没有的字段（全词 / 大小写 / 组 / outlet 名……）：脚本传了（酒馆助手的「隐含字段」）就照收
        caseSensitive: p.caseSensitive, matchWholeWords: p.matchWholeWords, group: p.group, groupOverride: p.groupOverride,
        groupWeight: p.groupWeight, useGroupScoring: p.useGroupScoring, automationId: p.automationId, outletName: p.outletName,
    }, book);
}

/** 旧接口 LorebookEntry 的默认值（酒馆助手 default_original_lorebook_entry 的意思：绿灯、角色定义前、顺序 100……） */
const OLD_DEFAULT = { comment: '', enabled: true, type: 'selective', position: 'before_character_definition', depth: null, order: 100, probability: 100, keys: [], logic: 'and_any', filters: [], scan_depth: 'same_as_global', case_sensitive: 'same_as_global', match_whole_words: 'same_as_global', use_group_scoring: 'same_as_global', automation_id: null, exclude_recursion: false, prevent_recursion: false, delay_until_recursion: 0, content: '', group: '', group_prioritized: false, group_weight: 100, sticky: null, cooldown: null, delay: null };

/** 旧接口的（部分）条目 → WorldEntry（没给的字段用旧接口的默认值） */
export function fromOldEntry(p, book) {
    const o = { ...OLD_DEFAULT };
    for (const k of Object.keys(p)) if (!UNSAFE.has(k) && p[k] !== undefined) o[k] = p[k];
    const keys = o.keys ?? o.key, filters = o.filters ?? o.filter;
    const depthPos = typeof o.position === 'string' && o.position.startsWith('at_depth_as_');
    const sg = v => (v === 'same_as_global' ? null : v);
    return normalizeOurs({
        uid: p.uid,
        comment: o.comment, disable: o.enabled === false,
        constant: o.type === 'constant', selective: o.type !== 'constant', vectorized: o.type === 'vectorized' ? true : undefined,
        position: depthPos ? 4 : (POS_NUM[o.position] ?? 0),
        role: depthPos ? Math.max(0, ROLE.indexOf(o.position.slice('at_depth_as_'.length))) : 0,
        depth: o.depth === null ? 4 : o.depth,
        order: o.order, probability: o.probability, useProbability: true,
        key: keys, keysecondary: filters, selectiveLogic: Math.max(0, LOGIC.indexOf(o.logic)),
        scanDepth: sg(o.scan_depth), caseSensitive: sg(o.case_sensitive), matchWholeWords: sg(o.match_whole_words), useGroupScoring: sg(o.use_group_scoring),
        automationId: o.automation_id ?? '',
        excludeRecursion: o.exclude_recursion, preventRecursion: o.prevent_recursion, delayUntilRecursion: o.delay_until_recursion,
        content: o.content, group: o.group, groupOverride: o.group_prioritized, groupWeight: o.group_weight,
        sticky: o.sticky, cooldown: o.cooldown, delay: o.delay,
    }, book);
}

/** 酒馆世界书文件里的原样子（WORLDINFO_ENTRIES_LOADED 的监听器改过 / 加的条目）→ WorldEntry；书名优先用 world */
export const fromRawEntry = (r, fallbackBook) => normalizeOurs(r, typeof r.world === 'string' ? r.world.slice(0, WB_LIMITS.name) : fallbackBook);

// ───────────────────────────── 一整本：uid 分配、清洗、上限 ─────────────────────────────

/**
 * 脚本给的一整本条目（新 / 旧格式）→ WorldEntry[]。uid：给了、是非负整数、没撞的照用；撞了或没给的取最小的空号
 * （酒馆助手是随机号再探测，这里取最小空号，结果可预测）。超限 → {ok:false, error}
 * @param {any[]} list
 * @param {'new'|'old'} format
 * @param {string} book
 */
export function entriesFromScript(list, format, book) {
    if (!Array.isArray(list)) return { ok: false, error: '世界书内容必须是条目数组' };
    if (list.length > WB_LIMITS.entries) return { ok: false, error: `条目太多（最多 ${WB_LIMITS.entries} 条）` };
    const used = new Set();
    const want = list.map(p => (isObj(p) && Number.isInteger(p.uid) && p.uid >= 0 && p.uid < 1e9 ? p.uid : null));
    const uids = want.map(u => { if (u === null || used.has(u)) return null; used.add(u); return u; });
    let next = 0;
    const free = () => { while (used.has(next)) next++; used.add(next); return next; };
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const p = list[i];
        if (!isObj(p)) return { ok: false, error: `第 ${i + 1} 条不是对象` };
        const uid = uids[i] ?? free();
        const e = format === 'old' ? fromOldEntry({ ...p, uid }, book) : fromNewEntry({ ...p, uid }, book);
        e.uid = uid;
        if (typeof p.content === 'string' && p.content.length > WB_LIMITS.content) return { ok: false, error: `第 ${i + 1} 条的正文太长（最多 ${WB_LIMITS.content} 字）` };
        out.push(e);
    }
    let size = 0;
    try { size = JSON.stringify(out).length; } catch { return { ok: false, error: '内容没法保存' }; }
    if (size > WB_LIMITS.book) return { ok: false, error: `整本太大（最多 ${Math.round(WB_LIMITS.book / 1024 / 1024)} MB）` };
    return { ok: true, entries: out };
}

// ───────────────────────────── 写回：按 uid 三方合并（2026-12 复核） ─────────────────────────────
// 脚本「读出整本 → 改几处 → 整本写回」（updateWorldbookWith 等都这样）。以前整本按脚本给的重建条目，结果：
//   ① 我们不认识 / 脚本格式表达不了的字段（characterFilter、triggers、displayIndex、extensions……）全丢，几个值被收窄（caseSensitive true → null……）；
//   ② 读到写回之间用户在「世界书」页改的字段被旧值盖掉。
// 现在：以存储里【现在】的条目为底，只把「脚本这次给的值和它读到时（base）不同」的字段换成脚本的值；不删旧键、不收窄类型。
//   base = 沙箱发回的、脚本读到的原样（script-stub.js 记着）；没有（脚本没读就写）= 现在的条目转成脚本格式。
//   条目：脚本给了、现在有 → 改字段；脚本给了、现在没有但读到时有（用户删了）→ 不复活；脚本给了、两边都没有 → 新增；
//   读到时有、脚本没给、现在还在 → 删除（keepDeletes 时不删：用户正在「世界书」页里改东西）；现在有、读到时没有（用户后加的）→ 留着。
// 不变式：任何一本书「读 → 原样写回」之后条目逐字节不变（test/worldbook-format.test.mjs）。

const DELETE = Symbol('delete');
/** 比较用：RegExp 当 /source/flags，对象按键排序 */
function canon(v) {
    if (v instanceof RegExp) return JSON.stringify(String(v));
    if (v === undefined) return 'undefined';
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    if (isObj(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
    return JSON.stringify(v);
}
const same = (a, b) => canon(a) === canon(b);
const getIn = (o, path) => path.split('.').reduce((x, k) => (isObj(x) ? x[k] : undefined), o);
const isBool = v => typeof v === 'boolean';
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const okStr = (v, max = 1000) => typeof v === 'string' && v.length <= max;
/** 隐含字段 / 原名字段的类型检查：照它的默认值的类型；不对 = 不改（null）。可空的三个布尔另算 */
const NULLABLE_BOOL = new Set(['caseSensitive', 'matchWholeWords', 'useGroupScoring']);
function implicitPatch(k, v) {
    if (v === undefined) return null;
    if (NULLABLE_BOOL.has(k)) return v === null || isBool(v) ? { [k]: v } : null;
    const d = IMPLICIT[k];
    if (isBool(d)) return isBool(v) ? { [k]: v } : null;
    if (typeof d === 'string') return okStr(v, 200) ? { [k]: v } : null;
    if (isNum(d)) return isNum(v) ? { [k]: v } : null;
    if (k === 'triggers') return Array.isArray(v) && v.length <= 50 && v.every(x => okStr(x, 100)) ? { triggers: [...v] } : null;
    if (k === 'characterFilter') { const c = cleanExtra(v); return c === undefined ? null : { characterFilter: c }; }
    return null;
}
const nullOrNum = v => v === null || (isNum(v) && v >= 0);

/** 新接口：脚本格式的字段 → 我们的字段（值不合法 = null = 这个字段这次不改） */
const NEW_FIELDS = [
    ['name', v => (okStr(v, WB_LIMITS.comment) ? { comment: v } : null)],
    ['enabled', v => (isBool(v) ? { disable: !v } : null)],
    ['strategy.type', v => (['constant', 'selective', 'vectorized'].includes(v) ? { constant: v === 'constant', selective: v === 'selective', vectorized: v === 'vectorized' } : null)],
    ['strategy.keys', v => (Array.isArray(v) ? { key: keyList(v) } : null)],
    ['strategy.keys_secondary.logic', v => (LOGIC.includes(v) ? { selectiveLogic: LOGIC.indexOf(v) } : null)],
    ['strategy.keys_secondary.keys', v => (Array.isArray(v) ? { keysecondary: keyList(v) } : null)],
    ['strategy.scan_depth', v => (v === 'same_as_global' ? { scanDepth: null } : isNum(v) && v >= 0 ? { scanDepth: v } : null)],
    ['position.type', v => (v in POS_NUM ? { position: POS_NUM[v] } : null)],
    ['position.role', v => (ROLE.includes(v) ? { role: ROLE.indexOf(v) } : null)],
    ['position.depth', v => (isNum(v) && v >= 0 ? { depth: v } : null)],
    ['position.order', v => (isNum(v) ? { order: v } : null)],
    ['content', v => (okStr(v, WB_LIMITS.content) ? { content: v } : null)],
    ['probability', v => (isNum(v) && v >= 0 && v <= 100 ? { probability: v, useProbability: true } : null)],
    ['recursion.prevent_incoming', v => (isBool(v) ? { excludeRecursion: v } : null)],
    ['recursion.prevent_outgoing', v => (isBool(v) ? { preventRecursion: v } : null)],
    ['recursion.delay_until', v => (v === null ? { delayUntilRecursion: false } : isNum(v) && v >= 0 ? { delayUntilRecursion: v } : null)],
    ['effect.sticky', v => (nullOrNum(v) ? { sticky: v } : null)],
    ['effect.cooldown', v => (nullOrNum(v) ? { cooldown: v } : null)],
    ['effect.delay', v => (nullOrNum(v) ? { delay: v } : null)],
    ['extra', v => (v === undefined ? { extra: DELETE } : (c => (c === undefined ? null : { extra: c }))(cleanExtra(v)))],
    ...Object.keys(IMPLICIT).map(k => [k, v => implicitPatch(k, v)]),
];
const sg = v => (v === 'same_as_global' ? null : v);
/** 旧接口：同上 */
const OLD_FIELDS = [
    ['comment', v => (okStr(v, WB_LIMITS.comment) ? { comment: v } : null)],
    ['enabled', v => (isBool(v) ? { disable: !v } : null)],
    ['type', v => (['constant', 'selective', 'vectorized'].includes(v) ? { constant: v === 'constant', vectorized: v === 'vectorized' } : null)],
    ['position', v => (typeof v !== 'string' ? null : v.startsWith('at_depth_as_') ? (ROLE.includes(v.slice(12)) ? { position: 4, role: ROLE.indexOf(v.slice(12)) } : null) : (v in POS_NUM && v !== 'at_depth' ? { position: POS_NUM[v] } : null))],
    ['depth', v => (v === null ? { depth: 4 } : isNum(v) && v >= 0 ? { depth: v } : null)],
    ['order', v => (isNum(v) ? { order: v } : null)],
    ['probability', v => (isNum(v) && v >= 0 && v <= 100 ? { probability: v } : null)],
    ['keys', v => (Array.isArray(v) ? { key: keyList(v) } : null)],
    ['logic', v => (LOGIC.includes(v) ? { selectiveLogic: LOGIC.indexOf(v) } : null)],
    ['filters', v => (Array.isArray(v) ? { keysecondary: keyList(v) } : null)],
    ['scan_depth', v => (v === 'same_as_global' ? { scanDepth: null } : isNum(v) && v >= 0 ? { scanDepth: v } : null)],
    ['case_sensitive', v => (sg(v) === null || isBool(v) ? { caseSensitive: sg(v) } : null)],
    ['match_whole_words', v => (sg(v) === null || isBool(v) ? { matchWholeWords: sg(v) } : null)],
    ['use_group_scoring', v => (sg(v) === null || isBool(v) ? { useGroupScoring: sg(v) } : null)],
    ['automation_id', v => (v === null ? { automationId: '' } : okStr(v, 200) ? { automationId: v } : null)],
    ['exclude_recursion', v => (isBool(v) ? { excludeRecursion: v } : null)],
    ['prevent_recursion', v => (isBool(v) ? { preventRecursion: v } : null)],
    ['delay_until_recursion', v => (isBool(v) || (isNum(v) && v >= 0) ? { delayUntilRecursion: v } : null)],
    ['content', v => (okStr(v, WB_LIMITS.content) ? { content: v } : null)],
    ['group', v => (okStr(v, 200) ? { group: v } : null)],
    ['group_prioritized', v => (isBool(v) ? { groupOverride: v } : null)],
    ['group_weight', v => (isNum(v) ? { groupWeight: v } : null)],
    ['sticky', v => (nullOrNum(v) ? { sticky: v } : null)],
    ['cooldown', v => (nullOrNum(v) ? { cooldown: v } : null)],
    ['delay', v => (nullOrNum(v) ? { delay: v } : null)],
    ['display_index', v => (Number.isInteger(v) && v >= 0 ? { displayIndex: v } : null)],
];

/**
 * 脚本写回的一整本 → 合并到现在的条目上（规则见上）。不改 current 里的对象：改了字段的条目是拷贝，没改的是原对象。
 * @param {{current: Object[], base?: any[]|null, script: any[], format: 'new'|'old', book: string, keepDeletes?: boolean}} o
 * @returns {{ok: true, entries: Object[], updated: number[], added: number[], deleted: number[], keptDeletes: number[]} | {ok: false, error: string}}
 */
export function mergeScriptEdits({ current, base = null, script, format, book, keepDeletes = false }) {
    if (!Array.isArray(script)) return { ok: false, error: '世界书内容必须是条目数组' };
    if (script.length > WB_LIMITS.entries) return { ok: false, error: `条目太多（最多 ${WB_LIMITS.entries} 条）` };
    const cur = Array.isArray(current) ? current : [];
    const old = format === 'old';
    const toFmt = old ? toOldEntry : toNewEntry;
    const fields = old ? OLD_FIELDS : NEW_FIELDS;
    const curByUid = new Map(cur.map((e, i) => [e.uid, { e, i }]));
    const baseList = Array.isArray(base) ? base : cur.map((e, i) => toFmt(e, i));
    const baseByUid = new Map(baseList.filter(b => isObj(b) && Number.isInteger(b.uid)).map(b => [b.uid, b]));
    const seen = new Set(), updates = new Map(), added = [];
    for (let i = 0; i < script.length; i++) {
        const p = script[i];
        if (!isObj(p)) return { ok: false, error: `第 ${i + 1} 条不是对象` };
        if (typeof p.content === 'string' && p.content.length > WB_LIMITS.content) return { ok: false, error: `第 ${i + 1} 条的正文太长（最多 ${WB_LIMITS.content} 字）` };
        const uid = Number.isInteger(p.uid) ? p.uid : null;
        // 读到时没有这个 uid（有 base 的情况下）：是脚本新加的，即使现在存储里恰好有同号的条目（用户后加的）也当新增、另取号，不去改用户那条
        if (uid !== null && !seen.has(uid) && curByUid.has(uid) && (!Array.isArray(base) || baseByUid.has(uid))) {
            seen.add(uid);
            const { e: c, i: ci } = curByUid.get(uid);
            const b = baseByUid.get(uid) ?? toFmt(c, ci);
            const patch = {};
            for (const [path, conv] of fields) {
                const v = getIn(p, path);
                if (same(v, getIn(b, path))) continue;
                const r = conv(v);
                if (r) Object.assign(patch, r);
            }
            if (Object.keys(patch).length) updates.set(uid, patch);
        } else if (uid !== null && !seen.has(uid) && baseByUid.has(uid)) {
            seen.add(uid);   // 读到时有、现在没了：用户删了，不复活
        } else added.push(p);
    }
    let deleted = [...baseByUid.keys()].filter(u => curByUid.has(u) && !seen.has(u));
    const keptDeletes = keepDeletes ? deleted : [];
    if (keepDeletes) deleted = [];
    const del = new Set(deleted);
    const next = cur.filter(e => !del.has(e.uid)).map(e => {
        const patch = updates.get(e.uid);
        if (!patch) return e;
        const n = structuredClone(e);
        for (const [k, v] of Object.entries(patch)) { if (v === DELETE) delete n[k]; else n[k] = v; }
        return same(n, e) ? e : n;
    });
    const used = new Set(next.map(e => e.uid));
    let free = 0;
    const addedUids = [];
    for (const p of added) {
        let uid = Number.isInteger(p.uid) && p.uid >= 0 && p.uid < 1e9 && !used.has(p.uid) ? p.uid : null;
        if (uid === null) { while (used.has(free)) free++; uid = free; }
        used.add(uid);
        const e = old ? fromOldEntry({ ...p, uid }, book) : fromNewEntry({ ...p, uid }, book);
        e.uid = uid;
        next.push(e);
        addedUids.push(uid);
    }
    if (next.length > WB_LIMITS.entries) return { ok: false, error: `条目太多（最多 ${WB_LIMITS.entries} 条）` };
    let size = 0;
    try { size = JSON.stringify(next).length; } catch { return { ok: false, error: '内容没法保存' }; }
    if (size > WB_LIMITS.book) return { ok: false, error: `整本太大（最多 ${Math.round(WB_LIMITS.book / 1024 / 1024)} MB）` };
    const updated = next.filter(e => updates.has(e.uid) && !cur.includes(e)).map(e => e.uid);
    return { ok: true, entries: next, updated, added: addedUids, deleted, keptDeletes };
}

/** 书名：字符串、去掉首尾空白、不空、不超长、不是危险名字。不合法 → null */
export function cleanBookName(name) {
    if (typeof name !== 'string') return null;
    const n = name.trim();
    if (!n || n.length > WB_LIMITS.name || UNSAFE.has(n)) return null;
    return n;
}

// ───────────────────────────── 书名、范围 ─────────────────────────────

/**
 * 当前卡能看到的书和各自能不能写（写入范围是有意和酒馆不同的，见 types.js）：
 *   - 卡自带的那本（current card 的 worldEntries，名字 = 酒馆绑定的书名 data.extensions.world，没有就用条目上的书名 / 卡名）：可写
 *   - 额外世界书里「只对指定的卡」且【只】绑了当前卡这一张的：可写（byScript = 这张卡的脚本新建的，ExtraBook.byScript）
 *   - 「所有聊天」的全局书、只绑别的卡的书：只读
 * @param {{card: Object|null, cardId: string|null, books: Object[], primaryName: string|null}} o
 */
export function bookCatalog({ card, cardId, books, primaryName }) {
    const list = [];
    const ownEntries = card && Array.isArray(card.worldEntries) ? card.worldEntries : null;
    const ownName = primaryName ? String(primaryName) : null;
    const extras = Array.isArray(books) ? books : [];
    for (const b of extras) {
        const scope = b?.scope === 'cards' ? 'cards' : 'all';
        const cards = Array.isArray(b?.cards) ? b.cards : [];
        const bound = scope === 'cards' && !!cardId && cards.includes(cardId);
        // 可写：只绑了当前卡这一张（2026-12 复核：同时绑给别的卡的书，改了会影响那些卡，只读）
        const solo = bound && cards.length === 1;
        list.push({ name: String(b?.name ?? ''), kind: 'extra', book: b, global: scope === 'all', enabled: b?.enabled !== false, bound, writable: solo,
            byScript: typeof b?.byScript === 'string' && b.byScript === cardId,
            why: solo ? '' : scope === 'all' ? '这是对「所有聊天」生效的全局世界书' : bound ? '这本书还绑定了别的角色卡' : '这本书没有绑定到当前角色卡' });
    }
    // 卡自带的那本：有名字就列出来（条目可能是空的）；卡的整本被关掉时（酒馆导入时文件那本代替了它）同名的额外书优先
    const ownActive = !!(card && card.worldDisabled !== true);
    if (ownName && ownEntries) list.unshift({ name: ownName, kind: 'own', book: null, global: false, enabled: ownActive, bound: true, writable: true, why: '' });
    const resolve = (name) => {
        const hits = list.filter(x => x.name === name);
        if (!hits.length) return null;
        if (hits.length === 1) return hits[0];
        // 同名：卡自带的开着就用它，否则用绑了当前卡的额外书，再否则第一本
        // 卡自带的被关掉了：用那本同名的额外书（它才是在用的那本；全局的就只读）
        return hits.find(x => x.kind === 'own' && x.enabled) ?? hits.find(x => x.kind === 'extra' && x.bound) ?? hits.find(x => x.kind === 'extra') ?? hits[0];
    };
    const names = [...new Set(list.map(x => x.name).filter(Boolean))];
    const global = [...new Set(list.filter(x => x.kind === 'extra' && x.global && x.enabled).map(x => x.name))];
    const primary = ownName && ownEntries && (ownActive || extras.some(b => b?.name === ownName && b?.scope === 'cards' && (b.cards ?? []).includes(cardId))) ? ownName : null;
    const additional = [...new Set(list.filter(x => x.kind === 'extra' && x.bound && x.name !== primary).map(x => x.name))];
    return { list, names, global, primary, additional, resolve };
}
