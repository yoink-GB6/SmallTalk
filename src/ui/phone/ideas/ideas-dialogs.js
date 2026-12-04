// Ideas 的三个页内弹框：预览（长按 / 右键卡片）、新建 / 编辑、「有点眼熟」。
// 弹框的外壳用 chat/chat-ui.js 的 openDialog / askConfirm（和手机里别的弹框一样挂在 <body> 的 .bk-overlay 上，
// app.js 会把它们统一算进后退键的层栈：后退 = 关最上面那个，不用在这里登记）。
//
// 【安全】条目的内容、作者、标签是任何人都能写的公开内容，全部当不可信文本：
// 只用 h() 的子节点（= 文本节点）、textContent、textarea.value；这个文件里没有 innerHTML、没有 Markdown 渲染、没有 <a>。
import { h, toast } from '../../dom.js';
import { openDialog, askConfirm, copyText } from '../chat/chat-ui.js';
import { swapUserChar, cleanTags, tagCounts, findDuplicate } from '../../../ideas.js';
import { CONTENT_MAX } from '../../../ideas-api.js';
import { icon } from '../icons.js';
import { loadAuthor, saveAuthor } from './ideas-store.js';
import { addMine, updateMine, removeMine, flushMine } from './ideas-mine.js';

const AUTHOR_MAX = 60;
const TAG_MAX = 30;

/**
 * 预览：全文 + 作者 / 标签 + 三个按钮。
 * 双击（触屏双击）文字 = 换成一个文本框临时改；「user⇌char」互换；「复制文本」复制的是当前这份——这三样都【只改这里的这份文字，不写库】，关掉就没了。
 * @param {object} item
 * @param {{onEdit: (item: object) => void}} cb  「编辑」：交给列表去开编辑框
 */
export function openPreview(item, { onEdit }) {
    const { panel, overlay, close } = openDialog('ideas-preview', '指令预览');
    let text = item.content;       // 当前预览里的这份文字（临时的）
    let area = null;               // 进了临时编辑后的文本框
    const view = h('div', { class: 'card ideas-preview-text', 'data-fk': 'ideas-preview-text', title: '双击可以临时修改（不会保存）' }, text);
    const current = () => (area ? area.value : text);
    const show = () => { if (area) area.value = text; else view.textContent = text; };

    const enterEdit = () => {
        if (area) return;
        area = h('textarea', { class: 'ph-chat-dlg-text ideas-preview-area', 'data-fk': 'ideas-preview-area', rows: 10 });
        area.value = text;
        view.replaceWith(area);
        area.focus();
    };
    view.addEventListener('dblclick', enterEdit);
    // 触屏的双击：不是每个浏览器都会派发 dblclick（iPhone 的 Safari），自己认一次——350ms 内、相距不到 30px 的两次抬手
    let last = null;
    view.addEventListener('pointerup', e => {
        if (e.pointerType === 'mouse') return;
        const now = { t: Date.now(), x: e.clientX, y: e.clientY };
        if (last && now.t - last.t < 350 && Math.hypot(now.x - last.x, now.y - last.y) < 30) { last = null; enterEdit(); } else last = now;
    });

    const meta = h('div', { class: 'ideas-meta' },
        item.author ? h('span', { class: 'ideas-by dim' }, `by ${item.author}`) : null,
        item.tags.map(t => h('span', { class: 'badge ideas-tag' }, t)),
        item.mine ? h('span', { class: 'badge ideas-lock' }, icon('ideas-lock'), ' 仅自己可见') : null,
        item.mine ? null : h('span', { class: 'ideas-likes dim' }, `♥ ${item.likes}`));

    const swap = h('button', { type: 'button', 'data-fk': 'ideas-swap', onclick: () => { text = swapUserChar(current()); show(); toast('已互换', 'ok'); } }, 'user⇌char');
    const copy = h('button', { type: 'button', 'data-fk': 'ideas-copy', onclick: async () => { toast((await copyText(current())) ? '已复制到剪贴板' : '复制失败，请手动复制', 'ok'); } }, '复制文本');
    const edit = h('button', { type: 'button', 'data-fk': 'ideas-edit', onclick: () => { close(null); onEdit(item); } }, '编辑');
    const closeBtn = h('button', { type: 'button', class: 'primary', 'data-fk': 'ideas-preview-close', onclick: () => close(null) }, '关闭');
    panel.append(h('div', { class: 'bk-body imp-body' }, view, meta), h('div', { class: 'bk-foot ideas-foot' }, edit, swap, copy, closeBtn));
    document.body.append(overlay);
    closeBtn.focus({ preventScroll: true });
}

/** 「这个指令有点眼熟」：更新 / 查看 / 放弃 → 'update' | 'view' | 'cancel' */
function askDuplicate() {
    const { panel, overlay, close, result } = openDialog('ideas-dup', '这个指令有点眼熟');
    const b = (fk, label, v, cls = '') => h('button', { type: 'button', class: cls || null, 'data-fk': fk, onclick: () => close(v) }, label);
    panel.append(
        h('div', { class: 'bk-body imp-body' }, h('p', null, '广场里已经有一条一模一样的内容了。要用你填的作者和标签更新那一条，还是先去看看它？')),
        h('div', { class: 'bk-foot' }, b('ideas-dup-cancel', '放弃', 'cancel'), b('ideas-dup-view', '查看', 'view'), b('ideas-dup-update', '更新', 'update', 'primary')));
    document.body.append(overlay);
    return result.then(v => v ?? 'cancel');
}

/**
 * 新建 / 编辑。
 * 可见范围二选一（新建默认「仅自己可见」）：仅自己可见 = 只存本机（ideas-mine.js），对所有人可见 = 上传到公开的表（ideas-api.js）。
 * @param {{item: object|null, items: object[], api: object, onSaved: (item: object) => void, onRemoved: (id: number|string, o?: {silent?: boolean}) => void, onView: (item: object) => void}} o
 *   item = null 是新建；items 是列表里现有的全部（公开 + 私人，查重 + 现有标签用）；api 是 ideas-api 那份。
 *   事后改可见范围：私人 → 公开先 POST、成功后才删本机那条；公开 → 私人确认后先存本机、成功后才 DELETE 表里那条（见 save）。
 */
export function openEditor({ item, items, api, onSaved, onRemoved, onView }) {
    const { panel, overlay, close } = openDialog('ideas-editor', item ? '编辑指令' : '新建指令');
    const picked = new Set(item ? item.tags : []);
    const known = tagCounts(items).map(t => t.name);
    const wasMine = !!item?.mine;
    let vis = item ? (wasMine ? 'private' : 'public') : 'private';
    let busy = false;

    const ta = h('textarea', { class: 'ph-chat-dlg-text ideas-content', 'data-fk': 'ideas-content', rows: 8, maxLength: CONTENT_MAX, placeholder: '指令的内容（必填）' });
    ta.value = item ? item.content : '';
    const author = h('input', { class: 'ph-chat-dlg-input', type: 'text', 'data-fk': 'ideas-author', maxLength: AUTHOR_MAX, placeholder: '作者（可选）' });
    author.value = item ? item.author : loadAuthor();

    // 可见范围：两个互斥的按钮（选中的是 primary，aria-pressed 同步）
    const visPrivate = h('button', { type: 'button', 'data-fk': 'ideas-vis-private', onclick: () => setVis('private') }, '仅自己可见');
    const visPublic = h('button', { type: 'button', 'data-fk': 'ideas-vis-public', onclick: () => setVis('public') }, '对所有人可见');
    const visNote = h('p', { class: 'dim ideas-edit-note', 'data-fk': 'ideas-vis-note' }, '会上传到公开的表里，所有人都能看到和修改，请不要写私密内容。');
    const setVis = v => {
        vis = v;
        visPrivate.classList.toggle('primary', v === 'private');
        visPublic.classList.toggle('primary', v === 'public');
        visPrivate.setAttribute('aria-pressed', String(v === 'private'));
        visPublic.setAttribute('aria-pressed', String(v === 'public'));
        visNote.hidden = v !== 'public';
    };
    setVis(vis);

    const pickBox = h('div', { class: 'ideas-tagpick', 'data-fk': 'ideas-tagpick' });
    const paintTags = () => {
        const all = [...new Set([...known, ...picked])];
        pickBox.replaceChildren(...(all.length ? all.map(t => h('button', {
            type: 'button', class: `badge ideas-tag${picked.has(t) ? ' primary' : ''}`, 'data-fk': 'ideas-tagpick-item', 'data-tag': t, 'aria-pressed': String(picked.has(t)),
            onclick: () => { if (picked.has(t)) picked.delete(t); else picked.add(t); paintTags(); },
        }, t)) : [h('span', { class: 'dim' }, '还没有标签')]));
    };
    paintTags();
    const tagIn = h('input', { class: 'ph-chat-dlg-input', type: 'text', 'data-fk': 'ideas-tag-input', maxLength: TAG_MAX, placeholder: '新标签' });
    const addTag = () => {
        const t = tagIn.value.trim().slice(0, TAG_MAX);
        if (!t) return;
        picked.add(t);
        tagIn.value = '';
        paintTags();
    };
    tagIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addTag(); } });

    const cancel = h('button', { type: 'button', 'data-fk': 'ideas-cancel', onclick: () => { if (!busy) close(null); } }, '取消');
    const save = h('button', { type: 'button', class: 'primary', 'data-fk': 'ideas-save' }, '保存');
    const del = item ? h('button', { type: 'button', class: 'danger', 'data-fk': 'ideas-delete' }, '删除') : null;
    const setBusy = v => { busy = v; for (const b of [cancel, save, del, visPrivate, visPublic]) if (b) b.disabled = v; };

    const fields = () => ({ content: ta.value.trim(), author: author.value.trim(), tags: cleanTags([...picked]) });
    const fail = (what, error) => { toast(`${what}：${error}`, 'error'); return null; };

    /** 公开表里的写入（新建 / 改）；失败提示并返回 null，弹框留着 */
    const toPublic = async (id, f) => {
        setBusy(true);
        const r = id == null ? await api.create(f) : await api.update(id, f);
        setBusy(false);
        return r.ok ? r.item : fail('没保存成功', r.error);
    };
    /** 本机的写入（新建 / 改） */
    const toMine = (id, f) => {
        const r = id == null ? addMine(f) : updateMine(id, f);
        return r.ok ? r.item : fail('没保存成功', r.error);
    };

    save.addEventListener('click', async () => {
        if (busy) return;
        const f = fields();
        if (!f.content) { toast('内容不能是空的', 'error'); ta.focus(); return; }
        if (f.content.length > CONTENT_MAX) { toast(`内容太长了（最多 ${CONTENT_MAX} 字）`, 'error'); return; }
        // 查重：公开和私人一起查；「更新」覆盖的是那条重复的（私人的改本机，公开的 PATCH），可见范围保持它原来的
        const dup = findDuplicate(items, f.content, item?.id ?? null);
        if (dup) {
            const choice = await askDuplicate();
            if (choice === 'cancel') return;
            if (choice === 'view') { close(null); onView(dup); return; }
            const saved = dup.mine ? toMine(dup.id, f) : await toPublic(dup.id, f);
            if (!saved) return;
            saveAuthor(f.author);
            close(null);
            onSaved(saved);
            return;
        }
        const goPublic = vis === 'public', hadId = item?.id ?? null;
        let saved = null;
        if (!item) {                                              // 新建
            saved = goPublic ? await toPublic(null, f) : toMine(null, f);
        } else if (wasMine === !goPublic) {                       // 可见范围没变：原地改
            saved = goPublic ? await toPublic(hadId, f) : toMine(hadId, f);
        } else if (goPublic) {                                    // 私人 → 公开：先 POST，成功后才删本机那条（POST 失败本机原样保留）
            saved = await toPublic(null, f);
            if (saved) {
                const r = removeMine(hadId);
                if (!r.ok) toast(`已上传，但本机那份没删掉：${r.error}`, 'error');
                else onRemoved(hadId, { silent: true });
            }
        } else {                                                  // 公开 → 私人：确认，先存本机，成功后才 DELETE 表里那条
            if (!(await askConfirm({ title: '改成仅自己可见', text: '这会把它从公开的表里删掉，所有人都看不到了，只留在你这里。', ok: '改成仅自己可见' }))) return;
            saved = toMine(null, f);
            if (saved) {
                setBusy(true);
                if (!(await flushMine())) {                         // 本机那份没确认落盘：不删表里的，两边都留着
                    setBusy(false);
                    toast('本机这份还没存好，公开的那条先不删。两边现在都有这条', 'error');
                    saveAuthor(f.author); close(null); onSaved(saved);
                    return;
                }
                const r = await api.remove(hadId);
                setBusy(false);
                if (r.ok) onRemoved(hadId, { silent: true });
                else toast('本机已存一份，公开的那条没删掉（' + r.error + '）。两边现在都有这条', 'error');
            }
        }
        if (!saved) return;
        saveAuthor(f.author);
        close(null);
        onSaved(saved);
    });

    del?.addEventListener('click', async () => {
        if (busy) return;
        if (!(await askConfirm({ title: '删除指令', text: wasMine ? '确定要删除这条仅自己可见的指令吗？删了就找不回来了。' : '确定要删除这条指令吗？所有人都会看不到它。', ok: '删除' }))) return;
        if (wasMine) {
            const r = removeMine(item.id);
            if (!r.ok) { toast(`没删成功：${r.error}`, 'error'); return; }
        } else {
            setBusy(true);
            const r = await api.remove(item.id);
            setBusy(false);
            if (!r.ok) { toast(`没删成功：${r.error}`, 'error'); return; }
        }
        close(null);
        onRemoved(item.id);
    });

    panel.append(
        h('div', { class: 'bk-body imp-body' },
            ta,
            h('div', { class: 'ideas-field' }, h('span', null, '可见范围'), h('div', { class: 'ideas-vis' }, visPrivate, visPublic), visNote),
            h('label', { class: 'ideas-field' }, h('span', null, '作者'), author),
            h('div', { class: 'ideas-field' }, h('span', null, '标签'), pickBox,
                h('div', { class: 'ideas-tagadd' }, tagIn, h('button', { type: 'button', 'data-fk': 'ideas-tag-add', onclick: addTag }, '添加')))),
        h('div', { class: 'bk-foot ideas-foot' }, del, cancel, save));
    document.body.append(overlay);
    ta.focus();
}
