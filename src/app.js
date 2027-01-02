// UI 胶水：把各个纯函数模块接起来。这里不放任何「拼装算法」，只负责
//   导入文件 → 存状态 → 调 scanWorldInfo / assemble / runRegexScripts / formatMessage → 画出来。
// 想看一次生成到底发生了什么，从 computePrompt() 读起。

import { $ } from './ui/dom.js';
import { state, ui, card, save } from './ui/state.js';
import { permanentRegex, refreshPreview } from './ui/pipeline.js';
import { ensureMemories } from './ui/memory.js';
import { scrollChatToEnd, send, fitInput, swipedTurn } from './ui/chat.js';
import { appendSwipe } from './chatfile.js';
import { importFiles } from './ui/importer.js';
import { restoreActive } from './ui/backup.js';
import { renderInspector, renderInspectorTab, inspectorTabFresh, onInspectorDrawn, renderAll, paintManualBadge } from './ui/shell.js';
import { refreshEndpoints } from './ui/tab-provider.js';
import { initArchive, bindArchive, newChat } from './ui/archive.js';
import { initDrawer, isDrawerOpen, onDrawerChange } from './ui/drawer.js';
import { initDrawerSwipe } from './ui/drawer-swipe.js';
import { initTheme } from './ui/theme.js';
import { initCardBg } from './ui/card-bg.js';
import { initPhone, openSettings, onSettingsPage, onPhoneView, openMeetup, onAppHome, openPhoneAtBoot, onAppLayers } from './ui/phone/phone.js';
import { writerOwnsTab, closeWriter, writerLayers } from './ui/card-writer.js';
import { defineLayerGroup, setBackBlocker } from './ui/nav-history.js';
import { renderMiscTab, initShowFloor } from './ui/tab-misc.js';
import { renderArchiveTab } from './ui/tab-archive.js';
import { renderExcerptsTab } from './ui/tab-excerpts.js';
import { bindPersonaTab } from './ui/tab-persona.js';
import { initPwaUi } from './ui/pwa-ui.js';
import { bindChatSearch } from './ui/chat-search.js';
import { bindHighlights } from './ui/highlight-ui.js';
import { bindGuideNav } from './ui/guide-nav.js';
import { emitTavernEvent } from './ui/script-host.js';
import { mvuMessageReceived } from './ui/mvu-sync.js';
import { decideVaultBoot, runVaultBoot } from './ui/vault-boot.js';
import { dropOnBookPresets } from './ui/phone/reading/reading-preset-page.js';

// ───────────────────────────── 事件绑定 ─────────────────────────────

function bind() {
    // 导入：顶栏已经没有按钮了，入口是「存档」页顶部的「导入…」（它点的就是这个 #file-input）；拖文件进页面也走 importFiles
    $('#file-input').addEventListener('change', e => { importFiles([...e.target.files]); e.target.value = ''; });

    // 拖文件进页面。正在从备份恢复 / 写入时（遮罩盖着）：不显示「松手导入」的提示，松手了也不导入，只说一句「正在恢复，请稍等」。
    // 遮罩用 inert 挡住了点击和键盘，但挡不住挂在 window 上的拖放监听；那时导入的东西会在恢复结束时被盖掉（ui/backup.js restoreActive）。
    // dragover 照样 preventDefault（也不设 dropEffect = none）：不然浏览器会把文件当成网页打开把页面换掉，或者干脆不触发 drop、用户得不到任何提示
    let dragDepth = 0;
    addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files') && !restoreActive()) { dragDepth++; $('#drop-hint').hidden = false; } });
    addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop-hint').hidden = true; } });
    addEventListener('dragover', e => e.preventDefault());
    addEventListener('drop', e => {
        e.preventDefault(); dragDepth = 0; $('#drop-hint').hidden = true;
        // 恢复中 / 停止保存 / 只读：importFiles 第一件事就是查这些（importBlockedReason），一个文件都不碰，只提示一句
        // 书评预设弹框开着：文件归它（进书评的库），不能进 RP 的预设库
        const files = [...e.dataTransfer?.files ?? []];
        if (files.length && !dropOnBookPresets(files)) importFiles(files);
    });

    $('#send_form').addEventListener('submit', e => { e.preventDefault(); send(); });
    // 回车一律是换行（和手机 Chat 的输入框一致），发送只靠「发送」按钮（#send_form 的 submit）
    // 打字：「拼装」页没开时不重拼预览（pipeline.js refreshPreview 文件里那段规则），开着时停顿 300 ms 再拼
    $('#send_textarea').addEventListener('input', () => { fitInput(); ui.previewIsSent = false; refreshPreview({ typing: true }); });
    window.addEventListener('resize', fitInput);   // 窗口变窄变宽后折行变了，高度要重算
    fitInput();
    $('#stop').addEventListener('click', () => ui.abort?.abort());
    // 「重新生成」按钮现在在最后一楼的左下角，由 chat.js 渲染楼层时自己绑定
    // 「新对话」按钮已从聊天区头部去掉（「存档」页里每张卡都有）；开场白下拉框保留：
    // 新对话 = 给当前卡新开一个存档（旧的留着）；当前存档只有开场白时直接原地换开场白，不堆空存档
    $('#greeting-select').addEventListener('change', () => newChat(Number($('#greeting-select').value) || 0));

    bindPersonaTab();   // 「人设」页的名字 / 描述 / 新建 / 删除（原来这里的「我叫」输入框事件挪过去了）
    initShowFloor();   // 「显示楼层号」开关（杂项页，默认开）
    $('#manual-mode').addEventListener('change', e => { state.manual = e.target.checked; save(); paintManualBadge(); });
    // 几个「点一下去某一页」的小入口（窄屏下 drawer.js 会顺带把抽屉打开）
    const gotoTab = name => () => document.querySelector(`#tabs button[data-tab="${name}"]`).click();
    $('#manual-badge').addEventListener('click', () => openSettings('#misc-manual'));   // 手动模式开关在手机的 Settings 里：打开手机、滚到「手动模式」那一节
    // （顶栏原来有个「⚠ 接口 / 模型没配好」的文字告警，点它去「接口」页；现在改成手机图标上的红点，见 tab-provider.js 的 paintChatWarn）
    $('#chat-empty-archive').addEventListener('click', openMeetup);   // 「存档」页现在是手机里的 Meetup

    $('#manual-ok').addEventListener('click', () => {
        if (ui.switching) return;   // 正在切换存档：这条回复不知道该进哪个存档（切换完面板会被收起）
        const text = $('#manual-reply').value;
        if (!text.trim()) return;
        // 手动模式下点了「重新生成」：贴回来的回复加成最后一楼的新候选，旧回复不删（chat.js generateReply 设的 ui.manualTarget）。
        // 只有那一楼还是最后一楼时才认（中间删过楼 / 换过存档就当普通回复，新开一楼）
        const target = ui.manualTarget;
        ui.manualTarget = null;
        if (target && state.chat.at(-1) === target) {
            appendSwipe(target, permanentRegex(text, 'assistant'));   // 顺带作废这一楼旧候选的记忆摘要
            swipedTurn(target);                                        // 它在合并段里的话那一段也作废（chat.js）
            ui.rendered.delete(state.chat.length - 1);
        } else state.chat.push({ role: 'assistant', name: card().name, content: permanentRegex(text, 'assistant') });
        $('#manual-reply').value = '';
        setTimeout(ensureMemories, 0);
        $('#manual-panel').hidden = true;
        mvuMessageReceived(state.chat.length - 1);   // 贴回来的回复和生成的一样算 MESSAGE_RECEIVED：MVU 处理这一楼，和回复同一次落盘
        save(); renderAll(); scrollChatToEnd();
        // 手动模式贴回来的回复：和生成的回复一样发 MESSAGE_RECEIVED / CHARACTER_MESSAGE_RENDERED（第 3 期，chat.js generateReply）
        const at = state.chat.length - 1;
        emitTavernEvent('message_received', at, target && state.chat[at] === target ? 'swipe' : 'normal');
        emitTavernEvent('character_message_rendered', at, target && state.chat[at] === target ? 'swipe' : 'normal');
    });
    $('#manual-cancel').addEventListener('click', () => { ui.manualTarget = null; $('#manual-panel').hidden = true; });
    $('#gen-error-close').addEventListener('click', () => { $('#gen-error').hidden = true; });

    // 焦点离开检查器里的文本框后，把打字期间跳过的重画补上
    $('#inspector').addEventListener('focusout', e => {
        if (e.target.matches?.('textarea, input:not([type]), input[type="text"]')) setTimeout(renderInspector, 0);
    });
    // 手机 Settings 里的「接口」页也有文本框：同样，打字期间 renderInspector 跳过了它的重画，焦点离开后补上
    $('#tab-misc').addEventListener('focusout', e => {
        if (e.target.matches?.('textarea, input:not([type]), input[type="text"]')) setTimeout(renderInspector, 0);
    });

    $('#tabs').addEventListener('click', e => {
        const btn = e.target.closest('button[data-tab]');
        if (!btn) return;
        const wasActive = btn.classList.contains('active');
        for (const b of $('#tabs').children) b.classList.toggle('active', b === btn);
        const reopened = !wasActive;   // 从别的页切进来：右侧面板的页重画一次；点已经打开的这页不动
        for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.id === `tab-${btn.dataset.tab}`);
        renderInspector(reopened);
    });
}

/**
 * 后退键（nav-history.js；规则见 types.js「后退键（层栈）」）里归页面整体管的两件事：
 *   · 页内弹框（.bk-overlay：确认框、备份面板、拼装、群设定……全是挂在 <body> 上的这一种）统一算一组层，不用一个个去接：
 *     盯着 <body> 的子节点增删，有几个弹框就几层；后退 = 在遮罩上按一下（每个弹框的 onmousedown 都是「点遮罩外面 = 取消」），
 *     所以后退永远等于取消、绝不等于确认。正在干活的（aria-busy）不响应遮罩，后退被下面的拦截挡住。
 *   · 拦截：恢复备份的遮罩、正在干活的弹框、首次指引开着时，后退不关任何东西（把这次后退补回去）。这些都是「必须处理完」的遮盖。
 */
function initBackKey() {
    setBackBlocker(() => !!document.querySelector('.restore-overlay, .bk-overlay[aria-busy="true"], .bk-overlay [aria-busy="true"]')
        || [...document.querySelectorAll('.fr-guide')].some(g => !g.hidden));
    const ids = new WeakMap();
    let seq = 0;
    const overlays = () => [...document.body.children]
        .filter(el => el.classList.contains('bk-overlay') && !el.classList.contains('restore-overlay'))
        .map(el => {
            if (!ids.has(el)) ids.set(el, `overlay-${++seq}`);
            return { id: ids.get(el), close: () => el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })) };
        });
    const refresh = defineLayerGroup('overlay', overlays);
    new MutationObserver(refresh).observe(document.body, { childList: true });
}

// 保险箱（types.js「保险箱」，ui/vault-boot.js）：用户给 key 设了密码（或这次要在锁屏上设）就先关闸门——从这里起建卡的 iframe、酒馆助手脚本、
// 直通模式都被挡住，直到锁屏上解锁 / 跳过、保险箱封存（下面 runVaultBoot）。明文模式（没设密码）、本地版：返回 null，什么都不做
const vaultBoot = await decideVaultBoot();
await initArchive();
bind();
initDrawer();
initDrawerSwipe({ renderTab: renderInspectorTab, isFresh: inspectorTabFresh, onDrawn: onInspectorDrawn, isOpen: isDrawerOpen, onOpenChange: onDrawerChange });  // 窄屏抽屉里左右滑切页签
initPhone();          // 手机壳（顶栏的手机图标接在这里；Settings 应用里装着原来的「杂项」页）
onSettingsPage(page => renderMiscTab(page, true));   // 每次进入 Settings 的某一页都重画那一页（'all' = 全画，见 phone.js），保证不是旧内容；true：「接口」页进来时重读一遍配置
onPhoneView(v => {   // 每次进入 Meetup / Clippings 都重画一遍（Meetup 重读存储），保证不是旧内容（Settings 各页由上面的 onSettingsPage 管）
    if (v === 'meetup') renderArchiveTab(true);
    else if (v === 'clippings') renderExcerptsTab(true);
});
onAppHome('meetup', () => { if (writerOwnsTab()) closeWriter(); });   // 从桌面点 Meetup：回卡的列表，不停在写卡页（closeWriter 会先把攒着的开场白改动写下去）
onAppLayers('meetup', writerLayers);   // 后退键：Meetup 里的写卡页 / 对比页各算一层（card-writer.js）
initBackKey();
initTheme();          // Settings 里的主题下拉框（<html data-theme> 的首屏设置在 index.html 的内联脚本里）
bindArchive();
bindChatSearch();     // 「记忆」页最上面的聊天搜索框
bindHighlights();      // 划线：选中文字出按钮、画高亮、点高亮出备注浮层（src/ui/highlight-ui.js）
bindGuideNav();       // 说明书卡消息里的「带我去 → …」按钮：点了才导航（src/ui/guide-nav.js；只对说明书卡）
// 保险箱模式：手机钉在锁屏上，保险箱在时钟下面画密码框；解锁 / 跳过、做完锁屏上才能做的事（设密码、改密码、不再加密）、封存之后才返回、开闸门。
// 卡的内容（聊天楼层、前端卡、脚本）从下面的 renderAll 才开始画 / 跑——所以锁屏期间页面上只有我们自己的代码
if (vaultBoot) await runVaultBoot(vaultBoot);
renderAll();
scrollChatToEnd();
openPhoneAtBoot();    // 打开页面先是手机锁屏（2026-11-29 用户定的；浏览器测试用一个 cookie 关掉它，见 phone.js）
initPwaUi();          // 网页版：注册离线缓存、盯着有没有新版本（不 await，不挡启动；本地版什么都不做）
refreshEndpoints();   // 读接口列表 → 「预设」页顶部 / 记忆页的模型选择器、手机图标上的红点和健康灯
import('./ui/phone/pet/pet-prefs.js').then(m => m.initPet());   // 网页桌宠（types.js「补记：桌宠」）：开关关着（默认）时什么都不做；开着才取素材、请出来
import('./ui/models-autorefresh.js').then(m => m.initModelsAutoRefresh());   // 每次启动在接口列表读回来之后、空闲时把各接口的模型列表后台刷新一遍（失败静默；types.js「补记：启动时自动刷新模型列表」）
import('./ui/phone/phone-auto.js').then(m => m.initPhoneAuto());   // 手机的主动消息 / 约定：就绪后检查一次、回到页面时再查（规则见 types.js「主动消息、约定」）
import('./ui/phone/alter/alter-store.js').then(m => m.initAlter());   // Alter（types.js「补记：Alter」）：到点的信、图标什么时候出现；不发请求
import('./ui/backup-remind.js').then(m => m.initBackupRemind());   // 提醒备份：就绪后判断一次，该提醒就在手机锁屏 / 桌面上放一条小横幅（规则见 types.js「一键备份、提醒备份」）
import('./ui/mirror.js').then(m => m.initMirror());   // 镜像文件夹（types.js「镜像文件夹」）：开着就查权限、对账；之后跟着存储的变更通知写
import('./ui/theme-migrate.js').then(m => m.initThemeMigration());   // 老用户一次性把以前的四套自带主题装成主题文件（types.js「补记：只有默认是自带的」）；只读标签页不做，失败下次再试
import('./ui/guide-card.js').then(m => m.initGuideCard());   // 说明书卡（types.js「说明书卡」）：这个浏览器还没自动放过、也没有这张卡就放一张（老用户只加不切）；不挡启动、不发模型请求
initCardBg();         // RP 聊天页按角色卡的背景图（types.js「补记：RP 页按角色卡的背景图」）：跟着当前卡换；没设图的卡什么都不做
import('./ui/perf-hud.js').then(m => m.initPerfHud());   // 诊断开关「显示性能数字」（杂项页，默认关；关着什么都不做）
