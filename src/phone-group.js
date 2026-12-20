// 群聊的纯逻辑（2026-11-30 拉群；契约 types.js 末尾「群聊」一节）。不碰 DOM / IndexedDB / 网络，Node 里可测（test/phone-group.test.mjs）。
//
// 核心想法（用户定的）：【群聊和私聊同构】——把一个群整体当成「一个会话」，像一个有好几重人格的人。
//   存储（还是 'phonechat:<id>'）、备份、发请求（phone-gen.js phoneReply）、拼装、主动消息、日历、换头像都走私聊同一条路，
//   区别只在：提示开头那段换成「群里有谁、各自是谁」，回复每行写成「名字：内容」，切气泡时按名字把气泡归到成员头上（PhoneMessage.from）。
//
// 只 import books.js（世界书条目怎么取，和 RP / 私聊同一个函数）和 phone-kind.js：phone-data / phone-reply / phone-prompt 都要 import 这里，反过来会成环。

import { entriesForCard } from './books.js';
import { isGroupChat, isPrivateChat } from './phone-kind.js';
import { FORWARD_TOKEN } from './phone-forward.js';
import { escapeRegExp } from './util-small.js';
import { normalizeAnonRound } from './phone-anon.js';   // 群聊匿名（2026-12-17）：group.anon 的规范化（phone-anon.js 是叶子，不 import 这里）

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';
const isNonEmptyStr = v => typeof v === 'string' && v !== '';

// ═══════════════════════════ 常量 ═══════════════════════════

/** 建群时至少选几个成员（好友或没加好友的卡都算，2026-12-03） */
export const GROUP_MIN_MEMBERS = 2;
/** 一个群最多几个成员（不算用户自己）：九宫格头像正好放满 */
export const GROUP_MAX_MEMBERS = 9;
/** 群名最长几个字（按码点，一行） */
export const GROUP_NAME_MAX = 40;
/** 「没勾的世界书条目」最多记多少个（防坏数据；正常一个群几十上百条） */
export const GROUP_WI_KEYS_MAX = 5000;
/** 一个成员在群里的「在群区间」最多记几段（进出进出……；防坏数据） */
export const GROUP_SPANS_MAX = 20;
/** 群消息并进成员私聊的时间线时，每条最长几个字（按码点；群里是短消息，超长的多半是粘贴进来的） */
export const GROUP_EVENT_TEXT_MAX = 300;
/** 群消息事件行的开头（「[群聊 周末小队] 阿明：好啊」）；私聊回复里模型照抄这种行时丢掉（phone-reply.js） */
export const GROUP_EVENT_PREFIX = '[群聊';
/** 群里一次回复最多几条：预设的 maxBubbles × 2——几个人一起说，比一个人多一些。2026-12-15 起不再封顶 12（预设的 maxBubbles 上限也放开了）；null（预设没填 = 不限）原样返回 null */
export const groupMaxBubbles = maxBubbles => maxBubbles === null ? null : Math.max(1, (Number(maxBubbles) || 5) * 2);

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
        if (k === 'name' || k === 'noDesc' || k === 'noWi' || k === 'spans' || k === 'anon' || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        out[k] = v;
    }
    const name = cleanGroupName(g.name);
    if (name) out.name = name;
    // 匿名（2026-12-17，phone-anon.js）：这一轮的对照表，只在匿名开着时有；坏了 = 当没开（不写）
    const anon = normalizeAnonRound(g.anon);
    if (anon) out.anon = anon;
    const members = new Set(cards);
    const noDesc = uniqStrs(g.noDesc, GROUP_MAX_MEMBERS * 4).filter(id => members.has(id));
    if (noDesc.length) out.noDesc = noDesc;
    const noWi = uniqStrs(g.noWi, GROUP_WI_KEYS_MAX);
    if (noWi.length) out.noWi = noWi;
    const spans = cleanSpans(g.spans);
    if (spans) out.spans = spans;
    return out;
}

// ═══════════════════════════ 成员「在群区间」（2026-11-30：成员只知道自己在群里期间的消息） ═══════════════════════════

/**
 * PhoneSession.group.spans：{卡 id: [[加入, 离开|null], ...]}（毫秒；离开是 null = 现在还在群里）。
 * 【只记「不是从建群起一直在」的成员】：建群时的成员、没被动过的老群 = 没有这一项 = 从头到现在都在群里（memberSpans）。
 * 加人时新增一段 [now, null]；移人时把它最后那段（没有就补一段 [0, now]）合上；再加回来时再加一段。
 * 读入容错：不是对象 = 没有；每段两头必须是有限数字（离开可以是 null），其余的丢掉；每人最多 GROUP_SPANS_MAX 段（留最近的），最多 GROUP_MAX_MEMBERS × 4 个人；空不写。
 * @returns {Record<string, [number, number|null][]>|null}
 */
function cleanSpans(v) {
    if (!isObj(v)) return null;
    const out = {};
    for (const [id, list] of Object.entries(v).slice(0, GROUP_MAX_MEMBERS * 4)) {
        if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype' || !Array.isArray(list)) continue;
        const spans = list.filter(p => Array.isArray(p) && Number.isFinite(p[0]) && (p[1] === null || Number.isFinite(p[1]))).map(p => [p[0], p[1]]).slice(-GROUP_SPANS_MAX);
        if (spans.length) out[id] = spans;
    }
    return Object.keys(out).length ? out : null;
}

/**
 * 一个人在这个群里的「在群区间」。有记录（spans）按记录；没记录：现在是成员 = 一直在（[[0, null]]：消息的时间戳不会比 0 还早），不是成员 = 从没在 / 老版本移出的（[]）。
 * @param {{cards?: string[], group?: {spans?: Object}}} g
 * @param {string} cardId
 * @returns {[number, number|null][]}
 */
export function memberSpans(g, cardId) {
    const rec = g?.group?.spans?.[cardId];
    if (Array.isArray(rec) && rec.length) return rec;
    return Array.isArray(g?.cards) && g.cards.includes(cardId) ? [[0, null]] : [];
}

/** 这个时间点（毫秒）在不在某人的在群区间里：加入时刻（含）到离开时刻（不含）。时间不是有限数字（坏消息）按 0 算 */
export function inSpans(spans, at) {
    const t = Number.isFinite(at) ? at : 0;
    return spans.some(([from, to]) => t >= from && (to === null || t < to));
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

/**
 * 保存群设定时算新的「没勾的集合」（noWi / noDesc 共用）：新 = (旧 − 这次列表里出现过的全部钥匙) ∪ 这次勾掉的。
 * 为什么不能只取这次画出来的勾选框：以前取消过、但这次列表里没有的条目（那本书暂时停用 / 改了范围 / 解绑、成员的卡关了自带世界书、卡被删）保存后钥匙会丢，
 * 书恢复后条目就进了群的请求，违反「取消的永远不参与」。这次列表里没出现的，旧的取消状态原样保留。
 * @param {string[]} oldOff    旧的没勾钥匙
 * @param {string[]} shown     这次列表里出现的全部钥匙（勾着的和没勾的都算）
 * @param {string[]} nowOff    这次没勾的钥匙
 */
export function mergeOffKeys(oldOff, shown, nowOff) {
    const seen = new Set(shown ?? []);
    return [...new Set([...(oldOff ?? []).filter(k => !seen.has(k)), ...(nowOff ?? [])])];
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

// 正则转义用共用的 escapeRegExp（util-small.js；和 worldinfo.js escapeRegex、照酒馆 utils.js 同一套字符，含 / 和 -）
const esc = escapeRegExp;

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
    // userName 也可以是几个名字的数组（2026-12-17 群聊匿名：用户的真名 + 用户这一轮的代号，模型用哪个替用户说话都丢掉）
    const users = (Array.isArray(userName) ? userName : [userName]).filter(isNonEmptyStr);
    const cands = [...(members ?? []).map(m => ({ id: m.id, label: m.label })), ...users.map(label => ({ user: true, label }))]
        .filter(c => isNonEmptyStr(c.label)).sort((a, b) => b.label.length - a.label.length);
    for (const c of cands) {
        // 括号半角全角都认：重名的标签是「阿明（2）」，模型常写成半角的「阿明(2)：」
        const pat = esc(c.label).replace(/（/g, '[（(]').replace(/）/g, '[）)]');
        const re = new RegExp(`^(?:\\*\\*|【)?\\s*${pat}\\s*(?:\\*\\*|】)?\\s*[:：]\\s*`);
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
        + `这一轮谁有话谁说，不用每个人都说，一个人也可以连着发几条；发几条看这次想说多少，很多时候几条就够，${max === null ? '条数不限' : `所有人加起来最多 ${max} 条`}，不必发满，也不要为了凑数把一句话拆开。`
        + '发表情、发图片这类单独一行的标记，前面也照样写说话人的名字。\n'
        + `不写动作、神态、心理描写和旁白，不加引号，不替${userName}说话。\n`
        + '只输出聊天消息本身：不要状态栏，不要 <details>、<summary> 之类的任何标签，不要代码块、反引号、标题、列表、格式说明或任何聊天之外的内容，即使角色设定里要求了这些格式也不要。';
}

// ═══════════════════════════ 群消息并进成员的私聊 ═══════════════════════════

/**
 * 没起群名的群，在成员私聊事件行里的固定称呼（2026-11-30 复核后）：以前用「成员名字拼起来」，加人 / 移人 / 成员卡改名都会让所有旧行跟着变，打断私聊的提示缓存。
 * 现在：事件行开头第一个没名字的群是「[群聊]」，第二个起「[群聊 2]」「[群聊 3]」……（返回的是接在「群聊」后面的序号，第一个是 ''）按【建群顺序】（createdAt，一样时按会话 id）排；
 * 排的是手机里【全部】没名字的群（不看谁在不在里面），所以成员增减不会改任何一个称呼。
 * 仍然会改旧行的情况（如实写明）：给群起名 / 改名（那是用户在换称呼）；删掉一个更早建的没名字的群（后面的序号往前挪）。
 * @param {{id: string, createdAt?: string, group?: {name?: string}}[]} groups
 * @returns {Map<string, string>}  会话 id → 序号后缀（'' / '2' / '3'……，只含没名字的群）
 */
export function unnamedGroupLabels(groups) {
    const list = (Array.isArray(groups) ? groups : []).filter(g => isGroupChat(g) && isNonEmptyStr(g.id) && !cleanGroupName(g.group?.name))
        .sort((x, y) => String(x.createdAt ?? '') < String(y.createdAt ?? '') ? -1 : String(x.createdAt ?? '') > String(y.createdAt ?? '') ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
    return new Map(list.map((g, i) => [g.id, i === 0 ? '' : String(i + 1)]));
}

/**
 * 某个成员（viewer）和用户私聊时，要并进它时间线的群消息（用户定的：「群里聊的内容，成员在和用户私聊时知道」）。
 * 【成员只知道自己在群里期间的消息】（2026-11-30 复核后，像真实的群）：只取时间落在它「在群区间」（memberSpans）里的消息——
 *   新加进群的人看不到进群之前的；被移出后新消息看不到、但自己在群期间的那些还记得；移出又加回来，中间那段看不到。没有区间记录的老群 = 现成员从头就在。
 * 每条群消息（不算 system 灰字）一条事件：
 *   「[群聊 <群称呼>] <谁>：<内容>」——群称呼由 o.groupName(群) 给：群名；没起群名是固定的序号（'' / '2' / '3'，unnamedGroupLabels；'' 时整行是「[群聊] …」），不随成员变；
 *   谁 = 它自己 →「我」；用户 → 发给模型的「我」的名字（profile.name，没有是「对方」）；别的成员 → 卡名（没有 = 「一位群成员」）。
 * 【事件的文字只由这条消息本身决定】（同朋友圈事件）：新消息是新的一行，旧的一行不变，私聊的历史前缀稳定。
 *   会改旧行的情况（如实写明）：给群起名 / 改名；删掉更早建的没名字的群；说话人的卡改名或被删（行里的名字是现读卡名，卡没了变「一位群成员」）。
 *   加人 / 移人不会改旧行。
 * 内容压成一行、最长 GROUP_EVENT_TEXT_MAX 字；图片 / 表情 / 搜图按原文（「[图片]」「[表情:名字]」「[图片:关键词]」），图不发。
 * 返回按时间排好；条数上限由 phone-prompt.js 按「保留气泡数」裁（和私聊自己的气泡分开计数）。反过来私聊的内容不进群（群的请求根本不调这里）。
 * @param {Object[]} groups   规范化过的群会话
 * @param {string} viewer     这个成员的卡 id
 * @param {{userName: string, names?: Map<string, string>, groupName: (s: Object) => string, skipNoticeIds?: Set<string>}} o   skipNoticeIds：这些群通知消息 id 不写（私聊里已有它的那一份）
 * @returns {{at: number, text: string}[]}
 */
export function groupEvents(groups, viewer, { userName, names = new Map(), groupName, skipNoticeIds = null }) {
    const out = [];
    let k = 0;
    for (const g of Array.isArray(groups) ? groups : []) {
        if (!isGroupChat(g)) continue;
        const spans = memberSpans(g, viewer);
        if (!spans.length) continue;
        const gname = groupName(g);
        for (const m of g.messages ?? []) {
            // 群通知（2026-12-03）：和普通群消息一样按在群区间筛（被移出的人看得到自己被移出那条，之后的看不到——phone-store.js 让离开时刻 = 通知时间 + 1）。
            // 名字：它自己 =「我」，别的 = 卡名（没有 = 「一位群成员」）
            const nt = m.role === 'system' ? normalizeNotice(m.notice) : null;
            if (nt) {
                if (!inSpans(spans, m.at)) continue;
                if (skipNoticeIds?.has(m.id)) continue;   // 私聊里已经有这一条的那一份（notice.pv.src，见「通知被移出 / 加回的人」）：不重复写
                out.push({ at: Number.isFinite(m.at) ? m.at : 0, k: k++, text: `${GROUP_EVENT_PREFIX}${gname ? ` ${gname}` : ''}] ${noticePromptLine(nt, id => (id === viewer ? '我' : names.get(id) || '一位群成员'))}` });
                continue;
            }
            if (m.role !== 'user' && m.role !== 'assistant') continue;
            if (!inSpans(spans, m.at)) continue;
            const from = m.from || g.cards[0];
            // 匿名期间的消息（2026-12-17，PhoneMessage.anon）：成员私聊里看到的群消息也只有代号（它自己的话仍是「我」——它知道自己的代号）。没有 anon 的照旧
            const who = m.role === 'assistant' && from === viewer ? '我' : isNonEmptyStr(m.anon) ? m.anon : m.role === 'user' ? (userName || '对方') : (names.get(from) || '一位群成员');
            // 转发的聊天记录（2026-12-15，PhoneMessage.forward）：content 是空串，事件行里只写占位「[聊天记录]」（不展开：一行一件事，展开的全文只在群自己的请求里）
            const text = m.forward ? FORWARD_TOKEN : Array.from(String(m.content ?? '').replace(/\s+/g, ' ').trim()).slice(0, GROUP_EVENT_TEXT_MAX).join('');
            if (!text) continue;
            out.push({ at: Number.isFinite(m.at) ? m.at : 0, k: k++, text: `${GROUP_EVENT_PREFIX}${gname ? ` ${gname}` : ''}] ${who}：${text}` });
        }
    }
    return out.sort((a, b) => a.at - b.at || a.k - b.k).map(({ at, text }) => ({ at, text }));
}

/** 私聊回复里模型照抄的群消息事件行（「[群聊 周末小队] 我：……」）：不变成气泡 */
export const isGroupEchoLine = line => isStr(line) && /^\[群聊[ \]]/.test(line.trim());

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

// ═══════════════════════════ 建群 / 加人的候选名单 ═══════════════════════════

/**
 * 建群勾选页、群成员页「加人」的候选（2026-12-03 用户定的：【有卡但没加好友的也能拉进群】）。
 * 「是不是好友」不另存，永远现算：有它的私聊会话（目录里 isPrivateChat、cards[0] 是它）= 好友。群对象上不记好友标记——记了会过期（之后加好友 / 删好友都得回头改群）。
 * 没加好友的成员只存在于群里：没有私聊、不进朋友圈 / 私聊主动消息 / 日历「所有好友」——这些地方本来就只认私聊会话，所以不用改它们（见 docs/NOTES.md「群聊」）。
 * 顺序：好友在前（按目录顺序，同一张卡只算一次，sessionId 是第一个私聊）；没加好友的在后（按 cardIds 的顺序）。卡已经不在的不列。
 * @param {{sessions?: Record<string, Object>}} index   'phoneindex'
 * @param {Iterable<string>} cardIds   现在存储里有的卡 id
 * @returns {{cardId: string, sessionId: string|null, friend: boolean}[]}
 */
export function groupCandidateList(index, cardIds) {
    const cards = cardIds instanceof Set ? cardIds : new Set(cardIds ?? []);
    const friends = new Map();
    for (const [id, e] of Object.entries(isObj(index?.sessions) ? index.sessions : {})) {
        if (isPrivateChat(e) && cards.has(e.cards[0]) && !friends.has(e.cards[0])) friends.set(e.cards[0], id);
    }
    return [
        ...[...friends].map(([cardId, sessionId]) => ({ cardId, sessionId, friend: true })),
        ...[...cards].filter(id => isNonEmptyStr(id) && !friends.has(id)).map(cardId => ({ cardId, sessionId: null, friend: false })),
    ];
}

// ═══════════════════════════ 群通知条（2026-12-03） ═══════════════════════════
//
// 群里成员变动在聊天里留一条居中的小灰条（像微信）。存成一条 role 'system' 的消息，另带 notice = {kind, cards}：
//   kind  'join'（X 加入了群聊）| 'removed'（X 被移出群聊）| 'apply'（X 申请加入群聊）| 'left'（X 退出了群聊）；
//   cards 涉及的成员卡 id（一次操作加多个人合成一条）。
// 【显示文字和提示里那一行都由 kind + 现在的名字现拼】（noticeText），成员卡改名后跟着变；content 只是写入那一刻拼好的文字，
//   给不认识 notice 的旧版本页面显示用（旧页面把 system 行画成灰条、不发给模型——正好是这条该有的样子）。
// 这一版只有用户亲手做的两种会产生：加人 / 建群 → 'join'，移人 → 'removed'。'apply' / 'left' 是给以后「角色自己申请进群 / 退群」留的：
//   规范化、显示、拼提示都认，但现在没有任何代码写它们。
// 没有 notice 的 system 行（以后的「撤回」之类）照旧：显示、不发给模型。

/** 认识的通知种类和它们的文字（「X」后面那半句） */
export const NOTICE_KINDS = Object.freeze({ apply: '申请加入群聊', join: '加入了群聊', removed: '被移出群聊', left: '退出了群聊' });
/** 提示里通知那一行的开头（「[群通知] 阿明加入了群聊」） */
export const NOTICE_PREFIX = '[群通知]';

/**
 * PhoneMessage.notice 的规范化（phone-data.js normalizeMessages 调；只在 role 'system' 的消息上认）：
 *   不是对象 / kind 不认识 / cards 一个有效 id 都没有 → null（字段丢掉，这一行退回普通的灰字 system 行）。cards 去重、最多 GROUP_MAX_MEMBERS × 2 个。
 * @returns {{kind: string, cards: string[]}|null}
 */
export function normalizeNotice(n) {
    if (!isObj(n) || !Object.hasOwn(NOTICE_KINDS, n.kind)) return null;
    const cards = uniqStrs(n.cards, GROUP_MAX_MEMBERS * 2);
    if (!cards.length) return null;
    // pv（2026-12-20，可选）：这是「写进这个成员私聊里的那一份」（见下面「通知被移出 / 加回的人」）：{name: 当时的群名（可以是 ''）, src: 群里那条通知的消息 id}
    const pv = isObj(n.pv) && isStr(n.pv.src) && n.pv.src ? { name: oneLine(n.pv.name, 60), src: String(n.pv.src).slice(0, 200) } : null;
    return pv ? { kind: n.kind, cards, pv } : { kind: n.kind, cards };
}

/** 这条消息是不是（认得出的）群通知 */
export const isNoticeMessage = m => m?.role === 'system' && !!normalizeNotice(m.notice);

/** 通知的文字：名字用顿号连起来 + 种类的半句（「阿明、阿花加入了群聊」）。名字空的换成「一位成员」。pv = 私聊里那一份（notice.pv）：改成「TA加入了群聊「群名」」 */
export function noticeText(kind, names, pv = null) {
    if (pv) return privateNoticeText(kind, pv.name, 'TA');
    const who = (Array.isArray(names) ? names : []).map(x => oneLine(x, 60) || '一位成员').join('、') || '一位成员';
    return `${who}${NOTICE_KINDS[kind] ?? ''}`;
}

// ═══════════════════════════ 通知被移出 / 加回的人（2026-12-20） ═══════════════════════════
//
// 角色被移出群（手动移人、演绎里的 [踢出] / [退群]）或被加回群（手动加人、[拉进群]），要在【它和用户的私聊会话】里也得到一条通知条，
// 它才知道自己被丢出去了 / 被拉回来了。做法：复用群通知这一种消息（role 'system' + notice），只多一个可选字段 notice.pv = {name, src}（见 normalizeNotice）：
//   · 显示：「TA被移出了群聊「群名」」（用户看；名字现拼，群名是写入那一刻的快照，改群名不改旧行，同提示缓存的规矩）；
//   · 发给模型：私聊历史里一行「[群通知] 我被移出了群聊「群名」」（第一人称，同 groupEvents 里它自己是「我」）；
//   · 只写进【已有的】私聊会话，没有就不新建；不发请求；system 行不算未读；不当「最后一条」（不顶会话、不改列表预览）；
//   · 重复：「群聊记忆」开着时，groupEvents 本来会把群里那条通知也并进私聊（以它自己「我被移出群聊」的口吻）——pv.src 记着群里那条的消息 id，
//     groupEventsFor 把私聊里已有的 src 交给 groupEvents 跳过，同一件事在提示里只出现一次。
// 'apply'（申请加入群聊）不写：它不改成员、也没人被丢出去。

/** 私聊里那一份通知的半句（接在「TA」/「我」后面） */
const PV_TAIL = Object.freeze({ removed: '被移出了群聊', left: '退出了群聊', join: '加入了群聊' });
/** 哪些种类要写进私聊 */
export const PRIVATE_NOTICE_KINDS = Object.freeze(Object.keys(PV_TAIL));
/** 私聊里通知的文字：who = 'TA'（界面）或 '我'（提示里）；群名空 = 不写「「」」 */
export function privateNoticeText(kind, groupName, who = 'TA') {
    const g = oneLine(groupName, 60);
    return `${who}${PV_TAIL[kind] ?? ''}${g ? `「${g}」` : ''}`;
}

/**
 * 被移出 / 加回群的人，那一次「要不要立刻私聊对方」的请求末尾的说明（phone-gen.js 拼进 args.autoNote；只在最末尾，前缀不动）。
 * 和群里的接话说明不同，这里【保留 [不发]】：要不要找用户说话，让角色按性格自己决定（用户定的）。
 * @param {string} kind   'removed' | 'left' | 'join'
 * @param {string} groupName   群名（可空）
 * @param {string} timeText   phoneTimeText(now)；'' = 不写「现在是…」（聊天预设不跟随现实时间）
 */
export function memberPingNote(kind, groupName, timeText) {
    const g = oneLine(groupName, 60);
    const what = kind === 'join' ? '你刚刚被加回了群聊' : kind === 'left' ? '你刚刚退出了群聊' : '你刚刚被移出了群聊';
    return `（这不是对方发来的消息。）${what}${g ? `「${g}」` : ''}。${timeText ? `现在是 ${timeText}。` : ''}`
        + `按你的性格决定要不要现在私下找对方说点什么；不想说就只回一行 [不发]。`;
}

/**
 * 造写进成员私聊的那一条通知（phone-store.js 在群写成功之后写）。
 * @param {{id: string, kind: string, cardId: string, groupName: string, src: string, at: number}} o   src = 群里那条通知的消息 id
 */
export function makePrivateNotice({ id, kind, cardId, groupName, src, at }) {
    return { id, role: 'system', content: privateNoticeText(kind, groupName, 'TA'), at, notice: { kind, cards: [cardId], pv: { name: oneLine(groupName, 60), src } } };
}

/**
 * 造一条通知消息（phone-store.js 在事务里写）。content = 现在拼好的文字（旧版本页面的兜底）。
 * @param {{id: string, kind: string, cards: string[], names: string[], at: number}} o
 */
export function makeNotice({ id, kind, cards, names, at }) {
    return { id, role: 'system', content: noticeText(kind, names), at, notice: { kind, cards: uniqStrs(cards, GROUP_MAX_MEMBERS * 2) } };
}

/** 提示里的那一行（群聊请求的历史、成员私聊里的群消息都用）：「[群通知] 阿明加入了群聊」 */
export const noticePromptLine = (notice, nameOf) => `${NOTICE_PREFIX} ${notice.pv ? privateNoticeText(notice.kind, notice.pv.name, '我') : noticeText(notice.kind, notice.cards.map(id => nameOf(id)))}`;

/**
 * 加人 / 移人之后那一次「让成员接话」的请求末尾的说明（phone-gen.js 拼进 args.autoNote）。只在最末尾，前缀不动（提示缓存）。
 * @param {string} text   这次通知的文字（noticeText，名字用提示里的称呼）
 * @param {string} timeText   phoneTimeText(now)；'' = 不写「现在是…」那句（2026-12-15：这个群的聊天预设不跟随现实时间时，phone-gen.js 传 ''）
 * @param {boolean} joined   这次是不是有人加进来（加进来的人可以打招呼）
 */
export function memberChangeNote(text, timeText, joined) {
    return `（这不是对方发来的消息。）群里刚刚发生了一件事：${text}。${timeText ? `现在是 ${timeText}。` : ''}`
        + `群成员里谁想说话就说${joined ? '（新加入的可以打个招呼）' : ''}，不用每个人都说，但至少要有一个人说一句。`;   // 2026-12-20：去掉了 [不发] 这个出口（模型几乎每次都走它，用户看到的就是「每次都没回复」）
}

// ═══════════════════════════ 演绎里的成员变动（2026-12-03） ═══════════════════════════
//
// 群里的角色在回复里单独一行写这四种标记，剧情里的出入群就真的发生（不是「申请—批准」流程，是演绎触发的）：
//   [踢出:名字]      某位成员把另一位踢出群     → 「X被移出群聊」，X 真的移出（和手动移人同一个纯函数 removeGroupMember，spans 照记）
//   [退群]           说这行的成员自己退群       → 「X退出了群聊」，同样真的移出（也认 [退群:名字]）
//   [拉进群:名字]    把以前在过这个群的人拉回来 → 「X加入了群聊」，真的加回（addGroupMembers，spans 照记）
//   [申请进群:名字]  以前在过这个群的人想回来   → 「X申请加入群聊」，只是一条通知（不改成员、没有同意 / 拒绝按钮）
// 名字用群里的称呼（提示里的成员名，含退了群的人）。全角括号、全角冒号也认。
// 规矩（phone-gen.js 执行）：只在用户亲手发消息的那次回复里执行（重新生成那次【不执行】——被换掉的那批里已经执行过的变动和它的通知条留着，
//   不撤回；这样反复 ↻ 不会把人越踢越少）；自动请求（主动消息、日历、朋友圈、成员变动后的接话）里标记行直接丢掉。演绎触发的变动不另发请求。
// 保底：移出后至少还剩 1 个成员（同手动移人：最后一个人不能移，要删群得用户自己来）；最多 GROUP_MAX_MEMBERS 个成员；
//   拉回 / 申请只认【以前在过这个群】、卡还在、现在不在群里的人；一批最多执行 MEMBER_MARKS_MAX 个；名字对不上 / 不满足的标记直接忽略。

/** 群聊第一条 system 里的固定规则（phone-prompt.js fixedRules：群聊平时 / 自动请求都拼，前缀一致；执不执行另说） */
export const MEMBER_RULE = '群成员变动（只在剧情里真的发生时才用，平时不用）：某位成员把另一位成员踢出群，就单独一行写 [踢出:名字]；某位成员自己退出群聊，就由他单独一行写 [退群]；'
    + '某位成员把以前在过这个群的人拉回来，就单独一行写 [拉进群:名字]；以前在过这个群的人想回来，就单独一行写 [申请进群:名字]。名字用群里的称呼。'
    + '这些行不会显示成消息，会变成群里的一条通知；被踢出或退群的人之后就不在群里了，不能再说话。';

/** 一批回复里最多执行几个成员变动标记 */
export const MEMBER_MARKS_MAX = 3;
const MEMBER_MARK = /[[［【]\s*(踢出|退群|拉进群|申请进群)\s*(?:[:：]\s*([^\]］】\n]*?))?\s*[\]］】]/g;
const MEMBER_KIND = { 踢出: 'removed', 退群: 'left', 拉进群: 'join', 申请进群: 'apply' };

/**
 * 一行里的成员变动标记：去掉（不管执不执行都不显示），返回 {line: 去掉后的文字, marks: [{kind, name}]}（name 可能是 ''：[退群] 不写名字 = 说话的人自己）。
 * 写到一半没有右括号的整段也去掉（同约定 / 换头像标记）。
 */
export function stripMemberTokens(line) {
    const marks = [];
    let out = String(line ?? '').replace(MEMBER_MARK, (_m, k, name) => { marks.push({ kind: MEMBER_KIND[k], name: oneLine(name, 60) }); return ''; });
    out = out.replace(/[[［【]\s*(踢出|退群|拉进群|申请进群)[^\]］】]*$/, '');
    return { line: out, marks };
}

/** 没写完的那行像是成员变动标记写到一半（「[踢」「[拉进」「[申请进群:阿」）：流式时先不交出去 */
export const isMemberTokenPrefix = s => /^[[［【]\s*(踢出?|退群?|拉进?群?|申请?进?群?)(\s*[:：][^\]］】]*)?$/.test(String(s ?? '').trim());

/** 以前在过这个群的人（不含现在的成员）：在群区间里有记录的、群通知里出现过的、说过话的 */
export function formerMembers(s) {
    const now = new Set(s?.cards ?? []);
    const ever = new Set([...Object.keys(s?.group?.spans ?? {}), ...(s?.messages ?? []).flatMap(m => [m.from, ...(normalizeNotice(m.notice)?.cards ?? [])])]);
    return [...ever].filter(id => isNonEmptyStr(id) && !now.has(id));
}

/**
 * 把这一批回复里的成员变动标记排进气泡序列（phone-store.js 在写回的事务里按【现读的】会话调；纯函数）。
 * @param {Object} s   现读的群会话
 * @param {{content: string, from?: string}[]} bubbles   切好的气泡（带 from）
 * @param {{kind: string, name: string, from?: string|null, index: number}[]} marks   splitReply 认出的标记；index = 它出现时前面已经有几个气泡
 * @param {{idOf: (name: string) => string|null, cardExists: (id: string) => boolean, max?: number}} o   idOf：群里的称呼 → 卡 id
 * @returns {{items: ({bubble: Object}|{op: {kind: string, cardId: string}})[], ops: number}}
 *   items：按顺序的气泡和变动；被踢 / 退群的成员在它之后、被拉回之前的发言丢掉
 */
export function planMemberMarks(s, bubbles, marks, { idOf, cardExists, max = MEMBER_MARKS_MAX }) {
    const cur = new Set(s?.cards ?? []);
    const former = new Set(formerMembers(s));
    const gone = new Set();
    const items = [];
    let ops = 0, k = 0;
    const list = Array.isArray(marks) ? [...marks].sort((a, b) => a.index - b.index) : [];
    const take = mark => {
        if (ops >= max) return;
        const id = mark.name ? idOf(mark.name) : (mark.kind === 'left' ? mark.from : null);
        if (!isNonEmptyStr(id)) return;
        if (mark.kind === 'removed' || mark.kind === 'left') {
            if (!cur.has(id) || cur.size <= 1) return;   // 不在群里 / 只剩它一个（最后一个人不能移，同手动移人）
            cur.delete(id); former.add(id); gone.add(id);
        } else if (mark.kind === 'join') {
            if (cur.has(id) || !former.has(id) || !cardExists(id) || cur.size >= GROUP_MAX_MEMBERS) return;
            cur.add(id); former.delete(id); gone.delete(id);
        } else if (mark.kind === 'apply') {
            if (cur.has(id) || !former.has(id) || !cardExists(id)) return;
        } else return;
        ops++;
        items.push({ op: { kind: mark.kind, cardId: id } });
    };
    (Array.isArray(bubbles) ? bubbles : []).forEach((b, i) => {
        while (k < list.length && list[k].index <= i) take(list[k++]);
        if (b?.from && !cur.has(b.from)) return;   // 已经不在群里了（这批里被踢 / 退群，或者本来就是前成员、还没被拉回来）：它的话不要
        items.push({ bubble: b });
    });
    while (k < list.length) take(list[k++]);
    return { items, ops };
}

// ═══════════════════════════ 改成员 / 设定（纯函数，phone-store.js 在事务里调） ═══════════════════════════

/**
 * 加成员：只加还不是成员的；总数不超过 GROUP_MAX_MEMBERS（超了 = {error}）。新成员的描述默认勾着（不进 noDesc）。
 * @returns {{session: Object}|{error: string}}
 */
export function addGroupMembers(s, ids, now = Date.now()) {
    const add = uniqStrs(ids, GROUP_MAX_MEMBERS * 2).filter(id => !s.cards.includes(id));
    if (!add.length) return { session: s };
    if (s.cards.length + add.length > GROUP_MAX_MEMBERS) return { error: `一个群最多 ${GROUP_MAX_MEMBERS} 个成员` };
    // 新成员（或被移出又加回来的）从这一刻起「在群里」：记一段 [now, null]；之前的消息它不知道（「成员只知道自己在群里期间的消息」）
    const spans = { ...(s.group?.spans ?? {}) };
    for (const id of add) spans[id] = [...(spans[id] ?? []), [now, null]].slice(-GROUP_SPANS_MAX);
    const cards = [...s.cards, ...add];
    return { session: { ...s, cards, group: normalizeGroup({ ...(s.group ?? {}), spans }, cards) ?? {} } };
}

/**
 * 移除一个成员：它以前说过的话留着（气泡上的 from 不动，界面照常显示它的名字和头像）。noDesc 里的它一起去掉。
 * 移到一个都不剩由调用方先确认、改成删群（这里返回 cards 为空的会话，phone-store.js 据此删群）。
 */
export function removeGroupMember(s, cardId, now = Date.now()) {
    if (!s.cards.includes(cardId)) return s;
    const cards = s.cards.filter(id => id !== cardId);
    // 合上它最后一段在群区间（没记录 = 从头一直在：补一段 [0, now]）：它仍然记得自己在群里那段时间的消息，之后的新消息它不知道
    const cur = memberSpans(s, cardId).map(p => [...p]);
    const last = cur[cur.length - 1];
    if (last && last[1] === null) last[1] = now;
    const spans = { ...(s.group?.spans ?? {}), [cardId]: cur };
    return { ...s, cards, group: normalizeGroup({ ...(s.group ?? {}), spans }, cards) ?? {} };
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
