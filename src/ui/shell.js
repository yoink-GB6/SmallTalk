// 页面骨架的渲染：顶栏、检查器（按当前标签分发到各页）、renderAll。

import { $ } from './dom.js';
import { state, ui, save } from './state.js';
import { refreshPreview } from './pipeline.js';
import { renderChat } from './chat.js';
import { renderPromptTab } from './tab-prompt.js';
import { renderWorldTab } from './tab-world.js';
import { renderCardInfoTab } from './tab-cardinfo.js';
import { renderArchiveTab } from './tab-archive.js';
import { renderRegexTab } from './tab-regex.js';
import { renderScriptsTab } from './tab-scripts.js';
import { renderMemoryTab } from './memory.js';
import { renderExcerptsTab } from './tab-excerpts.js';
import { renderMiscTab } from './tab-misc.js';
import { isSettingsShown, currentSettingsPage, isMeetupShown, isClippingsShown } from './phone/phone.js';
import { renderPersonaTab } from './tab-persona.js';
import { renderPresetTab } from './tab-preset.js';
import { refreshHealth, paintChatWarn } from './tab-provider.js';
import { renderModelPicker } from './model-picker.js';
import { reconcileScripts } from './script-host.js';
import { refreshCardBg } from './card-bg.js';
import { keepView } from './keep-view.js';
import { isDragSorting, whenSortIdle } from './drag-sort.js';   // 叶子模块：拖动排序进行中先不整页重画（见 renderInspector）

// ───────────────────────────── 顶栏与总渲染 ─────────────────────────────

export function renderTopbar() {
    // 「我叫」输入框在「人设」页、「手动模式」勾选框在手机的 Settings 里（index.html 里都是常驻的，不随页签重画）；这里只负责把值同步进去。
    // 正在输入时不覆盖：后台触发的 renderAll 会把用户打到一半的名字冲掉
    const nameInput = $('#persona-name');
    if (document.activeElement !== nameInput) nameInput.value = state.persona.name;
    $('#manual-mode').checked = state.manual;
    paintManualBadge();
    // 聊天用的「接口 + 模型」选择器现在在右侧面板「预设」页顶部（#chat-model 仍是同一个元素，常驻 DOM，见 tab-preset.js 的 modelBox）。
    // value 没变时重复调用什么也不做，不会打断正在输入的模型名
    renderModelPicker($('#chat-model'), { value: state.chatModel,
        onChange: ref => {
            state.chatModel = ref; save(); refreshHealth(); renderInspector();
        } });
    paintChatWarn();   // 顶栏上那个只在有问题时出现的小告警
    // 换开场白改成在开场白那一楼上翻页（chat.js updateSwipeControls / setGreetingAt，2026-12-09）。以前的下拉框 #greeting-select
    // 节点还留在 index.html 里（tab-archive.js 的「新对话」、写卡页、app.js 还按 id 读它），但一直藏着、没有选项：读到的值是 ''，
    // 那几处都当第一个开场白。别再往里填选项。
}

/** 顶栏里的「手动」徽标：手动模式开着才显示，免得用户忘了自己开过 */
export function paintManualBadge() {
    $('#manual-badge').hidden = !state.manual;
    $('#chat').classList.toggle('smalltalk-manual', !!state.manual);   // 前端卡的「查看源码」看它（style.css）。只有切换手动模式那一下才真的变
}

/** @param {boolean} [force]  只对手机 Settings 的「接口」页有意义：它平时不跟着后台重画走（见 tab-provider.js），force 才重建 */
export function renderInspector(force = false) {
    // 正在拖动排序（drag-sort.js）：这时整页重画会把正被拖的那一行换掉、拖动当场断掉。推到松手之后再画（只画一次）
    if (isDragSorting()) { whenSortIdle(force === true ? renderInspectorForced : renderInspectorPlain); return; }
    gen++;   // 右侧面板各页签的「内容代数」：每次整体重画先 +1，之后各页签（当前页 / 预画的相邻页）画完各自记下代数（见 inspectorTabFresh）
    // 手机里的 Settings（原来的「杂项」「接口」页）：开着才重画，而且只画当前开着的那一页（菜单页没有动态内容；
    // 不可见时白画没意义，进某一页时 phone.js 的 onSettingsPage 会补一次，不会读到旧内容）。
    // 正在这一页的文本框里打字时不重画（「接口」页的输入框：重画会换掉文本框、光标就丢了），
    // 焦点离开后 app.js 的 #tab-misc focusout 会补一次
    const focused = document.activeElement;
    const typing = !!focused?.matches?.('textarea, input:not([type]), input[type="text"]');
    const sp = isSettingsShown() ? currentSettingsPage() : null;
    if (sp && !(typing && $('#tab-misc')?.contains(focused))) renderMiscTab(sp, force === true);
    // 手机里的 Meetup（原「存档」页，含写卡页）和 Clippings（原「摘抄」页）：和 Settings 一样，开着才画（不可见时不白画；
    // 打开时 phone.js 的 onPhoneView 会补一次，所以进去时内容是最新的）；各自的文本框里正在打字就跳过
    if (isMeetupShown() && !(typing && $('#tab-archive')?.contains(focused))) renderArchiveTab(force === true);
    if (isClippingsShown() && !(typing && $('#tab-excerpts')?.contains(focused))) renderExcerptsTab(force === true);
    const active = $('#tabs button.active')?.dataset.tab ?? 'memory';
    // 正在这一页的文本框里打字时不要整页重画：重画会把文本框换成新的，光标就丢了。
    // 只更新变量显示；等焦点离开文本框后（见 bind 里的 focusout）再补一次完整重画。
    if (typing && $(`#tab-${active}`)?.contains(focused)) {
        const vars = $('#vars-view');
        if (vars) vars.textContent = JSON.stringify(ui.preview?.variables ?? state.variables, null, 2);
        return;
    }
    // 包一层 keepView：这一次重画紧跟在点启用 / 关闭开关之后（refreshPreview 停 150 ms 后触发），不保住的话滚动位置和焦点会在这里丢（keep-view.js）
    keepView($(`#tab-${active}`), () => TAB_RENDERERS[active]?.(force === true));
    freshGen[active] = gen;
    drawnHook?.();   // 抽屉里左右滑切页签用：当前页画完了，趁空闲把左右相邻页预画好（drawer-swipe.js）
}

// 拖动中推迟的重画：用两个固定的函数（不每次新建），whenSortIdle 按函数去重，拖一次最多补画一次
const renderInspectorPlain = () => renderInspector();
const renderInspectorForced = () => renderInspector(true);

// 右侧面板各页签「画到哪一代了」：gen 每次 renderInspector 加一，freshGen[页签名] === gen 就说明这一页已经是最新一次重画之后的内容。
// 抽屉左右滑切页签（drawer-swipe.js）靠它判断相邻页是否已经预画好，免得拖动那一刻才同步现画
let gen = 0;
const freshGen = {};
let drawnHook = null;
/** 登记「当前页画完了」的回调（一处，app.js 登记；本模块不导入 drawer-swipe，避免循环依赖） */
export function onInspectorDrawn(fn) { drawnHook = fn; }
/** 这一页的内容是不是已经是最新一次 renderInspector 之后画的 */
export function inspectorTabFresh(name) { return freshGen[name] === gen; }

/** 右侧面板各页签的画法（页签名 → 画这一页的函数）。renderInspector 和 renderInspectorTab 共用 */
// 每项都包成箭头函数：这张表在模块顶层建，ui 模块之间有循环依赖，顶层只许"提到"、不许此刻就去取兄弟模块的导出（见 CLAUDE.md「容易踩的坑」）
const TAB_RENDERERS = { prompt: f => renderPromptTab(f), world: f => renderWorldTab(f), cardinfo: () => renderCardInfoTab(), persona: f => renderPersonaTab(f), preset: f => renderPresetTab(f), regex: f => { renderRegexTab(f); renderScriptsTab(f); },   // 脚本区并在「正则」页下面（各画各的容器）
     memory: f => renderMemoryTab(f) };

/**
 * 只画指定的一页（不管它是不是当前页）：抽屉里左右拖动切页签时，相邻页要在滑进来之前先画好（drawer-swipe.js，app.js 把本函数传给它）。
 * 不带 force、不走 keepView、不碰别的页、不拼提示词（「拼装」页只用现有的 ui.preview 重画）；正在这一页的文本框里打字时跳过。
 * 返回有没有画。
 */
export function renderInspectorTab(name) {
    const draw = TAB_RENDERERS[name];
    if (!draw) return false;
    const focused = document.activeElement;
    if (focused?.matches?.('textarea, input:not([type]), input[type="text"]') && $(`#tab-${name}`)?.contains(focused)) return false;
    draw(false);
    freshGen[name] = gen;
    return true;
}

export function renderAll() {
    renderTopbar();
    renderChat();
    if (ui.previewIsSent && ui.preview) renderInspector();
    else refreshPreview();
    // 酒馆助手脚本的沙箱：换了卡就重建、换了存档就推新聊天 + CHAT_CHANGED、别的改动推副本（只比引用，便宜；规则见 script-host.js 文件头）
    reconcileScripts();
    refreshCardBg();   // 聊天背景可能就是卡的头像：换了头像、卡被换成别的脚本而自动关了全局美化，都要重新判断（没变就什么都不做）
}
