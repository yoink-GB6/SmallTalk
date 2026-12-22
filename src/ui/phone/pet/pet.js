// 网页桌宠的引擎（2026-12-21，第一版）：一只自带的像素狐狸待在手机里，碰一碰有反应。契约在 src/types.js 末尾「补记：桌宠」。
// 动作表（哪几帧、停多久、冒什么气泡）在 pet-acts.js；素材包的校验和取帧在 src/pet-pack.js；开关在 pet-prefs.js。
//
// 只由 pet-prefs.js 动态 import（开关开着时）：关着时不取素材、不建元素。src/ui/*.js 有故意保留的循环依赖，
// 这个文件顶层只建常量，不调用任何导入来的函数（都在 startPet 之后的函数体里用）。
//
// 显示规矩（用户定的，第二步改过）：
//   · 普通锁屏 / 保险箱锁屏上一律不出现。
//   · 窄屏（≤ 900px，手机铺满）：只在手机里（已过锁屏）出现；收起手机（RP 页）一律隐藏，勾没勾「在 RP 页也显示」都一样。
//   · 宽屏没勾 RP：只在手机开着时出现，活动范围 = 手机壳矩形（where 'phone'）。
//   · 宽屏勾了 RP：活动范围 = 整个窗口（where 'win'）——手机开着时也能拖到壳外，收起手机后留在原地。
//   · 位置按"活动范围里的比例"记，两种范围各记各的（见 readPositions），所以范围变来变去不会乱跳。
//   · 元素 position: fixed 挂在 <body> 下，层级 21：高于手机（19）、低于页内弹框（25）；只有它自己那一小块接指针事件。
//   · 判断"手机开着 / 在哪个画面"只读 #phone 上现成的 data-open / data-view / data-vault-lock（phone.js 维护），用 MutationObserver 跟着，不改 phone.js。
// 趴在"沿"上（第二步；第五步改：没有"悬空"了）：松手时脚下不远处（PET_MS.snapReach）有一条沿（桌面图标、桌面小面板、聊天发送栏的上沿、地面）就直接站上去；
//   没有就往下掉（fall），落到正下方最近的沿，没有就是地面——松手一定落下去，不会停在半空（用户定的）。
//   站着时跟着那条沿挪，沿没了 / 看不见了也掉下去。刷新 / 重新显示时按记下的位置摆好，脚下没有沿同样掉下去（老用户存着的"悬空"位置也是）。
//   沿的种类表和量法在 pet-ledges.js。
//   不常驻轮询：只在 MutationObserver（站着的那个元素和它的祖先）/ ResizeObserver / 窗口 resize / 手机属性变化时排一次 rAF 重量。
// 省电：没有常驻的 requestAnimationFrame 循环——只有一个定时器排"下一帧什么时候换"，帧变了才重画；页面不可见 / 桌宠不显示时停表；
//   prefers-reduced-motion 下不做自发动画（不呼吸、不眨眼、不自己睡、放歌不晃），只响应触碰。
// 对页面上的事的反应都是只读观察：Chat 新未读（phone-store.js onPhoneChange + unreadTotal）、Music 在放（player.js onPlayerChange + isPlaying）、
//   聊天里对方正在输入（chat-room.js 没导出 typingNow，只能看标题栏上它挂的 data-fk="chat-typing"：MutationObserver 只盯 Chat 的标题那一个节点）。
// 第三步（契约 types.js「补记：桌宠的走路、吃和带字气泡」）：
//   · 走路：站在沿上自己待着时偶尔沿着脚下那条沿走一段，走到沿的尽头 / 范围边上转身（画布水平翻转，字不翻）；朝向停下后保持。
//   · 趴在聊天气泡 / 消息图片上（沿的种类在 pet-ledges.js）：滚动时跟着走（scroll 事件 + 一次 rAF，只量站着的那一个），聊天室重画后按消息 id 找回同一条。
//   · 啃（2026-12-22 晚起叫 gnaw，时机见 landPlay / idleTick；「吃」eat 只剩「吃什么」摇完后吃自己的食物）：把脚下那个"啃掉"——纯假象：只给那个元素放一段 Web Animations 的 mask 动画 + 一个标记 class，
//     不删节点、不改存储、不发请求、不挡点击；先留牙印、再从嘴边一点点碎、最后没了，啃到一半被打断就停在那样；过一会儿长回来，或者离开手机 / 桌面拖动 / 元素被重画掉时立刻复原。
//   · 带字的气泡 say(text)：这一步只有能力，不接任何语录来源。
//   · 取帧收在一处（第四步改名 frameSource）。
// 第四步（契约 types.js「补记：桌宠的图片帧、语录和「吃什么」」）：
//   · 图片包（kind images）也能画：frameSource 先把图解码好，格子包 / 图片包对引擎一样；缺帧的别名表在 pet-acts.js PET_FRAME_ALIASES；素材朝向看包的 faces。
//   · 手势：点一下 = 摸摸；长按不动 / 右键 = 菜单（chat-ui.js popupMenu，pet-menu）；菜单里「吃什么」= 骰子 + say(菜名)。
//   · 按场合说语录（只读 pettalk:<id>）、喝水提醒（页面可见累计时间）。全部不发请求、不写存储。
// 第六步（契约 types.js「补记：桌宠扒墙」；画法见「补记：桌宠爬行统一用 creep」，取帧顺序见「补记：扒墙取帧 climb 优先」）：包里有 climb 或 creep 帧时，松手脚下没沿、身体左 / 右边贴着一面墙（屏幕两侧、壳外侧、窗口两侧、图标方板侧面）
//   就扒上去（state climb），扒着时偶尔上下爬，图标侧面爬到顶翻上去站着；扒够 / 墙没了 / 该睡了就松手掉下去。见「扒墙」一节。
// 第八步（契约 types.js「补记：桌宠第八步」）：跑 / 匍匐爬（走路的步态）、坐、坐在沿的一头晃腿、倒挂在顶边、摔一跤、跳、拎着跟着手甩、
//   挣扎逃脱、被扔出去、小面板 / 图片 / 气泡侧面也是墙（搬图标做过又按用户的意思删了）。rAF 只在跳 / 飞 / 拎着的那一段跑，平时仍然只有一个定时器。

import { h } from '../../dom.js';
import { haptic } from '../../haptics.js';
import { onPhoneChange, unreadTotal, ensurePhoneLoaded } from '../phone-store.js';
import { onPlayerChange, isPlaying } from '../music/player.js';
import { store } from '../../../store.js';
import { petFrameRgba, petFrames as listFrames } from '../../../pet-pack.js';
import { petTalkKey, normalizePetTalk } from '../../../pet-talk.js';
import { PET_FOOD_KEY, foodItemsOf, rollFood } from '../../../pet-food.js';
import { PET_MS, PET_ACTS, PET_BUBBLES, PET_BUBBLE_FX, PET_FIDGETS, PET_EDIBLE, PET_GNAW_MARK, PET_FRAME_ALIASES, PET_CRAWL_ART, PET_IMG_SIZE, between, isNight } from './pet-acts.js';
import { petOn, petRpOn, PET_POS_KEY, currentPetId, onPetTalkChange, petScaleOf } from './pet-prefs.js';
import { popupMenu, closeMenu } from '../chat/chat-ui.js';   // 长按 / 右键的小菜单（手机聊天同一个；只在函数体里调用）
import { listLedges, ledgeNow, pickLedge, ledgeScroller, ledgeBox, listWalls, wallNow, pickWall, listCeilings, ceilingNow, pickCeiling } from './pet-ledges.js';

/** 格子包的显示大小：窄屏约 43px、宽屏约 64px（按素材的格子数取整数倍放大，像素不糊）。第七步整体缩到原来的 2/3（原 64 / 96）；图片包见 pet-acts.js PET_IMG_SIZE */
const SIZE_NARROW = 43, SIZE_WIDE = 64;
const WIDE = '(min-width: 901px)';                    // 和手机的窄屏断点（max-width: 900px）对上
const REDUCED = '(prefers-reduced-motion: reduce)';
/** 没拖过时的位置（活动范围里的比例）：右下偏上一点，别压在聊天输入框上 */
const DEFAULT_POS = { x: 0.88, y: 0.72 };

/**
 * 【给测试留的开关】浏览器测试放这个 cookie 时，「多久没人碰就睡」缩成 3 秒（不然要等 2 分钟）。真实用户的浏览器里没有。
 * 做法照 models-autorefresh.js 的测试 cookie。
 */
const FAST_COOKIE = 'smalltalk_test_pet_fast=1';
const FAST_SLEEP_MS = 3000;
const testCookie = c => { try { return document.cookie.split(/;\s*/).includes(c); } catch { return false; } };
const fastForTest = () => testCookie(FAST_COOKIE);
/**
 * 【同上，第三步】smalltalk_test_pet_walk=1：一待着就几乎马上走（间隔 0.6–0.9 秒、必走）；
 * smalltalk_test_pet_eat=1：啃完 / 啃到一半被打断后 3 秒就开始长回来（不然 15 秒）。真实用户的浏览器里没有。每次用到时现读，测试中途能开关
 */
const walkForTest = () => testCookie('smalltalk_test_pet_walk=1');
const eatForTest = () => testCookie('smalltalk_test_pet_eat=1');
/**
 * 【同上，第四步】smalltalk_test_pet_talk=1：事件触发的说话（被摸 / 吃 / 睡 / 醒 / 来消息 / 放歌）概率一律 1、不守 talkGap；
 * smalltalk_test_pet_talkidle=1：待机说话的机会 0.8–1.2 秒一次、必说、不抽 love；smalltalk_test_pet_water=1：喝水提醒 3 秒一次（页面可见的累计时间）。
 */
const talkForTest = () => testCookie('smalltalk_test_pet_talk=1');
const talkIdleForTest = () => testCookie('smalltalk_test_pet_talkidle=1');
const waterEvery = () => (testCookie('smalltalk_test_pet_water=1') ? 3000 : PET_MS.waterEvery);
/**
 * 【同上，第六步扒墙】smalltalk_test_pet_climb=1：扒着时几乎马上就爬（间隔 0.3–0.5 秒、必爬）；
 * smalltalk_test_pet_letgo=1：扒 2.5 秒就松手（不然要等 20–60 秒）。扒上去那一刻读 letgo，中途改了下一次扒才生效
 */
const climbForTest = () => testCookie('smalltalk_test_pet_climb=1');
/** 【同上，第七步】smalltalk_test_pet_fidget=1：待着时的小动作 0.4–0.7 秒一次（不然 8–16 秒） */
const fidgetForTest = () => testCookie('smalltalk_test_pet_fidget=1');
const letGoForTest = () => testCookie('smalltalk_test_pet_letgo=1');
/**
 * 【同上，第八步】每种新行为一个开关（打开 = 一到时机就做、不抽概率；时长缩短）：
 *   _run=1 走路的每一段都跑；_creep=1 都匍匐爬（包里要有 creep）；_sit=1 走完一段就坐下、坐 1.2 秒；
 *   _dangle=1 走到能晃腿的那一头就坐下晃腿、晃 1.5 秒；_ceil=1 挂在顶边时 0.3–0.5 秒一次沿顶爬、挂 2.5 秒就松手；
 *   _jump=1 待着时到点就跳（有目标的话）；_escape=1 被拎 1.2 秒就挣扎、挣扎 0.6 秒挣脱。
 * 被扔出去和摔一跤由用户的动作触发（甩手松开 / 从高处掉），不需要开关；反过来 _nothrow=1 关掉"扔"（CDP 的拖动几步瞬间挪完，出手速度很大，不关会被当成扔）。
 * 走路 / 扒墙 / 吃的老开关开着时，上面这些随机行为不出现（quietForTest），免得老测试看到意外的动作。
 */
const testOn = name => testCookie(`smalltalk_test_pet_${name}=1`);
/** 落地那一下播的动作（PET_ACTS 里的名字）：播完时看要不要啃刚落上去的气泡（2026-12-22，pet.js landPlay） */
const LAND_ACTS = new Set(['drop', 'land', 'trip']);

/** 图片包量脚底时最多看多少像素（idle 那张图的宽 × 高；存下来的图长边 ≤ 256，正常远到不了）。超了就当脚底在最底行 */
const FOOT_SCAN_MAX_PX = 1 << 18;

/**
 * 取帧的接缝（第四步：格子包和图片包合成一处，契约 types.js「补记：桌宠的图片帧、语录和「吃什么」」）。引擎要帧只经过这里，两种包行为一致。
 * 底下列帧用数据层的 pet-pack.js petFrames(pack, name)（纯数据：按名字列出几帧）；这里管解码 / 画、别名退路。名字分开：这个叫 frameSource。
 *   seq(action)   这个动作的几帧（帧 id 数组，按顺序）：先找动作名本身，再按 pet-acts.js PET_FRAME_ALIASES 找别名；都没有 = []（不退回 idle：退不退由调用的地方定）
 *   has(x)        x 是一帧（帧 id）或一个有帧的动作名
 *   resolve(x)    x 是帧 id 就是它；是动作名就是这个动作的第一帧；都不是 = idle 的第一帧（data-pet-frame 写这个）
 *   paint(g, id)  把这一帧画到画布上（图片包：按比例缩进画布、水平居中、贴底；格子包：putImageData）
 *   kind / w / h  'grid' | 'images'；画布的位图尺寸（格子数 / idle 第一张图的像素）
 *   footRow       idle 第一帧最底下一行不透明像素在第几行（位图坐标；素材常在脚下留透明边，脚底按它算）
 *   faces         素材朝哪边（格子包一律 'left'；图片包看记录的 faces，没有 = 'left'）
 * 帧 id：格子包 = 格子里的帧名（walk1、sleep2…，和 petFrames 列出来的一样）；图片包 = 一个名字只有一张就是名字本身（joy），
 *   几张就是 名字1、名字2…（和格子包的写法一样），撞了别的名字就用 名字_1…。
 * 图片包的图全部先解码好（Image.decode，同一张图只解一次）再建桌宠，换帧时只 drawImage，不闪。解不开的图当没有；idle 一张都解不开 = 整只不画（null）。
 * @returns {Promise<Object|null>}
 */
async function frameSource(pack) {
    const aliasSeq = list => action => {
        const own = list(action);
        if (own.length) return own;
        for (const a of PET_FRAME_ALIASES[action] ?? []) { const l = list(a); if (l.length) return l; }
        return [];
    };
    const finish = (base) => {
        const seq = aliasSeq(base.list);
        const has = x => base.isId(x) || seq(x).length > 0;
        const resolve = x => (base.isId(x) ? x : seq(x)[0] ?? seq('idle')[0]);
        // own(x)：包里自己有这个动作（不算别名退路）——第八步"没有这个帧就没有这个行为"的那几种（creep、sit、ceiling、trip…）用它判断
        const own = x => base.list(x).length > 0;
        return { kind: base.kind, w: base.w, h: base.h, footRow: base.footRow, faces: base.faces, pixel: !!base.pixel, seq, has, own, resolve, paint: base.paint };
    };
    if (pack.kind !== 'images') {
        // 格子包（字符格子，src/pet-pack.js 画成 RGBA；每帧只算一次）
        const cache = new Map();
        const img = id => { let d = cache.get(id); if (!d) { d = new ImageData(petFrameRgba(pack, id), pack.w, pack.h); cache.set(id, d); } return d; };
        const px = img('idle').data;
        let footRow = pack.h - 1;
        scan: for (let y = pack.h - 1; y >= 0; y--) for (let x = 0; x < pack.w; x++) if (px[(y * pack.w + x) * 4 + 3]) { footRow = y; break scan; }
        return finish({
            kind: 'grid', w: pack.w, h: pack.h, footRow, faces: 'left',
            isId: x => Object.prototype.hasOwnProperty.call(pack.frames, x),
            list: name => listFrames(pack, name).map(f => f.name),
            paint: (g, id) => g.putImageData(img(id), 0, 0),
        });
    }
    // 图片包：先把所有图解码好
    const decoded = new Map();   // src → Promise<HTMLImageElement|null>
    const decode = src => {
        if (!decoded.has(src)) decoded.set(src, (async () => { const im = new Image(); im.src = src; try { await im.decode(); return im; } catch { return null; } })());
        return decoded.get(src);
    };
    const labels = Object.keys(pack.frames);
    const taken = new Set(labels);
    const byId = new Map(), byName = new Map();
    await Promise.all(labels.flatMap(n => pack.frames[n].map(f => decode(f.src))));
    for (const name of labels) {
        const list = pack.frames[name], ids = [];
        for (let i = 0; i < list.length; i++) {
            const im = await decode(list[i].src);
            if (!im) continue;
            let id = list.length === 1 ? name : name + (i + 1);
            if (list.length > 1) { if (taken.has(id) || byId.has(id)) id = `${name}_${i + 1}`; while (taken.has(id) || byId.has(id)) id += '_'; }
            byId.set(id, { im, w: list[i].w, h: list[i].h });
            ids.push(id);
        }
        byName.set(name, ids);
    }
    const idle0 = byId.get(byName.get('idle')?.[0]);
    if (!idle0) return null;
    const W = idle0.w, H = idle0.h;
    const paint = (g, id) => {
        const f = byId.get(id);
        g.clearRect(0, 0, W, H);
        if (!f) return;
        // 以 idle 为准：各帧尺寸不同时按比例缩进画布（不放大）、水平居中、贴底（脚在同一条线上）
        const k = Math.min(1, W / f.w, H / f.h);
        const dw = f.w * k, dh = f.h * k;
        g.drawImage(f.im, (W - dw) / 2, H - dh, dw, dh);
    };
    // 脚底：idle 那张画到一块临时画布上，从下往上找第一行有不透明像素（alpha ≥ 16，和导入时裁边的标准一样）的
    let footRow = H - 1;
    if (W * H <= FOOT_SCAN_MAX_PX) {
        try {
            const c = document.createElement('canvas');
            c.width = W; c.height = H;
            const g = c.getContext('2d', { willReadFrequently: true });
            paint(g, byName.get('idle')[0]);
            const d = g.getImageData(0, 0, W, H).data;
            scan: for (let y = H - 1; y >= 0; y--) for (let x = 0; x < W; x++) if (d[(y * W + x) * 4 + 3] >= 16) { footRow = y; break scan; }
        } catch { /* 量不出来：当最底行 */ }
    }
    return finish({
        kind: 'images', w: W, h: H, footRow, faces: pack.faces === 'right' ? 'right' : 'left', pixel: pack.pixel === true,
        isId: x => byId.has(x),
        list: name => byName.get(name) ?? [],
        paint,
    });
}

let P = null;          // 现在这一只（null = 没有）；永远最多一只
let starting = null;   // 正在取素材的那次 startPet（Promise）
let gen = 0;           // 每次 stopPet 加一：等素材途中被关掉，回来的结果作废（重开不会冒出两只）

/** 请出桌宠（开关打开 / 启动时开着）。已经在了就只重新判断一次显示 */
export function startPet() {
    if (P) { P.refresh(); return Promise.resolve(); }
    if (starting) return starting;
    const my = gen;
    const p = (async () => {
        const id = currentPetId();
        const pack = await loadPack();
        if (!pack || my !== gen || P || !petOn()) return;
        // 图片包要先把图解码好（frameSource），这期间被关掉 / 换掉（gen 变了）就作废
        let FR = null;
        try { FR = await frameSource(pack); } catch (e) { console.warn('桌宠的图没解开：', e?.message ?? e); }
        if (!FR || my !== gen || P || !petOn()) return;
        P = createPet(pack, FR, id);
    })();
    starting = p;
    p.finally(() => { if (starting === p) starting = null; });
    return p;
}

/** 收起桌宠（开关关掉）：元素拿掉、定时器和监听全停 */
export function stopPet() {
    gen++;
    starting = null;
    if (P) { P.destroy(); P = null; }
}

/** 「在 RP 页也显示」改了：重新判断显示不显示 */
export function refreshPet() { P?.refresh(); }

/**
 * 让桌宠说一句话（第三步，只有能力：这一步不接任何语录来源）。头顶冒一个带字的气泡，自动换行，最宽不超过活动范围（手机壳 / 窗口）、左右夹在范围里；
 * 停留时长按字数算（PET_MS.sayBase + sayPerChar × 字数，夹在 sayMin–sayMax；给了 ms 就用 ms）；超过 sayMaxChars 截断加「…」。
 * 再说一句 = 换掉上一句、重新计时。说话期间符号小气泡（! ♥ zzz …）让路：不显示、data-pet-bubble 也不写；说完照常。
 * 元素 [data-fk="pet-say"]（桌宠元素里，和画布是兄弟：画布翻转时字不翻）；说着话时桌宠元素上有 data-pet-say="1"。
 * @param {string} text
 * @param {{ms?: number}} [opts]
 * @returns {boolean} 没有桌宠 / 现在不显示 / 空话 = false
 */
export function say(text, opts) { return P ? P.say(text, opts) : false; }

/** 取当前选的那只的包（自带的狐狸或导入的，格子包 / 图片包都行，pet-prefs.js currentPetData，已校验）；取不到 / 坏了就没有桌宠（那边只打一行 warn，不打扰用户） */
async function loadPack() {
    try {
        return await (await import('./pet-prefs.js')).currentPetData();
    } catch (e) {
        console.warn('桌宠素材没取到：', e?.message ?? e);
        return null;
    }
}

/**
 * 读记下的位置。smalltalk.petPos = { x, y, w?: { x, y } }：
 *   x / y = 手机壳范围里的比例（第一版就是这个形状，老数据原样能读）；
 *   w     = 整个窗口范围里的比例（宽屏勾了 RP 才用、拖过才写）。
 * 两种范围各记各的：勾 / 取消 RP、开关手机时各回各的位置，不会因为换算来回跳。
 * 某种范围还没记过：phone 用默认位置；win 返回 null（引擎会拿眼下在屏幕上的位置换算，看着不动）。
 */
function readPositions() {
    const okN = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
    const okP = v => !!v && typeof v === 'object' && okN(v.x) && okN(v.y);
    try {
        const v = JSON.parse(localStorage.getItem(PET_POS_KEY) ?? 'null');
        return { phone: okP(v) ? { x: v.x, y: v.y } : { ...DEFAULT_POS }, win: okP(v?.w) ? { x: v.w.x, y: v.w.y } : null };
    } catch { /* 坏数据：当没有 */ }
    return { phone: { ...DEFAULT_POS }, win: null };
}

/** 手机开着、已经过了锁屏（普通锁屏 / 保险箱锁屏都不算）。看 #phone 上 phone.js 维护的属性 */
function phoneUp(ph) {
    const v = ph?.dataset.view;
    return ph?.dataset.open === '1' && !!v && v !== 'lock' && !ph.hasAttribute('data-vault-lock');
}

function createPet(pack, FR, petId) {
    const ART_FACES = FR.faces;   // 素材画的是朝哪边（狐狸的脸朝左；图片包看记录的 faces）。朝向和它不一样时画布水平翻转
    const canvas = h('canvas', { class: 'pet-canvas', width: FR.w, height: FR.h });
    const bubble = h('span', { class: 'pet-bubble', 'aria-hidden': 'true', hidden: true });
    const sayEl = h('span', { class: 'pet-say', 'data-fk': 'pet-say', 'aria-live': 'polite', hidden: true });
    const el = h('div', { class: 'pet', 'data-fk': 'pet', 'data-pet-state': 'idle', 'data-pet-facing': ART_FACES, 'data-pet-kind': FR.kind, role: 'img', 'aria-label': pack.name, hidden: true }, canvas, bubble, sayEl);
    document.body.append(el);
    const g = canvas.getContext('2d');

    // ── 状态 ──
    let state = 'idle';        // 对外的状态（data-pet-state）：idle | sleep | startled | angry | happy | held | fall | walk | eat
    let frame = null;          // 现在画着的帧名
    let timer = 0;             // 唯一的"下一步"定时器
    let bubbleTimer = 0, holdTimer = 0;
    let bubbleSig = null;      // 小气泡现在画的是什么（syncBubble 只在变了时重建）
    let actCls = null;         // 当前动作挂的 CSS 小动画 class
    let transient = null;      // 一次性小气泡（盖过常驻的 zzz / …）
    let where = null;          // null（不显示）| 'phone'（范围 = 手机壳）| 'win'（范围 = 整个窗口，宽屏勾了 RP）
    // ── 沿（pet-ledges.js）──
    let stand = null;          // 正站着的沿：{kind, el, def, key, which?, offX}（key = 聊天气泡 / 图片重画后找回同一条用；offX = 桌宠左边相对沿左边，跟随时保持）；
                               //   null 只是过渡（被拎着、刚摆出来还没核对脚下）：不是稳定状态，见 scheduleSettle
    let cling = null;          // 第六步：正扒着的墙 {kind, side, el, def, which?, offY}（offY = 桌宠 top 相对墙 top，跟随时保持）；和 stand 互斥
    let clingUntil = 0;        // 扒到什么时候松手（扒上去那一刻抽 clingMin–clingMax）
    let falling = false;       // 正在往下掉（2026-12-22 起 rAF 按时间算，见 fall）
    let fallRaf = 0;
    let checkRaf = 0;          // 排了的那一次重量（rAF，一次性的，不常驻）
    let ledgeMo = null, ledgeRo = null;
    let footPad = 0;           // 素材 idle 帧最底下一行不透明像素到画布底边的距离（放大后的像素）：脚底 = 元素底边 - footPad
    let xy = { left: 0, top: 0 };   // 现在摆在哪（行内样式里的值）
    let lastTouch = Date.now();
    let nextBreathAt = 0, nextBlinkAt = 0, nextFidgetAt = 0, restIdx = 0;   // restIdx：自己待着时轮到"待机那一串"的第几帧（呼吸）
    let taps = [];
    let press = null;          // 按下中：{id, x, y, dx, dy, drag, happy}
    const rub = { sum: 0, last: 0, x: 0, y: 0 };
    let noRubUntil = 0;        // 松手后这之前不算"蹭"（PET_MS.rubAfterDrop）
    const posBy = readPositions();   // { phone: {x, y}, win: {x, y} | null }，见 readPositions
    let size = { w: FR.w, h: FR.h };
    let scale = 1;             // 这只的大小倍数（resize 里读 pet-prefs.js petScaleOf）
    const px = v => v * scale;   // 按大小放大的距离 / 速度（贴沿、扒墙的够得着距离，走 / 爬 / 跳的速度和距离）
    // idle 帧最底下那一行不透明像素在第几行（素材常在脚下留一两行透明边，不算的话会浮在沿上方）
    const footRow = FR.footRow;
    let typing = false, playing = false, lastUnread = null;
    let typingNode = null, typingMo = null;
    let dead = false;
    // ── 第三步：走路、吃、说话 ──
    let facing = ART_FACES;    // 'left' | 'right'：朝哪边（走路时定，停下后保持）
    let nextWalkAt = 0;
    let eaten = null;          // 正被啃着 / 残缺着等长回来的那个：{box, id, anim, mo, timer, plan, phase, cuts}（见「啃」一节）；同一时间最多一个
    let sayTimer = 0;
    let scrollBox = null;      // 站在聊天气泡 / 图片上时盯着的滚动框
    // ── 第四步：语录、喝水提醒、「吃什么」──
    let talk = {};             // 场合 → 句子数组（没写场合的归 idle）；读不到 / 没有 = {}
    let talkGen = 0;           // 每读一次语录加一：慢的那次回来时作废
    const lastBy = {};         // 场合 → 这个场合上一次说的那句（同一场合别连着两次同一句）
    let lastSaidAt = 0;
    let talkTimer = 0;         // 待机说话机会的定时器
    let waterAcc = 0, waterMark = 0, waterTimer = 0, waterDue = false;   // 喝水：页面可见的累计毫秒、这一段从何时起算、定时器、到点了还没说出口
    let diceTimer = 0, lastFood = null;   // 「吃什么」：骰子在转、上一次掷出的菜
    // ── 第八步 ──
    let hang = null;           // 正挂着的顶边 {kind, which, offX}（和 stand / cling 互斥）
    let hangUntil = 0;
    let flight = null;         // 正在跳 / 被扔出去：{kind: 'jump'|'thrown', raf}；rAF 只在飞的这一段跑
    let fallFrom = 0;          // 这次往下掉的起点（脚底 y），落地时算掉了多高（摔一跤）
    let swing = null;          // 拎着时跟着手甩：{raf, angle, vel, vx, lastX, lastT, t0}
    let escapeTimer = 0;       // 被拎太久开始挣扎的定时器
    let samples = [];          // 拖动时最近的指针位置 [{t, x, y}]，松手时算出手速度（被扔出去）
    let lastSit = null;        // 上一次坐下画的是哪种坐姿（sit 的哪一帧；下次尽量换一种）
    let bite = null;           // 2026-12-22 晚：定好了要啃脚下的那个东西 {id, at}：到 at 就啃（idleTick）；被用户碰了 / 拎走 / 脚下换了就作罢
    let arriveId = null;       // 上一次"到了一个能啃的东西上"是哪个（idleTick 用来认"自己刚过去"；同一个不重复定）
    const cooldown = new Map();   // 被啃过、长回来的东西 → 冷却到什么时候（gnawCooldown）
    let backAfterLand = false; // 啃完掉下来：落稳后背过身（play 的落地动作播完时看）
    let byUser = false;        // 这一次落下是不是用户松手造成的（afterRelease 设、landPlay 用完清；自己跳 / 依附物没了掉下来都不算）
    let climbFresh = false;   // 2026-12-22 晚：刚扒上墙 / 刚挂上顶（还没爬过第一段）——第一段很快开始（方向随机）

    const reduced = () => matchMedia(REDUCED).matches;
    const sleepDelay = () => (fastForTest() ? FAST_SLEEP_MS : isNight() ? PET_MS.sleepAfterNight : PET_MS.sleepAfter);
    // 第八步：随机多出来的那几样（跑、爬、坐、晃腿、跳、爬到顶挂上去）在老的测试开关（走路 / 扒墙 / 吃）下不随机出现，免得老测试看到意外的动作；各自的开关照样能打开
    const quietForTest = () => walkForTest() || climbForTest() || eatForTest();
    const walkWait = () => (walkForTest() ? between(600, 900) : between(PET_MS.walkMin, PET_MS.walkMax));
    const fidgetWait = () => (fidgetForTest() ? between(400, 700) : between(PET_MS.fidgetMin, PET_MS.fidgetMax));
    // 自己待着时轮着画的那一串（第四步）：放歌时包里有 music（戴着耳机待机）就是 music 的几帧；没有就是 idle 的几帧 + breath 的几帧
    //   （狐狸 = idle ↔ breath 交替 = 呼吸；图片包 idle 有好几张就轮着放当呼吸；只有一张就静止）
    const restSeq = () => (playing && FR.has('music') ? FR.seq('music') : [...FR.seq('idle'), ...FR.seq('breath')]);
    const restFrame = () => { const s = restSeq(); return s.length ? s[restIdx % s.length] : 'idle'; };
    // 被用户碰了（点、拖、蹭、菜单）：重新计"没人碰"的时间；定好要啃的作罢（2026-12-22 晚）
    //   正啃着就当场停嘴、回到待着（2026-12-22 夜；离开 gnaw 时 setState 会把啃到一半的东西停在那个样子）。不等松手：按下去想长按出菜单的那半秒也不该接着啃
    const touch = () => { lastTouch = Date.now(); bite = null; if (state === 'gnaw') enterIdle(); };

    function draw(want) {
        // 放歌时待着：一次性动作里写的 'idle'（落地弹一下之类）换成待机那一串（有 music 帧就是它）；走路、睡、拎起、下落、各种反应的帧照旧
        if (want === 'idle' && state === 'idle') want = restFrame();
        const id = FR.resolve(want);   // 缺帧：先别名，再 idle（data-pet-frame 写真正画出来的那帧）
        if (id === frame) return;
        frame = id;
        FR.paint(g, id);
        el.dataset.petFrame = id;
        updateHit();
    }

    // ── 点击范围 = 身体的轮廓（2026-12-22，用户嫌它挡按键）：透明处点穿到下面 ──
    // 每帧第一次画到时量一次 alpha（画到一块临时画布上 getImageData；阈值和量脚底一样 ≥ 16），按格子（长边最多 HIT_GRID 格）记"哪格有身体"；
    // 按显示大小拼成一串矩形的 path()（每行连着的有身体的格子 = 一个矩形，四周外扩 HIT_PAD 像素，别太难点中），写进 --pet-hit，
    // CSS 让画布 clip-path: var(--pet-hit)：轮廓外既不画也不接点击（.pet 本身 pointer-events: none）。画布的翻转 / 挂顶旋转 / 拎着甩都作用在这个范围上。
    // 量的结果按帧缓存、拼好的 path 按"帧 + 显示宽度"缓存：pointermove 里什么都不算。
    const HIT_GRID = 48, HIT_PAD = 3;
    const hitMasks = new Map(), hitPaths = new Map();
    function hitMask(id) {
        let m = hitMasks.get(id);
        if (m) return m;
        const cell = Math.max(1, Math.ceil(Math.max(FR.w, FR.h) / HIT_GRID));
        const cols = Math.ceil(FR.w / cell), rows = Math.ceil(FR.h / cell);
        const on = new Uint8Array(cols * rows);
        try {
            const c = document.createElement('canvas');
            c.width = FR.w; c.height = FR.h;
            const g2 = c.getContext('2d', { willReadFrequently: true });
            FR.paint(g2, id);
            const d = g2.getImageData(0, 0, FR.w, FR.h).data;
            for (let y = 0; y < FR.h; y++) for (let x = 0; x < FR.w; x++) if (d[(y * FR.w + x) * 4 + 3] >= 16) on[Math.floor(y / cell) * cols + Math.floor(x / cell)] = 1;
        } catch { on.fill(1); }   // 量不出来：整块都算身体（退回原来的样子）
        m = { cell, cols, rows, on };
        hitMasks.set(id, m);
        return m;
    }
    function updateHit() {
        if (!frame) return;
        const key = `${frame}|${size.w}x${size.h}`;
        let path = hitPaths.get(key);
        if (!path) {
            const m = hitMask(frame);
            const kx = size.w / FR.w, ky = size.h / FR.h;
            const parts = [];
            for (let r = 0; r < m.rows; r++) {
                for (let c = 0; c < m.cols; c++) {
                    if (!m.on[r * m.cols + c]) continue;
                    let e = c;
                    while (e + 1 < m.cols && m.on[r * m.cols + e + 1]) e++;
                    const x = c * m.cell * kx - HIT_PAD, y = r * m.cell * ky - HIT_PAD;
                    const w = (e - c + 1) * m.cell * kx + HIT_PAD * 2, hh = m.cell * ky + HIT_PAD * 2;
                    parts.push(`M${x.toFixed(1)} ${y.toFixed(1)}h${w.toFixed(1)}v${hh.toFixed(1)}h${(-w).toFixed(1)}z`);
                    c = e;
                }
            }
            path = parts.length ? `path('${parts.join('')}')` : 'none';
            hitPaths.set(key, path);
        }
        el.style.setProperty('--pet-hit', path);
    }

    // ── 身体看得见的边（2026-12-22）：扒墙贴的是身体侧边、挂顶贴的是身体最上面，不是元素盒子（帧左右 / 上面常有透明留白：
    //   图片包按身体对齐后画布被加宽、格子包本身有留白）。和脚底（footRow）同一个阈值（alpha ≥ 16），按帧量一次缓存（位图坐标）。
    const bodyBoxes = new Map();
    function bodyBox(id) {
        if (bodyBoxes.has(id)) return bodyBoxes.get(id);
        let b = null;
        try {
            const c = document.createElement('canvas');
            c.width = FR.w; c.height = FR.h;
            const g2 = c.getContext('2d', { willReadFrequently: true });
            FR.paint(g2, id);
            const d = g2.getImageData(0, 0, FR.w, FR.h).data;
            let l = FR.w, r = -1, t = FR.h, bot = -1;
            for (let y = 0; y < FR.h; y++) for (let x = 0; x < FR.w; x++) if (d[(y * FR.w + x) * 4 + 3] >= 16) { if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; bot = y; }
            if (r >= 0) b = { l, r: r + 1, t, b: bot + 1 };
        } catch { /* 量不出来：当没有留白 */ }
        bodyBoxes.set(id, b);
        return b;
    }
    /** 一帧里身体下半截（身体范围的下面一半）的左右边 {l, r}（位图坐标）：找嘴用（mouthX）。耳朵、翘起的尾巴尖不算进来；量不出 = 整块画布的宽 */
    const lowerBodies = new Map();
    function lowerBody(id) {
        if (lowerBodies.has(id)) return lowerBodies.get(id);
        const b = bodyBox(id);
        let l = FR.w, r = -1;
        if (b) {
            try {
                const c = document.createElement('canvas');
                c.width = FR.w; c.height = FR.h;
                const g2 = c.getContext('2d', { willReadFrequently: true });
                FR.paint(g2, id);
                const y0 = Math.floor((b.t + b.b) / 2);
                const d = g2.getImageData(0, y0, FR.w, b.b - y0).data;
                for (let i = 3; i < d.length; i += 4) if (d[i] >= 16) { const x = ((i - 3) / 4) % FR.w; if (x < l) l = x; if (x > r) r = x; }
            } catch { /* 量不出来：下面当整块 */ }
        }
        const o = r >= 0 ? { l, r: r + 1 } : { l: 0, r: FR.w };
        lowerBodies.set(id, o);
        return o;
    }
    /** 几帧合起来的身体范围（爬墙时两帧交替：按伸得最远的那帧贴，换帧时元素不跟着左右跳）；量不出 = 整块 */
    function bodyOf(ids) {
        let o = null;
        for (const id of ids) {
            const b = bodyBox(id);
            if (!b) continue;
            o = o ? { l: Math.min(o.l, b.l), r: Math.max(o.r, b.r), t: Math.min(o.t, b.t), b: Math.max(o.b, b.b) } : { ...b };
        }
        return o ?? { l: 0, r: FR.w, t: 0, b: FR.h };
    }
    /** 现在画出来的样子里，身体左右边离元素左右边多远（元素像素；画布挂了 .pet-flip 就左右对调） */
    function sideGaps(ids) {
        const b = bodyOf(ids), kx = size.w / FR.w;
        const l = b.l * kx, r = (FR.w - b.r) * kx;
        return el.classList.contains('pet-flip') ? { l: r, r: l } : { l, r };
    }

    // ── 墙上 / 顶边画哪套帧、creep 怎么转（2026-12-22，用户定的：有 climb 的包用 climb，没有的用地上匍匐那套 creep 转着画；
    //    契约 types.js「补记：桌宠爬行统一用 creep」+「补记：扒墙取帧 climb 优先」）──
    /** 扒墙（'wall'）/ 挂顶边（'ceiling'）用包里的哪套帧：PET_CRAWL_ART 里自己有的第一个；都没有 = null = 没有这个行为 */
    const crawlArt = place => PET_CRAWL_ART[place].find(n => FR.own(n)) ?? null;
    const CRAWL_CLS = { left: 'pet-crawl-left', right: 'pet-crawl-right', top: 'pet-crawl-top' };
    let crawl = null;          // creep 现在转着贴在哪个面上：'left' | 'right'（那一边的墙）| 'top'；null = 没转
    let wallHead = 'up';       // 扒在墙上时头朝上还是朝下（朝着爬的方向，停下保持；刚扒上去朝上）
    /**
     * 把 creep 转到 surface 这个面上（脚贴着它）、头朝 head（墙上 'up' | 'down'，顶边 'left' | 'right'）。
     * 旋转由面决定（phone.css .pet-crawl-*），头的方向靠转之前要不要水平翻转：flat = 素材平躺着时头该朝哪边，转过去正好朝 head
     */
    function crawlPose(surface, head) {
        const flat = surface === 'left' ? (head === 'up' ? 'left' : 'right')
            : surface === 'right' ? (head === 'up' ? 'right' : 'left')
            : (head === 'left' ? 'right' : 'left');   // 转 180° 左右对调
        crawl = surface;
        for (const [k, c] of Object.entries(CRAWL_CLS)) el.classList.toggle(c, k === surface);
        el.classList.toggle('pet-flip', flat !== ART_FACES);
    }
    /** 不再转着画（离开墙 / 顶边，或扒着时临时换成站着画的帧）：朝向照常 */
    function leaveCrawl() {
        if (!crawl) return;
        crawl = null;
        el.classList.remove(...Object.values(CRAWL_CLS));
        setFacing(facing);
    }
    /** creep 转过去之后，脚那一边（位图最底下的不透明行，几帧里最低的）离元素同一侧的边多远。绕画布中心转：脚离中心多远，转完还是多远。half = 那个方向上元素的半边长 */
    const crawlGap = half => half - (bodyOf(FR.seq('creep')).b * (size.h / FR.h) - size.h / 2);

    /** 扒着墙 w 时元素的 left：身体贴墙的那一侧正好在墙上 */
    function clingX(w) {
        const art = crawlArt('wall');
        if (art === 'creep' && crawl) { const g = crawlGap(size.w / 2); return w.side === 'left' ? w.x - g : w.x - size.w + g; }
        // climb：不转，按身体侧边。creep 的包走到这里 = 扒着时临时画着站姿的帧（被摸了之类）：按眼下这一帧的身体侧边
        const gap = sideGaps(art === 'creep' ? [frame] : FR.seq('climb'));
        return w.side === 'left' ? w.x - gap.l : w.x - size.w + gap.r;
    }
    /**
     * 挂在顶边 y 上时元素的 top：身体最上面正好贴着顶边。有 ceiling 帧 = 那几帧最上面的不透明行；creep 倒过来 = 脚；
     * climb 是转 90° 画（.pet-ceil-rot，绕中心转）：顺时针转时位图的左边到了上面，逆时针（.pet-ceil-ccw）是右边（上下翻 .pet-ceil-flip 不影响上边）
     */
    function hangY(y) {
        const art = crawlArt('ceiling');
        if (art === 'ceiling') return y - bodyOf(FR.seq('ceiling')).t * (size.h / FR.h);
        if (art === 'creep') return y - crawlGap(size.h / 2);
        const b = bodyOf(FR.seq('climb')), kx = size.w / FR.w;
        const top = ART_FACES === 'right' ? size.h / 2 - (b.r * kx - size.w / 2) : size.h / 2 + (b.l * kx - size.w / 2);   // 转完之后身体最上面离元素上边多远
        return y - top;
    }

    function setState(s) {
        // 不啃了（不管是被拎走、被点还是被别的动作接管，都要经过这里）：收回探头；啃到一半的停在那个样子（haltEaten）
        if (state === 'gnaw' && s !== 'gnaw') { gnawNod(); haltEaten(); }
        state = s;
        el.dataset.petState = s;
        if (s !== 'climb' && s !== 'ceiling') leaveCrawl();   // 只有爬着 / 挂着的 creep 是转着画的，别的帧都是站着画的
        if (s !== 'dangle') delete el.dataset.petDangle;
        if (s !== 'jump') delete el.dataset.petJump;
        syncBubble();
        syncSway();
    }

    /** 朝向：和素材画的朝向不一样就给画布挂 .pet-flip（CSS 只翻画布，小气泡和带字气泡是兄弟元素，不跟着翻） */
    function setFacing(f) {
        facing = f;
        el.dataset.petFacing = f;
        el.classList.toggle('pet-flip', f !== ART_FACES);
    }

    // ── 小气泡 ──
    // 2026-12-21：睡觉 zzz、放歌 note、开心 flower、表白 heart 画成几个会飘的文字符号（pet-acts.js PET_BUBBLE_FX，动画在 phone.css）；
    //   减少动态时照旧一个静止的符号。只在要画的东西变了时才重建（循环的动画不会因为别处的 syncBubble 从头来）
    function syncBubble() {
        // 放歌且自己待着：一直飘音符（2026-12-21 起，取代原来按概率偶尔冒一个 ♪）
        const base = state === 'sleep' ? 'zzz' : state === 'idle' ? (typing ? 'wait' : playing ? 'note' : null) : null;
        // 说话时符号气泡让路（say 那一节）；表白的 ♥ 例外：和那句话一起出（CSS 把它挪到身体侧面，别和说话气泡叠）
        const key = sayEl.hidden ? (transient ?? base) : (transient === 'heart' ? 'heart' : null);
        bubble.hidden = !key;
        const fx = key && !reduced() ? PET_BUBBLE_FX[key] ?? null : null;
        const sig = key ? `${key}${fx ? '+fx' : ''}` : '';
        if (bubbleSig !== sig) {
            bubbleSig = sig;
            if (fx) {
                bubble.replaceChildren(...fx.chars.map((c, i) => {
                    const s = h('span', { class: 'pet-fx-i' }, c);
                    s.style.setProperty('--i', String(i));
                    if (fx.dx) { s.style.setProperty('--dx', `${fx.dx[i]}px`); s.style.setProperty('--dy', `${fx.dy[i]}px`); }
                    return s;
                }));
            } else bubble.textContent = key ? PET_BUBBLES[key] : '';
        }
        bubble.classList.toggle('pet-fx', !!fx);
        if (key) el.dataset.petBubble = key; else delete el.dataset.petBubble;
    }
    /** 冒一个一次性的小气泡 ms 毫秒（同一种再冒一次 = 动画从头放） */
    function flash(key, ms = PET_MS.bubble) {
        transient = key;
        bubbleSig = null;
        clearTimeout(bubbleTimer);
        bubbleTimer = setTimeout(() => { transient = null; syncBubble(); }, ms);
        syncBubble();
    }

    // 放歌时左右轻晃（CSS 动画；只在自己待着时、不减少动态时）
    function syncSway() { el.classList.toggle('pet-sway', playing && state === 'idle' && !reduced()); }

    function stopTimer() {
        clearTimeout(timer); timer = 0;
        // 走到一半被打断（点、拎、掉、不显示）：走到的位置照样记下
        if ((actCls === 'pet-walk' || actCls === 'pet-climb') && where) { noteRatio(xy.left, xy.top); savePos(); }
        if (actCls) { el.classList.remove(actCls, 'pet-bob'); actCls = null; }
        delete el.dataset.petGait;
    }

    // ── 一次性动作（PET_ACTS）──
    function play(name) {
        const act = PET_ACTS[name];
        // 第八步：倒挂在顶上时不换姿势（那些反应的帧是站着画的）：只冒它的小气泡，接着挂着
        if (hang) { if (act.bubble) flash(act.bubble); return; }
        stopTimer();
        unheld();
        if (act.cls) { void el.offsetWidth; el.classList.add(act.cls); actCls = act.cls; }   // 先量一次让同名动画能从头再放
        if (act.bubble) flash(act.bubble);
        let i = 0;
        const step = () => {
            if (i >= act.steps.length) {
                // 啃完从被啃的东西上掉下来、落稳了：再背过身（afterGnaw 设的）
                if (backAfterLand && LAND_ACTS.has(name)) { backAfterLand = false; enterBack(); return; }
                enterIdle();
                return;
            }
            const [f, ms, st] = act.steps[i++];
            const wasCrawl = crawl;
            if (st !== state) setState(st);
            draw(f);
            if (cling && wasCrawl && !crawl) clingOn();   // 扒着被摸：creep 换成站着画的帧，留白不一样，按这一帧重新贴墙（播完 enterClimb 再贴回来）
            timer = setTimeout(step, ms);
        };
        step();
    }

    /**
     * 落到一条沿上的那一下：松手吸附、掉下来、被扔过来、跳过来都走这里。2026-12-22 晚的啃的时机（用户定的，取代"没人碰满 1 分钟"）：
     *   被用户放上去的（byUser：松手落到 / 扔到桌面图标或聊天气泡上）→ 落稳后 userBiteMin–Max 毫秒就开啃（bite，idleTick 到点啃），这几秒不走开；
     *   自己过去的（走 / 跳 / 爬上去）不在这里定，见 idleTick 的"到了一个新的能啃的东西上"。啃完掉下来落地这一下（backAfterLand）不定新的。
     */
    function landPlay(name) {
        const here = edibleHere();
        if (byUser && here && !backAfterLand && !cooling(here)) {
            bite = { id: here, at: Date.now() + PET_MS.land + (testOn('gnaw') ? 300 : between(PET_MS.userBiteMin, PET_MS.userBiteMax)) };
        }
        arriveId = here;   // 这次落上去已经定过了（自己过去的那条不再重复定）
        byUser = false;
        play(name);
    }
    /** 现在脚下能啃的那个东西的身份（桌面图标 = 元素；聊天气泡 = 消息 id，聊天室重画后还是同一个）；不能啃 = null。正残缺着的那个不能啃（不接着缺口啃），别的可以 */
    function edibleHere() {
        if (!stand || !PET_EDIBLE.includes(stand.kind)) return null;
        const box = ledgeBox(stand);
        if (!box?.isConnected || box.closest('.ph-desk-dragging, .ph-desk-lifted')) return null;
        const id = stand.key ? `${stand.kind}:${JSON.stringify(stand.key)}` : stand.el;
        return eaten?.id === id ? null : id;
    }
    /** 同一个东西长回来之后的冷却（gnawCooldown 毫秒内落上去 / 走上去都不啃） */
    const cooling = id => (cooldown.get(id) ?? 0) > Date.now();

    // ── 自己待着：呼吸、眨眼、小动作、到点睡 ──
    function enterIdle() {
        if (cling) { enterClimb(); return; }   // 扒在墙上时"待着"= 扒着（第六步）
        if (hang) { enterHang(); return; }     // 挂在顶上时"待着"= 挂着（第八步）
        stopTimer();
        const now = Date.now();
        restIdx = 0;
        nextBreathAt = now + PET_MS.breath;
        nextBlinkAt = now + between(PET_MS.blinkMin, PET_MS.blinkMax);
        nextFidgetAt = now + fidgetWait();
        nextWalkAt = now + walkWait();
        setState('idle');
        draw(restFrame());
        flushWater();   // 喝水提醒到点时没说出口（被拎着、不显示……）：回到待着时补上
        if (!where || document.hidden || reduced()) return;   // 不显示 / 后台 / 减少动态：不排自发的下一步
        timer = setTimeout(idleTick, walkForTest() ? 50 : PET_MS.breath);
    }

    function idleTick() {
        timer = 0;
        const now = Date.now();
        // 菜单开着（第四步追加）：不走、不吃、不睡、不说话（眨眼 / 呼吸照常）；菜单一关就照原来的时间表接着来。没人碰的时间从菜单关了重新算
        if (menuOpen()) {
            touch();
            if (now >= nextBreathAt) { nextBreathAt = now + PET_MS.breath; restIdx++; draw(restFrame()); }
            timer = setTimeout(idleTick, Math.max(50, Math.min(nextBreathAt - now, 500)));
            return;
        }
        // 啃的时机（2026-12-22 晚，用户定的）：定好要啃（bite）的到点就啃，等的这段不走不跳、不睡（小动作、说话照常）；脚下换了 = 作罢。
        //   自己到了一个新的能啃的东西上（走 / 跳 / 爬上去；被用户放上去的在 landPlay 里已经定过）：有 selfBiteChance 的机会决定啃，等 selfBiteMin–Max 再啃。
        const here = edibleHere();
        if (bite && bite.id !== here) bite = null;
        if (here !== arriveId) {
            arriveId = here;
            if (here && !bite && !cooling(here) && (testOn('gnaw') || Math.random() < PET_MS.selfBiteChance)) {
                bite = { id: here, at: now + (testOn('gnaw') ? 1000 : between(PET_MS.selfBiteMin, PET_MS.selfBiteMax)) };
            }
        }
        const tbSoon = !!bite;
        const waitEat = !!bite;
        const eatAt = bite ? bite.at : Infinity;
        if (walkForTest() || testOn('jump')) nextWalkAt = Math.min(nextWalkAt, now + 900);   // 测试开关是中途打开的：别等真实的 12–30 秒
        if (fidgetForTest()) nextFidgetAt = Math.min(nextFidgetAt, now + 700);
        if (now >= eatAt) { bite = null; gnaw(); return; }
        if (!waitEat && now - lastTouch >= sleepDelay()) { enterSleep(true); return; }
        if (now >= nextBlinkAt) {
            nextBlinkAt = now + between(PET_MS.blinkMin, PET_MS.blinkMax);
            if (FR.has('blink')) { runMini([['blink', PET_MS.blink]]); return; }
        }
        if (now >= nextFidgetAt) {
            nextFidgetAt = now + fidgetWait();
            const opts = PET_FIDGETS.filter(f => f.need.every(n => FR.has(n)));
            if (opts.length) {
                const f = opts[Math.floor(Math.random() * opts.length)];
                // 第七步：约定帧 fidget 那种按包里实际的帧展开（可多帧，每帧停 PET_MS.fidget）
                //   2026-12-22：正好两帧（标准格子图「待机」里的抬 / 放）= 抬、放、抬、放（交替两轮），播完回待着
                const fs2 = f.seq ? FR.seq(f.seq) : null;
                runMini(fs2 ? (fs2.length === 2 ? [...fs2, ...fs2] : fs2).map(id => [id, PET_MS.fidget]) : f.steps);
                return;
            }
        }
        if (now >= nextWalkAt && !tbSoon) {
            nextWalkAt = now + walkWait();
            // 第八步：走之前先看跳不跳（附近有够得着的沿 / 墙才跳）
            if ((testOn('jump') || (!quietForTest() && Math.random() < PET_MS.jumpChance)) && tryJump()) return;
            if ((walkForTest() || Math.random() < PET_MS.walkChance) && walk()) return;
        }
        if (now >= nextBreathAt) {
            nextBreathAt = now + PET_MS.breath;
            restIdx++;
            draw(restFrame());
        }
        const wait = Math.min(nextBreathAt, nextBlinkAt, nextFidgetAt, tbSoon ? Infinity : nextWalkAt, eatAt, waitEat ? Infinity : lastTouch + sleepDelay()) - now;
        timer = setTimeout(idleTick, Math.max(50, wait));
    }

    // ── 走路（第三步）：沿着脚下那条沿左右走一段，到沿的尽头 / 范围边上转身 ──
    /** 走路时桌宠 left 的允许范围：水平中心不出这条沿的左右（松手吸附也按中心算），元素不出活动范围 */
    function walkRange(l) {
        const r = range();
        return { min: Math.max(l.left - size.w / 2, r.left), max: Math.min(l.right - size.w / 2, r.left + Math.max(0, r.width - size.w)) };
    }
    /**
     * 开始走一段（返回 false = 这次不走）：包里要有 walk1；要站在沿上；没被按着、没在掉、显示着、页面可见、不减少动态。
     * 每 PET_MS.walkFrame 换一帧、挪一小段（CSS 给 left 加同样时长的线性过渡，看着是平滑走的）；脚下的沿没了照旧掉。
     */
    function walk() {
        if (!FR.seq('walk').length || !stand || press || falling || !where || document.hidden || reduced()) return false;
        // 第八步：这一段怎么走——匍匐爬（包里有 creep 才有）/ 跑（没有 run 帧用 walk 的帧）/ 走
        const dice = !quietForTest();
        const gait = testOn('creep') && FR.own('creep') ? 'creep' : testOn('run') ? 'run'
            : dice && FR.own('creep') && Math.random() < PET_MS.creepChance ? 'creep' : dice && Math.random() < PET_MS.runChance ? 'run' : 'walk';
        const G0 = gait === 'run' ? { speed: PET_MS.runSpeed, frame: PET_MS.runFrame, min: PET_MS.runDistMin, max: PET_MS.runDistMax }
            : gait === 'creep' ? { speed: PET_MS.creepSpeed, frame: PET_MS.creepFrame, min: PET_MS.walkDistMin, max: PET_MS.walkDistMax }
            : { speed: PET_MS.walkSpeed, frame: PET_MS.walkFrame, min: PET_MS.walkDistMin, max: PET_MS.walkDistMax };
        const G = { ...G0, speed: px(G0.speed), min: px(G0.min), max: px(G0.max) };   // 速度、距离按大小放大
        const seq = FR.seq(gait);
        const l0 = ledgeNow(stand, ledgeCtx());
        if (!l0) return false;
        const lim0 = walkRange(l0);
        const stepPx = G.speed * G.frame / 1000;
        if (lim0.max - lim0.min < stepPx * 2) return false;   // 沿太窄：转不开身，不走
        stopTimer();
        setState('walk');
        el.dataset.petGait = gait;
        if (Math.random() < 0.5) setFacing(facing === 'left' ? 'right' : 'left');   // 一半机会掉头走
        el.style.setProperty('--pet-step-ms', G.frame + 'ms');
        el.classList.add('pet-walk');
        actCls = 'pet-walk';
        // 第七步：走路只有一帧（AI 出的图常这样）：配一个随步频的上下颠动（CSS .pet-bob），不然一张图平移滑过去不像在走
        //   2026-12-22：匍匐爬只有一帧时不颠（用户：照样爬，用这一帧匀速慢慢挪过去）
        el.classList.toggle('pet-bob', seq.length === 1 && gait !== 'creep');
        let rest = between(G.min, G.max);
        let x = xy.left, k = 0;
        const step = () => {
            timer = 0;
            if (rest <= 0) { stopTimer(); if (!maybeSit()) enterIdle(); return; }
            const l = ledgeNow(stand, ledgeCtx());
            if (!l) { enterIdle(); fall(); return; }   // 先回到待着（fall 要是只挪一两像素就不播下落，状态不能停在 walk）
            rebind(l);
            if (Math.abs(x - xy.left) > 1) x = xy.left;   // 沿自己挪过（重排 / 滚动）：从眼下的位置接着走
            const lim = walkRange(l);
            let dir = facing === 'left' ? -1 : 1;
            if (x + dir * stepPx < lim.min || x + dir * stepPx > lim.max) {
                // 第八步：走到一条沿外面是空的那一头 → 有机会坐在端点晃腿
                if (maybeDangle(l, dir < 0 ? 'left' : 'right')) return;
                dir = -dir; setFacing(dir < 0 ? 'left' : 'right');   // 到头：转身
            }
            x = Math.min(Math.max(x + dir * stepPx, lim.min), lim.max);
            rest -= stepPx;
            setXY(x, l.top - (size.h - footPad));
            stand.offX = xy.left - l.left;
            draw(seq[k++ % seq.length]);
            timer = setTimeout(step, G.frame);
        };
        step();
        return true;
    }

    // ── 第八步：坐下 / 站起、坐在边缘晃腿 ──
    const sitFor = () => (testOn('sit') ? 1200 : between(PET_MS.sitMin, PET_MS.sitMax));
    /** 走完一段后有机会坐下（包里有 sit 帧才有）：坐一阵再站起来；该睡了就从坐着直接睡 */
    function maybeSit() {
        if (!FR.own('sit') || !stand || reduced() || !(testOn('sit') || (!quietForTest() && Math.random() < PET_MS.sitChance))) return false;
        enterSit(Date.now() + sitFor());
        return true;
    }
    function enterSit(until) {
        stopTimer();
        setState('sit');
        draw(pickSit());
        holdUntil(until);
    }
    /** 2026-12-22：sit 有好几帧 = 几种不同的坐姿（不是连续动画）：每次坐下随机挑一种（尽量别连着两次同一种），这次坐着的期间一直画它 */
    function pickSit() {
        const seq = FR.seq('sit');
        const pool = seq.length > 1 ? seq.filter(f => f !== lastSit) : seq;
        lastSit = pool[Math.floor(Math.random() * pool.length)] ?? 'sit';
        return lastSit;
    }
    /**
     * 吃完背过身（2026-12-22）：state 'back'，帧 back；没有 back 借坐下（几种坐姿随机一种）；sit 也没有 = 直接回 idle。
     * 保持 backMin–backMax（测试开关 back：1.5 秒）再回 idle；期间能摸（只冒花不换姿势，见 petted）、出菜单、拎走、说话，不走不吃，该睡了直接睡。
     */
    function enterBack() {
        if (!FR.seq('back').length || !stand) { enterIdle(); return; }
        stopTimer();
        setState('back');
        draw(FR.own('back') ? FR.seq('back')[0] : pickSit());
        holdUntil(Date.now() + (testOn('back') ? 1500 : between(PET_MS.backMin, PET_MS.backMax)));
    }
    /** 坐着 / 背过身时的计时：到点回 idle；没人碰够久了直接睡；被按着 / 菜单开着就等等 */
    function holdUntil(until) {
        const tick = () => {
            timer = 0;
            if (press || menuOpen()) { timer = setTimeout(tick, 500); return; }
            if (Date.now() - lastTouch >= sleepDelay()) { enterSleep(true); return; }
            if (Date.now() >= until) { enterIdle(); return; }
            timer = setTimeout(tick, Math.min(500, until - Date.now()));
        };
        timer = setTimeout(tick, 300);
    }
    /**
     * 走到一条沿（图标 / 面板 / 气泡 / 图片 / 输入框；地面不算）的一头、那一头外面是空的（不是活动范围的边）时有机会在端点坐下晃腿：
     * 身体往外探出 dangleOut 个身宽，腿在沿的外面；要有 dangle 帧（没有用 sit；sit 也没有就不做）。晃一阵再回到沿上站好；沿没了照旧掉（scheduleCheck）。
     * side：走到的是沿的哪一头。返回 true = 坐下了（走路那一段到此为止）
     */
    function maybeDangle(l, side) {
        if (!FR.own('dangle') && !FR.own('sit')) return false;
        if (!stand?.el || reduced() || !(testOn('dangle') || (!quietForTest() && Math.random() < PET_MS.dangleChance))) return false;
        const r = range();
        const edge = side === 'left' ? l.left : l.right;
        if (side === 'left' ? edge <= r.left + 2 : edge >= r.left + r.width - 2) return false;   // 那一头就是屏幕边：外面不是空的
        stopTimer();
        const out = size.w * PET_MS.dangleOut;
        setXY(side === 'left' ? edge - out : edge - size.w + out, l.top - (size.h - footPad));
        stand.offX = xy.left - l.left;
        noteRatio(xy.left, xy.top); savePos();
        setFacing(side);
        setState('dangle');
        el.dataset.petDangle = side;
        const seq = FR.seq('dangle');   // 没有 dangle 帧时 PET_FRAME_ALIASES 退到 sit
        const until = Date.now() + (testOn('dangle') ? 1500 : between(PET_MS.dangleMin, PET_MS.dangleMax));
        let k = 0;
        const tick = () => {
            timer = 0;
            if (press || menuOpen()) { timer = setTimeout(tick, 500); return; }
            if (Date.now() - lastTouch >= sleepDelay() || Date.now() >= until) { endDangle(); return; }
            draw(seq[k++ % seq.length]);
            timer = setTimeout(tick, seq.length > 1 ? PET_MS.dangleFrame : 500);
        };
        tick();
        return true;
    }
    /** 晃够了：挪回沿上（中心回到沿的左右范围里）站好 */
    function endDangle() {
        delete el.dataset.petDangle;
        const l = stand && ledgeNow(stand, ledgeCtx());
        if (l) {
            const lim = walkRange(l);
            setXY(Math.min(Math.max(xy.left, lim.min), lim.max), l.top - (size.h - footPad));
            stand.offX = xy.left - l.left;
            noteRatio(xy.left, xy.top); savePos();
        }
        enterIdle();
    }

    // ── 扒墙（第六步，契约 types.js「补记：桌宠扒墙」；墙的种类和量法在 pet-ledges.js）──
    // 只在松手（和刷新后核对脚下）那一刻判断：脚下没有沿、左边或右边离一面墙不超过 wallReach、包里有 climb 或 creep 帧（crawlArt）→ 贴上去。
    // 扒着时不走、不吃、不换 music 帧；隔一阵有机会上下爬一小段；扒够 clingMin–clingMax、墙没了、该睡了 → 松手掉下去（fall）。
    const climbWait = () => (climbForTest() ? between(300, 500) : between(PET_MS.climbMin, PET_MS.climbMax));
    /**
     * 墙上能待的 top 范围：中心不出墙的上下端，元素不出活动范围上边、脚不低于范围底边。
     * over：creep 转过来之后身长变成了竖的，宽画布的包会比元素还高——多出来的这点要让出来，不然爬到顶时头伸出屏幕（一般的包 = 0）
     */
    function climbTops(w) {
        const r = range();
        let over = 0;
        if (crawl) { const b = bodyOf(FR.seq('creep')), k = size.w / FR.w; over = Math.max(0, Math.max(size.w / 2 - b.l * k, b.r * k - size.w / 2) - size.h / 2); }
        return { min: Math.max(w.top - size.h / 2, r.top + over), max: Math.min(w.bottom - size.h / 2, r.top + r.height - size.h + footPad), over };
    }
    /** 扒着时画成什么样：creep = 转过来、头朝 wallHead；climb = 不转，素材画的是扒在自己左手边的墙上，扒右边的墙时翻转（规矩同 setFacing） */
    function wallLook() {
        if (crawlArt('wall') !== 'creep') { setFacing(cling.side); return; }
        facing = cling.side;
        el.dataset.petFacing = cling.side;
        crawlPose(cling.side, wallHead);
    }
    /** 扒上去（setCling）：和 stand 互斥；data-pet-facing = 墙在哪边 */
    function setCling(w) {
        stand = null;
        leaveHang();
        cling = { kind: w.kind, side: w.side, el: w.el, def: w.def, key: w.key ?? null, which: w.which, offY: xy.top - w.top };
        clingUntil = Date.now() + (letGoForTest() ? 2500 : between(PET_MS.clingMin, PET_MS.clingMax));
        climbFresh = true;   // 刚扒上去：很快开始第一段爬（enterClimb / climbTick / climbMove）
        el.dataset.petLedge = 'wall-' + w.kind;
        el.dataset.petWall = w.side;
        wallHead = 'up';
        wallLook();   // 先转好：接着的 clingOn 按转过之后的身体贴墙
        watchLedge();
    }
    /** 照着正扒着的墙重新摆一次；墙没了返回 false（调用方让它松手） */
    function clingOn() {
        const w = wallNow(cling, ledgeCtx());
        if (!w) return false;
        if (w.el && w.el !== cling.el) { cling.el = w.el; watchLedge(); }   // 第八步：气泡 / 图片侧面，聊天室重画后按消息 id 找回的新元素
        const t = climbTops(w);
        const top = Math.min(Math.max(w.top + cling.offY, t.min), Math.max(t.min, t.max));
        setXY(clingX(w), top);
        cling.offY = xy.top - w.top;
        noteRatio(xy.left, xy.top);
        return true;
    }
    /** 松手时（脚下没沿之后）试着扒墙；扒上了返回 true */
    function tryCling() {
        if (!crawlArt('wall')) return false;
        const w = pickWall(listWalls(ledgeCtx()), xy.left, xy.left + size.w, xy.top + size.h / 2, px(PET_MS.wallReach), size.h);
        if (!w) return false;
        setCling(w);
        if (!clingOn()) { letGo(); return true; }
        savePos();
        unheld();
        enterClimb();
        return true;
    }
    /** 扒着待着：画爬墙那套帧的第一帧（头保持上一次爬的方向），排下一次"要不要爬 / 松手" */
    function enterClimb() {
        stopTimer();
        setState('climb');
        const back = !crawl;   // 刚从站着画的帧（被摸了）换回来
        wallLook();
        draw(FR.seq(crawlArt('wall'))[0]);
        if (back && crawl) clingOn();   // 转回来之后重新贴墙；墙没了的话接着的 climbTick / holdCheck 会让它松手
        flushWater();
        if (!where || document.hidden) return;
        // 2026-12-22 晚（用户：扒上去之后看着像一直不动）：刚扒上去 climbFirstMin–Max 毫秒内就开始第一段爬（climbFresh，setCling 时设），之后照 climbWait
        const wait = climbFresh && !climbForTest() ? between(PET_MS.climbFirstMin, PET_MS.climbFirstMax) : climbWait();
        timer = setTimeout(climbTick, Math.max(50, Math.min(wait, clingUntil - Date.now())));
    }
    function climbTick() {
        timer = 0;
        if (!cling) { enterIdle(); return; }
        const now = Date.now();
        if (press || menuOpen()) { touch(); timer = setTimeout(climbTick, 500); return; }
        // 扒够了 / 该睡了（不在墙上睡：先松手掉下去站稳，落地后照常按没人碰的时间睡）
        if (now >= clingUntil || now - lastTouch >= sleepDelay()) { letGo(); return; }
        if (!reduced() && (climbForTest() || climbFresh || Math.random() < PET_MS.climbChance) && climbMove()) return;
        timer = setTimeout(climbTick, Math.max(50, Math.min(climbWait(), clingUntil - now)));
    }
    /** 松手：离开墙往下掉（现成的 fall；正好脚下就是沿时 fall 不播下落，这里回到待着） */
    function letGo() {
        stopTimer();
        cling = null;
        delete el.dataset.petWall;
        delete el.dataset.petLedge;
        watchLedge();
        fall();
        if (!falling && !cling && state === 'climb') enterIdle();
    }
    /** 从墙上落到一条沿上站好（往下爬到沿 / 翻上图标顶） */
    function standFromClimb(l, left) {
        stopTimer();
        cling = null;
        delete el.dataset.petWall;
        setXY(clampX(left), l.top - (size.h - footPad));
        setStand(l);
        standOn();
        savePos();
        play('drop');
    }
    /**
     * 往上或往下爬一小段（返回 false = 这次不爬）：有两帧时交替，头朝着爬的方向（climb 头一直朝上）（.pet-climb 给 top 加同样时长的线性过渡）。
     * 往上到图标顶端 = 翻上去站在图标顶上；往下脚碰到沿 / 地面 = 落地站好；屏幕 / 壳 / 窗口的墙到头就掉头。
     */
    function climbMove() {
        const seq = FR.seq(crawlArt('wall'));
        if (!seq.length || !cling || press || falling || !where || document.hidden || reduced()) return false;
        const w0 = wallNow(cling, ledgeCtx());
        if (!w0) { letGo(); return true; }
        const t0 = climbTops(w0);
        let dir = Math.random() < 0.5 ? -1 : 1;
        climbFresh = false;   // 第一段爬过了（方向照旧随机：用户说往上往下都行，不用优先）
        if (testOn('ceil') && (w0.kind === 'screen' || w0.kind === 'window')) dir = -1;   // 测试开关：一律往上爬（好到顶）
        if (xy.top <= t0.min + 1 && !w0.el) {
            if (dir < 0 && hangFromWall(w0, t0)) return true;   // 已经在顶上：直接翻上顶边
            dir = 1;
        }
        if (xy.top >= t0.max - 1) dir = -1;
        stopTimer();
        el.style.setProperty('--pet-step-ms', PET_MS.climbFrame + 'ms');
        el.classList.add('pet-climb');
        actCls = 'pet-climb';
        let rest = px(between(PET_MS.climbDistMin, PET_MS.climbDistMax)), k = 0;
        const stepPx = px(PET_MS.climbSpeed) * PET_MS.climbFrame / 1000;
        const step = () => {
            timer = 0;
            if (!cling) { enterIdle(); return; }
            if (rest <= 0) { enterClimb(); return; }
            const w = wallNow(cling, ledgeCtx());
            if (!w) { letGo(); return; }
            const t = climbTops(w);
            let top = xy.top + dir * stepPx;
            if (dir < 0 && top < t.min) {
                if (w.el) {   // 爬到图标（第八步：也包括小面板 / 气泡 / 图片）顶端：翻上去，站在顶上靠这一侧的地方
                    const l = listLedges(ledgeCtx()).find(x => x.kind === w.kind && x.el === w.el);
                    if (l) { standFromClimb(l, (cling.side === 'right' ? l.left + 8 : l.right - 8) - size.w / 2); return; }
                }
                if (hangFromWall(w, t)) return;   // 第八步：屏幕 / 窗口的侧边爬到顶，有机会翻到顶边上倒挂
                top = t.min; dir = 1;   // 屏幕 / 壳 / 窗口的墙到顶：掉头
            }
            if (dir > 0) {
                const l = pickLedge(listLedges(ledgeCtx()), centerX(), footY(), 'below');
                if (l && top + size.h - footPad >= l.top - 1) { standFromClimb(l, xy.left); return; }   // 脚碰到下面的沿 / 地面：落地
                if (top > t.max) { top = t.max; dir = -1; }
            }
            rest -= stepPx;
            wallHead = dir < 0 ? 'up' : 'down';   // 掉头时头跟着掉
            wallLook();
            setXY(clingX(w), top);
            cling.offY = xy.top - w.top;
            draw(seq[k++ % seq.length]);
            timer = setTimeout(step, PET_MS.climbFrame);
        };
        step();
        return true;
    }

    // ── 第八步：顶边（倒挂）——契约 types.js「补记：桌宠第八步」；顶边的量法在 pet-ledges.js listCeilings ──
    // 上去的路：扒着屏幕 / 窗口侧边爬到顶（climbMove）；或松手时头顶离顶边 ≤ wallReach、脚下没沿、身侧没墙（tryHang）。
    // 画法（PET_CRAWL_ART.ceiling 的顺序）：包里有 ceiling 帧就用它（朝向照 setFacing）；没有、但有 climb：旋转 90° 来画
    //   （.pet-ceil-rot：素材扒的是自己左手边的墙，转 90° 后墙在头顶、头朝右；往左时先上下翻再转（.pet-ceil-flip：scale 1 -1），头就朝左。
    //   素材朝右的包反过来转 -90°，.pet-ceil-ccw）；再没有就把 creep 倒过来画（转 180°，脚贴着顶边，crawlPose）。都没有 = 不挂。
    const canHang = () => !!crawlArt('ceiling');
    const hangWait = () => (testOn('ceil') ? between(300, 500) : climbWait());   // 挂着时隔多久看一次要不要沿顶爬（同扒墙的间隔）
    const HANG_CLS = ['pet-ceil-rot', 'pet-ceil-ccw', 'pet-ceil-flip'];
    /** 挂着时画成什么样，头朝 dir */
    function hangLook(dir) {
        const art = crawlArt('ceiling');
        if (art === 'ceiling') { setFacing(dir); return; }
        facing = dir;
        el.dataset.petFacing = dir;
        if (art === 'creep') { crawlPose('top', dir); return; }
        el.classList.remove('pet-flip');
        el.classList.add('pet-ceil-rot');
        el.classList.toggle('pet-ceil-ccw', ART_FACES === 'right');
        const headDefault = ART_FACES === 'left' ? 'right' : 'left';   // 转过去之后头默认朝哪边
        el.classList.toggle('pet-ceil-flip', dir !== headDefault);
    }
    const hangSeq = () => FR.seq(crawlArt('ceiling'));
    function setHang(c) {
        stand = null; cling = null;
        leaveHang();
        leaveCrawl();   // 从墙上翻上来：先摘掉贴墙的旋转（hangLook 再转成贴顶的；有 ceiling 帧的包就不转了）
        delete el.dataset.petWall;
        hang = { kind: c.kind, which: c.which, offX: xy.left - c.left };
        hangUntil = Date.now() + (testOn('ceil') ? 2500 : between(PET_MS.hangMin, PET_MS.hangMax));
        climbFresh = true;   // 刚挂上：很快开始沿顶边爬第一段（同扒墙）
        el.dataset.petLedge = 'ceiling-' + c.kind;
        watchLedge();
    }
    /** 挂着时按顶边现在的位置摆一次；顶边没了（手机收起之类）返回 false */
    function hangOn() {
        const c = ceilingNow(hang, ledgeCtx());
        if (!c) return false;
        const r = range();
        const lo = Math.max(c.left, r.left), hi = Math.min(c.right, r.left + r.width) - size.w;
        setXY(Math.min(Math.max(c.left + hang.offX, lo), Math.max(lo, hi)), hangY(c.y));
        hang.offX = xy.left - c.left;
        noteRatio(xy.left, xy.top);
        return true;
    }
    /** 松手 / 刷新后核对：头顶离顶边够近（且脚下没沿、身侧没墙——调用方先试过那两样）就挂上去 */
    function tryHang() {
        if (!canHang()) return false;
        const c = pickCeiling(listCeilings(ledgeCtx()), centerX(), xy.top, px(PET_MS.wallReach));
        if (!c) return false;
        setHang(c);
        if (!hangOn()) { dropHang(); return true; }
        savePos();
        unheld();
        enterHang();
        return true;
    }
    function enterHang() {
        stopTimer();
        setState('ceiling');
        hangLook(facing);
        draw(hangSeq()[0] ?? 'idle');
        flushWater();
        if (!where || document.hidden) return;
        const wait = climbFresh && !testOn('ceil') ? between(PET_MS.climbFirstMin, PET_MS.climbFirstMax) : hangWait();
        timer = setTimeout(hangTick, Math.max(50, Math.min(wait, hangUntil - Date.now())));
    }
    function hangTick() {
        timer = 0;
        if (!hang) { enterIdle(); return; }
        const now = Date.now();
        if (press || menuOpen()) { touch(); timer = setTimeout(hangTick, 500); return; }
        // 挂够了 / 该睡了（不在顶上睡：先掉下去）
        if (now >= hangUntil || now - lastTouch >= sleepDelay()) { dropHang(); return; }
        if (!reduced() && (testOn('ceil') || climbFresh || Math.random() < PET_MS.hangMoveChance) && hangMove()) return;
        timer = setTimeout(hangTick, Math.max(50, Math.min(hangWait(), hangUntil - now)));
    }
    /** 沿顶边左右爬一小段（到角上掉头）：挂顶那套帧交替，.pet-walk 给 left 加过渡 */
    function hangMove() {
        const seq = hangSeq();
        if (!seq.length || !hang || press || reduced()) return false;
        stopTimer();
        climbFresh = false;
        let dir = Math.random() < 0.5 ? -1 : 1;
        hangLook(dir < 0 ? 'left' : 'right');
        el.style.setProperty('--pet-step-ms', PET_MS.climbFrame + 'ms');
        el.classList.add('pet-walk');
        actCls = 'pet-walk';
        let rest = px(between(PET_MS.climbDistMin, PET_MS.climbDistMax)), k = 0;
        const stepPx = px(PET_MS.climbSpeed) * PET_MS.climbFrame / 1000;
        const step = () => {
            timer = 0;
            if (!hang) { enterIdle(); return; }
            if (rest <= 0) { enterHang(); return; }
            const c = ceilingNow(hang, ledgeCtx());
            if (!c) { dropHang(); return; }
            const r = range();
            const lo = Math.max(c.left, r.left), hi = Math.min(c.right, r.left + r.width) - size.w;
            let x = xy.left + dir * stepPx;
            if (x < lo || x > hi) { dir = -dir; hangLook(dir < 0 ? 'left' : 'right'); x = Math.min(Math.max(x, lo), hi); }
            rest -= stepPx;
            setXY(x, hangY(c.y));
            hang.offX = xy.left - c.left;
            draw(seq[k++ % seq.length]);
            timer = setTimeout(step, PET_MS.climbFrame);
        };
        step();
        return true;
    }
    /**
     * 扒着屏幕 / 窗口的侧边爬到了顶：有机会（hangFromClimb；测试开关 _ceil 必定）翻到顶边上倒挂，头朝离开那面墙的方向。
     * 壳外侧的墙、图标侧面顶上不是顶边，不算。返回 true = 挂上去了（或者挂的时候顶边没了、已经掉下去）
     */
    function hangFromWall(w, t) {
        if ((w.kind !== 'screen' && w.kind !== 'window') || !canHang()) return false;
        if (!(testOn('ceil') || (!climbForTest() && Math.random() < PET_MS.hangFromClimb))) return false;
        const c = pickCeiling(listCeilings(ledgeCtx()), centerX(), t.min - t.over, px(PET_MS.wallReach));
        if (!c) return false;
        stopTimer();
        setXY(xy.left, t.min);
        setHang(c);
        if (!hangOn()) { dropHang(); return true; }
        savePos();
        hangLook(w.side === 'right' ? 'left' : 'right');   // 从右边的墙上来就往左爬
        enterHang();
        return true;
    }
    /** 离开顶边（站上沿 / 扒上墙 / 被拎起 / 松手掉下去）：去掉转着画的样式，朝向照常 */
    function leaveHang() {
        if (!hang) return;
        hang = null;
        leaveCrawl();
        el.classList.remove(...HANG_CLS);
        setFacing(facing);
    }
    /** 从顶上松手掉下去 */
    function dropHang() {
        stopTimer();
        leaveHang();
        delete el.dataset.petLedge;
        watchLedge();
        fall();
        if (!falling && state === 'ceiling') enterIdle();
    }

    // ── 第八步：落地（普通落地 / 从高处掉下来摔一跤）──
    function landAct(height) { landPlay(height > PET_MS.tripFall && FR.own('trip') ? 'trip' : 'land'); }

    // ── 第八步：跳 / 被扔出去（rAF 只在飞的这一段跑，按时间算，不依赖帧率）──
    function stopFlight() {
        if (!flight) return;
        cancelAnimationFrame(flight.raf);
        flight = null;
    }
    /**
     * 待着时跳到附近另一条沿 / 一面墙上（能扒墙才把墙当目标）：只挑水平距离 ≤ jumpMaxX、高度差在 -jumpMaxUp…jumpMaxDown 之间、落点在活动范围里的。
     * 抛物线（比两端里高的那一端再高 jumpArc），空中画 jump（没有借 fall → held）。途中目标没了 → 普通下落；被按住 = 拎起（onDown）。返回 false = 这次没跳
     */
    function tryJump() {
        if (!stand || press || falling || flight || !where || document.hidden || reduced()) return false;
        const ctx = ledgeCtx(), r = range(), cx = centerX(), foot = footY();
        const fits = (x, top) => x >= r.left - 0.5 && x + size.w <= r.left + r.width + 0.5 && top >= r.top - 0.5;
        const targets = [];
        for (const l of listLedges(ctx)) {
            if (l.el === stand.el && l.kind === stand.kind && l.which === stand.which) continue;
            const lx = Math.min(Math.max(cx, l.left + 4), l.right - 4);
            const dx = lx - cx, dy = l.top - foot;
            if (Math.abs(dx) > px(PET_MS.jumpMaxX) || dy < -px(PET_MS.jumpMaxUp) || dy > px(PET_MS.jumpMaxDown) || Math.abs(dx) + Math.abs(dy) < 16) continue;
            const x = lx - size.w / 2, top = l.top - (size.h - footPad);
            if (fits(x, top)) targets.push({ l, x, top });
        }
        if (crawlArt('wall')) {
            for (const w of listWalls(ctx)) {
                const x = w.side === 'left' ? w.x : w.x - size.w;
                const cy = Math.min(Math.max(xy.top + size.h / 2, w.top), w.bottom);
                const top = cy - size.h / 2;
                const dx = x - xy.left, dy = top - xy.top;
                if (Math.abs(dx) > px(PET_MS.jumpMaxX) || dy < -px(PET_MS.jumpMaxUp) || dy > px(PET_MS.jumpMaxDown) || Math.abs(dx) < 8) continue;
                if (fits(x, top)) targets.push({ w, x, top });
            }
        }
        if (!targets.length) return false;
        doJump(targets[Math.floor(Math.random() * targets.length)]);
        return true;
    }
    function doJump(t) {
        stopTimer();
        byUser = false;
        setStand(null);
        setState('jump');
        el.dataset.petJump = t.l ? t.l.kind : 'wall-' + t.w.kind;   // 跳向哪种目标（测试用；落地 / 换状态就摘掉）
        draw('jump');
        setFacing(t.x < xy.left ? 'left' : 'right');
        const x0 = xy.left, y0 = xy.top, x1 = t.x, y1 = t.top;
        const apex = Math.min(y0, y1) - px(PET_MS.jumpArc);
        const yc = 2 * apex - (y0 + y1) / 2;   // 二次贝塞尔的控制点：曲线最高处约在 apex
        const t0 = performance.now();
        // 目标还在不在：沿按 ledgeNow 找、墙按 wallNow 找（聊天室重画也找得回）
        const alive = () => (t.l ? ledgeNow({ kind: t.l.kind, el: t.l.el, def: t.l.def, key: t.l.key ?? null, which: t.l.which }, ledgeCtx()) : wallNow(t.w, ledgeCtx()));
        flight = { kind: 'jump', raf: 0 };
        const frame = now => {
            if (!flight) return;
            const s = Math.min(1, (now - t0) / PET_MS.jumpMs);
            if (!alive()) { stopFlight(); fall(); return; }   // 目标中途没了：普通下落
            setXY(x0 + (x1 - x0) * s, (1 - s) * (1 - s) * y0 + 2 * s * (1 - s) * yc + s * s * y1);
            if (s < 1) { flight.raf = requestAnimationFrame(frame); return; }
            stopFlight();
            const now2 = alive();
            if (!now2) { fall(); return; }
            if (t.l) {
                setStand(t.l); standOn(); savePos(); landPlay('drop');
            } else {
                setCling(t.w); if (!clingOn()) { letGo(); return; }
                savePos(); enterClimb();
            }
        };
        flight.raf = requestAnimationFrame(frame);
    }
    /**
     * 松手时带着水平速度（2026-12-22 晚：没有门槛，见 afterRelease）→ 带着这个初速度飞（上限 physMaxV），按 Shimeji 的积分器（physBody）受重力和阻力；
     * 水平初速度够大（physThrownVx）画 thrown，不然画 fall（没有就按退路借）。不反弹（用户定的：碰到哪就挂在哪）：
     *   · 身体侧边沿运动方向穿过一面墙（WALLS 那些 + 屏幕 / 壳外 / 窗口的左右边），且身体中心在墙的上下范围里 → 能扒墙就当场扒住；没有就停在墙线上、水平速度清零接着落；
     *   · 头顶碰到顶边 → 能挂顶就当场挂上；不能就停在顶上、竖直速度清零接着落；
     *   · 往下运动途中脚从上往下穿过一条沿的上沿就落在上面（地面也是一条沿）；落地走普通落地 / 摔一跤。
     * 最多飞 throwMaxMs，超时转普通下落。
     */
    function throwIt(vx, vy) {
        const cap = px(PET_MS.physMaxV), sp = Math.hypot(vx, vy);
        if (sp > cap) { vx *= cap / sp; vy *= cap / sp; }
        stopTimer();
        setStand(null);
        // 2026-12-22 晚：出手有像样的速度（水平或竖直任一超过 physThrownVx）才算"被扔出去"（画 thrown），不然这次飞行画下落（fall）
        const look = Math.max(Math.abs(vx), Math.abs(vy)) > px(PET_MS.physThrownVx) ? 'thrown' : 'fall';
        setState(look);
        const seq = FR.seq(look);
        draw(seq[0] ?? look);
        if (Math.abs(vx) > 0.01) setFacing(vx < 0 ? 'left' : 'right');
        const ctx0 = ledgeCtx();
        const ledges = listLedges(ctx0);   // 飞的这一两秒里沿、墙基本不动：起飞时量一次
        const walls = listWalls(ctx0);
        let x = xy.left, y = xy.top, last = performance.now(), minFoot = footY();
        const t0 = last;
        const body = physBody(x, y, vx, vy);
        flight = { kind: 'thrown', raf: 0 };
        const frame = now => {
            if (!flight) return;
            const dt = Math.min(100, now - last);
            last = now;
            if (now - t0 > PET_MS.throwMaxMs) { stopFlight(); fall(); return; }
            const r = range();
            const prevFoot = y + size.h - footPad, prevX = x;
            ({ x, y } = body.advance(dt));
            if (seq.length > 1) draw(seq[Math.floor((now - t0) / PET_MS.fallFrame) % seq.length]);
            // 碰墙：往左飞看"在桌宠左边"的墙（side 'left'，桌宠 left 从墙线右边穿到左边），往右反过来
            const cy = y + size.h / 2;
            const dirX = x - prevX;
            const hit = dirX < 0
                ? walls.filter(w => w.side === 'left' && prevX >= w.x - 0.5 && x < w.x && cy >= w.top && cy <= w.bottom).sort((a, b) => b.x - a.x)[0]
                : dirX > 0 ? walls.filter(w => w.side === 'right' && prevX + size.w <= w.x + 0.5 && x + size.w > w.x && cy >= w.top && cy <= w.bottom).sort((a, b) => a.x - b.x)[0] : null;
            if (hit) {
                const hx = hit.side === 'left' ? hit.x : hit.x - size.w;
                if (crawlArt('wall')) {
                    stopFlight();
                    setXY(hx, y);
                    setCling(hit);
                    if (!clingOn()) { letGo(); return; }
                    savePos();
                    enterClimb();
                    return;
                }
                // 扒不住：停在墙线上、水平速度清零，接着按积分器往下落（不是换成另一种下落）
                x = hx; body.vx = 0; body.moveTo(x, y);
            }
            // 活动范围的左右边（正常情况下上面那面屏幕 / 窗口的墙已经接住了；兜底：停在边上、水平速度清零）
            const maxX = r.left + Math.max(0, r.width - size.w);
            if (x < r.left || x > maxX) { x = Math.min(Math.max(x, r.left), maxX); body.vx = 0; body.moveTo(x, y); }
            // 碰顶：能挂就挂（canHang）；不能就停在顶上、竖直速度清零接着落
            if (body.vy < 0 && y < r.top) {
                const c = canHang() ? pickCeiling(listCeilings(ledgeCtx()), x + size.w / 2, r.top, px(PET_MS.wallReach)) : null;
                if (c) {
                    stopFlight();
                    setXY(x, r.top);
                    setHang(c);
                    if (!hangOn()) { dropHang(); return; }
                    savePos();
                    hangLook(body.vx < 0 ? 'left' : 'right');
                    enterHang();
                    return;
                }
                y = r.top; body.vy = 0; body.moveTo(x, y);
            }
            const foot = y + size.h - footPad;
            minFoot = Math.min(minFoot, foot);
            if (foot > prevFoot) {   // 这一帧在往下走
                const cx = x + size.w / 2;
                const l = ledges.find(q => cx >= q.left && cx <= q.right && prevFoot <= q.top + 0.5 && foot >= q.top);
                if (l) {
                    stopFlight();
                    setXY(x, l.top - (size.h - footPad));
                    setStand(l);
                    if (!standOn()) { fall(); return; }
                    savePos();
                    landAct(l.top - minFoot);
                    return;
                }
                if (foot > r.top + r.height + size.h) { stopFlight(); placeByRatio(); fall(); return; }   // 兜底：哪条沿都没接住
            }
            setXY(x, y);
            flight.raf = requestAnimationFrame(frame);
        };
        flight.raf = requestAnimationFrame(frame);
    }

    // ── 第八步：拎着时跟着手甩（弹簧 + 阻尼），手不动时衰减成小摇晃；rAF 只在拎着的这一段跑 ──
    function startSwing() {
        stopSwing();
        if (reduced()) return;
        const t0 = performance.now();
        swing = { raf: 0, angle: 0, vel: 0, vx: 0, lastX: null, lastT: 0, last: t0, t0 };
        const frame = now => {
            if (!swing) return;
            const dt = Math.min(40, now - swing.last);
            swing.last = now;
            swing.vx *= Math.exp(-dt / 120);   // 手停下来：速度很快衰减
            // 支点在头顶：rotate 正角度 = 脚往左摆。手往右甩（vx > 0）时身子落在后面 = 脚往左 = 正角度（和手的方向相反）
            const target = Math.max(-PET_MS.swingMax, Math.min(PET_MS.swingMax, swing.vx * PET_MS.swingGain));
            const acc = -PET_MS.swingSpring * (swing.angle - target) - PET_MS.swingDamp * swing.vel;
            swing.vel += acc * dt;
            swing.angle = Math.max(-PET_MS.swingMax, Math.min(PET_MS.swingMax, swing.angle + swing.vel * dt));
            const sway = PET_MS.swaySmall * Math.sin((now - swing.t0) * 2 * Math.PI / PET_MS.swayPeriod);
            canvas.style.rotate = `${Math.max(-PET_MS.swingMax, Math.min(PET_MS.swingMax, swing.angle + sway)).toFixed(2)}deg`;   // 加上小摇晃也不超过 ±swingMax
            swing.raf = requestAnimationFrame(frame);
        };
        swing.raf = requestAnimationFrame(frame);
    }
    /** 拖动时喂手的位置：算水平速度（像素 / 毫秒，平滑一下） */
    function feedSwing(x, t) {
        if (!swing) return;
        if (swing.lastX !== null && t > swing.lastT) swing.vx = swing.vx * 0.5 + 0.5 * (x - swing.lastX) / Math.max(4, t - swing.lastT);
        swing.lastX = x; swing.lastT = t;
    }
    function stopSwing() {
        if (swing) cancelAnimationFrame(swing.raf);
        swing = null;
        canvas.style.rotate = '';
        if (!canvas.getAttribute('style')) canvas.removeAttribute('style');
    }
    /** 不再被拎着（松手 / 挣脱 / 落到沿上 / 被别的动作接管）：摘掉拎起的样子、停掉甩动和挣扎计时 */
    function unheld() {
        // 只在真挂着时才摘：classList.remove 摘一个本来没有的 class 也会重写一遍 class 属性（多出一条没意义的属性变化）
        for (const c of ['pet-held', 'pet-struggle']) if (el.classList.contains(c)) el.classList.remove(c);
        stopSwing();
        clearTimeout(escapeTimer); escapeTimer = 0;
    }

    // ── 第八步：挣扎逃脱——被拎着连续 escapeMin–escapeMax → 画 struggle、快速小抖 struggle 毫秒 → 自己挣脱，从当前位置按"松手"处理 ──
    function armEscape() {
        clearTimeout(escapeTimer);
        escapeTimer = setTimeout(startStruggle, testOn('escape') ? 1200 : between(PET_MS.escapeMin, PET_MS.escapeMax));
    }
    function startStruggle() {
        escapeTimer = 0;
        if (!press?.drag) return;
        setState('struggle');
        draw('struggle');
        el.classList.add('pet-struggle');
        escapeTimer = setTimeout(escape, testOn('escape') ? 600 : PET_MS.struggle);
    }
    /** 挣脱：结束这次拖动（放掉指针捕获，之后这根手指 / 鼠标键再动也不带着它走），按松手处理（不算扔） */
    function escape() {
        escapeTimer = 0;
        const p = press;
        if (!p?.drag) return;
        press = null;
        try { el.releasePointerCapture(p.id); } catch { /* 已经放了 */ }
        afterRelease(false);
    }
    /**
     * 拎着的松开了（手松开 / 挣脱）。2026-12-22 晚改成 Shimeji 那样：没有"够快才算扔"的门槛，任何一次松手都带着手的速度（像素 / 拍）进积分器。
     *   手几乎没动（低于 physSnapV）时才先看 吸附 → 扒墙 → 挂顶（不然轻轻一甩总被吸回脚下的沿）；都没有就带着这点速度落 / 飞。
     */
    function afterRelease(canThrow) {
        rub.sum = 0;   // 松手不算蹭的开始：清零，并在 rubAfterDrop 之内不累计（见 onMove）
        noRubUntil = Date.now() + PET_MS.rubAfterDrop;
        unheld();
        byUser = true;   // 这次落下是用户放的（落到图标上会很快开吃，见 landPlay）
        const v = canThrow ? releaseVelocity() : { vx: 0, vy: 0 };
        samples = [];
        const slow = Math.hypot(v.vx, v.vy) < PET_MS.physSnapV;
        // 第六步：脚下没沿时，左右边贴着一面墙（且包里有 creep / climb）就扒上去；下落途中不抓墙（只在松手这一刻判断）；第八步：再看顶边
        if (slow && trySnap()) { savePos(); landPlay('drop'); return; }
        if (slow && (tryCling() || tryHang())) return;
        if (Math.hypot(v.vx, v.vy) < 0.05) { fall(); return; }   // 一点都没动：直着落到正下方的沿
        throwIt(v.vx, v.vy);   // 带着手速飞（往上扔能碰顶挂上、往下扔路过的沿能接住，都在 throwIt 里）
    }
    /**
     * 松手时手的速度（像素 / 拍）。2026-12-22 晚（用户：短距离一甩会直接掉落）：对短促的甩动友好——
     *   看松手前 physSample 毫秒里的相邻样本（按下那一点、拖动中的每一下、松手那一点），每一对各算一个速度，取最大的那个
     *   （不按整段平均：整段很短、样本少，或最后一下隔得久，都不会被拉成接近 0）。每一对的时间差至少按 physMinDt 算（防两下挨太近算出离谱的值）。
     *   松手前停住超过 physSample = 速度 0（直着落）。减少动态、测试开关 nothrow（= 松手时初速度按 0 算）= 0。
     */
    function releaseVelocity() {
        const zero = { vx: 0, vy: 0 };
        if (reduced() || testCookie('smalltalk_test_pet_nothrow=1') || samples.length < 2) return zero;
        const now = performance.now();
        let best = zero, bestS = 0;
        for (let i = 1; i < samples.length; i++) {
            const a = samples[i - 1], b = samples[i];
            if (now - b.t > PET_MS.physSample) continue;
            const dt = Math.max(PET_MS.physMinDt, b.t - a.t);
            const v = { vx: (b.x - a.x) / dt * PET_MS.physTick, vy: (b.y - a.y) / dt * PET_MS.physTick };
            const s = Math.hypot(v.vx, v.vy);
            if (s > bestS) { best = v; bestS = s; }
        }
        return best;
    }

    // ── 啃（第三步起；2026-12-22 晚改名「啃」gnaw，和「吃」eat 分开）：纯假象 ──
    // 硬规矩：只给那个元素放 Web Animations 的 mask（不走 CSS 的 animation / transition 属性，不和主题、聊天室自己的动画抢同一个属性）+ 一个标记 class；
    //   不删节点、不改存储、不动消息、不发请求；mask 不影响点击命中，被啃掉的图标照样能点开应用（不用 visibility / pointer-events）。
    //   复原 = anim.cancel() + 去掉 class / data-pet-gone：元素上不留任何东西。元素被重画掉 / 拿走就当已复原（只清自己的定时器和观察）。
    //
    // 三个阶段（2026-12-22 夜，用户定的；契约 types.js「补记：桌宠啃的三个阶段」）：先有牙印 → 一点点碎 → 最后消失，缺口一直在嘴边。
    //   · 牙印：第一口只在嘴咬住的地方缺 PET_GNAW_MARK 那几个小凹口；
    //   · 一点点碎：元素按 gnawCell 像素一格分块，之后每口切掉离嘴最近的一批（离嘴的距离 + 每格固定的一点随机 = 边缘参差），所以缺口从牙印往外长；
    //     咬下去的那半拍身子朝缺口探一下；嘴边啃空了就在下一口之前沿着上边挪一小步（gnawShift）；
    //   · 消失：最后一口全没 → 这个元素在长回来之前不再算沿 / 墙（data-pet-gone，pet-ledges.js gone 认它），桌宠从上面掉下去，落稳后背过身。
    //   被打断（离开 state gnaw 就算，见 setState）：停在碎到一半的样子、仍算沿，过 eatRegrow 再长回来（haltEaten）。
    //   mask 是现画的一张和元素一样大的位图（硬边），每口换一张 data URL。减少动态：没有牙印、不探头不挪步，一口就没 / 一次回来。
    // 被啃的那个（eaten）里记着：
    //   phase  'bite' 正在啃 | 'rest' 不啃了（被打断 / 啃完），等着长回来或正在长；
    //   bitten 真咬下去过没有（没有就不算冷却）；
    //   cuts   每一口之后一共切掉了几格（第一口的牙印不占格子 = 0）。长回来就是把它从后往前退，所以碎到哪一步都能照原路长回去。

    /** 把元素分成格子，顺序还没定（切到哪一批由那一口时嘴在哪决定，见 gnawCut）。jit = 这一格固定的随机抖动 */
    function gnawPlan(box) {
        const r = box.getBoundingClientRect();
        const W = Math.max(1, Math.ceil(r.width)), H = Math.max(1, Math.ceil(r.height));
        let cs = Math.max(4, Math.round(Math.min(W, H) / Math.max(1, Math.round(Math.min(W, H) / PET_MS.gnawCell))));
        // 格子总数封顶：先按面积估一个够大的边长，再补上边上不满一格的那些
        cs = Math.max(cs, Math.floor(Math.sqrt(W * H / PET_MS.gnawCellsMax)));
        while (Math.ceil(W / cs) * Math.ceil(H / cs) > PET_MS.gnawCellsMax) cs++;
        const cols = Math.max(1, Math.ceil(W / cs)), rows = Math.max(1, Math.ceil(H / cs));
        const cells = [];
        for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) cells.push({ x, y, jit: Math.random() * PET_MS.gnawJitter });
        return { W, H, cs, cells, gone: 0, mark: null };   // cells 的前 gone 个 = 已经切掉的（按切掉的先后）；mark = 牙印左上角 {x, y}
    }
    const markW = () => PET_GNAW_MARK[0].length * PET_MS.gnawTooth;
    /**
     * 嘴离桌宠元素左边多远（显示像素）：从 gnaw 咬合那一帧（最后一帧；没有 gnaw 就是按退路借来的那帧）的身体轮廓里量，不让用户标。
     *   取身体下半截（耳朵、翘起的尾巴尖多半在上半截，不算）朝向那一侧的边，再往里 gnawMouthIn 个身宽；画布翻转时左右对调。
     *   量不出来（bodyBox 给 null）= 整块画布当身体，也就是朝向那侧的下角附近。
     */
    function mouthX(flip = el.classList.contains('pet-flip')) {
        const b = lowerBody(FR.seq('gnaw').at(-1) ?? 'idle');
        const inset = (b.r - b.l) * PET_MS.gnawMouthIn;
        const x = (ART_FACES === 'left' ? b.l + inset : b.r - inset) * (size.w / FR.w);
        return flip ? size.w - x : x;
    }
    /** 嘴在被啃的元素里的位置：左右 = mouthX；上下 = 它站着的那条上沿（脚踩着哪、低下头就咬到哪）。夹在元素里 */
    function mouthAt(shift = 0) {
        const r = eaten.box.getBoundingClientRect(), { W, H } = eaten.plan;
        return { x: Math.min(Math.max(xy.left + shift + mouthX() - r.left, 0), W), y: Math.min(Math.max(footY() - r.top, 0), H) };
    }
    /** 一格的中心离 m 多远（像素）。behind = 在嘴后面（身子底下那一侧）的左右距离乘几倍 */
    const cellDist = (plan, q, m, behind = 1) => {
        const dx = (q.x + 0.5) * plan.cs - m.x;
        return Math.hypot(dx * ((facing === 'left') === (dx > 0) ? behind : 1), (q.y + 0.5) * plan.cs - m.y);
    };
    /**
     * 切掉离嘴最近的 count 格；返回这一批的中心（探头朝那边探），一格都没切 = null。
     * 身子底下那一侧的算远一点（gnawBehind）：缺口先往身前和下面长，脚下的上边留到后面，它一边啃一边往后退（gnawShift），不会早早就悬空站着
     */
    function gnawCut(count, m) {
        const { plan } = eaten;
        const rest = plan.cells.splice(plan.gone);
        const far = q => cellDist(plan, q, m, PET_MS.gnawBehind) / plan.cs + q.jit;
        rest.sort((a, b) => far(a) - far(b));
        plan.cells.push(...rest);
        const cut = rest.slice(0, count);
        plan.gone += cut.length;
        if (!cut.length) return null;
        const mean = k => (cut.reduce((s, q) => s + q[k], 0) / cut.length + 0.5) * plan.cs;
        return { x: mean('x'), y: mean('y') };
    }
    /**
     * 下一口之前要不要挪一小步（返回挪多少像素，0 = 不挪）：嘴边（一格半以内）还有没啃的就不挪；啃空了就在 ±gnawStep 里挑
     * "离没啃的最近"的位置，一样近挑挪得少的。挪过去之后身子底下得还有没被啃掉的上沿、中心不出这条沿——不能悬空，找不到这样的位置就不挪。
     * 眼下身子底下已经全空了（长气泡：一口有好几十像素宽），就放宽到 ±gnawStepFar，先挪到有东西垫着的地方。
     */
    function gnawShift() {
        const { plan, box } = eaten, rest = plan.cells.slice(plan.gone);
        const l = ledgeNow(stand, ledgeCtx());
        if (!rest.length || !l) return 0;
        // 循环求最小值：Math.min(...几万个) 会爆栈
        const near = s => { const m = mouthAt(s); let d = Infinity; for (const q of rest) d = Math.min(d, cellDist(plan, q, m)); return d; };
        let best = 0, bestD = near(0);
        if (bestD <= plan.cs * 1.5) return 0;
        const left0 = xy.left - box.getBoundingClientRect().left;
        const b = lowerBody(FR.seq('gnaw').at(-1) ?? 'idle'), kx = size.w / FR.w;
        const [bl, br] = el.classList.contains('pet-flip') ? [size.w - b.r * kx, size.w - b.l * kx] : [b.l * kx, b.r * kx];
        const row = Math.min(Math.floor(mouthAt().y / plan.cs), Math.ceil(plan.H / plan.cs) - 1);   // 脚踩着的那一行格子（不超过最后一行）
        const top = rest.filter(q => q.y === row);
        const held = s => top.some(q => q.x * plan.cs >= left0 + s + bl - 1 && (q.x + 1) * plan.cs <= left0 + s + br + 1);   // 至少整整一格垫在身子底下
        const hanging = !held(0);
        if (hanging) bestD = Infinity;
        const lim = walkRange(l), max = Math.round(px(hanging ? PET_MS.gnawStepFar : PET_MS.gnawStep));
        for (let a = 1; a <= max; a++) {
            for (const s of [-a, a]) {
                if (xy.left + s < lim.min || xy.left + s > lim.max || !held(s)) continue;
                const d = near(s) + (hanging ? a * 0.3 : 0);
                if (d < bestD - 0.5) { best = s; bestD = d; }
            }
        }
        return best;
    }
    /** 开始啃之前把嘴对到东西上：嘴（连牙印）伸在它外面就先试试转过身，还不行就往里挪；返回要挪的像素 */
    function gnawAim() {
        const r = eaten.box.getBoundingClientRect(), l = ledgeNow(stand, ledgeCtx());
        // 圆角也让开大半：牙印落在圆角外面的那半截本来就是空的，看着就不像牙印了
        const round = parseFloat(getComputedStyle(eaten.box).borderTopLeftRadius) || 0;
        const half = Math.min(markW() / 2 + round * 0.6, r.width / 2);
        const off = flip => { const x = xy.left + mouthX(flip); return x < r.left + half ? r.left + half - x : x > r.right - half ? r.right - half - x : 0; };
        const flip = el.classList.contains('pet-flip');
        if (Math.abs(off(!flip)) < Math.abs(off(flip))) setFacing(facing === 'left' ? 'right' : 'left');
        const want = off(el.classList.contains('pet-flip'));
        if (!want || !l) return 0;
        const lim = walkRange(l);
        return Math.min(Math.max(xy.left + want, lim.min), lim.max) - xy.left;
    }
    /** 啃着的时候沿着上边挪一小步（借走路那条 left 过渡，时长 ms；下一拍摘掉，见 gnaw）。stand.offX 跟着改，不然跟随沿的重量会把它拉回去 */
    function gnawMove(s, ms) {
        if (!s) return;
        el.style.setProperty('--pet-step-ms', ms + 'ms');
        el.classList.add('pet-walk');
        actCls = 'pet-walk';
        setXY(xy.left + s, xy.top);
        const l = ledgeNow(stand, ledgeCtx());
        if (l) stand.offX = xy.left - l.left;
        noteRatio(xy.left, xy.top); savePos();
    }
    /** 探头：嘴在 m，身子朝 to（都是元素里的点）探 gnawNod 像素；不给 to = 收回来。写在画布的 translate 上（翻转用的是 scale，互不相干） */
    function gnawNod(m, to) {
        if (!to) { canvas.style.translate = ''; if (!canvas.getAttribute('style')) canvas.removeAttribute('style'); return; }
        const dx = to.x - m.x, dy = Math.max(to.y - m.y, 1), k = px(PET_MS.gnawNod) / Math.hypot(dx, dy);   // 总是往下探：东西在脚下
        canvas.style.translate = `${(dx * k).toFixed(1)}px ${(dy * k).toFixed(1)}px`;
    }
    /** 按 plan 现在的样子（切掉了哪些格、牙印在哪）画一张 mask 挂上去；上一张的动画撤掉 */
    function setMask() {
        if (!eaten) return;
        const { plan, box } = eaten;
        const c = document.createElement('canvas');
        c.width = plan.W; c.height = plan.H;
        const g = c.getContext('2d');
        g.fillStyle = '#000';
        for (let i = plan.gone; i < plan.cells.length; i++) { const q = plan.cells[i]; g.fillRect(q.x * plan.cs, q.y * plan.cs, plan.cs, plan.cs); }
        const u = PET_MS.gnawTooth;
        if (plan.mark) PET_GNAW_MARK.forEach((line, y) => [...line].forEach((ch, x) => { if (ch === '#') g.clearRect(plan.mark.x + x * u, plan.mark.y + y * u, u, u); }));
        try { eaten.anim?.cancel(); } catch { /* 元素已经没了 */ }
        const m = `url("${c.toDataURL('image/png')}")`;
        // 首尾两个关键帧写成一样的：只写一个时起点是"没有 mask"，每换一张都会闪一帧完好的样子
        const k = { maskImage: m, webkitMaskImage: m, maskSize: '100% 100%', webkitMaskSize: '100% 100%', maskRepeat: 'no-repeat', webkitMaskRepeat: 'no-repeat' };
        eaten.anim = box.animate([k, k], { duration: 1, fill: 'forwards' });
        box.setAttribute('data-pet-bitten', `${plan.gone}/${plan.cells.length}`);   // 只给测试看：切掉几格 / 总几格（只有牙印 = 0/总数）
    }
    function gnaw() {
        const box = ledgeBox(stand);
        const id = edibleHere();
        if (!box || typeof box.animate !== 'function' || !id) { enterIdle(); return; }
        stopTimer();
        setState('gnaw');
        startEaten(box, id);
        speak('eat', PET_MS.eatTalkChance);
        const seq = FR.seq('gnaw');
        const still = reduced();
        const n = still ? 1 : PET_MS.gnawBites;
        const half = Math.round(PET_MS.eatBite / 2);
        const total = eaten.plan.cells.length;
        const per = Math.ceil(total / Math.max(1, n - 1));   // 第一口是牙印，格子由后面几口分
        let i = 0;
        // 一口两拍：偶数拍 = 抬头张嘴（该挪的这时候挪），奇数拍 = 咬下去，同一拍少一块
        const step = () => {
            timer = 0;
            if (!eaten) { enterIdle(); return; }   // 中途被复原（元素重画掉、桌面拖动……）
            if (i >= n * 2) { flash('flower'); afterGnaw(); return; }   // 吃饱了开心（开心是花）；啃完掉下去、落稳后背过身
            if (i % 2 === 0) {
                gnawNod();
                if (!still) gnawMove(i ? gnawShift() : gnawAim(), half);
            } else {
                if (actCls === 'pet-walk') { el.classList.remove('pet-walk'); actCls = null; }
                const k = (i + 1) / 2, { plan } = eaten, m = mouthAt();
                let to = null;
                if (k >= n) to = gnawCut(total, m);   // 最后一口：剩下的全没
                else if (k === 1) {
                    const w = markW(), x = Math.min(Math.max(m.x - w / 2, 0), Math.max(0, plan.W - w));
                    plan.mark = { x: Math.round(x), y: Math.round(m.y) };
                    to = { x: x + w / 2, y: m.y + PET_GNAW_MARK.length * PET_MS.gnawTooth };
                } else to = gnawCut(per, m);
                eaten.bitten = true;
                eaten.cuts.push(plan.gone);
                setMask();
                if (!still) gnawNod(m, to);
            }
            draw(seq[i % seq.length]);
            i++;
            timer = setTimeout(step, half);
        };
        step();
    }
    /** 啃完：被啃的东西不再算沿（data-pet-gone），从它上面掉下去；落稳了再背过身（play 的落地动作播完时看 backAfterLand） */
    function afterGnaw() {
        if (eaten) { eaten.box.setAttribute('data-pet-gone', '1'); restEaten(); }
        backAfterLand = true;
        fall();
        if (!falling && !flight && !timer) { backAfterLand = false; enterBack(); }   // 没真掉（正下方的沿就在脚下）：原地背过身
    }
    /**
     * 啃到一半不啃了（被拎走 / 点 / 蹭 / 开菜单 / 来消息……：setState 发现离开了 gnaw 就调）：已经切掉的留着、剩下的完好、不再继续碎；
     * 没有 data-pet-gone，所以它仍是一条沿，能站回去。还一口都没咬下去 = 什么都没发生，直接收拾掉（也不算冷却）。啃完的（phase 已是 'rest'）不归这里管
     */
    function haltEaten() {
        if (eaten?.phase !== 'bite') return;
        if (!eaten.cuts.length) restoreEaten(); else restEaten();
    }
    /** 从现在起过 eatRegrow 开始长回来 */
    function restEaten() {
        eaten.phase = 'rest';
        clearTimeout(eaten.timer);
        eaten.timer = setTimeout(regrowEaten, eatForTest() ? 3000 : PET_MS.eatRegrow);
    }
    function startEaten(box, id) {
        restoreEaten();   // 同一时间只有一个残缺的：上一个还没长回来就当场复原
        box.classList.add('pet-eaten');
        // 盯着它所在的桌面格子 / 聊天滚动框：桌面进入拖动、元素被重画掉 → 立刻复原
        const root = box.closest('.ph-grid') || box.closest('.ph-chat-msgs') || box.parentNode;
        const mo = new MutationObserver(checkEaten);
        if (root) mo.observe(root, { attributes: true, attributeFilter: ['class'], subtree: true, childList: true });
        eaten = { box, id, anim: null, mo, plan: gnawPlan(box), phase: 'bite', cuts: [], bitten: false, timer: 0 };
    }
    function checkEaten() {
        const b = eaten?.box;
        if (b && (!b.isConnected || b.closest('.ph-desk-dragging, .ph-desk-lifted'))) restoreEaten();
    }
    /** 长回来：把每一口反着退回去（最后被啃的先长，往牙印收，最后牙印也没了），走完就彻底复原。碎到一半的从它碎到的那一步开始退 */
    function regrowEaten() {
        if (!eaten) return;
        const { box, plan, cuts } = eaten;
        box.classList.remove('pet-eaten');
        box.classList.add('pet-regrow');
        const gap = PET_MS.regrow / (reduced() ? 1 : PET_MS.gnawBites);
        const step = () => {
            if (!eaten) return;
            cuts.pop();
            if (!cuts.length) { restoreEaten(); return; }
            plan.gone = cuts.at(-1);
            setMask();
            eaten.timer = setTimeout(step, gap);
        };
        step();
    }
    /** 立刻复原（离开手机 / 锁屏 / 桌面拖动 / 脚下的沿没了 / 收起或换掉桌宠 / 要啃下一个 / 长回来走完）；之后这个东西冷却 gnawCooldown 毫秒不再被啃 */
    function restoreEaten() {
        if (!eaten) return;
        const { box, anim, mo, timer: t, id, bitten } = eaten;
        eaten = null;
        clearTimeout(t);
        mo.disconnect();
        try { anim?.cancel(); } catch { /* 元素已经没了 */ }
        box.classList.remove('pet-eaten', 'pet-regrow');
        box.removeAttribute('data-pet-gone');
        box.removeAttribute('data-pet-bitten');
        if (!box.getAttribute('class')) box.removeAttribute('class');
        if (id && bitten) cooldown.set(id, Date.now() + PET_MS.gnawCooldown);   // 真咬过才冷却
    }

    // ── 带字的气泡（第三步，规矩见文件顶上导出的 say）──
    function sayIt(text, { ms } = {}) {
        if (dead || !where) return false;
        let t = String(text ?? '').replace(/\s+/g, ' ').trim();
        if (!t) return false;
        const chars = [...t];
        if (chars.length > PET_MS.sayMaxChars) t = chars.slice(0, PET_MS.sayMaxChars).join('') + '…';
        const n = [...t].length;
        const dur = Number.isFinite(ms) && ms > 0 ? ms : Math.min(PET_MS.sayMax, Math.max(PET_MS.sayMin, PET_MS.sayBase + PET_MS.sayPerChar * n));
        sayEl.textContent = t;
        sayEl.hidden = false;
        el.dataset.petSay = '1';
        syncBubble();
        placeSay();
        clearTimeout(sayTimer);
        sayTimer = setTimeout(hideSay, dur);
        return true;
    }
    function hideSay() {
        clearTimeout(sayTimer); sayTimer = 0;
        if (sayEl.hidden) return;
        sayEl.hidden = true;
        sayEl.textContent = '';
        delete el.dataset.petSay;
        syncBubble();
    }
    /** 摆带字气泡：头顶正中，左右夹在活动范围里（留 6px），头顶放不下就放脚下；最宽 = min(240, 范围宽 - 16)。坐标相对桌宠元素 */
    function placeSay() {
        if (sayEl.hidden || !where) return;
        const r = range();
        sayEl.style.maxWidth = Math.max(80, Math.min(240, r.width - 16)) + 'px';
        const w = sayEl.offsetWidth, ht = sayEl.offsetHeight;
        let left = xy.left + size.w / 2 - w / 2;
        left = Math.max(r.left + 6, Math.min(left, r.left + r.width - 6 - w));
        let top = xy.top - ht - 4;
        if (top < r.top + 4) top = xy.top + size.h + 4;
        sayEl.style.left = Math.round(left - xy.left) + 'px';
        sayEl.style.top = Math.round(top - xy.top) + 'px';
    }

    /** 自己待着时的一小串帧（眨眼、摆尾、抖耳）：状态仍是 idle，放完接着待着 */
    function runMini(steps) {
        let i = 0;
        const step = () => {
            if (i >= steps.length) { draw(restFrame()); idleTick(); return; }
            const [f, ms] = steps[i++];
            draw(f);
            timer = setTimeout(step, ms);
        };
        step();
    }

    /** 睡：sleep 的几帧轮着放（狐狸 sleep1 ↔ sleep2 = 一起一伏；只有一帧就静止；没有就画 idle）。fresh = 刚睡着那一下（不是回到前台接着睡）：有机会说一句 sleep */
    function enterSleep(fresh = false) {
        stopTimer();
        setState('sleep');
        const seq = FR.seq('sleep');
        let k = 0;
        draw(seq[0] ?? 'idle');
        if (fresh) speak('sleep', PET_MS.sleepTalkChance);
        if (seq.length < 2 || reduced() || !where || document.hidden) return;
        // 每次换帧顺手核一下头顶的 zzz（「减少动态」中途切换而浏览器没发 change 时，下一帧也会换成静止的；没变就什么都不做）
        const tick = () => { k = (k + 1) % seq.length; draw(seq[k]); syncBubble(); timer = setTimeout(tick, PET_MS.sleepFrame); };
        timer = setTimeout(tick, PET_MS.sleepFrame);
    }

    // ── 被碰 ──
    /**
     * 点一下（第四步追加，用户定的手势）：= 摸摸（happy、冒 ♥、有 pet 语录就按概率说一句）；2 秒内连点 ≥ 4 下 = 生气；睡着时点一下 = 弄醒（wake：吓一跳 + ?）。
     * 原来"点一下 = 吓一跳"取消了，startled 只留给被弄醒、来新消息、落地
     */
    function tap() {
        touch();
        const now = Date.now();
        taps = taps.filter(t => now - t < PET_MS.tapWindow);
        taps.push(now);
        if (taps.length >= PET_MS.angryTaps) { taps = []; play('angry'); return; }
        if (state === 'angry') { play('angry'); return; }   // 生气时再戳：气得更久
        if (state === 'sleep') { play('wake'); speak('wake', PET_MS.wakeTalkChance); return; }
        petted();
    }
    /** 被摸了（点一下 / 鼠标来回蹭） */
    function petted() {
        // 2026-12-22：背过身时被摸只冒花、不转过来（姿势和计时都不变）
        if (state === 'back') { flash('flower'); speak('pet', PET_MS.petTalkChance); return; }
        play('happy');
        speak('pet', PET_MS.petTalkChance);
    }

    function startHeld() {
        stopTimer();
        transient = null;
        bite = null;
        backAfterLand = false;
        leaveHang();   // 从顶上被拎下来（第八步）
        setState('held');
        draw('held');
        el.classList.add('pet-held');
        startSwing();   // 第八步：跟着手甩（减少动态时不甩）
        armEscape();    // 第八步：拎太久会挣扎、挣脱
        haptic('lift');
    }

    // ── 位置 ──
    /** 活动范围：'phone' = 手机壳的矩形；'win' = 整个窗口 */
    function range() {
        const ph = document.getElementById('phone');
        if (where === 'phone' && ph) return ph.getBoundingClientRect();
        return { left: 0, top: 0, width: innerWidth, height: innerHeight };
    }
    function resize() {
        const wide = matchMedia(WIDE).matches;
        let k;
        if (FR.kind === 'images') {
            // 图片包：按高度缩放到 PET_IMG_SIZE（宽不超过高的 maxAspect 倍）。导入时勾了「像素风」（记录 pixel: true）一律 pixelated；
            //   没勾的：放大到 pixelatedFrom 倍以上的小图也当像素画，否则平滑缩放（.pet-smooth）
            const t = wide ? PET_IMG_SIZE.wide : PET_IMG_SIZE.narrow;
            k = Math.min(t / FR.h, t * PET_IMG_SIZE.maxAspect / FR.w);
            canvas.classList.toggle('pet-smooth', !FR.pixel && k < PET_IMG_SIZE.pixelatedFrom);
            el.classList.toggle('pet-pixel', FR.pixel);
        } else {
            // 格子包：按格子数取整数倍放大（像素不糊）
            const target = wide ? SIZE_WIDE : SIZE_NARROW;
            k = Math.max(1, Math.round(target / Math.max(FR.w, FR.h)));
        }
        // 2026-12-22：每只的大小倍数（pet-prefs.js petScaleOf，编辑弹框的「大小」）。乘上之后格子包不一定是整数倍了：
        //   照旧 pixelated（像素边缘可能一格宽一格窄，不强求整数倍）。距离类的常量（贴沿、扒墙、走 / 爬 / 跳）也按它放大（见 px）
        scale = petScaleOf(petId);
        k *= scale;
        size = { w: Math.round(FR.w * k), h: Math.round(FR.h * k) };
        footPad = Math.round((FR.h - 1 - footRow) * k);
        el.style.width = size.w + 'px';
        el.style.height = size.h + 'px';
        el.dataset.petFoot = String(footPad);   // 测试用：脚底 = 元素底边 - 这个数
        updateHit();   // 显示大小变了：点击范围按新大小重拼
    }
    /** 真正写行内样式（取整到像素） */
    function setXY(left, top) {
        xy = { left: Math.round(left), top: Math.round(top) };
        el.style.left = xy.left + 'px';
        el.style.top = xy.top + 'px';
        placeSay();
    }
    /** 屏幕上的 (left, top) 换成当前范围里的比例（夹在 0–1），记进这种范围的那一份 */
    function noteRatio(left, top) {
        if (!where) return;
        const r = range();
        const spanX = Math.max(0, r.width - size.w), spanY = Math.max(0, r.height - size.h);
        const cl = (v, s) => (s ? Math.min(Math.max(v, 0), s) / s : 0);
        posBy[where] = { x: cl(left - r.left, spanX), y: cl(top - r.top, spanY) };
    }
    /** 左右夹在范围里（站在沿上时只夹左右：沿在范围顶上时头可以探出去一点） */
    function clampX(left) {
        const r = range();
        return Math.min(Math.max(left, r.left), r.left + Math.max(0, r.width - size.w));
    }
    /**
     * 摆位置：站在沿上 = 跟着沿（沿没了就掉）；没站着（刚出来 / 被拎着时不显示了）= 按这种范围记下的比例摆，再核对脚下（scheduleSettle：有沿站上去、没有就掉）。
     * 正在掉的时候不动（transition 在走；落地时会再摆一次）
     */
    function place() {
        if (!where || falling) return;
        if (stand || cling || hang) { holdCheck(); return; }
        if (flight) return;   // 跳 / 被扔着：rAF 自己在摆
        placeByRatio();
        scheduleSettle();
    }
    /** 按这种范围记下的比例摆（窗口 / 手机尺寸变了自然夹回范围内） */
    function placeByRatio() {
        const r = range();
        const p = posBy[where] ?? DEFAULT_POS;
        setXY(r.left + p.x * Math.max(0, r.width - size.w), r.top + p.y * Math.max(0, r.height - size.h));
    }
    /** 拖动中：跟手，夹在范围里，同时算出新的比例 */
    function moveTo(left, top) {
        const r = range();
        const spanX = Math.max(0, r.width - size.w), spanY = Math.max(0, r.height - size.h);
        const x = Math.min(Math.max(left - r.left, 0), spanX), y = Math.min(Math.max(top - r.top, 0), spanY);
        setXY(r.left + x, r.top + y);
        noteRatio(xy.left, xy.top);
    }
    function savePos() {
        const r4 = p => p && { x: Math.round(p.x * 10000) / 10000, y: Math.round(p.y * 10000) / 10000 };
        const v = { ...r4(posBy.phone) };
        if (posBy.win) v.w = r4(posBy.win);
        try { localStorage.setItem(PET_POS_KEY, JSON.stringify(v)); } catch { /* 存不了：这次页面里照样在新位置 */ }
    }

    // ── 沿：站上去、跟着、掉下来（沿的种类和量法在 pet-ledges.js）──
    /** 量沿要的上下文：手机壳矩形（手机开着且过了锁屏才给）、范围是不是整个窗口 */
    function ledgeCtx() {
        const ph = document.getElementById('phone');
        return { phone: phoneUp(ph) ? ph.getBoundingClientRect() : null, win: where === 'win' };
    }
    const footY = () => xy.top + size.h - footPad;
    const centerX = () => xy.left + size.w / 2;
    /** 站到某条沿上：脚底贴着它的上沿，左右位置不变（夹在范围里） */
    function setStand(l) {
        stand = l ? { kind: l.kind, el: l.el, def: l.def, key: l.key ?? null, which: l.which, offX: xy.left - l.left } : null;
        cling = null;   // 站上 / 拎起 = 离开墙（第六步）
        leaveHang();    // 也离开顶边（第八步）
        delete el.dataset.petWall;
        if (stand) el.dataset.petLedge = stand.kind; else delete el.dataset.petLedge;
        watchLedge();
    }
    /** ledgeNow 按 key 找回了重画后的新元素（聊天室整段重建）：换着盯新元素，当作没离开过 */
    function rebind(l) {
        if (stand && l.el && l.el !== stand.el) { stand.el = l.el; watchLedge(); }
    }
    /** 照着正站着的沿重新摆一次；沿没了 / 看不见了返回 false（调用方让它掉） */
    function standOn() {
        const l = ledgeNow(stand, ledgeCtx());
        if (!l) return false;
        rebind(l);
        setXY(clampX(l.left + stand.offX), l.top - (size.h - footPad));
        noteRatio(xy.left, xy.top);
        return true;
    }
    /** 松手 / 刷新后核对：脚下 snapReach 以内有沿就站上去（返回 true）；没有返回 false（调用方让它掉，fall） */
    function trySnap() {
        const l = pickLedge(listLedges(ledgeCtx()), centerX(), footY(), 'snap', px(PET_MS.snapReach));
        if (!l) return false;
        setStand(l);
        standOn();
        return true;
    }
    /**
     * 没站着时（刚出来 / 重新显示时按比例摆好之后）核对脚下：snapReach 以内有沿就站上去，没有就掉下去（没有"悬空"这种稳定状态）。
     * 等两帧：手机刚打开时有 0.2 秒的弹出动画（.ph-frame），桌面的格子也要等一帧量完，动画期间量到的矩形带着变形；
     * 动画没完就等 animationend（onPhoneAnim 会再摆一次、再来这里）。被按着 / 正在掉 / 已经站着了就不做。
     */
    function scheduleSettle() {
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (dead || !where || stand || cling || hang || flight || falling || press) return;
            const frame = document.querySelector('#phone .ph-frame');
            if (frame?.getAnimations?.().some(a => a.playState === 'running')) return;
            // 刷新前扒着墙 / 挂在顶上：摆回记下的位置后墙 / 顶边还在、还贴着就接着扒 / 挂（第八步：顶边重新判断）
            if (!trySnap() && !tryCling() && !tryHang()) fall();
        }));
    }
    /**
     * 2026-12-22：下落和被扔出去共用的积分器，照 Shimeji-ee 的 Fall 动作（PET_MS.phys*）：每 physTick（40ms）一拍，
     *   vx -= vx × physDragX；vy = vy − vy × physDragY + physGravity（像素 / 拍）；位置 += 速度。终端下落速度 = gravity / dragY = 20 像素 / 拍 = 500px/s。
     * 按真实时间累加、每满一拍走一步，拍与拍之间按比例插值画（帧率不同结果一样）。重力和速度上限按桌宠的大小倍数放大（px）。
     * 返回 {advance(dt) → {x, y, vx, vy}}：在 (x0, y0) 起步，dt 毫秒后的位置（插值后）和当前这一拍的速度。
     */
    function physBody(x0, y0, vx, vy) {
        const g = px(PET_MS.physGravity), tick = PET_MS.physTick;
        let x = x0, y = y0, px0 = x0, py0 = y0, acc = 0;
        return {
            get vx() { return vx; }, set vx(v) { vx = v; },
            get vy() { return vy; }, set vy(v) { vy = v; },
            /** 把位置改成 (nx, ny)（碰墙 / 碰顶时摆到线上），插值也从这里起 */
            moveTo(nx, ny) { x = px0 = nx; y = py0 = ny; },
            advance(dt) {
                acc += dt;
                while (acc >= tick) {
                    acc -= tick;
                    px0 = x; py0 = y;
                    vx -= vx * PET_MS.physDragX;
                    vy = vy - vy * PET_MS.physDragY + g;
                    // 飞行中任何时刻的合成速度都不超过 physMaxV（按方向等比压回）
                    const sp = Math.hypot(vx, vy), cap = px(PET_MS.physMaxV);
                    if (sp > cap) { vx *= cap / sp; vy *= cap / sp; }
                    x += vx; y += vy;
                }
                const f = acc / tick;
                return { x: px0 + (x - px0) * f, y: py0 + (y - py0) * f };
            },
        };
    }
    /** 往下掉（沿没了 / 松手时脚下没有沿 / 刷新后脚下没有沿）：掉到正下方最近的沿（没有就是地面），配下落 + 落地动画。vy0 = 起始竖直速度（像素 / 拍，松手时手往下 / 往上的那点速度） */
    function fall(vy0 = 0) {
        if (!where) return;
        let l = pickLedge(listLedges(ledgeCtx()), centerX(), footY(), 'below');
        // 正下方什么都没有 = 眼下不在这种范围里（刚换了范围：取消 RP、宽窄屏切换，人还在手机壳外 / 地面以下）：先按这种范围记的比例摆回范围内再找
        if (!l) { placeByRatio(); l = pickLedge(listLedges(ledgeCtx()), centerX(), footY(), 'below'); }
        setStand(l);
        if (!l) return;   // 连地面都没有（不会发生：显示着就总有手机底边或窗口底边）
        const destTop = l.top - (size.h - footPad);
        const dist = Math.max(0, destTop - xy.top);
        if (dist < 2 || reduced() || document.hidden) { standOn(); savePos(); if (dist >= 2) landAct(dist); else if (state === 'held' || state === 'struggle') landPlay('drop'); return; }
        stopTimer();
        transient = null;
        unheld();
        fallFrom = dist;   // 第八步：掉了多高，落地时超过 tripFall 就摔一跤
        falling = true;
        setState('fall');
        el.classList.add('pet-fall');   // 只是个标记（"正在掉"），不再用 CSS 过渡
        // 2026-12-22 晚改成 Shimeji 那套积分器（physBody，竖直方向；直着落 = 水平速度 0）：从 vy0 起受重力和阻力，到目标那条沿为止；
        //   fall 有好几帧就每 fallFrame 换一帧（没有 fall 帧按 PET_FRAME_ALIASES 借 struggle → held → idle），只有一帧就定住
        const seq = FR.seq('fall');
        draw(seq[0] ?? 'fall');
        const x = clampX(l.left + stand.offX), y0 = xy.top, t0 = performance.now();
        const body = physBody(x, y0, 0, vy0);
        let last = t0;
        const step = now => {
            if (!falling) return;
            const dt = Math.min(100, now - last);
            last = now;
            const p = body.advance(dt);
            if (seq.length > 1) draw(seq[Math.floor((now - t0) / PET_MS.fallFrame) % seq.length]);
            if (p.y >= destTop || now - t0 > PET_MS.fallSafetyMs) { setXY(x, destTop); land(); return; }
            setXY(x, p.y);
            fallRaf = requestAnimationFrame(step);
        };
        cancelAnimationFrame(fallRaf);
        fallRaf = requestAnimationFrame(step);
    }
    /** 掉到了：摆正（沿可能在这段时间里挪了）、记位置、落地动作；落脚的沿也没了就接着掉 */
    function land() {
        cancelAnimationFrame(fallRaf); fallRaf = 0;
        if (!falling) return;
        falling = false;
        el.classList.remove('pet-fall');
        if (!where) return;
        if (stand && !standOn()) { fall(); return; }
        savePos();
        landAct(fallFrom);
    }
    /** 掉到一半被打断（被抓住、不显示了）：停在眼下画到的地方（rAF 每帧都写了位置），不播落地 */
    function stopFall() {
        if (!falling) return;
        cancelAnimationFrame(fallRaf); fallRaf = 0;
        falling = false;
        el.classList.remove('pet-fall');
    }
    /** 排一次重量（同一帧里多次变化合并成一次）。只在有东西可能变了时才排，不常驻 */
    function scheduleCheck() {
        if (checkRaf) return;
        checkRaf = requestAnimationFrame(() => {
            checkRaf = 0;
            if (dead || !where || falling || flight || press?.drag) return;
            holdCheck();
        });
    }
    /**
     * 依附的东西（站着的沿 / 扒着的墙 / 挂着的顶）还在不在——所有依附状态共用这一处（place 和 scheduleCheck 都走它）：
     * 在 = 照着它重新摆（返回 true）；不在 = lostHold（返回 false）。
     */
    function holdCheck() {
        if (stand ? standOn() : cling ? clingOn() : hang ? hangOn() : true) return true;
        lostHold();
        return false;
    }
    /**
     * 依附的东西没了（藏了 / 被拿掉 / 所在的视图不显示了 / 手机收起）：先把这一段的事收干净——正在吃的当场复原、要啃的气泡作废、
     * 坐着 / 晃腿 / 背过身 / 吃 / 爬的计时停掉——再从当前位置往下掉（扒着的松手、挂着的掉下来）。
     * 2026-12-22 修：原来站着的沿没了只调 fall()；fall() 在"正下方的沿就在脚下（距离 < 2px）"时不停计时，坐着 / 晃腿 / 吃的计时
     *   就接着跑、姿势留着；吃的那个元素也要等它自己的观察（只盯桌面格子 / 聊天滚动框里面）或长回来的计时才复原。
     */
    function lostHold() {
        restoreEaten();
        bite = null;
        byUser = false;
        stopTimer();
        delete el.dataset.petDangle;
        if (cling) { letGo(); return; }
        if (hang) { dropHang(); return; }
        fall();
        // 没真掉（正下方的沿就在脚下）、也没排落地动作：计时已经停了，回到待着（不然姿势会一直留着）
        if (!falling && !flight && !timer && where) enterIdle();
    }
    /**
     * 盯着正站着的那个元素：它自己和到 #phone 为止的每一层祖先的 hidden / class / style 变化、子节点增删（被拿掉），
     * 再加它自己的尺寸（ResizeObserver）。窗口 resize、#phone 自己的属性另有监听（refresh）。地面 / 没站着时不盯。
     */
    function watchLedge() {
        ledgeMo?.disconnect(); ledgeMo = null;
        ledgeRo?.disconnect(); ledgeRo = null;
        // 聊天气泡 / 图片：滚动框一滚就跟着（scroll 只排一次 rAF，rAF 里只量站着的这一个元素）
        const sb = ledgeScroller(stand ?? cling);   // 第八步：扒在气泡 / 图片侧面时也跟着滚
        if (sb !== scrollBox) {
            scrollBox?.removeEventListener('scroll', scheduleCheck);
            scrollBox = sb;
            scrollBox?.addEventListener('scroll', scheduleCheck, { passive: true });
        }
        const t = (stand ?? cling)?.el;   // 扒着图标侧面时盯那个图标（第六步）；屏幕 / 壳 / 窗口的墙没有元素，靠 refresh
        if (!t) return;
        ledgeMo = new MutationObserver(scheduleCheck);
        for (let n = t; n && n !== document.body; n = n.parentElement) {
            ledgeMo.observe(n, { attributes: true, attributeFilter: ['hidden', 'class', 'style'], childList: n !== t });
            if (n.id === 'phone') break;
        }
        if (typeof ResizeObserver === 'function') { ledgeRo = new ResizeObserver(scheduleCheck); ledgeRo.observe(t); }
    }

    // ── 指针 ──
    function onDown(e) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();   // 别选中字、别让页面跟着拖
        touch();
        // 走着 / 爬着 / 沿着顶边爬被按住：先停下（扒着的回到扒着、挂着的回到挂着）
        if (state === 'walk' || actCls === 'pet-climb' || (hang && actCls)) enterIdle();
        try { el.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        // 掉到一半 / 跳到半空 / 被扔在空中被接住（第八步加后两种）：停在手里这个位置，算拎起来（松手照常吸附 / 再掉）
        const caught = falling || !!flight;
        if (caught) { stopFall(); stopFlight(); setStand(null); }
        samples = [];
        const b = el.getBoundingClientRect();
        press = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: e.clientX - b.left, dy: e.clientY - b.top, drag: caught, menu: false };
        samples = [{ t: performance.now(), x: e.clientX, y: e.clientY }];   // 按下那一点也算一个样本：刚过 dragSlop 就松手的短甩也算得出速度
        clearTimeout(holdTimer);
        if (caught) { startHeld(); return; }
        // 按住不动 pressMenu = 出菜单（第四步追加，替换原来的"按住 = 摸"）；这期间挪动超过 dragSlop 就是拎起来，不出菜单
        holdTimer = setTimeout(() => { if (press && !press.drag) { press.menu = true; touch(); openMenu(); } }, PET_MS.pressMenu);
    }
    function onMove(e) {
        if (press && e.pointerId === press.id) {
            if (!press.drag && Math.hypot(e.clientX - press.x, e.clientY - press.y) > PET_MS.dragSlop) {
                press.drag = true;
                clearTimeout(holdTimer);
                if (press.menu) { press.menu = false; closeMenu(); }   // 出了菜单之后又拖起来：算拎起来，菜单收掉
                setStand(null);   // 拎起来了：离开脚下的沿
                startHeld();
            }
            if (press.drag) {
                touch();
                moveTo(e.clientX - press.dx, e.clientY - press.dy);
                // 第八步：记下手的位置（松手时算出手速度）、喂给甩动
                const t = performance.now();
                samples.push({ t, x: e.clientX, y: e.clientY });
                while (samples.length > 2 && t - samples[0].t > PET_MS.physSample * 2) samples.shift();
                feedSwing(e.clientX, t);
            }
            return;
        }
        // 鼠标不按键在它身上来回移动 = 摸
        if (e.pointerType !== 'mouse' || e.buttons) return;
        const now = Date.now();
        // 只在它"闲着"时才算蹭（待着、走、睡、啃——蹭一蹭它就停嘴；不在掉、不在落地弹、不在转骰子）；松手后 rubAfterDrop 之内也不算——
        //   以前只排除了 happy / held / angry：松手时鼠标正好在它身上还在动，下落途中就被蹭成开心，fall 帧变成 happy 帧（实测复现过）
        if (falling || flight || actCls === 'pet-drop' || diceTimer || now < noRubUntil || !['idle', 'walk', 'sleep', 'sit', 'dangle', 'ceiling', 'back', 'gnaw'].includes(state)) { rub.sum = 0; rub.last = now; rub.x = e.clientX; rub.y = e.clientY; return; }
        if (now - rub.last > PET_MS.rubGap) rub.sum = 0;
        else rub.sum += Math.hypot(e.clientX - rub.x, e.clientY - rub.y);
        rub.last = now; rub.x = e.clientX; rub.y = e.clientY;
        if (rub.sum >= PET_MS.rubDist) {
            rub.sum = 0;
            touch();
            petted();
        }
    }
    function onUp(e, real) {
        if (!press || e.pointerId !== press.id) return;
        const p = press;
        press = null;
        clearTimeout(holdTimer);
        // 松手：脚下 snapReach 以内有沿就站上去（trySnap 会把它摆到沿上、弹一下）；没有就往下掉到正下方最近的沿 / 地面（不会停在半空）
        if (p.drag) {
            // 第八步：真松手（pointerup）时手还在甩 = 扔出去；规矩都在 afterRelease
            if (real && e.type === 'pointerup') samples.push({ t: performance.now(), x: e.clientX, y: e.clientY });
            afterRelease(real);
            return;
        }
        if (p.menu || !real) return;   // 长按出了菜单：松手不算点
        tap();
    }
    /** 右键（鼠标）/ 安卓长按时浏览器自己派发的 contextmenu：拦掉浏览器菜单（只在桌宠上），出桌宠的菜单（已经由长按计时开过就不再开） */
    function onContext(e) {
        e.preventDefault();
        if (press?.drag || press?.menu) return;
        if (press) { press.menu = true; clearTimeout(holdTimer); }
        touch();
        openMenu({ x: e.clientX, y: e.clientY });
    }

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', e => onUp(e, true));
    el.addEventListener('pointercancel', e => onUp(e, false));
    el.addEventListener('lostpointercapture', e => onUp(e, false));
    el.addEventListener('contextmenu', onContext);   // 右键 / 安卓长按：出桌宠自己的菜单，不弹浏览器的

    // ── 显示不显示 ──
    /** 规矩见文件头「显示规矩」：锁屏上没有；宽屏勾了 RP = 整个窗口；其余只在手机开着（过了锁屏）时、范围是手机壳 */
    function computeWhere() {
        const ph = document.getElementById('phone');
        if (ph?.dataset.open === '1' && !phoneUp(ph)) return null;
        if (matchMedia(WIDE).matches && petRpOn()) return 'win';
        return phoneUp(ph) ? 'phone' : null;
    }
    function refresh() {
        if (dead) return;
        const was = where;
        const wasXY = xy;
        where = computeWhere();
        el.hidden = !where;
        watchTyping();
        // 离开手机 / 回到锁屏（宽屏勾了 RP 时桌宠还在，但手机收起了）：吃掉的立刻复原
        if (!phoneUp(document.getElementById('phone'))) restoreEaten();
        if (!where) { hideSay(); if (was) pause(); return; }
        resize();
        // 刚换了一种范围（勾了 RP、宽窄屏切换）而新范围还没记过位置：照眼下在屏幕上的位置换算，看着不动（之后各记各的）
        if (was && was !== where && !posBy[where] && !stand) noteRatio(wasXY.left, wasXY.top);
        place();
        if (!was) resume();
    }
    /** 停表（不显示 / 页面到后台）：拎着的当作放下；掉到一半的直接算落到了（不播落地） */
    function pause() {
        stopTimer();
        clearTimeout(holdTimer);
        clearTimeout(talkTimer); talkTimer = 0;   // 不显示 / 后台：不计 idle 说话的机会
        stopDice();
        if (menuOpen()) closeMenu();
        press = null;
        unheld();
        samples = [];
        stopFlight();   // 跳 / 被扔到一半：停在原地，回来时脚下没沿就掉（resume → scheduleSettle）
        // 掉到一半：直接算落到了（摆到目标那条沿上，不播落地）
        if (falling) { cancelAnimationFrame(fallRaf); fallRaf = 0; falling = false; el.classList.remove('pet-fall'); if (stand) standOn(); }
        if (['held', 'fall', 'struggle', 'jump', 'thrown', 'gnaw'].includes(state)) setState('idle');   // 啃着时到了后台：停在啃到一半（回来不接着啃）
    }
    /** 重新显示 / 回到前台：睡着的接着睡，别的回到自己待着 */
    function resume() {
        if (!where || document.hidden) return;
        if (state === 'sleep') enterSleep(); else enterIdle();
        scheduleTalk();
        if (!stand && !cling && !hang && !falling && !press) scheduleSettle();   // 拎着时页面到了后台（pause 当作放下）：回来时脚下没沿就掉
    }

    // ── 说话（第四步，契约 types.js「补记：桌宠的图片帧、语录和「吃什么」」）──
    // 只读：语录从 IndexedDB pettalk:<这只的 id> 读（pet-talk.js normalizePetTalk），写语录的地方（pet-talk-ui.js editPetTalk、恢复备份）通知 onPetTalkChange 后重读。
    // 不发任何请求、不写存储。没有语录 = 只冒符号气泡（和以前一样）。概率、间隔都在 pet-acts.js PET_MS。
    function loadTalk() {
        const my = ++talkGen;
        store.get(petTalkKey(petId)).then(rec => {
            if (dead || my !== talkGen) return;
            talk = {};
            for (const l of normalizePetTalk(rec)?.lines ?? []) (talk[l.when ?? 'idle'] ??= []).push(l.text);
            scheduleTalk();
            flushWater();
        }, () => { /* 读不出来：当没有语录 */ });
    }
    /** 现在能不能开口：显示着、页面在前台、没被拎着 / 没在掉 / 没生气、菜单没开、骰子没在转 */
    const canTalk = () => !dead && !!where && !document.hidden && !press?.drag && !falling && !flight
        && !['held', 'fall', 'angry', 'struggle', 'jump', 'thrown'].includes(state) && !menuOpen() && !diceTimer;
    /**
     * 按场合说一句：这个场合没有句子就不说（不拿别的场合顶）；同一场合里随机、别连着两次同一句；超长的由 say 截断。
     * chance：这次说的概率（测试开关下一律 1）；gap：要不要守 PET_MS.talkGap（事件触发的守，待机机会 / 喝水不守）
     */
    function speak(when, chance = 1, gap = true) {
        const list = talk[when];
        if (!list?.length || !canTalk()) return false;
        const now = Date.now();
        if (!talkForTest()) {
            if (gap && now - lastSaidAt < PET_MS.talkGap) return false;
            if (Math.random() >= chance) return false;
        }
        const pool = list.length > 1 ? list.filter(t => t !== lastBy[when]) : list;
        const text = pool[Math.floor(Math.random() * pool.length)];
        if (!sayIt(text)) return false;
        lastBy[when] = text;
        lastSaidAt = now;
        if (when === 'love') flash('heart', PET_MS.loveHearts);   // 表白：和那句话一起冒几颗飘着的 ♥（别的场合不冒）
        return true;
    }
    /** 待机时说话的机会：每隔 talkMin–talkMax 一次（只在显示着、前台时计；有待机能说的句子才排） */
    function scheduleTalk() {
        clearTimeout(talkTimer); talkTimer = 0;
        if (dead || !where || document.hidden || !(talk.idle?.length || talk.love?.length || talk.music?.length)) return;
        talkTimer = setTimeout(talkTick, talkIdleForTest() ? between(800, 1200) : between(PET_MS.talkMin, PET_MS.talkMax));
    }
    function talkTick() {
        talkTimer = 0;
        // "自己待着"：待机或在走；不打断正在说的话
        if (['idle', 'walk', 'climb', 'sit', 'dangle', 'ceiling', 'back'].includes(state) && sayEl.hidden && canTalk()) {
            const fast = talkIdleForTest();
            // 测试开关 smalltalk_test_pet_love=1：这次机会一律说表白（配合 talkidle 的 1 秒一次）
            if ((!fast || testOn('love')) && talk.love?.length && (testOn('love') || Math.random() < PET_MS.loveChance)) speak('love', 1, false);
            else if (fast || Math.random() < PET_MS.talkChance) {
                const w = playing && talk.music?.length && (!talk.idle?.length || Math.random() < PET_MS.musicIdleShare) ? 'music' : 'idle';
                speak(w, 1, false);
            }
        }
        scheduleTalk();
    }
    // 喝水提醒：页面可见的累计时间每满 waterEvery 说一句 water（只在内存里计，刷新归零；页面不可见时不计时）。
    // 到点时桌宠不显示 / 正被拎着之类说不了：记着，等下次能说时（回到待着、重新显示）补一句；没有 water 句就不提醒
    function waterRun() {
        if (waterTimer || dead || document.hidden) return;
        waterMark = Date.now();
        waterTimer = setTimeout(waterHit, Math.max(0, waterEvery() - waterAcc));
    }
    function waterStop() {
        if (!waterTimer) return;
        clearTimeout(waterTimer); waterTimer = 0;
        waterAcc += Date.now() - waterMark;
    }
    function waterHit() {
        waterTimer = 0;
        waterAcc = 0;
        if (talk.water?.length) { waterDue = true; flushWater(); }
        waterRun();
    }
    function flushWater() { if (waterDue && speak('water', 1, false)) waterDue = false; }   // 喝水提醒可以盖掉正在说的那句

    // ── 菜单和「吃什么」（第四步追加，用户定的）：长按不动 / 右键出菜单（手机聊天那个小菜单 chat-ui.js popupMenu，data-fk pet-menu）──
    const menuOpen = () => !!document.querySelector('[data-fk="pet-menu"]');
    /** 「吃什么」的候选菜（只读；没改过 = 自带的那一份） */
    const readFood = () => store.get(PET_FOOD_KEY).then(foodItemsOf, () => foodItemsOf(null));
    async function openMenu(at) {
        const items = await readFood();
        if (dead || !where) return;
        const r = el.getBoundingClientRect();
        // 贴着桌宠：默认在它右上角（右边放不下 popupMenu 自己往左挪、下面放不下往上翻）
        popupMenu(at ?? { x: Math.round(r.right - 8), y: Math.round(r.top + 8) },
            [{ label: '吃什么', fk: 'pet-menu-food', disabled: !items.length, onclick: () => { rollDice(); } },
                // 2026-12-22：「去设置」= 打开手机 → Settings →「样式」页，滚到桌宠那一栏（phone.js openSettings，和说明书卡带路同一个跳法；动态 import：循环依赖规矩）
                { label: '去设置', fk: 'pet-menu-settings', onclick: () => { import('../phone.js').then(m => m.openSettings('#pet-settings')).catch(e => console.warn('桌宠：去设置', e)); } }],
            '桌宠', { fk: 'pet-menu' });
    }
    /** 掷骰子：头顶的符号气泡换成一个转着的 🎲（data-pet-bubble="dice"），约 1 秒后用 say() 说结果——只有菜名本身，前后不加任何字。纯本地随机，不发请求 */
    async function rollDice() {
        const items = await readFood();
        if (dead || !where || !items.length) return;
        stopDice();
        hideSay();
        clearTimeout(bubbleTimer);
        transient = 'dice';
        syncBubble();
        diceTimer = setTimeout(() => {
            diceTimer = 0;
            transient = null;
            syncBubble();
            const pick = rollFood(items, lastFood);
            lastFood = pick;
            sayIt(pick);
            eatFood();
        }, reduced() ? PET_MS.diceReduced : PET_MS.dice);
    }
    /**
     * 2026-12-22 晚：「吃」= 吃它自己的食物——只在「吃什么」摇完、菜名气泡出来之后播：画 eat（多帧交替）约 PET_MS.foodEat 毫秒，
     * 菜名气泡照常显示；包里没有 eat 图就不播（不借别的帧）。挂着 / 扒着 / 被拎着 / 在飞时不播（只显示菜名）
     */
    function eatFood() {
        if (!FR.own('eat') || !stand || cling || hang || press?.drag || flight || falling || !where) return;
        stopTimer();
        setState('eat');
        const seq = FR.seq('eat');
        const until = Date.now() + PET_MS.foodEat;
        let k = 0;
        const step = () => {
            timer = 0;
            if (Date.now() >= until) { enterIdle(); return; }
            draw(seq[k++ % seq.length]);
            timer = setTimeout(step, Math.min(PET_MS.eatBite / 2, Math.max(16, until - Date.now())));
        };
        step();
    }
    function stopDice() {
        if (!diceTimer) return;
        clearTimeout(diceTimer); diceTimer = 0;
        if (transient === 'dice') { transient = null; syncBubble(); }
    }

    // ── 对页面上的事的反应（只读）──
    function onUnread() {
        watchTyping();
        const n = unreadTotal();
        // 2026-12-22 晚：不再 touch()——"没人碰"的计时只由用户的操作（点、拖、蹭、菜单）重置，来消息这种不算（不然吃的计时会被清零）
        if (lastUnread !== null && n > lastUnread && where && !document.hidden && !press?.drag && !flight && !falling) { play('news'); speak('news', PET_MS.newsTalkChance); }
        lastUnread = n;
    }
    function onMusic() {
        const now = isPlaying();
        if (now === playing) return;
        const mini = timerIsMini();   // 先按换之前的待机那一串判断（换了之后 music 那串里没有正画着的 idle）
        playing = now;
        syncSway();
        syncBubble();   // 放歌且待着：一直飘音符；停歌就没了
        if (state === 'idle' && !mini) { restIdx = 0; draw(restFrame()); }   // 戴上 / 摘下耳机（music 帧）
        if (now) speak('music', PET_MS.musicTalkChance);   // 开始放歌那一下
    }
    /** 眨眼 / 小动作那几帧正放着时别打断（放完 runMini 自己会画回 restFrame） */
    function timerIsMini() { return frame !== null && !restSeq().includes(frame); }
    /** 盯 Chat 标题栏（chat-app.js 建，第一次进 Chat 才有）：上面挂着 data-fk="chat-typing" = 对方正在输入 */
    function watchTyping() {
        const node = document.querySelector('#phone .ph-view[data-view="chat"] .ph-app-title');
        if (node !== typingNode) {
            typingMo?.disconnect();
            typingNode = node;
            typingMo = null;
            if (node) {
                typingMo = new MutationObserver(syncTyping);
                typingMo.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-fk'] });
            }
        }
        syncTyping();
    }
    function syncTyping() {
        const now = !!typingNode?.querySelector('[data-fk="chat-typing"]') && where === 'phone';
        if (now === typing) return;
        typing = now;
        syncBubble();
    }

    const phoneMo = new MutationObserver(refresh);
    const ph = document.getElementById('phone');
    if (ph) phoneMo.observe(ph, { attributes: true, attributeFilter: ['data-open', 'data-view', 'data-vault-lock', 'style'] });
    // 手机打开 / 收起有动画（打开是 .ph-frame 的 ph-in）：动画期间量到的矩形带着变形，结束时再摆一次（刷新后的"脚下有没有沿"也在这时补核对）
    const onPhoneAnim = e => { if (e.target === ph || e.target?.classList?.contains('ph-frame')) place(); };
    ph?.addEventListener('animationend', onPhoneAnim);
    ph?.addEventListener('transitionend', onPhoneAnim);
    const onResize = () => refresh();
    addEventListener('resize', onResize);
    // 2026-12-22：系统的「减少动态」中途切换时，头顶的小气泡当场换成静止的 / 会动的（syncBubble 按"要不要动"重建）
    const reducedMq = matchMedia(REDUCED);
    const onReducedChange = () => { syncBubble(); syncSway(); };
    reducedMq.addEventListener?.('change', onReducedChange);
    // 手机上键盘弹出时有的浏览器只缩"可视区域"不发 window resize：输入框被顶上去，站在发送栏上的要跟着
    const vv = window.visualViewport;
    const onVv = () => scheduleCheck();
    vv?.addEventListener('resize', onVv);
    const onVis = () => { if (document.hidden) { waterStop(); pause(); } else { waterRun(); resume(); } };
    document.addEventListener('visibilitychange', onVis);
    const offTalk = onPetTalkChange(id => { if (id === petId) loadTalk(); });
    const offPlayer = onPlayerChange(onMusic);
    let offPhone = null;
    // 未读的起点要等手机数据读完：不然启动时从 0 跳到已有的未读数，会被当成"来了新消息"
    ensurePhoneLoaded().then(() => {
        if (dead) return;
        lastUnread = unreadTotal();
        offPhone = onPhoneChange(onUnread);
    }, () => { /* 读不出来：不做这个反应 */ });
    playing = isPlaying();

    draw('idle');
    refresh();
    loadTalk();
    waterRun();

    return {
        refresh,
        say: sayIt,
        destroy() {
            dead = true;
            stopTimer();
            restoreEaten();
            stopFlight();
            unheld();
            scrollBox?.removeEventListener('scroll', scheduleCheck);
            clearTimeout(bubbleTimer); clearTimeout(holdTimer); cancelAnimationFrame(fallRaf); clearTimeout(sayTimer);
            clearTimeout(talkTimer); clearTimeout(waterTimer); clearTimeout(diceTimer);
            offTalk();
            if (menuOpen()) closeMenu();
            if (checkRaf) cancelAnimationFrame(checkRaf);
            ledgeMo?.disconnect(); ledgeRo?.disconnect();
            vv?.removeEventListener('resize', onVv);
            phoneMo.disconnect();
            typingMo?.disconnect();
            ph?.removeEventListener('animationend', onPhoneAnim);
            ph?.removeEventListener('transitionend', onPhoneAnim);
            removeEventListener('resize', onResize);
            reducedMq.removeEventListener?.('change', onReducedChange);
            document.removeEventListener('visibilitychange', onVis);
            offPlayer?.();
            offPhone?.();
            el.remove();
        },
    };
}
