// 手机桌面图标的摆放（纯逻辑，不碰 DOM、不碰存储；2026-12-02）。
//
// 桌面是一张看不见的 DESK_COLS × DESK_ROWS 格子，每个应用占一格，格子可以空着。
// 布局 = { 应用 id: 格子序号 }，格子序号按行优先数：第 r 行第 c 列 = r * DESK_COLS + c（都从 0 起）。
// 这个模块只回答"怎么摆、怎么挪、怎么分组、装饰画在哪"，拖动和渲染在 src/ui/phone/desk.js，存储（localStorage）也在那边。
//
// 两种主题装饰的规则（用户定的）：
//   · bubble gum：按**八个方向**相邻（上下左右 + 斜角）把图标归成组，每组一块矩形全息面板 = 这组格子的外接矩形；
//     外接矩形可以互相重叠（用户要的纵深感），叠放次序固定：越靠右下的组越在上面（stackOrder）。
//   · mi vida：按**四个方向**相邻（斜角不算）在两个图标之间补一个空的小袋子把它们连成一排"连包"（joints4）；
//     2×2 的四个图标只补四条边上的四个袋子，中间那个十字空隙留空。

export const DESK_COLS = 4;
export const DESK_ROWS = 5;
export const DESK_CELLS = DESK_COLS * DESK_ROWS;

const isCell = (n, cells = DESK_CELLS) => Number.isInteger(n) && n >= 0 && n < cells;

/** 默认布局：按应用清单的顺序从左上角起行优先排 */
export function defaultLayout(appIds) {
    const out = {};
    appIds.forEach((id, i) => { if (i < DESK_CELLS) out[id] = i; });
    return out;
}

/**
 * 把任意输入（存储里读出来的、可能是坏的 / 旧的）整理成合法布局：
 *   · 只认清单里的应用（多出来的 id 丢掉）；
 *   · 位置要是格子范围内的整数，且没被清单里排在前面的应用占了（重叠时先到先得，后面的当没记录）；
 *   · 没有合法位置的应用（新加的应用、坏数据）依次放进第一个空格（行优先）。
 * 不是对象（null、数组、字符串……）= 什么都没记录 = 默认布局。永远返回每个应用都有一格的布局，桌面不会空、不会丢应用。
 */
export function normalizeLayout(raw, appIds) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!src) return defaultLayout(appIds);
    const out = {};
    const taken = new Set();
    const rest = [];
    for (const id of appIds) {
        const n = Object.prototype.hasOwnProperty.call(src, id) ? src[id] : undefined;
        if (isCell(n) && !taken.has(n)) { out[id] = n; taken.add(n); } else rest.push(id);
    }
    let cur = 0;
    for (const id of rest) {
        while (cur < DESK_CELLS && taken.has(cur)) cur++;
        if (cur >= DESK_CELLS) break;   // 格子满了（应用比格子多，现在不会发生）：放不下的就不放
        out[id] = cur; taken.add(cur);
    }
    return out;
}

/** 两个布局是不是一样（只比清单里的应用） */
export function sameLayout(a, b, appIds) {
    return appIds.every(id => a[id] === b[id]);
}

/** 哪个应用在这一格（没有 = null） */
export function appAt(layout, cell) {
    for (const [id, n] of Object.entries(layout)) if (n === cell) return id;
    return null;
}

/**
 * 把应用 id 挪到格子 cell：空格 = 移过去；有别的图标 = 两者交换；就是原位或格子不合法 = 原样返回（同一个对象）。
 * 返回新对象，不改原来的。
 */
export function moveApp(layout, id, cell) {
    const from = layout[id];
    if (from === undefined || !isCell(cell) || from === cell) return layout;
    const other = appAt(layout, cell);
    const out = { ...layout, [id]: cell };
    if (other) out[other] = from;
    return out;
}

const rc = n => ({ r: Math.floor(n / DESK_COLS), c: n % DESK_COLS });

/**
 * 按八个方向相邻分组（连通块）。返回 [[格子序号…]…]：每组内按序号升序，组按各自最小的序号升序（结果稳定）。
 */
export function groups8(layout) {
    const cells = new Set(Object.values(layout).filter(n => isCell(n)));
    const seen = new Set();
    const out = [];
    for (const start of [...cells].sort((a, b) => a - b)) {
        if (seen.has(start)) continue;
        const group = [];
        const stack = [start];
        seen.add(start);
        while (stack.length) {
            const n = stack.pop();
            group.push(n);
            const { r, c } = rc(n);
            for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
                const rr = r + dr, cc = c + dc;
                if ((!dr && !dc) || rr < 0 || cc < 0 || rr >= DESK_ROWS || cc >= DESK_COLS) continue;
                const m = rr * DESK_COLS + cc;
                if (cells.has(m) && !seen.has(m)) { seen.add(m); stack.push(m); }
            }
        }
        out.push(group.sort((a, b) => a - b));
    }
    return out;
}

/** 一组格子的外接矩形 {r1, c1, r2, c2}（含两端） */
export function boundRect(group) {
    let r1 = Infinity, c1 = Infinity, r2 = -Infinity, c2 = -Infinity;
    for (const n of group) {
        const { r, c } = rc(n);
        r1 = Math.min(r1, r); c1 = Math.min(c1, c); r2 = Math.max(r2, r); c2 = Math.max(c2, c);
    }
    return { r1, c1, r2, c2 };
}

/**
 * 叠放次序：越靠右下的越在上面。比较顺序：右下角 (r2 + c2) → 左上角 (r1 + c1) → r2 → c2 → r1 → c1，都是小的在下面。
 * 只由矩形本身算出来，所以同一个布局永远是同一个次序（拖动时不闪）。返回排好的新数组（下面的在前）。
 */
export function stackOrder(rects) {
    const key = x => [x.r2 + x.c2, x.r1 + x.c1, x.r2, x.c2, x.r1, x.c1];
    return [...rects].sort((a, b) => {
        const ka = key(a), kb = key(b);
        for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
        return 0;
    });
}

/** bubble gum 的全息面板：每组一个外接矩形，已按叠放次序排好（下面的在前） */
export function deskPanels(layout) {
    return stackOrder(groups8(layout).map(boundRect));
}

/**
 * mi vida 的连接件：上下左右相邻的两个图标之间各一个。
 * {dir: 'h', r, c} = 第 r 行第 c 列和它右边那格之间；{dir: 'v', r, c} = 第 r 行第 c 列和它下面那格之间。
 * 按 (r, c, 先 h 后 v) 排序。2×2 的四个图标得到四个（四条边），中间的十字空隙不补。
 */
export function joints4(layout) {
    const cells = new Set(Object.values(layout).filter(n => isCell(n)));
    const out = [];
    for (const n of [...cells].sort((a, b) => a - b)) {
        const { r, c } = rc(n);
        if (c + 1 < DESK_COLS && cells.has(n + 1)) out.push({ dir: 'h', r, c });
        if (r + 1 < DESK_ROWS && cells.has(n + DESK_COLS)) out.push({ dir: 'v', r, c });
    }
    return out;
}

/** 按视觉位置（行优先）排好的应用 id：键盘 Tab 顺序、"焦点落在第一个应用"都按它 */
export function visualOrder(layout) {
    return Object.keys(layout).sort((a, b) => layout[a] - layout[b]);
}

/** 格子序号 → {r, c}（给界面放 grid-row / grid-column 用） */
export const cellRC = rc;
