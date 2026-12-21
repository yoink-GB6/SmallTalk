// 可获取的主题（2026-12-17，纯数据 + 纯函数，不导入任何模块、不碰 DOM / 存储）。
//
// 用户定的：Juttu 自带的主题只有「默认」一套（src/themes.js THEMES）。下面这四套不是"自带主题"，而是随包带着的【主题文件的来源】：
//   样式、图、预览图照旧放在 themes/<id>/、themes/previews/（打包和离线缓存的白名单不变，离线也取得到），
//   用户在样式页「获取更多主题」点「添加」时（2026-12-21 起：这几套不在样式页里了，在「新增样式」窗口的「查看示例」里，放进代码框后点保存装上；老用户迁移照旧直接装），才把包里的文件打成主题数据（src/theme-pack.js packBuiltinTheme），
//   走和「导入主题」同一条写入路径存成 theme:u-<原 id>（src/ui/theme-pack-ui.js addCatalogTheme）——之后它就是一个普通的主题文件：能导出、能真的删除，删了回默认。
// 老用户（这个浏览器以前用过 Juttu）升级时一次性把四套装成主题文件（src/ui/theme-migrate.js；规则见 src/types.js「补记：只有默认是自带的」）。
// 旧 id 兼容显示：localStorage smalltalk.theme 还是这四个旧 id 之一、记录还没装上的时候（迁移前、只读标签页、迁移失败），
//   页面仍按包里的 themes/<id>/theme.css 把那套画出来（index.html 内联脚本本来就按 id 写 <link>；src/themes.js findTheme / themeSheet 认这里的 id），不掉回默认。
//
// 加一套新的"可获取的主题"：在下面 CATALOG 加一项（字段同 src/themes.js 的 ThemeInfo），新建 themes/<id>/theme.css（整个文件包在 @layer juttu-theme { } 里，
//   规则以 :root[data-theme="<id>"] 开头，!important 写在层外）和 themes/previews/<id>-light.webp / -dark.webp。id 只用小写字母、数字、_ -，不许以 u- 开头。
//   更省事的做法是直接做一个 .juttu-theme.json 主题文件给人导入（不用改代码）。

/**
 * @typedef {import('./themes.js').ThemeInfo} ThemeInfo
 */

/** @type {ReadonlyArray<ThemeInfo>} 装饰图 decoPick 的写法见 src/themes.js 的 ThemeInfo 说明；路径相对页面 */
export const CATALOG = Object.freeze([
    // 象牙白 + 纯白 + 近黑，一点琥珀金；方正、切角、只留底线；也跟随系统深浅（深色是黑漆底）。素材在 themes/princesse/
    // 深色版右侧面板里的装饰图（鸡尾酒）：每次打开随机一张（浅色版是固定的山茶花，写在样式里，不在这里）。
    { id: 'princesse', name: 'Princesse', decoPick: { images: [
        { src: 'themes/princesse/cocktail-1.png', fit: 'corner' },   // 马天尼杯 + 冲剂袋：贴左下角
        { src: 'themes/princesse/cocktail-2.png', fit: 'width' },    // 带纵深的一整幅场景（酒单卡片、桌面、两只杯子）：宽度铺满、贴底
    ] } },
    // 胶卷 / 印样：浅色是看片台（乳白底 + 胶卷盒的暖黄），深色是暗房（近黑底 + 安全灯的暗红）。设想见 docs/theme-film-plan.md
    // decoPick：动植物"印样"。仙人掌、拉弓的鸟是简笔线描（SVG）；狐狸、海獭、沙漠猫是用户抠好的铅笔素描，处理成只有 alpha 有信息的 PNG（当 mask，颜色跟主题走）。
    // mode：用户 2026-11-30 定的——铅笔素描在浅色下好看、深色下像底片，所以三张素描只在白天抽；两张线描留给夜晚。
    { id: 'mivida', name: 'mi vida', desk: 'joined', decoPick: { images: [
        { src: 'themes/mivida/cactus.svg', fit: 'width', mode: 'dark' },       // 沙漠：大小几株仙人掌 + 远山的天际线
        { src: 'themes/mivida/fox-bird.png', fit: 'corner', mode: 'light' },    // 洞口探头的白狐狸，头顶站着一只小圆鸟（素描）
        { src: 'themes/mivida/otter-cone.png', fit: 'corner', mode: 'light', pos: 'right' },  // 举着双手、头上扣着交通锥的海獭（素描）：构图朝右上，贴右下角
        { src: 'themes/mivida/sandcat.png', fit: 'corner', mode: 'light' },     // 趴着的沙漠猫（素描）
        { src: 'themes/mivida/birds.svg', fit: 'corner', mode: 'dark' },       // 两只鸟拉弓
    ] } },
    // 雪山 / 夜空 / 一点墨西哥的热色。设想见 docs/theme-altitude-plan.md；素材在 themes/senorita/（做法见那个样式文件第一节末尾）
    { id: 'senorita', name: 'señorita' },
    // 骇客 + 游戏宅：复古游戏机、像素、故障、霓虹、口香糖泡泡。只用通用的视觉语言，不出现任何具体游戏 / 角色的名字、形象、标志。
    // decoPick：右侧面板左下角的像素小物件（只有 alpha 有信息的 SVG）+ 戴紫墨镜的手绘小猫（raw：自带颜色、按原图显示；深色用把线条亮度抬高的版本）。
    { id: 'bubblegum', name: 'bubble gum', desk: 'panels', decoPick: { images: [
        { src: 'themes/bubblegum/bubble.svg', fit: 'corner' },
        { src: 'themes/bubblegum/gamepad.svg', fit: 'corner' },
        { src: 'themes/bubblegum/cat.png', fit: 'corner', mode: 'light', raw: true },
        { src: 'themes/bubblegum/cat-dark.png', fit: 'corner', mode: 'dark', raw: true },
        { src: 'themes/bubblegum/handheld.svg', fit: 'corner' },
    ] } },
].map(t => Object.freeze(t)));

/** 这个 id 是不是目录里的一套（也就是"旧 id"：2026-12-17 以前它们是自带主题，smalltalk.theme 里可能存着） */
export const isCatalogId = id => typeof id === 'string' && CATALOG.some(t => t.id === id);
export const catalogEntry = id => CATALOG.find(t => t.id === id) ?? null;
/** 包里这套的样式文件（相对页面）；不是目录里的 = null */
export const catalogSheet = id => (isCatalogId(id) ? `themes/${id}/theme.css` : null);
/** 包里这套的预览图（相对页面） */
export const catalogPreview = id => (isCatalogId(id) ? { light: `themes/previews/${id}-light.webp`, dark: `themes/previews/${id}-dark.webp` } : null);
/** 装成主题文件后的 id（u- + 原 id；和"自带主题导出再导入"得到的 id 一样） */
export const installedIdOf = id => 'u-' + id;

// ───────────── 一次性迁移的判断（纯函数；做的事在 src/ui/theme-migrate.js） ─────────────

/** localStorage：迁过了（或者判定不用迁）= '1'。记下之后不再迁，所以用户删掉某套不会被装回来 */
export const MIGRATED_KEY = 'smalltalk.themeMigrated';

/**
 * 认"这个浏览器以前用过 Juttu"的几个 localStorage 键：只要有一个在就算老用户。
 *   smalltalk.theme       选过非默认主题（最要紧的那批人：不迁就看不到自己的主题了）；
 *   smalltalk.themeHidden 在样式页删过（藏过）主题；
 *   smalltalk.guideCardPlaced 说明书卡自动放过——2026-12-09 起每个打开过 Juttu 的浏览器启动末尾都会写（只读标签页、恢复中除外，下次照样写）；
 *   smalltalk.deskLayout / smalltalk.backupState / smalltalk.firstRunGuideOff 别的老键，兜一下更早的用户。
 * 为什么只看 localStorage、不看 IndexedDB 里有没有数据：判断要在启动最早、【任何启动代码写东西之前】同步做完
 *   （新版本第一次打开时，启动末尾会放说明书卡、写 guideCardPlaced——等异步读完 IndexedDB 再判断，就分不清是老用户还是刚才自己写的）。
 *   所以由 src/ui/theme.js 在模块求值时调（那时 app.js 的启动代码一行都还没跑）。
 */
export const OLD_BROWSER_KEYS = Object.freeze(['smalltalk.theme', 'smalltalk.themeHidden', 'smalltalk.guideCardPlaced',
    'smalltalk.deskLayout', 'smalltalk.backupState', 'smalltalk.firstRunGuideOff']);

/** @param {(key: string) => (string|null)} getItem  localStorage.getItem */
export function isOldBrowser(getItem) {
    return OLD_BROWSER_KEYS.some(k => { try { return getItem(k) != null; } catch { return false; } });
}

/**
 * 这次迁移要做什么（纯函数）。
 * @param {{stored: string|null, hidden: string[], existing: Iterable<string>}} o
 *   stored：localStorage smalltalk.theme；hidden：清洗过的 smalltalk.themeHidden；existing：存储里已有的主题 id（u-…）
 * @returns {{install: string[], current: string|null}}
 *   install：要装的目录 id（藏起来的不装、u-<id> 已经有了的不装——不覆盖；当前在用的那套即使在名单里也装，不然它就没了）；
 *   current：smalltalk.theme 是旧 id 时 = 它（装好后改成 u-<它>），否则 null
 */
export function planThemeMigration({ stored, hidden, existing }) {
    const have = new Set(existing);
    const current = isCatalogId(stored) ? stored : null;
    const install = CATALOG.map(t => t.id).filter(id => (id === current || !hidden.includes(id)) && !have.has(installedIdOf(id)));
    return { install, current };
}

/**
 * 装完之后：要不要改 smalltalk.theme、要不要记"迁过了"（纯函数）。
 * @param {{plan: {install: string[], current: string|null}, ok: Iterable<string>, existing: Iterable<string>}} o  ok：这次装成功的目录 id；existing：装之前就有的 u- id
 * @returns {{switchTo: string|null, done: boolean}}
 *   switchTo：当前用的是旧 id、而且它的 u- 记录在了（这次装成了，或本来就有）→ 'u-<id>'；否则 null（不改 smalltalk.theme，下次启动再试）。
 *   done：要装的全装成了 →（还要调用方确认 switchTo 真的切过去了）可以记标记；有一套没装成 = false，下次启动再试（装成了的那几套下次跳过）。
 */
export function migrationOutcome({ plan, ok, existing }) {
    const okSet = new Set(ok), have = new Set(existing);
    const switchTo = plan.current && (okSet.has(plan.current) || have.has(installedIdOf(plan.current))) ? installedIdOf(plan.current) : null;
    const done = plan.install.every(id => okSet.has(id)) && (!plan.current || !!switchTo);
    return { switchTo, done };
}
