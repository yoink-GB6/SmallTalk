// Feedback 附件的「从 Juttu 中选择」页（2026-12-17）：访客和管理员都用。
//
// 弹框里：最上面两个勾选项「正则」「脚本」（默认都不勾）；下面是一列可勾的行——先是「全局正则」，再是每个【带正则的预设】（「预设：名字」），
// 再往下是角色卡（顺序和 Meetup 一样 = archive.js listCards 的顺序，头像是 Meetup 用的小头像）。
//   · 「全局正则」和预设行只对「正则」有意义：没勾「正则」时置灰、不可勾（已勾的会取消）；
//   · 「添加附件」只有「正则 / 脚本」至少勾了一个、且至少勾了一行（全局 / 预设行要算上「正则」已勾）时才可点。
// 点「添加附件」：每个选中的行 × 每个勾了的类别 = 一项（该行那一类没有内容就跳过）；一项也没有 → toast「选中的卡里没有正则 / 脚本」不添加。
//   项的内容 = 各自现成的整组导出：正则 = 正则页「整组导出」同样的 JSON 数组（serializeRegexScript，去掉运行时 origin 标签），
//   脚本 = 脚本页「导出」同样的 scriptFileObject（整张卡的脚本，一个 JSON 数组，Juttu 的导入认数组）。
//   只有一项就是那一项自己，多项装成「合集」（feedback.js makeAttachBundle）；超上限不添加、提示超了多少。
// 【不带出敏感内容】预设只取 extensions.regex_scripts 那一组，预设本体和连接信息不碰；卡只取 regexScripts / 脚本，不碰卡本体、接口、key。
// 读的数据：当前卡用内存里的 state.card（最新），别的卡读存储里的卡记录（只读）。UI 模块之间有循环依赖：这个文件顶层不调用兄弟 ui 模块的函数。
import { h, toast } from '../../dom.js';
import { openDialog } from '../../dialog.js';
import { avatarEl } from '../chat/chat-ui.js';
import { state, persist } from '../../state.js';
import { listCards } from '../../archive.js';
import { store } from '../../../store.js';
import { cardKey, PRESET_PREFIX } from '../../../migrate.js';
import { cardScripts, scriptFileObject } from '../../../scripts.js';
import { serializeRegexScript } from '../../../regex-edit.js';
import { safeFileName } from '../../../card-export.js';
import { makeAttachBundle, ATTACH_TEXT_MAX } from '../../../feedback.js';

const pad2 = n => String(n).padStart(2, '0');
const stampOf = () => { const d = new Date(); return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`; };
const objs = list => (Array.isArray(list) ? list : []).filter(s => s && typeof s === 'object');

/** 一组正则 → 整组导出的文本（和正则页「整组导出」同一种：JSON 数组，每项 = 单条导出的对象，缩进 4 空格） */
export const regexGroupText = list => JSON.stringify(objs(list).map(s => JSON.parse(serializeRegexScript(s))), null, 4);
/** 一张卡的脚本 → 脚本页「导出」同样的对象，整张卡一个 JSON 数组（缩进 2 空格） */
export const scriptsText = tree => JSON.stringify(objs(tree).map(scriptFileObject), null, 2);

/**
 * 一行 + 勾了的类别 → 导出项 [{card, kind, name, text}]（没有内容的类别不出项）。row = {kind:'global'|'preset'|'card', id?, name}
 * @param {{regex: boolean, scripts: boolean}} want
 */
export async function itemsForRow(row, want) {
    const out = [];
    if (row.kind === 'global') {
        if (want.regex && objs(state.globalRegex).length) out.push({ card: '全局', kind: 'regex', name: `Juttu-全局正则-${stampOf()}.json`, text: regexGroupText(state.globalRegex) });
        return out;
    }
    if (row.kind === 'preset') {
        if (!want.regex) return out;
        const rec = await store.get(`${PRESET_PREFIX}${row.id}`);
        const list = objs(rec?.preset?.extensions?.regex_scripts);   // 只取这一组正则，预设本体不碰
        if (list.length) out.push({ card: `预设：${row.name}`, kind: 'regex', name: safeFileName(`Juttu-预设${row.name}-正则-${stampOf()}`, 'json'), text: regexGroupText(list) });
        return out;
    }
    // 卡记录 = {id, card, avatar…}；当前卡用内存里的 state.card（最新），其余读存储（只读）
    const rec = row.id === persist.cardId && state.card ? state.card : (await store.get(cardKey(row.id)))?.card;
    if (!rec) return out;
    const nm = rec.name || row.name;
    const regex = objs(rec.regexScripts);
    if (want.regex && regex.length) out.push({ card: nm, kind: 'regex', name: safeFileName(`Juttu-${nm}-正则-${stampOf()}`, 'json'), text: regexGroupText(regex) });
    const scripts = objs(cardScripts(rec));
    if (want.scripts && scripts.length) out.push({ card: nm, kind: 'scripts', name: safeFileName(`Juttu-${nm}-脚本-${stampOf()}`, 'json'), text: scriptsText(scripts) });
    return out;
}

/** 带正则的预设：[{kind:'preset', id, name}]（最近改的在前）。读不出来的当没有 */
async function presetRows() {
    try {
        const keys = (await store.keys(PRESET_PREFIX)).filter(k => k.startsWith(PRESET_PREFIX));
        const recs = [];
        for (const k of keys) { const r = await store.get(k); if (r && typeof r === 'object' && objs(r.preset?.extensions?.regex_scripts).length) recs.push(r); }
        recs.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
        return recs.map(r => ({ kind: 'preset', id: String(r.id), name: String(r.name || '未命名') }));
    } catch { return []; }
}

/**
 * 打开选择页。选好后调 take(name, text)（feedback-app.js takeAttach：本地拦长度、放进输入区），它返回 true 才关框。
 * 超上限的合集在这里先拦（提示超了多少）。
 */
export function openJuttuPicker(take) {
    const shell = openDialog('fb-juttu-dlg', '从 Juttu 中选择');
    const want = { regex: false, scripts: false };
    const rowsEl = h('div', { class: 'fb-jp-list', 'data-fk': 'fb-jp-list' }, h('div', { class: 'dim' }, '读取中……'));
    const picked = new Set();      // 行的 key
    let rows = [], busy = false;
    const add = h('button', { type: 'button', class: 'primary', 'data-fk': 'fb-jp-add', disabled: true, onclick: () => doAdd() }, '添加附件');
    const boxes = new Map();       // key → {input, row}

    const sync = () => {
        for (const [key, { input, row }] of boxes) {
            const regexOnly = row.kind !== 'card';
            const off = regexOnly && !want.regex;
            if (off && picked.has(key)) { picked.delete(key); input.checked = false; }
            input.disabled = off;
            input.closest('label')?.classList.toggle('fb-jp-off', off);
        }
        add.disabled = busy || !(want.regex || want.scripts) || !picked.size;
    };
    const kindBox = (key, text, fk) => h('label', { class: 'fb-jp-kind' },
        h('input', { type: 'checkbox', 'data-fk': fk, onchange: e => { want[key] = e.target.checked; sync(); } }), h('span', null, text));

    async function doAdd() {
        if (add.disabled) return;
        busy = true; sync();
        try {
            const items = [];
            for (const row of rows) if (picked.has(rowKey(row))) items.push(...await itemsForRow(row, want));
            if (!items.length) { toast('选中的卡里没有正则 / 脚本', 'error'); return; }
            const r = makeAttachBundle(items);
            if (!r.ok) { toast(r.code === 'attach_too_big' ? `合集超出了 ${r.over} 字（上限 ${ATTACH_TEXT_MAX} 字），少选几项再试` : '没有可添加的内容', 'error'); return; }
            if (take(r.attach.name, r.attach.text)) shell.close(true);
        } catch (e) { console.error(e); toast('读取选中的内容失败', 'error'); } finally { busy = false; sync(); }
    }

    shell.panel.append(
        h('div', { class: 'bk-body imp-body fb-attach-body' },
            h('p', { class: 'dim' }, '选要发的类别，再勾要发的卡。只发文字内容，对方点「下载」才拿到。'),
            h('div', { class: 'fb-jp-kinds' }, kindBox('regex', '正则', 'fb-jp-regex'), kindBox('scripts', '脚本', 'fb-jp-scripts')),
            rowsEl),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'fb-jp-cancel', onclick: () => shell.close(null) }, '取消'), add));
    document.body.append(shell.overlay);

    (async () => {
        let cards = [], presets = [];
        try { cards = await listCards(); } catch (e) { console.error(e); }
        presets = await presetRows();
        if (!shell.overlay.isConnected) return;
        rows = [{ kind: 'global', id: '', name: '全局正则' }, ...presets.map(p => ({ ...p, name: p.name })), ...cards.map(c => ({ kind: 'card', id: c.id, name: c.name, avatar: c.avatar }))];
        const mk = row => {
            const key = rowKey(row);
            const input = h('input', { type: 'checkbox', 'data-fk': 'fb-jp-pick', onchange: e => { e.target.checked ? picked.add(key) : picked.delete(key); sync(); } });
            boxes.set(key, { input, row });
            const label = row.kind === 'preset' ? `预设：${row.name}` : row.name;
            return h('label', { class: 'fb-jp-row', 'data-fk': 'fb-jp-row', 'data-kind': row.kind, 'data-key': key },
                input, avatarEl(row.kind === 'card' ? row.avatar : '', row.name), h('span', { class: 'fb-jp-name' }, label));
        };
        rowsEl.replaceChildren(...rows.map(mk));
        sync();
    })();
}
const rowKey = row => `${row.kind}:${row.id ?? ''}`;
