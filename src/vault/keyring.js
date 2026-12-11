// 保险箱的密文格式和密钥层次（第 ② 阶段，2026-12-11）。纯函数：只用 WebCrypto，不碰 DOM / 存储 / 网络，Node 里能测（test/vault-keyring.test.mjs）。
// 设计见 docs/vault-plan.md D 节；存储键和契约见 types.js「保险箱」。
//
// 两层钥匙（为什么分两层）：
//   - 数据密钥 DEK：32 字节随机数，只用来加密正文（"接口地址 ↔ key"表）。它只活在保险箱 iframe 的内存里，从不落盘、从不交给主页面。
//   - 包装：用密码推导出来的钥匙把 DEK 再加密一份（wraps 数组里 kind: 'password' 的那一项）。
//     改密码 = 只重写这一项包装，正文不用重加密；改接口 = 只重加密正文，不用跑 300 万次的密钥推导（快）。
//     第 ④ 阶段的指纹（通行密钥 PRF）就是往 wraps 里再加一项 kind: 'prf'：读的时候不认识的 kind 跳过不报错，所以现在的页面读得了以后的密文。
//
// 一份密文（存储键 'vault' 的值）：
//   { format: 'smalltalk-vault', version: 1, vaultId, updatedAt,
//     wraps: [{ kind: 'password', kdf: {name: 'PBKDF2', hash: 'SHA-256', iterations, salt}, iv, data }],
//     body: { iv, data } }
// 附加认证数据（AAD，按固定顺序拼的 JSON 数组，不受对象键顺序影响）：
//   - 包装：['smalltalk-vault', 1, vaultId, 'password', 'PBKDF2', 'SHA-256', iterations, salt] —— 改了头里的迭代次数 / 盐 / vaultId，解包装就失败；
//   - 正文：['smalltalk-vault', 1, vaultId, 'body', updatedAt]。
//   vaultId 进所有 AAD：两个保险箱之间的包装和正文不能互相拼。
// AES-GCM 的认证失败分不清"密码错"和"被改过"，所以解包装失败一律说"密码不对"（被改过的密文本来就用不了）。

import { bytesToBase64, base64ToBytes, derivePasswordKey } from '../backup-crypto.js';

export const VAULT_FORMAT = 'smalltalk-vault';
export const VAULT_VERSION = 1;
/** 新写的密码包装用的迭代次数（用户真机上 60 万次只要 0.1 秒，所以提高到 5 倍） */
export const VAULT_KDF_ITERATIONS = 3000000;
/** 读密文时接受的迭代次数范围：下限 = 我们自己从不写比这更弱的；上限 = 防止被塞一个天文数字把页面卡死（1000 万次在慢手机上也就十几秒） */
export const VAULT_MIN_ITERATIONS = 100000;
export const VAULT_MAX_ITERATIONS = 10000000;
/** 密码至少多少个字符（用户定的：不限字符种类，长度 ≥ 8 就允许；强度只做提示） */
export const MIN_PASSWORD_LENGTH = 8;

const DEK_BYTES = 32, SALT_BYTES = 16, IV_BYTES = 12, ID_BYTES = 16;
const enc = new TextEncoder();

/** 保险箱密文的错误。code：'format'（形状不对）| 'wrong-password' | 'corrupt'（正文解不开）| 'password'（新密码不合格） */
export class VaultError extends Error {
  constructor(code, message) { super(message); this.name = 'VaultError'; this.code = code; }
}
export const WRONG_PASSWORD = '密码不对';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const rnd = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
function b64Len(s, n) { try { return base64ToBytes(s).length === n; } catch { return false; } }
function b64Ok(s) { try { base64ToBytes(s); return typeof s === 'string' && s.length > 0; } catch { return false; } }

/** 密码合不合格：null = 可以；否则是给人看的原因（只管长度，字符种类不限） */
export function passwordProblem(pw) {
  if (typeof pw !== 'string' || [...pw].length < MIN_PASSWORD_LENGTH) return `密码至少 ${MIN_PASSWORD_LENGTH} 个字符`;
  if ([...pw].length > 200) return '密码太长了（最多 200 个字符）';
  return null;
}

/**
 * 强度提示（只是提示，≥ 8 位都允许）：'short' 太短 | 'weak' 容易被试出来（纯数字、或不到 12 位又只有一类字符）| 'ok'。
 * 为什么纯数字要提示：密文在浏览器存储里（以后也在备份文件里），拿到的人可以离线一个个试，没有手机那样的硬件限速。
 */
export function passwordStrength(pw) {
  const s = typeof pw === 'string' ? pw : '';
  const n = [...s].length;
  if (n < MIN_PASSWORD_LENGTH) return 'short';
  if (/^\d+$/.test(s)) return 'weak';
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter((r) => r.test(s)).length;
  if (n < 12 && kinds < 2) return 'weak';
  return 'ok';
}

/**
 * 只看形状（不解密）：认识的格式、字段齐、长度对、迭代次数在范围内、至少有一项能用的密码包装。
 * 不认识的包装种类（以后的 'prf'）跳过不报错。返回 null = 没问题，否则是原因。
 */
export function blobProblem(blob) {
  if (!isObj(blob) || blob.format !== VAULT_FORMAT) return '不是保险箱的密文';
  if (blob.version !== VAULT_VERSION) return `保险箱密文的版本（${String(blob.version).slice(0, 10)}）不认识`;
  if (!b64Len(blob.vaultId, ID_BYTES)) return '保险箱密文的 vaultId 不对';
  if (typeof blob.updatedAt !== 'string' || blob.updatedAt.length > 40) return '保险箱密文的 updatedAt 不对';
  if (!Array.isArray(blob.wraps) || blob.wraps.length === 0 || blob.wraps.length > 16) return '保险箱密文的包装列表不对';
  if (!blob.wraps.some((w) => isObj(w) && w.kind === 'password')) return '保险箱密文里没有密码那一份包装';
  for (const w of blob.wraps) {
    if (!isObj(w) || typeof w.kind !== 'string') return '保险箱密文的包装不对';
    if (w.kind !== 'password') continue;   // 以后的指纹包装：这一版不认识，跳过
    const k = w.kdf;
    if (!isObj(k) || k.name !== 'PBKDF2' || k.hash !== 'SHA-256') return '保险箱密文的密钥推导算法不认识';
    if (!Number.isInteger(k.iterations) || k.iterations < VAULT_MIN_ITERATIONS || k.iterations > VAULT_MAX_ITERATIONS) {
      return `保险箱密文里的迭代次数（${String(k.iterations).slice(0, 20)}）不在认识的范围内，为了不把页面卡死，没有尝试解开`;
    }
    if (!b64Len(k.salt, SALT_BYTES) || !b64Len(w.iv, IV_BYTES) || !b64Ok(w.data)) return '保险箱密文的包装数据不对';
  }
  if (!isObj(blob.body) || !b64Len(blob.body.iv, IV_BYTES) || !b64Ok(blob.body.data)) return '保险箱密文的正文不对';
  return null;
}

const wrapAad = (vaultId, w) => enc.encode(JSON.stringify([VAULT_FORMAT, VAULT_VERSION, vaultId, w.kind, w.kdf.name, w.kdf.hash, w.kdf.iterations, w.kdf.salt]));
const bodyAad = (vaultId, updatedAt) => enc.encode(JSON.stringify([VAULT_FORMAT, VAULT_VERSION, vaultId, 'body', updatedAt]));
const dekKey = (dek) => globalThis.crypto.subtle.importKey('raw', dek, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

/** 用密码包一份 DEK → 一项 kind: 'password' 的包装 */
async function passwordWrap(vaultId, dek, password, iterations) {
  const salt = rnd(SALT_BYTES), iv = rnd(IV_BYTES);
  const w = { kind: 'password', kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: bytesToBase64(salt) }, iv: bytesToBase64(iv) };
  const k = await derivePasswordKey(password, salt, iterations, ['encrypt']);
  const ct = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: wrapAad(vaultId, w), tagLength: 128 }, k, dek);
  return { ...w, data: bytesToBase64(new Uint8Array(ct)) };
}

/** 用 DEK 加密正文（新随机 IV）→ {iv, data} */
async function sealBodyWith(vaultId, updatedAt, dek, body) {
  const iv = rnd(IV_BYTES);
  const ct = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bodyAad(vaultId, updatedAt), tagLength: 128 },
    await dekKey(dek), enc.encode(JSON.stringify(body)));
  return { iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(ct)) };
}

/**
 * 新开一个保险箱：随机 DEK + vaultId，用密码包一份，正文加密。
 * @param {string} password
 * @param {object} body      正文（{v: 1, endpoints, imgsearch}，调用方负责内容）
 * @param {{iterations?: number, now?: Date}} [o]   iterations 只给测试改小（不能低于 VAULT_MIN_ITERATIONS）
 * @returns {Promise<{blob: object, dek: Uint8Array}>}
 */
export async function createVault(password, body, { iterations = VAULT_KDF_ITERATIONS, now = new Date() } = {}) {
  const why = passwordProblem(password);
  if (why) throw new VaultError('password', why);
  if (!Number.isInteger(iterations) || iterations < VAULT_MIN_ITERATIONS || iterations > VAULT_MAX_ITERATIONS) throw new VaultError('format', '迭代次数不在允许范围内');
  const dek = rnd(DEK_BYTES);
  const vaultId = bytesToBase64(rnd(ID_BYTES));
  const updatedAt = now.toISOString();
  const wrap = await passwordWrap(vaultId, dek, password, iterations);
  const blob = { format: VAULT_FORMAT, version: VAULT_VERSION, vaultId, updatedAt, wraps: [wrap], body: await sealBodyWith(vaultId, updatedAt, dek, body) };
  return { blob, dek };
}

/**
 * 用密码解开：先解包装拿到 DEK，再解正文。
 * @returns {Promise<{dek: Uint8Array, body: object}>}
 *   形状不对 → VaultError('format')；密码错（或包装被改过）→ VaultError('wrong-password')；包装对但正文解不开 → VaultError('corrupt')
 */
export async function unlockWithPassword(blob, password) {
  const why = blobProblem(blob);
  if (why) throw new VaultError('format', why);
  if (typeof password !== 'string' || !password) throw new VaultError('wrong-password', WRONG_PASSWORD);
  let dek = null;
  for (const w of blob.wraps) {
    if (w.kind !== 'password') continue;
    try {
      const k = await derivePasswordKey(password, base64ToBytes(w.kdf.salt), w.kdf.iterations, ['decrypt']);
      const pt = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(w.iv), additionalData: wrapAad(blob.vaultId, w), tagLength: 128 }, k, base64ToBytes(w.data)));
      if (pt.length === DEK_BYTES) { dek = pt; break; }
    } catch { /* 这一项解不开：试下一项（一般只有一项） */ }
  }
  if (!dek) throw new VaultError('wrong-password', WRONG_PASSWORD);
  return { dek, body: await openBody(blob, dek) };
}

/** 用内存里的 DEK 解正文。解不开（不是这个 DEK 加密的 / 被改过）→ VaultError('corrupt') */
export async function openBody(blob, dek) {
  const why = blobProblem(blob);
  if (why) throw new VaultError('format', why);
  let pt;
  try {
    pt = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(blob.body.iv), additionalData: bodyAad(blob.vaultId, blob.updatedAt), tagLength: 128 },
      await dekKey(dek), base64ToBytes(blob.body.data));
  } catch { throw new VaultError('corrupt', '保险箱的正文解不开（不是这个保险箱的密文，或已经损坏）'); }
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pt)); } catch { throw new VaultError('corrupt', '保险箱的正文不是合法的数据'); }
  if (!isObj(body)) throw new VaultError('corrupt', '保险箱的正文不是合法的数据');
  return body;
}

/** 正文换了（改接口）：包装原样留着（密码不变），正文用同一个 DEK 重新加密，updatedAt 换新 */
export async function resealBody(blob, dek, body, { now = new Date() } = {}) {
  const why = blobProblem(blob);
  if (why) throw new VaultError('format', why);
  const updatedAt = now.toISOString();
  return { ...blob, wraps: blob.wraps.map((w) => structuredClone(w)), updatedAt, body: await sealBodyWith(blob.vaultId, updatedAt, dek, body) };
}

/**
 * 改密码：DEK 不变，把 kind: 'password' 的那一项换成新密码包的（别的包装——以后的指纹——原样留着）；正文不动。
 * @returns {Promise<object>} 新密文
 */
export async function rewrapPassword(blob, dek, newPassword, { iterations = VAULT_KDF_ITERATIONS } = {}) {
  const why = blobProblem(blob) ?? passwordProblem(newPassword);
  if (why) throw new VaultError(passwordProblem(newPassword) ? 'password' : 'format', why);
  const wrap = await passwordWrap(blob.vaultId, dek, newPassword, iterations);
  return { ...blob, wraps: [wrap, ...blob.wraps.filter((w) => w.kind !== 'password').map((w) => structuredClone(w))], body: { ...blob.body } };
}

/** 两份密文是不是同一份（按 JSON 比；存储读回来的和写进去的比） */
export const sameBlob = (a, b) => isObj(a) && isObj(b) && JSON.stringify(a) === JSON.stringify(b);
