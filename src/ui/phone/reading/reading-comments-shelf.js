// 读书评论在书架这边的界面（2026-12-29，types.js「补记：读书评论」）：
//   openBookReviews(book)   书架上一本书的「书评」弹框：勾角色、一键全书（进度 / 停止）、每个角色写的（「查看」= 总书评 + 全部段评，只读；总书评能重新生成）和清空段评
//   openReviewSettings()    书架顶上的「设置」：书评模型、书评预设（「管理」打开 reading-preset-page.js）、每批字数
// 花钱的规矩：这里只在用户点按钮时调 runBook / runReview（一键全书点了直接开始，覆盖总书评先确认一次，都是用户定的）；打开弹框、勾角色只读写本机。
// 发请求在 reading-comments-run.js，关掉弹框不影响它继续跑。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟 ui 模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import { state } from '../../state.js';
import { openShell, askConfirm } from '../../dialog.js';
import { renderModelPicker, endpointById, endpointsLoading, refProblem, endpointList } from '../../model-picker.js';
import { isBuiltinId } from '../../../openai-shared.js';
import { phoneModelRef, resolveBookPreset } from '../../../phone-data.js';
import { BATCH_MIN, BATCH_MAX, BATCH_DEFAULT, BOOK_CARDS_MAX, batchSizeOf, quoteClip } from '../../../reading-comments.js';
import { phoneMem, ensurePhoneLoaded, phoneWriteBlocked, setBookModelRef, setBookBatch } from '../phone-store.js';
import { avatarEl, cardInfo } from '../chat/chat-ui.js';
import { getBookComments, setBookCards, clearCardComments, onCommentsChange } from './reading-comments-store.js';
import { runBook, runReview, estimateRun, stopComments, commentRun, onCommentRun, bookRunBlocked } from './reading-comments-run.js';
import { bookEntry } from './reading-store.js';
import { openBookPresets } from './reading-preset-page.js';

/** 「查看」里段评一次画几条 */
const VIEW_STEP = 200;

const message = e => e?.message ?? String(e);
const button = (text, fk, onclick, cls = '') => h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, 'data-fk': fk, onclick }, text);

/** 一次跑完后说一声（弹框关了也说） */
function report(res) {
    if (res.stopped) toast('已停止，写好的都留着');
    else if (!res.ok) toast(res.error, 'error');
    else if (!res.requests) toast('已经全写完了');
    else if (!res.added && !res.reviews) toast('跑完了，但这次没写出能用的评论（多半是模型拒答了）', 'error');
    else toast(res.added ? `写完了：新增 ${res.added} 条段评${res.reviews ? `、${res.reviews} 篇总书评` : ''}` : '总书评写好了', 'ok');
}

/** 弹框叠在弹框上、或模型下拉开着时，Esc 只该关最上面那个 */
function shellWithEscape(fk, title) {
    const shell = openShell({ fk, title, panelClass: 'ph-chat-dlg rdc-dlg', onEscape: () => {
        const all = document.querySelectorAll('body > .bk-overlay');
        if (all[all.length - 1] === shell.overlay && !document.querySelector('.mp-pop')) shell.close(null);
    } });
    return shell;
}

// ───────────────────────────── 一本书的书评 ─────────────────────────────

export async function openBookReviews(book) {
    const bookId = book.id;
    let cards, comments;
    try {
        await ensurePhoneLoaded();
        [cards, comments] = await Promise.all([cardInfo({ fresh: true }), getBookComments(bookId)]);
    } catch (e) { toast(message(e), 'error'); return; }

    let wanted = [...comments.cards];
    let saving = Promise.resolve();
    let starting = false;
    let seq = 0;

    const shell = shellWithEscape('rdc-dialog', `《${book.title}》的书评`);
    const why = h('p', { class: 'dim rdc-why', 'data-fk': 'rdc-why', hidden: true });
    const list = h('div', { class: 'rdc-cards', role: 'group', 'aria-label': '角色' });
    const run = h('div', { class: 'rdc-run', 'data-fk': 'rdc-run' });
    const reviews = h('div', { class: 'rdc-reviews', 'data-fk': 'rdc-reviews' });

    const boxes = new Map();   // 卡 id → {input, order}
    for (const [id, c] of cards) {
        const input = h('input', { type: 'checkbox', 'data-fk': `rdc-pick:${id}`, onchange: () => toggle(id, input.checked) });
        const order = h('span', { class: 'dim rdc-order' });
        boxes.set(id, { input, order });
        list.append(h('label', { class: 'rdc-card', 'data-fk': 'rdc-card' }, input, avatarEl(c.avatar, c.name), h('span', { class: 'rdc-name' }, c.name), order));
    }
    if (!cards.size) list.append(h('p', { class: 'dim' }, '还没有角色卡，先去 Meetup 里导入或写一张。'));

    function paintCards() {
        // 跑着时不能改勾选：这一轮发给谁开跑时就排好了，取消了也还会替他发
        const why = phoneWriteBlocked() ?? (commentRun() ? '正在写书评，等它结束（或先停下）' : '');
        for (const [id, b] of boxes) {
            const i = wanted.indexOf(id);
            b.input.checked = i >= 0;
            b.input.disabled = !!why;
            b.input.title = why;
            b.order.textContent = i >= 0 ? `第 ${wanted.filter(x => boxes.has(x)).indexOf(id) + 1} 个` : '';
        }
    }

    /** 勾一下就存。顺序 = 勾的顺序；已经删掉的卡顺手去掉 */
    function toggle(id, on) {
        if (starting || commentRun()) return paintCards();   // 刚点了生成、勾选框还没来得及灰掉
        const next = wanted.filter(x => boxes.has(x) && x !== id);
        if (on) {
            if (next.length >= BOOK_CARDS_MAX) toast(`一本书最多勾 ${BOOK_CARDS_MAX} 个角色`, 'error');
            else next.push(id);
        }
        wanted = next;
        paintCards();
        saving = saving.then(async () => {
            if (await setBookCards(bookId, next) === null) toast('这本书已经不在书架上了', 'error');
        }).catch(e => toast(message(e), 'error')).then(redraw);
    }

    const nameOf = (id, c) => cards.get(id)?.name || c.names[id] || '已删除的角色';

    function paintRun(st, est, blocked) {
        const kids = [];
        if (st) {
            const other = st.bookId !== bookId;
            const where = other ? `正在给《${bookEntry(st.bookId)?.title ?? '另一本书'}》写：` : '';
            const what = st.phase === 'review' ? '总书评' : '段评';
            const progress = st.stopping ? '正在停…' : !st.total ? '正在准备…'
                : `第 ${Math.min(st.done + 1, st.total)} / ${st.total} 次请求 · ${st.name} 正在写${what}`;
            const stop = button('停止', 'rdc-stop', () => stopComments(), 'danger');
            stop.disabled = st.stopping;
            kids.push(h('p', { 'data-fk': 'rdc-progress', role: 'status' }, where + progress), stop);
        } else {
            // 写完了就没有下一步（用户定的：没有全书重新生成；单篇总书评在下面重新生成）
            const finished = !!est && !est.error && est.requests === 0;
            const go = button(finished ? '已写完' : est?.resuming ? '继续' : '生成全书评论', 'rdc-full', () => startFull(), 'primary');
            const hint = !wanted.some(id => boxes.has(id)) ? '先在上面勾角色' : finished ? '' : blocked ?? est?.error ?? '';
            go.disabled = finished || !!hint || starting;
            kids.push(go);
            if (hint) kids.push(h('p', { class: 'dim rdc-why', 'data-fk': 'rdc-blocked' }, hint));
            else if (!finished) kids.push(h('p', { class: 'dim' }, '勾了的角色按批读完全书写段评，再各写一篇总书评。'));
        }
        run.replaceChildren(...kids);
    }

    function paintReviews(c, st, blocked) {
        const wrote = new Set(c.items.map(x => x.card));
        const rows = wanted.filter(id => boxes.has(id) || c.reviews[id] || wrote.has(id)).map(id => {
            const name = nameOf(id, c);
            const review = c.reviews[id];
            const written = wrote.has(id);
            const gen = button(review ? '重新生成' : '生成', `rdc-gen:${id}`, () => startReview(id, name));
            const no = st ? '正在写书评，等它结束（或先停下）' : blocked ?? (!cards.has(id) ? '角色卡已经删了' : written ? '' : '还没写过段评');
            gen.disabled = !!no || starting;
            gen.title = no;
            // 清空段评不用配好模型：它只删本机的东西
            const clear = button('清空段评', `rdc-clear:${id}`, () => clearComments(id, name), 'danger');
            // 一条没写出来、进度却走过去了（模型拒答）的也能清：清掉进度才能从头再试
            const stuck = st ? '正在写书评，等它结束（或先停下）' : phoneWriteBlocked() ?? (written || c.prog[id] ? '' : '还没写过段评');
            clear.disabled = !!stuck;
            clear.title = stuck;
            return h('div', { class: 'rdc-review', 'data-fk': `rdc-review:${id}` },
                h('span', { class: 'rdc-name' }, name),
                // 有段评或总书评就能看：总书评没跑出来时，已经花钱写下的段评也得看得到
                review || written ? button('查看', `rdc-view:${id}`, () => viewAll(id, name)) : h('span', { class: 'dim' }, '还没写过段评'),
                gen, clear);
        });
        reviews.replaceChildren(...(rows.length ? [h('b', null, '总书评'), ...rows] : []));
    }

    async function redraw() {
        const n = ++seq;
        try {
            const c = await getBookComments(bookId);
            const st = commentRun();
            const est = !st && wanted.some(id => boxes.has(id)) ? await estimateRun({ kind: 'book', bookId }) : null;
            if (n !== seq || shell.closed()) return;
            const blocked = st ? null : bookRunBlocked();
            const write = phoneWriteBlocked();
            why.hidden = !write;
            why.textContent = write ?? '';
            paintCards();
            paintRun(commentRun(), est, blocked);
            paintReviews(c, commentRun(), blocked);
        } catch (e) { console.warn('[书评] 弹框重画失败', message(e)); }
    }

    /** 点了直接开始（不确认次数，用户定的） */
    async function startFull() {
        if (starting) return;
        starting = true;
        try {
            await saving;
            runBook({ bookId }).then(report);
        } catch (e) { toast(message(e), 'error'); }
        finally { starting = false; redraw(); }
    }

    async function startReview(cardId, name) {
        if (starting) return;
        starting = true;
        try {
            await saving;
            if ((await getBookComments(bookId)).reviews[cardId]) {
                const ok = await askConfirm({ title: `重新生成 ${name} 的总书评？`, text: '现在这篇会被换掉。发一次请求，花额度。', ok: '重新生成', danger: false });
                if (!ok) return;
            }
            runReview({ bookId, cardId }).then(report);
        } catch (e) { toast(message(e), 'error'); }
        finally { starting = false; redraw(); }
    }

    /** 删掉的就是真没了，所以先问一句。确认框开着时又开始写了的话 clearCardComments 会抛错（原因进提示条） */
    async function clearComments(cardId, name) {
        const ok = await askConfirm({ title: '清空段评', text: `清掉 ${name} 在这本书写的全部段评？再点生成时，TA 的总书评和所有段评都会重新生成。`, ok: '清空' });
        if (!ok) return;
        try { toast(`清掉了 ${await clearCardComments(bookId, cardId)} 条段评`, 'ok'); }
        catch (e) { toast(message(e), 'error'); }
        redraw();
    }

    /**
     * 「查看」：这个角色在这本书写的全部——总书评在上，下面是段评，按书里的先后，全是只读（用户定的）。
     * 段评先画 VIEW_STEP 条，其余点「显示更多」再接：写完一整本可能有几千条，一次全建会卡。
     */
    async function viewAll(cardId, name) {
        let c;
        try { c = await getBookComments(bookId); } catch (e) { toast(message(e), 'error'); return; }
        const text = c.reviews[cardId]?.text;
        const items = c.items.filter(x => x.card === cardId)
            .sort((a, b) => a.from.floor - b.from.floor || a.from.offset - b.from.offset || (a.at ?? 0) - (b.at ?? 0));
        if (!text && !items.length) return redraw();
        // 条目就是阅读器浮层里的那种；去掉它的高度上限，整个弹框一起滚，不套第二层滚动
        const list = h('div', { class: 'rd-cmt-list', style: 'max-height:none;overflow:visible' });
        const more = button('', 'rdc-view-more', () => grow());
        let shown = 0;
        const grow = () => {
            list.append(...items.slice(shown, shown + VIEW_STEP).map(x => h('div', { class: 'rd-cmt-item', 'data-fk': 'rdc-view-item', 'data-id': x.id },
                h('div', { class: 'rd-cmt-name dim' }, `「${quoteClip(x.q, 40)}」`),
                h('div', { class: 'rd-cmt-text' }, x.text))));
            shown = Math.min(items.length, shown + VIEW_STEP);
            if (shown < items.length) more.textContent = `显示更多（还有 ${items.length - shown} 条）`; else more.remove();
        };
        const view = shellWithEscape('rdc-read', `${name} 的书评`);
        view.panel.append(
            h('div', { class: 'bk-body imp-body rdc-body' },
                h('b', null, '总书评'),
                text ? h('p', { class: 'rd-end-text', 'data-fk': 'rdc-view-review' }, text) : h('p', { class: 'dim', 'data-fk': 'rdc-view-none' }, '还没有总书评'),
                h('b', null, `段评 ${items.length} 条`), list, more),
            h('div', { class: 'bk-foot' }, button('关闭', 'rdc-read-close', () => view.close(null))));
        grow();
        document.body.append(view.overlay);
        view.panel.querySelector('[data-fk="rdc-read-close"]').focus();
    }

    shell.panel.append(
        h('div', { class: 'bk-body imp-body rdc-body' },
            why,
            h('b', null, '谁来读这本书'),
            h('p', { class: 'dim' }, '按勾的先后一个个读，后面的看得到前面写的。'),
            list, run, reviews),
        h('div', { class: 'bk-foot' }, button('关闭', 'rdc-close', () => shell.close(null))));
    document.body.append(shell.overlay);
    shell.panel.querySelector('[data-fk="rdc-close"]').focus();
    const offs = [onCommentRun(() => redraw()), onCommentsChange(id => { if (id === bookId) redraw(); })];
    shell.result.then(() => { for (const off of offs) off(); });
    paintCards();
    redraw();
}

// ───────────────────────────── 设置 ─────────────────────────────

export async function openReviewSettings() {
    try { await ensurePhoneLoaded(); }
    catch (e) { toast(message(e), 'error'); return; }
    const shell = shellWithEscape('rdc-settings', '读书评论设置');
    const attempt = async fn => { try { await fn(); } catch (e) { toast(message(e), 'error'); } sync(); };

    const followBtn = button('跟手机模型', 'rdc-model-follow', () => attempt(() => setBookModelRef(null)));
    const ownBtn = button('另选一个', 'rdc-model-own', pickOwn);
    const info = h('p', { class: 'dim', 'data-fk': 'rdc-model-info' });
    const box = h('div', { class: 'rdc-modelbox', 'data-fk': 'rdc-model-picker' });
    // 选择器里的「＋ 新增接口」和告警按钮会跳去 Settings：弹框盖在手机上面，得让开
    box.addEventListener('change', e => { if (e.target.value === '__add_endpoint__') shell.close(null); });
    box.addEventListener('click', e => { if (e.target.closest('.mp-warn')) shell.close(null); });

    /** 拿手机现在用的当起点；它用不了就从第一个就绪的、自己加的接口起步（同 Me →「接口」） */
    function pickOwn() {
        if (phoneMem.record?.bookModelRef) return;
        const cur = phoneModelRef(phoneMem.record, state.chatModel) ?? { endpoint: '', model: '' };
        let start = { endpoint: cur.endpoint ?? '', model: cur.model ?? '' };
        if (refProblem(cur) || !endpointById(cur.endpoint)) {
            const ep = endpointList().find(e => !isBuiltinId(e.id) && e.ready);
            if (ep) start = { endpoint: ep.id, model: '' };
        }
        attempt(() => setBookModelRef(start));
    }

    const number = (fk, label, min, max, save) => h('input', { type: 'number', class: 'ph-chat-dlg-input', 'data-fk': fk, 'aria-label': label, min, max, step: 1000,
        onchange: e => attempt(() => save(e.target.value)) });
    const batch = number('rdc-batch', '每批多少字', BATCH_MIN, BATCH_MAX, setBookBatch);
    // 书评预设：选哪套、改内容都在「管理」打开的那一页里（只读时也能打开看）
    const presetName = h('span', { 'data-fk': 'rdc-preset-name' });
    const presetRow = h('div', { class: 'rdc-preset-row' }, presetName, button('管理', 'rdc-preset-open', () => attempt(openBookPresets)));

    function sync() {
        if (shell.closed()) return;
        const ref = phoneMem.record?.bookModelRef ?? null;
        const why = phoneWriteBlocked();
        followBtn.classList.toggle('primary', !ref);
        ownBtn.classList.toggle('primary', !!ref);
        followBtn.setAttribute('aria-pressed', String(!ref));
        ownBtn.setAttribute('aria-pressed', String(!!ref));
        if (endpointsLoading()) { info.textContent = '读取接口列表中…'; box.replaceChildren(); box.__sig = undefined; }
        else if (!ref) { info.textContent = '现在跟手机聊天用的模型一样。'; box.replaceChildren(); box.__sig = undefined; }
        else {
            info.textContent = '写书评单独用下面这个：';
            renderModelPicker(box, { value: ref, fixAt: '#tab-provider', onChange: r => attempt(() => setBookModelRef(r)) });
        }
        batch.value = String(batchSizeOf(phoneMem.record));
        presetName.textContent = `书评预设：${resolveBookPreset(phoneMem.record).name}`;
        for (const el of [followBtn, ownBtn, batch, ...box.querySelectorAll('select, button')]) el.disabled = !!why;
        blocked.hidden = !why;
        blocked.textContent = why ?? '';
    }

    const blocked = h('p', { class: 'dim rdc-why', 'data-fk': 'rdc-why', hidden: true });
    shell.panel.append(
        h('div', { class: 'bk-body imp-body rdc-body' },
            blocked,
            h('p', null, '生成评论会按批发请求、花额度；只在你点了生成之后才发。'),
            h('b', null, '书评模型'),
            h('div', { class: 'rdc-seg', role: 'group', 'aria-label': '书评模型' }, followBtn, ownBtn),
            info, box,
            presetRow,
            h('b', null, '每批多少字'),
            h('p', { class: 'dim' }, `一批原文、每个角色发一次请求：批越大次数越少。${BATCH_MIN}–${BATCH_MAX}，默认 ${BATCH_DEFAULT}。`),
            batch),
        h('div', { class: 'bk-foot' }, button('关闭', 'rdc-settings-close', () => shell.close(null))));
    document.body.append(shell.overlay);
    shell.panel.querySelector('[data-fk="rdc-settings-close"]').focus();
    sync();
}
