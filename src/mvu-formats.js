// MVU（src/mvu.js）要用的三种文本格式：JSON5、YAML（子集）、数学表达式（mathjs 的一个小子集）。纯函数，不碰 DOM，Node 里可测（test/mvu-formats.test.mjs）。
//
// 为什么自己写：项目零依赖、没有构建步骤，vendor/ 里没有 YAML / JSON5 / mathjs。真 MVU 用的是 yaml（eemeli）、json5、jsonrepair、mathjs 四个库，
// 这里只做「初始变量和模型写的更新命令里常见的那部分」，超出范围的【报错，不猜】——调用方（mvu.js）照 MVU 的顺序换下一种解析，最后退回当字符串。
//
// ───────────────────────────── parseJson5 ─────────────────────────────
// 支持 JSON5 规范的全部语法：// 和 /* */ 注释、末尾逗号、不带引号的键（标识符，含中日韩文字）、单引号字符串、字符串里的转义和续行、
// 十六进制、前后带小数点的数、+ 号、Infinity / NaN。顶层可以是任何值。不认识的写法抛错。
//
// ───────────────────────────── parseYaml（YAML 1.2 core schema 的子集） ─────────────────────────────
// 支持：
//   · 块状映射（key: value）和块状序列（- item），按缩进嵌套；序列项里直接写映射（- name: x\n  hp: 3）、序列套序列（- - a）；
//     映射的值是序列时，序列可以和键同一缩进（key:\n- a\n- b）。
//   · 键：普通文字或带引号（"a b": 1 / 'a b': 1）。
//   · 标量：普通文字（可以跨行，续行要比上一层缩进多，折成空格）、单引号（'' 表示一个 '）、双引号（\n \t \" \\ \uXXXX 等转义）、
//     块文字 | 和折叠 > （带 - / + 和缩进数字）。
//   · 行内集合 [a, b] / {a: 1, b: [2]}，可以跨行；行内序列里的 a: 1 是单键映射。
//   · 注释 #（行首或前面有空白）；开头的 --- 和结尾的 ...。
//   · core schema 的类型判断：null / ~ / 空 → null，true / True / TRUE，false…，整数（含 0x / 0o），小数、1e3、.inf、.nan，其余是字符串
//     （yes / no / on / off 在 1.2 里是字符串，和 yaml 库一致）。
// 不支持（抛错）：锚点和别名（& / *）、标签（!!str）、合并键（<<）、复杂键（? ）、多文档、用 tab 缩进。
// 选项 uniqueKeys：默认 true（同一层重复的键报错，同 yaml 库的 YAML.parse）；false = 后面的盖前面的。
//
// ───────────────────────────── evalMath ─────────────────────────────
// MVU 用 mathjs 给没加引号的值求值（parseCommandValue 第 5 步）。这里只做：数字（含前导 0、0x、1e3、.5）、+ - * / % ^、一元 + -、
// 后缀 !（阶乘）、括号、数字后面紧跟括号或常量 / 函数的隐式乘法（2(3)、2pi）、常量（pi e tau phi Infinity NaN 等）、
// Math.xxx（JavaScript 的 Math 全部成员）、math.xxx 和裸写的常用函数（mathjs 语义：round 是四舍五入远离 0、round(x, n) 保留 n 位、log(x, 底)）。
// 不认识的名字 / 符号一律抛错（mathjs 对没定义的符号也是抛错，结果一样是退回 YAML / 字符串）。
// 没做、和 mathjs 不同的：比较运算、单位（5 cm）、范围（1:3）、矩阵、复数、字符串运算、50% 这种百分号——mathjs 对这些要么报错要么
// 得到非数字（转字符串或再退回），我们一律抛错，调用方退回 YAML / 字符串。差别只在模型写了这类没加引号的值时出现。
//
// ───────────────────────────── 为什么包成一个工厂函数 ─────────────────────────────
// mvuFormatsFactory 是【自包含】的（函数体里不引用本模块之外的任何东西，也不能出现字面的 `</script` 或 `<!--`）：
// 脚本沙箱（script-stub.js buildScriptSrcdoc）用 toString() 把它连同 mvu.js 的 mvuFactory 原样内联进沙箱，
// 让 MVU 的更新流程在卡的脚本所在的那个 realm 里跑（监听器原地改参数才有效，见 mvu.js「沙箱里跑」）。模块级的导出就是调一次工厂得到的。

export function mvuFormatsFactory() {
'use strict';
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
/** 建对象键时用 defineProperty：即使键是 __proto__ 也只是一个普通数据键，不会改原型 */
const put = (o, k, v) => { Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); };

// ═════════════════════════════ JSON5 ═════════════════════════════

const ID_START = /[\p{L}\p{Nl}$_]/u;
const ID_PART = /[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$_‌‍]/u;

function parseJson5(text) {
    const s = String(text);
    let i = 0;
    const fail = msg => { throw new SyntaxError(`JSON5：${msg}（第 ${i} 个字符）`); };
    const ws = () => {
        for (;;) {
            const c = s[i];
            if (c === undefined) return;
            if (/[\s﻿]/.test(c)) { i++; continue; }
            if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++; continue; }
            if (c === '/' && s[i + 1] === '*') {
                const end = s.indexOf('*/', i + 2);
                if (end < 0) fail('块注释没有结束');
                i = end + 2; continue;
            }
            return;
        }
    };
    const str = () => {
        const q = s[i++];
        let out = '';
        for (;;) {
            const c = s[i++];
            if (c === undefined) fail('字符串没有结束');
            if (c === q) return out;
            if (c === '\n' || c === '\r') fail('字符串里不能直接换行');
            if (c !== '\\') { out += c; continue; }
            const e = s[i++];
            switch (e) {
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'v': out += '\v'; break;
                case '0': if (/[0-9]/.test(s[i] ?? '')) fail('不能用八进制转义'); out += '\0'; break;
                case 'x': { const h = s.slice(i, i + 2); if (!/^[0-9a-fA-F]{2}$/.test(h)) fail('\\x 后面要两位十六进制'); out += String.fromCharCode(parseInt(h, 16)); i += 2; break; }
                case 'u': { const h = s.slice(i, i + 4); if (!/^[0-9a-fA-F]{4}$/.test(h)) fail('\\u 后面要四位十六进制'); out += String.fromCharCode(parseInt(h, 16)); i += 4; break; }
                case '\r': if (s[i] === '\n') i++; break;   // 续行
                case '\n': case ' ': case ' ': break;
                case undefined: fail('字符串没有结束'); break;
                default: if (/[1-9]/.test(e)) fail('不能用数字转义'); out += e;
            }
        }
    };
    const ident = () => {
        let out = '';
        const readChar = () => {
            if (s[i] === '\\') {
                if (s[i + 1] !== 'u' || !/^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) fail('标识符里的转义不对');
                const ch = String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16)); i += 6; return ch;
            }
            const cp = s.codePointAt(i); const ch = String.fromCodePoint(cp); i += ch.length; return ch;
        };
        if (i >= s.length) fail('缺少键名');
        const first = readChar();
        if (!ID_START.test(first)) fail(`意外的字符 ${JSON.stringify(first)}`);
        out += first;
        while (i < s.length) {
            const save = i;
            const ch = s[i] === '\\' ? readChar() : String.fromCodePoint(s.codePointAt(i));
            if (s[save] !== '\\') i += ch.length;
            if (!ID_PART.test(ch)) { i = save; break; }
            out += ch;
        }
        return out;
    };
    const NUM_RE = /[+-]?(?:Infinity|NaN|0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;   // 粘连匹配：不每个数字都 slice 剩下的全文（O(n²)）
    const num = () => {
        NUM_RE.lastIndex = i;
        const m = NUM_RE.exec(s);
        if (!m) fail('数字写法不对');
        i += m[0].length;
        let t = m[0], sign = 1;
        if (t[0] === '+' || t[0] === '-') { if (t[0] === '-') sign = -1; t = t.slice(1); }
        if (t === 'Infinity') return sign * Infinity;
        if (t === 'NaN') return NaN;
        if (/^0[xX]/.test(t)) return sign * parseInt(t.slice(2), 16);
        if (/^0\d/.test(t)) fail('数字不能以 0 开头');
        return sign * Number(t);
    };
    const value = (depth) => {
        if (depth > 500) fail('嵌套太深');
        ws();
        const c = s[i];
        if (c === '{') {
            i++;
            const o = {};
            ws();
            if (s[i] === '}') { i++; return o; }
            for (;;) {
                ws();
                const k = s[i] === '"' || s[i] === "'" ? str() : ident();
                ws();
                if (s[i] !== ':') fail('键后面缺少冒号');
                i++;
                put(o, k, value(depth + 1));
                ws();
                if (s[i] === ',') { i++; ws(); if (s[i] === '}') { i++; return o; } continue; }
                if (s[i] === '}') { i++; return o; }
                fail('对象里缺少逗号或 }');
            }
        }
        if (c === '[') {
            i++;
            const a = [];
            ws();
            if (s[i] === ']') { i++; return a; }
            for (;;) {
                a.push(value(depth + 1));
                ws();
                if (s[i] === ',') { i++; ws(); if (s[i] === ']') { i++; return a; } continue; }
                if (s[i] === ']') { i++; return a; }
                fail('数组里缺少逗号或 ]');
            }
        }
        if (c === '"' || c === "'") return str();
        if (c === undefined) fail('内容是空的');
        if (/[-+.\d]/.test(c) || s.startsWith('Infinity', i) || s.startsWith('NaN', i)) return num();
        for (const [w, v] of [['true', true], ['false', false], ['null', null]]) {
            if (s.startsWith(w, i) && !ID_PART.test(s[i + w.length] ?? '')) { i += w.length; return v; }
        }
        fail(`意外的字符 ${JSON.stringify(c)}`);
    };
    const v = value(0);
    ws();
    if (i < s.length) fail('后面还有多余的内容');
    return v;
}

// ═════════════════════════════ YAML ═════════════════════════════

/** core schema：普通文字 → 值 */
function resolveYamlScalar(t) {
    if (/^(?:~|null|Null|NULL)?$/.test(t)) return null;
    if (/^(?:true|True|TRUE)$/.test(t)) return true;
    if (/^(?:false|False|FALSE)$/.test(t)) return false;
    if (/^[-+]?[0-9]+$/.test(t)) return Number(t);
    if (/^0o[0-7]+$/.test(t)) return parseInt(t.slice(2), 8);
    if (/^0x[0-9a-fA-F]+$/.test(t)) return parseInt(t.slice(2), 16);
    if (/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/.test(t)) return Number(t);
    if (/^[-+]?\.(?:inf|Inf|INF)$/.test(t)) return t[0] === '-' ? -Infinity : Infinity;
    if (/^\.(?:nan|NaN|NAN)$/.test(t)) return NaN;
    return t;
}

const DQ_ESC = { '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: ' ', P: ' ' };

function parseYaml(src, { uniqueKeys = true } = {}) {
    const text = String(src).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n').map((raw, no) => {
        const m = /^( *)(.*)$/.exec(raw);
        return { no: no + 1, indent: m[1].length, text: m[2], raw };
    });
    const fail = (msg, ln) => { throw new SyntaxError(`YAML：${msg}${ln ? `（第 ${ln.no} 行）` : ''}`); };
    // 文档标记：开头的 ---（可以带内容）、结尾的 ...；中间再出现 --- = 多文档，不支持
    let start = 0;
    while (start < lines.length && isBlank(lines[start].text)) start++;
    if (start < lines.length && lines[start].indent === 0 && /^---(?:\s|$)/.test(lines[start].text)) {
        const rest = lines[start].text.slice(3).trim();
        if (rest && !rest.startsWith('#')) { lines[start].text = rest; lines[start].indent = 4; } else start++;
    }
    let end = lines.length;
    for (let k = start; k < lines.length; k++) {
        if (lines[k].indent === 0 && /^\.\.\.(?:\s|$)/.test(lines[k].text)) { end = k; break; }
        if (lines[k].indent === 0 && /^---(?:\s|$)/.test(lines[k].text)) fail('不支持一个文件里有多个文档', lines[k]);
    }
    const L = lines.slice(start, end);
    for (const ln of L) if (/^ *\t/.test(ln.raw) && !isBlank(ln.text)) {
        // tab 只在缩进位置才算错（块文字里的 tab 是内容，这里粗查：行首空格之后紧跟 tab 且不是注释）
        if (!ln.text.startsWith('#')) fail('不能用 tab 缩进', ln);
    }
    let pos = 0;

    function isBlank(t) { return t.trim() === '' || /^#/.test(t.trim()); }
    function skipBlank() { while (pos < L.length && isBlank(L[pos].text)) pos++; }

    /** 去掉行尾注释（引号外、# 前面是空白） */
    function stripComment(t) {
        let q = '';
        for (let k = 0; k < t.length; k++) {
            const c = t[k];
            if (q) {
                if (q === '"' && c === '\\') { k++; continue; }
                if (c === q) { if (q === "'" && t[k + 1] === "'") { k++; continue; } q = ''; }
                continue;
            }
            if ((c === '"' || c === "'") && (k === 0 || /[\s[{,:]/.test(t[k - 1]))) { q = c; continue; }
            if (c === '#' && (k === 0 || /\s/.test(t[k - 1]))) return t.slice(0, k).trimEnd();
        }
        return t.trimEnd();
    }

    /** 这一行是不是映射项：返回 {key, rest}，不是返回 null */
    function mapEntry(t, ln) {
        if (/^[[{]/.test(t) || /^-(?:\s|$)/.test(t) || /^[|>]/.test(t)) return null;
        if (/^\?(?:\s|$)/.test(t)) fail('不支持复杂键（? ）', ln);
        if (t[0] === '"' || t[0] === "'") {
            const r = readQuotedInline(t, 0, ln);
            if (!r) return null;
            const after = t.slice(r.end);
            const m = /^\s*:(?:\s|$)/.exec(after);
            if (!m) return null;
            return { key: r.value, rest: after.slice(m[0].length) };
        }
        // 普通键：第一个「冒号 + 空白 / 行尾」之前（遇到 # 注释就停）
        for (let k = 0; k < t.length; k++) {
            const c = t[k];
            if (c === '#' && k > 0 && /\s/.test(t[k - 1])) return null;
            if (c === ':' && (k + 1 === t.length || /\s/.test(t[k + 1]))) {
                const key = t.slice(0, k).trimEnd();
                if (!key) return null;
                if (/^[&*!]/.test(key)) fail('不支持锚点 / 别名 / 标签', ln);
                return { key: key === '<<' ? fail('不支持合并键（<<）', ln) : resolveKey(key), rest: t.slice(k + 1) };
            }
        }
        return null;
    }
    // 键用 core schema 解析后转成字符串（yaml 库 toJS 也是把非字符串键 String 化）
    function resolveKey(k) { const v = resolveYamlScalar(k); return v === null ? '' : String(v); }

    /** 单行里读一个带引号的字符串（读到同一行的结束引号）；读不完返回 null */
    function readQuotedInline(t, k0, ln) {
        const q = t[k0];
        let out = '';
        for (let k = k0 + 1; k < t.length; k++) {
            const c = t[k];
            if (q === "'") {
                if (c === "'") { if (t[k + 1] === "'") { out += "'"; k++; continue; } return { value: out, end: k + 1 }; }
                out += c;
            } else {
                if (c === '\\') { const r = dqEscape(t, k, ln); out += r.ch; k = r.next - 1; continue; }
                if (c === '"') return { value: out, end: k + 1 };
                out += c;
            }
        }
        return null;
    }
    function dqEscape(t, k, ln) {
        const e = t[k + 1];
        if (e === undefined) return { ch: '', next: k + 1, cont: true };
        if (e in DQ_ESC) return { ch: DQ_ESC[e], next: k + 2 };
        const n = e === 'x' ? 2 : e === 'u' ? 4 : e === 'U' ? 8 : 0;
        if (!n) fail(`双引号里不认识的转义 \\${e}`, ln);
        const h = t.slice(k + 2, k + 2 + n);
        if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(h)) fail('转义的十六进制不对', ln);
        return { ch: String.fromCodePoint(parseInt(h, 16)), next: k + 2 + n };
    }

    /** 带引号的标量（可能跨行）。t 是从引号开始的文字，位于 L[pos]；读完 pos 指向下一行。返回 {value, tail} */
    function readQuoted(t) {
        const ln = L[pos];
        const q = t[0];
        let out = '';
        let cur = t, k = 1, first = true;
        for (;;) {
            for (; k < cur.length; k++) {
                const c = cur[k];
                if (q === "'") {
                    if (c === "'") {
                        if (cur[k + 1] === "'") { out += "'"; k++; continue; }
                        pos++;
                        return { value: out, tail: cur.slice(k + 1) };
                    }
                    out += c;
                } else {
                    if (c === '\\') {
                        if (k + 1 >= cur.length) { k = cur.length; out += '\x00ESCNL'; break; }
                        const r = dqEscape(cur, k, ln); out += r.ch; k = r.next - 1; continue;
                    }
                    if (c === '"') { pos++; return { value: out, tail: cur.slice(k + 1) }; }
                    out += c;
                }
            }
            // 这一行读完了还没结束：折行
            pos++;
            if (pos >= L.length) fail('引号没有结束', ln);
            let blanks = 0;
            while (pos < L.length && L[pos].text.trim() === '') { blanks++; pos++; }
            if (pos >= L.length) fail('引号没有结束', ln);
            if (out.endsWith('\x00ESCNL')) out = out.slice(0, -6);   // 行尾的 \ ：换行不算
            else { out = out.replace(/[ \t]+$/, ''); out += blanks ? '\n'.repeat(blanks) : ' '; }
            cur = L[pos].text.replace(/^\s+/, '');
            k = 0; first = false;
            void first;
        }
    }

    /** 行内集合（可能跨行）。t 从 [ 或 { 开始，位于 L[pos] */
    function readFlowText(t) {
        const ln = L[pos];
        let buf = '', depth = 0, q = '';
        let cur = t;
        for (;;) {
            for (let k = 0; k < cur.length; k++) {
                const c = cur[k];
                buf += c;
                if (q) {
                    if (q === '"' && c === '\\') { buf += cur[k + 1] ?? ''; k++; continue; }
                    if (c === q) { if (q === "'" && cur[k + 1] === "'") { buf += "'"; k++; continue; } q = ''; }
                    continue;
                }
                if (c === '"' || c === "'") { q = c; continue; }
                if (c === '#' && (k === 0 || /\s/.test(cur[k - 1]))) { buf = buf.slice(0, -1); break; }
                if (c === '[' || c === '{') depth++;
                else if (c === ']' || c === '}') {
                    depth--;
                    if (depth === 0) {
                        pos++;
                        return { flow: buf, tail: cur.slice(k + 1) };
                    }
                }
            }
            pos++;
            if (pos >= L.length) fail('行内集合没有结束', ln);
            buf += ' ';
            cur = L[pos].text;
        }
    }

    function parseFlow(s, ln) {
        let i = 0;
        const sp = () => { while (i < s.length && /\s/.test(s[i])) i++; };
        const plain = (inMap) => {
            const st = i;
            while (i < s.length) {
                const c = s[i];
                if (c === ',' || c === ']' || c === '}' || c === '[' || c === '{') break;
                if (c === ':' && (i + 1 >= s.length || /[\s,\]}[{]/.test(s[i + 1]))) break;
                i++;
            }
            void inMap;
            const t = s.slice(st, i).trim();
            if (/^[&*!|>@`%]/.test(t)) fail('行内集合里有不支持的写法', ln);
            return t;
        };
        const quoted = () => {
            const r = readQuotedInline(s, i, ln);
            if (!r) fail('引号没有结束', ln);
            i = r.end;
            return r.value;
        };
        const node = (depth) => {
            if (depth > 200) fail('嵌套太深', ln);
            sp();
            const c = s[i];
            if (c === '[') return seq(depth);
            if (c === '{') return map(depth);
            if (c === '"' || c === "'") return { v: quoted(), q: true };
            return { v: plain(), q: false, plain: true };
        };
        const val = n => (n.plain ? resolveYamlScalar(n.v) : n.v);
        const seq = (depth) => {
            i++;
            const a = [];
            for (;;) {
                sp();
                if (s[i] === ']') { i++; return { v: a }; }
                if (i >= s.length) fail('行内序列没有结束', ln);
                const n = node(depth + 1);
                sp();
                if (s[i] === ':') {   // [a: 1] = 单键映射
                    i++;
                    const vn = s[i - 1] && (sp(), s[i] === ',' || s[i] === ']') ? { v: null } : node(depth + 1);
                    const o = {}; put(o, n.plain ? resolveKey(n.v) : String(val(n)), val(vn)); a.push(o);
                    sp();
                } else {
                    if (n.plain && n.v === '' && (s[i] === ',' || s[i] === ']')) { if (s[i] === ',') fail('行内序列里有空项', ln); }
                    else a.push(val(n));
                }
                if (s[i] === ',') { i++; continue; }
                if (s[i] === ']') { i++; return { v: a }; }
                fail('行内序列里缺少逗号', ln);
            }
        };
        const map = (depth) => {
            i++;
            const o = {};
            for (;;) {
                sp();
                if (s[i] === '}') { i++; return { v: o }; }
                if (i >= s.length) fail('行内映射没有结束', ln);
                const kn = node(depth + 1);
                if (kn.v !== null && typeof kn.v === 'object') fail('不支持集合当键', ln);
                const key = kn.plain ? resolveKey(kn.v) : String(kn.v);
                sp();
                let v = null;
                if (s[i] === ':') { i++; sp(); v = s[i] === ',' || s[i] === '}' ? null : val(node(depth + 1)); sp(); }
                if (uniqueKeys && Object.hasOwn(o, key)) fail(`键重复：${key}`, ln);
                put(o, key, v);
                if (s[i] === ',') { i++; continue; }
                if (s[i] === '}') { i++; return { v: o }; }
                fail('行内映射里缺少逗号', ln);
            }
        };
        const r = node(0);
        sp();
        if (i < s.length) fail('行内集合后面还有多余的内容', ln);
        return val(r);
    }

    /** 块文字 | / >。header 是 | 或 > 开头的那段，parentIndent 是所属节点的缩进 */
    function readBlockScalar(header, parentIndent) {
        const ln = L[pos];
        const h = stripComment(header);
        const m = /^([|>])([1-9]?)([+-]?)([1-9]?)$/.exec(h);
        if (!m) fail('块文字的头写法不对', ln);
        const folded = m[1] === '>';
        const chomp = m[3] || '';
        const explicit = Number(m[2] || m[4] || 0);
        pos++;
        let contentIndent = explicit ? Math.max(0, parentIndent) + explicit : -1;
        const body = [];
        while (pos < L.length) {
            const r = L[pos].raw;
            if (r.trim() === '') { body.push(''); pos++; continue; }
            const ind = /^ */.exec(r)[0].length;
            if (contentIndent < 0) {
                if (ind <= parentIndent) break;
                contentIndent = ind;
            }
            if (ind < contentIndent) break;
            body.push(r.slice(contentIndent));
            pos++;
        }
        // 末尾的空行另算（chomping）
        let trail = 0;
        while (body.length && body[body.length - 1] === '') { body.pop(); trail++; }
        let out = '';
        if (!folded) out = body.join('\n');
        else {
            let empties = 0, prevMore = false, firstDone = false;
            for (const line of body) {
                if (line === '') { empties++; continue; }
                const more = /^[ \t]/.test(line);
                if (!firstDone) out = '\n'.repeat(empties) + line;
                else if (!more && !prevMore) out += (empties ? '\n'.repeat(empties) : ' ') + line;
                else out += '\n'.repeat(empties + 1) + line;
                firstDone = true; empties = 0; prevMore = more;
            }
        }
        if (!body.length) return chomp === '+' ? '\n'.repeat(trail) : '';
        if (chomp === '-') return out;
        if (chomp === '+') return out + '\n' + '\n'.repeat(trail);
        return out + '\n';
    }

    /** 冒号后面 / 序列项后面 / 整个文档的一个值的文字部分。t 在 L[pos] 上，parentIndent = 所属层的缩进 */
    function inlineValue(t, parentIndent, inMapValue) {
        const ln = L[pos];
        t = t.replace(/^\s+/, '');
        if (t === '' || t.startsWith('#')) return undefined;   // 空：调用方看下面的块
        const c = t[0];
        if (c === '&' || c === '*') fail('不支持锚点和别名（& / *）', ln);
        if (c === '!') fail('不支持标签（!!str 之类）', ln);
        if (c === '@' || c === '`' || c === '%') fail(`不能以 ${c} 开头`, ln);
        if (c === '|' || c === '>') return { v: readBlockScalar(t, parentIndent) };
        if (c === '[' || c === '{') {
            const r = readFlowText(t);
            if (stripComment(r.tail).trim()) fail('行内集合后面还有多余的内容', ln);
            return { v: parseFlow(r.flow, ln) };
        }
        if (c === '"' || c === "'") {
            const r = readQuoted(t);
            if (stripComment(r.tail).trim()) fail('引号后面还有多余的内容', ln);
            return { v: r.value };
        }
        // 普通文字（可以跨行）
        let s = stripComment(t);
        if (inMapValue && /:(?:\s|$)/.test(s)) fail('映射的值里不能再写「键: 值」（要换行缩进）', ln);
        pos++;
        let blanks = 0;
        while (pos < L.length) {
            const nx = L[pos];
            if (nx.text.trim() === '') { blanks++; pos++; continue; }
            if (nx.indent <= parentIndent || nx.text.trim().startsWith('#')) break;
            const piece = stripComment(nx.text.trim());
            if (mapEntry(nx.text, nx) && inMapValue) fail('缩进不对', nx);
            s += blanks ? '\n'.repeat(blanks) + piece : ' ' + piece;
            blanks = 0;
            pos++;
        }
        if (blanks && pos < L.length) {
            // 空行之后跟的不是续行：把空行留给上一层（不影响值）
        }
        return { v: resolveYamlScalar(s.trim()) };
    }

    /** 读一个节点：缩进 >= minIndent 的下一行开始；没有就返回 null（空值） */
    function node(minIndent, parentIndent, depth) {
        if (depth > 200) fail('嵌套太深');
        skipBlank();
        if (pos >= L.length) return null;
        const ln = L[pos];
        if (ln.indent < minIndent) return null;
        if (/^-(?:\s|$)/.test(ln.text)) return seq(ln.indent, depth);
        if (mapEntry(ln.text, ln)) return map(ln.indent, depth);
        const r = inlineValue(ln.text, parentIndent, false);
        return r === undefined ? null : r.v;
    }

    function map(ind, depth) {
        const o = {};
        for (;;) {
            skipBlank();
            if (pos >= L.length) return o;
            const ln = L[pos];
            if (ln.indent < ind) return o;
            if (ln.indent > ind) fail('缩进不对', ln);
            const e = mapEntry(ln.text, ln);
            if (!e) {
                if (/^-(?:\s|$)/.test(ln.text)) fail('这里不能出现序列项', ln);
                fail('这一行既不是「键: 值」也不是序列项', ln);
            }
            let v;
            const r = inlineValue(e.rest, ind, true);
            if (r !== undefined) v = r.v;
            else {
                pos++;
                skipBlank();
                // 值是和键同一缩进的序列
                if (pos < L.length && L[pos].indent === ind && /^-(?:\s|$)/.test(L[pos].text)) v = seq(ind, depth + 1);
                else v = node(ind + 1, ind, depth + 1);
            }
            if (uniqueKeys && Object.hasOwn(o, e.key)) fail(`键重复：${e.key}`, ln);
            put(o, e.key, v);
        }
    }

    function seq(ind, depth) {
        const a = [];
        for (;;) {
            skipBlank();
            if (pos >= L.length) return a;
            const ln = L[pos];
            if (ln.indent < ind) return a;
            if (ln.indent > ind) fail('缩进不对', ln);
            const m = /^-(\s+|$)/.exec(ln.text);
            if (!m) return a;   // 同一缩进出现了别的（映射的值是同缩进序列时，序列到这里结束）
            const rest = ln.text.slice(m[0].length);
            if (rest === '' || rest.startsWith('#')) {
                pos++;
                a.push(node(ind + 1, ind, depth + 1));
                continue;
            }
            // 把这一行改写成「缩进 = 破折号之后」的一行，当成子节点读（- a: 1\n  b: 2、- - x 都靠这个）
            L[pos] = { ...ln, indent: ind + m[0].length, text: rest };
            a.push(node(ind + 1, ind, depth + 1));
        }
    }

    const out = node(0, -1, 0);
    skipBlank();
    if (pos < L.length) fail('后面还有多余的内容（缩进不对？）', L[pos]);
    return out;
}

// ═════════════════════════════ 数学表达式 ═════════════════════════════

const CONSTS = {
    pi: Math.PI, PI: Math.PI, e: Math.E, E: Math.E, tau: Math.PI * 2, phi: (1 + Math.sqrt(5)) / 2,
    Infinity, NaN, LN2: Math.LN2, LN10: Math.LN10, LOG2E: Math.LOG2E, LOG10E: Math.LOG10E, SQRT1_2: Math.SQRT1_2, SQRT2: Math.SQRT2,
};
const fixPrec = x => parseFloat(Number(x).toPrecision(15));
/** mathjs 语义的常用函数（裸写和 math.xxx 共用） */
const MATHJS = {
    abs: Math.abs, acos: Math.acos, acosh: Math.acosh, asin: Math.asin, asinh: Math.asinh, atan: Math.atan, atan2: Math.atan2, atanh: Math.atanh,
    ceil: Math.ceil, cos: Math.cos, cosh: Math.cosh, cube: x => x * x * x, exp: Math.exp, expm1: Math.expm1, floor: Math.floor,
    gcd: (...a) => a.reduce((x, y) => gcd2(x, y)),
    lcm: (...a) => a.reduce((x, y) => (x === 0 || y === 0 ? 0 : Math.abs(x * y) / MATHJS.gcd(x, y))),
    hypot: Math.hypot, log: (x, b) => (b === undefined ? Math.log(x) : Math.log(x) / Math.log(b)), log10: Math.log10, log1p: Math.log1p, log2: Math.log2,
    max: (...a) => { if (!a.length) throw new Error('max 没有参数'); return Math.max(...a.flat()); },
    min: (...a) => { if (!a.length) throw new Error('min 没有参数'); return Math.min(...a.flat()); },
    mean: (...a) => { const v = a.flat(); if (!v.length) throw new Error('mean 没有参数'); return v.reduce((x, y) => x + y, 0) / v.length; },
    median: (...a) => { const v = a.flat().sort((x, y) => x - y); if (!v.length) throw new Error('median 没有参数'); const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; },
    mod: (x, y) => (y === 0 ? x : x - y * Math.floor(x / y)),
    nthRoot: (x, n = 2) => (x < 0 && n % 2 ? -Math.pow(-x, 1 / n) : Math.pow(x, 1 / n)),
    pow: Math.pow, prod: (...a) => a.flat().reduce((x, y) => x * y, 1),
    // mathjs round：远离 0 的四舍五入；第二个参数是保留几位小数
    round: (x, n = 0) => { const f = Math.pow(10, n); const r = Math.round(Math.abs(x) * f) / f; return fixPrec(Math.sign(x) * r); },
    sign: Math.sign, sin: Math.sin, sinh: Math.sinh, sqrt: Math.sqrt, square: x => x * x,
    std: (...a) => Math.sqrt(MATHJS.variance(...a)),
    sum: (...a) => a.flat().reduce((x, y) => x + y, 0),
    tan: Math.tan, tanh: Math.tanh,
    variance: (...a) => { const v = a.flat(); if (v.length < 2) return 0; const m = v.reduce((x, y) => x + y, 0) / v.length; return v.reduce((s, x) => s + (x - m) ** 2, 0) / (v.length - 1); },
    fix: Math.trunc, factorial: n => fact(n), number: x => Number(x),
};
const MATHJS_CONST = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };
// 上限（2026-12 复核：表达式来自模型的回复，回复楼的 MVU 在落盘之前同步算，不能让一条回复卡住主线程）：
//   阶乘：171! 起双精度就是 Infinity（mathjs 也给 Infinity），直接返回，不循环；gcd 的辗转相除最多 MATH_LOOP 步；
//   表达式最长 MATH_MAX_LEN 个字符、括号 / 一元符号 / 函数嵌套最多 MATH_MAX_DEPTH 层、函数参数最多 MATH_MAX_ARGS 个——超了抛错（调用方退回 YAML / 字符串，同「不认识的写法」）
const MATH_MAX_LEN = 2000, MATH_MAX_DEPTH = 64, MATH_MAX_ARGS = 256, MATH_LOOP = 10000;
function fact(n) {
    if (!Number.isInteger(n) || n < 0) throw new Error('阶乘只认非负整数');
    if (n > 170) return Infinity;
    let r = 1;
    for (let k = 2; k <= n; k++) r *= k;
    return r;
}
function gcd2(x, y) {
    x = Math.abs(x); y = Math.abs(y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return NaN;
    for (let k = 0; y && k < MATH_LOOP; k++) [x, y] = [y, x % y];
    return x;
}

/**
 * 求值。表达式为空 / 只有空白 → undefined（mathjs 也是）。不认识的写法抛错。
 * @param {string} src
 * @returns {number|undefined}
 */
function evalMath(src) {
    const s = String(src);
    if (s.length > MATH_MAX_LEN) throw new Error('表达式太长');
    const toks = [];
    // 粘连匹配（y 标志 + lastIndex）：不每个记号都 slice 一份剩下的字符串（那是 O(n²)）
    const NUM = /(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
    const ID = /[A-Za-z_][A-Za-z0-9_]*/y;
    for (let i = 0; i < s.length;) {
        const c = s[i];
        if (/\s/.test(c)) { i++; continue; }
        let m;
        NUM.lastIndex = i;
        if ((m = NUM.exec(s))) {
            const t = m[0];
            const v = /^0[xX]/.test(t) ? parseInt(t.slice(2), 16) : /^0[bB]/.test(t) ? parseInt(t.slice(2), 2) : /^0[oO]/.test(t) ? parseInt(t.slice(2), 8) : Number(t);
            toks.push({ t: 'num', v }); i += t.length; continue;
        }
        ID.lastIndex = i;
        if ((m = ID.exec(s))) { toks.push({ t: 'id', v: m[0] }); i += m[0].length; continue; }
        if ('+-*/%^!(),.'.includes(c)) { toks.push({ t: c }); i++; continue; }
        throw new Error(`表达式里不认识的字符 ${c}`);
    }
    if (!toks.length) return undefined;
    let p = 0;
    const peek = () => toks[p];
    const eat = t => { if (toks[p]?.t !== t) throw new Error(`表达式缺少 ${t}`); return toks[p++]; };
    // 名字解析：Math.x / math.x / 常量 / 函数。返回 {fn} 或 {v}
    const name = () => {
        const id = eat('id').v;
        if ((id === 'Math' || id === 'math') && peek()?.t === '.') {
            p++;
            const prop = eat('id').v;
            if (id === 'Math') {
                if (!Object.getOwnPropertyNames(Math).includes(prop)) throw new Error(`Math 上没有 ${prop}`);
                const v = Math[prop];
                return typeof v === 'function' ? { fn: v.bind(Math) } : { v };
            }
            if (Object.hasOwn(MATHJS_CONST, prop)) return { v: MATHJS_CONST[prop] };
            if (Object.hasOwn(MATHJS, prop)) return { fn: MATHJS[prop] };
            throw new Error(`math 上没有 ${prop}`);
        }
        if (Object.hasOwn(CONSTS, id)) return { v: CONSTS[id] };
        if (Object.hasOwn(MATHJS, id)) return { fn: MATHJS[id] };
        throw new Error(`没有定义的符号 ${id}`);
    };
    let depth = 0;
    const nest = (fn) => { if (++depth > MATH_MAX_DEPTH) throw new Error('表达式嵌套太深'); try { return fn(); } finally { depth--; } };
    const call = (n) => {
        if (n.fn) {
            eat('(');
            const args = [];
            if (peek()?.t !== ')') { args.push(nest(expr)); while (peek()?.t === ',') { p++; args.push(nest(expr)); if (args.length > MATH_MAX_ARGS) throw new Error('函数参数太多'); } }
            eat(')');
            const r = n.fn(...args);
            if (typeof r !== 'number') throw new Error('函数结果不是数');
            return r;
        }
        return n.v;
    };
    const primary = () => {
        const tk = peek();
        if (!tk) throw new Error('表达式不完整');
        if (tk.t === 'num') { p++; return tk.v; }
        if (tk.t === '(') { p++; const v = nest(expr); eat(')'); return v; }
        if (tk.t === 'id') return call(name());
        throw new Error(`表达式里意外的 ${tk.t}`);
    };
    const postfix = () => {
        let v = primary();
        for (;;) {
            if (peek()?.t === '!') { p++; v = fact(v); continue; }
            // 隐式乘法：2(3)、2pi、(1+2)(3)
            if (peek()?.t === '(' || peek()?.t === 'id') { v = v * primary(); continue; }
            return v;
        }
    };
    // mathjs：^ 右结合、比一元负号高（-2^2 = -4）
    const power = () => { const b = postfix(); if (peek()?.t === '^') { p++; return Math.pow(b, nest(unary)); } return b; };
    const unary = () => {
        if (peek()?.t === '-') { p++; return -nest(unary); }
        if (peek()?.t === '+') { p++; return +nest(unary); }
        return power();
    };
    const term = () => {
        let v = unary();
        for (;;) {
            const t = peek()?.t;
            if (t === '*') { p++; v *= unary(); } else if (t === '/') { p++; v /= unary(); } else if (t === '%') { p++; v = MATHJS.mod(v, unary()); } else return v;
        }
    };
    const expr = () => {
        let v = term();
        for (;;) {
            const t = peek()?.t;
            if (t === '+') { p++; v += term(); } else if (t === '-') { p++; v -= term(); } else return v;
        }
    };
    const v = expr();
    if (p < toks.length) throw new Error('表达式后面还有多余的内容');
    if (typeof v !== 'number') throw new Error('结果不是数');
    return v;
}

return { parseJson5, resolveYamlScalar, parseYaml, evalMath, _unsafeKeys: UNSAFE };
}

export const { parseJson5, resolveYamlScalar, parseYaml, evalMath, _unsafeKeys } = mvuFormatsFactory();
