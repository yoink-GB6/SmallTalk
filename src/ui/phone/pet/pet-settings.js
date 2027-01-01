// Settings「样式」页最下面的「桌宠」一栏（2026-12-21；第二步改成和上面主题那一栏同一个版式；第五步去掉选择模式、编辑挪进格子右上角的菜单）。
// 用户定的：不写说明文字。wallpaper-pages.js 的 renderStylePage 每次进页调一次 renderPetSettings()。
//
// 版式（第六步：「在 RP 页也显示」挪到「导入桌宠」右边、「吃什么」挪进编辑弹框，样式页这一栏就只剩一行按钮 + 格子）：
//   分隔行（上下两条线）：「导入桌宠」（+ 隐藏的文件框）+「在 RP 页也显示」勾选（选「无」时灰着；窄屏不显示）。
//   → 预览格子（按宽度自适应的网格，每格 = 预览 + 正下方的名字）：第一格「无」，然后自带的狐狸，然后导入的（按导入时间）。
//     点一格 = 用那只（pet-prefs.js choosePet，引擎当场换）；当前那格描强调色边框、名字加粗。
//     每只（「无」除外）预览框内侧右上角一个「⋯」菜单按钮 pet-menu-btn:<id>（点它不算选中这只），菜单（chat-ui.js popupMenu，data-fk pet-tile-menu）：
//       「编辑」pet-edit：页内弹框「编辑桌宠：<名字>」，里面是这一只的帧（导入的图片包才有：素材朝向、各动作几帧、删动作、「添加图片」）、语录（绑卡、写台词、逐条编辑）和「吃什么」（全局一份 petfood，任何一只的弹框里改的都是同一份）；
//       「导出」pet-export-one：导出这一只；「删除」pet-del-one：确认一次后真删（自带的狐狸没有这一项）。
//   窄屏 ≤ 900px 不显示「在 RP 页也显示」：用户定的，窄屏在 RP 页一律不出现桌宠。
// 预览图不存：用素材包的 idle 帧现画到 canvas 上（位图 = 格子数，CSS 撑大 + image-rendering: pixelated，像素不糊）。
// class 都是 pet- 开头的自己一套（不借 .st-theme-*：主题的测试 / 脚本按那些 class 全页数格子），样子照抄主题格子，在 phone.css「桌宠：样式页」一段。
// 控件只用现成的：按钮 .btn、勾选框 label.inline、菜单 popupMenu、弹框 pet-images-ui.js openLayer（= dialog.js openDialog，叠着时 Esc 只关最上面一层）。不自己画浮层。
// 本模块只在函数体里用别的 ui 模块（src/ui/*.js 之间有故意保留的循环依赖）。

import { h } from '../../dom.js';
import { petFrameRgba } from '../../../pet-pack.js';
import { BUILTIN_PET_ID } from '../../../pet-store-format.js';
import { currentPetId, petRpOn, choosePet, setPetRp, petScaleOf, setPetScale, PET_SCALE_LIMITS } from './pet-prefs.js';
import { listPets, importPetFiles, exportPet, deletePets } from './pet-pack-ui.js';
import { renderPetFrames, openLayer } from './pet-images-ui.js';   // 只在函数体里调用
import { renderPetTalk } from './pet-talk-ui.js';   // 只在函数体里调用
import { renderPetFood } from './pet-food-ui.js';   // 只在函数体里调用
import { popupMenu } from '../chat/chat-ui.js';   // 只在函数体里调用
import { icon } from '../icons.js';

const NONE = 'none';   // 「无」那一格在 data-fk 里的名字（pet-pick:none）
let drawSeq = 0;   // 每画一次加一：异步读完列表回来时已经有更新的一次在画了，就丢掉这次

const page = () => document.querySelector('.ph-set-page[data-page="style"]');

/**
 * 画（或重画）「桌宠」一栏。容器 #pet-settings 第一次画时建在样式页的最后（主题平铺下面）。进页时调。
 * 2026-12-22：用到才画——打开 Settings（不管哪一页）都会建一遍样式页，以前这里当场就列桌宠，列表里自带狐狸的预览要取 pets/fox.json + 12 张图；
 *   这些请求正好撞上「更新」时会让新版离线缓存晚半分钟接管。现在等这一栏真的显示出来（样式页切到前台，这一栏有了盒子）才列：
 *   没进样式页的人一次都不取（选了狐狸的人引擎那边照常在启动后取，和这里无关）。
 *   用 ResizeObserver 等"有盒子"（页面 display: none 时这一栏是 0×0，显示出来那一刻尺寸变了就会回调）；不用 IntersectionObserver：
 *   它算的是露在滚动框里的部分，这一栏在样式页最下面，没滚到之前一直不算"看得见"。
 */
export function renderPetSettings() {
    const pg = page();
    if (!pg) return;
    let box = pg.querySelector('#pet-settings');
    if (!box) box = h('div', { id: 'pet-settings', class: 'pet-settings', 'data-fk': 'pet-settings' });
    pg.append(box);   // 别的东西后来追加进页面时，桌宠这一栏仍留在最下面
    return fillWhenShown(box);
}

/** 列表变了（导入、删除、从备份恢复）时重画；栏不在页面上就什么都不做（同样等它显示出来才列） */
export function refreshPetSettings() {
    const box = page()?.querySelector('#pet-settings');
    return box ? fillWhenShown(box) : Promise.resolve();
}

let shown = null;   // 正在等哪一栏显示出来：{box, ro, wait}
/** 这一栏现在有盒子（看得见）就马上列；不然等它显示出来再列（只等一次，期间再叫就共用这一次） */
function fillWhenShown(box) {
    if (box.getClientRects().length || typeof ResizeObserver !== 'function') return fillPetSettings();
    if (shown?.box === box) return shown.wait;
    shown?.ro.disconnect();
    const me = { box, ro: null, wait: null };
    me.wait = new Promise(done => {
        me.ro = new ResizeObserver(() => {
            if (!box.getClientRects().length) return;
            me.ro.disconnect();
            if (shown === me) shown = null;
            fillPetSettings().then(done, done);
        });
        me.ro.observe(box);
    });
    shown = me;
    return me.wait;
}

async function fillPetSettings() {
    const my = ++drawSeq;
    let pets, readOk = true;
    try { pets = await listPets(); } catch (e) { console.warn('桌宠列表没读出来', e); pets = []; readOk = false; }
    const box = page()?.querySelector('#pet-settings');
    if (my !== drawSeq || !box) return;
    let cur = currentPetId();
    // 选的那只已经不在了：回到「无」。只在列表真的读出来时这么判（读失败 = 暂时取不到，不动偏好；契约同 pet-prefs.js currentPetPack）
    if (readOk && cur && !pets.some(p => p.id === cur) && cur !== BUILTIN_PET_ID) {
        cur = '';
        choosePet('').catch(e => console.warn('桌宠', e));
    }
    const cells = [{ id: NONE, name: '无', pack: null }, ...pets].map(p => cellOf(p, cur));
    box.replaceChildren(
        barOf(cur),
        h('div', { class: 'pet-grid', 'data-fk': 'pet-grid', role: 'group', 'aria-label': '桌宠' }, ...cells, newCell()),
    );
}

// 「自定义」（新增桌宠）还没做完，先不对用户开放（2027-01-01 用户定）：格子照常显示，点了只弹一句「敬请期待」。
// 表单、导入、存储的代码都原样留着，做完把 PET_CUSTOM_READY 改成 true 就恢复。
// 测试照旧要走表单，所以认一个测试开关 cookie（browser-tests/harness.mjs 默认放）。
const PET_CUSTOM_READY = false;
const PET_CUSTOM_TEST_COOKIE = 'smalltalk_test_pet_custom=1';
const petCustomOpen = () => {
    if (PET_CUSTOM_READY) return true;
    try { return document.cookie.split(/;\s*/).includes(PET_CUSTOM_TEST_COOKIE); } catch { return false; }
};

/** 最后一格（2026-12-22）：和别的格子一样大，预览框里一个加号，名字「自定义」；点了打开「新增桌宠」表单（没开放时只提示，见上） */
function newCell() {
    const prev = h('div', { class: 'pet-prev pet-prev-new' });
    prev.append(icon('chat-plus'));
    const hit = h('div', { class: 'pet-pick', 'data-fk': 'pet-new', role: 'button', tabindex: '0', 'aria-label': '新增桌宠' },
        prev, h('div', { class: 'pet-tile-name' }, '自定义'));
    const go = () => {
        if (!petCustomOpen()) { import('../../dom.js').then(m => m.toast('敬请期待')); return; }
        openNewPetForm().catch(e => console.warn('桌宠：新增表单', e));
    };
    hit.addEventListener('click', go);
    hit.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    return h('section', { class: 'pet-cell pet-cell-new', 'data-pet-id': '' }, hit);
}

/** 表单最上面那一行、「导入文件」左边的小字（用户定的） */
export const PET_NEW_HINT = '将参考图发送给某个可生图模型，每张提示词获得的图片添加入对应位置后点击生成（最好根据角色设定调整提示词的动作和姿势哦）';
export const PET_IMPORT_HINT = '支持酒馆立绘包、Shimeji-ee 图片包、Juttu 包';
const SHEET_ACCEPT = '.png,.webp,.jpg,.jpeg,image/png,image/webp,image/jpeg';

/** 把一段字复制到剪贴板：先 navigator.clipboard，不行退回临时文本框 + execCommand('copy')。失败抛错 */
async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* 退回老办法 */ }
    const ta = h('textarea', { readonly: true, style: 'position:fixed;left:-9999px;top:0;opacity:0' });
    ta.value = text;
    document.body.append(ta);
    try {
        ta.select();
        if (!document.execCommand('copy')) throw new Error('浏览器不让复制');
    } finally { ta.remove(); }
}

/**
 * 「新增桌宠」表单（2026-12-22，用户定的）：一行说明 → 名字 → 每张标准图一行（PET_SHEET_PRESETS 数据驱动：名字 + 必选 / 可选、动作小字、
 * 「复制提示词」「上传图片」，选了图出缩略图和 ×）→ 底部「取消」、小字 +「导入文件」、「生成」。
 * 「生成」= 每个放了图的槽按它自己的标准图切（不弹切分弹框）→ 核对页（pet-images-ui.js reviewFrames：每一帧按名字列出、能单独更换）→
 *   「保存」才写存储（pet-pack-ui.js importPresetPet）、关表单、重画格子（不自动选中）；「返回」回到表单，图都还在。
 *   「待机」有图、名字不空才可点；切不出来 / 存不成都 toast 原因、什么都不写。
 * 「导入文件」= 原来「导入桌宠」按钮那条路（importPetFiles）：关掉表单再导。
 */
async function openNewPetForm() {
    const { PET_SHEET_PRESETS, PET_FRAME_LABELS } = await import('../../../pet-images.js');
    const { decodeImageFile, encodeRegion, cutPresetSheets, reviewFrames } = await import('./pet-images-ui.js');
    const { phoneWriteBlocked } = await import('../phone-store.js');
    const { PET_SHEET_PROMPTS } = await import('../../../pet-prompts.js');
    const { importPresetPet } = await import('./pet-pack-ui.js');
    const { toast } = await import('../../dom.js');
    const shell = openLayer('pet-new-dialog', '新增桌宠', 'ph-chat-dlg pet-new-dlg');
    const picked = new Map();   // 预设 id → {file, url}
    const name = h('input', { type: 'text', class: 'ph-chat-dlg-input', 'data-fk': 'pet-new-name', maxLength: 40, 'aria-label': '名字', placeholder: '名字' });
    const go = h('button', { type: 'button', class: 'btn primary', 'data-fk': 'pet-new-go' }, '生成');
    const cancel = h('button', { type: 'button', class: 'btn', 'data-fk': 'pet-new-cancel', onclick: () => shell.close(null) }, '取消');
    const check = () => { go.disabled = !(picked.has('base') && name.value.trim()); };
    name.oninput = check;
    const rows = PET_SHEET_PRESETS.map((p, i) => {
        const must = i === 0;
        const acts = [...new Set(p.cells)].map(c => PET_FRAME_LABELS[c] ?? c).join('、');
        const file = h('input', { type: 'file', accept: SHEET_ACCEPT, hidden: true, 'data-fk': `pet-new-input:${p.id}` });
        const thumb = h('span', { class: 'pet-new-thumb', 'data-fk': `pet-new-thumb:${p.id}`, hidden: true });
        const clear = h('button', { type: 'button', class: 'btn pet-new-clear', 'data-fk': `pet-new-clear:${p.id}`, title: '去掉这张图', 'aria-label': `去掉「${p.label}」的图`, hidden: true }, '×');
        const show = () => {
            const got = picked.get(p.id);
            thumb.replaceChildren(...(got ? [h('img', { src: got.url, alt: '', draggable: false })] : []));
            thumb.hidden = clear.hidden = !got;
            check();
        };
        file.addEventListener('change', async () => {
            const f = file.files?.[0];
            file.value = '';
            if (!f) return;
            if (!/\.(png|webp|jpe?g)$/i.test(f.name) && !/^image\/(png|webp|jpeg)$/.test(f.type)) { toast('只收 png / webp / jpg 图片', 'error'); return; }
            // 和导入同一个解码函数：收不收的规矩一样（大图缩小）；缩略图存一张小的，不让页面一直挂着几张原尺寸大图
            let url;
            try {
                const bmp = await decodeImageFile(f);
                try { url = encodeRegion(bmp, 0, 0, bmp.width, bmp.height).src; } finally { bmp.close?.(); }
            } catch (e) { toast(`没有放进去：${e?.message ?? e}`, 'error'); return; }
            picked.set(p.id, { file: f, url });
            show();
        });
        clear.onclick = () => { picked.delete(p.id); show(); };
        const copy = h('button', { type: 'button', class: 'btn', 'data-fk': `pet-new-copy:${p.id}` }, '复制提示词');
        copy.onclick = () => copyText(PET_SHEET_PROMPTS[p.id] ?? '').then(() => toast('已复制', 'ok'), e => toast(`没复制成：${e?.message ?? e}`, 'error'));
        const up = h('button', { type: 'button', class: 'btn', 'data-fk': `pet-new-file:${p.id}`, onclick: () => file.click() }, '上传图片');
        return h('div', { class: 'pet-new-row', 'data-fk': `pet-new-row:${p.id}` },
            h('div', { class: 'pet-new-label' },
                h('div', null, h('b', null, p.label), ' ', h('span', { class: 'dim', 'data-fk': `pet-new-need:${p.id}` }, must ? '必选' : '可选')),
                h('div', { class: 'dim pet-new-acts' }, acts)),
            h('div', { class: 'pet-new-btns' }, copy, up, thumb, clear, file));
    });
    // 「导入文件」：原来「导入桌宠」那条路（Shimeji 命名直接导、zip / json 照旧、别的图片进切分弹框）
    const more = h('input', { type: 'file', multiple: true, accept: '.json,application/json,.zip,application/zip,' + SHEET_ACCEPT, hidden: true, 'data-fk': 'pet-file' });
    more.addEventListener('change', async () => {
        const fs = [...(more.files ?? [])];
        more.value = '';
        if (!fs.length) return;
        shell.close(null);
        const got = await importPetFiles(fs);
        if (got.length) await fillPetSettings();
    });
    const imp = h('button', { type: 'button', class: 'btn', 'data-fk': 'pet-new-import', title: '不是按上面的提示词出的图，或别人的素材包（.juttu-pet.json / zip / Shimeji 图）', onclick: () => more.click() }, '导入文件');
    let cut = null;   // 上次切好的 {slots, cells}：从核对页返回、图没动过就接着用，不重切，核对页里换好的也不丢
    go.onclick = async () => {
        check();
        if (go.disabled || shell.busy()) return;
        const why = phoneWriteBlocked();   // 先说，别等核对完了才发现存不了（保存时还会再查）
        if (why) { toast(why, 'error'); return; }
        const slots = PET_SHEET_PRESETS.filter(p => picked.has(p.id)).map(p => ({ preset: p.id, file: picked.get(p.id).file }));
        if (!cut || cut.slots.length !== slots.length || cut.slots.some((s, i) => s.file !== slots[i].file || s.preset !== slots[i].preset)) {
            shell.setBusy(true);
            let r;
            try { r = await cutPresetSheets(slots); } finally { shell.setBusy(false); }
            check();
            if (r.error) { toast(`没有生成：${r.error}`, 'error'); return; }
            cut = { slots, cells: r.cells };
        }
        const petName = name.value.trim();
        const saved = await reviewFrames({ title: `核对「${petName}」`, cells: cut.cells, onSave: async cells => {
            const r = await importPresetPet(petName, cells);
            if (r.id) toast(`已导入桌宠「${r.name}」`, 'ok');
            else if (r.dup) toast(`没有导入：「${r.dup}」已经有了`, 'error');
            else if (r.error) toast(`没有导入：${r.error}`, 'error');
            return !!r.id;
        } });
        if (!saved) { if (go.isConnected) go.focus({ preventScroll: true }); return; }
        shell.close(null);
        await fillPetSettings();
    };
    shell.panel.append(
        h('div', { class: 'bk-body imp-body pet-new-body' },
            h('p', { class: 'dim pet-new-hint', 'data-fk': 'pet-new-hint' }, PET_NEW_HINT),
            h('label', { class: 'pet-sheet-row' }, h('span', null, '名字'), name),
            ...rows),
        h('div', { class: 'bk-foot pet-new-foot' }, cancel, h('span', { class: 'dim pet-import-hint', 'data-fk': 'pet-import-hint' }, PET_IMPORT_HINT), imp, more, go));
    document.body.append(shell.overlay);
    check();
    name.focus({ preventScroll: true });
    await shell.result;
}

/** 一格：预览框（canvas 现画 idle 帧；「无」是空框）+ 名字；每只（「无」除外）预览框右上角一个「⋯」菜单按钮 */
function cellOf(p, cur) {
    const id = p.id;
    const isNone = id === NONE;
    const on = isNone ? !cur : id === cur;
    const prev = h('div', { class: 'pet-prev' });
    if (p.pack?.kind === 'images') prev.append(h('img', { class: 'pet-prev-img', src: p.pack.frames.idle[0].src, alt: '', draggable: false }));   // 图片包：idle 第一张
    else if (p.pack) prev.append(previewCanvas(p.pack));
    const hit = h('div', { class: 'pet-pick', 'data-fk': `pet-pick:${id}`, role: 'button', tabindex: '0' },
        prev, h('div', { class: 'pet-tile-name' }, p.name));
    const cell = h('section', { class: 'pet-cell', 'data-pet-id': isNone ? '' : id });
    if (on) { cell.dataset.on = '1'; cell.setAttribute('aria-current', 'true'); }
    const act = async () => {
        const want = isNone ? '' : id;
        if (want === currentPetId()) return;
        await choosePet(want);
        await fillPetSettings();
        page()?.querySelector(`#pet-settings [data-fk="pet-pick:${id}"]`)?.focus({ preventScroll: true });   // 整块重画：焦点还给新的那一格
    };
    hit.addEventListener('click', () => { act().catch(e => console.warn('桌宠', e)); });
    hit.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); act().catch(err => console.warn('桌宠', err)); } });
    cell.append(hit);
    // 菜单按钮和 .pet-pick 是兄弟（不嵌在"选中这只"的按钮里，点它不会选中），CSS 把它摆到预览框内侧右上角
    if (!isNone) {
        const btn = h('button', { type: 'button', class: 'btn pet-menu-btn', 'data-fk': `pet-menu-btn:${id}`, title: '更多', 'aria-label': `${p.name}：更多`, 'aria-haspopup': 'menu' });
        btn.append(icon('chat-more'));
        btn.addEventListener('click', e => { e.stopPropagation(); openTileMenu(btn, p); });
        cell.append(btn);
    }
    return cell;
}

/** 格子右上角「⋯」的菜单：编辑 / 导出 / 删除（自带的狐狸没有删除） */
function openTileMenu(btn, p) {
    const r = btn.getBoundingClientRect();
    const items = [
        { label: '编辑', fk: 'pet-edit', onclick: () => { openEditDialog(p).catch(e => console.warn('桌宠：编辑弹框', e)); } },
        { label: '导出', fk: 'pet-export-one', onclick: () => { exportPet(p.id).catch(e => console.warn('桌宠：导出', e)); } },
    ];
    if (!p.builtin) items.push({ label: '删除', fk: 'pet-del-one', danger: true, onclick: async () => { if (await deletePets([{ id: p.id, name: p.name }])) await fillPetSettings(); } });
    popupMenu({ x: Math.round(r.left), y: Math.round(r.bottom + 2) }, items, `桌宠「${p.name}」`, { fk: 'pet-tile-menu' });
}

/**
 * 「编辑」：页内弹框（后退键 / Esc / 点外面 /「完成」关），里面是这一只的帧（导入的图片包才有）和语录。
 * 改动各自当场落盘（和原来铺在格子下面时一样），关掉时重画格子（预览可能跟着换了）。
 */
async function openEditDialog(p) {
    const shell = openLayer('pet-edit-dialog', `编辑桌宠：${p.name}`, 'ph-chat-dlg pet-edit-dlg');
    const frames = h('div', { class: 'pet-frames', 'data-fk': 'pet-frames', hidden: true });
    const talk = h('div', { class: 'pet-talk', 'data-fk': 'pet-talk' });
    // 第六步：「吃什么」也挪进来（语录下面）。数据仍是全局一份 petfood，在哪只的弹框里改都是同一份（标题旁小字说明）
    const food = h('div', { class: 'pet-talk pet-food', 'data-fk': 'pet-food' });
    const done = h('button', { type: 'button', class: 'primary', 'data-fk': 'pet-edit-done', onclick: () => shell.close(null) }, '完成');
    // 2026-12-22：「大小」50%–200%（步长 10%），每只各记各的（pet-prefs.js setPetScale，localStorage smalltalk.petScale）；拖的时候页面上的桌宠（是这只的话）当场跟着变
    const { min, max, step } = PET_SCALE_LIMITS;
    const scale = h('input', { type: 'range', min: String(min * 100), max: String(max * 100), step: String(step * 100), 'data-fk': 'pet-scale', 'aria-label': '大小', class: 'pet-scale' });
    scale.value = String(Math.round(petScaleOf(p.id) * 100));
    const scaleVal = h('span', { 'data-fk': 'pet-scale-value', class: 'pet-scale-value' }, `${scale.value}%`);
    scale.oninput = () => { scaleVal.textContent = `${scale.value}%`; setPetScale(p.id, Number(scale.value) / 100).catch(e => console.warn('桌宠大小', e)); };
    const scaleRow = h('div', { class: 'pet-sheet-row pet-scale-row' }, h('span', null, '大小'), scale, scaleVal);
    shell.panel.append(h('div', { class: 'bk-body imp-body pet-edit-body' }, nameRowOf(p, shell), scaleRow, frames, talk, food), h('div', { class: 'bk-foot' }, done));
    document.body.append(shell.overlay);
    done.focus({ preventScroll: true });
    renderPetFrames(frames, p.id).catch(e => console.warn('桌宠的帧没画出来', e));
    renderPetTalk(talk, p.id).catch(e => console.warn('桌宠语录没画出来', e));
    renderPetFood(food).catch(e => console.warn('「吃什么」没画出来', e));
    await shell.result;
    await refreshPetSettings();
}

/**
 * 「编辑桌宠」最上面的「名字」一行（2026-12-22）：单行框预填当前名字，失焦 / 回车时存（pet-pack-ui.js renamePet；空的不存、恢复原名）；
 * 存了就改弹框标题、重画格子。只读页等写不了时恢复原名并说原因。自带的狐狸没有记录：这一行是只读文字。
 */
function nameRowOf(p, shell) {
    if (p.builtin) return h('div', { class: 'pet-sheet-row pet-name-row' }, h('span', null, '名字'), h('span', { 'data-fk': 'pet-name', class: 'dim' }, p.name));
    const input = h('input', { type: 'text', class: 'ph-chat-dlg-input', 'data-fk': 'pet-name', maxLength: 40, 'aria-label': '名字' });
    input.value = p.name;
    let saving = null;
    const save = async () => {
        if (saving) return saving;
        const want = input.value;
        saving = (async () => {
            const { renamePet } = await import('./pet-pack-ui.js');
            const { toast } = await import('../../dom.js');
            try {
                const got = await renamePet(p.id, want);
                input.value = got;
                if (got !== p.name) {
                    p.name = got;
                    const t = shell.panel.querySelector('.bk-head b');
                    if (t) t.textContent = `编辑桌宠：${got}`;
                    shell.panel.setAttribute('aria-label', `编辑桌宠：${got}`);
                    await fillPetSettings();
                }
            } catch (e) {
                input.value = p.name;
                toast(`没改名：${e?.message ?? e}`, 'error');
            }
        })().finally(() => { saving = null; });
        return saving;
    };
    input.addEventListener('blur', () => { save(); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); save(); } });
    return h('label', { class: 'pet-sheet-row pet-name-row' }, h('span', null, '名字'), input);
}

/** idle 帧画到一块位图 = 格子数的 canvas 上（CSS 撑大，不糊） */
function previewCanvas(pack) {
    const c = h('canvas', { class: 'pet-prev-canvas', width: pack.w, height: pack.h, 'aria-hidden': 'true' });
    try { c.getContext('2d')?.putImageData(new ImageData(petFrameRgba(pack, 'idle'), pack.w, pack.h), 0, 0); } catch { /* 画不出来：空框 */ }
    return c;
}

/**
 * 分隔行上的那一排：「在 RP 页也显示」（选「无」时灰着；窄屏整块不显示）。
 * 2026-12-22：原来左边的「导入桌宠」按钮去掉了，入口挪进最后一格「自定义」→「新增桌宠」表单里的「导入文件」（文件框 data-fk 仍是 pet-file）。
 */
function barOf(cur) {
    const rp = h('input', { type: 'checkbox', 'data-fk': 'pet-rp', checked: petRpOn(), disabled: !cur });
    rp.onchange = () => { setPetRp(rp.checked).catch(e => console.warn('桌宠 RP 开关', e)); };
    return h('div', { class: 'pet-bar', 'data-fk': 'pet-bar' },
        h('span', { class: 'pet-rp-row', 'data-fk': 'pet-rp-row' }, h('label', { class: 'inline' }, rp, ' 在 RP 页也显示')));
}
