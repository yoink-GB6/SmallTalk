// 主题试穿悬浮框（2026-12-21）：「获取更多主题」弹框里点「试穿」打开。契约见 src/types.js「补记：主题试穿」。
//
// 用途：用户拿提示词去外面的 AI 生成主题 JSON 后，粘进这里当场看效果（不用先存成文件再导入）；也可以直接让聊天模型生成 / 修改。
//
// 悬浮框不是弹框：不挡后面的操作（手机各应用、RP 页照常能点能走），不压后退键的历史层、Esc 不关它。挂在 <body> 上，position: fixed，
//   z-index 23（高过手机壳 19、划线按钮 22；低于页内弹框的遮罩 25 和 toast 30）。标题栏能拖（鼠标、触屏都行，拖不出视口），
//   能收成一个小药丸（theme-try-min → 药丸 theme-try-pill，点它恢复）、能在"普通 / 大"两档间切（theme-try-max；大 = 四边留 12px 铺满）。
//   位置、大小、内容都只在内存（关了 / 刷新就没）。
//
// 实时套用：文本框一变（防抖 400ms）→ theme-pack-ui.js checkThemeText（和导入文件同一段：解析、清洗、挪 !important、查 id）→
//   通过就 theme.js tryOnTheme 临时挂上（不写存储、不写 smalltalk.theme、不写首绘缓存；刷新页面就回到原来的主题）。
//   没通过：保留上一次成功的样子，状态行显示和导入时同一句原因（红字）。
// 「保存」= theme-pack-ui.js importThemeText（和导入文件同一条写入路径，同 id 同名照旧问覆盖 / 另存 / 取消）→ 成功后 chooseTheme 切过去（= 换主题，试穿随之结束、悬浮框关掉）。
//   只读标签页 / 正在恢复备份时不可点，框里写原因（phone-store.js phoneWriteBlocked）。
// 「放弃」= theme.js endTryOn('discard')：摘掉临时样式、换回试穿前的主题，关悬浮框。
// 试穿期间别处换了主题（样式页点了一格、删了当前主题）= 试穿结束，悬浮框关掉（theme.js applyTheme 里的 endTryOn('switched') 回调过来）；导入 / 添加 / 删别的主题不打断。
//
// 「生成」（只在用户点了才发一次，绝不自动发、失败不重试）：
//   请求走 llm.js complete（直通：system + prompt 原样交给模型，不套「角色扮演转录」的包装；外置记忆的压缩用的也是它）——
//   它在网页版走 llm-direct.js、保险箱模式走 llm-vault.js（key 在保险箱里）、本地版走服务端 /api/generate（key 在服务端，Claude Code / Codex 通道照常），
//   这里不碰 key、不自己拼 fetch。模型 = RP 的聊天模型（右侧面板「预设」页顶部那个选择，state.chatModel）。
//   system = themes/theme-ai-prompt.md 全文（取一次复用）；Claude Code 的 system 走命令行参数、服务端限 4000 字，所以那条通道把提示词挪进 prompt（theme-tryon-format.js buildTryOnRequest）。
//   不发的情况（状态行说原因）：只读 / 已停止保存 / 正在恢复备份（phoneWriteBlocked）、保险箱这次跳过了解锁（vaultLocked）、接口列表还没读回来、
//     聊天模型没选好 / 接口没就绪 / 接口被删（model-picker.js refProblem，和顶栏手机图标的红点同一个判断）、没写要求、已经在生成。
//   RP 正在生成时也能发（和外置记忆、手机聊天一样是另一条请求，互不影响）。
//   回来的文字：去掉开头的思维链（reasoning.js dropLeadingThinking）→ 取 JSON（theme-tryon-format.js extractThemeJson，线性扫描）→ 放进文本框 → 实时套用。
//   取不出 / 校验不过：模型的原文照样放进文本框，状态行说原因（不再发第二次）。点「停止」/ 超时：不动文本框。
//   这条请求不进任何聊天记录、不写存储、不触发记忆 / 脚本 / 事件；不报用量（complete 本来就不报）。

import { h, toast } from './dom.js';
import { complete } from '../llm.js';
import { dropLeadingThinking } from '../reasoning.js';
import { vaultLocked, VAULT_LOCKED_HINT } from '../vault-state.js';
import { extractThemeJson, buildTryOnRequest, TRYON_MAX_TOKENS, TRYON_TIMEOUT_MS } from '../theme-tryon-format.js';
import { makeThemeRecord } from '../theme-pack.js';
import { tryOnTheme, endTryOn, chooseTheme } from './theme.js';                       // 循环依赖：只在函数体里调用
import { checkThemeText, importThemeText, PROMPT_URL } from './theme-pack-ui.js';     // 同上
import { phoneWriteBlocked } from './phone/phone-store.js';                           // 同上
import { state } from './state.js';                                                    // 同上
import { refProblem, endpointById, endpointsLoading } from './model-picker.js';        // 同上

/** 文本框改动后多久才套用（毫秒） */
export const TRYON_DEBOUNCE_MS = 400;
/** 悬浮框离视口边的最小距离（拖动、放大时） */
const EDGE = 8;

let box = null;          // 打开着的悬浮框：{root, pill, ...}；没开 = null
let promptCache = null;  // 主题提示词全文（取到一次就复用）
// 位置和大小只在内存：关掉再开还在上次的地方（刷新就没了）
let pos = null;          // {x, y}：普通档左上角
let big = false;         // 大档？

/** 打开试穿悬浮框（已经开着 = 恢复成展开、把焦点给文本框）。返回根元素 */
export function openTryOn() {
    if (box) { setMin(false); box.text.focus({ preventScroll: true }); return box.root; }
    box = buildBox();
    document.body.append(box.root, box.pill);
    layout();
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('blur', onHidden);
    paintStatus();
    box.text.focus({ preventScroll: true });
    return box.root;
}

/** 关悬浮框（不管试穿状态：调用方先 endTryOn） */
function closeBox() {
    const b = box;
    if (!b) return;
    box = null;
    clearTimeout(b.timer);
    b.gen?.ac.abort();
    endDrag(b);
    b.root.remove();
    b.pill.remove();
    window.removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('blur', onHidden);
}

function buildBox() {
    const mk = (fk, text, cls = 'btn', attrs = {}) => h('button', { type: 'button', class: cls, 'data-fk': fk, ...attrs }, text);
    const title = h('span', { class: 'st-try-title' }, '试穿主题');
    const maxBtn = mk('theme-try-max', '放大', 'btn', { title: '在普通大小和铺满屏幕之间切换' });
    const minBtn = mk('theme-try-min', '收起', 'btn', { title: '收成一个小按钮，点它再展开' });
    const head = h('div', { class: 'st-try-head', 'data-fk': 'theme-try-head' }, title, maxBtn, minBtn);
    const ask = h('input', { type: 'text', class: 'st-try-ask', 'data-fk': 'theme-try-ask', placeholder: '想要什么风格 / 想怎么改', autocomplete: 'off', spellcheck: 'false' });
    const genBtn = mk('theme-try-gen', '生成');
    const text = h('textarea', { class: 'st-try-text', 'data-fk': 'theme-try-text', spellcheck: 'false', placeholder: '{ "format": "smalltalk-theme", … }' });
    const status = h('div', { class: 'st-try-status', 'data-fk': 'theme-try-status', role: 'status' });
    const discardBtn = mk('theme-try-discard', '放弃');
    const saveBtn = mk('theme-try-save', '保存', 'btn primary');
    const why = h('div', { class: 'st-try-why', 'data-fk': 'theme-try-why', hidden: true });
    const body = h('div', { class: 'st-try-body' },
        h('div', { class: 'st-try-askrow' }, ask, genBtn),
        text, status,
        h('div', { class: 'st-try-foot' }, discardBtn, saveBtn),
        why);
    const root = h('div', { class: 'pop st-try', 'data-fk': 'theme-try', role: 'dialog', 'aria-label': '试穿主题' }, head, body);
    const pill = mk('theme-try-pill', '试穿中', 'btn st-try-pill', { hidden: true, title: '展开试穿主题的小窗' });
    const b = { root, pill, head, ask, genBtn, text, status, saveBtn, discardBtn, maxBtn, minBtn, why,
        timer: 0, seq: 0, applied: null, check: null, gen: null, drag: null, note: '', min: false };

    text.addEventListener('input', () => {
        clearTimeout(b.timer);
        b.note = '';
        b.timer = setTimeout(() => applyText(), TRYON_DEBOUNCE_MS);
    });
    saveBtn.addEventListener('click', save);
    discardBtn.addEventListener('click', discard);
    genBtn.addEventListener('click', () => (b.gen ? b.gen.ac.abort() : generate()));
    maxBtn.addEventListener('click', () => { big = !big; layout(); });
    minBtn.addEventListener('click', () => setMin(true));
    pill.addEventListener('click', () => setMin(false));
    // 拖标题栏（按在按钮上不算）。指针捕获在标题栏上：手指 / 鼠标出了框也跟着走；收尾见 endDrag
    head.addEventListener('pointerdown', e => {
        if (big || e.target.closest('button')) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (b.drag) endDrag(b);   // 上一次的抬起丢了：先收尾
        const r = root.getBoundingClientRect();
        b.drag = { pid: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
        try { head.setPointerCapture(e.pointerId); } catch { /* 指针已经抬起：下面照样能收尾 */ }
        root.classList.add('st-try-dragging');
        e.preventDefault();
    });
    head.addEventListener('pointermove', e => {
        if (!b.drag || e.pointerId !== b.drag.pid) return;
        place(e.clientX - b.drag.dx, e.clientY - b.drag.dy);
    });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) head.addEventListener(t, e => { if (b.drag && e.pointerId === b.drag.pid) endDrag(b); });
    return b;
}

/** 拖动收尾（松手、被系统打断、页面藏起来 / 失焦都走这里；没在拖 = 什么都不做），不留卡住的拖动状态 */
function endDrag(b) {
    const d = b?.drag;
    if (!d) return;
    b.drag = null;
    b.root.classList.remove('st-try-dragging');
    try { if (b.head.hasPointerCapture?.(d.pid)) b.head.releasePointerCapture(d.pid); } catch { /* 已经释放了 */ }
}
function onHidden() { if (box) endDrag(box); }
function onResize() { if (box) layout(); }

/** 视口大小（不含滚动条） */
const viewport = () => ({ w: document.documentElement.clientWidth || innerWidth, h: document.documentElement.clientHeight || innerHeight });

/** 普通档：把左上角放到 (x, y)，夹在视口里（框比视口还高时贴顶） */
function place(x, y) {
    if (!box) return;
    const { w, h: vh } = viewport();
    const el = box.min ? box.pill : box.root;
    const bw = el.offsetWidth, bh = el.offsetHeight;
    const nx = Math.round(Math.max(EDGE, Math.min(x, w - bw - EDGE)));
    const ny = Math.round(Math.max(EDGE, Math.min(y, vh - bh - EDGE)));
    pos = { x: nx, y: ny };
    for (const e of [box.root, box.pill]) { e.style.left = nx + 'px'; e.style.top = ny + 'px'; }
}

/** 按当前档位摆好：大档铺满（四边留边，CSS 管）；普通档回到记下的位置（第一次 = 右上角，顶栏下面） */
function layout() {
    if (!box) return;
    box.root.classList.toggle('st-try-big', big);
    box.maxBtn.textContent = big ? '还原' : '放大';
    box.maxBtn.setAttribute('aria-pressed', String(big));
    if (big && !box.min) { box.root.style.left = ''; box.root.style.top = ''; return; }
    if (pos) place(pos.x, pos.y);
    else { const { w } = viewport(); place(w - box.root.offsetWidth - 12, 56); }
}

/** 收成药丸 / 展开 */
function setMin(on) {
    if (!box || box.min === on) return;
    endDrag(box);
    box.min = on;
    box.root.hidden = on;
    box.pill.hidden = !on;
    layout();
    (on ? box.pill : box.text).focus({ preventScroll: true });
}

/** 状态行 + 「保存」能不能点 */
function paintStatus() {
    const b = box;
    if (!b) return;
    let text, bad = false;
    if (b.gen) text = b.gen.got ? `生成中…（已收到 ${b.gen.got} 字）` : '生成中…';
    else if (b.note) { text = b.note.text; bad = b.note.bad; }
    else if (!b.text.value.trim()) text = b.applied ? `正在试穿「${b.applied}」（文本框是空的）` : '把 AI 给的 JSON 粘贴进来';
    else if (b.check && !b.check.ok) { text = b.check.error; bad = true; }
    else if (b.check?.ok) text = `正在试穿「${b.check.p.theme.name}」${b.check.extra ? `（${b.check.extra}）` : ''}`;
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

/** 文本框里此刻的字 → 校验 → 通过就套上。返回校验结果 */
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
            console.error('试穿失败', e);
            b.check = { ok: false, error: `套不上：${e?.message ?? e}`, text };
            paintStatus();
            return b.check;
        }
    }
    b.check = c;
    paintStatus();
    return c;
}

async function save() {
    const b = box;
    if (!b || b.saveBtn.disabled) return;
    const c = applyText();   // 以此刻的字为准（防抖还没到也算）
    if (!c?.ok) return;
    b.saveBtn.disabled = true;
    const r = await importThemeText(c.text);
    if (box !== b) return;
    if (r.error) { b.note = { text: `没有保存：${r.error}`, bad: true }; paintStatus(); return; }
    if (!r.id) { paintStatus(); return; }   // 问覆盖还是另存时点了取消
    await chooseTheme(r.id);   // = 换主题：试穿结束，悬浮框由 endTryOn 的回调关掉
    if (box === b) { endTryOn('switched'); closeBox(); }   // 万一没切成（被别的切换顶掉）也收干净
    toast(`已保存主题「${r.name}」${r.bits.length ? `（${r.bits.join('，')}）` : ''}`, 'ok');
}

function discard() {
    endTryOn('discard');   // 没在试穿（一次都没套上过）= 什么都不做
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
    if (!r.ok) throw new Error(`没取到主题提示词（${r.status}）`);
    promptCache = await r.text();
    return promptCache;
}

async function generate() {
    const b = box;
    if (!b || b.gen) return;
    const ask = b.ask.value.trim();
    const no = !ask ? '先在上面写一句想要什么风格 / 想怎么改' : genBlocked();
    if (no) { b.note = { text: no, bad: true }; paintStatus(); return; }
    const ac = new AbortController();
    const gen = b.gen = { ac, got: 0, timedOut: false };
    const timer = setTimeout(() => { gen.timedOut = true; ac.abort(); }, TRYON_TIMEOUT_MS);
    b.note = '';
    paintStatus();
    let raw;
    try {
        const promptText = await loadPrompt();
        const ref = state.chatModel;
        const ep = endpointById(ref.endpoint);
        const { system, prompt } = buildTryOnRequest({ promptText, current: b.text.value, ask, inlineSystem: ep?.type === 'claude-code' });
        if (ac.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        raw = await complete(system, prompt, {
            signal: ac.signal,
            endpoint: ref.endpoint,
            model: ref.model || undefined,   // claude-code 下 '' = 默认模型，不传
            params: { max_tokens: TRYON_MAX_TOKENS },
            onDelta: soFar => { if (box === b && b.gen === gen) { gen.got = soFar.length; paintStatus(); } },
        });
    } catch (e) {
        clearTimeout(timer);
        if (box !== b) return;
        b.gen = null;
        const aborted = ac.signal.aborted;
        b.note = { text: gen.timedOut ? `生成超时了（${TRYON_TIMEOUT_MS / 60000} 分钟还没写完），文本框没动` : aborted ? '已停止，文本框没动' : `生成失败：${e?.message ?? e}`, bad: !aborted || gen.timedOut };
        paintStatus();
        return;
    }
    clearTimeout(timer);
    if (box !== b) return;
    b.gen = null;
    if (ac.signal.aborted) { b.note = { text: '已停止，文本框没动', bad: false }; paintStatus(); return; }
    const { text: body } = dropLeadingThinking(String(raw ?? ''));
    const ex = extractThemeJson(body);
    const c = ex.ok ? checkThemeText(ex.json) : null;
    if (ex.ok && c.ok) {
        b.text.value = ex.json;
        applyText();
        return;
    }
    // 取不出 JSON / 校验不过：原文照样放进文本框，说原因；保留上一次成功的试穿
    b.text.value = String(raw ?? '');
    b.check = null;
    b.note = { text: `模型回的东西套不上：${ex.ok ? c.error : ex.error}`, bad: true };
    paintStatus();
}

/** 测试用：悬浮框此刻的状态（开没开、收没收、大小档、位置） */
export const tryOnBoxState = () => (box ? { open: true, min: box.min, big, pos: pos ? { ...pos } : null, generating: !!box.gen } : { open: false });
