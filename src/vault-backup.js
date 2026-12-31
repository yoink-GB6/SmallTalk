// 保险箱模式（给 key 设了密码）的备份：把【加密后的 key】（存储键 'vault' 那份密文）带进备份 / 镜像，换设备后放回去（2026-12-31）。
// 纯函数，不碰 DOM / 存储，Node 里可测（test/vault-backup.test.mjs）。契约见 types.js 末尾「补记：保险箱模式的备份（带密文 key）」。
//
// 主页面只搬运密文，从头到尾不解开、也没有能解开它的东西：明文 key 仍然只在保险箱 iframe 的内存里。
// 备份对象里的两个顶层字段：
//   vault      存储里那份 VaultBlob 原样（src/vault/keyring.js）；
//   vaultList  {endpoints, imgsearch}：和密文同一时刻的公开缓存（名字、地址、模型名单、hasKey，【带 id】，没有 key）。
//              为什么要它：备份里的 endpoints 没有 id，照它重建的话接口会拿到新 id，和密文里的对不上。恢复时原样放回公开缓存，
//              解锁之后 ui/vault-boot.js refreshPublicCache 再以保险箱给出的列表为准改正一遍（文件被改过也只影响解锁前的显示）。
//
// ui/backup.js、ui/mirror.js 用到这里时一律函数体里 import()：这个文件会带进 src/vault/keyring.js 和 llm-vault.js，不设密码的用户启动时不该取它们。

import { VAULT_FORMAT, VAULT_VERSION, blobProblem } from './vault/keyring.js';
import { VAULT_KEY, readPublicEndpoints, readPublicImgSearch, storeEndpoint, storeImgSearch, hasPlainKeys } from './llm-vault.js';
import { STORE_KEY } from './llm-direct.js';
import { IMGSEARCH_KEY } from './phone-imgsearch.js';
import { base64ToBytes } from './backup-crypto.js';

/** 恢复 / 导出要一起读、一起写的三个键（顺序固定：planVaultRestore、vaultForBackup 按这个顺序收值） */
export const VAULT_BACKUP_KEYS = Object.freeze([VAULT_KEY, STORE_KEY, IMGSEARCH_KEY]);
/** 正文密文（base64）最多多少个字符：50 个接口 × 1000 个模型名也就十来 MB，再大的不是我们写的 */
export const MAX_BODY_CHARS = 16 * 1024 * 1024;
const WRAP_BYTES = 32 + 16;   // 包着的数据密钥 32 字节 + GCM 认证标签 16 字节，长度是固定的
const MIN_BODY_BYTES = 16;    // 至少有认证标签

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 备份文件里读来的密文（不可信）→ 只留认识的字段的干净副本。比 keyring.js blobProblem（读本机存储用）更严：
 *   · 正文先看长度再解码；· 只收【恰好一份】密码包装：每一份都要跑一遍密钥推导，塞上十几份能让锁屏卡很久，而我们自己只写一份；
 *   · 包装密文长度固定；· 不认识的字段、不认识的包装种类不带过来。
 * 迭代次数的范围（10 万 ~ 1000 万）、格式和版本由 blobProblem 管。
 * @returns {{blob: object} | {why: string}}  why 只有我们自己写的文字，不含文件里的内容（除了截短的版本号 / 迭代次数）
 */
export function cleanVaultBlob(raw) {
  if (!isObj(raw)) return { why: '不是保险箱的密文' };
  if (!isObj(raw.body) || typeof raw.body.data !== 'string') return { why: '保险箱密文的正文不对' };
  if (raw.body.data.length > MAX_BODY_CHARS) return { why: '保险箱密文太大了' };
  if (!Array.isArray(raw.wraps) || raw.wraps.length > 16) return { why: '保险箱密文的包装列表不对' };
  const pw = raw.wraps.filter((w) => isObj(w) && w.kind === 'password');
  if (pw.length !== 1) return { why: '保险箱密文的密码包装不是正好一份' };
  const [w] = pw;
  if (typeof w.data !== 'string' || w.data.length > 200) return { why: '保险箱密文的包装数据不对' };
  const why = blobProblem(raw);
  if (why) return { why };
  if (base64ToBytes(w.data).length !== WRAP_BYTES) return { why: '保险箱密文的包装数据不对' };
  if (base64ToBytes(raw.body.data).length < MIN_BODY_BYTES) return { why: '保险箱密文的正文不对' };
  if (!Number.isFinite(Date.parse(raw.updatedAt))) return { why: '保险箱密文的 updatedAt 不对' };
  return { blob: {
    format: VAULT_FORMAT, version: VAULT_VERSION, vaultId: raw.vaultId, updatedAt: raw.updatedAt,
    wraps: [{ kind: 'password', kdf: { name: w.kdf.name, hash: w.kdf.hash, iterations: w.kdf.iterations, salt: w.kdf.salt }, iv: w.iv, data: w.data }],
    body: { iv: raw.body.iv, data: raw.body.data },
  } };
}

/** 公开缓存（存储形状 / 备份里的 vaultList）→ 干净的 {endpoints, imgsearch}：坏项丢掉，里面就算写着 apiKey 也不带 */
function cleanList(epRaw, imgRaw) {
  return { endpoints: readPublicEndpoints(epRaw).map(storeEndpoint), imgsearch: readPublicImgSearch(imgRaw).map(storeImgSearch) };
}
const withKey = (l) => l.filter((x) => x.hasKey === true).length;

/**
 * 导出：同一个事务里读出的三个键 → 要放进备份的两个字段。
 * @param {any[]} values  按 VAULT_BACKUP_KEYS 的顺序
 * @returns {null | {why: string} | {vault: object, vaultList: object, keys: number, searchKeys: number, pending: boolean}}
 *   null = 本机没有密文；why = 密文不像样、恢复那边不会收，所以不带；keys / searchKeys = 几个接口 / 图片搜索接口带 key（只是数）；
 *   pending = 上次设密码没做完（明文还在）：密文里可能缺最近新加的 key
 */
export function vaultForBackup([blob, epRaw, imgRaw]) {
  if (blob === undefined) return null;
  const c = cleanVaultBlob(blob);
  if (c.why) return { why: c.why };
  const vaultList = cleanList(epRaw, imgRaw);
  return { vault: blob, vaultList, keys: withKey(vaultList.endpoints), searchKeys: withKey(vaultList.imgsearch), pending: hasPlainKeys(epRaw, imgRaw) };
}

/**
 * 恢复：备份对象里的两个字段 → 干净的 {blob, list}（交给 planVaultRestore），或 {why}（坏的：不恢复 key，别的照常）。没有 vault 字段 = null。
 * vaultList 缺了 / 坏了 = 空列表（解锁后由保险箱补上）。
 */
export function vaultFromBackup(backup) {
  if (!isObj(backup) || backup.vault === undefined) return null;
  const c = cleanVaultBlob(backup.vault);
  if (c.why) return { why: c.why };
  const l = isObj(backup.vaultList) ? backup.vaultList : {};
  return { blob: c.blob, list: cleanList({ version: 2, endpoints: l.endpoints }, { version: 1, list: l.imgsearch }) };
}

/**
 * 收下密文时：主体备份里有、公开列表里却没有的接口（镜像里那个加密文件没跟上时会这样）。它们不会被恢复，界面要逐个说出来。
 * 按「地址 + 名字」一一对应地抵掉（同名同地址的有两条就要抵两次）；id 两边对不上，不看。
 * @param {{endpoints?: object[], imgSearch?: object[]}} backup  parseBackup 清洗过的
 * @param {{endpoints: object[], imgsearch: object[]}} list
 * @returns {{name: string, url: string}[]}  图片搜索接口的 url 只给主机名（模板太长）
 */
export function missingFromVault(backup, list) {
  const left = (mine, sealed, urlOf) => {
    const have = sealed.map((x) => JSON.stringify([urlOf(x), x.name]));
    return (Array.isArray(mine) ? mine : []).filter((x) => { const i = have.indexOf(JSON.stringify([urlOf(x), x.name])); if (i < 0) return true; have.splice(i, 1); return false; });
  };
  const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
  return [...left(backup?.endpoints, list.endpoints, (x) => x.baseUrl).map((x) => ({ name: x.name, url: x.baseUrl })),
    ...left(backup?.imgSearch, list.imgsearch, (x) => x.url).map((x) => ({ name: x.name, url: host(x.url) }))];
}

/** 本机这个键里有没有接口。形状不认识的一律当「有」：宁可不恢复 key，也不盖掉看不懂的数据 */
const emptyEndpoints = (v) => v == null || (isObj(v) && v.version === 2 && Array.isArray(v.endpoints) && v.endpoints.length === 0);
const emptyImgSearch = (v) => v == null || (Array.isArray(v) && v.length === 0) || (isObj(v) && Array.isArray(v.list) && v.list.length === 0);

/**
 * 恢复的写入事务里调（values 是事务里现读的，按 VAULT_BACKUP_KEYS 的顺序）：这台设备收不收备份里的密文。
 * 只有【没有密文、没有任何接口（含图片搜索接口）】才收：密文和公开缓存一起写，零合并。否则一个字都不动。
 * @returns {{accept: true, ops: object[]} | {accept: false, reason: 'vault' | 'endpoints'}}
 */
export function planVaultRestore([curVault, curEp, curImg], { blob, list }) {
  if (curVault !== undefined) return { accept: false, reason: 'vault' };
  if (!emptyEndpoints(curEp) || !emptyImgSearch(curImg)) return { accept: false, reason: 'endpoints' };
  const ops = [{ set: VAULT_KEY, value: blob }, { set: STORE_KEY, value: { version: 2, endpoints: list.endpoints } }];
  if (list.imgsearch.length) ops.push({ set: IMGSEARCH_KEY, value: { version: 1, list: list.imgsearch } });
  else if (curImg !== undefined) ops.push({ del: IMGSEARCH_KEY });
  return { accept: true, ops };
}
