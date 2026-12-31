// 检查器「预设」页：顶部是预设选择器（切换 / 导入新增 / 改名 / 删除 / 导出），下面是当前预设的条目列表、
// 启用 / 排序 / 删除 / 新增 / 导入条目、条目编辑器。
//
// 这一页的界面有两处用（2026-12-30）：RP 的「预设」页，和 Reading 的书评预设（ui/phone/reading/reading-preset-page.js）。
// 两个库都是酒馆预设的原格式、互不相干，所以画法和编辑只有一份，读写哪个库由「预设来源」src 决定（形状见下面 PresetSource）：
//   · RP 的来源是这个文件里的 RP：改的是 state.preset（= 当前预设），存到哪个键由 state.js 负责（只重写当前预设那一条）；
//   · 书评的来源在 reading-preset-page.js，写进手机记录。
// 里面的函数一律【要求】传 src、没有默认值：漏传会当场报错，不会悄悄改到 RP 的预设上。

import { $, h, download, uid, toast } from './dom.js';
import { confirmBox, promptBox } from './dialog.js';   // 页内确认框 / 输入框（叶子模块，代替原生 confirm / prompt）
import { state, ui, preset, save, DEFAULT_PRESET, presets, listPresets, switchPreset, deleteCurrentPreset, deleteOtherPreset, renameCurrentPreset, presetBlocked } from './state.js';
import { store } from '../store.js';
import { presetKey, isPresetRecord, cleanPresetBody } from '../migrate.js';
import { refreshPreview } from './pipeline.js';
import { renderTopbar, renderAll, renderInspector } from './shell.js';
import { keepView } from './keep-view.js';
import { attachDragSort, dragHandle } from './drag-sort.js';   // 叶子模块：条目的拖动排序
import { pickJson } from './importer.js';
import { pickAndImportFiles } from './pick-import-files.js';
import { importFiles } from './importer.js';
import { sanitizePreset } from '../preset-sanitize.js';
import { STYLE_REF_ID, STYLE_REF_PROMPT, virtualStyleRefAt } from '../style-ref.js';
import { askRegexFate, moveAndFlush, undoMove, refreshRegexViews, moveSummary } from './regex-delete.js';
import { enabledScripts } from '../regex-move.js';

// ───────────────────────────── 检查器：预设 ─────────────────────────────

/**
 * 预设来源：这一页画的、改的是哪个库。
 * @typedef {Object} PresetSource
 * @property {() => HTMLElement} root       画在哪个元素里（它自己就是滚动的那一层）
 * @property {() => Node[]} top             每次重画都挂在最上面的节点
 * @property {() => boolean} pending        当前这套还没读回来
 * @property {() => Object} preset          当前这套的本体（只看不改）
 * @property {() => Object} own             要改之前调：返回可以原地改的那份本体
 * @property {() => void} save              改了本体之后：排一次保存
 * @property {() => void} after             改了之后还要跟着刷新的别处
 * @property {{openPrompts: Set<string>, sampOpen?: boolean}} view   展开状态放哪（对象本身，会改它的字段）
 * @property {any[][]} samplers             采样参数列哪几项（SAMPLERS 里挑）
 * @property {string} sampTitle
 * @property {string} sampHint
 * @property {boolean} squash               有没有「合并连续 system」
 * @property {boolean} [styleRef]           有没有「文风参考（开场白）」这个占位（只有 RP 有）
 * @property {() => HTMLElement[]} options  选择器里的选项
 * @property {(value: string) => Promise<any>} switchTo
 * @property {() => string} name            当前这套的名字
 * @property {() => () => boolean} mark     记下现在是哪一套，返回「现在还是不是它」（弹框开着的时候可能换了）
 * @property {() => boolean} canRename
 * @property {(name: string) => any} rename   返回实际用的名字；没改 = null
 * @property {() => boolean} canDelete
 * @property {() => any} remove             点「删除」：确认、删、提示都由来源做
 * @property {() => any} importFiles        点「导入」
 * @property {() => HTMLElement[]} buttons  「导入」和「改名」之间多出来的按钮
 * @property {() => void} [painted]         每次重画完
 */

/** 当前生效的顺序表：character_id 100001，没有就取第一个（和 assemble.js 的选择规则一致） */
function orderOf(src) {
    const po = src.preset().prompt_order ?? [];
    return (po.find(o => o.character_id === 100001) ?? po[0])?.order ?? [];
}

/**
 * 页面上的行：顺序表，加上「文风参考」那条虚拟的（style-ref.js：顺序表里没有它的记录 = 关着、排在「聊天记录」正前面；酒馆没有这一条）。
 * 虚拟的只是画出来，不写进预设；用户开关 / 挪了它才写成普通记录（setRowEnabled / moveItemTo）。书评预设没有开场白，不出这一行
 */
function rowsOf(src) {
    const order = orderOf(src), at = src.styleRef ? virtualStyleRefAt(order) : -1;
    return at < 0 ? order : [...order.slice(0, at), { identifier: STYLE_REF_ID, enabled: false }, ...order.slice(at)];
}

/** 顺序表里写进了「文风参考」的记录时，把定义也补进 prompts：和别的占位一样完整，拿这套当 Prepreset 的底子时才不会当成「找不到定义」丢掉 */
function defineStyleRef(src) {
    const p = src.own();
    p.prompts ??= [];
    if (!p.prompts.some(x => x?.identifier === STYLE_REF_ID)) p.prompts.push({ ...STYLE_REF_PROMPT });
}

/** RP 当前预设的顺序表 */
export function activeOrder() { return orderOf(RP); }

/** 改预设之前调用：如果还在用内置默认预设，先复制一份成为用户自己的 */
export function ownPreset() {
    // 这份副本在下次保存时会存成一条新的预设记录（state.js presetWrites），名字重复时自动加序号
    if (!state.preset) { state.preset = structuredClone(DEFAULT_PRESET); state.presetName = '默认预设（已修改）'; }
    return state.preset;
}

function changed(src) { src.save(); renderPresetPage(src); src.after(); }

// 当前预设换了（切换、导入、删除、启动时的升级 / 补读完成）：整页重画。
// 预设自带的正则会影响楼层的显示，所以连已渲染的楼层缓存一起清掉。
// 这里只是赋值、不调用别的 ui 模块的函数，顶层这样写不受循环依赖影响。
presets.onChange = () => { ui.rendered.clear(); renderAll(); };

/**
 * 取随页面带的 presets/local-model.json，伪装成用户选的「本地模型.json」交给 importFiles：
 * 这样和「导入预设文件」是同一条路（认类型 → cleanPresetBody 去连接信息 → addPreset 新增并切过去、同名自动加序号），
 * 这里不另写一遍清洗。预设名取自文件名，所以文件叫「本地模型.json」。取不到（离线、没缓存）只提示，不抛错。
 */
async function addLocalModelPreset() {
    let text;
    try {
        const r = await fetch('presets/local-model.json');
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        text = await r.text();
    } catch {
        toast('没取到本地模型预设文件（可能没网），稍后再试', 'error');
        return;
    }
    await importFiles([new File([text], '本地模型.json', { type: 'application/json' })]);
}

/**
 * 采样参数：八项，键名就是酒馆预设的原键。留空 = 删掉这个键 = 不发，让上游用自己的默认值；
 * 填了按数字存。范围和发送那一侧一致（openai-shared.js pickParams / llm.js samplerParamsFromPreset）：
 * 那边范围外的值会被悄悄丢掉，所以这里宁可当场提示、不存，免得用户以为填进去了。
 * 字段：[键, 显示名, 说明, 最小, 最大, 整数?, 自己跑的模型才用?]
 */
export const SAMPLERS = [
    ['temperature', '温度', '越高越爱发挥、越随机，越低越稳、越重复。', 0, 2, false, false],
    ['top_p', 'Top P', '只在概率加起来占前 P 的那些词里挑；调小更保守，1 = 不限制。', 0, 1, false, false],
    ['top_k', 'Top K', '只在概率最高的 K 个词里挑；越小越保守，0 = 不限制（不发）。', 0, 1000, true, true],
    ['min_p', 'Min P', '丢掉概率低于「最高词概率 × P」的词；0.05 左右常用，调大更保守，0 = 不限制（不发）。', 0, 1, false, true],
    ['repetition_penalty', '重复惩罚', '大于 1 压制重复用词，越大越不爱重复、太大会变怪；1 = 不惩罚（不发）。', 0.01, 3, false, true],
    ['frequency_penalty', '频率惩罚', '词出现得越多罚得越重；正数减少复读，负数鼓励复读。', -2, 2, false, false],
    ['presence_penalty', '存在惩罚', '词出现过就罚（不看次数）；正数鼓励换新话题。', -2, 2, false, false],
    ['openai_max_tokens', '回复长度上限', '一次回复最多生成多少 token，越大回复可以越长。', 1, 100000, true, false],
    // 这一项不是采样参数、不会发给接口：它是 SmallTalk 自己用的「上下文上限」（assemble.js resolveContextLimit 读它，酒馆预设里本来就有）。
    // 留空 = 删掉字段 = 这个预设不限。「拼装」页的上限小节里「跟随预设」就是读这里
    ['openai_max_context', '上下文上限（token）', '发给模型的提示超过这个数时，从最老的楼层起不发（聊天记录本身不删）；留空 = 不限。接口报了模型的实际上下文时（比如自己跑的 llama.cpp）会自动按它的 85% 封顶，这里可以留空。', 512, 2000000, true, false],
];

function samplerBox(src) {
    const p = src.preset(), view = src.view;
    const rows = src.samplers.map(([key, label, desc, min, max, int, local]) => {
        const input = h('input', { type: 'number', min, max, step: int ? 1 : 'any', placeholder: '默认', title: key });
        if (typeof p[key] === 'number') input.value = String(p[key]);
        input.addEventListener('change', () => {
            const raw = input.value.trim();
            if (raw === '') {   // 留空 = 从预设里删掉，不发。已经没有这个键就不必动（也不会把内置默认预设复制成自己的）
                if (key in src.preset()) { delete src.own()[key]; changed(src); }
                return;
            }
            const n = Number(raw);
            if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
                toast(`${label}要填 ${min} 到 ${max} 之间的${int ? '整数' : '数字'}，没有保存`, 'error');
                renderPresetPage(src);   // 把输入框恢复成预设里现有的值
                return;
            }
            src.own()[key] = n;
            changed(src);
        });
        return h('div', { class: 'samp-row' },
            h('label', { class: 'samp-name' }, label),
            input,
            h('span', { class: 'dim' }, desc, local ? '【自己跑的模型才用；正规接口可能不认，留空或保持默认值就不会发】' : null));
    });
    return h('details', { class: 'samp-box', open: view.sampOpen === true, ontoggle: e => { view.sampOpen = e.target.open; } },
        h('summary', null, src.sampTitle),
        h('div', { class: 'dim', style: 'margin:4px 0' }, src.sampHint),
        ...rows);
}

const safeFileName = s => String(s).replace(/[\\/:*?"<>|\r\n]+/g, '-').trim() || 'preset';

/** 预设选择器那一行 */
function presetBar(src) {
    const sel = h('select', { class: 'preset-select', title: '切换当前预设', onchange: e => src.switchTo(e.target.value).then(() => renderPresetPage(src)) }, src.options());
    const rename = async () => {
        const stillSame = src.mark();
        const name = await promptBox('预设名字', src.name());
        if (name == null || !name.trim() || name.trim() === src.name()) return;
        // 输入框开着的时候当前预设可能换了（拖进了新预设、切了预设）：改的是「这一刻的当前预设」，换了就不改
        if (!stillSame()) return void toast('当前预设已经换了，这次没有改名', 'error');
        const used = await src.rename(name);
        if (used && used !== name.trim()) toast(`已经有叫「${name.trim()}」的预设了，改成「${used}」`, 'ok');
        renderPresetPage(src);
    };
    return h('div', { class: 'preset-bar' },
        sel,
        // 可以一次选多个文件：每个都清洗掉连接信息、新增并切过去、不替换已有的
        h('button', { title: '导入酒馆预设 JSON（可多选）：作为新预设加进列表并切过去，不替换已有的', onclick: () => src.importFiles() }, '导入'),
        src.buttons(),
        h('button', { title: '给当前预设改名', disabled: !src.canRename(), onclick: rename }, '改名'),
        h('button', { title: '删除当前预设', disabled: !src.canDelete(), onclick: () => src.remove() }, '删除'),
        // 导出前再去一遍酒馆的连接信息（反代地址 / 密码等，见 preset-sanitize.js）：读档时已经清过，这里是出口的兜底
        h('button', { title: '把当前预设下载成酒馆格式的 JSON（不带酒馆的反代地址、密码等连接信息）', onclick: () => download(`${safeFileName(src.name() || 'preset')}.json`, JSON.stringify(sanitizePreset(src.preset()).preset, null, 2)) }, '导出'),
    );
}

// ───────────────────────────── RP 的预设来源 ─────────────────────────────

let modelBox = null;   // 常驻的「接口和模型」块（见 RP.top）

/** @type {PresetSource} */
const RP = {
    root: () => $('#tab-preset'),
    // 最上面的「接口和模型」块是常驻节点（index.html 的 #model-box，里面的 #chat-model 由 shell.js renderTopbar 画）：
    // 整页 replaceChildren 会把它摘下来，所以第一次取到后存在变量里，每次重画都挂回最上面
    top: () => { modelBox ??= $('#model-box'); return modelBox ? [modelBox] : []; },
    // 启动时 global 指向的预设还在补读（见 state.js loadMissingPreset）：这时改的话会改到默认预设的副本上
    pending: () => presets.pending,
    preset: () => preset(),
    own: () => ownPreset(),
    save: () => save(),
    after: () => { renderTopbar(); refreshPreview(); },
    get view() { return ui; },
    samplers: SAMPLERS,
    sampTitle: '采样参数和上下文上限',
    sampHint: '留空 = 不发这一项，让接口用它自己的默认值（上下文上限留空 = 不限）。',
    squash: true,
    styleRef: true,
    // value '' = 内置默认预设（switchPreset('') 切回 DEFAULT_PRESET）。正在用自己的预设时它也一直在列表最上面，
    // 这样不用把预设全删光也能回到默认
    options: () => [
        presets.activeId ? h('option', { value: '' }, '（内置默认）') : h('option', { value: '', selected: true },
            presets.mode === 'legacy' ? `${state.presetName || '旧预设'}（预设存储还没升级）`
                : state.preset ? '默认预设（已修改，下次保存时存下来）' : '内置默认预设'),
        ...listPresets().map(m => h('option', { value: m.id, selected: m.id === presets.activeId }, m.name)),
    ],
    switchTo: id => switchPreset(id),
    name: () => state.presetName,
    mark: () => { const id = presets.activeId, p = state.preset; return () => presets.activeId === id && state.preset === p; },
    canRename: () => Boolean(state.preset),
    rename: name => { const used = renameCurrentPreset(name); renderTopbar(); return used; },
    canDelete: () => Boolean(presets.activeId),
    // 走 importFiles 里那套预设导入（cleanPresetBody 清洗连接信息、新增并切过去）
    importFiles: () => pickAndImportFiles(),
    // 随页面带的一份给自己跑的开源模型用的预设（presets/local-model.json），点一下就当作「导入了一个叫「本地模型」的预设文件」
    buttons: () => [h('button', { class: 'ghost', title: '添加一份给自己跑的开源模型（llama.cpp 等）用的预设，叫「本地模型」；之后和别的预设一样可改可删', onclick: addLocalModelPreset }, '添加本地模型预设')],
    remove: () => removeRpPreset(presets.activeId),
};

/**
 * 删一套 RP 预设（这一页的「删除」= 当前那套；手机 Prepreset 的抽屉可以删任何一套）：确认、删、提示都在这里。返回删没删成。
 * 是当前那套 = deleteCurrentPreset（切到别的）；不是 = deleteOtherPreset（只删那条记录，当前预设不动）。问的话两种一样。
 * 预设自带的正则里有启用的：弹三选一框（移动至全局 / 丢弃 / 取消），见 regex-delete.js。
 * 顺序：先过一遍 presetBlocked（拒绝就不弹框）→ 问 → 选「移动」就先加进全局并落盘 → 删。
 * 删除失败就撤回——但 deleteCurrentPreset 在「已经离开这个预设、只是最后一次存盘失败」时也返回 false，
 * 那种情况下删除会在下次保存时重试（预设已不在列表里），这时不能撤回，不然正则就没了。所以只在预设还在列表里时撤回。
 */
export async function removeRpPreset(id) {
    const blocked = presetBlocked();
    if (blocked) { toast(blocked, 'error'); return false; }
    const current = id === presets.activeId;
    const name = current ? state.presetName : listPresets().find(m => m.id === id)?.name;
    if (name === undefined) { toast('这个预设已经不在了', 'error'); return false; }
    let body = null;
    if (current) body = preset();
    else {
        const rec = await store.get(presetKey(id));
        if (isPresetRecord(rec)) body = cleanPresetBody(rec.preset).preset;   // 和切过去时装进 state 的是同一份样子（正则字段校正过）
    }
    const enabled = enabledScripts(body?.extensions?.regex_scripts);
    const what = `删除预设「${name}」？删掉就找不回来了（可以先点「导出」留一份）。`;
    let moved = null;
    // 弹框开着的时候当前预设可能已经换了（比如往页面里拖进了一个新预设）：deleteCurrentPreset 删的是「那一刻的当前预设」，
    // 不核对就会删错。换了就放弃，让用户重新点一次。（删的不是当前那套时反过来：它这会儿变成了当前的，也放弃）
    const stillSame = () => (presets.activeId === id) === current || (toast('当前预设已经换了，这次没有删除', 'error'), false);
    if (enabled.length) {
        const fate = await askRegexFate({ kind: 'preset', title: what, scripts: enabled });
        if (!fate || !stillSame()) return false;
        if (fate === 'move') { moved = await moveAndFlush(enabled); if (!moved) return false; }
    } else if (!await confirmBox(what, { title: '删除预设', ok: '删除', danger: true }) || !stillSame()) return false;
    // 确认框开着的时候可能开始生成 / 变只读：两个删除函数都会再拦一次（presetBlocked），这里不重复
    const next = current ? await deleteCurrentPreset() : await deleteOtherPreset(id);
    if (next === false) {
        if (moved && presets.catalog.has(id)) await undoMove(moved);
        return false;
    }
    if (moved) refreshRegexViews();
    else if (!current) renderInspector();   // 这一页可能正开着：选择器里要少掉它（删当前那套时 presets.onChange 已经整页重画过）
    toast((!current ? `已删除「${name}」` : next ? `已删除「${name}」，切到「${next}」` : `已删除「${name}」；没有别的预设了，回到内置默认预设`) + moveSummary(moved), 'ok');
    return true;
}

export function renderPresetTab() { renderPresetPage(RP); }

// ───────────────────────────── 整页（两个库共用） ─────────────────────────────

/** @param {PresetSource} src */
export function renderPresetPage(src) {
    const tab = src.root(), top = src.top();
    if (src.pending()) {
        tab.replaceChildren(...top, h('div', { class: 'dim' }, '正在读取预设……'));
        return;
    }
    const p = src.preset(), { openPrompts } = src.view;
    const order = rowsOf(src);
    const byId = new Map([[STYLE_REF_ID, STYLE_REF_PROMPT], ...(p.prompts ?? []).map(x => [x.identifier, x])]);
    const enabled = order.filter(o => o.enabled).length;

    const opt = (key, label) => h('label', { class: 'inline' },
        h('input', { type: 'checkbox', checked: Boolean(p[key]), onchange: e => { src.own()[key] = e.target.checked; changed(src); } }), label);

    const kids = [
        ...top,
        presetBar(src),
        h('div', { class: 'summary' },
            h('span', { class: 'dim' }, `${enabled} / ${order.length} 个条目启用`),
            h('span', { class: 'spacer' }),
            src.squash ? opt('squash_system_messages', '合并连续 system') : null,
            h('button', { onclick: () => addPrompt(src) }, '＋ 条目'),
            h('button', { title: '从 JSON 追加条目：单个条目、条目数组，或另一个预设文件（取它启用的非占位条目）', onclick: () => pickJson((json, name) => importPromptEntries(src, json, name)) }, '导入条目'),
        ),
        samplerBox(src),
    ];

    const list = h('div', { class: 'plist' });
    order.forEach((o, i) => {
        const pr = byId.get(o.identifier);
        const open = openPrompts.has(o.identifier);
        const abs = pr?.injection_position === 1;
        const head = h('header', null,
            h('input', { type: 'checkbox', checked: o.enabled, onchange: e => { setRowEnabled(src, o.identifier, i, e.target.checked); keepView(src.root(), () => changed(src)); } }),
            h('span', { class: 'name', title: o.identifier, onclick: () => { open ? openPrompts.delete(o.identifier) : openPrompts.add(o.identifier); renderPresetPage(src); } },
                pr ? (pr.name || o.identifier) : `（找不到条目 ${o.identifier}）`),
            pr?.marker ? h('span', { class: 'badge' }, '占位') : h('span', { class: `badge role-${pr?.role ?? 'system'}` }, pr?.role ?? 'system'),
            abs ? h('span', { class: 'badge on' }, `@深度 ${pr.injection_depth ?? 4} · 序 ${pr.injection_order ?? 100}`) : null,
            // 排序：六个点的把手按住拖（drag-sort.js）。原来的「↑ ↓」留在 DOM 里但不显示（.sort-kbd），脚本 / 测试仍可 .click()
            dragHandle(order.length < 2),
            h('button', { class: 'ghost sort-kbd', title: '上移', disabled: i === 0, onclick: () => moveItemTo(src, i, i - 1) }, '↑'),
            h('button', { class: 'ghost sort-kbd', title: '下移', disabled: i === order.length - 1, onclick: () => moveItemTo(src, i, i + 1) }, '↓'),
            // 删除在展开后的第一行末尾（promptEditor）；找不到定义的条目点不开，删除只能留在行上
            pr ? null : h('button', { class: 'ghost', title: '删除条目', onclick: () => deletePrompt(src, i) }, '✕'),
        );
        const item = h('div', { class: `pitem ${o.enabled ? '' : 'disabled'}` }, head);
        // 文风参考没有可编辑的，也不给删除（删了记录这一行照样会画出来，和关掉一样）：只有开关
        if (open && pr) item.append(o.identifier === STYLE_REF_ID ? styleRefBody() : promptEditor(src, pr, () => deletePrompt(src, i)));
        list.append(item);
    });
    // 落下：从 from 挪到 to（和点「↑ ↓」走同一个 moveItemTo，只存一次、重画一次）
    attachDragSort(list, { item: '.pitem', handle: '.drag-handle', onMove: (from, to) => moveItemTo(src, from, to),
        ids: () => rowsOf(src).map(o => o.identifier), scope: () => src.preset() });
    kids.push(list);
    tab.replaceChildren(...kids);
    src.painted?.();
}

/** 「文风参考」展开后的说明 */
const styleRefBody = () => h('div', { class: 'body' }, h('div', { class: 'dim' },
    '占位条目：开场白不在发出去的聊天记录里时（隐藏了、折叠进了外置记忆、超出上下文上限），把它的正文放在这里，给模型当行文风格的参考，并写明这不是剧情。开场白还在聊天记录里时不发。'));

/** 第 i 行开 / 关。开关的是虚拟的「文风参考」才把它写成记录；别的行不顺带写 */
function setRowEnabled(src, identifier, i, enabled) {
    src.own();
    const row = rowsOf(src)[i], order = orderOf(src);
    row.enabled = enabled;
    if (identifier === STYLE_REF_ID && !order.includes(row)) { order.splice(i, 0, row); defineStyleRef(src); }
}

/**
 * 把页面上第 from 行挪到第 to 行（拖动排序落下、「↑ ↓」都走这里）：一次挪好、存一次、重画一次。
 * 越界 / 原地不动什么都不做（也不会把内置默认预设复制成自己的）。重画包 keepView：滚动位置不跳
 */
function moveItemTo(src, from, to) {
    const n = rowsOf(src).length;
    if (from === to || from < 0 || to < 0 || from >= n || to >= n) return;
    src.own();
    const order = orderOf(src), virtual = order.length < n;
    let rows = [...rowsOf(src)];
    const [x] = rows.splice(from, 1);
    rows.splice(to, 0, x);
    // 「文风参考」是虚拟的、挪完仍在「聊天记录」正前面（挪的是不相干的条目）：不写记录，预设里还和没碰过它一样。
    // 不在正前面了（挪的是它、挪走了聊天记录、把别的条目放到了它俩中间）才写——松手时看到什么顺序就是什么顺序
    if (virtual) {
        const at = rows.findIndex(o => o.identifier === STYLE_REF_ID);
        if (rows[at + 1]?.identifier === 'chatHistory') rows = rows.filter(o => o.identifier !== STYLE_REF_ID);
        else defineStyleRef(src);
    }
    order.splice(0, order.length, ...rows);
    keepView(src.root(), () => changed(src));
}

/**
 * 删除条目。和酒馆一样分两种：自定义条目连定义一起删；内置条目（main、聊天记录等占位）
 * 只从顺序表里拿掉——定义留着，酒馆拼装时本来也会把缺的内置定义补回来。
 */
async function deletePrompt(src, i) {
    const item = rowsOf(src)[i];
    if (!item) return;
    const pr = (src.preset().prompts ?? []).find(x => x.identifier === item.identifier);
    const builtin = pr?.system_prompt === true;
    const what = pr?.name || item.identifier;
    const askedPreset = src.preset();
    if (!await confirmBox(builtin ? `把内置条目「${what}」从顺序表里移除？（拼装时不再使用它）` : `删除条目「${what}」？内容会一并删掉。`,
        { title: builtin ? '移除条目' : '删除条目', ok: builtin ? '移除' : '删除', danger: true })) return;
    // 确认框开着的时候可能切了预设、条目挪了位置：按条目的 identifier 在【现在】的顺序表里重新找，预设换了就不删
    if (src.preset() !== askedPreset) return void toast('当前预设已经换了，这次没有删除', 'error');
    i = orderOf(src).findIndex(o => o.identifier === item.identifier);
    if (i < 0) return;
    const p = src.own();
    orderOf(src).splice(i, 1);
    if (!builtin) p.prompts = p.prompts.filter(x => x.identifier !== item.identifier);
    src.view.openPrompts.delete(item.identifier);
    changed(src);
}

/** 把 JSON 里的条目追加到当前预设末尾。认三种形状：单个条目、条目数组 / {prompts: [...]}、完整预设。 */
function importPromptEntries(src, json, name) {
    let incoming;
    if (Array.isArray(json?.prompts) && Array.isArray(json?.prompt_order)) {
        // 完整预设：按它自己的顺序表，取启用的、有内容的非占位条目
        const po = json.prompt_order.find(o => o.character_id === 100001) ?? json.prompt_order[0];
        const byId = new Map(json.prompts.map(x => [x.identifier, x]));
        incoming = (po?.order ?? []).filter(o => o.enabled).map(o => byId.get(o.identifier));
    } else {
        incoming = [].concat(Array.isArray(json?.prompts) ? json.prompts : json);
    }
    incoming = incoming.filter(x => x && typeof x === 'object' && !x.marker && typeof x.content === 'string' && x.content.trim());
    if (!incoming.length) throw new Error('里面没有可用的条目（需要带 content 的对象）');
    const p = src.own();
    const taken = new Set(p.prompts.map(x => x.identifier));
    for (const x of incoming) {
        // identifier 撞了（比如两边都有 main）就换一个新的，并作为自定义条目加入，不覆盖现有的
        const identifier = x.identifier && !taken.has(x.identifier) ? x.identifier : uid();
        taken.add(identifier);
        p.prompts.push({
            identifier, name: x.name || '导入的条目', system_prompt: false,
            role: ['system', 'user', 'assistant'].includes(x.role) ? x.role : 'system',
            content: x.content, marker: false,
            injection_position: x.injection_position === 1 ? 1 : 0,
            injection_depth: Number.isFinite(x.injection_depth) ? x.injection_depth : 4,
            injection_order: Number.isFinite(x.injection_order) ? x.injection_order : 100,
            forbid_overrides: false,
        });
        orderOf(src).push({ identifier, enabled: true });
    }
    toast(`已从「${name}」追加 ${incoming.length} 个条目到列表末尾`, 'ok');
    changed(src);
}

function addPrompt(src) {
    const p = src.own();
    const identifier = uid();
    p.prompts.push({ identifier, name: '新条目', system_prompt: false, role: 'system', content: '', marker: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false });
    orderOf(src).push({ identifier, enabled: true });
    src.view.openPrompts.add(identifier);
    changed(src);
}

/** onDelete：第一行末尾的「删除条目」（折叠着的行上没有删除） */
function promptEditor(src, shown, onDelete) {
    // 编辑时要改的是用户自己的预设对象；如果当前还是内置默认预设，第一次改动时才复制
    const target = () => src.own().prompts.find(x => x.identifier === shown.identifier);
    const set = (key, value) => { target()[key] = value; src.save(); src.after(); };
    const setAndDraw = (key, value) => { set(key, value); renderPresetPage(src); };
    const body = h('div', { class: 'body' });
    body.append(h('div', { class: 'row' },
        h('label', { class: 'inline' }, '名称', h('input', { value: shown.name ?? '', onchange: e => setAndDraw('name', e.target.value) })),
        h('label', { class: 'inline' }, '角色', h('select', { onchange: e => setAndDraw('role', e.target.value) },
            ['system', 'user', 'assistant'].map(r => h('option', { value: r, selected: (shown.role ?? 'system') === r }, r)))),
        h('label', { class: 'inline' }, '位置', h('select', { onchange: e => setAndDraw('injection_position', Number(e.target.value)) },
            h('option', { value: 0, selected: shown.injection_position !== 1 }, '相对（按列表顺序）'),
            h('option', { value: 1, selected: shown.injection_position === 1 }, '聊天内 @深度'))),
        shown.injection_position === 1 ? [
            h('label', { class: 'inline' }, '深度', h('input', { type: 'number', min: 0, value: shown.injection_depth ?? 4, onchange: e => setAndDraw('injection_depth', Number(e.target.value) || 0) })),
            h('label', { class: 'inline' }, '顺序', h('input', { type: 'number', value: shown.injection_order ?? 100, onchange: e => setAndDraw('injection_order', Number(e.target.value) || 0) })),
        ] : null,
        onDelete ? h('button', { class: 'ghost row-del', title: '删除条目', onclick: onDelete }, '✕') : null,
    ));
    if (shown.marker) {
        body.append(h('div', { class: 'dim' }, '占位条目：内容在拼装时自动填入（角色描述、世界书、聊天记录等），这里只决定它放在哪。'));
    } else {
        const ta = h('textarea', { spellcheck: false, oninput: e => set('content', e.target.value) });   // 每个字立刻进 state（保存本身有防抖）：先防抖再改 state 的话，最后几个字会赶不上切换 / 关页面 / 导入新预设
        ta.value = shown.content ?? '';
        body.append(ta);
    }
    return body;
}
