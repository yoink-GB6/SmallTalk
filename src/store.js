// IndexedDB 上的极简键值封装。数据库 smalltalk，对象仓库 kv，键为字符串（out-of-line）。
// 值使用结构化克隆，所以对象、Blob 都可以直接存。
// 只在函数内部访问 indexedDB，所以在 Node 里 import 不会报错。
//
// ── 写入闸门（2026-12-02，types.js「写入约束」）──
// 同一时间只有一个标签页能写（archive.js 的 Web Lock）。写入权可以被别的页面用 steal 顶走（点了「更新」重新加载出来的页面、
// 用户点「在这里用」）。被顶的页面必须从那一刻起不再发起任何新的写事务，所以闸门放在这一层——所有写（set / del / batch / transact）
// 都在这里开事务，上面各模块各自查 persist.readOnly 只是为了界面提示，漏查也写不进来。两道保险：
//   1. revokeWrites()：被顶时（archive.js 感知到锁被 steal）同步调用。之后任何写在开事务前【同步】被拒（WriterLostError），
//      检查和 db.transaction() 之间没有 await；还在进行中的写事务一并 abort（IndexedDB 事务是原子的：要么整个生效、要么整个不生效）。
//   2. 写者令牌（键 'writer'）：锁被 steal 的通知是跨进程异步到的，到之前旧页面还可能开新的写事务。所以抢锁的页面拿到锁后
//      先在一个事务里把自己的令牌写进 'writer'；每个写事务第一步读 'writer'，有值而且不是自己的令牌 = 写入权已经不在自己手里：
//      中止这个事务（什么都不写）并调 revokeWrites。IndexedDB 里作用域重叠的读写事务按创建顺序串行，所以：
//      旧页面在令牌写入之前开的事务 → 先提交，新页面之后的读看得到它；之后开的 → 读到别人的令牌，整个中止。
//      'writer' 平时不存在（没人 steal 过就不写，存储形状不变）；正常拿到锁时如果有旧的就换成自己的（claimWriter）。

// ── 卡目录（2026-12，types.js「卡头像缩略图」）──
// 写 / 删 'card:<id>' 时，同一个事务里顺手写 / 删派生的 'cardlist:<id>'（名字、时间、头像指纹）和 'thumb:<id>'（小头像）：
// 列表只读这两个小记录，不用把带原图的整条卡记录读出来。放在这一层是因为卡记录有十几处写入口（导入、写卡、恢复备份、酒馆 zip、说明书卡换新……），
// 放在这里一处管住、而且和卡记录同一个事务，不会对不上。派生写入【不】通知监听方（镜像不该看到它们）。
import { derivedCardOps } from './card-thumb.js';

const DB_NAME = 'smalltalk';
const STORE = 'kv';
/** 写者令牌的键（见文件头第 2 条；data-inventory.js STORE_KEYS.writer） */
export const WRITER_KEY = 'writer';

let dbPromise = null;

/** 懒打开数据库，只打开一次，之后复用同一个 Promise。 */
function openDb() {
    if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(STORE);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => {
                dbPromise = null; // 失败后允许下次重试
                reject(req.error);
            };
        });
    }
    return dbPromise;
}

// ───────────────────────────── 写入闸门 ─────────────────────────────

/** 写入权被顶走后，所有写都以它拒绝（调用方可以按 name 认出来，不当成「保存失败」报错） */
export class WriterLostError extends Error {
    constructor(msg = '写入权已经在另一个页面：这里是只读的，没有写') { super(msg); this.name = 'WriterLostError'; }
}
export const isWriterLost = e => e?.name === 'WriterLostError';

let revoked = false;
let token = null;          // 这个页面的写者令牌（claimWriter 设）
let onRevoked = null;      // archive.js 登记：写入权丢了（锁被顶 / 令牌对不上）时把页面切成只读
const live = new Set();    // 还在进行中的写事务（revokeWrites 时 abort）

/** archive.js 登记「写入权丢了」的回调（只留一个） */
export function setOnWritesRevoked(fn) { onRevoked = fn; }

/**
 * 写入权丢了：从这一刻起拒绝一切新的写事务，进行中的写事务全部 abort。同步执行、可重复调用。
 * @param {string} [why]
 */
export function revokeWrites(why = 'stolen') {
    if (revoked) return;
    revoked = true;
    for (const tx of live) { try { tx.abort(); } catch { /* 已经提交 / 中止了 */ } }
    live.clear();
    try { onRevoked?.(why); } catch (e) { console.error(e); }
}

/** 开一个写事务：闸门在这里同步检查，和 db.transaction() 之间没有 await */
function openWriteTx(db) {
    if (revoked) throw new WriterLostError();
    const tx = db.transaction(STORE, 'readwrite');
    live.add(tx);
    const done = () => live.delete(tx);
    tx.addEventListener('complete', done);
    tx.addEventListener('abort', done);
    return tx;
}

/**
 * 写事务的第一步：核对写者令牌（见文件头第 2 条）。对得上（或 'writer' 不存在）才调 then()；对不上 = 中止事务、revokeWrites。
 * @returns {{fenced: () => boolean}} fenced()：这个事务是不是因为令牌对不上被中止的（reject 时换成 WriterLostError）
 */
function fence(tx, os, then) {
    let bad = false;
    const r = os.get(WRITER_KEY);
    r.onsuccess = () => {
        const v = r.result;
        if (v !== undefined && v !== token) {
            bad = true;
            try { tx.abort(); } catch { /* 已经中止 */ }
            queueMicrotask(() => revokeWrites('fenced'));
            return;
        }
        then();
    };
    return { fenced: () => bad || revoked };
}

/**
 * 拿到写入锁之后调（archive.js）：记下自己的令牌；steal = true（顶走了别人）时一定写进 'writer'，
 * 否则只在 'writer' 里有旧值（以前有人 steal 过）时换成自己的。完成后才返回：之后的读一定排在它后面。
 * @param {string} t
 * @param {{steal?: boolean}} [o]
 */
export async function claimWriter(t, { steal = false } = {}) {
    token = t;
    const db = await openDb();
    if (revoked) throw new WriterLostError();
    await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');   // 这一笔本身不过闸门的令牌核对：它就是来换令牌的
        const os = tx.objectStore(STORE);
        const r = os.get(WRITER_KEY);
        r.onsuccess = () => { if (steal || (r.result !== undefined && r.result !== t)) os.put(t, WRITER_KEY); };
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('事务被中止'));
    });
}

// ───────────────────────────── 变更通知（2026-12-08，镜像文件夹用；types.js「镜像文件夹」） ─────────────────────────────
// 写事务【提交之后】把这次写 / 删了哪些键告诉登记的监听方（只有一个：ui/mirror.js）。只加通知，不改写入语义：
//   · 在 tx.oncomplete 里、resolve 之后，用 queueMicrotask 调监听方——写入方的 await 先拿到结果，监听方晚一拍；
//   · 监听方抛错被吞掉（只记一句），绝不冒到写入方；没有监听方时什么都不做。中止 / 失败的事务不通知。

let onChanged = null;
/** 登记「这些键刚写进去了」的监听方（只留一个；传 null 取消） */
export function setOnStoreChanged(fn) { onChanged = typeof fn === 'function' ? fn : null; }
// 另一个只管「卡记录写进去了」的监听方（ui/card-thumbs.js：该给这几张卡补小头像了）。和上面那个互不影响，镜像没开也照常通知
let onCardsWritten = null;
export function setOnCardsWritten(fn) { onCardsWritten = typeof fn === 'function' ? fn : null; }
function notifyChanged(ops) {
    const cw = onCardsWritten;
    if (cw) {
        const ids = ops.filter(op => 'set' in op && op.set.startsWith('card:')).map(op => op.set.slice(5));
        if (ids.length) queueMicrotask(() => { try { cw(ids); } catch (e) { console.warn('卡写入通知的监听方出错（不影响写入）', e?.message ?? e); } });
    }
    const fn = onChanged;
    if (!fn || !ops.length) return;
    const keys = ops.map(op => ('set' in op ? op.set : op.del));
    queueMicrotask(() => { try { fn(keys); } catch (e) { console.warn('存储变更通知的监听方出错（不影响写入）', e?.message ?? e); } });
}

// ───────────────────────────── 读写 ─────────────────────────────

/**
 * 写：一个事务里先核对令牌，再执行 ops（同 batch 的格式）。
 * @param {Array<{set: string, value: any} | {del: string}>} ops
 */
async function write(ops) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
        let tx;
        try { tx = openWriteTx(db); } catch (e) { reject(e); return; }
        const os = tx.objectStore(STORE);
        let f = null;
        tx.oncomplete = () => { resolve(); notifyChanged(ops); };
        tx.onerror = tx.onabort = () => reject(f?.fenced() ? new WriterLostError() : (tx.error ?? new Error('事务被中止')));
        f = fence(tx, os, () => {
            try {
                for (const op of [...ops, ...derivedCardOps(ops)]) {
                    if ('set' in op) os.put(op.value, op.set);
                    else os.delete(op.del);
                }
            } catch (e) {
                // put 同步抛错（比如值不能结构化克隆）：中止整个事务，前面已经排进去的写也一起作废
                try { tx.abort(); } catch { /* 已经中止 */ }
                reject(e);
            }
        });
    });
}

/** 只读：一个事务里执行一次请求，事务完成后返回 result */
async function read(fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('事务被中止'));
    });
}

/** 写入权丢了之后的 transact：readonly 事务里读，fn 要写就中止（见 store.transact） */
function readOnlyTransact(db, keys, fn) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const os = tx.objectStore(STORE);
        let failed = null;
        tx.oncomplete = () => (failed ? reject(failed) : resolve(false));
        tx.onerror = tx.onabort = () => reject(failed ?? tx.error ?? new Error('事务被中止'));
        const values = new Array(keys.length);
        let left = keys.length;
        const done = () => {
            try {
                const ops = fn(values) ?? [];
                if (ops.length) { failed = new WriterLostError(); try { tx.abort(); } catch { /* 已经中止 */ } }
            } catch (e) { failed = e; try { tx.abort(); } catch { /* 已经中止 */ } }
        };
        if (!left) return done();
        keys.forEach((k, i) => { os.get(k).onsuccess = (e) => { values[i] = e.target.result; if (--left === 0) done(); }; });
    });
}

export const store = {
    /** @returns {Promise<any>} 不存在返回 undefined */
    get: (key) => read((os) => os.get(key)),
    /**
     * 一个只读事务里读多个键（比逐个 get 各开一个事务快：画列表时几十张卡 × 两个小记录）。
     * @param {string[]} keys
     * @returns {Promise<any[]>} 和 keys 同序，不存在的是 undefined
     */
    getMany: async (keys) => {
        if (!keys.length) return [];
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readonly');
            const os = tx.objectStore(STORE);
            const reqs = keys.map((k) => os.get(k));
            tx.oncomplete = () => resolve(reqs.map((r) => r.result));
            tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('事务被中止'));
        });
    },
    /** @returns {Promise<void>} */
    set: (key, value) => write([{ set: key, value }]),
    /** @returns {Promise<void>} */
    del: (key) => write([{ del: key }]),
    /**
     * 在【同一个事务】里执行多个写 / 删：要么全部生效，要么（任何一步出错）全部不生效。
     * 存档层用它保证「卡、存档、全局、meta」不会只写进去一半。
     * @param {Array<{set: string, value: any} | {del: string}>} ops
     * @returns {Promise<void>}
     */
    batch: async (ops) => {
        if (!ops.length) return;
        await write(ops);
    },
    /**
     * 读-改-写放在同一个事务里：先读出 keys 的当前值，交给 fn，fn 返回要执行的写 / 删（同 batch 的格式）。
     * 读和写之间别的事务插不进来。用于「给某个不在内存里的存档补一条记忆」：
     * 存档已经被删掉时 fn 读到 undefined，返回 []，就不会把它写回来。
     * 写入权丢了之后：改用 readonly 事务照常读（只读用途的调用方——整体备份的快照等——照常能用），fn 一旦要写就中止、以 WriterLostError 拒绝。
     * @param {string[]} keys
     * @param {(values: any[]) => Array<{set: string, value: any} | {del: string}>} fn
     * @returns {Promise<boolean>} 是否写了东西
     */
    transact: async (keys, fn) => {
        const db = await openDb();
        if (revoked) return readOnlyTransact(db, keys, fn);
        return new Promise((resolve, reject) => {
            let tx;
            try { tx = openWriteTx(db); } catch (e) { reject(e); return; }
            const os = tx.objectStore(STORE);
            let wrote = false, f = null, written = [];
            tx.oncomplete = () => { resolve(wrote); notifyChanged(written); };
            tx.onerror = tx.onabort = () => reject(f?.fenced() ? new WriterLostError() : (tx.error ?? new Error('事务被中止')));
            f = fence(tx, os, () => {
                const values = new Array(keys.length);
                let left = keys.length;
                const done = () => {
                    try {
                        const ops = fn(values) ?? [];
                        for (const op of [...ops, ...derivedCardOps(ops)]) ('set' in op ? os.put(op.value, op.set) : os.delete(op.del));
                        wrote = ops.length > 0;
                        written = ops;
                    } catch (e) {
                        try { tx.abort(); } catch { /* 已经中止 */ }
                        reject(e);
                    }
                };
                if (!left) return done();
                keys.forEach((k, i) => { os.get(k).onsuccess = (e) => { values[i] = e.target.result; if (--left === 0) done(); }; });
            });
        });
    },
    /** @returns {Promise<string[]>} 以 prefix 开头的所有键 */
    keys: async (prefix = '') => {
        const all = await read((os) => os.getAllKeys());
        return all.filter((k) => String(k).startsWith(prefix));
    },
};
