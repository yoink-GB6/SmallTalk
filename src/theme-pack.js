// 主题文件（导出 / 导入，2026-12-17）：纯函数——打包、解包、清洗、改写选择器前缀、合并备份。不碰 DOM、不碰存储、不导入任何 ui 模块，单元测试直接跑。
// 契约见 src/types.js「补记：主题文件（导出 / 导入）」；界面在 src/ui/theme-pack-ui.js，运行时挂样式在 src/ui/theme.js。
//
// 一个主题 = 一个 .juttu-theme.json 文件：登记信息（名字、桌面模式、装饰图挑选规则）+ 两段样式文本 + 用到的图（内嵌成 data URL 的表）。不带任何脚本。
//   css      ：进 @layer juttu-theme 的那部分（不带 @layer 外壳）——和自带主题文件 themes/<id>/theme.css 里 @layer juttu-theme { … } 的内容一样；
//   cssOuter ：层外那部分（自带主题文件末尾的「层外」一节：带 !important 的声明。进了层的 !important 会压过卡 / 全局美化的 !important，所以留在层外）。
//     别人的文件把 !important 写在 css 里的，导入时替它挪到 cssOuter（hoistImportant，2026-12-17）。
//   preview  ：可选，样式页列表的预览图 {light?, dark?}（图片 data URL；自带主题导出时带上 themes/previews/ 那两张小截图）。
//   图在样式里写成 url("img:<名字>")，名字是 images 表的键。为什么不直接把 data URL 写进样式：同一张图常用好几次（señorita 的星体用了四处），
//   表里存一份就够；真正挂到页面上时（resolveThemeText）才换成 data URL——data URL 在哪张表里、哪个变量里用都指向同一张图，
//   顺带解决了自带主题"变量里的相对 url 按用到它的那张表解析"的老麻烦。
//
// 清洗只做最基本的（用户定的：别过度做安全，只守住 key；CSS 本身读不到 key）：
//   · 去掉 @import；url() 只留 data:、#片段 和文件里内嵌的 img:<名字>，别的（外链、相对路径）换成 none——保证离线可用、不往外发请求；
//     image-set() / src() 里直接写的字符串地址同样处理。判断前先按 CSS 规则解转义（u\72 l( 也是 url）。
//   · 括号必须配对、注释和引号必须闭合：挂到页面上时样式外面要套一层 @layer juttu-theme { … }，一个多余的 } 或没闭合的 ( 会让后面的规则跑出层
//     （跑出层 = 和卡的样式平起平坐）；不配对就整个文件拒绝。
//   · 只认下面列出的字段，别的（脚本之类）一律忽略。大小有上限（LIMITS），超了拒绝并说明。
//   导入的文字只当样式文本：挂页面用 <style>.textContent、Clippings 原貌用 CSSStyleSheet.replaceSync，从不当脚本执行、不拼进 HTML。

/** 文件里的格式标记（内部标识，和备份的 smalltalk-backup 一样不改名） */
export const THEME_FORMAT = 'smalltalk-theme';
export const THEME_VERSION = 1;
/** 导出文件的扩展名（用户看得到，写 Juttu） */
export const THEME_FILE_EXT = '.juttu-theme.json';
/** 存储键前缀：一套导入的主题一条记录 theme:<id>（data-inventory.js STORE_KEYS.theme） */
export const THEME_KEY_PREFIX = 'theme:';
export const themeKey = id => THEME_KEY_PREFIX + id;
/** 导入的主题 id 一律以 u- 开头：自带主题的 id 不许以它开头（src/themes.js 有说明），所以永远撞不上；index.html 的内联脚本也靠这个前缀认出"导入的" */
export const IMPORTED_PREFIX = 'u-';
const IMPORTED_RE = /^u-[a-z0-9_-]{1,30}$/;
export const isImportedThemeId = id => typeof id === 'string' && IMPORTED_RE.test(id);

export const LIMITS = Object.freeze({
    fileBytes: 20 * 1024 * 1024,   // 整个文件
    cssChars: 3_000_000,           // css、cssOuter 各自
    images: 64,                    // 图的张数
    decoImages: 32,                // 装饰图清单的项数
    nameChars: 40,                 // 主题名
});

const DESKS = ['plain', 'joined', 'panels'];
const FITS = ['corner', 'width'];
const MODES = ['light', 'dark'];
const POSES = ['left', 'right'];
export const IMG_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/;   // images 表的键名（「新增样式」窗口加图时按它起名，theme-tryon-format.js）
// 表里的图只收 base64 的 data URL，类型限图片和字体（字体给 @font-face 用）
export const DATA_URL_RE = /^data:(image\/(?:png|jpeg|gif|webp|avif|svg\+xml)|font\/(?:woff2?|ttf|otf));base64,[A-Za-z0-9+/]*={0,2}$/;
// 预览图（preview.light / preview.dark）只收图片，不收字体
const PREVIEW_URL_RE = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]*={0,2}$/;
/** 预览图：{light?, dark?} 里合格的留下，一张都没有 = null（字段不写）。不合格的静默丢掉（预览只是看着方便，不为它拒收整个文件） */
function cleanPreview(p) {
    if (!isObj(p)) return null;
    const out = {};
    for (const m of MODES) if (typeof p[m] === 'string' && PREVIEW_URL_RE.test(p[m])) out[m] = p[m];
    return Object.keys(out).length ? out : null;
}
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// ───────────────────────────── CSS 扫描 ─────────────────────────────
// 不是完整的 CSS 解析器：只认注释、字符串、标识符 / 函数名（含转义）、url()、@import、括号。够用来改写 url、去掉 @import、核对括号配对。

const isWs = c => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isHex = c => c !== undefined && /[0-9a-fA-F]/.test(c);
const isNameStart = c => c !== undefined && (/[A-Za-z_]/.test(c) || c.charCodeAt(0) >= 0x80);
const isNameChar = c => c !== undefined && (/[A-Za-z0-9_-]/.test(c) || c.charCodeAt(0) >= 0x80);
const isDigit = c => c !== undefined && c >= '0' && c <= '9';
const validEscape = (t, i) => t[i] === '\\' && t[i + 1] !== undefined && t[i + 1] !== '\n' && t[i + 1] !== '\r' && t[i + 1] !== '\f';

/** text[i] 是反斜杠：读一个转义，返回 [解出来的字符, 下一个位置] */
function readEscape(t, i) {
    let j = i + 1;
    if (j >= t.length) return ['�', j];
    if (isHex(t[j])) {
        let k = j;
        while (k < t.length && k - j < 6 && isHex(t[k])) k++;
        const cp = parseInt(t.slice(j, k), 16);
        if (t[k] === '\r' && t[k + 1] === '\n') k += 2; else if (isWs(t[k])) k++;
        const bad = cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF);
        return [bad ? '�' : String.fromCodePoint(cp), k];
    }
    return [t[j], j + 1];
}

/** text[i] 是引号：读到配对的引号。返回 {value（解了转义）, end（引号之后）} 或 {bad: true}（遇到换行 / 文件尾还没闭合） */
function readString(t, i) {
    const q = t[i];
    let v = '';
    let j = i + 1;
    while (j < t.length) {
        const c = t[j];
        if (c === q) return { value: v, end: j + 1 };
        if (c === '\n' || c === '\r' || c === '\f') return { bad: true };
        if (c === '\\') {
            if (t[j + 1] === undefined) return { bad: true };
            if (t[j + 1] === '\n' || t[j + 1] === '\f') { j += 2; continue; }   // 续行
            if (t[j + 1] === '\r') { j += t[j + 2] === '\n' ? 3 : 2; continue; }
            const [ch, k] = readEscape(t, j);
            v += ch; j = k; continue;
        }
        v += c; j++;
    }
    return { bad: true };
}

/** 从 i 开始是不是一个标识符的开头（CSS「would start an identifier」） */
function startsIdent(t, i) {
    const c = t[i];
    if (c === '-') return isNameStart(t[i + 1]) || t[i + 1] === '-' || validEscape(t, i + 1);
    if (c === '\\') return validEscape(t, i);
    return isNameStart(c);
}
/** 读一个标识符：返回 {name（解了转义）, end} */
function readIdent(t, i) {
    let name = '';
    let j = i;
    while (j < t.length) {
        if (isNameChar(t[j])) { name += t[j]; j++; continue; }
        if (validEscape(t, j)) { const [ch, k] = readEscape(t, j); name += ch; j = k; continue; }
        break;
    }
    return { name, end: j };
}

const quoteCss = v => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ').replace(/\r/g, '\\d ').replace(/\f/g, '\\c ') + '"';
/** 函数名：里面直接写的字符串也是图片地址（要和 url() 一样处理） */
const STRING_URL_FNS = new Set(['image-set', '-webkit-image-set', 'src']);
const CLOSE = { '{': '}', '(': ')', '[': ']' };

/**
 * 扫一遍样式文本：url() 和"地址字符串"交给 mapUrl 改写（返回新地址；null = 去掉，写成 none / "data:,"），@import 整条去掉，核对括号配对。
 * @param {string} text
 * stripAddr：别处的字符串（不在 url() / image-set() 这些函数里直接写的）也看一眼，内容像外部地址（looksLikeAddress）的清成空串 ""。
 *   为什么：image-set() / src() 能吃 var()，地址可以先写进变量（--u:"https://…"）或 var() 的兜底值里，这些字符串在扫描时看不出将来会被当地址用（复核实测会发请求）。
 *   只在样式里真的用了这几个函数时才开（cleanThemeData 先扫一遍看 sawStringUrlFn），平时 content: "…" 之类的文字不受影响。
 * @param {(value: string) => string|null} mapUrl
 * @param {{stripAddr?: boolean}} [opts]
 * @returns {{ok: true, text: string, urlsRemoved: number, importsRemoved: number, sawStringUrlFn: boolean} | {ok: false, error: string}}
 */
export function scanCss(text, mapUrl, { stripAddr = false } = {}) {
    const t = String(text ?? '');
    const out = [];
    const stack = [];   // 开括号：{ ( [；函数的 ( 带着函数名
    let i = 0, from = 0, urlsRemoved = 0, importsRemoved = 0, sawStringUrlFn = false;
    const flush = to => { if (to > from) out.push(t.slice(from, to)); };
    const fail = error => ({ ok: false, error });
    const inStringUrlFn = () => { const top = stack.at(-1); return !!top && top.ch === '(' && STRING_URL_FNS.has(top.fn); };
    while (i < t.length) {
        const c = t[i];
        if (c === '/' && t[i + 1] === '*') {
            const e = t.indexOf('*/', i + 2);
            if (e < 0) return fail('样式里有没闭合的注释（/* 没有配对的 */）');
            i = e + 2; continue;
        }
        if (c === '"' || c === "'") {
            const s = readString(t, i);
            if (s.bad) return fail('样式里有没闭合的引号');
            if (inStringUrlFn()) {
                const v = mapUrl(s.value);
                flush(i);
                if (v === null) urlsRemoved++;
                out.push(quoteCss(v === null ? 'data:,' : v));
                from = s.end;
            } else if (stripAddr && looksLikeAddress(s.value)) {
                flush(i);
                urlsRemoved++;
                out.push('""');
                from = s.end;
            }
            i = s.end; continue;
        }
        if (c === '{' || c === '(' || c === '[') { stack.push({ ch: c, fn: null }); i++; continue; }
        if (c === '}' || c === ')' || c === ']') {
            const top = stack.pop();
            if (!top || CLOSE[top.ch] !== c) return fail(`样式里的括号没有配对（多了一个或少了一个 ${c === '}' ? '{ }' : c === ')' ? '( )' : '[ ]'}）`);
            i++; continue;
        }
        if (c === '\\' && !validEscape(t, i)) { i++; continue; }
        if (isDigit(c) || (c === '.' && isDigit(t[i + 1]))) {
            // 数字连同后面的单位一起跳过（"2url(" 是数字 + 单位，不是 url 函数）。切法必须和 CSS 一样：小数点只在后面跟着数字时才属于数字——
            // "1.url(" 在浏览器里是 数字 1、点、url 函数；以前把点也吞进数字、把 url 当成了单位，和浏览器切得不一样，能借此把带外链的规则藏过清洗（复核实测）
            let j = i;
            while (isDigit(t[j])) j++;
            if (t[j] === '.' && isDigit(t[j + 1])) { j++; while (isDigit(t[j])) j++; }
            if (startsIdent(t, j)) j = readIdent(t, j).end;
            i = j; continue;
        }
        if (c === '#' && (isNameChar(t[i + 1]) || validEscape(t, i + 1))) {
            // #名字（颜色 / id 选择器）整个跳过："#url(" 在浏览器里是 #url 加一个括号，不是 url 函数
            i = readIdent(t, i + 1).end;
            continue;
        }
        if (c === '@' && startsIdent(t, i + 1)) {
            const id = readIdent(t, i + 1);
            if (id.name.toLowerCase() !== 'import') { i = id.end; continue; }
            // @import：一直跳到同一层的 ; 为止（不吃掉外层的 }），整条不输出
            let j = id.end;
            const local = [];
            while (j < t.length) {
                const d = t[j];
                if (d === '/' && t[j + 1] === '*') { const e = t.indexOf('*/', j + 2); if (e < 0) return fail('样式里有没闭合的注释（/* 没有配对的 */）'); j = e + 2; continue; }
                if (d === '"' || d === "'") { const s = readString(t, j); if (s.bad) return fail('样式里有没闭合的引号'); j = s.end; continue; }
                if (d === '\\') { j += 2; continue; }
                if (d === '{' || d === '(' || d === '[') { local.push(d); j++; continue; }
                if (d === '}' || d === ')' || d === ']') {
                    if (!local.length) break;   // 外层的收尾：留给外面
                    if (CLOSE[local.pop()] !== d) return fail('样式里的括号没有配对');
                    j++; continue;
                }
                if (d === ';' && !local.length) { j++; break; }
                j++;
            }
            if (local.length) return fail('样式里的括号没有配对');
            flush(i);
            importsRemoved++;
            from = i = j;
            continue;
        }
        if (startsIdent(t, i)) {
            const id = readIdent(t, i);
            if (t[id.end] !== '(') { i = id.end; continue; }
            const fn = id.name.toLowerCase();
            if (fn !== 'url') { if (STRING_URL_FNS.has(fn)) sawStringUrlFn = true; stack.push({ ch: '(', fn }); i = id.end + 1; continue; }
            // url(…)：引号写法或不带引号的写法
            let j = id.end + 1;
            while (isWs(t[j])) j++;
            let value = null, end = -1;
            if (t[j] === '"' || t[j] === "'") {
                const s = readString(t, j);
                if (s.bad) return fail('样式里有没闭合的引号');
                let k = s.end;
                while (isWs(t[k])) k++;
                if (t[k] === ')') { value = s.value; end = k + 1; }
            } else {
                let v = '', k = j, bad = false;
                while (k < t.length && t[k] !== ')') {
                    const d = t[k];
                    if (isWs(d)) { let m = k; while (isWs(t[m])) m++; if (t[m] !== ')') bad = true; k = m; continue; }
                    if (d === '"' || d === "'" || d === '(') bad = true;
                    if (d === '\\') { if (!validEscape(t, k)) { bad = true; k++; continue; } const [ch, n] = readEscape(t, k); v += ch; k = n; continue; }
                    v += d; k++;
                }
                if (t[k] !== ')') return fail('样式里的 url( 没有闭合');
                end = k + 1;
                if (!bad) value = v;
            }
            if (end < 0) {
                // url("x" 多余的东西)：不是合法的 url，整段当坏值去掉（找到配对的右括号为止）
                let k = j, depth = 1;
                while (k < t.length && depth) {
                    const d = t[k];
                    if (d === '"' || d === "'") { const s = readString(t, k); if (s.bad) return fail('样式里有没闭合的引号'); k = s.end; continue; }
                    if (d === '(') depth++; else if (d === ')') depth--;
                    k++;
                }
                if (depth) return fail('样式里的 url( 没有闭合');
                end = k;
            }
            const mapped = value === null ? null : mapUrl(value);
            flush(i);
            if (mapped === null) { urlsRemoved++; out.push('none'); } else out.push(`url(${quoteCss(mapped)})`);
            from = i = end;
            continue;
        }
        i++;
    }
    if (stack.length) return fail(`样式里的括号没有配对（少了 ${CLOSE[stack.at(-1).ch]}）`);
    flush(t.length);
    return { ok: true, text: out.join(''), urlsRemoved, importsRemoved, sawStringUrlFn };
}

/** 字符串内容像不像会往外发请求的地址：含 ://、以 // 开头、或以「协议:」开头（data: 除外，它不走网络）。已经解过转义的值 */
export function looksLikeAddress(v) {
    const s = String(v).trim().slice(0, 300).toLowerCase();
    if (s.startsWith('data:')) return false;
    return s.includes('://') || s.startsWith('//') || /^[a-z][a-z0-9+.-]{0,30}:/.test(s);
}

/** 导入的样式里允许留下的地址：data:、#片段（SVG 滤镜之类，指向页面自己）、文件里有的 img:<名字>。其余 = null（去掉） */
function allowUrl(v, images) {
    const s = String(v).trim();
    if (/^data:/i.test(s)) return s;
    if (s.startsWith('#')) return s;
    if (s.startsWith('img:')) return Object.hasOwn(images, s.slice(4)) ? s : null;
    return null;
}

// ───────────────────────────── 导入时把层里的 !important 挪到层外 ─────────────────────────────
// 为什么：导入主题的 css 整段进 @layer juttu-theme，而层里的 !important 是"反着比"的——它会压过不在层里的（卡 / 全局美化的）!important，
// 和"默认 < 主题 < 卡 / 全局美化"的规矩相反。自带主题文件早就把 !important 都放在层外；别人写的主题不一定，所以导入时替它挪。
// 做法（hoistImportant）：在 css 里找"选择器 { 声明 }"这种普通规则，把带 !important 的声明从原规则里删掉，在层外补一条"同一个选择器 + 只含这些声明"的规则；
//   外面套着的 @media / @supports / @container / @scope / @starting-style 原样套上（几层都照套，每个条件块只套一次）。原规则删空了就不留，条件块删空了也不留。
//   不动的：@keyframes（里面的 !important 本来就无效）、@font-face、@layer、@page 等别的 @ 块；CSS 嵌套（规则里又有 { }）的那一条规则原样留在层里（保守）。
//   没有 !important 的规则一个字不改（没有 !important 的主题 = css、cssOuter 原样）。
// 和 scanCss 一样是自己写的线性扫描（不用会回溯的正则）；每个字符最多被扫"条件块层数 + 2"遍，层数上限 HOIST_DEPTH，总步数上限 HOIST_STEPS。
// 超了步数 / 挪完层外超过 LIMITS.cssChars（不然下次读档 normalizeThemeRecord 会把这条记录当坏的）= 整份原样不拆，结果里带一句 note。

const HOIST_GROUPS = new Set(['media', 'supports', 'container', 'scope', 'starting-style']);
export const HOIST_DEPTH = 16;
export const HOIST_STEPS = 40_000_000;
const HOIST_ABORT = Symbol('hoist-abort');

/** 从 i 开始跳过一段注释 / 字符串；不是就原样返回 i。（已经过 scanCss 校验：注释、引号都是闭合的，这里不再报错，读坏了就跳到尾） */
function skipAtom(t, i) {
    const c = t[i];
    if (c === '/' && t[i + 1] === '*') { const e = t.indexOf('*/', i + 2); return e < 0 ? t.length : e + 2; }
    if (c === '"' || c === "'") { const s = readString(t, i); return s.bad ? t.length : s.end; }
    if (c === '\\') return i + 2;
    return i;
}

/**
 * 把 css（层里那段）里的 !important 声明挪出来。
 * @param {string} css
 * @param {{steps?: number}} [opts]  steps：步数上限（测试用小值试"超了不拆"）
 * @returns {{css: string, outer: string, moved: number, note?: string}}  outer = 要追加到层外的规则（没挪就是空串）；moved = 挪了几条声明
 */
export function hoistImportant(css, { steps = HOIST_STEPS } = {}) {
    const t = String(css ?? '');
    if (!t.toLowerCase().includes('important')) return { css: t, outer: '', moved: 0 };   // 快路：根本没有这个词
    let left = steps;
    const tick = n => { left -= n; if (left < 0) throw HOIST_ABORT; };

    /** 从 i 起找本层的 { 或 ;（圆括号 / 方括号里的不算）；到 end 都没有 = end */
    function preludeEnd(i, end) {
        let depth = 0;
        const from = i;
        while (i < end) {
            const j = skipAtom(t, i);
            if (j !== i) { i = j; continue; }
            const c = t[i];
            if (c === '(' || c === '[') depth++;
            else if ((c === ')' || c === ']') && depth > 0) depth--;
            else if (depth === 0 && (c === '{' || c === ';')) break;
            i++;
        }
        tick(i - from + 1);
        return Math.min(i, end);
    }
    /** open 是 {：返回配对的 } 的位置（到 end 都没配上 = end） */
    function blockEnd(open, end) {
        let depth = 0, i = open;
        while (i < end) {
            const j = skipAtom(t, i);
            if (j !== i) { i = j; continue; }
            const c = t[i];
            if (c === '{' || c === '(' || c === '[') depth++;
            else if (c === '}' || c === ')' || c === ']') { depth--; if (depth === 0 && c === '}') break; }
            i++;
        }
        tick(i - open + 1);
        return Math.min(i, end);
    }
    /** 一段只剩空白、注释和分号 = 空 */
    function blank(s) {
        let i = 0;
        while (i < s.length) {
            const c = s[i];
            if (isWs(c) || c === ';') { i++; continue; }
            if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); if (e < 0) return true; i = e + 2; continue; }
            return false;
        }
        return true;
    }
    /** [a, b) 是不是「important」（中间可以夹空白和注释，大小写不论） */
    function importantTail(a, b) {
        let word = '';
        let i = a;
        while (i < b) {
            const c = t[i];
            if (isWs(c)) { i++; continue; }
            if (c === '/' && t[i + 1] === '*') { const e = t.indexOf('*/', i + 2); i = e < 0 ? b : e + 2; continue; }
            if (word.length >= 9) return false;
            word += c; i++;
        }
        return word.toLowerCase() === 'important';
    }
    /** 普通规则的身体 [s, e)：拆成声明，带 !important 的拿出来。遇到嵌套的 { 返回 null（这一条不拆） */
    function splitDecls(s, e) {
        const kept = [], moved = [];
        let i = s, segStart = s, depth = 0, bang = -1;
        const endSeg = to => {   // [segStart, to) 是一条声明（to 是 ; 的位置或 e）
            const withSemi = to < e ? to + 1 : to;
            if (bang >= 0 && importantTail(bang + 1, to)) moved.push(t.slice(segStart, to).trim());
            else kept.push(t.slice(segStart, withSemi));
            segStart = withSemi; bang = -1;
        };
        while (i < e) {
            const j = skipAtom(t, i);
            if (j !== i) { i = j; continue; }
            const c = t[i];
            if (c === '{') { tick(i - s); return null; }
            if (c === '(' || c === '[') depth++;
            else if ((c === ')' || c === ']') && depth > 0) depth--;
            else if (depth === 0 && c === '!') bang = i;
            else if (depth === 0 && c === ';') { endSeg(i); i++; continue; }
            i++;
        }
        if (segStart < e) endSeg(e);
        tick(e - s + 1);
        return { kept: kept.join(''), moved };
    }
    /** [start, end) 里的一串规则 → {kept: 留在层里的文字, moved: 挪到层外的文字, n: 挪了几条声明} */
    function walk(start, end, depth) {
        let kept = '', moved = '', n = 0, from = start, i = start;
        while (i < end) {
            const j = skipAtom(t, i);
            if (j !== i) { i = j; continue; }
            if (isWs(t[i]) || t[i] === '}' || t[i] === ';') { i++; tick(1); continue; }
            const pe = preludeEnd(i, end);
            if (pe >= end || t[pe] === ';') { i = pe + 1; continue; }   // @charset / @namespace 这类语句，或者残缺的尾巴：原样
            const be = blockEnd(pe, end);
            const prelude = t.slice(i, pe);
            let r = null;
            if (t[i] === '@') {
                const name = readIdent(t, i + 1).name.toLowerCase();
                if (HOIST_GROUPS.has(name) && depth < HOIST_DEPTH) {
                    const inner = walk(pe + 1, be, depth + 1);
                    if (inner.n) r = { kept: inner.kept, moved: inner.moved, n: inner.n };
                }
            } else {
                const d = splitDecls(pe + 1, be);
                if (d && d.moved.length) r = { kept: d.kept, moved: d.moved.join('; ') + ';', n: d.moved.length };
            }
            if (r) {
                kept += t.slice(from, i) + (blank(r.kept) ? '' : prelude + '{' + r.kept + '}');
                moved += `${prelude.trim()} { ${r.moved.trim()} }\n`;
                n += r.n;
                from = be + 1;
            }
            i = be + 1;
        }
        kept += t.slice(from, end);
        return { kept, moved, n };
    }

    try {
        const r = walk(0, t.length, 0);
        if (!r.n) return { css: t, outer: '', moved: 0 };
        return { css: r.kept, outer: r.moved, moved: r.n };
    } catch (e) {
        if (e !== HOIST_ABORT) throw e;
        return { css: t, outer: '', moved: 0, note: '样式太复杂，里面的 !important 没有挪出来（原样留着，可能会压过卡的美化）' };
    }
}

/** 主题数据（cleanThemeData 的 theme）→ 挪过 !important 的一份（不改原对象）。层外超长就不挪 */
function hoistTheme(theme) {
    const h = hoistImportant(theme.css);
    if (!h.moved) return { theme, moved: 0, note: h.note };
    const base = theme.cssOuter ?? '';
    const outer = (base.trim() ? base.trimEnd() + '\n' : '') + '/* 导入时从层里挪出来的 !important（层里的 !important 会压过卡的美化） */\n' + h.outer;
    if (outer.length > LIMITS.cssChars) return { theme, moved: 0, note: '挪出 !important 后层外的样式太长了，没有挪（原样留着，可能会压过卡的美化）' };
    return { theme: { ...theme, css: h.css, cssOuter: outer }, moved: h.moved };
}

// ───────────────────────────── 选择器前缀 ─────────────────────────────

/**
 * 把样式里的 [data-theme="from"]（引号可有可无、单双都行）改成 [data-theme="to"]。只改值正好是 from 的，别的 data-theme 不动。
 * 自带主题的每条规则都以 :root[data-theme="<id>"] 开头；导入时改成新 id（u-…），导出导入过的主题时改回文件里的 id。
 * 不拿 from 拼正则（文件里的 id 是外来的，太长 / 怪字符拼出来的正则会出错）：用一条固定的正则找出所有 [data-theme=值]，回调里比值。值最长 200 字（线性）
 */
const THEME_ATTR_RE = /\[[ \t\r\n\f]*data-theme[ \t\r\n\f]*=[ \t\r\n\f]*(?:"([^"\n]{0,200})"|'([^'\n]{0,200})'|([A-Za-z0-9_-]{1,200}))[ \t\r\n\f]*\]/g;
export function rewriteThemeId(css, from, to) {
    const text = String(css ?? '');
    if (!from || from === to) return text;
    return text.replace(THEME_ATTR_RE, (m, a, b, c) => ((a ?? b ?? c) === from ? `[data-theme="${to}"]` : m));
}

/**
 * 「从文件导入」专用的检查：文件的 id 必须在 css / cssOuter 里至少被一处 [data-theme=…] 用到。
 * 为什么：导入时按 id 改写选择器前缀（rewriteThemeId），id 缺失或对不上时一处都没改，主题"导入成功"但换上后什么都不变，用户和 AI 都看不出哪错了。
 * 只在导入文件这一步用（theme-pack-ui.js importText）；读档、从备份恢复、「获取更多主题」都不查（那些记录 / 随包文件本来就是对的，不能误伤）。
 * @returns {string|null}  null = 通过；否则给人看的原因（带上两边的值，方便贴回给 AI）
 */
export function themeIdMismatch(fileId, css, cssOuter = '') {
    const seen = [];
    for (const text of [css, cssOuter]) {
        for (const m of String(text ?? '').matchAll(THEME_ATTR_RE)) {
            const v = m[1] ?? m[2] ?? m[3];
            if (fileId && v === fileId) return null;
            if (!seen.includes(v) && seen.length < 5) seen.push(v);
        }
    }
    const shown = s => `「${String(s).slice(0, 40)}」`;
    return `文件里的 id 和样式里 data-theme 写的不一样（文件 id：${fileId ? shown(fileId) : '没写'}；样式里的 data-theme：${seen.length ? seen.map(shown).join('、') : '一处都没有'}）。请让 AI 把两边改成同一个 id`;
}

// ───────────────────────────── 自带主题文件 → 两段 ─────────────────────────────

/**
 * 把自带主题文件（themes/<id>/theme.css）拆成层里 / 层外两段：找顶层的 @layer juttu-theme { … }，花括号里面 = css，前后其余 = cssOuter。
 * 文件开头那段说明注释算在 cssOuter（注释放哪都一样）。找不到这个层块 = 整个文件当 css（全进层）。
 * @returns {{css: string, cssOuter: string}}
 */
export function splitLayer(text) {
    const t = String(text ?? '');
    let i = 0, depth = 0;
    const head = /@layer\s+juttu-theme\s*\{/y;
    while (i < t.length) {
        const c = t[i];
        if (c === '/' && t[i + 1] === '*') { const e = t.indexOf('*/', i + 2); if (e < 0) break; i = e + 2; continue; }
        if (c === '"' || c === "'") { const s = readString(t, i); if (s.bad) break; i = s.end; continue; }
        if (c === '\\') { i += 2; continue; }
        if (c === '@' && depth === 0) {
            head.lastIndex = i;
            if (head.test(t)) {
                const start = head.lastIndex;
                // 找配对的 }
                let j = start, d = 1;
                while (j < t.length) {
                    const e = t[j];
                    if (e === '/' && t[j + 1] === '*') { const k = t.indexOf('*/', j + 2); if (k < 0) break; j = k + 2; continue; }
                    if (e === '"' || e === "'") { const s = readString(t, j); if (s.bad) break; j = s.end; continue; }
                    if (e === '\\') { j += 2; continue; }
                    if (e === '{') d++;
                    else if (e === '}' && --d === 0) break;
                    j++;
                }
                if (d !== 0) break;
                const outer = (t.slice(0, i).trim() + '\n' + t.slice(j + 1).trim()).trim();
                return { css: t.slice(start, j).replace(/^[ \t]*\r?\n/, '').trimEnd() + '\n', cssOuter: outer ? outer + '\n' : '' };
            }
        }
        if (c === '{') depth++; else if (c === '}') depth--;
        i++;
    }
    return { css: t, cssOuter: '' };
}

/** 一个地址在 images 表里该叫什么：取文件名（只留安全字符），撞了加 -2、-3 */
function imageNameFor(url, taken) {
    let base = '';
    try { base = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch { base = ''; }
    base = base.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[.-]+/, '').slice(0, 60) || 'img';
    let name = base, n = 2;
    while (taken.has(name)) { const dot = base.lastIndexOf('.'); name = dot > 0 ? `${base.slice(0, dot)}-${n}${base.slice(dot)}` : `${base}-${n}`; n++; }
    taken.add(name);
    return name;
}

/**
 * 把一套自带主题打包成主题文件对象（导出用）。取文件靠调用方给的 fetchText / fetchDataUrl（浏览器里是 fetch，单元测试里是假的）。
 * 样式里的 url()：data: / #片段 原样；其余当成本站的图读进来内嵌（写 themes/ 开头的按页面地址解析——那是"给 style.css 共用规则用的变量"的写法，
 * 见各主题文件开头的说明；别的按样式文件地址解析）；读不到的、不是本站的去掉。装饰图清单（decoPick）里的图同样内嵌，src 改成 img:<名字>。
 * 2026-12-17 起"自带主题"只剩默认，这里打包的是 src/theme-catalog.js 目录里随包带着的那几套（「获取更多主题」添加、老用户迁移、旧 id 导出都用它）。
 * strict：有一张图（含预览图）取不到就抛错，不交出缺图的主题（添加 / 迁移用：缺图的装进去就再也不会补了；宁可这次不装、下次再试）。不给 = 取不到的静默去掉（以前导出的行为）。
 * @param {{info: {id: string, name: string, desk?: string, decoPick?: {images: Array<Object>}}, cssText: string, sheetUrl: string, pageUrl: string,
 *          fetchDataUrl: (absUrl: string) => Promise<string|null>, now?: Date, strict?: boolean}} o
 * @returns {Promise<Object>}  主题文件对象（JSON.stringify 后就是文件内容）
 */
export async function packBuiltinTheme({ info, cssText, sheetUrl, pageUrl, fetchDataUrl, now = new Date(), strict = false }) {
    const { css, cssOuter } = splitLayer(cssText);
    let origin = '';
    try { origin = new URL(pageUrl).origin; } catch { /* 没有就都当外站 */ }
    const absOf = (v, forVar) => {
        const s = String(v).trim();
        if (!s || /^data:/i.test(s) || s.startsWith('#')) return null;
        try {
            const u = new URL(s, forVar || s.startsWith('themes/') ? pageUrl : sheetUrl);
            return u.origin === origin ? u.href : null;
        } catch { return null; }
    };
    // 第一遍：收集要读的图
    const wanted = new Set();
    for (const part of [css, cssOuter]) {
        const r = scanCss(part, v => { const a = absOf(v); if (a) wanted.add(a); return v; });
        if (!r.ok) throw new Error(`「${info.name}」的样式文件解析不了：${r.error}`);
    }
    const deco = Array.isArray(info.decoPick?.images) ? info.decoPick.images : [];
    for (const p of deco) { const a = absOf(p?.src, true); if (a) wanted.add(a); }
    // 读图
    const images = {};
    const nameOf = new Map();
    const taken = new Set();
    for (const abs of wanted) {
        let data = null;
        try { data = await fetchDataUrl(abs); } catch { data = null; }
        if (typeof data !== 'string' || !DATA_URL_RE.test(data)) {
            if (strict) throw new Error(`「${info.name}」的图没取到（${abs.split('/').pop()}）`);
            continue;
        }
        const name = imageNameFor(abs, taken);
        images[name] = data;
        nameOf.set(abs, name);
    }
    // 第二遍：改写地址
    const map = v => {
        const s = String(v).trim();
        if (/^data:/i.test(s) || s.startsWith('#')) return s;
        const a = absOf(s);
        return a && nameOf.has(a) ? 'img:' + nameOf.get(a) : null;
    };
    const out = { format: THEME_FORMAT, version: THEME_VERSION, exportedAt: now.toISOString(), id: info.id, name: info.name };
    if (DESKS.includes(info.desk) && info.desk !== 'plain') out.desk = info.desk;
    const decoOut = [];
    for (const p of deco) {
        const a = absOf(p?.src, true);
        if (!a || !nameOf.has(a) || !FITS.includes(p.fit)) continue;
        decoOut.push(cleanDeco({ ...p, src: 'img:' + nameOf.get(a) }));
    }
    if (decoOut.length) out.decoPick = { images: decoOut };
    out.css = scanCss(css, map).text;
    const outer = scanCss(cssOuter, map).text;
    if (outer.trim()) out.cssOuter = outer;
    out.images = images;
    // 列表预览图：themes/previews/<id>-light.webp / -dark.webp（样式页用的那两张小截图），读得到哪张带哪张
    if (/^[a-z0-9_-]+$/i.test(info.id)) {
        const pv = {};
        for (const m of MODES) {
            let data = null;
            try { data = await fetchDataUrl(new URL(`themes/previews/${info.id}-${m}.webp`, pageUrl).href); } catch { data = null; }
            if (typeof data === 'string') pv[m] = data;
            else if (strict) throw new Error(`「${info.name}」的预览图没取到`);
        }
        const p = cleanPreview(pv);
        if (p) out.preview = p;
    }
    return out;
}

function cleanDeco(p) {
    const o = { src: p.src, fit: p.fit };
    if (MODES.includes(p.mode)) o.mode = p.mode;
    if (POSES.includes(p.pos)) o.pos = p.pos;
    if (p.raw === true) o.raw = true;
    return o;
}

/**
 * 导入过的主题记录 → 主题文件对象（导出用）。文件里的 id = 记录 id 去掉 u- 前缀（再导回来还是同一个 id，会问覆盖还是另存），选择器前缀跟着改回去。
 * @param {Object} rec  存储里的 ThemeRecord
 */
export function packImportedTheme(rec, now = new Date()) {
    const fileId = String(rec.id).slice(IMPORTED_PREFIX.length);
    const out = { format: THEME_FORMAT, version: THEME_VERSION, exportedAt: now.toISOString(), id: fileId, name: rec.name };
    if (rec.desk) out.desk = rec.desk;
    if (rec.decoPick) out.decoPick = rec.decoPick;
    out.css = rewriteThemeId(rec.css, rec.id, fileId);
    if (rec.cssOuter) out.cssOuter = rewriteThemeId(rec.cssOuter, rec.id, fileId);
    out.images = rec.images ?? {};
    if (rec.preview) out.preview = rec.preview;
    return out;
}

/** 导出文件名：「<主题名>.juttu-theme.json」（文件名里不能用的字符换掉） */
export function themeFileName(name) {
    const stem = String(name ?? '').slice(0, 200).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 60) || 'theme';
    return stem + THEME_FILE_EXT;
}

// ───────────────────────────── 读入：文件 / 备份里的一套 → 干净的数据 ─────────────────────────────

/** 文件里的 id → 导入后的 id 主体（小写、只留 [a-z0-9_-]、最长 28；空 = theme）。前面再加 u- 才是存储里的 id */
export function cleanIdPart(s) {
    // 先截到 200 字再做正则：[-_]+$ 这类在很长的输入上是平方级的
    const v = String(s ?? '').slice(0, 200).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 28).replace(/[-_]+$/, '');
    return v || 'theme';
}
/** base（u-xxx）被占了就找 u-xxx-2、-3……（总长不超过 32） */
export function nextFreeId(base, taken) {
    if (!taken.has(base)) return base;
    for (let n = 2; n < 10000; n++) {
        const suf = `-${n}`;
        const id = base.slice(0, 32 - suf.length).replace(/[-_]+$/, '') + suf;
        if (!taken.has(id)) return id;
    }
    return base + '-x';
}

const cleanName = s => String(s ?? '').trimStart().slice(0, 1000).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.nameChars);

/**
 * 校验并清洗一套主题的数据（文件对象，或备份里的一条记录——两者字段一样，只是 id 不同）。只取认识的字段，别的忽略。
 * @param {any} data
 * @returns {{ok: true, theme: {name: string, desk?: string, decoPick?: Object, css: string, cssOuter?: string, images: Record<string,string>, preview?: {light?: string, dark?: string}}, removed: {urls: number, imports: number}} | {ok: false, error: string}}
 */
export function cleanThemeData(data) {
    if (!isObj(data)) return { ok: false, error: '文件内容不是一个对象' };
    const name = cleanName(data.name);
    if (!name) return { ok: false, error: '主题没有名字' };
    if (typeof data.css !== 'string') return { ok: false, error: '主题文件里没有样式（css）' };
    if (data.cssOuter !== undefined && typeof data.cssOuter !== 'string') return { ok: false, error: '主题文件的形状不对（cssOuter 不是文字）' };
    if (data.css.length > LIMITS.cssChars || (data.cssOuter?.length ?? 0) > LIMITS.cssChars) return { ok: false, error: `样式太长了（每段最多 ${LIMITS.cssChars / 1e6} 百万字）` };
    const images = {};
    if (data.images !== undefined) {
        if (!isObj(data.images)) return { ok: false, error: '主题文件的形状不对（images 不是对象）' };
        const entries = Object.entries(data.images);
        if (entries.length > LIMITS.images) return { ok: false, error: `图太多了（最多 ${LIMITS.images} 张）` };
        for (const [k, v] of entries) {
            if (!IMG_NAME_RE.test(k)) return { ok: false, error: `图的名字不合规矩：${k.slice(0, 40)}` };
            if (typeof v !== 'string' || !DATA_URL_RE.test(v)) return { ok: false, error: `图「${k}」不是能用的图片数据` };
            images[k] = v;
        }
    }
    const removed = { urls: 0, imports: 0 };
    const clean = (text, stripAddr) => {
        const r = scanCss(text, v => allowUrl(v, images), { stripAddr });
        if (r.ok) { removed.urls += r.urlsRemoved; removed.imports += r.importsRemoved; }
        return r;
    };
    let a = clean(data.css, false);
    if (!a.ok) return { ok: false, error: a.error };
    let b = clean(data.cssOuter ?? '', false);
    if (!b.ok) return { ok: false, error: b.error };
    // 用了 image-set() / src()（两段合起来看：变量可以在一段里定义、另一段里用）：再扫一遍，把别处像外部地址的字符串也清掉（见 scanCss 的 stripAddr）
    if (a.sawStringUrlFn || b.sawStringUrlFn) {
        removed.urls = 0; removed.imports = 0;
        a = clean(data.css, true);
        b = clean(data.cssOuter ?? '', true);
    }
    const theme = { name, css: a.text, images };
    if (b.text.trim()) theme.cssOuter = b.text;
    if (DESKS.includes(data.desk) && data.desk !== 'plain') theme.desk = data.desk;
    const deco = Array.isArray(data.decoPick?.images) ? data.decoPick.images.slice(0, LIMITS.decoImages) : [];
    const decoOut = deco.filter(p => isObj(p) && typeof p.src === 'string' && p.src.startsWith('img:') && Object.hasOwn(images, p.src.slice(4)) && FITS.includes(p.fit)).map(cleanDeco);
    if (decoOut.length) theme.decoPick = { images: decoOut };
    const preview = cleanPreview(data.preview);
    if (preview) theme.preview = preview;
    // 没被样式和装饰图用到的图不留（省地方；也不让文件夹带别的东西进来）
    const used = new Set(decoOut.map(p => p.src.slice(4)));
    for (const s of [theme.css, theme.cssOuter ?? '']) scanCss(s, v => { if (v.startsWith('img:')) used.add(v.slice(4)); return v; });
    for (const k of Object.keys(images)) if (!used.has(k)) delete images[k];
    return { ok: true, theme, removed };
}

/**
 * 主题文件的文字 → 清洗好的数据 + 文件里的 id。坏文件 / 超限 → {ok: false, error}（给人看的中文）。
 * 这里（只在从文件导入时）顺带把层里的 !important 挪到层外（hoistImportant）；读档 / 从备份恢复不挪（那些记录本来就是导入时挪过的）。
 * @param {string} text
 * @returns {{ok: true, fileId: string, theme: Object, removed: {urls: number, imports: number}, moved: number, note?: string} | {ok: false, error: string}}
 *   moved：挪了几条 !important 声明；note：没挪成时的一句说明（太复杂 / 太长）
 */
export function parseThemeFile(text) {
    if (typeof text !== 'string') return { ok: false, error: '读不出文件内容' };
    if (text.length > LIMITS.fileBytes) return { ok: false, error: `文件太大了（最多 ${LIMITS.fileBytes / 1024 / 1024} MB）` };
    let data;
    try { data = JSON.parse(text); } catch { return { ok: false, error: '这个文件不是 JSON，不像 Juttu 的主题文件' }; }
    if (!isObj(data) || data.format !== THEME_FORMAT) return { ok: false, error: '这个文件不是 Juttu 的主题文件' };
    if (!Number.isInteger(data.version) || data.version < 1) return { ok: false, error: '主题文件的版本号不对' };
    if (data.version > THEME_VERSION) return { ok: false, error: '这个主题是更新版本的 Juttu 导出的，这个版本认不出来' };
    const r = cleanThemeData(data);
    if (!r.ok) return r;
    const hz = hoistTheme(r.theme);
    return { ok: true, fileId: typeof data.id === 'string' ? data.id : '', theme: hz.theme, removed: r.removed, moved: hz.moved, ...(hz.note ? { note: hz.note } : {}) };
}

/**
 * 清洗好的数据 → 存储里的记录（ThemeRecord）。样式里的前缀从文件里的 id 改成新 id。
 * @param {{fileId: string, theme: Object}} parsed
 * @param {string} id   新 id（u-…）
 */
export function makeThemeRecord(parsed, id, now = new Date()) {
    const t = parsed.theme;
    const rec = { v: 1, id, name: t.name };
    if (t.desk) rec.desk = t.desk;
    if (t.decoPick) rec.decoPick = t.decoPick;
    rec.css = parsed.fileId ? rewriteThemeId(t.css, parsed.fileId, id) : t.css;
    if (t.cssOuter) rec.cssOuter = parsed.fileId ? rewriteThemeId(t.cssOuter, parsed.fileId, id) : t.cssOuter;
    rec.images = t.images;
    if (t.preview) rec.preview = t.preview;
    rec.importedAt = now.toISOString();
    return rec;
}

/** 读入存储 / 备份里的一条记录：形状不对 = null（读档容错：坏记录当没有，页面照常打开） */
export function normalizeThemeRecord(rec) {
    if (!isObj(rec) || !isImportedThemeId(rec.id)) return null;
    const r = cleanThemeData(rec);
    if (!r.ok) return null;
    const out = { v: 1, id: rec.id, name: r.theme.name };
    if (r.theme.desk) out.desk = r.theme.desk;
    if (r.theme.decoPick) out.decoPick = r.theme.decoPick;
    out.css = r.theme.css;
    if (r.theme.cssOuter) out.cssOuter = r.theme.cssOuter;
    out.images = r.theme.images;
    if (r.theme.preview) out.preview = r.theme.preview;
    out.importedAt = typeof rec.importedAt === 'string' ? rec.importedAt : '';
    return out;
}

// ───────────────────────────── 挂到页面上 ─────────────────────────────

/**
 * 记录 → 挂到页面上的整段样式文字：@layer juttu-theme { css } + cssOuter，img:<名字> 换成 data URL。
 * 和自带主题文件的结构一样（层里一段、层外一段），所以 Clippings 原貌按同样的办法把它抄进 shadow。
 *
 * 顺手换一处旧写法：2027-01-01 以前窄屏抽屉「开着」标在 <body> 的 drawer-open class 上，现在标在 #inspector 自己的 data-drawer 属性上（ui/drawer.js）。
 * 用户存储里已经装好的 bubble gum（和从它改出来的主题）还是旧写法，不换的话抽屉打开后流光一直停着。只在挂上去时换，存储里的记录不动。
 */
const OLD_DRAWER_SEL = /body:not\(\.drawer-open\) #inspector/g;
export function resolveThemeText(rec) {
    const images = rec.images ?? {};
    const map = v => (v.startsWith('img:') ? (Object.hasOwn(images, v.slice(4)) ? images[v.slice(4)] : null) : v);
    const a = scanCss(rec.css ?? '', map);
    const b = scanCss(rec.cssOuter ?? '', map);
    if (!a.ok || !b.ok) return '';
    return `@layer juttu-theme {\n${a.text}\n}\n${b.text}`.replace(OLD_DRAWER_SEL, '#inspector:not([data-drawer="open"])');
}

/** 1×1 透明 GIF：精简版缓存里代替图（当 mask 用 = 什么都不露，当背景 = 透明；比 none 好：mask: none 会让整块露出来） */
export const BLANK_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
/** 精简版：data URL 都换成透明图（给 localStorage 首绘缓存用，整段太大时退到它：颜色、字体、形状首屏就对，图晚一步） */
export function liteThemeText(text) {
    const r = scanCss(text, v => (/^data:/i.test(v) && v.length > 200 ? BLANK_IMAGE : v));
    return r.ok ? r.text : '';
}

const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\([^;{}()]{1,80}\))$/;
/** 去掉 /* … *\/ 注释（indexOf，线性；没闭合的注释从那里起全去掉） */
function stripComments(s) {
    let out = '', i = 0;
    for (;;) {
        const a = s.indexOf('/*', i);
        if (a < 0) return out + s.slice(i);
        out += s.slice(i, a);
        const b = s.indexOf('*/', a + 2);
        if (b < 0) return out;
        i = b + 2;
    }
}
/** 列表预览块的几个主色：样式里第一次出现的 --bg / --panel / --accent / --text 的值（只要直接写的颜色，var() 之类不要）。最多四个 */
export function themeSwatch(css) {
    const out = [];
    for (const name of ['--bg', '--panel', '--accent', '--text']) {
        // 这条在每次启动时对每套导入主题都跑，所以只用线性的写法：取值部分先截到 200 字，去注释用 indexOf（以前用 /\/\*[\s\S]*?\*\//g，
        // 值里一长串没闭合的 "/*" 会让它平方级回溯，复核实测 4 万个就要 2 秒多）
        const m = new RegExp(`(?:^|[;{\\s])${name}[ \\t\\r\\n\\f]*:([^;{}!]{0,200})`).exec(String(css ?? ''));
        const v = m ? stripComments(m[1]).trim() : '';
        if (v && COLOR_RE.test(v)) out.push(v);
    }
    return out;
}

// ───────────────────────────── 整体备份 ─────────────────────────────

/**
 * 整体备份恢复时的主题：按 id 取并集——本机已有这个 id 的跳过（本机那套不改），备份里重复的只取第一套；形状不对的跳过并记一条。
 * 空浏览器也一样（本来就没有，全部加进来）。
 * @param {any} list          备份顶层的 themes
 * @param {Iterable<string>} existingIds
 * @returns {{records: Object[], added: number, dup: number, skipped: string[]}}
 */
export function planThemeImport(list, existingIds) {
    const taken = new Set(existingIds);
    const out = { records: [], added: 0, dup: 0, skipped: [] };
    if (!Array.isArray(list)) return out;
    for (const item of list) {
        const rec = normalizeThemeRecord(item);
        if (!rec) { out.skipped.push(`主题「${cleanName(item?.name) || '?'}」`); continue; }
        if (taken.has(rec.id)) { out.dup++; continue; }
        taken.add(rec.id);
        out.records.push(rec);
        out.added++;
    }
    return out;
}
