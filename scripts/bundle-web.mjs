// 网页版打包的「合并 + 去注释」一步（2026-12-12）。只改 dist/ 里的产物，源码和本地版（node server.mjs 直接服务源码）一个字不变。
// pack-web.mjs 调用 bundleWeb()；带 --no-bundle 或环境变量 SMALLTALK_NO_BUNDLE=1 时不调用，退回原来的「原样复制 + modulepreload」。
//
// 为什么做：源码约 44% 的字节是注释；静态依赖图有两百多个模块，已有离线缓存时"模块个数"本身就要约 0.7 秒
// （每个请求过一次 sw.js、每个模块单独编译实例化）。测量依据在 D:\tmp\perf-1212\。
//
// 用什么：esbuild（只是打包时的开发依赖，装在 scripts/bundler/，版本钉死、package-lock.json 带完整性校验；运行时零依赖不变）。
// 不用自己手写合并器：src/ui/ 下有故意保留的循环依赖，ES 模块的求值顺序和 live binding 要原样保住，esbuild 是照规范做的。
// 只去注释和空白（minifyWhitespace），【不压缩标识符、不改写语法】（minifyIdentifiers / minifySyntax 关）：好几处把函数 toString() 之后
// 塞进沙箱 iframe（见下面 TOSTRING_FUNCS），它们必须仍然自包含。esbuild 不往函数里注入辅助代码（target esnext，不做语法降级）；
// 它唯一会动名字的地方是"合并后撞名"：模块顶层同名的加数字后缀（bytesToBase64 → bytesToBase642），函数里会遮住这类顶层名字的局部变量
// 也一并改（post → post3）——都是在同一个作用域里一致地改，不会让函数去引用外面的东西。test/pack-bundle.test.mjs 用"两边都按同一规则
// 压缩标识符后逐字相同"核对每个 toString 函数和源码等价、没有多出外部引用。代码里没有靠函数 .name 判断的地方（错误类的 name 都是显式赋值的字符串）。
// 为什么连空白也去：esbuild 不压缩时会把对象字面量、参数里的注释原样留下（约 450 处、60 KB）；去空白顺带把它们去干净，gzip 后再小约 13%。
// 产物因此每个文件只有一两行：线上报错的行列号用 --sourcemap 对回源码（见 pack-web.mjs 用法）。
//
// 产物里 src/ 变成这样（三类文件，保证【每个原来的模块路径仍然有一个文件】）：
//   src/_b/            esbuild 的输出，全部平铺在这一层、文件名带内容哈希：
//                        app-<哈希>.js     入口（index.html 的 <script type="module"> 改指向它）；
//                        chunk-<哈希>.js   共用的分块（启动路径上的几个由 index.html 的 modulepreload 列出）；
//                        <模块名>-<哈希>.js 本来就是 import() 懒加载的模块，各自成块，照旧用到才取；
//                        facade-<哈希>.js  只给下面的「门面」用的出口（页面自己从不加载它）。
//   门面（facade）     原来每个模块的路径上放一个一两行的小文件，把这个模块的导出从 src/_b 里转出来（同一个模块实例）。
//                      页面自己不加载它们；给按路径 import 模块的人用：浏览器测试大量 import('/src/ui/state.js') 拿状态，
//                      合并后仍然拿到和页面同一份的 state。src/app.js 的门面是 import 入口本身（入口有顶层 await，测试拿它等启动做完）。
//   原样（去注释）     保险箱的源码（src/vault/loader.js VAULT_MODULES）：保险箱运行时用 fetch 按路径取这些文件的源码文字、
//                      在 iframe 里改写相对 import 再加载，所以它们必须是【完整的、只去了注释的单个模块】，路径不变；
//                      另外不在页面模块图里的文件（types.js 这类只有注释的、data-inventory.js 这类只给测试用的、懒加载模块图里的内部模块）也这样放。
//                      它们之间的相对 import 照旧指向同目录的门面 / 原样文件。
// 页面运行时按 URL 取的别的东西（vendor/、presets/、themes/、img/、icons/、style.css……）都不经过这里，原样留在产物里。
//
// 唯一依赖文件位置的写法：src/ui/vault-host.js 的 new URL('../' + path, import.meta.url)（取保险箱源码）。src/_b 和 src/ui 一样在 src 下一层，
// 所以合并后 '../' 仍然落在 src/。下面 checkImportMeta 对所有用到 import.meta 的模块核对"原来在第几层 = 现在在第几层"，不对就打包失败。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT } from './pack-common.mjs';

/** 打包工具装在这里（自己的 package.json / package-lock.json；node_modules 不进仓库）。环境变量 SMALLTALK_BUNDLER_DIR 可换（测试用它模拟"装不上"） */
export const BUNDLER_DIR = process.env.SMALLTALK_BUNDLER_DIR ? path.resolve(process.env.SMALLTALK_BUNDLER_DIR) : path.join(ROOT, 'scripts', 'bundler');
/** 钉死的 esbuild 版本：和 scripts/bundler/package.json 一致（loadEsbuild 会核对两边和装好的实际版本） */
export const ESBUILD_VERSION = '0.28.2';
/** 合并产物放的目录（相对产物根）。必须在 src/ 下正好一层，理由见文件头「唯一依赖文件位置的写法」 */
export const BUNDLE_DIR = 'src/_b';
/** 每个合并产物顶上的许可声明（项目是 AGPL-3.0；去注释不能去掉它）。esbuild 的 banner 原样放在文件最前面 */
export const LICENSE_BANNER = '/*! Juttu (SmallTalk) | License: GNU AGPL-3.0 | Source: https://github.com/yoink-GB6/SmallTalk | Bundled by scripts/pack-web.mjs (esbuild) from the readable source in src/ of the repository: comments and whitespace removed, not minified */';
/**
 * 会被 toString() 塞进 iframe 的自包含函数（grep 'toString()' 找到的全部）：它们在产物里必须仍然自包含。
 * test/pack-bundle.test.mjs 核对：产物里这些函数体用到的标识符，没有一个是源码里同一个函数没有的（= 没改名、没被注入辅助代码）。
 */
export const TOSTRING_FUNCS = Object.freeze([
  ['src/frame-stub.js', 'frameStubMain'],        // render.js buildSrcdoc
  ['src/script-stub.js', 'scriptStubMain'],      // script-stub.js buildScriptSrcdoc
  ['src/vars-ops.js', 'varOpsFactory'],          // 同上
  ['src/script-sync.js', 'chatSyncFactory'],     // 同上
  ['src/mvu.js', 'mvuFactory'],                  // 同上（用 MVU 的卡）
  ['src/mvu-formats.js', 'mvuFormatsFactory'],   // 同上
  ['src/vault/loader.js', 'bootInFrame'],        // 保险箱 srcdoc
  ['src/vault/loader.js', 'rewriteImports'],     // 同上
]);
/**
 * 启动时一定会走到的懒加载（除了 app.js 里写死的 import()，那些自动算进来）：它们的分块也列进 modulepreload。
 * llm.js direct()：网页版启动时读接口列表就会调到，三个一起 import。
 */
const BOOT_DYNAMIC = Object.freeze({ 'src/llm.js': ['src/llm-direct.js', 'src/store.js', 'src/vault-state.js'] });

const ENTRY_NS = 'smalltalk-entry';   // facade 这个虚拟入口
const DYN_NS = 'smalltalk-dyn';       // 转接模块（见 ③）
const isVirtual = (k) => k.startsWith(ENTRY_NS + ':') || k.startsWith(DYN_NS + ':');
const unDyn = (k) => (k.startsWith(DYN_NS + ':') ? k.slice(DYN_NS.length + 1) : k);
const posix = (p) => p.split(path.sep).join('/');
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 拿到 esbuild。没装就在 scripts/bundler/ 里 npm ci（按 package-lock.json 装、校验完整性、不跑安装脚本）。
 * 装不上 / 版本对不上就抛错（由 pack-web.mjs 决定退回旧方式还是失败）。
 * @param {{install?: boolean, log?: (s: string) => void}} [o]
 */
export function loadEsbuild({ install = true, log = console.log } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(BUNDLER_DIR, 'package.json'), 'utf8'));
  if (pkg.devDependencies?.esbuild !== ESBUILD_VERSION) throw new Error(`scripts/bundler/package.json 里的 esbuild 版本（${pkg.devDependencies?.esbuild}）和 bundle-web.mjs 的 ESBUILD_VERSION（${ESBUILD_VERSION}）不一致`);
  const req = createRequire(path.join(BUNDLER_DIR, 'package.json'));
  const tryLoad = () => { try { return req('esbuild'); } catch { return null; } };
  let esb = tryLoad();
  if (!esb && install) {
    log(`打包工具 esbuild ${ESBUILD_VERSION} 还没装：在 scripts/bundler/ 里 npm ci（按 package-lock.json，校验完整性，不跑安装脚本）……`);
    // Windows 上 npm 是 npm.cmd，Node 22 不许不经 shell 直接起 .cmd；参数都是写死的，没有外来字符串
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'],
      { cwd: BUNDLER_DIR, stdio: 'inherit', shell: process.platform === 'win32', timeout: 15 * 60 * 1000 });
    if (r.status !== 0) throw new Error(`npm ci 失败（退出码 ${r.status}${r.error ? '，' + r.error.message : ''}）`);
    esb = tryLoad();
  }
  if (!esb) throw new Error('找不到 esbuild（scripts/bundler/node_modules）');
  if (esb.version !== ESBUILD_VERSION) throw new Error(`装好的 esbuild 是 ${esb.version}，要的是 ${ESBUILD_VERSION}（删掉 scripts/bundler/node_modules 重打一次）`);
  return esb;
}

/** 目录下全部 .js（相对 base、/ 分隔、排序） */
function listJs(base, sub) {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.js')) out.push(posix(path.relative(base, p)));
    }
  })(path.join(base, sub));
  return out.sort(byCodeUnit);
}

/** 相对 import 用的路径：from 文件所在目录 → to 文件（都是相对产物根、/ 分隔），保证以 ./ 或 ../ 开头 */
function relSpec(from, to) {
  const r = path.posix.relative(path.posix.dirname(from), to);
  return r.startsWith('.') ? r : './' + r;
}

/** 在第几层（src/x.js = 0，src/ui/x.js = 1） */
const depthUnderSrc = (rel) => rel.split('/').length - 2;

/** 静态 import 走出来的闭包（kind === 'import-statement'），edges(x) 返回 [{path, kind}] */
function closure(roots, edges) {
  const seen = new Set();
  const st = [...roots];
  while (st.length) {
    const x = st.pop();
    if (seen.has(x)) continue;
    seen.add(x);
    for (const i of edges(x)) if (i.kind === 'import-statement') st.push(i.path);
  }
  return seen;
}

/**
 * 合并 + 去注释。前提：out/src/ 是 pack-web 刚从项目复制过来的源码（输入就读它，所以产物里的路径标注都是相对产物根的 src/...，换台电脑结果一样）。
 * 全部先在内存里做完、核对完，最后才动 out/src/ 下的文件；中途抛错时产物还是原样复制的那份（pack-web 据此退回旧方式）。
 * @param {{out: string, esbuild: any, sourcemapDir?: string|null, log?: (s: string) => void}} o
 * @returns {Promise<{entry: string, preload: string[], bundled: string[], facades: string[], raw: string[], warnings: string[]}>}
 */
export async function bundleWeb({ out, esbuild, sourcemapDir = null, log = console.log }) {
  const all = listJs(out, 'src');
  if (!all.includes('src/app.js')) throw new Error('产物里没有 src/app.js');
  if (all.some((r) => r.startsWith(BUNDLE_DIR + '/'))) throw new Error(`源码里不该有 ${BUNDLE_DIR}/`);
  const common = { absWorkingDir: out, target: 'esnext', charset: 'utf8', legalComments: 'none', minifyWhitespace: true, logLevel: 'silent', platform: 'browser', format: 'esm' };
  const warnings = [];
  const keepWarn = (r) => { for (const w of r.warnings) warnings.push(`${w.location ? w.location.file + ':' + w.location.line + ' ' : ''}${w.text}`); };

  // ① 每个文件单独转一遍（不合并）：得到去了注释的代码（「原样」那类文件用它）和每个模块的导出名（门面要列）
  const single = await esbuild.build({ ...common, entryPoints: all, bundle: false, write: false, metafile: true, outdir: '__single', outbase: 'src' });
  keepWarn(single);
  const stripped = new Map(), exportsOf = new Map();
  for (const [o, meta] of Object.entries(single.metafile.outputs)) {
    if (!meta.entryPoint) continue;
    exportsOf.set(meta.entryPoint, [...meta.exports].sort(byCodeUnit));
  }
  for (const f of single.outputFiles) {
    const rel = 'src/' + posix(path.relative(path.join(out, '__single'), f.path));
    stripped.set(rel, f.text);
  }
  for (const r of all) if (!stripped.has(r) || !exportsOf.has(r)) throw new Error(`单文件转换缺了 ${r}`);

  // ② 先按真实入口合并一次，拿到页面的模块图（哪些模块是 app.js 静态 import 走得到的）
  const probe = await esbuild.build({ ...common, entryPoints: ['src/app.js'], bundle: true, splitting: true, write: false, metafile: true, outdir: BUNDLE_DIR, treeShaking: false });
  keepWarn(probe);
  const inEdges = (m) => probe.metafile.inputs[m]?.imports ?? [];
  for (const [m, meta] of Object.entries(probe.metafile.inputs)) {
    if (!m.startsWith('src/') || !stripped.has(m)) throw new Error(`页面模块图里出现了 src/ 之外或不认识的文件：${m}`);
    for (const i of meta.imports) {
      if (i.external || !i.path.startsWith('src/')) throw new Error(`${m} 引用了合并不进来的东西：${i.original ?? i.path}（${i.kind}）`);
    }
  }
  const appGraph = closure(['src/app.js'], inEdges);
  const graphAll = new Set(Object.keys(probe.metafile.inputs));

  // ③ 正式合并：入口照旧是 app.js；另加一个只给门面用的出口 facade，把页面模块图里每个模块（app.js 除外）的全部导出用不撞名的名字转出来。
  //    facade 只静态 import 页面模块图里的模块——页面启动时它们都已经求值过了，测试 import 门面不会让任何模块提前或多求值一次。
  //    app.js 不进 facade：它有顶层 await（保险箱锁屏会一直等到解锁），门面要是经过它，测试在锁屏上 import 任何模块都会卡住。
  const graphList = [...appGraph].filter((m) => m !== 'src/app.js').sort(byCodeUnit);
  const mangled = new Map();   // 模块 → [[原名, 转出名]]
  const facadeSrc = graphList.map((m, i) => {
    const names = exportsOf.get(m);
    mangled.set(m, names.map((n) => [n, `m${i}$${n}`]));
    return names.length ? `export { ${names.map((n) => `${n} as m${i}$${n}`).join(', ')} } from ${JSON.stringify('./' + m)};` : `import ${JSON.stringify('./' + m)};`;
  }).join('\n');
  // 不让 esbuild 把页面模块图切成一堆碎块：它按"被哪几个入口（含每个 import() 目标）走得到"分块，签名不同就分开。
  // 所以凡是【指向页面模块图里的模块】的 import()（app.js 里那几个、llm.js 的 store / vault-state 等），以及懒加载模块（不在页面模块图里的）
  // 对页面模块图里模块的静态 import，都改成经过一个小转接模块（DYN_NS）从 facade 取同一份绑定。
  // 转接模块 import 了 facade，facade 走得到整张页面模块图 → 页面模块图里每个模块的"签名"都一样 → 合成一个分块。
  // 语义不变：这些目标在页面启动时早已求值过，经过 facade 不会让任何模块多求值或提前求值；绑定是同一个（esbuild 直接接到同一个变量上，live binding 照旧）。
  const facadeOf = (m) => {
    const pairs = mangled.get(m);
    if (!pairs) throw new Error(`转接模块：${m} 不在 facade 里`);
    return pairs.length ? `export { ${pairs.map(([n, x]) => `${x} as ${n}`).join(', ')} } from "smalltalk:facade";` : 'import "smalltalk:facade";';
  };
  const entryPlugin = {
    name: 'smalltalk-facade-entry',
    setup(b) {
      b.onResolve({ filter: /^smalltalk:facade$/ }, () => ({ path: 'facade', namespace: ENTRY_NS }));
      b.onLoad({ filter: /.*/, namespace: ENTRY_NS }, () => ({ contents: facadeSrc, resolveDir: out, loader: 'js' }));
      b.onResolve({ filter: /^\.\.?\// }, (a) => {
        if (a.namespace !== 'file' || (a.kind !== 'import-statement' && a.kind !== 'dynamic-import')) return undefined;
        const target = posix(path.relative(out, path.resolve(a.resolveDir, a.path)));
        const importer = posix(path.relative(out, a.importer));
        if (!appGraph.has(target) || target === 'src/app.js') return undefined;
        if (a.kind === 'dynamic-import' || !appGraph.has(importer)) return { path: target, namespace: DYN_NS };
        return undefined;
      });
      b.onLoad({ filter: /.*/, namespace: DYN_NS }, (a) => ({ contents: facadeOf(a.path), resolveDir: out, loader: 'js' }));
    },
  };
  const mainOpts = {
    ...common, bundle: true, splitting: true, write: false, metafile: true, treeShaking: false,
    entryPoints: [{ in: 'src/app.js', out: 'app' }, { in: 'smalltalk:facade', out: 'facade' }],
    plugins: [entryPlugin], outdir: BUNDLE_DIR, entryNames: '[name]-[hash]', chunkNames: 'chunk-[hash]',
    banner: { js: LICENSE_BANNER },
  };
  // 产物本身永远不带 sourcemap 生成（开了 sourcemap 时 esbuild 算出的文件名哈希会变）：要 sourcemap 时另跑一遍，按内容把 .map 对到产物文件上（见 ⑦）
  const main = await esbuild.build(mainOpts);
  // 要 sourcemap 时的第二遍必须现在跑：⑦ 会把 out/src 换成门面，之后再读就不是源码了
  const withMap = sourcemapDir ? await esbuild.build({ ...mainOpts, sourcemap: 'external', sourcesContent: true }) : null;
  keepWarn(main);
  const outputs = main.metafile.outputs;
  const outOf = (pred) => Object.entries(outputs).filter(([o, m]) => !o.endsWith('.map') && pred(m)).map(([o]) => o);
  const [entry] = outOf((m) => m.entryPoint === 'src/app.js');
  const [facadeOut] = outOf((m) => m.entryPoint === `${ENTRY_NS}:facade`);
  if (!entry || !facadeOut) throw new Error('合并结果里找不到入口或 facade');
  for (const o of Object.keys(outputs)) if (!o.startsWith(BUNDLE_DIR + '/') || o.slice(BUNDLE_DIR.length + 1).includes('/')) throw new Error(`合并产物不在 ${BUNDLE_DIR}/ 这一层：${o}`);
  /** 自动成块的懒加载模块：模块 → 它的产物文件 */
  const dynEntry = new Map();
  for (const [o, m] of Object.entries(outputs)) if (m.entryPoint && unDyn(m.entryPoint).startsWith('src/') && m.entryPoint !== 'src/app.js') dynEntry.set(unDyn(m.entryPoint), o);
  // 正式合并的模块集合必须和探测时一样（facade 不该拉进新模块）
  const mainInputs = new Set(Object.keys(main.metafile.inputs).filter((k) => !isVirtual(k)));
  if (mainInputs.size !== graphAll.size || [...graphAll].some((m) => !mainInputs.has(m))) throw new Error('正式合并和探测时的模块集合不一致');

  // ④ import.meta：用到它的模块，原来在 src 下第几层、合并后所在的文件就得在第几层（'../' 这类相对写法才落在同一个地方）
  for (const [o, m] of Object.entries(outputs)) {
    for (const input of Object.keys(m.inputs)) {
      if (isVirtual(input) || !/\bimport\.meta\b/.test(stripped.get(input) ?? '')) continue;
      if (depthUnderSrc(input) !== depthUnderSrc(o)) throw new Error(`${input} 用了 import.meta，合并进 ${o} 后所在层级变了（相对地址会算错）`);
    }
  }

  // ⑤ 每个原来的模块路径放什么
  const { VAULT_MODULES } = await import(pathToFileURL(path.join(out, 'src', 'vault', 'loader.js')).href);
  const vault = new Set(VAULT_MODULES.map((p) => 'src/' + p));
  for (const v of vault) if (!stripped.has(v)) throw new Error(`保险箱的模块不在源码里：${v}`);
  const files = new Map();   // 相对产物根 → 内容
  const facades = [], raw = [];
  for (const m of all) {
    if (vault.has(m) || (!appGraph.has(m) && !dynEntry.has(m))) {
      files.set(m, LICENSE_BANNER + '\n' + stripped.get(m)); raw.push(m);
    } else if (m === 'src/app.js') {
      files.set(m, `import ${JSON.stringify(relSpec(m, entry))};\n`); facades.push(m);
    } else if (appGraph.has(m)) {
      const pairs = mangled.get(m);
      const spec = JSON.stringify(relSpec(m, facadeOut));
      files.set(m, pairs.length ? `export { ${pairs.map(([n, x]) => `${x} as ${n}`).join(', ')} } from ${spec};\n` : `import ${spec};\n`); facades.push(m);
    } else {
      const spec = JSON.stringify(relSpec(m, dynEntry.get(m)));
      const names = exportsOf.get(m);
      files.set(m, `export * from ${spec};\n${names.includes('default') ? `export { default } from ${spec};\n` : ''}`); facades.push(m);
    }
  }
  const bundled = [];
  const maps = [];
  // 空分块：esbuild 会给没有代码的模块（facade、转接模块这类只有 import / export 的）留一个只剩许可头的空文件，别的文件 import "./chunk-x.js" 它，
  // 只为保持求值顺序——空文件没有可求值的东西，去掉不影响语义，却能省掉启动时的几个请求。
  // 删那句 import 时换成等长的空格（行列号不变，sourcemap 照样对得上）；文件名里的哈希不重算（改动是确定的，内容变了名字照样变）。
  const empty = new Set();
  for (const f of main.outputFiles) {
    const rel = posix(path.relative(out, f.path));
    if (!rel.endsWith('.map') && f.text.replace(LICENSE_BANNER, '').trim() === '' && outputs[rel].imports.length === 0 && !outputs[rel].entryPoint) empty.add(rel);
  }
  for (const f of main.outputFiles) {
    const rel = posix(path.relative(out, f.path));
    if (empty.has(rel)) continue;
    let text = f.text;
    for (const e of empty) text = text.split(`import"./${path.posix.basename(e)}";`).join(' '.repeat(`import"./${path.posix.basename(e)}";`.length));
    if ([...empty].some((e) => text.includes(path.posix.basename(e)))) throw new Error(`${rel} 里还有对空分块的引用（esbuild 的输出格式变了？）`);
    files.set(rel, text); bundled.push(rel);
  }
  // 门面 / 原样文件里的相对 import 都得落在产物里真有的文件上
  for (const m of [...facades, ...raw]) {
    for (const x of files.get(m).matchAll(/\b(?:from|import)\s*["'](\.{1,2}\/[^"'\n]+)["']/g)) {
      const t = path.posix.normalize(path.posix.join(path.posix.dirname(m), x[1]));
      if (!files.has(t)) throw new Error(`${m} 引用的 ${x[1]} 在产物里不存在`);
    }
  }

  // ⑥ modulepreload：入口 + app.js 里写死的 import() + BOOT_DYNAMIC 的产物文件，再加上它们静态 import 走得到的全部分块
  const bootDyn = [];
  for (const i of main.metafile.inputs['src/app.js'].imports) if (i.kind === 'dynamic-import') bootDyn.push(unDyn(i.path));
  for (const [from, list] of Object.entries(BOOT_DYNAMIC)) {
    const real = new Set((main.metafile.inputs[from]?.imports ?? []).filter((i) => i.kind === 'dynamic-import').map((i) => unDyn(i.path)));
    for (const m of list) { if (!real.has(m)) throw new Error(`BOOT_DYNAMIC 过时了：${from} 里没有 import('${m}')`); bootDyn.push(m); }
  }
  const roots = [entry, ...bootDyn.map((m) => { if (!dynEntry.has(m)) throw new Error(`启动时的懒加载 ${m} 没有自己的分块`); return dynEntry.get(m); })];
  const preload = [...closure(roots, (o) => (outputs[o]?.imports ?? []).filter((i) => !empty.has(i.path)))].sort((a, b) => (a === entry ? -1 : b === entry ? 1 : byCodeUnit(a, b)));

  // ⑦ 落盘：删掉复制过来的 src/**/*.js，写合并产物、门面、原样文件；sourcemap 写到产物目录之外（不发布、不进离线缓存清单）
  for (const r of all) fs.rmSync(path.join(out, ...r.split('/')));
  (function prune(d) {   // 删空目录（src/ 下只剩 .js 的目录会空掉；之后写文件时按需重建）
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) prune(path.join(d, e.name));
    if (d !== path.join(out, 'src') && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
  })(path.join(out, 'src'));
  for (const [rel, text] of files) {
    const p = path.join(out, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
  }
  if (sourcemapDir) {
    // 同样的设置带 sourcemap 再跑一遍。两遍的代码逐字一样，只有文件名里的哈希不同（长度相同，行列号不受影响）：
    // 把哈希名都换成同一个占位、去掉对空分块的 import 和全部空白之后按内容配对，.map 改名成产物文件的名字。配不上（不唯一）就报错。
    const norm = (t) => t.replace(/\b[a-z0-9-]+-[A-Z0-9]{8}\.js\b/g, 'X.js').replace(/import"\.\/X\.js";/g, '').replace(/\s+/g, '');
    const byNorm = new Map();
    for (const rel of bundled) { const k = norm(files.get(rel)); byNorm.set(k, byNorm.has(k) ? null : rel); }
    const mapText = new Map(withMap.outputFiles.filter((f) => f.path.endsWith('.map')).map((f) => [f.path.slice(0, -4), f.text]));
    for (const f of withMap.outputFiles) {
      if (f.path.endsWith('.map') || !mapText.has(f.path)) continue;
      const target = byNorm.get(norm(f.text));
      if (target === undefined) continue;   // 空分块（产物里已去掉）
      if (target === null) throw new Error('sourcemap：有两个产物文件内容一样，配不上');
      const j = JSON.parse(mapText.get(f.path));
      j.file = path.posix.basename(target);
      maps.push([j.file + '.map', JSON.stringify(j)]);
    }
    if (maps.length !== bundled.length) throw new Error(`sourcemap：${bundled.length} 个产物文件只配上了 ${maps.length} 个`);
    fs.rmSync(sourcemapDir, { recursive: true, force: true });
    fs.mkdirSync(sourcemapDir, { recursive: true });
    for (const [name, text] of maps) fs.writeFileSync(path.join(sourcemapDir, name), text, 'utf8');
  }
  const size = (list) => list.reduce((a, r) => a + Buffer.byteLength(files.get(r)), 0);
  log(`合并：${all.length} 个模块 → ${bundled.length} 个文件（启动时 ${preload.length} 个，${(size(preload) / 1024).toFixed(0)} KB）；门面 ${facades.length} 个、原样（去注释）${raw.length} 个`);
  if (warnings.length) log(`esbuild 警告 ${warnings.length} 条：\n  ${warnings.join('\n  ')}`);
  return { entry, preload, bundled, facades, raw, warnings, sourcemaps: maps.map(([n]) => n) };
}
