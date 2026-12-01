// 手机桌面图标的摆放（纯逻辑，不碰 DOM、不碰存储；2026-12-02，第二版）。
//
// 桌面是一张看不见的格子，列数 / 行数按屏幕算（gridSize）：列数 = 可用宽度 ÷ 一格最小宽度 MIN_CELL_W，向下取整，至少 MIN_COLS；
// 行数 = 可用高度 ÷ 一行最小高度 MIN_ROW_H，至少 MIN_ROWS。每个应用占一格，格子可以空着。
//
// 位置 = [行, 列]（都从 0 起）。布局 DeskLayout = { 应用 id: [行, 列] }，是"某个列数下"的布局。
// 存储 DeskStore = { "<列数>": DeskLayout, … }：**按列数分别记**——在 4 列下摆好的到了 6 列的屏上各用各的，回到 4 列原样还在。
//   某个列数没有记录时，从最接近的列数（一样近取少的）推一个：行列原样搬过来，超出范围或撞格的放进第一个空格；都没有就用默认排列。
//   旧格式（第一版的 { 应用 id: 格子序号 }，按 4 列解释）读入时自动转换成 { "4": … }。
// 行数变少、某个图标落在可见行之外时：显示时把它挪进第一个空格（visibleLayout），存储里那一份不改，行数回来了还回原位。
//
// 两种主题装饰的规则（用户定的）：
//   · bubble gum：按**八个方向**相邻（上下左右 + 斜角）把图标归成组，每组一块矩形全息面板 = 这组格子的外接矩形；
//     外接矩形可以互相重叠（用户要的纵深感），叠放次序固定：越靠右下的组越在上面（stackOrder）。
//   · mi vida：**同一行左右相邻**的图标，方形小包装边对边直接相接（一排"连包"，共用一条撕口线）；上下挨着也不相连（joinsH）。

export const MIN_COLS = 4;
export const MIN_ROWS = 5;
export const MIN_CELL_W = 88;    // 一格最小宽度（px）：图标 58–62px + 名字（最长的 CLIPPINGS）不挤
export const MIN_ROW_H = 96;     // 一行最小高度（px）：顶上留白 10 + 图标 62 + 间距 + 名字一行
const MAX_ROW = 200;             // 存储里行号的上限（防坏数据）；可见行数之外的照样记着

/** 按桌面可用的宽高（px）算格子：{cols, rows} */
export function gridSize(width, height) {
    const f = (v, min, step) => Math.max(min, Number.isFinite(v) && v > 0 ? Math.floor(v / step) : min);
    return { cols: f(width, MIN_COLS, MIN_CELL_W), rows: f(height, MIN_ROWS, MIN_ROW_H) };
}

const key = p => p[0] + ',' + p[1];
const isPos = (p, cols) => Array.isArray(p) && p.length === 2 && Number.isInteger(p[0]) && Number.isInteger(p[1])
    && p[0] >= 0 && p[0] < MAX_ROW && p[1] >= 0 && p[1] < cols;

/** 默认排列：按应用清单的顺序从左上角起行优先排 */
export function defaultLayout(appIds, cols) {
    const out = {};
    appIds.forEach((id, i) => { out[id] = [Math.floor(i / cols), i % cols]; });
    return out;
}

/** 行优先的第一个空格（taken 是 key 的集合） */
function firstEmpty(taken, cols, rows = MAX_ROW) {
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (!taken.has(r + ',' + c)) return [r, c];
    return null;
}

/**
 * 把某个列数下的布局（可能是坏的、从别的列数搬来的）整理成合法布局：
 *   · 只认清单里的应用（多出来的 id 丢掉）；位置要是 [整数行, 整数列]、列在 0..cols-1，且没被清单里排在前面的应用占了（先到先得）；
 *   · 没有合法位置的（新应用、坏数据、搬过来超出列数的）依次放进第一个空格（行优先）。
 * 不是对象 = 默认排列。永远返回每个应用都有一格的布局。
 */
export function normalizeLayout(raw, appIds, cols) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!src) return defaultLayout(appIds, cols);
    const out = {};
    const taken = new Set();
    const rest = [];
    for (const id of appIds) {
        const p = Object.prototype.hasOwnProperty.call(src, id) ? src[id] : undefined;
        if (isPos(p, cols) && !taken.has(key(p))) { out[id] = [p[0], p[1]]; taken.add(key(p)); } else rest.push(id);
    }
    for (const id of rest) { const p = firstEmpty(taken, cols); out[id] = p; taken.add(key(p)); }
    return out;
}

/**
 * 存储里读出来的东西 → { 列数: 原始布局 }（每份布局还没整理，layoutFor 再整理）。
 *   · 新格式：键是正整数（≥ MIN_COLS）的字符串、值是对象；别的键丢掉；
 *   · 旧格式（值里有数字：第一版的 { 应用 id: 格子序号 }）：按 4 列换算成 { "4": { id: [行, 列] } }；
 *   · 别的（null、数组、字符串……）= 什么都没记录 = {}。
 */
export function parseStore(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const vals = Object.values(raw);
    if (vals.some(v => typeof v === 'number')) {
        const four = {};
        for (const [id, n] of Object.entries(raw)) if (Number.isInteger(n) && n >= 0) four[id] = [Math.floor(n / 4), n % 4];
        return { 4: four };
    }
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        const n = Number(k);
        if (Number.isInteger(n) && n >= MIN_COLS && n <= 64 && String(n) === k && v && typeof v === 'object' && !Array.isArray(v)) out[n] = v;
    }
    return out;
}

/** 这个列数用哪份记录：自己的；没有就最接近的列数（一样近取少的）；都没有 = null */
export function sourceCols(store, cols) {
    const ks = Object.keys(store).map(Number);
    if (!ks.length) return null;
    if (ks.includes(cols)) return cols;
    return ks.sort((a, b) => Math.abs(a - cols) - Math.abs(b - cols) || a - b)[0];
}

/** 某个列数下的（存储层面的）布局：见文件头。返回整理好的合法布局（行号可以超出可见行数） */
export function layoutFor(store, appIds, cols) {
    const k = sourceCols(store, cols);
    return normalizeLayout(k === null ? null : store[k], appIds, cols);
}

/**
 * 显示用的布局：行号 ≥ rows 的图标（看不见）挪进可见范围里的第一个空格（按清单顺序挪），别的原样。
 * 可见格子都满了的（不会发生：最少 4 × 5 = 20 格）就不在结果里。
 */
export function visibleLayout(layout, rows, cols) {
    const out = {};
    const taken = new Set();
    const off = [];
    for (const [id, p] of Object.entries(layout)) {
        if (p[0] < rows && p[1] < cols) { out[id] = p; taken.add(key(p)); } else off.push(id);
    }
    for (const id of off) {
        const p = firstEmpty(taken, cols, rows);
        if (!p) continue;
        out[id] = p; taken.add(key(p));
    }
    return out;
}

/** 两个布局是不是一样（只比清单里的应用） */
export function sameLayout(a, b, appIds) {
    return appIds.every(id => a[id] && b[id] && a[id][0] === b[id][0] && a[id][1] === b[id][1]);
}

/** 哪个应用在这一格（没有 = null） */
export function appAt(layout, pos) {
    for (const [id, p] of Object.entries(layout)) if (p[0] === pos[0] && p[1] === pos[1]) return id;
    return null;
}

/**
 * 把应用挪到 pos：空格 = 移过去；有别的图标 = 两者交换；原位 / 位置不合法 = 原样返回（同一个对象）。返回新对象。
 * cols 给了就检查列的范围。
 */
export function moveApp(layout, id, pos, cols = Infinity) {
    const from = layout[id];
    if (!from || !Array.isArray(pos) || !Number.isInteger(pos[0]) || !Number.isInteger(pos[1]) || pos[0] < 0 || pos[1] < 0 || pos[1] >= cols) return layout;
    if (from[0] === pos[0] && from[1] === pos[1]) return layout;
    const other = appAt(layout, pos);
    const out = { ...layout, [id]: [pos[0], pos[1]] };
    if (other) out[other] = from;
    return out;
}

/**
 * 在显示的布局上拖了一次之后，存储里那一份怎么改：显示位置变了的应用（被拖的、被换走的）记成新的显示位置；
 * 没动的原样（包括因为行数不够被临时挪开的——它们存储里的位置不改）。返回新的存储布局。
 */
export function applyVisibleMove(stored, visible, nextVisible) {
    const out = { ...stored };
    for (const [id, p] of Object.entries(nextVisible)) {
        const v = visible[id];
        if (!v || v[0] !== p[0] || v[1] !== p[1]) out[id] = [p[0], p[1]];
    }
    return out;
}

/** 按八个方向相邻分组（连通块）。返回 [[[行, 列]…]…]：组内行优先排，组按各自第一个位置排（结果稳定） */
export function groups8(layout) {
    const cells = new Map(Object.values(layout).map(p => [key(p), p]));
    const order = [...cells.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const seen = new Set();
    const out = [];
    for (const start of order) {
        if (seen.has(key(start))) continue;
        const group = [];
        const stack = [start];
        seen.add(key(start));
        while (stack.length) {
            const p = stack.pop();
            group.push(p);
            for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
                const k = (p[0] + dr) + ',' + (p[1] + dc);
                if ((dr || dc) && cells.has(k) && !seen.has(k)) { seen.add(k); stack.push(cells.get(k)); }
            }
        }
        out.push(group.sort((a, b) => a[0] - b[0] || a[1] - b[1]));
    }
    return out;
}

/** 一组位置的外接矩形 {r1, c1, r2, c2}（含两端） */
export function boundRect(group) {
    let r1 = Infinity, c1 = Infinity, r2 = -Infinity, c2 = -Infinity;
    for (const [r, c] of group) { r1 = Math.min(r1, r); c1 = Math.min(c1, c); r2 = Math.max(r2, r); c2 = Math.max(c2, c); }
    return { r1, c1, r2, c2 };
}

/**
 * 叠放次序：越靠右下的越在上面。比较顺序：右下角 (r2 + c2) → 左上角 (r1 + c1) → r2 → c2 → r1 → c1，都是小的在下面。
 * 只由矩形本身算出来，所以同一个布局永远是同一个次序（拖动时不闪）。返回排好的新数组（下面的在前）。
 */
export function stackOrder(rects) {
    const k = x => [x.r2 + x.c2, x.r1 + x.c1, x.r2, x.c2, x.r1, x.c1];
    return [...rects].sort((a, b) => {
        const ka = k(a), kb = k(b);
        for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
        return 0;
    });
}

/** bubble gum 的全息面板：每组一个外接矩形，已按叠放次序排好（下面的在前） */
export function deskPanels(layout) {
    return stackOrder(groups8(layout).map(boundRect));
}

/** mi vida 的连包：每个应用左 / 右是否有同一行紧挨着的图标 → { id: {l, r} }。上下不算 */
export function joinsH(layout) {
    const cells = new Set(Object.values(layout).map(key));
    const out = {};
    for (const [id, [r, c]] of Object.entries(layout)) out[id] = { l: cells.has(r + ',' + (c - 1)), r: cells.has(r + ',' + (c + 1)) };
    return out;
}

/** 按视觉位置（行优先）排好的应用 id：键盘 Tab 顺序、"焦点落在第一个应用"都按它 */
export function visualOrder(layout) {
    return Object.keys(layout).sort((a, b) => layout[a][0] - layout[b][0] || layout[a][1] - layout[b][1]);
}
