// Chat 应用底部第三栏「Me」（个人设置）：头像、网名、签名，下面一行一项进五个下一页：收藏、聊天背景、表情包库、聊天预设、接口（手机用的模型）。
//
// 【和外壳的接缝（2026-11-29 定的签名）】
//   Chat 应用的外壳（chat-app.js）负责底部三栏和标题栏；这一页只管自己那块内容和自己的下一页。
//   进 / 出下一页时用 nav.setHeader 告诉外壳标题栏该显示什么、返回键做什么（onBack 为 null = 在这一栏的首页）。
//
// 【结构】首页（.ph-me-home）和下一页（.ph-me-subs 里每页一个节点，第一次进才建）在同一个 .ph-me 里切换 hidden。
//   每个下一页是一个文件（me-favorites / me-background / me-stickers / me-preset / me-model.js），都返回 {el, render, sync}：
//   render = 进页时画一遍；sync = 手机数据变了、这页正开着时调（不能打断正在输入的框，各页自己处理）。
//
// 【网名】用户定的：这是「网名 / 昵称」，不是真名（真名写在各会话的好友验证消息里）。没填时显示淡色的占位字 nickname（不再借用 RP 人设的名字）。
//   只有双击能改（触屏上连点两下，onDoubleTap 自己判断间隔）；没有铅笔按钮，也没做长按（和系统的选字手势冲突）。
//   版面：第一行头像，第二行名字 + 签名，没有外框；下面是菜单，菜单后面一行「每次带上最近的气泡数」（默认聊天预设的 history）。
//
// 所有写操作先问 phoneWriteBlocked（只读标签页 / 停止保存后 / 正在恢复备份）：不能写时控件灰掉并写明原因（applyBlocked）；
// store 函数抛的 Error 一律 toast 它的 message。

import { h } from '../../dom.js';
import { onEndpointsChange } from '../../model-picker.js';
import { phoneMem, ensurePhoneLoaded, onPhoneChange, phoneProfile, setPhoneProfile, setPhoneAvatar, clearPhoneAvatar, avatarImage, phoneWriteBlocked, saveChatPreset } from '../phone-store.js';
import { fileToPhoneImage } from '../pick-image.js';
import { icon } from '../icons.js';
import { PROFILE_NAME_MAX, PROFILE_SIGNATURE_MAX, DEFAULT_PRESET_ID, PRESET_NUMBERS, resolvePreset } from '../../../phone-data.js';
import { menuBelow } from './chat-ui.js';
import { applyBlocked, attempt, blockNote, meIcon, sayError } from './me-common.js';
import { makeFavorites } from './me-favorites.js';
import { makeBackground } from './me-background.js';
import { makeStickers } from './me-stickers.js';
import { makePreset } from './me-preset.js';
import { makeModel } from './me-model.js';

/** 下一页清单：id → 标题栏文字、首页菜单里的字、造页面的函数（第一次进才造） */
const SUBS = {
    favorites: { title: '收藏', label: '收藏', make: nav => makeFavorites(nav) },
    background: { title: '聊天背景', label: '设置聊天背景', make: () => makeBackground() },
    stickers: { title: '表情包库', label: '表情包库', make: () => makeStickers() },
    preset: { title: '聊天预设', label: '聊天预设', make: () => makePreset() },
    model: { title: '接口', label: '接口', make: () => makeModel() },
};

let nav = null;
let root = null;
let home = null;        // 首页容器
let homeBody = null;    // 首页里会重画的那一块
let subHost = null;     // 下一页们的容器
const built = {};       // id → {el, render, sync}
let current = null;     // 现在在哪个下一页；null = 首页
let editing = null;     // 正在就地改 'name' / 'signature'：这时别重画首页（会把输入框弄没）
let homeSeq = 0;
let offPhone = null;        // onPhoneChange 的取消订阅函数
let endpointsHooked = false; // onEndpointsChange 没有取消订阅，只挂一次

/**
 * 建「Me」这一栏的节点（只建一次，外壳把它放进自己的内容区）。
 * @param {{
 *   openSession: (sessionId: string, bubbleIndex?: number) => void,   // 跳到某个好友的聊天画面；带下标时把那个气泡滚到中间、闪一下（「收藏」页用）
 *   setHeader: (header: {title: string, onBack: (() => void) | null}) => void,   // onBack 为 null = 在这一栏的首页（外壳用自己的返回）
 * }} nav_
 * @returns {HTMLElement}
 */
export function buildMePage(nav_) {
    nav = nav_;
    // 外壳只会调一次；万一再调（测试里重新挂载），旧的下一页和旧的订阅都丢掉，免得指着已经不在页面上的节点
    for (const k of Object.keys(built)) delete built[k];
    current = null; editing = null;
    offPhone?.();
    homeBody = h('div', { class: 'ph-me-homebody' });
    home = h('div', { class: 'ph-me-home' }, blockNote(), homeBody);
    subHost = h('div', { class: 'ph-me-subs' });
    root = h('div', { class: 'ph-me' }, home, subHost);
    // 手机数据变了（我们自己的写、聊天画面里收藏了一条、恢复备份……）：这一栏开着就跟着更新
    offPhone = onPhoneChange(() => refresh());
    // 接口列表读回来 / 变了：「接口」页要从「读取中」换成选择器
    if (!endpointsHooked) { endpointsHooked = true; onEndpointsChange(() => { if (current === 'model') built.model?.sync(); }); }
    return root;
}

/** 外壳每次切到「Me」这一栏时调：重画（回到这一栏的首页） */
export function renderMePage() {
    if (!root) return;
    goHome();
}

/**
 * 直接进「Me」的某个下一页（外壳先切到这一栏、再调它）。聊天画面里表情面板的「管理」用 'stickers'。
 * @param {'favorites'|'background'|'stickers'|'preset'|'model'} id
 */
export function openMeSub(id) {
    if (!root || !SUBS[id]) return;
    showSub(id);
}

// ───────────────────────────── 路由 ─────────────────────────────

function goHome() {
    current = null;
    editing = null;
    for (const b of Object.values(built)) b.el.hidden = true;
    home.hidden = false;
    nav.setHeader({ title: 'Me', onBack: null });
    paintHome();
}

function showSub(id) {
    editing = null;
    const def = SUBS[id];
    if (!built[id]) {
        built[id] = def.make({ openSession: (sid, i) => nav.openSession(sid, i) });
        built[id].el.hidden = true;
        subHost.append(built[id].el);
    }
    current = id;
    home.hidden = true;
    for (const [k, b] of Object.entries(built)) b.el.hidden = k !== id;
    nav.setHeader({ title: def.title, onBack: goHome });
    // 数据读进来之后才画：各页都直接读内存里的 phoneMem
    ensurePhoneLoaded().then(() => { if (current === id) built[id].render(); }).catch(sayError);
}

/** 手机数据 / 接口列表变了：只在这一栏看得见的时候更新 */
function refresh() {
    if (!root || !root.offsetParent) return;
    if (current) built[current]?.sync();
    else if (!editing) paintHome();
    else applyBlocked(root);
}

// ───────────────────────────── 首页 ─────────────────────────────

/** 画首页（头像、网名、签名、菜单）。数据没读进来先读，读完再画，免得闪一下「还没起网名」 */
function paintHome() {
    const my = ++homeSeq;
    ensurePhoneLoaded().then(() => { if (my === homeSeq && current === null && !editing) drawHome(); }).catch(sayError);
}

function drawHome() {
    const p = phoneProfile();

    // 头像：没有头像时点一下直接选图；有头像时点一下出「换头像 / 移除头像」小菜单（移除不单占一行，免得破坏「第一行头像、第二行名字 + 签名」的排法）。图是异步读的，先放默认头像
    const avatarInput = h('input', { type: 'file', accept: 'image/*', hidden: true, 'data-w': '', 'data-fk': 'me-avatar-input' });
    const avatarBox = h('span', { class: 'ph-me-avatar-img' }, meIcon('person'));
    const hasAvatar = !!p.avatar;
    const avatarBtn = h('button', { class: 'ph-me-avatar', type: 'button', 'data-w': '', 'data-fk': 'me-avatar', title: hasAvatar ? '换头像 / 移除头像' : '点一下换头像', 'aria-label': hasAvatar ? '头像：换头像或移除' : '换头像',
        onclick: () => {
            if (!hasAvatar) return avatarInput.click();
            menuBelow(avatarBtn, [
                { label: '换头像', fk: 'me-avatar-change', onclick: () => avatarInput.click() },
                { label: '移除头像', fk: 'me-avatar-remove', danger: true, onclick: () => attempt(() => clearPhoneAvatar()) },
            ], '头像');
        } },
        avatarBox, h('span', { class: 'ph-me-avatar-cam' }, '换'));
    avatarInput.addEventListener('change', async () => {
        const file = avatarInput.files?.[0];
        avatarInput.value = '';
        if (!file) return;
        await attempt(async () => {
            const img = await fileToPhoneImage(file, 'avatar');
            await setPhoneAvatar({ dataUrl: img.dataUrl, w: img.w, h: img.h });
        });
    });
    if (hasAvatar) {
        avatarImage().then(img => { if (img && avatarBox.isConnected) avatarBox.replaceChildren(h('img', { src: img.dataUrl, alt: '' })); }).catch(() => {});
    }

    // 网名和签名：显示一行字，双击（触屏上连点两下）变成输入框。没起网名时显示淡色的占位字 nickname（不再借用 RP 人设的名字）
    const nameEl = h('span', { class: 'ph-me-name' + (p.name ? '' : ' empty'), 'data-fk': 'me-name', title: '双击改网名' }, p.name || 'nickname');
    const sigEl = h('span', { class: 'ph-me-sig' + (p.signature ? '' : ' empty'), 'data-fk': 'me-signature', title: '双击改个性签名' }, p.signature || '双击写个性签名');
    onDoubleTap(nameEl, () => beginEdit('name', nameEl, p));
    onDoubleTap(sigEl, () => beginEdit('signature', sigEl, p));

    const card = h('div', { class: 'ph-me-card' },
        h('div', { class: 'ph-me-avatarcol' }, avatarBtn, avatarInput),
        h('div', { class: 'ph-me-who' }, nameEl, sigEl));

    // 菜单：样子照 Settings 的菜单一行一项，但类名不能用 .ph-menu-row：phone.js 会遍历手机里所有 .ph-menu-row 去找红点（.ph-dot），撞名会报错
    const menu = h('nav', { class: 'ph-me-menu', 'aria-label': '个人设置' },
        Object.entries(SUBS).map(([id, def]) => h('button', { class: 'ph-me-row', type: 'button', 'data-sub': id, onclick: () => showSub(id) },
            h('span', { class: 'ph-me-rowname' }, def.label), icon('chevron'))));

    homeBody.replaceChildren(card, menu, historyRow());
    applyBlocked(root);
}

/**
 * 「每次带上最近的气泡数」：读写默认聊天预设的 history（和「聊天预设」页原来那个输入框是同一个值，那边已去掉，免得两处改同一个）。
 * 范围和夹取交给数据层的规范化（saveChatPreset）：存完下面会按存下来的值重画。
 * 输入期间 editing 记着 'history'，别处的数据变化不重画首页（会把正在敲的框弄没）。
 */
function historyRow() {
    const r = PRESET_NUMBERS.history;
    const input = h('input', { type: 'number', class: 'ph-me-input ph-me-histnum', min: r.min, max: r.max, step: 1, 'data-w': '', 'data-fk': 'me-history',
        value: String(resolvePreset(phoneMem.record, DEFAULT_PRESET_ID).preset.history), 'aria-label': '每次带上最近的气泡数' });
    input.addEventListener('focus', () => { editing = 'history'; });
    input.addEventListener('change', () => {
        const v = input.value.trim();
        if (v === '' || !Number.isFinite(Number(v))) return;   // 清空 = 不改，blur 后重画会填回原值
        attempt(() => saveChatPreset({ id: DEFAULT_PRESET_ID, history: Number(v) }));
    });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
    input.addEventListener('blur', () => { if (editing === 'history') { editing = null; if (current === null) paintHome(); } });
    return h('div', { class: 'ph-me-hist' },
        h('label', { class: 'ph-me-histline' }, h('span', { class: 'ph-me-rowname' }, '每次带上最近的气泡数：'), input),
        h('p', { class: 'ph-me-hint' }, '发给对方的最近聊天条数，越多越费额度；不会删除聊天记录。'));
}

/**
 * 双击（触屏上连点两下）。为什么不只听 dblclick：iPhone 的 Safari 上双击常被当成缩放、不一定派发 dblclick，
 * 所以自己用两次抬起的间隔判断；原生 dblclick 也留着（电脑上、以及手机浏览器真的派发时），beginEdit 自己防重入。
 * CSS 里这两个元素有 touch-action: manipulation，免得双击变成缩放。
 */
function onDoubleTap(target, fn) {
    let last = 0;
    target.addEventListener('pointerup', e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        const now = Date.now();
        if (now - last < 350) { last = 0; fn(); } else last = now;
    });
    target.addEventListener('dblclick', () => fn());
}

/**
 * 就地改网名 / 签名：把那行字换成输入框。回车 / 失焦保存（空 = 去掉），Esc 取消。
 * 保存前不做任何清洗（压成一行、字数上限是数据层 setPhoneProfile 的事）；没改内容就不写。
 */
function beginEdit(kind, target, profile) {
    if (editing) return;
    const why = phoneWriteBlocked();
    if (why) return sayError(new Error(why));
    editing = kind;
    const isName = kind === 'name';
    const before = profile[kind] ?? '';
    const input = h('input', {
        type: 'text', class: 'ph-me-input ph-me-edit', value: before, 'data-fk': isName ? 'me-name-input' : 'me-signature-input',
        maxLength: isName ? PROFILE_NAME_MAX : PROFILE_SIGNATURE_MAX, 'aria-label': isName ? '网名' : '个性签名',
        placeholder: isName ? `网名（${PROFILE_NAME_MAX} 字以内）` : `个性签名（${PROFILE_SIGNATURE_MAX} 字以内）`,
    });
    let done = false;
    const finish = async save => {
        if (done) return;
        done = true;
        if (save && input.value.trim() !== before) await attempt(() => setPhoneProfile({ [kind]: input.value }));
        editing = null;
        if (current === null) paintHome();
    };
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }   // stopPropagation：不让手机壳把 Esc 当成「收起手机」
    });
    input.addEventListener('blur', () => finish(true));
    target.replaceWith(input);
    input.focus();
    input.select();
}
