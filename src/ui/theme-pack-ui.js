// 主题文件的界面（2026-12-17）：样式页主题列表每行的「导出」、列表下面的「导入主题」、导入的主题的「删除」。
// 纯逻辑（打包、清洗、改前缀）在 src/theme-pack.js；挂样式、登记、首绘缓存在 src/ui/theme.js（本模块由它在用到时动态加载）。
// 契约见 src/types.js「补记：主题文件（导出 / 导入）」。
//
// 导出：自带主题 = 取它的样式文件 themes/<id>/theme.css 和用到的图，图读进来内嵌；导入过的主题 = 存储里那条记录原样写出（id 去掉 u- 前缀）。
//   文件里只有主题的东西：登记信息、样式、图。不读也不带任何接口配置、key（theme-pack-ui 浏览器测试断言过）。
// 导入：读文件 → 清洗（坏文件 / 超限 → 提示原因，什么都不写）→ 起 id（u- + 文件里的 id）→ 这个 id 已经有了就问「覆盖 / 另存一套 / 取消」→
//   写进存储 theme:<id> → 登记、重画列表。不自动切过去（和自带的一样点那一行才换）。
// 删除（只有导入的）：确认 → 正在用就先切回默认 → 删存储里那条 → 撤登记。
// 写之前过手机的写闸（只读标签页、正在恢复备份时不写，phone-store.js phoneWriteBlocked），和样式页的壁纸一样。

import { store } from '../store.js';
import { h, toast, download } from './dom.js';
import { askChoice, confirmBox } from './dialog.js';
import { findTheme, themeSheet, DEFAULT_THEME } from '../themes.js';
import { packBuiltinTheme, packImportedTheme, parseThemeFile, makeThemeRecord, normalizeThemeRecord, themeFileName, themeKey, cleanIdPart, nextFreeId,
    IMPORTED_PREFIX, THEME_KEY_PREFIX, LIMITS } from '../theme-pack.js';
import { bytesToBase64 } from '../bytes.js';
import { chooseTheme, currentTheme, adoptImportedTheme, forgetImportedTheme } from './theme.js';   // 循环依赖：只在函数体里调用
import { phoneWriteBlocked } from './phone/phone-store.js';                                      // 同上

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
    if (!t || id === DEFAULT_THEME) throw new Error('默认主题没有可导出的样式');
    let file;
    if (t.imported) {
        const rec = normalizeThemeRecord(await store.get(themeKey(id)));
        if (!rec) throw new Error('这套主题找不到了');
        file = packImportedTheme(rec);
    } else {
        const sheetUrl = new URL(themeSheet(id), document.baseURI).href;
        const res = await fetch(sheetUrl);
        if (!res.ok) throw new Error('样式文件没取到（网络不通？）');
        file = await packBuiltinTheme({ info: t, cssText: await res.text(), sheetUrl, pageUrl: document.baseURI, fetchDataUrl });
    }
    return { fileName: themeFileName(t.name), text: JSON.stringify(file) };
}

/** 「导出」：做好文件就下载 */
export async function exportThemeFile(id) {
    try {
        const { fileName, text } = await buildThemeFile(id);
        download(fileName, new Blob([text], { type: 'application/json' }));
    } catch (e) {
        toast(`导出失败：${e?.message ?? e}`, 'error');
    }
}

/**
 * 「导入主题」选了文件之后。返回写进去的 id；没导入（坏文件、取消、不能写）= null。
 * @param {File} file
 */
export async function importThemeFile(file) {
    // 兜底：中间任何一步意外抛错都给一句提示，不静默失败（复核发现过文件 id 拼正则出错、导入没反应）
    try { return await importInner(file); } catch (e) {
        console.error('导入主题失败', e);
        toast(`没有导入：${e?.message ?? e}`, 'error');
        return null;
    }
}
async function importInner(file) {
    const blocked = phoneWriteBlocked();
    if (blocked) { toast(blocked, 'error'); return null; }
    if (file.size > LIMITS.fileBytes) { toast(`没有导入：文件太大了（主题文件最多 ${LIMITS.fileBytes / 1024 / 1024} MB）`, 'error'); return null; }
    let text;
    try { text = await file.text(); } catch { toast('没有导入：读不出这个文件', 'error'); return null; }
    const p = parseThemeFile(text);
    text = null;
    if (!p.ok) { toast(`没有导入：${p.error}`, 'error'); return null; }
    let taken;
    try { taken = new Set((await store.keys(THEME_KEY_PREFIX)).map(k => k.slice(THEME_KEY_PREFIX.length))); } catch (e) { toast(`没有导入：${e?.message ?? e}`, 'error'); return null; }
    const base = IMPORTED_PREFIX + cleanIdPart(p.fileId || p.theme.name);
    let id = base;
    // id 撞了：名字也一样（多半是同一套再导一次）才问覆盖还是另存；名字不同（比如两个中文名的主题 id 都清洗成 u-theme）直接另存一套，不问——
    // 免得手快点了默认的「覆盖」把另一套盖掉
    const oldName = taken.has(base) ? normalizeThemeRecord(await store.get(themeKey(base)))?.name ?? null : null;
    if (taken.has(base) && oldName !== p.theme.name) id = nextFreeId(base, taken);
    else if (taken.has(base)) {
        const old = oldName;
        const how = await askChoice({
            fk: 'st-confirm', title: '这套主题已经有了',
            body: [h('p', null, `已经导入过「${old}」。用这个文件覆盖它，还是另存一套？`)],
            buttons: [
                { text: '取消', value: null, fk: 'st-cancel' },
                { text: '另存一套', value: 'copy', fk: 'st-no' },
                { text: '覆盖', value: 'over', fk: 'st-ok', primary: true },
            ],
            focus: 'st-ok',
        });
        if (!how) return null;
        if (how === 'copy') id = nextFreeId(base, taken);
    }
    const again = phoneWriteBlocked();   // 弹框期间可能变成只读了
    if (again) { toast(again, 'error'); return null; }
    const rec = makeThemeRecord(p, id);
    try { await store.set(themeKey(id), rec); } catch (e) { toast(`没有导入：${e?.message ?? e}`, 'error'); return null; }
    await adoptImportedTheme(rec);
    const bits = [];
    if (p.removed.urls) bits.push(`去掉了 ${p.removed.urls} 处外部图片`);
    if (p.removed.imports) bits.push('去掉了 @import');
    toast(`已导入主题「${rec.name}」${bits.length ? `（${bits.join('，')}）` : ''}`, 'ok');
    return id;
}

/** 导入的主题的「删除」：确认后真的删掉（正在用就先切回默认） */
export async function deleteImportedTheme(id) {
    const t = findTheme(id);
    if (!t?.imported) return;
    const blocked = phoneWriteBlocked();
    if (blocked) { toast(blocked, 'error'); return; }
    const ok = await confirmBox(`删除主题「${t.name}」？删了要重新导入文件才能再用。`, { title: '删除主题', ok: '删除', danger: true });
    if (!ok) return;
    if (phoneWriteBlocked()) { toast(phoneWriteBlocked(), 'error'); return; }
    if (currentTheme() === id) await chooseTheme(DEFAULT_THEME);
    try { await store.del(themeKey(id)); } catch (e) { toast(`没有删掉：${e?.message ?? e}`, 'error'); return; }
    forgetImportedTheme(id);
}
