// 私聊「猜猜看」的出题表单和进行中的小面板（2026-12-17；纯逻辑 src/phone-guess.js，契约 types.js「补记：猜猜看」）。
// 照 takeout-form.js 的样子分出来：这两个都只是页内弹框，靠 openDialog / askChoice 和 phone-guess.js 的纯函数，不碰聊天室的状态；
// 「点了以后怎么写、怎么让对方回」在 chat-room.js 的 doGuess（它要读写房间状态）。
// 不导入兄弟 ui 模块里会在顶层被调用的东西（chat-ui.js、pick-image.js 只在函数体里用）。

import { h } from '../../dom.js';
import { openDialog } from './chat-ui.js';
import { askChoice } from '../../dialog.js';
import { fileToPhoneImage } from '../pick-image.js';
import { GUESS_NAME, GUESS_ANSWER_MAX, pickGuessWord, cleanGuessAnswer, maskAnswer } from '../../../phone-guess.js';

/**
 * 出题表单（用户出题、角色来猜）：两个单选——「随机」（默认：从内置池子里抽一个，显示抽到的是什么，「换一个」再抽）/「自己写」（一行字，可选再配一张图）。
 * 选图过和聊天里发图片同一套处理（pick-image.js fileToPhoneImage 'photo'）。自己写时文字和图至少有一样，不够就在表单里就地写原因、不关。
 * 返回 {answer, img: {dataUrl, w, h}|null}；取消 = null。
 */
export function askGuessForm() {
    const { overlay, panel, close, result } = openDialog('guess-form', `${GUESS_NAME}：你来出题`);
    let mode = 'random';
    let word = pickGuessWord();
    let img = null;
    const wordEl = h('b', { class: 'ph-guess-word', 'data-fk': 'guess-word' }, word);
    const reroll = h('button', { type: 'button', class: 'btn', 'data-fk': 'guess-reroll', onclick: () => { word = pickGuessWord(Math.random, word); wordEl.textContent = word; } }, '换一个');
    const text = h('input', { type: 'text', class: 'ph-chat-dlg-input', 'data-fk': 'guess-text', maxLength: GUESS_ANSWER_MAX, placeholder: `谜底（最多 ${GUESS_ANSWER_MAX} 字）`, 'aria-label': '谜底' });
    const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, 'data-fk': 'guess-img-file' });
    const preview = h('img', { class: 'ph-guess-thumb', alt: '谜底的图', 'data-fk': 'guess-img-preview', hidden: true, draggable: false });
    const clearImg = h('button', { type: 'button', class: 'btn', 'data-fk': 'guess-img-clear', hidden: true, onclick: () => { img = null; paintImg(); } }, '去掉图片');
    const pick = h('button', { type: 'button', class: 'btn', 'data-fk': 'guess-img-pick', onclick: () => file.click() }, '配一张图');
    const err = h('p', { class: 'ph-tk-err', role: 'alert', 'data-fk': 'guess-err', hidden: true });
    const paintImg = () => { preview.hidden = !img; if (img) preview.src = img.dataUrl; else preview.removeAttribute('src'); clearImg.hidden = !img; };
    file.addEventListener('change', async () => {
        const f = file.files?.[0];
        file.value = '';   // 同一张图再选一次也要触发 change
        if (!f) return;
        try { const x = await fileToPhoneImage(f, 'photo'); img = { dataUrl: x.dataUrl, w: x.w, h: x.h }; err.hidden = true; }
        catch (e) { err.textContent = e?.message ?? String(e); err.hidden = false; }
        paintImg();
    });
    const randomBox = h('div', { class: 'ph-guess-line', 'data-fk': 'guess-random-box' }, '谜底：', wordEl, reroll);
    const customBox = h('div', { class: 'ph-guess-custom', 'data-fk': 'guess-custom-box', hidden: true }, text, h('div', { class: 'ph-guess-line' }, pick, clearImg, file), preview);
    const setMode = m => { mode = m; randomBox.hidden = m !== 'random'; customBox.hidden = m !== 'custom'; err.hidden = true; if (m === 'custom') text.focus(); };
    // 两个原生单选（<label> 里包 <input type=radio>，同外卖表单的「多久送达」；样子吃各主题对单选框的现成规则）
    const opt = (key, fk, label) => h('label', { class: 'ph-tk-opt', 'data-fk': fk },
        h('input', { type: 'radio', name: 'ph-guess-mode', value: key, checked: key === mode, onchange: () => setMode(key) }), label);
    const cancel = h('button', { type: 'button', 'data-fk': 'guess-cancel', onclick: () => close(null) }, '取消');
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'guess-ok', onclick: () => {
        if (mode === 'random') { close({ answer: word, img: null }); return; }
        const a = cleanGuessAnswer(text.value);
        if (!a && !img) { err.textContent = '写几个字，或者配一张图'; err.hidden = false; return; }
        close({ answer: a, img });
    } }, '想好了');
    text.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ok.click(); } });
    text.addEventListener('input', () => { err.hidden = true; });
    panel.append(h('div', { class: 'bk-body imp-body', 'data-fk': 'guess-body' },
        h('div', { class: 'ph-tk-line ph-tk-speeds', role: 'radiogroup', 'aria-label': '怎么出题' }, opt('random', 'guess-mode-random', '随机'), opt('custom', 'guess-mode-custom', '自己写')),
        randomBox, customBox,
        h('p', { class: 'dim' }, '对方看不到谜底，你点「揭晓」之前也不会告诉它。'),
        err),
        h('div', { class: 'bk-foot' }, cancel, ok));
    document.body.append(overlay);
    ok.focus();
    return result;
}

/**
 * 自己出的题、进行中：小面板显示自己的谜底（文字 + 图）+「取消」「揭晓」。返回 'reveal' / null。
 * @param {{answer: string, imgUrl?: string}} o
 */
export function openMyGuessPanel({ answer, imgUrl = '' }) {
    return askChoice({ fk: 'guess-panel', title: GUESS_NAME, panelClass: 'ph-chat-dlg ph-guess-dlg',
        body: [h('p', null, '你出的题，谜底是：'),
            answer ? h('b', { class: 'ph-guess-word', 'data-fk': 'guess-answer' }, answer) : null,
            imgUrl ? h('img', { class: 'ph-guess-thumb', alt: '谜底的图', src: imgUrl, draggable: false, 'data-fk': 'guess-answer-img' }) : null,
            h('p', { class: 'dim' }, '点「揭晓」会把答案发给对方。')].filter(Boolean),
        // 没有「取消」（用户定的）：点面板外面 / Esc / 后退键都关面板（dialog.js 的约定）
        buttons: [{ text: '揭晓', value: 'reveal', fk: 'guess-reveal', primary: true }] });
}

/**
 * 对方出的题、进行中：小面板只说「对方想好了」，谜底遮着（每个字一个「●」，长度如实，空格原样）。
 * 「偷看」露出其中一个字：onPeek() 返回这一局要露的位置（chat-room.js 记在内存里：同一局只露这一个、重开面板露的还是它）；露过的再开面板直接露着、按钮灰掉。
 * 点「偷看」不关面板、不发请求、不写存储（要不要告诉模型由调用方记，见 phone-gen.js markGuessPeeked）。「中止游戏」返回 'abort'；点外面 / Esc / 后退 = null。
 * @param {{answer: string, peekPos: number, onPeek: () => number}} o   peekPos = 这一局已经露的位置（-1 = 还没偷看）
 */
export function openCharGuessPanel({ answer, peekPos = -1, onPeek }) {
    const { overlay, panel, close, result } = openDialog('guess-panel', GUESS_NAME, { panelClass: 'ph-chat-dlg ph-guess-dlg' });
    const mask = h('b', { class: 'ph-guess-word ph-guess-mask', 'data-fk': 'guess-mask' }, maskAnswer(answer, peekPos));
    // 没有「取消」（用户定的）：点面板外面 / Esc / 后退键都关面板（dialog.js 的约定）。「中止游戏」= 交出 'abort'，不再问确认
    const peek = h('button', { type: 'button', 'data-fk': 'guess-peek', disabled: peekPos >= 0, onclick: () => {
        if (peek.disabled) return;
        mask.textContent = maskAnswer(answer, onPeek());
        peek.disabled = true;
    } }, '偷看');
    const abort = h('button', { type: 'button', 'data-fk': 'guess-abort', onclick: () => close('abort') }, '中止游戏');
    panel.append(h('div', { class: 'bk-body imp-body' }, h('p', { 'data-fk': 'guess-ready' }, '对方想好了，来猜吧。'), mask),
        h('div', { class: 'bk-foot' }, peek, abort));
    document.body.append(overlay);
    (peek.disabled ? abort : peek).focus();
    return result;
}
