// 手机 Chat 的「发送排队」（2026-12-03，docs/NOTES.md「手机：发送排队」）的纯逻辑：一个只在内存里的先进先出队列，元素是会话 id。
//
// 为什么要排：整个手机同一时间只有一个请求（phone-gen.js phoneGen.busy）。以前别处正忙时用户点发送会被拦下；
// 现在用户的气泡照常立刻写进会话，这个会话的「回复请求」排进这里，等手机空下来由 chat-room.js 按顺序一个一个发。
// 规矩（这里只管前两条，其余在 chat-room.js）：
//   - 每个会话最多一项：同一个会话排队期间连发几条 = 一项，轮到它时按那一刻会话里的全部内容拼一次提示、发一次请求；
//   - 先进先出；
//   - 只在内存里：刷新 / 关页面就没了，不补发（不然等于用户不在时自动花额度）。
// 不 import 任何东西，Node 里能直接单测（test/phone-queue.test.mjs）。

/**
 * @returns {{add: (id: string) => boolean, has: (id: string) => boolean, peek: () => string|null, take: (id: string) => boolean,
 *            clear: () => number, size: () => number, list: () => string[]}}
 *   add：排进去（已经在排 / id 是空的 = 不动，返回 false）；take：拿掉这一项（不在 = false）；clear：全清，返回清掉了几项
 */
export function createReplyQueue() {
    const ids = [];
    return {
        add(id) {
            if (typeof id !== 'string' || !id || ids.includes(id)) return false;
            ids.push(id);
            return true;
        },
        has: id => ids.includes(id),
        peek: () => ids[0] ?? null,
        take(id) {
            const i = ids.indexOf(id);
            if (i < 0) return false;
            ids.splice(i, 1);
            return true;
        },
        clear() { const n = ids.length; ids.length = 0; return n; },
        size: () => ids.length,
        list: () => ids.slice(),
    };
}
