// 聊天画面「⋯」菜单里的「拼装」：只读地看「现在发送的话，会发给模型什么」。
//
// 做法和真正发送时一样：phonePromptFor(session) 拿到这次的全部参数，buildPhonePrompt(args) 拼出消息列表——
// 不自己另拼一份，免得看到的和实际发出去的对不上。只读：不能改，要改去改聊天预设 / 我的介绍 / 气泡本身。
// 内容一律 textContent（卡的描述、世界书、聊天内容都是外来文字），保留换行，长的在框里滚。
// 模型名的显示照 Me →「接口」页：找不到接口 / 有问题都说「还没选好模型」（网页版不会冒出命令行类接口的名字），不显示任何 key。

import { h, toast } from '../../dom.js';
import { endpointById, endpointsLoading, refProblem } from '../../model-picker.js';
import { buildPhonePrompt } from '../../../phone-prompt.js';
import { messageTokens } from '../../../assemble.js';
import { phonePromptFor } from '../phone-gen.js';
import { promptContentText, PHOTO_TOKENS } from '../../../phone-photo.js';
import { openDialog } from './chat-ui.js';

const ROLE_NAME = { system: '系统', user: '我', assistant: '对方' };

/** 模型一行字（照 me-model.js 的写法） */
function modelText(ref) {
    if (endpointsLoading()) return '读取接口列表中…';
    const ep = endpointById(ref?.endpoint);
    if (refProblem(ref) || !ep) return '还没选好模型';
    return `${ep.name}${ref.model ? ' · ' + ref.model : ''}`;
}

/** @param {object} session 会话（phone-store 的 getSession 拿到的那份） */
export async function openAssembly(session) {
    let ctx, built;
    try {
        ctx = await phonePromptFor(session);
        built = buildPhonePrompt(ctx.args);
    } catch (e) { toast(e?.message ?? String(e), 'error'); return; }
    // 带图片的消息 content 是内容块数组（2026-11-29）：这里一律换成文字版，图片显示「[图片：这次会发给模型]」，不把 data URL 打出来
    const msgs = built.messages.map(m => ({ role: m.role, content: promptContentText(m.content) }));
    // 估算 token：和拼装时的上限判断同一把尺（messageTokens 默认的估算；每张图另按 PHOTO_TOKENS 算）
    const tokens = msgs.reduce((n, m) => n + messageTokens(m), 0) + (built.photos ?? 0) * PHOTO_TOKENS;
    const bits = [`共 ${msgs.length} 条消息`, `约 ${tokens} token`,
        built.dropped ? `因为长度上限，这次只带了最近 ${built.keptBubbles} 个气泡` : '没有气泡被上限挡掉',
        built.overflow ? '系统提示本身就超出了上限' : null,
        built.photos ? `带 ${built.photos} 张图片` : null,
        // 关联的 RP 存档（2026-12-09，phone-link.js）：那段在「末尾 · 系统说明」框里
        ctx.args.rpMemory ? '带了关联存档的 RP 记忆（在末尾的系统说明里）' : session.rpChat ? '关联的存档还没有记忆摘要，这次不带' : null,
        `模型：${modelText(ctx.modelRef)}`].filter(Boolean);
    const { overlay, panel, close } = openDialog('chat-assembly-dialog', '拼装');
    // 三个框（2026-11-29 用户定的：以前一条消息一栏，300 个气泡就是 300 栏）：
    //   开头的系统提示一个框；中间的全部历史一个框（按顺序，每条前面标「我 / 对方」，@深度插进来的世界书条目标「系统」，框里自己滚）；
    //   末尾的系统说明（时间、主动消息说明、换头像的提醒……）一个框。没有末尾那条时只有两个框。
    const hasTail = msgs.length > 1 && msgs[msgs.length - 1].role === 'system';
    const head = msgs[0];
    const middle = msgs.slice(1, hasTail ? -1 : undefined);
    const box = (fk, title, ...kids) => h('section', { class: 'ph-asm-msg', 'data-fk': fk }, h('h4', null, title), ...kids);
    const list = h('div', { class: 'ph-asm-list', 'data-fk': 'chat-assembly-list' },
        head ? box('chat-assembly-head', '开头 · 系统提示', h('pre', null, head.content)) : null,
        box('chat-assembly-history', `聊天记录 · ${middle.length} 条消息`,
            h('div', { class: 'ph-asm-history' }, middle.length ? middle.map(m => h('div', { class: `ph-asm-line ${m.role}` },
                h('b', { class: 'ph-asm-who' }, `${ROLE_NAME[m.role] ?? m.role}：`), h('span', { class: 'ph-asm-text' }, m.content)))
                : h('p', { class: 'dim' }, '（没有聊天记录）'))),
        hasTail ? box('chat-assembly-tail', '末尾 · 系统说明', h('pre', null, msgs[msgs.length - 1].content)) : null);
    const body = h('div', { class: 'bk-body imp-body' },
        h('p', { class: 'dim ph-asm-sum', 'data-fk': 'chat-assembly-summary' }, bits.join('，') + '。'),
        ctx.notes.length ? h('p', { class: 'dim' }, ctx.notes.join('；')) : null,
        h('p', { class: 'dim' }, '只读：这是「现在发送」会发给模型的内容，不会真的发。'),
        list);
    panel.append(body, h('div', { class: 'bk-foot' }, h('button', { type: 'button', 'data-fk': 'chat-assembly-close', onclick: () => close(null) }, '关闭')));
    document.body.append(overlay);
}
