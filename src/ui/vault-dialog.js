// 封存之后要在保险箱里填东西（新增 / 编辑接口、图片搜索接口的 key）时用的页内弹框（第 ② 阶段，2026-12-11；设计 G.3、H.1）。
// 弹框里只有一块空的占位：保险箱的表单画在保险箱自己的 iframe 里，用 position: fixed 盖到占位上（ui/vault-host.js placeVault）——
// iframe 不能挪（一挪就重新加载、解开的 key 全丢），所以不是把 iframe 放进弹框，而是让它「浮」在弹框的那个位置上。
// Esc / 点遮罩 / 后退键 = 取消：告诉保险箱收起表单（hideUi），正在等的那次请求以「取消」结束。
// 这个弹框本身只有我们的文字，不碰 key；用户填的 key 只进保险箱的输入框。

import { h } from './dom.js';
import { openShell } from './dialog.js';
import { placeVault, unplaceVault, sendVaultTheme } from './vault-host.js';
import { vaultInfo } from '../vault-state.js';

/**
 * 开一个弹框、把保险箱的表单摆进去，跑 run()（里面调保险箱的 editEndpoint / editImgSearch，一直等到用户在表单里保存或取消），完了收起。
 * @template T
 * @param {string} title
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function inVaultDialog(title, run) {
  const c = vaultInfo.client;
  const shell = openShell({ fk: 'vault-dialog', title, panelClass: 'vault-dlg' });
  const slot = h('div', { class: 'vault-dlg-slot', 'data-fk': 'vault-dlg-slot' });
  shell.panel.append(h('div', { class: 'bk-body imp-body' }, slot,
    h('p', { class: 'dim imp-note' }, '这一块是隔离的保险箱：在这里填的 key 页面读不到，只会发给你填的那个地址。')));
  document.body.append(shell.overlay);
  if (c) { sendVaultTheme(c, shell.panel); placeVault(slot); }
  // 弹框被取消（Esc / 点外面 / 后退）：让保险箱收起表单，正在等的 run() 以「取消」结束
  shell.result.then(() => { if (c) c.call('hideUi').catch(() => {}); });
  try {
    return await run();
  } finally {
    unplaceVault(slot);
    shell.close();
  }
}
