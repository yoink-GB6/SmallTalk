// Feedback（意见箱）在本机存的三个小东西（都在 localStorage；不进 IndexedDB、不进备份、不进任何导出；登记在 src/data-inventory.js LOCAL_STORAGE_PREFS）：
//   smalltalk.feedbackToken  匿名暗号（randomToken，32 位十六进制）。第一次打开 Feedback 时生成；它就是「你是谁」——清了浏览器数据 = 换了个人，以前的对话就看不到了。
//   smalltalk.feedbackAdmin  管理口令（连点标题 5 次、输对后才存；「退出管理」或服务端说口令不对时删掉）。只在这台设备上，源码里没有它。
//   smalltalk.feedbackSeen   「看到哪了」：上次在 Feedback 里看到的最新一条（管理员发来的 / 管理员视图里访客发来的）的时间（毫秒），用来亮桌面图标上的红点。
// 读写都包 try/catch：用不了 localStorage（无痕窗口等）时不记就是了（暗号记不下 = 每次打开都是新身份，只能这样）。
import { randomToken } from '../../../bytes.js';
import { validToken, PASS_MIN } from '../../../feedback.js';

const TOKEN_KEY = 'smalltalk.feedbackToken';
const ADMIN_KEY = 'smalltalk.feedbackAdmin';
const SEEN_KEY = 'smalltalk.feedbackSeen';

const get = k => { try { return localStorage.getItem(k); } catch { return null; } };
const set = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* 记不下就算了 */ } };

/** 已有的暗号；没有 / 坏了 → ''（不生成：页面启动时靠它判断「用过没有」，没用过的人不发任何请求） */
export function loadToken() { const t = get(TOKEN_KEY); return validToken(t) ? t : ''; }
/** 有就用，没有就生成一个存下（第一次打开应用时） */
export function ensureToken() {
    const t = loadToken();
    if (t) return t;
    const fresh = randomToken();
    set(TOKEN_KEY, fresh);
    return fresh;
}

/** 存着的管理口令；没有 / 太短（坏了）→ '' */
export function loadAdmin() { const p = get(ADMIN_KEY); return typeof p === 'string' && Array.from(p).length >= PASS_MIN ? p : ''; }
export const saveAdmin = pass => set(ADMIN_KEY, pass);
export const clearAdmin = () => set(ADMIN_KEY, null);

export function loadSeen() { const n = Number(get(SEEN_KEY)); return Number.isFinite(n) && n > 0 ? n : 0; }
/** 只往前推（不会因为拿到一份旧数据把「看到哪了」往回拨） */
export function saveSeen(ms) { if (Number.isFinite(ms) && ms > loadSeen()) set(SEEN_KEY, String(Math.floor(ms))); }
