// 明文模式 ⇄ 保险箱模式的迁移（第 ② 阶段，2026-12-11；设计 H.8）。只在启动锁屏上、保险箱封存之前、卡的代码跑之前由 ui/vault-boot.js 调。
// 不碰 DOM：存储（kv）和保险箱客户端（client）都是传进来的，Node 里能用假的测每一步失败（test/vault-migrate.test.mjs）。
//
// 【最要紧的规矩：绝不能丢 key】任何时候、任何一步失败（存储写不进去、页面被关掉、浏览器崩了），存储里都至少有下面一样：
//   - 完整的明文（'endpoints' / 'imgsearch' 里带 apiKey，就是设密码之前的样子）；
//   - 或一份【已经核对过】能用同一个密码解开、内容一致的密文（'vault'）。
// 两样可以短暂并存（叫它「明文 + 密文」），绝不会两样都没有。
//
// 存储的三种状态（P = 明文，V = 密文）：
//   P      明文模式（只有明文）
//   P + V  迁移 / 关掉保险箱做到一半：两份都在、都完整。下次启动按保险箱模式走（锁屏要密码），解锁后把这件事做完（finishMigration）
//   V      保险箱模式（只有密文 + 公开缓存）
//
// 设密码（migrateToVault，P → V）：
//   ① 读出明文 → setup：保险箱在它自己的界面里让用户设两遍密码、生成 DEK、加密，并【自检】：用同一个密码从头解一遍、逐项比对（vault-ops.js doSetup）
//   ② 只写密文（明文不动）——存储：P + V；写失败 = 什么都没写，还是 P
//   ③ 读回来：和写进去的逐字节一样、保险箱用内存里的 DEK 解开和表一致——不一致就把刚写的密文删掉（回到 P）
//   ④ 一个事务里把明文换成公开缓存（同时核对密文还是那份、明文在这期间没被改过）——存储：V；失败就把密文删掉回到 P（删也失败 = 停在 P + V，下次启动补完）
// 关掉保险箱（disableVault，V → P）是反方向的同一套：先写回明文（P + V）→ 读回核对 → 再删密文（P）。
// 改密码（changePassword）：DEK 不变，只换密码那一层包装，单个键原子地替换；失败 = 旧密码照旧能用。

import { STORE_KEY } from './llm-direct.js';
import { sanitizeEndpoints } from './openai-shared.js';
import { normalizeProviders, IMGSEARCH_KEY } from './phone-imgsearch.js';
import { VAULT_KEY, storeEndpoint, storeImgSearch, hasPlainKeys } from './llm-vault.js';
import { sameBlob } from './vault/keyring.js';

/** 存储里还有没有明文 key（定义挪到 llm-vault.js：那边改表前也要查它，这里照旧转出去） */
export { hasPlainKeys };

/** 存储里的明文 → 交给保险箱的两张表（清洗过；含 apiKey） */
export function plainTables(epRaw, imgRaw) {
  return { endpoints: sanitizeEndpoints(epRaw && epRaw.version === 2 ? epRaw.endpoints : []), imgsearch: normalizeProviders(imgRaw) };
}

const snap = (v) => JSON.stringify(v ?? null);
const fail = (step, e, extra = {}) => ({ result: 'failed', step, error: String((e && e.message) || e || '').slice(0, 300), ...extra });

/** 把明文换成公开缓存的写操作（imgsearch 没有了就删键，和明文模式「空列表 = 删掉这个键」一致） */
function publicOps(r, imgRaw) {
  const ops = [{ set: STORE_KEY, value: { version: 2, endpoints: (r.endpoints ?? []).map(storeEndpoint) } }];
  if ((r.imgsearch ?? []).length) ops.push({ set: IMGSEARCH_KEY, value: { version: 1, list: r.imgsearch.map(storeImgSearch) } });
  else if (imgRaw !== undefined) ops.push({ del: IMGSEARCH_KEY });
  return ops;
}

/** 刚写进去的那份密文删掉（回到 P）。只删「还是那一份」的；返回删成没有 */
async function dropBlob(kv, blob) {
  try {
    await kv.transact([VAULT_KEY], ([v]) => (sameBlob(v, blob) ? [{ del: VAULT_KEY }] : []));
    return true;
  } catch { return false; }
}

/** 读回来的密文和写进去的一样、保险箱用内存里的 DEK 能解开且和它的表一致 */
async function verifyStored(kv, client, blob) {
  const back = await kv.get(VAULT_KEY).catch(() => undefined);
  if (!sameBlob(back, blob)) return false;
  const v = await client.call('verifyBlob', { blob: back }).catch(() => null);
  return !!(v && v.same === true);
}

/**
 * 设密码：P → V。返回 {result: 'done', blob, endpoints, imgsearch} | {result: 'cancelled'} | {result: 'failed', step, error, rolledBack?}
 * step：'precheck' | 'write-blob' | 'verify' | 'strip'。除了 strip 失败且删密文也失败（rolledBack: false，停在 P + V），失败后存储都回到 P。
 */
export async function migrateToVault({ kv, client }) {
  let epRaw, imgRaw, existing;
  try { [epRaw, imgRaw, existing] = await Promise.all([kv.get(STORE_KEY), kv.get(IMGSEARCH_KEY), kv.get(VAULT_KEY)]); }
  catch (e) { return fail('precheck', e); }
  if (existing !== undefined) return fail('precheck', '这个浏览器已经有保险箱了');
  const snapE = snap(epRaw), snapI = snap(imgRaw);
  const r = await client.call('setup', { plain: plainTables(epRaw, imgRaw) });
  if (!r || r.result !== 'created') return { result: 'cancelled' };
  // ② 只写密文：明文还在（P + V）
  try {
    await kv.transact([VAULT_KEY], ([cur]) => {
      if (cur !== undefined) throw new Error('这个浏览器已经有保险箱了');
      return [{ set: VAULT_KEY, value: r.blob }];
    });
  } catch (e) { return fail('write-blob', e); }
  // ③ 读回来核对
  if (!await verifyStored(kv, client, r.blob)) {
    const rolledBack = await dropBlob(kv, r.blob);
    return fail('verify', '写进去的密文读回来对不上', { rolledBack });
  }
  // ④ 明文换成公开缓存（同一个事务里核对：密文还是那份、明文这期间没被改过）
  try {
    await kv.transact([VAULT_KEY, STORE_KEY, IMGSEARCH_KEY], ([v, e, i]) => {
      if (!sameBlob(v, r.blob)) throw new Error('密文在这期间变了');
      if (snap(e) !== snapE || snap(i) !== snapI) throw new Error('接口在这期间被改了');
      return publicOps(r, i);
    });
  } catch (e) {
    const rolledBack = await dropBlob(kv, r.blob);
    return fail('strip', e, { rolledBack });
  }
  return { result: 'done', blob: r.blob, endpoints: r.endpoints, imgsearch: r.imgsearch };
}

/**
 * 迁移 / 关掉保险箱做到一半（P + V）时，解锁之后把明文并进保险箱、再去掉明文：P + V → V。
 * blob0 = 解锁用的那份密文。返回 {result: 'none'}（没有明文 key，不用做）| {result: 'done', blob, endpoints, imgsearch} | {result: 'failed', step, error}
 * 失败时存储停在 P + V（两份都完整），保险箱回到 blob0。
 */
export async function finishMigration({ kv, client, blob0 }) {
  let epRaw, imgRaw;
  try { [epRaw, imgRaw] = await Promise.all([kv.get(STORE_KEY), kv.get(IMGSEARCH_KEY)]); } catch (e) { return fail('precheck', e); }
  if (!hasPlainKeys(epRaw, imgRaw)) return { result: 'none' };
  const snapE = snap(epRaw), snapI = snap(imgRaw);
  const back = async () => { try { await client.call('reloadBlob', { blob: blob0 }); } catch { /* 保险箱回不去也没关系：这次页面加载不会再写密文（锁屏上的事做完就封存） */ } };
  let r;
  try { r = await client.call('importPlain', plainTables(epRaw, imgRaw)); } catch (e) { return fail('import', e); }
  try {
    await kv.transact([VAULT_KEY], ([v]) => {
      if (!sameBlob(v, blob0)) throw new Error('密文在这期间变了');
      return [{ set: VAULT_KEY, value: r.blob }];
    });
  } catch (e) { await back(); return fail('write-blob', e); }
  if (!await verifyStored(kv, client, r.blob)) {
    // 写进去的新密文读回来对不上：换回旧的那份（旧的本来就核对过：刚用它解锁）。换回也失败 = 存储里是什么就是什么，明文还在
    try { await kv.transact([VAULT_KEY], ([v]) => (sameBlob(v, r.blob) ? [{ set: VAULT_KEY, value: blob0 }] : [])); } catch { /* 明文还在 */ }
    await back();
    return fail('verify', '写进去的密文读回来对不上');
  }
  try {
    await kv.transact([VAULT_KEY, STORE_KEY, IMGSEARCH_KEY], ([v, e, i]) => {
      if (!sameBlob(v, r.blob)) throw new Error('密文在这期间变了');
      if (snap(e) !== snapE || snap(i) !== snapI) throw new Error('接口在这期间被改了');
      return publicOps(r, i);
    });
  } catch (e) { return fail('strip', e); }   // 新密文已经核对过、明文也还在：P + V，下次再补
  return { result: 'done', blob: r.blob, endpoints: r.endpoints, imgsearch: r.imgsearch };
}

/**
 * 改密码：保险箱在自己的界面里收新密码两遍、自检后交回新密文（DEK 不变）；这里原子地替换 'vault' 这一个键，读回核对，再让保险箱认这份。
 * 返回 {result: 'done', blob} | {result: 'cancelled'} | {result: 'failed', step, error}。失败 = 存储里还是旧的那份（旧密码照旧能用）。
 */
export async function changeVaultPassword({ kv, client, blob0 }) {
  const r = await client.call('changePassword');
  if (!r || r.result !== 'changed') return { result: 'cancelled' };
  try {
    await kv.transact([VAULT_KEY], ([v]) => {
      if (!sameBlob(v, blob0)) throw new Error('密文在这期间变了');
      return [{ set: VAULT_KEY, value: r.blob }];
    });
  } catch (e) { return fail('write-blob', e); }
  const back = await kv.get(VAULT_KEY).catch(() => undefined);
  if (!sameBlob(back, r.blob)) {
    try { await kv.transact([VAULT_KEY], ([v]) => (sameBlob(v, r.blob) ? [{ set: VAULT_KEY, value: blob0 }] : [])); } catch { /* ignore */ }
    return fail('verify', '写进去的密文读回来对不上，没有改（还是原来的密码）');
  }
  // 让保险箱认这份新密文（之后改接口重加密时沿用新的包装）。核对：正文还能用同一个 DEK 解开、内容一致
  try {
    await client.call('reloadBlob', { blob: back });
    const v = await client.call('verifyBlob', { blob: back });
    if (!v || v.same !== true) throw new Error('核对没通过');
  } catch (e) { return fail('adopt', e); }
  return { result: 'done', blob: r.blob };
}

/**
 * 关掉保险箱（不再加密）：V → P。保险箱在自己的界面里确认后交回明文表；先写回明文（P + V）→ 读回核对 → 再删密文（P）。
 * 返回 {result: 'done'} | {result: 'cancelled'} | {result: 'failed', step, error}。
 * 失败时：write-plain / verify 失败 = 回到 V（公开缓存复原）；delete-blob 失败 = 停在 P + V（两份都完整，下次启动按保险箱模式走、解锁后补成 V）。
 */
export async function disableVault({ kv, client, blob0 }) {
  const r = await client.call('disable');
  if (!r || r.result !== 'disabled') return { result: 'cancelled' };
  const plainE = { version: 2, endpoints: sanitizeEndpoints(r.endpoints) };
  const iss = normalizeProviders(r.imgsearch);
  const plainI = iss.length ? { version: 1, list: iss } : undefined;
  try {
    await kv.transact([VAULT_KEY, STORE_KEY, IMGSEARCH_KEY], ([v, , i]) => {
      if (!sameBlob(v, blob0)) throw new Error('密文在这期间变了');
      const ops = [{ set: STORE_KEY, value: plainE }];
      if (plainI) ops.push({ set: IMGSEARCH_KEY, value: plainI }); else if (i !== undefined) ops.push({ del: IMGSEARCH_KEY });
      return ops;
    });
  } catch (e) { return fail('write-plain', e); }
  let okBack = false;
  try {
    const [e, i] = await Promise.all([kv.get(STORE_KEY), kv.get(IMGSEARCH_KEY)]);
    okBack = snap(e) === snap(plainE) && snap(i) === snap(plainI);
  } catch { okBack = false; }
  if (!okBack) {
    // 写回去的明文读出来不对：把公开缓存复原（回到 V；密文一直没动过）
    try {
      const pub = await client.call('list');
      if (pub && !pub.locked) await kv.transact([VAULT_KEY, STORE_KEY, IMGSEARCH_KEY], ([v, , i]) => (sameBlob(v, blob0) ? publicOps(pub, i) : []));
    } catch { /* 复原不了：明文 + 密文都在（P + V），下次启动补成 V */ }
    return fail('verify', '写回去的明文读出来对不上，没有关掉');
  }
  try {
    await kv.transact([VAULT_KEY, STORE_KEY, IMGSEARCH_KEY], ([v, e, i]) => {
      if (!sameBlob(v, blob0)) throw new Error('密文在这期间变了');
      if (snap(e) !== snap(plainE) || snap(i) !== snap(plainI)) throw new Error('明文在这期间被改了');
      return [{ del: VAULT_KEY }];
    });
  } catch (e) { return fail('delete-blob', e); }
  return { result: 'done' };
}
