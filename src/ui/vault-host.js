// 主页面这一头的保险箱：建 iframe、握手、交出一个 RPC 客户端（src/vault/vault-client.js），以及把保险箱的界面「盖」到页面上某个占位的位置。
// 设计见 docs/vault-plan.md C.1 / E / G.3，契约见 types.js「保险箱」。只被 ui/vault-boot.js 在启动锁屏上调（保险箱模式、网页版）；本地版和明文模式永远不会走到这里。
//
// 几条实测过的规矩（2026-12-11，用户在安卓 Chrome、Via、iPhone Safari 上试过）：
//   - iframe 节点在 DOM 里一挪就会重新加载、内存全丢 → 建好后固定挂在 <body> 下，【绝不挪动】；
//     要显示保险箱的界面（锁屏上的密码框、页内弹框里的接口表单）时，用 position: fixed 把它盖到占位的位置上（placeVault），不用了再缩回去（unplaceVault）；
//   - 不可见时不用 display:none（有的浏览器会暂停隐藏的 iframe）：1×1、透明、不接鼠标、不进 Tab 顺序；
//   - sandbox 只给 allow-scripts（没有 allow-same-origin）：保险箱是 opaque origin，碰不到主页面的存储和 DOM，主页面也看不进它。
// iframe 万一被重新加载 / 拆掉（有人挪了它、改了属性），里面的内存（解开的 key）就没了：所有在途请求失败、客户端作废，
// 之后的请求报「保险箱不在了，刷新页面」。第 ② 阶段起保险箱模式下【没有退回直连这条路】（主页面根本没有明文 key）。

import { VAULT_LOADED, VAULT_BOOT_ERROR, VAULT_HELLO, VAULT_READY, PROTOCOL_VERSION, handshakeCheck } from '../vault/vault-protocol.js';
import { SRCDOC_LOADER } from '../vault/loader.js';
import { createVaultClient } from '../vault/vault-client.js';

export const VAULT_READY_TIMEOUT_MS = 8000;

let started = null;

/** 现在页面里的保险箱 iframe（测试 / 排查用；没有就是 null） */
export const vaultFrame = () => document.querySelector('iframe[data-vault]');

/**
 * 建保险箱并等它就绪（每个页面只建一次；再调返回同一个 Promise）。失败（源码取不到、装载出错、超时）就把 iframe 拆掉、Promise 拒绝，
 * 由调用方（ui/vault-boot.js）在锁屏上说清楚、给「刷新」。
 * @param {{loader?: object, timeoutMs?: number}} [o]  loader：「从哪加载」，默认 srcdoc（见 loader.js SRCDOC_LOADER）
 * @returns {Promise<ReturnType<typeof createVaultClient>>}
 */
export function startVault({ loader = SRCDOC_LOADER, timeoutMs = VAULT_READY_TIMEOUT_MS } = {}) {
  if (!started) started = boot(loader, timeoutMs).catch((e) => { started = null; throw e; });
  return started;
}

async function fetchSource(path) {
  // 相对这个文件算地址：网页版挂在子路径下也对；走 sw.js 的离线缓存（这些文件都在打包清单里）
  const res = await fetch(new URL('../' + path, import.meta.url));
  if (!res.ok) throw new Error(`取不到保险箱的源码 ${path}（HTTP ${res.status}）`);
  return res.text();
}

/** 不显示界面时 iframe 的样子：1×1、透明、不接鼠标、垫在最底下 */
const HIDDEN_CSS = 'position:fixed;left:0;top:0;width:1px;height:1px;border:0;padding:0;margin:0;opacity:0;pointer-events:none;z-index:-1;background:transparent';

/**
 * 建 iframe、握手。timeoutMs 是【总时间】：从取源码开始算，到点就当启动失败（拆 iframe、Promise 拒绝）。
 */
function boot(loader, timeoutMs) {
  return new Promise((resolve, reject) => {
    let client = null, settled = false, iframe = null, observer = null;
    const timer = setTimeout(() => fail(new Error(`保险箱 ${timeoutMs / 1000} 秒内没有就绪`)), timeoutMs);
    function fail(e) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      window.removeEventListener('message', onWindowMessage);
      if (iframe) iframe.remove();
      reject(e);
    }
    // 只听这个 iframe 发来的消息（contentWindow 在 iframe 重新加载后仍是同一个对象）：
    //   握手前：VAULT_BOOT_ERROR = 装载出错；第一次 VAULT_LOADED = 可以发 hello 了（版本对不上 = 启动失败）；
    //   握手后：再来一次 VAULT_LOADED = 保险箱被重新加载了（有人挪了节点、改了 srcdoc / sandbox），里面的内存和端口都没了。
    // 不用 iframe 的 load 事件判断「重新加载」：模块是异步装载的，第一次 load 和 VAULT_LOADED 谁先到说不准
    let helloSent = false;
    function onWindowMessage(ev) {
      if (!iframe || ev.source !== iframe.contentWindow || !ev.data || typeof ev.data !== 'object') return;
      if (ev.data.type === VAULT_BOOT_ERROR) { fail(new Error('保险箱装载出错：' + String(ev.data.message ?? '').slice(0, 300))); return; }
      const loaded = handshakeCheck(ev.data, VAULT_LOADED);
      if (!loaded) return;
      if (helloSent) {
        if (client) client.fail('保险箱被重新加载了，解开的 key 也跟着没了：请刷新页面，在锁屏上重新解锁');
        else fail(new Error('保险箱在就绪前被重新加载了'));
        return;
      }
      // 主页面的代码和保险箱的源码可能来自两次加载（离线缓存换了版本、靠 HTTP 缓存的浏览器）：协议版本不一样就不用它
      if (loaded === 'version') { fail(new Error(`保险箱的版本（${String(ev.data.v)}）和页面（${PROTOCOL_VERSION}）对不上，请刷新页面`)); return; }
      helloSent = true;
      const ch = new MessageChannel();
      ch.port1.onmessage = (e2) => {
        const ready = handshakeCheck(e2.data, VAULT_READY);
        if (!ready || settled) return;
        if (ready === 'version') { fail(new Error(`保险箱的版本（${String(e2.data.v)}）和页面（${PROTOCOL_VERSION}）对不上，请刷新页面`)); return; }
        settled = true; clearTimeout(timer);
        client = createVaultClient(ch.port1);   // 从这里起端口的消息归客户端处理
        client.onUiSize((h) => { uiHeight = h; paintSlotHeight(); });
        // iframe 被拆掉（不是重新加载）：一发现就让在途请求以普通错误结束，之后的调用也直接失败（alive() 为假）。
        // 盯 body 的子节点变化（iframe 固定挂在 body 下）：回调里只查一下 isConnected，开销很小
        observer = new MutationObserver(() => {
          if (iframe.isConnected) return;
          observer.disconnect();
          client.fail('保险箱的 iframe 被拆掉了，解开的 key 也跟着没了：请刷新页面，在锁屏上重新解锁');
        });
        observer.observe(document.body, { childList: true });
        const alive = client.alive;
        client.alive = () => { if (!iframe.isConnected) client.fail('保险箱的 iframe 被拆掉了'); return alive(); };
        frameEl = iframe;
        resolve(client);
      };
      ch.port1.start();
      // 对 opaque origin 只能写 '*'；这一刻 iframe 刚加载完、还是我们的文档，页面上也还没有任何卡的代码在跑（闸门关着，见 src/vault-state.js）
      iframe.contentWindow.postMessage({ type: VAULT_HELLO, v: PROTOCOL_VERSION, pageUrl: location.href }, '*', [ch.port2]);
    }

    loader.prepare({ fetchSource, pageProtocol: location.protocol }).then((prepared) => {
      if (settled) return;   // 取源码时已经超时了
      iframe = document.createElement('iframe');
      iframe.dataset.vault = loader.kind;
      iframe.title = '保险箱';
      iframe.tabIndex = -1;
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.setAttribute('allow', '');   // 不给任何权限策略特性（摄像头、剪贴板……）
      iframe.style.cssText = HIDDEN_CSS;
      iframe.setAttribute('aria-hidden', 'true');
      loader.apply(iframe, prepared);
      window.addEventListener('message', onWindowMessage);
      document.body.appendChild(iframe);   // 固定挂在 body 下，之后绝不挪动
    }, fail);
  });
}

// ───────────────────────────── 把保险箱的界面盖到占位上（设计 G.3） ─────────────────────────────
// 保险箱的 iframe 不能挪（一挪就重新加载），所以「显示在锁屏里 / 弹框里」是这样做的：调用方在页面上放一个空的占位元素，
// placeVault(占位) 之后每一帧量一下占位在屏幕上的位置，把 iframe 用 position: fixed 摆到同样的位置、同样的大小（跟着窗口缩放、键盘弹出、动画走）；
// 占位的高度跟着保险箱报上来的界面高度（VAULT_UI_SIZE）。占位看不见（被收起、尺寸为 0）时 iframe 也藏起来。
// 只在显示界面的那几秒里每帧量一次（读一次 getBoundingClientRect，样式没变就不写），不显示时什么都不跑。

let frameEl = null;       // 握手成功后的那个 iframe
let slotEl = null;        // 现在盖着的占位
let uiHeight = 0;         // 保险箱报上来的界面高度
let raf = 0;
let lastCss = '';

function paintSlotHeight() {
  if (slotEl) slotEl.style.height = uiHeight > 0 ? `${uiHeight}px` : '';
}

function follow() {
  raf = 0;
  if (!slotEl || !frameEl) return;
  const r = slotEl.isConnected ? slotEl.getBoundingClientRect() : null;
  const css = r && r.width > 0 && r.height > 0
    ? `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:0;padding:0;margin:0;opacity:1;pointer-events:auto;z-index:40;background:transparent`
    : HIDDEN_CSS;
  if (css !== lastCss) { frameEl.style.cssText = css; lastCss = css; }
  frameEl.toggleAttribute('aria-hidden', css === HIDDEN_CSS);
  raf = requestAnimationFrame(follow);
}

/** 把保险箱的界面盖到 slot 上（之前盖着别处就挪过来）。slot 的高度由保险箱的界面决定 */
export function placeVault(slot) {
  slotEl = slot;
  paintSlotHeight();
  if (!raf) raf = requestAnimationFrame(follow);
  follow();
}

/** 不显示了：iframe 缩回 1×1 透明 */
export function unplaceVault(slot) {
  if (slot && slot !== slotEl) return;   // 别人已经盖到别处了
  slotEl = null;
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
  if (frameEl) { frameEl.style.cssText = HIDDEN_CSS; frameEl.setAttribute('aria-hidden', 'true'); }
  lastCss = HIDDEN_CSS;
}

/**
 * 主题协调：保险箱的样式进不了主页面的样式表，所以把当前主题的几个颜色 / 字体按「计算后的值」作为纯数据递过去（保险箱那头再校验一遍）。
 * 从 where（锁屏占位 / 弹框占位）上读：手机里的主题变量有自己的覆盖，读占位才和周围一样。onAccent 用一个临时的主按钮量出来。
 * @param {ReturnType<typeof createVaultClient>} client
 * @param {HTMLElement} [where]
 */
export function sendVaultTheme(client, where = document.documentElement) {
  try {
    const cs = getComputedStyle(where);
    const v = (n) => cs.getPropertyValue(n).trim();
    const probe = document.createElement('button');
    probe.className = 'btn primary';
    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
    where.appendChild(probe);
    const pc = getComputedStyle(probe);
    // 主按钮的底色也从那个临时主按钮上量（有的主题——mi vida——主按钮不是 --accent 的颜色，只拿 --accent 配它的字色会看不清）
    const pbg = pc.backgroundColor;
    const btnBg = pbg && !/^(transparent|rgba\([^)]*,\s*0\))$/.test(pbg.replace(/\s+/g, ' ')) && !/rgba\(0, 0, 0, 0\)/.test(pbg) ? pbg : '';
    const vars = {
      bg: v('--bg'), panel: v('--panel') || v('--bg'), text: v('--text'), dim: v('--dim'), accent: btnBg || v('--accent'),
      onAccent: pc.color, line: v('--line'), bad: v('--bad'), font: v('--font-ui') || cs.fontFamily, radius: v('--radius-card') ? `calc(${v('--radius-card')} * 1.4)` : '',
    };
    probe.remove();
    const scheme = getComputedStyle(document.documentElement).colorScheme.includes('dark') ? 'dark' : 'light';   // 和 iframe 元素继承到的一致，不然浏览器会给它画不透明的底
    client.call('theme', { vars, scheme }).catch(() => {});
  } catch { /* 主题只影响长相 */ }
}
