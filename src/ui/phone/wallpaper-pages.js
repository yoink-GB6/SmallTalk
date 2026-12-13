// Settings「样式」页下半部分：「锁屏图片」「桌面图片」两段（tab-misc.js 的 renderMiscTab 进「样式」页时调 renderStylePage）。
// 2026-12-14：原来的「锁屏壁纸」「桌面」「风格」三页合成了这一页；页首一排主题预览块由 theme.js 画（静态节点 #theme-tiles），这里只画下面两段。
// 每段：左边一个缩小的手机屏幕预览，右边上面一行名字 + 「支持图片/GIF/动态WebP」，下面一行左「恢复默认」右「更换」。
// 「恢复默认排列」（桌面图标复位）按用户的决定同时删掉了，这一页不再有它。
// 真正把图接到手机样式上的是 wallpaper.js（它在 #phone 上维护 --ph-wall-xxx 和 data-wall-xxx）；这里的预览直接用同一套变量，
// 所以换完图预览和真的锁屏 / 桌面一起变。图的读取、缩放规则在 pick-image.js / phone-data.js 的 imagePlan（动图 GIF / 动态 WebP 原样存、最多 15 MB，
// 不过 canvas，所以不会变成静止的第一帧），存储在 phone-store.js（沿用原来「手机壁纸」那份数据，没有新键）。

import { $, h, toast } from '../dom.js';
import { fileToPhoneImage } from './pick-image.js';
import { setWallpaper, clearWallpaper, phoneWriteBlocked } from './phone-store.js';

/** 两段：slot 是壁纸位置（和数据层 WALLPAPER_SLOTS 一致），name 是段名 */
const SEGMENTS = [
    { slot: 'lock', name: '锁屏图片' },
    { slot: 'home', name: '桌面图片' },
];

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
 * 画「样式」页下半部分。每次进页都重画一遍（renderMiscTab 的约定）；按钮的灰掉状态另外跟着 #phone 上的 'ph-wallpaper' 事件刷新。
 */
export function renderStylePage() {
    const box = $('#misc-rest-style');
    const phone = $('#phone');
    const syncers = [];
    const segs = SEGMENTS.map(({ slot, name }) => {
        const pick = h('button', { type: 'button', class: 'btn', 'data-fk': `wall-pick-${slot}` }, '更换');
        const reset = h('button', { type: 'button', class: 'btn', 'data-fk': `wall-reset-${slot}` }, '恢复默认');
        // 动图（GIF / 动态 WebP）也要能选：accept 里明写类型，免得有的系统文件框只给选静态图
        const file = h('input', { type: 'file', accept: 'image/*,.gif,.webp', hidden: true, 'data-fk': `wall-file-${slot}` });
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
        syncers.push(sync);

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

        return h('section', { class: 'st-seg', 'data-slot': slot, 'data-fk': `style-seg-${slot}` },
            h('div', { class: 'wp-preview', 'data-slot': slot, 'data-fk': `wall-preview-${slot}` }, h('div', { class: 'ph-wall' }), ...previewContent(slot)),
            h('div', { class: 'st-seg-side' },
                h('div', { class: 'st-seg-head' },
                    h('div', { class: 'st-seg-name' }, name),
                    h('div', { class: 'dim wp-note' }, '支持图片/GIF/动态WebP')),
                h('div', { class: 'st-seg-btns' }, reset, pick, file),
                why));
    });

    // 页面重画 / 离开时旧的监听要去掉，免得越攒越多
    box.__wpOff?.();
    const onChange = () => syncers.forEach(f => f());
    phone.addEventListener('ph-wallpaper', onChange);
    box.__wpOff = () => phone.removeEventListener('ph-wallpaper', onChange);

    box.replaceChildren(h('div', { class: 'st-segs' }, ...segs));
    onChange();
    // 主题块一排放不下要横向滚：进页时把选中的那块滚进可见范围（手动设 scrollLeft，不用 scrollIntoView，免得连外层一起滚）
    const tiles = $('#theme-tiles'), on = tiles?.querySelector('[data-on="1"]');
    if (tiles && on) tiles.scrollLeft = Math.max(0, on.offsetLeft - (tiles.clientWidth - on.offsetWidth) / 2);
}
