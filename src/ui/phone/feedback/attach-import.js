// Feedback 附件的「导入」（2026-12-17）：气泡上「下载」旁边的按钮。只有用户点了才导，绝不自动；正文只交给各类现成的导入入口，不渲染进页面。
//
// 单个附件：先弹一个选择「导入到：正则（全局）/ 脚本（当前卡）/ 世界书 / 主题」，程序按各自认格式的办法猜一下，猜中的放第一个并标「（看着像）」。
//   · 正则（全局）：和正则页「导入」同一个函数（importer.js importFiles → 全局组）；先用 detectJsonKind 核对确实是正则文件，不是就提示、不导入
//     （importFiles 会按内容把角色卡 / 预设也导进来，从这里进来不许）；
//   · 脚本（选一张卡）：再弹选卡列表（单选，当前卡默认选中）；当前卡 = tab-scripts.js importScriptFiles（脚本页「导入」同一个函数），
//     别的卡 = archive.js appendCardScripts（不切卡；加在脚本区最后、先关着；只读 / 生成中 / 恢复中被拒并提示）；
//   · 世界书：importFiles（导成一本新的额外书，不绑定）；先核对是世界书；
//   · 主题：theme-pack-ui.js importThemeFile（清洗、撞 id 询问都在里面）。
//   格式不对由各自的函数照常 toast 原因。所有清洗（预设连接信息、主题清洗、脚本默认不运行）都在那些函数里，这里一条不绕。
// 合集（smalltalk-attach-bundle）：不问去处，逐项按 kind 走——regex → 全局正则，scripts → 当前卡脚本区（没有当前卡 / 不能改时这几项跳过）；
//   最后 toast「导入了 N 项，跳过 M 项（原因）」。
// UI 模块之间有循环依赖：兄弟 ui 模块一律在函数体里动态 import()，顶层不调用。
import { h, toast } from '../../dom.js';
import { askChoice } from '../../dialog.js';
import { persist } from '../../state.js';
import { detectJsonKind } from '../../../card.js';
import { parseScriptFile } from '../../../scripts.js';
import { parseAttachBundle, safeAttachFileName } from '../../../feedback.js';

const asFile = (name, text) => new File([text], safeAttachFileName(name).replace(/\.txt$/i, '.json'), { type: 'application/json' });
const tryJson = text => { try { return JSON.parse(text); } catch { return undefined; } };

/** 猜类型：'regex' | 'world' | 'scripts' | 'theme' | null */
export function guessAttachKind(text) {
    const json = tryJson(text);
    if (json === undefined || json === null) return null;
    const k = detectJsonKind(json);
    if (k === 'regex') return 'regex';
    if (k === 'worldbook') return 'world';
    if (typeof json === 'object' && json.format === 'smalltalk-theme') return 'theme';
    try { if (parseScriptFile(json, () => 'x')) return 'scripts'; } catch { /* 不是 */ }
    return null;
}

/** @param {{name: string, text: string}} att  刚取回来的附件（正文只在这里传，不进页面） */
export async function importAttach(att) {
    const importer = await import('../../importer.js');
    const bundle = parseAttachBundle(att.text);
    if (bundle) return importBundle(bundle, importer);
    const guess = guessAttachKind(att.text);
    const defs = [
        { key: 'regex', text: '正则（全局）' }, { key: 'scripts', text: '脚本（选一张卡）' }, { key: 'world', text: '世界书' }, { key: 'theme', text: '主题' },
    ];
    if (guess) defs.sort((a, b) => (b.key === guess) - (a.key === guess));
    const choice = await askChoice({
        fk: 'fb-attach-import-dlg', title: '导入到',
        buttons: [
            { text: '取消', value: null, fk: 'fb-imp-cancel' },
            ...defs.map(d => ({ text: d.key === guess ? `${d.text}（看着像）` : d.text, value: d.key, fk: `fb-imp-${d.key}`, primary: d.key === guess })),
        ],
    });
    if (!choice) return;
    const file = asFile(att.name, att.text);
    if (choice === 'theme') { const m = await import('../../theme-pack-ui.js'); await m.importThemeFile(file); return; }
    if (choice === 'scripts') { await importScriptsTo([file]); return; }
    const why = importer.importBlockedReason();
    if (why) { toast(why, 'error'); return; }
    const json = tryJson(att.text);
    const want = choice === 'regex' ? 'regex' : 'worldbook';
    if (json === undefined || detectJsonKind(json) !== want) { toast(`这个附件不是${choice === 'regex' ? '正则' : '世界书'}文件，没有导入`, 'error'); return; }
    await importer.importFiles([file]);
}

async function importBundle(items, importer) {
    const why = importer.importBlockedReason();
    if (why) { toast(why, 'error'); return; }
    const regexFiles = [], scriptFiles = [], skipped = [];
    for (const it of items) {
        if (it.kind === 'regex') {
            const j = tryJson(it.text);
            if (j !== undefined && detectJsonKind(j) === 'regex') regexFiles.push(asFile(it.name, it.text)); else skipped.push('有一项不是正则文件');
        } else if (it.kind === 'scripts') scriptFiles.push(asFile(it.name, it.text));
    }
    if (regexFiles.length) await importer.importFiles(regexFiles, { single: false });
    let nScripts = 0;
    if (scriptFiles.length) {   // 合集里的几项脚本共用一次选卡
        nScripts = await importScriptsTo(scriptFiles);
        if (!nScripts) skipped.push(...scriptFiles.map(() => '脚本没导入（没选卡或被拒）'));
    }
    const n = regexFiles.length + nScripts;
    const reasons = [...new Set(skipped)];
    toast(`导入了 ${n} 项${skipped.length ? `，跳过 ${skipped.length} 项（${reasons.join('；')}）` : ''}`, n ? 'ok' : 'error');
}

/**
 * 脚本文件导入到「选一张卡」：先弹选卡列表（单选）。选的是当前卡 = 脚本页「导入」的同一个函数（tab-scripts.js importScriptFiles）；
 * 选的是别的卡 = archive.js appendCardScripts（不切卡；新 id、先关着）。返回交出去的文件数（没选卡 = 0；当前卡那条路被拒时它自己提示，也算交出去）。
 * @param {File[]} files
 */
async function importScriptsTo(files) {
    const target = await pickTargetCard();
    if (!target) return 0;
    if (target.id === persist.cardId) { (await import('../../tab-scripts.js')).importScriptFiles(files); return files.length; }
    const { uid } = await import('../../dom.js');
    const got = [], bad = [];
    for (const f of files) {
        try {
            const items = parseScriptFile(JSON.parse(await f.text()), uid);
            if (items) got.push(...items); else bad.push(`「${f.name}」不是酒馆助手的脚本文件`);
        } catch (e) { bad.push(`「${f.name}」读不出来：${e.message}`); }
    }
    let done = false;
    if (got.length) {
        done = await (await import('../../archive.js')).appendCardScripts(target.id, got);
        const n = got.reduce((k, t) => k + (t.type === 'folder' ? t.scripts.length : 1), 0);
        if (done) toast(`已导入 ${n} 个脚本到「${target.name}」，导入的先关着`, 'ok');
    }
    for (const b of bad) toast(b, 'error');
    return done ? files.length - bad.length : 0;
}

/** 选卡列表（单选）：顺序同 Meetup（listCards）、头像同选择页；当前卡默认选中，没有当前卡就不默认选、「导入」先禁用。返回 {id, name} 或 null */
async function pickTargetCard() {
    const { listCards } = await import('../../archive.js');
    const { openDialog } = await import('../../dialog.js');
    const { avatarEl } = await import('../chat/chat-ui.js');
    let cards = [];
    try { cards = await listCards(); } catch (e) { console.error(e); }
    if (!cards.length) { toast('还没有角色卡', 'error'); return null; }
    const shell = openDialog('fb-cardpick-dlg', '导入到哪张卡的脚本');
    let chosen = cards.find(c => c.id === persist.cardId)?.id ?? null;
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'fb-cp-ok', disabled: !chosen, onclick: () => shell.close(chosen) }, '导入');
    const rows = cards.map(c => h('label', { class: 'fb-jp-row', 'data-fk': 'fb-cp-row', 'data-id': c.id },
        h('input', { type: 'radio', name: 'fb-cp', 'data-fk': 'fb-cp-pick', checked: c.id === chosen, onchange: () => { chosen = c.id; ok.disabled = false; } }),
        avatarEl(c.avatar, c.name), h('span', { class: 'fb-jp-name' }, c.name)));
    shell.panel.append(
        h('div', { class: 'bk-body imp-body fb-attach-body' }, h('p', { class: 'dim' }, '脚本会加在这张卡脚本区的最后，先关着、不会运行。'), h('div', { class: 'fb-jp-list' }, ...rows)),
        h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'fb-cp-cancel', onclick: () => shell.close(null) }, '取消'), ok));
    document.body.append(shell.overlay);
    const id = await shell.result;
    const c = cards.find(x => x.id === id);
    return c ? { id: c.id, name: c.name } : null;
}
