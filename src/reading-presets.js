// 书评预设（2026-12-30，types.js「书评预设库」）：认导入的文件、发请求时从酒馆预设里挑出书评要用的。纯函数，Node 里可测（test/reading-presets.test.mjs）。
// 库里存的就是酒馆预设原格式；形状和读入清洗在 phone-data.js（normalizeBookPreset），怎么拼进请求在 reading-comments.js，读写在 ui/phone/phone-store.js，
// 界面在 ui/phone/reading/reading-preset-page.js（画法是 RP「预设」页那一套）。

import { normalizeBookPreset } from './phone-data.js';
import { cleanPresetName } from './phone-presets.js';
import { detectJsonKind } from './card.js';
import { sanitizePreset, sanitizeNotice } from './preset-sanitize.js';
import { samplerParamsFromPreset } from './llm.js';
import { tooDeep, MAX_DEPTH } from './backup.js';

/** 带着长篇条目和正则的酒馆预设能有一两 MB；再大多半是选错了文件（整个手机记录都要跟着重写，不能无限大） */
export const BOOK_PRESET_FILE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * 酒馆预设 → 一次书评请求要用的：{texts: 条目文字（宏还没算）, params}（reading-comments.js commentMessages / reviewMessages 收这个形状）。
 *   · 只取启用的文字条目，按顺序表排。占位（角色描述、聊天记录……）和空条目不要：角色设定和原文放哪由程序定；
 *   · 角色（system / user / assistant）和「聊天内 @深度」不看，一律当普通文字按列表里的位置排——书评没有聊天记录，深度没有意义；
 *   · 预填充、正则、上下文上限不用；回复长度由程序定，所以 max_tokens 也不要。
 * @param {Object} rec   一套书评预设（{id, name, preset}）
 */
export function bookPresetForRequest(rec) {
    const { prompts, prompt_order } = rec.preset;
    // 100001 = 酒馆对话补全用的那份列表（和 assemble.js、ui/tab-preset.js 同一条规则）；没有就用第一份
    const order = (prompt_order.find(o => o.character_id === 100001) ?? prompt_order[0]).order;
    // 先建索引：两边都能有几万条，逐个 find 是平方级。重名的认第一个（同 find）
    const byId = new Map();
    for (const p of prompts) if (!byId.has(p.identifier)) byId.set(p.identifier, p);
    const texts = [];
    for (const e of order) {
        const p = e.enabled && byId.get(e.identifier);
        if (p && !p.marker && typeof p.content === 'string' && p.content.trim()) texts.push(p.content);
    }
    const { max_tokens: _m, ...params } = samplerParamsFromPreset(rec.preset);
    return { texts, params };
}

/**
 * 读一个酒馆预设文件。成功 = {ok: true, name, preset（清洗过的本体）, note: 给人看的一句（去掉了连接信息），没有 = ''}；失败 = {ok: false, error}。
 * @param {string} text
 * @param {string} [fileName]   酒馆预设的文件里没有名字，用文件名当名字
 */
export function parseBookPresetFile(text, fileName = '') {
    if (typeof text !== 'string' || new Blob([text]).size > BOOK_PRESET_FILE_MAX_BYTES) return { ok: false, error: '文件太大了（超过 5 MB），没有导入' };
    let d;
    try { d = JSON.parse(text); } catch { return { ok: false, error: '这个文件不是 JSON' }; }
    if (detectJsonKind(d) !== 'preset') return { ok: false, error: '这不是酒馆预设文件' };
    // 嵌套极深的收下以后，整份备份恢复时会因为它被拒（backup.js parseBackup）。上限留 50 层余量：预设在备份里外面还套着几层
    if (tooDeep(d, MAX_DEPTH - 50)) return { ok: false, error: '这个预设里的数据嵌套得太深，文件可能损坏了，没有导入' };
    const { preset } = normalizeBookPreset({ id: 'import', preset: d });
    return { ok: true, name: cleanPresetName(fileName.replace(/\.json$/i, '')) || '导入的书评预设', preset, note: sanitizeNotice(sanitizePreset(d).filled) };
}
