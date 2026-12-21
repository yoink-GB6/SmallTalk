// 桌宠的语录（会说的话）和"让绑定的角色卡写台词"的提示词（2026-12-21 第三步）：纯函数，单元测试直接跑（test/pet-talk.test.mjs）。
// 契约见 src/types.js 末尾「补记：桌宠图片包和语录」。发请求、存储、界面在 src/ui/phone/pet/pet-talk-ui.js。
//
// 存储：每只桌宠一条 IndexedDB 记录 pettalk:<桌宠 id>（自带的狐狸是 pettalk:fox，导入的是 pettalk:u-…）：
//   PetTalk = { v: 1, id, card?: 绑定的角色卡 id, lines: [{ text, when? }] }
//   when 是场合（PET_TALK_WHENS 里的一个；'idle' = 平时，不写这个字段）。喝水提醒不单独做功能，就是 when 'water' 的那几句。
// 为什么不放进桌宠记录里：图片包的记录有几 MB，改一句台词不该整条重写；自带的狐狸本来就没有记录。
//
// 请求的规矩（用户定的）：只在用户点了才发（导入后选了卡 / 「让 TA 再写十句」），一次请求要十句，每种场合至少一句、喝水至少一句；
// 材料只有这张卡的名字和人设（描述 / 性格，过宏替换、截断）+ 用户手机资料里的称呼，不带世界书、不带聊天记录；
// 「再写十句」时另附这只桌宠已有的最多 knownInPrompt（60）句台词，让模型别重复。

import { substitute } from './macros.js';
import { stripThinking } from './reasoning.js';

export const PET_TALK_PREFIX = 'pettalk:';
export const petTalkKey = id => PET_TALK_PREFIX + id;
const ID_RE = /^(?:fox|u-[a-z0-9_-]{1,30})$/;
/** 语录能挂在哪只桌宠上：自带的狐狸或导入的（u-…） */
export const isPetTalkId = id => typeof id === 'string' && ID_RE.test(id);

/** 场合（顺序 = 编辑页下拉框的顺序） */
export const PET_TALK_WHENS = Object.freeze(['idle', 'pet', 'eat', 'sleep', 'wake', 'news', 'music', 'water', 'love']);
export const PET_TALK_WHEN_LABELS = Object.freeze({ idle: '平时', pet: '被摸', eat: '吃东西', sleep: '犯困', wake: '睡醒', news: '来消息', music: '听歌', water: '提醒喝水', love: '表白' });

export const PET_TALK_LIMITS = Object.freeze({
    lineChars: 40,       // 存下来的一句最多几个字（手改也是这个上限；提示词里要模型写 ≤ promptChars）
    promptChars: 20,     // 提示词里要求的一句字数
    lines: 200,          // 一只桌宠最多几句
    perRequest: 10,      // 一次请求写几句
    replyLines: 40,      // 一次回复最多认几行（多的不看）
    descChars: 2400,     // 卡的描述截到多少字
    persChars: 800,      // 卡的性格截到多少字
    knownInPrompt: 60,   // 「再写十句」时附上已有的最多几句
});

/** 这次请求的采样参数 */
export const PET_TALK_PARAMS = Object.freeze({ temperature: 0.9, max_tokens: 1200 });

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const chars = (s, n) => [...s].slice(0, n).join('');

/** 一句的文字：去控制字符、合并空白、去首尾空白、截到 lineChars */
export function cleanLineText(s) {
    return chars(String(s ?? '').slice(0, 2000).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(), PET_TALK_LIMITS.lineChars);
}

/** 一条语录 → {text, when?}（when 'idle' / 认不出 = 不写这个字段）；空的 = null */
export function cleanLine(v) {
    const text = cleanLineText(typeof v === 'string' ? v : v?.text);
    if (!text) return null;
    const when = isObj(v) && PET_TALK_WHENS.includes(v.when) && v.when !== 'idle' ? v.when : null;
    return when ? { text, when } : { text };
}

/** 一串语录 → 清洗过的（逐字重复的只留第一句；最多 lines 句） */
export function cleanTalkLines(list) {
    const out = [], seen = new Set();
    for (const v of Array.isArray(list) ? list.slice(0, PET_TALK_LIMITS.lines * 2) : []) {
        const l = cleanLine(v);
        if (!l || seen.has(l.text)) continue;
        seen.add(l.text);
        out.push(l);
        if (out.length >= PET_TALK_LIMITS.lines) break;
    }
    return out;
}

/**
 * 存储 / 备份里的一条 → 清洗过的 PetTalk。形状不对 = null（读档容错：当没有）。
 * @param {any} rec
 */
export function normalizePetTalk(rec) {
    if (!isObj(rec) || !isPetTalkId(rec.id)) return null;
    const out = { v: 1, id: rec.id, lines: cleanTalkLines(rec.lines) };
    if (typeof rec.card === 'string' && rec.card && rec.card.length <= 200) out.card = rec.card;
    return out;
}

/** 空的 PetTalk（还没有记录时） */
export const emptyPetTalk = id => ({ v: 1, id, lines: [] });

/**
 * 往已有的语录后面追加几句：逐字重复的不加；超出上限的不加。返回 {talk, added}
 * @param {Object} talk   normalizePetTalk 过的
 * @param {any[]} more
 */
export function appendTalkLines(talk, more) {
    const have = new Set(talk.lines.map(l => l.text));
    const lines = [...talk.lines];
    let added = 0;
    for (const v of Array.isArray(more) ? more : []) {
        const l = cleanLine(v);
        if (!l || have.has(l.text) || lines.length >= PET_TALK_LIMITS.lines) continue;
        have.add(l.text);
        lines.push(l);
        added++;
    }
    return { talk: { ...talk, lines }, added };
}

/**
 * 整体备份 / 镜像恢复时把备份里的一条并进本机的（取并集）：
 *   · 语录：本机的原样在前，备份里有、本机没有的（逐字比）接在后面（到上限为止）；
 *   · 绑定：本机绑了就不动；本机没绑、备份里绑了 → 用备份的（卡 id 按恢复时的卡 id 对照表换过，cardMap 里没有就原样）。
 * 没有任何新东西 = value null（不写）。
 * @param {any} local       本机的（可以没有）
 * @param {any} incoming    备份里的（id 已经换成本机的）
 * @param {Map<string,string>} [cardMap]
 * @returns {{value: Object|null, added: number}}
 */
export function mergePetTalk(local, incoming, cardMap = new Map()) {
    const inc = normalizePetTalk(incoming);
    if (!inc) return { value: null, added: 0 };
    const mine = normalizePetTalk(local);
    const base = mine ?? emptyPetTalk(inc.id);
    const { talk, added } = appendTalkLines(base, inc.lines);
    let bound = false;
    if (!base.card && inc.card) { talk.card = cardMap.get(inc.card) ?? inc.card; bound = true; }
    if (!added && !bound && mine) return { value: null, added: 0 };
    if (!mine && !talk.lines.length && !talk.card) return { value: null, added: 0 };
    return { value: talk, added };
}

// ───────────────────────────── 提示词 ─────────────────────────────

/**
 * 发给模型的两条消息。
 * @param {{charName: string, description?: string, personality?: string, userName: string, known?: Array<{text: string}>}} o
 *   description / personality：卡上的原文（这里过宏替换、截断）；known：已有的台词（「再写十句」时附上让它别重复）
 * @returns {Array<{role: 'system'|'user', content: string}>}
 */
export function petTalkMessages({ charName, description = '', personality = '', userName, known = [] }) {
    const char = cleanLineText(charName) || '角色';
    const user = String(userName ?? '').trim() || '对方';
    const ctx = { user, char, description, personality, scenario: '', persona: '', chat: [], variables: { local: {}, global: {} }, outlets: {}, now: new Date() };
    const sub = t => chars(substitute(String(t ?? ''), ctx).replace(/\n{3,}/g, '\n\n').trim(), Infinity);
    const desc = chars(sub(description), PET_TALK_LIMITS.descChars);
    const pers = chars(sub(personality), PET_TALK_LIMITS.persChars);
    const n = PET_TALK_LIMITS.perRequest, max = PET_TALK_LIMITS.promptChars;
    const L = PET_TALK_WHEN_LABELS;
    const parts = [
        `你要扮演「${char}」。下面是这个角色的设定：`,
        '<设定>',
        ...(desc ? [desc] : []),
        ...(pers ? [`性格：${pers}`] : []),
        ...(!desc && !pers ? ['（没有写设定，按名字自由发挥）'] : []),
        '</设定>',
        '',
        `现在，${char}变成了屏幕角落里的一只小桌宠，陪着${user}。它大部分时间安静待着，偶尔会对${user}说一句很短的话。`,
        `请用${char}自己的口吻，写 ${n} 句它会说的话。`,
        '',
        '要求：',
        `- 每句不超过 ${max} 个字，像随口一说，能放进一个小气泡里。`,
        '- 只写说出口的话：不要动作描写，不要括号，不要旁白，不要解释。',
        `- 下面每种场合至少一句，剩下的名额给你觉得最像${char}的场合：`,
        `  idle：${L.idle}发呆、自言自语`,
        `  pet：被${user}摸摸、戳戳`,
        `  eat：${L.eat}`,
        `  sleep：${L.sleep}、想睡觉`,
        `  wake：${L.wake}`,
        `  news：${user}的手机来了新消息`,
        `  music：${user}在放歌，它也在听`,
        `  water：提醒${user}喝水（必须至少有一句）`,
        `  love：对${user}表白或撒娇`,
        '- 输出格式：一行一句，写成「场合|台词」，场合用上面的英文词，例如：',
        `water|喝口水吧，${user}。`,
        `- 除了这 ${n} 行，不要写任何别的内容（不要标题、不要编号、不要引号）。`,
    ];
    const old = (Array.isArray(known) ? known : []).map(l => cleanLineText(l?.text)).filter(Boolean).slice(-PET_TALK_LIMITS.knownInPrompt);
    if (old.length) parts.push('', `${char}已经说过下面这些话。新写的不要和它们重复，也不要只是换几个字：`, ...old.map(t => `- ${t}`));
    return [
        { role: 'system', content: parts.join('\n') },
        { role: 'user', content: `请写这 ${n} 句。` },
    ];
}

/** 场合的写法（英文词、中文名、几个常见说法）→ PET_TALK_WHENS 里的一个；认不出 = null */
const WHEN_ALIASES = (() => {
    const m = new Map();
    for (const w of PET_TALK_WHENS) { m.set(w, w); m.set(PET_TALK_WHEN_LABELS[w], w); }
    for (const [k, v] of [['喝水', 'water'], ['撒娇', 'love'], ['摸摸', 'pet'], ['被摸摸', 'pet'], ['发呆', 'idle'], ['新消息', 'news'], ['消息', 'news'], ['音乐', 'music'],
        ['睡觉', 'sleep'], ['困', 'sleep'], ['醒来', 'wake'], ['吃', 'eat'], ['表白或撒娇', 'love'], ['touch', 'pet'], ['drink', 'water'], ['message', 'news']]) m.set(k, v);
    return m;
})();
const whenOf = s => WHEN_ALIASES.get(String(s ?? '').replace(/[\s"'“”「」『』【】[\]（）()*`]/g, '').toLowerCase()) ?? null;

/**
 * 模型的回复 → 语录（宽容地认）：
 *   去思维链（reasoning.js stripThinking）；一行一句；行首的编号 / 列表符号去掉；「场合|台词」（| 或全角 ｜）认场合，认不出的场合归平时；
 *   整个回复里只要有一行带分隔符，不带的行就当说明文字不要（「好的，以下是……」）；一行都不带时每行都当台词（平时）。
 *   台词里的括号段（动作描写）、*…*、首尾引号去掉；截到 lineChars；空的、逐字重复的不要；最多看 replyLines 行。
 * @param {unknown} text
 * @returns {Array<{text: string, when?: string}>}
 */
export function parsePetTalkReply(text) {
    const body = stripThinking(String(text ?? '').slice(0, 20000));
    const rows = body.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, PET_TALK_LIMITS.replyLines);
    const anyPipe = rows.some(r => /[|｜]/.test(r));
    const out = [], seen = new Set();
    for (let r of rows) {
        r = r.replace(/^(?:[-*•·]+|\d{1,3}\s*[.、)）:：]|[（(]\d{1,3}[)）])\s*/, '').replace(/\*\*/g, '');
        let when = null, line = r;
        const cut = r.search(/[|｜]/);
        if (cut >= 0) { when = whenOf(r.slice(0, cut)); line = r.slice(cut + 1); }
        else if (anyPipe) continue;
        else if (/[:：]$/.test(r)) continue;   // 「以下是台词：」这种说明行
        line = line.replace(/[（(][^（）()]{0,40}[)）]/g, '').replace(/\*[^*]{0,40}\*/g, '').replace(/[|｜]/g, ' ').trim()
            .replace(/^["'“”「」『』]+|["'“”「」『』]+$/g, '').trim();
        const l = cleanLine({ text: line, when: when ?? 'idle' });
        if (!l || seen.has(l.text)) continue;
        seen.add(l.text);
        out.push(l);
    }
    return out;
}
