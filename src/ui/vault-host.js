// 主页面这一头的保险箱：建 iframe、握手、交出一个 RPC 客户端（src/vault/vault-client.js）。设计见 docs/vault-plan.md C.1 / E / G.3，契约见 types.js「保险箱」。
// 只被 src/llm.js 动态加载（网页版、localStorage smalltalk.vault = '1' 时）；本地版永远不会走到这里。
//
// 几条实测过的规矩（2026-12-11，用户在安卓 Chrome、Via、iPhone Safari 上试过）：
//   - iframe 节点在 DOM 里一挪就会重新加载、内存全丢 → 建好后固定挂在 <body> 下，【绝不挪动】；
//   - 不可见，但不用 display:none（有的浏览器会暂停隐藏的 iframe）：1×1、透明、不接鼠标、不进 Tab 顺序；
//   - sandbox 只给 allow-scripts（没有 allow-same-origin）：保险箱是 opaque origin，碰不到主页面的存储和 DOM，主页面也看不进它。
// iframe 万一被重新加载（有人挪了它 / 改了属性），里面的内存和端口就都没了：这时所有在途请求失败、客户端作废，
// llm-vault.js 之后改由页面直接发（这一阶段 key 本来就在主页面，退回无损）。

import { VAULT_LOADED, VAULT_BOOT_ERROR, VAULT_HELLO, VAULT_READY, PROTOCOL_VERSION, handshakeCheck } from '../vault/vault-protocol.js';
import { SRCDOC_LOADER } from '../vault/loader.js';
import { createVaultClient } from '../vault/vault-client.js';

export const VAULT_READY_TIMEOUT_MS = 8000;

let started = null;

/** 现在页面里的保险箱 iframe（测试 / 排查用；没有就是 null） */
export const vaultFrame = () => document.querySelector('iframe[data-vault]');

/**
 * 建保险箱并等它就绪（每个页面只建一次；再调返回同一个 Promise）。失败（源码取不到、装载出错、超时）就把 iframe 拆掉、Promise 拒绝，
 * 由调用方（llm-vault.js）记一行日志、退回页面直连。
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

/**
 * 建 iframe、握手。timeoutMs 是【总时间】：从取源码开始算（2026-12-11 复核：原来取 9 个源码文件不计时，网络卡住时请求会一直挂着），
 * 到点就当启动失败（拆 iframe、Promise 拒绝 → llm-vault.js 记日志、退回直连）。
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
        if (client) client.fail('保险箱被重新加载了，这次请求没发完；请再试一次');
        else fail(new Error('保险箱在就绪前被重新加载了'));
        return;
      }
      // 主页面的代码和保险箱的源码可能来自两次加载（离线缓存换了版本、靠 HTTP 缓存的浏览器）：协议版本不一样就不用它
      if (loaded === 'version') { fail(new Error(`保险箱的版本（${String(ev.data.v)}）和页面（${PROTOCOL_VERSION}）对不上`)); return; }
      helloSent = true;
      const ch = new MessageChannel();
      ch.port1.onmessage = (e2) => {
        const ready = handshakeCheck(e2.data, VAULT_READY);
        if (!ready || settled) return;
        if (ready === 'version') { fail(new Error(`保险箱的版本（${String(e2.data.v)}）和页面（${PROTOCOL_VERSION}）对不上`)); return; }
        settled = true; clearTimeout(timer);
        client = createVaultClient(ch.port1);   // 从这里起端口的消息归客户端处理
        // iframe 被拆掉（不是重新加载）：一发现就让在途请求以普通错误结束（不自动重发），之后 alive() 为假 → llm-vault.js 退回直连并记日志。
        // 盯 body 的子节点变化（iframe 固定挂在 body 下）：回调里只查一下 isConnected，开销很小
        observer = new MutationObserver(() => {
          if (iframe.isConnected) return;
          observer.disconnect();
          client.fail('保险箱的 iframe 被拆掉了，这次请求没发完；请再试一次');
        });
        observer.observe(document.body, { childList: true });
        const alive = client.alive;
        client.alive = () => { if (!iframe.isConnected) client.fail('保险箱的 iframe 被拆掉了'); return alive(); };
        resolve(client);
      };
      ch.port1.start();
      // 对 opaque origin 只能写 '*'；这一刻 iframe 刚加载完、还是我们的文档
      iframe.contentWindow.postMessage({ type: VAULT_HELLO, v: PROTOCOL_VERSION, pageUrl: location.href }, '*', [ch.port2]);
    }

    loader.prepare({ fetchSource, pageProtocol: location.protocol }).then((prepared) => {
      if (settled) return;   // 取源码时已经超时了
      iframe = document.createElement('iframe');
      iframe.dataset.vault = loader.kind;
      iframe.title = 'vault';
      iframe.setAttribute('aria-hidden', 'true');
      iframe.tabIndex = -1;
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.setAttribute('allow', '');   // 不给任何权限策略特性（摄像头、剪贴板……）
      iframe.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;border:0;padding:0;margin:0;opacity:0;pointer-events:none;z-index:-1';
      loader.apply(iframe, prepared);
      window.addEventListener('message', onWindowMessage);
      document.body.appendChild(iframe);   // 固定挂在 body 下，之后绝不挪动
    }, fail);
  });
}
