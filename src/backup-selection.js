// 整体备份里的「正在用的接口 + 模型」（2026-12-03）。纯函数，不碰 DOM / IndexedDB，Node 里可测；读写存储在 src/ui/backup.js。
//
// 为什么要它：网页版的接口列表和 key 进整体备份，但「用哪个接口 + 哪个模型」是当前选择、不进备份，
// 恢复到新浏览器后显示「还没选接口」，每次都要重新选。所以备份里另记一小块，恢复时只给【还空着的】那几处补上。
//
// 备份对象顶层的 selection 字段（可选；旧备份没有，旧版本页面读到会忽略）：
//   { chat?: {baseUrl, model}, memory?: {baseUrl, model}, phone?: {baseUrl, model} }
//     chat   = RP 聊天用的（global.chatModel）
//     memory = 外置记忆压缩用的（global.memory.modelRef）
//     phone  = 手机 Chat 用的（'phone' 记录的 modelRef；没有 modelRef = 跟着 RP 走，这时不写）
//   baseUrl：规范化后的接口地址（openai-shared.js normalizeBaseUrl），和 backup.js planEndpointImport 判「同一个接口」用的是同一个东西；
//   model：模型名（非空，≤ LIMITS.model）。
//   【不记接口 id】（恢复时 id 会变）；【绝不含 key】（这里只有地址和模型名，形状里根本没有放 key 的位置）。
//
// 导出（selectionForBackup）：只在备份里带了接口列表（endpoints）、并且是网页版时写（本地版的接口在服务端，不写）。
//   某一处没选 / 指向命令行类内置接口 / 指向已不存在的接口 / 模型名为空 / 地址不在这次导出的接口列表里 → 那一处不写；三处都不写 = 不写这个字段。
// 恢复（planSelectionFill）：接口合并完之后，按地址找本机现在的接口（刚恢复进来的或原本就有同地址的），
//   只有本机这一处「还没选」时才填（接口 id + 模型名）：
//     chat / memory：没有引用、引用形状不对、或引用指向的接口 id 不在本机现在的接口列表里
//       （网页版的接口列表里没有内置接口，所以默认引用 {endpoint: 'claude-code'} = 网页版里显示的「还没选接口」，也算还没选；
//        本地版的列表里有内置接口，默认引用算「已经选好」，不动）；
//     phone：备份里手机那处确实有记录，且本机的 'phone' 记录没有 modelRef（或 modelRef 指向的接口不在了）。
//   本机已经选好且有效的一律不动；对不上地址的不填、不报错。
//   【只指到能用（有 key）的接口上】（2026-12-09）：同地址的接口都没有 key（恢复的是不带 key 的备份）→ 不填，记进 waiting，
//   界面说一句「填好 key 再到预设页顶部选」。否则选择器里会是「接口未就绪」+ 备份里的模型名，像「接口没恢复、模型却来了」。
//   本机有好几个同地址、有 key 的接口：按列表顺序第一个。
//   坏数据（不是对象、字段类型不对、超长）在 cleanBackupSelection 里丢掉，不让恢复失败。

import { normalizeBaseUrl, LIMITS, isBuiltinId, CLI_TYPES } from './openai-shared.js';

export const SELECTION_SLOTS = Object.freeze(['chat', 'memory', 'phone']);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isBuiltinEp = e => isObj(e) && (isBuiltinId(e.id) || CLI_TYPES.includes(e.type));

/** 地址 → 规范化后的字符串；不合法 / 空 / 超长 = null */
function normUrl(u) {
    if (typeof u !== 'string' || !u || u.length > LIMITS.baseUrl + 1) return null;
    try {
        const s = normalizeBaseUrl(u);
        return s && s.length <= LIMITS.baseUrl ? s : null;
    } catch { return null; }
}

/** 模型名：去首尾空白后非空、不超长；否则 null */
function cleanModel(m) {
    if (typeof m !== 'string') return null;
    const v = m.trim();
    return v && v.length <= LIMITS.model ? v : null;
}

/** 一处：{baseUrl, model} 规范化；不行返回 null。只取这两个字段，别的（哪怕叫 apiKey）一律不要 */
function cleanSlot(v) {
    if (!isObj(v)) return null;
    const baseUrl = normUrl(v.baseUrl), model = cleanModel(v.model);
    return baseUrl && model ? { baseUrl, model } : null;
}

/**
 * 备份里的 selection → 干净的对象（只留三处里形状对的；一处都没有 = null）。parseBackup 用它，坏的整个丢掉，不拒绝文件。
 * @param {any} raw
 * @returns {{chat?: {baseUrl: string, model: string}, memory?: {baseUrl: string, model: string}, phone?: {baseUrl: string, model: string}}|null}
 */
export function cleanBackupSelection(raw) {
    if (!isObj(raw)) return null;
    const out = {};
    for (const k of SELECTION_SLOTS) {
        const s = cleanSlot(raw[k]);
        if (s) out[k] = s;
    }
    return Object.keys(out).length ? out : null;
}

/**
 * 导出：三个引用 → 备份里的 selection（null = 不写）。
 * @param {{chat?: any, memory?: any, phone?: any}} refs   ModelRef {endpoint: 接口 id, model}（没有 / 坏的 = 那一处没选）
 * @param {Object[]} endpoints   本机现在的接口（PublicEndpoint[]：有 id、baseUrl，没有 key）
 * @param {Object[]} exported    这次写进备份的接口列表（backup.js endpointsForExport 的结果）：地址不在里面的那一处不写
 */
export function selectionForBackup(refs, endpoints, exported) {
    const inBackup = new Set((Array.isArray(exported) ? exported : []).map(e => normUrl(e?.baseUrl)).filter(Boolean));
    if (!inBackup.size) return null;
    const list = Array.isArray(endpoints) ? endpoints : [];
    const out = {};
    for (const k of SELECTION_SLOTS) {
        const ref = refs?.[k];
        if (!isObj(ref) || typeof ref.endpoint !== 'string' || isBuiltinId(ref.endpoint)) continue;
        const ep = list.find(e => isObj(e) && e.id === ref.endpoint);
        if (!ep || isBuiltinEp(ep)) continue;
        const s = cleanSlot({ baseUrl: ep.baseUrl, model: ref.model });
        if (s && inBackup.has(s.baseUrl)) out[k] = s;
    }
    return Object.keys(out).length ? out : null;
}

/**
 * global 里没有 / 形状不对的引用 = 读档时会补成的默认引用（state.js migrateModelRefs：endpoint 一律是 claude-code）。
 * 刚恢复到空浏览器时存储里的 global 就没有这两个键（它们不进备份）：按默认引用判，本地版（列表里有 Claude Code）才不会被当成「还没选」
 */
const orDefault = ref => (isObj(ref) && typeof ref.endpoint === 'string' ? ref : { endpoint: 'claude-code', model: '' });

/** 本机的引用现在有没有效：形状对、接口 id 在本机现在的接口列表里 */
const refValid = (ref, ids) => isObj(ref) && typeof ref.endpoint === 'string' && ids.has(ref.endpoint);

/**
 * 接口现在能不能直接用：有 key（PublicEndpoint 的 ready = 地址和 key 都有；老形状没有 ready 时看 hasKey）。
 * 2026-12-09（用户真机反馈「接口没加上，模型名却跟过来了」）：恢复不带 key 的备份（一键备份、「这次不带 key」、
 * 完整备份里取消了「带上 API key」）时，接口是建出来了但没有 key，以前照样把聊天 / 手机指过去——
 * 选择器里就是「接口未就绪」+ 备份里的模型名，看上去像「接口没恢复、模型却来了」。所以只指到能用的接口上。
 */
const usable = e => (typeof e.ready === 'boolean' ? e.ready : e.hasKey === true);

/** 按地址找本机【能用的】接口 id（按列表顺序第一个）；没有 = null */
function idByUrl(list, baseUrl) {
    return sameUrl(list, baseUrl).find(usable)?.id ?? null;
}

/** 本机地址相同的接口（不含内置的） */
function sameUrl(list, baseUrl) {
    return list.filter(e => isObj(e) && !isBuiltinEp(e) && typeof e.id === 'string' && normUrl(e.baseUrl) === baseUrl);
}

/**
 * 恢复：要不要、怎么给本机补上引用。纯函数，不改输入。
 * @param {any} sel        备份里的 selection（这里再清洗一遍）
 * @param {{global: any, phone: any}} local   存储里现在的 'global' 和 'phone' 记录（事务里现读的）
 * @param {Object[]} endpoints   本机现在的接口（接口合并之后重读的 PublicEndpoint[]）
 * @returns {{global: Object|null, phone: Object|null, filled: string[], waiting: string[]}}
 *          global / phone：要写回的新记录（null = 不写）；filled：补上了哪几处（SELECTION_SLOTS 里的名字）；
 *          waiting：本该补、地址也对上了，但同地址的接口都没有 key，所以没补的那几处
 */
export function planSelectionFill(sel, local, endpoints) {
    const s = cleanBackupSelection(sel);
    const none = { global: null, phone: null, filled: [], waiting: [] };
    if (!s) return none;
    const list = Array.isArray(endpoints) ? endpoints : [];
    const ids = new Set(list.filter(isObj).map(e => e.id).filter(id => typeof id === 'string'));
    const filled = [], waiting = [];
    // 这一处空着、地址也对上了本机的接口，但那些接口都没有 key：不填，记进 waiting（界面据此说一句「填好 key 再选」）
    const pick = (slot, baseUrl) => {
        const id = idByUrl(list, baseUrl);
        if (!id && sameUrl(list, baseUrl).length) waiting.push(slot);
        return id;
    };
    let global = null, phone = null;
    const g = local?.global;
    // global 不存在 / 不是对象：不凭空造一条（读档时会补默认值，那时再让用户自己选）
    if (isObj(g)) {
        if (s.chat && !refValid(orDefault(g.chatModel), ids)) {
            const id = pick('chat', s.chat.baseUrl);
            if (id) { global = { ...g, chatModel: { endpoint: id, model: s.chat.model } }; filled.push('chat'); }
        }
        if (s.memory && isObj(g.memory) && !refValid(orDefault(g.memory.modelRef), ids)) {
            const id = pick('memory', s.memory.baseUrl);
            if (id) { global = { ...(global ?? g), memory: { ...g.memory, modelRef: { endpoint: id, model: s.memory.model } } }; filled.push('memory'); }
        }
    }
    if (s.phone) {
        const rec = local?.phone;
        // 没有 'phone' 记录也可以补：新建一条只有 modelRef 的（和 phone-store.js setPhoneModelRef 第一次写时的形状一样）
        if (rec === undefined || rec === null || isObj(rec)) {
            const cur = isObj(rec) ? rec.modelRef : undefined;
            // 没有 modelRef = 「跟着 RP 的模型」，是有效的选择：只有 RP 那处自己也还没选时才算空着（否则会把手机从 RP 的接口——
            // 本地版里是订阅的 Claude Code——悄悄换到备份里那个付费接口，主动消息之类的自动请求跟着改道）。
            // 有 modelRef 但指向不在了的接口：照补
            const following = !isObj(cur);
            const rpUnset = !refValid(orDefault(isObj(g) ? g.chatModel : undefined), ids);
            if (following ? rpUnset : !refValid(cur, ids)) {
                const id = pick('phone', s.phone.baseUrl);
                if (id) { phone = { ...(isObj(rec) ? rec : { v: 1 }), modelRef: { endpoint: id, model: s.phone.model } }; filled.push('phone'); }
            }
        }
    }
    return { global, phone, filled, waiting };
}
