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
//   - 底色：依次读 #chat、#sheld、<body> 的计算 background-color，取第一个不透明的（alpha ≥ 0.95），写到 #top-bar 的 --topbar-bg 上
//     （style.css 里 #top-bar 的底是 var(--topbar-bg, var(--bg-page))）。半透明的跳过（它真正显示出来的颜色取决于后面那层）。
//     三个都不是不透明的（比如只铺了背景图、底色全透明）→ 不写，CSS 退回页面底色。不读图片像素。
//   - 字色：先看聊天区现在的字色（#chat 的计算 color：主题的 --text，直通脚本改过就是脚本写在 #sheld 上继承下来的，卡的美化改过就是美化的）在这个底上够不够 4.5:1——够就什么都不动，
//     各主题自己的字色、图标色照旧；不够才在 #top-bar 上设 data-topbar-tone="light"（浅底，用深字）或 "dark"（深底，用白字），
//     style.css 里按这个属性把 --text / --dim / --accent / --warn 换掉（黑字和白字两者取对比度高的那个，任何底色下都至少 4.6:1）。
//
// 什么时候重算（节流：一批变化合成一次，最多每 150ms 一次）：
//   - <html> 的 class / style / data-theme 变了（切主题、直通脚本给 <html> 加 class / 改变量）；
//   - <head> 里有增删、<style> 的文字变了（卡的样式、直通脚本塞的 CSS）；外链样式表加载完（load 事件在捕获阶段收）；
//   - <body> 的 class / style、<body> 的直接子节点有增删；
//   - #sheld、#chat 的 class / style 变了（theme-link 写在 #sheld 上的变量）；#chat 里面有增删 / 改 style（切卡 / 切存档重画楼层、消息里带 <style> 的美化）；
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

/** 重算一次 */
export function syncTopbarTint() {
    const bar = document.getElementById('top-bar');
    if (!bar) return;
    const sheld = document.getElementById('sheld');
    const els = [document.getElementById('chat'), sheld, document.body].filter(Boolean);
    const t = tintFor(els.map(e => getComputedStyle(e).backgroundColor), getComputedStyle(els[0]).color);
    if (t.bg) bar.style.setProperty('--topbar-bg', t.bg); else bar.style.removeProperty('--topbar-bg');
    if (t.tone) bar.setAttribute('data-topbar-tone', t.tone); else bar.removeAttribute('data-topbar-tone');
}

let started = false;
/** 页面启动时调一次（theme.js 的 initTheme），之后自己盯着变化重算 */
export function watchTopbarTint() {
    if (started) return;
    started = true;
    let timer = 0;
    const schedule = () => { if (!timer) timer = setTimeout(() => { timer = 0; syncTopbarTint(); }, 150); };
    const mo = new MutationObserver(schedule);
    const attrs = { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] };
    mo.observe(document.documentElement, attrs);
    if (document.head) mo.observe(document.head, { childList: true, subtree: true, characterData: true });
    if (document.body) mo.observe(document.body, { ...attrs, childList: true });
    const sheld = document.getElementById('sheld'), chat = document.getElementById('chat');
    if (sheld) mo.observe(sheld, attrs);
    if (chat) mo.observe(chat, { ...attrs, childList: true, subtree: true });
    document.addEventListener('load', e => { if (e.target instanceof HTMLLinkElement) schedule(); }, true);
    try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', schedule); } catch { /* 老浏览器没有就算了 */ }
    syncTopbarTint();
}
