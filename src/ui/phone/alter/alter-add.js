// Alter 的加好友页（第一次进来时；契约 types.js「补记：Alter」）：照 Chat「添加朋友」里写验证消息的那一格，一个框 + 发送，可以空着发。
// 标题栏的头像和名字归 alter-app.js。发送 = alter-store.js startAlter（建会话、让对面回第一句）。

import { h } from '../../dom.js';
import { INTRO_MAX } from '../../../phone-data.js';
import { applyBlocked, attempt, blockNote } from '../chat/me-common.js';
import { startAlter } from './alter-store.js';

/**
 * @param {() => void} onDone   会话建好了（对面的第一句还在路上）
 * @returns {{el: HTMLElement, sync: () => void}}   sync：进到这一页时调（现在能不能写）
 */
export function makeAlterAdd(onDone) {
    const intro = h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': 'alter-intro', rows: 5, maxLength: INTRO_MAX, 'aria-label': '好友验证消息' });
    const send = h('button', { type: 'button', class: 'btn primary ph-me-btn', 'data-w': '', 'data-fk': 'alter-add-send', onclick: async () => {
        send.disabled = true;
        const id = await attempt(() => startAlter(intro.value));
        sync();
        if (id) { intro.value = ''; onDone(); }
    } }, '发送');
    const el = h('div', { class: 'ph-me-sub ph-alter-add', 'data-sub': 'alter-add' }, blockNote(),
        h('label', { class: 'ph-chat-add-label' }, '好友验证消息', intro),
        h('div', { class: 'ph-me-btnrow' }, send));
    const sync = () => applyBlocked(el);
    return { el, sync };
}
