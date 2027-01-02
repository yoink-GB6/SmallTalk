// Alter「致 x 天后」的写信弹框（契约 types.js「补记：Alter」）。
// 只靠 openDialog 和 alter-store.js sendLetter；不读写聊天室的状态（照 chat/takeout-form.js 的分法）。
// 不导入兄弟 ui 模块里会在顶层被调用的东西（只在函数体里用）。
//
// 两条用户定的规矩：界面上任何地方都不出现日期数字（只说"几天 / 几周 / 几个月后"）；寄出之后什么过程量都没有（不弹提示）。

import { h } from '../../dom.js';
import { openDialog } from '../../dialog.js';
import { phoneMem, loadStickerImg } from '../phone-store.js';
import { fileToPhoneImage } from '../pick-image.js';
import { NO_FOLDER_LABEL } from '../../../phone-data.js';
import { LETTER_TEXT_MAX, LETTER_IMAGES_MAX, LETTER_STICKERS_MAX, LETTER_VIDEO_MAX, LETTER_N_MAX } from '../../../alter-letter.js';
import { sendLetter } from './alter-store.js';

/** 快捷时间：按钮上的字、n、unit */
const QUICK = [['明天', 1, 'day'], ['3 天后', 3, 'day'], ['1 周后', 1, 'week'], ['1 个月后', 1, 'month'], ['半年后', 6, 'month'], ['1 年后', 12, 'month']];
const UNIT_NAME = { day: '天', week: '周', month: '个月' };

const sizeText = n => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const btn = (fk, label, onclick, cls = '') => h('button', { type: 'button', class: `btn${cls}`, 'data-fk': fk, onclick }, label);

/**
 * 打开写信弹框。寄出成功（alter-store.js sendLetter 落盘）后关框并调 onSent()；取消 = 只关框。
 * @param {{onSent?: () => void}} [o]
 * @returns {void}
 */
export function openLetterForm({ onSent } = {}) {
    const { overlay, panel, close, setBusy, busy, closed } = openDialog('alter-letter-form', '致 x 天后', {
        panelClass: 'ph-chat-dlg ph-letter-form',
        keepOnBackdrop: () => hasContent() || reading > 0,   // 写了一半的信不能手滑点没；取消按钮和后退 / Esc 照旧能关
    });
    const title = panel.querySelector('.bk-head b');

    const photos = [];      // {dataUrl, w, h}（fileToPhoneImage 处理过的）
    const stickers = [];    // 表情库里的 id
    let video = null;       // 用户选的 File
    let when = null;        // {n, unit}
    let reading = 0;        // 还在处理的图片批数：处理完之前不让寄（免得漏掉刚选的图）

    const err = h('p', { class: 'ph-tk-err', role: 'alert', 'data-fk': 'letter-err', hidden: true });
    const showError = text => { err.textContent = text; err.hidden = !text; };
    const text = h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': 'letter-text', rows: 6, maxLength: LETTER_TEXT_MAX, 'aria-label': '信的内容' });
    const ok = btn('letter-ok', '寄出', () => submit(), ' primary');
    const hasContent = () => Boolean(text.value.trim() || photos.length || stickers.length || video);
    const sync = () => { ok.disabled = busy() || reading > 0 || !when || !hasContent(); };
    text.addEventListener('input', () => { showError(''); sync(); });

    // ── 选了什么：缩略图一排（图片、表情），视频一行 ──
    const picked = h('div', { class: 'ph-letter-picked', 'data-fk': 'letter-picked' });
    const videoLine = h('div', { class: 'ph-letter-videoline', 'data-fk': 'letter-video-line', hidden: true });
    const remove = (label, fn) => h('button', { type: 'button', class: 'btn ph-letter-x', 'data-fk': 'letter-remove', 'aria-label': label, title: label, onclick: () => { fn(); showError(''); paint(); } }, '×');
    function paint() {
        picked.replaceChildren(
            ...photos.map((p, i) => h('span', { class: 'ph-letter-item', 'data-fk': 'letter-photo-item' },
                h('img', { src: p.dataUrl, alt: `图片 ${i + 1}`, draggable: false }), remove(`去掉第 ${i + 1} 张图片`, () => photos.splice(photos.indexOf(p), 1)))),
            ...stickers.flatMap(id => {
                const st = (phoneMem.record?.stickers ?? []).find(x => x.id === id);
                if (!st) return [];
                const img = h('img', { alt: st.name, title: st.name, draggable: false });
                loadStickerImg(img, st, () => {});
                return [h('span', { class: 'ph-letter-item ph-letter-item-st', 'data-fk': 'letter-sticker-item' }, img, remove(`去掉表情：${st.name}`, () => stickers.splice(stickers.indexOf(id), 1)))];
            }));
        picked.hidden = !picked.childElementCount;
        videoLine.hidden = !video;
        videoLine.replaceChildren(...(video ? [h('span', { class: 'ph-letter-videoname' }, video.name || '视频'), h('span', { class: 'dim' }, sizeText(video.size)),
            remove('去掉视频', () => { video = null; })] : []));
        if (!stickerBox.hidden) paintStickers();
        sync();
    }

    // ── 图片 ──
    const photoInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: true, hidden: true, 'data-fk': 'letter-photo-input' });
    photoInput.addEventListener('change', async () => {
        const files = [...photoInput.files];
        photoInput.value = '';   // 同一张图再选一次也要触发 change
        if (!files.length) return;
        showError('');
        reading++; sync();
        const problems = [];
        let over = false;
        for (const file of files) {
            if (photos.length >= LETTER_IMAGES_MAX) { over = true; break; }
            try {
                const img = await fileToPhoneImage(file, 'photo');
                if (photos.length >= LETTER_IMAGES_MAX) { over = true; break; }
                photos.push({ dataUrl: img.dataUrl, w: img.w, h: img.h });
            } catch (e) { problems.push(`「${file.name || '图片'}」：${e?.message ?? String(e)}`); }
        }
        reading--;
        if (closed()) return;
        if (over) problems.push(`最多放 ${LETTER_IMAGES_MAX} 张图片`);
        showError(problems.join('；'));
        paint();
    });

    // ── 表情包：在表单里就地展开库（文件夹页签、格子同聊天室的表情页） ──
    const stickerBox = h('div', { class: 'ph-letter-stickers', 'data-fk': 'letter-stickers', hidden: true });
    let folder = '';
    function paintStickers() {
        const list = phoneMem.record?.stickers ?? [];
        if (!list.length) { stickerBox.replaceChildren(h('p', { class: 'dim', 'data-fk': 'letter-stickers-empty' }, '表情库还是空的：在「Me」→「表情包」里上传图片，就能在这里点着用了。')); return; }
        const folders = [...new Set(list.map(st => st.folder || ''))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh'));
        let shown = list, tabs = null;
        if (folders.length) {
            const keys = list.some(st => !st.folder) ? ['', ...folders] : folders;
            if (!keys.includes(folder)) folder = keys[0];
            shown = list.filter(st => (st.folder || '') === folder);
            tabs = h('div', { class: 'ph-chat-st-tabs' }, keys.map(k => btn('letter-stk-tab', k || NO_FOLDER_LABEL, () => { folder = k; paintStickers(); }, k === folder ? ' primary' : '')));
        }
        const grid = h('div', { class: 'ph-chat-st-grid' }, shown.map(st => {
            const img = h('img', { alt: '', draggable: false, loading: 'lazy', decoding: 'async' });
            loadStickerImg(img, st, () => {});
            const on = stickers.includes(st.id);
            const cell = h('button', { type: 'button', class: `btn ph-chat-st ph-letter-st${on ? ' primary' : ''}`, 'data-fk': `letter-st:${st.name}`, title: st.name, 'aria-label': `表情：${st.name}`, 'aria-pressed': String(on),
                onclick: () => {
                    showError('');
                    if (stickers.includes(st.id)) stickers.splice(stickers.indexOf(st.id), 1);
                    else if (stickers.length >= LETTER_STICKERS_MAX) showError(`最多放 ${LETTER_STICKERS_MAX} 个表情`);
                    else stickers.push(st.id);
                    paint();
                } }, img, h('span', null, st.name));
            return cell;
        }));
        const top = stickerBox.scrollTop;
        stickerBox.replaceChildren(...(tabs ? [tabs] : []), grid);
        stickerBox.scrollTop = top;
    }

    // ── 视频 ──
    const videoInput = h('input', { type: 'file', accept: 'video/*', hidden: true, 'data-fk': 'letter-video-input' });
    videoInput.addEventListener('change', () => {
        const file = videoInput.files?.[0];
        videoInput.value = '';
        if (!file) return;
        if (!/^video\//i.test(file.type)) return showError('这不是视频文件');
        if (file.size > LETTER_VIDEO_MAX) return showError(`视频最大 ${LETTER_VIDEO_MAX / 1024 / 1024} MB`);
        video = file;
        showError('');
        paint();
    });

    const stickerBtn = btn('letter-add-sticker', '表情包', () => {
        stickerBox.hidden = !stickerBox.hidden;
        stickerBtn.setAttribute('aria-expanded', String(!stickerBox.hidden));
        if (!stickerBox.hidden) paintStickers();
    });
    stickerBtn.setAttribute('aria-expanded', 'false');
    const adds = h('div', { class: 'ph-letter-adds' },
        btn('letter-add-photo', '图片', () => photoInput.click()), stickerBtn, btn('letter-add-video', '视频', () => videoInput.click()),
        photoInput, videoInput);

    // ── 时间：快捷项，或者自己填。两边只认最后动过的那一边 ──
    const chips = QUICK.map(([label, n, unit], i) => {
        const b = btn(`letter-quick:${i}`, label, () => { num.value = ''; setWhen({ n, unit }, b); });
        b.setAttribute('aria-pressed', 'false');
        return b;
    });
    const num = h('input', { type: 'number', class: 'ph-chat-dlg-input', 'data-fk': 'letter-n', inputmode: 'numeric', min: '1', max: String(LETTER_N_MAX), step: '1', 'aria-label': '自己填：数字' });
    const unitSel = h('select', { 'data-fk': 'letter-unit', 'aria-label': '自己填：单位' }, Object.entries(UNIT_NAME).map(([value, name]) => h('option', { value }, name)));
    function setWhen(next, chip = null) {
        when = next;
        for (const b of chips) { const on = b === chip; b.classList.toggle('primary', on); b.setAttribute('aria-pressed', String(on)); }
        title.textContent = when ? `致 ${when.n} ${UNIT_NAME[when.unit]}后` : '致 x 天后';
        panel.setAttribute('aria-label', title.textContent);
        showError('');
        sync();
    }
    const custom = () => {
        const n = Number(num.value);
        setWhen(num.value.trim() && Number.isInteger(n) && n >= 1 && n <= LETTER_N_MAX ? { n, unit: unitSel.value } : null);
    };
    num.addEventListener('input', custom);
    unitSel.addEventListener('change', () => { if (num.value.trim()) custom(); });

    async function submit() {
        if (ok.disabled || busy()) return;
        showError('');
        setBusy(true);
        try {
            await sendLetter({ text: text.value, photos, stickers, video, n: when.n, unit: when.unit });
        } catch (e) {
            setBusy(false);
            showError(e?.message ?? String(e));
            sync();
            return;
        }
        close(null);
        onSent?.();
    }

    panel.append(
        h('div', { class: 'bk-body imp-body', 'data-fk': 'letter-body' },
            text, picked, videoLine, adds, stickerBox,
            h('div', { class: 'ph-letter-when', role: 'group', 'aria-label': '什么时候寄到' }, chips),
            h('div', { class: 'ph-letter-custom' }, h('span', null, '自己填'), num, unitSel, h('span', null, '后')),
            err),
        h('div', { class: 'bk-foot' }, btn('letter-cancel', '取消', () => close(null)), ok));
    paint();
    document.body.append(overlay);
    text.focus();
}
