// 「存储占用」的纯逻辑（Settings → 备份页最下面）：存储键归类、估算一个值占多少字节、格式化大小、算圆环各段。
// 不碰 IndexedDB、不碰 DOM（读取和画图在 ui/storage-usage.js），所以能在 Node 里直接测。
// 全部是估算：IndexedDB 内部的压缩、索引、碎片都不在内，和浏览器自己报的数会有出入。
// 只看键的名字和值的大小；接口列表（含 key）的键会被归到「其它」，但这里不看、不存、不输出它的内容。

/** 用户看得懂的几类（顺序 = 图例顺序 = 圆环顺序） */
export const CATEGORIES = Object.freeze([
    { id: 'chats', name: '聊天记录' },
    { id: 'cards', name: '角色卡' },
    { id: 'phone', name: '手机聊天' },
    { id: 'images', name: '图片' },
    { id: 'music', name: '音乐' },
    { id: 'books', name: '书' },
    { id: 'other', name: '其它' },
]);

const PREFIX = [
    ['chat:', 'chats'],
    ['card:', 'cards'], ['cardvars:', 'cards'], ['cardlist:', 'cards'], ['thumb:', 'cards'],   // 后两个是列表用的派生数据（card-thumb.js）
    ['phonechat:', 'phone'], ['altervid:', 'phone'],   // 后一个：Alter 信里的视频
    ['phoneimg:', 'images'], ['cardbg:', 'images'],   // 后一个：RP 聊天页按角色卡的背景图
    ['music:', 'music'], ['musicart:', 'music'], ['musiclrc:', 'music'],
    ['book:', 'books'], ['bookmeta:', 'books'], ['bookcmt:', 'books'],
];
const EXACT = {
    phone: 'phone', phonemoments: 'phone', phonecal: 'phone', phoneindex: 'phone', alterletters: 'phone',
    musicindex: 'music', musicstate: 'music', bookindex: 'books',
};

/**
 * 存储键 → 类别 id。认不出的（预设、全局设置、接口、索引、缓存……）都是 'other'。
 * @param {string} key
 */
export function categoryOf(key) {
    const k = String(key);
    if (Object.prototype.hasOwnProperty.call(EXACT, k)) return EXACT[k];
    for (const [p, id] of PREFIX) if (k.startsWith(p) && k.length > p.length) return id;
    return 'other';
}

/** 字符串的 UTF-8 字节数（不分配新缓冲，大字符串也不费内存） */
export function utf8Length(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
        else n += 3;
    }
    return n;
}

/**
 * 估算一个存储值的字节数：字符串按 UTF-8，Blob 取 .size（不读内容），ArrayBuffer / TypedArray 取 byteLength，
 * 数组和对象递归累加（键名也算），数字按 8、布尔按 1。有环或太深的不再往下数。
 */
export function valueBytes(v, depth = 0, seen = new Set()) {
    if (v == null) return 0;
    switch (typeof v) {
        case 'string': return utf8Length(v);
        case 'number': return 8;
        case 'boolean': return 1;
        case 'bigint': return 8;
        case 'object': break;
        default: return 0;
    }
    if (typeof Blob !== 'undefined' && v instanceof Blob) return v.size;
    if (v instanceof ArrayBuffer) return v.byteLength;
    if (ArrayBuffer.isView(v)) return v.byteLength;
    if (depth > 40 || seen.has(v)) return 0;
    seen.add(v);
    let n = 0;
    if (Array.isArray(v)) {
        for (const it of v) n += valueBytes(it, depth + 1, seen);
    } else {
        for (const k of Object.keys(v)) n += utf8Length(k) + valueBytes(v[k], depth + 1, seen);
    }
    seen.delete(v);
    return n;
}

/** 字节 → 「12 KB / 3.4 MB / 1.25 GB」；不到 1 KB 写「N B」 */
export function formatSize(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b < 1024) return `${Math.round(b)} B`;
    if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
    if (b < 1024 * 1024 * 1024) return `${Math.round(b / 1024 / 1024 * 10) / 10} MB`;
    return `${Math.round(b / 1024 / 1024 / 1024 * 100) / 100} GB`;
}

/** 百分比文字：一位小数；不到 0.1% 写「<0.1%」 */
export function percentText(frac) {
    const p = frac * 100;
    if (p > 0 && p < 0.05) return '<0.1%';
    return `${(Math.round(p * 10) / 10).toFixed(1)}%`;
}

/**
 * 各类字节数 → 图例行（只留大于 0 的，按 CATEGORIES 的顺序）+ 总计。
 * @param {Record<string, number>} bytes  类别 id → 字节数
 * @returns {{rows: Array<{id:string,name:string,bytes:number,frac:number}>, total:number}}
 */
export function summarize(bytes) {
    const total = CATEGORIES.reduce((s, c) => s + Math.max(0, bytes[c.id] || 0), 0);
    const rows = [];
    for (const c of CATEGORIES) {
        const b = Math.max(0, bytes[c.id] || 0);
        if (b > 0) rows.push({ id: c.id, name: c.name, bytes: b, frac: total ? b / total : 0 });
    }
    return { rows, total };
}

/**
 * 圆环各段：每段 {id, start, sweep}（单位：度，从 12 点钟方向顺时针）。
 * 占比太小的段按 minSweep 撑成可见的小段，多出来的从大段里按比例扣掉，所以 sweep 加起来恒为 360。
 * @param {Array<{id:string,frac:number}>} rows
 * @param {number} [minSweep=4]
 */
export function ringSegments(rows, minSweep = 4) {
    const n = rows.length;
    if (!n) return [];
    const min = Math.min(minSweep, 360 / n);
    const sweeps = rows.map(r => r.frac * 360);
    const small = sweeps.map(s => s < min);
    const fixed = small.filter(Boolean).length * min;
    const bigSum = sweeps.reduce((s, v, i) => s + (small[i] ? 0 : v), 0);
    const room = 360 - fixed;
    // 大段按比例缩到剩下的空间里；缩完仍可能压到 min 以下的（极端比例）不再递归，min 取 360/n 上限已保证空间够
    const out = sweeps.map((s, i) => small[i] ? min : (bigSum ? s * room / bigSum : room / (n - small.filter(Boolean).length || 1)));
    let at = 0;
    return rows.map((r, i) => { const seg = { id: r.id, start: at, sweep: out[i] }; at += out[i]; return seg; });
}

// ───────────────────────────── 引线标注（「蜘蛛腿」）布局 ─────────────────────────────

/** 估算一段文字在 fontSize 下的宽度（CJK 全角按 1 个字号宽，其余按 0.58） */
export function textWidth(s, fontSize = 11) {
    let w = 0;
    for (const ch of String(s)) {
        // 比例字体的大致字宽：全角 1、数字 0.56、大写 0.8、百分号 0.85、点 / 空格 / 间隔号 0.3、其余 0.6（宁可略宽，不让标注出界）
        const c = ch.charCodeAt(0);
        w += fontSize * (c > 0x2e80 ? 1 : c >= 48 && c <= 57 ? 0.56 : c >= 65 && c <= 90 ? 0.8 : ch === '%' ? 0.85 : '. ·'.includes(ch) ? 0.3 : 0.6);
    }
    return w;
}

/**
 * 圆环 + 引线标注的整体布局（全部是 viewBox 坐标，没有 DOM）：
 *  - 每段从中点角度的外缘出发，沿半径方向伸出一小段（肘点），再连到标注文字的边缘；
 *  - 中点在右半边（sin ≥ 0）的标注放右列、左对齐，否则放左列、右对齐；
 *  - 各列内按肘点的纵向位置排序，相邻标注的中心至少隔 gapY：先从上往下推开，超出下沿再从下往上收回；
 *  - 画布高度按最挤的那一列需要的行数撑开（圆环始终在正中）。
 * @param {Array<{id:string,name:string,bytes:number,frac:number}>} rows  summarize() 的 rows
 * @param {{W?:number,R?:number,SW?:number,gapY?:number,font?:number,minSweep?:number}} [o]
 * @returns {{W:number,H:number,cx:number,cy:number,R:number,SW:number,font:number,labels:Array<{id:string,side:'l'|'r',points:number[][],tx:number,ty:number,anchor:string,line1:string,line2:string,pct:string,width:number}>,segs:ReturnType<typeof ringSegments>}}
 */
export function leaderLayout(rows, o = {}) {
    const W = o.W ?? 340, R = o.R ?? 60, SW = o.SW ?? 14, gapY = o.gapY ?? 28, font = o.font ?? 11;
    const segs = ringSegments(rows, o.minSweep ?? 4);
    const cx = W / 2, outer = R + SW / 2, r1 = outer + 9, tOff = r1 + 8, pad = 18;   // pad：最上 / 最下一个标注到画布边的距离（名字在线上方约 15，大小在线下方约 14）
    const items = segs.map((s, i) => {
        const th = (s.start + s.sweep / 2) * Math.PI / 180;
        const sx = Math.sin(th), cy0 = -Math.cos(th);
        const side = sx >= 0 ? 'r' : 'l';
        const row = rows[i];
        return { id: s.id, side, sx, cy0, ey: cy0 * r1, row,
            line1: row.name, line2: formatSize(row.bytes), pct: percentText(row.frac) };
    });
    // 纵向位置（相对圆心，向下为正）。同一列里自上而下的顺序 = 段在圆环上的角度顺序（ey 在半圆内随角度单调），避让只整体推开、不换顺序：
    // 圆心以上的标注往【上】推（远离圆环），圆心以下的往下推；这样挤在 12 点附近的一串极小段会一级一级往上排开，
    // 每条引线都是「沿半径伸出去、直到和自己的标注一样高，再水平接过去」，台阶式展开，互不交叉。
    let minLy = 0, maxLy = 0;
    for (const side of ['l', 'r']) {
        const col = items.filter(x => x.side === side).sort((a, b) => a.ey - b.ey);
        const upper = col.filter(c => c.ey < 0), lower = col.filter(c => c.ey >= 0);
        upper.forEach(c => { c.ly = c.ey; });
        for (let i = upper.length - 2; i >= 0; i--) upper[i].ly = Math.min(upper[i].ly, upper[i + 1].ly - gapY);
        let prev = upper.length ? upper[upper.length - 1].ly : -Infinity;
        for (const c of lower) { c.ly = Math.max(c.ey, prev + gapY); prev = c.ly; }
        for (const c of col) { minLy = Math.min(minLy, c.ly); maxLy = Math.max(maxLy, c.ly); }
    }
    const H = 2 * Math.max(outer + 18, -minLy + pad, maxLy + pad);
    const cy = H / 2;
    const labels = items.map(c => {
        const dir = c.side === 'r' ? 1 : -1;
        const tx = cx + dir * tOff;
        const p0 = [cx + c.sx * outer, cy + c.cy0 * outer];
        // 肘点：能沿半径伸到和标注同高（半径够得到、横向没越过文字起点）就伸过去；够不到（接近 3 / 9 点钟方向）退回 r1 处再斜着接
        const rNeed = Math.abs(c.cy0) > 0.15 ? c.ly / c.cy0 : Infinity;
        const reach = rNeed >= r1 - 1e-6 && rNeed * Math.abs(c.sx) <= tOff - 6;
        const p1 = reach ? [cx + c.sx * rNeed, cy + c.ly] : [cx + c.sx * r1, cy + c.ey];
        c.ly += cy;
        const width = Math.max(textWidth(c.line1, font), textWidth(c.line2, font));
        const p2 = [tx - dir * 3, c.ly];
        // 水平段一直延伸到文字末端：名字写在线的上方、大小写在线的下方
        const p3 = [tx + dir * (width + 2), c.ly];
        return { id: c.id, side: c.side, points: [p0, p1, p2, p3], tx, ty: c.ly, anchor: c.side === 'r' ? 'start' : 'end',
            line1: c.line1, line2: c.line2, pct: c.pct, width };
    });
    return { W, H, cx, cy, R, SW, font, labels, segs };
}
