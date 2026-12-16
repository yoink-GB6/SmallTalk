// 各处都要用的几个小函数，收在一处（原来每个文件自己抄一份，2026-12-17 整理）。
// 纯函数、不导入任何模块（依赖图的叶子），浏览器和 Node 里都能用。
// 注意：script-stub.js / frame-stub.js（靠 toString() 内联进沙箱 iframe）里同名的函数不能 import 这里，那两份留在原处。

/** 补成两位：5 → '05'、12 → '12'（日期 / 时间拼文件名、显示用）。不夹范围：三位数原样，负数 → '-5'，非数字 → 'NaN' / 'undefined' 等原样转成字符串 */
export const pad2 = n => String(n).padStart(2, '0');

/** 把用户输入变成「按字面匹配」的正则源码：所有正则特殊字符加反斜杠（含 / 和 -，和酒馆 utils.js escapeRegex 同一套字符） */
export function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
}

/** JSON 深拷贝（只带 JSON 能表示的东西）；undefined 原样返回（JSON.stringify(undefined) 不是字符串，直接拷会抛错） */
export const cloneJson = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
