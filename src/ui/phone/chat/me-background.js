// 「Me」→「聊天设置」（2026-11-29 以前叫「设置聊天背景」）：上面是聊天背景（预览一小块聊天画面、选图片、恢复默认），
// 下面是「自动消息」一组（主动消息的总开关、每天问几次的范围「最少–最多」（2026-12-03）；规则见 types.js「主动消息、约定」和 docs/NOTES.md；朋友圈的三项：让好友每天刷朋友圈（开关，2026-12-03） / 发帖评论后让好友回应 / 最多保留多少条，规则见 types.js「朋友圈」）。
// 自动消息的两样存在 PhoneRecord.auto（当前选择：存本机、不进备份），读写走 phone-store.js setAutoSettings。
// 聊天背景是所有好友共用的一张图（存成 'chat' 位置的壁纸）。预览直接用 #phone 上的 CSS 变量 --ph-wall-chat（wallpaper.js 维护，
// 换图 / 恢复默认 / 恢复备份后它自己会更新），所以这里不用自己读图；没设这个变量时 var(…, none) 退成纯色底，也就是「跟随主题」的样子。

import { h, toast } from '../../dom.js';
import { phoneMem, setWallpaper, clearWallpaper, setAutoSettings, saveChatPreset } from '../phone-store.js';
import { DEFAULT_PRESET_ID, resolvePreset, STICKER_HINT } from '../../../phone-data.js';
import { TRANSFER_RULE } from '../../../phone-transfer.js';
import { TAKEOUT_RULE } from '../../../phone-takeout.js';
import { CALENDAR_RULE } from '../../../phone-calendar.js';
import { avatarRule, groupAvatarRule } from '../../../phone-avatar.js';
import { MOMENT_CHAT_RULE, GROUP_MOMENT_CHAT_RULE } from '../../../phone-moments.js';
import { MEMBER_RULE } from '../../../phone-group.js';
import { webImageRule } from '../../../phone-web.js';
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

    // ── 规则（2026-12-03，docs/NOTES.md「手机：规则开关」）：程序认的写法，文字只读，每条一个开关。
    // 前六条存在聊天预设的 rules 上（只写关掉的）；「发网上的图片」「发链接看网页」是预设原有的 webImage / webPage（关掉才写 false）。
    // 文字都是从各自的常量现取的，和发给模型的一字不差（表情的清单、搜图的来源是发送时才填的，这里按占位 / 基础版显示）
    const RULES = [
        { id: 'sticker', name: '表情', field: 'stickers', hint: '告诉对方有哪些表情可以发、怎么写。', text: () => STICKER_HINT },
        { id: 'transfer', name: '转账', hint: '对方可以给你转账、收你的转账。', text: () => TRANSFER_RULE },
        { id: 'takeout', name: '外卖', hint: '对方可以给你点外卖、确认收到外卖。', text: () => TAKEOUT_RULE },
        { id: 'appoint', name: '记日程', hint: '聊天里约好的事，对方可以记进日历。', text: () => CALENDAR_RULE },
        { id: 'avatar', name: '换头像', hint: '对方可以按你的要求换自己的聊天头像。', text: p => avatarRule(p.webImage !== false) + '\n\n群聊里是这一版：\n' + groupAvatarRule(p.webImage !== false) },
        { id: 'moment', name: '朋友圈点赞评论', hint: '你在聊天里让对方去点赞 / 评论朋友圈时，对方可以照做。', text: () => MOMENT_CHAT_RULE + '\n\n群聊里是这一版：\n' + GROUP_MOMENT_CHAT_RULE },
        { id: 'member', name: '出入群（仅群聊）', hint: '群里的成员可以在剧情里踢人、退群、拉人、申请进群。', text: () => MEMBER_RULE },
        { id: 'webimage', name: '让对方可以发网上的图片', field: 'webImage', hint: '开着时，对方想分享图片会单独写一行 [图片:关键词]，浏览器会拿关键词去搜一张图来显示（会让第三方的网页转文字服务知道关键词）。',
            text: () => webImageRule() + '\n\n（发送时会按你加的图片搜索接口补上可用的来源。）' },
        { id: 'webpage', name: '发链接时让对方看网页内容', field: 'webPage', hint: '开着时，你发的网址（一次最多前 2 个）会发给第三方的网页转文字服务，抓到的正文只在这一次请求里给对方看。这一条没有给对方的规则文字。',
            text: () => '（没有规则文字：开着时，网页正文会随这一次请求附在你的消息后面。）' },
    ];
    const ruleBoxes = {};
    let ruleChain = Promise.resolve();   // 保存排队一个一个做：rules 是整个对象一起换，连着拨两个开关时后一个要读到前一个写完的值
    const ruleRows = RULES.map(r => {
        const cb = h('input', { type: 'checkbox', 'aria-label': r.name, 'data-w': '', 'data-fk': `rule-${r.id}-on` });
        ruleBoxes[r.id] = cb;
        cb.addEventListener('change', () => {
            const want = cb.checked;
            ruleChain = ruleChain.then(async () => {
                await attempt(() => {
                    const p = resolvePreset(phoneMem.record, DEFAULT_PRESET_ID).preset;
                    return saveChatPreset({ id: DEFAULT_PRESET_ID, ...(r.field ? { [r.field]: want } : { rules: { ...(p.rules ?? {}), [r.id]: want } }) });
                });
                syncRules();   // 被拒的退回显示
            });
        });
        return h('div', { class: 'ph-me-rule', 'data-fk': `rule-${r.id}` },
            h('label', { class: 'ph-me-field check' }, cb, h('span', { class: 'ph-me-label' }, r.name), h('span', { class: 'ph-me-hint' }, r.hint)),
            h('details', { class: 'ph-me-more' }, h('summary', null, '看规则原文'),
                h('p', { class: 'ph-me-dim', style: 'white-space:pre-wrap', 'data-fk': `rule-${r.id}-text` }, r.text(resolvePreset(phoneMem.record, DEFAULT_PRESET_ID).preset))));
    });
    const ruleTexts = () => RULES.forEach(r => { const e = el.querySelector(`[data-fk="rule-${r.id}-text"]`); if (e) e.textContent = r.text(resolvePreset(phoneMem.record, DEFAULT_PRESET_ID).preset); });
    const rulesBox = h('section', { class: 'ph-me-autobox', 'data-fk': 'me-rules' },
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '规则'),
        h('p', { class: 'ph-me-dim' }, '这些是程序认的写法，文字不能改。关掉一条 = 不再把这条告诉对方，对应的功能也不执行（已经在聊天里的转账、外卖、表情照常显示）。'),
        ...ruleRows);

    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'background' }, note,
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '聊天背景'), preview, status,
        h('div', { class: 'ph-me-btnrow' }, pickBtn, resetBtn, input),
        h('p', { class: 'ph-me-dim' }, '不设的话，聊天背景跟随当前的主题。这张图所有好友的聊天画面共用。'),
        autoBox, rulesBox);

    /** 规则的开关填回存下来的值（没写字段 = 开） */
    function syncRules() {
        const p = resolvePreset(phoneMem.record, DEFAULT_PRESET_ID).preset;
        for (const r of RULES) ruleBoxes[r.id].checked = r.field ? p[r.field] !== false : p.rules?.[r.id] !== false;
        ruleTexts();
    }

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
        syncRules();
        status.textContent = hasWall() ? '现在用的是你选的图片。' : '现在跟随主题（没有设置图片）。';
        applyBlocked(el);
        if (!hasWall()) resetBtn.disabled = true;   // 没有可恢复的：灰掉（写在 applyBlocked 之后，不被它覆盖）
    }

    return { el, render: async () => sync(), sync };
}
