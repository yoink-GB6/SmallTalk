// 后退键（层栈）：让浏览器 / 安卓系统的「后退」在这个单页应用里 = 关掉最上面那一层界面。
//
// 为什么要它：整个应用是一个固定网址的单页，打开手机、进应用、开抽屉、开弹框都不进浏览器历史，
// 安卓上按一下系统后退键（或侧滑手势）就直接离开页面了。现在每打开一层界面就往历史里压一条「空」条目
// （history.pushState，网址不变：存档和源绑定、离线缓存也按固定路径，所以不加 hash 不改路径），
// 用户按后退时浏览器退回上一条、派发 popstate，我们就把最上面那一层关掉。
//
// ── 两个概念 ──
//   · 层栈 stack：现在开着的界面层，从下到上。每层 {id, group, close, closed}；close() = 「后退时怎么关它」。
//   · 历史条目：我们压进去的每一条的 state 是 {stNav: 本次页面会话的随机号, stLayer: 第几层}。
//     「当前条目是第几层」= depthOf(history.state)；不是我们这次页面压的（刷新前留下的、直通模式的卡脚本自己压的、
//     页面本来那一条）一律当第 0 层——不认识的 state 永远不会让我们出错。
//   我们只维护一件事：当前条目的层数 == stack.length。层多了就 pushState 补上，层少了就 history.go(-差) 退掉。
//   条目之间没有区别（只是计数），所以「关掉中间某一层、同时又开了另一层」只要总数不变就什么都不用做。
//
// ── 两种登记方式 ──
//   1. pushLayer(close, {id}) → 句柄 {done()}：一层界面打开时调；界面自己把它关了（点返回、点遮罩、Esc……）时调 done()，
//      对应的那条历史跟着退掉。抽屉、手机里的小菜单用这个。
//   2. defineLayerGroup(名字, derive) → refresh()：一组层由某个模块的状态「算」出来（derive 返回 [{id, close}]，从下到上）。
//      状态变了调 refresh()，这里按 id 和上次的列表比：前面相同的保留（换成新的 close），后面的删掉、新的接上。
//      手机（手机 / 应用 / 应用里的下一级）和页内弹框用这个：带目标的跳转一次换好几层，也只是「重算一遍」，
//      之后后退照样一层层退；某一层的 close 没关成（被拒绝了）时，重算会把它补回来、历史也跟着补回来（自愈）。
//
// ── 时序（最容易出 bug 的地方）──
//   · history.go() 是异步的：调了之后要等 popstate 才知道退到了哪。退的途中（pending）不再发任何 pushState / go，
//     状态变化先只记在 stack 里，等 popstate 到了再一起对一次账（flush）。所以连续快速开开关关不会丢、不会乱。
//   · 我们自己 go() 引起的 popstate 和用户按后退的 popstate 靠 pending 区分：pending 期间来的 popstate 只对账、不关任何层，
//     所以「界面自己关了一层 → 退掉一条历史」不会再被当成「用户后退」再关一层。
//   · 一次 popstate 可能跳过好几条（长按后退选更早的、history.go(-3)）：关到层数等于新条目的层数为止，从上往下一层层关。
//   · 前进键：被关掉的那层没法通用地重新打开，所以前进到一条「已经没有对应层」的条目时，直接退回去（看起来什么都没发生）。
//   · 页面刷新：界面回到初始状态（stack 为空），刷新前留下的条目都当第 0 层，后退时什么都不关；
//     能不能退回那些条目、退回时浏览器会不会重新载入页面，由浏览器决定，我们不报错、不卡住。
//   · 根层（stack 为空）时按后退 = 浏览器默认行为（离开页面 / 退出主屏幕应用），我们没压任何条目，也就不拦。
//   · 拦不住的情况：setBackBlocker 登记的条件为真时（恢复备份的遮罩、首次指引这类必须处理完的遮盖），后退不关任何层，
//     只把历史补回去（等于这次后退没发生）。
//   · 自己 go() 了却一直等不到 popstate（不该发生，防御）：等 3 秒就放弃，把当前条目改写成现在的层数，免得永远卡在 pending。
//   · 浏览器对 pushState 有频率限制（Chrome 10 秒 200 次左右会忽略多出来的）：每压一条都核对 history.state 真的变了，
//     没变就停下，下次再补；层数永远以 history.state 为准，所以绝不会 go() 退到我们没压过的条目、把页面退走。
//
// 后退只是关界面：close() 都是现有的「返回 / 取消」处理函数，生成中、只读标签页里也一样，不额外写任何数据。
// 页面里的沙箱 iframe（前端卡、脚本）拿不到主页面的 history；直通模式的卡脚本自己 pushState / back 时，
// 我们最多多关或少关一层，不会报错。
//
// 本模块不导入任何别的模块（别人来调它），也不在顶层碰 window：第一次用到时才挂 popstate（单元测试在 Node 里导入也不会出事）。

/** 本次页面会话的随机号：用来分辨「这次页面压的条目」和刷新前 / 别人压的 */
const SESSION = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const PENDING_GIVE_UP_MS = 3000;

/** @type {{id: string, group: string|null, close: (() => any)|null, closed: boolean}[]} */
const stack = [];
/** @type {Map<string, () => {id: string, close: () => any}[]>} */
const groups = new Map();
let pending = null;      // 我们自己调了 history.go，还在等 popstate：setTimeout 的句柄
let scheduled = false;   // 对账已经排进微任务了
let inited = false;
let blocker = null;

/** 一个历史条目的 state 对应第几层：不是这次页面压的一律 0 */
function depthOf(st) {
    if (!st || typeof st !== 'object' || st.stNav !== SESSION) return 0;
    const n = st.stLayer;
    return Number.isInteger(n) && n > 0 ? n : 0;
}
const curDepth = () => { try { return depthOf(history.state); } catch { return 0; } };

function ensureInit() {
    if (inited || typeof window === 'undefined') return;
    inited = true;
    window.addEventListener('popstate', onPop);
}

/** 排一次对账（同一轮里的多次变化合并成一次） */
function schedule() {
    if (scheduled || !inited) return;
    scheduled = true;
    queueMicrotask(flush);
}

/** 对账：让当前历史条目的层数等于 stack.length */
function flush() {
    scheduled = false;
    if (pending) return;               // 还在等自己那次 go() 的 popstate：到了再对
    const want = stack.length;
    let at = curDepth();
    if (at < want) {
        while (at < want) {
            try { history.pushState({ stNav: SESSION, stLayer: at + 1 }, ''); } catch { break; }
            if (curDepth() !== at + 1) break;   // 被浏览器限流忽略了：停下，下次有变化时再补
            at++;
        }
    } else if (at > want) {
        pending = setTimeout(giveUp, PENDING_GIVE_UP_MS);
        try { history.go(want - at); } catch { clearTimeout(pending); pending = null; }
    }
}

function giveUp() {
    pending = null;
    try { history.replaceState({ stNav: SESSION, stLayer: stack.length }, ''); } catch { /* 不行就算了 */ }
    schedule();
}

function onPop(e) {
    const p = depthOf(e.state);
    if (pending) {                     // 我们自己 go() 的那次：只对账，不关任何层
        clearTimeout(pending);
        pending = null;
        schedule();
        return;
    }
    if (p < stack.length && !(blocker && safe(blocker))) closeDownTo(p);
    // p > stack.length：前进到已经没有对应层的条目 → 对账时退回去；被拦住时 → 对账时把历史补回去
    schedule();
}

function safe(fn) { try { return fn(); } catch (err) { console.error(err); return false; } }

/** 用户后退到了第 p 层：从上往下一层层关，直到只剩 p 层 */
function closeDownTo(p) {
    let need = stack.length - p;       // 最多关这么多次（某层的 close 又补了层也不会死循环）
    while (need-- > 0 && stack.length > p) {
        const layer = stack.pop();
        layer.closed = true;           // 先标记：close() 里界面再调 done() / refresh() 时不会重复处理这一层
        try { layer.close?.(); } catch (err) { console.error('后退时关闭界面层出错', layer.id, err); }
    }
    // 状态算出来的那几组再算一遍：没关成的层会被补回来（对账时历史也补回来）
    for (const name of groups.keys()) refreshGroup(name);
}

/**
 * 一层界面打开了：登记「后退时怎么关它」。
 * @param {() => any} close   后退时调（等同于点这一层的「返回 / 取消」，绝不能等同于确认）
 * @param {{id?: string}} [o]  id 只用于调试（navState 里看得到）
 * @returns {{done: () => void, readonly open: boolean}}  done()：这层被界面上的操作自己关掉了，对应的历史跟着退掉；重复调用无害
 */
export function pushLayer(close, { id = 'layer' } = {}) {
    ensureInit();
    const layer = { id, group: null, close, closed: false };
    stack.push(layer);
    schedule();
    return {
        done() {
            if (layer.closed) return;
            layer.closed = true;
            const i = stack.indexOf(layer);
            if (i >= 0) stack.splice(i, 1);
            schedule();
        },
        get open() { return !layer.closed; },
    };
}

/**
 * 登记一组「由状态算出来」的层（见文件头）。同名再登记 = 换掉 derive。
 * @param {string} name
 * @param {() => {id: string, close: () => any}[]} derive  从下到上；id 在组内要能区分「是不是同一层」
 * @returns {() => void} refresh：状态变了就调（便宜，可以多调）
 */
export function defineLayerGroup(name, derive) {
    ensureInit();
    groups.set(name, derive);
    const refresh = () => refreshGroup(name);
    refresh();
    return refresh;
}

function refreshGroup(name) {
    const derive = groups.get(name);
    if (!derive) return;
    let list;
    try { list = derive() || []; } catch (err) { console.error('算界面层出错', name, err); return; }
    const cur = stack.filter(l => l.group === name);
    let k = 0;
    while (k < cur.length && k < list.length && cur[k].id === list[k].id) { cur[k].close = list[k].close; k++; }
    if (k === cur.length && k === list.length) return;   // 没变
    for (const l of cur.slice(k)) { l.closed = true; stack.splice(stack.indexOf(l), 1); }
    // 新的接在这一组剩下的最后一层后面；这一组一层都不剩就放到最上面
    let at = k > 0 ? stack.indexOf(cur[k - 1]) + 1 : stack.length;
    for (const it of list.slice(k)) stack.splice(at++, 0, { id: String(it.id), group: name, close: it.close, closed: false });
    schedule();
}

/** 登记「现在后退不该关任何东西」的条件（恢复备份的遮罩、首次指引……）。只有一个位置，后登记的换掉先登记的 */
export function setBackBlocker(fn) { ensureInit(); blocker = fn; }

/** 调试 / 测试用：现在的层（从下到上）、当前历史条目的层数、是不是在等自己那次 go() */
export function navState() {
    return { layers: stack.map(l => l.id), depth: curDepth(), pending: !!pending };
}
