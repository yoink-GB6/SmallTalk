// 手机 Settings「关于 Juttu」页里的「更新日志」一块（由 tab-misc.js renderAboutPage 挂在「版本与更新」后面）。
// 数据来自项目根的 changelog.md（解析在 src/changelog.js）。
// 规矩：
//   - 默认折叠，**不展开就不取文件**（一个请求都不发）；第一次展开才 fetch 一次，之后收起再展开用内存里的，不重取。
//   - 折叠控件用 <details>/<summary>（和日历「已结束」、思维链折叠同一种现成做法），不画新按钮。
//   - 样子照 RP 聊天页一楼回复的框（.mes）：整个 <details> 就是一个带边框的框，<summary> 是标题栏「更新日志」（点整行展开 / 收起），
//     展开后同一个框往下长，里面依次是内容区（.about-log-list，有最大高度、超出在里面滚）和最下面一行翻页「‹ 1 / 3 ›」。
//   - 内容区按日期成组：组内一条一行靠左，组尾一行「——日期」靠右；留空的日期组内是一条「不告诉你」。
//   - 气泡条目（写法见 src/changelog.js）画成聊天气泡，左的靠左、右的靠右；连着的同一边、同一个名字只在第一条上面写一次名字；一个气泡算一条内容。
//   - 一页最多 10 条内容行，按日期装页、不拆日期；只有一页时不画翻页行；空 / 没取到 / 取失败一律在框里只显示一句「不告诉你」，不弹提示。
//   - 文字全部走 h() 的文本子节点（textContent），绝不当 HTML。
//   - 展开状态和页码留在模块变量里：renderAboutPage 每次进页都会重画整页，重画不能把它们丢了（和 pwa-ui.js 的 checkMsg 同一个思路）。

import { h } from './dom.js';
import { parseChangelog, BLANK_TEXT } from '../changelog.js';

const PAGE_SIZE = 10;   // 按条分页：一个日期下有几行算几条，留空的日期算 1 条
const EMPTY_TEXT = BLANK_TEXT;

let open = false;        // 折叠开关
let page = 0;            // 当前页（0 起）
let days = null;         // null = 还没取；数组 = 已解析（可能为空）
let loading = null;      // 正在取的 Promise（防止连点重复请求）

async function loadOnce() {
    if (days) return;
    if (!loading) {
        loading = (async () => {
            try {
                const r = await fetch('changelog.md');
                days = r.ok ? parseChangelog(await r.text()) : [];   // 404 等：当作空
            } catch { days = []; }                                    // 断网等：当作空，不提示
        })();
    }
    await loading;
}

/** 给 tab-misc.js 用：这一块的容器（同步返回；展开时才去取文件） */
export function changelogSection() {
    const box = h('div', { class: 'about-log', 'data-fk': 'about-log-box' });
    const det = h('details', { class: 'about-log-card', 'data-fk': 'about-log' },
        h('summary', null, '更新日志'),
        h('div', { class: 'about-log-list', 'data-fk': 'about-log-list' }),
        h('div', { class: 'about-log-pager', 'data-fk': 'about-log-pager' }));   // 翻页控件在框里最下面
    det.open = open;
    det.addEventListener('toggle', () => {
        open = det.open;
        if (open) fill(det);
    });
    box.append(det);
    if (open) fill(det);   // 重画时本来就展开着：直接把内容放回去（取过就用内存里的）
    return box;
}

/** 把内容画进 details 里的容器；还没取就先放「…」，取完再画（期间如果被重画 / 收起了，写到旧节点上无害） */
async function fill(det) {
    const list = det.querySelector('[data-fk="about-log-list"]');
    if (!days) {
        list.replaceChildren(h('div', { class: 'dim' }, '…'));
        await loadOnce();
        if (!open) return;
    }
    paint(list);
}

/** 按日期装页：一页最多 PAGE_SIZE 条内容行，再放下一整组会超就换页；同一个日期不拆到两页；单个日期自己就超的独占一页（框里滚动看完） */
function paginate(list) {
    const pages = [];
    let cur = [], n = 0;
    for (const d of list) {
        const size = d.blank ? 1 : d.lines.length;
        if (cur.length && n + size > PAGE_SIZE) { pages.push(cur); cur = []; n = 0; }
        cur.push(d);
        n += size;
    }
    if (cur.length) pages.push(cur);
    return pages;
}

/** 一个日期里的内容节点。气泡的名字单独占一行；「连着」被普通条目或换日期打断 */
function lineNodes(lines) {
    const nodes = [];
    let prev = null;   // 上一条是气泡时记着它，否则 null
    for (const t of lines) {
        if (typeof t === 'string') {
            nodes.push(h('div', { 'data-fk': 'about-log-item' }, t));
            prev = null;
            continue;
        }
        if (t.name && !(prev && prev.side === t.side && prev.name === t.name)) {
            nodes.push(h('div', { class: `dim about-log-bubble-name about-log-${t.side}`, 'data-fk': 'about-log-bubble-name' }, t.name));
        }
        nodes.push(h('div', { class: `about-log-bubble about-log-${t.side}`, 'data-fk': 'about-log-bubble', 'data-side': t.side }, t.text));
        prev = t;
    }
    return nodes;
}

function paint(list) {
    const pager = list.parentNode.querySelector('[data-fk="about-log-pager"]');
    pager.replaceChildren();
    if (!days || !days.length) {
        list.replaceChildren(h('div', { class: 'dim', 'data-fk': 'about-log-empty' }, EMPTY_TEXT));
        return;
    }
    const pages = paginate(days);
    page = Math.min(Math.max(page, 0), pages.length - 1);
    // 每个日期一组：条目一行一条靠左，最后一行「——日期」靠右
    list.replaceChildren(...pages[page].map(d => h('div', { class: 'about-log-day', 'data-fk': 'about-log-day' },
        ...lineNodes(d.blank ? [EMPTY_TEXT] : d.lines),
        h('div', { class: 'dim about-log-date', 'data-fk': 'about-log-date' }, `——${d.date}`))));
    if (pages.length > 1) {
        const go = n => { page = n; paint(list); };
        pager.append(
            h('button', { class: 'btn', 'data-fk': 'about-log-prev', 'aria-label': '上一页', disabled: page <= 0, onclick: () => go(page - 1) }, '‹'),
            h('span', { class: 'dim', 'data-fk': 'about-log-page' }, `${page + 1} / ${pages.length}`),
            h('button', { class: 'btn', 'data-fk': 'about-log-next', 'aria-label': '下一页', disabled: page >= pages.length - 1, onclick: () => go(page + 1) }, '›'));
    }
}
