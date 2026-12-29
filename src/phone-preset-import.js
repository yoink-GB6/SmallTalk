// 导入别的手机聊天应用导出的「聊天预设」文件（2026-12-08，types.js「补记 2026-12-08：条目式聊天预设」）。纯函数，Node 里可测（test/phone-blocks.test.mjs）。
//
// 认的格式：顶层 __nuojijiChatPreset: true、blocks 是数组（另一个手机聊天应用的「私聊预设」导出）。大概长这样：
//   {__nuojijiChatPreset: true, name, mode, params: {temperature, topP, frequencyPenalty, maxTokens}, regexRules: [],
//    blocks: [{type: 'custom', id, name, role, enabled, content, injection}, {type: 'marker', key: 'worldbookHigh' | 'soul' | … | 'context' | 'thinking', enabled}, …]}
// 怎么变成我们的条目（phone-data.js「条目式预设」）：
//   custom → 文字条目：name / content / enabled 原样（开关状态保留——别的应用里大量可选条目默认关着，这正是要条目式的原因）；
//            role 不是 system 的也当 system 文字（我们的条目只有 system 一种）；injection（深度 / 位置）不管，按列表顺序。
//   marker：key 'context'（聊天记录）→ 我们的 history 占位；
//           「角色 / 资料 / 记忆 / 世界书 / 格式 / 时间」类（PROFILE_KEYS）里按出现顺序第一个【启用的】→ 我们的 profile 占位，后面紧跟出厂的「怎么回」条目（别的应用的格式规则
//           由它自己的 format 占位代表、内容不在文件里，而我们切气泡靠「一行一条、不写旁白」这些约定）和 rules 占位（程序规则）；
//           thinking（要模型先写 <thinking> 提要；我们切气泡时会去掉，白费 token）连同 thinkingCustom 丢掉；别的 marker 丢掉。
//   文件里没有资料类占位：profile + 怎么回 + rules 放在聊天记录前面（没有聊天记录占位就放在最后，再补聊天记录）。
//   params：temperature、topP → top_p、frequencyPenalty → frequency_penalty、presencePenalty → presence_penalty 带过来（范围交给 normalizeChatPreset / pickParams）；
//           maxTokens → max_tokens 只在 ≤ IMPORT_MAX_TOKENS 时采用，更大的忽略、用我们的默认（别的应用写的 32000 对聊天气泡没意义，有的接口还会拒）。
//   regexRules（手机聊天不跑正则）、mode 忽略；有正则时在提示里说一句。
// 内容只当纯文字：这里只拷字符串，界面上用 textContent / value 显示，不当 HTML。

import { DEFAULT_CHAT_PRESET, DEFAULT_FORMAT, FIXED_BLOCKS, MARKER_IDS, BLOCKS_MAX, cleanBlockName } from './phone-data.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** 「角色 / 资料 / 记忆 / 世界书 / 格式 / 时间」类的占位：第一个启用的那个的位置 = 我们的「角色与资料」 */
export const PROFILE_KEYS = Object.freeze(['worldbookJailbreak', 'worldbookHigh', 'soul', 'humanlike', 'relation', 'socialAlt', 'userProfile', 'mentalModel',
    'memoryLong', 'memoryRecap', 'worldbookMedium', 'schedule', 'health', 'worldbookLow', 'bridge', 'format', 'timeAware']);
/** maxTokens 超过这个数就不用（用我们的默认） */
export const IMPORT_MAX_TOKENS = 4000;

/** 这个对象是不是那个应用的聊天预设 */
export const isNuojijiPreset = d => isObj(d) && d.__nuojijiChatPreset === true && Array.isArray(d.blocks);

/**
 * 把那个应用的聊天预设变成我们的预设正文（还没规范化；调用方再过 normalizeChatPreset）。
 * textsOnly（书评预设，reading-presets.js）：只要文字条目——占位和补的「怎么回」都不要（那是手机气泡的规矩）；params 只有文件里真写了的；不提回复长度（书评的由程序定）。
 * @param {Object} d   JSON.parse 的结果（isNuojijiPreset 为真）
 * @param {{textsOnly?: boolean}} [o]
 * @returns {{ok: true, name: string, preset: {blocks: Object[], params: Object}, notes: string[]} | {ok: false, error: string}}
 */
export function parseNuojijiPreset(d, { textsOnly = false } = {}) {
    if (!isNuojijiPreset(d)) return { ok: false, error: '这不是能认的聊天预设文件' };
    const src = d.blocks.filter(isObj);
    const customs = src.filter(b => b.type === 'custom');
    // 条目太多多半不是正常的预设；+4 = 三个占位 + 补的「怎么回」
    if (customs.length + 4 > BLOCKS_MAX) return { ok: false, error: `条目太多了（${customs.length} 条，最多 ${BLOCKS_MAX - 4} 条），没有导入` };
    const out = [];
    let n = 0, notSystem = 0, profileAt = -1, hasHistory = false;
    for (const b of src) {
        if (b.type === 'custom') {
            if (typeof b.role === 'string' && b.role !== 'system') notSystem++;
            out.push({ id: `b${++n}`, name: cleanBlockName(b.name), content: typeof b.content === 'string' ? b.content : '', enabled: b.enabled !== false });
        } else if (b.type === 'marker' && !textsOnly) {
            if (b.key === 'context' && !hasHistory) { hasHistory = true; out.push({ id: MARKER_IDS.history, marker: 'history' }); }
            else if (profileAt < 0 && b.enabled !== false && PROFILE_KEYS.includes(b.key)) { profileAt = out.length; out.push(null); }   // 先占个位，最后换成三条
        }
        // 别的（thinking、innerState、discipline……、不认识的 type）丢掉
    }
    const trio = [{ id: MARKER_IDS.profile, marker: 'profile' }, { id: 'format', name: FIXED_BLOCKS.format, content: DEFAULT_FORMAT, enabled: true }, { id: MARKER_IDS.rules, marker: 'rules' }];
    if (!textsOnly) {
        if (profileAt >= 0) out.splice(profileAt, 1, ...trio);
        else {
            const h = out.findIndex(b => b?.marker === 'history');
            if (h >= 0) out.splice(h, 0, ...trio); else out.push(...trio);
        }
        if (!hasHistory) out.push({ id: MARKER_IDS.history, marker: 'history' });
    }

    // 采样参数：从我们的默认出发，认得的几项覆盖上去
    const notes = [];
    const pp = isObj(d.params) ? d.params : {};
    const params = textsOnly ? {} : { ...DEFAULT_CHAT_PRESET.params };
    const map = [['temperature', 'temperature'], ['topP', 'top_p'], ['frequencyPenalty', 'frequency_penalty'], ['presencePenalty', 'presence_penalty']];
    for (const [from, to] of map) if (num(pp[from]) !== undefined) params[to] = pp[from];
    const mt = textsOnly ? undefined : num(pp.maxTokens);
    if (mt !== undefined && mt > 0 && mt <= IMPORT_MAX_TOKENS) params.max_tokens = Math.round(mt);
    else if (mt !== undefined) notes.push(`回复长度沿用默认 ${params.max_tokens}（原文件写的 ${mt} 对聊天气泡太长），可在预设里改`);
    const regexCount = Array.isArray(d.regexRules) ? d.regexRules.length : 0;
    if (regexCount) notes.push(`原文件里的 ${regexCount} 条正则没有导入（${textsOnly ? '书评' : '手机聊天'}不跑正则）`);
    if (notSystem) notes.push(`${notSystem} 条不是 system 角色的条目也当成了 system 文字`);
    const name = typeof d.name === 'string' ? d.name : '';
    return { ok: true, name, preset: { blocks: out, params }, notes };
}
