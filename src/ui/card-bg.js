// RP 聊天页按角色卡的背景图（契约 types.js「补记：RP 页按角色卡的背景图」；样式在 style.css 最末尾「角色卡背景图」）。
// 两件事：
//   1. 画：跟着当前卡（state.js onCardApplied：切卡、进存档、草稿、删卡都经过它），这张卡设了图就在 #sheld 里垫一层 #chat-bg、给 #sheld 打 class has-card-bg；
//      没设就把层和 class 都摘掉，页面和没有这个功能时完全一样。聊天区 / 楼层变透明全靠 style.css 里带 !important 的那一层，
//      【不在 #chat 上写行内样式】：行内的会和放行的美化脚本写在 #chat 上的互相覆盖，离开那张卡时也分不清该撤谁的（page-guard.js）。
//      图转成 blob 地址再进样式：几 MB 的 data URL 放进样式，每次算样式都要带着它。
//   2. 「卡设」页「聊天背景」那一节的控件（cardBgSection，tab-cardinfo.js 调）。拖拉条先只改画面，停手 400ms 才写存储。
// 顶栏跟色：把图最上面约一成的平均色（算上明暗）交给 topbar-tint.js setImageTint；没图 = null，那边的行为不变。
//
// 循环依赖：从兄弟 ui 模块导入的函数只在函数体里调用。

import { h, toast } from './dom.js';
import { state, persist, onCardApplied } from './state.js';
import { dataUrlToBlob } from '../bytes.js';
import { BLUR_MAX, LIGHT_MAX, shadeOf, averageColor } from '../cardbg.js';
import { getCardBg, setCardBg, clearCardBg, cardBgBlocked } from './card-bg-store.js';
import { setImageTint } from './topbar-tint.js';
import { blobUrlOf } from './phone/chat/bg-common.js';
import { fileToPhoneImage } from './phone/pick-image.js';   // 规则是自己的一种 'cardbg'（phone-data.js imagePlan）：静态图一律重压成 JPEG，动图最多 5 MB；不跟手机壁纸走
import { redrawCardInfo } from './tab-cardinfo.js';

/** 现在画着的：cardId 是哪张卡的；url = '' 就是没图；strip = 图顶部那一条的像素（算平均色用）；rev 每换一次图 / 换一张卡加一 */
const cur = { cardId: null, url: '', blur: 0, light: 0, strip: null, rev: 0 };
let seq = 0;
let layer = null;   // #chat-bg（建一次，之后摘下 / 装回）

// ───────────────────────────── 画 ─────────────────────────────

/** 照 cur 把层、class、清晰度、明暗、顶栏颜色画到页面上 */
function paint() {
    const sheld = document.getElementById('sheld');
    if (!sheld) return;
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

/** 图最上面约一成缩成一小条，取出像素。读不出来（图坏了）= null，顶栏就按原来的规则 */
async function readStrip(url) {
    try {
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = 64; c.height = 8;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, img.naturalWidth, Math.max(1, Math.round(img.naturalHeight * 0.1)), 0, 0, 64, 8);
        return ctx.getImageData(0, 0, 64, 8).data;
    } catch { return null; }
}

function dropUrl() {
    if (cur.url) URL.revokeObjectURL(cur.url);
    cur.url = '';
    cur.strip = null;
}

/**
 * 当前卡或它的图变了时调。同一张卡默认不重读（切存档不用动）；图变了（设 / 清 / 从备份恢复）传 {force: true}。
 */
export async function refreshCardBg({ force = false } = {}) {
    const id = persist.cardId ?? null;
    if (!force && id === cur.cardId) return paint();   // 顺手补一次：层万一被美化脚本删了会装回来
    flushAdjust();
    const n = ++seq;
    if (id !== cur.cardId) {   // 换了卡：上一张卡的图立刻撤，不等新的读出来
        dropUrl();
        Object.assign(cur, { cardId: id, blur: 0, light: 0, rev: cur.rev + 1 });
        paint();
    }
    if (!id) return;
    let bg = null, url = '';
    try {
        bg = await getCardBg(id);
        if (bg) url = blobUrlOf(bg.img);
    } catch (e) { console.warn('聊天背景图读不出来，当没有设', e?.message ?? e); }
    const strip = url ? await readStrip(url) : null;
    if (n !== seq || id !== persist.cardId) { if (url) URL.revokeObjectURL(url); return; }   // 读的这会儿又换了
    const had = !!cur.url;
    dropUrl();
    Object.assign(cur, { url, strip, blur: url ? bg.blur ?? 0 : 0, light: url ? bg.light ?? 0 : 0 });
    if (had || url) cur.rev++;
    paint();
    if (had || url) redrawCardInfo();   // 「卡设」页的拉条跟上（页签没画过就什么都不做）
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
export const cardBgSig = () => [cur.rev, !!cur.url];

const denied = () => { const why = cardBgBlocked(); if (why) toast(why, 'error'); return !!why; };

/** 设 / 清之后重画。失败（选的文件不行、存储拒绝）用提示条说原因 */
async function change(cardId, work, done) {
    flushAdjust();
    try { await work(); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    if (cardId === persist.cardId) await refreshCardBg({ force: true });
    toast(done, 'ok');
}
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
    const btn = (fk, text, onclick, disabled = false, title = null) => h('button', { type: 'button', class: 'btn', 'data-fk': fk, disabled, title, onclick }, text);
    const slider = (field, fk, label, min, max, title) => {
        const input = h('input', { type: 'range', 'data-fk': fk, min, max, step: 1, disabled: !has, 'aria-label': label, title });
        input.value = String(cur[field]);
        input.addEventListener('input', () => adjust(field, input));
        return h('label', { class: 'cbg-slider' }, h('span', null, label), input);
    };
    return h('div', { class: 'cbg', 'data-fk': 'cbg' },
        h('div', { class: 'cbg-btns' },
            btn('cbg-pick', '选择图片', () => { if (persist.cardId && !denied()) { pickFor = persist.cardId; pickerEl().click(); } }),
            btn('cbg-card', '用卡面图', () => {
                if (!persist.cardId || denied()) return;
                let blob = null;
                try { blob = dataUrlToBlob(state.avatar); } catch { /* 坏数据：下面说 */ }
                if (!blob) return void toast('这张角色卡的图读不出来', 'error');
                useFile(persist.cardId, new File([blob], 'card', { type: blob.type }));   // 过和选图同一套处理，存一份副本
            }, !state.avatar, state.avatar ? null : '这张角色卡没有图片'),
            btn('cbg-reset', '恢复默认', () => { const id = persist.cardId; if (id && !denied()) change(id, () => clearCardBg(id), '已恢复默认'); }, !has)),
        h('div', { class: 'cbg-sliders' },
            slider('blur', 'cbg-blur', '清晰度', 0, BLUR_MAX, '往左更模糊，最右是原图'),
            slider('light', 'cbg-light', '明暗', -LIGHT_MAX, LIGHT_MAX, '往左压暗，往右提亮，中间是原图')),
        pickerEl());
}
