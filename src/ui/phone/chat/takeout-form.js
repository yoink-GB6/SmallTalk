// 外卖的「下单表单」和狐狸耳朵图（2026-12-17 从 chat-room.js 分出来）。
// 为什么分出来：这两样和聊天室的状态（当前会话、发送中、排队……）一点关系都没有——表单是一个页内弹框，只靠 openDialog 和 phone-takeout.js 的纯函数，
// 狐狸图是一个带兜底的 <img>。放在 chat-room.js 里只是让那个 2500 行的文件更长。
// 「下单之后怎么发、怎么搜配图、卡片怎么画」仍在 chat-room.js（它们要读写房间状态）。
// 不导入兄弟 ui 模块里会在顶层被调用的东西（chat-ui.js 只在函数体里用）。

import { h } from '../../dom.js';
import { iconSvg } from '../icons.js';
import { openDialog, svgNode } from './chat-ui.js';
import { pickTakeoutMinutes, buildTakeoutOrder, TAKEOUT_NOTE_MAX, TAKEOUT_ROWS_MAX, TAKEOUT_QTY_MAX } from '../../../phone-takeout.js';

/** 默认图标「狐偷吃外卖」：一只狐狸耳朵从毛茸茸的弧线上冒出来（icons.js 的 chat-takeout，和「+」面板里是同一个）；单色线条，跟随文字色。固定字符串，不含用户内容 */
const TAKEOUT_SVG = iconSvg('chat-takeout');

/**
 * 狐狸耳朵图（img/fox-ear.webp，168px 的压缩小图，一张图靠 CSS 缩放给三处用：卡片默认图 / 「+」面板 / 下单弹框标题）。
 * 尺寸由 phone.css 的 .ph-fox 定死（防抖动）；加载失败时退回上面那个线条 SVG（别出碎图）。fallback 可换成别的后备节点（「+」面板里用 icon()）。
 */
const FOX_SRC = 'img/fox-ear.webp';
export function foxIcon(fallback = () => svgNode(TAKEOUT_SVG)) {
    const img = h('img', { class: 'ph-fox', alt: '', draggable: false, 'data-fk': 'takeout-fox' });
    img.decoding = 'async';
    img.addEventListener('error', () => img.replaceWith(fallback()), { once: true });
    img.src = FOX_SRC;
    return img;
}

/**
 * 外卖表单（页内弹框，「欢迎下单狐偷吃外卖」）：一个物品表格（表头「购买物品 / 单价 / 个数」只出现一次，最多 TAKEOUT_ROWS_MAX 行）、
 * 多久送达（两个单选：闪送 ＜10 分钟 / 常规 20–30 分钟，默认常规；下单时程序在范围里随机一个整数分钟）、备注、最下面一排「到付」（可切换）+ 取消 + 下单。校验不过不关、在表单里就地写原因。
 * 表格怎么用（2026-12-12 用户定的，像填表）：
 *   - 最后一行里按回车 = 加一行、光标到新行的「购买物品」（这一行还空着就不加）；别的行里按回车 = 跳到下一行同一栏；
 *   - 空行不算（名字和单价都空 = 没有这一行，buildTakeoutOrder 本来就跳过）；在空行的「购买物品」里按退格 = 删掉这一行、光标回上一行（只剩一行时不删）；
 *   - 没有「＋」按钮，表单里也不显示合计（合计只在发出去的外卖卡片上显示；下单时程序照旧按分算）。
 * 返回 {items, amount, minutes, note, cod}（amount = 合计）；取消 = null。
 */
export function askTakeout() {
    const { overlay, panel, close, result } = openDialog('takeout-form', '欢迎下单狐偷吃外卖');
    panel.firstChild.prepend(foxIcon());   // 标题旁的狐狸耳朵
    const inp = (fk, attrs) => h('input', { class: 'ph-chat-dlg-input', 'data-fk': fk, enterkeyhint: 'next', ...attrs });   // enterkeyhint：手机键盘上的回车键显示成「下一项」
    const tbody = h('tbody');
    const table = h('table', { class: 'ph-tk-table', 'data-fk': 'takeout-table' },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, '购买物品'), h('th', { scope: 'col' }, '单价'), h('th', { scope: 'col' }, '个数'))), tbody);
    const rows = [];   // [{row, name, price, qty}]
    const err = h('p', { class: 'ph-tk-err', role: 'alert', 'data-fk': 'takeout-err', hidden: true });
    const isEmpty = r => !r.name.value.trim() && !r.price.value.trim();
    const removeRow = r => { rows.splice(rows.indexOf(r), 1); r.row.remove(); sync(); };
    const addRow = () => {
        const r = {
            name: inp('takeout-item', { type: 'text', 'aria-label': '购买物品', placeholder: rows.length ? '' : '比如 奶茶' }),
            price: inp('takeout-price', { type: 'number', inputmode: 'decimal', min: '0.01', step: '0.01', 'aria-label': '单价', placeholder: '0.00' }),
            // 个数空着 = 1（parseTakeoutQtyInput），不预先填 1：这样「整行清空 = 没有这一行」看得出来
            qty: inp('takeout-qty', { type: 'number', inputmode: 'numeric', min: '1', max: String(TAKEOUT_QTY_MAX), step: '1', placeholder: '1', 'aria-label': '个数' }),
        };
        r.row = h('tr', { class: 'ph-tk-row', 'data-fk': 'takeout-row' }, h('td', null, r.name), h('td', null, r.price), h('td', null, r.qty));
        rows.push(r); tbody.append(r.row);
        for (const [col, i] of [r.name, r.price, r.qty].entries()) {
            i.addEventListener('input', sync);
            i.addEventListener('keydown', e => {
                if (e.isComposing || e.keyCode === 229) return;   // 输入法还在选字：回车 / 退格是给输入法的
                const k = rows.indexOf(r);
                if (e.key === 'Enter') {
                    e.preventDefault();
                    if (k < rows.length - 1) { [rows[k + 1].name, rows[k + 1].price, rows[k + 1].qty][col].focus(); return; }
                    if (isEmpty(r) || rows.length >= TAKEOUT_ROWS_MAX) return;   // 最后一行还空着 / 到上限：不加
                    addRow(); rows[rows.length - 1].name.focus();
                } else if (e.key === 'Backspace' && col === 0 && rows.length > 1 && isEmpty(r) && !r.qty.value.trim()) {
                    e.preventDefault();
                    const prev = rows[k - 1] ?? rows[k + 1];
                    removeRow(r);
                    prev.name.focus();
                }
            });
        }
    };
    // 多久送达：两个原生单选（<label> 里包 <input type=radio>，data-fk 在 label 上，点 label 就选中；样子吃各主题对单选框的现成规则）；默认「常规」
    let speed = 'normal';
    const speedBtn = (key, fk, label, range) => h('label', { class: 'ph-tk-opt', 'data-fk': fk, 'data-speed': key },
        h('input', { type: 'radio', name: 'ph-tk-speed', value: key, checked: key === speed, onchange: () => { speed = key; } }), label, h('small', null, range));
    const speedBtns = [speedBtn('fast', 'takeout-speed-fast', '闪送', '＜10 分钟'), speedBtn('normal', 'takeout-speed-normal', '常规', '20–30 分钟')];
    const note = inp('takeout-note', { type: 'text', maxLength: TAKEOUT_NOTE_MAX, placeholder: `（可不写，最多 ${TAKEOUT_NOTE_MAX} 字）`, 'aria-label': '备注' });
    let cod = false;
    // 到付：原生勾选框，同样包在 <label> 里
    const codBtn = h('label', { class: 'ph-tk-opt ph-tk-cod', 'data-fk': 'takeout-cod', title: '货到付款：由收的人付钱' },
        h('input', { type: 'checkbox', onchange: e => { cod = e.target.checked; } }), '到付');
    const cancel = h('button', { type: 'button', 'data-fk': 'takeout-cancel', onclick: () => close(null) }, '取消');
    const order = () => buildTakeoutOrder(rows.map(r => ({ name: r.name.value, price: r.price.value, qty: r.qty.value })));
    const sync = () => { err.hidden = true; };   // 一改输入就把上次的提示收掉（合计不在表单里显示了）
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'takeout-ok', onclick: () => {
        const o = order();
        if (o.error) { err.textContent = o.error; err.hidden = false; return; }
        close({ items: o.items, amount: o.total, minutes: pickTakeoutMinutes(speed), note: note.value, cod });   // 下单这一刻才在档位范围里随机分钟
    } }, '下单');
    addRow();
    panel.append(h('div', { class: 'bk-body imp-body', 'data-fk': 'takeout-body' },
        table,
        h('div', { class: 'ph-tk-line ph-tk-speeds', role: 'radiogroup', 'aria-label': '多久送达' }, '多久送达：', ...speedBtns),
        h('label', { class: 'ph-tk-line ph-tk-grow' }, '备注：', note),
        err),
        h('div', { class: 'bk-foot' }, codBtn, cancel, ok));
    note.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ok.click(); } });
    document.body.append(overlay);
    rows[0].name.focus();
    return result;
}
