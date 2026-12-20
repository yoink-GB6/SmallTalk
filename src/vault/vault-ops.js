// 保险箱里那一头：收消息、校验、按状态放行，解开 / 加密 key 表，调现成的直连后端（llm-direct.js）和图片搜索（imgsearch-fetch.js）去发请求。
// 纯模块：不碰 DOM / 存储（端口、fetch、界面都是传进来的），Node 里能用 MessageChannel + 假 fetch + 假界面测（test/vault-ops.test.mjs）。
// 设计见 docs/vault-plan.md C / D / F 节；契约见 types.js「保险箱」。
//
// 第 ② 阶段（2026-12-11）的状态机（设计 C.2）：
//   ready（未解锁、未封存）──unlock / setup──▶ open（已解锁、未封存）
//   ready ──seal──▶ sealed-locked（用户点了「跳过」：这次发不了请求）
//   open  ──seal──▶ sealed-open（日常状态）
//   sealed-* 永远回不到未封存；lock = 清空内存（之后什么都发不了）。
// 「封存前」= 启动锁屏上、卡的代码一行都还没跑（ui/vault-boot.js 保证）。只有那时才做：解锁、设密码、改密码、关掉保险箱、并入明文 key。
// 封存后谁都不能让保险箱「用消息里给的秘密再包一份 DEK」或「把 key 交出去」——就算以后卡的代码能拿到端口也一样。
//
// key 从哪进来：保险箱自己画的输入框（界面由 vault-main.js 传进来的 ui 对象画，主页面读不到按键），或封存前的 setup / importPlain（迁移）。
// key 往哪去：只进这一次请求的 Authorization 头 / 图片搜索的地址或请求头；回给主页面的东西里一律没有（除了封存前 disable 的结果：用户要关掉保险箱、写回明文）。
//
// 为什么是「整个 llm-direct.js 搬进来跑」（设计 F.1）：抹 key 本身要用 key，首字节超时、stream_options 被拒后重发、RunPod 网关判断都要看响应状态和计时，
// 这些都已经写在 llm-direct.js 里、有一整套单元测试。搬整个模块 = 新代码最少，请求体和页面直连时逐字节一样。

import { createDirectBackend, STORE_KEY } from '../llm-direct.js';
import { sanitizeEndpoints, publicEndpoint, scrub, newEndpoint, patchEndpoint, normalizeBaseUrl, cleanModels, MAX_ENDPOINTS } from '../openai-shared.js';
import { normalizeProviders, publicProvider, validateProvider, planImgSearchImport, MAX_PROVIDERS, TEST_QUERY } from '../phone-imgsearch.js';
import { fetchProvider } from '../imgsearch-fetch.js';
import { uuidV4 } from '../bytes.js';
import { createVault, unlockWithPassword, openBody, resealBody, rewrapPassword, passwordProblem, blobProblem, VAULT_KDF_ITERATIONS } from './keyring.js';
import { checkRequest, errorInfo, PROTOCOL_VERSION, findSecretField, cleanThemeVars, VAULT_LOCKED_TEXT } from './vault-protocol.js';

/** 保险箱发出的请求失败在「连不上」这一类时补的一句：这是保险箱特有的可能原因（请求的 Origin 是 null） */
export const VAULT_NETWORK_NOTE = '（这次请求是从隔离的保险箱小页面发出的，请求头里的 Origin 是 null；有的接口只放行网站自己的地址，会因此被拦下。这种接口要换一个，或改用本地版。）';

/**
 * 出门前最后一道（设计 C.6）里参与抹除的 key 至少多长。短于这个的 key（本地模型 / 中转站常填的 `1`、`none`、`EMPTY`）
 * 本来也谈不上机密，拿它去搜会把正常回复里的 "1"、"nonetheless" 改坏。报错文字由 llm-direct.js 自己的 scrub 抹过（不分长短），这里不改它。
 */
export const MIN_SCRUB_KEY_LENGTH = 8;

/** 「这件事只能在锁屏上做」——封存后的拒绝理由 */
export const SEALED_TEXT = '保险箱已经封存：解锁、改密码、关掉保险箱这些只能在打开页面时的锁屏上做';

/**
 * 每种消息在什么状态下能调：
 *   any = 随时；ready = 只在「还没解锁、还没封存」；open = 只在「已解锁、还没封存」；unsealed = 还没封存；unlocked = 已解锁（封存前后都行）
 */
const ALLOWED = Object.freeze({
  status: 'any', theme: 'any', list: 'any', hideUi: 'any', abort: 'any', lock: 'any',
  unlock: 'ready', setup: 'ready',
  importPlain: 'open', changePassword: 'open', disable: 'open',
  seal: 'unsealed',
  verifyBlob: 'unlocked', reloadBlob: 'unlocked', post: 'unlocked', fetchModels: 'unlocked', imgSearch: 'unlocked',
  editEndpoint: 'unlocked', addEndpoint: 'unlocked', updateEndpoint: 'unlocked', deleteEndpoint: 'unlocked',
  editImgSearch: 'unlocked', imgMutate: 'unlocked', imgImport: 'unlocked',
});
/** 会把 key 交出去的结果（只有 disable）：出门检查不拦它的 apiKey 字段 */
const RETURNS_KEYS = new Set(['disable']);

/** 把一个值里的字符串都过一遍 scrub（只看值：数组元素、对象的值；对象的键和数字、布尔不动）。返回 [新值, 改了没有] */
function scrubStrings(v, key) {
  if (typeof v === 'string') { const s = scrub(v, key); return [s, s !== v]; }
  if (Array.isArray(v)) { let ch = false; const a = v.map((x) => { const [y, c] = scrubStrings(x, key); ch ||= c; return y; }); return [ch ? a : v, ch]; }
  if (v && typeof v === 'object') {
    let ch = false; const o = {};
    for (const [k, x] of Object.entries(v)) { const [y, c] = scrubStrings(x, key); o[k] = y; ch ||= c; }
    return [ch ? o : v, ch];
  }
  return [v, false];
}

/** 一个带 code 的错误（主页面按 code 认「还没解锁」等） */
const vaultErr = (message, code) => Object.assign(new Error(message), code ? { vaultCode: code } : {});

/** 图片搜索里决定「key 发到哪、怎么发」的那几项一样不一样（改了任何一项，旧 key 都不能跟过去：要在保险箱里重新填） */
const sameRoute = (a, b) => a.url === b.url && a.keyIn === b.keyIn && (a.keyPrefix ?? '') === (b.keyPrefix ?? '') && (a.headerName ?? '') === (b.headerName ?? '');

const eqBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** 什么都不画的界面（Node 测试 / 没传界面时）：任何要用户输入的请求都当「取消」 */
const NO_UI = { run: async () => ({ result: 'cancelled' }), cancel() {}, setTheme() {} };

/**
 * 在一个端口上开一个保险箱服务。
 * @param {{
 *   port: MessagePort,              握手时主页面给的那个端口；以后只听它
 *   ui?: {run(o: {screen: string, data: object, submit: (values: object, action: string) => Promise<{error?: string, info?: string, done?: any}>}): Promise<any>,
 *         cancel(): void, setTheme(t: object): void},   保险箱自己画的界面（vault-ui.js）；run 一直等到 submit 返回 done（或 cancel）
 *   fetchFn?: typeof fetch,         默认调用时现取 globalThis.fetch
 *   pageUrl?: () => string,         主页面的地址（只用于「https 页面请求 http 地址」那句提示；撒谎无害）
 *   backendOpts?: object,           透传给 createDirectBackend（测试里调短超时用）
 *   iterations?: number,            新写的密码包装用多少次迭代（默认 300 万；只给测试改小）
 * }} deps
 * @returns {{close(): void, stats(): {leaksBlocked: number, state: string}}}
 */
export function createVaultServer({ port, ui = NO_UI, fetchFn = (...a) => globalThis.fetch(...a), pageUrl = () => '', backendOpts = {}, iterations = VAULT_KDF_ITERATIONS }) {
  // ───── 状态和内存里的东西（都只在这个闭包里，主页面看不进来） ─────
  let state = 'ready';            // 'ready' | 'open' | 'sealed-open' | 'sealed-locked'
  let dek = null;                 // Uint8Array(32)：数据密钥
  let cur = null;                 // 当前那份密文（重加密正文时沿用它的 vaultId 和包装）
  let endpoints = [];             // Endpoint[]（含 apiKey），sanitizeEndpoints 过
  let imgs = [];                  // 图片搜索接口（含 apiKey），normalizeProviders 过
  let leaksBlocked = 0;
  // 两个「代数」计数，专门防「await 回来之后世界已经变了」（2026-12-11 复核：解锁的 PBKDF2 还在算时用户点「忘了密码？→ 跳过」，
  // 主页面已经封存成 sealed-locked，算完的 submit 却接着写 dek 和 state = 'open'，把封存覆盖掉）：
  //   uiEpoch：每次弹新界面 / 收起界面（ask、hideUi、seal、lock、close）+1。界面回调里 await 之后先看它还是不是自己那一次，不是就什么都不写；
  //   gen：每次清空内存（wipe）+1。改表、换密文的 await 回来后看它变没变，变了就丢掉结果（不能把 lock 之后的内存又填回去）。
  let uiEpoch = 0;
  let gen = 0;
  const sealed = () => state === 'sealed-open' || state === 'sealed-locked';
  const unlocked = () => state === 'open' || state === 'sealed-open';

  /** 现在能不能调这种消息：能 = null，否则是错误 */
  function gate(type) {
    switch (ALLOWED[type]) {
      case 'any': return null;
      case 'ready': return state === 'ready' ? null : sealed() ? vaultErr(SEALED_TEXT, 'sealed') : vaultErr('已经解锁过了', 'state');
      case 'open': return state === 'open' ? null : sealed() ? vaultErr(SEALED_TEXT, 'sealed') : vaultErr('还没解锁', 'state');
      case 'unsealed': return sealed() ? vaultErr('已经封存过了', 'sealed') : null;
      case 'unlocked': return unlocked() ? null : vaultErr(VAULT_LOCKED_TEXT, 'locked');
      default: return vaultErr('不认识的消息种类');
    }
  }

  // 给 llm-direct.js 用的「存储」：只在内存里（接口表 endpoints）。get 在被调用的那一刻取快照（post 一开头就读，之后表被换掉也不影响在途的这次）
  const kv = {
    get(k) { return Promise.resolve(k === STORE_KEY ? { version: 2, endpoints: structuredClone(endpoints) } : undefined); },
    async transact(keys, fn) {
      // 拉模型列表是先发网络请求、回来再写表：这期间被 lock 清空了内存，就不能再把表写回去
      if (!unlocked()) throw vaultErr(VAULT_LOCKED_TEXT, 'locked');
      const ops = fn(keys.map((k) => (k === STORE_KEY ? { version: 2, endpoints: structuredClone(endpoints) } : undefined))) ?? [];
      for (const op of ops) if (op && op.set === STORE_KEY) endpoints = sanitizeEndpoints(op.value?.endpoints);
      return ops.length > 0;
    },
  };
  // canWrite 永远放行：只读标签页 / 停止保存这些判断在主页面做（llm-vault.js），保险箱这头改的只是自己内存里的表，结果交给主页面去写存储
  const backend = createDirectBackend({ kv, fetchFn, canWrite: () => null, pageUrl, ...backendOpts });

  // ───── 表 ↔ 正文 ↔ 密文 ─────
  const bodyNow = () => ({ v: 1, endpoints: structuredClone(endpoints), imgsearch: structuredClone(imgs) });
  const cleanBody = (b) => ({ v: 1, endpoints: sanitizeEndpoints(b?.endpoints), imgsearch: normalizeProviders(b?.imgsearch) });
  /** 给主页面的公开信息（没有 apiKey，只有 hasKey） */
  const pub = () => ({ endpoints: endpoints.map(publicEndpoint), imgsearch: imgs.map(publicProvider) });
  function adopt(body) { const c = cleanBody(body); endpoints = c.endpoints; imgs = c.imgsearch; }
  /** 表改了：用同一个 DEK 重加密正文（包装原样），记成当前密文，连同公开信息一起交给主页面去写存储 */
  async function reseal() {
    const g = gen;
    const next = await resealBody(cur, dek, bodyNow());
    if (g !== gen || !unlocked()) throw vaultErr(VAULT_LOCKED_TEXT, 'locked');   // 加密期间被 lock 了：结果作废
    cur = next;
    return { blob: cur, ...pub() };
  }

  /**
   * 出门前最后一道（设计 C.6）：
   *   ① 只用【这一次请求用到的那一把 key】（post / fetchModels = 那个接口的，imgSearch = 那个图片搜索接口的），≥ MIN_SCRUB_KEY_LENGTH 才查，
   *      只查要发出去的字符串值（增量 text、value 里的字符串、error.message），查到就把那一段换成 [已隐藏] 照发；
   *   ② 回给主页面的值里有名字像秘密的字段（apiKey 之类）→ 整条换成内部错误（只有 disable 例外：那是用户要关掉保险箱、写回明文）。
   * 防的是我们自己的代码哪天写错，不是常规路径。和直连比：只有「模型正文里原样出现这次请求那把长 key」时显示不同（这里是 [已隐藏]）。
   */
  function out(msg, key, type) {
    if (type && !RETURNS_KEYS.has(type) && 'value' in msg && findSecretField(msg.value)) {
      leaksBlocked++;
      msg = { id: msg.id, ok: false, error: { name: 'Error', message: '保险箱内部错误：回复里出现了不该有的字段，已拦下' } };
    }
    if (typeof key === 'string' && key.length >= MIN_SCRUB_KEY_LENGTH) {
      if (msg.event === 'delta') {
        const [t, ch] = scrubStrings(msg.text, key);
        if (ch) { leaksBlocked++; msg = { ...msg, text: t }; }
      } else if ('value' in msg) {
        const [v, ch] = scrubStrings(msg.value, key);
        if (ch) { leaksBlocked++; msg = { ...msg, value: v }; }
      } else if (msg.error) {
        const [m, ch] = scrubStrings(msg.error.message, key);
        if (ch) { leaksBlocked++; msg = { ...msg, error: { ...msg.error, message: m } }; }
      }
    }
    try { port.postMessage(msg); } catch (e) { console.warn('保险箱：回消息失败', e && e.name); }
  }

  const inflight = new Map();   // 请求 id → AbortController（abort 消息用）

  /** 错误 → 回给主页面的样子（文字由 llm-direct.js 抹过 key，出门时 out 再兜一道）；「连不上」这一类补一句保险箱特有的原因 */
  function failInfo(e) {
    let message = (e && e.message) || String(e);
    if (e && e.gwKind === 'network') message += '\n' + VAULT_NETWORK_NOTE;
    return errorInfo(e, message);
  }

  /** 弹保险箱自己的界面并等结果。同一时间只有一个：新的来了旧的当取消 */
  /** 「正在算」的信号（true = 开始跑密钥推导 / false = 没成、回到输入框 / 'done' = 成了）：保险箱界面转给主页面画过渡页。不带任何东西 */
  const busy = (b) => { try { ui.busy?.(b); } catch { /* 主页面不在了 */ } };

  /** 收起保险箱的界面（正在等的那一次以「取消」结束），并让还在 await 的界面回调作废 */
  function cancelUi() { uiEpoch++; ui.cancel(); }

  /**
   * 弹保险箱自己的界面并等结果。同一时间只有一个：新的来了旧的当取消。
   * submit 拿到第三个参数 live()：await 回来之后先问它，这次界面已经被取消 / 换掉（hideUi、seal、lock、新的 ask）就返回假，调用方什么都不能写
   */
  function ask(screen, data, submit) {
    cancelUi();
    const mine = uiEpoch;
    const live = () => mine === uiEpoch;
    return ui.run({ screen, data, submit: (v, a) => submit(v, a, live) });
  }

  // ───── 封存前：解锁 / 设密码 / 改密码 / 关掉 / 并入明文 ─────

  function doUnlock(args) {
    const why = blobProblem(args.blob);
    if (why) throw vaultErr('保险箱的密文坏了：' + why, 'corrupt');
    return ask('unlock', {}, async (v, action, live) => {
      if (action === 'skip') return { done: { result: 'skipped' } };   // 2026-12-12 起密码页上的「跳过」画在主页面（走 hideUi → cancelled），界面里没有这个按钮了；留着不碍事
      if (state !== 'ready' || !live()) return { done: { result: 'cancelled' } };   // 等密码的时候被封存了（主页面那边出了别的事）
      busy(true);   // 主页面据此盖上过渡页（只是一个「在算」的信号，不带任何东西）
      let r;
      try { r = await unlockWithPassword(args.blob, String(v.pw ?? '')); }
      catch (e) {
        busy(false);
        // code 只给保险箱自己的界面用（vault-ui.js：密码错 = 输入框抖一下、清空，不出字；别的错照常显示文字），不出保险箱
        return e && e.code === 'wrong-password' ? { error: '密码不对，再试一次', code: 'wrong-password' } : { error: String((e && e.message) || e) };
      }
      // 算的这一两秒里界面可能已经被取消（「忘了密码？→ 跳过」）、甚至已经封存：那就把解出来的 DEK 丢掉，什么都不改
      if (!live() || state !== 'ready') { r.dek.fill(0); busy(false); return { done: { result: 'cancelled' } }; }
      dek = r.dek; cur = args.blob; adopt(r.body); state = 'open';
      busy('done');
      return { done: { result: 'unlocked', ...pub() } };
    });
  }

  function doSetup(args) {
    const plain = cleanBody(args.plain);
    return ask('setup', { count: plain.endpoints.length + plain.imgsearch.length }, async (v, action, live) => {
      if (action === 'cancel') return { done: { result: 'cancelled' } };
      if (state !== 'ready' || !live()) return { done: { result: 'cancelled' } };
      const pw = String(v.pw1 ?? '');
      const why = passwordProblem(pw);
      if (why) return { error: why };
      if (pw !== String(v.pw2 ?? '')) return { error: '两次输入的密码不一样' };
      busy(true);
      let blob, d, back;
      try {
        ({ blob, dek: d } = await createVault(pw, plain, { iterations }));
        // 自检（迁移绝不能丢 key）：用同一个密码从头解一遍，DEK 和正文都要和刚才的一模一样才算数
        back = await unlockWithPassword(blob, pw).catch(() => null);
      } catch (e) { busy(false); return { error: String((e && e.message) || e) }; }
      if (!back || !eqBytes(back.dek, d) || JSON.stringify(cleanBody(back.body)) !== JSON.stringify(plain)) {
        busy(false);
        return { error: '加密后自检没通过，没有设成（key 还是原样明文存着）' };
      }
      // 同 doUnlock：算的时候界面被取消 / 已经封存 → 丢掉，不改状态（主页面那边这次就没设成，明文没动）
      if (!live() || state !== 'ready') { d.fill(0); busy(false); return { done: { result: 'cancelled' } }; }
      dek = d; cur = blob; adopt(plain); state = 'open';
      busy('done');
      return { done: { result: 'created', blob, ...pub() } };
    });
  }

  /** 迁移没做完（存储里明文和密文都在）时：把明文并进来。同 id 的：明文那条带 key 就整条用明文的（key 跟着它自己的地址）；没 key 的不覆盖 */
  async function doImportPlain(args) {
    const add = cleanBody({ endpoints: args.endpoints, imgsearch: args.imgsearch });
    for (const p of add.endpoints) {
      const i = endpoints.findIndex((e) => e.id === p.id);
      if (i < 0) { if (endpoints.length < MAX_ENDPOINTS) endpoints.push(p); }
      else if (p.apiKey) endpoints[i] = p;
    }
    for (const p of add.imgsearch) {
      const i = imgs.findIndex((x) => x.id === p.id);
      if (i < 0) { if (imgs.length < MAX_PROVIDERS) imgs.push(p); }
      else if (p.apiKey) imgs[i] = p;
    }
    return reseal();
  }

  function doChangePassword() {
    return ask('change', {}, async (v, action, live) => {
      if (action === 'cancel') return { done: { result: 'cancelled' } };
      if (state !== 'open' || !live()) return { done: { result: 'cancelled' } };
      const pw = String(v.pw1 ?? '');
      const why = passwordProblem(pw);
      if (why) return { error: why };
      if (pw !== String(v.pw2 ?? '')) return { error: '两次输入的密码不一样' };
      const g = gen;
      const next = await rewrapPassword(cur, dek, pw, { iterations });
      const back = await unlockWithPassword(next, pw).catch(() => null);
      // 算的时候被取消 / 封存 / 清空：新密文不交出去（封存后主页面不该再拿到一份可写的新包装）
      if (!live() || state !== 'open' || g !== gen) return { done: { result: 'cancelled' } };
      if (!back || !eqBytes(back.dek, dek)) return { error: '新密码自检没通过，没有改（还是原来的密码）' };
      // 【不】在这里换掉 cur：主页面写进存储、读回来核对过之后用 reloadBlob 交回来才算数。
      // 这样写失败时内存里还是旧密码的包装，之后改接口重加密时不会把"没改成功的新密码"悄悄写进去
      return { done: { result: 'changed', blob: next } };
    });
  }

  function doDisable() {
    return ask('disable', { count: endpoints.length + imgs.length }, async (v, action, live) => {
      if (action !== 'ok' || state !== 'open' || !live()) return { done: { result: 'cancelled' } };
      return { done: { result: 'disabled', endpoints: structuredClone(endpoints), imgsearch: structuredClone(imgs) } };
    });
  }

  // ───── 解锁后：核对 / 换密文 ─────

  async function doVerifyBlob(args) {
    try {
      if (!cur || args.blob.vaultId !== cur.vaultId) return { same: false };
      const body = await openBody(args.blob, dek);
      return { same: JSON.stringify(cleanBody(body)) === JSON.stringify(cleanBody(bodyNow())) };
    } catch { return { same: false }; }
  }

  /**
   * 存储里的密文变了（别的标签页改的；或主页面写存储失败、要回到存储里那份）：用内存里的 DEK 解开就换上，解不开就报错、保持原样。
   * 坏代码造不出能用这个 DEK 解开的正文；它能做的最多是喂一份旧版本（= 回到用户自己以前的设置，设计 K-10）或乱改包装（= 下次解不开，DoS）。
   */
  async function doReloadBlob(args) {
    if (!cur || args.blob.vaultId !== cur.vaultId) throw vaultErr('这份密文不是这个保险箱的', 'corrupt');
    const g = gen;
    const body = await openBody(args.blob, dek);
    if (g !== gen || !unlocked()) throw vaultErr(VAULT_LOCKED_TEXT, 'locked');   // 解的时候被 lock 了：不把表填回去
    cur = args.blob; adopt(body);
    return pub();
  }

  // ───── 接口：增删改 ─────

  function doEditEndpoint(args) {
    const old0 = args.id ? endpoints.find((e) => e.id === args.id) : null;
    if (args.id && !old0) throw vaultErr('没有这个接口（可能已被删除）');
    return ask('endpoint', { isNew: !old0, name: old0?.name ?? '', baseUrl: old0?.baseUrl ?? '', hasKey: !!old0?.apiKey }, async (v, action) => {
      if (action === 'cancel') return { done: { result: 'cancelled' } };
      if (!unlocked()) return { error: VAULT_LOCKED_TEXT };
      const key = String(v.apiKey ?? '').trim();
      const old = args.id ? endpoints.find((e) => e.id === args.id) : null;
      if (args.id && !old) return { error: '这个接口已经被删除了' };
      let next;
      try {
        if (!old) {
          if (endpoints.length >= MAX_ENDPOINTS) return { error: `接口最多 ${MAX_ENDPOINTS} 个，请先删掉不用的` };
          next = newEndpoint({ name: String(v.name ?? ''), baseUrl: String(v.baseUrl ?? ''), ...(key ? { apiKey: key } : {}) }, uuidV4);
        } else {
          const url = normalizeBaseUrl(String(v.baseUrl ?? ''));
          if (!url) return { error: '接口地址不能为空' };
          // 站点绑定（设计 K-3，比原来的「同源」更严）：地址只要改了一个字，旧 key 就不能跟过去——必须在这里同时重新输入 key
          if (url !== old.baseUrl && old.apiKey && !key) return { error: '改了接口地址就要在这里重新输入 key（旧 key 不会跟着去新地址）' };
          next = patchEndpoint(old, { name: String(v.name ?? ''), baseUrl: url, ...(key ? { apiKey: key } : {}) });
          if (url !== old.baseUrl && !key) next.apiKey = '';
        }
      } catch (e) { return { error: String((e && e.message) || e) }; }
      // 粘贴的连接信息里带的模型名（不是秘密）：记进模型名单，交给主页面去选上
      const model = typeof v.model === 'string' ? v.model.trim().slice(0, 200) : '';
      if (model) next.models = cleanModels([...next.models, model]);
      const i = endpoints.findIndex((e) => e.id === next.id);
      if (i < 0) endpoints.push(next); else endpoints[i] = next;
      return { done: { result: 'saved', id: next.id, model, ...(await reseal()) } };
    });
  }

  async function doAddEndpoint(args) {
    if (endpoints.length >= MAX_ENDPOINTS) throw vaultErr(`接口最多 ${MAX_ENDPOINTS} 个，请先删掉不用的`);
    const ep = newEndpoint({ baseUrl: args.baseUrl, ...(args.name ? { name: args.name } : {}) }, uuidV4);   // 没有 key：key 只能从保险箱的输入框进来
    endpoints.push(ep);
    return { id: ep.id, ...(await reseal()) };
  }

  async function doUpdateEndpoint(args) {
    const i = endpoints.findIndex((e) => e.id === args.id);
    if (i < 0) throw vaultErr('没有这个接口（可能已被删除）');
    const patch = {};
    for (const k of ['name', 'models', 'modelCtx', 'autoModels']) if (args[k] !== undefined) patch[k] = args[k];
    endpoints[i] = patchEndpoint(endpoints[i], patch);   // 不带 baseUrl / apiKey：key 的去处不变
    return reseal();
  }

  async function doDeleteEndpoint(args) {
    const i = endpoints.findIndex((e) => e.id === args.id);
    if (i < 0) throw vaultErr('没有这个接口（可能已被删除）');
    endpoints.splice(i, 1);
    return reseal();
  }

  async function doFetchModels(args) {
    await backend.fetchEndpointModels(args.id);   // 报错文字和直连时一样（同一份代码）；写的是内存里的表
    if (!endpoints.some((x) => x.id === args.id)) throw vaultErr('没有这个接口（查询期间被删除了）');
    return reseal();
  }

  // ───── 图片搜索接口 ─────

  function doEditImgSearch(args) {
    const { apiKey: _ignored, ...draft } = args.draft;   // checkRequest 已经拒绝了带 apiKey 的消息；这里再去一次，不靠前面
    const v = validateProvider(draft);
    if (!v.ok) throw vaultErr(v.error);
    const old0 = args.id ? imgs.find((p) => p.id === args.id) : null;
    if (args.id && !old0) throw vaultErr('这条图片搜索接口已经不在了');
    if (!args.id && imgs.length >= MAX_PROVIDERS) throw vaultErr(`最多加 ${MAX_PROVIDERS} 个图片搜索接口`);
    const keyIn = v.provider.keyIn;
    const clear = draft.clearKey === true || keyIn === 'none';
    const routeChanged = !!old0 && !sameRoute(old0, v.provider);
    return ask('img', {
      name: v.provider.name, host: v.provider.host, keyIn, isNew: !old0,
      hasKey: !!old0?.apiKey && !routeChanged && !clear,           // 留空 = 用原来的 key
      mustKey: !!old0?.apiKey && routeChanged && keyIn !== 'none',   // 改了 key 的去处：必须重新填
      clear: !!old0?.apiKey && clear,
    }, async (val, action) => {
      if (action === 'cancel') return { done: { result: 'cancelled' } };
      if (!unlocked()) return { error: VAULT_LOCKED_TEXT };
      const typed = keyIn === 'none' ? '' : String(val.apiKey ?? '').trim();
      if (action === 'test') {
        // 测试只用这里新填的 key（不拿已保存的 key 去配一个可能改过的模板）
        if (keyIn !== 'none' && !typed) return { error: '测试要先在这里填 key（只用这里新填的）' };
        const tv = validateProvider({ ...draft, apiKey: typed }, { needKey: true });
        if (!tv.ok) return { error: tv.error };
        const r = await fetchProvider(tv.provider, TEST_QUERY, { fetchFn });
        return r.thumb ? { info: '成功：用关键词 cat 取到了图片地址（保存后在聊天里看效果）' } : { error: `失败：${r.reason}` };
      }
      const old = args.id ? imgs.find((p) => p.id === args.id) : null;
      if (args.id && !old) return { error: '这条图片搜索接口已经不在了' };
      let p;
      if (typed) {
        const tv = validateProvider({ ...draft, apiKey: typed });
        if (!tv.ok) return { error: tv.error };
        p = { id: old?.id ?? uuidV4(), ...tv.provider };
      } else {
        p = { id: old?.id ?? uuidV4(), ...v.provider };
        if (old?.apiKey && !clear) {
          if (!sameRoute(old, v.provider)) return { error: '改了请求地址或 key 的放法，要在这里重新填 key（旧 key 不会跟过去）' };
          p.apiKey = old.apiKey;
        }
      }
      if (old?.off && draft.off === undefined) p.off = true;   // 编辑不改开关
      const keyCleared = !!old?.apiKey && !p.apiKey;
      const i = old ? imgs.findIndex((x) => x.id === old.id) : -1;
      if (i < 0) imgs.push(p); else imgs[i] = p;
      imgs = normalizeProviders(imgs);
      return { done: { result: 'saved', id: p.id, keyCleared, ...(await reseal()) } };
    });
  }

  async function doImgMutate(args) {
    const i = imgs.findIndex((p) => p.id === args.id);
    if (i < 0) throw vaultErr('这条图片搜索接口已经不在了');
    if (args.op === 'delete') imgs.splice(i, 1);
    else if (args.op === 'on') {
      const { off: _o, ...rest } = imgs[i];
      imgs[i] = args.on === true ? rest : { ...rest, off: true };
    } else {
      const j = i + (args.dir < 0 ? -1 : 1);
      if (j < 0 || j >= imgs.length) return { blob: cur, ...pub() };
      [imgs[i], imgs[j]] = [imgs[j], imgs[i]];
    }
    return reseal();
  }

  async function doImgImport(args) {
    // items 不带 key（checkRequest 已经拒绝了带 apiKey 的）：恢复备份时只并入名字 / 模板这些，key 要用户之后在保险箱里填
    const r = planImgSearchImport(args.items, imgs, { newId: uuidV4 });
    const counts = { added: r.added, filled: r.filled, skipped: r.skipped, dropped: r.dropped };
    if (!r.changed) return { ...counts, blob: cur, ...pub() };
    imgs = normalizeProviders(r.list);
    return { ...counts, ...(await reseal()) };
  }

  // ───── 发请求 ─────

  /** 流式生成：增量按「一批网络数据」合并成一条消息（同一块数据里解析出的多个事件是同步回调的，微任务里一起发），不一个字一条 */
  function doPost(id, args, ac, key) {
    let full = '', sent = 0, queued = false;
    const flush = () => {
      queued = false;
      if (full.length > sent) { const text = full.slice(sent); sent = full.length; out({ id, event: 'delta', text }, key); }
    };
    return backend.post(args.body, {
      signal: ac.signal,
      onDelta: (t) => { full = String(t); if (!queued) { queued = true; queueMicrotask(flush); } },
      onUsage: (usage) => { flush(); out({ id, event: 'usage', usage }, key); },
    }).then((text) => { flush(); return text; }, (e) => { flush(); throw e; });
  }

  function doImgSearch(args, ac) {
    const p = imgs.find((x) => x.id === args.providerId);
    if (!p) return Promise.resolve({ reason: '找不到这个图片搜索接口', kind: 'config' });
    return fetchProvider(p, args.q, { signal: ac.signal, fetchFn, ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}) });
  }

  function wipe() {
    gen++;
    for (const ac of inflight.values()) ac.abort();
    if (dek) dek.fill(0);
    dek = null; cur = null; endpoints = []; imgs = [];
  }

  const HANDLERS = {
    unlock: doUnlock, setup: doSetup, importPlain: doImportPlain, changePassword: doChangePassword, disable: doDisable,
    verifyBlob: doVerifyBlob, reloadBlob: doReloadBlob,
    editEndpoint: doEditEndpoint, addEndpoint: doAddEndpoint, updateEndpoint: doUpdateEndpoint, deleteEndpoint: doDeleteEndpoint, fetchModels: doFetchModels,
    editImgSearch: doEditImgSearch, imgMutate: doImgMutate, imgImport: doImgImport,
  };

  async function handle(data) {
    const r = checkRequest(data);
    if (!r.ok) { if (r.id != null) out({ id: r.id, ok: false, error: { name: 'Error', message: '保险箱拒绝了这条消息：' + r.error } }); return; }
    const { id, type, args } = r;
    const no = gate(type);
    if (no) { out({ id, ok: false, error: errorInfo(no) }); return; }
    switch (type) {
      case 'status': out({ id, ok: true, value: { v: PROTOCOL_VERSION, state, unlocked: unlocked(), sealed: sealed() } }); return;
      case 'theme': ui.setTheme(cleanThemeVars(args.vars, args.scheme)); out({ id, ok: true, value: true }); return;
      case 'list': out({ id, ok: true, value: unlocked() ? pub() : { locked: true } }, null, type); return;
      case 'hideUi': cancelUi(); out({ id, ok: true, value: true }); return;
      case 'abort': inflight.get(args.id)?.abort(); out({ id, ok: true, value: true }); return;
      case 'lock': cancelUi(); wipe(); state = sealed() ? 'sealed-locked' : 'ready'; out({ id, ok: true, value: true }); return;
      case 'seal':
        cancelUi();   // 封存前的界面（解锁 / 设密码……）不能留到封存之后
        state = unlocked() ? 'sealed-open' : 'sealed-locked';
        out({ id, ok: true, value: true });
        return;
      default: break;
    }
    // 这次请求用到的那一把 key（出门检查只用它，见 out）。在发请求之前取：之后表被换掉也不影响
    const key = type === 'post' ? endpoints.find((e) => e.id === args.body.endpoint)?.apiKey
      : type === 'fetchModels' ? endpoints.find((e) => e.id === args.id)?.apiKey
        : type === 'imgSearch' ? imgs.find((p) => p.id === args.providerId)?.apiKey : null;
    const ac = new AbortController();
    inflight.set(id, ac);
    try {
      const value = type === 'post' ? await doPost(id, args, ac, key)
        : type === 'imgSearch' ? await doImgSearch(args, ac)
          : await HANDLERS[type](args);
      out({ id, ok: true, value }, key, type);
    } catch (e) {
      out({ id, ok: false, error: failInfo(e) }, key);
    } finally {
      inflight.delete(id);
    }
  }

  port.onmessage = (ev) => { handle(ev.data); };
  if (typeof port.start === 'function') port.start();
  return {
    close() { cancelUi(); wipe(); inflight.clear(); port.onmessage = null; try { port.close(); } catch {} },
    stats: () => ({ leaksBlocked, state }),
  };
}
