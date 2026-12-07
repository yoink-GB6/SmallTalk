// 群聊的几个弹框（2026-11-30；契约 types.js「群聊」，数据层 ../phone-store.js 的 createGroup / setGroupOptions / addGroupMembersTo / removeGroupMemberFrom）：
//   openNewGroup()          「+」→「新建群聊」：第一步从全部角色卡里勾（2–9 个；好友在前，没加好友的在后带「未加好友」，2026-12-03），第二步是一页设定（群名、我的介绍、每个成员的描述、世界书条目）
//   openGroupSettings(id)   群聊右上角菜单「群设定」：同一页设定（不含我的介绍——那个和私聊一样走「我的介绍」菜单）
//   openGroupMembers(id)    群聊右上角菜单「成员」：移除成员 / 加人（候选同建群）
// 这里不发任何请求：建群后要不要让大家先说一句（我的介绍不空时）是 chat-room.js startReply 的事，和加好友一样；
// 加人 / 移人成功后让成员接话的那一次请求是 chat-room.js startMemberReply 的事（2026-12-03，群通知条在数据层写）。
// 名字、条目标题都是不可信内容：一律经 h() 当文字放。UI 模块之间有故意保留的循环依赖：顶层只放声明，兄弟模块的函数只在函数体里调用。

import { h, toast } from '../../dom.js';
import {
    phoneWriteBlocked, getSession, groupCandidates, createGroup, setGroupOptions, addGroupMembersTo, removeGroupMemberFrom, groupWorldChoices, deleteSession,
} from '../phone-store.js';
import { INTRO_MAX } from '../../../phone-data.js';
import { GROUP_MIN_MEMBERS, GROUP_MAX_MEMBERS, GROUP_NAME_MAX, mergeOffKeys } from '../../../phone-group.js';
import { avatarEl, cardInfo, openDialog, askConfirm, memberAvatarUrl } from './chat-ui.js';
import { openChatSession } from './chat-app.js';
import { startReply, startMemberReply, roomSessionId, roomLeftAndBack } from './chat-room.js';

/**
 * 一页群设定（建群的第二步、「群设定」共用）。返回 {node, read}：read() = {name, noDesc, noWi}（没勾的成员描述 / 世界书条目）。
 * 保存时「没勾的集合」= (旧的 − 这次列表里出现过的) ∪ 这次勾掉的（phone-group.js mergeOffKeys）：这次没出现在列表里的条目（那本书暂时停用 / 改了范围、成员的卡关了自带世界书……），
 *   以前取消过的状态原样保留；取条目列表出错时不改 noWi（read() 的结果里没有 noWi，而不是当成空列表）。
 * 世界书条目：这些成员能用到的、去重后的（phone-store.js groupWorldChoices，和私聊同一个函数逐成员取），默认全勾；
 *   一项可能来自好几处（同一本书 / 内容完全相同），勾掉时它的全部「来源钥匙」都记进 noWi。
 */
async function settingsForm({ cardIds, cards, name = '', noDesc = [], noWi = [], withIntro = false }) {
    let wiFailed = false;
    const choices = await groupWorldChoices(cardIds).catch(e => { wiFailed = true; console.warn('[群聊] 世界书条目没取出来', e?.message ?? e); return []; });
    const off = new Set(noWi), noD = new Set(noDesc);
    const nameIn = h('input', { type: 'text', class: 'ph-me-input ph-grp-name', 'data-fk': 'grp-name', maxLength: GROUP_NAME_MAX, value: name,
        placeholder: cardIds.map(id => cards.get(id)?.name ?? '').filter(Boolean).join('、') });
    const intro = withIntro ? h('textarea', { class: 'ph-chat-dlg-text', 'data-fk': 'grp-intro', rows: 3, maxLength: INTRO_MAX, placeholder: '你在这个群里是谁、和大家什么关系，再打个招呼（可以空着）' }) : null;
    const myName = withIntro ? h('input', { type: 'text', class: 'ph-me-input', 'data-fk': 'group-myname', maxLength: 30, placeholder: '对方知道的你的名字，留空就只用网名' }) : null;
    const descBoxes = cardIds.map(id => {
        const cb = h('input', { type: 'checkbox', 'data-fk': `grp-desc:${id}`, value: id });
        cb.checked = !noD.has(id);
        return h('label', { class: 'ph-grp-check' }, cb, `${cards.get(id)?.name ?? '（还不是好友）'} 的角色描述`);
    });
    const srcText = it => [...new Set(it.sources.map(s => (s.book ? `《${s.book}》` : `${cards.get(s.cardId)?.name ?? '?'} 自带`)))].join('、');
    const wiBoxes = choices.map((it, i) => {
        const cb = h('input', { type: 'checkbox', 'data-fk': 'grp-wi', 'data-i': String(i), 'data-keys': it.keys.join('\n') });
        cb.checked = !it.keys.some(k => off.has(k));
        return h('label', { class: 'ph-grp-check' }, cb, h('span', null, it.label, h('small', { class: 'dim' }, `　${srcText(it)}`)));
    });
    const node = h('div', { class: 'ph-grp-form' },
        h('label', { class: 'ph-chat-add-label' }, '群名（可以空着：显示成员的名字）', nameIn),
        myName ? h('label', { class: 'ph-chat-add-label' }, '姓名', myName) : null,
        intro ? h('label', { class: 'ph-chat-add-label' }, '我的介绍（会作为第一条消息发进群里，之后每次聊天大家都记得）', intro) : null,
        h('p', { class: 'imp-lead' }, '每个成员的角色描述（取消 = 只告诉模型名字）：'),
        h('div', { class: 'ph-grp-list', 'data-fk': 'grp-desc-list' }, descBoxes),
        h('p', { class: 'imp-lead' }, `世界书条目（${choices.length} 条，已去重；取消的永远不参与）：`),
        h('div', { class: 'ph-grp-list ph-grp-wi', 'data-fk': 'grp-wi-list' },
            wiFailed ? [h('p', { class: 'dim', 'data-fk': 'grp-wi-failed' }, '世界书条目没读出来（这次保存不会改世界书的勾选）。')]
                : wiBoxes.length ? wiBoxes : [h('p', { class: 'dim', 'data-fk': 'grp-wi-none' }, '这些成员没有能用的世界书条目。')]));
    const read = () => ({
        name: nameIn.value,
        ...(intro ? { intro: intro.value } : {}),
        ...(myName ? { myName: myName.value } : {}),
        noDesc: mergeOffKeys(noDesc, cardIds, descBoxes.map(l => l.querySelector('input')).filter(cb => !cb.checked).map(cb => cb.value)),
        ...(wiFailed ? {} : { noWi: mergeOffKeys(noWi, choices.flatMap(it => it.keys), wiBoxes.map(l => l.querySelector('input')).filter(cb => !cb.checked).flatMap(cb => cb.dataset.keys.split('\n'))) }),
    });
    return { node, read };
}

/**
 * 候选名单（phone-store.js groupCandidates：好友在前、没加好友的在后）再按界面上的卡顺序排一下没加好友的那部分
 * （groupCandidates 给的是存储里卡 id 的顺序，和「添加朋友」里看到的顺序不一样）。只列 cardInfo 里有名字的卡。
 */
function orderedCandidates(list, cards) {
    const rank = new Map([...cards.keys()].map((id, i) => [id, i]));
    const known = list.filter(f => cards.has(f.cardId));
    return [...known.filter(f => f.friend), ...known.filter(f => !f.friend).sort((a, b) => rank.get(a.cardId) - rank.get(b.cardId))];
}

/** 没加好友的候选后面的小标记（2026-12-03：没加好友的也能拉进群，只存在于群里） */
const notFriendTag = f => (f.friend ? null : h('small', { class: 'badge ph-grp-tag', 'data-fk': `grp-notfriend:${f.cardId}` }, '未加好友'));

/** 「+」→「新建群聊」 */
export async function openNewGroup() {
    let friends, cards;
    try { [friends, cards] = await Promise.all([groupCandidates(), cardInfo({ fresh: true })]); friends = orderedCandidates(friends, cards); }
    catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    const blocked = phoneWriteBlocked();
    const { overlay, panel, close, result } = openDialog('chat-group-dialog', '新建群聊');
    const body = h('div', { class: 'bk-body imp-body ph-chat-add' });
    const foot = h('div', { class: 'bk-foot' });
    const cancel = h('button', { type: 'button', 'data-fk': 'grp-cancel', onclick: () => close(null) }, '取消');
    panel.append(body, foot);
    document.body.append(overlay);
    if (friends.length < GROUP_MIN_MEMBERS) {
        body.append(h('p', { 'data-fk': 'grp-too-few' }, `建群至少要有 ${GROUP_MIN_MEMBERS} 张角色卡（现在有 ${friends.length} 张）。先去 Meetup 导入或写一张卡。`));
        foot.append(cancel);
        cancel.focus();
        return;
    }
    // 第一步：勾好友
    const picked = [];
    const next = h('button', { type: 'button', class: 'primary', 'data-fk': 'grp-next', disabled: true }, '下一步');
    const count = h('p', { class: 'dim', 'data-fk': 'grp-count' });
    const paintCount = () => { count.textContent = `已选 ${picked.length} 个（${GROUP_MIN_MEMBERS}–${GROUP_MAX_MEMBERS} 个）`; next.disabled = picked.length < GROUP_MIN_MEMBERS; };
    const picks = friends.map(f => {
        const c = cards.get(f.cardId);
        const b = h('button', { type: 'button', class: 'ph-chat-pick', 'data-fk': `grp-pick:${f.cardId}`, 'data-friend': f.friend ? '1' : '0', role: 'checkbox', 'aria-checked': 'false',
            onclick: () => {
                const i = picked.indexOf(f.cardId);
                if (i >= 0) picked.splice(i, 1);
                else if (picked.length >= GROUP_MAX_MEMBERS) { toast(`一个群最多 ${GROUP_MAX_MEMBERS} 个成员`); return; }
                else picked.push(f.cardId);
                b.setAttribute('aria-checked', String(picked.includes(f.cardId)));
                paintCount();
            } }, avatarEl('', c?.name ?? '?'), h('span', null, c?.name ?? '角色'), notFriendTag(f));
        memberAvatarUrl(f.cardId, cards).then(u => { if (u) b.firstChild.replaceWith(avatarEl(u, c?.name ?? '?')); }).catch(() => {});
        return b;
    });
    body.append(h('p', { class: 'imp-lead' }, '选几个拉进群（没加好友的也行：TA 只在群里出现，不会有私聊）：'), h('div', { class: 'ph-chat-picks', role: 'group', 'aria-label': '群成员候选' }, picks), count);
    foot.append(cancel, next);
    paintCount();
    picks[0]?.focus();
    // 第二步：设定
    next.addEventListener('click', async () => {
        const ids = [...picked];
        const form = await settingsForm({ cardIds: ids, cards, withIntro: true });
        const back = h('button', { type: 'button', 'data-fk': 'grp-back', onclick: () => { body.replaceChildren(...step1); foot.replaceChildren(cancel, next); } }, '上一步');
        const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'grp-create', disabled: !!blocked, title: blocked || null, onclick: () => close({ cardIds: ids, ...form.read() }) }, '建群');
        step1 = [...body.childNodes];
        body.replaceChildren(form.node, ...(blocked ? [h('p', { class: 'ph-chat-blocked' }, blocked)] : []));
        foot.replaceChildren(back, cancel, ok);
    });
    let step1 = [];
    const spec = await result;
    if (!spec?.cardIds) return;
    let s;
    try { s = await createGroup(spec); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    await openChatSession(s.id);
    // 我的介绍不空：它已经作为第一条消息发进群了，紧接着让大家回一次（同加好友）。开头那条「A、B加入了群聊」的通知不算（建群只写通知、不发请求）
    if (s.messages.some(m => m.role === 'user')) startReply(s.id);
}

/** 群聊右上角「群设定」：群名、每个成员的描述、世界书条目。改完之后的请求就按新的来 */
export async function openGroupSettings(id) {
    const s = await getSession(id);
    if (!s?.group) return;
    const cards = await cardInfo().catch(() => new Map());
    const blocked = phoneWriteBlocked();
    const form = await settingsForm({ cardIds: s.cards, cards, name: s.group.name ?? '', noDesc: s.group.noDesc ?? [], noWi: s.group.noWi ?? [] });
    const { overlay, panel, close, result } = openDialog('chat-group-settings', '群设定');
    const cancel = h('button', { type: 'button', 'data-fk': 'grp-cancel', onclick: () => close(null) }, '取消');
    const ok = h('button', { type: 'button', class: 'primary', 'data-fk': 'grp-save', disabled: !!blocked, title: blocked || null, onclick: () => close(form.read()) }, '保存');
    panel.append(h('div', { class: 'bk-body imp-body ph-chat-add' }, form.node, ...(blocked ? [h('p', { class: 'ph-chat-blocked' }, blocked)] : [])), h('div', { class: 'bk-foot' }, cancel, ok));
    document.body.append(overlay);
    const patch = await result;
    if (!patch) return;
    try { await setGroupOptions(id, patch); toast('已保存：从下一次回复起按新的设定'); } catch (e) { toast(e?.message ?? String(e), 'error'); }
}

/** 群聊右上角「成员」：移除成员、从好友里加人（最多 9 个成员）。移除最后一个 = 先确认、再删除群聊 */
export async function openGroupMembers(id) {
    const { overlay, panel, close } = openDialog('chat-group-members', '群成员');
    const body = h('div', { class: 'bk-body imp-body ph-chat-add' });
    panel.append(body, h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'grp-close', onclick: () => close(null) }, '关闭')));
    document.body.append(overlay);
    const paint = async () => {
        const s = await getSession(id);
        if (!s?.group) { close(null); return; }
        const [cards, friends] = await Promise.all([cardInfo().catch(() => new Map()), groupCandidates().catch(() => [])]);
        const blocked = phoneWriteBlocked();
        const rows = s.cards.map(cid => h('div', { class: 'ph-grp-member', 'data-fk': `grp-member:${cid}` },
            avatarEl('', cards.get(cid)?.name ?? '?'), h('span', { class: 'ph-grp-grow' }, cards.get(cid)?.name ?? '（角色卡已删除）'),
            h('button', { type: 'button', class: 'danger', 'data-fk': `grp-remove:${cid}`, disabled: !!blocked, title: blocked || null, onclick: () => removeOne(s, cid, cards) }, '移除')));
        const free = orderedCandidates(friends, cards).filter(f => !s.cards.includes(f.cardId));
        const addPicked = new Set();
        const addBtn = h('button', { type: 'button', class: 'primary', 'data-fk': 'grp-add-ok', disabled: true }, '加进群');
        const adds = free.map(f => {
            const cb = h('input', { type: 'checkbox', 'data-fk': `grp-add:${f.cardId}`, disabled: !!blocked,
                onchange: () => { if (cb.checked) addPicked.add(f.cardId); else addPicked.delete(f.cardId); addBtn.disabled = !addPicked.size; } });
            return h('label', { class: 'ph-grp-check', 'data-friend': f.friend ? '1' : '0' }, cb, cards.get(f.cardId)?.name ?? '角色', notFriendTag(f));
        });
        addBtn.addEventListener('click', async () => {
            let ok = false;
            try { await addGroupMembersTo(id, [...addPicked]); toast('已加进群'); ok = true; } catch (e) { toast(e?.message ?? String(e), 'error'); }
            // 群通知已经写进聊天了；再发【一次】请求让成员接话（不能发就不发，见 chat-room.js startMemberReply）
            if (ok) startMemberReply(id).catch(e => console.warn(e));
            paint();
        });
        body.replaceChildren(
            h('p', { class: 'imp-lead' }, `成员（${s.cards.length} / ${GROUP_MAX_MEMBERS}）：`), h('div', { class: 'ph-grp-list' }, rows),
            h('p', { class: 'imp-lead' }, '加人（没加好友的也行）：'),
            free.length ? h('div', { class: 'ph-grp-list' }, adds) : h('p', { class: 'dim', 'data-fk': 'grp-add-none' }, '所有角色都已经在群里了。'),
            ...(free.length ? [addBtn] : []),
            ...(blocked ? [h('p', { class: 'ph-chat-blocked' }, blocked)] : []));
        for (const [k, row] of rows.entries()) memberAvatarUrl(s.cards[k], cards).then(u => { if (u) row.firstChild.replaceWith(avatarEl(u, cards.get(s.cards[k])?.name ?? '?')); }).catch(() => {});
    };
    const removeOne = async (s, cid, cards) => {
        const name = cards.get(cid)?.name ?? '这个成员';
        if (s.cards.length === 1) {
            if (!await askConfirm({ title: '删除这个群聊？', text: `群里只剩「${name}」一个成员了：移除后群就没有成员了，会删除这个群聊（聊天记录和收藏一起删掉）。`, ok: '删除群聊' })) return;
            try { await deleteSession(id); } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
            close(null);
            if (roomSessionId() === id) roomLeftAndBack();
            return;
        }
        if (!await askConfirm({ title: `把「${name}」移出群？`, text: 'TA 以前在群里说过的话会留着。', ok: '移除' })) return;
        let ok = false;
        try { await removeGroupMemberFrom(id, cid); ok = true; } catch (e) { toast(e?.message ?? String(e), 'error'); }
        if (ok) startMemberReply(id).catch(e => console.warn(e));
        paint();
    };
    paint();
}
