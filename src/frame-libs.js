// 前端卡 iframe 的库：按需注入 + 由主页面取一次文本后内联进 srcdoc（2026-12-12，性能修复；测量在 D:\tmp\perf-1212\ iframe*.mjs）。
//
// 为什么：以前每个前端卡 iframe 都外链 Font Awesome 的 CSS + 两个字体、jQuery、Tailwind、Vue，6 个请求 363 KB（实测传输量）。
// sandbox iframe 的 origin 是 opaque，离线缓存和 HTTP 缓存都用不上，【每个 iframe 每次都真的走网络】；4 倍降速 + 4G 下单个 iframe 到第一次报高度中位 760 ms。
// 改后同条件中位 480 ms、iframe 自己 0 个请求（D:\tmp\perf-1212\iframe3.mjs；数字和代价见 docs/NOTES.md「前端卡的库按需 + 内联」）。
// 现在：
//   1. 按需（frameLibNames）：看这一个前端卡的代码用到了哪些库，只注入用到的。判断宁多勿漏（规则全在 LIB_RULES，见各条注释）。
//      动态拼出来的类名 / 动态用到的库判断不到：逃生开关 localStorage FRAME_LIBS_ALL_KEY = '1' → 恢复旧行为（四个常用库总是加，其余照规则）。
//   2. 内联（loadFrameLibs）：主页面用普通 fetch 把库文本取一次（会被离线缓存命中），整个会话缓存在内存里；建 iframe 时写成内联
//      <script> / <style>（inlineLibTag 负责转义，不让文本提前结束标签）。Font Awesome 用到的字重的 woff2 转成 data URI 内联进那份 CSS，
//      别的字重改成绝对地址（真用到才去取）。还没取回来时等最多 LIB_WAIT_MS，超时 / 离线 / 取失败退回外链标签（render.js buildSrcdoc 里按库各自退回）。
//
// 运行时按 URL 去取的 vendor 文件（打包时要原样留在产物里）：FRAME_LIBS 里各库的 path（vendor/jquery/3.7.1/jquery.min.js、
//   vendor/tailwindcss-browser/4.1.12/index.global.js、vendor/vue/3.5.13/vue.global.prod.min.js、vendor/lodash/4.17.21/lodash.min.js、
//   vendor/zod/4.6.7/zod.global.js、vendor/yaml/2.9.1/yaml.global.js、vendor/klona/2.0.6/klona.min.js、vendor/font-awesome/6.7.2/css/all.min.css），
//   以及 FA_FONTS 里的 vendor/font-awesome/6.7.2/webfonts/fa-solid-900.woff2 / fa-regular-400.woff2 / fa-brands-400.woff2。
//
// 纯函数部分（规则、转义、改写 FA 的 CSS）Node 里可测：test/frame-libs.test.mjs。

import { LIB_WHEN } from './mvu-detect.js';

/** 逃生开关：'1' = 前端卡总是加载四个常用库（Font Awesome、jQuery、Tailwind、Vue；旧行为）。登记在 data-inventory.js */
export const FRAME_LIBS_ALL_KEY = 'smalltalk.frameLibsAll';
export function frameLibsAllOn() {
    try { return globalThis.localStorage?.getItem(FRAME_LIBS_ALL_KEY) === '1'; } catch { return false; }
}
/** 开关开着时总是加的库（旧行为里 when: 'always' 的那四个） */
export const ALWAYS_BEFORE = Object.freeze(['fontawesome', 'jquery', 'tailwind', 'vue']);

// ───────────────────────────── 判断规则（宁多勿漏） ─────────────────────────────

/**
 * Tailwind 的工具类：带值的（前缀-值，如 p-4、text-sm、bg-red-500、w-[200px]）和单个词的（flex、hidden……）。
 * Tailwind 浏览器版在运行时扫描 DOM 的类名生成样式，卡里可能只写了 class="flex p-4 text-sm"，没有任何「tailwind」字样。
 */
const TW_PREFIX = /^-?(?:[mp][xytrbl]?|gap(?:-[xy])?|space-[xy]|w|h|size|min-[wh]|max-[wh]|inset(?:-[xy])?|top|right|bottom|left|z|order|basis|grow|shrink|columns|leading|tracking|indent|opacity|rounded(?:-[trblse]{1,2})?|border(?:-[xytrbl])?|ring(?:-offset)?|outline|blur|brightness|contrast|saturate|scale(?:-[xy])?|rotate|translate-[xy]|skew-[xy]|duration|delay|ease|animate|text|bg|from|via|to|fill|stroke|shadow|font|decoration|underline-offset|divide-[xy]?|grid-cols|grid-rows|col-span|col-start|row-span|line-clamp|aspect|items|justify|content|self|place-(?:items|content|self)|overflow(?:-[xy])?|whitespace|break|cursor|select|pointer-events|object|backdrop-blur|drop-shadow|list|align|tracking|accent|caret|scroll-[mp][xytrbl]?|snap)-[\w./[\]#%,()-]+$/;
const TW_WORDS = new Set(['flex', 'grid', 'block', 'inline', 'inline-block', 'inline-flex', 'inline-grid', 'hidden', 'contents', 'flow-root', 'table', 'relative', 'absolute', 'fixed', 'sticky', 'static',
    'italic', 'uppercase', 'lowercase', 'capitalize', 'truncate', 'underline', 'antialiased', 'rounded', 'border', 'shadow', 'transition', 'container', 'grow', 'shrink', 'sr-only', 'visible', 'invisible',
    'flex-col', 'flex-row', 'flex-wrap', 'flex-1', 'mx-auto', 'my-auto', 'w-full', 'h-full', 'h-screen', 'w-screen', 'min-h-screen', 'font-bold', 'font-semibold', 'font-medium', 'text-center', 'items-center', 'justify-center', 'justify-between']);
/** 去掉变体前缀（sm: / hover: / dark: / group-hover: / [&>*]: …）和 ! 重要标记；返回 [纯工具类, 有没有变体前缀] */
function twBase(tok) {
    let t = tok.replace(/^!/, ''), variant = false;
    while (/^(?:[a-z0-9-]+|\[[^\]]*\]):/.test(t)) { t = t.replace(/^(?:[a-z0-9-]+|\[[^\]]*\]):/, ''); variant = true; }
    return [t.replace(/^!/, ''), variant];
}
/** 代码里出现在类名位置上的文字：class / className / :class / v-bind:class 的属性值，classList.add / toggle / replace 的参数 */
function classTexts(code) {
    const out = [];
    for (const m of code.matchAll(/\b(?:class|className|:class|v-bind:class)\s*[=:]\s*(["'`])([\s\S]{0,2000}?)\1/g)) out.push(m[2]);
    for (const m of code.matchAll(/\bclassList\s*\.\s*(?:add|toggle|replace)\s*\(([^)]{0,500})\)/g)) out.push(m[1]);
    return out;
}
/**
 * 像不像用了 Tailwind（保守：拿不准就加）：写了 tailwind / @apply / @tailwind / @theme；或者类名里——
 *   有带变体前缀的（hover:bg-x、md:flex）或带任意值的（w-[200px]）工具类 → 加；
 *   不同的工具类 ≥ 2 个且至少一个是「前缀-值」形式 → 加；任何形式的 ≥ 4 个 → 加。
 * 只写 class="flex hidden" 两个单词的不加（那多半是卡自己的 CSS 类名）
 */
export function usesTailwind(code) {
    const s = String(code ?? '');
    if (/tailwind|@apply\b|@tailwind\b|@theme\b|\btw-[a-z]/i.test(s)) return true;
    const seen = new Set();
    let dashed = 0;
    for (const text of classTexts(s)) {
        for (const raw of text.split(/[\s'"`{},?]+/)) {   // 不按 : 拆，hover:x / md:flex 的变体前缀要留着
            if (raw === ':') continue;
            if (!raw) continue;
            const [t, variant] = twBase(raw);
            const isPrefix = TW_PREFIX.test(t), isWord = TW_WORDS.has(t);
            if (!isPrefix && !isWord) continue;
            if (variant || /\[[^\]]+\]/.test(t)) return true;
            if (seen.has(t)) continue;
            seen.add(t);
            if (isPrefix) dashed++;
            if ((seen.size >= 2 && dashed >= 1) || seen.size >= 4) return true;
        }
    }
    return false;
}

/**
 * 每个库什么时候加（键 = FRAME_LIBS 的 name）。正则或函数，参数是前端卡的代码。
 *   fontawesome：fa- 开头的类名、fas / far / fab / fal / fad / fat、写了 font-awesome / FontAwesome。
 *   jquery：$( 、$. 、jQuery（`${` 是模板字符串不算）。
 *   vue：Vue、createApp、defineComponent、petite-vue（只有 v-if / {{ }} 模板、没有 Vue 入口的卡本来也跑不起来，不单独认）。
 *   tailwind：见 usesTailwind。
 *   lodash / zod / yaml / klona：同以前（mvu-detect.js LIB_WHEN、lodash 的 _ 规则）。
 */
export const LIB_RULES = Object.freeze({
    fontawesome: /\bfa-[a-z0-9][\w-]*|\bfa[srlbdt]\b|font-?awesome/i,
    jquery: /(^|[^\w$])\$\s*\(|(^|[^\w$])\$\s*\.\s*[A-Za-z_]|\bjQuery\b/,
    vue: /\bVue\b|\bcreateApp\s*\(|\bdefineComponent\s*\(|petite-vue/,
    tailwind: usesTailwind,
    lodash: /(^|[^\w$.])_\s*[.(]/,
    zod: LIB_WHEN.zod,
    yaml: LIB_WHEN.yaml,
    klona: LIB_WHEN.klona,
});
/** 卡代码里有没有从外面拉代码：<script src=…>、静态 / 动态 import 一个地址（http(s)、// 开头） */
export function usesExternalScript(code) {
    const s = String(code ?? '');
    return /<script\b[^>]*\bsrc\s*=/i.test(s) || /\bimport\s*(?:[\w${}\s,*]+\s+from\s*)?\(?\s*["'`](?:https?:)?\/\//i.test(s);
}
const ruleHit = (rule, code) => (typeof rule === 'function' ? rule(code) : rule instanceof RegExp ? rule.test(code) : rule === 'always');

/**
 * 这一个前端卡要注入的库（按 FRAME_LIBS 的顺序）。all = 逃生开关开着（四个常用库总是加）
 * @param {string} code
 * @param {{name: string}[]} libs  render.js FRAME_LIBS
 * @param {{all?: boolean}} [o]
 */
export function frameLibNames(code, libs, { all = false } = {}) {
    const s = String(code ?? '');
    // 卡自己从外面拉代码（<script src>、import 远程模块）：那份代码用了什么库看不到，照旧行为四个都加（任务要求「这类卡不受影响」）
    if (usesExternalScript(s)) all = true;
    return libs.filter(l => (all && ALWAYS_BEFORE.includes(l.name)) || ruleHit(LIB_RULES[l.name], s)).map(l => l.name);
}

/** Font Awesome 要内联哪些字重的字体：用到 FA 就有 solid（v6 默认的 fa / fa-solid / fas）；写了 fa-regular / far 加 regular；fa-brands / fab 加 brands */
export function faWeights(code) {
    const s = String(code ?? '');
    const out = ['solid'];
    if (/\bfa-regular\b|\bfar\b/.test(s)) out.push('regular');
    if (/\bfa-brands\b|\bfab\b/.test(s)) out.push('brands');
    return out;
}

// ───────────────────────────── 内联 ─────────────────────────────

/**
 * 库文本 → 内联标签。文本里能提前结束标签的写法换掉：脚本里 </script → <\/script（JS 字符串里 \/ 就是 /）、<!-- → <\!--
 * （HTML 解析 script 内容时 <!-- 后面跟 <script 会进「转义」状态，可能把后面的 </script> 吞掉）；样式里 </style → <\/style（CSS 字符串里 \/ 也是 /）。
 * 实际 vendor 里的这几个库都没有这些写法（检查过），这是兜底。
 * @param {{kind: 'js'|'css', unwrap?: string}} lib
 * @param {string} text
 */
export function inlineLibTag(lib, text) {
    const t = String(text);
    // <style> 是 RAWTEXT，只有 </style 能结束它，<!-- 没有特殊含义（CSS 里还是合法的 CDO 记号），不动
    if (lib.kind === 'css') return `<style>${t.replace(/<\/(style)/gi, '<\\/$1')}</style>`;
    const body = t.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
    const unwrap = lib.unwrap ? `<script>if(self.${lib.unwrap}&&typeof self.${lib.unwrap}.${lib.unwrap}==='function')self.${lib.unwrap}=self.${lib.unwrap}.${lib.unwrap};</script>` : '';
    return `<script>${body}</script>${unwrap}`;
}

/** FA 的字体文件（相对 all.min.css 是 ../webfonts/x） */
export const FA_FONTS = Object.freeze({ solid: 'fa-solid-900.woff2', regular: 'fa-regular-400.woff2', brands: 'fa-brands-400.woff2' });

/**
 * 改写 FA 的 CSS：给了 data URI 的字重，@font-face 的 src 换成只有那个 data URI（去掉 ttf 退路）；其余 url(../webfonts/x) 改成绝对地址（真用到才取）。
 * @param {string} css
 * @param {string} webfontsBase  webfonts 目录的绝对地址（以 / 结尾）
 * @param {Record<string, string>} dataUris  文件名 → data URI
 */
export function rewriteFaCss(css, webfontsBase, dataUris = {}) {
    // 同一个字体文件在 CSS 里出现好几次（solid：v6 的 "Font Awesome 6 Free"、v5 兼容的 "Font Awesome 5 Free"、v4 兼容的 "FontAwesome"）。
    // 只把【第一次】（v6 那条，all.min.css 里排在最前，fa / fas / fa-solid 等类用的就是它）换成 data URI，免得一份 srcdoc 里塞三遍；
    // 后两条兼容字体族只有卡自己写 font-family: "Font Awesome 5 Free" / FontAwesome 时才用到，留绝对地址、真用到才取
    const used = new Set();
    return String(css).replace(/src:url\(\.\.\/webfonts\/([\w.-]+?)\.woff2\) format\("woff2"\),url\(\.\.\/webfonts\/[\w.-]+?\.ttf\) format\("truetype"\)/g, (m, base) => {
        const file = `${base}.woff2`;
        if (dataUris[file] && !used.has(file)) { used.add(file); return `src:url(${dataUris[file]}) format("woff2")`; }
        return m.replace(/url\(\.\.\/webfonts\//g, `url(${webfontsBase}`);
    }).replace(/url\(\.\.\/webfonts\//g, `url(${webfontsBase}`);
}

// ───────────────────────────── 主页面取文本（浏览器） ─────────────────────────────

/** 等库文本最多多久（毫秒）；超时退回外链 */
export const LIB_WAIT_MS = 3000;
const textCache = new Map();   // 库名 → Promise<string|null>
const faCache = new Map();     // 字重组合 'solid,regular' → Promise<string|null>（改写好的 CSS）
const fontCache = new Map();   // 文件名 → Promise<string|null>（data URI）

function fetchText(url) {
    return fetch(url).then(r => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))));
}
function toDataUri(buf, mime) {
    const u = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768));
    return `data:${mime};base64,${btoa(s)}`;
}
/** 同一个键只取一次；取失败（null）不记住，下一个 iframe 再试（离线一会儿又连上的情况） */
function once(cache, key, make) {
    if (!cache.has(key)) {
        cache.set(key, make().catch(() => null).then(v => { if (v == null) cache.delete(key); return v; }));
    }
    return cache.get(key);
}
function fontDataUri(url, file) {
    return once(fontCache, file, () => fetch(url).then(r => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`)))).then(b => toDataUri(b, 'font/woff2')));
}

let warned = false;
/**
 * 取这几个库的文本（每个库整个会话只取一次）。最多等 waitMs；没取到的库不在结果里（调用方退回外链）。
 * @param {string[]} names
 * @param {{libs: {name: string, kind: string, path: string}[], base: string, code?: string, waitMs?: number, onFail?: (msg: string) => void}} o
 * @returns {Promise<Record<string, string>>}  库名 → 文本（FA 是改写好字体地址的 CSS）
 */
export async function loadFrameLibs(names, { libs, base, code = '', waitMs = LIB_WAIT_MS, onFail } = {}) {
    if (typeof fetch !== 'function' || !names.length) return {};
    const jobs = names.map(n => {
        const lib = libs.find(l => l.name === n);
        if (!lib) return Promise.resolve([n, null]);
        const url = new URL(lib.path, base).href;
        if (n === 'fontawesome') {
            const weights = faWeights(code);
            const key = weights.join(',');
            const fontsBase = new URL('../webfonts/', url).href;
            // 字体没取到的字重留绝对地址（真用到时 iframe 自己去取）；CSS 本身没取到才算这个库失败
            return once(faCache, key, () => Promise.all([
                once(textCache, n, () => fetchText(url)),
                ...weights.map(w => fontDataUri(new URL(FA_FONTS[w], fontsBase).href, FA_FONTS[w])),
            ]).then(([css, ...uris]) => {
                if (css == null) return null;
                const map = {};
                weights.forEach((w, i) => { if (uris[i]) map[FA_FONTS[w]] = uris[i]; });
                return rewriteFaCss(css, fontsBase, map);
            })).then(t => [n, t]);
        }
        return once(textCache, n, () => fetchText(url)).then(t => [n, t]);
    });
    // 超时时已经取回来的照用，没回来的这次外链（取的请求不取消，回来后进缓存，下一个 iframe 就能内联）
    const out = {};
    const tracked = jobs.map(j => j.then(([n, t]) => { if (typeof t === 'string') out[n] = t; }));
    let timer;
    const timeout = new Promise(r => { timer = setTimeout(() => r('timeout'), waitMs); });
    const res = await Promise.race([Promise.all(tracked), timeout]);
    clearTimeout(timer);
    const missing = names.filter(n => !(n in out));
    if (missing.length && !warned && onFail) {
        warned = true;
        onFail(res === 'timeout' ? `前端卡的库 ${missing.join('、')} ${waitMs / 1000} 秒内没取回来，这次改用外链加载`
            : `前端卡的库 ${missing.join('、')} 没取到（离线或出错），改用外链加载`);
    }
    return { ...out };
}

/** 测试用：清掉缓存（不影响别的） */
export function _resetFrameLibCache() { textCache.clear(); faCache.clear(); fontCache.clear(); warned = false; }
