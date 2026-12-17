// 群聊「匿名」（2026-12-17）的纯逻辑：抽代号、算头像底色、代号 ↔ 成员互查、给新消息盖代号、教模型的那条规则、历史里的通知行。
// 不碰 DOM / IndexedDB / 网络，Node 里可测。契约见 types.js 末尾「补记：群聊匿名」，用法见 docs/NOTES.md「手机：群聊匿名」。
//
// 用户定的玩法：群里「+」面板点「匿名」→ 群里每个人（包括用户自己）随机分一个代号（词 + emoji 头像），每次开启重新抽；
//   匿名期间发的消息只显示代号——用户也看不出谁是谁；匿名结束后回看那一段仍是代号（所以代号要盖在消息上，不能只放在会话的对照表里）。
//   仍是「一次请求演全群」：模型扮演所有成员，规则里告诉它每个成员各自是哪个代号；用户的代号只说是「群里有人不知道是谁」，不点明是用户。
//
// 为什么代号存「词」而不是「词表下标」：词表以后可能增删改顺序，存下标会让旧消息上的代号变成别的词；存词，词表里找不到时头像画首字（留了兜底分支）。
//
// 只 import phone-pat.js（拍一拍通知的文字，盖代号时要把 content 里的真名换掉）。phone-data / phone-group / phone-prompt 都 import 这里，反过来会成环。

import { normalizePat, patText } from './phone-pat.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);

// ═══════════════════════════ 词表 ═══════════════════════════

/**
 * 代号词表：[词, emoji]。吃的 / 动物 / 小物件各 20 个（用户 2026-12-17 给的）。
 * 一轮里最多 9 个成员 + 用户 + 匿名期间进出过的人，60 个够用；万一不够，drawAnonCodes 退回「代号 N」。
 * emoji 尽量用老的（避开太新、旧系统画不出来的）。
 */
export const ANON_WORDS = Object.freeze([
    // 吃的
    ['苹果', '🍎'], ['橘子', '🍊'], ['柠檬', '🍋'], ['香蕉', '🍌'], ['西瓜', '🍉'], ['葡萄', '🍇'], ['草莓', '🍓'], ['樱桃', '🍒'], ['桃子', '🍑'], ['菠萝', '🍍'],
    ['椰子', '🥥'], ['猕猴桃', '🥝'], ['芒果', '🥭'], ['雪梨', '🍐'], ['蜜瓜', '🍈'], ['番茄', '🍅'], ['牛油果', '🥑'], ['栗子', '🌰'], ['玉米', '🌽'], ['蘑菇', '🍄'],
    // 动物
    ['狐狸', '🦊'], ['兔子', '🐰'], ['熊猫', '🐼'], ['考拉', '🐨'], ['老虎', '🐯'], ['狮子', '🦁'], ['企鹅', '🐧'], ['猫头鹰', '🦉'], ['青蛙', '🐸'], ['章鱼', '🐙'],
    ['海豚', '🐬'], ['鲸鱼', '🐳'], ['刺猬', '🦔'], ['松鼠', '🐿️'], ['蝴蝶', '🦋'], ['蜜蜂', '🐝'], ['乌龟', '🐢'], ['独角兽', '🦄'], ['小鸡', '🐥'], ['鳄鱼', '🐊'],
    // 小物件
    ['雨伞', '☂️'], ['钥匙', '🔑'], ['灯泡', '💡'], ['气球', '🎈'], ['铃铛', '🔔'], ['骰子', '🎲'], ['吉他', '🎸'], ['相机', '📷'], ['火箭', '🚀'], ['帆船', '⛵'],
    ['皇冠', '👑'], ['蜡烛', '🕯️'], ['剪刀', '✂️'], ['沙漏', '⏳'], ['茶杯', '🍵'], ['信封', '✉️'], ['月亮', '🌙'], ['闹钟', '⏰'], ['望远镜', '🔭'], ['磁铁', '🧲'],
]);
const EMOJI_OF = new Map(ANON_WORDS);

/** 对照表里代表用户自己的键（其余键是卡 id） */
export const ANON_ME = 'me';
/** 代号最长几个字（按码点；词表里最长 3 个字，「代号 12」这种兜底 5 个） */
export const ANON_CODE_MAX = 12;
/** 一轮对照表最多几项（防坏数据：成员上限 9 × 4 + 用户） */
export const ANON_MAP_MAX = 37;

/** 代号的规范化：压成一行、去首尾空白、1–ANON_CODE_MAX 个字；不合格 = null */
export function cleanAnonCode(v) {
    if (typeof v !== 'string') return null;
    const t = v.replace(/\s+/g, ' ').trim();
    const n = Array.from(t).length;
    return n >= 1 && n <= ANON_CODE_MAX ? t : null;
}

/** 代号的 emoji：词表里有就是它，没有 = ''（头像画首字） */
export const anonEmoji = code => EMOJI_OF.get(code) ?? '';
/** 头像上画的首字（没有 emoji 时用） */
export const anonInitial = code => Array.from(String(code ?? '').trim())[0] ?? '?';

/**
 * 头像底色：由代号算出来（同一个词永远同一个颜色，换设备、恢复备份都一样）。浅色、饱和度适中，emoji 和深色首字都看得清。
 * 简单的字符串哈希 → 色相；不追求均匀，只要相邻的词颜色不一样。
 */
export function anonColor(code) {
    let x = 0;
    for (const ch of String(code ?? '')) x = (Math.imul(x, 31) + ch.codePointAt(0)) >>> 0;
    return `hsl(${x % 360} 62% 80%)`;
}

// ═══════════════════════════ 一轮的对照表（PhoneSession.group.anon） ═══════════════════════════

/**
 * 对照表的规范化（phone-group.js normalizeGroup 调）：{at: 开启时刻（毫秒）, map: {'me' | 卡 id: 代号}}。
 *   不是对象 / at 不是有限数字 / map 里一个合格的项都没有 = null（= 没开匿名）。
 *   map：键非空、不是 __proto__ 之类；值过 cleanAnonCode；同一个代号只留第一个（一轮里不重复）；最多 ANON_MAP_MAX 项。
 *   成员走了也留着它的项（匿名期间又被拉回来时用回同一个代号、揭晓时也列它），所以不按现在的成员筛。
 * @returns {{at: number, map: Record<string, string>}|null}
 */
export function normalizeAnonRound(v) {
    if (!isObj(v) || !Number.isFinite(v.at) || !isObj(v.map)) return null;
    const map = {}, used = new Set();
    for (const [k, c0] of Object.entries(v.map).slice(0, ANON_MAP_MAX)) {
        const c = cleanAnonCode(c0);
        if (!k || UNSAFE.has(k) || k.length > 200 || !c || used.has(c)) continue;
        used.add(c);
        map[k] = c;
    }
    return Object.keys(map).length ? { at: v.at, map } : null;
}

/** 这个会话现在开着的那一轮（不是群 / 没开 = null）。会话应当已经规范化过 */
export function anonRound(s) {
    return s && isObj(s.group) ? normalizeAnonRound(s.group.anon) : null;
}

/** 某人这一轮的代号（'me' 或卡 id）；没有 = '' */
export const anonCodeOf = (round, who) => (round?.map && Object.hasOwn(round.map, who) ? round.map[who] : '');

/** 代号 → 是谁（'me' 或卡 id）；对不上 = null */
export function anonWhoOf(round, code) {
    for (const [k, c] of Object.entries(round?.map ?? {})) if (c === code) return k;
    return null;
}

/**
 * 给一批人抽代号（开启时给所有人、匿名期间有人进群时给新来的）：从词表里没用过的、不和 avoid（成员的名字，免得代号和真名撞）重的词里随机挑，同一轮不重复。
 * 词表抽完了（不会发生：60 个词）退回「代号 1」「代号 2」……
 * @param {string[]} ids
 * @param {{used?: Iterable<string>, avoid?: Iterable<string>, rand?: () => number}} [o]
 * @returns {Record<string, string>}
 */
export function drawAnonCodes(ids, { used = [], avoid = [], rand = Math.random } = {}) {
    const taken = new Set([...used, ...avoid]);
    const pool = ANON_WORDS.map(([w]) => w).filter(w => !taken.has(w));
    const out = {};
    let n = 1;
    for (const id of ids) {
        if (!isNonEmptyStr(id) || Object.hasOwn(out, id)) continue;
        let code;
        if (pool.length) code = pool.splice(Math.min(pool.length - 1, Math.floor(rand() * pool.length)), 1)[0];
        else { while (taken.has(`代号 ${n}`)) n++; code = `代号 ${n}`; }
        taken.add(code);
        out[id] = code;
    }
    return out;
}

/**
 * 开启一轮：给用户和现在的每个成员抽代号。返回要写到 session.group.anon 上的对照表（调用方连同开启通知一起写进会话）。
 * @param {string[]} cards   现在的成员
 * @param {{at: number, avoid?: string[], rand?: () => number}} o
 */
export function newAnonRound(cards, { at, avoid = [], rand = Math.random }) {
    return { at, map: drawAnonCodes([ANON_ME, ...(Array.isArray(cards) ? cards : [])], { avoid, rand }) };
}

// ═══════════════════════════ 消息上的代号 ═══════════════════════════
//
// 匿名期间写进会话的消息盖上「发的时候的代号」，之后对照表清掉了也照样按它显示（回看匿名那一段仍是面具）：
//   user / assistant 气泡：anon = 说话人的代号（字符串）；
//   拍一拍通知（system + pat）：anonNames = {'me': 用户的代号, 卡 id: 那个成员的代号}（两端都有），content 也换成用代号拼的文字（列表预览用的就是它）。
// 匿名开启 / 结束本身是两条 system 行：anonEvent = 'on' | 'off'；结束时选了揭晓的那条另带 anonReveal（谁是谁的列表）。

/** 消息上的 anonNames 的规范化：{'me' | 卡 id: 代号}，最多 4 项；不合格 = null */
export function normalizeAnonNames(v) {
    if (!isObj(v)) return null;
    const out = {};
    for (const [k, c0] of Object.entries(v).slice(0, 4)) {
        const c = cleanAnonCode(c0);
        if (k && !UNSAFE.has(k) && k.length <= 200 && c) out[k] = c;
    }
    return Object.keys(out).length ? out : null;
}

/** 揭晓卡片的列表：[{code, name, me?: true}]（name = 揭晓那一刻的显示名），最多 ANON_MAP_MAX 项；不合格 = null */
export function normalizeAnonReveal(v) {
    if (!Array.isArray(v)) return null;
    const out = [];
    for (const it of v.slice(0, ANON_MAP_MAX)) {
        if (!isObj(it)) continue;
        const code = cleanAnonCode(it.code);
        if (!code || typeof it.name !== 'string') continue;
        const name = Array.from(it.name.replace(/\s+/g, ' ').trim()).slice(0, 60).join('') || '？';
        out.push(it.me === true ? { code, name, me: true } : { code, name });
    }
    return out.length ? out : null;
}

/** 开启 / 结束的那两条 system 行上的 anonEvent：只认 'on' / 'off' */
export const cleanAnonEvent = v => (v === 'on' || v === 'off' ? v : null);

/**
 * 这个功能在界面上的名字（2026-12-17 用户定的：「+」面板那一格、开启 / 结束的字、通知条、揭晓卡片标题、提示都从这里取）。
 * 只管给用户看的字：发给模型的匿名规则和历史里那几行（anonRule、anonPromptLine）仍写「匿名」（模型要看得懂），内部标识 / 存储字段 / data-fk 都不跟着改
 */
export const ANON_NAME = 'Juttu Us';
/** 界面 / 旧页面兜底显示的文字（开启 / 结束那两条 system 行的 content 也是它：只给界面看，不进发给模型的内容） */
export const ANON_ON_TEXT = `${ANON_NAME} 已开启`;
export const ANON_OFF_TEXT = `${ANON_NAME} 已结束`;

/** 开启那条通知（role 'system'，content 是给不认识 anonEvent 的旧页面看的） */
export const anonStartMessage = ({ id, at }) => ({ id, role: 'system', content: ANON_ON_TEXT, at, anonEvent: 'on' });

/**
 * 结束那条通知。reveal 给了（揭晓）就带 anonReveal，content 写成一句话（旧页面 / 列表预览看）。
 * @param {{id: string, at: number, reveal?: {code: string, name: string, me?: boolean}[]|null}} o
 */
export function anonEndMessage({ id, at, reveal = null }) {
    const list = normalizeAnonReveal(reveal);
    const m = { id, role: 'system', content: list ? `${ANON_OFF_TEXT}：${list.map(x => `${x.code}是${x.name}`).join('，')}` : ANON_OFF_TEXT, at, anonEvent: 'off' };
    if (list) m.anonReveal = list;
    return m;
}

/**
 * 揭晓列表：这一轮对照表里的每个人（现在的成员按群里的顺序 → 匿名期间走了的 → 用户自己），名字由调用方给（揭晓那一刻的显示名）。
 * @param {{map: Record<string, string>}} round
 * @param {string[]} cards   现在的成员
 * @param {(who: string) => string} nameOf   'me' → 用户的显示名；卡 id → 卡名
 */
export function anonRevealList(round, cards, nameOf) {
    const keys = Object.keys(round?.map ?? {});
    const order = [...(cards ?? []).filter(id => keys.includes(id)), ...keys.filter(k => k !== ANON_ME && !(cards ?? []).includes(k)), ...(keys.includes(ANON_ME) ? [ANON_ME] : [])];
    return order.map(k => ({ code: round.map[k], name: String(nameOf(k) ?? '') || '？', ...(k === ANON_ME ? { me: true } : {}) }));
}

/**
 * 写会话的总闸门（phone-store.js updateSession 在每次写之前调；纯函数）：这个群开着匿名时——
 *   ① 现在的成员里还没有代号的（匿名期间加进来的）补抽一个没用过的；
 *   ② 这一次新写进来的消息（prev 里没有的 id）盖上代号：user → 用户的，assistant → 说话的成员的，拍一拍通知 → 两端的（并把 content 换成代号拼的）。
 * 没开匿名 / 什么都不用改 = 原对象（不改存储形状）。已经带代号的消息不动。
 * @param {Object|null} prev   改之前的会话
 * @param {Object} next        改之后的会话
 * @param {{rand?: () => number, avoid?: string[]}} [o]
 */
export function stampAnon(prev, next, { rand = Math.random, avoid = [] } = {}) {
    const round = anonRound(next);
    if (!round) return next;
    let map = round.map;
    const missing = (next.cards ?? []).filter(id => !Object.hasOwn(map, id));
    if (missing.length) map = { ...map, ...drawAnonCodes(missing, { used: Object.values(map), avoid, rand }) };
    const old = new Set((prev?.messages ?? []).map(m => m.id));
    let touched = false;
    const msgs = (next.messages ?? []).map(m => {
        if (old.has(m.id)) return m;
        if ((m.role === 'user' || m.role === 'assistant') && !m.anon) {
            const code = m.role === 'user' ? map[ANON_ME] : map[m.from || next.cards?.[0]];
            if (!code) return m;
            touched = true;
            return { ...m, anon: code };
        }
        const pt = m.role === 'system' && !m.anonNames ? normalizePat(m.pat) : null;
        if (pt) {
            const names = {};
            for (const k of [pt.from, pt.to]) if (map[k]) names[k] = map[k];
            if (!Object.keys(names).length) return m;
            touched = true;
            return { ...m, anonNames: names, content: patText(pt, id => names[id] ?? '') };
        }
        return m;
    });
    if (!touched && map === round.map) return next;
    return { ...next, ...(touched ? { messages: msgs } : {}), ...(map !== round.map ? { group: { ...next.group, anon: { ...next.group.anon, map } } } : {}) };
}

// ═══════════════════════════ 发给模型 ═══════════════════════════

/**
 * 匿名规则（只在这个群开着匿名时拼，放在第一条 system 的固定规则最后，phone-prompt.js 的 anonRule）。
 * 措辞的考虑：模型是同时扮演所有成员的那一个，它必须知道「它演的每个成员各自是哪个代号」才写得出来；但戏里每个成员只知道自己的代号。
 *   用户的代号只列在「这一轮的代号」里、说成「群里没人知道是谁」，不说它就是用户（用户定的）。匿名期间走了的人不列（他们不在群里了，历史里他们的发言照旧只标代号）。
 * 这条规则每次开启都会变（代号重新抽），只影响开着匿名的这个群的前缀缓存；没开匿名的会话一个字都不变。
 * @param {{map: Record<string, string>}} round
 * @param {{id: string, label: string}[]} members   现在的成员（提示里的称呼）
 */
export function anonRule(round, members) {
    const mine = (members ?? []).filter(m => anonCodeOf(round, m.id));
    const playing = new Set(mine.map(m => m.id));
    const unknown = Object.entries(round?.map ?? {}).filter(([k]) => k === ANON_ME).map(([, c]) => c);
    // 「这一轮的代号」按词表的顺序列（不按成员顺序：成员在前、用户在最后的话，最后一个就是用户，等于点明了）
    const rank = c => { const k = ANON_WORDS.findIndex(([w]) => w === c); return k < 0 ? ANON_WORDS.length : k; };
    const all = [...mine.map(m => anonCodeOf(round, m.id)), ...unknown].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
    const who = mine.map(m => `${m.label} = ${anonCodeOf(round, m.id)}`).join('，');
    const first = mine.length ? anonCodeOf(round, mine[0].id) : all[0] ?? '';
    return `匿名（这个群现在开着「匿名」）：这一轮群里每个人都换成了随机代号，聊天里只显示代号和代号头像，谁也看不到别人的真名。这一轮的代号：${all.join('、')}。\n`
        + (playing.size ? `你扮演的成员各自的代号：${who}。` : '')
        + (unknown.length ? `代号${unknown.join('、')}是谁，群里没有人知道，你扮演的成员也不知道。\n` : '\n')
        + '每个成员只知道自己的代号：任何人都不许自报身份，不要说出、承认或否认自己的真实名字，也不要替别人点破；但可以猜某个代号是谁、互相试探，猜对猜错都不算数，谁也不必回应；聊天记录里匿名期间的发言也只标代号。\n'
        + `匿名期间每行开头写说话人的代号和冒号，比如「${first}：好啊」，不要写真名；提到群里的人（包括 [踢出:…] 这类标记里的名字）也用代号。`;
}

/**
 * 认说话人时多认的「名字」（phone-gen.js 传给 splitReply 的 members，排在真名前面）：每个现在的成员的代号，和「emoji + 代号」两种写法。
 * @param {{map: Record<string, string>}} round
 * @param {{id: string}[]} members
 * @returns {{id: string, label: string}[]}
 */
export function anonSpeakers(round, members) {
    const out = [];
    for (const m of members ?? []) {
        const c = anonCodeOf(round, m.id);
        if (!c) continue;
        out.push({ id: m.id, label: c });
        const e = anonEmoji(c);
        if (e) out.push({ id: m.id, label: `${e}${c}` }, { id: m.id, label: `${e} ${c}` });
    }
    return out;
}

/** 用户自己的代号的几种写法（模型替用户说话的行按它丢掉） */
export function anonUserLabels(round) {
    const c = anonCodeOf(round, ANON_ME);
    if (!c) return [];
    const e = anonEmoji(c);
    return e ? [c, `${e}${c}`, `${e} ${c}`] : [c];
}

/**
 * 开启 / 结束那两条 system 行在发给模型的历史里的那一行（和群通知同一个开头，模型照抄时 splitReply 按「[群通知]」丢掉）。
 * 揭晓的：「[群通知] 匿名结束了，揭晓身份：苹果是小雨，钥匙是阿青」——用户那一项用提示里「我」的名字（userName），不用当时界面上的显示名。
 * @param {Object} m   规范化过的消息
 * @param {string} userName
 * @returns {string|null}   不是这两种 = null
 */
export function anonPromptLine(m, userName) {
    const ev = m?.role === 'system' ? cleanAnonEvent(m.anonEvent) : null;
    if (!ev) return null;
    if (ev === 'on') return '[群通知] 匿名开始了：群里每个人都换成了随机代号';
    const list = normalizeAnonReveal(m.anonReveal);
    return list ? `[群通知] 匿名结束了，揭晓身份：${list.map(x => `${x.code}是${x.me ? userName || x.name : x.name}`).join('，')}` : '[群通知] 匿名结束了';
}
