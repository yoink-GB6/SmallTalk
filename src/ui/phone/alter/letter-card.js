// Alter 里到了的信：一张折着的贺卡，点击展开看内容（契约 types.js「补记：Alter」）。是贺卡不是信封，没有"拆开"的流程。
// 不读写聊天室的状态；翻开时调 alter-store.js markLetterOpened。
// 不导入兄弟 ui 模块里会在顶层被调用的东西（只在函数体里用）。
//
// 聊天室每次重画都会再要一次节点：这里按消息 id 记着节点，同一封信永远交出同一个节点——展开与否、视频放到哪儿都不因为重画丢掉
// （翻开那一下 markLetterOpened 落盘本身就会引起重画）。

import { h } from '../../dom.js';
import { phoneMem, getImage, loadStickerImg } from '../phone-store.js';
import { phoneNavChanged } from '../phone.js';
import { attachImageZoom } from '../chat/image-zoom.js';
import { letterDays } from '../../../alter-letter.js';
import { alterClock, markLetterOpened, getLetterVideo } from './alter-store.js';

const cards = new Map();   // 消息 id → {node, cover, from, mark, body, letter, id, open, opened, release}

/**
 * 一条带 letter 的消息画成的贺卡节点（聊天室在画这条消息时用它代替气泡）。
 * @param {object} message   PhoneMessage，带 letter {sentAt, dueAt, text, …, opened}
 * @returns {HTMLElement}
 */
export function letterCardNode(message) {
    let c = cards.get(message.id);
    if (!c) cards.set(message.id, c = build(message));
    c.letter = message.letter;
    c.opened ||= message.letter.opened === true;
    const days = letterDays({ sentAt: c.letter.sentAt, dueAt: alterClock.now() });
    c.from.textContent = days ? `来自 ${days} 天前` : '来自今天';
    c.mark.hidden = c.opened;
    if (c.open && !c.body.childElementCount) fill(c);   // 之前离开页面时收掉了内容（视频地址），补回来
    return c.node;
}

function build(message) {
    const from = h('span', { class: 'ph-letter-from', 'data-fk': 'letter-from' });
    const mark = h('span', { class: 'ph-letter-new', 'data-fk': 'letter-new', 'aria-hidden': 'true' });
    const cover = h('div', { class: 'ph-letter-cover', 'data-fk': 'letter-cover', role: 'button', tabindex: 0, 'aria-expanded': 'false' }, from, mark);
    const body = h('div', { class: 'ph-letter-body', 'data-fk': 'letter-inside', hidden: true });
    const node = h('div', { class: 'ph-letter', 'data-fk': 'letter-card' }, cover, body);
    const c = { id: message.id, node, cover, from, mark, body, letter: message.letter, open: false, opened: false, release: null };
    // 合上只认封面和卡片的空白处：点在文字 / 图片 / 表情 / 视频上不动
    node.addEventListener('click', e => {
        if (cover.contains(e.target)) toggle(c);
        else if (e.target === node || e.target === body) toggle(c);
    });
    cover.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(c); } });
    body.addEventListener('animationend', () => body.classList.remove('ph-letter-unfold'));
    return c;
}

function toggle(c) {
    c.open = !c.open;
    c.node.classList.toggle('open', c.open);
    c.cover.setAttribute('aria-expanded', String(c.open));
    if (!c.open) { empty(c); return; }
    c.body.classList.add('ph-letter-unfold');
    fill(c);
    if (c.opened) return;
    c.opened = true;
    c.mark.hidden = true;
    markLetterOpened(c.id).catch(() => {});   // 只读页等写不了：就当看过了，下次打开页面标记还在
}

/** 合上：里面的东西整个拿掉（视频地址一起收回） */
function empty(c) {
    c.release?.();
    c.body.hidden = true;
    c.body.replaceChildren();
}

function fill(c) {
    const { letter, body } = c;
    body.hidden = false;
    if (letter.text) body.append(h('p', { class: 'ph-letter-text', 'data-fk': 'letter-inside-text' }, letter.text));   // 纯文字节点，绝不当 HTML
    if (letter.images?.length) {
        body.append(h('div', { class: 'ph-letter-photos' }, letter.images.map(id => {
            const img = h('img', { class: 'ph-letter-photo', 'data-fk': 'letter-inside-photo', alt: '图片', draggable: false, decoding: 'async' });
            img.addEventListener('error', () => img.remove(), { once: true });
            getImage(id).then(x => { if (x) img.src = x.dataUrl; else img.remove(); }, () => img.remove());
            img.addEventListener('click', () => { if (img.src) openViewer(c.node, img.src); });
            return img;
        })));
    }
    const stickers = (letter.stickers ?? []).flatMap(s => {
        const st = (phoneMem.record?.stickers ?? []).find(x => x.id === s.id);
        if (!st) return [];   // 表情库里删掉了：静默不显示
        const img = h('img', { class: 'ph-letter-sticker', 'data-fk': 'letter-inside-sticker', alt: `[表情:${st.name}]`, title: st.name, draggable: false, decoding: 'async' });
        loadStickerImg(img, st, () => img.remove());
        return [img];
    });
    if (stickers.length) body.append(h('div', { class: 'ph-letter-stks' }, stickers));
    if (letter.video) fillVideo(c, letter.video.id);
}

function fillVideo(c, videoId) {
    const slot = h('div', { class: 'ph-letter-video', 'data-fk': 'letter-inside-video' });
    c.body.append(slot);
    getLetterVideo(videoId).catch(() => null).then(blob => {
        if (slot.parentNode !== c.body) return;   // 读的时候又合上了
        if (!blob) { slot.append(h('p', { class: 'ph-letter-novideo' }, '视频没带过来')); return; }
        const url = URL.createObjectURL(blob);
        const video = h('video', { controls: true, playsinline: true, preload: 'metadata' });
        video.src = url;
        slot.append(video);
        // 看不见了就暂停（回桌面、收起手机、滚出屏幕）：不然藏着的页面里还在出声
        const seen = new IntersectionObserver(list => { if (!list.at(-1).isIntersecting) video.pause(); });
        seen.observe(video);
        // 节点从页面上拿掉了（聊天记录清空等）：收回地址。聊天室重画是同一次里摘下又挂上，回调时已经挂回去了，不算
        let attached = c.node.isConnected;
        const gone = new MutationObserver(() => {
            if (c.node.isConnected) attached = true;
            else if (attached) empty(c);
        });
        gone.observe(document.body, { childList: true, subtree: true });
        c.release = () => {
            c.release = null;
            seen.disconnect();
            gone.disconnect();
            video.pause();
            video.removeAttribute('src');
            URL.revokeObjectURL(url);
        };
    });
}

/** 看大图：手势用 image-zoom.js；class 带 ph-photo-view，后退键由 phone.js 现成那条接管（= 点它一下） */
function openViewer(from, src) {
    const host = from.closest('.ph-chat-room') ?? from.closest('.ph-view') ?? document.querySelector('#phone') ?? document.body;
    if (host.querySelector(':scope > .ph-letter-view')) return;
    const img = h('img', { alt: '图片', draggable: false });
    const viewer = h('div', { class: 'ph-photo-view ph-letter-view', 'data-fk': 'letter-photo-view', role: 'dialog', 'aria-label': '查看图片（点一下关闭）', tabindex: -1 }, img);
    const done = () => { viewer.remove(); phoneNavChanged(); };
    viewer.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } });
    attachImageZoom(viewer, img, { onClose: done });
    img.src = src;
    host.append(viewer);
    viewer.focus({ preventScroll: true });
    phoneNavChanged();
}
