// 列表顶上的搜索栏（输入框 + 「取消」 + 一句「没有找到」）。Meetup（meetup-search.js）和人设页（tab-persona.js）共用。
// 样子照手机 Chat 里 Chats 搜索（ui/phone/chat/chat-find.js）：同一套 class（ph-find-bar / ph-find-input / ph-find-clear）。
//
// 只管"画三个节点"和"关键词怎么归一"；开 / 关、过滤、排序、后退键都归调用方（两边各有各的规矩，见各自文件头）。
// 本模块是叶子（只导入 dom.js），不参与循环依赖。

import { h } from './dom.js';

/** 关键词 / 被搜的文字的归一：转成字符串、去前后空白、转小写（不分大小写的子串匹配用） */
export const normQuery = s => String(s ?? '').trim().toLowerCase();

/**
 * 画搜索栏。返回 { bar, input, none }：bar = 输入框所在的一行，none = 「没有找到」（默认 hidden，调用方按命中数切换）。
 * fk：`data-fk` 前缀，生成 `<fk>-input` / `<fk>-close` / `<fk>-bar` / `<fk>-none`（测试靠这些找节点，所以由调用方传、保持原值）。
 * placeholder / inputLabel：输入框的占位字和 aria-label；closeLabel：「取消」按钮的 aria-label。
 * onInput：输入时调；onClose：点「取消」时调。
 */
export function buildFindBar({ fk, placeholder, inputLabel, closeLabel = '关闭搜索', onInput, onClose }) {
    const input = h('input', { type: 'search', class: 'ph-me-input ph-find-input', 'data-fk': `${fk}-input`, placeholder, 'aria-label': inputLabel,
        autocomplete: 'off', enterkeyhint: 'search', oninput: () => onInput() });
    const close = h('button', { type: 'button', class: 'btn ph-find-clear', 'data-fk': `${fk}-close`, 'aria-label': closeLabel, onclick: () => onClose() }, '取消');
    const bar = h('div', { class: 'ph-find-bar', 'data-fk': `${fk}-bar` }, input, close);
    const none = h('p', { class: 'dim', 'data-fk': `${fk}-none`, hidden: true, style: 'text-align:center;margin:12px 0' }, '没有找到');
    return { bar, input, none };
}
