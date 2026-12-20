// 会话菜单「记忆」（2026-12-20，types.js「补记：手机聊天记忆」；纯逻辑 src/phone-memory.js，写入 phone-store.js）：
// 列出这个会话记下的事（日期 + 一行字），每条能改、能删；顶上能手写一条、能清空（清空要确认）。手写 / 改过的标 by: 'me'（模型整理时不动、修剪时最后去）。
// 私聊群聊一样。总开关关着时照样能看能改，顶上一句提示「现在不会发给对方」。
// 结构照会话菜单里「聊天背景」那个小面板（room-bg.js）：页内弹框，按钮是公共的 .btn，点了立刻生效、面板留着，点「关闭」才收。
// 写入一律走 phone-store.js（updateSession 写前 guard：只读 / 停止保存 / 正在恢复时抛带原因的 Error，run() toast 出来）。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { phoneMem, getSession, phoneWriteBlocked, onPhoneChange, addMyMemory, editMyMemory, deleteMemory, clearMemory } from '../phone-store.js';
import { openDialog, askConfirm, askText, run } from './chat-ui.js';
import { memorySettings, MEM_TEXT_MAX } from '../../../phone-memory.js';
import { followsRealTime } from '../../../phone-data.js';

/** 条目前面的日期：「12月20日」（at 是 0 = 不知道哪天，不写）。不跟随现实时间的会话也照样显示（这是给用户看的，不发给模型） */
const dateOf = at => { if (!(at > 0)) return ''; const d = new Date(at); return `${d.getMonth() + 1}月${d.getDate()}日`; };

/** @param {string} id   会话 id */
export async function openMemPanel(id) {
    const s0 = phoneMem.sessions.get(id) ?? await getSession(id);
    if (!s0) return;
    const { overlay, panel, close, result } = openDialog('mem-panel', '记忆');
    const denied = () => { const why = phoneWriteBlocked(); if (why) toast(why, 'error'); return !!why; };
    const offNote = h('p', { class: 'dim', 'data-fk': 'mem-off-note', hidden: true }, '聊天记忆关着，这些现在不会发给对方。');
    const lead = h('p', { class: 'dim', 'data-fk': 'mem-lead' });
    const list = h('div', { class: 'ph-mem-list', 'data-fk': 'mem-list' });
    const add = h('button', { type: 'button', class: 'btn primary', 'data-fk': 'mem-add',
        onclick: async () => {
            if (denied()) return;
            const text = await askText({ title: '记一件事', rows: 2, maxLength: MEM_TEXT_MAX * 2, ok: '添加',
                hint: `一行一件事，比如「TA 说周末想去看海」。最多 ${MEM_TEXT_MAX} 字。你写的这条整理时不会被改动。` });
            if (text == null || !text.trim()) return;
            run(() => addMyMemory(id, text));
        } }, '添加');
    const clear = h('button', { type: 'button', class: 'btn danger', 'data-fk': 'mem-clear',
        onclick: async () => {
            if (denied()) return;
            if (!await askConfirm({ title: '清空这个聊天的记忆？', text: '记下的事全部删掉（聊天记录不动）。已经整理过的那段聊天不会再整理一遍。', ok: '清空' })) return;
            run(() => clearMemory(id), '已清空');
        } }, '清空');

    function paint() {
        const s = phoneMem.sessions.get(id);
        if (!s) { close(null); return; }   // 会话被删了
        const items = s.mem?.items ?? [];
        const st = memorySettings(phoneMem.record);
        offNote.hidden = st.on;
        lead.textContent = st.on
            ? `每攒够 ${st.every} 条新消息，会让模型从那段聊天里挑出值得记的事，记在这里；之后 TA 每次回复都会看到这些。`
                + (followsRealTime(phoneMem.record, s) ? '' : '（这个聊天不跟随现实时间，发给 TA 时不带日期。）')
            : '打开 Me →「聊天设置」里的「聊天记忆」之后，这里会自动记下聊天里值得记得的事。现在也可以自己写。';
        const ro = !!phoneWriteBlocked();
        add.disabled = ro;
        clear.disabled = ro || !items.length;
        list.replaceChildren(...(items.length ? items.map(it => h('div', { class: 'ph-mem-item', 'data-fk': 'mem-item', 'data-mid': it.id },
            h('span', { class: 'ph-mem-date' }, dateOf(it.at)),
            h('span', { class: 'ph-mem-text' }, it.text, it.by === 'me' ? h('span', { class: 'ph-mem-mine', title: '你写的 / 改过的' }, '（我写的）') : null),
            h('span', { class: 'ph-mem-ops' },
                h('button', { type: 'button', class: 'btn ph-me-btn', 'data-fk': 'mem-edit', disabled: ro,
                    onclick: async () => {
                        if (denied()) return;
                        const text = await askText({ title: '改这一条', value: it.text, rows: 2, maxLength: MEM_TEXT_MAX * 2, hint: `最多 ${MEM_TEXT_MAX} 字。改过的这条整理时不会被改动。` });
                        if (text == null) return;
                        if (!text.trim()) { run(() => deleteMemory(id, it.id), '已删除'); return; }   // 改成空的 = 删掉
                        run(() => editMyMemory(id, it.id, text));
                    } }, '改'),
                h('button', { type: 'button', class: 'btn ph-me-btn', 'data-fk': 'mem-del', disabled: ro,
                    onclick: () => { if (!denied()) run(() => deleteMemory(id, it.id)); } }, '删'))))
            : [h('p', { class: 'dim', 'data-fk': 'mem-empty' }, '还没有记下的事。')]));
    }

    panel.append(h('div', { class: 'bk-body imp-body' },
        offNote, lead,
        h('div', { class: 'ph-me-btnrow' }, add, clear),
        list),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'mem-close', onclick: () => close(null) }, '关闭')));
    document.body.append(overlay);
    paint();
    // 别处改了（整理请求写进来、恢复备份、另一个入口删了会话）：跟着重画；关掉时退订
    // 恢复备份后缓存清空了：先现读一次（读不到 = 会话没了，关掉面板）
    const refresh = async () => {
        if (!phoneMem.sessions.has(id) && !await getSession(id).catch(() => null)) { close(null); return; }
        paint();
    };
    const off = onPhoneChange(({ what, id: changed }) => { if ((what === 'session' && changed === id) || what === 'record' || what === 'reload' || what === 'index') refresh(); });
    result.then(off, off);
}
