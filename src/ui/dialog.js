// 页内弹框的公共外壳（2026-12-08 收成这一份）。全站的确认框、输入框、备份 / 酒馆互通 / 导入的对话框都从这里建，
// 不再用原生 confirm() / prompt()（原生框任何主题皮肤都套不上，而且一次只能放一行字）。
//
// 约定（app.js initBackKey 依赖它们，别改）：
//   · 遮罩是挂在 <body> 上的 .bk-overlay（加 imp-overlay），面板是 .bk-panel.imp-panel（外观是 style.css 里的公共样式）；
//   · 「取消」= Esc / 点遮罩外面 / 后退键 / 取消按钮，交出 cancelValue，绝不等于「确定」。后退键的做法是在遮罩上派发一次 mousedown，
//     所以「点遮罩 = 取消」这条一定要接（backdrop: false 的弹框——进度框——靠 aria-busy 挡住后退）；
//   · 正在干活（setBusy(true)）时遮罩上带 aria-busy="true"：Esc、点遮罩都不响应，后退键被 app.js 拦下。
//   · 初始焦点由调用方定；确认类的默认放在「取消」上：手滑按回车什么都不会发生。
//
// 叶子模块：只导入 dom.js，不导入任何兄弟 ui 模块（RP 侧、手机侧、archive.js 都来用它，不能引出循环依赖）。
// 手机聊天目录下的 chat/chat-ui.js 把 askConfirm / askText / openDialog 从这里原样转出口，老的导入不用改。

import { h } from './dom.js';

/**
 * 建一个弹框外壳（不挂到页面上：调用方往 panel 里填内容，再 document.body.append(overlay)）。
 * @param {Object} o
 * @param {string} o.fk              遮罩上的 data-fk（测试靠它找弹框）
 * @param {string} [o.title]         标题栏的字；也是读屏的名字
 * @param {string} [o.label]         读屏的名字（不给 = title）
 * @param {boolean} [o.head=true]    画不画标题栏
 * @param {string} [o.panelClass]    面板上附加的 class（基础是 'bk-panel imp-panel'）
 * @param {string} [o.overlayClass]  遮罩上附加的 class（基础是 'bk-overlay imp-overlay'）
 * @param {*} [o.cancelValue=null]   Esc / 点遮罩 / 后退时交出去的值
 * @param {boolean} [o.backdrop=true] 点遮罩外面 = 取消；false = 点遮罩什么都不做
 * @param {() => void} [o.onEscape]  自定义 Esc（不给 = close(cancelValue)）；忙的时候不调
 * @param {() => boolean} [o.keepOnBackdrop] 返回 true 时，真的点遮罩什么都不发生（框里有没寄出的东西）。
 *   只拦浏览器发的事件（isTrusted）：后退键派发的那一下 mousedown 照旧 = 取消
 * @returns {{overlay: HTMLElement, panel: HTMLElement, close: (v?: any) => void, result: Promise<any>,
 *            setBusy: (on: boolean) => void, busy: () => boolean, closed: () => boolean}}
 *   close(v)：摘掉弹框、移除键盘监听、把 v 交给 result（只第一次有效）
 */
export function openShell({ fk, title = '', label, head = true, panelClass = '', overlayClass = '', cancelValue = null, backdrop = true, onEscape, keepOnBackdrop } = {}) {
    let resolve;
    const result = new Promise(r => { resolve = r; });
    let done = false, busy = false;
    let disabledByBusy = [];
    const onKey = e => {
        if (e.key !== 'Escape') return;
        e.stopPropagation(); e.preventDefault();
        if (busy) return;
        if (onEscape) onEscape(); else close(cancelValue);
    };
    const close = v => {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        resolve(v);
    };
    const panel = h('div', { class: `bk-panel imp-panel${panelClass ? ` ${panelClass}` : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': label ?? title },
        head ? h('div', { class: 'bk-head' }, h('b', null, title)) : null);
    const overlay = h('div', { class: `bk-overlay imp-overlay${overlayClass ? ` ${overlayClass}` : ''}`, 'data-fk': fk,
        onmousedown: e => {
            if (e.target !== overlay || !backdrop || busy) return;
            if (e.isTrusted && keepOnBackdrop?.()) { e.preventDefault(); return; }   // preventDefault：焦点留在输入框里，手机键盘不收
            close(cancelValue);
        } }, panel);
    /** 忙：遮罩带 aria-busy、里面能点的都先禁用（忙完只恢复这次禁用的，原来就禁用着的不动） */
    const setBusy = on => {
        on = !!on;
        if (on === busy) return;
        busy = on;
        overlay.setAttribute('aria-busy', String(on));
        if (on) {
            disabledByBusy = [...overlay.querySelectorAll('button, input, select, textarea')].filter(el => !el.disabled);
            for (const el of disabledByBusy) el.disabled = true;
        } else {
            for (const el of disabledByBusy) el.disabled = false;
            disabledByBusy = [];
        }
    };
    document.addEventListener('keydown', onKey, true);
    return { overlay, panel, close, result, setBusy, busy: () => busy, closed: () => done };
}

/**
 * 只有一排按钮的对话框（内容由调用方给）。
 * @param {Object} o
 * @param {string} o.fk
 * @param {string} o.title
 * @param {string} [o.label]
 * @param {string} [o.panelClass]
 * @param {(Node|string|null)[]} [o.body]   放进 .bk-body.imp-body 的内容
 * @param {{text: string, value: any, fk: string, primary?: boolean, danger?: boolean}[]} o.buttons
 *   value 为 null 的是「取消」：点了交出 cancelValue（和 Esc / 点遮罩一样）
 * @param {(value: any) => any} [o.getValue]  点了非取消按钮时再算一次返回值（比如带上勾选）
 * @param {*} [o.cancelValue=null]
 * @param {string} [o.focus]   初始焦点放在哪个按钮（按 fk）；不给 = 取消按钮，没有取消按钮就是第一个
 * @param {(api: {setDisabled: (fk: string, on: boolean) => void, panel: HTMLElement, overlay: HTMLElement}) => void} [o.onOpen]
 * @returns {Promise<any>}
 */
export function askChoice({ fk, title, label, panelClass = '', body = [], buttons, getValue, cancelValue = null, focus, onOpen }) {
    const shell = openShell({ fk, title, label, panelClass, cancelValue });
    const btns = buttons.map(b => h('button', { type: 'button', class: b.danger ? 'danger' : b.primary ? 'primary' : '', 'data-fk': b.fk,
        onclick: () => shell.close(b.value === null ? cancelValue : (getValue ? getValue(b.value) : b.value)) }, b.text));
    // 没有正文时不画正文块（同 askConfirm：空的 .bk-body 仍占上下内边距，多出一截空白）
    shell.panel.append(...(body.length ? [h('div', { class: 'bk-body imp-body' }, ...body)] : []), h('div', { class: 'bk-foot' }, ...btns));
    document.body.append(shell.overlay);
    const at = focus !== undefined ? buttons.findIndex(b => b.fk === focus) : buttons.findIndex(b => b.value === null);
    (btns[at] ?? btns[0])?.focus();
    onOpen?.({ setDisabled: (f, on) => { const b = btns[buttons.findIndex(x => x.fk === f)]; if (b) b.disabled = on; }, panel: shell.panel, overlay: shell.overlay });
    return shell.result;
}

/**
 * 每行选一个：几行按钮，每行里只能选中一个（打开时都没选），每一行都选了「确定」才能点。
 * 选中的样子是全站的规矩（phone.css 开头）：.btn 加 .primary，aria-pressed 同步；一行平分宽度的 .bk-picks 也在 phone.css。
 * @param {Object} o
 * @param {string} o.fk
 * @param {string} o.title
 * @param {{label: string, options: {text: string, value: any, fk: string, disabled?: boolean}[]}[]} o.rows   label 是读屏的名字，不显示
 * @param {string} o.okFk
 * @param {string} o.cancelFk
 * @param {string} [o.panelClass]
 * @returns {Promise<any[]|null>}  各行选中的 value，按行的顺序；null = 取消
 */
export function askPicks({ fk, title, rows, okFk, cancelFk, panelClass = '' }) {
    const { overlay, panel, close, result } = openShell({ fk, title, panelClass });
    const picked = rows.map(() => null);   // 每行选中的那个选项
    const yes = h('button', { type: 'button', class: 'primary', 'data-fk': okFk, disabled: true, onclick: () => close(picked.map(o => o.value)) }, '确定');
    const no = h('button', { type: 'button', 'data-fk': cancelFk, onclick: () => close(null) }, '取消');
    const lines = rows.map(({ label, options }, i) => {
        const btns = options.map(o => h('button', { type: 'button', class: 'btn', 'data-fk': o.fk, 'aria-pressed': 'false', disabled: Boolean(o.disabled), onclick: () => {
            picked[i] = o;
            btns.forEach((b, k) => { b.classList.toggle('primary', options[k] === o); b.setAttribute('aria-pressed', String(options[k] === o)); });
            yes.disabled = picked.includes(null);
        } }, o.text));
        return h('div', { class: 'bk-picks', role: 'group', 'aria-label': label }, btns);
    });
    panel.append(h('div', { class: 'bk-body imp-body' }, lines), h('div', { class: 'bk-foot' }, no, yes));
    document.body.append(overlay);
    no.focus();
    return result;
}

/**
 * 确认一次（删除类操作用）。初始焦点在「取消」：手滑按回车什么都不会发生。
 * fk / okFk / cancelFk / panelClass 的默认值是手机聊天里一直用的那套（测试按它们找按钮），别的地方要换就传。
 * @param {{title: string, text?: string, ok?: string, cancel?: string, danger?: boolean, fk?: string, okFk?: string, cancelFk?: string,
 *          panelClass?: string, preLine?: boolean}} o   preLine：正文里的换行照原样显示
 * @returns {Promise<boolean>}  true 只在点了确定按钮时
 */
export function askConfirm({ title, text = '', ok = '确定', cancel = '取消', danger = true, fk = 'pc-confirm', okFk = 'pc-ok', cancelFk = 'pc-cancel', panelClass = 'ph-chat-dlg', preLine = false }) {
    const { overlay, panel, close, result } = openShell({ fk, title, panelClass, cancelValue: false });
    const no = h('button', { type: 'button', 'data-fk': cancelFk, onclick: () => close(false) }, cancel);
    const yes = h('button', { type: 'button', class: danger ? 'danger' : 'primary', 'data-fk': okFk, onclick: () => close(true) }, ok);
    // 没有说明文字时不画正文块：空的 .bk-body 仍占上下内边距（多出一截空白，看着像没删干净的提示框）。标题就是问句，下面直接是按钮
    panel.append(...(text ? [h('div', { class: 'bk-body imp-body' }, h('p', preLine ? { style: 'white-space:pre-line' } : null, text))] : []), h('div', { class: 'bk-foot' }, no, yes));
    document.body.append(overlay);
    no.focus();
    return result;
}

/**
 * 让用户写一段字（编辑气泡、写收藏的备注、改名……）。
 * multiline = false 时是单行输入框，回车 = 确定。
 * @param {{title: string, value?: string, hint?: string, ok?: string, placeholder?: string, rows?: number, maxLength?: number, multiline?: boolean,
 *          fk?: string, textFk?: string, okFk?: string, cancelFk?: string, panelClass?: string}} o
 * @returns {Promise<string|null>}  null = 取消；确定时原样交出框里的字（不去空格，空串也照交）
 */
export function askText({ title, value = '', hint = '', ok = '保存', placeholder = '', rows = 4, maxLength, multiline = true,
    fk = 'pc-text-dialog', textFk = 'pc-text', okFk = 'pc-text-ok', cancelFk = 'pc-text-cancel', panelClass = 'ph-chat-dlg' }) {
    const { overlay, panel, close, result } = openShell({ fk, title, panelClass, cancelValue: null });
    const ta = multiline
        ? h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': textFk, rows, placeholder, ...(maxLength ? { maxLength } : {}) })
        : h('input', { type: 'text', class: 'ph-chat-dlg-input', 'data-fk': textFk, placeholder, 'aria-label': title, ...(maxLength ? { maxLength } : {}) });
    ta.value = value;
    if (!multiline) ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); close(ta.value); } });
    const no = h('button', { type: 'button', 'data-fk': cancelFk, onclick: () => close(null) }, '取消');
    const yes = h('button', { type: 'button', class: 'primary', 'data-fk': okFk, onclick: () => close(ta.value) }, ok);
    panel.append(h('div', { class: 'bk-body imp-body' }, hint ? h('p', { class: 'dim' }, hint) : null, ta), h('div', { class: 'bk-foot' }, no, yes));
    document.body.append(overlay);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    return result;
}

/**
 * 把一个空的弹框外壳交给别的模块自己排内容（「添加朋友」「转账」、歌单名字……）。
 * 返回 openShell 的全部东西（overlay、panel、close、result、setBusy……）；调用方填好内容后自己 append 到 <body>。
 * @param {string} fk
 * @param {string} title
 * @param {Object} [opts]  openShell 的其它参数（panelClass 默认是手机聊天的 'ph-chat-dlg'）
 */
export const openDialog = (fk, title, opts = {}) => openShell({ panelClass: 'ph-chat-dlg', ...opts, fk, title });

// ───────────────────────────── 代替原生 confirm / prompt ─────────────────────────────
// 原来用 confirm() / prompt() 的地方都换成这两个：文案照旧，换行照原样显示。
// data-fk 单独一套（st-*），和手机聊天的 pc-* 分开：浏览器测试里用来认出「原来是原生框」的那些弹框。

/**
 * 代替 `confirm(text)`。
 * @param {string} text
 * @param {{title?: string, ok?: string, danger?: boolean}} [o]  删除类的传 danger: true
 * @returns {Promise<boolean>}
 */
export const confirmBox = (text, { title = '请确认', ok = '确定', danger = false } = {}) =>
    askConfirm({ title, text, ok, danger, fk: 'st-confirm', okFk: 'st-ok', cancelFk: 'st-cancel', panelClass: '', preLine: true });

/**
 * 代替 `prompt(label, value)`：单行输入框，回车 = 确定。
 * 语义和原生的一样：取消 → null；确定 → 框里的字原样（可能是空串，不去空格）。
 * @param {string} label   标题（原来 prompt 的第一个参数）
 * @param {string} [value]
 * @param {{ok?: string, maxLength?: number}} [o]
 * @returns {Promise<string|null>}
 */
export const promptBox = (label, value = '', { ok = '确定', maxLength } = {}) =>
    askText({ title: label, value: value ?? '', ok, maxLength, multiline: false, fk: 'st-prompt', textFk: 'st-text', okFk: 'st-prompt-ok', cancelFk: 'st-prompt-cancel', panelClass: '' });

/** 删一条带备注的划线前问一句（聊天里的划线 highlight-ui.js、Reading 里的划线 reading-reader.js 共用这一句） */
export const confirmDeleteNotedHighlight = () => confirmBox('这条划线带着备注，删除后备注也没了。确定删除？', { title: '删除划线', ok: '删除', danger: true });
