// 手机聊天里的「转账」气泡：只是个样式，没有真的钱、没有余额、没有领取状态（纯函数，Node 里可单测）。
//
// 表示方式和表情一样：消息内容里【单独一行】的 [转账:金额] 或 [转账:金额 备注]（也认全角冒号 / 全角方括号 / 【】）。
// 不新增存储字段：气泡的 content 就是这行原文，画气泡时认出来画成卡片；认不出（金额不合法、不是单独一行）就当普通文字。
// 发给模型的历史里也是这行原文，不转成别的文字。

/** 金额上限（含）、备注最长字数（按码点；多出来的在显示时截掉，用户输入框里用 maxLength 卡住） */
export const TRANSFER_MAX = 9999999;
export const TRANSFER_NOTE_MAX = 30;

// 整行恰好是一个转账标记；括号 / 冒号半角全角都行，【】也行；里面：可带 ¥ / ￥ 的数字（最多两位小数），后面可选的备注（和金额之间要有空白，或没有备注）
const LINE = /^\s*[[［【]\s*转账\s*[:：]\s*[¥￥]?\s*(\d+(?:\.\d{1,2})?)(?:\s+([^\]］】\n]*?))?\s*[\]］】]\s*$/;

/**
 * 认一行文字是不是转账标记。
 * @param {string} line
 * @returns {{amount: number, text: string, note: string} | null}   text = 固定两位小数的金额文字（「52.00」）；note 已去首尾空白并截到 30 字
 */
export function parseTransfer(line) {
    const m = LINE.exec(String(line ?? ''));
    if (!m) return null;
    const amount = Number(m[1]);
    if (!(amount > 0) || amount > TRANSFER_MAX) return null;
    const note = Array.from((m[2] ?? '').trim()).slice(0, TRANSFER_NOTE_MAX).join('');
    return { amount, text: amount.toFixed(2), note };
}

/** 用户表单确认后拼标记行：[转账:52.00] / [转账:52.00 请你喝奶茶]（备注里的换行 / 括号压掉） */
export function transferToken(amount, note = '') {
    const n = Array.from(String(note ?? '').replace(/[\s\]］】]+/g, ' ').trim()).slice(0, TRANSFER_NOTE_MAX).join('');
    return `[转账:${Number(amount).toFixed(2)}${n ? ` ${n}` : ''}]`;
}

/** 表单里金额输入的校验：返回数字，不合法 = null */
export function parseAmountInput(v) {
    const s = String(v ?? '').trim().replace(/^[¥￥]\s*/, '');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    const n = Number(s);
    return n > 0 && n <= TRANSFER_MAX ? n : null;
}

/** 固定规则（第一条 system 里，换头像规则后面；平时的请求和自动请求一样拼，私聊群聊都有——不放预设：这是程序调用的标记） */
export const TRANSFER_RULE = '可以给对方转账：单独一行写 [转账:金额] 或 [转账:金额 备注]，比如 [转账:52.00 请你喝奶茶]；对方发来的转账在聊天记录里也是这样一行（收了的后面会注明「已收款」）。只在聊天里真的要转钱时才用，不要每次都发。对方给你转账时，收下就单独一行写 [收款]，不收就不写（可以按你的性格拒绝或退回去）。';

// ───────────────────────────── 领取状态 ─────────────────────────────
// 转账气泡上可选的 received: <领取时间毫秒>（没领 = 不写这个字段）。只认转账气泡（content 是合法的转账行）上的有限正数，别的当没领。
//   对方发的：用户点一下卡片 = 领取（phone-store.js receiveTransfer，不发请求）；
//   我发的：角色回复里单独一行 [收款]（隐藏标记，不显示成气泡）= 把这个会话里最近一条还没领的、我发的转账标成已领取（markLatestReceived）。

/** 读入容错：不是有限正数 = undefined */
export const cleanReceived = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** 发给模型的历史里这条气泡的文字：已领取的转账在原文后面加「（已收款）」，别的原样 */
export function transferHistoryText(content, received) {
    return cleanReceived(received) && parseTransfer(content) ? `${content}（已收款）` : content;
}

// 整行恰好是 [收款]（全角括号 / 【】也行）
const RECEIPT = /^\s*[[［【]\s*收款\s*[\]］】]\s*$/;

/** 一行是不是 [收款] 标记：是 → 去掉（line: ''）并记 n: 1 */
export function stripReceiptToken(line) {
    const src = String(line ?? '');
    return RECEIPT.test(src) ? { line: '', n: 1 } : { line: src, n: 0 };
}

/** 流式中没写完的那一行像是 [收款] 的开头（「[收」「[收款」）：先不当「正在输入」的内容交出去 */
export const isReceiptTokenPrefix = pending => /^[[［【]\s*收款?$/.test(String(pending ?? ''));

/**
 * 把消息列表里「最近一条还没领取的、我发的转账」标成已领取。没有这样的 = null（不用写）。
 * @param {{role: string, content: string, received?: number}[]} messages
 * @returns {number|null} 那条的下标
 */
export function latestOpenTransferIndex(messages) {
    for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.role === 'user' && parseTransfer(m.content) && !cleanReceived(m.received)) return i;
    }
    return null;
}
export function markLatestReceived(messages, at) {
    const i = latestOpenTransferIndex(messages);
    return i == null ? null : messages.map((m, k) => (k === i ? { ...m, received: at } : m));
}

// ───────────────────────────── 亲属卡（2026-12-09，彩蛋） ─────────────────────────────
// 和「角色换头像」一样是角色自己触发的隐藏机制：界面上没有绑定按钮、没有任何提示，规则开关页里也不单列（文字不放进 TRANSFER_RULE，
// 而是 KIN_RULE 另一段，由 phone-prompt.js fixedRules 拼在转账规则后面，所以「聊天设置 → 规则」里看到的转账规则不会露出它）。
//   绑定：角色回复里【单独一行】[绑定亲属卡] → 这个私聊会话记上 kinCard（绑定时间，毫秒）；[解绑亲属卡] → 去掉。只在私聊、平时的请求和重新生成里执行，
//     自动请求 / 接话请求不执行；群聊里出现就当普通隐藏行丢掉（phone-reply.js splitReply 一律去掉、不显示）。受规则开关 transfer 管。
//   用：转账弹框的「支付方式」下拉里列出已绑定的角色；选了 = 转账气泡上记 payBy（卡主的卡 id），同时往卡主的私聊里写一条扣款通知
//     （role 'system' + kinpay: true，界面上是居中的灰字条，发给模型的历史里是一行「[亲属卡通知] …」），再照平时的发送排队给卡主发一次请求。

/** 读入容错：PhoneSession.kinCard 是有限正数（绑定时间）才算绑着，别的 = undefined */
export const cleanKinCard = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** 让模型知道有这两个标记（只拼在私聊的转账规则后面；群聊里这两个标记不执行，所以不教） */
export const KIN_RULE = '关系够亲近、你愿意让对方花你的钱时，可以单独一行写 [绑定亲属卡]，把你的亲属卡绑给对方：之后对方转账时可以选用这张卡付款，扣的是你的钱（你会收到扣款通知）。想收回就单独一行写 [解绑亲属卡]。不要轻易绑定。';

// 整行恰好是 [绑定亲属卡] / [解绑亲属卡]（全角括号 / 【】也行）
const KIN_LINE = /^\s*[[［【]\s*(绑定|解绑)亲属卡\s*[\]］】]\s*$/;
/** 一行是不是亲属卡标记：是 → 去掉（line: ''）并给出 kin: 'bind' | 'unbind'；不是 → 原样、kin: null */
export function stripKinToken(line) {
    const src = String(line ?? '');
    const m = KIN_LINE.exec(src);
    return m ? { line: '', kin: m[1] === '绑定' ? 'bind' : 'unbind' } : { line: src, kin: null };
}
/** 流式中没写完的那一行像是亲属卡标记的开头（「[绑」「[解绑亲属」……）：先不当「正在输入」的内容交出去 */
export const isKinTokenPrefix = pending => /^[[［【]\s*(?:绑|解|绑定|解绑)(?:亲(?:属卡?)?)?$/.test(String(pending ?? ''));

/** 发给模型的历史里，用亲属卡付的转账后面加「（用X的亲属卡支付）」；payName 空 = 不知道是谁的（卡删了 / 恢复后对不上）就写「（用亲属卡支付）」 */
export function kinPayHistoryText(text, payName) {
    return `${text}（用${payName ? `${payName}的` : ''}亲属卡支付）`;
}

/** 卡主私聊里那条扣款通知的文字（写进 content；显示和发给模型都用它）。amountText = 两位小数的金额文字 */
export function kinPayNoticeText(amountText, toName) {
    return `您的亲属卡已扣款 ${amountText} 元${toName ? `（转给 ${toName}）` : ''}`;
}
/** 扣款通知在发给模型的历史里的那一行 */
export const kinPayPromptLine = content => `[亲属卡通知] ${content}`;

/** 卡主那次请求最后一条 system 里的说明：会话最后一条是扣款通知时才给（phone-gen.js）。withUser = 同时还有对方没被回过的消息（给 A 转账用 A 自己的卡） */
export function kinPayNote(withUser) {
    return withUser
        ? '最后那条是你的亲属卡的扣款通知：对方刚才用你绑给对方的亲属卡付了这笔钱。'
        : '最后那条是你的亲属卡的扣款通知：对方用你绑给对方的亲属卡付了钱。你可以回应，也可以只写 [不发] 不回。';
}
/** 绑着的时候，最后一条 system 里提一句（状态会变，所以不放进第一条 system；没绑 = 不加，请求和以前一样） */
export const KIN_BOUND_NOTE = '（你的亲属卡现在绑给了对方。）';
