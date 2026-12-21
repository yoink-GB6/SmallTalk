// 「新增样式」窗口（2026-12-21；原来的"试穿悬浮框"改版，文件名没改）。契约见 src/types.js「补记：主题试穿」。
//
// 入口（src/ui/theme.js 的主题网格）：最后一格「自定义」= 空白窗口；已有主题「⋯」→「编辑」= 代码框里是这套主题的文件（和导出同一份），保存 = 覆盖这一套。
//   窗口开着（含收成药丸时）再点「自定义」/「编辑」：不开第二个，展开现有的并提示一句。
//
// 样子：全屏窗口（四边留 12px，窄屏整屏），挂在 <body> 上，z-index 23（高过手机壳 19；低于页内弹框 25、菜单 26、toast 30）。
//   标题行：「新增样式」/「编辑样式：<名字>」+ 右边一个「预览」（theme-new-preview）：收成右上角的小药丸（theme-try-pill），去各页面看效果；点药丸回到窗口。
//   上半：和 AI 的聊天记录（theme-new-chat；用户右、AI 左，纯文本，不渲染 HTML / Markdown）+ 输入栏：「添加格式文件」（theme-new-attach）/ 输入框（theme-try-ask，多行，回车换行）/
//     「生成」（theme-try-gen，生成中变「停止」theme-try-stop）。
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
import { complete } from '../llm.js';
import { dropLeadingThinking } from '../reasoning.js';
import { vaultLocked, VAULT_LOCKED_HINT } from '../vault-state.js';
import { extractThemeJson, buildTryOnRequest, elideImages, restoreImages, ELIDED_MAX, TRYON_MAX_TOKENS, TRYON_TIMEOUT_MS } from '../theme-tryon-format.js';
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
    b.root.remove();
    b.pill.remove();
}

function buildBox(editTheme) {
    const mk = (fk, text, cls = 'btn', attrs = {}) => h('button', { type: 'button', class: cls, 'data-fk': fk, ...attrs }, text);
    const title = h('span', { class: 'st-try-title' }, editTheme ? `编辑样式：${editTheme.name}` : '新增样式');
    const previewBtn = mk('theme-new-preview', '预览', 'btn', { title: '收成一个小按钮，去各个页面看现在的效果；点它回来' });
    const head = h('div', { class: 'st-try-head' }, title, previewBtn);
    const chat = h('div', { class: 'st-new-chat', 'data-fk': 'theme-new-chat', role: 'log', 'aria-live': 'polite' });
    const attachBtn = mk('theme-new-attach', '', 'btn', { title: '把 Juttu 主题的格式说明附带给 AI（不附带时 AI 不知道主题文件该怎么写）' });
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
        h('div', { class: 'st-new-top' }, chat, h('div', { class: 'st-new-askrow' }, attachBtn, ask, genBtn)),
        h('div', { class: 'st-new-code' }, h('div', { class: 'st-new-codehead' }, h('b', null, '代码'), fileBtn, exBtn, fileInput), text, status),
        h('div', { class: 'st-try-foot' }, discardBtn, why, saveBtn));
    const pill = mk('theme-try-pill', editTheme ? '编辑样式中' : '新增样式中', 'btn st-try-pill', { hidden: true, title: '回到「新增样式」窗口' });
    const b = { root, pill, chatEl: chat, ask, genBtn, attachBtn, text, status, saveBtn, why, fileInput,
        editId: editTheme?.id ?? null, chat: [], attach: true, timer: 0, applied: null, check: null, gen: null, min: false, layer: null, pending: null };

    text.addEventListener('input', () => { clearTimeout(b.timer); b.timer = setTimeout(() => applyText(), TRYON_DEBOUNCE_MS); });
    saveBtn.addEventListener('click', save);
    discardBtn.addEventListener('click', discard);
    genBtn.addEventListener('click', () => (b.gen ? b.gen.ac.abort() : generate()));
    previewBtn.addEventListener('click', () => setMin(true));
    pill.addEventListener('click', () => setMin(false));
    attachBtn.addEventListener('click', () => { b.attach = !b.attach; paintAttach(); });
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

/** 「添加格式文件」按钮：附带着 = 一个可取消的小标签「格式文件 ×」 */
function paintAttach(b = box) {
    if (!b) return;
    b.attachBtn.textContent = b.attach ? '格式文件 ×' : '添加格式文件';
    b.attachBtn.setAttribute('aria-pressed', String(b.attach));
}

/** 收成药丸（预览）/ 展开。展开时是后退键的一层；收起时不是 */
function setMin(on) {
    const b = box;
    if (!b || b.min === on) return;
    b.min = on;
    b.root.hidden = on;
    b.pill.hidden = !on;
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
    if (!text.trim()) { b.check = null; paintStatus(); return null; }
    const c = checkThemeText(text);
    c.text = text;
    if (c.ok) {
        const bits = [];
        if (c.p.removed.urls) bits.push(`去掉了 ${c.p.removed.urls} 处外部图片`);
        if (c.p.removed.imports) bits.push('去掉了 @import');
        if (c.p.note) bits.push(c.p.note);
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
    const history = b.chat.slice();   // 这次之前的对话（不含这一句）
    // 当前代码：摘掉 images / preview 里的 base64 再发（theme-tryon-format.js elideImages）；摘完还太长就不发
    const { text: current, kept } = elideImages(b.text.value);
    if (current.length > ELIDED_MAX) { addMsg('sys', `主题文件太大，发不出去（去掉图片后还有 ${current.length} 字，上限 ${ELIDED_MAX}）`, { bad: true }); return; }
    const attach = b.attach;
    b.ask.value = '';
    const ac = new AbortController();
    const gen = b.gen = { ac, got: 0, timedOut: false };
    const timer = setTimeout(() => { gen.timedOut = true; ac.abort(); }, TRYON_TIMEOUT_MS);
    addMsg('user', ask);
    paintStatus();
    let raw;
    try {
        const promptText = attach ? await loadPrompt() : '';
        const ref = state.chatModel;
        const ep = endpointById(ref.endpoint);
        const { system, prompt } = buildTryOnRequest({ promptText, attach, history, current, ask, inlineSystem: ep?.type === 'claude-code' });
        if (ac.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        raw = await complete(system, prompt, {
            signal: ac.signal,
            endpoint: ref.endpoint,
            model: ref.model || undefined,   // claude-code 下 '' = 默认模型，不传
            params: { max_tokens: TRYON_MAX_TOKENS },
            onDelta: soFar => { if (box === b && b.gen === gen) { gen.got = soFar.length; paintChat(); } },
        });
    } catch (e) {
        clearTimeout(timer);
        if (box !== b) return;
        b.gen = null;
        const aborted = ac.signal.aborted;
        addMsg('sys', gen.timedOut ? `生成超时了（${TRYON_TIMEOUT_MS / 60000} 分钟还没写完），代码没动` : aborted ? '已停止，代码没动' : `生成失败：${e?.message ?? e}`, { bad: !aborted || gen.timedOut });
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
export const tryOnBoxState = () => (box ? { open: true, min: box.min, editId: box.editId, attach: box.attach, generating: !!box.gen, chat: box.chat.map(m => ({ role: m.role, text: m.text, note: m.note })) } : { open: false });
