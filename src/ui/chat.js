// 聊天区：开新对话、渲染楼层、编辑 / 删除、发送、流式生成、重新生成、swipe（左右切换候选）、错误面板与忙碌状态。

import { substitute } from '../macros.js';
import { formatMessage, mountMessage, unmountMessage, buildFramesInView } from '../render.js';
import { generate, samplerParamsFromPreset } from '../llm.js';
import { $, h, toast } from './dom.js';
import { confirmBox } from './dialog.js';   // 页内确认框（叶子模块，代替原生 confirm）
import { state, ui, card, save, preset, persist, STOPPED_TEXT, highlightsAfterEdit, highlightsAfterDelete, highlightsAfterTruncate, clearChatHighlights } from './state.js';
import { macroContext, permanentRegex, displayText, displaySplit, computePrompt, displayDepth } from './pipeline.js';
import { icon, iconSvg } from './phone/icons.js';   // 线条图标集（叶子模块）：每一楼的操作按钮用
import { paintReasoning } from './reasoning-block.js';   // 楼层里「思考」的折叠块（叶子模块）
import { decorateGuideButtons } from './guide-nav.js';   // 说明书卡的带路 / 翻页按钮（循环依赖经 phone.js：只在函数体里调用）
import { ensureMemories, renderMemoryIfActive } from './memory.js';
import { invalidateTurnAt, markTurnEdited, turnReplyIndex, isHidden, setHidden, invalidateBeforeTruncate, turnPending } from '../memory-fold.js';
import { restoreActive } from './backup.js';   // 循环依赖（backup.js 经 archive.js 间接导入本文件）：只在函数体里调用
import { frameHostFor } from './frame-host.js';
import { branchChat, greetingPager, noteGreetingFlip } from './archive.js';   // 循环依赖（archive.js 导入本文件）：只在函数体里调用
import { readSwipes, swipeTarget, selectSwipe, appendSwipe, ensureSwipes, syncSwipeSlot } from '../chatfile.js';
import { greetingList, setGreetings, slotOfFiltered } from '../card-writer.js';   // 纯函数：还没聊过时编辑开场白 = 改卡里那一条（同写卡页 / 卡设页的写法）
import { renderAll } from './shell.js';
import { chatChanged } from './chat-search.js';
import { repaintHighlights, quietly, floorsFilled } from './highlight-ui.js';   // 循环依赖：只在函数体里调用
import { emitTavernEvent, emitStreamToken, flushStreamToken } from './script-host.js';   // 循环依赖：只在函数体里调用
import { haptic } from './haptics.js';   // 叶子模块：发送键的震动反馈
import { mvuGreeting, mvuGenerationStarted, mvuMessageSent, mvuMessageReceived, mvuEdited, mvuSettling } from './mvu-sync.js';
import { wiEntriesForSend, emitWorldInfoActivated } from './worldbook-host.js';   // 世界书事件（只在函数体里调用）   // MVU 变量（不发请求，只在本地算；只在函数体里调用）
// 酒馆事件（第 3 期）：事件名、参数、顺序照酒馆 1.19.0 public/script.js（行号是那个版本的）；都经 emitTavernEvent 发给脚本沙箱和消息前端卡，
// 先推副本再发，所以回调里同步读到的是新值。酒馆助手对 MESSAGE_* 等的第一个参数做 parseInt，我们发的本来就是整数。

export function startChat(greetingIndex = 0) {
    const c = card();
    const greetings = [c.firstMes, ...c.alternateGreetings].filter(Boolean);
    state.chat = [];
    state.variables.local = {};
    clearChatHighlights();   // 聊天整个重来（原地换开场白）：挂在旧楼上的划线一起清掉（新建的存档本来就没有）
    ui.rendered.clear();
    const first = greetings[greetingIndex] ?? greetings[0];
    if (first) {
        const ctx = macroContext([], state.variables);
        state.chat.push({ role: 'assistant', name: c.name, content: permanentRegex(substitute(first, ctx), 'assistant') });
        mvuGreeting();   // 用 MVU 的卡：按这个开场白算第 0 楼的变量（ui/mvu-sync.js；写楼层变量不算动过草稿）
    }
    save();
    renderAll();
}

// ───────────────────────────── 点名字那一行折叠这一楼 ─────────────────────────────
// 只是样式：给 .mes 加 / 去 class mes-folded，style.css 用它把正文和脚注行 display:none 掉。DOM 不拆（前端卡 iframe 不销毁、不重载），
// 状态不存任何地方——行节点只活在页面里，刷新 / 切存档 / 删楼整体重画后都是展开的。流式生成、滚动跟随不受影响（正文照常往里写，只是看不见）。
function toggleFold(row) {
    if (pendingRows.has(row)) ensureFloorDrawn(pendingRows.get(row));   // 内容还没补的楼（晚补）：操作按钮也还没建，先补上
    const folded = row.classList.toggle('mes-folded');
    const head = $('.mes_head', row);
    if (head) head.setAttribute('aria-expanded', String(!folded));
    // 操作按钮组只有一份节点：折叠时挪到名字行右侧（脚注行被藏了），展开时挪回脚注行；节点本身不换，onclick / data-fk / 焦点都跟着走
    const acts = $('.mes_actions', row);
    const foot = $('.mes_foot', row);
    if (acts && head && foot) (folded ? head : foot).append(acts);
}
function foldClick(e) {
    // 点的是楼层号 / 「已隐藏」标记 / 里面的按钮，或者正在拖选文字：不折叠
    if (e.target.closest('.mes_idx, .mes_hidden_tag, .mes_peek, button, a, input')) return;   // .mes_peek：旧楼层的候选查看器（点它的计数也不折叠）
    if (!getSelection()?.isCollapsed) return;
    if (e.currentTarget.closest('.mes').classList.contains('editing')) return;   // 正在编辑的楼不折叠（编辑框会被藏起来）
    toggleFold(e.currentTarget.closest('.mes'));
}
function foldKey(e) {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    if (e.currentTarget.closest('.mes').classList.contains('editing')) return;
    toggleFold(e.currentTarget.closest('.mes'));
}

export function renderChat() {
    const box = $('#chat');
    // 这一批楼层属于哪个存档：按钮和前端卡 iframe 都绑着它，存档换了就失效（见 archive.js 开头的不变式 3）
    const epoch = persist.epoch;
    const host = frameHostFor(epoch);
    // 楼层数变少（删除 / 新对话）时整体重画
    while (box.children.length > state.chat.length) {
        ui.rendered.delete(box.children.length - 1);
        forgetPending(box.lastElementChild);
        box.lastElementChild.remove();
    }
    const last = state.chat.length - 1;
    // 从空的聊天区一次画出一整个长存档时：lazyBelow 之前的楼先只放空壳，内容晚一步补（见下面「楼层内容晚补」）。0 = 全部立刻画
    let lazyBelow = 0;
    if (!box.children.length) { pendingRows.clear(); lazyBelow = lazyFloorCount(); }
    // 开头连着多少楼全都隐藏着：第 i 楼「隐藏以上所有」的状态 = i < hiddenLead（见 paintFloor）
    hiddenLead = 0;
    while (hiddenLead <= last && isHidden(state.chat[hiddenLead])) hiddenLead++;
    state.chat.forEach((msg, i) => {
        let row = box.children[i];
        if (!row) {
            // 后面那些 class（ch_name、name_text、mes_buttons、swipes-counter）和下面设的属性是酒馆 #message_template 里的名字（1.19.0
            // public/index.html、script.js addOneMessage）：我们自己的样式和代码不用它们，是给「允许直接操作页面」的美化脚本 / CSS 认楼层用的。
            // .mes_block 是一层真的包裹（2026-11-27）：酒馆里每楼是 .mes > 头像列 + .mes_block（名字那一行 + 正文 .mes_text），很多美化把气泡的
            // 内边距 / 背景 / 圆角写在 .mes_block 上，没有这一层那些规则就落空。我们没有头像列（用户不要），所以 .mes 里只有它一个子元素；
            // 它自己没有任何样式（普通块级 div），默认外观不变。脚注行（重新生成、候选箭头）也包在里面——酒馆的候选箭头在 .mes_block 外面
            // 左右两侧，我们的在正文下面一行，放外面反而会被美化给 .mes 设的 flex 横排挤到旁边去。
            // 楼层内的元素一律按 class 在 row 里找（$('.mes_text', row) 之类），不按 children 下标找，所以多一层不影响代码
            row = h('div', { class: 'mes' }, h('div', { class: 'mes_block' },
                h('div', { class: 'mes_head ch_name', role: 'button', tabindex: '0', 'aria-expanded': 'true', title: '点这一行折叠 / 展开这一楼（只是样式，不保存）', onclick: foldClick, onkeydown: foldKey },
                    h('span', { class: 'mes_name name_text' }),
                    h('span', { class: 'mes_idx' }),
                    // 隐藏楼层的标记（酒馆是一个幽灵图标 .mes_ghost，title「This message is invisible for the AI」）。用文字，不依赖图标字体
                    h('span', { class: 'mes_hidden_tag', 'data-fk': 'mes-hidden-tag', hidden: true, title: '这一楼已隐藏：留在记录里、能看能改，但不会发给模型' }, '已隐藏'),
                ),
                h('div', { class: 'mes_text' }),
            ));
            if (i < lazyBelow) markPending(row, i, msg); else addFoot(row, i, epoch);
            box.append(row);
            peeks.delete(i);   // 新建的行（整页重画 / 切存档后）一律从存档里选中的候选看起
        }
        row.dataset.role = msg.role;
        const hid = isHidden(msg);
        row.classList.toggle('mes-hidden', hid);
        // 酒馆的楼层属性（addOneMessage）：mesid = 楼层号，swipeid = 当前候选，ch_name = 名字，is_user / is_system 是字符串 "true" / "false"
        // （is_system = 隐藏楼，和我们的 hidden 互认，见下面「隐藏楼层」）；最后一楼带 class last_mes（酒馆每次加楼都挪这个 class）
        row.setAttribute('mesid', String(i));
        row.setAttribute('swipeid', String(readSwipes(msg)?.id ?? 0));
        row.setAttribute('ch_name', String(msg.name ?? ''));
        row.setAttribute('is_user', String(msg.role === 'user'));
        row.setAttribute('is_system', String(hid));
        row.classList.toggle('last_mes', i === last);
        $('.mes_hidden_tag', row).hidden = !hid;
        $('.mes_name', row).textContent = msg.name;
        // 深度只数可见的楼（隐藏的楼不算深度，同酒馆，见 pipeline.js displayDepth）；隐藏的楼自己没有深度
        $('.mes_idx', row).textContent = hid ? `#${i}` : `#${i} · 深度 ${displayDepth(state.chat, i)}`;
        if (pendingRows.has(row)) {
            if (i < last) return;       // 还没补内容的空壳：上面这些照更新，其余等补的时候按那一刻的状态画
            unmarkPending(row, i, epoch);   // 后面的楼删光了、它成了最后一楼：最后一楼总是画着的
        }
        paintFloor(row, i, epoch, host);
    });
    if (lazyBelow) startFilling(box);
    renderChatInfo();
    renderChatEmpty();
    chatChanged();   // 聊天里的内容可能变了：搜索栏开着的话防抖重算（见 chat-search.js）
    repaintHighlights();   // 划线的高亮是画在文字节点上的 Range，楼层重画后旧的就塌了：重建（见 highlight-ui.js 文件头）
}

let hiddenLead = 0;   // 开头连着多少楼全都隐藏着（renderChat 每次重数；补内容时也用它）

/** 脚注行：左边「重新生成」（只在最后一楼显示）和候选箭头，右边是这一楼的操作按钮（编辑 / 隐藏 / 隐藏至此 / 删除；原来在名字那一行的右侧，2026-12 挪下来） */
function addFoot(row, i, epoch) {
    $('.mes_block', row).append(
        h('div', { class: 'mes_foot' },
            h('button', { class: 'ghost mes_regen', 'data-fk': 'mes-regen', type: 'button', title: '重新生成', 'aria-label': '重新生成', hidden: true, onclick: () => regenerate(i, epoch) }, '↻'),
            // 候选切换。第 0 楼在「只有开场白、还没动过」时它变成开场白翻页（updateSwipeControls 换 data-fk / 文字，swipe() 转给 flipGreeting）
            h('div', { class: 'mes_swipes', hidden: true },
                h('button', { class: 'ghost swipe_left', type: 'button', title: '上一个候选（第一个时绕回最后一个）', 'aria-label': '上一个候选', onclick: () => swipe(i, -1, epoch) }, '◀'),
                h('span', { class: 'swipes_counter swipes-counter', 'aria-live': 'polite' }),
                h('button', { class: 'ghost swipe_right', type: 'button', title: '下一个候选', 'aria-label': '下一个候选', onclick: () => swipe(i, 1, epoch) }, '▶'),
            ),
            h('span', { class: 'mes_actions mes_buttons' },
                h('button', { class: 'ghost mes_ico_btn', type: 'button', title: '编辑', 'aria-label': '编辑', onclick: () => editMessage(i, epoch) }, icon('mes-edit')),
                h('button', { class: 'ghost mes_ico_btn', type: 'button', 'data-fk': 'mes-branch', title: '分支：从这一楼分出一个新存档（这一楼及之前的内容复制过去）', 'aria-label': '分支', onclick: () => branchChat(i, epoch, { swipe: peekedSwipe(i), greeting: peekedGreeting(i) }) }, icon('mes-branch')),   // 正在用查看器看别的候选：新存档里这一楼选中那个（archive.js branchChat）
                // 文字和 title 在 paintFloor 按状态更新（酒馆是同一位置的两个按钮 .mes_hide / .mes_unhide，按 is_system 二选一显示）
                h('button', { class: 'ghost mes_ico_btn mes_hide_btn', type: 'button', 'data-fk': 'mes-hide', onclick: () => toggleHidden(i, epoch) }, icon('mes-unhide')),
                // 「隐藏以上所有」是个开关：图标、title、aria-label 在 paintFloor 按状态更新（这一楼及以上全都隐藏着 = 带划线，点了取消隐藏以上所有）
                h('button', { class: 'ghost mes_ico_btn mes_upto_btn', type: 'button', 'data-fk': 'mes-hide-upto', onclick: () => hideUpTo(i, epoch) }, icon('mes-hide-upto')),
                h('button', { class: 'ghost', type: 'button', 'data-fk': 'mes-del', title: '删除这一楼及之后（会先确认）', 'aria-label': '删除这一楼及之后', onclick: () => deleteFrom(i, epoch) }, '✕'),
            ),
        ));
}

/** 一楼里除了名字行和酒馆属性以外的全部：操作按钮的状态、候选箭头、候选查看器、正文。renderChat 和「晚补」（drawRows）共用 */
function paintFloor(row, i, epoch, host) {
    const hid = isHidden(state.chat[i]);
    const hideBtn = $('.mes_hide_btn', row);
    hideBtn.dataset.state = hid ? 'hidden' : 'shown';
    hideBtn.setAttribute('aria-label', hid ? '取消隐藏' : '隐藏');
    // 图标只在状态变了时换（每次重画楼层都会走到这里）
    const hideIco = $('.ph-ico', hideBtn);
    if (hideIco && hideIco.dataset.ico !== hideBtn.dataset.state) { hideIco.innerHTML = iconSvg(hid ? 'mes-hide' : 'mes-unhide'); hideIco.dataset.ico = hideBtn.dataset.state; }
    hideBtn.title = hid ? '取消隐藏：这一楼重新发给模型' : '隐藏这一楼：留在记录里，但不发给模型';
    // 「隐藏以上所有」也按状态画（和单楼的眼睛同一个规矩：图标表示现在的状态）：第 0..i 楼全都隐藏着 → 带划线的那个，点了 = 取消隐藏以上所有
    const allHidUpTo = i < hiddenLead;
    const uptoBtn = $('.mes_upto_btn', row);
    const uptoState = allHidUpTo ? 'hidden' : 'shown';
    if (uptoBtn.dataset.state !== uptoState) {
        uptoBtn.dataset.state = uptoState;
        const uptoIco = $('.ph-ico', uptoBtn);
        if (uptoIco) { uptoIco.innerHTML = iconSvg(allHidUpTo ? 'mes-unhide-upto' : 'mes-hide-upto'); uptoIco.dataset.ico = uptoState; }
        uptoBtn.setAttribute('aria-label', allHidUpTo ? '取消隐藏以上所有' : '隐藏以上所有');
        uptoBtn.title = allHidUpTo ? '取消隐藏以上所有：这一楼及之前的全部楼层重新发给模型'
            : '隐藏以上所有：隐藏这一楼及之前的全部楼层（不发给模型，省字数；随时可以取消隐藏）';
    }
    updateSwipeControls(row, i);
    updatePeekControl(row, i, epoch);
    if (row.classList.contains('editing')) return;
    paintBody(row, i, host);
}

// ───────────────────────────── 楼层内容晚补（2027-01-01） ─────────────────────────────
// 规矩全文在 types.js「补记：RP 楼层内容晚补」。为什么：进存档时把所有楼一口气画完，时间随楼数线性涨（净化、Markdown、正则、样式改写、排版），
// 手机上两百多楼要卡好几秒；而用户进来只看最后一屏。所以长存档先放空壳（名字行 + 空正文 + 估的高度），内容滚到附近或主线程空闲时再补，
// 补完就和以前一模一样（不回收）。凡是要用某一楼内容的代码，先调 ensureFloorDrawn / ensureAllDrawn。

/** 逃生开关的键：'1' = 进存档时所有楼立刻画完（旧行为） */
export const EAGER_FLOORS_KEY = 'smalltalk.eagerFloors';
// 【给测试留的开关】浏览器测试（browser-tests/harness.mjs setNoBootPhone）默认放这个 cookie = 全部立刻画：很多脚本一进存档就直接读旧楼的 .mes_text
const TEST_EAGER_COOKIE = 'smalltalk_test_eager_floors=1';
/** 逃生开关 / 测试开关开着没有。每次整页画时现读 */
export function eagerFloorsOn() {
    try { if (localStorage.getItem(EAGER_FLOORS_KEY) === '1') return true; } catch { /* 读不了当没开 */ }
    return document.cookie.split('; ').includes(TEST_EAGER_COOKIE);
}
const LAZY_MIN = 40;              // 不超过这么多楼的存档全部立刻画
const EAGER_SCREENS = 1.2;        // 进存档时从最后一楼往上，按估的高度凑够这么多屏立刻画
const NEAR_MARGIN = '150% 0px';   // 观察器的上下余量：各 1.5 屏（比前端卡 iframe 的 1.25 屏大：楼先补出来，里面的 iframe 才有得建）
const BATCH_MS = 12;              // 观察器 / 空闲时一批最多画多久
const PLACE_MS = 18;              // 空闲时把算好的 HTML 放进页面，一批最多放多久（放一次就要重排一遍，所以比上面略长、少放几次）
const QUIET_MS = 300;             // 用户刚滚动 / 打字过，空闲补楼先让这么久

const pendingRows = new Map();    // 还没补内容的行 → 楼层号（楼层号不会变：删楼要么从末尾摘、要么整个重画）
const nearRows = new Set();       // 观察器说在余量里的行
const knownHeights = new WeakMap();   // 消息对象 → 清空重画之前这一楼的真实高度（noteFloorHeights）
const PREPARE_ROWS = 40;          // 空闲时一次先算好多少楼的 HTML 再往页面里放（fillSome）
const prepared = new WeakMap();   // 还没补的行 → 空闲时算好的 {text, html}（算的时候出错 = null，画的时候再报）
let placing = false;              // fillSome 正在把算好的那一组往页面里放
let floorIO = null;
let nearTimer = 0, filling = false;
let lastUserAct = -1e9;           // 用户上一次滚动 / 触摸 / 打字的时刻
let shiftTotal = 0;

/** 到现在为止因为补楼自动加到 scrollTop 上的总量：滚完还要校正位置的代码（highlight-ui.js scrollToHighlight）用它分清是补楼挪的还是用户滚的 */
export const floorShift = () => shiftTotal;

/** 按原文长度估一楼的高度（只为了占位，滚动条少跳一点；估不准没关系，补的时候会稳住视野） */
function estimateHeight(msg) {
    const known = knownHeights.get(msg);
    if (known) return known;
    const text = String(msg?.content ?? '');
    let breaks = 0;
    for (let at = text.indexOf('\n'); at >= 0 && breaks < 100; at = text.indexOf('\n', at + 1)) breaks++;
    return Math.round(Math.min(1600, 52 + 22 * (Math.ceil(text.length / charsPerLine) + breaks * 0.35)));   // 默认字号 14px、行高约 22px
}
let charsPerLine = 24;   // 一行大约多少个汉字（lazyFloorCount 每次按窗口宽度算一次）

/** 从空的聊天区画起：前面多少楼先只放空壳（0 = 全部立刻画） */
function lazyFloorCount() {
    const n = state.chat.length;
    if (n <= LAZY_MIN || typeof IntersectionObserver !== 'function' || eagerFloorsOn()) return 0;
    // 窗口宽高只在这里读一次：读 innerWidth / innerHeight 会让浏览器当场把页面排版一遍，每楼读一次的话几百楼就是好几秒（实测）
    const wide = innerWidth, screens = innerHeight * EAGER_SCREENS;
    charsPerLine = Math.max(12, Math.floor((Math.min(wide, 900) - 50) / 14));
    let i = n - 1, tall = 0;
    while (i > 0 && tall < screens) tall += estimateHeight(state.chat[--i]);
    return i;
}

function markPending(row, i, msg) {
    row.classList.add('mes-pending');
    row.style.boxSizing = 'border-box';   // 按边框盒算，和 noteFloorHeights 记的 offsetHeight 对得上
    row.style.minHeight = `${estimateHeight(msg)}px`;
    pendingRows.set(row, i);
}
function forgetPending(row) {
    if (!pendingRows.delete(row)) return;
    nearRows.delete(row);
    floorIO?.unobserve(row);
}
/** 空壳 → 平常的一楼（还没画内容，调用方接着 paintFloor） */
function unmarkPending(row, i, epoch) {
    forgetPending(row);
    row.classList.remove('mes-pending');
    row.style.minHeight = row.style.boxSizing = '';
    if (!row.getAttribute('style')) row.removeAttribute('style');
    addFoot(row, i, epoch);
}

/** 视野里（不含余量）的行。行是从上到下排的，所以二分找第一个，不用逐个量 */
function rowsInView(box) {
    const b = box.getBoundingClientRect(), rows = box.children;
    if (!b.height) return [];   // 聊天区没排版（藏着）
    let lo = 0, hi = rows.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid].getBoundingClientRect().bottom > b.top) hi = mid; else lo = mid + 1; }
    const out = [];
    for (; lo < rows.length && rows[lo].getBoundingClientRect().top < b.bottom; lo++) out.push(rows[lo]);
    return out;
}

/**
 * 做一次会改变楼层高度的 write()，并让眼前的内容不动：拿视野里第一个已经画好的楼（没有就第一个）当参照，前后量它的位置，差多少补多少。
 * 浏览器自己的滚动锚定可能已经补了一部分（排版时就补上了，量后一次位置时已经算在内），我们只补剩下的，同 render.js flushFrameHeights。
 */
function keepView(box, write) {
    const rows = rowsInView(box);
    const anchor = rows.find(r => !pendingRows.has(r)) ?? rows[0];
    if (!anchor) { write(); return; }
    const top0 = box.scrollTop, height0 = box.scrollHeight, at0 = anchor.getBoundingClientRect().top;
    write();
    const rest = anchor.getBoundingClientRect().top - at0;
    if (Math.abs(rest) >= 1) box.scrollTop += rest;
    const moved = box.scrollTop - top0;
    shiftTotal += moved;
    // 「跟随」判断用的上一次位置一起挪：不然补楼让 scrollTop 变小会被当成用户往上滚
    lastTop += moved;
    lastHeight += box.scrollHeight - height0;
}

/** 把这些行的内容补上。budget（毫秒）：到点就停（至少补一楼）。返回补了几楼 */
function drawRows(rows, budget = Infinity) {
    const box = $('#chat');
    const todo = rows.filter(r => pendingRows.has(r) && r.parentElement === box && state.chat[pendingRows.get(r)]);
    if (!todo.length) return 0;
    const epoch = persist.epoch, host = frameHostFor(epoch), t0 = performance.now(), done = [];
    keepView(box, () => quietly(() => {
        for (const row of todo) {
            const i = pendingRows.get(row);
            unmarkPending(row, i, epoch);
            try { paintFloor(row, i, epoch, host); } catch (e) { console.error(e); }
            done.push(i);
            if (performance.now() - t0 > budget) break;
        }
    }));
    floorsFilled(done, budget === Infinity);   // 这几楼上有划线的话重建高亮（highlight-ui.js）
    return done.length;
}

/** 第 i 楼的行，内容保证已经在（还没补就现在补）。没有这一楼 = null */
export function ensureFloorDrawn(i) {
    const row = $('#chat')?.children[i] ?? null;
    if (row && pendingRows.has(row)) drawRows([row]);
    return row;
}
/** 所有楼的内容现在就补齐 */
export function ensureAllDrawn() {
    if (pendingRows.size) drawRows([...pendingRows.keys()]);
}
/** 视野里还没补的楼现在就补（补完高度变了、又露出新的就接着补）。返回有没有补过 */
export function drawFloorsInView() {
    const box = $('#chat');
    let any = false;
    for (let k = 0; k < 30 && pendingRows.size; k++) {
        if (!drawRows(rowsInView(box).filter(r => pendingRows.has(r)))) break;
        any = true;
    }
    return any;
}
/** 要整个清空聊天区再重画之前调：记下每一楼现在的高度，重画出来的空壳按它占位，滚动位置不跑 */
export function noteFloorHeights() {
    const rows = $('#chat')?.children ?? [];
    if (rows.length <= LAZY_MIN || eagerFloorsOn()) return;
    for (let i = 0; i < rows.length; i++) if (state.chat[i]) knownHeights.set(state.chat[i], rows[i].offsetHeight);
}

/** 整页重画放了一批新的空壳：挂观察器（滚到附近就补），并开始在空闲时从下往上补 */
function startFilling(box) {
    watchChatScroll(box);
    floorIO?.disconnect();   // 上一批的行已经不在页面上了
    nearRows.clear();
    floorIO = new IntersectionObserver(es => {
        for (const e of es) { if (e.isIntersecting && pendingRows.has(e.target)) nearRows.add(e.target); else nearRows.delete(e.target); }
        drawNear();
    }, { root: box, rootMargin: NEAR_MARGIN });
    for (const row of pendingRows.keys()) floorIO.observe(row);
    if (filling) return;     // 补楼的循环已经在转，它每一批都现看还剩哪些
    filling = true;
    scheduleFill(120);       // 让刚进来的这一屏先画出来
}

/** 还没补的行，从下往上（pendingRows 是按楼层号从小到大放进去的）；已经不在页面上的不算 */
const pendingUp = (box, from = pendingRows.keys()) => [...from].filter(r => pendingRows.has(r) && r.parentElement === box).sort((a, b) => pendingRows.get(b) - pendingRows.get(a));

/** 余量里的：先补眼前的，再从下往上一批批补 */
function drawNear() {
    if (nearTimer) return;
    drawFloorsInView();
    const rows = pendingUp($('#chat'), nearRows);
    if (drawRows(rows, BATCH_MS) < rows.length) nearTimer = setTimeout(() => { nearTimer = 0; drawNear(); }, 0);
}

function scheduleFill(ms) {
    setTimeout(() => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(fillSome, { timeout: 1000 });
        else fillSome();
    }, ms);
}
/**
 * 空闲时补一批（从下往上）。分两步轮着来：先把 PREPARE_ROWS 楼的 HTML 算好（正则、Markdown、净化；不碰页面，随时能停），再一批批放进页面。
 * 为什么分开：往聊天区里放一次东西，浏览器就要把样式重算、排版一遍（250 楼、CPU 降速 4 倍时约 50ms），这笔钱和放几楼关系不大；
 * 算 HTML 不用付它。两步混着做的话每次只来得及补两三楼，放的次数多得多
 */
function fillSome() {
    if (pendingRows.size && (ui.busy || ui.switching || performance.now() - lastUserAct < QUIET_MS)) return scheduleFill(200);   // 用户在动 / 正在生成：让路
    const todo = pendingUp($('#chat'));
    if (!todo.length) { filling = false; pendingRows.clear(); return; }   // 补完了（表里还有剩的话，都是已经不在页面上的）
    const raw = todo.slice(0, PREPARE_ROWS).filter(r => !prepared.has(r));
    // 正在往页面里放的那一组放完之前不去算新的（不然每放几楼就停下来算几楼，又变回零碎地放）
    if (raw.length && !(placing && prepared.has(todo[0]))) {
        placing = false;
        const t0 = performance.now();
        for (const row of raw) {
            const i = pendingRows.get(row);
            // 和 paintBody 同样的两步；这时算的只是备着，真画的时候文字对不上（被改过、正则里有随机内容）就按新的重算
            try { const text = displayText(state.chat[i], i); prepared.set(row, { text, html: formatMessage(text) }); } catch { prepared.set(row, null); }
            if (performance.now() - t0 > BATCH_MS) break;
        }
    } else {
        placing = true;
        drawRows(todo.filter(r => prepared.has(r)), PLACE_MS);
    }
    scheduleFill(0);
}

/**
 * 画第 i 楼的正文（思考折叠块 + .mes_text）。renderChat 每楼走这里；旧楼层的候选查看器（peekSwipe）切换时只对那一楼调它。
 * 正在查看别的候选时，画的是那个候选：拿一个「只换了 content」的浅拷贝走同一套显示管线（思维链拆分、显示正则、前端卡），state.chat 里的消息一个字不动
 */
function paintBody(row, i, host = frameHostFor(persist.epoch)) {
    const msg = state.chat[i];
    const pk = peekState(i);
    const shown = pk ? { ...msg, content: pk.text } : msg;
    // 回复开头的思考：拆出来画成 .mes_text 上方收起的折叠块（reasoning-block.js；规则 pipeline.js displaySplit）。正在流式的楼由 generateReply 自己画。
    // 放在下面「显示内容没变就不动」之前：只改了思考、正文没变时也要更新折叠块
    if (!row.classList.contains('streaming')) {
        try { paintReasoning($('.mes_block', row), displaySplit(shown)); } catch (e) { console.error(e); }
    }
    let text;
    try { text = displayText(shown, i); } catch (e) { console.error(e); text = shown.content; }
    if (ui.rendered.get(i) === text) return;   // 显示内容没变就不动，iframe 不用重建（查看的候选和选中的显示一样时也不重建）
    ui.rendered.set(i, text);
    const body = $('.mes_text', row);
    try {
        // 前端卡 iframe 晚建（render.js「前端卡 iframe 晚建」）：最后一楼立刻建（绝大多数卡只关心最新一楼；刚收到的回复 / 流式收尾都是最后一楼），
        // 别的楼先放占位、滚到附近才建
        const ready = prepared.get(row);   // 晚补的楼：空闲时已经算好了 HTML（fillSome），文字没变就直接用
        prepared.delete(row);
        mountMessage(body, ready?.text === text ? ready.html : formatMessage(text), { messageId: i, host, eager: i === state.chat.length - 1 });
        decorateGuideButtons(body);   // 说明书卡的带路 / 翻页按钮：补上公共按钮样子、按名单重写字（ui/guide-nav.js）；别的卡什么都不做
    } catch (e) {
        console.error(e);
        body.textContent = text;
    }
}

// ───────────────────────────── 旧楼层的候选查看器（只读） ─────────────────────────────
// 最后一楼的箭头是真的换候选（swipe()：改 swipe_id、作废记忆、落盘、发 MESSAGE_SWIPED）。更早的楼只能「看看当时别的回答」：
// 名字行里名字后面一个小的「◀ 2/3 ▶」（.mes_peek），点了这一楼【只是显示】成那个候选，别的一概不碰——
//   · 查看状态只在下面这个 Map 里（楼号 → {epoch, msg, k}），不写存储、不改 state.chat 的任何字段、不 save()、不作废记忆、
//     不动变量 / MVU、不建档、不发任何酒馆事件；拼装预览和发给模型的都还是存档里选中的那个（它们只读 state.chat）。
//   · 刷新页面（Map 没了）、切存档（epoch 变了）、整页重画（行是新建的，renderChat 里删掉）、这一楼的消息对象换了 / 成了最后一楼 /
//     候选数变了到越界：一律回到选中的候选（peekState 发现对不上就删）。
//   · 只给「≥ 2 个候选、不是最后一楼的回复楼」画（canPeek）；第 0 楼（开场白）聊过之后也画，翻的是卡里别的开场白（peekCands）；编辑中 / 流式中的楼不画。别的楼一个节点都不多。
//   · 查看别的候选时：编辑先回到选中的候选再进编辑框（editMessage）；这一楼的划线不画、也不能新划（行上 class mes-peeking，
//     highlight-ui.js viewOf 认它——划线的位置是按选中候选的原文算的）；隐藏 / 删楼照常（不依赖显示的内容）；
//     「分支」把正在看的候选带进新存档（branchChat 的 swipe 参数，见 archive.js）。
// 聊天内搜索、Clippings 原貌都只读 state.chat，照旧只认选中的候选。
const peeks = new Map();

/** 第 i 楼能不能挂查看器：不是第 0 楼、不是最后一楼、是回复、≥ 2 个候选 */
function canPeek(i) {
    const msg = state.chat[i];
    if (!msg || msg.role !== 'assistant') return false;
    if (i === 0) return Boolean(peekCands(0));   // 第 0 楼（开场白）：见下面 peekCands
    return i < state.chat.length - 1 && (readSwipes(msg)?.swipes.length ?? 0) >= 2;
}

/**
 * 第 i 楼的候选：{texts, id, cardIdx}（texts = 所有候选的文字，id = 存档里【真正的那个】的下标；cardIdx 只有第 0 楼按卡的开场白排的才有，
 * 每个候选对应卡里第几个开场白、-1 = 卡里没有）。不能挂查看器 = null。
 *   - 第 i > 0 楼：消息自己存的候选（readSwipes）。
 *   - 第 0 楼：消息自己存了 ≥ 2 个候选（酒馆的 jsonl 把所有开场白存在第 0 楼的 swipes 里）就照这个，同上；
 *     否则按这张卡的开场白（first_mes + alternate_greetings 去掉空的，和 startChat / setGreetingAt 同一种数法）：每个都过和 setGreetingAt 同一套
 *     「宏替换 → 永久正则」（宏用变量的【副本】，写变量的宏不会落到真变量上），和真正的那个（msg.content）相同的那个就是「真正的」；
 *     一个都对不上（用户改过字 / 导入的聊天）= [真正的那个, ...卡里全部]，真正的排第一。
 *     只在「聊过的存档」出现：archive.js greetingPager 还认为能翻（草稿 / 没动过、只有开场白一楼）时是真的换开场白的箭头，这里返回 null，两套控件不同时出现。
 *     第 0 楼不是角色的回复（用户消息 / 不是用开场白建的、名字也不是这张卡）、卡只有一个开场白也是 null。
 */
function peekCands(i) {
    const msg = state.chat[i];
    const s = readSwipes(msg);
    if (i > 0 || (s && s.swipes.length >= 2)) return s ? { texts: s.swipes, id: s.id } : null;
    if (!persist.cardId || !state.card || greetingPager()) return null;
    const c = card();
    if (!persist.chatMeta?.greeting && msg.name !== c.name) return null;
    const list = [c.firstMes, ...(c.alternateGreetings ?? [])].filter(Boolean);
    if (list.length < 2) return null;
    const ctx = macroContext([], structuredClone(state.variables));
    const texts = list.map(g => { try { return permanentRegex(substitute(g, ctx), 'assistant'); } catch { return g; } });
    const want = persist.chatMeta?.greeting?.index;
    let id = Number.isInteger(want) && texts[want] === msg.content ? want : texts.indexOf(msg.content);
    if (id >= 0) return { texts, id, cardIdx: texts.map((_, k) => k) };
    return { texts: [msg.content ?? '', ...texts], id: 0, cardIdx: [-1, ...texts.map((_, k) => k)] };
}

/** 第 i 楼现在正在看的别的候选：{k, n, text}；没在看（或查看状态已经对不上，顺手删掉）= null */
function peekState(i) {
    const p = peeks.get(i);
    if (!p) return null;
    const msg = state.chat[i];
    const s = canPeek(i) ? peekCands(i) : null;
    if (p.epoch !== persist.epoch || p.msg !== msg || p.base !== msg.content || !s || p.k >= s.texts.length || p.k === s.id || typeof s.texts[p.k] !== 'string') {
        peeks.delete(i);
        return null;
    }
    return { k: p.k, n: s.texts.length, text: s.texts[p.k], cardIdx: s.cardIdx?.[p.k] };
}

/** 第 i 楼正在看的候选下标（给「分支」用，只给消息自己存的候选）；没在看别的候选 / 看的是卡里的开场白 = null */
export function peekedSwipe(i) {
    const pk = peekState(i);
    return pk && !(i === 0 && peekCands(0)?.cardIdx) ? pk.k : null;
}

/** 第 0 楼正在看卡里的开场白（不是消息自己存的候选）时：{text, index}（index = 卡里第几个开场白）；给「分支」用。没在看 = null */
export function peekedGreeting(i) {
    const pk = i === 0 ? peekState(0) : null;
    return pk && pk.cardIdx >= 0 ? { text: pk.text, index: pk.cardIdx } : null;
}

/**
 * 说明书卡的翻页按钮在聊过的存档里：第 0 楼临时翻到卡里第 index 个开场白（只是看，和点查看器的箭头一样），展开、滚进视野。
 * 做到了（或者本来就是它）= true；这一楼挂不了查看器 / index 对不上 = false
 */
export function peekGreetingAt(index) {
    const row = ensureFloorDrawn(0);
    if (!row || !canPeek(0) || row.classList.contains('editing') || row.classList.contains('streaming')) return false;
    const s = peekCands(0);
    const k = s?.cardIdx ? s.cardIdx.indexOf(index) : -1;
    if (k < 0) return false;
    if (k === s.id) peeks.delete(0); else peeks.set(0, { epoch: persist.epoch, msg: state.chat[0], base: state.chat[0].content, k });
    if (row.classList.contains('mes-folded')) toggleFold(row);
    updatePeekControl(row, 0, persist.epoch);
    paintBody(row, 0);
    chatChanged();
    repaintHighlights();
    row.scrollIntoView({ block: 'start' });
    drawFloorsInView();   // 长存档一下跳到顶上：露出来的别的楼也补上
    return true;
}

/** 名字行里的查看器：该有就建（只建一次）、按状态更新；不该有就拿掉。行上的 mes-peeking 跟着「是不是正在看别的候选」 */
const peekBoxes = new WeakMap();   // 行 → 它的查看器节点（不用每次重画都在整楼里 querySelector；没有查看器的楼只多一次 canPeek）
function updatePeekControl(row, i, epoch) {
    let box = peekBoxes.get(row);
    const show = canPeek(i) && !row.classList.contains('editing') && !row.classList.contains('streaming');
    const pk = show ? peekState(i) : null;
    if (!show) peeks.delete(i);
    if (!show && !box) return;
    row.classList.toggle('mes-peeking', Boolean(pk));
    $('.mes_head', row).classList.toggle('smalltalk-has-peek', show);   // 折叠后名字行分两行的样式认它（style.css）
    if (!show) { box.remove(); peekBoxes.delete(row); return; }
    if (!box) {
        // 箭头画法和最后一楼的候选箭头一样（ghost 按钮 + ◀ ▶）
        box = h('span', { class: 'mes_peek' },
            h('button', { class: 'ghost', type: 'button', 'data-fk': 'peek-prev', title: '看上一个候选（只是查看，存档不变）', 'aria-label': '看上一个候选', onclick: () => peekSwipe(i, -1, epoch) }, '◀'),
            h('span', { class: 'mes_peek_count', 'data-fk': 'peek-count' }),
            h('button', { class: 'ghost', type: 'button', 'data-fk': 'peek-next', 'aria-label': '看下一个候选', onclick: () => peekSwipe(i, 1, epoch) }, '▶'));
        $('.mes_hidden_tag', row).after(box);   // 名字（和楼层号、「已隐藏」）后面，折叠时右边是操作图标
        peekBoxes.set(row, box);
    }
    const s = peekCands(i);
    const n = s.texts.length, at = pk ? pk.k : s.id;
    const counter = $('.mes_peek_count', box);
    counter.textContent = `${at + 1}/${n}`;
    box.classList.toggle('peeking', Boolean(pk));
    counter.title = pk ? `只是查看，存档没变（存档里选中的是第 ${s.id + 1} 个）` : `第 ${at + 1} 个候选（存档里选中的就是它）`;
    // 到头的规矩和最后一楼的箭头一样：左箭头第一个时绕回最后一个；右箭头到最后一个就停，隐藏的楼绕回第一个
    const hid = isHidden(state.chat[i]);
    const next = $('[data-fk="peek-next"]', box);
    next.disabled = !hid && at >= n - 1;
    next.title = hid ? '看下一个候选（这一楼已隐藏：到最后一个时绕回第一个；只是查看，存档不变）' : '看下一个候选（只是查看，存档不变）';
}

/**
 * 点查看器的箭头：第 i 楼改成显示上 / 下一个候选（只改显示，见上面小节头）。折叠着就顺便展开。只重画这一楼和划线。
 * 生成中 / 只读标签页照常能用（什么都不写）；切走了的旧存档的按钮、编辑中 / 流式中的楼不动。
 */
export function peekSwipe(i, dir, epoch) {
    if (!stillCurrent(epoch) || !canPeek(i)) return;
    const row = ensureFloorDrawn(i);
    if (!row || row.classList.contains('editing') || row.classList.contains('streaming')) return;
    const msg = state.chat[i];
    const s = peekCands(i);
    const n = s.texts.length;
    let to = (peekState(i)?.k ?? s.id) + dir;
    if (to < 0) to = n - 1;
    if (to >= n) { if (!isHidden(msg)) return; to = 0; }
    if (to === s.id) peeks.delete(i); else peeks.set(i, { epoch: persist.epoch, msg, base: msg.content, k: to });
    if (row.classList.contains('mes-folded')) toggleFold(row);
    updatePeekControl(row, i, epoch);
    paintBody(row, i);
    chatChanged();         // 搜索栏开着的话：这一楼的 DOM 换了，按原文重新标一遍
    repaintHighlights();   // 这一楼的划线：看别的候选时不画，切回选中的再画
}

/** 一张卡都没有、也还没聊过：聊天区显示「怎么开始」的引导（顶栏的导入按钮没了，得告诉用户入口在哪） */
function renderChatEmpty() {
    const el = $('#chat-empty');
    if (el) el.hidden = Boolean(state.card) || state.chat.length > 0;
}

/**
 * 聊天区顶上的提示条（以前还带「N 楼」，现在只在有提示时出现）。最近一次拼装（预览或发送）有楼层因为上下文上限没发时，后面跟一句提示：
 * 常驻、不弹窗，但用户一眼能看到历史被截了（详情在「拼装」页）。
 */
export function renderChatInfo() {
    const el = $('#chat-info');
    if (!el) return;
    const b = ui.preview?.budget;
    const note = b?.droppedCount
        ? h('span', { class: 'budget-note', title: `超出上下文上限（${b.limit} token，估算），这次第 ${b.droppedFrom}–${b.droppedTo} 楼没发给模型；聊天记录本身没删。详情见右侧「拼装」页。` },
            b.keptCount ? ` · 最早的 ${b.droppedCount} 楼超出上限没发` : ' · 超出上限：这次一楼都没发')
        : null;
    // 隐藏楼层不在这里说（2026-12-11 用户定：以前这里有「· 有 N 楼已隐藏，不会发给模型［全部取消隐藏］」，整句连按钮删掉）。
    // 隐藏的楼自己变淡、带「已隐藏」字样就够了；取消隐藏靠各楼的眼睛按钮和「隐藏以上所有」的开关。拼装页的日志里照旧有一句小结（pipeline.js）
    // 楼数不在这里了（挪到「存档」页每个存档那一行）；这一条只在有提示要说时才出现，平时整条隐藏，聊天区顶上就没有多余的一行
    const parts = note ? [note] : [];
    el.hidden = !parts.length;
    el.replaceChildren(...parts);
}

// ───────────────────────────── 隐藏楼层 ─────────────────────────────
// 对照酒馆 1.19：
//   - 数据：消息上的 is_system = true（scripts/chats.js hideChatMessageRange）。我们存成 ChatMessage.hidden（types.js），
//     导入导出时和 is_system 互转（chatfile.js 文件头）。
//   - 入口：每楼的眼睛按钮（.mes_hide / .mes_unhide，chats.js initChatUtilities）、/hide /unhide [楼层号或 a-b 范围]
//     （slash-commands.js hideMessageCallback，不带参数 = 最后一楼）。任何一楼都能隐藏，包括第 0 楼开场白。
//     我们没有斜杠命令输入框，所以把最常用的「整段隐藏很早的剧情」做成每楼的「隐藏以上所有」（= /hide 0-N；以上全隐藏着时再点 = /unhide 0-N）。
//     （以前聊天区顶上还有「全部取消隐藏」，2026-12-11 跟那句提示一起删了。）
//   - 显示：酒馆给 .mes 加 is_system="true"，出现幽灵图标，头像变灰（style.css .mes[is_system="true"] .avatar）；内容照常显示。
//     我们整楼变淡 + 「已隐藏」字样（style.css 末尾「隐藏楼层」一块）。
//   - 不发给模型、不算深度、不进世界书扫描：见 pipeline.js computePrompt 第 0 步。
//   - 外置记忆（memory-fold.js 文件头「隐藏楼层」，2026-12-11）：隐藏的回复，它的摘要和记忆表格改动也不发；但只在输出时过滤——
//     setHidden 只改标记，摘要、合并段、表格改动一个字都不动，取消隐藏就原样回来，不重压。
// 拦截：和编辑 / 删除一样，正在生成、正在切换存档（旧存档的按钮）时不生效；另外恢复备份中、已停止保存、只读标签页时拒绝并说明。
// （编辑 / 删除在只读标签页里目前是「改了但不保存」，没有拒绝；隐藏照任务要求拒绝。）

/**
 * 现在能不能隐藏 / 取消隐藏：能就返回 null；旧存档的按钮返回 ''（静默不做，同编辑）；其余返回拒绝的原因。
 * 和前端卡改聊天的接口（frame-host.js writeBlocked）是同一套条件（chatWriteBlocked），只是拒绝原因的说法不同
 */
export function hideBlocked(epoch = persist.epoch) {
    return chatWriteBlocked(epoch, '隐藏或取消隐藏');
}

/**
 * 现在能不能从「界面按钮以外」的入口改聊天内容（前端卡的 setChatMessages / createChatMessages / deleteChatMessages、
 * 斜杠命令 /send /trigger，见 frame-host.js）：能就返回 null；旧存档 / 正在切换返回 ''；其余返回拒绝的原因。
 * 条件和隐藏一样：正在生成（generateReply 手里拿着占位那一楼的对象和楼层号，中途插楼删楼会让它把回复写错地方）、
 * 正在恢复备份、已停止保存、只读标签页。
 * @param {number} [epoch]
 * @param {string} [action]  拒绝原因里「不能 / 等这次结束再」后面的动作
 */
export function chatWriteBlocked(epoch = persist.epoch, action = '改聊天记录') {
    if (!stillCurrent(epoch)) return '';
    if (ui.busy) return `正在生成回复，等这次结束再${action}`;
    if (restoreActive()) return '正在恢复，请稍等';
    if (persist.stopped) return STOPPED_TEXT;
    if (persist.readOnly) return `这个标签页是只读的（见页面顶上的说明），不能${action}`;
    return null;
}

/** 真正改数据：setHidden（memory-fold.js）只改标记；然后存盘、重画（「记忆」页跟着重画：隐藏的回复那一行标「摘要不发」）。成功不弹提示 */
function applyHidden(indexes, hide) {
    const { changed } = setHidden(state.chat, indexes, hide);
    if (!changed.length) return 0;
    ui.previewIsSent = false;
    save();
    renderAll();
    renderMemoryIfActive();
    // 隐藏不触发任何压缩请求。取消隐藏时，以前「整轮隐藏、还没压过」的轮变回待压缩，按正常流程排进队列（已有摘要的什么都不发）。
    // 只在真的有待压缩的轮时才踢队列：取消隐藏可能让一组回复凑够了「每 x 条」，但合并不因为点了取消隐藏就马上发，
    // 等下一次本来就会跑队列的时机（memory-fold.js 文件头「什么时候合并」）。有待压缩的轮时队列压完会顺带看合并，那是正常节奏
    if (!hide && state.chat.some((_, k) => turnPending(state.chat, k))) setTimeout(ensureMemories, 0);
    return changed.length;
}

/** 每楼的「隐藏 / 取消隐藏」 */
export function toggleHidden(i, epoch = persist.epoch) {
    const why = hideBlocked(epoch);
    if (why !== null) { if (why) toast(why, 'error'); return; }
    if (!state.chat[i]) return;
    applyHidden([i], !isHidden(state.chat[i]));
}

/**
 * 「隐藏以上所有」是个开关（按钮的图标跟着状态变，见 renderChat）：
 *   - 第 0..i 楼里还有没隐藏的：把它们全部隐藏（= 酒馆 /hide 0-i）。不止一楼时先确认，说清楚几楼。
 *   - 第 0..i 楼已经全都隐藏着：取消隐藏这些楼（= 酒馆 /unhide 0-i）。确认的规矩和隐藏一样：不止一楼时先确认。
 * 成功时不弹提示（2026-12-11 用户定：楼层自己变淡 / 变回来、按钮换图标就够了）；被拒绝（只读、生成中……）照旧报错。
 */
export async function hideUpTo(i, epoch = persist.epoch) {
    const why = hideBlocked(epoch);
    if (why !== null) { if (why) toast(why, 'error'); return; }
    const upto = () => { const t = []; for (let k = 0; k <= i && k < state.chat.length; k++) t.push(k); return t; };
    if (upto().length && upto().every(k => isHidden(state.chat[k]))) return unhideUpTo(i, epoch);
    const notHidden = () => upto().filter(k => !isHidden(state.chat[k]));
    let todo = notHidden();
    if (!todo.length) return;
    if (todo.length > 1) {
        if (!await confirmBox(`隐藏第 0–${i} 楼？其中还没隐藏的有 ${todo.length} 楼。\n隐藏的楼留在记录里、能看能改，只是不再发给模型；随时可以取消隐藏。`, { title: '隐藏楼层' })) return;
        // 确认框开着的时候可能切了存档 / 开始生成 / 变只读：重新判断；要隐藏的楼也按现在的聊天重新数（确认的是「第 0–i 楼」这个范围）
        const w = hideBlocked(epoch);
        if (w !== null) { if (w) toast(w, 'error'); return; }
        todo = notHidden();
        if (!todo.length) return;
    }
    applyHidden(todo, true);
}

/** 「隐藏以上所有」在第 0..i 楼全都隐藏着时点：取消隐藏这些楼。不止一楼时先确认；确认后按现在的状态重新判断、重新数 */
async function unhideUpTo(i, epoch) {
    const hiddenNow = () => { const t = []; for (let k = 0; k <= i && k < state.chat.length; k++) if (isHidden(state.chat[k])) t.push(k); return t; };
    let todo = hiddenNow();
    if (!todo.length) return;
    if (todo.length > 1) {
        if (!await confirmBox(`取消隐藏第 0–${i} 楼？共 ${todo.length} 楼，它们会重新发给模型。`, { title: '取消隐藏' })) return;
        const w = hideBlocked(epoch);
        if (w !== null) { if (w) toast(w, 'error'); return; }
        todo = hiddenNow();
        if (!todo.length) return;
    }
    applyHidden(todo, false);
}

/** 上一次真发送时有没有丢楼：只在「从不丢 → 开始丢」时弹一次提示，免得长聊天里每发一句都弹 */
let lastSendDropped = false;
function noticeBudget(prompt) {
    const b = prompt.budget;
    const dropping = Boolean(b?.droppedCount || b?.overflow);
    if (dropping && !lastSendDropped) {
        toast(b.keptCount && !b.overflow
            ? `超出上下文上限：这次最早的 ${b.droppedCount} 楼没发给模型（聊天记录没删，详情见「拼装」页）`
            : '超出上下文上限：这次聊天记录一楼都没发出去，见「拼装」页', b.keptCount && !b.overflow ? '' : 'error');
    }
    lastSendDropped = dropping;
}

// ── 生成中的「跟随」：只在用户本来就在底部时才把聊天区往下带（通行做法，和各聊天应用一致）──
// following = 用户现在是不是"贴着底部"。由 #chat 的 scroll 事件按位置维护（滚轮、触摸、拖滚动条、键盘翻页都会引起滚动，不必逐个监听输入事件）：
// 滚到离底 FOLLOW_SLACK 像素以内 = 跟随，往上翻远了 = 不跟随。程序自己滚到底之后位置就在底部，事件里算出来仍是"跟随"，不会误判。
// 判断用的是"内容变高之前"的状态（事件里存的 / lastTop 比较），不是变高之后现量：一个片段可能一下子长出一屏，现量会把在底部的人误判成"不在底部"。
const FOLLOW_SLACK = 80;
let following = true;
// lastTop / lastHeight：上一次"确认过位置"（程序滚到底 / scroll 事件）时的 scrollTop 和 scrollHeight。
// 之后 scrollTop 变小了 = 用户往上滚过、事件还没派发（内容变高不会让 scrollTop 变小）；用 lastHeight 量"变高之前"离底多远。
let lastTop = 0, lastHeight = 0;
let watchedBox = null;
const nearEnd = box => box.scrollHeight - box.scrollTop - box.clientHeight <= FOLLOW_SLACK;
function watchChatScroll(box) {
    if (watchedBox === box) return;
    watchedBox = box;
    box.addEventListener('scroll', () => {
        // 程序刚滚到底（scrollChatToEnd / followChatToEnd）时 scroll 事件要等下一帧才派发，那时新一楼的占位可能已经长出来了：位置没变（还是程序设的 lastTop）
        // 就说明不是用户动的，不能按"现在离底多远"改判成不跟随（否则刚发完消息、占位楼一出现就丢了跟随；每楼的脚注行常驻后占位楼更高，这个问题才露出来）
        if (box.scrollTop !== lastTop) {
            following = nearEnd(box); lastTop = box.scrollTop; lastHeight = box.scrollHeight;
            lastUserAct = performance.now();
        }
        // 长存档里滚到还没补内容的楼：当场补（scroll 事件在画这一帧之前派发，所以看不到空白；正常翻时观察器的余量已经提前补好了，这里是空操作）
        if (pendingRows.size) drawFloorsInView();
    }, { passive: true });
    // 用户在动：空闲补楼让路（fillSome）
    const act = () => { lastUserAct = performance.now(); };
    for (const t of ['touchstart', 'touchmove', 'wheel']) box.addEventListener(t, act, { passive: true });
    for (const t of ['input', 'keydown', 'compositionupdate']) document.addEventListener(t, act, { passive: true, capture: true });
}

/** 明确的定位动作（发送、切存档、编辑 / 删楼之后、刚打开页面）：无条件滚到底，并恢复跟随 */
export function scrollChatToEnd() {
    const box = $('#chat');
    watchChatScroll(box);
    following = true;
    // scrollHeight 只读一次（读它会强制排版；改 scrollTop 不改变内容高度，后面不必再读一遍）
    let sh = box.scrollHeight;
    box.scrollTop = sh;
    lastTop = box.scrollTop; lastHeight = sh;
    // 长存档：视野里还有没补内容的楼（估高估大了）就补上，再贴一次底
    if (pendingRows.size && drawFloorsInView()) { sh = box.scrollHeight; box.scrollTop = sh; lastTop = box.scrollTop; lastHeight = sh; }
    // 进存档 / 刷新 / 发送后停在底部：视野里还没建的前端卡（最后一楼之外的那几楼）同步建出来，不等观察器下一帧的回调晚一拍
    buildFramesInView(box);
}

/** 生成过程中内容变高之后的补滚（流式片段、收尾重画）：用户不在底部就什么都不做 */
function followChatToEnd() {
    const box = $('#chat');
    watchChatScroll(box);
    // scroll 事件要等下一帧才派发；用户刚往上滚、事件还没到时，靠 scrollTop 比上次程序滚到的位置小来发现
    if (box.scrollTop < lastTop - 2) following = lastHeight - box.scrollTop - box.clientHeight <= FOLLOW_SLACK;
    if (!following) return;
    box.scrollTop = box.scrollHeight;
    lastTop = box.scrollTop; lastHeight = box.scrollHeight;
}

/** 这个操作还作数吗：不在切换中，而且发起时的存档还是当前存档 */
const stillCurrent = epoch => !ui.switching && (epoch === undefined || epoch === persist.epoch);

/**
 * 把第 i 楼的原文改成 text：编辑消息（下面的 editMessage）和「拼装」页就地编辑（prompt-edit.js）共用这一条路。
 * 只改 state，不存盘、不重画（调用方接着做）。
 */
function applyMessageEdit(i, text) {
    const before = state.chat[i].content;
    state.chat[i].content = permanentRegex(text, state.chat[i].role, true);
    syncSwipeSlot(state.chat[i]);   // 改的是当前这个候选（酒馆 messageEditDone：mes.swipes[mes.swipe_id] = text）
    // 原文改了：外置记忆【不作废、不重压、不发请求】（2026-11-29 用户定），这一轮已经压好的话只打一个「原文改过」的标记，
    // 改的是回复就打在它自己身上，改的是用户输入就打在紧跟着的那条回复上（memory-fold.js markTurnEdited、文件头「原文改过」）。
    // 想更新摘要，到「记忆」页改那一行或点「重压」。合并段也不动。
    // 也不再 setTimeout(ensureMemories)：编辑不改 memory / memoryError / 合并段 / 隐藏，没有任何一轮会因此变成「待压缩」。
    // 没改内容就点了保存：什么都不做（不打标记）
    if (state.chat[i].content !== before) {
        markTurnEdited(state.chat, i);
        // 划线跟着改：改动段之前的不动、之后的平移、交叠的删掉（highlight.js shiftAfterEdit）。新旧原文只在这一刻都在
        highlightsAfterEdit(i, before, state.chat[i].content);
        // 用 MVU 的存档：从这一楼起按新原文重算状态（和真 MVU 有意不同，见 ui/mvu-sync.js mvuEdited），和这次编辑同一次落盘
        mvuEdited(i);
    }
}

/**
 * 「拼装」页就地改第 i 楼（prompt-edit.js）：和编辑消息的「保存」一样——改原文、候选同步、记忆打「原文改过」，然后存盘、重画。
 * 拦截条件由调用方先判断（chatWriteBlocked）。i 不是现有的楼时什么都不做，返回 false。
 */
export function editMessageText(i, text) {
    if (!state.chat[i]) return false;
    applyMessageEdit(i, text);
    ensureFloorDrawn(i);   // 「拼装」页改的可能是还没补内容的旧楼：发 MESSAGE_UPDATED 时这一楼要已经画着
    ui.rendered.delete(i);
    save();
    // 酒馆 messageEditDone（~8405 / ~8431）：保存编辑先发 MESSAGE_EDITED(楼层号)，重画完再发 MESSAGE_UPDATED(楼层号)；内容没变也发。
    // 放在这里，聊天里的「保存」和拼装页就地改楼层两条路都会发给脚本
    emitTavernEvent('message_edited', i);
    renderAll();
    emitTavernEvent('message_updated', i);
    return true;
}

// ───────────────────────────── 还没聊过时编辑开场白 = 改卡（2026-12-20，用户定的） ─────────────────────────────
// 聊天只有开场白一楼、草稿且 draftPristine 或没动过的旧存档（= archive.js greetingPager(1) 不是 null，1 个开场白的卡也算），
// 这时点第 0 楼的「编辑」改的是【卡里那一条开场白本身】，不是这一楼：
//   - 编辑框里是卡里的原文（带 {{user}} / {{char}} 等宏）。第 0 楼存的是 startChat 宏替换 + 永久正则之后的样子，
//     直接把楼层文字写回卡会把用户名烤进卡里，所以不拿楼层文字；
//   - 保存 = 改卡（../card-writer.js setGreetings，写卡页 / 卡设页同一个写法：firstMes 连 raw 一起改，备选只改 Card）+ save()
//     （卡记录、缩略图等派生键由存储层照常处理），然后第 0 楼按新开场白原地重建（同 setGreetingAt：宏替换 → 永久正则、MVU 重新初始化、
//     换「没动过」的基线），所以草稿仍是草稿、不建档，翻页器还在，翻走再翻回、点「新对话」都是改后的文字；
//   - 联动：这种楼上按定义没有摘要、划线、候选（draftPristine / untouched 都要求），所以不打「原文改过」、不挪划线；
//     脚本照编辑的规矩收到 MESSAGE_EDITED(0) / MESSAGE_UPDATED(0)，renderAll 推副本；显示用的正则照常在画的时候跑。
//   - 保存成空的：拒绝（空开场白会被过滤掉，下标全乱），编辑框留着；
//   - 拦截：生成中 / 恢复中 / 停止保存 / 只读照 chatWriteBlocked 拒绝并提示（草稿也拒：改的是卡，卡要落盘）；
//     打开编辑框之后聊过了、开场白列表在别处变了：不写，提示，编辑框留着让用户先把字复制走。
// 聊过的存档：编辑第 0 楼行为不变（只改这一楼，不碰卡）。

/** 现在编辑第 0 楼是不是「改卡」：是就返回 {slot（未过滤列表里的位置）, index（过滤后的下标）, raw（卡里那条的原文）}，否则 null */
function greetingEditTarget() {
    const pager = greetingPager(1);
    if (!pager) return null;
    const list = greetingList(card());
    const slot = slotOfFiltered(list, pager.index);
    if (slot === null) return null;
    return { slot, index: pager.index, raw: list[slot] };
}

/**
 * 「改卡」那条路的保存。成功返回 true（编辑框可以收起）；被拒返回 false（已提示，编辑框留着）。
 * @param {{slot: number, index: number, raw: string}} target  打开编辑框那一刻的 greetingEditTarget()
 * @param {string} text  编辑框里的原文
 */
function saveGreetingEdit(target, text, epoch) {
    const why = chatWriteBlocked(epoch, '改开场白');
    if (why) { toast(why, 'error'); return false; }
    if (text === '') { toast('开场白不能是空的：要删掉这一条，到「卡设」页里删', 'error'); return false; }
    const now = greetingEditTarget();
    if (!now || now.slot !== target.slot || now.raw !== target.raw) {
        toast(now ? '开场白在别处改过了，这次没有保存：先复制你写的字，取消后重新编辑' : '这个存档已经聊过了，这次没有保存：先复制你写的字，取消后重新编辑', 'error');
        return false;
    }
    const c = card();
    const list = greetingList(c);
    list[target.slot] = text;
    setGreetings(c, list);   // 卡和第 0 楼在下面同一次 save() 里落盘（草稿只写卡记录，不建档）
    // 第 0 楼按新开场白原地重建（槽位原来和现在都非空，过滤后的下标不变）
    const m = state.chat[0];
    m.content = permanentRegex(substitute(text, macroContext([], state.variables)), 'assistant');
    mvuGreeting();
    noteGreetingFlip(target.index);
    ui.rendered.delete(0);
    ui.previewIsSent = false;
    save();
    emitTavernEvent('message_edited', 0);
    renderAll();
    emitTavernEvent('message_updated', 0);
    return true;
}

export function editMessage(i, epoch = persist.epoch) {
    if (ui.busy || !stillCurrent(epoch)) return;
    const row = ensureFloorDrawn(i);
    if (!row) return;
    if (row.classList.contains('mes-folded')) toggleFold(row);   // 折叠着点的编辑：先展开，否则编辑框画在被藏起来的正文里，看不见
    // 正在用查看器看别的候选：先回到存档里选中的那个（编辑框里本来就是 state.chat[i].content = 选中的候选；保存 / 取消后整楼按选中的重画）
    const peeked = peeks.delete(i);
    row.classList.add('editing');
    updateSwipeControls(row, i);
    updatePeekControl(row, i, epoch);   // 编辑中不显示查看器
    if (peeked) { ui.rendered.delete(i); try { paintReasoning($('.mes_block', row), displaySplit(state.chat[i])); } catch (e) { console.error(e); } }   // 思考折叠块编辑中是藏着的，也先换回选中候选的
    const body = $('.mes_text', row);
    // 还没聊过的第 0 楼：改的是卡里那条开场白，编辑框里放卡里的原文（见上面「还没聊过时编辑开场白 = 改卡」）
    const greet = i === 0 ? greetingEditTarget() : null;
    const text = greet ? greet.raw : state.chat[i].content;
    const ta = h('textarea', { rows: Math.min(18, text.split('\n').length + 2) });
    ta.value = text;
    const done = (commit) => {
        row.classList.remove('editing');   // 先去掉：保存后的重画按「不在编辑中」画翻页器
        if (greet && commit) {
            // 被拒（空的 / 只读 / 聊过了……）：已提示，编辑框留着
            if (stillCurrent(epoch) && !saveGreetingEdit(greet, ta.value, epoch)) row.classList.add('editing');
            return;
        }
        if (!stillCurrent(epoch)) return;   // 编辑期间切换了存档：这次编辑作废，不能写进新存档的第 i 楼
        if (commit) { editMessageText(i, ta.value); return; }   // 保存：改原文、存盘、发事件、重画都在 editMessageText
        ui.rendered.delete(i);   // 取消：只重画，不发事件
        save();
        renderAll();
    };
    body.replaceChildren(h('div', { class: 'mes_edit' }, ta,
        h('div', { class: 'row' },
            h('button', { class: 'primary', onclick: () => done(true) }, '保存'),
            h('button', { onclick: () => done(false) }, '取消'),
        )));
    ta.focus();
}

/**
 * 「✕」：删除第 i 楼【及之后的所有楼】（截断）。这是本项目一直以来的做法（酒馆可以单删任意一楼，我们不提供单删）。
 * 输入、回复、记忆三者因此天然绑在一起：
 *   - 删一条用户输入：它这一轮的回复（连同全部 swipe 候选和挂在回复上的记忆摘要）在它后面，一起删掉；
 *   - 删一条回复：只删它和它之后的；它前面的用户输入留着，可以直接点「重新生成」；
 *   - 剩下的楼都在 i 之前，每一轮都完整，没有哪条剩下的摘要需要作废（memory-fold.js invalidateAfterDelete 的注释）。
 * 前端卡能调用的 deleteChatMessages 是任意单删，那边另有作废规则（frame-host.js）。
 * 每次都先弹页内确认框（2026-12-09 起只删最后一楼也问：删了找不回来，划线和记忆摘要一起没）；取消 / Esc / 后退 = 什么都不做。
 * 确认框开着的时候什么都可能变（切存档、开始生成、前端卡加删楼、标签页变只读 / 停止保存、开始恢复备份）：点确定后按现在的状态重新核对一遍再删。
 */
export async function deleteFrom(i, epoch) {
    if (!stillCurrent(epoch) || !state.chat[i]) return;
    const why = chatWriteBlocked(epoch, '删除楼层');
    if (why) return void toast(why, 'error');
    const n = state.chat.length - i;
    const target = state.chat[i];
    // 删的是用户输入、后面还有这一轮的回复时，把「回复也会一起删掉」说出来
    const reply = target.role !== 'assistant' && turnReplyIndex(state.chat, i) > i;
    const what = n === 1 ? `删除这一楼（第 ${i} 楼）？` : `删除第 ${i} 楼到第 ${i + n - 1} 楼（共 ${n} 楼）？`;
    const body = `${what}\n删了不能恢复，这几楼上的划线和记忆摘要也会一起删掉。${reply ? '\n这一轮的回复（连同它的候选）也在里面。' : ''}`;
    if (!await confirmBox(body, { title: n === 1 ? '删除这一楼' : '删除楼层', ok: '删除', danger: true })) return;
    // 重新核对：还是同一个存档、没在切换 / 生成 / 恢复、不是只读 / 停止保存；楼数或第 i 楼变了就不删（确认的是「这 n 楼」），让用户重新点
    if (!stillCurrent(epoch)) return void toast('存档已经换了，这次没有删除', 'error');
    const again = chatWriteBlocked(epoch, '删除楼层');
    if (again) return void toast(again, 'error');
    if (state.chat[i] !== target || state.chat.length - i !== n) return void toast('聊天记录在确认的时候变了，这次没有删除，请重新点一次', 'error');
    // 外置记忆的合并段被切进了覆盖范围（锚在被删的楼里）：这一段作废，留下的那几轮回到待压缩（memory-fold.js 文件头「合并段」）
    if (invalidateBeforeTruncate(state.chat, i)) setTimeout(ensureMemories, 0);
    highlightsAfterTruncate(i);   // 任一端落在被删的楼里的划线整条删掉（跨楼只删掉一半的也删）
    noteFloorHeights();           // 剩下的还是长存档的话，重画出来的旧楼先是空壳：按现在的高度占位，滚动位置不跑
    state.chat.length = i;
    ui.rendered.clear();
    $('#chat').replaceChildren();
    save();
    renderAll();
    drawFloorsInView();
    // 酒馆删楼（删这一楼及之后，~11734）：MESSAGE_DELETED 的参数是删完之后的楼数（chat.length），不是楼层号
    emitTavernEvent('message_deleted', state.chat.length);
}

export function setBusy(busy) {
    ui.busy = busy;
    // 发送和停止占同一个位置：平时只有「发送」，生成中只有「停止」（发送仍然同时 disabled，别处和测试靠它判断是否空闲）
    $('#send_but').disabled = busy;
    $('#send_but').hidden = busy;
    $('#stop').hidden = !busy;
    const box = $('#chat');
    if (box?.lastElementChild) updateSwipeControls(box.lastElementChild, box.children.length - 1);
}

/**
 * 输入框的高度跟着内容走：默认一行，打字变高，最高到 CSS 里的 max-height（半个可见屏幕），再多就在框里滚。
 * 做法：先让它缩回去量出内容高度（scrollHeight），再定成这个高度；上限交给 CSS，超过时 CSS 自己出滚动条。
 */
export function fitInput() {
    const ta = $('#send_textarea');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight + (ta.offsetHeight - ta.clientHeight)}px`;   // 加上上下边框，不然每次差两像素、会冒出滚动条
}

export async function send() {
    // switching：archive.js 正在切换卡 / 存档（中间有异步读写）。这时发出的消息会落进即将被换掉的那个存档，干脆不让发
    if (ui.busy || ui.switching) return;
    // 草稿（还没存档的新对话，types.js「草稿」）：只读 / 停止保存时发出去也建不了档，直接拒绝（别让人以为聊上了）
    if (persist.draft && (persist.readOnly || persist.stopped)) {
        toast(persist.stopped ? STOPPED_TEXT : '这个标签页是只读的（见页面顶上的说明）：这里发不了消息，也开不了新存档', 'error');
        return;
    }
    const text = $('#send_textarea').value.trim(); haptic('tap');   // 上面的拦截都过了 = 这次点击确实会发（生成中发送键是藏起来的，点「停止」走 app.js 另一条路、不震）
    // 酒馆 Generate('normal')：第一件事就发 GENERATION_STARTED（~4299），然后 sendMessageAsUser 把用户消息放进聊天、
    // 发 MESSAGE_SENT(楼层号)、画出来、发 USER_MESSAGE_RENDERED(楼层号)（~5917）
    emitGenerationStarted('normal');
    if (text) {
        state.chat.push({ role: 'user', name: state.persona.name || 'User', content: permanentRegex(text, 'user') });
        $('#send_textarea').value = '';
        fitInput();   // 发出去了：输入框缩回一行
        mvuMessageSent(state.chat.length - 1);   // MVU 在 MESSAGE_SENT 上：先初始化检查，再处理这条用户消息（用户楼也带一份状态）
        emitTavernEvent('message_sent', state.chat.length - 1);
        renderChat();
        emitTavernEvent('user_message_rendered', state.chat.length - 1);
        // MVU：沙箱里带监听器的那一遍还在算这条用户消息的话，拼提示词之前最多等 1.5 秒（酒馆会 await 事件处理）；
        // 等的时候就已经是「生成中」的样子（holdForPrep：发送键换成停止），这时点停止 = 这次不发了。不用 MVU 的存档 mvuSettling 是 null，一点不等
        const settling = mvuSettling(1500);
        if (settling) {
            const r = await holdForPrep(settling);
            if (r.stopped) { releaseHeld({ stopped: true }); return; }
            await generateReply({ started: true, held: true });
            return;
        }
    }
    await generateReply({ started: true });
}

/**
 * 发送前要等的那几段（MVU 算用户楼、WORLDINFO_ENTRIES_LOADED 的监听器，各最多 1.5 秒；2026-12-12 产品负责人定）：
 * 一开始等就进入和「正在生成」完全一样的界面状态（setBusy(true)：发送键换成停止），并准备好 ui.abort——停止键（app.js）点的就是它。
 * 以前这段只占 ui.busy、发送键不变，看起来像点了没反应。没有要等的（普通卡）根本不会走到这里，和以前逐帧一样。
 * 已经在等（send 等完 MVU 再进 generateReply 等世界书）时沿用同一个 ui.abort，不重复 setBusy。
 * @param {Promise<any>} p
 * @returns {Promise<{stopped: boolean, value?: any}>}  stopped = 等的时候点了停止（或写入权被顶走，state.js loseWriteAccess 也是 abort 它）
 */
async function holdForPrep(p) {
    if (!ui.abort) { setBusy(true); ui.abort = new AbortController(); }
    const signal = ui.abort.signal;
    if (signal.aborted) return { stopped: true };
    let onAbort;
    const stopped = new Promise(r => { onAbort = () => r(STOPPED); signal.addEventListener('abort', onAbort, { once: true }); });
    let value;
    try { value = await Promise.race([Promise.resolve(p).catch(e => { console.error(e); return null; }), stopped]); }
    finally { signal.removeEventListener('abort', onAbort); }
    return value === STOPPED || signal.aborted ? { stopped: true } : { stopped: false, value };
}
const STOPPED = Symbol('stopped');

/**
 * 等的那段之后不往下生成了：界面回到空闲。
 *   stopped（用户点了停止）：和「生成刚开始、一个字没收到就点停止」的结果一样——用户楼留着、没有回复楼（swipe 时这一楼原样画回），
 *     事件 GENERATION_ENDED(chat.length) + GENERATION_STOPPED，和开头发过的 GENERATION_STARTED 成对；不发模型请求、不花额度。
 *     这时还没拼提示词，setvar 之类的写入也没发生（这次本来就不算发送）。MVU 用户楼那一遍算完落了盘的照样留着。
 *   ended（还是这个存档、只是最后一楼变了）：只补 GENERATION_ENDED。
 *   都不给（换了存档）：不发事件（GENERATION_STARTED 是发给上一个存档的），只复原界面。
 */
function releaseHeld({ stopped = false, ended = false } = {}) {
    ui.abort = null;
    setBusy(false);
    if (ended) { emitTavernEvent('generation_ended', state.chat.length); renderAll(); return; }   // 和以前这条路一样（swipe 那一楼没动过，不用存）
    if (!stopped) return;
    save();   // 用户刚发的那一楼（以及草稿建档）本来在拼完提示词后才存，这里补上——和生成刚开始就停止时一样落盘
    renderAll();
    emitTavernEvent('generation_ended', state.chat.length);
    emitTavernEvent('generation_stopped');
}

/** GENERATION_STARTED(type, options, dry_run)。酒馆的 options 里还有 signal（不能跨窗口传），这里只给那几个都是 undefined 的键 */
function emitGenerationStarted(type) {
    mvuGenerationStarted();   // MVU 在 GENERATION_STARTED 上做初始化检查（有新的世界书才读 InitVar）；放在这里，发送 / 重新生成两条路都经过
    emitTavernEvent('generation_started', type, { automatic_trigger: undefined, force_name2: undefined, quiet_prompt: undefined, quietToLoud: undefined, skipWIAN: undefined, force_chid: undefined, quietImage: undefined }, false);
}

/** 生成失败时在聊天区下方留一条不会自己消失的说明（小提示一闪而过，容易以为「没回复」） */
export function showGenError(message) {
    const text = String(message ?? '未知错误');
    $('#gen-error-text').textContent = text;
    // 网页版专属的几条放最前面（网页版的报错和建议里都不提 Claude Code / Codex：网页版根本没有它们）
    $('#gen-error-hint').textContent = /还没选聊天用的接口|还没选接口/.test(text)
        ? '到手机 Settings 的「接口」页添加一个 OpenAI 兼容接口，再到右侧面板的「预设」页顶部选它。'
        : /不允许网页直接访问/.test(text)
            ? '这个接口可能不允许网页直连；可以换一个接口，或改用压缩包版。'
        // Codex 没登录（报错文字来自 server/cli-codex.mjs 的 explainCodexError）
        : /Codex/.test(text) && /codex login|还没有登录|401|Unauthorized/i.test(text)
            ? '在终端（命令提示符）里运行 codex login，登录你的 ChatGPT 账号，然后点「重新生成」。'
        : /找不到 codex|SMALLTALK_CODEX/.test(text)
            ? '没找到 Codex：先安装 OpenAI 的 Codex CLI 并运行 codex login，然后重启本地服务；或者先换一个接口 / 用「手动模式」。'
            : /HTTP 404/.test(text) && /model/i.test(text)
                ? '这个模型在该接口上不可用，到右侧面板「预设」页顶部换一个模型。'
        : /safeguards flagged|usage policy|legal\/aup/i.test(text)
        ? '这是模型一侧拒绝了这次请求的内容，不是程序出错。常见原因是预设里的条目；可以在右侧面板的「预设」页关掉部分条目后重试，或换一个预设。'
        : /找不到 claude|SMALLTALK_CLAUDE/.test(text)
            ? '模型桥没找到 claude 可执行文件。可以先开手机 Settings 里的「手动模式」。'
            : /找不到这个接口|还没配置好|没有选择模型/.test(text)
                ? '到手机 Settings 的「接口」页检查这个接口（地址 / API Key 是否填全、接口是否还在），再到右侧面板「预设」页顶部重新选一个模型，然后点「重新生成」。'
            : '可以点「重新生成」再试一次；拼好的内容在右侧「拼装」页，也可以用「手动模式」。';
    $('#gen-error').hidden = false;
}

/**
 * 生成一条回复。
 * @param {{swipe?: boolean}} [opts]  swipe=true：给最后一楼（AI 回复）生成一个新候选，而不是新开一楼。
 *   对应酒馆 Generate('swipe')：拼 prompt 时把最后一楼拿掉（script.js ~4497「if (type === 'swipe') coreChat.pop()」），
 *   生成完追加到 swipes 末尾并切过去（saveReply type='swipe'，~6671）。
 *   生成中这一楼的 content / swipes 都不动，新文本只画在界面上；所以中途存盘、刷新、失败都不会留下空候选。
 *   失败或中断且一个字都没收到：什么都不加，界面画回原来的候选（酒馆 endSwipe 把越界的 swipe_id 夹回去，~10052）。
 *   中断时已经收到一部分：和普通生成一样留下这部分（酒馆停止流式时也是把已收到的存成新候选）。
 */
export async function generateReply({ swipe = false, type = null, started = false, held = false } = {}) {
    // held：send 已经在 holdForPrep 里进了「生成中」的样子（ui.busy 是它占的），不算「正忙」
    if ((ui.busy && !held) || ui.switching) { if (held) releaseHeld(); return; }
    const target = swipe ? state.chat.at(-1) : null;
    if (swipe && !canSwipe(state.chat.length - 1)) return;
    if (swipe && isHidden(target)) return;   // 隐藏的回复不生成新候选（见 swipe()）
    // 酒馆事件的类型：'normal' | 'swipe'（给最后一楼加候选 = 酒馆滑到头生成新候选）| 'regenerate'（最后一楼是用户输入时的「重新生成」）
    const genType = swipe ? 'swipe' : (type ?? 'normal');
    // 酒馆滑到头生成新候选（swipe() 的 animateSwipe，~10315）：先 MESSAGE_SWIPED(楼层号)，再 Generate('swipe')。
    // 差别：酒馆这时这一楼已经换成了空的新候选，我们这里生成完之前这一楼不动（见上面的说明），所以回调里读到的还是旧回复
    if (swipe) emitTavernEvent('message_swiped', state.chat.length - 1);
    if (!started) emitGenerationStarted(genType);
    $('#gen-error').hidden = true;
    // 世界书事件 WORLDINFO_ENTRIES_LOADED（2026-12，ui/worldbook-host.js wiEntriesForSend）：卡的脚本沙箱在跑时，扫描之前把条目列表交给它、
    // 等监听器原地改完（最多 1.5 秒；没起来 / 超时 / 出错 = 用原列表），用改过的列表扫描这一次（不落盘）。没有脚本沙箱时返回 null，一点不等。
    // 等的时候已经是「生成中」的样子（holdForPrep），点停止 = 这次不发；等完再核对一遍还是不是这个存档、这一楼
    let wiEntries = null;
    const wiPending = wiEntriesForSend();
    if (wiPending) {
        const epoch0 = persist.epoch;
        const r = await holdForPrep(wiPending);
        held = true;
        // 等的这一会儿里换了存档 / 最后一楼变了：这次不生成，界面复原（releaseHeld）。
        // 还是这个存档（只是最后一楼变了）：补一个 GENERATION_ENDED，和开头发过的 GENERATION_STARTED 成对，再重画一次。
        // 换了存档：不补——GENERATION_STARTED 是发给上一个存档的，脚本这时已经收到了 CHAT_CHANGED，再发结束事件反而会被当成新存档里的生成
        if (ui.switching || persist.epoch !== epoch0) { releaseHeld(); return; }
        if (r.stopped) { releaseHeld({ stopped: true }); return; }
        if (swipe && state.chat.at(-1) !== target) { releaseHeld({ ended: true }); return; }
        wiEntries = r.value?.entries ?? null;
    }
    const context = swipe ? state.chat.slice(0, -1) : state.chat;
    let prompt;
    try {
        prompt = computePrompt(context, { commit: true, wiEntries });   // 这次是真的发送，setvar 等写入正式变量
    } catch (e) {
        console.error(e);
        toast(`拼装失败：${e.message}`, 'error');
        if (held) releaseHeld();   // 等过（已是「生成中」的样子）：复原；事件照以前这条路，不补
        renderAll();
        return;
    }
    ui.preview = prompt;
    ui.previewIsSent = true;
    emitWorldInfoActivated(prompt.worldInfo);   // 酒馆 getWorldInfoPrompt：不是试算（真发送）且有条目激活时发 WORLD_INFO_ACTIVATED(激活的条目)
    noticeBudget(prompt);
    save();
    renderAll();
    scrollChatToEnd();

    if (state.manual) {
        // 手动模式下的「重新生成」：贴回来的回复作为这一楼的【新候选】加进去，旧回复不删（app.js 的 #manual-ok 读这个标记）。
        // 普通发送时是 null：贴回来的回复新开一楼
        ui.manualTarget = target;
        if (held) releaseHeld();   // 手动模式本来不进「生成中」；等过的话在这里复原（事件照以前，不补）
        $('#manual-panel').hidden = false;
        $('#manual-reply').focus();
        return;
    }

    const msg = target ?? { role: 'assistant', name: card().name, content: '' };
    if (!target) state.chat.push(msg);
    const index = state.chat.indexOf(msg);
    renderChat();
    const row = $('#chat').children[index];
    const body = $('.mes_text', row);
    row.classList.add('streaming');
    followChatToEnd();   // 占位楼刚长出来：发送那一下已滚到底的话，把它也带进视野（不等第一个片段）
    setBusy(true);
    ui.abort = new AbortController();
    let streamed = '';
    let received = false; // 回复（或中断时收到的那部分）写进了聊天：结束时给脚本发 MESSAGE_RECEIVED
    let removedAt = -1;   // 失败后删掉的占位原来在第几楼（finally 里决定渲染缓存作废多少）
    let aborted = false, errored = false;
    const block = $('.mes_block', row);
    if (target) { unmountMessage(body); body.innerHTML = '…'; paintReasoning(block, { reasoning: '' }); }   // 旧候选里可能有前端卡 iframe，先释放；酒馆这时也先显示「...」；旧候选的思考块拿掉
    try {
        // MVU 的状态栏占位 '\n<StatusPlaceHolderImpl/>'：2026-12 起在拼装里（pipeline.js promptContent）就去掉了，「拼装」预览和记忆压缩的输入里也没有它
        const wire = prompt.messages.map(({ role, content, name }) => (name ? { role, content, name } : { role, content }));
        const full = await generate(wire, {
            signal: ui.abort.signal,
            // 聊天模型 = 右侧面板「预设」页顶部选的「接口 + 模型」。接口被删了也照发：服务端会报错并指向「接口」页，不会悄悄换别的接口
            endpoint: state.chatModel.endpoint,
            model: state.chatModel.model || undefined,   // claude-code 下 '' = 默认模型，不传
            params: samplerParamsFromPreset(preset()),   // 只有 openai 类接口会用；claude-code 忽略
            promptCache: state.promptCache !== false,     // 「拼装」页的开关；只有 OpenRouter + anthropic/ 模型才真的加标记
            // RunPod 网关超时、llm.js 自动重发时：占位楼里换一句轻提示（只画在界面上，不写进 msg；一个字都还没收到才会重发）
            onRetry: ({ attempt, total }) => { if (!streamed) body.textContent = `模型还在读提示，重新连接中（${attempt}/${total}）…`; },
            onDelta: (soFar) => {
                streamed = soFar;
                emitStreamToken(soFar);   // STREAM_TOKEN_RECEIVED(到目前为止的全文)，最多 100ms 一次（script-host.js）
                if (!target) msg.content = soFar;   // 新候选在生成完之前不碰 msg（见函数说明）
                // 流式期间只做 markdown，不挂 iframe；结束后再完整渲染一次。
                // 开头的思考（开关开着时）：思考阶段只更新折叠块（收起的，标题「思考中…」），正文一开始出现就照常画正文
                const sp = displaySplit({ role: 'assistant', content: soFar }, { streaming: true });
                paintReasoning(block, sp, { streaming: true });
                try { body.innerHTML = formatMessage(sp.content); } catch { body.textContent = sp.content; }
                followChatToEnd();
            },
        });
        const text = permanentRegex(full, 'assistant');
        if (target) {
            appendSwipe(target, text);   // 顺带作废这一楼旧候选的记忆摘要
            swipedTurn(target);          // 它在合并段里的话，那一段也作废
        } else {
            msg.content = text;
            // 酒馆 saveReply：回复一保存就带上 swipes=[mes]、swipe_id=0（~6800）
            msg.swipes = [text];
            msg.swipeId = 0;
        }
        received = true;
        setTimeout(ensureMemories, 0);   // 回复写完后，后台把这一轮压成一句话
    } catch (e) {
        aborted = e.name === 'AbortError';
        errored = !aborted;
        if (e.name !== 'AbortError') showGenError(e.message);
        if (target) {
            if (streamed) { appendSwipe(target, streamed); swipedTurn(target); setTimeout(ensureMemories, 0); received = true; }
        } else if (!msg.content) {
            // 按对象删占位：生成中聊天可能被别的入口改过（前端卡的 createChatMessages 等），最后一楼不一定还是它。
            // 已经不在聊天里（被删掉了）就什么都不做
            removedAt = state.chat.indexOf(msg);
            // 占位那一楼没有划线；万一它后面还有楼（生成中被别的入口加过），那些楼上的划线楼号跟着往前挪
            if (removedAt >= 0) { highlightsAfterDelete([removedAt]); state.chat.splice(removedAt, 1); }
        }
        else { msg.swipes = [msg.content]; msg.swipeId = 0; received = true; }
    } finally {
        row.classList.remove('streaming');
        ui.abort = null;
        setBusy(false);
        // 这一楼不在原位了（生成中聊天被前端卡等改过）：按楼层号记的渲染缓存全部作废，整体重画。
        // 正常情况（还在原位，或者就是在原位被删掉的最后一楼）只作废这一楼，别的楼的前端卡 iframe 不用重建
        const at = state.chat.indexOf(msg);
        if (at === index || (at < 0 && removedAt === index && index === state.chat.length)) ui.rendered.delete(index);
        else ui.rendered.clear();
        // MVU 在 MESSAGE_RECEIVED 上处理这一楼（条件和下面发这个事件的一样）；放在 save 之前，状态和回复同一次落盘。只在写完时算，流式中途不解析
        if (received && at >= 0 && !(errored && target)) mvuMessageReceived(at);
        save();
        renderAll();
        followChatToEnd();   // 收尾重画：用户在流式中上翻了就别把他拽下去
        // 结束时的事件，照酒馆流式生成的顺序（StreamingProcessor：先解锁界面 → hideStopButton 发 GENERATION_ENDED(chat.length)，
        // 再 MESSAGE_RECEIVED(楼层号, 类型)、CHARACTER_MESSAGE_RENDERED(楼层号, 类型)，~3536 / ~3799）：
        //   停止：stopGeneration 发 GENERATION_STOPPED（~5618），留下的那部分照样 RECEIVED；
        //   出错：onErrorStreaming 对 swipe 类型不发 RECEIVED（~3826）；一个字都没收到、占位被删掉时也不发。
        flushStreamToken();
        emitTavernEvent('generation_ended', state.chat.length);
        if (aborted) emitTavernEvent('generation_stopped');
        if (received && at >= 0 && !(errored && target)) {
            emitTavernEvent('message_received', at, genType);
            emitTavernEvent('character_message_rendered', at, genType);
        }
    }
}

/**
 * 「重新生成」（最后一条回复左下角的 ↻）：给最后一楼 AI 回复再生成一个【新候选】，旧回复留作候选、可以用箭头切回去。
 * （以前是照酒馆 Generate('regenerate') 整条删掉重来；现在改成新增候选式 = 酒馆里点右箭头到头的 swipe 生成。）
 * 不能走 swipe 的几种情况退回「删掉再生成」或「直接生成」（酒馆 Generate('regenerate') 的行为）：
 *   - 最后一楼是用户输入（上次生成失败 / 被停止、没有回复）：没有回复可加候选，直接生成，什么都不删。
 *     这是失败后「再试一次」的入口，所以用户输入那一楼的左下角也有这个按钮。
 *   - 最后一楼是隐藏的回复：隐藏楼不生成新候选（见 swipe()），整条删掉再生成，新回复不带隐藏标记。
 *   - 手动模式：没有真正的生成，候选没意义，删掉最后一条回复、拼好 prompt 等用户贴新回复。
 *   这两条「删掉再生成」的路先 confirm（写明会删掉这一楼和它的 N 个候选），取消就什么都不做。
 * 隐藏的用户输入：酒馆「lastMessage.is_user → 什么都不删」，直接生成；这条输入不在发出去的内容里（见 pipeline.js）。
 * @param {number} [i]  按钮所在楼层（必须是最后一楼，否则忽略）
 * @param {number} [epoch]  按钮所属的存档
 */
export function regenerate(i, epoch) {
    if (ui.busy || ui.switching || !stillCurrent(epoch)) return;
    if (i !== undefined && i !== state.chat.length - 1) return;
    const last = state.chat.at(-1);
    // 重新生成永远不删已有的回复和候选（2026-11-22 用户定）：
    //   普通 / 手动模式 → 加一个新候选（手动模式下是把贴回来的回复加成新候选，见 generateReply 里的 ui.manualTarget）；
    //   最后一楼是隐藏的回复 → 不做（按钮本来就不显示，见 paintFoot），提示先取消隐藏。
    if (last?.role === 'assistant' && state.chat.length > 1) {
        if (isHidden(last)) { toast('这一楼是隐藏的：先取消隐藏，再重新生成'); return; }
        generateReply({ swipe: true });
        return;
    }
    generateReply({ type: 'regenerate' });
}

// ───────────────────────────── swipe ─────────────────────────────
// 规则在 src/chatfile.js 的 swipe 小节（对照酒馆 script.js swipe() / isMessageSwipeable）。这里只管界面。

/**
 * 换了候选（selectSwipe / appendSwipe 之后调）：chatfile.js 那两个函数只删这一楼自己的摘要，不知道合并段；
 * 这里按「这一轮的回复整个换了」走一遍 invalidateTurnAt，它在合并段里的话那一段作废（memory-fold.js 文件头「合并段」）；
 * 「原文改过」的标记也跟着清掉（摘要都作废了）。和手动编辑不同：编辑只打标记、不作废（markTurnEdited）。
 * 也给 app.js 的手动模式用
 * 划线【不动】：每条划线记着自己是哪个候选上的，换候选 / 加候选只改变显示哪些（highlight.js visibleHighlights），不改原文
 */
export function swipedTurn(msg) {
    const i = state.chat.indexOf(msg);
    if (i >= 0) invalidateTurnAt(state.chat, i);
}

/**
 * 这一楼能不能滑：酒馆 isMessageSwipeable（~9183）——最后一楼、不是用户消息。我们另外有两处收紧：
 *   - 只认 assistant（旁白 system 不滑，酒馆里旁白也能滑出一条角色回复，那个行为很怪，不照搬）；
 *   - 第 0 楼（开场白）不按候选滑：酒馆里开场白的 swipe 是「备选开场白」，我们在同一个位置画开场白翻页（greetingPager / flipGreeting），
 *     不往这一楼存 swipes。
 */
export function canSwipe(i) {
    const msg = state.chat[i];
    return Boolean(msg) && i > 0 && i === state.chat.length - 1 && msg.role === 'assistant';
}

/**
 * 脚注行：左下角「重新生成」+ 右边的候选箭头。
 * 箭头只负责切换候选，候选多于一个才显示；最后一个候选时右箭头禁用，不再生成新候选（新增候选走「重新生成」）。
 */
function updateSwipeControls(row, i) {
    const box = $('.mes_swipes', row);
    if (!box) return;
    const idle = !ui.busy && !row.classList.contains('editing');
    const msg = state.chat[i];
    // 「重新生成」：最后一楼的 AI 回复（第 0 楼开场白不算，它的位置给开场白翻页）或最后一楼的用户输入（失败后重试）
    $('.mes_regen', row).hidden = !(idle && i === state.chat.length - 1 && msg && ((msg.role === 'assistant' && i > 0 && !isHidden(msg)) || msg.role === 'user'));   // 隐藏的回复不给重新生成（先取消隐藏）
    const left = $('.swipe_left', box), right = $('.swipe_right', box), counter = $('.swipes_counter', box);
    // 开场白翻页（第 0 楼、聊天只有它、草稿或没动过的旧存档、卡有两个以上开场白；规矩在 archive.js greetingPager）：
    // 两头绕回（酒馆 PRISTINE_GREETING），箭头常显。用同一组按钮，只换 data-fk / 说明文字，样子和位置和候选切换一样
    const pager = i === 0 && idle ? greetingPager() : null;
    box.classList.toggle('mes_greet_pager', !!pager);
    const fk = (el, v) => { if (v) el.dataset.fk = v; else delete el.dataset.fk; };
    fk(left, pager && 'greet-prev'); fk(right, pager && 'greet-next'); fk(counter, pager && 'greet-count');
    if (pager) {
        box.hidden = false;
        left.hidden = right.hidden = counter.hidden = false;
        left.disabled = right.disabled = false;
        left.title = '上一个开场白（第一个时绕回最后一个）'; left.setAttribute('aria-label', '上一个开场白');
        right.title = '下一个开场白（最后一个时绕回第一个）'; right.setAttribute('aria-label', '下一个开场白');
        counter.textContent = `${pager.index + 1}/${pager.count}`;
        counter.title = `开场白 ${pager.index + 1} / ${pager.count}：翻页只是换着看，发出第一条消息时才存成存档`;
        return;
    }
    left.title = '上一个候选（第一个时绕回最后一个）'; left.setAttribute('aria-label', '上一个候选');
    right.setAttribute('aria-label', '下一个候选');
    counter.removeAttribute('title');
    const show = canSwipe(i) && idle;
    box.hidden = !show;
    if (!show) return;
    const s = readSwipes(state.chat[i]);
    const n = s ? s.swipes.length : 1, id = s ? s.id : 0;
    // 隐藏的楼：酒馆 getOverswipeBehavior（script.js ~L9238）对 is_system 的回复是 LOOP（越过最后一个绕回第一个，不生成新候选），
    // 箭头只在候选多于一个时显示（refreshSwipeButtons：swipes_visible 要 hasSwipes，last_swipe 只给 REGENERATE）
    const hid = isHidden(state.chat[i]);
    if (n <= 1) { box.hidden = true; return; }
    right.title = hid ? '下一个候选（这一楼已隐藏：到最后一个时绕回第一个）' : '下一个候选';
    right.disabled = !hid && id >= n - 1;   // 隐藏的楼到头绕回第一个；其余到头就停
    left.disabled = false;
    left.hidden = n <= 1;
    counter.hidden = n <= 1;
    counter.textContent = `${id + 1}/${n}`;
}

/**
 * 开场白翻页的一下（第 0 楼的 ◀ ▶，swipe() 转过来）。dir = -1 / 1，两头绕回。
 * 只在 greetingPager 说该翻时才翻；正在生成 / 正在切换 / 正在恢复时不动。草稿翻页什么都不写（草稿本来就不落盘）；
 * 没动过的旧存档是原地换第 0 楼（和以前「没动过的存档原地换开场白」一样，不另开存档），所以只读 / 停止保存时拒绝。
 */
export function flipGreeting(dir, epoch) {
    if (ui.busy || !stillCurrent(epoch) || restoreActive()) return;
    const pager = greetingPager();
    if (!pager) return;
    if (!persist.draft && (persist.readOnly || persist.stopped)) {
        toast(persist.stopped ? STOPPED_TEXT : '这个标签页是只读的（见页面顶上的说明），不能换开场白', 'error');
        return;
    }
    if ($('#chat').children[0]?.classList.contains('editing')) return;   // 正在编辑开场白：别把编辑框下面的内容换掉
    setGreetingAt((pager.index + dir + pager.count) % pager.count);
}

/**
 * 把第 0 楼原地换成第 index 个开场白（过滤掉空开场白之后的下标，和 startChat 同一种数法）。翻页和前端卡的
 * setChatMessages({message_id: 0, swipe_id}) 都走这里（照酒馆：第 0 楼的 swipe 就是开场白，见 frame-host.js）。
 * 调用方先确认 greetingPager(1) 不是 null（只有开场白一楼、草稿或没动过的旧存档）；这里只管照做：
 *   - 文字照 startChat 建第 0 楼的做法（宏替换 → 永久正则）；楼上别的键（楼层变量）不动，局部变量不清（酒馆滑开场白也不清 chat_metadata）；
 *   - 同时换掉「没动过」的基线（archive.js noteGreetingFlip = markGreeting），所以草稿翻多少次都还是草稿（state.js draftPristine）、
 *     旧存档还是 untouched——不会因为翻页建档 / 另开存档。草稿建档时 greeting.index 记的就是翻到的这个；
 *   - 发 MESSAGE_SWIPED(0)（酒馆 swipe() 切到已有候选时发的，~10315）。
 * @returns {boolean} 换了没有（index 越界 / 文字一样 = false）
 */
export function setGreetingAt(index) {
    const c = card();
    const list = [c.firstMes, ...(c.alternateGreetings ?? [])].filter(Boolean);
    const m = state.chat[0];
    if (!m || !Number.isInteger(index) || index < 0 || index >= list.length) return false;
    const text = permanentRegex(substitute(list[index], macroContext([], state.variables)), 'assistant');
    if (m.content === text && persist.chatMeta?.greeting?.index === index) return false;
    m.content = text;
    mvuGreeting();   // MVU：换了开场白就按新开场白重算第 0 楼（真 MVU 是每个开场白候选各存一份，我们原地换、现算）
    noteGreetingFlip(index);
    ui.rendered.delete(0);
    ui.previewIsSent = false;
    save();
    renderAll();
    emitTavernEvent('message_swiped', 0);
    return true;
}

/**
 * 点箭头。
 * @param {number} i  楼层号（必须是最后一楼）
 * @param {-1|1} dir
 * @param {number} [epoch]  按钮所属的存档（切走后旧按钮作废）
 */
export function swipe(i, dir, epoch) {
    if (i === 0) return flipGreeting(dir, epoch);   // 第 0 楼的箭头只会是开场白翻页（canSwipe 不让第 0 楼按候选滑）
    if (ui.busy || !stillCurrent(epoch) || !canSwipe(i)) return;
    const row = $('#chat').children[i];
    if (row?.classList.contains('editing')) return;   // 酒馆会先关掉编辑框；我们直接不让滑，免得编辑内容落到别的候选上
    const msg = state.chat[i];
    let to = swipeTarget(msg, dir);
    if (to === 'generate') {
        // 右箭头只切换候选，到头了什么也不做（新增候选用「重新生成」）。
        // 隐藏的回复照酒馆 OVERSWIPE_BEHAVIOR.LOOP 绕回第一个（见 updateSwipeControls）
        if (!isHidden(msg) || (readSwipes(msg)?.swipes.length ?? 1) <= 1) return;
        to = 0;
    }
    ensureSwipes(msg);   // 老存档：从 st 里提升出来；当前格先写成 content
    if (!selectSwipe(msg, to)) return;   // 只有一个候选时向左 = 不动
    swipedTurn(msg);                     // 它在合并段里的话，那一段也作废（keep 设成 0 时最后一楼也可能已经被合并）
    // 外置记忆：selectSwipe 已经删掉了旧候选的摘要。重新压缩交给 ensureMemories：它用原文快照判断结果还作不作数，
    // 所以连续快速切换时，压到一半的旧结果会被丢掉，不会把别的候选的摘要写到这一楼上
    setTimeout(ensureMemories, 0);
    ui.rendered.delete(i);
    ui.previewIsSent = false;
    save();
    renderAll();
    emitTavernEvent('message_swiped', i);   // 酒馆 swipe() 切到已有的候选：MESSAGE_SWIPED(楼层号)（~10315）
}
