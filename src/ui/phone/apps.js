// 手机桌面上的应用清单，和每个应用自己的画面。
//
// 加一个应用要改的地方：
//   1. 下面 APPS 加一项 { id, name, icon }（icon 是 icons.js 里的名字，没有就在那边加一个线条图标）；
//   2. 要有自己的画面就在 buildAppView 里给它加分支（Reading 整个画面由 reading/reading-app.js 建；Music 的内容由 music/music-app.js 建；Settings 有内容：两级菜单，见下面 SETTINGS_PAGES；
//      Chat 整个画面交给 chat/chat-app.js 建，它要自己管标题栏，所以不走下面那个通用的外壳）；
//   3. phone.css 里一般不用动：新应用在桌面上自动放进第一个空格（desk.js / src/phone-desk.js normalizeLayout），用户可以再拖。
// 这个文件本身不读不写任何用户数据（Chat 的数据由 chat/ 下面的模块经 phone-store.js 读写）。

import { h } from '../dom.js';
import { icon } from './icons.js';
import { buildReadingView } from './reading/reading-app.js';   // Reading 应用自己建整个画面（书架 / 阅读），见 reading/reading-app.js
import { buildMusicBody } from './music/music-app.js';   // Music 应用的内容区（曲库 / 歌单 / 播放画面）；<audio> 在 phone.js 的常驻层里，见 music/player.js
import { buildFeedbackBody, feedbackTitleTap } from './feedback/feedback-app.js';   // Feedback（意见箱）的内容区、标题的暗门
import { buildChatView } from './chat/chat-app.js';   // Chat 应用自己建整个画面（标题栏、底部三栏、会话、聊天画面），见 chat/chat-app.js
import { buildPrepresetView } from './prepreset/prepreset-app.js';   // Prepreset 自己建整个画面（标题栏右边开抽屉），见 prepreset/prepreset-app.js

/** kind: 'view' = 点了进它自己的画面；'exit' = 点了直接收起手机、露出后面的 RP 画面（现在没有应用用它，留着备用） */
// 顺序 = 桌面的默认排列（2026-12-02 用户定的：Settings、Reading、Music、Clippings、Meetup、Chat，之后加的 Feedback 排在最后，从左上起行优先；用户可以长按拖动改，见 desk.js）。样式和测试都按 data-app 找图标，不按位置。
// 2026-12-22 删掉了 Ideas（公开的想法墙，原来排在 Chat 和 Feedback 之间）：没拖过图标的人 Feedback 补到它原来的格子；拖过的人存着的布局里
// 那一格 id 不认识，读入时丢掉（src/phone-desk.js normalizeLayout 只认清单里的应用），别的图标位置不变、那一格空着
export const APPS = [
    { id: 'settings', name: 'Settings', icon: 'settings', kind: 'view' },
    { id: 'reading', name: 'Reading', icon: 'reading', kind: 'view' },
    { id: 'music', name: 'Music', icon: 'music', kind: 'view' },
    { id: 'clippings', name: 'Clippings', icon: 'clippings', kind: 'view' },   // 原来的「摘抄」页
    { id: 'meetup', name: 'Meetup', icon: 'meetup', kind: 'view' },        // 原来的「存档」页：在这里选角色 / 存档，再进入 RP
    { id: 'chat', name: 'Chat', icon: 'chat', kind: 'view' },
    { id: 'feedback', name: 'Feedback', icon: 'feedback', kind: 'view' },   // 意见箱（2026-12-09）：访客和站长的一对一匿名对话 + 公告 / 投票，见 feedback/feedback-app.js
    // 2026-12-30：从已有预设里勾条目拼新预设。排在最后：拖过图标的老用户，它进第一个空格（多半是删掉 Ideas 后空着的那格）
    { id: 'prepreset', name: 'Prepreset', icon: 'prepreset', kind: 'view' },
];

/**
 * Settings 的菜单项（也就是它的「下一页」）。id 要和 index.html 里 #tab-misc 下各 section.ph-set-page 的 data-page 一一对应。
 * 加一页：这里加一项 + index.html 里加一个同 data-page 的 section（动态内容放进它里面的 .misc-rest，并在 tab-misc.js 的 renderMiscTab 里登记）。
 * only: 'web' = 只有网页版才显示，由 setSettingsItemHidden 决定、默认先藏着（现在没有哪一项用它了：「关于 Juttu」两个版本都有，里面的「安装到主屏幕」那一块自己按后端显隐）。
 */
export const SETTINGS_PAGES = [
    { id: 'style', name: '样式' },         // 主题块 + 锁屏壁纸 + 桌面壁纸（原来是「锁屏壁纸」「桌面」「风格」三页，2026-12-14 合并）
    { id: 'provider', name: '接口' },      // 原来右侧面板的「接口」页（index.html 的 #tab-provider）
    { id: 'backup', name: '备份' },        // 整体备份 + 和酒馆整体互通
    { id: 'misc', name: '杂项' },          // 手动模式、变量、前端卡日志
    { id: 'about', name: '关于 Juttu' },    // 安装到主屏幕（只网页版）/ 版本与更新 / 清空所有数据（2026-12-15 由原来的「安装到主屏幕」「清空所有数据」两页合成）
];

/** 空白应用画面里的那句话（简短自然就行，以后换成真内容时整段删掉） */
const PLACEHOLDER = {
};

/**
 * 一个应用的画面：标题栏（返回 + 应用名）+ 内容区。
 * @param {typeof APPS[number]} app
 * @param {{back: () => void, openPage: (id: string) => void}} nav
 *   back：标题栏返回按钮（phone.js 决定：在 Settings 的下一页里 = 回菜单，别处 = 回桌面）；openPage：Settings 菜单点一项
 */
export function buildAppView(app, nav) {
    if (app.id === 'chat') return buildChatView(app, nav);
    if (app.id === 'reading') return buildReadingView(app, nav);   // 同 Chat：自己管标题栏（阅读时标题是书名，右边有目录 / 字号）
    if (app.id === 'prepreset') return buildPrepresetView(app, nav);
    const body = h('div', { class: 'ph-app-body' });
    if (app.id === 'settings') {
        // Settings 是两级菜单：menu（一行一项）→ 点一项进 #tab-misc 里的一页（phone.js 控制哪个显示）。
        // 原来右侧面板的「杂项」页整个搬进来了：把 index.html 里的 #tab-misc 这个节点本身挪进这里（不是复制），
        // 它现在只是各个下一页（section.ph-set-page）的容器。
        // 为什么挪节点而不是在这里重画一份：里面的 id / data-fk（#theme-select、#manual-mode、#vars-view……）、
        // 手动模式勾选框的事件（app.js）、renderMiscTab（tab-misc.js）都认这些节点，一份就够，也不会出现两个主题下拉框。
        // 去掉 class="tab"：那个类是右侧面板「一次只显示一页」的机制（style.css 的 .tab / .tab.active），搬进手机后不归它管。
        // 内容由 tab-misc.js 的 renderMiscTab 按页填：进入某一页时、那一页开着且状态变了时重画（见 shell.js 的 renderInspector）。
        const menu = h('nav', { class: 'ph-menu', 'aria-label': '设置菜单' },
            SETTINGS_PAGES.map(p => h('button', {
                class: 'ph-menu-row', type: 'button', 'data-page': p.id, onclick: () => nav.openPage(p.id),
                hidden: p.only === 'web',
            },
                h('span', { class: 'ph-menu-name' }, p.name),
                h('span', { class: 'ph-dot', hidden: true, 'aria-hidden': 'true' }),   // 红点：phone.js 的 setSettingsBadge 控制
                icon('chevron'))));
        body.append(menu);
        const misc = document.querySelector('#tab-misc');
        if (misc) {
            misc.classList.remove('tab');
            misc.classList.add('ph-settings');
            misc.hidden = true;   // 菜单页时整个藏起来；进了某一页再显示
            body.append(misc);
        }
    } else if (app.id === 'music') {
        // 播放器自己管布局（曲库列表自己滚动、播放画面不滚动），所以内容区不要通用的内边距和滚动
        body.classList.add('mu-body');
        body.append(buildMusicBody());
    } else if (app.id === 'feedback') {
        // 对话自己管滚动（消息列表滚、输入框固定在底部），所以和 Music 一样不要通用的内边距和滚动
        body.classList.add('fb-body');
        body.append(buildFeedbackBody());
    } else if (app.id === 'meetup' || app.id === 'clippings') {
        // 和 Settings 同一个做法：把右侧面板里原来的页（#tab-archive「存档」/ #tab-excerpts「摘抄」）的节点本身挪进来，id / data-fk 一律不变，
        // 渲染函数（tab-archive.js renderArchiveTab / tab-excerpts.js renderExcerptsTab）一行没改，认的还是这个节点。
        // class 'tab' 是右侧面板「一次显示一页」的机制，搬进来后去掉；加 ph-settings（让页内按钮保持页面通用的样子，不被手机的按钮重置规则抹掉）和 ph-page。
        const page = document.querySelector(app.id === 'meetup' ? '#tab-archive' : '#tab-excerpts');
        if (page) {
            page.classList.remove('tab', 'active');
            page.classList.add('ph-settings', 'ph-page');
            body.append(page);
        }
    } else {
        body.append(h('div', { class: 'ph-empty' }, icon(app.icon), h('p', null, PLACEHOLDER[app.id] ?? '还没做。')));
    }
    // data-page：Settings 当前在哪一页（'menu' = 菜单页），phone.js 的 setSettingsPage 维护，别的应用没有这个属性
    return h('section', { class: 'ph-view ph-app', 'data-view': app.id, 'data-page': app.id === 'settings' ? 'menu' : null, hidden: true },
        h('header', { class: 'ph-app-head' },
            h('button', { class: 'ph-back', type: 'button', 'aria-label': '返回桌面', title: '返回桌面', onclick: nav.back }, icon('back')),
            // Feedback：标题是进管理视图的暗门（连点 5 次，feedbackTitleTap）；没有刷新按钮（进入应用时自动拉、列表顶部下拉刷新）
            h('h2', { class: 'ph-app-title', onclick: app.id === 'feedback' ? feedbackTitleTap : null }, app.id === 'feedback' ? '匿名意见箱' : app.name),
            h('span', { class: 'ph-app-head-pad' })),
        body);
}
