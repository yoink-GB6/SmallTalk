// Alter 的提示怎么拼（2027-01-02；契约 types.js「补记：Alter」）。历史、程序规则、上下文上限都是 phone-prompt.js buildPhonePrompt 现成的，
// 这里只把 Alter 自己的条目和素材换成它认的条目（args.blocks），并给出它要的其余参数。纯函数，Node 里可测（test/alter.test.mjs）。

import { ALTER_NAME, alterBlockName } from './alter-data.js';
import { SAMPLE_KINDS } from './alter-sample.js';
import { PHONE_USER_FALLBACK } from './phone-data.js';
import { freshUserMessages } from './phone-queue.js';

/** 一条 user 消息都没有时补的那一句（很多接口不收只有 system 的请求） */
export const ALTER_OPENER = '（对方还没说话，你先开口）';

/**
 * 和 Alter 无关的规则一律当关着：不教，回复里万一写了对应的标记也不执行（phone-gen.js 按同一份 rules 判断）。
 * 约定、群成员另有 appoint / group 参数管。
 */
export const alterRules = rules => ({ ...(rules ?? {}), appoint: false, avatar: false, moment: false, member: false });

/**
 * 条目 + 素材 → buildPhonePrompt 的 args.blocks：关着的、空的不出；素材是 raw（原话，不过宏）；聊天记录的占位永远留着（它定的是前后位置）。
 * @param {Object[]} blocks   alter-data.js alterSettings(...).blocks
 * @param {{chat: string[], post: string[], think: string[]}} sample
 */
export function alterPromptBlocks(blocks, sample) {
    return blocks.flatMap(b => {
        if (b.id === 'history') return [{ id: b.id, marker: 'history' }];
        if (!b.enabled) return [];
        if (b.id === 'rules') return [{ id: b.id, marker: 'rules' }];
        if (SAMPLE_KINDS.includes(b.id)) return sample[b.id]?.length ? [{ id: b.id, raw: true, enabled: true, content: `【${alterBlockName(b)}】\n${sample[b.id].join('\n')}` }] : [];
        if (!b.content.trim()) return [];
        return [{ id: b.id, enabled: true, content: b.id === 'about' ? `【ta 写的自我介绍】\n${b.content}` : b.content }];
    });
}

/**
 * buildPhonePrompt 的参数里 Alter 特有的那些（表情、规则、图、网页、时间由 phone-gen.js 照 Chat 的老路加上）。
 * 没有卡、没有世界书、不带手机个人资料：{{char}} = Alter，{{user}} = 「对方」。
 * @param {{session: Object, preset: Object, blocks: Object[], sample: Object}} o   preset：只用里面的数字和采样参数（条数、上限、温度……），它自己的条目不用
 */
export function alterPromptArgs({ session, preset, blocks, sample }) {
    const keep = blocks.find(b => b.id === 'history')?.enabled !== false;
    return {
        preset, cards: [{ name: ALTER_NAME }], persona: { name: PHONE_USER_FALLBACK, description: '' }, worldEntries: [],
        messages: keep ? session.messages : freshUserMessages(session.messages),   // 关着聊天记录：只带这次要回的
        blocks: alterPromptBlocks(blocks, sample), opener: ALTER_OPENER,
    };
}
