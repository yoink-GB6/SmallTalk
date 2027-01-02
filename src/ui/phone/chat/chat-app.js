// 手机里的 Chat 应用：外壳（标题栏 + 底部四栏 Chats / Moments / Calendar / Me）和「从别处跳进某个会话」的入口。
//
// 画面结构（apps.js 的 buildAppView 遇到 chat 时交给这里建）：
//   section.ph-view.ph-app.ph-chat-app[data-view=chat]
//     header.ph-app-head       标题栏：返回、标题（进了会话 = 对方头像 + 名字）、右边一个按钮（Chats 栏是「+」，会话里是「⋯」）
//     div.ph-app-body.ph-chat-body
//       .ph-chat-pane[data-pane=chats]     会话列表（chat-list.js）
//       .ph-chat-pane[data-pane=moments]   朋友圈（moments.js 时间线 + moments-compose.js 发帖页；发帖页开着时标题栏换成「发朋友圈」、底部三栏藏起来）
//       .ph-chat-pane[data-pane=calendar]  日历（calendar.js 议程 + calendar-edit.js 添加 / 编辑页；编辑页开着时标题栏换成「添加事项 / 编辑事项」、底部栏藏起来。2026-11-30）
//       .ph-chat-pane[data-pane=me]        个人设置（me.js，另一个人做的；这里只调它导出的三个函数）
//       .ph-chat-pane[data-pane=room]      聊天画面（chat-room.js）
//     nav.ph-chat-tabs          底部四栏（进了会话、或在 Me 的下一页里时藏起来，照常见聊天软件）
//
// 标题栏归这里管：别的部分只通过 ctx（下面 buildChatView 里那个对象）/ setHeader 告诉它要显示什么。
//   - 会话里：chat-room.js 调 ctx.setRoomHeader({avatar, name, onMenu})；返回 = 回会话列表。
//   - Me 栏：me.js 调 nav.setHeader({title, onBack})；onBack 为 null = 在 Me 的首页，返回 = 回桌面。
//
// 「正在看某个会话」（新消息直接算已读、不弹顶部通知）= 手机开着 + 停在 Chat + 进了那个会话（isShowingSession）。
// 应用里的导航状态（哪一栏、开着哪个会话）只在内存里，刷新就没了；收起手机再打开会回到原来的地方（像真手机一样）；
// 从桌面点 Chat 图标进来则每次都回到 Chats 栏的会话列表（2026-11-29，phone.js onAppHome）。
//
// UI 模块之间有故意保留的循环依赖（phone.js → apps.js → 本文件 → phone.js 等）：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { isPhoneOpen, phoneView, openPhoneApp, onPhoneShown, onAppHome, onAppLayers, phoneNavChanged } from '../phone.js';
import { buildMePage, renderMePage, openMeSub } from './me.js';
import { buildChatList, renderChatList } from './chat-list.js';
import { findActive, exitFind } from './chat-find.js';
import { buildRoom, openRoom, roomSessionId, roomShown, roomLeft, roomLayers } from './chat-room.js';
import { cardInfo, menuBelow } from './chat-ui.js';
import { buildMoments, momentsShown, momentsLeft, momentsComposing, startCompose, leaveCompose, momentsBlocked } from './moments.js';
import { momentsUnreadCount, onMomentsChange } from '../moments-store.js';
import { phoneMem } from '../phone-store.js';
import { isAlterChat } from '../../../phone-kind.js';
import { openAlter } from '../alter/alter-app.js';
import { buildCalendar, calendarShown, calendarLeft, calendarEditing, calendarEditTitle, startAddEvent, leaveCalendarEdit, calendarBlocked } from './calendar.js';

const TABS = [
    { id: 'chats', name: 'Chats', icon: 'chat' },
    { id: 'moments', name: 'Moments', icon: 'chat-moments' },
    { id: 'calendar', name: 'Calendar', icon: 'chat-calendar' },
    { id: 'me', name: 'Me', icon: 'chat-person' },
];

let section = null;
let appNav = null;                 // phone.js 给的 {back}：回桌面
let tab = 'chats';
let inRoom = false;
let roomHead = null;               // {avatar: Node, name: string, onMenu: (btn) => void}
let meHeader = { title: 'Me', onBack: null };
let onPlus = null;                 // 会话列表的「+」做什么（chat-list.js 通过 ctx.setPlus 交过来）
const el = {};                     // 标题栏和各栏的节点

/** 现在正显示着这个会话吗（手机开着、在 Chat、进了这个会话） */
export function isShowingSession(id) {
    return !!id && isPhoneOpen() && phoneView() === 'chat' && inRoom && roomSessionId() === id;
}

/**
 * 会话里标题栏的两块：[名字（前面可能有头像）, 右边的「⋯」按钮或 null]。Alter 的标题栏也用它（2027-01-02）。
 * head.fk：标题上的名字要带的 data-fk（多选时是「已选 N 条」= sel-count）；onMenu 为空 = 不出右上角「⋯」（多选时没有会话菜单，2026-12-15）
 */
export function roomHeadParts(head) {
    const who = h('span', { class: 'ph-chat-head-who' }, head.avatar, h('span', { class: 'ph-chat-head-name', ...(head.fk ? { 'data-fk': head.fk } : {}) }, head.name));
    if (!head.onMenu) return [who, null];
    const more = h('button', { type: 'button', class: 'ph-chat-head-btn', 'data-fk': 'chat-more', 'aria-label': '更多', title: '更多', onclick: () => head.onMenu(more) }, icon('chat-more'));
    return [who, more];
}

/** 重画标题栏和底部三栏的显示状态 */
function paintChrome() {
    const meSub = tab === 'me' && !!meHeader.onBack;
    const composing = tab === 'moments' && !inRoom && momentsComposing();
    const calEditing = tab === 'calendar' && !inRoom && calendarEditing();
    el.title.replaceChildren();
    el.right.replaceChildren();
    let backLabel = '返回桌面';
    if (inRoom && roomHead) {
        const [who, more] = roomHeadParts(roomHead);
        el.title.append(who);
        if (more) el.right.append(more);
        backLabel = '返回聊天列表';
    } else if (tab === 'me') {
        el.title.textContent = meHeader.title || 'Me';
        if (meSub) backLabel = '返回';
    } else if (tab === 'moments' && composing) {
        el.title.textContent = '发朋友圈';
        backLabel = '返回朋友圈';
    } else if (calEditing) {
        el.title.textContent = calendarEditTitle();
        backLabel = '返回日历';
    } else {
        el.title.textContent = TABS.find(t => t.id === tab).name;
        if (tab === 'moments') {
            const why = momentsBlocked();
            const cam = h('button', { type: 'button', class: 'ph-chat-head-btn', 'data-fk': 'chat-moments-post', 'aria-label': '发朋友圈', title: why || '发朋友圈', disabled: !!why, onclick: startCompose }, icon('chat-camera'));
            el.right.append(cam);
        }
        if (tab === 'calendar') {
            const why = calendarBlocked();
            const add = h('button', { type: 'button', class: 'ph-chat-head-btn', 'data-fk': 'chat-cal-add', 'aria-label': '添加事项', title: why || '添加事项', disabled: !!why, onclick: startAddEvent }, icon('chat-plus'));
            el.right.append(add);
        }
        if (tab === 'chats') {
            const plus = h('button', { type: 'button', class: 'ph-chat-head-btn', 'data-fk': 'chat-plus', 'aria-label': '添加', title: '添加朋友 / 新建群聊', onclick: () => onPlus?.(plus) }, icon('chat-plus'));
            el.right.append(plus);
        }
    }
    el.back.title = backLabel;
    el.back.setAttribute('aria-label', backLabel);
    section.dataset.tab = tab;
    section.dataset.room = inRoom ? '1' : '0';
    // 聊天画面借给 Alter 时（chat-room.js takeRoom）不归这里管显示隐藏
    for (const [id, pane] of Object.entries(el.panes)) if (id !== 'room' || !el.body || pane.parentElement === el.body) pane.hidden = inRoom ? id !== 'room' : id !== tab;
    el.tabs.hidden = inRoom || meSub || composing || calEditing;
    for (const b of el.tabs.children) {
        const on = b.dataset.tab === tab;
        b.classList.toggle('on', on);
        b.setAttribute('aria-current', on ? 'page' : 'false');
    }
    phoneNavChanged();   // 后退键：标题栏的返回指向哪一级变了，手机的层跟着重算（chatLayers）
}

/**
 * 后退键（phone.js onAppLayers）：Chat 里的下一级 = 标题栏返回键不是「回桌面」的那些情形，后退 = 点那个返回键（onBack）。
 * 每种情形只算一层：Me 栏只有一级下一页；会话 / 发帖页 / 日历编辑页也都只有一级。
 */
function chatLayers() {
    // 会话列表上的搜索状态（chat-find.js）算一层，在会话那层的下面：从结果进会话、后退回来搜索词还在，再后退才退出搜索
    const find = tab === 'chats' && findActive() ? [{ id: 'find', close: exitFind }] : [];
    // 会话里的多选 / 截图展示页（2026-12-15，chat-room.js roomLayers）：在会话那层上面各算一层，后退先关截图、再退出多选、再回列表
    if (inRoom) return [...find, { id: 'room:' + (roomSessionId() ?? ''), close: onBack }, ...roomLayers()];
    let id = null;
    if (tab === 'moments' && momentsComposing()) id = 'compose';
    else if (tab === 'calendar' && calendarEditing()) id = 'cal-edit';
    else if (tab === 'me' && meHeader.onBack) id = 'me:' + meHeader.title;
    return id ? [...find, { id, close: onBack }] : find;
}

function onBack() {
    if (inRoom) leaveRoom();
    else if (tab === 'moments' && momentsComposing()) leaveCompose();
    else if (tab === 'calendar' && calendarEditing()) leaveCalendarEdit();
    else if (tab === 'me' && meHeader.onBack) meHeader.onBack();
    else appNav.back();
}

/** 回会话列表（离开聊天画面） */
function leaveRoom() {
    if (!inRoom) return;
    inRoom = false;
    roomHead = null;
    roomLeft();
    paintChrome();
    renderChatList();
}

/** Moments 图标右上角的未读数（0 = 不显示） */
function paintMomentsBadge() {
    const btn = el.tabs?.querySelector('[data-tab=moments]');
    if (!btn) return;
    let dot = btn.querySelector('.ph-mo-count');
    const n = momentsUnreadCount();
    if (!dot) { dot = h('span', { class: 'ph-mo-count', 'data-fk': 'mo-tab-count' }); btn.querySelector('.ph-ico')?.after(dot); }
    dot.hidden = n <= 0;
    dot.textContent = n > 99 ? '99+' : String(n);
    btn.setAttribute('aria-label', n > 0 ? `Moments，${n} 条未读` : 'Moments');
}

/** 切到底部的某一栏 */
function switchTab(id) {
    if (inRoom) { inRoom = false; roomHead = null; roomLeft(); }
    if (tab === 'moments' && id !== 'moments') momentsLeft();
    if (tab === 'calendar' && id !== 'calendar') calendarLeft();
    tab = id;
    if (id !== 'chats') exitFind();   // 切到别的栏：搜索状态结束
    if (id === 'me') { meHeader = { title: 'Me', onBack: null }; renderMePage(); }
    paintChrome();
    if (id === 'chats') renderChatList();
    if (id === 'moments') momentsShown();
    if (id === 'calendar') calendarShown();
    el.body.scrollTop = 0;
}

/** 切到 Me 栏、进「接口」那一页（给手机另选模型）。Alter 里的同一个按钮先打开 Chat 再调它 */
export function openMePageModel() { switchTab('me'); openMeSub('model'); }

/**
 * apps.js 遇到 Chat 时调：建整个应用的画面（只建一次）。
 * @param {{id: string, name: string}} app
 * @param {{back: () => void}} nav   back = 回桌面（phone.js 给的）
 */
export function buildChatView(app, nav) {
    appNav = nav;
    // 给会话列表 / 聊天画面用的接口：它们不直接 import 本文件的这些内部函数，免得互相绕
    const ctx = {
        isShowing: isShowingSession,
        /** chat-room.js 打开一个会话时调：进聊天画面、换标题栏 */
        enterRoom(head) { tab = 'chats'; inRoom = true; roomHead = head; paintChrome(); },
        /** 会话里标题栏要换（比如重新读到了卡名） */
        setRoomHeader(head) { if (inRoom) { roomHead = head; paintChrome(); } },
        leaveRoom,
        setPlus(fn) { onPlus = fn; },
        /** 朋友圈（moments.js）用：重画标题栏 / 现在是不是正看着朋友圈 */
        repaint: paintChrome,
        isMomentsShowing: () => isPhoneOpen() && phoneView() === 'chat' && tab === 'moments' && !inRoom,
        /** 日历（calendar.js）用：现在是不是正看着这一栏 */
        isCalendarShowing: () => isPhoneOpen() && phoneView() === 'chat' && tab === 'calendar' && !inRoom,
        /** 会话里「手机用的模型没配好」那行提示的按钮：切到 Me 栏、进「接口」那一页（给手机另选模型，2026-12-02） */
        openMeModel: openMePageModel,
        /** 聊天画面挂在哪 / 被 Alter 借走了（chat-room.js takeRoom）：不算在会话里了，下次显示的是会话列表 */
        roomBody: () => el.body,
        roomTaken() { if (!inRoom) return; inRoom = false; roomHead = null; paintChrome(); },
        openSession: (id, i) => openChatSession(id, i),
    };
    el.back = h('button', { class: 'ph-back', type: 'button', onclick: onBack }, icon('back'));
    el.title = h('h2', { class: 'ph-app-title' });
    el.right = h('span', { class: 'ph-app-head-pad ph-chat-head-right' });
    el.panes = {
        chats: buildChatList(ctx),
        moments: buildMoments(ctx),
        calendar: buildCalendar(ctx),
        me: h('div', { class: 'ph-chat-pane ph-chat-pane-me', 'data-pane': 'me' }, buildMePage({
            openSession: (id, i) => openChatSession(id, i),
            setHeader(hd) { meHeader = { title: hd?.title || 'Me', onBack: hd?.onBack ?? null }; if (tab === 'me' && !inRoom) paintChrome(); },
        })),
        room: buildRoom(ctx),
    };
    el.body = h('div', { class: 'ph-app-body ph-chat-body' }, Object.values(el.panes));
    el.tabs = h('nav', { class: 'ph-chat-tabs', 'aria-label': 'Chat 的四栏' }, TABS.map(t => h('button', {
        type: 'button', class: 'ph-chat-tab', 'data-tab': t.id, 'data-fk': `chat-tab-${t.id}`, onclick: () => switchTab(t.id),
    }, icon(t.icon), h('span', null, t.name))));
    section = h('section', { class: 'ph-view ph-app ph-chat-app', 'data-view': app.id, hidden: true },
        h('header', { class: 'ph-app-head' }, el.back, el.title, el.right), el.body, el.tabs);
    paintChrome();
    // 朋友圈的未读数亮在底部「Moments」图标上（数据层说它也算进 Chat 图标和顶栏的总数）
    onMomentsChange(paintMomentsBadge);
    paintMomentsBadge();
    // 从桌面点 Chat：每次都从 Chats 栏的会话列表开始（2026-11-29 用户定的；离开会话、Me 的下一页下次切过去时也回首页）。
    // 带目标的打开（通知、收藏跳转、openChatSession）不走这里
    onAppHome('chat', () => { exitFind(); switchTab('chats'); });
    onAppLayers('chat', chatLayers);   // 后退键：见 chatLayers
    // 每次进到 Chat 应用：卡名 / 头像重读一遍（可能刚在 Meetup 里导入 / 改了卡），再重画当前这一栏
    onPhoneShown(view => {
        if (view !== 'chat') return;
        cardInfo({ fresh: true }).catch(() => {}).then(() => {
            if (inRoom) roomShown();
            else if (tab === 'chats') renderChatList();
            else if (tab === 'moments') momentsShown();
            else if (tab === 'calendar') calendarShown();
        });
    });
    return section;
}

/**
 * 从别处跳进某个会话（Me 栏的「收藏」页、顶部通知用）：打开手机、进 Chat、进那个会话；
 * 带 bubbleIndex 时把那个气泡滚到中间、闪一下。会话不在了 = 提示一句，停在会话列表。
 * @param {string} sessionId
 * @param {number} [bubbleIndex]
 */
export async function openChatSession(sessionId, bubbleIndex) {
    if (!section) return;
    if (isAlterChat(phoneMem.index.sessions[sessionId])) { openAlter({ focus: bubbleIndex }); return; }   // 收藏页跳到 Alter 里的话：去它自己的应用
    openPhoneApp('chat');
    try {
        const ok = await openRoom(sessionId, { focus: Number.isInteger(bubbleIndex) ? bubbleIndex : null });
        if (!ok) { toast('这个会话已经不在了'); switchTab('chats'); }
    } catch (e) {
        toast(e?.message ?? String(e), 'error');
    }
}

/** 会话列表「+」菜单的样子（chat-list.js 用；放这里是为了和标题栏的按钮在一处） */
export const plusMenu = (btn, onAdd, onGroup) => menuBelow(btn, [
    { label: '添加朋友', fk: 'chat-add-friend', onclick: onAdd },
    // 新建群聊（2026-11-30，types.js「群聊」）：只能从已经加过的好友里选（group-dialogs.js openNewGroup）
    { label: '新建群聊', fk: 'chat-new-group', onclick: onGroup },
], '添加');
