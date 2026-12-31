// 拼装流水线：脚本 / 条目汇总、宏上下文、computePrompt、永久改写与显示用正则、预览刷新。
// 想看一次生成到底发生了什么，从 computePrompt() 读起。

import { substitute } from '../macros.js';
import { scanWorldInfo, effectiveWiSettings } from '../worldinfo.js';
import { isBookActiveFor, entriesForCard } from '../books.js';
import { assemble, resolveContextLimit, messageTokens } from '../assemble.js';
import { normalizeAuthorNote } from '../author-note.js';
import { runRegexScripts } from '../regex.js';
import { displayMap } from '../highlight.js';
import { splitReasoning, splitThinkOn } from '../reasoning.js';
import { isGuideCard, guidePageCount } from '../guide-card.js';
import { guideNavScripts, guidePageScript } from '../guide-nav.js';
import { $ } from './dom.js';
import { state, ui, card, preset, persist } from './state.js';
import { foldChat } from './memory.js';
import { foldSendFloors, memoryChunkTexts, placeMemory, turnFailed } from '../memory-fold.js';
import { TABLES, tablesOf, tablesForChat, trimTables, cleanTableMax } from '../memory-table.js';
import { makeTemplateEnv, evaluateTemplate, evaluateCondition, prepareWorldEntries, stripChatTemplates, latestMessageVars, newBudget, createVarSession, flushVarSession } from '../prompt-template.js';
import { setMessageVars } from '../script-sync.js';
import { varOps } from '../vars-ops.js';
import { templatePass } from '../template-pass.js';
import { cardCharacterVars } from '../scripts.js';
import { renderInspector } from './shell.js';
import { recordSent } from './sent-log.js';
import { modelCtxOf } from './model-picker.js';   // 只在函数体里调用
import { renderChatInfo } from './chat.js';   // 循环依赖（chat.js 也导入本文件）：只在函数体里调用，安全
import { wiEntriesNote } from './worldbook-host.js';   // 世界书事件的日志（循环依赖：只在函数体里调用）
import { stripStatusPlaceholder } from '../mvu.js';
import { buildStyleRef, STYLE_REF_ID, STYLE_REF_PROMPT } from '../style-ref.js';

// ───────────────────────────── 拼装的入口 ─────────────────────────────

/**
 * 正则脚本的执行顺序：全局 → 预设 → 角色卡（和酒馆 engine.js 一致）
 * c：哪张卡的自带正则，默认当前卡。Clippings 的「原貌」给非当前卡画楼层时传那张卡（从存储读的卡对象）：
 * 全局和预设照旧用现在的——聊天区里打开那张卡时跑的也正是这一组。
 */
export function allScripts(c = card()) {
    const tag = (list, origin) => (list ?? []).map(s => (s.origin = origin, s));
    return [
        ...tag(state.globalRegex, 'global'),
        ...tag(preset().extensions?.regex_scripts, 'preset'),
        ...tag(c.regexScripts, 'card'),
    ];
}

/**
 * 这一次参与拼装的世界书条目：当前卡内嵌的那本（没被整本关掉时，见 cardBookActive）+ 对当前卡生效的额外世界书
 * （books.js isBookActiveFor：启用、且范围是「所有聊天」或绑定了当前卡）。关掉的、只对别的卡生效的书不在这里，扫描时根本看不到它们。
 * 「当前卡」用 persist.cardId（卡记录的 id）；还没有任何卡时是 null，于是只有「所有聊天」的书生效。
 * 返回的是条目【原对象】（「世界书」页直接改它们）。
 */
export function allEntries() {
    // 规则在 books.js entriesForCard（手机聊天也用它，两边一定一样）
    return entriesForCard(card(), persist.cardId, state.books);
}

/**
 * 卡自带的世界书这次参与拼装吗：没被整本关掉（types.js Card.worldDisabled）。
 * 酒馆导入的卡绑定的书文件一起导进来了时，卡自带的这份会被关掉（酒馆运行时只用文件那本，见 tavern-convert.js applyWorldRules）。
 */
export const cardBookActive = () => card().worldDisabled !== true;

/**
 * 「按存档固定」的随机种子：当前卡 id + 当前存档 id（{{pick}} 用；开了 stableRandom 时 {{random}} / {{roll}} 也用）。
 * 酒馆用的是聊天 ID 的哈希（macros.js getChatIdHash）；我们的「聊天」就是一个存档，存档 id 生成后不会变，所以刷新、重开浏览器都一样。
 * 没卡、还没存过档（persist.cardId 为 null）时返回 ''：macros.js 退回旧的「原文哈希 + 偏移」。
 * 注意没卡状态下第一次保存才分配 id（state.js ensureCardRecord），所以那种情况下第一次发送和之后的 pick 结果可能不同。
 */
export function macroSeed() {
    return persist.cardId && persist.chatId ? `${persist.cardId}:${persist.chatId}` : '';
}

/**
 * 当前存档的作者注释（ChatRecord.authorNote，运行时在 persist.chatMeta 上；没有 = 内置默认）。规范化过的完整五个字段。
 * 没卡状态 / 还没有存档记录时也是默认值（酒馆里不在聊天里时不插，但我们没卡时也能聊，默认值下只有世界书「作者注释上 / 下」的条目会受影响）
 */
export const currentAuthorNote = () => normalizeAuthorNote(persist.chatMeta?.authorNote);

/**
 * 宏上下文。who 不给 = 当前卡、当前存档（原来的行为，别的调用方都不传）。
 * who 给了（Clippings 的「原貌」给别的卡 / 别的存档画楼层，见 clip-look.js）：{card, seed, authorNote}——那张卡、那个存档的种子、那个存档的作者注释文字。
 */
export function macroContext(chat, variables, outlets = {}, who = null) {
    const c = who?.card ?? card();
    return {
        seed: who ? who.seed : macroSeed(),
        stableRandom: state.stableRandom === true,
        authorsNote: who ? who.authorNote : currentAuthorNote().prompt,   // {{authorsNote}}（macros.js）
        user: state.persona.name || 'User',
        char: c.name,
        description: c.description,
        personality: c.personality,
        scenario: c.scenario,
        persona: state.persona.description,
        mesExamples: c.mesExample,
        chat,
        variables,
        outlets,
    };
}

export const placementOf = msg => (msg.role === 'user' ? 1 : 2);

/**
 * 一次生成的完整流水线。
 * @param {import('./types.js').ChatMessage[]} chat
 * @param {{commit: boolean, wiEntries?: Object[]|null}} opts  commit=false 时用变量的副本，预览不会让 {{incvar}} 之类反复生效。
 *   wiEntries（2026-12）：这一次扫描用的世界书条目（卡脚本在 WORLDINFO_ENTRIES_LOADED 里改过的副本，chat.js 真发送前等来的，见 ui/worldbook-host.js）；
 *   不给 = allEntries()（预览、只读页、没有脚本沙箱时都是这样）。函数本身仍是同步的
 */
export function computePrompt(chat, { commit, wiEntries = null }) {
    const variables = commit ? state.variables : structuredClone(state.variables);
    const ctx = macroContext(chat, variables);
    const sub = text => substitute(text, ctx);

    // 0. 隐藏楼层（ChatMessage.hidden = 酒馆的 is_system）：酒馆 Generate 里第一步就是
    //      coreChat = chat.filter(x => !x.is_system)（script.js ~L4496）
    //    之后的一切都在 coreChat 上做，所以隐藏的楼：
    //      - 不发给模型；
    //      - 不算楼层深度：发送侧正则的深度（同处 options.depth = coreChat.length - index - 1）、@深度注入的位置
    //        （populationInjectionPrompts 在 coreChat 做成的消息上数）都只数可见的楼；
    //      - 不进世界书扫描：chatForWI = coreChat.map(...)（~L4624），扫描深度数的也是可见的楼；
    //      - 不占上下文预算（预算也是在 coreChat 做成的消息上算）。
    //    宏不一样：{{lastMessage}} / {{lastMessageId}} 读整个 chat（含隐藏），{{lastUserMessage}} / {{lastCharMessage}} 跳过隐藏
    //    （macros.js 里按 ChatMessage.hidden 过滤），所以宏上下文仍用完整的 chat。
    //    floors[k] = visible[k] 在完整记录里的楼层号，拼装结果里的出处、日志、budget 都用它，界面上的「#N」对得上。
    const floors = [];
    for (let i = 0; i < chat.length; i++) if (chat[i]?.hidden !== true) floors.push(i);
    const visible = floors.map(i => chat[i]);

    // 1. 世界书：扫描聊天记录（只看可见的楼），决定哪些条目被触发
    //    酒馆在扫描前先对第 0 楼（开场白）做宏替换（script.js ~L4490），所以开场白里 {{char}} 展开出的名字也能触发关键词。
    //    这一步在过滤之前对真正的 chat[0] 做：开场白被隐藏了就不在 coreChat 里，排在最前面的那楼不会被多替换一次
    //    回复开头的思考不参与扫描（酒馆的思考在入库时就从 mes 里拿走了，chatForWI 读的是 mes；promptContent 见下面「回复开头的思考」）
    const scanChat = visible.map((m, k) => {
        const c = promptContent(m);
        if (floors[k] === 0) return { ...m, content: sub(c) };
        return c === m.content ? m : { ...m, content: c };
    });
    // 1'. 提示词模板（ST-Prompt-Template，src/prompt-template.js 文件头）在世界书扫描之前的那一步：特殊条目拿走、@@if 条件、
    //     @@preprocessing 条目先算好模板再拿去扫描（所以算出来的文字能触发别的条目的关键词）、@@activate / @@dont_activate、开头的 @@ 行去掉。
    //     不用这些写法的卡：prepareWorldEntries 原样返回同一个数组，下面和以前逐字节一样
    const tplBudget = newBudget();
    // 写变量会话（prompt-template.js「写变量」一节）：模板里 setvar 一家写的都先记在这里、只改副本；真发送（commit）时最后才落到存储上
    const tplSession = createVarSession({ commit });
    // getwi / getchr / getprp 能读的：只有当前卡、这次生效的世界书、当前预设（读不到 key、接口、别的卡 / 存档、手机数据）
    const tplReaders = { entries: () => wiBase, card: () => card(), presetPrompts: () => (Array.isArray(preset().prompts) ? preset().prompts : []), substitute: sub };
    const tplEnv = () => makeTemplateEnv({ chat, variables, user: ctx.user, char: ctx.char, session: tplSession, readers: tplReaders });
    let preEnv = null;
    // 模板这一层出任何意外的错都不能让拼装失败：退到「只去掉模板块、不算」（prepareWorldEntries 不给 hooks），再不行就用原条目（最后那一遍还会去掉模板块）
    let wiPrep;
    const wiBase = Array.isArray(wiEntries) ? wiEntries : allEntries();   // 卡脚本改过的副本（见函数说明），没有就是原条目
    try {
        wiPrep = prepareWorldEntries(wiBase, {
            substitute: sub,
            evaluate: text => { const r = evaluateTemplate(text, preEnv ??= tplEnv(), { budget: tplBudget }); return { text: r.text, failures: r.failures }; },
            condition: expr => evaluateCondition(expr, preEnv ??= tplEnv(), { budget: tplBudget }),
        });
    } catch (e) {
        console.error('提示词模板（世界书预处理）出错，改为只去掉模板块', e);
        try { wiPrep = prepareWorldEntries(wiBase); } catch { wiPrep = { entries: wiBase, removed: [], ifUnknown: [], preprocessed: [], unsupported: [], special: [] }; }
    }
    const wiNote = wiEntriesNote(Array.isArray(wiEntries), commit);   // 「拼装」日志里说一句世界书条目是不是被卡脚本改过 / 预览没等脚本（ui/worldbook-host.js）
    const worldInfo = scanWorldInfo({ entries: wiPrep.entries, chat: scanChat, settings: effectiveWiSettings(state.wi), substitute: sub });

    // 2. 发送侧正则：每一楼进 prompt 之前先过一遍 promptOnly 脚本（带楼层深度）
    const scripts = allScripts();
    const regexHits = [];
    //    回复开头的思考在跑提示词正则【之前】去掉（酒馆里思考入库时就离开了正文，正则作用在不含思考的 mes 上）；开关关着 / 用户楼 = 原文
    //    最后去掉聊天正文里的 <% … %>：提示词模板扩展默认开着「生成时忽略消息里的模板」，做法就是一条只作用于发送的正则（prompt-template.js stripChatTemplates）。
    //    （扩展的那条正则挂在全局正则的最后、预设和卡的正则之前；这里放在所有正则之后——只有正则自己产出 <% %> 时才有差别）
    let chatTplStripped = 0;
    const transformChat = (msg, depth) => {
        const text = runRegexScripts(promptContent(msg), scripts, {
            placement: placementOf(msg), isPrompt: true, depth, substitute: sub,
            onApply: ({ script, before, after }) => regexHits.push({ script, depth, delta: after.length - before.length }),
        });
        const r = stripChatTemplates(text);
        chatTplStripped += r.removed;
        return r.text;
    };

    // 3. 拼装：预设条目 + 角色卡 + 世界书 + 聊天记录 → messages
    // 3'. 外置记忆：把较早的楼层从聊天记录里拿掉（世界书扫描和宏仍然看得到完整记录），稍后换成一块摘要
    //     切点 fold.cut 是完整记录里的楼层号（foldCut 数所有楼，规则见 memory-fold.js 文件头「隐藏楼层」），然后再去掉切点之后的隐藏楼层
    //     「这一轮发原文」（ChatMessage.memoryRaw，memory-fold.js 文件头）：切点之前标了的轮（和压缩失败的轮，2026-12-31）在 fold.raw 里，它们的原文按时间顺序放在聊天记录最前面，
    //     记忆块在它们的位置断开成几块（placeMemory）。都没有时 fold.raw 不存在，下面每一步都和以前一样
    const fold = foldChat(chat);
    const hiddenFloors = chat.length - floors.length;
    let sendChat, sendFloors = null;
    if (!hiddenFloors && !fold.raw) sendChat = fold.cut ? chat.slice(fold.cut) : chat;   // 没有隐藏楼层、没有发原文的轮：和以前完全一样
    else {
        sendFloors = foldSendFloors(chat, fold);
        sendChat = sendFloors.map(i => chat[i]);
    }
    const memTexts = memoryChunkTexts(fold.rows, fold.raw);
    // 记忆表格（memory-table.js；「记忆」页的开关，外置记忆也要开着）：整个聊天的改动执行出来的当前表格，
    // 作为单独一条 system 插在聊天记录深度 1（最后一条消息之前，同酒馆 @深度 1；assemble 的 depthMessages，和作者注释 / 世界书 @深度同一套插入）。
    // 为什么放这么靠后：表格每压一轮就可能变，放在记忆块里会让记忆块往后的整段历史每轮都吃不到提示缓存；放在深度 1，
    // 它前面的预设、记忆块、原文历史都不受它影响，缓存只断在最后一小段。打缓存标记的断点（openai-shared.js cacheBreakpoints）
    // 跳过 system、标在深度 1 的那条回复上——正好在表格之前，所以下一次请求还能命中。
    // 预算：和别的注入条目一样在聊天循环里占（从新到旧放，它挨着最新那条，几乎不会被丢）。开关关着 / 表格是空的 → 不传，下面每一步都和以前逐字相同
    // 行数上限（state.memory.tableMax，用户手动填）：超出的行这里藏掉不发，存储里的改动不动（memory-table.js trimTables）
    const tableLimits = cleanTableMax(state.memory?.tableMax);
    const tableText = state.memory?.enabled && state.memory.table === true ? tablesForChat(trimTables(tablesOf(chat, undefined, TABLES, tableLimits), tableLimits).tables, state.persona.name || 'User') : '';
    const depthMessages = tableText ? [{ depth: 1, role: 'system', text: tableText, src: { kind: 'memory', id: 'memory-table', label: '记忆表格' } }] : undefined;

    // 3''. 上下文上限：先外置记忆、后上限。
    //   - 已经被摘要替代的旧楼层不在 sendChat 里，自然不计入预算；
    //   - 摘要块本身由我们插在后面，但必须先占预算（reserved），相当于又一条必需内容；
    //   - 上限只在 sendChat 里从最老的开始丢。被丢的楼层还在 state.chat 里，ensureMemories 照样会给它们压摘要，
    //     等它们超出「保留最近 N 楼」时就会被折叠进记忆块——不会因为这次没发而失去被记住的机会。
    const limitInfo = resolveContextLimit(state.contextLimit, preset(), modelCtxOf(state.chatModel));   // 第三个参数：聊天模型在服务端实际的上下文（有就按 85% 封顶）
    const contextLimit = limitInfo.limit
        ? { ...limitInfo.limit, reserved: memTexts.reduce((n, t) => n + messageTokens({ role: 'system', content: t }), 0) }
        : null;

    const { messages, log, budget } = assemble({
        preset: preset(), card: card(), persona: state.persona, chat: sendChat, worldInfo, variables, transformChat,
        // assemble 看到的是截短（并去掉隐藏楼层）后的记录，楼层号要换回完整记录里的，界面上才对得上
        chatOffset: fold.cut, chatFloors: sendFloors ?? undefined, contextLimit,
        // 宏读完整记录（含隐藏、含被折叠的楼）：{{lastMessageId}} 是完整记录里的楼层号，同酒馆。
        // 【有意保留的行为变化】（隐藏楼层那次改动起）：外置记忆已经折叠时，{{lastMessageId}} / {{lastMessage}} /
        // {{lastUserMessage}} / {{lastCharMessage}} 看到的也是完整记录，而不是截短后的 sendChat。
        // 以前传的是截短后的记录，于是折叠一发生 {{lastMessageId}} 就从「真实的最后楼层号」变成「截短后的长度 − 1」——
        // 记忆只是「少发原文」，不该改变宏的含义；酒馆里也没有这种截短，宏读的一直是整个 chat。
        // 不要改回去（test/hide.test.mjs「macroChat：外置记忆折叠后宏仍看完整记录」钉着）
        macroChat: chat,
        // assemble 用自己的宏上下文（不是上面的 ctx）：种子和稳定随机的开关要单独传过去，不然预设条目里的 pick / random 不按存档固定
        macroSeed: ctx.seed, stableRandom: ctx.stableRandom,
        // 作者注释：「这一轮插不插」按 macroChat（完整记录，含隐藏楼层——酒馆数的是整个 chat 里的 is_user）数用户消息；
        // 「聊天内」的深度和别的 @深度 条目一样按发出去的 sendChat 数（隐藏的楼不算、折叠进记忆的楼不在里面）
        authorNote: currentAuthorNote(),
        depthMessages,
        // 文风参考（占位条目）：这里只管把完整记录第 0 楼变成那块文字；要不要发、放在哪由 assemble 定——
        // 第 0 楼在不在发出去的历史里，它靠上面的 chatOffset / chatFloors 就认得出
        styleRef: styleRefOf(chat, variables),
    });

    // 记忆块插进去（memory-fold.js placeMemory：没有发原文的轮时只有一块、插在第一条聊天记录前面，和以前逐字相同）
    const placed = placeMemory(messages, fold.rows, fold.raw);

    // 最终提示词上的那一遍（template-pass.js 文件头）：酒馆助手的 {{get_/format_…_variable::…}}，再算每条消息里的 <% %> 模板。
    // 消息里没有这两样时什么都不变（messages 还是同一个数组、同一批对象）
    const preKeys = new Set(wiPrep.preprocessed.map(p => `${p.entry.book ?? ''}\u0000${p.entry.uid}`));
    const tp = templatePass(messages, {
        env: tplEnv, budget: tplBudget,
        macroVars: {
            message: () => latestMessageVars(chat), chat: variables.local, global: variables.global, preset: {},
            character: () => persist.cardVars?.character ?? cardCharacterVars(card().raw),
        },
        mark: preKeys.size ? s => s.kind === 'worldinfo' && preKeys.has(`${s.book ?? ''}\u0000${s.id}`) : undefined,
        special: wiPrep.special, substitute: sub,
    });
    if (tp.changed) messages.splice(0, messages.length, ...tp.messages);
    log.push(...templateLog(wiPrep, chatTplStripped), ...tp.log);
    // 模板写的变量：只有真发送才落到存储上（state.variables、这次聊天里的楼层对象），和这次发送的其它改动同一次 save()；预览的会话直接扔掉
    if (commit) {
        try { log.push(...flushVarSession(tplSession, { variables, chat, setMessageVars, sanitize: v => varOps.sanitize(v) })); } catch (e) {
            log.push({ level: 'warn', message: `提示词模板：写变量落盘时出错（${e.message}），这次的变量改动没有存` });
        }
    }
    if (wiNote) log.push(wiNote);
    if (tableText) log.push({ level: 'info', message: messages.some(m => m.sources?.some(s => s.id === 'memory-table'))
        ? `外置记忆：记忆表格 ${tableText.length} 字，单独一条插在最后一条消息之前（深度 1）`
        : '外置记忆：记忆表格超出上下文上限，这次没发' });
    if (fold.raw) {
        const rawReplies = fold.raw.filter(i => chat[i]?.role === 'assistant');
        const failedN = rawReplies.filter(i => turnFailed(chat[i])).length, rawTurns = rawReplies.length - failedN;
        const why = [rawTurns ? `${rawTurns} 轮设成了发原文（「记忆」页手动切的）` : '', failedN ? `${failedN} 轮压缩失败、没有摘要` : ''].filter(Boolean).join('、');
        log.push({ level: 'info', message: `外置记忆：第 0–${fold.cut - 1} 楼里有 ${why}，按时间顺序照发原文；`
            + (fold.rows.length ? `其余改为 ${fold.rows.length} 行摘要，分成 ${placed.length} 块插在对应位置` : '其余没有要发的摘要') });
    } else if (fold.rows.length) {
        log.push({ level: 'info', message: `外置记忆：第 0–${fold.cut - 1} 楼不再发送原文，改为 ${fold.rows.length} 行摘要，插在聊天记录之前` });
    }
    // 隐藏楼层的小结（只在「拼装」页的日志里；聊天区顶上那句 2026-12-11 删了，见 chat.js renderChatInfo）
    const hidden = hiddenSummary(chat);
    // 隐藏的回复，它的摘要和填进记忆表格的内容也不发（memory-fold.js 文件头「隐藏楼层」；foldCut 和 tablesOf 里已经滤掉了，这里只是说一声）
    if (hidden.count) log.push({ level: 'info', message: `有 ${hidden.count} 楼已隐藏（${hidden.text}），不发给模型，也不算楼层深度、不参与世界书扫描`
        + (state.memory?.enabled ? '；隐藏的回复的记忆（摘要、记忆表格里它填的内容）也不发' : '') });

    if (commit) recordSent(messages);   // 真发送才记，「拼装」页拿它和之后的预览对比（纯展示）
    return { messages, log, worldInfo, regexHits, variables, fold, budget: budget ?? null, limitInfo, hidden };
}

/**
 * 第 0 楼 → 文风参考块（types.js「补记：文风参考」）。第 0 楼不是角色的回复 / 处理完是空的 = undefined。
 * 自带说明书卡也不发：它的开场白是目录和按钮，不是行文
 * 宏用变量的副本求值：这块多半用不上（开场白还在历史里），开场白里的 {{setvar}} / {{incvar}} 不能因为它多执行一遍
 */
function styleRefOf(chat, variables) {
    const first = chat[0];
    if (first?.role !== 'assistant' || isGuideCard(card())) return undefined;
    let ctx = null;
    const text = buildStyleRef(promptContent(first), {
        substitute: t => (/\{\{|</.test(t) ? substitute(t, ctx ??= macroContext(chat, structuredClone(variables))) : t),   // 没有宏就不拷变量；< 是 <user> 那类老写法
        stripTemplates: t => stripChatTemplates(t).text,
    });
    return text ? { text, src: { kind: 'styleRef', id: STYLE_REF_ID, label: STYLE_REF_PROMPT.name } } : undefined;
}

/** 提示词模板在世界书扫描前那一步、以及聊天正文过滤的日志（「拼装」页的拼装日志里看得到） */
function templateLog(prep, chatStripped) {
    const out = [];
    const names = list => list.slice(0, 6).map(e => `「${e.comment || `条目 ${e.uid}`}」`).join('、') + (list.length > 6 ? ` 等 ${list.length} 条` : '');
    // 生成侧的特殊条目（[GENERATE:…] / @@generate_*）由最后那一遍注入（template-pass.js 会单独说）；这里只说没做的和没生效的
    const special = prep.removed.filter(r => r.why === 'special' && !r.gen).map(r => r.entry);
    const genOff = prep.removed.filter(r => r.why === 'special' && r.gen && !r.used).map(r => r.entry);
    const ifFalse = prep.removed.filter(r => r.why === 'if').map(r => r.entry);
    if (special.length) out.push({ level: 'warn', message: `提示词模板：${names(special)} 是扩展的「特殊条目」（[RENDER:…] / @INJECT / [InitialVariables]，或带 @@render_* / @@only_preload / @@initial_variables），扩展不把它们当普通世界书发；这些功能还没做，这次没发` });
    if (genOff.length) out.push({ level: 'info', message: `提示词模板：${names(genOff)} 是生成侧的特殊条目，但条目开着——扩展默认「特殊条目关着才生效」（或加 @@always_enabled），所以这次没用` });
    if (ifFalse.length) out.push({ level: 'info', message: `提示词模板：${names(ifFalse)} 的 @@if 条件不成立，没进世界书扫描` });
    if (prep.ifUnknown.length) out.push({ level: 'warn', message: `提示词模板：${names(prep.ifUnknown)} 的 @@if 条件没能算，照扩展的规矩当作成立（照常参与扫描）` });
    if (prep.preprocessed.length) {
        out.push({ level: 'info', message: `提示词模板：${names(prep.preprocessed.map(p => p.entry))} 带 @@preprocessing，在世界书扫描之前先算好了模板（算出来的文字参与扫描）` });
        const bad = prep.preprocessed.filter(p => p.failures.length);
        if (bad.length) out.push({ level: 'warn', message: `提示词模板：${names(bad.map(p => p.entry))} 里有 ${bad.reduce((n, p) => n + p.failures.length, 0)} 块模板没能算，已整块去掉、没发给模型。原因：${[...new Set(bad.flatMap(p => p.failures.map(f => f.reason)))].slice(0, 3).join('；')}` });
    }
    for (const u of prep.unsupported) out.push({ level: 'warn', message: `提示词模板：世界书条目「${u.entry.comment || `条目 ${u.entry.uid}`}」的装饰器 ${u.names.join('、')} 还没实现，按普通条目处理` });
    if (chatStripped) out.push({ level: 'info', message: `提示词模板：聊天记录里有 ${chatStripped} 块 <% … %>，按扩展的默认设置（生成时忽略消息里的模板）去掉了，不执行也不发` });
    return out;
}

// ───────────────────────────── 预览（「拼装」页那份）什么时候拼 ─────────────────────────────
// 2026-12-11 产品负责人定的：以前每次输入框一变（停 150 ms）就完整重拼一遍提示词，长存档里打字很卡。现在：
//   · 「拼装」页看得见（右侧面板开着、当前页是「拼装」）：任何变化都等停顿 PREVIEW_WAIT 毫秒再拼；打开那一刻（预览过期了的话）马上拼一次。
//   · 「拼装」页看不见：打字（app.js 的输入框监听传 {typing: true}）一律不拼。别的变化（换预设、改世界书、记忆压缩完……）只在还有人要看结果时拼：
//       - 「世界书」页看得见（它用预览的扫描结果标「这次激活了」）；
//       - 有上下文上限（聊天区顶上那句「最早的 N 楼超出上限没发」靠预览的 budget）。
//     都不要：不拼，ui.preview 清掉（聊天区顶上的提示按「没有预览」画，不留过期的数；变量显示退回 state.variables）。
//   · 【省掉的只有「重拼提示词」这一步，「重画右侧当前页签」照旧】（2026-12-12 修的回归：换卡后「正则」/ 脚本区还显示上一张卡）：
//     以前 refreshPreview 每次都会走到 renderInspector；很多调用方（换卡、换存档、导入、改预设 / 世界书 / 正则、记忆压缩完……）
//     其实就是靠它让右侧面板重画。所以除了打字，任何 refreshPreview 都在停 RENDER_WAIT（150 ms，和改动前一样）后重画当前页签和聊天区顶上的提示；
//     要不要先拼一遍提示词按上面的规则。打字只改输入框，除了「拼装」页没有哪一页显示它，所以打字时不重画别的页签。
//   · 真发送（chat.js generateReply）永远现拼，不经过这里。
let previewStale = true;
let previewTimer = null;
let previewTimerKind = null;   // 'compute'：拼完再重画；'render'：只重画
let previewWatch = null;
const PREVIEW_WAIT = 300;
const RENDER_WAIT = 150;
const NARROW_PANEL = '(max-width: 900px)';   // 同 drawer.js 的断点

/** 右侧面板的某一页现在看得见吗（窄屏看抽屉开没开、宽屏看面板收没收） */
export function panelTabVisible(tab) {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('#tabs button.active')?.dataset.tab !== tab) return false;
    const body = document.body;
    return matchMedia(NARROW_PANEL).matches ? body.classList.contains('drawer-open') : !body.classList.contains('panel-collapsed');
}

/** 聊天区顶上的「超出上限没发」提示要不要预览：有生效的上下文上限才要 */
function budgetNoteWanted() {
    try { return resolveContextLimit(state.contextLimit, preset(), modelCtxOf(state.chatModel)).limit !== null; } catch { return true; }
}

function runPreview() {
    previewTimer = null;
    previewTimerKind = null;
    if (ui.busy) return;
    const pending = $('#send_textarea').value.trim();
    const chat = pending
        ? [...state.chat, { role: 'user', name: state.persona.name, content: pending }]
        : state.chat;
    try {
        ui.preview = computePrompt(chat, { commit: false });
        ui.preview.hypothetical = Boolean(pending);
        ui.previewIsSent = false;
    } catch (e) {
        console.error(e);
        ui.preview = { error: e };
    }
    previewStale = false;
    renderInspector();
    renderChatInfo();   // 聊天区顶上「有几楼超出上限没发」的提示跟着预览走
}

function schedulePreview(ms) {
    clearTimeout(previewTimer);
    previewTimerKind = 'compute';
    previewTimer = setTimeout(runPreview, ms);
}

/** 不拼提示词、只重画右侧当前页签（和聊天区顶上的提示）：没人要预览时的状态变化走这里 */
function runRenderOnly() {
    previewTimer = null;
    previewTimerKind = null;
    if (ui.busy) return;   // 同 runPreview：生成中不重画（收尾时 renderAll 会补）
    if (!ui.previewIsSent && ui.preview) ui.preview = null;   // 预览过期了又没人要：清掉，不留过期的数
    renderInspector();
    renderChatInfo();
}

function scheduleRender(ms) {
    clearTimeout(previewTimer);
    previewTimerKind = 'render';
    previewTimer = setTimeout(runRenderOnly, ms);
}

/** 盯着页签和面板的开合：预览过期时一打开「拼装」/「世界书」页就补拼一次（等着的只是「只重画」时也换成拼） */
function watchPanels() {
    if (previewWatch || typeof MutationObserver === 'undefined' || !document.querySelector('#tabs')) return;
    previewWatch = new MutationObserver(() => {
        if (previewStale && previewTimerKind !== 'compute' && (panelTabVisible('prompt') || panelTabVisible('world'))) schedulePreview(0);
    });
    previewWatch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    previewWatch.observe(document.querySelector('#tabs'), { attributes: true, attributeFilter: ['class'], subtree: true });
}

/**
 * 有东西变了、预览可能过期：按上面的规则决定拼不拼。
 * @param {{typing?: boolean}} [opts]  typing：只是输入框里的字变了
 */
export function refreshPreview(opts) {
    const typing = opts?.typing === true;
    watchPanels();
    previewStale = true;
    if (panelTabVisible('prompt')) { schedulePreview(PREVIEW_WAIT); return; }
    if (typing) return;
    // 状态变了：和改动前一样停 150 ms 后重画当前页签；还有人要预览（世界书页开着 / 有上下文上限）就先拼一遍再画，否则只画
    if (panelTabVisible('world') || budgetNoteWanted()) schedulePreview(RENDER_WAIT);
    else scheduleRender(RENDER_WAIT);
}

/** 测试 / 性能面板用：预览现在是不是过期的（还没按最新的状态拼） */
export const previewIsStale = () => previewStale;

/** 「永久改写」类正则：markdownOnly / promptOnly 都没勾的脚本，直接改存储的原文 */
export function permanentRegex(text, role, isEdit = false) {
    const ctx = macroContext(state.chat, structuredClone(state.variables));
    return runRegexScripts(text, allScripts(), {
        placement: role === 'user' ? 1 : 2, isEdit, substitute: t => substitute(t, ctx),
    });
}

/**
 * 隐藏楼层的小结：几楼、哪几楼（连续的合并成「3–7」，太多时只列前几段）。
 * @returns {{count: number, text: string, floors: number[]}}
 */
export function hiddenSummary(chat) {
    const floors = [];
    for (let i = 0; i < chat.length; i++) if (chat[i]?.hidden === true) floors.push(i);
    const runs = [];
    for (const i of floors) {
        const r = runs.at(-1);
        if (r && r[1] === i - 1) r[1] = i; else runs.push([i, i]);
    }
    const shown = runs.slice(0, 6).map(([a, b]) => (a === b ? `#${a}` : `#${a}–${b}`));
    return { count: floors.length, floors, text: shown.join('、') + (runs.length > 6 ? ' 等' : '') };
}

/**
 * 显示一楼时它的楼层深度（显示正则的 minDepth / maxDepth 用，聊天区「深度 M」也显示它）。
 * 照酒馆 messageFormatting（script.js ~L1851）：
 *   usableMessages = chat 里去掉 is_system（隐藏）的楼；深度 = 它在 usableMessages 里离末尾有几楼。
 *   隐藏的楼自己不在 usableMessages 里，深度是 undefined——显示正则的深度限制对它不生效（engine.js 只在 depth 是数字时才比较）。
 * 所以和发送侧一样，只数可见的楼；没有隐藏楼层时就是 楼数 − 1 − 楼层号。
 * @returns {number|undefined}
 */
export function displayDepth(chat, index) {
    if (chat[index]?.hidden === true) return undefined;
    let d = 0;
    for (let k = index + 1; k < chat.length; k++) if (chat[k]?.hidden !== true) d++;
    return d;
}

// ───────────────────────────── 回复开头的思考（2026-12-08，规则在 src/reasoning.js） ─────────────────────────────
// 原文（ChatMessage.content）里不动：思考只在三个出口拆——显示（下面的 displaySplit / displayText / displayMapOf / displayMapFor，
// 聊天区把思考画成正文上方收起的折叠块，见 chat.js paintReasoning）、发送（computePrompt 的 transformChat，在提示词正则之前去掉）、
// 外置记忆的摘要输入（memory.js turnCleaner）。「杂项」页的开关关掉（reasoning.js splitThinkOn）= 三处都按原文，和以前一模一样。
// 用户楼不拆（酒馆只解析 AI 回复）。

/** 这一楼要不要拆思考：开关开着、不是用户楼 */
const splitsThink = msg => msg?.role !== 'user' && splitThinkOn();

/**
 * 显示用的拆分：{reasoning, open, offset, content}。不拆（开关关、用户楼、没有思考）时 reasoning 为 ''、offset 为 0、content 为原文。
 * content 一定是原文从 offset 起的后缀（reasoning.js 的约定），所以划线把显示位置对回原文只要加 offset。
 * @param {{streaming?: boolean}} [opts]  流式进行中（半个标签也认）
 */
export function displaySplit(msg, { streaming = false } = {}) {
    const raw = String(msg?.content ?? '');
    if (!splitsThink(msg)) return { reasoning: '', open: false, offset: 0, content: raw };
    const r = splitReasoning(raw, { streaming });
    return { reasoning: r.reasoning, open: r.open, offset: r.offset, content: r.content };
}

/** 发送 / 世界书扫描用：去掉开头的思考（同酒馆 add_to_prompts: false）。没闭合的（生成停在想到一半）照发原文，见 types.js「回复开头的思考」 */
export function promptContent(msg) {
    // MVU 的状态栏占位 '\n<StatusPlaceHolderImpl/>' 也在这里去掉（2026-12 从 chat.js 挪来：MVU 在 CHAT_COMPLETION_SETTINGS_READY 上删，只认带换行的那种）：
    // 发送、「拼装」预览、记忆压缩的输入、世界书扫描都不再看到它。正文里没有占位符时原样返回同一个字符串
    if (!splitsThink(msg)) return stripStatusPlaceholder(msg.content);
    const r = splitReasoning(msg.content);
    return stripStatusPlaceholder(r.found && !r.open ? r.content : msg.content);
}

/** 正文（思考拆掉后）的显示文字：跑显示正则。不拆时和以前逐字相同 */
export function displayText(msg, index) {
    const { content } = displaySplit(msg);
    return runRegexScripts(content, displayScripts(), displayOptions(msg, index));
}

/**
 * 聊天区显示时跑的规则：全局 → 预设 → 卡的显示正则（allScripts），当前卡是说明书卡时再加上「带路按钮」的内置替换（guide-nav.js；
 * 单独一行的 [带路:代号] → 主页面上的按钮，点了才导航，ui/guide-nav.js）。不是说明书卡 = 和 allScripts() 完全一样。
 * displayText 和 displayMapOf 都用它，所以划线的位置换算和实际显示的永远是同一组规则（按钮上的字和状态栏标签一样「对不上原文」，划不了）。
 * 发送（computePrompt）、永久改写不经过这里：发给模型的还是原样的标记。
 */
export function displayScripts() {
    const list = allScripts();
    if (!isGuideCard(card())) return list;
    // 翻页按钮（[翻页:页码|字]）的规则按这张卡的开场白页数现做：越界的页码不认
    const page = guidePageScript(guidePageCount(card()));
    return page ? [...list, ...guideNavScripts(), page] : [...list, ...guideNavScripts()];
}

/** displayMap 的结果按思考块的长度挪回原文的位置（正文是原文的后缀，加 offset 即可） */
function shiftMap(dm, offset) {
    if (offset) for (let k = 0; k < dm.src.length; k++) if (dm.src[k] >= 0) dm.src[k] += offset;
    return dm;
}

/**
 * 显示正则的参数（displayText 和 displayMapOf 共用，两边一定一致）
 * chat / ctx 不给 = 当前存档（原来的行为）；Clippings 的「原貌」（displayMapFor）给别的存档的消息和宏上下文
 */
function displayOptions(msg, index, chat = state.chat, ctx = null) {
    const depth = displayDepth(chat, index);
    const c = ctx ?? macroContext(state.chat, structuredClone(state.variables));
    return { placement: placementOf(msg), isMarkdown: true, depth, substitute: t => substitute(t, c) };
}

/**
 * 划线用（第二段）：和 displayText 同样跑一遍显示正则，同时给出结果里每个字来自原文的哪个位置（highlight.js displayMap）。
 * 返回值的 text 就是这一次的显示文字；替换结果里有 {{random}} 这类每次都变的宏时，它可能和上一次渲染用的 displayText 不同，
 * 界面要拿 ui.rendered 里记的文字比一下（不同就重渲染这一楼，或者这一楼先不让划）。
 * @returns {{text: string, src: Int32Array}}
 */
export function displayMapOf(msg, index) {
    // 开头有思考时：只对正文跑（和 displayText 一样），来源位置加上思考块的长度——src 仍是 msg.content 里的位置，划线照旧存原文偏移
    const { content, offset } = displaySplit(msg);
    return shiftMap(displayMap(content, displayScripts(), displayOptions(msg, index)), offset);
}

/**
 * Clippings 的「原貌」用：同 displayMapOf，但楼层可以来自任何卡的任何存档（不碰 state）。
 * 显示正则的规则（gate、深度、placement、宏）和聊天区一模一样，只是把「哪张卡的正则、哪段聊天、哪个宏上下文」当参数传进来。
 * @param {{chat: import('../types.js').ChatMessage[], scripts: import('../types.js').RegexScript[], ctx: object}} src
 * @returns {{text: string, src: Int32Array}}
 */
export function displayMapFor(msg, index, { chat, scripts, ctx }) {
    const { content, offset } = displaySplit(msg);   // 同 displayMapOf：思考拆出去，位置挪回原文
    return shiftMap(displayMap(content, scripts, displayOptions(msg, index, chat, ctx)), offset);
}
