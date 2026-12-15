// 手机 Settings「关于 Juttu」页里的「更新日志」一块（由 tab-misc.js renderAboutPage 挂在「版本与更新」后面）。
// 数据来自项目根的 changelog.md（解析在 src/changelog.js）。
// 规矩：
//   - 默认折叠，**不展开就不取文件**（一个请求都不发）；第一次展开才 fetch 一次，之后收起再展开用内存里的，不重取。
//   - 折叠控件用 <details>/<summary>（和日历「已结束」、思维链折叠同一种现成做法），不画新按钮。
//   - 一页 5 个日期；只有一页时不画翻页；空 / 没取到 / 取失败一律只显示一句「不告诉你」，不弹提示。
//   - 文字全部走 h() 的文本子节点（textContent），绝不当 HTML。
//   - 展开状态和页码留在模块变量里：renderAboutPage 每次进页都会重画整页，重画不能把它们丢了（和 pwa-ui.js 的 checkMsg 同一个思路）。

import { h } from './dom.js';
import { parseChangelog } from '../changelog.js';

const PAGE_SIZE = 5;
const EMPTY_TEXT = '不告诉你';   // 用户定的文案，一字不改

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
    const det = h('details', { 'data-fk': 'about-log' },
        h('summary', null, '更新日志'),
        h('div', { 'data-fk': 'about-log-list' }));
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

function paint(list) {
    if (!days || !days.length) {
        list.replaceChildren(h('div', { class: 'dim', 'data-fk': 'about-log-empty' }, EMPTY_TEXT));
        return;
    }
    const pages = Math.ceil(days.length / PAGE_SIZE);
    page = Math.min(Math.max(page, 0), pages - 1);
    const kids = days.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(d =>
        h('div', { class: 'about-log-day', 'data-fk': 'about-log-day' },
            h('div', { class: 'section-title' }, d.date),
            ...d.lines.map(t => h('div', null, t))));
    if (pages > 1) {
        const go = n => { page = n; paint(list); };
        kids.push(h('div', { class: 'row' },
            h('button', { class: 'btn', 'data-fk': 'about-log-prev', disabled: page <= 0, onclick: () => go(page - 1) }, '上一页'),
            h('span', { 'data-fk': 'about-log-page' }, `${page + 1} / ${pages}`),
            h('button', { class: 'btn', 'data-fk': 'about-log-next', disabled: page >= pages - 1, onclick: () => go(page + 1) }, '下一页')));
    }
    list.replaceChildren(...kids);
}
