// 由一张透明底的 PNG 原图生成全部图标：icons/ 下四张 PNG + 根目录的 favicon.svg。
//
// 用法：node scripts/make-icons.mjs <原图.png>
//   原图不进仓库（用户自己画的那片戴圣诞帽的锅包肉，2027-01-01 换上，之前是一颗流星），所以路径每次从命令行给。
//   要求：8 位 RGBA、非隔行的 PNG，透明底。主体在画面里的位置和留白无所谓——脚本自己量出不透明内容的外接框，
//   按它居中、按它缩放。
// 这是"换了图标才手动跑一次"的工具，不是构建步骤：生成的文件直接留在项目里随项目走，
// 打包（pack-web / pack-zip）只是原样拷贝它们。零 npm 依赖，所以用无头 Edge 截图来缩放和铺底。
//
// 五个产物为什么各不相同（第 4 个数 = 主体的外接框占边长的几成）：
//   icon-192.png / icon-512.png   透明底，主体占 94%。清单里 purpose 为 any：浏览器标签页、老一些的安卓启动画面按原样显示，
//                                 透明处透出后面的颜色，所以启动画面上只看到主体。
//   icon-maskable-512.png         整张铺满 BG、不透明，主体占 66%。purpose 为 maskable 的图安卓会裁成圆 / 圆角方，
//                                 只保证中间 80% 的圆内可见，所以四周要留安全区，底色必须铺满。
//                                 BG 和清单的 background_color 是同一个颜色：新版安卓的启动画面用的就是这张，
//                                 底和启动画面融在一起，看起来也只有主体。
//   apple-touch-icon.png          180x180，同样铺满 BG、不透明（iOS 会把透明处填成黑色，也自己裁圆角），主体占 80%。
//   favicon.svg                   浏览器标签页上的小图标。文件名和引用它的地方（index.html、打包白名单）都没动，
//                                 内容是一层 SVG 壳包着一张 96px 的透明底 PNG（data: 地址，SVG 当图片用时只许内嵌、不许外链）。
//
// ───────── 清单（manifest.webmanifest）为什么这么填（JSON 不能写注释，写在这里）─────────
//   name / short_name "Juttu"：和 <title>、顶栏品牌名一致。
//   display "standalone"：从主屏幕打开时没有浏览器地址栏，像独立应用。
//   start_url "." / scope "."：全部用相对路径，网页版可能挂在子路径（/仓库名/）下，写 "/" 会跑到站点根。
//   icons 的 src 同理是相对路径。
//   background_color #16171a：启动画面的底色，取深色主题 --bg（2027-01-01 用户定：以前是浅色的 #f4f2ee，晚上打开太亮）。
//     这一屏是浏览器画的，只能写死一个颜色，不跟主题和深浅色；用浅色的人会先暗一下再到欢迎页。
//   theme_color #16171a：页面还没加载时（启动画面那一屏）状态栏的颜色，和上面的 background_color 同色，免得深色启动画面顶上一条白边。
//     清单只能写一个 theme_color，没法跟随深色模式；页面打开后以 index.html 的 <meta name="theme-color"> 为准
//     （浅色 #ffffff / 深色 #1f2125 两条，用 media 区分，取顶栏 --panel 色），所以这里写什么不影响加载完之后。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'icons');
const BG = '#16171a'; // 和 manifest.webmanifest 的 background_color 保持一致（理由见上）
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
if (!EDGE) { console.error('找不到 Edge（msedge.exe）'); process.exit(1); }
const SRC = process.argv[2];
if (!SRC || !fs.existsSync(SRC)) { console.error('用法：node scripts/make-icons.mjs <原图.png>（透明底的 PNG）'); process.exit(1); }

/**
 * 量出原图里不透明内容的外接框。只认 8 位 RGBA、非隔行的 PNG（画图软件导出透明底 PNG 的默认格式）。
 * 做法：把 IDAT 解压，按 PNG 的五种行滤镜还原出每个像素，再扫一遍透明度。
 */
function contentBox(file) {
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 1, 4) !== 'PNG') throw new Error('原图不是 PNG');
  const W = b.readUInt32BE(16), H = b.readUInt32BE(20);
  if (b[24] !== 8 || b[25] !== 6 || b[28] !== 0) throw new Error('原图要是 8 位 RGBA、非隔行的 PNG（透明底）');
  const idat = [];
  for (let p = 8; p < b.length;) {
    const len = b.readUInt32BE(p);
    if (b.toString('latin1', p + 4, p + 8) === 'IDAT') idat.push(b.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = W * 4;
  const px = Buffer.alloc(stride * H);
  for (let y = 0; y < H; y++) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = px.subarray(y * stride, (y + 1) * stride);
    const prev = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? cur[i - 4] : 0, up = prev ? prev[i] : 0, upLeft = prev && i >= 4 ? prev[i - 4] : 0;
      let v = src[i];
      if (filter === 1) v += left;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (left + up) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(up - upLeft), pb = Math.abs(left - upLeft), pc = Math.abs(left + up - 2 * upLeft);
        v += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      cur[i] = v & 255;
    }
  }
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (px[(y * W + x) * 4 + 3] <= 16) continue; // 几乎全透明的毛边不算内容
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) throw new Error('原图是全透明的');
  return { W, H, x0, y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

const box = contentBox(SRC);
console.log(`原图 ${box.W}x${box.H}，内容 ${box.w}x${box.h}`);

// [文件名, 边长, 底色（null = 透明）, 主体外接框的长边占边长的几成]
const JOBS = [
  ['icon-192.png', 192, null, 0.94],
  ['icon-512.png', 512, null, 0.94],
  ['icon-maskable-512.png', 512, BG, 0.66],
  ['apple-touch-icon.png', 180, BG, 0.80],
  ['favicon-96.png', 96, null, 0.98], // 只是中间产物：下面包进 favicon.svg，不留在 icons/ 里
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smalltalk-icons-'));
try {
  fs.mkdirSync(OUT, { recursive: true });
  fs.copyFileSync(SRC, path.join(tmp, 'src.png')); // 拷到临时目录用相对地址引用，原图路径里有空格 / 中文也不怕
  for (const [name, size, bg, share] of JOBS) {
    // 整张原图等比缩放 k 倍，再挪到"内容外接框的中心 = 画面中心"
    const k = (size * share) / Math.max(box.w, box.h);
    const left = size / 2 - (box.x0 + box.w / 2) * k, top = size / 2 - (box.y0 + box.h / 2) * k;
    const html = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;padding:0;overflow:hidden;background:${bg || 'transparent'}}
body{width:${size}px;height:${size}px;position:relative}
img{position:absolute;left:${left}px;top:${top}px;width:${box.W * k}px;height:${box.H * k}px}
</style><img src="src.png">`;
    const page = path.join(tmp, name + '.html');
    fs.writeFileSync(page, html);
    const favicon = name === 'favicon-96.png';
    const out = path.join(favicon ? tmp : OUT, name);
    // 老式无头模式（--headless）截图时 --window-size 就是输出尺寸，透明底也认 --default-background-color
    const r = spawnSync(EDGE, ['--headless', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${path.join(tmp, 'profile')}`,
      '--default-background-color=00000000', `--window-size=${size},${size}`, `--screenshot=${out}`, 'file:///' + page.replace(/\\/g, '/')],
      { stdio: 'ignore', timeout: 60000 });
    if (r.status !== 0 || !fs.existsSync(out)) { console.error('出图失败：' + name); process.exitCode = 1; continue; }
    const b = fs.readFileSync(out);
    console.log(`${name}  ${b.readUInt32BE(16)}x${b.readUInt32BE(20)}  colorType=${b[25]}  ${b.length} 字节`);
    if (favicon) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">
<!-- 由 scripts/make-icons.mjs 生成，别手改：一层 SVG 壳包着 ${size}px 的透明底 PNG（图标是一片戴圣诞帽的锅包肉）。 -->
<image width="${size}" height="${size}" href="data:image/png;base64,${b.toString('base64')}"/>
</svg>
`;
      fs.writeFileSync(path.join(ROOT, 'favicon.svg'), svg);
      console.log(`favicon.svg  ${svg.length} 字`);
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
