// 聊天内搜索：右侧面板「记忆」页签最上面一个搜索框，匹配结果一行一条列在框下面；点一条 = 聊天区滚到那一楼（窄屏同时收起抽屉）。
// 搜的是当前存档每一楼的原文。原来的入口（Meetup 里的按钮、聊天区上方的搜索栏）都去掉了。
// 记忆页每次重画都 replaceChildren，所以搜索块是一个常驻节点（searchPanel），由 memory.js 通过 mountMemoryTab 每次重新挂回去。
//
// 设计要点（为什么这么写）：
//   1. 匹配只在 state.chat 的原文字符串上做（纯函数在 ../chat-search-core.js），不碰 DOM，几千楼也不卡。
//   2. DOM 里只给"点了的那一条结果所在的那一楼"加高亮：楼层加边框 class，楼内文字里的命中片段包进 <mark>。
//      这些都只是显示层的临时装饰：每次重画高亮前先 clearDom() 全部拆掉；消息编辑取的是 state.chat[i].content
//      （见 chat.js editMessage），不是从 DOM 读文字，所以 <mark> 不可能被带进编辑框或存档。
//   3. 不对渲染后的 HTML 字符串做替换（那会把标签属性、脚本里的词也替换坏）。只遍历文本节点，
//      并跳过 script / style / 代码块 / 输入框 / iframe 里的内容。
//   4. 聊天变化（renderChat 末尾通知 chatChanged）时做防抖的轻量重算；存档换了（persist.epoch 变了）就整个复位。
//      注意：本文件被 chat.js 和 app.js 互相引用，顶层只放声明，不调用兄弟 ui 模块的函数。

import { $, h } from './dom.js';
import { closeDrawer } from './drawer.js';
import { state, persist } from './state.js';
import { searchMessages, makeMatcher, escapeRegExp } from '../chat-search-core.js';

export { searchMessages, makeMatcher, escapeRegExp };

const MARK_CLASS = 'st-search-mark';
const HIT_CLASS = 'search-hit';
/** 这些祖先里的文字不做楼内高亮（前端卡 iframe 里面本来就够不着，这里只防它的外壳） */
const SKIP_SELECTOR = 'script, style, pre, code, textarea, iframe, .smalltalk-frontend, mark';

const st = {
    query: '',
    hits: [],       // 命中的楼层下标
    cur: -1,        // 点过的那一楼（-1 = 没点）
    epoch: -1,      // 搜索时所在的存档；换了就复位
    timer: 0,
};

/** 拆掉所有临时装饰：楼层边框 class、<mark>（还原成普通文字节点）。没有高亮时调用也无副作用 */
export function clearDom() {
    const box = $('#chat');
    if (!box) return;
    for (const row of box.querySelectorAll(`.${HIT_CLASS}`)) row.classList.remove(HIT_CLASS);
    for (const m of box.querySelectorAll(`mark.${MARK_CLASS}`)) {
        const parent = m.parentNode;
        m.replaceWith(document.createTextNode(m.textContent));
        parent?.normalize();   // 把拆开的相邻文字节点并回去，DOM 恢复成高亮前的样子
    }
}

/** 给一楼里的普通文字节点里的命中片段包上 <mark> */
function markInRow(row, query) {
    const body = row.querySelector('.mes_text');
    const re = makeMatcher(query);
    if (!body || !re) return;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
        acceptNode: n => n.parentElement?.closest(SKIP_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);   // 先收集再改，免得改着改着遍历乱了
    for (const node of nodes) {
        const text = node.nodeValue;
        re.lastIndex = 0;
        let last = 0, m, frag = null;
        while ((m = re.exec(text))) {
            if (m[0] === '') { re.lastIndex++; continue; }
            frag ??= document.createDocumentFragment();
            if (m.index > last) frag.append(text.slice(last, m.index));
            const mark = document.createElement('mark');
            mark.className = MARK_CLASS;
            mark.textContent = m[0];
            frag.append(mark);
            last = m.index + m[0].length;
        }
        if (!frag) continue;
        if (last < text.length) frag.append(text.slice(last));
        node.replaceWith(frag);
    }
}

let panel = null, input = null, results = null;

/** 搜索块（输入框 + 结果区）。常驻节点，第一次用到时建 */
function searchPanel() {
    if (panel) return panel;
    input = h('input', { id: 'chat-search-input', type: 'text', placeholder: '搜索这个存档的聊天记录（不分大小写）', autocomplete: 'off', 'aria-label': '搜索关键词' });
    results = h('div', { id: 'chat-search-results', hidden: true });
    panel = h('div', { id: 'mem-search' }, input, results);
    input.addEventListener('input', () => { st.query = input.value; st.epoch = persist.epoch; st.cur = -1; refresh(); });
    input.addEventListener('keydown', e => {
        if (e.isComposing) return;   // 输入法选词时的回车不算
        if (e.key === 'Enter' && st.hits.length) { e.preventDefault(); goTo(st.hits[0]); }
        if (e.key === 'Escape' && st.query) { e.preventDefault(); clearSearch(); }
    });
    return panel;
}

/** 记忆页重画：把搜索块放在最上面再放页面内容；输入框原来有焦点的话重画完放回去（节点被摘下再挂上会失焦） */
export function mountMemoryTab(tab, kids) {
    const p = searchPanel();
    const focused = document.activeElement === input;
    const sel = focused ? [input.selectionStart, input.selectionEnd] : null;
    tab.replaceChildren(p, ...kids);
    if (focused) { input.focus(); try { input.setSelectionRange(...sel); } catch { /* 忽略 */ } }
}

/** 带关键词前后一小段的片段，关键词加粗（用 <b>，文字全部走 textContent，不会解析原文里的 HTML） */
function snippet(text, query) {
    const flat = text.replace(/\s+/g, ' ');
    const re = makeMatcher(query);
    const m = re ? re.exec(flat) : null;
    const box = h('div', { class: 'cs-snip' });
    if (!m) { box.textContent = flat.slice(0, 60); return box; }
    const from = Math.max(0, m.index - 20), to = Math.min(flat.length, m.index + m[0].length + 30);
    if (from > 0) box.append('…');
    box.append(flat.slice(from, m.index), h('b', null, m[0]), flat.slice(m.index + m[0].length, to));
    if (to < flat.length) box.append('…');
    return box;
}

const RESULT_CAP = 300;   // 结果行最多画这么多（数字照实显示），免得一个常见字画出几千行

function paintResults() {
    if (!results) return;
    if (!st.query) { results.hidden = true; results.replaceChildren(); return; }
    results.hidden = false;
    const n = st.hits.length;
    const kids = [h('div', { id: 'chat-search-count', class: 'dim', 'aria-live': 'polite' }, n ? `${n} 处匹配` : '没有匹配')];
    if (n) {
        kids.push(h('div', { class: 'cs-list' }, ...st.hits.slice(0, RESULT_CAP).map(i => {
            const msg = state.chat[i];
            return h('button', { type: 'button', class: 'cs-item', 'data-i': i, title: '在聊天里定位到这一楼', onclick: () => goTo(i) },
                h('div', { class: 'cs-meta' }, `#${i} · ${msg.name || (msg.role === 'user' ? '你' : '角色')}`),
                snippet(String(msg.content), st.query));
        })));
        if (n > RESULT_CAP) kids.push(h('div', { class: 'dim' }, `只列出前 ${RESULT_CAP} 条`));
    }
    results.replaceChildren(...kids);
}

/** 只给点了的那一楼加装饰：楼层边框 + 楼内文字里的命中包进 <mark>。重画前先全部拆掉 */
function paintRow(scroll) {
    clearDom();
    if (st.cur < 0 || !st.query) return;
    const row = $('#chat').children[st.cur];
    if (!row) return;
    row.classList.add(HIT_CLASS);
    // 编辑中 / 流式输出中的楼层里放的是输入框 / 会被整段覆盖的内容，不做楼内高亮，只留边框
    if (!row.classList.contains('editing') && !row.classList.contains('streaming')) markInRow(row, st.query);
    if (scroll) row.scrollIntoView({ block: 'center' });
}

function goTo(i) {
    st.cur = i;
    paintRow(true);
    closeDrawer();   // 窄屏：抽屉盖着聊天区，收起才看得到；宽屏什么也不做
}

/** 重新匹配并重画结果区。聊天变化时停在原来点的那一楼（它没了就不再标） */
function refresh() {
    st.hits = searchMessages(state.chat, st.query);
    if (!st.hits.includes(st.cur)) st.cur = -1;
    paintResults();
    paintRow(false);
}

/** 清空关键词：结果区收起，聊天里的装饰拆掉 */
export function clearSearch() {
    clearTimeout(st.timer);
    st.query = ''; st.hits = []; st.cur = -1;
    if (input) input.value = '';
    paintResults();
    clearDom();
}

/** 打开面板的记忆页并聚焦搜索框（给快捷键 / 别的入口用；目前没有人调） */
export function focusSearch() {
    $('#tabs button[data-tab="memory"]')?.click();
    searchPanel();
    input.focus();
}

/**
 * renderChat 末尾调用：聊天内容（新消息、编辑、删除、swipe、重新生成…）可能变了。
 * 换了存档（epoch 变了）立刻清空；否则防抖后重算（流式片段不走 renderChat，所以不会每个片段都算）。
 */
export function chatChanged() {
    if (!st.query) return;
    if (st.epoch !== persist.epoch) { clearSearch(); return; }
    clearTimeout(st.timer);
    st.timer = setTimeout(() => { if (st.query) refresh(); }, 150);
}

export function bindChatSearch() {
    searchPanel();
}
