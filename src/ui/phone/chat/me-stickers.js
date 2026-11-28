// 「Me」→「表情包库」：上传（可一次多张）、改名、写描述、删除、导出 / 导入表情包文件。
//
// 描述只给自己看、不发给模型（用户定的；发给模型的只有名字，见 ChatPreset.stickerHint 的 {{stickers}}）。
// 格子不能整个重画：名字框 / 描述框里有人在打字时，数据层写完会通知我们「变了」，整个重画会把正在用的输入框弄没、焦点丢掉。
// 所以按表情 id 记住每一格（cells），数据变了只增 / 删 / 更新没有焦点的框，顺序真的变了才挪节点。

import { h, toast, download } from '../../dom.js';
import { STICKER_NAME_MAX, STICKER_DESC_MAX } from '../../../phone-data.js';
import { phoneMem, addStickerImage, renameStickerById, setStickerDescById, deleteSticker, getImage, exportStickers, importStickers } from '../phone-store.js';
import { fileToPhoneImage } from '../pick-image.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';

export function makeStickers() {
    const note = blockNote();
    const upInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, 'data-w': '', 'data-fk': 'me-stk-input' });
    const impInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true, 'data-w': '', 'data-fk': 'me-stk-import' });
    const exportBtn = h('button', { class: 'ph-me-btn', type: 'button', 'data-fk': 'me-stk-export', onclick: doExport }, '导出');
    const grid = h('div', { class: 'ph-me-stk-grid', 'data-fk': 'me-stk-grid' });
    const empty = h('p', { class: 'ph-me-empty', hidden: true }, '还没有表情。点「上传」选几张图片，名字默认取文件名。');
    const count = h('p', { class: 'ph-me-dim', 'data-fk': 'me-stk-count' });
    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'stickers' }, note,
        h('div', { class: 'ph-me-btnrow' },
            h('button', { class: 'ph-me-btn primary', type: 'button', 'data-w': '', 'data-fk': 'me-stk-upload', onclick: () => upInput.click() }, '上传'),
            h('button', { class: 'ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-stk-importbtn', onclick: () => impInput.click() }, '导入'),
            exportBtn, upInput, impInput),
        count, empty, grid,
        h('p', { class: 'ph-me-dim' }, '描述只给自己看，不会发给模型；模型只能看到表情的名字。'));

    /** @type {Map<string, {el: HTMLElement, imgBox: HTMLElement, name: HTMLInputElement, desc: HTMLInputElement}>} */
    const cells = new Map();

    // ── 上传 ──
    upInput.addEventListener('change', async () => {
        const files = [...(upInput.files ?? [])];
        upInput.value = '';
        if (!files.length) return;
        let added = 0;
        const bad = [];   // 被拒的逐个记原因，别的照常加
        for (const file of files) {
            try {
                const img = await fileToPhoneImage(file, 'sticker');
                await addStickerImage({ name: img.name, dataUrl: img.dataUrl, w: img.w, h: img.h });
                added++;
            } catch (e) { bad.push(`${file.name}：${e?.message ?? e}`); }
        }
        if (added) toast(`加了 ${added} 个表情`);
        if (bad.length) toast(`有 ${bad.length} 张没加上：${bad.join('；')}`, 'error');
        sync();
    });

    // ── 导出 / 导入 ──
    async function doExport() {
        const obj = await attempt(() => exportStickers());
        if (!obj) return;
        download('smalltalk-stickers.json', JSON.stringify(obj));
    }
    impInput.addEventListener('change', async () => {
        const file = impInput.files?.[0];
        impInput.value = '';
        if (!file) return;
        const r = await attempt(async () => importStickers(await file.text()));
        if (r) {
            const parts = [`加了 ${r.added} 个`];
            if (r.dup) parts.push(`${r.dup} 个已经有了`);
            if (r.skipped) parts.push(`${r.skipped} 个不能用，跳过`);
            if (r.renamed?.length) parts.push(`${r.renamed.length} 个重名，已加「 (2)」`);
            toast(parts.join('，'));
        }
        sync();
    });

    // ── 格子 ──
    function makeCell(s) {
        const imgBox = h('div', { class: 'ph-me-stk-img' });
        const name = h('input', { type: 'text', class: 'ph-me-input', maxLength: STICKER_NAME_MAX, 'aria-label': '表情名字', 'data-w': '', 'data-fk': 'me-stk-name' });
        const desc = h('input', { type: 'text', class: 'ph-me-input', maxLength: STICKER_DESC_MAX, placeholder: '描述（只给自己看）', 'aria-label': '表情描述', 'data-w': '', 'data-fk': 'me-stk-desc' });
        const del = h('button', { class: 'ph-me-btn danger', type: 'button', 'data-w': '', 'data-fk': 'me-stk-del', onclick: async () => {
            const cur = phoneMem.record?.stickers?.find(x => x.id === s.id);
            if (!confirm(`删除表情「${cur?.name ?? s.name}」？\n已经发过它的消息会显示成文字。`)) return;
            await attempt(() => deleteSticker(s.id));
            sync();
        } }, '删除');
        // change = 改完、离开输入框（或回车）才触发：每敲一个字不写
        name.addEventListener('change', async () => {
            const ok = await attempt(async () => { await renameStickerById(s.id, name.value); return true; });
            if (!ok) paintCell(s.id, true);   // 被拒（撞名 / 空名）：框里退回原来的名字
        });
        desc.addEventListener('change', () => attempt(() => setStickerDescById(s.id, desc.value)));
        name.addEventListener('keydown', e => { if (e.key === 'Enter') name.blur(); });
        desc.addEventListener('keydown', e => { if (e.key === 'Enter') desc.blur(); });
        const cell = h('div', { class: 'ph-me-stk', 'data-id': s.id }, imgBox, name, desc, del);
        // 图只读一次：同一个 id 的图不会变。图丢了（读不到）显示成「图片丢了」，格子照样在、能删
        getImage(s.id).then(img => {
            if (img) imgBox.replaceChildren(h('img', { src: img.dataUrl, alt: '' }));
            else { imgBox.textContent = '图片丢了'; imgBox.classList.add('lost'); }
        }).catch(() => { imgBox.textContent = '图片丢了'; imgBox.classList.add('lost'); });
        return { el: cell, imgBox, name, desc };
    }

    /** 把某一格的名字 / 描述对上数据；force = 即使框里有焦点也改（被拒后退回原值） */
    function paintCell(id, force = false) {
        const s = phoneMem.record?.stickers?.find(x => x.id === id), c = cells.get(id);
        if (!s || !c) return;
        if (force || document.activeElement !== c.name) c.name.value = s.name;
        if (force || document.activeElement !== c.desc) c.desc.value = s.desc ?? '';
    }

    function sync() {
        const stickers = phoneMem.record?.stickers ?? [];
        const ids = new Set(stickers.map(s => s.id));
        for (const [id, c] of cells) if (!ids.has(id)) { c.el.remove(); cells.delete(id); }
        for (const s of stickers) if (!cells.has(s.id)) cells.set(s.id, makeCell(s));
        // 顺序对不上才挪：挪一个有焦点的节点会让它丢焦点
        const want = stickers.map(s => cells.get(s.id).el);
        if (want.some((n, i) => grid.children[i] !== n) || grid.children.length !== want.length) grid.append(...want);
        for (const s of stickers) paintCell(s.id);
        empty.hidden = stickers.length > 0;
        count.textContent = stickers.length ? `共 ${stickers.length} 个表情` : '';
        applyBlocked(el);
        exportBtn.disabled = !stickers.length;   // 没有可导出的（导出本身不写数据，只读标签页也能点）
    }

    return { el, render: async () => sync(), sync };
}
