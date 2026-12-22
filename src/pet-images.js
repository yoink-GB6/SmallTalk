// 桌宠图片素材包（kind 'images'，2026-12-21 第三步）：纯函数——zip 里的文件名怎么认成帧、图片头里读宽高、上限、清单文件 pet.json、
// 记录的清洗和导出时的文件名。不碰 DOM、不碰存储，单元测试直接跑（test/pet-images.test.mjs）。
// 解码 / 缩小 / 编码（要 canvas）在 src/ui/phone/pet/pet-images-ui.js；契约见 src/types.js 末尾「补记：桌宠图片包和语录」。
//
// 导入的文件是一个 zip，里面是散的图片，可以没有清单：
//   · 文件名（去掉扩展名、转小写）= 帧名，可带后缀表示多帧：idle.png、idle-1.png、idle-2.png、walk.1.png……
//     规则照酒馆角色表情扩展（src/endpoints/sprites.js：label = 文件名里第一个 - 或 . 之前的部分，joy.png / joy-1.png / joy.expressive.png 都是 joy），
//     所以酒馆的立绘包（平铺 joy.png、neutral.png……）原样能进；帧名不限在约定名单里，任何合法的名字都收成一帧，由引擎决定用不用。
//   · 同一个名字的几张：没后缀的在最前，数字后缀按数字排，别的后缀按字母排。
//   · 戴耳机就是普通的帧名 music（"戴着耳机待机"），没有配件这回事。
//   · 认 png / webp / jpg（动态 webp 只取第一帧：浏览器 createImageBitmap 就是这么解的）；gif 不收（算"没要的文件"，见 IMG_EXT）。
//   · 图片在顶层或同一个子文件夹里；__MACOSX/、点开头的文件不看。图分在好几个文件夹里又没有 pet.json → 拒收（说清楚）。
//   · Juttu 自己导出的图片包多一个 pet.json（名字、头的位置、语录）；有它就认它（见 parsePetManifest）。
// 上限（PET_IMG_LIMITS，超了整包拒收并说原因）：图的张数、单个文件字节、解开总字节、单张原图像素（先读文件头里的宽高：
// 超过绝对上限的不解码，防"小文件声称几万像素"；只是偏大的解码时缩小再用，不拒收）。

import { PET_FORMAT, PET_VERSION, PET_IMG_SIDE, cleanPetImage } from './pet-pack.js';

/** 约定的帧名（写给画素材的人看；引擎认的以引擎为准）。存记录时按这个顺序排在前面，别的名字按字母排在后面。
 *  music = 戴着耳机待机（放歌且待着时用，没有就 idle） */
export const PET_IMAGE_FRAME_NAMES = Object.freeze(['idle', 'walk', 'sleep', 'eat', 'happy', 'held', 'fall', 'startled', 'angry', 'blink', 'breath', 'music', 'climb',
    'news', 'wake', 'fidget', 'run', 'creep', 'sit', 'dangle', 'ceiling', 'jump', 'thrown', 'struggle', 'trip',
    'back',     // 2026-12-22：吃完背过身
    'gnaw']);   // 2026-12-22 晚：啃脚下的图标 / 气泡（eat 只剩"吃自己的食物"）
/** 帧名 → 界面上显示的动作名（只此一处：新增表单、切分弹框的下拉、核对页、「添加图片」都读它）。叫法和用户的说明 docs/pet-vinegar.md「格子对应」一致，
 *  改一边要改另一边。climb（第六步）：扒在自己左手边的墙上（素材朝右的包反过来）；可选，有就优先用它，没有就把 creep 转过来画（pet-acts.js PET_CRAWL_ART）。
 *  news / wake / fidget（第七步）：来新消息、被弄醒、待着时偶尔的小动作（没有就照旧：startled / startled / 不做） */
export const PET_FRAME_LABELS = Object.freeze({ idle: '待着', walk: '走路', sleep: '睡觉', eat: '吃', happy: '开心', held: '被拎起', fall: '下落',
    startled: '吓一跳', angry: '生气', blink: '眨眼', breath: '呼吸', music: '听歌', climb: '扒墙', news: '来消息', wake: '被弄醒', fidget: '小动作',
    // 第八步
    run: '跑', creep: '匍匐爬', sit: '坐下', dangle: '晃腿', ceiling: '倒挂在顶边', jump: '跳', thrown: '被扔出去', struggle: '挣扎', trip: '摔一跤',
    back: '背过身', gnaw: '啃' });
/**
 * 一帧的名字：「走路 2」；这个动作只有一帧就不带序号。表里没有的帧名（酒馆立绘包的 joy 之类）= 显示帧名本身。
 * @param {string} label  @param {number} idx 从 0 数  @param {number} total 这个动作一共几帧（含还空着的位置）
 */
export function petFrameTitle(label, idx, total) {
    const name = Object.hasOwn(PET_FRAME_LABELS, label) ? PET_FRAME_LABELS[label] : label;
    return total > 1 ? `${name} ${idx + 1}` : name;
}
/**
 * 标准格子图（2026-12-21，用户定的）：拿固定的提示词让 AI 出图，每张几列几行、每格画什么是定死的（从左到右、从上到下）。
 * 多图切分弹框里每张图选「这是哪一张」= 行列和每格的动作按这里自动填好（格子的下拉照旧能改）；「自己选」（id ''）= 行列、每格都自己来。
 * 契约 types.js「补记：标准格子图和 Shimeji 素材」照抄这张表。
 */
// 2026-12-22 最终安排（用户确认，取代之前各版）：原则是"会连着播的几格必须在同一张图里"（跨图出的帧容易对不上）——
//   待机那张里有 眨眼、两格小动作（抬 / 放）、两格睡觉（呼吸）；移动那张三格走路 + 两格匍匐爬 + 跳；进阶那张有两格晃腿、两格扒墙。
//   扒墙 climb 放在可选的进阶里：有就优先用；没画进阶，墙上、天花板上就把移动那张的匍匐爬转过来画（types.js「补记：进阶格子图加回 climb」）。
//   不再有 1×2 / 1×3 的「小动作」预设，也不再按宽高比自动认预设。
export const PET_SHEET_PRESETS = Object.freeze([
    { id: 'base', label: '待机', rows: 2, cols: 3, cells: Object.freeze(['idle', 'blink', 'fidget', 'fidget', 'sleep', 'sleep']) },
    { id: 'move', label: '移动', rows: 2, cols: 3, cells: Object.freeze(['walk', 'walk', 'walk', 'creep', 'creep', 'jump']) },
    { id: 'react', label: '反应', rows: 2, cols: 3, cells: Object.freeze(['happy', 'held', 'fall', 'startled', 'angry', 'wake']) },
    // 2026-12-22 晚：吃（自己的食物，「吃什么」摇完后）和啃（脚下的图标 / 气泡）分成两个动作，各两格；trip、struggle、thrown 不在标准图里了（帧名和退路保留）
    { id: 'play', label: '互动', rows: 2, cols: 3, cells: Object.freeze(['eat', 'eat', 'gnaw', 'gnaw', 'music', 'news']) },
    { id: 'extra', label: '进阶', rows: 2, cols: 3, cells: Object.freeze(['sit', 'back', 'dangle', 'dangle', 'climb', 'climb']) },
].map(p => Object.freeze(p)));

/**
 * 每张图「这是哪一张」的默认值（预设 id，'' = 自己选）。
 *   切分弹框（have 不给）：依次 待机 / 移动 / 反应 / 互动 / 进阶，第 6 张起自己选；
 *   给已有的桌宠「添加整张格子图」（have = 它已有的动作名）：第 1 张 = 表里第一个"这只还没有它的首个动作"的预设，后面的图顺着表往下排；都有了 = ''。
 * @param {number} n  几张图
 * @param {string[]|null} [have]
 * @returns {string[]}
 */
export function defaultSheetPresets(n, have = null) {
    let start = 0;
    if (have) {
        const got = new Set(have);
        start = PET_SHEET_PRESETS.findIndex(p => !got.has(p.cells[0]));
        if (start < 0) start = PET_SHEET_PRESETS.length;
    }
    return Array.from({ length: n }, (_, i) => PET_SHEET_PRESETS[start + i]?.id ?? '');
}

/**
 * Shimeji-ee 的素材（2026-12-21，用户定的）：一组 shime1.png … shime46.png（128×128、透明底、默认面朝左、脚底在画布底边中点）。
 * 一批图的文件名全是 shime<数字> 时，不弹切分 / 选动作的框，按这张固定表直接导成一只图片桌宠（编号 = shime 后面的数字，按这个顺序排成几帧）。
 * 表里没写的编号（7–10、30、34–46 等）不用；缺的编号就少那一帧（一个动作的帧都缺了 = 没有这个动作）；连 shime1 都没有 = 拒收。
 * 这些图不裁边、不居中、不抠背景，原样存（本来就对齐好了）；同一张图被几个动作用到，每个动作各存一份。
 */
export const PET_SHIMEJI_MAP = Object.freeze({
    idle: [1], walk: [1, 2, 1, 3], fall: [4], held: [5], struggle: [5, 6], sit: [11], climb: [12, 13, 14], trip: [19, 18, 20],
    creep: [20, 21], sleep: [21], jump: [22], ceiling: [23, 24, 25], fidget: [26, 15, 27, 16, 28, 17, 29], dangle: [31, 32, 31, 33],
});
const SHIME_RE = /^shime(\d{1,3})\.(png|webp)$/i;
/** 一个文件名（只看最后一段）是 shime<数字>.png → 那个数字；不是 = null */
export function shimejiNumber(fileName) {
    const base = String(fileName ?? '').replace(/\\/g, '/').split('/').pop();
    const m = SHIME_RE.exec(base);
    return m ? Number(m[1]) : null;
}
/**
 * 一批图片的文件名 → Shimeji 的导入计划。不是全都 shime<数字>（或一张都没有）= null（照常走别的路）；
 * 全是但没有 shime1 = {error}；否则 {frames: [{label, n}]}（按 PET_SHIMEJI_MAP 的顺序，缺的编号跳过）。
 * @param {string[]} names
 */
export function planShimeji(names) {
    if (!Array.isArray(names) || !names.length) return null;
    const have = new Set();
    for (const n of names) { const k = shimejiNumber(n); if (k === null) return null; have.add(k); }
    if (!have.has(1)) return { error: '这像是一套 Shimeji 素材，但没有 shime1.png（站着的那张），导不了' };
    const frames = [];
    for (const [label, list] of Object.entries(PET_SHIMEJI_MAP)) for (const n of list) if (have.has(n)) frames.push({ label, n });
    return { frames };
}

/** 清单文件的名字（Juttu 导出的图片包里有它） */
export const PET_MANIFEST_NAME = 'pet.json';

export const PET_IMG_LIMITS = Object.freeze({
    images: 64,                        // 一包最多几张图（身体帧 + 配件）
    zipEntries: 300,                   // zip 里最多几个条目（含不是图的）
    fileBytes: 8 * 1024 * 1024,        // zip 里单张图解开后（Shimeji 散图也用它）
    uploadBytes: 30 * 1024 * 1024,     // 直接选的图片文件（表单上传 / 导入文件 / 添加图片）：AI 出的格子图常有十几 MB，超过才拒收
    totalBytes: 32 * 1024 * 1024,      // 所有图解开后加起来
    srcPixels: 4096 * 4096,            // 单张原图解码出来最多多少像素：超了不拒收，解码时按比例缩到这以内（shrinkTarget）
    srcSide: 8192,                     // 同上，宽或高
    hardPixels: 200_000_000,           // 绝对上限：超过直接拒收、不解码（解码时缩小也要先把原图读进内存，再大会卡死页面）
    hardSide: 20000,                   // 同上，宽或高
    // zip 里的单张（含 Shimeji 散图）更严：超过就拒收、不缩。纯色的 14000×14000 压完只有二十几 KB，一个包塞 64 张也不会碰到字节上限，
    //   可每张解码都要先展开近 2 亿像素；散图是一帧一张，正经素材没有这么大的。直接选的大图是用户自己的格子图，照旧自动缩小
    zipPixels: 4096 * 4096,
    zipSide: 8192,
    zipWorkSide: 512,                  // zip 散图解码时就缩到长边这么多：一包的位图要一起留到用户答完「去掉背景色」，64 张也就约 64 MB。存下来只有 256、抠背景也在 512 上算（PET_KEY_LIMITS.workSide），不损失什么
    openPixels: 6 * 4096 * 4096,       // 一次选好几张格子图时，同时开着的位图加起来最多多少像素（约 400 MB；标准格子图一套五张、每张都顶到上限也放得下）
    side: PET_IMG_SIDE,                // 存下来的长边（缩小到这么大）
    recordChars: 16_000_000,           // 一条记录里所有图的 data URL 加起来的字数
    manifestBytes: 256 * 1024,         // pet.json 的大小
});

// 不收 gif：文件头里的宽高是"逻辑屏幕"尺寸，第一帧可以比它大得多，按头判像素上限会被绕过（和单张格子图入口一致）；zip 里的 gif 按"不是图"跳过
const IMG_EXT = { png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
const LABEL_RE = /^[a-z0-9_]{1,40}$/;

/**
 * zip 里的一个路径 → 它是不是一张图、目录、帧名、排序用的后缀。不是图 / 名字不合格 = null。
 * @param {string} path   zip 里的路径（/ 分隔）
 * @returns {{dir: string, base: string, label: string, suffix: string|null, type: string}|null}
 */
export function petImagePathInfo(path) {
    const p = String(path ?? '').replace(/\\/g, '/');
    if (/(^|\/)__MACOSX\//i.test(p)) return null;
    const cut = p.lastIndexOf('/');
    const dir = cut >= 0 ? p.slice(0, cut) : '';
    const base = cut >= 0 ? p.slice(cut + 1) : p;
    if (!base || base.startsWith('.')) return null;
    const m = /^(.+)\.([A-Za-z0-9]+)$/.exec(base);
    if (!m) return null;
    const type = IMG_EXT[m[2].toLowerCase()];
    if (!type) return null;
    const stem = m[1].toLowerCase().slice(0, 200);
    const mm = /^(.+?)(?:[-.](.*))?$/.exec(stem);
    const label = mm?.[1] ?? stem;
    if (!LABEL_RE.test(label)) return null;
    return { dir, base, label, suffix: mm?.[2] ?? null, type };
}

/** 同一个帧名下几张图的先后：没后缀的最前，数字后缀按数字，别的按字母 */
function suffixOrder(a, b) {
    const ka = a == null ? [0, 0, ''] : /^\d{1,9}$/.test(a) ? [1, Number(a), ''] : [2, 0, a];
    const kb = b == null ? [0, 0, ''] : /^\d{1,9}$/.test(b) ? [1, Number(b), ''] : [2, 0, b];
    return ka[0] - kb[0] || ka[1] - kb[1] || (ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0);
}

/** 帧名的先后：约定名单里的按名单顺序在前，别的按字母 */
export function frameNameOrder(a, b) {
    const ia = PET_IMAGE_FRAME_NAMES.indexOf(a), ib = PET_IMAGE_FRAME_NAMES.indexOf(b);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * zip 的条目清单 → 要导入的几包（还没读图，只按路径分好）。
 *   · 有 pet.json 的文件夹：每个是一包（多只一起导出的 zip 就是这样：每只一个文件夹）；
 *   · 一个 pet.json 都没有：所有图必须在同一个文件夹里（顶层或同一个子文件夹），是一包；分在几个文件夹里 = 拒收。
 * @param {Array<{path: string, size: number, isDirectory?: boolean, encrypted?: boolean}>} entries
 * @returns {{ok: true, packs: Array<{dir: string, manifest: Object|null, images: Array<{entry, label, suffix, type}>}>, skipped: number} | {ok: false, error: string}}
 *   manifest 是 pet.json 那个条目（还没读）；skipped = 不是图 / 名字不合格 / 不归任何一包的条目数
 */
export function planImageZip(entries) {
    const files = (Array.isArray(entries) ? entries : []).filter(e => e && !e.isDirectory && typeof e.path === 'string');
    if (files.length > PET_IMG_LIMITS.zipEntries) return { ok: false, error: `包里的文件太多了（最多 ${PET_IMG_LIMITS.zipEntries} 个）` };
    const dirs = new Map();   // 目录 → {manifest, images}
    const at = d => { if (!dirs.has(d)) dirs.set(d, { dir: d, manifest: null, images: [] }); return dirs.get(d); };
    let skipped = 0;
    for (const e of files) {
        if (e.encrypted) { skipped++; continue; }
        const p = e.path.replace(/\\/g, '/');
        const cut = p.lastIndexOf('/');
        if (p.slice(cut + 1).toLowerCase() === PET_MANIFEST_NAME && !/(^|\/)__MACOSX\//i.test(p)) { at(cut >= 0 ? p.slice(0, cut) : '').manifest = e; continue; }
        const info = petImagePathInfo(p);
        if (!info) { skipped++; continue; }
        at(info.dir).images.push({ entry: e, label: info.label, suffix: info.suffix, type: info.type });
    }
    const withImages = [...dirs.values()].filter(d => d.images.length);
    const manifested = withImages.filter(d => d.manifest);
    let packs;
    if (manifested.length) {
        packs = manifested;
        skipped += withImages.filter(d => !d.manifest).reduce((s, d) => s + d.images.length, 0);
    } else {
        if (!withImages.length) return { ok: false, error: '包里没有认得出的图片（png / webp / jpg；gif 不收）' };
        if (withImages.length > 1) return { ok: false, error: '图片分在好几个文件夹里了：请把一只桌宠的图放在同一层（顶层或同一个文件夹）' };
        packs = withImages;
    }
    if (packs.some(d => d.images.length > PET_IMG_LIMITS.images)) {
        return { ok: false, error: `图太多了（一只桌宠最多 ${PET_IMG_LIMITS.images} 张）` };
    }
    for (const d of packs) {
        if (d.images.some(i => i.entry.size > PET_IMG_LIMITS.fileBytes)) return { ok: false, error: `有一张图太大了（单张最多 ${PET_IMG_LIMITS.fileBytes / 1024 / 1024} MB）` };
        d.images.sort((a, b) => frameNameOrder(a.label, b.label) || suffixOrder(a.suffix, b.suffix) || (a.entry.path < b.entry.path ? -1 : 1));
    }
    if (packs.reduce((s, d) => s + d.images.reduce((t, i) => t + (i.entry.size || 0), 0), 0) > PET_IMG_LIMITS.totalBytes) {
        return { ok: false, error: `图片解开后太大了（加起来最多 ${PET_IMG_LIMITS.totalBytes / 1024 / 1024} MB）` };
    }
    return { ok: true, packs, skipped };
}

/**
 * 从图片文件开头读宽高（png / gif / webp / jpeg），不解码。读不出 = null。
 * 用途：解码前先判像素数，防"几 KB 的文件声称几万 × 几万像素"把页面撑爆。
 * @param {Uint8Array} b
 * @returns {{w: number, h: number}|null}
 */
export function imageSizeOf(b) {
    if (!(b instanceof Uint8Array) || b.length < 24) return null;
    const u32be = i => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
    const ok = (w, h) => (w > 0 && h > 0 ? { w, h } : null);
    // PNG：签名 8 字节 + IHDR
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return ok(u32be(16), u32be(20));
    // GIF：逻辑屏幕宽高（小端）
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return ok(b[6] | (b[7] << 8), b[8] | (b[9] << 8));
    // WebP：RIFF....WEBP + 第一个块
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 && b.length >= 30) {
        const tag = String.fromCharCode(b[12], b[13], b[14], b[15]);
        if (tag === 'VP8 ') return ok((b[26] | (b[27] << 8)) & 0x3FFF, (b[28] | (b[29] << 8)) & 0x3FFF);
        if (tag === 'VP8L' && b[20] === 0x2F) return ok(1 + (((b[22] & 0x3F) << 8) | b[21]), 1 + (((b[24] & 0x0F) << 10) | (b[23] << 2) | ((b[22] & 0xC0) >> 6)));
        if (tag === 'VP8X') return ok(1 + (b[24] | (b[25] << 8) | (b[26] << 16)), 1 + (b[27] | (b[28] << 8) | (b[29] << 16)));
        return null;
    }
    // JPEG：顺着段找 SOF（每段跳过自己的长度，步数不超过文件长度）
    if (b[0] === 0xFF && b[1] === 0xD8) {
        let i = 2;
        while (i + 9 < b.length) {
            if (b[i] !== 0xFF) return null;
            const m = b[i + 1];
            if (m === 0xFF) { i++; continue; }
            if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
            if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return ok((b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]);
            const len = (b[i + 2] << 8) | b[i + 3];
            if (len < 2) return null;
            i += 2 + len;
        }
        return null;
    }
    return null;
}

/**
 * JPEG 的 EXIF 里写了"显示时转 90°"（orientation 5–8）吗。浏览器解码时会照着转，出来的宽高和文件头里的对调——
 * 解码时缩小要先知道这件事，不然给定的宽会套到高上，反而解出一张比原图还大的。读不出 = false。
 * @param {Uint8Array} b
 */
export function jpegSwapsSides(b) {
    if (!(b instanceof Uint8Array) || b[0] !== 0xFF || b[1] !== 0xD8) return false;
    for (let i = 2; i + 4 <= b.length && b[i] === 0xFF;) {
        const m = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
        if (m === 0xDA || len < 2) return false;   // 到图像数据了
        // APP1 "Exif\0\0" + TIFF 头 + 第一个目录里找标签 0x0112
        if (m === 0xE1 && String.fromCharCode(...b.subarray(i + 4, i + 8)) === 'Exif') {
            const t = i + 10, le = b[t] === 0x49;
            const u16 = p => (le ? b[p] | (b[p + 1] << 8) : (b[p] << 8) | b[p + 1]);
            const u32 = p => (le ? u16(p) + u16(p + 2) * 65536 : u16(p) * 65536 + u16(p + 2));
            const dir = t + u32(t + 4);
            for (let k = 0, n = u16(dir); k < n && dir + 14 + k * 12 <= b.length; k++) {
                const e = dir + 2 + k * 12;
                if (u16(e) === 0x0112) { const o = u16(e + 8); return o >= 5 && o <= 8; }
            }
            return false;
        }
        i += 2 + len;
    }
    return false;
}

/** 原图的宽高能不能收：能 = null，否则是原因（只有超过绝对上限才不收；一般的大图解码时缩小，见 shrinkTarget） */
export function srcSizeProblem(size) {
    if (!size) return '读不出图片的尺寸';
    if (size.w > PET_IMG_LIMITS.hardSide || size.h > PET_IMG_LIMITS.hardSide || size.w * size.h > PET_IMG_LIMITS.hardPixels) return `图片太大了（${size.w}×${size.h}，宽高最多 ${PET_IMG_LIMITS.hardSide}、一共最多 ${PET_IMG_LIMITS.hardPixels / 1e8} 亿像素）`;
    return null;
}

/** zip 里的单张能不能收：比 srcSizeProblem 严（zipSide / zipPixels，不缩小、直接拒收），原因见 PET_IMG_LIMITS */
export function zipSizeProblem(size) {
    if (!size) return '读不出图片的尺寸';
    const { zipSide, zipPixels } = PET_IMG_LIMITS, side = Math.sqrt(zipPixels);
    return size.w > zipSide || size.h > zipSide || size.w * size.h > zipPixels ? `图片太大了（${size.w}×${size.h}，散图单张宽高最多 ${zipSide}、一共最多 ${side}×${side} 像素）` : null;
}

/** 超过 maxSide（默认 srcSide）/ srcPixels 的图要缩到多大（整张等比，格子图按行列等分切不受影响）；不用缩 = null。向下取整，保证落在上限内 */
export function shrinkTarget({ w, h }, maxSide = PET_IMG_LIMITS.srcSide) {
    const k = Math.min(maxSide / w, maxSide / h, Math.sqrt(PET_IMG_LIMITS.srcPixels / (w * h)));
    return k < 1 ? { w: Math.max(1, Math.floor(w * k)), h: Math.max(1, Math.floor(h * k)) } : null;
}

/** 缩小后的宽高：长边不超过 side，不放大，至少 1 */
export function fitSize(w, h, side = PET_IMG_LIMITS.side) {
    const k = Math.min(1, side / Math.max(w, h));
    return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

const tidyName = s => String(s ?? '').slice(0, 1000).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * pet.json 的文字 → {name?, id?, lines?, faces?, pixel?}（认识的字段；坏了 = {}，不为它拒收整包：图才是正文）。faces 只认 'right'，pixel 只认 true。
 * lines 原样交出（数组），由 pet-talk.js cleanTalkLines 清洗。
 */
export function parsePetManifest(text) {
    let d;
    try { d = JSON.parse(String(text ?? '')); } catch { return {}; }
    if (!d || typeof d !== 'object' || Array.isArray(d) || d.format !== PET_FORMAT) return {};
    const out = {};
    const name = tidyName(d.name);
    if (name) out.name = [...name].slice(0, 40).join('');
    if (typeof d.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(d.id)) out.id = d.id;
    if (Array.isArray(d.lines)) out.lines = d.lines;
    if (d.faces === 'right') out.faces = 'right';   // 素材朝向（可选；朝左是默认，不写）
    if (d.pixel === true) out.pixel = true;          // 像素风（可选）
    return out;
}

/** 没有 pet.json 时的名字：zip 文件名去掉扩展名（太长截断），空了叫「桌宠」 */
export function nameFromZip(fileName) {
    const stem = tidyName(String(fileName ?? '').replace(/\.zip$/i, ''));
    return [...stem].slice(0, 40).join('') || '桌宠';
}

/**
 * 缩好的图 → 记录的主体（还没 id）。images 已按 planImageZip 的顺序排好、每张是 {label, img: {src, w, h}}。
 * 格子图切出来的每格也走这里（label = 用户给那一格选的动作）。没有图 = 拒收；张数 / 总字数超上限 = 拒收。
 * @returns {{ok: true, pet: {name, kind: 'images', frames}, idleFrom: string|null} | {ok: false, error: string}}
 *   idleFrom：没有 idle 帧时用来当 idle 的那个名字（neutral 或第一个），有 idle = null
 */
export function buildImagesPet({ name, images }) {
    const frames = {};
    let chars = 0;
    if (!Array.isArray(images) || images.length > PET_IMG_LIMITS.images) return { ok: false, error: `图太多了（一只桌宠最多 ${PET_IMG_LIMITS.images} 张）` };
    for (const { label, img } of images) {
        if (!LABEL_RE.test(String(label))) return { ok: false, error: `帧名不对：${String(label).slice(0, 20)}` };
        const c = cleanPetImage(img);
        if (!c) return { ok: false, error: `「${label}」那张图处理后不合格` };
        chars += c.src.length;
        (frames[label] ??= []).push(c);
    }
    if (chars > PET_IMG_LIMITS.recordChars) return { ok: false, error: '图片加起来太大了' };
    const names = Object.keys(frames).sort(frameNameOrder);
    if (!names.length) return { ok: false, error: '没有图' };
    const ordered = Object.fromEntries(names.map(n => [n, frames[n]]));
    const pet = { name, kind: 'images', frames: ordered };
    const idleFrom = ordered.idle ? null : ordered.neutral ? 'neutral' : names[0];
    return { ok: true, pet, idleFrom };
}

/**
 * 存储 / 备份里的一条图片包记录 → 清洗过的（只认识的字段）。不合格 = null。
 * 规矩同 buildImagesPet：帧名合法、每张图合格（webp / png 的 data URL、宽高 ≤ PET_IMG_SIDE）、总张数和总字数有上限。
 */
export function cleanImagesRecord(rec) {
    if (!rec || typeof rec !== 'object' || rec.kind !== 'images') return null;
    const name = tidyName(rec.name);
    if (!name || [...name].length > 40) return null;
    if (!rec.frames || typeof rec.frames !== 'object' || Array.isArray(rec.frames)) return null;
    let count = 0, chars = 0;
    const frames = {};
    for (const n of Object.keys(rec.frames).sort(frameNameOrder)) {
        const list = rec.frames[n];
        if (!LABEL_RE.test(n) || !Array.isArray(list) || !list.length) return null;
        const imgs = [];
        for (const v of list) {
            const c = cleanPetImage(v);
            if (!c) return null;
            imgs.push(c);
            chars += c.src.length;
        }
        count += imgs.length;
        frames[n] = imgs;
    }
    if (!count) return null;
    if (count > PET_IMG_LIMITS.images || chars > PET_IMG_LIMITS.recordChars) return null;
    // 素材朝向（可选，2026-12-21 第四步）：只存 'right'；朝左是默认，不写这个字段（别的值当没写）。像素风同理：只存 true
    const out = { name, kind: 'images', frames };
    if (rec.faces === 'right') out.faces = 'right';
    if (rec.pixel === true) out.pixel = true;
    return out;
}

/** data URL 的扩展名（导出文件名用） */
const extOf = src => (src.startsWith('data:image/webp') ? 'webp' : 'png');

/**
 * 导出一只图片包：zip 里的文件清单（相对路径 → data URL / 文字）。dir 给了就都放在这个文件夹下（多只一起导出时每只一个文件夹）。
 * 帧：一个名字只有一张 = <名字>.<ext>；几张 = <名字>-1.<ext>、<名字>-2.<ext>……；外加 pet.json。
 * @param {{id: string, name: string, frames}} rec  清洗过的记录（id 是 u-…）
 * @param {Array<{text: string, when?: string}>} lines  语录（可以空）
 * @returns {Array<{path: string, dataUrl?: string, text?: string}>}
 */
export function imagesPetFiles(rec, lines = [], dir = '', now = new Date()) {
    const pre = dir ? `${dir}/` : '';
    const out = [];
    for (const [n, list] of Object.entries(rec.frames)) {
        list.forEach((img, i) => out.push({ path: `${pre}${n}${list.length > 1 ? `-${i + 1}` : ''}.${extOf(img.src)}`, dataUrl: img.src }));
    }
    const manifest = { format: PET_FORMAT, version: PET_VERSION, kind: 'images', exportedAt: now.toISOString(), id: String(rec.id ?? '').replace(/^u-/, '') || 'pet', name: rec.name };
    if (rec.faces === 'right') manifest.faces = 'right';
    if (rec.pixel === true) manifest.pixel = true;
    if (lines.length) manifest.lines = lines;
    out.push({ path: `${pre}${PET_MANIFEST_NAME}`, text: JSON.stringify(manifest, null, 1) });
    return out;
}

/** data URL → 字节（导出 zip 用；不合格抛错） */
export function dataUrlBytes(src) {
    const m = /^data:[^;,]+;base64,([A-Za-z0-9+/]*={0,2})$/.exec(String(src));
    if (!m) throw new Error('图片数据不对');
    const bin = atob(m[1]);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
}

// ───────────────────────────── 一张格子图（2026-12-21，用户定：AI 常出"一张图里几个小人"）─────────────────────────────
// 导入时选了单张图片：弹框里填几行几列（按图的宽高比先猜一个）、等分切开、每格选一个动作（同一动作多格 = 多帧，按格子顺序）。
// 切出来的每格之后走和 zip 一样的路（缩小、编码、buildImagesPet、存储）。这里只有纯计算：猜行列、切格子、裁透明边后的对齐。

export const PET_SHEET_LIMITS = Object.freeze({ maxRows: 8, maxCols: 8 });

/** 按宽高比猜一个行列数：格子尽量接近正方形，4–8 格里挑，平手时偏向 6 格（AI 常出 3×2 / 2×3） */
export function guessSheetGrid(w, h) {
    let best = { rows: 2, cols: 3 }, score = Infinity;
    for (let rows = 1; rows <= 4; rows++) for (let cols = 1; cols <= 4; cols++) {
        const n = rows * cols;
        if (n < 4 || n > 8) continue;
        const s = Math.abs(Math.log((w / cols) / (h / rows))) + (n === 6 ? 0 : 0.05);
        if (s < score - 1e-9) { score = s; best = { rows, cols }; }
    }
    return best;
}

/** 行列数合不合格：合格 = null，否则是原因 */
export function sheetGridProblem(rows, cols, w, h) {
    if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1) return '行数和列数要是正整数';
    if (rows > PET_SHEET_LIMITS.maxRows || cols > PET_SHEET_LIMITS.maxCols) return `最多 ${PET_SHEET_LIMITS.maxRows} 行、${PET_SHEET_LIMITS.maxCols} 列`;
    if (rows * cols < 1 || w / cols < 4 || h / rows < 4) return '格子太小了';
    return null;
}

/** 等分切：第 i 格（从左到右、从上到下）的矩形，边界取整（相邻格不重叠、不漏像素） */
export function sheetCells(w, h, rows, cols) {
    const out = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const x0 = Math.round(c * w / cols), x1 = Math.round((c + 1) * w / cols);
        const y0 = Math.round(r * h / rows), y1 = Math.round((r + 1) * h / rows);
        out.push({ index: r * cols + c, x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    return out;
}

/** 整张图是不是透明底：四个角的像素都几乎全透明（alpha < 16）。是才裁边（不透明底的原样切） */
export function cornersTransparent(rgba, w, h) {
    if (!rgba || w < 1 || h < 1) return false;
    const a = (x, y) => rgba[(y * w + x) * 4 + 3];
    return [a(0, 0), a(w - 1, 0), a(0, h - 1), a(w - 1, h - 1)].every(v => v < 16);
}

/** 一格里不透明（alpha ≥ 16）像素的外框；全透明 = null。rgba 是这一格自己的像素（w × h） */
export function opaqueBox(rgba, w, h) {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (rgba[(y * w + x) * 4 + 3] < 16) continue;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/**
 * 按"身体"对齐（2026-12-22，用户嫌带小花 / 音符 / 甩到一边的尾巴的帧换帧时横着跳）：居中贴底之后，再把这一帧的轮廓相对基准帧（idle）的轮廓
 * 左右挪着比，取重叠最多的位置。只挪水平方向，竖直仍贴底。只在确实更好时才挪（姿势差得远的帧——睡觉、走路、被拎起——保持居中）。
 *   coarse  粗找：轮廓先缩到长边这么多格再比（每个偏移都要扫一遍，格子少才快）
 *   fine    细找：在粗找的结果附近，按长边这么多格再找一次（输入更大就先缩到这么大），换算回实际像素误差约 1px
 *   range   左右最多挪"帧宽 × 它"
 *   alpha   算"有东西"的不透明阈值（和量脚底、裁透明边一致）
 *   floor   最佳位置的重叠度（交并比 IoU）至少这么多，才算"和 idle 是同一类姿势"
 *   gain    最佳位置的重叠度要比"居中位置"的高出这么多才挪
 *   maxPixels  输入超过这么多像素时隔点取样（防一张极大的图卡住）
 */
export const PET_ALIGN = Object.freeze({ coarse: 64, fine: 256, range: 0.3, alpha: 16, floor: 0.4, gain: 0.05, maxPixels: 4_000_000 });

/** 一张 alpha 图（长度 w*h，每像素一个 0–255）缩到长边 ≤ side 的二值轮廓：一格里一半以上的像素不透明就算"有东西" */
function shrinkMask(alpha, w, h, side) {
    const k = Math.min(1, side / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * k)), th = Math.max(1, Math.round(h * k));
    const on = new Float32Array(tw * th), all = new Float32Array(tw * th);
    const step = Math.max(1, Math.ceil(Math.sqrt((w * h) / PET_ALIGN.maxPixels)));
    for (let y = 0; y < h; y += step) {
        const row = Math.min(th - 1, Math.floor(y * th / h)) * tw;
        for (let x = 0; x < w; x += step) {
            const i = row + Math.min(tw - 1, Math.floor(x * tw / w));
            all[i]++;
            if (alpha[y * w + x] >= PET_ALIGN.alpha) on[i]++;
        }
    }
    const m = new Uint8Array(tw * th);
    let n = 0;
    for (let i = 0; i < m.length; i++) if (all[i] && on[i] * 2 >= all[i]) { m[i] = 1; n++; }
    return { m, w: tw, h: th, n };
}
/** 两个一样大的轮廓，cur 往右挪 s 格之后和 base 的交并比 */
function shiftIou(a, b, s) {
    const { w, h } = a;
    let inter = 0;
    for (let y = 0; y < h; y++) {
        const r = y * w;
        for (let x = Math.max(0, s); x < Math.min(w, w + s); x++) if (a.m[r + x] && b.m[r + x - s]) inter++;
    }
    const uni = a.n + b.n - inter;
    return uni ? inter / uni : 0;
}
/**
 * 求这一帧相对基准帧要往右挪多少（负数 = 往左），单位 = 输入的像素。两张 alpha 图一样大（w×h），都已经按"居中贴底"摆好。
 * 不该挪（空帧、太小、姿势差太远、挪了也好不了多少）= 0。计算量有上限：先缩到 coarse 格比 ±range，再在 fine 格上细找。
 * @param {ArrayLike<number>} base  基准帧（idle）的 alpha
 * @param {ArrayLike<number>} cur   这一帧的 alpha
 * @returns {number}
 */
export function bestBodyShift(base, cur, w, h) {
    if (!(w >= 4 && h >= 4) || !base || !cur || base.length < w * h || cur.length < w * h) return 0;
    const ca = shrinkMask(base, w, h, PET_ALIGN.coarse), cb = shrinkMask(cur, w, h, PET_ALIGN.coarse);
    if (ca.n < 4 || cb.n < 4) return 0;
    const R = Math.max(1, Math.round(PET_ALIGN.range * ca.w));
    const iou0 = shiftIou(ca, cb, 0);
    let best = iou0, bs = 0;
    for (let s = 1; s <= R; s++) for (const t of [s, -s]) { const v = shiftIou(ca, cb, t); if (v > best + 1e-9) { best = v; bs = t; } }
    if (bs === 0 || best < PET_ALIGN.floor || best - iou0 < PET_ALIGN.gain) return 0;
    // 细找：在粗找的结果附近（± 一格粗格子对应的细格数）
    const fa = shrinkMask(base, w, h, PET_ALIGN.fine), fb = shrinkMask(cur, w, h, PET_ALIGN.fine);
    const f = fa.w / ca.w;
    const c0 = Math.round(bs * f), span = Math.ceil(f);
    let fbest = -1, fs = c0;
    for (let t = c0 - span; t <= c0 + span; t++) {
        const v = shiftIou(fa, fb, t);
        if (v > fbest + 1e-9 || (Math.abs(v - fbest) <= 1e-9 && Math.abs(t - c0) < Math.abs(fs - c0))) { fbest = v; fs = t; }
    }
    return Math.round(fs * w / fa.w);
}

/**
 * 把各帧在居中位置的基础上再往右挪 shifts[i]（像素，负 = 往左）之后的摆法：画布以原来的中线为准左右对称地加宽到装得下所有帧（不裁内容），竖直不变。
 * @param {{w, h, at}} lay  alignBoxes 的结果   @param {Array<{w,h}|null>} boxes   @param {number[]} shifts
 * @returns {{w: number, h: number, at: Array<{dx: number, dy: number}|null>}}
 */
export function shiftedLayout(lay, boxes, shifts) {
    const c = lay.w / 2;
    let half = c;
    boxes.forEach((b, i) => {
        if (!b) return;
        const left = lay.at[i].dx + (shifts[i] || 0);
        half = Math.max(half, c - left, left + b.w - c);
    });
    const w = Math.ceil(half * 2), off = w / 2 - c;
    return { w, h: lay.h, at: boxes.map((b, i) => (b ? { dx: Math.round(lay.at[i].dx + (shifts[i] || 0) + off), dy: lay.at[i].dy } : null)) };
}

/**
 * 竖直方向也按身体对齐的帧（2026-12-22，用户照标准提示词出的真图）：「晃腿」是坐姿、尾巴 / 腿垂到坐面以下，
 * 按最低的不透明行贴底会让整只浮在沿上面一截。这几种帧再做一次竖直的平移搜索（只往下挪），上半身和 idle 重合；
 * 挪下去之后超出原画布的部分往画布下面加（idle 的脚底那一行不变，引擎按 idle 的脚底站在沿上，垂下去的部分画在沿下面）。
 */
export const PET_ALIGN_DOWN = Object.freeze(['dangle']);
/**
 * 按约定身体和 idle 一模一样、只动一个小部位的帧（2026-12-22）：「小动作」那张图 AI 常画得比基础那张大一点 / 小一点（真图里小了约 9%），
 * 换帧时整只会一缩一涨。这几种帧整组按"身体高度和 idle 一样"缩放（差不到 PET_SAME_BODY_TOL 就不动）。
 */
export const PET_SAME_BODY = Object.freeze(['fidget']);
export const PET_SAME_BODY_TOL = 0.03;
/** 轮廓（alpha，一行一行）转置：w×h → h×w。给竖直方向的平移搜索复用 bestBodyShift */
export function transposeMask(a, w, h) {
    const t = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) t[x * h + y] = a[y * w + x];
    return t;
}
/**
 * 在 lay 的基础上把某些帧往下挪 downs[i] 像素（≥ 0），画布往下加高到装得下（不裁内容）；水平不变。
 * @param {{w, h, at}} lay   @param {Array<{w,h}|null>} boxes   @param {number[]} downs
 */
export function droppedLayout(lay, boxes, downs) {
    let h = lay.h;
    const at = lay.at.map((a, i) => (a ? { dx: a.dx, dy: a.dy + Math.max(0, Math.round(downs[i] || 0)) } : null));
    boxes.forEach((b, i) => { if (b && at[i]) h = Math.max(h, at[i].dy + b.h); });
    return { w: lay.w, h, at };
}

/**
 * 裁掉透明边之后让各帧对齐：画布 = 所有格子外框里最宽 × 最高（各帧一样大），每格的小人水平居中、贴底（脚在同一条线上，引擎按脚底站在沿上）。
 * 2026-12-22 起这只是第一步：有 idle 当基准时，再按 bestBodyShift 把别的帧左右挪到身体和 idle 对齐（pet-images-ui.js cutSheets），
 * 画布按挪完之后各帧的最左 / 最右取并集、以 idle 的中线左右对称地加宽（引擎按画布居中画，中线不能歪）。
 * @param {Array<{w: number, h: number}|null>} boxes   各格的外框（null = 这格全透明 / 不用）
 * @returns {{w: number, h: number, at: Array<{dx: number, dy: number}|null>}}
 */
export function alignBoxes(boxes) {
    const real = boxes.filter(Boolean);
    const w = Math.max(1, ...real.map(b => b.w)), h = Math.max(1, ...real.map(b => b.h));
    return { w, h, at: boxes.map(b => (b ? { dx: Math.floor((w - b.w) / 2), dy: h - b.h } : null)) };
}

// ───────────────────────────── 去掉纯色背景（2026-12-21 第四步追加，用户的真实素材：AI 出图要求 #00FF00 底，画出来是不太准的不透明绿底）─────────────────────────────

/**
 * 抠背景的参数：
 *   cornerSpread  四个角的颜色彼此相差不超过这么多（RGB 欧氏距离）才算"纯色底"，才出现「去掉背景色」并默认勾上
 *   tolDefault / tolMin / tolMax  容差（和底色的 RGB 欧氏距离不超过它 = 算背景）。默认 80：底色是从四角取样的（实际颜色，不是名义的 #00FF00），
 *     ±6 的噪点只差十几；80 能吃掉边上那圈深浅不一的绿，又不至于把角色身上的浅色吃掉（只吃和边缘连通的）
 *   halo          紧贴背景的那一圈像素：和底色的距离在 tol 到 tol × halo 之间的按距离半透明（减轻绿边），并去溢色
 *   workSide      抠图前先把每格缩到长边不超过这么多像素再算（存下来的图本来就只有 256，抠图不用在原图上做；整张 3×2 的图约 150 万像素，几十毫秒）
 *   pocket        第七步：不和边缘连通、但和底色的距离 ≤ tol × pocket 的像素（被角色围住的小块背景）也去掉
 */
export const PET_KEY_LIMITS = Object.freeze({ cornerSpread: 60, tolDefault: 80, tolMin: 20, tolMax: 180, halo: 1.8, workSide: 512, pocket: 0.75 });

/**
 * 四个角是不是同一个不透明的纯色底：每个角取 3×3 的小块（避开最外一圈，常有描边 / 压缩边），都几乎不透明（alpha ≥ 240）、
 * 四个角各自的中位数颜色两两相差不超过 cornerSpread → 返回整体中位数颜色 {r, g, b}；否则 null（透明底 / 有花纹的底：不出现「去掉背景色」）。
 * @param {Uint8ClampedArray|Uint8Array} rgba
 */
export function cornerKey(rgba, w, h) {
    if (!rgba || w < 8 || h < 8) return null;
    const med = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
    const corners = [[1, 1], [w - 4, 1], [1, h - 4], [w - 4, h - 4]].map(([x0, y0]) => {
        const r = [], g = [], b = [];
        for (let y = y0; y < y0 + 3; y++) for (let x = x0; x < x0 + 3; x++) {
            const o = (y * w + x) * 4;
            if (rgba[o + 3] < 240) return null;
            r.push(rgba[o]); g.push(rgba[o + 1]); b.push(rgba[o + 2]);
        }
        return { r: med(r), g: med(g), b: med(b), all: [r, g, b] };
    });
    if (corners.some(c => !c)) return null;
    const d = (p, q) => Math.hypot(p.r - q.r, p.g - q.g, p.b - q.b);
    for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) if (d(corners[i], corners[j]) > PET_KEY_LIMITS.cornerSpread) return null;
    return { r: med(corners.flatMap(c => c.all[0])), g: med(corners.flatMap(c => c.all[1])), b: med(corners.flatMap(c => c.all[2])) };
}

/**
 * 去掉和边缘连通的背景色（原地改 rgba）：从这块图的四条边上"接近底色"的像素出发往里连通填充（四邻接），填到的设成全透明——
 * 角色身上碰巧接近底色、但不和边缘连通的像素不动。按颜色距离（≤ tol）判断，不要求严格相等（噪点打不断）。
 * 再对紧贴被去掉区域的一圈像素：和底色的距离在 tol 到 tol × halo 之间的按距离变半透明；底色最强的那个通道压到不超过另外两个通道里大的那个（去溢色，减轻绿边）。
 * 循环次数 = 像素数的常数倍（每个像素最多进队一次）；调用方保证像素数有上限（原图像素上限 + 抠之前先缩到 workSide）。
 * @returns {number} 去掉了多少像素
 */
export function keyOutPixels(rgba, w, h, key, tol = PET_KEY_LIMITS.tolDefault) {
    const n = w * h;
    if (!key || n < 1) return 0;
    const T2 = tol * tol;
    const d2 = i => { const o = i * 4, dr = rgba[o] - key.r, dg = rgba[o + 1] - key.g, db = rgba[o + 2] - key.b; return dr * dr + dg * dg + db * db; };
    const mark = new Uint8Array(n);
    const q = new Int32Array(n);
    let head = 0, tail = 0;
    const seed = i => { if (!mark[i] && rgba[i * 4 + 3] > 0 && d2(i) <= T2) { mark[i] = 1; q[tail++] = i; } };
    for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
    while (head < tail) {
        const i = q[head++], x = i % w;
        if (x > 0) seed(i - 1);
        if (x < w - 1) seed(i + 1);
        if (i >= w) seed(i - w);
        if (i < n - w) seed(i + w);
    }
    // 第七步（用户的真图试出来的）：被角色围住、不和边缘连通的小块背景（胳膊和身子之间、腿缝里）也要去掉——
    //   只去"几乎就是底色"的（距离 ≤ tol × pocket），角色身上颜色再接近底色也很难这么近；
    for (let i = 0, P2 = (tol * PET_KEY_LIMITS.pocket) ** 2; i < n; i++) {
        if (!mark[i] && rgba[i * 4 + 3] > 0 && d2(i) <= P2) { mark[i] = 1; q[tail++] = i; }
    }
    for (let k = 0; k < tail; k++) rgba[q[k] * 4 + 3] = 0;
    // 紧贴的一圈：半透明 + 去溢色
    const ch = key.g >= key.r && key.g >= key.b ? 1 : key.r >= key.b ? 0 : 2;
    const soft = tol * PET_KEY_LIMITS.halo;
    for (let i = 0; i < n; i++) {
        if (mark[i]) continue;
        const x = i % w;
        if (!((x > 0 && mark[i - 1]) || (x < w - 1 && mark[i + 1]) || (i >= w && mark[i - w]) || (i < n - w && mark[i + w]))) continue;
        const o = i * 4;
        const dist = Math.sqrt(d2(i));
        if (dist < soft) rgba[o + 3] = Math.round(rgba[o + 3] * Math.min(1, Math.max(0.15, (dist - tol) / (soft - tol))));
        const other = Math.max(rgba[o + (ch + 1) % 3], rgba[o + (ch + 2) % 3]);
        if (rgba[o + ch] > other) rgba[o + ch] = other;
    }
    return tail;
}

/**
 * 弹框里每格选的动作 → 要用的格子（按格子顺序）。picks[i] = 帧名或 ''（不用这一格）。
 * needIdle（新导入时）：没有 idle = 不能确定；给已有的桌宠追加时不要求，但至少要用一格。
 * @returns {{ok: true, cells: Array<{index: number, label: string}>} | {ok: false, error: string}}
 */
export function sheetPicks(picks, { needIdle = true } = {}) {
    const cells = [];
    (Array.isArray(picks) ? picks : []).forEach((p, index) => { if (p && LABEL_RE.test(p)) cells.push({ index, label: p }); });
    if (needIdle && !cells.some(c => c.label === 'idle')) return { ok: false, error: '至少要有一格是「待着」（idle）' };
    if (!cells.length) return { ok: false, error: '至少要用一格' };
    if (cells.length > PET_IMG_LIMITS.images) return { ok: false, error: `最多用 ${PET_IMG_LIMITS.images} 格` };
    return { ok: true, cells };
}

// ───────────────────────────── 给已有的图片桌宠追加 / 删帧（2026-12-21，用户定）─────────────────────────────

/**
 * 「添加图片」界面要列的格子（2026-12-22，用户定的：按名字、不按行列）：按标准五张的顺序，每个动作先列已有的每一帧，
 * 不够标准图里那么多帧的，剩下的列成空位（img: null）；标准图以外的动作（Shimeji 的 trip、立绘包的 joy……）归在最后「其它」。
 * @param {Object<string, Array<{src, w, h}>>} frames
 * @returns {Array<{group: string, label: string, idx: number, name: string, img: Object|null}>}
 */
export function petFrameSlots(frames) {
    const out = [], std = new Set();
    const push = (group, label, want) => {
        const have = Object.hasOwn(frames, label) ? frames[label] : [];
        const n = Math.max(have.length, want);
        for (let idx = 0; idx < n; idx++) out.push({ group, label, idx, name: petFrameTitle(label, idx, n), img: have[idx] ?? null });
    };
    for (const p of PET_SHEET_PRESETS) for (const label of new Set(p.cells)) {
        std.add(label);
        push(p.label, label, p.cells.filter(c => c === label).length);
    }
    for (const label of Object.keys(frames).sort(frameNameOrder)) if (!std.has(label)) push('其它', label, 0);
    return out;
}

/**
 * 把新的几张并进一只图片桌宠的帧：默认接在那个动作已有帧的后面；给了 at（从 0 数）且那个位置已经有一帧 = 顶掉那一帧（「走路 2」换「走路 2」，别的帧不动）。
 * 并完整包重新过一遍上限（cleanImagesRecord：张数、总字数、每张图），超了 = 不并、说原因。
 * @param {Object} rec   清洗过的图片包记录
 * @param {Array<{label: string, img: {src, w, h}, at?: number}>} adds
 * @returns {{ok: true, frames: Object, added: number} | {ok: false, error: string}}
 */
export function mergeImageFrames(rec, adds) {
    if (!rec || rec.kind !== 'images') return { ok: false, error: '这只不是图片桌宠' };
    if (!Array.isArray(adds) || !adds.length) return { ok: false, error: '没有要加的图' };
    if (adds.length > PET_IMG_LIMITS.images) return { ok: false, error: `图太多了（一只桌宠最多 ${PET_IMG_LIMITS.images} 张）` };
    const frames = Object.fromEntries(Object.entries(rec.frames).map(([k, v]) => [k, [...v]]));
    const before = Object.fromEntries(Object.entries(frames).map(([k, v]) => [k, v.length]));   // 只顶"原来就有的"，不会顶掉这一批里刚接上的
    for (const { label, img, at } of adds) {
        if (!LABEL_RE.test(String(label))) return { ok: false, error: `帧名不对：${String(label).slice(0, 20)}` };
        const c = cleanPetImage(img);
        if (!c) return { ok: false, error: `「${label}」那张图处理后不合格` };
        if (Number.isInteger(at) && at >= 0 && at < (before[label] ?? 0)) frames[label][at] = c;
        else (frames[label] ??= []).push(c);
    }
    const count = Object.values(frames).reduce((s, l) => s + l.length, 0);
    if (count > PET_IMG_LIMITS.images) return { ok: false, error: `加上之后一共 ${count} 张，超过了上限 ${PET_IMG_LIMITS.images} 张，没有加` };
    const chars = Object.values(frames).reduce((s, l) => s + l.reduce((t, f) => t + f.src.length, 0), 0);
    if (chars > PET_IMG_LIMITS.recordChars) return { ok: false, error: '加上之后图片加起来太大了，没有加' };
    const clean = cleanImagesRecord({ ...rec, frames });
    if (!clean) return { ok: false, error: '加上之后这只桌宠的数据不合格，没有加' };
    return { ok: true, frames: clean.frames, added: adds.length };
}

/**
 * 这一帧（idx）/ 这个动作的全部帧（idx 不给）能不能删：能 = null，不能 = 原因。界面给不给「删除」按钮、真删之前的核对都只问它。
 * 规则：删完这个动作就没了的时候——idle 不行（引擎靠它），只剩这一个动作也不行（空包不合法）。删完还剩别的帧的总能删。
 */
export function frameDropProblem(rec, name, idx = null) {
    if (!rec || rec.kind !== 'images' || !Object.hasOwn(rec.frames ?? {}, name)) return '没有这个动作';
    const list = rec.frames[name];
    if (idx !== null && !list[idx]) return '没有这一帧';
    if (idx !== null && list.length > 1) return null;
    if (name === 'idle') return '「待着」（idle）不能删';
    if (Object.keys(rec.frames).length === 1) return '只剩这一个动作了，不能删';
    return null;
}

/**
 * 删掉一只图片桌宠某个动作的一帧（idx）或全部帧（idx 不给）。能不能删见 frameDropProblem。
 * @returns {{ok: true, frames: Object} | {ok: false, error: string}}
 */
export function dropFrameName(rec, name, idx = null) {
    const error = frameDropProblem(rec, name, idx);
    if (error) return { ok: false, error };
    const left = idx === null ? [] : rec.frames[name].filter((_, i) => i !== idx);
    return { ok: true, frames: Object.fromEntries(Object.entries(rec.frames).map(([k, v]) => [k, k === name ? left : v]).filter(([, v]) => v.length)) };
}

/** 单张图的名字默认值：文件名去掉扩展名 */
export function nameFromImageFile(fileName) {
    const stem = tidyName(String(fileName ?? '').replace(/\.[A-Za-z0-9]{1,5}$/, ''));
    return [...stem].slice(0, 40).join('') || '桌宠';
}
/** 单张图导入认哪几种（文件名后缀 / MIME） */
export const isSheetImageFile = f => /\.(png|webp|jpe?g)$/i.test(f?.name ?? '') || /^image\/(png|webp|jpeg)$/.test(f?.type ?? '');
