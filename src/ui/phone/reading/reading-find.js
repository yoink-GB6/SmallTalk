// Reading 阅读画面里的书内搜索（2026-12-30）：搜索栏、上一个 / 下一个、正文里标出命中。纯逻辑在 reading.js（findInBook）。
//
// 只在内存：关键词和结果不存任何地方，不发任何请求，只读页照样能搜。
// 搜的是整本书（segs），标只标窗口里渲染着的那几段（名字 rd-find / rd-find-cur / rd-find-flash，只改底色，划线、评论的线照旧叠在上面）。
// 本模块是叶子：滚动、窗口、后退键都由 reading-reader.js 通过 host 给进来。

import { h } from '../../dom.js';
import { buildFindBar } from '../../find-bar.js';
import { findInBook, findInText, foldCase } from '../../../reading.js';

const WAIT = 200;          // 输入停手多久才搜
const FLASH_MS = 1200;
const NAME = 'rd-find', NAME_CUR = 'rd-find-cur', NAME_FLASH = 'rd-find-flash';
const supported = () => typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight !== 'undefined';

let host = null;     // {segs(), rendered() → 段号[], textNode(i), top() → {seg, off}, visibleAt(seg, off, len), reveal(seg, off, len), changed()}
const el = {};
let open = false;
let needle = '';     // 上一次搜完的关键词（已过 foldCase）：正文里标的就是它
let hits = [], idx = -1, more = false;
let seq = 0, timer = 0, flashTimer = 0;
let running = null;  // 正在跑的那次搜索
let folds = new Map();   // 段号 → 小写副本（换书就丢）

export const findOpen = () => open;

/** 建搜索栏（只建一次），返回节点；默认藏着 */
export function buildFind(h0) {
    host = h0;
    const { bar, input } = buildFindBar({ fk: 'rd-find', placeholder: '在这本书里搜', inputLabel: '搜索这本书的正文', onInput: () => onInput(), onClose: () => closeFind() });
    const close = bar.querySelector('[data-fk="rd-find-close"]');
    const btn = (fk, label, dir) => h('button', { type: 'button', class: 'btn rd-findbtn', 'data-fk': fk, disabled: true, onclick: () => step(dir) }, label);
    el.count = h('span', { class: 'dim rd-findcount', 'data-fk': 'rd-find-count', 'aria-live': 'polite' });
    el.prev = btn('rd-find-prev', '上一个', -1);
    el.next = btn('rd-find-next', '下一个', 1);
    for (const n of [el.count, el.prev, el.next]) bar.insertBefore(n, close);
    bar.classList.add('rd-findbar');
    bar.hidden = true;
    // 输入法拼到一半不搜（不然会拿拼音字母去跳）
    input.addEventListener('compositionstart', () => { el.composing = true; clearTimeout(timer); });
    input.addEventListener('compositionend', () => { el.composing = false; onInput(); });
    input.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || e.isComposing) return;
        e.preventDefault();
        step(1);
    });
    el.bar = bar;
    el.input = input;
    return bar;
}

export function openFind() {
    open = true;
    el.bar.hidden = false;
    host.changed();
    el.input.focus({ preventScroll: true });
}

/** 关搜索栏：清掉关键词和高亮，正文停在原地 */
export function closeFind() {
    if (!open) return;
    open = false;
    el.bar.hidden = true;
    el.input.value = '';
    el.composing = false;
    reset();
    folds = new Map();
    host.changed();
}

function reset() {
    seq++;
    clearTimeout(timer);
    clearTimeout(flashTimer);
    timer = 0;
    running = null;
    needle = '';
    hits = [];
    idx = -1;
    more = false;
    if (supported()) for (const n of [NAME, NAME_CUR, NAME_FLASH]) CSS.highlights.delete(n);
    showCount();
}

const typed = () => foldCase(el.input.value.trim());

function onInput() {
    if (el.composing) return;
    clearTimeout(timer);
    seq++;                    // 在跑的那次作废
    running = null;
    if (!typed()) return reset();
    timer = setTimeout(run, WAIT);
}

const fold = i => {
    let s = folds.get(i);
    if (s === undefined) folds.set(i, s = foldCase(host.segs()[i]));
    return s;
};

function run() {
    clearTimeout(timer);
    timer = 0;
    const word = typed(), segs = host.segs();
    if (!open || !word || !segs) return null;
    const mine = ++seq;
    // 从哪往后找：当前那一处还在屏幕里就从它起（接着打字时不会越跳越远），不然从屏幕顶上读到的地方起
    const was = hits[idx];
    const from = was && host.visibleAt(was.seg, was.off, needle.length) ? was : host.top();
    running = findInBook(segs, word, { from, fold, cancelled: () => mine !== seq }).then(r => {
        if (!r || mine !== seq) return;
        running = null;
        needle = word;
        hits = r.hits;
        more = r.more;
        idx = hits.length ? r.at : -1;
        if (idx >= 0) show();
        else paintFind();
        showCount();
    });
    return running;
}

/** 上一处 / 下一处（到头循环）。刚打完字还没搜 = 马上搜，落在第一处上就算这一下 */
async function step(dir) {
    if (timer) return run();
    if (running || !hits.length) return;
    idx = (idx + dir + hits.length) % hits.length;
    showCount();
    show();
}

/** 跳到当前这一处、闪一下 */
function show() {
    const { seg, off } = hits[idx];
    const range = host.reveal(seg, off, needle.length);
    paintFind();
    if (!supported() || !range) return;
    const flash = new Highlight(range);
    flash.priority = 3;
    CSS.highlights.set(NAME_FLASH, flash);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => CSS.highlights.delete(NAME_FLASH), FLASH_MS);
}

function showCount() {
    if (!el.count) return;
    el.count.textContent = !needle ? '' : hits.length ? `${idx + 1} / ${hits.length}${more ? '+' : ''}` : '0';
    el.prev.disabled = el.next.disabled = !hits.length;
}

/** 按现在窗口里的段重画命中（reading-reader.js 改了窗口就调） */
export function paintFind() {
    if (!open || !supported()) return;
    const all = new Highlight(), now = new Highlight();
    const at = hits[idx];
    if (needle && hits.length) {
        for (const i of host.rendered()) {
            const t = host.textNode(i);
            if (!t) continue;
            for (const off of findInText(fold(i), needle)) {
                const r = document.createRange();
                r.setStart(t, off);
                r.setEnd(t, off + needle.length);
                (at && at.seg === i && at.off === off ? now : all).add(r);
            }
        }
    }
    all.priority = 1;
    now.priority = 2;
    CSS.highlights.set(NAME, all);
    CSS.highlights.set(NAME_CUR, now);
}
