// 更新日志文件（项目根 changelog.md）的解析。纯函数，不碰 DOM、不取文件（取文件在 ui/changelog-ui.js）。
// 格式（用户每次发版手写，所以越傻瓜越好）：
//   "## 标题"  → 一个日期块（约定写 2026.12.15，但不强求格式，标题原样显示）
//   标题下每个非空行 → 一条内容（纯文字）
//   "//" 开头的行 → 注释，不显示；第一个标题之前的内容不显示；空行忽略
// 契约见 types.js「补记：更新日志」。

export const CHANGELOG_MAX_CHARS = 200 * 1024;   // 输入先截到 200 KB：文件是自己写的，但别让坏文件拖慢页面
export const CHANGELOG_MAX_LINES = 5000;
export const CHANGELOG_MAX_LINE_LEN = 2000;

/**
 * @param {unknown} text
 * @returns {Array<{date: string, lines: string[]}>} 按标题字符串从大到小；同名标题合并（保持文件里的先后）；没有内容行的标题丢掉。坏输入返回 []，不抛错。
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
        if (cur) cur.push(line.slice(0, CHANGELOG_MAX_LINE_LEN));
    }
    return [...groups].filter(([, lines]) => lines.length)
        .map(([date, lines]) => ({ date, lines }))
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));   // 按字符串（不是本地化排序），结果可预期
}
