// 把三张壁纸（锁屏 lock、桌面 home、聊天背景 chat）接到手机的样式上。
//
// 【接缝，2026-11-29 定的约定】
//   #phone 上的 CSS 变量：--ph-wall-lock / --ph-wall-home / --ph-wall-chat，值是 url(...)；那个位置没有壁纸时不设这个变量。
//   #phone 上的属性：data-wall-lock / data-wall-home / data-wall-chat = "1"（有）；没有时去掉属性。
//   谁用：phone.css 里锁屏 / 桌面的 .ph-wall 用前两个；Chat 的聊天画面用 --ph-wall-chat；各处的预览也可以直接用这些变量。
//   什么时候更新：启动时一次，之后跟着 phone-store.js 的 onPhoneChange（换壁纸、恢复备份）。
//   更新完在 #phone 上发一个 'ph-wallpaper' 事件（设置页的预览 / 按钮状态跟着它刷新；它保证属性已经是新的）。
//
// 为什么转 Blob 再 createObjectURL：壁纸可能有几 MB，存的是 data URL；整段塞进 CSS 变量，每次样式计算都要带着这一大串字符。
// 换成短短的 blob: 地址，浏览器只解码一次。换掉 / 不用时 revokeObjectURL 释放。
//
// 只读不写：没用过手机的人这里不会让存储里多出任何键（ensurePhoneLoaded / wallpaperImage 都只读）。

import { WALLPAPER_SLOTS } from '../../phone-data.js';
import { ensurePhoneLoaded, wallpaperImage, onPhoneChange } from './phone-store.js';

/** data URL → Blob（手动解码，不用 fetch：不受页面连接策略影响） */
function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl);
    if (!m) return null;
    const bin = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: m[1] });
}

/**
 * phone.js 的 initPhone 建好 #phone 之后调一次。
 * @param {HTMLElement} root  #phone
 */
export function initWallpaper(root) {
    /** 每个位置现在用着的：{ src: 存的 data URL（比较用）, url: blob 地址 } */
    const cur = {};
    let seq = 0;

    async function refresh() {
        const mine = ++seq;
        try {
            await ensurePhoneLoaded();
            const imgs = {};
            for (const slot of WALLPAPER_SLOTS) imgs[slot] = await wallpaperImage(slot);
            if (mine !== seq) return;   // 期间又来了更新的一次：让它去做
            for (const slot of WALLPAPER_SLOTS) {
                const src = imgs[slot]?.dataUrl ?? null;
                if ((cur[slot]?.src ?? null) === src) continue;   // 没变：不重建 blob（聊天里每条消息都会触发通知，别白忙）
                const old = cur[slot];
                const blob = src ? dataUrlToBlob(src) : null;
                if (blob) {
                    const url = URL.createObjectURL(blob);
                    cur[slot] = { src, url };
                    root.style.setProperty(`--ph-wall-${slot}`, `url("${url}")`);
                    root.setAttribute(`data-wall-${slot}`, '1');
                } else {
                    delete cur[slot];
                    root.style.removeProperty(`--ph-wall-${slot}`);
                    root.removeAttribute(`data-wall-${slot}`);
                }
                if (old) URL.revokeObjectURL(old.url);
            }
            root.dispatchEvent(new CustomEvent('ph-wallpaper'));
        } catch (e) {
            console.warn('手机壁纸读取失败（手机照常用主题自带的壁纸）', e?.message ?? e);   // 读失败不能让手机打不开
        }
    }

    onPhoneChange(({ what }) => { if (what === 'record' || what === 'reload' || what === 'load') refresh(); });
    refresh();
}
