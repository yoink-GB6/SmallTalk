// 手机 Chat 的「发送排队」（2026-12-03，docs/NOTES.md「手机：发送排队」）的纯逻辑：一个只在内存里的先进先出队列，元素是会话 id（每项可带一个说明 item）。
//
// 为什么要排：整个手机同一时间只有一个请求（phone-gen.js phoneGen.busy）。以前别处正忙时用户点发送会被拦下；
// 现在用户的气泡照常立刻写进会话，这个会话的「回复请求」排进这里，等手机空下来由 chat-room.js 按顺序一个一个发。
// 规矩（这里只管前三条，其余在 chat-room.js）：
//   - 每个会话最多一项：同一个会话排队期间连发几条 = 一项，轮到它时按那一刻会话里的全部内容拼一次提示、发一次请求；
//   - 先进先出；
//   - 项的说明 item：{regenerate?: true, batch?: string[]}——重新生成（↻ / 带替换的重试）排进来的带 regenerate 和点下去那一刻最后一批的消息 id（batch，轮到时核对）。
//     已经排着重新生成、又来一个普通回复（用户发了新消息）→ 降级成普通项（mergeQueueItem：旧批不再是最后一批，不该被换掉；仍然只发一次）；
//     已经排着普通回复、又来重新生成 → 不动（普通的那次本来就会接着回）；同种的 → 不动（连点几次 = 一项）。
//   - 只在内存里：刷新 / 关页面就没了，不补发（不然等于用户不在时自动花额度）。
// 不 import 任何东西，Node 里能直接单测（test/phone-queue.test.mjs）。
//
// 本会话自己正在回复时也能发（2026-12-03 第二版，没有「停止」了）：在途的那次请求看不到用户后发的消息，它的回复写在这些消息【后面】
// （phone-store.js appendReply 接在末尾，时间走 paceFloor）。所以「哪些用户消息已经被回过」不能再按「后面有没有 assistant」看，见 freshUserMessages。

/**
 * 还没被角色回过的用户消息（按会话里的顺序；发图片「模型只看一次」、发网址「只附在那一次请求里」都按它判断）。
 * 规矩：一条用户消息算「回过了」= 它后面有一批回复、而且那批回复的请求【看到了】它。
 *   回复气泡上可选的 unseen（PhoneMessage.unseen，string[]）= 这批回复的请求发出去之后、写回之前用户新写进会话的消息 id（请求里没有它们）；
 *   没有 unseen（绝大多数，老数据也是）= 它前面的全都看到了——和以前「后面有 assistant 就算回过」完全一样。
 * 从末尾往前走：还没碰到回复 → 用户消息都算新的；碰到一个回复气泡 → 只有在它（以及它后面所有回复气泡）的 unseen 里的才还算新的（取交集），交集空了就停。
 * system 行不算回复也不打断。重新生成时调用方先把要替换的那批去掉（phone-data.js withoutMessageIds），被它回过的又算新的（同以前）。
 * @param {{id?: string, role: string, unseen?: string[]}[]} messages
 * @returns {Object[]} 消息对象本身（不是副本），按原顺序
 */
export function freshUserMessages(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const out = [];
    let allow = null;   // null = 后面还没有回复
    for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m?.letter) continue;   // Alter 收到的信（2027-01-02）不是回复：它前面没回过的话仍算新的
        if (m?.role === 'assistant') {
            const u = Array.isArray(m.unseen) ? m.unseen : [];
            allow = new Set(allow === null ? u : u.filter(x => allow.has(x)));
            if (!allow.size) break;
        } else if (m?.role === 'user' && (allow === null || (typeof m.id === 'string' && allow.has(m.id)))) out.unshift(m);
    }
    return out;
}

/**
 * 回复写回时（phone-store.js appendReply 的事务里，按现读的会话）：哪些用户消息是请求发出去之后才写进来的 = 新气泡的 unseen。
 * seen = 请求拼提示时会话里的消息 id。没有 = []（不写字段，存储形状不变）。
 * @param {{id: string, role: string}[]} messages   现读的会话消息
 * @param {Set<string>|null} seen
 * @returns {string[]}
 */
export function unseenUserIds(messages, seen) {
    if (!(seen instanceof Set) || !Array.isArray(messages)) return [];
    return messages.filter(m => m?.role === 'user' && typeof m.id === 'string' && !seen.has(m.id)).map(m => m.id);
}

/**
 * 同一个会话已经有一项时，再来一项怎么合（纯函数）：返回合并后的说明。普通（没有 regenerate）优先。
 * @param {{regenerate?: boolean, batch?: string[]}} old
 * @param {{regenerate?: boolean, batch?: string[]}} incoming
 */
export function mergeQueueItem(old, incoming) {
    if (old?.regenerate && !incoming?.regenerate) return {};
    return old ?? {};
}

/**
 * @returns {{add: (id: string, item?: Object) => 'added'|'downgraded'|false, has: (id: string) => boolean, item: (id: string) => Object|null,
 *            peek: () => string|null, take: (id: string) => boolean, clear: () => number, size: () => number, list: () => string[]}}
 *   add：排进去（id 是空的 = 不动返回 false；已经在排 = 按 mergeQueueItem 合：降级了返回 'downgraded'，否则 false）；
 *   item：这一项的说明（副本；不在 = null）；take：拿掉这一项（不在 = false）；clear：全清，返回清掉了几项
 */
export function createReplyQueue() {
    const ids = [];
    const items = new Map();
    const copy = it => ({ ...it, ...(it.batch ? { batch: it.batch.slice() } : {}) });
    return {
        add(id, item = {}) {
            if (typeof id !== 'string' || !id) return false;
            const clean = item?.regenerate ? { regenerate: true, batch: Array.isArray(item.batch) ? item.batch.slice() : [] } : {};
            if (ids.includes(id)) {
                const old = items.get(id);
                const merged = mergeQueueItem(old, clean);
                if (merged === old) return false;
                items.set(id, merged);
                return 'downgraded';
            }
            ids.push(id);
            items.set(id, clean);
            return 'added';
        },
        has: id => ids.includes(id),
        item: id => (items.has(id) ? copy(items.get(id)) : null),
        peek: () => ids[0] ?? null,
        take(id) {
            const i = ids.indexOf(id);
            if (i < 0) return false;
            ids.splice(i, 1);
            items.delete(id);
            return true;
        },
        clear() { const n = ids.length; ids.length = 0; items.clear(); return n; },
        size: () => ids.length,
        list: () => ids.slice(),
    };
}
