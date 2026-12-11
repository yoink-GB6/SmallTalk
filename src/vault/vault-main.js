// 保险箱页面的入口（在 sandbox="allow-scripts" 的 srcdoc iframe 里跑，没有同源权限；怎么被加载见 loader.js）。
// 只做握手：等父页面的 VAULT_HELLO 带来一个 MessagePort，之后一切都走这个端口（createVaultServer），界面由 vault-ui.js 画在这个 iframe 里。
//
// 为什么用 MessageChannel 不用 window.postMessage（设计 C.1）：保险箱的 window 谁都能拿到（前端卡的 iframe 可以 parent.frames[i]），
// 端口只有主页面握着。握手只认第一次，之后 window 上的 message 一律不理。
// 「对面是谁」：这里没法确认发 hello 的是我们的代码（opaque origin 下 event.origin 没有意义）。第 ② 阶段靠启动顺序堵住这个窗口：
// 主页面在【任何卡的代码运行之前】建好保险箱、握完手（ui/vault-boot.js；闸门 src/vault-state.js），之后再来的 hello 没人听。
// 不碰存储（opaque origin 下本来也用不了）。

import { createVaultServer } from './vault-ops.js';
import { createVaultUi } from './vault-ui.js';
import { VAULT_LOADED, VAULT_HELLO, VAULT_READY, VAULT_UI_SIZE, VAULT_UI_BUSY, PROTOCOL_VERSION } from './vault-protocol.js';

function onHello(ev) {
  const d = ev.data;
  if (ev.source !== window.parent || !d || d.type !== VAULT_HELLO || !ev.ports || !ev.ports[0]) return;
  window.removeEventListener('message', onHello);   // 只认第一次：之后再来的 hello 没人听
  const port = ev.ports[0];
  const pageUrl = typeof d.pageUrl === 'string' ? d.pageUrl.slice(0, 2000) : '';
  // 界面要多高告诉主页面（没有 id 的消息，主页面据此调占位高度）；只有一个数字
  const ui = createVaultUi(document, {
    onSize: (h) => { try { port.postMessage({ type: VAULT_UI_SIZE, h }); } catch { /* ignore */ } },
    onBusy: (b) => { try { port.postMessage({ type: VAULT_UI_BUSY, busy: b }); } catch { /* ignore */ } },   // 解锁过渡页的信号，只有 true / false / 'done'
  });
  createVaultServer({ port, ui, pageUrl: () => pageUrl });
  port.postMessage({ type: VAULT_READY, v: PROTOCOL_VERSION });
}

window.addEventListener('message', onHello);
// 告诉父页面"模块都加载好了，可以发 hello 了"。对 opaque origin 只能写 '*'；这条消息里什么都没有
window.parent.postMessage({ type: VAULT_LOADED, v: PROTOCOL_VERSION }, '*');
