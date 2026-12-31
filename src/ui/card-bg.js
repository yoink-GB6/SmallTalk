// RP 聊天页按角色卡的背景图（契约 types.js「补记：RP 页按角色卡的背景图」；样式在 style.css 最末尾「角色卡背景图」）。
// 一张卡有四种状态（cardbg.js bgMode）：自动（没设过，或没开全局美化时点了「用卡面图」：没开就用卡的头像，开着就让位）、用纯色、
//   自选图片、明确用卡面图（开着全局美化时点的「用卡面图」）——后两种压过全局美化；最后一种在下次【打开】全局美化那一下清回自动。
//   头像不存副本，直接画 state.avatar。
// 三件事：
//   1. 画：跟着当前卡（state.js onCardApplied：切卡、进存档、草稿、删卡都经过它；换头像、开关全局美化由 renderAll / setTrusted 来叫），有图就在 #sheld 里垫一层 #chat-bg、给 #sheld 打 class has-card-bg；
//      没图就把层和 class 都摘掉，页面和没有这个功能时完全一样。聊天区 / 楼层变透明全靠 style.css 里带 !important 的那一层，
//      【不在 #chat 上写行内样式】：行内的会和放行的美化脚本写在 #chat 上的互相覆盖，离开那张卡时也分不清该撤谁的（page-guard.js）。
//      图转成 blob 地址再进样式：几 MB 的 data URL 放进样式，每次算样式都要带着它。
//   2. 「卡设」页「聊天背景」那一节的控件（cardBgSection，tab-cardinfo.js 调）。拖拉条先只改画面，停手 400ms 才写存储。
//   3. 窄屏抽屉的假亚克力：同一张图缩得很小再放大（= 糊），写成 #inspector 上的 --cbg-frost，样式在 style.css。每换一次图只算一次，之后就是一张普通的小背景图。
// 顶栏跟色：把图最上面约一成的平均色（算上明暗）交给 topbar-tint.js setImageTint；没图 = null，那边的行为不变。
//
// 循环依赖：从兄弟 ui 模块导入的函数只在函数体里调用。

import { h, toast } from './dom.js';
import { state, persist, onCardApplied } from './state.js';
import { AVATAR_LIGHT, BLUR_MAX, LIGHT_MAX, bgMode, defaultLight, shadeOf, averageColor } from '../cardbg.js';
import { getCardBg, setCardBg, clearCardBg, dropCardMark, cardBgBlocked } from './card-bg-store.js';
import { trustedNow } from './script-host.js';
import { setImageTint } from './topbar-tint.js';
import { dataUrlToBlob } from '../bytes.js';
import { fileToPhoneImage } from './phone/pick-image.js';   // 规则是自己的一种 'cardbg'（phone-data.js imagePlan）：静态图一律重压成 JPEG，动图最多 5 MB；不跟手机壁纸走
import { redrawCardInfo } from './tab-cardinfo.js';

/**
 * 现在画着的：cardId 是哪张卡的；mode 四种状态之一；src = 画的是哪张图（sourceOf 的结果）；url = '' 就是没图；strip = 图顶部那一条的像素（算平均色用）；
 * trusted = 上次看时这张卡开没开全局美化（认「刚打开」那一下）；frost = 抽屉用的小图（data URL，几 KB）；rev 每换一次图 / 换一张卡加一
 */
const cur = { cardId: null, mode: 'auto', src: '', url: '', blur: 0, light: 0, strip: null, frost: '', trusted: false, rev: 0 };
let loading = false;   // 正在读记录 / 解图：这会儿 cur.src 还不作数，读完会自己再核对一遍
let seq = 0;

/** 这种状态下该画哪张图：自选图片 = 'image'（在记录里），头像 = 它的 data URL，不画 = '' */
function sourceOf(mode) {
    if (mode === 'image') return 'image';
    return mode === 'card' || (mode === 'auto' && !trustedNow()) ? state.avatar || '' : '';   // 自动：开着全局美化的卡归卡自己画
}
let layer = null;   // #chat-bg（建一次，之后摘下 / 装回）

// ───────────────────────────── 画 ─────────────────────────────

/** 照 cur 把层、class、清晰度、明暗、顶栏颜色画到页面上 */
function paint() {
    const sheld = document.getElementById('sheld');
    if (!sheld) return;
    const ins = document.getElementById('inspector');
    if (cur.url && cur.frost) {
        const v = `url("${cur.frost}")`;
        if (ins.style.getPropertyValue('--cbg-frost') !== v) ins.style.setProperty('--cbg-frost', v);
        ins.classList.add('has-card-bg');
    } else if (ins.classList.contains('has-card-bg')) {
        ins.classList.remove('has-card-bg');
        ins.style.removeProperty('--cbg-frost');
    }
    if (!cur.url) {
        layer?.remove();
        if (sheld.classList.contains('has-card-bg')) {
            sheld.classList.remove('has-card-bg');
            if (!sheld.classList.length) sheld.removeAttribute('class');   // 原来就没有 class，摘干净
        }
        setImageTint(null);
        return;
    }
    layer ??= h('div', { id: 'chat-bg', 'aria-hidden': 'true' }, h('div', { class: 'chat-bg-img' }));
    if (layer.parentNode !== sheld) sheld.prepend(layer);
    const img = layer.firstElementChild;
    const bg = `url("${cur.url}")`;
    if (img.style.backgroundImage !== bg) img.style.backgroundImage = bg;   // 没换图就不重设：拖拉条时每帧都会走到这里
    img.style.filter = cur.blur ? `blur(${cur.blur}px)` : '';
    img.style.inset = cur.blur ? `-${cur.blur * 3}px` : '';                 // 模糊会把边缘冲淡，往外多铺一圈，边上不露底
    const s = shadeOf(cur.light);
    layer.style.setProperty('--cbg-shade', s.a ? `rgb(${s.v} ${s.v} ${s.v} / ${s.a})` : 'transparent');
    sheld.classList.add('has-card-bg');
    setImageTint(cur.strip ? averageColor(cur.strip, cur.light) : null);
}

const canvasOf = (w, hgt) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = hgt;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    return [c, ctx];
};

/** 抽屉那张小图里图占多少（其余是抽屉自己的面板色）；先压暗三分之一：深色主题里亮图透上来，字会看不清 */
const FROST_ALPHA = 0.25;
/** 整张图缩到 16 像素宽再分两步放大到 144：等于一次很大的模糊。带透明度的 data URL，几 KB */
function frostOf(img, iw, ih) {
    const w = 16, hgt = Math.min(48, Math.max(6, Math.round(w * ih / iw)));
    const [a, x] = canvasOf(w, hgt), [b, y] = canvasOf(w * 3, hgt * 3), [c, z] = canvasOf(w * 9, hgt * 9);
    x.drawImage(img, 0, 0, w, hgt);
    x.globalCompositeOperation = 'source-atop';   // 透明的地方不涂
    x.fillStyle = `rgb(0 0 0 / ${shadeOf(AVATAR_LIGHT).a})`;
    x.fillRect(0, 0, w, hgt);
    y.drawImage(a, 0, 0, w * 3, hgt * 3);
    z.globalAlpha = FROST_ALPHA;
    z.drawImage(b, 0, 0, w * 9, hgt * 9);
    return c.toDataURL('image/webp', 0.8);        // 不会编 webp 的浏览器自己退成 PNG，也有透明度
}

/** 解一次图，取两样：最上面约一成的像素（顶栏跟色用）、抽屉的小图。图坏了 = null。
 *  先让浏览器在主线程外面解好、缩到 256 宽再拿来画（头像可能有好几 MB，每次切卡都要来一遍）；不支持 / 解不了的走 <img> */
async function readImage(url, blob) {
    try {
        let img, w, hgt;
        try {
            img = await createImageBitmap(blob, { resizeWidth: 256, resizeQuality: 'high' });
            [w, hgt] = [img.width, img.height];
        } catch {
            img = new Image();
            img.src = url;
            await img.decode();
            [w, hgt] = [img.naturalWidth, img.naturalHeight];
        }
        const [, ctx] = canvasOf(64, 8);
        ctx.drawImage(img, 0, 0, w, Math.max(1, Math.round(hgt * 0.1)), 0, 0, 64, 8);
        const got = { strip: ctx.getImageData(0, 0, 64, 8).data, frost: frostOf(img, w, hgt) };
        img.close?.();
        return got;
    } catch { return null; }
}

/** data URL → Blob。也是先让浏览器解，不行再自己解 */
async function toBlob(dataUrl) {
    try { return await (await fetch(dataUrl)).blob(); } catch { return dataUrlToBlob(dataUrl); }
}

function dropUrl() {
    if (cur.url) URL.revokeObjectURL(cur.url);
    Object.assign(cur, { url: '', src: '', strip: null, frost: '' });
}

/**
 * 当前卡或它的图变了时调。同一张卡、该画的图没变就不重读（切存档、普通重画不用动）；记录变了（设 / 从备份恢复）传 {force: true}。
 */
export async function refreshCardBg({ force = false } = {}) {
    const id = persist.cardId ?? null, trusted = trustedNow();
    // 同一张卡的全局美化刚从关变开：「明确用卡面图」的标记清掉，露出美化。写入排在队里，下面重读记录时会等它
    if (id && id === cur.cardId && trusted && !cur.trusted && (loading || cur.mode === 'card')) {
        flushAdjust();
        dropCardMark(id).catch(e => console.warn('打开全局美化时没能撤掉卡面图', e?.message ?? e));
        force = true;
    }
    cur.trusted = trusted;
    if (!force && id === cur.cardId && (loading || !id || sourceOf(cur.mode) === cur.src)) return paint();   // 顺手补一次：层万一被美化脚本删了会装回来
    flushAdjust();
    const n = ++seq, sig = String(cardBgSig());
    if (id !== cur.cardId) {   // 换了卡：上一张卡的图立刻撤，不等新的读出来
        dropUrl();
        Object.assign(cur, { cardId: id, mode: 'auto', blur: 0, light: 0, rev: cur.rev + 1 });
        paint();
    }
    loading = !!id;
    if (!id) return;
    let bg = null, url = '', src = '', got = null;
    try {
        bg = await getCardBg(id);
        if (n === seq && id === persist.cardId) src = sourceOf(bgMode(bg));   // 读完再看头像 / 全局美化：读的这会儿可能变了
        const blob = src ? await toBlob(src === 'image' ? bg.img : src) : null;
        if (blob) url = URL.createObjectURL(blob);
        if (url) got = await readImage(url, blob);
    } catch (e) { console.warn('聊天背景图读不出来，当没有设', e?.message ?? e); }
    if (url && !got) { URL.revokeObjectURL(url); url = ''; }   // 图坏了：当没有图
    if (n !== seq || id !== persist.cardId) { if (url) URL.revokeObjectURL(url); return; }   // 读的这会儿又换了
    loading = false;
    const had = !!cur.url, mode = bgMode(bg);
    dropUrl();
    Object.assign(cur, { mode, src, url, ...got, blur: url ? bg?.blur ?? 0 : 0, light: url ? bg?.light ?? defaultLight(mode) : 0 });
    if (had || url) cur.rev++;
    paint();
    if (String(cardBgSig()) !== sig) redrawCardInfo();   // 「卡设」页的按钮和拉条跟上（页签没画过就什么都不做）
    if (sourceOf(mode) !== src) refreshCardBg();          // 解图的这会儿头像 / 全局美化变了
}

/** app.js 启动时调一次 */
export function initCardBg() {
    onCardApplied(() => { refreshCardBg(); });
    // 拖完拉条马上切后台 / 关页面：把还没写的补上
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAdjust(); });
    refreshCardBg({ force: true });
}

// ───────────────────────────── 拉条：先改画面，停手后落盘 ─────────────────────────────

const SAVE_MS = 400;
let pending = null;   // {cardId, fields, timer}

function flushAdjust() {
    if (!pending) return;
    const { cardId, fields, timer } = pending;
    clearTimeout(timer);
    pending = null;
    setCardBg(cardId, fields).catch(e => {
        toast(`聊天背景没有保存：${e?.message ?? e}`, 'error');
        if (cardId === cur.cardId) refreshCardBg({ force: true });   // 画面退回存着的样子
    });
}

function adjust(field, input) {
    const why = cardBgBlocked();
    if (why || !cur.url) {
        input.value = String(cur[field]);
        if (why) toast(why, 'error');
        return;
    }
    cur[field] = Number(input.value);
    paint();
    if (pending) clearTimeout(pending.timer);
    pending = { cardId: cur.cardId, fields: { ...pending?.fields, [field]: cur[field] }, timer: setTimeout(flushAdjust, SAVE_MS) };
}

// ───────────────────────────── 「卡设」页那一节 ─────────────────────────────

/** 这一节画面的签名（tab-cardinfo.js 拿它判断要不要重建）。不含清晰度 / 明暗：拖的时候不能把拉条换掉 */
export const cardBgSig = () => [cur.rev, cur.mode, !!cur.url, cardYields()];
/** 该用卡面图、但因为开着全局美化没用 */
const cardYields = () => cur.mode === 'auto' && !!state.avatar && trustedNow();

const denied = () => { const why = cardBgBlocked(); if (why) toast(why, 'error'); return !!why; };

/** 换了哪一种 / 哪张图之后重画。失败（选的文件不行、存储拒绝）用提示条说原因 */
async function change(cardId, work, done) {
    flushAdjust();
    try { await work(); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    if (cardId === persist.cardId) await refreshCardBg({ force: true });
    toast(done, 'ok');
}
// 开着全局美化时点 = 明确要卡面图，写标记压过美化；没开 = 回到自动。两种都把拉条清回默认
const useCard = () => { const id = persist.cardId; if (id && !denied()) change(id, () => (trustedNow() ? setCardBg(id, { mode: 'card', blur: 0, light: AVATAR_LIGHT }) : clearCardBg(id)), '聊天背景换成卡面图了'); };
const usePlain = () => { const id = persist.cardId; if (id && !denied()) change(id, () => setCardBg(id, { mode: 'plain' }), '聊天背景换成纯色了'); };
const useFile = (cardId, file) => change(cardId, async () => setCardBg(cardId, { img: (await fileToPhoneImage(file, 'cardbg')).dataUrl }), '聊天背景换好了');

/** 选文件框要一直在页面上：选文件期间「卡设」页可能重画 */
let picker = null, pickFor = null;
function pickerEl() {
    if (picker) return picker;
    picker = h('input', { type: 'file', accept: 'image/*', hidden: true, 'data-fk': 'cbg-file' });
    picker.addEventListener('change', () => {
        const file = picker.files[0];
        picker.value = '';   // 清掉：同一张图再选一次也要能触发 change
        const cardId = pickFor ?? persist.cardId;   // 点「选择图片」时那张卡
        pickFor = null;
        if (file && cardId && !denied()) useFile(cardId, file);
    });
    return picker;
}

/** 「聊天背景」一节的内容：第一行三个按钮平分一整行，第二行两个拉条 */
export function cardBgSection() {
    const has = !!cur.url;
    // 现在是哪一种：正画着头像 = 「用卡面图」，没图（开着全局美化 / 没头像）= 三个都不算
    const on = cur.mode === 'image' ? 'cbg-pick' : cur.mode === 'plain' ? 'cbg-plain' : has ? 'cbg-card' : '';
    const btn = (fk, text, onclick, disabled = false, title = null) => h('button', { type: 'button', class: fk === on ? 'btn primary' : 'btn', 'aria-pressed': String(fk === on), 'data-fk': fk, disabled, title, onclick }, text);
    const slider = (field, fk, label, min, max, title) => {
        const input = h('input', { type: 'range', 'data-fk': fk, min, max, step: 1, disabled: !has, 'aria-label': label, title });
        input.value = String(cur[field]);
        input.addEventListener('input', () => adjust(field, input));
        return h('label', { class: 'cbg-slider' }, h('span', null, label), input);
    };
    return h('div', { class: 'cbg', 'data-fk': 'cbg' },
        h('div', { class: 'cbg-btns' },
            btn('cbg-pick', '选择图片', () => { if (persist.cardId && !denied()) { pickFor = persist.cardId; pickerEl().click(); } }),
            btn('cbg-card', '用卡面图', useCard, !state.avatar, state.avatar ? null : '这张角色卡没有图片'),
            btn('cbg-plain', '用纯色', usePlain)),
        cardYields() ? h('div', { class: 'dim', 'data-fk': 'cbg-hint' }, '开着全局美化时默认不用卡面图') : null,
        h('div', { class: 'cbg-sliders' },
            slider('blur', 'cbg-blur', '清晰度', 0, BLUR_MAX, '往左更模糊，最右是原图'),
            slider('light', 'cbg-light', '明暗', -LIGHT_MAX, LIGHT_MAX, '往左压暗，往右提亮，中间是原图')),
        pickerEl());
}
