// 保险箱的启动流程（第 ② 阶段，2026-12-11；设计 G.2–G.5、H.8；契约 types.js「保险箱」）。app.js 在渲染任何卡的内容之前调这里。
//
// 时间线（保险箱模式 = 存储里有密文；或这次要在锁屏上设密码）：
//   decideVaultBoot()   在 initArchive 之前：读 'vault' 键和「待办」标记，要走保险箱就关闸门（src/vault-state.js closeGate）——
//                       从这一刻起建卡的 iframe、酒馆助手脚本、直通模式都被挡住；明文模式立刻返回 null，什么都不做、不探测后端。
//   runVaultBoot()      手机钉在锁屏上（phone.js holdVaultLock），时钟下面一块占位，宽屏时页面其余部分被盖住；
//                       建保险箱 iframe、握手（这时页面上只有我们自己的代码，所以「认第一次 hello」是安全的）；
//                       保险箱在占位上画密码框 → 解锁 / 跳过；在这里顺带做完锁屏上才能做的事：设密码（迁移）、改密码、关掉保险箱、补完做到一半的迁移；
//                       然后封存（seal）→ 开闸门 → app.js 接着 renderAll，卡的代码从这里才开始跑。
// 「只在锁屏上问密码」：封存之后保险箱拒绝一切解锁 / 改密码 / 交出 key 的消息；接口页上的「改密码」「不再加密」只是记一个待办标记、重新加载，到锁屏上做。
// 跳过：照常进应用（能看、能备份、能改卡），所有要 key 的请求都提示「还没解锁，刷新后在锁屏上输入密码」，自动请求不发、不计数（phone-gen.js / memory.js 问 vaultLocked）。
//
// 只读标签页：照样能解锁（只读页本来也能发请求，设计 K-15），但不做任何会写存储的事（设密码 / 改密码 / 关掉 / 补完迁移），说一句「只读标签页不能改」。
// 顶写入权（writer-takeover.js）后重新加载的页面会再走一遍锁屏。

import { store } from '../store.js';
import { backendKind } from '../llm.js';
import { closeGate, openGate, vaultInfo } from '../vault-state.js';
import { holdVaultLock, releaseVaultLock } from './phone/phone.js';
import { persist } from './state.js';
import { h, toast } from './dom.js';
import { askConfirm } from './dialog.js';
// 保险箱和迁移的模块只在保险箱模式下才动态加载（runVaultBoot 开头）。不设密码的用户（和本地版）启动时只多取三个小文件：
// 这个文件、src/vault-state.js、ui/provider-vault.js；vault-host.js、vault-dialog.js、llm-vault.js、vault-migrate.js、src/vault/* 都不取
// （imgsearch-store.js、provider-vault.js 里用到它们的地方也是函数体里 import()；vault-ui 的浏览器测试实测明文模式启动的请求里没有它们）
let startVault, placeVault, unplaceVault, sendVaultTheme, migrateToVault, finishMigration, changeVaultPassword, disableVault, hasPlainKeys,
  storeEndpoint, storeImgSearch;
const VAULT_KEY = 'vault', STORE_KEY = 'endpoints', IMGSEARCH_KEY = 'imgsearch';   // 同 llm-vault.js / llm-direct.js / phone-imgsearch.js（这里不为三个字符串去静态加载它们）
async function loadVaultModules() {
  const [host, mig, lv] = await Promise.all([import('./vault-host.js'), import('../vault-migrate.js'), import('../llm-vault.js')]);
  ({ startVault, placeVault, unplaceVault, sendVaultTheme } = host);
  ({ migrateToVault, finishMigration, changeVaultPassword, disableVault, hasPlainKeys } = mig);
  ({ storeEndpoint, storeImgSearch } = lv);
}

/** sessionStorage 里的「待办」：'setup'（设密码）| 'change'（改密码）| 'disable'（不再加密）。接口页点了按钮就记下并重新加载，到锁屏上做 */
export const VAULT_TODO_KEY = 'smalltalk.vaultTodo';
const TODOS = ['setup', 'change', 'disable'];

const readTodo = () => { try { const t = sessionStorage.getItem(VAULT_TODO_KEY); return TODOS.includes(t) ? t : null; } catch { return null; } };
const clearTodo = () => { try { sessionStorage.removeItem(VAULT_TODO_KEY); } catch { /* ignore */ } };

/**
 * 接口页的「给 key 设个密码」「改密码」「不再加密」：记下待办、重新加载，到锁屏上（封存之前、卡的代码跑之前）由保险箱完成。
 * @param {'setup'|'change'|'disable'} kind
 */
export function requestVaultTodo(kind) {
  if (!TODOS.includes(kind)) return;
  try { sessionStorage.setItem(VAULT_TODO_KEY, kind); } catch { toast('这个浏览器不让记待办（sessionStorage 用不了），没法设置', 'error'); return; }
  location.reload();
}

/**
 * 在 initArchive 之前调：要不要走保险箱的锁屏。要 = 关闸门、定好 vaultInfo.mode，返回 {blob, todo}；不要（明文模式、本地版）= null。
 * 明文模式且没有待办时只读一次 'vault' 键，不探测后端、不建保险箱（不设密码的用户启动和以前一样快）。
 */
export async function decideVaultBoot() {
  if (typeof document === 'undefined') return null;
  const todo = readTodo();
  let blob;
  try { blob = await store.get(VAULT_KEY); } catch { blob = undefined; }
  if (blob === undefined && todo !== 'setup') { if (todo) clearTodo(); return null; }
  // 本地版（server）：模型 key 在服务端，不走保险箱（存储里万一有密文——比如从网页版搬过来的整份存储——也不管它）
  if (await backendKind().catch(() => 'server') !== 'direct') { clearTodo(); return null; }
  closeGate();
  vaultInfo.mode = blob !== undefined ? 'vault' : 'plain';
  return { blob, todo };
}

// ───── 解锁过渡页（2026-12-11 用户要的）─────
// 点「解锁」之后、PBKDF2 在算的那一两秒，整屏盖一层主题底色 + 手写体「Hyvä juttu.」（淡入 + 从左到右写出来）。
// 由主页面画：里面没有任何秘密；保险箱的密码框这时收起（unplaceVault）。密码对了一直留到应用画好再淡出（最短 600ms，免得一闪而过）；
// 密码错了立刻撤掉。字体是 vendor/great-vibes（OFL），@font-face 在 phone.css 保险箱段，只有这里用到才取。
export const SPLASH_TEXT = 'Hyvä juttu.';
const SPLASH_FONT = 'Juttu Splash';
const SPLASH_MIN_MS = 600;
let splashEl = null, splashAt = 0;
function showSplash() {
  if (splashEl) return;
  splashEl = h('div', { class: 'vault-splash', 'data-fk': 'vault-splash', role: 'status', 'aria-label': '正在解锁' },
    h('div', { class: 'vault-splash-text', lang: 'fi' }, SPLASH_TEXT));
  document.body.append(splashEl);
  splashAt = performance.now();
  const el = splashEl;
  requestAnimationFrame(() => el.classList.add('in'));
}
/** 撤掉过渡页。immediate = 立刻（密码错 / 出错）；否则满 600ms 后淡出 */
function hideSplash(immediate) {
  const el = splashEl;
  if (!el) return;
  splashEl = null;
  if (immediate) { el.remove(); return; }
  setTimeout(() => {
    el.classList.remove('in');
    el.classList.add('out');
    setTimeout(() => el.remove(), 400);
  }, Math.max(0, SPLASH_MIN_MS - (performance.now() - splashAt)));
}
/** app.js 在 renderAll 之后调：应用画好了，过渡页淡出（没有过渡页就什么都不做） */
export function vaultSplashDone() { hideSplash(false); }

/** 锁屏占位下面那一行我们自己的字 + 按钮（保险箱起不来、只读、出错时用）。返回点了哪个按钮的 value */
function notice(box, text, buttons = []) {
  return new Promise((resolve) => {
    box.replaceChildren(h('p', { class: 'ph-vault-text', 'data-fk': 'vault-note-text' }, text),
      buttons.length ? h('div', { class: 'ph-vault-btns' }, ...buttons.map((b) => h('button', { class: `btn${b.primary ? ' primary' : ''}`, type: 'button', 'data-fk': b.fk,
        onclick: () => resolve(b.value) }, b.text))) : null);
  });
}
const say = (box, text) => { box.replaceChildren(text ? h('p', { class: 'ph-vault-text', 'data-fk': 'vault-note-text' }, text) : ''); };

/**
 * 启动锁屏上的保险箱流程。返回时闸门已经打开（无论解锁、跳过、出错），app.js 接着渲染。
 * @param {{blob: object|undefined, todo: string|null}} decision  decideVaultBoot 的结果
 */
export async function runVaultBoot({ blob, todo }) {
  clearTodo();   // 待办只读一次：做到一半关了页面也不会在下次打开时又自动弹出来（存储状态自己会说明白，见 vault-migrate.js）
  // 过渡页的手写体只在保险箱模式下预先取（明文模式的用户永远不会走到这里，不多取一个字节）；取不到就用系统的 cursive 字体
  try { document.fonts?.load(`48px "${SPLASH_FONT}"`, SPLASH_TEXT).catch(() => {}); } catch { /* 没有 FontFace API */ }
  document.documentElement.setAttribute('data-vault-locked', '');
  const slot = holdVaultLock();
  const box = h('div', { class: 'ph-vault-note', 'data-fk': 'vault-note' });
  slot?.after(box);
  const later = [];   // 开闸门之后再弹的提示（toast 在锁屏上看不见）
  try {
    say(box, '正在准备保险箱…');
    let client;
    try { await loadVaultModules(); client = await startVault(); }
    catch (e) {
      const why = String((e && e.message) || e).slice(0, 200);
      if (blob === undefined) {
        // 明文模式下要设密码，但保险箱起不来：什么都没动，key 还是明文
        vaultInfo.mode = 'plain';
        await notice(box, `没法设密码：保险箱起不来（${why}）。key 还是原样明文存着，可以刷新页面再试。`, [{ text: '继续', value: 1, primary: true, fk: 'vault-continue' }]);
        return;
      }
      vaultInfo.unlocked = false;
      const v = await notice(box, `保险箱起不来，这次解不开 key（${why}）。可以刷新页面再试；跳过也能进去看，只是发不了请求。`,
        [{ text: '跳过', value: 'skip', fk: 'vault-skip-main' }, { text: '刷新', value: 'reload', primary: true, fk: 'vault-reload' }]);
      if (v === 'reload') { location.reload(); await new Promise(() => {}); }
      return;
    }
    vaultInfo.client = client;
    say(box, '');
    sendVaultTheme(client, slot);
    placeVault(slot);
    // 解锁过渡页：保险箱开始算密钥推导（用户点了「解锁」/ 设密码时点了确定）→ 收起保险箱的框、盖上「Hyvä juttu.」；
    // 没成（密码错）→ 立刻撤掉、框回来显示错误；成了 → 留着，等 app.js 把应用画好再淡出（vaultSplashDone）。
    // 解锁之后锁屏上还要弹保险箱的表单（改密码 / 不再加密）时，成了也先撤掉，免得盖住那个表单
    const moreUiAfter = blob !== undefined && (todo === 'change' || todo === 'disable') && !(persist.readOnly || persist.stopped);
    client.onUiBusy((b) => {
      if (b === true) { unplaceVault(slot); showSplash(); }
      else if (b === false) { hideSplash(true); placeVault(slot); }
      else if (b === 'done' && moreUiAfter) { hideSplash(true); placeVault(slot); }
    });
    try {
      if (blob !== undefined) await unlockStage(client, blob, todo, box, later);
      else await setupStage(client, box, later);
    } catch (e) {
      // 锁屏阶段出了意外（保险箱 iframe 被重新加载 / 拆掉、某条消息被拒……）：绝不能让异常冒到 app.js——那样 renderAll 不执行、页面成空壳。
      // 记一条给用户的话（只有我们自己的错误文字，不含秘密），照常封存、开闸门、往下渲染
      console.warn('保险箱：锁屏阶段出错', e && e.message);
      if (!client.alive()) vaultInfo.unlocked = false;
      hideSplash(true);
      later.push([`保险箱这次出了点问题（${String((e && e.message) || e).slice(0, 120)}）${vaultInfo.mode === 'vault' && !vaultInfo.unlocked ? '，这次没解锁' : ''}。可以刷新页面再试`, 'error']);
    } finally {
      client.onUiBusy(null);
      unplaceVault(slot);
      // 封存：从这里起保险箱不再接受解锁 / 改密码 / 交出 key 的消息。之后才开闸门、才有卡的代码
      await client.call('seal').catch((e) => console.warn('保险箱封存失败', e && e.message));
    }
  } catch (e) {
    // 兜底（同上）：锁屏这一段任何意外都不往外冒
    console.warn('保险箱：启动锁屏出错', e && e.message);
    hideSplash(true);
    later.push([`保险箱这次出了点问题（${String((e && e.message) || e).slice(0, 120)}），可以刷新页面再试`, 'error']);
  } finally {
    box.remove();
    releaseVaultLock();
    document.documentElement.removeAttribute('data-vault-locked');
    openGate();
    for (const [text, kind] of later) toast(text, kind);
  }
}

/** 保险箱模式：解锁（或跳过），解锁了再顺带做待办 / 补完迁移 */
async function unlockStage(client, blob, todo, box, later) {
  let r;
  for (;;) {
    // 密码框下面一个「忘了密码？」（我们自己的链接，不碰密码）：点了先让保险箱收起密码框，再问要不要清掉保险箱
    let forgot = false;
    box.replaceChildren(h('button', { class: 'linkbtn ph-vault-forgot', type: 'button', 'data-fk': 'vault-forgot',
      onclick: () => { forgot = true; client.call('hideUi').catch(() => {}); } }, '忘了密码？'));
    try { r = await client.call('unlock', { blob }); }
    catch (e) {
      vaultInfo.unlocked = false;
      if (!client.alive()) throw e;   // 保险箱 iframe 没了（被拆掉 / 重新加载）：交给 runVaultBoot 的兜底（提示 + 照常进应用），不是「密文坏了」
      // 密文坏了（形状不对）：解不开。给「跳过」和「清掉保险箱」
      await forgotFlow(box, `解不开：${String((e && e.message) || e).slice(0, 200)}`, false);
      return;
    }
    box.replaceChildren();
    if (forgot && r?.result === 'cancelled') {
      if (await forgotFlow(box, '密码没有找回的办法（它只在你自己手里）', true) === 'back') continue;
    }
    break;
  }
  if (!r || r.result !== 'unlocked') {
    vaultInfo.unlocked = false;
    return;
  }
  vaultInfo.unlocked = true;
  const readOnly = persist.readOnly || persist.stopped;
  if (readOnly) {
    if (todo) later.push(['这个标签页是只读的，不能改保险箱的设置（关掉别的标签页、或点「在这里用」后再试）', 'error']);
    return;
  }
  let cur = blob;
  if (todo === 'disable') {
    const d = await disableVault({ kv: store, client, blob0: cur });
    if (d.result === 'done') {
      vaultInfo.mode = 'plain'; vaultInfo.unlocked = false;
      await client.call('lock').catch(() => {});
      later.push(['key 不再加密了：已经按原样明文存回这个浏览器', '']);
      return;
    }
    if (d.result === 'failed') later.push([`没能关掉保险箱（${d.step}：${d.error}），key 都还在，下次打开照旧要密码`, 'error']);
  } else {
    // 迁移（或「不再加密」）做到一半留下的明文：并进保险箱、去掉明文
    const f = await finishMigration({ kv: store, client, blob0: cur });
    if (f.result === 'done') { cur = f.blob; later.push(['上次给 key 设密码没做完，这次补完了：明文 key 已经去掉', '']); }
    else if (f.result === 'failed') later.push([`上次给 key 设密码没做完，这次也没补完（${f.step}：${f.error}），明文和加密的 key 都还在，下次再试`, 'error']);
    if (todo === 'change') {
      const c = await changeVaultPassword({ kv: store, client, blob0: cur });
      if (c.result === 'done') { cur = c.blob; later.push(['密码改好了：下次打开用新密码', '']); }
      else if (c.result === 'failed') later.push([`密码没改成（${c.step}：${c.error}），还是原来的密码`, 'error']);
    }
  }
  await refreshPublicCache(client, cur);
}

/** 公开缓存（'endpoints' / 'imgsearch'）和保险箱里的表对一下：不一样就按保险箱的重写（只在已经没有明文 key 时；有明文时不碰，免得把还没并进去的 key 盖掉） */
async function refreshPublicCache(client, cur) {
  try {
    const pub = await client.call('list');
    if (!pub || pub.locked) return;
    await store.transact([VAULT_KEY, STORE_KEY, IMGSEARCH_KEY], ([v, e, i]) => {
      if (JSON.stringify(v) !== JSON.stringify(cur) || hasPlainKeys(e, i)) return [];
      const ops = [];
      const wantE = { version: 2, endpoints: pub.endpoints.map(storeEndpoint) };
      if (JSON.stringify(e ?? null) !== JSON.stringify(wantE)) ops.push({ set: STORE_KEY, value: wantE });
      const wantI = pub.imgsearch.length ? { version: 1, list: pub.imgsearch.map(storeImgSearch) } : undefined;
      if (JSON.stringify(i ?? null) !== JSON.stringify(wantI ?? null)) ops.push(wantI ? { set: IMGSEARCH_KEY, value: wantI } : { del: IMGSEARCH_KEY });
      return ops;
    });
  } catch (e) { console.warn('保险箱：公开缓存没对上（不影响使用）', e && e.message); }
}

/** 明文模式下点了「给 key 设个密码」：在锁屏上让保险箱收密码、迁移 */
async function setupStage(client, box, later) {
  if (persist.readOnly || persist.stopped) {
    vaultInfo.mode = 'plain';
    await client.call('lock').catch(() => {});
    await notice(box, '这个标签页是只读的，不能设密码（关掉别的标签页、或点「在这里用」后再试）。key 还是原样明文存着。', [{ text: '继续', value: 1, primary: true, fk: 'vault-continue' }]);
    return;
  }
  say(box, '开始前建议先做一次「完整备份」（带 key）。设好以后每次打开页面都要在这里输密码。');
  const m = await migrateToVault({ kv: store, client });
  say(box, '');
  if (m.result === 'done') {
    vaultInfo.mode = 'vault'; vaultInfo.unlocked = true;
    later.push(['key 已经加了密码：每次打开页面在锁屏上输一次', '']);
    return;
  }
  vaultInfo.mode = 'plain';
  await client.call('lock').catch(() => {});
  if (m.result === 'failed') {
    later.push([`没有设成（${m.step}：${m.error}）。key 还是原样明文存着${m.rolledBack === false ? '（加密的那份也留着，下次打开会要密码，解锁后会补完）' : ''}`, 'error']);
  }
}

/**
 * 解不开（密文坏了）时：跳过，或「清掉保险箱」——删掉密文，接口的名字 / 地址 / 模型名单留着（公开缓存），key 要重新填。
 * 「忘了密码？」（密码框下面那个链接）也走这里。只读标签页不给清。
 * @param {boolean} canBack  给不给「回去输密码」
 * @returns {Promise<'skip'|'back'>}
 */
async function forgotFlow(box, why, canBack) {
  for (;;) {
    const v = await notice(box, `${why}。跳过也能进去看，只是发不了请求。`, [
      ...(persist.readOnly || persist.stopped ? [] : [{ text: '清掉保险箱', value: 'wipe', fk: 'vault-wipe' }]),
      ...(canBack ? [{ text: '回去输密码', value: 'back', fk: 'vault-back' }] : []),
      { text: '跳过', value: 'skip', primary: true, fk: 'vault-skip-main' }]);
    box.replaceChildren();
    if (v !== 'wipe') return v;
    const ok = await askConfirm({ title: '清掉保险箱', text: '已保存的 key 都会删掉（接口的名字、地址、模型名单留着），之后要到「接口」页重新填 key。这一步撤不回来。', ok: '清掉', danger: true, fk: 'vault-wipe-confirm' });
    if (!ok) continue;
    try {
      await store.transact([VAULT_KEY], () => [{ del: VAULT_KEY }]);
      location.reload();
      await new Promise(() => {});
    } catch (e) { why = `没清掉：${String((e && e.message) || e).slice(0, 200)}`; }
  }
}
