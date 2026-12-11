// 一个很小的 YAML 输出器（只写不读）：给酒馆助手的 {{format_<作用域>_variable::路径}} 宏用（macros.js substituteMacroLike）。
// 纯函数，浏览器和 Node 都能加载（test/yaml-dump.test.mjs）。
//
// 酒馆助手那边用的是 yaml 库（eemeli/yaml，v2）的 YAML.stringify(值, {blockQuote: 'literal'})；带 _quoted 的版本另加
// {defaultKeyType: 'PLAIN', defaultStringType: 'QUOTE_DOUBLE'}。这里照 yaml v2 的默认输出规则自己写了一遍（只学规则，没搬代码）：
//   · 缩进 2 格；数组挂在键下面时也缩进 2 格（indentSeq: true）：
//       键:
//         - 1
//   · 空对象 {}、空数组 []；对象里值是 undefined 的键不输出；数组里的 undefined 写 null。
//   · 数字：NaN → .nan、Infinity → .inf、-Infinity → -.inf、-0 → -0，其余同 JSON。
//   · 字符串：能写成「不带引号」就不带（plain）。下面几种要加引号：空串；以 - ? : , [ ] { } # & * ! | > ' " % @ ` 或空白开头；
//     含「: 」「 #」；以空白或冒号结尾；整个串看起来像 null / true / 数字（"123"、"1e3"、"0x1F"、".inf"……）；
//     某一行以 ---、... 或 % 开头。加引号时默认双引号；串里只有双引号没有单引号时改用单引号（yaml 的 singleQuote: null 规则）。
//   · 多行字符串用「字面块」（blockQuote: 'literal'）：|- 结尾没换行、| 结尾一个换行、|+ 结尾多个换行；第一行以空格开头时加缩进标记 |2-。
//   · 键：同上面的字符串规则，只是键里有换行时一律双引号。
// 和 yaml 库【不一样】的地方（有意简化）：
//   · 不折行。yaml 库默认 lineWidth: 80，超过 80 字的「不带引号」和「双引号」字符串会在空格处折成多行（YAML 语义上是同一个串）；
//     这里一律写成一行。中文这种没有空格的长串 yaml 库本来也折不了，所以多数时候结果相同。
//   · 超长键（> 1024 字）yaml 会写成 `? 键` 的形式，这里不做。
//   · 只认 JSON 那几种值（对象、数组、字符串、数字、布尔、null）；别的（函数等）当 null。

const PLAIN_BAD = /^[\n\t ,[\]{}#&*!|>'"%@`]|^[?-]$|^[?-][ \t]|[\n:][ \t]|[ \t]\n|[\n\t ]#|[\n\t :]$/;
// yaml 1.2 core schema 里会被读成「不是字符串」的写法：这样的串必须加引号，读回来才还是字符串
const CORE_TAGS = [
    /^(?:~|[Nn]ull|NULL)?$/,
    /^(?:[Tt]rue|TRUE|[Ff]alse|FALSE)$/,
    /^0o[0-7]+$/,
    /^[-+]?[0-9]+$/,
    /^0x[0-9a-fA-F]+$/,
    /^(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)$/,
    /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+$/,
    /^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*)$/,
];
const DOC_MARKER = /^(%|---|\.\.\.)/m;

const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 双引号串：\ " 和控制字符转义 */
function doubleQuoted(s) {
    let out = '"';
    for (const ch of s) {
        const c = ch.codePointAt(0);
        if (ch === '"') out += '\\"';
        else if (ch === '\\') out += '\\\\';
        else if (ch === '\n') out += '\\n';
        else if (ch === '\t') out += '\\t';
        else if (ch === '\r') out += '\\r';
        else if (ch === '\b') out += '\\b';
        else if (ch === '\f') out += '\\f';
        else if (c === 0) out += '\\0';
        else if (c === 7) out += '\\a';
        else if (c === 0x1b) out += '\\e';
        else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, '0')}`;
        else if (c === 0x85) out += '\\N';
        else if (c === 0xa0) out += '\\_';
        else if (c === 0x2028) out += '\\L';
        else if (c === 0x2029) out += '\\P';
        else out += ch;
    }
    return out + '"';
}

function quoted(s) {
    const hasD = s.includes('"');
    const hasS = s.includes("'");
    if (hasD && !hasS && !s.includes('\n')) return `'${s}'`;
    return doubleQuoted(s);
}

/** 字面块（|）。indent：块内每行前面的缩进 */
function literalBlock(value, indent) {
    if (!indent && DOC_MARKER.test(value)) indent = '  ';
    // 结尾的空白决定「保留几个换行」
    let endStart = value.length;
    while (endStart > 0 && '\n\t '.includes(value[endStart - 1])) endStart--;
    let end = value.substring(endStart);
    const endNl = end.indexOf('\n');
    let chomp;
    if (endNl === -1) chomp = '-';
    else if (value === end || endNl !== end.length - 1) chomp = '+';
    else chomp = '';
    if (end) {
        value = value.slice(0, -end.length);
        if (end[end.length - 1] === '\n') end = end.slice(0, -1);
        end = end.replace(/\n+(?!\n|$)/g, `$&${indent}`);
    }
    // 开头的空白决定要不要缩进标记
    let startWithSpace = false;
    let startEnd = 0;
    let startNl = -1;
    for (; startEnd < value.length; startEnd++) {
        const ch = value[startEnd];
        if (ch === ' ') startWithSpace = true;
        else if (ch === '\n') startNl = startEnd;
        else break;
    }
    let start = value.substring(0, startNl < startEnd ? startNl + 1 : startEnd);
    if (start) {
        value = value.substring(start.length);
        start = start.replace(/\n+/g, `$&${indent}`);
    }
    const header = (startWithSpace ? (indent ? '2' : '1') : '') + chomp;
    value = value.replace(/\n+/g, `$&${indent}`);
    return `|${header}\n${indent}${start}${value}${end}`;
}

/** 一个字符串标量。key：它是键（implicit key）；indent：如果写成字面块，块内的缩进 */
function stringScalar(s, { key = false, indent = '', quote = false } = {}) {
    if (quote && !key) return doubleQuoted(s);
    if (key && s.includes('\n')) return doubleQuoted(s);
    if (!s || PLAIN_BAD.test(s)) {
        return key || !s.includes('\n') ? quoted(s) : literalBlock(s, indent);
    }
    if (!key && s.includes('\n')) return literalBlock(s, indent);
    if (DOC_MARKER.test(s)) return quoted(s);
    if (CORE_TAGS.some(re => re.test(s))) return quoted(s);
    return s;
}

function numberScalar(n) {
    if (Number.isNaN(n)) return '.nan';
    if (!Number.isFinite(n)) return n < 0 ? '-.inf' : '.inf';
    if (Object.is(n, -0)) return '-0';
    return JSON.stringify(n);
}

const isEmptyColl = v => (Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0);
const isColl = v => Array.isArray(v) || isPlainObj(v);
const mapEntries = obj => Object.keys(obj).filter(k => obj[k] !== undefined && typeof obj[k] !== 'function').map(k => [k, obj[k]]);

/** 写在「键: 」或「- 」后面的那一段（标量或空集合） */
function inlineValue(v, childIndent, o) {
    if (v === null || v === undefined || typeof v === 'function') return 'null';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') return numberScalar(v);
    if (typeof v === 'string') return stringScalar(v, { indent: childIndent, quote: o.quote });
    if (Array.isArray(v)) return '[]';
    return '{}';
}

function deeper(o) {
    if (++o.depth > o.maxDepth) throw new Error(`数据嵌套太深（超过 ${o.maxDepth} 层）`);
}

function renderMap(obj, indent, o) {
    deeper(o);
    const lines = [];
    for (const [k, v] of mapEntries(obj)) {
        const ks = stringScalar(k, { key: true });
        if (isColl(v) && !isEmptyColl(v)) {
            lines.push(`${indent}${ks}:\n${Array.isArray(v) ? renderSeq(v, `${indent}  `, o) : renderMap(v, `${indent}  `, o)}`);
        } else {
            lines.push(`${indent}${ks}: ${inlineValue(v, `${indent}  `, o)}`);
        }
    }
    o.depth--;
    return lines.join('\n');
}

function renderSeq(arr, indent, o) {
    deeper(o);
    const out = arr.map(v => {
        if (isColl(v) && !isEmptyColl(v)) {
            const inner = Array.isArray(v) ? renderSeq(v, `${indent}  `, o) : renderMap(v, `${indent}  `, o);
            return `${indent}- ${inner.slice(indent.length + 2)}`;
        }
        return `${indent}- ${inlineValue(v, `${indent}  `, o)}`;
    }).join('\n');
    o.depth--;
    return out;
}

/**
 * 值 → YAML 文本（以换行结尾，同 yaml 库）。
 * @param {any} value
 * @param {{quote?: boolean, maxDepth?: number}} [opts]  quote：所有字符串值都写成双引号（酒馆助手 format_…_variable_quoted；键照常）；
 *   maxDepth：嵌套超过这么多层就抛错（默认 200，不让递归把栈撑爆）
 * @returns {string}
 */
export function dumpYaml(value, opts = {}) {
    const o = { quote: opts.quote === true, depth: 0, maxDepth: opts.maxDepth ?? 200 };
    if (isColl(value) && !isEmptyColl(value)) {
        return `${Array.isArray(value) ? renderSeq(value, '', o) : renderMap(value, '', o)}\n`;
    }
    return `${inlineValue(value, '', o)}\n`;
}
