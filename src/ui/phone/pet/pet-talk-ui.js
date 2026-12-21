// 桌宠的语录（2026-12-21 第三步）：存储读写、"让绑定的角色卡写十句"的请求、导入后问选哪张卡的弹框、样式页里的语录编辑。
// 纯逻辑（记录形状、提示词、解析回复、合并）在 src/pet-talk.js；契约见 src/types.js 末尾「补记：桌宠图片包和语录」。
//
// 请求（用户定的规矩）：
//   · 只在用户点了才发：导入一只后在弹框里选了卡、或样式页的「让 TA 再写十句」。不是自动请求，但照自动请求那样守规矩：
//     只读页 / 停止保存 / 正在恢复（phoneWriteBlocked）、手机或 RP 正忙（phoneBusyReason）、手机用的模型没配好 / 保险箱跳过（phoneModelProblem）→ 不发，提示原因；
//   · 用手机聊天的那套模型（phoneModelRef）、走 llm.js generate（同一套 key 规矩，usageLog: false）；发的时候占住手机（claimPhone，挂 AUTO_TIMEOUT_MS 总超时）；
//   · 失败（报错 / 超时 / 一句都没认出来）不重试、不写半截；回复只当台词解析（pet-talk.js parsePetTalkReply），任何手机里的隐藏标记都不执行；
//   · 材料只有卡的名字、描述、性格（宏替换 + 截断）和用户手机资料里的称呼，不带世界书、不带聊天记录。
// 本模块只在函数体里用别的 ui 模块（循环依赖规矩）。

import { store } from '../../../store.js';
import { h, toast } from '../../dom.js';
import { openDialog } from '../../dialog.js';
import { cardKey } from '../../../migrate.js';
import { generate } from '../../../llm.js';
import { phonePersona, phoneModelRef } from '../../../phone-data.js';
import { petTalkKey, isPetTalkId, normalizePetTalk, emptyPetTalk, appendTalkLines, cleanLineText, cleanLine, petTalkMessages, parsePetTalkReply,
    PET_TALK_WHENS, PET_TALK_WHEN_LABELS, PET_TALK_LIMITS, PET_TALK_PARAMS } from '../../../pet-talk.js';
import { phoneWriteBlocked, phoneMem, ensurePhoneLoaded } from '../phone-store.js';   // 只在函数体里调用
import { phoneBusyReason, phoneModelProblem, claimPhone } from '../phone-gen.js';   // 只在函数体里调用
import { state, persist } from '../../state.js';
import { notifyPetTalkChange } from './pet-prefs.js';   // 语录写完通知引擎（叶子模块，只在函数体里调用）
import { listCards } from '../../archive.js';   // 只在函数体里调用
import { avatarEl } from '../chat/chat-ui.js';   // 只在函数体里调用

/** 读一只的语录（没有 = 空的） */
export async function readPetTalk(id) {
    return normalizePetTalk(await store.get(petTalkKey(id))) ?? emptyPetTalk(id);
}

/**
 * 改一只的语录：读-改-写在同一个事务里。fn(talk) 返回新的 talk（或 null = 不写）。过手机写闸，不能写抛带原因的 Error。
 * 语录空了、也没绑卡 = 删掉这条记录（不留空壳）。
 */
export async function editPetTalk(id, fn) {
    if (!isPetTalkId(id)) throw new Error('这只桌宠认不出来');
    const why = phoneWriteBlocked();
    if (why) throw new Error(why);
    const key = petTalkKey(id);
    let out = null;
    await store.transact([key], ([old]) => {
        const cur = normalizePetTalk(old) ?? emptyPetTalk(id);
        const next = fn(cur);
        if (!next) return [];
        out = next;
        if (next.lines.length || next.card) return [{ set: key, value: { v: 1, id, ...(next.card ? { card: next.card } : {}), lines: next.lines } }];
        return old === undefined ? [] : [{ del: key }];
    });
    if (out) notifyPetTalkChange(id);   // 页面上的桌宠（是这只的话）重读语录
    return out;
}

/** 追加几句（逐字重复的不加）。返回加了几句 */
export async function addTalkLines(id, lines) {
    let added = 0;
    await editPetTalk(id, t => { const r = appendTalkLines(t, lines); added = r.added; return r.added ? r.talk : null; });
    return added;
}

/** 绑定 / 解绑角色卡（cardId 空 = 解绑） */
export const bindPetCard = (id, cardId) => editPetTalk(id, t => {
    const next = { ...t };
    if (cardId) next.card = cardId; else delete next.card;
    return next;
});

// ───────────────────────────── 请求 ─────────────────────────────

let talkWork = null;   // 正在写的那一次（同一时间只发一个；测试等它）
/** 正在写台词吗（样式页按钮灰着用） */
export const petTalkBusy = () => !!talkWork;
/** 测试用：正在写的那一次（没有 = null） */
export const petTalkWork = () => talkWork;

/** 一张卡：是当前 RP 卡就用内存里的（可能有还没保存的改动），否则读存储；不在 = null */
async function readCard(id) {
    if (id === persist.cardId && state.card) return state.card;
    return (await store.get(cardKey(id)).catch(() => null))?.card ?? null;
}

/**
 * 让绑定的那张卡写十句，追加到这只桌宠的语录里。结果用提示条说（成功：写了几句；不发 / 失败：原因）。
 * @param {string} petId
 * @returns {Promise<{added: number}|{error: string}>}
 */
export function writePetLines(petId) {
    if (talkWork) return Promise.resolve({ error: '正在写，稍等' });
    const p = runWrite(petId).catch(e => ({ error: String(e?.message ?? e) }));
    talkWork = p;
    p.then(r => {
        if (talkWork === p) talkWork = null;
        if (r.error) toast(`台词没写成：${r.error}`, 'error');
        else toast(r.added ? `写好了 ${r.added} 句台词` : '这次写的都和已有的重复了，没加新的', r.added ? 'ok' : 'error');
        refreshTalkPanels();
    });
    refreshTalkPanels();
    return p;
}

async function runWrite(petId) {
    await ensurePhoneLoaded();
    const talk = await readPetTalk(petId);
    if (!talk.card) return { error: '这只桌宠还没绑定角色卡' };
    const card = await readCard(talk.card);
    if (!card) return { error: '绑定的角色卡已经不在了' };
    // 和自动请求同一套"不发"的判断：写闸 → 忙 → 手机用的模型（含保险箱这次没解锁）。查和占之间没有 await
    const why = phoneWriteBlocked() ?? phoneBusyReason() ?? phoneModelProblem();
    if (why) return { error: why };
    const ref = phoneModelRef(phoneMem.record, state.chatModel);
    const claim = claimPhone({ timeout: true });
    let text;
    try {
        const messages = petTalkMessages({
            charName: card.name ?? '', description: card.description ?? '', personality: card.personality ?? '',
            userName: phonePersona(phoneMem.record?.profile).name, known: talk.lines,
        });
        text = await generate(messages, { signal: claim.signal, endpoint: ref.endpoint, model: ref.model || undefined, params: { ...PET_TALK_PARAMS },
            promptCache: state.promptCache !== false, usageLog: false });
    } catch (e) {
        return { error: claim.timedOut() ? '超过 3 分钟没写完，停了（不重试）' : String(e?.message ?? e).slice(0, 200) };
    } finally {
        claim.release();
    }
    const lines = parsePetTalkReply(text);
    if (!lines.length) return { error: '回复里没认出台词' };
    return { added: await addTalkLines(petId, lines) };
}

// ───────────────────────────── 选卡弹框 ─────────────────────────────

/**
 * 弹框选一张角色卡（照 Meetup 的顺序和小头像）。没有卡 = 不弹、返回 null。
 * @param {{title: string, text?: string, note?: string, ok: string, none?: string, current?: string}} o
 * @returns {Promise<string|null>}  卡 id；「不用」/ 取消 = null
 */
async function askCard({ title, text = '', note = '', ok: okText, none = '不用', current = '' }) {
    let cards = [];
    try { cards = await listCards(); } catch (e) { console.warn('桌宠：卡列表没读出来', e); }
    if (!cards.length) return null;
    const shell = openDialog('pet-card-dialog', title, { panelClass: 'ph-chat-dlg pet-card-dlg' });
    let picked = cards.some(c => c.id === current) ? current : '';
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'pet-card-ok', onclick: () => { if (picked) shell.close(picked); } }, okText);
    ok.disabled = !picked;
    const rows = cards.map(c => {
        const r = h('input', { type: 'radio', name: 'pet-card', value: c.id, 'data-fk': `pet-card-pick:${c.id}` });
        r.checked = c.id === picked;
        r.onchange = () => { picked = c.id; ok.disabled = false; };
        return h('label', { class: 'pet-card-row', 'data-fk': 'pet-card-row' }, r, avatarEl(c.avatar, c.name), h('span', { class: 'pet-card-name' }, c.name));
    });
    shell.panel.append(
        h('div', { class: 'bk-body imp-body' }, text ? h('p', null, text) : null, note ? h('p', { class: 'dim' }, note) : null, h('div', { class: 'pet-card-list' }, ...rows)),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'pet-card-none', onclick: () => shell.close(null) }, none), ok));
    document.body.append(shell.overlay);
    (picked ? ok : shell.panel.querySelector('[data-fk="pet-card-none"]'))?.focus();
    return shell.result;
}

const REQUEST_NOTE = '选了会用手机聊天的模型发一次请求，让 TA 写十句。';

/**
 * 导入一只成功后问：「要让哪张角色卡给它写台词吗？」选了 = 绑定 + 发一次请求（不等它写完）；「不用」= 不发、语录照旧（空着或文件里带的）。
 * @param {string} petId
 */
export async function offerCardAfterImport(petId) {
    if (!isPetTalkId(petId)) return;
    const cardId = await askCard({ title: '让角色卡写台词', text: '要让哪张角色卡给它写台词吗？', note: REQUEST_NOTE, ok: '让 TA 写' });
    if (!cardId) return;
    try { await bindPetCard(petId, cardId); } catch (e) { toast(`没有绑定：${e?.message ?? e}`, 'error'); return; }
    writePetLines(petId);
}

// ───────────────────────────── 样式页：语录编辑 ─────────────────────────────

const panels = new Map();   // 画着的语录栏：容器 → petId（写完台词 / 改完重画）
function refreshTalkPanels() {
    for (const [el, id] of [...panels]) { if (el.isConnected) renderPetTalk(el, id); else panels.delete(el); }
}

/**
 * 在 el 里画当前那只桌宠的语录编辑（样式页「桌宠」一栏最下面，pet-settings.js 调）：
 *   一行：绑定的卡（名字）+「绑定角色卡 / 换一张」「解绑」「让 TA 再写十句」（没绑卡时先选卡）；
 *   语录列表：每句一个场合下拉框 + 文字框（改完离开就存；清空 = 删这句）+「删除」；
 *   最下面一行添加：场合 + 文字 +「添加」。
 * @param {HTMLElement} el
 * @param {string} petId
 */
export async function renderPetTalk(el, petId) {
    panels.set(el, petId);
    el.dataset.petId = petId;
    let talk, cards = [];
    try { talk = await readPetTalk(petId); } catch (e) { console.warn('桌宠语录没读出来', e); talk = emptyPetTalk(petId); }
    try { cards = await listCards(); } catch { cards = []; }
    if (el.dataset.petId !== petId) return;   // 读的途中换了一只
    const card = talk.card ? cards.find(c => c.id === talk.card) : null;
    const busy = petTalkBusy();
    const btn = (fk, text, onclick, disabled = false) => { const b = h('button', { type: 'button', class: 'btn', 'data-fk': fk, onclick }, text); b.disabled = disabled; return b; };
    const save = fn => editPetTalk(petId, fn).then(() => renderPetTalk(el, petId)).catch(e => toast(`没有保存：${e?.message ?? e}`, 'error'));
    const whenSel = (fk, v) => {
        const s = h('select', { 'data-fk': fk, 'aria-label': '场合' }, ...PET_TALK_WHENS.map(w => h('option', { value: w }, PET_TALK_WHEN_LABELS[w])));
        s.value = v || 'idle';
        return s;
    };
    const bind = async () => {
        const id = await askCard({ title: '绑定角色卡', text: '给它写台词的角色卡：', ok: '绑定', none: '取消', current: talk.card ?? '' });
        if (id) save(t => ({ ...t, card: id }));
    };
    const more = async () => {
        if (!card) {
            const id = await askCard({ title: '让角色卡写台词', text: '还没绑定角色卡，选一张：', note: REQUEST_NOTE, ok: '让 TA 写', none: '取消' });
            if (!id) return;
            try { await bindPetCard(petId, id); } catch (e) { toast(`没有绑定：${e?.message ?? e}`, 'error'); return; }
        }
        writePetLines(petId);
    };
    const rows = talk.lines.map((l, i) => {
        const sel = whenSel('pet-talk-when', l.when);
        const input = h('input', { type: 'text', class: 'pet-talk-text', 'data-fk': 'pet-talk-text', maxLength: PET_TALK_LIMITS.lineChars, 'aria-label': '台词' });
        input.value = l.text;
        // 按原文找那一句再改（列表可能在别处变过）：找不到就不改
        const at = t => t.lines.findIndex(x => x.text === l.text);
        sel.onchange = () => save(t => { const k = at(t); if (k < 0) return null; const lines = [...t.lines]; lines[k] = cleanLine({ text: lines[k].text, when: sel.value }); return { ...t, lines }; });
        input.onchange = () => save(t => {
            const k = at(t); if (k < 0) return null;
            const text = cleanLineText(input.value);
            const lines = t.lines.filter((_, j) => j !== k);
            if (text && !lines.some(x => x.text === text)) lines.splice(k, 0, cleanLine({ text, when: t.lines[k].when }));
            return { ...t, lines };
        });
        return h('div', { class: 'pet-talk-row', 'data-fk': 'pet-talk-row', 'data-i': String(i) }, sel, input,
            btn('pet-talk-del', '删除', () => save(t => { const k = at(t); return k < 0 ? null : { ...t, lines: t.lines.filter((_, j) => j !== k) }; })));
    });
    const newWhen = whenSel('pet-talk-new-when', 'idle');
    const newText = h('input', { type: 'text', class: 'pet-talk-text', 'data-fk': 'pet-talk-new-text', maxLength: PET_TALK_LIMITS.lineChars, placeholder: '新的一句', 'aria-label': '新的一句' });
    const add = () => { const text = cleanLineText(newText.value); if (!text) return; save(t => appendTalkLines(t, [{ text, when: newWhen.value }]).talk); };
    newText.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); add(); } });
    el.replaceChildren(
        h('div', { class: 'pet-talk-head' },
            h('span', { class: 'pet-talk-card', 'data-fk': 'pet-talk-card' }, card ? `台词：${card.name}` : '台词'),
            btn('pet-talk-bind', card ? '换一张' : '绑定角色卡', () => { bind(); }),
            card ? btn('pet-talk-unbind', '解绑', () => save(t => { const n = { ...t }; delete n.card; return n; })) : null,
            btn('pet-talk-more', busy ? '正在写…' : '让 TA 再写十句', () => { more(); }, busy)),
        h('div', { class: 'pet-talk-list', 'data-fk': 'pet-talk-list' }, ...rows),
        h('div', { class: 'pet-talk-row pet-talk-new' }, newWhen, newText, btn('pet-talk-add', '添加', add)),
    );
}
