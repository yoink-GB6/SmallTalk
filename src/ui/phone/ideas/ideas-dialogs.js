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

const AUTHOR_MAX = 60;
const TAG_MAX = 30;

/**
 * 预览：全文 + 作者 / 标签 + 三个按钮。
 * 双击（触屏双击）文字 = 换成一个文本框临时改；「user⇌char」互换；「复制文本」复制的是当前这份——这三样都【只改这里的这份文字，不写库】，关掉就没了。
 * @param {object} item
 * @param {{onEdit: (item: object) => void}} cb  「编辑」：交给列表去开编辑框
 */
export function openPreview(item, { onEdit }) {
    const { panel, overlay, close } = openDialog('ideas-preview', '查看完整指令');
    panel.querySelector('.bk-head')?.remove();   // 不要标题栏：弹框里直接就是内容（标题只留给读屏的 aria-label）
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
        item.tags.map(t => h('span', { class: 'badge ideas-tag' }, t)),
        item.author ? h('span', { class: 'ideas-by dim' }, `by ${item.author}`) : null,
        item.mine ? h('span', { class: 'badge ideas-lock' }, icon('ideas-lock'), ' 仅自己可见') : null,
        item.mine ? null : h('span', { class: 'ideas-likes dim' }, `♥ ${item.likes}`));

    const swap = h('button', { type: 'button', 'data-fk': 'ideas-swap', onclick: () => { text = swapUserChar(current()); show(); toast('已互换', 'ok'); } }, 'user⇌char');
    const copy = h('button', { type: 'button', 'data-fk': 'ideas-copy', onclick: async () => { toast((await copyText(current())) ? '已复制到剪贴板' : '复制失败，请手动复制', 'ok'); } }, '复制文本');
    // 正在上传 / 保存中的条目不能编辑（等它有了结果再说）
    const edit = h('button', { type: 'button', 'data-fk': 'ideas-edit', disabled: !!item.pending, title: item.pending ? '正在上传 / 保存，稍等' : null, onclick: () => { close(null); onEdit(item); } }, '编辑');
    // 按钮行照 Moon：「编辑」在最左，右边是 user⇌char、复制文本；没有「关闭」（点弹框外面 / Esc / 后退键关）
    edit.classList.add('ideas-foot-left');
    panel.append(h('div', { class: 'bk-body imp-body' }, view, meta), h('div', { class: 'bk-foot ideas-foot' }, edit, swap, copy));
    document.body.append(overlay);
}

/** 「这个指令有点眼熟」：更新 / 查看 / 放弃 → 'update' | 'view' | 'cancel' */
function askDuplicate() {
    const { panel, overlay, close, result } = openDialog('ideas-dup', '这个指令有点眼熟');
    const b = (fk, label, v, cls = '') => h('button', { type: 'button', class: cls || null, 'data-fk': fk, onclick: () => close(v) }, label);
    panel.append(
        h('div', { class: 'bk-body imp-body' }, h('p', null, '已有一条内容相同的指令，要怎么处理？')),
        h('div', { class: 'bk-foot' }, b('ideas-dup-update', '更新', 'update', 'primary'), b('ideas-dup-view', '查看', 'view'), b('ideas-dup-cancel', '放弃', 'cancel')));   // 顺序和文案照 Moon
    document.body.append(overlay);
    return result.then(v => v ?? 'cancel');
}

/**
 * 新建 / 编辑。【点保存 / 删除，弹框就关】，真正的写入由 ops（ideas-app.js）乐观更新、在后台走；失败时由 ops 负责不丢东西（见那边的注释）。
 * 所以这里没有「忙」的状态：任何路径下弹框都不会卡在不可操作的状态。查重和确认框都在关弹框【之前】，它们是纯本地判断，不等网络。
 * 可见范围二选一（新建默认「仅自己可见」）：仅自己可见 = 只存本机，对所有人可见 = 上传到公开的表。
 * @param {{item: object|null, items: object[], draft?: {content: string, author: string, tags: string[], vis?: string}|null, ops: object, onView: (item: object) => void}} o
 *   item = null 是新建；items 是列表里现有的全部（公开 + 私人 + 上传中的，查重和现有标签用）；
 *   draft：编辑 / 上传失败后重新打开时，弹框里放用户刚才写的字（覆盖 item 的内容）。
 */
export function openEditor({ item, items, draft = null, ops, onView }) {
    const { panel, overlay, close } = openDialog('ideas-editor', item ? '编辑指令' : '新建指令');
    panel.querySelector('.bk-head')?.remove();   // 不要标题栏
    const src = draft ?? item;
    const picked = new Set(src ? src.tags : []);
    const known = tagCounts(items).map(t => t.name);
    const wasMine = !!item?.mine;
    let vis = draft?.vis ?? (item ? (wasMine ? 'private' : 'public') : 'private');
    let asking = false;   // 查重 / 确认框开着时不重复触发保存（不是「忙」：这些框是纯本地、马上能点掉）

    const ta = h('textarea', { class: 'ph-chat-dlg-text ideas-content', 'data-fk': 'ideas-content', rows: 8, maxLength: CONTENT_MAX, placeholder: '输入指令内容...' });
    ta.value = src ? src.content : '';
    const author = h('input', { class: 'ph-chat-dlg-input', type: 'text', 'data-fk': 'ideas-author', maxLength: AUTHOR_MAX, placeholder: '作者名字（可选）' });
    author.value = src ? src.author : loadAuthor();

    // 可见范围：两个互斥的按钮（选中的是 primary，aria-pressed 同步）
    const visPrivate = h('button', { type: 'button', 'data-fk': 'ideas-vis-private', onclick: () => setVis('private') }, '仅自己可见');
    const visPublic = h('button', { type: 'button', 'data-fk': 'ideas-vis-public', onclick: () => setVis('public') }, '对所有人可见');
    const visNote = h('p', { class: 'dim ideas-edit-note', 'data-fk': 'ideas-vis-note' }, '（本网站所有用户都能看到哦）');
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
    const tagIn = h('input', { class: 'ph-chat-dlg-input', type: 'text', 'data-fk': 'ideas-tag-input', maxLength: TAG_MAX, placeholder: '新增标签' });
    const addTag = () => {
        const t = tagIn.value.trim().slice(0, TAG_MAX);
        if (!t) return;
        picked.add(t);
        tagIn.value = '';
        paintTags();
    };
    tagIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addTag(); } });

    const cancel = h('button', { type: 'button', 'data-fk': 'ideas-cancel', onclick: () => close(null) }, '取消');
    const save = h('button', { type: 'button', class: 'primary', 'data-fk': 'ideas-save' }, '保存');
    const del = item ? h('button', { type: 'button', class: 'danger ideas-foot-left', 'data-fk': 'ideas-delete' }, '删除') : null;   // 删除在按钮行最左，取消 / 保存在右

    const fields = () => ({ content: ta.value.trim(), author: author.value.trim(), tags: cleanTags([...picked]) });
    /** 本机的同步写入被拒（只读标签页等）：提示，弹框留着，内容不丢 */
    const refused = r => { if (r && r.ok === false) { toast(`没保存成功：${r.error}`, 'error'); return true; } return false; };

    save.addEventListener('click', async () => {
        if (asking) return;
        const f = fields();
        if (!f.content) { toast('内容不能是空的', 'error'); ta.focus(); return; }
        if (f.content.length > CONTENT_MAX) { toast(`内容太长了（最多 ${CONTENT_MAX} 字）`, 'error'); return; }
        // 查重：公开、私人、上传中的一起查；「更新」覆盖的是那条重复的（私人的改本机，公开的后台保存），可见范围保持它原来的
        const dup = findDuplicate(items, f.content, item?.id ?? null);
        if (dup) {
            asking = true;
            const choice = await askDuplicate();
            asking = false;
            if (choice === 'cancel') return;
            if (choice === 'view') { close(null); onView(dup); return; }
            if (dup.pending) { toast('那一条正在上传 / 保存，稍后再试', 'error'); return; }
            if (dup.mine) { if (refused(ops.editMine(dup.id, f))) return; } else ops.editPublic(dup, f);
            saveAuthor(f.author);
            close(null);
            return;
        }
        const goPublic = vis === 'public';
        if (!item) {                                              // 新建
            if (goPublic) ops.createPublic(f); else if (refused(ops.createMine(f))) return;
        } else if (wasMine === !goPublic) {                       // 可见范围没变：原地改
            if (goPublic) ops.editPublic(item, f); else if (refused(ops.editMine(item.id, f))) return;
        } else if (goPublic) {                                    // 私人 → 公开
            if (refused(ops.mineToPublic(item, f))) return;
        } else {                                                  // 公开 → 私人：先确认（还在关弹框之前）
            asking = true;
            const yes = await askConfirm({ title: '改成仅自己可见', text: '这会把它从公开的表里删掉，所有人都看不到了，只留在你这里。', ok: '改成仅自己可见' });
            asking = false;
            if (!yes) return;
            if (refused(ops.publicToMine(item, f))) return;
        }
        saveAuthor(f.author);
        close(null);
    });

    del?.addEventListener('click', async () => {
        if (asking) return;
        asking = true;
        const yes = await askConfirm({ title: '删除指令', text: wasMine ? '确定要删除这条仅自己可见的指令吗？删了就找不回来了。' : '确定要删除这条指令吗？所有人都会看不到它。', ok: '删除' });
        asking = false;
        if (!yes) return;
        if (wasMine) { if (refused(ops.deleteMine(item.id))) return; } else ops.deletePublic(item);
        close(null);
    });

    panel.append(
        h('div', { class: 'bk-body imp-body' },
            ta,
            // 作者、标签：标签字和输入框在同一行（已选 / 可选的标签片在下面）
            h('label', { class: 'ideas-field ideas-row' }, h('span', null, '作者：'), author),
            h('div', { class: 'ideas-field' },
                h('div', { class: 'ideas-row' }, h('span', null, '标签：'), tagIn, h('button', { type: 'button', 'data-fk': 'ideas-tag-add', onclick: addTag }, '添加')),
                pickBox),
            h('div', { class: 'ideas-field' }, h('div', { class: 'ideas-vis' }, visPrivate, visPublic), visNote)),   // 「可见范围」小标题去掉，只留两个选项
        h('div', { class: 'bk-foot ideas-foot' }, del, cancel, save));
    document.body.append(overlay);
    ta.focus();
}
