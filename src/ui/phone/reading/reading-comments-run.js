// 读书评论：发请求（2026-12-29，types.js「补记：读书评论」；拼请求 / 解析是纯逻辑 src/reading-comments.js，读写 reading-comments-store.js）。
//
// 花钱的规矩（全在 runJob 里做到）：
//   1. 只有用户点了才跑：这个文件没有定时器、启动时不看、刷新后不自动接着跑（写到哪记在存储里，等用户点「继续」）。
//   2. 同一时间只跑一个（active）。每发一次请求之前重新查一遍能不能写（只读 / 停止保存 / 恢复中）——写不进去就别花钱。
//   3. 一次的结果（评论 + 写到哪，一个事务）写成功了，才发下一次。写失败 = 停。
//   4. 请求失败 / 用户停了 = 当场停，不重试。进度停在最后写成功的那一批，再点「继续」从那里接，前面的不会重发。
//   5. 请求成了、但回复里一条能用的段评都没有：这一批算他没话说，进度照推、接着往下；同一个人连着两批都这样才停（多半是拒答），那两批也不会重付。
//
// 为什么不占手机（claimPhone）：一键全书一跑可能几十分钟，占着的话这段时间里用户在手机上发的每条消息都得排队等它。
//   它和聊天回复写的是不同的记录（各自事务里现读现改），不会互相盖，和「RP 生成时手机照样能发」是一个道理。
//   代价：可能有两个请求同时在路上；手机的忙碌标记看不到它，所以恢复备份另外问 commentRun()（ui/backup.js importBlocked）。
//   不挂 3 分钟总超时（那是给没有停止键的自动请求用的）：几万字的请求、会思考的模型慢几分钟是正常的，而且这里能停。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { generate } from '../../../llm.js';
import { uid } from '../../dom.js';
import { state } from '../../state.js';
import { phoneMem, ensurePhoneLoaded, phoneWriteBlocked } from '../phone-store.js';
import { readCard, modelProblem } from '../phone-gen.js';
import { phoneModelRef, resolveBookPreset } from '../../../phone-data.js';
import { bookPresetForRequest } from '../../../reading-presets.js';
import { entriesForCard } from '../../../books.js';
import { effectiveWiSettings } from '../../../worldinfo.js';
import { bookEntry, loadIndex, getBook, getHighlights } from './reading-store.js';
import { getBookComments, saveBatch, saveReview } from './reading-comments-store.js';
import {
    bookModelRef, batchSizeOf, bookParas, planBatches, posOfPara, ownPastLines, othersLines,
    commentMessages, reviewMessages, parseCommentReply, placeComments, parseReview, COMMENT_MAX_TOKENS, REVIEW_MAX_TOKENS, BOOK_COMMENTS_MAX,
} from '../../../reading-comments.js';

/** 正在跑的那一个：{state: BookRunState, abort}；没有 = null */
let active = null;
const listeners = new Set();
/** 开始 / 每次请求前后 / 结束都叫：fn(BookRunState|null)。返回取消函数 */
export function onCommentRun(fn) { listeners.add(fn); return () => listeners.delete(fn); }
/** 正在跑的进度（一份拷贝）；没在跑 = null */
export const commentRun = () => (active ? { ...active.state } : null);
/** 停止：在途的那次请求中断、半截不要，前面写好的都在 */
export function stopComments() {
    if (!active) return;
    active.state.stopping = true;
    notify();
    active.abort.abort();
}
function notify(onProgress = active?.onProgress) {
    const s = commentRun();
    for (const fn of [...listeners, ...(s && onProgress ? [onProgress] : [])]) { try { fn(s); } catch (e) { console.error(e); } }
}
// 写入权被别的页面顶走（同 phone-gen.js）：再也写不进去了，马上停，别接着花钱
if (typeof window !== 'undefined') window.addEventListener('smalltalk:writer-lost', () => stopComments());

const modelRefNow = () => bookModelRef(phoneMem.record, phoneModelRef(phoneMem.record, state.chatModel));

/** 书评用的模型能不能用。modelProblem 里那句「手机用的模型没配好」在这里换个说法（没另设时它就是手机的模型） */
function modelBlocked() {
    const why = modelProblem(modelRefNow());
    return why === '手机用的模型没配好' ? '书评用的模型没配好' : why;
}

/** 现在能不能开始写：能 = null，否则是给人看的原因 */
export const bookRunBlocked = () => phoneWriteBlocked() ?? (active ? '正在写书评，等它结束（或先停下）' : null) ?? modelBlocked();

// ───────────────────────────── 准备：这次要发哪些请求 ─────────────────────────────

/** 错误：要告诉用户的原因（runJob / estimateRun 接住，不当程序出错） */
class RunError extends Error {}

/**
 * 读书、读评论、挑角色、排批次。estimateRun 和真跑用同一份，所以界面上显示的次数和实际发的对得上。
 * 先是全部段评（batches：一批原文、这一批谁来读，一个人 = 一次请求），写完了再按勾选顺序一人一篇总书评（reviews）。
 * @returns {Promise<{title, book, paras, who: Map<string, Object>, batches: {from, to, ids: string[]}[], reviews: string[], total: number, resuming: boolean}>}   who：卡 id → 卡，按勾选顺序
 */
async function prepare({ kind, bookId, cardId }) {
    await ensurePhoneLoaded();
    await loadIndex();
    const entry = bookEntry(bookId);
    if (!entry) throw new RunError('这本书已经不在书架上了');
    const book = await getBook(bookId);
    if (!book) throw new RunError('这本书的正文读不出来');
    const comments = await getBookComments(bookId);
    const wanted = kind === 'review' ? [cardId] : comments.cards;
    if (!wanted.length) throw new RunError('这本书还没有勾角色');
    const who = new Map();
    for (const id of wanted) { const card = await readCard(id); if (card) who.set(id, card); }   // 卡删了的跳过，不挡别人
    if (!who.size) throw new RunError('勾的角色卡都已经删了');
    const base = { title: entry.title, book, who };
    if (kind === 'review') return { ...base, paras: [], batches: [], reviews: [cardId], total: 1, resuming: false };
    const paras = bookParas(book.segs);
    if (!paras.length) throw new RunError('这本书里没有文字');
    const ids = [...who.keys()];
    const batches = planBatches(paras, ids, comments.prog, batchSizeOf(phoneMem.record));
    // 总书评是拿它自己的段评写的：一条都没有（用户删光了）、这次也不会写新的 = 跳过，不然每次「继续」都停在他身上，后面的人永远轮不到
    const reviews = ids.filter(id => !comments.prog[id]?.done && (batches.some(b => b.ids.includes(id)) || comments.items.some(x => x.card === id)));
    return { ...base, paras, batches, reviews, total: batches.reduce((n, b) => n + b.ids.length, 0) + reviews.length, resuming: ids.some(id => comments.prog[id]) };
}

/** runBook 现在点下去会发几次请求（不发请求、不写东西），界面显示状态用 */
export async function estimateRun({ kind = 'book', bookId }) {
    try {
        const { who, batches, reviews, paras, total, resuming } = await prepare({ kind, bookId });
        let chars = 0;
        for (const b of batches) for (let i = b.from; i < b.to; i++) chars += (paras[i].end - paras[i].start) * b.ids.length;
        const cards = [...who.keys()];
        return { requests: total, batches: total - reviews.length, chars, cards, skipped: cards.filter(id => !reviews.includes(id) && !batches.some(b => b.ids.includes(id))).length,
            reviews: reviews.length, resuming };
    } catch (e) {
        return { requests: 0, batches: 0, chars: 0, cards: [], skipped: 0, reviews: 0, resuming: false, error: e?.message ?? String(e) };
    }
}

// ───────────────────────────── 跑 ─────────────────────────────

/** 选中的那套书评预设，现场从酒馆格式挑出要用的：{texts, params} */
const presetNow = () => bookPresetForRequest(resolveBookPreset(phoneMem.record));

/**
 * 拼请求要用的、两种请求都一样的那几样：书评预设、角色卡、世界书。发的那一刻现取：跑的过程中用户改了，下一次就按新的。
 * now：同一批几个人用同一个时刻，不然预设里写了 {{time}} 的话他们的前缀就不一样了（见 commentMessages）。
 */
const setting = (id, card, now) => ({ preset: presetNow(), card, entries: entriesForCard(card, id, state.books), wi: effectiveWiSettings(state.wi), now });

/** 发一次。shared：这一批原文这次不止一个人读——才请上游写缓存（Claude 写缓存要加钱，没人来读就是白花；别家是自动的，不看这个） */
const ask = (messages, maxTokens, shared) => {
    const ref = modelRefNow();
    return generate(messages, {
        signal: active.abort.signal, endpoint: ref.endpoint, model: ref.model || undefined,
        params: { ...presetNow().params, max_tokens: maxTokens },   // 采样用书评预设的，回复长度由程序定
        promptCache: shared && state.promptCache !== false,
        usageLog: false,
    });
};

/** 每次请求前：停了没有、还能不能写、模型还在不在（跑的过程中用户可能删了接口、改了模型） */
function checkGo() {
    if (active.abort.signal.aborted) throw new DOMException('停止', 'AbortError');
    const why = phoneWriteBlocked() ?? modelBlocked();
    if (why) throw new RunError(why);
}

/**
 * 唯一发请求的地方。永不抛错，结果见 types.js BookRunResult。
 */
async function runJob(o) {
    const res = { ok: false, requests: 0, added: 0, reviews: 0 };
    try { await ensurePhoneLoaded(); } catch (e) { return { ...res, error: e?.message ?? String(e) }; }
    const why = bookRunBlocked();
    if (why) return { ...res, error: why };
    // 从查到占之间没有 await
    active = { abort: new AbortController(), onProgress: o.onProgress, state: { bookId: o.bookId, kind: o.kind, done: 0, total: 0, cardId: '', name: '', phase: 'comments', stopping: false } };
    const st = active.state;
    try {
        const p = await prepare(o);
        st.total = p.total;
        const { segs } = p.book;
        const begin = (id, name, phase) => {
            Object.assign(st, { cardId: id, name, phase });
            checkGo();
            notify();
            res.requests++;
        };
        const nameOf = id => p.who.get(id).name || 'Assistant';
        /** 每次请求前：跑的过程中这张卡被删了 = 跳过他的这一次（总数减一，不算失败），别接着替他花钱 */
        const cardGone = async id => {
            if (await readCard(id)) return false;
            st.total--;
            notify();
            return true;
        };
        const blanks = new Set();   // 上一批一条能用的都没写出来的人（只在这一次运行里算）
        // 一批原文几个人紧挨着读，再换下一批（用户定的：第二个人起吃得到上游的提示缓存；隔久了缓存就过期了）
        for (const step of p.batches) {
            const now = new Date();
            for (const id of step.ids) {
                const card = p.who.get(id), charName = nameOf(id);
                // 每次现读：前一个人刚写的、用户这期间删改的，都算数
                const comments = await getBookComments(o.bookId);
                if (comments.items.length >= BOOK_COMMENTS_MAX) throw new RunError(`这本书的段评已经有 ${BOOK_COMMENTS_MAX} 条了，删掉一些再写`);
                const highlights = await getHighlights(o.bookId);
                const messages = commentMessages({ ...setting(id, card, now), title: p.title, segs, paras: p.paras, step, own: ownPastLines(comments, id), others: othersLines({ comments, highlights, cardId: id, paras: p.paras, step }) });
                if (await cardGone(id)) continue;
                begin(id, charName, 'comments');
                const reply = await ask(messages, COMMENT_MAX_TOKENS, step.ids.length > 1);
                if (active.abort.signal.aborted) throw new DOMException('停止', 'AbortError');
                const items = placeComments(parseCommentReply(reply, { charName }), { segs, paras: p.paras, step, cardId: id, newId: uid, now: Date.now() });
                // 一条都没有（没话说 / 拒答 / 格式全错）：钱已经花了，进度照样往前推，不然每点一次「继续」都重付这一批
                const n = await saveBatch(o.bookId, { cardId: id, name: charName, items, from: posOfPara(p.paras, step.from, segs.length), to: posOfPara(p.paras, step.to, segs.length) });
                if (n === null) throw new RunError('这本书已经不在书架上了');
                res.added += n;
                st.done++;
                notify();
                // 同一个人连着两批都这样 = 多半是拒答了，停下，别把后面的都花掉
                if (items.length) blanks.delete(id);
                else if (blanks.has(id)) throw new RunError(`${charName} 连着两批都没写出东西（多半是模型拒答了）`);
                else blanks.add(id);
            }
        }
        for (const id of p.reviews) {
            const charName = nameOf(id);
            const messages = reviewMessages({ ...setting(id, p.who.get(id), new Date()), title: p.title, segs, toc: p.book.toc, comments: await getBookComments(o.bookId), cardId: id });
            if (!messages) {
                if (o.kind === 'review') throw new RunError('还没有写过段评，写不了总书评');
                st.total--;   // 跑的过程中用户把他的段评删光了：同 prepare，跳过，不算失败
                notify();
                continue;
            }
            if (await cardGone(id)) continue;
            begin(id, charName, 'review');
            const text = parseReview(await ask(messages, REVIEW_MAX_TOKENS, false));
            if (active.abort.signal.aborted) throw new DOMException('停止', 'AbortError');
            // 拒答 / 跑题：不存（原来那篇还在）、进度不标写完，不重试
            if (!text) throw new RunError(`${charName} 没写出总书评（回复里没有 [总书评] 标记，多半是拒答或跑题）`);
            if (!await saveReview(o.bookId, { cardId: id, name: charName, text, segCount: segs.length })) throw new RunError('这本书已经不在书架上了');
            res.reviews++;
            st.done++;
            notify();
        }
        res.ok = true;
        if (!p.total) res.done = true;   // 一次都没有要发的 = 全书都写完了。不从头再来（用户定的）
    } catch (e) {
        if (e?.name === 'AbortError' || active.abort.signal.aborted) res.stopped = true;
        else {
            res.error = e?.message ?? String(e);   // 来自 llm.js / 存储层，本来就不带 key（各自抹过）
            if (st.cardId) res.cardId = st.cardId;
            if (!(e instanceof RunError)) console.warn('[书评] 停在一次失败上', res.error);
        }
    } finally {
        active = null;
        notify();
    }
    return res;
}

/** 写全书：一批原文几个人紧挨着读，段评全写完再各写一篇总书评；从各自记到的地方接，全写完了 = 不发（done） */
export const runBook = ({ bookId, onProgress }) => runJob({ kind: 'book', bookId, onProgress });
/** 只（重新）写一篇总书评 */
export const runReview = ({ bookId, cardId, onProgress }) => runJob({ kind: 'review', bookId, cardId, onProgress });
