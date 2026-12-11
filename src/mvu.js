// MVU（MagVarUpdate）对外约定的自己实现：解析模型回复里的变量更新命令、算出每楼每候选一份的状态。纯函数，不碰 DOM / 存储，Node 里可测（test/mvu.test.mjs）。
// 界面一侧的接线在 src/ui/mvu-sync.js；契约在 src/types.js「MVU 变量」一节；调查在 docs/mvu-compat-notes.md。
//
// 许可：MVU 是 MIT（Copyright (c) 2025 MagicalAstrogy & StageDog.）。下面标了【照搬】的函数是照 MagVarUpdate beta 分支
// （2026-12-06 版）的 TypeScript 逐段改写成 JS 的（去掉 lodash / klona / 事件，算法和判断顺序不变），依 MIT 保留这条版权声明：
//
//   MIT License — Copyright (c) 2025 MagicalAstrogy & StageDog.
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files
//   (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge,
//   publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so,
//   subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or
//   substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
//
// lodash 的路径正则（rePropName / reIsDeepProp / reIsPlainProp）抄自 lodash 4.17.21（MIT，Copyright OpenJS Foundation and other contributors）。
//
// ───────────────────────────── 对应关系（MVU 源码文件 → 这里） ─────────────────────────────
//   src/function/update/structured_update.ts  scanUpdateMarkup / findUpdateMarkupBlocks / cleanStructuredUpdate     【照搬】
//   src/function/update_variables.ts          extractCommands / parseParameters / pathFix / parseCommandValue / updateVariables  【照搬】
//   src/function/schema.ts                    generateSchema / getSchemaForPath / reconcileAndApplySchema / cleanUpMetadata    【照搬】
//   src/function/initvar/variable_init.ts     initCheck / loadInitVarData                                          【照搬，改成对聊天数组操作】
//   src/util.ts                               getLastValidMessageId（「往前找」）                                     【照搬】
//   util/common.ts                            parseString / correctlyMerge                                         【照搬；少了 jsonrepair】
//   src/function/update_variables.ts          handleVariablesInMessage                                             → processMessage（不追加占位符、不发事件）
//
// ───────────────────────────── 和真 MVU 有意 / 被迫不同的地方 ─────────────────────────────
//   · 解析库：YAML / JSON5 / 数学是自己写的子集（src/mvu-formats.js 文件头写着支持到哪）；没有 jsonrepair（坏 JSON 不修，直接算解析失败）。
//   · 真 MVU 的 parseString 先用 yaml 库的 parseDocument().toJS()，它对写坏的 YAML 不抛错、给「尽量解析」的结果【推断：读 yaml 库行为得出】；
//     我们的 YAML 写坏就抛错，接着照 MVU 的顺序试 JSON5，都不行算这一块 / 这一条失败。
//   · 事件（mag_variable_update_started、mag_command_parsed……）不在这里发：updateVariables 在 MVU 发事件的每个位置调一个钩子（hooks），
//     宿主里的同步版（updateVariables）只用来算「没有监听器时」的结果；卡的脚本沙箱里用异步版（updateVariablesAsync），
//     钩子 = 依次 await 卡脚本的监听器（script-stub.js「MVU」）。见下面「沙箱里跑」。
//   · <StatusPlaceHolderImpl/> 的追加在 appendStatusPlaceholder（宿主 ui/mvu-sync.js 在回复收尾的同一次写入里调）。
//   · 没有 3 秒节流、自动清理、restoreVariables、额外模型解析、设置项（「更新到聊天变量」按默认关处理：只写楼层变量）。
//   · 第 0 楼：真 MVU 给每个开场白（第 0 楼的每个候选）各算一份；我们的第 0 楼同一时间只有一个开场白（翻页原地换），
//     所以每次建第 0 楼 / 翻开场白时按「这个开场白初始化时会得到的那份」现算（greetingInit）。
//   · lodash 的 _.get / _.has 走原型链的边角行为（比如 'toString'）不照搬：只认自己的键；__proto__ / constructor / prototype 一律不读不写。
//
// ───────────────────────────── 沙箱里跑（2026-12 第二批） ─────────────────────────────
// 卡的脚本（变量守卫、MVU zod）靠「监听 MVU 事件、原地改传进来的 variables / commands」生效（调查文档 3.2）。
// postMessage 过去的对象是拷贝，改了带不回来，所以带监听器的那一遍必须在卡的沙箱 realm 里跑：
//   mvuFactory 是【自包含】的工厂（函数体里不引用本模块外的东西、不出现字面的 `</script` / `<!--`），script-stub.js 把它和
//   mvu-formats.js 的 mvuFormatsFactory 用 toString() 内联进脚本沙箱；宿主和沙箱跑的是同一份代码，所以结果一致。
//   updateVariables 的主体写成生成器 updateGen：在 MVU 每个 `await eventEmit(...)` 的位置 yield [钩子名, ...参数]；
//   同步版 updateVariables 当场调钩子（不等 Promise），异步版 updateVariablesAsync 依次 await（沙箱里接卡脚本的监听器）。
//   聊天数组相关的函数（processMessage 等）要 script-sync.js / vars-ops.js：工厂的第二个参数传进来；沙箱里不用它们，传空。

import { mvuFormatsFactory } from './mvu-formats.js';
import { messageVarsOf, setMessageVars } from './script-sync.js';
import { varOps } from './vars-ops.js';

/**
 * @param {ReturnType<typeof mvuFormatsFactory>} F
 * @param {{messageVarsOf?: Function, setMessageVars?: Function, varOps?: Object}} [S]  只有宿主一侧（聊天数组相关的函数）用
 */
export function mvuFactory(F, S) {
'use strict';
const { parseJson5, parseYaml, evalMath } = F;
const { messageVarsOf, setMessageVars, varOps } = S || {};

// ═════════════════════════════ lodash 子集 ═════════════════════════════

const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const hasOwn = (o, k) => o !== null && o !== undefined && Object.prototype.hasOwnProperty.call(Object(o), k);
const isObject = v => v !== null && (typeof v === 'object' || typeof v === 'function');
const isPlainObject = v => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const p = Object.getPrototypeOf(v);
    return p === null || p === Object.prototype;
};
/** _.isObject(x) && !_.isDate(x) */
const isObjNotDate = v => isObject(v) && !(v instanceof Date);
const clone = v => (v === undefined ? undefined : structuredClone(v));

const rePropName = /[^.[\]]+|\[(?:(-?\d+(?:\.\d+)?)|(["'])((?:(?!\2)[^\\]|\\.)*?)\2)\]|(?=(?:\.|\[\])(?:\.|\[\]|$))/g;
const reEscapeChar = /\\(\\)?/g;
const reIsDeepProp = /\.|\[(?:[^[\]]*|(["'])(?:(?!\1)[^\\]|\\.)*?\1)\]/;
const reIsPlainProp = /^\w*$/;
const reIsUint = /^(?:0|[1-9]\d*)$/;

/** lodash _.toPath（字符串） */
function toPath(s) {
    if (Array.isArray(s)) return s.map(String);
    s = String(s);
    const result = [];
    if (s.charCodeAt(0) === 46) result.push('');
    s.replace(rePropName, (match, number, quote, subString) => {
        result.push(quote ? subString.replace(reEscapeChar, '$1') : (number || match));
        return match;
    });
    return result;
}
function isKey(value, object) {
    if (Array.isArray(value)) return false;
    const t = typeof value;
    if (t === 'number' || t === 'boolean' || value === null || value === undefined) return true;
    return reIsPlainProp.test(value) || !reIsDeepProp.test(value) || hasOwn(object, value);
}
const castPath = (path, object) => (Array.isArray(path) ? path.map(String) : isKey(path, object) ? [String(path)] : toPath(path));

/** _.get（只认自己的键） */
function getPath(obj, path) {
    const p = castPath(path, obj);
    let cur = obj;
    for (const k of p) {
        if (cur === null || cur === undefined || UNSAFE.has(k)) return undefined;
        if (typeof cur === 'string' && k === 'length') return cur.length;
        if (!hasOwn(cur, k)) return undefined;
        cur = cur[k];
    }
    return p.length ? cur : undefined;
}
/** _.has（每一段都是自己的键） */
function hasPath(obj, path) {
    const p = castPath(path, obj);
    if (!p.length) return false;
    let cur = obj;
    for (const k of p) {
        if (UNSAFE.has(k) || !hasOwn(cur, k)) return false;
        cur = cur[k];
    }
    return true;
}
/** _.set：中间缺的按下一段是不是数字建 [] 或 {}；路径里有危险键时什么都不做 */
function setPath(obj, path, value) {
    if (!isObject(obj)) return obj;
    const p = castPath(path, obj);
    if (p.some(k => UNSAFE.has(k))) return obj;
    let nested = obj;
    for (let i = 0; i < p.length && nested !== null && nested !== undefined; i++) {
        const k = p[i];
        // 数组下标远超长度（比如 a[4000000000]）：lodash 会造一个几十亿长的稀疏数组，之后任何拷贝 / JSON 都会卡死。拒绝（调用方当这条命令失败）
        if (Array.isArray(nested) && reIsUint.test(k) && Number(k) > nested.length + 10000) throw new Error(`数组下标 ${k} 太大`);
        let nv = value;
        if (i !== p.length - 1) {
            const ov = nested[k];
            nv = isObject(ov) ? ov : (reIsUint.test(p[i + 1]) ? [] : {});
        }
        if (!(hasOwn(nested, k) && Object.is(nested[k], nv))) nested[k] = nv;
        nested = nested[k];
    }
    return obj;
}
/** _.unset */
function unsetPath(obj, path) {
    const p = castPath(path, obj);
    if (!p.length || p.some(k => UNSAFE.has(k))) return false;
    const parent = p.length === 1 ? obj : getPath(obj, p.slice(0, -1));
    if (parent === null || parent === undefined) return true;
    return delete parent[p[p.length - 1]];
}
/** _.isEqual（JSON 类数据够用：NaN 等于 NaN、对象按自己的键） */
function isEqual(a, b) {
    if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
    if (!isObject(a) || !isObject(b)) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => isEqual(x, b[i]));
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => hasOwn(b, k) && isEqual(a[k], b[k]));
}
/** lodash 的 _.merge / _.mergeWith（customizer 返回 undefined = 照常合并） */
function assignMergeValue(object, key, value) {
    if ((value !== undefined && !(hasOwn(object, key) && Object.is(object[key], value))) || (value === undefined && !(key in object))) object[key] = value;
}
function baseMerge(object, source, customizer, depth = 0) {
    if (object === source || !isObject(source) || depth > 200) return object;
    for (const key of Object.keys(source)) {
        if (UNSAFE.has(key)) continue;
        const srcValue = source[key];
        const objValue = hasOwn(object, key) ? object[key] : undefined;
        if (isObject(srcValue)) {
            let newValue = customizer ? customizer(objValue, srcValue, key, object, source) : undefined;
            let isCommon = newValue === undefined;
            if (isCommon) {
                if (Array.isArray(srcValue)) newValue = Array.isArray(objValue) ? objValue : [];
                else if (isPlainObject(srcValue)) newValue = isObject(objValue) && typeof objValue !== 'function' ? objValue : {};
                else { isCommon = false; newValue = srcValue; }
            }
            if (isCommon) baseMerge(newValue, srcValue, customizer, depth + 1);
            assignMergeValue(object, key, newValue);
        } else {
            let nv = customizer ? customizer(objValue, srcValue, key, object, source) : undefined;
            if (nv === undefined) nv = srcValue;
            assignMergeValue(object, key, nv);
        }
    }
    return object;
}
const merge = (object, ...sources) => { for (const s of sources) baseMerge(object, s); return object; };
/** util/common.ts correctlyMerge：数组整个替换，不按下标合并 */
const correctlyMerge = (lhs, rhs) => baseMerge(lhs, rhs, (_l, r) => (Array.isArray(r) ? r : undefined));

// ═════════════════════════════ 扫描更新标签【照搬 structured_update.ts】 ═════════════════════════════

const INCOMPLETE_PATCH_MARKER = '<' + '!-- mvu:discard-incomplete-json-patch -->';   // 拆开写：这段代码会被内联进沙箱的 <script>（见文件头「沙箱里跑」）

// ───── 时间预算（2026-12 复核）─────
// 回复楼的 MVU 在落盘之前同步算（ui/mvu-sync.js），一条刻意构造的回复不能把主线程卡住。下面这些扫描都改成了线性的（粘连正则、不每个字符 slice 剩下的全文），
// 再加一道墙钟：提取命令时超过 BUDGET_END 抛 BudgetError（updateGen 接住：这一条回复一条命令都不执行、记一条错误）；执行命令时每条之前看一眼，
// 超时就停在已处理的命令处，其余跳过。标签里的属性最多认 TAG_ATTR_MAX 个字符（[^>]* 不设上限时，很多个没闭合的 <update 会让匹配变成平方级）。
const TAG_ATTR_MAX = 2000;
/** 默认的墙钟预算（毫秒）：一次 updateVariables（宿主同步算一条回复） */
const DEFAULT_BUDGET_MS = 1500;
let BUDGET_END = 0;
class BudgetError extends Error {}
const overBudget = () => BUDGET_END > 0 && Date.now() > BUDGET_END;
// 属性部分用 [^<>]：遇到下一个 < 就停（MVU 是 [^>]*；很多个挨着的没闭合 <update 时，[^>] 会一路扫过后面所有的标签，仍是平方级）
const RE_THINK_TAG = new RegExp(`<(\\/?)\\s*(think|thinking|reasoning|analysis|analyze)\\b[^<>]{0,${TAG_ATTR_MAX}}>`, 'iy');
const RE_MARKUP_TAG = new RegExp(`<(\\/?)\\s*(updatevariable|variableupdate|update|json_?patch|think|thinking|reasoning|analysis|analyze)\\b[^<>]{0,${TAG_ATTR_MAX}}>`, 'iy');
const RE_HAS_UPDATE = new RegExp(`<(?:updatevariable|variableupdate|update)\\b[^<>]{0,${TAG_ATTR_MAX}}>`, 'i');
const RE_YAML_KEY_AT = /[\w]+\s*:/y;
const RE_FIRST_JSON = /(?:\/\/|\/\*|_\.)/y;
const RE_FIRST_YAML = /(?:-(?:\s|$)|#|[\w]+\s*:)/y;
const RE_YAML_REST = /[ \t]+([^\s"'[{|>#\r\n][^\r\n]*)/y;
const RE_NON_WS = /\S/g;
/** 粘连正则在 at 处匹配（不 slice） */
const matchAt = (re, s, at) => { re.lastIndex = at; return re.exec(s); };

/**
 * 扫描更新标签，同时屏蔽思考区和结构化数据中的标签字面量。所有偏移对应原文。
 * @returns {{structural: string, visible: string, tokens: {name: string, closing: boolean, start: number, end: number}[], tail: Object}}
 */
function scanUpdateMarkup(input) {
    const structural = input.split('');
    const visible = input.split('');
    const tokens = [];
    const ignored = [];
    let mode;
    let pendingData = true;
    let quote = '';
    let escaped = false;
    let blockComment = false;
    let scalarIndent;
    let lineStart = 0;
    let markupDepth = 0;
    const hasExplicitUpdate = RE_HAS_UPDATE.test(input);
    let nextNonWs = -1;   // 上次找到的「下一个非空白字符」的位置（行首判断用；空行很多时不重复往后扫）
    const mask = (start, end, hide = false) => {
        for (let i = start; i < end; i++) {
            if (input[i] !== '\n' && input[i] !== '\r') {
                structural[i] = ' ';
                if (hide) visible[i] = ' ';
            }
        }
    };
    for (let i = 0; i < input.length; i++) {
        if ((i & 4095) === 0 && overBudget()) throw new BudgetError('扫描更新标签超时');
        const char = input[i];
        if (i === lineStart && pendingData && !ignored.length) {
            if (nextNonWs < i) { RE_NON_WS.lastIndex = i; const nw = RE_NON_WS.exec(input); nextNonWs = nw ? nw.index : input.length; }
            const f = nextNonWs;   // 等于原来的 input.slice(i).trimStart() 的开头
            if (input[f] === '[' || input[f] === '{' || matchAt(RE_FIRST_JSON, input, f)) mode = 'json';
            else if (matchAt(RE_FIRST_YAML, input, f)) mode = 'yaml';
        }
        if (i === lineStart && mode === 'yaml' && !quote && !ignored.length) {
            const lineEnd = input.indexOf('\n', i) < 0 ? input.length : input.indexOf('\n', i);
            const line = input.slice(i, lineEnd).replace(/\r$/, '');
            const indent = line.match(/^\s*/)?.[0].length ?? 0;
            if (scalarIndent !== undefined) {
                if (!line.trim() || indent > scalarIndent) {
                    mask(i, lineEnd);
                    i = lineEnd;
                    lineStart = lineEnd + 1;
                    continue;
                }
                scalarIndent = undefined;
            }
            if (/^\s*(?:-\s+)?[^#\r\n]*:\s*[|>](?:[+-]?[1-9]?|[1-9][+-]?)\s*(?:#.*)?$/.test(line)) {
                scalarIndent = indent + (line.trimStart().startsWith('- ') ? 2 : 0);
                pendingData = false;
                mask(i, lineEnd);
                i = lineEnd;
                lineStart = lineEnd + 1;
                continue;
            }
        }
        if (char === '\n') lineStart = i + 1;
        if (ignored.length) {
            const tag = char === '<' ? matchAt(RE_THINK_TAG, input, i) : null;   // 只在 < 上试（以前每个字符都 slice 剩下的全文，长思考区是平方级）
            if (tag) {
                const name = tag[2].toLowerCase();
                if (tag[1]) {
                    const opening = ignored.lastIndexOf(name);
                    if (opening >= 0) ignored.length = opening;
                } else ignored.push(name);
                mask(i, i + tag[0].length, true);
                i += tag[0].length - 1;
                if (!ignored.length) pendingData = true;
            } else mask(i, i + 1, true);
            continue;
        }
        if (quote) {
            mask(i, i + 1);
            if (escaped) escaped = false;
            else if (char === '\\' && (mode !== 'yaml' || quote === '"')) escaped = true;
            else if (char === quote) {
                if (mode === 'yaml' && quote === "'" && input[i + 1] === "'") {
                    mask(i + 1, i + 2);
                    i++;
                } else quote = '';
            }
            continue;
        }
        if (blockComment) {
            mask(i, i + 1);
            if (char === '*' && input[i + 1] === '/') {
                mask(i + 1, i + 2);
                i++;
                blockComment = false;
            }
            continue;
        }
        if (char === '<') {
            const tag = matchAt(RE_MARKUP_TAG, input, i);
            if (tag) {
                const name = tag[2].toLowerCase();
                if (/^(think|thinking|reasoning|analysis|analyze)$/.test(name)) {
                    if (!tag[1]) ignored.push(name);
                    mask(i, i + tag[0].length, true);
                } else {
                    markupDepth = Math.max(0, markupDepth + (tag[1] ? -1 : 1));
                    tokens.push({ name: /^json/.test(name) ? 'patch' : 'update', closing: !!tag[1], start: i, end: i + tag[0].length });
                    mode = undefined;
                    scalarIndent = undefined;
                    pendingData = !tag[1];
                }
                i += tag[0].length - 1;
                continue;
            }
        }
        if (pendingData && !/\s/.test(char)) {
            if (input.startsWith('```', i)) {
                const end = input.indexOf('\n', i);
                if (end >= 0) {
                    i = end;
                    lineStart = end + 1;
                    continue;
                }
            }
            mode = char === '[' || char === '{' || input.startsWith('_.', i)
                ? 'json'
                : /^-(?:\s|$)/.test(input.slice(i, i + 2)) || matchAt(RE_YAML_KEY_AT, input, i) ? 'yaml' : mode;
            pendingData = false;
        }
        const proseApostrophe = hasExplicitUpdate && markupDepth === 0 && char === "'" && /[\p{L}\p{N}]/u.test(input[i - 1] ?? '');
        if (mode && (char === '"' || char === "'") && !proseApostrophe) {
            quote = char;
            mask(i, i + 1);
        } else if (mode === 'json' && input.startsWith('/*', i)) {
            blockComment = true;
            mask(i, i + 2);
            i++;
        } else if ((mode === 'json' && input.startsWith('//', i)) || (mode === 'yaml' && char === '#' && (i === lineStart || /\s/.test(input[i - 1])))) {
            const end = input.indexOf('\n', i) < 0 ? input.length : input.indexOf('\n', i);
            mask(i, end);
            i = end - 1;
        } else if (mode === 'yaml' && char === ':' && /\s/.test(input[i + 1] ?? '')) {
            const rest = matchAt(RE_YAML_REST, input, i + 1);
            if (rest) {
                mask(i + 1, i + 1 + rest[0].length);
                i += rest[0].length;
            }
        }
    }
    return { structural: structural.join(''), visible: visible.join(''), tokens, tail: { quote, blockComment, reasoning: ignored } };
}

/** 按标签类型配对更新块（kind 'patch' = <JSONPatch> / <json_patch>，'update' = <UpdateVariable> 等） */
function findUpdateMarkupBlocks(input, kind) {
    const stack = [];
    const blocks = [];
    for (const token of scanUpdateMarkup(input).tokens) {
        if (token.name !== kind) continue;
        if (!token.closing) stack.push({ start: token.start, contentStart: token.end });
        else {
            const opening = stack.pop();
            if (opening) {
                blocks.push({
                    ...opening, contentEnd: token.start, end: token.end, closed: true,
                    ...(kind === 'patch' && input.startsWith(INCOMPLETE_PATCH_MARKER, token.end) ? { discarded: true } : {}),
                });
            }
        }
    }
    for (const opening of stack) blocks.push({ ...opening, contentEnd: input.length, end: input.length, closed: false });
    return blocks.sort((a, b) => a.start - b.start);
}

/** 去掉最外层的 ```json / ```json5 / ```yaml 围栏 */
function cleanStructuredUpdate(input) {
    return input.trim().replace(/^```(?:json5?|ya?ml)?\s*/i, '').replace(/\s*```$/, '').trim();
}

// ═════════════════════════════ 通用解析【照搬 util/common.ts parseString】 ═════════════════════════════

/**
 * 不以 [ { 开头：先 YAML，再 JSON5，（真 MVU 这里还有 jsonrepair，我们没有），最后不再试；以 [ { 开头：JSON5 → YAML。
 * 都不行抛错（错误里带各自的原因）。
 */
function parseString(content) {
    const jsonFirst = /^[[{]/s.test(content.trimStart());
    const errs = [];
    if (!jsonFirst) {
        try { return parseYaml(content, { uniqueKeys: false }); } catch (e) { errs.push(`YAML：${e.message}`); }
    }
    try { return parseJson5(content); } catch (e) { errs.push(`JSON5：${e.message}`); }
    try { return JSON.parse(content); } catch (e) { errs.push(`JSON：${e.message}`); }
    if (jsonFirst) {
        try { return parseYaml(content, { uniqueKeys: false }); } catch (e) { errs.push(`YAML：${e.message}`); }
    }
    throw new Error(`格式不对，解析不了：\n${errs.join('\n')}`);
}

// ═════════════════════════════ 命令提取【照搬 update_variables.ts】 ═════════════════════════════

/** 去掉首尾的引号（含反引号）、反斜杠和空格 */
function trimQuotesAndBackslashes(str) {
    if (typeof str !== 'string') return str;
    return str.replace(/^[\\"'` ]*(.*?)[\\"'` ]*$/, '$1');   // 没有 s 标志（同 MVU）：带换行的文字整条不匹配、原样返回
}

/**
 * 命令里一个值的文字 → 值。顺序同 MVU：布尔 / null / undefined → JSON → {}[] 包着的用 JSON5 → 单引号的用 YAML → 数学表达式 → YAML → 去引号的字符串。
 */
function parseCommandValue(valStr) {
    if (typeof valStr !== 'string') return valStr;
    const trimmed = valStr.trim();
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed === 'null') return null;
    if (trimmed === 'undefined') return undefined;
    try {
        return JSON.parse(trimmed);
    } catch {
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try {
                const r = parseJson5(trimmed);
                if (isObject(r)) return r;
            } catch { /* 继续往下 */ }
        }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
        try { return parseYaml(trimmed); } catch { /* 继续往下 */ }
    }
    try {
        const result = evalMath(trimmed);
        // mathjs 对空表达式给 undefined：不是单个单词时原样返回文字
        if (result === undefined && !/^[a-zA-Z_]+$/.test(trimmed)) return trimmed;
        if (result !== undefined) return parseFloat(result.toPrecision(12));
    } catch { /* 不是表达式 */ }
    try { return parseYaml(trimmed); } catch { /* 继续往下 */ }
    return trimQuotesAndBackslashes(valStr);
}

const pathSegmentsToLodashPath = segs => segs.map(s => `["${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`).join('');

function jsonPatchPathToCommandPath(path) {
    if (!path) return '';
    const p = path.startsWith('/') ? path.substring(1) : path;
    return pathSegmentsToLodashPath(p.split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~')));
}

/** util.ts isJsonPatch：[{op: string, path: string}]（move 可以用 to） */
function isJsonPatch(patch) {
    if (!Array.isArray(patch)) return false;
    return patch.every(op => isPlainObject(op) && typeof op.op === 'string' && (typeof op.path === 'string' || (op.op === 'move' && typeof op.to === 'string')));
}

function extractJsonPatch(patch) {
    const out = [];
    for (const op of patch) {
        const path = jsonPatchPathToCommandPath(op.path ?? op.to);
        switch (op.op) {
            case 'replace': out.push({ type: 'set', full_match: JSON.stringify(op), args: [path, JSON.stringify(op.value)], reason: 'json_patch' }); break;
            case 'delta': out.push({ type: 'add', full_match: JSON.stringify(op), args: [path, JSON.stringify(op.value)], reason: 'json_patch' }); break;
            case 'insert':
            case 'add': {
                const parts = toPath(path);
                const last = parts[parts.length - 1];
                const containerPath = pathSegmentsToLodashPath(parts.slice(0, -1));
                const keyArg = /^\d+$/.test(last) ? last : JSON.stringify(last);
                out.push({ type: 'insert', full_match: JSON.stringify(op), args: [containerPath, keyArg, JSON.stringify(op.value)], reason: 'json_patch' });
                break;
            }
            case 'remove': out.push({ type: 'delete', full_match: JSON.stringify(op), args: [path], reason: 'json_patch' }); break;
            // move：MVU 生成了命令，但原生执行器里没有这一支，等于丢掉（只有 MVU zod 处理它）。照样生成、执行时跳过
            case 'move': out.push({ type: 'move', full_match: JSON.stringify(op), args: [jsonPatchPathToCommandPath(op.from), path], reason: 'json_patch' }); break;
            default: break;   // copy / test 不认
        }
    }
    return out;
}

function findMatchingCloseParen(str, startPos) {
    let parenCount = 1, inQuote = false, quoteChar = '';
    for (let i = startPos; i < str.length; i++) {
        if (((i - startPos) & 8191) === 8191 && overBudget()) throw new BudgetError('找命令的右括号超时');   // 很多个没闭合的 _.set( 时这里是平方级，靠时间预算兜住
        const char = str[i];
        const prev = i > 0 ? str[i - 1] : '';
        if ((char === '"' || char === "'" || char === '`') && prev !== '\\') {
            if (!inQuote) { inQuote = true; quoteChar = char; } else if (char === quoteChar) inQuote = false;
        }
        if (!inQuote) {
            if (char === '(') parenCount++;
            else if (char === ')') { parenCount--; if (parenCount === 0) return i; }
        }
    }
    return -1;
}

/** 参数按逗号切开（引号和 () [] {} 里的逗号不切） */
function parseParameters(paramsString) {
    const params = [];
    let cur = '', inQuote = false, quoteChar = '', bracket = 0, brace = 0, paren = 0;
    for (let i = 0; i < paramsString.length; i++) {
        const char = paramsString[i];
        if ((char === '"' || char === "'" || char === '`') && (i === 0 || paramsString[i - 1] !== '\\')) {
            if (!inQuote) { inQuote = true; quoteChar = char; } else if (char === quoteChar) inQuote = false;
        }
        if (!inQuote) {
            if (char === '(') paren++;
            if (char === ')') paren--;
            if (char === '[') bracket++;
            if (char === ']') bracket--;
            if (char === '{') brace++;
            if (char === '}') brace--;
        }
        if (char === ',' && !inQuote && paren === 0 && bracket === 0 && brace === 0) { params.push(cur.trim()); cur = ''; continue; }
        cur += char;
    }
    if (cur.trim()) params.push(cur.trim());
    return params;
}

/**
 * 从文本里提取 JSONPatch 和旧式命令，按在原文里的位置排序。
 * @returns {{type: string, full_match: string, args: string[], reason: string}[]}
 */
function extractCommands(inputText) {
    const results = [];
    const patchBlocks = findUpdateMarkupBlocks(inputText, 'patch');   // 只扫一遍（下面遮补丁时复用）
    for (const block of patchBlocks) {
        if (!block.closed || block.discarded) continue;
        const string = cleanStructuredUpdate(inputText.slice(block.contentStart, block.contentEnd));
        try {
            const patch = parseString(string);
            if (isJsonPatch(patch)) for (const c of extractJsonPatch(patch)) results.push({ $index: block.start, ...c });
        } catch { /* 整块忽略 */ }
    }
    // 补丁和思考区用等长空格遮掉，保留偏移；参数从原文读
    const legacy = scanUpdateMarkup(inputText).visible.split('');
    for (const block of patchBlocks) legacy.fill(' ', block.start, block.end);
    const legacyText = legacy.join('');
    let i = 0;
    const CMD = /_\.(set|insert|assign|remove|unset|delete|add)\(/g;   // 带 g 用 lastIndex 往后找（以前每轮 substring 剩下的全文）
    const COMMENT = /\s*\/\/(.*)/y;
    while (i < inputText.length) {
        if (overBudget()) throw new BudgetError('提取命令超时');
        CMD.lastIndex = i;
        const m = CMD.exec(legacyText);
        if (!m) break;
        const type = m[1];
        const setStart = m.index;
        const openParen = setStart + m[0].length;
        const closeParen = findMatchingCloseParen(inputText, openParen);
        if (closeParen === -1) { i = openParen; continue; }
        let endPos = closeParen + 1;
        if (endPos >= inputText.length || inputText[endPos] !== ';') { i = closeParen + 1; continue; }   // 右括号后面必须紧跟分号
        endPos++;
        let comment = '';
        const pc = matchAt(COMMENT, inputText, endPos);
        if (pc) { comment = pc[1].trim(); endPos += pc[0].length; }
        const params = parseParameters(inputText.substring(openParen, closeParen));
        let ok = false;
        if ((type === 'set' || type === 'assign' || type === 'insert') && params.length >= 2) ok = true;
        else if ((type === 'remove' || type === 'unset' || type === 'delete') && params.length >= 1) ok = true;
        else if (type === 'add' && params.length === 2) ok = true;
        if (ok) results.push({ $index: setStart, type, full_match: inputText.substring(setStart, endPos), args: params, reason: comment });
        i = endPos;
    }
    // 稳定排序（同 lodash sortBy）
    return results.map((c, k) => [c, k]).sort((a, b) => a[0].$index - b[0].$index || a[1] - b[1]).map(([c]) => { const { $index: _i, ...rest } = c; return rest; });
}

/** 路径规范化：[0] 是下标、["0"] 是键、带空白的段改成 ["…"] */
function pathFix(path) {
    if (!path) return path;
    const fixedBrackets = path.replace(/\[([^\]]*)\]/g, (_m, rawInner) => {
        let inner = rawInner.trim();
        if (!inner) return '[]';
        let wasQuoted = false;
        const first = inner[0], last = inner[inner.length - 1];
        if (inner.length >= 2 && (first === '"' || first === "'") && first === last) { wasQuoted = true; inner = inner.slice(1, -1); }
        const isPureDigits = /^\d+$/.test(inner);
        const hasWhitespace = /\s/.test(inner);
        if (isPureDigits) return wasQuoted ? `["${inner.replace(/"/g, '\\"')}"]` : `[${inner}]`;
        if (hasWhitespace) return `["${inner.replace(/"/g, '\\"')}"]`;
        return `[${inner}]`;
    });
    return fixedBrackets.replace(/(^|\.)(["'])([^"']*)\2(?=\.|\[|$)/g, (_m, prefix, _q, name) => {
        const hasWhitespace = /\s/.test(name);
        const hasSpecial = /[.[\]]/.test(name);
        if (!hasWhitespace && !hasSpecial) return prefix + name;
        const escaped = name.replace(/"/g, '\\"');
        return prefix === '.' ? `["${escaped}"]` : `${prefix}["${escaped}"]`;
    });
}

// ═════════════════════════════ schema【照搬 schema.ts】 ═════════════════════════════

const EXTENSIBLE_MARKER = '$__META_EXTENSIBLE__$';
const isArraySchema = s => s?.type === 'array';
const isObjectSchema = s => s?.type === 'object';
const isVWD = v => Array.isArray(v) && v.length === 2 && typeof v[1] === 'string';

function generateSchema(data, oldSchemaNode, parentRecursiveExtensible = false) {
    if (oldSchemaNode === '没有用别管这个') return { type: 'any' };   // MVU zod 的占位
    if (Array.isArray(data)) {
        let isExtensible = false;
        let isRecursiveExtensible = parentRecursiveExtensible;
        let oldElementType;
        let template;
        if (oldSchemaNode && isArraySchema(oldSchemaNode)) {
            isExtensible = oldSchemaNode.extensible === true;
            isRecursiveExtensible = oldSchemaNode.recursiveExtensible === true || parentRecursiveExtensible;
            oldElementType = oldSchemaNode.elementType;
            template = oldSchemaNode.template;
        }
        const metaIdx = data.findIndex(item => isObjNotDate(item) && '$arrayMeta' in item && '$meta' in item && item.$arrayMeta === true);
        if (metaIdx !== -1) {
            const meta = data[metaIdx].$meta ?? {};
            if (meta.extensible !== undefined) isExtensible = meta.extensible;
            if (meta.template !== undefined) template = meta.template;
            data.splice(metaIdx, 1);
        }
        const markerIdx = data.indexOf(EXTENSIBLE_MARKER);
        if (markerIdx > -1) { isExtensible = true; data.splice(markerIdx, 1); }
        const node = {
            type: 'array',
            extensible: isExtensible || parentRecursiveExtensible,
            recursiveExtensible: isRecursiveExtensible,
            elementType: data.length > 0 ? generateSchema(data[0], oldElementType, isRecursiveExtensible) : { type: 'any' },
        };
        if (template !== undefined) node.template = template;
        return node;
    }
    if (isObjNotDate(data)) {
        let oldExtensible = false, oldRecursiveExtensible = parentRecursiveExtensible, oldProperties;
        if (oldSchemaNode && isObjectSchema(oldSchemaNode)) {
            oldExtensible = oldSchemaNode.extensible === true;
            oldRecursiveExtensible = oldSchemaNode.recursiveExtensible === true || parentRecursiveExtensible;
            oldProperties = oldSchemaNode.properties;
        }
        const meta = isObject(data.$meta) ? data.$meta : undefined;
        const node = {
            type: 'object',
            properties: {},
            extensible: oldExtensible || meta?.extensible === true || meta?.recursiveExtensible === true || parentRecursiveExtensible,
            recursiveExtensible: oldRecursiveExtensible || meta?.recursiveExtensible === true,
        };
        if (meta?.template !== undefined) node.template = meta.template;
        else if (oldSchemaNode && isObjectSchema(oldSchemaNode) && oldSchemaNode.template) node.template = oldSchemaNode.template;
        if (data.$meta) delete data.$meta;
        for (const key of Object.keys(data)) {
            if (UNSAFE.has(key)) continue;
            const oldChild = oldProperties && hasOwn(oldProperties, key) ? oldProperties[key] : undefined;
            const childRec = node.extensible !== false && node.recursiveExtensible;
            const childSchema = generateSchema(data[key], oldChild, childRec);
            let isRequired = !node.extensible;
            if (Array.isArray(meta?.required) && meta.required.includes(key)) isRequired = true;
            if (oldChild?.required === false) isRequired = false;
            else if (oldChild?.required === true) isRequired = true;
            node.properties[key] = { ...childSchema, required: isRequired };
        }
        return node;
    }
    const t = typeof data;
    if (t === 'string' || t === 'number' || t === 'boolean') return { type: t };
    return { type: 'any' };
}

function getSchemaForPath(schema, path) {
    if (!path || !schema) return schema || null;
    let cur = schema;
    for (const seg of toPath(path)) {
        if (!cur) return null;
        if (/^\d+$/.test(seg)) {
            if (isArraySchema(cur)) cur = cur.elementType; else return null;
        } else if (isObjectSchema(cur) && cur.properties && hasOwn(cur.properties, seg)) cur = cur.properties[seg];
        else return null;
    }
    return cur;
}

const ROOT_PROPS = ['strictTemplate', 'strictSet', 'concatTemplateArray'];

function reconcileAndApplySchema(variables) {
    const newSchema = generateSchema(clone(variables.stat_data), variables.schema);
    if (!isObjectSchema(newSchema)) return;
    for (const k of ROOT_PROPS) if (isObject(variables.schema) && variables.schema[k] !== undefined) newSchema[k] = variables.schema[k];
    for (const k of ROOT_PROPS) if (isObject(variables.stat_data?.$meta) && hasOwn(variables.stat_data.$meta, k)) newSchema[k] = variables.stat_data.$meta[k];
    variables.schema = newSchema;
}

function cleanUpMetadata(data) {
    if (Array.isArray(data)) {
        let i = data.length;
        while (i--) {
            if (data[i] === EXTENSIBLE_MARKER) data.splice(i, 1);
            else if (isObjNotDate(data[i]) && '$arrayMeta' in data[i] && '$meta' in data[i] && data[i].$arrayMeta === true) data.splice(i, 1);
            else cleanUpMetadata(data[i]);
        }
    } else if (isObjNotDate(data)) {
        delete data.$meta;
        for (const key of Object.keys(data)) cleanUpMetadata(data[key]);
    }
}

/** 新元素套模板（值的属性优先） */
function applyTemplate(value, template, strictArrayCast = false, arrayMergeConcat = true) {
    if (!template) return value;
    const valueIsObject = isObjNotDate(value) && !Array.isArray(value);
    const valueIsArray = Array.isArray(value);
    const templateIsArray = Array.isArray(template);
    if (valueIsObject && !templateIsArray) return merge({}, template, value);
    if (valueIsArray && templateIsArray) return arrayMergeConcat ? [...value, ...template] : merge([], template, value);
    if (((valueIsObject || valueIsArray) && templateIsArray !== valueIsArray) || (!valueIsObject && !valueIsArray && isObject(template) && !Array.isArray(template))) return value;
    if (!valueIsObject && !valueIsArray && templateIsArray) {
        if (strictArrayCast) return value;
        return arrayMergeConcat ? [value, ...template] : merge([], template, [value]);
    }
    return value;
}

// ═════════════════════════════ 执行命令【照搬 update_variables.ts updateVariables】 ═════════════════════════════

/** MVU 楼层变量里归 MVU 管的那几个键（types.js「MVU 变量」） */
const MVU_KEYS = ['stat_data', 'schema', 'initialized_lorebooks', 'display_data', 'delta_data'];

/** variable_def.ts isMvuData：同时有 stat_data 和 schema */
const isMvuData = v => isObject(v) && v.stat_data !== undefined && v.schema !== undefined;

const jsonish = v => trimQuotesAndBackslashes(JSON.stringify(v));

/**
 * MVU 的事件名（variable_def.ts variable_events；Mvu.events 原样给脚本）。钩子名 → 事件名见 HOOK_EVENTS
 */
const MVU_EVENTS = Object.freeze({
    VARIABLE_INITIALIZED: 'mag_variable_initialized',
    VARIABLE_UPDATE_STARTED: 'mag_variable_update_started',
    COMMAND_PARSED: 'mag_command_parsed',
    VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended',
    BEFORE_MESSAGE_UPDATE: 'mag_before_message_update',
    SINGLE_VARIABLE_UPDATED: 'mag_variable_updated',   // 已废弃（MVU 还在发）
});
/** updateGen 的钩子名 → 事件名（含只给 MVU zod 的三个内部事件，名字是 MVU 代码里拼出来的：事件名 + '_for_zod' 等） */
const HOOK_EVENTS = Object.freeze({
    started: MVU_EVENTS.VARIABLE_UPDATE_STARTED,
    commandParsed: MVU_EVENTS.COMMAND_PARSED,
    commandParsedForZod: MVU_EVENTS.COMMAND_PARSED + '_for_zod',
    commandParsedEndedForZod: MVU_EVENTS.COMMAND_PARSED + '_ended_for_zod',
    singleUpdated: MVU_EVENTS.SINGLE_VARIABLE_UPDATED,
    ended: MVU_EVENTS.VARIABLE_UPDATE_ENDED,
    endedForZod: MVU_EVENTS.VARIABLE_UPDATE_ENDED + '_for_zod',
});

/**
 * 对 variables（MvuData，原地改）执行 text 里的全部命令。每条命令单独成败，失败的写进 errors、跳过，其余照做。
 * 同步版：钩子当场调用，返回的 Promise 不等（宿主里算「没有监听器时」的结果用）。
 * @param {string} text  消息正文
 * @param {Object} variables  {stat_data, schema, initialized_lorebooks, ...}
 * @param {{macros?: (t: string) => string, hooks?: Record<string, Function>}} [opts]
 *   macros：MVU 先对整条正文做一次宏替换（substitudeMacros）；hooks：键见 HOOK_EVENTS，参数同 MVU 对应的事件
 * @returns {{modified: boolean, errors: string[], commands: Object[]}}
 */
function updateVariables(text, variables, opts = {}) {
    const g = updateGen(text, variables, opts);
    for (let r = g.next(); ; r = g.next()) {
        if (r.done) return r.value;
        const fn = opts.hooks?.[r.value[0]];
        if (typeof fn === 'function') fn(...r.value.slice(1));
    }
}
/** 异步版：每个钩子依次 await（MVU 是 `await eventEmit`，等每个监听器跑完）。沙箱里接卡脚本的监听器 */
async function updateVariablesAsync(text, variables, opts = {}) {
    const g = updateGen(text, variables, opts);
    for (let r = g.next(); ; r = g.next()) {
        if (r.done) return r.value;
        const fn = opts.hooks?.[r.value[0]];
        if (typeof fn === 'function') await fn(...r.value.slice(1));
    }
}

/** updateVariables 的主体：在 MVU 发事件的地方 yield [钩子名, ...参数]（见文件头「沙箱里跑」） */
function* updateGen(text, variables, opts) {
    const errors = [];
    if (!isObject(variables.stat_data)) variables.stat_data = {};
    const before = clone(variables);
    const outStatus = clone(variables);
    const delta = { stat_data: {} };
    const processed = opts.macros ? opts.macros(String(text ?? '')) : String(text ?? '');
    // 墙钟预算（见「时间预算」）：提取在一个同步步骤里做完（两个 yield 之间），所以这里设 / 清模块级的 BUDGET_END 不会和别的调用交错
    const deadline = Date.now() + (Number.isFinite(opts.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : DEFAULT_BUDGET_MS);
    let commands;
    BUDGET_END = deadline;
    try { commands = extractCommands(processed); } catch (e) {
        if (!(e instanceof BudgetError)) throw e;
        commands = [];
        errors.push(`（整条回复）解析命令超过了时间预算，这一楼的命令都没有执行：${e.message}`);
    } finally { BUDGET_END = 0; }
    variables.stat_data.$internal = { display_data: outStatus.stat_data, delta_data: delta.stat_data };
    yield ['started', variables];
    let current;
    const outError = msg => { errors.push(`${current?.full_match ?? '（未知命令）'}：${msg}`); };
    const schema = variables.schema;
    const strictTemplate = schema?.strictTemplate ?? false;
    const concatTemplateArray = schema?.concatTemplateArray ?? true;
    const strictSet = schema?.strictSet ?? false;
    for (const c of commands) {
        if (c.type === 'remove' || c.type === 'unset') c.type = 'delete';
        else if (c.type === 'assign') c.type = 'insert';
    }
    yield ['commandParsed', variables, commands, text];
    // 保证 MVU zod 在所有 COMMAND_PARSED 监听之后；第 4 个参数（收集错误的回调）只在 MVU 的「收集模式」才给，平时是 undefined
    yield ['commandParsedForZod', variables, commands, text, undefined];
    yield ['commandParsedEndedForZod', variables, commands, text];
    // 监听器可能往 commands 里塞了不像命令的东西：丢掉，免得下面读 .args 抛错（MVU 这里会整轮抛错；我们只跳过那一条）
    for (let k = commands.length - 1; k >= 0; k--) if (!isObject(commands[k]) || !Array.isArray(commands[k].args)) commands.splice(k, 1);
    for (const c of commands) if (c.reason !== 'json_patch' && typeof c.args[0] === 'string') c.args[0] = pathFix(trimQuotesAndBackslashes(c.args[0]));

    for (let ci = 0; ci < commands.length; ci++) {
        const command = commands[ci];
        current = command;
        // 墙钟预算：超时就停在这里，剩下的命令不执行（见「时间预算」）
        if (Date.now() > deadline) { errors.push(`超过了时间预算，剩下 ${commands.length - ci} 条命令没有执行`); break; }
        const path = command.args[0];
        const reasonStr = command.reason ? `(${command.reason})` : '';
        let displayStr = '';
        if (typeof path !== 'string') { outError('路径不是字符串'); continue; }
        let oldForEvent;
        // 一条命令里抛的意外错误（比如下标太大被 setPath 拒绝）只算这一条失败，其余照做（MVU 每条命令也是单独成败）
        try {
        oldForEvent = clone(path === '' ? variables.stat_data : getPath(variables.stat_data, path));   // 给已废弃的 mag_variable_updated 用
        switch (command.type) {
            case 'set': {
                if (path !== '' && !hasPath(variables.stat_data, path)) { outError(`路径 ${path} 不存在，set 不新建${reasonStr}`); continue; }
                let oldValue = path === '' ? clone(variables.stat_data) : getPath(variables.stat_data, path);
                const newValue = parseCommandValue(command.args.at(-1));
                let isPathVWD = false;
                if (!strictSet && Array.isArray(oldValue) && oldValue.length === 2 && typeof oldValue[1] === 'string' && !Array.isArray(oldValue[0])) {
                    // [值, "说明"]：只改第 0 项；旧值是数、新值不是 null 时转成数（可能变 NaN，同 MVU）
                    const oldCopy = clone(oldValue[0]);
                    oldValue[0] = typeof oldValue[0] === 'number' && newValue !== null ? Number(newValue) : newValue;
                    oldValue = oldCopy;
                    isPathVWD = true;
                } else if (typeof oldValue === 'number' && newValue !== null && typeof newValue === 'string') {
                    setPath(variables.stat_data, path, Number(newValue));
                } else if (path) {
                    setPath(variables.stat_data, path, newValue);
                } else {
                    variables.stat_data = newValue;
                }
                let finalNew = path === '' ? variables.stat_data : getPath(variables.stat_data, path);
                if (isPathVWD) finalNew = finalNew[0];
                if (!strictSet && isVWD(oldValue) && Array.isArray(finalNew)) displayStr = `${jsonish(oldValue[0])}->${jsonish(finalNew[0])} ${reasonStr}`;
                else displayStr = `${jsonish(oldValue)}->${jsonish(finalNew)} ${reasonStr}`;
                break;
            }
            case 'insert': {
                const existing = path === '' ? variables.stat_data : getPath(variables.stat_data, path);
                const targetSchema = getSchemaForPath(schema, path);
                if (existing !== null && existing !== undefined && !Array.isArray(existing) && !isObject(existing)) {
                    outError(`${path} 是 ${typeof existing}，不能往里插${reasonStr}`); continue;
                }
                if (targetSchema) {
                    if (targetSchema.type === 'object' && targetSchema.extensible === false) {
                        if (command.args.length === 2) { outError(`${path} 不可扩展，不能合并${reasonStr}`); continue; }
                        if (command.args.length >= 3) {
                            const newKey = String(parseCommandValue(command.args[1]));
                            if (!hasOwn(targetSchema.properties, newKey)) { outError(`${path} 不可扩展，不能加键 ${newKey}${reasonStr}`); continue; }
                        }
                    } else if (targetSchema.type === 'array' && (targetSchema.extensible === false || targetSchema.extensible === undefined)) {
                        outError(`${path} 是不可扩展的数组${reasonStr}`); continue;
                    }
                } else if (path !== '' && !getPath(variables.stat_data, pathSegmentsToLodashPath(toPath(path).slice(0, -1)))) {
                    outError(`${path} 的上一层不存在${reasonStr}`); continue;
                }
                const oldValue = clone(existing);
                void oldValue;
                let ok = false;
                if (command.args.length === 2) {
                    let v = parseCommandValue(command.args[1]);
                    let coll = path === '' ? variables.stat_data : getPath(variables.stat_data, path);
                    if (!Array.isArray(coll) && !isObject(coll)) { coll = Array.isArray(v) ? [] : {}; setPath(variables.stat_data, path, coll); }
                    if (Array.isArray(coll)) {
                        const template = targetSchema && isArraySchema(targetSchema) ? targetSchema.template : undefined;
                        v = applyTemplate(v, template, strictTemplate, concatTemplateArray);
                        coll.push(v);
                        displayStr = `ASSIGNED ${JSON.stringify(v)} into array '${path}' ${reasonStr}`;
                        ok = true;
                    } else if (isObject(coll)) {
                        if (isObject(v) && !Array.isArray(v)) {
                            merge(coll, v);
                            displayStr = `MERGED object ${JSON.stringify(v)} into object '${path}' ${reasonStr}`;
                            ok = true;
                        } else { outError(Array.isArray(v) ? `不能把数组合并进对象 ${path}` : `不能把非对象合并进对象 ${path}`); continue; }
                    }
                } else if (command.args.length >= 3) {
                    let v = parseCommandValue(command.args[2]);
                    const keyOrIndex = parseCommandValue(command.args[1]);
                    let coll = path === '' ? variables.stat_data : getPath(variables.stat_data, path);
                    const template = targetSchema && (isArraySchema(targetSchema) || isObjectSchema(targetSchema)) ? targetSchema.template : undefined;
                    if (Array.isArray(coll) && (typeof keyOrIndex === 'number' || keyOrIndex === '-')) {
                        const at = keyOrIndex === '-' ? coll.length : keyOrIndex;
                        v = applyTemplate(v, template, strictTemplate, concatTemplateArray);
                        coll.splice(at, 0, v);
                        displayStr = `ASSIGNED ${JSON.stringify(v)} into '${path}' at index ${keyOrIndex === '-' || keyOrIndex === -1 ? 'tail' : keyOrIndex} ${reasonStr}`;
                        ok = true;
                    } else if (isObject(coll)) {
                        v = applyTemplate(v, template, strictTemplate, concatTemplateArray);
                        const k = String(keyOrIndex);
                        if (!UNSAFE.has(k)) coll[k] = v;
                        displayStr = `ASSIGNED key '${keyOrIndex}' with value ${JSON.stringify(v)} into object '${path}' ${reasonStr}`;
                        ok = true;
                    } else {
                        coll = {};
                        setPath(variables.stat_data, path, coll);
                        v = applyTemplate(v, template, strictTemplate, concatTemplateArray);
                        const k = String(keyOrIndex);
                        if (!UNSAFE.has(k)) coll[k] = v;
                        displayStr = `CREATED object at '${path}' and ASSIGNED key '${keyOrIndex}' ${reasonStr}`;
                        ok = true;
                    }
                }
                if (ok) {
                    const newValue = path.trim() === '' ? variables.stat_data : getPath(variables.stat_data, path);
                    try {
                        // 新加进来的值里如果带 $meta / 标记，立刻并进 schema 并清掉（MVU 原样：targetSchema 为空时 merge 进 null 等于什么都不做）
                        const newSchema = generateSchema(clone(newValue), targetSchema ?? undefined);
                        if (targetSchema) merge(targetSchema, newSchema);
                        cleanUpMetadata(newValue);
                    } catch (e) { outError(`模板处理失败：${e.message}`); }
                } else { outError(`插入参数不对：${path}`); continue; }
                break;
            }
            case 'delete': {
                const parts = toPath(path);
                const last = parts[parts.length - 1];
                if (command.args.length === 1 && /^\d+$/.test(last ?? '')) {
                    const containerPath = pathSegmentsToLodashPath(parts.slice(0, -1));
                    const container = getPath(variables.stat_data, containerPath);
                    const idx = parseInt(last, 10);
                    if (Array.isArray(container) && idx < container.length) {
                        container.splice(idx, 1);
                        displayStr = `REMOVED item from '${containerPath}' at index ${idx} ${reasonStr}`;
                        continue;   // MVU 原样：这一支 continue，不写 display_data
                    }
                }
                if (!hasPath(variables.stat_data, path)) { outError(`路径 ${path} 不存在，删不了`); continue; }
                let containerPath = path;
                let keyOrIndex;
                if (command.args.length > 1) {
                    keyOrIndex = parseCommandValue(command.args[1]);
                    if (typeof keyOrIndex === 'string') keyOrIndex = trimQuotesAndBackslashes(keyOrIndex);
                } else {
                    const ps = toPath(path);
                    const lp = ps.pop();
                    if (lp) { keyOrIndex = /^\d+$/.test(lp) ? Number(lp) : lp; containerPath = pathSegmentsToLodashPath(ps); }
                }
                if (keyOrIndex === undefined) { outError(`不知道 ${path} 要删什么${reasonStr}`); continue; }
                if (containerPath !== '' && !hasPath(variables.stat_data, containerPath)) { outError(`路径 ${containerPath} 不存在${reasonStr}`); continue; }
                const cs = getSchemaForPath(schema, containerPath);
                if (cs) {
                    if (cs.type === 'array') {
                        if (cs.extensible !== true) { outError(`${containerPath} 是不可扩展的数组，不能删${reasonStr}`); continue; }
                    } else if (cs.type === 'object') {
                        const ks = String(keyOrIndex);
                        if (hasOwn(cs.properties, ks) && cs.properties[ks].required === true) { outError(`${containerPath} 的 ${ks} 是必需的，不能删${reasonStr}`); continue; }
                    }
                }
                const target = command.args.length > 1 ? parseCommandValue(command.args[1]) : undefined;
                let removed = false;
                if (target === undefined) {
                    unsetPath(variables.stat_data, path);
                    displayStr = `REMOVED path '${path}' ${reasonStr}`;
                    removed = true;
                } else {
                    const coll = getPath(variables.stat_data, path);
                    if (!Array.isArray(coll) && !isObject(coll)) { outError(`${path} 不是集合，不能从里面删${reasonStr}`); continue; }
                    if (Array.isArray(coll)) {
                        const idx = typeof target === 'number' ? target : coll.findIndex(x => isEqual(x, target));
                        if (idx >= 0 && idx < coll.length) { coll.splice(idx, 1); removed = true; displayStr = `REMOVED item from '${path}' ${reasonStr}`; }
                    } else if (typeof target === 'number') {
                        const keys = Object.keys(coll);
                        if (target >= 0 && target < keys.length) { delete coll[keys[target]]; removed = true; displayStr = `REMOVED ${target + 1}th entry ('${keys[target]}') from object '${path}' ${reasonStr}`; }
                    } else {
                        const k = String(target);
                        if (hasOwn(coll, k) && !UNSAFE.has(k)) { delete coll[k]; removed = true; displayStr = `REMOVED key '${k}' from object '${path}' ${reasonStr}`; }
                    }
                }
                if (!removed) { outError(`删除没有生效：${path}`); continue; }
                break;
            }
            case 'add': {
                if (!hasPath(variables.stat_data, path)) { outError(`路径 ${path} 不存在，add 不新建${reasonStr}`); continue; }
                const initial = clone(getPath(variables.stat_data, path));
                const oldValue = getPath(variables.stat_data, path);
                let toAdd = oldValue;
                const vwd = isVWD(oldValue) && typeof oldValue[0] !== 'object';
                if (vwd) toAdd = oldValue[0];
                let date = null;
                if (typeof toAdd === 'string') {
                    const d = new Date(toAdd);
                    if (!Number.isNaN(d.getTime()) && Number.isNaN(Number(toAdd))) date = d;
                }
                if (command.args.length !== 2) { outError(`add 参数不对：${path}`); continue; }
                const deltaV = parseCommandValue(command.args[1]);
                if (date) {
                    if (typeof deltaV !== 'number') { outError(`日期只能加毫秒数，${command.args[1]} 不是数${reasonStr}`); continue; }
                    const iso = new Date(date.getTime() + deltaV).toISOString();
                    if (vwd) oldValue[0] = iso; else setPath(variables.stat_data, path, iso);
                } else if (typeof toAdd === 'number') {
                    if (typeof deltaV !== 'number') { outError(`${command.args[1]} 不是数${reasonStr}`); continue; }
                    const nv = parseFloat((toAdd + deltaV).toPrecision(12));
                    if (vwd) oldValue[0] = nv; else setPath(variables.stat_data, path, nv);
                } else { outError(`${path} 既不是数也不是日期，不能 add${reasonStr}`); continue; }
                const fin = getPath(variables.stat_data, path);
                displayStr = vwd ? `${JSON.stringify(initial[0])}->${JSON.stringify(fin[0])} ${reasonStr}` : `${JSON.stringify(initial)}->${JSON.stringify(fin)} ${reasonStr}`;
                break;
            }
            default:
                // move（JSONPatch 的）：原生执行器没有这一支，什么都不做（MVU 原样，见 extractJsonPatch）
                continue;
        }
        if (displayStr) {
            setPath(outStatus.stat_data, path, displayStr);
            setPath(delta.stat_data, path, displayStr);
        }
        } catch (e) { outError(`执行出错：${e?.message ?? e}`); continue; }
        // 已废弃的 SINGLE_VARIABLE_UPDATED(stat_data, 路径, 旧值, 新值)：MVU 在每条命令生效后各发一次（这里统一放在命令末尾）
        yield ['singleUpdated', variables.stat_data, path, oldForEvent, path === '' ? variables.stat_data : getPath(variables.stat_data, path)];
    }
    variables.display_data = outStatus.stat_data;
    variables.delta_data = delta.stat_data;
    yield ['ended', variables, before];
    if (isObject(variables.stat_data)) delete variables.stat_data.$internal;
    const modified = !isEqual(variables.stat_data, before.stat_data);
    if (modified && isObject(variables.stat_data)) reconcileAndApplySchema(variables);
    yield ['endedForZod', variables, before];
    return { modified, errors, commands };
}

// ═════════════════════════════ 初始值【照搬 variable_init.ts】 ═════════════════════════════

/** createEmptyGameData */
function createEmptyGameData() {
    return { display_data: {}, initialized_lorebooks: {}, stat_data: {}, delta_data: {}, schema: { type: 'object', properties: {} } };
}

/** 世界书条目是不是 InitVar：标题（comment）里有 [initvar]，不分大小写；关着的条目也算 */
const isInitVarEntry = e => typeof e?.comment === 'string' && e.comment.toLowerCase().includes('[initvar]');

/**
 * 从启用的世界书里读 InitVar，合并进 mvuData（原地改）。已经读过的书（initialized_lorebooks 里有）跳过。
 * @param {Object} mvuData
 * @param {{name: string, entries: Object[]}[]} books   按 MVU 的顺序：全局 → 卡的主世界书 → 附加
 * @param {{macros?: Function}} [opts]
 * @returns {{updated: boolean, errors: string[]}}
 */
function loadInitVarData(mvuData, books, opts = {}) {
    const errors = [];
    let updated = false;
    if (!isPlainObject(mvuData.initialized_lorebooks)) mvuData.initialized_lorebooks = {};
    for (const book of books ?? []) {
        const name = String(book?.name ?? '');
        if (UNSAFE.has(name) || hasOwn(mvuData.initialized_lorebooks, name)) continue;
        mvuData.initialized_lorebooks[name] = [];
        try {
            const merged = {};
            for (const entry of Array.isArray(book.entries) ? book.entries : []) {
                if (!isInitVarEntry(entry)) continue;
                let content = String(entry.content ?? '');   // 不改条目本身（MVU 改的是取回来的副本）
                const xml = content.trim().match(/.*<initvar>.*\n([\s\S]*)\n.*<\/initvar>.*/m);
                if (xml) content = xml[1];
                const fence = content.trim().match(/```.*\n([\s\S]*)\n```/m);
                if (fence) content = fence[1];
                const text = opts.macros ? opts.macros(content) : content;
                let parsed;
                try { parsed = parseString(text); } catch (e) { throw new Error(`世界书「${name}」的条目「${entry.comment}」解析失败：${e.message}`); }
                if (parsed) correctlyMerge(merged, parsed);
            }
            // 不同书之间只在根这一层合并，已有的根键优先（2025-12-30 起）
            mvuData.stat_data = { ...merged, ...mvuData.stat_data };
            updated = true;
        } catch (e) { errors.push(e.message); }
    }
    return { updated, errors };
}

/** 有新书读进来 / schema 是空的：从 stat_data 生成 schema（读 $meta 的根设置），再把 $meta 和标记从 stat_data 里清掉 */
function finishInit(variables, updated) {
    if (updated || !variables.schema || (isObject(variables.schema) && !Object.keys(variables.schema).length)) {
        const gen = generateSchema(clone(variables.stat_data), variables.schema);
        if (isObjectSchema(gen)) {
            for (const k of ROOT_PROPS) if (isObject(variables.stat_data?.$meta) && hasOwn(variables.stat_data.$meta, k)) gen[k] = variables.stat_data.$meta[k];
            variables.schema = gen;
        }
        cleanUpMetadata(variables.stat_data);
    }
}

/** 规整一份 MVU 数据的骨架（initCheck 开头那几步） */
function normalizeBase(variables) {
    if (!hasOwn(variables, 'initialized_lorebooks')) variables.initialized_lorebooks = {};
    if (Array.isArray(variables.initialized_lorebooks)) {
        const o = {};
        for (const n of variables.initialized_lorebooks) if (!UNSAFE.has(String(n))) o[String(n)] = [];
        variables.initialized_lorebooks = o;
    }
    if (!variables.stat_data) variables.stat_data = {};
    if (!variables.schema) variables.schema = { extensible: false, properties: {}, type: 'object' };
    return variables;
}

/** 开场白里的 <initvar>…</initvar> 块（可以包代码围栏）：有就整个换掉 stat_data */
const GREETING_INITVAR = /<(initvar)>(?:\s*```.*)?([\s\S]*?)(?:```\s*)?<\/\1>/gim;

/**
 * 第 0 楼某个开场白的那一份（initCheck 里「只有第 0 楼」那一支，对一个候选）。
 * @param {Object} vanilla  这个候选原来的楼层变量（非 MVU 的键要留着）
 * @param {Object} variables  初始化好的 MVU 数据（不改它）
 * @param {string} text  开场白正文
 * @param {{books, primaryBook, macros}} ctx
 * @returns {{data: Object, errors: string[]}}
 */
function greetingData(vanilla, variables, text, ctx) {
    const errors = [];
    const data = correctlyMerge(clone(isObject(vanilla) ? vanilla : {}), clone(variables));
    let applied = false;
    const override = {};
    for (const m of String(text).matchAll(GREETING_INITVAR)) {
        try {
            correctlyMerge(override, parseString(ctx.macros ? ctx.macros(m[2]) : m[2]));
            applied = true;
        } catch (e) { errors.push(`开场白里的 <initvar> 块解析失败：${e.message}`); }
    }
    if (applied) {
        // 用了这个块：以它为准，忽略卡主世界书的 InitVar；其余（全局）书重新读一遍
        data.stat_data = override;
        data.initialized_lorebooks = {};
        data.initialized_lorebooks[ctx.primaryBook ?? 'unknown'] = [];
        errors.push(...loadInitVarData(data, ctx.books, ctx).errors);
    }
    // MVU 在这里发 VARIABLE_INITIALIZED(data, 开场白下标)，然后才对开场白正文跑 updateVariables。
    // 宿主没有监听器；把这一刻的副本交回去，沙箱那一遍（ui/mvu-sync.js）从这里接着做：先发 VARIABLE_INITIALIZED，再更新
    const pre = clone(data);
    const r = updateVariables(text, data, ctx);
    errors.push(...r.errors);
    return { data, errors, pre };
}

// ═════════════════════════════ 每楼的状态 ═════════════════════════════

/**
 * util.ts getLastValidMessageId：在 [0, end) 里倒着找第一个「当前候选的楼层变量同时有 stat_data 和 schema」的楼；没有 = -1。
 * @param {import('./types.js').ChatMessage[]} chat
 */
function lastValidIndex(chat, end = chat.length) {
    for (let i = Math.min(end, chat.length) - 1; i >= 0; i--) if (isMvuData(messageVarsOf(chat[i]))) return i;
    return -1;
}

/** 某楼当前候选的 MVU 数据（只看这一楼；没有 = null）。返回的是存着的对象本身，别改 */
function mvuDataOf(msg) {
    const v = messageVarsOf(msg);
    return isMvuData(v) ? v : null;
}

/** 聊天里有没有任何一楼带 MVU 数据（只看当前候选） */
const chatHasMvu = chat => lastValidIndex(chat) >= 0;

/** 把 MVU 数据写进第 i 楼当前候选：非 MVU 的键保留（MVU 的 updater 也是只换这几个键）。过 sanitize（危险键丢掉、超大不收） */
function writeMvu(msg, mvu, { replace = false } = {}) {
    const old = messageVarsOf(msg);
    const next = replace ? { ...mvu } : { ...old };
    if (!replace) {
        next.initialized_lorebooks = mvu.initialized_lorebooks;
        next.stat_data = mvu.stat_data;
        for (const k of ['schema', 'display_data', 'delta_data']) { if (mvu[k] !== undefined) next[k] = mvu[k]; else delete next[k]; }
    }
    const r = varOps.sanitize(next);
    if (!r.ok) return `楼层变量没有写入（${r.error}）`;
    setMessageVars(msg, r.value);
    return null;
}

/**
 * handleVariablesInMessage：对第 i 楼当前正文执行命令，写进第 i 楼当前候选。
 * 起点 = [0, i) 里往前找到的最近一份（第 0 楼用它自己）；找不到 = 这个存档不用 MVU，什么都不写。回复正文不到 5 个字跳过。
 * @param {import('./types.js').ChatMessage[]} chat
 * @param {number} i
 * @param {{macros?: Function, textOf?: (msg) => string}} ctx  textOf：取这一楼要解析的正文（界面一侧去掉开头思考）
 * @returns {{wrote: boolean, errors: string[]}}
 */
function processMessage(chat, i, ctx = {}) {
    const msg = chat[i];
    if (!msg) return { wrote: false, errors: [] };
    const text = ctx.textOf ? ctx.textOf(msg) : String(msg.content ?? '');
    if (msg.role === 'assistant' && String(msg.content ?? '').length < 5) return { wrote: false, errors: [] };
    const base = lastValidIndex(chat, i === 0 ? 1 : i);
    if (base < 0) return { wrote: false, errors: [] };
    const variables = clone(messageVarsOf(chat[base]));
    const r = updateVariables(text, variables, ctx);
    const err = writeMvu(msg, variables);
    return { wrote: !err, errors: err ? [...r.errors, err] : r.errors };
}

/**
 * initCheck：有还没读过的世界书时读它们的 InitVar。只有第 0 楼 → 按开场白算第 0 楼；不止一楼 → 合并后整份写进最后一楼（MVU 用 replaceVariables）。
 * 没有新书 = 什么都不写。
 * @param {import('./types.js').ChatMessage[]} chat
 * @param {{books: {name, entries}[], primaryBook?: string, macros?: Function, textOf?: Function}} ctx
 * @returns {{wrote: boolean, errors: string[]}}
 */
function initCheck(chat, ctx) {
    if (!chat.length) return { wrote: false, errors: [] };
    const k = lastValidIndex(chat);
    const variables = normalizeBase(k >= 0 ? clone(messageVarsOf(chat[k])) : createEmptyGameData());
    const { updated, errors } = loadInitVarData(variables, ctx.books, ctx);
    finishInit(variables, updated);
    if (!updated) return { wrote: false, errors };
    if (chat.length === 1) {
        const m = chat[0];
        const text = ctx.textOf ? ctx.textOf(m) : String(m.content ?? '');
        const g = greetingData(messageVarsOf(m), variables, text, ctx);
        errors.push(...g.errors);
        const err = writeMvu(m, g.data, { replace: true });
        if (err) errors.push(err);
        // greeting：给沙箱那一遍（VARIABLE_INITIALIZED + 开场白的更新）用的起点，见 greetingData
        return { wrote: !err, errors, greeting: err ? null : { pre: g.pre } };
    }
    const err = writeMvu(chat[chat.length - 1], variables, { replace: true });
    if (err) errors.push(err);
    return { wrote: !err, errors };
}

/**
 * 第 0 楼换成了某个开场白（新对话 / 翻开场白）：按「这个开场白初始化时会得到的那份」重算第 0 楼。
 * 先拿掉第 0 楼上一份 MVU 的键（非 MVU 的键留着），再照 initCheck 从空的开始。只在聊天只有第 0 楼时做。
 * @returns {{wrote: boolean, errors: string[]}}
 */
function greetingInit(chat, ctx) {
    if (chat.length !== 1) return { wrote: false, errors: [] };
    const m = chat[0];
    const old = messageVarsOf(m);
    // 在副本上算（2026-12 复核）：卡里没有 InitVar 的书（从酒馆 + MVU 导进来的存档、关掉了带 [InitVar] 的书）时 initCheck 什么都不写，
    // 以前先把第 0 楼的 MVU 键删了再算，状态就丢了、再也找不回来。现在算成了才换，没算成原样保留
    const tmp = { ...m, ...(isObject(m.st) ? { st: { ...m.st } } : {}) };
    if (MVU_KEYS.some(key => hasOwn(old, key))) {
        const rest = { ...old };
        for (const key of MVU_KEYS) delete rest[key];
        setMessageVars(tmp, rest);
    }
    const r = initCheck([tmp], ctx);
    if (r.wrote) {
        m.variables = tmp.variables;
        if (isObject(m.st) && m.st.variables !== undefined) delete m.st.variables;   // 同 setMessageVars：提升出来了
    }
    return r;
}

// ═════════════════════════════ 给后面批次的读接口 ═════════════════════════════

/**
 * 第 i 楼「看到的」MVU 数据：[0, i] 里往前找到的最近一份（MVU 的往前找规则，含第 i 楼自己）。没有 = null。返回副本。
 * @param {import('./types.js').ChatMessage[]} chat
 * @param {number} [i]  缺省 = 最后一楼；负数从末尾数（-1 = 最后一楼）
 */
function mvuDataAt(chat, i = chat.length - 1) {
    const at = i < 0 ? chat.length + i : i;
    const k = lastValidIndex(chat, at + 1);
    return k < 0 ? null : clone(messageVarsOf(chat[k]));
}
/** 第 i 楼的 stat_data（副本；没有 = null） */
const statDataAt = (chat, i) => mvuDataAt(chat, i)?.stat_data ?? null;
/** 最新的 stat_data（副本；没有 = null） */
const latestStatData = chat => statDataAt(chat, chat.length - 1);
/** 按 lodash 路径取值（'角色.络络.好感度'、'a["b c"][0]'）。obj 一般是 stat_data 或整份 MVU 数据 */
const getByPath = (obj, path) => getPath(obj, path);
/** 取值，值是 [值, "说明"] 时取第 0 项（MVU getMvuVariable 的规矩） */
function getValue(obj, path, defaultValue) {
    const v = getPath(obj, path);
    if (v === undefined) return defaultValue;
    return isVWD(v) ? v[0] : v;
}

// ═════════════════════════════ 状态栏占位【照搬 update_variables.ts handleVariablesInMessage 末尾 / request/filter_prompts.ts】 ═════════════════════════════

const STATUS_PLACEHOLDER = '<StatusPlaceHolderImpl/>';
/**
 * MVU 处理完一条 assistant 楼后对正文做的事：没有占位就在末尾加 '\n\n<StatusPlaceHolderImpl/>'；模型回显的 <status_current_variable>…</status_current_variable> 块删掉。
 * 卡作者的「状态栏」正则靠匹配这个占位符换成 HTML（仅显示）。返回新正文（没变就是原样）
 */
function appendStatusPlaceholder(content) {
    let s = String(content ?? '');
    if (!s.includes(STATUS_PLACEHOLDER)) s += '\n\n' + STATUS_PLACEHOLDER;
    if (s.includes('<status_current_variable>')) s = s.replace(/<(status_current_variable)>(?:(?!<\1>).)*<\/\1?>/gis, '');
    return s;
}
/** 发给模型之前：去掉 '\n<StatusPlaceHolderImpl/>'（MVU 在 CHAT_COMPLETION_SETTINGS_READY 上做，只认前面带换行的那种，照抄） */
const stripStatusPlaceholder = text => (typeof text === 'string' && text.includes(STATUS_PLACEHOLDER) ? text.replaceAll('\n' + STATUS_PLACEHOLDER, '') : text);

/**
 * 编辑了第 i 楼的原文之后（和真 MVU 有意不同：MVU 编辑后不重算，要用户点「重新处理变量」）：从第 i 楼到最后一楼依次重算。
 * 每楼 = 往前找到的最近一份 + 本楼当前候选的原文（processMessage），所以第 k 楼的结果就是第 k+1 楼的起点。
 * 只动各楼【当前候选】那一格的 MVU 键（非 MVU 的键留着）；手动写进去的状态会被盖掉。
 * @returns {{wrote: number[], errors: string[]}}
 */
function recomputeFrom(chat, i, ctx = {}) {
    const wrote = [], errors = [];
    // 整串重算也有墙钟预算（默认 3 秒，ctx.chainBudgetMs 可改）：超了就停，后面的楼保留原来的状态（记一条错误）
    const end = Date.now() + (Number.isFinite(ctx.chainBudgetMs) ? ctx.chainBudgetMs : 3000);
    for (let k = Math.max(0, i); k < chat.length; k++) {
        const left = end - Date.now();
        if (left <= 0) { errors.push(`重算超过了时间预算：第 ${k} 楼起没有重算（保留原来的状态）`); break; }
        const r = processMessage(chat, k, { ...ctx, budgetMs: Math.min(ctx.budgetMs ?? DEFAULT_BUDGET_MS, left) });
        if (r.wrote) wrote.push(k);
        errors.push(...r.errors.map(e => `第 ${k} 楼：${e}`));
    }
    return { wrote, errors };
}

/** 把一份 MVU 数据写进这一楼当前候选（只换 MVU 的键，非 MVU 的键留着）。不合法时返回原因，成功返回 null。宿主拿到沙箱算的结果时用 */
const writeMvuData = (msg, mvu, opts) => writeMvu(msg, mvu, opts);

return {
    toPath, getPath, hasPath, setPath, unsetPath, isEqual, merge, correctlyMerge,
    scanUpdateMarkup, findUpdateMarkupBlocks, cleanStructuredUpdate, parseString, trimQuotesAndBackslashes, parseCommandValue,
    isJsonPatch, parseParameters, extractCommands, pathFix,
    EXTENSIBLE_MARKER, generateSchema, getSchemaForPath, reconcileAndApplySchema, cleanUpMetadata, applyTemplate,
    MVU_KEYS, isMvuData, MVU_EVENTS, HOOK_EVENTS, updateVariables, updateVariablesAsync,
    createEmptyGameData, isInitVarEntry, loadInitVarData,
    lastValidIndex, mvuDataOf, chatHasMvu, processMessage, initCheck, greetingInit, recomputeFrom, writeMvuData,
    mvuDataAt, statDataAt, latestStatData, getByPath, getValue,
    STATUS_PLACEHOLDER, appendStatusPlaceholder, stripStatusPlaceholder,
};
}

export const {
    toPath, getPath, hasPath, setPath, unsetPath, isEqual, merge, correctlyMerge,
    scanUpdateMarkup, findUpdateMarkupBlocks, cleanStructuredUpdate, parseString, trimQuotesAndBackslashes, parseCommandValue,
    isJsonPatch, parseParameters, extractCommands, pathFix,
    EXTENSIBLE_MARKER, generateSchema, getSchemaForPath, reconcileAndApplySchema, cleanUpMetadata, applyTemplate,
    MVU_KEYS, isMvuData, MVU_EVENTS, HOOK_EVENTS, updateVariables, updateVariablesAsync,
    createEmptyGameData, isInitVarEntry, loadInitVarData,
    lastValidIndex, mvuDataOf, chatHasMvu, processMessage, initCheck, greetingInit, recomputeFrom, writeMvuData,
    mvuDataAt, statDataAt, latestStatData, getByPath, getValue,
    STATUS_PLACEHOLDER, appendStatusPlaceholder, stripStatusPlaceholder,
} = mvuFactory(mvuFormatsFactory(), { messageVarsOf, setMessageVars, varOps });
