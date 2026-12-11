// 保险箱页面的入口（在 sandbox="allow-scripts" 的 srcdoc iframe 里跑，没有同源权限；怎么被加载见 loader.js）。
// 只做握手：等父页面的 VAULT_HELLO 带来一个 MessagePort，之后一切都走这个端口（createVaultServer）。
//
// 为什么用 MessageChannel 不用 window.postMessage（设计 C.1）：保险箱的 window 谁都能拿到（前端卡的 iframe 可以 parent.frames[i]），
// 端口只有主页面握着。握手只认第一次，之后 window 上的 message 一律不理。
// 页面里没有任何可见内容（这一阶段保险箱没有界面），也不碰存储（opaque origin 下本来也用不了）。

import { createVaultServer } from './vault-ops.js';
import { VAULT_LOADED, VAULT_HELLO, VAULT_READY, PROTOCOL_VERSION } from './vault-protocol.js';

function onHello(ev) {
  const d = ev.data;
  if (ev.source !== window.parent || !d || d.type !== VAULT_HELLO || !ev.ports || !ev.ports[0]) return;
  window.removeEventListener('message', onHello);   // 只认第一次：之后再来的 hello 没人听
  const port = ev.ports[0];
  const pageUrl = typeof d.pageUrl === 'string' ? d.pageUrl.slice(0, 2000) : '';
  createVaultServer({ port, pageUrl: () => pageUrl });
  port.postMessage({ type: VAULT_READY, v: PROTOCOL_VERSION });
}

window.addEventListener('message', onHello);
// 告诉父页面"模块都加载好了，可以发 hello 了"。对 opaque origin 只能写 '*'；这条消息里什么都没有
window.parent.postMessage({ type: VAULT_LOADED, v: PROTOCOL_VERSION }, '*');
