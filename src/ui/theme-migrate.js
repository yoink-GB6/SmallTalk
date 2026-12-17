// 老用户的一次性主题迁移（2026-12-17）：以前的四套自带主题（Princesse、mi vida、señorita、bubble gum）装成主题文件 theme:u-<原 id>。
// 契约见 src/types.js「补记：只有默认是自带的」；纯判断在 src/theme-catalog.js（planThemeMigration / migrationOutcome），装一套走 theme-pack-ui.js addCatalogTheme
// （和「获取更多主题」的「添加」、导入文件同一条写入路径）。
//
// 谁迁：这个浏览器以前用过 Juttu（判据 theme-catalog.js isOldBrowser，在 theme.js 模块求值时就判断好——全新浏览器当场记上"迁过了"，这里什么都不做）。
// 何时：app.js 启动末尾调 initThemeMigration（不 await、不挡启动）；只读标签页 / 被顶掉写入权 / 停止保存 / 正在恢复备份时不迁（下次启动再试）。
// 迁什么：四套里 smalltalk.themeHidden 藏起来的不装（当前在用的那套例外）；theme:u-<id> 已经有了的跳过、不覆盖。
//   smalltalk.theme 是旧 id → 那套装好（或本来就有）后改成 u-<id>，同时写好首绘缓存（走 theme.js chooseTheme，和用户自己点选同一条路）。
// 失败绝不弄坏：
//   · 一套装失败（取不到文件 / 图不全 / 写不进去 / 中途变只读）→ 别的照装；不记标记，下次启动再试（装成了的下次跳过）。
//   · 当前那套没装成 → 不改 smalltalk.theme：页面继续按包里的样式文件把旧 id 画出来（"旧 id 兼容显示"，theme.js / index.html），不掉回默认。
//   · 切到 u-<id> 前再查一次写闸和 smalltalk.theme（这期间用户自己换了主题就不动它）；切失败 = 不记标记。
//   · 只有全部装成、当前那套也切过去了，才记 MIGRATED_KEY = '1'；之后永不再迁（用户删掉某套不会被装回来）。
// 迁移那一次画面不变：切换前页面挂的是 <link href="themes/mivida/theme.css">，切换后是 u-mivida 的 <style>，两份规则一样（选择器前缀换了、图换成 data URL），
//   而且是在同一个任务里换属性、挂新的、摘旧的（theme.js switchImported），不会有一帧掉回默认。

import { store } from '../store.js';
import { THEME_STORAGE_KEY, THEME_HIDDEN_KEY, cleanHiddenThemes } from '../themes.js';
import { MIGRATED_KEY, planThemeMigration, migrationOutcome } from '../theme-catalog.js';
import { THEME_KEY_PREFIX } from '../theme-pack.js';
import { addCatalogTheme } from './theme-pack-ui.js';            // 循环依赖：只在函数体里调用
import { chooseTheme, currentTheme } from './theme.js';         // 同上
import { phoneWriteBlocked } from './phone/phone-store.js';     // 同上

const ls = k => { try { return localStorage.getItem(k); } catch { return null; } };

let running = null;
/**
 * 启动时调一次（app.js，不 await）。返回 Promise<{done: boolean, installed: string[], failed: {id, error}[], switched: string|null} | null>（null = 不用迁 / 这次不能迁）；
 * 只给测试看结果，界面上不提示（迁移是悄悄的；失败只在控制台记一行）。
 */
export function initThemeMigration() {
    if (!running) running = migrate().finally(() => { running = null; });
    return running;
}

async function migrate() {
    if (ls(MIGRATED_KEY) === '1') return null;
    if (phoneWriteBlocked()) return null;   // 只读标签页等：不迁，页面照旧按旧 id 显示
    let existing;
    try { existing = (await store.keys(THEME_KEY_PREFIX)).map(k => k.slice(THEME_KEY_PREFIX.length)); } catch (e) { console.warn('主题迁移：读不出已有的主题，下次再试', e?.message ?? e); return null; }
    const stored = ls(THEME_STORAGE_KEY);
    const plan = planThemeMigration({ stored, hidden: cleanHiddenThemes(ls(THEME_HIDDEN_KEY)), existing });
    const ok = [], failed = [];
    for (const id of plan.install) {
        const r = await addCatalogTheme(id);
        if (r.ok) ok.push(id); else failed.push({ id, error: r.error });
    }
    if (failed.length) console.warn('主题迁移：有几套没装成，下次启动再试', failed);
    const out = migrationOutcome({ plan, ok, existing });
    let switched = null;
    if (out.switchTo && ls(THEME_STORAGE_KEY) === plan.current && !phoneWriteBlocked()) {
        // chooseTheme：等新样式挂好才写 smalltalk.theme 和首绘缓存；失败（读不出记录）不写
        await chooseTheme(out.switchTo);
        if (currentTheme() === out.switchTo && ls(THEME_STORAGE_KEY) === out.switchTo) switched = out.switchTo;
    }
    const done = out.done && (!plan.current || switched !== null || ls(THEME_STORAGE_KEY) !== plan.current);
    if (done && !phoneWriteBlocked()) { try { localStorage.setItem(MIGRATED_KEY, '1'); } catch { /* 记不住：下次再走一遍，装过的都会跳过 */ } }
    return { done, installed: ok, failed, switched };
}
