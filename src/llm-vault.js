// 「保险箱代发」后端（网页版，试验中，默认关）：对外的函数和 llm-direct.js 的 createDirectBackend 一一对应、签名和返回形状相同，
// 区别只在「带着 key 发请求」的那几个（post / fetchEndpointModels / 图片搜索）交给保险箱（sandbox iframe，见 src/vault/）去发。
// 设计见 docs/vault-plan.md J 节第 ① 阶段；契约见 types.js「保险箱」。只有 localStorage smalltalk.vault = '1' 时 llm.js 才会用它。
//
// 第 ① 阶段的实话：key 仍然明文存在主页面的存储里（和直连时一样），每次请求前由这里读出来、用过渡用的 STAGE1_PLAIN_KEYS 消息递给保险箱。
// 所以这一阶段【没有任何安全收益】，只是先把「代发」这条路做出来、测稳（流式、中止、用量、stream_options 回退、RunPod 重发标记、报错文字都要和直连一样）。
// 接口的增删改、列表、整体备份的出口照旧走直连后端（plain）——它们不发网络请求，第 ② 阶段才搬。
//
// 保险箱起不来（源码取不到、装载出错、超时）或中途被重新加载：记一行日志，之后改由页面直接发（key 本来就在页面里，退回无损）。
// 「请求被跨域拦下」不自动退回：那时请求可能已经到了上游（花了额度），再从页面发一次就是重复花钱；保险箱给的报错里会多一句原因（vault-ops.js VAULT_NETWORK_NOTE）。

import { STORE_KEY } from './llm-direct.js';
import { sanitizeEndpoints, publicEndpoint, isBuiltinId } from './openai-shared.js';
import { fetchProvider as fetchProviderHere } from './imgsearch-fetch.js';
import { failText } from './phone-imgsearch.js';
import { STAGE1_PLAIN_KEYS } from './vault/vault-protocol.js';

/**
 * @param {{
 *   plain: ReturnType<import('./llm-direct.js').createDirectBackend>,   页面直连的后端（增删改、列表、退回时用）
 *   kv: {get(key: string): Promise<any>, transact(keys: string[], fn: Function): Promise<boolean>},
 *   canWrite?: () => string|null,
 *   startHost: () => Promise<{call: Function, stream: Function, alive: () => boolean}>,   建保险箱（ui/vault-host.js startVault）；测试里换成假的
 *   onFallback?: (why: string) => void,   保险箱用不了、改由页面直接发时调一次（llm.js 记日志）
 * }} deps
 */
export function createVaultBackend({ plain, kv, canWrite = () => null, startHost, onFallback = () => {} }) {
  let state = 'starting';   // 'starting' | 'on' | 'fallback'
  let fellBack = false;
  const fallback = (why) => {
    state = 'fallback';
    if (!fellBack) { fellBack = true; try { onFallback(String(why)); } catch {} }
    return null;
  };
  // 一创建就开始建保险箱（不等第一次请求），这样第一次发请求时多半已经就绪；建的过程不挡列表、增删改
  const hostP = Promise.resolve().then(startHost).then((c) => { state = 'on'; return c; }, (e) => fallback((e && e.message) || e));

  let imgSeq = 0;
  const abortError = () => new DOMException('The operation was aborted.', 'AbortError');
  /**
   * 能用的保险箱客户端，或 null（= 这次改由页面直接发）。等保险箱就绪时和 signal 赛跑：用户点了停止就立刻以 AbortError 结束
   * （启动本身有总超时，见 ui/vault-host.js；这里只是不让「停止」也跟着等）。
   */
  async function host(signal) {
    if (signal && signal.aborted) throw abortError();
    let onAbort = null;
    const c = signal
      ? await Promise.race([hostP, new Promise((_, rej) => { onAbort = () => rej(abortError()); signal.addEventListener('abort', onAbort, { once: true }); })])
        .finally(() => signal.removeEventListener('abort', onAbort))
      : await hostP;
    if (!c) return null;
    if (!c.alive()) return fallback('保险箱不在了（iframe 被重新加载或拆掉）');
    return c;
  }

  const readList = async () => {
    const raw = await kv.get(STORE_KEY);
    return sanitizeEndpoints(raw && raw.version === 2 ? raw.endpoints : []);
  };
  // 【过渡用，第 ② 阶段删除】把整张明文 key 表递给保险箱（vault-protocol.js STAGE1_PLAIN_KEYS）
  const handKeys = async (c) => c.call(STAGE1_PLAIN_KEYS, { endpoints: await readList() });

  /** 和直连的 post 同签名、同语义（见 llm-direct.js post）。表在请求前现读，所以删 / 改接口立刻生效 */
  async function post(body, opts = {}) {
    const c = await host(opts.signal);
    if (!c) return plain.post(body, opts);
    await handKeys(c);
    if (opts.signal && opts.signal.aborted) throw abortError();   // 递 key 的那一下里点了停止：不发（和直连一样，中止了的请求不到上游）
    return c.stream('post', { body }, { onDelta: opts.onDelta, onUsage: opts.onUsage, signal: opts.signal });
  }

  /**
   * 和直连的 fetchEndpointModels 同语义：保险箱去查（报错文字是同一份代码出的），结果由这里写进存储——
   * 同一个事务里核对「接口还在、地址和 key 都没变」（拿的是递进去的那一份来比），和直连时的规矩一样。
   */
  async function fetchEndpointModels(id) {
    const c = await host();
    if (!c) return plain.fetchEndpointModels(id);
    if (!isBuiltinId(id)) { const why = canWrite(); if (why) throw new Error(why); }   // 结果要写进存储：只读标签页连请求都不发（内置 id 让保险箱报和直连一样的话）
    const list = await readList();
    await c.call(STAGE1_PLAIN_KEYS, { endpoints: list });   // 【过渡用，第 ② 阶段删除】
    const r = await c.call('fetchModels', { id });
    const sent = list.find((e) => e.id === id);
    const why = canWrite();
    if (why) throw new Error(why);
    let result;
    await kv.transact([STORE_KEY], ([raw]) => {
      const l = sanitizeEndpoints(raw && raw.version === 2 ? raw.endpoints : []);
      const i = l.findIndex((e) => e.id === id);
      if (i < 0 || !sent) throw new Error('没有这个接口（查询期间被删除了）');
      const cur = l[i];
      if (cur.baseUrl !== sent.baseUrl || cur.apiKey !== sent.apiKey) throw new Error('查询期间接口的地址或 key 被修改了，请重新获取');
      cur.models = Array.isArray(r?.models) ? r.models.filter((m) => typeof m === 'string') : [];
      cur.modelsFetchedAt = typeof r?.modelsFetchedAt === 'string' ? r.modelsFetchedAt : new Date().toISOString();
      if (r?.modelCtx && typeof r.modelCtx === 'object') cur.modelCtx = r.modelCtx; else delete cur.modelCtx;
      const clean = sanitizeEndpoints(l);   // 过一遍清洗再写（和读的时候同一套规则）
      result = publicEndpoint(clean.find((e) => e.id === id));
      return [{ set: STORE_KEY, value: { version: 2, endpoints: clean } }];
    });
    return result;
  }

  /**
   * 图片搜索接口的一次请求（同 imgsearch-fetch.js fetchProvider：永远不抛错）。p 是含 key 的那一条（可能是「测试」按钮的草稿，没有 id）。
   * 保险箱用不了时原地发。
   */
  async function imgSearch(p, q, { signal, timeoutMs } = {}) {
    let c;
    try { c = await host(signal); } catch (e) {
      if (e && e.name === 'AbortError') return { reason: failText('aborted', { host: p?.host }), kind: 'aborted' };
      c = null;
    }
    if (!c) return fetchProviderHere(p, q, { signal, ...(timeoutMs ? { timeoutMs } : {}) });
    // 这次调用专用的 id：保险箱搜完就删掉这一条（vault-ops.js），不会越攒越多；并发的两次搜图也不会互相顶掉。草稿（「测试」按钮）没有 id
    const providerId = `${typeof p?.id === 'string' && p.id ? p.id.slice(0, 100) : 'draft'}#${++imgSeq}`;
    try {
      await c.call(STAGE1_PLAIN_KEYS, { imgProviders: [{ ...p, id: providerId }] });   // 【过渡用，第 ② 阶段删除】
      return await c.stream('imgSearch', { providerId, q: String(q ?? ''), ...(timeoutMs ? { timeoutMs } : {}) }, { signal });
    } catch (e) {
      if (e && e.name === 'AbortError') return { reason: failText('aborted', { host: p?.host }), kind: 'aborted' };
      return { reason: failText('network', { host: p?.host }), kind: 'network' };
    }
  }

  return {
    listEndpoints: plain.listEndpoints,
    createEndpoint: plain.createEndpoint,
    updateEndpoint: plain.updateEndpoint,
    deleteEndpoint: plain.deleteEndpoint,
    exportEndpointsForBackup: plain.exportEndpointsForBackup,
    checkHealth: plain.checkHealth,
    fetchEndpointModels, post, imgSearch,
    /** 'starting' | 'on' | 'fallback'（测试 / 排查用） */
    vaultState: () => state,
    whenStarted: () => hostP.then(() => state),
  };
}
