// 「Me」→「收藏」：手机聊天里收藏的消息，按好友分组，一条一行（文字或表情、时间、备注）。
// 单击一行跳到那条消息——这一页【只做这一件事】（2026-12-15 用户定的：去掉每行的「备注」「删除」两个按钮）。
// 收藏、取消收藏、写 / 改备注都在聊天室里做（长按菜单「收藏 / 取消收藏 / 备注」、触屏右滑），这一页只读；已经写过的备注照旧显示成一行纯文字。
// 所以这一页不写任何数据：没有「现在不能改」的说明条，只读标签页里和平时一样。
// 消息被删了，收藏静默跟着没（数据层的事），所以这里不用管「指向的消息不在了」。

import { h } from '../../dom.js';
import { listCards } from '../../archive.js';
import { phoneMem, listFavorites, getImage, loadStickerImg } from '../phone-store.js';
import { fmtTime } from './me-common.js';
import { groupDisplayName } from '../../../phone-group.js';

/**
 * @param {{openSession: (sessionId: string, bubbleIndex?: number) => void}} nav
 * @returns {{el: HTMLElement, render: () => Promise<void>, sync: () => void}}
 */
export function makeFavorites(nav) {
    const list = h('div', { class: 'ph-me-fav-list', 'data-fk': 'me-fav-list' });
    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'favorites' }, list);
    let seq = 0;          // 连着画两次时，先发的那次晚回来不能盖掉后发的

    /** 好友的显示名：会话名 > 卡名；卡已经删了就说一声 */
    async function friendNames() {
        const m = new Map();
        try { for (const c of await listCards()) m.set(c.id, c.name); } catch { /* 读不到卡名就退回到「（角色卡已删除）」 */ }
        return m;
    }

    async function render() {
        const my = ++seq;
        const [groups, names] = await Promise.all([listFavorites(), friendNames()]);
        if (my !== seq) return;
        if (!groups.length) {
            list.replaceChildren(h('p', { class: 'ph-me-empty' }, '还没有收藏。在聊天里长按一条消息可以收藏。'));
            return;
        }
        list.replaceChildren(...groups.map(g => {
            // 群聊（2026-11-30）：备注 > 群名 > 成员名字拼起来
            const friend = g.group ? groupDisplayName({ title: g.title, gname: g.gname, cards: g.cards }, id => names.get(id)) : g.title || names.get(g.cardId) || '（还不是好友）';
            return h('section', { class: 'ph-me-fav-group', 'data-session': g.sessionId },
                h('h3', { class: 'ph-me-fav-head' }, `${friend} · ${g.items.length}`),
                g.items.map(it => itemRow(g, it, friend, names)));
        }));
    }

    // names（卡 id → 卡名）要从 render 传进来：它是 render 里的局部变量。以前这里直接用了 names，只在「群聊里角色说的话」那一种收藏上才会求值，
    // 一求值就 ReferenceError，整页画不出来（2026-12-15 用户报的"收藏点开是黑的"：只要收藏过一条群里角色的消息就中）
    function itemRow(g, it, friend, names) {
        const text = h('div', { class: 'ph-me-fav-text' }, it.text);
        if (it.sticker) {
            // 表情气泡：原文是「[表情:名字]」，先显示文字，图读到了再放上缩略图（图丢了就只剩文字）
            const img = h('img', { class: 'ph-me-fav-sticker', alt: '', loading: 'lazy', decoding: 'async' });   // 固定 40px，懒加载不改布局
            // 找不到目录项（表情已删）= 只剩文字；有链接的直接指向网址，加载失败就把图拿掉
            const st = phoneMem.record?.stickers?.find(x => x.id === it.sticker);
            if (st) { loadStickerImg(img, st, () => img.remove()); text.prepend(img); }
        }
        if (it.image) {
            // 图片气泡：原文是「[图片]」，换成缩略图；图不在这台设备上 = 和聊天里一样的灰字占位
            const MISSING = '图片不在这台设备上';
            const img = h('img', { class: 'ph-me-fav-photo', alt: '图片', draggable: false, 'data-fk': 'me-fav-photo', loading: 'lazy', decoding: 'async' });   // 固定 72px
            const miss = () => text.replaceChildren(h('span', { class: 'ph-bub-missing', 'data-fk': 'bub-photo-missing' }, MISSING));
            text.replaceChildren(img);
            getImage(it.image).then(p => { if (p) img.src = p.dataUrl; else miss(); }, miss);
        }
        const meta = h('div', { class: 'ph-me-fav-meta' }, `${it.role === 'user' ? '我' : (g.group && it.from && names.get(it.from)) || friend} · ${fmtTime(it.at)}`);
        const noteLine = it.note ? h('div', { class: 'ph-me-fav-note', 'data-fk': 'me-fav-note' }, `备注：${it.note}`) : null;
        const main = h('button', { class: 'ph-me-fav-main', type: 'button', title: '跳到这条消息', onclick: () => nav.openSession(g.sessionId, it.index) },
            text, meta, noteLine);
        return h('div', { class: 'ph-me-fav-item', 'data-id': it.id, 'data-index': String(it.index) }, main);
    }

    return { el, render, sync: () => render() };
}
