// 外置记忆：把较早的楼层折叠成每轮一行的摘要（foldChat / summarizeTurn / ensureMemories）及「记忆」页。

import { substitute } from '../macros.js';
import { foldCut, memorySystem, MEMORY_SKIP, MEMORY_BATCH_DEFAULT, MEMORY_SUMMARY_LEN_DEFAULT, MEMORY_SUMMARY_LEN_MAX, summaryLenOf, turnInputs,
    turnFullyHidden, turnPending, mergeEveryOf, MERGE_EVERY_MIN, MERGE_EVERY_MAX, mergeLenOf, mergeSystem, mergeBody, mergedSegments, segmentStart, coveredByMerge,
    normalizeMerged, commitMerged, nextMergeGroup, mergeGroups, mergeFingerprint, applyMerge, dissolveMerged, turnFailed, mergeRawRow,
    isMemoryStale, segmentStale, clearSegmentStale, isMemoryRaw, memoryWithheld, segmentWithheld, segmentHiddenCount } from '../memory-fold.js';
import { createMemoryQueue, MEMORY_REQUEST_GAP_MS, MEMORY_MAX_FAILS } from '../memory-queue.js';
import { TABLES, tablesOf, tableInstructions, tablesForCompressor, splitTableOutput, parseTableOps, fillUser, rowToLines, linesToRow, cleanTableMax, trimTables, TABLE_MAX_LIMIT } from '../memory-table.js';
import { buildSheetsFile, sheetsAllEmpty } from '../memory-table-export.js';
import { safeFileName } from '../card-export.js';
import { randomToken } from '../bytes.js';
import { runRegexScripts } from '../regex.js';
import { complete, backendKind } from '../llm.js';
import { dropLeadingThinking } from '../reasoning.js';
import { $, h, toast, download } from './dom.js';
import { askText, askConfirm } from './dialog.js';
import { parseSheetsFile, planSheetsImport } from '../memory-table-import.js';
import { chatWriteBlocked } from './chat.js';   // 循环依赖（chat.js 导入本文件）：只在函数体里调用
import { mountMemoryTab } from './chat-search.js';   // 记忆页最上面的搜索块（每次重画要重新挂回去）
import { state, ui, save, persist, idsOfEpoch, patchStoredChat } from './state.js';
import { renderModelPicker, refUnpicked, endpointById, endpointsLoading, onEndpointsChange } from './model-picker.js';
import { allScripts, macroContext, placementOf, displayText, displaySplit, promptContent, refreshPreview } from './pipeline.js';
import { vaultLocked } from '../vault-state.js';   // 保险箱这次没解锁（纯模块）
import { restoreActive } from './backup.js';   // 循环依赖（backup.js 经 archive.js 间接导入本文件）：只在函数体里调用

// ───────────────────────────── 外置记忆 ─────────────────────────────
// 思路：模型每次只看得到 prompt 里的东西，聊天越长 prompt 越大。这里在模型之外维护一份「记忆」：
// 每轮结束后用一个便宜的模型把这一轮压成一句话，存在那条回复上（msg.memory）；
// 之后拼 prompt 时，老楼层不发原文，只发这些一句话摘要。

// 压缩提示词 memorySystem / MEMORY_SYSTEM 在 memory-fold.js（纯函数，单元测试直接测）
export { memorySystem, MEMORY_SYSTEM } from '../memory-fold.js';

// 「折到哪」和「哪一轮的摘要作废」的规则是纯函数，在 src/memory-fold.js（含 MEMORY_SKIP、批大小的默认值）
export { MEMORY_SKIP } from '../memory-fold.js';

// 记忆块的拼法 memoryBlock 也在 memory-fold.js（合并段那一行的说明要和单元测试共用）
export { memoryBlock } from '../memory-fold.js';

/** 运行时用的记忆设置：batch 固定 10（界面已隐藏这项设置，2026-11-22 用户定），存储 / 备份里残留的别的值在这里被盖掉 */
const foldMem = () => ({ ...state.memory, batch: MEMORY_BATCH_DEFAULT });

/**
 * 决定哪些楼层折叠成记忆（按当前的记忆设置）。返回 cut：chat[0..cut) 不发原文；rows：对应的摘要行（合并段占一行）。
 * 规则见 memory-fold.js foldCut：保留最近 keep 楼、折叠段里没有待压缩的回复（压缩失败的轮不挡，它自己照发原文）、切点对齐到 batch 的整数倍、停在一轮结束处。
 */
export function foldChat(chat) {
    return foldCut(chat, foldMem());
}

/**
 * 给「会先思考的模型」留的 max_tokens 余量（逐轮压缩和合并段都加）。
 * max_tokens 是服务端的硬上限，思考（<think>…</think>）也算在里面：只给摘要那么点额度，思考就把它吃光、摘要一个字都写不出来。
 * 不思考的模型写完摘要自己就停，付费接口按实际输出计费，所以多给的余量不多花钱；摘要本身的长度上限（截断用的 cap）不含这份余量。
 * 本地版的命令行类接口（Claude Code / Codex）不认 params，这个数对它们没有影响。
 * 2026-12-11 从 1800 调到 4000：用户用会思考的本地 Qwen 做「合并段」时思考超过了 1800，报「只输出了思考」——合并的输入（几十行摘要）
 * 比逐轮长，思考也跟着长。逐轮和合并共用这一个数；不思考的模型照样写完自己停，不多花。
 * 默认：逐轮 200 + 4000 = 4200、合并 720 + 4000 = 4720、开着记忆表格的逐轮再 + 500 = 4700（浏览器测试按这些数认请求）。
 */
const THINK_ROOM = 4000;

/** 压缩模型只输出了思考（没闭合、或去掉思考后是空的）：这一轮当失败，不存任何摘要 */
const ONLY_THINKING = '压缩模型只输出了思考，没写出摘要（可以换一个不思考的模型，或重试）';

/** 压缩模型的输出 → 去掉开头的思考后的正文。永远去（不看「杂项」页的拆思考开关）；只剩思考就抛错走失败路径 */
function summaryOutput(out) {
    const r = dropLeadingThinking(out);
    if (r.onlyThinking) throw new Error(ONLY_THINKING);
    return r.text;
}

/**
 * 把若干行摘要合并成一段（记忆再压缩，规则见 memory-fold.js 文件头「合并段」）。
 * 和 summarizeTurn 同一个摘要模型、同一种调用（本地版的命令行接口也一样走 complete）。
 * max_tokens = 按合并段字数放宽的 cap（默认 240 字 → 720）+ THINK_ROOM，所以和逐轮压缩的请求（默认 200 + THINK_ROOM）分得开
 * raw = texts 里有压缩失败的轮的原文（mergeRawRow 包好的）：提示词多一句说明；没有时请求和以前逐字相同
 */
export async function mergeRows(texts, { raw = false } = {}) {
    const ref = state.memory.modelRef ?? { endpoint: 'claude-code', model: 'haiku' };
    const len = mergeLenOf(state.memory);
    const cap = Math.max(600, len * 3);
    const out = summaryOutput(await complete(mergeSystem(len, { raw }), mergeBody(texts), { endpoint: ref.endpoint, model: ref.model || undefined, params: { max_tokens: cap + THINK_ROOM, temperature: 0.3 } }));
    // 合成一段：去掉可能的引子（「以下是合并后的摘要：」）、开头的序号 / 引号，多行接成一行
    const lines = out.split('\n').map(s => s.trim()).filter(Boolean);
    const text = (lines.length > 1 && /[:：]$/.test(lines[0]) ? lines.slice(1) : lines).join('')
        .replace(/^(?:[-*•]|\d+[.、)])\s*/, '').replace(/^["“「]|["”」]$/g, '').slice(0, cap);
    if (!text) throw new Error('压缩模型返回了空内容');
    return text;
}

/** 合并失败的原因（只在这次打开页面期间记着，不存盘）：有值时不再自动合并，等用户点「补全 / 重试」，免得每轮都白花一次额度 */
export const mergeWork = { error: null };

/**
 * 压缩前先过一遍发送侧正则，把预设要求隐藏的东西（思考块之类）去掉再交给压缩模型。
 * 回复开头的思考（<think>…</think>）先拆掉（pipeline.js promptContent，和发给聊天模型的同一条规则、同样在正则之前；开关关着 = 原文）：
 * 摘要不该记住角色的内心草稿，也不该让它挤占下面 8000 字的截断上限。已经压好的摘要不重压。
 */
function turnCleaner() {
    const scripts = allScripts();
    const ctx = macroContext(state.chat, structuredClone(state.variables));
    return m => runRegexScripts(promptContent(m), scripts, {
        placement: placementOf(m), isPrompt: true, depth: 0, substitute: t => substitute(t, ctx),
    }).trim().slice(0, 8000);
}

/**
 * 第 i 楼（一条回复）这一轮给压缩模型看的原文：这一轮的输入 + 回复，都过 clean（turnCleaner()）。逐轮压缩和合并请求里的失败轮共用。
 * 输入 = 紧挨在前面的那串用户输入。隐藏的也算（取材照原文压；隐藏只决定发不发，规则见 memory-fold.js 文件头「隐藏楼层」）
 */
function turnBody(i, clean, reply = clean(state.chat[i])) {
    const inputs = turnInputs(state.chat, i).map(j => clean(state.chat[j]));
    return (inputs.length ? `【${state.persona.name || 'User'} 的输入】\n${inputs.join('\n')}\n\n` : '')
        + `【${state.chat[i].name} 的回复】\n${reply}`;
}

/** 回复不到这么多字就不发请求，直接拿原文当摘要 */
const SHORT_REPLY = 60;

/** 压缩第 i 楼这一轮要不要真的发请求（队列据此决定要不要等间隔）。和 summarizeTurn 的判断一致 */
function turnSends(i) {
    try { return turnCleaner()(state.chat[i]).length >= SHORT_REPLY; } catch { return true; }
}

/** 压缩第 i 楼（一条回复）所在的这一轮，返回一句话 */
export async function summarizeTurn(i) {
    return (await summarizeTurnInfo(i)).line;
}

/** 同 summarizeTurn，另外告诉调用方有没有真的发请求（sent） */
async function summarizeTurnInfo(i) {
    const msg = state.chat[i];
    const clean = turnCleaner();
    const reply = clean(msg);
    if (reply.length < SHORT_REPLY) {
        // 本来就很短，不值得花一次调用。其中一种是「占位符」：原文只有几个字，显示时被正则换成一整张卡片
        // （比如开场白 【xxx的intro】 → 首页前端卡）。它没有剧情内容，记成 MEMORY_SKIP，不进记忆块。
        // 比的是去掉开头思考后的正文（displayText 也只显示正文；开关关着时两者都是原文，和以前一样）
        const shown = displayText(msg, i), body = displaySplit(msg).content;
        if (!reply || (shown !== body && shown.length > body.length * 5)) return { line: MEMORY_SKIP, sent: false };
        return { line: reply, sent: false };
    }
    // 下面给压缩模型的「当前表格」走 tablesOf，隐藏着的楼的表格改动已经跳过（和发给聊天模型的同一个规矩）
    const userName = state.persona.name || 'User';
    let body = turnBody(i, clean, reply);
    // 压缩用的「接口 + 模型」是「记忆」页选的（可以和聊天不是同一个接口）；claude-code 下 model '' = 默认模型，不传
    const ref = state.memory.modelRef ?? { endpoint: 'claude-code', model: 'haiku' };
    const len = summaryLenOf(state.memory);
    // 字数调大时截断上限跟着放宽（默认 60 字时是 200）；max_tokens 在它上面再加 THINK_ROOM 给思考留余地
    const cap = Math.max(200, len * 3);
    // 记忆表格（memory-table.js）：开关开着时同一次请求顺便填表——system 后面接填表说明，正文后面接「这一楼之前的表格」（带行号），
    // max_tokens 再加一份 TABLE_ROOM。开关关着时 system、正文、max_tokens 都和以前逐字相同（浏览器测试按 max_tokens 4200 认压缩请求）
    const withTable = tableOn();
    // 给压缩模型的「当前表格」和行号映射永远用完整的表（不受记忆页的行数上限修剪），模型写的行号才对得上 parseTableOps；
    // 行数上限只改填表说明里「最多 N 行」那两句
    const limits = cleanTableMax(state.memory?.tableMax);
    const before = withTable ? tablesOf(state.chat, i, TABLES, limits) : null;
    let system = memorySystem(len);
    if (withTable) {
        system += '\n' + tableInstructions(userName, before, TABLES, limits);
        body += '\n\n' + tablesForCompressor(before, userName);
    }
    const out = summaryOutput(await complete(system, body, { endpoint: ref.endpoint, model: ref.model || undefined, params: { max_tokens: cap + THINK_ROOM + (withTable ? TABLE_ROOM : 0), temperature: 0.3 } }));
    // 表格那一段（含没写标签的改动行）先拆出来，不让它被当成摘要；剩下的照旧：取第一行，万一模型先说了句「以下是摘要：」这样的引子，就跳过它。
    // 表格段写坏 / 没写：改动为空，只留摘要，不算失败。只有改动、没有摘要：照旧算「返回了空内容」失败（可重试）。
    // 模型写的行号在 parseTableOps 里按 before（这一楼之前的表格）换成行 id 再存
    const split = withTable ? splitTableOutput(out) : { summary: out, block: null };
    const lines = split.summary.split('\n').map(s => s.trim()).filter(Boolean);
    const line = (lines.find(s => !/[:：]$/.test(s)) ?? lines[0] ?? '')
        .replace(/^(?:[-*•]|\d+[.、)])\s*/, '').replace(/^["“「]|["”」]$/g, '').slice(0, cap);
    if (!line) throw new Error('压缩模型返回了空内容');
    // table：开关开着时才有这个键（数组，可能是空的 = 这一轮没有要改的）；关着时没有 = 不碰这一轮原有的 memoryTable
    return withTable ? { line, sent: true, table: parseTableOps(split.block, before, userName) } : { line, sent: true };
}

/** 记忆表格每张表的行数上限（用户手填，默认没有；读到时清一遍：坏值 / 不认识的表丢掉） */
const tableLimits = () => cleanTableMax(state.memory?.tableMax);

/** 记忆表格的开关（存在 state.memory.table，只认 true；默认不写） */
const tableOn = () => state.memory?.table === true;

/** 开了记忆表格时逐轮压缩的 max_tokens 再多给这么多（表格改动那一段的输出） */
const TABLE_ROOM = 500;

// ───────────── 压缩用的模型「现在能不能用」（只有网页版会拦；本地版照旧，失败就记失败） ─────────────
// 网页版里压缩用的引用默认指向 claude-code（网页版没有它）、或指向被删的接口、或没填模型名：这些都是「还没选好」，
// 不是「压缩失败」——所以不发请求、不往消息上记 memoryError，「记忆」页给一条提示，各轮显示「待压缩」。
// 判断依赖两件异步的事：后端种类（backendKind）和接口列表（启动时才读回来）。这两样没出结果前一律「等」，
// 绝不在这段时间里下结论（否则会把用户的接口误判成已删除，或者白白发一次必败的请求）。
let webMode = null;        // null = 后端还没判定；true = 网页版（direct）；false = 本地版
let retryWanted = false;   // 因为「还在等」而放弃过一次：条件满足后补跑一次
let paintHint = null;      // 「记忆」页当前挂着的提示更新函数（不重画整页，免得打断模型选择器的浮层）
backendKind().then(k => { webMode = k === 'direct'; settle(); }, () => { webMode = false; settle(); });
// 接口列表变了 → settle。不在模块顶层登记（onEndpointsChange 来自兄弟 ui 模块 model-picker.js，顶层调用违反循环依赖的规矩，2026-12-07 挪的）：
// 第一次问 memoryRefStatus 时登记一次。retryWanted / paintHint 都只在问过 memoryRefStatus 之后才会被设上，所以登记一定赶在需要之前；
// 登记早于这次读 endpointsLoading()，之后列表读回来一定会叫到 settle。
let endpointsHooked = false;
function hookEndpoints() {
    if (endpointsHooked) return;
    endpointsHooked = true;
    onEndpointsChange(() => settle());
}

/** 后端 / 接口列表有了新结果：补画提示；之前因为在等而放弃的压缩，现在补上 */
function settle() {
    paintHint?.();
    if (retryWanted && memoryRefStatus().state !== 'wait') { retryWanted = false; ensureMemories(); }
}

/** @returns {{state: 'ok'|'wait'|'no', reason?: string}} */
export function memoryRefStatus() {
    hookEndpoints();
    if (webMode === null || (webMode && endpointsLoading())) return { state: 'wait' };
    if (!webMode) return { state: 'ok' };
    // 保险箱这次没解锁（锁屏上跳过了，2026-12-11）：当成「没配好」——不发请求、不往消息上记失败，刷新解锁后照常补压
    if (vaultLocked()) return { state: 'no', reason: '这次没解锁 key（刷新页面，在锁屏上输入密码后才会压缩）' };
    const ref = state.memory.modelRef ?? { endpoint: 'claude-code', model: 'haiku' };
    const ep = endpointById(ref.endpoint);
    if (!ep) return { state: 'no', reason: refUnpicked(ref) ? '还没选摘要模型' : '摘要模型用的接口已被删除' };
    if (!ep.ready) return { state: 'no', reason: `摘要模型用的接口「${ep.name}」还没配置好` };
    if (!ref.model) return { state: 'no', reason: '还没选摘要模型' };
    return { state: 'ok' };
}

// 旧版本在「接口没配好」时给每一轮记过的失败原因（含旧的带命令行接口名字的文字）。这类不是真的压缩失败，
// 网页版里不显示、模型可用后自动清掉重试。不做存储迁移：读取 / 显示的地方认出来就处理，旧字段随下一次正常保存更新。
const STALE_CONFIG_ERR = /Claude Code|claude 可执行|Codex|还没选聊天用的接口|还没选接口|找不到这个接口|还没配置好|没有选择模型/;
// 带「上游」二字的是接口真的回了报错（「上游返回 HTTP…」「上游报错…」「读取上游响应失败…」），原文是对方写的，
// 里面可能恰好有 Claude Code / Codex 字样（比如转卖订阅的中转）。这种是真失败：照常显示，不自动清掉重试，免得每轮都白花一次额度。
const staleErr = msg => webMode === true && typeof msg.memoryError === 'string'
    && !msg.memoryError.includes('上游') && STALE_CONFIG_ERR.test(msg.memoryError);

// ───────────── 请求队列（规矩见 src/memory-queue.js 文件头） ─────────────
// 逐轮压缩和合并都走同一个队列：一次只发一个，前一个结束后隔 2 秒再发下一个；连续失败 3 次整体停下，点「补全 / 重试」再继续。

/** 队列的可调参数。测试里改小 gapMs（页面里 (await import('/src/ui/memory.js')).memoryTuning.gapMs = 50），不然浏览器测试要等很久 */
export const memoryTuning = { gapMs: MEMORY_REQUEST_GAP_MS, maxFails: MEMORY_MAX_FAILS };
export { MEMORY_REQUEST_GAP_MS, MEMORY_MAX_FAILS } from '../memory-queue.js';

let runEpoch = -1;        // 这次运行开始时的存档 epoch：切走了就停（新存档的压缩等它自己的下一次触发）
let lastMerge = null;     // 上一件做完的活是合并、并且写进去了：{objs: 成员的消息对象, fp: 指纹}。防同一组反复被挑中（见 nextJob）
let paintQueue = null;    // 「记忆」页当前挂着的队列状态行的更新函数

const queue = createMemoryQueue({
    begin: () => { runEpoch = persist.epoch; if (canWrite()) tidyMerged(); },
    end: () => { if (persist.epoch === runEpoch && state.memory?.enabled && canWrite()) tidyMerged(); ui.memoryPending = null; },
    allowed: queueAllowed,
    jobFor: msg => { const i = state.chat.indexOf(msg); return i >= 0 && pendingAt(i) ? turnJob(i) : null; },
    nextJob,
    exec: job => (job.kind === 'turn' ? summarizeOne(job) : mergeOne(job)),
    gapMs: () => memoryTuning.gapMs,
    maxFails: () => memoryTuning.maxFails,
    onChange: () => paintQueue?.(),
});

/** 兼容旧名字：浏览器测试用 memoryWork.running 等「压缩做完」。running = 队列在跑（含等间隔）；queue 是队列本身的状态 */
export const memoryWork = {
    get running() { return queue.state.running; },
    get queue() { return queue.state; },
    idle: () => queue.idle(),
};

/** 这个标签页现在能不能写（只读、停止保存、恢复备份中都不行：结果反正存不下来，就不发请求） */
const canWrite = () => !persist.readOnly && !persist.stopped && !restoreActive();

/** 第 i 楼是不是一条要压缩的回复（memory-fold.js turnPending；正在流式输出的最后一楼先不碰） */
const pendingAt = i => turnPending(state.chat, i) && !(ui.busy && i === state.chat.length - 1);

const turnJob = i => ({ kind: 'turn', key: state.chat[i], msg: state.chat[i], sends: turnSends(i) });

/** 队列每挑一件活之前问：还能不能接着发 */
function queueAllowed() {
    if (!state.memory?.enabled || !canWrite() || persist.epoch !== runEpoch) return false;
    // 压缩用的引用还指向内置接口、而列表里没有它（网页版：默认值是 Claude Code，网页版没有）→ 等于还没选接口：不发请求、不记失败
    if (refUnpicked(state.memory.modelRef ?? { endpoint: 'claude-code' })) return false;
    const status = memoryRefStatus();
    if (status.state === 'wait') { retryWanted = true; return false; }   // 后端 / 列表还没出结果：出了结果会补跑（settle）
    return status.state === 'ok';                                        // 'no'：没选好，等用户选完（选择器的 onChange 会触发）
}

/** 下一件活：先把还没有摘要的轮逐条压完（从最老的开始），都压好了再看要不要合并 */
function nextJob() {
    const i = state.chat.findIndex((_, k) => pendingAt(k));
    if (i >= 0) return turnJob(i);
    if (mergeWork.error) return null;
    const group = nextMergeGroup(state.chat, foldMem(), mergeEveryOf(state.memory));
    if (!group) return null;
    // 防御（复核提的）：上一件活就是合并这同一组、而且写进去了，这一组却又被挑中——说明写下的段没能被读出来（mergedSegments 不认它）。
    // 有了队列也只是每 2 秒一个，但这种请求永远白发：停下合并、记日志，等用户点「补全 / 重试」
    if (lastMerge && lastMerge.objs.length === group.length && group.every((k, n) => state.chat[k] === lastMerge.objs[n])
        && mergeFingerprint(state.chat, group) === lastMerge.fp) {
        console.error('外置记忆：同一组合并连续被选中两次（上一次写下的段没能被读出来），已停下合并', group);
        mergeWork.error = '合并结果写下后没能读出来，已停下（详情见浏览器控制台）';
        lastMerge = null;
        renderMemoryIfActive();
        return null;
    }
    return { kind: 'merge', key: 'merge:' + group.join(','), members: group, sends: true };
}

/**
 * 有要压的就开始（已经在跑就让它结束后再看一眼）。各处在「可能多了要压的东西」时调：回复写完、换候选、编辑、开开关、选好模型……
 * 连续失败停下之后不会自己继续，要点「补全 / 重试」（resumeMemories）。
 */
export function ensureMemories() {
    if (!state.memory?.enabled || !canWrite()) return Promise.resolve();
    // 模型可用了：之前因为「没配好」记下的旧错误清掉，让它们和别的待压缩轮次一起重试
    if (memoryRefStatus().state === 'ok') {
        const stale = state.chat.filter(m => m.role === 'assistant' && !m.memory && staleErr(m));
        if (stale.length) { for (const m of stale) delete m.memoryError; save(); renderMemoryIfActive(); }
    }
    return queue.kick();
}

/** 「补全 / 重试」：清掉失败记录和停下的状态，接着来 */
export function resumeMemories() {
    if (!canWrite()) return Promise.resolve();
    // 已经算进一段待换上的合并段里的失败轮不重压：它的原文已经在那一段里了，清掉失败记录反而会让那一段对不上、作废重来
    const inSeg = new Set(mergedSegments(state.chat).segs.flatMap(s => s.members));
    state.chat.forEach((m, i) => { if (m.role === 'assistant' && !inSeg.has(i)) delete m.memoryError; });
    mergeWork.error = null;
    lastMerge = null;
    save();
    return queue.resume();
}

/** 「记忆」页某一行的「重压」：这一条排到最前 */
function redoFirst(msg) {
    lastMerge = null;
    if (!canWrite()) return Promise.resolve();
    const run = queue.prioritize(msg);
    return queue.state.halted ? queue.resume() : run;   // 连续失败停下了：用户手动点了，就接着来（这一条在最前）
}

/** 队列状态行的数字：待压缩几轮、待合并几组（照现在的样子数） */
export function memoryQueueCounts() {
    let turns = 0;
    for (let i = 0; i < state.chat.length; i++) {
        const m = state.chat[i];
        // 旧的「接口没配好」错误（staleErr）在列表里也显示成「待压缩」，这里一起数
        if (pendingAt(i) || (m.role === 'assistant' && staleErr(m) && !m.memory && !coveredByMerge(m) && !turnFullyHidden(state.chat, i) && !isMemoryRaw(m))) turns++;
    }
    const merges = mergeWork.error ? 0 : mergeGroups(state.chat, foldMem(), mergeEveryOf(state.memory)).length;
    return { turns, merges };
}

/** 合并段的兜底和收尾：坏段 / 孤儿标记清掉（normalizeMerged），已经用上的段换上（commitMerged，不改发出去的内容） */
function tidyMerged() {
    const bad = normalizeMerged(state.chat);
    const n = state.memory?.enabled ? commitMerged(state.chat, foldMem()) : 0;
    if (!bad && !n) return;
    save();
    if (bad && !ui.busy && !ui.previewIsSent) refreshPreview();
    renderMemoryIfActive();
}

/**
 * 合并一组（job.members = 楼层号，旧 → 新）。和 summarizeOne 一样核对迟到的结果：成员的原文、输入、摘要行、范围里的回复
 * 任何一样变了（mergeFingerprint），或者其中有楼已经进了别的段，就不写；切走存档后按「那时的卡 / 存档」写回存储（同样先核对）。
 * @returns {Promise<{sent: boolean, outcome: 'ok'|'fail'|'stop', error?: string}>}
 */
async function mergeOne({ members }) {
    lastMerge = null;
    const snap = mergeFingerprint(state.chat, members);
    const objs = members.map(k => state.chat[k]);
    const epoch = persist.epoch;
    let text;
    try {
        // 压缩失败的轮没有摘要，给它这一轮的原文（memory-fold.js 文件头「压缩失败的轮」），取材和逐轮压缩一样（turnBody）；没有失败轮时请求和以前逐字相同
        const raw = members.some(k => turnFailed(state.chat[k]));
        const clean = raw ? turnCleaner() : null;
        const texts = members.map(k => (turnFailed(state.chat[k]) ? mergeRawRow(turnBody(k, clean)) : state.chat[k].memory)).filter(t => t !== MEMORY_SKIP);
        text = await mergeRows(texts, { raw });
    } catch (e) {
        // 压缩期间用户把接口删了 / 清了模型：不算合并失败，停下（选好后会再触发）
        if (memoryRefStatus().state === 'no') { renderMemoryIfActive(); return { sent: true, outcome: 'stop' }; }
        mergeWork.error = String(e.message ?? e).slice(0, 300);
        renderMemoryIfActive();
        return { sent: true, outcome: 'fail', error: mergeWork.error };
    }
    if (!mergeEveryOf(state.memory) || !state.memory.enabled) { renderMemoryIfActive(); return { sent: true, outcome: 'stop' }; }   // 等结果期间关掉了：不写
    const taken = chat => mergedSegments(chat).segs.some(s => s.members.some(k => members.includes(k)));
    const write = chat => {
        if (!Array.isArray(chat) || mergeFingerprint(chat, members) !== snap || taken(chat)) return false;
        applyMerge(chat, members, text, foldMem());
        return true;
    };
    if (persist.epoch !== epoch) {
        const { cardId, chatId } = idsOfEpoch(epoch);
        if (cardId && chatId && cardId === persist.cardId && chatId === persist.chatId) {
            if (write(state.chat)) save();
        } else if (cardId && chatId) {
            await patchStoredChat(cardId, chatId, rec => write(rec.messages)).catch(e => console.error('补写合并段失败', e));
        }
        renderMemoryIfActive();
        return { sent: true, outcome: 'ok' };   // 队列下一圈问 allowed() 时发现换了存档，自己停下
    }
    if (write(state.chat)) {
        save();
        // 写下的段要能马上读出来（读不出来 = 这一组下一圈还会被挑中，见 nextJob 的防御）
        if (!mergedSegments(state.chat).segs.some(s => s.anchor === members.at(-1) && s.members.length === members.length)) {
            console.error('外置记忆：合并段写下后读不出来', members, state.chat[members.at(-1)]?.memoryMerged);
        }
        lastMerge = { objs, fp: mergeFingerprint(state.chat, members) };
    }
    // 对不上就不写：下一圈按现在的样子重新挑一组
    renderMemoryIfActive();
    return { sent: true, outcome: 'ok' };
}

/**
 * 压缩一轮（job.msg 是这一轮的回复），写回（含迟到结果的核对）。
 * @returns {Promise<{sent: boolean, outcome: 'ok'|'fail'|'stop', error?: string}>}  stop = 接口没选好（不算失败）
 */
async function summarizeOne({ msg }) {
    lastMerge = null;
    const i = state.chat.indexOf(msg);
    if (i < 0 || !pendingAt(i)) return { sent: false, outcome: 'ok' };
    const snapshot = msg.content;
    // 这一轮输入的快照：压缩期间编辑了它的输入，结果就和这一轮现在的原文对不上了，丢掉重压
    // （按传进来的聊天数组算：切走之后要拿别的数组——重新读出来的 state.chat、存储里的记录——来比）
    const inputsIn = (chat, k) => JSON.stringify(turnInputs(chat, k).map(j => chat[j].content));
    const inputsOf = k => inputsIn(state.chat, k);
    const inputsSnap = inputsOf(i);
    const epoch = persist.epoch;   // 压缩要等好几秒，期间可能切到别的存档
    ui.memoryPending = msg;
    renderMemoryIfActive();
    /** 把结果写到一条消息上：原文在压缩期间被改过（或已经有了摘要）就作废，下一圈重来。隐藏标记不管（隐藏不碰记忆） */
    let apply, sent, outcome = 'ok', error;
    try {
        const r = await summarizeTurnInfo(i);
        sent = r.sent;
        apply = m => {
            if (m.content !== snapshot || m.memory || coveredByMerge(m)) return false;
            m.memory = r.line;
            delete m.memoryError;
            // 记忆表格：这一次带了表格（开关开着、真的发了请求）才动 memoryTable——有改动就整份换成这次的，没有就删键（默认不写）。
            // 没带（开关关着、短回复不发请求）就不碰：关掉开关不该让以前填好的表格丢掉
            if (r.table) { if (r.table.length) m.memoryTable = r.table; else delete m.memoryTable; }
            return true;
        };
    } catch (e) {
        sent = true;
        // 压缩期间用户把接口删了 / 清了模型：这不是这一轮的错，别记失败，停下（选好后会再触发）
        if (memoryRefStatus().state === 'no') { ui.memoryPending = null; renderMemoryIfActive(); return { sent, outcome: 'stop' }; }
        error = String(e.message ?? e).slice(0, 300);
        outcome = 'fail';
        apply = m => { if (m.content !== snapshot || m.memory || coveredByMerge(m)) return false; m.memoryError = error; return true; };
    }
    ui.memoryPending = null;
    if (persist.epoch !== epoch) {
        // 已经切走了：msg 是旧存档里的对象，改它不会被保存。按「那时的卡 / 存档 + 楼层号 + 原文 + 这一轮的输入」写回原来的存档
        // （队列下一圈发现换了存档就停下，新存档的压缩等它自己的下一次触发）。输入和当前存档那条路一样要核对：
        // 切走前（或在别的标签页里）改了这一轮的输入，结果就和这一轮现在的样子对不上了，不写
        const { cardId, chatId } = idsOfEpoch(epoch);
        const fits = chat => Array.isArray(chat) && chat[i] && inputsIn(chat, i) === inputsSnap;
        if (cardId && chatId && cardId === persist.cardId && chatId === persist.chatId) {
            // 又切回来了：state.chat 是重新读出来的新对象
            if (fits(state.chat) && apply(state.chat[i])) save();
        } else if (cardId && chatId) {
            // 存档要是已经被删了，patchStoredChat 什么都不写（不会把它复活）
            await patchStoredChat(cardId, chatId, rec => (fits(rec.messages) ? apply(rec.messages[i]) : false)).catch(e => console.error('补写记忆失败', e));
        }
        renderMemoryIfActive();
        return { sent, outcome, error };
    }
    const k = state.chat.indexOf(msg);
    if (k >= 0 && inputsOf(k) === inputsSnap) apply(msg);   // 对不上就不写，下一圈按现在的输入重压
    save();
    if (!ui.busy && !ui.previewIsSent) refreshPreview();
    renderMemoryIfActive();
    return { sent, outcome, error };
}

export function renderMemoryIfActive() {
    if ($('#tabs button.active')?.dataset.tab === 'memory') renderMemoryTab();
}

export function renderMemoryTab() {
    hookEndpoints();   // 提示（paintHint）要跟着接口列表变；memoryRefStatus 里也会登记，这里只是保险
    const tab = $('#tab-memory');
    const m = state.memory;
    const { cut } = foldChat(state.chat);
    const turns = state.chat.map((msg, i) => ({ msg, i })).filter(x => x.msg.role === 'assistant');
    const changed = () => { save(); ui.previewIsSent = false; refreshPreview(); renderMemoryTab(); };
    // 只读标签页 / 已停止保存：会触发压缩 / 合并请求的控件禁用（结果反正存不下来）
    const locked = persist.readOnly || persist.stopped;
    const lockedTitle = '这个标签页是只读的（见页面顶上的说明）';

    // 压缩用的模型还不能用（只有网页版会有）：开关旁一个小徽章 + 设置区下面一条提示。不重画整页，只切显示（见 paintHint）
    const enabledBadge = h('span', { class: 'badge bad', id: 'mem-unusable-badge', hidden: true, title: '外置记忆开着，但摘要模型还没选好，现在不会压缩' }, '开着，但还不能用');
    const unusableNote = h('div', { class: 'log-line warn', id: 'mem-unusable', hidden: true, style: 'margin-bottom:8px' });
    paintHint = () => {
        if (!enabledBadge.isConnected) { paintHint = null; return; }   // 这一页已经被别的内容换掉了
        const s = memoryRefStatus();
        const bad = m.enabled && s.state === 'no';
        enabledBadge.hidden = unusableNote.hidden = !bad;
        if (bad) unusableNote.textContent = `${s.reason}：在上面选一个接口和模型，之后的回复才会被压成摘要；已有的回复会在选好后自动补压。`;
    };
    // 队列状态（src/memory-queue.js）：一行短字「待压缩 37 · 待合并 2」，全做完就不显示；连续失败停下时另一行写原因。
    // 队列每做完一件活就更新（paintQueue），不重画整页
    const queueLine = h('div', { class: 'dim', 'data-fk': 'mem-queue', hidden: true });
    // 平时不带 log-line error（页面上别处按这个类找「有没有红色错误行」），停下时才加上
    const haltedLine = h('div', { 'data-fk': 'mem-queue-halted', hidden: true });
    paintQueue = () => {
        if (!queueLine.isConnected) { paintQueue = null; return; }
        const { turns: nt, merges: nm } = memoryQueueCounts();
        const parts = [];
        if (nt) parts.push(`待压缩 ${nt}`);
        if (nm) parts.push(`待合并 ${nm}`);
        queueLine.textContent = parts.join(' · ');
        queueLine.hidden = !m.enabled || !parts.length;
        const halt = queue.state.halted;
        haltedLine.hidden = !m.enabled || !halt;
        haltedLine.className = haltedLine.hidden ? '' : 'log-line error';
        if (halt) haltedLine.textContent = `连续 ${halt.count} 次失败，已暂停${halt.reason ? '：' + halt.reason : ''}`;
    };
    queueMicrotask(() => { paintHint?.(); paintQueue?.(); });   // 节点还没挂上页面，下一拍再画
    // 带边框的框：框头是开关，框里是全部设置和操作；关着就折叠（只剩框头）。摘要列表在框外
    const box = h('div', { class: 'mem-box' + (m.enabled ? ' on' : ''), id: 'mem-box' },
        h('div', { class: 'mem-box-head' },
            h('label', { class: 'inline' }, h('input', { type: 'checkbox', id: 'mem-enabled', checked: m.enabled, disabled: locked, title: locked ? lockedTitle : null, onchange: e => { m.enabled = e.target.checked; changed(); if (m.enabled) ensureMemories(); } }), '启用外置记忆'),
            enabledBadge),
        h('div', { class: 'mem-box-body', id: 'mem-box-body', hidden: !m.enabled },
            h('div', { class: 'summary' },
                h('label', { class: 'inline' }, '摘要模型',
                    (() => {
                        const pk = h('span', { class: 'model-picker' });
                        // 选好之后：补提示，并触发一次补压（之前「待压缩」的轮次）。不重画整页：onChange 之后选择器还要自己打开模型面板
                        renderModelPicker(pk, { value: m.modelRef ?? { endpoint: 'claude-code', model: 'haiku' }, onChange: ref => { m.modelRef = ref; save(); paintHint?.(); if (webMode === true) ensureMemories(); } });   // 本地版行为不变：选完不自动补压
                        return pk;
                    })(),
                    h('span', { class: 'dim' }, '推荐便宜模型')),
                h('label', { class: 'inline', title: '最近这么多条照发原文，更早的换成摘要' }, '保留最近',
                    h('input', { type: 'number', min: 0, value: m.keep, style: 'width:4.5em', onchange: e => { m.keep = Math.max(0, Number(e.target.value) || 0); changed(); } }), '条原文'),
                // 每条摘要的目标字数（写进压缩提示词，memory-fold.js summaryLenOf）。默认 60 时不写字段；只影响之后压的，已有摘要不作废
                h('label', { class: 'inline', title: '每条摘要的目标字数。留空 = 默认 ' + MEMORY_SUMMARY_LEN_DEFAULT + '。只影响之后压的摘要，已有的不会重压' }, '摘要字数',
                    h('input', { type: 'number', id: 'mem-summary-len', min: 1, max: MEMORY_SUMMARY_LEN_MAX, step: 1, placeholder: String(MEMORY_SUMMARY_LEN_DEFAULT),
                        value: m.summaryLen !== undefined && summaryLenOf(m) !== MEMORY_SUMMARY_LEN_DEFAULT ? summaryLenOf(m) : '', style: 'width:5em',
                        onchange: e => {
                            const raw = e.target.value.trim();
                            const n = Number(raw);
                            if (!raw || !Number.isInteger(n) || n < 1 || n === MEMORY_SUMMARY_LEN_DEFAULT) delete m.summaryLen;
                            else m.summaryLen = Math.min(n, MEMORY_SUMMARY_LEN_MAX);
                            save(); renderMemoryTab();   // 不走 changed()：它会刷新拼装预览，而字数不影响发给聊天模型的内容
                        } })),
                // 记忆再压缩（memory-fold.js 文件头「合并段」）：留空 / 0 = 不做，不写字段。改了不动已有的合并段，只影响之后的合并。
                // 不走 changed()：合并的结果要等下一批原文换成摘要时才换上，改设置这一刻发出去的内容不变
                h('label', { class: 'inline', title: `留空或 0 = 不做；最少 ${MERGE_EVERY_MIN}、最多 ${MERGE_EVERY_MAX}。已经合并的不受影响` }, '每',
                    h('input', { type: 'number', id: 'mem-merge-every', min: 0, max: MERGE_EVERY_MAX, step: 1, disabled: locked,
                        value: mergeEveryOf(m) || '', style: 'width:4.5em',
                        onchange: e => {
                            const raw = e.target.value.trim();
                            const n = Number(raw);
                            if (!raw || !Number.isInteger(n) || n < 1) delete m.mergeEvery;
                            else m.mergeEvery = Math.min(Math.max(n, MERGE_EVERY_MIN), MERGE_EVERY_MAX);
                            save(); renderMemoryTab(); ensureMemories();
                        } }),
                    '条记忆再次压缩'),
                // 记忆表格（memory-table.js）：开着时压缩模型每轮顺便填表、表格单独一条插在最后一条消息之前发给聊天模型。默认关、关着不写字段。
                // 改了只影响之后的压缩（已经压好的轮不补填，想补就点那一行的「重压」）；发送内容跟着变，所以走 changed() 刷新拼装预览
                ),
            unusableNote,
            // 「待压缩 / 待合并」在左，「补全 / 重试」在这一行最右（2026-12-11 用户定）；队列空着时这一行只剩按钮
            h('div', { class: 'mem-queue-row' }, queueLine,
                h('button', { 'data-fk': 'mem-retry', disabled: locked, title: locked ? lockedTitle : '压缩还没有摘要的轮次，并重试失败的', onclick: () => { resumeMemories(); renderMemoryTab(); } }, '补全 / 重试')),
            haltedLine,
            mergeWork.error ? h('div', { class: 'log-line error', 'data-fk': 'mem-merge-error' }, `合并失败：${mergeWork.error}`) : null));
    // 记忆表格的框（2026-12-11 用户定）：在外置记忆的框下面、同款——框头是勾选，勾了才展开，里面是各张表。外置记忆关着时不出现（表格靠压缩填）。
    // 改了只影响之后的压缩（已经压好的轮不补填，想补就点那一行的「重压」）；发送内容跟着变，所以走 changed() 刷新拼装预览
    const tableOn = m.table === true;
    const tableBox = !m.enabled ? null : h('div', { class: 'mem-box' + (tableOn ? ' on' : ''), id: 'mem-table-box' },
        h('div', { class: 'mem-box-head' },
            h('label', { class: 'inline', title: `开着时，压缩模型每轮顺便把要点整理进表格（${TABLES.map(t => t.name).join('、')}）；表格单独一条、放在最后一条消息之前发给聊天模型。已经压好的轮不会补填` },
                h('input', { type: 'checkbox', id: 'mem-table', checked: tableOn, disabled: locked, title: locked ? lockedTitle : null,
                    onchange: e => { if (e.target.checked) m.table = true; else delete m.table; changed(); } }), '记忆表格'),
            ...(tableOn ? tableImportControls(locked ? lockedTitle : null, changed) : [])),
        tableOn ? h('div', { class: 'mem-box-body mem-table-body' }, tablesSection(locked ? lockedTitle : null, changed)) : null);
    const kids = [
        box,
        tableBox,
        m.enabled ? null : h('div', { class: 'dim', style: 'margin-bottom:8px' }, '已关闭：所有楼层照发原文，回复后也不再压缩。已有的摘要会留着。'),
    ].filter(Boolean);
    // 失败的轮：表格行里只留「失败」标记，原因在这里统一说一次（同样的原因每行重复一大句太吵）。
    // 判定和行里的「失败」标记一致：有 memoryError、不是旧的「接口没配好」（staleErr 当待压缩）、不在压缩中
    // 已经并进一段的（待换上期间失败记录还在）那一行显示的是「已合并」，这里也不数
    const segs = mergedSegments(state.chat).segs;
    const segOf = new Map();
    for (const s of segs) for (const k of s.members) segOf.set(k, s);
    const failed = turns.filter(({ msg, i }) => msg.memoryError && !staleErr(msg) && ui.memoryPending !== msg && !segOf.has(i));
    if (failed.length) {
        const reasons = [...new Set(failed.map(({ msg }) => String(msg.memoryError)))];
        const shown = reasons.slice(0, 3).join('；') + (reasons.length > 3 ? ' 等' : '');
        kids.push(h('div', { class: 'log-line warn', 'data-fk': 'mem-fail-summary', style: 'margin-bottom:8px' }, `有 ${failed.length} 轮压缩失败：${shown}`));
    }
    if (!turns.length) {
        kids.push(h('div', { class: 'empty' }, '还没有回复。每次回复结束后，会在后台把这一轮压成一句话。'));
        return void mountMemoryTab(tab, kids);
    }
    // 合并段（memory-fold.js 文件头「合并段」）：一段只占一行（排在它第一条成员的位置），被它覆盖的轮不再各占一行。
    // 待换上的段（成员的行还在、还照常按行发）也显示成一行「已合并」，提示里说明什么时候换上（segs / segOf 上面算好了）
    // 「原文改过」（memory-fold.js 文件头「原文改过」）：这一轮（这一段里有一轮）压好之后原文被手动改过，摘要没跟着更新。
    // 只是提示，不影响发送、不触发重压；改这一行的摘要或点「重压」就消失。没有标记的行和以前完全一样
    const staleBadge = what => h('span', { class: 'badge', 'data-fk': 'mem-stale',
        title: `${what}的原文在压缩之后改过，摘要没有跟着更新；需要的话点「重压」或直接改摘要` }, '原文改过');
    // 「这一轮发原文」（memory-fold.js 文件头）：每一轮那一行的状态标识点一下 = 在「发摘要 / 照现有规则」和「固定发原文」之间切换。
    //   - 标上：写 memoryRaw = true。摘要（有的话）不删；没摘要的不再自动压缩；在切点之前的这一轮改发原文。
    //   - 取消：删键。有摘要的立刻回到用摘要（不重压、不发请求）；没摘要的回到待压缩，照常排队（ensureMemories）。
    //   - 正在生成 / 正在切换存档（旧画面）/ 恢复中 / 停止保存 / 只读：不改，给出和隐藏楼层同一套拒绝提示（chat.js chatWriteBlocked）。
    // 标识本身用现成的 .badge，加 role=button 让它能点、能用键盘；原来标识上没有点击功能（重压在右边的「↻」），所以不冲突
    const epoch = persist.epoch;
    const toggleRaw = msg => {
        const why = chatWriteBlocked(epoch, '切换这一轮发原文还是发摘要');
        if (why === '') return;                       // 旧画面 / 正在切换：静默不做（同编辑、隐藏）
        if (why) { toast(why, 'error'); return; }
        if (state.chat.indexOf(msg) < 0) return renderMemoryTab();
        if (isMemoryRaw(msg)) delete msg.memoryRaw; else msg.memoryRaw = true;
        changed();
        if (!isMemoryRaw(msg)) ensureMemories();      // 没摘要的回到待压缩：照常排队（有摘要的什么都不发）
    };
    const rawToggle = (badge, msg, raw, folded) => {
        const has = typeof msg.memory === 'string' && msg.memory !== '';
        const tip = raw
            ? (has ? '这一轮手动设成了发原文：摘要留着但不发。点一下改回发摘要' : '这一轮手动设成了发原文：不会自动压缩。点一下恢复正常（之后会自动压缩，压好后折叠时发摘要）')
            : (folded ? '现在发的是摘要。' : '') + '点一下：这一轮固定发原文（即使有摘要也发原文，也不再自动压缩；摘要留着，再点一下就换回来）';
        badge.title = (badge.title ? badge.title + '\n' : '') + (locked ? lockedTitle : tip);
        badge.setAttribute('role', 'button');
        badge.setAttribute('tabindex', '0');
        badge.setAttribute('aria-pressed', String(raw));
        badge.dataset.fk = 'mem-mode';
        badge.addEventListener('click', () => toggleRaw(msg));
        badge.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRaw(msg); } });
    };
    // 手改摘要（每一轮的、合并段的共用）：点摘要弹出页内弹框，一个大一点的多行框。
    // 取消 / 点外面 / Esc / 后退 = 不改；没变化不写；保存前重新核对前置条件（和 toggleRaw 同一套拒绝）和"弹框开着期间摘要被重压 / 删掉"。
    // current = 打开时的文字；now() = 保存时这条摘要现在的文字（undefined = 已不在）；apply(v) = 原来的保存路径（v 已去首尾空白，空 = 清空）
    const editSummary = async (current, now, apply) => {
        const block = () => { const why = chatWriteBlocked(epoch, '编辑摘要'); if (why === '') return true; if (why) { toast(why, 'error'); return true; } return false; };
        if (block()) return;
        const text = await askText({ title: '编辑摘要', value: current, rows: 9, hint: '清空 = 这一轮 / 这一段回到待压缩；写成「-」表示这一轮不进记忆块。',
            fk: 'mem-edit-dialog', textFk: 'mem-edit-text', okFk: 'mem-edit-ok', cancelFk: 'mem-edit-cancel', panelClass: 'ph-chat-dlg mem-edit-dlg' });
        if (text === null) return;
        const v = text.trim();
        if (v === current.trim()) return;
        if (block()) return;
        if (now() === undefined || now() !== current) { toast('这一条摘要在你编辑期间变了，没有保存', 'error'); return renderMemoryTab(); }
        apply(v);
    };
    const segRow = s => {
        const anchorMsg = state.chat[s.anchor];
        const redo = () => { const a = state.chat.indexOf(anchorMsg); if (a >= 0) dissolveMerged(state.chat, a); };
        const orig = s.members.reduce((n, k) => n + state.chat[k].content.length, 0);
        // 只读的一行预览，点一下弹出页内弹框改（editSummary）；不在这一行里就地编辑
        const input = h('input', { class: 'mem', value: s.text, readOnly: true, style: 'cursor:pointer','data-fk': 'mem-merged-text',
            title: `这 ${s.members.length} 轮的摘要合并成的一段（点一下编辑；清空 = 作废这一段，回到逐轮压缩）`,
            onclick: () => editSummary(s.text, () => anchorMsg.memoryMerged?.text, v => {
                if (!anchorMsg.memoryMerged) return renderMemoryTab();
                // 改了段的文字 = 用户手动更新了这一段：成员上的「原文改过」一起清掉。清空 = 拆段（已换上的段拆的时候标记一起清，见 dissolve）
                if (v) { anchorMsg.memoryMerged = { ...anchorMsg.memoryMerged, text: v }; clearSegmentStale(state.chat, s); }
                else { redo(); setTimeout(() => redoFirst(state.chat[s.members[0]]), 0); }
                changed();
            }) });
        // 隐藏（memory-fold.js 文件头「隐藏楼层」）：成员全隐藏 = 这一段不发；只隐藏了一部分 = 段没法拆开，整段照发，标出其中几轮隐藏着。
        // 整段不发：只让这一行变灰（mem-hidden-row，和逐轮的隐藏行同一个样子），不另加徽标（2026-12-11 用户定：变灰就够了），说明放在行的 title。
        // 部分隐藏：这一行不变灰（整段照发），「其中 N 轮已隐藏」是唯一的提示。字数那一列按实际发的算：整段不发 → 0
        const nHid = segmentHiddenCount(state.chat, s), allHid = segmentWithheld(state.chat, s);
        const hidBadge = !nHid || allHid ? null
            : h('span', { class: 'badge', 'data-fk': 'mem-seg-hidden', title: `其中 ${nHid} 轮已隐藏，但这一段是一整段文字、没法只去掉那几轮，所以仍会整段发给模型（全部隐藏才不发）` }, `其中 ${nHid} 轮已隐藏`);
        return h('tr', { class: [s.pending || allHid ? '' : 'hit', allHid ? 'mem-hidden-row' : ''].filter(Boolean).join(' '), 'data-fk': 'mem-merged-row',
            title: allHid ? '这一段的轮都隐藏着：整段不发给模型（段的文字留着，取消隐藏就回来）' : null },
            h('td', { class: 'dim mono' }, `${segmentStart(state.chat, s)}–${s.anchor}`),
            // 合并段里的轮不能单独切成发原文（段是一整段文字，没法只拿掉其中一轮；memory-fold.js 文件头「这一轮发原文」）：这个标识不可点
            h('td', null, h('span', { class: 'badge on', 'data-fk': 'mem-merged-badge', title: (s.pending ? '已合并，下一批原文换成摘要时一起换上（免得多打断一次缓存）' : `${s.members.length} 轮的摘要已合并成这一段`)
                + '。合并进一段的轮不能单独切换成发原文；要发原文，先点右边的「↻」把这一段拆回逐轮' }, '已合并'),
                segmentStale(state.chat, s) ? staleBadge('这一段里有一轮') : null, hidBadge),
            h('td', { style: 'width:100%' }, input),
            h('td', { class: 'dim', title: allHid ? '整段不发：发出去的是 0 字' : null }, `${orig}→${allHid ? 0 : s.text.length}`),
            h('td', null, h('button', { class: 'ghost', 'data-fk': 'mem-merged-redo', title: locked ? lockedTitle : '重压：作废这一段，这几轮回到逐轮压缩', disabled: locked,
                onclick: () => { const first = state.chat[s.members[0]]; redo(); changed(); redoFirst(first); } }, '↻')));
    };
    const rows = turns.filter(({ i }) => !segOf.has(i) || segOf.get(i).members[0] === i).map(({ msg, i }) => {
        if (segOf.has(i)) return segRow(segOf.get(i));
        const pending = ui.memoryPending === msg;
        const input = h('input', { class: 'mem', value: msg.memory ?? '', readOnly: true, style: 'cursor:pointer',placeholder: pending ? '压缩中…' : '（还没有摘要，点一下可以手写）',
            title: msg.memory === MEMORY_SKIP ? '「-」表示这一轮没有值得记的内容，不会进记忆块（点一下编辑）' : '点一下编辑；写成「-」可以让这一轮不进记忆块',
            // 手动改了摘要（含清空、改成「-」）：「原文改过」的提示就不用了
            onclick: () => editSummary(msg.memory ?? '', () => msg.memory ?? '', v => {
                if (state.chat.indexOf(msg) < 0) return renderMemoryTab();
                delete msg.memoryStale; if (v) { msg.memory = v; delete msg.memoryError; } else delete msg.memory; changed();
            }) });
        // 回复隐藏着（memory-fold.js memoryWithheld，文件头「隐藏楼层」，2026-12-11）：摘要照常列出、能改，但不发给模型——
        // 这一行变灰（mem-hidden-row；有摘要的、没摘要的整轮隐藏行都一样），不另加徽标（2026-12-11 用户定：变灰就够了），说明放在行的 title。
        // 隐藏的回复在切点之后也不发原文，不显示「原文发送」。字数那一列按实际发的算：摘要不发 → 0。
        // 只隐藏了这一轮的用户输入、回复没隐藏：摘要照发，这一行不标（隐藏标记在聊天区那一楼上看得到）
        const hid = memoryWithheld(msg), wholeHidden = turnFullyHidden(state.chat, i);
        const hasSum = typeof msg.memory === 'string' && msg.memory !== '' && msg.memory !== MEMORY_SKIP;
        // 「这一轮发原文」（memory-fold.js 文件头）：标了的行状态标识是「原文（手动）」，压缩中 / 失败 / 待压缩 / 已折叠这些都让位给它
        // （标了就不压缩、不用摘要，那些状态这时没有意义；取消后原样回来）。别的状态标识点一下 = 标上，见 toggleRaw
        const raw = isMemoryRaw(msg);
        // 切点之前、真的换成了摘要的行（变色、提示「现在发的是摘要」）。压缩失败的轮在切点之前照发原文，不算
        const folded = i < cut && !turnFailed(msg);
        const status = raw ? h('span', { class: 'badge role-user' }, '原文（手动）')   // 借现成的有色徽章：和「已折叠」（绿）、「失败」（红）分得开
            : pending ? h('span', { class: 'badge' }, '压缩中…')
            : msg.memoryError && !staleErr(msg) ? h('span', { class: 'badge bad', title: msg.memoryError }, '失败')   // 旧的「接口没配好」错误当作待压缩
                : !msg.memory ? (wholeHidden ? null : h('span', { class: 'badge' }, '待压缩'))
                    : i < cut ? h('span', { class: 'badge on' }, '已折叠') : hid ? null : h('span', { class: 'badge' }, '原文发送');
        if (status) rawToggle(status, msg, raw, folded);
        return h('tr', { class: [folded && !raw && !hid ? 'hit' : '', hid ? 'mem-hidden-row' : ''].filter(Boolean).join(' '), ...(raw ? { 'data-raw': '1' } : {}),
            title: !hid ? null : hasSum ? '已隐藏：这一轮的回复隐藏着，摘要留着、能改，但不发给模型（取消隐藏就回来）' : '已隐藏：这一轮的回复隐藏着，不发给模型' },
            h('td', { class: 'dim mono' }, `#${i}`),
            h('td', null, status, isMemoryStale(msg) ? staleBadge('这一轮') : null),
            h('td', { style: 'width:100%' }, input),   // 失败原因不在行里重复，见页顶 mem-fail-summary
            h('td', { class: 'dim', title: hid && hasSum ? '摘要不发：发出去的是 0 字' : null }, `${msg.content.length}→${hid ? 0 : (msg.memory ?? '').length}`),
            h('td', null, h('button', { class: 'ghost', title: locked ? lockedTitle : raw ? '这一轮设成了发原文，不压缩：先点状态标识改回发摘要，才能重压' : wholeHidden ? '整轮都隐藏着：不压缩，取消隐藏后才能重压' : '重新压缩这一轮', disabled: pending || wholeHidden || locked || raw,
                // 一点就清「原文改过」：旧摘要这一刻就丢了（重压失败也只剩失败记录，没有摘要可「过时」）
                onclick: () => { delete msg.memory; delete msg.memoryError; delete msg.memoryStale; changed(); redoFirst(msg); } }, '↻')),
        );
    });
    kids.push(h('table', { class: 'grid' },
        h('thead', null, h('tr', null, ['楼', '状态','这一轮的摘要（可直接改）', '原文→摘要', ''].map(t => h('th', null, t)))),
        h('tbody', null, rows)));
    mountMemoryTab(tab, kids);
}

// ───────────── 记忆表格（memory-table.js）：「记忆」页里的三张表 ─────────────
// 显示的是整个聊天的改动执行出来的当前表格（tablesOf）。表、列全按 TABLES 通用地画，这里不写任何具体的表名 / 列名。
// 手改（改一格、加一行、删一行）= 往当时最后一条【没隐藏的】回复的 memoryTableEdit 末尾追加一条改动，然后 save()。
// 为什么挂在最后一条回复上：改动按楼层顺序执行，挂在最后，才能保证它在所有已有改动之后执行、行号对得上用户看到的表；
// 删掉这一楼时手改跟着没（和「删楼 = 回到那时候」一致）。
// 为什么跳过隐藏的：隐藏着的楼上的表格改动不算（memory-fold.js memoryWithheld、memory-table.js tablesOf），挂上去等于一保存就看不见了。
// 后面隐藏着的回复以后取消隐藏，它们的改动排在这次手改之后执行——按行 id 记，落不到别的行上，最坏是那几条找不到行被跳过。
// 还没有回复、或回复全都隐藏着时没地方挂，不让改。

/** 「记忆」页里展开着的记忆表格（表 id）；默认都折叠 */
const openTables = new Set();

/** 手改挂在哪一楼（见上）：最后一条没隐藏的回复，没有 = -1 */
const tableHostIndex = () => state.chat.findLastIndex(x => x?.role === 'assistant' && !memoryWithheld(x));

/**
 * 追加一批手改到最后一条没隐藏的回复的 memoryTableEdit 末尾，然后 changed()。拦法和「记忆」页切换发原文一样
 * （chatWriteBlocked：生成中、只读、恢复中、停止保存、旧画面都不改）。「导入记忆表格」也走这里，算作一次用户手改。
 * @returns {boolean} 是否写进去了
 */
function commitTableEdits(ops, epoch, changed, what) {
    const why = chatWriteBlocked(epoch, what);
    if (why === '') return false;
    if (why) { toast(why, 'error'); renderMemoryTab(); return false; }
    const k = tableHostIndex();
    if (k < 0) { renderMemoryTab(); return false; }
    const msg = state.chat[k];
    msg.memoryTableEdit = [...(Array.isArray(msg.memoryTableEdit) ? msg.memoryTableEdit : []), ...ops];
    changed();
    return true;
}

/**
 * 「导入」按钮 + 藏着的文件框（文件框留在 DOM 里，测试靠它选文件）：选 st-memory-enhancement 导出的 .json →
 * memory-table-import.js 算出改动 → 确认框说一句「将导入 N 行」→ 确定才写（commitTableEdits）。
 */
function tableImportControls(lockedTitle, changed) {
    const input = h('input', { type: 'file', accept: '.json,application/json', hidden: true, 'data-fk': 'mem-table-import-file',
        onchange: () => { const f = input.files[0]; input.value = ''; if (f) importTableFile(f, changed); } });
    const btn = h('button', { class: 'btn', 'data-fk': 'mem-table-import', disabled: !!lockedTitle, title: lockedTitle ?? '导入酒馆插件 st-memory-enhancement 导出的记忆表格文件（.json）',
        onclick: () => input.click() }, '导入');
    // 导出不改任何东西，只读和停止保存时也能点；导出的是完整的表，不受行数上限修剪
    const exp = h('button', { class: 'btn', 'data-fk': 'mem-table-export', title: '导出成酒馆插件 st-memory-enhancement 的记忆表格文件（.json）',
        onclick: exportTableFile }, '导出');
    return [btn, exp, input];
}

function exportTableFile() {
    const tables = tablesOf(state.chat, undefined, TABLES, tableLimits());
    if (sheetsAllEmpty(tables)) return void toast('表格是空的', 'error');
    const file = buildSheetsFile(tables, { userName: state.persona.name || 'User' });
    download(`${safeFileName('Juttu-记忆表格-' + (persist.chatMeta?.name || state.card?.name || ''), 'json', 'Juttu-记忆表格')}`, JSON.stringify(file, null, 2));
    toast('已导出记忆表格', 'ok');
}

async function importTableFile(file, changed) {
    const epoch = persist.epoch;
    let text;
    try { text = await file.text(); } catch { return void toast('读不了这个文件', 'error'); }
    const parsed = parseSheetsFile(text);
    if (!parsed.ok) return void toast(parsed.error, 'error');
    if (!state.chat.some(x => x?.role === 'assistant')) return void toast('先聊一句再导入', 'error');
    if (tableHostIndex() < 0) return void toast('回复都隐藏着：取消隐藏一条回复后才能导入', 'error');
    const user = state.persona.name || 'User';
    const plan = planSheetsImport(parsed.sheets, tablesOf(state.chat, undefined, TABLES, tableLimits()), { userName: user, limits: tableLimits() });
    const note = s => [s.skippedDup ? `${s.skippedDup} 行已有` : '', s.skippedFull ? `${s.skippedFull} 行因为表满了没导入` : '', s.truncated ? `有 ${s.truncated} 格被截短` : ''].filter(Boolean);
    if (!plan.ops.length) return void toast(['没有可导入的行', ...note(plan.stats)].join('，'), 'error');
    const ok = await askConfirm({ title: '导入记忆表格', danger: false, ok: '导入', fk: 'mem-table-import-dialog', okFk: 'mem-table-import-ok', cancelFk: 'mem-table-import-cancel',
        text: `将导入 ${plan.total} 行（${TABLES.map(t => `${t.name} ${plan.counts[t.id] ?? 0}`).join('、')}）。${note(plan.stats).length ? note(plan.stats).join('，') + '。' : ''}` });
    if (!ok) return;
    // 确认框开着的时候表格可能变了：按现在的表格重算一遍再写（行 id 是新起的，不影响结果）
    const fresh = planSheetsImport(parsed.sheets, tablesOf(state.chat, undefined, TABLES, tableLimits()), { userName: user, limits: tableLimits() });
    if (!fresh.ops.length) return void toast('没有可导入的行', 'error');
    if (!commitTableEdits(fresh.ops, epoch, changed, '导入记忆表格')) return;
    toast(['已导入 ' + fresh.total + ' 行', ...note(fresh.stats)].join('，'), 'ok');
}

/**
 * @param {string|null} lockedTitle  只读 / 停止保存时的提示（null = 可改）
 * @param {() => void} changed       存盘 + 刷新拼装预览 + 重画本页
 */
function tablesSection(lockedTitle, changed) {
    const user = state.persona.name || 'User';
    const limits = tableLimits();
    const view = trimTables(tablesOf(state.chat, undefined, TABLES, limits), limits);   // 超出行数上限的行只是不显示（存储里一条不少），hidden 里有每张表藏了几行
    const tables = view.tables;
    const hostOf = tableHostIndex;   // 手改挂在哪一楼（见上）
    const anyReply = state.chat.some(x => x?.role === 'assistant');
    const lastReply = hostOf();
    const epoch = persist.epoch;
    const editable = !lockedTitle && lastReply >= 0;
    /** 追加一条手改（导入文件也走同一个 commitTableEdits，见下） */
    const edit = op => commitTableEdits([op], epoch, changed, '改记忆表格');
    /**
     * 点一行（或「＋」）弹出和摘要编辑同一种弹框：一格一行，按列的固定顺序（memory-table.js rowToLines / linesToRow）。
     * 只为变了的格子写一条 set；全清空 = 删这一行；新增时全空 = 不写。取消 / 点外面 / Esc / 后退 = 不改。
     * row = null 是新增。保存前重新核对前置条件：同一个存档（epoch）、没被拦、这一行还在而且没被压缩结果改过。
     */
    const editRow = async (t, row) => {
        const block = () => { const why = chatWriteBlocked(epoch, '改记忆表格'); if (why === '') return true; if (why) { toast(why, 'error'); return true; } return false; };
        if (!editable) { if (lockedTitle) toast(lockedTitle, 'error'); return; }
        if (block()) return;
        const before = row ? JSON.stringify(row.v) : '';
        const hint = '每行依次是：' + t.columns.map(c => fillUser(c.name, user)).join(' / ') + '。空着就留空行；全部清空再保存 = 删掉这一行。';
        const text = await askText({ title: row ? `编辑：${t.name}` : `新增：${t.name}`, value: rowToLines(t, row?.v), rows: Math.max(t.columns.length + 1, 6), hint,
            fk: 'mem-table-edit-dialog', textFk: 'mem-table-edit-text', okFk: 'mem-table-edit-ok', cancelFk: 'mem-table-edit-cancel', panelClass: 'ph-chat-dlg mem-edit-dlg' });
        if (text === null) return;
        const res = linesToRow(t, text, row?.v);
        if (row ? (!res.empty && !Object.keys(res.changed).length) : res.empty) return;   // 没变化 / 新增却全空：不写
        if (block()) return;
        if (row) {
            const now = tablesOf(state.chat, undefined, TABLES, limits)[t.id].find(r => r.id === row.id);
            if (!now || JSON.stringify(now.v) !== before) { toast('编辑期间这一行变了，没有保存', 'error'); return renderMemoryTab(); }
            // 改动按行 id 记（memory-table.js 文件头「为什么按行 id」）：前面哪一楼以后被重压、多一行少一行，手改都只落在这一行上
            return edit(res.empty ? { t: t.id, op: 'del', id: row.id } : { t: t.id, op: 'set', id: row.id, v: res.changed });
        }
        edit({ t: t.id, op: 'add', id: randomToken(), v: res.cells });   // 行 id 保存的这一刻定好、存下
    };
    const out = [];   // 标题就是框头那个勾选（renderMemoryTab 的 tableBox）
    if (lastReply < 0) out.push(h('div', { class: 'dim', 'data-fk': 'mem-table-none' }, anyReply ? '回复都隐藏着：取消隐藏一条回复后才能手改表格。' : '还没有回复：等有了回复才能手改表格。'));
    for (const t of TABLES) {
        const rows = tables[t.id];
        // 每行一个小块：每格一行、不写列名、空格不占行；整块可点
        const blocks = rows.map(r => h('div', { class: 'mem-table-row', 'data-fk': 'mem-table-row', 'data-row-id': r.id, role: 'button', tabindex: editable ? '0' : '-1',
            title: lockedTitle ?? '点一下编辑（全部清空再保存 = 删掉这一行）', onclick: () => editRow(t, r),
            onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); editRow(t, r); } } },
            ...(t.columns.some(c => r.v[c.id]) ? t.columns.filter(c => r.v[c.id]).map(c => h('div', { class: 'mem-table-cell', 'data-col': c.id }, r.v[c.id])) : [h('div', { class: 'dim' }, '（空行）')])));
        // 每张表默认折叠，点标题行展开 / 收起（2026-12-12 用户定）。展开着的记在 openTables 里（本页面这次打开期间有效）：
        // 「记忆」页经常整页重画，不记的话刚点开的表一重画就又合上了。只翻这一张表的 hidden，不重画整页
        const open = openTables.has(t.id);
        const body = h('div', { class: 'mem-table-rows', 'data-fk': 'mem-table-rows', hidden: !open }, ...(rows.length ? blocks : [h('div', { class: 'dim' }, '（空）')]),
            view.hidden[t.id] ? h('div', { class: 'dim', 'data-fk': 'mem-table-hidden' }, `另有 ${view.hidden[t.id]} 行超出上限，没有显示、也不发送`) : null);
        const toggle = () => {
            const now = !openTables.has(t.id);
            if (now) openTables.add(t.id); else openTables.delete(t.id);
            body.hidden = !now;
            head.setAttribute('aria-expanded', String(now));
        };
        const head = h('div', { class: 'mem-table-head', 'data-fk': 'mem-table-head', role: 'button', tabindex: '0', 'aria-expanded': String(open), title: '点一下展开 / 收起',
            onclick: toggle, onkeydown: e => { if (e.target === head && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } } },
            h('strong', null, t.name),
            // 行数上限：空着 = 都保留。超出的行只是不显示、不发送，存储不动；清空 / 改大就回来。不走 save 之外的东西：发送内容变了，所以 changed()（刷新拼装预览）
            h('input', { type: 'number', class: 'mem-table-max', min: 1, max: TABLE_MAX_LIMIT, step: 1, placeholder: '不限', 'data-fk': 'mem-table-max:' + t.id, disabled: !!lockedTitle,
                title: lockedTitle ?? '这张表最多保留几行。空着 = 都保留。超出的行不显示、也不发给聊天模型，但没有删掉，改大或清空就回来',
                value: limits[t.id] ?? '',
                onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation(),
                onchange: e => {
                    const n = Number(e.target.value.trim());
                    const next = { ...limits };
                    if (!e.target.value.trim() || !Number.isInteger(n) || n < 1) delete next[t.id]; else next[t.id] = Math.min(n, TABLE_MAX_LIMIT);
                    if (Object.keys(next).length) state.memory.tableMax = next; else delete state.memory.tableMax;
                    changed();
                } }),
            // 「＋」在小标题这一行的最右；不显示行数（2026-12-11 用户定）。点它不算点标题行；新增时把这张表展开，存完能看到新行
            h('button', { class: 'btn', 'data-fk': 'mem-table-add', disabled: !editable, title: lockedTitle ?? '新增一行',
                onclick: e => { e.stopPropagation(); openTables.add(t.id); editRow(t, null); } }, '＋'));
        out.push(h('div', { class: 'mem-table', 'data-table': t.id }, head, body));
    }
    return h('div', { class: 'mem-tables', 'data-fk': 'mem-tables' }, ...out);
}
