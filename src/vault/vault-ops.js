// 保险箱里那一头：收消息、校验、调现成的直连后端（llm-direct.js）和图片搜索（imgsearch-fetch.js）去发请求、把结果回给主页面。
// 纯模块：不碰 DOM / 存储（端口和 fetch 都是传进来的），Node 里能用 MessageChannel + 假 fetch 测（test/vault-ops.test.mjs）。
// 设计见 docs/vault-plan.md C / F 节；契约见 types.js「保险箱」。
//
// 为什么是「整个 llm-direct.js 搬进来跑」而不是「保险箱只转发字节、解析留在主页面」（设计 F.1）：
// 抹 key 本身要用 key，首字节超时、stream_options 被拒后重发、RunPod 网关判断都要看响应状态和计时——这些都已经写在 llm-direct.js 里、
// 有一整套单元测试。搬整个模块 = 新代码最少，行为和页面直连时逐字节一样（请求体由同一个 payloadOf 拼）。
//
// 这一阶段 key 表只在内存里（主页面每次请求前用 STAGE1_PLAIN_KEYS 递进来，见 vault-protocol.js），保险箱不存任何东西。

import { createDirectBackend, STORE_KEY } from '../llm-direct.js';
import { sanitizeEndpoints, scrub } from '../openai-shared.js';
import { fetchProvider } from '../imgsearch-fetch.js';
import { checkRequest, errorInfo, STAGE1_PLAIN_KEYS, PROTOCOL_VERSION } from './vault-protocol.js';

/** 保险箱发出的请求失败在「连不上」这一类时补的一句：这是保险箱模式特有的可能原因（请求的 Origin 是 null） */
export const VAULT_NETWORK_NOTE = '（保险箱试验：这次请求是从隔离的小页面发出的，请求头里的 Origin 是 null；有的接口只放行网站自己的地址，会因此被拦下。把试验开关 smalltalk.vault 关掉就会改回由页面直接发。）';

/**
 * 出门前最后一道（设计 C.6）里参与抹除的 key 至少多长。短于这个的 key（本地模型 / Ollama / 中转站常填的 `1`、`none`、`EMPTY`）
 * 本来也谈不上机密，拿它去搜会把正常回复里的 "1"、"nonetheless" 改坏。
 * 注意：这只管【这一道额外的检查】。报错文字由 llm-direct.js 自己的 scrub 抹过（那边不分长短，和直连时一模一样），这里不改它的行为。
 */
export const MIN_SCRUB_KEY_LENGTH = 8;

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

/**
 * 在一个端口上开一个保险箱服务。
 * @param {{
 *   port: MessagePort,              握手时主页面给的那个端口；以后只听它
 *   fetchFn?: typeof fetch,         默认调用时现取 globalThis.fetch
 *   pageUrl?: () => string,         主页面的地址（握手时告诉我们的，只用于「https 页面请求 http 地址」那句提示；撒谎无害）
 *   backendOpts?: object,           透传给 createDirectBackend（测试里调短超时用）
 * }} deps
 * @returns {{close(): void, stats(): {leaksBlocked: number}}}
 */
export function createVaultServer({ port, fetchFn = (...a) => globalThis.fetch(...a), pageUrl = () => '', backendOpts = {} }) {
  // ───── 内存里的 key 表（第 ① 阶段由主页面递进来；第 ② 阶段换成保险箱自己解开的密文） ─────
  let endpoints = [];                       // 已经过 sanitizeEndpoints 的 Endpoint[]（含 apiKey）
  const imgProviders = new Map();           // 调用专用 id → 图片搜索接口（含 apiKey）；每次搜图递一条、搜完就删（见 handle）
  let leaksBlocked = 0;

  // 给 llm-direct.js 用的「存储」：只在内存里。get 在被调用的那一刻就取快照（post 一开头就读，之后表被换掉也不影响在途的这次）
  const kv = {
    get(k) { return Promise.resolve(k === STORE_KEY ? { version: 2, endpoints: structuredClone(endpoints) } : undefined); },
    async transact(keys, fn) {
      const ops = fn(keys.map((k) => (k === STORE_KEY ? { version: 2, endpoints: structuredClone(endpoints) } : undefined))) ?? [];
      for (const op of ops) if (op && op.set === STORE_KEY) endpoints = sanitizeEndpoints(op.value?.endpoints);
      return ops.length > 0;
    },
  };
  // canWrite 永远放行：只读标签页 / 停止保存这些判断在主页面做（llm-vault.js），保险箱这头改的只是自己内存里的表
  const backend = createDirectBackend({ kv, fetchFn, canWrite: () => null, pageUrl, ...backendOpts });

  /**
   * 出门前最后一道（设计 C.6）：只用【这一次请求用到的那一把 key】（post / fetchModels = 那个接口的，imgSearch = 那个图片搜索接口的），
   * 而且只在 key 至少 MIN_SCRUB_KEY_LENGTH 个字符时才查；只查要发出去的字符串值（增量 text、value 里的字符串、error.message），不查 id / ok 这些信封字段。
   * 查到就把那一段换成 [已隐藏] 照发，不把整条换成错误。
   *
   * 和直连比（复核后定的，2026-12-11）：直连时模型的正文【不抹】（llm-direct.js 只抹报错文字，而且不分 key 长短）。所以
   *   - 报错文字：直连那边的 scrub 已经抹过（同一份代码），这里再查一遍是兜底，对正常情况是空操作 → 和直连一字不差；
   *   - 模型正文：只有「正文里原样出现了这次请求那把 ≥ 8 个字符的 key」时才和直连不同（直连照显示，这里显示成 [已隐藏]）。
   *     这种回复本来就不正常（多半是上游把请求头回显进了正文），宁可多改这一处也不让 key 从保险箱流出去；
   *     key 被拆在两条增量之间时这一道查不到（直连也不抹，至少不比直连差）。
   * 防的是我们自己的代码哪天写错（正常情况下 llm-direct.js 早已抹过报错），不是常规路径。
   */
  function out(msg, key) {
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

  async function doFetchModels(args) {
    await backend.fetchEndpointModels(args.id);   // 报错文字和直连时一样（同一份代码）；写的是内存里的表
    const e = endpoints.find((x) => x.id === args.id);
    if (!e) throw new Error('没有这个接口（查询期间被删除了）');
    return { models: [...e.models], modelsFetchedAt: e.modelsFetchedAt, modelCtx: e.modelCtx ? { ...e.modelCtx } : null };
  }

  function doImgSearch(args, ac) {
    const p = imgProviders.get(args.providerId);
    if (!p) return Promise.resolve({ reason: '找不到这个图片搜索接口', kind: 'config' });
    return fetchProvider(p, args.q, { signal: ac.signal, fetchFn, ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}) });
  }

  async function handle(data) {
    const r = checkRequest(data);
    if (!r.ok) { if (r.id != null) out({ id: r.id, ok: false, error: { name: 'Error', message: '保险箱拒绝了这条消息：' + r.error } }); return; }
    const { id, type, args } = r;
    switch (type) {
      case 'status':
        out({ id, ok: true, value: { v: PROTOCOL_VERSION, stage: 1, endpoints: endpoints.length, imgProviders: imgProviders.size } });
        return;
      // 【过渡用，第 ② 阶段删除】主页面把明文 key 递进来（见 vault-protocol.js STAGE1_PLAIN_KEYS）
      // 接口表：整表替换（不在新表里的旧条目随之没了）。
      // 图片搜索接口：每次搜图由主页面递【一条】、id 是这次调用专用的（llm-vault.js 生成），搜完就删（见下面 finally），所以不会越攒越多，
      // 两次并发的搜图也不会互相顶掉
      case STAGE1_PLAIN_KEYS:
        if (args.endpoints) endpoints = sanitizeEndpoints(args.endpoints);
        for (const p of args.imgProviders ?? []) if (p && typeof p === 'object' && typeof p.id === 'string' && p.id) imgProviders.set(p.id, structuredClone(p));
        out({ id, ok: true, value: true });
        return;
      case 'abort':
        inflight.get(args.id)?.abort();
        out({ id, ok: true, value: true });
        return;
      default: break;
    }
    // 这次请求用到的那一把 key（出门检查只用它，见 out）。在发请求之前取：之后表被换掉也不影响
    const key = type === 'post' ? endpoints.find((e) => e.id === args.body.endpoint)?.apiKey
      : type === 'fetchModels' ? endpoints.find((e) => e.id === args.id)?.apiKey
        : imgProviders.get(args.providerId)?.apiKey;
    const ac = new AbortController();
    inflight.set(id, ac);
    try {
      const value = type === 'post' ? await doPost(id, args, ac, key)
        : type === 'fetchModels' ? await doFetchModels(args)
          : await doImgSearch(args, ac);
      out({ id, ok: true, value }, key);
    } catch (e) {
      out({ id, ok: false, error: failInfo(e) }, key);
    } finally {
      inflight.delete(id);
      if (type === 'imgSearch') imgProviders.delete(args.providerId);   // 【过渡】这次调用专用的那一条用完就删
    }
  }

  port.onmessage = (ev) => { handle(ev.data); };
  if (typeof port.start === 'function') port.start();
  return {
    close() { for (const ac of inflight.values()) ac.abort(); inflight.clear(); port.onmessage = null; try { port.close(); } catch {} },
    stats: () => ({ leaksBlocked }),
  };
}
