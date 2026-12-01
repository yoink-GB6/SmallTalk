// Settings 里「锁屏壁纸」「桌面」两页的内容（tab-misc.js 的 renderMiscTab 进这两页时调 renderWallpaperPage）。
// 每页只有三样：预览（缩小的手机屏幕）、「选图片」、「恢复默认」，外加一句说明；「桌面」页下面另有「恢复默认排列」（图标摆放，desk.js）。
// 真正把图接到手机样式上的是 wallpaper.js（它在 #phone 上维护 --ph-wall-xxx 和 data-wall-xxx）；这里的预览直接用同一套变量，
// 所以换完图预览和真的锁屏 / 桌面一起变。图的读取、缩放规则在 pick-image.js / phone-data.js 的 imagePlan，存储在 phone-store.js。

import { $, h, toast } from '../dom.js';
import { fileToPhoneImage } from './pick-image.js';
import { setWallpaper, clearWallpaper, phoneWriteBlocked } from './phone-store.js';
import { isDeskDefault, resetDeskLayout } from './desk.js';   // 「恢复默认排列」（只在函数体里调用）

const PAGES = {
    lock: { id: 'misc-rest-lock', name: '锁屏壁纸' },
    home: { id: 'misc-rest-desktop', name: '桌面壁纸' },
};

/** 预览里画点东西，让人一眼看出这是锁屏还是桌面（纯装饰：不是真的时间） */
function previewContent(slot) {
    if (slot === 'lock') {
        const now = new Date();
        const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        return [h('div', { class: 'wp-prev-time' }, hm), h('div', { class: 'wp-prev-date' }, `${now.getMonth() + 1}月${now.getDate()}日`)];
    }
    return [h('div', { class: 'wp-prev-grid' }, ...Array.from({ length: 6 }, () => h('i')))];
}

/**
 * 画某一页（'lock' | 'home'）。每次进页都重画一遍（renderMiscTab 的约定）；按钮的灰掉状态另外跟着 #phone 上的 'ph-wallpaper' 事件刷新。
 * @param {'lock'|'home'} slot
 */
export function renderWallpaperPage(slot) {
    const box = $('#' + PAGES[slot].id);
    const phone = $('#phone');
    const pick = h('button', { type: 'button', 'data-fk': `wall-pick-${slot}` }, '选图片');
    const reset = h('button', { type: 'button', 'data-fk': `wall-reset-${slot}` }, '恢复默认');
    const file = h('input', { type: 'file', accept: 'image/*', hidden: true, 'data-fk': `wall-file-${slot}` });
    const why = h('p', { class: 'wp-why', 'data-fk': `wall-why-${slot}`, hidden: true });
    let busy = false;

    /** 按钮的可用状态：不能写（只读标签页等）时两个都灰掉并写明原因；没设壁纸时「恢复默认」灰掉 */
    function sync() {
        const blocked = phoneWriteBlocked();
        const has = phone.hasAttribute(`data-wall-${slot}`);
        pick.disabled = !!blocked || busy;
        reset.disabled = !!blocked || busy || !has;
        why.hidden = !blocked;
        why.textContent = blocked ?? '';
    }

    async function run(fn) {
        busy = true; sync();
        try { await fn(); } catch (e) { toast(e?.message ?? String(e), 'error'); } finally { busy = false; sync(); }
    }

    pick.onclick = () => { if (!pick.disabled) file.click(); };
    file.onchange = () => {
        const f = file.files?.[0];
        file.value = '';   // 清空，下次选同一张也会触发 change
        if (!f) return;
        run(async () => { await setWallpaper(slot, await fileToPhoneImage(f, 'wallpaper')); });
    };
    reset.onclick = () => run(() => clearWallpaper(slot));

    // 页面重画 / 离开时旧的监听要去掉，免得越攒越多
    box.__wpOff?.();
    const onChange = () => sync();
    phone.addEventListener('ph-wallpaper', onChange);
    box.__wpOff = () => phone.removeEventListener('ph-wallpaper', onChange);

    box.replaceChildren(h('div', { class: 'wp-page' },
        h('div', { class: 'wp-preview', 'data-slot': slot, 'data-fk': `wall-preview-${slot}` }, h('div', { class: 'ph-wall' }), ...previewContent(slot)),
        h('div', { class: 'wp-actions' }, pick, reset, file),
        why,
        h('p', { class: 'dim wp-note' }, '可以用动图（GIF、动态 WebP），不支持视频。'),
        slot === 'home' ? deskSection() : null));
    sync();
}

/**
 * 「桌面」页下面的「图标排列」一节：只有一个「恢复默认排列」按钮（已经是默认排列时灰掉）。
 * 排列只是这台设备的界面偏好（desk.js 存在 localStorage），只读标签页里也能用。普通 button，不用 .ph-menu-row（phone.js syncBadges 会遍历那个 class 找红点）。
 */
function deskSection() {
    const btn = h('button', { type: 'button', 'data-fk': 'desk-reset' }, '恢复默认排列');
    btn.disabled = isDeskDefault();
    btn.onclick = () => { resetDeskLayout(); btn.disabled = true; toast('桌面图标已恢复默认排列'); };
    return h('div', { class: 'wp-desk' },
        h('div', { class: 'section-title' }, '图标排列'),
        h('p', { class: 'dim wp-note' }, '在桌面上长按图标可以拖到别的格子；只记在这台设备上，屏幕宽窄不同（列数不同）时各记各的。恢复默认会清掉所有宽度下的排列。'),
        h('div', { class: 'wp-actions' }, btn));
}
