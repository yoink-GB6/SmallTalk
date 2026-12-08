// 「Me」→「接口」：选手机聊天用哪个模型；下面是「图片搜索」一组（用户自己加的搜图服务，2026-11-29，见 me-imgsearch.js）。
// 手机聊天的模型：「跟随 RP」= 用 RP 聊天的那个（modelRef 不写）；「另选一个」= 单独存一个接口 + 模型。
// 接口和 key 本身不在这里配：下面的链接去手机 Settings 的「接口」页。
// 选择器直接用 model-picker.js 现成的那个（和右侧「预设」页顶上、记忆页的同一个），所以接口列表怎么读、没读回来怎么办、key 不外露，都不用在这里操心：
// 列表还没读回来时我们不画选择器，写「读取中…」，免得把「还没读回来」误说成「没有接口」。

import { h } from '../../dom.js';
import { state } from '../../state.js';
import { renderModelPicker, endpointById, endpointsLoading, refProblem, endpointList } from '../../model-picker.js';
import { isBuiltinId } from '../../../openai-shared.js';
import { openSettings } from '../phone.js';   // 循环依赖（phone → apps → chat-app → me → 本文件）：只在点击时调用
import { phoneMem, setPhoneModelRef, phoneWriteBlocked } from '../phone-store.js';
import { applyBlocked, attempt, blockNote } from './me-common.js';
import { makeImgSearchSection } from './me-imgsearch.js';

export function makeModel() {
    const note = blockNote();
    const imgs = makeImgSearchSection();
    const followBtn = h('button', { class: 'btn ph-me-seg', type: 'button', 'data-w': '', 'data-fk': 'me-model-follow', onclick: () => attempt(() => setPhoneModelRef(null)).then(sync) }, '跟随 RP');
    const ownBtn = h('button', { class: 'btn ph-me-seg', type: 'button', 'data-w': '', 'data-fk': 'me-model-own', onclick: pickOwn }, '另选一个');
    const info = h('p', { class: 'ph-me-dim', 'data-fk': 'me-model-info' });
    const box = h('div', { class: 'ph-me-modelbox', 'data-fk': 'me-model-picker' });
    const link = h('button', { class: 'linkbtn ph-me-link', type: 'button', 'data-fk': 'me-model-link', onclick: () => openSettings('#tab-provider') }, '去 Settings 配接口和 key');
    const el = h('div', { class: 'ph-me-sub', 'data-sub': 'model' }, note,
        h('p', { class: 'ph-me-dim' }, '手机聊天用哪个模型：和 RP 用同一个，或者单独选一个。'),
        h('div', { class: 'ph-me-seggroup', role: 'group', 'aria-label': '手机聊天用的模型' }, followBtn, ownBtn),
        info, box, link, imgs.el);

    /**
     * 切到「另选」：RP 现在的选择能用就拿它当起点，再让用户改（存下来之后选择器才出现）。
     * RP 那边没选好（2026-12-02，用户：RP 没配好时不该逼人先去配 RP）：不照抄那个坏掉的引用，改从第一个就绪的、用户自己加的接口起步
     * （模型留空 → 选择器上是「还没选模型」，点一下就能选）；一个用户接口都没有就还是照抄（选择器会说「还没添加接口」，下面有去 Settings 的链接）。
     */
    function pickOwn() {
        if (phoneMem.record?.modelRef) return;
        const rp = state.chatModel ?? { endpoint: '', model: '' };
        let start = { endpoint: rp.endpoint ?? '', model: rp.model ?? '' };
        if (refProblem(rp) || !endpointById(rp.endpoint)) {
            const ep = endpointList().find(e => !isBuiltinId(e.id) && e.ready);
            if (ep) start = { endpoint: ep.id, model: '' };
        }
        attempt(() => setPhoneModelRef(start)).then(sync);
    }

    let pickerBlocked = false;   // 上一次画选择器时是不是灰着的（灰过的，能写了要强制重画才会恢复）
    function sync() {
        const ref = phoneMem.record?.modelRef ?? null;
        followBtn.setAttribute('aria-pressed', String(!ref));
        ownBtn.setAttribute('aria-pressed', String(!!ref));
        followBtn.classList.toggle('primary', !ref);   // 选中的那一档 = 公共的 .primary（各主题只装扮 button.primary，不用再认 aria-pressed）
        ownBtn.classList.toggle('primary', !!ref);
        if (endpointsLoading()) {
            // 接口列表还在读（页面刚打开）：不下任何「没有接口 / 已删除」的结论
            info.textContent = '读取接口列表中…';
            box.replaceChildren();
            box.__sig = undefined;   // 下次画选择器时要真重画
        } else if (!ref) {
            const rp = state.chatModel;
            const ep = endpointById(rp?.endpoint);
            info.textContent = refProblem(rp) || !ep ? 'RP 那边还没选好模型，手机跟着它现在也用不了。点上面的「另选一个」，直接给手机选一个接口和模型就能用（不用先去配 RP）。'
                : `现在跟随 RP：${ep.name}${rp.model ? ' · ' + rp.model : ''}`;
            box.replaceChildren();
            box.__sig = undefined;
        } else {
            info.textContent = '手机聊天单独用下面这个：';
            if (pickerBlocked && !phoneWriteBlocked()) box.__sig = undefined;
            renderModelPicker(box, { value: ref, fixAt: '#tab-provider', onChange: r => attempt(() => setPhoneModelRef(r)).then(v => { if (v === undefined) sync(); }) });
        }
        const why = applyBlocked(el);
        pickerBlocked = !!why;
        if (why) for (const c of box.querySelectorAll('select, button')) c.disabled = true;   // 选择器不是我们建的，没有 data-w：这里补灰掉
    }

    return { el, render: async () => { sync(); imgs.render(); }, sync: () => { sync(); imgs.render(); } };
}
