// Chats 栏顶上的搜索栏：搜所有会话的消息内容（只读，不发任何请求，不写任何东西）。
//
// 数据：会话消息不都在内存里（目录只有摘要），按需用 phone-store.js getSession 读——它读过就放进 phoneMem.sessions，
// 所以第一次搜索时把所有会话读一遍，之后每敲一个字都只是在内存里过一遍（本模块再留一份 loaded，退出搜索就丢）。
// 匹配逻辑在 src/phone-find.js（纯函数）；这里只管界面。命中的文字一律用文本节点 / <mark> 拆开显示，不拼 HTML。
//
// 状态：搜索词不空 = 「搜索状态」，会话列表藏起来、结果显示出来。点一条结果进会话后（会话栏盖在上面），
// 搜索词和结果都留着，从会话后退回来还在；后退键把「搜索状态」算一层（chat-app.js chatLayers 里 id 'find'，
// 在会话那层的下面），后退 = exitFind()：清掉词回会话列表。后退处理里不 pushState（层栈自己管）。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h } from '../../dom.js';
import { phoneNavChanged } from '../phone.js';
import { listSessions, getSession, phoneMem } from '../phone-store.js';
import { findInSessions, findContacts, FIND_LIMIT } from '../../../phone-find.js';
import { followsRealTime } from '../../../phone-data.js';
import { avatarEl, cardInfo, cardInfoCached, listTime, chatName, chatAvatarUrl } from './chat-ui.js';

const DEBOUNCE = 200;

let ctxRef = null;
let input = null, clearBtn = null, resultsBox = null, listRef = null;
let keyword = '';          // 已经在用的（trim 过的）关键词
let timer = 0;
let seq = 0;               // 旧的一次搜索晚到时丢掉
let loaded = null;         // Promise<{sessions, entries, cards}>：这次搜索期间的缓存

/** 现在是不是在搜索状态（词不空；会话列表藏着） */
export const findActive = () => keyword !== '';

/** 建搜索栏和结果区；list = 会话列表的节点（搜索时藏起来） */
export function buildFind(ctx, list) {
    ctxRef = ctx;
    listRef = list;
    input = h('input', {
        type: 'search', class: 'ph-me-input ph-find-input', 'data-fk': 'chat-find-input', placeholder: '搜索', 'aria-label': '搜索聊天内容',
        autocomplete: 'off', enterkeyhint: 'search',
        oninput: schedule,
        onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); run(); } },
    });
    clearBtn = h('button', { type: 'button', class: 'btn ph-find-clear', 'data-fk': 'chat-find-clear', 'aria-label': '清空搜索', hidden: true, onclick: () => exitFind() }, '取消');
    resultsBox = h('div', { class: 'ph-find-results', 'data-fk': 'chat-find-results', hidden: true });
    const bar = h('div', { class: 'ph-find-bar' }, input, clearBtn);
    return { bar, results: resultsBox };
}

function schedule() {
    clearTimeout(timer);
    clearBtn.hidden = input.value === '';
    timer = setTimeout(run, DEBOUNCE);
}

/** 清掉搜索词、回会话列表（后退键 / 取消 / 切栏 / 回桌面） */
export function exitFind() {
    if (!input) return;
    clearTimeout(timer);
    seq++;
    const was = keyword !== '';
    input.value = '';
    keyword = '';
    loaded = null;
    clearBtn.hidden = true;
    resultsBox.hidden = true;
    resultsBox.replaceChildren();
    listRef.hidden = false;
    if (was) phoneNavChanged();
}

async function load() {
    const entries = await listSessions();
    let cards = cardInfoCached();
    if (entries.some(s => !s.locked && (s.cards ?? []).some(id => id && !cards.has(id)))) cards = await cardInfo({ fresh: true }).catch(() => cards);
    const sessions = (await Promise.all(entries.map(e => getSession(e.id).catch(() => null)))).filter(Boolean);
    return { sessions, entries, cards };
}

async function run() {
    const k = input.value.trim();
    const n = ++seq;
    if (k === '') { exitFind(); return; }
    const was = keyword !== '';
    keyword = k;
    if (!was) phoneNavChanged();       // 进入搜索状态：多一层
    if (!loaded) loaded = load();
    let data;
    try { data = await loaded; } catch (e) { if (n === seq) paint([h('p', { class: 'ph-chat-hint' }, '读不出会话：' + (e?.message ?? e))]); return; }
    if (n !== seq) return;
    const { sessions, entries, cards } = data;
    const nameOf = new Map(entries.map(e => [e.id, chatName(e, cards)]));
    const named = sessions.map(s => ({ id: s.id, name: nameOf.get(s.id) ?? '', messages: s.messages }));
    const { hits, more } = findInSessions(named, k, FIND_LIMIT);
    const contacts = findContacts(entries.map(e => ({ id: e.id, name: nameOf.get(e.id) })), k);
    // 要显示头像的会话：联系人命中的 + 有命中消息的
    const need = [...new Set([...contacts, ...hits.map(x => x.sessionId)])];
    const entryOf = new Map(entries.map(e => [e.id, e]));
    const avs = new Map(await Promise.all(need.map(async id => {
        const e = entryOf.get(id);
        return [id, e && !e.locked ? await chatAvatarUrl(e, cards).catch(() => '') : ''];
    })));
    if (n !== seq) return;
    const sessionById = new Map(sessions.map(s => [s.id, s]));
    const now = new Date();
    const nodes = [];
    if (contacts.length) {
        nodes.push(h('div', { class: 'ph-find-group', 'data-fk': 'chat-find-contacts' }, '联系人'));
        for (const id of contacts) {
            const name = nameOf.get(id);
            nodes.push(h('button', { type: 'button', class: 'ph-chat-row ph-find-contact', 'data-fk': `chat-find-contact:${id}`, 'data-session': id,
                onclick: () => ctxRef.openSession(id) },
                avatarEl(avs.get(id), name), h('span', { class: 'ph-chat-row-main' }, h('b', { class: 'ph-chat-row-name' }, name))));
        }
    }
    // 命中按会话分组：组的先后 = 组里最新一条的先后
    const groups = new Map();
    for (const x of hits) { if (!groups.has(x.sessionId)) groups.set(x.sessionId, []); groups.get(x.sessionId).push(x); }
    for (const [id, list] of groups) {
        const name = nameOf.get(id);
        const s = sessionById.get(id);
        const showTime = followsRealTime(phoneMem.record, s);   // 这个会话的聊天预设不跟随现实时间（2026-12-15）：命中行不写时间，同 Chats 列表
        nodes.push(h('div', { class: 'ph-find-group', 'data-fk': `chat-find-group:${id}` }, avatarEl(avs.get(id), name), h('b', null, name)));
        for (const x of list) {
            // 匿名期间的消息（2026-12-17，PhoneMessage.anon）：只显示代号（自己发的也是，同聊天室里）
            const who = x.msg.anon ? x.msg.anon : x.msg.role === 'user' ? '我' : ((s?.group && x.msg.from && cards.get(x.msg.from)?.name) || name);
            nodes.push(h('button', { type: 'button', class: 'ph-chat-row ph-find-hit', 'data-fk': `chat-find-hit:${id}:${x.index}`, 'data-session': id, 'data-index': String(x.index),
                onclick: () => ctxRef.openSession(id, x.index) },
                h('span', { class: 'ph-chat-row-main' },
                    h('span', { class: 'ph-chat-row-top' }, h('span', { class: 'ph-chat-row-name' }, who), h('span', { class: 'ph-chat-row-time' }, showTime ? listTime(x.msg.at, now) : '')),
                    h('span', { class: 'ph-find-snippet' }, x.ex.before, h('mark', null, x.ex.hit), x.ex.after))));
        }
    }
    if (more) nodes.push(h('p', { class: 'ph-chat-hint', 'data-fk': 'chat-find-more' }, '还有更多，换个更具体的词。'));
    if (!nodes.length) nodes.push(h('p', { class: 'ph-chat-hint', 'data-fk': 'chat-find-none' }, '没有找到相关的聊天内容。'));
    paint(nodes);
}

function paint(nodes) {
    listRef.hidden = true;
    resultsBox.hidden = false;
    resultsBox.replaceChildren(...nodes);
}
