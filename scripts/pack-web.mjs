// 打包脚本：把 SmallTalk 做成"纯静态网页"，可以原样上传到 Cloudflare Pages / GitHub Pages 这类静态托管。
// 用法：node scripts/pack-web.mjs                 产物：dist/web/（一个目录，不压缩）
//       node scripts/pack-web.mjs --out <目录>    产物放到别处（必须仍在 dist/ 里；浏览器测试用它打两个不同的包）
//       node scripts/pack-web.mjs --no-bundle     退回 2026-12-12 之前的打法：src/ 原样复制、不合并不去注释（环境变量 SMALLTALK_NO_BUNDLE=1 同效，
//                                                 出问题时 Cloudflare 后台加这个环境变量就能一行回退）
//       node scripts/pack-web.mjs --sourcemap     另外生成 sourcemap，写到 <产物目录>-sourcemaps/（不在产物里、不发布、不进离线缓存；
//                                                 SMALLTALK_SOURCEMAP=1 同效）。线上报错的行列号要对回源码时，在同一个提交上本地带它重打一次即可（产物是确定的）
//       环境变量 SMALLTALK_BUNDLE=require         合并失败时直接报错退出（默认是打出醒目警告、退回不合并的打法，保证总能发布出一个能用的版本）
// 这个脚本【只在本地生成目录】：不上传、不调用任何部署命令。发布是对外的动作，每次都要用户自己决定。
//
// 网页版和压缩包版是同一份页面代码。差别只在"谁去请求模型、key 放哪"：
//   压缩包版：页面 → 本地 server.mjs（/api/...）→ 上游接口，key 在服务端；
//   网页版：  没有 /api，页面自己请求上游接口，接口列表和 key 存在浏览器的 IndexedDB 里。
// 页面启动时探一次 /api/health 自己判断是哪种（见 src/llm.js 文件头），所以这里不用改任何代码，只是挑文件。
//
// 打包就五步：
//   1. 按白名单挑出页面需要的文件（和压缩包版共用 pack-common.mjs 里的白名单，只是不要本地服务那部分）；
//   2. 写一个 _headers 文件（Cloudflare Pages 的响应头配置），让前端卡 iframe 能加载图标字体；
//   3. 合并 + 去注释 src/ 下的模块（scripts/bundle-web.mjs，用 esbuild；--no-bundle 时跳过，改成给原样的模块列 modulepreload）；
//   4. 生成离线缓存脚本 sw.js（"添加到主屏幕"后断网也能打开；清单和版本号由产物内容算出，见 sw-build.mjs）；
//   5. 检查一遍：产物里不能有服务端代码、测试、用户的卡和预设、说明文档。
//
// 关于 CSP（内容安全策略）：先【不加】。前端卡会从任意 CDN 加载脚本，而 srcdoc iframe 继承父页面的 CSP，
// 贸然加一条会把很多卡弄坏。以后要加，得先想清楚怎么给卡单独放行。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, DIST, PAGE_FILES, PAGE_DIRS, assertInsideDist, copyWhitelist, countFiles } from './pack-common.mjs';
import { writeSw } from './sw-build.mjs';
import { loadEsbuild, bundleWeb, BUNDLE_DIR } from './bundle-web.mjs';

// 输出目录：默认 dist/web；--out 可以换（相对当前目录解析）。下面第 1 步会先断言它在 dist/ 里再清空
const outArg = process.argv.indexOf('--out');
if (outArg !== -1 && !process.argv[outArg + 1]) throw new Error('--out 后面要跟一个目录');
const OUT = outArg === -1 ? path.join(DIST, 'web') : path.resolve(process.argv[outArg + 1]);
const NO_BUNDLE = process.argv.includes('--no-bundle') || process.env.SMALLTALK_NO_BUNDLE === '1';
const REQUIRE_BUNDLE = process.env.SMALLTALK_BUNDLE === 'require';
const SOURCEMAP_DIR = (process.argv.includes('--sourcemap') || process.env.SMALLTALK_SOURCEMAP === '1') ? OUT + '-sourcemaps' : null;
if (SOURCEMAP_DIR) assertInsideDist(SOURCEMAP_DIR);

// 给用户看的版本号（手机 Settings →「关于 Juttu」那一行）：「提交日期 · 7 位短哈希」，如 2026.12.15 · 830597f。
// 先问 git（本地打包、Cloudflare 的构建机都有仓库）；git 用不了就用 Cloudflare 给的环境变量 CF_PAGES_COMMIT_SHA + 构建当天的日期；
// 都没有就返回 null，页面里不写这个 meta（界面按"本地版"处理，不出检查按钮）。
function versionLabel() {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cd|%h', '--date=format:%Y.%m.%d'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = /^(\d{4}\.\d{2}\.\d{2})\|([0-9a-f]{7,})$/.exec(out);
    if (m) return `${m[1]} · ${m[2].slice(0, 7)}`;
  } catch { /* git 不可用：看环境变量 */ }
  const sha = (process.env.CF_PAGES_COMMIT_SHA || '').trim();
  if (/^[0-9a-f]{7,}$/i.test(sha)) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} · ${sha.slice(0, 7).toLowerCase()}`;
  }
  return null;
}
const VERSION_META = versionLabel() ? [`<meta name="juttu-version" content="${versionLabel()}">`] : [];

// 第 1 步：清空并重建 dist/web（先断言它确实在 dist/ 里，再删）
fs.mkdirSync(DIST, { recursive: true });
assertInsideDist(OUT);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// 第 2 步：按白名单复制。目录里的 .md 一律不要（只有 vendor/README.md 例外：它记着第三方库的来源和许可证，随库一起发布）。
copyWhitelist(OUT, {
  files: PAGE_FILES,
  dirs: PAGE_DIRS,
  filter: (rel) => !rel.toLowerCase().endsWith('.md') || rel === 'vendor/README.md' || rel === 'themes/theme-ai-prompt.md',   // 后者：「获取更多主题」弹窗里「复制 / 展开」要 fetch 的给 AI 的主题提示词
});

// 通行密钥（WebAuthn + PRF）探测用的试验页：自包含、不读写应用数据，只在网页版里发布（压缩包版不带）。
// 放在 sw.js 清单生成之前复制，所以它也会进离线缓存清单（不改离线缓存脚本本身）。
fs.copyFileSync(path.join(ROOT, 'passkey-probe.html'), path.join(OUT, 'passkey-probe.html'));

// 第 3 步：_headers（Cloudflare Pages 的格式：一行路径，下面缩进的若干行"头: 值"）。
// 为什么要它：前端卡跑在 sandbox iframe 里（没有 allow-same-origin），origin 是 null。Font Awesome 的 @font-face
// 按跨源规则加载字体，响应里没有 Access-Control-Allow-Origin 时浏览器不肯用，图标就成了方块。
// 本地版是 server.mjs 给 vendor/ 下的字体开的例外（isVendorFont）；网页版没有服务端，就靠托管平台加这个头。
// 只放字体所在的目录：这些是公开的开源字体（SIL OFL），谁读到都无所谓。页面源码和别的文件不加这个头。
// 注意：GitHub Pages 不认 _headers（不能自定义响应头），挂在那上面时图标字体会加载失败，其它功能不受影响。
const headers = [
  '# Cloudflare Pages 的响应头配置（由 scripts/pack-web.mjs 生成，别手改）。GitHub Pages 不认这个文件。',
  '# 前端卡 iframe 的 origin 是 null，图标字体按跨源规则加载，需要这个头。',
  '/vendor/font-awesome/6.7.2/webfonts/*',
  '  Access-Control-Allow-Origin: *',
  '# 离线缓存脚本：每次都让浏览器回来问一声有没有新版（不然平台的默认缓存可能让"有新版本"晚很久才出现）。',
  '/sw.js',
  '  Cache-Control: no-cache',
  '',
].join('\n');
fs.writeFileSync(path.join(OUT, '_headers'), headers, 'utf8');

// 第 3 步：合并 + 去注释（scripts/bundle-web.mjs 文件头有全部理由和产物的样子）。
// 失败时（esbuild 装不上、某项核对没过）：默认打出醒目警告，把 src/ 重新原样复制一遍，走下面的旧打法——宁可慢，也要发布出一个能用的版本；
// SMALLTALK_BUNDLE=require 时直接失败（测试用它保证真的合并了）。
let mode = NO_BUNDLE ? 'legacy' : 'bundle';
if (mode === 'bundle') {
  try {
    const r = await bundleWeb({ out: OUT, esbuild: loadEsbuild(), sourcemapDir: SOURCEMAP_DIR });
    const idxPath = path.join(OUT, 'index.html');
    const html = fs.readFileSync(idxPath, 'utf8');
    const nl = html.includes('\r\n') ? '\r\n' : '\n';
    const TAG = '<script type="module" src="src/app.js"></script>';
    if (html.split(TAG).length !== 2) throw new Error(`index.html 里要正好有一处 ${TAG}`);
    if (!html.includes('</head>')) throw new Error('index.html 里没有 </head>');
    // 入口改指向合并后的文件；启动路径上的几个文件列进 modulepreload（理由同下面旧打法那段：网慢时别让浏览器一层层发现依赖）
    const links = [`<!-- 由 scripts/pack-web.mjs 生成：合并后启动时要加载的 ${r.preload.length} 个文件（入口 + 分块），让浏览器一开始就并行去取 -->`,
      '<meta name="juttu-build" content="bundle">', ...VERSION_META,
      ...r.preload.map((rel) => `<link rel="modulepreload" href="${rel}">`)].join(nl);
    fs.writeFileSync(idxPath, html.replace(TAG, `<script type="module" src="${r.entry}"></script>`).replace('</head>', links + nl + '</head>'), 'utf8');
  } catch (e) {
    if (REQUIRE_BUNDLE) throw e;
    const bar = '!'.repeat(78);
    console.error(`\n${bar}\n!! 合并 + 去注释失败，退回不合并的打法（产物能用，只是打开慢一些）。原因：\n!! ${String(e?.stack || e).split('\n').join('\n!! ')}\n${bar}\n`);
    fs.rmSync(path.join(OUT, 'src'), { recursive: true, force: true });
    copyWhitelist(OUT, { files: [], dirs: ['src'], filter: (rel) => !rel.toLowerCase().endsWith('.md') });
    const idxPath = path.join(OUT, 'index.html');
    fs.copyFileSync(path.join(ROOT, 'index.html'), idxPath);
    mode = 'legacy';
  }
}
if (mode === 'bundle') {
  // 合并产物的文件名都带内容哈希、内容永远不变：没有离线缓存的浏览器（Via 这类 WebView、第一次打开）可以放心长期缓存。
  // 入口 index.html、门面、sw.js 不在这条规则里（名字固定，照平台默认每次回来确认）。sw.js 安装时用 cache: 'reload'，不受这个头影响
  fs.appendFileSync(path.join(OUT, '_headers'), [
    '# 合并产物（scripts/bundle-web.mjs）：文件名带内容哈希，内容变了名字就变',
    `/${BUNDLE_DIR}/*`,
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
  ].join('\n'), 'utf8');
}

// 第 3 步之二（只在不合并的旧打法里）：给产物的 index.html 加 <link rel="modulepreload">（2026-12-11，docs/perf-notes-20261211.md 第 5 节 ⑨）。
// 为什么：页面有两百多个 ES 模块、静态 import 最深 7 层。没命中离线缓存时（第一次打开、刚发新版、清过缓存、Via 这类没有 Service Worker 的 WebView）
// 浏览器只能取到一层、解析完才知道下一层要什么，网慢时就是 7 个来回叠起来（模拟 4G 冷启动约 9 秒，3G 约 30 秒）。
// 在 <head> 里把整张依赖图一次列出来，浏览器一开始就并行去取，瀑布压成一层。命中离线缓存时这些请求也由 sw.js 回答，几乎没有代价。
// 列哪些：从入口 src/app.js 顺着【静态】import / export…from 走出来的全部模块，加上 app.js 里写死字符串的动态 import()（启动时一定会加载）各自的静态依赖图。
// 不列：vendor/ 的库（前端卡 iframe 里用的，页面自己不当模块加载）、别处的懒加载模块。只改打包产物，根目录的 index.html 不动（本地版不受影响）。
// 必须在生成 sw.js 之前做：离线缓存的版本号是产物内容的哈希，改过的 index.html 要算进去。
function moduleGraph(entries) {
  const seen = new Set();
  const stack = [...entries];
  // 行首的 import … from '…' / export … from '…' / import '…'（多行的 import { … } from 也认：[\s\S]*? 跨行，到第一个 from '…' 为止）；
  // 注释里的 import 字样不在行首（前面有 // 或 *），不会被认成依赖
  const STATIC = /^[ \t]*(?:import|export)\b(?:[^'"`;()]*?\bfrom\b)?\s*(['"])([^'"\n]+)\1/gm;
  while (stack.length) {
    const rel = stack.pop();
    if (seen.has(rel)) continue;
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) throw new Error(`modulepreload：找不到模块 ${rel}`);
    seen.add(rel);
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(STATIC)) {
      const spec = m[2];
      if (!spec.startsWith('.')) continue;   // 页面里只有相对路径的 import；别的（没有）不管
      stack.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)));
    }
  }
  return seen;
}
if (mode === 'legacy') {
  const entry = 'src/app.js';
  const appSrc = fs.readFileSync(path.join(ROOT, entry), 'utf8');
  const dyn = [...appSrc.matchAll(/\bimport\(\s*(['"])(\.[^'"\n]+)\1\s*\)/g)].map(m => path.posix.normalize(path.posix.join('src', m[2])));
  const mods = [...moduleGraph([entry, ...dyn])].sort();
  for (const rel of mods) {
    if (!fs.existsSync(path.join(OUT, rel))) throw new Error(`modulepreload：${rel} 不在产物里（白名单漏了？）`);
  }
  const idxPath = path.join(OUT, 'index.html');
  const html = fs.readFileSync(idxPath, 'utf8');
  const nl = html.includes('\r\n') ? '\r\n' : '\n';
  if (!html.includes('</head>')) throw new Error('modulepreload：index.html 里没有 </head>');
  const links = [`<!-- 由 scripts/pack-web.mjs 生成：页面会加载的全部 ES 模块（${mods.length} 个），让浏览器一开始就并行去取（理由见 pack-web.mjs） -->`,
    '<meta name="juttu-build" content="legacy">', ...VERSION_META,
    ...mods.map(rel => `<link rel="modulepreload" href="${rel}">`)].join(nl);
  fs.writeFileSync(idxPath, html.replace('</head>', links + nl + '</head>'), 'utf8');
  console.log(`modulepreload：${mods.length} 个模块`);
}

// 第 3 步半：离线缓存脚本。必须在复制完、写完 _headers 之后做：清单就是此刻产物目录里的全部文件（不含 _headers 和 sw.js 自己），
// 版本号是这些文件内容的哈希。源码在 scripts/sw-template.js；项目根目录不放 sw.js，所以本地版永远装不上它。
const sw = writeSw(OUT);

// 第 4 步：检查。白名单已经挡住了绝大多数东西，这里再兜一层：万一以后有人往 src/ 里放了不该发布的东西，宁可打包失败。
const bad = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const rel = path.relative(OUT, p).split(path.sep).join('/');
    if (e.isDirectory()) {
      if (['server', 'test', 'browser-tests', 'test-char-preset', 'scripts', 'node_modules', '.git'].includes(e.name)) bad.push(rel + '/');
      walk(p);
    } else if (/^server\.m?js$/.test(e.name) || e.name === 'node.exe' || (rel.toLowerCase().endsWith('.md') && rel !== 'vendor/README.md' && rel !== 'changelog.md' && rel !== 'themes/theme-ai-prompt.md')) {   // changelog.md 是「关于 Juttu」页要 fetch 的更新日志，唯一允许发布的根目录 .md
      bad.push(rel);
    }
  }
})(OUT);
if (bad.length) throw new Error(`产物里出现了不该发布的文件：${bad.join('、')}`);
if (!fs.existsSync(path.join(OUT, 'sw.js')) || !sw.files.includes('index.html')) throw new Error('离线缓存脚本没生成，或清单里没有 index.html');
if (!sw.files.includes('changelog.md')) throw new Error('离线缓存清单里没有 changelog.md（「关于 Juttu」页的更新日志离线时要靠它）');
if (!sw.files.includes('themes/theme-ai-prompt.md')) throw new Error('离线缓存清单里没有 themes/theme-ai-prompt.md（「获取更多主题」弹窗的主题提示词离线时要靠它）');
// 说明书卡（src/ui/guide-card.js 启动时 fetch 这两个文件；离线时只能靠离线缓存回答）：presets/ 整个目录在白名单里，这里只是确认它们真的进了清单
for (const f of ['presets/guide-card.json', 'presets/guide-card-avatar.jpg']) {
  if (!sw.files.includes(f)) throw new Error(`离线缓存清单里没有说明书卡的文件：${f}`);
}

// 第 5 步：汇报
console.log(`已生成：${OUT}（${mode === 'bundle' ? '合并 + 去注释' : '不合并：src/ 原样复制'}）`);
if (SOURCEMAP_DIR && mode === 'bundle') console.log(`sourcemap：${SOURCEMAP_DIR}（不在产物里）`);
console.log(`包含文件数：${countFiles(OUT)}`);
console.log(`离线缓存：版本 ${sw.version}，清单 ${sw.files.length} 个文件`);
console.log('这只是本地目录，没有上传到任何地方。');
