// 主题清单（纯数据，没有逻辑；只导入同样是纯数据的 ./theme-catalog.js）。
//
// 【2026-12-17 起 Juttu 自带的主题只有「默认」一套】（用户定的）。别的主题一律是"主题文件"：用户导入的、或在样式页「获取更多主题」里添加的
//   （存在 IndexedDB theme:u-<id>，登记在下面「导入的主题」一节）。以前的四套自带主题 Princesse、mi vida、señorita、bubble gum 挪到了 ./theme-catalog.js（"可获取的主题"），
//   包里照旧带着它们的样式和图，老用户升级时一次性装成主题文件（src/ui/theme-migrate.js）。契约见 src/types.js「补记：只有默认是自带的」。
// 'default' 是「现在的样子」：<html> 上不设 data-theme、不挂样式文件，直接用 style.css / phone.css 里 :root 的值，浅色 / 深色跟随系统。
//
// 加一套新皮肤 = 做一个主题文件（.juttu-theme.json，格式见 src/types.js「补记：主题文件（导出 / 导入）」）给人导入，不用改代码；
//   想随包带着、出现在「新增样式」窗口的「查看示例」里（2026-12-21 前是「获取更多主题」弹框），就照 ./theme-catalog.js 开头的说明加一项。
//
// 选了哪个存在 localStorage['smalltalk.theme']（「这台设备的界面偏好」，不进 IndexedDB、不进整体备份，登记见 data-inventory.js 末尾）。
// 页面一打开就是对的主题靠 index.html <head> 里的两小段内联脚本：样式表之前设 data-theme；phone.css 之后挂当前主题的样式
//   （u- 开头的从首绘缓存建 <style>；别的 id 写 <link href="themes/<id>/theme.css">——这条现在只服务"旧 id 兼容显示"，见 ./theme-catalog.js 开头）。
// 运行中换主题、谁挂 / 换 / 摘样式：src/ui/theme.js applyTheme。

/**
 * @typedef {{src: string, fit: 'corner' | 'width', mode?: 'light' | 'dark', pos?: 'left' | 'right', raw?: boolean}} DecoImage
 * @typedef {{id: string, name: string, desk?: 'plain' | 'joined' | 'panels', decoPick?: {images: DecoImage[]}}} ThemeInfo
 * 登记信息长这样的有三种来源：下面的 THEMES（只有默认）、导入的主题（imported: true，图在 decoData 里）、./theme-catalog.js 的目录（旧 id 兼容显示时用，legacy: true）。
 * 样式不写在这里：导入的在存储里；目录里的按约定是 themes/<id>/theme.css（下面的 themeSheet(id)）；默认主题没有。
 * desk（可选）：手机桌面的布局装饰模式，由 src/ui/phone/desk.js 读（样子在那套主题的 theme.css「手机」一节里）；不写 = 'plain'。
 *   'plain'  = 图标各自独立，什么装饰都不加；
 *   'joined' = 同一行左右紧挨着的图标互相连包（给图标标 data-join-l / data-join-r，现在只有 mi vida 用）；
 *   'panels' = 相邻图标下面铺全息面板（.ph-desk-panel，现在只有 bubble gum 用）。
 *   读取用下面的 themeDesk(id)。
 * decoPick（可选）：右侧面板（窄屏是抽屉）角落的装饰图。由 src/ui/theme.js 从 images 里随机挑一张；同一次打开期间不换，刷新才重抽。
 *   【只给当前主题设】挑中的那张写到 <html> 上几个固定的公共名字（下面的 DECO_*，所有主题共用一套名字，2026-12-16 起；
 *   以前每套主题各用一套私有名字——--pr-deco-pick / data-mv-print-fit……——所以三套的图可以同时挂在 <html> 上）：
 *     --deco-pick: url("…")      路径（CSS 变量）
 *     data-deco-fit="corner|width" 摆法
 *     data-deco-pos="right"      这张写了 pos 才有（没有 = 左下角）
 *     data-deco-raw="1"          这张 raw 为 true 才有（没有 = 当 mask 上单色）
 *   名字共用了，就只能放一套主题的值：切主题时 theme.js 按新主题重新设（同一主题 + 深浅抽过的会记住，切回来还是同一张）；
 *   当前主题没有 decoPick（默认、señorita）/ 当前深浅下没有图 = 四样都去掉。
 *   怎么画：style.css「主题」段开头有一条共用规则——<html> 上有 data-deco-fit 就在 #inspector::after 画，尺寸 / 位置 / 颜色 / 浓淡读主题设的
 *   --deco-* 几何变量（清单见 style.css :root 的「主题接口」和 src/types.js「补记：主题接口变量」）。以后导入的主题只要在数据里列图、设变量就有装饰图。
 *   fit：'corner' = 贴着面板一角、完整露出的一小幅；'width' = 宽度铺满面板、贴着底边的一整幅（图的宽高比各不相同，所以 width 的画法写在各主题段里）。
 *   mode（可选）：'light' / 'dark' = 这张只在白天 / 夜晚的模式下参与抽签；不写 = 两种都可以（Princesse 就没写）。
 *     切换深浅（跟随系统的变化）时 theme.js 会按新模式重抽；当前模式下没有可用的图 = 和清单为空一样，什么都不设。
 *   pos（可选，只对 corner 有意义）：'right' = 这张贴右下角（构图朝左、或右边留白多的图放右边更顺）；不写 / 'left' = 默认的左下角。
 *     2026-11-30 第七轮给 mi vida 加的；共用规则认它，所以任何主题的图写了 pos 都会贴右边（现在只有 mi vida 的海獭写了）。
 *   raw（可选）：true = 这张图自带颜色，按原图显示（共用规则改用 background-image 画），不当 mask 上单色。
 *     2026-11-30 第七轮给 bubble gum 的手绘小猫加的；原图的大小 / 宽高比 / 浓淡由主题段自己定（bubble gum 段的 --gum-cat-*）。
 *   清单为空时什么都不设（不设变量、不设属性），共用规则以「有 data-deco-fit」为条件，所以不会出现空的 url()。
 *   路径相对页面（index.html 所在目录）写，网页版挂在子路径下也能用；
 *   只许字母、数字、_ - . / 组成的相对路径（theme.js 会再校验一遍），文件要放在 themes/ 下才会被打包、进离线缓存。
 */

import { CATALOG, isCatalogId } from './theme-catalog.js';   // 纯数据（"可获取的主题"目录），不导入任何模块

/** @type {ThemeInfo[]} 第一项必须是默认主题（2026-12-17 起也只有它） */
export const THEMES = [
    { id: 'default', name: '默认（跟随系统）' },
    // 2026-12-17 以前这里还有 Princesse、mi vida、señorita、bubble gum 四项，挪到了 ./theme-catalog.js（连同各自的说明注释）
];
// 旧 id 兼容显示用的登记信息：目录里的每一套各一份，带 legacy: true（只在 findTheme 查不到别的时候兜底，不进 allThemes 列表）
const LEGACY = CATALOG.map(t => ({ ...t, legacy: true }));
const legacyOf = id => LEGACY.find(t => t.id === id);

// 装饰图在 <html> 上的公共名字（见上面 decoPick 的说明）。src/ui/theme.js 写它们，src/ui/page-guard.js 把它们算作"我们自己的"
// （「应用全局美化」撤销时不当成脚本动过的东西）。样式表里写死的是同样的名字，改名要两边一起改。
export const DECO_VAR = '--deco-pick';
export const DECO_FIT_ATTR = 'data-deco-fit';
export const DECO_POS_ATTR = 'data-deco-pos';
export const DECO_RAW_ATTR = 'data-deco-raw';
export const DECO_ATTRS = [DECO_FIT_ATTR, DECO_POS_ATTR, DECO_RAW_ATTR];

export const DEFAULT_THEME = 'default';
export const THEME_STORAGE_KEY = 'smalltalk.theme';
/**
 * 当前主题是导入的时，它挂到页面上的整段样式文字的副本（localStorage，JSON {id, name, desk?, css, lite?}）：index.html 的内联脚本在画第一帧之前读它、
 * 建 <style id="theme-sheet">，首屏就是对的主题（IndexedDB 是异步的，等它就晚了）。整段太大时存精简版（lite：图换成透明图，颜色字体形状照样对，图晚一步）。
 * 只是缓存：当前主题不是导入的就删掉；theme.js 启动后从存储读到真的那份，不一样就换上并重写缓存。读写在 src/ui/theme.js。
 */
export const THEME_CACHE_KEY = 'smalltalk.themeCache';

// ── 导入的主题（2026-12-17，src/theme-pack.js、src/types.js「补记：主题文件（导出 / 导入）」）──
// 用户从 .juttu-theme.json 导入的主题存在 IndexedDB（theme:<id>，id 一律 u- 开头——所以上面 THEMES 里自带主题的 id 不许以 u- 开头）。
// 这里只放它们的登记信息（和 ThemeInfo 同形，多 imported: true、swatch: 预览用的几个主色），由 src/ui/theme.js 从存储读出来后登记；
// 样式文字和图不放这里（大），挂样式时 theme.js 现读。下面几个按 id 查的函数都把它们算进去。
/** @type {Array<ThemeInfo & {imported: true, swatch?: string[]}>} */
let importedThemes = [];
/** 换掉整份导入主题的登记（theme.js 读完存储后调） */
export function setImportedThemes(list) { importedThemes = Array.isArray(list) ? list.filter(t => t && typeof t.id === 'string' && t.id.startsWith('u-')) : []; }
/** 登记 / 换掉一套导入的主题（已登记的原地换，不挪到最后——切到它时 theme.js 也会重登记一次，挪了列表顺序就跟着乱） */
export function putImportedTheme(info) {
    if (!info?.id?.startsWith('u-')) return;
    const i = importedThemes.findIndex(t => t.id === info.id);
    importedThemes = i < 0 ? [...importedThemes, info] : importedThemes.map((t, j) => (j === i ? info : t));
}
export function dropImportedTheme(id) { importedThemes = importedThemes.filter(t => t.id !== id); }

// ── 正在试穿的主题（2026-12-21，src/ui/theme-tryon.js；契约 src/types.js「补记：主题试穿」）──
// 试穿 = 临时挂上一套还没存的主题看效果。它的登记信息只放在这一格里（同一时间最多一套），不进 allThemes（样式页列表里不出现），
// 但 findTheme / themeOrDefault 认得它（桌面模式、装饰图、currentTheme() 都按它算）。id 固定是 TRYON_IDS 两个之一（轮换着用，见 theme.js tryOnTheme）：
// 中间有两个连着的 -，导入时的 id 永远生成不出来（cleanIdPart 把连续的 - 并成一个、也去掉开头的 -），所以撞不上任何存着的主题。
export const TRYON_IDS = Object.freeze(['u--tryon-a', 'u--tryon-b']);
let tryOnInfo = null;
/** 换掉试穿那一格（null = 不在试穿）。只有 src/ui/theme.js 调 */
export function setTryOnInfo(info) { tryOnInfo = info && TRYON_IDS.includes(info.id) ? info : null; }

/** 样式页列出来的：自带（只有默认）+ 导入的（按登记的先后）。不含旧 id 兼容显示的那套（theme.js 画列表时当前是它才单独补上），也不含试穿中的那套 */
export const allThemes = () => [...THEMES, ...importedThemes];
/** 按 id 查登记信息：自带 / 导入的 / 正在试穿的；都没有、而 id 是目录里的旧 id → 目录那份（legacy: true，旧 id 兼容显示时用：桌面模式、装饰图照旧） */
export const findTheme = id => allThemes().find(t => t.id === id) ?? (tryOnInfo && tryOnInfo.id === id ? tryOnInfo : null) ?? legacyOf(id);
/** 是不是"旧 id 兼容显示"：id 是目录里的旧 id（它从来不会出现在 allThemes 里） */
export const isLegacyThemeId = id => !!legacyOf(id) && !allThemes().some(t => t.id === id);

/** id 在清单里（自带、已登记的导入主题、或目录里的旧 id——兼容显示）就原样返回，否则当默认 */
export const themeOrDefault = id => (findTheme(id) ? id : DEFAULT_THEME);

/** 页面上挂当前主题样式文件的那个 <link> 的 id（index.html 的内联脚本写死了同一个名字） */
export const THEME_SHEET_ID = 'theme-sheet';
const SHEET_ID_RE = /^[a-z0-9_-]{1,32}$/;
/**
 * 这套主题在包里的样式文件（相对页面的路径，约定 themes/<id>/theme.css）。2026-12-17 起只有目录里的旧 id 有（旧 id 兼容显示；
 * THEMES 里临时加的测试主题也算）；默认主题、导入的主题、不认识的、id 不合格式的 = null（不挂文件）。和 index.html 内联脚本的拼法一致（那里不查清单，只查格式）
 */
export const themeSheet = id => (id !== DEFAULT_THEME && SHEET_ID_RE.test(String(id)) && (isCatalogId(id) || THEMES.some(t => t.id === id)) ? `themes/${id}/theme.css` : null);

/**
 * 以前样式页「删除」藏起来的自带主题 id 列表（localStorage，JSON 数组）。2026-12-17 起界面不再写它（删除一律真删）；
 * 只在一次性迁移时读一次：藏起来的那几套不装（src/ui/theme-migrate.js）。键留着不清
 */
export const THEME_HIDDEN_KEY = 'smalltalk.themeHidden';

/** 清洗读出来的隐藏名单（JSON 文本或已解析的值）：不是数组 → 空；丢掉不认识的 id（默认按目录认）、'default'、非字符串、重复项。纯函数 */
export function cleanHiddenThemes(raw, themes = CATALOG) {
    let v = raw;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
    if (!Array.isArray(v)) return [];
    const out = [];
    for (const id of v) if (typeof id === 'string' && id !== DEFAULT_THEME && themes.some(t => t.id === id) && !out.includes(id)) out.push(id);
    return out;
}

/** 这个主题的桌面布局模式：'plain' | 'joined' | 'panels'；id 不在清单里 / 没写 desk = 'plain' */
export const themeDesk = id => findTheme(id)?.desk ?? 'plain';
