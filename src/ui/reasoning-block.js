// 楼层里「思考」的折叠块（2026-12-08）：回复开头的 <think>…</think> 拆出来以后（规则 src/reasoning.js，拆分 pipeline.js displaySplit），
// 画在 .mes_block 里、.mes_text 的正上方，默认收起。聊天区（chat.js）和 Clippings 的「原貌」（clip-look.js）共用。叶子模块（只依赖 dom.js）。
//
// DOM 和 class 用酒馆 1.19.0 的名字（public/index.html #message_template）：
//   <details class="mes_reasoning_details" data-has-content="true">
//     <summary class="mes_reasoning_summary"><div class="mes_reasoning_header_block"><div class="mes_reasoning_header">
//       <span class="mes_reasoning_header_title">思考</span></div></div></summary>
//     <div class="mes_reasoning">…</div>
//   </details>
//   .mes 上同时带 class reasoning（酒馆有思考的楼带它，样式 `.mes:not(.reasoning) .mes_reasoning_details { display: none }` 认它）。
// 和酒馆的差别：酒馆的元素每楼都有（没思考时藏起来），我们没思考就不放这个节点；summary 里没有「想了几秒」、箭头图标和编辑 / 复制 / 删除按钮；
// 思考内容【只当纯文字】（textContent，换行靠 CSS pre-wrap）——酒馆会跑 Markdown，我们从简：不跑 Markdown、不跑显示正则、不渲染前端卡。
// 用户点开 / 收起的状态：同一个节点重画时只换文字，<details> 的 open 不动，所以流式更新、编辑后重画都保留；不存盘，楼层整个重建（删楼、切存档、刷新）后回到收起。

import { $, h } from './dom.js';

/**
 * 按拆分结果画 / 更新 / 拿掉这一楼的思考块。
 * @param {Element} block  这一楼的 .mes_block（.mes_text 的父元素）
 * @param {{reasoning: string, open?: boolean}} split  pipeline.js displaySplit 的结果（open = 还没闭合）
 * @param {{streaming?: boolean}} [opts]  streaming：这一楼正在流式生成（没闭合时标题是「思考中…」，思考还是空的也先把块放出来）
 */
export function paintReasoning(block, { reasoning = '', open = false } = {}, { streaming = false } = {}) {
    if (!block) return;
    const mes = block.closest('.mes');
    let box = $(':scope > .mes_reasoning_details', block);
    const show = Boolean(reasoning) || (streaming && open);
    mes?.classList.toggle('reasoning', show);
    if (!show) { box?.remove(); return; }
    if (!box) {
        box = h('details', { class: 'mes_reasoning_details', 'data-has-content': 'true', 'data-fk': 'mes-reasoning' },
            h('summary', { class: 'mes_reasoning_summary' },
                h('div', { class: 'mes_reasoning_header_block' },
                    h('div', { class: 'mes_reasoning_header' }, h('span', { class: 'mes_reasoning_header_title' })))),
            h('div', { class: 'mes_reasoning' }));
        const text = $(':scope > .mes_text', block);
        if (text) text.before(box); else block.append(box);
    }
    const title = open ? (streaming ? '思考中…' : '思考（没写完）') : '思考';
    const t = $('.mes_reasoning_header_title', box);
    if (t.textContent !== title) t.textContent = title;
    box.classList.toggle('mes_reasoning_open', open && streaming);
    const body = $('.mes_reasoning', box);
    if (body.textContent !== reasoning) body.textContent = reasoning;
}
