// 阅读器里「读书评论」的界面零件（2026-12-29，types.js「补记：读书评论」）：跑着时底下那条小状态（停止）、
// 点评论线弹出的浮层里的评论列表（只读）、书末的总书评列表（角色的只读，重新生成在书架的书评弹框里；最下面一行是用户自己写的，在这里写 / 改）。
// 画线、点线、浮层本身在 reading-reader.js（和划线是同一套）。这里不发任何请求：生成只从书架的书评弹框点。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { askChoice, askText } from '../../dialog.js';
import { USER_REVIEW_CHARS_MAX } from '../../../reading-comments.js';
import { ensurePhoneLoaded, phoneProfile, phoneWriteBlocked } from '../phone-store.js';
import { avatarEl, cardInfo, myAvatarUrl } from '../chat/chat-ui.js';
import { getBookComments, setUserReview } from './reading-comments-store.js';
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
 * 书末的总书评列表：谁有总书评，一行一个（头像 + 名字），点开只读看全文；最后一行是用户自己的——没写过是「写总书评」，写了就和角色的一样一行，点开能改。
 * 所以这一块每本书都有，和勾没勾角色无关。
 * 顺序：现在勾着的按勾的顺序，后面接取消了勾、但写过总书评的，用户自己的在最下面。
 * @param {HTMLElement} box
 * @param {Object} data          getBookComments 的结果
 * @param {() => boolean} alive  读角色卡期间换了书 / 评论又变了 = false，不画旧的
 */
export async function fillReviewList(box, data, alive) {
    const ids = [...new Set([...data.cards, ...Object.keys(data.reviews)])].filter(id => data.reviews[id]);
    let cards = new Map(), myAvatar = '';
    try { await ensurePhoneLoaded(); [cards, myAvatar] = await Promise.all([ids.length ? cardInfo() : cards, data.userReview ? myAvatarUrl() : '']); }
    catch (e) { console.warn('[书评] 角色卡没读出来', e?.message ?? e); }
    if (!alive()) return;
    const row = (fk, avatar, name, onclick) => h('button', { type: 'button', class: 'btn rd-end-row', 'data-fk': fk, onclick }, avatarEl(avatar, name), h('span', { class: 'rd-end-name' }, name));
    box.replaceChildren(h('b', null, '总书评'),
        ...ids.map(id => {
            const name = cards.get(id)?.name || data.names[id] || '已删除的角色';
            return row(`rd-review:${id}`, cards.get(id)?.avatar, name, () => showReview(data.id, id, name));
        }),
        data.userReview ? row('rd-my-review', myAvatar, phoneProfile().name || '我', () => editMyReview(data.id))
            : h('button', { type: 'button', class: 'btn rd-end-row', 'data-fk': 'rd-my-review', onclick: () => editMyReview(data.id) }, '写总书评'));
    box.hidden = false;
}

/** 只读弹框看一篇 */
const readReview = (title, text) => askChoice({ fk: 'rd-review-read', title, panelClass: 'ph-chat-dlg',
    body: [h('p', { class: 'rd-end-text', 'data-fk': 'rd-review-text' }, text)], buttons: [{ text: '关闭', value: null, fk: 'rd-review-close' }] });

/** 写 / 改自己的总书评（现读存储里的）。只读的页面：写过的能看，没写过的说明原因 */
async function editMyReview(bookId) {
    try {
        const old = (await getBookComments(bookId)).userReview?.text ?? '';
        const why = phoneWriteBlocked();
        if (why) { if (old) await readReview('我的总书评', old); else toast(why, 'error'); return; }
        let text = old;
        for (;;) {
            text = await askText({ title: old ? '我的总书评' : '写总书评', value: text, hint: old ? '清空再保存 = 删掉这篇。' : '', rows: 14, maxLength: USER_REVIEW_CHARS_MAX,
                fk: 'rd-my-review-dialog', textFk: 'rd-my-review-text', okFk: 'rd-my-review-ok', cancelFk: 'rd-my-review-cancel' });
            if (text === null || text === old) return;
            // 没存成就带着刚写的字重新打开：可能是写了很久的一大篇，不能跟着弹框一起没了
            try { if (!await setUserReview(bookId, text)) toast('这本书已经不在书架上了', 'error'); return; }
            catch (e) { toast(e?.message ?? String(e), 'error'); }
        }
    } catch (e) { toast(e?.message ?? String(e), 'error'); }
}

/** 只读看一篇总书评（现读：可能刚重新生成过） */
async function showReview(bookId, cardId, name) {
    let text;
    try { text = (await getBookComments(bookId)).reviews[cardId]?.text; }
    catch (e) { return toast(e?.message ?? String(e), 'error'); }
    if (!text) return toast('这篇总书评已经不在了', 'error');
    await readReview(`${name} 的总书评`, text);
}
