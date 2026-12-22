// 桌宠的动作表（2026-12-21，第一版）：各动作用哪几帧、每帧停多久、冒什么小气泡；自己待着时下一小段做什么。
// 引擎（pet.js）只管「按表播放、接指针事件、摆位置」，想调手感 / 换节奏只改这个文件。
//
// 【为什么帧名都是"约定名"而不是写死某张图】自带的狐狸画稿之后会整套换掉，别的素材包也可能只画了几帧：
//   引擎取帧时缺了就退回 idle（src/pet-pack.js petFrame），这里挑"可选的小动作"（摆尾、抖耳、眨眼）时先问包里有没有那一帧，
//   没有就不做——不然它会在 idle 上白白停一段，看着像卡住了。
//
// 全部是本地动画：不发任何请求、不读写存储（位置除外，见 pet.js）。

/** 各种时长（毫秒）。调手感只改这张表 */
export const PET_MS = {
    breath: 1600,          // 自己待着：idle 和 breath 两帧各停这么久，来回交替 = 呼吸
    blinkMin: 3000,        // 隔 3–6 秒眨一次眼
    blinkMax: 6000,
    blink: 150,            // 闭眼那一帧停多久
    // 2026-12-22 用户嫌"基本一直趴在一个地方"：自己待着时的节奏整体调密（小动作、走、坐、晃腿、扒墙 / 挂顶爬）；入睡和吃不变
    fidgetMin: 5000,       // 隔 5–10 秒做一个小动作（摆尾 / 抖耳）。原 8–16 秒
    fidgetMax: 10000,
    tail: 200,             // 摆尾每帧
    ear: 320,              // 抖耳
    fidget: 350,           // 第七步：约定帧 fidget（小动作）每帧停多久。2026-12-22 由 700 改成 350：摇尾巴（左右两格交替）700 太慢
    sleepAfter: 120000,    // 2 分钟没人碰就睡
    sleepAfterNight: 30000,// 夜里（本地时间 23 点到早上 6 点）30 秒就睡
    nightFrom: 23,
    nightTo: 6,
    sleepFrame: 1000,      // 睡着时 sleep1 / sleep2 交替（一起一伏）
    startled: 600,         // 点一下：吓一跳
    angry: 2000,           // 连点：生气
    happy: 1500,           // 摸：开心
    drop: 380,             // 拎起来松手：落地弹一下（CSS 动画的时长也照这个写）
    tapWindow: 2000,       // 2 秒内
    angryTaps: 4,          // 连点 ≥ 4 次算生气
    dragSlop: 6,           // 按下后移动超过这么多像素算「拎起来」
    rubDist: 160,          // 鼠标不按键在它身上来回移动累计这么多像素算「摸」
    rubGap: 600,           // 两次移动隔太久（毫秒）就重新累计
    rubAfterDrop: 600,     // 拎起来松手后这么久之内鼠标在它身上动不算"蹭"（下落 / 落地时别被蹭成开心）
    bubble: 1300,          // 一次性小气泡停多久
    loveHearts: 1800,      // 说表白（love）语录时头顶那几颗 ♥ 飘多久（一次性；2026-12-21）
    // ── 趴在"沿"上（第二步；沿的种类表在 pet-ledges.js）──
    snapReach: 20,         // 松手时脚底离一条沿的上方 / 下方不超过这么多像素 = 落上去（距离，不是毫秒；放这里是为了调手感只改一张表）。第七步随身体缩到 2/3（原 28）
    // 往下掉 / 被扔出去（2026-12-22 晚，用户嫌抛物线手感不如 Shimeji-ee）：照搬 Shimeji-ee 的 Fall 动作参数（它的配置 RegistanceX / RegistanceY / Gravity），
    //   每 physTick 一拍：vx -= vx × physDragX；vy = vy − vy × physDragY + physGravity（像素 / 拍）。终端下落速度 = 2 / 0.1 = 20 像素 / 拍 = 500px/s。
    //   下落和被扔共用这一个积分器（pet.js physBody）：下落 = 初速度 0；松手 = 松手前 physSample 毫秒内手的平均速度（换成像素 / 拍），没有门槛、上限 physMaxV。
    //   重力和速度上限按桌宠的大小倍数放大（pet.js px）。原来的 fallAccel / fallMaxSpeed / throwMin / throwMax / throwGravity / throwSample 删了。
    physTick: 40,          // 一拍多少毫秒（Shimeji 的 40ms）
    physDragX: 0.05,       // 每拍水平速度减掉的比例（RegistanceX）
    physDragY: 0.1,        // 每拍竖直速度减掉的比例（RegistanceY）
    physGravity: 2,        // 每拍竖直速度加多少（像素 / 拍²，Gravity）
    physMaxV: 28,          // 飞行速度的上限（像素 / 拍 ≈ 700px/s，用户：甩得猛时"嗖"一下就到边上了）：松手初速度超过的按方向等比压回来，飞行中任何时刻的合成速度也不超过它
                           //   代价：往上扔最多升约 110px（按 Shimeji 的阻力），离顶边远时扔不上去挂顶
    physSample: 100,       // 算松手初速度时看松手前多少毫秒（这段里相邻样本各算一个速度、取最大的；2026-12-22 晚 50 → 100：短促的甩动也算得出速度）
    physMinDt: 8,          // 相邻两个指针样本的时间差至少按这么多毫秒算（两下挨得太近时速度不至于离谱）
    physSnapV: 3,          // 松手时手的速度（像素 / 拍）低于这个才先看"脚下有沿就站上去 / 贴着墙就扒住"；手在动就直接飞出去
    physThrownVx: 2,       // 出手速度（水平或竖直任一）超过这个（像素 / 拍）这次飞行画 thrown（被扔出去），不然画 fall
    fallFrame: 160,        // fall 有好几帧时，掉的途中每帧停多久（只有一帧就定住）
    fallSafetyMs: 20000,   // 保险：掉了这么久还没到就直接摆到目标上（正常远到不了）
    land: 420,             // 掉到底：吓一跳的那一帧 + 落地弹一下
    // ── 扒墙（第六步；墙的种类表在 pet-ledges.js WALLS）：包里要有 creep 或 climb 才有这个行为（PET_CRAWL_ART） ──
    wallReach: 12,         // 松手时桌宠的左边 / 右边离一面墙不超过这么多像素（且脚下 snapReach 以内没有沿）= 扒上去（距离）。
                           //   第七步（原 24）：身体缩小后，正对着一个图标松手时身体两边离隔壁图标的侧面只有 15px 左右，再大就会误扒到隔壁上
    // 2026-12-22 晚（用户：扒上去之后看着像一直不动）：刚扒上墙 / 挂上顶 climbFirstMin–Max 毫秒内就爬第一段，之后每段之间停 climbMin–Max；
    //   每段更长、更快，换帧更快。挂在顶边沿着爬用同一组数。方向照旧随机（用户说往上往下都行）
    climbFirstMin: 300,    // 刚扒上去多久开始第一段（毫秒）
    climbFirstMax: 800,
    climbMin: 1000,        // 之后每段之间停 1–2.5 秒（原 2–5 秒）
    climbMax: 2500,
    climbChance: 0.85,     // 到点了真爬的机会（原 0.5）
    climbFrame: 180,       // 爬的每一步（换一帧、挪一小段）停多久（原 260）
    climbSpeed: 25,        // 每秒爬多少像素（原 10）
    climbDistMin: 40,      // 一次爬多远（像素，原 11–40）；到墙的上下端会掉头（图标侧面爬到顶 = 翻上去站着；往下爬到沿 / 地面 = 落地）
    climbDistMax: 120,
    clingMin: 20000,       // 扒够 20–60 秒（随机）就松手往下掉
    clingMax: 60000,
    // ── 走路（第三步）：只在站在某条沿上、自己待着时；包里要有 walk1（walk2、walk3… 有就轮着放）──
    walkMin: 4000,         // 自己待着时隔 4–10 秒有机会走一段（原 12–30 秒）
    walkMax: 10000,
    walkChance: 0.8,       // 到点了真走的机会（剩下的这一轮就不走，等下一轮）。原 0.6
    walkFrame: 180,        // 走路每一步（换一帧、挪一小段）停多久
    walkSpeed: 20,         // 每秒走多少像素（距离 / 时间，放这里是为了调手感只改一张表）。第七步这一组随身体缩到 2/3（原 30 / 24 / 96）
    walkDistMin: 16,       // 一次走多远（像素）；走到沿的尽头会转身接着走完
    walkDistMax: 64,
    // ── 啃（gnaw，2026-12-22 晚和「吃」分开）：把脚下的桌面图标 / 聊天气泡"啃掉"（纯假象，见 pet.js 啃那一节）。"没人碰满 1 分钟就啃"那条删了（eatAfter / eatJitter 没了），时机改成：
    //   被用户放上去的（松手落到 / 扔到能啃的东西上）→ 落稳后 userBiteMin–Max 就啃，这几秒不走开；
    //   自己过去的（走 / 跳 / 爬上去）→ 有 selfBiteChance 的机会决定啃，原地等 selfBiteMin–Max 再啃（等的时候不走不跳，小动作、说话照常；被碰 / 拎走 / 脚下换了就作罢）；
    //   同一个东西长回来之后冷却 gnawCooldown，冷却内不啃。测试开关 smalltalk_test_pet_gnaw：自己过去的一律决定啃、只等 1 秒，放上去的只等 0.3 秒
    userBiteMin: 2000,
    userBiteMax: 4000,
    selfBiteChance: 0.5,
    selfBiteMin: 8000,
    selfBiteMax: 25000,
    gnawCooldown: 60000,
    gnawBites: 6,          // 分几口啃完：第一口只留牙印（PET_GNAW_MARK），之后每口硬切掉一批方格，最后一口全没
    gnawCell: 7,           // 啃掉的方格大约多大（像素，按元素大小取整）
    gnawCellsMax: 2000,    // 一共最多分多少格：很长的气泡 / 大图按 7 像素分有好几万格，每口都要排序会卡住，超过就把格子放大
    gnawJitter: 1.5,       // 方格离嘴多远的随机抖动（格数）：缺口边缘参差，不是整齐的半圆
    gnawBehind: 2.5,       // 算一格离嘴多远时，在嘴后面（身子底下那一侧）的左右距离乘几倍：先啃身前的，把自己脚下的留到后面
    // 啃得"像真的在咬"（2026-12-22 夜，契约 types.js「补记：桌宠啃的三个阶段」）。下面几个是距离 / 比例，不是毫秒
    gnawTooth: 2,          // 牙印的一个"像素"多大（牙印整个 = PET_GNAW_MARK 的列数 / 行数 × 它，约 22 × 12 像素）
    gnawMouthIn: 0.25,     // 嘴在身体朝向那一侧往里多少（占身宽的比例）：出图提示词要的是"面朝左前方"，嘴不在最外缘、要往里一点
    gnawNod: 4,            // 咬下去那半拍，身子朝缺口方向探多少像素（随桌宠大小放大），另半拍收回来
    gnawStep: 12,          // 嘴边啃空了：下一口之前沿着上边最多挪多少像素（随桌宠大小放大）
    gnawStepFar: 48,       // ……身子底下的上边也全啃空了（长气泡一口很宽）：最多挪这么多，挪到还有东西垫着的地方
    eatBite: 520,          // 啃一口多久（两帧各占一半：先张嘴，再咬下去 = 少一块）；「吃」食物时换帧也按它的一半
    foodEat: 3000,         // 「吃什么」摇完后吃自己的食物（eat 帧）多久；没有 eat 帧就不播
    eatRegrow: 15000,      // 啃完 / 啃到一半被打断后多久开始长回来（用户定的"十几秒"）
    // 2026-12-22：吃完背过身（state 'back'，帧 back → sit → 没有就直接回 idle）保持 6–12 秒再回 idle；期间能摸（只冒花不换姿势）、出菜单、拎走、说话，不走不吃，该睡了直接睡
    backMin: 6000,
    backMax: 12000,
    regrow: 3000,          // 长回来那段过渡多久
    // ── 带字的气泡（第三步，say()）：停留时长按字数算，夹在上下限之间 ──
    sayBase: 1200,
    sayPerChar: 220,
    sayMin: 2500,
    sayMax: 9000,
    sayMaxChars: 120,      // 再长就截断加「…」
    // ── 按场合说语录（第四步；语录在 IndexedDB pettalk:<桌宠 id>，没有语录就只冒符号气泡）。宁少勿多：──
    talkMin: 120000,       // 自己待着时隔 2–5 分钟有一次说话的机会（不是每次都说，见 talkChance）
    talkMax: 300000,
    talkChance: 0.5,       // 这次机会真说一句平时（idle）的概率
    loveChance: 0.06,      // 同一次机会里改说一句表白 / 撒娇（love）的概率：比平时稀得多
    musicIdleShare: 0.5,   // 放歌时，平时那句有这么大比例换成听歌（music）的句子（= 放歌之后"偶尔"说 music）
    talkGap: 30000,        // 两句之间至少隔这么久（被摸 / 吃 / 睡 / 醒 / 来消息 / 开始放歌这些事触发的才看它；喝水提醒和上面的待机机会不看）
    petTalkChance: 0.35,   // 被摸（happy）时说一句 pet 的机会
    eatTalkChance: 0.6,    // 开吃时说 eat
    sleepTalkChance: 0.5,  // 入睡那一下说 sleep
    wakeTalkChance: 0.5,   // 被弄醒时说 wake
    newsTalkChance: 0.6,   // Chat 来新未读时说 news
    musicTalkChance: 0.7,  // 开始放歌那一下说 music
    waterEvery: 3600000,   // 喝水提醒：页面可见的累计时间每满一小时说一句 water（只在内存计时，刷新归零；页面不可见不计时）
    // ── 菜单和「吃什么」（第四步追加，用户定的手势：点一下 = 摸摸，长按不动 = 菜单）──
    pressMenu: 500,        // 按住不动多久出菜单（替换原来的 pressHappy：按住不再是摸）
    dice: 1000,            // 「吃什么」：骰子转多久再出结果
    diceReduced: 400,      // 减少动态时骰子不转，只停这么久
    // ── 第八步（照经典桌面桌宠的行为清单加的；契约 types.js「补记：桌宠第八步」）。距离单位是像素，速度是像素 / 秒，概率 0–1 ──
    // 跑 / 匍匐爬：走路的每一段开头决定这一段怎么走
    runChance: 0.25,       // 这一段改成跑的机会
    runSpeed: 50,          // 跑的速度（约走路的 2.5 倍）
    runFrame: 110,         // 跑每一步停多久（换帧更快）
    runDistMin: 40,        // 跑一段多远（比走路长）
    runDistMax: 120,
    creepChance: 0.12,     // 包里有 creep 帧时，这一段改成匍匐爬的机会
    creepSpeed: 10,        // 爬的速度（约走路的一半）
    creepFrame: 300,
    // 坐下 / 站起、坐在边缘晃腿
    sitChance: 0.45,       // 包里有 sit 帧时，走完一段后坐下的机会（原 0.35）
    sitMin: 5000,          // 坐 5–12 秒再站起来（原 8–20 秒）
    sitMax: 12000,
    dangleChance: 0.6,     // 走到一条沿外面是空的那一头时，在端点坐下晃腿的机会（要有 dangle 或 sit 帧）。原 0.5
    dangleOut: 1 / 3,      // 晃腿时身体往外探出多少（身宽的比例）
    dangleFrame: 420,      // dangle 有几帧时每帧停多久（腿一前一后）
    dangleMin: 4000,       // 晃 4–10 秒再回到沿上站好（原 6–14 秒）
    dangleMax: 10000,
    // 顶边（天花板）
    hangMin: 15000,        // 挂 15–40 秒就松手掉下去
    hangMax: 40000,
    hangMoveChance: 0.5,   // 挂着时隔一阵（同 climbMin–climbMax）沿顶边爬一小段的机会
    hangFromClimb: 0.5,    // 扒着屏幕 / 窗口侧边爬到顶时，翻上顶边倒挂的机会（不然掉头往下爬）
    // 摔一跤
    tripFall: 180,         // 掉下来的距离超过这么多像素，落地时有 trip 帧就摔一跤
    trip: 700,             // 摔一跤停多久（比普通落地 land 略长）
    // 跳
    jumpChance: 0.25,      // （原 0.15）待着时到了"走一段"的时间点，改成跳到附近另一条沿 / 一面墙上的机会
    jumpMaxX: 140,         // 目标点和现在的水平距离不超过这么多
    jumpMaxUp: 90,         // 最多往上跳这么高（脚底的高度差）
    jumpMaxDown: 160,      // 最多往下跳这么低
    jumpArc: 40,           // 抛物线比两端里高的那一端再高出这么多
    jumpMs: 650,           // 跳一次在空中多久
    // 拎着时跟着手甩
    swingMax: 25,          // 身体最多倾斜多少度
    swingGain: 30,         // 手的水平速度（像素 / 毫秒）× 这个数 = 想倾斜的度数（身子落在手后面，所以和手的方向相反）
    swingSpring: 0.00012,  // 摆回去的劲（弹簧系数，单位 1/毫秒²；自己摆一个来回约 0.6 秒）
    swingDamp: 0.004,      // 阻尼（单位 1/毫秒；甩完晃两三下就停，剩下的是下面的小摇晃）
    swaySmall: 4,          // 手不动时那个小摇晃的幅度（度）
    swayPeriod: 900,       // 小摇晃来回一次多久
    // 挣扎逃脱
    escapeMin: 6000,       // 被拎着连续 6–10 秒就开始挣扎
    escapeMax: 10000,
    struggle: 1500,        // 挣扎多久后挣脱
    // 被扔出去（积分器见上面 phys*）
    throwMaxMs: 6000,      // 飞行最多这么久，超时直接转普通下落（保险；2026-12-22 晚 3000 → 6000：Shimeji 的阻力下飞得更久）
};

/**
 * 图片桌宠的显示大小（第四步）：按高度缩放（格子包另按格子数取整数倍，见 pet.js resize）。和狐狸（窄屏 64 / 宽屏 96）相当、略大一点：
 *   narrow / wide  窄屏 / 宽屏时 idle 那张图显示多高（CSS 像素）；maxAspect  宽不超过高的这么多倍（太宽的图按宽再缩）；
 *   pixelatedFrom  放大到原图的这么多倍以上就当像素画、不平滑（小图），否则平滑缩放
 */
export const PET_IMG_SIZE = { narrow: 48, wide: 69, maxAspect: 1.6, pixelatedFrom: 2 };   // 第七步：整体缩到原来的 2/3（原 72 / 104）

/**
 * 缺帧的退路（第四步，一处定义；pet.js frameSource 的 seq 用它）：要一个动作的帧时先找动作名本身，再按这里的顺序找别名，最后由引擎退回 idle。
 * 别名主要照顾酒馆立绘包（角色表情扩展）的表情名，让它导进来就能用。
 *   · idle ← neutral：数据层 pet-pack.js parseImagesPack 读取时已经让 frames.idle 指向 neutral（再没有就第一个），这里不重复写。
 *   · 没有别名、也不退回的：walk（没有就不走，用户定的：不拿 idle 顶）——引擎先问 has 再做；sleep / held / music 没有就画 idle（music 只在有时才代替待机）。
 *   · eat ← happy ← idle（2026-12-22 改：原来没有 eat 就不吃，现在照样吃）。
 *   · fall ← struggle ← held（2026-12-22 改，原来只借 held），再没有就 idle。
 *   · 扒墙 / 挂顶边画哪套帧不在这张表里，见下面 PET_CRAWL_ART（不同的帧要用不同的画法转过来，不是换个名字就行）。
 */
export const PET_FRAME_ALIASES = Object.freeze({
    happy: ['joy', 'amusement', 'love'],
    startled: ['surprise'],
    // 第七步：没有 angry 帧时身体用 startled（有的话；再没有由引擎退回 idle），💢 照冒
    angry: ['anger', 'annoyance', 'startled', 'surprise'],
    // 2026-12-22 改：下落没有专门的帧先借挣扎（struggle），再借被拎起（held），最后 idle。struggle 反过来借 fall → held：
    //   退路只查一层（pet.js frameSource 的 seq 只看别名自己有没有帧，不再顺着别名的别名找），互相借不会绕圈
    fall: ['struggle', 'held'],
    // 2026-12-22：没有 eat 帧也照样吃（一口口吃掉脚下的图标 / 气泡），身体画 happy，再没有画 idle
    eat: ['happy', 'idle'],
    // 第七步新约定帧：news（来新未读）、wake（被弄醒）没有就照旧用 startled
    news: ['startled', 'surprise'],
    wake: ['startled', 'surprise'],
    // 第八步新约定帧的退路（两种包都认；格子包写 run1 / run2…）。没写在这里的新帧没有退路，没有它就没有那个行为：
    //   creep（匍匐爬）、sit（坐下）——没有就不做；
    //   ceiling（倒挂在顶边）——没有它时用什么顶见 PET_CRAWL_ART；
    //   trip（摔一跤）——没有就照旧落地（PET_ACTS.land：startled + 弹一下）。
    run: ['walk'],                       // 跑：没有就用走路的帧（换得更快）
    dangle: ['sit'],                     // 坐在边缘晃腿：没有就用坐下的帧（sit 也没有就不晃腿，见 pet.js）
    jump: ['fall', 'struggle', 'held'],  // 跳在空中
    thrown: ['fall', 'struggle', 'held'],   // 被扔出去飞着
    struggle: ['fall', 'held'],          // 被拎久了挣扎
    // 2026-12-22：吃完背过身（back）：没有就借坐下（有几种坐姿随机一种），sit 也没有 = 吃完直接回 idle（等于没有这个动作）
    back: ['sit'],
    // 2026-12-22 晚：啃（gnaw，低头啃脚下的图标 / 气泡）没有图就借吃，再借开心，最后 idle。eat 只在「吃什么」摇完后播，没有 eat 图就不播（不借）
    gnaw: ['eat', 'happy', 'idle'],
});

/**
 * 扒在墙上 / 挂在顶边时画哪套帧（2026-12-22，用户定的）：从左到右取包里自己有的第一个（pet.js crawlArt），
 * 都没有 = 没有这个行为（墙边松手照旧往下掉、碰到顶边不挂）。取法只写在这里，画法各不相同（pet.js wallLook / hangLook）：
 *   climb    扒墙帧（画的就是扒在墙上的样子）：墙上直接画，顶边转 90°
 *   creep    趴着往前爬：头朝前、脚在画布底边。把它转过来，让脚贴着墙（±90°）/ 顶边（180°）
 *   ceiling  专门画的倒挂：直接画
 * climb 排在 creep 前面：有专门画的扒墙图就该用它（Shimeji-ee 素材包、标准格子图里可选的「进阶」那张）。没有的（自带狐狸、没画进阶的）
 * 走 creep 一套（墙上、地上、天花板上爬同一套帧）
 * 地上匍匐不查这张表：只认 creep，没有就不匍匐
 */
export const PET_CRAWL_ART = Object.freeze({ wall: Object.freeze(['climb', 'creep']), ceiling: Object.freeze(['ceiling', 'climb', 'creep']) });

/**
 * 小气泡里画什么（只画符号，不写句子）。值是要显示的字；'anger' 用 💢（Unicode 6.0，老系统也有），别的都是普通字符。
 * 键是引擎内部的名字（data-pet-bubble 上也写这个，测试靠它）
 */
export const PET_BUBBLES = {
    '!': '!',
    '?': '?',
    flower: '✿',           // 开心（摸摸 / 吃饱）：2026-12-21 起开心是花，♥ 只给表白
    heart: '♥',            // 说表白（love）语录时
    note: '♪',
    wait: '…',
    zzz: 'zzz',
    anger: '💢',
    dice: '🎲',            // 「吃什么」掷骰子（第四步追加；CSS 让它转，见 phone.css .pet[data-pet-bubble="dice"]）
};

/**
 * 会动的小气泡（2026-12-21）：这几种不画一个静止的符号，而是几个文字符号各自飘（动画在 phone.css「会动的小气泡」一段；每个符号是一个 .pet-fx-i，
 * --i 是第几个，dx / dy 给了就写进 --dx / --dy = 往哪儿散）。loop = 一直循环（睡觉、放歌待着），否则放一次（开心、表白）。
 * prefers-reduced-motion 下不用这张表：照旧画 PET_BUBBLES 里那一个静止的符号。
 */
export const PET_BUBBLE_FX = Object.freeze({
    zzz: { loop: true, chars: ['z', 'z', 'z'] },
    note: { loop: true, chars: ['♪', '♫', '♪'] },
    flower: { loop: false, chars: ['✿', '✿', '✿', '✿'], dx: [-18, 16, -6, 22], dy: [-14, -18, -26, -4] },
    heart: { loop: false, chars: ['♥', '♥', '♥'] },
});

/**
 * 一次性的动作：steps = [帧名, 毫秒, 这一段对外的状态（data-pet-state）]；bubble = 开头冒的小气泡；cls = 期间挂在桌宠元素上的 class（CSS 小动画）。
 * 播完回到自己待着（idle）。被别的动作打断就直接换成那个。
 */
export const PET_ACTS = {
    // 吓一跳（第四步起点一下不再是它，是摸摸 happy；startled 只留给被弄醒 wake、来新消息 news、落地 land 这些里面用）
    startled: { steps: [['startled', PET_MS.startled, 'startled']], bubble: '!', cls: 'pet-hop' },
    // 睡着时被碰醒：同样是吓一跳，只是冒「?」
    wake: { steps: [['wake', PET_MS.startled, 'startled']], bubble: '?', cls: 'pet-hop' },   // 第七步：有 wake 帧用它，没有按别名画 startled
    // 2 秒内连点 ≥ 4 次
    angry: { steps: [['angry', PET_MS.angry, 'angry']], bubble: 'anger', cls: 'pet-shake' },
    // 摸
    happy: { steps: [['happy', PET_MS.happy, 'happy']], bubble: 'flower' },
    // 手机 Chat 来了新的未读：先吓一跳，再开心
    news: { steps: [['news', 500, 'startled'], ['happy', 1300, 'happy']], bubble: '!', cls: 'pet-hop' },   // 第七步：有 news 帧用它，没有画 startled
    // 拎起来松手：落地弹一下（状态已经算回到 idle）
    drop: { steps: [['idle', PET_MS.drop, 'idle']], cls: 'pet-drop' },
    // 站着的沿没了、掉到下面落地：吓一跳的脸 + 落地弹一下（掉的过程本身是 pet.js 的 fall，状态 'fall'、画 held 那一帧）
    land: { steps: [['startled', PET_MS.land, 'startled']], cls: 'pet-drop' },
    // 第八步：从高处掉下来摔一跤（包里有 trip 帧才用；没有照旧 land）
    trip: { steps: [['trip', PET_MS.trip, 'trip']], cls: 'pet-drop' },
};

/** 哪几种沿上的东西能被"吃"（pet-ledges.js 的 kind）：用户定的只有桌面图标和聊天气泡 */
export const PET_EDIBLE = ['tile', 'bubble'];

/**
 * 牙印（啃的第一口）长什么样：# = 缺掉的像素，一个字符放大成 PET_MS.gnawTooth 像素见方。最上面一行贴着被啃的东西的上边、左右中心对着嘴。
 * 三颗牙并排咬进去的三个小凹口，中间留两道尖尖的没咬掉的——这两道尖就是"看得出是牙印、不是掉了一块方角"的关键，改的时候别填平
 */
export const PET_GNAW_MARK = Object.freeze([
    '###########',
    '###.###.###',
    '###.###.###',
    '###.###.###',
    '##..###..##',
    '....###....',
]);

/** 自己待着时的小动作（只是换几帧，状态仍是 idle）；need = 包里要有这些帧才做 */
export const PET_FIDGETS = [
    { need: ['tail1', 'tail2'], steps: [['tail1', PET_MS.tail], ['tail2', PET_MS.tail], ['tail1', PET_MS.tail], ['tail2', PET_MS.tail]] },
    { need: ['ear'], steps: [['ear', PET_MS.ear], ['idle', 120], ['ear', PET_MS.ear]] },
    // 第七步：约定帧 fidget（两种包都认；可多帧）：同一个时机做，按顺序每帧停 PET_MS.fidget（steps 由引擎按包里实际的帧展开，见 pet.js idleTick）
    { need: ['fidget'], seq: 'fidget' },
];

/** a 到 b 之间的随机数（整数毫秒） */
export const between = (a, b) => Math.round(a + Math.random() * (b - a));

/** 现在是不是夜里（本地时间），夜里没人碰会更快睡着 */
export function isNight(d = new Date()) {
    const hr = d.getHours();
    return PET_MS.nightFrom > PET_MS.nightTo ? (hr >= PET_MS.nightFrom || hr < PET_MS.nightTo) : (hr >= PET_MS.nightFrom && hr < PET_MS.nightTo);
}
