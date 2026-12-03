// 「Me」→「表情包库」：上传（可一次多张）、改名、写描述、删除、导出 / 导入表情包文件（也认别人分享的「名字:图片网址」列表 .json / .txt / .docx，下载后存图）。
//
// 描述只给自己看、不发给模型（用户定的；发给模型的只有名字，见 ChatPreset.stickerHint 的 {{stickers}}）。
// 格子不能整个重画：名字框 / 描述框里有人在打字时，数据层写完会通知我们「变了」，整个重画会把正在用的输入框弄没、焦点丢掉。
// 所以按表情 id 记住每一格（cells），数据变了只增 / 删 / 更新没有焦点的框，顺序真的变了才挪节点。

import { h, toast, download } from '../../dom.js';
import { STICKER_NAME_MAX, STICKER_DESC_MAX } from '../../../phone-data.js';
import { phoneMem, addStickerImage, renameStickerById, setStickerDescById, deleteSticker, getImage, exportStickers, importStickers } from '../phone-store.js';
import { fileToPhoneImage } from '../pick-image.js';
import { parseStickerFile, IMPORT_MAX } from '../../../sticker-import.js';
import { askConfirm } from './chat-ui.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';

const IMPORT_CONCURRENCY = 4;
const DOWNLOAD_TIMEOUT_MS = 20000;
/** 下载的字节上限（只是防内存；真正的单张上限在 imagePlan：动图 1 MB，静态图太大会缩） */
const DOWNLOAD_MAX_BYTES = 8 * 1024 * 1024;

/** 下载一张图成 Blob：只跟 http(s)、不带 cookie / referrer、20 秒超时、超过 DOWNLOAD_MAX_BYTES 中止；是不是图由 fileToPhoneImage 看文件头认 */
async function downloadImage(url, outer) {
    if (!/^https?:\/\//i.test(url)) throw new Error('不是 http(s) 网址');
    const ctl = new AbortController();
    const onOuter = () => ctl.abort();
    outer.addEventListener('abort', onOuter);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, DOWNLOAD_TIMEOUT_MS);
    try {
        const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors', signal: ctl.signal });
        if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
        const len = Number(res.headers.get('content-length'));
        if (len > DOWNLOAD_MAX_BYTES) throw new Error('图片太大了');
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (total > DOWNLOAD_MAX_BYTES) { ctl.abort(); throw new Error('图片太大了'); }
            chunks.push(value);
        }
        return new Blob(chunks);
    } catch (e) {
        if (timedOut) throw new Error('下载超时');
        if (outer.aborted) throw e;
        if (e?.name === 'TypeError') throw new Error('下载失败（网络不通或对方不允许跨站读取）');
        throw e;
    } finally { clearTimeout(timer); outer.removeEventListener('abort', onOuter); }
}

export function makeStickers() {
    const note = blockNote();
    const upInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, 'data-w': '', 'data-fk': 'me-stk-input' });
    const impInput = h('input', { type: 'file', accept: '.json,.txt,.docx,application/json,text/plain', hidden: true, 'data-w': '', 'data-fk': 'me-stk-import' });
    const exportBtn = h('button', { class: 'ph-me-btn', type: 'button', 'data-fk': 'me-stk-export', onclick: doExport }, '导出');
    const progressText = h('span', { 'data-fk': 'me-stk-progress-text' });
    const progress = h('p', { class: 'ph-me-dim', hidden: true, 'data-fk': 'me-stk-progress' }, progressText, ' ',
        h('button', { class: 'ph-me-btn', type: 'button', 'data-fk': 'me-stk-import-cancel', onclick: () => cancelImport?.() }, '取消'));
    const grid = h('div', { class: 'ph-me-stk-grid', 'data-fk': 'me-stk-grid' });
    const empty = h('p', { class: 'ph-me-empty', hidden: true }, '还没有表情。点「上传」选几张图片，名字默认取文件名。');
    const count = h('p', { class: 'ph-me-dim', 'data-fk': 'me-stk-count' });
    const impBtn = h('button', { class: 'ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-stk-importbtn', title: '导入表情包文件，或别人分享的「名字:图片网址」列表（.json / .txt / .docx）', onclick: () => impInput.click() }, '导入');
    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'stickers' }, note,
        h('div', { class: 'ph-me-btnrow' },
            h('button', { class: 'ph-me-btn primary', type: 'button', 'data-w': '', 'data-fk': 'me-stk-upload', onclick: () => upInput.click() }, '上传'),
            impBtn,
            exportBtn, upInput, impInput),
        progress, count, empty, grid,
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
        if (!file || importing) return;
        const parsed = await attempt(() => parseStickerFile(file));
        if (!parsed) return;
        if (parsed.kind === 'own') {   // 我们自己导出的文件：照旧（图就在文件里）
            const r = await attempt(async () => importStickers(parsed.text));
            if (r) {
                const parts = [`加了 ${r.added} 个`];
                if (r.dup) parts.push(`${r.dup} 个已经有了`);
                if (r.skipped) parts.push(`${r.skipped} 个不能用，跳过`);
                if (r.renamed?.length) parts.push(`${r.renamed.length} 个重名，已加「 (2)」`);
                toast(parts.join('，'));
            }
            sync();
            return;
        }
        if (parsed.error) { toast(parsed.error, 'error'); return; }
        await runListImport(parsed);
    });

    // ── 从「名字 + 图片网址」列表导入：确认 → 下载 → 一个一个存 ──
    // 图是原样的字节：fileToPhoneImage 会按 imagePlan 处理（动图 GIF / WebP 原样存、不过 canvas；静态图太大才缩），
    // 所以这里只负责下载、把字节包成 File。不带 cookie / key / referrer，只跟 http(s)。
    let importing = false, cancelImport = null;
    async function runListImport({ items, truncated }) {
        const hosts = [...new Set(items.map(i => { try { return new URL(i.url).hostname; } catch { return ''; } }).filter(Boolean))];
        const hostText = hosts.slice(0, 3).join('、') + (hosts.length > 3 ? ` 等 ${hosts.length} 个网站` : '');
        const ok = await askConfirm({
            title: '导入表情',
            text: `找到 ${items.length} 个表情，将从这些网站下载图片：${hostText}。这些网站会知道你在下载。`
                + (truncated ? `（一次最多导入 ${IMPORT_MAX} 个，多出的 ${truncated} 个没算）` : ''),
            ok: '开始下载', danger: false,
        });
        if (!ok) return;
        importing = true;
        const ctl = new AbortController();
        cancelImport = () => ctl.abort();
        impBtn.disabled = true;
        progress.hidden = false;
        let done = 0, added = 0, failed = 0, dupName = 0, renamed = 0, abortMsg = '', next = 0;
        const fails = [];
        const have = new Set((phoneMem.record?.stickers ?? []).map(s => s.name));
        const paint = () => { progressText.textContent = `正在导入 ${done} / ${items.length}…`; };
        paint();
        async function worker() {
            while (!ctl.signal.aborted) {
                const item = items[next++];
                if (!item) return;
                try {
                    if (have.has(item.name)) { dupName++; continue; }   // 库里已有同名的：不用下载（重复导入同一份列表时很常见）
                    const blob = await downloadImage(item.url, ctl.signal);
                    const img = await fileToPhoneImage(new File([blob], item.name), 'sticker');
                    const r = await addWithRename(item.name, img);
                    if (r.renamed) renamed++;
                    added++;
                } catch (e) {
                    if (ctl.signal.aborted) return;
                    if (e?.fatal) { abortMsg = e.message; ctl.abort(); return; }
                    failed++;
                    fails.push(`${item.name}：${e?.message ?? e}`);
                } finally { done++; paint(); }
            }
        }
        // 重名：库里已有的在上面跳过了，这里只会撞到同一批里别的同名项，加「 (2)」
        async function addWithRename(name, img) {
            for (let n = 1; n <= 30; n++) {
                const nm = n === 1 ? name : `${Array.from(name).slice(0, STICKER_NAME_MAX - 5).join('')} (${n})`;
                try {
                    await addStickerImage({ name: nm, dataUrl: img.dataUrl, w: img.w, h: img.h });
                    return { renamed: n > 1 };
                } catch (e) {
                    const msg = String(e?.message ?? e);
                    if (msg.includes('已经有一个叫')) continue;
                    const fatal = new Error(msg);   // 库满了 / 只读 / 停止保存：后面的也都会失败，整个停下
                    fatal.fatal = true;
                    throw fatal;
                }
            }
            throw new Error('重名太多，没加上');
        }
        try { await Promise.all(Array.from({ length: IMPORT_CONCURRENCY }, worker)); }
        finally {
            importing = false; cancelImport = null;
            progress.hidden = true;
            sync();
        }
        const cancelled = ctl.signal.aborted && !abortMsg;
        const parts = [`导入了 ${added} 个`];
        if (failed) parts.push(`${failed} 个下载失败`);
        if (dupName) parts.push(`${dupName} 个已有同名表情，跳过`);
        if (renamed) parts.push(`${renamed} 个重名，已加序号`);
        if (cancelled) parts.push('已取消，其余没下');
        if (abortMsg) parts.push(`中途停下：${abortMsg}`);
        toast(parts.join('，'), failed || abortMsg ? 'error' : undefined);
        if (fails.length) toast(`失败的：${fails.slice(0, 3).join('；')}${fails.length > 3 ? ` 等 ${fails.length} 个` : ''}`, 'error');
    }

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
