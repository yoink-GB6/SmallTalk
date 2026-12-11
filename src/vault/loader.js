// 保险箱的装载：把保险箱要用的几个 ES 模块的源码塞进 srcdoc，在 iframe 里改写 import、用 blob: 地址加载。纯函数，Node 里能测。
// 设计见 docs/vault-plan.md E.1。
//
// 为什么不直接 <iframe src="vault.html"> 再 <script type="module" src=…>：sandbox 里没有同源权限，模块请求是 CORS 模式、带 Origin: null，
// 本地版 server.mjs 会 403、网页版要给 src/ 加跨域头；被 sandbox 的文档能不能受离线缓存（sw.js）控制也拿不准。
// 所以由主页面在启动时 fetch 出源码文字（走 sw.js，离线也取得到——这些文件本来就在打包清单里），塞进 srcdoc；
// iframe 里的小装载器按「叶子在前」的顺序把每个模块的 from './x.js' 换成前面已经建好的 blob: 地址，最后 import() 入口。
// 2026-12-11 用户在安卓 Chrome、Via、iPhone Safari 上实测过：sandbox srcdoc iframe 里 import() 自己建的 blob 模块可行，两层也可行。
//
// 「从哪加载」做成可换的（用户定的）：主页面拿到的是一个 loader 对象 {kind, makeFrame(iframe, ctx)}（见 SRCDOC_LOADER）。
// 将来可以加一个「从另一个真实的源（备用域名）加载同一份保险箱代码」的 loader——那样 iframe.src 指向那个源上的页面，
// 请求的 Origin 是正经网址（解决只放行具体网址的接口），保险箱仍然不存任何东西；握手和协议（vault-protocol.js）完全不变。
// 这一阶段只实现 srcdoc 这一种。

/**
 * 保险箱要用的模块（相对 src/ 的路径），【叶子在前】：每个模块 import 的东西都排在它前面。
 * 不许出现 ui/ 下的模块或 store.js——保险箱里没有 DOM 界面、没有存储（test/vault-loader.test.mjs 从入口解析 import 核对这张表）。
 */
export const VAULT_MODULES = Object.freeze([
  'bytes.js',
  'openai-shared.js',
  'llm-direct.js',
  'phone-web.js',
  'phone-imgsearch.js',
  'imgsearch-fetch.js',
  'backup-gzip.js',          // 第 ② 阶段：backup-crypto.js 依赖它（纯模块，只用 CompressionStream；保险箱里用不到压缩，但 import 要能解析）
  'backup-crypto.js',        // 第 ② 阶段：密码 → 钥匙（derivePasswordKey）、分块 base64
  'conn-info.js',            // 第 ② 阶段：保险箱表单里「粘贴一整段连接信息」的解析（纯函数）
  'vault/keyring.js',        // 第 ② 阶段：密文格式和密钥层次
  'vault/vault-protocol.js',
  'vault/vault-ops.js',
  'vault/vault-ui.js',       // 第 ② 阶段：保险箱自己画的界面（只用 DOM，不碰存储）
  'vault/vault-main.js',
]);
export const VAULT_ENTRY = 'vault/vault-main.js';

/**
 * 改写一个模块源码里的相对 import：from './x.js' / from '../x.js' / import './x.js' → from '<urlOf(解析后的路径)>'。
 * 解析后的路径不在表里（urlOf 返回空）就原样不动（真的是 import 的话，import() 时会报错，保险箱起不来、主页面退回直连）。
 * 【这个函数会被 toString() 塞进 iframe 里跑】：不能引用模块里别的东西，只用参数和内置对象。
 * @param {string} src       源码
 * @param {string} fromPath  这个模块自己的路径（相对 src/，如 'vault/vault-ops.js'）
 * @param {(path: string) => string|undefined} urlOf
 */
export function rewriteImports(src, fromPath, urlOf) {
  const resolve = (spec) => {
    const parts = fromPath.split('/').slice(0, -1);
    for (const seg of spec.split('/')) {
      if (seg === '.' || seg === '') continue;
      if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
    }
    return parts.join('/');
  };
  return String(src).replace(/(\b(?:from|import)\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/g, (m, head, q, spec) => {
    const p = resolve(spec);
    const u = p == null ? undefined : urlOf(p);
    return u ? head + q + u + q : m;
  });
}

/** 源码里所有相对 import 解析出来的路径（测试 / 核对用，和 rewriteImports 用同一条规则） */
export function importsOf(src, fromPath) {
  const out = [];
  rewriteImports(src, fromPath, (p) => { out.push(p); return undefined; });
  return out;
}

/** 把对象写成能安全放进 <script type="application/json"> 的文字：< 换成 <，源码里的 </script> 不会提前结束这个标签 */
export function embedJson(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');   // U+2028/2029 在 application/json 块里无害（它不是 JS），不用转
}

/**
 * iframe 里的装载器（会被 toString() 塞进去）：读出模块源码、按顺序建 blob: 地址、import 入口。
 * 出错时给父页面报一句原因（这时保险箱手里还没有任何 key）。
 */
/* c8 ignore next */
function bootInFrame(rewrite) {
  const fail = (e) => parent.postMessage({ type: 'vault-boot-error', message: String((e && e.message) || e).slice(0, 300) }, '*');
  try {
    const data = JSON.parse(document.getElementById('vault-mods').textContent);
    const urls = Object.create(null);
    for (const p of data.order) {
      const code = rewrite(data.src[p], p, (q) => urls[q]);
      urls[p] = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    }
    import(urls[data.entry]).catch(fail);
  } catch (e) { fail(e); }
}

/**
 * 保险箱自己的内容安全策略（设计 E.3）：兜底用——万一保险箱哪天出了注入漏洞，注入的东西没法用 <img src="https://别处/?k=…"> 把 key 带出去。
 * connect-src 必须放开 https:（用户的接口地址是任意的）；页面本身是 http（本机测试、127.0.0.1）时再放开 http:。
 */
export function vaultCsp(pageProtocol) {
  const connect = pageProtocol === 'http:' ? 'https: http:' : 'https:';
  return `default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data:; connect-src ${connect}; form-action 'none'; frame-src 'none'; base-uri 'none'`;
}

/**
 * 拼保险箱的 srcdoc。页面本身是空的：界面（密码框、接口表单）由 vault-ui.js 在握手之后用 DOM 现画，不在这段 HTML 里。
 * @param {{sources: Record<string, string>, pageProtocol: string}} o  sources：VAULT_MODULES 里每个路径 → 源码
 */
export function buildVaultSrcdoc({ sources, pageProtocol }) {
  const data = { order: VAULT_MODULES, entry: VAULT_ENTRY, src: {} };
  for (const p of VAULT_MODULES) {
    if (typeof sources[p] !== 'string') throw new Error('保险箱缺模块源码：' + p);
    data.src[p] = sources[p];
  }
  const csp = vaultCsp(pageProtocol).replace(/"/g, '&quot;');
  return '<!DOCTYPE html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${csp}">`
    + '<meta name="referrer" content="no-referrer"><style>html,body{margin:0;background:transparent}</style></head><body>'
    + `<script type="application/json" id="vault-mods">${embedJson(data)}</script>`
    + `<script type="module">(${bootInFrame.toString()})(${rewriteImports.toString()});</script>`
    + '</body></html>';
}

/**
 * 默认的 loader：srcdoc + sandbox（没有 allow-same-origin）。
 * 「从哪加载」的接口：{kind, prepare(ctx) → Promise<void>（准备好源码等）, apply(iframe)（设 sandbox / srcdoc 或 src）}。
 * ctx = {fetchSource(path) → Promise<string>, pageProtocol}。将来备用域名的 loader 实现同样两个方法（apply 里设 iframe.src 为那个源上的保险箱页面，
 * prepare 什么都不用取），主页面 vault-host.js 不用改。
 */
export const SRCDOC_LOADER = Object.freeze({
  kind: 'srcdoc',
  async prepare({ fetchSource, pageProtocol }) {
    const sources = {};
    await Promise.all(VAULT_MODULES.map(async (p) => { sources[p] = await fetchSource(p); }));
    return { srcdoc: buildVaultSrcdoc({ sources, pageProtocol }) };
  },
  apply(iframe, prepared) {
    iframe.setAttribute('sandbox', 'allow-scripts');   // 没有 allow-same-origin：opaque origin，碰不到主页面的存储和 DOM
    iframe.srcdoc = prepared.srcdoc;
  },
});
