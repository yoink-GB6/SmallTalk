// 前端卡 iframe 和酒馆助手脚本沙箱共用的宿主侧：酒馆助手 API 的宿主实现（hostImpl）、frameHost、楼层范围解析、斜杠命令、变量作用域。
//
// 调用方和上下文（ctx）——每个宿主方法的第一个参数，显式传，不再靠「把楼层号追加在参数末尾」：
//   {kind: 'message', messageId}               消息里的前端卡（render.js → frameHost.call）。messageId = 它所在的楼（-1 = 不知道 / 测试直接调）
//   {kind: 'script', cardId, scriptId, scriptName}   酒馆助手脚本（ui/script-host.js 的沙箱）。cardId = 沙箱建的时候的当前卡
// 两边用同一套方法、同一套参数校验和拒绝条件，不抄两份；只在少数地方按 ctx.kind 分开（脚本变量只有脚本有、日志的归属）。
//
// 变量作用域（酒馆助手 getVariables(option) 的 option.type；2026-11-23 第 2 期起真的生效，以前一律落到聊天变量）：
//   chat（默认）   state.variables.local（存档的 variables，酒馆的 chat_metadata.variables）
//   global         state.variables.global（全局记录的 globalVariables）
//   character      cardvars:<cardId>.character；没写过时读卡文件里带的初值（scripts.js cardCharacterVars）
//   script         cardvars:<cardId>.scripts[脚本 id]；没写过时读卡里这个脚本的 data（初值）。只有脚本里能用（option.script_id 不认，照酒馆助手：永远是调用者自己）
//   message        某一楼当前候选的楼层变量（ChatMessage.variables，script-sync.js messageVarsOf / setMessageVars）。
//                  message_id 不给 / 'latest'：读 = 最后一条没隐藏的楼，写 = 最后一楼（酒馆助手就是这样不对称的）；数字可以是负数（从末尾数）
//   preset / extension   Juttu 不支持：读到 {}、写被忽略，各记一次日志
// 合并：insertOrAssignVariables 是深合并（数组整体替换），insertVariables 只补没有的；deleteVariable 按 lodash 路径（'a.b'、'a[0]'）删，
//   返回 {variables, delete_occurred}（以前返回 boolean、只删顶层键）。规则在 vars-ops.js。
// 变量写的拒绝条件（varWriteBlocked）：正在切换（frameHost.call 已经整个拒绝）、正在恢复备份、已停止保存、只读标签页。
//   生成中【不拒绝】（宏 {{setvar}} 生成中也在写，酒馆同样允许）。以前只读标签页里前端卡写变量是「改了不保存」，现在是拒绝并记日志。

import { substitute } from '../macros.js';
import { $, toast, safeJson } from './dom.js';
import { state, ui, card, save, persist, cardVarsReady, setCardVarsField, highlightsAfterEdit, highlightsAfterDelete } from './state.js';
import { macroContext, permanentRegex, refreshPreview } from './pipeline.js';
import { generateReply, scrollChatToEnd, chatWriteBlocked, fitInput, setGreetingAt, noteFloorHeights, drawFloorsInView } from './chat.js';   // chatWriteBlocked / setGreetingAt：只在函数体里调用（循环依赖）
import { greetingPager } from './archive.js';   // 循环依赖（archive.js 经 chat.js 导入本文件）：只在函数体里调用
import { renderAll, renderInspector } from './shell.js';
import { renderMiscLog } from './tab-misc.js';
import { ensureMemories } from './memory.js';   // 循环依赖（memory.js 经 pipeline.js 间接导入本文件）：只在函数体里调用
import { forwardFrameEvent, emitTavernEvent } from './script-host.js';   // 循环依赖：只在函数体里调用
import { renderScriptLog } from './tab-scripts.js';      // 同上
import { markTurnEdited, invalidateAfterDelete, isHidden, setHidden } from '../memory-fold.js';
import { resolveMessageId } from '../frame-args.js';
import { parseSlash } from '../slash-parse.js';
import { varOps } from '../vars-ops.js';
import { messageVarsOf, setMessageVars, mirrorMessage, shadowOf, sameMessage, chatReadFactory } from '../script-sync.js';
import { cardScripts, flattenScripts, cardCharacterVars } from '../scripts.js';
import { restoreActive } from './backup.js';   // 循环依赖：只在函数体里调用
import { mvuWanted, mvuMacros, mvuEdited } from './mvu-sync.js';   // 同上
import { updateVariables as mvuUpdate } from '../mvu.js';
import { pushFrameVars, liveFrameCount } from '../render.js';
import { makeWorldbookMethods, noteForceActivate } from './worldbook-host.js';   // 循环依赖：只在函数体里调用

// ───────────────────────────── 前端卡的变量副本（2026-12，MVU 第二批） ─────────────────────────────
// 酒馆助手里前端卡同步读变量（getVariables / getAllVariables / Mvu.getMvuData）。我们的前端卡在跨源沙箱里，同步读只能读本地副本：
//   建 iframe 的那一刻（render.js buildFrame → getFrameData）给一份；之后 save() 合并到一个微任务里推增量（flushFrameVars，
//   script-host.js 的 persist.onSave 里一起排），宿主回前端卡的 RPC 结果之前、发酒馆事件之前也各推一次（保序：之后同步读到的是新的）。
// 楼层变量不全带（一楼一整份 MVU 状态，100 楼的存档全带一份会让每个 iframe 的 srcdoc 大到上 MB）：只带第 0 楼、本楼、最后 12 楼；
//   之后哪一楼变了就推哪一楼。读不在副本里的楼得到 {}，记一次日志。lastVisible = 最后一条没隐藏的楼（读 'latest' 用）。
const RECENT_FLOORS = 12;
/** 推增量用的影子：上次推出去时各作用域的 JSON、各楼当前候选的楼层变量对象（按引用比；setMessageVars 每次换新对象） */
let frameShadow = null;
function lastVisibleIndex() { for (let i = state.chat.length - 1; i >= 0; i--) if (!isHidden(state.chat[i])) return i; return -1; }
function scopeTables() {
    return { chat: readScope({ kind: 'chat' }), global: readScope({ kind: 'global' }), character: persist.cardId ? readScope({ kind: 'character' }) : {} };
}
/** 建 iframe 那一刻的副本（messageId = 它所在的楼） */
export function frameVarsSnapshot(messageId) {
    const len = state.chat.length;
    const msgs = {};
    const want = new Set([0, messageId]);
    for (let i = Math.max(0, len - RECENT_FLOORS); i < len; i++) want.add(i);
    for (const i of want) if (Number.isInteger(i) && i >= 0 && i < len) msgs[i] = messageVarsOf(state.chat[i]);
    return { len, lastVisible: lastVisibleIndex(), ...scopeTables(), msgs };
}
/**
 * 建 iframe 那一刻的聊天副本（2026-12-15；frame-stub.js getChatMessages 同步读它）：每楼 frameChatItem，整份都带
 * （酒馆助手 getChatMessages 能读任意楼；正文本来就在 getContextSnapshot 的 chat 里，render.js 有了这份就不再发那份，桩自己拼回去）。
 * 影子：第一个建的前端卡取快照时记下（这时没有别的前端卡，或者它们的快照都更早、影子之后的改动都会推给它们），之后 flushFrameVars 按楼比
 */
let chatShadow = null;
export function frameChatSnapshot() {
    if (!chatShadow) chatShadow = shadowOf(state.chat);
    return state.chat.map(frameChatItem);
}
/** 算出和上次推的差别并推给所有已建好的前端卡（没有前端卡时只把影子作废：下次有了再从头比） */
export function flushFrameVars() {
    frameQueued = false;
    if (!liveFrameCount()) { frameShadow = null; chatShadow = null; return; }
    const t = scopeTables();
    const json = { chat: JSON.stringify(t.chat), global: JSON.stringify(t.global), character: JSON.stringify(t.character) };
    const refs = state.chat.map(m => messageVarsOf(m));
    const out = {};
    let any = false;
    const sh = frameShadow;
    if (!sh || sh.len !== refs.length) { out.len = refs.length; any = true; }
    const lv = lastVisibleIndex();
    if (!sh || sh.lastVisible !== lv) { out.lastVisible = lv; any = true; }
    for (const k of ['chat', 'global', 'character']) if (!sh || sh.json[k] !== json[k]) { out[k] = t[k]; any = true; }
    const msgs = {};
    for (let i = 0; i < refs.length; i++) {
        // 影子还没有（第一次 / 前端卡全拆过）：只补第 0 楼和最后几楼（新建的 iframe 自己的快照本来就是新的）；有影子：引用变了的楼都推
        const changed = sh ? sh.refs[i] !== refs[i] : (i === 0 || i >= refs.length - RECENT_FLOORS);
        if (changed) { msgs[i] = refs[i]; any = true; }
    }
    if (Object.keys(msgs).length) out.msgs = msgs;
    frameShadow = { len: refs.length, lastVisible: lv, json, refs };
    // 聊天副本（getChatMessages 同步读的那份）：和影子比，变了的楼整楼推（按楼号给绝对值，不推相对的 splice：
    // 推送在 iframe 还没起来时会丢，丢一次只是那几楼旧，不会让后面整份错位）。楼数变少靠上面的 len 截掉
    if (chatShadow) {
        const items = {};
        let n = 0;
        for (let i = 0; i < state.chat.length; i++) if (!sameMessage(chatShadow[i], state.chat[i])) { items[i] = frameChatItem(state.chat[i], i); n++; }
        if (chatShadow.length !== state.chat.length && out.len === undefined) { out.len = state.chat.length; any = true; }
        if (n) { out.chatMsgs = items; any = true; }
        if (n || chatShadow.length !== state.chat.length) chatShadow = shadowOf(state.chat);
    } else chatShadow = shadowOf(state.chat);
    if (any) { try { pushFrameVars(out); } catch (e) { console.error(e); } }
}
let frameQueued = false;
/** save() 之后排一次（合并到一个微任务里）；script-host.js 的 persist.onSave 调 */
export function queueFrameVars() {
    if (frameQueued || !liveFrameCount()) return;
    frameQueued = true;
    queueMicrotask(flushFrameVars);
}

// ───────────────────────────── 前端卡 iframe 的宿主侧 ─────────────────────────────

/**
 * 宿主侧的 getChatMessages（RPC；前端卡没有聊天副本时的退路、测试直接调）：和两个桩里的同步版同一份逻辑（script-sync.js chatReadFactory），
 * 只把范围里的楼转成副本形状（mirrorMessage：is_hidden 就是酒馆的 is_system；data = 这一楼当前候选的楼层变量）
 */
function hostChatMessages(range, option) {
    const view = new Array(state.chat.length);
    for (const i of parseRange(range)) view[i] = mirrorMessage(state.chat[i], i);
    return chatRead.getChatMessages(view, range, option, (i, m) => structuredClone(m.data ?? {}), v => structuredClone(v));
}

/**
 * 前端卡的聊天副本里的一楼（2026-12-15）：mirrorMessage 去掉 data（楼层变量走变量副本 MV.msgs，只带一部分楼）；
 * 只有一个候选时不带 swipes、多个候选时当前那一格写 null（桩里用 message 补回），免得同一段正文在 srcdoc 里出现两遍
 */
function frameChatItem(msg, i) {
    const { data, ...rest } = mirrorMessage(msg, i);
    if (data && Object.keys(data).length) rest.hasData = true;   // 楼层变量不在变量副本里时，桩据此分清「本来就空」和「没带」
    if (rest.swipes.length <= 1) delete rest.swipes;
    else rest.swipes = rest.swipes.map((s, k) => (k === rest.swipe_id ? null : s));
    return rest;
}

/** "0-3" / 5 / "-1" / "0-{{lastMessageId}}" → 楼层号数组（规则只有一份：script-sync.js chatReadFactory，两个桩内联的也是它） */
const chatRead = chatReadFactory();
export function parseRange(range) {
    return chatRead.parseRange(range, state.chat.length);
}

/** 给测试和旧代码直接调用 hostMethods 时用的上下文：一个不知道在哪一楼的前端卡 */
const ANON = Object.freeze({ kind: 'message', messageId: -1 });

/** 往日志里记一条，归属按调用方：前端卡记楼层号，脚本记脚本 id 和名字 */
function hostLog(ctx, level, text) {
    if (ctx?.kind === 'script') frameHost.log({ scriptId: ctx.scriptId, scriptName: ctx.scriptName, cardId: ctx.cardId, level, text });
    else frameHost.log({ messageId: ctx?.messageId ?? -1, level, text });
}

/**
 * 极简斜杠命令：卡片按钮 / 脚本最常用的 /send /trigger /setinput /echo，用 | 串联（切分规则见 slash-parse.js：引号里和 \| 不切）。
 * 管道：命令没有无名参数时用上一条的结果（STscript 的规矩）。返回最后一条的结果。
 *   /send 文字         以用户身份发一条（不生成）；/trigger 触发一次生成（不等它结束，除非 await=true）
 *   /setinput 文字     填进输入框（输入框跟着变高）；/echo [severity=info|warning|error|success] 文字  弹一条提示（标明来自卡 / 脚本，中性样式）
 */
export async function runSlash(command, ctx = ANON) {
    let pipe = '';
    for (const { name, named, text: t, raw } of parseSlash(command)) {
        const text = t === '' ? pipe : t;
        // 会改聊天 / 触发发送的命令：拒绝条件和别的改聊天的接口一样（见 writeBlocked）；被拒绝时这一串后面的也不做
        if ((name === 'send' || name === 'trigger') && writeBlocked(ctx, `斜杠命令 /${name}`)) return '';
        if (name === 'send') {
            state.chat.push({ role: 'user', name: state.persona.name || 'User', content: text });
            emitTavernEvent('message_sent', state.chat.length - 1);   // 酒馆 /send（slash-commands.js ~6107）：MESSAGE_SENT、画出来、USER_MESSAGE_RENDERED
            save(); renderAll(); scrollChatToEnd();
            emitTavernEvent('user_message_rendered', state.chat.length - 1);
            pipe = '';
        } else if (name === 'trigger') {
            const p = generateReply();
            if (named.await === 'true') await p;
            pipe = '';
        } else if (name === 'setinput') {
            $('#send_textarea').value = text; fitInput(); refreshPreview();
            pipe = text;
        } else if (name === 'echo') {
            hostImpl.toastr(ctx, named.severity, text);
            pipe = text;
        } else {
            hostLog(ctx, 'unimplemented', `斜杠命令未实现：${raw.slice(0, 200)}`);
            pipe = '';
        }
    }
    return pipe;
}

/**
 * 卡脚本传来的楼层号 → 下标（规则见 frame-args.js resolveMessageId：整数或数字字符串，负数从末尾数，必须落在 0..楼数−1）。
 * 不合法的返回 null 并记一条日志；调用方整条跳过。所有按楼层号取消息的宿主方法都走这里，绝不直接拿卡传来的值当下标
 */
function msgIndex(ctx, id, method) {
    const i = resolveMessageId(id, state.chat.length);
    if (i === null) hostLog(ctx, 'warn', `${method}：楼层号 ${safeJson(id)} 不合法（应为 0–${state.chat.length - 1} 的整数，负数从末尾数），这一条跳过`);
    return i;
}

/** 脚本的调用：沙箱是给哪张卡建的，现在还是不是那张卡（换卡后迟到的调用不能改到新卡上） */
function staleScript(ctx) {
    return ctx?.kind === 'script' && ctx.cardId !== persist.cardId;
}

/**
 * 改聊天内容之前问一句（chat.js chatWriteBlocked：正在生成、正在恢复备份、已停止保存、只读、正在切换 / 旧存档）。
 * 被拒绝时记一条日志、返回 true，调用方整个调用都不做——不做一半：生成中插进来的楼会让失败分支删错楼，
 * 删掉的楼会让回复写到别的位置（复核实测过）。
 */
let lastBlockedToast = 0;
function writeBlocked(ctx, method) {
    const why = staleScript(ctx) ? '' : chatWriteBlocked(persist.epoch);
    if (why === null) return false;
    hostLog(ctx, 'warn', `${method} 没有执行：${why || '正在切换存档 / 角色卡'}`);
    // 多半是用户点了卡里的按钮（选开场白之类）：只记日志的话看起来就是「点了没反应」，所以把原因弹出来。
    // 卡也可能用定时器反复调，5 秒内只弹一次
    if (why && Date.now() - lastBlockedToast > 5000) { lastBlockedToast = Date.now(); toast(why, 'error'); }
    // 脚本：让它的 await 收到拒绝（它能知道没改成）。前端卡照旧静默返回 undefined（现有的卡没有 catch，改成拒绝只会多一条未处理的错误）
    if (ctx?.kind === 'script') throw new Error(`${method} 没有执行：${why || '正在切换存档 / 角色卡'}`);
    return true;
}

// ───────────────────────────── 变量作用域 ─────────────────────────────

/** 现在能不能写变量；能 → null，不能 → 原因 */
function varWriteBlocked(ctx) {
    if (staleScript(ctx)) return '角色卡已经换了';
    if (ui.switching) return '正在切换存档';
    if (restoreActive()) return '正在恢复，请稍等';
    if (persist.stopped) return '已停止保存';
    if (persist.readOnly) return '这个标签页是只读的';
    return null;
}

/** 同一条「不支持」只记一次（按调用方 + 内容） */
const saidOnce = new Set();
function logOnce(ctx, level, text) {
    const key = `${ctx?.kind === 'script' ? 's:' + ctx.scriptId : 'm'}|${text}`;
    if (saidOnce.has(key)) return;
    if (saidOnce.size > 2000) saidOnce.clear();
    saidOnce.add(key);
    hostLog(ctx, level, text);
}

/**
 * option → 作用域 {kind, index?, scriptId?}。不合法抛错（调用方的 Promise 会 reject，错误文字进日志）。
 * write：写的时候 message 的 'latest' 指最后一楼（读的时候指最后一条没隐藏的楼），照酒馆助手
 */
function resolveScope(ctx, option, method, write) {
    const o = option && typeof option === 'object' && !Array.isArray(option) ? option : {};
    const type = o.type === undefined ? 'chat' : o.type;
    switch (type) {
        case 'chat': case 'global': return { kind: type };
        case 'character':
            if (!persist.cardId) throw new Error(`${method}：当前没有打开角色卡，没有角色卡变量`);
            return { kind: 'character' };
        case 'script':
            if (ctx?.kind !== 'script') throw new Error(`${method}：{type: 'script'} 只能在酒馆助手脚本里用，前端卡里没有脚本变量`);
            if (typeof ctx.scriptId !== 'string' || !ctx.scriptId) throw new Error(`${method}：Juttu 没法确定是哪个脚本在调用，没有脚本变量`);
            return { kind: 'script', scriptId: ctx.scriptId };
        case 'message': {
            const len = state.chat.length;
            if (!len) throw new Error(`${method}：聊天里还没有消息，没有楼层变量`);
            let index;
            if (o.message_id === undefined || o.message_id === 'latest') {
                if (write) index = len - 1;
                else { index = -1; for (let i = len - 1; i >= 0; i--) if (!isHidden(state.chat[i])) { index = i; break; } }
                if (index < 0) return { kind: 'empty' };   // 全都隐藏了：读到 {}
            } else {
                index = resolveMessageId(o.message_id, len);
                if (index === null) throw new Error(`${method}：楼层号 ${safeJson(o.message_id)} 超出了范围 [${-len}, ${len})`);
            }
            return { kind: 'message', index };
        }
        case 'preset': case 'extension':
            logOnce(ctx, 'unimplemented', `${method}({type: '${type}'})：Juttu ${type === 'preset' ? '暂不支持预设变量' : '不支持扩展变量'}，读到的是 {}、写入被忽略`);
            return { kind: 'empty' };
        default:
            throw new Error(`${method}：不认识的变量类型 ${safeJson(type)}（应为 chat / global / character / script / message）`);
    }
}

/** 卡里这个脚本带的 data（脚本变量的初值） */
function scriptInitialData(scriptId) {
    const s = flattenScripts(cardScripts(state.card)).find(x => x.id === scriptId);
    return varOps.isPlain(s?.data) ? s.data : {};
}

/** 角色卡 / 脚本变量要等这张卡的 cardvars 读回来；别的作用域马上做（保持同步，现有代码和测试会同步读结果） */
function withScope(scope, fn) {
    if ((scope.kind === 'character' || scope.kind === 'script') && persist.cardVars === undefined) return cardVarsReady().then(fn);
    return fn();
}

/** 作用域现在的表（不拷贝，只读）。script-host.js 推副本时也用它（{kind:'chat'|'global'|'character'} / {kind:'script', scriptId}） */
export function readScope(scope) {
    switch (scope.kind) {
        case 'chat': return state.variables.local ?? {};
        case 'global': return state.variables.global ?? {};
        case 'character': return persist.cardVars?.character ?? cardCharacterVars(card().raw);
        case 'script': {
            const s = persist.cardVars?.scripts;
            return s && Object.hasOwn(s, scope.scriptId) ? s[scope.scriptId] : scriptInitialData(scope.scriptId);
        }
        case 'message': return messageVarsOf(state.chat[scope.index]);
        default: return {};
    }
}

/** 整张表换成 value（value 已清洗）。存盘、刷新检查器的变量显示 */
function writeScope(scope, value) {
    switch (scope.kind) {
        case 'chat': state.variables.local = value; break;
        case 'global': state.variables.global = value; break;
        case 'character': setCardVarsField('character', value); break;
        case 'script': setCardVarsField('scripts', { ...(persist.cardVars?.scripts ?? {}), [scope.scriptId]: value }); break;
        case 'message': setMessageVars(state.chat[scope.index], value); break;
        default: return;   // empty：忽略
    }
    save();
    if (scope.kind === 'chat' || scope.kind === 'global') renderInspector();
}

/** 外来的变量表：必须是普通对象；清洗（任何一层的危险键丢掉、限大小）。不合法抛错 */
function cleanVars(ctx, vars, method) {
    if (!varOps.isPlain(vars)) throw new Error(`${method}：变量必须是一个对象`);
    const r = varOps.sanitize(vars);
    if (!r.ok) throw new Error(`${method}：${r.error}`);
    if (r.dropped) hostLog(ctx, 'warn', `${method}：${r.dropped} 个变量名（__proto__ / constructor / prototype）不允许，已忽略`);
    return r.value;
}

/** 变量写的公共流程：解析作用域 → 拒绝条件 → 等 cardvars → 算新表 → 写 → 返回 compute 的结果 */
function varWrite(ctx, option, method, compute) {
    const scope = resolveScope(ctx, option, method, true);
    const why = varWriteBlocked(ctx);
    if (why) { hostLog(ctx, 'warn', `${method} 没有执行：${why}`); throw new Error(`${method} 没有执行：${why}`); }
    return withScope(scope, () => {
        if (varWriteBlocked(ctx)) throw new Error(`${method} 没有执行：${varWriteBlocked(ctx)}`);   // 等 cardvars 的期间可能换了卡
        if (scope.kind === 'message' && !state.chat[scope.index]) throw new Error(`${method}：这一楼已经不在了`);
        const { next, result } = compute(readScope(scope));
        if (next !== undefined) writeScope(scope, next);
        return result;
    });
}

const vclone = v => structuredClone(v ?? {});

// ───────────────────────────── 宿主方法 ─────────────────────────────
// 每个方法：(ctx, ...卡传来的参数)。卡传来的参数什么都可能是，一律校验。

const hostImpl = {
    getChatMessages: (ctx, range, option) => hostChatMessages(range, option),
    setChatMessages: (ctx, updates) => {
        if (writeBlocked(ctx, 'setChatMessages')) return;
        // 先把楼层号校验、换算好（不合法的整条跳过），后面只用换算后的下标
        const list = [];
        for (const u of [].concat(updates ?? [])) {
            if (!u || typeof u !== 'object') continue;
            const i = msgIndex(ctx, u.message_id, 'setChatMessages');
            if (i !== null) list.push({ u, i });
        }
        // is_hidden（酒馆助手 setChatMessages 可以改它，对应酒馆的 is_system）：先收集，最后一次性走 setHidden，
        // 和界面上的「隐藏 / 取消隐藏」同一条路（只改标记、不碰记忆，规则见 memory-fold.js 文件头「隐藏楼层」）
        const hideIds = [], showIds = [];
        for (const { u, i } of list) if (typeof u.is_hidden === 'boolean') (u.is_hidden ? hideIds : showIds).push(i);
        // 拒绝条件和界面上的按钮一样（正在生成、正在恢复备份、已停止保存、只读），开头的 writeBlocked 已经整个拦过了
        if (hideIds.length || showIds.length) {
            setHidden(state.chat, hideIds, true);
            const shown = setHidden(state.chat, showIds, false).changed.length;
            ui.previewIsSent = false;
            if (shown) setTimeout(ensureMemories, 0);   // 同界面：只有取消隐藏才可能多出待压缩的轮
        }
        let editedFrom = Infinity;   // 原文被改的最早一楼（MVU 从这里重算，见循环后面）
        for (const { u, i } of list) {
            const m = state.chat[i];
            // 原文真的变了：和手动编辑同一条规则（2026-11-29）——外置记忆不作废、不重压、不发请求，
            // 这一轮已经压好的话只打「原文改过」（memory-fold.js markTurnEdited）。所以也不用 ensureMemories：没有哪一轮因此变成待压缩
            if (typeof u.message === 'string') {
                // 草稿（还没存档的新对话）里只有开场白一楼、前端卡 / 脚本改写它：算卡「显示开场白」的一部分（和一打开就写变量一样不算动过），
                // 基线跟着换成新文字，不因此建档（2026-12-09；用户反馈过「只是看开场白就多出存档」）。界面上的「编辑」不走这里，照旧算动过
                const draftGreeting = i === 0 && persist.draft && greetingPager(1) !== null;
                // 划线跟着平移 / 删掉，和界面上的编辑同一条规则（state.js highlightsAfterEdit）
                if (m.content !== u.message) { const before = m.content; m.content = u.message; markTurnEdited(state.chat, i); highlightsAfterEdit(i, before, m.content); editedFrom = Math.min(editedFrom, i); }
                if (draftGreeting && persist.chatMeta.greeting) persist.chatMeta.greeting.text = m.content;
                ui.rendered.delete(i);
            }
            // data = 这一楼当前候选的楼层变量（整张换掉；酒馆助手 setChatMessages 也是整张换）。不碰原文，所以不作废记忆
            if (u.data !== undefined) {
                if (varOps.isPlain(u.data)) {
                    const r = varOps.sanitize(u.data);
                    if (r.ok) setMessageVars(m, r.value); else hostLog(ctx, 'warn', `setChatMessages：第 ${i} 楼的 data 没有写入（${r.error}）`);
                } else hostLog(ctx, 'warn', `setChatMessages：第 ${i} 楼的 data 不是对象，没有写入`);
            }
            // 酒馆里第 0 楼的 swipe 就是各个开场白；卡片首页的「选开场白」按钮走的是这条路。swipe_id 的数法和开场白翻页一样（过滤掉空开场白后的下标）
            if (i === 0 && Number.isInteger(u.swipe_id)) {
                const c = card();
                const greeting = [c.firstMes, ...c.alternateGreetings].filter(Boolean)[u.swipe_id];
                if (greeting != null) {
                    if (greetingPager(1)) {
                        // 草稿 / 没动过的旧存档：和点开场白翻页完全一样（chat.js setGreetingAt：原地换第 0 楼并换掉「没动过」的基线，
                        // 翻页上的「2/5」跟着变）。以前这里当「脚本改原文」处理，草稿的第 0 楼和基线对不上 → 一换就建了档（2026-12-09 查到的）
                        setGreetingAt(u.swipe_id);
                    } else {
                        const text = permanentRegex(substitute(greeting, macroContext([], state.variables)), 'assistant');
                        // 聊过的存档里换开场白是「脚本改原文」：同上，只打「原文改过」
                        if (m.content !== text) { const before = m.content; m.content = text; markTurnEdited(state.chat, 0); highlightsAfterEdit(0, before, text); }
                        ui.rendered.delete(0);
                    }
                }
            }
        }
        // 用 MVU 的存档：原文改了的楼起到最后一楼按新原文重算状态（和真 MVU 有意不同，见 ui/mvu-sync.js mvuEdited），和这次改动同一次落盘。
        // 同一次调用里 data 也写了的话，这里的重算会盖掉那几楼 data 里 MVU 的键（非 MVU 的键留着）
        if (editedFrom !== Infinity && mvuEdited(editedFrom, { byScript: true }) === 'throttled') {
            hostLog(ctx, 'warn', `setChatMessages：第 ${editedFrom} 楼的正文 2 秒内被反复改写，这次没有重算 MVU 变量（防止脚本在变量事件里改正文、来回触发停不下来）`);
        }
        save(); renderAll();
    },
    setChatMessage: (ctx, update, messageId) => hostImpl.setChatMessages(ctx, [{ message_id: messageId, ...(typeof update === 'string' ? { message: update } : (update && typeof update === 'object' ? update : {})) }]),
    getLastMessageId: () => state.chat.length - 1,

    getVariables: (ctx, option) => { const s = resolveScope(ctx, option, 'getVariables', false); return withScope(s, () => vclone(readScope(s))); },
    replaceVariables: (ctx, vars, option) => {
        const v = cleanVars(ctx, vars, 'replaceVariables');
        return varWrite(ctx, option, 'replaceVariables', () => ({ next: v, result: undefined }));
    },
    insertOrAssignVariables: (ctx, vars, option) => {
        const v = cleanVars(ctx, vars, 'insertOrAssignVariables');
        return varWrite(ctx, option, 'insertOrAssignVariables', cur => { const next = varOps.merge(cur, v); return { next, result: vclone(next) }; });
    },
    insertVariables: (ctx, vars, option) => {
        const v = cleanVars(ctx, vars, 'insertVariables');
        return varWrite(ctx, option, 'insertVariables', cur => { const next = varOps.insert(cur, v); return { next, result: vclone(next) }; });
    },
    // 酒馆助手：按 lodash 路径删，返回 {variables: 删后的整张表, delete_occurred}。路径不合法 / 有危险键：不删，记日志
    deleteVariable: (ctx, path, option) => varWrite(ctx, option, 'deleteVariable', cur => {
        const r = varOps.unset(cur, path);
        if (r.bad) hostLog(ctx, 'warn', `deleteVariable：路径 ${safeJson(path)} 不合法（或含 __proto__ / constructor / prototype），没有删`);
        return { next: r.deleted ? r.value : undefined, result: { variables: vclone(r.value), delete_occurred: r.occurred } };   // 照 lodash unset：没有的路径也是 true
    }),
    /** 酒馆助手 getAllVariables：全局 → 角色卡 →（脚本里）脚本 → 聊天 →（前端卡里）0 楼到本楼的楼层变量，后面的同名变量盖前面的（浅合并） */
    getAllVariables: (ctx) => {
        const go = () => {
            const out = {};
            const add = t => { for (const [k, v] of Object.entries(t ?? {})) if (k !== '__proto__') out[k] = v; };
            add(readScope({ kind: 'global' }));
            if (persist.cardId) add(readScope({ kind: 'character' }));
            if (ctx?.kind === 'script') add(readScope({ kind: 'script', scriptId: ctx.scriptId }));
            add(readScope({ kind: 'chat' }));
            if (ctx?.kind === 'message') for (let i = 0; i <= Math.min(ctx.messageId, state.chat.length - 1); i++) add(messageVarsOf(state.chat[i]));
            return vclone(out);
        };
        return persist.cardId && persist.cardVars === undefined ? cardVarsReady().then(go) : go();
    },

    triggerSlash: (ctx, command) => runSlash(command, ctx),
    substitudeMacros: (ctx, text) => substitute(String(text ?? ''), macroContext(state.chat, structuredClone(state.variables))),
    // name：不给 / 'current' / 这张卡的名字 → 这张卡；别的名字（别的卡）→ null（我们只给当前卡）
    getCharData: (ctx, name) => (name === undefined || name === null || name === 'current' || name === card().name ? structuredClone(card().raw) : null),
    /** 建前端卡 iframe 时（render.js buildFrame）：这一刻的变量副本 + 聊天副本 + 这张卡用不用 MVU（用就给 iframe 一个 Mvu 对象）。不在任何白名单里，卡调不到 */
    getFrameData: (ctx) => ({ vars: frameVarsSnapshot(ctx?.messageId ?? -1), chat: frameChatSnapshot(), mvu: !!mvuWanted() }),
    /**
     * 前端卡里的 Mvu.parseMessage(text, old)：在 old 的副本上跑一遍 MVU 的更新（同一份 mvu.js；前端卡里没有监听器，和真 MVU 在
     * 没有守卫脚本时的结果一样），返回新数据，不写楼层。宏照 MVU 先替换（变量用副本，{{setvar}} 不生效）
     */
    mvuParseMessage: (ctx, text, old) => {
        if (!varOps.isPlain(old)) throw new Error('Mvu.parseMessage：old_data 必须是一个对象');
        const r = varOps.sanitize(old);
        if (!r.ok) throw new Error(`Mvu.parseMessage：${r.error}`);
        const data = structuredClone(r.value);
        const out = mvuUpdate(String(text ?? ''), data, { macros: mvuMacros() });
        for (const e of out.errors) hostLog(ctx, 'warn', `Mvu.parseMessage：${e}`);
        return data;
    },
    getContextSnapshot: () => ({
        name1: state.persona.name, name2: card().name, characterId: 0, chatId: 'smalltalk',
        // is_system 照酒馆的含义 = 隐藏楼层（旁白在酒馆里 is_system 是 false）
        chat: state.chat.map((m, i) => ({ name: m.name, is_user: m.role === 'user', is_system: isHidden(m), mes: m.content, message_id: i })),
    }),
    createChatMessages: (ctx, msgs) => {
        // 被拒绝时整个调用都不建（含 is_hidden: true 的：不能退成「建一条不隐藏的」，那样卡想藏起来的内容会被发给模型）
        if (writeBlocked(ctx, 'createChatMessages')) return;
        const list = [].concat(msgs ?? []);
        for (const m of list) {
            if (typeof m?.message !== 'string') continue;
            const role = ['user', 'assistant', 'system'].includes(m.role) ? m.role : 'assistant';
            const msg = { role, name: typeof m.name === 'string' ? m.name : (role === 'user' ? state.persona.name : card().name), content: m.message };
            if (m.is_hidden === true) msg.hidden = true;   // 酒馆助手 createChatMessages 也能直接建隐藏的楼
            if (varOps.isPlain(m.data)) { const r = varOps.sanitize(m.data); if (r.ok) msg.variables = [r.value]; }
            state.chat.push(msg);
        }
        ui.rendered.clear(); save(); renderAll(); scrollChatToEnd();
    },
    deleteChatMessages: (ctx, ids) => {
        if (writeBlocked(ctx, 'deleteChatMessages')) return;
        // 楼层号同样校验、换算（负数从末尾数）；不合法的跳过
        const drop = new Set();
        for (const id of [].concat(ids ?? [])) { const i = msgIndex(ctx, id, 'deleteChatMessages'); if (i !== null) drop.add(i); }
        if (!drop.size) return;
        // 前端卡可以单删任意一楼（酒馆的接口就是这样）：删掉的楼后面那一轮变了（少了输入，或两轮并成一轮），它的摘要作废重压
        invalidateAfterDelete(state.chat, drop); setTimeout(ensureMemories, 0);
        highlightsAfterDelete(drop);   // 任一端在被删的楼里的划线删掉，其余的楼号往前挪
        noteFloorHeights();   // 长存档重画时旧楼先放空壳：按现在的高度占位，滚动位置不跑（chat.js「楼层内容晚补」）
        state.chat = state.chat.filter((_, i) => !drop.has(i));
        ui.rendered.clear(); $('#chat').replaceChildren(); save(); renderAll(); drawFloorsInView();
        emitTavernEvent('message_deleted', state.chat.length);   // 酒馆：删完之后的楼数
    },
    getCharAvatarPath: () => state.avatar || null,   // data URL，本身就是绝对地址
    // 前端卡之间的转发 render.js 已经做了；这里再转给脚本沙箱（脚本发的事件由 script-host.js 转给前端卡，不经过这里）
    eventEmit: (ctx, name, ...args) => {
        if (ctx?.kind !== 'script' && typeof name === 'string') forwardFrameEvent(name, args);
        if (ctx?.kind !== 'script' && name === 'worldinfo_force_activate') noteForceActivate(args[0]);   // 下一次扫描强制激活（ui/worldbook-host.js）
    },
    // 卡 / 脚本的提示条（2026-11-23 安全复核）：文字前面标明来源、一律用中性样式（不用主页面「错误」的红），免得冒充「接口 key 失效，请重填」这类系统提示。
    // 限频：脚本沙箱在 script-host.js 按沙箱限（10 秒 5 条）；前端卡在这里合起来限（10 秒 5 条）；同屏条数 dom.js toast 另有上限
    toastr: (ctx, kind, text) => {
        const body = String(text ?? '').slice(0, 300);
        const key = ctx?.kind === 'script' ? `s:${ctx.cardId}` : 'frames';
        const now = Date.now();
        const times = (toastTimes.get(key) ?? []).filter(t => now - t < 10000);
        if (times.length >= 5) { hostLog(ctx, 'info', `提示条太多，没显示：${body.slice(0, 200)}`); return; }
        times.push(now);
        toastTimes.set(key, times);
        toast(ctx?.kind === 'script' ? `脚本「${ctx.scriptName ?? '?'}」：${body}` : `前端卡：${body}`, 'from-card');
    },
};
const toastTimes = new Map();   // 'frames' | 's:<卡 id>' → 最近 10 秒的时间戳

/** 宿主方法的名单（render.js 的前端卡白名单 BRIDGED_API、script-stub.js 的脚本白名单都是它的子集） */
export const HOST_METHOD_NAMES = Object.freeze(Object.keys(hostImpl));

/**
 * 按名字调一个宿主方法。不认识的名字记一条 unimplemented、返回 undefined。正在切换存档时抛错（这时的调用不知道该落在哪个存档里）。
 * @param {string} method
 * @param {any[]} args
 * @param {{kind: 'message', messageId: number} | {kind: 'script', cardId: string, scriptId: string, scriptName?: string}} ctx
 */
let wbMethods = null;
const wbFn = name => { wbMethods ??= makeWorldbookMethods(hostLog); return Object.hasOwn(wbMethods, name) ? wbMethods[name] : null; };

export function callHost(method, args, ctx) {
    if (ui.switching) throw new Error('正在切换存档，这次调用没有执行');
    if (staleScript(ctx)) throw new Error('角色卡已经换了，这次调用没有执行');
    // 世界书接口（wb* 开头，ui/worldbook-host.js；只在脚本沙箱的白名单里）：第一次用到时才建（避免 UI 模块之间的循环依赖在模块顶层求值）
    const fn = Object.hasOwn(hostImpl, method) ? hostImpl[method] : (typeof method === 'string' && method.startsWith('wb') ? wbFn(method) : null);
    if (!fn) {
        hostLog(ctx, 'unimplemented', `${method}(${safeJson(args)})`);
        return undefined;
    }
    return fn(ctx, ...(Array.isArray(args) ? args : []));
}

/**
 * 旧的直接调用口（浏览器测试、调试用）：参数和卡调用时一样，上下文是「不知道在哪一楼的前端卡」。
 * 不经过 callHost 的切换检查（和以前一样）。
 */
export const hostMethods = Object.fromEntries(HOST_METHOD_NAMES.map(name => [name, (...args) => hostImpl[name](ANON, ...args)]));

/** 日志的总条数上限（前端卡和脚本合在一起；手机 Settings 显示最后 120 条，「脚本」页只显示脚本的） */
const LOG_LIMIT = 500;

export const frameHost = {
    call(method, args, messageId) {
        return callHost(method, args, { kind: 'message', messageId: Number.isInteger(messageId) ? messageId : -1 });
    },
    /** entry：{messageId, level, text}（前端卡）或 {scriptId, scriptName, level, text}（脚本） */
    log(entry) {
        ui.frameLog.push({ ...entry, time: new Date().toLocaleTimeString() });
        if (ui.frameLog.length > LOG_LIMIT) ui.frameLog.splice(0, ui.frameLog.length - LOG_LIMIT);
        renderMiscLog();
        if (entry.scriptId !== undefined) renderScriptLog();
    },
};

/**
 * 给某一次渲染用的宿主：记住这条消息是在哪个存档（epoch）里挂上去的。
 * 存档换了之后，旧 iframe 迟到的调用（比如异步回调里的 setChatMessages）直接丢掉，不会改到新存档。
 */
/**
 * 建 iframe 时宿主自己要的两样（render.js buildFrame：上下文快照、变量副本）。不是卡调用的、只读。
 * 进存档那一刻最后一楼的前端卡是在切换（ui.switching）还没结束时立刻建的，那时 callHost 会拒绝（切换保护）——以前被 render.js 的 catch 吞成 null，
 * 最后一楼的状态栏拿到 "context":null,"vars":null,"mvu":false（2026-12-12 性能测量发现，browser-tests/entry-frame-vars-ui.mjs）。
 * 现在这两样遇到切换中就等切换结束（最多 SWITCH_WAIT_MS）再取：切换保护本身不放松（卡发起的调用照旧拒绝），快照拿的也是切换完成之后的状态
 */
const BOOT_READS = new Set(['getContextSnapshot', 'getFrameData']);
const SWITCH_WAIT_MS = 10000;
function afterSwitch() {
    if (!ui.switching) return Promise.resolve();
    return new Promise(resolve => {
        const t0 = Date.now();
        (function poll() { if (!ui.switching || Date.now() - t0 > SWITCH_WAIT_MS) resolve(); else setTimeout(poll, 30); })();
    });
}

export function frameHostFor(epoch) {
    return {
        call(method, args, messageId) {
            if (BOOT_READS.has(method) && ui.switching) {
                return afterSwitch().then(() => {
                    if (epoch !== persist.epoch) throw new Error('这条消息所在的存档已经不是当前存档');
                    return frameHost.call(method, args, messageId);
                });
            }
            if (epoch !== persist.epoch) {
                console.warn(`前端卡调用 ${method} 来自已经切走的存档，已丢弃`);
                throw new Error('这条消息所在的存档已经不是当前存档');
            }
            return frameHost.call(method, args, messageId);
        },
        log(entry) { if (epoch === persist.epoch) frameHost.log(entry); },
        /** render.js 回 RPC 结果之前调：变量副本的改动先推过去 */
        flush() { if (epoch === persist.epoch) flushFrameVars(); },
    };
}
