// 聊天背景的共用小零件（2026-12-15）：Me →「聊天设置」里的【默认】聊天背景（me-background.js）和会话右上角菜单里的
// 【这个会话自己的】聊天背景（chat-room.js「聊天背景」一节）用同一套选图规则、同一个预览样子，免得两边各写一份、以后改一边忘了另一边。
//   · 选图：readBackgroundImage —— 就是 imagePlan 的 'wallpaper' 那一套（静态图长边超过 2048 缩到 2048 存 JPEG；动图原样；各自的大小上限），和锁屏 / 桌面壁纸也一样。
//   · 预览：makePreview —— 一小块聊天画面（一条对方的、一条我的），背景画在 .ph-me-bgprev 上。
//   · blob 地址：壁纸可能有几 MB，存的是 data URL；整段塞进 CSS 变量每次样式计算都得带着它（同 wallpaper.js 的理由），所以转成短短的 blob: 地址。

import { h } from '../../dom.js';
import { dataUrlToBlob } from '../../../bytes.js';
import { fileToPhoneImage } from '../pick-image.js';

/**
 * 把用户选的文件变成能存的背景图 {dataUrl, w, h, name}；被拒时抛带原因的 Error（调用方 toast）。
 * @param {File} file
 */
export const readBackgroundImage = file => fileToPhoneImage(file, 'wallpaper');

/**
 * 预览：一小块聊天画面。背景默认吃 #phone 上的 --ph-wall-chat（Me 里的预览就这样）；
 * 页内弹框挂在 body 上、拿不到 #phone 的变量，那边由调用方用 paintPreview 直接给背景图。
 * @param {string} fk   data-fk
 */
export function makePreview(fk) {
    return h('div', { class: 'ph-me-bgprev', 'data-fk': fk, 'aria-label': '聊天背景预览', role: 'img' },
        h('div', { class: 'ph-me-bub them' }, '在吗？'),
        h('div', { class: 'ph-me-bub me' }, '在呢'));
}

/** data URL → blob 地址（解不出来 = ''） */
export function blobUrlOf(dataUrl) {
    const blob = dataUrl ? dataUrlToBlob(dataUrl) : null;
    return blob ? URL.createObjectURL(blob) : '';
}

/** 给预览块直接指定背景图（url = '' 去掉，退回样式里的默认） */
export function paintPreview(el, url) {
    el.style.backgroundImage = url ? `url("${url}")` : '';
}
