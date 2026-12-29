// 书评预设的页面（2026-12-30，types.js「书评预设库」）：Reading 书架「设置」→「管理」打开的大弹框。
// 里面就是 RP「预设」页那一套界面（ui/tab-preset.js renderPresetPage），这里只给它一个「预设来源」：列的、改的是手机记录里的书评预设库，和 RP 的预设互不相干。
// RP 的页面和这个弹框可以同时在文档里：共用的那套画法自己不产生 id（#model-box 是 RP 来源才挂的常驻节点），所以不会撞；要区分就看容器。
//
// 改动的去向：页面改的是一份草稿（cur.body），停手 0.4 秒后整份存回库里；换一套 / 改名 / 删 / 导入 / 关掉之前先存完。
// 请求读的是库里那份，所以存下之后的下一次书评请求就用新的。

import { h, toast } from '../../dom.js';
import { openShell, confirmBox } from '../../dialog.js';
import { phoneMem, phoneWriteBlocked, saveBookPreset, createBookPreset, deleteBookPreset, resetDefaultBookPreset, setBookPreset, importBookPresetText } from '../phone-store.js';
import { bookPresetLibrary, resolveBookPreset, DEFAULT_PRESET_ID } from '../../../phone-data.js';

const SAVE_MS = 400;
/** 书评用不到的两项：回复长度由程序定、书评没有「聊天太长」要裁 */
const NO_SAMPLERS = ['openai_max_tokens', 'openai_max_context'];
const message = e => e?.message ?? String(e);

/** importBookPresetText 成功之后的提示（Prepreset 的「导入预设」也用这一句） */
export const bookPresetImportedText = r => [r.dup ? `已经有一样的「${r.preset.name}」了` : `已导入预设「${r.preset.name}」：${r.preset.preset.prompts.length} 个条目`, r.note].filter(Boolean).join('；');

/** 删一套书评预设之前问的那句（Prepreset 的抽屉也用）；删 = phone-store.js deleteBookPreset（删的是选中那套就回到默认） */
export const confirmDeleteBookPreset = name => confirmBox(`删除预设「${name}」？删掉就找不回来了（可以先点「导出」留一份）。`, { title: '删除预设', ok: '删除', danger: true });

/** 弹框开着时怎么收拖进来的文件；没开 = null */
let onDrop = null;
/** 拖进页面的文件（app.js 的 drop）：弹框开着 = 归书评预设库，返回 true（不管导没导成，都不能再往 RP 那边走）；没开 = false */
export function dropOnBookPresets(files) {
    onDrop?.(files);
    return !!onDrop;
}

/** 打开；关掉（而且改动都存完）之后 resolve。要先 ensurePhoneLoaded */
export async function openBookPresets() {
    // 用到时才取：手机的模块不在顶层导入右侧面板的页（它们又导入一大圈应用模块，会改变循环依赖的加载顺序）
    const { renderPresetPage, SAMPLERS } = await import('../../tab-preset.js');

    let cur = null;           // 正在看的那套：{id, name, body}
    let dirty = false, timer = 0, writing = Promise.resolve(), working = false;
    const view = { openPrompts: new Set(), sampOpen: false };
    const root = h('div', { class: 'bk-body rdc-preset-body', 'data-fk': 'rdc-preset-body' });
    const draw = () => renderPresetPage(src);

    /** 换成库里现在选中的那套（草稿作废） */
    function load() {
        clearTimeout(timer);
        dirty = false;
        const p = resolveBookPreset(phoneMem.record);
        cur = { id: p.id, name: p.name, body: structuredClone(p.preset) };
        view.openPrompts.clear();
    }

    /** 把没存的改动存下去，连同正在写的一起等完。false = 这次没存成（已经提示过，页面回到库里的样子） */
    function flush() {
        clearTimeout(timer);
        if (!dirty) return writing.then(() => true);
        dirty = false;
        const { id, body } = cur;
        const saved = writing.then(() => saveBookPreset({ id, preset: body })).then(() => true, e => {
            toast(`没有存下：${message(e)}`, 'error');
            load();
            draw();
            return false;
        });
        writing = saved;
        return saved;
    }

    /** 换一套 / 删 / 导入……：先存完手上的，做完按库里的重画 */
    async function op(fn) {
        if (working) return;
        working = true;
        try {
            if (!await flush()) return;
            await fn();
        } catch (e) { toast(message(e), 'error'); } finally { working = false; }
        load();
        draw();
    }

    /** 点「导入」选的、拖进来的都走这里 */
    const importList = files => op(async () => {
        let last = null;
        for (const file of files) {
            try {
                const r = await importBookPresetText(await file.text(), file.name);
                last = r.preset.id;
                toast(bookPresetImportedText(r), 'ok');
            } catch (e) { toast(`导入「${file.name}」失败：${message(e)}`, 'error'); }
        }
        if (last) await setBookPreset(last);
    });

    function pickFiles() {
        const input = h('input', { type: 'file', accept: '.json,application/json', multiple: true, 'data-fk': 'rdc-preset-file' });
        input.addEventListener('change', () => { if (input.files.length) importList([...input.files]); });
        input.click();
    }

    function dropped(files) {
        const why = phoneWriteBlocked() ?? (isTop() ? null : '先关掉上面的确认框再拖');
        if (why) toast(why, 'error'); else importList(files);
    }

    /** @type {import('../../tab-preset.js').PresetSource} */
    const src = {
        root: () => root,
        top: () => [h('p', { class: 'dim', 'data-fk': 'rdc-preset-hint' }, phoneWriteBlocked() ?? '启用的条目都当普通文字、按这里的顺序用；占位、正则和预填充用不上，回复长度由程序定。')],
        pending: () => false,
        preset: () => cur.body,
        own: () => cur.body,
        save: () => { dirty = true; clearTimeout(timer); timer = setTimeout(flush, SAVE_MS); },
        after: () => {},
        view,
        samplers: SAMPLERS.filter(([key]) => !NO_SAMPLERS.includes(key)),
        sampTitle: '采样参数',
        sampHint: '留空 = 不发这一项，让接口用它自己的默认值。',
        squash: false,
        options: () => bookPresetLibrary(phoneMem.record).map(p => h('option', { value: p.id, selected: p.id === cur.id }, p.name)),
        switchTo: id => op(() => setBookPreset(id)),
        name: () => cur.name,
        mark: () => { const was = cur; return () => cur === was; },
        canRename: () => true,
        rename: async name => {
            if (!await flush()) return null;
            try { cur.name = (await saveBookPreset({ id: cur.id, name })).name; return cur.name; } catch (e) { toast(message(e), 'error'); return null; }
        },
        canDelete: () => cur.id !== DEFAULT_PRESET_ID,
        remove: async () => {
            const was = cur;
            if (!await confirmDeleteBookPreset(was.name) || cur !== was) return;
            await op(() => deleteBookPreset(was.id));
        },
        importFiles: pickFiles,
        buttons: () => [
            h('button', { title: '新建一套（内容和出厂的默认书评预设一样）并切过去', onclick: () => op(async () => setBookPreset((await createBookPreset()).id)) }, '新建'),
            cur.id === DEFAULT_PRESET_ID ? h('button', { title: '把默认书评预设变回出厂的内容和名字', onclick: reset }, '恢复出厂') : null,
        ],
        // 只读 / 正在恢复备份：能看不能改（点条目名照样展开）
        painted: () => {
            if (!phoneWriteBlocked()) return;
            for (const el of root.querySelectorAll('button, input, select, textarea')) el.disabled = true;
            for (const el of root.querySelectorAll('.drag-handle')) el.setAttribute('aria-disabled', 'true');
        },
    };

    async function reset() {
        if (await confirmBox('把默认书评预设恢复成出厂的内容？你在它上面的改动会丢掉。', { title: '恢复出厂', ok: '恢复', danger: true })) await op(resetDefaultBookPreset);
    }

    const shell = openShell({ fk: 'rdc-preset', title: '书评预设', panelClass: 'rdc-preset-panel', onEscape: () => {
        if (isTop()) shell.close(null);   // 上面还叠着确认框：Esc 只关那一个
    } });
    const isTop = () => [...document.querySelectorAll('body > .bk-overlay')].at(-1) === shell.overlay;
    const close = h('button', { type: 'button', class: 'btn', 'data-fk': 'rdc-preset-close', onclick: () => shell.close(null) }, '关闭');
    shell.panel.append(root, h('div', { class: 'bk-foot' }, close));
    load();
    draw();
    document.body.append(shell.overlay);
    close.focus();
    const onHidden = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onHidden);
    onDrop = dropped;
    await shell.result;
    onDrop = null;
    document.removeEventListener('visibilitychange', onHidden);
    await flush();
}
