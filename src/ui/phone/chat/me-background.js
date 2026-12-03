// 「Me」→「聊天设置」（2026-11-29 以前叫「设置聊天背景」）：上面是聊天背景（预览一小块聊天画面、选图片、恢复默认），
// 下面是「自动消息」一组（主动消息的总开关、每天问几次的范围「最少–最多」（2026-12-03）；规则见 types.js「主动消息、约定」和 docs/NOTES.md；朋友圈的三项：让好友每天刷朋友圈（开关，2026-12-03） / 发帖评论后让好友回应 / 最多保留多少条，规则见 types.js「朋友圈」）。
// 自动消息的两样存在 PhoneRecord.auto（当前选择：存本机、不进备份），读写走 phone-store.js setAutoSettings。
// 聊天背景是所有好友共用的一张图（存成 'chat' 位置的壁纸）。预览直接用 #phone 上的 CSS 变量 --ph-wall-chat（wallpaper.js 维护，
// 换图 / 恢复默认 / 恢复备份后它自己会更新），所以这里不用自己读图；没设这个变量时 var(…, none) 退成纯色底，也就是「跟随主题」的样子。

import { h, toast } from '../../dom.js';
import { phoneMem, setWallpaper, clearWallpaper, setAutoSettings } from '../phone-store.js';
import { autoSettings, usageToday, AUTO_DAILY_MIN, AUTO_DAILY_MAX, MOMENTS_KEEP_MIN, MOMENTS_KEEP_MAX } from '../../../phone-auto.js';
import { momentsSettingsNow, setMomentsSettings } from '../moments-store.js';
import { fileToPhoneImage } from '../pick-image.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';

export function makeBackground() {
    const note = blockNote();
    const input = h('input', { type: 'file', accept: 'image/*', hidden: true, 'data-w': '', 'data-fk': 'me-bg-input' });
    const pickBtn = h('button', { class: 'ph-me-btn primary', type: 'button', 'data-w': '', 'data-fk': 'me-bg-pick', onclick: () => input.click() }, '选图片');
    const resetBtn = h('button', { class: 'ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-bg-reset', onclick: reset }, '恢复默认');
    const status = h('p', { class: 'ph-me-dim', 'data-fk': 'me-bg-status' });
    // 预览：一小块聊天画面（一条对方的、一条我的），背景铺 --ph-wall-chat
    const preview = h('div', { class: 'ph-me-bgprev', 'data-fk': 'me-bg-preview', 'aria-label': '聊天背景预览', role: 'img' },
        h('div', { class: 'ph-me-bub them' }, '在吗？'),
        h('div', { class: 'ph-me-bub me' }, '在呢'));
    // ── 自动消息 ──
    const autoOn = h('input', { type: 'checkbox', 'aria-label': '让好友主动给我发消息', 'data-w': '', 'data-fk': 'me-auto-on' });
    // 每天问几次是个范围（2026-12-03）：「最多」= auto.daily（沿用原来的 data-fk）、「最少」= auto.dailyMin（今天「发了」的不到它时，问的时候不给对方「不发」的选项）
    const dailyMin = h('input', { type: 'number', class: 'ph-me-input', min: AUTO_DAILY_MIN, max: AUTO_DAILY_MAX, step: 1, 'aria-label': '每天至少真的发几次', 'data-w': '', 'data-fk': 'me-auto-daily-min' });
    const daily = h('input', { type: 'number', class: 'ph-me-input', min: AUTO_DAILY_MIN, max: AUTO_DAILY_MAX, step: 1, 'aria-label': '每天最多问几次', 'data-w': '', 'data-fk': 'me-auto-daily' });
    autoOn.addEventListener('change', async () => { await attempt(() => setAutoSettings({ on: autoOn.checked })); syncAuto(true); });
    const autoNumber = (input, key) => {
        input.addEventListener('change', async () => {
            const v = input.value.trim();
            if (v === '' || !Number.isFinite(Number(v))) return syncAuto(true);   // 清空 = 不改，退回原值
            await attempt(() => setAutoSettings({ [key]: Number(v) }));
            syncAuto(true);   // 超范围的被数据层夹回来了（最少夹到 0…最多）：显示存下来的值
        });
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
    };
    autoNumber(daily, 'daily');
    autoNumber(dailyMin, 'dailyMin');
    // ── 朋友圈的三项（也在「自动消息」这一组里；存在同一个 PhoneRecord.auto 上，读写走 moments-store.js）──
    // 刷朋友圈（2026-12-03 改成开关）：开 = 每个好友每天最多一轮；data-fk 沿用原来的 me-mom-daily
    const momDaily = h('input', { type: 'checkbox', 'aria-label': '让好友每天刷朋友圈', 'data-w': '', 'data-fk': 'me-mom-daily' });
    const momReact = h('input', { type: 'checkbox', 'aria-label': '我发朋友圈 / 评论后让好友回应', 'data-w': '', 'data-fk': 'me-mom-react' });
    const momKeep = h('input', { type: 'number', class: 'ph-me-input', min: MOMENTS_KEEP_MIN, max: MOMENTS_KEEP_MAX, step: 1, 'aria-label': '朋友圈最多保留多少条', 'data-w': '', 'data-fk': 'me-mom-keep' });
    const numberInput = (input, key) => {
        input.addEventListener('change', async () => {
            const v = input.value.trim();
            if (v === '' || !Number.isFinite(Number(v))) return syncAuto(true);
            await attempt(() => setMomentsSettings({ [key]: Number(v) }));
            syncAuto(true);   // 超范围的被数据层夹回来了：显示存下来的值
        });
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
    };
    numberInput(momKeep, 'keep');
    momDaily.addEventListener('change', async () => { await attempt(() => setMomentsSettings({ on: momDaily.checked })); syncAuto(true); });
    momReact.addEventListener('change', async () => { await attempt(() => setMomentsSettings({ react: momReact.checked })); syncAuto(true); });
    // 今天已经问了几次（只是把 PhoneRecord.autoUsage 念出来：没收到主动消息时，能分清是「没轮到」还是「问了、对方决定不发」）
    const used = h('p', { class: 'ph-me-dim', 'data-fk': 'me-auto-used' });
    const range = h('p', { class: 'ph-me-dim', 'data-fk': 'me-auto-range' });   // 「每天最多问 N 次，其中至少 M 次要真的发」（按存下来的值现拼）
    const autoBox = h('section', { class: 'ph-me-autobox', 'data-fk': 'me-auto' },
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '自动消息'),
        h('label', { class: 'ph-me-field check' }, autoOn, h('span', { class: 'ph-me-label' }, '让好友主动给我发消息'),
            h('span', { class: 'ph-me-hint' }, '开着时，每次打开这个页面（或从别处切回来）会看看有没有好友该主动找你了：轮到的角色会被问一次要不要给你发消息，'
                + '问一次就是一次请求（花一次额度），它也可能决定不发。页面没打开时什么都不会发生。关掉后一个都不问。每个好友还可以在聊天右上角的菜单里单独关。')),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '每天最多问几次'), daily),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '其中至少真的发几次'), dailyMin,
            h('span', { class: 'ph-me-hint' }, `问一次就是一次请求；同一个好友一天最多被问一次，和你聊过之后至少隔几个小时才会被问。今天真的发过的还不够「至少」那么多次时，被问到的好友不能选择不发。`
                + `好友刷朋友圈时发了帖也算真的发了一次。最多 0 = 不问；至少不会超过最多。（${AUTO_DAILY_MIN}–${AUTO_DAILY_MAX}）`)),
        range,
        used,
        h('label', { class: 'ph-me-field check' }, momDaily, h('span', { class: 'ph-me-label' }, '让好友每天刷朋友圈'),
            h('span', { class: 'ph-me-hint' }, '开着时，每个好友每天最多被问一次要不要发朋友圈 / 点赞 / 评论（一次一个、至少隔半小时，页面开着才会问），问一次就是一次请求（花一次额度），它也可能决定什么都不做。不占上面「每天问几次」的次数。')),
        h('label', { class: 'ph-me-field check' }, momReact, h('span', { class: 'ph-me-label' }, '我发朋友圈 / 评论后让好友回应'),
            h('span', { class: 'ph-me-hint' }, '开着时，你发一条朋友圈，每个看得见它的好友会被问一次要不要点赞 / 评论，一个好友一次请求（发帖页会写明几次）；你评论好友的朋友圈，那个好友会被问一次要不要回你。关掉后你在朋友圈的操作不会发任何请求。')),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '朋友圈最多保留多少条'), momKeep,
            h('span', { class: 'ph-me-hint' }, `超出的最老的帖子（连同它们的评论和配图）会被清掉。改小以后，下次有新动态时才会清掉更早的。（${MOMENTS_KEEP_MIN}–${MOMENTS_KEEP_MAX}）`)));

    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'background' }, note,
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '聊天背景'), preview, status,
        h('div', { class: 'ph-me-btnrow' }, pickBtn, resetBtn, input),
        h('p', { class: 'ph-me-dim' }, '不设的话，聊天背景跟随当前的主题。这张图所有好友的聊天画面共用。'),
        autoBox);

    /** 自动消息的两个控件填回存下来的值。force：即使有焦点也改（刚存完、被夹回范围时） */
    function syncAuto(force = false) {
        const a = autoSettings(phoneMem.record);
        autoOn.checked = a.on;
        if (force || document.activeElement !== daily) daily.value = String(a.daily);
        if (force || document.activeElement !== dailyMin) dailyMin.value = String(a.dailyMin);
        range.textContent = a.daily ? `每天最多问 ${a.daily} 次，其中至少 ${a.dailyMin} 次要真的发。` : '每天一次都不问。';
        const u = usageToday(phoneMem.record?.autoUsage, new Date());
        used.textContent = u.used || u.sent ? `今天问了 ${u.used} 次，发了 ${u.sent} 次。` : '今天还没问过：没有好友轮到（和你聊过不到 4 小时、或连着两次主动找你都没回的不会被问）。';
        const m = momentsSettingsNow();
        momReact.checked = m.react;
        momDaily.checked = m.on;
        if (force || document.activeElement !== momKeep) momKeep.value = String(m.keep);
    }

    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';   // 清掉：同一张图再选一次也要能触发 change
        if (!file) return;
        const ok = await attempt(async () => {
            const img = await fileToPhoneImage(file, 'wallpaper');
            await setWallpaper('chat', { dataUrl: img.dataUrl, w: img.w, h: img.h });
            return true;
        });
        if (ok) toast('聊天背景换好了');
        sync();
    });

    async function reset() {
        const ok = await attempt(async () => { await clearWallpaper('chat'); return true; });
        if (ok) toast('已恢复默认');
        sync();
    }

    const hasWall = () => !!phoneMem.record?.wallpaper?.chat;
    function sync() {
        syncAuto();
        status.textContent = hasWall() ? '现在用的是你选的图片。' : '现在跟随主题（没有设置图片）。';
        applyBlocked(el);
        if (!hasWall()) resetBtn.disabled = true;   // 没有可恢复的：灰掉（写在 applyBlocked 之后，不被它覆盖）
    }

    return { el, render: async () => sync(), sync };
}
