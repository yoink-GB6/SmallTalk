// 桌宠素材包（2026-12-21，第一版）：校验和取帧。纯数据，不碰 DOM，Node 里也能跑（test/pet-pack.test.mjs）。
// 契约在 src/types.js 末尾「补记：桌宠」。
//
// 为什么单独一个纯模块：
//   · 自带的像素狐狸之后会被整套换掉（造型还没定），以后也可能让用户导入别的素材包，所以引擎不许写死尺寸 / 颜色 / 帧数，
//     一切从包里读；这里把「什么样的包能收」一次说清，引擎拿到的永远是校验过、形状固定的对象。
//   · 包是 JSON（以后可能来自别人分享），不可信：颜色只收 #rgb / #rrggbb / #rrggbbaa，帧数、尺寸都有上限，行宽不齐整个拒收（画出来会错位）。
//
// 包的样子（kind 'grid' = 字符格子）：
//   { format:'smalltalk-pet', version:1, id:'fox', name:'小狐狸', kind:'grid',
//     size:[宽, 高], palette:{ 字符: '#rrggbb' | null }, frames:{ 帧名: ['一行一个字符串', …] } }
//   '.' 永远是透明（palette 里写不写都一样）；palette 里值为 null 的字符也是透明。
//   kind 'images'（每帧一张图）不从这里进：parsePetPack 只收 grid，图片包走下面的 parseImagesPack（记录来自 zip / 格子图导入，见 src/pet-images.js）。

export const PET_FORMAT = 'smalltalk-pet';
export const PET_VERSION = 1;

/**
 * 约定的帧名（引擎认识的，格子包）。包里可以缺，缺了一律退回 idle；也可以多带别的名字（不认识的引擎不用，不算错）。
 * 第三步（2026-12-21）引擎加了走路 walk1 / walk2、下落 fall、吃 eat1 / eat2、戴耳机待机 music：导入 / 导出走 pet-store-format.js 时只留这张表里的名字，所以要列上
 */
export const PET_FRAME_NAMES = Object.freeze(['idle', 'blink', 'breath', 'tail1', 'tail2', 'ear', 'happy', 'startled', 'angry', 'sleep1', 'sleep2', 'held',
    'walk1', 'walk2', 'fall', 'eat1', 'eat2', 'music', 'climb1', 'climb2',   // climb1 / climb2：第六步扒墙（画的是扒在自己左手边的墙上）
    'news', 'wake', 'fidget1', 'fidget2',   // 第七步：来新消息、被弄醒、待着时的小动作（没有就照旧）
    // 第八步（退路表在 pet-acts.js PET_FRAME_ALIASES）：跑、匍匐爬、坐、坐在边缘晃腿、倒挂在顶边、跳、被扔出去、挣扎、摔一跤
    'run1', 'run2', 'creep1', 'creep2', 'sit', 'dangle1', 'dangle2', 'ceiling1', 'ceiling2', 'jump', 'thrown', 'struggle', 'trip',
    // 2026-12-22：sit1 / sit2 = 两种坐姿（有 sit 就只认 sit；每次坐下随机挑一种、坐着期间不换）
    'sit1', 'sit2',
    // 2026-12-22：back = 背过身（吃完之后背对着屏幕外的人；没有就借 sit，再没有就直接回 idle）
    'back',
    // 2026-12-22 晚：gnaw1 / gnaw2 = 啃脚下的图标 / 气泡（eat 只剩"吃自己的食物"）
    'gnaw1', 'gnaw2']);

/** 上限：防一个坏包把页面拖死（128×128 × 64 帧 ≈ 一百万格，画一帧仍很快） */
export const PET_MAX_SIDE = 128;
export const PET_MAX_FRAMES = 64;

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/**
 * 校验一个素材包（已经 JSON.parse 过的对象）。
 * @returns {{ok:true, pack:PetPack} | {ok:false, error:string}}
 *   PetPack = { id, name, kind:'grid', w, h, colors: Map<字符, [r,g,b,a]>, frames: Record<帧名, string[][]> }
 *   frames 里每帧是 h 行、每行 w 个字符（按 Unicode 字符切，不按 UTF-16）；colors 只放不透明的字符。
 */
export function parsePetPack(raw) {
    const bad = error => ({ ok: false, error });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('不是素材包（不是对象）');
    if (raw.format !== PET_FORMAT) return bad('不是 Juttu 的桌宠素材包（format 不对）');
    if (raw.version !== PET_VERSION) return bad(`素材包版本 ${String(raw.version)} 不认识`);
    if (raw.kind === 'images') return bad('这一版还不支持图片素材包（kind images）');
    if (raw.kind !== 'grid') return bad('素材包种类不认识（kind）');
    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return bad('素材包 id 不对（只能是 1–40 个字母、数字、_ 或 -）');
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 40) : '';
    if (!name) return bad('素材包没有名字');

    const size = raw.size;
    if (!Array.isArray(size) || size.length !== 2) return bad('size 要是 [宽, 高]');
    const [w, h] = size;
    for (const n of [w, h]) if (!Number.isInteger(n) || n < 1 || n > PET_MAX_SIDE) return bad(`size 的宽高要是 1–${PET_MAX_SIDE} 的整数`);

    const pal = raw.palette;
    if (!pal || typeof pal !== 'object' || Array.isArray(pal)) return bad('没有 palette');
    const colors = new Map();
    const known = new Set(['.']);   // '.' 永远认识、永远透明
    for (const [ch, v] of Object.entries(pal)) {
        if ([...ch].length !== 1) return bad(`palette 的键要是一个字符：${JSON.stringify(ch).slice(0, 20)}`);
        known.add(ch);
        if (v === null || ch === '.') continue;
        if (typeof v !== 'string' || !HEX.test(v)) return bad(`颜色要写成 #rgb / #rrggbb / #rrggbbaa：${JSON.stringify(v).slice(0, 20)}`);
        colors.set(ch, hexToRgba(v));
    }

    const fr = raw.frames;
    if (!fr || typeof fr !== 'object' || Array.isArray(fr)) return bad('没有 frames');
    const names = Object.keys(fr);
    if (names.length > PET_MAX_FRAMES) return bad(`帧太多（最多 ${PET_MAX_FRAMES}）`);
    if (!own(fr, 'idle')) return bad('至少要有 idle 这一帧');
    const frames = {};
    for (const fname of names) {
        if (!ID_RE.test(fname)) return bad(`帧名不对：${fname.slice(0, 20)}`);
        const rows = fr[fname];
        if (!Array.isArray(rows) || rows.length !== h) return bad(`帧 ${fname} 要有 ${h} 行`);
        const grid = [];
        for (let y = 0; y < h; y++) {
            if (typeof rows[y] !== 'string') return bad(`帧 ${fname} 第 ${y + 1} 行不是字符串`);
            const cells = [...rows[y]];
            if (cells.length !== w) return bad(`帧 ${fname} 第 ${y + 1} 行宽 ${cells.length}，应为 ${w}`);
            for (const c of cells) if (!known.has(c)) return bad(`帧 ${fname} 第 ${y + 1} 行有 palette 里没有的字符：${c}`);
            grid.push(cells);
        }
        frames[fname] = grid;
    }
    return { ok: true, pack: { id: raw.id, name, kind: 'grid', w, h, colors, frames } };
}

/** '#rgb' / '#rrggbb' / '#rrggbbaa' → [r, g, b, a]（0–255）。调用前已经用 HEX 校验过 */
export function hexToRgba(hex) {
    let s = hex.slice(1);
    if (s.length === 3) s = [...s].map(c => c + c).join('');
    const n = i => parseInt(s.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), s.length === 8 ? n(6) : 255];
}

/** 包里有没有这一帧（引擎用它决定要不要走某个小动作：比如没有 tail1 就不摆尾，免得白白停在 idle 上） */
export const hasPetFrame = (pack, name) => !!pack && own(pack.frames, name);

/** 取一帧的格子；缺了退回 idle（idle 一定在，parsePetPack 保证） */
export function petFrame(pack, name) {
    return hasPetFrame(pack, name) ? pack.frames[name] : pack.frames.idle;
}

// ───────────────────────────── 图片素材包（kind 'images'，2026-12-21 第三步）和两种包共用的读取接口 ─────────────────────────────
// 契约见 src/types.js 末尾「补记：桌宠图片包和语录」。图片包只从存储 / 备份里的记录来（导入走 zip，见 src/pet-images.js），
// 这里只管"记录 → 引擎用的包"和"按名字列出帧"（petFrames，纯数据）。引擎（pet.js frameSource）在它上面解码 / 画图、加别名退路，两种 kind 行为一致。
// 戴耳机不是配件，是普通的约定帧名 music（"戴着耳机待机"：放歌且待着时用，没有就照常 idle）。

/** 图片包里一张图：data URL（只收 webp / png 的 base64）+ 宽高（像素，≤ PET_IMG_SIDE） */
const PET_IMG_SRC_RE = /^data:image\/(?:webp|png);base64,[A-Za-z0-9+/]*={0,2}$/;
/** 存下来的图长边不超过这么多像素：桌宠显示只有约 64–96px（高分屏也就两三倍），又要进备份 / 镜像，没必要更大 */
export const PET_IMG_SIDE = 256;
/** 一张图的 data URL 最多多少字（256×256 的 png 最坏约 35 万字，留余量） */
export const PET_IMG_SRC_CHARS = 600_000;
const IMG_FRAME_RE = /^[a-z0-9_]{1,40}$/;

/** 一张图 {src, w, h} 合不合格（不合格 = null；合格返回只带这三个字段的新对象） */
export function cleanPetImage(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const { src, w, h } = v;
    if (typeof src !== 'string' || src.length > PET_IMG_SRC_CHARS || !PET_IMG_SRC_RE.test(src)) return null;
    for (const n of [w, h]) if (!Number.isInteger(n) || n < 1 || n > PET_IMG_SIDE) return null;
    return { src, w, h };
}

/**
 * 图片包的记录（已经过 pet-store-format.js normalizePetRecord）→ 引擎用的包。不合格 = {ok:false}。
 * PetImagesPack = { id, name, kind:'images', w, h（idle 第一张的宽高）, frames: Record<帧名, {src, w, h}[]>, faces?: 'right' }（faces 没有 = 素材朝左）
 * 没有 idle 帧：frames.idle 指向 neutral（酒馆立绘包的"平常"表情），再没有就指向第一个帧名的那几张（同一个数组，不多存）。
 */
export function parseImagesPack(rec) {
    const bad = error => ({ ok: false, error });
    if (!rec || typeof rec !== 'object' || rec.kind !== 'images') return bad('不是图片素材包');
    const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 40) : '';
    if (!name) return bad('素材包没有名字');
    if (!rec.frames || typeof rec.frames !== 'object' || Array.isArray(rec.frames)) return bad('没有 frames');
    const frames = {};
    for (const [k, list] of Object.entries(rec.frames)) {
        if (!IMG_FRAME_RE.test(k) || !Array.isArray(list)) continue;
        const imgs = list.map(cleanPetImage).filter(Boolean);
        if (imgs.length) frames[k] = imgs;
    }
    const names = Object.keys(frames);
    if (!names.length) return bad('素材包里没有图');
    if (!own(frames, 'idle')) frames.idle = frames.neutral ?? frames[names[0]];
    const first = frames.idle[0];
    const pack = { id: String(rec.id ?? ''), name, kind: 'images', w: first.w, h: first.h, frames };
    // 素材朝向（可选，2026-12-21 第四步）：素材里的脸朝哪边。只认 'right'；没写 / 别的值 = 'left'（引擎的默认）
    if (rec.faces === 'right') pack.faces = 'right';
    // 像素风（可选，同上）：导入时勾了「像素风」= true，引擎画它用 pixelated；没有 = 不是
    if (rec.pixel === true) pack.pixel = true;
    return { ok: true, pack };
}

/**
 * 一个名字对应的帧（两种包一样的接口）：PetFrame[] = [{ name, w, h, src? }]。没有 = []（不退回 idle：退不退由引擎定）。
 *   · 图片包：那个名字下的几张图，按导入时的序号排；每项带 src（data URL），name 就是传进来的名字。
 *   · 格子包：有这个名字就是一帧；没有但有 名字1、名字2……（自带狐狸的 sleep1 / sleep2、tail1 / tail2）就是这几帧（最多到 9）。
 *     格子帧没有 src，画法照旧：petFrameRgba(pack, frame.name)。
 * @param {Object|null} pack   parsePetPack / parseImagesPack 的 pack
 * @param {string} name
 */
export function petFrames(pack, name) {
    if (!pack || typeof name !== 'string') return [];
    if (pack.kind === 'images') return own(pack.frames, name) ? pack.frames[name].map(f => ({ name, w: f.w, h: f.h, src: f.src })) : [];
    if (own(pack.frames, name)) return [{ name, w: pack.w, h: pack.h }];
    const out = [];
    for (let i = 1; i <= 9; i++) if (own(pack.frames, name + i)) out.push({ name: name + i, w: pack.w, h: pack.h });
    return out;
}
/** 有没有这个名字的帧（含格子包的 名字1、名字2 写法）。和 hasPetFrame 的区别：hasPetFrame 只认原名，引擎现有的格子代码在用 */
export const petHasAnyFrame = (pack, name) => petFrames(pack, name).length > 0;

/**
 * 一帧的像素（RGBA 平铺，w*h*4 个字节），可以直接塞进 ImageData。缺帧退回 idle。
 * 不在 Node 里依赖 ImageData：返回 Uint8ClampedArray，调用方 new ImageData(data, w, h)。
 */
export function petFrameRgba(pack, name) {
    const grid = petFrame(pack, name);
    const out = new Uint8ClampedArray(pack.w * pack.h * 4);
    for (let y = 0; y < pack.h; y++) {
        const row = grid[y];
        for (let x = 0; x < pack.w; x++) {
            const c = pack.colors.get(row[x]);
            if (!c) continue;   // 透明：保持 0
            const i = (y * pack.w + x) * 4;
            out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2]; out[i + 3] = c[3];
        }
    }
    return out;
}
