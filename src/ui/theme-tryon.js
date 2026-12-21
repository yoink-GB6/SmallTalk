// 「新增样式」窗口（2026-12-21；原来的"试穿悬浮框"改版，文件名没改）。契约见 src/types.js「补记：主题试穿」。
//
// 入口（src/ui/theme.js 的主题网格）：最后一格「自定义」= 空白窗口；已有主题「⋯」→「编辑」= 代码框里是这套主题的文件（和导出同一份），保存 = 覆盖这一套。
//   窗口开着（含收成药丸时）再点「自定义」/「编辑」：不开第二个，展开现有的并提示一句。
//
// 样子：全屏窗口（四边留 12px，窄屏整屏），挂在 <body> 上，z-index 23（高过手机壳 19；低于页内弹框 25、菜单 26、toast 30）。
//   标题行：「新增样式」/「编辑样式：<名字>」+ 右边一个「预览」（theme-new-preview）：收成右上角的小药丸（theme-try-pill），去各页面看效果；点药丸回到窗口。
//     药丸能拖（鼠标 / 触屏，夹在视口里；移动 < PILL_DRAG_PX 算点击），松手离某条边 ≤ PILL_DOCK_PX 就贴上去（data-dock，样子见 phone.css：纯静态，没有动画）；位置只在内存。
//   上半：和 AI 的聊天记录（theme-new-chat；用户右、AI 左，纯文本，不渲染 HTML / Markdown）+ 输入栏：「＋」（theme-new-plus）/ 输入框（theme-try-ask，多行，回车换行）/
//     「生成」（theme-try-gen，生成中变「停止」theme-try-stop）。输入栏上方一行小标签：「格式文件 ×」（theme-new-attach）、参考图缩略图（theme-new-ref，每张带 ×）。
//   「＋」菜单（import-menu.js，2026-12-21 第四次改）：「添加 / 移除样式格式文件」theme-plus-attach、「复制格式文件」theme-plus-copy（themes/theme-ai-prompt.md 进剪贴板）、
//     「添加参考图」theme-plus-ref（只给模型看一次，最多 REF_MAX 张，缩到长边 REF_LONG_SIDE；只能传文字的通道下灰着）、
//     「添加图片到主题」theme-plus-image（写进代码框 JSON 的 images，代码区上方列出现有的图 theme-new-images，× = 删掉并把样式里的引用换成 none）。
//   下半：代码（theme-try-text）+ 校验状态（theme-try-status；没内容时空着），标题行有「导入文件」（theme-new-file；单个 .json 放进代码框、zip 直接导入写进存储）
//     和「查看示例」（theme-new-examples → 公共菜单 theme-example:<id>：默认 + 随包四套；点一套 = 它的文件放进代码框并预览，同"导入文件"不落盘；
//     代码框有内容先问「用示例替换现在的代码？」。随包的几套 2026-12-21 起不在样式页网格里，要用就从这里拿、点保存装上）。
//   最下一行：左「放弃」（theme-try-discard），右「保存」（theme-try-save）；不能保存时下面一行写原因（theme-try-why）。
//   后退键：窗口展开时是一层（nav-history.js pushLayer），后退 = 点「预览」（收成药丸，内容不丢）；Esc 不做事。
//
// 预览（临时套用）：代码框一变（防抖 400ms）→ theme-pack-ui.js checkThemeText（和导入文件同一段：解析、清洗、挪 !important、查 id）→
//   通过就 theme.js tryOnTheme 临时挂上（不写存储、不写 smalltalk.theme、不写首绘缓存；刷新页面就回到原来的主题）。没通过：保留上一次成功的样子，状态行红字是导入时同一句原因。
// 「保存」= theme-pack-ui.js importThemeText（和导入文件同一条写入路径；新建的同 id 同名照旧问覆盖 / 另存 / 取消，从「编辑」进来的直接覆盖那一套）→
//   chooseTheme 切过去（= 换主题，预览随之结束、窗口关掉）。只读标签页 / 正在恢复备份时不可点，写原因（phone-store.js phoneWriteBlocked）。
// 「放弃」= theme.js endTryOn('discard')：摘掉临时样式、换回原来的主题，关窗口。窗口开着时别处换了主题（样式页点了一格、删了当前主题）= 预览结束、窗口关掉。
//
// 「生成」（只在用户点了才发一次，绝不自动发、失败不重试）：
//   走 llm.js complete（直通：system + prompt 原样交给模型，不套「角色扮演转录」的包装；外置记忆压缩用的也是它）——网页版 llm-direct.js、保险箱模式 llm-vault.js、
//   本地版服务端 /api/generate（Claude Code / Codex 通道照常），这里不碰 key、不自己拼 fetch。模型 = RP 的聊天模型 state.chatModel。
//   complete 只收一问一答，所以这次窗口里的对话拼进 prompt（theme-tryon-format.js buildTryOnRequest：之前的对话 → 当前代码框的 JSON → 这次的要求）；
//   AI 历史回复里的旧代码不重复带，只带一份当前代码，而且发之前把 images / preview 里的 base64 换成占位（elideImages），
//   回复取出 JSON 后再按占位补回（restoreImages，在校验和预览之前）；摘完还超过 ELIDED_MAX 字就不发。system：附带了格式文件 = themes/theme-ai-prompt.md 全文（新窗口默认附带，可以点掉）；没附带 = 一句短话。
//   不发的情况（聊天区里写一条系统小字）：只读 / 已停止保存 / 正在恢复备份、保险箱这次跳过了解锁、接口列表还没读回来、聊天模型没选好 / 接口没就绪 / 被删、没写要求、已经在生成。
//   回来的文字：去掉开头的思维链 → theme-tryon-format.js extractThemeJson 分成 JSON 和聊天文字：聊天文字进聊天区（JSON 那个位置放一行小字），JSON 进代码框并预览；
//   取不出 JSON：整段当聊天文字，代码框不动。停止 / 超时：代码框不动。
//   聊天记录只在内存（关窗口就没了），不进任何聊天记录、不写存储、不触发记忆 / 脚本 / 事件；不报用量（complete 本来就不报）。

import { h, toast } from './dom.js';
import { confirmBox } from './dialog.js';
import { openImportMenu } from './import-menu.js';
import { icon } from './phone/icons.js';
import { complete, generate as llmGenerate } from '../llm.js';
import { dropLeadingThinking } from '../reasoning.js';
import { vaultLocked, VAULT_LOCKED_HINT } from '../vault-state.js';
import { canSeeImages, photoErrorHint, scrubImageData } from '../phone-photo.js';
import { extractThemeJson, buildTryOnRequest, buildTryOnMessages, elideImages, restoreImages, ELIDED_MAX, TRYON_MAX_TOKENS, TRYON_TIMEOUT_MS,
    REF_MAX, REF_LONG_SIDE, THEME_IMG_LONG_SIDE, SRC_MAX_BYTES, SRC_MAX_PIXELS, imageKeyFor, addThemeImage, removeThemeImage, themeImagesOf } from '../theme-tryon-format.js';
import { makeThemeRecord, LIMITS } from '../theme-pack.js';
import { findTheme, DEFAULT_THEME } from '../themes.js';
import { CATALOG } from '../theme-catalog.js';
import { pushLayer } from './nav-history.js';                                           // 不导入任何模块
import { tryOnTheme, endTryOn, chooseTheme } from './theme.js';                       // 循环依赖：只在函数体里调用
import { checkThemeText, importThemeText, importThemeFile, buildThemeFile, buildCatalogFile, looksLikeZip, PROMPT_URL } from './theme-pack-ui.js';   // 同上
import { phoneWriteBlocked } from './phone/phone-store.js';                           // 同上
import { state } from './state.js';                                                    // 同上
import { refProblem, endpointById, endpointsLoading } from './model-picker.js';        // 同上

/** 代码框改动后多久才预览（毫秒） */
export const TRYON_DEBOUNCE_MS = 400;
/** 聊天区里 AI 那条代替代码的小字 */
export const CODE_NOTE = '（主题代码已更新到下面）';
/** 选的是只能传文字的通道（命令行类接口）时「添加参考图」灰着的原因（网页版里不出现命令行接口的名字） */
const NO_VISION_REF = '现在的聊天模型（接口）只能传文字，看不了图：到右侧面板「预设」页顶部换一个 OpenAI 兼容接口再加参考图';

let box = null;          // 开着的窗口；没开 = null
let promptCache = null;  // 格式文件全文（取到一次就复用）

/**
 * 打开「新增样式」窗口。editId：从「⋯」→「编辑」进来，代码框里放这套主题的文件，保存 = 覆盖它。
 * 已经开着（含药丸）：展开现有的，提示一句，不开第二个。返回根元素。
 * @param {{editId?: string}} [o]
 */
export function openTryOn({ editId } = {}) {
    if (box) { setMin(false); toast('先保存或放弃当前这个', 'error'); return box.root; }
    const t = editId ? findTheme(editId) : null;
    box = buildBox(t?.imported ? t : null);
    document.body.append(box.root, box.pill);
    window.addEventListener('resize', onPillResize);
    document.addEventListener('visibilitychange', onPillHidden);
    box.layer = pushLayer(() => setMin(true), { id: 'theme-new' });
    paintChat();
    paintStatus();
    if (box.editId) loadEdit(box, box.editId);
    box.ask.focus({ preventScroll: true });
    return box.root;
}

/** 「编辑」：取这套主题的文件（和导出同一份）放进代码框并预览 */
async function loadEdit(b, id) {
    b.text.readOnly = true;
    try {
        const { text } = await buildThemeFile(id);
        if (box !== b) return;
        b.text.value = JSON.stringify(JSON.parse(text), null, 2);
        applyText();
    } catch (e) {
        if (box !== b) return;
        addMsg('sys', `没取到这套主题的文件：${e?.message ?? e}`, { bad: true });
    } finally { if (box === b) { b.text.readOnly = !!b.gen; paintStatus(); } }
}

/** 关窗口（不管预览状态：调用方先 endTryOn） */
function closeBox() {
    const b = box;
    if (!b) return;
    box = null;
    clearTimeout(b.timer);
    b.gen?.ac.abort();
    b.layer?.done();
    endPillDrag(b, false);
    b.root.remove();
    b.pill.remove();
    window.removeEventListener('resize', onPillResize);
    document.removeEventListener('visibilitychange', onPillHidden);
}

function buildBox(editTheme) {
    const mk = (fk, text, cls = 'btn', attrs = {}) => h('button', { type: 'button', class: cls, 'data-fk': fk, ...attrs }, text);
    const title = h('span', { class: 'st-try-title' }, editTheme ? `编辑样式：${editTheme.name}` : '新增样式');
    const previewBtn = mk('theme-new-preview', '预览', 'btn', { title: '收成一个小按钮，去各个页面看现在的效果；点它回来' });
    const head = h('div', { class: 'st-try-head' }, title, previewBtn);
    const chat = h('div', { class: 'st-new-chat', 'data-fk': 'theme-new-chat', role: 'log', 'aria-live': 'polite' });
    // 输入栏上方的小标签：「格式文件 ×」（附带着时）+ 参考图缩略图（每张带 ×）
    const attachBtn = mk('theme-new-attach', '格式文件 ×', 'btn st-new-chip', { title: '附带着 Juttu 主题的格式说明；点了取消附带' });
    const chips = h('div', { class: 'st-new-chips', 'data-fk': 'theme-new-chips' });
    const plusBtn = mk('theme-new-plus', '', 'btn st-new-plus', { title: '格式文件、参考图、往主题里加图片', 'aria-label': '更多', 'aria-haspopup': 'menu' });
    plusBtn.append(icon('chat-plus'));
    const refInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, hidden: true, 'data-fk': 'theme-new-ref-input' });
    const imgInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml', multiple: true, hidden: true, 'data-fk': 'theme-new-image-input' });
    const imagesRow = h('div', { class: 'st-new-images', 'data-fk': 'theme-new-images', hidden: true });
    const ask = h('textarea', { class: 'st-try-ask', 'data-fk': 'theme-try-ask', placeholder: '想要什么风格 / 想怎么改', spellcheck: 'false' });
    const genBtn = mk('theme-try-gen', '生成', 'btn primary');
    const fileInput = h('input', { type: 'file', accept: '.json,application/json,.zip,application/zip', hidden: true, 'data-fk': 'theme-new-file-input' });
    const fileBtn = mk('theme-new-file', '导入文件', 'btn', { title: '选一个 .juttu-theme.json 放进代码框（点保存才存）；选几套打成的 zip 会直接导入' });
    const exBtn = mk('theme-new-examples', '查看示例', 'btn', { title: '把默认或随包的几套主题的文件放进代码框，照着改', 'aria-haspopup': 'menu' });
    const text = h('textarea', { class: 'st-try-text', 'data-fk': 'theme-try-text', spellcheck: 'false', placeholder: '{ "format": "smalltalk-theme", … }' });
    const status = h('div', { class: 'st-try-status', 'data-fk': 'theme-try-status', role: 'status' });
    const discardBtn = mk('theme-try-discard', '放弃');
    const saveBtn = mk('theme-try-save', '保存', 'btn primary');
    const why = h('div', { class: 'st-try-why', 'data-fk': 'theme-try-why', hidden: true });
    const root = h('div', { class: 'pop st-try', 'data-fk': 'theme-try', role: 'dialog', 'aria-label': editTheme ? '编辑样式' : '新增样式' },
        head,
        h('div', { class: 'st-new-top' }, chat, chips, h('div', { class: 'st-new-askrow' }, plusBtn, ask, genBtn, refInput, imgInput)),
        h('div', { class: 'st-new-code' }, h('div', { class: 'st-new-codehead' }, h('b', null, '代码'), fileBtn, exBtn, fileInput), imagesRow, text, status),
        h('div', { class: 'st-try-foot' }, discardBtn, why, saveBtn));
    const pill = mk('theme-try-pill', editTheme ? '编辑样式中' : '新增样式中', 'btn st-try-pill', { hidden: true, title: '回到「新增样式」窗口' });
    const b = { root, pill, chatEl: chat, ask, genBtn, attachBtn, chipsEl: chips, imagesRow, text, status, saveBtn, why, fileInput,
        editId: editTheme?.id ?? null, chat: [], attach: true, refs: [], timer: 0, applied: null, check: null, gen: null, min: false, layer: null, pending: null };

    text.addEventListener('input', () => { clearTimeout(b.timer); b.timer = setTimeout(() => applyText(), TRYON_DEBOUNCE_MS); });
    saveBtn.addEventListener('click', save);
    discardBtn.addEventListener('click', discard);
    genBtn.addEventListener('click', () => (b.gen ? b.gen.ac.abort() : generate()));
    previewBtn.addEventListener('click', () => setMin(true));
    // 药丸：点 = 回到窗口；按住拖动超过 PILL_DRAG_PX 算拖动（松手不算点）。拖动收尾见 endPillDrag
    pill.addEventListener('click', () => { if (b.pillNoClick) { b.pillNoClick = false; return; } setMin(false); });
    pill.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (b.pillDrag) endPillDrag(b);   // 上一次的抬起丢了：先收尾
        const r = pill.getBoundingClientRect();
        b.pillDrag = { pid: e.pointerId, sx: e.clientX, sy: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, moved: false };
        b.pillNoClick = false;
        try { pill.setPointerCapture(e.pointerId); } catch { /* 指针已经抬起 */ }
    });
    pill.addEventListener('pointermove', e => {
        const d = b.pillDrag;
        if (!d || e.pointerId !== d.pid) return;
        if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < PILL_DRAG_PX) return;
        if (!d.moved) { d.moved = true; pill.classList.add('st-pill-dragging'); delete pill.dataset.dock; }
        placePill(b, e.clientX - d.dx, e.clientY - d.dy, null);
    });
    pill.addEventListener('pointerup', e => { if (b.pillDrag && e.pointerId === b.pillDrag.pid) endPillDrag(b, true); });
    for (const t of ['pointercancel', 'lostpointercapture']) pill.addEventListener(t, e => { if (b.pillDrag && e.pointerId === b.pillDrag.pid) endPillDrag(b, false); });
    attachBtn.addEventListener('click', () => { b.attach = false; paintAttach(); });
    // 「＋」菜单：选文件的两项要在点击里同步调 input.click()（浏览器只在用户手势里放行），import-menu.js 的 onSelect 正好是同步调的
    plusBtn.addEventListener('click', () => {
        const visionNo = !canSeeImages(state.chatModel?.endpoint);
        openImportMenu(plusBtn, [
            { label: b.attach ? '移除样式格式文件' : '添加样式格式文件', fk: 'theme-plus-attach', onSelect: () => { b.attach = !b.attach; paintAttach(); } },
            { label: '复制格式文件', fk: 'theme-plus-copy', onSelect: () => copyFormat() },
            { label: '添加参考图', fk: 'theme-plus-ref', disabled: visionNo, title: visionNo ? NO_VISION_REF : '选几张图给 AI 看（只看这一次，不进主题文件）', onSelect: () => refInput.click() },
            { label: '添加图片到主题', fk: 'theme-plus-image', title: '把图片放进这个主题文件的 images 里，样式里写 url(\'img:名字\') 引用', onSelect: () => imgInput.click() },
        ]);
        const refItem = document.querySelector('[data-fk="import-menu"] [data-fk="theme-plus-ref"]');
        if (refItem && visionNo) refItem.setAttribute('aria-disabled', 'true');
    });
    refInput.addEventListener('change', () => { const fs = [...(refInput.files ?? [])]; refInput.value = ''; if (fs.length) addRefs(fs); });
    imgInput.addEventListener('change', () => { const fs = [...(imgInput.files ?? [])]; imgInput.value = ''; if (fs.length) addThemeImages(fs); });
    fileBtn.addEventListener('click', () => fileInput.click());
    exBtn.addEventListener('click', () => openImportMenu(exBtn, EXAMPLES().map(x => ({ label: x.name, fk: `theme-example:${x.id}`, onSelect: () => loadExample(x) }))));
    fileInput.addEventListener('change', () => {
        const f = fileInput.files?.[0];
        fileInput.value = '';   // 下次选同一个文件也会触发 change
        if (f) importFile(f);
    });
    paintAttach(b);
    return b;
}

/** 输入栏上方的小标签：附带着格式文件 =「格式文件 ×」；参考图 = 缩略图 + ×（theme-new-ref）。都没有 = 这一行藏起来 */
function paintAttach(b = box) {
    if (!b) return;
    b.attachBtn.setAttribute('aria-pressed', String(b.attach));
    const refs = b.refs.map((r, i) => {
        const img = h('img', { src: r.dataUrl, alt: '' });
        img.draggable = false;
        const del = h('button', { type: 'button', class: 'btn st-new-x', 'data-fk': `theme-ref-del:${i}`, 'aria-label': '去掉这张参考图', title: '去掉这张参考图' }, '×');
        del.addEventListener('click', () => { b.refs.splice(i, 1); paintAttach(b); });
        return h('span', { class: 'st-new-ref', 'data-fk': 'theme-new-ref', title: r.name }, img, del);
    });
    b.chipsEl.replaceChildren(...(b.attach ? [b.attachBtn] : []), ...refs);
    b.chipsEl.hidden = !b.attach && !refs.length;
}

/** 「复制格式文件」：themes/theme-ai-prompt.md 全文进剪贴板（clipboard 不行就退回临时文本框 + execCommand） */
async function copyFormat() {
    try {
        const text = await loadPrompt();
        try { await navigator.clipboard.writeText(text); }
        catch {
            const ta = h('textarea', { class: 'st-sync', 'aria-hidden': 'true' });
            ta.value = text;
            document.body.append(ta);
            ta.select();
            const ok = document.execCommand?.('copy');
            ta.remove();
            if (!ok) throw new Error('浏览器不让复制');
        }
        toast('已复制', 'ok');
    } catch (e) {
        toast(`没复制成功：${e?.message ?? e}`, 'error');
    }
}

/**
 * 图片文件 → 缩到长边 ≤ longSide 的 data URL（位图编码成 webp，浏览器不会编 webp 时它自己退成 png）。
 * gif / svg（keepAsIs）不转码，原样读成 data URL。原图超过 SRC_MAX_BYTES / SRC_MAX_PIXELS 不收。失败抛给人看的 Error。
 */
async function fileToDataUrl(f, longSide, { keepAsIs = false, quality = 0.85 } = {}) {
    if (f.size > SRC_MAX_BYTES) throw new Error(`「${f.name}」太大了（最多 ${SRC_MAX_BYTES / 1024 / 1024} MB）`);
    if (keepAsIs) return await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(new Error(`读不出「${f.name}」`)); r.readAsDataURL(f); });
    let bmp;
    try { bmp = await createImageBitmap(f); } catch { throw new Error(`「${f.name}」不是能用的图片`); }
    try {
        if (bmp.width * bmp.height > SRC_MAX_PIXELS) throw new Error(`「${f.name}」像素太多了（最多 ${SRC_MAX_PIXELS / 1e6} 百万像素）`);
        const k = Math.min(1, longSide / Math.max(bmp.width, bmp.height));
        const w = Math.max(1, Math.round(bmp.width * k)), hh = Math.max(1, Math.round(bmp.height * k));
        const c = document.createElement('canvas');
        c.width = w; c.height = hh;
        c.getContext('2d').drawImage(bmp, 0, 0, w, hh);
        return c.toDataURL('image/webp', quality);
    } finally { bmp.close?.(); }
}

/** 「添加参考图」：最多 REF_MAX 张，每张缩到长边 ≤ REF_LONG_SIDE；只在内存 */
async function addRefs(files, { quiet = false } = {}) {
    const b = box;
    if (!b) return 0;
    if (!canSeeImages(state.chatModel?.endpoint)) { if (!quiet) toast(NO_VISION_REF, 'error'); return 0; }
    let added = 0;
    for (const f of files) {
        if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { if (!quiet) toast(`「${f.name}」不是 png / jpeg / webp`, 'error'); continue; }
        if (b.refs.length >= REF_MAX) { if (!quiet) toast(`参考图最多 ${REF_MAX} 张`, 'error'); break; }
        try {
            const dataUrl = await fileToDataUrl(f, REF_LONG_SIDE);
            if (box !== b || b.refs.length >= REF_MAX) break;
            b.refs.push({ dataUrl, name: f.name });
            added++;
        } catch (e) { if (!quiet) toast(String(e?.message ?? e), 'error'); }
    }
    paintAttach(b);
    return added;
}

/**
 * 「添加图片到主题」：每张缩好编码（位图 ≤ THEME_IMG_LONG_SIDE 的 webp；gif / svg 原样）、起键名（imageKeyFor），写进代码框 JSON 的 images（addThemeImage）。
 * 代码框空着 = 先放默认的起手文件；代码框不是合法 JSON = 不加，toast。加好后聊天区说一句怎么引用，并把这张图当参考图挂到输入栏（挂不上就算了）。
 */
async function addThemeImages(files) {
    const b = box;
    if (!b || b.gen) return;
    let text = b.text.value;
    if (!text.trim()) {
        try { text = JSON.stringify(JSON.parse((await buildThemeFile(DEFAULT_THEME)).text), null, 2); } catch (e) { toast(`没加图片：${e?.message ?? e}`, 'error'); return; }
    }
    try { JSON.parse(text); } catch { toast('代码框里不是合法的 JSON，先把代码修好再加图片', 'error'); return; }
    const added = [];
    for (const f of files) {
        if (!/^image\/(png|jpeg|webp|gif|svg\+xml)$/.test(f.type)) { toast(`「${f.name}」不是 png / jpeg / webp / gif / svg`, 'error'); continue; }
        let dataUrl;
        try { dataUrl = await fileToDataUrl(f, THEME_IMG_LONG_SIDE, { keepAsIs: /gif|svg/.test(f.type), quality: 0.9 }); } catch (e) { toast(String(e?.message ?? e), 'error'); continue; }
        if (box !== b) return;
        const key = imageKeyFor(f.name, themeImagesOf(text).map(([k]) => k));
        const r = addThemeImage(text, key, dataUrl);
        if (!r.ok) { toast(`没加「${f.name}」：${r.error}`, 'error'); continue; }
        text = r.text;
        added.push({ key, file: f });
    }
    if (!added.length || box !== b) return;
    b.text.value = text;
    applyText();
    for (const a of added) addMsg('sys', `已加入图片 ${a.key}（样式里写 url('img:${a.key}') 引用），可以让 AI 把它用在某处`);
    // 也当一次参考图（模型既知道键名也看得到图长什么样）；受 3 张上限和通道限制，挂不上就算了
    const bitmaps = added.map(a => a.file).filter(f => /^image\/(png|jpeg|webp)$/.test(f.type));
    if (bitmaps.length) await addRefs(bitmaps, { quiet: true });
}

/** 代码区的图片列表（theme-new-images）：代码框 JSON 的 images 里每张一个缩略图 + 键名 + ×（removeThemeImage） */
function paintImages(b = box) {
    if (!b) return;
    const list = themeImagesOf(b.text.value);
    b.imagesRow.hidden = !list.length;
    b.imagesRow.replaceChildren(...list.map(([k, v]) => {
        const img = h('img', { src: /^data:image\//.test(v) ? v : '', alt: '' });
        img.draggable = false;
        const del = h('button', { type: 'button', class: 'btn st-new-x', 'data-fk': `theme-image-del:${k}`, 'aria-label': `从主题里删掉图片 ${k}`, title: '从主题里删掉这张图（样式里引用它的地方换成 none）' }, '×');
        del.addEventListener('click', () => {
            if (b.gen) return;
            const r = removeThemeImage(b.text.value, k);
            if (!r.ok) { toast(r.error, 'error'); return; }
            b.text.value = r.text;
            applyText();
        });
        return h('span', { class: 'st-new-img', 'data-fk': 'theme-new-image', 'data-key': k }, img, h('code', null, k), del);
    }));
}

// ── 药丸的位置（只在内存：这次窗口存活期间，收起 / 展开之间保持）──
// pillPos = {x, y, dock}：左上角坐标 + 贴着哪条边（'left'|'right'|'top'|'bottom'|null）。第一次收起 = 右上角、贴右边。
/** 按住后移动超过这么多像素才算拖动（以内算点击） */
export const PILL_DRAG_PX = 6;
/** 松手时离视口某条边不超过这么多像素就贴上去（紧贴，间距 0） */
export const PILL_DOCK_PX = 24;
/** 第一次收起时离视口顶的距离（顶栏下面） */
const PILL_TOP0 = 56;
const vp = () => ({ w: document.documentElement.clientWidth || innerWidth, h: document.documentElement.clientHeight || innerHeight });

/** 把药丸放到 (x, y)（夹在视口里）；dock 给了就贴那条边（那一维改成 0 / 最大值），写 data-dock；null = 不贴 */
function placePill(b, x, y, dock) {
    const { w, h: vh } = vp();
    // 先换好 data-dock 再量尺寸：贴边那一侧没有边框，宽 / 高会差一条边框线
    if (dock) b.pill.dataset.dock = dock; else delete b.pill.dataset.dock;
    const pw = b.pill.offsetWidth, ph = b.pill.offsetHeight;
    let nx = Math.max(0, Math.min(x, w - pw)), ny = Math.max(0, Math.min(y, vh - ph));
    if (dock === 'left') nx = 0; else if (dock === 'right') nx = Math.max(0, w - pw);
    else if (dock === 'top') ny = 0; else if (dock === 'bottom') ny = Math.max(0, vh - ph);
    b.pillPos = { x: Math.round(nx), y: Math.round(ny), dock: dock ?? null };
    b.pill.style.left = b.pillPos.x + 'px';
    b.pill.style.top = b.pillPos.y + 'px';
}

/** 松手时判定贴哪条边：离哪条边 ≤ PILL_DOCK_PX；同时靠近两条取更近的；都不靠 = null */
function dockOf(b) {
    const r = b.pill.getBoundingClientRect(), { w, h: vh } = vp();
    const ds = [['left', r.left], ['right', w - r.right], ['top', r.top], ['bottom', vh - r.bottom]].filter(([, d]) => d <= PILL_DOCK_PX).sort((a, c) => a[1] - c[1]);
    return ds[0]?.[0] ?? null;
}

/** 拖动收尾（松手 / 被打断 / 失去捕获 / 页面藏起来都走这里；没在拖 = 什么都不做）。drop：正常松手 → 拖过的话判定贴边、并吞掉接下来那次 click */
function endPillDrag(b, drop = false) {
    const d = b?.pillDrag;
    if (!d) return;
    b.pillDrag = null;
    b.pill.classList.remove('st-pill-dragging');
    try { if (b.pill.hasPointerCapture?.(d.pid)) b.pill.releasePointerCapture(d.pid); } catch { /* 已经释放了 */ }
    if (!d.moved) return;
    // 拖过了：松手那一下的 click 不算"回到窗口"（click 紧跟着 pointerup 在同一轮里派发；下一轮就清掉，浏览器没派 click 也不会吞掉之后真的点击）
    if (drop) { b.pillNoClick = true; setTimeout(() => { b.pillNoClick = false; }, 0); }
    placePill(b, b.pillPos?.x ?? 0, b.pillPos?.y ?? 0, dockOf(b));
}

/** 摆药丸：有记下的位置就用它（贴边的保持贴着那条边，沿边方向夹回视口），没有 = 右上角贴右边 */
function layoutPill(b = box) {
    if (!b || b.pill.hidden) return;
    const p = b.pillPos;
    if (p) placePill(b, p.x, p.y, p.dock);
    else placePill(b, Infinity, PILL_TOP0, 'right');
}
function onPillResize() { if (box) layoutPill(box); }
function onPillHidden() { if (box) endPillDrag(box, false); }

/** 收成药丸（预览）/ 展开。展开时是后退键的一层；收起时不是 */
function setMin(on) {
    const b = box;
    if (!b || b.min === on) return;
    b.min = on;
    b.root.hidden = on;
    b.pill.hidden = !on;
    if (on) layoutPill(b); else endPillDrag(b, false);
    if (on) { b.layer?.done(); b.layer = null; }
    else b.layer = pushLayer(() => setMin(true), { id: 'theme-new' });
    (on ? b.pill : b.ask).focus({ preventScroll: true });
}

/** 聊天区里加一条。role：user / ai / sys；ai 可带 note（代码那个位置的小字）；sys 可标 bad（红字） */
function addMsg(role, text, { note = '', bad = false } = {}) {
    const b = box;
    if (!b) return;
    b.chat.push({ role, text, note, bad });
    paintChat();
}

/** 重画聊天区（纯文本：textContent），贴底 */
function paintChat() {
    const b = box;
    if (!b) return;
    const rows = b.chat.map(m => {
        const el = h('div', { class: `st-new-msg${m.bad ? ' st-try-bad' : ''}`, 'data-role': m.role });
        el.textContent = m.text;
        if (m.note) el.append(h('span', { class: 'st-new-note' }, m.note));
        return el;
    });
    if (b.gen) rows.push(h('div', { class: 'st-new-msg', 'data-role': 'sys', 'data-fk': 'theme-new-pending' }, b.gen.got ? `生成中…（已收到 ${b.gen.got} 字）` : '生成中…'));
    b.chatEl.replaceChildren(...rows);
    b.chatEl.scrollTop = b.chatEl.scrollHeight;
}

/** 代码区的状态行 + 「保存」能不能点 + 「生成」按钮 */
function paintStatus() {
    const b = box;
    if (!b) return;
    let text, bad = false;
    if (!b.text.value.trim()) text = b.applied ? `正在预览「${b.applied}」（代码框是空的）` : '';   // 没内容时空着（用户定的：不要引导句）
    else if (b.check && !b.check.ok) { text = b.check.error; bad = true; }
    else if (b.check?.ok) text = `正在预览「${b.check.p.theme.name}」${b.check.extra ? `（${b.check.extra}）` : ''}`;
    else text = '…';
    b.status.textContent = text;
    b.status.classList.toggle('st-try-bad', bad);
    const blocked = phoneWriteBlocked();
    b.saveBtn.disabled = !!blocked || !b.check?.ok || !!b.gen || b.text.value !== b.check.text;
    b.why.hidden = !blocked;
    b.why.textContent = blocked ? `不能保存：${blocked}` : '';
    b.genBtn.textContent = b.gen ? '停止' : '生成';
    b.genBtn.dataset.fk = b.gen ? 'theme-try-stop' : 'theme-try-gen';
    b.text.readOnly = !!b.gen;
}

/** 代码框里此刻的字 → 校验 → 通过就预览。返回校验结果 */
function applyText() {
    const b = box;
    if (!b) return null;
    clearTimeout(b.timer);
    const text = b.text.value;
    paintImages(b);
    if (!text.trim()) { b.check = null; paintStatus(); return null; }
    const c = checkThemeText(text);
    c.text = text;
    if (c.ok) {
        const bits = [];
        if (c.p.removed.urls) bits.push(`去掉了 ${c.p.removed.urls} 处外部图片`);
        if (c.p.removed.imports) bits.push('去掉了 @import');
        if (c.p.note) bits.push(c.p.note);
        // 代码框里有、但样式 / 装饰图没引用的图：窗口里一直留着（代码框、发给模型的摘图版都在），保存时按清洗的规矩不带（theme-pack.js cleanThemeData）——先说一声
        const unused = themeImagesOf(text).filter(([k]) => !Object.hasOwn(c.p.theme.images, k)).length;
        if (unused) bits.push(`有 ${unused} 张图没被样式用到，保存时不会带上`);
        c.extra = bits.join('，');
        try {
            tryOnTheme(id => makeThemeRecord(c.p, id), why => { if (why === 'switched') closeBox(); });
            b.applied = c.p.theme.name;
        } catch (e) {
            console.error('预览失败', e);
            b.check = { ok: false, error: `套不上：${e?.message ?? e}`, text };
            paintStatus();
            return b.check;
        }
    }
    b.check = c;
    paintStatus();
    return c;
}

/** 「查看示例」的五套：默认（导出给的那份空起手文件）+ 随包的四套（theme-catalog.js 的顺序） */
const EXAMPLES = () => [{ id: DEFAULT_THEME, name: '默认' }, ...CATALOG.map(c => ({ id: c.id, name: c.name }))];

/**
 * 「查看示例」点了一套：取它的主题文件（随包的 = buildCatalogFile strict，和老用户迁移 / 以前「添加」装进存储的是同一份；默认 = 导出的起手文件），
 * 放进代码框并预览（同"导入文件选了单个 json"，不落盘，点保存才存）。代码框里已经有内容先问一句；聊天记录不清。
 */
async function loadExample(x) {
    const b = box;
    if (!b || b.gen) return;
    if (b.text.value.trim() && !await confirmBox('用示例替换现在的代码？', { title: '查看示例', ok: '替换' })) return;
    let text;
    try {
        text = x.id === DEFAULT_THEME ? (await buildThemeFile(DEFAULT_THEME)).text : (await buildCatalogFile(x.id, { strict: true })).text;
    } catch (e) {
        if (box === b) addMsg('sys', `没取到示例「${x.name}」：${e?.message ?? e}`, { bad: true });
        return;
    }
    if (box !== b || b.gen) return;
    b.text.value = JSON.stringify(JSON.parse(text), null, 2);
    applyText();
}

/** 「导入文件」：单个 json 放进代码框（不写存储）；zip 走原来的批量导入（直接写进存储，toast 结果） */
async function importFile(f) {
    const b = box;
    if (!b) return;
    if (await looksLikeZip(f)) { await importThemeFile(f); return; }
    if (f.size > LIMITS.fileBytes) { addMsg('sys', `没有导入：文件太大了（主题文件最多 ${LIMITS.fileBytes / 1024 / 1024} MB）`, { bad: true }); return; }
    let text;
    try { text = await f.text(); } catch { addMsg('sys', '没有导入：读不出这个文件', { bad: true }); return; }
    if (box !== b || b.gen) return;
    b.text.value = text;
    applyText();
}

async function save() {
    const b = box;
    if (!b || b.saveBtn.disabled) return;
    const c = applyText();   // 以此刻的字为准（防抖还没到也算）
    if (!c?.ok) return;
    b.saveBtn.disabled = true;
    const r = await importThemeText(c.text, { overwriteId: b.editId ?? undefined });
    if (box !== b) return;
    if (r.error) { addMsg('sys', `没有保存：${r.error}`, { bad: true }); paintStatus(); return; }
    if (!r.id) { paintStatus(); return; }   // 问覆盖还是另存时点了取消
    await chooseTheme(r.id);   // = 换主题：预览结束，窗口由 endTryOn 的回调关掉
    if (box === b) { endTryOn('switched'); closeBox(); }   // 万一没切成（被别的切换顶掉）也收干净
    toast(`已保存主题「${r.name}」${r.bits.length ? `（${r.bits.join('，')}）` : ''}`, 'ok');
}

function discard() {
    endTryOn('discard');   // 没在预览（一次都没套上过）= 什么都不做
    closeBox();
}

/** 现在能不能发「生成」：能 = null，否则给人看的原因 */
function genBlocked() {
    const blocked = phoneWriteBlocked();
    if (blocked) return blocked;
    if (vaultLocked()) return VAULT_LOCKED_HINT;
    if (endpointsLoading()) return '接口列表还在读，稍等一下再点';
    const p = refProblem(state.chatModel);
    if (p) return `聊天模型${p}：到右侧面板「预设」页顶部选好聊天模型再来`;
    return null;
}

async function loadPrompt() {
    if (promptCache !== null) return promptCache;
    const r = await fetch(PROMPT_URL);
    if (!r.ok) throw new Error(`没取到格式文件（${r.status}）`);
    promptCache = await r.text();
    return promptCache;
}

async function generate() {
    const b = box;
    if (!b || b.gen) return;
    const ask = b.ask.value.trim();
    const no = !ask ? '先在输入框里写一句想要什么风格 / 想怎么改' : genBlocked();
    if (no) { addMsg('sys', no, { bad: true }); return; }
    // 带着参考图但现在的通道只能传文字（命令行类接口）：不发
    if (b.refs.length && !canSeeImages(state.chatModel?.endpoint)) { addMsg('sys', `${NO_VISION_REF}（或者把参考图去掉再生成）`, { bad: true }); return; }
    const history = b.chat.slice();   // 这次之前的对话（不含这一句）
    // 当前代码：摘掉 images / preview 里的 base64 再发（theme-tryon-format.js elideImages）；摘完还太长就不发
    const { text: current, kept } = elideImages(b.text.value);
    if (current.length > ELIDED_MAX) { addMsg('sys', `主题文件太大，发不出去（去掉图片后还有 ${current.length} 字，上限 ${ELIDED_MAX}）`, { bad: true }); return; }
    const attach = b.attach;
    // 参考图只给这一次：发出去就从输入栏清掉（因为图片被拒时放回去）
    const refs = b.refs;
    b.refs = [];
    paintAttach(b);
    b.ask.value = '';
    const ac = new AbortController();
    const gen = b.gen = { ac, got: 0, timedOut: false };
    const timer = setTimeout(() => { gen.timedOut = true; ac.abort(); }, TRYON_TIMEOUT_MS);
    addMsg('user', ask, { note: refs.length ? `（附了 ${refs.length} 张参考图）` : '' });
    paintStatus();
    let raw;
    try {
        const promptText = attach ? await loadPrompt() : '';
        const ref = state.chatModel;
        const ep = endpointById(ref.endpoint);
        const { system, prompt } = buildTryOnRequest({ promptText, attach, history, current, ask, inlineSystem: ep?.type === 'claude-code' });
        if (ac.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const opts = {
            signal: ac.signal,
            endpoint: ref.endpoint,
            model: ref.model || undefined,   // claude-code 下 '' = 默认模型，不传
            params: { max_tokens: TRYON_MAX_TOKENS },
            onDelta: soFar => { if (box === b && b.gen === gen) { gen.got = soFar.length; paintChat(); } },
        };
        // 没有参考图：照旧走直通的 complete(system, prompt)（和以前一字不差）。
        // 有参考图：走 generate(messages)——和手机「看头像」phone-gen.js describeMyAvatar 同一条路（OpenAI 兼容接口原样发内容块；保险箱 / 本地版服务端 key 照常），
        //   system 和 prompt 的文字和 complete 那条一样，只是 user 变成「文字块 + 图片块」；usageLog: false = 不把这次的用量记成 RP 的「上次请求」
        raw = refs.length
            ? await llmGenerate(buildTryOnMessages({ system, prompt, images: refs.map(r => r.dataUrl) }), { ...opts, usageLog: false })
            : await complete(system, prompt, opts);
    } catch (e) {
        clearTimeout(timer);
        if (box !== b) return;
        b.gen = null;
        const aborted = ac.signal.aborted;
        const msg = scrubImageData(e?.message ?? String(e));
        // 带图的请求被上游拒了（看起来像不认图 / 图太大：phone-photo.js photoErrorHint 的判断）：不自动去图重发，参考图放回输入栏让用户自己决定
        const imageRejected = !aborted && refs.length && photoErrorHint(msg) !== msg;
        if (imageRejected) { b.refs = [...refs, ...b.refs].slice(0, REF_MAX); paintAttach(b); }
        addMsg('sys', gen.timedOut ? `生成超时了（${TRYON_TIMEOUT_MS / 60000} 分钟还没写完），代码没动`
            : aborted ? '已停止，代码没动'
            : imageRejected ? `这个模型看不了图片（或图太大），去掉参考图再试（${msg}）`
            : `生成失败：${msg}`, { bad: !aborted || gen.timedOut });
        paintStatus();
        return;
    }
    clearTimeout(timer);
    if (box !== b) return;
    b.gen = null;
    if (ac.signal.aborted) { addMsg('sys', '已停止，代码没动'); paintStatus(); return; }
    const { text: body } = dropLeadingThinking(String(raw ?? ''));
    const ex = extractThemeJson(body);
    if (!ex.ok) {
        // 取不出 JSON：整段当聊天文字，代码框不动
        addMsg('ai', ex.chat || String(raw ?? ''));
        if (!ex.chat) addMsg('sys', ex.error, { bad: true });
        paintStatus();
        return;
    }
    const json = restoreImages(ex.json, kept);   // 占位换回原来的图（校验和预览之前）
    const c = checkThemeText(json);
    addMsg('ai', ex.chat, { note: c.ok ? CODE_NOTE : `${CODE_NOTE}，但没通过校验，原因在代码下面` });
    b.text.value = json;
    applyText();
}

/** 测试用：窗口此刻的状态 */
export const tryOnBoxState = () => (box ? { open: true, min: box.min, editId: box.editId, attach: box.attach, refs: box.refs.length, generating: !!box.gen, chat: box.chat.map(m => ({ role: m.role, text: m.text, note: m.note })) } : { open: false });
