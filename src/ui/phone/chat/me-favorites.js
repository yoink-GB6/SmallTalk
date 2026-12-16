// 「Me」→「收藏」：手机聊天里收藏的消息，按好友分组，一条一行（文字或表情、时间、备注）。
// 单击一行跳到那条消息——这一页【只做这一件事】（2026-12-15 用户定的：去掉每行的「备注」「删除」两个按钮）。
// 收藏、取消收藏、写 / 改备注都在聊天室里做（长按菜单「收藏 / 取消收藏 / 备注」、触屏右滑），这一页只读；已经写过的备注照旧显示成一行纯文字。
// 所以这一页不写任何数据：没有「现在不能改」的说明条，只读标签页里和平时一样。
// 消息被删了，收藏静默跟着没（数据层的事），所以这里不用管「指向的消息不在了」。
//
// 按会话分组折叠（2026-12-17，用户定的）：每组一个标题行（会话头像 + 会话名 + 条数），点它折叠 / 展开。
//   默认折起；只有一个会话有收藏时直接展开。组按「组内最近一次收藏的时间」从新到旧排。
//   折叠状态只放在内存里（open：会话 id → 展开没有，用户点过才记），不进存储；重画（数据变了）时照它保留。
//   折起的组不画里面的行（收藏多的时候页面轻一点）。
// 群聊匿名期间发的消息（2026-12-17，PhoneMessage.anon）：那一条的名字写代号，前面一个小的代号头像（同聊天室）。

import { h } from '../../dom.js';
import { phoneMem, listFavorites, getImage, loadStickerImg } from '../phone-store.js';
import { fmtTime } from './me-common.js';
import { groupDisplayName } from '../../../phone-group.js';
import { avatarEl, anonAvatarEl, cardInfo, cardInfoCached, chatAvatarUrl } from './chat-ui.js';

/**
 * @param {{openSession: (sessionId: string, bubbleIndex?: number) => void}} nav
 * @returns {{el: HTMLElement, render: () => Promise<void>, sync: () => void}}
 */
export function makeFavorites(nav) {
    const list = h('div', { class: 'ph-me-fav-list', 'data-fk': 'me-fav-list' });
    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'favorites' }, list);
    let seq = 0;          // 连着画两次时，先发的那次晚回来不能盖掉后发的
    /** 用户点过的组：会话 id → true 展开 / false 折起（只在内存里；没点过的按默认：只有一组时展开，否则折起） */
    const open = new Map();
    /** 上一次画出来的数据（点标题行时只重画，不重读） */
    let last = null;

    /** 卡 id → 卡名 / 头像（chat-ui.js cardInfo 的缓存；读不到就用上次的，名字退回「（角色卡已删除）」） */
    async function cardsNow() {
        try { return await cardInfo(); } catch { return cardInfoCached(); }
    }

    async function render() {
        const my = ++seq;
        const [groups, cards] = await Promise.all([listFavorites(), cardsNow()]);
        if (my !== seq) return;
        const names = new Map([...cards].map(([id, c]) => [id, c.name]));
        // 组按「组内最近一次收藏的时间」从新到旧（favAt；同时间按会话列表原来的先后）
        const latest = g => Math.max(0, ...g.items.map(it => it.favAt || 0));
        const sorted = groups.map((g, k) => ({ g, k, t: latest(g) })).sort((a, b) => b.t - a.t || a.k - b.k).map(x => x.g);
        // 每组的头像（会话头像：私聊 = 聊天头像 > 卡头像，群 = 群头像 / 九宫格；同会话列表）
        const avs = new Map();
        for (const g of sorted) {
            const s = phoneMem.sessions.get(g.sessionId) ?? { cards: g.cards, ...(g.group ? { group: true } : {}) };
            avs.set(g.sessionId, await chatAvatarUrl(s, cards).catch(() => ''));
        }
        if (my !== seq) return;
        last = { groups: sorted, names, avs };
        paint();
    }

    /** 按 last 画（数据变了 render 调；点标题行只调这里） */
    function paint() {
        if (!last) return;
        const { groups, names, avs } = last;
        if (!groups.length) {
            list.replaceChildren(h('p', { class: 'ph-me-empty' }, '还没有收藏。在聊天里长按一条消息可以收藏。'));
            return;
        }
        const solo = groups.length === 1;
        list.replaceChildren(...groups.map(g => {
            // 群聊（2026-11-30）：备注 > 群名 > 成员名字拼起来
            const friend = g.group ? groupDisplayName({ title: g.title, gname: g.gname, cards: g.cards }, id => names.get(id)) : g.title || names.get(g.cardId) || '（还不是好友）';
            const on = open.has(g.sessionId) ? open.get(g.sessionId) : solo;
            // 标题行是 div role=button（不是 <button>）：mi vida 等主题对 button 有一条很宽的「胶片按钮」规则，标题行不该长成按钮（同气泡里的引用块 .ph-quote）
            const toggle = () => { open.set(g.sessionId, !on); paint(); };
            const head = h('div', { class: 'ph-me-fav-head', role: 'button', tabindex: 0, 'data-fk': 'me-fav-head', 'data-session': g.sessionId, 'aria-expanded': String(on),
                title: on ? '折起' : '展开', onclick: toggle, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } },
                avatarEl(avs.get(g.sessionId) ?? '', friend, { cls: 'ph-chat-av-sm' }),
                h('span', { class: 'ph-me-fav-name' }, friend), h('span', { class: 'ph-me-fav-count' }, ` · ${g.items.length}`));
            return h('section', { class: `ph-me-fav-group${on ? ' open' : ''}`, 'data-session': g.sessionId },
                head, on ? g.items.map(it => itemRow(g, it, friend, names)) : null);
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
        // 匿名期间的消息（it.anon）：名字写代号、前面一个小的代号头像（用户定的：收藏页也按代号显示）
        const meta = it.anon
            ? h('div', { class: 'ph-me-fav-meta ph-me-fav-anon', 'data-fk': 'me-fav-anon' }, anonAvatarEl(it.anon, { cls: 'ph-me-fav-av' }), `${it.anon} · ${fmtTime(it.at)}`)
            : h('div', { class: 'ph-me-fav-meta' }, `${it.role === 'user' ? '我' : (g.group && it.from && names.get(it.from)) || friend} · ${fmtTime(it.at)}`);
        const noteLine = it.note ? h('div', { class: 'ph-me-fav-note', 'data-fk': 'me-fav-note' }, `备注：${it.note}`) : null;
        const main = h('button', { class: 'ph-me-fav-main', type: 'button', title: '跳到这条消息', onclick: () => nav.openSession(g.sessionId, it.index) },
            text, meta, noteLine);
        return h('div', { class: 'ph-me-fav-item', 'data-id': it.id, 'data-index': String(it.index) }, main);
    }

    return { el, render, sync: () => render() };
}
