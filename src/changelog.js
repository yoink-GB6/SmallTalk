// 更新日志文件（项目根 changelog.md）的解析。纯函数，不碰 DOM、不取文件（取文件在 ui/changelog-ui.js）。
// 格式（用户每次发版手写，所以越傻瓜越好）：
//   "## 标题"  → 一个日期块（约定写 2026.12.15，但不强求格式，标题原样显示）
//   标题下每个非空行 → 一条内容（纯文字）；标题下面什么都没有 → 一条「不告诉你」（blank: true）
//   "//" 开头的行 → 注释，不显示；第一个标题之前的内容不显示；空行忽略
//   聊天气泡：">" 开头的行 = 左边的气泡（对方说的），"<" 开头的行 = 右边的气泡（自己说的），符号后的空格可有可无。
//     符号后面第一个冒号（全角、半角都认）之前是名字、之后是话，两边去空白；没有冒号、或冒号前是空的 = 没有名字，整段都是话；话是空的整行忽略。
// 解析结果里 lines 的每一项：普通条目是字符串；气泡是 {text: string, side: 'left'|'right', name?: string}（没有名字就没有 name 字段）。
// 契约见 types.js「补记：更新日志」。

export const BLANK_TEXT = '不告诉你';   // 用户定的文案，一字不改：标题下留空、或整份日志取不到时都显示它（只此一处定义）
export const CHANGELOG_MAX_CHARS = 200 * 1024;   // 输入先截到 200 KB：文件是自己写的，但别让坏文件拖慢页面
export const CHANGELOG_MAX_LINES = 5000;
export const CHANGELOG_MAX_LINE_LEN = 2000;

/** 一个内容行（已去两边空白、已截长）→ 字符串 / 气泡对象 / null（气泡但没有话，整行不要） */
function parseLine(line) {
    const side = line[0] === '>' ? 'left' : line[0] === '<' ? 'right' : null;
    if (!side) return line;
    const rest = line.slice(1).trim();
    const colon = rest.search(/[:：]/);
    const name = colon > 0 ? rest.slice(0, colon).trim() : '';
    const text = name ? rest.slice(colon + 1).trim() : rest;
    if (!text) return null;
    return name ? { text, side, name } : { text, side };
}

/**
 * @param {unknown} text
 * @returns {Array<{date: string, lines: Array<string | {text: string, side: 'left'|'right', name?: string}>, blank?: true}>} 按标题字符串从大到小；同名标题合并（保持文件里的先后）；没有内容行的标题 = {date, lines: [], blank: true}（显示成「不告诉你」）。坏输入返回 []，不抛错。
 */
export function parseChangelog(text) {
    if (typeof text !== 'string') return [];
    const rows = text.slice(0, CHANGELOG_MAX_CHARS).split(/\r\n|\r|\n/).slice(0, CHANGELOG_MAX_LINES);
    const groups = new Map();   // 标题 → 内容行（Map 保持插入顺序，同名标题自然合并到第一次出现的位置）
    let cur = null;             // 第一个标题之前为 null：内容不显示
    for (const raw of rows) {
        const line = raw.trim();
        if (!line || line.startsWith('//')) continue;
        if (line.startsWith('## ') || line === '##') {
            const date = line.slice(2).trim().slice(0, CHANGELOG_MAX_LINE_LEN);
            cur = date ? (groups.get(date) ?? groups.set(date, []).get(date)) : null;   // 空标题：它下面的内容当作没有标题，丢掉
            continue;
        }
        if (!cur) continue;
        const item = parseLine(line.slice(0, CHANGELOG_MAX_LINE_LEN));
        if (item) cur.push(item);
    }
    // 没有内容行的标题不丢：留空 = 一条「不告诉你」（lines 为空、blank: true，文案由界面用 BLANK_TEXT 填）
    return [...groups]
        .map(([date, lines]) => lines.length ? { date, lines } : { date, lines: [], blank: true })
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));   // 按字符串（不是本地化排序），结果可预期
}
