// 桌宠能趴的"沿"（2026-12-21，第二步）：松手时脚下不远处有一条沿就落上去，站着时跟着它挪，它没了就掉下来。
// 契约在 src/types.js「补记：桌宠」的「沿」一段（第三步加了聊天气泡 / 图片，见「补记：桌宠的走路、吃和带字气泡」）；
// 引擎（pet.js）只调这里导出的函数，不自己认界面元素。
//
// 【为什么集中成一张表】要趴的东西都是别的模块画的（桌面、Music 小条、聊天室），我们只读、不改它们的行为；
//   选择器散在引擎里，哪天那边改了 class 就悄悄失效。集中在这里，每条注明出处，以后加一种沿只加一行。
// 【为什么只读几何、不挂钩子】桌面拖动、聊天室进出都在各自模块里，没有对外的事件；引擎靠 MutationObserver / ResizeObserver
//   发现"可能变了"，再回来这里重新量一次矩形——量不到（没了 / 藏了 / 被拎起来了）就当这条沿不在了。
//
// 叶子模块：只用 DOM 接口，不导入任何 ui 模块（src/ui/*.js 有故意保留的循环依赖）。

/**
 * 界面上的沿（按"种类"分；同一种可以有很多个元素）。
 *   kind  对外的名字（data-pet-ledge 上写这个，测试靠它）
 *   sel   找元素的选择器（都限定在 #phone 里）
 *   part  可选：真正量"上沿"的是元素里的哪一块（比如图标只量图标那块方板，不量下面的名字）；跟随和判断"没了"仍按 sel 找到的元素
 */
export const LEDGES = [
    // 1. 桌面应用图标：phone.js buildHome 建的 button.ph-tile[data-app]，desk.js 摆位置（内联 grid-row / grid-column）；
    //    上沿量图标方板 .ph-tile-plate（下面那行应用名不算）。被长按拎起时 desk.js 给它挂 .ph-desk-lifted → 当作没了（见 gone）
    { kind: 'tile', sel: '#phone .ph-view[data-view="home"] .ph-grid > .ph-tile[data-app]', part: '.ph-tile-plate' },
    // 2. 桌面小面板：bubble gum 主题的全息面板（desk.js renderDeco 建的 .ph-desk-panel）和桌面上的正在播放小条
    //    （music/now-bar.js createNowBar({where:'home'}) 建的 .mu-bar[data-fk="mu-bar-home"]，没放过歌时 hidden）
    { kind: 'panel', sel: '#phone .ph-view[data-view="home"] .ph-grid > .ph-desk-panel, #phone .ph-view[data-view="home"] [data-fk="mu-bar-home"]' },
    // 3. 聊天室的发送栏：chat/chat-room.js buildRoom 建的 .ph-chat-compose（引用条、提示条、输入行、「+」面板都在它里面，上沿 = 整块的上边框）；
    //    多选时整块 hidden、离开聊天室时所在的那一栏 hidden
    { kind: 'compose', sel: '#phone .ph-view[data-view="chat"] .ph-chat-compose' },
    // 4. 聊天室里消息里的图片（第三步）：chat/chat-room.js 的 photoNode / webPhotoNode 建的 img.ph-bub-photo（含搜来的图 .ph-bub-webphoto）、
    //    stickerNode 建的表情 img.ph-bub-img；都在 bubbleRow 建的 .ph-bub[data-id=消息 id] 里，气泡都在 buildRoom 建的 .ph-chat-msgs[data-fk="chat-msgs"] 里
    //    （限定 data-fk 是为了不认截图预览 .ph-shot-msgs 里同 class 的副本）。图还没加载出来时量不到高 = 不在。
    //    clip：只认上沿露在这个滚动框可见范围里的（滚出去 / 被发送栏盖住 = 不在）；key / find：聊天室重画（render() 整段 replaceChildren）后
    //    原来的元素没了，按消息 id（+ 第几张图）找回同一条，找得到就接着趴（pet.js 不掉一下）
    { kind: 'image', sel: '#phone .ph-view[data-view="chat"] .ph-chat-msgs[data-fk="chat-msgs"] .ph-bub[data-id] :is(img.ph-bub-photo, img.ph-bub-img)', clip: '.ph-chat-msgs',
        key: el => { const b = el.closest('.ph-bub[data-id]'); return b ? { mid: b.dataset.id, n: [...b.querySelectorAll('img.ph-bub-photo, img.ph-bub-img')].indexOf(el) } : null; },
        find: k => bubbleById(k.mid)?.querySelectorAll('img.ph-bub-photo, img.ph-bub-img')[k.n] ?? null },
    // 5. 聊天室里的消息气泡（第三步）：同上的 .ph-bub[data-id]，不含只装一张图 / 一个表情的气泡（.ph-bub-photobox / .ph-bub-sticker：那种趴在图上，见上一条）。
    //    生成中的气泡（el.live 里的 .ph-bub）没有 data-id，不算；系统通知条是 .ph-bub-sys 不是 .ph-bub，也不算
    { kind: 'bubble', sel: '#phone .ph-view[data-view="chat"] .ph-chat-msgs[data-fk="chat-msgs"] .ph-bub[data-id]:not(.ph-bub-sticker):not(.ph-bub-photobox)', clip: '.ph-chat-msgs',
        key: el => ({ mid: el.dataset.id }),
        find: k => { const b = bubbleById(k.mid); return b && !b.matches('.ph-bub-sticker, .ph-bub-photobox') ? b : null; } },
];

/** 聊天室里按消息 id 找气泡（给上面两条的 find 用） */
function bubbleById(mid) {
    if (typeof mid !== 'string' || !mid) return null;
    return document.querySelector(`#phone .ph-view[data-view="chat"] .ph-chat-msgs[data-fk="chat-msgs"] .ph-bub[data-id="${CSS.escape(mid)}"]`);
}

/** 站着的那条沿要盯的滚动框（聊天气泡 / 图片：滚动时跟着走）；别的沿没有 = null */
export function ledgeScroller(stand) {
    return (stand?.def?.clip && stand.el?.closest(stand.def.clip)) || null;
}

/** 一条沿"看得见的那一块"（桌面图标 = 图标方板，别的 = 元素自己）：给"吃"挂样式用 */
export function ledgeBox(stand) {
    if (!stand?.el) return null;
    return (stand.def?.part && stand.el.querySelector(stand.def.part)) || stand.el;
}

/**
 * 桌面图标"看得见的那一块"按主题换（2026-12-22，用户：爬在图标上用的不是图标边缘）。键 = <html data-theme>（四套可获取的主题装成主题文件后
 * data-theme 仍是原 id，规则也仍按它写），值 = 怎么量。没列在这里的（默认、Princesse、mi vida、señorita、用户自己导入的主题）一律量方板 .ph-tile-plate。
 * 2026-12-22 在五套主题里实测（桌宠站在图标顶上 / 扒在侧面，身体看得见的边减图标看得见的边）：
 *   默认 / Princesse / señorita：方板就是看得见的那块（边框 / 切角底 / 贴纸底板，señorita 外面多一圈 2px 的描边阴影，在 2px 以内，不另算）；
 *   mi vida：方板 = 整格宽的正方形小包装（锯齿边、看得见），中间的圆环是 ::before 画在里面的装饰，贴包装的边是对的；
 *   bubble gum：方板没有底、没有边框（themes/bubblegum/theme.css「.ph-tile-plate { … border: 0; background: none; … }」），看得见的只有里面
 *     30px 的线稿图标 .ph-ico svg——量方板时脚底悬在线稿上面约 7px、扒侧面时离线稿约 14px。所以这套量 svg 里实际画出来的线条范围（getBBox + 线宽的一半）。
 */
export const TILE_LOOK = Object.freeze({ bubblegum: 'svg' });

/** 一个桌面图标（.ph-tile）看得见的那一块的屏幕矩形 {left, right, top, bottom, width, height}；量不到 = null */
export function tileLookRect(tile) {
    const plate = tile?.querySelector('.ph-tile-plate');
    if (!plate) return null;
    if (TILE_LOOK[document.documentElement.dataset.theme] === 'svg') {
        const svg = plate.querySelector('.ph-ico svg');
        const r = svg && svgInkRect(svg);
        if (r) return r;
    }
    const r = plate.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
}
/** svg 里实际画出来的范围（几何范围 + 线宽的一半），换到屏幕坐标；svg 被缩放 / 位移都按 getScreenCTM 换。量不出 = null */
function svgInkRect(svg) {
    try {
        const bb = svg.getBBox(), m = svg.getScreenCTM();
        if (!m || !bb.width || !bb.height) return null;
        const sw = (parseFloat(getComputedStyle(svg).strokeWidth) || 0) / 2;
        const x0 = bb.x - sw, y0 = bb.y - sw, x1 = bb.x + bb.width + sw, y1 = bb.y + bb.height + sw;
        const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f]);
        const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
        const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
        return right - left >= 1 && bottom - top >= 1 ? { left, right, top, bottom, width: right - left, height: bottom - top } : null;
    } catch { return null; }
}
/** 一条沿 / 一面墙量的是元素里的哪一块：桌面图标 = 看得见的那块（tileLookRect），别的 = part 或元素自己 */
function boxRect(def, el) {
    if (def.kind === 'tile') return tileLookRect(el);
    return ((def.part && el.querySelector(def.part)) || el).getBoundingClientRect();
}

/** 元素现在还算不算"在"：连在页面上、没被藏、量得到、没被桌面拎起来 */
function gone(el) {
    if (!el?.isConnected || el.closest('[hidden]') || el.classList.contains('ph-desk-lifted')) return true;
    // 2026-12-22 晚：被桌宠啃完、还没长回来的（pet.js afterGnaw 挂的 data-pet-gone，挂在元素自己或它的图标方板上）：不算沿 / 墙
    if (el.hasAttribute('data-pet-gone') || el.querySelector('[data-pet-gone]')) return true;
    const r = el.getBoundingClientRect();
    return !r.width || !r.height;
}

/** 一条沿的矩形（只关心 left / right / top）；量不到 = null */
function rectOf(def, el, phone) {
    if (gone(el)) return null;
    const r = boxRect(def, el);
    if (!r?.width) return null;
    // 只认落在手机壳矩形里的（窄屏铺满时就是视口）：滚出去 / 被壳裁掉的不算
    if (r.top < phone.top - 1 || r.top > phone.bottom + 1) return null;
    // 在滚动框里的（聊天气泡 / 图片）：上沿还要露在滚动框的可见范围里
    if (def.clip) {
        const c = el.closest(def.clip)?.getBoundingClientRect();
        if (!c || r.top < c.top - 1 || r.top > c.bottom + 1) return null;
    }
    return { left: r.left, right: r.right, top: r.top };
}

/**
 * 现在能落的所有沿。
 * @param {{phone: DOMRect|null, win: boolean}} ctx phone = 手机壳矩形（手机开着且过了锁屏时才给）；win = 活动范围是整个窗口（宽屏勾了 RP）
 * @returns {{kind: string, el: Element|null, def: object|null, which?: 'phone'|'win', left: number, right: number, top: number}[]}
 *   地面没有元素（el = null）：在手机里 = 手机壳最底边（which 'phone'），活动范围是窗口时另有窗口底边（which 'win'）
 */
export function listLedges(ctx) {
    const out = [];
    if (ctx.phone) {
        for (const def of LEDGES) {
            for (const el of document.querySelectorAll(def.sel)) {
                const r = rectOf(def, el, ctx.phone);
                if (r) out.push({ kind: def.kind, el, def, key: def.key ? def.key(el) : null, ...r });
            }
        }
        out.push(groundOf('phone', ctx));
    }
    if (ctx.win) out.push(groundOf('win', ctx));
    return out;
}

function groundOf(which, ctx) {
    if (which === 'phone') return { kind: 'ground', el: null, def: null, which, left: ctx.phone.left, right: ctx.phone.right, top: ctx.phone.bottom };
    return { kind: 'ground', el: null, def: null, which, left: 0, right: innerWidth, top: innerHeight };
}

/**
 * 正站着的那条沿现在在哪（跟随用）；没了 / 看不见了 = null（引擎让它掉下来）。
 * @param {{el: Element|null, def: object|null, which?: string}} stand
 */
export function ledgeNow(stand, ctx) {
    if (!stand) return null;
    if (!stand.el) {
        if (stand.which === 'phone') return ctx.phone ? groundOf('phone', ctx) : null;
        return ctx.win ? groundOf('win', ctx) : null;
    }
    if (!ctx.phone) return null;   // 界面上的沿都在手机里：手机收起 / 回到锁屏 = 都没了
    // 元素被重画掉了（聊天室整段重建）：按 key 找回同一条（同一条消息的气泡 / 第几张图），找得到就当没变过；返回的 el 是新元素，pet.js 换着盯
    let el = stand.el;
    if (gone(el) && stand.def?.find && stand.key) el = stand.def.find(stand.key) ?? el;
    const r = rectOf(stand.def, el, ctx.phone);
    return r ? { ...stand, el, ...r } : null;
}

// ───────────────────────── 墙（第六步：扒在竖着的边上）─────────────────────────
// 契约 types.js「补记：桌宠扒墙」。墙 = 一条竖线：{kind, side, x, top, bottom, el, def, which?}
//   side = 墙在桌宠的哪一边（'left' = 桌宠的左边贴着它：桌宠 left = x；'right' = 右边贴着：桌宠 right = x）；
//   top / bottom = 能扒的上下端（桌宠的中心不出这一段）。只读几何，和沿一样量不到 = 不在。
//   kind（data-pet-ledge 上写 'wall-' + kind）：
//     screen  活动范围（手机屏幕，#phone 的矩形——和 pet.js range() 同一个矩形）内侧的左右两边；
//     frame   宽屏勾了 RP（范围是整个窗口）时，手机壳外侧的左右两边（桌宠贴在壳的外面）；
//     window  同上时，窗口的左右两边；
//     tile    桌面图标方板（.ph-tile-plate，和 LEDGES 里 tile 那条沿是同一批元素）的左右两侧面；被拎起 / 桌面在拖动 / 没了 / 藏了 = 不在。
//     panel / image / bubble（第八步）：桌面小面板、消息里的图片、聊天气泡的左右两侧面（和 LEDGES 里同名那几条沿是同一批元素，规矩同图标侧面；
//       气泡 / 图片要露在聊天区可见范围里，滚出去 = 不在；聊天室重画后按消息 id 找回）。输入框横贯整行，不做侧面。

/** 界面上的墙（元素那一类）。sel / part / clip / key / find 都照搬 LEDGES 里同名的那条（出处见那边的注释） */
const ledgeDef = kind => LEDGES.find(d => d.kind === kind);
export const WALLS = [
    { kind: 'tile', sel: ledgeDef('tile').sel, part: '.ph-tile-plate' },
    { ...ledgeDef('panel') },
    { ...ledgeDef('image') },
    { ...ledgeDef('bubble') },
];

/** 图标那类墙的元素还在不在（多一条：桌面进入拖动时整个桌面的墙都不算） */
const wallGone = el => gone(el) || !!el.closest('.ph-desk-dragging');

/**
 * 现在能扒的所有墙。ctx 同 listLedges（phone = 手机壳矩形，手机开着且过了锁屏才给；win = 范围是整个窗口）。
 * @returns {{kind: string, side: 'left'|'right', x: number, top: number, bottom: number, el: Element|null, def: object|null, which?: string}[]}
 */
export function listWalls(ctx) {
    const out = [];
    if (ctx.phone) {
        out.push(...screenWalls(ctx));
        for (const def of WALLS) {
            for (const el of document.querySelectorAll(def.sel)) {
                for (const side of ['left', 'right']) { const w = tileWall(def, el, side, ctx.phone); if (w) out.push(w); }
            }
        }
    }
    if (ctx.win) out.push(...winWalls(ctx));
    return out;
}

function screenWalls(ctx) {
    const p = ctx.phone;
    const out = [
        { kind: 'screen', side: 'left', x: p.left, top: p.top, bottom: p.bottom, el: null, def: null, which: 'screen-left' },
        { kind: 'screen', side: 'right', x: p.right, top: p.top, bottom: p.bottom, el: null, def: null, which: 'screen-right' },
    ];
    if (ctx.win) {   // 壳外侧：桌宠在壳的左边时右边贴着壳的左边，反之亦然
        out.push({ kind: 'frame', side: 'right', x: p.left, top: p.top, bottom: p.bottom, el: null, def: null, which: 'frame-left' },
            { kind: 'frame', side: 'left', x: p.right, top: p.top, bottom: p.bottom, el: null, def: null, which: 'frame-right' });
    }
    return out;
}
function winWalls() {
    return [
        { kind: 'window', side: 'left', x: 0, top: 0, bottom: innerHeight, el: null, def: null, which: 'window-left' },
        { kind: 'window', side: 'right', x: innerWidth, top: 0, bottom: innerHeight, el: null, def: null, which: 'window-right' },
    ];
}
/** 一个元素（图标方板 / 面板 / 图片 / 气泡）的一个侧面。side 'right' = 桌宠在它左边、右边贴着它的左侧面（x = 它的 left）；'left' 反之 */
function tileWall(def, el, side, phone) {
    if (wallGone(el)) return null;
    const r = boxRect(def, el);
    if (!r || !r.width || !r.height || r.top < phone.top - 1 || r.bottom > phone.bottom + 1) return null;
    // 在滚动框里的（气泡 / 图片）：整个侧面要露在可见范围里（滚出去一截 = 不在）
    if (def.clip) {
        const c = el.closest(def.clip)?.getBoundingClientRect();
        if (!c || r.top < c.top - 1 || r.bottom > c.bottom + 1) return null;
    }
    return { kind: def.kind, side, x: side === 'right' ? r.left : r.right, top: r.top, bottom: r.bottom, el, def, key: def.key ? def.key(el) : null };
}

/**
 * 正扒着的那面墙现在在哪（跟随用）；没了 / 看不见了 = null（引擎让它松手掉下去）。
 * @param {{kind: string, side: string, el: Element|null, def: object|null, which?: string}} cling
 */
export function wallNow(cling, ctx) {
    if (!cling) return null;
    if (!cling.el) {
        const list = cling.kind === 'window' ? (ctx.win ? winWalls() : []) : ctx.phone ? screenWalls(ctx) : [];
        return list.find(w => w.which === cling.which) ?? null;
    }
    if (!ctx.phone) return null;
    // 聊天室重画（第八步：气泡 / 图片的侧面）：原来的元素没了就按消息 id 找回同一条；返回的 el 是新元素，pet.js 换着盯
    let el = cling.el;
    if (gone(el) && cling.def?.find && cling.key) el = cling.def.find(cling.key) ?? el;
    return tileWall(cling.def, el, cling.side, ctx.phone);
}

// ───────────────────────── 顶边（第八步：倒挂在天花板上）─────────────────────────
// 顶 = 活动范围的上边：手机开着时 = 手机屏幕（#phone 矩形）的上边（kind 'screen'）；范围是整个窗口时另有窗口上边（kind 'window'，桌宠在壳外时用它）。
// {kind, which, y, left, right}：y = 顶边的位置，left–right = 能挂的左右范围。data-pet-ledge 写 'ceiling-' + kind。
export function listCeilings(ctx) {
    const out = [];
    if (ctx.phone) out.push({ kind: 'screen', which: 'ceiling-screen', y: ctx.phone.top, left: ctx.phone.left, right: ctx.phone.right });
    if (ctx.win) out.push({ kind: 'window', which: 'ceiling-window', y: 0, left: 0, right: innerWidth });
    return out;
}
/** 正挂着的顶边现在在哪；没了（手机收起之类）= null */
export const ceilingNow = (hang, ctx) => (hang ? listCeilings(ctx).find(c => c.which === hang.which) ?? null : null);
/**
 * 松手时找顶边：桌宠的水平中心在它的左右范围里、头顶（top）离它不超过 reach；取最近的。
 * @param {number} cx  桌宠中心 x  @param {number} top  桌宠元素上边
 */
export function pickCeiling(list, cx, top, reach) {
    let best = null, bestD = Infinity;
    for (const c of list) {
        const d = Math.abs(top - c.y);
        if (d > reach || cx < c.left || cx > c.right) continue;
        if (d < bestD) { best = c; bestD = d; }
    }
    return best;
}

/**
 * 松手时找墙：桌宠的左边（墙在左）/ 右边（墙在右）离墙不超过 reach，且桌宠的竖直中心 cy 在墙的上下端附近（各放宽 h/4）；取最近的。找不到 = null。
 * @param {number} left  桌宠元素左边  @param {number} right  右边  @param {number} cy  中心 y  @param {number} h  桌宠高
 */
export function pickWall(list, left, right, cy, reach, h) {
    let best = null, bestD = Infinity;
    for (const w of list) {
        const d = Math.abs((w.side === 'left' ? left : right) - w.x);
        if (d > reach || cy < w.top - h / 4 || cy > w.bottom + h / 4) continue;
        if (d < bestD) { best = w; bestD = d; }
    }
    return best;
}

/**
 * 在 (cx, foot) 处找沿。
 *   mode 'snap'：脚底离沿的上下都不超过 reach，取最近的（松手时用）；
 *   mode 'below'：沿在脚底以下（含齐平），取最高的那条 = 正下方最近的（掉下来时用）。
 * 都要求 cx 落在沿的左右范围内。找不到 = null。
 */
export function pickLedge(list, cx, foot, mode, reach = 0) {
    let best = null, bestD = Infinity;
    for (const l of list) {
        if (cx < l.left || cx > l.right) continue;
        const d = l.top - foot;
        if (mode === 'snap' ? Math.abs(d) > reach : d < -1) continue;
        const k = mode === 'snap' ? Math.abs(d) : d;
        if (k < bestD) { best = l; bestD = k; }
    }
    return best;
}
