// 手机壳（第一版：只有外观和导航，没有任何应用的功能，不存任何数据）。
//
// 结构（从外到内，全由本模块在启动时建好，挂在 <body> 末尾）：
//
//   #phone                        整个手机。**一直在 DOM 里**：收起只是 data-open="0"（CSS display:none），从不移除、不重建
//     .ph-frame                   机身（电脑上有圆角边框，窄屏上去掉边框铺满全屏）
//       .ph-screen
//         .ph-wall                壁纸（CSS 画的，颜色全取自主题变量，第一版不能换）
//         .ph-statusbar           假状态栏（statusbar.js）；电脑上也是拖动手机的把手
//         .ph-views               可切换的子视图，同一时间只有一个没有 hidden：
//           lock / home / settings / chat / music / reading（应用画面见 apps.js）
//         .ph-persist             ★ 常驻层（见下）
//
// ★ 给音乐留的约定：.ph-persist 是"不随应用切换、也不随手机收起而销毁"的一层。以后的音乐播放器（<audio> 和它的控制逻辑）
//   要挂在这里，不能长在某个应用的画面里：开着音乐去 Chat / Reading、甚至收起手机回到 RP，音乐都不能断。
//   做得到的原因有两条：① #phone 本身从不销毁；② 收起用的是 display:none，不是 remove——<audio> 在 display:none 的祖先里照常播放。
//   所以以后加东西进常驻层只管 append，别给 #phone 或 .ph-persist 加任何"收起时清空 / 重建"的逻辑。
//
// 导航（view 是当前显示哪一个子视图）：
//   打开页面时手机自动打开、停在锁屏（openPhoneAtBoot，2026-11-29；测试开关见那个函数上面）。
//   从桌面点应用 = 回到那个应用的首页（openFromHome）；带目标的跳转不受影响。
//   顶栏的手机图标 = togglePhone()：收起时 → 打开（没解过锁看锁屏，解过锁回到收起前的画面）；开着且在某个应用里 → 回桌面；开着且在桌面 / 锁屏 → 收起。
//   没有底部 home 条（2026-12-03 去掉：手机上太容易误触）：回桌面靠各应用标题栏的返回按钮、后退键、顶栏图标；窄屏上（手机铺满全屏）进 RP 聊天页只走 Meetup 里点存档（用户要的「RP 从 Meetup 进」）。
//   锁屏、桌面都是后退键的根：停在锁屏 / 桌面按后退 = 离开页面。
//   Esc = 收起（不抢输入框和别的弹框的 Esc）。
//   Meetup 现在是个应用（原来「存档」页整页搬进来）：点了进它的页；在里面选卡 / 存档才收起手机进 RP（规则见 tab-archive.js enterRp）。
//   Clippings 是原来的「摘抄」页，同样整页搬进来；单击跳转后收起手机（tab-excerpts.js jump）。
//
// 锁屏：按一下假指纹解锁（点一下就行，不用按住——按住半秒在鼠标上不顺手，也不便于键盘 / 读屏用户）；有一段描圈 + 上滑的动效，
//   prefers-reduced-motion 时直接切换。"解过锁"只记在这个模块的变量里，刷新页面就没了（回到锁屏）；不写 localStorage / IndexedDB。
//
// 桌面（2026-12-02）：图标可以长按拖到任意格子（列数 / 行数按屏幕算，至少 4 × 5，可以空格），位置按列数分别记在这台设备的 localStorage；
//   bubble gum 下相邻图标共用全息面板、mi vida 下相邻图标连成"连包"。全在 desk.js（纯逻辑 src/phone-desk.js），这里只调 initDesk。
//
// 拖动（只在宽屏，> 900px）：抓状态栏拖，位置限制在视口里；位置只在内存里，刷新回到默认（右上角、顶栏下面）。窄屏没有拖动。
//
// Settings（两级菜单；原来右侧面板的「杂项」页拆成了几个下一页，见 apps.js 的 SETTINGS_PAGES 和 index.html 的 #tab-misc）：
//   · settingsPage 是当前在哪一页：null = 菜单页，否则是页的 id（'rp'、'data'……）。菜单点一项 → setSettingsPage(id)；标题栏返回在下一页里回菜单，在菜单页回桌面。
//   · 顶栏图标在下一页里点：直接回桌面；离开 Settings 时 settingsPage 清回 null，所以下次进来永远是菜单页（简单可预期）。
//   · 进入某一页时通过 onSettingsPage 通知 app.js 重画那一页的内容（renderMiscTab(页)），所以菜单 → 下一页 → 返回 → 再进，看到的都是最新的；
//   · Settings 开着时状态变了（切存档、恢复备份……）由 shell.js 的 renderInspector 用 isSettingsShown() 判断要不要重画（只画当前那一页，菜单页没有动态内容），不可见时不白画；
//   · openSettings(选择器?)：给「点顶栏的"手动"徽标」这类跳转用——手机收着就打开，没解过锁直接当作解锁（不为一个跳转再点一次指纹），
//     进 Settings、自动进到包含那个元素的下一页并滚到它；不带选择器就停在菜单页。
//   · 红点：setSettingsBadge(菜单项 id, 是否有)。某一项有红点时，那一项、桌面上的 Settings 图标、顶栏的手机图标三处各显示一个小红点
//     （没有任何一项有红点时全部消失）。第一版没有接任何真实条件，以后哪里发现"有事要用户处理"就调它。
//
// Chat（2026-11-29）：整个画面由 chat/chat-app.js 建（apps.js 转交）。这里只管两件和壳有关的事：
//   · 未读角标：启动时 ensurePhoneLoaded（只读），之后跟着 onPhoneChange 重算 unreadTotal；桌面 Chat 图标上画数字（.ph-count），
//     顶栏手机图标和 Settings 的「有事要处理」共用一个红点，title 里两种都写；
//   · openPhoneApp(id) / onPhoneShown(fn)：给 chat-app.js 的 openChatSession（通知、收藏页跳进来）和「每次进 Chat 重画」用。
//
// 后退键（2026-12-01，nav-history.js；规则见 types.js「后退键（层栈）」）：手机这一组层由状态算出来（navLayers），从下到上：
//   手机「开着」本身不算一层：锁屏、桌面都是根，停在那里按后退 = 浏览器默认（离开页面）（2026-12-02 用户定的；启动锁屏也就自然不算层）。
//   'app:<应用>'（不在锁屏 / 桌面时；后退 = 回桌面，和标题栏的返回一样）
//   → Settings 的下一页 'settings:<页>'（后退 = 回菜单）→ 各应用自己登记的下一级（onAppLayers，id 前面加应用名）
//   → 当前应用里开着的看大图层（.ph-photo-view，后退 = 点它一下 = 关）。
//   导航状态一变就调 phoneNavChanged() 重算（showView / setSettingsPage / 开合手机在这里调；各应用在自己画标题栏的地方调）。
//   带目标的跳转（openSettings(选择器)、通知进会话）一次换好几层，也只是重算：之后后退照样一层层退。
//   另有一层 'rp'（2026-12-02）：在 Meetup 里选了存档（closePhoneToHome）之后，RP 聊天页上后退 = 回到 Meetup；
//   它下面垫着一层占位的 'app:meetup'（2026-12-03，手机收着也算，rpHold），回 Meetup 时不用在 popstate 里补压历史；
//   手机以别的方式重新打开时两层一起作废（见 closePhoneToHome / openPhoneImpl）。
//
// 层级：z-index 19，高于窄屏抽屉（16），低于拖放提示（20）、页内弹框（25，含恢复备份的遮罩和各种确认框）、提示条（30）。
//
// 本模块导入 drawer.js（只用它的 closeDrawer，在函数体里调用），drawer.js 不导入本模块，不涉及循环依赖。

import { h } from '../dom.js';
import { closeDrawer } from '../drawer.js';
import { icon } from './icons.js';
import { createStatusBar } from './statusbar.js';
import { APPS, SETTINGS_PAGES, buildAppView } from './apps.js';
import { initWallpaper } from './wallpaper.js';
import { onPhoneChange, unreadTotal, ensurePhoneLoaded } from './phone-store.js';
import { initPlayer } from './music/player.js';       // Music 的 <audio> 放进常驻层（initPhone 里）
import { createNowBar } from './music/now-bar.js';    // 桌面 / 锁屏上的「正在播放」小条
import { defineLayerGroup, pushLayer } from '../nav-history.js';  // 后退键（见文件头）
import { readOnlyText, persist } from '../state.js';   // 只读标记（addReadOnlyMark）；state.js 不导入本模块，只在函数体里调用
import { takeOverButton, canTakeOver } from '../writer-takeover.js';   // 只读说明里的「在这里用」（它只导入 dom.js）
import { initDesk, addDeskApp } from './desk.js';        // 桌面图标自由摆放 + 连片装饰（desk.js 不导入本模块）
import { takeReloadLanding } from '../page-guard.js';   // 「应用全局美化」撤不干净后的自动刷新：这次启动不停在锁屏（page-guard.js 末尾；只在函数体里调用）

const NARROW = '(max-width: 900px)';   // 必须和 style.css / drawer.js 里抽屉的断点一致
const REDUCED = '(prefers-reduced-motion: reduce)';

let root = null;
let open = false;
let unlocked = false;
let view = 'lock';
let unlocking = false;
let pos = null;                        // 电脑上的位置 {left, top}（px），只在内存里
let toggleBtn = null;
let settingsPage = null;               // Settings 当前在哪一页：null = 菜单页
const badgePages = new Set();          // 有红点的菜单项 id
const appBadges = new Set();           // 自己报了「有新东西」的应用 id（setAppBadge；桌面图标上的红点）
let unread = 0;                        // Chat 里的未读总数（phone-store.js unreadTotal；桌面 Chat 图标上的数字、顶栏图标的红点）
let refreshNav = null;                 // nav-history.js 给的 refresh（initPhone 里登记）
const appLayers = new Map();           // 应用 id → 它自己的下一级层（onAppLayers）
let vaultHold = false;                 // 保险箱锁屏（holdVaultLock）：手机钉在锁屏上，打开别的 / 收起 / 跳转都不生效；点锁屏 = 告诉 vault-boot（弹密码页）
let vaultTap = null;                   // holdVaultLock 的 onTap

/**
 * 登记某个应用内部的下一级层（后退键用）：fn 返回 [{id, close}]，从下到上；close 应当就是那一级现有「返回」按钮的处理函数。
 * 应用自己的导航状态变了要调 phoneNavChanged()。同一个 id 只留最后一次登记的。
 */
export function onAppLayers(id, fn) { appLayers.set(id, fn); }

const appBacks = new Map();            // 应用 id → 标题栏返回键的自定义处理（onAppBack）
/**
 * 登记某个应用标题栏返回键的自定义处理：fn() 返回 true = 应用自己处理了（比如退一级），返回 false = 照常回桌面。
 * 没登记的应用不受影响。返回键的 title / aria-label 由应用自己跟着改（Settings 的做法见 setSettingsPage）。
 */
export function onAppBack(id, fn) { appBacks.set(id, fn); }

/** 手机这一组层现在应当是什么（见文件头「后退键」） */
function navLayers() {
    const out = [];   // 手机开着本身不算层：锁屏 / 桌面是根
    // 从 Meetup 进了 RP（rpHold，见 closePhoneToHome）：手机收着 / 回了桌面也留一层「占位」的 app:meetup 垫在 'rp' 下面，
    // 后退回 Meetup 时这一层原样还在（id 相同，refresh 视为没变），不用在 popstate 里补压历史
    if (!open || view === 'lock' || view === 'home') {
        if (rpHold) out.push({ id: 'app:' + rpFrom, close: () => { rpHold = false; } });
        return out;
    }
    out.push({ id: 'app:' + view, close: () => showView('home') });
    if (view === 'settings' && settingsPage !== null) out.push({ id: 'settings:' + settingsPage, close: () => setSettingsPage(null) });
    for (const l of appLayers.get(view)?.() ?? []) out.push({ id: view + ':' + l.id, close: l.close });
    // 看大图（Chat 会话里、朋友圈里各有一个 .ph-photo-view）：开着就再算一层，后退 = 点它一下（它自己的 onclick 就是关）
    const photo = [...root.querySelectorAll(`.ph-view[data-view="${view}"] .ph-photo-view`)].find(v => !v.closest('[hidden]'));
    if (photo) out.push({ id: view + ':photo', close: () => photo.click() });
    return out;
}

/** 手机的导航状态变了：重算手机这一组层（便宜，可以多调；手机还没建好时什么都不做） */
export function phoneNavChanged() { if (root && refreshNav) refreshNav(); }

/** 当前是不是窄屏（手机上铺满全屏的形态） */
const isNarrow = () => matchMedia(NARROW).matches;

export const isPhoneOpen = () => open;
export const phoneView = () => view;
/** Settings 现在正显示在屏幕上（手机开着且在 Settings 视图）：shell.js 靠它决定要不要重画那一页 */
export const isSettingsShown = () => open && view === 'settings';
/** Meetup（存档树）/ Clippings（摘抄）现在正显示在屏幕上：shell.js、tab-archive.js、tab-excerpts.js 靠它们决定要不要重画，不可见时不白画 */
export const isMeetupShown = () => open && view === 'meetup';
export const isClippingsShown = () => open && view === 'clippings';

/** Settings 当前在哪一页（null = 菜单页）：shell.js 用它只重画开着的那一页 */
export const currentSettingsPage = () => settingsPage;

let viewListener = null;
/** 登记「切到某个视图」的回调（phone.js 不导入 tab-misc，免得绕圈） */
export function onPhoneView(fn) { viewListener = fn; }

const shownListeners = new Set();
/**
 * 登记「切到了某个视图」的回调（可以登记好几个；onPhoneView 只有一个位置，被 app.js 占着）。
 * Chat 应用用它：每次进到 Chat 时重读卡名、重画当前那一栏、开着的会话标已读。回调收到视图 id。
 */
export function onPhoneShown(fn) { shownListeners.add(fn); }

let pageListener = null;
/**
 * 登记「Settings 进入某一页」的回调（app.js 用它去重画那一页的动态内容；phone.js 不导入 tab-misc，免得绕圈）。
 * 回调收到页的 id；'all' 是个特例：要找某个选择器、但内容还没画出来时，让调用方把所有页都画一遍
 */
export function onSettingsPage(fn) { pageListener = fn; }

function showView(next) {
    if (next !== 'settings' && settingsPage !== null) setSettingsPage(null);   // 离开 Settings：下次进来是菜单页
    view = next;
    root.dataset.view = next;
    for (const v of root.querySelectorAll('.ph-view')) v.hidden = v.dataset.view !== next;
    syncChrome();
    viewListener?.(next);
    for (const fn of shownListeners) { try { fn(next); } catch (e) { console.error(e); } }
    phoneNavChanged();
}

/**
 * Settings 切到某一页（null = 菜单页）：显示那一页、藏其它页和菜单、改标题和返回按钮的说明、滚回顶部、通知 app.js 重画那一页。
 * 只改显示，不碰各页里面的节点（它们由 tab-misc.js 画、index.html 写）。
 */
function setSettingsPage(id) {
    settingsPage = id;
    const sv = root.querySelector('.ph-view[data-view="settings"]');
    sv.dataset.page = id ?? 'menu';
    const misc = sv.querySelector('#tab-misc');
    sv.querySelector('.ph-menu').hidden = id !== null;
    if (misc) {
        misc.hidden = id === null;
        for (const p of misc.querySelectorAll(':scope > .ph-set-page')) p.hidden = p.dataset.page !== id;
    }
    const name = id ? SETTINGS_PAGES.find(p => p.id === id)?.name : null;
    sv.querySelector('.ph-app-title').textContent = name ?? 'Settings';
    const back = sv.querySelector('.ph-back');
    back.title = id ? '返回设置菜单' : '返回桌面';
    back.setAttribute('aria-label', back.title);
    sv.querySelector('.ph-app-body').scrollTop = 0;
    if (id) pageListener?.(id);
    phoneNavChanged();
}

/** Settings 标题栏的返回：在下一页里回菜单，在菜单页回桌面 */
function settingsBack() {
    if (settingsPage !== null) setSettingsPage(null);
    else showView('home');
}

// ── 红点 ──
/** 红点都画在一个个 .ph-dot 小圆点里（apps.js 的菜单行、桌面图标的底板、顶栏图标各有一个，默认 hidden），这里只管显示 / 隐藏 */
function syncBadges() {
    const any = badgePages.size > 0;
    for (const d of root.querySelectorAll('.ph-tile[data-app="settings"] .ph-dot')) d.hidden = !any;
    // 别的应用自己报上来的「有新东西」（setAppBadge；现在只有 Feedback：站长回了你 / 有新公告）：画在那个应用图标的红点上
    for (const d of root.querySelectorAll('.ph-tile:not([data-app="settings"]) .ph-dot')) d.hidden = !appBadges.has(d.closest('.ph-tile').dataset.app);
    // Chat 图标上的未读数（另一个元素 .ph-count，不是红点 .ph-dot：红点是 Settings「有事要处理」专用的）
    const chatTile = root.querySelector('.ph-tile[data-app="chat"]');
    const count = chatTile?.querySelector('.ph-count');
    if (count) {
        count.hidden = !unread;
        count.textContent = unread > 99 ? '99+' : String(unread);
        chatTile.setAttribute('aria-label', unread ? `Chat（${unread} 条未读）` : 'Chat');
    }
    // 顶栏的手机图标：两种来源（Settings 有事要处理、Chat 有未读）任一个有就亮同一个红点，提示文字在 syncChrome 里把两种都写清
    if (toggleBtn) {
        const d = toggleBtn.querySelector('.ph-dot');
        if (d) d.hidden = !any && !unread && !appBadges.size;
        toggleBtn.dataset.badge = any || unread || appBadges.size ? '1' : '0';
    }
    for (const row of root.querySelectorAll('.ph-menu-row')) {
        const on = badgePages.has(row.dataset.page);
        row.querySelector('.ph-dot').hidden = !on;
        const name = SETTINGS_PAGES.find(p => p.id === row.dataset.page)?.name ?? '';
        row.setAttribute('aria-label', on ? name + '（有需要处理的事）' : name);
    }
    syncChrome();
}

/**
 * 给 Settings 的某个菜单项挂上 / 去掉红点（表示"这一项下面有需要用户处理的事"）。
 * 三处联动：那一项的菜单行、桌面上的 Settings 图标、顶栏的手机图标；只要还有一项有红点，上面两层就还亮着。
 * @param {string} pageId SETTINGS_PAGES 里的 id；不认识的 id 忽略
 * @param {boolean} [on=true]
 */
export function setSettingsBadge(pageId, on = true) {
    if (!SETTINGS_PAGES.some(p => p.id === pageId)) return;
    if (on) badgePages.add(pageId); else badgePages.delete(pageId);
    if (root) syncBadges();
}

/**
 * 给某个应用（Settings 以外）的桌面图标挂上 / 去掉红点（"这个应用里有你还没看的新东西"），顶栏的手机图标跟着亮。
 * 应用自己判断什么时候算有、什么时候算看过了（Feedback：feedback-app.js）。不认识的 id 忽略。
 * @param {string} appId APPS 里的 id
 * @param {boolean} [on=true]
 */
export function setAppBadge(appId, on = true) {
    if (appId === 'settings' || !allApps().some(a => a.id === appId)) return;
    if (on === appBadges.has(appId)) return;
    if (on) appBadges.add(appId); else appBadges.delete(appId);
    if (root) syncBadges();
}

/** 显示 / 隐藏 Settings 的某个菜单项（给 SETTINGS_PAGES 里带 only 的项用；现在没有哪一项带 only，保留着以后用） */
export function setSettingsItemHidden(pageId, hidden) {
    const row = root?.querySelector(`.ph-menu-row[data-page="${pageId}"]`);
    if (row) row.hidden = !!hidden;
}

/**
 * 打开手机、进 Settings、（可选）进到包含某个元素的下一页并滚到它。手机收着就打开；没解过锁就直接解锁。
 * @param {string} [sectionSelector] Settings 里某个元素的 CSS 选择器，比如 '#misc-manual'；不带或找不到就停在菜单页
 */
export function openSettings(sectionSelector) {
    if (!root || vaultHold) return;
    unlocked = true;                      // 跳转是用户自己点的，不再让他为此多点一次指纹
    if (!open) openPhone();
    unlocking = false;                    // 正在播解锁动效时跳进来：动效的收尾发现已经不用做了（finish 里 wasOpen 为假）
    showView('settings');
    const body = root.querySelector('.ph-view[data-view="settings"] .ph-app-body');
    const misc = body?.querySelector('#tab-misc');
    // 先弄清目标在哪一页。动态内容（备份、变量……）平时只在进了那一页才画，所以找不到时让 app.js 把各页都画一遍再找；
    // 对应菜单项被藏起来的页当作没有这一页，停在菜单
    const pageOf = () => {
        const id = (sectionSelector && misc?.querySelector(sectionSelector))?.closest('.ph-set-page')?.dataset.page ?? null;
        return id && !root.querySelector(`.ph-menu-row[data-page="${id}"]`)?.hidden ? id : null;
    };
    let page = sectionSelector ? pageOf() : null;
    if (sectionSelector && !page) { pageListener?.('all'); page = pageOf(); }
    setSettingsPage(page);   // 进这一页会重画它：画完再找目标（上面找到的节点可能已被换掉）
    const target = page ? misc.querySelector(sectionSelector) : null;
    if (body && target) {
        // 手动算偏移而不是 scrollIntoView：后者可能连手机外面的页面一起滚
        body.scrollTop = target.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
    }
    // 不把焦点挪到返回按钮：程序设的焦点会让它画出一圈键盘焦点框，鼠标用户看着像出了问题（点击跳转时没有地方需要焦点）
}

/** 打开手机并进某个应用的视图（和 openSettings 一样：手机收着就打开，没解过锁直接当作解锁，不为一个跳转再点一次指纹） */
function openAppView(id) {
    if (!root || vaultHold) return;
    unlocked = true;
    if (!open) openPhone();
    unlocking = false;
    showView(id);
    const body = root.querySelector(`.ph-view[data-view="${id}"] .ph-app-body`);
    if (body) body.scrollTop = 0;
}
/** 打开手机并进某个应用（Chat 的 openChatSession：从通知 / 收藏页跳进某个会话时用） */
export const openPhoneApp = id => openAppView(id);
/** 顶栏的当前卡片名、聊天区空状态里的链接：打开手机直接进 Meetup（存档树） */
export const openMeetup = () => openAppView('meetup');
export const openClippings = () => openAppView('clippings');
/** 窄屏上手机是铺满全屏的：从手机里跳去右侧面板的某一页（抽屉）之前要先收起它，不然抽屉开在手机后面看不到。宽屏手机是浮着的，不用收 */
export function closePhoneIfNarrow() { if (isNarrow()) closePhone(); }

/** 顶栏图标的提示文字、aria 状态跟着当前情形走 */
function syncChrome() {
    root.dataset.open = open ? '1' : '0';
    const atTop = view === 'lock' || view === 'home';
    if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', String(open));
        const why = [unread ? `Chat 里有 ${unread} 条未读` : '', badgePages.size ? 'Settings 里有需要处理的事' : '',
            ...[...appBadges].map(id => `${allApps().find(a => a.id === id)?.name ?? id} 里有新消息`)].filter(Boolean).join('；');
        const t = (!open ? '打开手机' : (atTop ? '收起手机' : '回到手机桌面')) + (why ? `（${why}）` : '');
        toggleBtn.title = t;
        toggleBtn.setAttribute('aria-label', t);
    }
}

/** 把电脑上的位置夹进视口（窗口变小或手机尺寸变了都要夹一次） */
function clampPos() {
    if (!pos) return;
    const w = root.offsetWidth, hh = root.offsetHeight;
    pos.left = Math.max(0, Math.min(innerWidth - w, pos.left));
    pos.top = Math.max(0, Math.min(innerHeight - hh, pos.top));
    root.style.left = pos.left + 'px';
    root.style.top = pos.top + 'px';
}

function placeDefault() {
    const bar = document.querySelector('#top-bar')?.getBoundingClientRect().bottom ?? 0;
    pos = { left: innerWidth - root.offsetWidth - 24, top: bar + 12 };
    clampPos();
}

/**
 * 打开手机。没解过锁 = 锁屏；解过锁 = 回到收起前停的那个画面（2026-11-29 用户定的「只是收起手机再打开（没回桌面）时保持原位」：
 * 在应用里被收起——Esc、Clippings 里跳转——再打开还是那个应用、那个位置；收起前在桌面就是桌面。
 * 例外：Meetup 里选了存档走 closePhoneToHome，再打开是桌面）。
 */
export function openPhone() { openPhoneImpl(true); }

// focus=false 只给启动那一下用：页面刚加载、用户还没动过鼠标，这时 focus() 会让浏览器给指纹按钮画出 focus-visible 的选框
function openPhoneImpl(focus) {
    if (open) return;
    if (isNarrow()) closeDrawer();      // 窄屏：抽屉和手机都是铺满的，别叠着
    // 后退键：用户自己回到了手机里（点手机图标、通知、跳转……），「从 Meetup 进了 RP」那一层作废，历史跟着退掉；
    // 走 backToMeetup 打开时它已经出栈，这里是空操作
    // 垫在下面的占位层（rpHold）也一起作废：下面 showView 重算时它跟着退掉，历史对账一次退两条
    if (rpNav) { const n = rpNav; rpNav = null; rpHold = false; n.done(); }
    open = true;
    showView(unlocked ? (view === 'lock' ? 'home' : view) : 'lock');
    // 回到 Settings 的某一页：收着的时候状态可能变了（shell.js 只在看得见时重画），进来补画一次
    if (view === 'settings' && settingsPage) pageListener?.(settingsPage);
    if (!isNarrow()) { if (!pos) placeDefault(); else clampPos(); }   // display 切回来之后才量得到尺寸，所以在 showView 之后摆位置
    // 焦点移进手机（读屏 / 键盘用户）：锁屏落在指纹上，桌面落在第一个应用上
    if (focus) root.querySelector(view === 'lock' ? '.ph-finger' : '.ph-tile')?.focus({ preventScroll: true });
    phoneNavChanged();
}

export function closePhone() {
    if (!open || vaultHold) return;
    open = false;
    root.removeAttribute('data-boot');   // 启动那一下的「不播打开动画」只管第一次（openPhoneAtBoot）；收起后再打开照常有动画
    unlocking = false;
    syncChrome();
    phoneNavChanged();
    // 只有焦点还在手机里时才把它还给顶栏的图标，免得抢走用户已经点去别处的焦点
    if (root.contains(document.activeElement)) toggleBtn?.focus({ preventScroll: true });
}

/**
 * 「进入 RP」用的收起（Meetup 里点了存档、新对话、导入聊天记录切到新存档）：收起，并且让手机回到桌面——
 * 下次点手机图标看到的是桌面（没解过锁就是锁屏），不是刚才选存档的那一页（2026-11-30 用户定的：选完存档这件事就办完了）。
 * 别的收起（Esc、Clippings 跳转、搜索）仍然是 closePhone：再打开回到原位。
 */
export function closePhoneToHome() {
    if (vaultHold) return;
    // 真的是从手机里的 Meetup / Clippings 进的（拖文件导入等别的路径进 RP 不算）。
    // Clippings（2026-12-05 用户定的统一规则）：单击摘抄跳到聊天后，点手机图标 = 桌面（和 Meetup 选存档一样），后退 = 回 Clippings；
    // 层栈同下面那套，只是占位层是 'app:clippings'（rpFrom 记来源）
    const from = open && unlocked && (view === 'meetup' || view === 'clippings') && !rpNav ? view : null;
    const fromMeetup = !!from;
    rpFrom = from ?? 'meetup';
    // 后退键（2026-12-02 用户真机试过后定的；2026-12-03 改成「占位 + rp」两层）：从 Meetup 进了 RP——在聊天页按后退 = 回到 Meetup 的卡 / 存档列表。
    // 层栈变成 [app:meetup（占位：手机已收起，navLayers 在 rpHold 时照样给出这一层）, rp]。占位层就是用户在 Meetup 里时那一条历史，
    // rp 在用户点存档的这次点击里压上（有用户操作）。在 RP 页后退 → 退到占位那条，backToMeetup 打开手机进 Meetup，
    // 层数刚好对上，不在 popstate 里 pushState（以前是 rp 出栈后重开 Meetup 再补压一条：Chrome 会把没有用户操作就被压过的
    // 那条历史标成可跳过，用户在 Meetup 里再按后退就直接离开了网站）。再后退 = 回桌面，再后退 = 离开页面。
    // 连着进不同存档不会越堆越多（回到 Meetup 时 rp 已出栈，再进再压，最多两条）。叠在 RP 页上的抽屉、弹框在 rp 上面，后退先关它们。
    // 手机以别的方式重新打开（点手机图标……）时 rp 和占位一起作废（openPhoneImpl）。rpHold 要在 showView / closePhone 重算之前设好。
    if (fromMeetup) rpHold = true;
    if (unlocked && view !== 'lock' && view !== 'home') showView('home');
    closePhone();
    if (fromMeetup) rpNav = pushLayer(backToMeetup, { id: 'rp' });
}

let rpNav = null;    // 'rp' 这一层的句柄（见 closePhoneToHome）
let rpHold = false;  // rp 下面垫着占位的 app:<rpFrom>（navLayers）；rp 出栈回到来源、或 rp 作废时清掉
let rpFrom = 'meetup';   // 从哪个应用进的 RP：'meetup' | 'clippings'
/**
 * 'rp' 层的后退：打开手机回到来源应用（现成的带目标打开：没解锁也直接进，防御）。
 * Meetup：写卡页不停留（app.js 登记的 Meetup「回首页」只关写卡页，展开状态保留）；Clippings：展开状态本来就在内存里，回去还是那张卡 / 那个存档展开着
 */
function backToMeetup() {
    rpNav = null;
    const to = rpFrom;
    if (to === 'meetup') { try { homeResets.get('meetup')?.(); } catch (e) { console.error(e); } }
    // rpHold 留到打开之后再清：打开途中手机先停在桌面那一下，占位层也一直在，进到来源应用时 id 相同、层栈不动
    try { openAppView(to); } finally { rpHold = false; phoneNavChanged(); }
}

/** 顶栏的手机图标：见文件头「导航」 */
export function togglePhone() {
    if (vaultHold) return;
    if (!open) openPhone();
    else if (view === 'lock' || view === 'home') closePhone();
    else showView('home');
}

function unlock() {
    if (unlocking || view !== 'lock' || vaultHold) return;
    unlocking = true;
    const lock = root.querySelector('.ph-view[data-view="lock"]');
    const finish = () => {
        const wasOpen = open && unlocking;
        unlocking = false;
        lock.classList.remove('ph-scanning', 'ph-leaving');
        if (!wasOpen) return;               // 动效期间用户把手机收起了：不解锁，下次还是锁屏
        unlocked = true;
        showView('home');
        root.querySelector('.ph-tile')?.focus({ preventScroll: true });
    };
    if (matchMedia(REDUCED).matches) { finish(); return; }
    lock.classList.add('ph-scanning');                                   // 指纹描一圈（CSS 动画 .45s）
    setTimeout(() => {
        if (!unlocking) { lock.classList.remove('ph-scanning'); return; }
        lock.classList.add('ph-leaving');                                // 锁屏上滑淡出（.3s）
        setTimeout(finish, 300);
    }, 450);
}

// ── 从桌面点进应用：每次都从固定的首页开始（2026-11-29 用户定的）──
// Chat → Chats 栏的会话列表；Settings → 一级菜单；Meetup → 卡的列表（展开状态保留，但不停在写卡页）；Clippings → 列表顶。
// 只有「从桌面点图标」走这里；带目标的打开（顶部通知、收藏跳转、openChatSession、openSettings(选择器)、openMeetup）不走，仍去目标；
// 收起再打开（没回桌面）也不走（openPhone 回到原位）。
// 各应用自己的「回首页」由它自己登记（phone.js 不导入它们，免得绕圈）：chat-app.js 登记 'chat'，app.js 登记 'meetup'（写卡页在 card-writer.js）。
const homeResets = new Map();
/** 登记某个应用「从桌面点进来时回到首页」要做的事（同一个 id 只留最后一次登记的） */
export function onAppHome(id, fn) { homeResets.set(id, fn); }

function openFromHome(id) {
    if (vaultHold) return;
    try { homeResets.get(id)?.(); } catch (e) { console.error(e); }
    if (id === 'settings' && settingsPage !== null) setSettingsPage(null);
    showView(id);
    const body = root.querySelector(`.ph-view[data-view="${id}"] .ph-app-body`);
    if (body) body.scrollTop = 0;
}

// ── 打开页面先是手机锁屏（2026-11-29 用户定的）──
// 每次打开 / 刷新页面，手机自动打开并停在锁屏（只读标签页也一样）；解锁进桌面，RP 从 Meetup 点进去，聊天从 Chat 点进去。
// 【给测试留的开关】浏览器测试（browser-tests/harness.mjs 的 startEdge）在整个测试浏览器里放一个 cookie「smalltalk_test_phone_closed=1」，
//   有它时启动这一下不打开手机（四十多个旧脚本都假定启动时手机是收起的）。只影响启动这一下，别的行为一概不变；
//   真实用户的浏览器里没有这个 cookie（页面自己从不写它），不会误触发。要测「启动即锁屏」的脚本把它删掉再刷新。
const TEST_NO_BOOT_COOKIE = 'smalltalk_test_phone_closed=1';
const testNoBoot = () => { try { return document.cookie.split(/;\s*/).includes(TEST_NO_BOOT_COOKIE); } catch { return false; } };

/**
 * 撤启动遮盖（含欢迎页）。欢迎页开始写了（index.html 打了 data-boot-splash）→ 应用准备好了（= 这个函数被调）才让字写完：
 * 调 index.html 的 window.__juttuSplash.finish(done)，从字当前写到的位置接着写完（CSS 驱动，不跳变），写完后停 0.2 秒，
 * 打 data-boot-fade 淡出 .35 秒，最后才去掉 data-boot-cover；没开始写（字体没到 / 没有遮盖）→ 立刻撤。
 * 页面不可见时动画会停：等「写完」有定时器兜底（SPLASH_FINISH_CAP_MS），绝不卡着不撤遮盖。
 * 遮盖不拦点击（pointer-events:none），延后撤不影响操作；#boot-fail / #boot-slow 的 MutationObserver 看的是 data-boot-cover 最终被去掉。
 */
const SPLASH_HOLD_MS = 200, SPLASH_FADE_MS = 350, SPLASH_FINISH_CAP_MS = 1200;
let lifting = false;
function liftBootCover() {
    const d = document.documentElement;
    const clear = () => {
        d.removeAttribute('data-boot-cover'); d.removeAttribute('data-boot-splash'); d.removeAttribute('data-boot-fade'); d.removeAttribute('data-boot-finish');
        for (const p of ['--splash-from', '--splash-ty', '--splash-dur']) d.style.removeProperty(p);
    };
    if (!d.hasAttribute('data-boot-cover') || !d.hasAttribute('data-boot-splash')) { clear(); return; }
    if (lifting) return;
    lifting = true;
    let went = false;
    const afterWritten = () => {
        if (went) return;
        went = true;
        setTimeout(() => {
            d.setAttribute('data-boot-fade', '');
            setTimeout(() => { lifting = false; clear(); }, SPLASH_FADE_MS);
        }, SPLASH_HOLD_MS);
    };
    setTimeout(afterWritten, SPLASH_FINISH_CAP_MS);
    try { const hook = window.__juttuSplash; if (hook && typeof hook.finish === 'function') hook.finish(afterWritten); else afterWritten(); } catch { afterWritten(); }
}

/** app.js 启动画完页面后调一次：打开手机、停在锁屏（测试开关见上） */
export function openPhoneAtBoot() {
    const lift = liftBootCover;   // 启动遮盖（index.html / style.css）
    let opened = false;
    try {
        // 离开开着「应用全局美化」的卡后自动刷新的那次加载（page-guard.js takeReloadLanding）：用户刚才在 RP 里选好了存档，不停在锁屏、直接是那个存档。
        // 保险箱锁屏（vaultHold）照旧：那是安全要求，不绕；解锁后（保险箱把手机放到桌面）再收起手机，落到存档上
        if (!vaultHold && root && takeReloadLanding()) { if (open) closePhone(); return; }
        if (!root || (testNoBoot() && !vaultHold) || open) return;   // 保险箱锁屏不管测试开关：一定要停在锁屏上等密码
        // 启动这一下手机直接「在那里」：关掉 .ph-frame 的打开动画（ph-in 从 opacity 0 淡入，遮盖一撤那一两帧手机壳是透明的，RP 页就透出来了）；
        // 之后用户手动开合手机的动画照旧（遮盖撤掉后把标记去掉）
        root.setAttribute('data-boot', '');
        openPhoneImpl(false);   // 启动这一下不放焦点（见 openPhoneImpl）
        opened = true;
    } finally {
        if (!opened) { lift(); root?.removeAttribute('data-boot'); }   // 没打开手机的分支：遮盖马上撤
    }
    // 打开了：等手机壳真的画出来（两次 rAF = 至少一帧已经以不透明的状态上屏）再撤遮盖。
    // 页面不可见时 rAF 不跑，所以另有 500ms 的定时器兜底；index.html 里还有 8 秒的总兜底
    let done = false;
    const finish = () => { if (done) return; done = true; lift(); };   // data-boot 不能在这里去：去掉 = animation 从 none 变回 ph-in，动画会从头播一遍；留到收起手机时去（closePhone）
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, 500);
}

// ── 保险箱锁屏（2026-12-11 第 ② 阶段；ui/vault-boot.js 用；types.js「保险箱」）──
// 用户给 key 设了密码时，打开 / 刷新页面先停在这个锁屏上。2026-12-12 起锁屏看着和平时一模一样（时钟 + 指纹）：
// 点一下锁屏（指纹或空白处）→ 调 onTap，vault-boot.js 在锁屏上盖一层「密码页」，保险箱的密码框（在保险箱自己的 iframe 里）盖在密码页正中。
// 时钟下面还有一块占位：设密码 / 改密码 / 不再加密的表单、保险箱起不来之类的提示照旧摆在那里。
// 解锁或跳过之前手机钉在锁屏上——收起、点图标、跳转、Esc 都不生效（宽屏时页面其余部分被 html[data-vault-locked] 盖住，phone.css）。
// 明文模式下这几个函数从不被调用，锁屏和以前一模一样。

/**
 * 钉住锁屏、在时钟下面放一块占位并返回它（调用方把保险箱的界面盖上去）。手机没开就打开（不管测试开关）。
 * @param {() => void} [onTap]  锁屏被点了一下（指纹，或锁屏上不是按钮的地方）；在点击事件里同步调用
 * @returns {HTMLElement|null}
 */
export function holdVaultLock(onTap) {
    if (!root) return null;
    vaultHold = true;
    vaultTap = onTap ?? null;
    unlocked = false;
    root.setAttribute('data-vault-lock', '');
    if (!open) openPhoneAtBoot(); else showView('lock');
    const lock = root.querySelector('.ph-view[data-view="lock"]');
    let slot = lock.querySelector('.ph-vault-slot');
    if (!slot) {
        slot = h('div', { class: 'ph-vault-slot', 'data-fk': 'vault-slot' });
        lock.querySelector('.ph-lock-clock').after(slot);
    }
    return slot;
}

/** 保险箱封存了（解锁 / 跳过）：放开锁屏，进桌面（解锁成功 = 已经验过密码，不再让人点一次假指纹） */
export function releaseVaultLock() {
    if (!root || !vaultHold) return;
    vaultHold = false;
    vaultTap = null;
    root.removeAttribute('data-vault-lock');
    root.querySelector('.ph-vault-slot')?.remove();
    unlocked = true;
    if (open) showView('home');
    // 浏览器测试关掉了「启动开手机」（测试开关）：放开之后照那个开关收起，后面的脚本按「启动时手机收着」写
    if (testNoBoot()) closePhone();
}

/** 电脑上抓状态栏拖动 */
function bindDrag(handle) {
    let start = null;
    handle.addEventListener('pointerdown', e => {
        if (e.button !== 0 || isNarrow() || e.target.closest?.('button')) return;   // 状态栏上的按钮（只读标记）照常点，不当拖动
        start = { dx: e.clientX - root.offsetLeft, dy: e.clientY - root.offsetTop };
        handle.setPointerCapture(e.pointerId);
        root.classList.add('ph-dragging');
        e.preventDefault();
    });
    handle.addEventListener('pointermove', e => {
        if (!start) return;
        pos = { left: e.clientX - start.dx, top: e.clientY - start.dy };
        clampPos();
    });
    const end = () => { start = null; root.classList.remove('ph-dragging'); };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
}

/**
 * 只读标签页的常驻标记（2026-12-02）：状态栏时间右边一个小字「只读」，点一下在状态栏下面出一条说明（原因 + 怎么办，state.js readOnlyText），
 * 再点标记或点说明收起。只读是因为「在别处也开着 / 被别的页面顶走」时，说明里有「在这里用」按钮（writer-takeover.js）。
 * 启动时按当时的状态画一次；写入权被顶走时（archive.js 派发 'smalltalk:writer-lost'）重画一次——不刷新页面也会出现。
 * 只读不会在原页面里变回可写（锁空出来时整页刷新接手），所以只有「从可写变只读」这一个方向要跟。
 */
function addReadOnlyMark(status, screen) {
    const note = h('div', { class: 'ph-ro-note', role: 'status', hidden: true, 'data-fk': 'ph-ro-note' });
    const btn = h('button', { class: 'ph-ro', type: 'button', 'data-fk': 'ph-ro', 'aria-expanded': 'false', 'aria-label': '只读：点这里看原因', hidden: true }, '只读');
    // 窄屏没有状态栏（phone.css 把它藏了），另放一个角标在屏幕最顶上的细条里（CSS 只在窄屏显示它，并给每个页面让出这一条）
    const corner = h('button', { class: 'ph-ro ph-ro-corner', type: 'button', 'data-fk': 'ph-ro-corner', 'aria-label': '只读：点这里看原因', hidden: true }, '只读');
    const toggle = () => { note.hidden = !note.hidden; btn.setAttribute('aria-expanded', String(!note.hidden)); };
    btn.addEventListener('click', toggle);
    corner.addEventListener('click', toggle);
    note.addEventListener('click', e => { if (!e.target.closest('button')) toggle(); });
    const paint = () => {
        const why = readOnlyText();
        btn.hidden = !why;
        corner.hidden = !why;
        screen.toggleAttribute('data-ro', !!why);
        if (!why) { note.hidden = true; return; }
        btn.title = why;
        corner.title = why;
        note.replaceChildren(h('span', { 'data-fk': 'ph-ro-text' }, why),
            ...(persist.readOnlyByLock && canTakeOver() ? [' ', takeOverButton({ 'data-fk': 'ph-ro-takeover' })] : []));
    };
    status.querySelector('.ph-time')?.after(btn);
    screen.append(corner, note);
    paint();
    addEventListener('smalltalk:writer-lost', () => { paint(); note.hidden = false; btn.setAttribute('aria-expanded', 'true'); });   // 被顶走：说明直接展开一次，让人看见
}

function buildLock(extra) {
    const finger = h('button', { class: 'ph-finger', type: 'button', 'aria-label': '指纹解锁', title: '点一下解锁', onclick: unlock },
        h('span', { class: 'ph-finger-ring' }), icon('fingerprint'));
    extra.lockTime = h('div', { class: 'ph-lock-time' });
    extra.lockDate = h('div', { class: 'ph-lock-date' });
    // 保险箱锁屏：点指纹或锁屏空白处 = 弹密码页（vaultTap）。指纹自己的 unlock() 在 vaultHold 时什么都不做，点击冒泡到这里统一处理；
    // 别的按钮（正在放歌的那一条）、保险箱的提示 / 占位 / 密码页里点了不算
    const onLockClick = e => {
        if (!vaultHold || !vaultTap) return;
        if (e.target.closest?.('button:not(.ph-finger), a, input, audio, .ph-vault-note, .ph-vault-slot, .ph-vault-page')) return;
        try { vaultTap(); } catch (err) { console.error(err); }
    };
    return h('section', { class: 'ph-view ph-lock', 'data-view': 'lock', onclick: onLockClick },
        h('div', { class: 'ph-lock-clock' }, extra.lockTime, extra.lockDate),
        createNowBar({ where: 'lock' }),     // 正在放歌时才出现（music/now-bar.js）
        h('div', { class: 'ph-lock-foot' }, finger));   // 不写提示文字，只留指纹图标（aria-label 给读屏用）
}

/** 桌面上的一个图标 */
const buildTile = app => h('button', {
    class: 'ph-tile', type: 'button', 'data-app': app.id, 'aria-label': app.name,
    onclick: () => (app.kind === 'exit' ? closePhone() : openFromHome(app.id)),
}, h('span', { class: 'ph-tile-plate' }, icon(app.icon), h('span', { class: 'ph-dot', hidden: true, 'aria-hidden': 'true' }),   // 红点见 setSettingsBadge
    app.id === 'chat' ? h('span', { class: 'ph-count', hidden: true, 'aria-hidden': 'true' }) : null),   // Chat 的未读数，见 syncBadges
    h('span', { class: 'ph-tile-name' }, app.name));

function buildHome() {
    // 图标在格子里的位置、长按拖动、bubble gum / mi vida 的连片装饰都归 desk.js（initPhone 里 initDesk）；这里只按清单建出图标
    return h('section', { class: 'ph-view ph-home', 'data-view': 'home', hidden: true }, h('div', { class: 'ph-grid' }, APPS.map(buildTile)), createNowBar({ where: 'home' }));
}

/** 标题栏的返回：应用自己处理（onAppBack）或回桌面 */
const navFor = id => ({ back: () => { if (!appBacks.get(id)?.()) showView('home'); }, openPage: () => {} });

const extraApps = [];   // 启动之后才出现的应用（addApp）
const allApps = () => [...APPS, ...extraApps];
/**
 * 启动之后再加一个应用（2027-01-02，现在只有 Alter：满足条件才出现）：图标放进桌面的第一个空格（拖过的照存着的位置），画面挂进手机。
 * 为什么不写进 APPS：没出现时界面上不能有它的任何东西。
 * @param {{id: string, name: string, icon: string, kind: 'view'}} app
 * @param {(app: Object, nav: {back: () => void}) => HTMLElement} build   建它的画面（section.ph-view[data-view=id]，先 hidden）
 */
export function addApp(app, build) {
    if (!root || allApps().some(a => a.id === app.id)) return;
    extraApps.push(app);
    root.querySelector('.ph-views').append(build(app, navFor(app.id)));
    addDeskApp(app.id, buildTile(app));
    syncBadges();
}

export function initPhone() {
    if (root) return;
    toggleBtn = document.querySelector('#phone-toggle');
    const extra = {};
    const lock = buildLock(extra);
    const status = createStatusBar(extra);
    const appViews = APPS.filter(a => a.kind === 'view').map(a => buildAppView(a, a.id === 'settings'
        ? { back: settingsBack, openPage: setSettingsPage }
        : navFor(a.id)));
    root = h('div', { id: 'phone', 'data-open': '0', 'data-view': 'lock', role: 'dialog', 'aria-label': '手机' },
        h('div', { class: 'ph-frame' },
            h('div', { class: 'ph-screen' },
                h('div', { class: 'ph-wall' }),
                status,
                h('div', { class: 'ph-views' }, lock, buildHome(), appViews),
                h('div', { class: 'ph-persist', 'aria-hidden': 'true' }))));   // ★ 常驻层：见文件头
    document.body.append(root);
    initDesk(root.querySelector('.ph-home .ph-grid'), APPS.map(a => a.id));   // 桌面图标的摆放（desk.js）：在焦点 / 红点之前摆好，DOM 顺序 = 视觉顺序
    addReadOnlyMark(status, root.querySelector('.ph-screen'));
    initPlayer(root.querySelector('.ph-persist'));   // ★ 音乐的 <audio> 住在常驻层里，收起手机 / 切应用都不会停
    initWallpaper(root);   // 三张壁纸接到 #phone 的 CSS 变量上（wallpaper.js）
    bindDrag(status);
    toggleBtn?.append(h('span', { class: 'ph-dot', hidden: true, 'aria-hidden': 'true' }));   // 顶栏图标上的红点
    syncBadges();    // 里面会调 syncChrome
    refreshNav = defineLayerGroup('phone', navLayers);   // 后退键：手机这一组层（见文件头）
    // 未读角标：启动时把手机的数据读进来（只读，不写任何键：没用过手机的人存储不会多东西），之后每次手机的数据变了就重算一次。
    // 读不出来（存储坏了）不影响别的：角标就是 0
    const syncUnread = () => { const n = unreadTotal(); if (n !== unread) { unread = n; syncBadges(); } };
    onPhoneChange(syncUnread);
    ensurePhoneLoaded().then(syncUnread, e => console.warn('手机的数据没读出来，未读角标先不显示', e?.message ?? e));
    toggleBtn?.addEventListener('click', togglePhone);
    addEventListener('resize', () => { if (open && !isNarrow()) clampPos(); });
    // Esc 收起。让路：焦点在输入框 / 下拉框里（Esc 是它们自己的）、有页内弹框或模型下拉开着（它们先处理 Esc）
    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !open || e.defaultPrevented) return;
        const a = document.activeElement;
        if (a && a.closest('input, textarea, select, [contenteditable="true"]')) return;
        if (document.querySelector('.bk-overlay, .mp-pop')) return;
        // 首次指引弹窗（first-run-guide.js，盖在手机上面）开着：Esc 归它（=「以后再说」），关掉它之后露出的是锁屏，手机不跟着收起
        if ([...document.querySelectorAll('.fr-guide')].some(g => !g.hidden)) return;
        closePhone();
    });
}
