// 「保险箱模式」的网页版后端（第 ② 阶段，2026-12-11）：对外的函数和 llm-direct.js 的 createDirectBackend 一一对应、签名和返回形状相同，
// 界面模块照旧调 llm.js 的 listEndpoints / generate / fetchEndpointModels……不用知道 key 在哪。设计见 docs/vault-plan.md F / H 节；契约见 types.js「保险箱」。
//
// 保险箱模式 = 存储里有密文（键 'vault'），主页面的存储里【没有任何明文 key】：
//   - 'endpoints' / 'imgsearch' 两个键只存公开信息（名字、地址、模型名单、hasKey），只是显示用的缓存；权威的那份在密文里。
//   - 带 key 的请求（生成、拉模型列表、图片搜索）全部交给保险箱（sandbox iframe）去发；保险箱只用它自己解开的地址拼请求。
//   - 增删改：名字、模型名单、删除这些主页面可以发起（保险箱改它内存里的表、重新加密）；地址和 key 只能在保险箱自己画的表单里输入（editEndpoint）。
//   - 每次保险箱改了表，它回来一份新密文 + 公开信息，这里在【一个 IndexedDB 事务】里把三样一起写进存储（commit）；写失败就让保险箱回到存储里那份（reloadBlob）。
// 这次没解锁（锁屏上点了「跳过」）：列表照常（公开缓存），所有要 key 的请求和增删改都报「还没解锁，刷新后在锁屏上输入密码」。
// 保险箱不在了（iframe 被拆掉 / 重新加载）：同样报错、提示刷新——【没有退回直连这条路】，主页面根本没有明文 key。

import { STORE_KEY } from './llm-direct.js';
import { sanitizeEndpoints, publicEndpoint, isBuiltinId } from './openai-shared.js';
import { normalizeProviders, failText, IMGSEARCH_KEY } from './phone-imgsearch.js';

/** 存储里那份密文的键（types.js「保险箱」） */
export const VAULT_KEY = 'vault';
/** 保险箱模式下 key 只能在保险箱里填：主页面的增删改带了 apiKey / 改了地址就这么说 */
export const KEY_IN_VAULT = '这个浏览器的 key 加了密码：接口地址和 key 只能在保险箱的表单里改（「接口」页里点「在保险箱里编辑」）';
const BUILTIN = '这是本地版才有的内置接口，网页版里不能修改、删除或获取模型列表';

const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

/** 存储里还有没有明文 key（接口或图片搜索接口里任何一条 apiKey 非空）——「上次给 key 设密码没做完」（明文 + 密文并存）的标志 */
export function hasPlainKeys(epRaw, imgRaw) {
  const eps = epRaw && epRaw.version === 2 && Array.isArray(epRaw.endpoints) ? epRaw.endpoints : [];
  const iss = imgRaw && Array.isArray(imgRaw.list) ? imgRaw.list : [];
  return [...eps, ...iss].some((e) => e && typeof e.apiKey === 'string' && e.apiKey.trim() !== '');
}
/**
 * 明文 + 密文并存时不许改接口（2026-12-11 复核）：这时明文里可能有密文没有的 key（比如上次迁移失败后在明文模式下新加的接口），
 * commit 会用公开缓存把明文整个盖掉 → 那把 key 两边都没了。所以这期间一律拒绝改动，等下次在锁屏上解锁时 finishMigration 把明文并进去再说。
 * 发请求不受影响（照样用保险箱里有的那些 key）。
 */
export const MIGRATION_PENDING = '上次给 key 设密码还没做完（浏览器里明文和加密的 key 各有一份）：刷新页面，在锁屏上解锁后会自动补完；补完之前不能改接口';

/** 公开缓存里的一条接口（存储形状）：没有 apiKey，只有 hasKey */
export function storeEndpoint(p) {
  return { id: p.id, name: p.name, type: 'openai', baseUrl: p.baseUrl, models: [...(p.models ?? [])], modelsFetchedAt: p.modelsFetchedAt ?? null,
    ...(p.modelCtx ? { modelCtx: { ...p.modelCtx } } : {}), ...(p.autoModels === false ? { autoModels: false } : {}), hasKey: p.hasKey === true };
}
/** 公开缓存里的一条图片搜索接口（存储形状）：publicProvider 的结果原样（已经没有 apiKey，只有 hasKey） */
export function storeImgSearch(p) {
  const { apiKey: _drop, ...rest } = p;
  return { ...rest, hasKey: p.hasKey === true };
}

/**
 * 读公开缓存（'endpoints' 键）→ PublicEndpoint[]。hasKey 取缓存里记的那个（迁移没做完时明文 key 还在，那也算有）；ready 按「地址 + hasKey」重算。
 */
export function readPublicEndpoints(raw) {
  const list = raw && raw.version === 2 && Array.isArray(raw.endpoints) ? raw.endpoints : [];
  const has = new Map(list.map((e) => [e && e.id, !!e && (e.hasKey === true || (typeof e.apiKey === 'string' && e.apiKey.trim() !== ''))]));
  return sanitizeEndpoints(list).map((e) => {
    const p = publicEndpoint(e);
    p.hasKey = has.get(e.id) === true;
    const missing = [!p.baseUrl && '接口地址', !p.hasKey && 'API Key'].filter(Boolean);
    p.ready = missing.length === 0;
    if (missing.length) p.detail = `缺少${missing.join('、')}`; else delete p.detail;
    return p;
  });
}
/** 读公开缓存（'imgsearch' 键）→ 图片搜索接口的公开版（hasKey 同上） */
export function readPublicImgSearch(raw) {
  const list = raw && Array.isArray(raw.list) ? raw.list : Array.isArray(raw) ? raw : [];
  const has = new Map(list.map((p) => [p && p.id, !!p && (p.hasKey === true || (typeof p.apiKey === 'string' && p.apiKey !== ''))]));
  return normalizeProviders(raw).map((p) => { const { apiKey: _d, ...rest } = p; return { ...rest, hasKey: has.get(p.id) === true }; });
}

/**
 * @param {{
 *   kv: {get(key: string): Promise<any>, transact(keys: string[], fn: Function): Promise<boolean>},
 *   canWrite?: () => string|null,
 *   client: () => ({call: Function, stream: Function, alive: () => boolean} | null),   这次页面加载的保险箱客户端（src/vault-state.js vaultInfo.client）
 *   unlocked: () => boolean,     这次解锁了没有
 *   lockedText: string,          没解锁时的那句话
 *   checkHealth?: () => Promise<object>,
 * }} deps
 */
export function createVaultBackend({ kv, canWrite = () => null, client, unlocked, lockedText, checkHealth = async () => ({ ok: true, claudePath: null }) }) {
  let lastIv = null;   // 上次和保险箱对齐过的那份密文（按正文的 iv 认）：存储里的变了（别的标签页改的）就先让保险箱换上

  const lockedError = () => Object.assign(new Error(lockedText), { vaultCode: 'locked' });
  /** 能用的保险箱客户端；没解锁 / 不在了就抛给人看的错误 */
  function need() {
    if (!unlocked()) throw lockedError();
    const c = client();
    if (!c || !c.alive()) throw new Error('保险箱不在了（隔离的小页面被拆掉或重新加载），解开的 key 也跟着没了：请刷新页面，在锁屏上重新解锁');
    return c;
  }
  const mustWrite = () => { const why = canWrite(); if (why) throw new Error(why); };
  /** 改接口之前：能写，而且存储里没有残留的明文 key（明文 + 密文并存时不许改，见 MIGRATION_PENDING）。在弹保险箱表单之前就查，免得用户白填 */
  async function mustEdit() {
    mustWrite();
    const [e, i] = await Promise.all([kv.get(STORE_KEY), kv.get(IMGSEARCH_KEY)]);
    if (hasPlainKeys(e, i)) throw new Error(MIGRATION_PENDING);
  }

  /** 存储里的密文和保险箱内存里的对得上吗：对不上（别的标签页改过）就让保险箱换上存储里那份 */
  async function sync(c) {
    const b = await kv.get(VAULT_KEY);
    const iv = b && b.body && b.body.iv;
    if (!iv) return;
    if (lastIv === null) { lastIv = iv; return; }   // 第一次：启动时保险箱就是用存储里这份解开的（或刚写进去的）
    if (iv === lastIv) return;
    await c.call('reloadBlob', { blob: b });
    lastIv = iv;
  }

  /**
   * 保险箱改了表：一个事务里写新密文 + 公开缓存。写不进去就让保险箱回到存储里那份（免得它内存里的和存储对不上），再把错误抛出去。
   * @param {{blob: object, endpoints?: object[], imgsearch?: object[]}} r
   */
  async function commit(c, r) {
    try {
      mustWrite();
      await kv.transact([VAULT_KEY, STORE_KEY, IMGSEARCH_KEY], ([, epRaw, imgRaw]) => {
        // 同一个事务里再查一次：明文 + 密文并存时绝不能用公开缓存盖掉明文（见 MIGRATION_PENDING）
        if (hasPlainKeys(epRaw, imgRaw)) throw new Error(MIGRATION_PENDING);
        const ops = [{ set: VAULT_KEY, value: r.blob }];
        if (r.endpoints) ops.push({ set: STORE_KEY, value: { version: 2, endpoints: r.endpoints.map(storeEndpoint) } });
        if (r.imgsearch) {
          if (r.imgsearch.length) ops.push({ set: IMGSEARCH_KEY, value: { version: 1, list: r.imgsearch.map(storeImgSearch) } });
          else if (imgRaw !== undefined) ops.push({ del: IMGSEARCH_KEY });
        }
        return ops;
      });
      lastIv = r.blob?.body?.iv ?? lastIv;
    } catch (e) {
      try { const b = await kv.get(VAULT_KEY); if (b) { await c.call('reloadBlob', { blob: b }); lastIv = b.body?.iv ?? lastIv; } } catch { /* 保险箱也回不去：下次请求前 sync 再试 */ }
      throw e;
    }
  }

  const readList = async () => readPublicEndpoints(await kv.get(STORE_KEY));
  const findPublic = async (id) => (await readList()).find((e) => e.id === id) ?? null;

  /** 改动类操作的公共部分：要能写、解锁了、和存储对齐，然后调保险箱、写存储 */
  async function mutate(type, args) {
    await mustEdit();
    const c = need();
    await sync(c);
    const r = await c.call(type, args);
    await commit(c, r);
    return r;
  }

  // ───── 和 createDirectBackend 同名同签名的那组 ─────

  async function listEndpoints() { return readList(); }

  async function createEndpoint(input) {
    if (input && typeof input.apiKey === 'string' && input.apiKey.trim()) throw new Error(KEY_IN_VAULT);
    const r = await mutate('addEndpoint', { baseUrl: String(input?.baseUrl ?? ''), ...(input?.name ? { name: String(input.name) } : {}) });
    return findPublic(r.id);
  }

  async function updateEndpoint(id, patch) {
    if (isBuiltinId(id)) throw new Error(BUILTIN);
    if (patch && ('apiKey' in patch || 'baseUrl' in patch)) {
      // 「保存」时表单把没改的地址也带上：地址和现在一样就当没带（只是名字 / 模型名单）
      const cur = await findPublic(id);
      const sameUrl = !('baseUrl' in patch) || (cur && String(patch.baseUrl).trim().replace(/\/+$/, '') === cur.baseUrl);
      if ('apiKey' in patch || !sameUrl) throw new Error(KEY_IN_VAULT);
    }
    const args = { id };
    for (const k of ['name', 'models', 'modelCtx', 'autoModels']) if (patch && patch[k] !== undefined) args[k] = patch[k];
    await mutate('updateEndpoint', args);
    return findPublic(id);
  }

  async function deleteEndpoint(id) {
    if (isBuiltinId(id)) throw new Error(BUILTIN);
    await mutate('deleteEndpoint', { id });
  }

  /** 整体备份要带的接口（保险箱模式下【不带 key】：key 不离开保险箱。备份带的是加密后的那份，vault-backup.js） */
  async function exportEndpointsForBackup() {
    return (await readList()).map((e) => ({ name: e.name, baseUrl: e.baseUrl, models: [...e.models], ...(e.modelCtx ? { modelCtx: { ...e.modelCtx } } : {}), ...(e.autoModels === false ? { autoModels: false } : {}) }));
  }

  async function fetchEndpointModels(id) {
    if (isBuiltinId(id)) throw new Error(BUILTIN);
    await mutate('fetchModels', { id });
    return findPublic(id);
  }

  /** 和直连的 post 同签名、同语义（见 llm-direct.js post） */
  async function post(body, opts = {}) {
    if (opts.signal && opts.signal.aborted) throw abortError();
    const c = need();
    await sync(c);
    if (opts.signal && opts.signal.aborted) throw abortError();
    return c.stream('post', { body }, { onDelta: opts.onDelta, onUsage: opts.onUsage, signal: opts.signal });
  }

  /**
   * 图片搜索接口的一次请求（同 imgsearch-fetch.js fetchProvider：永远不抛错）。p 只用它的 id：地址、key 都用保险箱自己那份。
   */
  async function imgSearch(p, q, { signal, timeoutMs } = {}) {
    try {
      const c = need();
      await sync(c);
      return await c.stream('imgSearch', { providerId: String(p?.id ?? ''), q: String(q ?? ''), ...(timeoutMs ? { timeoutMs } : {}) }, { signal });
    } catch (e) {
      if (e && e.name === 'AbortError') return { reason: failText('aborted', { host: p?.host }), kind: 'aborted' };
      if (e && e.vaultCode === 'locked') return { reason: lockedText, kind: 'config' };
      return { reason: failText('network', { host: p?.host }), kind: 'network' };
    }
  }

  // ───── 保险箱模式才有的：要在保险箱表单里填的那几样 ─────

  /**
   * 新增 / 编辑接口：保险箱弹自己的表单（名字、地址、key、粘贴框），用户填完保存。调用方（ui/vault-dialog.js）负责把表单的位置摆好。
   * @returns {Promise<{result: 'saved', ep: object, model: string} | {result: 'cancelled'}>}
   */
  async function editEndpoint(id) {
    await mustEdit();
    const c = need();
    await sync(c);
    const r = await c.call('editEndpoint', id ? { id } : {});
    if (r?.result !== 'saved') return { result: 'cancelled' };
    await commit(c, r);
    return { result: 'saved', ep: await findPublic(r.id), model: r.model || '' };
  }

  /** 图片搜索接口：保存（key 在保险箱的框里填）。返回同 imgsearch-store.js saveImgSearch：{provider, keyCleared}，取消 = null */
  async function editImgSearch(draft, id) {
    await mustEdit();
    const c = need();
    await sync(c);
    const { apiKey: _d, ...clean } = draft ?? {};   // 主页面表单里不会有 key 框；就算有也不往保险箱递（递了会被拒）
    const r = await c.call('editImgSearch', { ...(id ? { id } : {}), draft: clean });
    if (r?.result !== 'saved') return null;
    await commit(c, r);
    return { provider: r.imgsearch.find((p) => p.id === r.id) ?? null, keyCleared: !!r.keyCleared };
  }
  const imgMutate = (op, id, extra = {}) => mutate('imgMutate', { op, id, ...extra }).then(() => true);
  async function imgImport(items) {
    const clean = (Array.isArray(items) ? items : []).map((x) => { if (!x || typeof x !== 'object') return x; const { apiKey: _d, ...rest } = x; return rest; });
    const r = await mutate('imgImport', { items: clean });
    return { added: r.added, filled: r.filled, skipped: r.skipped, dropped: r.dropped };
  }

  return {
    listEndpoints, createEndpoint, updateEndpoint, deleteEndpoint, exportEndpointsForBackup, checkHealth,
    fetchEndpointModels, post, imgSearch,
    editEndpoint, editImgSearch, imgMutate, imgImport,
    isVault: true,
  };
}
