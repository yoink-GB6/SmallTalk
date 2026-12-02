// 手机聊天气泡的时间节奏（2026-12-03）：纯函数，不碰 DOM / 存储 / 网络，Node 里可测（test/phone-pace.test.mjs）。
//
// 为什么有这个文件：以前一批回复的气泡时间全是「收到回复那一刻」（每条 +1 毫秒），界面上一串气泡同一分钟，不像真人。
// 现在一批回复按「读消息 + 打字」的节奏往后错开（replyTimes），并且整个会话的时间【单调不回头】（paceFloor）：
//   - 写入任何新气泡（用户的、回复、主动消息、日历、群通知）时，时间 = max(现在, 会话最后一条 + 1 秒)——统一在 ui/phone/phone-store.js 的各个写入口里用它；
//   - 错开会让气泡时间比真实时间超前（一批最多 PACE_SPAN_MAX = 3 分钟）。连续快聊时超前量会累积：会话最后一条已经比真实时间超前 ≥ PACE_LEAD_MAX（5 分钟），
//     新一批就不再错开，都贴着最后一条各 +1 秒，等真实时间追上来。所以气泡时间最多比真实时间超前约 5 + 3 = 8 分钟。
//   - 最后一条比真实时间超前 > PACE_SKEW_MAX（15 分钟）= 时钟出过问题（不是错开攒的）：不跟着它，照旧用现在（以前的行为）。
// 只影响【新写入】的气泡；旧数据不动、不迁移；不新增存储字段（PhoneMessage.at 照旧是毫秒数）。
// 「要随机数」的函数从参数拿 rand（测试可以固定）。

const isNum = v => typeof v === 'number' && Number.isFinite(v);

/** 同一个会话里相邻两次写入之间至少隔多久（毫秒）：「新气泡不早于会话最后一条 + 1 秒」 */
export const PACE_GAP_MS = 1000;
/** 第一条回复的「反应时间」（看到消息到开始打字）：3–20 秒之间随机 */
export const PACE_REACT_MIN = 3000;
export const PACE_REACT_MAX = 20000;
/** 打字时间：约 2 秒 + 每字 0.3 秒，带 ±25% 的随机，单条上限 40 秒 */
export const PACE_TYPE_BASE = 2000;
export const PACE_TYPE_PER_CHAR = 300;
export const PACE_TYPE_JITTER = 0.25;
export const PACE_TYPE_MAX = 40000;
/** 表情 / 图片 / 搜图气泡：固定的短时间（找表情、点发送）2–3.5 秒 */
export const PACE_MEDIA_MIN = 2000;
export const PACE_MEDIA_MAX = 3500;
/** 群聊里换了说话人：再加 1–4 秒（另一个人看到、开始打字） */
export const PACE_SWITCH_MIN = 1000;
export const PACE_SWITCH_MAX = 4000;
/** 一批回复从「收到那一刻」到最后一条的总跨度上限（超了按比例压缩） */
export const PACE_SPAN_MAX = 3 * 60 * 1000;
/** 会话最后一条比真实时间超前这么多以上时，新一批不再错开 */
export const PACE_LEAD_MAX = 5 * 60 * 1000;
/**
 * 会话最后一条比真实时间超前【超过】这么多：不是错开攒下来的（错开最多攒到约 8 分钟），是时钟出过问题（设备时间被调快过又改回来、
 * 测试里造的「将来」时间）。这时不再「贴着最后一条」，照旧用现在——否则之后所有气泡都会被钉在那个错误的将来、日历的「已处理到」也跟着跑到将来。
 */
export const PACE_SKEW_MAX = 15 * 60 * 1000;

const r01 = rand => { let r = Number(rand()); if (!Number.isFinite(r) || r < 0) r = 0; if (r >= 1) r = 0.999999; return r; };
const between = (lo, hi, rand) => lo + r01(rand) * (hi - lo);

/** 会话里最后一条消息的时间（任何角色都算，包括群通知这种 system 行）；一条都没有 / 读不出来 = -Infinity */
export function sessionLastAt(session, { skipIds = null } = {}) {
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (skipIds && skipIds.has(m?.id)) continue;
        if (isNum(m?.at)) return m.at;
    }
    return -Infinity;
}

/**
 * 新写入的气泡最早能用的时间：max(现在, 会话最后一条 + 1 秒)。会话里时间单调不回头、用户马上回话时他的气泡也排在上一批后面。
 * @param {Object} session
 * @param {number} now   毫秒
 * @param {{skipIds?: Set<string>}} [o]   skipIds：算「最后一条」时不看的气泡（重新生成时要被换掉的那批）
 */
export function paceFloor(session, now, o = {}) {
    const last = sessionLastAt(session, o);
    const t = isNum(now) ? now : -Infinity;
    if (isNum(t) && last - t > PACE_SKEW_MAX) return t;   // 时钟出过问题：不跟（见 PACE_SKEW_MAX）
    return Math.max(isNum(t) ? t : 0, last + PACE_GAP_MS);
}

/** 一个气泡「打」它要多久（毫秒）：文字按字数（码点）；表情 / 图片 / 搜图 / 群通知（演绎里的成员变动）= 固定的短时间 */
export function typingMs(part, rand = Math.random) {
    if (part?.sticker || part?.image || part?.webimg || part?.webq || part?.notice) return Math.round(between(PACE_MEDIA_MIN, PACE_MEDIA_MAX, rand));
    const n = Array.from(String(part?.content ?? '').trim()).length;
    const base = PACE_TYPE_BASE + n * PACE_TYPE_PER_CHAR;
    const jitter = 1 + (r01(rand) * 2 - 1) * PACE_TYPE_JITTER;
    return Math.round(Math.min(PACE_TYPE_MAX, Math.max(500, base * jitter)));
}

/**
 * 一批回复气泡的时间（和 parts 一一对应，严格递增）。
 *   起点 base = max(start ?? now, lastAt + 1 秒)；
 *   lastAt 已经比 now 超前 ≥ PACE_LEAD_MAX：不错开，base, base + 1 秒, base + 2 秒……；
 *   否则：第一条 = base + 反应时间；之后每条 = 上一条 + 这条的打字时间（群聊里 from 和上一条不同再加一小段）；
 *         从 base 到最后一条的总跨度超过 PACE_SPAN_MAX 就按比例压缩到正好 PACE_SPAN_MAX。
 * @param {{content?: string, sticker?: string, image?: string, webimg?: any, webq?: string, from?: string}[]} parts
 * @param {{now: number, lastAt?: number, start?: number, rand?: () => number}} o
 * @returns {number[]}
 */
export function replyTimes(parts, { now, lastAt = -Infinity, start, rand = Math.random }) {
    const list = Array.isArray(parts) ? parts : [];
    if (!list.length) return [];
    const t = isNum(now) ? now : 0;
    let last = isNum(lastAt) ? lastAt : -Infinity;
    if (last - t > PACE_SKEW_MAX) last = -Infinity;   // 时钟出过问题：不跟（见 PACE_SKEW_MAX）
    const base = Math.max(isNum(start) ? Math.max(start, t) : t, last + PACE_GAP_MS);
    if (last - t >= PACE_LEAD_MAX) return list.map((_, i) => base + i * PACE_GAP_MS);
    const steps = list.map((p, i) => {
        if (i === 0) return between(PACE_REACT_MIN, PACE_REACT_MAX, rand);
        const sw = p?.from && list[i - 1]?.from && p.from !== list[i - 1].from ? between(PACE_SWITCH_MIN, PACE_SWITCH_MAX, rand) : 0;
        return typingMs(p, rand) + sw;
    });
    const total = steps.reduce((a, b) => a + b, 0);
    const k = total > PACE_SPAN_MAX ? PACE_SPAN_MAX / total : 1;
    const out = [];
    let acc = 0;
    for (const s of steps) {
        acc += s * k;
        const at = base + Math.round(acc);
        out.push(out.length && at <= out[out.length - 1] ? out[out.length - 1] + 1 : at);
    }
    // 取整 / 防撞可能让最后一条比上限多出几毫秒：整体不超过 base + PACE_SPAN_MAX（压回去时仍保持严格递增）
    const cap = base + PACE_SPAN_MAX;
    for (let i = out.length - 1; i >= 0; i--) {
        const lim = i === out.length - 1 ? cap : out[i + 1] - 1;
        if (out[i] > lim) out[i] = lim;
    }
    return out;
}

// ═══════════════════════════ 角色的时间观念（2026-12-03） ═══════════════════════════
//
// 让模型知道「现在几点」「对方隔了多久才回」「聊天记录里哪儿隔了很久」。提示缓存的规矩（phone-prompt.js 文件头）：
//   - 每次都会变的（现在几点、这次隔了多久）只放在【最后那条 system】里（replyGapText）；
//   - 历史里的时间分隔行（gapLineText）只由前后两个气泡自己的时间决定，写的是绝对的「过了多久 + 那一刻的日期时间」，没有「X 分钟前」这种相对现在的说法：
//     发过一次之后永远是同一行字，前缀不变（时区变了才会变）；
//   - 第一条 system 里那段固定说明（TIME_RULE）只看预设的 timeHint，平时和自动请求一样。

/** 历史里相邻两个气泡隔了这么久以上，中间插一行时间分隔 */
export const TIME_GAP_MIN = 60 * 60 * 1000;
/** 「秒回」：对方这条和上一条（对方的上一句之后角色说的最后一句）隔了不到这么久（错开让回复时间超前，算出来 ≤ 0 也当秒回） */
export const QUICK_REPLY_MS = 60 * 1000;

const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const p2 = n => String(n).padStart(2, '0');

/** 一段时长的人话：「不到一分钟」「25 分钟」「3 小时 20 分钟」「7 小时」「2 天 3 小时」 */
export function durationText(ms) {
    const m = Math.floor(Math.max(0, ms) / 60000);
    if (m < 1) return '不到一分钟';
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60), mm = m % 60;
    if (h < 24) return h < 6 && mm ? `${h} 小时 ${mm} 分钟` : `${h} 小时`;
    const d = Math.floor(h / 24), hh = h % 24;
    return hh ? `${d} 天 ${hh} 小时` : `${d} 天`;
}

/** 历史里的时间分隔行：「—— 过了 5 小时 · 12月3日 星期三 21:05 ——」（日期时间是后一个气泡的本地时间） */
export function gapLineText(prevAt, at) {
    const d = new Date(at);
    return `—— 过了 ${durationText(at - prevAt)} · ${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]} ${p2(d.getHours())}:${p2(d.getMinutes())} ——`;
}

/** 模型照抄的时间分隔行：不变成气泡（phone-reply.js） */
export const isTimeGapLine = line => typeof line === 'string' && /^[—\-]{2}\s*过了/.test(line.trim());

/** 最后那条 system 里「这次对方隔了多久才回」的一句 */
export function replyGapText(ms) {
    if (!(ms > QUICK_REPLY_MS)) return '（这次对方几乎是秒回的。）';
    if (ms <= 10 * 60 * 1000) return `（这次对方过了 ${durationText(ms)}回的。）`;
    return `（这次对方隔了 ${durationText(ms)}才回。）`;
}

/**
 * 「对方这次隔了多久才回」：末尾这一串用户气泡里第一条的时间 − 它前面最后一条【不是用户】的气泡（私聊 = 角色；群 = 任何成员）的时间。
 * 末尾不是用户气泡（自动请求、空发送接着说）/ 前面没有对方的话 = null（不写这句）。只看 user / assistant 两种（群通知、灰字不算）。
 */
export function replyGapMs(messages) {
    const list = (Array.isArray(messages) ? messages : []).filter(m => m?.role === 'user' || m?.role === 'assistant');
    let i = list.length - 1;
    if (i < 0 || list[i].role !== 'user') return null;
    while (i > 0 && list[i - 1].role === 'user') i--;
    const prev = list[i - 1];
    if (!prev || !isNum(prev.at) || !isNum(list[i].at)) return null;
    return list[i].at - prev.at;
}

/** 第一条 system 里的固定说明（预设开着 timeHint 才拼；私聊和群聊共用） */
export const TIME_RULE = '留意时间：每次最后会告诉你现在几点、对方这次隔了多久才回；聊天记录里隔得久的地方有一行「—— 过了多久 · 日期时间 ——」（那是记录里的分隔，不是消息，不要照着写）。'
    + '可以像真人一样自然地对时间有反应——隔了很久才回、秒回、深夜还没睡、一大早就来找你——但不要每次都提时间。';
