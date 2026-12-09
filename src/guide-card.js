// 说明书卡（「帝pseek」，2026-12-09）：随页面带的一张默认角色卡，教新用户怎么用这个网站。纯逻辑，不碰 DOM / 存储。
// 卡本身在 presets/guide-card.json（酒馆 V2 格式，真酒馆也能导入），头像单独一个文件 presets/guide-card-avatar.jpg
// （以后换头像只换这一个文件，卡的 JSON 不用动）。什么时候自动放进去、「导入说明书」菜单项，见 ui/guide-card.js 和 types.js「说明书卡」。
//
// 「这张卡在不在」按卡里的一个固定标识判断，【不按名字】：用户可以把它改名，改了名它仍然是那张说明书卡；
// 反过来用户自己写了一张也叫「帝pseek」的卡，也不会被当成说明书卡。
// 标识放在 data.extensions 里（酒馆规定扩展字段原样保留，导出再导入、酒馆来回搬都不会丢）。

/**
 * 卡 JSON 里的标识兼版本号：data.extensions.smalltalk_guide = 正整数（2026-12-09 起是版本号：第一版放出去的是 1，现在是 2；
 * 以后每改一次 presets/guide-card.json 的内容就手动加一）。是正数 = 说明书卡；本机的版本比项目文件里的小 = 启动时原地换成新版（ui/guide-card.js）。
 */
export const GUIDE_MARK_KEY = 'smalltalk_guide';

/** 随页面带的两个文件（相对页面地址；打包白名单里 presets/ 整个目录都带，所以网页版和离线缓存里也有） */
export const GUIDE_CARD_URL = 'presets/guide-card.json';
// 头像 512×512 的 JPEG（用户给的图在浏览器 canvas 上裁成正方形重新编码：原文件里嵌的元数据一个字节都没带过来）
export const GUIDE_AVATAR_URL = 'presets/guide-card-avatar.jpg';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 原始卡 JSON 里说明书卡的版本号：data.extensions.smalltalk_guide 是正的有限数字 → 它；别的（缺失、0、负数、字符串、true……）→ 0（= 不是说明书卡）。
 * @param {any} raw  原始卡 JSON（Card.raw）
 */
export function guideVersionOf(raw) {
    const ext = isObj(raw) && isObj(raw.data) && isObj(raw.data.extensions) ? raw.data.extensions : null;
    const v = ext ? ext[GUIDE_MARK_KEY] : undefined;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** 原始卡 JSON 是不是说明书卡（版本号是正数；老的 1 也算） */
export const isGuideCardRaw = raw => guideVersionOf(raw) > 0;

/** 卡的开场白页数（和 archive.js greetingPager / chat.js setGreetingAt 同一种数法：first_mes + 备选开场白，去掉空的） */
export const guidePageCount = card => isObj(card) ? [card.firstMes, ...(Array.isArray(card.alternateGreetings) ? card.alternateGreetings : [])].filter(Boolean).length : 0;

/**
 * 归一化之后的卡（card.js parseCard 的结果，或存储里 CardRecord.card）是不是说明书卡：看它原样保留的 raw。
 * @param {any} card
 */
export function isGuideCard(card) {
    return isObj(card) && isGuideCardRaw(card.raw);
}

/**
 * 一组卡记录（CardRecord）里有没有说明书卡。坏记录（不是对象、没有 card）跳过，不抛错。
 * @param {any[]} records
 */
export function hasGuideCard(records) {
    return Array.isArray(records) && records.some(r => isObj(r) && isGuideCard(r.card));
}
