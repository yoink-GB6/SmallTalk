// 右侧面板的「卡设」页：当前这张角色卡的编辑处（2026-12-16 起，"写卡和玩卡一体"）。一张卡的全部东西 = 卡设（这一页）+ 世界书页 + 正则页（含脚本）。
// Meetup 里的写卡页照旧在、行为不变；两边改的是同一张卡（state.card），写法也是同一套。
//
// 分四组：
//   资料（不发给模型）：头像、名字、作者、版本、标签、作者备注
//   聊天背景（不是卡的内容，只管这台设备上聊天页的样子；整节在 card-bg.js cardBgSection）
//   设定（会发给模型）：描述、性格、场景、对话示例、system_prompt、post_history_instructions、深度提示（正文 + 深度 + 角色）
//   开场白：主开场白 + 全部备选（空的也列），每条能改、删、按住右边的把手拖动排序（没有「设为当前」：聊天区左侧的开场白翻页就能换），末尾「加一条」
//   （标题上不写括号里的说明；上面括号里的话只是这份注释里的说明）
//
// 为什么「点编辑 → 改 → 点保存」而不是边打字边存（用户定的，照「拼装」页就地编辑的手感）：
//   设定类字段一改就影响下一次发给模型的内容；开场白在聊过的存档里还要改第 0 楼（那会让这一轮的记忆打「原文改过」）。
//   改到一半就写进去，页面别处（拼装预览、聊天区）会跟着打字乱跳；点保存才写，一次一个完整的改动。
//
// 写入一律复用现成的函数（这里不自己拼 raw）：
//   名字 / 描述                      → card-writer.js writeCardText（= 写卡页打字时那条路：applyCardFields、存盘、预览防抖）
//   性格 / 场景 / 对话示例 / system_prompt / post_history_instructions → prompt-edit.js writeCardField（= 「拼装」页就地编辑那条路）+ save + refreshPreview
//   深度提示（正文 + 深度 + 角色）   → ../card-writer.js applyDepthPrompt（「拼装」页改正文也走它）
//   作者 / 版本 / 标签 / 作者备注     → ../card-writer.js applyCardMeta（只写 raw 和 Card.creatorNotes，不加新存储键）
//   开场白（改 / 加 / 删）→ card-writer.js saveGreetingText / greetingOp（第 0 楼的规矩和写卡页一样）
//   头像（换图 / 移除，移除先弹确认框）→ card-writer.js setCardAvatarFromFile / clearCardAvatar
// 拦截：进编辑、保存、增删、换头像之前都过 card-writer.js guard（生成中 / 只读 / 恢复中 / 停止保存 / 切换中，提示用它的现成文案）；
// 点保存那一刻再核对当前卡还是不是开始编辑时那张——换了卡就不写、提示、把这块的草稿丢掉。
//
// 编辑中的状态（哪几块开着、打到一半的字）记在本模块的 edits 里，所以重画（切页签、renderInspector、抽屉预画）照样画出编辑框、填回草稿。
// 画面没变就不重建（lastSig，同 tab-scripts.js）：点「保存」前焦点刚离开文本框，app.js 的 focusout 会补一次重画——整页重建会把按钮换掉、点击落空。
//
// 只是打开 / 展开 / 进编辑又取消：不读写存储、不发请求、不建档、不作废记忆。
// 卡的内容是不可信的：每个字段只用 <pre> / 文本节点 / 输入框的 value 显示，不走 innerHTML、不渲染 Markdown、不跑正则、不建 iframe。
//
// 循环依赖：从兄弟 ui 模块导入的函数只在函数体里调用。

import { $, h, toast } from './dom.js';
import { state, ui, persist, save } from './state.js';
import { parseCardScripts, flattenScripts } from '../scripts.js';
import { greetingList, followSlot, cardMetaOf, parseTags, applyCardMeta, depthPromptOf, applyDepthPrompt } from '../card-writer.js';
import { isGuideCard } from '../guide-card.js';
import { confirmBox } from './dialog.js';
import { keepView } from './keep-view.js';
import { attachDragSort, dragHandle } from './drag-sort.js';   // 叶子模块：开场白的拖动排序
import {
    cardTextFields, guard, writeCardText, saveGreetingText, greetingOp, currentGreetingSlot, greetingNoteFor,
    setCardAvatarFromFile, clearCardAvatar,
} from './card-writer.js';                          // 循环依赖：只在函数体里调用
import { writeCardField } from './prompt-edit.js';   // 同上
import { refreshPreview } from './pipeline.js';     // 同上
import { cardBgSection, cardBgSig } from './card-bg.js';   // 同上：「聊天背景」一节（存在 cardbg:<卡 id>，不进卡记录）

const SHORT = 120;   // 不超过这个字数的块默认展开
const ROLES = ['system', 'user', 'assistant'];
/** 用户点开 / 折起过的块：'卡id|字段' → 是否展开。只在内存里，刷新就没 */
const userOpen = new Map();

/**
 * 正在编辑的块：字段键 → {cardId, draft, base}。只在内存里。
 * draft：短字段 / 长文字是字符串；深度提示是 {prompt, depth（输入框里的字）, role}。开场白的键是 firstMes / alt<槽位>。
 * base：开始编辑时这一块的原值（同 currentValue 的形状）。保存时现值和它不一样 = 编辑期间被别处改过
 *   （宽屏上 Meetup 写卡页、「拼装」页就地编辑能同时改同一张卡）→ 拒绝保存，免得把别处的改动盖掉；
 *   开场白按槽位记，别处删 / 挪了前面的开场白时，这一格已经换成另一条，不核对就会把草稿写进那一条。
 *   卡设页自己的增删挪由 followSlots 把整条记录（连同 base）跟着挪，不会误拒。
 */
const edits = new Map();

// 资料组里的短字段（单行输入框）
const SHORT_FIELDS = {
    name: '名字',
    creator: '作者（creator）',
    characterVersion: '版本（character_version）',
    tags: '标签（tags，逗号分隔）',
};
// 设定组里的长文字字段（cardTextFields 的键；它们的标签也从那里来）
const SETTING_KEYS = ['description', 'personality', 'scenario', 'mesExample', 'systemPrompt', 'postHistoryInstructions'];

const slotKey = i => (i === 0 ? 'firstMes' : `alt${i}`);
const slotOf = key => (key === 'firstMes' ? 0 : /^alt\d+$/.test(key) ? Number(key.slice(3)) : -1);

/** 某个字段现在的值（编辑框的初值、比较「变没变」都用它） */
function currentValue(c, key) {
    if (key === 'name') return String(c.name ?? '');
    if (key === 'creator' || key === 'characterVersion' || key === 'creatorNotes') return cardMetaOf(c)[key];
    if (key === 'tags') return cardMetaOf(c).tags.join(', ');
    if (key === 'depthPrompt') { const d = depthPromptOf(c); return { prompt: d.prompt, depth: String(d.depth), role: d.role }; }
    const slot = slotOf(key);
    if (slot >= 0) return greetingList(c)[slot] ?? '';
    return typeof c[key] === 'string' ? c[key] : '';
}

/** 卡里带的世界书 / 正则 / 脚本各几个，都从内存里的 state.card 数 */
function extraLine(c) {
    const nBook = Array.isArray(c.worldEntries) ? c.worldEntries.length : 0;
    const nRegex = Array.isArray(c.regexScripts) ? c.regexScripts.length : 0;
    let nScripts = 0;
    try { nScripts = flattenScripts(parseCardScripts(c.raw)).length; } catch { /* 坏数据：当作没有 */ }
    return `自带世界书 ${nBook} 条 · 卡带的正则 ${nRegex} 条 · 脚本 ${nScripts} 个`;
}

// ───────────────────────────── 编辑：开、取消、保存 ─────────────────────────────

/** 重画这一页（保住滚动位置） */
const redraw = () => keepView($('#tab-cardinfo'), renderCardInfoTab);
/** 聊天背景图换了（card-bg.js 调）：这一页画过才重画；正在这一页的文本框里打字就不画（同 shell.js renderInspector，焦点离开时会补） */
export const redrawCardInfo = () => {
    const f = document.activeElement;
    if (drawn.root && !(f?.matches?.('textarea, input:not([type]), input[type="text"]') && $('#tab-cardinfo')?.contains(f))) redraw();
};

/** 画完把焦点放进这一块的第一个输入框 */
function focusEditor(key) {
    setTimeout(() => $(`#tab-cardinfo [data-field="${key}"] [data-fk="cardinfo-input"]`)?.focus(), 0);
}

function openEdit(key) {
    if (!state.card || !persist.cardId || !guard()) return;
    if (!edits.has(key)) {
        const base = currentValue(state.card, key);
        // draft 和 base 各一份（深度提示是对象：草稿会被就地改，不能和 base 共用）
        edits.set(key, { cardId: persist.cardId, draft: currentValue(state.card, key), base });
    }
    redraw();
    focusEditor(key);
}

function cancelEdit(key) {
    edits.delete(key);
    redraw();
}

/** 改了设定类字段之后：拼装预览作废、重拼（同「拼装」页就地编辑的 commit） */
function afterSettingWrite() {
    ui.previewIsSent = false;
    refreshPreview();
}

/**
 * 点「保存」：重新核对（还是这张卡、现在能改、值合法），值没变就只是收起，变了才写。
 * 被拒（不能改 / 值不合法）时编辑框留着，草稿不丢。
 */
function commitEdit(key) {
    const ed = edits.get(key);
    if (!ed) return;
    if (ed.cardId !== persist.cardId || !state.card) {
        edits.delete(key);
        toast('已经换了一张卡：这块的改动没有保存', 'error');
        redraw();
        return;
    }
    if (!guard()) return;
    const c = state.card;
    const cur = currentValue(c, key);
    const d = ed.draft;
    // 编辑期间这一块在别处变过（见 edits 的注释）：不写，编辑框和草稿都留着，让用户自己先把字复制走
    const slot = slotOf(key);
    if (slot >= 0 ? (slot >= greetingList(c).length || greetingList(c)[slot] !== ed.base) : JSON.stringify(cur) !== JSON.stringify(ed.base)) {
        toast(slot >= 0 ? '开场白列表在别处变过了，这条没有保存：先复制你写的字，取消后重新编辑'
            : '这一块在别处改过了，没有保存：先复制你写的字，取消后重新编辑', 'error');
        return;
    }
    try {
        if (key === 'name') {
            if (!String(d).trim()) { toast('名字不能为空', 'error'); return; }
            writeCardText('name', d);
        } else if (key === 'description') {
            writeCardText('description', d);
        } else if (SETTING_KEYS.includes(key)) {
            if (d !== cur) { writeCardField(c, key, d); save(); afterSettingWrite(); }
        } else if (key === 'depthPrompt') {
            const depthText = String(d.depth).trim();
            if (!/^\d+$/.test(depthText) || !Number.isSafeInteger(Number(depthText))) { toast('深度要填 0 或正整数', 'error'); return; }
            const next = { prompt: d.prompt, depth: Number(depthText), role: ROLES.includes(d.role) ? d.role : 'system' };
            if (next.prompt !== cur.prompt || next.depth !== Number(cur.depth) || next.role !== cur.role) {
                applyDepthPrompt(c, next); save(); afterSettingWrite();
            }
        } else if (key === 'tags') {
            if (applyCardMeta(c, { tags: parseTags(d) }).length) { save(); afterSettingWrite(); }
        } else if (key === 'creator' || key === 'characterVersion' || key === 'creatorNotes') {
            if (applyCardMeta(c, { [key]: d }).length) { save(); afterSettingWrite(); }
        } else if (slot >= 0) {
            saveGreetingText(slot, d);   // 槽位没越界、那一格还是开始编辑时那条，上面核对过
        }
    } catch (e) {
        toast(e.message, 'error');
        return;
    }
    edits.delete(key);
    redraw();
}

// ───────────────────────────── 开场白：加、删、设为当前 ─────────────────────────────

function addGreeting() {
    if (!state.card || !persist.cardId || !guard()) return;
    if (!greetingOp({ type: 'add' })) return;
    // 加出来的是空的：直接给它开编辑框
    const key = slotKey(greetingList(state.card).length - 1);
    edits.set(key, { cardId: persist.cardId, draft: '', base: '' });
    redraw();
    focusEditor(key);
}

async function deleteGreeting(slot) {
    if (!state.card || !guard()) return;
    const cardId = persist.cardId;
    const list = greetingList(state.card);
    if (list.length < 2 || slot >= list.length) return;
    const text = list[slot];
    const ok = await confirmBox(`删除「开场白 ${slot + 1}」？${text ? '' : '（这一条是空的）'}`, { title: '删除开场白', ok: '删除', danger: true });
    if (!ok) return;
    // 等确认的这段时间里可能换了卡 / 开始生成 / 列表被别处改了：重新核对，对不上就不删
    if (persist.cardId !== cardId || !state.card) { toast('已经换了一张卡，没有删除', 'error'); return; }
    if (!guard()) return;
    const now = greetingList(state.card);
    if (now.length < 2 || now[slot] !== text) { toast('开场白列表刚刚变了，没有删除：再看一眼', 'error'); redraw(); return; }
    const op = { type: 'delete', at: slot };
    if (!greetingOp(op)) return;
    followSlots(op);   // 编辑中的开场白跟着挪位置（被删的那条的草稿丢掉）
    redraw();
}

/**
 * 增删挪之后，按槽位记的东西跟着挪：编辑中的草稿（edits，被删的那条丢掉）、用户点开 / 折起过的块（userOpen 里这张卡的开场白键）。
 * 槽位怎么跟着变用 card-writer.js followSlot（写卡页、聊天区跟踪当前开场白用的同一个函数）
 */
function followSlots(op) {
    const moved = [];
    for (const [k, e] of edits) {
        const s = slotOf(k);
        if (s < 0) continue;
        edits.delete(k);
        const ns = followSlot(s, op);
        if (ns !== null) moved.push([slotKey(ns), e]);
    }
    for (const [k, e] of moved) edits.set(k, e);
    const prefix = `${persist.cardId ?? ''}|`;
    const opened = [];
    for (const [k, v] of userOpen) {
        if (!k.startsWith(prefix)) continue;
        const s = slotOf(k.slice(prefix.length));
        if (s < 0) continue;
        userOpen.delete(k);
        const ns = followSlot(s, op);
        if (ns !== null) opened.push([prefix + slotKey(ns), v]);
    }
    for (const [k, v] of opened) userOpen.set(k, v);
}

/**
 * 拖动排序落下：把第 from 个开场白挪到第 to 个（card-writer.js greetingOp，和写卡页的「↑ ↓」同一条路：
 * 第 0 楼 / 当前开场白的跟踪规矩一样，存一次）。编辑中的草稿、展开状态跟着挪。不能改（生成中 / 只读……）时 guard 提示、不动
 */
function moveGreeting(from, to) {
    if (!state.card || !persist.cardId || !guard()) return;
    const n = greetingList(state.card).length;
    if (from === to || from < 0 || to < 0 || from >= n || to >= n) return;
    const op = { type: 'move', from, to };
    if (!greetingOp(op)) return;
    followSlots(op);
    redraw();
}

// ───────────────────────────── 头像 ─────────────────────────────

const avatarPicker = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, 'data-fk': 'cardinfo-avatar-file' });
avatarPicker.addEventListener('change', async () => {
    const file = avatarPicker.files[0];
    avatarPicker.value = '';
    if (!file || !state.card || !guard()) return;
    await setCardAvatarFromFile(file);
    redraw();
});

async function removeAvatar() {
    if (!state.card || !guard()) return;
    const cardId = persist.cardId;
    const ok = await confirmBox('移除这张卡的头像？', { title: '移除头像', ok: '移除', danger: true });
    if (!ok) return;
    // 等确认的这段时间里可能换了卡 / 开始生成：重新核对
    if (persist.cardId !== cardId || !state.card) { toast('已经换了一张卡，没有移除', 'error'); return; }
    if (!guard()) return;
    if (clearCardAvatar()) redraw();
}

// ───────────────────────────── 画 ─────────────────────────────

// 「编辑」和「拼装」页每段标签行右侧那个同款：小的、只有字（ghost seg-edit-btn，样式在 style.css）。
// 折叠着的块里没有它：它在展开后的第一行（.cardinfo-tools）；短字段 / 空字段在行尾。
const editBtn = (key, label) => h('button', { type: 'button', class: 'ghost seg-edit-btn cardinfo-edit-btn', 'data-fk': 'cardinfo-edit-btn', title: `改${label}`,
    onclick: e => { e.preventDefault(); e.stopPropagation(); openEdit(key); } }, '编辑');

/** 编辑框底下的「保存 / 取消」 */
const editActions = key => h('div', { class: 'row cardinfo-actions' },
    h('button', { type: 'button', class: 'btn primary', 'data-fk': 'cardinfo-save', onclick: () => commitEdit(key) }, '保存'),
    h('button', { type: 'button', class: 'btn', 'data-fk': 'cardinfo-cancel', onclick: () => cancelEdit(key) }, '取消'));

/** 输入框的快捷键：Ctrl+S 保存、Esc 取消；单行框回车 = 保存 */
const keys = (key, single) => e => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); commitEdit(key); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(key); }
    else if (single && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); commitEdit(key); }
};

/** 正在编辑的一块 */
function editorBlock(key, label, ed, handle = null) {
    const box = h('div', { class: 'cardinfo-field cardinfo-editing', 'data-fk': 'cardinfo-field', 'data-field': key },
        h('div', { class: 'row cardinfo-row' }, h('b', null, label), handle ? h('span', { class: 'spacer' }) : null, handle));
    if (key === 'depthPrompt') {
        const ta = h('textarea', { class: 'cardinfo-input', 'data-fk': 'cardinfo-input', 'data-part': 'prompt', spellcheck: false, 'aria-label': '深度提示正文',
            rows: Math.min(16, Math.max(3, String(ed.draft.prompt).split('\n').length + 1)),
            oninput: e => { ed.draft.prompt = e.target.value; }, onkeydown: keys(key, false) });
        ta.value = ed.draft.prompt;
        const depth = h('input', { type: 'text', inputmode: 'numeric', class: 'cardinfo-depth', 'data-fk': 'cardinfo-input', 'data-part': 'depth', autocomplete: 'off', 'aria-label': '深度',
            oninput: e => { ed.draft.depth = e.target.value; }, onkeydown: keys(key, true) });
        depth.value = ed.draft.depth;
        const role = h('select', { 'data-fk': 'cardinfo-input', 'data-part': 'role', 'aria-label': '角色', onchange: e => { ed.draft.role = e.target.value; } },
            ROLES.map(r => h('option', { value: r }, r)));
        role.value = ROLES.includes(ed.draft.role) ? ed.draft.role : 'system';   // 选项建好后再设值（h 先设属性后挂子节点）
        box.append(ta, h('div', { class: 'row cardinfo-depth-row' }, h('label', null, '深度 ', depth), h('label', null, '角色 ', role)));
    } else if (key in SHORT_FIELDS) {
        const input = h('input', { type: 'text', class: 'cardinfo-input', 'data-fk': 'cardinfo-input', autocomplete: 'off', 'aria-label': label,
            maxlength: key === 'name' ? 200 : null, oninput: e => { ed.draft = e.target.value; }, onkeydown: keys(key, true) });
        input.value = ed.draft;
        box.append(input);
    } else {
        const ta = h('textarea', { class: 'cardinfo-input', 'data-fk': 'cardinfo-input', spellcheck: false, 'aria-label': label,
            rows: Math.min(16, Math.max(3, String(ed.draft).split('\n').length + 1)),
            oninput: e => { ed.draft = e.target.value; }, onkeydown: keys(key, false) });
        ta.value = ed.draft;
        box.append(ta);
    }
    box.append(editActions(key));
    return box;
}

/** 短字段（名字、作者、版本、标签）没在编辑时：一行「标题 值 编辑」 */
function shortBlock(key, label, text, extra = []) {
    return h('div', { class: 'cardinfo-field cardinfo-short', 'data-fk': 'cardinfo-field', 'data-field': key },
        h('div', { class: 'row cardinfo-row' },
            h('b', null, label),
            text ? h('span', { class: 'cardinfo-value' }, text) : h('span', { class: 'dim cardinfo-value cardinfo-none' }, '（空）'),
            ...extra, editBtn(key, label)));
}

/**
 * 长文字没在编辑时：有内容是 <details>（标题行只有名字、字数；展开后第一行右侧是「编辑」和 buttons），
 * 空的是紧凑一行「标题（空）编辑」。
 * buttons：「编辑」后面的按钮（开场白的「删除」）
 */
function textBlock(cardId, key, label, text, { alwaysOpen = false, buttons = [], badge = null, handle = null } = {}) {
    if (!text) {
        return h('div', { class: 'cardinfo-field cardinfo-empty', 'data-fk': 'cardinfo-field', 'data-field': key },
            h('div', { class: 'row cardinfo-row' }, h('b', null, label), badge, h('span', { class: 'dim cardinfo-none' }, '（空）'), editBtn(key, label), ...buttons, handle));
    }
    const k = `${cardId}|${key}`;
    const byDefault = alwaysOpen || text.length <= SHORT;
    const open = userOpen.has(k) ? userOpen.get(k) : byDefault;
    const det = h('details', { class: 'cardinfo-field', 'data-fk': 'cardinfo-field', 'data-field': key, open },
        // handle：开场白的拖动排序把手（在标题行最右；按它不会展开 / 折起，见 drag-sort.js 吞掉把手上的 click）
        h('summary', null, h('b', null, label), badge, h('span', { class: 'dim cardinfo-count' }, `${text.length} 字`), handle),
        h('div', { class: 'cardinfo-tools' }, editBtn(key, label), ...buttons),
        h('pre', { class: 'block cw-pre' }, text));
    // 建好时浏览器也会补发一次 toggle（值就是默认值）：和默认一样且用户没动过就不记，免得之后内容变长变短了还按旧默认走
    det.addEventListener('toggle', () => { if (det.open !== byDefault || userOpen.has(k)) userOpen.set(k, det.open); });
    return det;
}

/** 这一页「画面签名」：卡、各字段的值、编辑中的块、开场白的当前项和提示。没变就不重建（理由见文件头） */
let drawn = { sig: '', avatar: null, root: null };

export function renderCardInfoTab() {
    const tab = $('#tab-cardinfo');
    if (!tab) return;
    const c = state.card;
    if (!c) {
        drawn = { sig: '', avatar: null, root: null };
        return void tab.replaceChildren(h('div', { class: 'empty' }, '还没有角色卡。导入一张角色卡，它的设定会显示在这里。'));
    }
    const cardId = persist.cardId ?? '';
    // 别的卡的草稿：换卡后不留（真要保存时 commitEdit 也会拒绝）
    for (const [k, e] of edits) if (e.cardId !== cardId) edits.delete(k);

    const greets = greetingList(c);
    const curSlot = currentGreetingSlot();
    const note = greetingNoteFor(cardId);
    const meta = cardMetaOf(c);
    const texts = Object.fromEntries(cardTextFields(c, { keepEmpty: true }).map(f => [f.key, f]));
    const dp = depthPromptOf(c);
    const sig = JSON.stringify([cardId, c.name, meta, SETTING_KEYS.map(k => texts[k]?.text ?? ''), dp, greets, curSlot, note, [...edits.keys()].sort(),
        isGuideCard(c), extraLine(c), cardBgSig()]);
    if (sig === drawn.sig && state.avatar === drawn.avatar && drawn.root && tab.contains(drawn.root)) return;

    const name = typeof c.name === 'string' && c.name ? c.name : '?';
    const head = h('div', { class: 'row cardinfo-head', 'data-fk': 'cardinfo-head' },
        // 头像用内存里的当前卡头像（单张，固定 32px 显示）；没有就画名字首字的占位，和 Meetup 列表同一套样式
        state.avatar ? h('img', { class: 'arch-avatar', decoding: 'async', src: state.avatar, alt: '' })
            : h('span', { class: 'arch-avatar arch-avatar-none' }, name.slice(0, 1)),
        h('b', { class: 'cardinfo-name' }, name));

    /** 这一块正在编辑就画编辑框（草稿从 edits 里填回），不然按 fallback 画只读的样子 */
    const block = (key, label, fallback) => (edits.has(key) ? editorBlock(key, label, edits.get(key)) : fallback());

    // ── 资料
    const avatarRow = h('div', { class: 'cardinfo-field cardinfo-short', 'data-fk': 'cardinfo-field', 'data-field': 'avatar' },
        h('div', { class: 'row cardinfo-row' }, h('b', null, '头像'),
            state.avatar ? h('img', { class: 'arch-avatar', decoding: 'async', src: state.avatar, alt: '' }) : h('span', { class: 'dim cardinfo-none' }, '（没有）'),
            h('span', { class: 'spacer' }),
            h('button', { type: 'button', class: 'btn', 'data-fk': 'cardinfo-avatar-pick', title: '选一张图片当头像（不裁剪，太大会等比缩小）',
                onclick: () => { if (state.card && guard()) avatarPicker.click(); } }, '换图'),
            state.avatar ? h('button', { type: 'button', class: 'btn', 'data-fk': 'cardinfo-avatar-remove', onclick: removeAvatar }, '移除') : null));
    const metaText = { name: String(c.name ?? ''), creator: meta.creator, characterVersion: meta.characterVersion, tags: meta.tags.join('，') };
    const profile = [
        avatarRow,
        ...Object.entries(SHORT_FIELDS).map(([k, label]) => block(k, label, () => shortBlock(k, label, metaText[k]))),
        block('creatorNotes', '作者备注（creator_notes）', () => textBlock(cardId, 'creatorNotes', '作者备注（creator_notes）', meta.creatorNotes)),
    ];

    // ── 设定
    const settings = SETTING_KEYS.map(k => {
        const f = texts[k];
        const label = f?.label ?? k;
        return block(k, label, () => textBlock(cardId, k, label, f?.text ?? '', { alwaysOpen: k === 'description' }));
    });
    const dpLabel = dp.prompt ? `深度提示（深度 ${dp.depth}，${dp.role}）` : '深度提示';
    settings.push(block('depthPrompt', '深度提示', () => textBlock(cardId, 'depthPrompt', dpLabel, dp.prompt)));

    // ── 开场白
    const many = greets.length > 1;
    const greetBlocks = greets.map((text, i) => {
        const key = slotKey(i);
        const label = many ? `开场白 ${i + 1}` : '开场白';
        const isCur = curSlot === i;
        const buttons = [
            many ? h('button', { type: 'button', class: 'ghost seg-edit-btn cardinfo-del', 'data-fk': 'cardinfo-greet-del', title: '删除这个开场白',
                onclick: e => { e.preventDefault(); e.stopPropagation(); deleteGreeting(i); } }, '删除') : null,
        ];
        const badge = isCur ? h('span', { class: 'badge cardinfo-cur' }, '当前') : null;
        // 拖动排序的把手：只有一条时没有可排的，显示成禁用（不能改的其它情况在落下时由 guard 提示）
        const handle = dragHandle(!many);
        return edits.has(key) ? editorBlock(key, label, edits.get(key), handle) : textBlock(cardId, key, label, text, { buttons, badge, handle });
    });
    // 开场白单独装进一个容器：拖动排序只认它的直接子元素（每条开场白一块），资料 / 设定那些块不参与
    const greetList = h('div', { class: 'cardinfo-greets', 'data-fk': 'cardinfo-greets' }, ...greetBlocks);
    attachDragSort(greetList, { item: '.cardinfo-field', handle: '.drag-handle', onMove: (from, to) => moveGreeting(from, to),
        ids: () => (state.card ? greetingList(state.card) : []), scope: () => persist.cardId });

    const guideNote = isGuideCard(c)
        ? h('div', { class: 'dim cw-note', 'data-fk': 'cardinfo-guide-note' }, '这是内置的说明书，网站更新时会被换成新版，在这里的修改不会保留；想要自己的版本请导出后另存一张。')
        : null;
    const root = h('div', { class: 'cardinfo' },
        head, guideNote,
        h('div', { class: 'section-title' }, '资料'), ...profile,
        h('div', { class: 'section-title' }, '聊天背景'), cardBgSection(),
        h('div', { class: 'section-title' }, '设定'), ...settings,
        h('div', { class: 'section-title' }, '开场白'), greetList,
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', 'data-fk': 'cardinfo-greet-add', title: '在最后加一个备选开场白', onclick: addGreeting }, '加一条')),
        note ? h('div', { class: 'dim cw-note', 'data-fk': 'cardinfo-greet-note' }, note) : null,
        h('div', { class: 'dim cardinfo-extra', 'data-fk': 'cardinfo-extra' }, extraLine(c)),
        avatarPicker);
    tab.replaceChildren(root);
    drawn = { sig, avatar: state.avatar, root };
}
