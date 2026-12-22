// 桌宠图片包的导入（2026-12-21 第三步）：解码、缩小、编码（要 canvas），以及"一张格子图"的弹框。
// 纯规则（认文件名、读文件头宽高、上限、切格子、裁透明边后的对齐）在 src/pet-images.js；判重 / 起 id / 写存储走 pet-pack-ui.js storePet。
// 两种来源最后都是同一条路：一串 {label, img:{src,w,h}} → pet-images.js buildImagesPet → storePet。
//
// 每张图：先读文件头里的宽高（imageSizeOf）判绝对上限，过了才 createImageBitmap 解码（动态 webp 只取第一帧；gif 不收），偏大的图在解码这一步就缩小（decodeBytes）；
// 长边缩到 PET_IMG_SIDE（不放大），编成 webp（浏览器编不了 webp 时退回 png），存 data URL。
// 本模块只在函数体里用别的 ui 模块（循环依赖规矩）。

import { store } from '../../../store.js';
import { h, toast } from '../../dom.js';
import { openDialog, askChoice, confirmBox } from '../../dialog.js';
import { readEntry } from '../../../zip.js';
import { PET_IMG_SIDE } from '../../../pet-pack.js';
import { PET_IMG_LIMITS, PET_IMAGE_FRAME_NAMES, PET_FRAME_LABELS, PET_SHEET_LIMITS, imageSizeOf, srcSizeProblem, zipSizeProblem, shrinkTarget, jpegSwapsSides, fitSize, parsePetManifest, nameFromZip,
    buildImagesPet, guessSheetGrid, sheetGridProblem, sheetCells, sheetPicks, cornersTransparent, opaqueBox, alignBoxes, nameFromImageFile,
    mergeImageFrames, dropFrameName, frameDropProblem, petFrameTitle, petFrameSlots, isSheetImageFile, PET_KEY_LIMITS, cornerKey, keyOutPixels,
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

/**
 * 一张图的字节 → 解码好的位图（所有上传入口和 zip 都走这里）。超过绝对上限 / 解不开抛错（中文原因）。
 * 超过 srcSide / srcPixels 的安静地缩小：让浏览器在解码时缩（不先整张解出一大块位图再缩）。
 * pixel = 像素风：用最近邻缩，不糊。返回的位图缩过的话带 petShrunk: true。
 * inZip = 压缩包里的散图：尺寸上限更严（zipSizeProblem，按文件头判，超了不解码）；maxSide = 解码时长边最多留多少（默认 srcSide）。
 */
async function decodeBytes(bytes, type, { pixel = false, inZip = false, maxSide } = {}) {
    const size = imageSizeOf(bytes);
    const prob = inZip ? zipSizeProblem(size) : srcSizeProblem(size);
    if (prob) throw new Error(prob);
    const blob = new Blob([bytes], { type });
    const quality = pixel ? 'pixelated' : 'high';
    // 带旋转信息的照片：解出来的宽高和文件头对调，按对调后的算目标
    const target = shrinkTarget(jpegSwapsSides(bytes) ? { w: size.h, h: size.w } : size, maxSide);
    let bmp;
    // 只给宽、高让浏览器按比例算（万一上面判错了也只是尺寸不准，不会拉变形）
    try { bmp = await createImageBitmap(blob, target ? { resizeWidth: target.w, resizeQuality: quality } : undefined); } catch { throw new Error('这张图解不开（文件坏了或格式不认）'); }
    // 解码后再用位图的实际宽高看一次（文件头可能说小话；有的浏览器不认 resize 选项）
    const real = { w: bmp.width, h: bmp.height };
    const bad = srcSizeProblem(real);
    if (bad) { bmp.close?.(); throw new Error(bad); }
    const still = shrinkTarget(real, maxSide);
    // 差一两个像素是浏览器按比例算高时的取整，不用再缩
    if (still && (real.w - still.w > 2 || real.h - still.h > 2)) {
        const c = document.createElement('canvas');
        c.width = still.w; c.height = still.h;
        const g = c.getContext('2d');
        g.imageSmoothingEnabled = !pixel;
        g.imageSmoothingQuality = 'high';
        g.drawImage(bmp, 0, 0, still.w, still.h);
        bmp.close?.();
        bmp = await createImageBitmap(c);
    }
    if (target) bmp.petShrunk = true;
    return bmp;
}

/**
 * 直接选的一个图片文件 → 解码好的位图（文件字节上限在这里判；大图缩小见 decodeBytes）。失败抛带文件名的错。
 * @param {File} f
 */
export async function decodeImageFile(f, opts) {
    if (f.size > PET_IMG_LIMITS.uploadBytes) throw new Error(`「${f.name}」太大了（单张最多 ${PET_IMG_LIMITS.uploadBytes / 1024 / 1024} MB）`);
    return decodeBytes(new Uint8Array(await f.arrayBuffer()), f.type || 'image/png', opts);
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
    const dec = await decodePackImages(zip, pack.images, budget, { pixel: man.pixel === true });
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

/**
 * zip 里一包散图 → 解码好的位图 [{label, bmp}]（先按文件头判像素上限）。出错 = {error}（已解开的会关掉）。
 * 解码时就缩到长边 ≤ zipWorkSide：整包位图要留到问完「去掉背景色」才编码，按原尺寸拿着 64 张大图有几个 GB。
 */
async function decodePackImages(zip, list, budget, opts) {
    const bmps = [];
    for (const img of list) {
        try {
            const bytes = await readEntry(zip, img.entry, { maxSize: Math.min(PET_IMG_LIMITS.fileBytes, budget.left) });
            budget.left -= bytes.length;
            const bmp = await decodeBytes(bytes, img.type, { ...opts, inZip: true, maxSide: PET_IMG_LIMITS.zipWorkSide });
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
 * 返回 {color, tol} | null（不抠）| false（取消）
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
        // 一次只开一张、用完就关，不用像 decodePackImages 那样在解码时缩
        try { bmp = await decodeBytes(bytes, it.type || 'image/png', { inZip: true }); } catch (e) { return { error: `${it.name}：${e?.message ?? e}` }; }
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

/**
 * 读几张图片文件 → 解码好的位图（任何一张不合格就整批不要，已解开的关掉）。出错 = {error}。
 * 格子图要按原来的清晰度切，不能像 zip 散图那样先缩小，所以改成数总像素：加起来超过 openPixels 就停手不要了（最多多解一张）。
 */
async function decodeImageFiles(files, opts) {
    const bmps = [];
    let open = 0;
    try {
        for (const f of files) {
            const bmp = await decodeImageFile(f, opts);
            bmps.push(bmp);
            open += bmp.width * bmp.height;
            if (open > PET_IMG_LIMITS.openPixels) throw new Error('这几张图加起来太大了，请少选几张，或者先缩小再导入');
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
    let bmps = dec.bmps;
    try {
        const pick = await askSheets(bmps, nameFromImageFile(files[0].name), { presets: defaultSheetPresets(bmps.length) });
        if (!pick) return [];
        // 像素风是在弹框里才勾的，大图那时已经平滑缩过了：按最近邻重解一遍（尺寸一样，行列和选的格子照用）
        if (pick.pixel && bmps.some(b => b.petShrunk)) {
            for (const b of bmps) b.close?.();   // 先关掉旧的再解：两份一起开着就是双倍内存
            bmps = [];
            const again = await decodeImageFiles(files, { pixel: true });
            if (again.error) { toast(`没有导入：${again.error}`, 'error'); return []; }
            bmps = again.bmps;
        }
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
 * 按标准图切好、还不存（2026-12-22）：每张图按它自己的标准图（PET_SHEET_PRESETS 的行列和格子）切，不弹切分弹框；
 * 其余和 importSheetFiles 弹框点了确定之后完全一样（四角是同一个纯色 = 自动去背景、裁边、按身体对齐、缩小）。
 * 切出来的先给用户核对（reviewFrames），点了「保存」才写。「新增桌宠」和「添加整张格子图」共用。
 * @param {Array<{preset: string, file: File}>} slots  按 PET_SHEET_PRESETS 的顺序
 * @param {{needIdle?: boolean, pixel?: boolean, base?: {src, w, h}|null}} [o]  needIdle：新增时要有「待着」；base：给已有的桌宠加图时，拿它的待着帧当对齐的基准
 * @returns {Promise<{cells: PetCell[]} | {error: string}>}  不 toast，由调用方说
 */
export async function cutPresetSheets(slots, { needIdle = true, pixel = false, base = null } = {}) {
    const use = slots.map(s => ({ ...s, p: PET_SHEET_PRESETS.find(p => p.id === s.preset) })).filter(s => s.p && s.file);
    if (!use.length) return { error: '没有图' };
    const dec = await decodeImageFiles(use.map(s => s.file), { pixel });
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
        const sp = sheetPicks(sheets.flatMap(s => s.cells.map(c => c.label)), { needIdle });
        if (!sp.ok) return { error: sp.error };
        const images = cutSheets(bmps, { sheets, keyOn: sheets.some(s => s.key), tol: PET_KEY_LIMITS.tolDefault, pixel }, base && await loadFrame(base));
        // cutSheets 按"图的顺序、再按格子顺序"交回来：和每张标准图的格子一一对上，配上组名、第几帧、显示的名字
        const cells = use.flatMap(s => s.p.cells.map((label, i) => ({ group: s.p.label, label, idx: s.p.cells.slice(0, i).filter(c => c === label).length,
            total: s.p.cells.filter(c => c === label).length })));
        return { cells: cells.map(({ total, ...c }, i) => ({ ...c, name: petFrameTitle(c.label, c.idx, total), img: images[i].img })) };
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
    const empty = use.findIndex((_, i) => !boxes[i]);
    // 说清楚是哪一格：标准图那条路（不弹切分弹框）没有「不用这一格」可选，只能换图
    if (empty >= 0) throw new Error(`「${petFrameTitle(use[empty].label, 0, 1)}」有一格是空的（全透明）：换一张图，或者用「导入文件」在切分框里选「不用这一格」`);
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
// 用户定的：加图不弹选卡、不发任何请求；并完整包重过上限，超了整次不写；一次原子写。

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

/** 一条存着的帧 {src, w, h} → 解码好的 {img, w, h}（对齐、量身高时用） */
async function loadFrame(f) {
    const img = new Image();
    img.src = f.src;
    await img.decode();
    return { img, w: f.w, h: f.h };
}
/** 一只桌宠"平时的样子"那一帧，当别的帧的基准：待着 → 立绘包的 neutral → 随便第一张（和 packFromRecord 顶替 idle 的规矩一致） */
const baseFrameOf = frames => frames.idle?.[0] ?? frames.neutral?.[0] ?? Object.values(frames)[0][0];

/**
 * 单独一张图 → 一帧（「更换」「添加」用）。处理和切格子图时一样：大图缩小、四角同色就抠背景、裁透明边、水平居中贴底、按身体和待着那帧对齐。
 * 比整张切多一步"缩到和原来一样高"：整张切的时候几格一起缩，大小天然一致；单独选的图多大都有，不对着量一下，换上去就会忽大忽小。
 * @param {File} file
 * @param {{label: string, base: {src, w, h}, ref: {src, w, h}, pixel?: boolean}} o
 *   base = 待着那一帧（画布大小用它的，引擎就是按它画的）；ref = 量身高和脚底用的那一帧（同一动作的另一帧 / 被顶掉的这一帧 / 待着）
 * @returns {Promise<{src, w, h}>}
 */
async function singleFrame(file, { label, base, ref, pixel = false }) {
    const bmp = await decodeImageFile(file, { pixel });
    try {
        let key = bitmapKey(bmp), cut, box;
        for (;;) {
            cut = sheetCanvas(bmp, { rows: 1, cols: 1, key, pixel });
            const d = cut.ctx.getImageData(0, 0, cut.W, cut.H).data;
            box = key || cornersTransparent(d, cut.W, cut.H) ? opaqueBox(d, cut.W, cut.H) : { x: 0, y: 0, w: cut.W, h: cut.H };
            if (box || !key) break;
            key = null;   // 整张都是底色，抠完什么都不剩：这张不抠，原样收（同 encodeBitmap）
        }
        if (!box) throw new Error('这张图是空的（全透明）');
        const W = base.w, H = base.h;
        const b = await loadFrame(base), r = ref === base ? b : await loadFrame(ref);
        // ref 在引擎里实际画成什么样（按比例缩进待着的画布、居中贴底，pet.js frameSource paint），量出身子的上下边
        const rc = document.createElement('canvas');
        rc.width = W; rc.height = H;
        const rg = rc.getContext('2d', { willReadFrequently: true });
        const rk = Math.min(1, W / r.w, H / r.h);
        rg.drawImage(r.img, (W - r.w * rk) / 2, H - r.h * rk, r.w * rk, r.h * rk);
        const rb = opaqueBox(rg.getImageData(0, 0, W, H).data, W, H) ?? { y: 0, h: H };
        const foot = rb.y + rb.h;
        const k = Math.min(rb.h / box.h, W / box.w);
        const w = Math.max(1, Math.round(box.w * k)), hh = Math.max(1, Math.round(box.h * k));
        const body = document.createElement('canvas');
        body.width = w; body.height = hh;
        const bg = body.getContext('2d');
        bg.imageSmoothingEnabled = !pixel;
        bg.imageSmoothingQuality = 'high';
        bg.drawImage(cut.canvas, box.x, box.y, box.w, box.h, 0, 0, w, hh);
        const centered = { w: W, h: H, at: [{ dx: Math.floor((W - w) / 2), dy: foot - hh }] };
        const whole = { x: 0, y: 0, w, h: hh };
        // 换的就是待着那帧：它自己是基准，只居中。挪了会超出画布的也只居中（画布不能变宽，不然引擎会把整帧缩小）
        const moved = label === 'idle' ? centered : bodyAlign([{ label, src: body, cell: whole }], [whole], centered, b);
        const at = (moved.w === W && moved.h === H ? moved : centered).at[0];
        const out = document.createElement('canvas');
        out.width = W; out.height = H;
        out.getContext('2d').drawImage(body, at.dx, at.dy);
        return encodeRegion(out, 0, 0, W, H, { pixel });
    } finally { bmp.close?.(); }
}

// ───────────────────────────── 按名字列出每一帧（2026-12-22，用户定的：不要让人自己数第几行第几列）─────────────────────────────
// 「新增桌宠」点生成之后的核对、「添加图片」、「添加整张格子图」的核对，三处画的都是同一种格子（frameCell）。
/** @typedef {{group: string, label: string, idx: number, name: string, img: {src, w, h}|null, skip?: boolean}} PetCell */

/**
 * 开一层弹框：和 openDialog 一样，只是几层叠着时 Esc 只关最上面那层
 * （dialog.js 每层各听各的 Esc，按一下会一起关：在核对页按 Esc 会连表单一起丢，传好的图就没了）。
 */
export function openLayer(fk, title, panelClass) {
    const shell = openDialog(fk, title, { panelClass, onEscape: () => { if ([...document.querySelectorAll('.bk-overlay')].at(-1) === shell.overlay) shell.close(null); } });
    return shell;
}

/** 画一格：缩略图（空位是空框）+ 动作名 + 按钮 */
function frameCell(c, buttons) {
    return h('div', { class: 'pet-frame-cell', 'data-fk': 'pet-frame-cell', 'data-frame': c.label, 'data-idx': String(c.idx), 'data-empty': c.img ? null : '1' },
        h('div', { class: 'pet-frame-pic' }, c.img ? h('img', { src: c.img.src, alt: '', draggable: false }) : null),
        h('div', { class: 'pet-frame-name' }, c.name),
        h('div', { class: 'pet-frame-btns' }, buttons.map(b => h('button', { type: 'button', class: `btn${b.danger ? ' danger' : ''}`, 'data-fk': b.fk, 'aria-label': `${b.text}「${c.name}」`, onclick: b.onclick }, b.text))));
}
/** 一串格子按组（待机 / 移动……）排开，每组一个小标题 */
function frameGroups(cells, draw) {
    const groups = new Map();
    for (const c of cells) groups.set(c.group, [...(groups.get(c.group) ?? []), draw(c)]);
    return [...groups].map(([name, els]) => h('div', { class: 'pet-frame-group' }, h('b', null, name), h('div', { class: 'pet-frame-grid' }, els)));
}
/**
 * 弹框里选单张图的那个隐藏文件框（全框共用一个）。ask(目标) = 记住是给谁选的、打开选文件；选好了调 use(file, 目标)，期间弹框是忙的，出错只提示。
 */
function framePicker(shell, fk, use) {
    let target = null;
    const input = h('input', { type: 'file', hidden: true, accept: 'image/png,image/webp,image/jpeg,.png,.webp,.jpg,.jpeg', 'data-fk': fk });
    input.addEventListener('change', async () => {
        const f = input.files?.[0];
        input.value = '';
        if (!f || !target || shell.busy()) return;
        if (!isSheetImageFile(f)) { toast('只收 png / webp / jpg 图片', 'error'); return; }
        const had = document.activeElement;   // 忙的时候按钮都被禁用、焦点会丢，忙完还回去
        shell.setBusy(true);
        let after = null;
        try { after = await use(f, target); } catch (e) { toast(`没有换上：${e?.message ?? e}`, 'error'); }
        if (shell.closed()) return;
        shell.setBusy(false);
        if (had?.isConnected) had.focus({ preventScroll: true });
        // use 可以交回一个"忙完再做"的函数：要接着弹下一层框的不能在忙的时候弹
        if (typeof after === 'function') await after();
    });
    return { input, ask: t => { target = t; input.click(); } };
}

/**
 * 核对页：切好的每一帧一格，名字 +「更换」（canSkip 时再加「不要」= 这一格不加）。底部「返回」「保存」。后退 / Esc / 点外面 = 返回。
 * cells 原地改（更换 / 不要直接写在传进来的对象上）：返回表单再点生成、图没换过时，换好的还在。
 * @param {{title: string, cells: PetCell[], base?: {src, w, h}|null, pixel?: boolean, canSkip?: boolean, note?: string, onSave: (cells: PetCell[]) => Promise<boolean>}} o
 *   base：这一批里没有「待着」时拿谁当基准；onSave 交回 true = 存好了，关掉；false = 没存成（原因由它自己提示），留在这页
 * @returns {Promise<boolean>} true = 存了；false = 返回
 */
export async function reviewFrames({ title, cells, base = null, pixel = false, canSkip = false, note = '', onSave }) {
    const shell = openLayer('pet-review', title, 'ph-chat-dlg pet-review-dlg');
    const save = h('button', { type: 'button', class: 'btn primary', 'data-fk': 'pet-review-save' }, '保存');
    const back = h('button', { type: 'button', class: 'btn', 'data-fk': 'pet-review-back', onclick: () => shell.close(null) }, '返回');
    const picker = framePicker(shell, 'pet-frame-file', async (file, { cell, el }) => {
        const std = cells.find(c => c.label === 'idle' && !c.skip)?.img ?? base ?? cell.img;
        const ref = cells.find(c => c.label === cell.label && c !== cell)?.img ?? cell.img;
        cell.img = await singleFrame(file, { label: cell.label, base: std, ref, pixel });
        el().querySelector('.pet-frame-pic img').src = cell.img.src;   // 只换这一格的图，别的格不重画
    });
    const draw = cell => {
        const el = frameCell(cell, [
            { text: '更换', fk: 'pet-frame-replace', onclick: () => picker.ask({ cell, el: () => el }) },
            ...(canSkip ? [{ text: '不要', fk: 'pet-frame-skip', onclick: () => { cell.skip = !cell.skip; showSkip(); } }] : []),
        ]);
        const showSkip = () => {
            const btn = el.querySelector('[data-fk="pet-frame-skip"]');
            if (!btn) return;
            el.classList.toggle('pet-frame-off', !!cell.skip);
            btn.textContent = cell.skip ? '要' : '不要';
            btn.setAttribute('aria-label', `${btn.textContent}「${cell.name}」`);
            save.disabled = cells.every(c => c.skip);
        };
        showSkip();
        return el;
    };
    save.onclick = async () => {
        if (shell.busy()) return;
        shell.setBusy(true);
        let done = false;
        try { done = await onSave(cells.filter(c => !c.skip)); } catch (e) { toast(`没有保存：${e?.message ?? e}`, 'error'); }
        shell.setBusy(false);
        if (done) shell.close(true);
    };
    shell.panel.append(
        h('div', { class: 'bk-body imp-body pet-review-body' }, note ? h('p', { class: 'dim', 'data-fk': 'pet-review-note' }, note) : null, frameGroups(cells, draw), picker.input),
        h('div', { class: 'bk-foot' }, back, h('span', { class: 'pet-new-gap' }), save));
    document.body.append(shell.overlay);
    save.focus({ preventScroll: true });
    return !!await shell.result;
}

/** 读一只图片桌宠；不是图片桌宠 / 已经不在了 = null */
async function readImagesPet(petId) {
    const rec = normalizePetRecord(await store.get(petKey(petId)));
    return rec?.kind === 'images' ? rec : null;
}

/**
 * 「「xxx」的动作」（编辑弹框的「查看动作」；2026-12-22 重做，用户定的）：这只现有的每一帧按名字列出来（更换 / 删除，不能删的不给删除按钮），标准动作里还没有的列成空位（添加），
 * 最上面「添加整张格子图」。每一步当场落盘（编辑弹框里别的改动也是这样），底部只有「完成」。
 */
export async function openFramesDialog(petId) {
    const why = phoneWriteBlocked();
    if (why) { toast(why, 'error'); return; }
    let rec = await readImagesPet(petId);
    if (!rec) { toast('这只桌宠不能加图片', 'error'); return; }
    const shell = openLayer('pet-add-dialog', `「${rec.name}」的动作`, 'ph-chat-dlg pet-review-dlg');
    const list = h('div', { class: 'pet-review-body', 'data-fk': 'pet-add-list' });
    /** 写一次、重读、重画。界面上看到的那一帧（was）要是已经变了（别处改过）就不写，免得换错 / 删错 */
    const write = async (cell, fn) => {
        await editFrames(petId, r => ((r.frames[cell.label]?.[cell.idx]?.src ?? null) === (cell.img?.src ?? null) ? fn(r) : { ok: false, error: '这一帧刚刚变过了，重新打开看看' }));
        await redraw();
    };
    const picker = framePicker(shell, 'pet-frame-file', async (file, cell) => {
        const base = baseFrameOf(rec.frames);
        const ref = (rec.frames[cell.label] ?? []).find((_, i) => i !== cell.idx) ?? cell.img ?? base;
        const img = await singleFrame(file, { label: cell.label, base, ref, pixel: rec.pixel === true });
        await write(cell, r => mergeImageFrames(r, [{ label: cell.label, img, at: cell.idx }]));
    });
    const del = async cell => {
        if (!await confirmBox(`删掉「${rec.name}」的「${cell.name}」？`, { title: '删除这一帧', ok: '删除', danger: true })) return;
        // 确认期间可能变成只读、或这一帧已经不能删了：editFrames 和 dropFrameName 里都会再核对一遍
        try { await write(cell, r => dropFrameName(r, cell.label, cell.idx)); } catch (e) { toast(`没有删：${e?.message ?? e}`, 'error'); }
    };
    const draw = c => frameCell(c, c.img
        ? [{ text: '更换', fk: 'pet-frame-replace', onclick: () => picker.ask(c) },
            ...(frameDropProblem(rec, c.label, c.idx) ? [] : [{ text: '删除', fk: 'pet-frame-del', danger: true, onclick: () => del(c) }])]
        : [{ text: '添加', fk: 'pet-frame-add', onclick: () => picker.ask(c) }]);
    const redraw = async () => {
        rec = await readImagesPet(petId) ?? rec;
        list.replaceChildren(...frameGroups(petFrameSlots(rec.frames), draw));
    };
    const sheet = framePicker(shell, 'pet-add-sheet-file', async file => async () => { if (await addSheet(petId, rec, file)) await redraw(); });
    list.replaceChildren(...frameGroups(petFrameSlots(rec.frames), draw));
    const done = h('button', { type: 'button', class: 'btn primary', 'data-fk': 'pet-add-done', onclick: () => shell.close(null) }, '完成');
    shell.panel.append(
        h('div', { class: 'bk-body imp-body pet-review-body' },
            h('div', null, h('button', { type: 'button', class: 'btn', 'data-fk': 'pet-add-sheet', onclick: () => sheet.ask(true) }, '添加整张格子图')),
            list, picker.input, sheet.input),
        h('div', { class: 'bk-foot' }, done));
    document.body.append(shell.overlay);
    done.focus({ preventScroll: true });
    await shell.result;
}

/** 「添加整张格子图」选好了图：问是标准五张里的哪一张 → 按那张自动切 → 核对 → 保存才写。返回 true = 写了 */
async function addSheet(petId, rec, file) {
    const actsOf = p => [...new Set(p.cells)].map(l => petFrameTitle(l, 0, 1)).join('、');
    const sel = h('select', { 'data-fk': 'pet-add-preset', 'aria-label': '这是哪一张' }, PET_SHEET_PRESETS.map(p => h('option', { value: p.id }, p.label)));
    sel.value = defaultSheetPresets(1, Object.keys(rec.frames))[0] || PET_SHEET_PRESETS[0].id;   // 默认 = 这只还缺的第一张
    const acts = h('p', { class: 'dim' });
    const show = () => { acts.textContent = actsOf(PET_SHEET_PRESETS.find(p => p.id === sel.value)); };
    sel.onchange = show;
    show();
    const preset = await askChoice({ fk: 'pet-add-which', title: '这是哪一张', panelClass: 'ph-chat-dlg', body: [h('p', null, sel), acts],
        buttons: [{ text: '取消', value: null, fk: 'pet-add-which-cancel' }, { text: '下一步', value: 'ok', fk: 'pet-add-which-ok', primary: true }], getValue: () => sel.value, focus: 'pet-add-which-ok' });
    if (!preset) return false;
    const base = baseFrameOf(rec.frames), pixel = rec.pixel === true;
    const cut = await cutPresetSheets([{ preset, file }], { needIdle: false, pixel, base });
    if (cut.error) { toast(`没有添加：${cut.error}`, 'error'); return false; }
    return reviewFrames({ title: `给「${rec.name}」添加：${PET_SHEET_PRESETS.find(p => p.id === preset).label}`, cells: cut.cells, base, pixel, canSkip: true,
        note: '保存后，已有的同名帧会换成这里的；点了「不要」的不加，原来的也不动。',
        onSave: async cells => {
            try { await editFrames(petId, r => mergeImageFrames(r, cells.map(c => ({ label: c.label, img: c.img, at: c.idx })))); } catch (e) { toast(`没有添加：${e?.message ?? e}`, 'error'); return false; }
            toast(`给「${rec.name}」加了 ${cells.length} 张图`, 'ok');
            return true;
        } });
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

/**
 * 「编辑桌宠」弹框里，这只是导入的图片桌宠时：素材朝向 + 一张看朝向用的图 +「查看动作」（openFramesDialog，一帧一帧地换 / 删 / 加）。
 * 这里不再列各动作几帧、不再整个删动作（2026-12-22，用户定的：和「查看动作」里重复）。别的（格子包、狐狸、无）：清空 el。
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
    // 素材朝向（两个单选，pet-faces:left / pet-faces:right）：改了就落盘、引擎重来一遍
    const faceRadio = (v, text) => {
        const r = h('input', { type: 'radio', name: `pet-faces-${petId}`, value: v, 'data-fk': `pet-faces:${v}` });
        r.checked = (rec.faces === 'right' ? 'right' : 'left') === v;
        r.onchange = async () => { if (r.checked && !await setPetFaces(petId, v)) await redraw(); };
        return h('label', { class: 'inline' }, r, ` ${text}`);
    };
    // 看朝向用的图：素材原样，故意不跟着上面的单选镜像——用户是拿它判断"素材本来画的是朝哪边"
    const face = baseFrameOf(rec.frames);
    el.replaceChildren(
        h('div', { class: 'pet-faces-row', 'data-fk': 'pet-faces' }, h('span', null, '素材朝向：'), faceRadio('left', '朝左'), faceRadio('right', '朝右')),
        h('div', { class: 'pet-frame-pic pet-faces-preview' }, face ? h('img', { src: face.src, alt: '素材本来的样子', draggable: false, 'data-fk': 'pet-faces-preview' }) : null),
        h('div', { class: 'pet-frames-bar' },
            h('button', { type: 'button', class: 'btn', 'data-fk': 'pet-frames-add', title: '更换、删除、添加每一帧', onclick: async () => { await openFramesDialog(petId); await redraw(); } }, '查看动作')),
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
 * 「确定」只在：名字不空、每张的行列都合格、所有图里至少一格是 idle 时可点。取消 / Esc / 点外面 = null。
 * 只有「导入文件」那条路用它；给已有的桌宠加图 2026-12-22 起按名字来（openFramesDialog），不进这里。
 * @param {ImageBitmap[]} bmps
 * @returns {Promise<{name: string, sheets: Array<{rows, cols, cells: Array<{index: number, label: string}>, key: {r,g,b}|null}>,
 *   keyOn: boolean, tol: number, pixel: boolean}|null>}
 */
function askSheets(bmps, defName, { presets = [] } = {}) {
    const n = bmps.length;
    const presetOf = id => PET_SHEET_PRESETS.find(p => p.id === id) ?? null;
    /** 套用一张标准格子图（pet-images.js PET_SHEET_PRESETS）：行列和每格的动作按表填好；'' = 自己选（格子清回未选，行列照旧可填） */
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
    const shell = openDialog('pet-sheet-dialog', n > 1 ? `导入格子图（${n} 张）` : '导入格子图', { panelClass: 'ph-chat-dlg pet-sheet-dlg' });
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
    const pixelBox = h('input', { type: 'checkbox', 'data-fk': 'pet-sheet-pixel' });   // 像素风（默认不勾）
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
        const sp = sheetPicks(allPicks());
        const prob = (bad >= 0 ? (n > 1 ? `第 ${bad + 1} 张：` : '') + gridProb(sheets[bad]) : null)
            ?? (name.value.trim() ? null : '要填名字') ?? (sp.ok ? null : sp.error);
        msg.textContent = prob ?? '';
        ok.disabled = !!prob;
    };
    const fillPicks = () => {
        const s = S();
        if (gridProb(s)) { list.replaceChildren(); check(); return; }
        const m = s.rows * s.cols;
        for (let i = 0; i < m; i++) s.picks[i] ??= i === 0 && s.first ? 'idle' : '';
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
    // 换「这是哪一张」：标准图 = 行列和每格的动作一起换掉；自己选 = 格子清回未选（行列留着、可改）。单独改某一格不影响这里（也不变成「自己选」）
    presetSel.onchange = () => { applyPreset(S(), presetSel.value); show(cur); };
    prev.onclick = () => show(cur - 1);
    next.onclick = () => show(cur + 1);
    name.oninput = check;
    ok.onclick = () => {
        check();
        if (ok.disabled) return;
        const out = sheets.map(s => ({ rows: s.rows, cols: s.cols, key: s.key,
            cells: s.picks.slice(0, s.rows * s.cols).map((label, index) => ({ index, label })).filter(c => c.label) }));
        shell.close({ name: name.value.trim(), sheets: out,
            keyOn: anyKey && keyBox.checked, tol: Number(tolIn.value), pixel: pixelBox.checked });
    };
    keyBox.onchange = draw;
    tolIn.oninput = draw;
    shell.panel.append(
        h('div', { class: 'bk-body imp-body pet-sheet-body' },
            h('label', { class: 'pet-sheet-row' }, h('span', null, '名字'), name),
            anyKey ? h('div', { class: 'pet-sheet-row' }, h('label', { class: 'inline' }, keyBox, ' 去掉背景色'), h('label', { class: 'pet-sheet-row' }, h('span', null, '容差'), tolIn)) : null,
            h('label', { class: 'inline pet-sheet-row' }, pixelBox, ' 像素风（缩放时不模糊）'),
            n > 1 ? h('div', { class: 'pet-sheet-row pet-sheet-pager' }, prev, page, next) : null,
            h('div', { class: 'pet-sheet-row' }, h('label', null, '这是哪一张 ', presetSel), h('label', null, rowsIn, ' 行'), h('label', null, colsIn, ' 列')),
            canvas, list, msg),
        h('div', { class: 'bk-foot' }, cancel, ok));
    document.body.append(shell.overlay);
    show(0);
    name.focus();
    return shell.result;
}
