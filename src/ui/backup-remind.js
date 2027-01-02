// 提醒备份（2026-12-02）：启动就绪后判断一次，该提醒就在手机锁屏和桌面上各放一条小横幅；
// 以及一键备份要用的「上次的选择」「上次备份的时间和数据指纹」的读写（localStorage）。
// 判断规则、选择的形状都在纯函数模块 src/backup-remind.js；一键备份的流程在 ui/backup.js quickBackup。契约见 types.js「一键备份、提醒备份」。
//
// 为什么横幅放在手机里：页面一打开就是手机锁屏（窄屏下铺满整页），页面顶上的东西被它盖住看不见。
// 锁屏上它排在时间 / 日期下面（文档流里，挤不到时间和指纹），桌面上排在图标格子上面（格子按剩下的高度重算行高，desk.js 的 ResizeObserver 管）。
// 两条横幅是同一个提醒的两份，状态一起变。不用原生弹框、不挡操作：不点它也能照常解锁、点图标。
//
// 不提醒的情况：只读标签页、停止保存（清空所有数据之后）、正在恢复、正在生成（RP 或手机）——生成 / 恢复中就过一会儿再看一次；
// 浏览器已经答应长期保留本站数据（navigator.storage.persisted() 为 true，用户定的）；首次指引弹窗开着时横幅先藏着，等它关了再露出来。

import { store } from '../store.js';
import { isDerivedCardKey } from '../card-thumb.js';
import { h } from './dom.js';
import { ui, persist } from './state.js';
import { quickBackup, restoreActive } from './backup.js';   // 循环依赖：只在函数体里调用
import { isPhoneBusy } from './phone/phone-gen.js';          // 同上
import { mirrorCoversRemind } from './mirror.js';              // 同上
import { globalForBackup } from '../backup.js';
import { PREFS_KEY, STATE_KEY, parsePrefs, serializePrefs, parseState, serializeState, shouldRemind, fingerprintOf, SNOOZE_DAYS, DAY_MS } from '../backup-remind.js';

// ───────────────────────────── localStorage ─────────────────────────────
// 读写一律 try/catch：无痕窗口等用不了 localStorage 时，不记就是了（一键备份每次都按第一次的默认走、提醒按从没备份过算）

const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 写不进去：这次不记 */ } };

/** 上次完整备份时的选择；没有记录 = null */
export const loadPrefs = () => parsePrefs(lsGet(PREFS_KEY));
/** 记下选择（只有五个布尔值，没有密码：serializePrefs 只认这几个字段） */
export const savePrefs = p => lsSet(PREFS_KEY, serializePrefs(p));
export const loadState = () => parseState(lsGet(STATE_KEY));
const saveState = s => lsSet(STATE_KEY, serializeState(s));

/**
 * 测试用的「现在」：浏览器测试可以在页面脚本跑之前设 globalThis.__smalltalkTestNow（毫秒），不用真等 7 天。
 * 正常使用时没有这个变量，就是 Date.now()
 */
const now = () => (Number.isFinite(globalThis.__smalltalkTestNow) ? globalThis.__smalltalkTestNow : Date.now());

/**
 * 一次备份成功下载之后调用（一键 / 完整都调）：记下时间和数据指纹，清掉「过几天再说」，撤掉提醒条。
 * @param {{at: number, sig: string}} o   at：读快照之前的时间；sig：那一刻的数据指纹（dataFingerprint，读不出来是 ''）
 */
export function noteBackupDone({ at, sig }) {
    const s = loadState();
    delete s.snoozeUntil;
    saveState({ ...s, at, ...(sig ? { sig } : {}) });
    removeBanners();
}

// ───────────────────────────── 数据指纹 ─────────────────────────────

/** 参与指纹的单个记录（都不大：目录、预设、手机 / 音乐 / 书的索引）。卡（带头像，可能很大）和存档正文不读，靠目录里的条数 / 修改时间代表 */
const FP_SINGLE = ['phone', 'phoneindex', 'phonemoments', 'phonecal', 'alterletters', 'musicindex', 'bookindex'];
const FP_PREFIX = ['index:', 'preset:'];

/**
 * 现在的数据指纹（「上次备份之后数据变没变」用；只读不写）。部件：
 *   · 全部键名（排好序）：新建 / 删除了卡、存档、预设、手机会话、歌、书都会变；
 *   · 每张卡的存档目录 index:*（条数、修改时间、划线数）：聊天里多了 / 改了消息会变；
 *   · global 去掉「当前在用的选择」之后（backup.js globalForBackup）：换模型、换当前预设不算数据变化，改人设 / 世界书 / 正则 / 便签算；
 *   · 预设、手机 / 朋友圈 / 日历、曲库和书架的索引。
 * 没覆盖到的（已知）：只改了角色卡本身（不聊天）的那一下——卡记录带头像可能很大，启动时不读；下次聊天时目录会变。
 * @param {string[]} [keys]  已经读过的键名（省一次读）
 * @returns {Promise<string>}
 */
export async function dataFingerprint(keys) {
    const all = (keys ?? await store.keys('')).filter(k => k !== 'ideasCache' && k !== 'predraft' && !isDerivedCardKey(k)).slice().sort();   // predraft：Prepreset 暂存的草稿，不进整体备份，有没有它都不该提醒备份；ideasCache：已删除的 Ideas（2026-12-22）留下的公开条目缓存，不进备份；它不会再变，仍排除是为了升级前后指纹一致、不平白提醒一次；卡目录 / 小头像是派生数据，后台补生成也不算
    const parts = [['keys', all.join('\n')]];
    const g = await store.get('global');
    parts.push(['global', JSON.stringify(globalForBackup(g) ?? null)]);
    for (const k of all) {
        if (FP_PREFIX.some(p => k.startsWith(p)) || FP_SINGLE.includes(k)) parts.push([k, JSON.stringify((await store.get(k)) ?? null)]);
    }
    return fingerprintOf(parts);
}

// ───────────────────────────── 启动时判断 ─────────────────────────────

let banners = [];        // 现在显示着的横幅（锁屏、桌面各一条）
let guideWatch = null;   // 盯着首次指引弹窗的 MutationObserver
let tries = 0;
/** 最近一次判断的结论（给浏览器测试看：'pending' 还没判断完；否则是 shouldRemind 的 why，或 'readonly' / 'busy' / 'shown'……） */
let status = 'pending';
export const remindStatus = () => status;
const RETRY_MS = 60 * 1000;
const MAX_TRIES = 10;

/** 浏览器答应长期保留本站数据了吗：true / false / 'unsupported'（只是查询，不弹框；和 pwa.js refreshPersisted 同一个接口） */
async function persistedNow() {
    try { return navigator.storage?.persisted ? await navigator.storage.persisted() : 'unsupported'; } catch { return 'unsupported'; }
}

/** app.js 启动就绪后调用一次（不 await、不挡启动） */
export function initBackupRemind() {
    return check().catch(e => { status = 'error'; console.warn('提醒备份的判断出错了（不影响别的）', e?.message ?? e); });
}

async function check() {
    status = 'pending';
    if (persist.readOnly || persist.stopped) { status = 'readonly'; return; }
    // 正在恢复 / 生成：过一会儿再看（最多看 MAX_TRIES 次；不是循环等待，是一次一个 setTimeout）
    if (restoreActive() || ui.busy || isPhoneBusy()) {
        if (++tries <= MAX_TRIES) setTimeout(initBackupRemind, RETRY_MS);
        status = 'busy';
        return;
    }
    const keys = await store.keys('');
    const hasContent = keys.some(k => k.startsWith('card:') || k.startsWith('chat:'));
    const state = loadState();
    const t = now();
    // 从没备份过、也还没记下「第一次看到有内容」：现在记下，从今天起算 7 天（这次不提醒）
    if (hasContent && !state.at && !state.firstAt) { saveState({ ...state, firstAt: t }); status = 'first-sight'; return; }
    const persisted = await persistedNow();
    if (persisted === true) { status = 'persisted'; return; }
    // 镜像文件夹（2026-12-08）开着、7 天内成功写过：等于一直在备份，不提醒（暂停超过 7 天才会再提醒）
    if (await mirrorCoversRemind(t)) { status = 'mirror'; return; }
    const sig = hasContent ? await dataFingerprint(keys) : '';
    const r = shouldRemind({ state, now: t, hasContent, sig, persisted });
    if (!r.show) { status = r.why; return; }
    // 算的这一会儿里情况可能变了（开始生成、切成只读……）：再看一眼
    if (persist.readOnly || persist.stopped || restoreActive()) { status = 'readonly'; return; }
    showBanners(r.days);
    status = 'shown';
}

// ───────────────────────────── 横幅 ─────────────────────────────

function removeBanners() {
    for (const b of banners) b.remove();
    banners = [];
    guideWatch?.disconnect();
    guideWatch = null;
}

/** 「过几天再说」：SNOOZE_DAYS 天内不再提醒 */
function snooze() {
    saveState({ ...loadState(), snoozeUntil: now() + SNOOZE_DAYS * DAY_MS });
    removeBanners();
}

let backingUp = false;
async function backupNow() {
    if (backingUp) return;
    backingUp = true;
    for (const b of banners) for (const btn of b.querySelectorAll('button')) btn.disabled = true;
    try { await quickBackup(); } finally {   // 成功时 noteBackupDone 已经撤掉了横幅；取消 / 失败横幅留着
        backingUp = false;
        for (const b of banners) for (const btn of b.querySelectorAll('button')) btn.disabled = false;
    }
}

function makeBanner(days, where) {
    return h('div', { class: 'ph-bk-remind', role: 'status', 'data-fk': 'bk-remind', 'data-where': where },
        h('span', { class: 'ph-bk-remind-text' }, `已经 ${days} 天没备份了`),
        h('span', { class: 'ph-bk-remind-btns' },
            h('button', { type: 'button', class: 'btn primary ph-bk-remind-go', 'data-fk': 'bk-remind-now', onclick: backupNow }, '现在备份'),
            h('button', { type: 'button', class: 'btn ghost ph-bk-remind-later', 'data-fk': 'bk-remind-later', onclick: snooze }, '过几天再说')));
}

/** 首次指引弹窗（first-run-guide.js 的 .fr-guide，挂在 body 上）开着时横幅藏起来，关了再露出来：两样不叠在一起 */
function syncGuide() {
    const guideOpen = [...document.querySelectorAll('.fr-guide')].some(g => !g.hidden);
    for (const b of banners) b.hidden = guideOpen;
}

function showBanners(days) {
    removeBanners();
    const lockClock = document.querySelector('#phone .ph-lock .ph-lock-clock');
    const grid = document.querySelector('#phone .ph-home .ph-grid');
    if (lockClock) { const b = makeBanner(days, 'lock'); lockClock.after(b); banners.push(b); }
    if (grid) { const b = makeBanner(days, 'home'); grid.before(b); banners.push(b); }
    if (!banners.length) return;
    syncGuide();
    guideWatch = new MutationObserver(syncGuide);
    guideWatch.observe(document.body, { childList: true });
}
