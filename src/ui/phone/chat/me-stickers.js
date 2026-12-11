// 「Me」→「表情包库」：上传（可一次多张）、改名、导出 / 导入表情包文件（也认别人分享的「名字:图片网址」列表 .json / .txt / .docx：只记名字和链接、不下载图，显示时从那个网址加载；
// 列表带分类就一个分类一个文件夹）、文件夹分段显示、「选择」多选后批量删除 / 移动 / 导出。
//
// 表情只有名字（2026-12 起没有备注）；发给模型的也只有名字（固定常量 STICKER_HINT 的 {{stickers}}，phone-data.js；表情开关在 PhoneRecord.rules.sticker），文件夹不进提示。
// 文件夹只有一层，存在每个表情的 folder 字段上，没有单独的文件夹表（见 phone-data.js cleanFolderName）。
// 格子不能整个重画：名字框里有人在打字时，数据层写完会通知我们「变了」，整个重画会把正在用的输入框弄没、焦点丢掉。
// 所以按表情 id 记住每一格（cells）、按文件夹名记住每一段（sections），数据变了只增 / 删 / 更新没有焦点的框，顺序真的变了才挪节点。

import { h, toast, download } from '../../dom.js';
import { STICKER_NAME_MAX, cleanFolderName, NO_FOLDER_LABEL } from '../../../phone-data.js';
import { phoneMem, addStickerImage, renameStickerById, deleteStickers, moveStickers, addStickerUrls, loadStickerImg, exportStickers, exportStickerSelection, importStickers } from '../phone-store.js';
import { fileToPhoneImage } from '../pick-image.js';
import { parseStickerFile, IMPORT_MAX } from '../../../sticker-import.js';
import { askConfirm, openDialog } from './chat-ui.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';

/** data URL 解码的字节上限（只是防内存；真正的单张上限在 imagePlan：动图 1 MB，静态图太大会缩） */
const DATA_MAX_BYTES = 8 * 1024 * 1024;

/** 我们自己导出的列表里的 data:image/ 「网址」：图就在里面，直接解码成 Blob，不走网络 */
function decodeDataUrl(url) {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    if (!m) throw new Error('图片数据不对');
    const bin = atob(m[2]);
    if (bin.length > DATA_MAX_BYTES) throw new Error('图片太大了');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: m[1] });
}

export function makeStickers() {
    const note = blockNote();
    const upInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, 'data-w': '', 'data-fk': 'me-stk-input' });
    const impInput = h('input', { type: 'file', accept: '.json,.txt,.docx,application/json,text/plain', hidden: true, 'data-w': '', 'data-fk': 'me-stk-import' });
    const exportBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-fk': 'me-stk-export', onclick: doExport }, '导出');
    const progressText = h('span', { 'data-fk': 'me-stk-progress-text' });
    const progress = h('p', { class: 'ph-me-dim', hidden: true, 'data-fk': 'me-stk-progress' }, progressText, ' ',
        h('button', { class: 'btn ph-me-btn', type: 'button', 'data-fk': 'me-stk-import-cancel', onclick: () => cancelImport?.() }, '取消'));
    const grid = h('div', { class: 'ph-me-stk-sections', 'data-fk': 'me-stk-grid' });   // 里面按文件夹分段，每段一个 .ph-me-stk-grid
    const empty = h('p', { class: 'ph-me-empty', hidden: true }, '还没有表情。点「上传」选几张图片，名字默认取文件名。');
    const impBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-stk-importbtn', title: '导入表情包文件，或别人分享的「名字:图片网址」列表（.json / .txt / .docx）', onclick: () => impInput.click() }, '导入');
    const selectBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-fk': 'stk-select', onclick: () => setSelecting(true) }, '选择');
    const normalRow = h('div', { class: 'ph-me-btnrow' },
        h('button', { class: 'btn ph-me-btn primary', type: 'button', 'data-w': '', 'data-fk': 'me-stk-upload', onclick: () => upInput.click() }, '上传'),
        impBtn, exportBtn, selectBtn, upInput, impInput);
    // 多选模式：点格子整块 = 勾 / 取消勾；顶上换成这一行
    const pickedText = h('span', { class: 'ph-me-dim', 'data-fk': 'stk-picked' });
    const delBtn = h('button', { class: 'btn ph-me-btn danger', type: 'button', 'data-w': '', 'data-fk': 'stk-del', onclick: doDeletePicked }, '删除');
    const moveBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'stk-move', onclick: doMovePicked }, '移动');
    const exportPickedBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-fk': 'stk-export', onclick: doExportPicked }, '导出');
    const cancelBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-fk': 'stk-cancel', onclick: () => setSelecting(false) }, '取消');
    const allBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-fk': 'stk-all', onclick: togglePickAll }, '全选');
    const selectRow = h('div', { class: 'ph-me-btnrow', hidden: true }, pickedText, allBtn, delBtn, moveBtn, exportPickedBtn, cancelBtn);
    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'stickers' }, note,
        normalRow, selectRow,
        progress, empty, grid);

    /** @type {Map<string, {el: HTMLElement, imgBox: HTMLElement, name: HTMLInputElement}>} */
    const cells = new Map();
    /** 文件夹名（'' = 未分组）→ 这一段 @type {Map<string, {el: HTMLElement, head: HTMLButtonElement, label: HTMLElement, box: HTMLElement}>} */
    const sections = new Map();
    const collapsed = new Set();   // 折叠着的文件夹名（只在内存里）
    let selecting = false;
    const picked = new Set();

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
        download('juttu-stickers.json', JSON.stringify(obj));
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

    // ── 从「名字 + 图片网址」列表导入：确认 → 网址条目一次写进目录（不下载、不存图）；data:image/ 条目解码存本机 ──
    // http(s) 的表情只记名字和链接，显示时 <img> 直接指向那个网址（phone-store.js loadStickerImg），所以导入是瞬间的、不占本机存储。
    // data:image/ 的（我们自己导出的、本机上传的表情）图就在文件里：解码后走 fileToPhoneImage（imagePlan 的规矩）存本机。
    let importing = false, cancelImport = null;
    async function runListImport({ items, truncated }) {
        const isLink = i => /^https?:/i.test(i.url);
        const links = items.filter(isLink), inline = items.filter(i => !isLink(i));
        const hosts = [...new Set(links.map(i => { try { return new URL(i.url).hostname; } catch { return ''; } }).filter(Boolean))];
        const hostText = hosts.slice(0, 3).join('、') + (hosts.length > 3 ? ` 等 ${hosts.length} 个网站` : '');
        const folders = new Set(items.map(i => i.folder).filter(Boolean));
        const folderText = [...folders].slice(0, 5).map(f => `「${f}」`).join('、') + (folders.size > 5 ? ` 等 ${folders.size} 个` : '');
        const ok = await askConfirm({
            title: '导入表情',
            text: `找到 ${items.length} 个表情${folders.size ? `（放进文件夹：${folderText}）` : ''}`
                + (links.length ? `。其中 ${links.length} 个图片不会保存到本机，显示时从这些网站加载：${hostText}。这些网站会知道你在用这些表情；它们打不开时表情就显示不出来。` : '，图片就在文件里，不用联网。')
                + (inline.length && links.length ? `另外 ${inline.length} 个的图片就在文件里，会存到本机。` : '')
                + (truncated ? `（一次最多导入 ${IMPORT_MAX} 个，多出的 ${truncated} 个没算）` : ''),
            ok: '开始导入', danger: false,
        });
        if (!ok) return;
        importing = true;
        const ctl = new AbortController();
        cancelImport = () => ctl.abort();
        impBtn.disabled = true;
        let added = 0, failed = 0, dupName = 0, renamed = 0, abortMsg = '';
        const fails = [];
        try {
            if (links.length) {
                try {
                    const r = await addStickerUrls(links);   // 一次写入；同名 / 同链接已有的跳过
                    added += r.added; dupName += r.dup; renamed += r.renamed; failed += r.skipped;
                } catch (e) { abortMsg = String(e?.message ?? e); }
            }
            if (inline.length && !abortMsg) {
                progress.hidden = false;
                let done = 0;
                const have = new Set((phoneMem.record?.stickers ?? []).map(s => s.name));
                const paint = () => { progressText.textContent = `正在导入 ${done} / ${inline.length}…`; };
                paint();
                for (const item of inline) {
                    if (ctl.signal.aborted) break;
                    try {
                        if (have.has(item.name)) { dupName++; continue; }   // 库里已有同名的：跳过（重复导入同一份列表时很常见）
                        const img = await fileToPhoneImage(new File([decodeDataUrl(item.url)], item.name), 'sticker');
                        const r = await addWithRename(item.name, img, item.folder);
                        if (r.renamed) renamed++;
                        added++;
                    } catch (e) {
                        if (e?.fatal) { abortMsg = e.message; break; }
                        failed++;
                        fails.push(`${item.name}：${e?.message ?? e}`);
                    } finally { done++; paint(); }
                }
            }
        } finally {
            importing = false; cancelImport = null;
            progress.hidden = true;
            sync();
        }
        // 重名：库里已有的在上面跳过了，这里只会撞到同一批里别的同名项，加「 (2)」
        async function addWithRename(name, img, folder) {
            for (let n = 1; n <= 30; n++) {
                const nm = n === 1 ? name : `${Array.from(name).slice(0, STICKER_NAME_MAX - 5).join('')} (${n})`;
                try {
                    await addStickerImage({ name: nm, folder, dataUrl: img.dataUrl, w: img.w, h: img.h });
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
        const cancelled = ctl.signal.aborted && !abortMsg;
        const parts = [`导入了 ${added} 个`];
        if (failed) parts.push(`${failed} 个没加上`);
        if (dupName) parts.push(`${dupName} 个已有同名或同链接的表情，跳过`);
        if (renamed) parts.push(`${renamed} 个重名，已加序号`);
        if (cancelled) parts.push('已取消，其余没导');
        if (abortMsg) parts.push(`中途停下：${abortMsg}`);
        toast(parts.join('，'), failed || abortMsg ? 'error' : undefined);
        if (fails.length) toast(`失败的：${fails.slice(0, 3).join('；')}${fails.length > 3 ? ` 等 ${fails.length} 个` : ''}`, 'error');
    }

    // ── 多选：删除 / 移动 / 导出 ──
    function setSelecting(on) {
        selecting = on;
        if (!on) picked.clear();
        sync();
    }
    function toggle(id) {
        if (picked.has(id)) picked.delete(id); else picked.add(id);
        paintPicks();
    }
    /** 全选 / 全不选：含折叠着的文件夹里的（按数据里全部表情算，不看界面上露出来没有） */
    function togglePickAll() {
        const ids = (phoneMem.record?.stickers ?? []).map(s => s.id);
        if (ids.length && ids.every(id => picked.has(id))) picked.clear();
        else for (const id of ids) picked.add(id);
        paintPicks();
    }
    function paintPicks() {
        for (const [id, c] of cells) c.el.classList.toggle('picked', picked.has(id));
        pickedText.textContent = `已选 ${picked.size} 个`;
        const all = (phoneMem.record?.stickers ?? []);
        allBtn.textContent = all.length && all.every(s => picked.has(s.id)) ? '全不选' : '全选';
        exportPickedBtn.disabled = !picked.size;
        applyBlocked(el);
        if (!picked.size) { delBtn.disabled = true; moveBtn.disabled = true; }
    }
    async function doDeletePicked() {
        const ids = [...picked];
        if (!ids.length) return;
        const ok = await askConfirm({ title: '删除表情', text: `删除选中的 ${ids.length} 个表情？已经发过它们的消息会显示成文字。`, ok: '删除' });
        if (!ok) return;
        const r = await attempt(async () => { await deleteStickers(ids); return true; });   // 一次写入：全成或全不成
        if (r) { toast(`删了 ${ids.length} 个表情`); setSelecting(false); }
    }
    async function doMovePicked() {
        const ids = [...picked];
        if (!ids.length) return;
        const folder = await askFolder();
        if (folder === null) return;
        const r = await attempt(async () => { await moveStickers(ids, folder); return true; });
        if (r) { toast(folder ? `已移到「${folder}」` : `已移到「${NO_FOLDER_LABEL}」`); setSelecting(false); }
    }
    /** 选目标文件夹：现有的 + 「未分组」+「新建文件夹…」。返回文件夹名（'' = 未分组），取消 = null */
    function askFolder() {
        const names = [...new Set((phoneMem.record?.stickers ?? []).map(s => s.folder).filter(Boolean))];
        const { overlay, panel, close, result } = openDialog('stk-move-dialog', '移动到');
        const row = (label, value, fk) => h('button', { type: 'button', class: 'btn ph-me-btn ph-me-stk-pick', 'data-fk': fk, onclick: () => close(value) }, label);
        const nameInput = h('input', { type: 'text', class: 'ph-me-input', maxLength: 30, placeholder: '新文件夹的名字', 'data-fk': 'stk-newfolder-name' });
        const makeBtn = h('button', { type: 'button', class: 'primary', 'data-fk': 'stk-newfolder-ok', onclick: () => {
            const f = cleanFolderName(nameInput.value);
            if (f === undefined) { toast(`文件夹要有个名字（不能空，也不能叫「${NO_FOLDER_LABEL}」）`, 'error'); return; }
            close(f);
        } }, '新建并移入');
        nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') makeBtn.click(); });
        panel.append(
            h('div', { class: 'bk-body imp-body ph-me-stk-pickbody' },
                row(NO_FOLDER_LABEL, '', 'stk-move-none'),
                ...names.map(n => row(n, n, 'stk-move-to')),
                h('div', { class: 'ph-me-stk-newfolder' }, nameInput, makeBtn)),
            h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'stk-move-cancel', onclick: () => close(null) }, '取消')));
        document.body.append(overlay);
        return result;
    }
    async function doExportPicked() {
        const ids = [...picked];
        if (!ids.length) return;
        const obj = await attempt(() => exportStickerSelection(ids));
        if (!obj) return;
        const n = obj.categories.reduce((a, c) => a + c.content.length, 0);
        if (!n) { toast('选中的表情图片都丢了，没有可导出的', 'error'); return; }
        download('juttu-sticker-library.json', JSON.stringify(obj));
        toast(`导出了 ${n} 个表情`);
    }

    // ── 格子 ──
    function makeCell(s) {
        const imgBox = h('div', { class: 'ph-me-stk-img' });
        const name = h('input', { type: 'text', class: 'ph-me-input', maxLength: STICKER_NAME_MAX, 'aria-label': '表情名字', 'data-w': '', 'data-fk': 'me-stk-name' });
        // change = 改完、离开输入框（或回车）才触发：每敲一个字不写
        name.addEventListener('change', async () => {
            const ok = await attempt(async () => { await renameStickerById(s.id, name.value); return true; });
            if (!ok) paintCell(s.id, true);   // 被拒（撞名 / 空名）：框里退回原来的名字
        });
        name.addEventListener('keydown', e => { if (e.key === 'Enter') name.blur(); });
        const cell = h('div', { class: 'ph-me-stk', 'data-id': s.id, onclick: () => { if (selecting) toggle(s.id); } }, imgBox, name);
        // 本机图只读一次（同一个 id 的图不会变）；有链接的表情直接指向网址（loadStickerImg）。图丢了 / 链接打不开显示成「图片丢了」，格子照样在、能删
        const img = h('img', { alt: '', loading: 'lazy', decoding: 'async' });   // 格子是固定 84px 高（.ph-me-stk-img）：懒加载不改布局
        const lost =() => { imgBox.replaceChildren(); imgBox.textContent = '图片丢了'; imgBox.classList.add('lost'); };
        imgBox.append(img);
        loadStickerImg(img, s, lost);
        return { el: cell, imgBox, name };
    }

    /** 把某一格的名字对上数据；force = 即使框里有焦点也改（被拒后退回原值） */
    function paintCell(id, force = false) {
        const s = phoneMem.record?.stickers?.find(x => x.id === id), c = cells.get(id);
        if (!s || !c) return;
        if (force || document.activeElement !== c.name) c.name.value = s.name;
    }

    function makeSection(key) {
        const label = h('span', null);
        const head = h('button', { type: 'button', class: 'ph-me-stk-folder', 'data-fk': 'stk-folder', 'data-folder': key,
            onclick: () => { if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key); paintSections(); } }, label);
        const box = h('div', { class: 'ph-me-stk-grid body' });
        // .card = 全站通用的带框折叠栏（style.css）：<header> 是标题行，.body 是内容
        const headWrap = h('header', null, head);
        return { el: h('div', { class: 'card ph-me-stk-section', 'data-folder': key }, headWrap, box), head, headWrap, label, box };
    }
    function paintSections() {
        const several = sections.size > 1 || (sections.size === 1 && !sections.has(''));
        for (const [key, sec] of sections) {
            const n = sec.box.children.length;
            sec.head.hidden = !several;
            sec.headWrap.hidden = !several;
            sec.el.classList.toggle('plain', !several);   // 只有「未分组」时不画框，和以前一样平铺
            sec.label.textContent = `${key || NO_FOLDER_LABEL}（${n}）`;
            const closed = several && collapsed.has(key);
            sec.box.hidden = closed;
            sec.head.setAttribute('aria-expanded', String(!closed));
            sec.head.classList.toggle('closed', closed);
        }
    }

    function sync() {
        const stickers = phoneMem.record?.stickers ?? [];
        const ids = new Set(stickers.map(s => s.id));
        for (const [id, c] of cells) if (!ids.has(id)) { c.el.remove(); cells.delete(id); }
        for (const id of [...picked]) if (!ids.has(id)) picked.delete(id);
        for (const s of stickers) if (!cells.has(s.id)) cells.set(s.id, makeCell(s));
        // 分段：未分组在最前，其余按第一次出现的顺序；空的段不存在
        const groups = new Map([['', []]]);
        for (const s of stickers) { const k = s.folder ?? ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
        if (!groups.get('').length) groups.delete('');
        for (const [key, sec] of sections) if (!groups.has(key)) { sec.el.remove(); sections.delete(key); collapsed.delete(key); }
        for (const key of groups.keys()) if (!sections.has(key)) sections.set(key, makeSection(key));
        const wantSecs = [...groups.keys()].map(k => sections.get(k).el);
        if (wantSecs.some((n, i) => grid.children[i] !== n) || grid.children.length !== wantSecs.length) grid.append(...wantSecs);
        for (const [key, list] of groups) {
            const box = sections.get(key).box;
            // 顺序对不上才挪：挪一个有焦点的节点会让它丢焦点
            const want = list.map(s => cells.get(s.id).el);
            if (want.some((n, i) => box.children[i] !== n) || box.children.length !== want.length) box.append(...want);
        }
        for (const s of stickers) paintCell(s.id);
        paintSections();
        empty.hidden = stickers.length > 0;
        if (selecting && !stickers.length) { selecting = false; picked.clear(); }
        grid.classList.toggle('selecting', selecting);
        normalRow.hidden = selecting;
        selectRow.hidden = !selecting;
        applyBlocked(el);
        paintPicks();
        exportBtn.disabled = !stickers.length;   // 没有可导出的（导出本身不写数据，只读标签页也能点）
        selectBtn.disabled = !stickers.length;
    }

    return { el, render: async () => sync(), sync };
}
