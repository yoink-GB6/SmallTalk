// Chat 应用的聊天画面：一个会话（好友）的气泡、输入框、表情面板、长按 / 右键菜单、生成中的「正在输入」。（没有「停止」按钮了，2026-12-03）
//
// 数据全走数据层（phone-store.js 的读写、phone-gen.js 的 phoneReply），这里不碰存储，也不改它们：
//   - 画面跟着 onPhoneChange 重画：自己发的、模型回的、别处（Me 栏的收藏页、恢复备份）改的，都在写成功之后经它通知过来，所以界面永远是「存储里的样子」。
//   - 写入口被拒时（只读标签页、停止保存、正在恢复）store 的函数抛 Error，message 是给人看的原因：一律 toast 出来，界面不留半截。
//   - 卡被删了的会话（sessionLocked）：能看、能删气泡、能收藏、能清空 / 删好友；不能发送、编辑、重新生成——输入区换成一句说明。
//
// 生成（phoneReply）：
//   - 流式中 onProgress 给出「已经写完的那几行 + 没写完的那行」；写完的画成气泡，没写完的那行只画「正在输入」的三个点，不逐字蹦（用户定的）。
//   - 进行中的这一次记在模块变量 live 里（不在某个画面上）：离开会话再回来、收起手机再打开，看到的还是同一次生成的进度。
//   - 回复写回后：正看着这个会话 → 标已读（onPhoneChange 里做）；没在看 → 顶部通知（chat-notify.js）。
//     为什么不直接给 phoneReply 传 markAsRead：它只在开始时看一次，而用户可能在回复到来之前就离开了；到了再看「现在是不是正看着」才准。
//   - phoneReply 不抛错：error（含「回复是空的」）在输入框上面留一条带「重试」的提示，没在看时 toast；notes（比如原来的聊天预设删了）toast。
//
// 输入框：一行高、跟着内容变高（CSS 有上限）。回车一律是换行（电脑和手机一样，和 RP 的输入框一致），点发送按钮才发。
//   空着点发送 = 不加气泡、直接让 TA 接着说（契约）。表情面板点一个 = 往输入框里插入单独一行「[表情:名字]」，和文字一起按行发（数据层认成表情气泡）。
//
// 气泡里的文字一律 textContent，不渲染 markdown、不跑正则、不跑前端卡（手机是短消息，美化正则是照 RP 的输出写的）。
//
// 发图片（2026-11-29，types.js「发图片」）：表情按钮旁边的「图片」按钮选图 → 先处理好（pick-image.js，kind 'photo'）暂放在输入框上面（按会话分开，只在内存里），
//   点发送时和文字一起发：图片气泡在前、文字在后。可以多选，一次最多 9 张（每张一个气泡，按选择顺序）。图片气泡点一下 = 手机壳里的查看层看大图；长按菜单里没有「复制」「编辑」。
//
// 发送排队（2026-12-03，docs/NOTES.md「手机：发送排队」）：手机里别处正在请求（别的会话的回复、主动消息、日历、朋友圈、成员变动后的接话）时点发送，
//   气泡照常立刻写进会话，回复请求排进 phone-gen.js replyQueue（每个会话最多一项、先进先出、只在内存里），等手机空下来由 pumpQueue 一个一个发；
//   排着的那次就是一次平时的 startReply（执行隐藏标记、带「正在听歌」……，不算每日次数）。
//   本会话自己正在回复时也一样（2026-12-03 第二版，用户定的）：发送键永远是发送、没有「停止」；回复中发的几条合成排着的一项，这次回复结束后用一次请求一起回。
//   在途那次的回复写在这些消息后面；它没看到的消息记在回复的 unseen 上，仍算「还没被回过」（phone-queue.js freshUserMessages），所以排着那次里图和网页照样给模型。
//   跑偏了用户自己删气泡；「清空聊天记录」「删除好友 / 群聊」会作废正在进行的回复（phone-gen.js cancelPhoneReply，收到的不写）。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { attachImageZoom } from './image-zoom.js';   // 看大图的手势（缩放 / 拖动 / 单击关 / 双击放大），和朋友圈共用
import { icon } from '../icons.js';
import { haptic } from '../../haptics.js';   // 叶子模块：发送键 / 拍一拍的震动反馈
import {
    phoneMem, getSession, getImage, loadStickerImg, sessionLocked, phoneWriteBlocked, onPhoneChange, sendUserText, receiveTransfer, receiveTakeout, setTakeoutPic, appendKinNotice, editBubble, deleteBubble, truncateBubbles,
    toggleBubbleFavorite, markSessionRead, setSessionOptions, clearSessionMessages, deleteSession, editPhoneFavorites, setSessionPreset, patFriend, rpChatChoices, sendForward,
    startAnon, endAnon, startGuess, revealGuess, abortGuess, flipReplyAlt, replyAltsOf, replyAltBatch,
} from '../phone-store.js';
import { anonRound, anonCodeOf, cleanAnonEvent, normalizeAnonReveal, ANON_ME, ANON_ON_TEXT, ANON_OFF_TEXT, ANON_NAME } from '../../../phone-anon.js';   // 群聊匿名（2026-12-17）
import { roomBgUrl, openBgPanel } from './room-bg.js';   // 聊天背景：取图 + 会话菜单里的小面板（2026-12-17 从本文件分出去）
import { WHOLE_STICKER } from '../../../phone-marks.js';
import { normalizePat, patText } from '../../../phone-pat.js';
import { onDoubleTap } from '../../double-tap.js';   // 双击对方头像 = 拍一拍（叶子模块）
import { makePresetEditor } from './me-preset.js';   // 会话菜单「聊天预设」面板里的编辑器（和 Me 里同一个）
import { phoneReply, cancelPhoneReply, isPhoneBusy, phoneGen, phoneModelProblem, memberChangeBlocked, memberPingBlocked, replyQueue, phoneQueued, onPhoneIdle, logAutoFail, linkedMemoryFor, markGuessPeeked } from '../phone-gen.js';
import { endpointsLoading, endpointsUnavailable, onEndpointsChange } from '../../model-picker.js';
import { cleanStickerUrl, favoriteAt, lastBatch, findSticker, stickerToken, previewOf, ruleOn, presetLibrary, effectivePresetId, globalPresetId, sortIndex, INTRO_MAX, MY_NAME_MAX, NO_FOLDER_LABEL, followsRealTime } from '../../../phone-data.js';
import { catchUpBeforeFollow } from '../phone-auto.js';   // 换预设前推「已处理到」（2026-12-15）；循环依赖：只在函数体里调用
import { askChoice } from '../../dialog.js';   // 转账 / 外卖详情：只有一个「关闭」的页内弹框（叶子模块）
import { openDialog, avatarEl, anonAvatarEl, cardInfo, cardInfoCached, clockText, dayKey, dayLabel, askConfirm, askText, popupMenu, menuBelow, onLongPress, LONG_PRESS_MS, copyText, myAvatarUrl, themAvatarUrl, chatName, chatAvatarUrl, memberAvatarUrl, svgNode, run } from './chat-ui.js';
import { foxIcon, askTakeout } from './takeout-form.js';   // 外卖下单表单和狐狸图（2026-12-17 从本文件分出去）
import { askGuessForm, openMyGuessPanel, openCharGuessPanel } from './guess-form.js';   // 猜猜看的出题表单 / 进行中的小面板（2026-12-17）
import { GUESS_NAME, GUESS_MAX_QUESTIONS, guessOf, normalizeMessageGuess, pickPeekPos } from '../../../phone-guess.js';
import { isGroupChat, isPrivateChat, isAlterChat, isOneToOne } from '../../../phone-kind.js';
import { openLetterForm } from '../alter/letter-form.js';   // Alter 的「致 x 天后」和到了的信（2027-01-02）；循环依赖：只在函数体里调用
import { letterCardNode } from '../alter/letter-card.js';
import { parseTransfer, cleanReceived, transferToken, parseAmountInput, TRANSFER_MAX, TRANSFER_NOTE_MAX, cleanKinCard, kinPayNoticeText, kinPayNoticeShown } from '../../../phone-transfer.js';
import { parseTakeout, takeoutToken, takeoutDueAt, takeoutSearchNames, TAKEOUT_ITEMS_MAX } from '../../../phone-takeout.js';
import { searchWebImage } from '../web-image.js';
import { normalizeNotice, noticeText } from '../../../phone-group.js';
import { openGroupSettings, openGroupMembers } from './group-dialogs.js';
import { groupsAffectedByUnfriend, onMemberNudge } from '../phone-store.js';
import { showPhoneNotice } from './chat-notify.js';
import { openAssembly } from './chat-assembly.js';
import { phoneNavChanged } from '../phone.js';   // 后退键：看大图开 / 关时让手机重算层（循环依赖：只在函数体里调用）
import { fileToPhoneImage } from '../pick-image.js';
import { MAX_PHOTOS_PER_SEND } from '../../../phone-photo.js';
import { normalizeQuote, quoteOf } from '../../../phone-quote.js';   // 引用消息（2026-12-15）
import { buildForward, normalizeForward, forwardTitle, forwardPreviewLines, forwardCopyText } from '../../../phone-forward.js';   // 多选 → 转发（2026-12-15）
import { tidyMemory } from '../phone-memory-run.js';   // 聊天记忆的整理（2026-12-20）：startReply 结束时看一眼；循环依赖：只在函数体里调用
import { openMemPanel } from './mem-panel.js';          // 会话菜单「记忆」（2026-12-20）
import { askBookNotes } from './booknotes-form.js';     // 「+」面板「书评」的勾选弹框（2026-12-29）
import { listCommentedBooks } from '../reading/reading-comments-store.js';
import { normalizeBookCtx, bookCtxNote } from '../../../phone-bookctx.js';   // Reading 分享时带的前文（2026-12-20）

const NARROW = '(max-width: 900px)';   // 和 phone.js / style.css 的窄屏断点一致：窄屏 = 手机全屏的形态，回车换行
const WHOLE_TOKEN = WHOLE_STICKER;   // 整条恰好是一个 [表情:名字]（phone-marks.js，和 phone-forward.js 同一条）

/**
 * 聊天画面现在归哪个应用（2027-01-02）：全手机只有这一份画面（el / sid / 正在生成的那次都是模块级的），Chat 和 Alter 轮着用——
 * 谁打开会话，就把整个画面节点挪进谁的内容区、ctx 换成谁的（takeRoom）；另一边收到 roomTaken，知道自己已经不在聊天画面里了。
 * 画面里没有 iframe，挪 DOM 不会丢东西；草稿、待发的图、失败提示、排队都按会话 id 记着，挪不挪都在。
 * ctx 要有：isShowing(id)、enterRoom(head)、setRoomHeader(head)、leaveRoom()、openMeModel()、roomBody()（画面挂在哪）、roomTaken()；Alter 的另有 openBlocks()（菜单「设定」）
 */
let ctx = null;
let chatCtx = null;          // Chat 应用的 ctx（buildRoom 给的；openRoom 不指定就是它）
let sid = null;             // 现在打开的会话 id（没开 = null）
let card = null;             // 对方的卡 {name, avatar}；卡删了 = null
let themAv = '';             // 对方在手机里显示的头像（data URL；有聊天头像用它，没有用卡的头像，2026-11-29 types.js「头像」）。每次 render 重算
let locked = null;           // 只能看的原因（卡被删了）；能聊 = null
let stickerOpen = false;
let stickerFolder = '';   // 表情页选中的文件夹页签（''= 未分组）；只在内存里
let drawing = 0;
/**
 * 只画最近一段（2026-12-15）：长会话整段重建很卡，所以 render() 只画「画出来的」消息里的最后 winN 条，往上翻到顶再加载。
 * 只管显示：存储、getSession、发给模型的历史都不动。ROOM_WINDOW = 进会话时画几条，ROOM_STEP = 每次往上补几条，
 * ROOM_CONTEXT = 跳转到旧消息时在它上面多带几条上文，ROOM_LOAD_AT = 离顶部多少像素就开始补。
 */
const ROOM_WINDOW = 80, ROOM_STEP = 80, ROOM_CONTEXT = 20, ROOM_LOAD_AT = 200;
let winN = ROOM_WINDOW;      // 现在要画的条数；进 / 离开会话复位，同一会话里的普通重画保持（不然翻到上面看历史时来一条新消息就弹回）
let winSeen = null;          // 上次重画时「画出来的」消息总数：窗口不在底部时来了新消息，winN 跟着加，窗口起点不动（正在看的那段不被顶掉）
let moreAbove = false;       // 上面还有没画的
let loadingMore = false;     // 正在补：滚动监听防重入
/** 下一次画完要滚到中间并闪一下的气泡下标（openRoom 设；放在这里而不是 openRoom 自己去闪：几次重画可能前后脚，只有最后画完的那次的节点留在页面上） */
let focusNext = null;
/** 正在进行的那一次生成：{sessionId, bubbles, pending}；没有 = null */
let live = null;
/** 每个会话最近一次生成失败的提示（离开再回来还在；重试 / 发新消息时清掉） */
const notices = new Map();
/** 没发出去的草稿（只在内存里，按会话分开；刷新就没了） */
const drafts = new Map();
/** 选好了、还没发出去的图片（按会话分开，只在内存里）：{dataUrl, w, h}[]，按选择顺序，最多 MAX_PHOTOS_PER_SEND 张 */
const pendingPhotos = new Map();
/** 选好了、还没发出去的引用（只在内存里，一次只有一个）：{sid: 会话 id, q: {id, role, from?, text}}。换会话 / 离开会话清掉；发出带文字的消息后清掉 */
let quoteDraft = null;
/**
 * Reading「发给…」带过来的前文（2026-12-20，phone-bookctx.js）：{sid: 会话 id, c: {title, before}}，一次只有一个，只在内存里。
 * prefillDraft 设；输入框上方出一条「附带前文（N 字）」（ctx-bar），点 × 去掉（ctx-drop）；发出带文字的消息后清掉（挂在那条消息的 bookCtx 上）；
 * 离开这个会话就清掉（正文那段字照旧在草稿里）。刷新自然就没了
 */
let ctxDraft = null;
/** 多选（2026-12-15，「多选、转发、截图」一节）：null = 没在多选；{sid: 会话 id, ids: Set<消息 id>}。只在内存里：离开会话 / 取消 / 后退 / 转发或截图完了就清掉，不落盘 */
let select = null;
/** 截图展示页开着（多选里点「截图」）；shotStatic：正在给展示页画气泡（这时不加勾选圈、不触发外卖配图的那一次搜图） */
let shotOpen = false, shotStatic = false, shotTipTimer = 0;
/** 最近一次画聊天室时自己的头像（展示页复用，免得再 await 一次） */
let myAvNow = '';
/**
 * 正开着的会话「不跟随现实时间」（2026-12-15，phone-data.js followsRealTime：它用的聊天预设 timeHint 关着）。每次 render 现算。
 * 为真时：聊天室根节点（el.pane）打 ph-notime，phone.css 末尾「跟随现实时间关着」那组规则藏掉气泡 / 卡片右下角的时间（截图展示页在 el.pane 里，一起藏）；
 * 日期条（「今天」「12月3日」）是单独的节点，干脆不画；页内弹框（转账 / 外卖详情）不在 el.pane 里，按它不写时间那几行。
 * 只改显示：消息的真实时间照旧记着（排序、备份、以后重新打开都靠它），通知条（出入群、拍一拍）照旧显示
 */
let noTime = false;
/** 每个会话最近一次发送时的提示（比如「这个接口不能看图」）：画在输入框上面、手机壳里，点 × 关；下一次发送 / 重试时换掉。和失败提示（notices）分开：这不是错误 */
const hints = new Map();
/** 点了发送、到 startReply 把请求发出去之前的这一小段（要等用户消息落盘）：再点一次 / 再按 Enter 都不处理。
 *  为什么：doSend 先清空输入框再 await 写入，第二下点击读到空文本、会跳过写入直接请求回复，请求抢在用户消息落盘前发出，模型回的就是没看到这句话的旧内容 */
let takeoutTimer = 0;   // 外卖卡片「到点了要变样」用的定时器（只有一个：排最近的一单；scheduleTakeoutTick；离开会话清掉）
let sending = false;
/** 正在写用户消息的那个会话（sending 期间）：pumpQueue 不在这时发它排着的那一项——等这条写进去再一起发，免得请求拼在这条落盘之前（模型看不到它，之后还得再发一次） */
let sendingId = null;
/** 断网失败后「连上了自动重发一次」的等待：{id, sig, fn}。sig = 失败时这个会话的样子（条数 + 最后一条的 id），回来时对不上就不发（用户期间改过 / 清空过 / 发过新的） */
let waitOnline = null;
/** 每个会话最近一次请求是不是「重新生成」（重试 / 自动重发要沿用） */
const regens = new Map();
const el = {};

export const roomSessionId = () => sid;
/**
 * 把一段话追加到某个会话【没发出去的草稿】后面（Reading 的「发给…」用：随后由调用方 openChatSession 打开这个会话，openRoom 会把草稿放进输入框）。
 * 只改内存里的草稿，不发送、不碰别的：发送必须是用户自己点的（发送会花额度）。草稿不空时先换一行再接。
 */
export function prefillDraft(id, text, { bookCtx = null } = {}) {
    const cur = drafts.get(id) ?? '';
    drafts.set(id, cur ? cur.replace(/\n+$/, '') + '\n' + text : text);
    // 前文（2026-12-20）：挂在草稿上（只在内存），发送时随这条消息存成 bookCtx。没给 / 形状不对 = 不带（之前挂着的别的前文也换掉：一次只有一段）
    const c = normalizeBookCtx(bookCtx);
    ctxDraft = c ? { sid: id, c } : null;
    if (sid === id) paintCtx();
}
/** 开着的聊天画面重画一次（主动消息的调度 phone-auto.js 在自动请求开始 / 结束时调：发送键要跟着「手机正在回复」灰掉 / 恢复）。没开着会话 = 什么都不做 */
export function roomRefresh() { if (sid) render(); }
const isNarrow = () => matchMedia(NARROW).matches;
const sessionNow = () => (sid ? phoneMem.sessions.get(sid) ?? null : null);
/** 标题栏 / 读屏用的名字：私聊 = 备注 > 卡名；群聊 = 备注 > 群名 > 成员名字（chat-ui.js chatName） */
const nameNow = s => (isAlterChat(s) ? alterPeerName() : isGroupChat(s) ? chatName(s, cardInfoCached()) : s?.title || card?.name || '还不是好友');
/** Alter 里对面的名字 = 用户自己的手机昵称（没填 = 「我」，同界面别处） */
export const alterPeerName = () => phoneMem.record?.profile?.name || '我';
/** Alter 里对面的头像 = 用户自己的手机头像水平翻转（只用 CSS，phone.css .ph-chat-av-mirror；没有头像 = 同自己的默认小人） */
export const alterAvatarEl = (src, cls = '') => avatarEl(src, alterPeerName(), { me: true, cls: `ph-chat-av-mirror ${cls}` });
/** 单聊里对面的头像（themAv 在 render 里算好；Alter 的就是自己的那张） */
const peerAvatar = s => (isAlterChat(s) ? alterAvatarEl(themAv) : avatarEl(locked ? '' : themAv, nameNow(s)));
/** 关掉聊天画面、回会话列表（群成员页里删了群之后用） */
export function roomLeftAndBack() { roomLeft(); ctx?.leaveRoom(); }

// ── 群聊（2026-11-30，types.js「群聊」）：每个成员的名字和头像（render 时按会话里出现过的说话人算好） ──
let groupOn = false;               // 开着的是不是群聊
let lastHeadName = '';             // 标题栏上次画的名字
const memberAv = new Map();        // 卡 id → 头像 data URL（私聊里的聊天头像 > 卡头像；'' = 画名字的第一个字）
/** 群里某个说话人的名字：卡名；卡删了 = 「已删除的角色」；没有 from（不该有）= 第一个成员 */
function speakerName(s, from) {
    const id = from || s?.cards?.[0];
    return cardInfoCached().get(id)?.name || '已删除的角色';
}
/** 群里的说话人：没有 from 的（不该有）算第一个成员 */
const fromOf = (s, m) => m.from || s?.cards?.[0] || '';
/**
 * 一条消息界面上显示的「谁说的」（2026-12-17 起统一走这里）：匿名期间发的（PhoneMessage.anon）一律是代号——自己的也是；
 * 否则照旧：我 = 「我」，群里 = 成员卡名，私聊 = 备注 / 卡名。
 */
function msgName(s, m) {
    if (m?.anon) return m.anon;
    if (m?.role === 'user') return '我';
    return groupOn ? speakerName(s, m.from) : nameNow(s);
}

/**
 * 回复到了、人不在这个会话时的顶部通知内容（phone-auto.js 的自动请求也用它）：标题 = 会话的名字（群 = 群名），
 * 内容 = 第一个新气泡的预览（群里前面带说话人「阿明：……」），头像 = 会话的头像（群 = 群头像 / 九宫格）。
 */
export async function noticeFor(s, added) {
    const first = s.messages[s.messages.length - added];
    const cards = await cardInfo().catch(() => cardInfoCached());
    const text = previewOf(first) || '发来一条消息';
    const group = isGroupChat(s);
    // 匿名期间的回复（first.anon）：通知里也只写代号
    return { sessionId: s.id, title: chatName(s, cards) || '新消息', text: group && first?.role === 'assistant' ? `${first.anon || speakerName(s, first.from)}：${text}` : text,
        avatar: await chatAvatarUrl(s, cards).catch(() => '') };
}

// ───────────────────────────── 建节点 ─────────────────────────────

/** 把聊天画面交给 c（见文件上面 ctx 的说明）。已经是它的 = 什么都不做。调用前原来的会话要先 roomLeft() */
function takeRoom(c) {
    if (c === ctx) return;
    const old = ctx;
    ctx = c;
    c.roomBody().append(el.pane);
    old.roomTaken();
}
/** 聊天画面现在在 c 手里吗 */
export const roomHeldBy = c => ctx === c;
/** 从桌面重新点进来、画面还停在原来的会话时（Alter）：收掉开着的多选 / 「+」面板 / 看大图，别的原样 */
export function roomRest() { exitSelect(); closeMore(); closeViewer(); }

export function buildRoom(c) {
    ctx = chatCtx = c;
    el.msgs = h('div', { class: 'ph-chat-msgs', 'data-fk': 'chat-msgs', role: 'log', 'aria-live': 'polite' });
    el.live = h('div', { class: 'ph-chat-live', 'data-fk': 'chat-live' });
    el.notice = h('div', { class: 'ph-chat-notice', 'data-fk': 'chat-notice', hidden: true });
    el.ta = h('textarea', { class: 'ph-chat-input', 'data-fk': 'chat-input', rows: 1, placeholder: '发消息', 'aria-label': '输入消息（一行一个气泡）' });
    // 输入框左边只有一个「+」（2026-12-03），点开在输入框下面展开「更多」面板（按钮转成 ×，再点收起；点「表情」= 同一块区域切成表情页）：表情 / 图片 / 转账（MORE_ITEMS 一条一格，以后加一项加一条）。
    // 面板里的格子沿用原来表情按钮、图片按钮的 data-fk 和禁用条件（paintCompose 一起灰）；图片的文件框留在输入行里，点格子时在用户点击里同步 .click()
    el.plus = h('button', { type: 'button', class: 'ph-chat-icobtn', 'data-fk': 'chat-more', 'aria-label': '更多', title: '更多（表情、图片、转账）', 'aria-expanded': 'false', onclick: toggleMore }, icon('chat-plus'));
    el.more = h('div', { class: 'ph-chat-more', 'data-fk': 'chat-more-panel', hidden: true });
    for (const it of MORE_ITEMS) {
        const b = h('button', { type: 'button', class: 'ph-chat-moreitem', 'data-fk': it.fk, 'aria-label': it.label, title: it.title ?? it.label,
            ...(it.expand ? { 'aria-expanded': 'false' } : {}), onclick: () => { if (!it.expand) closeMore(); it.run(); } }, h('span', { class: 'ph-chat-moreico' }, it.icon()), h('span', null, it.label));
        el[it.key] = b;
        el.more.append(b);
    }
    el.photoInput = h('input', { type: 'file', multiple: true, accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, 'data-fk': 'chat-photo-file', onchange: pickPhoto });
    el.attach = h('div', { class: 'ph-chat-attach', 'data-fk': 'chat-photo-preview', hidden: true });
    el.send = h('button', { type: 'button', class: 'ph-chat-send', 'data-fk': 'chat-send', 'aria-label': '发送', title: '发送（空着点 = 让 TA 接着说）', onclick: doSend }, icon('chat-send'));
    // 没有「停止」按钮（2026-12-03 用户定的）：回复中也照常发，见文件头「发送排队」
    el.row = h('div', { class: 'ph-chat-inputrow' }, el.plus, el.photoInput, el.ta, el.send);
    el.stickers = h('div', { class: 'ph-chat-stickers', 'data-fk': 'chat-stickers', hidden: true });
    el.hint = h('div', { class: 'ph-chat-notice ph-chat-hintbar', 'data-fk': 'chat-hint', role: 'status', hidden: true });
    el.why = h('p', { class: 'ph-chat-blocked', 'data-fk': 'chat-blocked', hidden: true });
    // 这个会话的回复在排队（2026-12-03）：一行小字，不 toast
    el.quote = h('div', { class: 'ph-chat-quotebar', 'data-fk': 'quote-bar', hidden: true });   // 引用条：输入框上面（startQuote 填、paintQuote 画）
    // Reading 带过来的前文（2026-12-20）：和引用条同一个样子（.ph-chat-quotebar），在它上面；paintCtx 画
    el.ctx = h('div', { class: 'ph-chat-quotebar', 'data-fk': 'ctx-bar', hidden: true });
    el.compose = h('div', { class: 'ph-chat-compose' }, el.notice, el.hint, el.why, el.ctx, el.quote, el.attach, el.row, el.more, el.stickers);   // 面板（更多 / 表情页）在输入行下面，像键盘区
    // 看大图的查看层：盖在聊天画面上（在手机壳里面），点一下或 Esc 关
    el.viewImg = h('img', { alt: '图片', draggable: false });
    el.viewImg.referrerPolicy = 'no-referrer';   // 搜来的图是网上的地址：同样不带来源页、不带 cookie（本机的 data URL 不受影响）
    el.viewImg.crossOrigin = 'anonymous';   // 用户自己加的图片搜索接口的图不加（openViewer 的 cors 参数，2026-11-29）
    el.viewer = h('div', { class: 'ph-photo-view', 'data-fk': 'chat-photo-view', role: 'dialog', 'aria-label': '查看图片（点一下关闭）', tabindex: -1, hidden: true,
        onkeydown: e => { if (e.key === 'Escape') { e.stopPropagation(); closeViewer(); } } }, el.viewImg);
    el.zoom = attachImageZoom(el.viewer, el.viewImg, { onClose: closeViewer });   // 点击不直接绑 onclick：单击要等一下看是不是双击（见 image-zoom.js）
    // 多选（2026-12-15）：进了多选，输入区整块藏起来，换成这一条底栏（按钮都是公共的 .btn，样子跟各主题走）
    el.selbar = h('div', { class: 'ph-chat-selbar', 'data-fk': 'sel-bar', hidden: true },
        h('button', { type: 'button', class: 'btn primary', 'data-fk': 'sel-forward', onclick: () => doForward() }, '转发'),
        h('button', { type: 'button', class: 'btn', 'data-fk': 'sel-shot', onclick: () => openShot() }, '截图'),
        h('button', { type: 'button', class: 'btn', 'data-fk': 'sel-cancel', onclick: () => exitSelect() }, '取消'));
    // 截图展示页：盖住整个聊天室（标题栏也藏，见 openShot），只有选中的气泡；背景透出聊天室自己的背景（壁纸 / 主题装饰）
    el.shot = h('div', { class: 'ph-chat-shot', 'data-fk': 'shot-view', role: 'dialog', 'aria-label': '截图用的展示页（点一下退出）', tabindex: -1, hidden: true,
        onkeydown: e => { if (e.key === 'Escape') { e.stopPropagation(); closeShot(); } } });
    el.pane = h('div', { class: 'ph-chat-pane ph-chat-room', 'data-pane': 'room', hidden: true }, el.msgs, el.compose, el.selbar, el.viewer, el.shot);
    el.msgs.addEventListener('scroll', () => { if (moreAbove && !loadingMore && el.msgs.scrollTop <= ROOM_LOAD_AT) loadMore(); }, { passive: true });
    for (const t of ['load', 'error']) el.msgs.addEventListener(t, e => { if (holdAnchor && e.target?.tagName === 'IMG') applyHoldAnchor(); }, true);   // img 的 load / error 不冒泡，用捕获
    for (const t of ['wheel', 'touchstart', 'pointerdown', 'keydown']) el.msgs.addEventListener(t, () => { holdAnchor = null; }, { capture: true, passive: true });
    blockWhileSelecting(el.msgs, toggleRowAt);
    blockWhileSelecting(el.shot, () => closeShot(), () => shotOpen);

    el.ta.addEventListener('input', () => { fitInput(); if (sid) drafts.set(sid, el.ta.value); });
    // 回车一律是换行（电脑和手机一样，和 RP 的输入框一致），发送只靠发送按钮，没有快捷键
    // 接口列表读回来 / 变了：「模型没配好」那行提示跟着变（打开会话时列表可能还在读）
    onEndpointsChange(() => { if (sid) paintCompose(); pumpQueue(); });   // 列表读回来了：排在队首、在等「接口列表还在读」的那一项可以发了
    // 发送排队（2026-12-03）：手机的一次请求结束 → 发下一个排着的；被顶走写入权 → 排着的清掉（phone-gen.js 已清，这里只重画）
    onPhoneIdle(() => pumpQueue());
    // 被移出 / 加回群的角色「要不要立刻私聊用户」（2026-12-20）：私聊里的通知条写成了就记一项；发的时机在手机空下来的时候（onPhoneIdle，没有定时器 / 轮询），
    // 群里的接话先发、它结束后才轮到这些（见 pumpPings）
    onMemberNudge(p => { pings.push({ ...p, at: Date.now() }); });
    onPhoneIdle(() => { pumpPings().catch(e => console.warn('[群聊] 被移出的成员私聊请求', e?.message ?? e)); });
    addEventListener('smalltalk:writer-lost', () => { replyQueue.clear(); if (sid) paintCompose(); });
    // 手机的数据变了：只管和这个会话有关的
    onPhoneChange(({ what, id }) => {
        if (what === 'reload') { replyQueue.clear(); for (const k of [...patTimers.keys()]) cancelPatSend(k); }   // 恢复备份后重读：排着的（含拍一拍攒着的）全部作废（会话可能都换了），不补发
        if (!sid) return;
        if (what === 'session' && id === sid) {
            render(); readIfShowing();
            // 群名 / 成员 / 备注改了：标题栏跟着换（只在名字真的变了时重画，免得每个新气泡都重画一次标题栏）
            const s = sessionNow(), prev = lastHeadName, hd = s ? header(s) : null;
            if (hd && hd.name !== prev) ctx.setRoomHeader(hd);
        }
        else if (what === 'index' || what === 'reload') {
            if (!phoneMem.index.sessions[sid]) { const gone = sid; roomLeft(); ctx.leaveRoom(); if (what === 'reload') toast('恢复备份后，这个会话已经不在了'); notices.delete(gone); return; }
            render();
        } else if (what === 'record') { render(); if (stickerOpen) renderStickers(); }
    });
    return el.pane;
}

/** 输入框的高度跟着内容走（一行起，CSS 的 max-height 封顶，再多就在框里滚） */
function fitInput() {
    el.ta.style.height = 'auto';
    el.ta.style.height = `${el.ta.scrollHeight + (el.ta.offsetHeight - el.ta.clientHeight)}px`;
}

// ───────────────────────────── 打开 / 离开 ─────────────────────────────

/**
 * 打开一个会话（列表里点一行、加好友之后、从别处跳进来）。
 * @param {string} id
 * @param {{focus?: number|null, owner?: Object}} [o]   focus：要滚到中间并闪一下的气泡下标；owner：在哪个应用里打开（它的 ctx，默认 Chat）
 * @returns {Promise<boolean>} 会话不在了 = false
 */
let opening = 0;
export async function openRoom(id, { focus = null, owner = chatCtx } = {}) {
    const n = ++opening;                       // 连点两个会话：只有最后一次算数
    const s = await getSession(id);
    if (n !== opening) return true;
    if (!s) return false;
    const cards = await cardInfo().catch(() => cardInfoCached());
    const why = await sessionLocked(s);
    if (n !== opening) return true;
    const bgUrl = await roomBgUrl(s);   // 先备好这个会话的背景，进屏时就是对的（不闪一下上一个会话的）
    if (n !== opening) return true;
    if (sid && sid !== id) roomLeft();
    takeRoom(owner);
    if (quoteDraft && quoteDraft.sid !== id) quoteDraft = null;
    if (ctxDraft && ctxDraft.sid !== id) ctxDraft = null;   // 前文只跟着它被填进去的那个会话
    sid = id;
    closeMore();
    locked = why;
    card = cards.get(s.cards[0]) ?? null;
    applyRoomBg(bgUrl);
    ctx.enterRoom(header(s));
    el.ta.value = drafts.get(id) ?? '';
    paintAttach();
    paintCtx();
    focusNext = focus;
    winN = ROOM_WINDOW; winSeen = null;   // 每次进会话都从最近一段开始（带 focus 时 render 会按目标把窗口加大）
    await render({ bottom: focus == null });
    fitInput();
    readIfShowing();
    if (!isNarrow() && !locked) el.ta.focus({ preventScroll: true });   // 手机上不自动聚焦：会把键盘弹起来
    return true;
}

/** 标题栏要显示的东西（对方头像 + 名字 + 「⋯」） */
function header(s) {
    // 多选中（2026-12-15）：标题换成「已选 N 条」（data-fk sel-count），右上角不出「⋯」
    if (select && select.sid === sid) { lastHeadName = `已选 ${select.ids.size} 条`; return { avatar: null, name: lastHeadName, fk: 'sel-count', onMenu: null }; }
    // 对方正在输入（2026-12-20）：不再在聊天区画三个点的气泡，改成标题栏的名字临时换成「正在输入中…」（私聊 / 群聊一样，群里不写是谁）；
    // 结束后换回原名。fk 'chat-typing' 只在这期间挂在名字上（测试靠它认「现在是不是正在输入」）。
    // lastHeadName 记的是【画出来的】字（含「正在输入中…」），只用来判断标题要不要重画；真名永远由 nameNow 现算，别处不读标题栏的字
    if (typingNow()) { lastHeadName = TYPING_TEXT; return { avatar: null, name: TYPING_TEXT, fk: 'chat-typing', onMenu: roomMenu }; }
    // 标题栏只显示名字，不放头像（用户定的）。群聊：群名 +（人数，含我自己）
    lastHeadName = isGroupChat(s) ? `${nameNow(s)}（${s.cards.length + 1}）` : nameNow(s);
    return { avatar: null, name: lastHeadName, onMenu: roomMenu };
}

const TYPING_TEXT = '正在输入中…';
/** 现在是不是「对方正在输入」：这个会话有请求在生成，或逐条冒出来时还有藏着没出的下一条 */
function typingNow() {
    if (!sid) return false;
    if (live && live.sessionId === sid) return true;
    return !!(pace && pace.id === sid && pace.hidden.length && sessionNow()?.messages.some(m => m.id === pace.hidden[0]));
}
/** 「正在输入」状态变了就重画标题栏（paintLive 每次画完调；多选时标题是「已选 N 条」，header() 不理会输入状态，这里不重画） */
function syncHeadTyping() {
    const s = sid ? sessionNow() : null;
    if (!s || (select && select.sid === sid)) return;
    const prev = lastHeadName, hd = header(s);
    if (hd.name !== prev) ctx.setRoomHeader(hd);
}

/** 离开聊天画面（回列表、切栏、换会话）。生成照常在后台进行 */
export function roomLeft() {
    paceCancel({ redraw: false }); paceSeen = null;
    // 多选 / 截图展示页（2026-12-15）：离开会话就结束（只在内存里）。这里不重画：画面马上就换走了
    if (shotOpen) closeShot({ andSelect: false, quiet: true });
    select = null;
    // Reading 带过来的前文：离开【它那个】会话就清掉（openRoom 从别的会话切过来时也会先调这里，那时 sid 还是旧的那个，不清新填进去的）。要在 sid 清空之前比
    if (ctxDraft && ctxDraft.sid === sid) ctxDraft = null;
    sid = null;
    winN = ROOM_WINDOW; winSeen = null; moreAbove = false;
    if (quoteDraft) { quoteDraft = null; paintQuote(); }   // 选好没发的引用：离开会话就清掉（只在内存里）
    paintCtx();
    clearTimeout(takeoutTimer); takeoutTimer = 0;   // 外卖到点重画的定时器（scheduleTakeoutTick）：离开会话就清掉
    focusNext = null;
    closeMore();
    closeViewer();
}

/** Chat 应用重新显示出来、且停在聊天画面（收起手机再打开、从桌面再进来）：卡可能变了，重查一遍再画；顺手标已读 */
export async function roomShown({ toNew = false } = {}) {   // toNew（Alter 用）：离开期间来了新的（回复、到了的信）就滚到底，不然停在原位看不到它
    const id = sid;
    if (!id) return;
    const fresh = toNew && phoneMem.index.sessions[id]?.unread > 0;
    const s = await getSession(id);
    if (sid !== id) return;                    // 等的时候换了会话（从通知跳进了别的会话）：交给 openRoom，这里不再动
    if (!s) { roomLeft(); ctx.leaveRoom(); return; }
    const why = await sessionLocked(s);
    if (sid !== id) return;
    locked = why;
    card = cardInfoCached().get(s.cards[0]) ?? null;
    ctx.setRoomHeader(header(s));
    paceCancel({ redraw: false }); paceSeen = null;   // 收起期间到的回复：直接显示，不排队
    await render(fresh ? { bottom: true } : {});
    readIfShowing();
}

/** 正看着这个会话、又有未读：标已读（只读标签页里写不了，就算了——未读数照旧，不打扰） */
function readIfShowing() {
    if (!sid || !ctx.isShowing(sid)) return;
    if (!(phoneMem.index.sessions[sid]?.unread > 0) || phoneWriteBlocked()) return;
    markSessionRead(sid).catch(() => {});
}

// ───────────────────────────── 回复气泡逐条冒出来（2026-12-03，纯显示动效） ─────────────────────────────
// 数据照旧一次写入；这里只决定「画不画」：用户正开着这个会话时新到的一批回复，除第一条外先藏起来，隔一会儿冒一条，等的时候末尾画「正在输入」。
// 现状是流式（onProgress）期间已经一行一行画 live 气泡：那些保持实时显示、不排队（streamed 记下它们有几条，写回后前这几条直接显示）；
// 只有「写回后才一起出现」的（不流式的接口、流式时没来得及画的、自动消息）才排队。
// 立刻全显 / 取消排队：用户发了新消息、开了新一次请求（含 ↻）、离开会话、手机收起（定时器醒来时发现没在看）、这一批被换掉 / 清空（藏着的消息不在会话里了）。
// 开关：localStorage 'smalltalk.noBubblePace' = '1' 时完全不排队（测试用；不进备份）。
const PACE_BASE = 400, PACE_PER_CHAR = 40, PACE_ONE_MAX = 1500, PACE_TOTAL_MAX = 8000;
/** 正在排队的一批：{id: 会话 id, hidden: 还没显现的消息 id（按顺序）, spent: 已经等了多久, timer}；没有 = null */
let pace = null;
/** 上一次画完时这个会话里有哪些消息：{id, ids: Set}。新出现的 = 这次有、上次没有的 */
let paceSeen = null;
/** 每个会话这次回复流式时画过几条 live 气泡（写回后前几条不再排队） */
const streamed = new Map();
/** 刚显现、正在淡入的消息 id */
const fading = new Set();
const paceOff = () => { try { return localStorage.getItem('smalltalk.noBubblePace') === '1'; } catch { return false; } };

function paceCancel({ redraw = true } = {}) {
    if (!pace) return;
    clearTimeout(pace.timer);
    pace = null;
    if (redraw && sid) render();
}
/** 排下一条：按这一条的字数算等多久；总共超过上限就把剩下的一起放出来 */
function paceSchedule() {
    if (!pace) return;
    const s = sessionNow();
    const m = s?.messages.find(x => x.id === pace.hidden[0]);
    const d = Math.min(PACE_ONE_MAX, PACE_BASE + PACE_PER_CHAR * [...(m?.content ?? '')].length);
    if (pace.spent + d > PACE_TOTAL_MAX) { paceCancel(); return; }
    pace.spent += d;
    pace.timer = setTimeout(paceStep, d);
}
function paceStep() {
    if (!pace) return;
    if (sid !== pace.id || !ctx.isShowing(pace.id)) { paceSeen = null; paceCancel({ redraw: false }); if (sid) render(); return; }
    const mid = pace.hidden.shift();
    fading.add(mid); setTimeout(() => fading.delete(mid), 600);
    if (!pace.hidden.length) { pace = null; render(); return; }
    render();
    paceSchedule();
}
/** 翻页（最后一批回复的候选，2026-12-17）要放回来的那批消息的 id：paceUpdate 不把它们当新回复 */
const flipQuiet = new Set();
/** render 里调（拿到最新的会话之后、画之前）：算出这次该藏哪些消息。返回藏着的 id 集合 */
function paceUpdate(s, id) {
    const prev = paceSeen?.id === id ? paceSeen.ids : null;
    paceSeen = { id, ids: new Set(s.messages.map(m => m.id)) };
    if (pace && pace.id !== id) paceCancel({ redraw: false });
    if (prev) {
        // 翻页翻回来的那批（flipQuiet）不是新回复：不逐条冒、不算「别的写入」
        const fresh = s.messages.filter(m => !prev.has(m.id) && !flipQuiet.has(m.id));
        for (const m of s.messages) flipQuiet.delete(m.id);
        if (fresh.length && fresh.some(m => m.role !== 'assistant')) paceCancel({ redraw: false });   // 用户发了消息 / 别的写入：全部显示
        else if (fresh.length && !pace && !paceOff() && ctx.isShowing(id)) {
            const skip = streamed.get(id) ?? 0;
            streamed.set(id, 0);
            const hidden = fresh.slice(skip > 0 ? skip : 1).map(m => m.id);
            if (skip === 0) { fading.add(fresh[0].id); setTimeout(() => fading.delete(fresh[0].id), 600); }
            if (hidden.length) { pace = { id, hidden, spent: 0, timer: 0 }; paceSchedule(); }
        }
    }
    if (pace) {
        const have = new Set(s.messages.map(m => m.id));
        pace.hidden = pace.hidden.filter(x => have.has(x));   // 被重新生成换掉 / 清空了：不再藏
        if (!pace.hidden.length) { clearTimeout(pace.timer); pace = null; }
    }
    return new Set(pace?.id === id ? pace.hidden : []);
}
// 等下一条时的「正在输入」不再画气泡，只由标题栏表示（typingNow / header）

// ───────────────────────────── 画气泡 ─────────────────────────────

const nearBottom = () => el.msgs.scrollHeight - el.msgs.scrollTop - el.msgs.clientHeight < 48;
const toBottom = () => { el.msgs.scrollTop = el.msgs.scrollHeight; };

/** 一个表情现在对应库里的哪一个（契约 PhoneMessage.sticker：先按 id，找不到按名字；整条恰好是「[表情:名字]」的文字也按名字找一次） */
function stickerFor(m) {
    const list = phoneMem.record?.stickers ?? [];
    if (m.sticker) { const byId = list.find(x => x.id === m.sticker); if (byId) return byId; }
    const name = WHOLE_TOKEN.exec(m.content)?.[1];
    return name ? findSticker(list, name) : null;
}

/** 表情图填进去（本机图按需读 'phoneimg:<id>'，有链接的直接用网址，见 phone-store.js loadStickerImg）；图丢了 / 链接打不开就换成灰色的文字 */
function fillImage(img, sticker, onFail) {
    loadStickerImg(img, sticker, onFail);
}

/**
 * 图没拿到 / 加载失败 = 静默：整行气泡不显示（只是 hidden 样式，存储里的消息不动，下次图能加载了照常出现）。
 * 气泡内容函数拿到的 onFail 就是这个：row 是 bubbleRow 建好之后才交进来的，失败来得比它早（极少）就先记着。
 */
const FAIL_CLASS = 'ph-img-fail';
function failHider() {
    let row = null, failed = false;
    return {
        fail: () => { failed = true; row?.classList.add(FAIL_CLASS); },
        attach: r => { row = r; if (failed) r.classList.add(FAIL_CLASS); },
    };
}

/** 图片气泡的内容：缩略图（点开看大图）；图不在这台设备上（备份时没带图片、图被删了）→ 整个气泡不显示 */
function photoContent(m, onFail) {
    // 只加 decoding=async（解码不挡绘制）；不加 loading=lazy：气泡图没有固定宽高（只有上限），懒加载晚到会让聊天记录跳
    const img = h('img', { class: 'ph-bub-photo', alt: '图片', draggable: false, decoding: 'async' });
    img.addEventListener('error', onFail, { once: true });
    getImage(m.image).then(x => {
        if (!x) { onFail(); return; }
        img.src = x.dataUrl;
        if (x.w && x.h) img.style.aspectRatio = `${x.w} / ${x.h}`;   // 图还没解码出来时先占好位置，免得滚动跳
    }, onFail);
    // 点一下看大图。长按 / 右键照旧出菜单（onLongPress 挂在外面的气泡上；长按触发菜单后浏览器不会再派发 click）
    img.addEventListener('click', e => { e.stopPropagation(); if (img.src) openViewer(img.src); });
    return { node: img, sticker: false, photo: true };
}

/**
 * 角色搜图的气泡（PhoneMessage.webimg，types.js「角色搜图」）：有缩略图地址 → 直接用这个地址显示（现搜不存，没有本机的图）；点开看大图（用户定的：不显示来源行、不放文件页链接，要聊天的代入感）；
 * 没有地址（没搜到）、或地址加载失败（失效 / 断网）→ 整个气泡不显示（2026-12-14 用户定：静默失败，不留「图片加载失败」占位）。
 */
function webImageContent(m, onFail) {
    const wi = m.webimg;
    if (!wi.thumb) { onFail(); return { node: h('span'), sticker: false, photo: true }; }
    const img = h('img', { class: 'ph-bub-photo ph-bub-webphoto', alt: wi.title || wi.q, draggable: false, 'data-fk': 'bub-webimg', decoding: 'async' });   // 同上：只 async、不 lazy
    img.referrerPolicy = 'no-referrer';   // 不把我们的网址告诉图片服务器
    // 必应 / 维基的图：crossorigin=anonymous（它们回 access-control-allow-origin: *，所以能正常显示）。
    // 用户自己加的图片搜索接口（webimg.src === 'custom'，2026-11-29 复核后改的）：【不加】——很多图床不回跨域头，加了就永远是「图片加载失败」；
    //   不加时照样不带 referrer（上面那行），<img> 只是显示，页面读不到它的像素
    const cors = wi.src !== 'custom';
    if (cors) img.crossOrigin = 'anonymous';
    img.loading = 'lazy';
    img.addEventListener('error', onFail, { once: true });
    img.src = wi.thumb;
    img.addEventListener('click', e => { e.stopPropagation(); if (img.src) openViewer(img.src, { cors }); });
    return { node: img, sticker: false, photo: true };
}

/** 气泡里的内容：图片 = 缩略图，搜来的图 = 网上的缩略图，表情 = 图，认不出的表情 = 灰字，其余 = 原文 */
function bubbleContent(m, onFail) {   // onFail：图没拿到 / 加载失败时调用（整行不显示）
    // 转发的聊天记录（2026-12-15）：一张「聊天记录」小卡片。和转账 / 外卖一样不带气泡框（sticker: true），时间药丸挪到页脚右侧（transfer: true）
    if (m.forward) return { node: forwardCard(m), sticker: true, transfer: true, forward: true };
    // 猜猜看的开始 / 答案卡片（2026-12-17）：同转账卡片那套（没有气泡框、时间药丸在页脚右侧）
    { const g = normalizeMessageGuess(m.guess); if (g) return { node: guessCard(g, m), sticker: true, transfer: true }; }
    if (m.image) return photoContent(m, onFail);
    if (m.webimg) return webImageContent(m, onFail);
    const tr = parseTransfer(m.content);
    if (tr) return { node: transferCard(tr, m.role === 'user', !!cleanReceived(m.received), m.id, m.role === 'user' ? m.payBy : null), sticker: true, transfer: true };   // sticker: true = 沿用表情那套「没有气泡框」的规则
    const tk = parseTakeout(m.content);
    if (tk) return { node: takeoutCard(tk, m), sticker: true, transfer: true, takeout: true };   // 外卖卡片：同样没有气泡框；transfer: true 让它共用转账那段「时间药丸挪到页脚」的样式
    const st = stickerFor(m);
    if (st) {
        const img = h('img', { class: 'ph-bub-img', alt: `[表情:${st.name}]`, title: st.name, draggable: false, decoding: 'async' });   // 只有上限没有固定尺寸：只 async、不 lazy（链接表情 loadStickerImg 自己设 lazy）
        img.addEventListener('error', onFail, { once: true });   // 本机图的数据解不出来也算失败（链接表情 loadStickerImg 里另有一条，重复调用无害）
        fillImage(img, st, onFail);
        return { node: img, sticker: true };
    }
    if (m.sticker || WHOLE_TOKEN.test(m.content)) return { node: h('span', { class: 'ph-bub-missing' }, m.content), sticker: false };
    return { node: h('span', { class: 'ph-bub-text' }, m.content), sticker: false };
}

/** 气泡属于哪个「说话人」：同一个人连续发的算一组（系统行不成组）。群聊里每个成员各是各的（'them:<卡 id>'） */
const speaker = m => (m.role === 'system' ? '' : m.letter ? `letter:${m.id}` : m.role === 'user' ? 'me' : groupOn ? `them:${fromOf(sessionNow(), m)}` : 'them');
/** 一组里的位置：first = 组里第一个（只有它带头像、上边两角大圆角），last = 最后一个（下边两角大圆角）。
 *  中间隔了日期行（天不同）或换了说话人就是新的一组。contLast：这条后面还会接生成中的气泡 / 逐条冒出的下一条，所以它不是最后一个 */
function groupPos(msgs, i, contLast) {
    const m = msgs[i], who = speaker(m);
    const same = n => n && speaker(n) === who && dayKey(n.at) === dayKey(m.at);
    return { first: !who || !same(msgs[i - 1]), last: !who || (!same(msgs[i + 1]) && !(contLast && i === msgs.length - 1 && who.startsWith('them'))) };
}
/** 没有头像的位置：占着同样的宽度，让气泡对齐不变 */
/** 群聊头像不写名字了（2026-12-03 用户定）：谁说的靠 title / aria-label（长按、悬停能看到） */
function namedAvatar(src, name) {
    const a = avatarEl(src, name);
    a.title = name;
    if (a.tagName === 'IMG') a.alt = name;
    else { a.removeAttribute('aria-hidden'); a.setAttribute('role', 'img'); }
    a.setAttribute('aria-label', name);
    return a;
}
const avatarGap = () => h('span', { class: 'ph-chat-av ph-chat-av-gap', 'aria-hidden': 'true' });

/**
 * 拍一拍（2026-12-09，phone-pat.js）：对方的头像双击 = 拍了拍 TA（群里 = 那个成员）。用 src/ui/double-tap.js（触屏两次抬手 + 电脑的 dblclick）。
 * 界面上不提示有这个功能（彩蛋）。卡删了（只能看）的会话、不在群里的前成员不绑。
 * 2026-12-12 起（用户定的）：写完通知条，像发了一条消息一样让对方回一次（startReply，亲手发的、不是自动请求；忙就排队、和连续发的消息合成一项）。
 * 连拍几下只发一次：每拍一下把「发」往后推 PAT_SEND_DELAY（patTimers，按会话），停手之后才发；这期间用户点了发送 / 重试（那次请求本来就看得到拍一拍）= 不再另发。
 */
const PAT_SEND_DELAY = 1500;
const patTimers = new Map();   // 会话 id → 定时器
function cancelPatSend(id) { const t = patTimers.get(id); if (t) { clearTimeout(t); patTimers.delete(id); } }
function schedulePatSend(id) {
    cancelPatSend(id);
    patTimers.set(id, setTimeout(() => {
        patTimers.delete(id);
        // 到点时再看一遍：只读 / 停止保存 / 正在恢复、模型没配好 = 不发（通知条留着，下次请求照样看得到）；卡删了由 phoneReply / pumpQueue 自己挡
        if (phoneWriteBlocked() || modelBlock()) { if (sid === id) paintCompose(); return; }
        startReply(id);
    }, PAT_SEND_DELAY));
}
function patTarget(av, cardId) {
    if (locked || !cardId) return av;
    av.dataset.fk = 'chat-pat-av';
    av.dataset.card = cardId;
    onDoubleTap(av, () => doPat(cardId));
    return av;
}
let patGuard = { k: '', t: 0 };   // double-tap.js 的两条路（触屏 + dblclick）可能连着触发同一下：800 毫秒内同一个人只拍一次
async function doPat(cardId) {
    const id = sid;
    if (!id || locked) return;
    const k = `${id}:${cardId}`, t = Date.now();
    if (patGuard.k === k && t - patGuard.t < 800) return;
    patGuard = { k, t };
    const s = sessionNow();
    if (!s?.cards?.includes(cardId)) return;   // 群里已经退群的人：拍不到
    const why = phoneWriteBlocked();
    if (why) { toast(why); return; }
    try { await patFriend(id, cardId); haptic('pat'); if (sid === id) render({ bottom: true }); }   // 新的通知条在最底下：滚过去；拍一拍记下来的这一刻震两下
    catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    schedulePatSend(id);
}

function bubbleRow(m, i, s, mine, pos) {
    if (m.role === 'system') {
        // 群通知（2026-12-03）：文字按种类 + 现在的卡名现拼（改名后跟着变）；没有菜单（不能收藏、不能编辑），不算「最后一批」（lastBatch 只认 assistant）
        const nt = normalizeNotice(m.notice);
        if (nt) return h('div', { class: 'ph-bub-sys ph-bub-notice', 'data-i': i, 'data-fk': `bub-notice:${i}`, 'data-kind': nt.kind }, noticeText(nt.kind, nt.cards.map(c => cardInfoCached().get(c)?.name || '已删除的角色'), nt.pv));
        // 拍一拍（2026-12-09，phone-pat.js）：同样的小灰条，文字按现在的名字现拼（私聊：备注 > 卡名；群：卡名）。没有菜单
        const pt = normalizePat(m.pat);
        // 匿名期间拍的（anonNames，2026-12-17）：名字处写当时的代号
        if (pt) return h('div', { class: 'ph-bub-sys ph-bub-notice ph-bub-pat', 'data-i': i, 'data-fk': `bub-pat:${i}` },
            patText(pt, id => m.anonNames?.[id] || (groupOn ? speakerName(s, id) : nameNow(s))));
        // 群聊匿名开启 / 结束（2026-12-17，phone-anon.js）：同样的小灰条；结束时选了揭晓的，画一张「谁是谁」的卡片
        const ev = cleanAnonEvent(m.anonEvent);
        if (ev) {
            const rv = ev === 'off' ? normalizeAnonReveal(m.anonReveal) : null;
            if (rv) return anonRevealCard(rv, i);
            return h('div', { class: 'ph-bub-sys ph-bub-notice ph-bub-anon', 'data-i': i, 'data-fk': `bub-anon:${i}`, 'data-kind': ev }, ev === 'on' ? ANON_ON_TEXT : ANON_OFF_TEXT);
        }
        // 亲属卡扣款通知（kinpay）：按存下的 content 现算、只显示金额（2026-12-12 以前的通知 content 带收款人，现算时去掉；不改存储）
        if (m.kinpay === true) return h('div', { class: 'ph-bub-sys', 'data-i': i, 'data-fk': `bub-kinpay:${i}` }, kinPayNoticeShown(m.content));
        return h('div', { class: 'ph-bub-sys', 'data-i': i }, m.content);
    }
    if (m.letter) return letterRow(m, i);
    const me = m.role === 'user';
    const fav = favoriteAt(s, i);
    const hider = failHider();
    const { node, sticker, photo, transfer, takeout, forward } = bubbleContent(m, hider.fail);
    const meta = h('span', { class: 'ph-bub-meta' },
        fav ? h('span', { class: 'ph-bub-star', 'data-fk': 'bub-star', title: fav.note ? `已收藏：${fav.note}` : '已收藏', 'aria-label': '已收藏' }, icon('chat-star')) : null,
        h('time', null, clockText(m.at)));
    const bub = h('div', {
        class: `ph-bub${sticker ? ' ph-bub-sticker' : ''}${transfer ? ' ph-bub-transfer' : ''}${takeout ? ' ph-bub-takeout' : ''}${forward ? ' ph-bub-fwd' : ''}${photo ? ' ph-bub-photobox' : ''}${fav ? ' ph-bub-faved' : ''}${fading.has(m.id) ? ' ph-bub-in' : ''}${flash?.id === m.id && Date.now() < flash.until ? ' ph-bub-flash' : ''}`, 'data-fk': `bub:${i}`, 'data-i': i, 'data-id': m.id, tabindex: 0,
        'aria-label': `${msgName(s, m)}：${forward ? forwardTitle(m.forward) : m.content}${noTime ? '' : `（${clockText(m.at)}）`}${fav ? '，已收藏' : ''}。长按或右键打开菜单`,
        ...(groupOn && !me ? { 'data-from': fromOf(s, m) } : {}),
    }, node, meta);
    // 引用（PhoneMessage.quote，phone-quote.js）：文字气泡正文上方一小块；名字现算（不存），点它滚到原消息。表情 / 图片 / 转账 / 外卖气泡不画（用户只会挂在文字气泡上，角色那边 splitReply 也只挂文字）
    const qt = !sticker && !photo ? normalizeQuote(m.quote) : null;
    if (qt) bub.insertBefore(quoteBlock(qt, s), node);
    // Reading 带过来的前文（2026-12-20，PhoneMessage.bookCtx）：气泡里只显示用户写的字，正文下面一行很小的字说明带了前文（前文本身不显示）
    if (me && !sticker && !photo && m.bookCtx) node.after(h('span', { class: 'ph-bub-ctx', 'data-fk': 'bub-ctx' }, bookCtxNote(m.bookCtx)));
    // 文字气泡：真正的时间 meta 绝对定位在右下角；同时在文字后面放一个看不见的「占位」（宽度和 meta 一样，靠 data-t 里的字撑开）。
    // 为什么不用 float：时间原来是 float:right 放在文字后面，气泡宽度（shrink-to-fit）取决于浏览器怎么算「文字后面跟着一个浮动」的最大宽度；
    // 有的 WebView 不把它算进去，结果一个字的气泡只有一个字宽，时间被挤成 00: / 15 两行。占位是普通行内元素，任何引擎都老老实实算进宽度，
    // 短气泡 = 一行（字 + 时间），长气泡 = 占位跟在最后一个字后面，放不下就整个落到下一行，真时间始终贴着右下角
    if (!sticker && !photo) bub.append(h('span', { class: `ph-bub-meta ph-bub-meta-sp${fav ? ' has-star' : ''}`, 'aria-hidden': 'true', 'data-t': clockText(m.at) }));
    onLongPress(bub, at => bubbleMenu(m.id, at));
    attachQuoteSwipe(bub, m.id);
    if (groupOn && !me) {
        // 群聊：头像用这个成员的（私聊里的聊天头像 > 卡头像），一组里只有第一个气泡左边带头像（和私聊一样），不写名字
        // 匿名期间发的（m.anon）：代号头像（底色 + emoji），名字也只有代号；双击照样拍一拍（拍到的是这个成员，通知条上写代号）
        const who = fromOf(s, m), nm = speakerName(s, m.from);
        const av = !pos.first ? avatarGap() : patTarget(m.anon ? anonAvatarEl(m.anon) : namedAvatar(memberAv.get(who) ?? '', nm), who);
        const grow = h('div', { class: `ph-bub-row them${pos.first ? ' grp-first' : ' cont'}${pos.last ? ' grp-last' : ''}`, 'data-i': i }, av, bub);
        hider.attach(grow);
        return withSelectCheck(grow, m, i);
    }
    // 自己匿名期间发的（m.anon）：右边也是自己这一轮的代号头像（用户定的：自己的也只显示代号）
    const av = !pos.first ? avatarGap() : me ? (m.anon ? anonAvatarEl(m.anon) : mine()) : patTarget(peerAvatar(s), s.cards[0]);
    const row = h('div', { class: `ph-bub-row ${me ? 'me' : 'them'}${pos.first ? ' grp-first' : ' cont'}${pos.last ? ' grp-last' : ''}`, 'data-i': i }, av, bub);
    hider.attach(row);
    return withSelectCheck(row, m, i);
}

/**
 * Alter 里到了的信（2027-01-02，PhoneMessage.letter）：居中一张贺卡（alter/letter-card.js），没有气泡框、没有头像。
 * 外面仍是 .ph-bub-row > .ph-bub[data-id]：多选、跳转、重画时钉住位置都按它找；ph-bub-sticker = 沿用「不带框」那套规则
 */
function letterRow(m, i) {
    const box = h('div', { class: `ph-bub ph-bub-sticker ph-bub-letter${flash?.id === m.id && Date.now() < flash.until ? ' ph-bub-flash' : ''}`, 'data-fk': `bub:${i}`, 'data-i': i, 'data-id': m.id }, letterCardNode(m));
    onLongPress(box, at => bubbleMenu(m.id, at));
    return withSelectCheck(h('div', { class: 'ph-bub-row ph-letter-row', 'data-i': i }, box), m, i);
}

/**
 * 匿名结束时的揭晓卡片（2026-12-17，PhoneMessage.anonReveal）：居中一张小卡片，标题「匿名已结束 · 揭晓」，下面一行一个「代号头像 代号 → 名字」。
 * 和转账 / 外卖 / 聊天记录卡片同一套 --pay-* 变量（phone.css「群聊匿名」），五套主题的味道自动带上。没有菜单（同通知条）。名字是揭晓那一刻存下的（快照）
 */
function anonRevealCard(list, i) {
    return h('div', { class: 'ph-anon-reveal', 'data-i': i, 'data-fk': 'anon-reveal' },
        h('b', { class: 'ph-anon-reveal-title' }, `${ANON_OFF_TEXT} · 揭晓`),
        h('div', { class: 'ph-anon-reveal-list' }, ...list.map(x => h('div', { class: 'ph-anon-reveal-item', 'data-fk': 'anon-reveal-item', 'data-code': x.code },
            anonAvatarEl(x.code, { cls: 'ph-chat-av-sm' }), h('span', { class: 'ph-anon-reveal-code' }, x.code), h('span', { class: 'ph-anon-reveal-arrow', 'aria-hidden': 'true' }, '→'),
            h('span', { class: 'ph-anon-reveal-name' }, x.me ? `${x.name}（我）` : x.name)))));
}

/**
 * 多选中（2026-12-15）：这一行前面放一个勾选框（原生 <input type=checkbox>，样子吃各主题对勾选框的现成规则，和 Music 选歌的 .mu-check 一样不接鼠标——
 * 点哪儿都由 blockWhileSelecting 在外层统一接住、切换勾选）。只有气泡行才有（日期条、通知条走不到这里）；给截图展示页画的时候不加
 */
function withSelectCheck(row, m, i) {
    if (!select || select.sid !== sid || shotStatic) return row;
    row.classList.add('ph-sel-row');
    row.prepend(h('input', { type: 'checkbox', class: 'ph-sel-check', 'data-fk': `sel-check:${i}`, tabindex: -1, 'aria-label': '选中这条', checked: select.ids.has(m.id) }));
    return row;
}

/**
 * 重画整个会话（消息、生成中的气泡、输入区）。气泡上千条也是整段重建：简单、不会和存储对不上；真慢了再改成增量。
 * @param {{bottom?: boolean}} [o]   bottom：画完滚到最底下（默认：原来就在底下才滚）
 */
async function render({ bottom } = {}) {
    if (!sid) return;
    const n = ++drawing;
    const id = sid;
    const s = await getSession(id);
    const myAv = await myAvatarUrl();
    const tav = isAlterChat(s) ? myAv : await themAvatarUrl(s?.chatAvatar?.img, card?.avatar ?? '');
    const bgUrl = await roomBgUrl(s);   // 这个会话自己的聊天背景（换图 / 恢复默认 / 恢复备份后的重画也走这里）
    // 群聊：会话里出现过的每个说话人（现在的成员 + 退了群的）的头像
    const grp = isGroupChat(s);
    const avs = new Map();
    if (grp) {
        const cards = cardInfoCached();
        for (const who of new Set([...s.cards, ...s.messages.map(m => m.from).filter(Boolean)])) avs.set(who, await memberAvatarUrl(who, cards).catch(() => ''));
    }
    if (n !== drawing || sid !== id) return;
    if (!s) return;
    applyRoomBg(bgUrl);
    themAv = tav;
    myAvNow = myAv;
    groupOn = grp;
    // 多选：勾着的消息已经不在了（被删 / 重新生成换掉 / 清空）就从勾选里去掉（按 id 建一次集合，线性）
    if (select && select.sid === id) {
        const have = new Set(s.messages.map(m => m.id));
        for (const x of [...select.ids]) if (!have.has(x)) select.ids.delete(x);
    }
    memberAv.clear();
    for (const [k, v] of avs) memberAv.set(k, v);
    noTime = !followsRealTime(phoneMem.record, s);
    el.pane.classList.toggle('ph-notime', noTime);
    const stick = bottom ?? nearBottom();
    const now = new Date();
    const nodes = [];
    let prevDay = '';
    const paceHidden = paceUpdate(s, id);   // 逐条冒出来：还藏着的消息（画法同重新生成时被换掉的那批：不画，成组按画出来的算）
    const liveHere = (!!live && live.sessionId === id) || paceHidden.size > 0;   // 后面还要接生成中的气泡 / 下一条：最后一条对方的气泡不算这一组的最后一个
    const mine = () => avatarEl(myAv, '我', { me: true });
    // 重新生成进行中：旧的那一批还在会话里（写回成功才替换），这里只是不画；失败 / 停了 / 回复为空时它们照原样画回来。成组和头像按「画出来的」算
    const gone = new Set([...(live && live.sessionId === id ? live.replaces : []), ...paceHidden]);
    const shown = s.messages.filter(m => !gone.has(m.id));
    // 窗口：只画 shown（画出来的，过滤掉隐藏的之后）里的最后 winN 条。
    // 要跳到某一条（focusNext）时先把窗口加大到包含它；不在底部时来了新消息，winN 跟着加，起点不动
    if (focusNext != null) winN = Math.max(winN, s.messages.length - focusNext + ROOM_CONTEXT);
    else if (winSeen != null && shown.length > winSeen && !stick) winN += shown.length - winSeen;
    winSeen = shown.length;
    const startJ = Math.max(0, shown.length - winN);
    moreAbove = startJ > 0;
    if (moreAbove) nodes.push(h('div', { class: 'ph-chat-more', 'data-fk': 'room-more', 'aria-hidden': 'true' }, '…'));
    let j = 0;
    s.messages.forEach((m, i) => {
        if (gone.has(m.id)) return;
        if (j < startJ) { j++; return; }
        const day = dayKey(m.at);
        // 日期条：不跟随现实时间的会话不画（noTime）。窗口的第一条前面没有上一条，prevDay 为空，所以一定带日期
        if (day !== prevDay && !noTime) { nodes.push(h('div', { class: 'ph-chat-day' }, h('span', null, dayLabel(m.at, now)))); prevDay = day; }
        const pos = groupPos(shown, j, liveHere);
        if (j === startJ) pos.first = true;   // 接缝：窗口第一条一定当一组的开头（带头像），不然它的头像在没画的那头
        j++;
        nodes.push(bubbleRow(m, i, s, mine, pos));
    });
    if (!shown.length) nodes.push(h('p', { class: 'ph-chat-hint', 'data-fk': 'chat-room-empty' }, locked ? '没有聊天记录。' : '还没有消息。说点什么吧——一行一个气泡。'));
    // 「重新生成」：最后一批回复下面的一个小 ↻（替换这一批，用户定的）。卡删了、正在回复时不出
    // 2026-12-03 起：只有【本会话自己】正在回复时不出；别处忙 / 队里有别的会话 = 照出、点了排队（startReply）。本会话排着普通回复时也不出（那次本来就会接着回）；
    // 排着重新生成时照出、可点（再点 = 什么都不做）
    const mineBusyHere = isPhoneBusy() && phoneGen.sessionId === id;
    const plainQueuedHere = replyQueue.has(id) && !replyQueue.item(id)?.regenerate;
    // 多选中不出 ↻（这时点什么都是在勾选）
    if (!select && !locked && !mineBusyHere && !plainQueuedHere && !paceHidden.size && lastBatch(s.messages).length) {
        const ro = !!phoneWriteBlocked();
        // 翻页器（2026-12-17，types.js「补记：最后一批回复的候选」）：重说过的最后一批旁边「‹ n / m ›」，在生成过的几批之间切（纯文字，不发请求）。
        // 条件在 ↻ 的基础上再严一点：这个会话排着任何回复（含排着的重新生成，它要核对最后一批）时不出；只读时禁用。箭头复用 ↻ 的小圆按钮，到头绕回（同 RP 的候选箭头）
        // 候选只在内存里（phone-store.js「最后一批回复的候选」）：刷新后就没了
        const cnt = !replyQueue.has(id) ? replyAltsOf(id) : null;
        const flip = d => {
            const t = (cnt.n - 1 + d + cnt.m) % cnt.m;
            for (const m of replyAltBatch(id, t) ?? []) flipQuiet.add(m.id);
            return run(() => flipReplyAlt(id, t));
        };
        nodes.push(h('div', { class: 'ph-bub-regen-row' },
            h('button', { type: 'button', class: 'ph-bub-regen', 'data-fk': 'chat-regen', title: '重新生成（替换最后这一批回复）', 'aria-label': '重新生成',
                disabled: ro, onclick: () => startReply(id, { regenerate: true }) }, icon('chat-regen')),
            cnt ? h('span', { class: 'ph-bub-swipes' },
                h('button', { type: 'button', class: 'ph-bub-regen', 'data-fk': 'room-swipe-prev', title: '上一批回复', 'aria-label': '上一批回复', disabled: ro, onclick: () => flip(-1) }, '‹'),
                h('span', { class: 'ph-bub-swipe-count', 'data-fk': 'room-swipe-count', 'aria-live': 'polite' }, `${cnt.n} / ${cnt.m}`),
                h('button', { type: 'button', class: 'ph-bub-regen', 'data-fk': 'room-swipe-next', title: '下一批回复', 'aria-label': '下一批回复', disabled: ro, onclick: () => flip(1) }, '›')) : null));
    }
    // 就地操作（进 / 退多选、收藏、删一条、备注……）引起的重画：整段重建会让浏览器把 scrollTop 夹回去或按新高度算，画面往下弹。
    // 不贴底、也不是要跳到某条时，重画前记下第一条可见气泡和它离顶边的距离，画完（含底栏出现 / 消失改变了可视高度之后）把同一条挪回原处。
    // 用 offsetTop（布局位置），理由同 loadMore
    const anchorBox = el.msgs;
    let anchorMid = null, anchorDelta = 0;
    holdAnchor = null;
    if (!stick && focusNext == null) {
        const row = [...anchorBox.querySelectorAll('.ph-bub-row[data-i]')].find(r => r.offsetTop + r.offsetHeight > anchorBox.scrollTop);
        anchorMid = row?.querySelector(':scope > .ph-bub')?.dataset.id ?? null;
        if (row) anchorDelta = row.offsetTop - anchorBox.scrollTop;
    }
    el.msgs.replaceChildren(...nodes, el.live);
    el.msgs.classList.toggle('ph-selecting', !!select);
    paintLive();
    paintCompose();
    scheduleTakeoutTick(s);
    if (focusNext != null) { const f = focusNext; focusNext = null; flashBubble(f); }
    else if (stick) toBottom();
    else if (anchorMid) {
        holdAnchor = { mid: anchorMid, delta: anchorDelta, until: Date.now() + 4000, last: null };
        applyHoldAnchor();
    }
}

/**
 * 重画后的「钉住」：图片气泡的 <img> 是新建的，要等 load 才有高度，画完那一刻视口上方的图片行是矮的，随后图一张张撑开 = 内容往下顶。
 * 所以重画记下的锚点（第一条可见气泡 + 离顶边的距离）在 4 秒内每张图 load / 出错时再挪回一次；
 * 用户自己动手了（滚轮 / 手指按下 / 按键，见建聊天室处的监听）就放手。不能比 scrollTop：浏览器自己的滚动锚定也会改它。
 */
let holdAnchor = null;
function applyHoldAnchor() {
    const a = holdAnchor, box = el.msgs;
    if (!a) return;
    if (Date.now() > a.until) { holdAnchor = null; return; }
    const row = box.querySelector(`.ph-bub[data-id="${CSS.escape(a.mid)}"]`)?.parentElement;
    if (!row) { holdAnchor = null; return; }
    box.scrollTop = row.offsetTop - a.delta;
}

/**
 * 往上翻到顶：窗口加 ROOM_STEP 条重画，并按住视野——记下第一条可见气泡和它离消息区顶边的距离，画完把同一条挪回原处，画面不跳。
 * 自动加载、不用点；loadingMore 防重入（上一批没画完时滚动事件再来也不重复补）
 */
async function loadMore() {
    if (loadingMore || !moreAbove || !sid) return;
    loadingMore = true;
    try {
        // 用 offsetTop（布局位置）而不是 getBoundingClientRect：后者带着动画 / 变换的中间值，实测画完前后差十几像素
        const box = el.msgs;
        const row = [...box.querySelectorAll('.ph-bub-row[data-i]')].find(r => r.offsetTop + r.offsetHeight > box.scrollTop);
        const mid = row?.querySelector(':scope > .ph-bub')?.dataset.id;
        const delta = row ? row.offsetTop - box.scrollTop : 0;
        winN += ROOM_STEP;
        await render({ bottom: false });
        const now = mid ? box.querySelector(`.ph-bub[data-id="${CSS.escape(mid)}"]`)?.parentElement : null;
        if (now) box.scrollTop = now.offsetTop - delta;
    } finally { loadingMore = false; }
}

/**
 * 保证某条消息已经画在页面上（所有「跳到某条消息」的入口共用：点引用条；openRoom 带 focus 时 render 里用同一条规则）。
 * 不在已画的窗口里 = 把窗口加大到包含它（再多带 ROOM_CONTEXT 条上文）并重画。消息已经不存在 = false（调用方保持原来的行为：什么都不做）
 */
async function ensureDrawn(mid) {
    const s = sessionNow(), i = indexOf(mid);
    if (!s || i < 0) return false;
    if (el.msgs.querySelector(`.ph-bub[data-id="${CSS.escape(mid)}"]`)) return true;
    winN = Math.max(winN, s.messages.length - i + ROOM_CONTEXT);
    await render({ bottom: false });
    return true;
}

/**
 * 连着的文字气泡「一摞」（2026-12-15）：同一个人紧挨着的两个普通文字气泡，上下只留一条分割边框（样式在 phone.css「连排的文字气泡」）。
 * 给下面那一行加 ph-stk-up（和上一行连着）、上面那一行加 ph-stk-dn（和下一行连着）。
 * 为什么在 JS 里算：生成中的气泡在 .ph-chat-live（display: contents）里，和已存的行在 DOM 里不是兄弟，CSS 的相邻选择器接不上；
 * 「普通文字」= 不是表情 / 图片 / 转账 / 外卖（图片类气泡没有框）。「.cont」已经保证同一个说话人、同一天；
 * 中间隔了日期条 / 通知条 / 隐藏的失败图片行就不是相邻，不连。每次画完（render 和 paintLive）整体重算一遍，不留状态。
 */
function markStacks(box = el.msgs) {   // box：截图展示页（openShot）也用同一套规则排它自己的那几条
    const seq = [...box.children].flatMap(c => (c === el.live ? [...c.children] : [c]));
    const plain = r => r.classList.contains('ph-bub-row') && !r.classList.contains('ph-img-fail') && (() => {
        const b = r.querySelector(':scope > .ph-bub');
        return !!b && !b.matches('.ph-bub-sticker, .ph-bub-photobox') && !b.querySelector('img');
    })();
    let prev = null;
    for (const r of seq) {
        r.classList?.remove('ph-stk-up', 'ph-stk-dn');
        const ok = plain(r);
        if (ok && prev && r.classList.contains('cont')) { r.classList.add('ph-stk-up'); prev.classList.add('ph-stk-dn'); }
        prev = ok ? r : null;
    }
}

/** 生成中的那几个气泡 + 「正在输入」（只在开着的正是生成中的那个会话时画） */
function paintLive() {
    paintLiveRows();
    markStacks();
    syncHeadTyping();   // 「正在输入」只体现在标题栏上；开始 / 结束 / 逐条冒出的间隙都会走到这里
}
function paintLiveRows() {
    if (!live || live.sessionId !== sid) {
        el.live.replaceChildren();
        return;
    }
    const stick = nearBottom();
    const s = sessionNow();
    const msgs = (s?.messages ?? []).filter(m => !live.replaces.includes(m.id));
    // [图片:关键词] 的行（带 webq）生成中不画：搜图期间只有「正在输入」的三个点，等图或失败占位出来（2026-11-29 用户定的：不显示「正在找图」）
    const shown = live.bubbles.filter(b => !b.webq);
    // 每个生成中的气泡的说话人（群聊按 from；私聊都是 'them'），最后那个「正在输入」用 pendingFrom
    const who = k => (groupOn ? `them:${(k < shown.length ? shown[k].from : live.pendingFrom) || s?.cards?.[0] || ''}` : 'them');
    const prevWho = msgs.length > 0 ? speaker(msgs[msgs.length - 1]) : '';
    const first = k => (k === 0 ? prevWho !== who(0) : who(k - 1) !== who(k));   // 接在同一个人上一组后面：不再带头像
    // 群开着匿名（2026-12-17）：生成中的气泡也画代号头像（写回时会盖上同一个代号；对照表里还没有这个人 = 照旧画真头像，写回时会补抽）
    const round = groupOn ? anonRound(s) : null;
    const av = k => {
        if (!first(k)) return avatarGap();
        if (!groupOn) return peerAvatar(s);
        const id = who(k).slice(5);
        const code = anonCodeOf(round, id);
        return code ? anonAvatarEl(code) : namedAvatar(memberAv.get(id) ?? '', speakerName(s, id));
    };
    // 没写完的那一行不画（不逐字蹦，用户定的），「正在输入中…」在标题栏（header）；已写完的行照旧画成气泡，最后一个当这一组的末尾
    const cls = k => `ph-bub-row them live${first(k) ? ' grp-first' : ' cont'}${k === shown.length - 1 ? ' grp-last' : ''}`;
    const rows = shown.map((b, k) => h('div', { class: cls(k) }, av(k),
        h('div', { class: 'ph-bub', ...(groupOn ? { 'data-from': b.from ?? '' } : {}) }, b.sticker || WHOLE_TOKEN.test(b.content) ? bubbleContent(b).node : h('span', { class: 'ph-bub-text' }, b.content))));
    el.live.replaceChildren(...rows);
    if (stick) toBottom();
}

/**
 * 手机用的模型现在发不出去时给人看的一句（2026-12-02）；能发 / 还不知道 = null。
 * 接口列表还在读、读不出来时不下结论（同 model-picker.js refProblem 的「读早了」规矩），照常让发，发不出去由请求报错。
 * 跟着 RP（没另选）时明说「RP 那边没选好」，并告诉用户手机可以单独选一个——不只是叫人去配 RP。
 */
function modelBlock() {
    if (endpointsLoading() || endpointsUnavailable()) return null;
    if (!phoneModelProblem()) return null;
    return phoneMem.record?.modelRef
        ? '手机用的模型还没配好，现在发不出去。'
        : 'RP 那边还没选好模型，手机现在跟着 RP，所以也发不出去。手机可以单独用一个模型，不用先去配 RP：';
}

/** 输入区：卡删了 → 一句说明；写不了 → 灰掉并写原因。生成中发送键照旧（2026-12-03 起没有停止） */
function paintCompose() {
    const blocked = phoneWriteBlocked();
    const mineBusy = isPhoneBusy() && phoneGen.sessionId === sid;
    // 别处正忙（2026-12-03 起）不再灰掉发送键、也不写「等那边结束再发」：照常发，回复排队（界面上不提示，用户定的）
    if (locked) {
        el.row.hidden = true;
        el.stickers.hidden = true;
        el.why.hidden = false;
        el.why.dataset.fk = 'chat-locked';
        el.why.textContent = groupOn ? '这个群里成员的角色卡都已经删了：聊天记录留着，能看、能删、能收藏，但不能再发消息。'
            : '这张角色卡已经删了：聊天记录留着，能看、能删、能收藏，但不能再发消息。';
    } else {
        el.row.hidden = false;
        el.stickers.hidden = !stickerOpen;
        const noModel = !blocked && !mineBusy ? modelBlock() : null;
        if (noModel) {
            // 手机用的模型没配好（2026-12-02）：说清楚，并给一个直接去「给手机选模型」的按钮——RP 没配好时不逼用户先去配 RP
            el.why.dataset.fk = 'chat-nomodel';
            el.why.hidden = false;
            el.why.replaceChildren(h('span', { 'data-fk': 'chat-nomodel-text' }, noModel),
                h('button', { type: 'button', class: 'linkbtn ph-chat-nomodel-btn', 'data-fk': 'chat-nomodel-pick', onclick: () => ctx.openMeModel() }, '给手机选模型'));
        } else {
            el.why.dataset.fk = 'chat-blocked';
            el.why.hidden = !blocked;
            el.why.textContent = blocked || '';
        }
    }
    paintQuote();
    paintSelbar();
    for (const b of [el.ta, el.plus, el.smile, el.photo, el.transfer, el.takeout, el.anon, el.guess, el.notes, el.letter]) b.disabled = !!blocked;
    paintAnonItem();
    paintNotesItem();
    el.letter.hidden = !isAlterChat(sessionNow());   // 致 x 天后只在 Alter 里
    el.guess.hidden = groupOn || !!locked;   // 猜猜看只在私聊
    if (blocked || locked) closeMore();
    el.send.disabled = !!blocked || (!locked && !!modelBlock());
    // 发送时的提示（不是错误：比如「这个接口不能看图」）
    const hint = sid ? hints.get(sid) : null;
    el.hint.hidden = !hint;
    if (hint) {
        el.hint.replaceChildren(h('span', { 'data-fk': 'chat-hint-text' }, hint),
            h('button', { type: 'button', class: 'ph-chat-notice-x', 'data-fk': 'chat-hint-close', 'aria-label': '关掉这条提示', onclick: () => { hints.delete(sid); paintCompose(); } }, '×'));
    }
    // 生成失败的提示（带「重试」）
    const nt = sid ? notices.get(sid) : null;
    el.notice.hidden = !nt;
    if (nt) {
        el.notice.replaceChildren(h('span', { 'data-fk': 'chat-notice-text' }, nt),
            !locked ? h('button', { type: 'button', class: 'btn', 'data-fk': 'chat-retry', disabled: !!blocked || mineBusy, onclick: () => startReply(sid, { regenerate: regens.get(sid) === true }) }, '重试') : null,
            h('button', { type: 'button', class: 'ph-chat-notice-x', 'data-fk': 'chat-notice-close', 'aria-label': '关掉这条提示', onclick: () => { notices.delete(sid); paintCompose(); } }, '×'));
    }
}

/** 正在闪的那个气泡：{id: 消息 id, until: 闪到什么时候}。记在这里而不是只加在节点上：闪的过程中可能又重画一次（换了新节点），bubbleRow 照它补上 */
let flash = null;

/** 把第 i 个气泡滚到中间、闪一下（从收藏页 / 通知跳进来） */
function flashBubble(i) {
    const row = el.msgs.querySelector(`.ph-bub-row[data-i="${i}"]`);
    if (!row) return;
    el.msgs.scrollTop = row.offsetTop - el.msgs.clientHeight / 2 + row.offsetHeight / 2;
    const bub = row.querySelector('.ph-bub');
    flash = { id: bub.dataset.id, until: Date.now() + 1600 };
    bub.classList.add('ph-bub-flash');
    setTimeout(() => { flash = null; el.msgs.querySelector('.ph-bub-flash')?.classList.remove('ph-bub-flash'); }, 1600);
}

// ───────────────────────────── 发送和生成 ─────────────────────────────

/** 点发送按钮 */
async function doSend() {
    if (!sid || locked || sending) return;
    const why = phoneWriteBlocked();
    if (why) { toast(why); return; }
    // 本会话自己正在回复（2026-12-03 第二版）：照常写进去，回复排队（startReply → enqueueReply），这次结束后一次请求接着回。
    // 在途那次的回复会写在新消息后面，新消息记在它的 unseen 上，仍算「还没被回过」（见文件头）。
    // 只有【空着点】不排：TA 正在回 / 已经排着，再要一次「接着说」没有意义（还白花一次请求）
    const selfPending = (isPhoneBusy() && phoneGen.sessionId === sid) || replyQueue.has(sid);
    if (selfPending && !el.ta.value.trim() && !(pendingPhotos.get(sid)?.length)) return;
    if (modelBlock()) { paintCompose(); return; }   // 手机用的模型没配好：Enter 也不发（文字留在框里），提示行上有去选模型的按钮
    paceCancel();
    haptic('tap');   // 上面的拦截都过了 = 这次点击确实会发出东西（空着点且 TA 已在回的那种直接 return 了，不震）
    sending = true;
    sendingId = sid;
    try { await sendAndReply(); } finally { sending = false; sendingId = null; pumpQueue(); }   // 没写成时：队首若是这个会话，刚才被挡着，现在可以发了
}

async function sendAndReply() {
    const id = sid, text = el.ta.value;
    const photos = pendingPhotos.get(id) ?? [];
    el.ta.value = '';
    drafts.delete(id);
    pendingPhotos.delete(id);
    paintAttach();
    fitInput();
    closeMore();
    try {
        // 一行一个气泡；整行的「[表情:名字]」发成表情气泡；选了图片就在文字前面按顺序各加一个图片气泡（数据层，图和气泡一个事务）
        // 引用：必须有正文文字才带（挂在文字气泡上，图片气泡不带）；没打字 = 引用条留着、和以前的空发一样。发成功才清（写失败时文字和引用一起还给用户）
        const quote = text.trim() && quoteDraft?.sid === id ? quoteDraft.q : null;
        // Reading 带过来的前文（2026-12-20）：同引用，有正文文字才带、挂在第一个文字气泡上；发成功才清
        const bookCtx = text.trim() && ctxDraft?.sid === id ? ctxDraft.c : null;
        if (text.trim() || photos.length) await sendUserText(id, text, { ...(photos.length ? { photos } : {}), ...(quote ? { quote } : {}), ...(bookCtx ? { bookCtx } : {}) });
        if (quote && quoteDraft?.q === quote) { quoteDraft = null; paintQuote(); }
        if (bookCtx && ctxDraft?.c === bookCtx) { ctxDraft = null; paintCtx(); }
    } catch (e) {
        if (sid === id && !el.ta.value) { el.ta.value = text; drafts.set(id, text); fitInput(); }   // 没写成：字和图都还给输入框
        if (photos.length && !pendingPhotos.has(id)) { pendingPhotos.set(id, photos); if (sid === id) paintAttach(); }
        toast(e?.message ?? String(e), 'error');
        return;
    }
    toBottom();
    sendingId = null;   // 这条已经落盘：排着的这个会话可以发了（startReply 里可能直接排队 / 由 pumpQueue 发）
    startReply(id);   // 手机空着：它的第一个 await 之前就同步立起了忙碌标记，返回后 sending 可以放开；手机正忙（别的会话或这个会话自己）：排队
}

/**
 * 让对方回一次（发送之后、加好友之后、重试、重新生成）。不抛错：出了问题都变成看得见的提示。
 * @param {string} id
 * @param {{regenerate?: boolean}} [o]
 */
export async function startReply(id, { regenerate = false, auto = false, member = null, queued = false, expect = null, ping = null } = {}) {
    // ping（2026-12-20）：被移出 / 加回群的角色私聊用户的那一次（pumpPings 发的）。当作成员变动那类请求：不排队、不取消拍一拍攒着的、失败只记日志
    if (ping) member = member ?? { ping };
    // 发送排队（2026-12-03）：手机正忙、或已经有排着的（先来先发）→ 排进 replyQueue，不拦、不 toast。
    // 成员变动后的接话不排（它的条件 memberChangeBlocked 已经把「忙 / 有排队」挡掉了）。重新生成 / 带替换的重试也排（带 regenerate 和当时的最后一批，见 enqueueReply）；
    // 本会话自己正在回复时的重新生成不排（↻ 本来不出、重试不可点）。
    // queued = pumpQueue 发的那一次：已经轮到它了，不再看队列；expect = 排队的重新生成点下去那一刻的最后一批（phoneReply 的 expectReplace，对不上就不发）
    // 拍一拍攒着还没发的（schedulePatSend）：这次（或它排进去的那一项）本来就看得到通知条，不再另发
    if (!member && !regenerate) cancelPatSend(id);
    if (!queued && !member && (isPhoneBusy() || phoneQueued())) {
        if (regenerate && isPhoneBusy() && phoneGen.sessionId === id) return;
        enqueueReply(id, { auto, regenerate });
        return;
    }
    if (isPhoneBusy()) return;                 // 成员变动后的接话 / 队列发的那次碰上忙（理论上不会）：不发
    if (!auto && !member && !queued) cancelWaitOnline();   // 用户自己点了重试 / 发了新消息：不再等断网恢复（排着的那次在排进去时已经取消过了）
    paceCancel();                              // 新的一次请求：上一批还没冒完的直接全显示
    streamed.set(id, 0);
    notices.delete(id);
    hints.delete(id);
    regens.set(id, regenerate);                // 重试 / 断网后的自动重发沿用同一个选项（重新生成失败了，重试仍是替换，不是再接一批）
    // 重新生成：先按「最后一批」把要被替换的旧气泡藏起来（和数据层认的是同一批）；流式开始后以 onProgress 给的 replaces 为准
    const sess = sessionNow();
    live = { sessionId: id, bubbles: [], pending: '', replaces: regenerate && sess?.id === id ? lastBatch(sess.messages).map(i => sess.messages[i].id) : [] };   // lastBatch 给的是下标，不是消息
    let r;
    // phoneReply 一开始（第一个 await 之前）就同步地立起忙碌标记，所以下面马上重画时 ↻ 已经收起、再发的消息会排队
    const p = phoneReply(id, {
        regenerate,
        ...(regenerate && expect ? { expectReplace: expect } : {}),
        // 成员变动后的接话（2026-12-03）：按自动请求走（不执行标记、总超时、[不发] = 不写），见 phone-gen.js
        ...(member ? { auto: member.ping ? { kind: 'ping', notice: member.ping } : { kind: 'member', notice: member } } : {}),
        // 提示（这个接口不能看图之类）请求发出去之前就给：手机壳里输入框上面留一条（点 × 才关）+ toast 一下
        onNotes: ns => { hints.set(id, ns.join('；')); if (sid === id) paintCompose(); },
        onProgress: pr => {
            if (live?.sessionId !== id) return;
            live.bubbles = pr.bubbles;
            live.pending = pr.pending;
            streamed.set(id, Math.max(streamed.get(id) ?? 0, pr.bubbles.filter(b => !b.webq).length));
            live.pendingFrom = pr.pendingFrom ?? null;   // 群聊：正在输入的是谁
            if (Array.isArray(pr.replaces) && pr.replaces.join() !== live.replaces.join()) { live.replaces = pr.replaces; if (sid === id) render(); }
            if (sid === id) paintLive();
        },
    });
    if (sid === id) render({ bottom: true });
    try { r = await p; } catch (e) { r = { ok: false, added: 0, error: e?.message ?? String(e), notes: [] }; }
    live = null;
    if (r.notes?.length && !hints.has(id)) hints.set(id, r.notes.join('；'));   // 兜底：onNotes 没来得及调到
    if (r.error && member) {
        // 成员变动后的接话失败：不重试、不留「重试」提示（那个按钮会发一次平时的请求）、不 toast，只记日志（2026-12-08：自动请求失败界面上什么都不出现；半截也不写，见 phone-gen.js）
        logAutoFail('群成员变动后的接话', r.error);
    } else if (r.error) {
        // 浏览器认为断网：提示改成「连上后自动重发」，并等一次 online。只有断网才自动重试——接口报错、key 不对这类在线时的失败自动重试只会白花额度，照旧留手动的「重试」
        const offline = !auto && navigator.onLine === false;
        const text = offline ? '网络断开了，连上后自动重发。' : r.error === '回复是空的' ? 'TA 的回复是空的（什么都没收到）。' : `没回成：${r.error}`;
        notices.set(id, text);
        if (offline) await armWaitOnline(id);
        if (!ctx.isShowing(id)) toast(text, 'error');
    }
    if (sid) await render();                   // 不管开着的是哪个会话：忙碌结束了，发送键 / ↻ 要恢复
    if (r.added > 0 && !ctx.isShowing(id)) notifyReply(id, r.added);
    // 聊天记忆（2026-12-20，phone-memory-run.js）：用户亲手发的这一次（含排队发的、重试、重新生成）成功写下了回复 → 看一眼这个会话够不够整理一次。
    // 成员变动后的接话 / 被移出的人的 ping（member）不触发；主动消息 / 日历到点不经过这里。不 await（它自己查能不能发、占手机、只发一次）
    if (!member && r.added > 0 && !r.error) tidyMemory(id);
}

/**
 * 排一项（startReply 在手机正忙时调）：每个会话最多一项（已经在排 = 什么都不加，轮到时按那一刻会话里的全部内容发一次）。
 * 用户发了新的：这个会话的失败提示清掉、断网自动重发取消（同不排队时 startReply 的做法）；断网恢复后的自动重发（auto）排进来时不取消别的。
 */
function enqueueReply(id, { auto = false, regenerate = false } = {}) {
    // 重新生成（2026-12-03）：记下现在的最后一批（轮到时核对，对不上就丢）。没有最后一批 = 没什么可换的，不排
    let item = {};
    if (regenerate) {
        const s = phoneMem.sessions.get(id);
        const batch = s ? lastBatch(s.messages).map(i => s.messages[i].id) : [];
        if (!batch.length) { console.info('[手机] 重新生成没排：没有可以替换的最后一批'); return; }
        item = { regenerate: true, batch };
    }
    if (!auto) cancelWaitOnline();
    notices.delete(id);
    replyQueue.add(id, item);   // 同一会话已经在排：普通的优先（排着重新生成时用户发了新消息 → 降级成普通回复），同种的不动（phone-queue.js mergeQueueItem）
    if (sid === id) render();                  // 「在等」那行出来、↻ 收起来
    pumpQueue();                               // 手机其实空着（队首在等接口列表之类）：试一下
}

let pumping = false, pumpAgain = false;
/**
 * 发队首那一项（手机一次请求结束、接口列表读回来、排进新的一项、发送写完时调；没有定时器）。整个手机同一时间仍然只有一个请求：
 *   - 手机正忙 / 接口列表还在读 / 队首正在写用户消息（sendingId）→ 先不发，等下一次调用（这几样结束时都会再调到这里）；
 *   - 只读 / 停止保存 / 正在恢复 → 整个队列清掉（好不了；恢复完会话可能都换了），不发、不弹框；
 *   - 这一项的会话不在了 / 卡删了 / 手机用的模型没配好 → 丢掉这一项，接着看下一项；
 *   - 都没问题 → 拿出来，同步调 startReply（phoneReply 第一个 await 之前就立起忙碌标记，中间没有空隙让自动请求插进来）。
 * 失败（报错、一个字没收到）走 startReply 平时的处理（失败提示 / 断网等 online），不重新入队；一次只拿一项，所以不会自己反复重发。
 * 自动请求那边（phone-auto.js gate、朋友圈回应、成员接话、头像描述）把「队列不空」当成忙，所以队列空了才轮到它们。
 */
async function pumpQueue() {
    if (pumping) { pumpAgain = true; return; }
    pumping = true;
    try {
        for (;;) {
            pumpAgain = false;
            const id = replyQueue.peek();
            if (!id || isPhoneBusy() || endpointsLoading() || id === sendingId) return;
            const blocked = phoneWriteBlocked();
            if (blocked) { if (replyQueue.clear()) console.info('[手机] 排着的回复不发了：', blocked); if (sid) render(); return; }
            const s = await getSession(id).catch(() => null);
            const why = !s ? '会话不在了' : (await sessionLocked(s).catch(() => '会话读不出来')) || phoneModelProblem();
            if (replyQueue.peek() !== id) continue;   // 等的时候队列变了（清空 / 被拿走）：重新看队首
            if (why) { replyQueue.take(id); console.info('[手机] 排着的回复不发了：', why); if (sid === id) render(); continue; }
            if (isPhoneBusy() || endpointsLoading() || id === sendingId || phoneWriteBlocked()) continue;   // 等的时候又忙了：回到上面再判断（多半是 return，等下一次调用）
            // 排着的重新生成（2026-12-03）：现在的最后一批还得是点 ↻ 那一刻那批（期间清空 / 删了 / 插进来新的一批 → 丢掉，不发、不弹）。
            // 读完会话之后到这里没有别的写入能插进来（手机不忙、自动请求看见队列不空不发、这个会话没在写用户消息）；phoneReply 现读时还会用 expectReplace 再核对一次
            const it = replyQueue.item(id) ?? {};
            if (it.regenerate) {
                const cur = lastBatch(s.messages).map(i => s.messages[i].id);
                if (!cur.length || cur.join(',') !== it.batch.join(',')) { replyQueue.take(id); console.info('[手机] 排着的重新生成不发了：最后一批变了'); if (sid === id) render(); continue; }
            }
            replyQueue.take(id);
            startReply(id, it.regenerate ? { queued: true, regenerate: true, expect: it.batch } : { queued: true });
            return;
        }
    } finally {
        pumping = false;
        if (pumpAgain) { pumpAgain = false; setTimeout(pumpQueue, 0); }
    }
}

function cancelWaitOnline() {
    if (waitOnline) removeEventListener('online', waitOnline.fn);
    waitOnline = null;
}
const sigOf = s => (s ? `${s.messages.length}:${s.messages[s.messages.length - 1]?.id ?? ''}` : '');

/** 等一次 online：连上后若这个会话还在、样子没变，就等同点一次「重试」（只这一次，再失败不再自动） */
async function armWaitOnline(id) {
    cancelWaitOnline();
    const sig = sigOf(await getSession(id).catch(() => null));
    const fn = async () => {
        if (waitOnline?.fn !== fn) return;
        cancelWaitOnline();
        const s = await getSession(id).catch(() => null);
        if (!s || sigOf(s) !== sig || await sessionLocked(s)) {
            // 对不上就不发；提示改掉，免得还写着「会自动重发」
            if (s && notices.has(id)) { notices.set(id, '网络断开过，聊天内容之后有变动，没有自动重发。可以点「重试」。'); if (sid === id) paintCompose(); }
            return;
        }
        startReply(id, { auto: true, regenerate: regens.get(id) === true });
    };
    waitOnline = { id, sig, fn };
    addEventListener('online', fn);
}

/**
 * 群里加人 / 移人成功之后（group-dialogs.js 调；建群不调）：按会话最后一条通知发【一次】让成员接话的请求。
 * 不能发（phone-gen.js memberChangeBlocked：只读、手机 / RP 正忙、前一次还在跑、开关关着、模型没配好……）= 什么都不做，不排队、不补发；返回不发的原因（null = 发了）。
 * 界面和平时一样：「对方正在输入」；期间用户发的消息排队（没有停止按钮）。
 */
export async function startMemberReply(id) {
    try { return await startMemberReply0(id); }
    // 不管群里的接话发没发：被移出 / 加回的人那几项都在它之后才轮到（发了 = 等它结束后的空闲回调；没发 = 现在就看一次）
    finally { pumpPings().catch(e => console.warn('[群聊] 被移出的成员私聊请求', e?.message ?? e)); }
}

/**
 * 被移出 / 加回群的角色私聊用户的机会（2026-12-20，phone-group.js memberPingNote）：一项 = 私聊会话里刚写了一条被移出 / 加回的通知条（phone-store.js onMemberNudge）。
 * 每人每次变动最多一次、不连锁（这次私聊的回复里不执行任何隐藏标记，自动请求的规矩）。只在内存里，不落盘。
 * 轮到时现查：手机忙 = 等下一次空闲（不丢）；用户有发送在排队 = 全部放弃、不补发；其余发不了（只读、模型没配好、这个私聊主动消息关着……）= 放弃这一项；
 * 超过 PING_TTL_MS 没轮上的也丢（比如界面没走 startMemberReply、拖了很久才碰上一次空闲）。没有私聊会话的人根本不会进这里（数据层只写已有的私聊）。
 * 请求不加 auto 标记（同接话）、不计每日主动消息次数、失败只记 console、半截不写。
 */
const pings = [];
const PING_TTL_MS = 2 * 60 * 1000;
let pinging = false;
async function pumpPings() {
    if (pinging) return;
    pinging = true;
    try {
        while (pings.length) {
            if (phoneQueued()) { pings.length = 0; return; }
            if (isPhoneBusy()) return;   // 等下一次空闲（onPhoneIdle 会再来）
            const p = pings.shift();
            if (Date.now() - p.at > PING_TTL_MS) continue;
            const s = await getSession(p.sessionId).catch(() => null);
            if (!s) continue;
            const why = memberPingBlocked(s) ?? (await sessionLocked(s));
            if (why) { console.info('[群聊] 被移出 / 加回的成员不私聊用户：', why); continue; }
            if (phoneQueued()) { pings.length = 0; return; }   // 上面有 await：期间用户发了消息
            startReply(p.sessionId, { ping: { kind: p.kind, groupName: p.groupName } });   // 不 await：它自己的结束会触发空闲回调，再轮到下一项
            return;
        }
    } finally { pinging = false; }
}

async function startMemberReply0(id) {
    const s = await getSession(id).catch(() => null);
    const last = s?.messages?.[s.messages.length - 1];
    const nt = last?.role === 'system' ? normalizeNotice(last.notice) : null;
    if (!s || !nt) return '最后一条不是群通知';
    const why = memberChangeBlocked(s) ?? (await sessionLocked(s));
    if (why) { console.info('[群聊] 成员变动后不发接话请求：', why); return why; }
    startReply(id, { member: nt });
    return null;
}

/** 回复到了、但用户没在看这个会话：顶上滑下一条通知 */
async function notifyReply(id, added) {
    const s = await getSession(id).catch(() => null);
    if (!s || isAlterChat(s)) return;   // Alter 的回复不弹通知
    showPhoneNotice(await noticeFor(s, added));
}

// ───────────────────────────── 图片：选图、暂放、查看 ─────────────────────────────

/**
 * 文件框选好了几张图（可以多选）：一张一张按 imagePlan 的 'photo' 规则处理（缩放 / 原样 / 拒收），暂放在输入框上面，等点发送。
 * 一次最多 MAX_PHOTOS_PER_SEND 张（连同已经放着的一起算）：多出来的只取前面的并提示；某张被拒（类型不对 / 太大 / 读不出来）= 提示是哪张、为什么，其余照常放进去。
 */
async function pickPhoto() {
    const files = [...(el.photoInput.files ?? [])];
    el.photoInput.value = '';                  // 同一张图再选一次也要触发 change
    if (!files.length || !sid) return;
    const id = sid;
    const have = pendingPhotos.get(id)?.length ?? 0;
    const take = files.slice(0, Math.max(0, MAX_PHOTOS_PER_SEND - have));
    const problems = [];
    if (files.length > take.length) problems.push(`一次最多发 ${MAX_PHOTOS_PER_SEND} 张图片，多出来的 ${files.length - take.length} 张没有加`);
    const got = [];
    for (const file of take) {
        try {
            const img = await fileToPhoneImage(file, 'photo');
            got.push({ dataUrl: img.dataUrl, w: img.w, h: img.h });
        } catch (e) { problems.push(`「${file.name || '图片'}」：${e?.message ?? String(e)}`); }
    }
    // 处理的时候用户可能已经发送了 / 又选了一批：按现在放着的重新算上限，不超 9 张
    const now = pendingPhotos.get(id) ?? [];
    const add = got.slice(0, Math.max(0, MAX_PHOTOS_PER_SEND - now.length));
    if (add.length < got.length) problems.push(`一次最多发 ${MAX_PHOTOS_PER_SEND} 张图片，有 ${got.length - add.length} 张没有加`);
    if (add.length) pendingPhotos.set(id, [...now, ...add]);
    if (problems.length) toast(problems.join('\n'), 'error');
    if (sid === id) { paintAttach(); if (add.length && !isNarrow()) el.ta.focus({ preventScroll: true }); }
}

/** 输入框上面那几张「待发送」的图（每张缩略图带 ×）；没有就藏起来 */
function paintAttach() {
    const list = sid ? pendingPhotos.get(sid) : null;
    el.attach.hidden = !list?.length;
    if (!list?.length) { el.attach.replaceChildren(); return; }
    const id = sid;
    el.attach.replaceChildren(
        ...list.map((p, i) => h('span', { class: 'ph-chat-attach-item', 'data-fk': 'chat-photo-item' },
            h('img', { src: p.dataUrl, alt: `待发送的图片 ${i + 1}`, draggable: false }),
            h('button', { type: 'button', class: 'ph-chat-attach-x', 'data-fk': 'chat-photo-remove', 'aria-label': `不发第 ${i + 1} 张图片`, title: '不发这张图片',
                onclick: () => { const cur = pendingPhotos.get(id) ?? []; cur.splice(i, 1); if (cur.length) pendingPhotos.set(id, cur); else pendingPhotos.delete(id); paintAttach(); } }, '×'))));
    // 以前缩略图后面还有一句「N / 9 张，点发送和文字一起发」：2026-11-29 用户定的去掉，只留缩略图和 ×
}

function openViewer(src, { cors = true } = {}) {
    if (cors) el.viewImg.crossOrigin = 'anonymous'; else el.viewImg.removeAttribute('crossorigin');
    el.viewImg.src = src;
    el.zoom?.reset();
    el.viewer.hidden = false;
    el.viewer.focus({ preventScroll: true });
    phoneNavChanged();
}
function closeViewer() {
    if (!el.viewer || el.viewer.hidden) return;
    el.viewer.hidden = true;
    el.zoom?.reset();
    el.viewImg.removeAttribute('src');
    phoneNavChanged();
}

// ───────────────────────────── 「+」面板和转账 ─────────────────────────────

/** 转账图标：圆里一对方向相反的箭头（内联 SVG，不用图片文件）。固定字符串，不含用户内容 */
const TRANSFER_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M7.5 9.5h9m-2.5-2.5 2.5 2.5-2.5 2.5M16.5 14.5h-9m2.5-2.5-2.5 2.5 2.5 2.5"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12.3 2.7 2.7L16 9.6"/></svg>';

/**
 * 「+」面板里的格子，一条一格（要加新项：在这里加一条，fk 沿用 / 新起一个 data-fk，run 写点了以后做什么；不用动别处）。
 * expand = 这一格控制着一个展开的面板（带 aria-expanded）。disabled 的统一规则在 paintCompose（只读 / 停止保存时整排灰）
 */
const MORE_ITEMS = [
    { key: 'smile', fk: 'chat-smile', label: '表情', icon: () => icon('chat-smile'), expand: true, run: () => toggleStickers() },
    { key: 'photo', fk: 'chat-photo', label: '图片', title: `发图片（一次最多 ${MAX_PHOTOS_PER_SEND} 张，和这次的文字一起发）`, icon: () => icon('chat-image'), run: () => el.photoInput.click() },
    { key: 'transfer', fk: 'chat-transfer', label: '转账', icon: () => icon('chat-transfer'), run: () => doTransfer() },
    { key: 'takeout', fk: 'chat-takeout', label: '外卖', title: '帮对方点外卖', icon: () => foxIcon(() => icon('chat-takeout')), run: () => doTakeout() },
    // 群聊匿名（2026-12-17，phone-anon.js）：只在群里出现（paintCompose 按 groupOn 藏），开着时这一格的字换成「结束匿名」（paintAnonItem）。界面上不解释机制（用户定的）
    { key: 'anon', fk: 'chat-anon', label: ANON_NAME, icon: () => icon('chat-anon'), run: () => doAnon() },
    // 猜猜看（2026-12-17，phone-guess.js）：只在私聊出现（paintGuessItem 按 groupOn 藏）
    { key: 'guess', fk: 'more-guess', label: GUESS_NAME, icon: () => icon('chat-guess'), run: () => doGuess() },
    // 书评（2026-12-29，booknotes-form.js）：勾哪几本书的书评跟着这个私聊发给 TA。只在私聊出现，勾了书时字后面带本数（paintNotesItem）
    { key: 'notes', fk: 'more-notes', label: '书评', icon: () => icon('chat-booknotes'), run: () => doBookNotes() },
    // 致 x 天后（2027-01-02，alter/letter-form.js）：只在 Alter 里出现（paintCompose）。寄出后会话里多一条灰字，滚到底给人看见
    { key: 'letter', fk: 'more-letter', label: '致 x 天后', icon: () => icon('chat-letter'), run: () => {
        const id = sid;
        openLetterForm({ onSent: () => { if (sid === id) render({ bottom: true }); } });
    } },
];

/** 「书评」这一格：群聊里没有；会话上勾着书时写成「书评 · 本数」 */
function paintNotesItem() {
    if (!el.notes) return;
    const s = sessionNow();
    const n = s?.bookNotes?.length ?? 0;
    el.notes.hidden = !isPrivateChat(s) || !!locked;
    el.notes.dataset.on = n ? '1' : '0';
    const label = n ? `书评 · ${n}` : '书评';
    el.notes.setAttribute('aria-label', label);
    el.notes.title = label;
    el.notes.lastElementChild.textContent = label;
}

async function doBookNotes() {
    const s = sessionNow();
    if (!sid || locked || !isPrivateChat(s)) return;
    const why = phoneWriteBlocked();
    if (why) { toast(why); return; }
    const id = sid, checked = s.bookNotes ?? [];
    const books = await run(() => listCommentedBooks(s.cards[0]));
    if (!books || sid !== id) return;
    const ids = await askBookNotes(books, checked);
    if (!ids || ids.join('\n') === checked.join('\n')) return;
    await run(() => setSessionOptions(id, { bookNotes: ids }));
}

let moreOpen = false;
/** 点面板外面收起（只在展开时挂着；点「+」自己由它的 onclick 处理）。不登记后退层：它只是个小面板 */
const moreOutside = e => { if (!el.more.hidden && !el.more.contains(e.target) && !el.plus.contains(e.target)) closeMore(); };   // 只管「更多」页；表情页点外面不收
function toggleMore() {
    if (moreOpen) { closeMore(); return; }
    moreOpen = true;
    el.more.hidden = false;
    el.plus.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', moreOutside, true);
    toBottom();
}
function closeMore() {
    if (!moreOpen) return;
    moreOpen = false;
    stickerOpen = false; stickerFolder = '';
    el.more.hidden = true;
    el.stickers.hidden = true;
    el.smile.setAttribute('aria-expanded', 'false');
    el.plus.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', moreOutside, true);
}

// ───────────────────────────── 群聊匿名（2026-12-17，phone-anon.js；types.js「补记：群聊匿名」） ─────────────────────────────
// 「+」面板一格：没开 =「匿名」，点了马上开（phone-store.js startAnon：给群里每个人包括自己抽代号、落一条「匿名已开启」，不发请求）；
//   开着 =「结束匿名」，点了先用页内弹框问要不要揭晓（揭晓 / 不揭晓 / 取消），再 endAnon（揭晓 = 一张谁是谁的卡片，不揭晓 = 一条「匿名已结束」）。
// 显示：匿名期间发的消息按消息上存的代号画名字和头像（bubbleRow / msgName）；生成中的气泡按会话上的对照表画（paintLiveRows）。

/** 「匿名」这一格：只在群里出现；字跟着开没开变 */
function paintAnonItem() {
    if (!el.anon) return;
    const s = sessionNow();
    const on = !!(groupOn && anonRound(s));
    el.anon.hidden = !groupOn || !!locked;
    el.anon.dataset.on = on ? '1' : '0';
    const label = on ? `结束 ${ANON_NAME}` : ANON_NAME;
    el.anon.setAttribute('aria-label', label);
    el.anon.title = label;
    const span = el.anon.lastElementChild;
    if (span && span.textContent !== label) span.textContent = label;
}

let anonBusy = false;
async function doAnon() {
    if (!sid || locked || anonBusy) return;
    const why = phoneWriteBlocked();
    if (why) { toast(why); return; }
    const id = sid;
    const s = sessionNow();
    if (!isGroupChat(s)) return;
    anonBusy = true;
    try {
        if (!anonRound(s)) {
            try { await startAnon(id); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
            if (sid === id) render({ bottom: true });
            return;
        }
        const pick = await askChoice({ fk: 'chat-anon-end', title: `结束 ${ANON_NAME}`, panelClass: 'ph-chat-dlg',
            body: [h('p', null, '要揭晓这一轮谁是谁吗？')],
            buttons: [{ text: '取消', value: null, fk: 'anon-end-cancel' }, { text: '不揭晓', value: 'hide', fk: 'anon-end-hide' }, { text: '揭晓', value: 'reveal', fk: 'anon-end-reveal', primary: true }] });
        if (!pick) return;
        try { await endAnon(id, { reveal: pick === 'reveal' }); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
        if (sid === id) render({ bottom: true });
    } finally { anonBusy = false; }
}

// ───────────────────────────── 猜猜看（2026-12-17，phone-guess.js；types.js「补记：猜猜看」） ─────────────────────────────
// 「+」面板一格（只在私聊）。点了看这个会话现在有没有进行中的局：
//   没有 → 出题表单（guess-form.js askGuessForm）→ startGuess（局 + 开始卡片）→ 照常让对方回（模型只知道「我想好了」，不知道谜底）；
//   自己出的 → 小面板看自己的谜底，「揭晓」→ revealGuess（答案卡片）→ 照常让对方回（这一次模型才看到谜底）；
//   对方出的 → 小面板只说「对方想好了」，谜底遮着；「偷看」露一个字（位置记在 guessPeekPos，只在内存里；同一局只露这一个），
//     并记下「偷看了还没告诉模型」（phone-gen.js markGuessPeeked：下一次亲手发的请求带一句，不说是哪个字）。偷看本身不写存储、不发请求。
// 输赢靠聊天自然结束（二十问用完 / 猜中，角色写 [揭晓]），没有「认输」；对方出的题面板上有「中止游戏」（直接出答案卡片、不发请求，abortGuess）。
// 两种小面板都没有「取消」：点外面 / Esc / 后退键关。表单点了「想好了」之后「+」面板已经收起（点格子时 closeMore）。

/** 偷看露的位置：'会话 id:开始卡片 id' → 谜底里第几个字（只在内存里，刷新后重抽无所谓） */
const guessPeekPos = new Map();
let guessBusy = false;
async function doGuess() {
    if (!sid || locked || guessBusy || sending) return;
    const why = phoneWriteBlocked();
    if (why) { toast(why); return; }
    const id = sid;
    const s = sessionNow();
    if (!isOneToOne(s)) return;
    guessBusy = true;
    try {
        const g = guessOf(s);
        if (g?.by === 'char') {
            const key = `${id}:${g.mid}`;
            const pick = await openCharGuessPanel({ answer: g.answer, peekPos: guessPeekPos.get(key) ?? -1, onPeek: () => {
                let p = guessPeekPos.get(key);
                if (p === undefined) { p = pickPeekPos(g.answer); guessPeekPos.set(key, p); markGuessPeeked(id, g.mid); }
                return p;
            } });
            // 「中止游戏」：直接出角色这边的答案卡片、局结束；不发请求（用户下次说话时模型从历史里看到是对方中止的），不问确认
            if (pick === 'abort') {
                try { await abortGuess(id); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
                if (sid === id) render({ bottom: true });
            }
            return;
        }
        if (g?.by === 'me') {
            const img = g.img ? await getImage(g.img).catch(() => null) : null;
            const pick = await openMyGuessPanel({ answer: g.answer, imgUrl: img?.dataUrl ?? '' });
            if (pick !== 'reveal' || sid !== id) return;
            if (modelBlock()) { paintCompose(); return; }
            await writeThenReply(id, () => revealGuess(id));
            return;
        }
        if (modelBlock()) { paintCompose(); return; }
        const form = await askGuessForm();
        if (!form || sid !== id || phoneWriteBlocked()) return;
        await writeThenReply(id, () => startGuess(id, form));
    } finally { guessBusy = false; }
}
/** 写一张卡片，再像发了一条消息一样让对方回（同 doTransfer：忙就排队；写不成 = toast、不发） */
async function writeThenReply(id, write) {
    if (sending) return;
    sending = true;
    sendingId = id;
    try {
        try { await write(); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
        toBottom();
        sendingId = null;
        startReply(id);
    } finally { sending = false; sendingId = null; pumpQueue(); }
}

/** 问号图标（卡片左上）：固定字符串，不含用户内容 */
const GUESS_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.7 9.4a2.4 2.4 0 1 1 3.3 2.2c-.7.3-1 .8-1 1.5v.5"/><path d="M12 16.6h.01" stroke-width="2.4"/></svg>';

/**
 * 开始 / 答案卡片：上半图标 + 一行大字 + 一行小字，答案卡片有图就在下面放一张缩略图（点了看大图），页脚「猜猜看」；时间药丸由转账那段规则落在页脚右侧。
 * 开始卡片上【永远没有谜底】（消息上本来就不存）。没有点击动作。
 */
function guessCard(g, m) {
    const start = g.kind === 'start';
    const title = start ? '我想好了，来猜吧' : g.answer || '（看图）';
    const sub = start ? `你来提问，最多 ${GUESS_MAX_QUESTIONS} 问` : g.stopped ? '游戏中止 · 谜底揭晓' : '谜底揭晓';
    const card = h('div', { class: `ph-guess-card ${start ? 'start' : 'end'}`, 'data-fk': start ? 'msg-guess-start' : 'msg-guess-end', 'data-by': g.by,
        'aria-label': start ? `${GUESS_NAME}开始：${title}` : `${GUESS_NAME}揭晓：${g.answer || '一张图'}` },
        h('div', { class: 'ph-guess-top' }, svgNode(GUESS_SVG),
            h('div', { class: 'ph-guess-txt' }, h('b', { class: 'ph-guess-title', 'data-fk': start ? 'guess-start-title' : 'guess-end-answer' }, title), h('span', { class: 'ph-guess-sub' }, sub))),
        h('div', { class: 'ph-guess-foot' }, GUESS_NAME));
    if (!start && g.img) {
        const img = h('img', { class: 'ph-guess-pic', alt: '谜底的图', draggable: false, 'data-fk': 'guess-end-img', hidden: true });
        img.decoding = 'async';
        getImage(g.img).then(x => { if (x) { img.src = x.dataUrl; img.hidden = false; } }, () => {});
        img.addEventListener('click', e => { e.stopPropagation(); if (img.src) openViewer(img.src, { cors: false }); });
        card.insertBefore(img, card.lastChild);
    }
    return card;
}

/**
 * 转账表单（页内弹框）：金额必填（数字，最多两位小数），备注可空，「支付方式」下拉（2026-12-09 亲属卡）。返回 {amount, note, kin}；取消 = null。
 * 支付方式：第一项「{我的名字}的卡」（默认），下面每个把亲属卡绑给了用户的角色一项「{角色名}的亲属卡」；kin = 选中的那一项 {sid, card, name}，选第一项 = null。
 * 没有任何绑定时下拉里只有第一项（照样显示——界面上不提示亲属卡这回事，下拉里多出来的项就是唯一的痕迹）。
 * @param {{payer: string, kins: {sid: string, card: string, name: string}[]}} pay
 */
function askTransfer(pay = { payer: '我', kins: [] }) {
    const { overlay, panel, close, result } = openDialog('chat-transfer-dialog', '转账');
    const amount = h('input', { type: 'number', inputmode: 'decimal', min: '0.01', max: String(TRANSFER_MAX), step: '0.01', class: 'ph-chat-dlg-input', 'data-fk': 'chat-transfer-amount', placeholder: '金额（元）', 'aria-label': '金额' });
    const note = h('input', { type: 'text', maxLength: TRANSFER_NOTE_MAX, class: 'ph-chat-dlg-input', 'data-fk': 'chat-transfer-note', placeholder: `备注（可不写，最多 ${TRANSFER_NOTE_MAX} 字）`, 'aria-label': '备注' });
    // 原生下拉（样子吃各主题对 select 的现成规则）；value '' = 自己的卡，别的 = 卡主私聊的会话 id
    const method = h('select', { class: 'ph-chat-dlg-input', 'data-fk': 'chat-transfer-pay', 'aria-label': '支付方式' },
        h('option', { value: '' }, `${pay.payer}的卡`),
        ...pay.kins.map(k => h('option', { value: k.sid }, `${k.name}的亲属卡`)));
    const cancel = h('button', { type: 'button', 'data-fk': 'chat-transfer-cancel', onclick: () => close(null) }, '取消');
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'chat-transfer-ok', disabled: true, onclick: () => {
        const a = parseAmountInput(amount.value);
        if (a != null) close({ amount: a, note: note.value, kin: pay.kins.find(k => k.sid === method.value) ?? null });
    } }, '转账');
    const sync = () => { ok.disabled = parseAmountInput(amount.value) == null; };
    amount.addEventListener('input', sync);
    for (const i of [amount, note]) i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ok.click(); } });
    panel.append(h('div', { class: 'bk-body imp-body' }, amount, note, h('label', { class: 'ph-chat-pay' }, h('span', null, '支付方式'), method)), h('div', { class: 'bk-foot' }, cancel, ok));
    document.body.append(overlay);
    amount.focus();
    return result;
}

/** 点「转账」格子：弹表单 → 确认后等同于用户发了一条内容为 [转账:金额 备注] 的消息（写入、触发回复、排队都走现成的路径）。输入框里的草稿不动 */
async function doTransfer() {
    const blockedNow = () => (!sid || locked || sending) ? true : false;
    if (blockedNow()) return;
    const why = phoneWriteBlocked();
    if (why) { toast(why); return; }
    if (modelBlock()) { paintCompose(); return; }
    const id = sid;
    const cur = sessionNow();
    const form = await askTransfer({ payer: payerName(cur), kins: isAlterChat(cur) ? [] : await kinChoices() });   // Alter 里没有亲属卡
    if (!form || sid !== id || blockedNow() || phoneWriteBlocked()) return;
    sending = true;
    sendingId = id;
    try {
        const token = transferToken(form.amount, form.note);
        try { await sendUserText(id, token, form.kin ? { payBy: form.kin.card } : {}); }
        catch (e) { toast(e?.message ?? String(e), 'error'); return; }
        toBottom();
        // 用亲属卡付的（2026-12-09）：往卡主的私聊里写扣款通知，再照平时的发送排队给卡主发一次请求（用户定的：等于用户同时发了两条消息，
        // 不算自动请求——不计每日次数、不受自动消息开关管、隐藏标记照常执行）。卡主就是当前会话 = 通知也落在这里、只发一次请求（下面的 startReply(id)）。
        // 通知写不进去（卡主的会话没了 / 卡删了）：转账照样发出去了，只是不通知、不给卡主发请求
        // 2026-12-12：通知里只有金额——卡主只知道亲属卡支出了多少，不知道付给了谁、备注是什么（phone-transfer.js「亲属卡支付对两头都是遮住的」）
        let ownerSid = null;
        if (form.kin) {
            try { await appendKinNotice(form.kin.sid, kinPayNoticeText(parseTransfer(token).text)); ownerSid = form.kin.sid; }
            catch (e) { console.warn('[亲属卡] 扣款通知没写进去：', e?.message ?? e); }
        }
        sendingId = null;
        startReply(id);
        if (ownerSid && ownerSid !== id) startReply(ownerSid);   // 手机这时一定在忙（上一句刚立起忙碌标记）或有排队 → 排进队列，轮到时发
    } finally { sending = false; sendingId = null; pumpQueue(); }
}

/** 转账弹框里「{我的名字}的卡」的名字：这个会话的「我的姓名」→ 手机个人资料的网名 → 「我」 */
function payerName(s) {
    return s?.myName || phoneMem.record?.profile?.name || '我';
}

/**
 * 转账弹框「支付方式」下拉里的亲属卡（2026-12-09）：每个把亲属卡绑给了用户（PhoneSession.kinCard）的私聊一项 {sid, card, name}。
 * 卡主的私聊会话不在 / 卡删了（被锁）的不列；名字优先用备注名（只在界面上显示）。读不出来 = []（下拉里就只有自己的卡）
 */
async function kinChoices() {
    try {
        const cards = await cardInfo();
        const out = [];
        for (const [kid, e] of Object.entries(phoneMem.index?.sessions ?? {})) {
            if (!isPrivateChat(e)) continue;
            const s = await getSession(kid).catch(() => null);
            if (!s || !isPrivateChat(s) || !cleanKinCard(s.kinCard)) continue;
            if (await sessionLocked(s).catch(() => 'x')) continue;
            out.push({ sid: kid, card: s.cards[0], name: chatName(s, cards) });
        }
        return out;
    } catch { return []; }
}

/** 转账卡片上「X的亲属卡支付」的 X（界面用，备注名优先）：卡主的私聊在目录里有备注就用备注，否则卡名；都没有 = ''（卡删了 / 恢复后对不上） */
function kinOwnerLabel(cardId) {
    const e = Object.values(phoneMem.index?.sessions ?? {}).find(x => isPrivateChat(x) && x.cards[0] === cardId);
    return e?.title || cardInfoCached().get(cardId)?.name || '';
}

/** 转账卡片：上半橙底（图标 + 金额 + 备注），下半页脚「转账」。时间药丸由 CSS 落在页脚右侧。备注空时按谁发的写默认话 */
function transferCard(tr, mine, received, msgId, payBy = null) {
    // 已领取：橙色变浅发灰、图标换对勾、小字写「已收款」（对方的）/「已被领取」（我发的）。对方发的、还没领的：点一下 = 领取
    const canTake = !mine && !received && !locked;
    const note = received ? (mine ? '已被领取' : '已收款') : (tr.note || (mine ? '转账给对方' : '转账给你'));
    let downAt = 0;
    const card = h('div', { class: `ph-transfer${received ? ' received' : ''}${canTake ? ' takeable' : ''}`, 'data-fk': 'bub-transfer', 'data-amount': tr.text, 'data-state': received ? 'received' : 'open',
        role: 'button', 'aria-label': canTake ? `领取转账 ¥${tr.text}` : `查看转账详情 ¥${tr.text}` },
        h('div', { class: 'ph-transfer-top' }, received ? svgNode(CHECK_SVG) : svgNode(TRANSFER_SVG),
            h('div', { class: 'ph-transfer-txt' }, h('b', { class: 'ph-transfer-amt' }, `¥${tr.text}`), h('span', { class: 'ph-transfer-note' }, note),
                // 用亲属卡付的（2026-12-09，PhoneMessage.payBy）：多一小行「X的亲属卡支付」
                payBy ? h('span', { class: 'ph-transfer-note ph-transfer-kin', 'data-fk': 'bub-transfer-kin' }, (kinOwnerLabel(payBy) ? `${kinOwnerLabel(payBy)}的` : '') + '亲属卡支付') : null)),
        h('div', { class: 'ph-transfer-foot' }, '转账'));
    // 只认短按 click：触屏长按（开菜单）松手后浏览器也会补一个 click，按下超过长按时长（LONG_PRESS_MS，必须和菜单用同一个值）的忽略；右键走 contextmenu 不产生 click
    card.addEventListener('pointerdown', () => { downAt = Date.now(); });
    card.addEventListener('click', async () => {
        if (downAt && Date.now() - downAt > LONG_PRESS_MS) return;
        const i = sessionNow()?.messages.findIndex(x => x.id === msgId) ?? -1;
        if (i < 0) return;
        // 对方发的、还没领的：点一下 = 领取（原来的行为，不开详情）；别的时候点卡片 = 看详情（2026-12-12，备注长了卡片上看不全）
        if (canTake) { try { await receiveTransfer(sid, i); } catch (e) { toast(e?.message ?? String(e), 'error'); } return; }
        openTransferDetail(sessionNow().messages[i]);
    });
    return card;
}

// ───────────────────────────── 转账 / 外卖详情（2026-12-12） ─────────────────────────────
// 点卡片（不是在领取 / 确认收到的那一下）→ 页内弹框把完整内容写出来，一个「关闭」（Esc / 点外面 / 后退键也关：dialog.js 的约定，app.js 的后退键认 .bk-overlay）。
// 这是用户自己看的界面：亲属卡付的写明「由 X 的亲属卡支付」（发给模型的内容里没有这些，见 phone-transfer.js「亲属卡支付对两头都是遮住的」）。

/** 详情里的时间：「今天 14:05」「12月3日 09:30」 */
const fullTime = at => (Number.isFinite(at) ? `${dayLabel(at, new Date())} ${clockText(at)}` : '');
/** 一行「名目：内容」（内容可以很长，照原样换行显示） */
const detailRow = (k, v, fk) => (v ? h('div', { class: 'ph-detail-row', ...(fk ? { 'data-fk': fk } : {}) }, h('span', { class: 'ph-detail-k' }, k), h('span', { class: 'ph-detail-v' }, v)) : null);
/** 这条消息是谁发给谁的：[付的人, 收的人]（私聊：我 ↔ 对方的显示名；群：我 → 群名，成员 → 我） */
function partiesOf(m) {
    const s = sessionNow();
    // 匿名期间的（2026-12-17）：发的人写代号；角色转给「我」时，「我」写我当时的代号（这条消息上没有我的代号 = 对照表里现在的，都没有就照旧）
    const myCode = m.anon && m.role === 'user' ? m.anon : m.anon ? anonCodeOf(anonRound(s), ANON_ME) : '';
    const me = myCode || payerName(s);
    const other = m.anon && m.role !== 'user' ? m.anon : groupOn ? speakerName(s, m.from) : nameNow(s);
    if (m.role === 'user') return [me, groupOn ? nameNow(s) : other];
    return [other, me];
}
function openDetail(fk, title, rows) {
    askChoice({ fk, title, panelClass: 'ph-chat-dlg ph-detail-dlg', body: [h('div', { class: 'ph-detail' }, ...rows)],
        buttons: [{ text: '关闭', value: null, fk: 'chat-detail-close' }] });
}
function openTransferDetail(m) {
    const tr = parseTransfer(m?.content);
    if (!tr) return;
    const mine = m.role === 'user';
    const got = cleanReceived(m.received);
    const [from, to] = partiesOf(m);
    const kin = mine && m.payBy ? `由${kinOwnerLabel(m.payBy) ? ` ${kinOwnerLabel(m.payBy)} ` : ''}的亲属卡支付` : '';
    openDetail('chat-transfer-detail', '转账详情', [
        detailRow('金额', `¥${tr.text}`, 'detail-amount'),
        detailRow('付款', `${from} → ${to}`, 'detail-parties'),
        detailRow('备注', tr.note, 'detail-note'),
        detailRow('支付方式', kin, 'detail-kin'),
        detailRow('状态', got ? (mine ? '对方已收款' : '已收款') : (mine ? '对方还没收款' : '还没收款'), 'detail-state'),
        // 不跟随现实时间的会话（noTime）不写这两行（detailRow 拿到空串就不画）
        detailRow('转账时间', noTime ? '' : fullTime(m.at), 'detail-time'),
        got && !noTime ? detailRow('收款时间', fullTime(got), 'detail-got') : null,
    ]);
}
function openTakeoutDetail(m) {
    const tk = parseTakeout(m?.content);
    if (!tk) return;
    const mine = m.role === 'user';
    const state = takeoutState(tk, m);
    const [from, to] = partiesOf(m);
    const items = tk.items.split('、').map(s => s.trim()).filter(Boolean);
    openDetail('chat-takeout-detail', '外卖详情', [
        detailRow('店名', '狐偷吃外卖', 'detail-shop'),
        h('div', { class: 'ph-detail-row', 'data-fk': 'detail-items' }, h('span', { class: 'ph-detail-k' }, '物品'),
            h('span', { class: 'ph-detail-v' }, ...items.map(x => h('span', { class: 'ph-detail-item' }, x)))),
        detailRow('合计', tk.text ? `¥${tk.text}${tk.cod ? '（到付）' : ''}` : (tk.cod ? '到付' : ''), 'detail-amount'),
        detailRow('备注', tk.note, 'detail-note'),
        detailRow('下单', from, 'detail-from'),
        detailRow('收货人', to, 'detail-to'),
        detailRow('状态', state === 'received' ? (mine ? '对方已收到' : '已收到') : state === 'delivered' ? '已送达' : shippingText(takeoutDueAt(m.content, m.at)), 'detail-state'),
        detailRow('下单时间', noTime ? '' : fullTime(m.at), 'detail-time'),
    ]);
}

// ───────────────────────────── 外卖 ─────────────────────────────

// 外卖下单表单（askTakeout）和狐狸图（foxIcon）在 takeout-form.js；这里是下单之后的事：发、搜配图、画卡片。

/** 点「外卖」格子：弹表单 → 确认后等同于用户发了一条内容为 [外卖:物品|金额|分钟|备注|到付] 的消息（写入、触发回复、排队都走现成的路径，同 doTransfer）。输入框里的草稿不动 */
async function doTakeout() {
    const blockedNow = () => (!sid || locked || sending) ? true : false;
    if (blockedNow()) return;
    const why = phoneWriteBlocked();
    if (why) { toast(why); return; }
    if (modelBlock()) { paintCompose(); return; }
    const id = sid;
    const form = await askTakeout();
    if (!form || sid !== id || blockedNow() || phoneWriteBlocked()) return;
    sending = true;
    sendingId = id;
    try {
        const token = takeoutToken(form.items, form.amount, form.minutes, form.note, form.cod);
        let after;
        try { after = await sendUserText(id, token); }
        catch (e) { toast(e?.message ?? String(e), 'error'); return; }
        toBottom();
        // 配图（2026-12-12）：发出去这一刻就搜【这一次】，结果（搜到 = pic / 没搜到 = picNone）记在这条消息上，之后不再搜（takeoutPicOnce；卡片画出来时调它也是同一个任务，不多发搜图请求）
        const mine = [...(after?.messages ?? [])].reverse().find(x => x.role === 'user' && x.content === token);
        if (mine) takeoutPicOnce(id, mine);
        sendingId = null;
        startReply(id);
    } finally { sending = false; sendingId = null; pumpQueue(); }
}

/**
 * 外卖卡片的图：物品字符串里的东西【挨个】试（2026-12-09 起；以前只试第一样，用户的多样订单常因此没图），每样用洗干净的名字（phone-takeout.js takeoutSearchNames），走【角色搜图那条路】（web-image.js searchWebImage，必应 → 维基，用户加的图片搜索接口也算）。
 * 2026-12-05 起搜到的【图片网址】会记在这条消息的 pic 上（phone-store.js setTakeoutPic，一条消息只写一次）：以后画卡片有 pic 就直接用、不再搜；
 * pic 加载失败 = 默认图标（不重搜、不清字段）。
 * 2026-12-12 起（用户定的「就搜那一次」）：每条外卖消息一辈子只搜一次——用户的单在下单那一刻（doTakeout），角色的单 / 以前的旧消息在第一次画出来时；
 * 没搜到（含网络错误，searchWebImage 一律给 null）也记下 picNone: true，之后只显示默认图标、不再发任何搜图请求（同 [图片:…] 没搜到时 webimg 只留关键词）。
 * 只读标签页 / 停止保存 / 正在恢复（phoneWriteBlocked）、卡删了的会话（locked）= 不搜也不写（结果记不下来，搜了下次还得再搜）。
 * 同一个关键词在页面这一次打开期间只搜一次（结果记在内存里，包括「没搜到」——不同的单里同一样东西不重复搜）；缓存满了只丢最旧的。
 * 「让对方可以发网上的图片」（聊天预设 webImage）关着 = 不搜、不记（已有的 pic 照常显示；以后打开开关，没搜过的单还能搜那一次）。永远不抛错：失败 = null。
 */
const takeoutPics = new Map();   // 关键词 → Promise<{thumb, src?}|null>
const takeoutPicDone = new Map();   // 关键词 → 已经有结果了的 {thumb, src?}|null（重画时同步用，免得默认图标闪一下）
function takeoutPic(q) {
    if (!takeoutPics.has(q)) {
        while (takeoutPics.size >= 200) { const old = takeoutPics.keys().next().value; takeoutPics.delete(old); takeoutPicDone.delete(old); }   // 满了只丢最旧的
        takeoutPics.set(q, searchWebImage(q).then(hit => { const v = hit?.thumb ? hit : null; takeoutPicDone.set(q, v); return v; }, () => { takeoutPicDone.set(q, null); return null; }));
    }
    return takeoutPics.get(q);
}
const takeoutPicJobs = new Map();   // 消息 id → Promise<{thumb, src?}|null>：这次打开页面里这条消息的那一次「搜 + 记」（重画很多次，同一条只做一次）
/**
 * 一条外卖消息的「那一次」搜图：已经有 pic / picNone = 什么都不做（null）；这次页面已经在做 = 同一个任务；
 * 否则（能写、会话没锁、webImage 开着）搜一次，结果写进消息：搜到 = pic，没搜到 / 出错 = picNone（setTakeoutPic(…, null)）。写不成就算了，不重试。
 * @returns {Promise<{thumb: string, src?: string}|null>}
 */
function takeoutPicOnce(sessionId, m) {
    const tk = parseTakeout(m?.content);
    if (!sessionId || !tk || m.pic || m.picNone) return Promise.resolve(null);
    if (takeoutPicJobs.has(m.id)) return takeoutPicJobs.get(m.id);
    if (phoneWriteBlocked() || (sid === sessionId && locked) || !ruleOn(phoneMem.record, 'webImage')) return Promise.resolve(null);
    const job = takeoutPicFor(tk.items).then(hit => {
        const url = hit ? cleanStickerUrl(hit.thumb) : undefined;
        setTakeoutPic(sessionId, m.id, url ?? null);   // 地址不合格（存不下）也当没搜到记下：一样「就那一次」
        return url ? hit : null;
    });
    takeoutPicJobs.set(m.id, job);
    return job;
}
/** 物品挨个试（takeoutSearchNames 的顺序，前面「没搜到」的不再搜：takeoutPic 按关键词记着），第一张搜到的；都没有 = null。不抛错 */
async function takeoutPicFor(items) {
    for (const q of takeoutSearchNames(items)) {
        const hit = await takeoutPic(q);
        if (hit) return hit;
    }
    return null;
}
function takeoutImg(hit) {
    const img = h('img', { class: 'ph-takeout-img', alt: '', draggable: false, 'data-fk': 'bub-takeout-img' });
    img.referrerPolicy = 'no-referrer';
    if (hit.src !== 'custom') img.crossOrigin = 'anonymous';   // 理由同 webImageContent：用户自己加的接口的图不加
    img.loading = 'lazy';
    img.addEventListener('error', () => img.replaceWith(foxIcon()), { once: true });   // 加载失败（失效 / 断网）= 回到默认图（狐狸图，它也失败再退 SVG）
    img.src = hit.thumb;
    return img;
}

/** 配送中那句：「配送中，预计 HH:MM 送达」；不跟随现实时间的会话（noTime，2026-12-15）只写「配送中」（几点送达是现实的钟点）。送达本身照旧按真实时间算 */
const shippingText = dueAt => (noTime ? '配送中' : `配送中，预计 ${clockText(dueAt)} 送达`);

/** 外卖卡片现在的状态：'shipping'（配送中）/ 'delivered'（已送达，没确认）/ 'received'（已确认）；送达时刻 = 气泡时间 + 分钟，现算 */
function takeoutState(tk, m, now = Date.now()) {
    if (cleanReceived(m.received)) return 'received';
    return now >= (takeoutDueAt(m.content, m.at) ?? Infinity) ? 'delivered' : 'shipping';
}

/**
 * 外卖卡片：左边一张图（搜到的 / 默认「狐偷吃外卖」图标），右边物品、金额、备注；页脚一行状态（时间药丸由 CSS 落在页脚右侧）。
 *   配送中：「配送中，预计 HH:MM 送达」，点了没反应；到点后——对方发的：「已送达，点击确认收到」，点一下 = 确认（receiveTakeout，不发请求）、之后「已收到」；
 *   我发的：「已送达」，对方确认后「对方已收到」。到点自动变样见 scheduleTakeoutTick。
 */
function takeoutCard(tk, m) {
    const mine = m.role === 'user';
    const state = takeoutState(tk, m);
    const canTake = !mine && state === 'delivered' && !locked;
    const dueAt = takeoutDueAt(m.content, m.at);
    const status = state === 'received' ? (mine ? '对方已收到' : '已收到')
        : state === 'delivered' ? (mine ? '已送达' : '已送达，点击确认收到')
            : shippingText(dueAt);
    const pic = h('div', { class: 'ph-takeout-pic' }, foxIcon());
    if (m.pic) {
        // 以前搜到过：直接用存下来的网址，不再搜。不知道它当时来自哪个来源，所以不加 crossorigin（<img> 只是显示，照样不带 referrer）
        pic.replaceChildren(takeoutImg({ thumb: m.pic, src: 'custom' }));
    } else if (!m.picNone && ruleOn(phoneMem.record, 'webImage')) {   // 搜过了没有（picNone）= 默认图标、不再搜；「让对方可以发网上的图片」关着也不搜
        // 先同步看一遍关键词缓存（这次页面里别的单刚搜到过同一样东西）：有就马上画，免得默认图标闪一下；不发请求
        for (const q of takeoutSearchNames(tk.items)) {
            const done = takeoutPicDone.get(q);
            if (done) { pic.replaceChildren(takeoutImg(done)); break; }
            if (done === undefined) break;
        }
        // 这条消息的「那一次」（2026-12-12）：没做过就做（搜 + 记 pic / picNone），做过 / 正在做就等同一个结果；只读 / 锁着 = 不搜
        // 截图展示页画的（shotStatic）不做：那一页不发任何请求、不写存储（聊天室里画过一遍，这一次早就开始了，缓存有就用缓存）
        if (!shotStatic) takeoutPicOnce(sid, m).then(hit => { if (hit && pic.isConnected) pic.replaceChildren(takeoutImg(hit)); });
    }
    let downAt = 0;
    const card = h('div', { class: `ph-takeout${state === 'received' ? ' received' : ''}${canTake ? ' takeable' : ''}`, 'data-fk': 'bub-takeout', 'data-state': state, 'data-items': tk.items, ...(tk.text ? { 'data-amount': tk.text } : {}),
        role: 'button', 'aria-label': canTake ? `确认收到外卖：${tk.items}` : `查看外卖详情：${tk.items}` },
        h('div', { class: 'ph-takeout-top' }, pic,
            h('div', { class: 'ph-takeout-txt' },
                h('b', { class: 'ph-takeout-items', 'data-fk': 'bub-takeout-items' }, tk.items),
                (tk.text || tk.cod) ? h('span', { class: 'ph-takeout-amt' }, tk.text ? `¥${tk.text}` : null, tk.cod ? h('em', { class: 'ph-takeout-cod', 'data-fk': 'bub-takeout-cod' }, '到付') : null) : null,
                tk.note ? h('span', { class: 'ph-takeout-note' }, tk.note) : null)),
        h('div', { class: 'ph-takeout-foot', 'data-fk': 'bub-takeout-status' }, status));
    // 只认短按 click（同转账卡片）。能确认收到时点一下 = 确认（原来的行为）；别的时候点卡片 = 看详情（2026-12-12）
    card.addEventListener('pointerdown', () => { downAt = Date.now(); });
    card.addEventListener('click', async () => {
        if (downAt && Date.now() - downAt > LONG_PRESS_MS) return;
        const i = sessionNow()?.messages.findIndex(x => x.id === m.id) ?? -1;
        if (i < 0) return;
        if (canTake) { try { await receiveTakeout(sid, i); } catch (e) { toast(e?.message ?? String(e), 'error'); } return; }
        openTakeoutDetail(sessionNow().messages[i]);
    });
    return card;
}

/**
 * 会话里还有没到点的外卖：定一个定时器，到点（再多等半秒）重画一次，卡片才会自己从「配送中」变成「已送达」。
 * 只排【最近的一单】（到了重画时会再排下一单）；每次重画都先清掉旧的；离开会话（roomLeft）清掉；没有这样的外卖 = 不排。
 * 不是轮询：不开 setInterval，不碰存储、不发请求，重画只是照存储里的样子再画一遍。
 */
function scheduleTakeoutTick(s) {
    clearTimeout(takeoutTimer); takeoutTimer = 0;
    if (!s || !sid) return;
    const now = Date.now();
    let next = Infinity;
    for (const m of s.messages) {
        if (cleanReceived(m.received)) continue;
        const d = takeoutDueAt(m.content, m.at);
        if (d != null && d > now && d < next) next = d;
    }
    if (next === Infinity) return;
    const id = sid;
    takeoutTimer = setTimeout(() => { takeoutTimer = 0; if (sid === id) render(); }, Math.min(next - now + 500, 2 ** 30));
}

// ───────────────────────────── 表情面板 ─────────────────────────────

function toggleStickers() {
    // 面板原地切成表情页（「+」仍是 ×，点它整块关掉）
    stickerOpen = true;
    el.more.hidden = true;
    el.smile.setAttribute('aria-expanded', 'true');
    el.stickers.hidden = false;
    renderStickers(); toBottom();
}

function renderStickers() {
    const list = phoneMem.record?.stickers ?? [];
    if (!list.length) {
        el.stickers.replaceChildren(h('p', { class: 'ph-chat-hint', 'data-fk': 'chat-stickers-empty' }, '表情库还是空的：在「Me」→「表情包」里上传图片，就能在这里点着用了。'));
        return;
    }
    // 文件夹页签：文件夹列表由表情现算（和表情包库同一套：没有 folder = 未分组）；一个文件夹都没有时不出页签条
    const folders = [...new Set(list.map(st => st.folder || ''))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh'));
    let shown = list, tabs = null;
    if (folders.length) {
        const keys = list.some(st => !st.folder) ? ['', ...folders] : folders;
        if (!keys.includes(stickerFolder)) stickerFolder = keys[0];   // 当前文件夹没了 → 回到第一个
        shown = list.filter(st => (st.folder || '') === stickerFolder);
        tabs = h('div', { class: 'ph-chat-st-tabs', 'data-fk': 'chat-stk-tabs' }, keys.map(k => h('button', {
            type: 'button', class: `ph-chat-st-tab${k === stickerFolder ? ' on' : ''}`, 'data-fk': 'chat-stk-tab', 'data-folder': k, 'aria-pressed': String(k === stickerFolder),
            onclick: () => { stickerFolder = k; renderStickers(); },
        }, k || NO_FOLDER_LABEL)));
    }
    const grid = h('div', { class: 'ph-chat-st-grid' }, shown.map(st => {
        // 表情面板的格子图是固定 46px（phone.css .ph-chat-st img）：懒加载不改布局，面板收着 / 滚不到的不解码
        const img = h('img', { alt: '', draggable: false, loading: 'lazy', decoding: 'async' });
        fillImage(img, st, st.name);
        return h('button', { type: 'button', class: 'ph-chat-st', 'data-fk': `chat-st:${st.name}`, title: st.name, 'aria-label': `表情：${st.name}`, onclick: () => insertSticker(st.name) },
            img, h('span', null, st.name));
    }));
    el.stickers.replaceChildren(...(tabs ? [tabs] : []), grid);
}

/** 往输入框里插入单独一行「[表情:名字]」（不直接发：和文字一起按行发） */
function insertSticker(name) {
    const ta = el.ta;
    const v = ta.value;
    const a = ta.selectionStart ?? v.length, b = ta.selectionEnd ?? v.length;
    const before = v.slice(0, a), after = v.slice(b);
    const pre = before && !before.endsWith('\n') ? '\n' : '';
    const post = after.startsWith('\n') ? '' : '\n';   // 表情后面总是换行：接着打字就是新的一行，不会把表情行变成普通文字
    ta.value = before + pre + stickerToken(name) + post + after;
    const caret = (before + pre + stickerToken(name) + post).length;
    ta.setSelectionRange(caret, caret);
    if (sid) drafts.set(sid, ta.value);
    fitInput();
    if (!isNarrow()) ta.focus({ preventScroll: true });
}

// ───────────────────────────── 菜单 ─────────────────────────────

/** 按消息 id 找它现在的下标（打开菜单到点下去之间，生成可能已经把东西接上 / 换掉了） */
function indexOf(mid) {
    const s = sessionNow();
    return s ? s.messages.findIndex(m => m.id === mid) : -1;
}

// ───────────────────────────── 聊天背景（2026-12-15，types.js「补记：按会话的聊天背景」） ─────────────────────────────
// 取图顺序：这个会话自己的 chatBg → Me →「聊天设置」里的默认图（--ph-wall-chat，wallpaper.js 维护）→ 主题自带的背景。
// 做法：会话自己的图只设在聊天室根节点 el.pane 上（--ph-room-bg + data-room-bg），CSS 写成 var(--ph-room-bg, var(--ph-wall-chat, none))，
//   所以不去碰 #phone 上全局的 --ph-wall-chat（Me 里的预览和别的会话在用它）；离开 / 换会话时这里重新按新会话的设，截图展示页在 el.pane 里自然跟着。
// 取图（roomBgUrl，带 blob 地址缓存）和「聊天背景」小面板（openBgPanel）在 room-bg.js；这里只有「挂到根节点上」，因为要用 el.pane。

/** 把背景挂到聊天室根节点上（url = '' 去掉） */
function applyRoomBg(url) {
    if (url) { el.pane.style.setProperty('--ph-room-bg', `url("${url}")`); el.pane.setAttribute('data-room-bg', '1'); }
    else { el.pane.style.removeProperty('--ph-room-bg'); el.pane.removeAttribute('data-room-bg'); }
}

// ───────────────────────────── 引用消息（2026-12-15，phone-quote.js） ─────────────────────────────
// 用户引用：触屏把气泡往左滑过阈值松手、或长按 / 右键菜单里的「引用」，都走 startQuote：记在内存里的 quoteDraft，输入框上方出引用条（quote-bar），输入框拿焦点。
//   发送（sendAndReply）时挂在这次的文字气泡上；换会话 / 离开会话清掉。角色那边的引用在 phone-reply.js / phone-gen.js。
// 显示：气泡里的 .ph-quote 和引用条里的名字都按【现在】的名字现算（存的只有 role / from 和当时的文字快照）；点气泡里的引用块 = 滚到原消息闪一下（找不到就什么都不做）。

/** 引用里那个人的名字：我 = 手机个人资料里的网名（没有就「我」）；对方 = 私聊的备注 / 卡名，群里按成员的卡名（卡删了 = 已删除的角色） */
function quoteName(q, s) {
    if (q.anon) return q.anon;   // 引用的是匿名期间发的（2026-12-17）：快照里的代号
    if (q.role === 'user') return phoneMem.record?.profile?.name || '我';
    return groupOn ? speakerName(s, q.from) : nameNow(s);
}

/** 气泡里正文上方的引用块 */
function quoteBlock(q, s) {
    return h('div', { class: 'ph-quote', 'data-fk': 'bub-quote', 'data-qid': q.id, role: 'button', tabindex: 0, title: '点一下回到原消息',
        onclick: e => { e.stopPropagation(); jumpToQuoted(q.id); },
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); jumpToQuoted(q.id); } } },
        h('span', { class: 'ph-quote-name' }, quoteName(q, s)), h('span', { class: 'ph-quote-text' }, q.text));
}

/** 点引用块：原消息还在 = 滚到中间闪一下（和从收藏页跳进来同一个动作 flashBubble）；不在了 = 什么都不做 */
async function jumpToQuoted(mid) {
    if (await ensureDrawn(mid)) flashBubble(indexOf(mid));   // 太旧没画出来的先补画（ensureDrawn）
}

/** 输入框上方的引用条：一行名字、一行截断的原文、右边一个关闭。没有引用 / 不是这个会话 / 发不了消息 = 藏起来 */
function paintQuote() {
    if (!el.quote) return;
    const q = quoteDraft && quoteDraft.sid === sid && !locked ? quoteDraft.q : null;
    el.quote.hidden = !q;
    if (!q) { el.quote.replaceChildren(); return; }
    el.quote.replaceChildren(
        h('div', { class: 'ph-chat-quotebody' }, h('span', { class: 'ph-quote-name', 'data-fk': 'quote-name' }, quoteName(q, sessionNow())), h('span', { class: 'ph-quote-text ph-quote-line', 'data-fk': 'quote-text' }, q.text)),
        h('button', { type: 'button', class: 'ph-chat-icobtn', 'data-fk': 'quote-cancel', 'aria-label': '不引用了', title: '不引用了', onclick: () => { quoteDraft = null; paintQuote(); } }, '×'));
}

/**
 * 输入框上方「附带前文（N 字）」那一条（2026-12-20，Reading 分享带的前文，ctxDraft）：一行字 + 右边一个 ×（去掉前文，正文那段字不动）。
 * 没有前文 / 不是这个会话 / 发不了消息 = 藏起来。样子和引用条一样（.ph-chat-quotebar），不另画
 */
function paintCtx() {
    if (!el.ctx) return;
    const c = ctxDraft && ctxDraft.sid === sid && !locked ? ctxDraft.c : null;
    el.ctx.hidden = !c;
    if (!c) { el.ctx.replaceChildren(); return; }
    el.ctx.replaceChildren(
        h('div', { class: 'ph-chat-quotebody' }, h('span', { class: 'ph-quote-name', 'data-fk': 'ctx-text' }, `附带前文（${Array.from(c.before).length} 字）`),
            h('span', { class: 'ph-quote-text ph-quote-line' }, `《${c.title}》里这段话之前的内容，只给 TA 看`)),
        h('button', { type: 'button', class: 'ph-chat-icobtn', 'data-fk': 'ctx-drop', 'aria-label': '不带前文', title: '不带前文', onclick: () => { ctxDraft = null; paintCtx(); } }, '×'));
}

/** 选中一条消息引用：记下来、画引用条、输入框拿焦点。系统行 / 发不了消息的不引用 */
function startQuote(mid) {
    if (!sid || locked || phoneWriteBlocked()) return;
    const i = indexOf(mid);
    const q = i >= 0 ? quoteOf(sessionNow().messages[i]) : null;
    if (!q) return;
    quoteDraft = { sid, q };
    paintQuote();
    if (!el.ta.disabled) el.ta.focus({ preventScroll: true });
}

/**
 * 触屏左滑引用：把气泡往左拖，拖过 QUOTE_SWIPE_PX 松手 = 引用它，气泡跟手移动、松手弹回。
 * 判定同 card-swipe.js：动了 8px 才判断方向，横向（向左）≥ 纵向的 2 倍才算滑动并捕获手指；否则让给浏览器纵向滚动（CSS .ph-bub 是 touch-action: pan-y，不挡滚动）。
 * 只认触屏（鼠标 / 笔走菜单）；和长按菜单不打架：onLongPress 在手指动超过 10px 时自己取消计时；松手那一下的 click（点图片看大图、点转账卡）在捕获阶段吞掉。
 */
const QUOTE_SWIPE_START = 8, QUOTE_SWIPE_RATIO = 2, QUOTE_SWIPE_PX = 56, QUOTE_SWIPE_MAX = 84;
function attachQuoteSwipe(bub, mid) {
    let g = null;   // {id, x0, y0, mode: ''|'swipe'|'scroll', x}
    let eatUntil = 0;
    bub.addEventListener('pointerdown', e => {
        if (e.pointerType !== 'touch' || !e.isPrimary) return;
        g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, mode: '', x: 0 };
    });
    bub.addEventListener('pointermove', e => {
        if (!g || e.pointerId !== g.id) return;
        const dx = e.clientX - g.x0, dy = e.clientY - g.y0;
        if (!g.mode) {
            if (Math.abs(dx) < QUOTE_SWIPE_START && Math.abs(dy) < QUOTE_SWIPE_START) return;
            // 向左 = 引用；向右 = 收藏 / 取消收藏（菜单里那一项置灰——只读 / 被占用——时右滑不跟手也不触发）
            if (Math.abs(dx) >= QUOTE_SWIPE_RATIO * Math.abs(dy) && (dx < 0 || (dx > 0 && !phoneWriteBlocked()))) { g.mode = 'swipe'; bub.classList.add('ph-bub-pulling'); try { bub.setPointerCapture(e.pointerId); } catch { /* 捕获不了也能滑 */ } }
            else { g.mode = 'scroll'; return; }
        }
        if (g.mode !== 'swipe') return;
        // 方向在起手那一刻定死（g.dir），之后反向拖只回到 0、不会跨到另一边
        if (!g.dir) g.dir = dx < 0 ? -1 : 1;
        g.x = g.dir < 0 ? Math.max(-QUOTE_SWIPE_MAX, Math.min(0, dx)) : Math.min(QUOTE_SWIPE_MAX, Math.max(0, dx));
        bub.style.transform = g.x ? `translateX(${g.x}px)` : '';
        bub.classList.toggle('ph-bub-armed', Math.abs(g.x) >= QUOTE_SWIPE_PX);
    });
    const finish = e => {
        if (!g || e.pointerId !== g.id) return;
        const was = g; g = null;
        if (was.mode !== 'swipe') return;
        eatUntil = performance.now() + 400;
        bub.classList.remove('ph-bub-pulling', 'ph-bub-armed');
        bub.classList.add('ph-bub-release');   // 弹回去带一点动画
        bub.style.transform = '';
        setTimeout(() => bub.classList.remove('ph-bub-release'), 220);
        if (e.type !== 'pointerup' || Math.abs(was.x) < QUOTE_SWIPE_PX) return;
        if (was.dir < 0) startQuote(mid);
        else if (!phoneWriteBlocked()) toggleFav(mid);
    };
    bub.addEventListener('pointerup', finish);
    bub.addEventListener('pointercancel', finish);
    bub.addEventListener('click', e => { if (performance.now() < eatUntil) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
}

/** 收藏 / 取消收藏这一条：菜单里的「收藏」和触屏右滑共用这一个入口（行为、提示都一样） */
function toggleFav(mid) {
    const id = sid, j = indexOf(mid);
    if (j < 0) { toast('这条消息已经不在了'); return; }
    run(async () => { const r = await toggleBubbleFavorite(id, j); toast(r.on ? '已收藏（在「Me」→「收藏」里看）' : '已取消收藏'); });
}

// ───────────────────────────── 多选、转发、截图（2026-12-15，phone-forward.js；docs/NOTES.md「手机：多选、转发、截图」） ─────────────────────────────
// 进多选：长按 / 右键菜单里的「多选」（msg-multi），长按的那条先勾上。多选只在内存里（select），不落盘。
//   这期间点气泡任何地方 = 勾 / 取消（blockWhileSelecting 在 .ph-chat-msgs 上用【捕获阶段】先接住指针 / 点击事件并拦下，
//   所以气泡自己的长按菜单、左右滑、双击拍一拍、点图看大图、点卡片看详情、点引用块跳转一个都收不到——不用去每个处理函数里加「多选中就算了」）；
//   输入区整块换成底栏「转发 / 截图 / 取消」，标题换成「已选 N 条」。日期条、通知条没有勾选框、点了也不算。不设条数上限（用户定的）。
// 退出：取消、后退键（chat-app.js chatLayers 里 roomLayers 给的一层，后退 = exitSelect，不 pushState）、离开会话（roomLeft）、转发 / 截图完了。
// 转发：选一个别的会话 → 那里写【一条】用户消息（content 空串 + forward 快照，phone-store.js sendForward）→ 和平时发消息完全一样地 startReply（忙就排队、
//   不是自动请求、不算每日次数；目标会话没开着时回复到了算未读、弹顶部通知）。只读 / 停止保存 / 正在恢复：toast 原因，不写不发。
// 截图（用户定的「只拼装展示」，不生成图片）：盖一层干净的展示页，只有选中的气泡（同一个 bubbleRow 画，样子一模一样）+ 聊天室原来的背景；
//   不发请求、不写存储；底部「截屏后点一下退出」1.5 秒后自己消失；点任意处 / 后退键退出（连多选一起退）。

/**
 * 在一块区域上【捕获阶段】拦下指针、触摸、点击、双击、右键事件：active() 为真时这些事件到不了里面的元素（它们自己的处理函数都不会跑），
 * 点击交给 onTap(e)。不 preventDefault 指针 / 触摸事件，所以手指上下拖照样滚动；右键 preventDefault（不出浏览器自己的菜单）。
 */
function blockWhileSelecting(box, onTap, active = () => !!select && !shotOpen) {
    for (const t of ['pointerdown', 'pointerup', 'pointercancel', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'dblclick', 'contextmenu']) {
        box.addEventListener(t, e => {
            if (!active()) return;
            e.stopPropagation();
            if (t === 'contextmenu' || t === 'dblclick') e.preventDefault();
        }, true);
    }
    box.addEventListener('click', e => {
        if (!active()) return;
        e.stopPropagation(); e.preventDefault();
        onTap(e);
    }, true);
    // 键盘：气泡能拿焦点（tabindex 0），回车 / 空格 = 点一下
    box.addEventListener('keydown', e => {
        if (!active() || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.stopPropagation(); e.preventDefault();
        onTap(e);
    }, true);
}

/** 多选里点了消息区的某处：点在一条气泡行上 = 切换它的勾选；点在日期条 / 通知条 / 空白 = 什么都不做 */
function toggleRowAt(e) {
    const row = e.target?.closest?.('.ph-bub-row[data-i]');
    const mid = row && el.msgs.contains(row) ? row.querySelector(':scope > .ph-bub')?.dataset.id : null;
    if (!mid || !select) return;
    if (select.ids.has(mid)) select.ids.delete(mid); else select.ids.add(mid);
    const box = row.querySelector(':scope > .ph-sel-check');
    if (box) box.checked = select.ids.has(mid);   // 只改这一个勾选框，不整页重画
    paintSelbar();
}

/** 进多选（菜单「多选」）：mid 那条先勾上 */
function enterSelect(mid) {
    if (!sid || indexOf(mid) < 0) return;
    closeMore();
    closeViewer();
    select = { sid, ids: new Set([mid]) };
    render();
    ctx.setRoomHeader(header(sessionNow()));   // 标题换成「已选 1 条」；paintChrome 里会调 phoneNavChanged（多了一层）
}

/** 退出多选（取消、后退、转发 / 截图完了）。不在多选 = 什么都不做 */
function exitSelect() {
    if (!select) return;
    if (shotOpen) closeShot({ andSelect: false, quiet: true });
    select = null;
    if (sid) { render(); ctx.setRoomHeader(header(sessionNow())); }
    phoneNavChanged();
}

/** 后退键：会话那层上面的几层（chat-app.js chatLayers 接在 'room:<id>' 后面）。从下到上：多选、截图展示页 */
export function roomLayers() {
    const out = [];
    if (select && select.sid === sid) out.push({ id: 'select', close: () => exitSelect() });
    if (shotOpen) out.push({ id: 'shot', close: () => closeShot() });
    return out;
}

/** 底栏和标题跟着勾选数变：一个都没勾时「转发」「截图」灰掉。不在多选 = 输入区回来、底栏藏起来 */
function paintSelbar() {
    if (!el.selbar) return;
    const on = !!select && select.sid === sid;
    el.compose.hidden = on;
    el.selbar.hidden = !on;
    el.msgs.classList.toggle('ph-selecting', on);
    if (!on) return;
    const none = !select.ids.size;
    for (const fk of ['sel-forward', 'sel-shot']) el.selbar.querySelector(`[data-fk="${fk}"]`).disabled = none;
    if (lastHeadName !== `已选 ${select.ids.size} 条`) ctx.setRoomHeader(header(sessionNow()));
}

/** 转发里一条消息的说话人名字（照引用 / 转账详情取名的办法）：我 = 这个会话里的「我的姓名」→ 手机网名 →「我」；对方 = 私聊的备注 / 卡名，群里是那个成员的卡名 */
function forwardName(m, s) {
    if (m.anon) return m.anon;   // 匿名期间发的（2026-12-17）：转发出去的快照里也是代号
    if (m.role === 'user') return payerName(s);
    return groupOn ? speakerName(s, m.from) : nameNow(s);
}

/**
 * 能转发到的会话：除了当前这个之外的所有私聊和群（按会话列表的顺序），角色卡已经删了（只能看、不能发）的不列。
 * 名字、头像和会话列表里一样（chat-ui.js chatName / chatAvatarUrl）。
 * @returns {Promise<{id: string, name: string, avatar: string}[]>}
 */
async function forwardTargets(curId) {
    const cards = await cardInfo().catch(() => cardInfoCached());
    const out = [];
    for (const [id, e] of sortIndex(phoneMem.index)) {
        if (id === curId || isAlterChat(e)) continue;   // Alter 不当转发对象
        const s = await getSession(id).catch(() => null);
        if (!s || await sessionLocked(s).catch(() => 'x')) continue;
        out.push({ id, name: chatName(e, cards), avatar: await chatAvatarUrl(e, cards).catch(() => '') });
    }
    return out;
}

/** 选人的页内弹框（和「添加朋友」同一套 .ph-chat-picks / .ph-chat-pick 列表）：点一个就是它，不再二次确认；取消 / 点外面 / 后退 = null */
function askForwardTarget(targets) {
    const { overlay, panel, close, result } = openDialog('chat-forward-dialog', '转发给…');
    const cancel = h('button', { type: 'button', 'data-fk': 'fwd-cancel', onclick: () => close(null) }, '取消');
    const rows = targets.map(t => h('button', { type: 'button', class: 'ph-chat-pick', 'data-fk': `fwd-target:${t.id}`, onclick: () => close(t.id) },
        avatarEl(t.avatar, t.name), h('span', null, t.name)));
    panel.append(h('div', { class: 'bk-body imp-body ph-chat-add' }, h('div', { class: 'ph-chat-picks', 'data-fk': 'fwd-targets', 'aria-label': '转发给谁' }, rows)),
        h('div', { class: 'bk-foot' }, cancel));
    document.body.append(overlay);
    (rows[0] ?? cancel).focus();
    return result;
}

let forwarding = false;
/** 点「转发」 */
async function doForward() {
    if (!select || select.sid !== sid || !select.ids.size || forwarding || sending) return;
    const why = phoneWriteBlocked();   // 只读标签页 / 停止保存 / 正在恢复：说清原因，什么都不写、不发
    if (why) { toast(why); return; }
    if (modelBlock()) { toast('手机用的模型还没配好，转发过去 TA 也回不了。先在 Me 里给手机选个模型吧。'); return; }
    const s = sessionNow();
    if (!s) return;
    const fwd = buildForward(s.messages, select.ids, { from: nameNow(s), nameOf: m => forwardName(m, s), stickerName: m => stickerFor(m)?.name ?? null });
    if (!fwd) { toast('选中的消息已经不在了'); return; }
    forwarding = true;
    try {
        const targets = await forwardTargets(sid);
        if (!targets.length) { toast('没有别的会话可以转发：先加个好友或者建个群吧'); return; }
        const to = await askForwardTarget(targets);
        if (!to) return;
        const why2 = phoneWriteBlocked();
        if (why2) { toast(why2); return; }
        sending = true;
        sendingId = to;   // 写进去之前，排着的那个会话的回复先别发（同 doSend）
        try {
            try { await sendForward(to, fwd); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
            sendingId = null;
            startReply(to);   // 和平时发消息一样：手机空着就发、忙就排队；不是自动请求
        } finally { sending = false; sendingId = null; pumpQueue(); }
        exitSelect();
        toast('已转发');
    } finally { forwarding = false; }
}

/** 目标会话里的「聊天记录」卡片：标题「<来源> 的聊天记录」、前 3 行预览、页脚「聊天记录」；点一下看全部（只认短按，同转账卡片） */
function forwardCard(m) {
    const fw = m.forward;
    let downAt = 0;
    const card = h('div', { class: 'ph-fwd', 'data-fk': 'msg-fwd', role: 'button', 'aria-label': `${forwardTitle(fw)}，点开看全部` },
        h('div', { class: 'ph-fwd-top' },
            h('b', { class: 'ph-fwd-title', 'data-fk': 'fwd-title' }, forwardTitle(fw)),
            h('div', { class: 'ph-fwd-lines' }, ...forwardPreviewLines(fw, 3).map(t => h('span', { class: 'ph-fwd-line', 'data-fk': 'fwd-line' }, t)))),
        h('div', { class: 'ph-fwd-foot' }, '聊天记录'));
    card.addEventListener('pointerdown', () => { downAt = Date.now(); });
    card.addEventListener('click', () => { if (downAt && Date.now() - downAt > LONG_PRESS_MS) return; openForwardDetail(fw); });
    return card;
}

/** 点卡片：页内弹框列出全部条目（可滚动，一个「关闭」，后退键 / Esc / 点外面也关）。全部当纯文字画（h() 放的是文本节点） */
function openForwardDetail(fw) {
    const f = normalizeForward(fw);
    if (!f) return;
    askChoice({ fk: 'chat-forward-detail', title: forwardTitle(f), panelClass: 'ph-chat-dlg ph-detail-dlg ph-fwd-dlg',
        body: [h('div', { class: 'ph-fwd-list', 'data-fk': 'fwd-list' }, ...f.items.map(it =>
            h('div', { class: `ph-fwd-item ${it.role}`, 'data-fk': 'fwd-item' }, h('span', { class: 'ph-fwd-name' }, it.name), h('span', { class: 'ph-fwd-text' }, it.text))))],
        buttons: [{ text: '关闭', value: null, fk: 'chat-detail-close' }] });
}

/** 点「截图」：盖上展示页（只有勾着的那几条，按时间先后），藏掉标题栏；提示 1.5 秒后自己消失 */
function openShot() {
    if (!select || select.sid !== sid || !select.ids.size || shotOpen) return;
    const s = sessionNow();
    if (!s) return;
    const picked = s.messages.filter(m => select.ids.has(m.id) && m.role !== 'system');
    if (!picked.length) return;
    const at = new Map(s.messages.map((m, i) => [m.id, i]));   // 消息 id → 在会话里的下标（气泡的 data-i 照旧用会话里的下标），一次建好、不逐条 indexOf
    const mine = () => avatarEl(myAvNow, '我', { me: true });
    let rows;
    shotStatic = true;
    try { rows = picked.map((m, j) => bubbleRow(m, at.get(m.id), s, mine, groupPos(picked, j, false))); }
    finally { shotStatic = false; }
    const list = h('div', { class: 'ph-chat-msgs ph-shot-msgs', 'data-fk': 'shot-msgs' }, ...rows);
    const tip = h('div', { class: 'ph-shot-tip', 'data-fk': 'shot-tip', role: 'status' }, '截屏后点一下退出');
    el.shot.replaceChildren(list, tip);
    el.shot.hidden = false;
    shotOpen = true;
    el.pane.classList.add('ph-shooting');
    el.pane.closest('.ph-chat-app')?.setAttribute('data-shot', '1');   // 标题栏藏起来（phone.css「多选、转发、截图」）
    markStacks(list);
    clearTimeout(shotTipTimer);
    shotTipTimer = setTimeout(() => { tip.hidden = true; }, 1500);   // 自己消失，免得被截进去
    el.shot.focus({ preventScroll: true });
    phoneNavChanged();
}

/** 关掉展示页。andSelect：连多选一起退出（点一下 / 后退键退出时）；quiet：不通知层变化（离开会话时由别处统一重算） */
function closeShot({ andSelect = true, quiet = false } = {}) {
    if (!shotOpen) return;
    shotOpen = false;
    clearTimeout(shotTipTimer); shotTipTimer = 0;
    el.shot.hidden = true;
    el.shot.replaceChildren();
    el.pane.classList.remove('ph-shooting');
    el.pane.closest('.ph-chat-app')?.removeAttribute('data-shot');
    if (andSelect) exitSelect();
    else if (!quiet) phoneNavChanged();
}

function bubbleMenu(mid, at) {
    const s = sessionNow();
    const i = indexOf(mid);
    if (!s || i < 0) return;
    const m = s.messages[i];
    const id = sid;
    const blocked = phoneWriteBlocked();
    const fav = favoriteAt(s, i);
    const gone = () => { const j = indexOf(mid); if (j < 0 || sid !== id) toast('这条消息已经不在了'); return j; };
    // 图片气泡：没有「复制」「编辑」（原文只是「[图片]」这个占位）；删除时图片跟着删（数据层）
    const photo = !!m.image;
    const fwd = !!m.forward;   // 转发的聊天记录（2026-12-15）：没有「编辑」（定格的快照）；「复制」复制全部条目的纯文字
    const noText = photo || !!m.webimg || fwd || !!m.guess;   // 猜猜看的卡片（2026-12-17）同样没有复制 / 编辑   // 搜来的图（webimg）同样没有复制 / 编辑：原文只是「[图片:关键词]」
    popupMenu(at, [
        // 引用（2026-12-15，phone-quote.js）：和触屏左滑同一个入口 startQuote；系统行（群通知、扣款、拍一拍）本来就没有菜单。卡删了 / 只读时不能发消息，置灰
        { label: '引用', fk: 'msg-quote', disabled: !!(blocked || locked), why: blocked || (locked ? '角色卡已删除，不能发消息' : ''), onclick: () => { if (gone() >= 0) startQuote(mid); } },
        // 多选（2026-12-15）：进多选、这一条先勾上。只读 / 卡删了也能多选（能截图；转发到时候再拦）
        { label: '多选', fk: 'msg-multi', onclick: () => { if (gone() >= 0) enterSelect(mid); } },
        fwd ? { label: '复制', fk: 'bub-copy', onclick: async () => toast((await copyText(forwardCopyText(m.forward))) ? '已复制' : '复制失败', '') } : null,
        noText ? null : { label: '复制', fk: 'bub-copy', onclick: async () => toast((await copyText(m.content)) ? '已复制' : '复制失败', '') },
        noText ? null : { label: '编辑', fk: 'bub-edit', disabled: !!(blocked || locked), why: blocked || (locked ? '角色卡已删除，不能编辑' : ''),
            onclick: async () => {
                const text = await askText({ title: '编辑这条消息', value: m.content, rows: 4 });
                if (text == null || text === m.content) return;
                if (!text.trim()) { toast('内容不能是空的（要去掉这条请用「删除」）'); return; }
                const j = gone(); if (j < 0) return;
                run(() => editBubble(id, j, text));
            } },
        { label: fav ? '取消收藏' : '收藏', fk: 'bub-fav', disabled: !!blocked, why: blocked,
            onclick: () => toggleFav(mid) },
        fav ? { label: fav.note ? '改备注' : '备注', fk: 'bub-note', disabled: !!blocked, why: blocked,
            onclick: async () => {
                const text = await askText({ title: '收藏的备注', value: fav.note ?? '', hint: '只给自己看，不发给 TA。', rows: 3 });
                if (text == null) return;
                run(() => editPhoneFavorites([{ sessionId: id, notes: { [fav.id]: text.trim() } }]));
            } } : null,
        { label: '删除', fk: 'bub-del', danger: true, disabled: !!blocked, why: blocked,
            onclick: async () => {
                if (!await askConfirm({ title: photo ? '删除这张图片？' : '是否删除这条消息？', text: [photo ? '图片会从这台设备上删掉。' : '', fav ? '它上面的收藏也会一起没了。' : ''].join(''), ok: '删除' })) return;
                const j = gone(); if (j >= 0) run(() => deleteBubble(id, j));
            } },
        { label: '从这条往后全删', fk: 'bub-trunc', danger: true, disabled: !!blocked, why: blocked,
            onclick: async () => {
                const n = (sessionNow()?.messages.length ?? 0) - i;
                if (!await askConfirm({ title: `删掉这条和它后面的 ${n} 条消息？`, text: '上面的收藏也会一起没了。', ok: '全删' })) return;
                const j = gone(); if (j >= 0) run(() => truncateBubbles(id, j));
            } },
    ].filter(it => it && (!m.letter || it.fk === 'msg-multi' || it.fk === 'bub-del')), '消息菜单');   // 到了的信（Alter）：只能多选、删除
}

/**
 * 「我的姓名和介绍」弹窗：上面姓名（单行，data-fk chat-intro-name），下面介绍（data-fk pc-text，沿用原来介绍框的 fk）。
 * 外壳 fk 仍是 pc-text-dialog、确定 pc-text-ok、取消 pc-text-cancel（和 askText 同名，旧测试照用）。取消 / 点外面 / 后退 / Esc = 都不存（返回 null）。
 */
function askNameAndIntro(s) {
    return new Promise(resolve => {
        const { overlay, panel, close, result } = openDialog('pc-text-dialog', '我的姓名和介绍');
        result.then(resolve);
        const name = h('input', { type: 'text', class: 'ph-chat-dlg-name', 'data-fk': 'chat-intro-name', maxLength: MY_NAME_MAX, placeholder: '对方知道的你的名字，留空就只用网名' });
        name.value = s.myName ?? '';
        const intro = h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': 'pc-text', rows: 5, maxLength: INTRO_MAX });
        intro.value = s.intro ?? '';
        const cancel = h('button', { type: 'button', 'data-fk': 'pc-text-cancel', onclick: () => close(null) }, '取消');
        const yes = h('button', { type: 'button', class: 'primary', 'data-fk': 'pc-text-ok', onclick: () => close({ myName: name.value.replace(/\s+/g, ' ').trim(), intro: intro.value }) }, '保存');
        panel.append(h('div', { class: 'bk-body imp-body' },
            h('label', { class: 'dim' }, '姓名'), name,
            h('p', { class: 'dim' }, '设了姓名之后 TA 不会拿网名当真名叫你；空着 = 只用网名。'),
            h('label', { class: 'dim' }, '介绍'), intro,
            h('p', { class: 'dim' }, '加好友时写的那段好友验证消息：TA 每次回复都会记得这些（名字、身份、关系）。改了之后从下一次回复起按新的来；聊天里已经发出去的那条不变。')),
            h('div', { class: 'bk-foot' }, cancel, yes));
        document.body.append(overlay);
        intro.focus();
        intro.setSelectionRange(intro.value.length, intro.value.length);
    });
}

/** 标题栏「⋯」：我的介绍、主动消息开关（2026-11-29）、拼装、清空聊天记录、删除好友（两个删除类的挨着放最后） */
function roomMenu(btn) {
    const s = sessionNow();
    if (!s) return;
    const id = sid;
    const blocked = phoneWriteBlocked();
    // 正在回复时也能清空 / 删除（2026-12-03 没有停止按钮之后）：确认后先作废这次回复（cancelPhoneReply，收到的不写），再清 / 删
    const why = blocked || '';
    const grp = isGroupChat(s), alter = isAlterChat(s);
    // 聊天背景（2026-12-15）：只管这一个会话；取图顺序 会话自己的 → Me 里的默认图 → 主题。只读时也能点开看（面板里的按钮自己拒绝）
    const bgItem = { label: '聊天背景', fk: 'room-bg', onclick: () => openBgPanel(id) };
    // 聊天记忆（2026-12-20，chat/mem-panel.js；私聊群聊都有）：看 / 改 / 删 / 加这个会话记下的事（整体清空 = 清空聊天记录）。只读时也能点开看（面板里的按钮自己拒绝）
    const memItem = { label: '记忆', fk: 'room-mem', onclick: () => openMemPanel(id) };
    const asmItem = { label: '拼装', fk: 'room-assembly', disabled: !!locked, why: locked ? '角色卡已删除，没法拼装' : '',
        onclick: () => openAssembly(s) };
    const clearItem = { label: '清空聊天记录', fk: 'room-clear', danger: true, disabled: !!why, why,
        onclick: async () => {
            if (!await askConfirm({ title: alter ? '清空聊天记录？' : grp ? '清空这个群的聊天记录？' : '清空和 TA 的聊天记录？',
                text: alter ? '所有消息、收藏和记忆都会删掉。' : grp ? '所有消息、收藏和记忆都会删掉；群、成员、群设定留着。' : '所有消息、收藏和记忆都会删掉；好友、我的介绍留着。', ok: '清空' })) return;
            cancelWaitOnline();
            if (replyQueue.take(id)) render();   // 排着的回复一起作废（清空了还发 = 白花一次）
            cancelPatSend(id);                   // 拍一拍攒着没发的同样作废
            cancelPhoneReply(id);               // 正在回的也作废：收到的部分不写进清空后的会话
            run(() => clearSessionMessages(id));
        } };
    // Alter（2027-01-02）：别的那些（备注、姓名介绍、关联存档、预设、主动消息、删除）对它都没有意义；「设定」= 它自己的条目页
    if (alter) { menuBelow(btn, [asmItem, { label: '设定', fk: 'room-alter-blocks', onclick: () => ctx.openBlocks?.() }, bgItem, memItem, clearItem], '会话菜单'); return; }
    menuBelow(btn, [
        // 群聊（2026-11-30）：群设定（群名、成员描述、世界书条目）、成员（移除 / 加人）
        grp ? { label: '群设定', fk: 'room-group-settings', disabled: !!blocked, why: blocked, onclick: () => openGroupSettings(id) } : null,
        grp ? { label: '成员', fk: 'room-group-members', onclick: () => openGroupMembers(id) } : null,
        // 备注名（2026-11-30，只有私聊有；群只有群名，在「群设定」里改）：只影响界面上显示的名字（列表、标题栏、通知、日历、朋友圈、收藏），不进提示——TA 不知道你怎么备注它
        grp ? null : { label: s.title ? `备注：${s.title}` : '备注', fk: 'room-remark', disabled: !!blocked, why: blocked,
            onclick: async () => {
                const text = await askText({ title: '备注', value: s.title ?? '', rows: 1, maxLength: 40,
                    hint: '只改你这边显示的名字，不发给 TA。空着 = 显示角色卡的名字。' });
                if (text == null) return;
                await run(() => setSessionOptions(id, { title: text.replace(/\s+/g, ' ').trim() }), '已保存');
                if (sid === id) ctx.setRoomHeader(header(sessionNow() ?? s));
            } },
        // 我的姓名和介绍（2026-12-05：原来单独的「我的姓名」并进来）：两个框、一次确定同时存（一次写入）、取消都不存。
        // 姓名 = 会话的 myName（2026-12-03）：设了之后 {{user}} 和提示里所有称呼都用它，网名只当显示名（phone-data.js phonePersona）；私聊群聊一样
        { label: '我的姓名和介绍', fk: 'room-intro', disabled: !!blocked, why: blocked,
            onclick: async () => {
                const r = await askNameAndIntro(s);
                if (!r) return;
                run(() => setSessionOptions(id, { myName: r.myName, intro: r.intro }), '已保存');
            } },
        bgItem,
        // 关联存档（2026-12-09，phone-link.js；只有私聊）：这个好友关联这张卡的哪个 RP 存档；关联后每次请求带上那个存档已有的记忆摘要
        grp ? null : { label: s.rpChat ? '关联存档：已关联' : '关联存档', fk: 'room-link', disabled: !!blocked, why: blocked,
            onclick: () => openLinkPicker(id) },
        // 群聊记忆（只有私聊）：开 = 私聊请求里并入这个角色所在群的群消息（默认）；关 = 不带
        grp ? null : { label: s.groupMem === false ? '群聊记忆：关' : '群聊记忆：开', fk: 'room-groupmem', disabled: !!blocked, why: blocked,
            onclick: async () => {
                const on = s.groupMem === false;
                await run(() => setSessionOptions(id, { groupMem: on }));
            } },
        memItem,
        // 聊天预设（2026-12-05，预设库）：这个会话用哪套；私聊群聊一样。面板里可以直接展开编辑选中的那套、「应用于全局」
        { label: `聊天预设：${presetLibrary(phoneMem.record).find(p => p.id === effectivePresetId(phoneMem.record, s.presetId, isGroupChat(s)))?.name ?? ''}`, fk: 'chat-preset',
            onclick: () => openPresetPanel(id) },
        // 这个好友的主动消息开关（types.js「主动消息、约定」；默认开）：关掉后 TA 不会再主动找你，约好的事到点了也不提醒
        { label: s.autoMsg === false ? '主动消息：关' : '主动消息：开', fk: 'room-auto', disabled: !!blocked, why: blocked,
            onclick: async () => {
                const on = s.autoMsg === false;
                const r = await run(() => setSessionOptions(id, { autoMsg: on }));
                if (r !== undefined) toast(on ? '已打开：TA 有时会主动给你发消息' : '已关掉：TA 不会再主动给你发消息');
            } },
        asmItem,
        clearItem,
        { label: grp ? '删除群聊' : '删除好友', fk: 'room-delete', danger: true, disabled: !!why, why,
            onclick: async () => {
                // 删好友：它会从所在的群里移除；只剩它一个的群会一起删掉（先说清楚）
                let extra = '';
                if (!grp) {
                    const a = await groupsAffectedByUnfriend(s.cards[0]).catch(() => ({ groups: [], emptied: [] }));
                    if (a.groups.length) extra = `TA 也会从 ${a.groups.length} 个群里移除${a.emptied.length ? `，其中 ${a.emptied.length} 个群只剩 TA 一个成员，会一起删掉` : ''}。`;
                }
                if (!await askConfirm({ title: grp ? `删除群聊「${nameNow(s)}」？` : `删除好友「${nameNow(s)}」？`,
                    text: grp ? '群里的聊天记录和收藏都会删掉（成员各自的好友和私聊不动）。' : `聊天记录和收藏都会删掉（角色卡本身不动，之后还能再加回来）。${extra}`, ok: '删除' })) return;
                cancelWaitOnline();
                replyQueue.take(id);
                cancelPatSend(id);
                cancelPhoneReply(id);                // 正在回的也作废（不写、不冒失败提示）
                const ok = await run(async () => { await deleteSession(id); return true; });
                if (ok && sid === id) { roomLeft(); ctx.leaveRoom(); }
            } },
    ].filter(Boolean), '会话菜单');
}

/**
 * 「关联存档」的选择（2026-12-09，phone-link.js）：会话菜单里点开；「添加朋友」页里有同样的一组（chat-list.js 用 linkPickList 画）。
 * 先选一行（不关联 / 这张卡的各个存档，名字从存档目录读），点「确定」才存（setSessionOptions rpChat）；取消 / 点外面 = 不改。
 */
async function openLinkPicker(sessionId) {
    const s0 = phoneMem.sessions.get(sessionId);
    if (!s0 || !isPrivateChat(s0)) return;
    const cardId = s0.cards[0];
    const choices = await rpChatChoices(cardId).catch(() => []);
    const { overlay, panel, close, result } = openDialog('chat-link-dialog', '关联存档');
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'chat-link-ok' }, '确定');
    const cancel = h('button', { type: 'button', 'data-fk': 'chat-link-cancel', onclick: () => close(null) }, '取消');
    const pick = linkPickList(cardId, choices, s0.rpChat && choices.some(c => c.id === s0.rpChat) ? s0.rpChat : '');
    ok.addEventListener('click', () => close(pick.value()));
    panel.append(h('div', { class: 'bk-body imp-body ph-chat-add' },
        h('p', { class: 'dim' }, '关联之后，TA 每次回复前都会看到你们在这个存档里最近发生的事（用的是那个存档已有的记忆摘要，不额外花请求）。'),
        pick.el),
        h('div', { class: 'bk-foot' }, cancel, ok));
    document.body.append(overlay);
    ok.focus();
    const v = await result;
    if (v == null) return;   // 取消 / Esc / 点外面 / 后退 = null（「不关联」是 ''）
    if (v === (phoneMem.sessions.get(sessionId)?.rpChat ?? '')) return;   // 没改
    run(() => setSessionOptions(sessionId, { rpChat: v || null }), v ? '已关联' : '已取消关联');
}

/**
 * 「不关联 / 各个存档」一组单选（会话菜单的「关联存档」和「添加朋友」页共用）。选中一个存档时读一次那个存档（只读）看有没有记忆摘要，
 * 没有就在下面用一行小字如实说（chat-link-note）。不在画列表时读存档：只在用户点选的那一下读。
 * @param {string} cardId
 * @param {{id: string, name: string}[]} choices   rpChatChoices 的结果
 * @param {string} initial   一开始选中的存档 id（'' = 不关联）
 * @returns {{el: HTMLElement, value: () => string}}   value：选中的存档 id，'' = 不关联
 */
export function linkPickList(cardId, choices, initial = '') {
    let cur = initial;
    const note = h('p', { class: 'dim', 'data-fk': 'chat-link-note', hidden: true });
    let ask = 0;
    const check = async () => {
        const n = ++ask;
        note.hidden = true;
        if (!cur) return;
        const r = await linkedMemoryFor({ id: '', cards: [cardId], rpChat: cur }).catch(() => ({ note: '' }));
        if (n !== ask) return;
        note.textContent = r.note ? '' : (r.dead ? '这个存档已经不在了。' : '这个存档还没有记忆摘要（没开外置记忆，或还没压缩过），关联了暂时什么都不会带。');
        note.hidden = !!r.note;
    };
    const rows = [{ id: '', name: '不关联' }, ...choices].map(c => {
        const b = h('button', { type: 'button', class: 'ph-chat-pick', 'data-fk': `chat-link-opt:${c.id || 'none'}`, role: 'radio', 'aria-checked': String(c.id === cur),
            onclick: () => { cur = c.id; for (const x of rows) x.setAttribute('aria-checked', String(x === b)); check(); } }, h('span', null, c.name));
        return b;
    });
    const el = h('div', null,
        h('div', { class: 'ph-chat-picks', role: 'radiogroup', 'aria-label': '关联存档', 'data-fk': 'chat-link-list' }, rows),
        choices.length ? null : h('p', { class: 'dim', 'data-fk': 'chat-link-empty' }, '这张卡还没有 RP 存档。'),
        note);
    check();
    return { el, value: () => cur };
}

/**
 * 会话菜单「聊天预设」的小面板（2026-12-05，docs/NOTES.md「手机：聊天预设库」；私聊群聊完全一样）：先选、再应用——
 *   列出所有预设，现在用的那套带「当前」标记；点一行 = 只是选中（高亮 / 打勾），不生效；选中的那套可以展开编辑（和 Me →「聊天预设」同一个编辑器，
 *   改的是库里那一份，影响所有用它的会话）；底部「应用于 {会话显示名}」点了才把这个会话改用选中的那套并关面板（选中的是现在用的那套 = 灰）。
 *   选的写进 presetId，哪怕正好是默认（以后默认换了也不变，见 setSessionPreset）。设私聊默认 / 群聊默认只在 Me →「聊天预设」页里，这里没有；
 *   这里只标出这一种会话的默认是哪套（私聊里标「私聊默认」，群里标「群聊默认」，2026-12-30）。
 * 是一张页内弹框（openDialog = .bk-overlay）：点卡片外面 = 关闭；后退键由 app.js 的 overlay 层组自动接管（= 在遮罩上按一下），这里不碰历史。
 * 数据变了（自己的写、别处的写）就重画列表；展开着的编辑器不重建（重建会把正在输入的框弄没）。
 */
function openPresetPanel(sessionId) {
    const { overlay, panel, close, result } = openDialog('chat-preset-panel', '聊天预设');
    let editing = false;   // 选中的那套展开着
    let editor = null;     // {id, el, sync}
    let sel = null;        // 选中的那套（还没点过 = 现在用的那套）
    const listEl = h('div', { class: 'ph-chat-presetlist' });
    const editBox = h('div', { class: 'ph-chat-preset-editbox' });
    const applyBtn = h('button', { type: 'button', class: 'primary', 'data-fk': 'chat-preset-apply' }, '应用');
    const closeBtn = h('button', { type: 'button', 'data-fk': 'chat-preset-close', onclick: () => close(null) }, '关闭');
    const note = h('p', { class: 'ph-me-block', role: 'status', hidden: true });
    const group = isGroupChat(phoneMem.sessions.get(sessionId));   // 会话的种类不会变
    const defaultLabel = group ? '群聊默认' : '私聊默认';
    const currentId = () => effectivePresetId(phoneMem.record, phoneMem.sessions.get(sessionId)?.presetId, group);
    applyBtn.addEventListener('click', async () => {
        if (applyBtn.disabled || !sel) return;
        // 从「不跟随现实时间」的预设换到跟随的（2026-12-15）：先把这个会话的「已处理到」推到现在，关着期间到点的日程不补发（phone-auto.js catchUpBeforeFollow）
        const want = sel;
        await catchUpBeforeFollow(phoneMem.record, (id, e) => (id === sessionId ? { ...e, presetId: want } : e));
        const r = await run(() => setSessionPreset(sessionId, want), '已应用');
        if (r !== undefined) close(null);
    });
    function paint() {
        const s = phoneMem.sessions.get(sessionId);
        if (!s) { close(null); return; }
        const lib = presetLibrary(phoneMem.record);
        const cur = currentId();
        const gid = globalPresetId(phoneMem.record, group);
        const blocked = phoneWriteBlocked();
        if (!sel || !lib.some(p => p.id === sel)) sel = cur;   // 选中的那套被删了（别处）→ 回到现在用的
        listEl.replaceChildren(...lib.map(p => {
            const on = p.id === sel;
            const row = h('button', { type: 'button', class: `ph-chat-preset-item${on ? ' on' : ''}`, 'data-fk': 'chat-preset-item', 'data-id': p.id, 'aria-pressed': String(on),
                onclick: () => { if (sel === p.id) return; sel = p.id; editing = false; paint(); } },
                h('span', { class: 'ph-chat-preset-check', 'aria-hidden': 'true' }, on ? '✓' : ''),
                h('span', { class: 'ph-chat-preset-name' }, p.name),
                p.id === cur ? h('small', { class: 'ph-chat-preset-tag', 'data-fk': 'chat-preset-current' }, '当前') : null,
                p.id === gid ? h('small', { class: 'ph-chat-preset-tag' }, defaultLabel) : null);
            if (!on) return row;
            const edit = h('button', { type: 'button', class: 'ph-chat-preset-edit', 'data-fk': 'chat-preset-edit', 'aria-expanded': String(editing),
                onclick: () => { editing = !editing; paint(); } }, editing ? '收起' : '展开编辑');
            return h('div', { class: 'ph-chat-preset-cur' }, row, edit);
        }));
        if (editing) {
            if (!editor || editor.id !== sel) editor = { id: sel, ...makePresetEditor(sel) };
            if (editBox.lastChild !== editor.el) {   // 已经挂着就不动（挪节点会让正在输入的框失焦）
                editBox.replaceChildren(h('p', { class: 'ph-chat-preset-warn dim', 'data-fk': 'chat-preset-warn' }, '改的是这一套本身：所有用它的会话都会跟着变。改完离开输入框就保存。'), editor.el);
            }
            editor.sync();
            editBox.hidden = false;
        } else { editBox.hidden = true; }
        applyBtn.textContent = `应用于 ${nameNow(s)}`;
        // 灰：这个会话已经单独选了这一套。跟着默认的会话，选中当前这套也能点（= 把它钉住，以后默认怎么换都不变）
        const pinned = sel === s.presetId;
        applyBtn.disabled = !!blocked || pinned;
        applyBtn.title = blocked || (pinned ? '这个会话已经单独选了这套' : '');
        note.hidden = !blocked; note.textContent = blocked ?? '';
    }
    panel.classList.add('ph-chat-presetpanel');
    panel.append(h('div', { class: 'bk-body imp-body' }, note,
        h('p', { class: 'dim' }, `先点选一套，再点下面的按钮应用到这个会话。没单独选的会话跟着「${defaultLabel}」。`), listEl, editBox),
        h('div', { class: 'bk-foot' }, closeBtn, applyBtn));
    document.body.append(overlay);
    paint();
    const off = onPhoneChange(() => { if (overlay.isConnected) paint(); });
    result.then(() => off());
}
