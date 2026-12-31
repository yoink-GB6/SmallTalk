// 多卡多存档：启动（写入锁、v1 → v2 迁移）、切换卡 / 存档、新建 / 改名 / 删除、导入导出酒馆 .jsonl，以及它们的界面。
// 存储的分层和 state 的对应关系见 state.js 开头；这里只管「state 现在指向哪条记录」。
//
// 不变式：
//   1. 同一个浏览器里同时只有一个标签页能写（Web Locks）。拿不到锁的标签页只读，锁空出来后自己刷新接手。
//   2. 任何会让 state 换成另一张卡 / 另一个存档的操作，都先 flushNow()——
//      不然最后 400 ms 里打的字要么丢了，要么被写进切换后的那条记录。
//   3. state 一换，旧存档的 DOM 和前端卡 iframe 就在同一个同步块里拆掉（state.js applyCardChat → onSwap），
//      旧楼层上的按钮、旧 iframe 的调用碰不到新存档。

import { store, claimWriter, revokeWrites, setOnWritesRevoked } from '../store.js';
import { listCardEntries, setCardRecProvider, scheduleThumbs } from './card-thumbs.js';
import { takeStealMark, canTakeOver, takeOverButton } from './writer-takeover.js';   // 只导入 dom.js，没有循环
import {
    migrateV1, fingerprint, normalizeCard, cardKey, chatKey, chatPrefix, indexKey, buildIndex, isPristineGlobal,
    V1_BACKUP_KEY, SCHEMA_VERSION, uniquePresetName,
} from '../migrate.js';
import { unmountMessage } from '../render.js';
import { parseChatFile, serializeChatFile, legacyHiddenFloors, selectSwipe } from '../chatfile.js';
import { setHidden, invalidateBeforeTruncate, invalidateTurnAt } from '../memory-fold.js';
import { $, h, toast, uid, download } from './dom.js';
import { confirmBox, promptBox, askChoice } from './dialog.js';   // 页内确认框 / 输入框（叶子模块，代替原生 confirm / prompt）
import {
    state, ui, card, persist, save, flushNow, applyGlobal, applyCardChat, applyIndex, markMetaSaved, ensureCardRecord, personaNotice,
    newChatRecord, queueDelete, STOPPED_TEXT, globalWriteOp, editChatHighlights, restoreChatHighlights, writeStoredHighlights, readOnlyText,
    loseWriteAccess, draftPristine,
} from './state.js';
import { unbindCardFromBooks } from '../books.js';
import { startChat, scrollChatToEnd } from './chat.js';
import { noteChatOpened, emitTavernEvent, forgetTrust } from './script-host.js';   // 循环依赖：只在函数体里调用（酒馆事件：CHAT_CHANGED / CHAT_CREATED / CHAT_DELETED，见 script-host.js syncEpoch）
import { renderAll } from './shell.js';
import { invalidateArchiveTab } from './tab-archive.js';
import { askRegexFate, moveAndFlush, undoMove, refreshRegexViews, moveSummary } from './regex-delete.js';
import { enabledScripts } from '../regex-move.js';
import { cardScripts } from '../scripts.js';
import { restoreActive } from './backup.js';   // 循环依赖（backup.js 导入本文件）：只在函数体里调用
import { cardVarsKey } from '../cardvars.js';
import { cardBgKey } from '../cardbg.js';
import { blankCard, uniqueCardName, isPristineBlank, BLANK_CARD_NAME } from '../card-writer.js';
import { sessionsUsingCard } from './phone/phone-store.js';   // 循环依赖（phone-store.js 经 backup.js 间接导入本文件）：只在函数体里调用

// ───────────────────────────── 读列表 ─────────────────────────────

async function getAll(keys) {
    return (await Promise.all(keys.map(k => store.get(k)))).filter(Boolean);
}

/**
 * 所有卡：[{id, name, avatar, sig, createdAt, usedAt, chatCount}]，最近用过的在前。
 * 只给【列表】用：avatar 是列表用的小头像（还没生成时才是原图），要清晰原图的地方自己读卡记录（store.get(cardKey(id))）。
 * 读的是卡目录项 + 小头像两个小记录，不读整条卡记录（card-thumbs.js；types.js「卡头像缩略图」）。sig = 头像指纹（displayAvatar 用）。
 */
export async function listCards() {
    const all = await store.keys('');   // 键名只读一遍（每次 getAllKeys 都要扫整个库）
    const chatKeys = all.filter(k => k.startsWith('chat:'));
    const entries = await listCardEntries(all);
    return entries.map(r => ({
        ...r, chatCount: chatKeys.filter(k => k.startsWith(chatPrefix(r.id))).length,
    })).sort((a, b) => String(b.usedAt).localeCompare(String(a.usedAt)));
}

/**
 * 读某张卡的存档目录。目录丢了（第一版写的数据没有目录）或者和实际的存档键对不上，就从存档重建一次
 * （这时才把每个存档整条读一遍），fresh = true 表示重建出来的还没写回去（下次保存时写）。
 */
async function loadIndex(cardId) {
    const prefix = chatPrefix(cardId);
    const [idx, keys] = await Promise.all([store.get(indexKey(cardId)), store.keys(prefix)]);
    const ids = keys.map(k => k.slice(prefix.length)).sort();
    if (idx?.cardId === cardId && idx.chats && JSON.stringify(Object.keys(idx.chats).sort()) === JSON.stringify(ids)) {
        return { index: idx, fresh: false };
    }
    return { index: buildIndex(cardId, await getAll(keys)), fresh: true };
}

/** 目录里的存档，最近更新的在前：[{id, name, count, updatedAt, createdAt}] */
const indexList = index => Object.entries(index?.chats ?? {}).map(([id, e]) => ({ id, ...e }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

/** 某张卡的存档列表（读它的目录，不读存档整条记录），最近更新的在前 */
export async function cardChats(cardId) {
    return indexList((await loadIndex(cardId)).index);
}

/**
 * 当前卡的存档列表：用内存里的目录，当前存档的楼数 / 名字 / 时间用 state 里的（它们随时在变，目录要等下次保存才更新）。
 * 草稿（persist.draft，还没存档的新对话）不在里面：它还不是存档
 */
export function liveChats() {
    const items = indexList(persist.index).filter(c => c.id !== persist.chatId);
    if (persist.chatId && !persist.draft) {
        const hl = persist.chatMeta?.highlights?.length ?? 0;   // 划线条数（同 migrate.js indexEntry：有才写）
        items.push({ id: persist.chatId, name: persist.chatMeta?.name ?? '新对话', count: state.chat.length,
            updatedAt: persist.chatMeta?.updatedAt ?? '', createdAt: persist.chatMeta?.createdAt ?? '', ...(hl ? { hl } : {}) });
    }
    return items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

// ───────────────────────────── 写入锁（同时只允许一个标签页写） ─────────────────────────────
// 两个标签页各自拿着一份 state 往同一个库里写，会互相覆盖（删掉的存档被写回来、刚导入的预设被旧的全局层盖掉……）。
// 所以整个页面生命周期里拿着一把排他锁；拿不到的标签页只读。
//
// 锁空出来（另一个标签页关了 / 刷新了）后，只读的标签页【整页刷新】来接手，而不是在原页面里重新读存储：
// 只读期间页面里可能已经有了不会保存的改动、前端卡 iframe、后台记忆压缩、各种快照，原地「转正」很容易把这些
// 当成新改动写进去，盖掉另一个标签页最后写下的数据；刷新则保证走的是和正常启动完全一样的路径（包括迁移）。
// 代价是只读期间输入框里没发出的字会丢——反正横幅一直写着「这里的改动不会保存」。

const LOCK_NAME = 'smalltalk-writer';
const LOCK_RETRY_MS = 2500, LOCK_RETRY_STEP = 250;   // 抢锁失败后的重试窗口（见 acquireWriterLock）

/** 这个页面现在是不是拿着写入锁（拿到后被 steal 走了、或自己放掉了会回到 false） */
let lockHeld = false;
/** 拿着的锁的放手开关（持锁回调返回的那个 Promise 的 resolve）：只在 releaseOwnLock 里用 */
let releaseHeld = null;
/** 自己把拿着的锁放掉（见 writerLockLost 里「令牌对不上但锁还在自己手里」那一支、claimWriter 失败）。闸门要先关上再调 */
function releaseOwnLock() {
    if (!lockHeld) return;
    lockHeld = false;
    const r = releaseHeld; releaseHeld = null;
    try { r?.(); } catch { /* 已经放了 */ }
}

/**
 * 发一次锁请求；拿到了就一直拿着（回调返回永不 resolve 的 Promise：页面关掉 / 刷新时浏览器自动释放）。
 * 被别的页面 steal 走时，request() 返回的 Promise 以 AbortError 拒绝——这里接住，调 writerLockLost（见下）。
 * @param {LockOptions} opts  {ifAvailable: true} 或 {steal: true}
 * @returns {Promise<'held'|'busy'|'none'>}
 */
function lockRequest(opts) {
    return new Promise(resolve => {
        let mine = false;
        navigator.locks.request(LOCK_NAME, opts, lock => {
            if (!lock) { resolve('busy'); return undefined; }
            mine = true; lockHeld = true;
            resolve('held');
            return new Promise(r => { releaseHeld = r; });   // 不主动 resolve 就一直拿着；releaseOwnLock 才放
        }).catch(err => {
            if (mine) { lockHeld = false; writerLockLost('stolen', err); }   // 拿着的锁被顶走了
            else resolve('none');
        });
    });
}

/**
 * @param {boolean} [steal]  这次加载是「更新」或「在这里用」触发的（writer-takeover.js 的标记）：重试到时限还拿不到、页面又看得见时，steal 过来
 * @returns {Promise<{lock: 'held'|'busy'|'none', stole: boolean}>} none = 浏览器什么协调手段都没有（降级：照常写，可能互相覆盖）
 */
async function acquireWriterLock(steal = false) {
    if (globalThis.navigator?.locks?.request) {
        // 抢不到不立刻判只读，先重试一小会儿（LOCK_RETRY_MS 内每 LOCK_RETRY_STEP 一次）：刷新 / 「点这里更新」重载时，
        // 自己上一次加载的文档可能还没来得及放锁，新页面就已经开始跑了；这时直接判只读会让唯一的标签页误以为有「另一个标签页」。
        // 真正的第二个标签页：锁一直被占着，重试到时限后照样变成只读；这段时间里 initArchive 还没往下走，不会读写任何数据。
        const until = Date.now() + LOCK_RETRY_MS;
        for (;;) {
            const r = await lockRequest({ ifAvailable: true });
            if (r !== 'busy') return { lock: r, stole: false };
            if (Date.now() >= until) break;
            await new Promise(res => setTimeout(res, LOCK_RETRY_STEP));
        }
        // 2026-12-02（用户定的）：更新 / 「在这里用」出来的新页面，锁在别人手里（另一个标签页、后台活着的只读页面抢到了……）就顶过来。
        // 只在看得见时 steal：后台被重载的页面照旧只读，等用户切回来再说（不和前台的页面抢）。普通的打开 / 刷新不 steal
        if (steal && document.visibilityState === 'visible') {
            const r = await lockRequest({ steal: true });
            // steal 请求本身出错（'none'）不能当成「没有锁机制、照常写」——对方还拿着锁，那样就成了两个人同时写：按只读处理
            return { lock: r === 'held' ? 'held' : 'busy', stole: r === 'held' };
        }
        return { lock: 'busy', stole: false };
    }
    // 退路：BroadcastChannel 问一声「有人在写吗」。两个标签页恰好同时打开时可能都以为自己是唯一的（竞态），只能尽力而为
    if (typeof BroadcastChannel === 'function') {
        return new Promise(resolve => {
            const bc = new BroadcastChannel(LOCK_NAME);
            let busy = false;
            bc.onmessage = e => { if (e.data === 'here') busy = true; };
            bc.postMessage('probe');
            setTimeout(() => {
                if (busy) { bc.close(); resolve('busy'); return; }
                bc.onmessage = e => { if (e.data === 'probe') bc.postMessage('here'); };
                addEventListener('pagehide', () => bc.postMessage('bye'));
                resolve({ lock: 'held', stole: false });
            }, 300);
        }).then(r => (typeof r === 'string' ? { lock: r, stole: false } : r));
    }
    return { lock: 'none', stole: false };
}

/**
 * 写入权被别的页面顶走了（2026-12-02，types.js「写入约束」）：当场变只读、停止一切写入。两个入口：
 *   - 拿着的锁的 request() 以 AbortError 拒绝（lockRequest）；
 *   - 存储层发现写者令牌对不上（store.js fence → revokeWrites → setOnWritesRevoked 登记的回调）：锁被 steal 的通知是跨进程异步到的，
 *     这条兜住通知到之前的那一小段。
 * 同步地（同一个回调里、没有 await）：存储层闸门关上（之后任何写事务开不出来，进行中的 abort）→ persist.readOnly / readOnlyByLock / writerLost、
 * 清掉防抖保存、abort 正在生成的 RP 回复（state.js loseWriteAccess）→ 派发 'smalltalk:writer-lost'（手机的生成 abort、手机的只读标记、
 * 「接口」页等各自听它）→ 横幅 + 提示条 →  像普通只读页面一样等锁（看得见时排队，排到了整页刷新接手；对方不放锁就一直只读）。
 */
let writerLost = false;
function writerLockLost(why, err) {
    if (writerLost) return;
    writerLost = true;
    revokeWrites(why);
    loseWriteAccess();
    try { dispatchEvent(new Event('smalltalk:writer-lost')); } catch (e) { console.error(e); }
    // 2026-12-02 复核：存储层的令牌对不上（'fenced'），但锁其实还在自己手里（没收到被 steal 的通知）。
    // 可能是真被顶了、通知还没到；也可能是两个页面换令牌的先后反了（自己的令牌把抢锁那位的盖掉了）——后一种情况下锁不会被抢走，
    // 要是照旧排队等锁，就是在等自己手里那把锁，永远等不到，别的标签页也只读：所有页面都只读的死局。
    // 所以主动把锁放掉（闸门上面已经关了，放锁之后不会有写漏出去），再像普通只读页面一样排队：
    // 没有别人的话马上又拿到 → 整页刷新 → 重新走「拿锁 → 换令牌 → 读数据」；真被顶了的话排在抢锁那位后面，和平时一样
    const own = why === 'fenced' && lockHeld;
    if (own) releaseOwnLock();
    console.info('写入权已被另一个页面接走（' + why + (err?.name ? '：' + err.name : '') + (own ? '；锁还在自己手里，先放掉再重新排队' : '') + '），这个页面切成只读');
    showStoreError(own ? '写入权核对没对上（可能另一个页面刚接手过），这里先变成只读：这里的改动不会保存。没有别的页面在用的话，这里会自动刷新接手。'
        : readOnlyText(), { takeover: true });
    toast(own ? '写入权核对没对上，这里先变成只读' : '已在另一个页面继续使用，这里变成只读', 'error');
    waitForWriterLock();
}

/**
 * 拿到了锁，但换写者令牌（claimWriter）失败了（存储写不进去：满了、坏了……）。不能「记日志、照旧当可写页面」：
 * 之后每笔写都可能因令牌对不上被静默拒绝。所以当作没拿到写入权：闸门关上、锁放掉（别的标签页能拿到）、页面只读并说明是存储出了问题。
 * 不排队等锁（存储写不进去的话拿到也一样，会一直刷新）；用户刷新页面会再试一次。
 */
function claimFailed(e) {
    if (writerLost) return;
    writerLost = true;   // 先置上：revokeWrites 会回调 writerLockLost，那里直接返回
    revokeWrites('claim-failed');
    releaseOwnLock();
    persist.readOnly = true;
    console.error('写者令牌没写成，这次只读', e);
    showStoreError(`没能确认写入权（浏览器存储写不进去：${e?.message ?? e}）。为了不和别的页面互相覆盖，这个页面这次是只读的，改动不会保存。刷新页面会再试一次。`);
}

/**
 * 只读的标签页：等锁空出来就刷新（见上面的说明）。
 *
 * 2026-12-02 查出的 bug（用户：网页版每次点「有新版本 → 更新」后，新页面都说「另一个标签页开着」、一直只读，关掉重开才好）：
 *   以前这里一直挂着一个排队的 locks.request，排到了就 reload、并且【拿着锁直到页面卸载】。锁是先来先得的队列，
 *   而写入的那个标签页重载（点更新 / 刷新）后，新页面用的是 ifAvailable（不排队）：旧页面一放锁，锁先给了队列里排着的那个后台只读标签页。
 *   手机上后台标签页 / 另一个主屏幕应用实例常被系统冻结，回调根本跑不起来，锁就一直攥在它手里——前台这个刚重载的页面重试 2.5 秒后判成只读，
 *   一直等到那个后台页面被解冻或被杀掉（用户「关掉重开」正好把它杀掉了）。实测：无头 Edge 里让后台只读页面的主线程卡住来模拟冻结，必现。
 * 现在：
 *   1. 只有页面【看得见】时才排队；切到后台 / 被冻结前（visibilitychange hidden、freeze、pagehide）撤掉排队，回到前台再排。
 *      看不见的页面不需要接手，接手也没人看；轮到它时它很可能正被冻结着。
 *   2. 排到了立刻放锁（回调不返回挂起的 Promise）再刷新：锁不在这个马上要卸载的旧页面手里多攥一刻，
 *      刷新出来的新页面（或别的正在重试的页面）用 ifAvailable 就能拿到。
 * 仍是「整页刷新接手」，不在原页面里转正（理由见上面这一节的开头）。
 */
let waiting = false;
function waitForWriterLock() {
    if (waiting) return;
    waiting = true;
    if (globalThis.navigator?.locks?.request) {
        let ac = null, done = false;
        const arm = () => {
            if (done || ac || document.visibilityState !== 'visible') return;
            const mine = ac = new AbortController();
            navigator.locks.request(LOCK_NAME, { signal: mine.signal }, () => {
                done = true;
                location.reload();
                // 不返回 Promise：回调一结束锁就放了（见上面第 2 条）
            }).catch(() => { if (ac === mine) ac = null; });   // 被撤（AbortError）：下次看得见时再排
        };
        const disarm = () => { if (ac) { const a = ac; ac = null; a.abort(); } };
        document.addEventListener('visibilitychange', () => (document.visibilityState === 'visible' ? arm() : disarm()));
        document.addEventListener('freeze', disarm);   // Page Lifecycle：freeze / resume 派发在 document 上
        document.addEventListener('resume', arm);
        addEventListener('pagehide', disarm);
        addEventListener('pageshow', arm);
        arm();
    } else if (typeof BroadcastChannel === 'function') {
        const bc = new BroadcastChannel(LOCK_NAME);
        bc.onmessage = e => { if (e.data === 'bye') setTimeout(() => location.reload(), 200); };
    }
}

// ───────────────────────────── 启动与迁移 ─────────────────────────────

/**
 * 存储出问题时页面顶上的常驻说明（toast 一闪就没了，这种事要一直看得见）。
 * takeover：只读是因为「在别处也开着 / 被别的页面顶走」时，后面跟一个「在这里用」按钮（writer-takeover.js；存储出错的只读没有）
 */
export function showStoreError(text, { takeover = false } = {}) {
    const box = $('#store-error');
    box.hidden = false;
    $('#store-error-text').textContent = text;
    box.querySelector('.ro-takeover')?.remove();
    if (takeover && canTakeOver()) box.append(' ', takeOverButton());
}

/** 备份键：已经有一份备份就另起一个名字，永远不覆盖旧备份 */
async function backupKey() {
    const existing = await store.keys(V1_BACKUP_KEY);
    return existing.includes(V1_BACKUP_KEY) ? `${V1_BACKUP_KEY}.${Date.now()}` : V1_BACKUP_KEY;
}

/** 卡、存档、目录的写操作 */
function recordWrites(recs) {
    return [
        ...recs.cards.map(c => ({ set: cardKey(c.id), value: c })),
        ...recs.chats.map(c => ({ set: chatKey(c.cardId, c.id), value: c })),
        ...recs.cards.map(c => ({ set: indexKey(c.id), value: buildIndex(c.id, recs.chats.filter(x => x.cardId === c.id)) })),
    ];
}

async function writeAndVerify(writes) {
    await store.batch(writes);
    for (const w of writes) {
        if ('del' in w) continue;
        if (JSON.stringify(await store.get(w.set)) !== JSON.stringify(w.value)) throw new Error(`读回校验不一致：${w.set}`);
    }
}

function backupNotice(key, discarded) {
    const text = `旧数据里有些内容没能放进新的存储（${discarded.join('；')}）。整份旧数据已原样备份在浏览器存储的「${key}」里，不会被自动删除。`;
    console.warn(text);
    toast(text, 'error');
}

/**
 * v1 → v2。顺序（任何一步失败，旧的 'state' 都原封不动）：
 *   1. 一个事务里写入 global / 所有卡 / 所有存档 / 目录（顺手清掉上次失败的迁移留下的同类键）；
 *      有认不出的内容时，整份旧数据也在这个事务里写进备份键
 *   2. 逐条读回，和要写的内容逐字比较
 *   3. 写 meta——meta 是「迁移完成」的标记，没有 meta 的 v2 键一律视为没完成的半成品
 *   4. 删除 'state'
 * 调用前必须已经拿到写入锁（两个标签页不会同时迁移）。
 * 返回写好的 meta；失败返回 null，同时让页面以只读方式显示旧数据。
 */
async function migrateFromV1(old) {
    let recs = null;
    try {
        recs = migrateV1(old, { now: new Date(), newId: uid });
        const meta = { ...recs.meta, v1Fingerprint: fingerprint(old) };
        const writes = [{ set: 'global', value: recs.global }, ...recordWrites(recs)];
        const bak = recs.discarded.length ? await backupKey() : null;
        if (bak) writes.push({ set: bak, value: old });
        // 没有 meta 时存在的卡 / 存档 / 目录键只可能是上次迁移失败的半成品（正常使用时 meta 和它们在同一个事务里写），清掉免得出现重复的卡
        const stale = [...await store.keys('card:'), ...await store.keys('chat:'), ...await store.keys('index:')].filter(k => !writes.some(w => w.set === k));
        await writeAndVerify([...stale.map(k => ({ del: k })), ...writes]);
        await store.set('meta', meta);
        if (JSON.stringify(await store.get('meta')) !== JSON.stringify(meta)) throw new Error('读回校验不一致：meta');
        await store.del('state');
        console.info(`已迁移到存储版本 ${SCHEMA_VERSION}：${recs.cards.length} 张卡，${recs.chats.length} 个存档`);
        if (bak) backupNotice(bak, recs.discarded);
        return { meta };
    } catch (e) {
        console.error('迁移失败', e);
        persist.readOnly = true;
        showStoreError(`升级存储格式失败：${e?.message ?? e}。旧数据原样留在浏览器里没有动；`
            + '这次打开期间可以照常看和聊，但所有改动都【不会保存】。刷新页面会再试一次迁移。');
        showV1ReadOnly(old, recs);
        return null;
    }
}

/** 只读地把 v1 旧数据显示出来（不写任何东西） */
function showV1ReadOnly(old, recs = null) {
    try {
        recs ??= migrateV1(old, { now: new Date(), newId: uid });
        applyGlobal(recs.global);
        applyCardChat(recs.cards[0] ?? null, recs.chats[0] ?? null);
    } catch (e) { console.error(e); }
}

/**
 * 'meta' 和旧的 'state' 同时存在。两种来历：
 *   a. 上次迁移已经写完并校验通过，只是没来得及删 'state'（指纹和 meta 里记的一样）→ 直接删掉
 *   b. 迁移之后，还开着的旧版页面（它不认识写入锁）又往 'state' 里写了东西（指纹不一样）→ 不能丢：
 *      把它当成额外的卡和存档导入（新 id，不覆盖任何已有记录）。全局设置：新存储里的还是出厂默认（没人动过）
 *      就用旧数据的；否则以新存储为准，旧数据整份留一份备份。然后删掉 'state'。
 */
async function resolveLeftover(meta, old) {
    if (meta.v1Fingerprint && meta.v1Fingerprint === fingerprint(old)) {
        await store.del('state');
        return;
    }
    const recs = migrateV1(old, { now: new Date(), newId: uid });
    for (const c of recs.chats) c.name += '（旧版本写入）';
    const writes = recordWrites(recs);
    const adoptGlobal = isPristineGlobal(await store.get('global'));
    if (adoptGlobal) writes.push({ set: 'global', value: recs.global });
    const why = [...recs.discarded];
    if (!adoptGlobal && !isPristineGlobal(recs.global)) why.push('全局设置（预设、人设等）和新存储里的不一样，以新存储为准');
    const bak = why.length ? await backupKey() : null;
    if (bak) writes.push({ set: bak, value: old });
    if (writes.length) await writeAndVerify(writes);
    await store.del('state');
    if (recs.cards.length) toast(`发现旧版本页面写入的数据，已作为「${recs.cards[0].card.name}」的一个新存档保留${adoptGlobal ? '（连同它的预设和设置）' : ''}`, 'ok');
    if (bak) backupNotice(bak, why);
}

/**
 * 启动：先拿写入锁，再读 meta（必要时迁移），把上次停留的卡和存档装进 state。
 * 结束后（不管从哪里返回）才打开「切存档换了人设就提示一句」（state.js personaNotice）：启动时恢复当前存档换了人设不提示
 */
export async function initArchive() {
    try { await bootArchive(); } finally { personaNotice.on = true; }
    // 列表用的小头像（card-thumbs.js）：老数据没有，空闲时一张一张补；补好一张由 tab-archive 只换那一个头像，不整页重画
    scheduleThumbs();
}

async function bootArchive() {
    // 「更新」/「在这里用」重新加载出来的页面带着一个标记（sessionStorage，读完立刻清掉）：拿不到锁就 steal（见 acquireWriterLock）
    const stealWhy = takeStealMark();
    const { lock, stole } = await acquireWriterLock(!!stealWhy);
    if (lock === 'busy') {
        persist.readOnly = true;
        persist.readOnlyByLock = true;   // 手机里的只读标记和提示据此说「在别处也开着」（state.js readOnlyText）
        showStoreError('另一个 Juttu 标签页正开着，这个标签页只能看：这里的任何改动都不会保存。'
            + '关掉另一个标签页（或者在那边刷新）后，这里会自动刷新并接手；也可以点「在这里用」把它接过来。', { takeover: true });
        waitForWriterLock();
    } else {
        if (lock === 'none') console.warn('浏览器不支持 Web Locks / BroadcastChannel：同时开多个标签页时可能互相覆盖数据');
        // 能写了：先在存储里换上自己的写者令牌（steal 来的一定写；平时只在有别人留下的旧令牌时才写），之后才读数据。
        // 被顶走的旧页面此后开的写事务读到不是它的令牌就整个中止（store.js 文件头）
        setOnWritesRevoked(why => writerLockLost(why));
        try { await claimWriter(uid(), { steal: stole }); }
        catch (e) { if (!writerLost) claimFailed(e); }
        if (stole) console.info('写入权是从另一个页面接过来的（' + stealWhy + '）');
    }

    let meta, old;
    try {
        [meta, old] = await Promise.all([store.get('meta'), store.get('state')]);
    } catch (e) {
        console.error(e);
        persist.readOnly = true;
        showStoreError(`打不开浏览器存储（IndexedDB）：${e?.message ?? e}。这次的改动不会保存。`);
        return;
    }
    if (persist.readOnly) {
        // 只读的标签页不迁移、不清理，只看
        if (!meta && old) { showV1ReadOnly(old); return; }
    } else if (!meta && old) {
        const done = await migrateFromV1(old);
        if (!done) return;
        meta = done.meta;
    } else if (meta && old) {
        try { await resolveLeftover(meta, old); } catch (e) {
            console.error(e);
            toast(`处理旧数据失败：${e.message}（旧数据仍保留着）`, 'error');
        }
    }
    if (!meta) return;   // 全新的浏览器：什么都没有，第一次保存时再写
    if (meta.version !== SCHEMA_VERSION) {
        persist.readOnly = true;
        showStoreError(`存储版本是 ${meta.version}，这个版本的 Juttu 只认识 ${SCHEMA_VERSION}。为了不弄坏数据，这次不会保存任何改动。`);
        return;
    }
    markMetaSaved(meta);
    applyGlobal(await store.get('global'));

    let cardRec = meta.activeCardId ? await store.get(cardKey(meta.activeCardId)) : null;
    if (!cardRec) {
        // meta 指向的卡不在了（或从来没有），退到最近用过的那张
        const cards = await listCards();
        cardRec = cards[0] ? await store.get(cardKey(cards[0].id)) : null;
    }
    if (cardRec) await activateCard(cardRec, { quiet: true });
}

// ───────────────────────────── 切换 ─────────────────────────────

let working = false;

/**
 * 能不能切换：生成中、只读、停止保存之后、上一个操作没做完时都不行。
 * 所有存档 / 卡的操作（切换、新建、删除、导入卡和 .jsonl、从备份恢复）都经过 op → 这里，是统一的拦截点。
 * 停止保存之后（persist.stopped）flushNow 什么都不写：只走 flushNow 的操作会「什么都没写却提示成功」，
 * 直接写存储的（删卡、删别的存档）又会绕过停止，所以一律在这里拒绝。
 */
function canSwitch() {
    if (persist.stopped) { toast(STOPPED_TEXT, 'error'); return false; }
    if (ui.busy) { toast('正在生成回复，等它结束（或点「停止」）再切换', 'error'); return false; }
    if (persist.readOnly) { toast(readOnlyText(), 'error'); return false; }
    if (working) { toast('上一个操作还没做完', 'error'); return false; }
    return true;
}

const beforeOpHooks = [];
/**
 * 登记一个「任何存档 / 卡的操作（切换、新建、删除、导入、恢复……）真正开始之前」要先跑的函数（同步）。
 * 写卡页用它：聊过的存档里攒着没写的开场白改动，要在切走之前写进【还没离开的】那个存档（切换一开始 ui.switching 就为真，
 * 那之后改聊天记录会被拒）。只在 canSwitch 通过之后才跑——这次操作被拒绝时什么也不会发生，改动继续攒着等失焦。
 */
export const onBeforeOp = fn => { if (!beforeOpHooks.includes(fn)) beforeOpHooks.push(fn); };

/** 包一层：检查、加锁、先落盘；落盘失败就放弃（宁可不切换也不丢数据） */
async function op(fn) {
    if (!canSwitch()) return false;
    for (const hook of beforeOpHooks) { try { hook(); } catch (e) { console.error(e); } }
    working = true;
    ui.switching = true;   // 切换期间：发送、重新生成、删楼、编辑、手动回复、前端卡调用一律不生效（见 chat.js / frame-host.js）
    try {
        if (!await flushNow()) { toast('当前内容没能保存，已取消这次操作', 'error'); return false; }
        await fn();
        return true;
    } catch (e) {
        console.error(e);
        toast(`操作失败：${e.message}`, 'error');
        return false;
    } finally {
        working = false;
        ui.switching = false;
    }
}

/**
 * 给别的模块（ui/backup.js 的「从备份导入」）用的同一把锁：和切换 / 新建 / 删除走同一个 op，
 * 所以生成中、只读、上一个操作没做完时一样被拒绝，期间也不会有别的存档操作插进来。只是把 op 导出，行为不变。
 */
export const runArchiveOp = fn => op(fn);

/**
 * state 刚换成另一个存档（state.js applyCardChat 同步调用）：立刻拆掉旧存档的界面。
 * 先对每条消息 unmountMessage——它会真正释放前端卡 iframe 的 message 监听（只把 DOM 摘掉的话，
 * 要等下一次 mountMessage 时 pruneDisconnected 才清理，中间旧 iframe 发来的调用还会被处理）。
 */
function teardownChatUi() {
    const box = $('#chat');
    if (!box) return;
    for (const el of box.querySelectorAll('.mes_text')) unmountMessage(el);
    box.replaceChildren();
    ui.rendered.clear();
    ui.preview = null;
    ui.previewIsSent = false;
    ui.openMsgs.clear();
    // 前端卡日志记的是旧存档里那些 iframe 的调用：清掉。脚本的日志留着（同一张卡换存档时脚本不重建；换卡时「脚本」页只显示当前卡的脚本）
    for (let i = ui.frameLog.length - 1; i >= 0; i--) if (ui.frameLog[i].scriptId === undefined) ui.frameLog.splice(i, 1);
    $('#gen-error').hidden = true;
    $('#manual-panel').hidden = true;
    $('#manual-reply').value = '';
}
persist.onSwap = () => { teardownChatUi(); adoptLegacyHidden(); };

/**
 * 老存档里酒馆的隐藏标记：打开（切换到）一个存档、它的消息刚装进 state.chat 时，把「st.is_system 为真、却没有 hidden」的楼
 * 认成隐藏（chatfile.js legacyHiddenFloors；为什么只可能是老存档见 chatfile.js 文件头）。用户定的：不问，直接认，提示一句。
 * 做在 onSwap 里：所有「state 换成另一个存档」的路（启动、切卡、切存档、删存档后落到下一个……）都经过 applyCardChat → onSwap，
 * 一处就全管到；这时 state.js 已经记下了这个存档读进来时的快照，所以这里改完 save() 会照常把它写回去。
 * 只在有写权限时做：只读标签页、已停止保存、保存暂停中、正在恢复备份时不做——只读标签页里这些楼照旧显示为未隐藏，
 *   等它接管成为写标签页（会自动刷新、重新载入）时再做；恢复备份期间的切换不做，下次打开这个存档时再做。
 * 走现成的 memory-fold.js setHidden：只改标记，不碰记忆（已有的摘要照旧留着、照旧发；不触发补压，见 memory-fold.js 文件头「隐藏楼层」）。
 * 只触发一次：做完这些楼有了 hidden，legacyHiddenFloors 不再选中它们（天然幂等）；没有这类楼的存档什么都不改、不多写一次。
 * 旁白（extra.type 'narrator'，is_system false）不受影响。
 */
function adoptLegacyHidden() {
    if (persist.readOnly || persist.stopped || persist.paused || restoreActive()) return;
    const floors = legacyHiddenFloors(state.chat);
    if (!floors.length) return;
    const { changed } = setHidden(state.chat, floors, true);
    if (!changed.length) return;
    save();
    toast(`这个存档有 ${changed.length} 楼在酒馆里是隐藏的，现在已按隐藏处理（不会发给模型）。要取消隐藏，点那一楼的眼睛按钮或「隐藏以上所有」。`, 'ok');
}

/** 切换完成后整页重画 */
function redraw() {
    renderAll();
    scrollChatToEnd();
}

/** 新开的存档：记下它是用哪个开场白建的（判断「没动过」用，见 untouched） */
function markGreeting(index) {
    if (!persist.chatMeta) return;
    persist.chatMeta.greeting = { index, text: state.chat[0]?.content ?? '', vars: JSON.stringify(state.variables.local ?? {}) };
}

/**
 * 让 state 指向这张卡（以及它上次停留的存档；一个存档都没有就进草稿：显示开场白，发第一条消息时才建档，见 types.js「草稿」）。
 * 调用前必须已经 flush 过。
 */
async function activateCard(cardRec, { chatId, quiet = false } = {}) {
    cardRec = { ...cardRec, card: normalizeCard(cardRec.card) };
    const { index, fresh } = await loadIndex(cardRec.id);
    const list = indexList(index);
    const want = chatId ?? cardRec.activeChatId;
    const pick = index.chats[want] ? want : list[0]?.id;
    const chat = pick ? await store.get(chatKey(cardRec.id, pick)) : null;
    if (chat) {
        applyCardChat(cardRec, chat);
        applyIndex(index, { fresh });
        persist.cardMeta.activeChatId = persist.chatId;
    } else {
        applyCardChat(cardRec, newChatRecord(cardRec.id, cardRec.card.name), { freshChat: true, draft: true });
        applyIndex(index, { fresh });
        startChat(0);
        markGreeting(0);
        // 草稿不进 activeChatId（它还不是存档）；原来指着的存档已经不在了就清掉
        persist.cardMeta.activeChatId = null;
    }
    if (!quiet) persist.cardMeta.usedAt = new Date().toISOString();
    await flushNow();
    redraw();
}

export const switchCard = cardId => op(async () => {
    if (cardId === persist.cardId) return;
    const rec = await store.get(cardKey(cardId));
    if (!rec) throw new Error('这张卡已经不在了');
    await activateCard(rec);
});

/** 同一张卡里的另一个存档（卡记录就用内存里的） */
const currentCardRec = () => ({ ...persist.cardMeta, id: persist.cardId, card: state.card, avatar: state.avatar });
// 列表的卡目录（card-thumbs.js）遇到当前卡直接用内存里的，不再把它的整条记录读一遍；没有当前卡时不提供（id 来自存储里的键，所以存储里一定有这张卡）
setCardRecProvider(id => (persist.cardId && id === persist.cardId && state.card ? currentCardRec() : null));

export const switchChat = chatId => op(async () => {
    if (chatId === persist.chatId) return;
    const rec = await store.get(chatKey(persist.cardId, chatId));
    if (!rec) throw new Error('这个存档已经不在了');
    applyCardChat(currentCardRec(), rec);
    persist.cardMeta.activeChatId = rec.id;
    await flushNow();
    redraw();
});

/**
 * 切到某张卡的某个存档（卡不是当前卡就连卡一起切）。同一张卡里就是 switchChat；
 * 换卡时和 switchCard 走同一个 op / activateCard，只是指定了落在哪个存档上（而不是那张卡上次停留的）。
 */
export const openChat = (cardId, chatId) => {
    // chatId 为空（备份 / 酒馆 zip 里的卡一个存档都没有）：同一张卡就什么都不用做，别的卡按「上次停留的 / 没有就草稿」切过去
    if (cardId === persist.cardId) return chatId ? switchChat(chatId) : Promise.resolve(true);
    return op(async () => {
        const rec = await store.get(cardKey(cardId));
        if (!rec) throw new Error('这张卡已经不在了');
        await activateCard(rec, { chatId });
    });
};

// ───────────────────────────── 存档操作 ─────────────────────────────

/**
 * 当前存档「没动过」：可以原地换开场白，不用新开。条件全部满足才算：
 *   是用开场白新建的（导入的存档不算）、只有那一楼且和建的时候一字不差、局部变量和建的时候一样、没有记忆摘要。
 * 没卡状态下还没保存过的空聊天也算。其余情况一律新开存档，旧的留着。
 */
function untouched() {
    if (!persist.chatMeta) return state.chat.length === 0 && !Object.keys(state.variables.local ?? {}).length;
    const g = persist.chatMeta.greeting;
    if (!g || state.chat.length > 1) return false;
    const m = state.chat[0];
    if ((m?.content ?? '') !== g.text || (!m && g.text !== '')) return false;
    if (m && (m.memory !== undefined || m.memoryError !== undefined || m.memoryMerged !== undefined || m.memoryIn !== undefined
        || m.memoryTable !== undefined || m.memoryTableEdit !== undefined || m.role !== 'assistant')) return false;
    // 在开场白上划过线：算动过（划线是用户攒的内容，原地换开场白会把它们一起清掉），新开一个存档、旧的留着
    if (persist.chatMeta.highlights?.length) return false;
    return JSON.stringify(state.variables.local ?? {}) === g.vars;
}

/**
 * 「新对话」和换开场白（2026-12-08 起，types.js「草稿」）：进一个【还没存档的新对话】（草稿）——显示第 greetingIndex 个开场白，
 * 存储里不写存档、目录里没有它、卡的 activeChatId 不指向它；用户发出第一条消息（或别的「有了开场白以外的内容」）时，
 * state.js buildWrites 才把它建成存档（promoteDraft，和那条消息同一个写入批次）。当前存档（不管动没动过）原样留着、不碰；
 * 当前已经是草稿就扔掉它换一个新的（草稿本来就没东西可丢）。
 * 以前「没动过的存档原地换开场白」那一支只留给没卡状态下的空聊天（没有 chatMeta）。
 * 换开场白（2026-12-09 起）不走这里：开场白那一楼上直接翻页（chat.js setGreetingAt，原地换第 0 楼，草稿还是草稿、id 不变），
 * 以前「存档」页的开场白下拉框（#greeting-select）去掉了；还在用 greetingIndex 的只有写卡页的「新对话」/「当前」。
 * 给另一张卡新开（cardId）：同一个 op 里先切到那张卡（activateCard，和切换卡一样），再照上面的规则办。
 */
export const newChat = (greetingIndex = 0, cardId = persist.cardId) => op(async () => {
    if (cardId && cardId !== persist.cardId) {
        const rec = await store.get(cardKey(cardId));
        if (!rec) throw new Error('这张卡已经不在了');
        await activateCard(rec);
    }
    // 酒馆里新对话就是一个新聊天文件：CHAT_CHANGED、CHAT_CREATED、（只有开场白时）first_message。草稿对脚本来说就是一个只有开场白的普通聊天：
    // 这组事件在进草稿时发；之后建档（promoteDraft）不换 id、不换聊天数组，不再发
    noteChatOpened({ created: true });
    if (!persist.chatMeta && untouched()) {
        $('#chat').replaceChildren();
        startChat(greetingIndex);
        markGreeting(greetingIndex);
        await flushNow();
        return;
    }
    ensureCardRecord();
    const rec = newChatRecord(persist.cardId, card().name);
    applyCardChat(currentCardRec(), rec, { freshChat: true, draft: true });
    startChat(greetingIndex);
    markGreeting(greetingIndex);
    // activeChatId 不动：刷新 / 离开后回到原来那个存档（草稿没了）
    await flushNow();
    redraw();
});

/**
 * 改名。默认改当前存档（改内存里的 chatMeta，走正常保存）；指定了别的存档就直接改存储里那条记录和目录
 * （一个事务里读-改-写，不动 state，也不改它的 updatedAt）。
 */
export async function renameChat(cardId = persist.cardId, chatId = persist.chatId) {
    const blocked = () => persist.readOnly ? '存储处于只读状态，不能改名' : persist.stopped ? STOPPED_TEXT : null;   // 改别的存档是直接写存储的，不经过 op
    if (blocked()) return toast(blocked(), 'error');
    if (!chatId || (persist.draft && cardId === persist.cardId && chatId === persist.chatId)) return toast('这段聊天还没保存过（发一条消息后就会保存）', 'error');
    const isCurrent = () => cardId === persist.cardId && chatId === persist.chatId;
    let oldName;
    if (isCurrent()) oldName = persist.chatMeta.name;
    else {
        const entry = (cardId === persist.cardId && persist.index?.cardId === cardId ? persist.index : (await loadIndex(cardId)).index).chats[chatId];
        if (!entry) return toast('这个存档已经不在了', 'error');
        oldName = entry.name;
    }
    const name = (await promptBox('存档名字', oldName))?.trim();
    if (!name || name === oldName) return;
    // 输入框开着的时候什么都可能变了（变只读 / 停止保存 / 正在切换 / 切到了别的存档、甚至切到了这个存档）：按【现在】的状态重新判断走哪条路
    if (blocked()) return toast(blocked(), 'error');
    if (ui.switching) return toast('正在切换存档，这次没有改名', 'error');
    if (isCurrent()) {
        // 现在是当前存档：改内存里的 chatMeta，走正常保存（不能直接写存储——内存里那份下次保存会把它盖回去）
        persist.chatMeta.name = name;
        save();
        return;
    }
    const ck = chatKey(cardId, chatId), ik = indexKey(cardId);
    const wrote = await store.transact([ck, ik], ([rec, idx]) => {
        if (!rec) return [];   // 提示框开着的时候被删了：什么都不写，不复活
        rec.name = name;
        const ops = [{ set: ck, value: rec }];
        if (idx?.chats?.[chatId]) { idx.chats[chatId].name = name; ops.push({ set: ik, value: idx }); }
        return ops;
    });
    if (!wrote) return toast('这个存档已经不在了', 'error');
    // 这张卡正是当前卡：内存里还有一份目录，也要改，不然下次保存会用旧名字把存储里的目录盖回去
    if (cardId === persist.cardId && persist.index?.chats?.[chatId]) { persist.index.chats[chatId].name = name; save(); }
}

/**
 * 现在能不能改这些划线（摘抄页的删除 / 改备注 / 批量删除用，界面也拿它决定禁不禁用）：能 = null，不能 = 给人看的原因。
 * edits 不给 = 问「一般能不能改」（不看生成中）；给了 = 问这一批能不能改。
 * 规矩（2026-11-28 用户定）：
 *   - 只读标签页、停止保存之后、正在恢复备份、正在切换 / 上一个存档操作没做完：一律不能。
 *   - 正在生成：只涉及【别的存档】的能改（生成写的是当前存档，和它们无关；为什么不会互相盖见 state.js writeStoredHighlights、types.js「划线」）；
 *     里面有【当前存档】的划线就整批拒绝（当前存档的划线生成中本来就不能改，同 chat.js chatWriteBlocked），不悄悄只做一半。
 */
export function highlightEditBlocked(edits) {
    if (persist.readOnly) return readOnlyText();
    if (persist.stopped) return STOPPED_TEXT;
    if (restoreActive()) return '正在恢复，请稍等';
    if (ui.switching || working) return '上一个操作还没做完';
    if (edits && ui.busy && edits.some(isCurrentChat)) {
        return edits.length > 1 ? '里面有当前存档的划线，等这次回复生成完再删' : '正在生成回复，等这次结束再改当前存档的划线';
    }
    return null;
}

const isCurrentChat = e => e.cardId === persist.cardId && e.chatId === persist.chatId;

/**
 * 改划线，可以一次跨多个存档、多张卡（摘抄页的删除、改备注、批量删除都走这里；types.js「划线」写着契约）。
 * edits：[{cardId, chatId, remove?: 划线 id[], notes?: {划线 id: 新备注}}]，一个存档一项。
 * - 只涉及别的存档：直接交给 state.js writeStoredHighlights（一个事务里现读、只换 highlights、重算目录 hl；排在写入链后面），
 *   不走存档层的 op，所以生成中也能做。
 * - 里面有当前存档（生成中被 highlightEditBlocked 整批拒绝）：在 op 里做（落盘、加锁）。当前存档走内存（state.js editChatHighlights → 落盘），
 *   和聊天里点高亮删除是同一条路，不另外直接写它的存储记录（免得两边各写一遍互相盖）；别的存档同上一个事务。
 *   全成或全不成：当前存档落盘失败 → 换回原来的列表、什么都不写；别的存档的事务失败（IndexedDB 整体回滚）→ 当前存档也换回去并落盘。
 *   只有「事务失败之后换回当前存档时又落盘失败」这种双重失败会留下当前存档已改、别的没改。
 * 成功返回 {removed, noted, gone}（gone：已经不在、跳过了的存档数）；被拒 / 失败返回 null（已经提示过）。
 */
export async function editHighlightsAcross(edits) {
    const why = highlightEditBlocked(edits);
    if (why) { toast(why, 'error'); return null; }
    const curEdit = edits.find(isCurrentChat);
    const others = edits.filter(e => !isCurrentChat(e));
    const failText = e => `改划线没能写进存储（${e?.message ?? e}），什么都没有改`;
    if (!curEdit) {
        try { return await writeStoredHighlights(others); } catch (e) {
            console.error('改划线失败', e?.message ?? e);
            toast(failText(e), 'error');
            return null;
        }
    }
    let result = null;
    await op(async () => {
        // op 里不会换存档，但进 op 之前那一下可能换过：按现在的当前存档重新分
        const cur = edits.find(isCurrentChat);
        const rest = edits.filter(e => !isCurrentChat(e));
        let removed = 0, noted = 0, gone = 0;
        let curDone = null;
        if (cur) {
            curDone = editChatHighlights(cur);
            if (curDone.changed && !await flushNow()) {
                restoreChatHighlights(curDone.before);
                throw new Error('当前存档的改动没能保存，什么都没有改');
            }
            removed += curDone.removed; noted += curDone.noted;
        }
        if (rest.length) {
            let r;
            try { r = await writeStoredHighlights(rest); } catch (e) {
                // 事务整个没写进去：当前存档那部分也换回去
                if (curDone?.changed) { restoreChatHighlights(curDone.before); await flushNow(); }
                throw new Error(failText(e));
            }
            removed += r.removed; noted += r.noted; gone += r.gone;
        }
        result = { removed, noted, gone };
    });
    return result;
}

/**
 * 删除存档。默认删当前存档（先让 state 离开它，再删）；指定了别的存档就只删它：
 * state 不动，当前存档不受影响，只是存储里少一条记录和目录里少一项。
 * confirmed：Meetup 选择模式的批量删除已经统一确认过一次（tab-archive.js batchDelete），不再逐个问；别的行为（删当前存档时切到哪、删的是最后一个时新开一个）不变。
 */
export const deleteChat = (cardId = persist.cardId, chatId = persist.chatId, { confirmed = false } = {}) => op(async () => {
    if (cardId === persist.cardId && chatId === persist.chatId) return deleteCurrentChat(confirmed);
    let sameCard = cardId === persist.cardId && persist.index?.cardId === cardId;
    let index = sameCard ? persist.index : (await loadIndex(cardId)).index;
    let entry = index.chats[chatId];
    if (!entry) { toast('这个存档已经不在了', 'error'); return; }
    if (!confirmed) {
        if (!await confirmBox(`删除存档「${entry.name}」（${entry.count} 楼）？删掉就找不回来了。`, { title: '删除存档', ok: '删除', danger: true })) return;
        // 确认框开着的时候在 op 里（别的存档操作、生成都进不来），但标签页可能变只读 / 停止保存；目录也按现在的重新取一次再删，不拿确认前的旧对象
        if (persist.readOnly) { toast(readOnlyText(), 'error'); return; }
        if (persist.stopped) { toast(STOPPED_TEXT, 'error'); return; }
        if (cardId === persist.cardId && chatId === persist.chatId) return deleteCurrentChat(true);
        sameCard = cardId === persist.cardId && persist.index?.cardId === cardId;
        index = sameCard ? persist.index : (await loadIndex(cardId)).index;
        entry = index.chats[chatId];
        if (!entry) { toast('这个存档已经不在了', 'error'); return; }
    }
    const key = chatKey(cardId, chatId);
    if (sameCard) {
        // 当前卡：内存里的目录是写入的依据，改它再和删存档放进同一次保存
        delete persist.index.chats[chatId];
        queueDelete(key);
        if (!await flushNow()) throw new Error('删除没能保存');
    } else {
        delete index.chats[chatId];
        const next = indexList(index)[0]?.id ?? null;
        await store.transact([cardKey(cardId)], ([rec]) => {
            const ops = [{ del: key }, { set: indexKey(cardId), value: index }];
            // 那张卡上次停留的正是被删的存档：改成它最近的另一个（没有就清空，切到它时会新开）
            if (rec?.activeChatId === chatId) ops.push({ set: cardKey(cardId), value: { ...rec, activeChatId: next } });
            return ops;
        });
    }
    toast(`已删除存档「${entry.name}」`, 'ok');
    if (cardId === persist.cardId) emitTavernEvent('chat_deleted', chatId);   // 酒馆删别的聊天文件也发 CHAT_DELETED(名字)；别的卡的存档脚本看不到，不发
});

async function deleteCurrentChat(confirmed = false) {
    if (!persist.chatId || persist.draft) { toast('这段聊天还没保存过，不用删', 'error'); return; }
    const n = state.chat.length;
    if (!confirmed) {
        const askedId = persist.chatId;
        if (!await confirmBox(`删除存档「${persist.chatMeta.name}」（${n} 楼）？删掉就找不回来了。`, { title: '删除存档', ok: '删除', danger: true })) return;
        // 确认框开着时在 op 里，不会换存档；保险起见仍核对一次：当前存档还是问的那个、标签页没变只读 / 停止保存
        if (persist.chatId !== askedId) { toast('当前存档已经换了，这次没有删除', 'error'); return; }
        if (persist.readOnly) { toast(readOnlyText(), 'error'); return; }
        if (persist.stopped) { toast(STOPPED_TEXT, 'error'); return; }
    }
    const oldId = persist.chatId;
    const rest = indexList(persist.index).filter(c => c.id !== oldId);
    const next = rest[0] ? await store.get(chatKey(persist.cardId, rest[0].id)) : null;
    // 先让 state 离开要删的存档（之后任何保存都不会再写回它），再把「删存档 + 改目录」放进同一次保存
    // 删的是最后一个：进草稿（显示开场白，发消息才建档；types.js「草稿」），卡的 activeChatId 清空
    if (next) applyCardChat(currentCardRec(), next);
    // 草稿从第一个开场白开始（要别的开场白，在开场白那一楼上翻页）
    else { applyCardChat(currentCardRec(), newChatRecord(persist.cardId, card().name, new Date(), oldId), { freshChat: true, draft: true }); startChat(0); markGreeting(0); }
    persist.cardMeta.activeChatId = next ? persist.chatId : null;
    if (persist.index) delete persist.index.chats[oldId];
    queueDelete(chatKey(persist.cardId, oldId));
    if (!await flushNow()) throw new Error('删除没能保存');
    noteChatOpened({ deleted: oldId, created: !next });   // 酒馆：CHAT_DELETED(被删的)，再按打开了另一个存档发 CHAT_CHANGED …
    redraw();
    toast(next ? `已删除，切到「${persist.chatMeta.name}」` : '已删除；这张卡没有别的存档了，现在显示的是开场白（发消息后才会存成新存档）', 'ok');
}

// ───────────────────────────── 角色卡操作 ─────────────────────────────

/**
 * 导入一张角色卡：加一张新卡并切过去（0 个存档，聊天区是显示开场白的草稿，发第一条消息才建档），不动任何已有的卡和存档。
 * 同名卡已存在时问一下（页内三选一框）：「更新那张卡」= 更新那张卡的定义、保留它的存档；「另存一张」= 作为另一张卡导入；
 * 「取消」/ Esc / 点遮罩 / 后退 = 这次不导入（以前用原生 confirm 时取消等于另存一张；换成页内框后取消一律是什么都不做）。
 * 返回：真的导入 / 更新了 = true；被拒、失败、取消 = false（importer.js setCard 据此决定提示不提示「已导入」）。
 *
 * opts（说明书卡用，ui/guide-card.js；别的调用方都不传，行为不变）：
 *   - asNew：不查同名、不弹三选一框，总是作为一张新卡加进去（说明书卡认的是卡里的标识、不是名字，用户自己的同名卡不该被它「更新」掉）；
 *   - switchTo = false：只加不切——卡记录直接写进存储（和上面「更新」一支给非当前卡写记录是同一个 store.set），
 *     state / 当前卡 / 当前存档 / 聊天区一概不动，只是 Meetup 的列表里多一张（启动时给老用户自动放说明书卡就走这里）；
 *   - quiet：被拒时不弹提示，直接返回 false（启动时自动放：只读 / 停止保存 / 恢复中 / 生成中 / 上一个操作没做完都悄悄放弃，下次启动再试）。
 *     判断条件和 canSwitch 一样，只是不 toast；进了 op 之后落盘失败等仍按 op 原样提示（极少见）。
 */
export const addCard = async (parsed, avatar, { asNew = false, switchTo = true, quiet = false } = {}) => {
    if (quiet && (persist.stopped || ui.busy || persist.readOnly || working || restoreActive())) return false;
    let cancelled = false;
    const ok = await op(async () => {
    const same = asNew ? null : (await listCards()).find(c => c.name === parsed.name);
    let choice = null;
    if (same) {
        // data-fk 用代替原生 confirm 的那套（st-confirm / st-ok / st-no / st-cancel；浏览器测试按它认）
        choice = await askChoice({
            fk: 'st-confirm', title: '已经有同名的角色卡',
            body: [h('p', { style: 'white-space:pre-line' }, `已经有一张叫「${parsed.name}」的卡（${same.chatCount} 个存档）。\n\n`
                + `更新那张卡：用这次导入的内容更新它，它的存档都保留\n另存一张：作为另一张同名卡导入`)],
            buttons: [
                { text: '取消', value: null, fk: 'st-cancel' },
                { text: '另存一张', value: 'new', fk: 'st-no' },
                { text: '更新那张卡', value: 'update', fk: 'st-ok', primary: true }],
        });
        if (choice === null) { cancelled = true; return; }
        // 框开着的时候在 op 里（别的存档操作、生成进不来），但标签页可能变只读 / 停止保存
        if (persist.readOnly || persist.stopped) { toast(persist.readOnly ? readOnlyText() : STOPPED_TEXT, 'error'); cancelled = true; return; }
    }
    if (choice === 'update') {
        const rec = await store.get(cardKey(same.id));   // 确认之后才读：用的是这一刻存储里的那张卡
        if (!rec) { toast('那张同名卡已经不在了，这次没有导入', 'error'); cancelled = true; return; }
        updateCardContent(rec, parsed, avatar);
        if (same.id === persist.cardId) {
            state.card = rec.card; state.avatar = rec.avatar;
            persist.cardMeta.usedAt = new Date().toISOString();
            await flushNow();
            ui.rendered.clear();
            renderAll();
        } else {
            await store.set(cardKey(same.id), rec);
            await activateCard(rec);
        }
        toast(`已更新角色卡「${parsed.name}」，原有存档保留`, 'ok');
        return;
    }
    const now = new Date().toISOString();
    // 新卡 0 个存档：卡记录照写，聊天区是草稿（显示开场白，发第一条消息才建档；types.js「草稿」），activeChatId 留空
    const cardRec = { id: uid(), card: parsed, avatar: avatar ?? '', createdAt: now, usedAt: now, activeChatId: null };
    if (!switchTo) {
        // 只加不切：卡记录直接落盘（0 个存档，目录 'index:' 以后切到它时 loadIndex 现建），不碰 state；Meetup 下次画时读到它
        await store.set(cardKey(cardRec.id), cardRec);
        invalidateArchiveTab();
        return;
    }
    const chat = newChatRecord(cardRec.id, parsed.name);
    applyCardChat(cardRec, chat, { freshCard: true, freshChat: true, draft: true });
    startChat(0);
    markGreeting(0);
    await flushNow();
    redraw();
    });
    return ok && !cancelled;
};

/**
 * 「更新那张卡」的写法（导入同名卡选「更新那张卡」、说明书卡换新版都走这里）：卡记录里只换卡的内容（rec.card）和头像，
 * id、创建 / 使用时间、activeChatId、它名下的存档都不动。
 * 卡自带世界书的整本开关（Card.worldDisabled）是用户在这里设的，不是卡文件的内容：保留它
 *（和拖入同名世界书文件时保留它的开关是一个道理，见 books.js replaceBookEntries）。
 * 酒馆助手脚本（Card.scripts）以新卡文件为准：parsed 里没有这个键，旧卡在「脚本」页的改动随之丢掉（和卡自带正则一样）。
 * 头像：新的没有（JSON 卡）就保留原来的。
 */
function updateCardContent(rec, parsed, avatar) {
    if (rec.card?.worldDisabled === true) parsed.worldDisabled = true;
    rec.card = parsed;
    if (avatar) rec.avatar = avatar;
}

/**
 * 原地换掉一张已有卡的内容（说明书卡的版本更新用，ui/guide-card.js）：和导入同名卡选「更新那张卡」写的是同一种记录（updateCardContent），
 * 但【不切卡、不改使用时间、不提示】：
 *   - 就是当前卡：内存里的 state.card / state.avatar 跟着换，落盘、整页重画（历史楼层不动；草稿的第 0 楼由调用方决定要不要换）；
 *   - 别的卡：只改存储里那条记录（store.set，同「更新那张卡」给非当前卡写记录），不切过去。
 * quiet：被拒时不弹提示（同 addCard 的 quiet）。返回真的换了 = true。
 */
export const replaceCardContent = async (cardId, parsed, avatar, { quiet = false } = {}) => {
    if (quiet && (persist.stopped || ui.busy || persist.readOnly || working || restoreActive())) return false;
    let done = false;
    const ok = await op(async () => {
        const cur = cardId === persist.cardId;
        const rec = cur ? currentCardRec() : await store.get(cardKey(cardId));
        if (!rec) return;   // 这期间被删了：不复活
        updateCardContent(rec, parsed, avatar);
        if (cur) {
            state.card = rec.card; state.avatar = rec.avatar;
            if (!await flushNow()) throw new Error('没能保存');
            ui.rendered.clear();
            renderAll();
        } else {
            await store.set(cardKey(cardId), rec);
            invalidateArchiveTab();
        }
        done = true;
    });
    return ok && done;
};

/**
 * 往【另一张】卡（不是当前卡）的脚本末尾追加几项脚本（Feedback 附件「导入」选了别的卡时用，ui/phone/feedback/attach-import.js）。
 * 和 replaceCardContent 给非当前卡写记录是同一条路：op（生成中 / 只读 / 停止保存 / 上一个操作没做完时拒绝并提示）→ 读记录 → store.set(cardKey) → invalidateArchiveTab；
 * 不切卡、不碰内存里的 state.card。第一次改这张卡的脚本时把「跟着 raw」的树整份写进 card.scripts（和脚本页 ownTree 一样）。
 * items 是 scripts.js parseScriptFile 产出的（新 id、先关着）；信任指纹只看启用的脚本，所以放行过的卡导入后仍是放行状态。
 * 目标其实是当前卡 = 不处理（返回 false），调用方走脚本页的 importScriptFiles。
 * @returns {Promise<boolean>} 真的写进去了 = true
 */
export const appendCardScripts = async (cardId, items) => {
    if (!Array.isArray(items) || !items.length || cardId === persist.cardId) return false;
    let done = false;
    const ok = await op(async () => {
        const rec = await store.get(cardKey(cardId));
        if (!rec?.card) return;   // 这期间被删了
        if (!Array.isArray(rec.card.scripts)) rec.card.scripts = structuredClone(cardScripts(rec.card));
        rec.card.scripts.push(...items);
        await store.set(cardKey(cardId), rec);
        invalidateArchiveTab();
        done = true;
    });
    return ok && done;
};

/**
 * 「存档」页顶上的「写卡」：先找一张「还完全没动过的空白卡」（card-writer.js isPristineBlank）直接打开（不是当前卡就切过去），
 * 没有才新建——不然每点一次就多一张空卡。
 * 新建：造一张空白的酒馆 V2 卡（card-writer.js blankCard），交给上面的 addCard——和导入一张卡走同一条路
 * （新卡记录 + 第一个存档 + 切过去），存储、目录、切卡、导出都不另写一套。
 * 名字避开已有的卡（「新角色」「新角色 2」…），所以 addCard 不会弹「已经有同名卡、要不要更新」。
 * 开场白是空的：startChat 什么都不推，第一个存档是 0 楼（markGreeting 记下空开场白，untouched 照样认它「没动过」）。
 * 判断要读每张卡的记录和存档目录（当前卡用内存里的）；只读不写。
 * @returns {Promise<'reused'|'created'|false>} false = 没成（只读 / 生成中 / 停止保存 / 上一个操作没做完时 op 会拒绝并提示）
 */
export async function openBlankCard() {
    if (!canSwitch()) return false;
    const cards = await listCards();
    for (const c of cards) {
        const cur = c.id === persist.cardId;
        const rec = cur ? currentCardRec() : await store.get(cardKey(c.id));
        if (!rec) continue;
        const counts = (cur ? liveChats() : await cardChats(c.id)).map(x => x.count ?? 0);
        if (!isPristineBlank(rec.card, rec.avatar ?? '', counts)) continue;
        if (!cur && !await switchCard(c.id)) return false;
        return persist.cardId === c.id ? 'reused' : false;
    }
    const name = uniqueCardName(BLANK_CARD_NAME, cards.map(c => c.name));
    return (await addCard(blankCard(name), '')) ? 'created' : false;
}

/**
 * 当前存档「没动过」吗（给写卡页用：决定开场白下面那行提示怎么说、「当前」能不能换）。
 * 草稿按草稿的规矩判断（draftPristine：脚本一打开就写的变量不算动过）——用 untouched 的话，带「加载时写变量」脚本的卡
 * 一打开草稿就被认成「已经聊过」，写卡页里连开场白都换不了。
 */
export const chatUntouched = () => !!persist.chatMeta && (persist.draft ? draftPristine() : untouched());

/**
 * 开场白那一楼上的翻页（2026-12-09，照酒馆：第 0 楼的 swipe 就是各个开场白，酒馆 getOverswipeBehavior 对「还没动过的聊天」的第 0 楼是
 * PRISTINE_GREETING——两头绕回、箭头常显）。返回 {index, count}（index = 现在显示的是第几个，和 startChat 同一种数法：过滤掉空开场白之后的下标），
 * 不该翻时返回 null。该翻 = 全部满足：
 *   - 有卡、聊天正好只有开场白这一楼、这一楼是用开场白建的（chatMeta.greeting 在）；
 *   - 是草稿且还是「只看了开场白」（draftPristine），或者是以前留下的、没动过的旧存档（untouched）——聊过的存档不翻（要换开场白就点「新对话」）；
 *   - minCount：卡至少有几个开场白（界面上的翻页要 2 个；前端卡 setChatMessages({swipe_id}) 那条路 1 个也行）。
 * chat.js 的 updateSwipeControls / setGreetingAt、frame-host.js 的 setChatMessages 都用它判断，规矩只写这一处。
 */
export function greetingPager(minCount = 2) {
    const g = persist.chatMeta?.greeting;
    if (!persist.cardId || !g || state.chat.length !== 1 || state.chat[0]?.role !== 'assistant') return null;
    const c = card();
    const count = [c.firstMes, ...(c.alternateGreetings ?? [])].filter(Boolean).length;
    if (count < Math.max(1, minCount)) return null;
    if (!(persist.draft ? draftPristine() : untouched())) return null;
    const index = Number.isInteger(g.index) && g.index >= 0 && g.index < count ? g.index : 0;
    return { index, count };
}

/** 开场白翻页之后记下新的基线（chat.js setGreetingAt 改完第 0 楼调）：和新建时 markGreeting 同一个形状，草稿 / untouched 照样认它「没动过」 */
export function noteGreetingFlip(index) { markGreeting(index); }

/**
 * 「写卡」页改了开场白 / 名字之后：当前存档还「没动过」（untouched，只有用开场白建的那一楼）就原地用第 index 个开场白
 * （过滤掉空开场白之后的下标，和 startChat / 开场白下拉框同一种数法）重建那一楼，聊天区就是实时预览；否则不碰历史。
 * 存档是用哪个开场白开的、改动之后它变成第几个，由写卡页跟踪（card-writer.js trackedSlot），这里只管照做。
 * 做法同 newChat 里「原地换开场白」那一支（startChat + markGreeting），只是：
 *   - 不发酒馆事件（打字时每停一下就重建一次，发 CHAT_CREATED 会把脚本闹翻；楼层内容的变化由 renderAll 里的 reconcileScripts 推副本）；
 *   - 不经过 op（op 每次都先整个落盘，打字时太重）：拦截条件照 canSwitch / chatWriteBlocked 一样判断，楼层的落盘走 startChat 里的防抖 save()。
 * 「没动过」的判断本身已经保证没有外置记忆摘要、局部变量和建的时候一样（见 untouched），所以重建不会丢东西。
 * @param {number} index
 * @returns {'updated'|'kept'|'blocked'} kept = 这个存档已经聊过，新对话才会用到新的开场白
 */
export function refreshGreetingInPlace(index) {
    if (working || ui.switching || ui.busy || persist.readOnly || persist.stopped || restoreActive() || !persist.cardId) return 'blocked';
    if (!persist.chatMeta || !untouched()) return 'kept';
    // 旧的第 0 楼可能带着前端卡 iframe：先 unmountMessage 释放它的监听，再整体清掉（同 teardownChatUi）
    const box = $('#chat');
    for (const el of box.querySelectorAll('.mes_text')) unmountMessage(el);
    box.replaceChildren();
    startChat(index);
    markGreeting(index);
    return 'updated';
}

/**
 * 删除角色卡（连同它的全部存档）。
 * 这张卡自带的正则里有启用的：不走普通确认，弹 regex-delete.js 的三选一框（移动至全局 / 丢弃 / 取消）。
 * 选「移动」：先把正则加进全局并落盘（moveAndFlush），再删；删除那一步失败就把加进去的撤回（undoMove）。
 * 删非当前的卡也一样：它的正则从存储里的卡记录读（非当前的卡不在 state 里）；当前卡在 op 开头已经 flushNow，存储里的就是最新的。
 *
 * 额外世界书里绑定了这张卡的（books[].cards 里有它的 id）：把这个 id 去掉（books.js unbindCardFromBooks），
 * 新的 global 和删卡的那些键放在【同一个事务】里写（state.js globalWriteOp）——要么卡删了、绑定也清了，要么都没发生。
 * 去掉后 cards 变空的书保持「只对指定的卡」，于是不再对任何卡生效；不删书，也不悄悄变成对所有聊天生效。
 * 事务失败：state.books 换回原来的（卡还在，绑定也该还在），再撤回移动的正则。
 */
export const deleteCard = (cardId, { confirmed = false } = {}) => op(async () => {   // confirmed：批量删除已经统一确认过，不再逐张问（启用正则的去向照问）
    const info = (await listCards()).find(c => c.id === cardId);
    if (!info) return;
    const enabled = enabledScripts((await store.get(cardKey(cardId)))?.card?.regexScripts);
    let moved = null;
    // 手机里用到这张卡的会话（用户定的）：不删，留着只能看——确认框里说一句。数不出来（读手机目录失败）就不说，不挡删卡
    let phoneN = 0;
    try { phoneN = await sessionsUsingCard(cardId); } catch (e) { console.warn('数手机会话失败', e?.message ?? e); }
    const what = `删除角色卡「${info.name}」以及它的 ${info.chatCount} 个存档？删掉就找不回来了。`
        + (phoneN ? `\n有 ${phoneN} 个手机会话用到它：会话会留着、能看，但不能再聊。` : '');
    if (enabled.length) {
        const fate = await askRegexFate({ kind: 'card', title: what, scripts: enabled });
        if (!fate) return;
        if (fate === 'move') { moved = await moveAndFlush(enabled); if (!moved) return; refreshRegexViews(); }
    } else if (!confirmed) {
        if (!await confirmBox(what, { title: '删除角色卡', ok: '删除', danger: true })) return;
        // 确认框开着时在 op 里（别的存档操作、生成进不来）；仍核对标签页没变只读 / 停止保存、卡还在（下面的键按现在的存储重新列）
        if (persist.readOnly) { toast(readOnlyText(), 'error'); return; }
        if (persist.stopped) { toast(STOPPED_TEXT, 'error'); return; }
        if (!await store.get(cardKey(cardId))) { toast('这张卡已经不在了', 'error'); return; }
    }
    // 卡的运行时数据（脚本变量、角色卡变量，cardvars.js）、聊天背景图（cardbg.js）和卡在同一个事务里删
    const keys = [cardKey(cardId), indexKey(cardId), cardVarsKey(cardId), cardBgKey(cardId),...await store.keys(chatPrefix(cardId))];
    const isCurrent = cardId === persist.cardId;
    if (isCurrent) applyCardChat(null, null);   // 先离开，之后的保存不会再写回这张卡
    const booksBefore = state.books;
    const unbound = unbindCardFromBooks(state.books, cardId);
    if (unbound.changed) state.books = unbound.list;
    const gw = unbound.changed ? globalWriteOp() : null;
    try {
        await store.batch([...keys.map(k => ({ del: k })), ...(gw ? [gw.op] : [])]);
        gw?.done();
        // 「允许直接操作页面」的信任记录（localStorage，不在这个事务里）：卡删掉了就一起删，免得同一个卡 id 从备份里回来时又是开的
        forgetTrust(cardId);
    } catch (e) {
        if (unbound.changed) state.books = booksBefore;
        if (moved) await undoMove(moved);   // 卡还在，说好保留的正则别多出一份
        throw e;
    }
    if (isCurrent) {
        const next = (await listCards())[0];
        const rec = next ? await store.get(cardKey(next.id)) : null;
        if (rec) await activateCard(rec);
        else { await flushNow(); redraw(); }
    }
    // 世界书页、拼装预览跟着变（解绑之后那几本书对谁都不生效了）
    if (unbound.changed) { save(); if (!isCurrent) renderAll(); }
    toast(`已删除「${info.name}」和 ${info.chatCount} 个存档${moveSummary(moved)}${unbound.changed ? `；${unbound.changed} 本世界书解除了和它的绑定` : ''}`, 'ok');
});

// ───────────────────────────── 酒馆 .jsonl ─────────────────────────────

const safeFileName = s => String(s).replace(/[\\/:*?"<>|\r\n]+/g, '-').trim() || 'chat';

/** 导出酒馆的 .jsonl。默认导出当前存档（用 state，包括还没保存的）；指定了别的存档就读存储里那条记录，不动 state */
export async function exportChat(cardId = persist.cardId, chatId = persist.chatId) {
    if (cardId === persist.cardId && chatId === persist.chatId) {
        const rec = { ...(persist.chatMeta ?? { name: `${card().name} - 未保存`, createdAt: new Date().toISOString() }), messages: state.chat, variables: state.variables.local };
        const text = serializeChatFile(rec, { userName: state.persona.name || 'User', characterName: card().name });
        download(`${safeFileName(rec.name)}.jsonl`, text);
        toast(`已导出 ${state.chat.length} 楼`, 'ok');
        return;
    }
    const [rec, cardRec] = await Promise.all([store.get(chatKey(cardId, chatId)), store.get(cardKey(cardId))]);
    if (!rec) return void toast('这个存档已经不在了', 'error');
    download(`${safeFileName(rec.name)}.jsonl`, serializeChatFile(rec, { userName: state.persona.name || 'User', characterName: cardRec?.card?.name ?? '?' }));
    toast(`已导出 ${rec.messages.length} 楼`, 'ok');
}

/**
 * 一个 .jsonl 变成某张卡（默认当前卡）下的一个新存档，并切过去。
 * 导进另一张卡（cardId）：同一个 op 里，文件确认能读之后才先切到那张卡（activateCard，和切换卡一样），再照常导入；
 * 文件读不出来就不切。
 * 一次导好几个文件时（import-chats.js）：quiet = true 不弹每个文件自己的提示（由调用方汇总），结果写进 out：
 *   成功时 out.chatId / out.count，读不出来时 out.why（人话原因）。
 */
export const importChatFile = (file, cardId = persist.cardId, { quiet = false, out = {} } = {}) => op(async () => {
    const parsed = parseChatFile(await file.text());
    if (!parsed.messages.length && !Object.keys(parsed.stHeader).length) {
        out.why = `「${file.name}」里没有读出任何消息，不像酒馆的聊天记录`;
        if (!quiet) toast(out.why, 'error');
        return;
    }
    if (cardId && cardId !== persist.cardId) {
        const target = await store.get(cardKey(cardId));
        if (!target) throw new Error('这张卡已经不在了');
        await activateCard(target);
    }
    ensureCardRecord();
    const c = card();
    const now = new Date().toISOString();
    const rec = {
        id: uid(), cardId: persist.cardId, name: file.name.replace(/\.jsonl$/i, '') || parsed.name || `${c.name} - 导入`,
        createdAt: parsed.createdAt ?? now, updatedAt: now,
        messages: parsed.messages, variables: parsed.variables, stHeader: parsed.stHeader,
        // 作者注释（头的 chat_metadata.note_*）：全是默认值时 parsed.authorNote 为 null，不写这个字段
        ...(parsed.authorNote ? { authorNote: parsed.authorNote } : {}),
        // 锁定的人设（头的 chat_metadata.persona，只认我们导出的 smalltalk-<id>.png，见 chatfile.js 文件头）：
        // 这里有这个人设 → 切过去时人设跟着换（applyCardChat）；没有 → applyCardChat 去掉它，建档时记成现在的人设
        ...(parsed.personaId ? { personaId: parsed.personaId } : {}),
    };
    applyCardChat(currentCardRec(), rec, { freshChat: true });
    persist.cardMeta.activeChatId = rec.id;
    await flushNow();
    redraw();
    out.chatId = rec.id; out.count = parsed.messages.length;
    if (quiet) return;

    const bits = [`已导入 ${parsed.messages.length} 楼`];
    if (parsed.warnings.length) bits.push(`${parsed.warnings.length} 处问题已跳过（详见控制台）`);
    // 隐藏楼层现在认了（消息上的 hidden，见 chatfile.js）：导入后仍是隐藏的，照常显示但不发给模型
    if (parsed.hiddenCount) bits.push(`${parsed.hiddenCount} 楼在酒馆里是隐藏的，导入后仍是隐藏的（不会发给模型）`);
    // 「明显是别的角色」：文件里的角色名和回复者名字都对不上当前卡
    const speakers = new Set(parsed.messages.filter(m => m.role === 'assistant').map(m => m.name));
    const other = parsed.characterName && parsed.characterName !== c.name && !speakers.has(c.name);
    if (other) bits.push(`注意：这份记录看起来属于「${parsed.characterName}」，而当前角色卡是「${c.name}」`);
    if (parsed.warnings.length) console.warn(`导入「${file.name}」：`, parsed.warnings);
    toast(bits.join('；'), other || parsed.warnings.length ? 'error' : 'ok');
});

/**
 * 「分支」（每楼操作按钮里；酒馆 bookmarks.js branchChat / createBranch）：把当前存档第 0..i 楼（含 i）深拷贝成同一张卡下的一个新存档，并切过去；
 * 原存档不动。不弹确认（不破坏任何东西）。和建档 / 导入一样全程在 op 里：生成中、只读、停止保存、上一个操作没做完都被拒（op 里已提示）。
 *   - 消息整条带过去（候选、隐藏标记、楼层变量、记忆摘要字段都在消息上）。不发任何请求、不重压：
 *     截断点切进了一个外置记忆合并段（锚在后面被丢掉的楼里）→ 照「删这一楼及之后」同一个函数 invalidateBeforeTruncate 拆掉那一段，
 *     留下的成员回到「待压缩」（和删楼一样；这里不主动触发压缩）。
 *   - 存档级：作者注释、personaId、greeting、stHeader 原样带（stHeader.chat_metadata 里的 integrity 去掉、main_chat 记原存档名，同酒馆）；
 *     划线【不带】（新存档从零条开始，免得 Clippings 里同一段话重复出现；原存档的划线不动）；局部变量带【当前值】（回不到那一楼时的值，酒馆也是带当前元数据）。
 *   - 酒馆在原消息 extra.branches 里记分支名单，这里不记（从简）。
 *   - 事件：切存档时 CHAT_CHANGED 自然会发（epoch 变了）；酒馆分支走 openCharacterChat，不发 CHAT_CREATED，这里也不发。
 * 草稿（还没建档，只看着开场白）→ 提示一句不做事。epoch = 按钮所在那批楼层的存档，换了就不做。
 *   - opts.swipe（2026-12-13，旧楼层的候选查看器 chat.js peekSwipe）：点分支时第 i 楼正在【查看】第 k 个候选（不是存档里选中的那个）→
 *     只在【拷贝出来的】消息上切到 k（chatfile.js selectSwipe：content / swipe_id 换成 k，这一楼的摘要、记忆表格改动、「原文改过」作废），
 *     再按「这一轮整个换了」走 invalidateTurnAt（在合并段里的话那一段拆掉）——和最后一楼真换候选（chat.js swipe）同一套作废规则，
 *     新存档里这一轮回到待压缩（这里照旧不主动发压缩请求，等正常时机）。楼层变量 / MVU 状态是按候选各存一份的（script-sync.js），
 *     切到 k 就自动用 k 那份，第 i 楼在新存档里是最后一楼、后面没有楼依赖它，所以不重算；局部变量照旧带原存档的当前值。
 *     原存档一个字不动（state.chat 不碰）。k 不合法（越界 / 就是选中的那个）= 和不带这个参数一样。
 */
export const branchChat = (i, epoch = persist.epoch, { swipe = null, greeting = null } = {}) => {
    if (epoch !== persist.epoch) return Promise.resolve(false);
    if (persist.draft || !persist.chatMeta) { toast('还没有内容可分支', 'error'); return Promise.resolve(false); }
    return op(async () => {
        if (epoch !== persist.epoch || !persist.chatMeta || persist.draft || !state.chat[i]) throw new Error('这一楼已经不在了');
        const now = new Date().toISOString();
        const messages = structuredClone(state.chat.slice(0, i + 1));
        invalidateBeforeTruncate(messages, i + 1);
        // 带着正在查看的候选分支（见上面 opts.swipe）：只改拷贝，selectSwipe 对选中的那个 / 越界返回 false = 什么都不改
        if (Number.isInteger(swipe) && messages[i].role === 'assistant' && selectSwipe(messages[i], swipe)) invalidateTurnAt(messages, i);
        const meta = structuredClone(persist.chatMeta);
        // 第 0 楼正在查看卡里的第 index 个开场白（chat.js peekGreetingAt / peekedGreeting）：只在拷贝上把第 0 楼换成它的文字（宏替换、永久正则已经做过），
        // 新存档的 greeting 基线跟着换成它——和「开场白翻页」之后的状态同一个形状。第 0 楼不存候选，所以不走 selectSwipe；摘要类字段一并作废。
        // 楼层变量 / MVU 的初始值不为此重算：新存档第 0 楼带的还是原存档那一楼的值。
        if (i === 0 && greeting && typeof greeting.text === 'string' && Number.isInteger(greeting.index)) {
            const m0 = messages[0];
            m0.content = greeting.text;
            for (const k of ['memory', 'memoryError', 'memoryStale', 'memoryTable']) delete m0[k];
            meta.greeting = { ...(meta.greeting ?? {}), index: greeting.index, text: greeting.text };
        }
        const base = String(meta.name ?? '').replace(/ 分支(?: \(\d+\))?$/, '') || card().name;
        const taken = Object.values(persist.index?.chats ?? {}).map(c => c?.name).filter(n => typeof n === 'string');
        const name = uniquePresetName(`${base} 分支`, taken);
        const rec = { ...meta, id: uid(), cardId: persist.cardId, name, createdAt: now, updatedAt: now, messages, variables: structuredClone(state.variables.local ?? {}) };
        delete rec.highlights;   // 划线不带（用户定：带过去的话 Clippings 里同一段话会在两个存档下各出现一条）
        const hd = rec.stHeader?.chat_metadata;
        if (hd && typeof hd === 'object') { delete hd.integrity; hd.main_chat = meta.name; }
        applyCardChat(currentCardRec(), rec, { freshChat: true });
        persist.cardMeta.activeChatId = rec.id;
        await flushNow();
        redraw();
        toast(`已分支到新存档「${name}」`, 'ok');
    });
};

// ───────────────────────────── 界面 ─────────────────────────────

export function bindArchive() {
    // 存档写完后：「存档」页里的楼数 / 名字跟着刷新（楼数只在写完时更新，生成中的每个 token 不重画整页）
    persist.onFlushed = () => { invalidateArchiveTab(); };
    // 关页面前把还在防抖里的改动写下去。pagehide 里发起的 IndexedDB 写入浏览器一般会让它做完，
    // 但不是规范保证（比如进程被直接杀掉）；所以平时的防抖只有 400 ms，最多丢这么一小段。
    addEventListener('pagehide', () => { flushNow(); });
    addEventListener('beforeunload', () => { flushNow(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushNow(); });
}
