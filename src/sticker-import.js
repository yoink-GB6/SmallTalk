// 表情包库：从别人分享的「名字 + 图片网址」列表导入（.json / .txt / .docx）的解析（纯函数，不碰 DOM，Node 里可单测）。
// 入库在界面层（src/ui/phone/chat/me-stickers.js）；这里只把文件变成 [{name, url}]。
//
// 为什么要自己切：别人的列表常常是「哭倒:https://…/a.gif跳舞:https://…/b.gif」这样连着写（docx 里尤其，没有换行也没有空格），
// 所以网址在哪结束不能只看空白——遇到空白 / 中文 / 图片扩展名（带不带 ?查询串）就结束，下一个名字从那里开始。

import { cleanStickerName, cleanFolderName } from './phone-data.js';
import { openZip, readEntry } from './zip.js';

/** 一次最多导入多少条（超出的截掉，结果里说明） */
export const IMPORT_MAX = 300;
/** docx 里 word/document.xml 解压后最大字节数 */
const DOCX_XML_MAX = 20 * 1024 * 1024;
const OWN_FORMAT = 'smalltalk-stickers';

const EXT = /\.(?:gif|png|jpe?g|webp)(?:\?[A-Za-z0-9_%&=.\-+~!*'(),;:@/$]*)?/i;

/** 网址里不可能出现的字符：空白、非 ASCII（中文、全角标点）、引号、尖括号、反引号、竖线、反斜杠、花括号 */
const isStop = ch => {
    const c = ch.charCodeAt(0);
    return c <= 0x20 || c > 0x7e || '<>"\'`|\\{}^[]'.includes(ch);
};

/** 从 start（指向 http:// 的 h）起量出这个网址的结尾（不含）。 */
function urlEnd(text, start) {
    let i = start;
    while (i < text.length && !isStop(text[i])) i++;
    const raw = text.slice(start, i);
    // 找第一个图片扩展名（必须在主机名之后：跳过 "http(s)://" 和第一个 "/" 之前的点，免得 i.gif.example.com 之类被截断）
    const afterHost = raw.indexOf('/', raw.indexOf('//') + 2);
    if (afterHost >= 0) {
        const m = EXT.exec(raw.slice(afterHost));
        if (m) return start + afterHost + m.index + m[0].length;
    }
    return i;
}

const SEP_EDGE = /^[\s,，、;；。.]+|[\s,，、;；。]+$/g;

/**
 * 从一段文字里取出所有「名字 + 网址」。同一批里网址重复的只留第一个；空名字的丢掉。
 * @param {string} text
 * @returns {{name: string, url: string}[]}  未截断数量（调用方截 IMPORT_MAX）
 */
export function extractPairs(text) {
    const s = String(text ?? '');
    const out = [], seen = new Set();
    const re = /https?:\/\//gi;
    let prevEnd = 0, m;
    while ((m = re.exec(s))) {
        if (m.index < prevEnd) continue;
        const end = urlEnd(s, m.index);
        const url = s.slice(m.index, end);
        let seg = s.slice(prevEnd, m.index);
        prevEnd = end;
        re.lastIndex = end;
        // 名字 = 上一个网址结束处到这个冒号之间；段里有换行时只取最后一行（前面的多半是标题 / 说明）
        seg = seg.replace(/\s+$/, '').replace(/[:：]\s*$/, '');
        const lines = seg.split(/[\r\n]+/).map(x => x.trim()).filter(Boolean);
        seg = (lines[lines.length - 1] ?? '').replace(SEP_EDGE, '');
        const name = cleanStickerName(seg);
        if (!name || url.length <= 'https://'.length) continue;
        if (seen.has(url)) continue;
        seen.add(url);
        out.push({ name, url });
    }
    return out;
}

const NAME_KEYS = ['name', 'title', 'label', 'keyword', 'text', '名字', '名称'];
const URL_KEYS = ['url', 'src', 'link', 'image', 'img', 'imageUrl', 'image_url', 'href', 'pic', '网址', '链接', '图片'];
/** data:image/ 开头的「网址」（我们自己导出的、本机上传没有网址的表情用它）：直接解码，不走网络 */
export const DATA_IMG = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const isHttp = v => typeof v === 'string' && (/^https?:\/\/\S+$/i.test(v.trim()) || DATA_IMG.test(v.trim()));

/** 在任意 JSON 里找成对的 name + url、{名字: 网址} 映射，以及字符串里写成「名字:网址」的文本 */
function pairsFromJson(node, depth = 0, out = []) {
    if (depth > 8 || out.length > IMPORT_MAX * 20) return out;
    if (typeof node === 'string') { out.push(...extractPairs(node)); return out; }
    if (Array.isArray(node)) { for (const x of node) pairsFromJson(x, depth + 1, out); return out; }
    if (!node || typeof node !== 'object') return out;
    const nk = NAME_KEYS.find(k => typeof node[k] === 'string' && node[k].trim());
    const uk = URL_KEYS.find(k => isHttp(node[k]));
    if (nk && uk) { out.push({ name: cleanStickerName(node[nk]), url: node[uk].trim() }); return out; }
    for (const [k, v] of Object.entries(node)) {
        if (isHttp(v)) out.push({ name: cleanStickerName(k), url: v.trim() });
        else pairsFromJson(v, depth + 1, out);
    }
    return out;
}

/** categories[]：每项 {name, content}，content 是「名字:网址」文本，或 [{name, url}] 数组（我们自己导出的，data URL 不能走文本切分） */
function pairsFromCategories(cats, emptyFolder) {
    const out = [];
    for (const c of cats) {
        if (!c || typeof c !== 'object') continue;
        const folder = cleanFolderName(c.name) ?? emptyFolder;   // 空名分类：套文件名（自家导出的文件传 undefined = 仍是未分组）
        const got = typeof c.content === 'string' ? extractPairs(c.content) : pairsFromJson(c.content);
        for (const p of got) out.push(folder ? { ...p, folder } : p);
    }
    return out;
}

/** 去重（按网址）、丢空名字、截到 IMPORT_MAX */
function finish(pairs) {
    const seen = new Set(), items = [];
    for (const p of pairs) {
        if (!p.name || !isHttp(p.url) || seen.has(p.url)) continue;
        seen.add(p.url);
        items.push(p.folder ? { name: p.name, url: p.url, folder: p.folder } : { name: p.name, url: p.url });
    }
    const truncated = Math.max(0, items.length - IMPORT_MAX);
    return { items: items.slice(0, IMPORT_MAX), truncated };
}

/** 导入文件名 → 文件夹名：去掉扩展名，过 cleanFolderName（清洗后为空 = undefined = 不分组）。 */
export function folderFromFileName(fileName) {
    const base = String(fileName ?? '').replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, '');
    return cleanFolderName(base);
}

/**
 * 解析一段文件文字（JSON 或纯文本）。永远不抛错。
 * 文件夹的决定：条目自带分类名的用分类名；没有分类信息的（纯文本 / 无 categories 的 JSON / 空名分类）用文件名当文件夹；
 * 只有我们自己导出的文件（type 'smalltalk-sticker-library'）里的空名分类仍是「未分组」，保证导出再导入原样往返。
 * @param {string} text
 * @param {string} [fileName]  导入的文件名（不给 = 不套文件名）
 * @returns {{kind: 'own'|'list', items: {name: string, url: string}[], truncated: number, note: string, error?: string}}
 *   kind 'own' = 我们自己导出的格式（交回原来的导入路）；truncated = 因超过上限被截掉的条数；error 有值 = 没找到可导入的
 */
export function parseStickerText(text, fileName) {
    const fileFolder = folderFromFileName(fileName);
    const withFile = ps => fileFolder ? ps.map(p => p.folder ? p : { ...p, folder: fileFolder }) : ps;
    const s = String(text ?? '').replace(/^﻿/, '');
    const none = { kind: 'list', items: [], truncated: 0, note: '', error: '没找到可导入的表情' };
    if (!s.trim()) return none;
    let pairs = null;
    const head = s.trimStart()[0];
    if (head === '{' || head === '[') {
        let obj;
        try { obj = JSON.parse(s); } catch { obj = undefined; }
        if (obj && typeof obj === 'object') {
            if (!Array.isArray(obj) && obj.format === OWN_FORMAT) return { kind: 'own', items: [], truncated: 0, note: '' };
            // 带分类的（别的应用的 suibian-sticker-library，和我们自己导出选中项的格式）：每个分类 = 一个文件夹，没有名字的分类 = 未分组
            const ownLib = !Array.isArray(obj) && obj.type === 'smalltalk-sticker-library';
            if (!Array.isArray(obj) && Array.isArray(obj.categories)) pairs = pairsFromCategories(obj.categories, ownLib ? undefined : fileFolder);
            if (!pairs?.length) pairs = withFile(pairsFromJson(obj));
        }
    }
    if (!pairs?.length) pairs = withFile(extractPairs(s));   // 其它 JSON 认不出 / 不是 JSON：整个文件当文本
    const { items, truncated } = finish(pairs);
    if (!items.length) return none;
    return { kind: 'list', items, truncated, note: truncated ? `一次最多导入 ${IMPORT_MAX} 个，多出的 ${truncated} 个没算` : '' };
}

const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = t => t.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, e) => {
    if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(n); } catch { return ''; }
    }
    return XML_ENT[e.toLowerCase()] ?? all;
});

/** word/document.xml → 文字：段落之间换行，<w:t> 的文字按顺序拼起来，<w:br/> 换行、<w:tab/> 变空格 */
export function docxXmlToText(xml) {
    let out = '';
    const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<\/w:p>|<w:br\b[^>]*\/?>|<w:tab\b[^>]*\/?>/g;
    let m;
    while ((m = re.exec(xml))) {
        if (m[1] !== undefined) out += decodeXml(m[1]);
        else if (m[0].startsWith('</w:p')) out += '\n';
        else if (m[0].startsWith('<w:br')) out += '\n';
        else out += ' ';
    }
    return out;
}

/**
 * 读 docx（zip）的正文。不是 docx / 坏文件 → 抛带原因的 Error（message 给人看）。
 * @param {Blob|File|Uint8Array} input
 */
export async function docxToText(input) {
    let zip;
    try { zip = await openZip(input); } catch { throw new Error('这个 docx 文件打不开（文件可能已损坏，或不是 docx）'); }
    const entry = zip.entries.find(e => e.name === 'word/document.xml');
    if (!entry) throw new Error('这不是 Word 文档（里面没有 word/document.xml）');
    let bytes;
    try { bytes = await readEntry(zip, entry, { maxSize: DOCX_XML_MAX }); } catch { throw new Error('这个 docx 的正文读不出来（文件可能已损坏）'); }
    return docxXmlToText(new TextDecoder('utf-8').decode(bytes));
}

/**
 * 解析用户选的文件：.docx（或文件头是 zip 的）走 docxToText，其余当文本。解析失败抛 Error；没找到条目 = 返回的 error 字段有值。
 * kind 'own' 时多带一个 text（原文，交给原来的导入函数）。
 * @param {File} file
 */
export async function parseStickerFile(file) {
    const name = String(file?.name ?? '').toLowerCase();
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const isZip = head[0] === 0x50 && head[1] === 0x4b;
    let text;
    if (name.endsWith('.docx') || isZip) text = await docxToText(file);
    else text = await file.text();
    const r = parseStickerText(text, file?.name);
    return r.kind === 'own' ? { ...r, text } : r;
}
