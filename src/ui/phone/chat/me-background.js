// 「Me」→「设置聊天背景」：预览一小块聊天画面、选图片、恢复默认。
// 聊天背景是所有好友共用的一张图（存成 'chat' 位置的壁纸）。预览直接用 #phone 上的 CSS 变量 --ph-wall-chat（wallpaper.js 维护，
// 换图 / 恢复默认 / 恢复备份后它自己会更新），所以这里不用自己读图；没设这个变量时 var(…, none) 退成纯色底，也就是「跟随主题」的样子。

import { h, toast } from '../../dom.js';
import { phoneMem, setWallpaper, clearWallpaper } from '../phone-store.js';
import { fileToPhoneImage } from '../pick-image.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';

export function makeBackground() {
    const note = blockNote();
    const input = h('input', { type: 'file', accept: 'image/*', hidden: true, 'data-w': '', 'data-fk': 'me-bg-input' });
    const pickBtn = h('button', { class: 'ph-me-btn primary', type: 'button', 'data-w': '', 'data-fk': 'me-bg-pick', onclick: () => input.click() }, '选图片');
    const resetBtn = h('button', { class: 'ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-bg-reset', onclick: reset }, '恢复默认');
    const status = h('p', { class: 'ph-me-dim', 'data-fk': 'me-bg-status' });
    // 预览：一小块聊天画面（一条对方的、一条我的），背景铺 --ph-wall-chat
    const preview = h('div', { class: 'ph-me-bgprev', 'data-fk': 'me-bg-preview', 'aria-label': '聊天背景预览', role: 'img' },
        h('div', { class: 'ph-me-bub them' }, '在吗？'),
        h('div', { class: 'ph-me-bub me' }, '在呢'));
    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'background' }, note, preview, status,
        h('div', { class: 'ph-me-btnrow' }, pickBtn, resetBtn, input),
        h('p', { class: 'ph-me-dim' }, '不设的话，聊天背景跟随当前的主题。这张图所有好友的聊天画面共用。'));

    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';   // 清掉：同一张图再选一次也要能触发 change
        if (!file) return;
        const ok = await attempt(async () => {
            const img = await fileToPhoneImage(file, 'wallpaper');
            await setWallpaper('chat', { dataUrl: img.dataUrl, w: img.w, h: img.h });
            return true;
        });
        if (ok) toast('聊天背景换好了');
        sync();
    });

    async function reset() {
        const ok = await attempt(async () => { await clearWallpaper('chat'); return true; });
        if (ok) toast('已恢复默认');
        sync();
    }

    const hasWall = () => !!phoneMem.record?.wallpaper?.chat;
    function sync() {
        status.textContent = hasWall() ? '现在用的是你选的图片。' : '现在跟随主题（没有设置图片）。';
        applyBlocked(el);
        if (!hasWall()) resetBtn.disabled = true;   // 没有可恢复的：灰掉（写在 applyBlocked 之后，不被它覆盖）
    }

    return { el, render: async () => sync(), sync };
}
