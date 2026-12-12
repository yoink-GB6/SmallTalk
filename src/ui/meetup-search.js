// Meetup 首页的「按名字搜角色卡」（只在内存里，不写任何存储，不发请求）。
//
// 样子照手机 Chat 里 Chats 搜索（ui/phone/chat/chat-find.js）：同一套 class（ph-find-bar / ph-find-input / 取消按钮），
// 输入框在列表顶上、粘性定位；后退键把「搜索开着」算一层（phone.js onAppLayers，和 chat-app.js 的 'find' 层同一个机制），
// 后退 = 关掉搜索、清空关键词。后退处理里不 pushState（层栈自己管）。
//
// 做法：不改卡的数据、不改画树的流程。tab-archive.js draw() 画完后调 applyMeetupFilter(tab)，
// 只是把名字不匹配的 .arch-card 藏起来（display:none）；展开 / 收起状态、选择模式的勾选都留在原来的集合里，一点没动。
// 搜索按钮在列表上面那一排按钮的最后一个（tab-archive.js 用 searchButton() 画），点击用文档级的代理接。
//
// 本模块是叶子（只导入 dom.js 和 phone.js），不会和 tab-archive.js 绕圈；tab-archive 在顶层调 bindMeetupSearch 把「重画」交进来。

import { h } from './dom.js';
import { onAppLayers, onPhoneShown, phoneNavChanged } from './phone/phone.js';

let open = false;            // 搜索栏开着
let hooks = { redraw: () => {}, writer: () => false };
let bar = null, input = null, none = null;

/** tab-archive.js 顶层调一次：redraw = 重画这一页（开 / 关搜索栏时用）；writer = 现在是不是写卡页占着这一页 */
export function bindMeetupSearch(h2) { hooks = { ...hooks, ...h2 }; }

const norm = s => String(s ?? '').trim().toLowerCase();
/** 名字是否匹配关键词（不分大小写的子串；前后空白忽略；空 = 全匹配） */
export const nameMatches = (name, keyword) => { const k = norm(keyword); return k === '' || norm(name).includes(k); };

function build() {
    if (bar) return;
    input = h('input', { type: 'search', class: 'ph-me-input ph-find-input', 'data-fk': 'meetup-search-input', placeholder: '搜索角色', 'aria-label': '按名字搜索角色卡',
        autocomplete: 'off', enterkeyhint: 'search', oninput: () => applyMeetupFilter() });
    const close = h('button', { type: 'button', class: 'btn ph-find-clear', 'data-fk': 'meetup-search-close', 'aria-label': '关闭搜索', onclick: () => closeMeetupSearch() }, '取消');
    bar = h('div', { class: 'ph-find-bar', 'data-fk': 'meetup-search-bar' }, input, close);
    none = h('p', { class: 'dim', 'data-fk': 'meetup-search-none', hidden: true, style: 'text-align:center;margin:12px 0' }, '没有找到');
}

/** 列表上面那一排按钮里的「搜索」（导入、选择、写卡、搜索）：点击由文件末尾的文档级代理接，这里只画；每次重画都重新画一个 */
export function searchButton() {
    return h('button', { type: 'button', 'data-fk': 'meetup-search', 'aria-pressed': String(open), title: '按名字搜索角色卡' }, '搜索');
}

/** draw() 开头用：搜索开着时放在列表最前面的节点（输入框那一行 + 「没有找到」）；没开 / 写卡页占着 = 没有 */
export function searchBarNodes() {
    if (!open || hooks.writer()) return [];
    build();
    return [bar, none];
}

/** 这个名字的卡现在看不看得见（搜索关着 = 都看得见）。选择模式的「全选」用它：只选看得见的（用户 2026-12-12 定的，所见即所得） */
export function meetupNameShown(name) { return nameMatches(name, open && input ? input.value : ''); }

/** draw() 画完后调：按输入框里的词藏 / 显卡；不传 tab 时在现有的页上做（打字时只过滤、不重画） */
export function applyMeetupFilter(tab = document.querySelector('#tab-archive')) {
    if (!tab) return;
    const k = open && input ? input.value : '';
    let shown = 0, total = 0;
    for (const el of tab.querySelectorAll('.arch-card')) {
        total++;
        const ok = nameMatches(el.dataset.cardName, k);
        el.style.display = ok ? '' : 'none';
        if (ok) shown++;
    }
    if (none) none.hidden = !(open && norm(k) !== '' && total > 0 && shown === 0);
}

function syncButton() {
    for (const b of document.querySelectorAll('[data-fk="meetup-search"]')) b.setAttribute('aria-pressed', String(open));
}

export function openMeetupSearch() {
    if (open || hooks.writer()) return;
    register();
    open = true;
    syncButton();
    phoneNavChanged();
    hooks.redraw();
    input?.focus({ preventScroll: true });
}

/** 关搜索：清词、拿掉搜索栏、恢复完整列表（不整页重画，离开 Meetup 时也不白画） */
export function closeMeetupSearch() {
    if (!open) return;
    open = false;
    if (input) input.value = '';
    bar?.remove();
    syncButton();
    applyMeetupFilter();
    phoneNavChanged();
}

export const meetupSearchOpen = () => open;

// 「搜索」按钮（上面 searchButton 画的，在列表上面那一排最后一个，data-fk="meetup-search"）：点一下开，再点一下关
document.addEventListener('click', e => {
    if (e.target?.closest?.('[data-fk="meetup-search"]')) { if (open) closeMeetupSearch(); else openMeetupSearch(); }
});

// 向 phone.js 登记的两件事放在第一次打开搜索时做、不在模块顶层：本模块经 tab-archive.js 被加载时，phone.js 可能还在求值中
// （UI 模块有故意保留的循环依赖，顶层不能调别的模块的函数）；搜索没打开过就没有需要登记的
let registered = false;
function register() {
    if (registered) return;
    registered = true;
    // 后退键：搜索开着算 Meetup 里的一层
    onAppLayers('meetup', () => (open && !hooks.writer() ? [{ id: 'search', close: closeMeetupSearch }] : []));
    // 离开 Meetup（回桌面 / 进存档收起手机）：搜索关掉，再回来是关着的
    onPhoneShown(view => { if (view !== 'meetup') closeMeetupSearch(); });
}
