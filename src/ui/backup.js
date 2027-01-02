// 手机 Settings 的「整体备份」：备份全部数据 / 从备份恢复。读存储、落盘、弹框、提示。
// 要写哪些记录由 src/backup.js 的纯函数算；加密 / 解密在 src/backup-crypto.js。
//
// 用途：换设备（电脑 ↔ 手机、换浏览器、从本地版搬到网页版）。整体备份就是全部，没有勾选：
// 所有卡和存档、所有预设、全局设置、接口列表（网页版连 key 一起）。单张卡 / 世界书 / 存档按酒馆格式导出在别处。
//
// ── 导出（exportAll）──
//   1. 先落盘（只读标签页不落盘，导出存储里已经保存的内容），一个事务里读出 global / card:* / chat:* / preset:*（同一时刻的快照）
//   2. 问接口层要接口列表：exportEndpointsForBackup()（llm.js，key 离开接口层的唯一通道）；网页版再记下聊天 / 记忆 / 手机用的「接口地址 + 模型名」（selection，backup-selection.js，不含 key）
//   3. 弹导出对话框：小计、密码（含 key 时必填且至少 8 位）、各种提醒。确认后在对话框里显示「正在加密…」
//   4. 含 key 或设了密码 → 整个备份 JSON 用密码加密（encryptBackup）→ 下载；否则下载明文 JSON
//   5. （2026-11-30）有音乐 / 书、导出框里勾着「带上音乐」「带上书」：第 4 步的结果不直接下载，而是原样放进一个 zip，
//      音乐和书放在旁边的文件夹里（不加密），下载 .zip（ui/media-backup.js buildMediaZip；不加密的部分里再搜一遍 key）。都没勾 = 和以前一模一样
//
//   6. （2026-12-02）压缩（types.js「备份文件的压缩」）：明文单文件 = 整个 gzip 成 .json.gz（压完当场解一遍核对，gzipVerified）；
//      加密的 = 先 gzip 再加密（容器 version 2，外面照旧 .json）；zip 里那份明文不另外 gzip（zip 自己 deflate）。浏览器不支持压缩就和以前一样
//   「一键备份」（quickBackup，2026-12-02）和「完整备份」（exportAll）走同一个 runExport：一键（2026-12-09 起）固定不加密、不带 key / 音乐 / 书，不弹框直接下载；
//      「发送到…」按上次完整备份记下的选择（ui/backup-remind.js loadPrefs，【不记密码】），要加密时只弹一个密码框。成功后都记下备份时间和数据指纹（提醒备份用，noteBackupDone）
//   去处（2026-12-02，ui/backup-dest.js）：最后一步「下载」换成 deliver——连着备份文件夹时写进文件夹（固定文件名、覆盖写、上一份改名留着；
//      完整备份的对话框里有个可取消的勾），写不进去就提示原因并照常下载；「发送到…」（shareBackup）按上次完整备份的选择生成，生成好了弹「准备好了」框，
//      在用户那次点击里调 navigator.share。备份的内容、加密、压缩、自检一点不变
//
// ── 恢复（importBackupFile）── 任何一步取消都是什么都不写；所有弹框都在拿锁、暂停保存之前问完
//   1. 读文件、校验整体形状（parseBackup）。加密的：弹密码框（可重试），解密后再 parseBackup 一次
//   2. 判断是不是「空的浏览器」（isEmptyForRestore）：是 → 换新设备，内容和三样设置按备份原样恢复，不问；
//      当前在用的选择（当前预设、人设、接口和模型……）用默认值（规则见 backup.js「全局记录的三类字段」）
//      否则 → 备份里有可应用的设置（settingsInBackup：外置记忆设置、上下文上限、世界书扫描设置）时弹框只问一句
//      「是否应用备份中的……」（是 / 否 / 取消）。内容两种回答下都取并集；当前选择两种回答下都保持本机的
//   3. 盖上「正在恢复…」的遮罩（withRestoreOverlay：整页点不动、键盘也挡住，结束后一定撤掉），
//      拿存档层的锁（archive.js 的 op：生成中 / 只读 / 正在切换时拒绝），先落盘，然后暂停保存（persist.paused）
//   4. 一个事务里读出所有已有的卡 / 存档 / 预设，算出导入计划（planBackupImport，纯函数）；空浏览器的判断在这里再核对一次
//   5. 一个事务里写入全部新记录 + 新卡的目录 + （并进已有卡的）目录补条目 + 并进本机已有存档的划线（只改那条记录的 highlights）+ 新的 global（内容并集 + 设置；什么都没变时不写），详见 doImport 的注释
//   6. 逐条读回比较；不一致就把这次新建的键删掉、把改过的目录 / 存档记录（并划线的）/ global 还原
//   7. 内存跟上：预设列表、当前卡的目录、（写了 global 时）重读全局层；恢复保存，补一次保存，刷新界面
//   8. 接口：逐个新建 / 补 key（失败只影响接口这一项）。聊天 / 记忆用的模型【不】自动指到新建的接口上（当前选择不从备份拿）
//   9. 原来一张卡都没有：切到备份里原来的当前卡 / 存档
//   gzip（.json.gz，2026-12-02，按文件头 1F 8B 认）：第 1 步之前先流式解压成文字（backup-gzip.js gunzipText：边解边数，超过 200 MB 就停、坏了 / 截断了说清楚），
//   之后照旧 parseBackup。加密容器 version 2 的解压在 decryptBackup 里（同一个上限）。
//   zip（带音乐 / 书，按文件头认）：第 1 步之前先从 zip 里读出那份普通备份（ui/media-backup.js openMediaZip；酒馆的 zip 认出来就说该去哪导入），
//   之后 1–8 照旧；普通那份成功之后，再在遮罩下一首一首 / 一本一本并入音乐和书（importMedia），结果并进同一条提示
//
// ── API key 的路径（这一节是本文件最要紧的约束）──
//   导出：exportEndpointsForBackup() 的返回值 → endpointsForExport() 清洗 → 只放进局部变量 full.endpoints（和 secrets，用来最后自检）
//         → JSON.stringify(full) 得到局部变量 text → encryptBackup(text, 密码) → 只有密文进入要下载的文本 → 下载后这些变量全部置空。
//         含 key 时不可能走到「不加密」那条路（对话框不放行，下载前还有一道自检 exportSelfCheck：加密的必须是只有已知头部 + 密文的容器，
//         明文的必须不含 key、任何一层都没有 apiKey 键；另在非密文部分搜一遍 key）。
//   恢复：加密文件 → decryptBackup → 局部变量 plain → parseBackup(plain, {fromEncrypted: true})（只有这时才保留 apiKey）
//         → parsed.backup.endpoints → importEndpoints 里交给 createEndpoint / updateEndpoint（接口层的正常写入路径）→ 置空。
//   给 key 设了密码的（保险箱模式，2026-12-31）：上面两条都用不上——主页面没有明文 key。备份带的是加密后的那份（vault / vaultList，src/vault-backup.js），
//         导出 = 从存储原样抄出来；恢复 = takeVault 校验形状 → doImport 的写入事务里判收不收、原样写进存储 → 重新加载到锁屏上由保险箱解开。主页面全程不解密。
//   key 和备份明文从不写进 state、不进 DOM、不进 console、不进 toast / 报错文字（报错只用我们自己写的中文句子和接口层已抹 key 的文字）。
//   图片搜索接口的 key（2026-11-29，types.js「图片搜索接口」）走同一条路：导出 phone/imgsearch-store.js exportImgSearchForBackup() → full.imgSearch（字段名也叫 apiKey，
//   所以 secrets、hasKeys、exportSelfCheck 的「明文里不许有 apiKey 字段」都原样管得到它）；恢复 parseBackup（明文的 apiKey 丢掉）→ importImgSearchFromBackup → 置空。

import { store } from '../store.js';
import { cardKey, chatKey, indexKey, presetKey, indexEntry } from '../migrate.js';
import { buildBackup, backupFileName, parseBackup, planBackupImport, mergeIndex, mergeChatHighlights, summaryText, countBackup, isEmptyForRestore,
    endpointsForExport, planEndpointImport, endpointSummaryText, endpointFailReason, settingsInBackup, exportSelfCheck, apiKeyFieldPlace, presetSensitivePlace, endpointHost } from '../backup.js';
import { encryptBackup, decryptBackup, cryptoAvailable, BackupCryptoError } from '../backup-crypto.js';
import { selectionForBackup, planSelectionFill } from '../backup-selection.js';
import { listEndpoints, createEndpoint, updateEndpoint, exportEndpointsForBackup, backendKind } from '../llm.js';
// 保险箱模式（给 key 设了密码）：主页面没有明文 key，备份里带的是【加密后的 key】（vault / vaultList 两个字段，src/vault-backup.js，2026-12-31）。
// 恢复时只有「没有任何接口、也没设过密码」的设备收下它（doImport 的写入事务里现判），收下后这台设备就是保险箱模式、要重新加载到锁屏上输密码。
// src/vault-backup.js 会带进保险箱的模块，只在函数体里 import()（不设密码的用户启动时不取它）
import { vaultInfo } from '../vault-state.js';
/** 旧格式的备份（key 用备份密码加密的那种）恢复到设了密码的设备：key 不恢复 */
const VAULT_RESTORE_NOTE = '这台设备的 key 设了密码，这份备份里的 key 没有恢复（接口的名字、地址、模型名单照常恢复），要到「接口」页重新填';
/** 备份里有加密的 key、但这台设备不收（planVaultRestore 的 reason） */
const VAULT_SKIP_TEXT = { endpoints: '备份里有加密的 key，但本机已有接口，所以没有恢复 key', vault: '备份里有加密的 key，但本机已经给 key 设过密码，所以没有恢复 key',
    server: '备份里有加密的 key，只有网页版能用，这里没有恢复 key' };
import { h, toast, uid, download } from './dom.js';
import { ui, persist, presets, flushNow, presetBlocked, reloadGlobalFromStore, reloadCardVars, stopSaving, STOPPED_TEXT, adoptRestoredHighlights, readOnlyText, patchPhone } from './state.js';
import { PREDRAFT_KEY, unpackPreDraft } from '../prepreset.js';
import { runArchiveOp, openChat, showStoreError } from './archive.js';
import { renderAll } from './shell.js';
import { stopScripts, reconcileScripts } from './script-host.js';   // 循环依赖：只在函数体里调用
import { CARDVARS_PREFIX, cardVarsKey, unionCardVars } from '../cardvars.js';
import { CARDBG_PREFIX, cardBgKey, normalizeCardBg } from '../cardbg.js';   // 角色卡的聊天背景图（纯函数，2026-12-31）
import { refreshCardBg } from './card-bg.js';   // 只在函数体里调用
import { invalidateArchiveTab } from './tab-archive.js';
import { refreshEndpoints, refreshHealth } from './tab-provider.js';   // 循环依赖：只在函数体里调用
import { isPhoneBackupKey, hasPhoneData, phoneEntriesFrom, phoneForBackup, planPhoneImport, wallpaperChanges, profileChanged, chatSettingsChanged, countPhone, stickersBytes, photosBytes,
    PHONE_KEY, PHONE_INDEX_KEY, sessionKey, imageKey } from '../phone-backup.js';
import { MOMENTS_KEY } from '../phone-moments.js';
import { CAL_KEY } from '../phone-calendar.js';
import { ALTER_LETTERS_KEY } from '../alter-letter.js';
import { usedImageIds } from '../phone-data.js';
import { reloadPhoneFromStore, remapSessionBooks } from './phone/phone-store.js';   // 循环依赖：只在函数体里调用
import { isPhoneBusy } from './phone/phone-gen.js';            // 同上
import { commentRun } from './phone/reading/reading-comments-run.js';   // 同上
import { exportImgSearchForBackup, importImgSearchFromBackup, imgSearchCount } from './phone/imgsearch-store.js';   // 同上
import { imgSearchSummaryText } from '../phone-imgsearch.js';
// 带音乐 / 书时的 zip 形态（2026-11-30，types.js「整体备份的 zip 形态」）：打包、打开、并入都在 ui/media-backup.js，纯逻辑在 src/media-backup.js
import { mediaInfo, buildMediaZip, fileIsZip, openMediaZip, importMedia, MAX_ZIP_INNER_BYTES } from './media-backup.js';   // 循环依赖：只在函数体里调用
import { hasMediaData, zipNameFor, mediaSummaryText } from '../media-backup.js';
// 压缩（2026-12-02）和一键备份 / 提醒备份（2026-12-02，types.js「一键备份、提醒备份」）
import { compressionAvailable, gzipVerified, gunzipText, isGzipHead, GzipError } from '../backup-gzip.js';
import { quickPlan, prefsAfterFull } from '../backup-remind.js';
import { openShell, askChoice } from './dialog.js';   // 页内弹框的公共外壳（叶子模块）
import { loadPrefs, savePrefs, noteBackupDone, dataFingerprint } from './backup-remind.js';   // 循环依赖：只在函数体里调用
// 备份的去处（2026-12-02，types.js「备份的去处：固定文件夹、系统分享」）：备份文件夹、「发送到…」。只管放到哪，备份内容一点不变
import { dirAvailable, getDir, dirPermission, writeToDir, destSection, shareAvailable, canShareFile, askShare } from './backup-dest.js';   // 循环依赖：只在函数体里调用
import { undatedName, mimeOf, sizeText } from '../backup-dest.js';
import { forgetVaultMark } from './mirror.js';   // 循环依赖：只在函数体里调用
import { mergeKeysBackup } from '../mirror.js';  // 镜像里加密的接口和 key 恢复时并进主体（纯函数）
import { storageUsageSection } from './storage-usage.js';   // 循环依赖：只在函数体里调用
import { THEME_KEY_PREFIX, themeKey, planThemeImport } from '../theme-pack.js';   // 导入的主题（纯函数）
import { reloadImportedThemes } from './theme.js';   // 恢复进来新主题后重读列表（只在函数体里调用）
import { PET_KEY_PREFIX, petKey, planPetImport } from '../pet-store-format.js';   // 导入的桌宠（纯函数，2026-12-21）
import { PET_TALK_PREFIX, petTalkKey, mergePetTalk, isPetTalkId, normalizePetTalk } from '../pet-talk.js';   // 桌宠语录（纯函数，2026-12-21 第三步）
import { PET_FOOD_KEY, mergePetFood } from '../pet-food.js';   // 桌宠「吃什么」的候选菜（纯函数，2026-12-21 第四步）

let exporting = false;
let importing = false;

// cardvars:<cardId>（脚本变量、角色卡变量，cardvars.js）跟着卡进备份（buildBackup 把它挂在卡那一项的 vars 上）
// 手机的数据（'phone'、'phonechat:*'、'phoneimg:*'；目录 'phoneindex' 能重建、不带）也跟着整体备份走（buildBackup 拼成顶层的 phone 字段）
// 镜像文件夹的每日整包（ui/mirror.js）用同一份白名单
// 导入的主题（'theme:<id>'，2026-12-17）也在白名单里：buildBackup 把它们放进顶层的 themes，恢复时按 id 取并集（theme-pack.js planThemeImport）
// 导入的桌宠（'pet:<id>'，2026-12-21）同理：顶层 pets，恢复时按内容取并集（pet-store-format.js planPetImport）；酒馆导出（tavern-ui.js 自己的白名单）不带
// 角色卡的聊天背景图（'cardbg:<卡 id>'，2026-12-31）和 cardvars 一样跟着卡：挂在卡那一项的 bg 上
export const isBackupKey = k => k === 'global' || k.startsWith('card:') || k.startsWith('chat:') || k.startsWith('preset:') || k.startsWith(CARDVARS_PREFIX) || k.startsWith(CARDBG_PREFIX) ||isPhoneBackupKey(k) || k.startsWith(THEME_KEY_PREFIX) || k.startsWith(PET_KEY_PREFIX) || k.startsWith(PET_TALK_PREFIX) || k === PET_FOOD_KEY;
const isLegacyKey = k => k === 'state' || k.startsWith('state.v1.bak');
const MIN_PW_WITH_KEYS = 8;

/**
 * 一个事务里读出这些键的值（同一时刻的快照：读的途中别的写入插不进来）。
 * 借用 store.transact（读-改-写）：返回空的写列表，就是一次只读。
 */
async function readSnapshot(keys) {
    let values = [];
    await store.transact(keys, v => { values = v; return []; });
    return Object.fromEntries(keys.map((k, i) => [k, values[i]]));
}

const pwLen = s => [...s].length;   // 按字符数（emoji、汉字都算一个），不按 UTF-16 码元

// ───────────────────────────── 页内弹框 ─────────────────────────────
//
// 都是 JS 动态建的页内弹层，外壳是公共的 ui/dialog.js（bk-overlay / bk-panel 样式），Esc、点遮罩外面、后退 = 取消。不用 confirm / prompt。

/**
 * 只有几个按钮的对话框，返回用户点的按钮的 value；Esc / 点遮罩外面 / 点取消（value 为 null）返回 null。
 * getValue：点非取消按钮时再算一次要返回的东西（模型弹框要带上单选框的选择）
 * 初始焦点在 primary 按钮上（没有就是第一个）。
 */
function askDialog({ label, fk, lead, body = [], buttons, getValue }) {
    const first = buttons.find(b => b.primary) ?? buttons[0];
    return askChoice({ fk, title: label, body: [h('p', { class: 'imp-lead' }, lead), ...body], buttons, getValue, focus: first?.fk });
}

/**
 * 带输入框、确认后要「干一会儿活」的对话框（导出时加密、恢复时解密）。
 *   validate()：点确认时先检查输入，返回给人看的原因就不继续
 *   run()：真正干活，期间显示 busyText、禁用所有按钮和输入框、Esc / 点遮罩不响应；
 *          返回 {error} = 失败，留在对话框里显示原因（可以改了再试）；返回 {value} = 成功，对话框关闭并把 value 交出去
 *   alt（可选，2026-12-02）：{text, fk, run} 一个次要按钮，点了【不经 validate】直接跑 alt.run（同样的忙碌 / 出错 / 成功处理）
 * 关闭时清空所有输入框（密码不留在 DOM 里）。取消返回 null。
 */
function workDialog({ label, fk, body, okText, okFk, cancelFk, cancelText = '取消', validate, run, busyText, focusEl, alt }) {
    // 外壳（Esc / 点遮罩 / 后退 = 取消，忙时都不响应、遮罩带 aria-busy）是公共的 ui/dialog.js openShell
    const shell = openShell({ fk, title: label, panelClass: 'bkx-panel' });
    const { overlay } = shell;
    // 不管怎么关的（按钮、Esc、点遮罩、后退），都先清空所有输入框（密码不留在 DOM 里）。这个回调比调用方的 await 先登记，所以先跑
    const settled = shell.result.then(v => { for (const i of overlay.querySelectorAll('input')) i.value = ''; return v; });
    {
        const errEl = h('p', { class: 'bkx-error', 'data-fk': `${fk}-error`, role: 'alert', hidden: true });
        const busyEl = h('p', { class: 'bkx-busy', 'data-fk': `${fk}-busy`, 'aria-live': 'polite', hidden: true }, busyText);
        const showErr = t => { errEl.textContent = t || ''; errEl.hidden = !t; };
        const okBtn = h('button', { type: 'button', class: 'primary', 'data-fk': okFk }, okText);
        const cancelBtn = h('button', { type: 'button', 'data-fk': cancelFk }, cancelText);
        const altBtn = alt ? h('button', { type: 'button', 'data-fk': alt.fk }, alt.text) : null;
        shell.panel.append(
            h('div', { class: 'bk-body imp-body' }, ...body, errEl, busyEl),
            h('div', { class: 'bk-foot' }, cancelBtn, altBtn, okBtn));
        const setBusy = on => { shell.setBusy(on); busyEl.hidden = !on; };
        const close = result => shell.close(result);
        const submit = async (useAlt = false) => {
            if (shell.busy() || shell.closed()) return;
            const why = !useAlt && validate ? validate() : null;
            if (why) { showErr(why); return; }
            showErr('');
            setBusy(true);
            // 让「正在加密…」先画出来再开始算（PBKDF2 在手机上要一两秒）
            await new Promise(r => setTimeout(r, 30));
            let r;
            // run 可以改「正在…」那一行的字（带音乐打 zip 时报进度）
            try { r = await (useAlt ? alt.run : run)({ setBusyText: t => { busyEl.textContent = t; } }); } catch (e) { r = { error: e instanceof BackupCryptoError || e instanceof GzipError ? e.message : `出错了：${e?.message ?? e}` }; }
            if (shell.closed()) return;
            busyEl.textContent = busyText;
            setBusy(false);
            if (r && r.error) { showErr(r.error); return; }
            close(r ? r.value : true);
        };
        // Esc 由外壳管；输入框里按回车 = 确认（忙的时候不响应）
        overlay.addEventListener('keydown', e => {
            if (shell.busy()) return;
            if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') { e.preventDefault(); submit(); }
        });
        okBtn.addEventListener('click', () => submit(false));
        altBtn?.addEventListener('click', () => submit(true));
        cancelBtn.addEventListener('click', () => { if (!shell.busy()) close(null); });
        document.body.append(overlay);
        (focusEl ?? okBtn).focus();
    }
    return settled;
}

/** 密码框 + 「显示密码」开关。返回 {inputs, toggle}；toggle 切换这些输入框的 type */
function passwordInputs(specs) {
    const inputs = specs.map(s => h('input', { type: 'password', class: 'bkx-pw', autocomplete: s.autocomplete, 'data-fk': s.fk, 'aria-label': s.label,
        autocapitalize: 'off' }));
    const box = h('input', { type: 'checkbox', 'data-fk': 'bkx-show' });
    box.addEventListener('change', () => { for (const i of inputs) i.type = box.checked ? 'text' : 'password'; });
    const toggle = h('label', { class: 'bkx-show' }, box, h('span', null, '显示密码'));
    return { inputs, toggle };
}

// ───────────────────────────── 导出 ─────────────────────────────

/**
 * 「完整备份」（原来的「备份全部数据」「完整备份…」）：弹完整的导出对话框。
 * 返回这次的结果（「清空所有数据」页的「先备份再清空」要知道备份是不是真的做完了；别的调用方不看返回值，行为不变）：
 *   'done' = 文件已经交给浏览器下载；'cancelled' = 用户在对话框里取消了；'failed' = 没能导出（保存失败、不能加密、出错……，原因已经提示过）；
 *   'busy' = 上一次备份还没结束，这次什么都没做
 * @returns {Promise<'done'|'cancelled'|'failed'|'busy'>}
 */
export function exportAll() { return runExport('full'); }

/**
 * 「一键备份」（2026-12-02，types.js「一键备份、提醒备份」）：不弹框，直接生成并下载（连着备份文件夹就写进去），只出一条完成提示（文件名、大小）。
 *   2026-12-09 起固定是：不加密、不带 key、不带音乐和书，带表情和聊天图片（= quickPlan 的默认，「备份」页上那行说明写的就是这个）；
 *   以前它按上次完整备份的选择来（可能弹密码框），现在只有「发送到…」还那样（见下）。返回值同 exportAll。
 * @returns {Promise<'done'|'cancelled'|'failed'|'busy'>}
 */
export function quickBackup() { return runExport('quick'); }

/**
 * 「发送到…」（2026-12-02，ui/backup-dest.js）：按上次完整备份时的选择（src/backup-remind.js quickPlan；上次带了 key 或设了密码就弹只有密码框的小对话框，
 * 次要按钮「这次不带 key / 不加密，直接备份」），最后不下载，而是弹「准备好了」框、
 * 用户点「发送」时 navigator.share({files})。文件名固定不带日期。分享面板里取消 = 'cancelled'（不记备份时间）。
 * @returns {Promise<'done'|'cancelled'|'failed'|'busy'>}
 */
export function shareBackup() { return runExport('share'); }

/**
 * 导出的整个流程（完整 / 一键共用）：读快照 → 拼备份对象 → （完整：弹对话框；一键：按上次的选择，必要时只问密码）→ run 生成并下载 → 提示 → 记下时间和指纹。
 * @param {'full'|'quick'|'share'} mode   share = 「发送到…」：选项同 quick，最后交给系统分享面板
 */
async function runExport(mode) {
    if (exporting) return 'busy';
    exporting = true;
    // 这几个变量里会有明文的备份和 key：只在这个函数里、只活到下载完成
    let full = null, secrets = [];
    try {
        // 备份文件夹（ui/backup-dest.js）：连着就往里写（「发送到…」除外）。一键备份不一定弹框：写文件夹要的权限必须趁这次点击的激活还在时要
        // （后面读快照、加密、压缩都是异步的，等做完激活可能已经过期）。结果这里不用：写之前 writeToDir 会再查一次，没有就退回下载
        const dir = mode !== 'share' && dirAvailable() ? await getDir() : null;
        if (dir && mode === 'quick') await dirPermission(dir, 'readwrite');
        const quickLike = mode === 'quick' || mode === 'share';
        const ro = persist.readOnly || persist.stopped;
        if (!ro && !await flushNow()) { toast('当前内容没能保存，已取消备份（不然备份的不是最新的）', 'error'); return 'failed'; }
        const keys = await store.keys('');
        // 提醒备份用（ui/backup-remind.js）：读快照之前的时间和数据指纹。读不出指纹不挡备份（下次提醒最多多提醒一次）
        const startedAt = Date.now();
        let sig = '';
        try { sig = await dataFingerprint(keys); } catch (e) { console.warn('算数据指纹失败（不影响备份）', e?.message ?? e); }
        const entries = await readSnapshot(keys.filter(isBackupKey));
        // 旧版本的数据只看在不在，不读（可能很大），也不导出
        for (const k of keys.filter(isLegacyKey)) entries[k] = null;
        const now = new Date();
        const built = buildBackup(entries, { now });
        full = built.backup;
        const kind = await backendKind();

        // 接口列表不在存储的 global 里（本地服务版在服务端文件，网页版在单独的 'endpoints' 键），要问接口层要。
        // 读不到就不带接口，但要在对话框里说清楚（网页版里这意味着 key 没进备份）
        let epError = '';
        try {
            // 不再记 refEndpoints（「聊天 / 记忆用的模型指向哪个接口地址」）：接口和模型是当前在用的选择，不进备份
            const eps = endpointsForExport(await exportEndpointsForBackup());
            if (eps.length) full.endpoints = eps;
            // 正在用的接口 + 模型（2026-12-03，backup-selection.js）：只记地址和模型名，不记 id、不含 key；
            // 只在网页版、带了接口列表时写。读不到接口列表就不写这一块（不影响别的）
            if (kind === 'direct' && eps.length) {
                try {
                    const sel = selectionForBackup({ chat: entries.global?.chatModel, memory: entries.global?.memory?.modelRef, phone: entries[PHONE_KEY]?.modelRef },
                        await listEndpoints(), eps);
                    if (sel) full.selection = sel;
                } catch (e) { console.warn('没记下正在用的接口和模型（不影响备份）', e?.message ?? e); }
            }
        } catch (e) {
            epError = `读不到接口列表（${e?.message ?? e}），这次备份不含接口`;
            delete full.endpoints;
            delete full.selection;
        }
        // 用户自己加的图片搜索接口（2026-11-29，types.js「图片搜索接口」）：key 存在这个浏览器里（两种版本都是），跟着「接口和 key」这一套走——
        // 带 key 就算进 secrets（hasKeys → 必须设密码、整个文件加密），不加密时把 key 去掉。读不到就不带，在对话框里说一句
        try {
            const iss = await exportImgSearchForBackup();
            if (iss.length) full.imgSearch = iss;
        } catch (e) {
            epError = (epError ? epError + '；' : '') + '读不到图片搜索接口，这次备份不含它们';
            delete full.imgSearch;
        }
        // 保险箱模式：接口层给的列表本来就没有 key（llm-vault.js exportEndpointsForBackup）。能带的是加密后的那份：密文和公开缓存在一个事务里读，保证对得上。
        // 它不进 full：make 按这次「带不带 key」决定放不放（一键备份永远不放）。没有任何 key 时不带——免得换设备后白白要一次密码
        let sealed = null;
        if (vaultInfo.mode === 'vault') {
            const vm = await import('../vault-backup.js');
            const snap = await readSnapshot([...vm.VAULT_BACKUP_KEYS]);
            const v = vm.vaultForBackup(vm.VAULT_BACKUP_KEYS.map(k => snap[k]));
            if (v?.why) epError = (epError ? epError + '；' : '') + `加密的 key 读不出来（${v.why}），这次备份不带 key`;
            else if (v && (v.keys || v.searchKeys)) sealed = v;
            if (sealed?.pending) epError = (epError ? epError + '；' : '') + '上次给 key 设密码还没做完，备份里可能缺最近新加的接口和 key：刷新页面、在锁屏上解锁后再备份一次';
        }
        // secrets：备份对象里所有的 key。就算这次选了「不带 key」（下面 run 里去掉），也照样拿它们在要下载的文本里搜一遍
        secrets = [...(full.endpoints ?? []), ...(full.imgSearch ?? [])].map(e => e.apiKey).filter(k => typeof k === 'string' && k);
        const n = countBackup(full);
        if (sealed) { n.keys = sealed.keys; n.searchKeys = sealed.searchKeys; }   // 提示里的「几个带 key」按公开缓存数
        // 表情包：导出框里一个勾（默认勾着，用户定的）。取消勾选时 run 里把 phone 字段换成不带表情的那份。
        // 聊天里发的图片（2026-11-29）跟着同一个勾：count / bytes 把两样加起来，photos 单独给文案用
        const stickerInfo = { count: n.phone.stickers + n.phone.photos, stickers: n.phone.stickers, photos: n.phone.photos, bytes: stickersBytes(full.phone) + photosBytes(full.phone) };
        const hasKeys = secrets.length > 0;
        const canEncrypt = cryptoAvailable();
        // 压缩（2026-12-02，types.js「备份文件的压缩」）：浏览器有 CompressionStream 就压；没有就和以前一样不压
        const canGzip = compressionAvailable();
        // 音乐和书（2026-11-30）：导出框里各一个勾（默认勾着、可以取消；没有就不显示）。勾了任何一个 = 导出的是 zip（ui/media-backup.js）
        const media = await mediaInfo();
        if (mode === 'full' && hasKeys && !canEncrypt) {
            toast('这个浏览器现在不能加密（需要用 https:// 或 localhost / 127.0.0.1 打开页面）。备份里有 API key，不加密不能导出，所以没有导出。', 'error');
            return 'failed';
        }

        /**
         * 生成并下载。不改 full（对话框里出错可以改了选项再试，每次都从 full 重新拼）。
         * withKeys：带不带 key（没有 key 时无所谓）。不带 = 接口和图片搜索接口里的 apiKey 去掉，文件照样可以加密或不加密。
         * withSealed：保险箱模式下带不带加密后的 key（sealed）。它本身就是密文，所以不要求设密码；默认不带（一键备份）。
         * toDir：写进备份文件夹（dir）而不是下载。
         * 返回 {error} = 没下载（留在对话框里 / 提示出来）；{value} = 已交给浏览器下载 / 已写进文件夹 / （share）已生成、等着发送
         */
        const make = async (password, { withStickers = true, withMusic = false, withBooks = false, withKeys = true, withSealed = false, toDir = false, setBusyText } = {}) => {
            /**
             * 最后一步：把生成好的文件放到该去的地方（2026-12-02 之前这里就是 download）。返回 value 里和去处有关的几项：
             *   name / bytes：最终的文件名和大小；dir：写进了哪个文件夹（名字）；kept：上一份改名留着了；dirFailed：没写进文件夹的原因（已改为下载）；
             *   share：等着发送的 File（固定文件名）、dlName：要改为下载时用的带日期的名字
             */
            const deliver = async (name, blob) => {
                if (mode === 'share') {
                    const fixed = undatedName(name);
                    return { name: fixed, bytes: blob.size, dlName: name, share: new File([blob], fixed, { type: mimeOf(fixed) }) };
                }
                if (toDir && dir) {
                    const w = await writeToDir(dir, undatedName(name), blob);
                    if (w.ok) return { name: w.name, bytes: w.bytes, dir: w.dir, kept: w.kept };
                    download(name, blob);
                    return { name, bytes: blob.size, dirFailed: w.why };
                }
                download(name, blob);
                return { name, bytes: blob.size };
            };
            // 写文件夹要的权限趁这次点击（对话框的确认 / 次要按钮）的激活还在时先要：下面加密、压缩完再要可能已经过期
            if (toDir && dir) await dirPermission(dir, 'readwrite');
            const keysIn = hasKeys && withKeys;
            const sealedIn = !!sealed && withSealed;
            const b = { ...full, ...(sealedIn ? { vault: sealed.vault, vaultList: sealed.vaultList } : {}) };
            if (!withStickers && stickerInfo.count) {
                const phone = phoneForBackup(entries, { stickers: false });
                if (phone) b.phone = phone; else delete b.phone;
            }
            // 没设密码 = 明文文件：只有不带 key 时才允许走到这里（对话框已经拦过，这里再拦一次）
            if (!password && keysIn) return { error: '这个备份里有 API key，必须设密码' };
            if (!keysIn && b.endpoints) b.endpoints = b.endpoints.map(({ apiKey: _k, ...rest }) => rest);
            if (!keysIn && b.imgSearch) b.imgSearch = b.imgSearch.map(({ apiKey: _k, ...rest }) => rest);
            let text = JSON.stringify(b);
            let out;
            if (password) {
                // 先压缩再加密（version 2）；浏览器不支持压缩时 encryptBackup 自己退回不压缩（version 1）
                const file = await encryptBackup(text, password, { hasKeys: keysIn, now, compress: canGzip });
                out = JSON.stringify(file);
            } else {
                out = text;
            }
            text = null;
            // 最后一道检查（规则见 backup.js exportSelfCheck：结构断言为主，只在非密文部分搜 key）。
            // 控制台只记原因代号，不记 key、不记文件内容。明文要压缩的：检查的是压缩前的原文，压完再当场解一遍核对（gzipVerified）
            const why = exportSelfCheck(out, { encrypted: !!password, hasKeys: keysIn, secrets, plain: b });
            if (why) {
                console.error('备份下载前自检没通过：', why);
                // 明文备份里有名为 apiKey 的字段：多半是用户的内容里恰好有这么个字段（比如一个叫 apiKey 的全局变量，
                // 或导入的卡 / 世界书里带着），不是接口的 key 漏了出来。说清楚是哪一类内容、怎么办；自检本身不放宽
                if (why === 'apikey-field') {
                    const place = apiKeyFieldPlace(b) ?? '备份的内容';
                    return { error: `为了安全没有下载：${place}里有一个名叫 apiKey 的字段，看起来像 API key，不能放进不加密的文件。`
                        + `可以设一个密码加密导出；或者到对应的地方把它改个名字（或删掉）再导出。` };
                }
                // 预设里还带着酒馆的连接信息（buildBackup 已经去掉了，走到这里说明哪条路漏了）：只说预设名和类别，不说值
                if (why === 'preset-sensitive') {
                    const p = presetSensitivePlace(b);
                    return { error: `为了安全没有下载：预设${p ? `「${p.name}」` : ''}里还带着酒馆的连接信息（${p ? p.categories.join('、') : '反代地址 / 密码等'}），不应该出现在备份里。这是程序的问题，请反馈` };
                }
                return { error: '为了安全没有下载：检查发现要下载的内容里可能带有未加密的 key。这是程序的问题，请反馈' };
            }
            const np = countPhone(b.phone);
            const innerName = backupFileName(now, { hasKeys: keysIn, encrypted: !!password, sealedKeys: sealedIn });
            // 带音乐 / 书：zip（里面那份普通备份就是上面自检过的 out，一字不改；明文不另外 gzip，zip 自己对它用 deflate）；都没勾 = 单个文件
            // media.music = 有歌或有 Alter 信里的视频（同一个勾）
            if ((withMusic && media.music) || (withBooks && media.books)) {
                let z;
                try {
                    z = await buildMediaZip({ innerName, innerText: out, withMusic: withMusic && media.music, withBooks: withBooks && media.books > 0, secrets, now, onProgress: setBusyText });
                } catch (e) {
                    if (e?.code === 'key-in-media') return { error: e.message };
                    if (e?.code === 'zip64') return { error: '音乐和书加起来太大了（超过 4 GB），这个版本打不了这么大的 zip。可以取消勾选「带上音乐」，音乐另外自己留好原文件' };
                    throw e;
                }
                out = null;
                const d = await deliver(zipNameFor(innerName), z.blob);
                return { value: { encrypted: !!password, keysIn, sealedIn, np, ...d, zip: true, tracks: z.tracks, videos: z.videos, books: z.books, missing: z.missing } };
            }
            // 明文单文件：gzip（.json.gz）。加密的已经在里面压过了，外面照旧是 JSON 容器（.json）
            if (!password && canGzip) {
                const bytes = await gzipVerified(out);
                out = null;
                const name = backupFileName(now, { hasKeys: false, encrypted: false, gzip: true, sealedKeys: sealedIn });
                const d = await deliver(name, new Blob([bytes], { type: 'application/gzip' }));
                return { value: { encrypted: false, keysIn, sealedIn, np, ...d } };
            }
            const blob = new Blob([out], { type: 'application/json' });
            out = null;
            const d = await deliver(innerName, blob);
            return { value: { encrypted: !!password, keysIn, sealedIn, np, ...d } };
        };
        /** 同 make；明文超过恢复时的上限（backup-gzip.js 'too-big-to-restore'）= 没有产出任何文件，说清多大、上限多少、怎么办。走 {error}，所以不记「备份过了」 */
        const run = async (password, o = {}) => {
            try { return await make(password, o); } catch (e) {
                if (!(e instanceof GzipError) || e.code !== 'too-big-to-restore') throw e;
                return { error: `${e.message}。${tooBigAdvice({ media, stickers: o.withStickers !== false && stickerInfo.count > 0, hasKeys,
                    plainZip: !password && ((o.withMusic && media.music) || (o.withBooks && media.books > 0)) })}` };
            }
        };

        let result;
        const prev = loadPrefs();
        let plan = null;
        if (mode === 'full') {
            result = await askExport({ n, hasKeys, sealed: !!sealed, server: kind === 'server', epError, canEncrypt, readOnly: persist.readOnly, stickers: stickerInfo, media, dirName: dir?.name ?? '',
                run: async (password, o) => {
                    const r = await run(password, { ...o, withSealed: o.withKeys, toDir: !!dir && o.toDir });
                    // 记下这次的选择（一键备份按它走）：只记勾选项和「设没设密码」，【不记密码】；对话框里没出现的勾沿用上一次
                    if (r?.value) savePrefs(prefsAfterFull({ encrypt: !!password, keys: hasKeys ? r.value.keysIn : sealed ? r.value.sealedIn : undefined,
                        music: media.music ? o.withMusic : undefined, books: media.books ? o.withBooks : undefined, stickers: stickerInfo.count ? o.withStickers : undefined }, prev));
                    return r;
                } });
            if (!result) return 'cancelled';   // 取消：什么都不下载（对话框里导出出错时用户只能改了再试或取消，所以出错没下载也落到这里）
        } else {
            // 一键备份（2026-12-09 起）固定是「不加密、不带 key、不带音乐和书」（「备份」页上那行说明就是这么写的），不再按上次完整备份的选择；
            // 带表情和聊天图片（默认选择里就带）。「发送到…」仍按上次完整备份的选择（可能要密码）。
            plan = quickPlan(mode === 'quick' ? null : prev, { hasKeys, tracks: Number(media.music), books: media.books, stickers: stickerInfo.count });
            if (mode === 'quick') plan.first = false;
            // 加密后的 key 只有「发送到…」带，而且上次完整备份带了 key 才带（它不需要密码，所以不经过 plan.withKeys）；一键备份永远不带
            const opts = { withStickers: plan.withStickers, withMusic: plan.withMusic, withBooks: plan.withBooks, withSealed: mode === 'share' && !!prev?.keys, toDir: !!dir };
            if (plan.password && !canEncrypt) {
                toast('这个浏览器现在不能加密（需要用 https:// 或 localhost / 127.0.0.1 打开页面），按上次的选择这次要加密，所以没有备份。可以用「完整备份」选不加密，或者用「一键备份」。', 'error');
                return 'failed';
            }
            if (!plan.password) {
                if (opts.withMusic || opts.withBooks) toast(`正在${mode === 'share' ? '准备备份' : '一键备份'}…（带着音乐 / 书，要一会儿）`);
                const r = await run('', { ...opts, withKeys: false });
                if (r?.error) { toast(r.error, 'error'); return 'failed'; }
                result = r.value;
                // 第一次用：把默认的选择记下来（之后就不再说「带 key / 音乐 / 书请用完整备份」）
                if (plan.first) savePrefs(prefsAfterFull({ encrypt: false }, null));
            } else {
                result = await askQuickPassword({ withKeys: plan.withKeys, n, where: mode === 'share' ? 'share' : dir ? 'dir' : 'download', busyText: opts.withMusic || opts.withBooks ? '正在加密、打包…（音乐多时要一会儿）' : '正在加密…（手机上可能要一两秒）',
                    run: (password, { setBusyText } = {}) => run(password, { ...opts, withKeys: plan.withKeys, setBusyText }),
                    runPlain: ({ setBusyText } = {}) => run('', { ...opts, withKeys: false, setBusyText }) });
                if (!result) return 'cancelled';
            }
        }
        // 「发送到…」：文件已经生成好了（result.share）。先对【实际这个文件】问 canShare（.json.gz / .zip 在有的平台不让分享）——不行就直接下载并说明；
        // 行就弹「准备好了」框，在用户那次点击里调 navigator.share（生成是异步的，原来那次点击的激活多半已经过期）。
        // 分享面板里取消 / 框里点取消 = 'cancelled'，不记备份时间；「改为下载」= 下载（带日期的名字），算备份过
        let shareHow = '';
        if (mode === 'share') {
            const file = result.share;
            result.share = null;
            if (!canShareFile(file)) {
                download(result.dlName, file);
                shareHow = 'unsupported';
            } else {
                const a = await askShare(file);
                if (a === 'cancelled') return 'cancelled';
                if (a === 'download') download(result.dlName, file);
                shareHow = a;
            }
            if (shareHow !== 'shared') result.name = result.dlName;
        }
        noteBackupDone({ at: startedAt, sig });

        const np = result.np;
        const size = sizeText(result.bytes);
        // 去处那一句（2026-12-02）：写进了文件夹 / 没写进去改为下载 / 发送了 / 普通下载
        const fileBit = result.dir ? `已存到 ${result.dir}/${result.name}（${size}）${result.kept ? '，上一次的那份改名留着（…-上一份）' : ''}`
            : shareHow === 'shared' ? `已交给「发送到…」：${result.name}（${size}），请确认它存好了`
            : `文件：${result.name}（${size}）`;
        const whereBits = [];
        if (result.dirFailed) whereBits.push(`没能存进备份文件夹（${result.dirFailed}），已改为普通下载`);
        if (shareHow === 'unsupported') whereBits.push('这个浏览器不让「发送到…」这种文件，已改为普通下载');
        if (quickLike) {
            const head = mode === 'share' ? '备份完成。' : '一键备份完成。';
            const bits = [`${head}${fileBit}${result.encrypted ? '，已用你的密码加密' : ''}`, ...whereBits];
            if (hasKeys && !result.keysIn || sealed && !result.sealedIn) bits.push('没有带 API key');
            else if (result.sealedIn) bits.push('带着加密的 key');
            if (result.zip) bits.push(`${[result.tracks ? `${result.tracks} 首歌` : '', result.videos ? '视频' : '', result.books ? `${result.books} 本书` : ''].filter(Boolean).join('、') || '音乐和书'}在 .zip 里，不加密`);
            else if (media.tracks || media.books) bits.push('没有带音乐和书');
            if (np.stickersOmitted || np.photosOmitted) bits.push('没有带表情包和聊天图片');
            if (plan?.first) bits.push('这是按默认（不带 key、不带音乐和书、不加密）备份的；带 key / 音乐 / 书请用「完整备份」，之后「发送到…」会按那次的选择来');
            if (built.orphanChats) bits.push(`${built.orphanChats} 个存档找不到所属的角色卡（界面上也看不到），没有备份`);
            if (epError) bits.push(epError);
            if (persist.readOnly) bits.push('这个标签页是只读的：备份的是存储里已经保存的内容');
            toast(bits.join('；'), 'ok');
            return 'done';
        }
        const phoneBit = np.sessions || np.presets || np.stickers || np.wallpapers || np.profile
            ? `、手机里的 ${np.sessions} 个会话${np.presets ? `、${np.presets} 个聊天预设` : ''}${np.stickers ? `、${np.stickers} 个表情` : ''}${np.wallpapers ? '、壁纸' : ''}${np.profile ? '、个人资料' : ''}` : '';
        const keysShown = hasKeys && result.keysIn || result.sealedIn;
        const bits = [`已备份 ${n.cards} 张卡、${n.chats} 个存档、${n.presets} 个预设${n.global ? '、全局设置' : ''}${phoneBit}${n.endpoints ? `、${n.endpoints} 个接口${keysShown ? `（${n.keys} 个带${result.sealedIn ? '加密的 key' : ' API key'}）` : hasKeys || sealed ? '（这次没带 API key）' : kind === 'server' ? '（不含 API key）' : ''}` : ''}`
            + (n.imgSearch ? `、${n.imgSearch} 个图片搜索接口${n.searchKeys ? (keysShown ? `（${n.searchKeys} 个带 key）` : '') : ''}` : '')
            + (result.encrypted ? '，文件已用你的密码加密' : '，文件没有加密')];
        if (result.zip) {
            bits.push(`下载的是一个 .zip：${[result.tracks ? `${result.tracks} 首歌` : '', result.videos ? '视频' : '', result.books ? `${result.books} 本书` : ''].filter(Boolean).join('、') || '音乐和书'}放在里面，不加密`
                + (result.missing ? `（有 ${result.missing} 首歌 / 本书读不出来，没有带）` : ''));
        } else if (media.tracks || media.books) {
            bits.push('没有带音乐和书');
        }
        if (np.stickersOmitted) bits.push('没有带表情包');
        if (np.photosOmitted) bits.push('没有带聊天图片');
        if (built.legacyKeys.length) bits.push('旧版本的备份数据没有包含在内');
        if (built.orphanChats) bits.push(`${built.orphanChats} 个存档找不到所属的角色卡（界面上也看不到），没有备份`);
        if (epError) bits.push(epError);
        if (persist.readOnly) bits.push('这个标签页是只读的：备份的是存储里已经保存的内容，这个页面上没保存的改动不在里面');
        bits.push(...whereBits, fileBit);
        toast(bits.join('；'), 'ok');
        return 'done';
    } catch (e) {
        console.error('备份失败', e?.message ?? e);
        toast(`备份失败：${e instanceof BackupCryptoError || e instanceof GzipError ? e.message : (e?.message ?? e)}`, 'error');
        return 'failed';
    } finally {
        full = null; secrets = [];
        exporting = false;
    }
}

/**
 * 备份太大、以后恢复不了时，告诉用户怎么办。只写真的走得通的路（对着恢复那边的代码核过）：
 *   · 不加密的 zip（带音乐 / 书才会是 zip）：里面那份恢复时最多读 1024 MB（media-backup.js MAX_ZIP_INNER_BYTES）。
 *     加密的就算放进 zip，里面仍要解压一遍，还是 200 MB 那个上限，所以要说「不设密码」；没有音乐和书的人出不了 zip，不提；
 *   · 自动散装备份（镜像）：拆成一个个文件，恢复时不经过这个解压上限；浏览器不能选文件夹的不提；
 *   · 不带表情包和聊天图片 / 换掉大图。
 * @param {{media: {tracks: number, books: number}, stickers: boolean, hasKeys: boolean, plainZip: boolean}} o   这一次备份的情况；plainZip = 已经是不加密的 zip
 */
function tooBigAdvice({ media, stickers, hasKeys, plainZip }) {
    const ways = [];
    const boxes = [media.music ? `「${musicLabel(media)}」` : '', media.books ? '「带上书」' : ''].filter(Boolean).join('或');
    if (!plainZip && boxes) ways.push(`用「完整备份」勾上${boxes}、${hasKeys ? '不带 API key、' : ''}不设密码（存成 .zip，上限是 ${MAX_ZIP_INNER_BYTES / 1024 / 1024} MB）`);
    if (dirAvailable()) ways.push('用「自动散装备份所有」选一个文件夹（拆成一个个文件存，不受这个上限限制）');
    if (stickers) ways.push('在「完整备份」里不带表情包和聊天图片');
    ways.push('换掉大的聊天背景和壁纸（动图最占地方）再备份');
    return `可以${ways.join('；或者')}`;
}
/** 「带上音乐」那个勾的字（Alter 信里的视频和它是同一个勾） */
const musicLabel = media => (media.videoBytes ? (media.tracks ? '带上音乐和视频' : '带上视频') : '带上音乐');

/**
 * 一键备份的密码框（上次带了 key / 设了密码时）：只有两个密码框，规则和完整对话框一样（两遍一致；带 key 时至少 8 位）。
 * 次要按钮：带 key 时「这次不带 key，直接备份」，否则「这次不加密，直接备份」——都是去掉 key、不加密、直接下载。
 * 返回 run 的 value，取消返回 null。密码只在输入框里，关框时清空（workDialog）。
 */
function askQuickPassword({ withKeys, n, busyText, run, runPlain, where = 'download' }) {
    const { inputs: [pw1, pw2], toggle } = passwordInputs([
        { fk: 'bkq-pw1', label: '密码', autocomplete: 'new-password' },
        { fk: 'bkq-pw2', label: '再输一遍密码', autocomplete: 'new-password' },
    ]);
    const what = withKeys ? `上次的备份带着 API key（${[n.keys ? `${n.keys} 个接口` : '', n.searchKeys ? `${n.searchKeys} 个图片搜索接口` : ''].filter(Boolean).join('、')}），所以要设密码加密，密码至少 ${MIN_PW_WITH_KEYS} 位。`
        : '上次的备份设了密码，这次也加密。';
    return workDialog({
        label: where === 'share' ? '发送到…' : '一键备份', fk: 'bkq-dialog', okFk: 'bkq-confirm', cancelFk: 'bkq-cancel',
        okText: where === 'share' ? '加密' : where === 'dir' ? '加密并存到文件夹' : '加密并下载',
        body: [
            h('p', { class: 'imp-lead', 'data-fk': 'bkq-lead' }, `${what}其它选项和上次一样（要改请用「完整备份」）。`),
            h('div', { class: 'bkx-pwrow' }, h('label', null, h('span', null, '密码'), pw1), h('label', null, h('span', null, '再输一遍'), pw2), toggle),
            h('p', { class: 'bkx-warn' }, '忘了密码，这个备份就打不开，没有任何找回办法。密码不会保存在任何地方。'),
        ],
        busyText, focusEl: pw1,
        alt: { text: withKeys ? '这次不带 key，直接备份' : '这次不加密，直接备份', fk: 'bkq-plain', run: runPlain },
        validate: () => {
            const a = pw1.value, b = pw2.value;
            if (!a) return '请输入密码';
            if (a !== b) return '两次输入的密码不一样';
            if (withKeys && pwLen(a) < MIN_PW_WITH_KEYS) return `密码太短：含 API key 的备份，密码至少 ${MIN_PW_WITH_KEYS} 位`;
            return null;
        },
        run: ({ setBusyText } = {}) => run(pw1.value, { setBusyText }),
    });
}

/**
 * 导出对话框。返回 run 的 value（成功下载），取消返回 null。
 * @param {{n: ReturnType<typeof countBackup>, hasKeys: boolean, server: boolean, epError: string, canEncrypt: boolean, readOnly: boolean,
 *          stickers: {count: number, stickers?: number, photos?: number, bytes: number},   count = 表情 + 聊天图片（2026-11-29，同一个勾）
 *          run: (password: string, opts: {withStickers: boolean, withMusic: boolean, withBooks: boolean, withKeys: boolean}) => Promise<{error?: string, value?: any}>}} o
 * 「带上 API key」的勾（2026-12-02）：有 key 时才出现，默认勾着（和以前一样：带 key、必须设密码）；取消 = 这次不带 key，密码可以留空。
 * sealed（2026-12-31，保险箱模式）：同一个勾，带的是加密后的 key，所以勾着也不要求设密码；想给整个文件再加一层密码仍然可以。
 */
function askExport({ n, hasKeys, sealed = false, server, epError, canEncrypt, readOnly, stickers, media = { tracks: 0, trackBytes: 0, books: 0, bookBytes: 0 }, dirName = '', run }) {
    const { inputs: [pw1, pw2], toggle } = passwordInputs([
        { fk: 'bkx-pw1', label: '密码', autocomplete: 'new-password' },
        { fk: 'bkx-pw2', label: '再输一遍密码', autocomplete: 'new-password' },
    ]);
    const p = n.phone;
    const phoneSum = p.sessions || p.presets || p.stickers || p.wallpapers || p.profile
        ? `、手机里的 ${p.sessions} 个会话${p.presets ? `、${p.presets} 个聊天预设` : ''}${p.wallpapers ? '、壁纸' : ''}${p.profile ? '、个人资料' : ''}` : '';
    const sum = `将备份：${n.cards} 张卡、${n.chats} 个存档、${n.presets} 个预设、${n.global ? '全局设置' : '（还没有保存过全局设置）'}、${n.endpoints} 个接口${n.endpoints ? `（其中 ${n.keys} 个带 API key）` : ''}`
        + `${n.imgSearch ? `、${n.imgSearch} 个图片搜索接口（其中 ${n.searchKeys} 个带 key）` : ''}${phoneSum}`;
    // 表情包的勾（默认勾着、可以取消；用户定的）。表情库是空的就不显示
    const mb = Math.max(0.1, Math.round(stickers.bytes / 1024 / 1024 * 10) / 10);
    const stickerBox = h('input', { type: 'checkbox', 'data-fk': 'bkx-stickers', checked: true });
    stickerBox.checked = true;
    // 带不带 key 的勾（有 key 才显示，默认勾着）
    const keyBox = h('input', { type: 'checkbox', 'data-fk': 'bkx-keys', checked: true });
    keyBox.checked = true;
    const keysOn = () => hasKeys && keyBox.checked;   // 带着明文 key（所以必须设密码）
    const sealedOn = () => sealed && keyBox.checked;
    // 音乐和书的两个勾（2026-11-30，默认勾着、可以取消；没有就不显示）。勾了任何一个，导出的就是 zip，下面那句说明跟着显示
    const toMb = b => Math.max(0.1, Math.round(b / 1024 / 1024 * 10) / 10);
    const musicBox = h('input', { type: 'checkbox', 'data-fk': 'bkx-music', checked: true });
    const booksBox = h('input', { type: 'checkbox', 'data-fk': 'bkx-books', checked: true });
    musicBox.checked = true; booksBox.checked = true;
    const zipNote = h('p', { class: 'dim imp-note', 'data-fk': 'bkx-zip-note' },
        '带上音乐或书时，下载的是一个 .zip：里面是一份和平常一样的备份文件（设了密码照旧加密），音乐和书放在旁边的文件夹里，不加密（音频原样放，任何拿到 zip 的人都能听、能看）。');
    const syncZipNote = () => { zipNote.hidden = !((media.music && musicBox.checked) || (media.books && booksBox.checked)); };
    musicBox.addEventListener('change', syncZipNote);
    booksBox.addEventListener('change', syncZipNote);
    syncZipNote();
    const body = [
        h('p', { class: 'imp-sum', 'data-fk': 'bkx-sum' }, sum),
        hasKeys || sealed ? h('label', { class: 'bkx-show', 'data-fk': 'bkx-keys-row' }, keyBox, h('span', null, sealed ? '带上 API key（已经用锁屏密码加密）' : '带上 API key（必须设密码加密）')) : null,
        stickers.count ? h('label', { class: 'bkx-show', 'data-fk': 'bkx-stickers-row' }, stickerBox, h('span', null, !stickers.photos
            ? `带上表情包（${stickers.count} 个，约 ${mb} MB）`
            : `带上表情包和聊天图片（${stickers.stickers ? `${stickers.stickers} 个表情、` : ''}${stickers.photos} 张图片，约 ${mb} MB）`)) : null,
        media.music ? h('label', { class: 'bkx-show', 'data-fk': 'bkx-music-row' }, musicBox, h('span', null, `${musicLabel(media)}（${media.tracks ? `${media.tracks} 首，` : ''}约 ${toMb(media.trackBytes + media.videoBytes)} MB）`)) : null,
        media.books ? h('label', { class: 'bkx-show', 'data-fk': 'bkx-books-row' }, booksBox, h('span', null, `带上书（${media.books} 本，约 ${toMb(media.bookBytes)} MB）`)) : null,
        media.music || media.books ? zipNote : null,
        h('p', { class: 'dim imp-note' }, '用来换设备（电脑 ↔ 手机、换浏览器、从本地版搬到网页版）。文件只保存在你自己的设备上，Juttu 不会上传到任何地方。'),
    ];
    // 连着备份文件夹（2026-12-02，ui/backup-dest.js）：一个勾，默认勾着 = 存进文件夹（固定文件名、覆盖写）；取消 = 这次照常下载
    const dirBox = h('input', { type: 'checkbox', 'data-fk': 'bkx-to-dir', checked: true });
    dirBox.checked = true;
    if (dirName) body.splice(1, 0, h('label', { class: 'bkx-show', 'data-fk': 'bkx-to-dir-row' }, dirBox, h('span', null, `存到备份文件夹「${dirName}」（覆盖上次的，上次的改名留着）`)));
    if (readOnly) body.push(h('p', { class: 'dim imp-note' }, '这个标签页是只读的：备份的是存储里已经保存的内容。'));
    if (epError) body.push(h('p', { class: 'bkx-warn' }, epError));
    // 有 key 时的两句：勾着「带上 API key」= 必须设密码的警告；取消勾 = 说明这次不带
    const keysWarn = hasKeys ? h('p', { class: 'bkx-warn', 'data-fk': 'bkx-keys-warn' },
        `这个备份里有 ${[n.keys ? `${n.keys} 个接口的 API key` : '', n.searchKeys ? `${n.searchKeys} 个图片搜索接口的 key` : ''].filter(Boolean).join('、')}，所以必须设密码：整个文件（卡、聊天、预设、设置、接口和 key）都会用这个密码加密。密码至少 ${MIN_PW_WITH_KEYS} 位。`) : null;
    const keysOffNote = hasKeys || sealed ? h('p', { class: 'dim imp-note', 'data-fk': 'bkx-keys-off-note' }, '这次不带 API key：备份里的接口只有名字、地址和模型名单，换设备后要重新填 key。') : null;
    const sealedNote = sealed ? h('p', { class: 'dim imp-note', 'data-fk': 'bkx-sealed-note' }, '换设备恢复后，在锁屏上输入现在用的锁屏密码，接口就能用。忘了这个密码，key 要重新填。') : null;
    if (sealed) {
        body.push(sealedNote, keysOffNote);
    } else if (hasKeys) {
        body.push(keysWarn, keysOffNote);
    } else if (server) {
        body.push(h('p', { class: 'bkx-note', 'data-fk': 'bkx-server-note' },
            '这个版本（本地服务版）的 API key 保存在本机程序里，不会进备份；换设备后需要到手机 Settings 的「接口」页重新填。备份里的接口只有名字、地址和模型名单。'));
    } else if (n.endpoints) {
        body.push(h('p', { class: 'dim imp-note' }, '这些接口都没有填 API key，备份里只有名字、地址和模型名单。'));
    }
    const blankNote = h('p', { class: 'dim imp-note', 'data-fk': 'bkx-blank-note' }, '密码可以留空：留空就是不加密的普通备份文件（压缩过，但任何拿到它的人都能解开、直接看到里面的聊天记录）。');
    const forget = h('p', { class: 'bkx-warn', 'data-fk': 'bkx-forget' });
    const syncKeys = () => {
        if (keysWarn) keysWarn.hidden = !keysOn();
        if (keysOffNote) keysOffNote.hidden = keysOn() || sealedOn();
        if (sealedNote) sealedNote.hidden = !sealedOn();
        blankNote.hidden = keysOn();
        forget.textContent = '忘了密码，这个备份就打不开，没有任何找回办法。密码不会保存在任何地方（这个页面、浏览器、文件里都没有）。'
            + (keysOn() ? '含 API key 的文件即使加密了，也不要发给别人。' : '');
    };
    keyBox.addEventListener('change', syncKeys);
    syncKeys();
    if (canEncrypt) {
        body.push(
            h('div', { class: 'bkx-pwrow' }, h('label', null, h('span', null, '密码'), pw1), h('label', null, h('span', null, '再输一遍'), pw2), toggle),
            blankNote, forget);
    } else {
        // 不含 key 才会走到这里（含 key 又不能加密时 exportAll 已经拒绝了）
        body.push(h('p', { class: 'bkx-note' }, '这个浏览器现在不能加密（页面不是用 https:// 或 localhost / 127.0.0.1 打开的），只能导出不加密的普通备份文件。'));
    }
    return workDialog({
        label: '完整备份', fk: 'bkx-export-dialog', body, okText: dirName ? '备份' : '备份并下载', okFk: 'bkx-confirm', cancelFk: 'bkx-cancel',
        busyText: media.music || media.books ? '正在加密、打包…（音乐多时要一会儿）' : '正在加密…（手机上可能要一两秒）',
        focusEl: canEncrypt ? pw1 : null,
        validate: () => {
            if (!canEncrypt) return null;
            const a = pw1.value, b = pw2.value;
            if (keysOn() && !a) return '这个备份里有 API key，必须设密码';
            if (a !== b) return '两次输入的密码不一样';
            if (keysOn() && pwLen(a) < MIN_PW_WITH_KEYS) return `密码太短：含 API key 的备份，密码至少 ${MIN_PW_WITH_KEYS} 位`;
            return null;
        },
        run: ({ setBusyText } = {}) => run(canEncrypt ? pw1.value : '', { withStickers: !stickers.count || stickerBox.checked,
            withMusic: !!media.music && musicBox.checked, withBooks: !!media.books && booksBox.checked, withKeys: keysOn() || sealedOn(), toDir: !!dirName && dirBox.checked, setBusyText }),
    });
}

// ───────────────────────────── 恢复 ─────────────────────────────

/** 现在能不能恢复：和存档操作、预设操作的拒绝条件一致 */
function importBlocked() {
    if (persist.stopped) return STOPPED_TEXT;
    if (persist.readOnly) return readOnlyText();
    if (ui.busy) return '正在生成回复，等它结束（或点「停止」）再恢复';
    // 手机里正在回复：它结束时要写回会话，不能和恢复的写入事务交错（RP 和手机的生成是分开的两个标记）
    if (isPhoneBusy()) return '手机里正在回复，等它结束再恢复';
    // 角色正在给书写评论（2026-12-29，不占手机的那个标记，所以单独问）：同上，写到一半不能和恢复交错
    if (commentRun()) return 'Reading 里正在写书评，等它结束（或先停下）再恢复';
    if (ui.switching) return '正在切换存档，稍等一下';
    return presetBlocked();   // 预设存储正在升级 / 读取、上一个预设操作没做完……
}

/** 「空浏览器」判定里和接口有关的两项：是不是网页版、网页版里有几个用户自己加的接口。第一次判定和拿锁后的再核对都用它 */
async function endpointFacts() {
    const direct = await backendKind() === 'direct';
    let userEndpoints = 0;
    if (direct) userEndpoints = (await listEndpoints()).filter(e => e.type === 'openai').length;
    // 图片搜索接口（2026-11-29）：两种版本都存在这个浏览器里，有就算「已有数据」
    let imgSearch = 0;
    try { imgSearch = await imgSearchCount(); } catch { imgSearch = 0; }
    return { direct, userEndpoints, imgSearch };
}

/** 这个浏览器是不是「空的」（换新设备）。只读不写 */
async function isFreshBrowser() {
    const keys = await store.keys('');
    return isEmptyForRestore({
        cardKeys: keys.filter(k => k.startsWith('card:')).length, presetKeys: keys.filter(k => k.startsWith('preset:')).length,
        liveCard: !!persist.cardId, global: await store.get('global'), ...await endpointFacts(),
        phone: hasPhoneData(keys, await store.get(PHONE_KEY)), media: hasMediaData(keys),
    });
}

/** 本机手机的设置（记录 + 壁纸和头像的图），恢复前判断「备份里的壁纸 / 个人资料和这里的不一样吗」用。只读不写 */
async function localPhoneSettings() {
    const rec = await store.get(PHONE_KEY);
    const entries = { [PHONE_KEY]: rec };
    // usedImageIds 也含表情的图：多读几张小图不要紧，换来的是「设置用到哪些图」只有 phone-data.js 一处说了算
    for (const id of usedImageIds(rec)) entries[imageKey(id)] = await store.get(imageKey(id));
    const { record, images } = phoneEntriesFrom(entries);
    return { record, images };
}

/** 三样设置在弹框里的叫法（顺序和 backup.js SETTING_KEYS 一致） */
// phoneWallpaper：手机的三张壁纸（不在 global 里，在 'phone' 记录里；也是「设置」，并进同一句问话，用户 2026-11-28 定的）
// phoneProfile：手机里的个人资料（网名、签名、头像；同样并进这句问话，用户 2026-11-29 定的）
// phoneChat：手机「规则」一节的九个开关 + 全局默认的聊天预设（2026-12-05，同样并进这句问话）
const SETTING_TEXT = { memory: '外置记忆设置', contextLimit: '上下文上限', wi: '世界书扫描设置', phoneWallpaper: '手机壁纸', phoneProfile: '手机个人资料', phoneChat: '手机聊天规则和默认聊天预设' };

/**
 * 弹框：恢复到已有数据的浏览器、备份里有可应用的设置时，只问一句「是否应用备份中的……」。
 * 返回 'yes' | 'no' | null（取消 / Esc / 点外面 = 什么都不导入）。
 * 内容（卡、存档、预设、人设、世界书、正则、便签、接口）两种回答下都是只加不删；当前在用的预设、模型、人设两种回答下都不变。
 * @param {Object} backup
 * @param {string[]} keys  settingsInBackup 的结果（备份里实际有的那几样，只问这几样）
 * @param {boolean} [sealed]  备份里有加密的 key（收不收要到写入时才定，这里只说有）
 */
function askSettings(backup, keys, sealed = false) {
    const n = countBackup(backup);
    const p = n.phone;
    const phoneSum = p.sessions || p.presets || p.stickers ? `、手机里的 ${p.sessions} 个会话${p.presets ? `、${p.presets} 个聊天预设` : ''}${p.stickers ? `、${p.stickers} 个表情` : ''}` : '';
    const sum = `这次将导入：${n.cards} 张卡、${n.chats} 个存档、${n.presets} 个预设${n.endpoints ? `、${n.endpoints} 个接口${n.keys ? `（其中 ${n.keys} 个带 API key）` : sealed ? '（key 是加密的）' : '（没有 key，需要之后到手机 Settings 的「接口」页填）'}` : ''}${phoneSum}，以及备份里的人设、世界书、正则、便签、全局变量。`;
    const what = keys.map(k => SETTING_TEXT[k]).join('、');
    return askDialog({
        label: '是否应用备份中的设置', fk: 'imp-settings-dialog',
        lead: '这个浏览器里已经有数据了。角色卡、存档、预设、人设、世界书、正则、便签、接口，以及手机里的会话、聊天预设、表情，都是只加不删：备份里有而这里没有的加进来，这里原有的不删不改。'
            + '你当前用的预设、模型、人设不会变。',
        body: [
            h('p', { class: 'imp-sum', 'data-fk': 'imp-sum' }, sum),
            h('p', { class: 'imp-question', 'data-fk': 'imp-settings-question' }, `是否应用备份中的${what}？`),
        ],
        // 默认按钮（主按钮样式、初始焦点）是「否」：手滑按了回车，保留的是本机的设置，不会被备份里的悄悄换掉。
        // 「是」是普通按钮样式，文字写清楚两个按钮各是什么意思
        buttons: [
            { text: '取消', value: null, fk: 'imp-cancel' },
            { text: '否（保留这里的设置）', value: 'no', fk: 'imp-settings-no', primary: true },
            { text: '是（用备份里的）', value: 'yes', fk: 'imp-settings-yes' },
        ],
    });
}

// ───────────────────────────── 「正在恢复…」遮罩 ─────────────────────────────
//
// 为什么要它（独立复核查出的问题）：恢复期间保存是暂停的（persist.paused），结束时 reloadGlobalFromStore 用存储里的值覆盖内存。
// 这期间用户在页面上改的东西（人设描述、世界书 / 正则的开关、记忆设置……）都会被悄悄丢掉，人设描述框还会「屏幕上是新字、内存里是旧值」。
// 所以恢复（以及酒馆 zip 导入的写入阶段）进行中，整个页面盖一层不可操作的遮罩：
//   - 页面上其它所有元素设成 inert（点不到、Tab 走不进去、读屏也跳过），焦点挪到遮罩上；
//   - 再在捕获阶段吞掉所有键盘事件：inert 挡不住挂在 document 上的快捷键（焦点在 body 上时它们照样收得到）；
//   - 先盖遮罩、再拿锁落盘：焦点离开输入框时触发的 change（有的输入框是 change 时才写 state）发生在落盘之前，会被一起保存。
// 结束（成功或失败）一定撤掉：withRestoreOverlay 用 finally。

let overlays = 0;   // 现在盖着几层「正在恢复…」遮罩（restoreActive 用）

/**
 * 现在是不是正在恢复 / 写入（遮罩盖着、恢复流程在跑、或者保存暂停着）。
 * 遮罩用 inert 挡住了点击和键盘，却挡不住【拖文件进页面】（drop 监听挂在 window 上）和别处触发的文件选择框：
 * 那时导入的世界书 / 正则会直接改 state、提示「已导入」，随后被恢复结束时的 reloadGlobalFromStore 盖掉——东西悄悄丢了。
 * 所以 app.js 的拖放和 importer.js 的 importFiles 都先问它，是就拒绝（复核查出的问题）。
 */
export const restoreActive = () => overlays > 0 || importing || persist.paused;

/** 盖上遮罩，返回撤掉它的函数（可以重复调用） */
function showRestoreOverlay(text) {
    overlays++;
    const line = h('p', { class: 'bkx-busy', 'aria-live': 'polite', 'data-fk': 'restore-overlay-text' }, text);
    const panel = h('div', { class: 'bk-panel imp-panel', role: 'alertdialog', 'aria-modal': 'true', 'aria-busy': 'true', 'aria-label': text, tabindex: '-1' },
        h('div', { class: 'bk-body imp-body' }, line));
    const overlay = h('div', { class: 'bk-overlay imp-overlay restore-overlay', 'data-fk': 'restore-overlay' }, panel);
    // 已经是 inert 的元素（比如别的弹框正开着时它们设的）不动，撤掉时也不动它们
    const made = [...document.body.children].filter(el => !el.inert);
    for (const el of made) el.inert = true;
    const swallow = e => { e.preventDefault(); e.stopImmediatePropagation(); };
    for (const t of ['keydown', 'keypress', 'keyup']) window.addEventListener(t, swallow, true);
    document.body.append(overlay);
    panel.focus();
    let done = false;
    const hide = () => {
        if (done) return;
        done = true;
        overlays--;
        for (const t of ['keydown', 'keypress', 'keyup']) window.removeEventListener(t, swallow, true);
        overlay.remove();
        for (const el of made) el.inert = false;
    };
    hide.setText = t => { line.textContent = t; };   // 进度（「正在并入音乐：第 i / N 首」）
    return hide;
}

/** 在遮罩下面跑 fn（fn 收到一个改遮罩上文字的函数，报进度用）；不管成功、失败还是抛错，遮罩都会被撤掉 */
export async function withRestoreOverlay(text, fn) {
    const hide = showRestoreOverlay(text);
    try { return await fn(hide.setText); } finally { hide(); }
}

/**
 * 密码框（加密的备份）。解密在对话框里做（显示「正在解密…」）；密码不对留在框里重试。
 * 返回解出来的明文 JSON 文本；取消返回 null。
 */
function askPassword(file, fileName, { label = '这个备份是加密的', lead = `「${fileName}」是加密的备份，请输入导出时设的密码。`, okText = '解密并恢复', cancelText = '取消' } = {}) {
    const { inputs: [pw], toggle } = passwordInputs([{ fk: 'bkx-pass', label: '密码', autocomplete: 'off' }]);
    return workDialog({
        label, fk: 'bkx-pass-dialog', okText, okFk: 'bkx-pass-ok', cancelFk: 'bkx-pass-cancel', cancelText,
        body: [
            h('p', { class: 'imp-lead' }, lead),
            file.hasKeys ? h('p', { class: 'dim imp-note' }, '文件头上标着：这个备份里带着 API key。') : null,
            h('div', { class: 'bkx-pwrow' }, h('label', null, h('span', null, '密码'), pw), toggle),
        ],
        busyText: '正在解密…（手机上可能要一两秒）',
        focusEl: pw,
        validate: () => (pw.value ? null : '请输入密码'),
        run: async () => {
            try { return { value: await decryptBackup(file, pw.value) }; } catch (e) {
                if (e instanceof BackupCryptoError && e.code === 'wrong-password') { pw.select?.(); return { error: `${e.message}。可以再试一次。` }; }
                throw e;
            }
        },
    });
}

/**
 * 选中了一个备份文件。
 * o（2026-12-08，镜像文件夹，ui/mirror.js restoreFromMirror）：media = 现成的 {zip, marker}（虚拟 zip：音乐和书来自镜像的散文件），
 * 普通那份成功之后照 zip 形态的路子并进来；notes = 追加进结果摘要的几句话。普通用法不传，行为不变。
 * keysFile（2026-12-11，镜像里的「接口和key（加密）.json」，ui/mirror.js）：一个加密备份容器（里面只有接口 / 图片搜索接口 / selection）。
 *   主体恢复成功之后问一次密码（可以「跳过」）；密码对了，用它解出来的接口（带 key）、图片搜索接口（带 key）、selection 代替主体备份里不带 key 的那份，
 *   接着走下面现成的 importEndpoints / importImgSearchFromBackup / applyBackupSelection（同地址补 key、不覆盖本机已有 key 等规则一条不变）。
 *   跳过 / 没有 keysFile → 和以前一样；keyNotes（「key 要重新填」之类）只在没解开时进摘要。
 * vaultFile（2026-12-31，镜像里同一个文件名的另一种内容，保险箱模式的设备写的）：一份只有 vault / vaultList / selection 的备份对象，不用问密码；
 *   等于把这三个字段补进主体备份，接着照「备份里带着加密的 key」走（doImport 的写入事务里判收不收）。
 * preDraft（2026-12-30，只有镜像里有）：Prepreset 暂存的草稿（存储值）。主体恢复成功后，本机没有暂存才放进去，有就不动。
 * @param {File} file
 * @param {{media?: {zip: Object, marker: Object}|null, notes?: string[], keyNotes?: string[], keysFile?: Object|null, vaultFile?: Object|null, preDraft?: Object|null}} [o]
 */
export async function importBackupFile(file, { media: givenMedia = null, notes: extraNotes = [], keyNotes = [], keysFile = null, vaultFile = null, preDraft = null } = {}) {
    if (importing) return;
    const why = importBlocked();
    if (why) return void toast(why, 'error');
    importing = true;
    // parsed.backup 里可能有从加密容器解出来的 key：只活在这个函数里
    let parsed = null;
    // 带音乐 / 书的 zip（2026-11-30）：按文件头认（不看扩展名）。里面那份普通备份照下面的老路走（问密码、问设置、一个事务写入），
    // 它成功之后再把音乐和书一首一首 / 一本一本并进来（顺序的理由见 ui/media-backup.js 文件头）
    let media = givenMedia;
    let vaultDone = '';   // 收下了备份里加密的 key：结果摘要，最后的「重新加载」框用
    try {
        let text;
        // 认文件头（不看扩展名）：PK = zip、1F 8B = gzip（2026-12-02 起的明文备份 .json.gz）、否则当 JSON 文字
        let fileHead = new Uint8Array(0);
        try { fileHead = new Uint8Array(await file.slice(0, 4).arrayBuffer()); } catch { /* 读不了：下面 file.text() 会报同样的错 */ }
        if (isGzipHead(fileHead)) {
            // 流式解压，边解边数（上限 backup-gzip.js MAX_UNPACKED_BYTES）；坏了 / 截断了 / 太大都说清楚，什么都不写
            try { text = await gunzipText(file); } catch (e) {
                return void toast(`没有恢复「${file.name}」：${e instanceof GzipError ? e.message : `解压失败（${e?.message ?? e}）`}。什么都没有写入。`, 'error');
            }
        } else if (await fileIsZip(file)) {
            const z = await openMediaZip(file);
            if (!z.ok) return void toast(`没有恢复「${file.name}」：${z.error}。什么都没有写入。`, 'error');
            media = z;
            text = z.innerText;
            z.innerText = null;
        } else {
            try { text = await file.text(); } catch (e) { return void toast(`读不了「${file.name}」：${e?.message ?? e}`, 'error'); }
        }
        parsed = parseBackup(text);
        text = null;
        if (parsed.encrypted) {
            let plain;
            try { plain = await askPassword(parsed.file, file.name); } catch (e) {
                return void toast(`没有恢复「${file.name}」：${e instanceof BackupCryptoError ? e.message : (e?.message ?? e)}。什么都没有写入。`, 'error');
            }
            if (plain === null) { parsed = null; return; }   // 取消：什么都不做
            parsed = parseBackup(plain, { fromEncrypted: true });
            plain = null;
        }
        if (!parsed.ok) return void toast(`没有恢复「${file.name}」：${parsed.error}。什么都没有写入。`, 'error');
        const { backup } = parsed;
        // 加密的 key（保险箱模式的设备导出的）：取出来校验，坏的只是不恢复 key。主页面不解它，只在 doImport 的写入事务里原样放进存储
        if (vaultFile && backup.vault === undefined) {
            backup.vault = vaultFile.vault; backup.vaultList = vaultFile.vaultList;
            if (!backup.selection && vaultFile.selection) backup.selection = vaultFile.selection;
        }
        const { vaultIn, vaultNote } = await takeVault(backup);

        // 「空的浏览器」= 换新设备：不问，全部恢复（含全局设置）。先落盘：页面上没保存的改动也算「已有数据」
        if (!await flushNow()) return void toast('当前内容没能保存，已取消恢复', 'error');
        const fresh = await isFreshBrowser();

        // 先把问题问完，再进入「拿锁 → 写入」。弹框期间不持有锁、不暂停保存；点了取消就整个不导入。
        // 空浏览器不问（三样设置直接用备份里的）；已有数据时，备份里一样可应用的设置都没有也不问（没有可应用的）
        let applySettings = false;
        if (!fresh) {
            // 手机的壁纸和个人资料也是设置：备份里有、而且和这里的不一样，才算「一样可以应用的设置」
            const localPhone = await localPhoneSettings();
            const keys = [...settingsInBackup(backup.global), ...(wallpaperChanges(backup.phone, localPhone).length ? ['phoneWallpaper'] : []),
                ...(profileChanged(backup.phone, localPhone) ? ['phoneProfile'] : []), ...(chatSettingsChanged(backup.phone, localPhone) ? ['phoneChat'] : [])];
            if (keys.length) {
                const choice = await askSettings(backup, keys, !!vaultIn);
                if (!choice) return;
                applySettings = choice === 'yes';
            }
        }

        let result = null;
        await withRestoreOverlay('正在恢复…（请稍等，期间页面不能操作）', async () => {
            await runArchiveOp(async () => { result = await doImport(backup, { applySettings, fresh, vaultIn }); });
        });
        invalidateArchiveTab();
        if (!result) {
            if (media) toast('zip 里的音乐和书也没有并入（里面那份普通备份没有恢复成功）', 'error');
            return;
        }
        const { plan, switchTo } = result;
        const sealedOk = result.vault === 'accepted';
        if (sealedOk) {
            // 接口全部以密文那份为准（零合并；并进来解锁后也会被改正掉），备份里那两份公开列表不再另外导入。密文里没有的几个逐个说出来，不能悄悄丢
            const lost = (await import('../vault-backup.js')).missingFromVault(backup, vaultIn.list);
            if (lost.length) plan.summary.notes.push(`这些接口不在加密的那份里，没有恢复，要重新添加：${lost.slice(0, 20).map(x => `「${x.name}」（${x.url}）`).join('、')}${lost.length > 20 ? ` 等 ${lost.length} 个` : ''}`);
            delete backup.endpoints; delete backup.imgSearch;
            const n = vaultIn.list.endpoints.length, m = vaultIn.list.imgsearch.length;
            plan.summary.notes.push(`${[n ? `${n} 个接口` : '', m ? `${m} 个图片搜索接口` : ''].filter(Boolean).join('、') || '接口'}恢复了，key 是加密的：重新加载页面后，在锁屏上输入当时设的锁屏密码`);
        } else if (result.vault) plan.summary.notes.push(VAULT_SKIP_TEXT[result.vault]);
        if (vaultNote) plan.summary.notes.push(vaultNote);
        // 直接用 patchPhone（不走 prepreset-store.js）：这时恢复还没算结束，它的闸会拒绝。失败只影响这一项
        if (preDraft) {
            try {
                if (await patchPhone([PREDRAFT_KEY], ([cur]) => (unpackPreDraft(cur) ? [] : [{ set: PREDRAFT_KEY, value: preDraft }]))) plan.summary.notes.push('Prepreset 里暂存的那套也回来了');
            } catch (e) { console.warn('暂存的 Prepreset 草稿没有恢复', e?.message ?? e); }
        }
        // 镜像里加密的接口和 key（2026-12-11）：主体已经恢复好了，这时才问密码（跳过 = 和以前一样不带 key）。
        // 解出来的明文只在 askPassword 返回值 → parseBackup 的局部变量里；带 key 的接口放进 backup.endpoints 后走下面同一条路，用完照旧 delete
        let keysBack = false;
        // 保险箱模式：主页面不解开带 key 的旧格式文件（解开了明文 key 就在主页面里了），跳过、说一句
        if (keysFile && vaultInfo.mode === 'vault') { plan.summary.notes.push(VAULT_RESTORE_NOTE); keysFile = null; }
        if (keysFile) {
            let kp = null;
            try {
                kp = await askPassword(keysFile, '接口和key（加密）.json', {
                    label: '恢复接口和 key', lead: '自动备份里有加密的接口和 key。输入当初设的密码，接口和 key 会一起恢复；跳过 = 只恢复上面那些，key 之后自己填。',
                    okText: '解密并恢复', cancelText: '跳过' });
            } catch (e) { plan.summary.notes.push(`接口和 key 没有恢复（${e instanceof BackupCryptoError ? e.message : '解密出错'}）`); kp = null; }
            if (kp !== null) {
                const pk = parseBackup(kp, { fromEncrypted: true });
                kp = null;
                if (pk.ok) {
                    // 合并而不是整份替换（mirror.js mergeKeysBackup）：主体里的接口都留着，只把加密文件里的 key 按地址配上去、主体没有的地址追加
                    const m = mergeKeysBackup(backup, pk.backup);
                    if (m.endpoints.length) backup.endpoints = m.endpoints;
                    if (m.imgSearch.length) backup.imgSearch = m.imgSearch;
                    if (m.selection) backup.selection = m.selection;
                    keysBack = true;
                } else plan.summary.notes.push(`接口和 key 没有恢复（${pk.error}）`);
            }
        }
        // 接口：和卡 / 存档的写入互不相干，放在它们成功之后；失败只影响接口这一项。
        // 聊天 / 记忆 / 手机用的模型只在本机那一处还空着、备份里记了 selection 时才指到（新建的或同地址的）接口上（applyBackupSelection）
        const ep = backup.endpoints ? await importEndpoints(backup.endpoints) : null;
        delete backup.endpoints;   // 里面可能有 key：用完就丢
        // 图片搜索接口（2026-11-29）：同接口，放在内容写成之后、失败只影响它这一项；新加的先关着（开关是当前选择，不从备份拿）
        const isr = backup.imgSearch ? await importImgSearchFromBackup(backup.imgSearch) : null;
        delete backup.imgSearch;   // 同上
        const isText = isr ? imgSearchSummaryText(isr) : '';
        // 选择器、顶栏告警用的是接口列表的缓存（model-picker.js）：新建了接口要重读一次，不然要刷新页面才选得到它们，
        // 顶栏还会说「还没添加接口」——而备份里没记 selection 时，恢复后聊天用的接口和模型正是要用户自己去选的
        if (ep || sealedOk) { try { await refreshEndpoints(); } catch (e) { console.warn('重读接口列表失败', e?.message ?? e); } }
        // 正在用的接口 + 模型（2026-12-03，backup-selection.js）：接口合并完之后，只给本机还空着的那几处按地址补上
        const { filled: selFilled, waiting: selWaiting } = backup.selection ? await applyBackupSelection(backup.selection) : { filled: [], waiting: [] };
        delete backup.selection;
        plan.summary.notes.push(...parsed.notes, ...extraNotes, ...(keysBack ? ['接口和 key 从自动备份的加密文件里恢复了'] : keyNotes));
        if (fresh) plan.summary.notes.push(selFilled.includes('chat')
            ? '当前用的预设、人设没有从备份里带过来：预设用的是恢复进来的第一个（没有就是内置默认），人设是列表里第一个；聊天用的接口和模型已按备份选好'
            : '当前用的预设、人设、接口和模型没有从备份里带过来：预设用的是恢复进来的第一个（没有就是内置默认），人设是列表里第一个；'
            + '聊天用的接口和模型请到右侧面板的「预设」页顶部选一下（外置记忆压缩用的在「记忆」页选）');
        else if (selFilled.length) plan.summary.notes.push('本机还没选的接口和模型按备份补上了');
        // 备份里记着正在用的模型，但对应的接口没有 key（不带 key 的备份）：没替用户选，说清楚为什么、下一步做什么（backup-selection.js）
        if (selWaiting.length) plan.summary.notes.push(`备份里记着${selWaiting.map(s => SLOT_TEXT[s]).join('、')}用的接口和模型，但这份备份里那个接口没有 API key（不带 key 的备份），所以没有替你选上：`
            + '先到手机 Settings 的「接口」页给它填上 key，再到右侧面板的「预设」页顶部选模型');
        if (plan.summary.skipped.length || plan.summary.renamed.length) console.warn('从备份恢复：', { 跳过: plan.summary.skipped, 改名: plan.summary.renamed });
        // 音乐和书：普通那份成功之后才并（一首 / 一本一个事务；失败只记原因、接着下一个；存储满了停下）。同样盖着遮罩、保存照常（它们不经过 state）
        let mediaText = '', mediaBad = false;
        if (media) {
            let mr = null;
            await withRestoreOverlay('正在并入音乐和书…（请稍等，期间页面不能操作）', async setText => {
                mr = await importMedia(media.zip, media.marker, { onProgress: setText, cardMap: plan.maps.cards });
                // 书换了新 id：刚恢复进来的会话上「带哪几本书的书评」跟着换算（2026-12-29）。失败只影响这一项，不算恢复失败
                try { await remapSessionBooks(result.sessionIds, mr.bookMap); } catch (e) { console.warn('会话上勾的书没能换算', e?.message ?? e); }
            });
            mediaText = mediaSummaryText(mr);
            mediaBad = !!(mr.stopped || mr.music?.failed.length || mr.books?.failed.length);
            if (mediaBad) console.warn('从备份并入音乐和书：', { 音乐: mr.music, 书: mr.books, 停下: mr.stopped });
        }
        const head = fresh ? '恢复完成（这个浏览器原来是空的，已按备份恢复了全部内容）' : '从备份导入完成';
        toast(`${head}：${summaryText(plan.summary)}${ep ? '；' + ep.text : ''}${isText ? '；' + isText : ''}${mediaText ? '；' + mediaText : ''}`,
            plan.summary.skipped.length || ep?.failed || isr?.failed || mediaBad ? 'error' : 'ok');
        if (sealedOk) vaultDone = `${head}：${summaryText(plan.summary)}`;
        // 原来一张卡都没有（全新的浏览器）：切到备份里原来的当前卡 / 存档，而不是停在空白页
        if (switchTo) await openChat(switchTo.cardId, switchTo.chatId);
    } catch (e) {
        console.error('从备份恢复失败', e?.message ?? e);
        toast(`从备份恢复失败：${e?.message ?? e}`, 'error');
    } finally {
        parsed = null;
        media = null;
        importing = false;
        reconcileScripts();   // 恢复期间脚本是停着的（doImport 开头 stopScripts）：现在按当前卡重新跑
    }
    if (vaultDone) await askVaultReload(vaultDone);
}

/**
 * 从备份对象里取出加密的 key（vault / vaultList，取完就从 backup 上删掉）。只校验形状，不解密。
 * @returns {Promise<{vaultIn: {blob: Object, list: Object}|null, vaultNote: string}>}
 *   vaultIn：可以交给 doImport 的；vaultNote：不恢复 key 的原因（文件里的坏了 / 这里不是网页版），'' = 没什么要说的
 */
async function takeVault(backup) {
    if (backup.vault === undefined) { delete backup.vaultList; return { vaultIn: null, vaultNote: '' }; }
    let r;
    try {
        r = await backendKind() !== 'direct' ? { note: VAULT_SKIP_TEXT.server } : (await import('../vault-backup.js')).vaultFromBackup(backup);
        if (r.why) r = { note: `备份里加密的 key 用不了（${r.why}），没有恢复 key` };
    } catch (e) { r = { note: `备份里加密的 key 读不出来（${String(e?.message ?? e).slice(0, 80)}），没有恢复 key` }; }
    delete backup.vault; delete backup.vaultList;
    return r.note ? { vaultIn: null, vaultNote: r.note } : { vaultIn: r, vaultNote: '' };
}

/** 收下了加密的 key：问要不要现在重新加载（到锁屏上输密码）。点「稍后」也行——这次页面加载发不了请求，下次打开照样先到锁屏 */
async function askVaultReload(summary) {
    const go = await askChoice({ fk: 'imp-vault-reload', title: '重新加载后输入密码',
        body: [h('p', { class: 'imp-lead' }, '备份里的 key 是加密的。重新加载页面后，在锁屏上输入当时设的锁屏密码，接口就能用了。'), h('p', { class: 'dim imp-note' }, summary)],
        buttons: [{ text: '稍后', value: null, fk: 'imp-vault-later' }, { text: '重新加载', value: true, fk: 'imp-vault-reload-ok', primary: true }], focus: 'imp-vault-reload-ok' });
    if (!go) return;
    await flushNow();
    location.reload();
}

/** 现在能不能恢复 / 导入：正在恢复备份也算不能。tavern-ui.js 在弹预览之前、写入之前各问一次 */
export const restoreBlocked = () => (importing ? '正在恢复备份，等它结束再导入' : importBlocked());

/**
 * 别处在内存里转好的备份对象（tavern-ui.js：从酒馆的整体备份 zip 转来的）走同一套恢复流程（doImport）：
 * 不弹任何框、不应用设置（只合并内容）、不当作空浏览器、不处理接口（这种备份对象里没有 endpoints）。
 * 拒绝条件、「正在恢复…」遮罩、存档锁、一个写入事务、读回校验、失败撤销都和「从备份恢复」一样。原来一张卡都没有时，同样切到导入的卡。
 * @returns {Promise<Object|null>} doImport 的结果（{plan, ...}）；被拒绝 / 失败（都已经提示过）返回 null
 */
export async function importBackupObject(backup) {
    const why = restoreBlocked();
    if (why) { toast(why, 'error'); return null; }
    importing = true;
    try {
        let result = null;
        await withRestoreOverlay('正在写入…（请稍等，期间页面不能操作）', async () => {
            await runArchiveOp(async () => { result = await doImport(backup, { applySettings: false, fresh: false }); });
        });
        invalidateArchiveTab();
        if (result?.switchTo) await openChat(result.switchTo.cardId, result.switchTo.chatId);
        return result;
    } finally {
        importing = false;
        reconcileScripts();   // 同 importBackupFile
    }
}

/**
 * 备份里的 selection（正在用的接口 + 模型，规则见 backup-selection.js）→ 给本机还空着的那几处补上引用。
 * 在接口合并（importEndpoints）之后调：新建的接口这时才有 id。主体恢复（doImport）失败时根本走不到这里，所以不会留下半份。
 * 'global' 和 'phone' 两条记录在【一个事务】里现读、现算、一起写（要么都补上要么都不动）；之后重读进内存。
 * 和 doImport 一样拿存档锁、暂停普通保存（免得一次带着旧 global 的保存排在后面把它盖掉）。
 * 失败只记一句（报错文字来自存储层，不含 key；这一块本来也没有 key），不影响已经恢复好的东西。
 * 只指到有 key 的接口上（backup-selection.js planSelectionFill）：接口没恢复进来 / 没有 key 时这一处保持「还没选」，不会只有模型名。
 * @returns {Promise<{filled: string[], waiting: string[]}>} filled：补上了哪几处（'chat' / 'memory' / 'phone'）；
 *          waiting：地址对上了、但同地址的接口都没有 key 所以没补的那几处
 */
async function applyBackupSelection(sel) {
    if (persist.readOnly || persist.stopped) return { filled: [], waiting: [] };
    let filled = [], waiting = [];
    await runArchiveOp(async () => {
        let endpoints;
        try { endpoints = await listEndpoints(); } catch (e) { console.warn('读不到接口列表，没有按备份补上正在用的接口和模型', e?.message ?? e); return; }
        persist.paused = true;
        try {
            await flushNow();   // 暂停期间只是等已经在路上的那次写完
            let fill = null;
            await store.transact(['global', PHONE_KEY], ([g, rec]) => {
                fill = planSelectionFill(sel, { global: g, phone: rec }, endpoints);   // transact 可能重跑：每次从头算
                return [...(fill.global ? [{ set: 'global', value: fill.global }] : []), ...(fill.phone ? [{ set: PHONE_KEY, value: fill.phone }] : [])];
            });
            if (fill?.global) await reloadGlobalFromStore();
            if (fill?.phone) await reloadPhoneFromStore();
            filled = fill?.filled ?? [];
            waiting = fill?.waiting ?? [];
        } catch (e) {
            console.warn('按备份补上正在用的接口和模型失败（别的都已恢复）', e?.message ?? e);
        } finally {
            persist.paused = false;
        }
    });
    if (filled.length) {
        try { await refreshHealth(); } catch { /* 只是顶栏的灯 */ }
        renderAll();
    }
    return { filled, waiting };
}

/** 恢复摘要里怎么称呼 selection 的三处 */
const SLOT_TEXT = { chat: '聊天', memory: '记忆压缩', phone: '手机 Chat' };

/**
 * 把备份里的接口恢复到本机。只走 llm.js 的 createEndpoint / updateEndpoint（两种后端同一个签名，都是「页面把 key 交出去」的正常路径）。
 * 规则见 planEndpointImport：同地址的先给本机没 key 的补 key（一条 key 补一个），剩下的超出本机已有条数的新建（带 key）。
 * 每个接口各自 try/catch：一个失败不影响下一个。日志里只记接口名字和接口层的报错文字（接口层的报错已抹 key），不记 key。
 * 返回 {text, failed}
 */
async function importEndpoints(items) {
    // 保险箱模式：key 只能从保险箱的输入框进去（接口层收到带 key 的会拒绝）。旧格式备份里的明文 key 去掉、只恢复名字 / 地址 / 模型名单，摘要里说一句
    let vaultNote = '';
    if (vaultInfo.mode === 'vault' && Array.isArray(items)) {
        const n = items.filter(c => typeof c?.apiKey === 'string' && c.apiKey).length;
        items = items.map(c => { if (!c || typeof c !== 'object') return c; const { apiKey: _drop, ...rest } = c; return rest; });
        if (n) vaultNote = `；${VAULT_RESTORE_NOTE}（${n} 个）`;
    }
    const r = await importEndpointsInner(items);
    return vaultNote ? { ...r, text: r.text + vaultNote } : r;
}
async function importEndpointsInner(items) {
    let existing = [];
    try { existing = await listEndpoints(); } catch (e) { return { text: `接口：读不到本机的接口列表（${e?.message ?? e}），没有恢复接口`, failed: items.length }; }
    const { create, fill, skipped } = planEndpointImport(items, existing);
    let added = 0, addedNoKey = 0, filled = 0, failed = 0, modelsFailed = 0, renamed = 0;
    const hosts = [];   // 新建成功的接口指向哪个主机、带没带 key（提示里逐个列出；只有主机名，不含 key）
    // 失败的原因进摘要（2026-12-09：以前只进 console，手机上看不出卡在哪）。endpointFailReason 按这次交出去的 key 再抹一遍；最多列 3 条
    const reasons = [];
    const why = (name, e, key) => { const r = endpointFailReason(name, e, key); if (reasons.length < 3 && !reasons.includes(r)) reasons.push(r); return r; };
    for (const c of create) {
        let ep;
        try { ep = await createEndpoint({ name: c.name, baseUrl: c.baseUrl, ...(c.apiKey ? { apiKey: c.apiKey } : {}) }); } catch (e) { console.warn('恢复接口失败', why(c.name, e, c.apiKey)); failed++; continue; }
        added++;
        hosts.push({ host: endpointHost(c.baseUrl), hasKey: !!c.apiKey });
        if (c.renamed) renamed++;
        if (!c.apiKey) addedNoKey++;
        if (c.models.length || c.autoModels === false) { try { await updateEndpoint(ep.id, { ...(c.models.length ? { models: c.models, ...(c.modelCtx ? { modelCtx: c.modelCtx } : {}) } : {}), ...(c.autoModels === false ? { autoModels: false } : {}) }); } catch (e) { console.warn('写入接口的模型名单失败', c.name, e?.message ?? e); modelsFailed++; } }
    }
    for (const f of fill) {
        try { await updateEndpoint(f.id, { apiKey: f.apiKey }); filled++; } catch (e) { console.warn('给接口补 key 失败', why(f.name, e, f.apiKey)); failed++; }
    }
    return { text: endpointSummaryText({ added, addedNoKey, filled, skipped, failed, modelsFailed, hosts, renamed, reasons }), failed };
}

/**
 * 在 archive.js 的 op 里执行（op 已经落过盘）。返回 null = 失败（已经提示过）。
 *
 * 落盘时机（每一步写了什么、中途失败 / 关页面会留下什么）：
 *   0. 进来之前：op 先 flushNow，页面上所有改动都已经在存储里；之后 persist.paused = true，普通的保存一律不写
 *      （关页面时的那次保存也不写），免得一次带着旧 global 的保存排在导入后面把它盖掉。
 *   1. 读快照、算计划：只读不写。这里失败 / 关页面 = 什么都没写。
 *   2. 【一个事务】写下全部新记录：新卡、新存档、新预设、新卡的目录、并进已有卡的目录补条目、
 *      并进本机已有存档的划线（备份里的存档和它除划线外相同：现读那条记录，只换 highlights，见 backup.js mergeChatHighlights），以及新的 'global'
 *      （内容类——人设、世界书、正则、便签、全局变量——的并集，加上本机的或备份的设置）。IndexedDB 的事务要么全成要么全不成：
 *      写到一半失败 / 关页面 = 事务中止，一条都没写进去。事务里还会核对 'global' 和第 1 步读到的一样，不一样（这期间别处改了）就中止。
 *   3. 逐条读回比较（global 也比）。不一致：删掉这次新建的键、把目录、并过划线的存档记录和 global 还原成写之前的值（又是一个事务）。
 *      在第 2 步提交之后、第 3 步还原之前关掉页面：存储里留下的是【完整的】导入结果（事务是整体提交的），不会是半份。
 *   4. 内存跟上：预设列表、当前卡的目录；写了 global 就 reloadGlobalFromStore 重读全局层（内容并集和设置一起进 state；
 *      当前选择本来就是本机的，重读后不变。空浏览器时当前预设是恢复进来的第一个，也在这里装进来）。
 *      这一步只改内存。在 2 之后、4 之前关页面也没关系：paused 还开着，关页面时不会拿旧的 state 去覆盖刚写的 global；下次打开读到的就是导入后的。
 *   5. finally：paused 关掉，补一次 flushNow（state 和存储一样，一般什么都不写）。
 * 内容类都在第 2 步的事务里，和卡、存档同成同败、一起读回校验。「失败时什么都不应用、再恢复一次能补齐且不重复」照样成立：
 * 内容的并集按内容去重，重复的跳过。
 * 第 3 步读回不一致、撤销【也】失败（极少见：存储出了问题）：存储里可能是合并后的 global，而内存还是旧的。这时再让页面照常保存，
 * 下一次保存就会拿旧内存把合并进来的内容悄悄盖掉、提示文字也和实际对不上——所以停止保存（stopSaving），
 * 页面顶上明确告诉用户「恢复没有完整完成，请刷新页面」，刷新后从存储重新读，看到的就是存储里真实的样子。
 * @param {Object} backup
 * vaultIn（2026-12-31）：备份里加密的 key（takeVault 校验过的 {blob, list}）。在第 2 步那个事务里现读 'vault' / 'endpoints' / 'imgsearch' 再判收不收
 *   （src/vault-backup.js planVaultRestore：本机没有任何接口、也没有密文才收），收就把三个键一起写；第 3 步同样读回核对、不一致一起还原。
 *   结果在返回值的 vault 里：'accepted' | 'endpoints' | 'vault'（后两个 = 没收，一个字都没动）| null（备份里没有）。
 * @param {{applySettings: boolean, fresh: boolean, vaultIn?: {blob: Object, list: Object}|null}} o   applySettings：弹框答了「是」；fresh：空浏览器
 */
async function doImport(backup, { applySettings, fresh, vaultIn = null }) {
    persist.paused = true;
    stopScripts();   // 恢复期间不运行任何脚本（它们的变量写、改聊天都会被拒，但定时器还在跑没意义）；结束后 reconcileScripts 按当前卡重建
    let wroteGlobal = false;
    let outcome = '没有写入任何东西，原有数据没有动';   // 失败时提示里说清楚停在哪一步
    try {
        await flushNow();   // 暂停期间它不再排新的写，只是等已经在路上的那次写完
        const keys = await store.keys('');
        const snapshot = await readSnapshot(keys.filter(isBackupKey));
        const { backup: mine } = buildBackup(snapshot, { now: new Date() });
        // 全局记录要用存储里的【原样】：buildBackup 写出的 global 去掉了「当前在用的选择」（那是导出用的），
        // 拿它当本机这一边的话，当前预设、模型等会被当成「没有」，事务里的「global 在别处被改了」核对也会对不上
        const storedGlobal = snapshot.global ?? null;
        // global 用存储里的（op 刚落过盘，和内存里的一样）：内容类取并集的「本机这一边」，不替换设置时也是新 global 的底子。
        // 空浏览器有意传 null：出厂默认 global 里那个「User」人设不是用户的内容，按「和空集取并集」= 备份原样恢复
        const existing = { cards: mine.cards.map(c => c.card), chats: mine.cards.flatMap(c => c.chats), presets: mine.presets, global: fresh ? null : storedGlobal };
        const hadCards = existing.cards.length > 0 || !!persist.cardId;
        // 弹框之前判定是空浏览器（所以没问就要替换全局设置）：拿到锁之后再核对一次，免得这中间有了数据被悄悄覆盖。
        // 输入和第一次判定一样（含网页版里的接口：这期间在别处加了接口，也算有了数据）
        if (fresh && !isEmptyForRestore({ cardKeys: keys.filter(k => k.startsWith('card:')).length, presetKeys: keys.filter(k => k.startsWith('preset:')).length,
            liveCard: !!persist.cardId, global: storedGlobal ?? undefined, ...await endpointFacts(), phone: hasPhoneData(keys, snapshot[PHONE_KEY]), media: hasMediaData(keys) })) {
            throw new Error('就在刚才，这个浏览器里有了新的数据。为了不覆盖它，没有恢复，请重新选择备份文件');
        }
        const plan = planBackupImport(backup, existing, { newId: uid, now: new Date(), fresh, applySettings });
        // 手机：会话里的卡引用用上面那份计划的映射换算；壁纸和个人资料是设置，跟着 applySettings（空浏览器直接用备份的）。
        // 快照里的手机数据就是本机的（恢复期间手机的写入一律被拒：patchPhone 看 persist.paused，phone-store.js 看 restoreActive）
        const phoneLocal = phoneEntriesFrom(snapshot);
        const pp = planPhoneImport(backup.phone, phoneLocal, { newId: uid, now: new Date(), fresh, applyWallpaper: applySettings,
            applyProfile: applySettings, applyChatSettings: applySettings, cardIdMap: plan.maps.cards, chatIdMap: plan.maps.chats });
        plan.summary.phone = pp.summary;
        plan.summary.renamed.push(...pp.summary.renamed);
        plan.summary.skipped.push(...pp.summary.skipped);
        if (pp.wallpaperApplied.length) plan.summary.settingsApplied.push('phoneWallpaper');
        if (pp.profileApplied) plan.summary.settingsApplied.push('phoneProfile');
        if (pp.summary.chatSettingsApplied) plan.summary.settingsApplied.push('phoneChat');
        const phoneTouched = !!(pp.record || pp.index || pp.sessions.length || pp.images.length || pp.favMerges.length || pp.dropImages.length || pp.moments || pp.calendar || pp.letters);
        // 导入的主题（2026-12-17）：按 id 取并集，本机已有这个 id 的不动（空浏览器也一样：本来就没有）。新的都是本机没有的键，和下面的新记录一起写、一起读回核对、一起撤
        const tp = planThemeImport(backup.themes, keys.filter(k => k.startsWith(THEME_KEY_PREFIX)).map(k => k.slice(THEME_KEY_PREFIX.length)));
        plan.summary.themesAdded = tp.added;
        plan.summary.themesDup = tp.dup;
        plan.summary.skipped.push(...tp.skipped);
        // 导入的桌宠（2026-12-21）：按内容取并集（一模一样的跳过；内容不同但 id 被占了就换个新 id），本机已有的不删不改。新的键同样和下面的新记录一起写、一起撤
        // 已占的 id 按存储键算（同主题）：值坏了的 pet:<id> 也占着这个键，不能让备份里同 id 的照用它（会撞键、整次恢复中止）
        const petKeys = keys.filter(k => k.startsWith(PET_KEY_PREFIX));
        const petp = planPetImport(backup.pets, petKeys.map(k => snapshot[k]), petKeys.map(k => k.slice(PET_KEY_PREFIX.length)));
        plan.summary.petsAdded = petp.added;
        plan.summary.petsDup = petp.dup;
        plan.summary.skipped.push(...petp.skipped);
        // 桌宠语录（pettalk:<桌宠 id>，2026-12-21 第三步）：按桌宠 id 对照表（狐狸 = fox；导入的 = planPetImport 的 idMap：新加的是新 id、判重的是本机那只）
        // 找到本机那只，在下面的事务里现读、取并集（pet-talk.js mergePetTalk：本机的句子在前、备份里新的接后面；本机没绑卡才用备份的绑定，卡 id 按恢复的对照表换）。
        // 对不上任何一只的跳过。一个键只并一次（同一只的几条先合在一起）
        const talkIn = new Map();
        for (const raw of Array.isArray(backup.petTalk) ? backup.petTalk.slice(0, 1000) : []) {
            const t = normalizePetTalk(raw);   // 形状不对的跳过；lines 清洗成数组（坏的 lines 当没有，不让同 id 的第二条展开时抛错）
            if (!t || !isPetTalkId(t.id)) continue;
            const local = t.id === 'fox' ? 'fox' : petp.idMap.get(t.id);
            if (!local) continue;
            const k = petTalkKey(local);
            const prev = talkIn.get(k);
            talkIn.set(k, prev ? { ...prev, lines: [...(Array.isArray(prev.lines) ? prev.lines : []), ...(Array.isArray(t.lines) ? t.lines : [])], card: prev.card ?? t.card } : { ...t, id: local });
        }
        const talkKeys = [...talkIn.keys()];
        // 桌宠「吃什么」的候选菜（petfood，2026-12-21 第四步）：备份里有就在下面的事务里现读本机的、取并集（pet-food.js mergePetFood：本机的在前，不删本机的、不问）
        const foodIn = Array.isArray(backup.petFood) ? backup.petFood.slice(0, 1000) : null;
        const foodKeys = foodIn ? [PET_FOOD_KEY] : [];

        const sets = [
            ...plan.presets.map(p => ({ set: presetKey(p.id), value: p })),
            ...plan.cards.map(c => ({ set: cardKey(c.id), value: c })),
            ...plan.chats.map(c => ({ set: chatKey(c.cardId, c.id), value: c })),
            ...plan.indexes.map(i => ({ set: indexKey(i.cardId), value: i })),
            // 新建的卡带过来的脚本变量 / 角色卡变量（cardvars:<新卡 id>）
            ...plan.cardvars.map(c => ({ set: cardVarsKey(c.cardId), value: c.value })),
            // 新建的卡带过来的聊天背景图（cardbg:<新卡 id>）
            ...plan.cardbg.map(c => ({ set: cardBgKey(c.cardId), value: c.value })),
            // 手机：新会话、新图（表情、换上的壁纸）——都是新 id 的键
            ...pp.sessions.map(s => ({ set: sessionKey(s.id), value: s })),
            ...pp.images.map(img => ({ set: imageKey(img.id), value: img })),
            ...tp.records.map(r => ({ set: themeKey(r.id), value: r })),
            ...petp.records.map(r => ({ set: petKey(r.id), value: r })),
        ];
        // 新 id 都是刚生成的随机 uuid，理论上不会和已有的键撞；真撞了宁可不导入，也不覆盖
        const taken = new Set(keys);
        const clash = sets.find(s => taken.has(s.set));
        if (clash) throw new Error(`新记录的键已经存在（${clash.set}），为了不覆盖已有数据，没有导入`);
        if (!sets.length && !plan.global && !plan.cardvarsMerges.length && !plan.cardbgMerges.length && !plan.highlightMerges.length && !phoneTouched && !talkKeys.length && !foodKeys.length && !vaultIn) return { plan, switchTo: null, sessionIds: [], vault: null };

        // 写：一个事务。并进已有卡的目录、并进已有卡的 cardvars、要并进划线的本机已有存档、旧 global 都在同一个事务里现读。
        // 目录：并进了新存档的卡、并进了划线的存档所在的卡，每张卡一个键（两种都有的卡只读写一次）
        const indexCards = [...new Set([...plan.merges.map(m => m.cardId), ...plan.highlightMerges.map(m => m.cardId)])];
        const mergeKeys = indexCards.map(indexKey);
        const cvKeys = plan.cardvarsMerges.map(m => cardVarsKey(m.cardId));
        const hlKeys = plan.highlightMerges.map(m => chatKey(m.cardId, m.chatId));
        // 手机里要「改」的本机记录：'phone'（并进预设 / 表情、换壁纸）、'phoneindex'、并进收藏的会话、换下来的旧壁纸图（删）。
        // 都在这个事务里现读：和第 1 步的快照不一样（恢复期间被别处改了，按理不会）就中止，什么都不写；读到的值撤销时用
        const favKeys = pp.favMerges.map(m => sessionKey(m.id));
        const dropKeys = pp.dropImages.map(imageKey);
        // 朋友圈（2026-11-29）'phonemoments' 也在这里：并进了帖子 / 评论时整条写新的（同样事务里核对没变、撤销时换回原样）
        // 日历（2026-11-30）'phonecal' 同样：并进了事项时整条写新的（事务里核对没变、撤销时换回原样）
        // Alter 没到的信（2027-01-02）'alterletters' 同样
        const phoneKeys = [PHONE_KEY, PHONE_INDEX_KEY, MOMENTS_KEY, CAL_KEY, ALTER_LETTERS_KEY, ...favKeys, ...dropKeys];
        // 已有的卡的聊天背景图：事务里现读，这张卡没设过（或那条是坏的）才写备份里的
        const bgKeys = plan.cardbgMerges.map(m => cardBgKey(m.cardId));
        // 加密的 key：三个键在事务里现读现判
        const vm = vaultIn ? await import('../vault-backup.js') : null;
        if (vaultIn) await forgetVaultMark();   // 收下的可能比镜像里那份旧：让镜像下次写之前把那份挪进「已删除」，不直接盖掉
        const vaultKeys = vm ? [...vm.VAULT_BACKUP_KEYS] : [];
        let vaultPlan = null;   // planVaultRestore 的结果（读回校验、撤销用）
        const readKeys = [...mergeKeys, ...cvKeys, ...hlKeys, ...phoneKeys, ...talkKeys, ...foodKeys, ...bgKeys, ...vaultKeys, 'global'];
        const phoneBase = mergeKeys.length + cvKeys.length + hlKeys.length;
        const talkBase = phoneBase + phoneKeys.length;
        const foodBase = talkBase + talkKeys.length;
        const bgBase = foodBase + foodKeys.length;
        const vaultBase = bgBase + bgKeys.length;
        const bgMerged = new Map();   // cardbg 键 → 写进去的值（读回校验、撤销用）
        let foodMerged = null, foodAdded = 0;   // 「吃什么」并好写进去的值（读回校验、撤销用）、并进来的道数
        const talkMerged = new Map();   // 桌宠语录键 → 并好写进去的值（读回校验、撤销用）
        const cvMerged = new Map();   // cardvars 键 → 合并后的值（读回校验、撤销用）
        const hlMerged = new Map();   // 并进了划线的本机存档的键 → {cardId, chatId, rec（写进去的整条记录）, before（写之前读到的整条记录）}
        let hlAdded = 0, hlFilled = 0, talkAdded = 0;   // talkAdded：并进来的桌宠语录句数（恢复摘要里说，src/backup.js summaryText 的 petTalkAdded）
        let before = [];
        const merged = new Map();   // 目录键 → 补好的目录
        const planned = JSON.stringify(storedGlobal);
        await store.transact(readKeys, values => {
            // 新 global 是拿第 1 步读到的 global 算出来的（内容并集的本机那一边）。这期间按理没人能写它（保存暂停、存档锁在手），
            // 万一变了，用旧的算出来的结果会盖掉新的改动：宁可不导入（抛错 = 中止事务，一条都不写）
            if (plan.global && JSON.stringify(values.at(-1) ?? null) !== planned) throw new Error('就在刚才，全局设置在别处被改了。为了不覆盖它，没有导入，请重新选择备份文件');
            before = values;
            // transact 可能重跑这个回调（同一份 values）：每次从头算
            hlMerged.clear(); merged.clear(); cvMerged.clear(); talkMerged.clear(); bgMerged.clear(); hlAdded = 0; hlFilled = 0; talkAdded = 0; foodMerged = null; foodAdded = 0; vaultPlan = null;
            const ops = [...sets];
            if (vm) {
                vaultPlan = vm.planVaultRestore(vaultKeys.map((_, i) => values[vaultBase + i]), vaultIn);
                if (vaultPlan.accept) ops.push(...vaultPlan.ops);
            }
            // 划线并进本机已有的存档：按事务里现读的记录重算（backup.js mergeChatHighlights，只改 highlights，updatedAt 等一律不动）；
            // 记录不在了 / 没有新东西可并就不写
            plan.highlightMerges.forEach((m, i) => {
                const old = values[mergeKeys.length + cvKeys.length + i];
                const r = mergeChatHighlights(old, m.copies);
                if (!r.rec) return;
                ops.push({ set: hlKeys[i], value: r.rec });
                hlMerged.set(hlKeys[i], { cardId: m.cardId, chatId: m.chatId, rec: r.rec, before: old });
                hlAdded += r.added; hlFilled += r.filled;
            });
            indexCards.forEach((cardId, i) => {
                const newChats = plan.merges.find(m => m.cardId === cardId)?.chats ?? [];
                const touched = [...hlMerged.values()].filter(x => x.cardId === cardId).map(x => x.rec);
                if (!newChats.length && !touched.length) return;
                // 目录条目跟着重算（hl 计数）；目录不存在 / 不是这张卡的不写，archive.js loadIndex 会从存档重建
                const next = mergeIndex(values[i], cardId, [...newChats, ...touched]);
                if (next) { ops.push({ set: mergeKeys[i], value: next }); merged.set(mergeKeys[i], next); }
            });
            // 并进本机已有的卡：按键取并集，本机已有的键保留本机的值（cardvars.js unionCardVars）；没有新东西就不写
            plan.cardvarsMerges.forEach((m, i) => {
                const mine = values[mergeKeys.length + i];
                const u = unionCardVars(mine, m.value);
                if (u.added && u.value) { ops.push({ set: cvKeys[i], value: u.value }); cvMerged.set(cvKeys[i], u.value); }
            });
            // 手机：核对没变，再写
            if (phoneTouched) {
                const same = (k, i) => JSON.stringify(values[phoneBase + i] ?? null) === JSON.stringify(snapshot[k] ?? null);
                const watched = [PHONE_KEY, MOMENTS_KEY, CAL_KEY, ALTER_LETTERS_KEY, ...favKeys, ...dropKeys];
                if (!watched.every(k => same(k, phoneKeys.indexOf(k)))) throw new Error('就在刚才，手机里的数据在别处被改了。为了不覆盖它，没有导入，请重新选择备份文件');
                if (pp.record) ops.push({ set: PHONE_KEY, value: pp.record });
                if (pp.index) ops.push({ set: PHONE_INDEX_KEY, value: pp.index });
                if (pp.moments) ops.push({ set: MOMENTS_KEY, value: pp.moments });
                if (pp.calendar) ops.push({ set: CAL_KEY, value: pp.calendar });
                if (pp.letters) ops.push({ set: ALTER_LETTERS_KEY, value: pp.letters });
                for (const m of pp.favMerges) ops.push({ set: sessionKey(m.id), value: m.session });
                for (const k of dropKeys) ops.push({ del: k });
            }
            // 桌宠语录：本机现读的那条和备份里的取并集，没有新东西就不写
            talkKeys.forEach((k, i) => {
                const m = mergePetTalk(values[talkBase + i], talkIn.get(k), plan.maps.cards);
                if (m.value) { ops.push({ set: k, value: m.value }); talkMerged.set(k, m.value); talkAdded += m.added; }
            });
            // 「吃什么」：本机现读的（没有 = 默认那一份）和备份里的取并集，没有新的就不写
            if (foodKeys.length) {
                const m = mergePetFood(values[foodBase], foodIn);
                if (m.value) { ops.push({ set: PET_FOOD_KEY, value: m.value }); foodMerged = m.value; foodAdded = m.added; }
            }
            // 聊天背景图：本机这张卡已经有图的不动
            plan.cardbgMerges.forEach((m, i) => {
                if (normalizeCardBg(values[bgBase + i])) return;
                ops.push({ set: bgKeys[i], value: m.value }); bgMerged.set(bgKeys[i], m.value);
            });
            if (plan.global) ops.push({ set: 'global', value: plan.global });
            return ops;
        });
        wroteGlobal = !!plan.global;
        // 提示里的数按实际写进去的算（计划之后、事务之前存档要是被改过，两者可能不同）
        Object.assign(plan.summary, { highlightsMerged: hlAdded, highlightNotesFilled: hlFilled, highlightChats: hlMerged.size, petTalkAdded: talkAdded, petFoodAdded: foodAdded,
            cardbgAdded: plan.cardbg.length + bgMerged.size, cardbgDup: bgKeys.length - bgMerged.size });

        // 读回：新记录逐字比较；补过的目录只看新存档是不是都在（这期间后台的记忆摘要可能改了别的条目，正常）；并进了划线的存档逐字比较
        try {
            for (const s of sets) {
                if (JSON.stringify(await store.get(s.set)) !== JSON.stringify(s.value)) throw new Error(`读回校验不一致：${s.set}`);
            }
            for (const m of plan.merges) {
                const ik = indexKey(m.cardId);
                if (!merged.has(ik)) continue;
                const idx = await store.get(ik);
                if (!m.chats.every(c => idx?.chats?.[c.id])) throw new Error(`读回校验不一致：${ik}`);
            }
            for (const [k, x] of hlMerged) if (JSON.stringify(await store.get(k)) !== JSON.stringify(x.rec)) throw new Error(`读回校验不一致：${k}`);
            for (const [k, v] of cvMerged) if (JSON.stringify(await store.get(k)) !== JSON.stringify(v)) throw new Error(`读回校验不一致：${k}`);
            for (const [k, v] of talkMerged) if (JSON.stringify(await store.get(k)) !== JSON.stringify(v)) throw new Error(`读回校验不一致：${k}`);
            for (const [k, v] of bgMerged) if (JSON.stringify(await store.get(k)) !== JSON.stringify(v)) throw new Error(`读回校验不一致：${k}`);
            if (foodMerged && JSON.stringify(await store.get(PET_FOOD_KEY)) !== JSON.stringify(foodMerged)) throw new Error(`读回校验不一致：${PET_FOOD_KEY}`);
            if (plan.global && JSON.stringify(await store.get('global')) !== JSON.stringify(plan.global)) throw new Error('读回校验不一致：global');
            if (pp.record && JSON.stringify(await store.get(PHONE_KEY)) !== JSON.stringify(pp.record)) throw new Error('读回校验不一致：phone');
            if (pp.index && JSON.stringify(await store.get(PHONE_INDEX_KEY)) !== JSON.stringify(pp.index)) throw new Error('读回校验不一致：phoneindex');
            if (pp.moments && JSON.stringify(await store.get(MOMENTS_KEY)) !== JSON.stringify(pp.moments)) throw new Error('读回校验不一致：phonemoments');
            if (pp.calendar && JSON.stringify(await store.get(CAL_KEY)) !== JSON.stringify(pp.calendar)) throw new Error('读回校验不一致：phonecal');
            if (pp.letters && JSON.stringify(await store.get(ALTER_LETTERS_KEY)) !== JSON.stringify(pp.letters)) throw new Error('读回校验不一致：alterletters');
            for (const m of pp.favMerges) if (JSON.stringify(await store.get(sessionKey(m.id))) !== JSON.stringify(m.session)) throw new Error(`读回校验不一致：${sessionKey(m.id)}`);
            for (const k of dropKeys) if (await store.get(k) !== undefined) throw new Error(`读回校验不一致：${k}`);
            for (const op of vaultPlan?.accept ? vaultPlan.ops : []) {
                const got = await store.get(op.set ?? op.del);
                if (op.set ? JSON.stringify(got) !== JSON.stringify(op.value) : got !== undefined) throw new Error(`读回校验不一致：${op.set ?? op.del}`);
            }
        } catch (e) {
            // 撤掉：删的只有这次新生成 id 的键（不可能是已有的数据），目录、cardvars、并进了划线的存档和 global 还原成写之前读到的
            const undo = sets.map(s => ({ del: s.set }));
            mergeKeys.forEach((k, i) => { if (merged.has(k) && before[i] !== undefined) undo.push({ set: k, value: before[i] }); });
            cvKeys.forEach((k, i) => {
                if (!cvMerged.has(k)) return;
                const old = before[mergeKeys.length + i];
                undo.push(old === undefined ? { del: k } : { set: k, value: old });
            });
            // 被改写的本机存档（只动过 highlights）：整条换回写之前事务里读到的那份（写的前提就是它存在，所以不会是 undefined）
            for (const [k, x] of hlMerged) undo.push({ set: k, value: x.before });
            // 桌宠语录：换回写之前读到的（本来没有的删掉）
            talkKeys.forEach((k, i) => { if (!talkMerged.has(k)) return; const old = before[talkBase + i]; undo.push(old === undefined ? { del: k } : { set: k, value: old }); });
            // 聊天背景图：同上
            bgKeys.forEach((k, i) => { if (!bgMerged.has(k)) return; const old = before[bgBase + i]; undo.push(old === undefined ? { del: k } : { set: k, value: old }); });
            if (foodMerged) { const old = before[foodBase]; undo.push(old === undefined ? { del: PET_FOOD_KEY } : { set: PET_FOOD_KEY, value: old }); }
            // 加密的 key：密文和两份公开缓存一起换回写之前的，不留「有密文没公开列表」的半截状态
            if (vaultPlan?.accept) vaultKeys.forEach((k, i) => { const old = before[vaultBase + i]; undo.push(old === undefined ? { del: k } : { set: k, value: old }); });
            if (wroteGlobal) undo.push(before.at(-1) === undefined ? { del: 'global' } : { set: 'global', value: before.at(-1) });
            // 手机：改过的 'phone' / 'phoneindex' / 并了收藏的会话 / 删掉的旧壁纸图，全部换回写之前读到的（写之前没有的就删）
            if (phoneTouched) {
                const restore = (k, i) => { const old = before[phoneBase + i]; undo.push(old === undefined ? { del: k } : { set: k, value: old }); };
                if (pp.record) restore(PHONE_KEY, 0);
                if (pp.index) restore(PHONE_INDEX_KEY, 1);
                if (pp.moments) restore(MOMENTS_KEY, 2);
                if (pp.calendar) restore(CAL_KEY, 3);
                if (pp.letters) restore(ALTER_LETTERS_KEY, 4);
                favKeys.forEach(k => restore(k, phoneKeys.indexOf(k)));
                dropKeys.forEach(k => restore(k, phoneKeys.indexOf(k)));
            }
            try {
                await store.batch(undo);
                outcome = '刚写进去的已经撤掉，原有数据没有动';
            } catch (err) {
                console.error('撤销导入失败', err?.message ?? err);
                // 存储和内存对不上了：停止保存，免得旧内存把存储里合并进来的内容盖掉（见函数头的说明）。
                // stopSaving 之后 finally 里的 flushNow 什么都不写；关页面时的那次保存也不写
                stopSaving();
                showStoreError('从备份恢复没有完整完成：写进去的内容没能读回核对，撤销也失败了。为了不让这个页面里的旧数据盖掉存储里的内容，'
                    + '已经停止保存（之后在这个页面上的改动都不会保存）。请刷新页面，刷新后看到的就是存储里实际的样子；需要的话可以再恢复一次（重复的会自动跳过）。');
                outcome = '撤销刚写进去的记录也失败了（详见控制台），已停止保存：请刷新页面。可能多出了一部分导入的卡 / 存档 / 预设和合并进来的人设、世界书、正则、便签、全局变量、划线、手机里的会话 / 预设 / 表情，原有的内容没有被删掉';
            }
            throw e;
        }

        // 收下了加密的 key：存储里已经是「密文 + 公开缓存」，这次页面加载从这一刻起就按「保险箱模式、没解锁」走（等于在锁屏上点了「跳过」）——
        // 要 key 的请求都提示去刷新，也没有哪条路还能往 'endpoints' 里写明文 key。重新加载后走现成的锁屏
        if (vaultPlan?.accept) { vaultInfo.mode = 'vault'; vaultInfo.unlocked = false; }

        // 内存跟上存储
        for (const p of plan.presets) presets.catalog.set(p.id, { id: p.id, name: p.name, createdAt: p.createdAt ?? '', updatedAt: p.updatedAt ?? '' });
        // 并进的正是当前卡：内存里那份目录是之后保存的依据，也要补上，不然下次保存会用旧目录把补好的盖回去
        for (const m of plan.merges) {
            if (persist.index?.cardId === m.cardId) for (const c of m.chats) persist.index.chats[c.id] = indexEntry(c);
        }
        // 并进了划线的本机存档：当前卡的目录条目跟着换（hl 计数）；正好是当前存档的，内存里的 persist.chatMeta.highlights 换成存储里的
        // （不换的话，下一次保存会拿内存里的旧列表把并进来的划线盖掉）。界面在 finally 的 renderAll 里重画，高亮跟着 renderChat 重建
        for (const x of hlMerged.values()) {
            if (persist.index?.cardId === x.cardId && persist.index.chats[x.chatId]) persist.index.chats[x.chatId] = indexEntry(x.rec);
            adoptRestoredHighlights(x.cardId, x.chatId, x.rec.highlights);
        }
        // 写了 global（内容有新增，或应用了备份里的设置）：重读全局层，人设 / 世界书 / 正则 / 便签 / 全局变量和设置一起进 state。
        // 预设引用是本机原来的（或空浏览器时刚恢复进来的第一个），找不到也不是这次恢复改的，不另外报
        if (plan.global) await reloadGlobalFromStore();
        // 并进的正是当前卡的 cardvars：内存里那份是恢复前的，重读（不然下次保存会拿它把合并进来的键盖掉）
        if (plan.cardvarsMerges.some(m => m.cardId === persist.cardId && cvMerged.has(cardVarsKey(m.cardId)))) await reloadCardVars();
        // 当前卡补上了聊天背景图：画出来
        if (persist.cardId && bgMerged.has(cardBgKey(persist.cardId))) refreshCardBg({ force: true });
        // 手机的内存缓存（phone-store.js）作废、从存储重读
        if (phoneTouched) await reloadPhoneFromStore();
        if (tp.records.length) await reloadImportedThemes();   // 样式页的主题列表跟上
        if (petp.records.length || talkMerged.size || foodMerged) import('./phone/pet/pet-settings.js').then(m => m.refreshPetSettings()).catch(() => {});   // 样式页的桌宠格子跟上（开着才重画）
        // 并进了语录：页面上的桌宠（选着的正好是那只时）重读它会说的话（2026-12-21 第四步）
        if (talkMerged.size) import('./phone/pet/pet-prefs.js').then(m => { for (const k of talkMerged.keys()) m.notifyPetTalkChange(k.slice(PET_TALK_PREFIX.length)); }).catch(() => {});
        const target = plan.target;
        return { plan, switchTo: !hadCards && target ? target : null, sessionIds: pp.sessions.map(s => s.id),   // sessionIds：这次新加的手机会话
            vault: vaultPlan ? (vaultPlan.accept ? 'accepted' : vaultPlan.reason) : null };
    } catch (e) {
        console.error('从备份导入失败', e?.message ?? e);
        // RangeError（爆栈）：数据嵌套太深。parseBackup / tavern-convert.js 已经先挡过，这里是兜底，提示说人话
        const msg = e instanceof RangeError ? '备份里有嵌套得极深的数据（文件可能损坏了或被改过），没法处理' : (e?.message ?? e);
        toast(`从备份导入失败：${msg}。${outcome}。`, 'error');
        return null;
    } finally {
        persist.paused = false;
        await flushNow();     // 暂停期间页面上的改动（如果有）现在写下去
        ui.rendered.clear();
        renderAll();
    }
}

// ───────────────────────────── 界面 ─────────────────────────────

let picker = null;
/** 备份文件的选择框（第一次用到时才建；放在手机 Settings 的整体备份一节里，测试脚本用 #backup-file-input 找它） */
function backupPicker() {
    if (!picker) {
        // .zip：带音乐 / 书的备份（2026-11-30）；.gz：压缩的明文备份（2026-12-02）。是哪一种按文件头认（importBackupFile），这里的 accept 只是选文件框的筛选
        picker = h('input', { type: 'file', id: 'backup-file-input', accept: '.json,application/json,.zip,application/zip,application/x-zip-compressed,.gz,application/gzip,application/x-gzip', hidden: true });
        picker.addEventListener('change', () => {
            const file = picker.files[0];
            picker.value = '';
            if (file) importBackupFile(file);
        });
    }
    return picker;
}

/**
 * 「备份」页的一行（2026-12-09 版式）：左边说明（字多自动换行），右边按钮（不缩、始终在这一行右侧，按钮多了在右侧那一块里换行）。
 * ui/backup-dest.js（备份文件夹那一行）、ui/tavern-ui.js（酒馆那一行）也用它。按钮由调用方建，一律带现成的 class="btn"。
 * @param {string} fk          这一行的 data-fk
 * @param {Node|string|null} text   左边的说明（可以是带小字的节点）；null = 空着
 * @param {...(Node|null)} btns
 */
export function backupRow(fk, text, ...btns) {
    return h('div', { class: 'bkx-row', 'data-fk': fk },
        h('div', { class: 'bkx-row-text' }, text ?? ''),
        h('div', { class: 'bkx-row-btns' }, ...btns));
}

/**
 * 手机 Settings 的「备份」页（tab-misc.js 每次重画时调用；酒馆那一行由 tavern-ui.js tavernSection 接在后面）。
 * 每行「左说明、右按钮」（2026-12-09 用户定的版式和文案）：一键备份 / 完整备份 / 从备份恢复 / 备份文件夹（浏览器不支持时没有这一行）/ 发送到…（能分享文件才有）。
 */
export function backupSection() {
    const ro = persist.readOnly;
    const roTip = readOnlyText() ?? '这个标签页是只读的，不能恢复';
    const roBit = ro ? '。这个标签页是只读的：备份的是存储里已经保存的内容' : '';
    return h('div', { class: 'bkx-section bkx-rows', 'data-fk': 'backup-section' },
        // 一键备份：固定不加密、不带 key / 音乐 / 书（runExport 'quick'）
        backupRow('backup-row-quick', h('span', { 'data-fk': 'backup-quick-desc' }, '无加密备份，除 key、音乐、书籍'),
            h('button', { class: 'btn primary', 'data-fk': 'backup-quick', title: '不加密、不带 API key、不带音乐和书，点一下就备份（连着备份文件夹就存进去）' + roBit,
                onclick: () => quickBackup() }, '一键备份')),
        // 完整备份：弹完整对话框，默认带 key（必须设密码）、音乐、书、表情图片
        backupRow('backup-row-full', '加密备份所有',
            h('button', { class: 'btn', 'data-fk': 'backup-export', title: '打开完整的备份对话框：默认带上 API key、音乐、书、表情图片，设密码加密（勾选可以改）' + roBit,
                onclick: () => exportAll() }, '完整备份')),
        backupRow('backup-row-import', null,
            h('button', { class: 'btn', 'data-fk': 'backup-import', disabled: ro, title: ro ? roTip : '从整体备份得到的文件恢复（.json / .json.gz / .zip；加密的会先问密码）',
                onclick: () => backupPicker().click() }, '从备份恢复'),
            backupPicker()),
        // 备份文件夹 + 镜像（ui/backup-dest.js）：浏览器不支持时没有这一行
        destSection(),
        // 「发送到…」（2026-12-02）：浏览器能分享备份文件才出现（ui/backup-dest.js shareAvailable）；按上次完整备份的选择
        shareAvailable() ? backupRow('backup-row-share', '适用于 Safari、Firefox、Via 的备份',
            h('button', { class: 'btn', 'data-fk': 'backup-share', title: '按上次完整备份的选择生成备份，再交给系统的分享面板（iPhone「存储到文件」、安卓的网盘 / 文件管理器）' + roBit,
                onclick: () => shareBackup() }, '发送到…')) : null,
        // 存储占用（点「计算占用」才算；ui/storage-usage.js）
        storageUsageSection());
}
