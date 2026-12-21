// 桌宠图片包的导入（2026-12-21 第三步）：解码、缩小、编码（要 canvas），以及"一张格子图"的弹框。
// 纯规则（认文件名、读文件头宽高、上限、切格子、裁透明边后的对齐）在 src/pet-images.js；判重 / 起 id / 写存储走 pet-pack-ui.js storePet。
// 两种来源最后都是同一条路：一串 {label, img:{src,w,h}} → pet-images.js buildImagesPet → storePet。
//
// 每张图：先读文件头里的宽高（imageSizeOf）判像素上限，过了才 createImageBitmap 解码（动态 webp 只取第一帧；gif 不收），解码后再按位图实际宽高判一次；
// 长边缩到 PET_IMG_SIDE（不放大），编成 webp（浏览器编不了 webp 时退回 png），存 data URL。
// 本模块只在函数体里用别的 ui 模块（循环依赖规矩）。

import { store } from '../../../store.js';
import { h, toast } from '../../dom.js';
import { openDialog, askChoice, confirmBox } from '../../dialog.js';
import { openZip, readEntry } from '../../../zip.js';
import { PET_IMG_SIDE } from '../../../pet-pack.js';
import { PET_IMG_LIMITS, PET_IMAGE_FRAME_NAMES, PET_FRAME_LABELS, PET_SHEET_LIMITS, imageSizeOf, srcSizeProblem, fitSize, parsePetManifest, nameFromZip,
    buildImagesPet, guessSheetGrid, sheetGridProblem, sheetCells, sheetPicks, cornersTransparent, opaqueBox, alignBoxes, nameFromImageFile,
    planImageZip, mergeImageFrames, dropFrameName, isSheetImageFile, PET_KEY_LIMITS, cornerKey, keyOutPixels,
    PET_SHEET_PRESETS, defaultSheetPresets, planShimeji, shimejiNumber, PET_ALIGN, bestBodyShift, shiftedLayout,
    PET_ALIGN_DOWN, transposeMask, droppedLayout, PET_SAME_BODY, PET_SAME_BODY_TOL } from '../../../pet-images.js';
import { makeImagesRecord, normalizePetRecord, petKey } from '../../../pet-store-format.js';
import { cleanTalkLines } from '../../../pet-talk.js';
import { currentPetId, restartPet } from './pet-prefs.js';
import { phoneWriteBlocked } from '../phone-store.js';   // 只在函数体里调用
import { storePet } from './pet-pack-ui.js';   // 只在函数体里调用

/** 一块画布 / 位图的一部分 → 缩到长边 ≤ PET_IMG_SIDE 的 {src, w, h}（webp，编不了就 png）。pixel = 像素风：缩小时用最近邻（不模糊） */
export function encodeRegion(source, sx, sy, sw, sh, { pixel = false } = {}) {
    const { w, h: hh } = fitSize(sw, sh, PET_IMG_SIDE);
    const c = document.createElement('canvas');
    c.width = w; c.height = hh;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = !pixel && (w !== sw || hh !== sh);   // 原样大小（像素画常见）或像素风时不插值
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, w, hh);
    let src = c.toDataURL('image/webp', 0.92);
    if (!src.startsWith('data:image/webp')) src = c.toDataURL('image/png');
    return { src, w, h: hh };
}

/** 字节 → data URL（base64；分段拼，不一次 apply 整个数组） */
function bytesToDataUrl(bytes, type) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return `data:${type};base64,${btoa(s)}`;
}

/** 一张图的字节 → 解码好的位图。先按文件头判像素上限；不合格抛错（中文原因） */
async function decodeBytes(bytes, type) {
    const prob = srcSizeProblem(imageSizeOf(bytes));
    if (prob) throw new Error(prob);
    let bmp;
    try { bmp = await createImageBitmap(new Blob([bytes], { type })); } catch { throw new Error('这张图解不开（文件坏了或格式不认）'); }
    // 解码后再用位图的实际宽高判一次（文件头可能说小话）
    const real = srcSizeProblem({ w: bmp.width, h: bmp.height });
    if (real) { bmp.close?.(); throw new Error(real); }
    return bmp;
}

/**
 * zip 里的一包图片（pet-images.js planImageZip 分好的一项）→ 解码、缩小 → storePet。
 * @param {{blob: Blob, entries: any[]}} zip
 * @param {{dir: string, manifest: Object|null, images: Array<{entry, label, type}>}} pack
 * @param {string} fileName   zip 的文件名（没有 pet.json 时拿它当名字）
 * @param {{left: number}} budget   这个 zip 里图片还能解开多少字节（几包共用）
 * @returns {Promise<{id?: string, name?: string, dup?: string, error?: string, idleFrom?: string|null}>}
 */
export async function importImagePack(zip, pack, fileName, budget) {
    let man = {};
    if (pack.manifest) {
        try { man = parsePetManifest(new TextDecoder().decode(await readEntry(zip, pack.manifest, { maxSize: PET_IMG_LIMITS.manifestBytes }))); } catch { man = {}; }
    }
    // 名字：pet.json 里的 → （多只一起导出的包里）那只的文件夹名 → zip 的文件名
    const name = man.name ?? (pack.manifest && pack.dir ? nameFromZip(pack.dir.split('/').pop()) : nameFromZip(fileName));
    const dec = await decodePackImages(zip, pack.images, budget);
    if (dec.error) return { error: dec.error };
    let images;
    try {
        // 有图是不透明的纯色底：问一次要不要去掉背景色（默认勾）；取消 = 这只不导
        const key = await askZipKey(dec.bmps, `导入「${name}」`, `要导入 ${dec.bmps.length} 张图。`);
        if (key === false) return {};
        images = dec.bmps.map(b => ({ label: b.label, img: encodeBitmap(b.bmp, key, b.orig) }));
    } finally { for (const b of dec.bmps) b.bmp.close?.(); }
    const built = buildImagesPet({ name, images });
    if (!built.ok) return { error: built.error };
    // 素材朝向（pet.json 里写了朝右才有）：不算内容（指纹不看它），记录里朝左不写这个字段
    const r = await storePet(built.pet, man.id ?? name, id => ({ ...makeImagesRecord(built.pet, id), ...(man.faces === 'right' ? { faces: 'right' } : {}), ...(man.pixel === true ? { pixel: true } : {}) }), { lines: cleanTalkLines(man.lines) });
    return { ...r, idleFrom: built.idleFrom };
}

/** zip 里一包散图 → 解码好的位图 [{label, bmp}]（先按文件头判像素上限）。出错 = {error}（已解开的会关掉） */
async function decodePackImages(zip, list, budget) {
    const bmps = [];
    for (const img of list) {
        try {
            const bytes = await readEntry(zip, img.entry, { maxSize: Math.min(PET_IMG_LIMITS.fileBytes, budget.left) });
            budget.left -= bytes.length;
            const bmp = await decodeBytes(bytes, img.type);
            // 第七步：本来就是存得下的 png / webp（不超过 PET_IMG_SIDE）时记下原样的 data URL——不抠背景时原样收，不重新编码
            //   （导出再导入逐字节一样，"和已有的一模一样"才判得出来；也不会每导一次就多损失一次画质）
            const same = (img.type === 'image/png' || img.type === 'image/webp') && bmp.width <= PET_IMG_SIDE && bmp.height <= PET_IMG_SIDE;
            bmps.push({ label: img.label, bmp, orig: same ? { src: bytesToDataUrl(bytes, img.type), w: bmp.width, h: bmp.height } : null });
        } catch (e) {
            for (const b of bmps) b.bmp.close?.();
            return { error: `${img.entry.path}：${e?.message ?? e}` };
        }
    }
    return { bmps };
}

/** 一张位图的四角底色（缩到长边 ≤ 128 取样；不是不透明纯色底 = null） */
function bitmapKey(bmp) {
    const { w, h: hh } = fitSize(bmp.width, bmp.height, 128);
    const c = document.createElement('canvas');
    c.width = w; c.height = hh;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0, w, hh);
    return cornerKey(g.getImageData(0, 0, w, hh).data, w, hh);
}

/**
 * 散图里的一张 → {src, w, h}。key（{color, tol}）给了 = 先缩到长边 ≤ workSide、从四条边往里抠掉背景色（整张图是一帧，不裁边：几张图原本一样大，裁了脚会对不齐）
 */
function encodeBitmap(bmp, key, orig = null) {
    if (!key) return orig ?? encodeRegion(bmp, 0, 0, bmp.width, bmp.height);
    const { w, h: hh } = fitSize(bmp.width, bmp.height, PET_KEY_LIMITS.workSide);
    const c = document.createElement('canvas');
    c.width = w; c.height = hh;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0, w, hh);
    const id = g.getImageData(0, 0, w, hh);
    // 整张都是底色（抠完一个像素不剩）：这张不抠，原样收（不然存下来是一张全透明的图）
    if (keyOutPixels(id.data, w, hh, key.color, key.tol) >= w * hh) return encodeRegion(bmp, 0, 0, bmp.width, bmp.height);
    g.putImageData(id, 0, 0);
    return encodeRegion(c, 0, 0, w, hh);
}

/**
 * zip 散图：有任意一张是不透明的纯色底（四角同色）就弹一次确认（pet-zip-dialog），里面「去掉背景色」pet-zip-key 默认勾上；都不是 = 不问。
 * extra：给已有的桌宠追加时的弹框里多放的东西（替换勾选）。返回 {color, tol} | null（不抠）| false（取消）
 * 追加时（addTo）不另弹框：调用方把 keyRow 放进自己的确认框，见 appendFramesFromFiles
 */
async function askZipKey(bmps, title, text) {
    const color = bmps.map(b => bitmapKey(b.bmp)).find(Boolean);
    if (!color) return null;
    const box = h('input', { type: 'checkbox', 'data-fk': 'pet-zip-key' });
    box.checked = true;
    const ans = await askChoice({ fk: 'pet-zip-dialog', title, panelClass: 'ph-chat-dlg',
        body: [h('p', null, text), h('label', { class: 'inline' }, box, ' 去掉背景色（图的底是同一种颜色）')],
        buttons: [{ text: '取消', value: null, fk: 'pet-zip-cancel' }, { text: '导入', value: 'ok', fk: 'pet-zip-ok', primary: true }],
        getValue: v => ({ v, key: box.checked }), focus: 'pet-zip-ok' });
    if (!ans?.v) return false;
    return ans.key ? { color, tol: PET_KEY_LIMITS.tolDefault } : null;
}

// ───────────────────────────── Shimeji-ee 素材（文件名 shime<数字>.png，按固定表直接导）─────────────────────────────
// 表和"认不认"在 src/pet-images.js（PET_SHIMEJI_MAP / planShimeji）。这里只解码、原样收图（不裁边、不居中、不抠背景）、写存储。

/**
 * 一批 shime<数字> 图 → 一只图片桌宠（不弹切分框）。items：[{name: 文件名或 zip 里的路径, read: () => Promise<Uint8Array>, type}]。
 * 返回 storePet 的结果（{id, name} / {dup} / {error} / {}）。名字：调用方给（zip 名 / 子文件夹名），没有就叫「桌宠」。
 */
export async function importShimeji(items, name) {
    const plan = planShimeji(items.map(i => i.name));
    if (!plan) return { error: '不是 Shimeji 素材' };
    if (plan.error) return { error: plan.error };
    const used = new Set(plan.frames.map(f => f.n));
    const byNum = new Map();   // 编号 → {src, w, h}
    let left = PET_IMG_LIMITS.totalBytes;
    for (const it of items) {
        const n = shimejiNumber(it.name);
        if (!used.has(n) || byNum.has(n)) continue;
        let bytes;
        try { bytes = await it.read(); } catch (e) { return { error: `${it.name}：${e?.message ?? e}` }; }
        if (bytes.length > PET_IMG_LIMITS.fileBytes || (left -= bytes.length) < 0) return { error: `${it.name}：太大了` };
        let bmp;
        try { bmp = await decodeBytes(bytes, it.type || 'image/png'); } catch (e) { return { error: `${it.name}：${e?.message ?? e}` }; }
        try {
            // 本来就存得下（不超过 PET_IMG_SIDE 的 png / webp）= 原字节原样收；不然只缩小（不裁、不抠）
            const same = /^image\/(png|webp)$/.test(it.type || 'image/png') && bmp.width <= PET_IMG_SIDE && bmp.height <= PET_IMG_SIDE;
            byNum.set(n, same ? { src: bytesToDataUrl(bytes, it.type || 'image/png'), w: bmp.width, h: bmp.height } : encodeRegion(bmp, 0, 0, bmp.width, bmp.height));
        } finally { bmp.close?.(); }
    }
    const built = buildImagesPet({ name: name || '桌宠', images: plan.frames.map(f => ({ label: f.label, img: byNum.get(f.n) })) });
    if (!built.ok) return { error: built.error };
    return storePet(built.pet, built.pet.name, id => makeImagesRecord(built.pet, id));
}

// ───────────────────────────── 格子图（一张或几张 = 同一只的几组动作）─────────────────────────────
// 第七步（用户定的）：「导入桌宠」一次选几张图 = 一只新桌宠，每张图各有自己的行列和每格的动作；「去掉背景色」「像素风」「对齐方式」对整只统一。

/** 读几张图片文件 → 解码好的位图（任何一张不合格就整批不要，已解开的关掉）。出错 = {error} */
async function decodeImageFiles(files) {
    const bmps = [];
    try {
        for (const f of files) {
            if (f.size > PET_IMG_LIMITS.fileBytes) throw new Error(`「${f.name}」太大了（单张最多 ${PET_IMG_LIMITS.fileBytes / 1024 / 1024} MB）`);
            bmps.push(await decodeBytes(new Uint8Array(await f.arrayBuffer()), f.type || 'image/png'));
        }
        return { bmps };
    } catch (e) {
        for (const b of bmps) b.close?.();
        return { error: String(e?.message ?? e) };
    }
}

/**
 * 「导入桌宠」选了一张或几张图片：读、判上限、弹框（名字；每张的行列和每格的动作；去背景 / 像素风 / 对齐对整只）→ 切格子、抠背景、对齐 → 缩小编码 → storePet。
 * 返回写进去的 id 列表（取消 / 失败 = []）。取消不写任何东西。
 * @param {File[]} files
 */
export async function importSheetFiles(files) {
    if (files.length > PET_IMG_LIMITS.images) { toast(`没有导入：图太多了（一只最多 ${PET_IMG_LIMITS.images} 张）`, 'error'); return []; }
    const dec = await decodeImageFiles(files);
    if (dec.error) { toast(`没有导入：${dec.error}`, 'error'); return []; }
    const bmps = dec.bmps;
    try {
        const pick = await askSheets(bmps, nameFromImageFile(files[0].name), { presets: defaultSheetPresets(bmps.length) });
        if (!pick) return [];
        let images;
        try { images = cutSheets(bmps, pick); } catch (e) { toast(`没有导入：${e?.message ?? e}`, 'error'); return []; }
        const built = buildImagesPet({ name: pick.name, images });
        if (!built.ok) { toast(`没有导入：${built.error}`, 'error'); return []; }
        // 勾了「像素风」：记录里加 pixel: true（不算内容，指纹不看它）
        const r = await storePet(built.pet, pick.name, id => ({ ...makeImagesRecord(built.pet, id), ...(pick.pixel ? { pixel: true } : {}) }));
        if (r.error) toast(`没有导入：${r.error}`, 'error');
        else if (r.dup) toast(`没有导入：「${r.dup}」已经有了`, 'ok');
        else if (r.id) toast(`已导入桌宠「${r.name}」`, 'ok');
        return r.id ? [r.id] : [];
    } finally { for (const b of bmps) b.close?.(); }
}
/** 旧入口（一张图）：等于 importSheetFiles([file]) */
export const importSheetFile = file => importSheetFiles([file]);

/**
 * 样式页「新增桌宠」表单点「生成」（2026-12-22）：每个放了图的槽按它自己的标准图（PET_SHEET_PRESETS 的行列和格子）切，不弹切分弹框；
 * 其余和 importSheetFiles 弹框点了确定之后完全一样（四角是同一个纯色 = 自动去背景、裁边、按身体对齐、缩小、上限检查、storePet 一次写入）。
 * 像素风不问、不勾。不问选卡（调用方 pet-pack-ui.js importPresetPet 问）。
 * @param {string} name
 * @param {Array<{preset: string, file: File}>} slots  按 PET_SHEET_PRESETS 的顺序；第一个应是 base（idle 在里面）
 * @returns {Promise<{id?: string, name?: string, dup?: string, error?: string}>}  不 toast，由表单说
 */
export async function importPresetSheets(name, slots) {
    const use = slots.map(s => ({ ...s, p: PET_SHEET_PRESETS.find(p => p.id === s.preset) })).filter(s => s.p && s.file);
    if (!use.length) return { error: '没有图' };
    if (use.length > PET_IMG_LIMITS.images) return { error: `图太多了（一只最多 ${PET_IMG_LIMITS.images} 张）` };
    const dec = await decodeImageFiles(use.map(s => s.file));
    if (dec.error) return { error: dec.error };
    const bmps = dec.bmps;
    try {
        // 每张图四角的底色：和切分弹框一样在缩小的预览图上量（cornerKey：四角是同一个不透明纯色才有）
        const sheets = use.map((s, i) => {
            const bmp = bmps[i];
            const prob = sheetGridProblem(s.p.rows, s.p.cols, bmp.width, bmp.height);
            if (prob) throw new Error(`「${s.p.label}」${prob}`);
            const k = Math.min(1, PREVIEW_SIDE / Math.max(bmp.width, bmp.height));
            const c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
            const g = c.getContext('2d', { willReadFrequently: true });
            g.drawImage(bmp, 0, 0, c.width, c.height);
            return { rows: s.p.rows, cols: s.p.cols, key: cornerKey(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height),
                cells: s.p.cells.map((label, index) => ({ index, label })) };
        });
        const sp = sheetPicks(sheets.flatMap(s => s.cells.map(c => c.label)), { needIdle: true });
        if (!sp.ok) return { error: sp.error };
        const images = cutSheets(bmps, { sheets, keyOn: sheets.some(s => s.key), tol: PET_KEY_LIMITS.tolDefault, pixel: false });
        const built = buildImagesPet({ name, images });
        if (!built.ok) return { error: built.error };
        return await storePet(built.pet, name, id => makeImagesRecord(built.pet, id));
    } catch (e) {
        return { error: String(e?.message ?? e) };
    } finally { for (const b of bmps) b.close?.(); }
}

/**
 * 整张图画到一块画布上；要抠背景时先缩到每格长边 ≤ PET_KEY_LIMITS.workSide（存下来的只有 256，抠图不用在原图上做，大图也不会卡太久），
 * 再按格子（每格从自己的四条边往里连通填充）去掉背景色。返回 {canvas, ctx, W, H}。
 * @param {{rows, cols, key?: {r,g,b}|null, tol?: number, pixel?: boolean}} o
 */
function sheetCanvas(bmp, { rows, cols, key = null, tol = PET_KEY_LIMITS.tolDefault, pixel = false }, cellsToKey = null) {
    let W = bmp.width, H = bmp.height;
    if (key) {
        const k = Math.min(1, PET_KEY_LIMITS.workSide / Math.max(W / cols, H / rows));
        W = Math.max(1, Math.round(W * k)); H = Math.max(1, Math.round(H * k));
    }
    const src = document.createElement('canvas');
    src.width = W; src.height = H;
    const sctx = src.getContext('2d', { willReadFrequently: true });
    sctx.imageSmoothingEnabled = !pixel;
    sctx.drawImage(bmp, 0, 0, W, H);
    if (key) {
        for (const c of sheetCells(W, H, rows, cols)) {
            if (cellsToKey && !cellsToKey.has(c.index)) continue;
            const id = sctx.getImageData(c.x, c.y, c.w, c.h);
            keyOutPixels(id.data, c.w, c.h, key, tol);
            sctx.putImageData(id, c.x, c.y);
        }
    }
    return { canvas: src, ctx: sctx, W, H };
}

/**
 * 按弹框的选择切图（几张图一起）：每张图按自己的行列等分切出；勾了「去掉背景色」先按每张图各自四角的颜色抠背景（sheetCanvas）。
 * 所有用到的图都是透明底或抠过背景时，各格裁掉透明边，放进一样大的画布（水平居中、贴底，脚在同一条线上；alignBoxes）。
 * 有不透明底、没抠的图：原样切（不对齐）。勾了「像素风」缩放一律最近邻。
 * 返回 buildImagesPet 要的 {label, img}[]（按图的顺序、再按格子顺序）。
 * @param {ImageBitmap[]} bmps
 * @param {{sheets: Array<{rows, cols, cells: Array<{index, label}>, key: {r,g,b}|null}>, keyOn: boolean, tol: number, pixel: boolean}} pick
 */
/**
 * 按身体对齐（2026-12-22）：在 alignBoxes 的"居中贴底"之上，把各帧左右挪到身体和基准帧（idle）重合（pet-images.js bestBodyShift 决定挪不挪、挪多少），
 * 再用 shiftedLayout 以中线为准对称加宽画布、不裁内容。比较都在长边 ≤ PET_ALIGN.fine 的小画布上做（量很小）。
 *   基准：这一批里有 idle（第一个）就用它；没有、但给了 base（「添加图片」时这只已有的 idle：{img, w, h}）就用它——
 *     这时按引擎的画法比：新帧的画布按比例缩进 idle 的画布、水平居中、贴底（pet.js frameSource paint）。两样都没有 = 原样（只居中）。
 * @returns {{w, h, at}}
 */
function bodyAlign(use, boxes, lay, base) {
    const bi = use.findIndex(p => p.label === 'idle');
    // 2026-12-22：同一个动作的几帧（走路三格、吃两格、扒墙两格、睡觉两格…）以这个动作的第一帧为基准再对一次——
    //   姿势和 idle 差得远的动作（睡觉、扒墙）跟 idle 对不上（不挪），但同一动作的几帧之间身体应该重合，不然换帧时会横着跳。
    //   第一帧照旧和 idle 比（挪不挪由 bestBodyShift 定），后面几帧和"挪完之后的第一帧"比。没有 idle 当基准时只做这一步。
    const firstOf = new Map();
    use.forEach((p, i) => { if (boxes[i] && !firstOf.has(p.label)) firstOf.set(p.label, i); });
    const hasRepeat = use.some((p, i) => boxes[i] && firstOf.get(p.label) !== i);
    const noBase = bi < 0 && !base;
    if (noBase && !hasRepeat) return lay;
    // 比较用的画布（idle 的坐标系）：一批里有 idle（或没有基准）= 就是 lay；用这只已有的 idle = 它自己的画布大小
    const own = bi >= 0 || noBase;
    const Wc = own ? lay.w : base.w, Hc = own ? lay.h : base.h;
    const ke = own ? 1 : Math.min(1, base.w / lay.w, base.h / lay.h);   // 新帧画进 idle 画布时缩多少（引擎的画法）
    const ox = own ? 0 : (base.w - lay.w * ke) / 2, oy = own ? 0 : base.h - lay.h * ke;
    const k = Math.min(1, PET_ALIGN.fine / Math.max(Wc, Hc));
    const cw = Math.max(1, Math.round(Wc * k)), ch = Math.max(1, Math.round(Hc * k));
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    const g = c.getContext('2d', { willReadFrequently: true });
    const alphaOf = draw => {
        g.clearRect(0, 0, cw, ch);
        draw();
        const d = g.getImageData(0, 0, cw, ch).data, a = new Uint8Array(cw * ch);
        for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3];
        return a;
    };
    const drawCell = (i, L = lay, sh = 0) => {
        const p = use[i], b = boxes[i], at = L.at[i];
        g.drawImage(p.src, p.cell.x + b.x, p.cell.y + b.y, b.w, b.h, (ox + (at.dx + sh) * ke) * k, (oy + at.dy * ke) * k, b.w * ke * k, b.h * ke * k);
    };
    const shifts = use.map(() => 0);
    if (!noBase) {
        const baseA = alphaOf(() => (bi >= 0 ? drawCell(bi) : g.drawImage(base.img, 0, 0, cw, ch)));
        use.forEach((p, i) => {
            if (i === bi || !boxes[i] || firstOf.get(p.label) !== i) return;
            shifts[i] = bestBodyShift(baseA, alphaOf(() => drawCell(i)), cw, ch) / k / ke;   // 小画布上的格数 → 这一帧画布的像素
        });
    }
    // 同一动作的后几帧：和挪完之后的第一帧比
    use.forEach((p, i) => {
        const f = firstOf.get(p.label);
        if (i === bi || !boxes[i] || f === i || f === undefined) return;
        const fa = alphaOf(() => drawCell(f, lay, shifts[f]));
        shifts[i] = shifts[f] + bestBodyShift(fa, alphaOf(() => drawCell(i)), cw, ch) / k / ke;
    });
    const lay2 = shiftedLayout(lay, boxes, shifts);
    // 2026-12-22：「晃腿」这类坐面以下还垂着东西的帧，竖直也对一次（只往下挪，pet-images.js PET_ALIGN_DOWN）。比较用的画布按 lay2 的宽重新换算
    if (bi < 0 || !use.some((p, i) => i !== bi && boxes[i] && PET_ALIGN_DOWN.includes(p.label))) return lay2;
    const k2 = Math.min(1, PET_ALIGN.fine / Math.max(lay2.w, lay2.h));
    const w2 = Math.max(1, Math.round(lay2.w * k2)), h2 = Math.max(1, Math.round(lay2.h * k2));
    c.width = w2; c.height = h2;
    const alpha2 = i => {
        g.clearRect(0, 0, w2, h2);
        const p = use[i], b = boxes[i], at = lay2.at[i];
        g.drawImage(p.src, p.cell.x + b.x, p.cell.y + b.y, b.w, b.h, at.dx * k2, at.dy * k2, b.w * k2, b.h * k2);
        const d = g.getImageData(0, 0, w2, h2).data, a = new Uint8Array(w2 * h2);
        for (let j = 0; j < a.length; j++) a[j] = d[j * 4 + 3];
        return transposeMask(a, w2, h2);
    };
    const baseT = alpha2(bi);
    const downs = use.map((p, i) => {
        if (i === bi || !boxes[i] || !PET_ALIGN_DOWN.includes(p.label)) return 0;
        const s = bestBodyShift(baseT, alpha2(i), h2, w2);   // 转置后"水平" = 原来的竖直；正 = 往下
        return s > 0 ? s / k2 : 0;
    });
    return droppedLayout(lay2, boxes, downs);
}

function cutSheets(bmps, { sheets, keyOn = false, tol, pixel = false }, base = null) {
    const use = [];   // 每个用到的格子：{label, src, ctx, cell}
    let trim = true;
    sheets.forEach((s, k) => {
        if (!s.cells.length) return;
        const key = keyOn ? s.key : null;
        const { canvas: src, ctx, W, H } = sheetCanvas(bmps[k], { rows: s.rows, cols: s.cols, key, tol, pixel }, new Set(s.cells.map(p => p.index)));
        if (!key && !cornersTransparent(ctx.getImageData(0, 0, W, H).data, W, H)) trim = false;
        const all = sheetCells(W, H, s.rows, s.cols);
        for (const p of s.cells) use.push({ label: p.label, src, ctx, cell: all[p.index] });
    });
    if (!trim) return use.map(p => ({ label: p.label, img: encodeRegion(p.src, p.cell.x, p.cell.y, p.cell.w, p.cell.h, { pixel }) }));
    // 各格外框（格子内坐标）
    const boxes = use.map(p => opaqueBox(p.ctx.getImageData(p.cell.x, p.cell.y, p.cell.w, p.cell.h).data, p.cell.w, p.cell.h));
    if (boxes.some(b => !b)) throw new Error('有一格是空的（全透明），换一下这一格的动作或选「不用这一格」');
    // 2026-12-22：约定和 idle 同一个身体的帧（小动作）整组缩放到身体和 idle 一样高（pet-images.js PET_SAME_BODY）：换成缩放好的小画布再往下走
    {
        const ii = use.findIndex(p => p.label === 'idle');
        const same = use.map((p, i) => (i !== ii && PET_SAME_BODY.includes(p.label) ? i : -1)).filter(i => i >= 0);
        if (ii >= 0 && same.length) {
            const kk = boxes[ii].h / (same.reduce((s, i) => s + boxes[i].h, 0) / same.length);
            if (Math.abs(kk - 1) > PET_SAME_BODY_TOL) {
                for (const i of same) {
                    const p = use[i], b = boxes[i];
                    const w = Math.max(1, Math.round(b.w * kk)), hh = Math.max(1, Math.round(b.h * kk));
                    const cv = document.createElement('canvas');
                    cv.width = w; cv.height = hh;
                    const g = cv.getContext('2d', { willReadFrequently: true });
                    g.imageSmoothingEnabled = !pixel;
                    g.drawImage(p.src, p.cell.x + b.x, p.cell.y + b.y, b.w, b.h, 0, 0, w, hh);
                    use[i] = { ...p, src: cv, ctx: g, cell: { x: 0, y: 0, w, h: hh } };
                    boxes[i] = { x: 0, y: 0, w, h: hh };
                }
            }
        }
    }
    const lay = bodyAlign(use, boxes, alignBoxes(boxes), base);
    return use.map((p, i) => {
        const b = boxes[i], at = lay.at[i];
        const c = document.createElement('canvas');
        c.width = lay.w; c.height = lay.h;
        c.getContext('2d').drawImage(p.src, p.cell.x + b.x, p.cell.y + b.y, b.w, b.h, at.dx, at.dy, b.w, b.h);
        return { label: p.label, img: encodeRegion(c, 0, 0, lay.w, lay.h, { pixel }) };
    });
}

// ───────────────────────────── 给已有的图片桌宠追加 / 删帧 ─────────────────────────────
// 用户定的：加图不弹选卡、不发任何请求；新帧接在同一动作已有帧的后面（弹框里勾了「替换」才替换）；并完整包重过上限，超了整次不写；一次原子写。

/** 读-改-写一只图片桌宠的帧（一个事务）。fn(rec) 返回 {ok, frames} / {ok:false, error}；不合格抛带原因的 Error */
async function editFrames(petId, fn) {
    const why = phoneWriteBlocked();
    if (why) throw new Error(why);
    const key = petKey(petId);
    await store.transact([key], ([old]) => {
        const rec = normalizePetRecord(old);
        if (!rec || rec.kind !== 'images' || old.id !== petId) throw new Error('这只桌宠不是图片桌宠（或已经不在了）');
        const r = fn(rec);
        if (!r.ok) throw new Error(r.error);
        return [{ set: key, value: { ...rec, frames: r.frames } }];
    });
    if (currentPetId() === petId) restartPet().catch(e => console.warn('桌宠没换上', e));
}

/**
 * 「添加图片」选了文件：一张或几张图 = 同一个多图格子图弹框（不问名字、不要求 idle、可勾替换；第七步起可多选）；
 * 一个 zip = 散图按文件名认动作，弹一次确认（可勾替换）。混着选 / 几个 zip = 拒收。
 * 返回 true = 写了。取消 / 失败 = false（失败有提示，什么都不写）。
 * @param {string} petId
 * @param {File[]|File} files
 */
export async function appendFramesFromFiles(petId, files) {
    const list = files instanceof Blob ? [files] : [...files];
    if (!list.length) return false;
    const why = phoneWriteBlocked();
    if (why) { toast(why, 'error'); return false; }
    const rec = normalizePetRecord(await store.get(petKey(petId)));
    if (!rec || rec.kind !== 'images') { toast('这只桌宠不能加图片', 'error'); return false; }
    let adds, replace = false;
    const file = list[0];
    const allImages = list.every(isSheetImageFile);
    if (!allImages && list.length > 1) { toast('没有添加：一次只能选一个 zip，或者一张 / 几张图片（不能混着选）', 'error'); return false; }
    if (!allImages && (/\.zip$/i.test(file.name ?? '') || await isZipFile(file))) {
        const got = await zipFrames(file);
        if (got.error) { toast(`没有添加：${got.error}`, 'error'); return false; }
        try {
            const labels = [...new Set(got.bmps.map(i => i.label))];
            const box = h('input', { type: 'checkbox', 'data-fk': 'pet-add-replace' });
            // 有图是不透明的纯色底：同一个框里多一个「去掉背景色」（默认勾），规则同导入
            const color = got.bmps.map(b => bitmapKey(b.bmp)).find(Boolean);
            const keyBox = h('input', { type: 'checkbox', 'data-fk': 'pet-zip-key' });
            keyBox.checked = true;
            const ans = await askChoice({ fk: 'pet-add-dialog', title: `给「${rec.name}」添加图片`, panelClass: 'ph-chat-dlg',
                body: [h('p', null, `要加 ${got.bmps.length} 张：${labels.map(l => `${PET_FRAME_LABELS[l] ?? l}（${l}）`).join('、')}。`), h('label', { class: 'inline' }, box, ' 替换这些动作原有的帧'),
                    color ? h('label', { class: 'inline' }, keyBox, ' 去掉背景色（图的底是同一种颜色）') : null],
                buttons: [{ text: '取消', value: null, fk: 'pet-add-cancel' }, { text: '添加', value: 'ok', fk: 'pet-add-ok', primary: true }],
                getValue: v => ({ v, replace: box.checked, key: keyBox.checked }), focus: 'pet-add-ok' });
            if (!ans?.v) return false;
            const key = color && ans.key ? { color, tol: PET_KEY_LIMITS.tolDefault } : null;
            adds = got.bmps.map(b => ({ label: b.label, img: encodeBitmap(b.bmp, key, b.orig) }));
            replace = ans.replace;
        } finally { for (const b of got.bmps) b.bmp.close?.(); }
    } else if (allImages) {
        if (list.length > PET_IMG_LIMITS.images) { toast(`没有添加：图太多了（一只最多 ${PET_IMG_LIMITS.images} 张）`, 'error'); return false; }
        const dec = await decodeImageFiles(list);
        if (dec.error) { toast(`没有添加：${dec.error}`, 'error'); return false; }
        try {
            const pick = await askSheets(dec.bmps, rec.name, { addTo: rec.name, presets: defaultSheetPresets(dec.bmps.length, Object.keys(rec.frames ?? {})) });
            if (!pick) return false;
            // 追加时不问像素风：照这只原来的设置缩放
            // 2026-12-22：按身体对齐时用这只已有的 idle 当基准（这一批里自己带了 idle 就用这一批的；取不到就只居中）
            let base = null;
            const f0 = rec.frames.idle?.[0];
            if (f0?.src) { try { const im = new Image(); im.src = f0.src; await im.decode(); base = { img: im, w: f0.w, h: f0.h }; } catch { base = null; } }
            try { adds = cutSheets(dec.bmps, { ...pick, pixel: rec.pixel === true }, base); } catch (e) { toast(`没有添加：${e?.message ?? e}`, 'error'); return false; }
            replace = pick.replace;
        } finally { for (const b of dec.bmps) b.close?.(); }
    } else { toast('没有添加：只收图片（png / webp / jpg）或 zip', 'error'); return false; }
    try {
        await editFrames(petId, r => mergeImageFrames(r, adds, { replace }));
    } catch (e) { toast(`没有添加：${e?.message ?? e}`, 'error'); return false; }
    toast(`给「${rec.name}」加了 ${adds.length} 张图${replace ? '（替换了原有的）' : ''}`, 'ok');
    return true;
}

async function isZipFile(file) {
    try { const b = new Uint8Array(await file.slice(0, 2).arrayBuffer()); return b[0] === 0x50 && b[1] === 0x4B; } catch { return false; }
}

/** zip 里的散图 → 解码好的位图 {bmps: [{label, bmp}]}（规则同导入：同一层、按文件名认动作；pet.json 不看）。调用方用完要 close */
async function zipFrames(file) {
    let zip;
    try { zip = await openZip(file); } catch (e) { return { error: `这个 zip 打不开（${e?.message ?? e}）` }; }
    const plan = planImageZip(zip.entries);
    if (!plan.ok) return { error: plan.error };
    if (plan.packs.length !== 1) return { error: '包里有好几只桌宠，一次只能加一组图' };
    return decodePackImages(zip, plan.packs[0].images, { left: PET_IMG_LIMITS.totalBytes });
}

/**
 * 改图片桌宠的素材朝向（'left' | 'right'；2026-12-21 第四步）：素材里的脸朝哪边，引擎按它决定走路往哪边时要不要翻转。
 * 朝左是默认：记录里不写 faces；朝右写 faces: 'right'。不算内容（指纹不看它）。读-改-写一个事务；当前那只 → 引擎重来一遍。返回 true = 写了
 */
export async function setPetFaces(petId, faces) {
    const why = phoneWriteBlocked();
    if (why) { toast(why, 'error'); return false; }
    const key = petKey(petId);
    try {
        await store.transact([key], ([old]) => {
            const rec = normalizePetRecord(old);
            if (!rec || rec.kind !== 'images' || old.id !== petId) throw new Error('这只桌宠不是图片桌宠（或已经不在了）');
            if ((rec.faces === 'right') === (faces === 'right')) return [];
            const next = { ...rec };
            if (faces === 'right') next.faces = 'right'; else delete next.faces;
            return [{ set: key, value: next }];
        });
    } catch (e) { toast(`没有保存：${e?.message ?? e}`, 'error'); return false; }
    if (currentPetId() === petId) restartPet().catch(e => console.warn('桌宠没换上', e));
    return true;
}

/** 删掉某个动作的全部帧（确认一次；idle 不能删）。返回 true = 删了 */
export async function deleteFrameName(petId, name, petName = '') {
    const why = phoneWriteBlocked();
    if (why) { toast(why, 'error'); return false; }
    if (name === 'idle') { toast('「待着」（idle）不能删', 'error'); return false; }
    const ok = await confirmBox(`删掉${petName ? `「${petName}」的` : ''}「${PET_FRAME_LABELS[name] ?? name}」（${name}）的全部帧？`, { title: '删除动作', ok: '删除', danger: true });
    if (!ok) return false;
    try { await editFrames(petId, r => dropFrameName(r, name)); } catch (e) { toast(`没有删：${e?.message ?? e}`, 'error'); return false; }
    return true;
}

/**
 * 样式页里当前那只是导入的图片桌宠时：现有哪些动作各几帧（每个动作一块：名字 × 帧数 +「删除」，idle 没有删除）+「添加图片」（隐藏的文件框收图片和 zip）。
 * 别的（格子包、狐狸、无）：清空 el。
 * @param {HTMLElement} el
 * @param {string} petId
 */
export async function renderPetFrames(el, petId) {
    el.dataset.petId = petId;
    let rec = null;
    try { rec = normalizePetRecord(await store.get(petKey(petId))); } catch { rec = null; }
    if (el.dataset.petId !== petId) return;
    if (!rec || rec.kind !== 'images') { el.replaceChildren(); el.hidden = true; return; }
    el.hidden = false;
    const redraw = () => renderPetFrames(el, petId);
    // 第七步：可多选（几张图 = 一个多图格子图弹框）
    const file = h('input', { type: 'file', hidden: true, multiple: true, accept: 'image/png,image/webp,image/jpeg,.png,.webp,.jpg,.jpeg,.zip,application/zip', 'data-fk': 'pet-frames-file' });
    file.addEventListener('change', async () => {
        const fs = [...(file.files ?? [])];
        file.value = '';
        if (fs.length && await appendFramesFromFiles(petId, fs)) await redraw();
    });
    const chips = Object.entries(rec.frames).map(([n, list]) => {
        const del = n === 'idle' ? null : h('button', { type: 'button', class: 'btn', 'data-fk': `pet-frames-del:${n}`, title: '删掉这个动作的全部帧',
            onclick: async () => { if (await deleteFrameName(petId, n, rec.name)) await redraw(); } }, '删除');
        return h('span', { class: 'pet-frame-chip', 'data-fk': `pet-frames-chip:${n}`, 'data-count': String(list.length) },
            h('img', { class: 'pet-frame-thumb', src: list[0].src, alt: '', draggable: false }), `${PET_FRAME_LABELS[n] ?? n} ×${list.length}`, del);
    });
    // 素材朝向（两个单选，pet-faces:left / pet-faces:right）：改了就落盘、引擎重来一遍
    const faceRadio = (v, text) => {
        const r = h('input', { type: 'radio', name: `pet-faces-${petId}`, value: v, 'data-fk': `pet-faces:${v}` });
        r.checked = (rec.faces === 'right' ? 'right' : 'left') === v;
        r.onchange = async () => { if (r.checked && !await setPetFaces(petId, v)) await redraw(); };
        return h('label', { class: 'inline' }, r, ` ${text}`);
    };
    el.replaceChildren(
        h('div', { class: 'pet-faces-row', 'data-fk': 'pet-faces' }, h('span', null, '素材朝向：'), faceRadio('left', '朝左'), faceRadio('right', '朝右')),
        h('div', { class: 'pet-frames-list', 'data-fk': 'pet-frames-list' }, ...chips),
        h('div', { class: 'pet-frames-bar' },
            h('button', { type: 'button', class: 'btn', 'data-fk': 'pet-frames-add', title: '选一张格子图或一个 zip，把图加进这只桌宠', onclick: () => file.click() }, '添加图片'), file),
    );
}

/** 预览画布的最长边（CSS 像素） */
const PREVIEW_SIDE = 280;

/**
 * 格子图弹框（第七步起一次可以是几张图 = 同一只的几组动作）：
 *   名字（新导入才有）；每张图各自的行列（按宽高比先猜）、预览（图 + 切分线 + 格子编号）、每格一个动作下拉框（「不用这一格」/ 约定帧名）；
 *   几张图时上面一行「上一张」pet-sheet-prev /「第 i / n 张」pet-sheet-page /「下一张」pet-sheet-next，行列、预览、下拉框都是当前这张的（data-fk 不变）。
 *   对整只统一的：「去掉背景色」pet-sheet-key（任何一张的四角是同一个不透明纯色才出现，默认勾；每张按自己四角的颜色抠）+ 容差 pet-sheet-key-tol；
 *   「像素风」pet-sheet-pixel（新导入才有，默认不勾）。切出来的各格一律裁掉透明边后水平居中、贴底（没有别的对齐方式，用户定的）。
 * 「确定」只在：名字不空、每张的行列都合格、所有图里至少一格是 idle（新导入）/ 至少用一格（追加）时可点。取消 / Esc / 点外面 = null。
 * 给已有的桌宠追加（addTo = 那只的名字）：不问名字、不要求 idle，多一个「替换这些动作原有的帧」pet-sheet-replace（默认不勾），标题写明加到哪一只。
 * @param {ImageBitmap[]} bmps
 * @returns {Promise<{name: string, sheets: Array<{rows, cols, cells: Array<{index: number, label: string}>, key: {r,g,b}|null}>,
 *   replace: boolean, keyOn: boolean, tol: number, pixel: boolean}|null>}
 */
function askSheets(bmps, defName, { addTo = null, presets = [] } = {}) {
    const adding = addTo !== null;
    const n = bmps.length;
    const presetOf = id => PET_SHEET_PRESETS.find(p => p.id === id) ?? null;
    /** 套用一张标准格子图（pet-images.js PET_SHEET_PRESETS）：行列 2×3、六格的动作按表填好；'' = 自己选（格子清回未选，行列照旧可填） */
    const applyPreset = (s, id) => {
        const p = presetOf(id);
        s.preset = p ? p.id : '';
        if (p) { s.rows = p.rows; s.cols = p.cols; s.picks = [...p.cells]; } else s.picks = [];
    };
    // 每张图自己的状态：行列、每格选的动作、预览用的小图和它四角的底色、「这是哪一张」
    const sheets = bmps.map((bmp, si) => {
        const W = bmp.width, H = bmp.height, g0 = guessSheetGrid(W, H);
        const k = Math.min(1, PREVIEW_SIDE / Math.max(W, H));
        const small = document.createElement('canvas');
        small.width = Math.max(1, Math.round(W * k)); small.height = Math.max(1, Math.round(H * k));
        const sctx = small.getContext('2d', { willReadFrequently: true });
        sctx.drawImage(bmp, 0, 0, small.width, small.height);
        const key = cornerKey(sctx.getImageData(0, 0, small.width, small.height).data, small.width, small.height);
        const s = { bmp, W, H, k, small, sctx, key, rows: g0.rows, cols: g0.cols, picks: [], first: si === 0, preset: '' };
        applyPreset(s, presets[si] ?? '');
        return s;
    });
    let cur = 0;
    const S = () => sheets[cur];
    const shell = openDialog('pet-sheet-dialog', adding ? `给「${addTo}」添加图片` : n > 1 ? `导入格子图（${n} 张）` : '导入格子图', { panelClass: 'ph-chat-dlg pet-sheet-dlg' });
    const replace = h('input', { type: 'checkbox', 'data-fk': 'pet-sheet-replace' });
    const name = h('input', { type: 'text', class: 'ph-chat-dlg-input', 'data-fk': 'pet-sheet-name', maxLength: 40, 'aria-label': '名字' });
    name.value = defName;
    const num = (fk, max) => h('input', { type: 'number', min: '1', max: String(max), step: '1', class: 'pet-sheet-num', 'data-fk': fk });
    const rowsIn = num('pet-sheet-rows', PET_SHEET_LIMITS.maxRows);
    const colsIn = num('pet-sheet-cols', PET_SHEET_LIMITS.maxCols);
    // 「这是哪一张」：标准格子图（基础 / 移动 / 互动 / 进阶）或自己选
    const presetSel = h('select', { 'data-fk': 'pet-sheet-preset', 'aria-label': '这是哪一张' },
        ...PET_SHEET_PRESETS.map(p => h('option', { value: p.id }, p.label)), h('option', { value: '' }, '自己选'));
    const canvas = h('canvas', { class: 'pet-sheet-preview', 'data-fk': 'pet-sheet-preview' });
    const anyKey = sheets.some(s => s.key);
    const keyBox = h('input', { type: 'checkbox', 'data-fk': 'pet-sheet-key' });
    keyBox.checked = anyKey;   // 有纯色不透明底：默认勾上
    const tolIn = h('input', { type: 'range', min: String(PET_KEY_LIMITS.tolMin), max: String(PET_KEY_LIMITS.tolMax), step: '5', 'data-fk': 'pet-sheet-key-tol', 'aria-label': '容差', class: 'pet-sheet-tol' });
    tolIn.value = String(PET_KEY_LIMITS.tolDefault);
    const pixelBox = h('input', { type: 'checkbox', 'data-fk': 'pet-sheet-pixel' });   // 像素风（默认不勾；追加时不问，照那只原来的）
    const keyOn = s => !!s.key && keyBox.checked;
    const list = h('div', { class: 'pet-sheet-picks', 'data-fk': 'pet-sheet-picks' });
    const msg = h('p', { class: 'dim pet-sheet-msg', 'data-fk': 'pet-sheet-msg' });
    const prev = h('button', { type: 'button', class: 'btn', 'data-fk': 'pet-sheet-prev' }, '上一张');
    const next = h('button', { type: 'button', class: 'btn', 'data-fk': 'pet-sheet-next' }, '下一张');
    const page = h('span', { 'data-fk': 'pet-sheet-page' });
    const cancel = h('button', { type: 'button', 'data-fk': 'pet-sheet-cancel', onclick: () => shell.close(null) }, '取消');
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'pet-sheet-ok' }, '确定');
    const gridProb = s => sheetGridProblem(s.rows, s.cols, s.W, s.H);
    /** 所有图里用到的格子（按图的顺序拼起来）：给 sheetPicks 判 idle / 至少一格 / 上限 */
    const allPicks = () => sheets.flatMap(s => (gridProb(s) ? [] : s.picks.slice(0, s.rows * s.cols)));

    const draw = () => {
        const s = S();
        canvas.width = s.small.width; canvas.height = s.small.height;
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const okGrid = !gridProb(s);
        canvas.classList.toggle('pet-sheet-keyed', keyOn(s));   // 抠了背景：画布底下垫棋盘格（CSS），看得出哪里透明了
        if (keyOn(s) && okGrid) {
            // 预览在缩小的图上算（不卡）：每格从自己的边往里抠，和真正导入时一样
            s.sctx.clearRect(0, 0, s.small.width, s.small.height);
            s.sctx.drawImage(s.bmp, 0, 0, s.small.width, s.small.height);
            for (const c of sheetCells(s.small.width, s.small.height, s.rows, s.cols)) {
                if (c.w < 1 || c.h < 1) continue;
                const id = s.sctx.getImageData(c.x, c.y, c.w, c.h);
                keyOutPixels(id.data, c.w, c.h, s.key, Number(tolIn.value));
                s.sctx.putImageData(id, c.x, c.y);
            }
            ctx.drawImage(s.small, 0, 0);
        } else ctx.drawImage(s.bmp, 0, 0, canvas.width, canvas.height);
        if (!okGrid) return;
        ctx.strokeStyle = '#ff2d6f'; ctx.lineWidth = 1; ctx.fillStyle = '#ff2d6f'; ctx.font = '11px sans-serif';
        for (const c of sheetCells(s.W, s.H, s.rows, s.cols)) {
            ctx.strokeRect(c.x * s.k + 0.5, c.y * s.k + 0.5, c.w * s.k - 1, c.h * s.k - 1);
            ctx.fillText(String(c.index + 1), c.x * s.k + 3, c.y * s.k + 12);
        }
    };
    const check = () => {
        const bad = sheets.findIndex(gridProb);
        const sp = sheetPicks(allPicks(), { needIdle: !adding });
        const prob = (bad >= 0 ? (n > 1 ? `第 ${bad + 1} 张：` : '') + gridProb(sheets[bad]) : null)
            ?? (adding || name.value.trim() ? null : '要填名字') ?? (sp.ok ? null : sp.error);
        msg.textContent = prob ?? '';
        ok.disabled = !!prob;
    };
    const fillPicks = () => {
        const s = S();
        if (gridProb(s)) { list.replaceChildren(); check(); return; }
        const m = s.rows * s.cols;
        for (let i = 0; i < m; i++) s.picks[i] ??= i === 0 && s.first && !adding ? 'idle' : '';
        list.replaceChildren(...s.picks.slice(0, m).map((v, i) => {
            const sel = h('select', { 'data-fk': `pet-sheet-pick:${i}`, 'aria-label': `第 ${i + 1} 格` },
                h('option', { value: '' }, '不用这一格'),
                ...PET_IMAGE_FRAME_NAMES.map(f => h('option', { value: f }, `${PET_FRAME_LABELS[f] ?? f}（${f}）`)));
            sel.value = v;
            sel.onchange = () => { s.picks[i] = sel.value; check(); };
            return h('label', { class: 'pet-sheet-pick' }, h('span', null, `第 ${i + 1} 格`), sel);
        }));
        check();
    };
    /** 切到第 i 张：行列框、预览、下拉框都换成这一张的 */
    const show = i => {
        cur = Math.min(n - 1, Math.max(0, i));
        rowsIn.value = String(S().rows); colsIn.value = String(S().cols);
        presetSel.value = S().preset;
        page.textContent = `第 ${cur + 1} / ${n} 张`;
        prev.disabled = cur === 0; next.disabled = cur === n - 1;
        draw(); fillPicks();
    };
    const regrid = () => { S().rows = Number(rowsIn.value); S().cols = Number(colsIn.value); draw(); fillPicks(); };
    rowsIn.oninput = regrid; colsIn.oninput = regrid;
    // 换「这是哪一张」：标准图 = 行列和六格一起换掉；自己选 = 格子清回未选（行列留着、可改）。单独改某一格不影响这里（也不变成「自己选」）
    presetSel.onchange = () => { applyPreset(S(), presetSel.value); show(cur); };
    prev.onclick = () => show(cur - 1);
    next.onclick = () => show(cur + 1);
    name.oninput = check;
    ok.onclick = () => {
        check();
        if (ok.disabled) return;
        const out = sheets.map(s => ({ rows: s.rows, cols: s.cols, key: s.key,
            cells: s.picks.slice(0, s.rows * s.cols).map((label, index) => ({ index, label })).filter(c => c.label) }));
        shell.close({ name: name.value.trim(), sheets: out, replace: adding && replace.checked,
            keyOn: anyKey && keyBox.checked, tol: Number(tolIn.value), pixel: !adding && pixelBox.checked });
    };
    keyBox.onchange = draw;
    tolIn.oninput = draw;
    shell.panel.append(
        h('div', { class: 'bk-body imp-body pet-sheet-body' },
            adding ? null : h('label', { class: 'pet-sheet-row' }, h('span', null, '名字'), name),
            anyKey ? h('div', { class: 'pet-sheet-row' }, h('label', { class: 'inline' }, keyBox, ' 去掉背景色'), h('label', { class: 'pet-sheet-row' }, h('span', null, '容差'), tolIn)) : null,
            adding ? null : h('label', { class: 'inline pet-sheet-row' }, pixelBox, ' 像素风（缩放时不模糊）'),
            n > 1 ? h('div', { class: 'pet-sheet-row pet-sheet-pager' }, prev, page, next) : null,
            h('div', { class: 'pet-sheet-row' }, h('label', null, '这是哪一张 ', presetSel), h('label', null, rowsIn, ' 行'), h('label', null, colsIn, ' 列')),
            canvas, list,
            adding ? h('label', { class: 'inline pet-sheet-row' }, replace, ' 替换这些动作原有的帧') : null,
            msg),
        h('div', { class: 'bk-foot' }, cancel, ok));
    document.body.append(shell.overlay);
    show(0);
    (adding ? rowsIn : name).focus();
    return shell.result;
}
