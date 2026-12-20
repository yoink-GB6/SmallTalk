// Reading 分享划线时带上的「前文」（2026-12-20，types.js「补记：手机聊天记忆」第二部分）：纯逻辑，Node 里可测（test/phone-memory.test.mjs 一起测）。
// 用户在 Reading 里选一段 →「发给…」→ 那段话照旧填进输入框；选中位置【之前】的一段正文（字数用户调，默认一万）作为隐藏前文挂在草稿上，
// 发出去的那条用户消息带可选字段 PhoneMessage.bookCtx = {title, before}（快照）。气泡上只显示一行小字，正文不显示；
// 发给聊天模型的历史里这条消息前面多一段「[《书名》里，这段话之前的内容：…]」（phone-prompt.js historyMessages，和引用 / 转发在同一处），
// 【只在模型还没回过这条消息时】带（同图片「模型只看一次」：phone-queue.js freshUserMessages），之后的请求里只剩用户写的字。
// 记忆整理的转写、多选转发、引用、收藏都只用消息的 content，不带前文。
// （以后要做的 [查书:书名｜关键词] 会按书名在书架上找书、本机全文搜：取段落的 textBefore 是纯函数，可以直接复用。）

/**
 * 前文带多少字：用户在 Me →「聊天设置」里调（PhoneRecord.bookCtxLen，默认 BOOK_CTX_DEFAULT 不写字段；0 = 不带）。
 * 小说里一千字太少（用户 2026-12-20 改的），默认一万；上限 BOOK_CTX_MAX 二十万（再多一次请求就太贵了，也超过多数模型的上下文）。
 * 只在用户发这条消息的那一次请求里发给模型（见 bookCtxPrefix 的说明），所以长一点也只花一次。
 */
export const BOOK_CTX_DEFAULT = 10000;
export const BOOK_CTX_MAX = 200000;

/** PhoneRecord.bookCtxLen 的规范化：0–BOOK_CTX_MAX 的整数；等于默认 / 坏值 = undefined（不写字段） */
export function normalizeBookCtxLen(v) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return undefined;
    const k = Math.min(BOOK_CTX_MAX, Math.max(0, Math.round(n)));
    return k === BOOK_CTX_DEFAULT ? undefined : k;
}
/** 现在生效的字数（record = PhoneRecord） */
export const bookCtxLenOf = record => normalizeBookCtxLen(record?.bookCtxLen) ?? BOOK_CTX_DEFAULT;
/** 书名最多几个字（存进消息里的快照） */
export const BOOK_CTX_TITLE_MAX = 100;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 书名：压成一行、去首尾空白、截到 BOOK_CTX_TITLE_MAX；空 = '未命名' */
const cleanTitle = v => Array.from(String(typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim()).slice(0, BOOK_CTX_TITLE_MAX).join('').trim() || '未命名';

/**
 * PhoneMessage.bookCtx 的读入清洗（phone-data.js normalizeMessages，只认用户消息上的）：before 不是非空字符串 = null（丢掉字段、消息留着）；
 * before 超过 BOOK_CTX_MAX 只留最后那段（离选中的地方最近的）。
 * @returns {{title: string, before: string}|null}
 */
export function normalizeBookCtx(v) {
    if (!isObj(v) || typeof v.before !== 'string') return null;
    let before = v.before.trim();
    if (!before) return null;
    if (before.length > BOOK_CTX_MAX) before = before.slice(-BOOK_CTX_MAX);
    return { title: cleanTitle(v.title), before };
}

/** 句子 / 段落的边界（前文从这些后面开始，免得从半句话开始） */
const SENT_END = /[。！？!?…；;」』”\n]/;

/**
 * 选中位置之前的正文（Reading「发给…」时调）：segs = 书的段，a = 选区起点 {seg, offset}。
 * 往前取到最多 max 字（跨段时段之间用换行连，同 reading.js spanText）；被截断时从窗口里第一个段落边界（换行）起，
 * 没有换行就从第一个句子边界起（都在窗口的前半里找；找不到就原样），所以开头不是半句话。取不到位置 / 前面没有字 / max 是 0 = ''（= 不带前文）。
 * @param {string[]} segs
 * @param {{seg: number, offset: number}} a
 * @param {number} [max]   字数（bookCtxLenOf 的结果）
 */
export function textBefore(segs, a, max = BOOK_CTX_DEFAULT) {
    max = Math.min(BOOK_CTX_MAX, Math.max(0, Math.round(Number(max) || 0)));
    if (!max) return '';
    if (!Array.isArray(segs) || !isObj(a) || !Number.isInteger(a.seg) || a.seg < 0 || a.seg >= segs.length) return '';
    const parts = [];
    let total = 0, cut = false;
    for (let i = a.seg; i >= 0; i--) {
        const s = String(segs[i] ?? '');
        const t = i === a.seg ? s.slice(0, Math.max(0, Math.min(s.length, a.offset | 0))) : s;
        parts.unshift(t);
        total += t.length + (i === a.seg ? 0 : 1);
        if (total >= max) { cut = i > 0 || total > max; break; }
    }
    let text = parts.join('\n');
    if (text.length > max) { text = text.slice(-max); cut = true; }
    if (cut) {
        const half = Math.floor(text.length / 2);
        const nl = text.indexOf('\n');
        if (nl >= 0 && nl < half) text = text.slice(nl + 1);
        else { const m = text.slice(0, half).search(SENT_END); if (m >= 0) text = text.slice(m + 1); }
        // 一个代理对的后半落在开头（从字中间截的）：去掉那半个
        const c = text.charCodeAt(0);
        if (c >= 0xDC00 && c <= 0xDFFF) text = text.slice(1);
    }
    return text.trim();
}

/**
 * 发给聊天模型的历史里，这条消息正文前面加的那一段（phone-prompt.js historyMessages；平时 / 自动请求 / 「拼装」预览同一条路）。
 * 前文里的「]」换成全角「］」（和引用快照同样处理，免得提前收尾）。没有 bookCtx = ''（请求逐字节不变）。
 */
export function bookCtxPrefix(m) {
    const c = normalizeBookCtx(m?.bookCtx);
    if (!c) return '';
    return `[《${c.title.replace(/[\]》]/g, '')}》里，这段话之前的内容：${c.before.replace(/\]/g, '］')}]\n`;
}

/** 气泡下面那一行小字（界面用） */
export const bookCtxNote = c => `附带了《${normalizeBookCtx(c)?.title ?? '未命名'}》的前文`;
