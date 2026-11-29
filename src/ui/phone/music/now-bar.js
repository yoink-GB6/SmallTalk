// 「正在播放」小条：桌面和锁屏上各一个（phone.js 建桌面 / 锁屏时挂上），曲库页底部也有一个（music-app.js，选项 always）。
// 歌名 + 歌手、播放 / 暂停、下一首；点歌名那一块回到 Music 的播放画面。
//
// 什么时候出现：桌面 / 锁屏上的只在「这次打开页面后真的放过歌」时出现（hasStarted），不放就不占地方；
// 曲库页底部的（always）只要装着一首歌就出现——刷新后记着上次的歌，点它的播放就接着放。
// 小条自己不存任何东西，只订阅 player.js 的变化。

import { h } from '../../dom.js';
import { icon } from '../icons.js';
import { onPlayerChange, currentTrack, hasStarted, currentId, isPlaying, toggle, next } from './player.js';
import { openPhoneApp } from '../phone.js';
import { onMusicChange } from './music-store.js';
import { showPlayerScreen } from './music-app.js';   // 循环依赖：只在点击时调用

/**
 * @param {{always?: boolean, where?: string}} [o]
 * @returns {HTMLElement}
 */
export function createNowBar({ always = false, where = 'home' } = {}) {
    const title = h('span', { class: 'mu-bar-title' });
    const sub = h('span', { class: 'mu-bar-sub' });
    const main = h('button', { type: 'button', class: 'mu-bar-main', 'data-fk': 'mu-bar-open', title: '回到播放画面', onclick: () => { openPhoneApp('music'); showPlayerScreen(); } },
        h('span', { class: 'mu-bar-disc' }, icon('mu-disc')), h('span', { class: 'mu-bar-text' }, title, sub));
    const playBtn = h('button', { type: 'button', class: 'mu-bar-btn', 'data-fk': 'mu-bar-play', onclick: toggle });
    const nextBtn = h('button', { type: 'button', class: 'mu-bar-btn', 'data-fk': 'mu-bar-next', 'aria-label': '下一首', title: '下一首', onclick: next }, icon('mu-next'));
    const bar = h('div', { class: 'mu-bar', 'data-where': where, 'data-fk': `mu-bar-${where}`, hidden: true }, main, playBtn, nextBtn);

    function paint() {
        const t = currentTrack();
        const show = !!t && (always ? !!currentId() : hasStarted());
        bar.hidden = !show;
        if (!show) return;
        title.textContent = t.title;
        sub.textContent = t.artist || '未知歌手';
        const playing = isPlaying();
        playBtn.replaceChildren(icon(playing ? 'mu-pause' : 'mu-play'));
        playBtn.title = playing ? '暂停' : '播放';
        playBtn.setAttribute('aria-label', playBtn.title);
        bar.dataset.playing = playing ? '1' : '0';
    }
    // 进度的变化不用重画（小条上没有进度），只在换歌 / 播放状态变时画
    onPlayerChange(what => { if (what !== 'time' && what !== 'lyric') paint(); });
    onMusicChange(paint);   // 改了歌名 / 删了歌
    paint();
    return bar;
}
