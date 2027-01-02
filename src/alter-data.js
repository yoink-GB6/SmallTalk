// Alter（和另一个自己聊天，2027-01-02；契约 types.js「补记：Alter」）的设置和条目。纯函数，Node 里可测（test/alter.test.mjs）。
// phone-data.js 读档时要用这里的 normalizeAlter，这里又要用它清洗条目名的函数：互相 import，都只在函数体里用对方的东西。

import { cleanBlockName, BLOCKS_MAX, BLOCK_TEXT_MAX } from './phone-data.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';

/** 界面上的名字（也是发给模型的 {{char}}） */
export const ALTER_NAME = 'Alter';
/** 三类素材加起来满多少字，桌面图标才出现 */
export const ALTER_APPEAR_CHARS = 3000;
/** 发给模型的素材一共最多多少字 */
export const ALTER_LIMIT = Object.freeze({ min: 1000, max: 30000, def: 8000 });

/** 「怎么照」的出厂文字（用户定的原文，逐字） */
export const DEFAULT_ALTER_HOW = [
    '你就是对方本人——不是助手，也不是另一个角色，是 ta 心里的那个自己。',
    '下面几段是 ta 亲手写过的话，只用来学 ta 的口气和想事情的方式，不要复述或提起里面的具体事情。',
    '照搬 ta：句子长短、标点、语气词、表情都照样本来；口头禅 ta 偶尔才说，你也偶尔才说。',
    '不总结，不安慰，不给建议，不客气。ta 平时怎么说话，你就怎么对 ta 说话。',
    'ta 写的自我介绍和你从这些话里看到的对不上时，可以调侃，也可以顺着玩。',
].join('\n');

/** 默认七条：id、界面上的名字、是不是占位（程序填） */
export const ALTER_BLOCKS = Object.freeze([
    { id: 'about', name: '关于我' },
    { id: 'how', name: '怎么照' },
    { id: 'chat', name: '发消息时的习惯', marker: true },
    { id: 'post', name: '发动态时的样子', marker: true },
    { id: 'think', name: '思考的方式', marker: true },
    { id: 'rules', name: '程序规则', marker: true },
    { id: 'history', name: '聊天记录', marker: true },
].map(Object.freeze));
const BUILTIN = new Map(ALTER_BLOCKS.map(b => [b.id, b]));
/** 默认的那七条（不能删） */
export const isBuiltinAlterBlock = id => BUILTIN.has(id);
/** 条目在界面上的名字（占位没有存名字） */
export const alterBlockName = b => BUILTIN.get(b?.id)?.name ?? b?.name ?? '';

/** 出厂的条目（每次新造一份，可以改） */
export const defaultAlterBlocks = () => ALTER_BLOCKS.map(b => (b.marker ? { id: b.id, marker: b.id, enabled: true }
    : { id: b.id, name: b.name, content: b.id === 'how' ? DEFAULT_ALTER_HOW : '', enabled: true }));

/**
 * 条目的规范化（不抛）：不是数组 = null。默认七条按 id 认，缺的补回它在出厂顺序里的前一条后面；别的都当用户自己的文字条目：
 * 没有 id / id 重复的换新的确定 id（'a1'…），带 marker 的（不认识的占位）丢掉。
 */
export function normalizeAlterBlocks(raw) {
    if (!Array.isArray(raw)) return null;
    const used = new Set(), out = [];
    const taken = new Set(raw.filter(isObj).map(b => b.id));
    let k = 0;
    const freshId = () => { let id; do id = `a${++k}`; while (taken.has(id) || used.has(id)); return id; };
    for (const b of raw) {
        if (!isObj(b) || out.length >= BLOCKS_MAX) continue;
        const enabled = b.enabled !== false;
        const def = BUILTIN.get(b.id);
        if (def) {
            if (used.has(b.id)) continue;
            used.add(b.id);
            out.push(def.marker ? { id: b.id, marker: b.id, enabled }
                : { id: b.id, name: def.name, content: isStr(b.content) ? b.content.slice(0, BLOCK_TEXT_MAX) : b.id === 'how' ? DEFAULT_ALTER_HOW : '', enabled });
            continue;
        }
        if (b.marker) continue;
        const id = isStr(b.id) && b.id && b.id.length <= 64 && !used.has(b.id) ? b.id : freshId();
        used.add(id);
        out.push({ id, name: cleanBlockName(b.name), content: isStr(b.content) ? b.content.slice(0, BLOCK_TEXT_MAX) : '', enabled });
    }
    defaultAlterBlocks().forEach((d, i) => {
        if (used.has(d.id)) return;
        const prev = i ? out.findIndex(b => b.id === ALTER_BLOCKS[i - 1].id) : -1;   // 前一条一定已经在了（按顺序补）
        out.splice(prev + 1, 0, d);
    });
    return out;
}

/** 素材字数上限：不是数字 = 默认；夹到 1000–30000 */
export function cleanAlterLimit(v) {
    return typeof v === 'number' && Number.isFinite(v) ? Math.min(ALTER_LIMIT.max, Math.max(ALTER_LIMIT.min, Math.round(v))) : ALTER_LIMIT.def;
}

/** PhoneRecord.alter 的规范化：默认值不写；三样都是默认 / 形状不对 = null（不写这个字段） */
export function normalizeAlter(v) {
    if (!isObj(v)) return null;
    const out = {};
    if (v.shown === true) out.shown = true;
    const limit = cleanAlterLimit(v.limit);
    if (limit !== ALTER_LIMIT.def) out.limit = limit;
    const blocks = normalizeAlterBlocks(v.blocks);
    if (blocks && JSON.stringify(blocks) !== JSON.stringify(defaultAlterBlocks())) out.blocks = blocks;
    return Object.keys(out).length ? out : null;
}

/** 现在生效的设置（默认值补齐）。record = PhoneRecord */
export function alterSettings(record) {
    const a = normalizeAlter(record?.alter) ?? {};
    return { shown: a.shown === true, limit: a.limit ?? ALTER_LIMIT.def, blocks: a.blocks ?? defaultAlterBlocks() };
}
