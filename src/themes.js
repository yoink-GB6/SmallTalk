// 主题清单（纯数据，没有逻辑，也不导入任何模块）。
//
// 一套主题 = 这里的一项登记 + 一个样式文件 themes/<id>/theme.css + 同目录里它用到的图（2026-12-16 起；以前样式夹在 style.css / phone.css 中间）。
//   样式文件里每条规则都以 `:root[data-theme="<id>"]` 开头（覆盖「主题接口」变量和颜色 / 圆角 / 阴影 / 字体等公共变量，加上这套自己的造型规则；
//   深色写在 prefers-color-scheme 媒体查询里），url() 相对样式文件写。只有当前主题的那个文件在页面上（<link id="theme-sheet">，排在 style.css、phone.css 之后）。
// 'default' 是「现在的样子」：<html> 上不设 data-theme、不挂样式文件，直接用 style.css / phone.css 里 :root 的值，浅色 / 深色跟随系统。
//
// 加一个新主题要改两处（别的地方都不用动）：
//   1. 这里加一项 { id, name }（桌面要连包 / 全息面板的再写 desk 字段、角落要装饰图的写 decoPick，见下面 ThemeInfo）；id 只用小写字母、数字、_ -，不许以 u- 开头（那是导入的主题用的）；
//   2. 新建 themes/<id>/theme.css（照现有四套的样子写，图放同一个目录；themes/ 整个目录已在打包和离线缓存的白名单里）。
//
// 选了哪个存在 localStorage['smalltalk.theme']（「这台设备的界面偏好」，不进 IndexedDB、不进整体备份，登记见 data-inventory.js 末尾）。
// 页面一打开就是对的主题靠 index.html <head> 里的两小段内联脚本：样式表之前设 data-theme；phone.css 之后写出当前主题的 <link id="theme-sheet">（阻塞首次绘制，不闪）。
// 那两段脚本不导入本模块、不校验 id，所以：值不在这个清单里时，后面 src/ui/theme.js 初始化时会把它当默认、去掉 data-theme、摘掉那个 link。
// 运行中换主题、谁挂 / 换 / 摘样式文件：src/ui/theme.js applyTheme（先加载好新文件再换 data-theme）。契约见 src/types.js「补记：主题文件」。

/**
 * @typedef {{src: string, fit: 'corner' | 'width', mode?: 'light' | 'dark', pos?: 'left' | 'right', raw?: boolean}} DecoImage
 * @typedef {{id: string, name: string, desk?: 'plain' | 'joined' | 'panels', decoPick?: {images: DecoImage[]}}} ThemeInfo
 * 样式文件不写在这里：按约定是 themes/<id>/theme.css（下面的 themeSheet(id)；默认主题没有）。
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

/** @type {ThemeInfo[]} 第一项必须是默认主题 */
export const THEMES = [
    { id: 'default', name: '默认（跟随系统）' },
    // 象牙白 + 纯白 + 近黑，一点琥珀金；方正、切角、只留底线；也跟随系统深浅（深色是黑漆底）。素材在 themes/princesse/
    // 深色版右侧面板里的装饰图（鸡尾酒）：每次打开随机一张（浅色版是固定的山茶花，不在这里）。
    // 换图 / 加图：把文件放进 themes/princesse/，命名 cocktail-N.png（纯黑 + 透明底，也可以 .svg），再在下面这个数组里增删一项并选好摆法。
    { id: 'princesse', name: 'Princesse', decoPick: { images: [
        { src: 'themes/princesse/cocktail-1.png', fit: 'corner' },   // 马天尼杯 + 冲剂袋：贴左下角
        { src: 'themes/princesse/cocktail-2.png', fit: 'width' },    // 带纵深的一整幅场景（酒单卡片、桌面、两只杯子）：宽度铺满、贴底
    ] } },
    // 胶卷 / 印样：浅色是看片台（乳白底 + 胶卷盒的暖黄），深色是暗房（近黑底 + 安全灯的暗红）。设想见 docs/theme-film-plan.md
    // decoPick：动植物"印样"（每次打开随机一张）。第七轮（2026-11-30）起像 Princesse 的花那样直接摆在右侧面板（窄屏是抽屉）的角落，
    //   手机锁屏 / 桌面去掉了原来那条胶片片条，印样同样淡淡地贴在壁纸的下角（同一个 pos）。现在五张：
    //   仙人掌、拉弓的鸟是重新画的简笔线描（SVG）；狐狸、海獭、沙漠猫是用户自己抠好的铅笔素描（2026-11-30 第四轮），
    //   处理成"只有 alpha 有信息"的 PNG：亮的地方透明、越暗越不透明（直接换算 + 拉一点色阶），所以浅色的毛、底色都透掉，
    //   只剩笔触和暗部，像压印；颜色由主题给（浅色片边墨色、深色安全灯红）。原图和处理脚本不进仓库。
    // 加图：把文件放进 themes/mivida/（黑色线条 / 色块 + 透明底的 SVG，或只有 alpha 的 PNG，当 mask 用、颜色跟主题走；几 KB 到四十 KB），再在下面 images 里加一项：
    //   { src: 'themes/mivida/xxx.svg', fit: 'corner', pos: 'right' }
    //   corner = 角落里完整露出的一小幅（适合单只动物 / 一枝植物），pos 选左下（默认）或右下；width = 宽度铺满面板底边的一条横幅（适合宽的全景图）。
    //   样子在 themes/mivida/theme.css 的「印样」（几何变量；corner 的画法是 style.css「主题」段开头的共用规则）和同一文件「手机」一节的「壁纸」。
    { id: 'mivida', name: 'mi vida', desk: 'joined', decoPick: { images: [
        // mode：用户 2026-11-30 定的——铅笔素描 PNG 在浅色下好看、深色下像底片，所以三张素描只在白天抽；两张线描留给夜晚。
        { src: 'themes/mivida/cactus.svg', fit: 'width', mode: 'dark' },       // 沙漠：大小几株仙人掌 + 远山的天际线 + 一点像光的云
        { src: 'themes/mivida/fox-bird.png', fit: 'corner', mode: 'light' },    // 洞口探头的白狐狸，头顶站着一只小圆鸟（素描）；左边的草窝被裁在图边，贴左边最顺
        // 海獭放右下：两只举起的手和交通锥都偏向画面右上，贴右边时人物朝着面板里面；也免得三张都挤在左下
        { src: 'themes/mivida/otter-cone.png', fit: 'corner', mode: 'light', pos: 'right' },  // 水里举着双手的海獭，头上扣着交通锥（素描）
        { src: 'themes/mivida/sandcat.png', fit: 'corner', mode: 'light' },     // 趴着的沙漠猫 + 身下一点影子和几道沙纹（素描）
        { src: 'themes/mivida/birds.svg', fit: 'corner', mode: 'dark' },       // 两只鸟拉弓（一只拉弦，一只长脖子弯成弓、叼着第三只当箭）
    ] } },
    // 雪山 / 夜空 / 一点墨西哥的热色：深色是夜空蓝黑 + 雪白的字，浅色是白里带蓝的雪原，玫红为主、万寿菊橙为辅。设想见 docs/theme-altitude-plan.md
    // 素材在 themes/senorita/：雪山（用户的照片描成色块再清理；第十二轮起是上好色、带纹理的整张图，面板浅色 / 手机浅色 / 深色三份）和白天的大星体；做法见 themes/senorita/theme.css 第一节末尾
    { id: 'senorita', name: 'señorita' },
    // 骇客 + 游戏宅：复古游戏机、像素、故障、霓虹、口香糖泡泡。深色是近黑的深紫蓝底 + 霓虹紫（主）/ 电光蓝 / 泡泡糖粉，浅色是白天的游戏机外壳（淡灰紫）。
    // 只用通用的视觉语言，不出现任何具体游戏 / 角色的名字、形象、标志。手机锁屏 / 桌面是网格地平线（themes/bubblegum/grid.svg + CSS）。
    // decoPick：右侧面板左下角的像素小物件（每次打开随机一个），themes/bubblegum/ 下用方块拼的 SVG（只有 alpha 有信息，当 mask 用，颜色跟主题走）。
    // 加图：画成同样的像素 SVG 放进 themes/bubblegum/，在下面加一项 { src, fit: 'corner' }（只用 corner：贴面板左下角，尺寸见 themes/bubblegum/theme.css 的 --deco-*）。
    { id: 'bubblegum', name: 'bubble gum', desk: 'panels', decoPick: { images: [
        { src: 'themes/bubblegum/bubble.svg', fit: 'corner' },     // 吹大的口香糖泡泡 + 亮斑 + 几颗碎泡和闪光
        { src: 'themes/bubblegum/gamepad.svg', fit: 'corner' },    // 游戏手柄：十字键、两个圆钮、选择 / 开始
        // 戴紫墨镜、拿着几块全息面板的手绘小猫（用户给的图，2026-11-30 第七轮换掉原来的像素小猫）：自带颜色，raw = 按原图显示、不当 mask；
        // 浅色用去了底的原色版，深色用把线条亮度抬高的版本（原图的深蓝线在近黑底上看不清）。处理脚本和原图不进仓库。
        { src: 'themes/bubblegum/cat.png', fit: 'corner', mode: 'light', raw: true },
        { src: 'themes/bubblegum/cat-dark.png', fit: 'corner', mode: 'dark', raw: true },
        { src: 'themes/bubblegum/handheld.svg', fit: 'corner' },   // 竖的老式掌机，屏幕里一颗像素心
    ] } },
];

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
/** 登记 / 换掉一套导入的主题 */
export function putImportedTheme(info) { if (info?.id?.startsWith('u-')) importedThemes = [...importedThemes.filter(t => t.id !== info.id), info]; }
export function dropImportedTheme(id) { importedThemes = importedThemes.filter(t => t.id !== id); }
/** 自带 + 导入的（自带在前，导入的按登记的先后） */
export const allThemes = () => [...THEMES, ...importedThemes];
export const findTheme = id => allThemes().find(t => t.id === id);

/** id 在清单里（自带或已登记的导入主题）就原样返回，否则当默认 */
export const themeOrDefault = id => (allThemes().some(t => t.id === id) ? id : DEFAULT_THEME);

/** 页面上挂当前主题样式文件的那个 <link> 的 id（index.html 的内联脚本写死了同一个名字） */
export const THEME_SHEET_ID = 'theme-sheet';
const SHEET_ID_RE = /^[a-z0-9_-]{1,32}$/;
/**
 * 这套主题的样式文件（相对页面的路径，约定 themes/<id>/theme.css）。默认主题、不在清单里的、id 不合格式的 = null（不挂文件）。
 * 和 index.html 内联脚本的拼法一致（那里不查清单，只查格式）
 */
export const themeSheet = id => (id !== DEFAULT_THEME && SHEET_ID_RE.test(String(id)) && THEMES.some(t => t.id === id) ? `themes/${id}/theme.css` : null);

/** 样式页「删除」藏起来的自带主题 id 列表放在 localStorage 这个键里（JSON 数组；空 = 不存这个键） */
export const THEME_HIDDEN_KEY = 'smalltalk.themeHidden';

/** 清洗读出来的隐藏名单（JSON 文本或已解析的值）：不是数组 → 空；丢掉不认识的 id、'default'、非字符串、重复项。纯函数 */
export function cleanHiddenThemes(raw, themes = THEMES) {
    let v = raw;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
    if (!Array.isArray(v)) return [];
    const out = [];
    for (const id of v) if (typeof id === 'string' && id !== DEFAULT_THEME && themes.some(t => t.id === id) && !out.includes(id)) out.push(id);
    return out;
}

/** 这个主题的桌面布局模式：'plain' | 'joined' | 'panels'；id 不在清单里 / 没写 desk = 'plain' */
export const themeDesk = id => findTheme(id)?.desk ?? 'plain';
