// 保险箱在主页面这边的两样小状态（第 ② 阶段，2026-12-11；契约见 types.js「保险箱」）。纯模块：不 import 任何东西，谁都能放心引用。
//
// ① 闸门（设计 G.2）：「解锁（或跳过）之前不运行任何卡的代码」。
//   建卡的 iframe（render.js createFrame / upgradePre 立刻建的那一下）和酒馆助手脚本的沙箱 / 直通模式（ui/script-host.js wanted）开头都问 gateOpen()，
//   关着就不建（楼层前端卡留着占位，放行后 openGate 通知 render.js 把视野里的补建）。
//   只在保险箱模式（存储里有密文，或这次要在锁屏上设密码）下关；明文模式、本地版一开始就是开的——现有的浏览器测试都是明文模式，所以一行不用改。
//   为什么这条要紧：保险箱在启动时握手（vault-hello 带端口，只认第一次）、在锁屏上收密码，这段时间里页面上只能有我们自己的代码；
//   卡的代码（尤其是直通模式，它跑在主页面里）要是先跑，就能抢先发 hello 拿走端口、或者画一个假锁屏。封存之后密码再也不经过端口。
//
// ② 这次页面加载的保险箱状态（vaultInfo）：mode = 'plain'（明文模式：key 明文存在 IndexedDB，页面直连）| 'vault'（key 只以密文落盘，请求由保险箱代发）；
//   unlocked = 这次解锁了没有（跳过 = false：能看能改卡，但所有要 key 的请求都发不了）。由 ui/vault-boot.js 在启动锁屏上定下，之后这次页面加载里不再变
//   （设密码 / 关掉保险箱都要重新加载，在锁屏上做）。

let open = true;
const waiters = [];
const openHooks = [];

/** 闸门开着没有（开着 = 可以跑卡的代码） */
export const gateOpen = () => open;

/** 关闸门（只在启动时、保险箱模式下，由 ui/vault-boot.js 在渲染任何卡的内容之前调） */
export function closeGate() { open = false; }

/** 开闸门：保险箱已经封存（解锁了或跳过了）。通知等着的人（render.js 补建楼层前端卡等） */
export function openGate() {
  if (open) return;
  open = true;
  for (const f of waiters.splice(0)) { try { f(); } catch (e) { console.error(e); } }
  for (const f of openHooks) { try { f(); } catch (e) { console.error(e); } }
}

/** 等闸门打开（开着就立刻好） */
export const whenGateOpen = () => (open ? Promise.resolve() : new Promise((r) => waiters.push(r)));

/** 登记「闸门打开时」要做的事（render.js 用它补建被挡住的前端卡）。每次打开都调；明文模式下永远不会调 */
export function onGateOpen(fn) { if (typeof fn === 'function') openHooks.push(fn); }

/** 这次页面加载的保险箱状态（见文件头②）。client：和保险箱通信的 RPC 客户端（ui/vault-host.js），明文模式下是 null */
export const vaultInfo = { mode: 'plain', unlocked: false, client: null };

/** 保险箱模式、但这次没解锁（跳过了）：要 key 的请求都发不了。自动请求的闸（phone-gen.js、memory.js）问它，挡掉的不计数、不记失败 */
export const vaultLocked = () => vaultInfo.mode === 'vault' && !vaultInfo.unlocked;

/** 给用户看的那句话（和保险箱那头 vault-protocol.js VAULT_LOCKED_TEXT 同一句；这里不 import 它，免得主页面一启动就拉保险箱的模块） */
export const VAULT_LOCKED_HINT = '还没解锁 key：刷新页面，在锁屏上输入密码后才能发请求';
