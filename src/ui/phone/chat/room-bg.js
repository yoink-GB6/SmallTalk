// 聊天室的「聊天背景」：这个会话自己的背景图（取 blob 地址 + 缓存）和会话菜单里的「聊天背景」小面板（2026-12-17 从 chat-room.js 分出来）。
// 契约 types.js「补记：按会话的聊天背景」；取图顺序：这个会话自己的 chatBg → Me →「聊天设置」里的默认图（--ph-wall-chat，wallpaper.js 维护）→ 主题自带的背景。
// 为什么分出来：这一块只靠会话 id 和数据层（getSession / getImage / setSessionBg），不碰聊天室里的 el / sid / 排队等闭包状态；
//   「把背景挂到聊天室根节点上」（applyRoomBg，要用 el.pane）留在 chat-room.js。
// 为什么转 blob 地址：同 wallpaper.js，图可能有几 MB，data URL 整段塞进 CSS 变量每次样式计算都带着。只缓存最近几张。

import { h, toast } from '../../dom.js';
import { phoneMem, getSession, getImage, phoneWriteBlocked, setSessionBg, cardAvatarData, wallpaperImage } from '../phone-store.js';
import { readBackgroundImage, makePreview, blobUrlOf, paintPreview } from './bg-common.js';   // 聊天背景：和 Me 里的默认背景共用选图规则 / 预览（2026-12-15）
import { openDialog, run } from './chat-ui.js';
import { dataUrlToBlob } from '../../../bytes.js';
import { isPrivateChat } from '../../../phone-kind.js';

// 缓存最近几张（图片 id → blob 地址），别只留一张：切会话时上一个会话的重画可能还在路上，只留一张会把正在显示的那张回收掉
const roomBgCache = new Map();
const ROOM_BG_KEEP = 4;

/** 这个会话自己的背景图的 blob 地址；没设 / 图不在了 / 坏了 = ''（回落到默认背景，不让会话打不开） */
export async function roomBgUrl(s) {
    const imgId = s?.chatBg?.img ?? '';
    if (!imgId) return '';
    if (roomBgCache.has(imgId)) return roomBgCache.get(imgId);
    const img = await getImage(imgId).catch(() => null);
    const url = img ? blobUrlOf(img.dataUrl) : '';
    if (!url) return '';
    roomBgCache.set(imgId, url);
    while (roomBgCache.size > ROOM_BG_KEEP) { const [k, u] = roomBgCache.entries().next().value; roomBgCache.delete(k); URL.revokeObjectURL(u); }
    return url;
}

/**
 * 会话菜单「聊天背景」的小面板（页内弹框，私聊群聊一样）：预览 + 选择图片 / 用角色卡的图（只私聊）/ 恢复默认。点了立刻生效、面板留着，点「关闭」才收。
 * 选图和缩放、大小限制和 Me 里的默认背景是同一套（bg-common.js readBackgroundImage）；「用角色卡的图」存的是副本（卡的原图过同一套处理后另存成新的一条 phoneimg），不是引用。
 * 只读 / 停止保存 / 正在恢复时点三个按钮都被拒（toast 原因，不选文件、不写）；面板本身只读时也能打开看。
 */
export async function openBgPanel(id) {
    const s0 = phoneMem.sessions.get(id) ?? await getSession(id);
    if (!s0) return;
    const grp = !isPrivateChat(s0);   // 群和 Alter 都没有「角色卡的图」
    const cardData = grp ? '' : await cardAvatarData(s0.cards[0]);
    const { overlay, panel, close, result } = openDialog('room-bg-dialog', '聊天背景');
    const status = h('p', { class: 'dim', 'data-fk': 'room-bg-status' });
    const preview = makePreview('room-bg-preview');
    const denied = () => { const why = phoneWriteBlocked(); if (why) toast(why, 'error'); return !!why; };
    const input = h('input', { type: 'file', accept: 'image/*', hidden: true, 'data-fk': 'room-bg-input' });
    const save = async (make, done) => {
        const ok = await run(async () => { await setSessionBg(id, await make()); return true; }, done);
        if (ok) paint();
    };
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';   // 清掉：同一张图再选一次也要能触发 change
        if (!file || denied()) return;
        save(() => readBackgroundImage(file), '聊天背景换好了');
    });
    const pick = h('button', { type: 'button', class: 'btn primary', 'data-fk': 'room-bg-pick', onclick: () => { if (!denied()) input.click(); } }, '选择图片');
    const fromCard = grp ? null : h('button', { type: 'button', class: 'btn', 'data-fk': 'room-bg-card', disabled: !cardData,
        title: cardData ? '' : '这张角色卡没有图片',
        onclick: () => {
            if (denied()) return;
            save(async () => {
                const blob = dataUrlToBlob(cardData);
                if (!blob) throw new Error('这张角色卡的图读不出来');
                return readBackgroundImage(new File([blob], 'card', { type: blob.type }));   // 过和选图同一套处理（缩放、大小上限），存成新的一条
            }, '聊天背景换好了');
        } }, '用角色卡的图');
    const reset = h('button', { type: 'button', class: 'btn', 'data-fk': 'room-bg-reset', onclick: () => { if (!denied()) save(() => null, '已恢复默认'); } }, '恢复默认');
    let url = '', seq = 0;
    async function paint() {
        const n = ++seq;
        const s = phoneMem.sessions.get(id) ?? await getSession(id);
        const own = s?.chatBg?.img ? await getImage(s.chatBg.img).catch(() => null) : null;
        const def = own ? null : await wallpaperImage('chat').catch(() => null);
        if (n !== seq) return;
        const old = url;
        url = blobUrlOf((own ?? def)?.dataUrl ?? '');
        paintPreview(preview, url);
        if (old) URL.revokeObjectURL(old);
        status.textContent = own ? '现在用的是单独为这个聊天选的图片。' : def ? '没有单独设置：用的是默认的聊天背景（Me →「聊天设置」里设的）。' : '没有单独设置：跟随默认的聊天背景 / 主题。';
        reset.disabled = !own;
    }
    panel.append(h('div', { class: 'bk-body imp-body' },
        preview, status,
        h('div', { class: 'ph-me-btnrow' }, pick, fromCard, reset, input),
        h('p', { class: 'dim' }, '只影响这一个聊天。没有单独设置的聊天用 Me →「聊天设置」里的默认背景。')),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'room-bg-close', onclick: () => close(null) }, '关闭')));
    document.body.append(overlay);
    await paint();
    result.then(() => { seq++; if (url) URL.revokeObjectURL(url); url = ''; });
}
