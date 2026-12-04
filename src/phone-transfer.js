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
