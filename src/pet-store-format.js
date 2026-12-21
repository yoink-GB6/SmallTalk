// 桌宠素材包的存储和文件（2026-12-21，第二步）：纯函数——校验导入的文件、做存储记录、导出、备份恢复时的并集。不碰 DOM、不碰存储，单元测试直接跑
// （test/pet-store-format.test.mjs）。契约见 src/types.js 末尾「补记：桌宠素材包的存储」；界面在 src/ui/phone/pet/pet-pack-ui.js、pet-settings.js。
//
// 照主题文件（src/theme-pack.js）的路数：
//   · 自带的只有狐狸（pets/fox.json，id 'fox'；第七步起是图片包，见 parseBuiltinPet），不进存储、删不掉、能导出；
//   · 导入的一只一条记录，IndexedDB 键 pet:<id>，id 一律 u- 开头（自带的 id 不许以 u- 开头，永远撞不上）；
//   · 文件「<名字>.juttu-pet.json」，格式标记 smalltalk-pet（内部标识，不改名）。
// .juttu-pet.json 文件只收 kind:'grid'（字符格子）。kind:'images'（每帧一张图，2026-12-21 第三步）从 zip / 单张格子图导入（src/pet-images.js），
// 记录照样是 pet:<id>，normalizePetRecord / petFingerprint / planPetImport 两种都认。
//
// 校验比 pet-pack.js parsePetPack 多做的几件（parsePetPack 是引擎用的，只管"能不能画"；这里管"能不能收进来、存下来"）：
//   · 整个文件的字数上限（LIMITS.fileChars）、名字长度（超了拒收，不悄悄截断）、调色板字符个数、原始帧数（丢未知帧之前）；
//   · 认不出的帧名（不在 PET_FRAME_NAMES 里的）丢掉，不存——存下来的只有引擎认识的帧；
//   · 只取认识的字段重新拼一份（format / id / name / kind / size / palette / frames），别的字段（脚本之类）一律不进存储；
//   · 颜色只许 #rgb / #rrggbb / #rrggbbaa（parsePetPack 校验），所以任何别的 CSS 都进不来；画图只用 canvas putImageData，从不拼进样式。

import { parsePetPack, PET_FORMAT, PET_VERSION, PET_FRAME_NAMES, PET_MAX_SIDE, PET_MAX_FRAMES } from './pet-pack.js';
import { cleanIdPart, nextFreeId } from './theme-pack.js';   // 起 id 的两个纯函数和主题共用（u-<主体>、撞了 -2、-3）
import { cleanImagesRecord } from './pet-images.js';   // 图片包（kind images）的记录清洗（2026-12-21 第三步）
import { parseImagesPack } from './pet-pack.js';

/** 自带的那只（pets/fox.json 里的 id）；样式页「无」= 空串 */
export const BUILTIN_PET_ID = 'fox';
/** 导出文件的扩展名（用户看得到，写 Juttu） */
export const PET_FILE_EXT = '.juttu-pet.json';
/** 存储键前缀：一只导入的桌宠一条记录 pet:<id>（data-inventory.js STORE_KEYS.pet） */
export const PET_KEY_PREFIX = 'pet:';
export const petKey = id => PET_KEY_PREFIX + id;
/** 导入的 id 一律以 u- 开头（和主题一样的约定） */
export const IMPORTED_PET_PREFIX = 'u-';
const IMPORTED_RE = /^u-[a-z0-9_-]{1,30}$/;
export const isImportedPetId = id => typeof id === 'string' && IMPORTED_RE.test(id);

export const PET_LIMITS = Object.freeze({
    fileChars: 1_000_000,    // 一个文件（一只）的字数：128×128 × 12 帧 ≈ 20 万字，留足余量
    nameChars: 40,           // 名字（按字符算）
    side: PET_MAX_SIDE,      // 宽高（parsePetPack 里校验）
    rawFrames: PET_MAX_FRAMES,   // 文件里写的帧数（丢未知帧之前；parsePetPack 同一个数）
    paletteChars: 64,        // 调色板里的字符个数
});

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = error => ({ ok: false, error });
/** 名字：去控制字符、合并空白、去首尾空白（不截断，长度由调用方判） */
const tidyName = s => String(s ?? '').slice(0, 1000).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
/** 改名用（2026-12-22，「编辑桌宠」的名字一行）：同导入时的清洗，再截到 nameChars 个字。空 = '' */
export const cleanPetName = s => [...tidyName(s)].slice(0, PET_LIMITS.nameChars).join('').trim();

/**
 * 校验并清洗一只桌宠的数据（文件对象，或存储 / 备份里的一条记录——字段相同，只是 id 不同）。只取认识的字段。
 * @param {any} data
 * @returns {{ok: true, fileId: string, pet: PetData, dropped: number} | {ok: false, error: string}}
 *   PetData = {name, kind: 'grid', size: [w, h], palette: {字符: 颜色|null}, frames: {帧名: string[]}}（帧按 PET_FRAME_NAMES 的顺序）
 *   dropped：丢掉了几个认不出的帧名
 */
export function cleanPetData(data) {
    if (!isObj(data)) return bad('文件内容不是一个对象');
    if (data.format !== PET_FORMAT) return bad('这个文件不是 Juttu 的桌宠素材包');
    if (Number.isInteger(data.version) && data.version > PET_VERSION) return bad('这个素材包是更新版本的 Juttu 导出的，这个版本认不出来');
    if (data.version !== PET_VERSION) return bad('素材包的版本号不对');
    // 图片包（kind images）只从 zip 或单张格子图导入（src/pet-images.js），不收 JSON 文件里内嵌的
    if (data.kind === 'images') return bad('图片素材包要导入 zip（散的图片 + pet.json）或一张格子图，这种 .json 文件只收像素格子画（kind: grid）');
    if (data.kind !== 'grid') return bad('素材包的种类认不出来（kind 要是 grid）');
    const name = tidyName(data.name);
    if (!name) return bad('素材包没有名字');
    if ([...name].length > PET_LIMITS.nameChars) return bad(`名字太长了（最多 ${PET_LIMITS.nameChars} 个字）`);
    if (!isObj(data.palette)) return bad('素材包里没有调色板（palette）');
    if (Object.keys(data.palette).length > PET_LIMITS.paletteChars) return bad(`调色板里的颜色太多了（最多 ${PET_LIMITS.paletteChars} 个）`);
    if (!isObj(data.frames)) return bad('素材包里没有帧（frames）');
    const names = Object.keys(data.frames);
    if (names.length > PET_LIMITS.rawFrames) return bad(`帧太多了（最多 ${PET_LIMITS.rawFrames} 帧）`);
    // 只留引擎认识的帧名（按约定顺序），别的丢掉
    const known = PET_FRAME_NAMES.filter(n => Object.hasOwn(data.frames, n));
    const dropped = names.length - known.length;
    const frames = Object.fromEntries(known.map(n => [n, data.frames[n]]));
    const r = parsePetPack({ format: PET_FORMAT, version: PET_VERSION, id: data.id, name, kind: 'grid', size: data.size, palette: data.palette, frames });
    if (!r.ok) return r;
    const pet = {
        name,
        kind: 'grid',
        size: [r.pack.w, r.pack.h],
        // 已经校验过：键是单个字符，值是 #hex 或 null。fromEntries 建的是普通的自有属性（'__proto__' 这种键也不会改原型）。
        // '.' 永远透明，parsePetPack 不看它的值：一律存成 null（不让它夹带任意字符串进存储）
        palette: Object.fromEntries(Object.entries(data.palette).map(([k, v]) => [k, v === null || k === '.' ? null : String(v)])),
        frames: Object.fromEntries(known.map(n => [n, frames[n].map(String)])),
    };
    return { ok: true, fileId: String(data.id), pet, dropped };
}

/**
 * 桌宠文件的文字 → 清洗好的数据。坏文件 / 超限 → {ok: false, error}（给人看的中文）。
 * @param {string} text
 */
export function parsePetFile(text) {
    if (typeof text !== 'string') return bad('读不出文件内容');
    if (text.length > PET_LIMITS.fileChars) return bad(`文件太大了（一只桌宠最多 ${PET_LIMITS.fileChars / 10000} 万字）`);
    let data;
    try { data = JSON.parse(text); } catch { return bad('这个文件不是 JSON，不像 Juttu 的桌宠素材包'); }
    return cleanPetData(data);
}

/**
 * 清洗好的数据 → 存储里的记录（PetRecord）。
 * @param {{pet: Object}} parsed  cleanPetData / parsePetFile 的 ok 结果
 * @param {string} id   u-…
 */
export function makePetRecord(parsed, id, now = new Date()) {
    const p = parsed.pet;
    return { v: 1, id, name: p.name, kind: 'grid', size: p.size, palette: p.palette, frames: p.frames, importedAt: now.toISOString() };
}

/** 记录 → 素材包原样（parsePetPack 能吃的那种；id 就是记录 id） */
export const recordToPetRaw = rec => ({ format: PET_FORMAT, version: PET_VERSION, id: rec.id, name: rec.name, kind: 'grid', size: rec.size, palette: rec.palette, frames: rec.frames });

/**
 * 图片包（kind images，2026-12-21 第三步）：buildImagesPet 的 pet → 存储里的记录。
 * PetImagesRecord = { v: 1, id, name, kind: 'images', frames: { 帧名: [{src, w, h}] }, importedAt }
 */
export function makeImagesRecord(pet, id, now = new Date()) {
    return { v: 1, id, name: pet.name, kind: 'images', frames: pet.frames, importedAt: now.toISOString() };
}

/** 读入存储 / 备份里的一条记录：形状不对 = null（读档容错：坏记录当没有，页面照常打开）。两种 kind 都认 */
export function normalizePetRecord(rec) {
    if (!isObj(rec) || !isImportedPetId(rec.id)) return null;
    if (rec.kind === 'images') {
        const c = cleanImagesRecord(rec);
        return c ? { v: 1, id: rec.id, ...c, importedAt: typeof rec.importedAt === 'string' ? rec.importedAt : '' } : null;
    }
    const r = cleanPetData(recordToPetRaw(rec));
    if (!r.ok) return null;
    const out = makePetRecord(r, rec.id);
    out.importedAt = typeof rec.importedAt === 'string' ? rec.importedAt : '';
    return out;
}

/** 导入过的记录 → 导出文件对象：文件里的 id = 记录 id 去掉 u-（再导回来还是同一个 id，会问覆盖还是另存） */
export function packImportedPet(rec, now = new Date()) {
    return { format: PET_FORMAT, version: PET_VERSION, exportedAt: now.toISOString(), id: String(rec.id).slice(IMPORTED_PET_PREFIX.length),
        name: rec.name, kind: 'grid', size: rec.size, palette: rec.palette, frames: rec.frames };
}

/** 自带的素材包（pets/fox.json 的内容）→ 导出文件对象（同样过一遍清洗：只带认识的字段和帧）。坏了抛错 */
export function packBuiltinPet(raw, now = new Date()) {
    const r = cleanPetData(raw);
    if (!r.ok) throw new Error(r.error);
    const p = r.pet;
    return { format: PET_FORMAT, version: PET_VERSION, exportedAt: now.toISOString(), id: r.fileId, name: p.name, kind: 'grid', size: p.size, palette: p.palette, frames: p.frames };
}

/**
 * 自带的那只（pets/fox.json 的内容）→ {pet（清洗过的数据：判重 / 导出用）, pack（引擎 / 预览用）}。两种 kind 都认：
 *   第七步起自带的狐狸是图片包（kind 'images'：frames 里是 data URL，同 PetImagesRecord 的 frames；可带 faces / pixel），旧的格子版挪成了测试夹具。
 * 坏了 = {ok: false, error}。
 */
export function parseBuiltinPet(raw) {
    if (raw?.kind === 'images') {
        const c = cleanImagesRecord(raw);
        if (!c) return bad('自带的桌宠素材坏了');
        const r = parseImagesPack({ ...c, id: BUILTIN_PET_ID });
        return r.ok ? { ok: true, pet: c, pack: r.pack } : r;
    }
    const c = cleanPetData(raw);
    if (!c.ok) return c;
    const r = parsePetPack(raw);
    return r.ok ? { ok: true, pet: c.pet, pack: r.pack } : r;
}

/** 导出文件名：「<名字>.juttu-pet.json」（文件名里不能用的字符换掉） */
export function petFileName(name) {
    const stem = String(name ?? '').slice(0, 200).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 60) || 'pet';
    return stem + PET_FILE_EXT;
}

/** 导入时起的 id：u- + 文件里的 id（清洗成小写、[a-z0-9_-]）；撞了另找 -2、-3。清洗完是空的（中文名字之类）叫 pet（cleanIdPart 的兜底是 theme，换掉） */
export const importedPetIdBase = fileId => {
    const raw = String(fileId ?? '').slice(0, 200).toLowerCase().replace(/[^a-z0-9_-]+/g, '');
    return IMPORTED_PET_PREFIX + (raw.replace(/[-_]/g, '') ? cleanIdPart(fileId) : 'pet');
};

/** 存储里的记录（任一种 kind，normalizePetRecord 过的）→ 引擎用的包（pet-pack.js 的 PetPack / PetImagesPack）。坏了 = null */
export function packFromRecord(rec) {
    if (!rec) return null;
    const r = rec.kind === 'images' ? parseImagesPack(rec) : parsePetPack(recordToPetRaw(rec));
    return r.ok ? r.pack : null;
}
export { nextFreeId as nextFreePetId };

/**
 * 内容指纹：只比"画的是什么"（名字、尺寸、调色板、各帧），不比 id、导入时间这些状态。
 * 用在：导入时"一模一样的已经有了"、备份恢复时判重。调色板按字符排序（写的顺序不同不算不同）。
 * @param {{name, size, palette, frames}} p  清洗过的数据（PetData 或 PetRecord）
 */
export function petFingerprint(p) {
    // 图片包：名字 + 各帧的图（按帧名、序号）。图是几十 KB 的 data URL，拼起来再取两个 53 位哈希，不留整串在内存里比
    if (p?.kind === 'images') {
        let a = 0x811c9dc5 ^ 0, b = 0x9747b28c;
        const feed = s => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); } };
        feed(String(p.name)); feed('\u0001');
        for (const n of Object.keys(p.frames ?? {}).sort()) { feed(n); for (const f of p.frames[n]) { feed('\u0002'); feed(String(f.src)); } feed('\u0003'); }
        return `images:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}:${Object.keys(p.frames ?? {}).length}`;
    }
    const pal = Object.keys(p.palette ?? {}).sort().map(k => [k, p.palette[k] === null ? null : String(p.palette[k]).toLowerCase()]);
    const fr = PET_FRAME_NAMES.filter(n => Object.hasOwn(p.frames ?? {}, n)).map(n => [n, p.frames[n]]);
    return JSON.stringify([p.name, p.size, pal, fr]);
}

/**
 * 整体备份 / 镜像恢复时的桌宠：取并集，只比内容（petFingerprint）——
 *   · 和本机某一只（或这批里前面的某一只）一模一样 = 跳过（本机那只不改）；
 *   · 不一样、id 却被本机占了 = 换一个没人用的 id 加进来（本机那只不改、不删）；
 *   · 形状不对 = 跳过并记一条。空浏览器同样（本来就没有，全部加进来）。
 *   · 一次最多看备份里的前 PET_RESTORE_MAX 条，后面的整批计入跳过（一个坏备份不能把主线程拖死）。
 * 结果里的 id 互不重复，也不和 takenIds / 本机记录的 id 重复。
 * @param {any} list        备份顶层的 pets
 * @param {any[]} existing  本机已有的记录（存储里原样读出来的，坏的不参与判重）
 * @param {Iterable<string>} [takenIds]  本机已占的 id（按存储键算：pet:<id> 去掉前缀）——值坏了的键也占着 id，不能再写
 * @returns {{records: Object[], added: number, dup: number, skipped: string[], idMap: Map<string, string>}}
 *   idMap（2026-12-21 第三步，语录要跟着桌宠走）：备份里的 id → 本机的 id（加进来的 = 新 id；判为重复的 = 本机那只的 id）
 */
export function planPetImport(list, existing, takenIds = []) {
    const out = { records: [], added: 0, dup: 0, skipped: [], idMap: new Map() };
    if (!Array.isArray(list)) return out;
    const mine = (Array.isArray(existing) ? existing : []).map(normalizePetRecord).filter(Boolean);
    const taken = new Set([...takenIds].filter(id => typeof id === 'string'));
    for (const r of Array.isArray(existing) ? existing : []) if (typeof r?.id === 'string') taken.add(r.id);
    const seen = new Map(mine.map(r => [petFingerprint(r), r.id]));   // 指纹 → 本机（或这批里先加进来的）那只的 id
    const nextN = new Map();   // base id → 下一个试的序号（同一个 base 撞很多次时不再每次从 -2 数起）
    /** base 被占了：从记下的序号往后找一个空号（总长 ≤ 32，和 isImportedPetId 一致）。序号单调递增，整批最多走 list 长度 + 已占数 步 */
    const freeId = base => {
        for (let n = nextN.get(base) ?? 2; ; n++) {
            const suf = `-${n}`;
            const id = base.slice(0, 32 - suf.length).replace(/[-_]+$/, '') + suf;
            if (!taken.has(id) && isImportedPetId(id)) { nextN.set(base, n + 1); return id; }
        }
    };
    const head = list.slice(0, PET_RESTORE_MAX);
    if (list.length > head.length) out.skipped.push(`${list.length - head.length} 只桌宠（一次恢复最多带 ${PET_RESTORE_MAX} 只）`);
    for (const item of head) {
        const rec = normalizePetRecord(item);
        if (!rec) { out.skipped.push(`桌宠「${tidyName(item?.name).slice(0, PET_LIMITS.nameChars) || '?'}」`); continue; }
        const fp = petFingerprint(rec);
        if (seen.has(fp)) { out.dup++; if (!out.idMap.has(rec.id)) out.idMap.set(rec.id, seen.get(fp)); continue; }
        const id = taken.has(rec.id) ? freeId(rec.id) : rec.id;
        seen.set(fp, id);
        taken.add(id);
        if (!out.idMap.has(rec.id)) out.idMap.set(rec.id, id);
        out.records.push({ ...rec, id });
        out.added++;
    }
    return out;
}
/** 一次整体备份恢复最多带进来几只桌宠（多出来的计入跳过） */
export const PET_RESTORE_MAX = 500;
