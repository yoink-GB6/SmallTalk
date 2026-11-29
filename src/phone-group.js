// 群聊的纯逻辑（2026-11-30 拉群；契约 types.js 末尾「群聊」一节）。不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-group.test.mjs）。
//
// 核心想法（用户定的）：【群聊和私聊同构】——把一个群整体当成「一个会话」，像一个有好几重人格的人。
//   存储（还是 'phonechat:<id>'）、备份、发请求（phone-gen.js phoneReply）、拼装、主动消息、日历、换头像都走私聊同一条路，
//   区别只在：提示开头那段换成「群里有谁、各自是谁」，回复每行写成「名字：内容」，切气泡时按名字把气泡归到成员头上（PhoneMessage.from）。
//
// 只 import books.js（世界书条目怎么取，和 RP / 私聊同一个函数）和 phone-kind.js：phone-data / phone-reply / phone-prompt 都要 import 这里，反过来会成环。

import { entriesForCard } from './books.js';
import { isGroupChat } from './phone-kind.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';
const isNonEmptyStr = v => typeof v === 'string' && v !== '';

// ═══════════════════════════ 常量 ═══════════════════════════

/** 建群时至少选几个好友 */
export const GROUP_MIN_MEMBERS = 2;
/** 一个群最多几个成员（不算用户自己）：九宫格头像正好放满 */
export const GROUP_MAX_MEMBERS = 9;
/** 群名最长几个字（按码点，一行） */
export const GROUP_NAME_MAX = 40;
/** 「没勾的世界书条目」最多记多少个（防坏数据；正常一个群几十上百条） */
export const GROUP_WI_KEYS_MAX = 5000;
/** 群消息并进成员私聊的时间线时，每条最长几个字（按码点；群里是短消息，超长的多半是粘贴进来的） */
export const GROUP_EVENT_TEXT_MAX = 300;
/** 群消息事件行的开头（「[群聊 周末小队] 阿明：好啊」）；私聊回复里模型照抄这种行时丢掉（phone-reply.js） */
export const GROUP_EVENT_PREFIX = '[群聊';
/** 群里一次回复最多几条：预设的 maxBubbles × 2，但不超过 12（预设 maxBubbles 的上限）——几个人一起说，比一个人多一些 */
export const groupMaxBubbles = maxBubbles => Math.min(12, Math.max(1, (Number(maxBubbles) || 5) * 2));

// ═══════════════════════════ 规范化 ═══════════════════════════

const oneLine = (v, max) => (isStr(v) ? Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim() : '');
/** 群名：压成一行、去首尾空白、最长 GROUP_NAME_MAX 字；空 = ''（不写） */
export const cleanGroupName = v => oneLine(v, GROUP_NAME_MAX);

const uniqStrs = (list, max) => [...new Set(Array.isArray(list) ? list.filter(isNonEmptyStr) : [])].slice(0, max);

/**
 * PhoneSession.group 的规范化（读档、恢复都走 phone-data.js normalizeSession）：
 *   不是对象 = 不是群（null）。name：cleanGroupName，空不写。
 *   noDesc（不进提示的成员描述，卡 id）：只留现在还是成员的（移除成员时顺手失效）；空不写。
 *   noWi（没勾的世界书条目的「来源钥匙」，见 worldItems）：去重、去空、最多 GROUP_WI_KEYS_MAX 个；指向已经不存在的条目也留着（无害：只是匹配不到）；空不写。
 * 不认识的字段原样保留（以后的版本加的），只挡 __proto__ 之类。
 * @param {any} g
 * @param {string[]} cards   这个会话的成员（已规范化）
 * @returns {{name?: string, noDesc?: string[], noWi?: string[]}|null}
 */
export function normalizeGroup(g, cards) {
    if (!isObj(g)) return null;
    const out = {};
    for (const [k, v] of Object.entries(g)) {
        if (k === 'name' || k === 'noDesc' || k === 'noWi' || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        out[k] = v;
    }
    const name = cleanGroupName(g.name);
    if (name) out.name = name;
    const members = new Set(cards);
    const noDesc = uniqStrs(g.noDesc, GROUP_MAX_MEMBERS * 4).filter(id => members.has(id));
    if (noDesc.length) out.noDesc = noDesc;
    const noWi = uniqStrs(g.noWi, GROUP_WI_KEYS_MAX);
    if (noWi.length) out.noWi = noWi;
    return out;
}

// ═══════════════════════════ 名字 ═══════════════════════════

/**
 * 成员在群里的「名字」（提示里、回复的「名字：」、历史里都用它）：卡名；没名字 = 「成员」。
 * 重名（两张卡都叫「阿明」）：按成员顺序，第二个起加「（2）」「（3）」——模型才分得清是谁说的，认说话人时也不会撞。
 * @param {{id: string, name?: string}[]} members   按群里的顺序
 * @returns {Map<string, string>}  卡 id → 名字
 */
export function memberLabels(members) {
    const out = new Map(), used = new Map();
    for (const m of Array.isArray(members) ? members : []) {
        if (!m || !isNonEmptyStr(m.id) || out.has(m.id)) continue;
        const base = oneLine(m.name, 60) || '成员';
        const n = (used.get(base) ?? 0) + 1;
        used.set(base, n);
        let label = n === 1 ? base : `${base}（${n}）`;
        while ([...out.values()].includes(label)) label += '′';
        out.set(m.id, label);
    }
    return out;
}

/** 发给模型的群名：群名，没起 = 成员名字用顿号连起来（{{char}} 在群里也替成它，见 types.js「群聊」） */
export function groupPromptName(session, labels) {
    const n = cleanGroupName(session?.group?.name);
    return n || [...(labels?.values?.() ?? [])].join('、') || '群聊';
}

/**
 * 界面上显示的群名（列表、标题栏、通知、日历、收藏）：群名 > 成员名字拼起来 > 「群聊」。
 * 群【没有备注名】（2026-11-30 用户补充：群只有一个名字，就是群名，进提示、界面也显示它；备注名只给私聊）——会话上就算有 title 也不看。
 * @param {{group?: {name?: string}|true, gname?: string, cards?: string[]}} s   会话或目录条目（目录条目上群名在 gname）
 * @param {(id: string) => string|undefined} nameOf   卡 id → 卡名
 */
export function groupDisplayName(s, nameOf) {
    const n = isObj(s?.group) ? cleanGroupName(s.group.name) : cleanGroupName(s?.gname);
    if (n) return n;
    const names = (Array.isArray(s?.cards) ? s.cards : []).map(id => nameOf?.(id)).filter(Boolean);
    return names.length ? names.join('、') : '群聊';
}

// ═══════════════════════════ 世界书条目：逐成员取、去重、勾选 ═══════════════════════════

/** 键排好序的 JSON（判「内容完全相同」用） */
const canon = v => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));
/** 条目的「内容」：去掉 uid（编号）、book（来自哪本，我们加的显示字段）、displayIndex（酒馆的显示顺序）之后的全部字段 */
export function entryContentSig(e) {
    if (!isObj(e)) return '';
    const { uid: _u, book: _b, displayIndex: _d, ...rest } = e;
    return canon(rest);
}

/**
 * 群里能用到的全部世界书条目，去重后的列表（建群的勾选页、群设定页、每次发请求都用它）。
 * 逐个成员调 books.js entriesForCard(卡, 卡 id, 额外世界书)——和 RP、私聊同一条规则（卡自带的那本看整本开关，额外的书看启用和范围 / 绑定）。
 * 每个条目一把「来源钥匙」：卡自带的 = 'c:<卡 id>:<uid>'，额外世界书里的 = 'b:<书名>:<uid>'（uid 不是数字时用它在数组里的位置 '#i'）。
 * 去重（用户定的「同一本书的同一条，或内容完全相同」）：先按来源钥匙（一本「对所有聊天生效」的书，每个成员都会取到同一条）；
 *   再按内容（entryContentSig 相同 = 两张卡里抄的同一份设定）。并起来的那一项记着它的全部钥匙（keys），勾掉时全部记进 noWi。
 * 顺序：按成员顺序、各自的条目顺序，第一次出现的位置。
 * @param {{id: string, card: Object|null}[]} members
 * @param {Object[]} books   state.books
 * @returns {{keys: string[], entry: Object, sources: {cardId: string, book?: string}[]}[]}
 */
export function worldItems(members, books) {
    const items = [], byKey = new Map(), bySig = new Map();
    for (const m of Array.isArray(members) ? members : []) {
        if (!m?.card || !isNonEmptyStr(m.id)) continue;
        const own = new Set(Array.isArray(m.card.worldEntries) ? m.card.worldEntries : []);
        const ownIdx = new Map((Array.isArray(m.card.worldEntries) ? m.card.worldEntries : []).map((e, i) => [e, i]));
        const bookIdx = new Map();
        for (const b of Array.isArray(books) ? books : []) (Array.isArray(b?.entries) ? b.entries : []).forEach((e, i) => bookIdx.set(e, { name: b.name, i }));
        for (const e of entriesForCard(m.card, m.id, books)) {
            if (!isObj(e)) continue;
            const uid = Number.isFinite(e.uid) ? String(e.uid) : null;
            let key, src;
            if (own.has(e)) { key = `c:${m.id}:${uid ?? `#${ownIdx.get(e)}`}`; src = { cardId: m.id }; }
            else { const bi = bookIdx.get(e); key = `b:${bi?.name ?? e.book ?? ''}:${uid ?? `#${bi?.i ?? 0}`}`; src = { cardId: m.id, book: bi?.name ?? e.book ?? '' }; }
            let it = byKey.get(key);
            if (!it) {
                const sig = entryContentSig(e);
                it = bySig.get(sig);
                if (!it) { it = { keys: [], entry: e, sources: [] }; items.push(it); bySig.set(sig, it); }
                it.keys.push(key);
                byKey.set(key, it);
            }
            if (!it.sources.some(x => x.cardId === src.cardId && x.book === src.book)) it.sources.push(src);
        }
    }
    return items;
}

/** 这一项被勾掉了吗（它的任何一把钥匙在 noWi 里） */
export const itemOff = (item, noWi) => { const off = noWi instanceof Set ? noWi : new Set(noWi ?? []); return item.keys.some(k => off.has(k)); };

/** 这次参与扫描的条目 = 去重后、没被勾掉的（条目的行为和私聊完全一样：照常按关键词触发、深度位置照旧） */
export function selectedWorldEntries(items, noWi) {
    const off = new Set(noWi ?? []);
    return (items ?? []).filter(it => !itemOff(it, off)).map(it => it.entry);
}

/** 勾选页上一项的标题：条目标题（comment），没有就取正文前 30 字 */
export function itemLabel(item) {
    const c = oneLine(item?.entry?.comment, 60);
    if (c) return c;
    const t = Array.from(oneLine(item?.entry?.content, 200));
    return t.length ? (t.length > 30 ? `${t.slice(0, 30).join('')}…` : t.join('')) : '（空条目）';
}

// ═══════════════════════════ 回复：认说话人 ═══════════════════════════

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 一行开头是不是「名字：」（全角半角冒号都认；名字可以被 ** ** 或【】包着；冒号前后可以有空白）。
 * 名字按长度从长到短试（「阿明哥」不会被认成「阿明」；名字里带冒号的「Re:Zero」也能整个认出来）。
 * 只认当前成员的名字（labels 的值）；userName：模型替用户说话的行（「对方：……」）→ {user: true}（调用方丢掉这一行）。
 * @param {string} line
 * @param {{id: string, label: string}[]} members
 * @param {string} [userName]
 * @returns {{id?: string, user?: true, rest: string}|null}
 */
export function speakerOf(line, members, userName) {
    const s = String(line ?? '').trim();
    const cands = [...(members ?? []).map(m => ({ id: m.id, label: m.label })), ...(isNonEmptyStr(userName) ? [{ user: true, label: userName }] : [])]
        .filter(c => isNonEmptyStr(c.label)).sort((a, b) => b.label.length - a.label.length);
    for (const c of cands) {
        const re = new RegExp(`^(?:\\*\\*|【)?\\s*${esc(c.label)}\\s*(?:\\*\\*|】)?\\s*[:：]\\s*`);
        const m = re.exec(s);
        if (!m) continue;
        // 成员优先：用户和某个成员同名时，上面排序后成员在前（同长度时 sort 稳定，成员先放进去）
        return c.user ? { user: true, rest: s.slice(m[0].length) } : { id: c.id, rest: s.slice(m[0].length) };
    }
    return null;
}

// ═══════════════════════════ 提示里的固定文字 ═══════════════════════════

/**
 * 群聊第一条 system 的开头（代替私聊里聊天预设的 system 那段；预设的 system 是照「你是{{char}}」写的，群里不适用）。
 * 【同一个群、设定不变时逐字节一样】（提示缓存）：只由群名、成员名字、勾了的描述、「我」的介绍、群头像的描述决定。
 * @param {{name: string, labels: string[], userName: string}} o
 */
export function groupIntroText({ name, labels, userName }) {
    // 群名（2026-11-30 用户补充）：让群里的角色知道群现在叫什么；改名后之后的请求用新名字（改名那一次前缀断一次）。没起群名就不写名字这句
    const n = cleanGroupName(name);
    return `这是手机聊天软件里的一个群聊。${n ? `这个群聊现在叫「${n}」。` : ''}群里除了${userName}，还有：${labels.join('、')}。\n`
        + '你同时扮演这几位群成员，按各自的设定、身份、性格和经历说话；每个人只知道自己设定里该知道的事，'
        + '设定里不懂的领域就像真人一样说不知道、不确定，或者凭印象随口说两句，不要给出超出角色水平的专业完整回答。';
}

/** 群头像的描述（角色们用标记换过群头像、写了描述时才有）：接在开头那段后面一行 */
export const groupAvatarLine = desc => `现在的群头像：${desc}`;

/**
 * 群里「怎么回」（代替私聊的 preset.format：那段写着「不在前面写名字」，和群里的格式正相反）。
 * 例子里用第一个成员的名字（成员变了它才变）。
 * @param {number} max   一次最多几条（groupMaxBubbles）
 * @param {string} example   第一个成员的名字
 * @param {string} userName
 */
export function groupFormatText(max, example, userName) {
    return `像真人在群里发消息那样回：口语、简短、自然。每条消息单独占一行，开头写说话人的名字和冒号，比如「${example}：好啊」。`
        + `这一轮谁想说就谁说，不用每个人都说，一个人也可以连着发几条；所有人加起来一次最多 ${max} 条。`
        + '发表情、发图片这类单独一行的标记，前面也照样写说话人的名字。\n'
        + `不写动作、神态、心理描写和旁白，不加引号，不替${userName}说话。\n`
        + '只输出聊天消息本身：不要状态栏，不要 <details>、<summary> 之类的任何标签，不要代码块、反引号、标题、列表、格式说明或任何聊天之外的内容，即使角色设定里要求了这些格式也不要。';
}

// ═══════════════════════════ 群消息并进成员的私聊 ═══════════════════════════

/**
 * 某个成员（viewer）和用户私聊时，要并进它时间线的群消息（用户定的：「群里聊的内容，成员在和用户私聊时知道」）。
 * 只看它【现在】是成员的那些群；每条群消息（不算 system 灰字）一条事件：
 *   「[群聊 <群名>] <谁>：<内容>」——谁 = 它自己 →「我」；用户 → 发给模型的「我」的名字（profile.name，没有是「对方」）；别的成员 → 卡名（没有 = 「一位群成员」）。
 * 【事件的文字只由这条消息本身决定】（同朋友圈事件）：新消息是新的一行，旧的一行不变，私聊的历史前缀稳定。群改名会让这些行一起变（和删帖一样，是唯一会改历史的情况）。
 * 内容压成一行、最长 GROUP_EVENT_TEXT_MAX 字；图片 / 表情 / 搜图按原文（「[图片]」「[表情:名字]」「[图片:关键词]」），图不发。
 * 返回按时间排好；条数上限由 phone-prompt.js 按「保留气泡数」裁（和私聊自己的气泡分开计数）。反过来私聊的内容不进群（群的请求根本不调这里）。
 * @param {Object[]} groups   规范化过的群会话
 * @param {string} viewer     这个成员的卡 id
 * @param {{userName: string, names?: Map<string, string>, groupName: (s: Object) => string}} o
 * @returns {{at: number, text: string}[]}
 */
export function groupEvents(groups, viewer, { userName, names = new Map(), groupName }) {
    const out = [];
    let k = 0;
    for (const g of Array.isArray(groups) ? groups : []) {
        if (!isGroupChat(g) || !g.cards?.includes(viewer)) continue;
        const gname = groupName(g);
        for (const m of g.messages ?? []) {
            if (m.role !== 'user' && m.role !== 'assistant') continue;
            const who = m.role === 'user' ? (userName || '对方') : (m.from || g.cards[0]) === viewer ? '我' : (names.get(m.from || g.cards[0]) || '一位群成员');
            const text = Array.from(String(m.content ?? '').replace(/\s+/g, ' ').trim()).slice(0, GROUP_EVENT_TEXT_MAX).join('');
            if (!text) continue;
            out.push({ at: Number.isFinite(m.at) ? m.at : 0, k: k++, text: `${GROUP_EVENT_PREFIX} ${gname}] ${who}：${text}` });
        }
    }
    return out.sort((a, b) => a.at - b.at || a.k - b.k).map(({ at, text }) => ({ at, text }));
}

/** 私聊回复里模型照抄的群消息事件行（「[群聊 周末小队] 我：……」）：不变成气泡 */
export const isGroupEchoLine = line => isStr(line) && line.trim().startsWith(GROUP_EVENT_PREFIX + ' ');

// ═══════════════════════════ 群头像：九宫格 ═══════════════════════════

/**
 * 九宫格（默认群头像）用哪些头像：成员按群里的顺序取前 9 个；每个用它在私聊里的聊天头像（有的话），否则卡的头像，都没有就画名字的第一个字。
 * 群有自己的聊天头像（角色们用标记换的，PhoneSession.chatAvatar）时不用九宫格——那是调用方的事，这里只算九宫格。
 * @param {string[]} memberIds
 * @param {{privateAvatar?: Map<string, string>, cardAvatar?: Map<string, string>, names?: Map<string, string>}} o
 *   privateAvatar：卡 id → 它私聊会话的聊天头像图片 id；cardAvatar：卡 id → 卡头像的 data URL
 * @returns {{cardId: string, img?: string, url?: string, name: string}[]}
 */
export function gridAvatarSources(memberIds, { privateAvatar = new Map(), cardAvatar = new Map(), names = new Map() } = {}) {
    return (Array.isArray(memberIds) ? memberIds : []).filter(isNonEmptyStr).slice(0, GROUP_MAX_MEMBERS).map(id => {
        const o = { cardId: id, name: names.get(id) || '?' };
        if (privateAvatar.get(id)) o.img = privateAvatar.get(id);
        if (cardAvatar.get(id)) o.url = cardAvatar.get(id);
        return o;
    });
}

/**
 * 九宫格的排法（微信那样）：1 个 = 占满；2–4 个 = 两列；5–9 个 = 三列；最后一行不满时居中。坐标是 0–1 的比例（左上角 x, y 和边长 size）。
 * @param {number} n
 * @returns {{x: number, y: number, size: number}[]}
 */
export function gridLayout(n) {
    const count = Math.max(0, Math.min(GROUP_MAX_MEMBERS, Math.floor(n)));
    if (!count) return [];
    if (count === 1) return [{ x: 0, y: 0, size: 1 }];
    const cols = count <= 4 ? 2 : 3;
    const rows = Math.ceil(count / cols);
    const gap = 0.04;
    const size = (1 - gap * (cols + 1)) / cols;
    const top = (1 - (rows * size + (rows - 1) * gap)) / 2;
    const out = [];
    for (let i = 0; i < count; i++) {
        const r = Math.floor(i / cols), inRow = r === rows - 1 ? count - r * cols : cols;
        const left = (1 - (inRow * size + (inRow - 1) * gap)) / 2;
        out.push({ x: left + (i % cols) * (size + gap), y: top + r * (size + gap), size });
    }
    return out;
}

// ═══════════════════════════ 改成员 / 设定（纯函数，phone-store.js 在事务里调） ═══════════════════════════

/**
 * 加成员：只加还不是成员的；总数不超过 GROUP_MAX_MEMBERS（超了 = {error}）。新成员的描述默认勾着（不进 noDesc）。
 * @returns {{session: Object}|{error: string}}
 */
export function addGroupMembers(s, ids) {
    const add = uniqStrs(ids, GROUP_MAX_MEMBERS * 2).filter(id => !s.cards.includes(id));
    if (!add.length) return { session: s };
    if (s.cards.length + add.length > GROUP_MAX_MEMBERS) return { error: `一个群最多 ${GROUP_MAX_MEMBERS} 个成员` };
    return { session: { ...s, cards: [...s.cards, ...add] } };
}

/**
 * 移除一个成员：它以前说过的话留着（气泡上的 from 不动，界面照常显示它的名字和头像）。noDesc 里的它一起去掉。
 * 移到一个都不剩由调用方先确认、改成删群（这里返回 cards 为空的会话，phone-store.js 据此删群）。
 */
export function removeGroupMember(s, cardId) {
    if (!s.cards.includes(cardId)) return s;
    const cards = s.cards.filter(id => id !== cardId);
    return { ...s, cards, group: normalizeGroup(s.group, cards) ?? {} };
}

/**
 * 改群设定（群设定页）：name（'' = 去掉，显示成员名字）、noDesc（不进提示的成员描述）、noWi（没勾的世界书条目的钥匙）。给了哪个改哪个。
 * 不动 updatedAt（不算「消息变了」）。没变 = 原对象。
 */
export function setGroupSettings(s, patch) {
    const g = { ...(s.group ?? {}) };
    if ('name' in patch) g.name = patch.name;
    if ('noDesc' in patch) g.noDesc = patch.noDesc;
    if ('noWi' in patch) g.noWi = patch.noWi;
    const next = normalizeGroup(g, s.cards) ?? {};
    return canon(next) === canon(s.group ?? {}) ? s : { ...s, group: next };
}
