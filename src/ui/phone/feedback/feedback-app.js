// Feedback（意见箱，2026-12-09）：朋友们给站长（这个项目的用户本人）留匿名反馈的地方。
//
// 两种视图：
//   · 访客（默认）：一条私密对话，像客服聊天——自己发的在右、站长回给自己的在左，站长发的公告 / 投票按时间插在中间（卡片）。
//     投票只有「支持」「反对」两个按钮，访客只看得到自己投了什么（再点一次 = 取消，点另一个 = 改投），看不到票数。
//   · 管理员（站长）：连点标题「Feedback」5 次 → 输口令（密码框）→ 服务端核对通过后口令存在这台设备上，以后打开就是管理视图。
//     首页 = 所有访客的会话列表（短代号 + 最后一条 + 未回复标记，最近活动在前）+ 公告列表（带票数、能删）+「发公告」+「退出管理」；
//     点一个会话进去 = 和这个访客的对话，能回复、能删消息。点进会话算后退键的一层（onAppLayers），后退 = 回列表；这里不 pushState。
//
// 数据层 src/feedback.js（fetch 直连 Supabase 的几个 RPC；请求里只有公开 anon key + 暗号 / 口令 + 用户亲手写的内容）。本机三个小键见 feedback-store.js。
// 【安全】服务端来的文字（消息、公告）谁都能写，一律经 h() 当纯文字放进去（textContent），不过 Markdown / HTML 管线；页面里存着模型的 key。
//   口令只在输入框、localStorage 和请求体里：不进 toast、不进报错、不进日志。
// 【什么时候发请求】每次进入应用（从桌面点进来 / 收起手机再打开回到这里；同一次进入只拉一次）、列表顶部下拉刷新（pull-refresh.js，和 Ideas 共用）、
//   应用开着时页面从后台回到前台。没有刷新按钮，没有定时轮询。
//   页面启动时：本机已经有暗号（打开过这个应用）或存着管理口令，才在启动后拉一次，用来亮桌面图标上的红点；从没打开过的人启动时不发任何请求。
// 【不发模型请求】和手机的自动请求、忙碌状态、写入锁都无关（只读标签页里也照常能看能发：数据不在本机存储里）。
//
// 发送是乐观更新（学 Ideas）：点发送气泡立刻出现、带「发送中」；失败标成「没发出去，点一下重试」，不卡界面。
// 接缝：apps.js 遇到 'feedback' 调 buildFeedbackBody() 要内容区、标题的 onclick 是 feedbackTitleTap。
//
// 附件（2026-12-16）：一条消息可以带一个 {name, text}（访客把自己的正则 / 脚本发给站长；站长回复也能带一个发回去）。
//   入口「附件」(fb-attach)：访客弹框里「选文件」或从自己的库里挑（全局正则、当前卡的正则、当前卡的脚本，转成和各自「导出」一样的 JSON）；
//   管理员只有选文件。选好后输入框上方一行「附件：名字（N 字）」+ 取消，只在内存里（不存本机、不进备份），发出去 / 切视图就清掉。
//   没写字只有附件也能发（自动填「[附件] 名字」）。附件里像有密钥时先问一句（默认取消）。
//   气泡上只显示「附件：名字」+「下载」：点了才去取正文、直接存成文件。【附件正文绝不放进页面、绝不自动导入】；名字也只当纯文字。
//   从库里挑要读应用的数据：和 chat-ui.js / me-model.js 一样直接 import ui/state.js 的 state（只在函数体里读），
//   加上纯数据模块 scripts.js / regex-edit.js / card-export.js 里和「导出」按钮同一套的序列化函数。
import { h, toast, download } from '../../dom.js';
import { setPtr, bindPullRefresh } from '../pull-refresh.js';
import { onAppHome, onAppBack, onPhoneShown, onAppLayers, phoneNavChanged, setAppBadge, isPhoneOpen, phoneView } from '../phone.js';
import { clockText, dayKey, dayLabel, listTime } from '../chat/chat-ui.js';
import { openDialog, askConfirm } from '../../dialog.js';
import {
    feedbackApi, refuseContent, timeline, shortCode, visitorUnread, visitorLatest, adminUnread, adminLatest, PASS_MIN,
    refuseAttach, attachOnlyContent, isAttachOnlyText, looksLikeSecret, safeAttachFileName, errorText, ATTACH_TEXT_MAX,
} from '../../../feedback.js';
import { loadToken, ensureToken, loadAdmin, saveAdmin, clearAdmin, loadSeen, saveSeen } from './feedback-store.js';
import { state } from '../../state.js';   // 循环依赖：只在函数体里读（「从库里选附件」用）
import { cardScripts, scriptFileObject } from '../../../scripts.js';
import { serializeRegexScript, regexFileName } from '../../../regex-edit.js';
import { safeFileName } from '../../../card-export.js';

const BOOT_DELAY_MS = 1500;   // 启动后等一会儿再拉（亮红点用），不和页面启动抢网络
const TAPS = 5, TAP_WINDOW_MS = 3000;

// 状态都在模块里（画面只建一次）
const S = {
    api: feedbackApi,
    gen: 0,              // 每次切换访客 / 管理员视图 +1：切换之前发出的请求回来时直接丢掉
    started: false,
    // 访客
    messages: [], posts: [], status: 'idle', error: '',     // status: idle | loading | ready | error
    pending: [],         // 乐观更新中的自己的消息：{tmp, content, at, state: 'sending'|'failed', error}
    voting: new Set(),   // 正在投票的公告 id（同一条不并发）
    pulling: false,      // 下拉刷新进行中
    // 管理员
    threads: [], aposts: [], aStatus: 'idle', aError: '',
    thread: null,        // 正在看的会话 id（null = 在列表）
    tmsgs: [], tStatus: 'idle', tError: '', tpending: [],
    seq: 0,
    attach: null,        // 已选、还没发的附件 {name, text}（只在内存；访客 / 管理员回复共用这一格，切视图、进出会话时清掉）
};
const el = {};
const isAdmin = () => !!loadAdmin();
const shown = () => isPhoneOpen() && phoneView() === 'feedback';

// ───────────────────────────── 红点 ─────────────────────────────
/** 拉到新数据后：应用正显示着 = 记下「看到这里了」、灭红点；没显示 = 有比上次看到的更新的就亮红点 */
function syncBadge() {
    const admin = isAdmin();
    if (admin ? S.aStatus !== 'ready' : S.status !== 'ready') return;
    const latest = admin ? adminLatest(S.threads) : visitorLatest(S.messages, S.posts);
    if (shown()) { saveSeen(latest); setAppBadge('feedback', false); return; }
    setAppBadge('feedback', admin ? adminUnread(S.threads, loadSeen()) : visitorUnread(S.messages, S.posts, loadSeen()));
}

// ───────────────────────────── 拉取 ─────────────────────────────
/** 拉一次（按当前视图：访客拉自己的对话；管理员拉会话列表 + 公告，进着某个会话时再拉那个会话）。quiet = 启动时那次：不画「加载中」 */
async function refresh({ quiet = false, user = false } = {}) {
    S.started = true;
    if (isAdmin()) return refreshAdmin(quiet, user);
    const token = quiet ? loadToken() : ensureToken();
    if (!token) return;
    const gen = S.gen;
    if (!quiet && S.status !== 'ready') { S.status = 'loading'; paint(); }
    const r = await S.api.fetch(token);
    if (gen !== S.gen) return;
    if (r.ok) { S.messages = r.messages; S.posts = r.posts; S.status = 'ready'; S.error = ''; } else {
        S.error = r.error;
        if (S.status !== 'ready') S.status = 'error'; else if ((!quiet || user) && shown()) toast(`没刷新成功：${r.error}`, 'error');
    }
    paint();
    syncBadge();
}

async function refreshAdmin(quiet, user = false) {
    const pass = loadAdmin(), gen = S.gen;
    if (!quiet && S.aStatus !== 'ready') { S.aStatus = 'loading'; paint(); }
    const [t, p] = await Promise.all([S.api.adminThreads(pass), S.api.adminPosts(pass)]);
    if (gen !== S.gen) return;
    if (t.code === 'denied' || p.code === 'denied') { deniedLogout(); return; }
    if (t.ok && p.ok) { S.threads = t.threads; S.aposts = p.posts; S.aStatus = 'ready'; S.aError = ''; } else {
        S.aError = (t.ok ? p : t).error;
        if (S.aStatus !== 'ready') S.aStatus = 'error'; else if ((!quiet || user) && shown()) toast(`没刷新成功：${S.aError}`, 'error');
    }
    paint();
    syncBadge();
    if (S.thread) await loadThread(S.thread);   // await：下拉刷新的提示条要等会话也拉完才收
}

async function loadThread(thread) {
    const gen = S.gen;
    const first = S.tStatus !== 'ready';   // 第一次进会话：画完滚到底；重新拉：只在本来就贴着底时跟到底（不把视野弹走）
    if (first) { S.tStatus = 'loading'; paint(); }
    const r = await S.api.adminThread(loadAdmin(), thread);
    if (gen !== S.gen || S.thread !== thread) return;
    if (r.code === 'denied') { deniedLogout(); return; }
    if (r.ok) { S.tmsgs = r.messages; S.tStatus = 'ready'; S.tError = ''; } else { S.tError = r.error; if (S.tStatus !== 'ready') S.tStatus = 'error'; else toast(`没刷新成功：${r.error}`, 'error'); }
    paint(first);
}

// ───────────────────────────── 下拉刷新 + 每次进入刷新 ─────────────────────────────
/** 用户下拉：静默拉一次（第一次没拉成功过的话照常显示加载状态），失败要提示；拉的时候提示条显示「刷新中……」 */
async function pullRefresh() {
    if (S.pulling) { setPtr(el.ptr, 'sync', 0, '刷新中……'); return; }   // 已经在拉：提示条回到「刷新中」，等那一次结束一起收
    S.pulling = true;
    setPtr(el.ptr, 'sync', 0, '刷新中……');
    try { await refreshOnce({ quiet: isReady(), user: true }); } finally { S.pulling = false; setPtr(el.ptr, 'hidden'); }
}
/** 在途的那次拉取：进入应用 / 下拉 / 回前台的拉取共用，已经在拉时再触发 = 等同一次结束，不并发发第二次（下拉在刚进来自动拉的那一两秒里也能拉） */
let flight = null;
function refreshOnce(opts) {
    if (!flight) flight = refresh(opts).finally(() => { flight = null; });
    return flight;
}
const isReady = () => (isAdmin() ? S.aStatus : S.status) === 'ready';

/** 进入应用（从桌面点进来 / 收起手机再打开回到这里）：拉一次。onAppHome 和 onPhoneShown 在同一次进入里都会触发，1 秒内只算一次 */
let enteredAt = 0;
function enterRefresh() {
    const now = Date.now();
    if (now - enteredAt < 1000) return;
    enteredAt = now;
    refreshOnce({ quiet: S.started && isReady() });   // 第一次（或上次没拉成）仍显示加载状态；已有内容的静默拉，不闪
}

// ───────────────────────────── 管理员：进出 ─────────────────────────────
/** 切视图时：作废在途请求、清掉另一种视图的数据 */
function resetAll() {
    S.gen++;
    Object.assign(S, { messages: [], posts: [], status: 'idle', error: '', pending: [], threads: [], aposts: [], aStatus: 'idle', aError: '', thread: null, tmsgs: [], tStatus: 'idle', tError: '', tpending: [], attach: null });
    S.voting.clear();
    phoneNavChanged();
}
/** 存着的口令服务端不认了（换过口令 / 试错太多被锁）：退出管理，回到访客视图 */
function deniedLogout() {
    clearAdmin();
    resetAll();
    toast('管理口令不对了，已退出管理（试错太多时要等十分钟）', 'error');
    paint();
    refresh();
}
function logout() {
    clearAdmin();
    resetAll();
    setAppBadge('feedback', false);
    toast('已退出管理', 'ok');
    paint();
    refresh();
}

let taps = [];
/** 标题被点了一下：TAP_WINDOW_MS 里点满 5 次 → 输口令（已经是管理员就什么都不做） */
export function feedbackTitleTap() {
    if (isAdmin()) return;
    const now = Date.now();
    taps = [...taps.filter(t => now - t < TAP_WINDOW_MS), now];
    if (taps.length < TAPS) return;
    taps = [];
    askPass();
}

/** 输口令的弹框：密码框（dialog.js 的 askText 只有普通文字框，所以用 openDialog 自己排）。核对在服务端；错误提示里不带口令 */
function askPass() {
    const shell = openDialog('fb-pass', '管理口令');
    const input = h('input', { type: 'password', class: 'ph-chat-dlg-input', 'data-fk': 'fb-pass-input', autocomplete: 'current-password', 'aria-label': '管理口令' });
    const msg = h('p', { class: 'dim', 'data-fk': 'fb-pass-msg', hidden: true });
    const ok = async () => {
        const pass = input.value.trim();
        if (Array.from(pass).length < PASS_MIN) { msg.textContent = `口令至少 ${PASS_MIN} 个字`; msg.hidden = false; return; }
        shell.setBusy(true);
        const r = await S.api.adminCheck(pass);
        if (shell.closed()) return;
        shell.setBusy(false);
        if (!r.ok) { msg.textContent = r.error; msg.hidden = false; input.select(); return; }
        saveAdmin(pass);
        shell.close(true);
        resetAll();
        toast('已进入管理', 'ok');
        paint();
        refresh();
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ok(); } });
    shell.panel.append(
        h('div', { class: 'bk-body imp-body' }, input, msg),
        h('div', { class: 'bk-foot' },
            h('button', { type: 'button', 'data-fk': 'fb-pass-cancel', onclick: () => shell.close(null) }, '取消'),
            h('button', { type: 'button', class: 'primary', 'data-fk': 'fb-pass-ok', onclick: ok }, '确定')));
    document.body.append(shell.overlay);
    input.focus();
}

// ───────────────────────────── 发送（乐观更新）─────────────────────────────
let asking = false;   // 「附件里好像有密钥」的确认框开着：再点发送不叠第二个
async function send() {
    const attach = S.attach;
    if (attach) {
        if (asking) return;
        if (looksLikeSecret(attach.text)) {
            asking = true;
            const yes = await askConfirm({
                title: '附件里好像有密钥，确定要发吗？', text: '看着像 API key / token 的东西会原样发给对方。不确定的话先取消，把那几行删掉再选。',
                ok: '照样发', fk: 'fb-secret', okFk: 'fb-secret-ok', cancelFk: 'fb-secret-cancel',
            }).finally(() => { asking = false; });
            if (!yes || S.attach !== attach) return;   // 取消（默认焦点就在取消上）；或者等的时候附件被换掉 / 清掉了
        }
        if (isAdmin() && !S.thread) return;
    }
    const text = el.ta.value;
    // 只有附件、没写字：自动填一句（服务端要求 content 非空）
    const content = attach && !text.trim() ? attachOnlyContent(attach.name) : text;
    const bad = refuseContent(content);
    if (bad) { if (content.trim()) toast(bad.error, 'error'); return; }
    el.ta.value = '';
    grow();
    const p = { tmp: ++S.seq, content: content.trim(), typed: text, attach, at: Date.now(), state: 'sending', error: '' };
    if (isAdmin()) { if (!S.thread) return; p.thread = S.thread; S.tpending.push(p); } else S.pending.push(p);
    S.attach = null;
    paint(true);
    deliver(p);
}

/** 附件本身的问题（对面老版本不认 / 太大 / 不对）：重试也没用，撤回这条、把字和附件放回输入区 */
const ATTACH_FAIL = new Set(['no_attach', 'attach_too_big', 'bad_attach']);

async function deliver(p) {
    const gen = S.gen;
    p.state = 'sending';
    paint();
    const admin = !!p.thread;
    const r = admin ? await S.api.adminReply(loadAdmin(), p.thread, p.content, p.attach) : await S.api.send(ensureToken(), p.content, p.attach);
    if (gen !== S.gen) return;
    if (admin && r.code === 'denied') { deniedLogout(); return; }
    if (!r.ok && p.attach && ATTACH_FAIL.has(r.code) && (!admin || S.thread === p.thread)) {
        if (admin) S.tpending = S.tpending.filter(x => x !== p); else S.pending = S.pending.filter(x => x !== p);
        if (!el.ta.value.trim()) { el.ta.value = p.typed; grow(); }   // 用户写的字不丢（这期间又写了新的就不覆盖）
        if (!S.attach) S.attach = p.attach;
        toast(r.error, 'error');
        paint(true);
        return;
    }
    if (r.ok) {
        if (admin) {
            S.tpending = S.tpending.filter(x => x !== p);
            if (S.thread === p.thread && !S.tmsgs.some(m => m.id === r.message.id)) S.tmsgs = [...S.tmsgs, r.message];
            const t = S.threads.find(x => x.thread === p.thread);
            if (t) Object.assign(t, { lastAt: r.message.at, lastFromAdmin: true, lastContent: p.content.slice(0, 80), count: t.count + 1 });
        } else {
            S.pending = S.pending.filter(x => x !== p);
            if (!S.messages.some(m => m.id === r.message.id)) S.messages = [...S.messages, r.message];
        }
    } else { p.state = 'failed'; p.error = r.error; }
    paint(true);
}

/** 投票（访客）：点已选的那个 = 取消；先改界面，失败回滚 */
async function vote(post, want) {
    if (S.voting.has(post.id)) return;
    const prev = post.myVote, next = prev === want ? 0 : want;
    S.voting.add(post.id);
    post.myVote = next;
    paint();
    const gen = S.gen;
    const r = await S.api.vote(ensureToken(), post.id, next);
    S.voting.delete(post.id);
    if (gen !== S.gen) return;
    if (r.ok) post.myVote = r.myVote; else { post.myVote = prev; toast(`没投上：${r.error}`, 'error'); }
    paint();
}

// ───────────────────────────── 管理员动作 ─────────────────────────────
function openThread(thread) {
    S.thread = thread; S.tmsgs = []; S.tStatus = 'idle'; S.tError = ''; S.tpending = []; S.attach = null;
    paint(true);
    phoneNavChanged();   // 后退键：多了一层（会话 → 列表）
    loadThread(thread);
}
function closeThread() {
    if (!S.thread) return;
    S.thread = null; S.tpending = []; S.attach = null;
    paint();
    phoneNavChanged();
}

async function deleteMessage(m) {
    const yes = await askConfirm({ title: '删除这条消息？', text: '删了访客那边也看不到了。', ok: '删除', fk: 'fb-confirm', okFk: 'fb-confirm-ok', cancelFk: 'fb-confirm-cancel' });
    if (!yes || !isAdmin()) return;
    const gen = S.gen;
    const r = await S.api.adminDeleteMessage(loadAdmin(), m.id);
    if (gen !== S.gen) return;
    if (r.code === 'denied') { deniedLogout(); return; }
    if (!r.ok) { toast(`没删掉：${r.error}`, 'error'); return; }
    S.tmsgs = S.tmsgs.filter(x => x.id !== m.id);
    toast('已删除', 'ok');
    paint();
}

async function deletePost(p) {
    const yes = await askConfirm({ title: '删除这条公告？', text: p.hasVote ? '连同它的投票一起删掉，所有人都看不到了。' : '所有人都看不到了。', ok: '删除', fk: 'fb-confirm', okFk: 'fb-confirm-ok', cancelFk: 'fb-confirm-cancel' });
    if (!yes || !isAdmin()) return;
    const gen = S.gen;
    const r = await S.api.adminDeletePost(loadAdmin(), p.id);
    if (gen !== S.gen) return;
    if (r.code === 'denied') { deniedLogout(); return; }
    if (!r.ok) { toast(`没删掉：${r.error}`, 'error'); return; }
    S.aposts = S.aposts.filter(x => x.id !== p.id);
    toast('已删除', 'ok');
    paint();
}

/** 发公告 / 投票的弹框：文字 + 「带投票」勾选。发失败时弹框留着、字不丢 */
function compose() {
    const shell = openDialog('fb-compose-dlg', '发公告');
    const ta = h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': 'fb-compose-text', rows: 5, placeholder: '所有访客都会看到这条', 'aria-label': '公告内容' });
    const cb = h('input', { type: 'checkbox', 'data-fk': 'fb-compose-vote' });
    const msg = h('p', { class: 'dim', 'data-fk': 'fb-compose-msg', hidden: true });
    const ok = async () => {
        const bad = refuseContent(ta.value);
        if (bad) { msg.textContent = bad.error; msg.hidden = false; return; }
        shell.setBusy(true);
        const gen = S.gen;
        const r = await S.api.adminPost(loadAdmin(), ta.value, cb.checked);
        if (shell.closed()) return;
        shell.setBusy(false);
        if (gen !== S.gen) { shell.close(null); return; }
        if (r.code === 'denied') { shell.close(null); deniedLogout(); return; }
        if (!r.ok) { msg.textContent = `没发出去：${r.error}`; msg.hidden = false; return; }
        shell.close(true);
        S.aposts = [...S.aposts, r.post];
        toast('已发布', 'ok');
        paint();
    };
    shell.panel.append(
        h('div', { class: 'bk-body imp-body' }, ta, h('label', { class: 'fb-check' }, cb, ' 带投票（支持 / 反对）'), msg),
        h('div', { class: 'bk-foot' },
            h('button', { type: 'button', 'data-fk': 'fb-compose-cancel', onclick: () => shell.close(null) }, '取消'),
            h('button', { type: 'button', class: 'primary', 'data-fk': 'fb-compose-ok', onclick: ok }, '发布')));
    document.body.append(shell.overlay);
    ta.focus();
}

// ───────────────────────────── 画面零件 ─────────────────────────────
/** 一个气泡（复用 Chat 的气泡 class：主题对 .ph-bub 的装扮自动生效）。右下角的时间同 Chat：绝对定位的一份 + 文字后面一份看不见的占位 */
function bubble(text, at, me, { fk, extra = null, state = null, attach = null, attachName = '' } = {}) {
    const t = at ? clockText(at) : '';
    // 只有附件（正文是自动填的「[附件] 名字」）→ 不画正文，只留附件行
    const bub = h('div', { class: 'ph-bub', 'data-fk': fk },
        attach,
        attach && isAttachOnlyText(text, attachName) ? null : h('span', { class: 'ph-bub-text' }, text),
        h('span', { class: 'ph-bub-meta' }, t),
        h('span', { class: 'ph-bub-meta ph-bub-meta-sp', 'aria-hidden': 'true', 'data-t': t }));
    return h('div', { class: `ph-bub-row ${me ? 'me' : 'them'} grp-first grp-last fb-row` }, bub, extra, state);
}

/** 自己正在发 / 没发出去的气泡（失败的点一下重试） */
function pendingRow(p) {
    const st = p.state === 'failed'
        ? h('button', { type: 'button', class: 'linkbtn fb-state', 'data-fk': 'fb-retry', title: p.error, onclick: () => deliver(p) }, '没发出去，点一下重试')
        : h('span', { class: 'dim fb-state', 'data-fk': 'fb-sending' }, '发送中');
    return bubble(p.content, p.at, true, { fk: 'fb-pending', state: st, attach: p.attach ? attachLine(p.attach.name, null) : null, attachName: p.attach?.name });
}

// ───────────────────────────── 附件 ─────────────────────────────
const nChars = s => Array.from(s).length;

/** 气泡里的那一行「附件：名字」（+「下载」）。名字只当纯文字（h() 的字符串子节点 = 文本节点）；msg 为 null（发送中）时不出下载 */
function attachLine(name, msg) {
    return h('div', { class: 'fb-attach-line', 'data-fk': 'fb-attach-line' },
        h('span', { class: 'fb-attach-name' }, `附件：${name}`),
        msg ? h('button', { type: 'button', class: 'btn fb-attach-get', 'data-fk': 'fb-attach-get', onclick: e => getAttach(msg, e.currentTarget) }, '下载') : null);
}

/** 点「下载」：这时才去取正文，取到直接存成文件（文件名清洗过、只会是 .json / .txt）。正文不进页面、不导入 */
async function getAttach(m, btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    const gen = S.gen, admin = isAdmin();
    const r = admin ? await S.api.adminAttach(loadAdmin(), m.id) : await S.api.attach(ensureToken(), m.id);
    btn.disabled = false;
    if (gen !== S.gen) return;
    if (admin && r.code === 'denied') { deniedLogout(); return; }
    if (!r.ok) { toast(`没下载成：${r.error}`, 'error'); return; }
    download(safeAttachFileName(r.attach.name || m.attach?.name), new Blob([r.attach.text], { type: 'text/plain;charset=utf-8' }));
}

/** 选好一个附件（文件或库里的）：本地先拦，过了就放进输入区 */
function takeAttach(name, text) {
    const a = { name: String(name ?? ''), text };
    const bad = refuseAttach(a);
    if (bad) { toast(bad.error, 'error'); return false; }
    S.attach = a;
    paintChip();
    return true;
}

/** 文件框选了文件：读成文字。先按字节粗拦一次（一个字最多 4 字节），免得把很大的文件整个读进来 */
async function onFilePicked() {
    const f = el.file.files?.[0];
    el.file.value = '';   // 同一个文件可以再选一次
    if (!f) return;
    if (f.size > ATTACH_TEXT_MAX * 4) { toast(errorText('attach_too_big'), 'error'); return; }
    let text;
    try { text = await f.text(); } catch { toast('文件读不出来', 'error'); return; }
    takeAttach(f.name, text);
}

/** 从自己的库里能挑的：全局正则、当前卡的正则、当前卡的脚本（脚本 / 文件夹）。每项的 make() 产出和对应「导出」按钮同样的文件名和 JSON */
function libraryGroups() {
    const regexItems = list => (Array.isArray(list) ? list : []).filter(s => s && typeof s === 'object').map(s => ({
        label: s.scriptName || '未命名', make: () => ({ name: regexFileName(s), text: serializeRegexScript(s) }),
    }));
    const card = state.card;
    const cardName = card?.name ? `「${card.name}」` : '';
    return [
        { title: '全局正则', kind: 'global-regex', items: regexItems(state.globalRegex) },
        { title: `当前卡${cardName}的正则`, kind: 'card-regex', items: card ? regexItems(card.regexScripts) : [] },
        { title: `当前卡${cardName}的脚本`, kind: 'card-script', items: card ? cardScripts(card).filter(t => t && typeof t === 'object').map(t => ({
            label: `${t.type === 'folder' ? '文件夹：' : ''}${t.name || '未命名'}`,
            make: () => ({ name: safeFileName(`酒馆助手脚本-${t.name || '未命名'}`, 'json'), text: JSON.stringify(scriptFileObject(t), null, 2) }),
        })) : [] },
    ];
}

/** 点「附件」：管理员直接选文件；访客弹框（选文件 + 从库里挑） */
function openAttach() {
    if (isAdmin()) { el.file.click(); return; }
    const shell = openDialog('fb-attach-dlg', '附件');
    const pickFile = h('button', { type: 'button', class: 'btn primary', 'data-fk': 'fb-attach-choose', onclick: () => { shell.close(null); el.file.click(); } }, '选文件（.json / .txt）');
    const groups = libraryGroups().map(g => h('div', { class: 'fb-attach-group', 'data-kind': g.kind },
        h('div', { class: 'fb-attach-gtitle dim' }, g.title),
        g.items.length
            ? h('div', { class: 'fb-attach-list' }, g.items.map((it, i) => h('button', {
                type: 'button', class: 'btn fb-attach-pick', 'data-fk': 'fb-attach-pick', 'data-kind': g.kind, 'data-i': String(i),
                onclick: () => {
                    let made;
                    try { made = it.make(); } catch { toast('这一条导不出来', 'error'); return; }
                    if (takeAttach(made.name, made.text)) shell.close(true);
                },
            }, it.label)))
            : h('div', { class: 'dim fb-attach-none' }, '没有')));
    shell.panel.append(
        h('div', { class: 'bk-body imp-body fb-attach-body' },
            h('p', { class: 'dim' }, '可以把自己的正则或脚本发给站长。只发文字内容，对方点「下载」才拿到。'),
            pickFile, ...groups),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'fb-attach-cancel', onclick: () => shell.close(null) }, '取消')));
    document.body.append(shell.overlay);
    pickFile.focus();
}

/** 输入框上方那一行「附件：名字（N 字）」+ 取消 */
function paintChip() {
    if (!el.chip) return;
    const a = S.attach;
    el.chip.hidden = !a;
    el.chip.replaceChildren(...(a ? [
        h('span', { class: 'fb-attach-name' }, `附件：${a.name}（${nChars(a.text)} 字）`),
        h('button', { type: 'button', class: 'btn fb-attach-clear', 'data-fk': 'fb-attach-clear', onclick: () => { S.attach = null; paintChip(); } }, '取消'),
    ] : []));
}

/** 公告卡片。访客：支持 / 反对两个按钮（只显示自己的选择）；管理员：票数 + 删除 */
function postCard(p, admin) {
    const mine = v => p.myVote === v;
    const votes = !p.hasVote ? null : admin
        ? h('div', { class: 'fb-votes dim', 'data-fk': 'fb-tally' }, `支持 ${p.up ?? 0} · 反对 ${p.down ?? 0}`)
        : h('div', { class: 'fb-votes' },
            [[1, '支持', 'fb-up'], [-1, '反对', 'fb-down']].map(([v, label, fk]) => h('button', {
                type: 'button', class: `btn${mine(v) ? ' primary' : ''}`, 'data-fk': fk, 'aria-pressed': String(mine(v)),
                disabled: S.voting.has(p.id), title: mine(v) ? '再点一次取消' : label, onclick: () => vote(p, v),
            }, label)));
    return h('div', { class: 'card fb-post', 'data-fk': 'fb-post', 'data-id': String(p.id) },
        h('div', { class: 'fb-post-head' }, h('span', { class: 'badge' }, p.hasVote ? '投票' : '公告'), h('small', { class: 'dim' }, listTime(p.at)),
            admin ? h('button', { type: 'button', class: 'btn danger fb-post-del', 'data-fk': 'fb-post-del', onclick: () => deletePost(p) }, '删除') : null),
        h('div', { class: 'fb-text' }, p.content),
        votes);
}

/** 加载中 / 失败（带重试）/ 空 的一行；都不是返回 null */
function stateNote(status, error, empty, emptyText, retry) {
    if (status === 'loading' || status === 'idle') return h('div', { class: 'dim fb-note', 'data-fk': 'fb-loading' }, '加载中……');
    if (status === 'error') return h('div', { class: 'dim fb-note', 'data-fk': 'fb-error' }, h('p', null, `没加载出来：${error}`), h('button', { type: 'button', class: 'btn', 'data-fk': 'fb-reload', onclick: retry }, '重试'));
    return empty ? h('div', { class: 'dim fb-note', 'data-fk': 'fb-empty' }, emptyText) : null;
}

/** 消息流里按天插日期行（复用 Chat 的 .ph-chat-day） */
function withDays(rows) {
    const out = [];
    let last = '';
    for (const r of rows) {
        const k = r.at ? dayKey(r.at) : '';
        if (k && k !== last) { out.push(h('div', { class: 'ph-chat-day' }, h('span', null, dayLabel(r.at)))); last = k; }
        out.push(r.node);
    }
    return out;
}

// ───────────────────────────── 画面 ─────────────────────────────
function paintVisitor() {
    const items = timeline(S.messages, S.posts).map(x => ({
        at: x.at,
        node: x.kind === 'post' ? postCard(x.item, false) : bubble(x.item.content, x.item.at, !x.item.fromAdmin, {
            fk: x.item.fromAdmin ? 'fb-msg-admin' : 'fb-msg-me', attach: x.item.attach ? attachLine(x.item.attach.name, x.item) : null,
            attachName: x.item.attach?.name,
        }),
    }));
    const pend = S.pending.map(p => ({ at: p.at, node: pendingRow(p) }));
    const note = stateNote(S.status, S.error, !items.length && !pend.length, '欢迎意见/建议/夸奖/批评/胡说八道', () => refresh());
    el.list.replaceChildren(...withDays([...items, ...pend]), ...(note ? [note] : []));
    el.foot.hidden = false;
    el.ta.placeholder = '写点什么…';
}

function threadRow(t) {
    const open = () => openThread(t.thread);
    return h('div', {
        class: 'card fb-thread', 'data-fk': 'fb-thread', 'data-thread': t.thread, role: 'button', tabindex: '0',
        onclick: open, onkeydown: e => { if (e.key === 'Enter') open(); },
    },
        h('div', { class: 'fb-thread-top' },
            h('b', { class: 'fb-code', 'data-fk': 'fb-code' }, shortCode(t.thread)),
            t.lastFromAdmin ? null : h('span', { class: 'badge primary', 'data-fk': 'fb-unreplied' }, '未回复'),
            h('small', { class: 'dim fb-thread-time' }, listTime(t.lastAt))),
        h('div', { class: 'dim fb-thread-last' }, (t.lastFromAdmin ? '我：' : '') + t.lastContent));
}

function paintAdminHome() {
    const note = stateNote(S.aStatus, S.aError, false, '', () => refresh());
    const ready = S.aStatus === 'ready';
    el.list.replaceChildren(
        h('div', { class: 'fb-toolbar' },
            h('button', { type: 'button', class: 'btn primary', 'data-fk': 'fb-compose', onclick: compose }, '发公告 / 投票'),
            h('button', { type: 'button', class: 'btn', 'data-fk': 'fb-logout', onclick: logout }, '退出管理')),
        ...(note ? [note] : []),
        ...(ready ? [
            h('h3', { class: 'fb-h' }, `会话（${S.threads.length}）`),
            ...(S.threads.length ? S.threads.map(threadRow) : [h('div', { class: 'dim fb-note', 'data-fk': 'fb-no-threads' }, '还没有人留言。')]),
            h('h3', { class: 'fb-h' }, `公告（${S.aposts.length}）`),
            ...(S.aposts.length ? [...S.aposts].reverse().map(p => postCard(p, true)) : [h('div', { class: 'dim fb-note' }, '还没发过公告。')]),
        ] : []));
    el.foot.hidden = true;
}

function paintThread() {
    const msgs = S.tmsgs.map(m => ({
        at: m.at,
        // 管理员视角：访客的在左、自己（站长）的回复在右；每条旁边一个删除
        node: bubble(m.content, m.at, m.fromAdmin, {
            fk: m.fromAdmin ? 'fb-msg-me' : 'fb-msg-visitor',
            attach: m.attach ? attachLine(m.attach.name, m) : null,
            attachName: m.attach?.name,
            extra: h('button', { type: 'button', class: 'btn danger fb-del', 'data-fk': 'fb-msg-del', title: '删除这条', 'aria-label': '删除这条', onclick: () => deleteMessage(m) }, '删'),
        }),
    }));
    const pend = S.tpending.filter(p => p.thread === S.thread).map(p => ({ at: p.at, node: pendingRow(p) }));
    const note = stateNote(S.tStatus, S.tError, !msgs.length && !pend.length, '这个会话里没有消息了。', () => loadThread(S.thread));
    el.list.replaceChildren(
        h('div', { class: 'fb-toolbar' },
            h('b', { class: 'fb-code' }, shortCode(S.thread))),
        ...withDays([...msgs, ...pend]), ...(note ? [note] : []));
    el.foot.hidden = false;
    el.ta.placeholder = '回复这位访客…';
}

/** 重画当前视图。toEnd = 滚到最底（发送、进会话）；否则只在本来就贴着底时跟到底 */
function paint(toEnd = false) {
    if (!el.list) return;
    const sc = el.list;
    const atEnd = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 40;
    const admin = isAdmin();
    el.root.dataset.mode = admin ? (S.thread ? 'thread' : 'admin') : 'visitor';
    if (!admin) paintVisitor(); else if (S.thread) paintThread(); else paintAdminHome();
    paintChip();
    syncBackTitle();
    if (el.root.dataset.mode !== 'admin' && (toEnd || atEnd)) sc.scrollTop = sc.scrollHeight;
}

/** 标题栏返回键的说明跟着走：在会话里 = 回会话列表，否则回桌面（点击处理见 onAppBack） */
function syncBackTitle() {
    const back = el.root?.closest('.ph-view')?.querySelector('.ph-back');
    if (!back) return;
    back.title = S.thread ? '返回会话列表' : '返回桌面';
    back.setAttribute('aria-label', back.title);
}

/** 输入框跟着内容长高（最多约 5 行） */
function grow() { el.ta.style.height = 'auto'; el.ta.style.height = `${Math.min(el.ta.scrollHeight, 120)}px`; }

/** apps.js 遇到 Feedback 时调：建内容区（只建一次） */
export function buildFeedbackBody() {
    el.list = h('div', { class: 'ph-chat-msgs fb-list', 'data-fk': 'fb-list' });
    el.ta = h('textarea', { class: 'ph-chat-input', 'data-fk': 'fb-input', rows: 1, maxLength: 4000, 'aria-label': '写给站长的话', oninput: grow });
    // 回车 = 换行（和项目别处一致），发送只靠按钮
    el.send = h('button', { type: 'button', class: 'btn primary fb-send', 'data-fk': 'fb-send', onclick: send }, '发送');
    // 附件：入口按钮 + 藏着的文件框（访客弹框里的「选文件」、管理员的入口都点它）+ 已选那一行
    el.file = h('input', { type: 'file', accept: '.json,application/json,.txt,text/plain', hidden: true, 'data-fk': 'fb-attach-file', onchange: onFilePicked });
    el.attachBtn = h('button', { type: 'button', class: 'btn fb-attach-btn', 'data-fk': 'fb-attach', title: '带一个附件（正则 / 脚本 / 文字文件）', 'aria-label': '附件', onclick: openAttach }, '附件');
    el.chip = h('div', { class: 'fb-attach-chip', 'data-fk': 'fb-attach-chip', hidden: true });
    el.foot = h('div', { class: 'fb-foot' }, el.chip, h('div', { class: 'fb-inputrow' }, el.attachBtn, el.ta, el.send), el.file);
    el.root = h('div', { class: 'ph-fb ph-settings', 'data-mode': 'visitor' }, el.list, el.foot);
    // 下拉刷新的小提示：和 Ideas 共用 pull-refresh.js 和 .ph-ptr；挂进 .ph-view 的事等应用画面建完（第一次显示时）
    el.ptr = h('div', { class: 'badge dim ph-ptr', 'data-fk': 'fb-ptr', 'data-state': 'hidden', hidden: true, role: 'status' });
    paint();
    onAppHome('feedback', () => { closeThread(); enterRefresh(); });   // 从桌面点图标：回到首页（管理员 = 会话列表）并拉一次
    onPhoneShown(view => {
        if (view !== 'feedback') return;
        const pv = el.root.closest('.ph-view');
        if (pv && el.ptr.parentNode !== pv) { pv.append(el.ptr); bindPullRefresh(el.list, { ptr: el.ptr, busy: () => S.pulling || !!flight, pulling: () => S.pulling, pull: pullRefresh, syncText: '刷新中……' }); }
        syncBadge();
        syncBackTitle();
        enterRefresh();   // 每次显示出来都拉一次（和 onAppHome 合并成一次）
    });
    onAppBack('feedback', () => { if (!S.thread) return false; closeThread(); return true; });   // 标题栏返回：会话里 = 回列表（closeThread 会通知层栈，不残留 thread 层）
    onAppLayers('feedback', () => (S.thread ? [{ id: 'thread', close: closeThread }] : []));
    // 应用开着、页面从后台回到前台：再拉一次（没有定时轮询）
    document.addEventListener('visibilitychange', () => { if (!document.hidden && shown()) refreshOnce({ quiet: true }); });
    // 启动时：打开过这个应用（本机有暗号）或是管理员，才在启动后拉一次，用来亮红点；从没用过的人不发任何请求
    if (loadToken() || isAdmin()) setTimeout(() => { if (!S.started) refresh({ quiet: true }); }, BOOT_DELAY_MS);
    return el.root;
}
