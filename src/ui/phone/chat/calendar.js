// Chat 应用的「Calendar」栏（2026-11-30；契约 types.js「Calendar」，数据层 ../calendar-store.js，添加 / 编辑页 calendar-edit.js）。
// 所有好友的事项排成一个议程列表：按天分组（带日期小标题），每条是 时间、事由、给谁（头像 + 名字；所有好友 = 「所有好友」）、重复的带一个循环标志和「每天 / 每周 / 每 N 小时」、
// 角色在聊天里订的带一个「约定」小标记。还没到的在上面（到点了、还没提醒的排最前），已结束的收在下面一个默认折叠的「已结束」里。
// 点一条 → 编辑页；顶栏右边「+」→ 添加（chat-app.js 管顶栏）。只读 / 写被拒时能看不能改（编辑页里控件灰掉）。
//
// 这里不新增任何会发模型请求的路径：到点了要不要发、发给谁，全是 phone-auto.js 的检查决定的。
// 名字、事由是不可信内容（模型写的、卡里的）：一律经 h() 当文字放进去。
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h } from '../../dom.js';
import { icon } from '../icons.js';
import { listSessions, onPhoneChange, phoneWriteBlocked } from '../phone-store.js';
import { ensureCalendarLoaded, calendarAgenda, onCalendarChange } from '../calendar-store.js';
import { avatarEl, cardInfo, clockText, themAvatarUrl, chatName, chatAvatarUrl } from './chat-ui.js';
import { buildCalEdit, NOT_FRIEND, NOT_GROUP } from './calendar-edit.js';
import { isGroupChat, isPrivateChat, groupTarget, isGroupTarget } from '../../../phone-kind.js';
import { repText } from '../../../phone-calendar.js';

let ctx = null;            // chat-app.js 给的 {repaint, isCalendarShowing}
let pane = null;
let edit = null;
const el = {};
let drawing = 0;
let endedOpen = false;     // 「已结束」展开着吗（只在内存里；默认折叠）

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const startOfDay = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
/** 日期小标题：今天 / 明天 / 昨天 / 12月3日 星期四（不是今年的带年份） */
function dayHead(t, now = Date.now()) {
    const diff = Math.round((startOfDay(t) - startOfDay(now)) / 86400e3);
    const d = new Date(t);
    const md = `${d.getFullYear() === new Date(now).getFullYear() ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]}`;
    return diff === 0 ? `今天 · ${md}` : diff === 1 ? `明天 · ${md}` : diff === -1 ? `昨天 · ${md}` : md;
}

/**
 * chat-app.js 调：建 Calendar 栏（只建一次）。
 * @param {{repaint: () => void, isCalendarShowing: () => boolean}} c
 */
export function buildCalendar(c) {
    ctx = c;
    el.list = h('div', { class: 'ph-cal-list', 'data-fk': 'cal-list' });
    el.scroll = h('div', { class: 'ph-cal-scroll', 'data-fk': 'cal-scroll' }, el.list);
    edit = buildCalEdit({ repaint: () => ctx.repaint(), onDone: () => render() });
    pane = h('div', { class: 'ph-chat-pane ph-cal-pane', 'data-pane': 'calendar' }, el.scroll, edit.el);
    onCalendarChange(() => { if (showing()) render(); });
    // 会话变了（发了消息 = 事项可能变成已结束；加 / 删好友；写权限变了）也重画
    onPhoneChange(({ what }) => { if (showing() && what !== 'calendar' && what !== 'moments') render(); });
    return pane;
}

const showing = () => !!pane && !pane.hidden && ctx.isCalendarShowing();

/** 在添加 / 编辑页里吗（chat-app.js 的标题栏据此换） */
export const calendarEditing = () => !!edit?.isOpen();
/** 编辑页的标题（「添加事项」/「编辑事项」） */
export const calendarEditTitle = () => edit?.title() ?? '';
/** 顶栏的「+」：打开添加页 */
export function startAddEvent() { edit.open(null); }
/** 编辑页的返回 */
export function leaveCalendarEdit() { edit.close(); render(); }
/** 现在没有写权限吗（给 chat-app.js 灰掉「+」用）：返回原因或 null */
export const calendarBlocked = () => phoneWriteBlocked();

/** 切到这一栏（或手机重新打开时停在这一栏） */
export async function calendarShown() {
    if (!pane) return;
    await render({ top: true });
}
/** 离开这一栏：关掉编辑页 */
export function calendarLeft() { if (edit?.isOpen()) edit.close(); }

/** 卡 id → {name, avatar}：好友的名字和头像（删了卡的 = 「还不是好友」、没头像） */
async function readPeople() {
    const cards = await cardInfo().catch(() => new Map());
    const out = new Map();
    for (const s of await listSessions()) {
        // 群聊（2026-11-30）：对象是 'g:<会话 id>'，名字 = 备注 > 群名 > 成员名字，头像 = 群头像 / 九宫格
        if (isGroupChat(s)) {
            out.set(groupTarget(s.id), s.locked ? { name: NOT_GROUP, avatar: '' } : { name: chatName(s, cards), avatar: await chatAvatarUrl(s, cards).catch(() => '') });
            continue;
        }
        const id = isPrivateChat(s) ? s.cards[0] : null;
        if (!id || out.has(id)) continue;
        const c = cards.get(id);
        // 备注名（2026-11-30）优先于卡名
        out.set(id, s.locked ? { name: NOT_FRIEND, avatar: '' } : { name: s.title || c?.name || '好友', avatar: await themAvatarUrl(s.avatar, c?.avatar ?? '') });
    }
    return out;
}

async function render({ top = false } = {}) {
    if (!pane || pane.hidden) return;
    const n = ++drawing;
    let agenda, people;
    try {
        await ensureCalendarLoaded();
        [agenda, people] = await Promise.all([calendarAgenda(), readPeople()]);
    } catch (e) {
        if (n === drawing) el.list.replaceChildren(h('p', { class: 'ph-chat-hint' }, '读不出日历：' + (e?.message ?? e)));
        return;
    }
    if (n !== drawing) return;
    const st = el.scroll.scrollTop;
    paint(agenda, people);
    el.scroll.scrollTop = top ? 0 : st;
}

function whoEl(ev, people) {
    if (ev.who === 'all') return h('span', { class: 'ph-cal-who', 'data-fk': 'cal-row-who' }, h('span', { class: 'ph-chat-av ph-chat-av-none ph-cal-av', 'aria-hidden': 'true' }, icon('chat-person')), '所有好友');
    const list = ev.who.map(id => people.get(id) ?? { name: isGroupTarget(id) ? NOT_GROUP : NOT_FRIEND, avatar: '' });
    return h('span', { class: 'ph-cal-who', 'data-fk': 'cal-row-who' },
        ...list.slice(0, 3).map(p => avatarEl(p.avatar, p.name, { cls: 'ph-cal-av' })),
        list.map(p => p.name).join('、'));
}

function row(item, people, { withDate = false } = {}) {
    const { ev, at, pending } = item;
    const d = new Date(at);
    const when = withDate ? `${d.getMonth() + 1}/${d.getDate()} ${clockText(at)}` : clockText(at);
    return h('button', { type: 'button', class: `ph-cal-row${pending ? ' pending' : ''}`, 'data-fk': 'cal-row', 'data-id': ev.id, 'data-by': ev.by, onclick: () => edit.open(ev.id) },
        h('span', { class: 'ph-cal-time', 'data-fk': 'cal-row-time' }, when),
        h('span', { class: 'ph-cal-main' },
            h('span', { class: 'ph-cal-what', 'data-fk': 'cal-row-what' }, ev.what,
                ev.by === 'char' ? h('span', { class: 'ph-cal-tag', 'data-fk': 'cal-row-char', title: '对方在聊天里和你约好的' }, '约定') : null,
                pending ? h('span', { class: 'ph-cal-tag due', 'data-fk': 'cal-row-due', title: '时间到了，还没提醒过' }, '到点了') : null),
            h('span', { class: 'ph-cal-sub' }, whoEl(ev, people),
                ev.rep ? h('span', { class: 'ph-cal-rep', 'data-fk': 'cal-row-rep' }, icon('chat-repeat'), repText(ev.rep)) : null)));
}

function paint({ upcoming, ended }, people) {
    if (!upcoming.length && !ended.length) {
        el.list.replaceChildren(h('div', { class: 'ph-empty ph-cal-empty', 'data-fk': 'cal-empty' }, icon('chat-calendar'),
            h('p', null, '日历上还没有事项。'),
            h('p', { class: 'dim' }, '点右上角的「+」加一个；和好友在聊天里约好的事也会出现在这里。')));
        return;
    }
    const kids = [];
    // 还没到的：按天分组（到点了还没提醒的排在最前，单独一组）
    const due = upcoming.filter(x => x.pending), next = upcoming.filter(x => !x.pending);
    if (due.length) kids.push(h('h3', { class: 'ph-cal-day due', 'data-fk': 'cal-day' }, '到点了'), ...due.map(x => row(x, people, { withDate: true })));
    let lastDay = null;
    for (const x of next) {
        const k = startOfDay(x.at);
        if (k !== lastDay) { kids.push(h('h3', { class: 'ph-cal-day', 'data-fk': 'cal-day' }, dayHead(x.at))); lastDay = k; }
        kids.push(row(x, people));
    }
    if (!upcoming.length) kids.push(h('p', { class: 'ph-cal-dim ph-cal-none', 'data-fk': 'cal-no-upcoming' }, '接下来没有事项。'));
    if (ended.length) {
        const det = h('details', { class: 'ph-cal-ended', 'data-fk': 'cal-ended' },
            h('summary', { 'data-fk': 'cal-ended-sum' }, `已结束（${ended.length}）`), ...ended.map(x => row(x, people, { withDate: true })));
        det.open = endedOpen;
        det.addEventListener('toggle', () => { endedOpen = det.open; });
        kids.push(det);
    }
    el.list.replaceChildren(...kids);
}
