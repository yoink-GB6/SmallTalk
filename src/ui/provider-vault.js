// 「接口」页里和保险箱有关的那几块（第 ② 阶段，2026-12-11；types.js「保险箱」）。provider-panel.js 只在几个地方调这里，自己的结构不变。
//   - 页顶一行：明文模式「给 key 设个密码」；保险箱模式「改密码」「不再加密」（都只记一个待办、重新加载，到锁屏上由保险箱完成——只在锁屏上问密码）；
//   - 保险箱模式下「添加接口」和每个接口的「编辑」换成一个按钮，点了在页内弹框里弹保险箱自己的表单（名字、地址、key、粘贴框），主页面读不到填的 key。
// 只有网页版（direct）才有这些；本地版的 key 在服务端，什么都不显示。

import { confirmBox } from './dialog.js';
import { vaultInfo, vaultLocked, VAULT_LOCKED_HINT } from '../vault-state.js';
import { vaultBackend, updateEndpoint } from '../llm.js';
// vault-dialog.js（→ vault-host.js → src/vault/*）只在保险箱模式下才用：函数体里 import()，明文模式和本地版启动时不取
import { requestVaultTodo } from './vault-boot.js';
import { persist } from './state.js';

export const vaultMode = () => vaultInfo.mode === 'vault';

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'className') n.className = v;
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids) if (c) n.append(c);
  return n;
}

const readOnlyWhy = () => (persist.readOnly || persist.stopped ? '这个标签页是只读的，不能改保险箱的设置' : null);

/** 记待办前确认一次（会重新加载页面） */
async function todo(kind, text, say) {
  const why = readOnlyWhy();
  if (why) { say(why, true); return; }
  if (!await confirmBox(text, { title: '要重新加载页面', ok: '重新加载' })) return;
  requestVaultTodo(kind);
}

/**
 * 页顶「key 设没设密码」那一行。kind = 'server' 时什么都不给。
 * @param {'server'|'direct'} kind
 * @param {(text: string, isError?: boolean) => void} say
 * @returns {HTMLElement[]}
 */
export function vaultModeRows(kind, say) {
  if (kind !== 'direct') return [];
  if (!vaultMode()) {
    return [el('div', { className: 'ep-vault row', 'data-fk': 'vault-row' },
      el('button', { type: 'button', 'data-fk': 'vault-setup', text: '给 key 设个密码',
        onclick: () => todo('setup', '设密码要在打开页面时的锁屏上做：点「重新加载」后，在锁屏上的保险箱框里设两遍密码。设好后 key 会加密保存，每次打开页面要输一次密码。', say) }),
      el('span', { className: 'dim', text: '设了之后 key 加密保存，每次打开页面要在锁屏上输一次密码' }))];
  }
  return [el('div', { className: 'ep-vault row', 'data-fk': 'vault-row' },
    el('span', { className: 'dim', 'data-fk': 'vault-state', text: vaultLocked() ? `key 加了密码。${VAULT_LOCKED_HINT}` : 'key 加了密码：接口地址和 key 只能在保险箱的表单里改' }),
    el('button', { type: 'button', 'data-fk': 'vault-change', text: '改密码',
      onclick: () => todo('change', '改密码要在打开页面时的锁屏上做：点「重新加载」后先用旧密码解锁，再在保险箱框里设新密码。', say) }),
    el('button', { type: 'button', 'data-fk': 'vault-disable', text: '不再加密',
      onclick: () => todo('disable', '关掉保险箱要在打开页面时的锁屏上做：点「重新加载」后先用密码解锁，再确认。之后 key 会重新明文存回这个浏览器。', say) }))];
}

/** 打开保险箱的接口表单（id 不给 = 新增）。返回 {ep, model} 或 null（取消） */
async function editInVault(id, say) {
  const why = readOnlyWhy();
  if (why) { say(why, true); return null; }
  if (vaultLocked()) { say(VAULT_LOCKED_HINT, true); return null; }
  const b = await vaultBackend();
  if (!b) { say('保险箱没准备好，请刷新页面', true); return null; }
  try {
    const { inVaultDialog } = await import('./vault-dialog.js');
    const r = await inVaultDialog(id ? '编辑接口' : '添加接口', () => b.editEndpoint(id));
    return r.result === 'saved' && r.ep ? r : null;
  } catch (e) { say(String((e && e.message) || e), true); return null; }
}

/**
 * 保险箱模式下替换「添加接口」那张卡片：一个按钮。
 * @param {(ep: object, model: string) => void} onAdded   加成功之后（provider-panel.js 照添加成功的那一套走：加一行、通知、自动选上）
 * @param {(text: string, isError?: boolean) => void} say
 */
export function vaultAddForm(onAdded, say) {
  // 「自动刷新模型列表」勾选框画在主页面（它不是秘密，不进保险箱的表单）；保险箱存好这个接口后，没勾就再用普通的 updateEndpoint 写一次 autoModels:false
  const autoCb = el('input', { type: 'checkbox', 'data-fk': 'ep-auto-models', checked: true });
  return el('div', { className: 'card ep ep-add' },
    el('div', { className: 'section-title', text: '添加接口' }),
    el('label', { className: 'inline' }, autoCb, '自动刷新模型列表'),
    el('div', { className: 'row' },
      el('button', { type: 'button', className: 'primary', 'data-fk': 'vault-add', text: '在保险箱里添加接口',
        onclick: async () => {
          const r = await editInVault(null, say); if (!r) return;
          if (!autoCb.checked) { try { r.ep = await updateEndpoint(r.ep.id, { autoModels: false }); } catch (e) { say('接口已添加，但「自动刷新模型列表」没能关掉：' + String((e && e.message) || e), true); } }
          autoCb.checked = true;
          onAdded(r.ep, r.model);
        } }),
      el('span', { className: 'dim', text: '地址和 key 在保险箱的框里填（可以粘贴一整段连接信息）' })));
}

/**
 * 保险箱模式下每个接口行里「保存」的位置换成这个按钮。
 * @param {() => string} getId
 * @param {(ep: object) => void} onSaved
 * @param {(text: string, isError?: boolean) => void} say
 */
export function vaultEditBtn(getId, onSaved, say) {
  return el('button', { type: 'button', className: 'primary', 'data-fk': 'vault-edit', text: '在保险箱里编辑',
    onclick: async () => { const r = await editInVault(getId(), say); if (r) onSaved(r.ep); } });
}
