// Reading 的「发给…」：选中一段文字 → 选一个好友 → 跳到那个会话，把这段话【填进输入框】，由用户自己补一句、自己点发送。
// 不替用户发送：发送会花额度，必须是用户亲手点的。这个文件里没有任何模型请求。
// 格式：《书名》：\n「选中的原文」\n（reading.js sendText；原文最多 2000 字，超了截断并提示）。
// 2026-12-20：选中位置之前的正文（字数在 Me →「聊天设置」里调，默认一万，0 = 不带）另作隐藏前文挂在草稿上，发出去时随那条消息存成 bookCtx（phone-bookctx.js），
//   只在发这条的那一次请求里给对方看，气泡上不显示正文。
//
// 好友 = 手机 Chat 里加过的（phone-store.js listSessions）。一个都没有 = 提示先去 Chat 加好友。
// 卡被删了的会话（locked）只能看、不能聊：在列表里灰着，选不了。
// 填输入框走 chat-room.js 的 prefillDraft（只往那个会话的草稿里追加一段，不碰别的），然后 openChatSession 打开手机里的 Chat 并进到那个会话。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { listSessions, phoneMem } from '../phone-store.js';
import { bookCtxLenOf } from '../../../phone-bookctx.js';
import { sendText } from '../../../reading.js';
import { avatarEl, cardInfo, openDialog, chatName, chatAvatarUrl } from '../chat/chat-ui.js';
import { openChatSession } from '../chat/chat-app.js';
import { prefillDraft } from '../chat/chat-room.js';

/**
 * @param {string} title  书名
 * @param {string} quote  选中的原文
 * @param {{before?: string|((len: number) => string)}} [o]   before（2026-12-20，phone-bookctx.js）：选中位置之前的正文；给函数 = 按 Me →「聊天设置」里的字数现取
 *   （reading-reader.js 传 len => textBefore(段, 位置, len)；字数是 0 / 取出来是空 = 不带）。
 *   作为隐藏前文挂在那个会话的草稿上（chat-room.js prefillDraft 的 bookCtx），输入框上方出一条「附带前文（N 字）」，用户可以叉掉；
 *   发出去时存在那条消息的 bookCtx 上，发给模型的历史里放在这条消息前面。不发送、不花额度——发送仍是用户自己点
 */
export async function sendToFriend(title, quote, { before = '' } = {}) {
    const { text, truncated } = sendText(title, quote);
    let sessions, cards;
    try { [sessions, cards] = await Promise.all([listSessions(), cardInfo({ fresh: true })]); }
    catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    if (!sessions.length) { toast('还没有好友，先去 Chat 里添加一个朋友，再回来发给 TA', 'error'); return; }
    const rows = await Promise.all(sessions.map(async s => {
        // 群聊（2026-11-30）也能发：名字 = 备注 > 群名 > 成员名字，头像 = 群头像 / 九宫格
        const name = s.locked && !s.title && !s.gname ? '角色卡已删除' : chatName(s, cards);
        return { id: s.id, name, locked: !!s.locked, avatar: s.locked ? '' : await chatAvatarUrl(s, cards).catch(() => '') };
    }));
    const { overlay, panel, close, result } = openDialog('rd-send-dialog', '发给…');
    const cancel = h('button', { type: 'button', 'data-fk': 'rd-send-cancel', onclick: () => close(null) }, '取消');
    const picks = rows.map(r => h('button', {
        type: 'button', class: 'ph-chat-pick', 'data-fk': `rd-send-to:${r.id}`, disabled: r.locked,
        title: r.locked ? '这个好友用到的角色卡已经删了，不能再聊' : null,
        onclick: () => close(r.id),
    }, avatarEl(r.avatar, r.name), h('span', null, r.locked ? `${r.name}（角色卡已删除）` : r.name)));
    panel.append(
        h('div', { class: 'bk-body imp-body' },
            h('p', { class: 'imp-lead' }, '选一个好友。这段话会先填进 TA 的输入框，由你自己补一句、再点发送：'),
            h('div', { class: 'ph-chat-picks', role: 'group', 'aria-label': '好友' }, picks)),
        h('div', { class: 'bk-foot' }, cancel));
    document.body.append(overlay);
    (picks.find(b => !b.disabled) ?? cancel).focus();
    const id = await result;
    if (!id) return;
    if (truncated) toast('选中的内容超过 2000 字，只带了前 2000 字');
    // 字数设置在手机记录上：listSessions 已经把手机的数据读进来了，这里现取
    const ctx = typeof before === 'function' ? before(bookCtxLenOf(phoneMem.record)) : bookCtxLenOf(phoneMem.record) ? before : '';
    prefillDraft(id, text, ctx ? { bookCtx: { title, before: ctx } } : {});
    await openChatSession(id);
}
