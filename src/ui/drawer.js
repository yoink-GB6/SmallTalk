// 右侧面板（检查器）的开合，标题 #drawer-toggle 是唯一的开合按钮，两种屏宽两套状态，互不串：
//   · 窄屏（≤900px）：面板是抽屉，状态是 #inspector 和遮罩 #drawer-mask 上的属性 data-drawer="open"（收起 = 没有这个属性），不记忆，刷新后总是收起。
//   · 宽屏：面板和页面等高地站在右边，状态是 <body> 上的 `panel-collapsed` class（收起时聊天区占满整个宽度）。
//     这是「这台设备的界面偏好」，记在 localStorage（读写都包 try/catch，用不了就当没记），不进我们的存储和备份。
// 外观全在 style.css；检查器的 DOM 和两种屏宽是同一套，没有复制、没有重画。
//
// 为什么抽屉的状态不标在 <body> 上（2027-01-01 改的，契约 types.js「补记：抽屉开合不改 body」）：有的卡的全局美化带
//   #chat .mes_text :not([class*="xx-"] *) 这种选择器——"祖先的 class 里不含某段字"。聊天区任何一个祖先（<html>、<body>、#sheld……）的 class
//   一变，浏览器就得把整页样式全部重算，长存档在手机上点一下抽屉要卡大半秒。所以标在抽屉自己身上，而且用属性、不用 class
//   （class 变了，抽屉里每个元素也要跟着重算一遍）。
// 别处要知道抽屉 / 面板开着没有，一律用 isDrawerOpen / isPanelOpen / onDrawerChange，不要自己去盯 DOM。
//
// 标题在两种屏宽下都是按钮（role / tabindex / aria-expanded，可键盘聚焦、回车或空格开合；☰ 图标和手型光标在 CSS 里）。
// 窄屏的抽屉打开 = 一层界面（nav-history.js）：按浏览器 / 系统的后退键 = 收起抽屉。宽屏的收起 / 展开不算层。
// 本模块只导入 nav-history.js（它不导入任何模块），不涉及循环依赖。

import { pushLayer } from './nav-history.js';

const NARROW = '(max-width: 900px)';   // 必须和 style.css 里抽屉块的断点一致
const COLLAPSE_KEY = 'smalltalk.panelCollapsed';

const readCollapsed = () => { try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; } };
const writeCollapsed = on => { try { if (on) localStorage.setItem(COLLAPSE_KEY, '1'); else localStorage.removeItem(COLLAPSE_KEY); } catch { /* 无痕窗口等：不记就是了 */ } };

/** 窄屏的抽屉现在开着没有（宽屏没有抽屉，总是 false） */
export const isDrawerOpen = () => document.querySelector('#inspector')?.getAttribute('data-drawer') === 'open';
/** 右侧面板现在看不看得见：窄屏看抽屉开没开，宽屏看面板收没收 */
export const isPanelOpen = () => (matchMedia(NARROW).matches ? isDrawerOpen() : !document.body.classList.contains('panel-collapsed'));

const listeners = new Set();
/** 抽屉开合、或宽屏面板收起 / 展开之后调 fn（微任务里，这时页签的点击处理已经跑完）。返回取消订阅的函数 */
export function onDrawerChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
const notify = () => queueMicrotask(() => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } });

let closeDrawerImpl = () => {};
/** 窄屏下收起抽屉（别的模块在「要让聊天区露出来」时用，比如点搜索）；宽屏下什么也不做 */
export function closeDrawer() { closeDrawerImpl(); }

export function initDrawer() {
    const body = document.body;
    const toggle = document.querySelector('#drawer-toggle');
    const mask = document.querySelector('#drawer-mask');
    const inspector = document.querySelector('#inspector');
    const bar = document.querySelector('#top-bar');
    const mq = matchMedia(NARROW);

    body.classList.toggle('panel-collapsed', readCollapsed());   // 窄屏下这个 class 没有任何样式效果

    /** 标题按钮的可访问性属性和提示：aria-expanded 表示「面板现在是不是展开的」，窄屏看抽屉、宽屏看收起状态 */
    const syncToggleAttrs = () => {
        toggle.setAttribute('role', 'button');
        toggle.tabIndex = 0;
        toggle.title = mq.matches ? '打开 / 收起右侧面板（拼装、世界书、正则…）' : '展开 / 收起右侧面板（拼装、世界书、正则…）';
        toggle.setAttribute('aria-label', toggle.title);   // 顶栏上只剩一个 ☰ 图标（没有文字），读屏靠这句
        toggle.setAttribute('aria-expanded', String(isPanelOpen()));
    };
    let drawerNav = null;   // 抽屉开着时在层栈里的句柄（nav-history.js）
    const setOpen = on => {
        if (on !== isDrawerOpen()) {
            for (const el of [inspector, mask]) { if (on) el.setAttribute('data-drawer', 'open'); else el.removeAttribute('data-drawer'); }
            notify();
        }
        syncToggleAttrs();
        // 后退键：打开时登记一层（后退 = 收起）；不管从哪条路收起（遮罩、Esc、开手机、宽窄切换……）都 done()，历史跟着退掉
        if (on && mq.matches && !drawerNav) drawerNav = pushLayer(() => { drawerNav = null; setOpen(false); }, { id: 'drawer' });
        else if (!on && drawerNav) { const n = drawerNav; drawerNav = null; n.done(); }
    };
    const setCollapsed = on => {
        body.classList.toggle('panel-collapsed', on);
        writeCollapsed(on);
        syncToggleAttrs();
        notify();
    };
    closeDrawerImpl = () => { if (mq.matches) setOpen(false); };
    // 抽屉和遮罩从顶栏下沿开始（顶栏高度随屏宽变），所以把实际高度量出来交给 CSS。高度没变就不写：<html> 的行内样式一写，整页都要看一遍
    const measure = () => {
        const v = bar.offsetHeight + 'px', st = document.documentElement.style;
        if (st.getPropertyValue('--topbar-h') !== v) st.setProperty('--topbar-h', v);
    };
    measure();
    syncToggleAttrs();
    addEventListener('resize', measure);
    new ResizeObserver(measure).observe(bar);

    const flip = () => {
        if (mq.matches) { measure(); setOpen(!isDrawerOpen()); }
        else setCollapsed(!body.classList.contains('panel-collapsed'));
    };
    toggle.addEventListener('click', flip);
    toggle.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();   // 空格默认会滚动页面
        flip();
    });
    mask.addEventListener('click', () => setOpen(false));
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && isDrawerOpen()) setOpen(false); });
    // 项目里有好几处「用代码点页签」（模型选择器的告警、点卡名跳存档页…），统一在这里兜住：
    // 窄屏下点任何页签都保证抽屉是开的；宽屏下面板收起着就先展开。用捕获阶段，不依赖 app.js 里那个处理器的先后。
    document.querySelector('#tabs').addEventListener('click', e => {
        if (!e.target.closest('button[data-tab]')) return;
        if (mq.matches) { measure(); setOpen(true); }
        else if (body.classList.contains('panel-collapsed')) setCollapsed(false);
    }, true);
    // 宽 ↔ 窄：宽 → 窄时抽屉总是收起的；窄 → 宽时顺手把抽屉状态清掉，免得再变窄时抽屉自己弹出来。两边都要按新屏宽刷新按钮属性
    mq.addEventListener('change', e => { if (!e.matches) setOpen(false); else syncToggleAttrs(); });
}
