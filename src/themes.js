// 主题清单（纯数据，没有逻辑，也不导入任何模块）。
//
// 一套主题 = style.css 里一段 `:root[data-theme="<id>"] { …覆盖那一批「风格」变量… }`（还可以带自己的深色覆盖）；
// 所有主题共用的只有布局和位置，颜色、圆角、边框、阴影、字体、背景图都是各主题自己的。
// 'default' 是「现在的样子」：<html> 上不设 data-theme，直接用 :root 里的值，浅色 / 深色跟随系统。
//
// 加一个新主题要改三处（别的地方都不用动）：
//   1. 这里加一项 { id, name }；
//   2. style.css 里 :root 之后的「主题」位置加 `:root[data-theme="<id>"] { … }`（骨架示例在那里）；
//   3. 如果主题需要图片 / 字体文件，放进项目并让 scripts/pack-common.mjs 的打包白名单带上它。
//
// 选了哪个存在 localStorage['smalltalk.theme']（「这台设备的界面偏好」，不进 IndexedDB、不进整体备份，登记见 data-inventory.js 末尾）。
// 页面一打开就是对的主题靠 index.html <head> 里的一小段内联脚本（样式表之前设 data-theme，免得闪一下）；
// 那段脚本不导入本模块、不校验 id，所以：值不在这个清单里时，后面 src/ui/theme.js 初始化时会把它当默认并把 data-theme 去掉。

/**
 * @typedef {{src: string, fit: 'corner' | 'width', mode?: 'light' | 'dark', pos?: 'left' | 'right', raw?: boolean}} DecoImage
 * @typedef {{id: string, name: string, decoPick?: {cssVar: string, fitAttr: string, posAttr?: string, rawAttr?: string, images: DecoImage[]}}} ThemeInfo
 * decoPick（可选）：每次打开页面从 images 里随机挑一张，由 src/ui/theme.js 的 initTheme 做；同一次打开期间不换，刷新才重抽。
 *   挑中的那张：路径设成 <html> 上的 CSS 变量 cssVar（值是 `url("…")`），摆法设成 <html> 上的属性 fitAttr（值是 fit）。
 *   样式表里用 `var(<cssVar>, url(兜底图))` 取图、用 `[<fitAttr>="width"]` 之类的选择器换摆法，所以没有 JS / 清单为空时也有图。
 *   fit：'corner' = 贴着面板一角、完整露出的一小幅；'width' = 宽度铺满面板、贴着底边、上面留白的一整幅淡背景（太高时顶部被裁到页签栏下沿）。每种摆法的尺寸 / 位置在 style.css 里。
 *     （mi vida 也是这个意思，第七轮起印样同样摆在面板角落，见下面清单里它那一项的注释。）
 *   mode（可选）：'light' / 'dark' = 这张只在白天 / 夜晚的模式下参与抽签；不写 = 两种都可以（Princesse 就没写，行为不变）。
 *     切换深浅（跟随系统的变化）时 theme.js 会按新模式重抽；当前模式下没有可用的图 = 和清单为空一样，什么都不设。
 *   pos（可选，只对 corner 有意义）：'right' = 这张贴右下角（构图朝左、或右边留白多的图放右边更顺）；不写 / 'left' = 默认的左下角。
 *     只有 decoPick 里写了 posAttr 的主题才用它：抽中的那张写了 pos 就把 <html> 上的 posAttr 属性设成它，没写就去掉这个属性（= 左下角）；
 *     没写 posAttr 的主题（Princesse、bubble gum）完全不受影响。2026-11-30 第七轮给 mi vida 加的（印样从手机片条搬到面板角落）。
 *   raw（可选）：true = 这张图自带颜色，按原图显示（样式表用 background-image 画），不当 mask 上单色。
 *     只有 decoPick 里写了 rawAttr 的主题才用它：抽中的那张 raw 为 true 就把 <html> 上的 rawAttr 属性设成 "1"，否则去掉；
 *     样式表用 `[<rawAttr>]` 选中后换画法。没写 rawAttr 的主题不受影响。2026-11-30 第七轮给 bubble gum 的手绘小猫加的。
 *   清单为空时什么都不设（不设变量、不设属性），样式表里引用它的规则要写成「没有这个属性就不显示」，免得出现空的 url()。
 *   路径相对页面（index.html 所在目录）写，网页版挂在子路径下也能用；
 *   只许字母、数字、_ - . / 组成的相对路径（theme.js 会再校验一遍），文件要放在 themes/ 下才会被打包、进离线缓存。
 */

/** @type {ThemeInfo[]} 第一项必须是默认主题 */
export const THEMES = [
    { id: 'default', name: '默认（跟随系统）' },
    // 象牙白 + 纯白 + 近黑，一点琥珀金；方正、切角、只留底线；也跟随系统深浅（深色是黑漆底）。素材在 themes/princesse/
    // 深色版右侧面板里的装饰图（鸡尾酒）：每次打开随机一张（浅色版是固定的山茶花，不在这里）。
    // 换图 / 加图：把文件放进 themes/princesse/，命名 cocktail-N.png（纯黑 + 透明底，也可以 .svg），再在下面这个数组里增删一项并选好摆法。
    { id: 'princesse', name: 'Princesse', decoPick: { cssVar: '--pr-deco-pick', fitAttr: 'data-pr-deco-fit', images: [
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
    //   样子在 style.css 的 mi vida 段「印样」和 phone.css 的 mi vida 段「壁纸」。
    { id: 'mivida', name: 'mi vida', decoPick: { cssVar: '--mv-print-pick', fitAttr: 'data-mv-print-fit', posAttr: 'data-mv-print-pos', images: [
        // mode：用户 2026-11-30 定的——铅笔素描 PNG 在浅色下好看、深色下像底片，所以三张素描只在白天抽；两张线描留给夜晚。
        { src: 'themes/mivida/cactus.svg', fit: 'width', mode: 'dark' },       // 沙漠：大小几株仙人掌 + 远山的天际线 + 一点像光的云
        { src: 'themes/mivida/fox-bird.png', fit: 'corner', mode: 'light' },    // 洞口探头的白狐狸，头顶站着一只小圆鸟（素描）；左边的草窝被裁在图边，贴左边最顺
        // 海獭放右下：两只举起的手和交通锥都偏向画面右上，贴右边时人物朝着面板里面；也免得三张都挤在左下
        { src: 'themes/mivida/otter-cone.png', fit: 'corner', mode: 'light', pos: 'right' },  // 水里举着双手的海獭，头上扣着交通锥（素描）
        { src: 'themes/mivida/sandcat.png', fit: 'corner', mode: 'light' },     // 趴着的沙漠猫 + 身下一点影子和几道沙纹（素描）
        { src: 'themes/mivida/birds.svg', fit: 'corner', mode: 'dark' },       // 两只鸟拉弓（一只拉弦，一只长脖子弯成弓、叼着第三只当箭）
    ] } },
    // 雪山 / 夜空 / 一点墨西哥的热色：深色是夜空蓝黑 + 雪白的字，浅色是白里带蓝的雪原，玫红为主、万寿菊橙为辅。设想见 docs/theme-altitude-plan.md
    // 素材在 themes/senorita/：雪山（用户的照片描成色块再清理；第十二轮起是上好色、带纹理的整张图，面板浅色 / 手机浅色 / 深色三份）和白天的大星体；做法见 style.css 里 señorita 段末尾
    { id: 'senorita', name: 'señorita' },
    // 骇客 + 游戏宅：复古游戏机、像素、故障、霓虹、口香糖泡泡。深色是近黑的深紫蓝底 + 霓虹紫（主）/ 电光蓝 / 泡泡糖粉，浅色是白天的游戏机外壳（淡灰紫）。
    // 只用通用的视觉语言，不出现任何具体游戏 / 角色的名字、形象、标志。手机锁屏 / 桌面是网格地平线（themes/bubblegum/grid.svg + CSS）。
    // decoPick：右侧面板左下角的像素小物件（每次打开随机一个），themes/bubblegum/ 下用方块拼的 SVG（只有 alpha 有信息，当 mask 用，颜色跟主题走）。
    // 加图：画成同样的像素 SVG 放进 themes/bubblegum/，在下面加一项 { src, fit: 'corner' }（只用 corner：贴面板左下角，尺寸见 style.css 的 --gum-deco-*）。
    { id: 'bubblegum', name: 'bubble gum', decoPick: { cssVar: '--gum-deco-pick', fitAttr: 'data-gum-deco-fit', rawAttr: 'data-gum-deco-raw', images: [
        { src: 'themes/bubblegum/bubble.svg', fit: 'corner' },     // 吹大的口香糖泡泡 + 亮斑 + 几颗碎泡和闪光
        { src: 'themes/bubblegum/gamepad.svg', fit: 'corner' },    // 游戏手柄：十字键、两个圆钮、选择 / 开始
        // 戴紫墨镜、拿着几块全息面板的手绘小猫（用户给的图，2026-11-30 第七轮换掉原来的像素小猫）：自带颜色，raw = 按原图显示、不当 mask；
        // 浅色用去了底的原色版，深色用把线条亮度抬高的版本（原图的深蓝线在近黑底上看不清）。处理脚本和原图不进仓库。
        { src: 'themes/bubblegum/cat.png', fit: 'corner', mode: 'light', raw: true },
        { src: 'themes/bubblegum/cat-dark.png', fit: 'corner', mode: 'dark', raw: true },
        { src: 'themes/bubblegum/handheld.svg', fit: 'corner' },   // 竖的老式掌机，屏幕里一颗像素心
    ] } },
];

export const DEFAULT_THEME = 'default';
export const THEME_STORAGE_KEY = 'smalltalk.theme';

/** id 在清单里就原样返回，否则当默认 */
export const themeOrDefault = id => (THEMES.some(t => t.id === id) ? id : DEFAULT_THEME);
