// Chat 应用的「Chats」栏：会话列表（一行一个好友）+ 右上角「+」→「添加朋友」。
//
// 列表的数据只读 'phoneindex' 目录（phone-store.js listSessions：置顶的在前、然后新的在前、带 locked），不把每个会话整条读出来；
// 名字 / 头像来自角色卡（chat-ui.js cardInfo 的缓存）。卡被删了的会话（locked）照常列出来，名字写「角色卡已删除」，点进去只能看。
// 同一张卡有两个会话（恢复备份可能造成，契约允许）：照常两行，各是各的（按会话 id 区分，不按卡）。
//
// 「添加朋友」：选一张还没有会话的卡（phone-store.js cardsWithSession 之外的）+ 写一段好友验证消息 → addFriend → 直接进聊天画面；
//   验证消息不是空的就紧接着让对方回一次（chat-room.js startReply）。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { openMeetup } from '../phone.js';
import { listSessions, cardsWithSession, addFriend, phoneWriteBlocked, onPhoneChange, rpChatChoices, phoneMem } from '../phone-store.js';
import { INTRO_MAX, followsRealTime } from '../../../phone-data.js';
import { avatarEl, cardInfo, cardInfoCached, listTime, openDialog, chatName, chatAvatarUrl } from './chat-ui.js';
import { openNewGroup } from './group-dialogs.js';
import { plusMenu } from './chat-app.js';
import { openRoom, startReply, linkPickList } from './chat-room.js';
import { buildFind } from './chat-find.js';

let pane = null;
let listBox = null;
let ctxRef = null;
let drawing = 0;      // 防止旧的一次重画在新的一次之后才画完、把新内容盖掉

/** 列表上显示的名字：备注 > 卡名 > 「还不是好友」（2026-11-30 用户改的文案）；群聊 = 备注 > 群名 > 成员名字（chat-ui.js chatName） */
const nameOf = (entry, cards) => chatName(entry, cards);

/** 重画会话列表（进 Chat、切回这一栏、手机数据变了时调）。只在这一栏看得见时才真的画 */
export async function renderChatList() {
    if (!pane || pane.hidden) return;
    const n = ++drawing;
    let sessions;
    try { sessions = await listSessions(); } catch (e) { if (n === drawing) listBox.replaceChildren(h('p', { class: 'ph-chat-hint' }, '读不出会话列表：' + (e?.message ?? e))); return; }
    // 卡名缓存还没有的卡（刚导入的）：重读一次
    let cards = cardInfoCached();
    if (sessions.some(s => !s.locked && (s.cards ?? []).some(id => id && !cards.has(id)))) cards = await cardInfo({ fresh: true }).catch(() => cards);
    // 角色的聊天头像（2026-11-29，目录条目的 avatar）：有就用它，没有用卡的头像；群（2026-11-30）没换过群头像 = 成员头像的九宫格
    const avs = await Promise.all(sessions.map(s => (s.locked ? '' : chatAvatarUrl(s, cards).catch(() => ''))));
    if (n !== drawing) return;
    if (!sessions.length) {
        listBox.replaceChildren(h('div', { class: 'ph-empty ph-chat-empty', 'data-fk': 'chat-empty' }, icon('chat'),
            h('p', null, '还没有好友。'),
            h('p', { class: 'dim' }, '点右上角的「+」→「添加朋友」，选一张角色卡，就能像用手机那样和 TA 发消息了。')));
        return;
    }
    const now = new Date();
    listBox.replaceChildren(...sessions.map((s, k) => {
        const name = nameOf(s, cards);
        const unread = Number(s.unread) || 0;
        return h('button', {
            type: 'button', class: `ph-chat-row${s.locked ? ' locked' : ''}${s.pinned ? ' pinned' : ''}`, 'data-fk': `chat-row:${s.id}`, 'data-session': s.id,
            'aria-label': `${name}${unread ? `，${unread} 条未读` : ''}${s.locked ? '（角色卡已删除，只能看）' : ''}`,
            onclick: () => openRoom(s.id).catch(e => toast(e?.message ?? String(e), 'error')),
        },
            avatarEl(avs[k], name),
            h('span', { class: 'ph-chat-row-main' },
                h('span', { class: 'ph-chat-row-top' },
                    h('b', { class: 'ph-chat-row-name' }, name),
                    // 这个会话的聊天预设不跟随现实时间（2026-12-15，phone-data.js followsRealTime）：不写时间（留着空的格子，行的排版不变）；排序照旧按真实时间
                    h('span', { class: 'ph-chat-row-time' }, followsRealTime(phoneMem.record, s) ? listTime(s.lastAt, now) : '')),
                h('span', { class: 'ph-chat-row-bottom' },
                    h('span', { class: 'ph-chat-row-last' }, s.locked && s.title ? '角色卡已删除' : (s.last || ' ')),
                    unread ? h('span', { class: 'ph-chat-count', 'data-fk': 'chat-row-unread' }, unread > 99 ? '99+' : String(unread)) : null)));
    }));
}

/** 「Chats」这一栏的节点（只建一次） */
export function buildChatList(ctx) {
    ctxRef = ctx;
    listBox = h('div', { class: 'ph-chat-list', role: 'list' });
    // 顶上一条搜索栏（chat-find.js）：搜所有会话的消息；搜索时会话列表藏起来、结果显示在它下面
    const find = buildFind(ctx, listBox);
    pane = h('div', { class: 'ph-chat-pane', 'data-pane': 'chats' }, find.bar, listBox, find.results);
    ctx.setPlus(btn => plusMenu(btn, openAddFriend, openNewGroup));
    // 手机的数据变了（新消息、标已读、加 / 删好友、恢复备份）：列表开着就重画。几个通知连着来时合成一次
    let queued = false;
    onPhoneChange(() => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => { queued = false; renderChatList(); });
    });
    return pane;
}

/**
 * 「添加朋友」框：选卡 + 写好友验证消息。确定 = addFriend → 进聊天画面；验证消息不空就让对方回一次。
 * 写入被拒（只读标签页、停止保存、正在恢复）时框照样能打开看，但「确定」是灰的并写明原因。
 */
export async function openAddFriend() {
    let cards, taken;
    try { [cards, taken] = await Promise.all([cardInfo({ fresh: true }), cardsWithSession()]); }
    catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    const free = [...cards].filter(([id]) => !taken.has(id)).map(([id, c]) => ({ id, ...c }));
    const { overlay, panel, close, result } = openDialog('chat-add-dialog', '添加朋友');
    const blocked = phoneWriteBlocked();
    let picked = null;
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'chat-add-ok', disabled: true, title: blocked || null }, '确定');
    const cancel = h('button', { type: 'button', 'data-fk': 'chat-add-cancel', onclick: () => close(null) }, '取消');
    const body = h('div', { class: 'bk-body imp-body ph-chat-add' });
    if (!free.length) {
        // 没有可加的卡：说清楚是一张卡都没有，还是都已经是好友了；给一个去 Meetup 导入 / 写卡的入口
        body.append(h('p', { 'data-fk': 'chat-add-none' }, cards.size ? '所有角色卡都已经是好友了（一张卡只能加一次）。' : '还没有角色卡。'),
            h('p', { class: 'dim' }, '可以去 Meetup 导入一张角色卡，或者在那里用「写卡」自己写一张。'),
            h('button', { type: 'button', 'data-fk': 'chat-add-meetup', onclick: () => { close(null); openMeetup(); } }, '去 Meetup'));
        panel.append(body, h('div', { class: 'bk-foot' }, cancel));
        document.body.append(overlay);
        cancel.focus();
        return;
    }
    const intro = h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': 'chat-add-intro', rows: 4, maxLength: INTRO_MAX,
        placeholder: '名字、身份、和 TA 的关系，再打个招呼' });
    const myName = h('input', { type: 'text', class: 'ph-me-input', 'data-fk': 'friend-myname', maxLength: 30, placeholder: '对方知道的你的名字，留空就只用网名' });
    // 关联存档（2026-12-09，phone-link.js）：选了卡之后才列出那张卡的存档（从存档目录读名字）；没有存档就只有「不关联」。默认不关联
    const linkBox = h('div', { 'data-fk': 'friend-link' }, h('p', { class: 'dim' }, '先选一张角色卡。'));
    let link = null;   // linkPickList 的结果；没选卡 = null
    let linkAsk = 0;
    const showLinks = async cardId => {
        const n = ++linkAsk;
        const choices = await rpChatChoices(cardId).catch(() => []);
        if (n !== linkAsk) return;
        link = linkPickList(cardId, choices, '');
        linkBox.replaceChildren(link.el);
    };
    const picks = free.map(c => {
        const b = h('button', { type: 'button', class: 'ph-chat-pick', 'data-fk': `chat-add-card:${c.id}`, role: 'radio', 'aria-checked': 'false',
            onclick: () => {
                if (picked !== c.id) { link = null; showLinks(c.id); }
                picked = c.id;
                for (const x of picks) x.setAttribute('aria-checked', String(x === b));
                ok.disabled = !!blocked;
            } }, avatarEl(c.avatar, c.name), h('span', null, c.name));
        return b;
    });
    // 注意：原生 append(null) 会把 null 当文字塞进去（显示成字面的「null」），只有 h() 会跳过 null——所以这里用 h 的子节点列表，别直接 append 可能是 null 的东西
    body.append(...[
        h('p', { class: 'imp-lead' }, '选一张角色卡：'),
        h('div', { class: 'ph-chat-picks', role: 'radiogroup', 'aria-label': '角色卡' }, picks),
        h('label', { class: 'ph-chat-add-label' }, '姓名', myName),
        h('label', { class: 'ph-chat-add-label' }, '好友验证消息', intro),
        h('p', { class: 'dim ph-chat-add-hint' }, '写这四样：名字、身份、关系、打招呼。这段话会作为好友验证消息发过去，之后每次聊天 TA 都记得。'),
        h('p', { class: 'ph-chat-add-label' }, '关联 RP 存档（之后可以在聊天右上角的菜单里改）'),
        linkBox,
        blocked ? h('p', { class: 'ph-chat-blocked', 'data-fk': 'chat-add-blocked' }, blocked) : null,
    ].filter(Boolean));
    ok.addEventListener('click', () => close({ cardId: picked, intro: intro.value, myName: myName.value, rpChat: link?.value() || undefined }));
    panel.append(body, h('div', { class: 'bk-foot' }, cancel, ok));
    document.body.append(overlay);
    picks[0].focus();
    const spec = await result;
    if (!spec?.cardId) return;
    let s;
    try { s = await addFriend(spec); }
    catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    await ctxRef.openSession(s.id);
    // 验证消息不是空的：它已经作为第一个气泡写进去了，紧接着让对方回一次（像加好友后对方先打招呼）
    if (s.messages.length) startReply(s.id);
}
