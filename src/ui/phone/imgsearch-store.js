// 「图片搜索接口」的存储和读写入口（2026-11-29；契约 types.js「图片搜索接口」，纯逻辑 src/phone-imgsearch.js）。
//
// 存在哪：IndexedDB 一个单独的键 'imgsearch'（{version: 1, list}）。【两种版本都存在这个浏览器里】——
//   这和本地版的模型 key 在服务端不一样：图片搜索的请求是页面自己直接发的（不经本地服务端），key 总得在页面手里；
//   放到服务端还得给服务端加一条「替页面转发、带上 key」的路，等于多开一个口子，不划算。所以照网页版模型 key 的做法。
//
// key 的去向（这是本文件最要紧的约束，照 llm-direct.js 的写法）：
//   - 输入：「Me」→「接口」→「图片搜索」的表单（密码框）→ saveImgSearch → 校验后写进存储。界面保存后清空密码框。
//   - 使用：只在 enabledForSearch()（web-image.js 搜图时）/ testImgSearch 里从存储现读出来，交给 phone-imgsearch.js buildRequest 拼进这一次请求。不缓存在模块变量里。
//   - 返回给界面的一律是 publicProvider（只有 hasKey）。
//   - 唯一的例外：exportImgSearchForBackup()（只有 ui/backup.js 整体备份时调），带 key，调用方负责「带 key 就整个文件加密」。
//   - 报错文字都是我们自己写的中文，不带上游回的原文，也不带带 key 的完整地址。
// 这组配置只能由用户在表单里手动添加，或从自己的整体备份恢复（ui/backup.js）：酒馆 zip、卡、预设的导入都碰不到它；沙箱里的前端卡 / 脚本没有任何宿主方法能读到它。
//
// 写入走 ui/state.js patchPhone（排在写入链后面、一个事务读-改-写；只读标签页 / 停止保存 / 正在恢复时拒绝），界面的写入口先问 phoneWriteBlocked。
// 没加过的人：这个键不存在，存储形状、备份、请求都和以前一样。
//
// UI 模块之间有故意保留的循环依赖：顶层只放声明。

import { store } from '../../store.js';
import { uid } from '../dom.js';
import { patchPhone } from '../state.js';
import { phoneWriteBlocked } from './phone-store.js';
import { IMGSEARCH_KEY, MAX_PROVIDERS, TEST_QUERY, normalizeProviders, publicProvider, validateProvider, imgSearchForBackup, planImgSearchImport, templateHost } from '../../phone-imgsearch.js';
import { fetchProvider } from './web-image.js';
import { vaultInfo } from '../../vault-state.js';   // 保险箱模式（纯模块）
import { vaultBackend } from '../../llm.js';
// llm-vault.js / vault-dialog.js（→ vault-host.js → src/vault/*）只在保险箱模式下用到：函数体里 import()，不设密码的用户和本地版启动时一个都不取

// ── 保险箱模式（2026-12-11 第 ② 阶段，types.js「保险箱」）──
// 给 key 设了密码之后，'imgsearch' 键里只是公开缓存（没有 apiKey，只有 hasKey）；权威的那份（含 key、含决定 key 去处的模板）在保险箱的密文里。
// 增删改都交给保险箱（llm-vault.js editImgSearch / imgMutate / imgImport），它改完把新密文和公开缓存一起交回来写存储；
// key 只在保险箱自己画的框里填（保存时弹一个页内弹框，表单盖在上面，ui/vault-dialog.js）；搜图也在保险箱里发（web-image.js）。
const inVault = () => vaultInfo.mode === 'vault';
async function vb() {
    const b = await vaultBackend();
    if (!b) throw new Error('保险箱没准备好，请刷新页面');
    return b;
}

const listeners = new Set();
/** 订阅「图片搜索接口的列表变了」。返回取消订阅的函数 */
export function onImgSearchChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
const emit = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };

/** 存储里现读、规范化（含 key；只在本文件里用） */
async function readAll() {
    if (inVault()) return (await import('../../llm-vault.js')).readPublicImgSearch(await store.get(IMGSEARCH_KEY));   // 保险箱模式：公开缓存（没有 key，带 hasKey）
    return normalizeProviders(await store.get(IMGSEARCH_KEY));
}

/** 界面用的列表：顺序 = 搜图时试的顺序；每条只有 hasKey，没有 key */
export async function listImgSearch() {
    if (inVault()) return readAll();
    return (await readAll()).map(publicProvider);
}

/** 有没有加过（空浏览器判定用；只数条数） */
export async function imgSearchCount() {
    return (await readAll()).length;
}

/**
 * 读-改-写：fn(list) 返回新列表（null = 不用写）。空列表 = 删掉这个键（没加过的人存储里不多一个键）。
 * @param {(list: Object[]) => Object[]|null} fn
 * @param {{skipGuard?: boolean}} [o]  skipGuard：恢复备份时用（那时 restoreActive 还是真的，patchPhone 自己仍会挡只读 / 停止保存）
 */
async function mutate(fn, { skipGuard = false } = {}) {
    if (!skipGuard) { const why = phoneWriteBlocked(); if (why) throw new Error(why); }
    let wrote = false;
    await patchPhone([IMGSEARCH_KEY], ([raw]) => {
        const next = fn(normalizeProviders(raw));
        if (!next) return [];
        wrote = true;
        return next.length ? [{ set: IMGSEARCH_KEY, value: { version: 1, list: next } }] : (raw === undefined ? [] : [{ del: IMGSEARCH_KEY }]);
    });
    if (wrote) emit();
    return wrote;
}

/**
 * 新加 / 改一条。draft 是表单里的东西：{name, url, keyIn, keyPrefix?, headerName?, path, apiKey?, clearKey?}。
 * key：填了 = 换成新的；没填 = 留着原来的——【但地址的网站（主机名）换了时清掉原来的 key】（不能把给 A 网站的 key 发到 B 网站去，同接口页的规矩）；
 *   clearKey = 删掉已保存的 key；「key 放哪」改成「不用」也删掉。
 * @param {Object} draft
 * @param {string} [id]  改哪一条；不给 = 新加（加在最后）
 * @returns {Promise<{provider: Object, keyCleared: boolean}>}  provider 是公开版
 */
export async function saveImgSearch(draft, id) {
    if (inVault()) {
        // 保险箱模式：表单里的模板 / 名字交给保险箱；key 在保险箱自己的框里填（含「测试」）。取消 = {cancelled: true}，表单留着
        const why = phoneWriteBlocked(); if (why) throw new Error(why);
        const v = validateProvider({ ...draft, apiKey: undefined });
        if (!v.ok) throw new Error(v.error);
        const b = await vb();
        const { inVaultDialog } = await import('../vault-dialog.js');
        const r = await inVaultDialog('图片搜索接口', () => b.editImgSearch(draft, id));
        if (!r) return { provider: null, keyCleared: false, cancelled: true };
        emit();
        return r;
    }
    const v = validateProvider(draft);
    if (!v.ok) throw new Error(v.error);
    let saved = null, keyCleared = false;
    await mutate(list => {
        keyCleared = false;
        const i = id ? list.findIndex(p => p.id === id) : -1;
        if (id && i < 0) throw new Error('这条图片搜索接口已经不在了');
        if (!id && list.length >= MAX_PROVIDERS) throw new Error(`最多加 ${MAX_PROVIDERS} 个图片搜索接口`);
        const old = i >= 0 ? list[i] : null;
        const p = { id: old?.id ?? uid(), ...v.provider };
        if (old?.off && draft.off === undefined) p.off = true;   // 编辑不改开关
        if (!p.apiKey && old?.apiKey && !draft.clearKey && p.keyIn !== 'none') {
            if (old.host === p.host) p.apiKey = old.apiKey; else keyCleared = true;
        }
        saved = p;
        const next = [...list];
        if (i >= 0) next[i] = p; else next.push(p);
        return next;
    });
    return { provider: publicProvider(saved), keyCleared };
}

/** 删一条 */
export const deleteImgSearch = id => (inVault() ? vaultMutate('delete', id) : mutate(list => (list.some(p => p.id === id) ? list.filter(p => p.id !== id) : null)));

/** 保险箱模式下的删 / 开关 / 挪（保险箱改它的表、交回新密文） */
async function vaultMutate(op, id, extra = {}) {
    const why = phoneWriteBlocked(); if (why) throw new Error(why);
    await (await vb()).imgMutate(op, id, extra);
    emit();
    return true;
}

/** 开 / 关一条（关着的搜图时不试） */
export const setImgSearchOn = (id, on) => (inVault() ? vaultMutate('on', id, { on: !!on }) : mutate(list => {
    const i = list.findIndex(p => p.id === id);
    if (i < 0 || !list[i].off === !!on) return null;
    const next = [...list];
    const { off: _o, ...rest } = list[i];
    next[i] = on ? rest : { ...rest, off: true };
    return next;
}));

/** 上移（dir = -1）/ 下移（+1）一位 */
export const moveImgSearch = (id, dir) => (inVault() ? vaultMutate('move', id, { dir: dir < 0 ? -1 : 1 }) : mutate(list => {
    const i = list.findIndex(p => p.id === id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= list.length) return null;
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
}));

/**
 * 搜图用：开着、而且能用的那几条（含 key），按顺序。读不出来 = []（搜图照常退回必应 / 维基）。
 * 「能用」（2026-11-30）：要 key 的得已经填了 key——没填的发不出请求（buildRequest 会报「还没填 key」），不该占「一次最多试 2 个」的名额，也不该出现在给角色看的来源列表里。
 */
export async function enabledForSearch() {
    // 保险箱模式：公开缓存里只有 hasKey（key 在保险箱里，搜图时 web-image.js 只把 id 交给保险箱）
    try { return (await readAll()).filter(p => !p.off && (p.keyIn === 'none' || !!p.apiKey || (inVault() && p.hasKey === true))); } catch { return []; }
}

/**
 * 「测试」按钮：用关键词 cat 真发一次。draft 是表单里现在的样子（可以还没保存）；key 没填、而且是在改一条已保存的（id）且网站没换 → 用已保存的 key。
 * 不写存储。永远不抛错。
 * @returns {Promise<{ok: true, thumb: string} | {ok: false, reason: string}>}  reason 不含 key
 */
export async function testImgSearch(draft, id, { signal } = {}) {
    if (inVault()) return { ok: false, reason: 'key 加了密码：请点「保存」，在弹出的保险箱框里填 key 并测试' };
    try {
        let d = draft;
        if (id && !(typeof draft?.apiKey === 'string' && draft.apiKey.trim()) && !draft?.clearKey) {
            const old = (await readAll()).find(p => p.id === id);
            const th = templateHost(draft?.url, draft?.keyIn);
            if (old?.apiKey && th.host && th.host === old.host) d = { ...draft, apiKey: old.apiKey };
        }
        const v = validateProvider(d, { needKey: true });
        if (!v.ok) return { ok: false, reason: v.error };
        const r = await fetchProvider(v.provider, TEST_QUERY, { signal });
        return r.thumb ? { ok: true, thumb: r.thumb } : { ok: false, reason: r.reason };
    } catch {
        return { ok: false, reason: '测试出错了' };
    }
}

// ───────────────────────────── 整体备份（只有 ui/backup.js 调） ─────────────────────────────

/** 整体备份要带的列表（【含 key】）。调用方：带 key 就整个文件加密；不加密时用 withKeys: false 的那份 */
export async function exportImgSearchForBackup() {
    return imgSearchForBackup(await readAll());
}

/**
 * 恢复：把备份里的 imgSearch 并进本机（planImgSearchImport：同样的一条只补 key，新的加在最后、先关着）。
 * 恢复流程里调（那时 restoreActive 还是真的，所以跳过 phoneWriteBlocked；patchPhone 仍挡只读 / 停止保存）。永远不抛错。
 * @returns {Promise<{added: number, filled: number, skipped: number, dropped: number, failed?: string}>}
 */
export async function importImgSearchFromBackup(items) {
    let res = { added: 0, filled: 0, skipped: 0, dropped: 0 };
    if (inVault()) {
        // 保险箱模式（第 ② 阶段）：只并入名字 / 模板，key 不恢复（llm-vault.js imgImport 去掉了 apiKey；第 ③ 阶段再对接加密的 key）。没解锁就并不进去
        try { res = await (await vb()).imgImport(items); emit(); return res; }
        catch (e) { return { ...res, failed: String(e?.message ?? e) }; }
    }
    try {
        await mutate(list => {
            const r = planImgSearchImport(items, list, { newId: uid });
            res = { added: r.added, filled: r.filled, skipped: r.skipped, dropped: r.dropped };
            return r.changed ? r.list : null;
        }, { skipGuard: true });
        return res;
    } catch (e) {
        return { ...res, failed: String(e?.message ?? e) };
    }
}
