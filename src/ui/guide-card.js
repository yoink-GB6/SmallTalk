// 说明书卡（「帝pseek」）的界面层：启动时自动放进去 / 换成新版、Meetup「导入」菜单里的「导入说明书」。
// 纯规则（标识兼版本号、文件地址）在 ../guide-card.js；卡的内容在 presets/guide-card.json + presets/guide-card-avatar.jpg；契约见 types.js「说明书卡」。
//
// 规矩（2026-12-09 用户定）：
//   - 所有人都会多这一张卡，老用户也是：页面启动、存档层就绪之后，这个浏览器还没自动放过（localStorage GUIDE_PLACED_KEY）、
//     而且现在没有带标识的卡 → 走现成的导入卡函数（archive.js addCard）加进去，然后记下标记；已经有带标识的卡 → 只记标记、不放。
//     标记记下之后永不再自动放，所以删了不会自己回来（要回来走「导入说明书」，加进来的自然是最新版）。
//   - 不打断老用户：已经有别的卡时只加不切（addCard 的 switchTo: false），当前卡 / 存档 / 聊天区都不动，Meetup 列表里多一张；
//     一张卡都没有的新用户，加完就停在这张卡上（草稿：聊天区是第一个开场白，0 个存档）。
//   - 版本更新（「悄悄换成新版」）：同一个时机、同样的前置条件下，存储里每张带标识的卡，版本号比项目文件里的小 → 原地换成新版
//     （archive.js replaceCardContent，和导入同名卡选「更新那张卡」写的是同一种记录：卡的内容和头像换掉，id、时间、存档、当前存档指向都不动；
//     用户对这张卡的修改不保留，卡自带世界书的整本开关保留）。不切卡、不弹框、不出 toast；就是当前卡且聊天区是草稿时，第 0 楼换成新的第 1 页开场白。
//     导出再导入的副本也带着标识，一样会被当成说明书卡更新。
//   - 不该写的时候（只读标签页、被顶掉写入权、停止保存、正在恢复备份、生成中 / 上一个操作没做完）不放、不换、也不记标记，下次启动再试；
//     读不到文件（离线又没缓存）同样悄悄放弃、不弹错误、不挡启动。两个标签页同时开：只有拿到写入权的那个（不是只读）会动。
//   - 恢复备份带进来一张带标识的卡：之后启动时「已经有了」→ 只记标记（版本旧就换新），不会再多放一张；菜单项也随之不显示。
//   - 不发任何模型请求。
//
// UI 模块之间有循环依赖（archive.js → tab-archive.js → 本文件 → archive.js）：本文件顶层语句不调用兄弟 ui 模块的函数，只在函数体里用。

import { store } from '../store.js';
import { guideVersions } from './card-thumbs.js';
import { cardKey } from '../migrate.js';
import { parseCard } from '../card.js';
import { guideVersionOf, isGuideCardRaw, GUIDE_CARD_URL, GUIDE_AVATAR_URL } from '../guide-card.js';
import { toast, readDataUrl } from './dom.js';
import { state, persist } from './state.js';
import { addCard, replaceCardContent, refreshGreetingInPlace } from './archive.js';
import { restoreActive } from './backup.js';
import { renderAll } from './shell.js';   // 循环依赖：只在函数体里调用

/** localStorage：自动放过一次之后是 '1'（这台设备的记号；登记在 data-inventory.js 的 LOCAL_STORAGE_PREFS，不进备份） */
export const GUIDE_PLACED_KEY = 'smalltalk.guideCardPlaced';

// 【给测试留的开关】浏览器测试（browser-tests/harness.mjs 的 setNoBootPhone，startEdge 默认调）在整个测试浏览器里放 cookie「smalltalk_test_no_guide=1」，
//   页面看到它就不自动放 / 换说明书卡（不然每个测试一启动都多一张卡，几十个脚本的断言全要改）。和 phone.js 的 smalltalk_test_phone_closed 同一个做法；
//   真实用户的浏览器里没有这个 cookie（页面自己从不写它）。要测的脚本（guide-card-ui）把它删掉再刷新。只挡启动时的自动动作，「导入说明书」照常能用。
const TEST_NO_GUIDE_COOKIE = 'smalltalk_test_no_guide=1';
const testNoGuide = () => { try { return document.cookie.split(/;\s*/).includes(TEST_NO_GUIDE_COOKIE); } catch { return false; } };

const placedAlready = () => { try { return localStorage.getItem(GUIDE_PLACED_KEY) === '1'; } catch { return false; } };
const markPlaced = () => { try { localStorage.setItem(GUIDE_PLACED_KEY, '1'); } catch { /* 无痕窗口写不进去：下次启动再看一次（有卡就只是再记一次） */ } };

/** 现在不该自动动（不弹提示，也不记标记）：同 archive.js canSwitch 的条件 + 恢复备份中 */
const bootBlocked = () => persist.readOnly || persist.writerLost || persist.stopped || persist.paused || restoreActive();

/**
 * 现在所有带标识的卡：{list: [{id, version}], plain: Set<键>, guides: Map<键, {id, version}>}。只读不写。
 * 当前卡看内存里的（可能还没落盘），它在存储里的那条记录不读；其余读存储里的卡记录。
 *
 * 【读多少】（2026-12-11 起、2026-12-12 改）：卡记录里带着整张头像的 data URL（常常几 MB），整条读出来要在主线程上反序列化。
 * 现在版本号记在卡目录项里（cardlist:<id> 的 guide 字段，和卡记录同一个事务写，card-thumb.js），这里只读目录项（小）；
 * 只有目录项缺的老数据才读那一张卡记录（读一遍就建好目录项、不再读）。真要换新内容时 replaceCardContent 才读那一张整条记录。
 *   - prev（上一次扫描的结果）这个参数还留着（initGuideCard 读文件前后各判断一次），现在两次都是读目录项，不再有区别；
 *   - firstOnly：只要知道「有没有」（「导入说明书」菜单项），找到第一张就停。
 * 读存储出错就抛（调用方当作「这次什么都不做」）。
 * @param {{prev?: {plain: Set<string>, guides: Map<string, {id: string, version: number}>}, firstOnly?: boolean}} [opts]
 */
async function guideCards({ prev = null, firstOnly = false } = {}) {
    const list = [], plain = new Set(), guides = new Map();
    const curId = persist.cardId;
    const curKey = curId ? cardKey(curId) : null;
    if (curId && guideVersionOf(state.card?.raw) > 0) {
        list.push({ id: curId, version: guideVersionOf(state.card.raw) });
        if (firstOnly) return { list, plain, guides };
    }
    const keys = (await store.keys('card:')).filter(k => k !== curKey);   // 当前卡：上面已经按内存里的算过（存储里的可能是旧的）
    // 版本号从卡目录项里读（card-thumbs.js guideVersions，目录项缺的老数据读那一张卡记录建，整条记录最多读一遍并留给补小头像用），不再每张卡整条读
    const versions = await guideVersions(keys.map(k => k.slice('card:'.length)));
    for (const k of keys) {
        const id = k.slice('card:'.length);
        if (!versions.has(id) || id === curId) continue;   // 这期间被删了 / 就是当前卡
        const v = versions.get(id);
        if (!(v > 0)) { plain.add(k); continue; }
        const g = { id, version: v };
        guides.set(k, g);
        list.push(g);
        if (firstOnly) break;
    }
    return { list, plain, guides };
}

/** 现在有没有带标识的卡（「导入说明书」菜单项用）。读存储出错就当「有」（宁可这次不显示，也别在读不全的时候多放一张） */
export async function guideCardPresent() {
    try { return (await guideCards({ firstOnly: true })).list.length > 0; } catch (e) {
        console.warn('说明书卡：读卡列表失败', e?.message ?? e);
        return true;
    }
}

/**
 * 取随页面带的卡文件 → {raw, avatar}。卡文件读不到 / 不是说明书卡就抛错；头像读不到不算失败（这张卡就没头像）。
 * 离线时由离线缓存（打包清单里有 presets/）回答；本地版由 server.mjs 的静态文件回答。
 * 每张卡要自己的一份 Card 对象：用 parseCard(structuredClone(raw)) 现做，别让两张卡共用同一个对象。
 */
async function loadGuideCard() {
    const r = await fetch(GUIDE_CARD_URL, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`读不到说明书卡（${r.status}）`);
    const raw = await r.json();
    if (!isGuideCardRaw(raw)) throw new Error('说明书卡文件里没有标识');
    let avatar = '';
    try {
        const a = await fetch(GUIDE_AVATAR_URL, { cache: 'no-cache' });
        if (a.ok) avatar = await readDataUrl(await a.blob());
    } catch (e) { console.warn('说明书卡：头像没读到', e?.message ?? e); }
    return { raw, avatar };
}
const freshCard = raw => parseCard(structuredClone(raw));

/**
 * 启动时调一次（app.js，不 await、不挡启动）。规则见文件头。任何失败都只在控制台记一行。
 */
export async function initGuideCard() {
    try {
        if (testNoGuide() || bootBlocked()) return;
        // 卡记录整条读只读这一遍（理由见 guideCards）；放过了、又一张都没有（删掉了）就到此为止，连卡文件都不取
        const first = await guideCards();
        if (!first.list.length && placedAlready()) return;   // 删掉了：不放回来（也不用读文件）
        const { raw, avatar } = await loadGuideCard();
        const latest = guideVersionOf(raw);
        // 读文件的这段时间里状态可能变了（变只读、开始恢复、别处已经放了一张……）：按现在的情况再判断一次。
        // 复查只读这期间新出现的卡记录（prev），上一遍读过的不再整条读
        if (bootBlocked()) return;
        const have = (await guideCards({ prev: first })).list;
        if (have.length) {
            markPlaced();
            for (const g of have) {
                if (g.version >= latest || bootBlocked()) continue;
                const cur = g.id === persist.cardId;
                const wasDraft = cur && persist.draft;
                if (!await replaceCardContent(g.id, freshCard(raw), avatar, { quiet: true })) continue;
                // 当前开着的就是它、聊天区还是草稿（只看了开场白）：第 0 楼换成新的第 1 页开场白（聊过的存档不动历史楼层）
                // refreshGreetingInPlace 里 startChat 先画、markGreeting 后记基线：画的那一刻基线还是旧开场白，第 0 楼的翻页（greetingPager）判成「动过了」不显示，
                // 所以记完基线再整页画一次，「◀ 1/2 ▶」才会出来
                if (wasDraft && persist.draft && persist.cardId === g.id && refreshGreetingInPlace(0) === 'updated') renderAll();
            }
            return;
        }
        if (placedAlready()) return;
        // 一张卡都没有（没卡状态、聊天区是空的）= 新用户：加完停在它上面；否则只加不切
        const fresh = !persist.cardId && !state.chat.length;
        if (await addCard(freshCard(raw), avatar, { asNew: true, switchTo: fresh, quiet: true })) markPlaced();
    } catch (e) {
        console.warn('说明书卡：这次没放 / 没换成，下次启动再试', e?.message ?? e);
    }
}

/**
 * Meetup「导入」菜单的「导入说明书」：用户主动点的，加完切到它（和导入一张卡一样）。已经有了就只提示一句。
 * 被拒（只读、生成中……）由 addCard 里的 op 提示原因。
 */
export async function importGuideCard() {
    try {
        if (await guideCardPresent()) { markPlaced(); return void toast('说明书卡已经在了', 'ok'); }
        const { raw, avatar } = await loadGuideCard();
        if (await guideCardPresent()) return void toast('说明书卡已经在了', 'ok');
        const parsed = freshCard(raw);
        if (!await addCard(parsed, avatar, { asNew: true })) return;
        markPlaced();
        toast(`已导入说明书「${parsed.name}」`, 'ok');
    } catch (e) {
        console.error(e);
        toast(`导入说明书失败：${e.message}`, 'error');
    }
}
