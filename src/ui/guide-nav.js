// 说明书卡的「带路按钮」的界面层：按钮画出来之后的收尾（decorateGuideButtons）、点了之后怎么走（goGuide）、点击监听（bindGuideNav）。
// 名单、解析、显示时的替换规则在 ../guide-nav.js；按钮由 ui/pipeline.js displayScripts 在显示管线里换出来（只对说明书卡）。
//
// 只导航：不填任何表单、不改设置、不读 key、不发请求、不写存储。只读标签页、正在生成时也能点（不打断生成）。
// 怎么走全用现成的导航：Settings 的某一页 = phone.js openSettings(选择器)；手机应用 = openPhoneApp；右侧面板的页 = 和写卡页「编辑世界书」一样，
// 先 closePhoneIfNarrow 再点那个页签按钮（drawer.js 在捕获阶段保证窄屏抽屉打开 / 宽屏面板展开，app.js 的处理器切页）。
// 这些路径都走层栈的正常 pushLayer（手机的应用层、抽屉层），所以后退键能一层层退回来；这里不碰 history。
//
// UI 模块之间有循环依赖：本文件顶层语句不调用兄弟 ui 模块的函数，只在函数体里用。

import { $, toast } from './dom.js';
import { state, ui, persist, STOPPED_TEXT } from './state.js';
import { isGuideCard, guidePageCount } from '../guide-card.js';
import { GUIDE_DESTS, isGuideDest, isGuideShort, isGuidePageLabel, guideButtonText, guideButtonTitle } from '../guide-nav.js';
import { openSettings, openPhoneApp, closePhoneIfNarrow } from './phone/phone.js';
import { greetingPager } from './archive.js';   // 循环依赖：只在函数体里调用
import { setGreetingAt, peekGreetingAt } from './chat.js';      // 同上
import { restoreActive } from './backup.js';    // 同上

/**
 * 一楼刚画进 .mes_text 之后调（chat.js）：显示管线换出来的按钮经过 DOMPurify 时 class 会被加上 custom- 前缀，这里补上公共的 btn 样子；
 * 字一律按名单重写一遍（和替换时写的是同一句，划线的对齐不受影响）。
 * 不是说明书卡、或代号不在名单里的同名按钮（比如别的卡在消息里手写了一个）：去掉标记，变成什么都不做的普通元素。
 */
export function decorateGuideButtons(root) {
    const on = isGuideCard(state.card);
    // 翻页按钮：页码要在这张卡的开场白页数以内、字要合法（替换规则已经挡过一遍，这里按现在的卡再核一次），字用 textContent 重写
    const count = on ? guidePageCount(state.card) : 0;
    for (const b of root?.querySelectorAll?.('button[data-fk="guide-page"]') ?? []) {
        const page = Number(b.getAttribute('data-page'));
        const label = b.getAttribute('data-label');
        if (on && Number.isInteger(page) && page >= 1 && page <= count && isGuidePageLabel(label)) {
            b.className = 'btn guide-page';
            b.type = 'button';
            b.textContent = label;
            b.setAttribute('aria-label', `翻到第 ${page} 页：${label}`);
            b.title = `翻到第 ${page} 页：${label}`;
        } else {
            for (const a of ['data-fk', 'data-page', 'data-label']) b.removeAttribute(a);
            b.disabled = true;
        }
    }
    const btns = root?.querySelectorAll?.('button[data-fk="guide-go"]');
    if (!btns?.length) return;
    for (const b of btns) {
        const code = b.getAttribute('data-go');
        const short = b.getAttribute('data-short');
        if (on && isGuideDest(code)) {
            // 开场白版面里的按钮（短字写法）样子由版面的样式定（卡的正则里写的，按元素 + 属性选它）；这里只保证它是公共的 .btn 真按钮
            b.className = 'btn guide-go';
            b.type = 'button';
            b.textContent = guideButtonText(code, isGuideShort(short) ? short : null);
            b.setAttribute('aria-label', guideButtonTitle(code));
            b.title = guideButtonTitle(code);
            if (!isGuideShort(short)) b.removeAttribute('data-short');
        } else {
            for (const a of ['data-fk', 'data-go', 'data-short']) b.removeAttribute(a);
        }
    }
}

/** 走到某个目的地（代号不在名单里就什么都不做） */
export function goGuide(code) {
    if (!isGuideDest(code)) return;
    const go = GUIDE_DESTS[code].go;
    if (go.settings) { openSettings(go.settings); return; }
    if (go.app) {
        openPhoneApp(go.app);
        // 应用里的某一栏（现在只有 Chat 底部的 Moments）：和用户自己点那个页签是同一个处理器
        if (go.press) $(`#phone .ph-view[data-view="${go.app}"] ${go.press}`)?.click();
        // 进 Meetup 时把焦点放到「导入」/「写卡」按钮上（Meetup 的列表由 onPhoneView 异步重画，下一帧再找）
        if (go.focus) setTimeout(() => $(`#tab-archive ${go.focus}`)?.focus({ preventScroll: false }), 60);
        return;
    }
    if (go.tab) {
        closePhoneIfNarrow();
        $(`#tabs button[data-tab="${go.tab}"]`)?.click();
    }
}

/**
 * 翻到说明书的第 page 页（开场白下标 page-1）。和第 0 楼的 ◀ ▶（chat.js flipGreeting）同样的前提和同一个 setGreetingAt：
 *   - 草稿，或「只有开场白、没动过」的旧存档（archive.js greetingPager）：真的换；聊过的存档：临时翻过去看（chat.js peekGreetingAt，不写存档）；
 *   - 正在生成 / 切换 / 恢复时不动；没动过的旧存档是原地改第 0 楼，所以只读 / 停止保存时拒绝（草稿翻页什么都不写）。
 * 翻完把聊天区滚回顶上（新的一页从头看）。不发请求。
 */
export function goPage(page) {
    if (ui.switching) return;
    const pager = greetingPager(1);
    if (!pager) {
        // 聊过的存档：只是临时翻过去看（chat.js 第 0 楼的候选查看器，不写存档、不动变量）；按钮在哪一楼都行，第 0 楼会滚进视野。生成中 / 只读也能看
        if (Number.isInteger(page) && page >= 1) peekGreetingAt(page - 1);
        return;
    }
    if (ui.busy || restoreActive()) return;
    if (!Number.isInteger(page) || page < 1 || page > pager.count) return;
    if (!persist.draft && (persist.readOnly || persist.stopped)) {
        toast(persist.stopped ? STOPPED_TEXT : '这个标签页是只读的，不能翻页', 'error');
        return;
    }
    if ($('#chat').children[0]?.classList.contains('editing')) return;
    setGreetingAt(page - 1);
    const box = $('#chat');
    if (box) box.scrollTop = 0;
}

let bound = false;
/** 启动时挂一次（app.js）：聊天区里的带路 / 翻页按钮点了才动；点的那一刻当前卡不是说明书卡就不动 */
export function bindGuideNav() {
    if (bound) return;
    bound = true;
    document.addEventListener('click', e => {
        const b = e.target?.closest?.('#chat button[data-fk="guide-go"], #chat button[data-fk="guide-page"]');
        if (!b) return;
        e.preventDefault();
        if (!isGuideCard(state.card)) return;
        if (b.dataset.fk === 'guide-page') goPage(Number(b.getAttribute('data-page')));
        else goGuide(b.getAttribute('data-go'));
    });
}
