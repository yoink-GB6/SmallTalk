// 桌宠的偏好（2026-12-21）：现在选的是哪只、在不在 RP 页显示、位置；外加「取当前那只的素材包」和「换了就让引擎跟上」。
// 不静态导入任何别的 ui 模块（src/ui/*.js 之间有故意保留的循环依赖；样式页 wallpaper-pages.js 和 app.js 都要引它），
// 只引纯模块（store.js、pet-pack.js、pet-store-format.js）。
//
// 三个 localStorage 键（设备偏好 / 当前选择：不进备份、恢复不动、不发给模型、镜像不写；data-inventory.js 登记）：
//   smalltalk.pet     现在用哪只（2026-12-21 第二步起改义，原来是开关）：没有这个键 = 不用桌宠（样式页「无」）；
//                     'fox' = 自带的狐狸；'u-…' = 导入的那只（IndexedDB pet:<id>）。旧值 '1'（开关开着）当成 'fox'。
//   smalltalk.petRp   「在 RP 页也显示」，默认不勾；只在勾上时写 '1'
//   smalltalk.petPos  位置 {x, y}（0–1 的比例，相对活动范围），拖过一次才写（pet.js 读写，键名放这里集中）
//   smalltalk.petScale 每只的大小倍数 {桌宠id: 0.5–2}（2026-12-22，见下面「每只桌宠的大小」）
//
// 引擎（pet.js）是用到才动态 import 的：选的是「无」时不取素材、不建元素，启动多一个空函数调用而已。

import { store } from '../../../store.js';
import { BUILTIN_PET_ID, isImportedPetId, petKey, normalizePetRecord, packFromRecord, parseBuiltinPet } from '../../../pet-store-format.js';

export const PET_KEY = 'smalltalk.pet';
export const PET_RP_KEY = 'smalltalk.petRp';
export const PET_POS_KEY = 'smalltalk.petPos';
/** 自带素材包的位置（进打包白名单 / 离线缓存，pack-common.mjs PAGE_DIRS 的 pets） */
export const BUILTIN_PET_URL = 'pets/fox.json';

const read = k => { try { return localStorage.getItem(k); } catch { return null; } };
const flag = (k, on) => { try { if (on) localStorage.setItem(k, '1'); else localStorage.removeItem(k); } catch { /* 存不了：只在这次页面里生效 */ } };
const writePetId = id => { try { if (id) localStorage.setItem(PET_KEY, id); else localStorage.removeItem(PET_KEY); } catch { /* 同上 */ } };

/** 现在选的是哪只：'' = 无；'fox' = 自带的；'u-…' = 导入的。旧值 '1' 当成 'fox'；认不出的值当「无」 */
export function currentPetId() {
    const v = read(PET_KEY);
    if (v === '1' || v === BUILTIN_PET_ID) return BUILTIN_PET_ID;
    return isImportedPetId(v) ? v : '';
}
/** 有没有选桌宠（引擎用：选了才出来） */
export const petOn = () => currentPetId() !== '';
export const petRpOn = () => read(PET_RP_KEY) === '1';

let foxRaw = null;   // 自带素材包原文的 Promise（取一次；取失败清掉，下次再取）
/** 自带图片包清单里一帧的文件名：只认 pets/ 下的 <目录>/<名字>.png|webp（清单是我们自己的文件，这里只是别让坏清单去取别处的东西） */
const BUILTIN_FILE_RE = /^[a-z0-9_-]+\/[a-z0-9_.-]+\.(png|webp)$/;
/**
 * 自带的素材包（pets/fox.json）。取不到抛错。
 * 第七步起自带的狐狸是图片包：清单里每帧写的是同目录下的文件 {file, w, h}，这里逐个取回来换成 data URL {src, w, h}
 * （记录、导出、判重都按 data URL 走，和导入的图片包一样）。格子包（旧的 / 测试换上的）原样返回。
 */
export function builtinPetRaw() {
    foxRaw ??= (async () => {
        const base = new URL(BUILTIN_PET_URL, document.baseURI);
        const res = await fetch(base);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const raw = await res.json();
        if (raw?.kind !== 'images' || !raw.frames || typeof raw.frames !== 'object') return raw;
        const frames = {};
        for (const [name, list] of Object.entries(raw.frames)) {
            if (!Array.isArray(list)) continue;
            frames[name] = await Promise.all(list.map(async f => {
                if (typeof f?.src === 'string') return f;
                if (typeof f?.file !== 'string' || !BUILTIN_FILE_RE.test(f.file)) throw new Error('自带桌宠的清单不对');
                const r = await fetch(new URL(f.file, base));
                if (!r.ok) throw new Error('HTTP ' + r.status);
                const blob = new Blob([await r.arrayBuffer()], { type: f.file.endsWith('.webp') ? 'image/webp' : 'image/png' });
                const src = await new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = () => no(fr.error); fr.readAsDataURL(blob); });
                return { src, w: f.w, h: f.h };
            }));
        }
        return { ...raw, frames };
    })();
    foxRaw.catch(() => { foxRaw = null; });
    return foxRaw;
}

/**
 * 当前选的那只的包（两种 kind 都给：格子包 = parsePetPack 的 PetPack，图片包 = parseImagesPack 的 PetImagesPack；引擎 pet.js loadPack 用它，
 * 取帧经 pet.js frameSource，底下是 pet-pack.js petFrames）。选的是「无」= null。
 * 选的那只已经不在了（被删、记录坏了）：清掉偏好（= 无）并返回 null。只是暂时取不到（自带的那份网络不通、读存储出错）：返回 null、不动偏好。
 */
export async function currentPetData() {
    const id = currentPetId();
    if (!id) return null;
    if (id === BUILTIN_PET_ID) {
        try {
            const r = parseBuiltinPet(await builtinPetRaw());   // 第七步起自带的是图片包（两种 kind 都认）
            if (!r.ok) throw new Error(r.error);
            return r.pack;
        } catch (e) { console.warn('桌宠素材没取到：', e?.message ?? e); return null; }
    }
    let rec;
    try { rec = await store.get(petKey(id)); } catch (e) { console.warn('桌宠素材没读出来：', e?.message ?? e); return null; }
    const pack = packFromRecord(normalizePetRecord(rec));
    if (!pack) {
        if (currentPetId() === id) writePetId('');   // 取的途中没被换成别的才清
        return null;
    }
    return pack;
}
/** 旧名字（第二步的签名）：第四步起引擎两种 kind 都会画，和 currentPetData 一样 */
export const currentPetPack = currentPetData;

// ── 语录变了的通知（2026-12-21 第四步）：引擎（pet.js）读当前这只的语录，语录被编辑 / 新写了 / 导入时带进来之后要重读。
//    写语录的只有 pet-talk-ui.js editPetTalk（加 / 改 / 删 / 绑卡都经它），写完调 notifyPetTalkChange；恢复备份后由 ui/backup.js 调 notifyPetTalkChange 通知。
//    放在这个叶子模块里：引擎只引它，不用为了一个通知去引带请求的 pet-talk-ui.js。
const talkSubs = new Set();
/** 订阅：fn(petId)；返回退订函数 */
export function onPetTalkChange(fn) { talkSubs.add(fn); return () => talkSubs.delete(fn); }
/** 某只的语录写进存储之后调 */
export function notifyPetTalkChange(petId) {
    for (const fn of [...talkSubs]) { try { fn(petId); } catch (e) { console.warn('桌宠语录通知', e); } }
}

let mod = null;   // 引擎模块的 Promise（第一次真要用时才 import）
const engine = () => (mod ??= import('./pet.js'));

/** 启动时调一次（app.js 末尾）：选了就把桌宠请出来；「无」什么都不做 */
export function initPet() {
    if (petOn()) engine().then(m => m.startPet()).catch(e => console.warn('桌宠没起来', e));
}

/** 让引擎按现在的选择重来一遍：停掉在的那只，选了就按新的请出来（换了一只、当前那只被覆盖导入时用） */
export async function restartPet() {
    if (mod) (await mod).stopPet();
    if (petOn()) return (await engine()).startPet();
}

/** 样式页点了一格：写偏好（'' = 无），再让引擎当场换 */
export async function choosePet(id) {
    writePetId(id === BUILTIN_PET_ID || isImportedPetId(id) ? id : '');
    return restartPet();
}

/** 旧的开关入口（第一版的样式页勾选框）：开 = 没选过就选自带的狐狸；关 = 无。留着给还按开关写的地方用 */
export const setPetOn = on => choosePet(on ? currentPetId() || BUILTIN_PET_ID : '');

// ── 每只桌宠的大小（2026-12-22）：localStorage smalltalk.petScale = {桌宠id: 倍数}，0.5–2、步长 0.1；1（100%）不写，全是默认时删键；坏数据当没设。
//    设备偏好：不进备份 / 镜像（data-inventory.js 登记）。「编辑桌宠」弹框里的「大小」滑杆写它；删桌宠时删它那一项。
export const PET_SCALE_KEY = 'smalltalk.petScale';
export const PET_SCALE_LIMITS = Object.freeze({ min: 0.5, max: 2, step: 0.1 });
function readScales() {
    try {
        const v = JSON.parse(read(PET_SCALE_KEY) ?? 'null');
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
}
/** 把一个倍数收拾成合法的：按步长取整、夹在 0.5–2；不是数 = 1 */
export function cleanPetScale(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 1;
    const { min, max, step } = PET_SCALE_LIMITS;
    return Math.round(Math.min(max, Math.max(min, n)) / step) / Math.round(1 / step);   // 0.1 步长：先放大成整数再缩回，免得 1.2000000000000002
}
/** 这只的倍数（没设 / 坏数据 = 1） */
export function petScaleOf(id) {
    const v = readScales()[id];
    return typeof v === 'number' && Number.isFinite(v) ? cleanPetScale(v) : 1;
}
function writeScales(all) {
    try {
        if (Object.keys(all).length) localStorage.setItem(PET_SCALE_KEY, JSON.stringify(all));
        else localStorage.removeItem(PET_SCALE_KEY);
    } catch { /* 存不了：只在这次页面里生效 */ }
}
/** 设这只的倍数（1 = 删掉那一项）；页面上的桌宠是这只就当场按新大小摆 */
export async function setPetScale(id, v) {
    const all = readScales();
    const s = cleanPetScale(v);
    if (s === 1) delete all[id]; else all[id] = s;
    writeScales(all);
    if (mod && currentPetId() === id) (await mod).refreshPet();
}
/** 删桌宠时：去掉它那一项 */
export function dropPetScale(id) {
    const all = readScales();
    if (!(id in all)) return;
    delete all[id];
    writeScales(all);
}

/** 「在 RP 页也显示」：写偏好，引擎在的话重新判断一次显示不显示 */
export async function setPetRp(on) {
    flag(PET_RP_KEY, on);
    if (mod) (await mod).refreshPet();
}
