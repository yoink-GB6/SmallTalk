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
// 本模块导入的兄弟 ui 模块：topbar-tint.js（不导入任何东西）、dialog.js 和 dom.js（叶子），不涉及循环依赖。

import { THEMES, DEFAULT_THEME, THEME_STORAGE_KEY, THEME_HIDDEN_KEY, THEME_SHEET_ID, themeSheet, cleanHiddenThemes, themeOrDefault, DECO_VAR, DECO_FIT_ATTR, DECO_POS_ATTR, DECO_RAW_ATTR, DECO_ATTRS } from '../themes.js';
import { watchTopbarTint } from './topbar-tint.js';
import { h, toast } from './dom.js';   // h：建出来的 <link> 算"我们自己的"节点（page-guard.js 撤销直通脚本时不清它）
import { confirmBox } from './dialog.js';   // 只依赖 dom.js，没有循环

const readStored = () => { try { return localStorage.getItem(THEME_STORAGE_KEY); } catch { return null; } };
const writeStored = id => { try { if (id === DEFAULT_THEME) localStorage.removeItem(THEME_STORAGE_KEY); else localStorage.setItem(THEME_STORAGE_KEY, id); } catch { /* 记不住就算了 */ } };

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
            if (!quiet) toast(`「${THEMES.find(t => t.id === id)?.name ?? id}」的样式没取到（网络不通？），主题没有换`, 'error');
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
    return switchSheet(id, { setAttr: true });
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

// 「样式」页第一行的主题预览块（2026-12-14，取代原来的主题下拉框）：每套主题一块 = 小截图 + 名字，点了就切（走 chooseTheme，和下拉框同一条路）。
// 预览图是 themes/previews/<id>-light.webp / -dark.webp（真实的手机桌面小截图，各 1–4 KB），按系统深浅用 <picture> 选；
// 没有图（清单里临时加的测试主题等）就藏掉图、只留名字。图 loading=lazy + decoding=async。
// 语义：role=radiogroup 里的 role=radio 按钮（aria-checked），键盘 Tab 进来、空格 / 回车选。
const TILE_NAMES = { default: '默认' };
function fillTiles(cur) {
    const box = document.querySelector('#theme-tiles');
    if (!box) return;
    // 2026-12-16：改成一套主题一行（和下面锁屏 / 桌面图片同一个版式 .st-seg）：左预览，右名字 + 按钮「删除」「应用」（顺序同壁纸行的「恢复默认」「更换」）。
    // 「删除」= 从这个列表里藏起来（自带主题不删文件），藏了的 id 记在 localStorage THEME_HIDDEN_KEY；当前在用的那套永远显示；默认没有删除。
    const hidden = readHidden();
    const shown = THEMES.filter(t => t.id === cur || !hidden.includes(t.id));
    const rows = shown.map(t => {
        const row = document.createElement('section');
        row.className = 'st-seg st-theme-row';
        row.dataset.fk = 'theme-row';
        row.dataset.themeId = t.id;
        row.dataset.theme = t.id;
        if (t.id === cur) row.dataset.on = '1';
        const b = document.createElement('div');   // 预览框（下面按原来 button 的写法填）
        b.className = 'st-theme-prev';
        const pic = document.createElement('picture');
        pic.className = 'st-tile-pic';
        if (SAFE_ID.test(t.id)) {
            const dark = document.createElement('source');
            dark.media = '(prefers-color-scheme: dark)';
            dark.srcset = `themes/previews/${t.id}-dark.webp`;
            const img = document.createElement('img');
            img.src = `themes/previews/${t.id}-light.webp`;
            img.alt = '';
            img.loading = 'lazy';
            img.decoding = 'async';
            img.draggable = false;
            img.addEventListener('error', () => { b.hidden = true; });
            pic.append(dark, img);
        } else b.hidden = true;
        b.append(pic);
        const name = document.createElement('div');
        name.className = 'st-seg-name st-tile-name';
        name.textContent = TILE_NAMES[t.id] ?? t.name;
        const head = document.createElement('div');
        head.className = 'st-seg-head';
        head.append(name);
        const mkBtn = (fk, text) => {
            const x = document.createElement('button');
            x.type = 'button'; x.className = 'btn'; x.dataset.fk = fk; x.textContent = text;
            return x;
        };
        const btns = document.createElement('div');
        btns.className = 'st-seg-btns';
        // 右边只有「删除」；默认主题的删除位留空，保持各行对齐
        let del = null;
        if (t.id === DEFAULT_THEME) { del = document.createElement('span'); del.className = 'st-seg-gap'; }
        else {
            del = mkBtn('theme-del', '删除');
            del.addEventListener('click', async () => {
                const ok = await confirmBox(`把「${TILE_NAMES[t.id] ?? t.name}」从列表里藏起来？以后可以在最下面"恢复自带主题"找回来。`, { title: '删除主题', ok: '藏起来', danger: false });
                if (ok) await hideTheme(t.id);
            });
        }
        // 点这一块（预览 + 名字）就切到这套；当前那套用边框高亮（行上 data-on / aria-current），点了不动。「删除」在块外，不会连带切换
        const pick = document.createElement('div');
        pick.className = 'st-theme-pick';
        pick.dataset.fk = 'theme-apply';
        pick.setAttribute('role', 'button');
        pick.tabIndex = 0;
        if (t.id === cur) row.setAttribute('aria-current', 'true');
        const choose = async () => {
            if (t.id === currentTheme()) return;
            await chooseTheme(t.id);   // 整列重画：焦点还给新的那一行，键盘用户不会被甩出去
            box.querySelector(`[data-theme-id="${t.id}"] [data-fk="theme-apply"]`)?.focus({ preventScroll: true });
        };
        pick.addEventListener('click', choose);
        pick.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); }
        });
        pick.append(b, head);
        btns.append(del);
        row.append(pick, btns);
        return row;
    });
    if (hidden.length) {
        const re = document.createElement('button');
        re.type = 'button'; re.className = 'linkbtn'; re.dataset.fk = 'theme-restore'; re.textContent = '恢复自带主题';
        re.addEventListener('click', () => { writeHidden([]); fillThemeSelect(); });
        const foot = document.createElement('div');
        foot.className = 'st-theme-foot';
        foot.append(re);
        rows.push(foot);
    }
    box.replaceChildren(...rows);
}

// ── 隐藏名单：这台设备的界面偏好（localStorage THEME_HIDDEN_KEY，JSON 数组；空 = 不存键；读入时清洗，坏数据当没有）
function readHidden() { try { return cleanHiddenThemes(localStorage.getItem(THEME_HIDDEN_KEY)); } catch { return []; } }
function writeHidden(ids) {
    const list = cleanHiddenThemes(ids);
    try { if (list.length) localStorage.setItem(THEME_HIDDEN_KEY, JSON.stringify(list)); else localStorage.removeItem(THEME_HIDDEN_KEY); } catch { /* 记不住就算了 */ }
}
/** 藏起一套自带主题；藏的正是当前在用的就先切回默认（切换走 chooseTheme，不自己碰 data-theme） */
async function hideTheme(id) {
    if (id === DEFAULT_THEME || !THEMES.some(t => t.id === id)) return;
    if (currentTheme() === id) await chooseTheme(DEFAULT_THEME);
    writeHidden([...readHidden(), id]);
    fillThemeSelect();
}
const SAFE_ID = /^[a-z0-9_-]+$/i;
function fillOne(sel, cur) {
    sel.replaceChildren(...THEMES.map(t => {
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
    const t = THEMES.find(x => x.id === themeId);
    const all = (t?.decoPick?.images || []).filter(p => p && typeof p.src === 'string' && SAFE_PATH.test(p.src) && FITS.includes(p.fit));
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
    try { href = new URL(pick.src, document.baseURI).href; } catch { /* 解析不了就照写相对路径 */ }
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
    const want = themeSheet(id);
    const cur = sheetLink();
    if (want && loading?.link.getAttribute('href') === want) return;   // 正在加载的就是它
    if (!want ? !cur : (cur?.getAttribute('href') === want && sheetReady(cur))) return;
    switchSheet(id, { setAttr: false, quiet: true });
}

export function initTheme() {
    watchDecoMode();
    watchThemeAttr();
    const stored = readStored();
    const id = themeOrDefault(stored);
    // 内联脚本已经设过属性、挂过样式文件；这里再按清单校验一遍（清单里没有的 id 在这里被去掉、link 摘掉）；顺带抽当前主题的装饰图。
    // 文件已经加载好（正常情况）时是同步完成的；启动时文件没取到（离线又没缓存）就再取一次，还不行就先用默认的样子（不提示，不改存着的选择）
    switchSheet(id, { setAttr: true, quiet: true });
    fillThemeSelect();
    const sel = document.querySelector('#theme-select');
    sel?.addEventListener('change', () => chooseTheme(sel.value));
    watchTopbarTint();
}

/** 用户选了一个主题：生效、记住、让别的下拉框跟着变 */
async function chooseTheme(value) {
    const next = themeOrDefault(value);
    const ok = await applyTheme(next);   // 要等样式文件加载好才真的换；失败（已提示）/ 被之后的一次切换顶掉 = false，不记
    if (ok) writeStored(next);
    fillThemeSelect();
}
