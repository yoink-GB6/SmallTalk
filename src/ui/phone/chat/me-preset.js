// 「Me」→「聊天预设」：只有一份（id 'default'），所有好友共用。不做新建 / 复制 / 多份 / 导入导出（用户定的）。
//
// 保存 = saveChatPreset({id: 'default', 改了的那几个字段})：数据层把它和现在的（存下来的，或内置的）合并后规范化再整份存。
// 所以这里只交「改了的字段」，不用自己拼整份；超范围的数字、非法的采样参数由数据层夹回去，保存完我们再读回来显示。
// 文本框用 change 事件（改完离开输入框才触发）保存，不是每敲一个字写一次。
//
// 和别的页一样，不整页重画：数据层写完会通知「变了」，如果这时重画，用户正点向下一个框，新框会被弄没。
// 所以框是一次建好的，sync() 只把数据填回没有焦点的框。

import { h } from '../../dom.js';
import { DEFAULT_PRESET_ID, PRESET_NUMBERS, resolvePreset } from '../../../phone-data.js';
import { phoneMem, saveChatPreset, deleteChatPreset, chatPresets } from '../phone-store.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';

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

export function makePreset() {
    const note = blockNote();
    /** key → {sync(preset, force)}。sync 把数据填回框里 */
    const fields = {};
    const current = () => resolvePreset(phoneMem.record, DEFAULT_PRESET_ID).preset;

    // 保存排队一个一个做：params 是整个对象一起换，改它要先读「现在的」，连着改两项时后一项得等前一项写完再读，不然会把前一项盖掉。
    // patch 可以是函数：轮到它时才现算（读到的才是最新的）
    let chain = Promise.resolve();
    function save(patch, forceKeys = []) {
        chain = chain.then(async () => {
            await attempt(() => saveChatPreset({ id: DEFAULT_PRESET_ID, ...(typeof patch === 'function' ? patch() : patch) }));
            sync(forceKeys);   // 被夹回范围 / 被拒的值要退回显示：即使框里还有焦点也改
        });
        return chain;
    }

    // ── 三段文字 ──
    function textField(key, label, hint) {
        const ta = h('textarea', { class: 'ph-me-textarea', rows: key === 'system' ? 9 : key === 'traits' ? 7 : 5, spellcheck: false, 'aria-label': label, 'data-w': '', 'data-fk': `me-preset-${key}` });
        ta.addEventListener('change', () => save({ [key]: ta.value }, [key]));
        fields[key] = { sync: (p, force) => { if (force || document.activeElement !== ta) ta.value = p[key]; } };
        return h('label', { class: 'ph-me-field' }, h('span', { class: 'ph-me-label' }, label), ta, h('span', { class: 'ph-me-hint' }, hint));
    }

    // ── 整数 ──
    function intField(key, label, hint) {
        const r = PRESET_NUMBERS[key];
        const input = h('input', { type: 'number', class: 'ph-me-input', min: r.min, max: r.max, step: 1, 'aria-label': label, 'data-w': '', 'data-fk': `me-preset-${key}` });
        input.addEventListener('change', () => {
            if (input.value.trim() === '') return sync([key]);   // 清空 = 不改，退回原值
            save({ [key]: Number(input.value) }, [key]);
        });
        fields[key] = { sync: (p, force) => { if (force || document.activeElement !== input) input.value = String(p[key]); } };
        return h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, label), input, h('span', { class: 'ph-me-hint' }, `${hint}（${r.min}–${r.max}）`));
    }

    // ── 开关 ──
    function boolField(key, label, hint) {
        const cb = h('input', { type: 'checkbox', 'aria-label': label, 'data-w': '', 'data-fk': `me-preset-${key}` });
        cb.addEventListener('change', () => save({ [key]: cb.checked }, [key]));
        fields[key] = { sync: p => { cb.checked = !!p[key]; } };
        return h('label', { class: 'ph-me-field check' }, cb, h('span', { class: 'ph-me-label' }, label), h('span', { class: 'ph-me-hint' }, hint));
    }

    // ── 「每次带上最近的气泡数」（history；2026-11-29 从 Me 首页挪到这里，用户定的）：和别的数字框一样改完离开才存，清空 = 不改 ──
    // data-fk 沿用 Me 首页时的 'me-history'（它还是同一个值），说明文字也照搬
    function historyField() {
        const r = PRESET_NUMBERS.history;
        const input = h('input', { type: 'number', class: 'ph-me-input ph-me-histnum', min: r.min, max: r.max, step: 1, 'aria-label': '每次带上最近的气泡数', 'data-w': '', 'data-fk': 'me-history' });
        input.addEventListener('change', () => {
            const v = input.value.trim();
            if (v === '' || !Number.isFinite(Number(v))) return sync(['history']);   // 清空 = 不改，退回原值
            save({ history: Number(v) }, ['history']);
        });
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
        fields.history = { sync: (p, force) => { if (force || document.activeElement !== input) input.value = String(p.history); } };
        return h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '每次带上最近的气泡数'), input,
            h('span', { class: 'ph-me-hint' }, '发给对方的最近聊天条数，越多越费额度；不会删除聊天记录。'));
    }

    // ── 默认开的开关（2026-11-29：角色搜图、发链接看网页）：没写这个字段 = 开；关掉才写 false（数据层 normalizeChatPreset），所以这里按「不是 false」读 ──
    function onByDefault(key, label, hint) {
        const cb = h('input', { type: 'checkbox', 'aria-label': label, 'data-w': '', 'data-fk': `me-preset-${key}` });
        cb.addEventListener('change', () => save({ [key]: cb.checked }, [key]));
        fields[key] = { sync: p => { cb.checked = p[key] !== false; } };
        return h('label', { class: 'ph-me-field check' }, cb, h('span', { class: 'ph-me-label' }, label), h('span', { class: 'ph-me-hint' }, hint));
    }

    // ── 采样参数（params 是整个对象一起换，所以先拷现在的、改一项、整个交过去；留空 = 去掉这一项） ──
    function paramField([key, label, hint, min, max, step]) {
        const input = h('input', { type: 'number', class: 'ph-me-input', min, max, step, placeholder: '默认', 'aria-label': label, 'data-w': '', 'data-fk': `me-preset-p-${key}` });
        input.addEventListener('change', () => {
            const v = input.value.trim();
            save(() => {
                const params = { ...(current().params ?? {}) };
                if (v === '' || !Number.isFinite(Number(v))) delete params[key]; else params[key] = Number(v);
                return { params };
            }, [`p-${key}`]);
        });
        fields[`p-${key}`] = { sync: (p, force) => { if (force || document.activeElement !== input) input.value = p.params?.[key] === undefined ? '' : String(p.params[key]); } };
        return h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, label), input, h('span', { class: 'ph-me-hint' }, hint));
    }

    const resetBtn = h('button', { class: 'ph-me-btn danger', type: 'button', 'data-w': '', 'data-fk': 'me-preset-reset', onclick: async () => {
        if (!confirm('把聊天预设恢复成默认？\n你改过的内容会丢掉，所有好友都会用回默认的。')) return;
        await attempt(() => deleteChatPreset(DEFAULT_PRESET_ID));
        sync([...Object.keys(fields)]);
    } }, '恢复默认');

    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'preset' }, note,
        h('p', { class: 'ph-me-dim' }, '这一份预设对所有好友生效。改完离开输入框就保存。'),
        textField('system', '系统提示', '给模型的开场设定：它是谁、对方是谁。可用占位符：{{char}}（角色名）、{{user}}（你的名字）、{{description}}、{{personality}}、{{scenario}}、{{persona}}；其他酒馆宏也照常替换。'),
        textField('traits', '性子和习惯', '私聊和群聊都会带上，紧跟在上面那段后面：角色懂多少、有没有脾气、留不留意时间之类。群里是好几个角色，所以这里写「你」和「对方」，不要用 {{char}}、{{user}}。留空 = 不带。'),
        textField('format', '怎么回', '告诉模型怎么回：发短消息、一行一条。只认一个占位符：{{maxBubbles}}（换成下面「一次最多几条」的数字）。'),
        boolField('stickers', '让对方发表情', '打开且表情库里有表情时，才会附上下面那段表情提示。'),
        textField('stickerHint', '表情提示', '告诉模型有哪些表情可以发。只认一个占位符：{{stickers}}（换成表情名字的列表；只发名字，不发描述）。'),
        // 总长度上限（contextTokens）没有输入框了（2026-11-29 用户定的）：它只是个很大的保险丝，和上面的「气泡数」不该一起管
        h('div', { class: 'ph-me-group' },
            intField('maxBubbles', '一次最多几条', '对方一次最多回几条短消息')),
        boolField('timeHint', '带上现在的时间', '在最后加一句现在是几月几日几点（放在最后，不会让接口的缓存失效）。'),
        onByDefault('webImage', '让对方可以发网上的图片', '开着时，对方想分享图片会单独写一行 [图片:关键词]，你的浏览器会拿关键词去搜一张图来显示（不会存到本机）：先让第三方的网页转文字服务（r.jina.ai，它会知道关键词）去读必应图片搜索页、挑一张必应的缩略图；搜不到再向维基共享资源（commons.wikimedia.org）搜。这条规则每次发送时自动加进提示，不在上面的文字里。关掉就不加规则，也不会去搜。'),
        onByDefault('webPage', '发链接时让对方看网页内容', '开着时，你发的网址（一次最多前 2 个）会发给第三方的网页转文字服务（r.jina.ai，它会知道这个网址），抓到的正文只在这一次请求里给对方看。关掉后网址只是普通文字。'),
        h('div', { class: 'ph-me-group' }, historyField()),
        h('div', { class: 'ph-me-group' }, PARAMS_MAIN.map(paramField)),
        h('details', { class: 'ph-me-more' }, h('summary', null, '更多'), h('div', { class: 'ph-me-group' }, PARAMS_MORE.map(paramField))),
        h('div', { class: 'ph-me-btnrow' }, resetBtn));

    /** 把数据填回各个框。forceKeys：这几个框即使有焦点也改 */
    function sync(forceKeys = []) {
        const p = current();
        for (const [key, f] of Object.entries(fields)) f.sync(p, forceKeys.includes(key));
        applyBlocked(el);
        if (!chatPresets().some(x => x.id === DEFAULT_PRESET_ID)) resetBtn.disabled = true;   // 没改过：没有可恢复的
    }

    return { el, render: async () => sync(), sync: () => sync() };
}
