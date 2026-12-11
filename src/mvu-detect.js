// 认出「这个脚本是 MVU 本体」（2026-12 第二批；纯函数，Node 里可测：test/mvu-detect.test.mjs）。
//
// 我们不跑 MVU 的远程代码，用自己的实现（src/mvu.js + 脚本沙箱里的 Mvu 对象，script-stub.js「MVU」）代替。卡里装 MVU 的写法有两种：
//   1. 一行远程 import（MVU 教程和示例卡的写法，调查文档 docs/mvu-compat-notes.md 第 6.2 节第 5 条）：
//        import 'https://testingcf.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js';
//      地址的变体：testingcf / gcore / fastly / cdn.jsdelivr.net、@master / @beta / @提交号、raw.githubusercontent.com……共同点是路径里有 MagVarUpdate。
//   2. 酒馆助手「导入脚本」时把整份打包代码贴进来（内容就是 MVU 的 bundle）：认 MVU 内部特有的一组字面量全部出现 + 体积门槛（见 BUNDLE_MARKS）。
// 认出来以后（script-stub.js maybeStart）：第 1 种只去掉那几条 import（别的代码照常跑，行号不变），第 2 种整个不跑；
// 状态点显示「运行中：MVU：内置实现」。别的远程 import 行为不变（照常从网上加载，比如 MVU zod 的 mvu_zod.js 是卡自己的依赖）。
// 要扩充认法：往 MVU_URL_PATTERNS 里加。

/** 远程 import 的地址命中其中一条 = MVU 本体 */
export const MVU_URL_PATTERNS = Object.freeze([
    /MagVarUpdate/i,                         // MagicalAstrogy/MagVarUpdate（各家 CDN、各分支 / 提交号）
]);

/**
 * 整份 MVU 打包代码贴进卡里时的判据（2026-12 复核收紧）：MVU 内部特有的这几个字面量【全部】出现，而且代码够大。
 * 以前只看前两个，直接写事件名、又处理占位符的状态栏 / 美化脚本会被误认、整个不跑。
 *   事件名（三个）、占位符、它挂全局时发的 global_Mvu_initialized、schema 里的 $__META_EXTENSIBLE__$、InitVar 的标记 [initvar]（MVU 源码里的字面量，打包后保留）。
 *   体积：真的 MVU 包带着 yaml / json5 / mathjs，几百 KB；50 KB 以下一律不算。
 */
const BUNDLE_MARKS = ['mag_variable_update_started', 'mag_command_parsed', 'mag_variable_update_ended', 'StatusPlaceHolderImpl', 'global_Mvu_initialized', '$__META_EXTENSIBLE__$', 'initvar'];
const BUNDLE_MIN_LEN = 50000;

/** 静态 import 语句（含 `import 'x'` 和 `import … from 'x'`）：[整句, 地址]。只认完整的 http(s) 地址 */
const IMPORT_RE = /\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?(["'])(https?:\/\/[^"'\s]+)\1\s*;?/g;

export const isMvuUrl = url => MVU_URL_PATTERNS.some(re => re.test(String(url)));

/** 代码里的远程 import：[{stmt, url, start, end}] */
export function remoteImports(code) {
    const out = [];
    const s = String(code ?? '');
    for (const m of s.matchAll(IMPORT_RE)) out.push({ stmt: m[0], url: m[2], start: m.index, end: m.index + m[0].length });
    return out;
}

/** 去掉注释和空白之后还剩东西吗（判断「这个脚本除了 MVU 的 import 什么都没有」） */
const blank = s => !String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1').trim().replace(/;/g, '').trim();

/**
 * 一个脚本和 MVU 的关系。
 * @param {string} code  脚本代码（已经去掉 ``` 围栏）
 * @returns {{kind: 'none'} | {kind: 'import', code: string, only: boolean, urls: string[]} | {kind: 'bundle'}}
 *   import：code 是去掉 MVU import 之后的代码（被去掉的语句换成等长空白，行号列号不变），only = 去掉之后什么都不剩；
 *   bundle：整份打包代码，不跑
 */
export function mvuScriptKind(code) {
    const s = String(code ?? '');
    const hits = remoteImports(s).filter(x => isMvuUrl(x.url));
    if (hits.length) {
        let out = s;
        for (const h of hits.slice().reverse()) out = out.slice(0, h.start) + h.stmt.replace(/[^\n]/g, ' ') + out.slice(h.end);
        return { kind: 'import', code: out, only: blank(out), urls: hits.map(h => h.url) };
    }
    if (s.length >= BUNDLE_MIN_LEN && BUNDLE_MARKS.every(m => s.includes(m))) return { kind: 'bundle' };
    return { kind: 'none' };
}

/** 一组脚本里有没有 MVU 本体（ui/mvu-sync.js mvuWanted 用：卡启用的脚本里有 MVU = 这张卡用 MVU） */
export const scriptsUseMvu = codes => (codes ?? []).some(c => mvuScriptKind(c).kind !== 'none');

/** 世界书条目是不是 InitVar（同 mvu.js isInitVarEntry：标题含 [initvar]，不分大小写，关着的也算） */
const initVarEntry = e => typeof e?.comment === 'string' && e.comment.toLowerCase().includes('[initvar]');

/**
 * 这张卡用不用 MVU（不看聊天；ui/mvu-sync.js mvuCardWanted）。只看卡自己的东西：卡自带的书和绑定到这张卡的书（books，每项是条目数组）里有 InitVar，
 * 或者卡启用的脚本里认出 MVU 本体。「所有聊天」的全局书不传进来（2026-12 复核：全局书里的 InitVar 不能把所有卡都变成 MVU 卡）
 * @param {{books?: Object[][], scriptCodes?: string[]}} o
 */
export function cardUsesMvu({ books = [], scriptCodes = [] } = {}) {
    if (books.some(entries => Array.isArray(entries) && entries.some(initVarEntry))) return true;
    return scriptsUseMvu(scriptCodes);
}

// ───────────────────────────── 沙箱里按需加的库（z / YAML / klona） ─────────────────────────────
// 酒馆助手给每个 iframe 的全局有 z（zod 4）、YAML（eemeli/yaml）；klona 酒馆助手没有，但 MVU 生态的脚本常默认有（调查文档 3.4）。
// 每个前端卡 iframe 已经背着约 760 KB 的库（真机卡顿的来源之一），所以只在代码里看起来用到时才加（render.js FRAME_LIBS 的 when）。
// 判断宁可多加不漏：z 只要出现「z.标识符」就加（局部变量叫 z 的卡会白加载一次，不影响运行）。
// 另外：代码 import 了 MVU zod（StageDog/tavern_resource 的 mvu_zod.js）时也加 z——那个远程模块直接用全局 z，它的代码不在卡里看不到。

export const LIB_WHEN = Object.freeze({
    zod: /(^|[^\w$.])z\s*\.\s*[A-Za-z_$]|mvu_zod|tavern_resource\/[^"'\s]*zod/,
    yaml: /(^|[^\w$.])YAML\s*\./,
    klona: /(^|[^\w$.])klona\s*\(/,
});
