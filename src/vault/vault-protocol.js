// 保险箱（vault）的消息协议：主页面和保险箱两边共用的常量和校验。纯函数，不碰 DOM / 存储，Node 里能测。
// 设计见 docs/vault-plan.md C 节；契约见 types.js「保险箱」。
//
// 第 ② 阶段（2026-12-11）：key 只以密文落盘（keyring.js），保险箱在启动锁屏上用密码解开、之后「封存」。
// 第 ① 阶段那条把明文 key 递进来的过渡消息已经删掉：之后 key 只从两个地方进保险箱——
//   ① 保险箱自己画的输入框（vault-ui.js，主页面读不到按键）；
//   ② 封存前的 setup / importPlain（迁移：把现有的明文 key 交给保险箱加密）。封存前卡的代码一行都还没跑（启动顺序保证，见 ui/vault-boot.js）。
// 除了这两种，任何消息里出现 apiKey / password / key 这类字段一律拒绝（checkRequest）。

/** 握手前（走 window.postMessage）用的三种消息 */
export const VAULT_LOADED = 'vault-loaded';         // 保险箱 → 父页面：模块都加载好了，可以发 hello 了
export const VAULT_BOOT_ERROR = 'vault-boot-error'; // 保险箱 → 父页面：装载器出错（只带一句原因，这时保险箱手里还没有任何 key）
export const VAULT_HELLO = 'vault-hello';           // 父页面 → 保险箱：带一个 MessagePort，之后一切都走这个端口
export const VAULT_READY = 'vault-ready';           // 保险箱 → 父页面（走端口）：握手完成
/** 保险箱 → 主页面（走端口，没有 id）：保险箱自己画的界面现在要多高（主页面据此调占位的高度） */
export const VAULT_UI_SIZE = 'vault-ui-size';
/** 保险箱 → 主页面（走端口，没有 id）：{type, busy: true | false | 'done'}——开始算密钥推导 / 没成 / 成了。主页面据此在算的时候禁用密码页上的「跳过」「忘了密码？」、数连着没成几次（ui/vault-boot.js）。只是一个信号，不带任何东西 */
export const VAULT_UI_BUSY = 'vault-ui-busy';
/** 协议版本：第 ② 阶段消息全换了，所以是 2（主页面的代码和保险箱的源码来自两次加载、版本对不上时当启动失败） */
export const PROTOCOL_VERSION = 2;

/** 主页面 → 保险箱的 RPC 种类（白名单；别的一律拒绝）。各自在什么状态下能调见 vault-ops.js ALLOWED */
export const REQUEST_TYPES = Object.freeze([
  'status',          // → {v, state, unlocked, sealed}
  'theme',           // {vars, scheme} → true：主题的几个颜色 / 字体（纯数据，cleanThemeVars 校验）
  'list',            // → {endpoints, imgsearch}（公开信息）| {locked: true}
  'hideUi',          // → true：收起保险箱正在显示的界面（正在等用户的那个请求以 {result: 'cancelled'} 结束）
  'abort',           // {id} → true
  'lock',            // → true：清掉内存里的 DEK 和表（之后什么都发不了）
  // ── 封存前（启动锁屏上） ──
  'unlock',          // {blob} → 界面：密码框 + 箭头 → {result: 'unlocked', endpoints, imgsearch} | {result: 'cancelled'}（主页面密码页上的「跳过」「忘了密码？」都走 hideUi）| {result: 'skipped'}（旧，界面里已没有这个按钮）
  'setup',           // {plain: {endpoints, imgsearch}}（带明文 key）→ 界面：设两遍密码 → {result: 'created', blob, endpoints, imgsearch} | {result: 'cancelled'}
  'importPlain',     // {endpoints, imgsearch}（带明文 key）→ {blob, endpoints, imgsearch}：把明文并进已解开的表（迁移没做完时补上）
  'changePassword',  // → 界面：新密码两遍 → {result: 'changed', blob} | {result: 'cancelled'}
  'disable',         // → 界面：确认 → {result: 'disabled', endpoints, imgsearch}（带明文 key：写回明文模式）| {result: 'cancelled'}
  'seal',            // → true：封存。之后上面这几种一律拒绝
  // ── 解锁后（封存前后都行） ──
  'verifyBlob',      // {blob} → {same: boolean}：这份密文能用内存里的 DEK 解开、内容和内存里的表一样
  'reloadBlob',      // {blob} → {endpoints, imgsearch}：存储里的密文变了（别的标签页改的 / 写失败要回到存储里那份）
  'post',            // 流式：{body}（就是 llm-direct.js post 的第一个参数）→ 事件 delta / usage，结束 ok(全文) / error
  'fetchModels',     // {id} → {blob, endpoints}
  'imgSearch',       // {providerId, q, timeoutMs?} → {thumb} | {reason, kind}（永远不抛错）
  'editEndpoint',    // {id?} → 界面：名字 / 地址 / key / 粘贴框 → {result: 'saved', id, model, blob, endpoints} | {result: 'cancelled'}
  'addEndpoint',     // {name?, baseUrl} → {id, blob, endpoints}：不带 key 地新建（恢复备份里的接口用）
  'updateEndpoint',  // {id, name?, models?, modelCtx?} → {blob, endpoints}：只改不涉及 key 去处的字段（地址不能在这里改）
  'deleteEndpoint',  // {id} → {blob, endpoints}
  'editImgSearch',   // {id?, draft}（draft 不含 key）→ 界面：key 框 + 测试 → {result: 'saved', id, keyCleared, blob, imgsearch} | {result: 'cancelled'}
  'imgMutate',       // {op: 'delete'|'on'|'move', id, on?, dir?} → {blob, imgsearch}
  'imgImport',       // {items}（备份里的图片搜索接口，不含 key）→ {added, filled, skipped, dropped, blob, imgsearch}
]);

/** 允许带明文 key 的消息（只有这两种，而且保险箱只在封存前、对应状态下才执行它们，见 vault-ops.js） */
export const SECRET_TYPES = Object.freeze(['setup', 'importPlain']);

/** 消息里出现这些字段名（任意深度）就拒绝（SECRET_TYPES 除外）。用来抓"忘了改的老代码把 key 塞进普通消息" */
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
      if (!allowSecrets && SECRET_FIELD.test(k)) return `消息里不许带「${k}」这类字段（key 和密码只能在保险箱自己的输入框里填）`;
      stack.push([v[k], depth + 1]);
    }
  }
  return null;
}

/**
 * 一个值里有没有名字像秘密的字段（任意深度）：有 = 那个字段名，没有 = null。
 * 保险箱回消息前用（出门前最后一道的一部分）：除了 disable 的结果，回给主页面的东西里不该有 apiKey。
 */
export function findSecretField(v, depth = 0) {
  if (depth > 64 || v === null || typeof v !== 'object') return null;
  if (Array.isArray(v)) { for (const x of v) { const f = findSecretField(x, depth + 1); if (f) return f; } return null; }
  for (const k of Object.keys(v)) {
    if (SECRET_FIELD.test(k)) return k;
    const f = findSecretField(v[k], depth + 1);
    if (f) return f;
  }
  return null;
}

const shortStr = (v, max) => typeof v === 'string' && v.length <= max;
const optStr = (v, max) => v === undefined || shortStr(v, max);

/**
 * 保险箱收到一条消息先过这里。原则（docs/vault-plan.md B.5）：任何代码都可能拿到端口往里发消息，
 * 所以安全只能靠「对任何一条消息都只做安全的事」——
 *   - 只认普通对象、白名单里的 type、整数 id；字段类型和长度都核对；
 *   - 任何消息里出现 apiKey / password / key 这类字段一律拒绝（SECRET_TYPES 除外，而它们还要过 vault-ops.js 的状态检查：只在封存前）；
 *   - 地址不收：发请求的地址只用保险箱自己那张表里的 baseUrl / 图片搜索的模板（post 的 body 里就算写了 url 也没人看）。
 * 「现在这个状态能不能调」不在这里查（要看保险箱的状态），见 vault-ops.js。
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
  const why = scanArgs(args, SECRET_TYPES.includes(msg.type));
  if (why) return bad(why);
  const blobArg = () => (isPlain(args.blob) ? null : bad('要带 blob'));
  switch (msg.type) {
    case 'theme':
      if (!isPlain(args.vars)) return bad('theme 要带 vars');
      break;
    case 'unlock': case 'verifyBlob': case 'reloadBlob': {
      const b = blobArg(); if (b) return b;
      break;
    }
    case 'setup':
      if (!isPlain(args.plain) || !Array.isArray(args.plain.endpoints ?? []) || !Array.isArray(args.plain.imgsearch ?? [])) return bad('setup 要带 plain: {endpoints, imgsearch}');
      break;
    case 'importPlain':
      if (!Array.isArray(args.endpoints ?? []) || !Array.isArray(args.imgsearch ?? [])) return bad('importPlain 要带 endpoints / imgsearch 数组');
      break;
    case 'post':
      if (!isPlain(args.body)) return bad('post 要带 body');
      break;
    case 'abort':
      if (!Number.isSafeInteger(args.id) || args.id <= 0) return bad('abort 要带要中止的请求 id');
      break;
    case 'fetchModels': case 'deleteEndpoint':
      if (!shortStr(args.id, 200)) return bad(`${msg.type} 要带接口 id`);
      break;
    case 'editEndpoint':
      if (!optStr(args.id, 200)) return bad('editEndpoint 的 id 不对');
      break;
    case 'addEndpoint':
      if (!shortStr(args.baseUrl, 600) || !optStr(args.name, 200)) return bad('addEndpoint 要带 baseUrl');
      break;
    case 'updateEndpoint':
      if (!shortStr(args.id, 200) || !optStr(args.name, 200)) return bad('updateEndpoint 要带接口 id');
      if ('baseUrl' in args) return bad('接口地址只能在保险箱的表单里改（要同时重新输入 key）');
      if (args.models !== undefined && !Array.isArray(args.models)) return bad('models 必须是数组');
      if (args.modelCtx !== undefined && args.modelCtx !== null && !isPlain(args.modelCtx)) return bad('modelCtx 不对');
      if (args.autoModels !== undefined && typeof args.autoModels !== 'boolean') return bad('autoModels 必须是布尔值');
      break;
    case 'imgSearch':
      if (!shortStr(args.providerId, 200) || !shortStr(args.q, 1000)) return bad('imgSearch 要带 providerId 和 q');
      if (args.timeoutMs !== undefined && !(Number.isFinite(args.timeoutMs) && args.timeoutMs >= 100 && args.timeoutMs <= 120000)) return bad('timeoutMs 不对');
      break;
    case 'editImgSearch':
      if (!optStr(args.id, 200) || !isPlain(args.draft)) return bad('editImgSearch 要带 draft');
      break;
    case 'imgMutate':
      if (!['delete', 'on', 'move'].includes(args.op) || !shortStr(args.id, 200)) return bad('imgMutate 的参数不对');
      break;
    case 'imgImport':
      if (!Array.isArray(args.items) || args.items.length > 200) return bad('imgImport 要带 items');
      break;
    default: break;
  }
  return { ok: true, id, type: msg.type, args };
}

/**
 * 主题变量的校验（保险箱的界面自己写样式，只从主页面收这几个值；坏代码能改它 = 只能改保险箱的长相）。
 * 只收认识的名字；值是短字符串、不含 < > ; { } \ 和 url( / expression / @import（防止往保险箱里塞外链 / 样式注入）。
 * scheme 只认 'light' / 'dark'。
 * @returns {{vars: Record<string, string>, scheme: 'light'|'dark'}}
 */
export const THEME_VAR_NAMES = Object.freeze(['bg', 'panel', 'text', 'dim', 'accent', 'onAccent', 'line', 'bad', 'font', 'radius']);
export function cleanThemeVars(raw, scheme) {
  const vars = {};
  if (isPlain(raw)) {
    for (const k of THEME_VAR_NAMES) {
      const v = raw[k];
      if (typeof v !== 'string') continue;
      const s = v.trim();
      if (!s || s.length > 200 || /[<>;{}\\]|url\s*\(|expression\s*\(|@import/i.test(s)) continue;
      vars[k] = s;
    }
  }
  return { vars, scheme: scheme === 'dark' ? 'dark' : 'light' };
}

/**
 * 握手消息（VAULT_LOADED / VAULT_READY）的版本对不对得上。主页面的代码和保险箱的源码可能来自两次加载
 * （离线缓存换了版本、Via 之类靠 HTTP 缓存的浏览器），协议版本不一样就不能用：当成启动失败。
 * @returns {'ok'|'version'|null}  null = 不是这种消息
 */
export function handshakeCheck(data, type) {
  if (!data || typeof data !== 'object' || data.type !== type) return null;
  return data.v === PROTOCOL_VERSION ? 'ok' : 'version';
}

/** 把一个错误压成能过结构化克隆的样子：{name, message, gatewayRetry?, code?}。message 由调用方先抹 key */
export function errorInfo(e, message) {
  const out = { name: e && e.name === 'AbortError' ? 'AbortError' : 'Error', message: String(message ?? (e && e.message) ?? e) };
  if (e && e.gatewayRetry === true) out.gatewayRetry = true;   // RunPod 网关超时的「可以重发」标记：llm.js post 的重发循环只看它
  if (e && typeof e.vaultCode === 'string') out.code = e.vaultCode.slice(0, 40);   // 'locked' 等：主页面据此认「还没解锁」
  return out;
}

/** 主页面这头：把 errorInfo 还原成和直连时同样的错误对象（AbortError 是 DOMException，其余是带 gatewayRetry / vaultCode 标记的 Error） */
export function errorFromInfo(info) {
  if (info && info.name === 'AbortError') return new DOMException('The operation was aborted.', 'AbortError');
  const e = new Error(String((info && info.message) ?? '保险箱出错了'));
  if (info && info.gatewayRetry === true) e.gatewayRetry = true;
  if (info && typeof info.code === 'string') e.vaultCode = info.code;
  return e;
}

/** 没解锁时给用户看的话（主页面和保险箱两边都用这一句） */
export const VAULT_LOCKED_TEXT = '还没解锁 key：刷新页面，在锁屏上输入密码后才能发请求';
