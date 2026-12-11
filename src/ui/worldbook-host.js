// 卡脚本的世界书接口：宿主一侧（2026-12；格式对应和上限在 src/worldbook-format.js，沙箱里的函数在 src/script-stub.js「世界书」，契约在 types.js「卡脚本的世界书接口」）。
// 这些方法经 frame-host.js 的 hostImpl 暴露给脚本沙箱的 RPC（白名单 script-stub.js SCRIPT_BRIDGED）；前端卡的白名单里没有它们。
//
// 写入范围（有意和酒馆不同）：只写当前卡自带的书、和绑定到当前卡的额外世界书；全局书、别的卡的书只读，写就拒绝并在脚本日志里说明原因。
//   我们没有「聊天绑定的世界书」：getChatWorldbookName 永远 null，rebindChatWorldbook / getOrCreateChatWorldbook 拒绝。
// 写入走的是现成的路：改 state（卡的 worldEntries / state.books）然后 save()——落盘、只读标签页、写入权被顶走、停止保存这些保护都在 save 里；
//   恢复中 / 正在切换 / 只读 / 停止保存 / 换了卡 / 保险箱闸门关着时这里先拒绝，什么都不改。备份、镜像自然跟着卡记录和全局记录走。
// 「世界书」页开着这本书时：条目对象按 uid【原地】换内容（数组也是原地 splice，不换成新数组），页面上输入框的 onchange 改的还是同一个对象——
//   用户正在改的那个字段以用户为准，脚本改的别的字段保留；重画推迟到焦点离开「世界书」页（change 先于 focusout 触发，所以用户的字先写进去）。
// 限频：每张卡 10 秒最多 WRITE_MAX 次写（防脚本打转狂写），超了拒绝并记日志。

import { state, ui, card, persist, save } from './state.js';
import { toast } from './dom.js';
import { gateOpen } from '../vault-state.js';
import { cardBookNameOf } from '../books.js';
import { effectiveWiSettings } from '../worldinfo.js';
import {
    bookCatalog, entriesFromScript, cleanBookName, toNewEntry, toOldEntry, toRawEntry, fromRawEntry, mergeScriptEdits,
} from '../worldbook-format.js';
import { isBookActiveFor } from '../books.js';
import { refreshPreview, allEntries } from './pipeline.js';   // 循环依赖：只在函数体里调用
import { renderWorldTab } from './tab-world.js';         // 同上
import { emitTavernEvent, requestMvu, scriptSandboxInfo } from './script-host.js';   // 同上
import { restoreActive } from './backup.js';             // 同上

const WRITE_WINDOW_MS = 10000, WRITE_MAX = 20;
const writeTimes = new Map();   // 卡 id → 最近的写入时间

/** 卡自带那本的名字：酒馆绑定的书名（data.extensions.world），没有就用条目上的书名 / 卡名（同 ui/mvu-sync.js primaryBookName） */
export function primaryBookName(c = card()) {
    const w = c?.raw?.data?.extensions?.world;
    if (typeof w === 'string' && w) return w;
    return cardBookNameOf(c) ?? (c?.raw?.data?.character_book ? (c.raw.data.character_book.name || c.name || null) : null);
}

const catalog = () => bookCatalog({ card: state.card, cardId: persist.cardId, books: state.books, primaryName: primaryBookName() });

/** 推给脚本沙箱副本的书名信息（同步读的 getWorldbookNames 等用；script-host.js ctxNow） */
export function worldbookNamesNow() {
    const c = catalog();
    return { names: c.names, global: c.global, primary: state.card ? c.primary : null, additional: state.card ? c.additional : [], settings: lorebookSettings(c) };
}

/** 旧接口 getLorebookSettings（同步，放进副本）：我们只有扫描深度可调，其余固定成酒馆默认（worldinfo.js WI_FIXED_SETTINGS） */
function lorebookSettings(c = catalog()) {
    const s = effectiveWiSettings(state.wi);
    return {
        selected_global_lorebooks: c.global, scan_depth: s.scanDepth ?? 2, context_percentage: 100, budget_cap: 0, min_activations: 0, max_depth: 0,
        max_recursion_steps: Number(s.maxRecursionSteps) || 0, insertion_strategy: 'character_first', include_names: s.includeNames !== false,
        recursive: s.recursive !== false, case_sensitive: s.caseSensitive === true, match_whole_words: s.matchWholeWords !== false, use_group_scoring: false, overflow_alert: false,
    };
}

/** 现在能不能写；能 → null，不能 → 原因 */
function blocked(ctx) {
    if (!gateOpen()) return '还没解锁';
    if (ctx?.kind === 'script' && ctx.cardId !== persist.cardId) return '角色卡已经换了';
    if (!state.card || !persist.cardId) return '当前没有打开角色卡';
    if (ui.switching) return '正在切换存档';
    if (restoreActive()) return '正在恢复，请稍等';
    if (persist.stopped) return '已停止保存';
    if (persist.readOnly) return '这个标签页是只读的';
    return null;
}
function refuse(ctx, log, method, why) {
    log(ctx, 'warn', `${method} 没有执行：${why}`);
    throw new Error(`${method} 没有执行：${why}`);
}
/**
 * 限频（2026-12 复核：先校验、后改、失败零改动）：这里只检查，返回「这次写成了再记一笔」的函数；超了直接拒绝（什么都没改）
 */
function rateCheck(ctx, log, method) {
    const id = persist.cardId, now = Date.now();
    const list = (writeTimes.get(id) ?? []).filter(t => now - t < WRITE_WINDOW_MS);
    writeTimes.set(id, list);
    if (list.length >= WRITE_MAX) refuse(ctx, log, method, `写世界书太频繁（10 秒最多 ${WRITE_MAX} 次），这次没有写`);
    return () => list.push(Date.now());
}

// 脚本新建的书（ExtraBook.byScript = 建它的卡 id）：每张卡最多 SCRIPT_BOOKS_MAX 本、合计不超过 SCRIPT_BOOKS_BYTES
const SCRIPT_BOOKS_MAX = 20, SCRIPT_BOOKS_BYTES = 16 * 1024 * 1024;
const bytesOf = list => { try { return JSON.stringify(list ?? []).length; } catch { return Infinity; } };
/** 这张卡的脚本建的书现在的合计大小（except：不算这本，换成 replacement 的大小） */
function scriptBooksBytes(except = null, replacement = null) {
    let n = 0;
    for (const b of state.books ?? []) if (b?.byScript === persist.cardId) n += b === except ? bytesOf(replacement) : bytesOf(b.entries);
    if (except === 'new') n += bytesOf(replacement);
    return n;
}

/** 「世界书」页里有输入框正拿着焦点（用户在改东西）：这时脚本的写回不删条目（见 mergeScriptEdits keepDeletes） */
function userEditingWorld() {
    try {
        const tab = document.querySelector('#tab-world'), el = document.activeElement;
        return !!(tab && el && tab.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
    } catch { return false; }
}

/** 脚本删用户自己的书里的条目：每张卡每本书一次会话提示一次；一次删掉一半以上也提示（toast，脚本日志之外让用户看得见） */
const deleteNoticed = new Set();
function noticeDeletes(hit, removed, before) {
    if (!removed || hit.byScript || hit.kind === 'own') return;
    const key = `${persist.cardId}\u0000${hit.name}`;
    const big = removed > before / 2;
    if (deleteNoticed.has(key) && !big) return;
    deleteNoticed.add(key);
    try { toast(`角色卡「${card().name}」的脚本删了世界书「${hit.name}」里的 ${removed} 条`, 'from-card'); } catch (e) { console.error(e); }
}

/** 书名 → 目录里的那一项；不存在抛错（酒馆助手：未能找到世界书 'x'） */
function find(name) {
    const n = cleanBookName(name);
    const hit = n === null ? null : catalog().resolve(n);
    if (!hit) throw new Error(`未能找到世界书 '${String(name).slice(0, 100)}'`);
    return hit;
}
const entriesOf = hit => (hit.kind === 'own' ? (state.card.worldEntries ?? []) : (Array.isArray(hit.book.entries) ? hit.book.entries : []));
/** 写进这本书时条目上的 book 字段（卡自带那本：沿用条目上原来的书名，和导入时 convertCharacterBook 写的一致） */
const bookLabelOf = hit => (hit.kind === 'own' ? (state.card.worldEntries?.[0]?.book ?? hit.name) : hit.book.name);

/**
 * 原地把 target 数组换成 next 的内容：uid 相同的条目对象留着、换掉它的字段；没有的删掉；新的追加；顺序照 next。
 * （「世界书」页按条目对象记展开状态、输入框改的也是对象本身，见文件头）
 */
function replaceInPlace(target, next) {
    const byUid = new Map(target.map(e => [e.uid, e]));
    const ordered = next.map(n => {
        const old = byUid.get(n.uid);
        if (!old) return n;
        byUid.delete(n.uid);
        for (const k of Object.keys(old)) if (!(k in n)) delete old[k];
        Object.assign(old, n);
        return old;
    });
    target.splice(0, target.length, ...ordered);
}

let worldRenderPending = false;
/** 「世界书」页开着就重画；焦点在页里的输入框上时推迟到焦点离开（见文件头） */
function refreshWorldTab() {
    try {
        const active = document.querySelector('#tabs button.active')?.dataset.tab === 'world';
        if (!active) return;
        const tab = document.querySelector('#tab-world');
        const el = document.activeElement;
        if (tab && el && tab.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
            if (worldRenderPending) return;
            worldRenderPending = true;
            tab.addEventListener('focusout', () => { worldRenderPending = false; setTimeout(() => { try { renderWorldTab(); } catch (e) { console.error(e); } }, 0); }, { once: true });
            return;
        }
        renderWorldTab();
    } catch (e) { console.error(e); }
}

/** 写完：存盘、刷新预览和「世界书」页、发 WORLDINFO_UPDATED(书名, {entries: {uid: 条目}})（酒馆 saveWorldInfo 之后发，参数是整本的数据） */
function afterWrite(name, list) {
    save();
    try { refreshPreview(); } catch (e) { console.error(e); }
    refreshWorldTab();
    try {
        const data = { entries: Object.fromEntries(list.map(e => [e.uid, toRawEntry(e)])) };
        emitTavernEvent('worldinfo_updated', name, data);
    } catch (e) { console.error(e); }
}

/**
 * 宿主方法（frame-host.js hostImpl 合并进去；每个的第一个参数是调用方 ctx，log(ctx, level, text) 记脚本日志）。
 * format：'new'（酒馆助手现行的 WorldbookEntry）| 'old'（旧的 LorebookEntry）
 */
export function worldbookMethods(log) {
    const fmt = f => (f === 'old' ? 'old' : 'new');
    return {
        wbGet: (ctx, name, format) => {
            const hit = find(name);
            const list = entriesOf(hit);
            return fmt(format) === 'old' ? list.map((e, i) => toOldEntry(e, i)) : list.map(toNewEntry);
        },
        /**
         * 整本写回（replaceWorldbook / updateWorldbookWith / createWorldbookEntries / deleteWorldbookEntries / 旧接口那一组都到这里）。
         * base = 脚本读到时的原样（沙箱记着发回来；没有 = 现在的条目）：按 uid 三方合并（worldbook-format.js mergeScriptEdits），
         * 只把脚本相对读到时改过的字段 / 增删的条目落下来，其余以现在存储里的为准。先校验完再改，失败零改动
         */
        wbReplace: (ctx, name, list, format, base) => {
            const method = fmt(format) === 'old' ? 'replaceLorebookEntries' : 'replaceWorldbook';
            const why = blocked(ctx);
            if (why) refuse(ctx, log, method, why);
            const hit = find(name);
            if (!hit.writable) refuse(ctx, log, method, `世界书「${hit.name}」只读：${hit.why}（Juttu 里卡的脚本只能改这张卡自带的书和只绑定到这张卡的书）`);
            const commit = rateCheck(ctx, log, method);
            const current = entriesOf(hit);
            const keepDeletes = userEditingWorld();
            const r = mergeScriptEdits({ current, base: Array.isArray(base) ? base : null, script: list, format: fmt(format), book: bookLabelOf(hit), keepDeletes });
            if (!r.ok) refuse(ctx, log, method, r.error);
            if (hit.byScript && scriptBooksBytes(hit.book, r.entries) > SCRIPT_BOOKS_BYTES) refuse(ctx, log, method, `这张卡的脚本建的世界书合计太大（最多 ${SCRIPT_BOOKS_BYTES / 1024 / 1024} MB）`);
            if (r.keptDeletes.length) log(ctx, 'warn', `${method}：你正在「世界书」页里改东西，这次没有删「${hit.name}」里的 ${r.keptDeletes.length} 条（其余改动照常写了）`);
            commit();
            if (!r.updated.length && !r.added.length && !r.deleted.length) return;   // 什么都没变：不存、不发事件
            const before = current.length;
            if (hit.kind === 'own') { if (!Array.isArray(state.card.worldEntries)) state.card.worldEntries = []; replaceInPlace(state.card.worldEntries, r.entries); }
            else { if (!Array.isArray(hit.book.entries)) hit.book.entries = []; replaceInPlace(hit.book.entries, r.entries); }
            noticeDeletes(hit, r.deleted.length, before);
            afterWrite(hit.name, hit.kind === 'own' ? state.card.worldEntries : hit.book.entries);
        },
        /** mode 'create'：已存在返回 false；'replace'：已存在就整本换（要可写），返回是不是新建的 */
        wbCreate: (ctx, name, list, format, mode) => {
            const method = mode === 'replace' ? 'createOrReplaceWorldbook' : 'createWorldbook';
            const why = blocked(ctx);
            if (why) refuse(ctx, log, method, why);
            const n = cleanBookName(name);
            if (n === null) refuse(ctx, log, method, '书名不对（要非空字符串，最多 200 字）');
            const hit = catalog().resolve(n);
            if (hit) {
                if (mode !== 'replace') return false;
                if (!hit.writable) refuse(ctx, log, method, `世界书「${hit.name}」只读：${hit.why}`);
                methods.wbReplace(ctx, n, list ?? [], format, null);
                return false;
            }
            const r = entriesFromScript(list ?? [], fmt(format), n);
            if (!r.ok) refuse(ctx, log, method, r.error);
            const mine = (state.books ?? []).filter(b => b?.byScript === persist.cardId).length;
            if (mine >= SCRIPT_BOOKS_MAX) refuse(ctx, log, method, `这张卡的脚本已经建了 ${mine} 本世界书（最多 ${SCRIPT_BOOKS_MAX} 本）`);
            if (scriptBooksBytes('new', r.entries) > SCRIPT_BOOKS_BYTES) refuse(ctx, log, method, `这张卡的脚本建的世界书合计太大（最多 ${SCRIPT_BOOKS_BYTES / 1024 / 1024} MB）`);
            rateCheck(ctx, log, method)();
            // 新书：额外世界书，「只对指定的卡」、只绑当前卡（在写入范围里）；byScript 记下是这张卡的脚本建的（只有这种书脚本能整本删）
            state.books = [...(state.books ?? []), { name: n, entries: r.entries, scope: 'cards', cards: [persist.cardId], byScript: persist.cardId }];
            log(ctx, 'call', `${method}：新建了世界书「${n}」（${r.entries.length} 条），绑定到当前角色卡`);
            afterWrite(n, r.entries);
            return true;
        },
        wbDelete: (ctx, name) => {
            const why = blocked(ctx);
            if (why) refuse(ctx, log, 'deleteWorldbook', why);
            const n = cleanBookName(name);
            const hit = n === null ? null : catalog().resolve(n);
            if (!hit) return false;
            if (hit.kind === 'own') refuse(ctx, log, 'deleteWorldbook', `「${hit.name}」是角色卡自带的书，删不了（可以用 rebindCharWorldbooks 把 primary 设成 null 关掉它）`);
            if (!hit.writable) refuse(ctx, log, 'deleteWorldbook', `世界书「${hit.name}」只读：${hit.why}`);
            // 只删这张卡的脚本自己建的书（2026-12 复核）：只绑了这张卡的书也可能是用户自己写、手动绑上来的
            if (!hit.byScript) refuse(ctx, log, 'deleteWorldbook', `世界书「${hit.name}」不是这张卡的脚本建的，脚本不能整本删（可以删它里面的条目）`);
            rateCheck(ctx, log, 'deleteWorldbook')();
            state.books = state.books.filter(b => b !== hit.book);
            log(ctx, 'call', `deleteWorldbook：删掉了世界书「${hit.name}」`);
            save();
            try { refreshPreview(); } catch { /* ignore */ }
            refreshWorldTab();
            return true;
        },
        /** rebindCharWorldbooks('current', {primary, additional}) / setCurrentCharLorebooks：只在写入范围里改绑定 */
        wbRebindChar: (ctx, who, binding) => {
            const method = 'rebindCharWorldbooks';
            const why = blocked(ctx);
            if (why) refuse(ctx, log, method, why);
            if (who !== undefined && who !== 'current' && who !== card().name) refuse(ctx, log, method, '只能改当前角色卡的绑定');
            const b = binding && typeof binding === 'object' ? binding : {};
            const cat = catalog();
            const ownName = primaryBookName();
            // 先全部校验、算好要改什么（2026-12 复核：以前边改边查，后面的检查拒绝时前面已经改了内存、下次 save 落盘）
            let disable;   // undefined = 不动
            if ('primary' in b) {
                if (b.primary === null) disable = true;
                else if (b.primary === ownName) disable = false;
                else refuse(ctx, log, method, `primary 只能是这张卡自带的书「${ownName ?? '（没有）'}」或 null（Juttu 不支持把别的书换成主世界书）`);
            }
            let unbind = [];
            if ('additional' in b) {
                const want = Array.isArray(b.additional) ? b.additional.map(cleanBookName).filter(Boolean) : [];
                const extras = cat.list.filter(x => x.kind === 'extra');
                for (const nm of want) {
                    const x = extras.find(e => e.name === nm);
                    if (!x) refuse(ctx, log, method, `找不到世界书「${nm}」`);
                    if (!x.bound) refuse(ctx, log, method, `「${nm}」${x.why}，脚本不能把它绑到这张卡上（这会让脚本获得改它的权限）`);
                }
                // 现在绑着、但不在新名单里的：只从当前卡解绑（别的卡的绑定不动）
                unbind = extras.filter(e => e.bound && !want.includes(e.name));
            }
            rateCheck(ctx, log, method)();
            // 校验都过了，才改
            if (disable === true) state.card.worldDisabled = true;
            else if (disable === false) delete state.card.worldDisabled;
            for (const x of unbind) x.book.cards = x.book.cards.filter(id => id !== persist.cardId);
            save();
            try { refreshPreview(); } catch { /* ignore */ }
            refreshWorldTab();
        },
        wbRebindGlobal: (ctx) => refuse(ctx, log, 'rebindGlobalWorldbooks', '全局世界书只能在「世界书」页里由你自己改（Juttu 不让卡的脚本改对所有聊天生效的设置）'),
        wbChat: (ctx, method) => refuse(ctx, log, String(method || 'rebindChatWorldbook').slice(0, 50), 'Juttu 没有「聊天绑定的世界书」（可以用绑定到角色卡的世界书代替）'),
        wbSettings: () => lorebookSettings(),
        /** 沙箱报「有没有人听 WORLDINFO_ENTRIES_LOADED」（见 noteWiListen） */
        wbListen: (ctx, on) => { noteWiListen(ctx, on); },
        wbSetSettings: (ctx) => refuse(ctx, log, 'setLorebookSettings', '世界书的扫描设置只能在「世界书」页里由你自己改'),
    };
}
let methods = null;
/** frame-host.js 调：建一次，wbCreate 里要回调 wbReplace */
export function makeWorldbookMethods(log) { methods = worldbookMethods(log); return methods; }

// ───────────────────────────── 世界书事件（酒馆 1.19.0 public/scripts/world-info.js） ─────────────────────────────
//   WORLDINFO_ENTRIES_LOADED({globalLore, characterLore, chatLore, personaLore})：getSortedEntries 在扫描前发、await 监听器，监听器原地改的数组就是这次扫描用的。
//     我们：真发送前（chat.js generateReply）请脚本沙箱发（script-host.js requestMvu 的通道，op 'wiLoaded'），最多等 WI_WAIT_MS；
//     没起来 / 超时 / 出错 = 用原条目。回来的列表过清洗和上限（worldbook-format.js fromRawEntry）。只影响这一次扫描，不落盘。
//     预览（「拼装」页、打字时的刷新）不等，用原条目，日志里说一句（wiEntriesNote）。
//     来源的对应：globalLore = 「所有聊天」的书；characterLore = 卡自带的 + 绑定到这张卡的；chatLore / personaLore 永远是空的（我们没有聊天 / 人设绑定的书）。
//   WORLD_INFO_ACTIVATED(激活的条目)：真发送（不是试算）且有条目激活时发（emitWorldInfoActivated，chat.js 调）。
//   WORLDINFO_UPDATED(书名, {entries})：脚本经接口写了一本书之后发（afterWrite）。用户在「世界书」页改条目不发（酒馆是每次保存都发）。
//   WORLDINFO_FORCE_ACTIVATE([{world, uid}])：脚本 / 前端卡 eventEmit 它 → 记下，下一次真发送的扫描里把这几条当常驻、跳过概率（noteForceActivate）。
//   WORLDINFO_SETTINGS_UPDATED / WORLDINFO_SCAN_DONE：没做（扫描设置只有扫描深度可调；扫描中途的事件要拆开扫描器）。

const WI_WAIT_MS = 1500;
const WI_MAX_ENTRIES = 10000, WI_MAX_BYTES = 8 * 1024 * 1024;
let lastListened = 0;   // 上次真发送时 WORLDINFO_ENTRIES_LOADED 有几个监听器（预览的日志用）
/**
 * 待强制激活的条目（2026-12 复核：按「卡 + 存档」记，换了就清——以前是模块级的，A 卡里 emit 的会在换到 B 卡后命中同名书同 uid 的条目）。
 * 只影响下一次真发送那一次扫描的副本（applyForced 拷贝），不改存储里的 disable
 */
let forced = { key: '', list: [] };
const forceKey = () => `${persist.cardId ?? ''}\u0000${persist.chatId ?? ''}\u0000${persist.epoch}`;
const forcedNow = () => (forced.key === forceKey() ? forced.list : []);
/**
 * 沙箱里有没有 WORLDINFO_ENTRIES_LOADED 的监听器（2026-12 复核：沙箱在监听器从无到有 / 从有到无时报一声 wbListen，脚本都加载完时也报一次）。
 * 已知「没人听」时真发送不请求沙箱（零往返、不 clone 条目）；还没报过（刚建的沙箱）照旧请求
 */
let wiListen = { cardId: null, on: true };

/** WORLDINFO_FORCE_ACTIVATE 的参数：[{world, uid}]，缺字段的丢掉（酒馆也是）；最多记 200 条 */
export function noteForceActivate(list) {
    if (!Array.isArray(list)) return;
    if (forced.key !== forceKey()) forced = { key: forceKey(), list: [] };
    for (const x of list) {
        if (!x || typeof x !== 'object' || typeof x.world !== 'string' || !Number.isInteger(x.uid)) continue;
        if (forced.list.length < 200) forced.list.push({ world: x.world, uid: x.uid });
    }
}

/** 沙箱报的「有没有人听 WORLDINFO_ENTRIES_LOADED」（wbListen RPC，frame-host.js 经 wb* 方法转到这里） */
export function noteWiListen(ctx, on) {
    if (ctx?.kind !== 'script' || ctx.cardId !== persist.cardId) return;
    wiListen = { cardId: ctx.cardId, on: on === true };
}

/** 这一次扫描参与的条目按来源分组（同 pipeline.js allEntries 的范围），各自转成酒馆世界书文件的样子 */
function lorePieces() {
    const c = card();
    const own = state.card && c.worldDisabled !== true && Array.isArray(c.worldEntries) ? c.worldEntries : [];
    const active = (state.books ?? []).filter(b => isBookActiveFor(b, persist.cardId));
    const bound = active.filter(b => b.scope === 'cards').flatMap(b => (Array.isArray(b.entries) ? b.entries : []));
    const global = active.filter(b => b.scope !== 'cards').flatMap(b => (Array.isArray(b.entries) ? b.entries : []));
    return { characterLore: [...own, ...bound].map(toRawEntry), globalLore: global.map(toRawEntry), chatLore: [], personaLore: [] };
}

/** 把待强制激活的条目标成常驻、跳过概率（在副本上；用掉就清空） */
function applyForced(list) {
    const now = forcedNow();
    if (!now.length) return list;
    const keys = new Set(now.map(f => `${f.world}\u0000${f.uid}`));
    forced = { key: '', list: [] };
    return list.map(e => (keys.has(`${e.book ?? ''}\u0000${e.uid}`) ? { ...e, constant: true, disable: false, useProbability: false } : e));
}

/**
 * 真发送前：请脚本沙箱发 WORLDINFO_ENTRIES_LOADED、等监听器改完。没有脚本沙箱、也没有待强制激活的条目 → null（调用方不 await，一点不等）。
 * @returns {Promise<{entries: Object[]|null}>|null}  entries = 这次扫描用的条目（WorldEntry 副本）；null = 用原条目
 */
export function wiEntriesForSend() {
    const sandbox = (() => { try { const s = scriptSandboxInfo(); return s.live && s.cardId === persist.cardId; } catch { return false; } })();
    const listening = !(wiListen.cardId === persist.cardId && wiListen.on === false);
    const live = sandbox && listening;
    if (!live && !forcedNow().length) return null;
    const done = list => ({ entries: list ? applyForced(list) : (forcedNow().length ? applyForced(allEntries().map(e => ({ ...e }))) : null) });
    if (!live) return Promise.resolve(done(null));
    const pieces = lorePieces();
    return requestMvu({ op: 'wiLoaded', lists: pieces }, WI_WAIT_MS, { any: true }).then(res => {
        if (!res || !res.ok) {
            if (res && !res.ok) console.warn(`[世界书] WORLDINFO_ENTRIES_LOADED 的监听器没跑完（${res.error}），这次用原条目`);
            return done(null);
        }
        const [lists, listened] = Array.isArray(res.results) ? res.results : [];
        lastListened = Number.isInteger(listened) ? listened : 0;
        if (!lastListened) return done(null);   // 没有监听器：原条目（顺序、对象都和以前一样）
        const out = cleanLoaded(lists);
        if (!out) { console.warn('[世界书] WORLDINFO_ENTRIES_LOADED 交回来的列表不合法或太大，这次用原条目'); return done(null); }
        return done(out);
    }, () => done(null));
}

/** 沙箱交回来的四个数组 → WorldEntry[]（顺序照酒馆 character_first：聊天 → 人设 → 角色 → 全局）；不合法 / 超限 = null */
function cleanLoaded(lists) {
    if (!lists || typeof lists !== 'object') return null;
    const order = ['chatLore', 'personaLore', 'characterLore', 'globalLore'];
    const all = [];
    for (const k of order) {
        const a = lists[k];
        if (a === undefined) continue;
        if (!Array.isArray(a)) return null;
        for (const r of a) { if (r && typeof r === 'object' && !Array.isArray(r)) all.push(r); if (all.length > WI_MAX_ENTRIES) return null; }
    }
    let size = 0;
    try { size = JSON.stringify(all).length; } catch { return null; }
    if (size > WI_MAX_BYTES) return null;
    return all.map(r => fromRawEntry(r, ''));
}

/** 「拼装」日志里的一句（pipeline.js computePrompt 调）：用了脚本改过的条目 / 预览没等脚本 */
export function wiEntriesNote(used, commit) {
    if (used) return { level: 'info', message: '世界书：这次扫描用的是卡脚本在 WORLDINFO_ENTRIES_LOADED 里改过的条目（只影响这一次，不落盘）' };
    if (!commit && lastListened > 0) return { level: 'info', message: `世界书：预览没有等卡脚本的 WORLDINFO_ENTRIES_LOADED（上次发送时有 ${lastListened} 个监听器），用的是原条目；真发送时会等脚本改完` };
    return null;
}

/** 真发送后：有条目激活就发 WORLD_INFO_ACTIVATED(条目)（酒馆 getWorldInfoPrompt，非试算） */
export function emitWorldInfoActivated(worldInfo) {
    try {
        const list = Array.isArray(worldInfo?.activated) ? worldInfo.activated : [];
        if (!list.length) return;
        emitTavernEvent('world_info_activated', list.map(a => toRawEntry(a.entry)));
    } catch (e) { console.error(e); }
}
