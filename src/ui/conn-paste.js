// 接口页的「粘贴连接信息」：给表单里的输入框挂 paste 监听，再提供一个「粘贴连接信息」小按钮（读剪贴板）。
// 解析在 ../conn-info.js（纯函数）；这里只做 DOM 胶水，并且守两条规矩：
//   - 拿到的原文不保留（不存变量、不写 DOM 属性、不 console），key 只由调用方的 onInfo 填进密码框；
//   - 不发任何请求（不去测连通性、不拉模型列表）——填好后保存、获取模型仍由用户点原有的按钮。
import { parseConnInfo, isConnInfoBlock } from '../conn-info.js';

/**
 * 给这些输入框挂 paste 监听：粘贴的是一整段连接信息（认出 ≥ 2 个字段）就拦下，交给 onInfo；
 * 只是一个普通的地址 / key / 别的文字就不拦，照常粘贴。
 * @param {HTMLInputElement[]} inputs
 * @param {(info: import('../conn-info.js').ConnInfo) => void} onInfo
 */
export function wireConnPaste(inputs, onInfo) {
  for (const input of inputs) {
    input.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text') ?? '';
      const info = text.length > 20 ? parseConnInfo(text) : null;   // 太短的肯定不是一整段，省得每次粘贴都跑解析
      if (!isConnInfoBlock(info)) return;
      e.preventDefault();
      onInfo(info);
    });
  }
}

/**
 * 「粘贴连接信息」按钮：读剪贴板（要用户点了才读；手机浏览器常常会弹「允许粘贴」或直接拒绝）。
 * @param {(info) => void} onInfo 认出时调用
 * @param {(text: string, isError?: boolean) => void} say 给用户的一句话（不含 key）
 */
export function connPasteButton(onInfo, say) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ghost';
  b.textContent = '粘贴连接信息';
  b.title = '把复制好的一整段连接信息（地址、Key、模型名）粘贴进来，自动拆开填进各格';
  b.addEventListener('click', async () => {
    let text = '';
    try { text = await navigator.clipboard.readText(); }
    catch { say('这里读不了剪贴板：请直接在任一格里粘贴（Ctrl+V / 长按粘贴）整段连接信息。', true); return; }
    const info = parseConnInfo(text);
    text = '';
    if (!info) { say('剪贴板里没认出连接信息（需要地址，通常还有 Key）。', true); return; }
    onInfo(info);
  });
  return b;
}
