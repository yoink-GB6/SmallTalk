// 保险箱（vault）的消息协议：主页面和保险箱两边共用的常量和校验。纯函数，不碰 DOM / 存储，Node 里能测。
// 设计见 docs/vault-plan.md C 节；契约见 types.js「保险箱」。
//
// 第 ① 阶段（2026-12-11）：保险箱只负责「带着 key 发请求」，key 还是明文存在主页面的存储里，由主页面在每次请求前递进去
// （STAGE1_PLAIN_KEYS 那一条消息）——这一阶段没有任何安全收益，只是先把「代发」这条路做出来、测稳。
// 但校验从一开始就按最终形态写：保险箱对任何来信都只做安全的事（见 checkRequest 的注释）。

/** 握手前（走 window.postMessage）用的三种消息 */
export const VAULT_LOADED = 'vault-loaded';         // 保险箱 → 父页面：模块都加载好了，可以发 hello 了
export const VAULT_BOOT_ERROR = 'vault-boot-error'; // 保险箱 → 父页面：装载器出错（只带一句原因，这时保险箱手里还没有任何 key）
export const VAULT_HELLO = 'vault-hello';           // 父页面 → 保险箱：带一个 MessagePort，之后一切都走这个端口
export const VAULT_READY = 'vault-ready';           // 保险箱 → 父页面（走端口）：握手完成
export const PROTOCOL_VERSION = 1;

/**
 * 【过渡用，第 ② 阶段删除】主页面把明文 key 递给保险箱的唯一一条消息。
 * 名字故意起得扎眼、集中在这一处：第 ② 阶段（密文落盘 + 锁屏解锁）时把这个常量、vault-ops.js 里处理它的那个 case、
 * llm-vault.js 里发它的两处一起删掉，任何消息里出现 apiKey 就一律拒绝（checkRequest 里的那条例外随之消失）。
 */
export const STAGE1_PLAIN_KEYS = 'stage1-plain-keys-REMOVE-IN-STAGE2';

/** 主页面 → 保险箱的 RPC 种类（白名单；别的一律拒绝） */
export const REQUEST_TYPES = Object.freeze([
  'status',             // → {v, stage, endpoints: 个数, imgProviders: 个数}
  STAGE1_PLAIN_KEYS,    // 【过渡】{endpoints?: Endpoint[], imgProviders?: ImgSearchProvider[]} → true
  'post',               // 流式：{body}（就是 llm-direct.js post 的第一个参数）→ 事件 delta / usage，结束 ok(全文) / error
  'abort',              // {id: 要中止的那次请求的 id} → true
  'fetchModels',        // {id: 接口 id} → {models, modelsFetchedAt, modelCtx}
  'imgSearch',          // {providerId, q, timeoutMs?} → {thumb} | {reason, kind}（照 imgsearch-fetch.js fetchProvider，永远不抛错）
]);

/** 消息里出现这些字段名（任意深度）就拒绝——第 ① 阶段只有 STAGE1_PLAIN_KEYS 例外。用来抓"忘了改的老代码把 key 塞进普通消息" */
export const SECRET_FIELD = /^(api_?key|password|passphrase|secret|key|dek|prf)$/i;

/** 一条消息里所有字符串加起来的上限（够 9 张缩过的图）。超了直接拒绝，免得被塞一个天文数字卡死 */
export const MAX_MESSAGE_CHARS = 32 * 1024 * 1024;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/**
 * 走一遍 args：数字符串总长、找名字像秘密的字段。深度超过 64 当坏数据（正常消息只有四五层）。
 * @returns {string|null} 问题（给我们自己看的中文）或 null
 */
function scanArgs(args, allowSecrets) {
  let chars = 0;
  const stack = [[args, 0]];
  while (stack.length) {
    const [v, depth] = stack.pop();
    if (depth > 64) return '消息嵌套太深';
    if (typeof v === 'string') { chars += v.length; if (chars > MAX_MESSAGE_CHARS) return '消息太大'; continue; }
    if (v === null || typeof v !== 'object') continue;
    if (Array.isArray(v)) { for (const x of v) stack.push([x, depth + 1]); continue; }
    if (!isPlain(v)) return '消息里有不认识的对象';
    for (const k of Object.keys(v)) {
      if (!allowSecrets && SECRET_FIELD.test(k)) return `消息里不许带「${k}」这类字段（key 只能经过过渡用的那一条消息进来）`;
      stack.push([v[k], depth + 1]);
    }
  }
  return null;
}

const shortStr = (v, max) => typeof v === 'string' && v.length <= max;

/**
 * 保险箱收到一条消息先过这里。原则（docs/vault-plan.md B.5）：任何代码都可能拿到端口往里发消息，
 * 所以安全只能靠「对任何一条消息都只做安全的事」——
 *   - 只认普通对象、白名单里的 type、整数 id；字段类型和长度都核对；
 *   - 任何消息里出现 apiKey / password / key 这类字段一律拒绝（第 ① 阶段只有 STAGE1_PLAIN_KEYS 例外）；
 *   - 地址不收：发请求的地址只用保险箱自己那张表里的 baseUrl / 图片搜索的模板（post 的 body 里就算写了 url 也没人看）。
 * @returns {{ok: true, id: number, type: string, args: object} | {ok: false, id: number|null, error: string}}
 */
export function checkRequest(msg) {
  if (!isPlain(msg)) return { ok: false, id: null, error: '消息不是普通对象' };
  const id = Number.isSafeInteger(msg.id) && msg.id > 0 ? msg.id : null;
  if (id === null) return { ok: false, id: null, error: '消息没有合法的 id' };
  const bad = (error) => ({ ok: false, id, error });
  if (typeof msg.type !== 'string' || !REQUEST_TYPES.includes(msg.type)) return bad('不认识的消息种类');
  const args = msg.args === undefined ? {} : msg.args;
  if (!isPlain(args)) return bad('args 必须是普通对象');
  const why = scanArgs(args, msg.type === STAGE1_PLAIN_KEYS);
  if (why) return bad(why);
  switch (msg.type) {
    case STAGE1_PLAIN_KEYS:
      if (args.endpoints !== undefined && !Array.isArray(args.endpoints)) return bad('endpoints 必须是数组');
      if (args.imgProviders !== undefined && (!Array.isArray(args.imgProviders) || args.imgProviders.length > 50)) return bad('imgProviders 必须是不超过 50 项的数组');
      break;
    case 'post':
      if (!isPlain(args.body)) return bad('post 要带 body');
      break;
    case 'abort':
      if (!Number.isSafeInteger(args.id) || args.id <= 0) return bad('abort 要带要中止的请求 id');
      break;
    case 'fetchModels':
      if (!shortStr(args.id, 200)) return bad('fetchModels 要带接口 id');
      break;
    case 'imgSearch':
      if (!shortStr(args.providerId, 200) || !shortStr(args.q, 1000)) return bad('imgSearch 要带 providerId 和 q');
      if (args.timeoutMs !== undefined && !(Number.isFinite(args.timeoutMs) && args.timeoutMs >= 100 && args.timeoutMs <= 120000)) return bad('timeoutMs 不对');
      break;
    default: break;
  }
  return { ok: true, id, type: msg.type, args };
}

/**
 * 握手消息（VAULT_LOADED / VAULT_READY）的版本对不对得上。主页面的代码和保险箱的源码可能来自两次加载
 * （离线缓存换了版本、Via 之类靠 HTTP 缓存的浏览器），协议版本不一样就不能用：当成启动失败（退回直连 + 日志）。
 * @returns {'ok'|'version'|null}  null = 不是这种消息
 */
export function handshakeCheck(data, type) {
  if (!data || typeof data !== 'object' || data.type !== type) return null;
  return data.v === PROTOCOL_VERSION ? 'ok' : 'version';
}

/** 把一个错误压成能过结构化克隆的样子：{name, message, gatewayRetry?}。message 由调用方先抹 key */
export function errorInfo(e, message) {
  const out = { name: e && e.name === 'AbortError' ? 'AbortError' : 'Error', message: String(message ?? (e && e.message) ?? e) };
  if (e && e.gatewayRetry === true) out.gatewayRetry = true;   // RunPod 网关超时的「可以重发」标记：llm.js post 的重发循环只看它
  return out;
}

/** 主页面这头：把 errorInfo 还原成和直连时同样的错误对象（AbortError 是 DOMException，其余是带 gatewayRetry 标记的 Error） */
export function errorFromInfo(info) {
  if (info && info.name === 'AbortError') return new DOMException('The operation was aborted.', 'AbortError');
  const e = new Error(String((info && info.message) ?? '保险箱出错了'));
  if (info && info.gatewayRetry === true) e.gatewayRetry = true;
  return e;
}
