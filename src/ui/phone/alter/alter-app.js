// Alter 应用的画面（2027-01-02；契约 types.js「补记：Alter」）：标题栏 + 三页之一——
//   add    还没开始：加好友页（alter-add.js）；
//   room   聊天：就是 Chat 的那个聊天画面（chat-room.js 全手机只有一份），打开 Alter 的会话时整个挪进来用（takeRoom），
//          这里只给它一个 ctx（同 chat-app.js 的那个）；返回 = 回桌面，再点图标还在原来的位置；
//   blocks 条目页（alter-blocks.js，会话菜单「设定」进）：返回 = 回聊天。
// 图标什么时候出现由 alter-store.js checkAppear 定，它调 showAlterApp 把图标和这个画面当场建出来（没出现时 DOM 里什么都没有）；
// 每次进到这个应用：重取一次素材、看一眼有没有到点的信。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { icon } from '../icons.js';
import { addApp, openPhoneApp, onPhoneShown, onAppHome, onAppLayers, isPhoneOpen, phoneView, phoneNavChanged } from '../phone.js';
import { ALTER_NAME } from '../../../alter-data.js';
import { ensurePhoneLoaded, onPhoneChange } from '../phone-store.js';
import { openRoom, roomShown, roomSessionId, roomHeldBy, roomRest, roomLayers, alterPeerName, alterAvatarEl } from '../chat/chat-room.js';
import { roomHeadParts, openMePageModel } from '../chat/chat-app.js';
import { myAvatarUrl } from '../chat/chat-ui.js';
import { refreshAlterSample, checkLetters, alterSessionId } from './alter-store.js';
import { makeAlterAdd } from './alter-add.js';
import { makeAlterBlocks } from './alter-blocks.js';

const APP = { id: 'alter', name: ALTER_NAME, icon: 'alter', kind: 'view' };
let shown = false;

let nav = null;            // phone.js 给的 {back}：回桌面
let page = null;           // 'add' | 'room' | 'blocks'；null = 数据还没读进来
let head = null;           // 聊天画面要的标题栏 {avatar, name, fk, onMenu}
let myAv = '';             // 自己的头像（加好友页标题栏用；聊天里的由 chat-room.js 画）
let add = null, blocks = null;
let wantFocus = null;      // openAlter 带来的：进去后滚到哪条
let entering = 0;          // 连着进来几次：只有最后一次算数
const el = {};

/** 图标已经在桌面上了吗 */
export const alterAppShown = () => shown;

/** 把图标放上桌面、建好画面（只做一次；以后不会再收回） */
export function showAlterApp() {
    if (shown) return;
    shown = true;
    addApp(APP, buildAlterView);
    onPhoneShown(view => { if (view === APP.id) entered(); });
    // 从桌面点进来：停在条目页的回到聊天；收掉开着的多选 / 面板
    onAppHome(APP.id, () => { if (page === 'blocks') page = 'room'; if (roomHeldBy(ctx)) roomRest(); });
    onAppLayers(APP.id, () => (page === 'blocks' ? [{ id: 'blocks', close: closeBlocks }] : page === 'room' && roomHeldBy(ctx) ? roomLayers() : []));
    onPhoneChange(({ what }) => {
        if (page === 'blocks') blocks.sync();
        if (what === 'reload' && page === 'add' && showing()) show();   // 恢复备份带来了会话
    });
}

const showing = () => isPhoneOpen() && phoneView() === APP.id;

/** 聊天画面在 Alter 里时用的 ctx（要有哪些见 chat-room.js 里 ctx 的说明） */
const ctx = {
    isShowing: id => !!id && showing() && page === 'room' && roomSessionId() === id,
    enterRoom(hd) { page = 'room'; head = hd; paint(); },
    setRoomHeader(hd) { head = hd; if (page === 'room') paint(); },
    /** 会话没了（恢复备份后） */
    leaveRoom() { page = head = null; if (showing()) show(); },
    roomBody: () => el.body,
    roomTaken() { head = null; if (page === 'room') page = null; },   // 被 Chat 拿去用了：下次进来再打开
    openMeModel() { openPhoneApp('chat'); openMePageModel(); },
    openBlocks() { page = 'blocks'; blocks.sync(); el.blocks.firstChild.scrollTop = 0; paint(); },
};
function closeBlocks() { page = 'room'; paint(); show(); }

/** 进了这个应用 */
function entered() {
    refreshAlterSample().catch(() => {});   // 失败在 alter-store.js 里记过日志；发请求时会再取一次
    checkLetters();
    show();
}

/** 该显示哪一页就显示哪一页：没有会话 = 加好友页；停在条目页的留着；否则聊天（还在手里 = 原位接着用，不在 = 打开） */
async function show() {
    const n = ++entering, focus = wantFocus;
    wantFocus = null;
    try {
        await ensurePhoneLoaded();
        myAv = await myAvatarUrl();
        if (n !== entering) return;
        const id = alterSessionId();
        if (!id) { page = 'add'; add.sync(); paint(); return; }
        if (page === 'blocks' && focus == null) { blocks.sync(); paint(); return; }
        if (focus == null && roomHeldBy(ctx) && roomSessionId() === id) { page = 'room'; paint(); await roomShown({ toNew: true }); return; }
        if (!await openRoom(id, { focus, owner: ctx })) toast('这个会话已经不在了');
    } catch (e) { toast(e?.message ?? String(e), 'error'); }
}

function onBack() {
    if (page === 'blocks') closeBlocks();
    else nav.back();
}

function paint() {
    let title = APP.name, right = null;
    if (page === 'add') title = h('span', { class: 'ph-chat-head-who' }, alterAvatarEl(myAv, 'ph-chat-av-sm'), h('span', { class: 'ph-chat-head-name' }, alterPeerName()));
    else if (page === 'blocks') title = '设定';
    else if (page === 'room' && head) [title, right] = roomHeadParts(head);
    el.title.replaceChildren(title);
    el.right.replaceChildren(...(right ? [right] : []));
    el.back.title = page === 'blocks' ? '返回聊天' : '返回桌面';
    el.back.setAttribute('aria-label', el.back.title);
    for (const pane of el.body.children) pane.hidden = pane.dataset.pane !== page;
    phoneNavChanged();
}

/** 应用的画面（外壳的 class 同 Chat：聊天画面的样式按 .ph-chat-app / .ph-chat-body 写的）。back = 回桌面 */
function buildAlterView(app, appNav) {
    nav = appNav;
    add = makeAlterAdd(show);
    blocks = makeAlterBlocks();
    el.back = h('button', { class: 'ph-back', type: 'button', onclick: onBack }, icon('back'));
    el.title = h('h2', { class: 'ph-app-title' });
    el.right = h('span', { class: 'ph-app-head-pad ph-chat-head-right' });
    const pane = (id, inner) => h('div', { class: 'ph-chat-pane', 'data-pane': id, hidden: true }, h('div', { class: 'ph-me' }, inner));
    el.blocks = pane('blocks', blocks.el);
    el.body = h('div', { class: 'ph-app-body ph-chat-body' }, pane('add', add.el), el.blocks);   // 聊天画面（data-pane=room）用的时候才挪进来
    paint();
    return h('section', { class: 'ph-view ph-app ph-chat-app', 'data-view': app.id, hidden: true },
        h('header', { class: 'ph-app-head' }, el.back, el.title, el.right), el.body);
}

/**
 * 打开手机、进 Alter（Me 的收藏页跳转用）。没出现过 = 什么都不做。
 * @param {{focus?: number}} [o]   focus：要滚到的那条消息的下标
 */
export function openAlter({ focus } = {}) {
    if (!shown) return;
    if (Number.isInteger(focus)) wantFocus = focus;
    openPhoneApp(APP.id);
}
