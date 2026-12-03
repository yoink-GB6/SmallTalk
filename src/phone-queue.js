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
