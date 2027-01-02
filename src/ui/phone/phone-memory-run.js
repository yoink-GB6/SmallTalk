// 手机聊天记忆的「整理」请求（2026-12-20，types.js「补记：手机聊天记忆」；纯逻辑 src/phone-memory.js，读写 phone-store.js）。
// 这是一个【自动花额度】的请求，规矩逐条写在 tidyMemory 上面；本文件里只有两处发请求：整理（runTidy）、紧跟在成功的整理后面的合并（mergeOldest，2026-12-22）。
// 唯一的调用方：chat-room.js startReply——用户亲手发的一次请求成功结束、回复写完之后调一次（不 await）。
// 主动消息 / 日历到点（phone-auto.js 直接调 phoneReply，不经 startReply）、群成员变动后的接话和被移出的人的 ping（startReply 带 member）都不会走到这里。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { generate } from '../../llm.js';
import { state } from '../state.js';
import { phoneMem, getSession, advanceMemoryUpto, addModelMemoryItems, applyMemoryMerge } from './phone-store.js';
import { phoneAutoBlocked, claimPhone, logAutoFail, memorySpeakers, modelProblem, AUTO_TIMEOUT_ERROR } from './phone-gen.js';
import {
    memorySettings, memoryPlan, memoryRequestMessages, parseMemoryReply, memoryMaxTokens, memoryMergePlan, memoryMergeMessages, parseMergeReply, mergeMaxTokens,
} from '../../phone-memory.js';
import { memoryTranscriptText } from '../../phone-prompt.js';
import { phoneModelRef, followsRealTime } from '../../phone-data.js';
import { isGroupChat } from '../../phone-kind.js';

/** 正在进行的那一次（测试等它做完）；没有 = null */
export let memoryWork = null;

/**
 * 看一眼这个会话该不该整理，该就发【一次】整理请求。不抛错（出了问题只记 console）；返回结果给测试看：
 *   'off'（开关关着）| 'wait'（没攒够）| 'blocked'（现在发不了，upto 没动，下次再看）| 'stale'（推 upto 时发现期间变了）| 'failed' | 'none'（模型回 [无] / 解析不出）| 'done'
 *   （整理成功后又去合并的，是 mergeOldest 的结果：'merged' | 'merge-blocked' | 'merge-failed' | 'merge-bad' | 'merge-stale'）
 *
 * 花钱的规矩（每条都在这里做到）：
 *   1. 时机只有一个（见文件头）：没有定时器、启动时不补、自动请求之后不触发。一次检查最多一次整理请求（写成了条目而且满了，才再跟一次合并，见 mergeOldest）：发完不再看第二批（积压在 memoryPlan 里只取最近 2×every 条，upto 直接推到末尾）。
 *   2. 能不能发一律用 phone-gen.js phoneAutoBlocked（写入闸：只读 / 停止保存 / 正在恢复；忙：手机在回、有排队、RP 在生成 / 切存档；模型：保险箱没解锁、接口列表还在读 / 读不出来、手机模型没配好）。
 *      kind 不传：不归「自动消息」总开关和三个勾选管（它有自己的开关），也不计每日主动消息次数。发不了 = 不发、【也不推 upto】，下次用户再聊完时再看。
 *   3. 查完紧接着占手机（claimPhone，中间没有 await）：占着时用户发的消息照现有规矩排队（replyQueue），别的自动请求看见忙也不发；总超时 AUTO_TIMEOUT_MS；写入权被顶走时一并 abort。
 *   4. 先推 upto 并落盘成功（phone-store.js advanceMemoryUpto 返回 true），再发请求；推不成 = 不发。
 *   5. 失败 / 超时 / 输出解析不出 / 回 [无] = 这批就算了：不重试、不回退 upto、界面上什么都不出现（只记 console）。
 *   6. 回复里的任何隐藏标记都不执行（它不是聊天回复：这里只把文字切成条目）。
 *   7. 用「记忆」页另选的记忆模型（state.memory.modelRef，和 RP 外置记忆压缩同一个；2027-01-02 用户定的），它没选好 / 用不了就退回手机用的模型（见 memoryRef），
 *      usageLog: false（不顶掉「拼装」页 RP 的「上次请求」那一行）。
 * @param {string} sessionId
 * @returns {Promise<string>}
 */
export function tidyMemory(sessionId) {
    // 合并只接在 'done'（整理请求成功、条目写完）后面：没整理 / 失败 / [无] / 写入被拒（抛错）都不会走到
    const p = runTidy(sessionId).then(r => (r === 'done' ? mergeOldest(sessionId) : r)).catch(e => { logAutoFail('聊天记忆整理', e?.message ?? String(e)); return 'failed'; });
    memoryWork = p;
    p.finally(() => { if (memoryWork === p) memoryWork = null; });
    return p;
}

/**
 * 整理和合并用哪个「接口 + 模型」：记忆模型能用就用它；没选好（网页版默认的 claude-code）、接口被删 / 没配好、没填模型名 → 手机用的模型，不提示。
 * 能不能用问 phone-gen.js modelProblem（本地版也查；memory.js memoryRefStatus 在本地版一律说能用，不适合拿来决定退路）。
 * 接口列表还没读回来时走不到这里：phoneAutoBlocked 已经先拦下了，所以不会把还没读到的接口当成已删除。
 */
function memoryRef() {
    const ref = state.memory?.modelRef ?? { endpoint: 'claude-code', model: 'haiku' };   // 默认值同 memory.js
    return modelProblem(ref) ? phoneModelRef(phoneMem.record, state.chatModel) : ref;
}

async function runTidy(sessionId) {
    const settings = memorySettings(phoneMem.record);
    if (!settings.on) return 'off';
    const s = await getSession(sessionId);
    if (!s) return 'wait';
    const plan = memoryPlan(s, settings);
    if (!plan) return 'wait';
    // 称呼（和聊天请求同一套）：读卡要 await，所以放在查能不能发【之前】（查和占之间不能有 await）
    const names = await memorySpeakers(s);
    const from = s.mem?.upto ?? null;
    if (phoneAutoBlocked()) return 'blocked';
    const claim = claimPhone({ timeout: true });
    try {
        if (!await advanceMemoryUpto(sessionId, { from, upto: plan.upto, uptoAt: plan.uptoAt })) return 'stale';
        const ref = memoryRef();
        const transcript = memoryTranscriptText(plan.batch, { stickers: phoneMem.record?.stickers ?? [], userName: names.userName, charName: names.charName, labels: names.labels });
        const messages = memoryRequestMessages({
            items: s.mem?.items ?? [], transcript, pick: settings.pick, userName: names.userName, charName: names.charName,
            group: isGroupChat(s) ? (names.groupName ?? '') : null, anon: plan.batch.some(m => typeof m.anon === 'string' && m.anon),
        });
        let text;
        try {
            text = await generate(messages, {
                signal: claim.signal, endpoint: ref.endpoint, model: ref.model || undefined,
                params: { max_tokens: memoryMaxTokens(settings.pick), temperature: 0.3 },
                promptCache: state.promptCache !== false, usageLog: false,
            });
        } catch (e) {
            logAutoFail('聊天记忆整理', claim.timedOut() ? AUTO_TIMEOUT_ERROR : (e?.message ?? String(e)));
            return 'failed';
        }
        const items = parseMemoryReply(text, settings.pick);
        if (!items.length) return 'none';
        await addModelMemoryItems(sessionId, items, plan.uptoAt);
        return 'done';
    } finally {
        claim.release();   // 清忙碌标记、disarm 总超时、排着的发送轮到下一个（chat-room.js pumpQueue）
    }
}

/**
 * 满了合并最早的（2026-12-22，用户定的：不删，把最早的几条（mergeTake，默认 50）合并；types.js「补记：手机聊天记忆满了合并」和「补记：记忆合并条数可设」）。只由 tidyMemory 在一次整理写完条目后调一次。
 * 为什么不会连发 / 重发：
 *   · 它没有自己的时机。这次整理的 upto 已经先落盘了，要再走到这里得再攒够 every 条新消息、再成功整理一次；所以合并次数 ≤ 成功整理的次数。
 *   · 失败 / 超时 / 结果不能用 / 期间条目变了 = 什么都不改、不重试。条目仍然是满的，但那只会让【下一次整理】之后再试一次。中途刷新也一样。
 * 整理占的手机先放开、这里重新查一遍再占（不是占着一口气做两次）：整理期间用户排着的消息先发——这时查到「有排队」就不合并，留到下次；两次请求也各有各的 3 分钟超时。
 * @param {string} sessionId
 * @returns {Promise<string>} 'done' = 没满 / 不用合并（没发请求）；其余见 tidyMemory
 */
async function mergeOldest(sessionId) {
    const s0 = await getSession(sessionId);
    if (!s0 || !memoryMergePlan(s0.mem, memorySettings(phoneMem.record))) return 'done';
    const names = await memorySpeakers(s0);   // 要读卡（await），所以在查能不能发之前
    // 读卡那一下可能有变化：按现在内存里的会话和设置重算；从这里到占手机之间没有 await
    const s = phoneMem.sessions.get(sessionId) ?? s0;
    const picked = memoryMergePlan(s.mem, memorySettings(phoneMem.record));
    if (!picked) return 'done';
    if (phoneAutoBlocked()) return 'merge-blocked';
    const claim = claimPhone({ timeout: true });
    try {
        const ref = memoryRef();
        const messages = memoryMergeMessages({
            picked, userName: names.userName, charName: names.charName, group: isGroupChat(s) ? (names.groupName ?? '') : null,
            withDate: followsRealTime(phoneMem.record, s),
        });
        let text;
        try {
            text = await generate(messages, {
                signal: claim.signal, endpoint: ref.endpoint, model: ref.model || undefined,
                params: { max_tokens: mergeMaxTokens(picked.length), temperature: 0.3 },
                promptCache: state.promptCache !== false, usageLog: false,
            });
        } catch (e) {
            logAutoFail('聊天记忆合并', claim.timedOut() ? AUTO_TIMEOUT_ERROR : (e?.message ?? String(e)));
            return 'merge-failed';
        }
        const texts = parseMergeReply(text, picked);
        if (!texts) { logAutoFail('聊天记忆合并', '结果不能用（条数不对、有一条太长，或者像是拒答 / 报错），条目没动'); return 'merge-bad'; }
        // 现读现核对：被合并的有一条被删 / 改过，或聊天清空了、开关关了 = 不写
        return await applyMemoryMerge(sessionId, picked, texts) ? 'merged' : 'merge-stale';
    } finally {
        claim.release();
    }
}
