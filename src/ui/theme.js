// 主题切换：手机 Settings「样式」页第一行的预览块 #theme-tiles（点哪块换哪套）。#theme-select 是同步着的隐藏下拉框（只为按 id 找它的脚本 / 测试），页面上只有这一个。
//
// 机制：<html data-theme="…"> + 这套主题的样式文件 themes/<id>/theme.css（<link id="theme-sheet">，排在 style.css、phone.css 之后；规则都是 `:root[data-theme="xxx"] …`）。
// 「默认」= 不设这个属性、不挂样式文件，用 style.css / phone.css :root 里的值。同一时间文档里最多一个 #theme-sheet；谁挂 / 换 / 摘见下面 applyTheme。
// 选了哪个记在 localStorage['smalltalk.theme']：这是「这台设备的界面偏好」，不进 IndexedDB、不进整体备份（登记见 src/data-inventory.js 末尾）。
// 读写都包 try/catch：无痕窗口等用不了 localStorage 时，本次会话里照样能切，只是刷新后回到默认。
//
// 页面一打开就是对的主题、不闪一下，靠 index.html <head> 里的两小段内联脚本（不依赖任何模块）：样式表之前读 localStorage 设 data-theme；
// phone.css 之后用 document.write 写出 <link id="theme-sheet">（解析器插入的样式表，阻塞首次绘制）。
// 本模块在页面启动时做三件事：用主题清单（src/themes.js）填下拉框；存的值不在清单里（比如以后某个主题被删了）就当默认——去掉 data-theme、选中「默认」；
// 给当前主题（清单里带 decoPick 的）随机抽一张装饰图，换主题时跟着换（见 pickThemeDecos）。
// 另外启动"RP 顶栏底色跟着聊天区走"（topbar-tint.js，所有主题都生效；切主题、深浅变化时它自己重算）。
// 2026-12-17 起还有用户导入的主题（id 以 u- 开头，存在 IndexedDB，挂的是 <style id="theme-sheet"> 而不是 <link>）：见下面「导入的主题」一节；
// 导出 / 导入 / 删除 / 「获取更多主题」的界面在 theme-pack-ui.js（用到时才动态加载），纯逻辑在 src/theme-pack.js。
// 2026-12-17 第三版：自带的只有默认（src/themes.js THEMES）。上面说的 <link href="themes/<id>/theme.css"> 那条路现在只服务"旧 id 兼容显示"：
//   smalltalk.theme 还是 mivida 这种以前的自带主题 id（src/theme-catalog.js 的目录）、还没迁成 u-mivida 的时候，照旧按包里的样式文件画出来（不掉回默认）。
//   老用户的一次性迁移在 ./theme-migrate.js；"老用户"的判断在本模块求值时做（见下面 MIGRATED_KEY 那一段）。
// 本模块导入的兄弟 ui 模块：topbar-tint.js（不导入任何东西）、dialog.js 和 dom.js（叶子），不涉及循环依赖。

import { DEFAULT_THEME, THEME_STORAGE_KEY, THEME_SHEET_ID, THEME_CACHE_KEY, themeSheet, themeOrDefault, allThemes, findTheme, isLegacyThemeId,
    setImportedThemes, putImportedTheme, dropImportedTheme, DECO_VAR, DECO_FIT_ATTR, DECO_POS_ATTR, DECO_RAW_ATTR, DECO_ATTRS, TRYON_IDS, setTryOnInfo } from '../themes.js';
import { isCatalogId, catalogPreview, installedIdOf, MIGRATED_KEY, isOldBrowser } from '../theme-catalog.js';
import { watchTopbarTint } from './topbar-tint.js';
import { h, toast } from './dom.js';   // h：建出来的 <link> 算"我们自己的"节点（page-guard.js 撤销直通脚本时不清它）
import { selectBar } from './select-bar.js';   // 选择模式那一排（叶子，只依赖 dom.js）
import { store } from '../store.js';
import { isImportedThemeId, themeKey, THEME_KEY_PREFIX, normalizeThemeRecord, resolveThemeText, liteThemeText, themeSwatch } from '../theme-pack.js';
import { dataUrlToBlob } from '../bytes.js';
// 主题文件的导出 / 导入 / 删除（界面）在 ./theme-pack-ui.js：用到时才动态加载（它要导入手机存储、状态这些大模块，本模块启动时用不着，也不想多一条循环依赖）
const packUi = () => import('./theme-pack-ui.js');
const importThemeFile = f => packUi().then(m => m.importThemeFile(f));
const exportThemes = ids => packUi().then(m => m.exportThemes(ids));   // 返回 true = 做完了（退出选择模式）
const deleteThemes = ids => packUi().then(m => m.deleteThemes(ids));
const openCatalog = () => packUi().then(m => m.openThemeCatalog());

// ── 一次性迁移的"老用户"判据（2026-12-17，src/theme-catalog.js isOldBrowser；做迁移的是 ./theme-migrate.js，app.js 启动末尾调）──
// 必须在本模块求值时就看（这时 app.js 的启动代码一行都还没跑，说明书卡那些还没写 localStorage）：
//   还没有"迁过了"的标记 + 这个浏览器以前没用过 Juttu → 当场记上标记（全新浏览器只有默认，什么都不迁；之后永远不迁）；
//   老用户 → 不记，留给 theme-migrate.js 在拿到写入权时做。只读 / 写 localStorage，不调兄弟 ui 模块，顶层执行没问题。
try { if (localStorage.getItem(MIGRATED_KEY) !== '1' && !isOldBrowser(k => localStorage.getItem(k))) localStorage.setItem(MIGRATED_KEY, '1'); } catch { /* 用不了 localStorage：主题本来也记不住，迁不迁都一样 */ }

const readStored = () => { try { return localStorage.getItem(THEME_STORAGE_KEY); } catch { return null; } };
const writeStored = id => {
    try { if (id === DEFAULT_THEME) localStorage.removeItem(THEME_STORAGE_KEY); else localStorage.setItem(THEME_STORAGE_KEY, id); } catch { /* 记不住就算了 */ }
    // 当前主题不是导入的：首绘缓存没用了（index.html 只在当前主题是 u- 开头时读它）
    if (!isImportedThemeId(id)) clearThemeCache();
};

// ───────────── 导入的主题（2026-12-17，src/theme-pack.js；契约 src/types.js「补记：主题文件（导出 / 导入）」）─────────────
// 存在 IndexedDB（theme:<id>，id 一律 u- 开头）。挂到页面上的是一个 <style id="theme-sheet" data-theme-id="u-…">（没有文件地址，所以不是 <link>），
// 位置和自带主题的 <link> 一样（phone.css 之后、#custom-style 之前），内容是 resolveThemeText 拼好的整段：@layer juttu-theme { … } + 层外。
// 首绘不闪：IndexedDB 是异步的，等它读完再挂就晚了一帧。所以当前主题是导入的时，把那整段的副本放进 localStorage（THEME_CACHE_KEY），
//   index.html 的内联脚本在画第一帧之前读它、建好 <style>；启动后这里从存储读真的那份，不一样（被覆盖导入过 / 缓存是精简版）就换上并重写缓存。
//   整段超过 CACHE_MAX 字（图多的主题）时缓存精简版（图换成透明图），图晚一步出来；localStorage 写不进去就不缓存（退回晚一步应用）。
// 当前主题是导入的、但存储里没有这套了（被删 / 换了浏览器 / 清了数据）：回到默认主题，记住的选择也改回默认。
// 登记信息（名字、桌面模式、装饰图、预览色）在 src/themes.js 的导入主题登记里；样式文字只留当前那套的（resolved）。
// 50 万字：localStorage 配额是整个站点共用的（几 MB），而且内联脚本在第一帧前要同步解析它；再大就存精简版（复核建议从 200 万降下来）
const CACHE_MAX = 650_000;   // 四套原自带主题装成文件后最长的是 señorita（约 57.6 万字）：要让它也存得下完整版，否则迁移后每次打开图都晚一步（2026-12-17 复核）
let resolved = null;   // {id, text}：当前（或刚挂上的）导入主题拼好的整段样式
const blobUrls = new Map();   // 装饰图的 data URL → blob: 地址（写进 <html> 行内变量的是短的 blob 地址，不是几百 KB 的 data URL）

// 缓存里另带 name 和 desk：启动时登记信息要等 IndexedDB 读完，这之前桌面（desk.js 按 themeDesk 画连包 / 全息面板）就已经画了，
// 而 data-theme 之后不再变、桌面不会重画——所以 initTheme 先用缓存里的这两项临时登记一下，让第一次画桌面就答对（复核发现的）
function writeThemeCache(id, text) {
    const t = findTheme(id);
    const meta = { id, name: t?.name ?? '', ...(t?.desk ? { desk: t.desk } : {}) };
    try {
        if (text.length <= CACHE_MAX) {
            try { localStorage.setItem(THEME_CACHE_KEY, JSON.stringify({ ...meta, css: text })); return; } catch { /* 放不下：退到精简版 */ }
        }
        localStorage.setItem(THEME_CACHE_KEY, JSON.stringify({ ...meta, css: liteThemeText(text), lite: true }));
    } catch { clearThemeCache(); }
}
/** 启动时：当前主题是导入的、缓存里正好是它 → 先按缓存里的名字和桌面模式临时登记（读完存储后被真的登记信息换掉；存储里没有就撤掉） */
function adoptCachedInfo(id) {
    try {
        const c = JSON.parse(localStorage.getItem(THEME_CACHE_KEY) || 'null');
        if (!c || c.id !== id) return;
        putImportedTheme({ id, name: typeof c.name === 'string' ? c.name.slice(0, 40) : '', imported: true, ...(['joined', 'panels'].includes(c.desk) ? { desk: c.desk } : {}) });
    } catch { /* 缓存坏了就算了：等存储读完 */ }
}
// 在本模块求值时就做（不等 initTheme）：app.js 里 initPhone（画桌面）排在 initTheme 前面，到 initTheme 再登记就晚了（实测桌面画成了 plain）。
// 只用到本文件和 src/themes.js（数据模块）的东西，不调兄弟 ui 模块，顶层执行没问题
{ const s = readStored(); if (isImportedThemeId(s)) adoptCachedInfo(s); }
function clearThemeCache() { try { localStorage.removeItem(THEME_CACHE_KEY); } catch { /* 没有就算了 */ } }

/** 存储里的一条记录 → 登记信息（不带样式文字；装饰图只留清单里用到的那几张的 data URL，挑图时转成 blob 地址） */
function infoOf(rec) {
    const info = { id: rec.id, name: rec.name, imported: true, swatch: themeSwatch(rec.css) };
    if (rec.desk) info.desk = rec.desk;
    if (rec.preview) info.preview = rec.preview;   // 列表预览图（data URL，画的时候转 blob 地址）；不进首绘缓存
    if (rec.decoPick) {
        info.decoPick = rec.decoPick;
        info.decoData = Object.fromEntries(rec.decoPick.images.map(p => [p.src.slice(4), rec.images[p.src.slice(4)]]));
    }
    return info;
}

/** 从存储重读所有导入的主题，重新登记、重画列表（启动时、导入 / 删除 / 恢复备份之后调）。读不了就保持原样 */
export async function reloadImportedThemes() {
    try {
        const keys = await store.keys(THEME_KEY_PREFIX);
        const vals = keys.length ? await store.getMany(keys) : [];
        const recs = vals.map(normalizeThemeRecord).filter(Boolean).sort((a, b) => String(a.importedAt).localeCompare(String(b.importedAt)));
        setImportedThemes(recs.map(infoOf));
    } catch (e) { console.warn('导入的主题没读出来', e?.message ?? e); }
    fillThemeSelect();
}

/** 刚写进存储的一套（导入 / 覆盖）：登记上；正好是当前主题就重新挂一遍样式（覆盖导入时） */
export async function adoptImportedTheme(rec) {
    putImportedTheme(infoOf(rec));
    if (resolved?.id === rec.id) resolved = null;
    if (currentTheme() === rec.id) await applyTheme(rec.id);
    fillThemeSelect();
}

/** 一套导入的主题被删了：撤登记；缓存是它的就清掉（当前主题的切换由调用方先做） */
export function forgetImportedTheme(id) {
    dropImportedTheme(id);
    if (resolved?.id === id) resolved = null;
    try { if (JSON.parse(localStorage.getItem(THEME_CACHE_KEY) || 'null')?.id === id) clearThemeCache(); } catch { clearThemeCache(); }
    fillThemeSelect();
}

const isImportedSheet = (el, id) => !!el && el.tagName === 'STYLE' && el.getAttribute('data-theme-id') === id;

/**
 * 换到一套导入的主题（switchSheet 的导入分支）。样式已经挂好（同一套、不是精简版、内容一样）时同步完成；否则从存储读出来、拼好、挂上。
 * 建 <style> 是同步的（不用等加载），所以"挂新样式 + 换属性 + 摘旧的"在同一个任务里，不会有新旧混着的一帧。
 */
async function switchImported(id, my, { setAttr, quiet }) {
    cancelLoading();
    const ready = cur => isImportedSheet(cur, id) && !cur.hasAttribute('data-theme-lite') && resolved?.id === id && cur.textContent === resolved.text;
    if (ready(sheetLink())) { if (setAttr) setThemeAttr(id); return true; }
    let text = resolved?.id === id ? resolved.text : null;
    if (text === null) {
        let rec, readFailed = false;
        try { rec = await store.get(themeKey(id)); } catch (e) { readFailed = true; console.warn('主题没读出来', e?.message ?? e); }
        if (my !== sheetSeq) return false;   // 已经有更新的一次切换
        const r = normalizeThemeRecord(rec);
        if (!r) {
            // 存储里没有这套了（或者坏了）：回到默认的样子。确定是"没有"（不是读出错）才把记住的选择也改回默认
            if (!readFailed) {
                dropImportedTheme(id);
                if (readStored() === id) writeStored(DEFAULT_THEME);
            }
            const root = document.documentElement;
            if (root.getAttribute('data-theme') === id) { sheetLink()?.remove(); setThemeAttr(DEFAULT_THEME); }
            if (!quiet) toast('这套主题找不到了，没有换', 'error');
            fillThemeSelect();
            return false;
        }
        putImportedTheme(infoOf(r));
        text = resolveThemeText(r);
        resolved = { id, text };
    }
    const cur = sheetLink();
    if (ready(cur)) { if (setAttr) setThemeAttr(id); return true; }
    const el = h('style', { 'data-theme-id': id });
    el.textContent = text;
    const after = cur ?? phoneCssLink();
    if (after?.parentNode) after.after(el); else document.head.append(el);
    if (setAttr) setThemeAttr(id);
    cur?.remove();
    el.id = THEME_SHEET_ID;
    if (readStored() === id) writeThemeCache(id, text);   // 启动时（缓存是旧的 / 精简版）顺手更新；用户刚选的由 chooseTheme 记下后写
    return true;
}

// ───────────── 主题样式文件（2026-12-16 起每套非默认主题一个 themes/<id>/theme.css） ─────────────
// 页面上最多一个 <link id="theme-sheet">（打开页面时由 index.html 的内联脚本写出，之后归这里管）。换主题的顺序：
//   新建一个不带 id 的 <link>（插在旧的那个后面 / phone.css 后面，#custom-style 和脚本后加的样式之前）→ 等它 load →
//   同一个任务里：换 <html data-theme>、摘掉旧的、新的改名 theme-sheet。新文件里的规则都以 :root[data-theme="新 id"] 开头，
//   加载好之前属性还是旧的、它一条也不生效；所以画面不会出现"属性换了样式还没到"或"新旧混着"的一帧。
// 加载失败（404 / 离线又没缓存）：不切，提示一句（toast），原主题不变。连续快速切换以最后一次为准：每次切换领一个序号，旧的那次加载完了发现自己过时就把 link 扔掉。
// 切到默认 = 去掉 data-theme、摘掉 link（同步）。新建的 <link> 用 h() 建（page-guard.js 撤销直通脚本时认得是我们自己的、不清掉）。
let sheetSeq = 0;
let loading = null;   // 正在加载的那个：{link, done(ok)}；新的切换开始时把它作废（移除 + 当失败了结）
let settled = Promise.resolve(true);   // 最近一次切换的结果（测试 / 别的模块要等"主题真的换好了"时用 themeSettled()）
const sheetLink = () => document.getElementById(THEME_SHEET_ID);
const sheetReady = link => { try { return !!link?.sheet; } catch { return false; } };
const phoneCssLink = () => [...document.querySelectorAll('link[rel~="stylesheet"]')].find(l => /(?:^|\/)phone\.css(?:[?#]|$)/.test(l.getAttribute('href') ?? ''));
function cancelLoading() {
    const l = loading;
    loading = null;
    if (l) { l.link.remove(); l.done(null); }
}
/** 加载一个样式文件（新建 <link>，不带 id），load 了回 link、出错 / 被作废回 null */
function loadSheet(href) {
    cancelLoading();
    return new Promise(resolve => {
        const link = h('link', { rel: 'stylesheet', href });
        const me = { link, done: v => { if (loading === me) loading = null; resolve(v); } };
        link.addEventListener('load', () => me.done(link), { once: true });
        link.addEventListener('error', () => { link.remove(); me.done(null); }, { once: true });
        loading = me;
        const after = sheetLink() ?? phoneCssLink();
        if (after?.parentNode) after.after(link); else document.head.append(link);
    });
}
/** 把 <html data-theme> 和装饰图换成 id 的（默认 = 去掉属性） */
function setThemeAttr(id) {
    const root = document.documentElement;
    if (id === DEFAULT_THEME) root.removeAttribute('data-theme');
    else if (root.getAttribute('data-theme') !== id) root.setAttribute('data-theme', id);
    pickThemeDecos();
}
/**
 * 换样式文件到 id 那套（并按 setAttr 决定要不要同时换 <html data-theme>）。返回 Promise<boolean>：换成了 = true；
 * 被更新的一次切换顶掉 / 加载失败 = false。quiet：失败不弹提示（启动时用）。
 */
function switchSheet(id, { setAttr, quiet = false }) {
    const my = ++sheetSeq;
    if (isImportedThemeId(id)) return (settled = switchImported(id, my, { setAttr, quiet }));
    const href = themeSheet(id);
    const cur = sheetLink();
    if (!href) {   // 默认主题（或不认识的 id）：不挂文件
        cancelLoading();
        if (setAttr) setThemeAttr(DEFAULT_THEME);
        cur?.remove();
        return (settled = Promise.resolve(true));
    }
    if (cur && cur.getAttribute('href') === href && sheetReady(cur)) {   // 已经挂好了：只换属性（同步）
        cancelLoading();
        if (setAttr) setThemeAttr(id);
        return (settled = Promise.resolve(true));
    }
    return (settled = loadSheet(href).then(link => {
        if (my !== sheetSeq) { link?.remove(); return false; }   // 已经有更新的一次切换
        if (!link) {
            // 加载失败：原主题不变。启动时（属性已经是它、而它的文件没取到）退回默认的样子（不改存着的选择，下次打开再试）
            const root = document.documentElement;
            if (root.getAttribute('data-theme') === id && !sheetReady(sheetLink())) { sheetLink()?.remove(); setThemeAttr(DEFAULT_THEME); }
            if (!quiet) toast(`「${findTheme(id)?.name ?? id}」的样式没取到（网络不通？），主题没有换`, 'error');
            return false;
        }
        if (setAttr) setThemeAttr(id);
        const old = sheetLink();
        if (old && old !== link) old.remove();
        link.id = THEME_SHEET_ID;
        return true;
    }));
}

/**
 * 换主题：先加载好这套的样式文件，再设 / 去掉 <html data-theme> 并换上它的装饰图（装饰图的名字所有主题共用，换主题就得跟着换值，见 pickThemeDecos）。
 * 默认主题不设属性、不挂文件（同步完成）；样式文件已经挂好时也是同步完成（直通脚本撤销后的 repairAfterTrusted 依赖这一点）。
 * 返回 Promise<boolean>：true = 换好了；false = 加载失败（已提示，原主题不变）或被之后的一次切换顶掉。
 */
export function applyTheme(id) {
    endTryOn('switched');   // 试穿中换了主题（样式页点了一格、删当前主题切回默认、保存试穿后切过去……）= 试穿结束，以这次换的为准
    return switchSheet(id, { setAttr: true });
}

// ───────────── 试穿（2026-12-21，界面在 ./theme-tryon.js；契约 src/types.js「补记：主题试穿」）─────────────
// 把一套还没存的主题临时挂到页面上看效果：和导入的主题一样挂 <style id="theme-sheet" data-theme-id="…">、设 <html data-theme>，
// 但【不写存储、不写 smalltalk.theme、不写首绘缓存】（刷新页面就回到原来的主题）。登记信息放在 src/themes.js 的试穿那一格（不进样式页列表）。
// id 在 TRYON_IDS 两个之间轮换：每次套用新内容 data-theme 都会变一下，靠它重画的东西（桌面连包 / 面板、装饰图、顶栏底色）就跟着新内容走。
// 结束有两种：
//   endTryOn('discard')：放弃 / 关悬浮框——摘掉临时样式，换回试穿前的主题（base；它要是在试穿期间被删了，switchImported 会退回默认）；
//   applyTheme 开头的 endTryOn('switched')：试穿期间别处真的换了主题——只清掉试穿的状态，让那次切换把样式换掉，悬浮框由 onEnd 回调关掉。
// 规矩（写进契约）：试穿期间样式页照常能用；一旦"换主题"（点了别的一格 / 删了当前主题 / 保存试穿）就等于结束试穿、悬浮框关掉；导入、添加、删别的主题不打断试穿。
let tryOn = null;   // {base: 试穿前的主题 id, n: 第几次套用, onEnd(why)}；不在试穿 = null

/** 正在试穿吗 */
export const tryOnActive = () => !!tryOn;
/** 试穿前的主题（不在试穿 = 当前主题）。删主题时用它判断"删的是不是当前在用的"（theme-pack-ui.js deleteThemes） */
export const baseTheme = () => (tryOn ? tryOn.base : currentTheme());

/**
 * 把一条（没存的）主题记录挂上去试穿。rec 是 theme-pack.js makeThemeRecord 的结果、id 用 TRYON_IDS 里的——这里会按轮换改成下一个。
 * 第一次调用时记下试穿前的主题和 onEnd。同步完成：建 <style> → 设属性 → 摘旧的，在同一个任务里，不会有新旧混着的一帧。
 * @param {(id: string) => Object} makeRec  给一个试穿 id，返回那条记录（样式里的 [data-theme=…] 已经改成这个 id）
 * @param {(why: 'switched'|'discard') => void} [onEnd]
 */
export function tryOnTheme(makeRec, onEnd) {
    if (!tryOn) {
        tryOn = { base: currentTheme(), n: 0, onEnd };
        cancelLoading();
    }
    sheetSeq++;   // 还在路上的切换（比如刚点的一格还没加载完）作废：试穿是更新的那一次
    const id = TRYON_IDS[++tryOn.n % TRYON_IDS.length];
    const rec = makeRec(id);
    setTryOnInfo(infoOf(rec));
    const el = h('style', { 'data-theme-id': id });
    el.textContent = resolveThemeText(rec);
    const cur = sheetLink();
    const after = cur ?? phoneCssLink();
    if (after?.parentNode) after.after(el); else document.head.append(el);
    setThemeAttr(id);
    cur?.remove();
    el.id = THEME_SHEET_ID;
    settled = Promise.resolve(true);
    fillThemeSelect();
}

/**
 * 结束试穿。why = 'discard'：换回试穿前的主题（不写 smalltalk.theme——它本来就没变过）；'switched'：只清状态（调用方马上会换主题）。不在试穿 = 什么都不做。
 * 两种都会调 onEnd(why)（界面关悬浮框）。返回换回去那次的 Promise（'switched' 返回 null）。
 */
export function endTryOn(why = 'discard') {
    const t = tryOn;
    if (!t) return null;
    tryOn = null;
    // 先换回去再撤登记：撤了登记 currentTheme() 就不认得试穿的 id 了，换回去之前那一下列表会画错
    const p = why === 'discard' ? switchSheet(t.base, { setAttr: true, quiet: true }) : null;
    setTryOnInfo(null);
    try { t.onEnd?.(why); } catch (e) { console.error(e); }
    fillThemeSelect();
    return p;
}

/** 最近一次换主题（applyTheme，或属性被别处直接改了之后补挂样式文件）完成时 resolve，值同 applyTheme 的返回值。测试用来等"真的换好了" */
export const themeSettled = () => settled;

/** 当前生效的主题 id（以 <html> 上的属性为准；没有就是默认） */
export const currentTheme = () => themeOrDefault(document.documentElement.getAttribute('data-theme') ?? DEFAULT_THEME);

/** 按清单（重新）填主题预览块和同步着的隐藏下拉框，并选中当前主题。清单变了（测试里临时加一项）可以再调一次 */
export function fillThemeSelect() {
    const cur = currentTheme();
    const sel = document.querySelector('#theme-select');
    if (sel) fillOne(sel, cur);
    fillTiles(cur);
}

// 「样式」页的主题预览块（2026-12-14，取代原来的主题下拉框）：每套主题一块 = 小截图 + 名字，点了就切（走 chooseTheme，和下拉框同一条路）。
// 预览图：自带的是 themes/previews/<id>-light.webp / -dark.webp（真实的手机桌面小截图，各 1–4 KB），导入的是主题文件里带的 preview；按系统深浅用 <picture> 选；
// 自带的没有图（清单里临时加的测试主题等）就藏掉图、只留名字；导入的没有图画色块 + 首字。图 loading=lazy + decoding=async。
// 语义：role=button（选择模式下 role=checkbox + aria-checked），键盘 Tab 进来、空格 / 回车。
const TILE_NAMES = { default: '默认' };
function fillTiles(cur) {
    const box = document.querySelector('#theme-tiles');
    if (!box) return;
    // 2026-12-16：改成一套主题一行（和下面锁屏 / 桌面图片同一个版式 .st-seg）：左预览，右名字 + 按钮「删除」「应用」（顺序同壁纸行的「恢复默认」「更换」）。
    // 「删除」= 从这个列表里藏起来（自带主题不删文件），藏了的 id 记在 localStorage THEME_HIDDEN_KEY；当前在用的那套永远显示；默认没有删除。
    // 2026-12-17：导入的主题排在自带的后面，样子一样；它们没有预览截图（画几个主色 + 名字首字），右边「删除」是真的删，另外每套（默认除外）多一个「导出」
    // 2026-12-17 第二版（用户定的版式）：这一块在「样式」页锁屏 / 桌面两段的下面——
    //   一条分隔行，行上「导入主题」「选择」（选择模式下换成共用的批量条 select-bar.js：全选、导出、删除、取消、已选 N 套，顺序同人设页）→
    //   再一条分隔行 → 主题平铺（按屏幕宽度自适应的网格，每格 = 预览图 + 正下方的名字）。
    //   平时点一格 = 切到那套（当前那套只用边框高亮，没有徽标 / 「应用」）；选择模式下点一格 = 勾 / 不勾（格子上出勾选框；默认主题不能勾）。
    //   格子上没有「删除」「导出」按钮：都走选择模式（导出一套 = 一个 .juttu-theme.json，几套 = 一个 zip；删除：自带的藏起来、导入的真删，一次确认整批）。
    //   藏起来的自带主题界面上不再提供恢复入口（用户定的：以后打算只留默认主题）；藏起来的名单照旧记在 THEME_HIDDEN_KEY。
    //   格子的 class 仍带 st-theme-row、data-fk="theme-row"、点的那块仍是 data-fk="theme-apply"（老测试 / 脚本按这些找）。
    // 2026-12-17 第三版：自带的只有默认，别的都是主题文件（导入的 / 「获取更多主题」添加的），「删除」一律真删；隐藏名单不再用。
    //   当前是"旧 id 兼容显示"（smalltalk.theme 还是 mivida 这种、还没迁成 u-mivida：只读标签页、迁移失败）时，把它补在默认后面让人看得出现在用的是哪套；
    //   它不能勾选（导出 / 删除都等迁移装成主题文件之后）。
    const shown = allThemes();
    if (isLegacyThemeId(cur)) shown.splice(1, 0, findTheme(cur));
    const ids = new Set(shown.map(t => t.id));
    for (const id of [...pick.picked]) if (!ids.has(id)) pick.picked.delete(id);   // 被删 / 藏掉的不留在勾选里
    const cells = shown.map(t => {
        const cell = document.createElement('section');
        cell.className = 'st-theme-row st-theme-cell';
        cell.dataset.fk = 'theme-row';
        cell.dataset.themeId = t.id;
        cell.dataset.theme = t.id;
        if (t.id === cur) { cell.dataset.on = '1'; cell.setAttribute('aria-current', 'true'); }
        const b = document.createElement('div');   // 预览框
        b.className = 'st-theme-prev';
        const pv = previewOf(t);
        if (pv) {
            const pic = document.createElement('picture');
            pic.className = 'st-tile-pic';
            const dark = document.createElement('source');
            dark.media = '(prefers-color-scheme: dark)';
            dark.srcset = pv.dark;
            const img = document.createElement('img');
            img.src = pv.light;
            img.alt = '';
            img.loading = 'lazy';
            img.decoding = 'async';
            img.draggable = false;
            // 默认 / 旧 id 的截图取不到：藏掉图只留名字；导入主题的图坏了：换成色块 + 首字
            img.addEventListener('error', () => { if (t.imported) pic.replaceWith(swatchOf(t)); else b.hidden = true; });
            pic.append(dark, img);
            b.append(pic);
        } else if (t.imported) b.append(swatchOf(t));   // 导入的、文件里没带预览图（旧文件）：几个主色 + 名字首字
        else b.hidden = true;
        const name = document.createElement('div');
        name.className = 'st-tile-name';
        name.textContent = TILE_NAMES[t.id] ?? t.name;
        // 点的那块（预览 + 名字）
        const hit = document.createElement('div');
        hit.className = 'st-theme-pick';
        hit.dataset.fk = 'theme-apply';
        hit.setAttribute('role', pick.on ? 'checkbox' : 'button');
        hit.tabIndex = 0;
        const canPick = t.id !== DEFAULT_THEME && !t.legacy;
        let check = null;
        if (pick.on) {
            const on = pick.picked.has(t.id);
            hit.setAttribute('aria-checked', String(on));
            if (on) cell.dataset.picked = '1';
            if (!canPick) { hit.setAttribute('aria-disabled', 'true'); cell.dataset.nopick = '1'; }
            check = document.createElement('input');
            check.type = 'checkbox';
            check.className = 'st-theme-check';
            check.dataset.fk = `theme-pick:${t.id}`;
            check.checked = on;
            check.disabled = !canPick || pick.busy;
            check.tabIndex = -1;
            check.addEventListener('click', e => e.stopPropagation());
            check.addEventListener('change', () => togglePick(t.id));
        }
        const act = async () => {
            if (pick.on) { if (canPick && !pick.busy) togglePick(t.id); return; }
            if (t.id === currentTheme()) return;
            await chooseTheme(t.id);   // 整块重画：焦点还给新的那一格，键盘用户不会被甩出去
            box.querySelector(`[data-theme-id="${t.id}"] [data-fk="theme-apply"]`)?.focus({ preventScroll: true });
        };
        hit.addEventListener('click', act);
        hit.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); act(); }
        });
        hit.append(b, name);
        if (check) b.append(check);
        cell.append(hit);
        return cell;
    });
    const grid = document.createElement('div');
    grid.className = 'st-theme-grid';
    grid.dataset.fk = 'theme-grid';
    grid.append(...cells);
    box.replaceChildren(themeBar(shown), grid);
}

// ── 选择模式（运行期状态，不持久化；进「样式」页时 tab-misc.js 调 leaveThemeSelect 复位） ──
const pick = { on: false, picked: new Set(), busy: false };
function togglePick(id) {
    if (pick.picked.has(id)) pick.picked.delete(id); else pick.picked.add(id);
    fillThemeSelect();
}
/** 退出选择模式（进页面时、导出 / 删除做完后） */
export function leaveThemeSelect() {
    if (!pick.on && !pick.picked.size) return;
    pick.on = false; pick.picked.clear();
    fillThemeSelect();
}

/** 分隔行上的那一排：平时「导入主题」「获取更多主题」「选择」（+ 隐藏的文件框）；选择模式下是共用的批量条 */
function themeBar(shown) {
    const bar = document.createElement('div');
    bar.className = 'st-theme-bar';
    bar.dataset.fk = 'theme-bar';
    const mk = (fk, text, attrs = {}) => h('button', { type: 'button', class: 'btn', 'data-fk': fk, ...attrs }, text);
    if (!pick.on) {
        // 文件框收 .juttu-theme.json，也收多选导出打的 zip（包里每个主题文件逐个导入）
        const file = h('input', { type: 'file', accept: '.json,application/json,.zip,application/zip', hidden: true, 'data-fk': 'theme-file' });
        file.addEventListener('change', () => {
            const f = file.files?.[0];
            file.value = '';   // 清空：下次选同一个文件也会触发 change
            if (f) importThemeFile(f);
        });
        bar.append(
            mk('theme-import', '导入主题', { title: '选一个 .juttu-theme.json 主题文件（或几套主题打成的 zip）装进来', onclick: () => file.click() }),
            // 2026-12-17：随包带着的几套（src/theme-catalog.js）在这里添加，添加 = 装成一个主题文件（theme-pack-ui.js openThemeCatalog）
            mk('theme-more', '获取更多主题', { title: '随 Juttu 带着的几套主题，点「添加」装进来；也能复制提示词让 AI 帮你生成自定义主题', onclick: () => openCatalog() }),
            mk('theme-select-mode', '选择', { title: '勾选几套主题，一起导出或删除', onclick: () => { pick.on = true; pick.picked.clear(); fillThemeSelect(); } }),
            file);
        return bar;
    }
    const items = shown.filter(t => t.id !== DEFAULT_THEME && !t.legacy);
    const n = items.filter(t => pick.picked.has(t.id)).length;
    const run = async fn => {
        if (pick.busy) return;
        const list = items.filter(t => pick.picked.has(t.id)).map(t => t.id);
        if (!list.length) return;
        pick.busy = true; fillThemeSelect();
        let done = false;
        try { done = await fn(list); } finally { pick.busy = false; }
        if (done) leaveThemeSelect(); else fillThemeSelect();
    };
    bar.classList.add('st-theme-bar-on');
    bar.append(...selectBar({
        items, picked: pick.picked, keyOf: t => t.id, rerender: fillThemeSelect, count: n, unit: '套',
        delDisabled: pick.busy || !n,
        onExport: () => run(exportThemes), onDelete: () => run(deleteThemes), onCancel: leaveThemeSelect,
        attrs: {
            all: { type: 'button', class: 'btn', 'data-fk': 'theme-pick-all' },
            export: { type: 'button', class: 'btn', 'data-fk': 'theme-export', title: '勾了一套：存成一个 .juttu-theme.json；勾了几套：打成一个 zip' },
            del: { type: 'button', class: 'btn', 'data-fk': 'theme-del', title: '删掉勾选的主题（默认主题删不了）' },
            cancel: { type: 'button', class: 'btn', 'data-fk': 'theme-select-cancel' },
            count: { 'data-fk': 'theme-picked' },
        },
    }));
    if (pick.busy) for (const b of bar.querySelectorAll('button')) b.disabled = true;
    return bar;
}

/** 一套主题的预览图地址 {light, dark}（缺一张用另一张）；没有 = null。默认和旧 id 是 themes/previews/ 下的小截图，导入的是文件里带的（转成 blob 地址） */
function previewOf(t) {
    if (!t.imported) return t.id === DEFAULT_THEME ? { light: 'themes/previews/default-light.webp', dark: 'themes/previews/default-dark.webp' } : catalogPreview(t.id);
    const p = t.preview;
    if (!p || (!p.light && !p.dark)) return null;
    const light = blobOf(p.light ?? p.dark), dark = blobOf(p.dark ?? p.light);
    return light && dark ? { light, dark } : null;
}
/** data URL → blob: 地址（同一张只转一次，和装饰图共用缓存） */
function blobOf(data) {
    let href = blobUrls.get(data);
    if (!href) {
        const blob = dataUrlToBlob(data);
        href = blob ? URL.createObjectURL(blob) : '';
        if (href) blobUrls.set(data, href);
    }
    return href;
}

/** 导入主题的预览块：上面是页面底色 + 名字首字（字用文字色），下面一条是面板色和强调色；样式里取不到颜色就用当前界面的面板色 */
function swatchOf(t) {
    const ok = c => { try { return typeof CSS !== 'undefined' && CSS.supports('color', c); } catch { return false; } };
    const [bg, panel, accent, text] = (t.swatch ?? []).map(c => (ok(c) ? c : null));
    const box = document.createElement('div');
    box.className = 'st-tile-swatch';
    if (bg) box.style.background = bg;
    const letter = document.createElement('b');
    letter.textContent = [...String(t.name ?? '').trim()][0] ?? '?';
    if (text) letter.style.color = text;
    const band = document.createElement('span');
    band.className = 'st-tile-band';
    for (const c of [panel, accent].filter(Boolean)) { const i = document.createElement('i'); i.style.background = c; band.append(i); }
    box.append(letter, band);
    return box;
}

// 隐藏名单（smalltalk.themeHidden）2026-12-17 起界面不再读写：只在一次性迁移时读一次（theme-migrate.js）
function fillOne(sel, cur) {
    const list = allThemes();
    if (isLegacyThemeId(cur)) list.splice(1, 0, findTheme(cur));   // 同 fillTiles：旧 id 兼容显示时当前那套也在
    sel.replaceChildren(...list.map(t => {
        const o = document.createElement('option');
        o.value = t.id; o.textContent = t.name; o.selected = t.id === cur;
        return o;
    }));
    sel.value = cur;
}

const SAFE_PATH = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]+$/;   // 只要相对路径、不许 ..，也就不可能拼出 url("…") 之外的东西

const FITS = ['corner', 'width'];
const POSES = ['left', 'right'];   // DecoImage.pos 的合法值（见 src/themes.js 的说明）

/** 当前是不是深色（跟随系统；这个项目没有单独的深浅开关）。读不到时当浅色 */
const isDark = () => { try { return matchMedia('(prefers-color-scheme: dark)').matches; } catch { return false; } };

/** 清单里适用于某个模式的项（mode 没写 = 两种都适用）。纯函数，单元测试用它 */
export const decoCandidates = (images, mode) => (images || []).filter(p => p && (!p.mode || p.mode === mode));

// 已经抽过的：key = 主题 id + 模式（清单里没有任何带 mode 的项时模式不进 key，所以 Princesse 切深浅不会重抽）。
// 同一次打开、同一个模式内抽到的图不变（切页签、切主题再切回来、深浅来回切都不换），刷新才重抽。
// 哪套主题第一次被用到（启动时的当前主题，或之后切过去）才给它抽——<html> 上一次只放一套主题的值，没用到的不用先抽。
const picked = new Map();
/** 忘掉已抽过的（测试里要反复抽样用；页面正常使用不会调） */
export const resetDecoPicks = () => picked.clear();

// 值和现在一样就不写：<html> 上有别的 MutationObserver（直通脚本的撤销等），同值重写也会产生一条变动记录
const setAttr = (root, name, value) => { if (value == null) root.removeAttribute(name); else if (root.getAttribute(name) !== value) root.setAttribute(name, value); };
const setVar = (root, name, value) => { if (value == null) root.style.removeProperty(name); else if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value); };

/**
 * 给【当前主题】（或指定的 themeId）抽一张装饰图，写到 <html> 的公共名字上（src/themes.js 的 DECO_*）：
 *   --deco-pick: url("themes/princesse/cocktail-2.png")  路径；
 *   data-deco-fit="corner|width"                          摆法，style.css 的共用规则 / 各主题的 width 画法按它换尺寸和位置；
 *   data-deco-pos="right"                                 那张写了 pos 才设（贴右下角），否则去掉；
 *   data-deco-raw="1"                                     那张 raw 为 true 才设（按原图显示，不当 mask），否则去掉。
 * 名字所有主题共用（2026-12-16 起；以前每套主题各一套私有名字、启动时给所有主题一起抽），所以只能放一套主题的值：
 *   applyTheme 每次换主题都调它；initTheme 另外盯着 <html data-theme>，别处直接改了属性（测试、直通脚本撤销后的复原）也跟着换。
 * 当前主题没有 decoPick / 当前模式下没有可用的图：四样都去掉（共用规则以 data-deco-fit 为条件：不显示、不发请求）。
 * 深浅变化时由 watchDecoMode 再调（只对当前模式适用的项抽，已抽过的复用）。
 * 路径：写进去的是按页面地址（document.baseURI）解析好的【绝对地址】（2026-12-16 起；清单里写的是相对页面的 themes/…）。
 *   因为 Chromium 解析变量里的相对 url() 用的是"用到这个变量的那条声明所在的表"的地址：主题文件 themes/<id>/theme.css 里的规则用 var(--deco-pick) 时，
 *   相对路径会被当成相对 themes/<id>/ 解析成 themes/<id>/themes/<id>/…；绝对地址在哪张表里用都一样（网页版挂在子路径下也一样）。
 */
export function pickThemeDecos(random = Math.random, dark = isDark(), themeId = currentTheme()) {
    const root = document.documentElement;
    const mode = dark ? 'dark' : 'light';
    const t = findTheme(themeId);
    // 自带主题的 src 是相对页面的路径；导入的主题是 img:<名字>（图在登记信息的 decoData 里，挑中了转成 blob 地址）
    const srcOk = p => (t?.imported ? /^img:[A-Za-z0-9_.-]+$/.test(p.src) && typeof t.decoData?.[p.src.slice(4)] === 'string' : SAFE_PATH.test(p.src));
    const all = (t?.decoPick?.images || []).filter(p => p && typeof p.src === 'string' && srcOk(p) && FITS.includes(p.fit));
    const list = decoCandidates(all, mode);
    if (!list.length) {
        setVar(root, DECO_VAR, null);
        for (const a of DECO_ATTRS) setAttr(root, a, null);
        return;
    }
    const key = t.id + ':' + (all.some(p => p.mode) ? mode : '*');
    let pick = picked.get(key);
    if (!pick || !list.includes(pick)) {
        pick = list[Math.min(list.length - 1, Math.floor(random() * list.length))];
        picked.set(key, pick);
    }
    let href = pick.src;
    if (t.imported) {
        const data = t.decoData[pick.src.slice(4)];
        href = blobUrls.get(data);
        if (!href) {
            const blob = dataUrlToBlob(data);
            href = blob ? URL.createObjectURL(blob) : '';
            if (href) blobUrls.set(data, href);
        }
        if (!href) { setVar(root, DECO_VAR, null); for (const a of DECO_ATTRS) setAttr(root, a, null); return; }
    } else {
        try { href = new URL(pick.src, document.baseURI).href; } catch { /* 解析不了就照写相对路径 */ }
    }
    setVar(root, DECO_VAR, `url("${href}")`);
    setAttr(root, DECO_FIT_ATTR, pick.fit);
    setAttr(root, DECO_POS_ATTR, POSES.includes(pick.pos) ? pick.pos : null);   // 'left' 也照写（和以前一样）；样式表只认 right
    setAttr(root, DECO_RAW_ATTR, pick.raw === true ? '1' : null);
}

/** 系统深浅变了：按新模式重抽（用户在系统里切、或"跟随系统"的自动切换都会走到这里） */
function watchDecoMode() {
    try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => pickThemeDecos()); } catch { /* 老浏览器没有就算了 */ }
}

/** 不经过 applyTheme 改了 <html data-theme> 的（测试脚本直接设属性、直通脚本撤销时把属性复原）：装饰图也跟着换成那套主题的，
 *  样式文件也跟上（followThemeAttr；这条路属性先变、文件后到，会有一小会儿是"新属性 + 没有样式"，正常换主题不走这里）。
 *  MutationObserver 在同一轮任务结束前（微任务）就回调，画面上不会先闪一下别的主题的图 */
function watchThemeAttr() {
    try { new MutationObserver(() => { pickThemeDecos(); followThemeAttr(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); } catch { /* 没有就算了 */ }
}
/** 样式文件跟上 <html data-theme>（属性被别处直接改了时）。applyTheme 自己设属性的那一刻文件已经挂好，这里什么都不做 */
function followThemeAttr() {
    const id = document.documentElement.getAttribute('data-theme') ?? DEFAULT_THEME;
    const cur = sheetLink();
    if (isImportedThemeId(id)) {   // 导入的主题：挂着的就是它的 <style> 就不动，否则读存储挂上（读不到 = 回默认）
        if (isImportedSheet(cur, id)) return;
        switchSheet(id, { setAttr: false, quiet: true });
        return;
    }
    const want = themeSheet(id);
    if (want && loading?.link.getAttribute('href') === want) return;   // 正在加载的就是它
    if (!want ? !cur : (cur?.getAttribute('href') === want && sheetReady(cur))) return;
    switchSheet(id, { setAttr: false, quiet: true });
}

export function initTheme() {
    watchDecoMode();
    watchThemeAttr();
    const stored = readStored();
    // 导入的主题（u- 开头）这时还没登记（登记信息在 IndexedDB 里），不能按清单校验：直接走导入分支——它读存储，有就挂上（首绘缓存挂过的换成真的），没有就回默认
    const id = isImportedThemeId(stored) ? stored : themeOrDefault(stored);
    // 内联脚本已经设过属性、挂过样式文件；这里再按清单校验一遍（清单里没有的 id 在这里被去掉、link 摘掉）；顺带抽当前主题的装饰图。
    // 文件已经加载好（正常情况）时是同步完成的；启动时文件没取到（离线又没缓存）就再取一次，还不行就先用默认的样子（不提示，不改存着的选择）
    switchSheet(id, { setAttr: true, quiet: true });
    if (!isImportedThemeId(stored)) clearThemeCache();   // 不是导入的主题就用不着首绘缓存（以前留下的清掉）
    fillThemeSelect();
    reloadImportedThemes();   // 导入的主题列表（异步；读完再画一次列表）
    const sel = document.querySelector('#theme-select');
    sel?.addEventListener('change', () => chooseTheme(sel.value));
    watchTopbarTint();
}

/** 用户选了一个主题：生效、记住、让别的下拉框跟着变（主题文件的界面 theme-pack-ui.js 删当前主题前也用它切回默认） */
export async function chooseTheme(value) {
    // 旧 id（目录里的 mivida 这种，2026-12-17 前的自带主题）：装成主题文件了就换成那套（u-mivida）；没装的不能"选"（它不在列表里）——
    // 只有它正是当前的兼容显示时原样不动（列表里点当前那格本来就不会走到这里）
    let want = value;
    if (isCatalogId(want) && findTheme(installedIdOf(want))?.imported) want = installedIdOf(want);
    if (isLegacyThemeId(want) && want !== currentTheme()) { fillThemeSelect(); return; }
    const next = themeOrDefault(want);
    const ok = await applyTheme(next);   // 要等样式文件加载好才真的换；失败（已提示）/ 被之后的一次切换顶掉 = false，不记
    if (ok) {
        writeStored(next);
        if (isImportedThemeId(next) && resolved?.id === next) writeThemeCache(next, resolved.text);   // 下次打开首屏就是它
    }
    fillThemeSelect();
}
