// 桌宠「吃什么」的候选菜：读写存储 + 样式页里的编辑（2026-12-21 第四步追加）。纯规则在 src/pet-food.js；契约见 src/types.js 末尾桌宠第四步那一节。
// 全局一份（不分哪只桌宠），IndexedDB 固定键 petfood；默认值不落盘（没改过 = 没有记录），改回默认 / 「恢复默认」= 删记录。
// 写之前过手机写闸（只读页 / 停止保存 / 正在恢复不写），读-改-写一个事务。不发任何请求。
// 本模块只在函数体里用别的 ui 模块（循环依赖规矩）。

import { store } from '../../../store.js';
import { h, toast } from '../../dom.js';
import { confirmBox } from '../../dialog.js';
import { PET_FOOD_KEY, PET_FOOD_LIMITS, foodItemsOf, foodWrite, cleanFoodItem, isDefaultFood, splitFoodInput, addFoods } from '../../../pet-food.js';
import { phoneWriteBlocked } from '../phone-store.js';   // 只在函数体里调用

/** 现在生效的候选菜（没改过 / 坏了 = 默认）。读不出存储也用默认 */
export async function readPetFood() {
    try { return foodItemsOf(await store.get(PET_FOOD_KEY)); } catch { return foodItemsOf(null); }
}

/**
 * 改候选菜：fn(当前列表) → 新列表（null = 不写）。等于默认 = 删记录。不能写抛带原因的 Error。返回写完的列表
 * @param {(items: string[]) => string[]|null} fn
 */
export async function editPetFood(fn) {
    const why = phoneWriteBlocked();
    if (why) throw new Error(why);
    let out = null;
    await store.transact([PET_FOOD_KEY], ([old]) => {
        const next = fn(foodItemsOf(old));
        if (!next) return [];
        const w = foodWrite(next);
        out = w.del ? foodItemsOf(null) : w.value.items;
        if (w.del) return old === undefined ? [] : [{ del: PET_FOOD_KEY }];
        return [{ set: PET_FOOD_KEY, value: w.value }];
    });
    return out;
}

/**
 * 样式页「桌宠」一栏里语录下面的「吃什么」列表（pet-settings.js 调）：
 *   标题行「吃什么」+「恢复默认」pet-food-reset（已经是默认时灰着）；
 *   列表 pet-food-list：每道 pet-food-row = 文字框 pet-food-text（改完离开就存；清空 = 删）+「删除」pet-food-del；
 *   最下面一行添加：多行文本框 pet-food-new-text（一次能贴好几道）+「添加」pet-food-add（回车是换行，不是添加）。
 * @param {HTMLElement} el
 */
export async function renderPetFood(el) {
    const items = await readPetFood();
    const redraw = () => renderPetFood(el);
    const save = fn => editPetFood(fn).then(redraw).catch(e => toast(`没有保存：${e?.message ?? e}`, 'error'));
    const btn = (fk, text, onclick, disabled = false) => { const b = h('button', { type: 'button', class: 'btn', 'data-fk': fk, onclick }, text); b.disabled = disabled; return b; };
    const rows = items.map((t, i) => {
        const input = h('input', { type: 'text', class: 'pet-talk-text', 'data-fk': 'pet-food-text', maxLength: PET_FOOD_LIMITS.itemChars, 'aria-label': '菜名' });
        input.value = t;
        // 按原文找那一道再改（列表可能在别处变过）：找不到就不改
        input.onchange = () => save(list => {
            const k = list.indexOf(t);
            if (k < 0) return null;
            const v = cleanFoodItem(input.value);
            const next = list.filter((_, j) => j !== k);
            if (v && !next.includes(v)) next.splice(k, 0, v);
            return next;
        });
        return h('div', { class: 'pet-talk-row', 'data-fk': 'pet-food-row', 'data-i': String(i) }, input,
            btn('pet-food-del', '删除', () => save(list => (list.includes(t) ? list.filter(x => x !== t) : null))));
    });
    // 第五步（用户定的）：多行文本框，一次加好几道——一行一道，同一行里用顿号 / 逗号 / 分号隔开的也拆开（src/pet-food.js splitFoodInput）。
    //   回车是换行（项目规矩：回车一律换行），只有点「添加」才加。超过条数上限时加到满为止，提示还有几道没加。
    const newText = h('textarea', { class: 'pet-talk-text pet-food-new', 'data-fk': 'pet-food-new-text', rows: 2, placeholder: '加菜：一行一道，或用顿号、逗号隔开', 'aria-label': '加菜' });
    const add = () => {
        let left = 0;
        save(list => {
            if (!splitFoodInput(newText.value, list).length) return null;
            if (list.length >= PET_FOOD_LIMITS.items) { left = -1; return null; }
            const r = addFoods(list, newText.value);
            left = r.left;
            return r.items;
        }).then(() => {
            if (left === -1) toast(`最多 ${PET_FOOD_LIMITS.items} 道，加不进去了`, 'error');
            else if (left > 0) toast(`最多 ${PET_FOOD_LIMITS.items} 道，还有 ${left} 道没加`, 'error');
        });
    };
    const reset = async () => {
        if (!await confirmBox('「吃什么」的菜换回自带的那一份？你改过的会丢掉。', { title: '恢复默认', ok: '恢复默认' })) return;
        // 直接删记录（= 用默认）
        const why = phoneWriteBlocked();
        if (why) { toast(why, 'error'); return; }
        try { await store.transact([PET_FOOD_KEY], ([old]) => (old === undefined ? [] : [{ del: PET_FOOD_KEY }])); } catch (e) { toast(`没有保存：${e?.message ?? e}`, 'error'); return; }
        await redraw();
    };
    el.replaceChildren(
        h('div', { class: 'pet-talk-head' },
            h('span', { class: 'pet-talk-card' }, '吃什么', h('small', { class: 'dim pet-food-note', 'data-fk': 'pet-food-note' }, '所有桌宠共用')),
            btn('pet-food-reset', '恢复默认', () => { reset(); }, isDefaultFood(items))),
        h('div', { class: 'pet-talk-list', 'data-fk': 'pet-food-list' }, ...rows),
        h('div', { class: 'pet-talk-row pet-talk-new' }, newText, btn('pet-food-add', '添加', add)),
    );
}
