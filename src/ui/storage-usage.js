// Settings →「备份」页最下面的「存储占用」：点「计算占用」才算（几百 MB 的音乐也不会在打开页面时卡一下）。
// 只读：遍历主库的键，一批一批读值、估大小、丢掉，批与批之间让出主线程；Blob 只取 .size 不读内容。
// 只读标签页里也能算。不写任何东西。接口列表之类的键只算大小，值不显示、不进日志。
import { store } from '../store.js';
import { CATEGORIES, categoryOf, valueBytes, formatSize, percentText, summarize, leaderLayout } from '../storage-usage.js';
import { h } from './dom.js';
import { backupRow } from './backup.js';   // 循环依赖：只在函数体里调用

const SVG_NS = 'http://www.w3.org/2000/svg';
const BATCH = 12;

function svg(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
}

/** 最近一次算完的结果 {bytes, browser}（只在内存里，刷新页面就没了） */
let last = null;

const nextTurn =() => new Promise(r => setTimeout(r, 0));

/**
 * 遍历所有键，按类别累加字节数。
 * @param {(done:number,total:number)=>void} [onProgress]
 * @returns {Promise<Record<string, number>>}
 */
export async function measureStorage(onProgress) {
    const keys = await store.keys('');
    const bytes = Object.fromEntries(CATEGORIES.map(c => [c.id, 0]));
    for (let i = 0; i < keys.length; i += BATCH) {
        const part = keys.slice(i, i + BATCH);
        const vals = await Promise.all(part.map(k => store.get(k)));
        part.forEach((k, j) => { bytes[categoryOf(k)] += String(k).length + valueBytes(vals[j]); });
        onProgress?.(Math.min(i + BATCH, keys.length), keys.length);
        await nextTurn();
    }
    return bytes;
}

/** 圆环：每段一个 <circle>，stroke-dasharray 画弧；中间写总计 */
function ringChart(rows, total) {
    const L = leaderLayout(rows);
    const C = 2 * Math.PI * L.R, GAP = 1.2;   // GAP：相邻两段之间的缝（圆周长度单位）
    const summary = rows.map(r => `${r.name} ${formatSize(r.bytes)}，占 ${percentText(r.frac)}`).join('，');
    const root = svg('svg', { viewBox: `0 0 ${L.W} ${L.H}`, class: 'su-ring', role: 'img', 'aria-label': `存储占用圆环图，总计约 ${formatSize(total)}：${summary}` });
    root.setAttribute('data-fk', 'storage-ring');
    for (const s of L.segs) {
        const idx = CATEGORIES.findIndex(c => c.id === s.id);
        const len = s.sweep / 360 * C;
        const dash = Math.max(0.5, len - (L.segs.length > 1 ? GAP : 0));
        root.append(svg('circle', {
            cx: L.cx, cy: L.cy, r: L.R, fill: 'none', 'stroke-width': L.SW, stroke: `var(--chart-${idx + 1})`,
            'stroke-dasharray': `${dash} ${C - dash}`,
            // 从 12 点钟方向起：圆默认从 3 点钟起，转 -90 度；再按累计角度转到本段起点
            transform: `rotate(${s.start - 90} ${L.cx} ${L.cy})`, 'data-seg': s.id,
        }));
    }
    // 引线标注：圆环中间不放字。每个 <g data-fk="storage-row"> = 一条线 + 线上方的名字 + 线下方的大小（不写百分比）
    for (const lb of L.labels) {
        const idx = CATEGORIES.findIndex(c => c.id === lb.id);
        const g = svg('g', { 'data-fk': 'storage-row', 'data-cat': lb.id, 'data-size': lb.line2, 'data-pct': lb.pct });   // data-pct 只给测试用，不画出来
        g.append(svg('polyline', { points: lb.points.map(p => p.map(n => n.toFixed(1)).join(',')).join(' '), fill: 'none', stroke: `var(--chart-${idx + 1})`, 'stroke-width': 1.2 }));
        const t1 = svg('text', { x: lb.tx, y: lb.ty - 3, 'text-anchor': lb.anchor, class: 'su-lb-name', 'font-size': L.font });
        t1.textContent = lb.line1;
        const t2 = svg('text', { x: lb.tx, y: lb.ty + 11, 'text-anchor': lb.anchor, class: 'su-lb-val', 'font-size': L.font });
        t2.textContent = lb.line2;
        g.append(t1, t2);
        root.append(g);
    }
    return root;
}

function resultView(bytes, browserLine) {
    const { rows, total } = summarize(bytes);
    if (!rows.length) return h('div', { class: 'dim' }, '还没有数据。');
    return h('div', { class: 'su-body' }, ringChart(rows, total),
        h('div', { class: 'su-total', 'data-fk': 'storage-total' }, `总计 约 ${formatSize(total)}`),
        browserLine ? h('div', { class: 'dim su-browser', 'data-fk': 'storage-browser' }, browserLine) : null);
}

async function browserReport() {
    try {
        if (!navigator.storage?.estimate) return null;
        const e = await navigator.storage.estimate();
        if (!Number.isFinite(e?.usage) || !Number.isFinite(e?.quota)) return null;
        return `浏览器报告：已用 ${formatSize(e.usage)} / 可用 ${formatSize(e.quota)}（浏览器自己的统计，和上面的估算会有出入）`;
    } catch { return null; }
}

/** 备份页最下面的一块（ui/backup.js backupSection 末尾挂上） */
export function storageUsageSection() {
    // 备份页会被重画（别处状态变了就重建整页）；算完的结果记在模块里，重画后接着显示，不用再算一遍
    const out = h('div', { class: 'su-out', 'data-fk': 'storage-out' }, last ? resultView(last.bytes, last.browser) : null);
    const btn = h('button', { class: 'btn', 'data-fk': 'storage-calc', title: '读一遍本机存储，按类别估算各占多少（只读，不改任何东西；数据多时要几秒）' }, last ? '重新计算' : '计算占用');
    let running = false;
    btn.addEventListener('click', async () => {
        if (running) return;
        running = true; btn.disabled = true;
        out.replaceChildren(h('div', { class: 'dim', 'data-fk': 'storage-progress' }, '计算中…'));
        try {
            const bytes = await measureStorage((d, t) => {
                const el = out.querySelector('[data-fk="storage-progress"]');
                if (el) el.textContent = `计算中… ${d} / ${t}`;
            });
            last = { bytes, browser: await browserReport() };
            out.replaceChildren(resultView(last.bytes, last.browser));
            btn.textContent = '重新计算';
        } catch (e) {
            out.replaceChildren(h('div', { class: 'dim' }, `计算失败：${e?.message ?? e}`));
        } finally { running = false; btn.disabled = false; }
    });
    return h('div', { class: 'su-section', 'data-fk': 'storage-usage' },
        backupRow('storage-head', h('span', null, '存储占用（约，估算）'), btn),
        out);
}
