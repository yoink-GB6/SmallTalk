// Clippings 的「原貌」（2026-12-05）：带美化正则的卡，摘抄下面现画一个小窗口，显示划线所在那一整楼在聊天区里的样子，划线处标亮。
// 不是截图，是用聊天区同一条显示管线现画的；只读、静态，不跑任何脚本。界面接在 tab-excerpts.js 里。
//
// 规则（用户定的）：
//   - 每张卡都有原貌（2026-12-05 用户改的：没有正则也有 Markdown 排版、引号、斜体、折叠栏，原貌就是"那一楼在聊天区里的样子"）。
//     跑的正则 = 聊天区打开这张卡时跑的那一组：全局 → 当前预设 → 这张卡自带（pipeline.js allScripts）；关掉的（disabled）一律不跑。
//     我们没有「许可」这一层：卡自带正则导入后由「正则」页的开关管，开关就是 disabled。
//   - 画划线所在的第一楼（跨楼的取 from.floor），当前候选的原文；划线不在当前候选上（isShown 为假）就不标亮。
//   - Clippings 的卡这一层是手风琴（同一时间只展开一张），所以任何时候只为一张卡准备正则（src 里只存一张卡）。换卡 / 收起就把缓存清掉。
//   - 懒加载：窗口先是一个空壳，进入可见范围（IntersectionObserver）才读存档、画。tab-excerpts.js 每次 draw 都会整页重画，
//     所以画好的 HTML 按楼缓存（同一楼的几条划线共用一次渲染），重画时只是重新解析一遍 HTML。
//
// 安全（主页面里有用户的模型 key；楼层内容来自第三方卡和模型输出，一律不可信）：
//   - 和聊天区走同一个净化：render.js formatMessage（showdown → encodeStyleTags → DOMPurify（同一个实例、同样的钩子：class 加 custom-、链接
//     noopener noreferrer、禁 <style>/<form>/action）→ decodeStyleTags）。唯一的参数差别是 <style> 选择器的前缀：聊天区是
//     CHAT_STYLE_PREFIX（.mes_text 且不在 .clip-look 里），这里是 LOOK_STYLE_PREFIX（.mes_text 且在 .clip-look 里），两者优先级都和酒馆的
//     `.mes_text ` 一样——卡的样式只作用在原貌窗口里面，不碰 Clippings 界面、手机壳、聊天区；当前卡在聊天区的样式也不漏进别的卡的原貌。
//
// 长得和聊天区一样（2026-12-05 用户要求「就该和聊天区那一楼一样」）：同源，而不是另抄一份数值——
//   - 结构：.clip-look（窗口，相当于 #chat）> .mes[data-role] > .mes_block > .mes_head（名字）+ .mes_text（正文）。style.css 里 .mes / .mes_text
//     的基础排版和各主题规则（themes/<id>/theme.css）于是原样生效；少数写在 #chat / #sheld 下的规则（窗口底色、mi vida / bubble gum 的楼层底）把选择器
//     扩成同时匹配 .clip-look；继承下来的字体 / 字号 / 行高 / 颜色在 style.css 和 body 共用一条规则。
//   - 主题变量：手机里有些主题会改写 --accent 等变量，原貌窗口上把 :root 的自定义属性里和这里不同的那些照 :root 的值写回去（copyRootVars），
//     于是窗口里的变量和聊天区（它们都只从 :root 继承）一致。
//   - 防误认：窗口不在 #chat 里、.mes 上不带 mesid / 酒馆那些属性；我们自己按 .mes / .mes_text 找楼层的代码都限定在 #chat 里（划线、搜索、
//     删存档时的 unmountMessage、顶栏跟色），dom.js 的 $ 会跳过 .mes_text 里的元素。直通模式的卡脚本自己写的全页查询我们管不了（见 NOTES）。
//   - 不调 mountMessage：前端卡（isFrontend 的代码块）不升级成 iframe，换成一行静态占位；所以没有 iframe、没有 postMessage、不发任何宿主事件。
//   - HTML 先解析进 <template>（惰性文档：不执行、不加载）再处理前端卡 / 媒体，最后才放进页面。
//   - 窗口里的内容 inert + pointer-events:none：按钮 / 链接 / 表单 / details 都点不着，也拿不到焦点；外层窗口照常能滚、点了跳转。
//   - 和聊天区一样给内容加 contain: paint + isolation: isolate：卡的 position:fixed 遮罩出不了这个窗口。
//   - <img> 加 referrerpolicy=no-referrer、loading=lazy；<audio>/<video> 去掉 autoplay。外链图片照样加载（和聊天区 allowExternalMedia 一致）。
//
// 只读：不写任何存储、不切存档、不发模型请求。别的存档的楼层用 store.get(chatKey) 读（和 tab-excerpts.js gather 读划线是同一个入口）。
// UI 模块之间有故意保留的循环依赖：本文件顶层只放声明，不调用兄弟 ui 模块的函数。

import { h } from './dom.js';
import { state, persist } from './state.js';
import { store } from '../store.js';
import { cardKey, chatKey } from '../migrate.js';
import { formatMessage, isFrontend, LOOK_STYLE_PREFIX, THEME_ALIAS_VARS } from '../render.js';
import { normalizeAuthorNote } from '../author-note.js';
import { chatDoc, mapFloor, rawToVisible, visibleHighlights, frontendFences, htmlReadable } from '../highlight.js';
import { allScripts, macroContext, displayMapFor, displaySplit } from './pipeline.js';   // 循环依赖：只在函数体里调用
import { paintReasoning } from './reasoning-block.js';   // 楼层里「思考」的折叠块（叶子模块）
import { collectText, makeRange, SKIP } from './highlight-ui.js';         // 同上
import { chatSurfaceColor, floorLayerColor, layerColor, pickOpaque } from './topbar-tint.js';                     // 这个模块不导入任何东西
import { THEME_SHEET_ID } from '../themes.js';                                                                     // 纯数据，不导入任何模块

// ───────────── 非当前卡的原貌放进 Shadow DOM（2026-12-12，用户定的） ─────────────
// 为什么：当前卡开了「应用全局美化」（直通模式）时，卡的脚本往整站写样式、改页面，会染到别的卡的原貌上。
// 非当前卡的原貌内容画在窗口元素（宿主，仍是 .clip-look）的 shadow 里：整站的样式、脚本写进 document.head 的 <style> 都够不着；
// 里面只有 style.css 和当前主题样式文件的拷贝（见 lookSheet / lookThemeSheet）+ 这张卡自己的正则 / <style>。当前卡照旧画在普通 DOM 里（带着全局美化的效果）。
// 这是外观隔离，不是安全边界（shadow 是 open 的，测试要进去看）。
// 样式办法：把 style.css（只认 href 是 style.css 的那张表，脚本注入的 <style> 没有 href，进不来）的规则逐条改写选择器后做成一张
// 共用的 CSSStyleSheet 挂给每个 shadow：:root / html → .lk-root（shadow 里的外层包裹，带着 :root 的 data-* 属性和 class），
// body → .lk-body（shadow 里没有，只是不报错）。于是 :root{主题变量}、:root[data-theme=…] .mes… 这类依赖外祖先的规则在 shadow 里照样匹配；
// 变量由 .lk-root 自己重新声明，宿主上被全局美化改过的 :root 变量传不进来。
// 带不进来的：写在 #chat / #sheld / body 下面的规则（shadow 里没有这些祖先，如 #chat .mes_head 的手型）；@font-face / @property（本来就是文档级的，字体照样能用）；
// phone.css 里手机壳对变量的局部改写（原来靠 copyRootVars 写回；现在直接用 style.css 的主题值，两者在窗口里本来就是想要一致）；
// 运行时才写到 :root 行内的变量（装饰图 --xx-deco-pick 等，只有桌面 / 壁纸用，不影响楼层排版）。
// 当前主题的样式文件（2026-12-16 起每套非默认主题是单独的 themes/<id>/theme.css，<link id="theme-sheet">，排在 style.css 之后）：
// 同样逐条改写后单独做成一张表，排在 style.css 那张后面（和主文档里的先后一致）；按文件地址缓存，换了主题就换一张。
// 这张表用 baseURL = 那个文件的地址建，表里相对本文件写的 url()（themes/<id>/ 下的图）在 shadow 里照样指向原来的文件。
// 主题文件里 .mes 的规则（mi vida 的片边、bubble gum 的双层边……）就是靠它进原貌的。
let sheetCache;   // undefined 还没建；null 建不了（退回不用 shadow，原样画在普通 DOM 里）；否则 CSSStyleSheet
const themeSheetCache = new Map();   // 主题样式文件的地址 → CSSStyleSheet（建不了 = null）
const themeStyleCache = new WeakMap();   // 导入的主题挂的那个 <style> 元素 → 同上（元素换掉了自然释放）
let postSheet = null;                // SHEET_POST 单独一张，排在最后（主题表插在 style.css 那张和它中间）
const rewriteSel = s => s.replace(/:root(?![\w-])/g, '.lk-root').replace(/(^|[\s,(>+~])html(?![\w-])/g, '$1.lk-root').replace(/(^|[\s,(>+~])body(?![\w-])/g, '$1.lk-body');
function sheetText(rules) {
    let out = '';
    for (const r of rules) {
        try {
            if (r instanceof CSSStyleRule) out += rewriteSel(r.selectorText) + r.cssText.slice(r.selectorText.length) + '\n';
            else if (r instanceof CSSMediaRule) out += `@media ${r.media.mediaText} {\n${sheetText(r.cssRules)}}\n`;
            else if (r instanceof CSSSupportsRule) out += `@supports ${r.conditionText} {\n${sheetText(r.cssRules)}}\n`;
            else if (r instanceof CSSKeyframesRule) out += r.cssText + '\n';
            // 样式的三层（2026-12-17）：style.css 整个在 @layer juttu-base { } 里、主题文件在 @layer juttu-theme { } 里（「聊天里的字一律能选」是 juttu-base 里的子层），
            // 原样带进 shadow；style.css 第一条的层序声明 @layer juttu-base, juttu-theme; 也带上。层外的只有 !important 规则（上面 CSSStyleRule 那支照常处理）
            else if (typeof CSSLayerBlockRule !== 'undefined' && r instanceof CSSLayerBlockRule) out += `@layer ${r.name} {\n${sheetText(r.cssRules)}}\n`;
            else if (typeof CSSLayerStatementRule !== 'undefined' && r instanceof CSSLayerStatementRule) out += r.cssText + '\n';
            // @font-face / @property / @import 等：文档级的，shadow 里不用也能用到；跳过
        } catch { /* 一条规则读不出来就跳过 */ }
    }
    return out;
}
// 这两段是我们自己的默认样式，所以也写进 juttu-base 层（2026-12-17）：开头那条排在 style.css 所有规则前面、收尾那条排在后面，先后和分层之前一样；
// 不写进层的话它们会成为 shadow 里"不在层里的普通声明"，压过 style.css 和主题的一切（那是卡的位置）。
const SHEET_PRE = '@layer juttu-base {\n.lk-root { all: initial; display: block; }\n}\n';   // 先把宿主上继承来的字体 / 颜色等全断掉（自定义属性不受 all 影响）
// 窗口盒子（限高、滚动、内边距、边框、底色）留给宿主；shadow 里的 .clip-look 只是让"在 .clip-look 里"的选择器（卡 <style> 前缀等）能匹配的锚点
const SHEET_POST = '@layer juttu-base {\n.lk-root > .clip-look { margin: 0; max-height: none; overflow: visible; padding: 0; border: 0; border-radius: 0; background: none; cursor: inherit; }\n}\n';
function lookSheet() {
    if (sheetCache !== undefined) return sheetCache;
    sheetCache = null;
    try {
        if (typeof CSSStyleSheet === 'undefined' || !('adoptedStyleSheets' in Document.prototype) || typeof Element.prototype.attachShadow !== 'function') return null;
        let text = '';
        for (const s of document.styleSheets) if (s.href && /\/style\.css(?:[?#]|$)/.test(s.href)) text += sheetText(s.cssRules);
        if (!text) return null;
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(SHEET_PRE + text);
        const post = new CSSStyleSheet();
        post.replaceSync(SHEET_POST);
        postSheet = post;
        sheetCache = sheet;
    } catch (e) { console.warn('原貌：样式表准备失败，退回不隔离', e?.message ?? e); }
    return sheetCache;
}
/** 当前主题样式文件改写后的那张表（默认主题 / 文件还没加载好 / 建不了 = null，原貌里就没有主题规则，和主文档此刻一致） */
// 导入的主题（2026-12-17）挂的是 <style id="theme-sheet">（没有 href，图都是 data URL）：同样逐条改写，缓存按那个元素本身（换主题 / 换内容时 theme.js 换的是新元素）
function lookThemeSheet() {
    const link = document.getElementById(THEME_SHEET_ID);
    let src = null;
    try { src = link?.sheet ?? null; } catch { src = null; }
    const key = link?.tagName === 'STYLE' ? link : link?.href;
    if (!src || !key) return null;
    const cache = typeof key === 'string' ? themeSheetCache : themeStyleCache;
    if (cache.has(key)) return cache.get(key);
    let sheet = null;
    try {
        sheet = new CSSStyleSheet({ baseURL: typeof key === 'string' ? key : document.baseURI });
        sheet.replaceSync(sheetText(src.cssRules));
    } catch (e) { sheet = null; console.warn('原貌：主题样式准备失败', e?.message ?? e); }
    cache.set(key, sheet);
    return sheet;
}
/** 挂给 shadow 的几张表，先后同主文档：style.css 改写版 → 当前主题文件改写版（有的话）→ 收尾那几条 */
const lookSheets = base => [base, lookThemeSheet(), postSheet].filter(Boolean);
/** shadow 里的外层包裹：带 :root 的 data-* 属性和 class（主题规则认它们） */
function lkRoot() {
    const root = h('div', { class: 'lk-root' });
    for (const a of document.documentElement.attributes) if (a.name.startsWith('data-')) root.setAttribute(a.name, a.value);
    for (const c of document.documentElement.classList) root.classList.add(c);
    return root;
}

const BODY_CLASS = 'clip-look-body';   // 原貌里的 .mes_text 另带这个 class（本文件和样式认它）
const LOOK_SKIP = `${SKIP}, .clip-look-frontend`;   // 可见文字的拼法：同聊天区，再跳过我们自己的前端卡占位
const HL_NAME = 'st-hl-look';
const hlSupported = () => typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight !== 'undefined';

/** 管显示的、启用的正则（只用来算缓存签名） */
const isDisplayScript = s => !!s && s.disabled !== true && s.markdownOnly === true && typeof s.findRegex === 'string' && s.findRegex !== ''
    && Array.isArray(s.placement) && (s.placement.includes(1) || s.placement.includes(2));
/** 正则组的签名：开关 / 内容变了，画好的缓存就作废 */
const scriptsSig = list => JSON.stringify(list.filter(isDisplayScript).map(s => [s.id, s.findRegex, s.replaceString, s.placement, s.minDepth, s.maxDepth, s.trimStrings, s.substituteRegex]));

/**
 * 现在准备着的那张卡：{cardId, card, ready, loading}。card：非当前卡从存储读的卡对象（当前卡每次现取 state.card，正则页的开关立刻生效）。
 * chats：存档 id → Promise<{messages, ctx}|null>；renders：'存档id/楼号' → {sig, content, html, dm, fm?, visible?}
 */
let src = null;
let io = null;                  // 懒加载的 IntersectionObserver
const jobs = new WeakMap();     // 空壳元素 → 画它的函数
const live = new Map();         // 画好的窗口 → 它的高亮 Range[]（重建 CSS.highlights 用）

/** 清掉画出来的东西（tab-excerpts.js draw 重画前调；换卡时连缓存一起清） */
export function resetLookDom() {
    io?.disconnect();
    live.clear();
    varsCache = null;
    if (hlSupported()) CSS.highlights.delete(HL_NAME);
}

/** 连缓存一起清：换卡、收起卡、切页签进来（存储里的东西可能变了） */
export function clearLooks() {
    resetLookDom();
    src = null;
}

/**
 * 这张卡（手风琴里展开的那张）准备好画原貌了没有。没准备好（非当前卡要从存储读卡对象）时返回 false 并开始准备，准备好了调 onReady（tab-excerpts.js 重画）。
 * @param {string|null} cardId
 * @returns {boolean}
 */
export function lookCardReady(cardId, onReady) {
    if (!cardId) { if (src) clearLooks(); return false; }
    // 换了卡；或者准备的时候它是当前卡（没从存储读卡对象）、现在不是了：重新准备
    if (src?.cardId !== cardId || (src.cur && cardId !== persist.cardId)) {
        clearLooks();
        // 当前卡：正则就在 state.card 上，当场就绪。【不能】走下面的异步分支——async 函数在第一个 await 之前是同步执行的，
        // 当前卡没有 await，onReady（= draw）会在调用方的 draw 还没画完时被重入调用，外层 draw 接着用「没准备好」的结果把页面盖掉
        // （2026-12-05 全量回归里「美化卡成了当前卡」那条就是这么挂的）
        src = { cardId, card: null, cur: cardId === persist.cardId, ready: cardId === persist.cardId, chats: new Map(), renders: new Map() };
        if (!src.ready) {
            const mine = src;
            (async () => {
                try { mine.card = (await store.get(cardKey(cardId)))?.card ?? null; } catch (e) { console.warn('原貌：读卡失败', e?.message ?? e); }
                mine.ready = true;
                if (src === mine) setTimeout(() => { if (src === mine) onReady?.(); }, 0);   // 一定在调用方的 draw 结束之后
            })();
            return false;
        }
    }
    return src.ready;
}

/** 这张卡在聊天区里会跑的正则组（全局 → 当前预设 → 卡自带） */
function scriptsNow() {
    if (src.cardId === persist.cardId) return allScripts();
    return src.card ? allScripts(src.card) : [];
}
const cardNow = () => (src.cardId === persist.cardId ? state.card : src.card);

/** 一个存档的消息和宏上下文：当前存档用内存里的，别的从存储读（只读） */
function chatData(chatId) {
    const cur = src.cardId === persist.cardId && chatId === persist.chatId;
    if (cur) return Promise.resolve({ messages: state.chat, ctx: macroContext(state.chat, structuredClone(state.variables)), current: true });
    if (!src.chats.has(chatId)) {
        const { cardId } = src;
        src.chats.set(chatId, (async () => {
            const rec = await store.get(chatKey(cardId, chatId));
            if (!rec || !Array.isArray(rec.messages)) return null;
            const vars = { local: structuredClone(rec.variables && typeof rec.variables === 'object' ? rec.variables : {}), global: structuredClone(state.variables.global ?? {}) };
            const ctx = macroContext(rec.messages, vars, {}, { card: cardNow() ?? { name: '' }, seed: `${cardId}:${chatId}`, authorNote: normalizeAuthorNote(rec.authorNote).prompt });
            return { messages: rec.messages, ctx, current: false };
        })().catch(e => { console.warn('原貌：读存档失败', e?.message ?? e); return null; }));
    }
    return src.chats.get(chatId);
}

/** 一楼 → 渲染结果（按楼缓存；原文和正则组都没变就复用） */
function renderFloor(chatId, data, floor) {
    const msg = data.messages[floor];
    if (!msg || typeof msg.content !== 'string') return null;
    const scripts = scriptsNow();
    const sig = scriptsSig(scripts);
    const key = `${chatId}/${floor}`;
    const hit = src.renders.get(key);
    // 楼数也比：楼数变了楼层深度就变（显示正则的 minDepth / maxDepth 看它）
    // 开头的思考（pipeline.js displaySplit）：「杂项」页的开关变了也要重画
    const split = displaySplit(msg);
    if (hit && hit.sig === sig && hit.content === msg.content && hit.len === data.messages.length && hit.split.offset === split.offset) return hit;
    const dm = displayMapFor(msg, floor, { chat: data.messages, scripts, ctx: data.ctx });
    const html = formatMessage(dm.text, { stylePrefix: LOOK_STYLE_PREFIX });
    const out = { sig, content: msg.content, len: data.messages.length, html, dm, fm: null, visible: null, split };
    src.renders.set(key, out);
    return out;
}

/**
 * :root 上的自定义属性（主题变量）里，和原貌窗口所在位置（手机里，有的主题会改写 --accent 等）不同的那些：{名字: :root 的值}。
 * 聊天区的变量都只从 :root 继承（只有直通模式的美化会在 #sheld 上另写，那是当前卡专属，原貌不跟），所以写回这些就和聊天区一致。
 * Chromium 的 getComputedStyle 能列出自定义属性；列不出来的浏览器退回一份固定名单。每次整页重画算一次（resetLookDom 清掉）。
 */
let varsCache = null;
const FALLBACK_VARS = ['--text', '--dim', '--accent', '--accent-text', '--bg', '--bg-chat', '--bg-image-chat', '--bg-image-repeat', '--bg-image-size',
    '--panel', '--panel-2', '--line', '--bot-bg', '--user-bg', '--font-chat', '--font-ui', '--font-mono', '--font-size-base', '--line-height-base',
    '--font-size-sm', '--radius-message', '--radius-control', '--shadow-card', '--border-width', '--hl-line',...THEME_ALIAS_VARS];
function rootVarsFor(host) {
    if (varsCache) return varsCache;
    const root = getComputedStyle(document.documentElement), here = getComputedStyle(host);
    let names = [];
    for (let i = 0; i < root.length; i++) if (root[i].startsWith('--')) names.push(root[i]);
    if (!names.length) names = FALLBACK_VARS;
    varsCache = [];
    for (const n of names) {
        const v = root.getPropertyValue(n);
        if (v !== here.getPropertyValue(n)) varsCache.push([n, v]);
    }
    // 窗口底色 = 聊天区此刻垫底的不透明颜色（topbar-tint.js 同一个规则：卡的层 → #chat → #sheld → #bg1 → body，渐变取第一个不透明色标）。
    // 不管是不是当前卡都用它（用户定的）：直通美化把深色画在 #bg1 / #sheld 上时，原貌里按深色配的字才有对的底。只是纯色，不抄背景图；
    // 找不到（只有背景图）就不写，退回 style.css 里和 #chat 共用的底色规则。每次整页重画取一次，不实时盯
    const bg = chatSurfaceColor();
    if (bg) varsCache.push(['background', bg]);
    return varsCache;
}

/**
 * 净化后的 HTML → 原貌里的一楼：.mes[data-role] > .mes_block > .mes_head（名字）+ .mes_text.clip-look-body（正文）。
 * 和聊天区同样的 class（不带 mesid 等酒馆属性、没有操作按钮），所以同一套样式规则生效。静态：前端卡换占位，媒体不自动播。
 * 返回 {mes, body}
 */
function buildFloor(html, msg, split = null) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;   // <template> 的内容是惰性文档：这一步不执行、不加载任何东西
    const root = tpl.content;
    for (const pre of [...root.querySelectorAll('pre')]) {
        if (!root.contains(pre) || !isFrontend(pre.textContent || '')) continue;
        pre.replaceWith(h('div', { class: 'clip-look-frontend' }, '（前端卡，回到聊天里看）'));
    }
    for (const m of root.querySelectorAll('audio, video')) { m.removeAttribute('autoplay'); m.setAttribute('preload', 'none'); }
    for (const img of root.querySelectorAll('img')) { img.setAttribute('referrerpolicy', 'no-referrer'); img.setAttribute('loading', 'lazy'); }
    const body = h('div', { class: `mes_text ${BODY_CLASS}` });
    // 同 render.js mountMessage：卡的 position:fixed 出不了正文，z-index 限在里面
    body.style.contain = 'paint';
    body.style.isolation = 'isolate';
    body.append(root);
    const block = h('div', { class: 'mes_block' },
        h('div', { class: 'mes_head' }, h('span', { class: 'mes_name' }, String(msg.name ?? ''))),
        body);
    const mes = h('div', { class: 'mes clip-look-mes', 'data-role': msg.role === 'user' ? 'user' : 'assistant' }, block);
    // 开头的思考：和聊天区同一个折叠块，收起着（整楼 inert，点不开——要看思考回聊天里看）
    if (split) paintReasoning(block, split);
    mes.inert = true;   // 整楼只读：里面的按钮 / 链接 / 表单 / details 都点不着、拿不到焦点
    return { mes, body };
}

/**
 * 划线整段落在第几个前端卡的源码里（按原文扫，highlight.js frontendFences），就在第几个占位下面加一行被划的字（纯文字，textContent），
 * 返回盖住这行字的 Range。不在前端卡里 / 占位对不上 = null。
 * 只在一一对得上时才挂（宁可不挂也不挂错）：占位个数 = 显示文字里前端卡围栏块的个数 = 原文里的个数，而且显示里第 k 块就是原文第 k 块搬过来的
 * （它的正文开头对回原文第 k 块的正文开头）。显示正则另造出 / 吃掉前端卡、原文里还有不在围栏里的整页 HTML（也画成占位）时个数对不上 → 不挂。
 */
function frontendLine(body, r, start, end) {
    if (!r.dm?.src) return null;
    // 围栏扫描每一楼只做一次（记在这一楼的渲染缓存上，同一楼好几条划线共用），不随划线条数放大
    const fs = r.fenceInfo ??= { raw: frontendFences(r.content), shown: frontendFences(r.dm.text) };
    const k = fs.raw.findIndex(f => start >= f.bodyStart && end <= f.bodyEnd);
    if (k < 0) return null;
    const holders = body.querySelectorAll('.clip-look-frontend');
    if (holders.length !== fs.raw.length || fs.shown.length !== fs.raw.length) return null;
    if (r.dm.src[fs.shown[k].bodyStart] !== fs.raw[k].bodyStart) return null;
    const ph = holders[k];
    if (!ph) return null;
    const text = htmlReadable(r.content.slice(start, end));   // 只对切出来的这一小段去标签
    if (!text) return null;
    const line = h('div', { class: 'clip-look-frontend-hl' }, text.length > 300 ? `${text.slice(0, 300)}……` : text);
    ph.append(line);
    const range = document.createRange();
    range.selectNodeContents(line);
    return range;
}

/** 包含这个 Range 的所有 <details> 祖先展开（原貌是 inert 的，收着的折叠栏用户点不开；别的折叠栏保持原样） */
function openDetailsAround(range, stop) {
    for (const n of [range.startContainer, range.endContainer, range.commonAncestorContainer]) {
        for (let e = n.nodeType === 1 ? n : n.parentElement; e && e !== stop; e = e.parentElement) if (e.tagName === 'DETAILS') e.open = true;
    }
}

function repaintLookHl() {
    if (!hlSupported()) return;
    const all = [];
    for (const [el, ranges] of live) { if (el.isConnected) all.push(...ranges); else live.delete(el); }
    if (all.length) CSS.highlights.set(HL_NAME, new Highlight(...all)); else CSS.highlights.delete(HL_NAME);
}

/** 真正画一个窗口：读存档 → 渲染 → 放进去 → 标亮 → 滚到划线 */
async function mount(el, chatId, hl, onFail) {
    const mine = src;
    const data = await chatData(chatId);
    if (src !== mine || !el.isConnected) return;
    const floor = hl.from.floor;
    let r = null;
    try { r = data && renderFloor(chatId, data, floor); } catch (e) { console.warn('原貌：渲染失败', e?.message ?? e); }
    if (!r) { el.remove(); onFail?.(); return; }   // 那一楼不在了 / 对不上：不出原貌，调用方退回纯文字行
    const { mes, body } = buildFloor(r.html, data.messages[floor], r.split);
    // 非当前卡 → shadow（见上面「非当前卡的原貌放进 Shadow DOM」）；当前卡 / 建不了 shadow → 普通 DOM
    const sheet = src.cardId !== persist.cardId ? lookSheet() : null;
    let anchor = null;   // shadow 里的 .clip-look
    if (sheet) {
        const sr = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
        sr.adoptedStyleSheets = lookSheets(sheet);
        anchor = h('div', { class: 'clip-look' }, mes);
        const root = lkRoot();
        root.append(anchor);
        sr.replaceChildren(root);
        // 宿主窗口的盒子：外层的规则吃宿主上的变量（可能被全局美化改过）、也可能被 * {…} 之类的整站样式碰到，这里用 shadow 里的主题值行内钉死（!important）
        const cs = getComputedStyle(root), v = n => cs.getPropertyValue(n).trim();
        const pin = (n, val) => { if (val) el.style.setProperty(n, val, 'important'); };
        pin('padding', '8px');
        if (v('--border-width') && v('--line')) pin('border', `${v('--border-width')} solid ${v('--line')}`);
        pin('border-radius', v('--radius-control'));
    } else {
        for (const [n, v] of rootVarsFor(el.parentElement ?? el)) el.style.setProperty(n, v);
        el.replaceChildren(mes);
    }
    // 窗口底色（用户定的顺序）：① 这一楼自己画出来的卡的层（这张卡自己的正则 / <style> 给大块上的底色，非当前卡也跟它自己的走）；
    // ② 取不到 = 上面 rootVarsFor 已经写好的聊天区此刻的底色；③ 再没有 = style.css 的默认。
    // ① 要量宽度，所以在放进页面之后取（getBoundingClientRect 当场排版，还没画到屏幕上，不会先闪一下 ② 的颜色）
    let own = null;
    try { own = floorLayerColor(body, { skip: '.clip-look-frontend' }); } catch { /* 量不出来就用 ② */ }
    if (sheet) {
        // 非当前卡：① 本楼卡的层 → ② 主题默认的聊天区底色（--bg-chat，垫在页面底 --bg-page 上；不看聊天区此刻的颜色，那可能是当前卡的美化画的）
        if (own) el.style.setProperty('background', own, 'important');
        let theme = null;
        if (!own) {
            // 聊天区 / 页面底两层（#chat 用 --bg-chat、body 用 --bg-page，style.css 的规则），在 shadow 里用同样的变量量一遍，取第一个不透明的（同 topbar-tint chatSurfaceColor 的规则，只是量的是主题值、不是此刻页面上被美化过的）
            const probe = (c, i) => h('div', { style: `position:absolute;width:0;height:0;background-color:var(${c});background-image:var(${i})` });
            const pa = probe('--bg-chat', '--bg-image-chat'), pb = probe('--bg-page', '--bg-image-page');
            anchor.parentElement.append(pa, pb);
            theme = pickOpaque([pa, pb].map(p => { const c = getComputedStyle(p); return layerColor(c.backgroundColor, c.backgroundImage) ?? c.backgroundColor; }));
            pa.remove(); pb.remove();
        }
        const base = own ?? (theme ? `rgb(${theme.map(Math.round).join(' ')})` : null);
        if (base) el.style.setProperty('background', base, 'important');
        el.dataset.bg = own ? 'floor' : theme ? 'chat' : 'default';   // 'chat'：窗口底色就是这一楼的面（同聊天区取到底色时），楼层不再画主题的气泡底；default：只有背景图，用 style.css 的默认
        anchor.dataset.bg = el.dataset.bg;
    } else {
        if (own) el.style.setProperty('background', own);
        el.dataset.bg = own ? 'floor' : el.style.background ? 'chat' : 'default';
    }
    el.removeAttribute('aria-busy');
    // 标亮：可见文字 → 对照表（同聊天区 highlight-ui.js viewOf：mapFloor + displayMap），再把划线的原文区间换成 DOM Range
    let range = null;
    try {
        const view = collectText(body, LOOK_SKIP);
        if (r.visible !== view.visible || !r.fm) { r.fm = mapFloor(r.content, view.visible, { display: r.dm }); r.visible = view.visible; }
        const p = visibleHighlights([hl], chatDoc(data.messages), { floor })[0];
        if (p) {
            const span = p.whole ? { start: 0, end: view.visible.length } : rawToVisible(r.fm, p.start, p.end);
            range = span && makeRange(view, span.start, span.end);
            // 划在前端卡里的（2026-12-14）：原貌里前端卡只是一行静态占位，正文里没有这些字。占位下面多一行「被划的字」（去标签后的可读文字）并标亮
            if (!range && !p.whole) range = frontendLine(body, r, p.start, p.end);
        }
    } catch (e) { console.warn('原貌：标亮失败', e?.message ?? e); range = null; }
    el.dataset.hl = range ? '1' : '0';
    if (!range) { el.scrollTop = 0; return; }
    openDetailsAround(range, body);
    live.set(el, [range]);
    repaintLookHl();
    // 滚到划线：第一行离窗口顶部约 1/4。图片晚到撑高时校正几次（用户自己滚了就不管）
    let last = -1;
    const place = () => {
        if (!el.isConnected || (last >= 0 && Math.abs(el.scrollTop - last) > 2)) return;
        const rects = range.getClientRects();
        const rr = rects.length ? rects[0] : range.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        el.scrollTop = Math.max(0, el.scrollTop + (rr.top - box.top) - el.clientHeight * 0.25);
        last = el.scrollTop;
    };
    place();
    const until = Date.now() + 3000;
    for (const img of body.querySelectorAll('img')) if (!img.complete) img.addEventListener('load', () => { if (Date.now() < until) place(); }, { once: true });
}

/**
 * 一条划线的原貌窗口（空壳，进入可见范围才画）。调用方先用 lookCardReady 确认这张卡准备好了。
 * 窗口放在那一条的行里面，点它就是点那一行（单击跳转 / 双击改备注 / 批量里勾选），这里不另挂点击。
 * @param {string} chatId
 * @param {import('../types.js').Highlight} hl
 * @param {() => void} [onFail]  画不出来（那一楼不在了 / 对不上）时调：窗口已经拿掉，调用方把纯文字行露出来
 */
export function lookFor(chatId, hl, onFail) {
    const el = h('div', { class: 'clip-look', 'data-fk': 'clip-look', 'data-floor': String(hl.from.floor), 'aria-busy': 'true',
        title: '这一楼在聊天里的样子（只读；单击跳转过去）' });
    if (!io) {
        io = new IntersectionObserver(es => {
            for (const e of es) {
                if (!e.isIntersecting) continue;
                io.unobserve(e.target);
                jobs.get(e.target)?.();
            }
        }, { rootMargin: '200px 0px' });
    }
    jobs.set(el, () => { mount(el, chatId, hl, onFail); });
    io.observe(el);
    return el;
}
