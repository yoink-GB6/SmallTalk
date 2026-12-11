// 提示词模板：ST-Prompt-Template（「提示词模板」扩展，AGPL，只学语法和行为、没搬代码）的 EJS 写法的【最小子集】。
// 纯逻辑，浏览器和 Node 都能加载（test/prompt-template.test.mjs）。接到拼装流程里的那一层在 src/template-pass.js 和 ui/pipeline.js。
//
// ───────────────────────────── 为什么要自己写一个解释器 ─────────────────────────────
// 模板是卡作者写的 JavaScript，而它要在主页面的拼装流程里算——主页面能碰到用户的全部数据（存档、key……）。
// 所以【绝不】用 eval / new Function / 动态 import / <script>。这里自己做词法分析 + 语法分析 + 求值，只认一个小子集：
//   · 只能访问下面「名字」一节列出的函数和值（getvar、print、variables、Math……），别的名字一律「不认识」；
//   · 读属性只走 getMember：对象 / 数组只读自己的键；字符串 / 数组 / 数字只有白名单里的方法；
//     __proto__ / constructor / prototype 一律拒绝；对象原型上的名字（toString、valueOf……）既不能读成函数、也不能写进对象，
//     所以没有「隐式调用卡作者的代码」的钩子（getter、toString、toJSON 都造不出来）；
//   · 模板里写的函数（箭头函数 / function）、内置函数、方法都是解释器自己的对象，从不变成真正的 JS 函数交给浏览器；
//     _.get、getvar 这类「按路径取值」只走数据（普通对象、数组、字符串），碰到解释器自己的对象一律当没有；
//   · 解释器造的数组 / 对象【不交给】浏览器原生的转字符串、JSON、flat、默认排序、concat 去处理（数组 [a,a] 套 26 层，原生 join 要走 2^26 遍）：
//     这些都在这里自己做，按元素计步、有嵌套深度上限；字符串方法按长度计步（每 4096 字一步）；
//   · 步数、调用深度、语法嵌套深度、字符串长度、数组长度、输出长度、标签个数都有上限（LIMITS）；
//     还有墙钟：一块最多 regionMs、一段文字最多 textMs、一次拼装所有模板加起来最多 passMs 毫秒，超了就停（拼装是同步的，预览每次打字都跑）。
// 遇到不认识的语法 / 名字、或者算的时候出错、超限、超时：那一「块」整块按没算成处理（输出空），绝不把源码发出去，也不猜。
//
// ───────────────────────────── 标签（照 ST-Prompt-Template 自带的 EJS 版本） ─────────────────────────────
//   <% 代码 %>     执行；<%_ 同上，并吃掉它前面同一行的空格 / 制表符
//   <%= 值 %>      输出（生成时它不做 HTML 转义，和 <%- 一样；只有「渲染消息」时才不同，我们只做生成）
//   <%- 值 %>      输出
//   <%# 注释 %>    什么都不做
//   -%>  _%>       结束标签：吃掉紧跟的一个换行；_%> 还先吃掉它后面同一行的空格 / 制表符
//   <%%  %%>       原样输出 <% 和 %>
//   输出 null / undefined 时什么都不写；其余值按 JS 的「'' + 值」变成文字（数组 → 1,2，对象 → [object Object]）。
//   print(a, b, …) 依次输出每个参数（跳过 null / undefined）——扩展改过的 EJS 是这样（原版 EJS 的 print 只认第一个）。
//   每一段代码前面相当于有一个「;」（EJS 拼函数体时就是 `; 代码\n`），所以 `<% if (x) %>文字` 里的 if 只管住一个空语句——同真 EJS。
//   一个「%>」前面没有配对的「<%」时，EJS 会把它吞掉（不输出）——照做。
//   【有意的设计】一直到结尾都没有配对「%>」的「<%」：EJS 会整段报错，我们当它是普通文字原样留着（它多半就是正文里的字，不是模板；
//   而且它后面没有任何结束标签，也就不存在「算到一半的代码」）。除此之外，输出里不会留下任何标签里的代码。
//   代码里的字符串 / 注释写了「%>」（`<% const s = '%>' %>`）：EJS 在那个「%>」处就把标签切断了，这块必然坏掉；
//   我们把坏块后面、到下一个落单的「%>」为止的文字一起丢掉（那其实是这块代码的后半截），不让源码残片漏出去。
//
// ───────────────────────────── 「块」：没算成时去掉的单位 ─────────────────────────────
// 真 EJS 把整段文字编译成一个函数，一处语法错 = 整段算不了（扩展这时把原文原样发给模型，还弹一个报错）。
// 我们不能发原文，所以按「块」处理：从一个标签开始，往后数代码里的括号 { ( [ 和 } ) ]，回到 0 为止算一块
// （<% if (a) { %>……<% } else { %>……<% } %> 连同中间的文字是一块；单独一个 <%= x %> 是一块）。块和块之间的普通文字照原样留着。
// 一段文字里的所有块按顺序在【同一个作用域】里执行（和真 EJS 一个函数体一样，前面块里 const 的变量后面能用）；
// 某一块没算成：这块的输出全部丢掉（包括块里的文字——那多半是「条件成立才出现」的内容），记一条失败，接着算下一块。
// 一段文字里的标签超过 LIMITS.tags 个：整段按「去掉模板」处理（stripTemplate 的结果），记一条失败。
//
// ───────────────────────────── 支持的语法（完整清单） ─────────────────────────────
// 语句：if / else if / else、const / let / var（含简单的对象 / 数组解构，不能嵌套）、表达式语句、{ } 块、
//       for (…; …; …)、for (const x of 数组或字符串)、for (const k in 对象)、while、do…while、break、continue（不带标签）、
//       switch / case / default、function 声明、return（在最外层 = 这段模板到此为止，后面的都不输出）。
// 表达式：数字 / 字符串（' " 和模板字符串 `…${}…`）/ true / false / null / undefined / NaN / Infinity、数组和对象字面量
//       （含 ...展开、[计算键]、简写）、成员访问 . [] 和可选链 ?. ?.[] ?.()、函数调用（含 ...展开）、箭头函数和 function 表达式、
//       ! - + ~ typeof void await（await 什么都不等，原样取值）、++ --、+ - * / % **、比较 == != === !== < > <= >=、
//       位运算 & | ^ << >> >>>、&& || ??、三元 ? :、in（只看自己的键）、赋值 = += -= *= /= %= **= &&= ||= ??= 等、逗号。
// 不支持（遇到 = 这块没算成）：new、this、class、try / catch / throw、正则字面量、delete、instanceof、标签语句、getter / setter、
//       对象里的方法简写、带标签的模板字符串、async 生成器、import、with……以及白名单之外的任何名字和方法。
//
// ───────────────────────────── 名字（完整清单，见 makeTemplateEnv） ─────────────────────────────
// 扩展的函数：getvar、getLocalVar、getGlobalVar、getMessageVar、findVariables、print；
// 扩展的值：variables、userName、charName、assistantName、lastUserMessage、lastUserMessageId、lastCharMessage、lastCharMessageId、
//       lastMessageId、runType（'generate'）、generateType（'normal'）、message_id / swipe_id / is_last / is_user / is_system / name（生成时都是 undefined）、isDryRun（false）；
// JS 内置（白名单）：Math（abs ceil floor round trunc sign min max pow sqrt cbrt random log log2 log10 exp hypot、PI、E）、
//       Number(…)（isInteger isFinite isNaN parseInt parseFloat、MAX_SAFE_INTEGER MIN_SAFE_INTEGER EPSILON）、String(…)、Boolean(…)、
//       parseInt、parseFloat、isNaN、isFinite、Array.isArray、Object.keys / values / entries / assign / fromEntries、JSON.stringify / parse、
//       console.log / info / warn / error / debug（什么都不做）、lodash 的 _ 的一小部分（见 LODASH）；
// 字符串方法：见 STRING_METHODS；数组方法：见 ARRAY_METHODS；数字方法：toFixed、toString、toPrecision；对象：hasOwnProperty。
// 扩展里有、但这一批【不做】的（遇到 = 不认识，块没算成，名字记进失败原因）：见 KNOWN_UNSUPPORTED（setvar 一类写变量的、getwi / getchr / getprp 一类读世界书 / 卡 / 预设并再套模板的……）。

import { readSwipes } from './chatfile.js';
import { lodashKeys } from './macros.js';

// ═════════════════════════════ 上限和错误 ═════════════════════════════

/** 各项上限。测试可以临时改（改完记得改回来）。 */
export const LIMITS = {
    steps: 200000,        // 一段文字里最多执行多少步（每个语句 / 表达式一步、每轮循环一步、内置方法按处理量折算）
    passSteps: 2000000,   // 一次拼装里所有模板加起来最多多少步
    callDepth: 64,        // 模板里的函数最多嵌套调用几层
    parseDepth: 150,      // 语法嵌套最多几层（括号套括号……）
    dataDepth: 200,       // 转字符串 / JSON / 比较 / flat 时数据最多嵌套几层
    string: 1000000,      // 任何一个字符串最多多少字
    array: 100000,        // 任何一个数组最多多少项
    output: 500000,       // 一段文字算出来最多多少字
    tags: 5000,           // 一段文字里最多多少个标签
    regionMs: 50,         // 一块最多算多少毫秒
    textMs: 100,          // 一段文字（一条消息 / 一个条目）最多算多少毫秒
    passMs: 200,          // 一次拼装里所有模板加起来最多算多少毫秒
    writes: 200,          // 一次拼装里最多写几次变量（setvar 一家）
    globalWrites: 50,     // 其中全局变量（影响所有卡）最多几次
    valueBytes: 1000000,  // 写进变量的一个值，JSON 最多多少字
    valueNodes: 100000,   // 一个值（或 patchVariables 一次造出来的东西）最多多少个对象 / 数组节点
    sessionVolume: 4000000, // 一次拼装里记下的写操作的总「体积」（值的大小 + index 要解析的字符串长度），重放 / 落盘的开销跟它走
    replayMs: 50,         // 每造一个 env 重放写操作最多多少毫秒
    flushMs: 100,         // 真发送时落盘最多多少毫秒
    nest: 6,              // getwi / getchr / getprp / evalTemplate 取到的内容再套模板，最多嵌套几层
    nestedCalls: 100,     // 一次拼装里这几个函数最多调几次
};
const CHARS_PER_STEP = 4096;   // 字符串方法：每处理这么多字算一步

/** 不认识的语法 / 名字 / 方法 */
export class TplUnsupported extends Error {
    constructor(message, name) { super(message); this.kind = 'unsupported'; if (name) this.what = name; }
}
/** 算的时候出错（读 undefined 的属性、给 const 赋值、JSON 写错……），相当于 JS 抛了异常 */
export class TplRuntime extends Error {
    constructor(message) { super(message); this.kind = 'error'; }
}
/** 超出上限（含超时） */
export class TplLimit extends Error {
    constructor(message) { super(message); this.kind = 'limit'; }
}

const unsup = (msg, name) => new TplUnsupported(msg, name);
/** 字符串 / 注释 / 模板字符串没有结束：多半是代码里写了「%>」，标签在那里被切断了（见文件头） */
const unterminated = msg => { const e = new TplUnsupported(msg); e.unterminated = true; return e; };
const now = () => performance.now();

// ═════════════════════════════ 词法 ═════════════════════════════

const PUNCS = ['>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
    '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>',
    '{', '}', '(', ')', '[', ']', ';', ',', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^', '!', '~', '?', ':', '=', '.', '@', '#'];
const ID_RE = new RegExp(`[\\p{ID_Start}$_][\\p{ID_Continue}$${String.fromCharCode(0x200c, 0x200d)}]*`, 'uy');
const NUM_RE = /0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const LS = String.fromCharCode(0x2028);   // 行分隔符 / 段分隔符：JS 里也算换行（不直接写进源码，免得编辑器把它当真的换行）
const PS = String.fromCharCode(0x2029);
const LINE_BREAK = ch => ch === '\n' || ch === '\r' || ch === LS || ch === PS;

function readEscape(src, i) {
    const c = src[i];
    switch (c) {
        case 'n': return ['\n', i + 1];
        case 't': return ['\t', i + 1];
        case 'r': return ['\r', i + 1];
        case 'b': return ['\b', i + 1];
        case 'f': return ['\f', i + 1];
        case 'v': return ['\v', i + 1];
        case '0':
            if (/[0-9]/.test(src[i + 1] ?? '')) throw unsup('不支持八进制转义');
            return ['\0', i + 1];
        case 'x': {
            const h = src.slice(i + 1, i + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(h)) throw unsup('\\x 转义写错了');
            return [String.fromCharCode(parseInt(h, 16)), i + 3];
        }
        case 'u': {
            if (src[i + 1] === '{') {
                const e = src.indexOf('}', i + 2);
                const h = e < 0 ? '' : src.slice(i + 2, e);
                if (!/^[0-9a-fA-F]{1,6}$/.test(h) || parseInt(h, 16) > 0x10ffff) throw unsup('\\u{} 转义写错了');
                return [String.fromCodePoint(parseInt(h, 16)), e + 1];
            }
            const h = src.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(h)) throw unsup('\\u 转义写错了');
            return [String.fromCharCode(parseInt(h, 16)), i + 5];
        }
        case '\r': return ['', src[i + 1] === '\n' ? i + 2 : i + 1];   // 续行
        case '\n': case LS: case PS: return ['', i + 1];
        case undefined: throw unterminated('字符串没有结束');
        default:
            if (/[1-9]/.test(c)) throw unsup('不支持八进制转义');
            return [c, i + 1];
    }
}

function readString(src, i, q) {
    let out = '';
    i++;
    while (i < src.length) {
        const c = src[i];
        if (c === q) return [out, i + 1];
        if (c === '\n' || c === '\r') break;
        if (c === '\\') { const [s, j] = readEscape(src, i + 1); out += s; i = j; continue; }
        out += c;
        i++;
    }
    throw unterminated('字符串没有结束');
}

function readTemplate(src, i, pos) {
    const quasis = [];
    const exprs = [];
    let cur = '';
    i++;
    for (;;) {
        const c = src[i];
        if (c === undefined) throw unterminated('模板字符串没有结束');
        if (c === '`') { quasis.push(cur); return { quasis, exprs, end: i + 1 }; }
        if (c === '\\') { const [s, j] = readEscape(src, i + 1); cur += s; i = j; continue; }
        if (c === '$' && src[i + 1] === '{') {
            quasis.push(cur);
            cur = '';
            const r = lexRange(src, i + 2, true, pos);
            exprs.push(r.tokens);
            i = r.end;
            continue;
        }
        if (c === '\r') { cur += '\n'; i += src[i + 1] === '\n' ? 2 : 1; continue; }
        cur += c;
        i++;
    }
}

/**
 * 词法分析。pos：这段代码所在的标签在整段文字里的位置（每个记号都带着它，用来把输出对回出处）。
 * inTpl：在模板字符串的 ${ } 里，遇到没配对的 } 就停。
 */
function lexRange(src, i, inTpl, pos) {
    const tokens = [];
    let nl = false;
    let depth = 0;
    const push = t => { t.nl = nl; t.pos = pos; nl = false; tokens.push(t); };
    while (i < src.length) {
        const ch = src[i];
        if (LINE_BREAK(ch)) { nl = true; i++; continue; }
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === '/' && src[i + 1] === '/') { while (i < src.length && !LINE_BREAK(src[i])) i++; continue; }
        if (ch === '/' && src[i + 1] === '*') {
            const e = src.indexOf('*/', i + 2);
            if (e < 0) throw unterminated('注释 /* 没有结束');
            for (let k = i; k < e; k++) if (LINE_BREAK(src[k])) { nl = true; break; }
            i = e + 2;
            continue;
        }
        if (inTpl && ch === '}' && depth === 0) return { tokens, end: i + 1 };
        if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
            NUM_RE.lastIndex = i;
            const m = NUM_RE.exec(src);
            i += m[0].length;
            if (i < src.length && /[\p{ID_Continue}$]/u.test(src[i])) throw unsup(`看不懂的数字：${m[0]}${src[i]}`);
            push({ t: 'num', v: Number(m[0]) });
            continue;
        }
        if (ch === '"' || ch === "'") { const [s, e] = readString(src, i, ch); push({ t: 'str', v: s }); i = e; continue; }
        if (ch === '`') { const r = readTemplate(src, i, pos); push({ t: 'tpl', quasis: r.quasis, exprs: r.exprs }); i = r.end; continue; }
        ID_RE.lastIndex = i;
        const idm = ID_RE.exec(src);
        if (idm) { push({ t: 'name', v: idm[0] }); i += idm[0].length; continue; }
        let p = null;
        for (const c of PUNCS) if (src.startsWith(c, i)) { p = c; break; }
        if (p === '?.' && /[0-9]/.test(src[i + 2] ?? '')) p = '?';
        if (!p) throw unsup(`看不懂的字符「${ch}」`);
        if (inTpl) { if (p === '{') depth++; else if (p === '}') depth--; }
        push({ t: 'p', v: p });
        i += p.length;
    }
    if (inTpl) throw unterminated('模板字符串里的 ${ 没有结束');
    return { tokens, end: i };
}

export function lex(src, pos = 0) {
    return lexRange(String(src), 0, false, pos).tokens;
}

// ═════════════════════════════ 语法分析 ═════════════════════════════

const EOF = Object.freeze({ t: 'eof', nl: true });
const RESERVED = new Set(['this', 'new', 'class', 'try', 'catch', 'finally', 'throw', 'import', 'export', 'with', 'debugger',
    'delete', 'super', 'yield', 'extends', 'enum', 'instanceof', 'case', 'default', 'else', 'in', 'of', 'let', 'const', 'var',
    'function', 'return', 'if', 'for', 'while', 'do', 'break', 'continue', 'switch', 'typeof', 'void', 'await', 'true', 'false', 'null']);
const STMT_UNSUPPORTED = new Set(['try', 'catch', 'finally', 'throw', 'class', 'import', 'export', 'with', 'debugger', 'yield', 'extends', 'enum']);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=']);
const BIN_PREC = {
    '??': 1, '||': 2, '&&': 3, '|': 4, '^': 5, '&': 6,
    '==': 7, '!=': 7, '===': 7, '!==': 7,
    '<': 8, '>': 8, '<=': 8, '>=': 8, in: 8, instanceof: 8,
    '<<': 9, '>>': 9, '>>>': 9, '+': 10, '-': 10, '*': 11, '/': 11, '%': 11, '**': 12,
};

const desc = t => (t.t === 'eof' ? '结尾' : t.t === 'text' || t.t === 'out' ? '下一个标签' : t.t === 'str' ? `"${t.v}"` : t.t === 'tpl' ? '模板字符串' : String(t.v));

class Parser {
    constructor(tokens, depth = 0) { this.toks = tokens; this.i = 0; this.depth = depth; }
    peek(k = 0) { return this.toks[this.i + k] ?? EOF; }
    next() { return this.toks[this.i++] ?? EOF; }
    isP(v, k = 0) { const t = this.peek(k); return t.t === 'p' && t.v === v; }
    isName(v, k = 0) { const t = this.peek(k); return t.t === 'name' && t.v === v; }
    eatP(v) { if (this.isP(v)) { this.i++; return true; } return false; }
    expectP(v) { if (!this.eatP(v)) throw unsup(`这里应该是「${v}」，却是「${desc(this.peek())}」`); }
    atEnd() { return this.peek().t === 'eof'; }
    enter() { if (++this.depth > LIMITS.parseDepth) throw new TplLimit('写法嵌套太深'); }
    leave() { this.depth--; }

    parseProgram() {
        const body = [];
        while (!this.atEnd()) body.push(this.parseStatement());
        return body;
    }

    stmtEnds() {
        const t = this.peek();
        return t.t === 'eof' || t.nl || t.t === 'text' || t.t === 'out' || (t.t === 'p' && (t.v === ';' || t.v === '}'));
    }
    semi() {
        if (this.eatP(';') || this.stmtEnds()) return;
        throw unsup(`这里看不懂：「${desc(this.peek())}」`);
    }

    parseStatement() {
        this.enter();
        try {
            const t = this.peek();
            const node = this.statementInner(t);
            if (node.pos === undefined) node.pos = t.pos;
            return node;
        } finally { this.leave(); }
    }

    statementInner(t) {
        if (t.t === 'text' || t.t === 'out') { this.i++; return t.node; }
        if (t.t === 'p' && t.v === ';') { this.i++; return { type: 'Empty' }; }
        if (t.t === 'p' && t.v === '{') return this.parseBlock();
        if (t.t === 'name') {
            switch (t.v) {
                case 'if': return this.parseIf();
                case 'for': return this.parseFor();
                case 'while': {
                    this.i++;
                    this.expectP('(');
                    const test = this.parseExpression();
                    this.expectP(')');
                    return { type: 'While', test, body: this.parseStatement() };
                }
                case 'do': {
                    this.i++;
                    const body = this.parseStatement();
                    if (!this.isName('while')) throw unsup('do 后面没有 while');
                    this.i++;
                    this.expectP('(');
                    const test = this.parseExpression();
                    this.expectP(')');
                    this.eatP(';');
                    return { type: 'DoWhile', body, test };
                }
                case 'break': case 'continue': {
                    this.i++;
                    const n = this.peek();
                    if (n.t === 'name' && !n.nl) throw unsup('不支持带标签的 break / continue');
                    this.semi();
                    return { type: t.v === 'break' ? 'Break' : 'Continue' };
                }
                case 'return': {
                    this.i++;
                    const arg = this.stmtEnds() ? null : this.parseExpression();
                    this.semi();
                    return { type: 'Return', arg };
                }
                case 'const': case 'var': {
                    const d = this.parseVarDecl();
                    this.semi();
                    return d;
                }
                case 'let': {
                    const n = this.peek(1);
                    if (n.t === 'name' || (n.t === 'p' && (n.v === '[' || n.v === '{'))) {
                        const d = this.parseVarDecl();
                        this.semi();
                        return d;
                    }
                    break;
                }
                case 'function': return this.parseFunction(true);
                case 'async':
                    if (this.isName('function', 1)) { this.i++; return this.parseFunction(true); }
                    break;
                case 'switch': return this.parseSwitch();
                default: break;
            }
            if (STMT_UNSUPPORTED.has(t.v)) throw unsup(`不支持「${t.v}」`, t.v);
            if (this.isP(':', 1)) throw unsup('不支持带标签的语句');
        }
        const expr = this.parseExpression();
        this.semi();
        return { type: 'Expr', expr };
    }

    parseBlock() {
        this.expectP('{');
        const body = [];
        while (!this.isP('}')) {
            if (this.atEnd()) throw unsup('少了「}」');
            body.push(this.parseStatement());
        }
        this.i++;
        return { type: 'Block', body };
    }

    parseIf() {
        this.i++;
        this.expectP('(');
        const test = this.parseExpression();
        this.expectP(')');
        const cons = this.parseStatement();
        let alt = null;
        if (this.isName('else')) { this.i++; alt = this.parseStatement(); }
        return { type: 'If', test, cons, alt };
    }

    parseFor() {
        this.i++;
        if (this.isName('await')) throw unsup('不支持 for await');
        this.expectP('(');
        let init = null;
        const t = this.peek();
        if (t.t === 'name' && (t.v === 'const' || t.v === 'var' || (t.v === 'let' && (this.peek(1).t === 'name' || this.isP('[', 1) || this.isP('{', 1))))) {
            this.i++;
            const kind = t.v;
            const target = this.parseBindingTarget();
            if (this.isName('of') || this.isName('in')) {
                const isOf = this.next().v === 'of';
                const right = isOf ? this.parseAssign() : this.parseExpression();
                this.expectP(')');
                return { type: isOf ? 'ForOf' : 'ForIn', kind, target, right, body: this.parseStatement() };
            }
            const decls = [{ target, init: this.eatP('=') ? this.parseAssign() : null }];
            while (this.eatP(',')) {
                const tg = this.parseBindingTarget();
                decls.push({ target: tg, init: this.eatP('=') ? this.parseAssign() : null });
            }
            init = { type: 'Var', kind, decls };
        } else if (!this.isP(';')) {
            if (t.t === 'name' && (this.isName('of', 1) || this.isName('in', 1)) && !RESERVED.has(t.v)) {
                this.i++;
                const isOf = this.next().v === 'of';
                const right = isOf ? this.parseAssign() : this.parseExpression();
                this.expectP(')');
                return { type: isOf ? 'ForOf' : 'ForIn', kind: null, target: { type: 'Ident', name: t.v }, right, body: this.parseStatement() };
            }
            init = { type: 'Expr', expr: this.parseExpression() };
        }
        this.expectP(';');
        const test = this.isP(';') ? null : this.parseExpression();
        this.expectP(';');
        const update = this.isP(')') ? null : this.parseExpression();
        this.expectP(')');
        return { type: 'For', init, test, update, body: this.parseStatement() };
    }

    parseVarDecl() {
        const kind = this.next().v;
        const decls = [];
        do {
            const target = this.parseBindingTarget();
            const init = this.eatP('=') ? this.parseAssign() : null;
            if (kind === 'const' && !init) throw unsup('const 声明没有初值');
            decls.push({ target, init });
        } while (this.eatP(','));
        return { type: 'Var', kind, decls };
    }

    bindingName() {
        const t = this.next();
        if (t.t !== 'name' || RESERVED.has(t.v)) throw unsup(`这里应该是一个名字，却是「${desc(t)}」`);
        return t.v;
    }

    parseBindingTarget() {
        if (this.eatP('{')) {
            const props = [];
            while (!this.isP('}')) {
                if (this.isP('...')) throw unsup('不支持解构里的 ...');
                const k = this.next();
                let key = null;
                let computed = null;
                if (k.t === 'name') key = k.v;
                else if (k.t === 'str') key = k.v;
                else if (k.t === 'num') key = String(k.v);
                else if (k.t === 'p' && k.v === '[') { computed = this.parseAssign(); this.expectP(']'); } else throw unsup('解构的写法看不懂');
                let name;
                if (this.eatP(':')) {
                    if (this.isP('{') || this.isP('[')) throw unsup('不支持嵌套解构');
                    name = this.bindingName();
                } else {
                    if (k.t !== 'name' || RESERVED.has(k.v)) throw unsup('解构的写法看不懂');
                    name = k.v;
                }
                const def = this.eatP('=') ? this.parseAssign() : null;
                props.push({ key, computed, name, def });
                if (!this.isP('}')) this.expectP(',');
            }
            this.i++;
            return { type: 'ObjPattern', props };
        }
        if (this.eatP('[')) {
            const elems = [];
            while (!this.isP(']')) {
                if (this.isP(',')) { this.i++; elems.push(null); continue; }
                if (this.eatP('...')) { elems.push({ rest: true, name: this.bindingName() }); break; }
                if (this.isP('{') || this.isP('[')) throw unsup('不支持嵌套解构');
                const name = this.bindingName();
                const def = this.eatP('=') ? this.parseAssign() : null;
                elems.push({ name, def });
                if (!this.isP(']')) this.expectP(',');
            }
            this.expectP(']');
            return { type: 'ArrPattern', elems };
        }
        return { type: 'Ident', name: this.bindingName() };
    }

    parseFunction(isDecl) {
        this.i++;   // function
        if (this.isP('*')) throw unsup('不支持生成器函数');
        let name = null;
        if (this.peek().t === 'name') name = this.bindingName();
        if (isDecl && !name) throw unsup('function 声明没有名字');
        const params = this.parseParams();
        const body = this.parseBlock();
        return { type: isDecl ? 'FuncDecl' : 'Func', name, params, body, exprBody: false };
    }

    parseParams() {
        this.expectP('(');
        const params = [];
        while (!this.isP(')')) {
            if (this.eatP('...')) { params.push({ name: this.bindingName(), rest: true, def: null }); break; }
            if (this.isP('{') || this.isP('[')) throw unsup('不支持参数解构');
            const name = this.bindingName();
            const def = this.eatP('=') ? this.parseAssign() : null;
            params.push({ name, rest: false, def });
            if (!this.isP(')')) this.expectP(',');
        }
        this.expectP(')');
        return params;
    }

    parseSwitch() {
        this.i++;
        this.expectP('(');
        const disc = this.parseExpression();
        this.expectP(')');
        this.expectP('{');
        const cases = [];
        while (!this.isP('}')) {
            let test = null;
            if (this.isName('case')) { this.i++; test = this.parseExpression(); } else if (this.isName('default')) this.i++;
            else throw unsup('switch 里看不懂的写法');
            this.expectP(':');
            const body = [];
            while (!this.isName('case') && !this.isName('default') && !this.isP('}')) {
                if (this.atEnd()) throw unsup('switch 少了「}」');
                body.push(this.parseStatement());
            }
            cases.push({ test, body });
        }
        this.i++;
        return { type: 'Switch', disc, cases };
    }

    // ── 表达式 ──

    parseExpression() {
        const first = this.parseAssign();
        if (!this.isP(',')) return first;
        const exprs = [first];
        while (this.eatP(',')) exprs.push(this.parseAssign());
        return { type: 'Seq', exprs };
    }

    /** 从 k 开始是不是箭头函数的开头：x => …  或  ( … ) => … */
    arrowAt(k) {
        const t = this.peek(k);
        if (t.t === 'name' && !RESERVED.has(t.v)) return this.isP('=>', k + 1);
        if (!this.isP('(', k)) return false;
        let depth = 0;
        // 参数表不会有几千个记号：往后最多看 2000 个（不然一长串左括号会让每一层都扫到底）
        for (let j = this.i + k; j < this.toks.length && j < this.i + k + 2000; j++) {
            const u = this.toks[j];
            if (u.t !== 'p') { if (u.t === 'text' || u.t === 'out') return false; continue; }
            if (u.v === '(' || u.v === '[' || u.v === '{') depth++;
            else if (u.v === ')' || u.v === ']' || u.v === '}') {
                depth--;
                if (depth === 0) { const n = this.toks[j + 1]; return !!n && n.t === 'p' && n.v === '=>'; }
            }
        }
        return false;
    }

    parseArrow() {
        let params;
        if (this.peek().t === 'name') params = [{ name: this.bindingName(), rest: false, def: null }];
        else params = this.parseParams();
        this.expectP('=>');
        if (this.isP('{')) return { type: 'Func', arrow: true, params, body: this.parseBlock(), exprBody: false };
        return { type: 'Func', arrow: true, params, body: this.parseAssign(), exprBody: true };
    }

    parseAssign() {
        this.enter();
        try {
            if (this.arrowAt(0)) return this.parseArrow();
            if (this.isName('async') && this.arrowAt(1)) { this.i++; return this.parseArrow(); }
            const left = this.parseConditional();
            const t = this.peek();
            if (t.t === 'p' && ASSIGN_OPS.has(t.v)) {
                checkTarget(left);
                this.i++;
                return { type: 'Assign', op: t.v, target: left, value: this.parseAssign() };
            }
            return left;
        } finally { this.leave(); }
    }

    parseConditional() {
        const test = this.parseBinary(1);
        if (!this.eatP('?')) return test;
        const cons = this.parseAssign();
        this.expectP(':');
        const alt = this.parseAssign();
        return { type: 'Cond', test, cons, alt };
    }

    parseBinary(minPrec) {
        let left = this.parseUnary();
        for (;;) {
            const t = this.peek();
            let op = null;
            if (t.t === 'p' && BIN_PREC[t.v] !== undefined) op = t.v;
            else if (t.t === 'name' && (t.v === 'in' || t.v === 'instanceof')) op = t.v;
            if (!op) break;
            const prec = BIN_PREC[op];
            if (prec < minPrec) break;
            if (op === 'instanceof') throw unsup('不支持 instanceof');
            this.i++;
            const right = this.parseBinary(op === '**' ? prec : prec + 1);
            left = op === '&&' || op === '||' || op === '??' ? { type: 'Logic', op, left, right } : { type: 'Bin', op, left, right };
        }
        return left;
    }

    parseUnary() {
        this.enter();
        try {
            const t = this.peek();
            if (t.t === 'p' && (t.v === '!' || t.v === '-' || t.v === '+' || t.v === '~')) { this.i++; return { type: 'Unary', op: t.v, arg: this.parseUnary() }; }
            if (t.t === 'p' && (t.v === '++' || t.v === '--')) {
                this.i++;
                const arg = this.parseUnary();
                checkTarget(arg);
                return { type: 'Update', op: t.v, prefix: true, arg };
            }
            if (t.t === 'name') {
                if (t.v === 'typeof' || t.v === 'void') { this.i++; return { type: 'Unary', op: t.v, arg: this.parseUnary() }; }
                if (t.v === 'await') { this.i++; return { type: 'Await', arg: this.parseUnary() }; }
                if (t.v === 'delete') throw unsup('不支持 delete', 'delete');
            }
            const e = this.parseCallMember();
            const p = this.peek();
            if (p.t === 'p' && (p.v === '++' || p.v === '--') && !p.nl) {
                checkTarget(e);
                this.i++;
                return { type: 'Update', op: p.v, prefix: false, arg: e };
            }
            return e;
        } finally { this.leave(); }
    }

    parseArgs() {
        this.expectP('(');
        const args = [];
        while (!this.isP(')')) {
            if (this.eatP('...')) args.push({ type: 'Spread', arg: this.parseAssign() });
            else args.push(this.parseAssign());
            if (!this.isP(')')) this.expectP(',');
        }
        this.i++;
        return args;
    }

    memberName() {
        const n = this.next();
        if (n.t !== 'name') throw unsup(`「.」后面应该是名字，却是「${desc(n)}」`);
        return n.v;
    }

    parseCallMember() {
        let e = this.parsePrimary();
        for (;;) {
            const t = this.peek();
            if (t.t === 'tpl') throw unsup('不支持带标签的模板字符串');
            if (t.t !== 'p') break;
            if (t.v === '.') { this.i++; e = { type: 'Member', obj: e, name: this.memberName(), computed: false, optional: false }; continue; }
            if (t.v === '?.') {
                this.i++;
                if (this.isP('(')) e = { type: 'Call', callee: e, args: this.parseArgs(), optional: true };
                else if (this.eatP('[')) { const prop = this.parseExpression(); this.expectP(']'); e = { type: 'Member', obj: e, prop, computed: true, optional: true }; } else e = { type: 'Member', obj: e, name: this.memberName(), computed: false, optional: true };
                continue;
            }
            if (t.v === '[') { this.i++; const prop = this.parseExpression(); this.expectP(']'); e = { type: 'Member', obj: e, prop, computed: true, optional: false }; continue; }
            if (t.v === '(') { e = { type: 'Call', callee: e, args: this.parseArgs(), optional: false }; continue; }
            break;
        }
        return e;
    }

    parseSub(tokens) {
        const p = new Parser(tokens, this.depth);
        if (p.atEnd()) throw unsup('模板字符串里有空的 ${}');
        const e = p.parseExpression();
        if (!p.atEnd()) throw unsup(`模板字符串的 \${} 里看不懂：「${desc(p.peek())}」`);
        return e;
    }

    parsePrimary() {
        const t = this.next();
        switch (t.t) {
            case 'num': case 'str': return { type: 'Lit', value: t.v };
            case 'tpl': return { type: 'Tpl', quasis: t.quasis, exprs: t.exprs.map(x => this.parseSub(x)) };
            case 'name':
                switch (t.v) {
                    case 'true': return { type: 'Lit', value: true };
                    case 'false': return { type: 'Lit', value: false };
                    case 'null': return { type: 'Lit', value: null };
                    case 'function': this.i--; return this.parseFunction(false);
                    case 'async':
                        if (this.isName('function')) return this.parseFunction(false);
                        break;
                    default: break;
                }
                if (RESERVED.has(t.v)) throw unsup(`不支持「${t.v}」`, t.v);
                return { type: 'Ident', name: t.v };
            case 'p':
                if (t.v === '(') {
                    const e = this.parseExpression();
                    this.expectP(')');
                    return e.type === 'Member' || e.type === 'Call' ? { ...e, paren: true } : e;
                }
                if (t.v === '[') return this.parseArray();
                if (t.v === '{') return this.parseObject();
                if (t.v === '/') throw unsup('不支持正则表达式');
                throw unsup(`这里看不懂：「${t.v}」`);
            case 'text': case 'out': throw unsup('一个表达式跨过了标签（写法看不懂）');
            default: throw unsup('写到一半就结束了');
        }
    }

    parseArray() {
        const elems = [];
        while (!this.isP(']')) {
            if (this.isP(',')) throw unsup('不支持数组里的空位');
            if (this.eatP('...')) elems.push({ type: 'Spread', arg: this.parseAssign() });
            else elems.push(this.parseAssign());
            if (!this.isP(']')) this.expectP(',');
        }
        this.i++;
        return { type: 'Arr', elems };
    }

    parseObject() {
        const props = [];
        while (!this.isP('}')) {
            if (this.eatP('...')) props.push({ spread: this.parseAssign() });
            else {
                const k = this.next();
                let key;
                let computed = null;
                if (k.t === 'name' || k.t === 'str') key = k.v;
                else if (k.t === 'num') key = String(k.v);
                else if (k.t === 'p' && k.v === '[') { computed = this.parseAssign(); this.expectP(']'); } else throw unsup('对象的写法看不懂');
                if (k.t === 'name' && (k.v === 'get' || k.v === 'set' || k.v === 'async') && !this.isP(':') && !this.isP(',') && !this.isP('}') && !this.isP('(')) {
                    throw unsup('不支持 getter / setter');
                }
                if (this.isP('(')) throw unsup('不支持对象里的方法简写');
                let value;
                if (this.eatP(':')) value = this.parseAssign();
                else if (k.t === 'name' && !RESERVED.has(k.v)) value = { type: 'Ident', name: k.v };
                else throw unsup('对象的写法看不懂');
                if (key !== undefined) checkKey(key);
                props.push({ key, computed, value });
            }
            if (!this.isP('}')) this.expectP(',');
        }
        this.i++;
        return { type: 'Obj', props };
    }
}

function checkTarget(e) {
    if (e.type === 'Ident') { if (RESERVED.has(e.name)) throw unsup('不能给它赋值'); return; }
    if (e.type === 'Member' && !e.optional && !e.paren) return;
    throw unsup('只能给变量或属性赋值');
}

// ═════════════════════════════ 值和属性 ═════════════════════════════

const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
// 不许写进对象的键：对象原型上的名字（toString、valueOf、hasOwnProperty……）和 toJSON——它们会被浏览器「隐式调用」
const BAD_KEYS = new Set([...UNSAFE, ...Object.getOwnPropertyNames(Object.prototype), 'toJSON']);
const INDEX_RE = /^(?:0|[1-9]\d*)$/;

function checkKey(key) {
    if (BAD_KEYS.has(key)) throw unsup(`不允许用「${key}」当键`);
}

/** 模板里写的函数（箭头函数、function）。不是真正的 JS 函数，浏览器拿到也调用不了 */
class TplFn {
    constructor(node, closure) { this.node = node; this.closure = closure; }
}
/** 白名单里的内置函数（getvar、Math.floor……）。impl(args, interp) */
class NativeFn {
    constructor(name, impl, members = null) { this.name = name; this.impl = impl; this.members = members; }
}
/** 方法和它的对象绑在一起（"abc".includes）。impl(self, args, interp) */
class BoundMethod {
    constructor(name, impl, self) { this.name = name; this.impl = impl; this.self = self; }
}
/** 内置的「名字空间」（Math、JSON、Object、_、console） */
class Namespace {
    constructor(name, members) { this.name = name; this.members = members; }
}

const isCallable = v => v instanceof TplFn || v instanceof NativeFn || v instanceof BoundMethod;
const isPlainObj = v => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
};
/** 「数据」：普通对象和数组（解释器自己的函数 / 名字空间对象都不是） */
const isData = v => Array.isArray(v) || isPlainObj(v);
const isPrimitive = v => v === null || (typeof v !== 'object' && typeof v !== 'function');
const typeOf = v => (isCallable(v) ? 'function' : v instanceof Namespace ? 'object' : typeof v);

function checkStr(s) {
    if (typeof s === 'string' && s.length > LIMITS.string) throw new TplLimit(`字符串太长（超过 ${LIMITS.string} 字）`);
    return s;
}
function checkLen(n) {
    if (n > LIMITS.array) throw new TplLimit(`数组太长（超过 ${LIMITS.array} 项）`);
}
function checkArr(a) { checkLen(a.length); return a; }

/** 对象 / 数组自己的数据属性（不是 getter）。structuredClone / JSON 出来的数据都是数据属性，这里是保险 */
function dataProp(obj, key) {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    if (d.get || d.set) throw unsup(`「${key}」是 getter，不支持`);
    return d.value;
}

/**
 * 任意值 → 字符串，同 JS 的 ToString（数组 → 各项逗号连起来、对象 → [object Object]），但【自己做】：
 * 按元素计步、有嵌套深度上限、超长即停；数组套了自己时那一项是空串（同 JS）。我们自己的对象不交给浏览器去转。
 */
function toStr(v, I, depth = 0, seen = null) {
    if (typeof v === 'string') return v;
    if (v === undefined) return 'undefined';
    if (v === null) return 'null';
    if (typeof v !== 'object') return String(v);
    if (isCallable(v)) return '[function]';
    if (!Array.isArray(v)) return '[object Object]';
    if (depth > LIMITS.dataDepth) throw new TplLimit('数据嵌套太深');
    seen ??= new Set();
    if (seen.has(v)) return '';
    seen.add(v);
    let out = '';
    for (let k = 0; k < v.length; k++) {
        I.step();
        if (k) out += ',';
        const e = v[k];
        if (e !== null && e !== undefined) out = checkStr(out + toStr(e, I, depth + 1, seen));
    }
    seen.delete(v);
    return out;
}

/** 运算前换成原始值：数组、对象、我们自己的对象一律先自己转成字符串（不让浏览器去调 join / toString） */
const prim = (v, I) => (isPrimitive(v) ? v : toStr(v, I));
const toKey = (v, I) => (typeof v === 'string' ? v : toStr(v, I));

function iterItems(v, I) {
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') {
        checkLen(v.length);
        I.charge(v.length);
        return Array.from(v);
    }
    throw new TplRuntime(`${v === null ? 'null' : typeOf(v)} 不能遍历`);
}

function dataKeys(v, I) {
    if (typeof v === 'string') { checkLen(v.length); I.charge(v.length); return Object.keys(v); }
    if (isData(v)) { const ks = Object.keys(v); I.charge(ks.length * 8); return ks; }
    return [];
}

/** JSON.stringify，自己做（计步、深度上限、循环引用报错；我们自己的对象当 undefined） */
function jsonStr(v, I, gap, indent, depth, seen) {
    if (v === null) return 'null';
    if (typeof v === 'string') { I.charge(v.length); return JSON.stringify(v); }
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
    if (typeof v === 'boolean') return String(v);
    if (!isData(v)) return undefined;
    if (depth > LIMITS.dataDepth) throw new TplLimit('数据嵌套太深');
    if (seen.has(v)) throw new TplRuntime('JSON.stringify：数据里有循环引用');
    seen.add(v);
    const inner = indent + gap;
    const parts = [];
    let len = 0;
    if (Array.isArray(v)) {
        for (let k = 0; k < v.length; k++) {
            I.step();
            const s = jsonStr(v[k], I, gap, inner, depth + 1, seen) ?? 'null';
            len += s.length + inner.length + 2;
            if (len > LIMITS.string) throw new TplLimit('JSON 太长');
            parts.push(s);
        }
    } else {
        for (const k of dataKeys(v, I)) {
            I.step();
            const s = jsonStr(dataProp(v, k), I, gap, inner, depth + 1, seen);
            if (s === undefined) continue;
            const item = `${JSON.stringify(k)}:${gap ? ' ' : ''}${s}`;
            len += item.length + inner.length + 2;
            if (len > LIMITS.string) throw new TplLimit('JSON 太长');
            parts.push(item);
        }
    }
    seen.delete(v);
    const [open, close] = Array.isArray(v) ? ['[', ']'] : ['{', '}'];
    if (!parts.length) return open + close;
    if (!gap) return checkStr(open + parts.join(',') + close);
    return checkStr(`${open}\n${inner}${parts.join(`,\n${inner}`)}\n${indent}${close}`);
}

/** _.isEqual，自己做（计步、深度上限；我们自己的对象按是不是同一个比） */
function eqData(a, b, I, depth = 0) {
    I.step();
    if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
    if (!isData(a) || !isData(b)) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (depth > LIMITS.dataDepth) throw new TplLimit('数据嵌套太深');
    if (Array.isArray(a)) {
        if (a.length !== b.length) return false;
        for (let k = 0; k < a.length; k++) if (!eqData(a[k], b[k], I, depth + 1)) return false;
        return true;
    }
    const ka = dataKeys(a, I);
    const kb = dataKeys(b, I);
    if (ka.length !== kb.length) return false;
    for (const k of ka) if (!Object.hasOwn(b, k) || !eqData(dataProp(a, k), dataProp(b, k), I, depth + 1)) return false;
    return true;
}

/** flat，自己做 */
function flatData(arr, d, I, out) {
    for (let k = 0; k < arr.length; k++) {
        I.step();
        const e = arr[k];
        if (Array.isArray(e) && d > 0) flatData(e, d - 1, I, out);
        else { out.push(e); if (out.length > LIMITS.array) checkArr(out); }
    }
    return out;
}

/**
 * 按 lodash 路径取值，【只走数据】：每一步的当前值必须是普通对象 / 数组（自己的键）或字符串（length、下标），
 * 碰到解释器自己的对象（函数、名字空间）、危险键、getter 一律当没有（undefined）。_.get / _.has / getvar 都用它。
 * @returns {{found: boolean, value: any}}
 */
const PATH_MAX = 1000;
function dataWalk(obj, path, I) {
    let keys;
    if (Array.isArray(path) && path.length > PATH_MAX) return { found: false, value: undefined };
    if (Array.isArray(path)) keys = path.map(x => toKey(prim(x, I), I));
    else {
        const p = toKey(prim(path, I), I);
        // lodash 判断「是不是多段路径」的那条正则遇到大量 [" 会回溯成平方级：真实路径没有这么长，超过 PATH_MAX 字一律当取不到
        if (p.length > PATH_MAX) return { found: false, value: undefined };
        keys = lodashKeys(obj, p);
    }
    if (!keys.length) return { found: false, value: undefined };
    let cur = obj;
    for (const k of keys) {
        if (typeof cur === 'string') {
            if (k === 'length') { cur = cur.length; continue; }
            if (INDEX_RE.test(k) && Number(k) < cur.length) { cur = cur[k]; continue; }
            return { found: false, value: undefined };
        }
        if (!isData(cur) || UNSAFE.has(k) || !Object.hasOwn(cur, k)) return { found: false, value: undefined };
        const d = Object.getOwnPropertyDescriptor(cur, k);
        if (d.get || d.set) return { found: false, value: undefined };
        cur = d.value;
    }
    return { found: true, value: cur };
}

// ── 白名单方法（都按处理量计步；参数先自己转成原始值，不让浏览器去转我们的对象） ──

const strArgs = (args, I) => args.map(x => prim(x, I));
const strCost = (s, args) => s.length + args.reduce((n, x) => n + (typeof x === 'string' ? x.length : 0), 0);
/** 字符串的原生方法：参数转成原始值、按长度计步、结果过长度检查 */
const strMethod = name => (s, args, I) => {
    const a = strArgs(args, I);
    I.charge(strCost(s, a));
    const r = String.prototype[name].apply(s, a);
    return typeof r === 'string' ? checkStr(r) : r;
};

function stringReplace(all) {
    return (s, args, I) => {
        const pat = toKey(prim(args[0], I), I);
        const rep = isCallable(args[1]) ? args[1] : toKey(prim(args[1], I), I);
        I.charge(s.length + pat.length);
        let out = '';
        let last = 0;
        let from = 0;
        for (;;) {
            let k;
            if (pat === '') { k = from; if (k > s.length) break; } else { k = s.indexOf(pat, from); if (k < 0) break; }
            I.step();
            out += s.slice(last, k);
            if (isCallable(rep)) out += toStr(I.call(rep, undefined, [pat, k, s]), I);
            else {
                // 替换串里的 $$ $& $` $'（同 JS）；别的 $ 原样
                I.charge(rep.length);
                out += rep.replace(/\$([$&`'])/g, (_, c) => (c === '$' ? '$' : c === '&' ? pat : c === '`' ? s.slice(0, k) : s.slice(k + pat.length)));
            }
            checkStr(out);
            last = k + pat.length;
            from = pat === '' ? k + 1 : last;
            if (!all) break;
        }
        return checkStr(out + s.slice(last));
    };
}

const STRING_METHODS = new Map([
    ...['charAt', 'charCodeAt', 'codePointAt', 'at', 'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'slice', 'substring', 'substr',
        'toUpperCase', 'toLowerCase', 'trim', 'trimStart', 'trimEnd', 'localeCompare', 'normalize', 'toString', 'valueOf']
        .map(n => [n, strMethod(n)]),
    ['split', (s, args, I) => {
        const sep = args[0] === undefined ? undefined : prim(args[0], I);
        if (sep !== undefined && typeof sep !== 'string') throw unsup('split 只支持用字符串切');
        const lim = args[1] === undefined ? LIMITS.array + 1 : Math.min(Number(prim(args[1], I)) >>> 0, LIMITS.array + 1);
        I.charge(s.length);
        return checkArr(s.split(sep, lim));
    }],
    ['concat', (s, args, I) => {
        const a = args.map(x => toStr(x, I));
        if (strCost(s, a) > LIMITS.string) throw new TplLimit('concat 出来的字符串太长');
        I.charge(strCost(s, a));
        return s.concat(...a);
    }],
    ['repeat', (s, args, I) => {
        const n = Math.floor(Number(prim(args[0], I)) || 0);
        if (n < 0 || !Number.isFinite(n)) throw new TplRuntime('repeat 的次数不对');
        if (s.length * n > LIMITS.string) throw new TplLimit('repeat 出来的字符串太长');
        I.charge(s.length * n);
        return s.repeat(n);
    }],
    ...['padStart', 'padEnd'].map(n => [n, (s, args, I) => {
        const a = strArgs(args, I);
        const target = Number(a[0]);
        if (target > LIMITS.string) throw new TplLimit(`${n} 太长`);
        I.charge(Math.max(s.length, target || 0));
        return String.prototype[n].apply(s, a);
    }]),
    ['replace', stringReplace(false)],
    ['replaceAll', stringReplace(true)],
]);

function arrayLoop(kind) {
    return (arr, args, I) => {
        const cb = args[0];
        if (!isCallable(cb)) throw new TplRuntime(`${kind} 需要一个函数`);
        const out = [];
        const len = arr.length;
        const fromEnd = kind === 'findLast' || kind === 'findLastIndex';
        for (let n = 0; n < len; n++) {
            const k = fromEnd ? len - 1 - n : n;
            I.step();
            const r = I.call(cb, undefined, [arr[k], k, arr]);
            switch (kind) {
                case 'map': out.push(r); break;
                case 'filter': if (r) out.push(arr[k]); break;
                case 'find': case 'findLast': if (r) return arr[k]; break;
                case 'findIndex': case 'findLastIndex': if (r) return k; break;
                case 'some': if (r) return true; break;
                case 'every': if (!r) return false; break;
                default: break;   // forEach
            }
        }
        switch (kind) {
            case 'map': case 'filter': return out;
            case 'find': case 'findLast': return undefined;
            case 'findIndex': case 'findLastIndex': return -1;
            case 'some': return false;
            case 'every': return true;
            default: return undefined;
        }
    };
}

function arrayJoin(arr, args, I) {
    const sep = args[0] === undefined ? ',' : toKey(prim(args[0], I), I);
    const seen = new Set([arr]);
    let out = '';
    for (let k = 0; k < arr.length; k++) {
        I.step();
        if (k) out += sep;
        const v = arr[k];
        if (v !== null && v !== undefined) out = checkStr(out + toStr(v, I, 1, seen));
        else checkStr(out);
    }
    return out;
}

function arrayReduce(fromRight) {
    return (arr, args, I) => {
        const cb = args[0];
        if (!isCallable(cb)) throw new TplRuntime('reduce 需要一个函数');
        const idx = n => (fromRight ? arr.length - 1 - n : n);
        let n = 0;
        let acc;
        if (args.length >= 2) acc = args[1];
        else {
            if (!arr.length) throw new TplRuntime('reduce：空数组又没给初值');
            acc = arr[idx(0)];
            n = 1;
        }
        for (; n < arr.length; n++) { I.step(); acc = I.call(cb, undefined, [acc, arr[idx(n)], idx(n), arr]); }
        return acc;
    };
}

/** 数组的原生方法：都只是挪引用、按 === / SameValueZero 比，不会去转字符串；按长度计步 */
const arrMethod = name => (a, args, I) => { I.charge(a.length * 8); return Array.prototype[name].apply(a, args); };

const ARRAY_METHODS = new Map([
    ...['includes', 'indexOf', 'lastIndexOf', 'slice', 'at', 'reverse', 'pop', 'shift'].map(n => [n, arrMethod(n)]),
    ['join', arrayJoin],
    ['toString', (a, args, I) => arrayJoin(a, [], I)],
    ['concat', (a, args, I) => {
        const total = args.reduce((n, x) => n + (Array.isArray(x) ? x.length : 1), a.length);
        checkLen(total);
        I.charge(total * 8);
        const out = a.slice();
        for (const x of args) { if (Array.isArray(x)) for (let k = 0; k < x.length; k++) out.push(x[k]); else out.push(x); }
        return out;
    }],
    ['push', (a, args, I) => { checkLen(a.length + args.length); I.charge(args.length * 8); return Array.prototype.push.apply(a, args); }],
    ['unshift', (a, args, I) => { checkLen(a.length + args.length); I.charge((a.length + args.length) * 8); return Array.prototype.unshift.apply(a, args); }],
    ['splice', (a, args, I) => {
        checkLen(a.length + Math.max(0, args.length - 2));
        I.charge((a.length + args.length) * 8);
        return Array.prototype.splice.apply(a, args.map((x, k) => (k < 2 ? prim(x, I) : x)));
    }],
    ['flat', (a, args, I) => {
        const d = args[0] === undefined ? 1 : Number(prim(args[0], I));
        if (!(d >= 0 && d <= 20)) throw unsup('flat 的层数只支持 0–20');
        return flatData(a, Math.floor(d), I, []);
    }],
    ['sort', (a, args, I) => {
        const cmp = args[0];
        I.charge(a.length * 8);
        if (cmp === undefined) {
            // 默认排序 = 按转成字符串后比（undefined 排最后）。自己先把每项转好（计步），再对字符串排；比较按长度计步
            const keyed = a.map(v => { I.step(); return { v, s: v === undefined ? undefined : toStr(v, I) }; });
            keyed.sort((x, y) => {
                if (x.s === undefined) return y.s === undefined ? 0 : 1;
                if (y.s === undefined) return -1;
                I.charge(Math.min(x.s.length, y.s.length));
                I.step();
                return x.s < y.s ? -1 : x.s > y.s ? 1 : 0;
            });
            for (let k = 0; k < keyed.length; k++) a[k] = keyed[k].v;
            return a;
        }
        if (!isCallable(cmp)) throw new TplRuntime('sort 的参数应该是函数');
        return a.sort((x, y) => { I.step(); return Number(prim(I.call(cmp, undefined, [x, y]), I)) || 0; });
    }],
    ...['map', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'forEach'].map(n => [n, arrayLoop(n)]),
    ['reduce', arrayReduce(false)],
    ['reduceRight', arrayReduce(true)],
]);

const primMethod = (proto, name) => (self, args, I) => proto[name].apply(self, args.map(x => prim(x, I)));
const NUMBER_METHODS = new Map(['toFixed', 'toString', 'toPrecision', 'valueOf'].map(n => [n, primMethod(Number.prototype, n)]));
const BOOLEAN_METHODS = new Map(['toString', 'valueOf'].map(n => [n, primMethod(Boolean.prototype, n)]));
const HAS_OWN = (o, args, I) => Object.hasOwn(o, toKey(prim(args[0], I), I));

// ═════════════════════════════ 求值 ═════════════════════════════

class Scope {
    constructor(parent, fn = false) { this.parent = parent; this.fn = fn; this.vars = new Map(); }
}

const BREAK = { signal: 'break' };
const CONTINUE = { signal: 'continue' };
class ReturnSig { constructor(value) { this.value = value; } }
const SHORT = { signal: 'short-circuit' };   // 可选链在这里断了

class Interp {
    /**
     * @param {Map<string, any>} globals  这段模板能看到的名字（makeTemplateEnv 给的）
     * @param {{steps: number, max: number}} budget  一次拼装共用的步数账本（毫秒账在 evaluateTemplate 里记；这里的 deadline 由它按块设）
     */
    constructor(globals, budget) {
        this.g = globals;
        this.budget = budget;
        this.steps = 0;
        this.depth = 0;
        this.buf = [];
        this.outLen = 0;
        this.pos = 0;
        this.deadline = Infinity;
    }

    step() {
        if (++this.steps > LIMITS.steps) throw new TplLimit(`步数超出上限（${LIMITS.steps}，可能是死循环）`);
        if (++this.budget.steps > this.budget.max) throw new TplLimit('这一次拼装里模板总步数超出上限');
        if ((this.steps & 511) === 0) this.clock();
    }
    /** 内置方法处理了 n 个字 / 项：折算成步数，并看一眼表 */
    charge(n) {
        const k = Math.ceil(n / CHARS_PER_STEP);
        if (k > 0) {
            this.steps += k;
            this.budget.steps += k;
            if (this.steps > LIMITS.steps) throw new TplLimit(`步数超出上限（${LIMITS.steps}）`);
            if (this.budget.steps > this.budget.max) throw new TplLimit('这一次拼装里模板总步数超出上限');
        }
        this.clock();
    }
    clock() {
        if (now() > this.deadline) throw new TplLimit('模板算得太久（超时）');
    }

    emitText(start, end) {
        if (end <= start) return;
        this.outLen += end - start;
        if (this.outLen > LIMITS.output) throw new TplLimit('算出来的文字太长');
        this.buf.push({ start, end });
    }
    emitValue(v, pos = this.pos) {
        if (v === undefined || v === null) return;
        // 同 EJS 的 `__output += 值`，但转字符串是自己做的（toStr）
        const s = checkStr(toStr(v, this));
        if (!s) return;
        this.outLen += s.length;
        if (this.outLen > LIMITS.output) throw new TplLimit('算出来的文字太长');
        this.buf.push({ pos, str: s });
    }

    // ── 作用域 ──

    declare(sc, name, kind, value) {
        let target = sc;
        if (kind === 'var') while (!target.fn && target.parent) target = target.parent;
        const old = target.vars.get(name);
        if (old && !(kind === 'var' && old.kind === 'var') && !(kind === 'func' || old.kind === 'func')) throw new TplRuntime(`「${name}」重复声明了`);
        target.vars.set(name, { kind, value });
    }
    unknown(name) {
        if (KNOWN_UNSUPPORTED.has(name)) return unsup(`暂不支持「${name}」`, name);
        return unsup(`不认识的名字「${name}」`, name);
    }
    lookup(sc, name) {
        for (let s = sc; s; s = s.parent) { const b = s.vars.get(name); if (b) return b.value; }
        if (this.g.has(name)) return this.g.get(name);
        throw this.unknown(name);
    }
    assignName(sc, name, value) {
        for (let s = sc; s; s = s.parent) {
            const b = s.vars.get(name);
            if (b) {
                if (b.kind === 'const') throw new TplRuntime(`「${name}」是 const，不能改`);
                b.value = value;
                return;
            }
        }
        if (this.g.has(name)) throw unsup(`不能给「${name}」赋值`, name);
        throw this.unknown(name);
    }

    bind(target, value, kind, sc) {
        if (target.type === 'Ident') { this.declare(sc, target.name, kind, value); return; }
        if (value === null || value === undefined) throw new TplRuntime(`不能从 ${value} 里解构`);
        if (target.type === 'ObjPattern') {
            for (const p of target.props) {
                const key = p.computed ? toKey(prim(this.ev(p.computed, sc), this), this) : p.key;
                let v = this.getMember(value, key);
                if (v === undefined && p.def) v = this.ev(p.def, sc);
                this.declare(sc, p.name, kind, v);
            }
            return;
        }
        const items = iterItems(value, this);
        target.elems.forEach((el, k) => {
            if (!el) return;
            if (el.rest) { this.declare(sc, el.name, kind, items.slice(k)); return; }
            let v = items[k];
            if (v === undefined && el.def) v = this.ev(el.def, sc);
            this.declare(sc, el.name, kind, v);
        });
    }

    hoist(body, sc) {
        for (const st of body) if (st.type === 'FuncDecl') this.declare(sc, st.name, 'func', new TplFn(st, sc));
    }
    block(body, sc) {
        this.hoist(body, sc);
        for (const st of body) this.exec(st, sc);
    }

    // ── 语句 ──

    loopBody(body, sc) {
        try { this.exec(body, sc); } catch (e) {
            if (e === BREAK) return false;
            if (e === CONTINUE) return true;
            throw e;
        }
        return true;
    }

    exec(s, sc) {
        this.step();
        if (s.pos !== undefined) this.pos = s.pos;
        switch (s.type) {
            case 'Empty': case 'FuncDecl': return;
            case 'Text': this.emitText(s.start, s.end); return;
            case 'LitOut': this.emitValue(s.str, s.pos); return;
            case 'Out': {
                const vals = s.exprs.map(e => this.ev(e, sc));
                if (s.raw) for (const v of vals) this.emitValue(v, s.pos);
                else if (vals.length) this.emitValue(vals[0], s.pos);
                return;
            }
            case 'Expr': this.ev(s.expr, sc); return;
            case 'Var':
                for (const d of s.decls) this.bind(d.target, d.init ? this.ev(d.init, sc) : undefined, s.kind, sc);
                return;
            case 'Block': this.block(s.body, new Scope(sc)); return;
            case 'If':
                if (this.ev(s.test, sc)) this.exec(s.cons, sc);
                else if (s.alt) this.exec(s.alt, sc);
                return;
            case 'While':
                while (this.ev(s.test, sc)) { this.step(); if (!this.loopBody(s.body, sc)) break; }
                return;
            case 'DoWhile':
                do { this.step(); if (!this.loopBody(s.body, sc)) break; } while (this.ev(s.test, sc));
                return;
            case 'For': {
                const ls = new Scope(sc);
                if (s.init) this.exec(s.init, ls);
                for (;;) {
                    this.step();
                    if (s.test && !this.ev(s.test, ls)) break;
                    if (!this.loopBody(s.body, new Scope(ls))) break;
                    if (s.update) this.ev(s.update, ls);
                }
                return;
            }
            case 'ForOf': case 'ForIn': {
                const v = this.ev(s.right, sc);
                let items;
                if (s.type === 'ForOf') items = iterItems(v, this);
                else if (v === null || v === undefined) items = [];
                else if (isData(v) || typeof v === 'string') items = dataKeys(v, this);
                else throw unsup('for…in 只支持对象、数组和字符串');
                for (let k = 0; k < items.length; k++) {
                    this.step();
                    const is = new Scope(sc);
                    if (s.kind) this.bind(s.target, items[k], s.kind, is);
                    else this.assignName(sc, s.target.name, items[k]);
                    if (!this.loopBody(s.body, is)) break;
                }
                return;
            }
            case 'Switch': {
                const d = this.ev(s.disc, sc);
                let at = -1;
                for (let k = 0; k < s.cases.length; k++) {
                    const c = s.cases[k];
                    if (c.test && this.ev(c.test, sc) === d) { at = k; break; }
                }
                if (at < 0) at = s.cases.findIndex(c => !c.test);
                if (at < 0) return;
                const cs = new Scope(sc);
                try {
                    for (let k = at; k < s.cases.length; k++) this.block(s.cases[k].body, cs);
                } catch (e) { if (e !== BREAK) throw e; }
                return;
            }
            case 'Break': throw BREAK;
            case 'Continue': throw CONTINUE;
            case 'Return': throw new ReturnSig(s.arg ? this.ev(s.arg, sc) : undefined);
            default: throw unsup(`不支持的语句（${s.type}）`);
        }
    }

    // ── 表达式 ──

    ev(e, sc) {
        this.step();
        switch (e.type) {
            case 'Lit': return e.value;
            case 'Tpl': {
                let s = e.quasis[0];
                for (let k = 0; k < e.exprs.length; k++) s = checkStr(s + toStr(this.ev(e.exprs[k], sc), this) + e.quasis[k + 1]);
                return s;
            }
            case 'Ident': return this.lookup(sc, e.name);
            case 'Arr': {
                const a = [];
                for (const el of e.elems) {
                    if (el.type === 'Spread') {
                        const xs = iterItems(this.ev(el.arg, sc), this);
                        checkLen(a.length + xs.length);
                        this.charge(xs.length * 8);
                        for (let k = 0; k < xs.length; k++) a.push(xs[k]);
                    } else a.push(this.ev(el, sc));
                    checkArr(a);
                }
                return a;
            }
            case 'Obj': {
                const o = {};
                for (const p of e.props) {
                    if (p.spread) {
                        const v = this.ev(p.spread, sc);
                        if (v === null || v === undefined) continue;
                        if (typeof v === 'string') { iterItems(v, this).forEach((ch, k) => { o[k] = ch; }); continue; }
                        if (!isData(v)) throw unsup('只能展开对象、数组和字符串');
                        for (const k of dataKeys(v, this)) { checkKey(k); Object.defineProperty(o, k, { value: dataProp(v, k), writable: true, enumerable: true, configurable: true }); }
                        continue;
                    }
                    const key = p.computed ? toKey(prim(this.ev(p.computed, sc), this), this) : p.key;
                    checkKey(key);
                    const val = this.ev(p.value, sc);
                    Object.defineProperty(o, key, { value: val, writable: true, enumerable: true, configurable: true });
                }
                return o;
            }
            case 'Func': return new TplFn(e, sc);
            case 'Member': case 'Call': {
                const v = this.chain(e, sc);
                return v === SHORT ? undefined : v;
            }
            case 'Unary': {
                if (e.op === 'typeof') {
                    if (e.arg.type === 'Ident') {
                        try { return typeOf(this.lookup(sc, e.arg.name)); } catch (err) {
                            if (err instanceof TplUnsupported && !KNOWN_UNSUPPORTED.has(e.arg.name)) return 'undefined';
                            throw err;
                        }
                    }
                    return typeOf(this.ev(e.arg, sc));
                }
                const v = this.ev(e.arg, sc);
                switch (e.op) {
                    case '!': return !v;
                    case '-': return -prim(v, this);
                    case '+': return +prim(v, this);
                    case '~': return ~prim(v, this);
                    default: return undefined;   // void
                }
            }
            case 'Await': return this.ev(e.arg, sc);
            case 'Update': {
                const r = this.ref(e.arg, sc);
                const old = Number(prim(r.get(), this));
                const nv = e.op === '++' ? old + 1 : old - 1;
                r.set(nv);
                return e.prefix ? nv : old;
            }
            case 'Bin': return this.binop(e.op, this.ev(e.left, sc), this.ev(e.right, sc));
            case 'Logic': {
                const l = this.ev(e.left, sc);
                if (e.op === '&&') return l ? this.ev(e.right, sc) : l;
                if (e.op === '||') return l ? l : this.ev(e.right, sc);
                return l !== null && l !== undefined ? l : this.ev(e.right, sc);
            }
            case 'Cond': return this.ev(e.test, sc) ? this.ev(e.cons, sc) : this.ev(e.alt, sc);
            case 'Assign': {
                const r = this.ref(e.target, sc);
                if (e.op === '=') { const v = this.ev(e.value, sc); r.set(v); return v; }
                if (e.op === '&&=' || e.op === '||=' || e.op === '??=') {
                    const cur = r.get();
                    if (e.op === '&&=' ? !cur : e.op === '||=' ? cur : cur !== null && cur !== undefined) return cur;
                    const v = this.ev(e.value, sc);
                    r.set(v);
                    return v;
                }
                const v = this.binop(e.op.slice(0, -1), r.get(), this.ev(e.value, sc));
                r.set(v);
                return v;
            }
            case 'Seq': {
                let v;
                for (const x of e.exprs) v = this.ev(x, sc);
                return v;
            }
            default: throw unsup(`不支持的写法（${e.type}）`);
        }
    }

    binop(op, l, r) {
        // 两个长字符串比大小 / 比相等要逐字比：按长度计步
        if (typeof l === 'string' && typeof r === 'string' && op !== '+') this.charge(Math.min(l.length, r.length));
        if (op === '===') return l === r;
        if (op === '!==') return l !== r;
        if (op === 'in') {
            if (!isData(r)) throw new TplRuntime('in 的右边只能是对象或数组');
            return Object.hasOwn(r, toKey(prim(l, this), this));
        }
        if ((op === '==' || op === '!=') && !isPrimitive(l) && !isPrimitive(r)) return op === '==' ? l === r : l !== r;   // 两个对象：比是不是同一个
        l = prim(l, this);
        r = prim(r, this);
        switch (op) {
            case '+': return checkStr(l + r);
            case '-': return l - r;
            case '*': return l * r;
            case '/': return l / r;
            case '%': return l % r;
            case '**': return l ** r;
            case '==': return l == r;   // eslint-disable-line eqeqeq
            case '!=': return l != r;   // eslint-disable-line eqeqeq
            case '<': return l < r;
            case '>': return l > r;
            case '<=': return l <= r;
            case '>=': return l >= r;
            case '<<': return l << r;
            case '>>': return l >> r;
            case '>>>': return l >>> r;
            case '&': return l & r;
            case '|': return l | r;
            case '^': return l ^ r;
            default: throw unsup(`不支持的运算 ${op}`);
        }
    }

    ref(target, sc) {
        if (target.type === 'Ident') return { get: () => this.lookup(sc, target.name), set: v => this.assignName(sc, target.name, v) };
        const obj = this.ev(target.obj, sc);
        const key = target.computed ? toKey(prim(this.ev(target.prop, sc), this), this) : target.name;
        return { get: () => this.getMember(obj, key), set: v => this.setMember(obj, key, v) };
    }

    chainObj(node, sc) {
        return (node.type === 'Member' || node.type === 'Call') && !node.paren ? this.chain(node, sc) : this.ev(node, sc);
    }

    chain(e, sc) {
        this.step();
        if (e.type === 'Member') {
            const obj = this.chainObj(e.obj, sc);
            if (obj === SHORT) return SHORT;
            if (e.optional && (obj === null || obj === undefined)) return SHORT;
            const key = e.computed ? toKey(prim(this.ev(e.prop, sc), this), this) : e.name;
            return this.getMember(obj, key);
        }
        let fn;
        let self;
        const c = e.callee;
        if (c.type === 'Member' && !c.paren) {
            const obj = this.chainObj(c.obj, sc);
            if (obj === SHORT) return SHORT;
            if (c.optional && (obj === null || obj === undefined)) return SHORT;
            const key = c.computed ? toKey(prim(this.ev(c.prop, sc), this), this) : c.name;
            fn = this.getMember(obj, key);
            self = obj;
        } else {
            fn = this.chainObj(c, sc);
            if (fn === SHORT) return SHORT;
        }
        if (e.optional && (fn === null || fn === undefined)) return SHORT;
        const args = [];
        for (const a of e.args) {
            if (a.type === 'Spread') {
                const xs = iterItems(this.ev(a.arg, sc), this);
                checkLen(args.length + xs.length);
                this.charge(xs.length * 8);
                for (let k = 0; k < xs.length; k++) args.push(xs[k]);
            } else args.push(this.ev(a, sc));
        }
        return this.call(fn, self, args);
    }

    call(fn, self, args) {
        if (fn instanceof BoundMethod) return fn.impl(fn.self, args, this);
        if (fn instanceof NativeFn) return fn.impl(args, this);
        if (fn instanceof TplFn) return this.callTpl(fn, args);
        throw new TplRuntime(`${fn === null || fn === undefined ? fn : typeOf(fn)} 不是函数`);
    }

    callTpl(fn, args) {
        if (++this.depth > LIMITS.callDepth) { this.depth--; throw new TplLimit(`函数调用太深（超过 ${LIMITS.callDepth} 层）`); }
        try {
            const sc = new Scope(fn.closure, true);
            fn.node.params.forEach((p, k) => {
                let v = p.rest ? args.slice(k) : args[k];
                if (v === undefined && p.def) v = this.ev(p.def, sc);
                sc.vars.set(p.name, { kind: 'let', value: v });
            });
            if (fn.node.exprBody) return this.ev(fn.node.body, sc);
            try { this.block(fn.node.body.body, sc); } catch (e) {
                if (e instanceof ReturnSig) return e.value;
                throw e;
            }
            return undefined;
        } finally { this.depth--; }
    }

    getMember(obj, key) {
        if (obj === null || obj === undefined) throw new TplRuntime(`读不了 ${obj} 的「${key}」`);
        if (UNSAFE.has(key)) throw unsup(`不允许读「${key}」`, key);
        const t = typeof obj;
        if (t === 'string') {
            if (key === 'length') return obj.length;
            if (INDEX_RE.test(key)) return obj[key];
            const m = STRING_METHODS.get(key);
            if (m) return new BoundMethod(key, m, obj);
            if (key in String.prototype) throw unsup(`字符串的「${key}」不支持`, key);
            return undefined;
        }
        if (t === 'number') {
            const m = NUMBER_METHODS.get(key);
            if (m) return new BoundMethod(key, m, obj);
            if (key in Number.prototype) throw unsup(`数字的「${key}」不支持`, key);
            return undefined;
        }
        if (t === 'boolean') {
            const m = BOOLEAN_METHODS.get(key);
            if (m) return new BoundMethod(key, m, obj);
            if (key in Boolean.prototype) throw unsup(`布尔值的「${key}」不支持`, key);
            return undefined;
        }
        if (Array.isArray(obj)) {
            if (key === 'length') return obj.length;
            if (Object.hasOwn(obj, key)) return dataProp(obj, key);
            const m = ARRAY_METHODS.get(key);
            if (m) return new BoundMethod(key, m, obj);
            if (key in Array.prototype) throw unsup(`数组的「${key}」不支持`, key);
            return undefined;
        }
        if (obj instanceof Namespace || obj instanceof NativeFn) {
            if (obj.members?.has(key)) return obj.members.get(key);
            throw unsup(`不支持「${obj.name}.${key}」`, `${obj.name}.${key}`);
        }
        if (obj instanceof TplFn || obj instanceof BoundMethod) throw unsup(`函数的「${key}」不支持`, key);
        if (isPlainObj(obj)) {
            if (Object.hasOwn(obj, key)) return dataProp(obj, key);
            if (key === 'hasOwnProperty') return new BoundMethod(key, HAS_OWN, obj);
            if (key in Object.prototype) throw unsup(`对象的「${key}」不支持`, key);
            return undefined;
        }
        throw unsup(`这种值（${t}）读不了属性`);
    }

    setMember(obj, key, value) {
        if (obj === null || obj === undefined) throw new TplRuntime(`不能给 ${obj} 设「${key}」`);
        if (BAD_KEYS.has(key)) throw unsup(`不允许写「${key}」`, key);
        if (Array.isArray(obj)) {
            if (!INDEX_RE.test(key)) throw unsup(key === 'length' ? '不支持改数组的 length' : '数组只能按下标写');
            const idx = Number(key);
            if (idx > obj.length + 1000 || idx >= LIMITS.array) throw new TplLimit('数组下标太大');
            obj[idx] = value;
            return;
        }
        if (isPlainObj(obj)) {
            const d = Object.getOwnPropertyDescriptor(obj, key);
            if (d && (d.get || d.set || !d.writable)) throw unsup(`「${key}」写不了`);
            Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
            return;
        }
        throw unsup('只能改对象和数组的属性');
    }
}

// ═════════════════════════════ 标签 → 块 ═════════════════════════════

const TAG_RE = /<%%|%%>|<%=|<%-|<%_|<%#|<%|%>|-%>|_%>/g;
const isOpenTag = s => s.startsWith('<%') && s !== '<%%';
const isCloseTag = s => s.endsWith('%>') && s !== '%%>';

/**
 * 把一段文字切成：普通文字 / 原样输出的 <% %>（<%% %%>）/ 代码段 / 落单的结束标签。规则照 ST-Prompt-Template 自带的 EJS（文件头）。
 * 线性时间：EJS 是每个开标签往后数「开 +1、闭 −1」到 0 为止找配对（最坏平方级），这里先算前缀和，
 * 「从 k 开始第一次回到 0」= 「k 之后第一个前缀和等于 P(k) − 1 的位置」，从右往左扫一遍就能给每个开标签找到配对。
 * @returns {{chunks: object[], tags: number}}
 */
export function chunkTemplate(text) {
    // 1. 记号：文字和标签交替，都带位置
    const toks = [];
    let last = 0;
    let tags = 0;
    TAG_RE.lastIndex = 0;
    for (let m; (m = TAG_RE.exec(text));) {
        if (m.index > last) toks.push({ s: text.slice(last, m.index), start: last, end: m.index, tag: false });
        toks.push({ s: m[0], start: m.index, end: m.index + m[0].length, tag: true });
        last = m.index + m[0].length;
        tags++;
    }
    if (last < text.length) toks.push({ s: text.slice(last), start: last, end: text.length, tag: false });
    // 2. <%_ 吃掉前面同一行的空格 / 制表符，_%> 吃掉后面的（EJS 是对整段文字先做这两个替换）
    for (let k = 0; k < toks.length; k++) {
        const t = toks[k];
        if (!t.tag) continue;
        if (t.s === '<%_' && k > 0 && !toks[k - 1].tag) {
            const p = toks[k - 1];
            let e = p.end;
            while (e > p.start && (text[e - 1] === ' ' || text[e - 1] === '\t')) e--;
            p.end = e;
        }
        if (t.s === '_%>' && k + 1 < toks.length && !toks[k + 1].tag) {
            const n = toks[k + 1];
            let s = n.start;
            while (s < n.end && (text[s] === ' ' || text[s] === '\t')) s++;
            n.start = s;
        }
    }
    // 3. 开标签配上结束标签（代码里的字符串含 <% 时也算嵌套，同 EJS）
    const step = t => (!t.tag ? 0 : isOpenTag(t.s) ? 1 : isCloseTag(t.s) ? -1 : 0);
    const P = new Array(toks.length);
    let acc = 0;
    for (let k = 0; k < toks.length; k++) { acc += step(toks[k]); P[k] = acc; }
    const match = new Array(toks.length).fill(-1);
    const nextAt = new Map();
    for (let k = toks.length - 1; k >= 0; k--) {
        if (toks[k].tag && isOpenTag(toks[k].s)) match[k] = nextAt.get(P[k] - 1) ?? -1;
        nextAt.set(P[k], k);
    }
    // 配不上的开标签当普通文字
    const groups = [];
    for (let k = 0; k < toks.length; k++) {
        const t = toks[k];
        if (t.tag && isOpenTag(t.s)) {
            const j = match[k];
            if (j >= 0) {
                groups.push({ open: t, close: toks[j], code: text.slice(t.end, toks[j].start) });
                k = j;
            } else groups.push({ ...t, tag: false, asText: true });
            continue;
        }
        groups.push(t);
    }
    // 4. 逐个变成块（EJS scanLine 的模式切换）
    const chunks = [];
    let literal = false;
    let truncate = false;
    const addText = (start, end) => {
        if (truncate) {
            if (text[start] === '\r' && text[start + 1] === '\n') start += 2;
            else if (text[start] === '\r' || text[start] === '\n') start += 1;
            truncate = false;
        }
        if (end > start) chunks.push({ type: 'text', start, end });
    };
    for (const g of groups) {
        if (g.open) {
            const o = g.open.s;
            const type = o === '<%=' ? 'escaped' : o === '<%-' ? 'raw' : o === '<%#' ? 'comment' : 'eval';
            chunks.push({ type, code: g.code, pos: g.open.start, codePos: g.open.end });
            literal = false;
            truncate = g.close.s[0] === '-' || g.close.s[0] === '_';
            continue;
        }
        if (!g.tag) { addText(g.start, g.end); continue; }
        if (g.s === '<%%') { chunks.push({ type: 'lit', str: '<%', pos: g.start }); literal = true; continue; }
        if (g.s === '%%>') { chunks.push({ type: 'lit', str: '%>', pos: g.start }); literal = true; continue; }
        // 落单的结束标签：原样输出的 <%% 之后才输出它，否则吞掉（同 EJS）；吞掉的记一个「落单」块（坏块的残片到这里为止，见 regionsOf）
        if (literal) addText(g.start, g.end);
        else chunks.push({ type: 'stray', pos: g.start });
        literal = false;
        truncate = g.s[0] === '-' || g.s[0] === '_';
    }
    return { chunks, tags };
}

/** 一串记号的括号净增量（{ ( [ 加一，} ) ] 减一） */
function netDepth(tokens) {
    let d = 0;
    for (const t of tokens) {
        if (t.t !== 'p') continue;
        if (t.v === '{' || t.v === '(' || t.v === '[') d++;
        else if (t.v === '}' || t.v === ')' || t.v === ']') d--;
    }
    return d;
}

/** 输出类标签里的表达式（去掉最后一个分号，可以是空的、可以有逗号） */
function parseOut(chunk) {
    let tokens = lex(chunk.code, chunk.pos);
    if (tokens.length && tokens[tokens.length - 1].t === 'p' && tokens[tokens.length - 1].v === ';') tokens = tokens.slice(0, -1);
    const p = new Parser(tokens);
    const exprs = [];
    while (!p.atEnd()) {
        exprs.push(p.parseAssign());
        if (!p.atEnd()) p.expectP(',');
    }
    return exprs;
}

/**
 * 块 → 「文字 / 原样 / 一块代码」的序列（文件头「块」）。每块代码带着它的位置和预先分析好的记号。
 * 坏块的原因是「字符串 / 注释没结束」时（代码里写了 %>，标签被切断），紧跟的文字到下一个落单的 %> 为止一起丢掉。
 * @returns {{items: ({kind:'text', start, end}|{kind:'lit', str, pos}|{kind:'region', pos, chunks, bad?: Error})[], tags: number}}
 */
export function regionsOf(text) {
    const { chunks, tags } = chunkTemplate(text);
    const items = [];
    let region = null;
    let depth = 0;
    let skipping = false;   // 正在丢「被切断的代码的后半截」
    const close = () => {
        if (region.bad?.unterminated) skipping = true;
        items.push(region);
        region = null;
        depth = 0;
    };
    for (const c of chunks) {
        if (c.type === 'stray') { skipping = false; continue; }
        if (c.type === 'text' || c.type === 'lit') {
            if (region) { region.chunks.push(c); continue; }
            if (skipping) continue;
            items.push(c.type === 'text' ? { kind: 'text', start: c.start, end: c.end } : { kind: 'lit', str: c.str, pos: c.pos });
            continue;
        }
        skipping = false;
        if (c.type === 'comment') continue;
        if (!region) region = { kind: 'region', pos: c.pos, chunks: [] };
        region.chunks.push(c);
        try {
            if (c.type === 'eval') { c.tokens = lex(c.code, c.pos); depth += netDepth(c.tokens); } else c.exprs = parseOut(c);
        } catch (e) {
            region.bad ??= e;
            if (depth <= 0) close();
            continue;
        }
        if (depth < 0) { region.bad ??= unsup('多出来一个「}」或「)」'); close(); continue; }
        if (depth === 0) close();
    }
    if (region) { region.bad ??= unsup('括号没有配对（少了「}」）'); close(); }
    return { items, tags };
}

function classify(e) {
    if (e instanceof TplUnsupported) return { kind: 'unsupported', reason: e.message, ...(e.what ? { what: e.what } : {}) };
    if (e instanceof TplLimit) return { kind: 'limit', reason: e.message };
    if (e instanceof TplRuntime) return { kind: 'error', reason: e.message };
    if (e === BREAK || e === CONTINUE) return { kind: 'error', reason: 'break / continue 用错了地方' };
    if (e instanceof RangeError) return { kind: 'limit', reason: `超出上限（${e.message}）` };
    if (e instanceof Error) return { kind: 'error', reason: e.message };
    return { kind: 'error', reason: String(e) };
}

/**
 * 一次拼装共用的账本：步数，和【花在模板上】的毫秒数（ms，每段算完累加；最多 maxMs = LIMITS.passMs）。
 * 只数模板自己用的时间，拼装里别的活（世界书扫描、长聊天记录）不占这份额度。
 */
export const newBudget = () => ({ steps: 0, max: LIMITS.passSteps, ms: 0, maxMs: LIMITS.passMs });

function runRegion(I, region, scope) {
    const toks = [];
    for (const c of region.chunks) {
        toks.push({ t: 'p', v: ';', nl: true, pos: c.pos ?? c.start });
        if (c.type === 'eval') { for (const t of c.tokens) toks.push(t); } else if (c.type === 'text') toks.push({ t: 'text', node: { type: 'Text', start: c.start, end: c.end, pos: c.start }, nl: true, pos: c.start });
        else if (c.type === 'lit') toks.push({ t: 'text', node: { type: 'LitOut', str: c.str, pos: c.pos }, nl: true, pos: c.pos });
        else if (c.type === 'escaped' || c.type === 'raw') toks.push({ t: 'out', node: { type: 'Out', exprs: c.exprs, raw: c.type === 'raw', pos: c.pos }, nl: true, pos: c.pos });
    }
    const body = new Parser(toks).parseProgram();
    I.hoist(body, scope);
    for (const st of body) I.exec(st, scope);
}

/** 只留块外的文字（stripTemplate 和「标签太多」共用） */
function textOnly(text, items) {
    let out = '';
    let removed = 0;
    for (const it of items) {
        if (it.kind === 'text') out += text.slice(it.start, it.end);
        else if (it.kind === 'lit') out += it.str;
        else removed++;
    }
    return { text: out, removed };
}

/**
 * 算一段文字里的模板。没有「<%」= 原样返回（evaluated: false），和没有这个功能时完全一样。
 * @param {string} text
 * @param {{globals: Map<string, any>}} env  makeTemplateEnv 的结果
 * @param {{budget?: {steps: number, max: number, ms?: number, maxMs?: number}}} [opts]  不给 = 自己一份新账本（newBudget）
 * @returns {{text: string, evaluated: boolean, pieces: ({start:number,end:number}|{pos:number,str:string})[]|null,
 *            failures: {pos:number, kind:'unsupported'|'error'|'limit', reason:string, what?:string}[], regions: number}}
 *   pieces：输出由哪些片段拼成（原文的一段，或某个位置的标签算出的值），template-pass.js 拿它把输出对回出处
 */
export function evaluateTemplate(text, env, opts = {}) {
    text = String(text ?? '');
    if (!text.includes('<%')) return { text, evaluated: false, pieces: null, failures: [], regions: 0 };
    const budget = opts.budget ?? newBudget();
    const t0 = now();
    // 嵌套调用（getwi 取到的内容再套模板）：沿用外层那一块的截止时间，毫秒账也只记在最外层
    if (opts.nest) return evaluateInner(text, env, budget, Math.min(opts.deadline ?? Infinity, t0 + LIMITS.textMs), opts);
    try {
        const remain = (budget.maxMs ?? Infinity) - (budget.ms ?? 0);
        return evaluateInner(text, env, budget, Math.min(opts.deadline ?? Infinity, t0 + Math.min(LIMITS.textMs, remain)), opts);
    } finally {
        budget.ms = (budget.ms ?? 0) + (now() - t0);
    }
}

function evaluateInner(text, env, budget, textDeadline, opts) {
    const { items, tags } = regionsOf(text);
    if (tags > LIMITS.tags) {
        // 标签太多：整段按「去掉模板」处理（只留块外文字），不执行任何代码
        const r = textOnly(text, items);
        const pieces = items.filter(it => it.kind !== 'region').map(it => (it.kind === 'text' ? { start: it.start, end: it.end } : { pos: it.pos, str: it.str }));
        return { text: r.text, evaluated: true, pieces, failures: [{ pos: text.indexOf('<%'), kind: 'limit', reason: `这段文字里的模板标签太多（${tags} 个，超过 ${LIMITS.tags}），整段的模板都去掉了` }], regions: r.removed };
    }
    const I = new Interp(env.globals, budget);
    I.nest = opts.nest ?? 0;
    I.stack = opts.stack ?? [];
    const top = new Scope(null, true);
    const pieces = [];
    const failures = [];
    let regions = 0;
    for (const it of items) {
        if (it.kind === 'text') { pieces.push({ start: it.start, end: it.end }); continue; }
        if (it.kind === 'lit') { pieces.push({ pos: it.pos, str: it.str }); continue; }
        regions++;
        if (it.bad) { failures.push({ pos: it.pos, ...classify(it.bad) }); continue; }
        const t0 = now();
        if (t0 > textDeadline) { failures.push({ pos: it.pos, kind: 'limit', reason: '模板算得太久（超时），后面的块没有再算' }); continue; }
        I.deadline = Math.min(textDeadline, t0 + LIMITS.regionMs);
        I.steps = 0;
        I.buf = [];
        try {
            runRegion(I, it, top);
            pieces.push(...I.buf);
        } catch (e) {
            if (e instanceof ReturnSig) { pieces.push(...I.buf); break; }   // 最外层 return：到此为止
            failures.push({ pos: it.pos, ...classify(e) });
        }
    }
    let out = '';
    for (const p of pieces) out += p.str ?? text.slice(p.start, p.end);
    return { text: out, evaluated: true, pieces, failures, regions };
}

/**
 * 不算、只去掉：每一块模板（连同块里的文字）整块拿掉，块外的文字照留。给没有变量可读的拼装路径用（手机聊天）。线性时间。
 * @returns {{text: string, removed: number}}
 */
export function stripTemplate(text) {
    text = String(text ?? '');
    if (!text.includes('<%')) return { text, removed: 0 };
    return textOnly(text, regionsOf(text).items);
}

/**
 * 聊天消息里的 <% … %>：扩展默认开着「生成时忽略消息里的模板」（filter_message_enabled），做法是临时加一条只作用于发送、
 * 只管用户 / AI 消息的正则 /<%(?![%])([\s\S]*?)(?<!%)%>/g，替换成空。所以聊天正文里的模板从不执行、也不发出去；没有配对 %> 的 <% 留着。
 * 这里不用那条正则（大量 <% 没有 %> 时它是平方级），手写一遍同样的匹配，线性时间。
 * @returns {{text: string, removed: number}}
 */
export function stripChatTemplates(text) {
    text = String(text ?? '');
    if (!text.includes('<%')) return { text, removed: 0 };
    let out = '';
    let removed = 0;
    let last = 0;
    let from = 0;
    for (;;) {
        const i = text.indexOf('<%', from);
        if (i < 0) break;
        if (text[i + 2] === '%') { from = i + 1; continue; }   // (?![%])
        // 第一个前面不是 % 的 %>（(?<!%)%>）；结束标签至少从 <% 之后开始找
        let j = text.indexOf('%>', i + 2);
        while (j >= 0 && text[j - 1] === '%' && j - 1 >= i + 2) j = text.indexOf('%>', j + 1);
        if (j < 0) break;   // 后面再也没有能配上的结束标签，后面的 <% 也都配不上
        out += text.slice(last, i);
        last = j + 2;
        from = last;
        removed++;
    }
    return { text: removed ? out + text.slice(last) : text, removed };
}

// ═════════════════════════════ 名字：扩展给模板的函数和值 ═════════════════════════════

/** 扩展里有、这一批不做的名字（遇到 = 这块没算成，原因里点名）。写变量的、读世界书 / 卡 / 预设并再套模板的、碰页面的…… */
// （2026-12-11 第二批起 setvar 一家、getwi / getchr / getprp / evalTemplate 已经支持，从这里拿掉了）
export const KNOWN_UNSUPPORTED = new Set([
    'applyVarYamlAnnotate', 'setVariableSchema', 'define', 'execute',
    'getqr', 'getQuickReply', 'activewi', 'activateWorldInfo', 'activateWorldInfoByKeywords', 'getEnabledLoreBooks', 'getEnabledWorldInfoEntries',
    'getWorldInfoData', 'getWorldInfoActivatedData', 'selectActivatedEntries', 'getChatMessage', 'getChatMessages', 'matchChatMessages',
    'activateRegex', 'injectPrompt', 'getPromptsInjected', 'hasPromptsInjected', 'jsonPatch', 'parseJSON', 'getCharaData', 'getCharData',
    'getQuickReplyData', 'SillyTavern', 'faker', 'toastr', '$', 'z', 'model', 'charAvatar', 'userAvatar', 'groups', 'groupId',
    'charLoreBook', 'userLoreBook', 'chatLoreBook', 'characterId', 'chatId', 'world_info', 'generateBuffer', 'locals',
    'matched_message', 'matched_message_index', 'matched_message_role', 'window', 'globalThis', 'document', 'fetch', 'eval', 'Function',
    'TavernHelper', 'Mvu', 'EjsTemplate', 'YAML', 'Date', 'RegExp', 'Promise', 'Symbol', 'Reflect', 'Proxy', 'require', 'process',
]);

const fn = (name, impl, members) => new NativeFn(name, impl, members);
const ns = (name, entries) => new Namespace(name, new Map(entries));
const nums = (args, I) => args.map(x => prim(x, I));

const MATH = ns('Math', [
    ...['abs', 'ceil', 'floor', 'round', 'trunc', 'sign', 'min', 'max', 'pow', 'sqrt', 'cbrt', 'random', 'log', 'log2', 'log10', 'exp', 'hypot']
        .map(n => [n, fn(`Math.${n}`, (args, I) => Math[n](...nums(args, I)))]),
    ['PI', Math.PI], ['E', Math.E],
]);

const NUMBER = fn('Number', (args, I) => (args.length ? Number(prim(args[0], I)) : 0), new Map([
    ...['isInteger', 'isFinite', 'isNaN', 'parseFloat', 'parseInt'].map(n => [n, fn(`Number.${n}`, (args, I) => Number[n](...nums(args, I)))]),
    ['MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER], ['MIN_SAFE_INTEGER', Number.MIN_SAFE_INTEGER], ['EPSILON', Number.EPSILON],
]));

const propOf = (v, k) => (typeof v === 'string' ? v[k] : dataProp(v, k));
const keysOf = (v, I, who) => {
    if (v === null || v === undefined) throw new TplRuntime(`${who} 不能用在 ${v} 上`);
    return dataKeys(v, I);
};

const defineAll = (target, src, I) => {
    for (const k of dataKeys(src, I)) { checkKey(k); Object.defineProperty(target, k, { value: dataProp(src, k), writable: true, enumerable: true, configurable: true }); }
};

const OBJECT = fn('Object', () => { throw unsup('不支持 Object(…)'); }, new Map([
    ['keys', fn('Object.keys', (args, I) => keysOf(args[0], I, 'Object.keys'))],
    ['values', fn('Object.values', (args, I) => keysOf(args[0], I, 'Object.values').map(k => propOf(args[0], k)))],
    ['entries', fn('Object.entries', (args, I) => keysOf(args[0], I, 'Object.entries').map(k => [k, propOf(args[0], k)]))],
    ['assign', fn('Object.assign', (args, I) => {
        const target = args[0];
        if (!isPlainObj(target)) throw unsup('Object.assign 只支持普通对象');
        for (const src of args.slice(1)) {
            if (src === null || src === undefined) continue;
            if (!isData(src)) throw unsup('Object.assign 只支持普通对象');
            defineAll(target, src, I);
        }
        return target;
    })],
    ['fromEntries', fn('Object.fromEntries', (args, I) => {
        const o = {};
        for (const pair of iterItems(args[0], I)) {
            I.step();
            if (!Array.isArray(pair)) throw new TplRuntime('Object.fromEntries 要的是 [键, 值] 的数组');
            const k = toKey(prim(pair[0], I), I);
            checkKey(k);
            Object.defineProperty(o, k, { value: pair[1], writable: true, enumerable: true, configurable: true });
        }
        return o;
    })],
]));

const JSON_NS = ns('JSON', [
    ['stringify', fn('JSON.stringify', (args, I) => {
        if (args[1] !== undefined && args[1] !== null) throw unsup('JSON.stringify 不支持第二个参数');
        const sp = prim(args[2], I);
        const gap = typeof sp === 'number' ? ' '.repeat(Math.max(0, Math.min(10, Math.floor(sp) || 0))) : typeof sp === 'string' ? sp.slice(0, 10) : '';
        return jsonStr(args[0], I, gap, '', 0, new Set());
    })],
    ['parse', fn('JSON.parse', (args, I) => {
        if (args[1] !== undefined) throw unsup('JSON.parse 不支持第二个参数');
        const s = checkStr(toStr(args[0], I));
        I.charge(s.length * 4);
        return JSON.parse(s);
    })],
]);

const noop = fn('console', () => undefined);
const CONSOLE = ns('console', ['log', 'info', 'warn', 'error', 'debug'].map(n => [n, noop]));

const sizeOf = (v, I) => (typeof v === 'string' || Array.isArray(v) ? v.length : isPlainObj(v) ? dataKeys(v, I).length : 0);

/** 两个值按 lodash 的 > / < 比（先转成原始值） */
const gt = (a, b, I) => {
    const x = prim(a, I);
    const y = prim(b, I);
    if (typeof x === 'string' && typeof y === 'string') I.charge(Math.min(x.length, y.length));
    return x > y;
};

// lodash 的一小部分（扩展把整个 lodash 当 _ 给了模板；卡里最常见的是 _.get）。取值一律只走数据（dataWalk）
const LODASH = ns('_', [
    ['get', fn('_.get', (args, I) => {
        if (args[1] === null || args[1] === undefined) return args[2];
        const r = dataWalk(args[0], args[1], I);
        return r.found && r.value !== undefined ? r.value : args[2];
    })],
    ['has', fn('_.has', (args, I) => (args[0] === null || args[0] === undefined ? false : dataWalk(args[0], args[1], I).found))],
    ['isEmpty', fn('_.isEmpty', (args, I) => sizeOf(args[0], I) === 0)],
    ['isNil', fn('_.isNil', args => args[0] === null || args[0] === undefined)],
    ['isUndefined', fn('_.isUndefined', args => args[0] === undefined)],
    ['isNull', fn('_.isNull', args => args[0] === null)],
    ['isNumber', fn('_.isNumber', args => typeof args[0] === 'number')],
    ['isString', fn('_.isString', args => typeof args[0] === 'string')],
    ['isBoolean', fn('_.isBoolean', args => typeof args[0] === 'boolean')],
    ['isArray', fn('_.isArray', args => Array.isArray(args[0]))],
    ['isPlainObject', fn('_.isPlainObject', args => isPlainObj(args[0]))],
    ['isObject', fn('_.isObject', args => isData(args[0]) || isCallable(args[0]))],
    ['isEqual', fn('_.isEqual', (args, I) => eqData(args[0], args[1], I))],
    ['clamp', fn('_.clamp', (args, I) => {
        const n = Number(prim(args[0], I));
        let lo = args.length > 2 ? Number(prim(args[1], I)) : undefined;
        let hi = args.length > 2 ? Number(prim(args[2], I)) : Number(prim(args[1], I));
        if (Number.isNaN(hi)) hi = 0;
        if (lo !== undefined && Number.isNaN(lo)) lo = 0;
        let r = n;
        if (hi !== undefined) r = r <= hi ? r : hi;
        if (lo !== undefined) r = r >= lo ? r : lo;
        return r;
    })],
    ['sum', fn('_.sum', (args, I) => {
        if (!Array.isArray(args[0])) return 0;
        let acc;
        for (const v of args[0]) { I.step(); if (v === undefined) continue; acc = acc === undefined ? v : I.binop('+', acc, v); }
        return acc === undefined ? 0 : acc;
    })],
    ['max', fn('_.max', (args, I) => {
        const a = args[0];
        if (!Array.isArray(a) || !a.length) return undefined;
        let best = a[0];
        for (let k = 1; k < a.length; k++) { I.step(); if (gt(a[k], best, I)) best = a[k]; }
        return best;
    })],
    ['min', fn('_.min', (args, I) => {
        const a = args[0];
        if (!Array.isArray(a) || !a.length) return undefined;
        let best = a[0];
        for (let k = 1; k < a.length; k++) { I.step(); if (gt(best, a[k], I)) best = a[k]; }
        return best;
    })],
    ['keys', fn('_.keys', (args, I) => (args[0] === null || args[0] === undefined ? [] : dataKeys(args[0], I)))],
    ['values', fn('_.values', (args, I) => (args[0] === null || args[0] === undefined ? [] : dataKeys(args[0], I).map(k => propOf(args[0], k))))],
    ['size', fn('_.size', (args, I) => sizeOf(args[0], I))],
    ['includes', fn('_.includes', (args, I) => {
        const c = args[0];
        if (typeof c === 'string') { const p = toKey(prim(args[1], I), I); I.charge(c.length + p.length); return c.includes(p); }
        if (Array.isArray(c)) { I.charge(c.length * 8); return c.includes(args[1]); }
        if (isPlainObj(c)) return dataKeys(c, I).some(k => dataProp(c, k) === args[1]);
        return false;
    })],
    ['toNumber', fn('_.toNumber', (args, I) => Number(prim(args[0], I)))],
]);

const BASE_GLOBALS = [
    ['undefined', undefined], ['NaN', NaN], ['Infinity', Infinity],
    ['Math', MATH], ['Number', NUMBER], ['Object', OBJECT], ['JSON', JSON_NS], ['console', CONSOLE], ['_', LODASH],
    ['String', fn('String', (args, I) => (args.length ? toStr(args[0], I) : ''))],
    ['Boolean', fn('Boolean', args => Boolean(args[0]))],
    ['Array', fn('Array', () => { throw unsup('不支持 Array(…)'); }, new Map([['isArray', fn('Array.isArray', args => Array.isArray(args[0]))]]))],
    ['parseInt', fn('parseInt', (args, I) => { const a = nums(args, I); I.charge(typeof a[0] === 'string' ? a[0].length : 0); return parseInt(...a); })],
    ['parseFloat', fn('parseFloat', (args, I) => { const a = prim(args[0], I); I.charge(typeof a === 'string' ? a.length : 0); return parseFloat(a); })],
    ['isNaN', fn('isNaN', (args, I) => Number.isNaN(Number(prim(args[0], I))))],
    ['isFinite', fn('isFinite', (args, I) => Number.isFinite(Number(prim(args[0], I))))],
];

// ── 楼层变量（ST-Prompt-Template 的读法，和 MVU 的「往前找」不一样，见 makeTemplateEnv） ──

/** 一楼当前候选的楼层变量原值（不拷贝）：ChatMessage.variables 优先，没有就看酒馆导入时留在 st 里的；没有 = undefined。同 script-sync.js 的读法 */
export function rawMessageVars(msg) {
    const c = msg && msg.variables !== undefined ? msg.variables
        : msg?.st !== null && typeof msg?.st === 'object' && msg.st.variables !== undefined ? msg.st.variables : null;
    if (c === null || typeof c !== 'object') return undefined;
    return c[readSwipes(msg)?.id ?? 0];
}

/** 酒馆助手 get_/format_message_variable 默认读的那一楼：最后一个「当前候选的楼层变量是对象」的楼；没有这样的楼 = {} */
export function latestMessageVars(chat) {
    for (let i = (chat?.length ?? 0) - 1; i >= 0; i--) {
        const v = rawMessageVars(chat[i]);
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v;
    }
    return {};
}

/**
 * 生成时扩展给模板的「消息变量」：最后一楼当前候选的变量，浅合并在「它之前最近一个有变量的楼」那份之上
 * （ST-Prompt-Template variables.ts precacheVariables → clonePreviousMessage：最后一楼第一次被读时，把前一份拷进来再盖上自己的）。
 * 注意和 MVU 不同：这里不要求有 stat_data / schema，有变量对象就算；而且只看最后一楼和它前面那一份。
 */
export function generationMessageVars(chat) {
    const last = (chat?.length ?? 0) - 1;
    if (last < 0) return {};
    const own = rawMessageVars(chat[last]);
    const mine = own !== null && typeof own === 'object' && !Array.isArray(own) ? own : {};
    if (last === 0) return { ...mine };
    let prev = {};
    for (let i = last - 1; i >= 0; i--) {
        const v = rawMessageVars(chat[i]);
        if (v !== null && v !== undefined) { prev = v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {}; break; }
    }
    return { ...prev, ...mine };
}

/** 存储里的变量拷一份给模板（只有 JSON 那几种值；万一拷不了就当空表，不让拼装整个失败） */
const clone = v => {
    if (v === undefined) return undefined;
    try { return structuredClone(v); } catch {
        try { return JSON.parse(JSON.stringify(v)); } catch { return {}; }
    }
};

// ═════════════════════════════ 写变量：数据路径、会话、落盘 ═════════════════════════════
//
// 写变量的函数（setvar 一家，照扩展 variables.ts setVariable 的行为）在一次拼装里怎么落地：
//   · 模板读写的永远是【副本】：一次拼装开一个「写变量会话」（createVarSession），每次写记成一条操作（op）；
//     每造一个 env（世界书预处理那一次、最后那一遍各一个）都从存储重新拷一份，再按顺序把会话里已有的操作重放上去——
//     所以同一次拼装里前面写的后面读得到（扩展是同一份缓存 / 同一份存储），中间酒馆自己的 {{setvar}} 宏写的也看得到。
//   · 预览、只读页、字数统计这些不是真发送的拼装：会话用完就扔，存储一个字都不动。
//   · 真发送（commit）：拼装结束时 flushVarSession 把操作按顺序应用到真的存储上（存档变量 / 全局变量 / 楼层变量），
//     每张表应用完过一遍 vars-ops.js sanitize（危险键丢掉、限大小）再换上去；和这次发送的其它改动同一次 save() 落盘。
//   · 写进去的值先变成纯数据（toData）：解释器自己的对象（函数、名字空间）、危险键、循环引用、太深太大都拒绝（这一块没算成）。
//   · 上限：一次拼装最多 LIMITS.writes 次写、其中全局变量最多 LIMITS.globalWrites 次；每次写的值 JSON 最多 LIMITS.valueBytes 字。
//   · 开销也有上限（独立复核后补的）：所有拷贝（copyData）、index 选项的 JSON 解析 / 序列化都按处理量计步、受墙钟约束；
//     会话记一个「体积」（值的大小 + index 要整串解析的那个字符串的长度），超过 LIMITS.sessionVolume 后面的写不再记；
//     每个 env 重放（LIMITS.replayMs）和落盘（LIMITS.flushMs）也各有计量器，超了重放从那一条起截断会话（进拼装日志）、落盘那张表不写。
//     同一个变量连着的 index 写合成一条操作，重放 / 落盘时只解析、序列化一次；解释器里同一个变量连着写时也复用上一次解析好的对象。
//   · 和扩展一样的地方（核对过，照做、不改）：
//       - 同一次生成重试（手动模式没贴回复、发送失败、重新生成）时模板会再执行一遍，incvar 之类会再加一次——扩展每次生成都会跑一遍模板并写变量（失败的那次也写），是一样的；
//       - 最后一楼的底子是 {...前一份有变量的楼, ...本楼}（浅合并），同扩展 clonePreviousMessage。
//   · 和扩展不一样的地方（有意的 / 被迫的）：扩展只在一楼「第一次」被读时合并一次（记一个 variables_initialized 标记、存进聊天文件），
//     之后本楼删掉的键不会再被前一楼带回来；我们不存这个标记，每次都重新合并——所以「本楼用 delvar 删掉了、前一楼还有」的根键，
//     在同一楼重新生成时会被前一楼的值带回来。要完全一样得给楼层加一个持久字段，这一批没做。

const isIndexKey = k => INDEX_RE.test(k);

/** 路径字符串 / 数组 → 键列表（lodash 规则）。段数不超过数据嵌套上限（不然写出来的东西存不进去，还会让拷贝递归很深） */
function pathKeys(obj, key, I) {
    if (Array.isArray(key) && key.length > LIMITS.dataDepth) throw new TplLimit('变量路径太长');
    if (Array.isArray(key)) return key.map(x => toKey(prim(x, I), I));
    const p = toKey(prim(key, I), I);
    if (p.length > PATH_MAX) throw new TplLimit('变量路径太长');
    const keys = lodashKeys(obj, p);
    if (keys.length > LIMITS.dataDepth) throw new TplLimit('变量路径太长');
    return keys;
}

// ── 计量：数据的拷贝、JSON 的解析 / 序列化都按处理量计（字 + 节点），并受墙钟约束 ──
// 解释器里用 I.charge（折成步数、看表）；解释器外面（env 重放、落盘）用 makeMeter 给的计量器。

/** 解释器外面用的计量器：处理量累计到 maxUnits 或者过了 ms 毫秒就停 */
function makeMeter(maxUnits, ms, what) {
    const deadline = now() + ms;
    let used = 0;
    let n = 0;
    return units => {
        used += units;
        if (used > maxUnits) throw new TplLimit(`${what}的总量超过上限`);
        if ((++n & 63) === 0 && now() > deadline) throw new TplLimit(`${what}用时超过上限`);
    };
}

/** 解释器的 charge 包一层：攒够一步（4096）才真的记一次，免得每个节点都看一次表 */
function batchCharge(I) {
    let acc = 0;
    return units => { acc += units; if (acc >= CHARS_PER_STEP) { I.charge(acc); acc = 0; } };
}

const NODE_COST = 16;   // 拷一个对象 / 数组节点算多少「字」

/**
 * 纯数据的深拷贝（只有存储里的值和 toData 出来的值会走到这里）：按节点计量，节点数和字数受 cap 约束（超了 TplLimit），嵌套受 dataDepth 约束。
 * cap 在一次操作里共用（patchVariables 的每一条 copy 都从同一个 cap 里扣），所以「拷一份再拷一份」翻倍不了几次就停。
 */
function copyData(v, charge, cap = { nodes: LIMITS.valueNodes, bytes: LIMITS.valueBytes }, depth = 0) {
    if (v === null || typeof v !== 'object') {
        if (typeof v === 'string' && (cap.bytes -= v.length) < 0) throw new TplLimit('数据太大');
        return v;
    }
    if (depth > LIMITS.dataDepth) throw new TplLimit('数据嵌套太深');
    if (--cap.nodes < 0) throw new TplLimit('数据太大（节点太多）');
    charge(NODE_COST);
    if (Array.isArray(v)) {
        const out = new Array(v.length);
        for (let k = 0; k < v.length; k++) out[k] = copyData(v[k], charge, cap, depth + 1);
        return out;
    }
    const out = {};
    for (const k of Object.keys(v)) {
        if (UNSAFE.has(k)) continue;
        cap.bytes -= k.length;
        Object.defineProperty(out, k, { value: copyData(v[k], charge, cap, depth + 1), writable: true, enumerable: true, configurable: true });
    }
    return out;
}

/** 解析 JSON 字符串（index 选项用）：按长度计量 */
function parseJsonMetered(raw, charge) {
    const s = String(raw || '{}');
    if (s.length > LIMITS.string) throw new TplLimit('字符串太长');
    charge(s.length * 2);
    return JSON.parse(s);
}
/** 量一份数据的规模（不拷贝）：节点数、字数受 cap 约束，按节点计量 */
function measureData(v, charge, cap, depth = 0) {
    if (v === null || typeof v !== 'object') {
        if (typeof v === 'string' && (cap.bytes -= v.length) < 0) throw new TplLimit('数据太大');
        return;
    }
    if (depth > LIMITS.dataDepth) throw new TplLimit('数据嵌套太深');
    if (--cap.nodes < 0) throw new TplLimit('数据太大（节点太多）');
    charge(NODE_COST);
    if (Array.isArray(v)) { for (let k = 0; k < v.length; k++) measureData(v[k], charge, cap, depth + 1); return; }
    for (const k of Object.keys(v)) { cap.bytes -= k.length; measureData(v[k], charge, cap, depth + 1); }
}

/**
 * 序列化（index 选项用）：按长度计量。传进来的一定是「解析出来的 + copyData 拷进去的」树（没有共享的子结构），
 * 所以不会出现 [a,a] 套娃那种原生序列化翻倍的情况；结果再过一遍字符串长度上限
 */
function stringifyMetered(data, charge) {
    const s = JSON.stringify(data);
    charge(s.length);
    return checkStr(s);
}

function putData(obj, k, v) {
    if (BAD_KEYS.has(k)) throw unsup(`不允许写「${k}」`, k);
    if (Array.isArray(obj)) {
        if (!isIndexKey(k)) throw unsup('数组只能按下标写');
        const n = Number(k);
        if (n > obj.length + 1000 || n >= LIMITS.array) throw new TplLimit('数组下标太大');
        obj[n] = v;
        return;
    }
    Object.defineProperty(obj, k, { value: v, writable: true, enumerable: true, configurable: true });
}

/** lodash _.set 的子集：中间缺的（或不是对象 / 数组的）按下一段是不是下标建 [] 或 {} */
function setDataPath(root, keys, value) {
    if (!isData(root)) throw new TplRuntime('只能往对象里写变量');
    if (!keys.length) return;
    let cur = root;
    for (let i = 0; i < keys.length - 1; i++) {
        const k = keys[i];
        let next = Object.hasOwn(cur, k) ? cur[k] : undefined;
        if (!isData(next)) { next = isIndexKey(keys[i + 1]) ? [] : {}; putData(cur, k, next); }
        cur = next;
    }
    putData(cur, keys[keys.length - 1], value);
}

/** lodash _.unset 的子集 */
function unsetDataPath(root, keys) {
    let cur = root;
    for (let i = 0; i < keys.length - 1; i++) {
        if (!isData(cur) || !Object.hasOwn(cur, keys[i])) return;
        cur = cur[keys[i]];
    }
    const last = keys[keys.length - 1];
    if (isData(cur) && Object.hasOwn(cur, last) && !UNSAFE.has(last)) delete cur[last];
}

function getDataPath(root, keys) {
    let cur = root;
    for (const k of keys) {
        if (!isData(cur) || UNSAFE.has(k) || !Object.hasOwn(cur, k)) return undefined;
        cur = cur[k];
    }
    return cur;
}

/**
 * 模板里的值 → 能存的纯数据（深拷贝）：只收原始值、普通对象、数组；函数 / 名字空间、危险键、循环引用、太深一律拒绝。按节点计步。
 */
function toData(v, I, depth = 0, seen = new Set()) {
    if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
    if (isCallable(v) || v instanceof Namespace) throw unsup('不能把函数存进变量');
    if (!isData(v)) throw unsup('这种值不能存进变量');
    if (depth > LIMITS.dataDepth) throw new TplLimit('要存的数据嵌套太深');
    if (seen.has(v)) throw new TplRuntime('要存的数据里有循环引用');
    seen.add(v);
    let out;
    if (Array.isArray(v)) {
        out = [];
        for (let k = 0; k < v.length; k++) { I.step(); out.push(toData(v[k], I, depth + 1, seen)); }
    } else {
        out = {};
        for (const k of dataKeys(v, I)) { I.step(); checkKey(k); putData(out, k, toData(dataProp(v, k), I, depth + 1, seen)); }
    }
    seen.delete(v);
    return out;
}

/**
 * 一次拼装的「写变量会话」（见上面的说明）。commit：这次是不是真发送。
 * volume：已记下的操作的「体积」（值的大小 + index 选项要解析 / 序列化的那个字符串的长度），重放和落盘的开销都和它成正比，
 * 超过 LIMITS.sessionVolume 后面的写不再记（那一块没算成）。notes：重放时出的事，template-pass.js 写进拼装日志。
 */
export function createVarSession({ commit = false } = {}) {
    return { commit: commit === true, ops: [], writes: 0, globalWrites: 0, volume: 0, notes: [] };
}

/**
 * 一条写操作应用到一张表上（env 的副本、或落盘时真的存储）。charge：计量（见上面）。
 * op = {scope, msg?, keys(null = 整张表), value?, del?}，或者 index 选项的 {scope, msg?, keys, batch: [[项, 值, 删?], …]}——
 * 同一个变量连着的几次 index 写合成一条（解析一次、改完、序列化一次）。
 */
function applyOp(store, op, charge) {
    if (op.batch) {
        // index 选项：那个变量存的是 JSON 字符串，解开、改这几项、再存回字符串（同扩展；扩展是每次写都整串解析 / 序列化一遍）
        const data = parseJsonMetered(op.keys ? getDataPath(store, op.keys) : store, charge);
        if (!isData(data)) throw new TplRuntime('index 选项要求这个变量存的是 JSON 对象或数组');
        for (const [k, v, del] of op.batch) { if (del) unsetDataPath(data, [k]); else setDataPath(data, [k], copyData(v, charge)); }
        if (op.keys) setDataPath(store, op.keys, stringifyMetered(data, charge));
        return;
    }
    if (!op.keys) {
        if (!op.del && isPlainObj(op.value)) for (const k of Object.keys(op.value)) putData(store, k, copyData(op.value[k], charge));
        return;
    }
    if (op.del) unsetDataPath(store, op.keys); else setDataPath(store, op.keys, copyData(op.value, charge));
}

const opCount = op => (op.batch ? op.batch.length : 1);

/** 楼层的「当前候选」号 */
const currentSwipe = msg => readSwipes(msg)?.id ?? 0;

/**
 * 真发送时把会话里的写操作落到存储上（见上面的说明）。不是 commit 的会话什么都不做。
 * @param {{commit: boolean, ops: object[]}} session
 * @param {{variables: {local: object, global: object}, chat: object[], setMessageVars: (msg: object, value: object) => void, sanitize: (v: any) => {ok: boolean, value?: any, error?: string}}} target
 *   variables：state.variables（真的那份）；chat：这次拼装的聊天记录（真的楼层对象）；setMessageVars / sanitize：script-sync.js / vars-ops.js 的
 * @returns {{level: string, message: string}[]}  拼装日志
 */
export function flushVarSession(session, target) {
    const log = [];
    if (!session?.commit || !session.ops.length) return log;
    const { variables, chat, setMessageVars, sanitize } = target;
    const n = { local: 0, global: 0, message: 0 };
    // 落盘也在预算里：总处理量不超过会话体积上限的 2 倍、用时不超过 LIMITS.flushMs；超了这张表不写（整张表要么全写、要么不写）
    const charge = makeMeter(LIMITS.sessionVolume * 2 + 1000000, LIMITS.flushMs, '写变量落盘');
    for (const scope of ['local', 'global']) {
        const ops = session.ops.filter(o => o.scope === scope);
        if (!ops.length) continue;
        try {
            const next = clone(variables[scope] ?? {}) ?? {};
            for (const op of ops) applyOp(next, op, charge);
            const r = sanitize(next);
            if (r.ok) { variables[scope] = r.value; n[scope] += ops.reduce((s, o) => s + opCount(o), 0); } else log.push({ level: 'warn', message: `提示词模板：${scope === 'local' ? '存档' : '全局'}变量没有写入（${r.error}）` });
        } catch (e) { log.push({ level: 'warn', message: `提示词模板：${scope === 'local' ? '存档' : '全局'}变量没有写入（${e.message}）` }); }
    }
    const byMsg = new Map();
    for (const op of session.ops) if (op.scope === 'message') (byMsg.get(op.msg) ?? byMsg.set(op.msg, []).get(op.msg)).push(op);
    for (const [idx, ops] of byMsg) {
        const msg = chat[idx];
        if (!msg) continue;
        try {
            const base = idx === chat.length - 1 ? generationMessageVars(chat) : (isPlainObj(rawMessageVars(msg)) ? rawMessageVars(msg) : {});
            const next = clone(base) ?? {};
            for (const op of ops) applyOp(next, op, charge);
            const r = sanitize(next);
            if (r.ok) { setMessageVars(msg, r.value); n.message += ops.reduce((s, o) => s + opCount(o), 0); } else log.push({ level: 'warn', message: `提示词模板：第 ${idx} 楼的楼层变量没有写入（${r.error}）` });
        } catch (e) { log.push({ level: 'warn', message: `提示词模板：第 ${idx} 楼的楼层变量没有写入（${e.message}）` }); }
    }
    const parts = [n.local && `存档变量 ${n.local} 次`, n.global && `全局变量 ${n.global} 次`, n.message && `楼层变量 ${n.message} 次`].filter(Boolean);
    if (parts.length) log.unshift({ level: 'info', message: `提示词模板：这次发送写了变量（${parts.join('、')}），已随这次发送一起存下` });
    return log;
}

/** 扩展的 DEFAULT_CHAR_DEFINE 模板的输出格式（自己按行为拼，没搬那段模板） */
function defaultCharText(d) {
    if (!d.name) return '';
    let s = `<${d.name}>\n`;
    if (d.system_prompt) s += `System: ${d.system_prompt}\n`;
    s += `name: ${d.name}\n`;
    if (d.personality) s += `personality: ${d.personality}\n`;
    if (d.description) s += `description: ${d.description}\n`;
    if (d.message_example) s += `example:\n${d.message_example}\n`;
    if (d.depth_prompt) s += `System: ${d.depth_prompt}\n`;
    return `${s}</${d.name}>`;
}

/** 扩展 characters.ts getCharacterDefine 的字段（示例对话去掉开头的 <START>，第一个 <START> 换成代码块分隔） */
function charDefine(c) {
    let example = String(c.mesExample ?? '').trim();
    if (example.startsWith('<START>')) example = example.slice(7).trim();
    example = example.replace('<START>', '```\n```');
    if (example.includes('```')) example += '\n```';
    const data = c.raw?.data ?? {};
    return {
        name: String(c.name ?? ''), description: String(c.description ?? ''), personality: String(c.personality ?? ''), scenario: String(c.scenario ?? ''),
        first_message: String(c.firstMes ?? ''), message_example: example, creator_notes: typeof data.creator_notes === 'string' ? data.creator_notes : '',
        creatorcomment: '', system_prompt: String(c.systemPrompt ?? ''), post_history_instructions: String(c.postHistoryInstructions ?? ''),
        alternate_greetings: Array.isArray(c.alternateGreetings) ? [...c.alternateGreetings] : [],
        // 核对过（2026-12-12）：扩展读的是 char.data.depth_prompt，而酒馆把深度提示存在 data.extensions.depth_prompt.prompt（public/script.js ~L3425），
        // data.depth_prompt 在酒馆里不存在——所以真扩展的 getchr 默认输出里从来没有「System: 深度提示」这一行。照真实行为：只认 data.depth_prompt（几乎总是没有）
        depth_prompt: typeof data.depth_prompt === 'string' ? data.depth_prompt : undefined, creator: typeof data.creator === 'string' ? data.creator : '',
    };
}

/**
 * 一次拼装（一个阶段）里模板能看到的名字。同一个 env 可以拿去算好几段文字：variables 这份副本是共用的
 * （扩展在一次生成里也只准备一次上下文；模板改了 variables 里的东西，后面的段看得到）。存储里的数据一律是副本，模板改不到。
 * @param {{chat?: import('./types.js').ChatMessage[], variables?: {local?: object, global?: object}, user?: string, char?: string,
 *          session?: object, readers?: {entries?: () => object[], card?: () => object|null, presetPrompts?: () => object[], substitute?: (t: string) => string}}} src
 *   chat：这次拼装用的完整聊天记录（含隐藏楼层、含输入框里还没发的那句）；variables：存档变量 local（= 酒馆的聊天变量 chat_metadata.variables）和全局变量 global；
 *   session：写变量会话（createVarSession；不给 = 自己开一个、用完就扔）；readers：getwi / getchr / getprp 读的东西（只给当前卡、当前存档、生效的书）
 * @returns {{globals: Map<string, any>, session: object}}
 */
export function makeTemplateEnv(src = {}) {
    const chat = Array.isArray(src.chat) ? src.chat : [];
    const session = src.session ?? createVarSession();
    const readers = src.readers ?? {};
    const sub = typeof readers.substitute === 'function' ? readers.substitute : (t => t);
    const last = chat.length - 1;
    // 这个 env 的几张表（存储的副本）：存档变量、全局变量、初始变量（[InitialVariables]，没做，只收这次拼装里写的）、各楼的楼层变量
    const S = { local: clone(src.variables?.local ?? {}) ?? {}, global: clone(src.variables?.global ?? {}) ?? {}, initial: {}, msgs: new Map() };
    const msgBase = i => (i === last ? generationMessageVars(chat) : (isPlainObj(rawMessageVars(chat[i])) ? rawMessageVars(chat[i]) : {}));
    const msgStore = i => { if (!S.msgs.has(i)) S.msgs.set(i, clone(msgBase(i)) ?? {}); return S.msgs.get(i); };
    const storeOf = op => (op.scope === 'message' ? msgStore(op.msg) : S[op.scope]);
    // 会话里已经写过的（同一次拼装里更早的那个 env 写的）按顺序重放。重放也在预算里（处理量 ≤ 会话体积上限的 2 倍、用时 ≤ replayMs）：
    // 超了就从那一条起截断会话（后面的写既不重放、也不落盘），记一条进拼装日志——宁可少写，不让每次预览都卡
    if (session.ops.length) {
        const charge = makeMeter(LIMITS.sessionVolume * 2 + 1000000, LIMITS.replayMs, '重放写变量');
        for (let k = 0; k < session.ops.length; k++) {
            const op = session.ops[k];
            try { applyOp(storeOf(op), op, charge); } catch (e) {
                if (e instanceof TplLimit) {
                    session.notes.push(`重放这次拼装里写的变量时超出上限（${e.message}），第 ${k + 1} 次起的 ${session.ops.length - k} 次写没有生效`);
                    session.ops.length = k;
                    break;
                }
                /* 别的错（比如 index 要的不是 JSON）：这一条跳过，同第一次写时 */
            }
        }
    }
    // getvar 默认读的「缓存」：全局 → 初始变量 → 聊天变量 → 消息变量，后面的同名键盖前面的（浅合并）
    const cache = clone({ ...S.global, ...S.initial, ...S.local, ...(last >= 0 ? msgStore(last) : {}) });
    const user = String(src.user ?? '');
    const char = String(src.char ?? '');

    const get = (obj, key, defaults, I) => {
        if (key === null || key === undefined) return obj;
        const r = dataWalk(obj, key, I);
        return r.found && r.value !== undefined ? r.value : defaults;
    };
    const has = (obj, key, I) => key !== null && key !== undefined && dataWalk(obj, key, I).found;
    const readOpts = (o, fields) => {
        if (typeof o === 'string') {
            if (['global', 'local', 'message', 'cache', 'initial'].includes(o)) return { scope: o, inscope: o, outscope: o };
            if (['nx', 'xx', 'n', 'nxs', 'xxs'].includes(o)) return { flags: o };
            if (['old', 'new', 'fullcache'].includes(o)) return { results: o };
            return {};
        }
        if (typeof o === 'boolean') return { dryRun: o };
        if (!isPlainObj(o)) return {};
        const r = {};
        for (const k of fields) if (Object.hasOwn(o, k)) r[k] = dataProp(o, k);
        return r;
    };
    const GET_FIELDS = ['scope', 'defaults', 'index', 'withMsg', 'noCache', 'clone'];
    const SET_FIELDS = ['scope', 'index', 'flags', 'results', 'withMsg', 'merge', 'dryRun', 'noCache'];
    const INC_FIELDS = ['index', 'defaults', 'inscope', 'outscope', 'flags', 'results', 'withMsg', 'dryRun', 'noCache', 'min', 'max'];

    /** 楼层变量的「看到的」那份：这个 env 里写过的副本，否则存储里的（当前候选） */
    const msgView = i => (S.msgs.has(i) ? S.msgs.get(i) : rawMessageVars(chat[i]));
    /**
     * 扩展的 evalMessageFilter：{id, role, swipe_id} → 哪一楼哪个候选。getter = 读（要求那一楼有变量）。
     * role 的判断照扩展原样（它的写法是几个条件「或」起来，'assistant' 实际上会匹配任何不是隐藏楼层的楼）
     */
    const pickMessage = (I, filter, getter) => {
        const f = isPlainObj(filter) ? filter : {};
        const has2 = i => { const v = msgView(i); return v !== null && v !== undefined; };
        let idx = -1;
        if (f.id !== undefined) { const n = Number(prim(f.id, I)); idx = n > -1 ? n : chat.length + n; } else if (f.role !== undefined) {
            const role = toKey(prim(f.role, I), I);
            for (let i = chat.length - 1; i >= 0; i--) {
                I.step();
                const m = chat[i];
                const isSys = m?.hidden === true;
                const isUser = m?.role === 'user';
                const ok = isSys === (role === 'system') || isUser === (role === 'user') || (!isSys && !isUser && role === 'assistant') || role === 'any';
                if (ok && (!getter || has2(i))) { idx = i; break; }
            }
        } else {
            for (let i = chat.length - 1; i >= 0; i--) { I.step(); if (!getter || has2(i)) { idx = i; break; } }
        }
        if (!Number.isInteger(idx) || idx < 0 || idx >= chat.length) return null;
        const cur = currentSwipe(chat[idx]);
        let swipe = f.swipe_id !== undefined ? Number(prim(f.swipe_id, I)) : cur;
        if (swipe < 0) swipe += readSwipes(chat[idx])?.swipes.length ?? 1;
        return { idx, swipe, current: swipe === cur };
    };
    /** 非当前候选的楼层变量（只读） */
    const swipeVars = (msg, swipe) => {
        const c = msg?.variables !== undefined ? msg.variables : msg?.st?.variables;
        const v = c !== null && typeof c === 'object' ? c[swipe] : undefined;
        return v;
    };

    // 照 variables.ts getVariable：scope 不给 = 缓存；'message' 不带 withMsg 也是缓存；不认识的 scope 字符串也落到缓存
    const getvar = (I, key, options, forced) => {
        const o = { ...readOpts(options, GET_FIELDS), ...(forced ? { scope: forced } : {}) };
        let store;
        if (o.scope === 'message' && o.withMsg !== undefined && o.withMsg !== null) {
            const t = pickMessage(I, o.withMsg, true);
            if (!t) return o.defaults;
            store = t.current ? msgView(t.idx) : swipeVars(chat[t.idx], t.swipe);
            if (store === null || store === undefined) return o.defaults;
            if (store !== S.msgs.get(t.idx)) store = copyData(store, batchCharge(I), bigCap());   // 存储里的原值：给副本，模板改不到
        } else store = o.scope === 'global' ? S.global : o.scope === 'local' ? S.local : o.scope === 'initial' ? S.initial : cache;
        let r;
        if (o.index !== undefined && o.index !== null) {
            const raw = get(store, key, '{}', I);
            const data = parseJsonMetered(toStr(raw || '{}', I), batchCharge(I));
            const idx = Number(prim(o.index, I));
            r = get(data, Number.isNaN(idx) ? o.index : idx, o.defaults, I);
        } else r = get(store, key, o.defaults, I);
        return o.clone && isData(r) ? copyData(r, batchCharge(I), bigCap()) : r;
    };

    /** 给模板一份存储数据的副本时的规模上限（存储本身最多 5 MB，这里放宽到 4 倍值上限；照样计量） */
    const bigCap = () => ({ nodes: LIMITS.valueNodes * 4, bytes: LIMITS.valueBytes * 8 });
    /** index 选项：同一个变量连着写时，上一次序列化出来的字符串和解析好的对象（字符串没被别的写法换掉就不用再解析） */
    const idxMemo = new Map();
    const sameKeys = (a, b) => (a === null ? b === null : b !== null && a.length === b.length && a.every((k, i) => k === b[i]));

    /**
     * 记一条写操作：上限检查（次数、全局次数、值的大小、会话体积）、应用到这个 env 的表、进会话。
     * index 选项的写（op.batch）和上一条是同一个变量的 index 写时合进上一条（重放 / 落盘时只解析、序列化一次）。
     */
    const record = (I, op, hint = null) => {
        if (++session.writes > LIMITS.writes) throw new TplLimit(`一次拼装里写变量太多次（超过 ${LIMITS.writes}）`);
        if (op.scope === 'global' && ++session.globalWrites > LIMITS.globalWrites) throw new TplLimit(`一次拼装里写全局变量太多次（超过 ${LIMITS.globalWrites}）`);
        const value = op.batch ? op.batch[0][1] : op.value;
        let size = 16;
        if (value !== undefined) {
            const json = jsonStr(value, I, '', '', 0, new Set());
            if (json && json.length > LIMITS.valueBytes) throw new TplLimit(`要存的值太大（超过 ${LIMITS.valueBytes} 字）`);
            size += json ? json.length : 0;
        }
        if (op.scope === 'cache') return;
        const store = storeOf(op);
        const prev = session.ops.at(-1);
        const merge = !!op.batch && !!prev?.batch && prev.scope === op.scope && prev.msg === op.msg && sameKeys(prev.keys, op.keys);
        // index 写要把那个变量的 JSON 字符串整个解析、序列化一遍：新开一条时把这串的长度算进体积
        if (op.batch && !merge) size += 2 * String(getDataPath(store, op.keys) ?? '').length;
        if (session.volume + size > LIMITS.sessionVolume) throw new TplLimit(`这次拼装里写变量的总量太大（超过 ${LIMITS.sessionVolume}）`);
        // index 写的捷径：这张表里那个变量写之前和缓存里的是同一个字符串（通常如此）→ 写之后也一样，直接放缓存算好的那串，不再解析一遍
        if (op.batch && hint && getDataPath(store, op.keys) === hint.before) setDataPath(store, op.keys, hint.after);
        else applyOp(store, op, batchCharge(I));
        session.volume += size;
        if (merge) prev.batch.push(...op.batch); else session.ops.push(op);
    };

    const SCOPES = new Set(['global', 'local', 'message', 'initial', 'cache']);
    const mergeValues = (oldValue, value, I) => {
        if ((oldValue === undefined || Array.isArray(oldValue)) && Array.isArray(value)) {
            checkLen((oldValue?.length ?? 0) + value.length);
            I.charge(((oldValue?.length ?? 0) + value.length) * 8);
            return [...(oldValue ?? []), ...value];
        }
        // _.mergeWith(cloneDeep(旧), 新, 数组整个替换)
        const merge = (dst, src2, depth) => {
            if (!isPlainObj(src2)) return src2;
            const out = isPlainObj(dst) ? dst : {};
            for (const k of dataKeys(src2, I)) {
                I.step();
                checkKey(k);
                const sv = src2[k];
                putData(out, k, Array.isArray(sv) ? sv : isPlainObj(sv) ? merge(out[k], sv, depth + 1) : sv);
            }
            return out;
        };
        return merge(copyData(oldValue ?? {}, batchCharge(I), bigCap()), value, 0);
    };

    // setvar：照 variables.ts setVariable（缓存总是跟着改；scope 不给 = 写进最后一楼的楼层变量）
    const setvar = (I, key, rawValue, options, forced) => {
        const o = { ...readOpts(options, SET_FIELDS), ...(forced ? { scope: forced } : {}) };
        const scope = SCOPES.has(o.scope) ? o.scope : (o.scope === undefined ? 'message' : 'cache');
        const value = toData(rawValue, I);
        const keys = key === null || key === undefined ? null : pathKeys(cache, key, I);
        let oldValue;
        let newValue = value;
        let target = null;
        if (scope === 'message' && o.withMsg !== undefined && o.withMsg !== null) {
            target = pickMessage(I, o.withMsg, false);
            if (target && !target.current) throw unsup('setvar 只能写某一楼当前显示的候选', 'setvar withMsg swipe_id');
        }
        const msgIdx = target ? target.idx : last;
        if (o.index !== undefined && o.index !== null) {
            const ch = batchCharge(I);
            const raw = get(cache, key, '{}', I);
            const memoKey = keys ? keys.join(String.fromCharCode(0)) : '';
            const memo = idxMemo.get(memoKey);
            // 解析按长度计量；同一个变量连着写、中间没被别的写法换掉时用上一次解析好的对象（扩展是每次都整串解析）
            const data = memo && memo.str === raw ? memo.data : parseJsonMetered(toStr(raw || '{}', I), ch);
            const idx = Number.isNaN(Number(prim(o.index, I))) ? toKey(prim(o.index, I), I) : Number(prim(o.index, I));
            const idxKey = String(idx);
            if (o.flags === 'nx' && Object.hasOwn(data ?? {}, idxKey)) return undefined;
            if (o.flags === 'xx' && !Object.hasOwn(data ?? {}, idxKey)) return undefined;
            if (o.flags === 'nxs' && getvar(I, key, options) !== undefined) return undefined;
            if (o.flags === 'xxs' && getvar(I, key, options) === undefined) return undefined;
            if (o.results === 'old' || o.merge) oldValue = isData(data) ? data[idxKey] : undefined;
            if (o.merge) newValue = mergeValues(oldValue, value, I);
            if (!isData(data)) throw new TplRuntime('index 选项要求这个变量存的是 JSON 对象或数组');
            if (newValue === undefined) unsetDataPath(data, [idxKey]); else setDataPath(data, [idxKey], copyData(newValue, ch));
            const str = stringifyMetered(data, ch);
            if (keys) { setDataPath(cache, keys, str); idxMemo.set(memoKey, { str, data }); }
            if (scope !== 'cache' && keys && !(scope === 'message' && o.withMsg && !target)) {
                record(I, { scope, msg: msgIdx, keys, batch: [[idxKey, newValue, newValue === undefined]] }, typeof raw === 'string' ? { before: raw, after: str } : null);
            }
        } else {
            if (o.flags === 'nx' && has(cache, key, I)) return undefined;
            if (o.flags === 'xx' && !has(cache, key, I)) return undefined;
            if (o.flags === 'nxs' && getvar(I, key, options) !== undefined) return undefined;
            if (o.flags === 'xxs' && getvar(I, key, options) === undefined) return undefined;
            if (o.results === 'old' || o.merge) oldValue = keys ? get(cache, key, undefined, I) : cache;
            if (o.merge) newValue = mergeValues(oldValue, value, I);
            const ch = batchCharge(I);
            if (keys) { if (newValue === undefined) unsetDataPath(cache, keys); else setDataPath(cache, keys, copyData(newValue, ch)); } else if (isPlainObj(newValue)) {
                for (const k of Object.keys(newValue)) putData(cache, k, copyData(newValue[k], ch));
            }
            if (!(scope === 'message' && o.withMsg && !target)) record(I, { scope, msg: msgIdx, keys, value: newValue, del: newValue === undefined });
        }
        if (o.results === 'old') return oldValue;
        if (o.results === 'fullcache') return cache;
        return newValue;
    };

    // incvar / decvar：照 variables.ts increaseVariable（读 inscope、写 outscope，默认值 0，min / max 夹住）
    const incvar = (I, key, value, options, outForced, sign) => {
        const o = { ...readOpts(options, INC_FIELDS), ...(outForced ? { outscope: outForced } : {}) };
        const delta = value === undefined ? 1 : value;
        const step = sign < 0 ? -prim(delta, I) : delta;
        const go = (o.flags === 'nx' && !has(cache, key, I)) || (o.flags === 'xx' && has(cache, key, I))
            || (o.flags === 'nxs' && getvar(I, key, { index: o.index, withMsg: o.withMsg, scope: o.inscope }) === undefined)
            || (o.flags === 'xxs' && getvar(I, key, { index: o.index, withMsg: o.withMsg, scope: o.inscope }) !== undefined)
            || o.flags === 'n' || o.flags === undefined;
        if (!go) return undefined;
        let val = I.binop('+', getvar(I, key, { index: o.index, withMsg: o.withMsg, scope: o.inscope, defaults: o.defaults || 0 }), step);
        if (o.min !== undefined && o.min !== null) val = Math.max(prim(val, I), prim(o.min, I));
        if (o.max !== undefined && o.max !== null) val = Math.min(prim(val, I), prim(o.max, I));
        return setvar(I, key, val, { index: o.index, results: o.results, withMsg: o.withMsg, dryRun: o.dryRun, scope: o.outscope, flags: 'n' });
    };

    // delvar：照 variables.ts removeVariable（不给 index = 删整个变量；给了 = 从数组 / 对象里删一项）
    const delvar = (I, key, index, options, forced) => {
        const o = { ...readOpts(options, SET_FIELDS), ...(forced ? { scope: forced } : {}) };
        if (index === undefined || index === null) return setvar(I, key, undefined, o);
        const cur = getvar(I, key, o);
        if (Array.isArray(cur)) {
            I.charge(cur.length * 8);
            const at = cur.indexOf(index);
            if (at === -1) return undefined;
            const copy = cur.slice();
            copy.splice(at, 1);
            return setvar(I, key, copy, o);
        }
        if (isPlainObj(cur)) {
            const copy = { ...cur };
            const k = toKey(prim(index, I), I);
            if (!UNSAFE.has(k)) delete copy[k];
            return setvar(I, key, copy, o);
        }
        if (typeof cur === 'string' && typeof index === 'string' && cur.includes(index)) throw new TplRuntime('delvar：扩展里字符串变量删子串会报错（字符串没有 splice）');
        return undefined;
    };

    // insvar：照 variables.ts insertVariable
    const insvar = (I, key, value, index, options, forced) => {
        const o = { ...readOpts(options, SET_FIELDS), ...(forced ? { scope: forced } : {}) };
        const cur = getvar(I, key, o);
        if (Array.isArray(cur)) {
            const copy = cur.slice();
            checkLen(copy.length + 1);
            if (index === undefined || index === null) copy.push(value);
            else { const n = Number(prim(index, I)); copy.splice(n < 0 ? copy.length + n : n, 0, value); }
            return setvar(I, key, copy, o);
        }
        if (isPlainObj(cur) && index !== undefined && index !== null) {
            const k = toKey(prim(index, I), I);
            const exists = Object.hasOwn(cur, k);
            if (typeof o.flags === 'string' && o.flags.includes('nx') && exists) return undefined;
            if (typeof o.flags === 'string' && o.flags.includes('xx') && !exists) return undefined;
            const copy = { ...cur };
            putData(copy, k, value);
            return setvar(I, key, copy, o);
        }
        if (typeof cur === 'string') {
            if (index === undefined || index === null) return setvar(I, key, checkStr(cur + toStr(value, I)), o);
            throw new TplRuntime('insvar：扩展里往字符串变量的某个位置插入会报错（字符串没有 splice）');
        }
        return undefined;
    };

    // patchVariables：照 json-patch.ts（RFC 6902 的 add / replace / remove / move / copy / test，外加 set / assign 当 replace；/a/- = 追加）
    const patchVariables = (I, key, change, options) => {
        const o = readOpts(options, SET_FIELDS);
        const doc = getvar(I, key, o);
        let patches = change;
        if (typeof change === 'string') { I.charge(change.length * 4); patches = JSON.parse(checkStr(change)); }
        if (!Array.isArray(patches)) throw new TplRuntime('patchVariables 要的是 JSON Patch 数组');
        const pointer = p => {
            const s = toKey(prim(p, I), I);
            if (s === '') return [];
            if (s[0] !== '/') throw new TplRuntime('JSON Pointer 必须以 / 开头');
            I.charge(s.length);
            const segs = s.slice(1).split('/');
            if (segs.length > LIMITS.dataDepth) throw new TplLimit('JSON Pointer 太深');
            return segs.map(x => x.replace(/~1/g, '/').replace(/~0/g, '~'));
        };
        // 这一次 patch 造出来的东西共用一份规模上限（节点数、字数）：原文拷一份、每条 add 的值、每条 copy 拷的那份都从里面扣，
        // 所以「拷一份再拷进自己」翻倍几次就会撞上限（这一块没算成），不会把内存撑爆
        const ch = batchCharge(I);
        const cap = { nodes: LIMITS.valueNodes, bytes: LIMITS.valueBytes };
        let out = toData(doc, I);
        if (!isData(out)) out = {};
        const original = out;
        out = copyData(out, ch, cap);
        for (const p of patches) {
            I.step();
            if (!isPlainObj(p)) continue;
            const op = toKey(prim(p.op, I), I);
            const path = pointer(p.path);
            const val = toData(p.value, I);
            if (op === 'set' || op === 'assign' || op === 'add' || op === 'replace') {
                measureData(val, ch, cap);
                if (path.at(-1) === '-') { const parent = path.length > 1 ? getDataPath(out, path.slice(0, -1)) : out; if (Array.isArray(parent)) { checkLen(parent.length + 1); parent.push(val); } } else if (path.length) setDataPath(out, path, val);
            } else if (op === 'remove') { if (path.length) unsetDataPath(out, path); } else if (op === 'move' || op === 'copy') {
                const from = pointer(p.from);
                const v = getDataPath(out, from);
                if (v === undefined) continue;
                if (op === 'move') unsetDataPath(out, from);
                if (path.length) setDataPath(out, path, op === 'copy' ? copyData(v, ch, cap) : v);
            } else if (op === 'test') {
                if (!eqData(getDataPath(out, path), val, I)) { out = original; break; }
            }
        }
        return setvar(I, key, out, o);
    };

    // findVariables(key?, 楼号 = 聊天长度)：楼号之前最近一个有变量（且 key 那条路径有值）的楼的变量；没有 = 初始变量（空）
    const findVariables = (I, key, mesId) => {
        const end = mesId === undefined ? chat.length : Number(prim(mesId, I));
        for (let i = Math.min(end, chat.length) - 1; i >= 0; i--) {
            I.step();
            const v = msgView(i);
            if (v === null || v === undefined) continue;
            if (key !== undefined && key !== null) { const g = get(v, key, null, I); if (g === null || g === undefined) continue; }
            return copyData(v, batchCharge(I), bigCap());
        }
        return {};
    };

    // ── 读世界书 / 卡 / 预设（照 ejs.ts boundedReadWorldinfo / boundedCharDef / boundedPresetPrompt / boundedEvalTemplate） ──
    /** 取到的内容当模板再算一遍：带上 data 里的名字；嵌套深度、自己引用自己、总次数都有上限；里面有块没算成 = 整个调用失败（同扩展：报错往外抛） */
    const nested = (I, text, extra, who, stackKey) => {
        const nest = (I.nest ?? 0) + 1;
        if (nest > LIMITS.nest) throw new TplLimit(`${who}：嵌套太深（超过 ${LIMITS.nest} 层）`);
        const stack = I.stack ?? [];
        if (stackKey && stack.includes(stackKey)) throw new TplLimit(`${who}：条目引用了自己（${stack.length} 层之前）`);
        I.budget.nested = (I.budget.nested ?? 0) + 1;
        if (I.budget.nested > LIMITS.nestedCalls) throw new TplLimit(`一次拼装里 getwi / getchr / getprp / evalTemplate 调用太多次（超过 ${LIMITS.nestedCalls}）`);
        const g = new Map(globals);
        for (const [k, v] of extra) if (!BAD_KEYS.has(k)) g.set(k, v);
        const r = evaluateTemplate(text, { globals: g, session }, { budget: I.budget, deadline: I.deadline, nest, stack: stackKey ? [...stack, stackKey] : stack });
        if (r.failures.length) throw new TplRuntime(`${who} 取到的内容里有 ${r.failures.length} 块模板没能算（${r.failures[0].reason}）`);
        return r.text;
    };
    const dataPairs = d => (isPlainObj(d) ? Object.keys(d).map(k => [k, dataProp(d, k)]) : []);
    const getwi = (I, a0, a1, a2) => {
        let book = '';
        let title;
        let data;
        if (a1 === undefined || isPlainObj(a1)) { title = a0; data = a1; } else { book = a0 === null || a0 === undefined ? '' : toKey(prim(a0, I), I); title = a1; data = a2; }
        const entries = typeof readers.entries === 'function' ? readers.entries() : [];
        const byTitle = e => {
            if (typeof title === 'number') return e.uid === title;
            const t = toKey(prim(title, I), I);
            const c = String(e.comment ?? '');
            I.charge(c.length);
            return c === t || (t !== '' && c.includes(t));
        };
        // 先在指定的书（不指定 = 全部生效的书，卡自带的那本在前）里按标题 / uid 找
        const pool = book ? entries.filter(e => e?.book === book) : entries;
        const hit = pool.find(e => { I.step(); return byTitle(e); });
        if (!hit) return '';
        const body = sub(parseStDecorators(String(hit.content ?? '')).content);
        const wi = { world: hit.book ?? '', comment: String(hit.comment ?? ''), uid: hit.uid, content: String(hit.content ?? ''), key: Array.isArray(hit.key) ? [...hit.key] : [] };
        return nested(I, body, [...dataPairs(data), ['world_info', wi]], `getwi「${wi.comment || wi.uid}」`, `${hit.book ?? ''}\u0000${hit.uid}`);
    };
    const getchr = (I, name, template, data) => {
        const c = typeof readers.card === 'function' ? readers.card() : null;
        if (!c) return '';
        const want = name === undefined || name === null || name === '' ? null : toKey(prim(name, I), I);
        if (want !== null && want !== String(c.name ?? '')) return '';   // 只给当前这张卡
        const d = charDefine(c);
        if (template === undefined || template === null) return sub(defaultCharText(d));
        return sub(nested(I, toKey(prim(template, I), I), [...dataPairs(data), ...Object.entries(d), ['chara_name', d.name]], 'getchr', null));
    };
    const getprp = (I, name, data) => {
        const prompts = typeof readers.presetPrompts === 'function' ? readers.presetPrompts() : [];
        const want = toKey(prim(name, I), I);
        const p = prompts.find(x => { I.step(); const n = String(x?.name ?? ''); return n === want || (want !== '' && n.includes(want)); });
        if (!p || !p.content) return '';
        return sub(nested(I, String(p.content), [...dataPairs(data), ['prompt_name', want]], `getprp「${want}」`, `prompt\u0000${p.identifier ?? want}`));
    };
    const evalTpl = (I, content, data) => sub(nested(I, toKey(prim(content, I), I), dataPairs(data), 'evalTemplate', null));

    const lastIdx = pred => { for (let i = chat.length - 1; i >= 0; i--) if (pred(chat[i])) return i; return -1; };
    const lastUserId = lastIdx(m => m?.role === 'user');
    const lastCharId = lastIdx(m => m?.role !== 'user' && m?.hidden !== true);

    const scoped = (name, f) => [name, fn(name, f)];
    const globals = new Map([
        ...BASE_GLOBALS,
        ['variables', cache],
        scoped('getvar', (args, I) => getvar(I, args[0], args[1])),
        scoped('getLocalVar', (args, I) => getvar(I, args[0], args[1], 'local')),
        scoped('getGlobalVar', (args, I) => getvar(I, args[0], args[1], 'global')),
        scoped('getMessageVar', (args, I) => getvar(I, args[0], args[1], 'message')),
        scoped('setvar', (args, I) => setvar(I, args[0], args[1], args[2])),
        scoped('setLocalVar', (args, I) => setvar(I, args[0], args[1], args[2], 'local')),
        scoped('setGlobalVar', (args, I) => setvar(I, args[0], args[1], args[2], 'global')),
        scoped('setMessageVar', (args, I) => setvar(I, args[0], args[1], args[2], 'message')),
        scoped('incvar', (args, I) => incvar(I, args[0], args[1], args[2], null, 1)),
        scoped('incLocalVar', (args, I) => incvar(I, args[0], args[1], args[2], 'local', 1)),
        scoped('incGlobalVar', (args, I) => incvar(I, args[0], args[1], args[2], 'global', 1)),
        scoped('incMessageVar', (args, I) => incvar(I, args[0], args[1], args[2], 'message', 1)),
        scoped('decvar', (args, I) => incvar(I, args[0], args[1], args[2], null, -1)),
        scoped('decLocalVar', (args, I) => incvar(I, args[0], args[1], args[2], 'local', -1)),
        scoped('decGlobalVar', (args, I) => incvar(I, args[0], args[1], args[2], 'global', -1)),
        scoped('decMessageVar', (args, I) => incvar(I, args[0], args[1], args[2], 'message', -1)),
        scoped('delvar', (args, I) => delvar(I, args[0], args[1], args[2])),
        // 文档写的是 delLocalVar(key, index, options)；扩展代码里这几个别名其实把 options 当成了 index 传（像是笔误），这里照文档
        scoped('delLocalVar', (args, I) => delvar(I, args[0], args[1], args[2], 'local')),
        scoped('delGlobalVar', (args, I) => delvar(I, args[0], args[1], args[2], 'global')),
        scoped('delMessageVar', (args, I) => delvar(I, args[0], args[1], args[2], 'message')),
        scoped('insvar', (args, I) => insvar(I, args[0], args[1], args[2], args[3])),
        scoped('insertLocalVar', (args, I) => insvar(I, args[0], args[1], args[2], args[3], 'local')),
        scoped('insertGlobalVar', (args, I) => insvar(I, args[0], args[1], args[2], args[3], 'global')),
        scoped('insertMessageVar', (args, I) => insvar(I, args[0], args[1], args[2], args[3], 'message')),
        scoped('patchVariables', (args, I) => patchVariables(I, args[0], args[1], args[2])),
        scoped('findVariables', (args, I) => findVariables(I, args[0], args[1])),
        scoped('getwi', (args, I) => getwi(I, args[0], args[1], args[2])),
        scoped('getWorldInfo', (args, I) => getwi(I, args[0], args[1], args[2])),
        scoped('getchr', (args, I) => getchr(I, args[0], args[1], args[2])),
        scoped('getchar', (args, I) => getchr(I, args[0], args[1], args[2])),
        scoped('getChara', (args, I) => getchr(I, args[0], args[1], args[2])),
        scoped('getprp', (args, I) => getprp(I, args[0], args[1])),
        scoped('getpreset', (args, I) => getprp(I, args[0], args[1])),
        scoped('getPresetPrompt', (args, I) => getprp(I, args[0], args[1])),
        scoped('evalTemplate', (args, I) => evalTpl(I, args[0], args[1])),
        ['print', fn('print', (args, I) => { for (const a of args) I.emitValue(a); return undefined; })],
        ['userName', user], ['charName', char], ['assistantName', char],
        ['lastUserMessageId', lastUserId], ['lastUserMessage', lastUserId >= 0 ? String(chat[lastUserId].content ?? '') : ''],
        ['lastCharMessageId', lastCharId], ['lastCharMessage', lastCharId >= 0 ? String(chat[lastCharId].content ?? '') : ''],
        ['lastMessageId', chat.length - 1],
        ['runType', 'generate'], ['generateType', 'normal'], ['isDryRun', false],
        ['message_id', undefined], ['swipe_id', undefined], ['is_last', undefined], ['is_user', undefined], ['is_system', undefined], ['name', undefined],
    ]);
    return { globals, session };
}

/**
 * @@if 的条件：照扩展的做法拼成 `<%- !!(条件) %>` 算一次。'true' / 'false' / null（没算成）。
 * 扩展里没算成时按「不排除」处理（evalTemplateHandler 返回 null，null === 'false' 为假）。
 */
export function evaluateCondition(expr, env, opts = {}) {
    const r = evaluateTemplate(`<%- !!(${expr}) %>`, env, opts);
    if (r.failures.length) return null;
    return r.text === 'true' ? true : r.text === 'false' ? false : null;
}

// ═════════════════════════════ 世界书条目的装饰器（@@xxx） ═════════════════════════════

/** ST-Prompt-Template 认得的装饰器（worldinfo.ts KNOWN_DECORATORS） */
export const PT_DECORATORS = new Set(['@@activate', '@@dont_activate', '@@message_formatting', '@@generate_before', '@@generate_after',
    '@@render_before', '@@render_after', '@@dont_preload', '@@initial_variables', '@@always_enabled', '@@only_preload', '@@preload',
    '@@iframe', '@@preprocessing', '@@if', '@@private']);
/** 认得、但我们不支持的（这些条目的功能没实现） */
// （@@generate_before / @@generate_after / @@always_enabled 第二批起支持了；剩下的都是渲染侧或「打开聊天时预加载」那一路）
export const UNSUPPORTED_DECORATORS = new Set(['@@message_formatting', '@@render_before', '@@render_after',
    '@@dont_preload', '@@initial_variables', '@@only_preload', '@@preload', '@@iframe']);

/**
 * ST-Prompt-Template 的装饰器解析（worldinfo.ts parseDecorators）：开头连续的 @@ 行，每行「@@名字 参数」（第一个空格分开），
 * 不认识的名字丢掉；@@@ 开头的行是转义——前面没有不认识的行时到此为止（这行留在正文里）。
 * @returns {{decorators: {name: string, arg: string}[], content: string}}
 */
export function parsePtDecorators(content) {
    content = String(content ?? '');
    if (!content.startsWith('@@')) return { decorators: [], content };
    const decorators = [];
    let lineStart = 0;
    let fallbacked = false;
    while (lineStart < content.length && content.startsWith('@@', lineStart)) {
        let lineEnd = content.indexOf('\n', lineStart);
        if (lineEnd === -1) lineEnd = content.length;
        let line = content.substring(lineStart, lineEnd);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const escaped = line.startsWith('@@@');
        if (escaped && !fallbacked) break;
        const cand = escaped ? line.substring(1) : line;
        const sp = cand.indexOf(' ');
        const name = sp === -1 ? cand : cand.substring(0, sp);
        if (PT_DECORATORS.has(name)) { decorators.push({ name, arg: sp === -1 ? '' : cand.substring(sp + 1) }); fallbacked = false; } else fallbacked = true;
        if (lineEnd === content.length) { lineStart = content.length; break; }
        lineStart = lineEnd + 1;
    }
    return { decorators, content: content.slice(lineStart) };
}

/**
 * 酒馆自己的装饰器处理（world-info.js parseDecorators，1.19.0 L4652）：内容以 @@ 开头时，开头连续的 @@ 行【全部】从正文里拿掉
 * （认识的只有 @@activate / @@dont_activate，收进 decorators；@@@ 开头的行在前面没有不认识的行时直接跳过）；一行非 @@ 的都没有时正文不变。
 * @returns {{decorators: string[], content: string}}
 */
export function parseStDecorators(content) {
    content = String(content ?? '');
    if (!content.startsWith('@@')) return { decorators: [], content };
    const known = d => { const x = d.startsWith('@@@') ? d.substring(1) : d; return x.startsWith('@@activate') || x.startsWith('@@dont_activate'); };
    const lines = content.split('\n');
    const decorators = [];
    let out = content;
    let fallbacked = false;
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l.startsWith('@@')) {
            if (l.startsWith('@@@') && !fallbacked) continue;
            if (known(l)) { decorators.push(l.startsWith('@@@') ? l.substring(1) : l); fallbacked = false; } else fallbacked = true;
        } else { out = lines.slice(i).join('\n'); break; }
    }
    return { decorators, content: out };
}

const SPECIAL_COMMENT = c => c.includes('[InitialVariables]') || c.includes('@INJECT') || c.includes('[GENERATE:') || c.includes('[RENDER:');
const SPECIAL_DECOS = ['@@initial_variables', '@@only_preload', '@@generate_after', '@@generate_before', '@@render_after', '@@render_before'];

/**
 * 生成侧特殊条目的种类（扩展 handler.ts evaluateWIEntities 的筛法：标题以 [GENERATE:…] 开头，或带 @@generate_before / @@generate_after）。
 * 带楼号的只认标题写法（@@generate_before 0 这种带参数的装饰器，扩展按名字比，等于不带楼号的那种）。不是生成侧 = null
 * @returns {{kind: 'before'|'after', idx?: number}|null}
 */
function generateKindOf(comment, has) {
    if (comment.startsWith('[GENERATE:BEFORE]')) return { kind: 'before' };
    if (comment.startsWith('[GENERATE:AFTER]')) return { kind: 'after' };
    const m = /^\[GENERATE:(\d+):(BEFORE|AFTER)\]/.exec(comment);
    if (m) return { kind: m[2] === 'BEFORE' ? 'before' : 'after', idx: Number(m[1]) };
    if (has('@@generate_before')) return { kind: 'before' };
    if (has('@@generate_after')) return { kind: 'after' };
    return null;
}

/**
 * 世界书条目在扫描之前的处理（扩展的 WORLDINFO_ENTRIES_LOADED 处理 + 酒馆自己的装饰器），返回给扫描用的条目列表。
 * 不需要动的条目原样（同一个对象）留在列表里；一个都不用动时返回的就是传进来的数组——不用模板的卡逐字节不变。
 *   1. 「特殊条目」（标题含 [GENERATE: / [RENDER: / [InitialVariables] / @INJECT，或带 @@generate_* / @@render_* / @@only_preload / @@initial_variables）：
 *      扩展把它们从普通扫描里拿走、自己另外处理。那些功能我们没做，所以只拿走（记进 removed，原因 'special'）。
 *   2. 开着的条目带 @@if 条件：算出来是假 → 拿走（'if'）；没算成 → 照扩展的规矩留着（记进 ifUnknown）。
 *   3. 开着的条目是「预处理」（@@preprocessing 或标题含 [Preprocessing]）：正文先做宏替换再算模板，关键词里有模板的也算；算完的文字拿去扫描。
 *      （扩展说的「双重处理」：之后拼进提示词时还会再过一次宏和模板，通常已经没有标签了。）
 *   4. 开着的条目带 @@private：正文包进 <%{%> … <%}%>，自己的 const / let 不和同一条消息里别的条目撞名。
 *   5. 内容以 @@ 开头的：开头的 @@ 行一律从正文拿掉（酒馆就这样）；@@activate = 当常驻激活，@@dont_activate = 不激活。
 * @param {object[]} entries  世界书条目（原对象，不会被改）
 * @param {{evaluate?: (text: string) => {text: string, failures: object[]}, condition?: (expr: string) => boolean|null, substitute?: (text: string) => string}} hooks
 *   evaluate 不给 = 只去掉模板块（stripTemplate），condition 不给 = 条件一律当没算成
 * @returns {{entries: object[], removed: {entry: object, why: 'special'|'if'}[], ifUnknown: object[], preprocessed: {entry: object, failures: object[]}[],
 *            unsupported: {entry: object, names: string[]}[]}}
 */
export function prepareWorldEntries(entries, hooks = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const out = [];
    const res = { entries: list, removed: [], ifUnknown: [], preprocessed: [], unsupported: [], special: [] };
    const evaluate = hooks.evaluate ?? (text => { const r = stripTemplate(text); return { text: r.text, failures: r.removed ? [{ kind: 'stripped', reason: '去掉了模板块' }] : [] }; });
    const sub = hooks.substitute ?? (t => t);
    let changed = false;
    for (const e of list) {
        const content = typeof e?.content === 'string' ? e.content : '';
        const comment = typeof e?.comment === 'string' ? e.comment : '';
        const pre = comment.includes('[Preprocessing]');
        if (!content.startsWith('@@') && !pre && !SPECIAL_COMMENT(comment)) { out.push(e); continue; }
        const pt = parsePtDecorators(content);
        const has = n => pt.decorators.some(d => d.name === n);
        changed = true;
        if (SPECIAL_COMMENT(comment) || SPECIAL_DECOS.some(has)) {
            // 生成侧的特殊条目（[GENERATE:BEFORE] / [GENERATE:AFTER] / [GENERATE:n:BEFORE] / [GENERATE:n:AFTER]、@@generate_before / @@generate_after）：
            // 扩展默认设置下「特殊条目关着才生效」（invert_enabled 默认开），@@always_enabled 的不管开关。生效的交给最后那一遍注入（template-pass.js）
            const gen = generateKindOf(comment, has);
            const used = !!gen && (has('@@always_enabled') || e.disable === true);
            if (used) {
                const ifDeco2 = pt.decorators.find(d => d.name === '@@if');
                res.special.push({ entry: { ...e, content: pt.content }, ...gen, ...(ifDeco2 ? { cond: ifDeco2.arg } : {}) });
            }
            res.removed.push({ entry: e, why: 'special', ...(gen ? { gen: gen.kind, used } : {}) });
            continue;
        }
        const unsupported = pt.decorators.map(d => d.name).filter(n => UNSUPPORTED_DECORATORS.has(n));
        if (unsupported.length) res.unsupported.push({ entry: e, names: [...new Set(unsupported)] });
        const ifDeco = pt.decorators.find(d => d.name === '@@if');
        if (!e.disable && ifDeco) {
            const ok = hooks.condition ? hooks.condition(ifDeco.arg) : null;
            if (ok === false) { res.removed.push({ entry: e, why: 'if' }); continue; }
            if (ok === null) res.ifUnknown.push(e);
        }
        const st = parseStDecorators(content);
        const copy = { ...e };
        if (!e.disable && (pre || has('@@preprocessing'))) {
            const r = evaluate(sub(pt.content));
            copy.content = parseStDecorators(r.text).content;
            const keyOf = list2 => (Array.isArray(list2) ? list2.map(k => {
                if (typeof k !== 'string' || !k.includes('<%')) return k;
                const kr = evaluate(k);
                r.failures.push(...kr.failures);
                return kr.text;
            }) : list2);
            copy.key = keyOf(e.key);
            copy.keysecondary = keyOf(e.keysecondary);
            res.preprocessed.push({ entry: copy, failures: r.failures });
        } else if (!e.disable && has('@@private')) {
            copy.content = `<%{%>${pt.content}<%}%>`;
        } else copy.content = st.content;
        // @@activate：酒馆（L4875）和扩展都当「强制激活」；@@dont_activate：酒馆（L4881）不激活
        const activate = st.decorators.includes('@@activate') || (has('@@activate') && !has('@@dont_activate'));
        if (activate) copy.constant = true;
        else if (st.decorators.includes('@@dont_activate') || has('@@dont_activate')) copy.disable = true;
        out.push(copy);
    }
    if (changed) res.entries = out;
    return res;
}
