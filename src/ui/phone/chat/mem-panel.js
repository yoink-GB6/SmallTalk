// 会话菜单「记忆」（2026-12-20，types.js「补记：手机聊天记忆」；纯逻辑 src/phone-memory.js，写入 phone-store.js）：
// 列出这个会话记下的事（日期 + 一行字，按日期排）。用户逐条定的样子（2026-12-20）：
//   · 页面上只有一个按钮：标题行最右的「添加」；没有「清空」「关闭」，条目上也没有「改」「删」按钮，没有任何提示字（空列表就是空的）。
//     离开这一页 = Esc / 点框外 / 后退键（页内弹框的公共外壳 dialog.js 本来就都接了）。整体清空 = 清空聊天记录（那会连记忆一起去）。
//   · 每条左右滑（card-swipe.js，和 Meetup 存档行、Me 收藏页同一套，整页同一时间只有一行滑开）：
//       左滑 = 露出「删除」（点了直接删，不确认）；右滑 = 露出「改」。和项目里别处一致。
//     card-swipe.js 按位置认按钮：左滑露出的是 .arch-swipe-end、右滑露出的是 .arch-swipe-start，所以删除挂 end、改挂 start。
//   · 电脑没有触屏：鼠标右键这一行出菜单「改 / 删除」（import-menu.js）。mem-edit / mem-del 两个 data-fk 留在滑开后露出的按钮上（平时不显示，脚本能 .click()）。
//   · 添加 / 修改：一个小表单（日期 + 一行字）。日期只到天（<input type="date">，日历应用里也是这个），存进条目的 at（那天本地中午，避开时区边界把日期显示错一天）；
//     添加默认今天，修改默认原来的日期。模型整理出来的条目日期仍由程序定。
//   · 模型写的条目文字灰一点（--dim），用户手写 / 改过的（by: 'me'）是正常字色，不另外写标记（数据上的 by: 'me' 照旧：模型整理时不动、修剪时最后去）。
// 私聊群聊一样。总开关关着时照样能看能改（也不再写提示）。
// 页内弹框，外壳 openDialog；写入一律走 phone-store.js（updateSession 写前 guard：只读 / 停止保存 / 正在恢复时抛带原因的 Error，run() toast 出来）。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { phoneMem, getSession, phoneWriteBlocked, onPhoneChange, addMyMemory, editMyMemory, deleteMemory } from '../phone-store.js';
import { openDialog, run } from './chat-ui.js';
import { MEM_TEXT_MAX } from '../../../phone-memory.js';
import { attachCardSwipe, resetCardSwipe, recentTouch } from '../../card-swipe.js';   // 叶子模块
import { openImportMenu, closeImportMenu } from '../../import-menu.js';
import { pad2 } from '../../../util-small.js';

/** 条目前面的日期：「12月20日」（at 是 0 = 不知道哪天，不写）。不跟随现实时间的会话也照样显示（这是给用户看的，不发给模型） */
const dateOf = at => { if (!(at > 0)) return ''; const d = new Date(at); return `${d.getMonth() + 1}月${d.getDate()}日`; };
/** at → <input type="date"> 的值（本地日期）；0 / 没有 = '' */
const ymdOf = at => { if (!(at > 0)) return ''; const d = new Date(at); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
/** <input type="date"> 的值 → 那天本地中午的毫秒；不完整 = NaN */
const noonOf = ymd => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd); return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0).getTime() : NaN; };

/**
 * 添加 / 修改用的小表单（日期 + 一行字；照「我的姓名和介绍」那种两字段弹框，样式全是现成的）。
 * @param {{title: string, text?: string, at?: number}} o   at = 原来的日期（添加时不给 = 今天）
 * @returns {Promise<{text: string, at: number|undefined}|null>}   null = 取消；at 是 undefined = 日期没动（修改时保持原样，含「原来就没有日期」）
 */
function askMemoryEntry({ title, text = '', at }) {
    return new Promise(resolve => {
        const { overlay, panel, close, result } = openDialog('pc-text-dialog', title);
        result.then(resolve);
        const date = h('input', { type: 'date', class: 'ph-chat-dlg-name', 'data-fk': 'mem-date', 'aria-label': '日期' });
        date.value = at === undefined ? ymdOf(Date.now()) : ymdOf(at);
        const ta = h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': 'pc-text', rows: 3, maxLength: MEM_TEXT_MAX * 2, 'aria-label': '这件事' });
        ta.value = text;
        const no = h('button', { type: 'button', 'data-fk': 'pc-text-cancel', onclick: () => close(null) }, '取消');
        const yes = h('button', { type: 'button', class: 'primary', 'data-fk': 'pc-text-ok', onclick: () => {
            const picked = noonOf(date.value);
            // 日期没改（还是原来那天）就不动原来的精确时间；清空了 / 不完整：添加用今天、修改保持原样
            const same = at !== undefined && date.value === ymdOf(at);
            close({ text: ta.value, at: same || Number.isNaN(picked) ? (at === undefined ? noonOf(ymdOf(Date.now())) : undefined) : picked });
        } }, '保存');
        panel.append(h('div', { class: 'bk-body imp-body' }, date, ta), h('div', { class: 'bk-foot' }, no, yes));
        document.body.append(overlay);
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
    });
}

/** @param {string} id   会话 id */
export async function openMemPanel(id) {
    const s0 = phoneMem.sessions.get(id) ?? await getSession(id);
    if (!s0) return;
    const { overlay, panel, close, result } = openDialog('mem-panel', '记忆');
    const denied = () => { const why = phoneWriteBlocked(); if (why) toast(why, 'error'); return !!why; };
    const list = h('div', { class: 'ph-mem-list', 'data-fk': 'mem-list' });
    const add = h('button', { type: 'button', class: 'btn primary ph-mem-add', 'data-fk': 'mem-add',
        onclick: async () => {
            if (denied()) return;
            const r = await askMemoryEntry({ title: '记一件事' });
            if (!r || !r.text.trim()) return;
            run(() => addMyMemory(id, r.text, r.at));
        } }, '添加');
    panel.querySelector('.bk-head')?.append(add);   // 标题行最右（.ph-mem-add 的 margin-left:auto 在 phone.css）

    /** 一行：删除 / 改 两个动作的实现（滑出来的按钮、右键菜单、脚本 .click() 共用） */
    function rowOf(it) {
        const goDel = () => {
            resetCardSwipe(); closeImportMenu();
            if (!denied()) run(() => deleteMemory(id, it.id));
        };
        const goEdit = async () => {
            resetCardSwipe(); closeImportMenu();
            if (denied()) return;
            const r = await askMemoryEntry({ title: '改这一条', text: it.text, at: it.at > 0 ? it.at : undefined });
            if (!r) return;
            if (!r.text.trim()) { run(() => deleteMemory(id, it.id)); return; }   // 改成空的 = 删掉
            run(() => editMyMemory(id, it.id, r.text, r.at));
        };
        const head = h('div', { class: 'ph-mem-row' },
            h('span', { class: 'ph-mem-date' }, dateOf(it.at)),
            h('span', { class: `ph-mem-text${it.by === 'me' ? '' : ' ph-mem-model'}` }, it.text),
            // 右滑露出（左边）= 改；左滑露出（右边）= 删除
            h('button', { class: 'btn arch-swipe-act arch-swipe-start', type: 'button', 'data-fk': 'mem-edit', title: '改这条', onclick: goEdit }, '改'),
            h('button', { class: 'btn danger arch-swipe-act arch-swipe-end', type: 'button', 'data-fk': 'mem-del', title: '删掉这条', onclick: goDel }, '删除'));
        attachCardSwipe(head);   // 要在别的点击监听之前挂
        head.addEventListener('contextmenu', e => {
            if (e.pointerType === 'touch' || recentTouch()) return;
            e.preventDefault();
            openImportMenu(head, [
                { label: '改', fk: `ctx-mem-edit:${it.id}`, onSelect: goEdit },
                { label: '删除', fk: `ctx-mem-del:${it.id}`, danger: true, onSelect: goDel }],
            { at: { x: e.clientX, y: e.clientY } });
        });
        return h('div', { class: 'ph-mem-item', 'data-fk': 'mem-item', 'data-mid': it.id }, head);
    }

    function paint() {
        const s = phoneMem.sessions.get(id);
        if (!s) { close(null); return; }   // 会话被删了
        add.disabled = !!phoneWriteBlocked();
        resetCardSwipe();                  // 旧行马上被换掉，滑开着的状态作废
        list.replaceChildren(...(s.mem?.items ?? []).map(rowOf));
    }

    panel.append(h('div', { class: 'bk-body imp-body' }, list));
    document.body.append(overlay);
    paint();
    // 别处改了（整理请求写进来、恢复备份、另一个入口删了会话）：跟着重画；关掉时退订
    // 恢复备份后缓存清空了：先现读一次（读不到 = 会话没了，关掉面板）
    const refresh = async () => {
        if (!phoneMem.sessions.has(id) && !await getSession(id).catch(() => null)) { close(null); return; }
        paint();
    };
    const off = onPhoneChange(({ what, id: changed }) => { if ((what === 'session' && changed === id) || what === 'record' || what === 'reload' || what === 'index') refresh(); });
    result.then(() => { off(); resetCardSwipe(); closeImportMenu(); }, off);
}
