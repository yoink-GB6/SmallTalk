// 小工具：查元素、建节点、toast、防抖、下载、uid、safeJson。只依赖 ../bytes.js（纯函数叶子），不依赖任何 ui 模块（依赖图的叶子）。
import { uuidV4 } from '../bytes.js';

/**
 * 查元素。消息正文是导入的卡片 / 模型输出的 HTML，里面可以带任意 id（比如 id="send_textarea"），
 * 而聊天区在文档里排在输入框前面——所以全局查找时要跳过消息正文里的元素，免得被「撞 ID」顶替。
 */
export const $ = (sel, root = document) => {
    if (root !== document) return root.querySelector(sel);
    for (const el of document.querySelectorAll(sel)) if (!el.closest('.mes_text')) return el;
    return null;
};

/**
 * h() 建出来的元素（页面自己的界面）。酒馆助手脚本开了「允许直接操作页面」时会往 <body> / <head> 里加东西，
 * 关掉后要把它加的清掉（ui/page-guard.js），但不能把同一段时间里我们自己挂上去的弹框、提示条、模型下拉一起清掉——靠这个认。
 * WeakSet：元素没了自然释放，不占内存
 */
const OWN = new WeakSet();
export const isOwnNode = n => OWN.has(n);

/** 建 DOM 节点。文本一律走 textContent，导入的卡名、条目名都是不可信内容，不拼 innerHTML。 */
export function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    OWN.add(el);
    for (const [k, v] of Object.entries(props ?? {})) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') el.style.cssText = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k in el && k !== 'list') el[k] = v;
        else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
        if (kid == null || kid === false) continue;
        el.append(kid instanceof Node ? kid : String(kid));
    }
    return el;
}

/**
 * 弹一条提示。opts 可选：action { label, onClick } = 提示里带一个 .linkbtn 动作按钮（点了先收掉提示再调 onClick，如「撤销」）；
 * ms = 停留多久（默认出错 8 秒、其余 3.5 秒）。返回 { dismiss }：提前收掉这一条（没有也行，过时自己消失）
 */
export function toast(text, kind = '', opts = {}) {
    const el = h('div', { class: `toast ${kind}` }, text);
    const dismiss = () => el.remove();
    if (opts.action) {
        el.append(' ', h('button', { class: 'linkbtn', 'data-fk': 'toast-action', onclick: () => { dismiss(); opts.action.onClick?.(); } }, opts.action.label));
    }
    const box = $('#toasts');
    box.append(el);
    // 同屏最多 6 条：多出来的把最早的挪走（卡 / 脚本用循环狂弹提示时，页面不能堆几万个节点卡死；见 frame-host.js toastr 的限频）
    while (box.children.length > 6) box.firstElementChild.remove();
    setTimeout(dismiss, opts.ms ?? (kind === 'error' ? 8000 : 3500));
    return { dismiss };
}

export function debounce(fn, ms) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/** 下载一个文件。text 可以是字符串（当 JSON 下载，老用法），也可以直接是 Blob（整体备份的 zip，2026-11-30：几百 MB 的 zip 不转成字符串，原样交给浏览器） */
export function download(filename, text) {
    const blob = text instanceof Blob ? text : new Blob([text], { type: 'application/json' });
    const a = h('a', { href: URL.createObjectURL(blob), download: filename });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);   // 不能马上 revoke（有的浏览器异步开始下载）；大文件要多留点时间开始读
}

/** uuid v4；没有 randomUUID（非安全上下文）时用 getRandomValues 拼，见 bytes.js */
export const uid = () => uuidV4();

/** 文件 / Blob → data URL */
export function readDataUrl(blob) {
    return new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(String(r.result));
        r.onerror = () => rej(r.error);
        r.readAsDataURL(blob);
    });
}

/** 复制文字（剪贴板接口不能用时退回老办法） */
export async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
}

export function safeJson(v) {
    try { return JSON.stringify(v)?.slice(0, 200) ?? ''; } catch { return '…'; }
}
