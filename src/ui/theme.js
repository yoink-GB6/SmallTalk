// 主题切换：手机 Settings「样式」页第一行的预览块 #theme-tiles（点哪块换哪套）。#theme-select 是同步着的隐藏下拉框（只为按 id 找它的脚本 / 测试），页面上只有这一个。
//
// 机制：<html data-theme="…">。「默认」= 不设这个属性，用 style.css :root 里的值；别的主题是 style.css 里的 `:root[data-theme="xxx"] { …覆盖变量… }`。
// 选了哪个记在 localStorage['smalltalk.theme']：这是「这台设备的界面偏好」，不进 IndexedDB、不进整体备份（登记见 src/data-inventory.js 末尾）。
// 读写都包 try/catch：无痕窗口等用不了 localStorage 时，本次会话里照样能切，只是刷新后回到默认。
//
// 页面一打开就是对的主题、不闪一下，靠 index.html <head> 里样式表之前的一小段内联脚本（它只读 localStorage 设 data-theme，不依赖任何模块）。
// 本模块在页面启动时做三件事：用主题清单（src/themes.js）填下拉框；存的值不在清单里（比如以后某个主题被删了）就当默认——去掉 data-theme、选中「默认」；
// 给清单里带 decoPick 的主题随机抽一张装饰图（见 pickThemeDecos）。
// 另外启动"RP 顶栏底色跟着聊天区走"（topbar-tint.js，所有主题都生效；切主题、深浅变化时它自己重算）。
// 本模块只导入 topbar-tint.js 这一个兄弟 ui 模块（它不导入任何东西），不涉及循环依赖。

import { THEMES, DEFAULT_THEME, THEME_STORAGE_KEY, themeOrDefault } from '../themes.js';
import { watchTopbarTint } from './topbar-tint.js';

const readStored = () => { try { return localStorage.getItem(THEME_STORAGE_KEY); } catch { return null; } };
const writeStored = id => { try { if (id === DEFAULT_THEME) localStorage.removeItem(THEME_STORAGE_KEY); else localStorage.setItem(THEME_STORAGE_KEY, id); } catch { /* 记不住就算了 */ } };

/** 设 / 去掉 <html data-theme>。默认主题不设属性 */
export function applyTheme(id) {
    const root = document.documentElement;
    if (id === DEFAULT_THEME) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', id);
}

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
    box.replaceChildren(...THEMES.map(t => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'st-tile';
        b.dataset.theme = t.id;
        b.dataset.fk = 'theme-tile';
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(t.id === cur));
        if (t.id === cur) b.dataset.on = '1';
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
            img.addEventListener('error', () => { pic.hidden = true; b.classList.add('st-noimg'); });
            pic.append(dark, img);
        } else pic.hidden = true;
        const name = document.createElement('span');
        name.className = 'st-tile-name';
        name.textContent = TILE_NAMES[t.id] ?? t.name;
        b.append(pic, name);
        b.addEventListener('click', () => {
            chooseTheme(t.id);   // 会把预览块整排重画：焦点还给新的那一块，键盘用户不会被甩出去
            box.querySelector(`[data-theme="${t.id}"]`)?.focus({ preventScroll: true });
        });
        return b;
    }));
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
const picked = new Map();
/** 忘掉已抽过的（测试里要反复抽样用；页面正常使用不会调） */
export const resetDecoPicks = () => picked.clear();

/**
 * 给带 decoPick 的主题各抽一张装饰图：路径设成 <html> 上的 CSS 变量（如 --pr-deco-pick: url("themes/princesse/cocktail-2.png")），
 * 摆法设成 <html> 上的属性（如 data-pr-deco-fit="width"），style.css 按它换尺寸和位置；
 * 清单写了 posAttr 的（mi vida）再按那张图的 pos 设 / 去掉一个位置属性（如 data-mv-print-pos="right"，贴右下角）；
 * 写了 rawAttr 的（bubble gum）按那张图的 raw 设 / 去掉"按原图显示"的属性（如 data-gum-deco-raw="1"）。
 * 启动时调一次，之后深浅变化时由 watchDecoMode 再调（只对当前模式适用的项抽，已抽过的复用）。
 * 不管当前是不是这个主题都设：变量和属性只在该主题的样式里被引用，别的主题不受影响。
 * 当前模式下没有可用的图时：把变量和属性去掉（和清单为空一样不显示、不发请求）。
 * 路径解析：在 JS 里设到元素 style 上的 url() 按【文档】的地址解析；index.html 和 style.css 在同一目录，
 * 所以和样式表里写的 url("themes/princesse/…") 指向同一个文件（网页版挂在子路径下也一样）。
 */
export function pickThemeDecos(random = Math.random, dark = isDark()) {
    const root = document.documentElement;
    const mode = dark ? 'dark' : 'light';
    for (const t of THEMES) {
        const d = t.decoPick;
        if (!d || !/^--[a-z0-9-]+$/.test(d.cssVar || '') || !/^data-[a-z0-9-]+$/.test(d.fitAttr || '')) continue;
        const all = (d.images || []).filter(p => p && typeof p.src === 'string' && SAFE_PATH.test(p.src) && FITS.includes(p.fit));
        const list = decoCandidates(all, mode);
        // posAttr（可选，只有 mi vida 写了）：抽中的那张写了 pos（'left' / 'right'）就设，没写就去掉（= 样式表里的默认左下角）
        // rawAttr（可选，只有 bubble gum 写了）：抽中的那张 raw 为 true 就设成 "1"（按原图显示），否则去掉（当 mask）
        const posAttr = typeof d.posAttr === 'string' && /^data-[a-z0-9-]+$/.test(d.posAttr) ? d.posAttr : null;
        const rawAttr = typeof d.rawAttr === 'string' && /^data-[a-z0-9-]+$/.test(d.rawAttr) ? d.rawAttr : null;
        if (!list.length) {
            root.style.removeProperty(d.cssVar); root.removeAttribute(d.fitAttr);
            if (posAttr) root.removeAttribute(posAttr);
            if (rawAttr) root.removeAttribute(rawAttr);
            continue;
        }
        const key = t.id + ':' + (all.some(p => p.mode) ? mode : '*');
        let pick = picked.get(key);
        if (!pick || !list.includes(pick)) {
            pick = list[Math.min(list.length - 1, Math.floor(random() * list.length))];
            picked.set(key, pick);
        }
        root.style.setProperty(d.cssVar, `url("${pick.src}")`);
        root.setAttribute(d.fitAttr, pick.fit);
        if (posAttr) { if (POSES.includes(pick.pos)) root.setAttribute(posAttr, pick.pos); else root.removeAttribute(posAttr); }
        if (rawAttr) { if (pick.raw === true) root.setAttribute(rawAttr, '1'); else root.removeAttribute(rawAttr); }
    }
}

/** 系统深浅变了：按新模式重抽（用户在系统里切、或"跟随系统"的自动切换都会走到这里） */
function watchDecoMode() {
    try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => pickThemeDecos()); } catch { /* 老浏览器没有就算了 */ }
}

export function initTheme() {
    pickThemeDecos();
    watchDecoMode();
    const stored = readStored();
    const id = themeOrDefault(stored);
    applyTheme(id);   // 内联脚本已经设过一次；这里再按清单校验一遍（清单里没有的 id 在这里被去掉）
    fillThemeSelect();
    const sel = document.querySelector('#theme-select');
    sel?.addEventListener('change', () => chooseTheme(sel.value));
    watchTopbarTint();
}

/** 用户选了一个主题：生效、记住、让别的下拉框跟着变 */
function chooseTheme(value) {
    const next = themeOrDefault(value);
    applyTheme(next);
    writeStored(next);
    fillThemeSelect();
}
