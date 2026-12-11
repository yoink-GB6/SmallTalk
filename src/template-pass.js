// 「最终提示词」上的那一遍：酒馆助手的变量宏 + 提示词模板，在拼好的每条消息上算。纯逻辑，Node 能跑（test/template-pass.test.mjs）。
// 由 ui/pipeline.js computePrompt 在 assemble + 外置记忆块插好之后调用。
//
// 对齐的时机（酒馆 1.19.0 + 酒馆助手 + ST-Prompt-Template 的事件顺序）：
//   1. 酒馆拼提示词：预设条目、角色卡、世界书、聊天记录……每一段在拼的时候各自做酒馆自己的宏替换（{{user}}、{{getvar::}}……）——assemble.js 里。
//   2. GENERATE_AFTER_DATA：酒馆助手在每条消息上换 {{get_/format_…_variable::…}}——这里第一步（macros.js substituteMacroLike）。
//   3. CHAT_COMPLETION_SETTINGS_READY：ST-Prompt-Template 在每条消息的【整段文字】上算一次 EJS（一条消息 = 一个模板，消息里各段共享变量作用域）——这里第二步。
//   聊天正文里的 <% %> 在第 1 步之前已经被去掉（扩展默认开着的过滤正则，pipeline.js transformChat 里做），所以这里实际只算到预设、角色卡、世界书、作者注释等。
//   预填充（assistant_prefill）在酒馆里是单独的字段、不在 messages 里，两步都不碰。
//
// 出处（sources）怎么跟着变：assemble 保证每条消息 = 各段用一个 '\n' 连起来。模板算完后，按 evaluateTemplate 给的「输出片段」逐段对回去：
//   原文片段按位置切到各段，标签算出的值归到标签所在的那段，段与段之间的 '\n' 必须恰好原样出现一次、而且顺序不乱——
//   做得到就保留逐段出处（每段的字数换成算完的）；做不到（比如一个 if 跨了两段，把中间的换行也包进去了）就把整条消息并成一个出处，
//   和 assemble.js 里宏替换跨段时的 collapse 一样。被模板 / 变量宏改过的段在出处的 label 后面加「（模板）」、带上 template: true。

import { evaluateTemplate, newBudget, stripTemplate, stripChatTemplates } from './prompt-template.js';
import { substituteMacroLike } from './macros.js';

export const TEMPLATE_MARK = '（模板）';

const KIND_LABEL = {
    prompt: '预设条目', marker: '占位条目', chat: '聊天记录', worldinfo: '世界书', depthPrompt: '角色卡深度提示',
    example: '示例对话', utility: '工具提示', prefill: '预填充', memory: '外置记忆', authorNote: '作者注释',
};
const whereOf = s => (s ? `${KIND_LABEL[s.kind] ?? s.kind}「${s.kind === 'chat' ? `#${s.id}` : s.label}」` : '这条消息');

/** 消息按出处切成段；对不上（长度不符）时返回 null */
function splitSegments(m) {
    const sources = Array.isArray(m.sources) ? m.sources : [];
    if (!sources.length) return null;
    const expected = sources.reduce((n, s) => n + s.chars, 0) + sources.length - 1;
    if (expected !== m.content.length) return null;
    const segs = [];
    let pos = 0;
    for (const s of sources) { segs.push({ src: s, text: m.content.slice(pos, pos + s.chars) }); pos += s.chars + 1; }
    return segs;
}

function collapseSources(sources, text) {
    if (sources.length === 1) return [{ ...sources[0], chars: text.length }];
    const uniq = xs => [...new Set(xs)];
    const first = sources[0];
    const src = {
        kind: first.kind,
        id: uniq(sources.map(s => s.id)).join('+'),
        label: uniq(sources.map(s => s.label)).join(' + '),
        chars: text.length,
    };
    if (first.depth !== undefined) src.depth = first.depth;
    return [src];
}

/**
 * 把模板的输出片段对回各段。segTexts：算之前各段的文字（它们用 '\n' 连起来就是送进模板的原文）。
 * @returns {string[]|null}  算完后各段的文字；对不回去时 null
 */
export function attributePieces(segTexts, pieces, text) {
    const n = segTexts.length;
    const starts = [];
    let p = 0;
    for (const t of segTexts) { starts.push(p); p += t.length + 1; }
    const segAt = pos => { let k = 0; while (k + 1 < n && starts[k + 1] <= pos) k++; return k; };
    const out = segTexts.map(() => '');
    const joiners = new Array(Math.max(0, n - 1)).fill(0);
    let cur = 0;
    for (const pc of pieces) {
        if (pc.str !== undefined) {
            const k = segAt(pc.pos);
            if (k < cur) return null;
            cur = k;
            out[k] += pc.str;
            continue;
        }
        let i = pc.start;
        while (i < pc.end) {
            const k = segAt(i);
            const segEnd = starts[k] + segTexts[k].length;   // 这一段之后紧跟的是连接符（最后一段除外）
            if (i === segEnd && k < n - 1) {
                if (k < cur) return null;
                joiners[k]++;
                cur = k + 1;
                i++;
                continue;
            }
            if (k < cur) return null;
            cur = k;
            const to = Math.min(pc.end, segEnd);
            out[k] += text.slice(i, to);
            i = to;
        }
    }
    return joiners.every(c => c === 1) ? out : null;
}

const markSrc = s => (s.template ? s : { ...s, label: `${s.label}${TEMPLATE_MARK}`, template: true });

/**
 * @param {import('./types.js').AssembledMessage[]} messages
 * @param {{env: () => {globals: Map}, macroVars: object, budget?: object, mark?: (src: object) => boolean}} opts
 *   env：用到模板时才造（不用模板的卡不花这份拷贝）；macroVars：substituteMacroLike 的变量表；
 *   mark：另外要标「（模板）」的段（世界书预处理过的条目）
 * @returns {{messages: import('./types.js').AssembledMessage[], log: {level: string, message: string}[], changed: boolean,
 *            failures: {message: number, where: string, kind: string, reason: string, what?: string}[], evaluated: number}}
 */
export function templatePass(messages, opts) {
    // 最外层兜底：这一层出任何错都不能让拼装失败，也不能把源码发出去（safeFallback）
    try {
        return passInner(messages, opts);
    } catch (e) {
        return safeFallback(messages, e);
    }
}

/**
 * 真出了想不到的错时：每条消息里的模板块整块去掉（stripTemplate；它也失败就用聊天过滤那条线性的匹配），变量宏原样留着（不是代码）。
 * 记一条 warn。
 */
function safeFallback(messages, err) {
    const out = messages.map(m => {
        if (typeof m.content !== 'string' || !m.content.includes('<%')) return m;
        let text;
        try { text = stripTemplate(m.content).text; } catch {
            try { text = stripChatTemplates(m.content).text; } catch { text = m.content.split('<%')[0]; }
        }
        return { ...m, content: text, sources: collapseSources(Array.isArray(m.sources) && m.sources.length ? m.sources : [{ kind: 'utility', id: '?', label: '?' }], text).map(markSrc) };
    });
    return {
        messages: out, changed: true, failures: [], evaluated: 0,
        log: [{ level: 'warn', message: `提示词模板：算的时候出了意外的错（${err?.message ?? err}），这次所有模板块都直接去掉了、没有算` }],
    };
}

function passInner(messages, opts) {
    const log = [];
    const failures = [];
    const macroErrors = [];
    const out = [];
    let changed = false;
    let evaluated = 0;
    let env = null;
    const envOf = () => (env ??= opts.env());
    const budget = opts.budget ?? newBudget();
    messages.forEach((m, mi) => {
        const sources = Array.isArray(m.sources) ? m.sources : [];
        if (typeof m.content !== 'string' || (sources.length && sources.every(s => s.kind === 'prefill'))) { out.push(m); return; }
        try {
            const r = passMessage(m, mi, sources);
            if (r === m) { out.push(m); return; }
            changed = true;
            out.push(r);
        } catch (e) {
            // 这一条消息出了想不到的错：只去掉它的模板块，别的消息照常
            const fb = safeFallback([m], e);
            failures.push({ message: mi, where: whereOf(sources[0]), kind: 'error', reason: `意外的错：${e?.message ?? e}` });
            if (fb.messages[0] !== m) changed = true;
            out.push(fb.messages[0]);
        }
    });

    function passMessage(m, mi, sources) {
        let segs = splitSegments(m);
        const whole = !segs;
        if (whole) segs = [{ src: sources[0] ?? { kind: 'utility', id: '?', label: '?' }, text: m.content }];
        const before = segs.map(s => s.text);
        // 第一步：酒馆助手的变量宏。它们不会跨行，所以逐段换和在整条上换结果一样，出处不受影响；某个宏算不出来 = 换成空、记日志
        let texts = before.map((t, k) => substituteMacroLike(t, opts.macroVars, msg => macroErrors.push({ message: mi, where: whereOf(segs[k].src), reason: msg })));
        // 第二步：整条消息当一个模板算
        const joined = texts.join('\n');
        let srcs = whole ? collapseSources(sources, joined) : segs.map((s, k) => ({ ...s.src, chars: texts[k].length }));
        let content = joined;
        if (joined.includes('<%')) {
            const r = evaluateTemplate(joined, envOf(), { budget });
            if (r.evaluated) {
                evaluated++;
                content = r.text;
                // 失败的块落在哪一段：按算之前各段在连接后原文里的起点找
                const starts = [];
                let q = 0;
                for (const t of texts) { starts.push(q); q += t.length + 1; }
                for (const f of r.failures) {
                    let k = 0;
                    while (k + 1 < starts.length && starts[k + 1] <= f.pos) k++;
                    failures.push({ message: mi, where: whereOf(whole ? sources[0] : segs[k].src), kind: f.kind, reason: f.reason, ...(f.what ? { what: f.what } : {}) });
                }
                const back = whole ? null : attributePieces(texts, r.pieces, joined);
                if (back) { texts = back; srcs = segs.map((s, k) => ({ ...s.src, chars: back[k].length })); } else {
                    srcs = collapseSources(whole ? sources : segs.map(s => s.src), content);
                    texts = null;
                }
            }
        }
        if (content === m.content) return m;
        // 改过的段打标记：逐段对得上时只标真的变了的段；并成一个出处时整条标
        if (texts) srcs = srcs.map((s, k) => (texts[k] !== before[k] || opts.mark?.(s) ? markSrc(s) : s));
        else srcs = srcs.map(markSrc);
        return { ...m, content, sources: srcs };
    }
    // 世界书预处理过的条目：内容在扫描前就算好了，这一遍里可能没有变化，也要标出来
    if (opts.mark) {
        for (let k = 0; k < out.length; k++) {
            const m = out[k];
            if (!Array.isArray(m.sources) || !m.sources.some(s => !s.template && opts.mark(s))) continue;
            out[k] = { ...m, sources: m.sources.map(s => (!s.template && opts.mark(s) ? markSrc(s) : s)) };
            changed = true;
        }
    }
    if (evaluated) log.push({ level: 'info', message: `提示词模板：${evaluated} 条消息里有 <% %> 模板，已按当前变量算好再发（扩展 ST-Prompt-Template 的写法；出处标着「${TEMPLATE_MARK}」）` });
    const byMsg = new Map();
    for (const f of failures) (byMsg.get(f.message) ?? byMsg.set(f.message, []).get(f.message)).push(f);
    for (const [mi, fs] of byMsg) {
        const where = [...new Set(fs.map(f => f.where))].join('、');
        const why = [...new Set(fs.map(f => f.reason))].slice(0, 3).join('；');
        log.push({ level: 'warn', message: `提示词模板：第 ${mi} 条消息（${where}）里有 ${fs.length} 块模板没能算，已整块去掉、没发给模型。原因：${why}` });
    }
    for (const e of macroErrors.slice(0, 10)) log.push({ level: 'warn', message: `酒馆助手变量宏：第 ${e.message} 条消息（${e.where}）里的 ${e.reason}` });
    if (macroErrors.length > 10) log.push({ level: 'warn', message: `酒馆助手变量宏：另外还有 ${macroErrors.length - 10} 个没换成` });
    return { messages: changed ? out : messages, log, changed, failures, evaluated };
}
