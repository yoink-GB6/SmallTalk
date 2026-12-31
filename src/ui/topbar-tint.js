// RP 顶栏的底色跟着下面聊天区走（2026-12-01，用户说"卡 / 界面原本的样子不该被主题盖掉，顶栏和聊天区要是一个色调"）。所有主题都生效。
//
// 为什么要 JS：聊天区的底色可能被卡的美化改掉——卡的 CSS / 消息里的 <style>、正则美化、直通模式的脚本都可能改 #chat / #sheld / <body> 的背景。
//   这些改法五花八门（直接写选择器、改酒馆变量、给 <html> 加 class），CSS 里没法写"顶栏 = 聊天区现在实际的颜色"，只能读计算值。
//
// 和直通模式的颜色联动（theme-link.js）的分工：它管"脚本改了酒馆变量"——把对应的我们的变量内联写在 #top-bar / #sheld 上
//   （聊天区底色写成 #sheld 上的 --bg-chat，字色写成 #top-bar / #sheld 上的 color）。这里只读最终的计算值，所以它写过的值会被这里读到、以它为准；
//   这里只写 #top-bar 的 --topbar-bg 和 data-topbar-tone 两样，它不写这两样，互不覆盖。
//
// 规则：
//   - 底色（按优先级）：
//     0. 紧贴顶栏下方、实际画在最上面的那层（见下面「卡的层」）；
//     1. 依次读 #chat、#sheld、<body>，每一层取"画出来的颜色"：先看 background-image 里的渐变，有 alpha ≥ 0.95 的色标就取第一个；
//        没有再取计算 background-color（alpha ≥ 0.95）。半透明的跳过（它真正显示出来的颜色取决于后面那层）。取到的第一个写到 #top-bar 的 --topbar-bg 上
//        （style.css 里 #top-bar 的底是 var(--topbar-bg, var(--bg-page))）。url() 图片不读像素，照旧跳过。
//     都没有（比如只铺了背景图、底色全透明）→ 不写，CSS 退回页面底色。
//   - 「卡的层」（美化把深色画在 #chat 读不到的地方时用）：在聊天区水平中点、聊天区上沿往下 3px（没有就再试 20 / 50 / 80px，那是第一楼的内部，
//     只在 #chat 自己没有不透明底色时才试）用 elementsFromPoint 取元素，只看 #chat 里面的（手机壳 / 弹框 / 抽屉盖在上面的不在 #chat 里，自然跳过），
//     从上到下找第一个"是卡 / 正则带来的、铺满聊天区、有画出来的颜色"的：
//       · 宽度 ≥ #chat 可视宽度的 90%（小徽章、窄气泡不算）；
//       · 是我们没给底色的东西：楼层里的 .mes_block / .mes_head / .mes_foot / .mes_text 本身（默认都没有底），或者 .mes_text 里面的 div / section / article / main /
//         aside / header / footer / figure（正则替换出来的大容器；pre、blockquote、table 这些主题自己会上底色的不算）；
//         .mes 本身不认：主题自己给它上了底色（气泡色 / 渐变），卡改它的全局规则时我们也没法和主题的区分开（试过拿一个样品 .mes 对比，
//         样品会吃到同一条全局规则，量不出差别）。已知局限：卡只靠 `.mes { background }` 上色、别处都没有颜色时，顶栏不跟；
//       · 前端卡 iframe：用它报上来的底色（宿主读不到沙箱里的样式；见 render.js 的 'bg' 消息，只记成 iframe 上的 data-frame-bg，这里再 parseColor 一遍），没报过就不认。
//     没有普通的主题聊天会被误认：默认外观下楼层的底色全是主题给的，所以不变色；拿不准一律不认，退回上面第 1 条。
//   - 字色：先看聊天区现在的字色（#chat 的计算 color：主题的 --text，直通脚本改过就是脚本写在 #sheld 上继承下来的，卡的美化改过就是美化的）在这个底上够不够 4.5:1——够就什么都不动，
//     各主题自己的字色、图标色照旧；不够才在 #top-bar 上设 data-topbar-tone="light"（浅底，用深字）或 "dark"（深底，用白字），
//     style.css 里按这个属性把 --text / --dim / --accent / --warn 换掉（黑字和白字两者取对比度高的那个，任何底色下都至少 4.6:1）。
//
// 什么时候重算（节流：一批变化合成一次，最多每 150ms 一次）：
//   - <html> 的 class / style / data-theme 变了（切主题、直通脚本给 <html> 加 class / 改变量）；
//   - <head> 里有增删、<style> 的文字变了（卡的样式、直通脚本塞的 CSS）；外链样式表加载完（load 事件在捕获阶段收）；
//   - iframe 的 data-frame-bg 变了（前端卡报上来底色）；
//   - <body> 的 class / style、<body> 的直接子节点有增删；
//   - #sheld、#chat 的 class / style 变了（theme-link 写在 #sheld 上的变量）；#chat 里面有增删 / 改 style（切卡 / 切存档重画楼层、消息里带 <style> 的美化）；
//   - #chat 滚动停下后（停 150ms 以上才算，滚动中不逐帧算，因为顶栏下方那层会随滚动换成别的楼层）；
//   - 系统深浅切换。
//   我们自己只写 #top-bar，不在被盯的范围里，不会自激。
// 这个文件不导入任何模块。

const DARK_TEXT = [0, 0, 0];   // 纯黑：带色的近黑（如 #1b1530）在中灰底上和白字都到不了 4.5:1，纯黑和白取高的那个最差也有 4.6:1
const WHITE = [255, 255, 255];
const MIN_CONTRAST = 4.5;

/** 解析 getComputedStyle 给的 rgb()/rgba()（也认 "rgb(1 2 3 / .5)" 的空格写法）；认不出返回 null */
export function parseColor(s) {
    const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(String(s || '').trim());
    if (!m) return null;
    let a = m[4] === undefined ? 1 : parseFloat(m[4]);
    if (m[4] && m[4].endsWith('%')) a /= 100;
    return { rgb: [+m[1], +m[2], +m[3]], a };
}

const lum = rgb => {
    const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const [r, g, b] = rgb.map(f);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** 两个颜色的对比度（WCAG） */
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/** 底色该配深字还是白字：返回 'light'（底是浅的，用深字）或 'dark'（用白字） */
export const barTone = rgb => (contrast(rgb, DARK_TEXT) >= contrast(rgb, WHITE) ? 'light' : 'dark');

/** 在一串计算背景色里挑第一个不透明的；都不是返回 null */
export function pickOpaque(colors) {
    for (const c of colors) {
        const p = parseColor(c);
        if (p && p.a >= 0.95) return p.rgb;
    }
    return null;
}

/** 渐变（getComputedStyle 的 background-image 字符串）里第一个不透明（alpha ≥ 0.95）的色标，返回 'rgb(r, g, b)'；不是渐变 / 都半透明返回 null */
export function gradientColor(img) {
    const s = String(img || '');
    if (!/gradient\(/.test(s)) return null;
    // 多层背景时最后一层是垫底的那层（前面的多半是叠在上面的半透明光晕），先在它里面找；找不到再从头找
    const pick = t => { for (const m of t.match(/rgba?\([^)]*\)/g) || []) { const p = parseColor(m); if (p && p.a >= 0.95) return `rgb(${p.rgb.join(', ')})`; } return null; };
    return pick(s.slice(s.lastIndexOf('gradient('))) || pick(s);
}

/** 一层"画出来的颜色"：渐变里的不透明色标优先（它画在底色上面），其次不透明的 background-color；没有返回 null（透明字符串留给调用方） */
export function layerColor(bgColor, bgImage) {
    const g = gradientColor(bgImage);
    if (g) return g;
    const p = parseColor(bgColor);
    return p && p.a >= 0.95 ? bgColor : null;
}

/**
 * 纯函数：给定 #chat / #sheld / body 的计算背景色和聊天区的计算字色，算出顶栏该怎么写。
 * 返回 { bg: 'rgb(r g b)' | null, tone: 'light' | 'dark' | null }（null = 不写 / 去掉）
 */
export function tintFor(bgColors, textColor) {
    const rgb = pickOpaque(bgColors);
    if (!rgb) return { bg: null, tone: null };
    const text = parseColor(textColor);
    const ok = text && text.a >= 0.95 && contrast(text.rgb, rgb) >= MIN_CONTRAST;
    return { bg: `rgb(${rgb.map(Math.round).join(' ')})`, tone: ok ? null : barTone(rgb) };
}

const csOf = e => getComputedStyle(e);
const paint = e => { const c = csOf(e); return layerColor(c.backgroundColor, c.backgroundImage); };
const BIG_BOX = new Set(['DIV', 'SECTION', 'ARTICLE', 'MAIN', 'ASIDE', 'HEADER', 'FOOTER', 'FIGURE']);
const OUR_BOXES = ['mes_block', 'mes_head', 'mes_foot', 'mes_text'];

/** 聊天区上沿落脚点下面那一层"卡画的颜色"（见文件头）；没有返回 null */
function cardLayerColor(chat, bar) {
    const r = chat.getBoundingClientRect();
    if (r.width < 20 || r.height < 40 || typeof document.elementsFromPoint !== 'function') return null;
    const need = chat.clientWidth * 0.9;
    const x = r.left + r.width / 2;
    const chatOwn = paint(chat);
    // 落脚点：上沿 +3；#chat 自己没有不透明底色时再往下试几个（第一楼的头部 / 正文开头在 #chat 内边距和楼层内边距之下，+3 多半只落在空隙里）
    for (const dy of chatOwn ? [3] : [3, 20, 50, 80]) {
        const y = Math.max(r.top, bar.getBoundingClientRect().bottom) + dy;
        for (const el of document.elementsFromPoint(x, y)) {
            if (el === chat) break;                              // 到 #chat 自己了，上面没有卡的层
            if (!chat.contains(el)) continue;                    // 手机壳、弹框、抽屉等盖在聊天区上面的
            if (el.getBoundingClientRect().width < need) continue;
            if (el.tagName === 'IFRAME') {
                const p = parseColor(el.getAttribute('data-frame-bg'));
                if (p && p.a >= 0.95) return `rgb(${p.rgb.join(', ')})`;
                continue;
            }
            const c = paint(el);
            if (!c) continue;
            if (OUR_BOXES.some(k => el.classList.contains(k))) return c;
            if (BIG_BOX.has(el.tagName) && el.closest('.mes_text')) return c;
        }
    }
    return null;
}

/** 重算一次 */
/**
 * 一楼自己画出来的"卡的层"颜色（判断同上面 cardLayerColor：我们没给底色的 .mes_block / .mes_text，或 .mes_text 里面的大块容器；
 * 宽度 ≥ 这一楼正文宽度的 90%；取画出来的颜色，渐变取第一个不透明色标），但不靠 elementsFromPoint，直接在这一楼的 DOM 里按文档顺序找：
 * 先 .mes_text 里面的大块，再 .mes_text 本身，再 .mes_block。没有返回 null。要在内容已经排版之后调（量宽度）。
 * Clippings 的原貌窗口用它拿"这张卡自己的正则 / <style> 给的底色"（clip-look.js）。前端卡 iframe 不在这里认（原貌里没有 iframe）。
 * @param {Element} body  这一楼的 .mes_text
 * @param {{skip?: string}} [opts]  skip：不算卡的层的元素（选择器；原貌传它自己的前端卡占位，那是我们画的灰底）
 * @returns {string|null}
 */
export function floorLayerColor(body, { skip = '' } = {}) {
    if (!body) return null;
    const need = body.getBoundingClientRect().width * 0.9;
    if (!(need > 0)) return null;
    const block = body.closest('.mes_block');
    const cands = [...body.querySelectorAll([...BIG_BOX].join(',').toLowerCase()), body, ...(block ? [block] : [])];
    for (const el of cands) {
        if (skip && el.closest(skip)) continue;
        if (el.getBoundingClientRect().width < need) continue;
        if (el !== body && el !== block && !(BIG_BOX.has(el.tagName) && el.closest('.mes_text'))) continue;
        const c = paint(el);
        if (c) return c;
    }
    return null;
}

/**
 * 聊天区从上到下的几层颜色：[卡的层?, #chat, #sheld, #bg1, body]（每层是 layerColor，没有就是计算 background-color，可能半透明）。
 * 顶栏（syncTopbarTint）和 Clippings 的原貌窗口（chatSurfaceColor）共用，两边一定是同一个答案。
 * @returns {{els: Element[], colors: string[]}}
 */
function chatLayers(bar) {
    const sheld = document.getElementById('sheld');
    const chat = document.getElementById('chat');
    // #bg1：酒馆的全屏背景层（在页面底色之上、所有内容之下）。直通模式的美化脚本常把整页的深色画在它上面、让聊天区透明——
    //   这时 <body> 的底色其实被它盖住了，所以它排在 <body> 前面（2026-12-03，用户的一张卡就是这样，顶栏一直是白的）
    const els = [chat, sheld, document.getElementById('bg1'), document.body].filter(Boolean);
    const layers = els.map(e => { const c = csOf(e); return layerColor(c.backgroundColor, c.backgroundImage) ?? c.backgroundColor; });
    const card = chat && bar ? cardLayerColor(chat, bar) : null;
    return { els, colors: card ? [card, ...layers] : layers };
}

/**
 * 聊天区此刻垫底的那个不透明颜色（和顶栏跟色同一个规则）：'rgb(r g b)'；只有背景图、找不到不透明色时返回 null。
 * Clippings 的原貌窗口拿它当底色（2026-12-05 用户定的：直通美化把深色画在 #bg1 / #sheld 上时，原貌里按深色配的字才不会落在浅底上）
 */
export function chatSurfaceColor() {
    // 这张卡设了聊天背景图（#sheld.has-card-bg，card-bg.js）时聊天区是透明的；原貌窗口不用那张图，要的是没有图时的底色：
    // 临时摘掉 class 量一次再装回（同步完成，画面上看不到）
    const sheld = document.getElementById('sheld');
    const bg = !!sheld?.classList.contains('has-card-bg');
    if (bg) sheld.classList.remove('has-card-bg');
    try {
        const rgb = pickOpaque(chatLayers(document.getElementById('top-bar')).colors);
        return rgb ? `rgb(${rgb.map(Math.round).join(' ')})` : null;
    } finally { if (bg) sheld.classList.add('has-card-bg'); }
}

// 角色卡背景图最上面那一条的平均色 'rgb(r, g, b)'（card-bg.js 算好交过来，已经算上明暗）；null = 没图，下面的规则和以前完全一样
let imageTint = null;
/** @param {[number, number, number]|null} rgb */
export function setImageTint(rgb) {
    const next = rgb ? `rgb(${rgb.join(', ')})` : null;
    if (next === imageTint) return;
    imageTint = next;
    syncTopbarTint();
}

export function syncTopbarTint() {
    const bar = document.getElementById('top-bar');
    if (!bar) return;
    const { els, colors } = chatLayers(bar);
    const t = tintFor(imageTint ? [imageTint, ...colors] : colors, getComputedStyle(els[0]).color);   // 有背景图时它算最上面一层
    if (t.bg) bar.style.setProperty('--topbar-bg', t.bg); else bar.style.removeProperty('--topbar-bg');
    if (t.tone) bar.setAttribute('data-topbar-tone', t.tone); else bar.removeAttribute('data-topbar-tone');
}

let started = false;
/** 页面启动时调一次（theme.js 的 initTheme），之后自己盯着变化重算 */
export function watchTopbarTint() {
    if (started) return;
    started = true;
    let timer = 0;
    // 每批变化算一次，过 1.2 秒再补算一次：美化的内容常常是分几步才画出来的（正则替换的 HTML 先进来，它的 <style>、图片、字体、
    //   前端卡 iframe 里的内容后到），后到的这些不一定都落在被盯的变化里（比如只是排版变了）。补算很便宜，免得顶栏停在"还没画完时"的颜色上。
    let late = 0;
    const schedule = () => {
        if (!timer) timer = setTimeout(() => { timer = 0; syncTopbarTint(); }, 150);
        clearTimeout(late); late = setTimeout(syncTopbarTint, 1200);
    };
    const mo = new MutationObserver(schedule);
    const attrs = { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-frame-bg'] };
    mo.observe(document.documentElement, attrs);
    if (document.head) mo.observe(document.head, { childList: true, subtree: true, characterData: true });
    if (document.body) mo.observe(document.body, { ...attrs, childList: true });
    const sheld = document.getElementById('sheld'), chat = document.getElementById('chat');
    if (sheld) mo.observe(sheld, attrs);
    if (chat) mo.observe(chat, { ...attrs, childList: true, subtree: true });
    const bg1 = document.getElementById('bg1');
    if (bg1) mo.observe(bg1, attrs);
    // 滚动停下后才算（每次滚动都把计时器往后推）
    let scrollTimer = 0;
    chat?.addEventListener('scroll', () => { clearTimeout(scrollTimer); scrollTimer = setTimeout(syncTopbarTint, 160); }, { passive: true });
    // 外链样式表、聊天区里的图片 / iframe 加载完（load 不冒泡，在捕获阶段收）；整页加载完；聊天区大小变了（内容撑开、窗口变化）
    document.addEventListener('load', e => { const t = e.target; if (t instanceof HTMLLinkElement || (t instanceof Element && chat?.contains(t))) schedule(); }, true);
    window.addEventListener('load', schedule);
    try { if (chat) new ResizeObserver(schedule).observe(chat); } catch { /* 没有就算了 */ }
    try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', schedule); } catch { /* 老浏览器没有就算了 */ }
    syncTopbarTint();
}
