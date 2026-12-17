// Calendar 的添加 / 编辑页（2026-11-30；契约 types.js「Calendar」，数据层 ../calendar-store.js）。盖在议程列表上面（同朋友圈的发帖页的做法）。
//   事由（一行，最长 60 字）、日期和时间（原生的 date / time 输入）、给谁（所有好友 / 勾几个好友，勾一个 = 单选）、重复（不重复 / 每 N 小时 / 每天 / 每周 / 每月）。
//   编辑时多一个「删除」（先确认）。时间可以是过去：存下来直接是「已结束」的记录（数据层的 since 规则保证不会因此花钱）。
//   只读 / 写被拒（phoneWriteBlocked）：能看不能改——控件全灰、顶上一句原因。
// 这里不发任何请求：存下以后什么时候、要不要提醒角色，全由 phone-auto.js 的检查按规则决定。
// 名字、事由都是不可信内容（模型写的、卡里的）：一律经 h() 当文字放。
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h } from '../../dom.js';
import { phoneWriteBlocked, phoneMem } from '../phone-store.js';
import { addEvent, editEvent, deleteEvent, getEvent, calendarFriends, calendarGroups } from '../calendar-store.js';
import { cardInfo, askConfirm, chatName } from './chat-ui.js';
import { isPrivateChat, isGroupTarget } from '../../../phone-kind.js';
import { sayError } from './me-common.js';
import { WHAT_MAX, HOUR_N_MIN, HOUR_N_MAX } from '../../../phone-calendar.js';
import { pad2 } from '../../../util-small.js';

/** 删了卡（或者删了好友）的人在「给谁」里的名字（2026-11-30 用户定的文案，和朋友圈一致） */
export const NOT_FRIEND = '还不是好友';
/** 删掉了的群（或群里成员的卡都删了）在「给谁」和议程里的名字（2026-11-30） */
export const NOT_GROUP = '群聊已删除';

const dateValue = t => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const timeValue = t => { const d = new Date(t); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
/** date + time 输入框的值 → 本地时间的毫秒；不完整 = NaN */
function readWhen(date, time) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.value), n = /^(\d{2}):(\d{2})/.exec(time.value);
    if (!m || !n) return NaN;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(n[1]), Number(n[2]), 0, 0).getTime();
}

/**
 * 建添加 / 编辑页（只建一次，calendar.js 调）。
 * @param {{repaint: () => void, onDone: () => void}} c   repaint = 重画标题栏；onDone = 存好 / 删好 / 返回之后（回到列表）
 * @returns {{el: HTMLElement, open: (id?: string|null) => Promise<void>, close: () => void, isOpen: () => boolean, title: () => string}}
 */
export function buildCalEdit({ repaint, onDone }) {
    let openId = null, opened = false, seq = 0;
    const note = h('p', { class: 'ph-cal-block', role: 'status', 'data-fk': 'cal-edit-block', hidden: true });
    const what = h('input', { type: 'text', class: 'ph-cal-input', 'data-fk': 'cal-what', maxLength: WHAT_MAX, placeholder: '比如 叫我起床', 'aria-label': '事由' });
    const date = h('input', { type: 'date', class: 'ph-cal-input', 'data-fk': 'cal-date', 'aria-label': '日期' });
    const time = h('input', { type: 'time', class: 'ph-cal-input', 'data-fk': 'cal-time', 'aria-label': '时间' });
    const whoAll = h('input', { type: 'radio', name: 'ph-cal-who', value: 'all', 'data-fk': 'cal-who-all' });
    const whoSome = h('input', { type: 'radio', name: 'ph-cal-who', value: 'some', 'data-fk': 'cal-who-some' });
    const friendsBox = h('div', { class: 'ph-cal-friends', 'data-fk': 'cal-friends' });
    const rep = h('select', { class: 'ph-cal-input', 'data-fk': 'cal-rep', 'aria-label': '重复' },
        h('option', { value: '' }, '不重复'), h('option', { value: 'hour' }, '每 N 小时'), h('option', { value: 'day' }, '每天'), h('option', { value: 'week' }, '每周'), h('option', { value: 'month' }, '每月'));
    const repN = h('input', { type: 'number', class: 'ph-cal-input ph-cal-n', 'data-fk': 'cal-rep-n', min: HOUR_N_MIN, max: HOUR_N_MAX, step: 1, value: '1', 'aria-label': '每几小时' });
    const repNRow = h('span', { class: 'ph-cal-nrow', 'data-fk': 'cal-rep-nrow' }, '每 ', repN, ' 小时');
    const msg = h('p', { class: 'ph-cal-msg', 'data-fk': 'cal-edit-msg', 'aria-live': 'polite' });
    const save = h('button', { type: 'button', class: 'btn ph-cal-btn primary', 'data-fk': 'cal-save', onclick: doSave }, '保存');
    const del = h('button', { type: 'button', class: 'btn ph-cal-btn danger', 'data-fk': 'cal-delete', onclick: doDelete }, '删除');
    const byNote = h('p', { class: 'ph-cal-dim', 'data-fk': 'cal-edit-by', hidden: true }, '这是对方在聊天里和你约好的，也可以改、可以删。');
    const field = (label, ...kids) => h('div', { class: 'ph-cal-field' }, h('span', { class: 'ph-cal-label' }, label), ...kids);
    const el = h('div', { class: 'ph-cal-edit', 'data-fk': 'cal-edit', hidden: true },
        h('div', { class: 'ph-cal-edit-body' },
            note, byNote,
            field('事由', what),
            field('日期和时间', h('div', { class: 'ph-cal-when' }, date, time), h('span', { class: 'ph-cal-dim' }, '可以选过去的时间：那就直接是一条已结束的记录。')),
            field('给谁', h('label', { class: 'ph-cal-radio' }, whoAll, '所有好友（以后加的也算；不含群聊）'), h('label', { class: 'ph-cal-radio' }, whoSome, '选几个好友或群'), friendsBox),
            field('重复', h('div', { class: 'ph-cal-when' }, rep, repNRow)),
            msg),
        h('div', { class: 'ph-cal-edit-foot' }, del, h('span', { class: 'ph-cal-grow' }), save));

    const showN = () => { repNRow.hidden = rep.value !== 'hour'; };
    const showFriends = () => { friendsBox.hidden = !whoSome.checked; };
    rep.addEventListener('change', showN);
    whoAll.addEventListener('change', showFriends);
    whoSome.addEventListener('change', showFriends);

    function paintBlocked() {
        const why = phoneWriteBlocked();
        note.hidden = !why;
        note.textContent = why ? `现在只能看，不能改：${why}` : '';
        for (const x of el.querySelectorAll('input, select, button.ph-cal-btn')) x.disabled = !!why;
        return why;
    }

    async function paintFriends(selected) {
        const [friends, groups, cards] = await Promise.all([calendarFriends(), calendarGroups(), cardInfo().catch(() => new Map())]);
        // 群（2026-11-30）：也能选，值是 'g:<会话 id>'；「所有好友」不包含群
        const gname = new Map(groups.map(g => [g.target, chatName(phoneMem.index.sessions?.[g.sessionId] ?? {}, cards)]));
        const ids = [...new Set([...friends.map(f => f.cardId), ...groups.map(g => g.target), ...selected])];
        const known = new Set(friends.map(f => f.cardId));
        if (!ids.length) { friendsBox.replaceChildren(h('p', { class: 'ph-cal-dim', 'data-fk': 'cal-no-friends' }, '还没有好友。先去 Chats 添加朋友。')); return; }
        const remark = id => Object.values(phoneMem.index.sessions ?? {}).find(e => isPrivateChat(e) && e.cards[0] === id && e.title)?.title;
        friendsBox.replaceChildren(...ids.map(id => {
            const cb = h('input', { type: 'checkbox', value: id, 'data-fk': isGroupTarget(id) ? 'cal-group' : 'cal-friend' });
            cb.checked = selected.includes(id);
            const label = isGroupTarget(id) ? (gname.has(id) ? `群聊：${gname.get(id)}` : NOT_GROUP) : known.has(id) ? (remark(id) || cards.get(id)?.name || '好友') : NOT_FRIEND;
            return h('label', { class: 'ph-cal-friend' }, cb, label);
        }));
    }

    function draft() {
        const unit = rep.value;
        const who = whoAll.checked ? 'all' : [...friendsBox.querySelectorAll('input[type=checkbox]')].filter(x => x.checked).map(x => x.value);
        return { what: what.value, at: readWhen(date, time), who, rep: unit ? (unit === 'hour' ? { unit, n: Number(repN.value) } : { unit }) : null };
    }

    async function doSave() {
        msg.textContent = '';
        try {
            if (openId) await editEvent(openId, draft()); else await addEvent(draft());
        } catch (e) { msg.textContent = e?.message ?? String(e); return; }
        close();
        onDone();
    }

    async function doDelete() {
        if (!openId) return;
        if (!await askConfirm({ title: '删除这个事项？', text: `「${what.value}」会从日历里删掉。`, ok: '删除' })) return;
        try { await deleteEvent(openId); } catch (e) { sayError(e); return; }
        close();
        onDone();
    }

    /** 打开：id = 要改的那个事项；不给 = 新加（默认：一小时后的整点、所有好友、不重复） */
    async function open(id = null) {
        const my = ++seq;
        const ev = id ? await getEvent(id) : null;
        if (my !== seq) return;
        if (id && !ev) { sayError(new Error('这个事项已经不在了')); onDone(); return; }
        openId = ev ? ev.id : null;
        opened = true;
        msg.textContent = '';
        const t0 = ev ? ev.at : (() => { const d = new Date(Date.now() + 3600e3); d.setMinutes(0, 0, 0); return d.getTime(); })();
        what.value = ev?.what ?? '';
        date.value = dateValue(t0);
        time.value = timeValue(t0);
        (ev && ev.who !== 'all' ? whoSome : whoAll).checked = true;
        rep.value = ev?.rep?.unit ?? '';
        repN.value = String(ev?.rep?.n ?? 1);
        del.hidden = !ev;
        byNote.hidden = ev?.by !== 'char';
        showN();
        showFriends();
        el.hidden = false;
        repaint();
        await paintFriends(ev && ev.who !== 'all' ? ev.who : []);
        if (my !== seq) return;
        paintBlocked();
        if (!phoneWriteBlocked()) what.focus();
    }

    function close() { seq++; opened = false; openId = null; el.hidden = true; repaint(); }

    return { el, open, close, isOpen: () => opened, title: () => (openId ? '编辑事项' : '添加事项') };
}
