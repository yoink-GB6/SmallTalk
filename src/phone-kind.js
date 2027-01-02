// 手机会话是「私聊」还是「群聊」（2026-11-30 拉群；契约 types.js 末尾「群聊」一节）。
// 这个文件不 import 任何东西：phone-auto / phone-calendar / phone-moments / phone-data / ui 都要用这几个判断，
// 放在谁身上都会成环（phone-data 要 import phone-calendar，phone-calendar 又不能 import phone-data）。
//
// 为什么要一个显式的 group 字段，而不是「cards 多于一张 = 群」：群里可以移除成员，移到只剩一个人时它仍然是群
// （历史里有好几个人说的话、有群名和群设定），不能突然变成那张卡的私聊——那样「一张卡只有一个私聊」「朋友圈只有私聊好友参与」都会乱。
// 所以：有 group 对象 = 群聊；没有 group、cards 恰好一张 = 私聊（以前的「单聊」判断一律换成 isPrivateChat）。
// 会话记录和目录条目（'phoneindex' 的条目上 group 是 true）都能直接传进来。

const isObjOrTrue = v => v === true || (v !== null && typeof v === 'object' && !Array.isArray(v));
const isNonEmptyStr = v => typeof v === 'string' && v !== '';

/** 是不是群聊（会话：group 是对象；目录条目：group 是 true） */
export const isGroupChat = s => !!s && isObjOrTrue(s.group);

/** 是不是私聊（不是群，cards 恰好一张非空的卡 id）。以前代码里的「cards.length === 1」都换成它 */
export const isPrivateChat = s => !!s && !isGroupChat(s) && Array.isArray(s.cards) && s.cards.length === 1 && isNonEmptyStr(s.cards[0]);

/**
 * 是不是 Alter 的会话（2027-01-02，types.js「补记：Alter」；会话和目录条目都认）。它没有卡、不是群，所以上面两个对它都是 false：
 * 按「好友」挑会话的地方天然没有它，直接遍历目录的地方要用这个把它排除。【别处不许自己看 alter 字段】
 */
export const isAlterChat = s => !!s && s.alter === true && !isGroupChat(s);

/** 一对一的会话：私聊或 Alter（Sphinx 两边都能玩） */
export const isOneToOne = s => isPrivateChat(s) || isAlterChat(s);

/**
 * 日历事项「给谁」里群的写法：'g:<会话 id>'（卡 id 是我们生成的 uid，不会以 'g:' 开头）。
 * 为什么用会话 id：群没有卡，会话 id 就是群的身份；恢复备份时会话换新 id，phone-backup.js planPhoneImport 给出「备份里的会话 id → 本机的」映射，日历按它换算。
 */
export const GROUP_TARGET_PREFIX = 'g:';
export const groupTarget = sessionId => `${GROUP_TARGET_PREFIX}${sessionId}`;
export const isGroupTarget = t => typeof t === 'string' && t.startsWith(GROUP_TARGET_PREFIX);
export const targetSessionId = t => (isGroupTarget(t) ? t.slice(GROUP_TARGET_PREFIX.length) : null);

/** 一个会话在日历里的「对象」：私聊 = 卡 id；群聊 = 'g:<会话 id>'；别的（坏数据）= null */
export function sessionTarget(s) {
    if (isGroupChat(s)) return isNonEmptyStr(s.id) ? groupTarget(s.id) : null;
    return isPrivateChat(s) ? s.cards[0] : null;
}
