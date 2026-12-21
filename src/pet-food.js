// 桌宠菜单里「吃什么」的候选菜（2026-12-21 第四步追加，用户定的）：纯函数，单元测试直接跑（test/pet-food.test.mjs）。
// 契约见 src/types.js 末尾「补记：桌宠的图片帧、语录和「吃什么」」。读写界面在 src/ui/phone/pet/pet-food-ui.js，掷骰子在引擎 pet.js。
//
// 全局一份（不分哪只桌宠）。存储：IndexedDB 固定键 petfood = { v: 1, items: string[] }。
//   用户没改过 = 没有这条记录，用自带的 PET_FOOD_DEFAULT（默认值不落盘）；改完正好等于默认 / 点了「恢复默认」= 删掉这条记录。
//   items 可以是空数组（用户把菜全删了）：菜单里「吃什么」灰着。
// 坏数据（形状不对）读入当成"没改过"（用默认），页面照常。

export const PET_FOOD_KEY = 'petfood';

/** 自带的候选菜（中餐为主，家常 / 外卖都有） */
export const PET_FOOD_DEFAULT = Object.freeze([
    '黄焖鸡米饭', '麻辣烫', '兰州拉面', '酸菜鱼', '番茄炒蛋盖饭', '宫保鸡丁', '鱼香肉丝', '红烧肉',
    '水饺', '小笼包', '螺蛳粉', '重庆小面', '沙县小吃', '煲仔饭', '烤肉饭', '麻辣香锅',
    '火锅', '烧烤', '肠粉', '炒河粉', '酸辣粉', '披萨', '汉堡', '寿司',
]);

export const PET_FOOD_LIMITS = Object.freeze({
    itemChars: 20,   // 一道菜最多几个字（按字符算，超出截断）
    items: 100,      // 最多几道
});

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 一道菜：去控制字符、合并空白、去首尾空白、截到 itemChars；空的 = '' */
export function cleanFoodItem(s) {
    const t = String(s ?? '').slice(0, 1000).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return [...t].slice(0, PET_FOOD_LIMITS.itemChars).join('').trim();
}

/** 一串菜 → 清洗过的（空的不要、逐字重复的只留第一道、最多 items 道） */
export function cleanFoodList(list) {
    const out = [], seen = new Set();
    for (const v of Array.isArray(list) ? list.slice(0, PET_FOOD_LIMITS.items * 4) : []) {
        if (typeof v !== 'string') continue;
        const t = cleanFoodItem(v);
        if (!t || seen.has(t)) continue;
        seen.add(t);
        out.push(t);
        if (out.length >= PET_FOOD_LIMITS.items) break;
    }
    return out;
}

/** 一次加好几道时认的分隔：换行，以及同一行里的顿号、逗号（中英文）、分号（中英文） */
const FOOD_SPLIT = /[\r\n、,，;；]+/;

/**
 * 「添加」栏里贴进来的一段文字 → 要加的菜（2026-12-21 第五步，用户定的）：一行一道，同一行里用顿号 / 逗号 / 分号隔开的也拆开；
 * 每道照 cleanFoodItem 清洗（去首尾空白、超长截断），空的丢掉；这段里自己重复的、和已有的（existing）重复的都不要。不管条数上限（由 addFoods 管）。
 * @param {string} text
 * @param {string[]} [existing]
 * @returns {string[]}
 */
export function splitFoodInput(text, existing = []) {
    const seen = new Set(existing);
    const out = [];
    for (const part of String(text ?? '').slice(0, 20000).split(FOOD_SPLIT)) {
        const t = cleanFoodItem(part);
        if (!t || seen.has(t)) continue;
        seen.add(t);
        out.push(t);
    }
    return out;
}

/**
 * 把一段文字里的菜加到列表末尾（加到 PET_FOOD_LIMITS.items 满为止）。
 * @param {string[]} items  现在的列表
 * @param {string} text
 * @returns {{items: string[], added: number, left: number}}  left = 因为满了没加进去的道数
 */
export function addFoods(items, text) {
    const fresh = splitFoodInput(text, items);
    const room = Math.max(0, PET_FOOD_LIMITS.items - items.length);
    const take = fresh.slice(0, room);
    return { items: [...items, ...take], added: take.length, left: fresh.length - take.length };
}

/** 存储 / 备份里的一条 → {v: 1, items}；形状不对 = null（= 没改过） */
export function normalizePetFood(rec) {
    if (!isObj(rec) || !Array.isArray(rec.items)) return null;
    return { v: 1, items: cleanFoodList(rec.items) };
}

/** 现在生效的列表：有记录用记录的，没有 / 坏了用默认 */
export function foodItemsOf(rec) {
    return normalizePetFood(rec)?.items ?? [...PET_FOOD_DEFAULT];
}

/** 和默认的一模一样（顺序也一样） */
export const isDefaultFood = items => items.length === PET_FOOD_DEFAULT.length && items.every((t, i) => t === PET_FOOD_DEFAULT[i]);

/**
 * 编辑后要写的东西：等于默认 = 删掉记录（{del: true}），否则 {value: {v: 1, items}}。
 * @param {string[]} items
 */
export function foodWrite(items) {
    const clean = cleanFoodList(items);
    return isDefaultFood(clean) ? { del: true } : { value: { v: 1, items: clean } };
}

/**
 * 整体备份 / 镜像恢复：备份里的并进本机的（取并集，本机的在前，不删本机的，不问）。
 *   本机没记录 = 本机现在用的是默认，以默认为本机那一边。备份里没有 / 坏了 = 不动。
 * @param {any} local      本机存储里的（可以没有）
 * @param {any} incoming   备份里的（{v, items} 或直接一个数组）
 * @returns {{value: Object|null, added: number}}  value null = 不写
 */
export function mergePetFood(local, incoming) {
    const inc = Array.isArray(incoming) ? cleanFoodList(incoming) : normalizePetFood(incoming)?.items;
    if (!inc) return { value: null, added: 0 };
    const mine = foodItemsOf(local);
    const merged = cleanFoodList([...mine, ...inc]);
    const added = merged.length - mine.length;
    if (!added) return { value: null, added: 0 };
    return { value: { v: 1, items: merged }, added };
}

/**
 * 掷一次：从列表里随机挑一道，尽量别和上一次一样（只有一道时只能是它）。空列表 = null。
 * @param {string[]} items
 * @param {string|null} last
 * @param {() => number} [rand]
 */
export function rollFood(items, last = null, rand = Math.random) {
    if (!items.length) return null;
    const pool = items.length > 1 ? items.filter(t => t !== last) : items;
    return pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))];
}
