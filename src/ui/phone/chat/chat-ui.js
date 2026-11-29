// Chat 应用里几处共用的小零件：头像、时间的写法、角色卡的名字 / 头像、页内的确认框 / 文字框、长按 / 右键出来的小菜单。
//
// 弹框照页面现成的写法（regex-delete.js、trust-confirm.js）：bk-overlay + bk-panel，挂在 <body> 上（z-index 25，盖在手机 19 上面）；
// Esc 用捕获阶段接住并 stopPropagation，免得 phone.js 的 Esc 把手机一起收起。
// 小菜单挂在 <body> 上（z-index 23：高于手机，低于弹框和提示条），位置按视口夹住，不会被手机屏幕的圆角裁掉。
//
// 卡里的名字、消息原文都是不可信内容：一律经 h() 当文字放进去（textContent），不拼 innerHTML。
// UI 模块之间有故意保留的循环依赖：这个文件顶层只放声明，从兄弟 ui 模块导入的函数只在函数体里调用。

import { h } from '../../dom.js';
import { state, persist } from '../../state.js';
import { listCards } from '../../archive.js';   // 循环依赖：只在函数体里调用
import { icon } from '../icons.js';
import { avatarImage, phoneMem, getImage } from '../phone-store.js';

// ───────────────────────────── 时间 ─────────────────────────────

const pad = n => String(n).padStart(2, '0');
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const yesterdayOf = d => new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1);

/** 气泡右下角的小字：几点几分（24 小时制） */
export const clockText = at => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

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
    if (src) return h('img', { class: `ph-chat-av ${cls}`, src, alt: '', draggable: false });
    const ph = h('span', { class: `ph-chat-av ph-chat-av-none ${cls}`, 'aria-hidden': 'true' });
    if (me) ph.append(icon('chat-person'));
    else ph.textContent = Array.from(String(name || '?').trim())[0] ?? '?';
    return ph;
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
        cardsCache = new Map(list.map(c => [c.id, { name: c.name, avatar: c.avatar || '' }]));
    }
    const map = new Map(cardsCache);
    if (persist.cardId && map.has(persist.cardId) && state.card) map.set(persist.cardId, { name: state.card.name ?? map.get(persist.cardId).name, avatar: state.avatar || '' });
    return map;
}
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

// ───────────────────────────── 弹框 ─────────────────────────────

/** 建一个页内弹框的外壳。返回 {overlay, close}；close(值) 摘掉弹框并把值交给 resolve */
function dialogShell(fk, title, resolve, cancelValue) {
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(cancelValue); } };
    let done = false;
    const close = v => { if (done) return; done = true; document.removeEventListener('keydown', onKey, true); overlay.remove(); resolve(v); };
    const panel = h('div', { class: 'bk-panel imp-panel ph-chat-dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { class: 'bk-head' }, h('b', null, title)));
    const overlay = h('div', { class: 'bk-overlay imp-overlay', 'data-fk': fk, onmousedown: e => { if (e.target === overlay) close(cancelValue); } }, panel);
    document.addEventListener('keydown', onKey, true);
    return { overlay, panel, close };
}

/**
 * 确认一次（删除类操作用）。初始焦点在「取消」：手滑按回车什么都不会发生。
 * @param {{title: string, text?: string, ok?: string, danger?: boolean}} o
 * @returns {Promise<boolean>}
 */
export function askConfirm({ title, text = '', ok = '确定', danger = true }) {
    return new Promise(resolve => {
        const { overlay, panel, close } = dialogShell('pc-confirm', title, resolve, false);
        const cancel = h('button', { type: 'button', 'data-fk': 'pc-cancel', onclick: () => close(false) }, '取消');
        const yes = h('button', { type: 'button', class: danger ? 'danger' : 'primary', 'data-fk': 'pc-ok', onclick: () => close(true) }, ok);
        panel.append(h('div', { class: 'bk-body imp-body' }, text ? h('p', null, text) : null), h('div', { class: 'bk-foot' }, cancel, yes));
        document.body.append(overlay);
        cancel.focus();
    });
}

/**
 * 让用户写一段字（编辑气泡、写收藏的备注、改「我的介绍」）。
 * @param {{title: string, value?: string, hint?: string, ok?: string, placeholder?: string, rows?: number, maxLength?: number}} o
 * @returns {Promise<string|null>}  null = 取消
 */
export function askText({ title, value = '', hint = '', ok = '保存', placeholder = '', rows = 4, maxLength }) {
    return new Promise(resolve => {
        const { overlay, panel, close } = dialogShell('pc-text-dialog', title, resolve, null);
        const ta = h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': 'pc-text', rows, placeholder, ...(maxLength ? { maxLength } : {}) });
        ta.value = value;
        const cancel = h('button', { type: 'button', 'data-fk': 'pc-text-cancel', onclick: () => close(null) }, '取消');
        const yes = h('button', { type: 'button', class: 'primary', 'data-fk': 'pc-text-ok', onclick: () => close(ta.value) }, ok);
        panel.append(h('div', { class: 'bk-body imp-body' }, hint ? h('p', { class: 'dim' }, hint) : null, ta), h('div', { class: 'bk-foot' }, cancel, yes));
        document.body.append(overlay);
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
    });
}

/** 把一个弹框外壳交给别的模块用（「添加朋友」框要自己排内容） */
export const openDialog = (fk, title) => {
    let resolve;
    const p = new Promise(r => { resolve = r; });
    const shell = dialogShell(fk, title, v => resolve(v), null);
    return { ...shell, result: p };
};

// ───────────────────────────── 小菜单 ─────────────────────────────

let menuEl = null;
let menuCleanup = null;

export function closeMenu() {
    menuCleanup?.();
    menuCleanup = null;
    menuEl?.remove();
    menuEl = null;
}

/**
 * 在 (x, y) 附近弹一个小菜单（长按 / 右键气泡、标题栏的「+」「⋯」）。点外面 / Esc / 滚动 = 关。
 * @param {{x: number, y: number}} at   视口坐标
 * @param {{label: string, fk: string, onclick?: () => void, disabled?: boolean, why?: string, danger?: boolean}[]} items
 *   disabled 的项灰着、点不了；why 写在它下面一行（告诉用户为什么不能点）
 * @param {string} [label]   读屏用的名字
 */
export function popupMenu(at, items, label = '菜单') {
    closeMenu();
    const rows = items.map(it => {
        const b = h('button', {
            type: 'button', class: `ph-chat-menu-item${it.danger ? ' danger' : ''}`, 'data-fk': it.fk, role: 'menuitem', disabled: !!it.disabled,
            title: it.why || null,
            onclick: () => { closeMenu(); it.onclick?.(); },
        }, h('span', null, it.label), it.disabled && it.why ? h('small', { class: 'ph-chat-menu-why' }, it.why) : null);
        return b;
    });
    menuEl = h('div', { class: 'ph-chat-menu', role: 'menu', 'aria-label': label, 'data-fk': 'pc-menu' }, rows);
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
}

/** 菜单从某个按钮下面弹出来（标题栏的「+」「⋯」） */
export function menuBelow(btn, items, label) {
    const r = btn.getBoundingClientRect();
    popupMenu({ x: r.right - 180, y: r.bottom + 2 }, items, label);
}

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
        timer = setTimeout(() => { timer = null; fired = Date.now(); open(start); }, 500);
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

/** 复制文字（剪贴板接口不能用时退回老办法） */
export async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
}
