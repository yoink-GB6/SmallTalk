// 「连接信息」解析：把用户粘贴的一整段文字（runpod.sh 末尾打印的那块、别处复制来的 Base URL / API Key、
// OPENAI_API_BASE=… 这类环境变量行、JSON、curl 示例）拆成 名字 / 地址 / key / 模型 四样。
// 叶子模块：纯函数，不碰 DOM、不碰存储、不发请求；接口页（src/ui/provider-panel.js 经 ui/conn-paste.js）拿到结果只填进输入框。
//
// key 的规矩：解析出来的 key 只放在返回对象的 apiKey 里；本文件里所有给人看的文字（describeFilled）都不含 key 的任何片段，
// 也不 console / 不抛带原文的错误。调用方保存仍走接口页原有的保存流程。
//
// 认哪些写法（逐行；中英文冒号、等号、全角空格、行首的 - * • 项目符号、export 前缀、两边的引号都认）：
//   名称: …   Name: …   备注: …
//   地址: …   接口地址: …   Base URL: …   OPENAI_API_BASE=…   endpoint: …
//   Key: …    API Key: …   密钥: …   OPENAI_API_KEY=…   Authorization: Bearer …   Bearer …
//   模型: …   Model: …
// 整个文本也可以是 JSON 对象（baseUrl / base_url / url / apiKey / api_key / key / model / name 这些键）。
// 带了地址但没写标签的，取文本里第一个 http(s) 网址；带了形似 sk-… 的串但没写标签的，取它当 key。
// 什么都认不出来就返回 null。
import { normalizeBaseUrl } from './openai-shared.js';   // 地址的规范化复用接口页保存时用的同一个，不另立规则

const MAX_TEXT = 20000;   // 太长的文本不是连接信息（别在一大段聊天记录上跑正则）

// 标签（去掉空格、下划线、连字符、括号里的修饰、转小写之后）→ 字段。只认整个标签等于下面这些词，不做「包含」判断，免得把一句话当标签
const LABELS = {
  name: ['名称', '名字', '备注', '接口名', '接口名称', 'name', 'title', 'label'],
  baseUrl: ['地址', '接口地址', '网址', '链接', 'baseurl', 'apibase', 'apibaseurl', 'openaiapibase', 'openaibaseurl', 'openaiapibaseurl',
    'url', 'apiurl', 'endpoint', 'apiendpoint', 'host', '手机网页版接口地址', '手机网页版地址'],
  apiKey: ['key', 'apikey', '密钥', '秘钥', '密匙', 'token', 'apitoken', 'openaiapikey', 'secret', 'apisecret', 'authorization', 'bearer'],
  model: ['模型', '模型名', '模型名称', 'model', 'modelname', 'modelid'],
};
const LABEL_TO_FIELD = new Map();
for (const [field, words] of Object.entries(LABELS)) for (const w of words) LABEL_TO_FIELD.set(w, field);

// JSON 里的键（同样先去掉下划线和连字符再比，所以 base_url / baseUrl / base-url 都认）
const JSON_KEYS = {
  baseUrl: ['baseurl', 'url', 'apibase', 'apiurl', 'endpoint', 'address', 'host', 'openaiapibase'],
  apiKey: ['apikey', 'key', 'token', 'secret', 'openaiapikey'],
  model: ['model', 'modelname', 'modelid'],
  name: ['name', 'title', 'label'],
};

const URL_RE = /https?:\/\/[^\s"'`<>)\]\u0080-￿]+/i;   // 网址只含 ASCII：后面紧跟的中文标点 / 全角括号不算
const KEY_SHAPE_RE = /(?:^|[^A-Za-z0-9_-])((?:sk|gsk|xai|pplx|rk|or)[-_][A-Za-z0-9][A-Za-z0-9_-]{11,})/;

const normLabel = (s) => s.toLowerCase().replace(/[\s_\-.]+/g, '').replace(/[【\[（(][^】\]）)]*[】\]）)]/g, '');

/** 去掉值两边的引号 / 反引号 / 尾随的逗号分号（JSON 行、shell 行常带） */
function unwrap(v) {
  let s = v.trim().replace(/[,;，；]+$/, '').trim();
  const pairs = [['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']];
  for (const [a, b] of pairs) if (s.length >= 2 && s.startsWith(a) && s.endsWith(b)) { s = s.slice(1, -1).trim(); break; }
  return s;
}

/** 值里只取第一段（地址 / key / 模型名都不含空白；后面常跟一句括号说明） */
const firstToken = (v) => (unwrap(v).split(/\s+/)[0] || '');

/** 地址：取第一个网址，去掉结尾的标点、查询串、/chat/completions 之类的后缀，再走接口页保存时用的 normalizeBaseUrl。不合法返回 ''。 */
export function cleanBaseUrl(raw) {
  const m = URL_RE.exec(String(raw ?? ''));
  if (!m) return '';
  let s = m[0].replace(/[.,;:!?，。；：！？'"]+$/, '');
  s = s.replace(/[?#].*$/, '');
  s = s.replace(/\/+$/, '').replace(/\/(?:chat\/completions|completions|models|embeddings|responses)$/i, '');
  try { return normalizeBaseUrl(s); } catch { return ''; }
}

/** key：去掉 Bearer 前缀，只取第一段；太短或含不像 key 的字符的不要 */
function cleanKey(raw) {
  let s = unwrap(String(raw ?? ''));
  s = s.replace(/^bearer\s+/i, '');
  // 只认开头那一段可见 ASCII：后面紧跟的中文 / 全角括号说明（"sk-xxx（重跑不变）"）不是 key 的一部分
  s = (/^[\x21-\x7e]+/.exec(s) || [''])[0].replace(/[,;。]+$/, '');
  if (s.length < 8 || s.length > 600) return '';
  if (/^https?:\/\//i.test(s)) return '';
  return s;
}

function cleanModel(raw) {
  const s = firstToken(String(raw ?? ''));
  return s.length > 0 && s.length <= 200 && !/^https?:\/\//i.test(s) && !/[\u0000-\u001f]/.test(s) ? s : '';
}

const cleanName = (raw) => unwrap(String(raw ?? '')).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);

function put(out, field, value) {
  if (value && !(field in out)) out[field] = value;   // 同一字段第一次出现的为准
}

function fromJson(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const out = {};
  for (const [k, v] of Object.entries(j)) {
    if (typeof v !== 'string') continue;
    const nk = k.toLowerCase().replace(/[_\-\s]/g, '');
    if (JSON_KEYS.baseUrl.includes(nk)) put(out, 'baseUrl', cleanBaseUrl(v));
    else if (JSON_KEYS.apiKey.includes(nk)) put(out, 'apiKey', cleanKey(v));
    else if (JSON_KEYS.model.includes(nk)) put(out, 'model', cleanModel(v));
    else if (JSON_KEYS.name.includes(nk)) put(out, 'name', cleanName(v));
  }
  return out;
}

/**
 * 解析一段文字。
 * @param {unknown} text
 * @returns {{name?: string, baseUrl?: string, apiKey?: string, model?: string} | null}  认出的字段；一个都没认出来 = null
 */
export function parseConnInfo(text) {
  if (typeof text !== 'string') return null;
  const src = text.replace(/[​-‍﻿]/g, '').replace(/　/g, ' ').replace(/\r/g, '').trim();
  if (!src || src.length > MAX_TEXT) return null;

  let out = src.startsWith('{') ? fromJson(src) : null;
  if (!out) {
    out = {};
    for (let line of src.split('\n')) {
      line = line.trim().replace(/^[-*•·>]+\s+/, '').replace(/^export\s+/i, '').replace(/^set\s+(?=\w+=)/i, '');
      if (!line) continue;
      // Authorization: Bearer xxx（含 curl -H "Authorization: Bearer xxx"）：key 在 Bearer 后面
      const bearer = /\bbearer\s+([^\s"'`]+)/i.exec(line);
      if (bearer) { put(out, 'apiKey', cleanKey(bearer[1])); }
      // 「标签 分隔符 值」：标签取分隔符（: ： =）之前最短的一段；值里的 :// 不算分隔符
      const m = /^(.{1,40}?)\s*(?:[:：=]|：)\s*(.+)$/.exec(line);
      if (m && !/^https?$/i.test(m[1].trim())) {
        const field = LABEL_TO_FIELD.get(normLabel(m[1]));
        const value = m[2];
        if (field === 'baseUrl') put(out, 'baseUrl', cleanBaseUrl(value));
        else if (field === 'apiKey') put(out, 'apiKey', cleanKey(value));
        else if (field === 'model') put(out, 'model', cleanModel(value));
        else if (field === 'name') put(out, 'name', cleanName(value));
      }
    }
    // 没写标签的：整段里第一个网址、形似 sk-… 的串、curl 示例里的 "model": "…"
    if (!out.baseUrl) put(out, 'baseUrl', cleanBaseUrl(src));
    if (!out.apiKey) { const k = KEY_SHAPE_RE.exec(src); if (k) put(out, 'apiKey', cleanKey(k[1])); }
    if (!out.model) { const m = /["']model["']\s*:\s*["']([^"']+)["']/.exec(src); if (m) put(out, 'model', cleanModel(m[1])); }
  }
  return Object.keys(out).length ? out : null;
}

/** 认出了几个字段 */
export const fieldCount = (info) => (info ? ['name', 'baseUrl', 'apiKey', 'model'].filter((k) => info[k]).length : 0);

/**
 * 粘贴时要不要拦：认出至少两个字段才算「一整段连接信息」。
 * 只粘了一个地址或一个 key（认出 1 个字段）时不拦，照常粘贴进当前输入框。
 */
export const isConnInfoBlock = (info) => fieldCount(info) >= 2;

/** 给人看的一句提示：只写填了哪几样，绝不含 key / 地址的内容 */
export function describeFilled(info) {
  const names = [];
  if (info?.name) names.push('备注');
  if (info?.baseUrl) names.push('地址');
  if (info?.apiKey) names.push('Key');
  if (info?.model) names.push('模型名');
  return names.length ? `已从粘贴内容填入${names.join('、')}。` : '';
}
