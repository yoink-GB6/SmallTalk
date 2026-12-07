// 手机 Chat 里日历（Calendar）的数据层：内存里的缓存 + 所有写入口（2026-11-30；契约 types.js 末尾「Calendar」一节，纯逻辑 src/phone-calendar.js）。
// 界面（chat/calendar.js、calendar-edit.js）只调这里导出的函数；调度（到点了发请求）在 phone-auto.js；角色在聊天里订的事项由 phone-store.js appendReply
// 和气泡在同一个事务里写（那边写完调 adoptCalendar 把缓存换成写进去的那份）。
//
// ── 存什么 ── 'phonecal' 一条记录 {v: 1, events: CalEvent[]}。没用过日历的人：没有这个键（删光了也删键）。
// ── 写入 ── 全部经 ui/state.js patchPhone（排在写入链后面、一个事务里先读再写），和手机其它数据同一套拒绝条件（phone-store.js phoneWriteBlocked）。
//    被拒 = 抛 Error（message 是给人看的原因）。缓存只在写成功之后才换。
// ── 旧数据 ── 2026-11-29 那一版的「约定」存在各个会话的 appointments 上。第一次读日历时把它们迁过来（phone-calendar.js migrateAppointments，幂等）：
//    日历和这些会话在【同一个事务】里写（会话去掉 appointments）。只读标签页 / 写被拒时只在内存里合并着显示，不写（由能写的那个标签页迁）。
// ── 花钱 ── 这里没有任何发请求的代码；改 / 删事项、迁移都不会触发请求（触发只在 phone-auto.js 的检查里，按「已处理到」判断）。
//
// UI 模块之间有故意保留的循环依赖（phone-store.js ↔ 本文件）：顶层只放声明，从兄弟 ui 模块导入的函数只在函数体里调用。

import { store } from '../../store.js';
import { uid } from '../dom.js';
import { patchPhone } from '../state.js';
import { phoneMem, ensurePhoneLoaded, getSession, phoneWriteBlocked, phoneWriteGuard, existingCardIds, notifyPhoneChange } from './phone-store.js';
import { sessionKey } from '../../phone-backup.js';
import { normalizeSession } from '../../phone-data.js';
import { isGroupChat, isPrivateChat, groupTarget } from '../../phone-kind.js';
import { CAL_KEY, normalizeCalendar, migrateAppointments, addUserEvent, updateEvent, removeEvent, agendaView } from '../../phone-calendar.js';

/** 内存里的日历。别的模块只读它；改一律走下面的函数 */
export const calMem = {
    loaded: false,
    /** @type {{v: 1, events: Object[]}|null} 规范化过的 'phonecal'（含只在内存里合并的旧约定）；null = 没有事项 */
    record: null,
};

const listeners = new Set();
/** 订阅「日历变了」（读进来、写成功、恢复备份重读、角色在聊天里订了事项）。fn({what})：'load' | 'change' | 'reload'。返回取消订阅的函数 */
export function onCalendarChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(what) {
    for (const fn of listeners) { try { fn({ what }); } catch (e) { console.error(e); } }
    try { notifyPhoneChange('calendar'); } catch (e) { console.error(e); }
}

const guard = () => phoneWriteGuard();   // 三个 store 共用 phone-store.js 那一份（循环依赖：只在函数体里调用）

let loading = null;

/** 第一次用到时读进来（只读一次；恢复备份后 reloadCalendarFromStore 重读）。只读标签页也能读 */
export function ensureCalendarLoaded() {
    if (!loading) loading = loadCalendar().catch(e => { loading = null; throw e; });
    return loading;
}

/** 目录里的全部会话 id */
const sessionIds = () => Object.keys(phoneMem.index.sessions ?? {});

async function loadCalendar() {
    await ensurePhoneLoaded();
    let rec = normalizeCalendar(await store.get(CAL_KEY));
    // 旧的约定：哪些会话上还有（会话读进来就缓存在 phoneMem.sessions，自动检查本来也要读它们）
    const legacy = [];
    for (const id of sessionIds()) { const s = await getSession(id).catch(() => null); if (s?.appointments?.length) legacy.push(s); }
    if (legacy.length) {
        if (!phoneWriteBlocked()) {
            try { rec = await migrateNow(legacy.map(s => s.id)); } catch (e) {
                console.warn('[日历] 旧约定没迁成（这次只在内存里合并着显示）', e?.message ?? e);
                rec = migrateAppointments(rec, legacy, { newId: uid }).rec;
            }
        } else rec = migrateAppointments(rec, legacy, { newId: uid }).rec;
    }
    calMem.record = rec;
    calMem.loaded = true;
    emit('load');
}

/** 迁移的那一次写：日历 + 这些会话一个事务，事务里现读（幂等：会话上已经没有 appointments 的就不动）。返回写完的日历 */
async function migrateNow(ids) {
    let next = null, changed = [];
    await patchPhone([CAL_KEY, ...ids.map(sessionKey)], ([calRaw, ...raws]) => {
        changed = [];
        const sessions = raws.map((r, i) => (r && r.id === ids[i] ? normalizeSession(r) : null)).filter(Boolean);
        const cur = normalizeCalendar(calRaw);
        const m = migrateAppointments(cur, sessions, { newId: uid });
        next = m.rec;
        changed = m.sessions;
        if (!changed.length) return [];
        return [next ? { set: CAL_KEY, value: next } : { del: CAL_KEY }, ...changed.map(s => ({ set: sessionKey(s.id), value: s }))];
    });
    for (const s of changed) phoneMem.sessions.set(s.id, s);
    if (changed.length) console.info(`[日历] 把 ${changed.length} 个会话上的旧约定迁进了日历`);
    return next;
}

/** 恢复备份写完之后（phone-store.js reloadPhoneFromStore 调）：缓存作废、从存储重读 */
export async function reloadCalendarFromStore() {
    loading = null;
    calMem.loaded = false;
    calMem.record = null;
    await ensureCalendarLoaded();
    emit('reload');
}

/** phone-store.js 在别的事务里改了日历（角色在回复里订了事项、删好友连带删事项）：缓存换成写进去的那份 */
export function adoptCalendar(rec) {
    calMem.record = rec?.events?.length ? rec : null;
    emit('change');
}

/** 改日历：事务里现读、规范化，交给 fn（返回 {rec, ...} 或 {error}）。写成功才换缓存 */
async function mutate(fn) {
    guard();
    await ensureCalendarLoaded();
    let res = null;
    await patchPhone([CAL_KEY], ([raw]) => {
        res = fn(normalizeCalendar(raw));
        if (res.error) return [];
        return [res.rec ? { set: CAL_KEY, value: res.rec } : { del: CAL_KEY }];
    });
    if (res.error) throw new Error(res.error);
    calMem.record = res.rec ?? null;
    emit('change');
    return res;
}

/**
 * 加一个事项（Calendar 页的「+」）。draft = {what, at（毫秒）, who: 'all' | 卡 id[], rep?: {unit, n?} | null}。时间可以是过去（那就直接是已结束的记录）。
 * @returns {Promise<Object>} 存下的事项
 */
export async function addEvent(draft) {
    return (await mutate(rec => addUserEvent(rec, draft, { now: Date.now(), newId: uid }))).event;
}

/** 改一个事项（角色订的、用户加的都能改）。时间 / 重复改了 = 从现在起算（改到过去 = 已结束） */
export async function editEvent(id, draft) {
    return (await mutate(rec => updateEvent(rec, id, draft, { now: Date.now() }))).event;
}

/** 删一个事项 */
export function deleteEvent(id) {
    return mutate(rec => { const next = removeEvent(rec, id); return next === rec && !rec?.events?.some(e => e.id === id) ? { error: '这个事项已经不在了' } : { rec: next }; });
}

/** 全部事项（副本） */
export async function listEvents() {
    await ensureCalendarLoaded();
    return structuredClone(calMem.record?.events ?? []);
}

/** 一个事项（副本）；不在了 = null */
export async function getEvent(id) {
    await ensureCalendarLoaded();
    const e = (calMem.record?.events ?? []).find(x => x.id === id);
    return e ? structuredClone(e) : null;
}

/** 好友（单聊、卡还在；同一张卡只算一次）：{cardId, sessionId}[]，「给谁」的选择列表用 */
export async function calendarFriends() {
    await ensurePhoneLoaded();
    const cards = await existingCardIds();
    const out = new Map();
    for (const [id, e] of Object.entries(phoneMem.index.sessions ?? {})) {
        const c = isPrivateChat(e) ? e.cards[0] : null;   // 群聊不算好友（2026-11-30；群另见 calendarGroups）
        if (c && cards.has(c) && !out.has(c)) out.set(c, id);
    }
    return [...out].map(([cardId, sessionId]) => ({ cardId, sessionId }));
}

/**
 * 群聊（2026-11-30，types.js「群聊」）：「给谁」里能选的群——还有至少一个成员的卡在的群。{target: 'g:<会话 id>', sessionId}[]。
 * 「所有好友」不包含群（用户定的），群要单独勾。
 */
export async function calendarGroups() {
    await ensurePhoneLoaded();
    const cards = await existingCardIds();
    return Object.entries(phoneMem.index.sessions ?? {}).filter(([, e]) => isGroupChat(e) && (e.cards ?? []).some(c => cards.has(c)))
        .map(([sessionId]) => ({ target: groupTarget(sessionId), sessionId }));
}

/** Calendar 页的议程（phone-calendar.js agendaView）：{upcoming, ended}。now 不给 = 现在 */
export async function calendarAgenda(now = Date.now()) {
    await ensureCalendarLoaded();
    const sessions = (await Promise.all(sessionIds().map(id => getSession(id).catch(() => null)))).filter(Boolean);
    return agendaView(structuredClone(calMem.record?.events ?? []), sessions, { now, cardIds: await existingCardIds() });
}
