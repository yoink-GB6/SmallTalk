// 手机聊天里的「拍一拍」（2026-12-09，彩蛋，仿微信）。纯函数，Node 里可测（test/phone-pat.test.mjs）。契约见 types.js「拍一拍」。
//
// 两个方向：
//   用户拍角色：聊天室里双击对方头像（群里双击某个成员的头像）→ 往会话里写一条 role 'system' 的通知条，
//     再像发了一条消息一样排队给对方发一次请求（2026-12-12 用户改的：以前【不发请求】，理由是「双击很容易误触，误触一次就花一次额度不划算」，
//     结果用户拍了对方没反应）。算用户亲手发的（不是自动请求）：和连续发的消息合成一次排队、没有停止；连拍几下由 chat-room.js 攒一会儿再发（只一次请求）。
//     那次请求最后一条 system 带 patReplyNote，对方可以回话、回拍（[拍一拍]）或只写 [不发]。
//   角色拍用户：角色回复里【单独一行】[拍一拍]（隐藏标记，不显示成气泡）→ 写一条通知条。只在用户亲手发的请求和重新生成里执行，
//     自动请求 / 接话请求不执行（同 [收款] / [换头像]）。群里由说这一行的成员（气泡的 from）来拍。
//
// 消息形状（和群通知 notice、亲属卡扣款通知 kinpay 同一路：role 'system' + 一个标识字段）：
//   {id, role: 'system', content: 写入那一刻拼好的文字（给不认识 pat 的旧页面显示）, at, pat: {from, to, suffix?}}
//   from / to：'me'（用户）或卡 id；两边恰好有一边是 'me'。suffix：被拍的那一方的后缀（写入那一刻的，之后改后缀不影响已有的通知）。
//   显示：按 pat + 【现在】的名字现拼（patText），卡改名 / 改备注后跟着变；发给模型：历史里一行「[拍一拍通知] …」（patPromptLine）。
//
// 后缀（「拍了拍我的肩膀」里的「的肩膀」）：
//   我的：PhoneRecord.profile.patSuffix（Me →「聊天设置」里改；跟着个人资料走，进备份、算设置）；
//   角色的：PhoneSession.patSuffix（只在私聊上；角色回复里单独一行 [拍一拍后缀:的脑袋] 设、[拍一拍后缀:] 清掉；同样只在平时的请求里执行）。

/** 后缀最长几个字（按码点） */
export const PAT_SUFFIX_MAX = 20;

/** 历史里那一行的开头（模型照抄一行时 splitReply 按它丢掉）。故意和标记 [拍一拍] 不一样：[拍一拍通知] 不会被当成标记 */
export const PAT_PROMPT_PREFIX = '[拍一拍通知]';

const isStr = v => typeof v === 'string';
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 后缀的规范化：压成一行（\s 包括各种换行）、去首尾空白、最长 PAT_SUFFIX_MAX 字；空 = undefined（不写这个键） */
export function cleanPatSuffix(v) {
    if (!isStr(v)) return undefined;
    const t = Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, PAT_SUFFIX_MAX).join('').trim();
    return t || undefined;
}

/** 一端（'me' 或卡 id）合法不合法 */
const endOk = v => isStr(v) && v !== '' && v.length <= 200;

/**
 * PhoneMessage.pat 的规范化（phone-data.js normalizeMessages 调；只在 role 'system' 上认）：
 * from / to 都是非空字符串、恰好一边是 'me'；suffix 按 cleanPatSuffix。坏了 = null（这一行退回普通灰字）。
 */
export function normalizePat(p) {
    if (!isObj(p) || !endOk(p.from) || !endOk(p.to)) return null;
    if ((p.from === 'me') === (p.to === 'me')) return null;
    const out = { from: p.from, to: p.to };
    const sf = cleanPatSuffix(p.suffix);
    if (sf) out.suffix = sf;
    return out;
}

/** 这条消息是不是（认得出的）拍一拍通知 */
export const isPatMessage = m => m?.role === 'system' && !!normalizePat(m.pat);

/**
 * 界面上那条小灰字（也是写进 content 的文字）：
 *   我拍别人：「你拍了拍 阿明的脑袋」；别人拍我：「阿明 拍了拍你的肩膀」。
 * @param {{from: string, to: string, suffix?: string}} pat   规范化过的
 * @param {(id: string) => string} nameOf   卡 id → 显示名（私聊：备注 > 卡名；群：卡名）
 */
export function patText(pat, nameOf) {
    const sf = pat.suffix ?? '';
    const name = id => String(nameOf?.(id) || '').trim() || '对方';
    return pat.from === 'me' ? `你拍了拍 ${name(pat.to)}${sf}` : `${name(pat.from)} 拍了拍你${sf}`;
}

/**
 * 发给模型的历史里的那一行（buildPhonePrompt 把它当 system 行，和群通知 / 朋友圈事件一样相邻的合成一条）。
 *   私聊（nameOf 不给）：模型就是这个角色——「[拍一拍通知] 小雨拍了拍你的脑袋」/「[拍一拍通知] 你拍了拍小雨的肩膀」；
 *   群聊：「[拍一拍通知] 小雨拍了拍阿明」/「[拍一拍通知] 阿明拍了拍小雨的肩膀」（名字用提示里的称呼）。
 * @param {{from: string, to: string, suffix?: string}} pat
 * @param {{userName: string, nameOf?: (id: string) => string}} o
 */
export function patPromptLine(pat, { userName, nameOf = null }) {
    const sf = pat.suffix ?? '';
    const user = userName || '对方';
    const other = id => (nameOf ? String(nameOf(id) || '').trim() || '一位成员' : '你');
    const text = pat.from === 'me' ? `${user}拍了拍${other(pat.to)}${sf}` : `${other(pat.from)}拍了拍${user}${sf}`;
    return `${PAT_PROMPT_PREFIX} ${text}`;
}

/** 历史里拍一拍那一行被模型照抄进回复：不变成气泡 */
export const isPatEchoLine = line => isStr(line) && line.trim().startsWith(PAT_PROMPT_PREFIX);

/** 造一条通知消息（phone-store.js 写入用）。content = 写入那一刻的显示文字；from / to 不合法 = null */
export function makePatMessage({ id, from, to, suffix, at, nameOf }) {
    const pat = normalizePat({ from, to, suffix });
    if (!pat) return null;
    return { id, role: 'system', content: patText(pat, nameOf), at, pat };
}

// ───────────────────────────── 回复里的两个标记 ─────────────────────────────

// 整行恰好是 [拍一拍]（全角括号 / 【】也行）
const PAT_LINE = /^\s*[[［【]\s*拍一拍\s*[\]］】]\s*$/;
// 整行恰好是 [拍一拍后缀:xxx]（冒号半角全角都行；后缀可以是空的 = 清掉）
const SUFFIX_LINE = /^\s*[[［【]\s*拍一拍后缀\s*[:：]\s*([^\]］】\n]*?)\s*[\]］】]\s*$/;

/**
 * 一行是不是拍一拍的标记：是 → 去掉（line: ''），pat: true 或 suffix: 字符串（'' = 清掉）；不是 → 原样。
 * @returns {{line: string, pat: boolean, suffix: string|null}}
 */
export function stripPatToken(line) {
    const src = String(line ?? '');
    if (PAT_LINE.test(src)) return { line: '', pat: true, suffix: null };
    const m = SUFFIX_LINE.exec(src);
    if (m) return { line: '', pat: false, suffix: cleanPatSuffix(m[1]) ?? '' };
    return { line: src, pat: false, suffix: null };
}

/** 流式中没写完的那一行像是拍一拍标记的开头（「[拍」「[拍一拍」「[拍一拍后缀:的」）：先不当「正在输入」的内容交出去 */
export const isPatTokenPrefix = pending => /^[[［【]\s*拍(?:一(?:拍.*)?)?$/.test(String(pending ?? ''));

/**
 * 固定规则（第一条 system 里，phone-prompt.js fixedRules 的 patRule；平时的请求和自动请求一样拼，私聊群聊各一版）。
 * 不在「规则」开关页单列、也不跟任何开关：无条件拼（彩蛋，文字很短；关不掉也不会多发请求）。
 */
export const PAT_RULE = '想拍拍对方时（像微信的「拍一拍」），单独一行写 [拍一拍]，聊天里会显示「你拍了拍对方」；对方拍你时，聊天记录里会有一行「[拍一拍通知] …」。'
    + '可以单独一行写 [拍一拍后缀:的脑袋] 设置别人拍你时后面显示的字（显示成「拍了拍你的脑袋」），写 [拍一拍后缀:] 就清掉。偶尔用，不要每次都拍。';
export const GROUP_PAT_RULE = '群成员想拍拍对方时（像微信的「拍一拍」），在自己那一行只写 [拍一拍]（比如「名字：[拍一拍]」）；对方拍谁时，聊天记录里会有一行「[拍一拍通知] …」。偶尔用，不要每次都拍。';

/**
 * 用户拍了一下、排队给对方发的那一次请求（2026-12-12）：最后一条 system 里的说明（phone-gen.js 在会话最后一条是「用户拍别人」的通知、而且不是自动请求时给）。
 * 只动最后一条 system：第一条 system 和历史逐字节不变（提示缓存；自动请求的历史里同样有那行「[拍一拍通知]」）。
 * withUser = 同时还有对方没回过的消息（那就正常回话，不提「可以不回」）；target = 群里被拍的成员的称呼（私聊不用）。
 */
export function patReplyNote({ group = false, withUser = false, target = '' } = {}) {
    if (group) {
        const who = target || '被拍的成员';
        return withUser
            ? `对方刚才还拍了拍${who}：${who}可以顺带回应一下。`
            : `最后那条是对方拍了拍${who}：${who}可以回应（说句话，或者也拍拍对方），也可以只写 [不发] 不理。`;
    }
    return withUser
        ? '对方刚才还拍了拍你：可以顺带回应一下。'
        : '最后那条是对方拍了拍你：你可以回应（说句话，或者也拍拍对方），也可以只写 [不发] 不理。';
}

/**
 * 重新生成时别重复拍：被换掉的那批前面紧挨着的拍一拍通知里，已经有这个人拍过用户的，就不再拍一次
 * （角色拍用户的通知写在那批气泡的最前面，重新生成只换气泡、不删通知）。
 * @param {Object[]} messages   会话消息（现读的）
 * @param {string[]} replaceIds 要被换掉的那批的 id
 * @param {string} from         这次要拍的人（卡 id）
 */
export function alreadyPatted(messages, replaceIds, from) {
    if (!replaceIds?.length) return false;
    const drop = new Set(replaceIds);
    const first = messages.findIndex(m => drop.has(m.id));
    if (first < 0) return false;
    for (let i = first - 1; i >= 0; i--) {
        const m = messages[i];
        const p = m?.role === 'system' ? normalizePat(m.pat) : null;
        if (!p) break;
        if (p.to === 'me' && p.from === from) return true;
    }
    return false;
}
