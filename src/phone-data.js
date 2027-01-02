// 手机第一步（单聊、聊天预设、壁纸、表情包）的数据纯逻辑：规范化（读档 / 恢复时的容错）、默认聊天预设、会话目录、
// 气泡的增删改和收藏的联动、表情起名。不碰 DOM / IndexedDB，Node 里可测（test/phone-data.test.mjs）。
// 数据形状和规则见 types.js「手机第一步」一节——这里的每个函数都对应那里的一句话，改规则先改那边。
//
// 约定：
//   - 所有函数都不改输入，返回新对象（界面拿结果交给 phone-store.js 去写）。
//   - 要生成 id、要「现在几点」的函数都从参数拿 newId / now，保持纯函数、测试可重复。
//   - 记录上不认识的字段原样保留（以后的版本加的），只挡 __proto__ / constructor / prototype。
//   - 坏数据不抛错：能修就修，修不了的那一条丢掉（或整条返回 null，由调用方当「坏记录」处理）。

import { textsDoc, storedHighlights, newHighlight, addHighlight, removeHighlight, afterDeleteFloors, afterTruncate, editHighlights, countHighlights } from './highlight.js';
import { pickParams } from './openai-shared.js';
import { makeUniqueNamer, cleanPresetBody } from './migrate.js';
import { isSensitivePresetField } from './preset-sanitize.js';
import { cleanWebImg } from './phone-web.js';
import { normalizeAutoSettings, normalizeAutoUsage } from './phone-auto.js';
import { normalizeLegacyAppointments, normalizeHandledUntil } from './phone-calendar.js';
import { cleanAvatarDesc, normalizeChatAvatar, normalizeAvatarSeen, userAvatarLine } from './phone-avatar.js';
import { isGroupChat, isPrivateChat, isAlterChat } from './phone-kind.js';
import { normalizeAlter } from './alter-data.js';   // Alter（2027-01-02）；互相 import，只在函数体里用
import { normalizeMessageLetter, letterImageIds, unopenedLetters, LETTER_TOKEN } from './alter-letter.js';
import { parseTransfer, cleanReceived, cleanKinCard } from './phone-transfer.js';
import { parseTakeout } from './phone-takeout.js';
import { normalizeGroup, cleanGroupName, GROUP_MIN_MEMBERS, GROUP_MAX_MEMBERS, normalizeNotice } from './phone-group.js';
import { normalizePat, cleanPatSuffix } from './phone-pat.js';
import { cleanRpChat } from './phone-link.js';
import { normalizeQuote } from './phone-quote.js';
import { normalizeForward, FORWARD_TOKEN, forwardFavText } from './phone-forward.js';
import { cleanAnonCode, normalizeAnonNames, cleanAnonEvent, normalizeAnonReveal } from './phone-anon.js';
import { normalizeSessionGuess, normalizeMessageGuess, GUESS_TOKEN } from './phone-guess.js';   // 私聊「猜猜看」（2026-12-17）
import { normalizeSessionMemory, normalizeMemorySettings } from './phone-memory.js';   // 手机聊天记忆（2026-12-20）
import { normalizeBookCtx, normalizeBookCtxLen } from './phone-bookctx.js';   // Reading 分享时带的前文（2026-12-20）
import { cleanBookNotes, normalizeBatchSize, DEFAULT_BOOK_BLOCKS, DEFAULT_BOOK_PARAMS } from './reading-comments.js';   // 读书评论（2026-12-29）
export { isGroupChat, isPrivateChat };

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';
const isNonEmptyStr = v => typeof v === 'string' && v !== '';
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);

/** 把 src 上我们不认识的字段（不在 known 里、也不是危险键）抄到 out 上 */
function keepUnknown(out, src, known) {
    for (const k of Object.keys(src)) if (!known.has(k) && !UNSAFE.has(k)) out[k] = src[k];
    return out;
}

// ═══════════════════════════ 用户定下的取舍 ═══════════════════════════
//
// 2026-11-28 用户回答了 8 个问题。其中会影响这里和 phone-prompt.js / phone-reply.js 行为的几条集中在这张表里，
// 以后要改主意，多半只改这张表（或调用方传的参数），不用动逻辑。另外几条决定写在别处：
//   删卡后会话留着、只能看（phone-store.js sessionCardsMissing）；壁纸两张、算设置（PhoneRecord.wallpaper、phone-backup.js）；
//   手机可以另选模型（PhoneRecord.modelRef、phoneModelRef）；RP 生成中手机照样能发（phone-gen.js 的忙碌标记和 ui.busy 分开）；
//   世界书和 RP 是通的、每次现算（books.js entriesForCard）。
// 2026-11-29 用户又改了几条（types.js「手机第一步」开头那段）：一张卡一个会话（phone-store.js addFriend）、不再选 RP 的人设
//   （会话的 intro + PhoneRecord.profile，phonePersona）、清空聊天记录（clearMessages）、聊天背景（WALLPAPER_SLOTS 的 'chat'）、
//   输入里的表情行（phone-reply.js userParts）、未读总数、收藏不进 Clippings（favoriteItems）。
export const PHONE_CHOICES = Object.freeze({
    /** 「重新生成」：'replace' = 删掉最后一批再生成（用户定的）；'append' = 旧的一批留着、新的一批接在后面（没用上，留着便于改主意） */
    regenerate: 'replace',
    /** 外置记忆：false = 第一版不做，只发最近 ChatPreset.history 条（用户定的）。以后要做见 ChatPreset 的 memory 预留字段 */
    memory: false,
    /** 发送方式：'lines' = 输入框里每一行一个气泡（用户定的）；'single' = 整段输入就是一个气泡 */
    sendMode: 'lines',
    /** 表情的描述要不要一起发给模型：false = 只发名字（用户定的） */
    stickerDesc: false,
});

// ═══════════════════════════ 聊天预设 ═══════════════════════════

/** 保留 id：「默认聊天预设」。存下来的 'default' = 改过的默认；没有就是下面的内置常量 */
export const DEFAULT_PRESET_ID = 'default';
export const DEFAULT_PRESET_NAME = '默认聊天预设';

/** 数字字段的范围和默认值（规范化时夹到范围内）。改默认值改这里，DEFAULT_CHAT_PRESET 跟着变 */
export const PRESET_NUMBERS = Object.freeze({
    // 2026-12-15：maxBubbles 放开上限（999 只是防手滑的保险值，界面不提）；maxBubbles / history 允许 null =「没填」（不限 / 全部）。
    // null 和缺字段不同：缺字段（旧数据、别家导入）= 默认值；null 是用户特意清空的，原样保留
    maxBubbles: Object.freeze({ min: 1, max: 999, def: 5, nullable: true }),
    // 默认 300 个气泡（用户定的：短消息字很少，40 太短）。0 = 一条都不带（和 null = 全部带上不是一回事）
    history: Object.freeze({ min: 0, max: 2000, def: 300, nullable: true }),
    // 总长度上限只当保险丝用（2026-11-29 用户定的：它不该和「保留气泡数」一起管；界面上没有它的输入框）。
    // 原来的默认 16000 太小：角色卡 + 世界书一大，历史就被挤得只剩最后一两条（对方的回话只剩最新一条）
    contextTokens: Object.freeze({ min: 1000, max: 2000000, def: 200000 }),
});
/** 旧版本的默认上限：存下来的预设里等于它的，按新默认处理（那是「没改过」，不是用户选的；界面上从来没有过这个输入框以外的入口，改过的值也不会刚好是它） */
export const LEGACY_CONTEXT_TOKENS = 16000;

/** 回复没写 max_tokens 时给回复预留多少 token（phone-prompt.js 算上限时用） */
export const DEFAULT_REPLY_TOKENS = 400;

/**
 * 以前出过厂的默认 system 原文。存下来的默认预设里 system 恰好等于其中之一 = 用户没改过它
 * （存的是整份拷贝，所以光靠「有没有存」分不出来），读入时换成现在的默认；改过的（哪怕只改一个字）原样不动。
 * 三版：最早的（和现在的默认相同）、加了「懂多少」一句的、再加「脾气」「留意时间」的。
 * 后两版里那几句现在归 traits（性子和习惯），所以换成新默认 = system 回到只有框架，traits 另拿默认。
 */
const LEGACY_SYSTEMS = Object.freeze([[
    '你是{{char}}，正在用手机和{{user}}发消息聊天。',
    '',
    '关于{{char}}：',
    '{{description}}',
    '{{personality}}',
    '',
    '{{scenario}}',
    '',
    '关于{{user}}：',
    '{{persona}}',
].join('\n'), [
    // 2026-12-03 以前的默认（只有「懂多少」那句）
    '你是{{char}}，正在用手机和{{user}}发消息聊天。',
    '按{{char}}的设定、身份和经历判断自己对某个话题了解多少：设定里不懂的领域，就像真人一样说不知道、不确定，或者凭印象随口说两句，不要给出超出角色水平的专业完整回答。',
    '',
    '关于{{char}}：',
    '{{description}}',
    '{{personality}}',
    '',
    '{{scenario}}',
    '',
    '关于{{user}}：',
    '{{persona}}',
].join('\n'), [
    // 2026-12-03 白天的默认（「懂多少」「脾气」「留意时间」三句都写在 system 里）
    '你是{{char}}，正在用手机和{{user}}发消息聊天。',
    '按{{char}}的设定、身份和经历判断自己对某个话题了解多少：设定里不懂的领域，就像真人一样说不知道、不确定，或者凭印象随口说两句，不要给出超出角色水平的专业完整回答。',
    '{{char}}有自己的脾气和底线：{{user}}提的要求（比如让换个丢人的形象、交代自己的糗事）不必有求必应，按性格决定是答应、拒绝、讨价还价还是打岔糊弄过去；被说服了、被哄好了、被拿住把柄了再松口也可以。没有真的答应，就不要照做。',
    '留意时间：每次最后会告诉你现在几点、对方这次隔了多久才回；聊天记录里隔得久的地方有一行「—— 过了多久 · 日期时间 ——」（那是记录里的分隔，不是消息，不要照着写）。可以像真人一样自然地对时间有反应——隔了很久才回、秒回、深夜还没睡、一大早就来找你——但不要每次都提时间。',
    '',
    '关于{{char}}：',
    '{{description}}',
    '{{personality}}',
    '',
    '{{scenario}}',
    '',
    '关于{{user}}：',
    '{{persona}}',
].join('\n')]);

/**
 * 以前出过厂的默认 format 原文（和 LEGACY_SYSTEMS 同一套机制：存下来的 format 恰好等于其中之一 = 没改过，读入时换成现在的默认；改过一个字都原样不动）。
 * 2026-12-03 以前说的是「一次发 1 到 {{maxBubbles}} 条」——模型把上限当目标、每次都发满，所以改成按需的说法。
 */
const LEGACY_FORMATS = Object.freeze([
    '像真人用手机发消息那样回：口语、简短、自然。一次发 1 到 {{maxBubbles}} 条，每条单独占一行。\n'
        + '不写动作、神态、心理描写和旁白，不加引号，不在前面写名字。\n'
        + '只输出聊天消息本身：不要状态栏，不要 <details>、<summary> 之类的任何标签，不要代码块、反引号、标题、列表、格式说明或任何聊天之外的内容，即使角色设定里要求了这些格式也不要。',
]);

/** 「性子和习惯」的默认（2026-12-03）：私聊和群聊都拼在开头那段后面（群里是多个角色，所以不用 {{char}} / {{user}}，说「你」和「对方」） */
export const DEFAULT_TRAITS = [
    '按角色的设定、身份和经历判断自己对某个话题了解多少：设定里不懂的领域，就像真人一样说不知道、不确定，或者凭印象随口说两句，不要给出超出角色水平的专业完整回答。',
    '你有自己的脾气和底线：对方提的要求（比如让你换个丢人的形象、交代自己的糗事）不必有求必应，按性格决定是答应、拒绝、讨价还价还是打岔糊弄过去；被说服了、被哄好了、被拿住把柄了再松口也可以。没有真的答应，就不要照做。',
    '留意时间：每次最后会告诉你现在几点、对方这次隔了多久才回；聊天记录里隔得久的地方有一行「—— 过了多久 · 日期时间 ——」（那是记录里的分隔，不是消息，不要照着写）。可以像真人一样自然地对时间有反应——隔了很久才回、秒回、深夜还没睡、一大早就来找你——但不要每次都提时间。',
].join('\n');

/**
 * 表情的提示（2026-12-03 起是固定的字，不再存在预设里：以前的预设字段 stickerHint 读到就丢）。只认 {{stickers}}：换成表情名字用顿号连起来的列表。
 * 「规则」一节里的「表情」行只读展示它（phone-prompt.js 拼的时候才换占位符）。
 */
export const STICKER_HINT = '可以发表情包：单独一行写 [表情:名字]，名字只能从这些里选：{{stickers}}。偶尔发就好，别每次都发。';

/**
 * 「规则」一节的开关（2026-12-03，docs/NOTES.md「手机：规则开关」）：程序认的写法，每条一个开关，默认全开。
 * 2026-12-05 起【不在预设里了】，是手机的全局设置 PhoneRecord.rules = {transfer: false, …}：只写关掉的；全开 = 没有这个字段。
 *   为什么搬出来：有了多套聊天预设后，切预设不该让这些开关跟着变（它们是「程序认不认这种写法」，和角色的说话方式无关）。
 * RULE_IDS：程序规则那六条；ALL_RULE_IDS：再加表情（sticker）和两个网络开关（webImage / webPage），一共九个，全在 PhoneRecord.rules 上。
 * 旧数据（开关在 'default' 预设上：stickers / webImage / webPage 为 false、rules.<id> 为 false、更旧的 rules.sticker）读入时搬过来，见 legacyRulesFrom。
 */
export const RULE_IDS = Object.freeze(['transfer', 'takeout', 'appoint', 'avatar', 'moment', 'member', 'quote', 'guess', 'book', 'plain']);   // 2026-12-15 加了 quote（引用消息）；2026-12-17 加了 guess（猜猜看，只私聊）；2026-12-20 加了 book（查书）、plain（只发聊天消息）
/**
 * 固定规则「只发聊天消息」（2026-12-20，rules.plain，默认开，私聊群聊同一版，平时 / 自动请求都拼）：卡的设定 / 世界书常要求「每次回复都附带状态栏 / 变量更新块」，
 * RP 里靠正则变成面板，手机气泡不跑正则、会原样露出来。最后一句是为了不让模型把本规则列出的 [图片:…]、[收款] 这类程序标记也当成格式不写。
 * 位置：固定规则里最靠前（phone-prompt.js 的拼装在「怎么回」/ 搜图规则之后、所有标记规则之前），不插在任何两条标记规则中间。
 */
export const PLAIN_RULE = '这里是手机聊天，只发聊天消息本身。不要输出状态栏、变量更新块、HTML、代码块、尖括号标签这类格式内容；角色设定或世界书里要求“每次回复都附带”的格式，在这里一律不用。本规则列出的方括号标记不受这条限制，照常使用。';
export const ALL_RULE_IDS = Object.freeze(['sticker', ...RULE_IDS, 'webImage', 'webPage']);
/** 这条规则开着吗。holder = PhoneRecord（看它的 rules；没有 rules / 没写这一项 = 开） */
export const ruleOn = (holder, id) => holder?.rules?.[id] !== false;

/** PhoneRecord.rules 的规范化：只留 ALL_RULE_IDS 里值恰好是 false 的；一项都没关 / 不是对象 = null（不写字段） */
export function normalizeChatRules(v) {
    if (!isObj(v)) return null;
    const off = {};
    for (const id of ALL_RULE_IDS) if (v[id] === false) off[id] = false;
    return Object.keys(off).length ? off : null;
}

/**
 * 旧数据里开关存在预设上（2026-12-05 以前）：从【没规范化过的】预设列表里 id 'default' 那一份读出来（界面只改过默认那一份）。
 * stickers:false / rules.sticker:false → sticker；rules.<六条> → 同名；webImage / webPage:false → 同名。一项都没关 = null。
 * @param {any} presets   存储 / 备份里原样的 presets 数组
 */
export function legacyRulesFrom(presets) {
    const p = Array.isArray(presets) ? presets.find(x => isObj(x) && x.id === DEFAULT_PRESET_ID) : null;
    if (!p) return null;
    const r = isObj(p.rules) ? p.rules : {};
    const off = {};
    if (p.stickers === false || r.sticker === false) off.sticker = false;
    for (const id of RULE_IDS) if (r[id] === false) off[id] = false;
    if (p.webImage === false) off.webImage = false;
    if (p.webPage === false) off.webPage = false;
    return normalizeChatRules(off);
}

/** 出厂的「开头设定」（2026-12-08 以前叫 system）：只是框架，角色卡 / 人设靠宏填进来 */
export const DEFAULT_SYSTEM = [
    '你是{{char}}，正在用手机和{{user}}发消息聊天。',
    '',
    '关于{{char}}：',
    '{{description}}',
    '{{personality}}',
    '',
    '{{scenario}}',
    '',
    '关于{{user}}：',
    '{{persona}}',
].join('\n');

/** 出厂的「怎么回」（2026-12-08 以前叫 format）。{{maxBubbles}} 换成预设的「一次最多几条」 */
export const DEFAULT_FORMAT = '像真人用手机发消息那样回：口语、简短、自然。每条消息单独占一行。发几条看这次想说多少：很多时候一两条就够，话多的时候才多发几条，最多 {{maxBubbles}} 条；不要为了凑数把一句话拆开，也不要每次都发满。\n'
    + '不写动作、神态、心理描写和旁白，不加引号，不在前面写名字。\n'
    // 2026-11-29 用户要求「只输出模仿真实聊天软件里会出现的消息」：RP 卡的设定常要求带状态栏 / 折叠块 / 固定格式，
    // 这里明说「即使设定要求也不要」，切气泡（phone-reply.js）那边另有兜底去掉 <details> 之类
    + '只输出聊天消息本身：不要状态栏，不要 <details>、<summary> 之类的任何标签，不要代码块、反引号、标题、列表、格式说明或任何聊天之外的内容，即使角色设定里要求了这些格式也不要。';

// ─────────── 条目式预设（blocks，2026-12-08，types.js「补记 2026-12-08：条目式聊天预设」） ───────────
//
// 预设的文字是一个有序数组 blocks：
//   文字条目 {id, name, content, enabled}：都当 system 文字；关掉的、内容空的不出字（空内容的条目在别的应用里当「分节标题」用，保留成列表里的一行）。
//   占位 {id, marker}：程序在这里放东西，各恰好一个、不能删、不能改内容，可以上下移动：
//     profile  「角色与资料」：世界书（位置 0–3 的条目）；预设里【没有】id 'sys' 那条时，还在最前面放一段出厂的角色介绍（私聊 = DEFAULT_SYSTEM 过宏；群聊 = 群开头那段）
//     rules    「程序规则」：搜图规则、日历 / 换头像 / 转账 / 外卖 / 群成员 / 朋友圈的固定规则、表情提示（受 PhoneRecord.rules 开关管）
//     history  「聊天记录」：它【前面】的东西拼成第一条 system；【后面】的拼进最后一条 system 的最前面（平时 / 自动请求一模一样）
// 为什么是三个占位（而不是一个）：改造前第一条 system 的真实顺序是
//   system 文字 → traits → 世界书 → format → 搜图规则 → 固定规则 → 表情提示
// 用户文字（format）夹在两段程序内容之间，要让迁移后的默认预设逐字节不变，就得在 format 前后各放一个占位。
// 三个固定 id 的文字条目有额外的意义（只在群聊里）：'sys' 的位置放群开头那段（群名、成员、成员描述、我），'format' 的位置放群的格式说明（每行「名字：内容」）——
//   和改造前一样，这两条的内容和开关在群聊里都不起作用；'traits' 在群里原样（不过宏，改造前就是这样），别的条目在群里也过宏（{{char}} = 成员名字用顿号连起来）。
export const BLOCK_MARKERS = Object.freeze(['profile', 'rules', 'history']);
/** 占位的固定 id（存下来的占位 id 不认，一律换成这个；文字条目不能用这几个 id） */
export const MARKER_IDS = Object.freeze({ profile: 'm-profile', rules: 'm-rules', history: 'm-history' });
/** 界面上占位那一行显示的字 */
export const MARKER_LABELS = Object.freeze({ profile: '角色与资料（程序填）', rules: '程序规则（程序填）', history: '聊天记录从这里开始' });
/** 三个固定 id 的文字条目（出厂的那三段；迁移旧的 system / traits / format 也变成它们） */
export const FIXED_BLOCKS = Object.freeze({ sys: '开头设定', traits: '性子和习惯', format: '怎么回' });
/** 固定 id → 出厂文字（恢复出厂、导入时补「怎么回」用） */
export const DEFAULT_BLOCK_TEXT = Object.freeze({ sys: DEFAULT_SYSTEM, traits: DEFAULT_TRAITS, format: DEFAULT_FORMAT });
/** 固定 id → 以前出过厂的原文（存下来的那条内容【恰好等于】其中之一 = 没改过，读入时换成现在的出厂文字；改过一个字都原样不动）。以后改出厂文案：把旧原文加进这里 */
const LEGACY_BLOCK_TEXT = Object.freeze({ sys: LEGACY_SYSTEMS, format: LEGACY_FORMATS });
/** 上限：一套最多几条（含占位）、一条内容最多多少字（按 UTF-16 长度截）、名字最长多少字 */
export const BLOCKS_MAX = 300;
export const BLOCK_TEXT_MAX = 100000;
export const BLOCK_NAME_MAX = 80;

/** 旧的三格文字 → 条目（顺序见上面「为什么是三个占位」）。空的旧格也生成条目：空内容不出字，和改造前「空格不拼」一样；群聊里 'sys' / 'format' 的位置照样要在 */
export function blocksFromTexts({ system, traits, format }) {
    return [
        { id: 'sys', name: FIXED_BLOCKS.sys, content: system, enabled: true },
        { id: 'traits', name: FIXED_BLOCKS.traits, content: traits, enabled: true },
        { id: MARKER_IDS.profile, marker: 'profile' },
        { id: 'format', name: FIXED_BLOCKS.format, content: format, enabled: true },
        { id: MARKER_IDS.rules, marker: 'rules' },
        { id: MARKER_IDS.history, marker: 'history' },
    ];
}

/** 出厂的「去八股」（2026-12-31）：普通文字条目，默认开，用户能关能改；排在「怎么回」后面、「程序规则」前面（程序标记的规则仍在它后面） */
export const DEFAULT_NOCLICHE = [
    '像真人在手机上发消息，避开套路：',
    '- 不用书面腔，不用「不是……而是……」这类句式，不排比、不抒情、不打比方。',
    '- 不要每条都工整完整，不要每次都以提问或关心收尾，不要总结对方刚说的话再回应。',
    '- 不反复用同样的开头、语气词和口头禅，不每句都带省略号或波浪号。',
    '- 想到什么说什么，可以短、可以只回半句、可以跑题。',
].join('\n');

/** 加「去八股」之前的出厂条目（旧三格迁移出来的也是这个形状） */
const blocksBeforeNoCliche = () => blocksFromTexts({ system: DEFAULT_SYSTEM, traits: DEFAULT_TRAITS, format: DEFAULT_FORMAT });
/**
 * 这个时间以后存下的默认预设不再补「去八股」：加它之后存的，里面没有这条 = 用户自己删的，不能每次读入又塞回去。
 * （不用新字段：看本来就有的 updatedAt；没有 updatedAt 的 = 很早的数据。）
 */
const NOCLICHE_SINCE = '2027-01-01T04:54:00.000Z';

/** 出厂的 blocks（每次新造一份，可以改） */
export const defaultBlocks = () => {
    const blocks = blocksBeforeNoCliche();
    blocks.splice(blocks.findIndex(b => b.marker === 'rules'), 0, { id: 'nocliche', name: '去八股', content: DEFAULT_NOCLICHE, enabled: true });
    return blocks;
};

/** 条目名：压成一行、去首尾空白、最长 BLOCK_NAME_MAX 字（按码点） */
export function cleanBlockName(v) {
    if (typeof v !== 'string') return '';
    return Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, BLOCK_NAME_MAX).join('').trim();
}

/** 固定 id 的条目内容恰好是旧出厂原文 → 换成现在的出厂文字 */
const unLegacy = (id, text) => (LEGACY_BLOCK_TEXT[id]?.includes(text) ? DEFAULT_BLOCK_TEXT[id] : text);

/**
 * blocks 的规范化（容错，不抛）：不是数组 / 一项能用的都没有 → null（调用方退回旧字段迁移或出厂）。
 * 文字条目：id 不是非空字符串 / 重复 / 撞了占位 id → 换一个不撞的（'b1'、'b2'…）；name 清洗（固定 id 空名 = 出厂名）；content 不是字符串 = ''、超长截掉；enabled 不是布尔 = true。
 * 占位：不认识的丢掉；重复的只留第一个；缺的补上：history 补在最后、rules 补在 history 前、profile 补在 rules 前。条目数超过 BLOCKS_MAX 的后面丢掉（补占位不受限）。
 */
function normalizeBlocks(raw) {
    if (!Array.isArray(raw)) return null;
    const rawIds = new Set(raw.filter(b => isObj(b) && isNonEmptyStr(b.id)).map(b => b.id));
    const markerIds = new Set(Object.values(MARKER_IDS));
    const used = new Set(), seen = new Set();
    let k = 0;
    const freshId = () => { let id; do id = `b${++k}`; while (rawIds.has(id) || used.has(id) || markerIds.has(id)); return id; };
    const out = [];
    for (const b of raw) {
        if (!isObj(b)) continue;
        if (b.marker !== undefined && b.marker !== false) {
            if (!BLOCK_MARKERS.includes(b.marker) || seen.has(b.marker)) continue;
            if (out.length >= BLOCKS_MAX) continue;
            seen.add(b.marker);
            out.push({ id: MARKER_IDS[b.marker], marker: b.marker });
            continue;
        }
        if (out.length >= BLOCKS_MAX) continue;
        let id = isNonEmptyStr(b.id) ? b.id.slice(0, 64) : '';
        if (!id || used.has(id) || markerIds.has(id)) id = freshId();
        used.add(id);
        const content = isStr(b.content) ? b.content.slice(0, BLOCK_TEXT_MAX) : '';
        out.push({ id, name: cleanBlockName(b.name) || FIXED_BLOCKS[id] || '', content: unLegacy(id, content), enabled: typeof b.enabled === 'boolean' ? b.enabled : true });
    }
    if (!out.length) return null;
    if (!seen.has('history')) out.push({ id: MARKER_IDS.history, marker: 'history' });
    if (!seen.has('rules')) out.splice(out.findIndex(b => b.marker === 'history'), 0, { id: MARKER_IDS.rules, marker: 'rules' });
    if (!seen.has('profile')) out.splice(out.findIndex(b => b.marker === 'rules'), 0, { id: MARKER_IDS.profile, marker: 'profile' });
    return out;
}

/** 旧形状的三格文字（改造前 normalizeChatPreset 的规则原样：不是字符串 = 出厂；system / format 恰好是旧出厂原文 = 换新出厂；traits 空串 = 用户清空了，尊重） */
function oldTexts(p) {
    return {
        system: isStr(p.system) && !LEGACY_SYSTEMS.includes(p.system) ? p.system : DEFAULT_SYSTEM,
        traits: isStr(p.traits) ? p.traits : DEFAULT_TRAITS,
        format: isStr(p.format) && !LEGACY_FORMATS.includes(p.format) ? p.format : DEFAULT_FORMAT,
    };
}
/** 预设里某个文字条目的内容（id 不在 = undefined）。测试和老代码按 id 取文字用 */
export const blockText = (preset, id) => preset?.blocks?.find(b => b.id === id && !b.marker)?.content;

/**
 * 改预设里某个文字条目的内容，返回改过的新预设（不动原对象；id 不在 = 原样拷贝一份）。
 * 要改「开头设定 / 性子和习惯 / 怎么回」就用它（id：sys / traits / format）——别往预设上写旧字段 system / traits / format：有 blocks 时旧字段一律被忽略。
 */
export function setBlockText(preset, id, text) {
    const out = structuredClone(preset);
    const b = out?.blocks?.find(x => x.id === id && !x.marker);
    if (b) b.content = String(text ?? '');
    return out;
}

/** 内置默认预设（见 types.js ChatPreset 下面的原文）。冻结，不要原地改它（builtinPreset() 给可以改的拷贝） */
export const DEFAULT_CHAT_PRESET = Object.freeze({
    id: DEFAULT_PRESET_ID,
    name: DEFAULT_PRESET_NAME,
    createdAt: '',
    updatedAt: '',
    blocks: Object.freeze(defaultBlocks().map(b => Object.freeze(b))),
    maxBubbles: PRESET_NUMBERS.maxBubbles.def,
    history: PRESET_NUMBERS.history.def,
    contextTokens: PRESET_NUMBERS.contextTokens.def,
    timeHint: true,
    params: Object.freeze({ temperature: 0.9, max_tokens: DEFAULT_REPLY_TOKENS }),
});

// 以后加的字段（现在不做，读到就原样保留——keepUnknown）：
//   memory：手机聊天的外置记忆（用户的想法：复用 RP 那套，改成「每 10 轮对话压一段」，大概 {enabled, every: 10}）；
//   proactive / moments / group：主动消息、朋友圈、拉群
// stickers / webImage / webPage / rules（2026-12-05 搬到 PhoneRecord.rules）：预设上读到就丢，不当未知字段保留（搬家在 normalizePhoneRecord 里做）
// system / traits / format（2026-12-08 换成 blocks）：读入时迁移成条目，之后不再写
const PRESET_KNOWN = new Set(['id', 'name', 'createdAt', 'updatedAt', 'blocks', 'system', 'traits', 'format', 'maxBubbles', 'history', 'contextTokens', 'timeHint', 'params',
    'stickers', 'webImage', 'webPage', 'rules',
    'stickerHint' /* 已废弃：读到就丢，不当未知字段保留（表情提示现在是固定文字 STICKER_HINT） */]);
/** 预设的「正文」字段（导出文件里只带这些；也是「编辑器」能改的全部）。条目 + 数字 + 一个开关 + 采样参数，没有任何连接信息 */
export const PRESET_BODY_KEYS = Object.freeze(['blocks', 'maxBubbles', 'history', 'contextTokens', 'timeHint', 'params']);
/** 旧形状（2026-12-08 以前）的三格文字：只在【输入】时认（旧的导出文件 version 1、旧备份、旧的调用），规范化时迁移成条目，规范化后的预设上不再有 */
export const PRESET_LEGACY_TEXT_KEYS = Object.freeze(['system', 'traits', 'format']);

/** 数字字段：不是有限数 = 默认值；有小数的取整；超范围夹回来 */
function clampInt(v, { min, max, def, nullable }) {
    if (v === null && nullable) return null;
    if (typeof v !== 'number' || !Number.isFinite(v)) return def;
    return Math.min(max, Math.max(min, Math.round(v)));
}

/**
 * 一个聊天预设的规范化（读档、恢复、导入都走）。不是对象 / 没有字符串 id → null（丢掉）。
 * 字符串字段不是字符串 → 默认值；数字夹到范围；开关不是布尔 → 默认值；params 过 pickParams（白名单，和 RP 的采样参数同一份规则）。
 * 存的是完整的一份：缺的字段补齐（所以以后默认值改了，已经存下来的预设不会跟着变——它们是用户「那时候存下的样子」）。
 * @returns {import('./types.js').ChatPreset|null}
 */
export function normalizeChatPreset(p) {
    if (!isObj(p) || !isNonEmptyStr(p.id)) return null;
    const d = DEFAULT_CHAT_PRESET;
    // 条目（2026-12-08）：有能用的 blocks 就一律以它为准，旧的三格文字（system / traits / format）忽略、不保留；
    // 没有能用的 blocks（旧形状 / 坏了）→ 才按旧的三格文字迁移（缺的格 = 出厂文字，所以什么都没写 = 出厂 blocks）。迁移是幂等的。
    // 【不能让旧字段覆盖 blocks】同一浏览器里还没更新的旧版本页面（主屏幕应用、后台标签页）写一次 'phone' 记录，它的规范化会给预设
    // 补上【出厂的】三格文字、并原样留着它不认识的 blocks；要是这里再把旧字段写进条目，用户在新界面改过的内容就被静默换回出厂文字。
    let blocks = normalizeBlocks(p.blocks);
    if (!blocks) blocks = PRESET_LEGACY_TEXT_KEYS.some(k => isStr(p[k])) ? blocksFromTexts(oldTexts(p)) : defaultBlocks();
    // 改过别的（气泡数、温度……）但条目还是旧出厂原样的默认预设 → 跟着换成带「去八股」的新出厂（同 LEGACY_* 的意思，只是这回比的是整组条目）
    if (p.id === DEFAULT_PRESET_ID && !(isStr(p.updatedAt) && p.updatedAt >= NOCLICHE_SINCE)
        && JSON.stringify(blocks) === JSON.stringify(blocksBeforeNoCliche())) blocks = defaultBlocks();
    const out = {
        id: p.id,
        name: isStr(p.name) && p.name.trim() ? p.name.trim() : (p.id === DEFAULT_PRESET_ID ? DEFAULT_PRESET_NAME : '未命名聊天预设'),
        createdAt: isStr(p.createdAt) ? p.createdAt : '',
        updatedAt: isStr(p.updatedAt) ? p.updatedAt : '',
        blocks,
        maxBubbles: clampInt(p.maxBubbles, PRESET_NUMBERS.maxBubbles),
        history: clampInt(p.history, PRESET_NUMBERS.history),
        contextTokens: p.contextTokens === LEGACY_CONTEXT_TOKENS ? PRESET_NUMBERS.contextTokens.def : clampInt(p.contextTokens, PRESET_NUMBERS.contextTokens),
        timeHint: typeof p.timeHint === 'boolean' ? p.timeHint : d.timeHint,
        // params 缺了 = 默认那份；给了就以给的为准（用户删掉温度 = 让接口用它自己的默认，这是允许的）
        params: isObj(p.params) ? pickParams(p.params) : { ...d.params },
    };
    // 不认识的字段原样保留，但酒馆的连接信息（反代地址 / 密码、凭据类字段名，清单见 preset-sanitize.js）一律不留：
    // 手改的 / 别人给的备份里带着它们，存下来再随导出带走就泄露了（和 RP 预设同一条规矩，复用同一份清单）
    const kept = keepUnknown({}, p, PRESET_KNOWN);
    for (const k of Object.keys(kept)) if (!isSensitivePresetField(k)) out[k] = kept[k];
    return out;
}

/**
 * 预设列表的规范化：不是数组 = []；坏的丢掉；id 重复的后一个换新 id（newId 由调用方给）。
 * @param {any} list
 * @param {{newId: () => string, normalize?: (p: any) => Object|null}} deps   normalize：一套怎么规范化（书评预设库传 normalizeBookPreset）
 */
export function normalizeChatPresets(list, { newId, normalize = normalizeChatPreset }) {
    if (!Array.isArray(list)) return [];
    const out = [], ids = new Set();
    for (const raw of list) {
        const p = normalize(raw);
        if (!p) continue;
        if (ids.has(p.id)) { let id = newId(); while (ids.has(id)) id = newId(); p.id = id; }
        ids.add(p.id);
        out.push(p);
    }
    return out;
}

/** 这个 id 指得到一套预设吗：'default' 永远「在」（没存过就是内置那份），别的要库里真有 */
const presetExists = (record, id) => id === DEFAULT_PRESET_ID
    || (isNonEmptyStr(id) && (Array.isArray(record?.presets) ? record.presets : []).some(p => p?.id === id));

/**
 * 默认的聊天预设 id（没单独选过预设的会话用它）。2026-12-30 起分两个（types.js「补记：聊天预设分私聊默认和群聊默认」）：
 *   私聊默认 = PhoneRecord.defaultPresetId（字段名没改，以前叫「全局默认」；不写 = 'default'）；
 *   群聊默认 = PhoneRecord.groupDefaultPresetId，不写 = 跟私聊默认（所以从没设过的人和以前完全一样）。
 * 指向的预设不在了 = 当作没写。
 * @param {Object|null} record
 * @param {boolean} [group]   要群聊的默认吗（phone-kind.js isGroupChat(会话或目录条目)）；没有会话语境 = 私聊默认
 */
export function globalPresetId(record, group = false) {
    if (group && presetExists(record, record?.groupDefaultPresetId)) return record.groupDefaultPresetId;
    return presetExists(record, record?.defaultPresetId) ? record.defaultPresetId : DEFAULT_PRESET_ID;
}

/**
 * 一个会话实际用哪套预设的 id：会话的 presetId（在库里 / 是 'default'）→ 这一种会话的默认（globalPresetId）→ 'default'。
 * 指向的预设不在了 = 当作没写（跟默认）。
 * @param {boolean} [group]   这个会话是群聊吗。【有会话的地方都要传】，漏了群聊就会拿到私聊的默认
 */
export function effectivePresetId(record, presetId, group = false) {
    return presetExists(record, presetId) ? presetId : globalPresetId(record, group);
}

/**
 * 一个会话实际用哪份预设（presetId = 会话上的 presetId；不写 = 这一种会话的默认）。解析链见 effectivePresetId。
 * 同一个会话的平时请求和各种自动请求都经 phone-gen.js phonePromptFor 走这里，拿到的是同一套（第一条 system 逐字节一致，提示缓存才中）。
 * missing：会话上写了 presetId 但那套已经不在了（当作没写，只是告诉调用方一声）。'default'：存下来的那份，没有就是内置常量的一份拷贝。
 * @param {{presets?: any[], defaultPresetId?: string}|null} record   PhoneRecord（规范化过的）
 * @param {string|undefined} presetId
 * @param {boolean} [group]   这个会话是群聊吗
 * @returns {{preset: import('./types.js').ChatPreset, id: string, missing: boolean}}
 */
export function resolvePreset(record, presetId, group = false) {
    const list = Array.isArray(record?.presets) ? record.presets : [];
    const id = effectivePresetId(record, presetId, group);
    const hit = list.find(p => p?.id === id);
    const preset = (hit && normalizeChatPreset(hit)) || builtinPreset();
    return { preset, id, missing: isNonEmptyStr(presetId) && presetId !== id };
}

/**
 * 这个会话「跟随现实时间」吗（2026-12-15，聊天预设 timeHint 的新含义，契约见 types.js「补记：跟随现实时间」）。
 * = 它实际用的那套预设（解析链同 resolvePreset：会话的 presetId → 私聊 / 群聊各自的默认 → 'default'）的 timeHint 不是 false。
 * 关着时：发给模型的不带任何现实时间、不教约定规则；主动消息和日历到点对这个会话不自己发（phone-gen.js sessionAutoBlocked）；聊天室和列表上不显示时间。
 * session 可以是会话本身，也可以是会话目录里的条目（两者都带 presetId 和 group）——列表画每一行时不用把会话整条读出来。
 * 为什么不直接 resolvePreset(...).preset.timeHint：那个会把整套预设规范化一遍（条目可能有几十条），画列表时每行都做一遍太浪费；
 * 这里只看一个字段，结果和它一样（normalizeChatPreset 里 timeHint「不是布尔 = 默认 true」，所以只有存着 false 才算关；'default' 没存过 = 内置那份 = 开）。
 * @param {Object|null} record   PhoneRecord（规范化过的）
 * @param {{presetId?: string}|null} session
 */
export function followsRealTime(record, session) {
    const id = effectivePresetId(record, session?.presetId, isGroupChat(session));
    const hit = (Array.isArray(record?.presets) ? record.presets : []).find(p => p?.id === id);
    return hit?.timeHint !== false;
}

/**
 * 预设库（界面列表用）：'default' 永远在第一个（没存过就是内置那份的拷贝），其余按存的顺序。都是规范化过的新对象。
 * @returns {import('./types.js').ChatPreset[]}
 */
export function presetLibrary(record) {
    const list = Array.isArray(record?.presets) ? record.presets : [];
    const def = list.find(p => p?.id === DEFAULT_PRESET_ID);
    return [(def && normalizeChatPreset(def)) || builtinPreset(), ...list.filter(p => p?.id !== DEFAULT_PRESET_ID).map(p => normalizeChatPreset(p)).filter(Boolean)];
}

/** 内置默认的一份可以改的拷贝（params 也拷一份） */
export const builtinPreset = () => ({ ...DEFAULT_CHAT_PRESET, blocks: DEFAULT_CHAT_PRESET.blocks.map(b => ({ ...b })), params: { ...DEFAULT_CHAT_PRESET.params } });

// ─────────── 书评预设库（2026-12-30，types.js「补记：读书评论」的「书评预设库」） ───────────
// 每套的本体是【酒馆预设的原格式】，形状和 RP 预设库里的一条记录一样（PresetRecord：{id, name, preset, createdAt, updatedAt}），
// 所以展示和修改直接用 RP「预设」页那套界面（ui/tab-preset.js renderPresetPage）；和 RP、聊天预设各存各的（PhoneRecord.bookPresets / bookPresetId）。
// 书评用不到的（占位、正则、预填充、上下文上限……）照原样留着，发请求时才挑要用的（reading-presets.js bookPresetForRequest）。

export const DEFAULT_BOOK_PRESET_NAME = '默认书评预设';

/** 内置的「默认书评预设」（文字在 reading-comments.js）：每次新造一份，可以改 */
export const builtinBookPreset = () => ({ id: DEFAULT_PRESET_ID, name: DEFAULT_BOOK_PRESET_NAME, createdAt: '', updatedAt: '', preset: {
    ...DEFAULT_BOOK_PARAMS,
    prompts: DEFAULT_BOOK_BLOCKS.map(b => ({ identifier: b.id, name: b.name, system_prompt: false, role: 'system', content: b.content, marker: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false })),
    prompt_order: [{ character_id: 100001, order: DEFAULT_BOOK_BLOCKS.map(b => ({ identifier: b.id, enabled: true })) }],
} });

/**
 * 酒馆预设本体的清洗：cleanPresetBody（去掉反代地址 / 密码等连接信息、校正正则）+ 保证界面和发请求能放心读的形状——
 * prompts 是有 identifier 的对象，prompt_order 至少有一份列表；没有列表（只有条目的文件）= 按条目自己的顺序全放进去。不改输入。
 */
function cleanBookPresetBody(body) {
    const b = cleanPresetBody(body).preset;
    const prompts = (Array.isArray(b.prompts) ? b.prompts : []).filter(x => isObj(x) && isNonEmptyStr(x.identifier));
    const lists = (Array.isArray(b.prompt_order) ? b.prompt_order : []).filter(o => isObj(o) && Array.isArray(o.order))
        .map(o => ({ ...o, order: o.order.filter(e => isObj(e) && isNonEmptyStr(e.identifier)) }));
    return { ...b, prompts, prompt_order: lists.length ? lists : [{ character_id: 100001, order: prompts.map(x => ({ identifier: x.identifier, enabled: x.enabled !== false })) }] };
}

/**
 * 一套书评预设的规范化（读档、保存、恢复、导入都走，所以连接信息存不下来、也就不会随导出 / 备份 / 镜像带走）。
 * 不是对象 / 没有 id / 没有本体 → null。记录上只留这五个字段。
 */
export function normalizeBookPreset(p) {
    if (!isObj(p) || !isNonEmptyStr(p.id) || !isObj(p.preset)) return null;
    return {
        id: p.id,
        name: isStr(p.name) && p.name.trim() ? p.name.trim() : (p.id === DEFAULT_PRESET_ID ? DEFAULT_BOOK_PRESET_NAME : '未命名书评预设'),
        createdAt: isStr(p.createdAt) ? p.createdAt : '',
        updatedAt: isStr(p.updatedAt) ? p.updatedAt : '',
        preset: cleanBookPresetBody(p.preset),
    };
}

/** 书评预设库（界面列表用）：'default' 永远在第一个（没存过就是内置那份的拷贝），其余按存的顺序 */
export function bookPresetLibrary(record) {
    const list = (Array.isArray(record?.bookPresets) ? record.bookPresets : []).map(normalizeBookPreset).filter(Boolean);
    return [list.find(p => p.id === DEFAULT_PRESET_ID) ?? builtinBookPreset(), ...list.filter(p => p.id !== DEFAULT_PRESET_ID)];
}
/** 选中的那套书评预设（所有书、所有角色共用）；没选过 / 指着的不在了 = 默认那套 */
export const resolveBookPreset = record => { const lib = bookPresetLibrary(record); return lib.find(p => p.id === record?.bookPresetId) ?? lib[0]; };
export const bookPresetId = record => resolveBookPreset(record).id;

// ═══════════════════════════ 表情库、图片 ═══════════════════════════

export const STICKER_NAME_MAX = 40;
export const MAX_STICKERS = 500;
/** 表情上传时的尺寸规则：静态图长边超过 512 缩到 512 存 PNG（留透明）；动图（GIF、动态 WebP）原样；原样存的超过 1 MB 拒收 */
export const STICKER_MAX_SIDE = 512;
export const STICKER_MAX_BYTES = 1024 * 1024;
/** 壁纸：静态图长边超过 2048 缩到 2048、存 JPEG（质量 0.85）；动图（GIF、动态 WebP）原样存、超过 15 MB 拒收（用户定的：壁纸可以是动图） */
export const WALLPAPER_MAX_SIDE = 2048;
export const WALLPAPER_JPEG_QUALITY = 0.85;
export const WALLPAPER_ANIMATED_MAX_BYTES = 15 * 1024 * 1024;   // 2026-12-14 由 5 MB 放宽到 15 MB（用户要用大一点的动图壁纸）
/** 静态图原样存时的上限（没超过尺寸、不用缩的那种）：防止一张几十 MB 的 PNG 原样进库、进备份 */
export const WALLPAPER_STATIC_MAX_BYTES = 8 * 1024 * 1024;
/**
 * 聊天里发的图片（2026-11-29，kind 'photo'）：静态图长边超过 1536 缩到 1536 存 JPEG（质量 0.85）；不超过 1536 但大于 1.5 MB 的同尺寸重新存成 JPEG；
 * 动图原样、最多 3 MB。为什么是 1536：常见的看图模型会把大图自己缩到 1500～2000 左右再看，发更大的只多花流量和存储；
 * 为什么动图只给 3 MB：图要整张 base64 进请求体，有的上游单张图片上限是 5 MB（编码后还要再大三分之一）。
 */
export const PHOTO_MAX_SIDE = 1536;
export const PHOTO_JPEG_QUALITY = 0.85;
export const PHOTO_STATIC_KEEP_BYTES = 1.5 * 1024 * 1024;
export const PHOTO_ANIMATED_MAX_BYTES = 3 * 1024 * 1024;
/**
 * RP 页按角色卡的背景图（2026-12-31，kind 'cardbg'）：静态图一律重压成 JPEG（长边超过 2048 先缩到 2048，不超过也重压，不原样存 PNG，透明处垫图片自己的平均色）；动图（GIF、动态 WebP、APNG）原样、最多 5 MB。
 * 为什么比壁纸严：壁纸只有三张，这个每张卡都能有一张，全都进整体备份；原样存很快就把备份撑过恢复时的上限（backup-gzip.js MAX_UNPACKED_BYTES）。
 */
export const CARDBG_ANIMATED_MAX_BYTES = 5 * 1024 * 1024;

/**
 * 这张图是不是动图（看文件头，不靠扩展名）。
 *   GIF：一律当动图处理——单帧 GIF 也原样存，体积本来就小；要分辨单帧多帧得把整个文件解析一遍，不值得。
 *   WebP：RIFF....WEBP，第一个块是 VP8X 且标志字节里有「动画」位（0x02），或者文件里有 ANIM 块。
 *   别的（PNG、JPEG……）：不是。APNG（动的 PNG）不认：浏览器缩放时只取第一帧，和静态 PNG 一样处理（不常见，代价是它会变成不动的）。
 * @param {Uint8Array} bytes
 */
export function isAnimatedImage(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false;
    const ascii = (at, n) => String.fromCharCode(...bytes.subarray(at, at + n));
    if (ascii(0, 4) === 'GIF8') return true;
    if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP') return false;
    if (bytes.length >= 21 && ascii(12, 4) === 'VP8X' && (bytes[20] & 0x02)) return true;
    // 兜底：在前 64 KB 里找 ANIM 块（VP8X 标志写错的文件）
    const end = Math.min(bytes.length - 4, 65536);
    for (let i = 12; i < end; i++) if (bytes[i] === 0x41 && bytes[i + 1] === 0x4e && bytes[i + 2] === 0x49 && bytes[i + 3] === 0x4d) return true;
    return false;
}

/**
 * 是不是会动的 PNG（APNG）：PNG 的块一个接一个（4 字节长度、4 字节类型、内容、4 字节校验），规范要求 acTL 块在第一个 IDAT 之前。
 * 只看给进来的开头这一段的块头，截断了 / 不是 PNG = false，不抛错。
 * 单独一个函数、不并进 isAnimatedImage：现在只有角色卡背景图（kind 'cardbg'）认它，表情 / 壁纸 / 头像照旧当静态图处理。
 * @param {Uint8Array} bytes
 */
export function isAnimatedPng(bytes) {
    if (!(bytes instanceof Uint8Array) || ![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => bytes[i] === v)) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 8; at + 8 <= bytes.length; at += 12 + view.getUint32(at)) {
        const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
        if (type === 'acTL') return true;
        if (type === 'IDAT') return false;
    }
    return false;
}

/**
 * 上传一张图要怎么处理（纯函数：界面先读出字节、量出宽高，按这里的结论去缩放 / 原样存 / 拒收）。
 *   kind 'sticker'：动图原样（超过 1 MB 拒收）；静态图长边 ≤ 512 原样（超过 1 MB 拒收），超过就缩到 512、存 PNG。
 *   kind 'avatar'（个人头像，2026-11-29）：和表情完全一样（头像显示得比表情还小，512 足够；PNG 留透明）。
 *   kind 'wallpaper'：动图原样（超过 15 MB 拒收）；静态图长边 ≤ 2048 原样（超过 8 MB 拒收），超过就缩到 2048、存 JPEG。三个壁纸位置都用它。
 *   kind 'photo'（聊天里发的图片，2026-11-29）：动图原样（超过 3 MB 拒收）；静态图长边超过 1536 缩到 1536 存 JPEG；不超过 1536 但大于 1.5 MB 的
 *     同尺寸重新存成 JPEG（action 'resize'，w / h 不变）；其余原样。静态图不拒收（再大的照片缩完也就几百 KB）。
 *   kind 'cardbg'（RP 页角色卡的背景图，2026-12-31）：动图原样（超过 5 MB 拒收）；静态图一律重新存成 JPEG，长边超过 2048 的先缩到 2048。
 *   不认识的类型（不是 png / jpeg / webp / gif，比如视频、SVG）拒收。
 * @param {{kind: 'sticker'|'avatar'|'wallpaper'|'photo'|'cardbg', type: string, bytes: number, w: number, h: number, animated: boolean}} f   type 是文件的 MIME，bytes 是字节数
 * @returns {{action: 'keep'} | {action: 'resize', w: number, h: number, type: 'image/png'|'image/jpeg', quality?: number} | {action: 'reject', reason: string}}
 */
export function imagePlan({ kind, type, bytes, w, h, animated }) {
    if (!IMAGE_TYPES.includes(type)) return { action: 'reject', reason: '只能用 PNG、JPEG、WebP、GIF 图片' };
    if (kind === 'photo') return photoPlan({ bytes, w, h, animated });
    if (kind === 'cardbg') return cardBgPlan({ bytes, w, h, animated });
    // 「小图」规则：表情和头像共用（尺寸上限 512、1 MB、缩了存 PNG）
    const sticker = kind === 'sticker' || kind === 'avatar';
    const what = kind === 'avatar' ? '头像' : '表情';
    const mb = n => `${Math.round(n / 1024 / 1024 * 10) / 10} MB`;
    if (animated) {
        const cap = sticker ? STICKER_MAX_BYTES : WALLPAPER_ANIMATED_MAX_BYTES;
        return bytes > cap ? { action: 'reject', reason: `动图太大了（${mb(bytes)}），${sticker ? what : '动图壁纸'}最多 ${mb(cap)}` } : { action: 'keep' };
    }
    const side = sticker ? STICKER_MAX_SIDE : WALLPAPER_MAX_SIDE;
    const long = Math.max(w || 0, h || 0);
    if (long > side) {
        const s = side / long;
        return { action: 'resize', w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)),
            ...(sticker ? { type: 'image/png' } : { type: 'image/jpeg', quality: WALLPAPER_JPEG_QUALITY }) };
    }
    const cap = sticker ? STICKER_MAX_BYTES : WALLPAPER_STATIC_MAX_BYTES;
    return bytes > cap ? { action: 'reject', reason: `图片太大了（${mb(bytes)}），最多 ${mb(cap)}` } : { action: 'keep' };
}

/** imagePlan 的 'photo' 分支（规则见 PHOTO_MAX_SIDE 的说明） */
function photoPlan({ bytes, w, h, animated }) {
    const mb = n => `${Math.round(n / 1024 / 1024 * 10) / 10} MB`;
    if (animated) return bytes > PHOTO_ANIMATED_MAX_BYTES ? { action: 'reject', reason: `动图太大了（${mb(bytes)}），聊天里的动图最多 ${mb(PHOTO_ANIMATED_MAX_BYTES)}` } : { action: 'keep' };
    const long = Math.max(w || 0, h || 0);
    const jpeg = { type: 'image/jpeg', quality: PHOTO_JPEG_QUALITY };
    if (long > PHOTO_MAX_SIDE) {
        const s = PHOTO_MAX_SIDE / long;
        return { action: 'resize', w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)), ...jpeg };
    }
    // 尺寸不大、文件却大（未压缩的 PNG、高质量 JPEG）：同尺寸重新存一遍 JPEG。量不出尺寸（w / h 是 0）时只能原样
    if (bytes > PHOTO_STATIC_KEEP_BYTES && w > 0 && h > 0) return { action: 'resize', w, h, ...jpeg };
    return { action: 'keep' };
}

/** imagePlan 的 'cardbg' 分支（规则见 CARDBG_ANIMATED_MAX_BYTES 的说明） */
function cardBgPlan({ bytes, w, h, animated }) {
    const mb = n => `${Math.round(n / 1024 / 1024 * 10) / 10} MB`;
    if (animated) return bytes > CARDBG_ANIMATED_MAX_BYTES ? { action: 'reject', reason: `动图太大了（${mb(bytes)}），聊天背景的动图最多 ${mb(CARDBG_ANIMATED_MAX_BYTES)}` } : { action: 'keep' };
    const s = Math.min(1, WALLPAPER_MAX_SIDE / Math.max(w, h));
    return { action: 'resize', w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)), type: 'image/jpeg', quality: WALLPAPER_JPEG_QUALITY };
}

// 换行类字符（含 U+0085、U+2028、U+2029）。用 fromCharCode 拼，源码里不直接写看不见的字符（同 personas.js）
const LINE_BREAKS = new RegExp(`[\\r\\n\\v\\f${String.fromCharCode(0x85, 0x2028, 0x2029)}]+`, 'g');

/**
 * 表情名的规范化：去首尾空白、压成一行、去掉 [ ] : ：（它们是 [表情:名字] 标记本身的符号，留着会让模型写出来的标记切不开）、
 * 连续空白压成一个空格、最长 STICKER_NAME_MAX 字（按码点，emoji 不切开）。返回 '' = 不能用。
 */
export function cleanStickerName(v) {
    if (!isStr(v)) return '';
    const t = v.replace(LINE_BREAKS, ' ').replace(/[[\]:：]/g, '').replace(/\s+/g, ' ').trim();
    return Array.from(t).slice(0, STICKER_NAME_MAX).join('').trim();
}

/** 文件夹名最长多少字 */
export const FOLDER_NAME_MAX = 30;
/** 界面上「没有文件夹」的叫法；不能当文件夹名用（输入它 = 移出文件夹） */
export const NO_FOLDER_LABEL = '未分组';

/** 文件夹名：压成一行、去首尾空白、最长 FOLDER_NAME_MAX 字；空 / 不是字符串 / 恰好是「未分组」→ undefined（= 没有文件夹，不写这个键） */
export function cleanFolderName(v) {
    if (!isStr(v)) return undefined;
    const t = Array.from(v.replace(LINE_BREAKS, ' ').replace(/\s+/g, ' ').trim()).slice(0, FOLDER_NAME_MAX).join('').trim();
    return t && t !== NO_FOLDER_LABEL ? t : undefined;
}

// 'desc' 留在已知键里：旧数据里的描述（2026-12 起表情只留名字）读入时丢掉，不会被当成「不认识的字段」原样保留
const STICKER_KNOWN = new Set(['id', 'name', 'desc', 'folder', 'at', 'url']);

/** 表情链接最长多少字（防手改的数据塞巨大字符串） */
export const STICKER_URL_MAX = 2000;
/**
 * 表情的图片链接（2026-12，「名字:网址」列表导入不下载图片，只记链接）：只认 http(s)、去首尾空白、不含空白 / 引号 / 尖括号、不超 STICKER_URL_MAX。
 * 不合格 → undefined（= 没有链接，这个表情就是本机图）。
 */
export function cleanStickerUrl(v) {
    if (!isStr(v)) return undefined;
    const t = v.trim();
    return t.length <= STICKER_URL_MAX && /^https?:\/\/[^\s"'<>`\\]+$/i.test(t) ? t : undefined;
}

/**
 * 表情目录的规范化：不是数组 = []；不是对象、没有 id、名字规范化后空了 → 丢掉；id 重复的只留第一个；
 * 名字重复的后一个加「 (2)」（读档时只可能是手改的数据，宁可改名也不丢图）；最多 MAX_STICKERS 个。
 * @returns {import('./types.js').PhoneStickerMeta[]}
 */
export function normalizeStickers(list) {
    if (!Array.isArray(list)) return [];
    const out = [], ids = new Set();
    const nameFor = makeUniqueNamer([]);
    for (const s of list) {
        if (out.length >= MAX_STICKERS) break;
        if (!isObj(s) || !isNonEmptyStr(s.id) || ids.has(s.id)) continue;
        const name = cleanStickerName(s.name);
        if (!name) continue;
        ids.add(s.id);
        const e = { id: s.id, name: nameFor(name) };
        const folder = cleanFolderName(s.folder);
        if (folder !== undefined) e.folder = folder;
        const url = cleanStickerUrl(s.url);   // 有链接 = 图不在本机（没有 phoneimg:<id>）
        if (url !== undefined) e.url = url;
        e.at = typeof s.at === 'number' && Number.isFinite(s.at) ? s.at : 0;
        out.push(keepUnknown(e, s, STICKER_KNOWN));
    }
    return out;
}

/**
 * 按名字找表情：先完全相同，再「去空白、不分大小写」相同（模型常把名字写得多个空格、换个大小写）。找不到 = null。
 * phone-reply.js 切气泡、界面显示「没有 id 的表情气泡」都用它，规则只有这一份。
 * @param {{id: string, name: string}[]} stickers
 * @param {string} name
 */
export function findSticker(stickers, name) {
    if (!Array.isArray(stickers) || !isStr(name)) return null;
    const exact = stickers.find(s => s?.name === name);
    if (exact) return exact;
    const loose = x => String(x).replace(/\s+/g, '').toLowerCase();
    const want = loose(name);
    if (!want) return null;
    return stickers.find(s => isStr(s?.name) && loose(s.name) === want) ?? null;
}

/**
 * 上传一个表情（界面：图片已经处理好、写进 'phoneimg:<id>' 之前先调它拿到新目录）。
 * 名字撞了【拒绝】（用户自己起的名字，悄悄改成「 (2)」会让他以为是原来那个）；导入 / 恢复时撞名才加序号（uniqueStickerName）。
 * @returns {{list: import('./types.js').PhoneStickerMeta[], sticker?: import('./types.js').PhoneStickerMeta, error?: string}}
 */
export function addSticker(list, { id, name, folder, at, url }) {
    const cur = Array.isArray(list) ? list : [];
    const n = cleanStickerName(name);
    if (!n) return { list: cur, error: '表情要有个名字（不能只有符号）' };
    if (cur.length >= MAX_STICKERS) return { list: cur, error: `表情库最多 ${MAX_STICKERS} 个` };
    if (cur.some(s => s.name === n)) return { list: cur, error: `已经有一个叫「${n}」的表情了` };
    const s = { id, name: n };
    const f = cleanFolderName(folder);
    if (f !== undefined) s.folder = f;
    const u = cleanStickerUrl(url);
    if (u !== undefined) s.url = u;
    s.at = typeof at === 'number' ? at : 0;
    return { list: [...cur, s], sticker: s };
}

/**
 * 一批「名字 + 链接」一次加进目录（从列表导入，不下载图）。库里已有同名 / 已有同一个链接的跳过（dup，重复导入同一份列表时很常见）；
 * 同一批里撞到的同名加「 (2)」序号（renamed）；链接不合格 / 名字空了 / 库满了的跳过（skipped）。
 * @param {import('./types.js').PhoneStickerMeta[]} list
 * @param {{name: string, url: string, folder?: string}[]} items
 * @param {{newId: () => string, now: number}} deps
 * @returns {{list: Object[], added: number, dup: number, skipped: number, renamed: number}}
 */
export function addStickerLinks(list, items, { newId, now }) {
    const out = [...(Array.isArray(list) ? list : [])];
    const haveNames = new Set(out.map(s => s.name)), haveUrls = new Set(out.map(s => s.url).filter(Boolean));
    const nameFor = stickerNamer(out);
    let added = 0, dup = 0, skipped = 0, renamed = 0;
    for (const t of Array.isArray(items) ? items : []) {
        const url = isObj(t) ? cleanStickerUrl(t.url) : undefined, want = isObj(t) ? cleanStickerName(t.name) : '';
        if (url === undefined || !want) { skipped++; continue; }
        if (haveNames.has(want) || haveUrls.has(url)) { dup++; continue; }   // haveNames 只有导入前库里的名字：同一批里的同名走下面的加序号
        if (out.length >= MAX_STICKERS) { skipped++; continue; }
        const name = nameFor(want);
        if (name !== want) renamed++;
        const s = { id: newId(), name };
        const folder = cleanFolderName(t.folder);
        if (folder !== undefined) s.folder = folder;
        s.url = url;
        s.at = now;
        out.push(s);
        haveUrls.add(url);
        added++;
    }
    return { list: out, added, dup, skipped, renamed };
}

/** 改名（撞名拒绝）。id 不存在：原样返回、带 error */
export function renameSticker(list, id, name) {
    const cur = Array.isArray(list) ? list : [];
    const i = cur.findIndex(s => s.id === id);
    if (i < 0) return { list: cur, error: '没有这个表情' };
    const n = cleanStickerName(name);
    if (!n) return { list: cur, error: '表情要有个名字（不能只有符号）' };
    if (cur.some((s, k) => k !== i && s.name === n)) return { list: cur, error: `已经有一个叫「${n}」的表情了` };
    const out = [...cur];
    out[i] = { ...cur[i], name: n };
    return { list: out };
}

/** 把一批表情挪进文件夹（folder 空 / 「未分组」= 移出文件夹）。ids 里不存在的忽略；返回新数组 */
export function setStickersFolder(list, ids, folder) {
    const want = new Set(ids), f = cleanFolderName(folder);
    return (Array.isArray(list) ? list : []).map(s => {
        if (!want.has(s.id)) return s;
        const { folder: _old, ...rest } = s;
        return f === undefined ? rest : { ...rest, folder: f };
    });
}

/** 删一个（界面在同一个事务里把 'phoneimg:<id>' 也删掉） */
export const removeSticker = (list, id) => (Array.isArray(list) ? list.filter(s => s.id !== id) : []);
/** 删一批 */
export const removeStickers = (list, ids) => { const del = new Set(ids); return Array.isArray(list) ? list.filter(s => !del.has(s.id)) : []; };

/** 导入 / 恢复时起名：撞了加「 (2)」「 (3)」（和 RP 预设、世界书同一个起名函数）。返回一个起名函数，每起一个记进「已用」 */
export const stickerNamer = list => makeUniqueNamer((Array.isArray(list) ? list : []).map(s => s?.name).filter(isStr));

/** 认的图片类型（data URL 的 MIME） */
export const IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,[A-Za-z0-9+/]+={0,2}$/;

/**
 * 一张图（'phoneimg:<id>'）的规范化：不是对象、没有 id、dataUrl 不是这四种图片的 base64 data URL → null（坏图）。
 * w / h 不是正整数就去掉。
 * @returns {import('./types.js').PhoneImage|null}
 */
export function normalizeImage(v) {
    if (!isObj(v) || !isNonEmptyStr(v.id) || !isStr(v.dataUrl) || !DATA_URL.test(v.dataUrl)) return null;
    const out = { id: v.id, dataUrl: v.dataUrl };
    for (const k of ['w', 'h']) if (Number.isInteger(v[k]) && v[k] > 0) out[k] = v[k];
    return keepUnknown(out, v, new Set(['id', 'dataUrl', 'w', 'h']));
}

/** data URL 解码后大约多少字节（不真解码；界面显示「约 X MB」、检查 1 MB 上限用） */
export function dataUrlBytes(dataUrl) {
    if (!isStr(dataUrl)) return 0;
    const i = dataUrl.indexOf(',');
    const b64 = i < 0 ? '' : dataUrl.slice(i + 1);
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor(b64.length * 3 / 4) - pad);
}

// ═══════════════════════════ 'phone' 记录 ═══════════════════════════

// bookNotesLen（私聊带书评的字数，2026-12-30 删了）留在这个名单里：认识但不抄 = 旧记录里有的话读入时丢掉
const RECORD_KNOWN = new Set(['v', 'presets', 'stickers', 'wallpaper', 'profile', 'modelRef', 'lastPresetId', 'auto', 'autoUsage', 'rules', 'defaultPresetId', 'groupDefaultPresetId', 'memory', 'bookCtxLen', 'bookModelRef', 'bookBatch', 'bookNotesLen', 'bookPresets', 'bookPresetId', 'alter']);

/**
 * 'phone' 记录的规范化。不是对象 = null（还没有这条记录）。可选字段规范化后是空的就不写（没用过某个功能的人记录上没有那个键）。
 * v 不是 1 也照 1 读（契约：以后要整体换形状时才用它，现在不报错）。
 * @param {any} v
 * @param {{newId: () => string}} deps
 * @returns {import('./types.js').PhoneRecord|null}
 */
export function normalizePhoneRecord(v, { newId }) {
    if (!isObj(v)) return null;
    const out = { v: 1 };
    const presets = normalizeChatPresets(v.presets, { newId });
    if (presets.length) out.presets = presets;
    // 规则开关（2026-12-05 起是全局设置 rules）：记录上还没有 rules 时，从旧数据的 'default' 预设上搬过来（legacyRulesFrom）；
    // 搬完预设上不再有这些键（normalizeChatPreset 丢掉它们），所以下次读到的是 rules（或全开 = 没有字段），搬家只发生一次、往返稳定
    const rules = isObj(v.rules) ? normalizeChatRules(v.rules) : legacyRulesFrom(v.presets);
    if (rules) out.rules = rules;
    // 全局默认预设（2026-12-05）：不是 'default'、而且库里真有这一套才写（指向不在了 = 当作没写）
    if (isNonEmptyStr(v.defaultPresetId) && v.defaultPresetId !== DEFAULT_PRESET_ID && presets.some(p => p.id === v.defaultPresetId)) out.defaultPresetId = v.defaultPresetId;
    // 群聊默认（2026-12-30）：没有 = 跟私聊默认。'default' 和「正好等于私聊默认」都照留——那是用户明确选的，私聊默认以后换了群聊不跟着变
    if (presetExists(out, v.groupDefaultPresetId)) out.groupDefaultPresetId = v.groupDefaultPresetId;
    const stickers = normalizeStickers(v.stickers);
    if (stickers.length) out.stickers = stickers;
    const wp = normalizeWallpaper(v.wallpaper);
    if (wp) out.wallpaper = wp;
    const profile = normalizeProfile(v.profile);
    if (profile) out.profile = profile;
    if (isObj(v.modelRef) && isStr(v.modelRef.endpoint) && isStr(v.modelRef.model)) out.modelRef = { endpoint: v.modelRef.endpoint, model: v.modelRef.model };
    if (isNonEmptyStr(v.lastPresetId)) out.lastPresetId = v.lastPresetId;
    // 主动消息的开关 / 每日次数（当前选择）和今天的用量（当前状态）（2026-11-29，types.js「主动消息、约定」）：默认值 / 坏了 = 不写
    const auto = normalizeAutoSettings(v.auto);
    if (auto) out.auto = auto;
    const usage = normalizeAutoUsage(v.autoUsage);
    if (usage) out.autoUsage = usage;
    // 聊天记忆的设置（2026-12-20，phone-memory.js；types.js「补记：手机聊天记忆」）：默认（关）= 不写；坏了 = 当默认
    const mem = normalizeMemorySettings(v.memory);
    if (mem) out.memory = mem;
    // Reading 分享划线时附带前文的字数（2026-12-20，phone-bookctx.js）：默认 10000 不写；0 = 不带
    const bl = normalizeBookCtxLen(v.bookCtxLen);
    if (bl !== undefined) out.bookCtxLen = bl;
    // 读书评论（2026-12-29，types.js「补记：读书评论」）：书评模型（没设 = 手机模型）、每批多少字；默认都不写
    if (isObj(v.bookModelRef) && isStr(v.bookModelRef.endpoint) && isStr(v.bookModelRef.model)) out.bookModelRef = { endpoint: v.bookModelRef.endpoint, model: v.bookModelRef.model };
    const bb = normalizeBatchSize(v.bookBatch);
    if (bb !== undefined) out.bookBatch = bb;
    // 书评预设库（2026-12-30）：没存过 = 不写；选中的那套不是 'default'、而且库里真有才写
    const bps = normalizeChatPresets(v.bookPresets, { newId, normalize: normalizeBookPreset });
    if (bps.length) out.bookPresets = bps;
    if (v.bookPresetId !== DEFAULT_PRESET_ID && bps.some(p => p.id === v.bookPresetId)) out.bookPresetId = v.bookPresetId;
    // Alter 的设置（2027-01-02，alter-data.js）：没出现过、没改过 = 不写
    const alter = normalizeAlter(v.alter);
    if (alter) out.alter = alter;
    return keepUnknown(out, v, RECORD_KNOWN);
}

/**
 * 壁纸的位置（用户定的：锁屏一张、桌面一张；2026-11-29 加了聊天背景 chat，所有会话共用一张）。各自可以没有 = 用主题自带的 CSS 壁纸。
 * 三个位置的规则完全一样（上传限制、换 / 去掉、备份内联、恢复时算「设置」），所有地方都按这张表循环，加位置只改这里。
 */
export const WALLPAPER_SLOTS = Object.freeze(['lock', 'home', 'chat']);

/**
 * PhoneRecord.wallpaper 的规范化：{lock?, home?, chat?: 图片 id}，都没有 = null（不写这个键）。
 * 契约草案里的旧形状 {image}（只有一张）读到时当成锁屏、桌面两处共用这一张——那一版没有真正落过盘，这只是容错（聊天背景那时还没有，不跟着用）。
 */
export function normalizeWallpaper(w) {
    if (!isObj(w)) return null;
    const out = {};
    for (const slot of WALLPAPER_SLOTS) if (isNonEmptyStr(w[slot])) out[slot] = w[slot];
    if (!Object.keys(out).length && isNonEmptyStr(w.image)) { out.lock = w.image; out.home = w.image; }
    return Object.keys(out).length ? out : null;
}

// ── 个人资料（PhoneRecord.profile，2026-11-29：手机里不再用 RP 的人设，改成自己的名字 / 签名 / 头像）──

export const PROFILE_NAME_MAX = 40;
export const PROFILE_SIGNATURE_MAX = 100;
const PROFILE_KNOWN = new Set(['name', 'signature', 'avatar', 'avatarDesc', 'avatarAt', 'avatarAsked', 'patSuffix']);

/** 一行的短文字：压成一行、去首尾空白、最长 max 字（按码点，emoji 不切开）；空 = undefined（不写这个键） */
function oneLine(v, max) {
    if (!isStr(v)) return undefined;
    const t = Array.from(v.replace(LINE_BREAKS, ' ').replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
    return t || undefined;
}
export const cleanProfileName = v => oneLine(v, PROFILE_NAME_MAX);
export const cleanSignature = v => oneLine(v, PROFILE_SIGNATURE_MAX);

/**
 * 个人资料的规范化：不是对象 = null；name / signature 按上面的规则；avatar 不是非空字符串 = 没有；三样都没有 = null（不写 profile）。
 * 不认识的字段原样保留（以后加的，比如「地区」）——但只有不认识的字段、三样都没有时也算没有（不为一个看不懂的字段留一条空资料）。
 * @returns {import('./types.js').PhoneProfile|null}
 */
export function normalizeProfile(p) {
    if (!isObj(p)) return null;
    const out = {};
    const name = cleanProfileName(p.name);
    if (name) out.name = name;
    const sig = cleanSignature(p.signature);
    if (sig) out.signature = sig;
    if (isNonEmptyStr(p.avatar)) {
        out.avatar = p.avatar;
        // 头像的附带字段（2026-11-29，types.js「头像」）：只在有头像时才认，没有头像就一起丢掉
        const desc = cleanAvatarDesc(p.avatarDesc);
        if (desc) out.avatarDesc = desc;
        if (typeof p.avatarAt === 'number' && Number.isFinite(p.avatarAt) && p.avatarAt > 0) out.avatarAt = p.avatarAt;
        if (isNonEmptyStr(p.avatarAsked)) out.avatarAsked = p.avatarAsked;
    }
    // 拍一拍的后缀（2026-12-09，phone-pat.js）：别人拍我时显示在后面的字（「的肩膀」）。默认空 = 不写；跟着个人资料走（进备份、算设置），不发给模型的「关于我」
    const ps = cleanPatSuffix(p.patSuffix);
    if (ps) out.patSuffix = ps;
    if (!Object.keys(out).length) return null;
    return keepUnknown(out, p, PROFILE_KNOWN);
}

/**
 * 'phone' 记录里有没有「内容或设置」（聊天预设、表情、壁纸、个人资料）。整体备份的「空浏览器」判定用：
 * 只有当前选择（modelRef、lastPresetId）的记录不算有数据（和 global 里「选了哪个模型不算用户内容」一个道理）。
 */
export const phoneRecordHasContent = rec => isObj(rec)
    && ((Array.isArray(rec.presets) && rec.presets.length > 0) || (Array.isArray(rec.bookPresets) && rec.bookPresets.length > 0) || (Array.isArray(rec.stickers) && rec.stickers.length > 0)
        || !!normalizeWallpaper(rec.wallpaper) || !!normalizeProfile(rec.profile) || !!normalizeChatRules(rec.rules) || !!normalizeAlter(rec.alter));

/** 被表情目录、壁纸或个人头像指着的图片 id（换图 / 删表情时「旧图还有没有人用」就看它） */
export function usedImageIds(rec) {
    const wp = normalizeWallpaper(rec?.wallpaper) ?? {};
    const avatar = normalizeProfile(rec?.profile)?.avatar;
    return new Set([...(Array.isArray(rec?.stickers) ? rec.stickers : []).map(s => s?.id).filter(isNonEmptyStr),
        ...WALLPAPER_SLOTS.map(s => wp[s]).filter(Boolean), ...(avatar ? [avatar] : [])]);
}

/**
 * 孤儿图：'phoneimg:*' 里没有被表情目录、壁纸、头像或任何会话的图片气泡（sessions 里 messages[].image，2026-11-29）指着的 id。
 * 【不自动删】（B 阶段定的）：所有写入都是一个事务里同时写目录和图片，正常不会出现孤儿；真出现了多半是记录读坏了，这时删图就是丢数据。
 * 只给界面 / 以后的「清理」按钮用。sessions 不给 = 只看 'phone' 记录（那样聊天图片全算孤儿，所以要清理时一定要把全部会话传进来）；moments 同理（朋友圈的记录）。
 */
export function orphanImageIds(rec, imageIds, sessions = [], moments = null) {
    const used = usedImageIds(rec);
    for (const s of Array.isArray(sessions) ? sessions : []) {
        for (const m of Array.isArray(s?.messages) ? s.messages : []) if (isNonEmptyStr(m?.image)) used.add(m.image);
        if (isNonEmptyStr(s?.chatAvatar?.img)) used.add(s.chatAvatar.img);   // 角色的聊天头像（2026-11-29）
        if (isNonEmptyStr(s?.chatBg?.img)) used.add(s.chatBg.img);           // 会话自己的聊天背景（2026-12-15）
        if (isNonEmptyStr(s?.guess?.img)) used.add(s.guess.img);             // 猜猜看（2026-12-17）：进行中那一局的图、答案卡片上的图
        for (const m of Array.isArray(s?.messages) ? s.messages : []) if (isNonEmptyStr(m?.guess?.img)) used.add(m.guess.img);
        for (const id of letterImageIds(s)) used.add(id);   // Alter 收到的信里的图（2027-01-02）。没到的信在 'alterletters' 里，以后真做清理时也要把它们算上
    }
    // 朋友圈里用户帖子的图（'phonemoments' 的 posts[].images，2026-11-29）：要清理时也要把朋友圈记录传进来，不然它们全算孤儿
    for (const p of Array.isArray(moments?.posts) ? moments.posts : []) for (const id of Array.isArray(p?.images) ? p.images : []) if (isNonEmptyStr(id)) used.add(id);
    return [...imageIds].filter(id => !used.has(id));
}

/**
 * 手机聊天用哪个「接口 + 模型」（用户定的：可以另选；默认跟 RP 的 state.chatModel）。
 * PhoneRecord.modelRef 是当前选择：存在这台设备的 'phone' 记录里、不进备份。
 */
export const phoneModelRef = (rec, chatModel) => (isObj(rec?.modelRef) ? rec.modelRef : chatModel);

// ═══════════════════════════ 消息（气泡） ═══════════════════════════

export const ROLES = Object.freeze(['user', 'assistant', 'system']);
const MESSAGE_KNOWN = new Set(['id', 'role', 'content', 'at', 'gen', 'sticker', 'from', 'image', 'webimg', 'auto', 'notice', 'received', 'unseen', 'pic', 'picNone', 'payBy', 'kinpay', 'pat', 'quote', 'forward', 'anon', 'anonNames', 'anonEvent', 'anonReveal', 'guess', 'bookCtx', 'letter']);

/** 一个表情气泡的原文：「[表情:名字]」（发给模型的也是这个样子） */
export const stickerToken = name => `[表情:${name}]`;

/**
 * 图片气泡的原文（2026-11-29，types.js「发图片」）：固定的「[图片]」。图的字节在 'phoneimg:<image>'，气泡里不存。
 * 旧版本页面、预览、收藏、判重签名、看过的历史、不能看图的模型看到的都是这四个字。放在这里（而不是 phone-photo.js）：previewOf 要用它，phone-photo.js 又要 import 这个文件。
 */
export const PHOTO_TOKEN = '[图片]';

/**
 * 消息列表的规范化（normalizeSession 调它）：
 *   不是对象 / content 不是字符串 / role 认不出 → 丢掉；id 缺或重复 → 补确定的 'm-<下标>'（再撞加后缀，同样的输入永远同样的输出）；
 *   at 不是有限数 → 前一条的 at（第一条 → 0）；gen / sticker / from 不是非空字符串 → 删掉。不认识的字段原样保留。
 * @returns {import('./types.js').PhoneMessage[]}
 */
export function normalizeMessages(list) {
    if (!Array.isArray(list)) return [];
    const out = [], ids = new Set();
    let prevAt = 0;
    list.forEach((m, k) => {
        if (!isObj(m) || !isStr(m.content) || !ROLES.includes(m.role)) return;
        let id = isNonEmptyStr(m.id) && !ids.has(m.id) ? m.id : '';
        if (!id) { id = `m-${k}`; let n = 2; while (ids.has(id)) id = `m-${k}-${n++}`; }
        ids.add(id);
        const at = typeof m.at === 'number' && Number.isFinite(m.at) ? m.at : prevAt;
        prevAt = at;
        const e = { id, role: m.role, content: m.content, at };
        for (const k2 of ['gen', 'sticker', 'from', 'image']) if (isNonEmptyStr(m[k2])) e[k2] = m[k2];
        // 角色搜图的气泡（2026-11-29）：只有对方（assistant）的气泡会有；读入时校验地址（phone-web.js cleanWebImg），不合格就当没搜到 / 普通文字
        if (m.role === 'assistant') { const wi = cleanWebImg(m.webimg); if (wi) e.webimg = wi; }
        // 主动发来的气泡（2026-11-29）：只认 assistant 上的 true（数「连着主动发了几批没回」用）
        if (m.role === 'assistant' && m.auto === true) e.auto = true;
        // 请求没看到的用户消息（2026-12-03，phone-queue.js freshUserMessages）：只认 assistant 上的非空字符串数组（去重）；坏了 / 空的 = 不写（= 前面的都看到了）
        if (m.role === 'assistant' && Array.isArray(m.unseen)) { const u = [...new Set(m.unseen.filter(isNonEmptyStr))]; if (u.length) e.unseen = u; }
        // 转账已领取（2026-12-03，phone-transfer.js）：只认转账气泡上的有限正数，坏了 = 当没领
        { const rc = cleanReceived(m.received); if (rc && (parseTransfer(m.content) || parseTakeout(m.content))) e.received = rc; }   // 外卖「已确认收到」复用同一个字段（phone-takeout.js）
        // 外卖配图地址（2026-12-05，chat-room.js takeoutPic）：只认外卖气泡上的 http(s) 地址（同表情 url 的校验）；坏了 / 不是外卖气泡 = 丢掉。不进发给模型的提示
        if (m.pic !== undefined && parseTakeout(m.content)) { const pu = cleanStickerUrl(m.pic); if (pu) e.pic = pu; }
        // 外卖配图「搜过了、没有」（2026-12-12）：只认外卖气泡上的 true，而且没有 pic 时才算（有图就以图为准）；坏了 / 别的消息上 = 丢掉。默认不写
        if (m.picNone === true && !e.pic && parseTakeout(m.content)) e.picNone = true;
        // 群通知（2026-12-03，phone-group.js「群通知条」）：只认 system 行上的 {kind, cards}；坏了 = 丢掉这个字段（这一行退回普通灰字）
        if (m.role === 'system') { const nt = normalizeNotice(m.notice); if (nt) e.notice = nt; }
        // 亲属卡（2026-12-09，phone-transfer.js）：payBy = 用了谁的亲属卡（卡 id），只认用户发的转账气泡上的非空字符串；
        // kinpay = 卡主私聊里的扣款通知，只认 system 行上的 true（content 就是通知文字）。坏了 = 丢掉这个字段
        if (m.role === 'user' && isNonEmptyStr(m.payBy) && m.payBy.length <= 200 && parseTransfer(m.content)) e.payBy = m.payBy;
        if (m.role === 'system' && m.kinpay === true) e.kinpay = true;
        // 拍一拍（2026-12-09，phone-pat.js）：只认 system 行上的 {from, to, suffix?}（恰好一边是 'me'）；坏了 = 丢掉这个字段（这一行退回普通灰字）
        if (m.role === 'system') { const pt = normalizePat(m.pat); if (pt) e.pat = pt; }
        // 引用（2026-12-15，phone-quote.js）：只认 user / assistant 气泡上的 {id, role, from?, text}；形状不对 = 丢掉这个字段、消息本身留着
        if (m.role !== 'system' && m.quote !== undefined) { const qt = normalizeQuote(m.quote); if (qt) e.quote = qt; }
        // 转发的聊天记录（2026-12-15，phone-forward.js）：只认用户消息上的 {from, items}；形状不对 = 丢掉这个字段、消息本身留着（会话照常打开，只是那条显示成空气泡）
        if (m.role === 'user' && m.forward !== undefined) { const fw = normalizeForward(m.forward); if (fw) e.forward = fw; }
        // 群聊匿名（2026-12-17，phone-anon.js）：anon = 气泡发的时候的代号（user / assistant）；anonNames = 拍一拍通知两端的代号（system + pat）；
        // anonEvent / anonReveal = 匿名开启 / 结束那两条 system 行。形状不对 = 丢掉这个字段、消息本身留着（显示回真名 / 退回普通灰字）
        if (m.role !== 'system' && m.anon !== undefined) { const c = cleanAnonCode(m.anon); if (c) e.anon = c; }
        if (m.role === 'system' && e.pat && m.anonNames !== undefined) { const an = normalizeAnonNames(m.anonNames); if (an) e.anonNames = an; }
        if (m.role === 'system') { const ev = cleanAnonEvent(m.anonEvent); if (ev) { e.anonEvent = ev; const rv = ev === 'off' ? normalizeAnonReveal(m.anonReveal) : null; if (rv) e.anonReveal = rv; } }
        // 猜猜看（2026-12-17，phone-guess.js）：开始 / 答案卡片上的 {kind, by, answer?, img?}；只认 user / assistant。形状不对 = 丢掉这个字段（显示成「[猜猜看]」灰字气泡）
        if (m.role !== 'system' && m.guess !== undefined) { const g = normalizeMessageGuess(m.guess); if (g) e.guess = g; }
        // Reading 分享时带的前文（2026-12-20，phone-bookctx.js）：只认用户消息上的 {title, before}；形状不对 = 丢掉这个字段、消息留着
        if (m.role === 'user' && m.bookCtx !== undefined) { const c = normalizeBookCtx(m.bookCtx); if (c) e.bookCtx = c; }
        // Alter 收到的信（2027-01-02，alter-letter.js）：只认 assistant；形状不对 = 丢掉这个字段、消息留着
        if (m.role === 'assistant' && m.letter !== undefined) { const l = normalizeMessageLetter(m.letter); if (l) e.letter = l; }
        out.push(keepUnknown(e, m, MESSAGE_KNOWN));
    });
    return out;
}

/** 收藏用的 HighlightDoc：一个气泡一段、只有版本 0（手机没有候选）。content 不是字符串的当 ''（textsDoc 对非字符串返回 null） */
export const phoneDoc = messages => textsDoc((Array.isArray(messages) ? messages : []).map(m => (isStr(m?.content) ? m.content : '')));

// ═══════════════════════════ 会话 ═══════════════════════════

// 作废的字段：放进 KNOWN 里就不会被 keepUnknown 原样抄过去 = 读到就丢。
//   worlds：契约草案里会话自己勾的世界书。用户定了「世界书和 RP 是通的、每次现算」（books.js entriesForCard），不再用。
//   personaId：用哪个 RP 人设。2026-11-29 用户定了不再从「人设」页选，改成会话的 intro + PhoneRecord.profile（phonePersona）。
//   数据层上线时还没有界面，没有真实的旧数据，所以不迁移、直接丢。
const SESSION_KNOWN = new Set(['id', 'cards', 'group', 'personaId', 'intro', 'presetId', 'worlds', 'title', 'createdAt', 'updatedAt', 'readAt', 'messages', 'favorites', 'pinned', 'autoMsg', 'appointments', 'chatAvatar', 'avatarSeen', 'handledUntil', 'myName', 'kinCard', 'rpChat', 'groupMem', 'patSuffix', 'chatBg', 'guess', 'mem', 'bookNotes', 'alter']);
const lastAt = msgs => (msgs.length ? msgs[msgs.length - 1].at : 0);

/**
 * PhoneSession.chatBg（按会话的聊天背景，2026-12-15）的规范化：{img: 图片 id}；不是对象 / img 不是非空字符串 = null（不写这个键 = 用默认的聊天背景）。
 * 只管形状：指向的图在不在要读图时才知道（读不到就当没设，不在读档时清别的数据）。
 * @returns {{img: string}|null}
 */
export function normalizeChatBg(v) {
    return isObj(v) && isNonEmptyStr(v.img) ? { img: v.img } : null;
}

/** 好友验证消息最长几个字（按码点） */
export const INTRO_MAX = 500;

/**
 * 好友验证消息（PhoneSession.intro）的规范化：去首尾空白、最长 INTRO_MAX 字；可以有换行（它是一段话，不是一行）；空 = undefined（不写这个键）。
 */
export function cleanIntro(v) {
    if (!isStr(v)) return undefined;
    const t = Array.from(v.trim()).slice(0, INTRO_MAX).join('').trim();
    return t || undefined;
}

/** 「我的姓名」最长几个字（按码点） */
export const MY_NAME_MAX = 30;

/** 会话的「我的姓名」（PhoneSession.myName，2026-12-03）：非字符串当没有；去首尾空白、最长 MY_NAME_MAX 字；空 = undefined（不写这个键） */
export function cleanMyName(v) {
    if (!isStr(v)) return undefined;
    const t = Array.from(v.trim()).slice(0, MY_NAME_MAX).join('').trim();
    return t || undefined;
}

/**
 * 一个会话的规范化（读档、恢复都走）。不是对象 / 没有 id → null（坏记录：列表里不出现，记录不删）。
 * 逐个字段的规则见 types.js PhoneSession 下面的「规范化」。
 * @returns {import('./types.js').PhoneSession|null}
 */
export function normalizeSession(s) {
    if (!isObj(s) || !isNonEmptyStr(s.id)) return null;
    const cards = [...new Set(Array.isArray(s.cards) ? s.cards.filter(isNonEmptyStr) : [])];
    const messages = normalizeMessages(s.messages);
    const out = { id: s.id, cards };
    // 群聊（2026-11-30，types.js「群聊」）：group 是对象 = 群；不是对象（没有 / 坏了）= 不是群（私聊照旧，存储形状一个字不变）
    const group = normalizeGroup(s.group, cards);
    if (group) out.group = group;
    if (isAlterChat(s) && !group && !cards.length) out.alter = true;   // Alter 的会话（2027-01-02）：没有卡
    const intro = cleanIntro(s.intro);
    if (intro) out.intro = intro;
    const myName = cleanMyName(s.myName);
    if (myName) out.myName = myName;
    // presetId（2026-12-05）：'default' 也是一个明确的选择（全局默认换成别的套之后，会话可以单独选回「默认」），所以任何非空字符串都留着；
    // 指向的预设不在了也不改它（resolvePreset 当作没写），不在读档时清别的数据
    if (isNonEmptyStr(s.presetId)) out.presetId = s.presetId;
    if (isNonEmptyStr(s.title)) out.title = s.title;
    out.createdAt = isStr(s.createdAt) ? s.createdAt : '';
    out.updatedAt = isStr(s.updatedAt) ? s.updatedAt : out.createdAt;
    // readAt 坏了 → 全算已读（宁可少一个红点，也不要一屏假未读）
    out.readAt = typeof s.readAt === 'number' && Number.isFinite(s.readAt) ? s.readAt : lastAt(messages);
    out.messages = messages;
    const fav = storedHighlights(s.favorites, phoneDoc(messages));
    // 收藏只认整条（whole）：手机里没有「划一段」的入口，读到的半段划线当坏数据丢掉
    const whole = fav ? fav.filter(h => h.whole === true) : [];
    if (whole.length) out.favorites = whole;
    if (s.pinned === true) out.pinned = true;
    // 主动消息（2026-11-29）：这个好友的开关只在关掉时写 false
    if (s.autoMsg === false) out.autoMsg = false;
    // 旧版本的「约定」（2026-11-29 那一版，偷偷存在会话上）：2026-11-30 改成了日历（'phonecal'，types.js「Calendar」）。
    // 读到时原样（清洗过）留着，等 ui/phone/calendar-store.js 第一次读日历时迁走（迁完会话上就没有这个字段了）；新代码不再写它
    const appts = normalizeLegacyAppointments(s.appointments);
    if (appts.length) out.appointments = appts;
    // 日历的「已处理到」里由我们写的那一部分（2026-11-30）：因事项发请求之前、清空聊天记录时推进；当前状态，不进备份
    const hu = normalizeHandledUntil(s.handledUntil);
    if (hu) out.handledUntil = hu;
    // 头像（2026-11-29，types.js「头像」）：角色在 Chat 里的聊天头像 {img, desc?}、「对方换头像」已经告知到哪一次；坏了 = 没有
    const av = normalizeChatAvatar(s.chatAvatar);
    if (av) out.chatAvatar = av;
    const seen = normalizeAvatarSeen(s.avatarSeen);
    if (seen) out.avatarSeen = seen;
    // 这个会话自己的聊天背景（2026-12-15，types.js「按会话的聊天背景」）：{img} 指向 phoneimg: 里的一张图；字段坏了 = 当没设（回落到默认背景）
    const bg = normalizeChatBg(s.chatBg);
    if (bg) out.chatBg = bg;
    // 亲属卡（2026-12-09，phone-transfer.js）：这个角色把亲属卡绑给了用户 = 绑定时间（毫秒）；只认私聊上的有限正数，坏了 / 群 = 没绑
    const kc = cleanKinCard(s.kinCard);
    if (kc && !group) out.kinCard = kc;
    // 关联的 RP 存档（2026-12-09，phone-link.js）：这张卡的哪个存档（存档 id）；只在私聊上认，坏了 / 群 = 没关联。指向的存档不在了不在这里清（读档不知道存档在不在），
    // 发请求时当作没关联、顺手清掉（phone-gen.js linkedMemoryFor）
    const rc = cleanRpChat(s.rpChat);
    if (rc && !group) out.rpChat = rc;
    // 群聊记忆（私聊上的开关）：只有严格 false 才写（= 关，私聊请求不带群消息）；默认开 = 不写；群上一律不写
    if (s.groupMem === false && !group) out.groupMem = false;
    // 角色自己的拍一拍后缀（2026-12-09，phone-pat.js）：角色用 [拍一拍后缀:…] 设的；只在私聊上
    const ps = cleanPatSuffix(s.patSuffix);
    if (ps && !group) out.patSuffix = ps;
    // 猜猜看（2026-12-17，phone-guess.js）：进行中的那一局；只在私聊上、而且开始卡片（guess.mid）还在消息里才算（不在 = 这一局已经没了，丢掉字段）
    const gs = !group ? normalizeSessionGuess(s.guess) : null;
    if (gs && messages.some(m => m.id === gs.mid && m.guess?.kind === 'start')) out.guess = gs;
    // 聊天记忆（2026-12-20，phone-memory.js normalizeSessionMemory）：私聊群聊一样；坏形状丢掉、不让会话打不开。没有条目也没整理过 = 不写
    const mem = normalizeSessionMemory(s.mem);
    if (mem) out.mem = mem;
    // 带哪几本书的书评（2026-12-29，reading-comments.js）：书 id 的数组，只在私聊上；一本不带 = 不写。书在不在书架上读档时不知道，发请求时再看
    const books = !group ? cleanBookNotes(s.bookNotes) : undefined;
    if (books) out.bookNotes = books;
    return keepUnknown(out, s, SESSION_KNOWN);
}

/**
 * 新建一个会话（加好友）。presetId 是默认就不写；intro（好友验证消息）规范化后空了就不写。世界书不用选：每次生成时按这张卡在 RP 里现在生效的现算。
 * intro 非空时【也作为第一个用户气泡】写进去（用户定的：像微信加好友时那句验证消息会出现在聊天里）。气泡的 id 由 newId 给，时间 = now。
 * 之后那个气泡就是普通消息（能删能改），intro 字段另外留着、每次发送都进提示（phonePersona）。
 * @param {{id: string, cardId: string, intro?: string, presetId?: string, now: Date, newId?: () => string}} spec   newId：intro 非空时要用
 */
export function newSession({ id, cardId, intro, presetId, myName, rpChat, now, newId }) {
    const iso = now.toISOString();
    const s = { id, cards: [cardId] };
    const text = cleanIntro(intro);
    if (text) s.intro = text;
    const real = cleanMyName(myName);
    if (real) s.myName = real;   // 「我的姓名」（2026-12-03），字段顺序同 normalizeSession
    if (isNonEmptyStr(presetId) && presetId !== DEFAULT_PRESET_ID) s.presetId = presetId;
    const messages = text ? [{ id: newId ? newId() : 'm-0', role: 'user', content: text, at: now.getTime() }] : [];
    // readAt = now：用户自己的气泡本来就不算未读，这里只是让「已读到哪」从建会话那一刻起算
    Object.assign(s, { createdAt: iso, updatedAt: iso, readAt: now.getTime(), messages });
    const link = cleanRpChat(rpChat);   // 关联的 RP 存档（2026-12-09，「添加朋友」页选的；字段顺序同 normalizeSession：在后面）。不关联 = 不写
    if (link) s.rpChat = link;
    return s;
}

/** 新建 Alter 的会话（2027-01-02，types.js「补记：Alter」）：同加好友，只是没有卡；介绍只当第一个气泡，不存在会话上（它是 PhoneRecord.alter 的「关于我」条目） */
export function newAlterSession({ id, intro, now, newId }) {
    const { cards: _c, intro: _i, ...rest } = newSession({ id, cardId: '', intro, now, newId });
    return { id, cards: [], alter: true, ...rest };
}

/**
 * 建群（2026-11-30，types.js「群聊」）：成员 = 选的卡（好友或没加好友的都行，2026-12-03；卡 id，按选的顺序，去重；GROUP_MIN_MEMBERS–GROUP_MAX_MEMBERS 个，不对 = 抛错）；
 * group = {name?, noDesc?, noWi?}（勾选页的结果，默认值不写）；intro（我的介绍，和私聊的好友验证消息同一个字段）非空时同样作为第一个用户气泡。
 * @param {{id: string, cardIds: string[], name?: string, intro?: string, noDesc?: string[], noWi?: string[], presetId?: string, now: Date, newId?: () => string}} spec
 */
export function newGroupSession({ id, cardIds, name, intro, myName, noDesc, noWi, presetId, now, newId }) {
    const cards = [...new Set((Array.isArray(cardIds) ? cardIds : []).filter(isNonEmptyStr))];
    if (cards.length < GROUP_MIN_MEMBERS) throw new Error(`建群至少要选 ${GROUP_MIN_MEMBERS} 个成员`);
    if (cards.length > GROUP_MAX_MEMBERS) throw new Error(`一个群最多 ${GROUP_MAX_MEMBERS} 个成员`);
    const s = newSession({ id, cardId: cards[0], intro, presetId, myName, now, newId });
    s.cards = cards;
    // 字段顺序和 normalizeSession 一样（id、cards、group、……），读回来再写不会无谓地变
    const { id: _i, cards: _c, ...rest } = s;
    return { id, cards, group: normalizeGroup({ name: cleanGroupName(name), noDesc, noWi }, cards) ?? {}, ...rest };
}

/**
 * 「一张卡只有一个会话」（2026-11-29 用户定的）：哪些卡已经有单聊会话。按目录算（cards 恰好是一张卡的条目；以后的群聊不算）。
 * 恢复备份时可能出现一张卡两个会话（并集不丢内容），这里照样只算「有」。
 * @param {{sessions?: Record<string, {cards?: string[]}>}} index   'phoneindex'
 * @returns {Set<string>}
 */
export function cardsWithSession(index) {
    const out = new Set();
    for (const e of Object.values(isObj(index?.sessions) ? index.sessions : {})) {
        if (isPrivateChat(e)) out.add(e.cards[0]);   // 群聊不算（2026-11-30：目录条目上 group 是 true）
    }
    return out;
}

/**
 * 会话引用的卡里有哪些已经不在了（删卡后会话留着、只能看——用户定的）。不落盘，每次按「现在有哪些卡」现算。
 * 一张都不缺 = []；cards 是空的（坏数据）也算缺（返回 ['']），同样只能看。
 * @param {{cards: string[]}} session
 * @param {Set<string>} cardIds   现在存储里有的卡 id
 */
export function sessionCardsMissing(session, cardIds) {
    const cards = Array.isArray(session?.cards) ? session.cards : [];
    if (isAlterChat(session)) return [];   // Alter 本来就没有卡
    if (!cards.length) return [''];
    // 群聊（2026-11-30）：卡被删的成员只是不再出现在提示里，还剩至少一个成员的卡在就能聊；一个都不剩才「只能看」（返回全部缺的）
    if (isGroupChat(session)) return cards.some(id => cardIds.has(id)) ? [] : [...cards];
    return cards.filter(id => !cardIds.has(id));
}

/** 没起网名时发给模型的 {{user}}（2026-11-29 用户定的：手机和 RP 的人设分开，不再借 RP 人设的名字） */
export const PHONE_USER_FALLBACK = '对方';

/**
 * 发给模型的「我」（PhonePromptArgs.persona；2026-11-29 用户定的，替掉了以前的「选一个 RP 人设」）：
 *   name        = profile.name，没填就是固定的 PHONE_USER_FALLBACK（「对方」）。【不读 RP 的人设】：手机是另一个身份，
 *                 借 RP 人设的名字会让模型把剧情里的「我」带进手机（用户定的：两边分开）；
 *   description = 按行拼：「网名：…」（有 profile.name 才加）+「个性签名：…」（有才加）+ 这个会话的 intro（有才加）；都没有 = ''。
 * profile.name 是【网名 / 昵称】，不是真名（用户 2026-11-29 补充的）：真名由用户写在加好友的验证消息（intro）里，所以「网名：」单独一行告诉模型这是昵称。
 * @param {any} profile      PhoneRecord.profile（会再规范化一遍，坏的当没有）
 * @param {any} intro        PhoneSession.intro
 * @param {{myName?: any}} [opt]   myName = PhoneSession.myName（有 = name 用它，「网名：」那行换成说明）
 * @returns {{name: string, description: string}}
 */
export function phonePersona(profile, intro, { myName } = {}) {   // 第三个参数必须是对象（以前传过字符串的 RP 人设名，那个要被忽略）
    const p = normalizeProfile(profile);
    const real = cleanMyName(myName);
    const parts = [];
    // 设了「我的姓名」（会话的 myName，2026-12-03）：{{user}} 和所有指代用户的地方改用姓名，「网名：…」那行换成一句稳定的说明（网名只是显示名，怎么称呼由角色按关系定）。没设 = 和以前逐字节一致
    if (real) parts.push(p?.name ? `对方的网名是${p.name}（只是聊天软件里显示的名字），姓名是${real}。怎么称呼对方由你按你们的关系决定，一般不会用网名叫人。` : `对方的姓名是${real}。怎么称呼对方由你按你们的关系决定。`);
    else if (p?.name) parts.push(`网名：${p.name}`);
    if (p?.signature) parts.push(`个性签名：${p.signature}`);
    // 头像的描述（2026-11-29，types.js「头像」）：换头像时自动让模型看过一眼写下的；有才加。位置固定，头像不变时这段前缀不变
    if (p?.avatar && p.avatarDesc) parts.push(userAvatarLine(p.avatarDesc));
    const i = cleanIntro(intro);
    if (i) parts.push(i);
    return { name: real || p?.name || PHONE_USER_FALLBACK, description: parts.join('\n') };
}

/** 未读条数：assistant 的气泡里 at > readAt 的 */
export const unreadCount = s => (Array.isArray(s?.messages) ? s.messages.filter(m => m.role === 'assistant' && m.at > (s.readAt ?? 0)).length : 0);

/** 标已读：readAt 设成最后一条的 at（已经是了就返回原对象，调用方据此决定不写） */
export function markRead(s) {
    const at = lastAt(s.messages ?? []);
    return s.readAt >= at ? s : { ...s, readAt: at };
}

// ═══════════════════════════ 会话目录 'phoneindex' ═══════════════════════════

export const PREVIEW_MAX = 40;

/** 列表上那一行的预览：表情气泡 = 「[表情]」；图片气泡 = 「[图片]」；其余压成一行、最多 PREVIEW_MAX 字（按码点） */
export function previewOf(m) {
    if (!m) return '';
    if (m.forward) return FORWARD_TOKEN;   // 转发的聊天记录（2026-12-15）：content 是空串，列表 / 通知上显示「[聊天记录]」
    if (m.letter) return LETTER_TOKEN;
    if (m.guess) return GUESS_TOKEN;      // 猜猜看的卡片（2026-12-17）：只显示占位，谜底不上列表 / 通知
    if (m.image || m.webimg) return PHOTO_TOKEN;
    { const t = parseTransfer(m.content); if (t) return `[转账] ¥${t.text}`; }
    if (parseTakeout(m.content)) return '[外卖]';
    if (m.sticker || /^\[表情[:：][^\]]*\]$/.test(m.content)) return '[表情]';
    const flat = String(m.content).replace(/\s+/g, ' ').trim();
    const chars = Array.from(flat);
    return chars.length > PREVIEW_MAX ? chars.slice(0, PREVIEW_MAX).join('') + '…' : flat;
}

/**
 * 一个会话在目录里的条目（types.js PhoneIndexEntry）。fav、title、pinned 有才写。
 * 预览和 lastAt 看最后一条【不是 system】的气泡（system 是灰色提示行，不当「最后一句话」）。
 */
export function sessionIndexEntry(s) {
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    // 群通知（2026-12-03）算「最后一条」：列表上显示「阿明加入了群聊」、会话排到前面（像微信）。预览用写入时拼好的 content（目录里没有卡名可现拼）
    // 拍一拍（2026-12-09）同样算：列表上显示「你拍了拍 阿明」（像微信）
    // 例外（2026-12-20）：写进成员私聊里的「被移出 / 加回群」那一份（notice.pv）不算——它是悄悄的提示，不顶会话、不改列表预览
    const last = [...msgs].reverse().find(m => m.role !== 'system' || (normalizeNotice(m.notice) && !m.notice.pv) || normalizePat(m.pat));
    const e = { cards: [...(s.cards ?? [])] };
    // 群聊（2026-11-30）：目录条目上记 group: true（「一张卡一个私聊」、朋友圈的好友列表都按目录认）和群名 gname（列表显示用）。私聊的条目一个字不变
    if (isGroupChat(s)) { e.group = true; if (s.group.name) e.gname = s.group.name; }
    // Alter（2027-01-02）：条目上记 alter: true 和没打开的信有几封（桌面图标的红点只看目录）
    if (isAlterChat(s)) { e.alter = true; const n = unopenedLetters(s); if (n) e.letters = n; }
    if (s.title) e.title = s.title;
    Object.assign(e, { updatedAt: s.updatedAt ?? '', count: msgs.length, last: previewOf(last), lastAt: last ? last.at : 0, unread: unreadCount(s) });
    const fav = countHighlights(s.favorites);
    if (fav) e.fav = fav;
    if (s.pinned === true) e.pinned = true;
    // 用的是哪个聊天预设（不是默认时才写）：删预设时数「有几个会话在用它」不用把会话整条读出来
    if (s.presetId) e.presetId = s.presetId;
    // 角色的聊天头像（2026-11-29）：会话列表只读目录，所以图片 id 也记在这里
    if (s.chatAvatar?.img) e.avatar = s.chatAvatar.img;
    return e;
}

/** 从全部会话记录重建目录（坏记录跳过） */
export function buildPhoneIndex(sessions) {
    const out = { sessions: {} };
    for (const raw of Array.isArray(sessions) ? sessions : []) {
        const s = normalizeSession(raw);
        if (s) out.sessions[s.id] = sessionIndexEntry(s);
    }
    return out;
}

/**
 * 目录还能不能用：形状对、而且和存储里的会话 id 一一对应（多了少了都要重建）。
 * @param {any} index
 * @param {Iterable<string>} sessionIds   存储里 'phonechat:*' 的 id
 */
export function phoneIndexValid(index, sessionIds) {
    if (!isObj(index) || !isObj(index.sessions)) return false;
    const have = new Set(Object.keys(index.sessions));
    const want = new Set(sessionIds);
    if (have.size !== want.size) return false;
    for (const id of want) if (!have.has(id) || !isObj(index.sessions[id])) return false;
    return true;
}

/** 会话列表的排序：置顶的在前，然后按最后一条的时间（新的在前），一样时按 id（稳定） */
export function sortIndex(index) {
    return Object.entries(index?.sessions ?? {}).sort(([ia, a], [ib, b]) =>
        (b.pinned === true) - (a.pinned === true) || (b.lastAt ?? 0) - (a.lastAt ?? 0) || (ia < ib ? -1 : ia > ib ? 1 : 0));
}

// ═══════════════════════════ 发送、编辑、删除、重新生成、收藏 ═══════════════════════════
// 都返回新的会话对象；会改消息的那几个同时把收藏挪好（收藏只记楼号，见 types.js「收藏」）。
// updatedAt 只在消息变了时更新（参数 now）。

/**
 * 输入框里的文字 → 几个用户气泡的原文（PHONE_CHOICES.sendMode）：
 *   'lines'  每行一个，去首尾空白，空行丢掉——和模型「一行一条」对称；
 *   'single' 整段一个（去首尾空白），换行留在气泡里。
 * 空输入 → []（界面据此走「不加气泡、直接让 TA 接着说」）。
 */
export function splitInput(text, { mode = PHONE_CHOICES.sendMode } = {}) {
    const t = isStr(text) ? text : '';
    if (mode === 'single') return t.trim() ? [t.trim()] : [];
    return t.split(/\r\n|\r|\n|\u2028|\u2029/).map(x => x.trim()).filter(Boolean);
}

/**
 * 造一批气泡（用户发的、或 splitReply 切出来的）。at 从 now 起每条 +1 毫秒，保证同一批里严格递增（排序稳定、主动消息往回填时也不会撞）。
 * @param {'user'|'assistant'} role
 * @param {{content: string, sticker?: string, image?: string, webimg?: object}[]} parts   image：图片气泡的图片 id（只给 user 的）；webimg：角色搜图的结果（只给 assistant 的）
 * @param {{newId: () => string, now: number, gen?: string, from?: string, auto?: boolean}} deps   gen 只给 assistant 的；auto：主动发来的（只给 assistant 的，2026-11-29）
 * @returns {import('./types.js').PhoneMessage[]}
 */
export function makeBubbles(role, parts, { newId, now, gen, from, auto = false }) {
    return parts.map((p, i) => {
        const m = { id: newId(), role, content: p.content, at: now + i };
        if (role === 'assistant' && gen) m.gen = gen;
        if (role === 'assistant' && auto) m.auto = true;
        if (p.sticker) m.sticker = p.sticker;
        if (p.image && role === 'user') m.image = p.image;
        if (p.webimg && role === 'assistant') { const wi = cleanWebImg(p.webimg); if (wi) m.webimg = wi; }
        // 说话人：群聊里每个气泡各自的（splitReply 切出来的 p.from，2026-11-30），没有就用统一给的 from；私聊两样都没有 = 不写
        const f = role === 'assistant' && isNonEmptyStr(p.from) ? p.from : from;
        if (f) m.from = f;
        // 引用（phone-quote.js）：splitReply 找到原消息的 / 用户引用的，规范化后才写
        if (p.quote) { const qt = normalizeQuote(p.quote); if (qt) m.quote = qt; }
        // 转发的聊天记录（phone-forward.js）：只给用户气泡；规范化后才写
        if (p.forward && role === 'user') { const fw = normalizeForward(p.forward); if (fw) m.forward = fw; }
        // Reading 分享时带的前文（phone-bookctx.js，2026-12-20）：只给用户气泡；规范化后才写
        if (p.bookCtx && role === 'user') { const c = normalizeBookCtx(p.bookCtx); if (c) m.bookCtx = c; }
        return m;
    });
}

/** 用户从表情面板发一个表情的气泡内容 */
export const stickerPart = sticker => ({ content: stickerToken(sticker.name), sticker: sticker.id });

/** 接一批气泡到会话末尾（发送、收到回复）。messages 里的 id 撞了换新的（极少见：别的地方生成的 id） */
export function appendMessages(session, msgs, { now, newId }) {
    if (!msgs.length) return session;
    const ids = new Set(session.messages.map(m => m.id));
    const add = msgs.map(m => { if (!ids.has(m.id)) { ids.add(m.id); return m; } let id = newId(); while (ids.has(id)) id = newId(); ids.add(id); return { ...m, id }; });
    return { ...session, messages: [...session.messages, ...add], updatedAt: now.toISOString() };
}

/**
 * 编辑第 i 个气泡。表情气泡改了文字就不再是表情（删掉 sticker）。收藏不动（整条收藏编辑后不删不移）。
 * 内容没变 → changed = false（不写、不动 updatedAt）。
 */
export function editMessage(session, i, content, { now }) {
    const m = session.messages[i];
    // 图片气泡不能编辑（2026-11-29）：它的 content 只是「[图片]」这个占位，改了字图也还在，没有意义；界面上没有这个入口
    // 角色搜图的气泡（webimg）同理：原文是「[图片:关键词]」，图是按它搜来的
    // 转发的聊天记录（2026-12-15）同理：它是定格的快照，content 是空串，没有可编辑的正文（界面菜单里也没有「编辑」）
    if (!m || !isStr(content) || m.content === content || m.image || m.webimg || m.forward || m.letter) return { session, changed: false };
    const { sticker: _s, ...rest } = m;
    const next = [...session.messages];
    next[i] = { ...rest, content };
    return { session: { ...session, messages: next, updatedAt: now.toISOString() }, changed: true };
}

/** 收藏列表换成 list；空了删键 */
function withFavorites(s, list) {
    const { favorites: _old, ...rest } = s;
    return list && list.length ? { ...rest, favorites: list } : rest;
}

/** 删掉一组气泡（任意下标），收藏按 afterDeleteFloors 挪（删掉的气泡上的收藏静默跟着没） */
export function deleteMessages(session, indexes, { now }) {
    const drop = new Set([...indexes].filter(i => Number.isInteger(i) && i >= 0 && i < session.messages.length));
    if (!drop.size) return { session, changed: false };
    const fav = afterDeleteFloors(session.favorites ?? [], drop);
    const s = { ...session, messages: session.messages.filter((_, i) => !drop.has(i)), updatedAt: now.toISOString() };
    return { session: withFavorites(s, fav.list), changed: true };
}

/** 单删第 i 个 */
export const deleteMessage = (session, i, deps) => deleteMessages(session, [i], deps);

/**
 * 清空聊天记录（2026-11-29）：messages 清成 []、收藏跟着没（删掉 favorites 键）；
 * intro、预设、标题、置顶、这个好友的主动消息开关都留着。本来就是空的（也没有收藏）→ changed = false（不写）。
 * 日历（2026-11-30）：事项不动（它是日历，不是会话的附属），但 handledUntil 设成现在——不然清空后「最后一条消息的时间」没了，旧事项会全部重新算成没提过、再触发一遍。
 */
export function clearMessages(session, { now }) {
    if (!session.messages.length && !session.favorites?.length) return { session, changed: false };
    const hu = Math.max(now.getTime(), normalizeHandledUntil(session.handledUntil) ?? 0);
    return { session: withFavorites({ ...session, messages: [], updatedAt: now.toISOString(), handledUntil: hu }, null), changed: true };
}

/**
 * 一个会话里的收藏，摊成「收藏」页的一行一行（2026-11-29：手机的收藏不进 Clippings，在 Chat 应用的个人设置 →「收藏」里看）。
 * 只认整条收藏；按气泡的先后排。text = 那个气泡现在的原文（收藏只记位置，编辑后跟着变）。
 * @returns {{id: string, index: number, text: string, sticker?: string, image?: string, role: string, at: number, favAt: number, note?: string}[]}
 *   index：气泡下标；at：气泡的时间；favAt：收藏的时间
 */
export function favoriteItems(session) {
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    return (session?.favorites ?? [])
        .filter(h => h.whole === true && msgs[h.from?.floor])
        .map(h => {
            const m = msgs[h.from.floor];
            // 角色搜图的气泡：收藏页显示「[图片]」（和预览一致；现搜不存，没有缩略图可画）
            // 转发的聊天记录（2026-12-15）：content 是空串，收藏页显示「[聊天记录] <来源> 的聊天记录」（phone-forward.js forwardFavText）
            const it = { id: h.id, index: h.from.floor, text: m.forward ? forwardFavText(m.forward) : m.webimg ? PHOTO_TOKEN : m.content, role: m.role, at: m.at, favAt: h.at ?? 0 };
            if (m.sticker) it.sticker = m.sticker;
            if (m.image) it.image = m.image;   // 图片气泡（收藏页画缩略图用）
            if (m.from) it.from = m.from;      // 群聊里是谁说的（2026-11-30；私聊的气泡没有 from）
            if (m.anon) it.anon = m.anon;      // 匿名期间的消息（2026-12-17）：收藏页也按代号显示名字和头像
            if (h.note) it.note = h.note;
            return it;
        })
        .sort((a, b) => a.index - b.index);
}

/** 「从这条往后全删」 */
export function truncateFrom(session, i, { now }) {
    if (!Number.isInteger(i) || i < 0 || i >= session.messages.length) return { session, changed: false };
    const fav = afterTruncate(session.favorites ?? [], i);
    const s = { ...session, messages: session.messages.slice(0, i), updatedAt: now.toISOString() };
    return { session: withFavorites(s, fav.list), changed: true };
}

/**
 * 最后一批 assistant 气泡的下标：从末尾往前，和最后一条同一个 gen 的连续那几条。
 * 最后一条不是 assistant → []。最后一条没有 gen（老数据 / 手改的）→ 只算它自己。
 */
export function lastBatch(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const last = list[list.length - 1];
    if (!last || last.role !== 'assistant' || last.letter) return [];   // Alter 收到的信不是一批回复：不能被重说换掉
    const out = [];
    for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m.role !== 'assistant' || (last.gen ? m.gen !== last.gen : i !== list.length - 1)) break;
        out.unshift(i);
    }
    return out;
}

/**
 * 「重新生成」之前要对会话做什么（PHONE_CHOICES.regenerate）：
 *   'replace' 删掉最后一批（收藏跟着没），再拿剩下的去生成；
 *   'append'  什么都不删，新的一批接在后面（旧回复留着）。
 * 最后一条是用户气泡（或会话是空的）：两种都不删，直接生成。
 * @returns {{session: import('./types.js').PhoneSession, removed: number[]}}   removed：删掉的下标（删之前的编号）
 */
export function planRegenerate(session, { now, mode = PHONE_CHOICES.regenerate }) {
    const batch = lastBatch(session.messages);
    if (mode !== 'replace' || !batch.length) return { session, removed: [] };
    return { session: deleteMessages(session, batch, { now }).session, removed: batch };
}

/**
 * 「重新生成」要替换掉的那批气泡的 id（2026-11-29 改的做法，phone-gen.js 用）：
 *   发请求之前【不删】，只记下 id；拼提示时把它们从历史里去掉（模型不该看到要被替换的回复）；
 *   拿到非空的新回复之后，在写回的同一次事务里按 id 删掉（replaceBatch）——这样请求失败 / 马上停止 / 回复为空时旧回复和上面的收藏都还在。
 * mode 'append' 或最后一条不是 assistant → []（什么都不替换）。
 * @returns {string[]}
 */
export function regenerateIds(session, { mode = PHONE_CHOICES.regenerate } = {}) {
    if (mode !== 'replace') return [];
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    return lastBatch(msgs).map(i => msgs[i].id);
}

/** 从历史里去掉这些 id 的气泡（只给拼提示用，不写回；收藏不管） */
export function withoutMessageIds(session, ids) {
    if (!ids?.length) return session;
    const drop = new Set(ids);
    return { ...session, messages: session.messages.filter(m => !drop.has(m.id)) };
}

/**
 * 删掉 id 在 ids 里的气泡（还在的才删；用户在生成期间删掉了的就跳过），收藏按 afterDeleteFloors 跟着没，再把新的一批接到末尾。
 * 重新生成写回时用：删旧的和接新的是同一次写，不会出现「旧的删了、新的没写上」。
 */
export function replaceBatch(session, ids, msgs, { now, newId }) {
    const drop = new Set(ids ?? []);
    const idx = [];
    session.messages.forEach((m, i) => { if (drop.has(m.id)) idx.push(i); });
    const base = idx.length ? deleteMessages(session, idx, { now }).session : session;
    return appendMessages(base, msgs, { now, newId });
}

/** 第 i 个气泡上的收藏（没有 = null） */
export const favoriteAt = (session, i) => (session.favorites ?? []).find(h => h.whole === true && h.from.floor === i) ?? null;

/**
 * 收藏 / 取消收藏第 i 个气泡（同一个气泡再点一次 = 取消）。不改 updatedAt（收藏不算「消息变了」）。
 * @returns {{session, on: boolean}}   on：这次之后是不是收藏着
 */
export function toggleFavorite(session, i, { newId, now }) {
    const had = favoriteAt(session, i);
    if (had) return { session: withFavorites(session, removeHighlight(session.favorites, had.id)), on: false };
    const h = newHighlight({ from: { floor: i, swipe: 0, offset: 0 }, whole: true }, phoneDoc(session.messages), { newId, now });
    if (!h) return { session, on: false };
    return { session: withFavorites(session, addHighlight(session.favorites ?? [], h)), on: true };
}

/**
 * 一次删 / 改备注一组收藏（摘抄页、手机里长按都走它；规则同 highlight.js editHighlights）。
 * @param {{remove?: string[], notes?: Object<string, string>}} edit
 */
export function editFavorites(session, edit) {
    const r = editHighlights(session.favorites ?? [], edit);
    return { session: r.changed ? withFavorites(session, r.list) : session, changed: r.changed, removed: r.removed, noted: r.noted };
}
