// 主题文件的界面（2026-12-17 起；2026-12-21 第四版改了入口）：样式页每格「⋯」菜单的「导出」「删除」，
// 以及「新增样式」窗口（theme-tryon.js）用到的校验 / 保存 / 从文件导入。
// 纯逻辑（打包、清洗、改前缀、挪 !important）在 src/theme-pack.js；挂样式、登记、首绘缓存、样式页的画法在 src/ui/theme.js（本模块由它在用到时动态加载）。
// 契约见 src/types.js「补记：主题文件（导出 / 导入）」「补记：主题试穿」。
//
// 导出（exportTheme）：一套 = 一个 .juttu-theme.json。（2026-12-21 起没有多选了，"几套打成一个 zip"的导出删掉了；导入照旧收以前导出的 zip。）
//   随包的主题 = 取它的样式文件 themes/<id>/theme.css、用到的图和 themes/previews/ 下的两张预览图，图读进来内嵌；导入过的主题 = 存储里那条记录原样写出（id 去掉 u- 前缀）；
//   默认主题 = 一个空的起手文件（样式里只有一条空规则，导回来就是"和默认一样"的一套，可以拿去改）。
//   文件里只有主题的东西：登记信息、样式、图。不读也不带任何接口配置、key（theme-pack-ui 浏览器测试断言过）。
// 导入（importThemeFile，现在的入口：「新增样式」窗口里选了 zip、Feedback 附件的「导入」）：读文件 → 是 zip（开头 PK）就逐个取包里的 .juttu-theme.json，
//   每个走和单文件一样的流程 → 清洗（坏文件 / 超限 → 提示原因，什么都不写）→ 起 id（u- + 文件里的 id）→ 这个 id 已经有了、名字也一样就问「覆盖 / 另存一套 / 取消」
//   （包里每套各问一次）→ 写进存储 theme:<id> → 登记、重画列表。不自动切过去。
// 删除（deleteThemes）：一次确认 → 里面有当前在用的就先切回默认 → 删存储里那条 → 撤登记。自带的只有默认（删不了），别的都是真删。
// 随包主题直接装进存储（addCatalogTheme；2026-12-21 起界面上不再用它——随包的在「新增样式」的「查看示例」里，走 buildCatalogFile + 保存；只剩老用户迁移在用）：把包里的样式和图打成主题文件（theme-pack.js packBuiltinTheme，strict：缺一张图就不装）→
//   走和导入文件同一条写入路径（parseThemeFile → saveParsedTheme）存成 theme:u-<原 id>。不自动切换。老用户的一次性迁移（theme-migrate.js）也调它。
// 写之前过手机的写闸（只读标签页、正在恢复备份时不写，phone-store.js phoneWriteBlocked），和样式页的壁纸一样。
// 「新增样式」窗口（theme-tryon.js）：套用前的校验用这里的 checkThemeText（和导入同一段），「保存」走 importThemeText（和导入同一条写入路径；从「编辑」进来的覆盖原来那套）。

import { store } from '../store.js';
import { h, toast, download } from './dom.js';
import { askChoice, confirmBox } from './dialog.js';
import { findTheme, themeSheet, DEFAULT_THEME } from '../themes.js';
import { catalogEntry, installedIdOf } from '../theme-catalog.js';
import { packBuiltinTheme, packImportedTheme, parseThemeFile, makeThemeRecord, normalizeThemeRecord, themeIdMismatch, themeFileName, themeKey, cleanIdPart, nextFreeId,
    IMPORTED_PREFIX, THEME_KEY_PREFIX, THEME_FORMAT, THEME_VERSION, THEME_FILE_EXT, LIMITS } from '../theme-pack.js';
import { bytesToBase64 } from '../bytes.js';
import { openZip, readEntry } from '../zip.js';
import { chooseTheme, baseTheme, adoptImportedTheme, forgetImportedTheme } from './theme.js';   // 循环依赖：只在函数体里调用
import { phoneWriteBlocked } from './phone/phone-store.js';                                                  // 同上

/** 导入 zip 的上限：条目数、解压后总大小（超了整包拒收） */
export const ZIP_LIMITS = Object.freeze({ entries: 64, totalBytes: 64 * 1024 * 1024 });

const EXT_TYPE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml' };
/** 本站的一张图 → base64 的 data URL（类型取响应头，没有就按扩展名猜）；取不到 = null */
async function fetchDataUrl(abs) {
    const res = await fetch(abs);
    if (!res.ok) return null;
    let type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type || type === 'application/octet-stream') type = EXT_TYPE[(new URL(abs).pathname.split('.').pop() || '').toLowerCase()] ?? '';
    if (!type) return null;
    return `data:${type};base64,${bytesToBase64(new Uint8Array(await res.arrayBuffer()))}`;
}

/**
 * 做出一套主题的导出文件（不下载）。测试直接调它看文件内容。
 * @param {string} id
 * @returns {Promise<{fileName: string, text: string}>}
 */
export async function buildThemeFile(id) {
    const t = findTheme(id);
    if (id === DEFAULT_THEME) return { fileName: themeFileName('默认'), text: JSON.stringify(defaultStarter()) };
    if (!t) throw new Error('这套主题找不到了');
    if (!t.imported) return buildCatalogFile(id);   // 目录里的旧 id（还没装成主题文件的兼容显示）
    const rec = normalizeThemeRecord(await store.get(themeKey(id)));
    if (!rec) throw new Error('这套主题找不到了');
    return { fileName: themeFileName(t.name), text: JSON.stringify(packImportedTheme(rec)) };
}

/**
 * 目录里随包带着的一套 → 主题文件（不下载）：取 themes/<id>/theme.css、它用到的图和两张预览图，图读进来内嵌。
 * strict：缺一张图就抛错（添加 / 迁移用）。离线时由离线缓存回答（themes/ 整个目录在打包清单里）；取不到 = 抛错。
 * @param {string} id  目录 id（princesse 这种）
 * @param {{strict?: boolean}} [o]
 */
export async function buildCatalogFile(id, { strict = false } = {}) {
    const info = catalogEntry(id);
    if (!info) throw new Error('没有这套主题');
    const sheetUrl = new URL(themeSheet(id), document.baseURI).href;
    let res;
    try { res = await fetch(sheetUrl); } catch { throw new Error(`「${info.name}」的样式没取到（网络不通？）`); }
    if (!res.ok) throw new Error(`「${info.name}」的样式没取到（${res.status}）`);
    const file = await packBuiltinTheme({ info, cssText: await res.text(), sheetUrl, pageUrl: document.baseURI, fetchDataUrl, strict });
    return { fileName: themeFileName(info.name), text: JSON.stringify(file) };
}

/** 默认主题的"导出"：一个空的起手文件（id my-theme，样式里一条空规则；导回来 = 和默认一样的一套，可以照着改） */
function defaultStarter(now = new Date()) {
    return { format: THEME_FORMAT, version: THEME_VERSION, exportedAt: now.toISOString(), id: 'my-theme', name: '默认（副本）',
        css: ':root[data-theme="my-theme"] {\n}\n', images: {} };
}

/**
 * 「⋯」菜单的「导出」：下载这一套的 .juttu-theme.json。返回 true = 导出了。
 * @param {string} id
 */
export async function exportTheme(id) {
    try {
        const f = await buildThemeFile(id);
        download(f.fileName, new Blob([f.text], { type: 'application/json' }));
        return true;
    } catch (e) {
        toast(`导出失败：${e?.message ?? e}`, 'error');
        return false;
    }
}

/**
 * 导入一个主题文件（.juttu-theme.json 或以前几套打成的 zip），直接写进存储。返回写进去的 id 列表；什么都没导入 = []。
 * 入口：「新增样式」窗口里选了 zip（单个 json 是放进代码框，不走这里）、Feedback 附件的「导入」。
 * @param {File} file
 */
export async function importThemeFile(file) {
    // 兜底：中间任何一步意外抛错都给一句提示，不静默失败（复核发现过文件 id 拼正则出错、导入没反应）
    try {
        const blocked = phoneWriteBlocked();
        if (blocked) { toast(blocked, 'error'); return []; }
        if (await looksLikeZip(file)) return await importZip(file);
        if (file.size > LIMITS.fileBytes) { toast(`没有导入：文件太大了（主题文件最多 ${LIMITS.fileBytes / 1024 / 1024} MB）`, 'error'); return []; }
        let text;
        try { text = await file.text(); } catch { toast('没有导入：读不出这个文件', 'error'); return []; }
        const r = await importText(text);
        if (r.error) toast(`没有导入：${r.error}`, 'error');
        else if (r.id) toast(`已导入主题「${r.name}」${r.bits.length ? `（${r.bits.join('，')}）` : ''}`, 'ok');
        return r.id ? [r.id] : [];
    } catch (e) {
        console.error('导入主题失败', e);
        toast(`没有导入：${e?.message ?? e}`, 'error');
        return [];
    }
}

/** 看开头两个字节是不是 PK（zip）；名字以 .zip 结尾也算（「新增样式」窗口的「导入文件」用它分流：zip 直接导入，单个 json 进代码框） */
export async function looksLikeZip(file) {
    if (/\.zip$/i.test(file.name ?? '')) return true;
    try { const b = new Uint8Array(await file.slice(0, 2).arrayBuffer()); return b[0] === 0x50 && b[1] === 0x4B; } catch { return false; }
}

/** zip：包里每个 .juttu-theme.json 逐个导入；条目数 / 解压总大小超了整包拒收；别的条目跳过 */
async function importZip(file) {
    let zip;
    try { zip = await openZip(file); } catch (e) { toast(`没有导入：这个 zip 打不开（${e?.message ?? e}）`, 'error'); return []; }
    const files = zip.entries.filter(e => !e.isDirectory);
    if (files.length > ZIP_LIMITS.entries) { toast(`没有导入：包里的文件太多了（最多 ${ZIP_LIMITS.entries} 个）`, 'error'); return []; }
    const themes = files.filter(e => e.path && e.path.toLowerCase().endsWith(THEME_FILE_EXT) && !e.encrypted);
    const declared = themes.reduce((s, e) => s + e.size, 0);
    if (declared > ZIP_LIMITS.totalBytes) { toast(`没有导入：包里的主题解开太大了（最多 ${ZIP_LIMITS.totalBytes / 1024 / 1024} MB）`, 'error'); return []; }
    if (!themes.length) { toast('没有导入：包里没有主题文件（.juttu-theme.json）', 'error'); return []; }
    const ids = [], failed = [];
    let skipped = files.length - themes.length, left = ZIP_LIMITS.totalBytes;
    const dec = new TextDecoder();
    for (const e of themes) {
        let text;
        try {
            const bytes = await readEntry(zip, e, { maxSize: Math.min(left, LIMITS.fileBytes) });
            left -= bytes.length;
            text = dec.decode(bytes);
        } catch (err) { failed.push(`${e.path}：${err?.message ?? err}`); continue; }
        const r = await importText(text);
        if (r.error) failed.push(`${e.path}：${r.error}`);
        else if (r.id) ids.push(r.id);
        else skipped++;   // 撞 id 时选了取消
    }
    const bits = [`导入了 ${ids.length} 套主题`];
    if (skipped) bits.push(`跳过 ${skipped} 个`);
    if (failed.length) bits.push(`${failed.length} 个没导入（${failed.slice(0, 2).join('；')}${failed.length > 2 ? ' 等' : ''}）`);
    toast(bits.join('，'), ids.length ? 'ok' : 'error');
    return ids;
}

/**
 * 主题文件的文字 → 解析、清洗、挪 !important、查 id 对不对得上。导入文件和试穿（theme-tryon.js）共用这一段：试穿套上去的和导入后存下的是同一份东西，
 * 不许另写一套宽松的路径。返回 {ok: true, p}（p = parseThemeFile 的 ok 结果）/ {ok: false, error}（和导入时提示的是同一句原因）。不写任何东西。
 * @param {string} text
 */
export function checkThemeText(text) {
    const p = parseThemeFile(text);
    if (!p.ok) return { ok: false, error: p.error };
    const idBad = themeIdMismatch(p.fileId, p.theme.css, p.theme.cssOuter);   // 只在导入文件 / 试穿时查（读档 / 随包主题不走这里）
    if (idBad) return { ok: false, error: idBad };
    return { ok: true, p };
}

/**
 * 「新增样式」窗口的「保存」：一段主题文件的文字走和导入文件完全相同的写入路径（同 id 同名问「覆盖 / 另存一套 / 取消」照旧）。
 * overwriteId（从样式页「⋯」→「编辑」进来时）：直接覆盖这一套（id 不变，不问），校验仍是同一段 checkThemeText。
 * 返回同 importText：{id, name, bits} / {error} / {}（取消）。不弹提示、不切主题（调用方切）。
 * @param {string} text
 * @param {{overwriteId?: string}} [o]
 */
export async function importThemeText(text, { overwriteId } = {}) {
    try {
        const blocked = phoneWriteBlocked();
        if (blocked) return { error: blocked };
        if (!overwriteId) return await importText(text);
        const c = checkThemeText(text);
        if (!c.ok) return { error: c.error };
        if (!findTheme(overwriteId)?.imported) return { error: '要覆盖的那套主题已经不在了' };
        const saved = await saveParsedTheme(c.p, overwriteId);
        if (saved.error) return saved;
        return { id: overwriteId, name: saved.rec.name, bits: [] };
    } catch (e) {
        console.error('保存试穿的主题失败', e);
        return { error: String(e?.message ?? e) };
    }
}

/**
 * 一个主题文件的文字 → 写进存储。返回 {id, name, bits}（导入了）/ {error}（坏文件、不能写）/ {}（撞 id 时选了取消）。
 * 不弹结果提示（单文件和 zip 的提示由调用方各自给）。
 */
async function importText(text) {
    const c = checkThemeText(text);
    text = null;
    if (!c.ok) return { error: c.error };
    const p = c.p;
    let taken;
    try { taken = new Set((await store.keys(THEME_KEY_PREFIX)).map(k => k.slice(THEME_KEY_PREFIX.length))); } catch (e) { return { error: String(e?.message ?? e) }; }
    const base = IMPORTED_PREFIX + cleanIdPart(p.fileId || p.theme.name);
    let id = base;
    // id 撞了：名字也一样（多半是同一套再导一次）才问覆盖还是另存；名字不同（比如两个中文名的主题 id 都清洗成 u-theme）直接另存一套，不问——
    // 免得手快点了默认的「覆盖」把另一套盖掉
    const oldName = taken.has(base) ? normalizeThemeRecord(await store.get(themeKey(base)))?.name ?? null : null;
    if (taken.has(base) && oldName !== p.theme.name) id = nextFreeId(base, taken);
    else if (taken.has(base)) {
        const how = await askChoice({
            fk: 'st-confirm', title: '这套主题已经有了',
            body: [h('p', null, `已经导入过「${oldName}」。用这个文件覆盖它，还是另存一套？`)],
            buttons: [
                { text: '取消', value: null, fk: 'st-cancel' },
                { text: '另存一套', value: 'copy', fk: 'st-no' },
                { text: '覆盖', value: 'over', fk: 'st-ok', primary: true },
            ],
            focus: 'st-ok',
        });
        if (!how) return {};
        if (how === 'copy') id = nextFreeId(base, taken);
    }
    const saved = await saveParsedTheme(p, id);   // 弹框期间可能变成只读了：里面会再查一次写闸
    if (saved.error) return saved;
    const rec = saved.rec;
    const bits = [];
    if (p.removed.urls) bits.push(`去掉了 ${p.removed.urls} 处外部图片`);
    if (p.removed.imports) bits.push('去掉了 @import');
    if (p.moved) bits.push(`${p.moved} 处 !important 挪到了不压过卡美化的位置`);
    if (p.note) bits.push(p.note);
    return { id, name: rec.name, bits };
}

/**
 * 清洗好的一套（parseThemeFile 的结果）写进存储 theme:<id> 并登记。导入文件和「获取更多主题」/ 迁移共用这一条写入路径。
 * 写之前再查一次写闸（弹框 / 取文件期间可能变成只读了）。返回 {rec} / {error}（给人看的原因）。不弹提示。
 * @param {Object} p   parseThemeFile 的 ok 结果
 * @param {string} id  u-…
 */
async function saveParsedTheme(p, id) {
    const blocked = phoneWriteBlocked();
    if (blocked) return { error: blocked };
    const rec = makeThemeRecord(p, id);
    try { await store.set(themeKey(id), rec); } catch (e) { return { error: String(e?.message ?? e) }; }
    await adoptImportedTheme(rec);
    return { rec };
}

/**
 * 把目录里随包带着的一套装成主题文件 theme:u-<id>（「获取更多主题」的「添加」、老用户迁移都用它）。不自动切换，不弹提示。
 * 已经有 u-<id> 了 = 不覆盖，当成功（existed: true）。任何一步失败（只读、取不到文件、文件不完整、写不进去）= {ok: false, error}，什么都不写。
 * @param {string} id  目录 id
 * @returns {Promise<{ok: true, id: string, name: string, existed?: true} | {ok: false, error: string}>}
 */
export async function addCatalogTheme(id) {
    try {
        const info = catalogEntry(id);
        if (!info) return { ok: false, error: '没有这套主题' };
        const uid = installedIdOf(id);
        const blocked = phoneWriteBlocked();
        if (blocked) return { ok: false, error: blocked };
        if (await store.get(themeKey(uid)) !== undefined) return { ok: true, id: uid, name: info.name, existed: true };
        const { text } = await buildCatalogFile(id, { strict: true });
        const p = parseThemeFile(text);
        if (!p.ok) return { ok: false, error: p.error };
        if (await store.get(themeKey(uid)) !== undefined) return { ok: true, id: uid, name: info.name, existed: true };   // 取文件期间别处装上了
        const saved = await saveParsedTheme(p, uid);
        if (saved.error) return { ok: false, error: saved.error };
        return { ok: true, id: uid, name: saved.rec.name };
    } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}

/** 给 AI 的主题提示词（随包文件，docs 里的原稿同内容）。相对页面地址取，和 changelog.md 一样 */
export const PROMPT_URL = 'themes/theme-ai-prompt.md';   // 「新增样式」窗口的「添加格式文件」附带的就是它（theme-tryon.js）

/**
 * 「⋯」菜单的「删除」（以前选择模式的批量删除也用它，所以收的是 id 列表）：一次确认，都是真的删掉（默认、旧 id 兼容显示的那套不在其中）。
 * 里面有当前在用的就先切回默认。返回 true = 做了；取消 / 不能写 = false。
 * @param {string[]} ids
 */
export async function deleteThemes(ids) {
    const list = ids.map(findTheme).filter(t => t && t.imported);
    if (!list.length) return false;
    const blocked = phoneWriteBlocked();
    if (blocked) { toast(blocked, 'error'); return false; }
    const names = list.map(t => `「${t.name}」`).join('');
    const ok = await confirmBox(`删除主题${names}？删了要重新导入文件（随包的那几套可以在「自定义」里的「查看示例」再装）才能再用。`, { title: '删除主题', ok: '删除', danger: true });
    if (!ok) return false;
    if (phoneWriteBlocked()) { toast(phoneWriteBlocked(), 'error'); return false; }
    // 试穿中删掉了试穿前的那套：照样切回默认（= 换主题，试穿随之结束，见 theme.js 试穿一节）
    if (list.some(t => t.id === baseTheme())) await chooseTheme(DEFAULT_THEME);
    for (const t of list) {
        try { await store.del(themeKey(t.id)); } catch (e) { toast(`「${t.name}」没有删掉：${e?.message ?? e}`, 'error'); continue; }
        forgetImportedTheme(t.id);
    }
    return true;
}
