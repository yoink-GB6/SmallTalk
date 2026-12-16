// 「批量」模式的那一排按钮：全选 / 全不选、导出、删除、取消，加一句「已选 N 个」。人设页、脚本页、世界书页共用
// （三处原来各抄了一份，几乎逐字相同；2026-12-17 收成这一个）。
//
// 只合"这一排怎么画、全选怎么算"，不管批量模式本身（进入 / 退出、勾选框怎么画、导出和删除做什么都归调用方）。
// 两条用户定过的规矩在这里只写一次：
//   · 「全选」只选【看得见的】items（搜索开着时调用方只传命中的，所见即所得）；已经全勾时再点 = 全不选。
//   · 导出不写任何东西，所以只读时也能用（只看有没有勾）；删除是否禁用由调用方给（只读 / 生成中 / 没勾）。
// 其余没有的（Meetup 存档树、表情包库、手机多选、Reading、Music、摘抄页）形态不同，不走这里。
//
// 本模块是叶子（只导入 dom.js）。

import { h } from './dom.js';

/**
 * 返回这一排的节点数组（调用方 replaceChildren / append 进自己的容器）。
 * @param {Object} o
 * @param {any[]} o.items              现在看得见、能被勾的项
 * @param {Set<any>} o.picked          已勾的集合（调用方的那个 Set，这里会直接改它）
 * @param {(item:any)=>any} [o.keyOf]  项 → 放进 picked 的值（默认项本身；人设 / 脚本放 id）
 * @param {() => void} o.rerender      勾选变了之后重画
 * @param {number} o.count             已选几个（调用方按自己的口径算：世界书只数还在的那些）
 * @param {string} o.unit              「已选 N <unit>」的量词：个 / 本
 * @param {boolean} o.delDisabled      删除按钮禁用（只读 / 生成中 / 没勾）
 * @param {() => void} o.onExport
 * @param {() => void} o.onDelete
 * @param {() => void} o.onCancel
 * @param {boolean} [o.countFirst]     「已选 N」放在全选后面（世界书）；默认放最后（人设、脚本）
 * @param {{all:Object, count:Object, export:Object, del:Object, cancel:Object}} o.attrs   各节点自己的属性（id / data-fk / title / class），
 *        由调用方给，保证测试和样式靠的选择器原样不变（连 `type: 'button'` 也由调用方写：世界书那一排原来没有）
 */
export function selectBar({ items, picked, keyOf = x => x, rerender, count, unit, delDisabled, onExport, onDelete, onCancel, countFirst = false, attrs }) {
    const all = items.length > 0 && items.every(x => picked.has(keyOf(x)));
    const allBtn = h('button', { ...attrs.all, disabled: !items.length, title: '全部勾上；已经全勾时再点就全不选',
        onclick: () => { picked.clear(); if (!all) for (const x of items) picked.add(keyOf(x)); rerender(); } }, all ? '全不选' : '全选');
    const countEl = h('span', { class: 'dim', ...attrs.count }, `已选 ${count} ${unit}`);
    const exportBtn = h('button', { ...attrs.export, disabled: !count, onclick: onExport }, '导出');
    const delBtn = h('button', { ...attrs.del, disabled: delDisabled, onclick: onDelete }, '删除');
    const cancelBtn = h('button', { ...attrs.cancel, onclick: onCancel }, '取消');
    return countFirst ? [allBtn, countEl, exportBtn, delBtn, cancelBtn] : [allBtn, exportBtn, delBtn, cancelBtn, countEl];
}
