// Chat 应用里几处共用的小零件：头像、时间的写法、角色卡的名字 / 头像、页内的确认框 / 文字框、长按 / 右键出来的小菜单。
//
// 弹框照页面现成的写法（regex-delete.js、trust-confirm.js）：bk-overlay + bk-panel，挂在 <body> 上（z-index 25，盖在手机 19 上面）；
// Esc 用捕获阶段接住并 stopPropagation，免得 phone.js 的 Esc 把手机一起收起。
// 小菜单挂在 <body> 上（z-index 23：高于手机，低于弹框和提示条），位置按视口夹住，不会被手机屏幕的圆角裁掉。
//
// 卡里的名字、消息原文都是不可信内容：一律经 h() 当文字放进去（textContent），不拼 innerHTML。
// UI 模块之间有故意保留的循环依赖：这个文件顶层只放声明，从兄弟 ui 模块导入的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { state, persist } from '../../state.js';
import { listCards } from '../../archive.js';
import { displayAvatar, onThumbReady } from '../../card-thumbs.js';   // 循环依赖：只在函数体里调用
import { icon } from '../icons.js';
import { pushLayer } from '../../nav-history.js';   // 后退键：小菜单算一层（弹框由 app.js 统一登记）
import { avatarImage, phoneMem, getImage } from '../phone-store.js';
import { isGroupChat, isPrivateChat, isAlterChat } from '../../../phone-kind.js';
import { ALTER_NAME } from '../../../alter-data.js';
import { groupDisplayName, gridAvatarSources, gridLayout } from '../../../phone-group.js';
import { pad2 } from '../../../util-small.js';
import { anonEmoji, anonInitial, anonColor } from '../../../phone-anon.js';   // 群聊匿名的代号头像（2026-12-17）

// ───────────────────────────── 时间 ─────────────────────────────

const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const yesterdayOf = d => new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1);

/** 气泡右下角的小字：几点几分（24 小时制） */
export const clockText = at => { const d = new Date(at); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

/** 一天的「钥匙」：跨天插日期行时比它 */
export const dayKey = at => { const d = new Date(at); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

/** 聊天里跨天的那一行：今天 / 昨天 / 11月27日（不是今年的带上年份） */
export function dayLabel(at, now = new Date()) {
    const d = new Date(at);
    if (sameDay(d, now)) return '今天';
    if (sameDay(d, yesterdayOf(now))) return '昨天';
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
}

/** 会话列表右边的时间：今天的写几点几分，昨天写「昨天」，更早写日期（照常见聊天软件） */
export function listTime(at, now = new Date()) {
    if (!at) return '';
    const d = new Date(at);
    if (sameDay(d, now)) return clockText(at);
    if (sameDay(d, yesterdayOf(now))) return '昨天';
    return d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

// ───────────────────────────── 头像、角色卡 ─────────────────────────────

/**
 * 一个圆头像：有图就画图，没有就画名字的第一个字（自己的默认头像画一个小人）。
 * @param {string} src   data URL；'' = 没有
 * @param {string} name
 * @param {{me?: boolean, cls?: string}} [o]
 */
export function avatarEl(src, name, { me = false, cls = '' } = {}) {
    // .ph-chat-av 各处都是固定宽高（phone.css），懒加载不改布局；loading / decoding 要写在 src 前面（h() 按顺序设）。
    // 头像常是 data URL：decoding=async 让解码不挡绘制；data URL 的 loading=lazy 是否真推迟解码需要真机确认
    if (src) return h('img', { class: `ph-chat-av ${cls}`, loading: 'lazy', decoding: 'async', src, alt: '', draggable: false });
    const ph = h('span', { class: `ph-chat-av ph-chat-av-none ${cls}`, 'aria-hidden': 'true' });
    if (me) ph.append(icon('chat-person'));
    else ph.textContent = Array.from(String(name || '?').trim())[0] ?? '?';
    return ph;
}

/**
 * 群聊匿名的代号头像（2026-12-17，phone-anon.js）：由代号算出的底色 + 居中的 emoji；词表里没有 emoji 的代号画首字。
 * 和 avatarEl 同一个 .ph-chat-av（大小、圆角都走那一处统一规则），底色经 --anon-bg 交给 phone.css。名字写在 title / aria-label 上（同群里的头像）。
 * @param {string} code
 * @param {{cls?: string}} [o]
 */
export function anonAvatarEl(code, { cls = '' } = {}) {
    const e = anonEmoji(code);
    const a = h('span', { class: `ph-chat-av ph-chat-av-anon${e ? '' : ' ph-chat-av-anon-txt'} ${cls}`, role: 'img', 'aria-label': code, title: code, 'data-anon': code },
        e || anonInitial(code));
    a.style.setProperty('--anon-bg', anonColor(code));
    return a;
}

/**
 * 角色卡的名字和头像：Map(卡 id → {name, avatar})。
 * 读的是 archive.js listCards（会把每张卡的记录读一遍，不便宜），所以缓存起来：只在进 Chat 应用、打开一个会话、开「添加朋友」框时刷新。
 * 当前 RP 卡用内存里的（state.card / state.avatar，可能有还没保存的改名）；但只覆盖存储里已有的卡——还没落盘的占位卡不算「有这张卡」。
 */
let cardsCache = null;
export async function cardInfo({ fresh = false } = {}) {
    if (!cardsCache || fresh) {
        const list = await listCards();
        cardsCache = new Map(list.map(c => [c.id, { name: c.name, avatar: c.avatar || '', sig: c.sig }]));
    }
    const map = new Map(cardsCache);
    if (persist.cardId && map.has(persist.cardId) && state.card) { const c0 = map.get(persist.cardId); map.set(persist.cardId, { name: state.card.name ?? c0.name, avatar: displayAvatar(c0, state.avatar || ''), sig: c0.sig }); }   // 列表用小头像；刚换还没存的才用内存里的原图
    return map;
}
// 小头像是后台补的：补好一张就更新缓存里那张卡的头像（正在显示的列表下次重画时换上；补好之前画的是名字首字）
onThumbReady((id, url) => { const e = cardsCache?.get(id); if (e) e.avatar = url; });
/** 同步版：拿上一次读到的（还没读过 = 空表）。重画列表这种高频的地方用它，不每次读存储 */
export const cardInfoCached = () => cardsCache ?? new Map();

/**
 * 自己的头像（手机个人资料里的，phone-store.js avatarImage）→ data URL（没有 = ''）。
 * 按「个人资料里现在指着哪张图」缓存：换了头像 / 恢复备份后指向变了，自然重读。
 * 不靠 onPhoneChange 作废：通知的回调有先后，先到的那个重画会拿到旧的缓存。
 */
let myAvatar = null, myAvatarKey;
export function myAvatarUrl() {
    const key = `${phoneMem.loaded}:${phoneMem.record?.profile?.avatar ?? ''}`;
    if (!myAvatar || key !== myAvatarKey) {
        myAvatarKey = key;
        myAvatar = avatarImage().then(img => img?.dataUrl ?? '', () => '');
    }
    return myAvatar;
}

/**
 * 对方在手机 Chat 里显示的头像（2026-11-29，types.js「头像」）：这个好友有聊天头像（PhoneSession.chatAvatar.img / 目录条目的 avatar）→ 那张图；
 * 没有、或图读不出来 → 角色卡的头像（cardAvatar，'' = 画名字的第一个字）。会话列表、聊天画面、顶部通知都用它；不动角色卡，RP 不变。
 * @param {string|undefined} imgId
 * @param {string} cardAvatar
 * @returns {Promise<string>} data URL 或 ''
 */
export async function themAvatarUrl(imgId, cardAvatar = '') {
    if (!imgId) return cardAvatar || '';
    const img = await getImage(imgId).catch(() => null);
    return img?.dataUrl || cardAvatar || '';
}

// ───────────────────────────── 群聊的名字和头像（2026-11-30，types.js「群聊」） ─────────────────────────────

/** 卡 id → 它私聊会话的聊天头像图片 id（从目录里读；同一张卡几个私聊时取第一个有头像的） */
export function privateAvatarIds() {
    const out = new Map();
    for (const e of Object.values(phoneMem.index?.sessions ?? {})) if (isPrivateChat(e) && e.avatar && !out.has(e.cards[0])) out.set(e.cards[0], e.avatar);
    return out;
}

/** 一个群成员（卡 id）显示的头像：它在私聊里的聊天头像（有的话），否则卡的头像；都没有 = '' */
export function memberAvatarUrl(cardId, cards) {
    return themAvatarUrl(privateAvatarIds().get(cardId), cards.get(cardId)?.avatar ?? '');
}

/**
 * 会话在界面上的名字：私聊 = 备注 > 卡名 > 「还不是好友」（备注只影响显示，不进提示）；群聊 = 群名 > 成员名字拼起来（群没有备注，phone-group.js groupDisplayName）。
 * @param {Object} s   会话或目录条目
 * @param {Map<string, {name: string}>} cards
 */
export function chatName(s, cards) {
    if (isGroupChat(s)) return groupDisplayName(s, id => cards.get(id)?.name);
    if (isAlterChat(s)) return ALTER_NAME;
    return s?.title || cards.get(s?.cards?.[0])?.name || '还不是好友';
}

const gridCache = new Map();
/** 把一张图（data URL）读成 Image；读不出来 = null */
const loadImg = src => new Promise(res => { if (!src) { res(null); return; } const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = src; });

/** 简单的字符串哈希（FNV-1a，32 位）：九宫格缓存的钥匙里代替「头像地址的长度 + 末尾 48 字」（那样两张只有中间不同的图会撞） */
function hashStr(str) {
    let x = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 0x01000193) >>> 0; }
    return x.toString(36);
}

/**
 * 群的默认头像：成员头像拼的九宫格（微信那样，phone-group.js gridLayout），画成一张 PNG 的 data URL，界面各处当一张普通头像用。
 * 成员变了 / 某个成员换了头像，钥匙就变（头像地址取哈希，不是长度加末尾），自然重画。没头像的成员画名字的第一个字。
 * 成员头像是跨源的图（卡头像若是外链）时画布会被「污染」、toDataURL 抛错：那时换一块新画布、整个退回「全是名字首字」的拼图（不让群头像变空）。
 * @param {string[]} memberIds
 * @param {Map<string, {name: string, avatar: string}>} cards
 */
export async function gridAvatarUrl(memberIds, cards) {
    const priv = privateAvatarIds();
    const names = new Map(memberIds.map(id => [id, cards.get(id)?.name ?? '?']));
    const cardAvatar = new Map(memberIds.map(id => [id, cards.get(id)?.avatar ?? '']));
    const src = gridAvatarSources(memberIds, { privateAvatar: priv, cardAvatar, names });
    const key = src.map(x => `${x.cardId}|${x.img ?? ''}|${x.url ? `${x.url.length}:${hashStr(x.url)}` : ''}|${x.name}`).join(';');
    if (gridCache.has(key)) return gridCache.get(key);
    const p = (async () => {
        const urls = await Promise.all(src.map(x => themAvatarUrl(x.img, x.url ?? '')));
        const imgs = await Promise.all(urls.map(loadImg));
        const S = 132;
        // 在一块新画布上画；useImgs = false：全部画名字首字。画好返回 PNG，画不了 / 导出抛错返回 null
        const render = useImgs => {
            const cv = document.createElement('canvas');
            cv.width = S; cv.height = S;
            const g = cv.getContext('2d');
            if (!g) return null;
            g.fillStyle = '#dedede';
            g.fillRect(0, 0, S, S);
            gridLayout(src.length).forEach((c, i) => {
                const x = c.x * S, y = c.y * S, w = c.size * S;
                const im = useImgs ? imgs[i] : null;
                if (im) {
                    const r = Math.min(im.width, im.height);   // 居中裁成正方形（cover）
                    g.drawImage(im, (im.width - r) / 2, (im.height - r) / 2, r, r, x, y, w, w);
                } else {
                    g.fillStyle = '#a9a9a9';
                    g.fillRect(x, y, w, w);
                    g.fillStyle = '#fff';
                    g.font = `${Math.round(w * 0.5)}px sans-serif`;
                    g.textAlign = 'center';
                    g.textBaseline = 'middle';
                    g.fillText(Array.from(String(src[i].name || '?').trim())[0] ?? '?', x + w / 2, y + w / 2 + 1);
                }
            });
            try { return cv.toDataURL('image/png'); } catch { return null; }   // 被跨源图污染的画布导出会抛错
        };
        return render(true) ?? render(false) ?? '';
    })();
    if (gridCache.size > 50) gridCache.clear();
    gridCache.set(key, p);
    return p;
}

/**
 * 会话在列表 / 通知 / 日历里的头像：私聊 = 聊天头像 > 卡头像；群聊 = 群自己的聊天头像（角色们用标记换的）> 九宫格。
 * @param {Object} s   会话（chatAvatar.img）或目录条目（avatar）
 */
export async function chatAvatarUrl(s, cards) {
    const img = s?.chatAvatar?.img ?? s?.avatar;
    if (isGroupChat(s)) {
        if (img) { const u = await themAvatarUrl(img, ''); if (u) return u; }
        return gridAvatarUrl((s.cards ?? []).filter(id => cards.has(id)), cards);
    }
    return themAvatarUrl(img, cards.get(s?.cards?.[0])?.avatar ?? '');
}

// ───────────────────────────── 弹框 ─────────────────────────────

// 外壳、确认框、文字框都在公共模块 src/ui/dialog.js（2026-12-08 收成一份，RP 侧也用它）。这里原样转出口，
// 手机里各处从 chat-ui.js 导入的写法不用改；默认的 data-fk（pc-confirm / pc-ok / pc-text-dialog……）和面板 class ph-chat-dlg 不变。
export { askConfirm, askText, openDialog } from '../../dialog.js';

/** 跑一个写操作：store 抛的 Error 一律 toast（界面不留半截）。done = 成功后弹的提示（可不给）；出错返回 undefined */
export async function run(fn, done) {
    try { const r = await fn(); if (done) toast(done); return r; }
    catch (e) { toast(e?.message ?? String(e), 'error'); return undefined; }
}

/** 把一段【写死的】内联 SVG 字符串包成 <span class="ph-transfer-ico">（转账 / 外卖卡片的小图标用；不要传含用户内容的字符串，这里用 innerHTML） */
export const svgNode = html => { const s = h('span', { class: 'ph-transfer-ico' }); s.innerHTML = html; return s; };

// ───────────────────────────── 小菜单 ─────────────────────────────

let menuEl = null;
let menuCleanup = null;
let menuNav = null;   // 后退键：菜单开着时在层栈里的句柄（nav-history.js；后退 = 关菜单，什么都不选）

export function closeMenu() {
    menuCleanup?.();
    menuCleanup = null;
    menuEl?.remove();
    menuEl = null;
    const n = menuNav;
    menuNav = null;
    n?.done();
}

/**
 * 在 (x, y) 附近弹一个小菜单（长按 / 右键气泡、标题栏的「+」「⋯」）。点外面 / Esc / 滚动 = 关。
 * @param {{x: number, y: number}} at   视口坐标
 * @param {{label: string, fk: string, onclick?: () => void, disabled?: boolean, why?: string, danger?: boolean}[]} items
 *   disabled 的项灰着、点不了；why 写在它下面一行（告诉用户为什么不能点）
 * @param {string} [label]   读屏用的名字
 * @param {{fk?: string}} [o]  fk：菜单本身的 data-fk（默认 pc-menu；桌宠的菜单用 pet-menu，2026-12-21）
 */
export function popupMenu(at, items, label = '菜单', { fk = 'pc-menu' } = {}) {
    closeMenu();
    const rows = items.map(it => {
        const b = h('button', {
            type: 'button', class: `ph-chat-menu-item${it.danger ? ' danger' : ''}`, 'data-fk': it.fk, role: 'menuitem', disabled: !!it.disabled,
            title: it.why || null,
            onclick: () => { closeMenu(); it.onclick?.(); },
        }, h('span', null, it.label), it.disabled && it.why ? h('small', { class: 'ph-chat-menu-why' }, it.why) : null);
        return b;
    });
    menuEl = h('div', { class: 'pop ph-chat-menu', role: 'menu', 'aria-label': label, 'data-fk': fk }, rows);
    document.body.append(menuEl);
    // 先放上去量尺寸，再夹进视口（右边 / 下边放不下就往左 / 往上翻）
    const r = menuEl.getBoundingClientRect();
    const left = Math.max(6, Math.min(innerWidth - r.width - 6, at.x));
    const top = at.y + r.height + 6 > innerHeight ? Math.max(6, at.y - r.height) : at.y;
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
    const onDown = e => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); closeMenu(); } };
    // 用户自己滚（滚轮 / 手指拖）就关。不听 scroll 事件：后台的重画（生成中冒新气泡、别处改了收藏）会把消息区滚到底，
    // 那也会派发 scroll，菜单就会莫名其妙自己关掉
    const onScroll = e => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); };
    // 晚一拍再挂「点外面就关」：不然打开它的那次点击（pointerdown 已经过去了，但 contextmenu / click 还在路上）会立刻把它关掉
    const t = setTimeout(() => { document.addEventListener('pointerdown', onDown, true); }, 0);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('wheel', onScroll, true);
    document.addEventListener('touchmove', onScroll, true);
    menuCleanup = () => {
        clearTimeout(t);
        document.removeEventListener('pointerdown', onDown, true);
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('wheel', onScroll, true);
        document.removeEventListener('touchmove', onScroll, true);
    };
    rows.find(b => !b.disabled)?.focus({ preventScroll: true });
    menuNav = pushLayer(closeMenu, { id: 'menu' });
}

/** 菜单从某个按钮下面弹出来（标题栏的「+」「⋯」） */
export function menuBelow(btn, items, label) {
    const r = btn.getBoundingClientRect();
    popupMenu({ x: r.right - 180, y: r.bottom + 2 }, items, label);
}

/**
 * 长按出菜单的时长。chat-room.js 里"长按松手后浏览器补发的 click 要吞掉"的判断必须用同一个值：
 * 小了，按下在「小于它、大于菜单时长」之间松手时菜单不出、点击也被吞。
 */
export const LONG_PRESS_MS = 500;

/**
 * 长按（手机）/ 右键（电脑）都出同一个菜单。
 * 为什么两样都接：安卓的浏览器长按会自己派发 contextmenu，iPhone 的 Safari 不会——所以另外用一个 500ms 的计时器认长按；
 * 两样都来时只开一次（计时器开过了，紧跟着的 contextmenu 就不再开）。手指挪动超过 10px 算在滚动，不算长按。
 * @param {HTMLElement} el
 * @param {(at: {x: number, y: number}) => void} open
 */
export function onLongPress(el, open) {
    let timer = null, start = null, fired = 0;
    const cancel = () => { clearTimeout(timer); timer = null; };
    el.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse') return;   // 鼠标走右键
        start = { x: e.clientX, y: e.clientY };
        cancel();
        timer = setTimeout(() => { timer = null; fired = Date.now(); open(start); }, LONG_PRESS_MS);
    });
    el.addEventListener('pointermove', e => { if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel(); });
    for (const t of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(t, cancel);
    el.addEventListener('contextmenu', e => {
        e.preventDefault();
        if (Date.now() - fired < 800) return;    // 刚由长按开过
        cancel();
        open({ x: e.clientX, y: e.clientY });
    });
}

/** 复制文字（剪贴板接口不能用时退回老办法）。实现在 ui/dom.js，这里转出口，老的导入方不用改 */
export { copyText } from '../../dom.js';
