// 主页面这一头的 RPC：在握手拿到的 MessagePort 上发 {id, type, args}、收 {id, ok, value} / {id, ok: false, error} / 流式事件。
// 纯模块（只用 MessagePort 的接口），Node 里能和 vault-ops.js 用 MessageChannel 接起来测。建 iframe、握手在 src/ui/vault-host.js。
// 协议见 vault-protocol.js、types.js「保险箱」。

import { errorFromInfo } from './vault-protocol.js';

const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

/**
 * @param {MessagePort} port
 * @returns {{
 *   call(type: string, args?: object): Promise<any>,
 *   stream(type: string, args: object, o?: {onDelta?: (textSoFar: string) => void, onUsage?: (u: object) => void, signal?: AbortSignal}): Promise<any>,
 *   fail(why: string): void,     保险箱不在了（iframe 被重新加载 / 拆掉）：所有在途的请求以这个原因失败，之后的调用也直接失败
 *   alive(): boolean,
 * }}
 */
export function createVaultClient(port) {
  let seq = 0;
  let dead = null;                  // 不为 null = 保险箱不在了，值是原因
  const pending = new Map();        // id → {onMessage(m), onFail(err)}

  port.onmessage = (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object' || !Number.isSafeInteger(m.id)) return;
    const p = pending.get(m.id);
    if (p) p.onMessage(m);          // 不认识的 id（比如已经按「停止」放弃了的那次）就丢掉
  };
  if (typeof port.start === 'function') port.start();

  /** 发一条；结构化克隆不了（DataCloneError：调用方塞了函数之类）就按 JSON 转一遍再发——反正最后发给上游的也是 JSON */
  function post(msg) {
    try { port.postMessage(msg); } catch (e) {
      if (e && e.name === 'DataCloneError') port.postMessage({ ...msg, args: JSON.parse(JSON.stringify(msg.args)) });
      else throw e;
    }
  }

  function call(type, args = {}) {
    return stream(type, args, {});
  }

  /**
   * 发一次请求。流式事件：delta（增量文字，这里累加成全文再调 onDelta，和直连时 onDelta(textSoFar) 的语义一样）、usage。
   * 用户点停止（signal 中止）：立刻以 AbortError 结束（和直连时一样，已经收到的部分调用方经 onDelta 拿到了），同时告诉保险箱去 abort 上游；
   * 之后保险箱再回什么都不理。
   */
  function stream(type, args, { onDelta, onUsage, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (dead) { reject(new Error(dead)); return; }
      // 已经中止了：直接结束、【不发】请求（直连时 llm-direct.js upstream 开头就查 signal.aborted，不会发到上游）
      if (signal && signal.aborted) { reject(abortError()); return; }
      const id = ++seq;
      let text = '';
      let onAbort = null;
      const finish = (fn) => {
        if (!pending.has(id)) return;
        pending.delete(id);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        fn();
      };
      const tellAbort = () => { try { port.postMessage({ id: ++seq, type: 'abort', args: { id } }); } catch {} };
      onAbort = () => { tellAbort(); finish(() => reject(abortError())); };
      pending.set(id, {
        onMessage(m) {
          if (m.event === 'delta') {
            if (typeof m.text !== 'string' || !m.text) return;
            text += m.text;
            if (onDelta) { try { onDelta(text); } catch (e) { tellAbort(); finish(() => reject(e)); } }
            return;
          }
          if (m.event === 'usage') { if (onUsage && m.usage && typeof m.usage === 'object') { try { onUsage(m.usage); } catch {} } return; }
          if (m.ok === true) finish(() => resolve(m.value));
          else if (m.ok === false) finish(() => reject(errorFromInfo(m.error)));
        },
        onFail(err) { finish(() => reject(err)); },
      });
      try { post({ id, type, args }); } catch (e) { finish(() => reject(e)); return; }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  return {
    call, stream,
    fail(why) {
      if (dead) return;
      dead = String(why);
      for (const p of [...pending.values()]) p.onFail(new Error(dead));
    },
    alive: () => !dead,
  };
}
