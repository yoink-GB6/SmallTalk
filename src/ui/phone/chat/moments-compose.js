// 朋友圈的「发帖页」（moments.js 把它盖在时间线上面）：文字框 + 图片（最多 9 张）+「谁可以看」+ 底部「会发 N 次请求」和「发表」。
//
// 「会发 N 次请求」：用户发一条朋友圈，写成功后数据层会给看得见它的每个好友各发一次回应请求（最多 30 个），这是真的要花额度的，
// 所以发布按钮旁边写明次数，随可见范围实时变（reactionCountFor，只算数、不发请求）；「让好友回应」关着时写「不会发请求」。
// 草稿（文字、图、可见范围）留在内存里：点返回再进来还在，发表成功才清。刷新就没了。
// 这个文件不碰存储，发表走 moments-store.js publishPost（被拒时抛带原因的 Error，弹出来）。

import { h, toast } from '../../dom.js';
import { phoneMem, phoneWriteBlocked } from '../phone-store.js';
import { publishPost, momentsFriends, reactionCountFor, momentsSettingsNow } from '../moments-store.js';
import { MAX_POST_PHOTOS } from '../../../phone-moments.js';
import { fileToPhoneImage } from '../pick-image.js';
import { cardInfo } from './chat-ui.js';
import { sayError } from './me-common.js';

const TEXT_MAX = 1000;   // 数据层按码点截到 1000 字

/**
 * @param {{repaint: () => void, onPublished: () => void}} c
 * @returns {{el: HTMLElement, open: () => void, close: () => void, isOpen: () => boolean}}
 */
export function buildCompose(c) {
    let opened = false;
    let publishing = false;
    let counting = 0;                         // 防止旧的一次算数在新的一次之后才回来
    const draft = { text: '', photos: [], mode: 'all', picked: new Set() };
    let friends = [];                         // [{cardId, name}]

    const ta = h('textarea', { class: 'ph-mo-compose-text', 'data-fk': 'mo-compose-text', rows: 4, maxLength: TEXT_MAX, placeholder: '这一刻的想法…', 'aria-label': '朋友圈文字' });
    ta.addEventListener('input', () => { draft.text = ta.value; paint(); });
    const file = h('input', { type: 'file', multiple: true, accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, 'data-fk': 'mo-compose-file', onchange: pickPhotos });
    const grid = h('div', { class: 'ph-mo-compose-imgs', 'data-fk': 'mo-compose-imgs' });
    const visAll = h('input', { type: 'radio', name: 'mo-vis', value: 'all', 'data-fk': 'mo-vis-all' });
    const visSome = h('input', { type: 'radio', name: 'mo-vis', value: 'some', 'data-fk': 'mo-vis-some' });
    for (const r of [visAll, visSome]) r.addEventListener('change', () => { draft.mode = r.value; paint(); });
    const friendBox = h('div', { class: 'ph-mo-compose-friends', 'data-fk': 'mo-vis-list' });
    const count = h('span', { class: 'ph-mo-compose-count', 'data-fk': 'mo-compose-count', role: 'status' });
    const hint = h('span', { class: 'ph-mo-compose-hint', 'data-fk': 'mo-compose-hint' });
    const publish = h('button', { type: 'button', class: 'ph-me-btn primary ph-mo-publish', 'data-fk': 'mo-publish', onclick: doPublish }, '发表');

    const el = h('div', { class: 'ph-mo-compose', 'data-fk': 'mo-compose', hidden: true },
        h('div', { class: 'ph-mo-compose-body' },
            ta, grid, file,
            h('div', { class: 'ph-mo-compose-vis' },
                h('div', { class: 'ph-me-label' }, '谁可以看'),
                h('label', { class: 'ph-mo-radio' }, visAll, '所有好友'),
                h('label', { class: 'ph-mo-radio' }, visSome, '部分可见'),
                friendBox)),
        h('div', { class: 'ph-mo-compose-foot' }, h('div', { class: 'ph-mo-compose-msg' }, count, hint), publish));

    async function pickPhotos() {
        const files = [...(file.files ?? [])];
        file.value = '';                       // 同一张图再选一次也要触发 change
        if (!files.length) return;
        const room = Math.max(0, MAX_POST_PHOTOS - draft.photos.length);
        const take = files.slice(0, room);
        const problems = [];
        if (files.length > take.length) problems.push(`一条朋友圈最多 ${MAX_POST_PHOTOS} 张图，多出来的 ${files.length - take.length} 张没有加`);
        const got = [];
        for (const f of take) {
            try { const img = await fileToPhoneImage(f, 'photo'); got.push({ dataUrl: img.dataUrl, w: img.w, h: img.h }); }
            catch (e) { problems.push(`「${f.name || '图片'}」：${e?.message ?? String(e)}`); }
        }
        // 处理图片的时候可能又选了一批：按现在放着的重新算上限
        const add = got.slice(0, Math.max(0, MAX_POST_PHOTOS - draft.photos.length));
        if (add.length < got.length) problems.push(`一条朋友圈最多 ${MAX_POST_PHOTOS} 张图，有 ${got.length - add.length} 张没有加`);
        draft.photos.push(...add);
        if (problems.length) toast(problems.join('\n'), 'error');
        paint();
    }

    /** 缩略图（带 ×）+ 末尾的「+」（满 9 张就没有） */
    function paintPhotos() {
        const why = phoneWriteBlocked();
        const cells = draft.photos.map((p, i) => h('span', { class: 'ph-mo-compose-img', 'data-fk': 'mo-compose-img' },
            h('img', { src: p.dataUrl, alt: `第 ${i + 1} 张图`, draggable: false }),
            h('button', { type: 'button', class: 'ph-mo-compose-x', 'data-fk': 'mo-compose-img-x', 'aria-label': `不发第 ${i + 1} 张图`, title: '不发这张图',
                onclick: () => { draft.photos.splice(i, 1); paint(); } }, '×')));
        if (draft.photos.length < MAX_POST_PHOTOS) {
            cells.push(h('button', { type: 'button', class: 'ph-mo-compose-add', 'data-fk': 'mo-compose-add', 'aria-label': '加图片', title: `加图片（最多 ${MAX_POST_PHOTOS} 张）`,
                disabled: !!why, onclick: () => file.click() }, '+'));
        }
        grid.replaceChildren(...cells);
    }

    /** 「部分可见」的好友勾选列表 */
    function paintFriends() {
        friendBox.hidden = draft.mode !== 'some';
        if (draft.mode !== 'some') return;
        if (!friends.length) { friendBox.replaceChildren(h('p', { class: 'ph-me-dim' }, '还没有好友。')); return; }
        friendBox.replaceChildren(...friends.map(f => {
            const box = h('input', { type: 'checkbox', 'data-fk': 'mo-vis-friend', 'data-card': f.cardId, 'aria-label': `让 ${f.name} 看到` });
            box.checked = draft.picked.has(f.cardId);
            box.addEventListener('change', () => { if (box.checked) draft.picked.add(f.cardId); else draft.picked.delete(f.cardId); paint(); });
            return h('label', { class: 'ph-mo-friend' }, box, h('span', null, f.name));
        }));
    }

    /** 现在选定的可见范围：null = 所有好友；数组 = 勾了的（只算还是好友的） */
    const visibleTo = () => (draft.mode === 'all' ? null : friends.map(f => f.cardId).filter(id => draft.picked.has(id)));

    async function refreshCount() {
        const n = ++counting;
        let k = 0;
        try { k = await reactionCountFor(visibleTo()); } catch { k = 0; }
        if (n !== counting) return;
        const react = momentsSettingsNow().react;
        count.textContent = !react ? '不会发请求（「让好友回应」关着）' : k > 0 ? `会发 ${k} 次请求（被 @ 到的另算）` : '不会发请求';
        count.dataset.n = react ? String(k) : '0';
    }

    function paint() {
        if (ta.value !== draft.text) ta.value = draft.text;
        visAll.checked = draft.mode === 'all';
        visSome.checked = draft.mode === 'some';
        paintPhotos();
        paintFriends();
        const why = phoneWriteBlocked();
        const empty = !draft.text.trim() && !draft.photos.length;
        const nobody = draft.mode === 'some' && !visibleTo().length;
        const stop = why || (empty ? '写点什么或者选张图' : nobody ? '至少选一个好友' : '');
        publish.disabled = !!stop || publishing;
        publish.title = stop || '发表';
        hint.textContent = why || (nobody && !empty ? '至少选一个好友' : '');
        for (const x of [ta, visAll, visSome]) x.disabled = !!why;
        refreshCount();
    }

    async function doPublish() {
        if (publishing || publish.disabled) return;
        publishing = true;
        paint();
        try {
            await publishPost({ text: draft.text, photos: draft.photos.map(p => ({ ...p })), visibleTo: visibleTo() });
            draft.text = ''; draft.photos = []; draft.mode = 'all'; draft.picked = new Set();
            opened = false;
            el.hidden = true;
            c.repaint();
            c.onPublished();
        } catch (e) { sayError(e); }
        finally { publishing = false; if (opened) paint(); }
    }

    async function loadFriends() {
        try {
            const [list, cards] = await Promise.all([momentsFriends(), cardInfo().catch(() => new Map())]);
            friends = list.map(f => ({ cardId: f.cardId, name: phoneMem.index?.sessions?.[f.sessionId]?.title || cards.get(f.cardId)?.name || '好友' }));   // 备注名优先（2026-11-30）
            // 草稿里勾过、现在已经不是好友的：去掉
            for (const id of [...draft.picked]) if (!friends.some(f => f.cardId === id)) draft.picked.delete(id);
        } catch { friends = []; }
        if (opened) paint();
    }

    return {
        el,
        open() { opened = true; el.hidden = false; paint(); loadFriends(); ta.focus({ preventScroll: true }); },
        close() { opened = false; el.hidden = true; },
        isOpen: () => opened,
    };
}
