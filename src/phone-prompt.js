// 一次手机聊天怎么拼提示（buildPhonePrompt）。纯函数，Node 里可测（test/phone-prompt.test.mjs）。契约见 types.js BuildPhonePrompt。
//
// 为什么不复用 assemble.js / ui/pipeline.js computePrompt（详见契约）：
//   assemble 按酒馆预设的 prompt_order 拼，聊天预设没有那些；computePrompt 绑着 state 里的当前 RP 卡，手机会话的卡不一定是它；
//   RP 的正则、作者注释、示例对话、prefill 放到短消息里只会帮倒忙。
//   这里只复用不绑 state 的纯函数：macros.js substitute、worldinfo.js scanWorldInfo、assemble.js messageTokens（token 估算的口径和 RP 一致）。
//
// 拼出来的样子（从上到下）：
//   [system]  预设的条目（preset.blocks，2026-12-08 条目式）从上到下、到「聊天记录」占位为止：出厂的是
//             开头设定（宏替换、压空行）+ 性子和习惯 +【角色与资料】世界书（位置 0–3）+ 怎么回 +【程序规则】搜图规则、固定规则（fixedRules）、表情提示（STICKER_HINT，有表情才拼）
//   [历史]    最近 history 个气泡；相邻同角色的合成一条、用换行连起来；@深度的世界书条目插在相应位置
//   [system]  （预设里「聊天记录」占位后面的条目）+「现在是……」+ extras + 自动请求的说明（什么都没有时没有这一条）
//   约定功能开着时（2026-11-29）第一条 system 里还多一段固定的约定规则（args.appointRule），见 types.js「主动消息、约定」
//   2026-11-30：日历规则和换头像规则平时的请求、自动请求都拼（fixedRules），同一个会话的第一条 system 和历史逐字节一致，只有最后那条 system 不同（提示缓存）。
//   头像（2026-11-29，types.js「头像」）：在约定规则之后再拼换头像的规则（args.avatarRule）；角色聊天头像的描述（args.charAvatarDesc）接在 {{description}} 后面；
//   「对方刚换了头像」（args.avatarNote）放进最后那条 system（时间那句之后、自动请求的说明之前）。
//   日历（2026-11-30）：这个好友的日程（args.calendarNote）也放在最后那条 system 里，紧跟着时间那句。
//   跟随现实时间（2026-12-15，预设的 timeHint 关着）：时间那句、隔了多久、日程、历史里的时间分隔行、约定规则都不拼（见第 6 步和固定规则那里）。
// 会变的东西（新气泡、时间）都在后面，前面的部分每次一样——接口的前缀缓存才命中得上。
// 朋友圈（2026-11-29，types.js「朋友圈」）：args.momentEvents（这个角色能看见的朋友圈动态，phone-moments.js momentEvents）和聊天气泡合在一起按时间排进历史，
//   每件事一行「[朋友圈] ……」，相邻的几行合成一条 system 消息；总条数一起受 preset.history 管。没有动态时请求和以前逐字节一致。
//   「刷朋友圈」/ 回应朋友圈的请求也走这里：调用方（ui/phone/moments-gen.js）把说明放进 args.autoNote，和主动消息一样只在最末尾。

import { substitute } from './macros.js';
import { scanWorldInfo, effectiveWiSettings } from './worldinfo.js';
import { messageTokens } from './assemble.js';
import { estimateTokens as defaultEstimate } from './tokens.js';
import { normalizeChatPreset, builtinPreset, stickerToken, DEFAULT_REPLY_TOKENS, PHONE_CHOICES, STICKER_HINT, DEFAULT_SYSTEM, PLAIN_RULE } from './phone-data.js';
import { PHOTO_TOKENS } from './phone-photo.js';
import { freshUserMessages } from './phone-queue.js';
import { webImageRule, pagesBlock } from './phone-web.js';
import { phoneTimeText } from './phone-auto.js';
import { TRANSFER_RULE, transferHistoryText, KIN_RULE, kinPayPromptLine, KIN_BOUND_NOTE } from './phone-transfer.js';
import { TAKEOUT_RULE, takeoutHistoryText } from './phone-takeout.js';
import { charAvatarLine, cleanAvatarDesc, avatarRule, groupAvatarRule } from './phone-avatar.js';
import { mergeTimeline, MOMENT_CHAT_RULE, GROUP_MOMENT_CHAT_RULE } from './phone-moments.js';
import { CALENDAR_RULE } from './phone-calendar.js';
import { groupIntroText, groupAvatarLine, groupFormatText, groupMaxBubbles, normalizeNotice, noticePromptLine, MEMBER_RULE } from './phone-group.js';
import { TIME_GAP_MIN, gapLineText, replyGapMs, replyGapText } from './phone-pace.js';
import { modelCtxCap } from './openai-shared.js';
import { PAT_RULE, GROUP_PAT_RULE, normalizePat, patPromptLine } from './phone-pat.js';
import { prepareWorldEntries, stripTemplate, stripChatTemplates } from './prompt-template.js';
import { QUOTE_RULE, quoteHistoryPrefix } from './phone-quote.js';
import { forwardPromptText, FORWARD_TOKEN } from './phone-forward.js';
import { anonPromptLine } from './phone-anon.js';
import { GUESS_RULE, guessPromptText } from './phone-guess.js';
import { bookCtxPrefix } from './phone-bookctx.js';   // Reading 分享时带的前文（2026-12-20）
import { MEM_LINE_MAX } from './phone-memory.js';      // 聊天记忆整理的转写（2026-12-20）
import { BOOK_RULE } from './phone-booklook.js';       // 查书（2026-12-20）
import { letterPromptText } from './alter-letter.js';  // Alter 收到的信（2027-01-02）

const NL2 ='\n\n';   // 空一行（网页内容块和用户原文之间）

/**
 * 第一条 system 里的固定规则（最多六段，按这个顺序拼：日历 appointRule、换头像 avatarRule、转账 transferRule、外卖 takeoutRule、
 * 群成员变动 memberRule（只有群）、聊天里点赞评论朋友圈 momentRule、拍一拍 patRule（2026-12-09，无条件））：【平时的请求和自动请求（主动消息、日历到点、朋友圈、成员变动后的接话）一律照拼】。
 * 2026-11-30 复核查出的：以前只有平时的请求拼，自动请求的第一条 system 和平时不同，前缀永远命不中提示缓存（经 OpenRouter 调 anthropic/ 模型还按 2 倍写入价付）。
 * 规则拼进去不等于执行：自动请求的回复里的这些隐藏标记照旧一律不执行（phone-gen.js 只在平时的请求里存 / 执行；朋友圈只认动作标记）。
 * 「规则」开关（rules）里关掉的那条不拼（平时 / 自动一致）。
 * @param {{appoint: boolean, webImage: boolean, group?: boolean, rules?: Object|null, books?: boolean}} o   appoint：这个会话的日历功能开着（phone-auto.js appointOn）；webImage：「让对方可以发网上的图片」开着；
 *   books（2026-12-20）：用户的 Reading 书架上至少有一本书（phone-gen.js 平时 / 自动请求按同一份书架算）
 * @returns {{appointRule?: string, avatarRule?: string, transferRule?: string, takeoutRule?: string, memberRule?: string, momentRule?: string, bookRule?: string, plainRule?: string}}
 */
export function fixedRules({ appoint, webImage, group = false, rules = null, books = false, alter = false }) {
    // alter（2027-01-02）：Alter 的会话——没有亲属卡、没有拍一拍，别的同私聊（约定、换头像、朋友圈由 rules 关掉，alter-prompt.js alterRules）
    // rules（2026-12-03「规则」一节的开关；2026-12-05 起是 PhoneRecord.rules，不在预设里）：某条被关 = 这一条不拼（平时 / 自动请求一致，前缀照旧相同）；不给 / 全开 = 和以前逐字节一致
    const on = id => rules?.[id] !== false;
    // 群聊（2026-11-30）：换头像的标记换的是【群头像】，规则换成群的那一版（groupAvatarRule）；同样平时 / 自动都拼
    // 群聊（2026-12-03）：再加一段演绎里成员变动的标记规则（MEMBER_RULE），同样平时 / 自动都拼（执行只在用户亲手发消息的那次回复里，phone-gen.js）
    // 聊天里让角色去给朋友圈点赞 / 评论（2026-12-03，phone-moments.js MOMENT_CHAT_RULE）：私聊、群聊各一版，平时 / 自动都拼（执行只在用户亲手发消息的那次回复和重新生成里，phone-gen.js）
    // 只发聊天消息（2026-12-20，phone-data.js PLAIN_RULE）：私聊群聊同一版；拼的时候排在最前面（见 buildPhonePrompt 的 key 列表）。开关只管教不教，没有对应的解析
    return { ...(on('plain') ? { plainRule: PLAIN_RULE } : {}),
        ...(appoint && on('appoint') ? { appointRule: CALENDAR_RULE } : {}),
        ...(on('avatar') ? { avatarRule: group ? groupAvatarRule(!!webImage) : avatarRule(!!webImage) } : {}),
        // 亲属卡（2026-12-09，phone-transfer.js KIN_RULE）：私聊的转账规则后面接一句；群里这两个标记不执行，不教。跟着转账的开关走（关了一起不拼）
        ...(on('transfer') ? { transferRule: group || alter ? TRANSFER_RULE : TRANSFER_RULE + KIN_RULE } : {}), ...(on('takeout') ? { takeoutRule: TAKEOUT_RULE } : {}),
        ...(group && on('member') ? { memberRule: MEMBER_RULE } : {}),
        ...(on('moment') ? { momentRule: group ? GROUP_MOMENT_CHAT_RULE : MOMENT_CHAT_RULE } : {}),
        // 拍一拍（2026-12-09，phone-pat.js）：不跟任何开关、无条件拼（彩蛋；「规则」页不单列）。私聊群聊各一版，平时 / 自动都拼（执行只在平时的请求和重新生成里，phone-gen.js）
        ...(alter ? {} : { patRule: group ? GROUP_PAT_RULE : PAT_RULE }),
        // 引用消息（2026-12-15，phone-quote.js）：私聊群聊同一版文字，排在最后（前面几条的位置不动），平时 / 自动请求都拼；跟 rules.quote 走，但开关只管「教不教」：关了 = 只是不拼这条规则，历史里带引用的消息照写、回复里的标记照解析
        ...(on('quote') ? { quoteRule: QUOTE_RULE } : {}),
        // 猜猜看（2026-12-17，phone-guess.js）：只在私聊拼，排在引用后面；跟 rules.guess 走，但开关只管教不教模型（关着时用户照样能出题、回复里的标记照常解析）
        ...(!group && on('guess') ? { guessRule: GUESS_RULE } : {}),
        // 查书（2026-12-20，phone-booklook.js）：书架上至少有一本书才拼（书架空 = 请求逐字节不变），私聊群聊同一版，排在猜猜看后面；
        // 跟 rules.book 走，但开关只管教不教（关着时回复里的 [查书:…] 照常解析、照常查）
        ...(books && on('book') ? { bookRule: BOOK_RULE } : {}) };
}

/** 「对方正在听歌」进请求时的长度上限（按码点）：歌名、歌手各 80，当前那句歌词 100（歌词文件是用户导入的，一行可能很长） */
export const NOW_PLAYING_TITLE_MAX = 80;
export const NOW_PLAYING_LYRIC_MAX = 100;
const clip = (s, n) => Array.from(String(s ?? '')).slice(0, n).join('');

/**
 * 「你上一批回复发出时对方又发了这些」（2026-12-03，回复中也能发，docs/NOTES.md「手机：发送排队」）：
 * 还没被回过的用户消息（freshMsgs = phone-queue.js freshUserMessages 的结果）里，排在最后一条回复【前面】的那些 = 在途那次没看到、回复却写在它们后面的。
 * 有这种消息才返回一句（放进最后一条 system；第一条 system 和历史不动），没有 = ''。图片写「[图片]」，每条截到 LATE_MSG_MAX 个字，最多列 LATE_MSG_LIST 条。
 * @param {Object[]} messages   会话消息（args.messages）
 * @param {Object[]} freshMsgs
 */
export const LATE_MSG_MAX = 60, LATE_MSG_LIST = 10;
export function lateMessagesNote(messages, freshMsgs) {
    const list = Array.isArray(messages) ? messages : [];
    let lastReply = -1;
    for (let i = list.length - 1; i >= 0; i--) if (list[i]?.role === 'assistant' && !list[i].letter) { lastReply = i; break; }   // Alter 收到的信不是回复
    if (lastReply < 0 || !freshMsgs?.length) return '';
    const before = new Set(list.slice(0, lastReply));
    const late = freshMsgs.filter(m => before.has(m));
    if (!late.length) return '';
    const one = m => (m.forward ? FORWARD_TOKEN : typeof m.image === 'string' && m.image ? '[图片]' : (() => { const t = String(m.content ?? '').replace(/\s+/g, ' ').trim(); return Array.from(t).length > LATE_MSG_MAX ? clip(t, LATE_MSG_MAX) + '……' : t; })());
    const shown = late.slice(-LATE_MSG_LIST).map(m => `「${one(m)}」`);
    const more = late.length > LATE_MSG_LIST ? `（前面还有 ${late.length - LATE_MSG_LIST} 条没列）` : '';
    return `你上一批回复发出时，对方又发了这些你当时没看到的消息：${more}${shown.join('、')}。现在回应它们。`;
}

/** 「2026年11月28日 星期六 21:03」：写法搬到了 phone-auto.js（主动消息 / 约定的说明也用它），这里照旧导出，别处的 import 不用改 */
export { phoneTimeText };

/** 宏替换之后：连续三个以上的换行压成两个、去首尾空白（卡里空着的字段不会留下一串空行） */
export const squeezeBlankLines = s => String(s ?? '').replace(/\n[ \t]*(\n[ \t]*){2,}/g, '\n\n').trim();

/**
 * 表情列表的文字（{{stickers}} 换成它）。withDesc：带不带描述（PHONE_CHOICES.stickerDesc，用户定的：不发）。
 * @param {{name: string, desc?: string}[]} stickers
 */
export function stickerListText(stickers, withDesc) {
    return stickers.map(s => (withDesc && s.desc ? `${s.name}（${s.desc}）` : s.name)).join('、');
}

/**
 * 群聊第一条 system 的开头一段（代替私聊的 preset.system；types.js「群聊」的提示结构）：
 *   开头说明（群名、成员名单、「你同时扮演这几位」）+ 群头像的描述（有才加）
 *   + 每个勾了描述的成员一段「关于 <名字>：」（卡的 description / personality / scenario，宏按【那个成员】替换：{{char}} = 它的名字）
 *   + 「关于 <我>：」（发给模型的「我」：网名、签名、头像描述、这个群的「我的介绍」；都没有就不写这段）。
 * 只由群设定和这几样决定：同一个群、设定不变时逐字节相同。
 */
function groupHeadText(group, { ctx, persona, userName }) {
    const lines = [groupIntroText({ name: group.realName ?? '', labels: group.members.map(m => m.label), userName })];
    const av = cleanAvatarDesc(group.avatarDesc);
    if (av) lines.push(groupAvatarLine(av));
    const blocks = [lines.join('\n')];
    for (const m of group.members) {
        if (!m.withDesc) continue;
        const mctx = { ...ctx, char: m.label, description: m.description ?? '', personality: m.personality ?? '', scenario: m.scenario ?? '' };
        const body = squeezeBlankLines(substitute(`${m.description ?? ''}\n${m.personality ?? ''}\n\n${m.scenario ?? ''}`, mctx));
        blocks.push(body ? `关于${m.label}：\n${body}` : `关于${m.label}：（没有写设定）`);
    }
    const me = squeezeBlankLines(persona.description ?? '');
    if (me) blocks.push(`关于${userName}：\n${me}`);
    return blocks.join('\n\n');
}

/** 卡的 description 后面接一行「你现在的聊天头像：…」（有描述才接；卡的 description 空着就只有这一行） */
export function withCharAvatar(description, desc) {
    const d = cleanAvatarDesc(desc);
    if (!d) return description;
    return description ? `${description}\n${charAvatarLine(d)}` : charAvatarLine(d);
}

/**
 * 历史：去掉 system 气泡、取最后 n 条，表情气泡换成表情【现在】的名字，相邻同角色的合并成一条。
 * 返回的每条另带 bubbles（合并了几个气泡），预算丢楼时数「丢了几个气泡」用；
 * 另带 pieces：合并前每个气泡的 {text, image?}（image = 图片气泡的图片 id，2026-11-29），buildPhonePrompt 据此把要发的图插回原来的位置。
 * 图片气泡的 text 就是它的原文「[图片]」，所以 content 和以前的做法逐字相同。
 * 朋友圈事件（role 'moment'，phone-moments.js mergeTimeline 并进来的，2026-11-29）：变成 role 'system' 的一条（另带 moment: true），相邻的几件事合成一条；
 *   和气泡一起算进最后 n 条。
 */
export function historyMessages(messages, n, { stickers, userName, charName, speakerLabel = null, extraEvents = null, gaps = false, bookCtx = true }) {
    const byId = new Map(stickers.map(s => [s.id, s]));
    const list = (Array.isArray(messages) ? messages : []).filter(m => m.role === 'user' || m.role === 'assistant' || m.role === 'moment');
    // n === null = 预设里「带上最近多少条」没填 = 全部带上（2026-12-15）；0 仍是一条都不带。预算丢楼（contextTokens）是另一道保险丝，照旧管
    const all = n === null;
    let recent = all ? list.slice() : n > 0 ? list.slice(-n) : [];
    // 群消息（2026-11-30，types.js「群聊」：成员私聊时知道群里聊了什么）：和私聊自己的气泡【分开计数】——私聊照旧取最后 n 条，群消息另取最后 n 条，再按时间并进来
    if (Array.isArray(extraEvents) && extraEvents.length && (all || n > 0)) recent = mergeTimeline(recent, all ? extraEvents : extraEvents.slice(-n));
    // 时间分隔（2026-12-03，gaps = 预设开着 timeHint）：相邻两个气泡（user / assistant）隔了 ≥ 1 小时，中间插一行「—— 过了 5 小时 · 12月3日 星期三 21:05 ——」，
    // 当 system 行（和朋友圈事件一样，相邻的合成一条）。只由两个气泡自己的时间决定，发过一次之后不再变（提示缓存）；不算进「保留气泡数」（先取最后 n 条再插）
    if (gaps) {
        const withGaps = [];
        let prevAt = null;
        for (const m of recent) {
            if ((m.role === 'user' || m.role === 'assistant') && Number.isFinite(m.at)) {
                if (prevAt !== null && m.at - prevAt >= TIME_GAP_MIN) withGaps.push({ role: 'moment', content: gapLineText(prevAt, m.at), at: m.at, gap: true });
                prevAt = m.at;
            }
            withGaps.push(m);
        }
        recent = withGaps;
    }
    const out = [];
    for (const m of recent) {
        if (m.role === 'moment') {
            const prev = out[out.length - 1];
            if (prev && prev.moment) { prev.content += '\n' + m.content; prev.bubbles++; prev.pieces.push({ text: m.content }); continue; }
            out.push({ role: 'system', moment: true, name: '', content: m.content, bubbles: 1, pieces: [{ text: m.content }] });
            continue;
        }
        const st = m.sticker ? byId.get(m.sticker) : null;
        let raw = st ? stickerToken(st.name) : takeoutHistoryText(transferHistoryText(m.content, m.received), m.received);   // 已领取的转账带「（已收款）」，已确认的外卖带「（已收到）」
        // 转发的聊天记录（2026-12-15，PhoneMessage.forward）：content 是空串，历史里换成 phone-forward.js forwardPromptText 那一段（平时 / 自动请求 / 拼装预览都走这里，逐字节一致）。
        // 没有 forward 的消息 = 原样，请求逐字节不变
        if (m.forward) raw = forwardPromptText(m.forward) || raw;
        // 猜猜看的卡片（2026-12-17，PhoneMessage.guess，phone-guess.js guessPromptText）：按字段现拼的那一行，不读 content。
        // 用户出题的开始卡片里【没有谜底】（谜底只在会话的 guess 上，这里读不到）；答案卡片才有。没有 guess 的消息 = 原样，请求逐字节不变
        const gText = m.guess ? guessPromptText(m) : null;
        if (gText) raw = gText;
        // Alter 收到的信（2027-01-02，PhoneMessage.letter）：正文 + 占位，图和视频的内容都不发
        if (m.letter) raw = letterPromptText(m.letter, id => byId.get(id)?.name);
        // 引用（2026-12-15，PhoneMessage.quote）：带引用的消息写成「[引用:快照片段]正文」，和教给模型的输出格式一样（群里角色行 = 「名字：[引用:片段]正文」，名字在下面加）。
        // 不看「引用消息」规则开关（用户定的：开关只管教不教模型，即拼不拼 QUOTE_RULE）；没有 quote 的消息 = 空串，请求逐字节不变
        raw = quoteHistoryPrefix(m) + raw;
        // Reading 分享时带的前文（2026-12-20，PhoneMessage.bookCtx，phone-bookctx.js）：这条用户消息前面加一段「[《书名》里，这段话之前的内容：…]」再换行接正文。
        // 选项 bookCtx：Set = 只给这个集合里的消息带（buildPhonePrompt 传「还没被回过的用户消息」，同图片只看一次）；true = 都带；false = 都不带（记忆整理的转写）。
        // 没有 bookCtx 的消息 = 空串，请求逐字节不变
        if (m.role === 'user' && m.bookCtx && (bookCtx instanceof Set ? bookCtx.has(m) : bookCtx)) raw = bookCtxPrefix(m) + raw;
        // 用亲属卡付的转账（PhoneMessage.payBy）：2026-12-12 起【不进历史】——收款方只知道收到了一笔用户的转账，不知道是谁的卡（phone-transfer.js「亲属卡支付对两头都是遮住的」）。
        // 以前这里会加「（用X的亲属卡支付）」，已有会话的历史文字因此变短一截（内容纠正，提示缓存会断一次）
        // 群聊：成员说的每一行写成「名字：内容」（和要它输出的格式一样，示范比说明管用）；用户的照旧
        // 匿名期间的消息（2026-12-17，PhoneMessage.anon，phone-anon.js）：只标代号、不出现真名——成员的行「代号：内容」，用户的行也写成「代号：内容」
        //   （平时用户的行不标名字；匿名时标上，模型才知道这句是哪个代号说的）。没有 anon 的消息照旧，请求逐字节不变
        const anonTag = speakerLabel && typeof m.anon === 'string' && m.anon ? m.anon : '';
        const text = anonTag ? `${anonTag}：${raw}` : speakerLabel && m.role === 'assistant' ? `${speakerLabel(m.from)}：${raw}` : raw;
        // 用户揭晓时的答案卡片配了图（guess.img）：和图片气泡一样记在 piece 上，「还没被回过」的那一次照发图的规矩给模型看一次（buildPhonePrompt 的 send）
        const gImg = gText && m.role === 'user' && typeof m.guess?.img === 'string' && m.guess.img ? m.guess.img : '';
        const piece = m.image ? { text, image: m.image } : gImg ? { text, image: gImg, keepText: true } : { text };
        piece.src = m;   // 原来那条消息（buildPhonePrompt 找「还没被回过的最后一条用户消息」在哪条历史里，网页正文贴那儿）
        const prev = out[out.length - 1];
        if (prev && prev.role === m.role && !prev.moment) { prev.content += '\n' + text; prev.bubbles++; prev.pieces.push(piece); continue; }
        out.push({ role: m.role, name: m.role === 'user' ? userName : charName, content: text, bubbles: 1, pieces: [piece] });
    }
    return out;
}

/**
 * 聊天记忆整理请求里「这段聊天」的文字（2026-12-20，phone-memory.js / ui/phone/phone-memory-run.js）：一条消息一行「名字：内容」。
 * 【复用 historyMessages 的转写】（表情 / 图片 / 转账 / 外卖 / 转发 / 引用 / Sphinx 卡片 / 群里谁说的、匿名期间的代号），和发给聊天模型的历史一个写法，不另写一份；
 *   只有一处不同：不带 Reading 的前文（bookCtx: false）——只带用户自己写的字。
 * 私聊：我的行「<userName>：」、对方的行「<charName>：」；群聊（给了 labels）：成员的行 historyMessages 已经写成「名字：」，匿名期间（消息上有 anon）的行是「代号：」，
 *   不是匿名的用户行补「<userName>：」。每条截到 MEM_LINE_MAX 字。只认用户和对方的消息（调用方给的就是这样一批）。
 * @param {Object[]} messages
 * @param {{stickers?: Object[], userName: string, charName: string, labels?: Map<string, string>|null}} o
 */
export function memoryTranscriptText(messages, { stickers = [], userName, charName, labels = null }) {
    const group = labels instanceof Map;
    const speakerLabel = group ? (from => labels.get(from) || (from ? '一位前成员' : '')) : null;
    const hist = historyMessages((Array.isArray(messages) ? messages : []).filter(m => m && (m.role === 'user' || m.role === 'assistant')), null,
        { stickers, userName, charName, speakerLabel, bookCtx: false });
    const lines = [];
    for (const e of hist) {
        for (const p of e.pieces) {
            const t = clip(String(p.text ?? '').trim(), MEM_LINE_MAX);
            if (!t) continue;
            const named = group && (e.role === 'assistant' || (typeof p.src?.anon === 'string' && p.src.anon));
            lines.push(named ? t : `${e.role === 'user' ? userName : charName}：${t}`);
        }
    }
    return lines.join('\n');
}

/**
 * 一条历史消息要不要带图、带的话 content 换成什么（types.js「发图片」）：
 *   pieces 里有图片 id 在 send 里的 → content 换成 OpenAI 兼容的内容块数组：连续的文字行用 '\n' 连成一个 text 块，每张图一个 image_url 块，按气泡顺序；
 *   一张都没有 → null（调用方照旧用字符串 content，不带图的请求和以前逐字节相同）。
 * @param {{pieces: {text: string, image?: string}[]}} entry
 * @param {Map<string, string>} send   这次要发的：图片 id → data URL
 * @returns {{content: any[], count: number}|null}
 */
export function photoContent(entry, send) {
    if (!send.size || !entry.pieces?.some(p => p.image && send.has(p.image))) return null;
    const parts = [];
    let lines = [], count = 0;
    const flush = () => { if (lines.length) parts.push({ type: 'text', text: lines.join('\n') }); lines = []; };
    for (const p of entry.pieces) {
        // keepText（猜猜看的答案卡片，2026-12-17）：这条的字（谜底那一行）不是「[图片]」占位，图之前照样放
        if (p.image && send.has(p.image)) { if (p.keepText) lines.push(p.text); flush(); parts.push({ type: 'image_url', image_url: { url: send.get(p.image) } }); count++; }
        else lines.push(p.text);
    }
    flush();
    return { content: parts, count };
}

/**
 * @type {import('./types.js').BuildPhonePrompt}
 * 额外的可选参数（契约之外、为了好改）：args.stickerDesc（默认 PHONE_CHOICES.stickerDesc）。
 * args.images（2026-11-29，types.js「发图片」）：{[图片 id]: data URL} 或 Map——调用方（phone-gen.js）只在通道能看图时传，只放读得到的图。
 *   真正发哪几张由这里再按 phone-queue.js freshUserMessages(messages) 里的图片气泡筛一遍（模型只看一次）：不在「还没回过」里的图即使传了也不发。返回值多一个 photos：这次带了几张图。
 */
export function buildPhonePrompt(args) {
    const preset = normalizeChatPreset(args.preset) ?? builtinPreset();
    const card = args.cards?.[0] ?? {};
    const persona = args.persona ?? { name: 'User', description: '' };
    const userName = persona.name || 'User';
    // 群聊（2026-11-30，types.js「群聊」）：args.group = {name, members: [{id, label, description, personality, scenario, withDesc}], labels: Map(卡 id → 名字，含退了群的), avatarDesc?}。
    // 没有 args.group = 私聊，下面每一步都和以前逐字节一样
    const group = args.group && Array.isArray(args.group.members) && args.group.members.length ? args.group : null;
    const memberNames = group ? group.members.map(m => m.label) : [];
    // {{char}} 在群里 = 成员名字用顿号连起来（世界书条目、表情提示这些群一级的文字里）；每个成员自己那段「关于」里 = 那个成员
    const charName = group ? memberNames.join('、') : card.name || 'Assistant';
    const speakerLabel = group ? (from => group.labels?.get(from) || group.members.find(m => m.id === from)?.label || (from ? '一位前成员' : group.members[0].label)) : null;
    const stickers = Array.isArray(args.stickers) ? args.stickers : [];
    const est = args.estimateTokens ?? defaultEstimate;
    const tokensOf = m => messageTokens(m, est);
    const now = args.now instanceof Date ? args.now : new Date();
    const log = [];
    const info = message => log.push({ level: 'info', message });

    // 2. 历史（先做，宏的 chat 和世界书扫描都要它）。朋友圈动态（args.momentEvents）按时间并进来；没有 = 和以前一样
    // 群通知（2026-12-03，phone-group.js「群通知条」）：群聊里每条通知变成历史里的一行「[群通知] 阿明加入了群聊」（名字用提示里的称呼现拼），
    // 按它在会话里的位置，和朋友圈事件一样当 system 行（相邻的合成一条、算进「保留气泡数」、不参与世界书扫描）。私聊里没有通知；没有通知时和以前逐字节一致
    const noticeName = id => group?.labels?.get(id) || group?.members.find(m => m.id === id)?.label || '一位前成员';
    // 私聊里只有「被移出 / 加回群」那一份（notice.pv，2026-12-20，phone-group.js「通知被移出 / 加回的人」）会变成这一行：「[群通知] 我被移出了群聊「X」」
    const withNotices = Array.isArray(args.messages) && args.messages.some(m => m?.role === 'system' && m.notice && (group || m.notice.pv))
        ? args.messages.map(m => { const nt = m?.role === 'system' ? normalizeNotice(m.notice) : null; return nt && (group || nt.pv) ? { role: 'moment', at: m.at, content: noticePromptLine(nt, noticeName) } : m; })
        : args.messages;
    // 亲属卡的扣款通知（2026-12-09，system 行上的 kinpay: true，只在卡主的私聊里）：同群通知，变成历史里的一行「[亲属卡通知] 您的亲属卡已扣款 …」。没有 = 逐字节不变
    const withKin = Array.isArray(withNotices) && withNotices.some(m => m?.role === 'system' && m.kinpay === true)
        ? withNotices.map(m => (m?.role === 'system' && m.kinpay === true ? { role: 'moment', at: m.at, content: kinPayPromptLine(m.content) } : m))
        : withNotices;
    // 拍一拍（2026-12-09，system 行上的 pat，phone-pat.js）：同上，变成历史里的一行「[拍一拍通知] 小雨拍了拍你的脑袋」（私聊里角色 = 「你」；群里名字用提示里的称呼）。没有 = 逐字节不变
    // 匿名期间的拍一拍（2026-12-17，system 行上的 anonNames）：两端都写代号（用户那端也是代号，不是「我」的名字）
    const patLine = (pt, m) => {
        const an = group && m.anonNames && typeof m.anonNames === 'object' ? m.anonNames : null;
        return an ? patPromptLine(pt, { userName: an.me || userName, nameOf: id => an[id] || noticeName(id) }) : patPromptLine(pt, { userName, nameOf: group ? noticeName : null });
    };
    const withPats = Array.isArray(withKin) && withKin.some(m => m?.role === 'system' && m.pat)
        ? withKin.map(m => { const pt = m?.role === 'system' ? normalizePat(m.pat) : null; return pt ? { role: 'moment', at: m.at, content: patLine(pt, m) } : m; })
        : withKin;
    // 群聊匿名开启 / 结束（2026-12-17，system 行上的 anonEvent，phone-anon.js anonPromptLine）：同群通知，变成历史里的一行「[群通知] 匿名开始了…」。没有 = 逐字节不变
    const withAnon = group && Array.isArray(withPats) && withPats.some(m => m?.role === 'system' && m.anonEvent)
        ? withPats.map(m => { const line = anonPromptLine(m, userName); return line ? { role: 'moment', at: m.at, content: line } : m; })
        : withPats;
    const timeline = mergeTimeline(withAnon, args.momentEvents);
    // 还没被模型回过的用户消息（phone-queue.js freshUserMessages，2026-12-03：认回复上的 unseen——回复中用户又发的消息排在那批回复前面，但那次请求没看到它们，仍算新的）
    const freshMsgs = freshUserMessages(args.messages);
    // Reading 带的前文（2026-12-20）：和图片一样【模型只看一次】——只给还没被回过的那几条带（排队合并发的一批里带前文的都带；重说时那批回复先从历史里去掉了，所以还带）；
    // 回过之后的请求里那条只剩用户写的字。自动请求（args.skipBookCtx，phone-gen.js 给）一律不带
    const hist = historyMessages(timeline, preset.history, { stickers, userName, charName, speakerLabel, extraEvents: args.groupEvents, gaps: preset.timeHint,
        bookCtx: args.skipBookCtx ? false : new Set(freshMsgs) });
    // 这次要真的发出去的图：调用方给了字节的、而且还没被模型回过的（同上 freshMsgs）
    const given = args.images instanceof Map ? args.images : new Map(Object.entries(args.images ?? {}));
    const fresh = new Set(freshMsgs.filter(m => typeof m?.image === 'string' && m.image).map(m => m.image));
    // 猜猜看的答案卡片上的图（用户揭晓那一次，2026-12-17）：同图片气泡，只在它还没被回过时发
    for (const m of freshMsgs) if (m?.guess?.kind === 'end' && typeof m.guess.img === 'string' && m.guess.img) fresh.add(m.guess.img);
    const send = new Map([...given].filter(([id, url]) => fresh.has(id) && typeof url === 'string' && url));
    const photoOf = hist.map(e => photoContent(e, send));

    // 1. 宏上下文。手机聊天没有自己的变量：{{setvar}} 写进这份一次性的副本，用完就扔
    const variables = { local: {}, global: structuredClone(args.globalVariables ?? {}) };
    const ctx = {
        user: userName, char: charName,
        description: group ? '' : withCharAvatar(card.description ?? '', args.charAvatarDesc), personality: group ? '' : card.personality ?? '', scenario: group ? '' : card.scenario ?? '', persona: persona.description ?? '',
        // 朋友圈事件不进宏的 chat、不参与世界书扫描：那是别人写的公开动态，不该去触发这张卡的世界书条目（没有动态时和以前一样）
        chat: hist.filter(e => !e.moment).map(({ role, name, content }) => ({ role, name, content })),
        variables, outlets: {}, now, seed: args.seed ?? '',
    };
    const sub = text => substitute(String(text ?? ''), ctx);

    // 3. 世界书：扫的是第 2 步的历史（合并后的条数 = 扫描深度数的「楼」）
    const worldInfo = scanWorldInfo({
        // 提示词模板的装饰器（prompt-template.js prepareWorldEntries）：特殊条目拿走、开头的 @@ 行去掉、@@activate 等照 RP；
        // 手机没有楼层变量可读，所以 @@if 一律当没算成（照扩展的规矩留着），@@preprocessing 条目里的模板块直接去掉。不用这些写法 = 原数组
        entries: (() => {
            const list = Array.isArray(args.worldEntries) ? args.worldEntries : [];
            try { return prepareWorldEntries(list).entries; } catch { return list; }   // 出意外也不让拼装失败（最后还会整块去掉模板）
        })(),
        chat: ctx.chat, settings: args.wi ?? effectiveWiSettings({}), substitute: sub,
    });
    ctx.outlets = worldInfo.outlets ?? {};   // {{outlet::名字}} 在后面的文字里才取得到
    // 发网址（args.webPages）：抓到的网页正文附在【最后一条历史消息】（= 这一批还没被回过的用户气泡合成的那条）后面，只这一次请求有。
    // 放在世界书扫描【之后】：网页正文是别人写的东西，不该去触发世界书条目；放在上限估算之前：它要算进 token
    // 2026-11-30：贴到【最后一条用户消息】上，不要求它是历史的最后一条——群消息 / 朋友圈事件按时间可能排在用户那条后面（历史末尾是 system 灰字），
    // 以前要求「最后一条是 user」会让网页白抓一次、模型没看到正文。（发的图不受影响：photoOf 是按每条里的图片气泡算的，和位置无关）
    // 2026-12-03：贴到「还没被回过的最后一条用户消息」所在的那条历史上（freshUserMessages）。平时它就是末尾那条用户消息；
    // 回复中又发的消息排在在途那批回复【前面】，所以不能再要求「它后面没有回复」。一条新的用户消息都没有 = 不附
    const lastFresh = freshMsgs[freshMsgs.length - 1];
    const lastUser = lastFresh ? hist.findLastIndex(e => e.role === 'user' && e.pieces?.some(p => p.src === lastFresh)) : -1;
    if (Array.isArray(args.webPages) && args.webPages.length && lastUser >= 0) {
        const block = pagesBlock(args.webPages);
        if (block) {
            const last = lastUser;
            hist[last].content += NL2 + block;
            const pc = photoOf[last];
            if (pc) pc.content.push({ type: 'text', text: NL2 + block });   // 带图的那条是内容块数组：多加一个文字块
        }
    }
    const wiText = [worldInfo.before, worldInfo.after, ...(worldInfo.anTop ?? []), ...(worldInfo.anBottom ?? [])]
        .map(s => String(s ?? '').trim()).filter(Boolean).join('\n');
    if (worldInfo.activated?.length) info(`世界书：激活 ${worldInfo.activated.length} 条`);
    if ((worldInfo.examplesBefore?.length ?? 0) + (worldInfo.examplesAfter?.length ?? 0)) info('世界书里「示例对话前 / 后」位置的条目在手机聊天里不用，没发');

    // 4. 第一条 system：按预设的条目（preset.blocks，2026-12-08 条目式，phone-data.js「条目式预设」）从上到下拼，到「聊天记录」占位为止；
    //    占位后面的条目拼进最后一条 system 的最前面（见第 6 步）。每条 / 每段程序内容是一段，段之间空一行（'\n\n'），空的段不出现——和改造前一样。
    //    出厂的条目顺序 = 改造前的拼法：开头设定（sys）→ 性子和习惯（traits）→ [角色与资料：世界书] → 怎么回（format）→ [程序规则：搜图规则、固定规则、表情提示]
    //    （宏的求值顺序也和改造前一样是从上到下：{{setvar}} 写在前面的条目里，后面的条目读得到）
    // args.blocks（2027-01-02，只有 Alter 给，alter-prompt.js alterPromptBlocks）：用它代替预设的条目；raw 的条目是用户的原话，原样放、不过宏
    const blocks = Array.isArray(args.blocks) ? args.blocks : preset.blocks;
    const hasSys = blocks.some(b => b.id === 'sys' && !b.marker);
    const hasFmt = blocks.some(b => b.id === 'format' && !b.marker);
    const maxB = group ? groupMaxBubbles(preset.maxBubbles) : preset.maxBubbles;
    const gHead = () => groupHeadText(group, { ctx, persona, userName });
    // 群里「怎么回」：固定的群格式（每行「名字：内容」），不用预设的 format（那段写着「不在前面写名字」）。条数上限 = groupMaxBubbles(预设的 maxBubbles)
    const gFormat = () => groupFormatText(maxB, memberNames[0], userName);
    /** 一条（文字条目或占位）拼出的段落（可能好几段，空的由最后 filter 掉） */
    function blockParts(b) {
        if (b.marker === 'profile') {
            // 「角色与资料」：预设里没有「开头设定」（sys）这条时，在这里放出厂的角色介绍（私聊过宏；群聊是群开头那段），角色卡不会因为删了那条就丢了。然后是世界书
            const intro = hasSys ? '' : group ? gHead() : squeezeBlankLines(sub(DEFAULT_SYSTEM));
            return [intro, wiText];
        }
        if (b.marker === 'rules') {
            const out = [];
            // 群聊而预设里没有「怎么回」（format）这条：群的格式说明放在程序规则最前面（群聊靠它切「名字：内容」，不能没有）
            if (group && !hasFmt) out.push(gFormat());
            // 角色搜图的规则（args.webImage，开关开着才有）：固定的字，放在「怎么回」后面、会变的表情列表前面——每次一样，不破坏前缀缓存。不写进聊天预设正文
            // 2026-11-30：规则里列出这次能用的来源（args.webSources，phone-web.js buildWebSources；不给 = 只有必应和维基）。来源没变时一字不差
            // 2026-12-20：「只发聊天消息」plainRule 放在这里——群格式之后、搜图规则和所有标记规则之前（通用规则排在标记规则前面，不插在两条标记规则中间）
            if (typeof args.plainRule === 'string' && args.plainRule) out.push(args.plainRule);
            if (args.webImage) out.push(webImageRule(args.webSources));
            // 固定规则（fixedRules，平时的请求和自动请求都传、顺序固定）：日历 appointRule → 换头像 avatarRule → 转账 transferRule → 外卖 takeoutRule → 群成员变动 memberRule（只有群）→ 朋友圈 momentRule
            // 2026-12-09：最后再接拍一拍 patRule
            // 2026-12-15：预设不跟随现实时间（timeHint 关着）时不教约定规则（appointRule）——没有「现在」，角色算不出「明天」是几号。
            //   phone-gen.js 那边本来就不会传（它把「约定开着」算成假的，回复里的 [约定:…] 也照「记日程开关关着」处理：行去掉、不存），这里再守一道，纯函数自己说了算
            // 2026-12-17：最后再接群聊匿名的规则 anonRule（phone-anon.js anonRule；phone-gen.js 只在这个群开着匿名时给，平时 / 自动请求一致）
            // 2026-12-17：引用后面接猜猜看的规则 guessRule（只私聊，fixedRules 给）
            // 2026-12-20：猜猜看后面接查书的规则 bookRule（书架上有书才有，fixedRules 给）；排在匿名前面（匿名只在开着时才有，变得更勤）
            for (const key of ['appointRule', 'avatarRule', 'transferRule', 'takeoutRule', 'memberRule', 'momentRule', 'patRule', 'quoteRule', 'guessRule', 'bookRule', 'anonRule']) if (typeof args[key] === 'string' && args[key] && !(key === 'appointRule' && !preset.timeHint)) out.push(args[key]);
            // 表情提示：固定的字（phone-data.js STICKER_HINT）；「规则」里关掉「表情」（2026-12-05 起是 PhoneRecord.rules.sticker）= 调用方传空的 stickers，不发清单和写法。
            if (stickers.length) {
                const withDesc = args.stickerDesc ?? PHONE_CHOICES.stickerDesc;
                out.push(squeezeBlankLines(sub(STICKER_HINT.replaceAll('{{stickers}}', stickerListText(stickers, withDesc)))));
            }
            return out;
        }
        if (b.marker) return [];
        if (b.raw) return [b.content];
        // 群聊：'sys' 的位置放群开头那段、'format' 的位置放群格式（和改造前一样：这两条的内容和开关在群里不起作用）
        if (group && b.id === 'sys') return [gHead()];
        if (group && b.id === 'format') return [gFormat()];
        if (!b.enabled) return [];
        // 性子和习惯在群里原样（改造前就是这样：群里是多个角色，不过宏）
        if (group && b.id === 'traits') return [b.content.trim()];
        // 我们自己的占位符 {{maxBubbles}} 先换掉，再交给宏（宏不认识它）。2026-12-08 起所有条目都认它（以前只有 format 认）
        return [squeezeBlankLines(sub(b.content.replaceAll('{{maxBubbles}}', maxB === null ? '不限' : String(maxB))))];
    }
    const histAt = blocks.findIndex(b => b.marker === 'history');
    const parts = blocks.slice(0, histAt).flatMap(blockParts);
    const head = { role: 'system', content: parts.filter(Boolean).join('\n\n') };
    // 「聊天记录」占位后面的条目：拼成一段，放进最后一条 system 的最前面（平时 / 自动请求一模一样，第一条 system 和历史照旧逐字节一致）
    const afterText = blocks.slice(histAt + 1).flatMap(blockParts).filter(Boolean).join('\n\n');

    // 6. 最后一条 system：（预设里「聊天记录」后面的条目）+ 时间 + extras
    const tailLines = [];
    // 后置条目在最前面（固定的字，和下面会变的程序说明用换行隔开）。有后置条目时这条 system 一定会发（默认预设没有后置条目，行为不变）
    if (afterText) tailLines.push(afterText);
    // 关联的 RP 存档的记忆（2026-12-09，phone-link.js linkedMemoryNote，phone-gen.js 给；平时 / 自动请求都带）：会随 RP 推进而变，所以只放在这最后一条 system 里、靠前；
    // 第一条 system 和历史不动。没关联 / 存档没有摘要 = 不带，请求逐字节不变
    if (typeof args.rpMemory === 'string' && args.rpMemory) tailLines.push(args.rpMemory);
    // 聊天记忆（2026-12-20，phone-memory.js chatMemoryNote，phone-gen.js 只在开关开着、这个会话有条目时给；平时 / 自动请求都带，位置一致）：
    // 条目会随整理 / 手改变，所以和关联存档的记忆一样放在这最后一条 system 里、紧跟着它，不进第一条 system（固定规则那条要和自动请求逐字节一致）。没给 = 请求逐字节不变
    if (typeof args.chatMemory === 'string' && args.chatMemory) tailLines.push(args.chatMemory);
    // 「跟随现实时间」（2026-12-15，types.js「补记：跟随现实时间」）：预设的 timeHint 关着 = 这个会话里根本没有「现在」——
    //   「现在是…」「隔了多久才回」一律不带，日程（args.calendarNote）也不带（日程里写的是绝对时间，没有「现在」就没法看懂）。
    //   以前（2026-11-29 起）约定功能开着（forceTime）或有日程时会无视开关强行带上「现在是…」，这条旧规矩作废：关着就是关着。
    //   开着时（默认）判断和以前完全一样：timeHint 为真时 forceTime / calNote 本来就不影响要不要带，所以请求逐字节不变。
    //   forceTime 这个参数因此只剩「说明调用方的意思」，拼装里已经用不到它了（phone-gen.js 照旧传，留着不删，免得别处的测试 / 调用要跟着改）。
    const calNote = preset.timeHint && typeof args.calendarNote === 'string' ? args.calendarNote : '';
    if (preset.timeHint) {
        tailLines.push(`现在是 ${phoneTimeText(now)}。`);
        // 这次对方隔了多久才回（2026-12-03）：末尾是用户的话时才有（自动请求、空发送接着说没有）；每次都变，所以只放在这最后一条里
        const gap = replyGapMs(args.messages);
        if (gap !== null) tailLines.push(replyGapText(gap));
    }
    // 日历（2026-11-30，types.js「Calendar」）：这个好友接下来的事项 / 已经到点还没提过的（phone-calendar.js calendarPromptNote，phone-gen.js 只在平时的请求里给）。
    // 放在时间那句后面、最后那条 system 里，前缀不动；一个事项都没有 = 不放，请求和以前逐字节一致
    if (calNote) tailLines.push(calNote);
    for (const x of Array.isArray(args.extras) ? args.extras : []) if (x && x.text) tailLines.push(`${x.label}：${x.text}`);
    // 「对方刚换了头像」（args.avatarNote，只带一次，phone-gen.js 判断要不要带）：放在末尾，前缀不动
    if (typeof args.avatarNote === 'string' && args.avatarNote) tailLines.push(args.avatarNote);
    // 「对方正在听歌」（args.nowPlaying，phone-gen.js 只在用户亲手触发的请求里传、且播放器正在播才有）：放在末尾，前缀不动；没传 = 请求和以前逐字节一致
    const np = args.nowPlaying;
    if (np && typeof np.title === 'string' && np.title) {
        // 歌名 / 歌手 / 歌词各截一下（NOW_PLAYING_*_MAX）：都是用户导入的文件里来的，可能很长
        const artist = typeof np.artist === 'string' ? clip(np.artist, NOW_PLAYING_TITLE_MAX) : '';
        const lyric = typeof np.lyric === 'string' ? clip(np.lyric, NOW_PLAYING_LYRIC_MAX) : '';
        const song = `《${clip(np.title, NOW_PLAYING_TITLE_MAX)}》` + (artist ? ` - ${artist}` : '');
        tailLines.push(`（对方正在听歌：${song}` + (lyric ? `，现在唱到：「${lyric}」` : '') + '。）');
    }
    // 读书评论（2026-12-29，args.bookReviews = reading-comments.js bookNotesText，phone-gen.js 只在私聊勾了书、用户亲手触发的请求里给，规矩同听歌那句）：前缀不动；没给 = 请求逐字节不变
    if (typeof args.bookReviews === 'string' && args.bookReviews) tailLines.push(args.bookReviews);
    // 上一批回复没看到的用户消息（2026-12-03，lateMessagesNote）：有才放，放在末尾这条里，前缀不动；自动请求里出现这种情况同样带
    const late = lateMessagesNote(args.messages, freshMsgs);
    if (late) tailLines.push(late);
    // 亲属卡（2026-12-09，phone-gen.js 给）：绑着时提一句（kinBound）；会话最后一条是扣款通知时的说明（kinNote）。都没有 = 逐字节不变
    if (args.kinBound === true) tailLines.push(KIN_BOUND_NOTE);
    if (typeof args.kinNote === 'string' && args.kinNote) tailLines.push(args.kinNote);
    // 拍一拍那一次的说明（2026-12-12，phone-gen.js 给 patNote = phone-pat.js patReplyNote）：没有 = 逐字节不变
    if (typeof args.patNote === 'string' && args.patNote) tailLines.push(args.patNote);
    // 猜猜看（2026-12-17，phone-gen.js 只在【角色出题】的局进行中给 guessNote = phone-guess.js guessNote）：谜底提醒，平时 / 自动请求都带；没有 = 逐字节不变
    if (typeof args.guessNote === 'string' && args.guessNote) tailLines.push(args.guessNote);
    // 用户刚偷看过谜底里的一个字（phone-gen.js 只在亲手发的请求里给一次 guessPeekNote = phone-guess.js GUESS_PEEK_NOTE）
    if (typeof args.guessPeekNote === 'string' && args.guessPeekNote) tailLines.push(args.guessPeekNote);
    // 主动消息 / 约定到点的那次请求的说明（args.autoNote，phone-auto.js proactiveNote / appointNote）：放在整个提示的最末尾，前面的前缀一个字都不动
    if (typeof args.autoNote === 'string' && args.autoNote) tailLines.push(args.autoNote);
    // 查书的结果（2026-12-20，phone-booklook.js bookLookNote；phone-gen.js 只在「查书：再问一次」那次请求里给）：和自动请求的说明同一个位置，整个提示的最末尾，
    // 前缀不动、不进存储的历史。查书那次不是自动请求，所以两者不会同时有。没给 = 请求逐字节不变
    if (typeof args.bookNote === 'string' && args.bookNote) tailLines.push(args.bookNote);
    const tail = tailLines.length ? { role: 'system', content: tailLines.join('\n') } : null;

    // 3'. @深度的条目：同 RP（populationInjectionPrompts）——深度 d = 它后面还有 d 条历史消息。
    //     每条挂在「它后面紧挨着的那条历史」上（anchor），预算丢历史时跟着一起丢；深度超过历史条数的放在最前面（挂第 0 条）。
    //     深度 0 = 在所有历史之后，挂最后一条（最新的那条永远会发，所以它也一定发）。
    const injections = (worldInfo.depth ?? []).filter(g => String(g.content ?? '').trim()).map(g => {
        const at = Math.max(0, hist.length - Number(g.depth));
        return { at, anchor: hist.length ? Math.min(at, hist.length - 1) : -1, msg: { role: g.role, content: g.content } };
    });

    // 7. 上限：头尾必须发；历史从新到旧放，放不下就停
    const reply = typeof preset.params?.max_tokens === 'number' ? preset.params.max_tokens : DEFAULT_REPLY_TOKENS;
    // args.modelCtx（2026-12-08）：手机用的模型在服务端实际开的上下文，有就再按它的 85% 封顶（openai-shared.js modelCtxCap）
    // 真被它封顶时，回复预留算预算时最多按封顶值的四分之一（同 assemble.js resolveContextLimit；发给接口的 max_tokens 不变）
    const ctxCap = modelCtxCap(args.modelCtx);
    const capped = ctxCap != null && ctxCap < preset.contextTokens;
    const budget = (capped ? ctxCap - Math.min(reply, Math.floor(ctxCap / 4)) : preset.contextTokens - reply);
    const required = tokensOf(head) + (tail ? tokensOf(tail) : 0) + injections.filter(x => x.anchor < 0).reduce((n, x) => n + tokensOf(x.msg), 0);
    const injCost = i => injections.filter(x => x.anchor === i).reduce((n, x) => n + tokensOf(x.msg), 0);
    // 带图的那条：文字照字符串估，每张图另加 PHOTO_TOKENS
    const histCost = i => tokensOf(hist[i]) + (photoOf[i] ? photoOf[i].count * PHOTO_TOKENS : 0);
    let used = required, from = hist.length;
    const overflow = required > budget;
    if (overflow) {
        from = Math.max(0, hist.length - 1);   // 只留最新的一条
        log.push({ level: 'warn', message: `系统提示本身就超出了上下文上限（${preset.contextTokens}），这次只发系统提示和最新的一条` });
    } else {
        for (let i = hist.length - 1; i >= 0; i--) {
            const cost = histCost(i) + injCost(i);
            if (used + cost > budget) break;
            used += cost; from = i;
        }
    }
    const dropped = hist.slice(0, from).reduce((n, m) => n + m.bubbles, 0);
    const keptBubbles = hist.slice(from).reduce((n, m) => n + m.bubbles, 0);
    if (dropped) info(`因为长度上限，这次只带了最近 ${keptBubbles} 个气泡（最早的 ${dropped} 个气泡没发）`);

    // 5. 组装：历史，@深度条目插在第 at 条历史之前（at = 历史条数 = 放在最后）。
    //    挂靠的那条历史因为上限没发的，条目跟着不发（同 RP）；没有历史时（anchor -1）照发
    const kept = injections.filter(x => x.anchor < 0 || x.anchor >= from);
    const body = [];
    for (let i = from; i <= hist.length; i++) {
        for (const x of kept) if (x.at === i) body.push(x.msg);
        if (i < hist.length) body.push({ role: hist[i].role, content: photoOf[i] ? photoOf[i].content : hist[i].content });
    }
    const messages = [head, ...body, ...(tail ? [tail] : [])];
    // args.opener（2027-01-02，只有 Alter 给）：整个请求里一条 user 都没有时补的那一句
    if (args.opener && !messages.some(m => m.role === 'user')) messages.push({ role: 'user', content: args.opener });
    // 提示词模板（<% … %>，ST-Prompt-Template 的写法）：手机聊天不读 RP 的楼层变量，算不了，但也绝不能把模板源码发出去——
    // 每一块整块去掉（连同块里「条件成立才出现」的文字，prompt-template.js stripTemplate）。没有 <% 的消息原样不动（逐字节不变）
    let tplRemoved = 0;
    // stripTemplate 是线性的；万一出意外，退到聊天正文那条线性过滤（也只去掉配对的 <% … %>），不让拼装失败
    const strip = t => { try { return stripTemplate(t); } catch { return stripChatTemplates(t); } };
    const stripMsg = m => {
        if (typeof m.content === 'string') {
            const r = strip(m.content);
            if (!r.removed) return m;
            tplRemoved += r.removed;
            return { ...m, content: r.text };
        }
        if (!Array.isArray(m.content) || !m.content.some(b => b?.type === 'text' && typeof b.text === 'string' && b.text.includes('<%'))) return m;
        return { ...m, content: m.content.map(b => {
            if (b?.type !== 'text' || typeof b.text !== 'string') return b;
            const r = strip(b.text);
            tplRemoved += r.removed;
            return r.removed ? { ...b, text: r.text } : b;
        }) };
    };
    for (let k = 0; k < messages.length; k++) messages[k] = stripMsg(messages[k]);
    if (tplRemoved) log.push({ level: 'warn', message: `提示词模板：手机聊天读不到 RP 的变量，${tplRemoved} 块 <% … %> 模板整块去掉了，没发给模型` });
    const photos = photoOf.slice(from).reduce((n, p) => n + (p ? p.count : 0), 0);
    if (photos) info(`这次带了 ${photos} 张图片`);
    if (send.size > photos) info(`有 ${send.size - photos} 张新发的图片因为上下文上限没带上`);
    return { messages, log, dropped, keptBubbles, overflow, worldInfo, photos };
}
