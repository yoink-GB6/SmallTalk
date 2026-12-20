// 每次打开应用时，后台把各个接口的模型列表自动刷新一遍（以前要在「接口」页对每个接口手动点「获取模型列表」）。契约见 types.js「补记：启动时自动刷新模型列表」。
//
// 它【不是】另一条请求路径：直接调 llm.js 的 fetchEndpointModels(id)——和接口页「获取模型列表」按钮（provider-panel.js fetchModels）是同一个函数。
// 所以三种后端各走各的老路，这里完全不碰 key：本地版请求服务端代查（key 在服务端）、网页版直连（key 在浏览器存储里、只在发请求那一刻读）、
// 保险箱模式由保险箱 iframe 代发（锁屏上点了「跳过」= 保险箱是锁着的，请求在发出之前就被拒，等于这次不刷新）。结果（models / modelsFetchedAt / modelCtx）
// 由那个函数自己落存，和手动刷新一模一样。
//
// 时机：接口列表读回来之后、启动就绪后的空闲时刻，整个页面生命周期只做一次（模块级 started）；没有定时器、回到可见 / 切页签都不触发。
// 做法：一个接口一个接口来（不并发：保险箱 / 直连的写入本来就是串行事务）；每个接口最多一次请求、失败不重试。
// 失败静默：保留原来的名单，不弹提示、不亮红点、不动接口页上的任何文字，只 console.info 一行（不含 key、不含完整地址）。
// 不改选择：只把新的接口对象换进共享缓存 ui.endpoints（model-picker.js setEndpoints），聊天 / 记忆 / 手机各自选的模型一概不碰，不在新名单里也不清、不提示。
// 不重画「接口」页：那一页每次进入都会重读一遍（app.js onSettingsPage），正在填的表单不会被我们冲掉；打开着的那一页要等下次进入才见到新名单。
import { fetchEndpointModels } from '../llm.js';
import { isBuiltinId, CLI_TYPES } from '../openai-shared.js';
import { persist } from './state.js';
import { endpointList, endpointsLoading, endpointsUnavailable, onEndpointsChange, setEndpoints } from './model-picker.js';
import { restoreActive } from './backup.js';   // 与 backup.js 的循环依赖：只在函数体里调用

/** 【给测试留的开关】浏览器测试在整个测试浏览器里放这个 cookie（harness.mjs setNoBootPhone 默认放），页面看到它就不自动刷新；专测它的脚本去掉它再刷新。真实用户的浏览器里没有。 */
const TEST_OFF_COOKIE = 'smalltalk_test_no_models_refresh=1';
const testOff = () => { try { return document.cookie.split(/;\s*/).includes(TEST_OFF_COOKIE); } catch { return false; } };

let started = false;   // 每次页面加载只做一次

/** 现在不该写存储：只读标签页 / 写入权被顶 / 停止保存 / 暂停 / 正在恢复备份（fetchEndpointModels 的结果要落存） */
const blocked = () => persist.readOnly || persist.writerLost || persist.stopped || persist.paused || restoreActive();

/** 日志里的错误文字：后端报错本来就擦过 key；这里再把任何网址抹掉（地址里可能带凭据） */
const logText = (e) => String((e && e.message) || e).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[地址]').slice(0, 200);

const idle = () => new Promise((resolve) => {
    setTimeout(() => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 4000 });
        else resolve();
    }, 1500);
});

/** 启动时调一次（app.js）。不抛错、不挡启动。 */
export async function initModelsAutoRefresh() {
    if (started) return;
    started = true;
    if (testOff()) return;
    try {
        if (endpointsLoading()) {   // 列表还没读回来：等 model-picker 通知（读回来 / 读失败都会通知）
            await new Promise((resolve) => { onEndpointsChange(() => { if (!endpointsLoading()) resolve(); }); });
        }
        if (endpointsUnavailable()) return;
        await idle();
        // 要刷新的：用户自己加的、能联网查的接口（和接口页有「获取模型列表」按钮的那些一样；命令行类内置接口没有这回事）
        const ids = endpointList()
            .filter((e) => e.type === 'openai' && !isBuiltinId(e.id) && !CLI_TYPES.includes(e.type) && e.ready && e.baseUrl
                && e.autoModels !== false)   // 每个接口各有一个「自动刷新模型列表」开关（默认开，只在关掉时写 autoModels:false）；关着的完全不发请求
            .map((e) => e.id);
        for (const id of ids) {
            if (blocked()) return;
            if (!endpointList().some((e) => e.id === id)) continue;   // 等的时候被删了
            try {
                const fresh = await fetchEndpointModels(id);
                // 只把这一个接口的新对象换进缓存（别的接口可能这期间被用户改过，不用旧快照盖回去）
                if (fresh && endpointList().some((e) => e.id === id)) setEndpoints(endpointList().map((e) => (e.id === id ? fresh : e)));
            } catch (e) {
                console.info(`smalltalk: 启动时自动刷新模型列表失败（${(endpointList().find((x) => x.id === id) || {}).name || '接口'}）：${logText(e)}`);
                if (e && e.vaultCode === 'locked') return;   // 保险箱锁着（锁屏上点了「跳过」）：后面的也一样，不用再试
            }
        }
    } catch (e) { console.info('smalltalk: 启动时自动刷新模型列表出错：' + logText(e)); }
}
