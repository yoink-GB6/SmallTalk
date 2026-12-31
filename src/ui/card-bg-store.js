// RP 聊天页按角色卡的背景图的存取（键 'cardbg:<cardId>'；形状和容错在 ../cardbg.js，契约见 types.js「补记：RP 页按角色卡的背景图」）。
// 写入走 state.js patchPhone——名字叫 phone，其实是"排在写入链后面、一个事务里先读后写"的公共写入口（音乐、读书也走它）：
//   只读标签页 / 停止保存 / 恢复备份时一律拒绝，不会插进恢复的读快照和写事务之间。
// 删卡时这个键由 archive.js deleteCard 和卡在同一个事务里删；备份 / 恢复 / 镜像按键走（backup.js、mirror.js），不经这里。

import { store } from '../store.js';
import { cardBgKey, normalizeCardBg } from '../cardbg.js';
import { persist, patchPhone, readOnlyText, STOPPED_TEXT } from './state.js';
import { restoreActive } from './backup.js';   // 循环依赖：只在函数体里调用

/** 现在能不能改背景图：不能就返回给人看的原因，能改返回 null。生成中照样能换（和正在写的那条消息没关系） */
export function cardBgBlocked() {
    if (persist.readOnly) return readOnlyText();
    if (persist.stopped) return STOPPED_TEXT;
    if (restoreActive()) return '正在恢复备份，请稍等';
    return null;
}

let last = Promise.resolve();   // 最近一次写：读之前先等它，免得「拖完拉条马上切走又切回来」读到旧值

/** 读一张卡的背景图；没设 / 记录坏了 = null。只读标签页也能读 */
export async function getCardBg(cardId) {
    if (!cardId) return null;
    await last;
    return normalizeCardBg(await store.get(cardBgKey(cardId)));
}

/** 一个事务里读出本机这条、交给 change 算新值（null = 删掉，undefined = 不动）。被拒 / 失败抛带原因的 Error */
async function patch(cardId, change) {
    const why = cardBgBlocked();
    if (why) throw new Error(why);
    const key = cardBgKey(cardId), cardKey = `card:${cardId}`;
    const p = patchPhone([key, cardKey], ([cur, card]) => {
        // 卡已经被删了（排队期间删的）：不写，免得留下一条没人认领的图。当前卡可能还没落过盘，不算
        if (card === undefined && cardId !== persist.cardId) throw new Error('这张卡已经不在了');
        const next = change(normalizeCardBg(cur));
        if (next === undefined) return [];
        if (next) return [{ set: key, value: next }];
        return cur === undefined ? [] : [{ del: key }];
    });
    last = p.catch(() => {});
    await p;
}

/**
 * 改一张卡的背景：只改给了的字段（换图时清晰度 / 明暗留着）。给 img = 换成自选图片（去掉 mode），给 mode = 用纯色 / 明确用卡面图（去掉存着的图）。
 * 只给 blur / light 不改是哪一种；自动状态拖回默认值 = 记录删掉。
 * @param {string} cardId
 * @param {{img?: string, mode?: 'plain'|'card', blur?: number, light?: number}} fields
 */
export const setCardBg = (cardId, fields) => patch(cardId, cur => {
    const next = { ...cur, ...fields };
    if (fields.img !== undefined) delete next.mode;
    else if (fields.mode !== undefined) delete next.img;
    const bg = normalizeCardBg(next);
    if (!bg && fields.img !== undefined) throw new Error('这张图用不了');
    return bg;
});

/** 回到自动（没开全局美化时点「用卡面图」）：整条记录删掉，清晰度 / 明暗也回默认 */
export const clearCardBg = cardId => patch(cardId, () => null);

/** 打开全局美化那一下：记录是「明确用卡面图」就删掉（回到自动，让位给美化）；自选图片、用纯色、只有拉条值的都不动 */
export const dropCardMark = cardId => patch(cardId, cur => (cur?.mode === 'card' ? null : undefined));
