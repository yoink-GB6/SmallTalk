// 手机壳里用的线条图标（内联 SVG，描边用 currentColor，所以颜色跟着主题的文字色走）。
// 全是自己画的通用图形：不用任何真实应用的图标 / 品牌形状，也不引图标库、不用 emoji。
// 这里的字符串都是写死的常量，不含任何外来内容，所以可以安全地用 innerHTML 放进页面（见 icon()）。

const wrap = (body, extra = '') => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"${extra}>${body}</svg>`;

const ICONS = {
    // 顶栏的手机图标
    phone: wrap('<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M10.6 18.6h2.8"/>'),
    // 六个应用（Clippings 在下面单独一项）：Settings 三根滑杆、Chat 对话气泡、Music 音符、Reading 翻开的书、Meetup 两个并排的人
    settings: wrap('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'),
    chat: wrap('<path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-7l-4 3.2v-3.2H5A1.5 1.5 0 0 1 3.5 15V7A1.5 1.5 0 0 1 5 5.5Z"/><path d="M8 10h8M8 13h5"/>'),
    music: wrap('<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>'),
    reading: wrap('<path d="M12 6.5C10 5 7 4.5 4 5v13c3-.5 6 0 8 1.5 2-1.5 5-2 8-1.5V5c-3-.5-6 0-8 1.5Z"/><path d="M12 6.5v13"/>'),
    meetup: wrap('<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19c.4-3 2.6-5 5.5-5s5.1 2 5.5 5"/><circle cx="17" cy="9.5" r="2.4"/><path d="M16.5 14.2c2.4 0 3.8 1.7 4 4.3"/>'),
    // Clippings：一支荧光笔压在一道划线上
    clippings: wrap('<path d="M14.5 4.5l5 5-8 8H6.5v-5z"/><path d="M12.5 6.5l5 5"/><path d="M4 21h16"/>'),
    // RP 聊天区每一楼的操作按钮（src/ui/chat.js）：编辑 = 铅笔；分支 = 分叉的线。
    // 隐藏类的图标表示【现在的状态】：眼睛 = 现在发给模型（点了隐藏），划掉的眼睛 = 现在隐藏着（点了取消隐藏）。
    //   单楼：mes-unhide（眼睛，没隐藏时显示）/ mes-hide（划掉的眼睛，隐藏着时显示）；
    //   隐藏以上所有：mes-hide-upto（向上箭头 + 眼睛，平时显示）/ mes-unhide-upto（向上箭头 + 划掉的眼睛，这一楼及以上全都隐藏着时显示）
    'mes-edit': wrap('<path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z"/><path d="M14.5 6.5l3 3"/>'),
    'mes-hide': wrap('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/><path d="M4 20L20 4"/>'),
    'mes-unhide': wrap('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/>'),
    'mes-branch': wrap('<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="8.5" r="2"/><path d="M6.5 7.5v9M17.5 10.5c0 4-4 4.5-11 6"/>'),
    'mes-hide-upto': wrap('<path d="M12 9.5V2.5M8.8 5.5L12 2.5l3.2 3"/><path d="M3 15.5S6 11 12 11s9 4.5 9 4.5-3 4.5-9 4.5-9-4.5-9-4.5Z"/><circle cx="12" cy="15.5" r="2.2"/>'),
    'mes-unhide-upto': wrap('<path d="M12 9.5V2.5M8.8 5.5L12 2.5l3.2 3"/><path d="M3 15.5S6 11 12 11s9 4.5 9 4.5-3 4.5-9 4.5-9-4.5-9-4.5Z"/><circle cx="12" cy="15.5" r="2.2"/><path d="M4.5 22L19.5 9"/>'),
    // Feedback（意见箱）：一只带投信口的箱子，一张纸条正往口里塞
    feedback: wrap('<rect x="3.5" y="10" width="17" height="10.5" rx="1.8"/><path d="M8.5 13.5h7"/><path d="M9 13.5V4h6v9.5"/><path d="M11 7h2M11 9.5h2"/>'),
    // Prepreset：一张清单，两行各打了一个勾
    prepreset: wrap('<rect x="4" y="3.5" width="16" height="17" rx="2"/><path d="m7.5 9 1.5 1.5 2.8-2.8M14.5 9.5h2.5M7.5 15l1.5 1.5 2.8-2.8M14.5 15.5h2.5"/>'),
    // Alter：中间一道镜面，两边相对的半张脸
    alter: wrap('<path d="M12 3v18" stroke-dasharray="2.2 2.2"/><path d="M9 5.5a6.5 6.5 0 0 0 0 13M15 5.5a6.5 6.5 0 0 1 0 13"/><path d="M6.6 11h.01M17.4 11h.01" stroke-width="2.2"/>'),
    // 删除（Prepreset 条目左滑露出的按钮）：一只垃圾桶
    trash: wrap('<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10 10.5v5.5M14 10.5v5.5"/>'),
    // 锁屏的假指纹：几圈不闭合的弧
    fingerprint: wrap('<path d="M6.5 9.5a6 6 0 0 1 11 0"/><path d="M5 13a7 7 0 0 1 .3-2.2M19 13c0 3-.6 5.2-1.6 7"/><path d="M8.5 20c.6-1.3 1-3 1-5a2.5 2.5 0 0 1 5 0c0 2.4-.4 4.4-1.2 6"/><path d="M12 13v.5c0 2-.3 3.6-.9 5.2"/><path d="M8.5 11.5A4 4 0 0 1 15.5 11"/>'),
    back: wrap('<path d="M15 5l-7 7 7 7"/>'),
    // 拖动排序的把手（右侧面板的列表，src/ui/drag-sort.js）：两列三行六个点，和「⋯」同样的小圆点
    drag: wrap('<circle cx="9" cy="6" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="18" r="1.2"/>'),
    // Settings 菜单行右边的小箭头
    chevron: wrap('<path d="M9 5l7 7-7 7"/>'),
    // ── Chat 应用（2026-11-29）：名字都带 chat- 前缀，免得和别的应用加的图标撞名 ──
    'chat-plus': wrap('<path d="M12 5v14M5 12h14"/>'),
    'chat-more': wrap('<circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/>'),
    'chat-smile': wrap('<circle cx="12" cy="12" r="8.5"/><path d="M8.5 14.2c.9 1.3 2.1 2 3.5 2s2.6-.7 3.5-2"/><path d="M9.2 9.6h.01M14.8 9.6h.01" stroke-width="2.4"/>'),
    'chat-send': wrap('<path d="M4 12 20 4l-6.5 16-2.8-6.7z"/><path d="M10.7 13.3 20 4"/>'),
    'chat-stop': wrap('<rect x="7" y="7" width="10" height="10" rx="1.5"/>'),
    'chat-star': wrap('<path d="m12 4 2.4 5 5.4.7-4 3.7 1 5.4L12 16.2 7.2 18.8l1-5.4-4-3.7 5.4-.7z"/>'),
    'chat-regen': wrap('<path d="M19 12a7 7 0 1 1-2.1-5"/><path d="M19 4.5V8h-3.5"/>'),
    'chat-moments': wrap('<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5 9 12M20.5 12l-8.5-3M12 20.5l3-8.5M3.5 12l8.5 3"/>'),
    // 发图片（2026-11-29）：一张相片的框，里面一座小山和一个太阳
    'chat-image': wrap('<rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m4.5 17.5 5-4.5 3.5 3 2.5-2 4 3.5"/>'),
    // 「+」面板的转账：圆里一对方向相反的箭头（半径和表情一致）
    'chat-transfer': wrap('<circle cx="12" cy="12" r="8.5"/><path d="M7.5 10h9m-2.6-2.6 2.6 2.6-2.6 2.6M16.5 14h-9m2.6-2.6-2.6 2.6 2.6 2.6"/>'),
    // 「狐偷吃外卖」：从毛茸茸的弧线上冒出来的一只狐狸耳朵（尖、略向右倾，里面一道内轮廓和两根毛）。也是外卖卡片的默认图
    'chat-takeout': wrap('<path d="M4.8 17.3C4.6 11 8.5 5.8 13.3 3c.7-.4 1.4-.1 1.7.5 1.9 4.2 3.1 8.9 2.9 13.8"/><path d="M8.8 17.2c-.1-3.7 1.8-7 4.7-9.4 1.3 3 1.7 6.3 1.5 9.4"/><path d="M11 16.8c-.2-1.2-.2-2.2 0-3.2M13 16.8c.2-1.3.3-2.4.2-3.4"/><path d="M2 21.5c1.6-2.6 5-4.3 9.8-4.3s8.3 1.7 10.2 4.3"/>'),
    // 朋友圈的发帖按钮：一台相机
    'chat-camera': wrap('<path d="M4.5 8h3l1.5-2.5h6L16.5 8h3A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-8A1.5 1.5 0 0 1 4.5 8Z"/><circle cx="12" cy="13.4" r="3.4"/>'),
    // 日历（2026-11-30）：一页台历，上面两个挂环、中间一道横线、下面几个小方点
    'chat-calendar': wrap('<rect x="4" y="5.5" width="16" height="14.5" rx="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/><path d="M8 13.5h.01M12 13.5h.01M16 13.5h.01M8 16.8h.01M12 16.8h.01" stroke-width="2.2"/>'),
    // 重复（日历里重复的事项）：一个首尾相接的循环箭头
    'chat-repeat': wrap('<path d="M5 11a7 7 0 0 1 12-4.5L19 8"/><path d="M19 4v4h-4"/><path d="M19 13a7 7 0 0 1-12 4.5L5 16"/><path d="M5 20v-4h4"/>'),
    // 群聊匿名（2026-12-17）：一张遮住眼睛的面具（「+」面板里的那一格）
    'chat-anon': wrap('<path d="M3.5 9c2.6-1.5 5.4-2.2 8.5-2.2s5.9.7 8.5 2.2c0 4.6-2.4 7.8-5.3 7.8-1.5 0-2.3-1.5-3.2-1.5s-1.7 1.5-3.2 1.5C5.9 16.8 3.5 13.6 3.5 9Z"/><path d="M7.4 11.3c.9-.7 2.1-.7 3 0M13.6 11.3c.9-.7 2.1-.7 3 0"/>'),
    // 私聊「猜猜看」（2026-12-17）：一个对话气泡里一个问号（「+」面板里的那一格）
    'chat-guess': wrap('<path d="M5 4.5h14A1.5 1.5 0 0 1 20.5 6v9a1.5 1.5 0 0 1-1.5 1.5h-6.5L8 20v-3.5H5A1.5 1.5 0 0 1 3.5 15V6A1.5 1.5 0 0 1 5 4.5Z"/><path d="M9.8 8.6a2.3 2.3 0 1 1 3.1 2.1c-.6.3-.9.8-.9 1.4v.4"/><path d="M12 14.6h.01" stroke-width="2.2"/>'),
    // 私聊「书评」（2026-12-29）：一本摊开的书（「+」面板里的那一格）
    'chat-booknotes': wrap('<path d="M12 6.5C10 5 7.2 4.6 3.5 5v13c3.7-.4 6.5 0 8.5 1.5 2-1.5 4.8-1.9 8.5-1.5V5c-3.7-.4-6.5 0-8.5 1.5Z"/><path d="M12 6.5v13"/><path d="M6 9c1.3 0 2.5.2 3.5.6M6 12.5c1.3 0 2.5.2 3.5.6M18 9c-1.3 0-2.5.2-3.5.6M18 12.5c-1.3 0-2.5.2-3.5.6"/>'),
    // Alter「致 x 天后」（2027-01-02）：一张对折的卡片，封面半开着（「+」面板里的那一格）
    'chat-letter': wrap('<path d="M11 6.5h8A1.5 1.5 0 0 1 20.5 8v9.5A1.5 1.5 0 0 1 19 19h-8"/><path d="M11 6.5v12.5l-6.2 2A1 1 0 0 1 3.5 20V6.2a1.5 1.5 0 0 1 1-1.4L9.7 3A1 1 0 0 1 11 4z"/><path d="M14 11h3.5M14 14h3.5"/>'),
    'chat-person': wrap('<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c.6-3.6 3.4-6 7-6s6.4 2.4 7 6"/>'),
    // ── Music 应用（2026-11-29）：名字都带 mu- 前缀 ──
    'mu-play': wrap('<path d="M8 5.5v13l11-6.5z" fill="currentColor"/>'),
    'mu-pause': wrap('<path d="M8 5.5v13M16 5.5v13" stroke-width="3"/>'),
    'mu-next': wrap('<path d="M6 6v12l9-6z" fill="currentColor"/><path d="M18 6v12"/>'),
    'mu-prev': wrap('<path d="M18 6v12l-9-6z" fill="currentColor"/><path d="M6 6v12"/>'),
    'mu-seq': wrap('<path d="M4 8h13l-3-3M20 16H7l3 3"/>'),
    'mu-one': wrap('<path d="M4 12a6 6 0 0 1 6-6h8l-3-3M20 12a6 6 0 0 1-6 6H6l3 3"/><path d="M11.2 10.2 12.8 9v6"/>'),
    'mu-shuffle': wrap('<path d="M4 7h3c5 0 5 10 10 10h3M4 17h3c1.6 0 2.7-.9 3.6-2M13.4 9C14.3 7.9 15.4 7 17 7h3M17.5 4.5 20 7l-2.5 2.5M17.5 14.5 20 17l-2.5 2.5"/>'),
    'mu-add': wrap('<path d="M12 5v14M5 12h14"/>'),
    'mu-up': wrap('<path d="M6 14l6-6 6 6"/>'),
    'mu-down': wrap('<path d="M6 10l6 6 6-6"/>'),
    'mu-vol': wrap('<path d="M4 10v4h3.5L12 18V6L7.5 10z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>'),
    // 没有封面时的默认图形：一张唱片
    'mu-disc': wrap('<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.6"/><path d="M12 6.2a5.8 5.8 0 0 1 5.8 5.8"/>'),
};

/** 取一个图标，返回装着它的 <span class="ph-ico">（调用方再往里 / 往外挂） */
/** 图标的 SVG 字符串（常量，见文件头）；不存在 = 空串 */
export const iconSvg = name => ICONS[name] ?? '';

const iconTemplates = new Map();   // 图标名 → 装好 SVG 的 span（个数以 ICONS 为限）：每次克隆它，不用每个图标都让浏览器解析一遍字符串
export function icon(name) {
    let t = iconTemplates.get(name);
    if (!t) {
        t = document.createElement('span');
        t.className = 'ph-ico';
        t.innerHTML = ICONS[name] ?? '';   // 常量字符串，见文件头
        if (name in ICONS) iconTemplates.set(name, t);
    }
    return t.cloneNode(true);
}

/** 状态栏的信号：四格，四格都亮 = 在线；没信号时 CSS 把格子压暗、显示斜线（由 .ph-sig 上的 data-online 控制） */
export const SIGNAL_SVG = `<svg viewBox="0 0 18 12" width="18" height="12" aria-hidden="true" focusable="false"><g fill="currentColor"><rect class="b" x="0" y="8" width="3" height="4" rx=".6"/><rect class="b" x="5" y="5.5" width="3" height="6.5" rx=".6"/><rect class="b" x="10" y="3" width="3" height="9" rx=".6"/><rect class="b" x="15" y="0" width="3" height="12" rx=".6"/></g><path class="slash" d="M1 11.5 17 .5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;

/** 状态栏的电池：外框 + 电量块（宽度由 CSS 变量 --lvl 控制）+ 正极小头 */
export const BATTERY_SVG = `<svg viewBox="0 0 26 12" width="26" height="12" aria-hidden="true" focusable="false"><rect x=".7" y=".7" width="21.6" height="10.6" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.2"/><rect class="lvl" x="2.4" y="2.4" height="7.2" rx="1.2" fill="currentColor"/><rect x="23.6" y="3.8" width="1.8" height="4.4" rx=".8" fill="currentColor"/></svg>`;
