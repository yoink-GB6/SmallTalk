// 私聊「+」面板「书评」的勾选弹框（2026-12-29，types.js「补记：读书评论」的「手机私聊带书评」）。
// 只管画表单、收结果：存到会话上（setSessionOptions bookNotes）在 chat-room.js，拼进请求在数据层。

import { h } from '../../dom.js';
import { openDialog } from './chat-ui.js';

/** 一本书下面那行小字 */
const bookLine = b => [`段评 ${b.mine} 条`, b.review ? '有总书评' : '没有总书评', `你的备注 ${b.user} 条`, ...(b.userReview ? ['有你的总书评'] : [])].join(' · ');

/**
 * @param {{id: string, title: string, mine: number, review: boolean, user: number, userReview?: boolean}[]} books   listCommentedBooks 的结果（书架上全部的书）
 * @param {string[]} checked   这个会话现在勾着的书 id
 * @returns {Promise<string[]|null>}   确定 = 勾着的书 id（原来勾着的顺序在前，新勾的接在后面；空数组 = 不带）；取消 / Esc / 点外面 / 后退 = null
 */
export function askBookNotes(books, checked) {
    const { overlay, panel, close, result } = openDialog('book-notes-dialog', '书评');
    const boxes = books.map(b => h('input', { type: 'checkbox', value: b.id, checked: checked.includes(b.id) }));
    const rows = books.map((b, i) => h('label', { class: 'ph-notes-row', 'data-fk': `book-notes-row:${b.id}` }, boxes[i],
        h('span', { class: 'ph-notes-txt' }, h('span', null, b.title), h('small', { class: 'dim' }, bookLine(b)))));
    const cancel = h('button', { type: 'button', 'data-fk': 'book-notes-cancel', onclick: () => close(null) }, '取消');
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'book-notes-ok', onclick: () => {
        const on = boxes.filter(x => x.checked).map(x => x.value);
        close([...checked.filter(id => on.includes(id)), ...on.filter(id => !checked.includes(id))]);
    } }, '确定');
    panel.append(h('div', { class: 'bk-body imp-body', 'data-fk': 'book-notes-body' },
        rows.length ? rows : h('p', { class: 'dim', 'data-fk': 'book-notes-empty' }, '书架上还没有书')),
        h('div', { class: 'bk-foot' }, cancel, ok));
    document.body.append(overlay);
    ok.focus();
    return result;
}
