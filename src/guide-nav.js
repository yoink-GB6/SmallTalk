// 说明书卡的「带路按钮」（2026-12-09）：说明书卡（guide-card.js 的标识）的消息里的带路标记，显示时变成一个按钮，用户点了页面才走到那里。
// 纯逻辑：目的地名单、解析、显示时用的替换规则；怎么走在 ui/guide-nav.js。
//
// 两种写法：
//   - `[带路:代号]`：【单独一行】才认，按钮上写「带我去 → 接口页」（模型回复里用：没有上下文，按钮自己要说清去哪）；
//   - `[带路:代号|跳转]`：短字写法，【在哪都认】（开场白的版面里，步骤那一行右边的小按钮），按钮上只写短字；
//     短字只能是 GUIDE_SHORT_LABELS 里的固定词，读屏 / 悬停提示（aria-label / title）写全「跳转到接口页」。
//     为什么短字写法不要求单独一行：卡自带的显示正则先把整条开场白排成一个版面（一行 HTML），标记留在版面里，这里再把它换成按钮。
//
// 为什么不做成卡里的一条正则：正则能被任何卡复制走，而按钮会让页面自己跳转——只该对这张自带的卡开放。
// 所以它是显示管线里的一步（ui/pipeline.js displayScripts）：当前卡是说明书卡时，在卡的显示正则【之后】再跑这里给的内置替换规则，
// 只作用于 AI 输出（开场白和模型回复），只改显示：原文、发给模型的历史、搜索、编辑都还是原样的标记。
// 走的是和显示正则同一套机制（highlight.js displayMap 记得替换出来的字不属于原文），所以划线照旧能对回原文的位置；按钮上的字不能划。
//
// 安全：按钮的字、data-go、aria-label 的值都只来自下面的固定名单（名单外的代号 / 短字 = 原样显示那段字）；不把模型输出的任何内容拼进 HTML / 属性。
// 点了只导航：不填表、不改设置、不读 key、不发请求、不写存储。

/**
 * 目的地名单：代号 → {label: 按钮上「带我去 → 」后面的字 / 「跳转到」后面的字, go: 怎么去（ui/guide-nav.js 照着做）}。
 * go 的几种：{settings: Settings 里某一页里的元素选择器}、{app: 手机应用 id, focus?: 进去后把焦点放到的按钮, press?: 进去后替用户点一下的页签（只能是切页的按钮）}、{tab: 右侧面板页签}。
 */
export const GUIDE_DESTS = Object.freeze({
    '接口': { label: '接口页', go: { settings: '#tab-provider' } },
    '备份': { label: '备份页', go: { settings: '.ph-set-page[data-page="backup"]' } },
    '风格': { label: '样式页', go: { settings: '.ph-set-page[data-page="style"]' } },   // 代号不改（卡里写的是它）；「锁屏壁纸」「桌面」「风格」三页 2026-12-14 合成了「样式」一页
    '样式': { label: '样式页', go: { settings: '.ph-set-page[data-page="style"]' } },   // 和「风格」同一个去处；「风格」是旧名，留着（老存档的历史回复里写的是它）
    '关于': { label: '关于 Juttu', go: { settings: '.ph-set-page[data-page="about"]' } },
    '导入': { label: 'Meetup 的导入', go: { app: 'meetup', focus: '[data-fk="import-card"]' } },
    '写卡': { label: 'Meetup 的写卡', go: { app: 'meetup', focus: '[data-fk="card-writer"]' } },
    'meetup': { label: 'Meetup', go: { app: 'meetup' } },   // 小写是说明书定稿里的写法
    '聊天': { label: '手机 Chat', go: { app: 'chat' } },
    '朋友圈': { label: '朋友圈（Moments）', go: { app: 'chat', press: '[data-fk="chat-tab-moments"]' } },
    'Reading': { label: 'Reading', go: { app: 'reading' } },
    'Music': { label: 'Music', go: { app: 'music' } },
    'Clippings': { label: 'Clippings', go: { app: 'clippings' } },
    'Prepreset': { label: 'Prepreset', go: { app: 'prepreset' } },
    'Feedback': { label: 'Feedback', go: { app: 'feedback' } },
    '预设': { label: '预设页（选模型）', go: { tab: 'preset' } },
    '人设': { label: '人设页', go: { tab: 'persona' } },
    '世界书': { label: '世界书页', go: { tab: 'world' } },
    '卡设': { label: '卡设页', go: { tab: 'cardinfo' } },
    '正则': { label: '正则页', go: { tab: 'regex' } },
    '拼装': { label: '拼装页', go: { tab: 'prompt' } },
    '记忆': { label: '记忆页', go: { tab: 'memory' } },
});

/** 短字写法 `[带路:代号|短字]` 允许的短字（只有这几个固定词能进按钮） */
export const GUIDE_SHORT_LABELS = Object.freeze(['跳转']);

/** 按钮上的字：给了合法短字就用短字，否则「带我去 → 名字」 */
export const guideButtonText = (code, short = null) => isGuideShort(short) ? short : `带我去 → ${GUIDE_DESTS[code].label}`;
/** 读屏 / 悬停提示：总是写全去哪 */
export const guideButtonTitle = code => `跳转到${GUIDE_DESTS[code].label}`;

/** 名单里有没有这个代号（只认自己的键，不认 toString 之类继承来的） */
export const isGuideDest = code => typeof code === 'string' && Object.hasOwn(GUIDE_DESTS, code);
export const isGuideShort = s => typeof s === 'string' && GUIDE_SHORT_LABELS.includes(s);

/**
 * 一行文字是不是（长字写法的）带路标记：整行（去掉首尾空白）正好是 `[带路:代号]`（冒号全角半角都认）、代号在名单里 → 代号；否则 null。
 * 同一行有别的字、代号不在名单里，都不认。
 */
export function parseGuideLine(line) {
    const m = /^\s*\[带路[:：]\s*([^\]\n|]{1,16}?)\s*\]\s*$/.exec(String(line ?? ''));
    return m && isGuideDest(m[1]) ? m[1] : null;
}

/**
 * 一段文字里所有短字写法的标记：[{code, short}]（代号和短字都在名单里的才算）。
 */
export function parseGuideShort(text) {
    const out = [];
    for (const m of String(text ?? '').matchAll(/\[带路[:：]\s*([^\]\n|]{1,16}?)\s*\|\s*([^\]\n]{1,8}?)\s*\]/g)) {
        if (isGuideDest(m[1]) && isGuideShort(m[2])) out.push({ code: m[1], short: m[2] });
    }
    return out;
}

/** 按钮的 HTML：只用名单里的字（代号、label、短字都是上面写死的常量，不含 < > " &） */
const buttonHtml = (code, short = null) => `<button type="button" data-fk="guide-go" data-go="${code}"${short ? ` data-short="${short}"` : ''}`
    + ` aria-label="${guideButtonTitle(code)}" title="${guideButtonTitle(code)}">${guideButtonText(code, short)}</button>`;

const baseScript = (id, name, findRegex, replaceString) => ({
    id, scriptName: name, findRegex, replaceString, trimStrings: [], placement: [2], disabled: false,
    markdownOnly: true, promptOnly: false, runOnEdit: false, substituteRegex: 0, minDepth: null, maxDepth: null,
    origin: 'guide',   // 不属于全局 / 预设 / 卡的任何一组（「正则」页不列它，导出也碰不到它）
});

// ───────────────────────────── 翻页按钮（2026-12-10，说明书改成 7 页的开场白） ─────────────────────────────
// `[翻页:页码|按钮上的字]`：显示成主页面上的按钮，点了 = 把第 0 楼原地换成第「页码」个开场白（和第 0 楼的 ◀ ▶ 同一个 chat.js setGreetingAt）。
// 只对说明书卡生效（同带路，经 ui/pipeline.js displayScripts）；页码必须是 1…这张卡的开场白页数（替换规则按页数现做，越界 / 不是数字 = 原样文字）；
// 按钮上的字 1–12 个字，不能有 < > & " ' \ | ]（替换时就不认），画完再按 data-label 用 textContent 写一遍（ui/guide-nav.js decorateGuideButtons）。

/** 按钮上的字允许的样子（替换规则和收尾都用它） */
export const GUIDE_PAGE_LABEL_RE = /^[^\]\n<>|&"'\\]{1,12}$/;
export const isGuidePageLabel = s => typeof s === 'string' && GUIDE_PAGE_LABEL_RE.test(s) && s.trim() === s && s.length > 0;

/**
 * 一段文字里的翻页标记：[{page, label}]（页码在 1…count、字合法的才算）。测试和卡文件的自检用。
 */
export function parseGuidePages(text, count) {
    const out = [];
    for (const m of String(text ?? '').matchAll(/\[翻页[:：]\s*(\d{1,3})\s*\|\s*([^\]\n]{1,24}?)\s*\]/g)) {
        const page = Number(m[1]);
        if (Number.isInteger(page) && page >= 1 && page <= count && isGuidePageLabel(m[2])) out.push({ page, label: m[2] });
    }
    return out;
}

const pageScripts = new Map();
/**
 * 翻页标记的替换规则（一条），按这张卡的开场白页数现做并缓存。页数 < 2 时没有（翻不了页）。
 * @param {number} count
 * @returns {import('./types.js').RegexScript|null}
 */
export function guidePageScript(count) {
    if (!Number.isInteger(count) || count < 2 || count > 99) return null;
    if (pageScripts.has(count)) return pageScripts.get(count);
    const pages = Array.from({ length: count }, (_, i) => i + 1).join('|');
    const s = baseScript(`smalltalk-guide-page-${count}`, '翻页',
        `/\\[翻页[:：][ \\t]*(${pages})(?!\\d)[ \\t]*\\|[ \\t]*([^\\]\\n<>|&"'\\\\]{1,12}?)[ \\t]*\\]/g`,
        '<button type="button" data-fk="guide-page" data-page="$1" data-label="$2" aria-label="翻到第 $1 页：$2" title="翻到第 $1 页：$2">$2</button>');
    pageScripts.set(count, s);
    return s;
}

let scripts = null;
/**
 * 显示时追加的内置替换规则（RegexScript 的形状，交给和显示正则同一个 runRegexScripts / displayMap）。只建一次。
 *   - 每个代号 × 每个短字一条：短字写法，哪里都认；
 *   - 每个代号一条：长字写法，整行匹配（m 标志），行首缩进原样留下（$1）。
 * @returns {import('./types.js').RegexScript[]}
 */
export function guideNavScripts() {
    if (scripts) return scripts;
    scripts = [];
    for (const code of Object.keys(GUIDE_DESTS)) {
        for (const short of GUIDE_SHORT_LABELS) {
            scripts.push(baseScript(`smalltalk-guide-nav-${code}-${short}`, `带路：${code}（${short}）`,
                `/\\[带路[:：][ \\t]*${code}[ \\t]*\\|[ \\t]*${short}[ \\t]*\\]/g`, buttonHtml(code, short)));
        }
        // 「行首」也认紧跟在 </span> 后面的：说明书内容页的步骤行被卡的正则包成了一个块（吃掉了它后面的换行），下一行的标记就接在 </span> 后面
        scripts.push(baseScript(`smalltalk-guide-nav-${code}`, `带路：${code}`,
            `/(?:^|(?<=<\\/span>))([ \\t]*)\\[带路[:：][ \\t]*${code}[ \\t]*\\][ \\t]*$/gm`, '$1' + buttonHtml(code)));
    }
    return scripts;
}
