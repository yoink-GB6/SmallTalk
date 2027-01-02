// Alter 的条目页（会话菜单「设定」进；契约 types.js「补记：Alter」）。条目行的样子就是 Chat「聊天预设」那一套（me-preset.js blockRowEl 等），
// 排序换成拖动把手（drag-sort.js），占位条目也能开关；只有这一份，没有预设库、导入导出。
// 数据全走 alter-store.js；改完 / 拖完 / 开关当场存，从下一次请求起生效（改条目不发请求）。

import { h } from '../../dom.js';
import { attachDragSort, dragHandle } from '../../drag-sort.js';
import { alterBlockName, isBuiltinAlterBlock, ALTER_LIMIT } from '../../../alter-data.js';
import { SAMPLE_KINDS, charCount } from '../../../alter-sample.js';
import { phoneWriteBlocked } from '../phone-store.js';
import { askConfirm } from '../chat/chat-ui.js';
import { applyBlocked, attempt, blockNote } from '../chat/me-common.js';
import { blockRowEl, blockEditorEl, blockRemoveEl, replaceBlockRows } from '../chat/me-preset.js';
import { getAlterSettings, setAlterBlocks, editAlterBlock, addAlterBlock, deleteAlterBlock, resetAlterHow, setAlterLimit, ensureAlterSample } from './alter-store.js';

const FK = 'alter-block';

/** @returns {{el: HTMLElement, sync: () => void}}   sync：数据变了 / 进到这一页时调（没变的部分不重画，不打断正在输入的框） */
export function makeAlterBlocks() {
    const open = new Set();   // 展开着的条目 id（只在内存里）
    let blocks = [];          // 画面上的这一份：拖动先改它、马上重画，再去存（不然松手后要弹回去等落盘）
    let shape = '', busy = 0, chain = Promise.resolve();

    /** 存一次：排队一个一个来（每次都是读现在的再改）；都存完了照存储里的再对一遍（被拒的改动退回去） */
    function save(write) {
        busy++;
        const p = chain.then(() => attempt(write));
        chain = p.then(() => { if (!--busy) sync(); });
        return p;
    }

    const list = h('div', { class: 'plist ph-me-blocklist', 'data-fk': 'alter-blocks' });
    attachDragSort(list, {
        item: '.pitem', handle: '.drag-handle', canDrag: () => !phoneWriteBlocked(), ids: () => blocks.map(b => b.id),
        onMove(from, to) {
            const next = [...blocks];
            next.splice(to, 0, ...next.splice(from, 1));
            blocks = next;
            paint();
            save(() => setAlterBlocks(next));
        },
    });

    async function remove(b) {
        if (!await askConfirm({ title: `删除条目「${alterBlockName(b) || '（未命名条目）'}」？`, text: '内容会一并删掉。', ok: '删除' })) return;
        open.delete(b.id);
        save(() => deleteAlterBlock(b.id));
    }

    /** 素材条目展开：这次进应用取到的原话，只读 */
    function sampleBody(kind) {
        const count = h('span', { class: 'ph-me-hint', 'data-fk': 'alter-sample-count' });
        const box = h('div', { class: 'ph-alter-sample', 'data-fk': 'alter-sample' });
        ensureAlterSample().then(s => {
            count.textContent = `${s[kind].reduce((n, t) => n + charCount(t), 0)} 字`;
            box.replaceChildren(...s[kind].map(t => h('p', null, t)));
            box.hidden = !s[kind].length;
        }, () => {});   // 失败在 alter-store.js 里记过日志
        return h('div', { class: 'body' }, count, box);
    }

    function row(b) {
        const isOpen = open.has(b.id), name = alterBlockName(b), sample = SAMPLE_KINDS.includes(b.id);
        const section = !b.marker && !b.content.trim();
        const onToggle = () => { if (isOpen) open.delete(b.id); else open.add(b.id); paint(); };
        const body = !isOpen ? null : sample ? sampleBody(b.id) : blockEditorEl({
            fk: FK, id: b.id, name, content: b.content,
            onName: isBuiltinAlterBlock(b.id) ? null : v => save(() => editAlterBlock(b.id, { name: v })),
            onText: v => save(() => editAlterBlock(b.id, { content: v })),
            extra: b.id !== 'how' ? null : h('div', { class: 'ph-me-btnrow' },
                h('button', { class: 'btn ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'alter-how-reset', onclick: () => save(resetAlterHow) }, '恢复默认')),
        });
        return blockRowEl({
            fk: FK, id: b.id, marker: b.marker ?? '', label: name || '（未命名条目）', badge: b.marker ? '占位' : section ? '空' : '', enabled: b.enabled, section, open: isOpen,
            onEnable: on => save(() => editAlterBlock(b.id, { enabled: on })),
            onToggle: b.marker && !sample ? null : onToggle,
            tail: [dragHandle(!!phoneWriteBlocked()),isBuiltinAlterBlock(b.id) ? null : blockRemoveEl(FK, () => remove(b))],
            body,
        });
    }

    /** 画条目：结构（顺序、开关、名字、空不空、展开）变了才重画，否则只把内容填回没有焦点的框 */
    function paint() {
        const next = JSON.stringify([...open, '|', ...blocks.map(b => [b.id, alterBlockName(b), b.enabled, !b.marker && !b.content.trim()])]);
        if (next !== shape) { shape = next; replaceBlockRows(list, blocks.map(row)); }
        else for (const ta of list.querySelectorAll(`[data-fk="${FK}-text"]`)) {
            const b = blocks.find(x => x.id === ta.dataset.bid);
            if (b && document.activeElement !== ta) ta.value = b.content;
        }
        applyBlocked(el);
    }

    const add = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'alter-block-add', onclick: () => save(async () => { open.add(await addAlterBlock({ name: '新条目' })); }) }, '＋ 新增条目');
    const limit = h('input', { type: 'number', class: 'ph-me-input', min: ALTER_LIMIT.min, max: ALTER_LIMIT.max, step: 500, 'aria-label': '素材最多带多少字', 'data-w': '', 'data-fk': 'alter-limit' });
    limit.addEventListener('change', async () => {
        const v = limit.value.trim();
        if (v && Number.isFinite(Number(v))) await save(() => setAlterLimit(Number(v)));
        limit.value = String(getAlterSettings().limit);   // 超范围的被夹回、空着 / 乱写的退回原值
    });

    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'alter-blocks' }, blockNote(),
        list,
        h('div', { class: 'ph-me-btnrow' }, add),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '素材最多带多少字'), limit, h('span', { class: 'ph-me-hint' }, '下次进来生效')));

    function sync() {
        if (busy) return;   // 还有没存完的：存完那一下会再来
        const s = getAlterSettings();
        blocks = s.blocks;
        if (document.activeElement !== limit) limit.value = String(s.limit);
        paint();
    }
    return { el, sync };
}
