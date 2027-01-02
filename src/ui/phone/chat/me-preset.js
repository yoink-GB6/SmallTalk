// 「Me」→「聊天预设」：手机聊天预设库（2026-12-05，docs/NOTES.md「手机：聊天预设库」）。
//   列出所有预设，每套可以展开 / 折叠看内容和编辑；新建、复制、改名、删除、导入、导出、设为私聊默认 / 群聊默认（2026-12-30 起分两个，types.js「补记：聊天预设分私聊默认和群聊默认」）。样子照 RP 的预设页（列表 + 展开编辑），但不和 RP 预设互通。
//   「默认聊天预设」（id 'default'）永远在第一个，不能删（只能「恢复出厂」）。每个会话用哪套在聊天右上角菜单「聊天预设」里选（chat-room.js 的面板），
//   面板里展开编辑用的是这里导出的同一个编辑器（makePresetEditor）：改的是库里那一份，所有用它的会话一起变。
//
// 编辑器：保存 = saveChatPreset({id, 改了的那几个字段})：数据层把它和现在的合并后规范化再整份存。所以这里只交「改了的字段」；
// 超范围的数字、非法的采样参数由数据层夹回去，保存完我们再读回来显示。文本框用 change 事件（改完离开输入框才触发）保存，不是每敲一个字写一次。
//
// 和别的页一样，不整页重画：数据层写完会通知「变了」，这时如果重画，用户正点向下一个框，新框会被弄没。
// 所以列表只在「结构」变了（增删、改名、两个默认、展开、在用的会话数）时才重画，否则只让各编辑器把数据填回没有焦点的框。

import { h, toast, download, uid } from '../../dom.js';
import { PRESET_NUMBERS, DEFAULT_PRESET_ID, presetLibrary, globalPresetId, effectivePresetId, MARKER_LABELS, BLOCK_NAME_MAX } from '../../../phone-data.js';
import { sessionsUsing, deletePresetPlan, globalPresetPlan, PRESET_FILE_MAX_BYTES } from '../../../phone-presets.js';
import { phoneMem, saveChatPreset, deleteChatPreset, resetDefaultPreset, createChatPreset, setGlobalPreset, exportChatPreset, importChatPresetText, sessionsUsingPreset, chatPresets } from '../phone-store.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';
import { askConfirm, askText } from './chat-ui.js';
import { catchUpBeforeFollow } from '../phone-auto.js';   // 循环依赖：只在函数体里用

/** 采样参数：key → [显示名, 说明, 最小, 最大, 步长]。temperature / max_tokens 常用，放外面；其余放「更多」里 */
const PARAMS_MAIN = [
    ['temperature', '温度', '越高越爱发挥，越低越稳。留空 = 用接口自己的默认。', 0, 2, 0.05],
    ['max_tokens', '最大回复长度', '一次回复最多多少 token。留空 = 不限制（可能被接口截断）。', 1, 200000, 1],
];
const PARAMS_MORE = [
    ['top_p', 'top_p', '只在概率最高的一批词里选。留空 = 默认。', 0, 1, 0.05],
    ['frequency_penalty', '频率惩罚', '越高越不爱重复用同一个词。留空 = 默认。', -2, 2, 0.1],
    ['presence_penalty', '存在惩罚', '越高越爱换新话题。留空 = 默认。', -2, 2, 0.1],
];

/** 库里的某一套（规范化过）；不在了 = null */
const presetById = id => presetLibrary(phoneMem.record).find(p => p.id === id) ?? null;

/** 「改完之后」的 PhoneRecord（只给 catchUpBeforeFollow 判断用，不存）：库里 id 那一套打上 patch（没存过的 'default' = 内置那份，本来就跟随时间，不用管） */
const withPresetPatch = (id, patch) => ({ ...phoneMem.record, presets: (phoneMem.record?.presets ?? []).map(p => (p?.id === id ? { ...p, ...patch } : p)) });

// ── 条目行（聊天预设和 Alter 的条目页共用，2027-01-02）：只管长什么样，数据和保存由调用方给的回调做 ──

/**
 * 一行条目：勾选框 = 启用，点名字展开，右边的排序 / 删除由调用方放进 tail，展开的内容放 body。
 * @param {{fk: string, id: string, marker?: string, label: string, title?: string, badge?: string, enabled?: boolean, section?: boolean, open?: boolean,
 *   onEnable?: (on: boolean) => void, onToggle?: () => void, tail?: Node[], body?: Node|null}} o
 *   fk：data-fk 的前缀；marker：占位条目的种类（样子不同）；没给 onEnable = 没有勾选框，没给 onToggle = 名字不能点
 */
export function blockRowEl({ fk, id, marker = '', label, title = null, badge = '', enabled = true, section = false, open = false, onEnable = null, onToggle = null, tail = [], body = null }) {
    // class 别叫 ph-me-block：那是「现在不能改」说明条的 class，applyBlocked 会把它藏起来、清空
    return h('div', { class: `pitem ph-me-pblock${marker ? ' marker' : ''}${enabled ? '' : ' disabled'}${section ? ' section' : ''}${open ? ' open' : ''}`, 'data-fk': fk, 'data-bid': id, ...(marker ? { 'data-marker': marker } : {}) },
        h('header', null,
            onEnable ? h('input', { type: 'checkbox', checked: enabled, 'aria-label': '启用', 'data-w': '', 'data-fk': `${fk}-on`, onchange: e => onEnable(e.target.checked) }) : null,
            // 名字只当文字显示（导入的别人的预设也一样，不当 HTML）
            h('span', { class: 'name', title, ...(onToggle ? { role: 'button', tabindex: 0, 'aria-expanded': String(open), 'data-fk': `${fk}-name`, onclick: onToggle,
                onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } } } : {}) }, label),
            badge ? h('span', { class: 'badge' }, badge) : null,
            ...tail),
        body);
}

/** 文字条目展开后的编辑区：条目名（onName 没给 = 名字不能改，不出这个框）+ 内容，离开输入框时存；extra = 接在下面的东西 */
export function blockEditorEl({ fk, id, name, content, onName = null, onText, extra = null }) {
    const title = onName ? h('input', { type: 'text', class: 'ph-me-input', value: name, maxlength: BLOCK_NAME_MAX, 'aria-label': '条目名', 'data-w': '', 'data-fk': `${fk}-title`, 'data-bid': id, onchange: e => onName(e.target.value) }) : null;
    const ta = h('textarea', { class: 'ph-me-textarea', rows: 6, spellcheck: false, 'aria-label': `${name || '条目'}的内容`, 'data-w': '', 'data-fk': `${fk}-text`, 'data-bid': id, onchange: e => onText(e.target.value) });
    ta.value = content;
    return h('div', { class: 'body' }, title, ta, extra);
}

/** 「删除条目」的小叉 */
export const blockRemoveEl = (fk, onclick) => h('button', { class: 'ghost', type: 'button', title: '删除条目', 'data-w': '', 'data-fk': `${fk}-del`, onclick }, '✕');

/** 整个换掉条目列表，焦点和选区还给原来那个框（不然用户正点向下一个框会被弄没） */
export function replaceBlockRows(listEl, rows) {
    const a = document.activeElement;
    const keep = a && listEl.contains(a) ? { fk: a.dataset.fk, bid: a.dataset.bid ?? a.closest('[data-bid]')?.dataset.bid, s: a.selectionStart, e: a.selectionEnd } : null;
    listEl.replaceChildren(...rows);
    if (!keep?.fk) return;
    const again = [...listEl.querySelectorAll(`[data-fk="${keep.fk}"]`)].find(x => (x.dataset.bid ?? x.closest('[data-bid]')?.dataset.bid) === keep.bid);
    if (again) { again.focus(); try { if (keep.s != null) again.setSelectionRange(keep.s, keep.e); } catch { /* 勾选框没有选区 */ } }
}

/**
 * 一套预设的编辑器（Me 的预设库和会话菜单的「聊天预设」面板共用）。id 固定：改的永远是库里这一份。
 * @param {string} id
 * @returns {{el: HTMLElement, sync: (forceKeys?: string[]) => void}}
 */
export function makePresetEditor(id) {
    /** key → {sync(preset, force)}。sync 把数据填回框里 */
    const fields = {};
    const current = () => presetById(id);

    // 保存排队一个一个做：params 是整个对象一起换，改它要先读「现在的」，连着改两项时后一项得等前一项写完再读，不然会把前一项盖掉。
    // patch 可以是函数：轮到它时才现算（读到的才是最新的）
    let chain = Promise.resolve();
    function save(patch, forceKeys = []) {
        chain = chain.then(async () => {
            if (!current()) return;   // 这套已经被删了：不再存（不然会以同一个 id 复活）
            await attempt(() => saveChatPreset({ id, ...(typeof patch === 'function' ? patch() : patch) }));
            sync(forceKeys);   // 被夹回范围 / 被拒的值要退回显示：即使框里还有焦点也改
        });
        return chain;
    }

    // ── 条目列表（2026-12-08 条目式，phone-data.js「条目式预设」）──
    // 样子照 RP「预设」页的条目列表（tab-preset.js renderPresetTab：.plist / .pitem、勾选框 = 启用、↑ ↓ 排序、✕ 删除、点名字展开编辑）。
    // 那边的函数绑着 state.preset（当前 RP 预设），不能直接拿来用，这里照同样的交互、用同一套 class 写一份薄的。
    // 每次开关 / 排序 / 增删 / 改名 / 改内容（离开输入框）都把整个 blocks 交给 saveChatPreset（先读「现在的」再改，排在 save 的队里）。
    // 列表只在「结构」变了（顺序、开关、名字、空不空、展开）时重画；重画时把焦点还给原来那个框（不然用户正点向下一个框会被弄没）。
    const openBlocks = new Set();   // 展开着的条目 id（只在内存里；默认都收起，80 条时也能用）
    const blockList = h('div', { class: 'plist ph-me-blocklist', 'data-fk': 'me-preset-blocks' });
    let blockShape = '';
    /** 改条目：fn(现在的 blocks 拷贝) 返回新的 blocks */
    const editBlocks = (fn, force = []) => save(() => ({ blocks: fn((current()?.blocks ?? []).map(b => ({ ...b }))) }), ['blocks', ...force]);
    const move = (bid, dir) => editBlocks(list => {
        const i = list.findIndex(b => b.id === bid), j = i + dir;
        if (i < 0 || j < 0 || j >= list.length) return list;
        [list[i], list[j]] = [list[j], list[i]];
        return list;
    });
    const patchBlock = (bid, patch) => editBlocks(list => list.map(b => (b.id === bid ? { ...b, ...patch } : b)));
    async function removeBlock(b) {
        if (!await askConfirm({ title: `删除条目「${b.name || '（未命名条目）'}」？`, text: '内容会一并删掉（改的是这一套本身，所有用它的会话一起变）。', ok: '删除' })) return;
        openBlocks.delete(b.id);
        await editBlocks(list => list.filter(x => x.id !== b.id));
    }
    function addBlock() {
        const nb = { id: uid(), name: '新条目', content: '', enabled: true };
        openBlocks.add(nb.id);
        // 加在「聊天记录」占位前面（进第一条 system，最常见的用法）；要放到后面可以再往下移
        editBlocks(list => { const at = list.findIndex(b => b.marker === 'history'); list.splice(at < 0 ? list.length : at, 0, nb); return list; });
    }
    const markerHint = {
        profile: '程序在这里放世界书；预设里没有「开头设定」这条时，还会先放一段出厂的角色介绍（角色卡、你的资料）。只能移动。',
        rules: '程序在这里放搜图、日历、换头像、转账、外卖、群成员、朋友圈的规则和表情清单（开关在「聊天设置」→「规则」）。只能移动。',
        history: '它上面的条目拼成最前面的系统提示；下面的条目放在聊天记录之后（每次请求的最后一条系统说明里）。只能移动。',
    };
    function blockRow(b, i, n) {
        // 到头了的箭头标 data-off：applyBlocked 放开 data-w 之后再灰回去（见 sync）
        const arrow = (fk, label, off, dir) => h('button', { class: 'ghost', type: 'button', title: label, 'data-w': '', 'data-fk': fk, ...(off ? { 'data-off': '' } : {}), disabled: off, onclick: () => move(b.id, dir) }, dir < 0 ? '↑' : '↓');
        const arrows = [arrow('me-preset-block-up', '上移', i === 0, -1), arrow('me-preset-block-down', '下移', i === n - 1, 1)];
        const fk = 'me-preset-block';
        if (b.marker) return blockRowEl({ fk, id: b.id, marker: b.marker, label: MARKER_LABELS[b.marker], title: markerHint[b.marker], badge: '占位', tail: arrows });
        const isOpen = openBlocks.has(b.id);
        const section = !b.content.trim();   // 空内容 = 分节标题（别的应用里的用法），不出字
        const note = b.id === 'traits' ? '群聊里这条原样带上（不换 {{char}} 这类占位符），所以写「你」「对方」。'
            : b.id === 'sys' || b.id === 'format' ? '群聊里这条的位置换成程序写的群版本（这里的内容和开关只管私聊）。' : '';
        return blockRowEl({ fk, id: b.id, label: b.name || '（未命名条目）', badge: section ? '空' : '', enabled: b.enabled, section, open: isOpen,
            onEnable: on => patchBlock(b.id, { enabled: on }),
            onToggle: () => { if (openBlocks.has(b.id)) openBlocks.delete(b.id); else openBlocks.add(b.id); renderBlocks(true); },
            tail: [...arrows, blockRemoveEl(fk, () => removeBlock(b))],
            body: isOpen ? blockEditorEl({ fk, id: b.id, name: b.name, content: b.content, onName: name => patchBlock(b.id, { name }), onText: content => patchBlock(b.id, { content }),
                extra: note ? h('span', { class: 'ph-me-hint' }, note) : null }) : null });
    }
    /** 画条目列表。force：不管结构变没变都重画（展开 / 收起时） */
    function renderBlocks(force = false) {
        const p = current();
        if (!p) return;
        const shape = JSON.stringify([...openBlocks, '|', ...p.blocks.map(b => (b.marker ? b.id : [b.id, b.name, b.enabled, !b.content.trim()]))]);
        if (force || shape !== blockShape) {
            blockShape = shape;
            replaceBlockRows(blockList, p.blocks.map((b, i) => blockRow(b, i, p.blocks.length)));
            blocked();
            return;
        }
        // 结构没变：只把内容填回没有焦点的框
        for (const ta of blockList.querySelectorAll('[data-fk="me-preset-block-text"]')) {
            const b = p.blocks.find(x => x.id === ta.dataset.bid);
            if (b && document.activeElement !== ta) ta.value = b.content;
        }
    }
    fields.blocks = { sync: () => renderBlocks() };
    function blocksField() {
        return h('div', { class: 'ph-me-field ph-me-blockfield' },
            h('span', { class: 'ph-me-label' }, '条目'),
            h('span', { class: 'ph-me-hint' }, '从上到下就是拼进提示的顺序；勾选框 = 启用，点名字展开编辑。条目里可以用 {{char}}（角色名）、{{user}}（你的名字）、{{description}}、{{personality}}、{{scenario}}、{{persona}} 和其他酒馆宏，还有 {{maxBubbles}}（换成下面「一次最多几条」的数字）。内容空着的条目不发（可以当分节标题）。'),
            blockList,
            h('div', { class: 'ph-me-btnrow' }, h('button', { class: 'btn ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-preset-block-add', onclick: addBlock }, '＋ 新增条目')));
    }

    // ── 整数 ──
    // 2026-12-15：允许清空——清空保存成 null（= 不限 / 全部），重开仍是空的，placeholder 说明空着是什么意思；界面上不写范围
    function intField(key, label, hint, emptyHint) {
        const r = PRESET_NUMBERS[key];
        const input = h('input', { type: 'number', class: 'ph-me-input', min: r.min, step: 1, placeholder: emptyHint, 'aria-label': label, 'data-w': '', 'data-fk': `me-preset-${key}` });
        input.addEventListener('change', () => {
            const v = input.value.trim();
            if (v === '') return save({ [key]: null }, [key]);
            if (!Number.isFinite(Number(v))) return sync([key]);   // 写了不是数字的东西 = 不改，退回原值
            save({ [key]: Number(v) }, [key]);
        });
        fields[key] = { sync: (p, force) => { if (force || document.activeElement !== input) input.value = p[key] === null || p[key] === undefined ? '' : String(p[key]); } };
        return h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, label), input, h('span', { class: 'ph-me-hint' }, hint));
    }

    // ── 开关 ──
    function boolField(key, label, hint) {
        const cb = h('input', { type: 'checkbox', 'aria-label': label, 'data-w': '', 'data-fk': `me-preset-${key}` });
        cb.addEventListener('change', async () => {
            const v = cb.checked;
            // 「跟随现实时间」（timeHint）从关到开（2026-12-15）：【先】把用这套的会话的「已处理到」推到现在，再存——关着期间日历上到点的事算过去了，
            // 重新打开后不会给每个好友一口气补发（phone-auto.js catchUpBeforeFollow，同 me-background.js 打开「日历到点」）
            if (key === 'timeHint' && v) await catchUpBeforeFollow(withPresetPatch(id, { timeHint: true }));
            save({ [key]: v }, [key]);
        });
        fields[key] = { sync: p => { cb.checked = !!p[key]; } };
        return h('label', { class: 'ph-me-field check' }, cb, h('span', { class: 'ph-me-label' }, label), h('span', { class: 'ph-me-hint' }, hint));
    }

    // ── 「每次带上最近的气泡数」（history）：data-fk 沿用 Me 首页时的 'me-history' ──
    function historyField() {
        const r = PRESET_NUMBERS.history;
        const input = h('input', { type: 'number', class: 'ph-me-input ph-me-histnum', min: r.min, step: 1, placeholder: '全部', 'aria-label': '每次带上最近的气泡数', 'data-w': '', 'data-fk': 'me-history' });
        input.addEventListener('change', () => {
            const v = input.value.trim();
            if (v === '') return save({ history: null }, ['history']);   // 清空 = 全部带上（null；0 才是一条都不带）
            if (!Number.isFinite(Number(v))) return sync(['history']);
            save({ history: Number(v) }, ['history']);
        });
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
        fields.history = { sync: (p, force) => { if (force || document.activeElement !== input) input.value = p.history === null || p.history === undefined ? '' : String(p.history); } };
        return h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '每次带上最近的气泡数'), input,
            h('span', { class: 'ph-me-hint' }, '发给对方的最近聊天条数，空着 = 全部；越多越费额度，不会删除聊天记录。'));
    }

    // ── 采样参数（params 是整个对象一起换，所以先拷现在的、改一项、整个交过去；留空 = 去掉这一项） ──
    function paramField([key, label, hint, min, max, step]) {
        const input = h('input', { type: 'number', class: 'ph-me-input', min, max, step, placeholder: '默认', 'aria-label': label, 'data-w': '', 'data-fk': `me-preset-p-${key}` });
        input.addEventListener('change', () => {
            const v = input.value.trim();
            save(() => {
                const params = { ...(current()?.params ?? {}) };
                if (v === '' || !Number.isFinite(Number(v))) delete params[key]; else params[key] = Number(v);
                return { params };
            }, [`p-${key}`]);
        });
        fields[`p-${key}`] = { sync: (p, force) => { if (force || document.activeElement !== input) input.value = p.params?.[key] === undefined ? '' : String(p.params[key]); } };
        return h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, label), input, h('span', { class: 'ph-me-hint' }, hint));
    }

    const el = h('div', { class: 'ph-me-preset-editor', 'data-fk': 'me-preset-editor', 'data-id': id },
        blocksField(),
        // 总长度上限（contextTokens）没有输入框（2026-11-29 用户定的）：它只是个很大的保险丝，和上面的「气泡数」不该一起管
        h('div', { class: 'ph-me-group' }, intField('maxBubbles', '一次最多几条', '对方一次最多回几条短消息。', '不限')),
        // 字段名 timeHint 不变（存储 / 导入导出 / 备份都叫它），2026-12-15 起含义扩成「跟随现实时间」的总开关（types.js「补记：跟随现实时间」）
        boolField('timeHint', '跟随现实时间', '开着：角色知道现在几点、你隔了多久才回，会按时间主动找你、到点提醒日程。关着：用这套预设的聊天不显示也不发送现实时间，主动消息和日程提醒不会自己来，时间由你在聊天里自己说。'),
        h('div', { class: 'ph-me-group' }, historyField()),
        h('div', { class: 'ph-me-group' }, PARAMS_MAIN.map(paramField)),
        h('details', { class: 'ph-me-more' }, h('summary', null, '更多'), h('div', { class: 'ph-me-group' }, PARAMS_MORE.map(paramField))));

    /** 把数据填回各个框。forceKeys：这几个框即使有焦点也改 */
    function sync(forceKeys = []) {
        const p = current();
        if (!p) return;
        for (const [key, f] of Object.entries(fields)) f.sync(p, forceKeys.includes(key));
        blocked();
    }
    /** 「现在不能改」时灰掉；到头了的排序箭头（data-off）一直灰着 */
    function blocked() {
        applyBlocked(el);
        for (const b of el.querySelectorAll('[data-off]')) b.disabled = true;
    }
    sync();
    return { el, sync };
}

/** 有几个会话实际在用这套（按会话目录同步算，列表上显示用） */
const usingCount = id => sessionsUsing(phoneMem.index.sessions, id, (p, group) => effectivePresetId(phoneMem.record, p, group)).length;

/** 读一个聊天预设文件进库（这一页和 Prepreset 的「导入预设」共用）。大文件先拦下，不读进内存（parsePresetFile 里也按文字再查一遍） */
export async function importChatPresetFile(file) {
    if (file.size > PRESET_FILE_MAX_BYTES) throw new Error('文件太大了（手机聊天预设文件不会超过 1 MB），没有导入');
    return importChatPresetText(await file.text());
}

/** 导入之后的提示：「导入了 N 条（开着 M 条）」+ 补充（回复长度沿用默认、正则没导入……）；新的一套只是加进库里，不切换任何会话 */
export function chatPresetImportedText(r) {
    if (r.dup) return `已经有一样的「${r.name}」了，没有重复导入`;
    const head = r.renamed ? `已导入，名字撞了，叫「${r.preset.name}」` : `已导入「${r.preset.name}」`;
    return [`${head}：${r.count} 条（开着 ${r.enabled} 条）`, ...(r.notes ?? [])].join('；');
}

/**
 * 删一套聊天预设（这一页的「删除」和 Prepreset 的抽屉共用）：先问，再推「已处理到」，再删。
 * @param {{id: string, name: string}} p
 * @returns {Promise<boolean|null>}  true = 删了；false = 没删成（已提示原因）；null = 用户取消
 */
export async function removeChatPreset(p) {
    const used = await sessionsUsingPreset(p.id);
    const text = (used ? `现在有 ${used} 个会话在用它，删掉后它们改用默认的那套。` : '现在没有会话在用它。')
        + (p.id === globalPresetId(phoneMem.record) ? '它是私聊默认：删掉后私聊默认会改回「默认聊天预设」。' : '')
        + (p.id === phoneMem.record?.groupDefaultPresetId ? '它是群聊默认：删掉后群聊跟着私聊默认走。' : '') + '删掉就找不回来了（可以先导出留一份）。';
    if (!await askConfirm({ title: `删除聊天预设「${p.name}」？`, text, ok: '删除' })) return null;
    // 用它的会话回落到各自的默认，可能因此变回「跟随现实时间」：先推「已处理到」（理由见 timeHint 那个开关）。
    // 会话上还写着它的 presetId 也没关系：改完的记录里没有这一套，解析时就当没写
    await catchUpBeforeFollow(deletePresetPlan(phoneMem.record, [], p.id)?.record ?? phoneMem.record);
    return await attempt(async () => { await deleteChatPreset(p.id); return true; }) === true;
}

/**
 * 把库里 id 那一套的正文整份换掉（Prepreset 的「替换原本的预设」），id、名字不变，用它的会话一起变。body = 完整的正文（prepreset.js preDraftBody）。
 * 原来不跟随现实时间、换成跟随的：先推「已处理到」（理由见 timeHint 那个开关）。写不了 = 抛带原因的 Error。返回存下来的那份。
 */
export async function replaceChatPreset(id, body) {
    if (body.timeHint) await catchUpBeforeFollow(withPresetPatch(id, { timeHint: true }));
    return saveChatPreset({ ...body, id });
}

/** Me →「聊天预设」整页 */
export function makePreset() {
    const note = blockNote();
    const open = new Set();          // 展开着的预设 id（只在内存里）
    const editors = new Map();       // id → 编辑器（展开过就留着，不重建：重建会把正在输入的框弄没）
    const list = h('div', { class: 'ph-me-presetlist', 'data-fk': 'me-preset-list' });
    const fileInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true, 'data-fk': 'me-preset-file' });
    let shape = '';

    fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (!file) return;
        const r = await attempt(() => importChatPresetFile(file));
        if (!r) return;
        if (!r.dup) open.add(r.preset.id);
        toast(chatPresetImportedText(r));
        sync();
    });

    const newBtn = h('button', { class: 'btn ph-me-btn primary', type: 'button', 'data-w': '', 'data-fk': 'me-preset-new', onclick: async () => {
        const p = await attempt(() => createChatPreset());
        if (p) { open.add(p.id); sync(); }
    } }, '新建');
    const importBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-preset-import', title: '导入从 Juttu 手机里导出的聊天预设文件（.json），也认别的手机聊天应用导出的聊天预设；酒馆 / RP 预设不认', onclick: () => fileInput.click() }, '导入');

    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'preset' }, note,
        h('p', { class: 'ph-me-dim' }, '标着「私聊」的那套是所有私聊默认用的，标着「群聊」的是所有群聊默认用的；想让某个会话单独用别的，在聊天右上角菜单的「聊天预设」里选。改完离开输入框就保存，改的是那一套本身，所有用它的会话一起变。'),
        h('div', { class: 'ph-me-btnrow' }, newBtn, importBtn, fileInput),
        list);

    /**
     * 「设为私聊默认」「设为群聊默认」：只改那一个默认 id，没单独选过预设的那种会话改用它，单独选过的不变（风险小，不弹确认）。
     * 跟着默认走的会话可能因此从「不跟随现实时间」变回「跟随」：先推「已处理到」（catchUpBeforeFollow，理由见 timeHint 那个开关）
     */
    async function setDefault(id, group) {
        const ok = await attempt(async () => {
            const plan = globalPresetPlan(phoneMem.record, id, group);
            if (plan) await catchUpBeforeFollow(plan.record);
            await setGlobalPreset(id, { group });
            return true;
        });
        if (ok) toast(group ? '群聊都会改用它；单独选过预设的群不变。'
            : phoneMem.record?.groupDefaultPresetId ? '私聊都会改用它；单独选过预设的私聊不变。'
                : '私聊都会改用它，群聊还没选过默认，也跟着用它；单独选过预设的会话不变。');
        sync();
    }

    function row(p, gid, ggid) {
        const isOpen = open.has(p.id);
        const n = usingCount(p.id);
        const toggle = () => { if (open.has(p.id)) open.delete(p.id); else open.add(p.id); sync(); };
        const head = h('button', { class: 'ph-me-preset-head', type: 'button', 'data-fk': 'me-preset-toggle', 'aria-expanded': String(isOpen), onclick: toggle },
            h('span', { class: 'ph-me-preset-name', 'data-fk': 'me-preset-name' }, p.name),
            p.id === gid ? h('span', { class: 'ph-me-badge', 'data-fk': 'me-preset-isglobal', title: '私聊默认用这套' }, '私聊') : null,
            p.id === ggid ? h('span', { class: 'ph-me-badge', 'data-fk': 'me-preset-isgroup', title: '群聊默认用这套' }, '群聊') : null,
            h('span', { class: 'ph-me-preset-count' }, n ? `${n} 个会话在用` : '没有会话在用'),
            h('span', { class: 'ph-me-preset-caret', 'aria-hidden': 'true' }, isOpen ? '▾' : '▸'));
        const box = h('div', { class: 'ph-me-preset' + (isOpen ? ' open' : ''), 'data-fk': 'me-preset-item', 'data-id': p.id }, head);
        if (!isOpen) return box;
        const isDefault = p.id === DEFAULT_PRESET_ID;
        // o.disabled：这一项本身现在没意义（灰掉）；标 data-off，applyBlocked 把 data-w 的按钮都放开之后再灰回去（见 sync）
        const btn = (fk, label, fn, o = {}) => h('button', { class: 'btn ph-me-btn' + (o.danger ? ' danger' : ''), type: 'button', 'data-fk': fk, ...(o.ro ? {} : { 'data-w': '' }), ...(o.disabled ? { 'data-off': '' } : {}), disabled: !!o.disabled, onclick: fn }, label);
        const actions = h('div', { class: 'ph-me-btnrow' },
            btn('me-preset-rename', '改名', async () => {
                const name = await askText({ title: '给这套预设改名', value: p.name, rows: 1, maxLength: 40 });
                if (name == null || !name.trim() || name.trim() === p.name) return;
                const r = await attempt(() => saveChatPreset({ id: p.id, name }));
                if (r && r.name !== name.trim()) toast(`已经有叫「${name.trim()}」的了，改成「${r.name}」`);
                sync();
            }),
            btn('me-preset-copy', '复制', async () => { const c = await attempt(() => createChatPreset({ from: p.id })); if (c) { open.add(c.id); sync(); } }),
            btn('me-preset-export', '导出', () => { const x = exportChatPreset(p.id); if (x) download(x.fileName, JSON.stringify(x.file, null, 2)); }, { ro: true }),
            btn('me-preset-global', '设为私聊默认', () => setDefault(p.id, false), { disabled: p.id === gid }),
            // 灰 = 已经明确选了它。群聊只是跟着私聊默认用到这套时仍能点（= 定下来，以后私聊默认换了群聊不跟着变）
            btn('me-preset-group', '设为群聊默认', () => setDefault(p.id, true), { disabled: p.id === phoneMem.record?.groupDefaultPresetId }),
            isDefault
                ? btn('me-preset-reset', '恢复出厂', async () => {
                    if (!await askConfirm({ title: '把默认聊天预设恢复成出厂的样子？', text: '你改过的内容会丢掉，用它的会话都会跟着回到出厂的文字。', ok: '恢复出厂' })) return;
                    // 出厂的「跟随现实时间」是开着的：先推「已处理到」（同上）
                    await catchUpBeforeFollow({ ...phoneMem.record, presets: (phoneMem.record?.presets ?? []).filter(x => x?.id !== DEFAULT_PRESET_ID) });
                    await attempt(() => resetDefaultPreset());
                    editors.get(p.id)?.sync(['blocks', 'maxBubbles', 'timeHint', 'history', ...[...PARAMS_MAIN, ...PARAMS_MORE].map(x => `p-${x[0]}`)]);
                    sync();
                }, { danger: true, disabled: !chatPresets().some(x => x.id === DEFAULT_PRESET_ID) })
                : btn('me-preset-delete', '删除', async () => {
                    const ok = await removeChatPreset(p);
                    if (ok === null) return;
                    if (ok) { open.delete(p.id); editors.delete(p.id); }
                    sync();
                }, { danger: true }));
        let ed = editors.get(p.id);
        if (!ed) { ed = makePresetEditor(p.id); editors.set(p.id, ed); }
        box.append(h('div', { class: 'ph-me-preset-body' }, actions, ed.el));
        return box;
    }

    function sync() {
        const lib = presetLibrary(phoneMem.record);
        const gid = globalPresetId(phoneMem.record), ggid = globalPresetId(phoneMem.record, true);
        for (const id of [...open]) if (!lib.some(p => p.id === id)) { open.delete(id); editors.delete(id); }
        // 列表的「结构」：没变就不重画（不打断正在输入的框），只把数据填回各编辑器
        const next = JSON.stringify([gid, ggid, phoneMem.record?.groupDefaultPresetId, [...open], chatPresets().some(x => x.id === DEFAULT_PRESET_ID), Object.values(phoneMem.index.sessions ?? {}).some(e => e?.presetId),
            lib.map(p => [p.id, p.name, usingCount(p.id)])]);
        if (next !== shape) { shape = next; list.replaceChildren(...lib.map(p => row(p, gid, ggid))); }
        for (const [id, ed] of editors) if (open.has(id)) ed.sync();
        applyBlocked(el);
        for (const b of el.querySelectorAll('[data-off]')) b.disabled = true;
    }

    // 第一次进来：私聊默认那套展开着（最常改的就是它）；之后展开 / 折叠由用户决定（只在内存里）
    let first = true;
    return { el, render: async () => { if (first) { first = false; open.add(globalPresetId(phoneMem.record)); } shape = ''; sync(); }, sync: () => sync() };
}
