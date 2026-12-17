// 手机 Settings 里的内容（原来右侧检查器的「杂项」页，搬进了手机，节点是 index.html 的 #tab-misc）。
// Settings 现在是两级菜单，内容按下一页分开（页的 id 见 apps.js 的 SETTINGS_PAGES）：
//   misc 页（杂项）：手动模式（静态）+ 变量 + 前端卡日志；  backup 页（备份）：整体备份、酒馆互通；
//   about 页（关于 Juttu，2026-12-15 由原来的 install「安装到主屏幕」和 reset「清空所有数据」两页合成）：安装到主屏幕（只有网页版）/ 版本与更新 / 清空所有数据；
//   provider 页（接口）：从右侧面板搬来的一页，渲染函数在 tab-provider.js，这里只负责「进这一页时调它」（「预设」页 2026-12-03 搬回了右侧面板，由 shell.js 的 renderInspector 画）；
//   style 页的主题下拉框、手动模式勾选框、几个「以后在这里」的占位都是 index.html 里的静态内容，这里不画。
// 「手动模式」勾选框是 index.html 里的常驻控件（事件在 src/app.js，值由 shell.js 的 renderTopbar 同步）。
// 「显示楼层号」勾选框同样是静态的（#show-floor），由下面的 initShowFloor 接线：默认开；关掉时在 <html> 上加 data-hide-floor（style.css 据此藏 .mes_idx），
// 并在 localStorage 记 '0'（默认开时不写键）。和手动模式无关（以前楼层号只在手动模式下显示）。
// 「我叫」和人设描述已经挪到「人设」页（tab-persona.js）。

import { store } from '../store.js';
import { $, h, toast } from './dom.js';
import { confirmBox } from './dialog.js';   // 页内确认框（叶子模块，代替原生 confirm）
import { state, ui, save, stopSaving, persist, readOnlyText } from './state.js';
import { refreshPreview } from './pipeline.js';
import { renderAll } from './shell.js';   // 循环依赖：只在函数体里调用（「思考」开关改了重画聊天区）
import { splitThinkOn, SPLIT_THINK_KEY, thinkTags, normalizeThinkTags, THINK_TAGS_KEY } from '../reasoning.js';
import { backendKind } from '../llm.js';
import { backupSection, exportAll } from './backup.js';   // 「整体备份」一节（备份全部数据 / 从备份恢复；逻辑都在 backup.js）；exportAll 给「先备份再清空」用（只在函数体里调用）
import { forgetDir } from './backup-dest.js';   // 「清空所有数据」时连记住的备份文件夹一起忘掉（只在函数体里调用）
import { stopMirrorNow } from './mirror.js';   // 「清空所有数据」时先断开镜像（只在函数体里调用）
import { tavernSection } from './tavern-ui.js'; // 「和酒馆整体互通」一节（酒馆整体备份 zip 的导入 / 导出成酒馆目录结构；逻辑都在 tavern-ui.js）
import { changelogSection } from './changelog-ui.js';   // 「更新日志」折叠块（只在 renderAboutPage 里调用，函数体内用，不碰循环依赖）
import { pwaSection, versionSection } from './pwa-ui.js';       // 「安装到主屏幕」（只在网页版显示）和「版本与更新」两块（逻辑在 pwa-ui.js / src/pwa.js）
import { renderProviderTab } from './tab-provider.js';   // 「接口」页（和 tab-provider.js 有循环依赖：这里只在函数体里调用）
import { renderStylePage } from './phone/wallpaper-pages.js';   // 「样式」页的锁屏 / 桌面壁纸两段（只依赖 phone-store，没有循环）
import { leaveThemeSelect } from './theme.js';   // 「样式」页主题块的选择模式复位（只在函数体里调用）
import { hapticsSupported, hapticsOn, setHaptics, haptic } from './haptics.js';   // 「震动反馈」开关（叶子模块）
import { perfHudOn, setPerfHud } from './perf-hud.js';   // 「显示性能数字」开关（诊断用，默认关）

// ───────────────────────────── 手机 Settings（原「杂项」页） ─────────────────────────────

const SHOW_FLOOR_KEY = 'smalltalk.showFloor';

/** 启动时调一次：按 localStorage 设好 data-hide-floor 和勾选框，并接上勾选框的事件。属性一直在，只是那个可见的号显不显示（前端卡读的 mesid 不受影响） */
export function initShowFloor() {
    let off = false;
    try { off = localStorage.getItem(SHOW_FLOOR_KEY) === '0'; } catch { /* 读不到就按默认显示 */ }
    const box = $('#show-floor');
    const paint = on => document.documentElement.toggleAttribute('data-hide-floor', !on);
    box.checked = !off;
    paint(!off);
    box.addEventListener('change', () => {
        paint(box.checked);
        try { if (box.checked) localStorage.removeItem(SHOW_FLOOR_KEY); else localStorage.setItem(SHOW_FLOOR_KEY, '0'); } catch { /* 存不了就只在这次页面里生效 */ }
    });
    initSplitThink();   // 同一页的另一个设备偏好开关，跟着一起接线（app.js 只调 initShowFloor）
    initPerfHudBox();   // 同上：「显示性能数字」
    initHapticsBox();   // 同上：「震动反馈」
}

/** 「震动反馈」勾选框（#haptics-toggle，静态，默认开）：浏览器没有 vibrate（电脑、iPhone）时整块（#haptics-row）保持隐藏。读写在 haptics.js */
function initHapticsBox() {
    const box = $('#haptics-toggle'), row = $('#haptics-row');
    if (!box || !row || !hapticsSupported()) return;
    row.hidden = false;
    box.checked = hapticsOn();
    box.addEventListener('change', () => { setHaptics(box.checked); if (box.checked) haptic('tap'); });   // 打开的那一下顺手震一次，让人立刻感觉到
}

/** 「显示性能数字」勾选框（#perf-hud，静态，默认关）：读写和文字块都在 perf-hud.js；文字块本身由 app.js 启动最后的 initPerfHud 按开关建 */
function initPerfHudBox() {
    const box = $('#perf-hud');
    if (!box) return;
    box.checked = perfHudOn();
    box.addEventListener('change', () => setPerfHud(box.checked));
}

/**
 * 「把回复开头的思考折叠起来（不再发回给模型）」勾选框（#split-think，静态）：默认开；关掉在 localStorage 记 '0'（reasoning.js SPLIT_THINK_KEY）。
 * 读开关的地方都现读（pipeline.js displaySplit / promptContent），所以这里改完只要重画聊天区、刷新「拼装」预览；
 * 聊天区按显示文字比对决定重画哪几楼（chat.js renderChat），有思考的楼文字变了自然重画，别的楼不动。
 */
function initSplitThink() {
    const box = $('#split-think');
    if (!box) return;
    box.checked = splitThinkOn();
    // 「还要当成思考的标签」输入框（#think-tags）：存规范化后的逗号分隔字符串，空 = 删键；开关关着时置灰
    const tagsInput = $('#think-tags');
    const syncTags = () => { if (tagsInput) { tagsInput.disabled = !box.checked; $('#think-tags-row')?.classList.toggle('dim', !box.checked); } };
    if (tagsInput) {
        tagsInput.value = thinkTags().join(', ');
        const commit = () => {
            const names = normalizeThinkTags(tagsInput.value);
            try { if (names.length) localStorage.setItem(THINK_TAGS_KEY, names.join(',')); else localStorage.removeItem(THINK_TAGS_KEY); } catch { /* 存不了：thinkTags 读不到，只有内置两组 */ }
            tagsInput.value = names.join(', ');   // 回显规范化后的结果（非法的项被丢掉了用户看得见）
            renderAll();
            refreshPreview();
        };
        tagsInput.addEventListener('change', commit);
    }
    syncTags();
    box.addEventListener('change', () => {
        try { if (box.checked) localStorage.removeItem(SPLIT_THINK_KEY); else localStorage.setItem(SPLIT_THINK_KEY, '0'); } catch { /* 存不了：splitThinkOn 读不到，按默认开 */ }
        syncTags();
        renderAll();
        refreshPreview();
    });
}

/**
 * 重画 Settings 里某一页的动态部分。只画要看的那一页：进入那一页时、那一页开着且状态变了时调用；
 * 不可见的页不白画，也不会漏——每次进页都会重画一遍，所以菜单 → 下一页 → 返回 → 再进，看到的永远是最新的。
 * @param {string|null} [page] 页的 id；null / 菜单页没有动态内容，什么也不画；'all' 把这里自己画的几页全画（openSettings 要按选择器找还没画出来的元素时用；
 *   接口页不在 'all' 里：它的容器是静态的，按选择器找得到，而接口页每画一次都要去读一遍接口列表，不值得为找个元素白画）
 * @param {boolean} [force] 只对「接口」页有意义：它平时不跟着后台重画走（见 tab-provider.js），进这一页时传 true 才重建
 */
export function renderMiscTab(page = 'all', force = false) {
    if (page === 'misc' || page === 'all') renderMiscPage();
    if (page === 'backup' || page === 'all') renderBackupPage();
    if (page === 'about' || page === 'all') renderAboutPage();
    if (page === 'provider') renderProviderTab(force);
    if (page === 'style' || page === 'all') renderStylePage();   // 主题块是静态的（theme.js 画）；这里画锁屏 / 桌面两段壁纸
    if (page === 'style' && force) leaveThemeSelect();   // 进「样式」页（app.js 的 onSettingsPage 传 force）：主题的选择模式复位；平时的后台重画不动它
}

function renderBackupPage() {
    $('#misc-rest-backup').replaceChildren(backupSection(), tavernSection());
}

/**
 * 「清空所有数据」页。说明里的清单要和 resetAll 实际删的一致：resetAll 删的是这个浏览器 IndexedDB 里本站的【全部】键
 * （data-inventory.js STORE_KEYS 登记的那些：卡、存档和目录、脚本变量、预设、global 里的人设 / 便签 / 世界书 / 正则 / 变量 / 各种设置、
 * 手机的会话 / 图 / 预设 / 表情 / 壁纸 / 个人资料、Reading 的书架 / 书 / 书的划线，网页版还有 'endpoints' 里的接口和 key）；划线挂在存档上，跟着一起没。
 * 不删的：localStorage 里的界面偏好（LOCAL_STORAGE_PREFS：主题、面板收起、指引弹窗、脚本悬浮界面的隐藏、直通脚本的信任记录），
 * 本地版服务端的接口配置（~/.smalltalk/config.json，页面碰不到），网页版的离线缓存（只有程序文件，没有数据）。
 * 接口那一句按后端种类写（和 resetAll 确认框里的判断一样）；读到之前先不写那一句，读到了再补上。
 */
function renderAboutPage() {
    const resetBox = h('div', { class: 'about-reset' });
    $('#misc-rest-about').replaceChildren(
        pwaSection(),                                   // 安装到主屏幕（本地版自己藏起来，连同它末尾那条分隔线）
        versionSection(),                               // 版本与更新
        changelogSection(),                             // 更新日志（默认折叠，展开才去取 changelog.md）
        h('hr', { class: 'about-sep about-sep-big' }),  // 间距大得多的分隔线：把"清空数据"隔得远一点，免得手滑
        resetBox);
    renderResetBlock(resetBox);
}

function renderResetBlock(box) {
    const epLine = h('li', { 'data-fk': 'reset-endpoints' });
    box.replaceChildren(
        h('div', { class: 'section-title' }, '数据'),
        h('div', { class: 'dim reset-desc', 'data-fk': 'reset-desc' },
            h('div', null, '清空会删掉这个浏览器里 Juttu 的全部数据，删掉就找不回来了：'),
            h('ul', { class: 'reset-list' },
                h('li', null, '角色卡，所有存档和聊天记录（连同外置记忆、作者注释、划线 / 摘抄）'),
                h('li', null, '预设、世界书、正则、人设和便签、变量'),
                h('li', null, '手机里的好友和聊天、朋友圈、日历事项、聊天预设、表情包、壁纸、个人资料'),
                h('li', null, 'Ideas 里存在本机的「仅自己可见」的条目（公开发布到广场的不在这个浏览器里，不受影响）'),
                h('li', null, 'Reading 里导入的书、书里的划线和读到哪'),
                h('li', null, '手机 Music 里的歌曲、歌单和歌词'),
                h('li', null, '各种设置（外置记忆、上下文上限、世界书扫描深度、选用的模型等），以及记住的备份文件夹（文件夹里的备份文件不会被删）'),
                epLine),
            h('div', null, '不会被清的：主题、面板收起、提示弹窗的「不再提示」、脚本的显示和「应用全局美化」这几样——它们只是这台设备的界面偏好。')),
        h('div', { class: 'row' },
            h('button', { class: 'primary', 'data-fk': 'reset-with-backup', title: '先走「完整备份」（会问密码等）；备份文件真的下载了，才接着问要不要清空',
                onclick: resetAfterBackup }, '先备份再清空（推荐）'),
            h('button', { class: 'danger', 'data-fk': 'reset-now', title: '不备份，确认后直接清空', onclick: () => resetAll() }, '不备份直接清空')),
    );
    backendKind().then(kind => {
        epLine.textContent = kind === 'direct'
            ? '接口列表和 API key（网页版存在这个浏览器里，清空后要重新添加接口、重新填 key）'
            : '（本地版的接口和 API key 保存在本机程序里，不受影响）';
    }, () => epLine.remove());
}

/**
 * 「先备份再清空」：先走「备份」页「备份全部数据」同一个流程（backup.js exportAll，含密码框和表情包的勾），
 * 它说文件确实交给浏览器下载了（'done'）才接着走 resetAll（确认框照旧）；取消、失败、上一次备份还没结束都不清空，并说一句。
 * 只读标签页里一开始就拒绝（同 resetAll），免得白白备份一次之后才告诉用户清不了。
 */
async function resetAfterBackup() {
    if (persist.readOnly) return toast(readOnlyText(), 'error');
    const r = await exportAll();
    if (r !== 'done') return toast(r === 'cancelled' ? '备份取消了，没有清空' : '没能备份，没有清空', 'error');
    await resetAll({ backedUp: true });
}

function renderMiscPage() {
    const vars = ui.preview?.variables ?? state.variables;
    $('#misc-rest-misc').replaceChildren(
        h('div', { class: 'section-title' }, '变量（setvar / getvar）'),
        h('pre', { id: 'vars-view', class: 'block card', style: 'padding:8px 10px' }, JSON.stringify(vars, null, 2)),
        h('div', { class: 'row' },
            h('button', { onclick: () => { state.variables = { local: {}, global: {} }; save(); refreshPreview(); } }, '清空变量')),
        h('div', { class: 'section-title' }, '前端卡日志'),
        h('div', { class: 'dim', style: 'margin-bottom:4px' }, '消息里的前端卡（iframe）调用了哪些酒馆助手 API、哪些没实现、报了什么错。'),
        h('div', { id: 'frame-log', class: 'card', style: 'padding:6px 10px;max-height:300px;overflow:auto' }),
    );
    renderMiscLog();
}

/** 一条日志的文字：前端卡写楼层号（#3），酒馆助手脚本写脚本名（「名字」）；「脚本」页的日志区也用它 */
export const logLineText = l => `${l.time} ${l.scriptId !== undefined ? `「${l.scriptName ?? l.scriptId ?? '脚本沙箱'}」` : `#${l.messageId}`} [${l.level}] ${l.text}`;

export function renderMiscLog() {
    const box = $('#frame-log');
    if (!box) return;
    box.replaceChildren(...(ui.frameLog.length
        ? ui.frameLog.slice(-120).map(l => h('div', { class: `log-line ${l.level}` }, logLineText(l)))
        : [h('span', { class: 'dim' }, '（暂无）')]));
    box.scrollTop = box.scrollHeight;
}

/** @param {{backedUp?: boolean}} [o] backedUp：「先备份再清空」里备份刚做完，确认框开头说一句（别的不变） */
export async function resetAll({ backedUp = false } = {}) {
    // 只读（比如另一个标签页正在写）时不能删：删了那边马上又会写回去一部分，留下残缺的数据
    if (persist.readOnly) return toast(readOnlyText(), 'error');
    // 网页版（direct）的接口列表和 API key 存在同一个浏览器库的 'endpoints' 键里，下面「一次删光」会连它们一起删；
    // 本地服务版的接口配置在服务端文件里，不受影响。所以只有网页版要把这点写进确认框。
    const direct = await backendKind() === 'direct';
    if (!await confirmBox((backedUp ? '备份已经做好（请确认文件保存好了）。\n\n' : '') + '清空角色卡、预设、世界书、正则和聊天记录？' + (direct ? '\n\n网页版里保存在浏览器中的接口列表和 API key 也会一并删除（之后要重新添加接口、重新填 key）。' : ''),
        { title: '清空所有数据', ok: '清空', danger: true })) return;
    // 确认框开着的时候这个标签页可能变成了只读（被别的页面顶走了写入权）：那就不能删了
    if (persist.readOnly) return toast(readOnlyText(), 'error');
    // 先停掉保存（包括关页面时的那次），否则刷新前 state 又会被写回去
    await stopSaving();
    // 镜像文件夹（2026-12-08）先断开：同步置位，下面删键产生的通知一律不管，文件夹里的镜像文件一个不动（那正是最需要它们的时候）
    stopMirrorNow();
    // 新布局的所有键（meta / global / card:* / chat:*）以及可能残留的旧 'state'：库里的东西全是我们的，一次删光
    const keys = await store.keys('');
    await store.batch(keys.map(k => ({ del: k })));
    // 记住的备份文件夹在单独的小库里（ui/backup-dest.js），也忘掉；文件夹里的文件不动
    await forgetDir();
    location.reload();
}
