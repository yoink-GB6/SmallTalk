// Chat 应用的「Moments」栏：朋友圈时间线（2026-11-29；契约 types.js「朋友圈」，数据层 moments-store.js，发帖页 moments-compose.js）。
// 照微信朋友圈的样子：头像 + 名字 + 正文 + 图（1 张大图 / 2–4 张两列 / 5–9 张三列）+ 时间 + 右下角「··」（赞 / 评论），下面是赞的人和评论。
//
// 这个文件只管「画」和「把用户的操作交给数据层」：所有写入口都是 moments-store.js 的函数，被拒时它们抛带原因的 Error，这里弹出来；
// 【这里不新增任何会发模型请求的路径】——发帖 / 评论之后好友要不要回应、发几次请求，全是数据层决定的（moments-gen.js）。
//
// 画面结构（pane = chat-app.js 放进 Moments 栏的节点）：
//   div.ph-chat-pane.ph-mo-pane[data-pane=moments]
//     div.ph-mo-scroll              时间线（自己滚）：一条一条的帖子 + 「加载更多」（2026-11-30：顶上那条「好友正在看你的朋友圈 · 停止」小条去掉了；
//                                   2026-12-03 起好友的回应到一个显示一个，见 moments-store.js「回应到一个显示一个」）
//     div.ph-mo-bar                 评论输入条（点「评论」或点某条评论后出现，平时藏着）
//     div.ph-mo-compose             发帖页（盖在时间线上面，moments-compose.js 建）
//     div.ph-photo-view             看大图的层（点一下关；双指 / 滚轮缩放、拖动平移、双击放大，见 image-zoom.js）
//
// 几个规矩：
//   - 时间线很长时不一次画完：先画 BATCH 条，滚到底（或点「加载更多」）再加 BATCH 条；图片用 IntersectionObserver 懒加载（滚到附近才去读存储）。
//   - 只在这一栏看得见时才画（pane.hidden 时什么都不做）；每次数据变了（onMomentsChange）整条时间线重画一遍并保持滚动位置。
//   - 「进入 Moments 并停留」时标已读（markMomentsRead）：进来时标一次；停在这里时好友的回应到了也跟着标（用户正看着，不算新消息）。
//   - 名字 / 正文 / 评论都是不可信内容（模型写的、卡里的）：一律经 h() 当文字放进去，不拼 innerHTML。
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h } from '../../dom.js';
import { icon } from '../icons.js';
import { phoneMem, listSessions, phoneWriteBlocked, onPhoneChange } from '../phone-store.js';
import {
    ensureMomentsLoaded, listMoments, momentImage, deleteMyPost, editMyPost, toggleMyLike, addMyComment, deleteMyComment,
    markMomentsRead, onMomentsChange,
} from '../moments-store.js';
import { replyToOf, mentionSpans, POST_TEXT_MAX } from '../../../phone-moments.js';
import { avatarEl, cardInfo, dayLabel, clockText, askConfirm, askText, popupMenu, onLongPress, myAvatarUrl, themAvatarUrl } from './chat-ui.js';
import { sayError } from './me-common.js';
import { isPrivateChat } from '../../../phone-kind.js';
import { buildCompose } from './moments-compose.js';
import { attachImageZoom } from './image-zoom.js';
import { phoneNavChanged } from '../phone.js';   // 后退键：看大图开 / 关时让手机重算层（循环依赖：只在函数体里调用）

/** 一批画几条帖子（滚到底再加一批） */
export const BATCH = 20;
const NARROW = '(max-width: 900px)';   // 和 chat-room.js / phone.js 的窄屏断点一致：窄屏回车换行、要点发送键
const isNarrow = () => matchMedia(NARROW).matches;

let ctx = null;            // chat-app.js 给的 {repaint, isMomentsShowing}
let pane = null;
const el = {};
let shown = BATCH;         // 现在画到第几条
let posts = [];            // 最近一次读到的时间线（新的在前）
let people = new Map();    // 卡 id → {name, avatar}
let atNames = new Set();   // 「@名字」高亮认的名字（好友的备注名和卡名）
let me = { name: '', avatar: '' };
let drawing = 0;           // 防止旧的一次重画在新的一次之后才画完
let comment = null;        // 评论输入条正对着谁：{postId, replyTo?: 评论 id, replyName?: 名字}
let compose = null;        // moments-compose.js 的 {el, open, close, isOpen, refresh}
let io = null;             // 图片懒加载
let zoom = null;           // 看大图层的手势（image-zoom.js 的 {reset}）

/** 用户的网名（没起 = 占位 nickname，和 Me 页一致） */
const myName = () => phoneMem.record?.profile?.name || 'nickname';

// ───────────────────────────── 建 ─────────────────────────────

/**
 * chat-app.js 调：建 Moments 栏（只建一次）。
 * @param {{repaint: () => void, isMomentsShowing: () => boolean}} c   repaint = 重画标题栏（进 / 出发帖页时标题栏要换）；isMomentsShowing = 用户现在正看着这一栏
 */
export function buildMoments(c) {
    ctx = c;
    el.list = h('div', { class: 'ph-mo-list', 'data-fk': 'mo-list' });
    el.scroll = h('div', { class: 'ph-mo-scroll', 'data-fk': 'mo-scroll' }, el.list);
    el.scroll.addEventListener('scroll', () => { if (el.scroll.scrollTop + el.scroll.clientHeight >= el.scroll.scrollHeight - 160) more(); }, { passive: true });

    el.ta = h('textarea', { class: 'ph-chat-input ph-mo-input', 'data-fk': 'mo-comment-input', rows: 1, maxLength: 300, placeholder: '评论', 'aria-label': '写评论' });
    el.send = h('button', { type: 'button', class: 'ph-chat-send', 'data-fk': 'mo-comment-send', 'aria-label': '发送评论', title: '发送', onclick: sendComment }, icon('chat-send'));
    el.cancel = h('button', { type: 'button', class: 'ph-chat-icobtn', 'data-fk': 'mo-comment-cancel', 'aria-label': '不评论了', title: '不评论了', onclick: closeBar }, '×');
    el.bar = h('div', { class: 'ph-mo-bar', 'data-fk': 'mo-bar', hidden: true }, el.cancel, el.ta, el.send);
    el.ta.addEventListener('input', fitBar);
    el.ta.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isNarrow()) { e.preventDefault(); sendComment(); }
        else if (e.key === 'Escape') { e.stopPropagation(); closeBar(); }
    });

    compose = buildCompose({
        repaint: () => ctx.repaint(),
        onPublished: () => { shown = BATCH; render({ top: true }); },
    });

    el.viewImg = h('img', { alt: '图片', draggable: false });
    el.viewImg.referrerPolicy = 'no-referrer';
    el.viewer = h('div', { class: 'ph-photo-view', 'data-fk': 'mo-photo-view', role: 'dialog', 'aria-label': '查看图片（点一下关闭）', tabindex: -1, hidden: true,
        onkeydown: e => { if (e.key === 'Escape') { e.stopPropagation(); closeViewer(); } } }, el.viewImg);
    // 缩放 / 平移 / 单击关闭 / 双击放大都在 image-zoom.js（点击不再直接绑 onclick：单击要等一下看是不是双击）
    zoom = attachImageZoom(el.viewer, el.viewImg, { onClose: closeViewer });

    pane = h('div', { class: 'ph-chat-pane ph-mo-pane', 'data-pane': 'moments' }, el.scroll, el.bar, compose.el, el.viewer);

    // 数据变了：看着这一栏就重画（并把新到的标已读）；手机整体的变化（改了网名 / 头像、写权限变了）也重画
    onMomentsChange(() => { if (showing()) render().then(() => readNow()); });
    onPhoneChange(({ what }) => { if (showing() && (what === 'record' || what === 'index' || what === 'reload')) render(); });
    return pane;
}

const showing = () => !!pane && !pane.hidden && ctx.isMomentsShowing();

/** 在发帖页里吗（chat-app.js 的标题栏要换成「发朋友圈」） */
export const momentsComposing = () => !!compose?.isOpen();
/** 标题栏右边「发帖」按钮：打开发帖页 */
export function startCompose() { closeBar(); compose.open(); ctx.repaint(); }
/** 发帖页的返回（草稿留着，下次打开还在） */
export function leaveCompose() { compose.close(); ctx.repaint(); }
/** 现在没有写权限吗（给 chat-app.js 灰掉「发帖」按钮用）：返回原因或 null */
export const momentsBlocked = () => phoneWriteBlocked();

/** 切到这一栏（或手机重新打开时停在这一栏）：回到时间线顶部、重画、标已读 */
export async function momentsShown() {
    if (!pane) return;
    shown = BATCH;
    await render({ top: true });
    await readNow();
}

/** 离开这一栏：收起评论条、看大图层、发帖页（草稿留着），停掉进度的定时器 */
export function momentsLeft() {
    if (!pane) return;
    closeBar();
    closeViewer();
    compose.close();
}

async function readNow() {
    if (!showing()) return;
    try { await markMomentsRead(); } catch { /* 只读标签页 / 停止保存时标不了已读：不打扰 */ }
}

// ───────────────────────────── 画 ─────────────────────────────

/** 卡 id → {name, avatar}：好友（会话）的名字和头像。角色卡删了的好友 = 「还不是好友」（2026-11-30 用户定的文案）、没头像 */
async function readPeople() {
    const cards = await cardInfo().catch(() => new Map());
    const sessions = await listSessions();
    const out = new Map();
    out.atNames = new Set();
    for (const s of sessions) {
        const id = isPrivateChat(s) ? s.cards[0] : null;   // 群聊不是朋友圈里的角色（2026-11-30）
        if (!id || out.has(id)) continue;
        const c = cards.get(id);
        // 备注名（2026-11-30）优先于卡名：只影响显示
        out.set(id, { name: s.title || c?.name || '还不是好友', avatar: s.locked ? '' : await themAvatarUrl(s.avatar, c?.avatar ?? '') });
        // 「@名字」高亮认的名字（2026-12-05）：备注名和卡名都认（用户照着显示名打、模型照着卡名写）
        if (s.title) out.atNames.add(s.title);
        if (c?.name) out.atNames.add(c.name);
    }
    return out;
}

const nameOf = by => (by === 'me' ? me.name : people.get(by)?.name || '好友');

/** 重画整条时间线（只在这一栏看得见时）。top：滚回顶部；否则保持原来的滚动位置 */
async function render({ top = false } = {}) {
    if (!pane || pane.hidden) return;
    const n = ++drawing;
    let list, ppl, av;
    try {
        await ensureMomentsLoaded();
        [list, ppl, av] = await Promise.all([listMoments(), readPeople(), myAvatarUrl()]);
    } catch (e) {
        if (n === drawing) el.list.replaceChildren(h('p', { class: 'ph-chat-hint' }, '读不出朋友圈：' + (e?.message ?? e)));
        return;
    }
    if (n !== drawing) return;
    posts = list;
    people = ppl;
    atNames = ppl.atNames ?? new Set();
    me = { name: myName(), avatar: av };
    const st = el.scroll.scrollTop;
    paintList();
    el.scroll.scrollTop = top ? 0 : st;
    // 评论条对着的帖子已经不在了（被删）：收起
    if (comment && !posts.some(p => p.id === comment.postId)) closeBar();
}

function paintList() {
    io?.disconnect();
    io = typeof IntersectionObserver === 'function' ? new IntersectionObserver(onSeen, { root: el.scroll, rootMargin: '240px' }) : null;
    if (!posts.length) {
        el.list.replaceChildren(h('div', { class: 'ph-empty ph-mo-empty', 'data-fk': 'mo-empty' }, icon('chat-moments'),
            h('p', null, '朋友圈里还没有动态。'),
            h('p', { class: 'dim' }, '点右上角的相机发一条，好友们会看到。')));
        return;
    }
    const blocked = phoneWriteBlocked();
    const rows = posts.slice(0, shown).map(p => postEl(p, blocked));
    if (posts.length > shown) {
        rows.push(h('button', { type: 'button', class: 'ph-mo-more', 'data-fk': 'mo-more', onclick: more }, `加载更多（还有 ${posts.length - shown} 条）`));
    }
    el.list.replaceChildren(...rows);
}

/** 再加一批（滚到底 / 点「加载更多」）。画完还没撑满一屏就接着加 */
function more() {
    if (shown >= posts.length) return;
    shown += BATCH;
    const st = el.scroll.scrollTop;
    paintList();
    el.scroll.scrollTop = st;
}

/** 时间：今天 14:05 / 昨天 14:05 / 11月27日 14:05 */
const timeText = at => `${dayLabel(at)} ${clockText(at)}`;

function postEl(p, blocked) {
    const mine = p.by === 'me';
    const name = nameOf(p.by);
    const avatar = mine ? me.avatar : people.get(p.by)?.avatar ?? '';
    const dots = h('button', {
        type: 'button', class: 'ph-mo-dots', 'data-fk': 'mo-dots', 'aria-label': '赞或评论', title: '赞 / 评论',
        onclick: () => {
            const r = dots.getBoundingClientRect();
            const liked = (p.likes ?? []).some(l => l.by === 'me');
            const why = phoneWriteBlocked() || undefined;
            popupMenu({ x: r.left - 110, y: r.top - 4 }, [
                { label: liked ? '取消赞' : '赞', fk: 'mo-like', disabled: !!why, why, onclick: () => attemptDo(() => toggleMyLike(p.id)) },
                { label: '评论', fk: 'mo-comment', disabled: !!why, why, onclick: () => openBar({ postId: p.id }) },
            ], '朋友圈操作');
        },
    }, '··');
    // 自己的帖子：「⋯」里放「修改」「删除」（2026-12-20，原来的「删除」文字按钮挪进来）；和「··」（赞 / 评论）并排
    const more = mine ? h('button', {
        type: 'button', class: 'ph-mo-dots ph-mo-own', 'data-fk': 'moment-more', 'aria-label': '修改或删除', title: '修改 / 删除',
        onclick: () => {
            const r = more.getBoundingClientRect();
            const why = phoneWriteBlocked() || undefined;
            popupMenu({ x: r.left - 60, y: r.top - 4 }, [
                { label: '修改', fk: 'moment-edit', disabled: !!why, why, onclick: () => editPost(p) },
                { label: '删除', fk: 'moment-del', danger: true, disabled: !!why, why, onclick: () => delPost(p) },
            ], '我的朋友圈');
        },
    }, '⋯') : null;
    const foot = h('div', { class: 'ph-mo-foot' }, h('span', { class: 'ph-mo-time', 'data-fk': 'mo-time' }, timeText(p.at)), more, dots);
    return h('article', { class: `ph-mo-post${mine ? ' mine' : ''}`, 'data-fk': 'mo-post', 'data-post': p.id, 'data-by': p.by },
        avatarEl(avatar, name, { me: mine && !avatar, cls: 'ph-mo-av' }),
        h('div', { class: 'ph-mo-main' },
            h('div', { class: 'ph-mo-name', 'data-fk': 'mo-name' }, name),
            p.text ? h('div', { class: 'ph-mo-text', 'data-fk': 'mo-text' }, p.text) : null,
            imagesEl(p), foot, reactsEl(p)));
}

// ── 图 ──

/** 帖子的图：用户的帖子 = 本机存的图（1 张一列大图 / 2–4 张两列 / 5–9 张三列）；角色的帖子 = 一张网上的图（webimg） */
function imagesEl(p) {
    if (p.images?.length) {
        const wrap = h('div', { 'data-fk': 'mo-imgs' }, p.images.map(id => localImg(id)));
        relayoutImgs(wrap);
        return wrap;
    }
    // 角色的帖子：没搜到（没地址）= 当没有图的纯文字帖
    if (p.webimg?.thumb) {
        const wrap = h('div', { 'data-fk': 'mo-imgs' }, webImg(p.webimg));
        relayoutImgs(wrap);
        return wrap;
    }
    return null;
}

/**
 * 按剩下的图数重排九宫格（1 张一列大图 / 2–4 张两列 / 5–9 张三列）；一张都不剩 = 整块不要（帖子留着，只是没图）。
 * 只是显示：存储里的 images / webimg 不动，下次图能加载了照常出现。
 */
function relayoutImgs(wrap) {
    const n = wrap.children.length;
    if (!n) { wrap.remove(); return; }
    const cols = n === 1 ? 1 : n <= 4 ? 2 : 3;
    wrap.className = `ph-mo-imgs c${cols}`;
    wrap.dataset.cols = cols;
    wrap.dataset.n = n;
}
/** 一张图没拿到 / 加载失败：静默去掉这一格（2026-12-14 用户定，不留灰字占位），剩下的重排 */
function dropImgCell(cell) {
    const wrap = cell.parentElement;
    cell.remove();
    if (wrap) relayoutImgs(wrap);
}

/** 本机的一张图。懒加载：滚到附近才读存储；读不到 = 这一格不显示 */
function localImg(id) {
    const box = h('span', { class: 'ph-mo-img', 'data-fk': 'mo-img' });
    box.dataset.imgid = id;
    if (io) io.observe(box); else fillLocal(box);
    return box;
}
function onSeen(entries) {
    for (const e of entries) if (e.isIntersecting) { io?.unobserve(e.target); fillLocal(e.target); }
}
function fillLocal(box) {
    const miss = () => dropImgCell(box);
    momentImage(box.dataset.imgid).then(x => {
        if (!x) return miss();
        // 本机图本来就是滚到才读（上面的观察器）；这里只加 decoding=async，解码不挡绘制（格子有 aspect-ratio，布局不等图）
        const img = h('img', { alt: '朋友圈图片', draggable: false, decoding: 'async', src: x.dataUrl, 'data-fk': 'mo-img-el' });
        if (x.w && x.h) box.style.setProperty('--ar', `${x.w} / ${x.h}`);
        img.addEventListener('click', () => openViewer(x.dataUrl));
        img.addEventListener('error', miss, { once: true });
        box.replaceChildren(img);
    }, miss);
}

/** 角色发的网上的图（和聊天里的搜图气泡同一套：现搜不存；加载失败 = 静默去掉，调用方已保证有地址） */
function webImg(wi) {
    const img = h('img', { alt: wi.title || wi.q, draggable: false, 'data-fk': 'mo-webimg', class: 'ph-mo-webimg', decoding: 'async' });   // 没有固定尺寸：只 async、不 lazy
    img.referrerPolicy = 'no-referrer';
    const cors = wi.src !== 'custom';   // 用户自己加的图片搜索接口的图不加 crossorigin（很多图床不回跨域头），理由同 chat-room.js webImageContent
    if (cors) img.crossOrigin = 'anonymous';
    img.loading = 'lazy';
    img.addEventListener('error', () => dropImgCell(img), { once: true });
    img.src = wi.thumb;
    img.addEventListener('click', () => { if (img.src) openViewer(img.src, { cors }); });
    return img;
}

function openViewer(src, { cors = true } = {}) {
    if (cors) el.viewImg.crossOrigin = 'anonymous'; else el.viewImg.removeAttribute('crossorigin');
    zoom?.reset();
    el.viewImg.src = src;
    el.viewer.hidden = false;
    el.viewer.focus({ preventScroll: true });
    phoneNavChanged();
}
function closeViewer() {
    if (!el.viewer || el.viewer.hidden) return;
    zoom?.reset();
    el.viewer.hidden = true;
    el.viewImg.removeAttribute('src');
    phoneNavChanged();
}

// ── 赞和评论 ──

function reactsEl(p) {
    const likes = p.likes ?? [], comments = p.comments ?? [];
    if (!likes.length && !comments.length) return null;
    const byId = new Map(comments.map(c => [c.id, c]));
    const rows = comments.map(c => {
        const mine = c.by === 'me';
        // 回复谁（2026-12-05）：有 to 用 to（被回复的那条删了也还显示），旧评论按 re 现查。显示成「A 回复 B：内容」（微信朋友圈的样子）
        const toBy = replyToOf(c, byId);
        const row = h('div', { class: `ph-mo-cm${mine ? ' mine' : ''}`, 'data-fk': 'mo-cm', 'data-cm': c.id, tabindex: 0, role: 'button',
            'aria-label': `回复 ${nameOf(c.by)} 的评论` },
            h('b', null, nameOf(c.by)), toBy !== undefined ? [' 回复 ', h('b', { 'data-fk': 'mo-cm-to' }, nameOf(toBy))] : null, '：', ...withMentions(c.text));
        row.addEventListener('click', () => openBar({ postId: p.id, replyTo: c.id, replyName: nameOf(c.by) }));
        row.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); row.click(); } });
        // 自己的评论：长按 / 右键 = 删除
        if (mine) onLongPress(row, at => popupMenu(at, [{ label: '删除评论', fk: 'mo-del-cm', danger: true, disabled: !!phoneWriteBlocked(), why: phoneWriteBlocked() || undefined,
            onclick: () => attemptDo(() => deleteMyComment(p.id, c.id)) }], '评论'));
        return row;
    });
    return h('div', { class: 'ph-mo-reacts', 'data-fk': 'mo-reacts' },
        likes.length ? h('div', { class: 'ph-mo-likes', 'data-fk': 'mo-likes' }, '♡ ', likes.map(l => nameOf(l.by)).join('、')) : null, rows);
}

/**
 * 评论内容 → 文字节点和高亮的「@名字」（2026-12-05）：名字认好友的显示名和卡名（mentionSpans，最长的优先）。
 * 只是显示：这里高亮了不代表真的叫来了谁（触发与否由数据层按「看得见、没说满、不是自己」等规则算）。一律当文字放（h 的字符串子节点），不拼 innerHTML。
 */
function withMentions(text) {
    const spans = mentionSpans(text, atNames);
    if (!spans.length) return [text];
    const out = [];
    let k = 0;
    for (const sp of spans) {
        if (sp.start > k) out.push(text.slice(k, sp.start));
        out.push(h('span', { class: 'ph-mo-at', 'data-fk': 'mo-at' }, text.slice(sp.start, sp.end)));
        k = sp.end;
    }
    if (k < text.length) out.push(text.slice(k));
    return out;
}

// ── 操作 ──

/** 跑一个会写数据的动作：被拒 / 出错就把原因弹出来 */
async function attemptDo(fn) {
    try { return await fn(); } catch (e) { sayError(e); return undefined; }
}

/** 改自己帖子的文字（只改字：图、赞、评论、时间都不动，也不叫好友重新回应、不发请求） */
async function editPost(p) {
    const t = await askText({ title: '修改朋友圈', value: p.text ?? '', maxLength: POST_TEXT_MAX, rows: 6, fk: 'moment-edit-dlg', textFk: 'moment-edit-text', okFk: 'moment-edit-ok', cancelFk: 'moment-edit-cancel' });
    if (t !== null) await attemptDo(() => editMyPost(p.id, t));
}

async function delPost(p) {
    const ok = await askConfirm({ title: '确定删除这条朋友圈？', ok: '删除' });
    if (ok) await attemptDo(() => deleteMyPost(p.id));
}

// ── 评论输入条 ──

function openBar(target) {
    comment = target;
    el.ta.value = '';
    el.ta.placeholder = target.replyName ? `回复 ${target.replyName}：` : '评论';
    el.bar.hidden = false;
    fitBar();
    paintBar();
    el.ta.focus({ preventScroll: true });
}
function closeBar() {
    comment = null;
    if (!el.bar) return;
    el.bar.hidden = true;
    el.ta.value = '';
}
function paintBar() {
    const why = phoneWriteBlocked();
    el.ta.disabled = !!why;
    el.send.disabled = !!why;
    el.send.title = why || '发送';
}
function fitBar() {
    el.ta.style.height = 'auto';
    el.ta.style.height = `${Math.min(el.ta.scrollHeight, 96)}px`;
}
async function sendComment() {
    const text = el.ta.value.trim();
    if (!comment || !text) return;
    const c = comment;
    el.send.disabled = true;
    try {
        await addMyComment(c.postId, text, { replyTo: c.replyTo });
        if (comment === c) closeBar();   // 发出去的过程中用户可能换了评论对象：只收起自己这一次的
    } catch (e) { sayError(e); }
    finally { paintBar(); }
}

// ── 「好友正在看你的朋友圈」小条 ──


