// MVU 变量的接线（纯逻辑在 src/mvu.js，契约在 types.js「MVU 变量」）。只做「什么时候算、拿什么算」，不画任何界面、【绝不发模型请求】。
//
// 时机照 MVU（docs/mvu-compat-notes.md 第 4 节；MagVarUpdate src/main.ts、function/update/index.ts、function/initvar/index.ts）：
//   · 生成开始（酒馆 GENERATION_STARTED）       → initCheck：有还没读过的世界书就读 InitVar（chat.js emitGenerationStarted）
//   · 用户消息发出（MESSAGE_SENT）              → initCheck，再处理这一楼（用户楼也带一份状态，同 MVU）（chat.js send）
//   · 回复写完（MESSAGE_RECEIVED，含重新生成出的新候选、停止时留下的半截、手动模式贴回来的） → 处理这一楼，assistant 楼在正文末尾追加
//     <StatusPlaceHolderImpl/>（和回复同一次写入：这一轮还没压缩，不会被打「原文改过」）（chat.js generateReply、app.js #manual-ok）
//   · 第 0 楼换成某个开场白（新对话 startChat / 开场白翻页 setGreetingAt） → 按这个开场白重算第 0 楼（mvu.js greetingInit）
//   · 【和真 MVU 有意不同】编辑了某一楼的原文（chat.js applyMessageEdit、脚本 / 前端卡 setChatMessages 改正文）→ 从这一楼到最后一楼重算（mvuEdited）。
//     真 MVU 编辑后不重算（要用户点「重新处理变量」），产品负责人定了改成自动重算。手动用 replaceMvuData / 楼层变量接口写进去的状态会被盖掉。
//   MVU 自己【不管】的，我们也不管：换到已有的候选（用那个候选自己存的那份）、删楼（剩下的楼各自的状态只依赖更早的楼，本来就对）、
//   分支（消息连同楼层变量一起深拷贝过去）。流式进行中不解析（只在写完时处理一次）。
//
// 两遍（2026-12 第二批，见 mvu.js 文件头「沙箱里跑」）：
//   1. 宿主当场同步算一遍（没有监听器），和回复 / 编辑同一次落盘——沙箱怎么样都不会卡住回复落盘、不会丢回复。
//   2. 这张卡的脚本沙箱在跑、而且用 MVU 时，请沙箱带着卡脚本的监听器（变量守卫、MVU zod）从同一个起点再算一遍（script-host.js requestMvu），
//      一次只在途一遍、排着的合并；轮到时才按当时的聊天取起点（前一遍盖上去的就是后一遍的起点）。回来的结果按楼核对
//      （那一楼的对象 / 候选 / 正文 / 发出时的 MVU 状态都没变、还是同一个存档）才盖上去，再存一次；哪一楼对不上就从那楼起都不写。
//      沙箱没起来 / 不用 MVU / 超时 / 报错 / 被拆：第 1 遍的结果留着（requestMvu 给 null）。
//   发送时（chat.js send）拼提示词之前最多等第 2 遍 1.5 秒（mvuSettling），让用户楼的结果尽量带上监听器的修改；等不到就用第 1 遍的。
//   第 2 遍结束（或没有第 2 遍）后给前端卡发 mag_variable_update_ended（先推变量副本），已建好的状态栏收到能刷新；
//   第 2 遍改了状态的楼还会重画（ui.rendered 作废）——真 MVU 写完楼层变量也是 refresh 那一楼，状态栏 iframe 因此重新读。
//
// 只对用 MVU 的存档生效（mvuWanted）：卡 / 生效的世界书里有 [InitVar] 条目，或者卡启用的脚本里有 MVU 本体（mvu-detect.js），或者聊天里已经有 MVU 状态
// （比如从真酒馆 + MVU 导进来的存档）。都不满足时一个字段都不写——不用 MVU 的人存储形状不变。
// 真 MVU 的开关是「卡里有 MVU 脚本」；我们不跑那个脚本，所以用上面三条代替。处理一楼时 MVU 自己还有一道门：之前的楼里找不到状态就跳过（mvu.js processMessage）。

import { substitute } from '../macros.js';
import {
    initCheck, processMessage, greetingInit, chatHasMvu, lastValidIndex, recomputeFrom, writeMvuData,
    appendStatusPlaceholder, MVU_EVENTS, MVU_KEYS,
} from '../mvu.js';
import { cardUsesMvu } from '../mvu-detect.js';
import { messageVarsOf } from '../script-sync.js';
import { readSwipes, syncSwipeSlot } from '../chatfile.js';
import { markTurnEdited } from '../memory-fold.js';
import { emitFrameEvent } from '../render.js';
import { bookScopeOf, isBookActiveFor, cardBookNameOf } from '../books.js';
import { cardScripts, enabledScriptsOf, stripCodeFence } from '../scripts.js';
import { state, ui, card, persist, save, highlightsAfterEdit } from './state.js';
import { macroContext, promptContent } from './pipeline.js';   // 循环依赖（pipeline → … → chat → 本文件）：只在函数体里调用
import { requestMvu } from './script-host.js';                 // 同上
import { flushFrameVars } from './frame-host.js';              // 同上
import { renderAll } from './shell.js';                        // 同上
import { restoreActive } from './backup.js';                   // 同上

/**
 * MVU「启用的书」：全局选中的书 → 卡的主世界书 → 附加世界书（variable_init.ts getEnabledLorebookList 的顺序；顺序决定根键谁优先）。
 * 我们的对应：范围是「所有聊天」的额外世界书 → 卡自带的那本（没被整本关掉）→ 绑定到这张卡的额外世界书。
 * 卡自带那本的名字优先用卡里酒馆绑定的书名（data.extensions.world），这样从酒馆导进来的存档里 initialized_lorebooks 的书名对得上，不会当成新书再读一遍。
 */
function enabledBooks() {
    const c = card();
    const books = Array.isArray(state.books) ? state.books : [];
    const active = books.filter(b => isBookActiveFor(b, persist.cardId));
    const global = active.filter(b => bookScopeOf(b).scope !== 'cards');
    const bound = active.filter(b => bookScopeOf(b).scope === 'cards');
    const out = global.map(b => ({ name: String(b.name ?? ''), entries: b.entries }));
    const own = c && c.worldDisabled !== true && Array.isArray(c.worldEntries) && c.worldEntries.length ? c.worldEntries : null;
    const primaryBook = primaryBookName(c);
    if (own) out.push({ name: primaryBook, entries: own });
    out.push(...bound.map(b => ({ name: String(b.name ?? ''), entries: b.entries })));
    return { books: out, primaryBook };
}
function primaryBookName(c) {
    const w = c?.raw?.data?.extensions?.world;
    return typeof w === 'string' && w ? w : (cardBookNameOf(c) ?? 'unknown');
}

/**
 * 这张卡用不用 MVU（不看聊天）：生效的世界书里有 [InitVar]，或者启用的脚本里有 MVU 本体。
 * @param {string[]} [codes]  启用的脚本代码（script-host.js 建沙箱时传；不传就现取）
 */
export function mvuCardWanted(codes) {
    // 只看卡自己的东西（2026-12 复核）：卡自带的书、绑定到这张卡的书里有 [InitVar]，或者卡启用的脚本里认出 MVU 本体。
    // 「所有聊天」的全局书不算——不然全局书里放一条 InitVar，所有卡的存档都会被当成 MVU 存档（每楼写状态、每条回复加占位符）。
    // 全局书只在已经认定用 MVU 之后才参与读初始变量（enabledBooks）
    const c = card();
    const own = c && c.worldDisabled !== true && Array.isArray(c.worldEntries) ? [c.worldEntries] : [];
    const bound = (Array.isArray(state.books) ? state.books : [])
        .filter(b => bookScopeOf(b).scope === 'cards' && isBookActiveFor(b, persist.cardId)).map(b => b.entries);
    let scriptCodes = codes;
    try { scriptCodes ??= enabledScriptsOf(cardScripts(c)).map(s => stripCodeFence(s.content)); } catch { scriptCodes = []; }
    return cardUsesMvu({ books: [...own, ...bound], scriptCodes });
}

/** 这个存档要不要按 MVU 算（见文件头） */
export function mvuWanted() {
    return chatHasMvu(state.chat) || mvuCardWanted();
}

/** MVU 对整条正文先做的宏替换（substitudeMacros）：变量用副本，{{setvar}} 之类不生效 */
export const mvuMacros = () => t => substitute(t, macroContext(state.chat, structuredClone(state.variables)));

/** 给 mvu.js 的上下文：世界书、宏、取正文（回复开头的思考去掉，同酒馆开了自动解析思考时 mes 里没有它） */
function ctx() {
    const { books, primaryBook } = enabledBooks();
    return { books, primaryBook, macros: mvuMacros(), textOf: msg => String(promptContent(msg) ?? '') };
}

function report(where, r) {
    // MVU 也只写 console.warn（「变量更新出错」的提示框默认关）
    for (const e of r?.errors ?? []) console.warn(`[MVU] ${where}：${e}`);
}

// ───────────────────────────── 第 2 遍（沙箱，见文件头「两遍」） ─────────────────────────────

// 一次只在途一遍，排队的合并（几楼连着要重算时只发一遍，从最早那楼算到最后）。每一遍【轮到它时】才按当时的聊天取起点和正文——
// 前一遍盖上去的结果就是后一遍的起点，不会被后一遍的旧起点冲掉。
// 回来的结果按楼核对：那一楼的对象、候选、正文、和发出时一样的 MVU 状态（宿主这期间又写过它 = 作废）都没变才写；哪一楼对不上就从那楼起都不写（后面的楼依赖它）。

/** 第 2 遍最多等多久（沙箱里的脚本第一次要从网上拉 import，可能好几秒；宿主的结果早就落盘了，晚到的结果照样有效） */
const PASS_TIMEOUT_MS = 15000;
/** 排着的：{op:'run', from} 或 {op:'init', pre, json}（第 0 楼）；同一个存档里才合并 */
let queued = null;
/** 正在跑的那一轮排空（mvuSettling 等它）；没有 = null */
let draining = null;

const swipeIdOf = msg => readSwipes(msg)?.id ?? 0;
const mvuPart = v => Object.fromEntries(MVU_KEYS.filter(k => v && v[k] !== undefined).map(k => [k, v[k]]));
const mvuJson = msg => JSON.stringify(mvuPart(messageVarsOf(msg)));

/** 第 k 楼处理时的起点（[0, k) 里往前找到的最近一份；第 0 楼用它自己） */
function baseFor(k) {
    const at = lastValidIndex(state.chat, k === 0 ? 1 : k);
    return at < 0 ? null : structuredClone(messageVarsOf(state.chat[at]));
}

/** 给前端卡发「变量更新完了」（先推副本）。状态栏常监听它刷新 */
function tellFrames(vars, before) {
    try { flushFrameVars(); emitFrameEvent(MVU_EVENTS.VARIABLE_UPDATE_ENDED, [structuredClone(vars ?? {}), structuredClone(before ?? {})]); } catch (e) { console.error(e); }
}

/** 排一遍（和排着的合并），没在跑就开始 */
/** 上次超时没补上的最早一楼（同一个存档里，下一遍 run 从它起；见 onePass） */
let lag = null;

function schedule(req) {
    req.epoch = persist.epoch;
    if (req.op === 'run' && lag && lag.epoch === req.epoch) req.from = Math.min(req.from, lag.from);
    // 排着的最多两项：一个 init（第 0 楼，先跑）+ 一个 run（then）；新的 run 并进已有的 run（从更早的那楼起），新的 init 换掉旧的 init
    if (!queued || queued.epoch !== req.epoch) queued = req;
    else if (req.op === 'run') {
        const run = queued.op === 'run' ? queued : queued.then;
        if (run) run.from = Math.min(run.from, req.from); else queued.then = req;
    } else queued = { ...req, then: queued.op === 'run' ? queued : queued.then };
    if (!draining) draining = drain().finally(() => { draining = null; });
}
async function drain() {
    while (queued) {
        const req = queued;
        queued = req.then ?? null;
        if (req.epoch !== persist.epoch) continue;
        try { await onePass(req); } catch (e) { console.error(e); }
    }
}

/** 跑一遍：按现在的聊天取起点和正文 → 请沙箱算 → 核对后写回 */
async function onePass(req) {
    const c = ctx();
    let payload, refs, before;
    const refOf = k => {
        const msg = state.chat[k];
        return { index: k, msg, swipeId: swipeIdOf(msg), content: String(msg.content ?? ''), assistant: msg.role === 'assistant', json: mvuJson(msg) };
    };
    if (req.op === 'init') {
        // 第 0 楼刚初始化完：宿主那时写进去的状态还在才做（又翻了开场白 / 又写过 = 交给后面那一遍）
        if (state.chat.length !== 1 || mvuJson(state.chat[0]) !== req.json) return;
        const r = refOf(0);
        const text = c.textOf(r.msg);
        refs = [r]; before = req.pre;
        payload = { op: 'init', pre: req.pre, text, processed: c.macros(text), swipeId: r.swipeId };
    } else {
        before = baseFor(req.from);
        if (!before || req.from >= state.chat.length) return;
        refs = []; const items = [];
        for (let k = req.from; k < state.chat.length; k++) {
            const r = refOf(k);
            const text = c.textOf(r.msg);
            refs.push(r);
            items.push({ messageId: k, swipeId: r.swipeId, assistant: r.assistant, skip: r.assistant && r.content.length < 5, text, processed: c.macros(text), content: r.content });
        }
        payload = { op: 'run', base: before, items };
    }
    const epoch = persist.epoch;
    const lastOf = () => messageVarsOf(refs[refs.length - 1]?.msg);
    const res = await requestMvu(payload, PASS_TIMEOUT_MS);
    if (!res) return tellFrames(lastOf(), before);   // 没有第 2 遍：第 1 遍的结果就是最终的
    // 超时：这几楼留着不带监听器的结果；记下最早那楼，下一遍（下一条回复 / 编辑）从它起一起重算，把没补上的补上
    if (res.timeout && req.op === 'run' && epoch === persist.epoch) lag = { epoch, from: Math.min(req.from, lag?.epoch === epoch ? lag.from : Infinity) };
    else if (res.ok && req.op === 'run' && lag && lag.epoch === epoch && req.from <= lag.from) lag = null;
    if (!res.ok) { console.warn(`[MVU] 带监听器的那一遍没成功（用的是不带监听器的结果）：${res.error}`); return tellFrames(lastOf(), before); }
    if (epoch !== persist.epoch || ui.switching || persist.readOnly || persist.stopped || restoreActive()) return;
    let touched = false;
    for (let j = 0; j < refs.length; j++) {
        const r = refs[j];
        // 这一楼变了（被删 / 换候选 / 改了正文 / 宿主又写过状态）：它和后面的楼都不写（后面的起点依赖它）
        if (state.chat[r.index] !== r.msg || swipeIdOf(r.msg) !== r.swipeId || String(r.msg.content ?? '') !== r.content || mvuJson(r.msg) !== r.json) break;
        const out = res.results[j];
        if (!out || typeof out !== 'object' || !out.variables || typeof out.variables !== 'object') continue;
        const err = writeMvuData(r.msg, out.variables);
        if (err) { console.warn(`[MVU] 第 ${r.index} 楼：${err}`); break; }
        if (mvuJson(r.msg) !== r.json) { ui.rendered.delete(r.index); touched = true; }   // 状态变了的楼重画（上面的状态栏 iframe 拿新副本，同 MVU 的 refresh）
        // BEFORE_MESSAGE_UPDATE 的监听器改了正文：照 MVU 写进这一楼（MVU 之后再补占位符）；和脚本改原文一样打「原文改过」、划线跟着平移
        // 沙箱发来的东西和卡的脚本同等可信（脚本本来就能写楼层变量、改正文）；只防明显坏的：正文超过 1M 字不收
        if (r.assistant && typeof out.content === 'string' && out.content.length <= 1000000) {
            const next = appendStatusPlaceholder(out.content);
            if (next !== r.msg.content) {
                const was = r.msg.content;
                r.msg.content = next;
                syncSwipeSlot(r.msg);
                markTurnEdited(state.chat, r.index);
                highlightsAfterEdit(r.index, was, next);
                ui.rendered.delete(r.index);
                touched = true;
            }
        }
    }
    if (touched) { save(); renderAll(); }
    tellFrames(lastOf(), before);
}

/**
 * 发送时（chat.js send）：有在途 / 排着的第 2 遍就最多等 ms 毫秒；没有返回 null（调用方不用 await，非 MVU 的存档行为一点不变）
 * @returns {Promise<void> | null}
 */
export function mvuSettling(ms = 1500) {
    if (!draining) return null;
    return Promise.race([draining, new Promise(r => setTimeout(r, ms))]).then(() => {});
}

/** 第 0 楼（开场白）刚按 initCheck 初始化过：请沙箱补发 VARIABLE_INITIALIZED 并按开场白再算一遍 */
function initPass(r) {
    if (!r?.greeting || state.chat.length !== 1) return;
    schedule({ op: 'init', pre: r.greeting.pre, json: mvuJson(state.chat[0]) });
}

// ───────────────────────────── 入口 ─────────────────────────────

/** 第 0 楼刚换成某个开场白（startChat / setGreetingAt 里、save 之前调） */
export function mvuGreeting() {
    try {
        if (state.chat.length !== 1 || !mvuWanted()) return;
        const r = greetingInit(state.chat, ctx());
        report('开场白', r);
        if (r.wrote) initPass(r);
    } catch (e) { console.error(e); }
}

/** 生成开始（GENERATION_STARTED） */
export function mvuGenerationStarted() {
    try {
        if (!state.chat.length || !mvuWanted()) return;
        const r = initCheck(state.chat, ctx());
        report('初始化', r);
        if (r.wrote) initPass(r);
    } catch (e) { console.error(e); }
}

/** 用户消息发出（MESSAGE_SENT）：第 i 楼 */
export function mvuMessageSent(i) {
    try {
        if (!mvuWanted()) return;
        const c = ctx();
        const init = initCheck(state.chat, c);
        report('初始化', init);
        const r = processMessage(state.chat, i, c);
        report(`第 ${i} 楼`, r);
        if (r.wrote) schedule({ op: 'run', from: i });
    } catch (e) { console.error(e); }
}

/** 回复写完（MESSAGE_RECEIVED）：第 i 楼当前候选。assistant 楼在正文末尾追加 <StatusPlaceHolderImpl/>（调用方紧接着 save） */
export function mvuMessageReceived(i) {
    try {
        if (!chatHasMvu(state.chat)) return;   // 之前的楼里没有状态 = processMessage 也会跳过；先挡一下省得拼上下文
        const r = processMessage(state.chat, i, ctx());
        report(`第 ${i} 楼`, r);
        if (!r.wrote) return;
        const msg = state.chat[i];
        if (msg.role === 'assistant') {
            // 回复刚写进来、这一轮还没压缩：直接改正文不算「原文改过」；候选数组里的那一格同步
            const next = appendStatusPlaceholder(msg.content);
            if (next !== msg.content) { msg.content = next; syncSwipeSlot(msg); }
        }
        schedule({ op: 'run', from: i });
    } catch (e) { console.error(e); }
}

/** 脚本改正文触发的重算：同一楼 SCRIPT_EDIT_WINDOW_MS 内最多 SCRIPT_EDIT_MAX 次（见 mvuEdited） */
const SCRIPT_EDIT_WINDOW_MS = 2000, SCRIPT_EDIT_MAX = 3;
const scriptEdits = new Map();   // '存档 epoch:楼号' → 最近的时间戳

/**
 * 第 i 楼的原文被编辑了（调用方接着 save）：用 MVU 的存档从第 i 楼起重算到最后一楼（和真 MVU 有意不同，见文件头）。
 * 第 0 楼：聊天只有这一楼 = 按开场白重新初始化（同翻开场白）；后面还有楼 = 第 0 楼按开场白重新初始化，再从第 1 楼重算。
 * 不用 MVU 的存档：chatHasMvu 一扫就返回，什么都不写
 */
export function mvuEdited(i, { byScript = false } = {}) {
    try {
        if (!Number.isInteger(i) || i < 0 || i >= state.chat.length || !chatHasMvu(state.chat)) return;
        // 防打转（2026-12 复核）：脚本在 MVU 事件里调 setChatMessages 改正文 → 重算 → 又发事件 → 又改……每次写的内容不同就停不下来。
        // 同一楼由脚本改正文触发的重算，2 秒内到第 4 次起不再做（返回 'throttled'，调用方在脚本日志里记一条）；用户自己的编辑不限
        if (byScript) {
            const key = `${persist.epoch}:${i}`, now = Date.now();
            if (scriptEdits.size > 200) scriptEdits.clear();
            const list = (scriptEdits.get(key) ?? []).filter(t => now - t < SCRIPT_EDIT_WINDOW_MS);
            if (list.length >= SCRIPT_EDIT_MAX) { scriptEdits.set(key, list); return 'throttled'; }
            list.push(now);
            scriptEdits.set(key, list);
        }
        const c = ctx();
        let from = i;
        if (i === 0) {
            const r = greetingInit([state.chat[0]], c);   // 只拿第 0 楼那一个消息对象重新初始化（greetingInit 要求「只有一楼」）
            report('开场白', r);
            if (state.chat.length === 1) { if (r.wrote) initPass(r); return; }
            from = 1;
        }
        const olds = state.chat.map((m, k) => (k >= from ? mvuJson(m) : null));
        const r = recomputeFrom(state.chat, from, c);
        report('重算', r);
        if (!r.wrote.length) return;
        // 状态真的变了的楼重画（上面的前端卡 iframe 拿新的副本）；没变的不动，免得改一楼重建后面所有楼的 iframe
        for (const k of r.wrote) if (mvuJson(state.chat[k]) !== olds[k]) ui.rendered.delete(k);
        schedule({ op: 'run', from });
    } catch (e) { console.error(e); }
}
