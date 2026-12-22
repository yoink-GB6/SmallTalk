// 桌宠素材包的读写（2026-12-21，第二步；第三步加了图片包和语录）：列出有哪几只、导入、导出、删除。
// 纯逻辑（校验、清洗、记录形状、指纹）在 src/pet-store-format.js / src/pet-images.js；画样式页那一栏在 pet-settings.js；当前选哪只在 pet-prefs.js；
// 图片的解码 / 缩小 / 格子图弹框在 pet-images-ui.js；语录和"让角色卡写台词"在 pet-talk-ui.js。
// 契约见 src/types.js 末尾「补记：桌宠素材包的存储」「补记：桌宠图片包和语录」。做法照主题文件（src/ui/theme-pack-ui.js）：
//   导入（第七步起：一次只导一只，文件框可多选，规则见 importPetFiles）：「导入桌宠」的文件框收三种——
//     · 一个 .juttu-pet.json（格子画，一只）：过 parsePetFile（坏文件 / 超限 → 说原因，什么都不写）；
//     · 一个 zip = 一只：一个 .juttu-pet.json，或一包散图（可带 pet.json；酒馆立绘包也是这种；没有 pet.json 时所有图必须在同一层）；
//       装着好几只的 zip 拒收；
//     · 一张或几张图片（png / webp / jpg）= 一只的格子图：弹框里每张填行列、给每格选动作（pet-images-ui.js importSheetFiles）。
//   每只都走 storePet：和已有的某一只（含自带的狐狸）一模一样 = 不导入，说一声「已经有了」→ 起 id（u- + 文件里的 id / 名字）→
//     这个 id 已经有了、名字也一样就问「另存一只 / 覆盖 / 取消」（默认焦点在「另存一只」）；名字不一样直接另存 → 写进存储 pet:<id>。
//     导入后不自动换过去（和主题一样，点那一格才换）。覆盖的正好是当前那只：让引擎按新的重来一遍。
//   导入成功一只后：文件里带的语录写进 pettalk:<id>，再弹框问「要让哪张角色卡给它写台词吗？」（pet-talk-ui.js）。
//   导出 / 删除：样式页每只格子右上角的菜单（第五步，一次一只；选择模式没了）。
//   删除：确认一次 → 删存储里那条和它的语录 pettalk:<id>（真删）→ 删的里面有当前那只 = 变成「无」。自带的狐狸删不掉。
// 写之前过手机的写闸（只读标签页、停止保存、正在恢复备份时不写，phone-store.js phoneWriteBlocked），和样式页的壁纸、主题一样。
// 本模块只在函数体里用别的 ui 模块（src/ui/*.js 之间有故意保留的循环依赖）。

import { store } from '../../../store.js';
import { h, toast, download } from '../../dom.js';
import { askChoice, confirmBox } from '../../dialog.js';
import { openZip, readEntry, buildZip } from '../../../zip.js';
import { BUILTIN_PET_ID, PET_KEY_PREFIX, PET_FILE_EXT, PET_LIMITS, petKey, parsePetFile, makePetRecord, makeImagesRecord, normalizePetRecord,
    packImportedPet, packBuiltinPet, parseBuiltinPet, petFileName, importedPetIdBase, nextFreePetId, petFingerprint, packFromRecord, cleanPetName } from '../../../pet-store-format.js';
import { planImageZip, buildImagesPet, imagesPetFiles, dataUrlBytes, PET_IMG_LIMITS, isSheetImageFile, planShimeji, petImagePathInfo, nameFromZip } from '../../../pet-images.js';
import { petTalkKey, normalizePetTalk, cleanTalkLines } from '../../../pet-talk.js';
import { builtinPetRaw, currentPetId, choosePet, restartPet, dropPetScale } from './pet-prefs.js';
import { phoneWriteBlocked } from '../phone-store.js';   // 只在函数体里调用
import { importImagePack, importSheetFiles, importShimeji } from './pet-images-ui.js';   // 只在函数体里调用
import { addTalkLines, offerCardAfterImport } from './pet-talk-ui.js';   // 只在函数体里调用

/** 导入 zip 的上限：条目数、.juttu-pet.json 解压后总大小（超了整包拒收）。图片包另有 PET_IMG_LIMITS */
export const PET_ZIP_LIMITS = Object.freeze({ entries: PET_IMG_LIMITS.zipEntries, totalBytes: 32 * 1024 * 1024 });

/**
 * 有哪几只：自带的狐狸在最前（取不到素材时也列出来，只是没有 pack），后面是导入的（按导入时间）。坏记录不列（读档容错）。
 * pack：格子包是 parsePetPack 的 PetPack，图片包是 parseImagesPack 的 PetImagesPack（看 pack.kind）。
 * @returns {Promise<Array<{id: string, name: string, builtin: boolean, pack: Object|null, rec?: Object}>>}
 */
export async function listPets() {
    const out = [];
    let fox = null;
    try { const r = parseBuiltinPet(await builtinPetRaw()); if (r.ok) fox = r.pack; } catch { /* 网络不通：狐狸那格没有预览 */ }
    out.push({ id: BUILTIN_PET_ID, name: fox?.name ?? '小狐狸', builtin: true, pack: fox });
    for (const rec of await readImportedPets()) {
        const pack = packFromRecord(rec);
        if (pack) out.push({ id: rec.id, name: rec.name, builtin: false, pack, rec });
    }
    return out;
}

/** 存储里导入的全部（清洗过的记录，按导入时间排；坏的跳过） */
async function readImportedPets() {
    const keys = await store.keys(PET_KEY_PREFIX);
    const vals = keys.length ? await store.getMany(keys) : [];
    return vals.map((v, i) => (v && v.id === keys[i].slice(PET_KEY_PREFIX.length) ? normalizePetRecord(v) : null)).filter(Boolean)
        .sort((a, b) => String(a.importedAt).localeCompare(String(b.importedAt)));
}

/** 一只的语录（导出时带上；读不出 = 没有） */
async function linesOf(id) {
    try { return normalizePetTalk(await store.get(petTalkKey(id)))?.lines ?? []; } catch { return []; }
}

/** 导出文件名的主体（去掉 .juttu-pet.json） */
const stemOf = name => petFileName(name).slice(0, -PET_FILE_EXT.length);

/**
 * 做出一只的导出文件（不下载）。测试直接调它看文件内容。
 *   格子包 / 狐狸：一个 .juttu-pet.json（文字）；有语录时多一个 lines 字段。
 *   图片包：zip 的条目清单（散图 + pet.json），fileName 是「<名字>.zip」。
 * @param {string} id  'fox' 或 u-…
 * @returns {Promise<{fileName: string, text?: string, entries?: Array<{name: string, data: Uint8Array}>}>}
 */
export async function buildPetFile(id) {
    const lines = await linesOf(id);
    const withLines = f => (lines.length ? { ...f, lines } : f);
    let rec;
    if (id === BUILTIN_PET_ID) {
        const raw = await builtinPetRaw();
        if (raw?.kind !== 'images') {
            const file = packBuiltinPet(raw);
            return { fileName: petFileName(file.name), text: JSON.stringify(withLines(file)) };
        }
        // 第七步：自带的狐狸是图片包，导出成和导入的图片包一样的 zip（pet.json 里 id 是 fox）
        const b = parseBuiltinPet(raw);
        if (!b.ok) throw new Error(b.error);
        rec = { ...b.pet, id: BUILTIN_PET_ID };
    } else rec = normalizePetRecord(await store.get(petKey(id)));
    if (!rec) throw new Error('这只桌宠找不到了');
    if (rec.kind === 'images') {
        const enc = new TextEncoder();
        const entries = imagesPetFiles(rec, lines).map(f => ({ name: f.path, data: f.text !== undefined ? enc.encode(f.text) : dataUrlBytes(f.dataUrl) }));
        return { fileName: `${stemOf(rec.name)}.zip`, entries };
    }
    return { fileName: petFileName(rec.name), text: JSON.stringify(withLines(packImportedPet(rec))) };
}

/**
 * 格子右上角菜单的「导出」（第五步；原来选择模式里能一次导几只打成 zip，选择模式去掉了，这里只导一只）：
 * 格子包 / 狐狸 = 下载一个 .juttu-pet.json；图片包 = 一个 zip（散图 + pet.json）。返回 true = 导出了。
 * @param {string} id
 */
export async function exportPet(id) {
    try {
        const f = await buildPetFile(id);
        if (f.entries) download(f.fileName, await buildZip(f.entries));
        else download(f.fileName, new Blob([f.text], { type: 'application/json' }));
        return true;
    } catch (e) {
        toast(`导出失败：${e?.message ?? e}`, 'error');
        return false;
    }
}

/** 一次选了不能导的组合时的提示（第七步，用户定的：一次只导一只） */
export const PET_ONE_AT_A_TIME = '一次只能导入一只桌宠：选一个 zip、一个 .juttu-pet.json，或者一张 / 几张图片（几张图 = 同一只的几组动作），不能混着选';

/**
 * 「导入桌宠」选了文件之后（第七步起文件框可多选）。返回写进去的 id 列表（最多一个）；什么都没导入 = []。
 *   · 一张或几张图片（png / webp / jpg）= 一只新桌宠，进多图格子图弹框（pet-images-ui.js importSheetFiles）；
 *   · 一个 zip = 一只（散图 zip / 带 pet.json 的导出包 / 一个 .juttu-pet.json）；装着好几只的 zip 拒收；
 *   · 一个 .juttu-pet.json = 一只格子包；
 *   · 别的组合（图片 + zip、几个 zip、几个 json）拒收，说原因（PET_ONE_AT_A_TIME）。
 * 导进一只时，接着问要不要让角色卡写台词（不等它写完：写台词的请求在后台跑，结果另有提示）。
 * @param {File[]|FileList|File} files
 */
export async function importPetFiles(files) {
    try {
        const list = files instanceof Blob ? [files] : [...files];
        if (!list.length) return [];
        const blocked = phoneWriteBlocked();
        if (blocked) { toast(blocked, 'error'); return []; }
        let got;
        const zips = [];
        for (const f of list) if (await looksLikeZip(f)) zips.push(f);
        // 一批图的文件名全是 shime<数字>（Shimeji-ee 的素材）：不弹切分框，按固定表直接导（pet-images.js PET_SHIMEJI_MAP）
        if (!zips.length && list.every(isSheetImageFile) && planShimeji(list.map(f => f.name))) {
            got = shimejiResult(await importShimeji(list.map(f => ({ name: f.name, type: f.type, read: async () => new Uint8Array(await f.arrayBuffer()) })),
                (f0 => (f0 ? nameFromZip(f0) : '桌宠'))((list[0].webkitRelativePath || '').split('/').slice(-2, -1)[0])));
        } else if (!zips.length && list.every(isSheetImageFile)) got = await importSheetFiles(list);
        else if (list.length > 1) { toast(`没有导入：${PET_ONE_AT_A_TIME}`, 'error'); return []; }
        else if (zips.length) got = await importZip(list[0]);
        else got = await importJsonFile(list[0]);
        // 只导进一只：问选卡（不等它答：样式页的格子先画出来）
        if (got.length === 1) offerCardAfterImport(got[0]).catch(e => console.warn('桌宠：选卡弹框', e));
        return got;
    } catch (e) {
        console.error('导入桌宠失败', e);
        toast(`没有导入：${e?.message ?? e}`, 'error');
        return [];
    }
}
/**
 * 改名（2026-12-22，「编辑桌宠」弹框的名字一行）：把导入的这一只（格子 / 图片都行）的名字写回 pet:<id>（一个事务，只改 name）。
 * 名字按导入时的规矩清洗、截长（cleanPetName）；清洗后为空 / 和原名一样 = 不写。自带的狐狸没有记录，改不了。
 * 只读页 / 停止保存 / 恢复中不写，抛带原因的 Error。返回写进去的新名字（没写 = 原名）。
 * 名字算在"内容一模一样"的指纹里（pet-store-format.js petFingerprint，没改）：改名后再恢复改名前的备份，会被当成另一只多出一份。
 * @param {string} id
 * @param {string} raw
 */
export async function renamePet(id, raw) {
    if (id === BUILTIN_PET_ID) throw new Error('自带的狐狸不能改名');
    const why = phoneWriteBlocked();
    if (why) throw new Error(why);
    const name = cleanPetName(raw);
    const key = petKey(id);
    let out = null;
    await store.transact([key], ([old]) => {
        const rec = normalizePetRecord(old);
        if (!rec || old.id !== id) throw new Error('这只桌宠已经不在了');
        out = rec.name;
        if (!name || name === rec.name) return [];
        out = name;
        return [{ set: key, value: { ...old, name } }];
    });
    return out;
}

/**
 * 「新增桌宠」核对页的「保存」（2026-12-22）：切好、核对过的帧（pet-images-ui.js cutPresetSheets → reviewFrames）写成一只新桌宠，成功后照常问选卡。
 * 不 toast 失败：返回 {error} / {dup} 让核对页留着、调用方说原因；成功 = {id, name}；撞 id 时选了取消 = {}。
 * @param {string} name
 * @param {Array<{label: string, img: {src, w, h}}>} cells
 */
export async function importPresetPet(name, cells) {
    const blocked = phoneWriteBlocked();
    if (blocked) return { error: blocked };
    try {
        const built = buildImagesPet({ name, images: cells });
        if (!built.ok) return { error: built.error };
        const r = await storePet(built.pet, name, id => makeImagesRecord(built.pet, id));
        if (r.id) offerCardAfterImport(r.id).catch(e => console.warn('桌宠：选卡弹框', e));
        return r;
    } catch (e) {
        console.error('新增桌宠失败', e);
        return { error: String(e?.message ?? e) };
    }
}

/** 旧入口（一个文件）：等于 importPetFiles([file]) */
export const importPetFile = file => importPetFiles([file]);

async function importJsonFile(file) {
    if (file.size > PET_LIMITS.fileChars * 4) { toast('没有导入：文件太大了', 'error'); return []; }
    let text;
    try { text = await file.text(); } catch { toast('没有导入：读不出这个文件', 'error'); return []; }
    const r = await importText(text);
    if (r.error) toast(`没有导入：${r.error}`, 'error');
    else if (r.dup) toast(`没有导入：「${r.dup}」已经有了`, 'ok');
    else if (r.id) toast(`已导入桌宠「${r.name}」${r.dropped ? `（${r.dropped} 个认不出的帧没要）` : ''}`, 'ok');
    return r.id ? [r.id] : [];
}

/** Shimeji 素材导完的提示（和别的入口同样的说法）→ 导进来的 id 列表 */
function shimejiResult(r) {
    if (r.error) toast(`没有导入：${r.error}`, 'error');
    else if (r.dup) toast(`没有导入：「${r.dup}」已经有了`, 'ok');
    else if (r.id) toast(`已导入桌宠「${r.name}」（Shimeji 素材）`, 'ok');
    return r.id ? [r.id] : [];
}

/** 看开头两个字节是不是 PK（zip）；名字以 .zip 结尾也算 */
async function looksLikeZip(file) {
    if (/\.zip$/i.test(file.name ?? '')) return true;
    try { const b = new Uint8Array(await file.slice(0, 2).arrayBuffer()); return b[0] === 0x50 && b[1] === 0x4B; } catch { return false; }
}

/**
 * zip（第七步起一个 zip = 一只）：里面要么是一个 .juttu-pet.json（格子包），要么是一包散图（可带 pet.json；pet-images.js planImageZip）。
 * 装着好几只（几个 .juttu-pet.json / 几个带 pet.json 的文件夹 / .juttu-pet.json 和带 pet.json 的图片包同时有）= 拒收，说「一次只能导入一只」，什么都不写。
 * 条目数 / 解压大小超了整包拒收；有 .juttu-pet.json 时，没有 pet.json 的散图跳过。
 */
async function importZip(file) {
    let zip;
    try { zip = await openZip(file); } catch (e) { toast(`没有导入：这个 zip 打不开（${e?.message ?? e}）`, 'error'); return []; }
    const files = zip.entries.filter(e => !e.isDirectory);
    if (files.length > PET_ZIP_LIMITS.entries) { toast(`没有导入：包里的文件太多了（最多 ${PET_ZIP_LIMITS.entries} 个）`, 'error'); return []; }
    const pets = files.filter(e => e.path && e.path.toLowerCase().endsWith(PET_FILE_EXT) && !e.encrypted);
    // Shimeji-ee 的素材：包里的图全是 shime<数字>（可以在某个子文件夹里；别的不是图的文件不管）→ 按固定表直接导，不弹框
    const imgs = pets.length ? [] : files.filter(e => !e.encrypted && petImagePathInfo(e.path));
    if (imgs.length && planShimeji(imgs.map(e => e.path))) {
        const dir = (imgs[0].path.replace(/\\/g, '/').split('/').slice(-2, -1)[0]) || '';
        return shimejiResult(await importShimeji(imgs.map(e => ({ name: e.path, type: petImagePathInfo(e.path).type, read: () => readEntry(zip, e, { maxSize: PET_IMG_LIMITS.fileBytes }) })),
            nameFromZip(dir || file.name)));
    }
    const plan = planImageZip(files.filter(e => !pets.includes(e)));
    const packs = plan.ok ? plan.packs.filter(p => !pets.length || p.manifest) : [];
    const many = pets.length + packs.length;
    if (many > 1) { toast(`没有导入：一次只能导入一只桌宠（这个 zip 里有 ${many} 只）`, 'error'); return []; }
    if (!pets.length && !plan.ok) { toast(`没有导入：${plan.error}`, 'error'); return []; }
    if (!many) { toast('没有导入：包里没有桌宠文件（.juttu-pet.json）或图片', 'error'); return []; }
    let r;
    if (pets.length) {
        let text;
        try { text = new TextDecoder().decode(await readEntry(zip, pets[0], { maxSize: Math.min(PET_ZIP_LIMITS.totalBytes, PET_LIMITS.fileChars * 4) })); }
        catch (err) { toast(`没有导入：${err?.message ?? err}`, 'error'); return []; }
        r = await importText(text);
    } else r = await importImagePack(zip, packs[0], file.name, { left: PET_IMG_LIMITS.totalBytes });
    if (r.error) toast(`没有导入：${r.error}`, 'error');
    else if (r.dup) toast(`没有导入：「${r.dup}」已经有了`, 'ok');
    else if (r.id) toast(`已导入桌宠「${r.name}」${r.idleFrom ? `（没有 idle，用 ${r.idleFrom} 当平时的样子）` : ''}${r.dropped ? `（${r.dropped} 个认不出的帧没要）` : ''}`, 'ok');
    return r.id ? [r.id] : [];
}

/**
 * 一个桌宠文件（格子画）的文字 → 写进存储。返回 {id, name, dropped}（导入了）/ {dup: 名字}（一模一样的已经有了）/ {error}（坏文件、不能写）/ {}（撞 id 时选了取消）。
 * 不弹结果提示（单文件和 zip 的提示由调用方各自给）。文件里带 lines（语录）就一起写进 pettalk:<id>。
 */
async function importText(text) {
    const p = parsePetFile(text);
    if (!p.ok) return { error: p.error };
    let lines = [];
    try { lines = cleanTalkLines(JSON.parse(text)?.lines); } catch { /* parsePetFile 已经解析成功过 */ }
    const r = await storePet(p.pet, p.fileId, id => makePetRecord(p, id), { lines });
    return r.id ? { ...r, dropped: p.dropped } : r;
}

/**
 * 一只清洗好的桌宠（任一种 kind）→ 判重、起 id、问覆盖、写存储。格子画文件、zip 里的图片包、格子图都走这里。
 * @param {Object} pet      格子包 = cleanPetData 的 pet；图片包 = buildImagesPet 的 pet
 * @param {string} fileId   文件里的 id（没有就用名字；清洗后是空的叫 pet）
 * @param {(id: string) => Object} makeRecord   id → 存储记录
 * @param {{lines?: Array}} [o]   文件里带的语录（新写进去的这只才写；覆盖时追加，逐字重复的不加）
 * @returns {Promise<{id?: string, name?: string, dup?: string, error?: string}>}
 */
export async function storePet(pet, fileId, makeRecord, { lines = [] } = {}) {
    let recs;
    try { recs = await readImportedPets(); } catch (e) { return { error: String(e?.message ?? e) }; }
    // 一模一样的（只比内容）已经有了：不再多存一份。自带的狐狸也算（导出狐狸再导回来 = 已经有了）
    const fp = petFingerprint(pet);
    let fox = null;
    try { const b = parseBuiltinPet(await builtinPetRaw()); if (b.ok && b.pet.kind === (pet.kind === 'images' ? 'images' : 'grid')) fox = b.pet; } catch { /* 取不到就不和它比 */ }
    const same = [...(fox ? [{ name: fox.name, pet: fox }] : []), ...recs.map(r => ({ name: r.name, pet: r }))].find(x => petFingerprint(x.pet) === fp);
    if (same) return { dup: same.name };
    const taken = new Set((await store.keys(PET_KEY_PREFIX)).map(k => k.slice(PET_KEY_PREFIX.length)));
    const base = importedPetIdBase(fileId);
    let id = base;
    // id 撞了：名字也一样（多半是改过的同一只再导一次）才问；名字不同直接另存一只，不问
    const old = taken.has(base) ? recs.find(r => r.id === base) : null;
    if (taken.has(base) && (!old || old.name !== pet.name)) id = nextFreePetId(base, taken);
    else if (taken.has(base)) {
        const how = await askChoice({
            fk: 'st-confirm', title: '这只桌宠已经有了',
            body: [h('p', null, `已经导入过「${old.name}」，内容和这个文件不一样。另存一只，还是用这个文件覆盖它？`)],
            buttons: [
                { text: '取消', value: null, fk: 'st-cancel' },
                { text: '覆盖', value: 'over', fk: 'st-ok' },
                { text: '另存一只', value: 'copy', fk: 'st-no', primary: true },
            ],
            focus: 'st-no',   // 默认不覆盖
        });
        if (!how) return {};
        if (how === 'copy') id = nextFreePetId(base, taken);
    }
    const blocked = phoneWriteBlocked();   // 弹框期间可能变成只读了：再查一次
    if (blocked) return { error: blocked };
    const rec = makeRecord(id);
    try { await store.set(petKey(id), rec); } catch (e) { return { error: String(e?.message ?? e) }; }
    if (lines.length) await addTalkLines(id, lines).catch(e => console.warn('桌宠语录没写进去', e));
    if (id === currentPetId()) restartPet().catch(e => console.warn('桌宠没换上', e));   // 覆盖了正在用的那只：按新的画
    return { id, name: rec.name };
}

/**
 * 「删除」（样式页格子菜单，一次一只；收数组是原来选择模式留下的签名，测试也直接调）：一次确认，真删（连同它的语录）。
 * 自带的狐狸不在其中（删不掉）。删的里面有当前那只 = 变成「无」。返回 true = 做了；取消 / 不能写 = false。
 * @param {Array<{id: string, name: string}>} list
 */
export async function deletePets(list) {
    const dels = list.filter(p => p.id !== BUILTIN_PET_ID);
    if (!dels.length) return false;
    const blocked = phoneWriteBlocked();
    if (blocked) { toast(blocked, 'error'); return false; }
    const ok = await confirmBox(`删除桌宠${dels.map(p => `「${p.name}」`).join('')}？删了要重新导入文件才能再用。`, { title: '删除桌宠', ok: '删除', danger: true });
    if (!ok) return false;
    if (phoneWriteBlocked()) { toast(phoneWriteBlocked(), 'error'); return false; }
    if (dels.some(p => p.id === currentPetId())) await choosePet('');
    for (const p of dels) {
        try { await store.batch([{ del: petKey(p.id) }, { del: petTalkKey(p.id) }]); dropPetScale(p.id); } catch (e) { toast(`「${p.name}」没有删掉：${e?.message ?? e}`, 'error'); }
    }
    return true;
}
