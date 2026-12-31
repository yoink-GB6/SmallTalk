// 文风参考（types.js「补记：文风参考（开场白占位条目）」）：把第 0 楼（开场白）变成一块「只参考文风」的文字。纯函数，Node 里可测。
//
// 为什么要有它：模型的文风很大程度跟着历史里现成的回复走，开场白是卡作者写的那份样板。聊长了它会被折叠进记忆、被上限丢掉或被用户隐藏，
// 文风就慢慢跑了。这时把它的正文单独放回来，并写明不是剧情。酒馆没有这个功能（有意不同）；酒馆遇到这个标识会跳过，导出回去无害。
//
// 什么时候发、放在哪、预算怎么留在 assemble.js；取哪一楼在 ui/pipeline.js。
//
// 【必须线性时间】开场白是卡作者写的，多长多怪都可能，而且每次拼装都要跑一遍。所以是一趟从左往右的扫描：
//   找不到结尾的查找至多扫到底一次（扫到底就直接收尾，或者记住「后面没有了」不再找），不用会回溯的正则。

/** 占位条目的标识（预设 prompt_order 里就写它） */
export const STYLE_REF_ID = 'smalltalkStyleRef';
/** 占位条目的定义：预设里没有时用这份 */
export const STYLE_REF_PROMPT = Object.freeze({ identifier: STYLE_REF_ID, name: '文风参考（开场白）', system_prompt: true, role: 'system', marker: true });
/** 包装的第一句（用户要求一定写清：这不是剧情，只是参考行文风格） */
export const STYLE_REF_HEAD = '以下是这段对话的开场白，只用来参考行文风格（人称、语气、篇幅、排版），不是当前剧情，不要复述、不要接着它往下写：';
/** 最多处理多少字，超出的截掉 */
export const STYLE_REF_MAX_IN = 100000;
/** 设了上下文上限时，文风块最多占「留给聊天记录的预算」的多少（没有它时那一份预算为基数），超过就不发（assemble.js J 步） */
export const STYLE_REF_MAX_SHARE = 0.25;

// ───────────────────────────── 预设顺序表里的位置 ─────────────────────────────

/**
 * 顺序表里没有它的记录时，它该在第几个（= 插在「聊天记录」正前面）。拼装和预设页都用这一个，两边一定一致。
 * @param {{identifier: string, enabled: boolean}[]} order
 * @returns {{at: number, enabled: boolean}|null}  null = 有自己的记录，或者没有「聊天记录」可跟；聊天记录关着时它也算关着
 */
export function virtualStyleRef(order) {
    if (order.some(o => o?.identifier === STYLE_REF_ID)) return null;
    const at = order.findIndex(o => o?.identifier === 'chatHistory');
    return at < 0 ? null : { at, enabled: Boolean(order[at].enabled) };
}

// ───────────────────────────── 去 HTML ─────────────────────────────

// 整段删掉的（连里面的字）。svg 是画，里面没有正文；updatevariable 是 MVU 的变量更新块
const DROP_WHOLE = new Set(['style', 'script', 'svg', 'updatevariable']);
const DROP_CLOSE = Object.fromEntries([...DROP_WHOLE].map(n => [n, new RegExp(`</${n}\\s*>`, 'gi')]));
// 去掉标签、留里面的字。块级的换成换行、单元格换成空格，不然 <p>甲</p><p>乙</p> 会粘成「甲乙」
const BLOCK_TAGS = new Set(('address article aside blockquote body br caption center dd details dialog div dl dt fieldset figcaption figure footer form '
    + 'h1 h2 h3 h4 h5 h6 head header hr html legend li main menu nav ol optgroup option p pre section summary table tbody tfoot thead title tr ul').split(' '));
const INLINE_TAGS = new Set(('a abbr acronym area audio b base bdi bdo big button canvas cite code col colgroup data datalist del dfn em embed font i iframe img '
    + 'input ins kbd label link map mark marquee meta meter noscript object output param picture progress q rp rt ruby s samp select slot small source span '
    + 'strike strong sub sup td template textarea th time track tt u var video wbr').split(' '));
const CELL_TAGS = new Set(['td', 'th']);

const TAG_NAME = /[a-zA-Z][a-zA-Z0-9_:-]*/y;

/** 代码围栏里是整份 HTML（前端卡）吗：标了 html，或者内容像一份网页（和 render.js 认前端卡的那三个记号一样） */
const isHtmlFence = (lang, body) => /^x?html?$/i.test(lang) || ['html>', '<head>', '<body'].some(s => body.includes(s));

/** 装着整份 HTML 的代码围栏整段去掉；别的围栏原样留着。没闭合的围栏算到末尾 */
function dropHtmlFences(text) {
    if (!text.includes('```') && !text.includes('~~~')) return text;
    const lines = text.split('\n'), out = [];
    for (let i = 0; i < lines.length; i++) {
        const open = lines[i].trim();
        const mark = open.startsWith('```') ? '`' : open.startsWith('~~~') ? '~' : '';
        let n = 0;
        while (mark && open[n] === mark) n++;
        const lang = open.slice(n).trim();
        if (!mark || lang.includes('`')) { out.push(lines[i]); continue; }   // 一行里的 ```代码``` 不是围栏
        let end = i + 1;
        for (; end < lines.length; end++) {
            const s = lines[end].trim();
            if (s.length >= n && s[0] === mark && s === mark.repeat(s.length)) break;
        }
        const body = lines.slice(i + 1, end).join('\n');
        if (!isHtmlFence(lang.split(/\s/)[0], body)) for (let k = i; k <= end && k < lines.length; k++) out.push(lines[k]);
        i = end;
    }
    return out.join('\n');
}

/**
 * 去 HTML（规则见 types.js）。不是标准 HTML 的短标记（<status_panel> 这类等正则渲染的）原样留着。
 * @param {string} input
 */
export function stripHtml(input) {
    const text = dropHtmlFences(String(input ?? '').slice(0, STYLE_REF_MAX_IN).replace(/\r/g, ''));
    let out = '', last = 0, i = 0;
    let quotesOk = true;     // false = 已经有一个标签的引号到最后都没闭合：以后不再认引号，直接找下一个 >
    /** 从 p 起找标签的结尾 >（引号里的不算），返回它后面的位置；没有 = -1 */
    const tagEnd = p => {
        if (quotesOk) {
            let quote = '';
            for (let k = p; k < text.length; k++) {
                const c = text[k];
                if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if (c === '>') return k + 1;
            }
            quotesOk = false;
        }
        return text.indexOf('>', p) + 1 || -1;
    };
    while ((i = text.indexOf('<', i)) >= 0) {
        let end, put = '';
        if (text.startsWith('<!--', i)) {
            const j = text.indexOf('-->', i + 4);
            end = j < 0 ? text.length : j + 3;                  // 没闭合的注释：浏览器也是吞到末尾
        } else {
            const close = text[i + 1] === '/';
            const doctype = text[i + 1] === '!';                // <!DOCTYPE …>
            TAG_NAME.lastIndex = i + (close || doctype ? 2 : 1);
            const name = TAG_NAME.exec(text)?.[0].toLowerCase();
            const after = name ? text[TAG_NAME.lastIndex] : undefined;
            const placeholder = name === 'statusplaceholderimpl';
            const whole = DROP_WHOLE.has(name), block = BLOCK_TAGS.has(name);
            const known = doctype ? name === 'doctype' : whole || block || placeholder || INLINE_TAGS.has(name);
            if (!known || after === undefined || !/[\s/>]/.test(after)) { i++; continue; }
            end = tagEnd(TAG_NAME.lastIndex);
            if (end < 0) break;                                 // 后面再没有 >，也就再没有完整的标签
            if (whole && !close && text[end - 2] !== '/') {
                const re = DROP_CLOSE[name];
                re.lastIndex = end;
                end = re.exec(text) ? re.lastIndex : text.length;
            }
            put = block ? '\n' : CELL_TAGS.has(name) ? ' ' : '';
        }
        out += text.slice(last, i) + put;
        last = i = end;
    }
    return tidy(out + text.slice(last));
}

/** 行尾空白去掉，连着的空行收成一个，两头不留 */
function tidy(text) {
    const out = [];
    for (const line of text.split('\n')) {
        const l = line.trimEnd();
        if (l || out.at(-1)) out.push(l);
    }
    return out.join('\n').trim();
}

// ───────────────────────────── 整块 ─────────────────────────────

/**
 * 第 0 楼的文字（已经去掉开头思考）→ 包装好的整块；处理完没有内容 = ''（不发）。
 * @param {string} text
 * @param {{substitute?: (t: string) => string, stripTemplates?: (t: string) => string}} [o]  宏替换、去 <% %> 模板块
 */
export function buildStyleRef(text, { substitute = t => t, stripTemplates = t => t } = {}) {
    const body = tidy(stripTemplates(substitute(stripHtml(text))));
    return body ? `${STYLE_REF_HEAD}\n<文风参考>\n${body}\n</文风参考>` : '';
}
