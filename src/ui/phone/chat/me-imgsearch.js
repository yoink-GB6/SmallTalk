// 「Me」→「接口」页下面的「图片搜索」一组（2026-11-29；契约 types.js「图片搜索接口」）：用户自己加的、可能带 key 的搜图服务。
//   标题一行「图片搜索来源：（用户加的、开着的）必应，维基」，下面「添加」，再下面列表：每条有名字、开关、上移 / 下移、编辑、删除；一条都没有时列表是空的。
//   「添加」/「编辑」：表单（名字、请求地址模板、key、key 放哪、前缀 / 请求头名、结果里图片地址的位置、「测试」）。「从模板填」只是预填表单。
// key 的输入框照接口页的做法：密码框、autocomplete=new-password，保存后清空；改一条已经有 key 的，留空 = 不改，另有「清除已保存的 key」。
// 界面上从来拿不到已保存的 key（imgsearch-store.js 给的都是 hasKey），所以也没有「显示 key」。
//
// 所有写操作先问 phoneWriteBlocked（只读标签页 / 停止保存后 / 正在恢复备份）：不能写时控件灰掉（data-w，me-common.js applyBlocked）。

import { h, toast } from '../../dom.js';
import { phoneWriteBlocked } from '../phone-store.js';
import { listImgSearch, saveImgSearch, deleteImgSearch, setImgSearchOn, moveImgSearch, testImgSearch, onImgSearchChange } from '../imgsearch-store.js';
import { IMGSEARCH_TEMPLATES, LIMITS } from '../../../phone-imgsearch.js';
import { applyBlocked, attempt } from './me-common.js';
import { vaultInfo } from '../../../vault-state.js';   // 保险箱模式（纯模块）

const BUILTIN_TITLE = '图片搜索来源：必应，维基';

const KEY_IN_LABEL = {
    none: '不用 key',
    url: '放在地址里的 {key}',
    header: '请求头 Authorization',
    customHeader: '自定义请求头',
};

export function makeImgSearchSection() {
    const list = h('div', { class: 'ph-me-imgs-list', 'data-fk': 'me-imgs-list' });
    const addBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-imgs-add', onclick: () => openForm(null) }, '添加');
    const formBox = h('div', { class: 'ph-me-imgs-formbox' });
    // 标题一行列出这次搜图会用到的来源（2026-12-09 用户定的文案：以前的两段说明是写给程序看的，删了）：用户自己加的、开着的在前，内置的必应、维基在后
    const title = h('h3', { class: 'ph-me-sechead', 'data-fk': 'me-imgs-title' }, BUILTIN_TITLE);
    const el = h('section', { class: 'ph-me-imgs', 'data-fk': 'me-imgs' },
        title, h('div', { class: 'ph-me-btnrow' }, addBtn), list, formBox);

    let formOpen = false;
    let seq = 0;

    async function paintList() {
        const my = ++seq;
        let items = [];
        try { items = await listImgSearch(); } catch (e) { items = []; }
        if (my !== seq) return;
        title.textContent = `图片搜索来源：${[...items.filter(p => !p.off).map(p => p.name), '必应', '维基'].join('，')}`;
        list.replaceChildren(...items.map((p, i) => row(p, i, items.length)));   // 一条都没加 = 空（标题里已经写了必应、维基）
        applyBlocked(el);
    }

    function row(p, i, n) {
        const on = h('input', { type: 'checkbox', 'data-w': '', 'data-fk': 'me-imgs-on', checked: !p.off, 'aria-label': `启用 ${p.name}` });
        on.checked = !p.off;
        on.addEventListener('change', () => attempt(() => setImgSearchOn(p.id, on.checked)).then(paintList));
        let armed = false;
        const del = h('button', { class: 'btn ph-me-btn small danger', type: 'button', 'data-w': '', 'data-fk': 'me-imgs-del' }, '删除');
        del.addEventListener('click', () => {
            if (!armed) { armed = true; del.textContent = '确定删除？'; setTimeout(() => { armed = false; if (del.isConnected) del.textContent = '删除'; }, 4000); return; }
            attempt(() => deleteImgSearch(p.id)).then(paintList);
        });
        return h('div', { class: 'ph-me-imgs-row', 'data-id': p.id },
            h('label', { class: 'ph-me-imgs-name' }, on, h('span', null, p.name, ' ', h('span', { class: 'ph-me-dim' }, p.host)),
                p.keyIn !== 'none' && !p.hasKey ? h('span', { class: 'ph-me-imgs-nokey', 'data-fk': 'me-imgs-nokey' }, '还没填 key') : null),
            h('div', { class: 'ph-me-imgs-ops' },
                h('button', { class: 'btn ph-me-btn small', type: 'button', 'data-fk': 'me-imgs-up', disabled: i === 0 || !!phoneWriteBlocked(), title: '上移', onclick: () => attempt(() => moveImgSearch(p.id, -1)).then(paintList) }, '↑'),
                h('button', { class: 'btn ph-me-btn small', type: 'button', 'data-fk': 'me-imgs-down', disabled: i === n - 1 || !!phoneWriteBlocked(), title: '下移', onclick: () => attempt(() => moveImgSearch(p.id, 1)).then(paintList) }, '↓'),
                h('button', { class: 'btn ph-me-btn small', type: 'button', 'data-w': '', 'data-fk': 'me-imgs-edit', onclick: () => openForm(p) }, '编辑'),
                del));
    }

    /** 表单。p = 要改的那条（公开版），null = 新加 */
    function openForm(p) {
        formOpen = true;
        const inVault = vaultInfo.mode === 'vault';
        addBtn.hidden = true;
        const field = (label, input, hint, fk) => h('label', { class: 'ph-me-field', ...(fk ? { 'data-fk': fk } : {}) }, h('span', { class: 'ph-me-label' }, label), input, hint ? h('span', { class: 'ph-me-hint' }, hint) : null);
        const tpl = h('select', { 'data-fk': 'me-imgs-tpl' }, h('option', { value: '' }, '从模板填…'), ...IMGSEARCH_TEMPLATES.map(t => h('option', { value: t.id }, t.name)));
        const name = h('input', { type: 'text', class: 'ph-me-input', 'data-fk': 'me-imgs-name', maxLength: LIMITS.name, value: p?.name ?? '', placeholder: '比如 Pixabay' });
        const url = h('input', { type: 'text', class: 'ph-me-input', 'data-fk': 'me-imgs-url', maxLength: LIMITS.url, value: p?.url ?? '', placeholder: 'https://…{q}…', spellcheck: false, autocomplete: 'off' });
        const keyIn = h('select', { 'data-fk': 'me-imgs-keyin' }, ...Object.entries(KEY_IN_LABEL).map(([v, t]) => h('option', { value: v }, t)));
        keyIn.value = p?.keyIn ?? 'none';
        const key = h('input', { type: 'password', class: 'ph-me-input', 'data-fk': 'me-imgs-key', autocomplete: 'new-password', spellcheck: false,
            placeholder: p?.hasKey ? '已保存（留空 = 不改）' : 'key' });
        let clearKey = false;
        const clearBtn = p?.hasKey ? h('button', { class: 'btn ph-me-btn small', type: 'button', 'data-fk': 'me-imgs-clearkey', onclick: () => {
            clearKey = true; key.value = ''; key.placeholder = '保存后清除已保存的 key'; clearBtn.disabled = true;
        } }, '清除已保存的 key') : null;
        const prefix = h('input', { type: 'text', class: 'ph-me-input', 'data-fk': 'me-imgs-prefix', maxLength: LIMITS.keyPrefix, value: p?.keyPrefix ?? '', placeholder: '比如 Bearer 、Client-ID （可以不填）', spellcheck: false });
        const header = h('input', { type: 'text', class: 'ph-me-input', 'data-fk': 'me-imgs-header', maxLength: LIMITS.headerName, value: p?.headerName ?? '', placeholder: '比如 X-Api-Key', spellcheck: false });
        const path = h('input', { type: 'text', class: 'ph-me-input', 'data-fk': 'me-imgs-path', maxLength: LIMITS.path, value: p?.path ?? '', placeholder: 'hits.*.webformatURL', spellcheck: false });
        // 「擅长什么」（2026-11-30）：给角色挑来源用，会原样写进发给角色的规则里（「名字：这句话」）；可以不填
        const note = h('input', { type: 'text', class: 'ph-me-input', 'data-fk': 'me-imgs-note', maxLength: LIMITS.note, value: p?.note ?? '', placeholder: '比如 好看的摄影图：风景、食物' });
        const result = h('div', { class: 'ph-me-imgs-result', 'data-fk': 'me-imgs-result', 'aria-live': 'polite' });
        const keyRow = field('key', h('div', { class: 'ph-me-imgs-keyrow' }, key, clearBtn), '只存在这个浏览器里；界面上不会再显示出来。', 'me-imgs-keyfield');
        const prefixRow = field('前缀（可选）', prefix, '加在 key 前面一起放进请求头，注意末尾的空格。', 'me-imgs-prefixfield');
        const headerRow = field('请求头名', header, null, 'me-imgs-headerfield');
        // 保险箱模式（给 key 设了密码，types.js「保险箱」）：这个表单里没有 key 框、没有「测试」——点「保存」时弹出保险箱自己的框，在那里填 key、测试
        const vaultNote = h('p', { class: 'ph-me-hint', 'data-fk': 'me-imgs-vault-note' }, 'key 加了密码：点「保存」后在弹出的保险箱框里填 key（也在那里测试）。');
        const showByKeyIn = () => {
            const k = keyIn.value;
            keyRow.hidden = k === 'none' || inVault;
            vaultNote.hidden = !inVault || k === 'none';
            prefixRow.hidden = !(k === 'header' || k === 'customHeader');
            headerRow.hidden = k !== 'customHeader';
        };
        keyIn.addEventListener('change', showByKeyIn);
        tpl.addEventListener('change', () => {
            const t = IMGSEARCH_TEMPLATES.find(x => x.id === tpl.value);
            if (!t) return;
            name.value = t.name; url.value = t.url; keyIn.value = t.keyIn; prefix.value = t.keyPrefix ?? ''; header.value = t.headerName ?? ''; path.value = t.path; note.value = t.note ?? '';
            showByKeyIn();
        });
        const draft = () => ({ name: name.value, url: url.value, keyIn: keyIn.value, keyPrefix: prefix.value, headerName: header.value, path: path.value, note: note.value,
            ...(key.value.trim() ? { apiKey: key.value } : {}), ...(clearKey ? { clearKey: true } : {}) });
        const say = (text, bad) => { result.className = 'ph-me-imgs-result' + (bad ? ' bad' : ''); result.replaceChildren(text); };

        let testing = null;
        const testBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-fk': 'me-imgs-test' }, '测试');
        testBtn.addEventListener('click', async () => {
            testing?.abort();
            const ctl = new AbortController();
            testing = ctl;
            testBtn.disabled = true;
            say('正在用关键词 cat 试一次…');
            const r = await testImgSearch(draft(), p?.id, { signal: ctl.signal });
            if (testing !== ctl) return;
            testing = null;
            testBtn.disabled = false;
            if (!r.ok) return say(`失败：${r.reason}`, true);
            // 缩略图照聊天里的样子显示（不带 referrer；2026-11-29 起自定义接口的图【不加】crossorigin：很多图床不回跨域头，加了就永远显示不出来）。
            // 判定：图真的加载出来才算成功；加载失败 = 失败（聊天里也会是「图片加载失败」）
            const img = h('img', { class: 'ph-me-imgs-thumb', alt: '测试搜到的图', 'data-fk': 'me-imgs-thumb' });
            img.referrerPolicy = 'no-referrer';
            const label = h('span', null, '取到了图片地址，正在加载…');
            img.addEventListener('load', () => { if (label.isConnected) label.textContent = '成功：搜到了这张'; }, { once: true });
            img.addEventListener('error', () => { if (label.isConnected) say('失败：取到了图片地址，但图片加载不出来（地址失效，或这个网站不让别的网页显示它的图），聊天里也会是「图片加载失败」', true); }, { once: true });
            img.src = r.thumb;
            result.className = 'ph-me-imgs-result ok';
            result.replaceChildren(label, img);
        });

        const close = () => { testing?.abort(); testing = null; formOpen = false; formBox.replaceChildren(); addBtn.hidden = false; paintList(); };
        const saveBtn = h('button', { class: 'btn ph-me-btn primary', type: 'button', 'data-w': '', 'data-fk': 'me-imgs-save' }, '保存');
        saveBtn.addEventListener('click', async () => {
            let res;
            try { res = await saveImgSearch(draft(), p?.id); } catch (e) { return say(e?.message ? String(e.message) : String(e), true); }
            if (res?.cancelled) return say('没有保存（在保险箱的框里取消了）');
            key.value = '';
            close();
            if (res.keyCleared) toast('请求地址换了网站，原来保存的 key 已经清除了（不会把给别的网站的 key 发过去），请重新填写。', 'error');
        });
        const cancelBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-fk': 'me-imgs-cancel', onclick: close }, '取消');

        formBox.replaceChildren(h('div', { class: 'ph-me-imgs-form', 'data-fk': 'me-imgs-form' },
            h('p', { class: 'ph-me-label' }, p ? `编辑「${p.name}」` : '添加图片搜索接口'),
            h('div', { class: 'ph-me-field' }, tpl),
            field('名字', name),
            field('擅长什么（可选）', note, '一句话，会写进给角色看的规则里，帮它挑来源（它写 [图片@名字:关键词] 就先用这一家）。', 'me-imgs-notefield'),
            field('请求地址模板', url, '必须 https://。用 {q} 代表关键词；key 要放在地址里的话用 {key}。比如 https://pixabay.com/api/?key={key}&q={q}'),
            field('key 放哪', keyIn),
            keyRow, vaultNote, prefixRow, headerRow,
            field('结果里图片地址的位置', path, '用点隔开：名字取字段，数字取数组第几个（从 0 数），* 表示数组里第一个取得到的（省略下标也一样）。比如 hits.*.webformatURL、results.0.urls.small、photos.*.src.medium'),
            h('div', { class: 'ph-me-btnrow' }, testBtn, saveBtn, cancelBtn),
            result));
        showByKeyIn();
        testBtn.hidden = inVault;
        applyBlocked(el);
        name.focus();
    }

    onImgSearchChange(() => { if (el.isConnected && !formOpen) paintList(); });

    return { el, render: () => { if (!formOpen) paintList(); else applyBlocked(el); } };
}
