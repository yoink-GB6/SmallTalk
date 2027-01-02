// 「Me」→「聊天设置」（2026-11-29 以前叫「设置聊天背景」）：上面是聊天背景（预览一小块聊天画面、选图片、恢复默认），
// 下面是「自动消息」一组（最上面是总开关（字段仍是 auto.off），下面三个勾选：主动消息 / 日历到点 / 刷朋友圈（2026-12-08）；每天问几次的范围「最少–最多」（2026-12-03）；规则见 types.js「主动消息、约定」和 docs/NOTES.md；朋友圈的三项：让好友每天刷朋友圈（开关，2026-12-03） / 发帖评论后让好友回应 / 最多保留多少条，规则见 types.js「朋友圈」）。
// 自动消息的两样存在 PhoneRecord.auto（当前选择：存本机、不进备份），读写走 phone-store.js setAutoSettings。
// 这里的聊天背景是【默认】的一张图（存成 'chat' 位置的壁纸）：没有单独指定背景的会话用它；会话自己的背景在会话菜单里设（chat-room.js，2026-12-15）。预览直接用 #phone 上的 CSS 变量 --ph-wall-chat（wallpaper.js 维护，
// 换图 / 恢复默认 / 恢复备份后它自己会更新），所以这里不用自己读图；没设这个变量时 var(…, none) 退成纯色底，也就是「跟随主题」的样子。

import { h, toast } from '../../dom.js';
import { phoneMem, setWallpaper, clearWallpaper, setAutoSettings, setChatRule, setHandledUntil, phoneWriteBlocked, setPhoneProfile, setMemorySettings, setBookCtxLen } from '../phone-store.js';
import { bookCtxLenOf, BOOK_CTX_MAX } from '../../../phone-bookctx.js';   // 分享划线带前文的字数（2026-12-20）
import { memorySettings, MEM_EVERY_MIN, MEM_EVERY_MAX, MEM_PICK_MIN, MEM_PICK_MAX, MEM_MAX_MAX, MEM_MERGE_TAKE_DEFAULT, MEM_MERGE_TAKE_MIN, MEM_MERGE_TAKE_MAX, canMergeAt } from '../../../phone-memory.js';   // 聊天记忆（2026-12-20）
import { PAT_SUFFIX_MAX } from '../../../phone-pat.js';
import { autoClock } from '../phone-auto.js';   // 循环依赖：只在函数体里用
import { ruleOn, STICKER_HINT, PLAIN_RULE } from '../../../phone-data.js';
import { isAlterChat } from '../../../phone-kind.js';
import { TRANSFER_RULE } from '../../../phone-transfer.js';
import { TAKEOUT_RULE } from '../../../phone-takeout.js';
import { CALENDAR_RULE } from '../../../phone-calendar.js';
import { avatarRule, groupAvatarRule } from '../../../phone-avatar.js';
import { MOMENT_CHAT_RULE, GROUP_MOMENT_CHAT_RULE } from '../../../phone-moments.js';
import { MEMBER_RULE } from '../../../phone-group.js';
import { QUOTE_RULE } from '../../../phone-quote.js';
import { GUESS_NAME, GUESS_RULE } from '../../../phone-guess.js';
import { BOOK_RULE } from '../../../phone-booklook.js';
import { webImageRule } from '../../../phone-web.js';
import { autoSettings, autoKindOn, normalizeAutoSettings, usageToday, AUTO_DAILY_MIN, AUTO_DAILY_MAX, MOMENTS_KEEP_MIN, MOMENTS_KEEP_MAX } from '../../../phone-auto.js';
import { momentsSettingsNow, setMomentsSettings } from '../moments-store.js';
import { readBackgroundImage, makePreview } from './bg-common.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';

export function makeBackground() {
    const note = blockNote();
    const input = h('input', { type: 'file', accept: 'image/*', hidden: true, 'data-w': '', 'data-fk': 'me-bg-input' });
    const pickBtn = h('button', { class: 'btn ph-me-btn primary', type: 'button', 'data-w': '', 'data-fk': 'me-bg-pick', onclick: () => input.click() }, '选图片');
    const resetBtn = h('button', { class: 'btn ph-me-btn', type: 'button', 'data-w': '', 'data-fk': 'me-bg-reset', onclick: reset }, '恢复默认');
    const status = h('p', { class: 'ph-me-dim', 'data-fk': 'me-bg-status' });
    // 预览：一小块聊天画面（一条对方的、一条我的），背景铺 --ph-wall-chat
    // （和会话菜单里「聊天背景」面板的预览是同一个样子，见 bg-common.js；这里显示的永远是【默认】那张）
    const preview = makePreview('me-bg-preview');
    // ── 自动消息 ──
    // 总开关 + 三个勾选（2026-12-08，用户定的）：总开关沿用原来「让好友主动给我发消息」那个开关和字段 PhoneRecord.auto.off（data-fk 不变），一键全关 / 全开；
    // 下面三个勾选各管一种：「主动消息」auto.proactive、「日历到点」auto.calendar、「刷朋友圈」auto.moments（原来的「让好友每天刷朋友圈」并成这个，data-fk 沿用 me-mom-daily）。
    // 它们【只管这三种】（phone-gen.js phoneAutoBlocked kind）；换头像后的描述、拉人 / 移人后的接话一直开着、不给选项。
    // 总开关关着时三个勾选和主动消息的数字项灰掉、值留着；「主动消息」没勾时它下面的数字项灰掉。「让好友回应」「最多保留多少条」不归它们管。
    const autoOn = h('input', { type: 'checkbox', 'aria-label': '自动消息（总开关）', 'data-w': '', 'data-fk': 'me-auto-on' });
    const proOn = h('input', { type: 'checkbox', 'aria-label': '主动消息', 'data-w': '', 'data-fk': 'me-auto-proactive' });
    const calOn = h('input', { type: 'checkbox', 'aria-label': '日历到点', 'data-w': '', 'data-fk': 'me-auto-calendar' });
    // 每天问几次是个范围（2026-12-03）：「最多」= auto.daily（沿用原来的 data-fk）、「最少」= auto.dailyMin（今天「发了」的不到它时，问的时候不给对方「不发」的选项）
    const dailyMin = h('input', { type: 'number', class: 'ph-me-input', min: AUTO_DAILY_MIN, max: AUTO_DAILY_MAX, step: 1, 'aria-label': '每天至少真的发几次', 'data-w': '', 'data-fk': 'me-auto-daily-min' });
    const daily = h('input', { type: 'number', class: 'ph-me-input', min: AUTO_DAILY_MIN, max: AUTO_DAILY_MAX, step: 1, 'aria-label': '每天最多问几次', 'data-w': '', 'data-fk': 'me-auto-daily' });
    /**
     * 存一个会影响「日历到点」能不能触发的开关（总开关或日历勾选）。日历从不允许变成允许时：【先】把每个会话的「已处理到」推到现在
     * （只往后推、不动 updatedAt），关着期间到点的事就算过去了——不然重新打开后的第一次检查会给每个有积压事项的好友各补发一次。
     * 先推再存：推完到存之间不会有检查抢在前面按旧的「已处理到」发。写不成的那个会话照旧（最坏它补发一次）；开关没存成也无妨（推过了只会更少发）。
     */
    async function saveAuto(patch) {
        const was = autoKindOn(phoneMem.record, 'calendar');
        const will = autoKindOn({ auto: { ...(phoneMem.record?.auto ?? {}), ...('on' in patch ? { off: !patch.on } : {}), ...('calendar' in patch ? { calendar: patch.calendar } : {}) } }, 'calendar');
        if (will && !was) {
            const t = autoClock.now().getTime();
            for (const [id, e] of Object.entries(phoneMem.index.sessions ?? {})) if (!isAlterChat(e)) await setHandledUntil(id, t).catch(e => console.warn('[日历] 打开日历到点时「已处理到」没推成', e?.message ?? e));
        }
        await attempt(() => setAutoSettings(patch));
        syncAuto(true);
    }
    autoOn.addEventListener('change', () => saveAuto({ on: autoOn.checked }));
    proOn.addEventListener('change', () => saveAuto({ proactive: proOn.checked }));
    calOn.addEventListener('change', () => saveAuto({ calendar: calOn.checked }));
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
    // 刷朋友圈（2026-12-03 改成开关；2026-12-08 成了「自动消息」下面的第三个勾选）：开 = 每个好友每天最多一轮；data-fk 沿用原来的 me-mom-daily
    const momDaily = h('input', { type: 'checkbox', 'aria-label': '刷朋友圈', 'data-w': '', 'data-fk': 'me-mom-daily' });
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
    const masterNote = h('p', { class: 'ph-me-dim', 'data-fk': 'me-auto-master-note', hidden: true }, '总开关关着：下面灰掉的几项暂时不起作用，打开后照原来的设置恢复。');
    // 主动消息下面的数字项（「主动消息」没勾或总开关关着时灰掉、值留着）
    const proGroup = h('div', { 'data-fk': 'me-auto-pro-under' },
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '每天最多问几次'), daily),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '其中至少真的发几次'), dailyMin,
            h('span', { class: 'ph-me-hint' }, `问一次就是一次请求；同一个好友一天最多被问一次，和你聊过之后至少隔几个小时才会被问。今天真的发过的还不够「至少」那么多次时，被问到的好友不能选择不发。`
                + `好友刷朋友圈时发了帖也算真的发了一次。最多 0 = 不问；至少不会超过最多。（${AUTO_DAILY_MIN}–${AUTO_DAILY_MAX}）`)),
        range,
        used);
    // 受总开关管的三个勾选（关着时灰掉、值留着）
    const masterGroup = h('div', { 'data-fk': 'me-auto-under' },
        h('label', { class: 'ph-me-field check' }, proOn, h('span', { class: 'ph-me-label' }, '主动消息'),
            h('span', { class: 'ph-me-hint' }, '每次打开这个页面（或从别处切回来）会看看有没有好友该主动找你了，轮到的角色会被问一次要不要给你发消息，'
                + '问一次就是一次请求（花一次额度），它也可能决定不发。页面没打开时什么都不会发生。每个好友还可以在聊天右上角的菜单里单独关。')),
        proGroup,
        h('label', { class: 'ph-me-field check' }, calOn, h('span', { class: 'ph-me-label' }, '日历到点'),
            h('span', { class: 'ph-me-hint' }, '日历上给好友的事到点了，那个好友会被问一次（每个好友每次最多一次请求）。没勾时事项照样记在日历里、角色在聊天里照样能订，只是到点不自动发；'
                + '没勾期间到点的事，重新勾上后不补发。')),
        h('label', { class: 'ph-me-field check' }, momDaily, h('span', { class: 'ph-me-label' }, '刷朋友圈'),
            h('span', { class: 'ph-me-hint' }, '每个好友每天最多被问一次要不要发朋友圈 / 点赞 / 评论（一次一个、至少隔半小时，页面开着才会问），问一次就是一次请求（花一次额度），它也可能决定什么都不做。不占上面「每天问几次」的次数。')));
    const autoBox = h('section', { class: 'ph-me-autobox', 'data-fk': 'me-auto' },
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '自动消息'),
        h('label', { class: 'ph-me-field check' }, autoOn, h('span', { class: 'ph-me-label' }, '自动消息（总开关）'),
            h('span', { class: 'ph-me-hint' }, '一键开关下面三种：主动消息、日历到点、刷朋友圈。关掉后这三种都不会自己发请求；也可以只勾其中几种。'
                + '你自己点发送 / 重新生成 / 重试照常；你发朋友圈 / 评论后好友的回应归下面的「让好友回应」管，不受这个开关影响。')),
        masterNote,
        masterGroup,
        h('label', { class: 'ph-me-field check' }, momReact, h('span', { class: 'ph-me-label' }, '我发朋友圈 / 评论后让好友回应'),
            h('span', { class: 'ph-me-hint' }, '开着时，你发一条朋友圈，每个看得见它的好友会被问一次要不要点赞 / 评论，一个好友一次请求（发帖页会写明几次）；你评论好友的朋友圈，那个好友会被问一次要不要回你。关掉后你在朋友圈的操作不会发任何请求。')),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '朋友圈最多保留多少条'), momKeep,
            h('span', { class: 'ph-me-hint' }, `超出的最老的帖子（连同它们的评论和配图）会被清掉。改小以后，下次有新动态时才会清掉更早的。（${MOMENTS_KEEP_MIN}–${MOMENTS_KEEP_MAX}）`)));

    // ── 聊天记忆（2026-12-20，types.js「补记：手机聊天记忆」；PhoneRecord.memory，读写走 phone-store.js setMemorySettings）──
    // 两个开关 + 三个数字（控件和排版照上面「自动消息」那组现成的开关 / 数字行）。数字框清空 = 不改（退回原值）；「每个会话最多保留」清空 / 0 = 不限（存成 max: 0）。
    // 关着时三个数字照样能改（值留着，打开后照用）。会花额度：小字说明里明说「会多发一次请求」
    const memOn = h('input', { type: 'checkbox', 'aria-label': '聊天记忆', 'data-w': '', 'data-fk': 'mem-toggle' });
    const memEvery = h('input', { type: 'number', class: 'ph-me-input', min: MEM_EVERY_MIN, max: MEM_EVERY_MAX, step: 1, 'aria-label': '每多少条消息整理一次', 'data-w': '', 'data-fk': 'mem-every' });
    const memPick = h('input', { type: 'number', class: 'ph-me-input', min: MEM_PICK_MIN, max: MEM_PICK_MAX, step: 1, 'aria-label': '每次最多记几条', 'data-w': '', 'data-fk': 'mem-pick' });
    const memMax = h('input', { type: 'number', class: 'ph-me-input', min: 0, max: MEM_MAX_MAX, step: 1, placeholder: '不限', 'aria-label': '每个会话最多保留', 'data-w': '', 'data-fk': 'mem-max' });
    const memMerge = h('input', { type: 'checkbox', 'aria-label': '满了合并最早的', 'data-w': '', 'data-fk': 'mem-merge' });   // 2026-12-22；默认开，存 memory.merge: false = 关
    // 一次合并几条（用户 2026-12-22 加的）：排在「最多保留」下面。要比上限小：填大了数据层夹回来，显示夹过的值
    const memTake = h('input', { type: 'number', class: 'ph-me-input', min: MEM_MERGE_TAKE_MIN, max: MEM_MERGE_TAKE_MAX, step: 1, placeholder: String(MEM_MERGE_TAKE_DEFAULT), 'aria-label': '满了一次合并最早的几条', 'data-w': '', 'data-fk': 'mem-merge-take' });
    memMerge.addEventListener('change', async () => { await attempt(() => setMemorySettings({ merge: memMerge.checked })); syncMem(true); });
    memOn.addEventListener('change', async () => { await attempt(() => setMemorySettings({ on: memOn.checked })); syncMem(true); });
    const memNumber = (input, key, emptyMeans) => {
        input.addEventListener('change', async () => {
            const v = input.value.trim();
            if (v === '' && emptyMeans !== undefined) { await attempt(() => setMemorySettings({ [key]: emptyMeans })); return syncMem(true); }
            if (v === '' || !Number.isFinite(Number(v))) return syncMem(true);   // 清空 = 不改，退回原值
            await attempt(() => setMemorySettings({ [key]: Number(v) }));
            syncMem(true);   // 超范围的被数据层夹回来了：显示存下来的值
        });
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
    };
    memNumber(memEvery, 'every');
    memNumber(memPick, 'pick');
    memNumber(memMax, 'max', null);   // 清空 = 不限
    memNumber(memTake, 'mergeTake', null);   // 清空 = 回到默认
    const memBox = h('section', { class: 'ph-me-autobox', 'data-fk': 'me-mem' },
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '聊天记忆'),
        h('label', { class: 'ph-me-field check' }, memOn, h('span', { class: 'ph-me-label' }, '聊天记忆'),
            h('span', { class: 'ph-me-hint' }, '开着时，每攒够这么多条新消息，会多发一次请求让模型挑出值得记的事。记下的在聊天右上角菜单的「记忆」里看、改。')),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '每多少条消息整理一次'), memEvery,
            h('span', { class: 'ph-me-hint' }, `你和对方的消息都算。（${MEM_EVERY_MIN}–${MEM_EVERY_MAX}）`)),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '每次最多记几条'), memPick,
            h('span', { class: 'ph-me-hint' }, `（${MEM_PICK_MIN}–${MEM_PICK_MAX}）`)),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '每个会话最多保留'), memMax,
            h('span', { class: 'ph-me-hint' }, `空着或填 0 = 不限。（最多 ${MEM_MAX_MAX}）`)),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '满了一次合并最早的几条'), memTake,
            h('span', { class: 'ph-me-hint' }, `要比上面的上限小，空着 = ${MEM_MERGE_TAKE_DEFAULT}。（${MEM_MERGE_TAKE_MIN}–${MEM_MERGE_TAKE_MAX}）`)),
        h('label', { class: 'ph-me-field check' }, memMerge, h('span', { class: 'ph-me-label' }, '满了合并最早的几条（多发一次请求）'),
            h('span', { class: 'ph-me-hint' }, '条目攒满上限后，整理完会再发一次请求，把最早的那些合并成三分之一左右。'
                + `没有上限、或上限不到 ${MEM_MERGE_TAKE_MIN + 1} 时不会合并。关掉 = 超出时直接删掉最旧的。`)));
    // ── 分享划线时附带前文的字数（2026-12-20，PhoneRecord.bookCtxLen，phone-bookctx.js）：数字框，清空 = 不改；0 = 不带 ──
    const bookLen = h('input', { type: 'number', class: 'ph-me-input', min: 0, max: BOOK_CTX_MAX, step: 100, 'aria-label': '分享划线时附带前文的字数', 'data-w': '', 'data-fk': 'book-ctx-len' });
    bookLen.addEventListener('change', async () => {
        const v = bookLen.value.trim();
        if (v !== '' && Number.isFinite(Number(v))) await attempt(() => setBookCtxLen(Number(v)));
        syncMem(true);
    });
    bookLen.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); bookLen.blur(); } });
    const bookBox = h('section', { class: 'ph-me-autobox', 'data-fk': 'me-bookctx' },
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '分享划线'),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '分享划线时附带前文的字数'), bookLen,
            h('span', { class: 'ph-me-hint' }, `在 Reading 里把一段发给好友时，顺带把这段之前的这么多字给 TA 看（只在你发这条的那一次请求里带）。0 = 不带。（0–${BOOK_CTX_MAX}）`)));
    /** 合并的两个控件用不上时灰掉（值留着）。同 syncMaster：能不能改照写入闸，sync 里要在 applyBlocked 之后再调一次 */
    function syncMemOff() {
        const m = memorySettings(phoneMem.record), blocked = !!phoneWriteBlocked();
        memMerge.disabled = blocked || !m.max;                          // 没有上限 = 永远不会满，合不合并都一样
        memTake.disabled = blocked || !m.merge || !canMergeAt(m.max);   // 上限太小时勾选框还能点：取消它才会改成按上限删
    }
    function syncMem(force = false) {
        if (force || document.activeElement !== bookLen) bookLen.value = String(bookCtxLenOf(phoneMem.record));
        const m = memorySettings(phoneMem.record);
        memOn.checked = m.on;
        memMerge.checked = m.merge;
        if (force || document.activeElement !== memTake) memTake.value = String(m.mergeTake);
        syncMemOff();
        if (force || document.activeElement !== memEvery) memEvery.value = String(m.every);
        if (force || document.activeElement !== memPick) memPick.value = String(m.pick);
        if (force || document.activeElement !== memMax) memMax.value = m.max ? String(m.max) : '';
    }

    // ── 规则（2026-12-03，docs/NOTES.md「手机：规则开关」）：程序认的写法，文字只读，每条一个开关。
    // 2026-12-05 起九个开关都是全局设置 PhoneRecord.rules（只写关掉的；不在预设里，切预设不跟着变），读写走 phone-store.js setChatRule。
    // key = 存储里的名字（phone-data.js ALL_RULE_IDS）；id = data-fk 里用的名字（沿用 2026-12-03 的，界面不变）
    // 文字都是从各自的常量现取的，和发给模型的一字不差（表情的清单、搜图的来源是发送时才填的，这里按占位 / 基础版显示）
    const RULES = [
        { id: 'sticker', key: 'sticker', name: '表情', hint: '告诉对方有哪些表情可以发、怎么写。', text: () => STICKER_HINT },
        { id: 'transfer', name: '转账', hint: '对方可以给你转账、收你的转账。', text: () => TRANSFER_RULE },
        { id: 'takeout', name: '外卖', hint: '对方可以给你点外卖、确认收到外卖。', text: () => TAKEOUT_RULE },
        { id: 'appoint', name: '记日程', hint: '聊天里约好的事，对方可以记进日历。', text: () => CALENDAR_RULE },
        { id: 'avatar', name: '换头像', hint: '对方可以按你的要求换自己的聊天头像。', text: rec => avatarRule(ruleOn(rec, 'webImage')) + '\n\n群聊里是这一版：\n' + groupAvatarRule(ruleOn(rec, 'webImage')) },
        { id: 'moment', name: '朋友圈点赞评论', hint: '你在聊天里让对方去点赞 / 评论朋友圈时，对方可以照做。', text: () => MOMENT_CHAT_RULE + '\n\n群聊里是这一版：\n' + GROUP_MOMENT_CHAT_RULE },
        { id: 'member', name: '出入群（仅群聊）', hint: '群里的成员可以在剧情里踢人、退群、拉人、申请进群。', text: () => MEMBER_RULE },
        { id: 'quote', name: '引用消息', hint: '告诉对方可以针对之前的某句话引用着回复。关掉后不再告诉对方这种写法，但聊天里的引用照常显示、也照常发给对方。', text: () => QUOTE_RULE },
        { id: 'guess', name: `${GUESS_NAME}（仅私聊）`, hint: '告诉对方可以出题和你玩猜东西。关掉后不再告诉对方这种写法，但你照样能出题，对方写的出题 / 揭晓照常认。', text: () => GUESS_RULE },
        // 查书（2026-12-20，phone-booklook.js）：书架上有书才真的拼进请求（这里总显示）；开关只管教不教，对方写了照常查
        { id: 'book', name: '查书', hint: '告诉对方可以查你 Reading 书架上的书：对方写一行查书的标记，程序在书里搜相关段落给 TA 看（只在本机搜，不上传整本书）。书架是空的时不告诉对方。关掉后不再告诉对方这种写法，但对方写了照常查。', text: () => BOOK_RULE },
        // 只发聊天消息（2026-12-20，phone-data.js PLAIN_RULE）：只管教不教，没有对应的标记
        { id: 'plain', name: '只发聊天消息', hint: '不让对方在聊天里带状态栏、变量更新、代码块这类给正则用的格式。', text: () => PLAIN_RULE },
        { id: 'webimage', key: 'webImage', name: '让对方可以发网上的图片', hint: '开着时，对方想分享图片会单独写一行 [图片:关键词]，浏览器会拿关键词去搜一张图来显示（会让第三方的网页转文字服务知道关键词）。',
            text: () => webImageRule() + '\n\n（发送时会按你加的图片搜索接口补上可用的来源。）' },
        { id: 'webpage', key: 'webPage', name: '发链接时让对方看网页内容', hint: '开着时，你发的网址（一次最多前 2 个）会发给第三方的网页转文字服务，抓到的正文只在这一次请求里给对方看。这一条没有给对方的规则文字。',
            text: () => '（没有规则文字：开着时，网页正文会随这一次请求附在你的消息后面。）' },
    ];
    const ruleBoxes = {};
    const keyOf = r => r.key ?? r.id;
    let ruleChain = Promise.resolve();   // 保存排队一个一个做：rules 是整个对象一起换，连着拨两个开关时后一个要读到前一个写完的值
    const ruleRows = RULES.map(r => {
        const cb = h('input', { type: 'checkbox', 'aria-label': r.name, 'data-w': '', 'data-fk': `rule-${r.id}-on` });
        ruleBoxes[r.id] = cb;
        cb.addEventListener('change', () => {
            const want = cb.checked;
            ruleChain = ruleChain.then(async () => {
                await attempt(() => setChatRule(keyOf(r), want));
                syncRules();   // 被拒的退回显示
            });
        });
        return h('div', { class: 'ph-me-rule', 'data-fk': `rule-${r.id}` },
            h('label', { class: 'ph-me-field check' }, cb, h('span', { class: 'ph-me-label' }, r.name), h('span', { class: 'ph-me-hint' }, r.hint)),
            h('details', { class: 'ph-me-more' }, h('summary', null, '看规则原文'),
                h('p', { class: 'ph-me-dim', style: 'white-space:pre-wrap', 'data-fk': `rule-${r.id}-text` }, r.text(phoneMem.record))));
    });
    const ruleTexts = () => RULES.forEach(r => { const e = el.querySelector(`[data-fk="rule-${r.id}-text"]`); if (e) e.textContent = r.text(phoneMem.record); });
    const rulesBox = h('section', { class: 'ph-me-autobox', 'data-fk': 'me-rules' },
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '规则'),
        h('p', { class: 'ph-me-dim' }, '这些是程序认的写法，文字不能改。关掉一条 = 不再把这条告诉对方，对应的功能也不执行（已经在聊天里的转账、外卖、表情照常显示）。'),
        ...ruleRows);

    // ── 拍一拍（2026-12-09，phone-pat.js）：我的后缀（PhoneRecord.profile.patSuffix，跟着个人资料走、进备份）。离开输入框 / 回车就存，'' = 去掉 ──
    const patSuffix = h('input', { type: 'text', class: 'ph-me-input', maxLength: PAT_SUFFIX_MAX, placeholder: '比如：的肩膀', 'aria-label': '拍一拍的后缀', 'data-w': '', 'data-fk': 'me-pat-suffix' });
    const savePat = async () => {
        const v = patSuffix.value.replace(/\s+/g, ' ').trim();
        if (v === (phoneMem.record?.profile?.patSuffix ?? '')) return;
        await attempt(() => setPhoneProfile({ patSuffix: v }));
        patSuffix.value = phoneMem.record?.profile?.patSuffix ?? '';
    };
    patSuffix.addEventListener('change', savePat);
    patSuffix.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); patSuffix.blur(); } });
    const patBox = h('section', { class: 'ph-me-autobox', 'data-fk': 'me-pat' },
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '拍一拍'),
        h('label', { class: 'ph-me-field inline' }, h('span', { class: 'ph-me-label' }, '后缀'), patSuffix,
            h('span', { class: 'ph-me-hint' }, '别人拍你时显示在后面的字，比如「的肩膀」：会显示成「阿明 拍了拍你的肩膀」。空着 = 不加。')));

    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'background' }, note,
        h('h3', { class: 'ph-me-label ph-me-sechead' }, '聊天背景'), preview, status,
        h('div', { class: 'ph-me-btnrow' }, pickBtn, resetBtn, input),
        h('p', { class: 'ph-me-dim' }, '这是默认的聊天背景：没有单独指定背景的聊天都用这张；不设的话跟随当前的主题。想给某一个聊天单独换，在那个聊天右上角菜单的「聊天背景」里设。'),
        patBox, autoBox, memBox, bookBox, rulesBox);

    /** 规则的开关填回存下来的值（没写字段 = 开） */
    function syncRules() {
        for (const r of RULES) ruleBoxes[r.id].checked = ruleOn(phoneMem.record, keyOf(r));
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
        const s = normalizeAutoSettings(phoneMem.record?.auto) ?? {};
        proOn.checked = s.proactive !== false;   // 勾选显示的是它自己的值（总开关关着时也照实显示，只是灰掉）
        calOn.checked = s.calendar !== false;
        syncMaster();
    }

    /**
     * 灰掉：总开关关着 → 三个勾选和主动消息的数字项都灰（值留着、不能改），出一行说明；「主动消息」没勾 → 它下面的数字项灰。
     * 其余时候能不能改照写入闸（只读 / 停止保存 / 正在恢复时灰，同 applyBlocked）
     */
    function syncMaster() {
        const on = autoSettings(phoneMem.record).on;
        const pro = on && proOn.checked;
        masterNote.hidden = on;
        masterGroup.style.opacity = on ? '' : '.5';
        proGroup.style.opacity = pro || !on ? '' : '.5';   // 总开关关着时外层已经半透明，不再叠一层
        const blocked = !!phoneWriteBlocked();
        for (const c of [proOn, calOn, momDaily]) c.disabled = !on || blocked;
        for (const c of [daily, dailyMin]) c.disabled = !pro || blocked;
    }

    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';   // 清掉：同一张图再选一次也要能触发 change
        if (!file) return;
        const ok = await attempt(async () => {
            const img = await readBackgroundImage(file);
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
        syncMem();
        syncRules();
        if (document.activeElement !== patSuffix) patSuffix.value = phoneMem.record?.profile?.patSuffix ?? '';
        status.textContent = hasWall() ? '现在用的是你选的图片。' : '现在跟随主题（没有设置图片）。';
        applyBlocked(el);
        syncMaster(); syncMemOff();   // 写在 applyBlocked 之后：总开关关着 / 用不上合并时那几项不被它重新放开
        if (!hasWall()) resetBtn.disabled = true;   // 没有可恢复的：灰掉（写在 applyBlocked 之后，不被它覆盖）
    }

    return { el, render: async () => sync(), sync };
}
