// 阅读器里「读书评论」的界面零件（2026-12-29，types.js「补记：读书评论」）：跑着时底下那条小状态（停止）、
// 点评论线弹出的浮层里的评论列表（只读）、书末的总书评列表（只读；重新生成 / 编辑在书架的书评弹框里）。
// 画线、点线、浮层本身在 reading-reader.js（和划线是同一套）。这里不发任何请求：生成只从书架的书评弹框点。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { askChoice } from '../../dialog.js';
import { ensurePhoneLoaded } from '../phone-store.js';
import { avatarEl, cardInfo } from '../chat/chat-ui.js';
import { getBookComments } from './reading-comments-store.js';
import { stopComments, commentRun } from './reading-comments-run.js';

/** 跑着时阅读画面底下那条。render(bookId)：在跑的是这本书才显示 */
export function buildRunBar() {
    const text = h('span', { class: 'rd-runbar-text', 'data-fk': 'rd-run-text' });
    const stop = h('button', { type: 'button', class: 'btn rd-popbtn', 'data-fk': 'rd-run-stop', onclick: () => stopComments() }, '停止');
    const bar = h('div', { class: 'rd-runbar', 'data-fk': 'rd-run', role: 'status', hidden: true }, text, stop);
    const render = bookId => {
        const s = commentRun();
        const on = !!s && s.bookId === bookId;
        bar.hidden = !on;
        if (!on) return;
        text.textContent = s.stopping ? '正在停下…' : !s.total ? '正在准备…'
            : `第 ${Math.min(s.done + 1, s.total)} / ${s.total} 次 · ${s.name || '角色'}在写${s.phase === 'review' ? '总书评' : '段评'}`;
        stop.disabled = !!s.stopping;
    };
    return { bar, render };
}

/**
 * 浮层里的评论列表（只读，用户定的：角色写的不给编辑 / 删除）：把 ids 里还在的评论按写的时间画进 box，返回画了几条。
 * @param {HTMLElement} box
 * @param {Object} o
 * @param {Object} o.data        getBookComments 的结果
 * @param {string[]} o.ids       点到的那个位置上的评论
 */
export function fillComments(box, { data, ids }) {
    const list = data.items.filter(c => ids.includes(c.id)).sort((a, b) => a.at - b.at);
    box.replaceChildren(...list.map(c => h('div', { class: 'rd-cmt-item', 'data-fk': 'rd-cmt-item', 'data-id': c.id },
        h('b', { class: 'rd-cmt-name', 'data-fk': 'rd-cmt-name' }, data.names[c.card] || '一位读者'),
        h('div', { class: 'rd-cmt-text', 'data-fk': 'rd-cmt-text' }, c.text))));
    return list.length;
}

/**
 * 书末的总书评列表：谁有总书评，一行一个（头像 + 名字），点开只读看全文。一篇都没有 = 整块藏起来。
 * 顺序：现在勾着的按勾的顺序，后面接取消了勾、但写过总书评的。
 * @param {HTMLElement} box
 * @param {Object} data          getBookComments 的结果
 * @param {() => boolean} alive  读角色卡期间换了书 / 评论又变了 = false，不画旧的
 */
export async function fillReviewList(box, data, alive) {
    const ids = [...new Set([...data.cards, ...Object.keys(data.reviews)])].filter(id => data.reviews[id]);
    if (!ids.length) { box.hidden = true; box.replaceChildren(); return; }
    let cards = new Map();
    try { await ensurePhoneLoaded(); cards = await cardInfo(); }
    catch (e) { console.warn('[书评] 角色卡没读出来', e?.message ?? e); }
    if (!alive()) return;
    box.replaceChildren(h('b', null, '总书评'), ...ids.map(id => {
        const name = cards.get(id)?.name || data.names[id] || '已删除的角色';
        return h('button', { type: 'button', class: 'btn rd-end-row', 'data-fk': `rd-review:${id}`, onclick: () => showReview(data.id, id, name) },
            avatarEl(cards.get(id)?.avatar, name), h('span', { class: 'rd-end-name' }, name));
    }));
    box.hidden = false;
}

/** 只读看一篇总书评（现读：可能刚重新生成过） */
async function showReview(bookId, cardId, name) {
    let text;
    try { text = (await getBookComments(bookId)).reviews[cardId]?.text; }
    catch (e) { return toast(e?.message ?? String(e), 'error'); }
    if (!text) return toast('这篇总书评已经不在了', 'error');
    await askChoice({ fk: 'rd-review-read', title: `${name} 的总书评`, panelClass: 'ph-chat-dlg',
        body: [h('p', { class: 'rd-end-text', 'data-fk': 'rd-review-text' }, text)], buttons: [{ text: '关闭', value: null, fk: 'rd-review-close' }] });
}
