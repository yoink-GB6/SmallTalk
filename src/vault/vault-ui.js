// 保险箱自己画的界面（在 sandbox 的 srcdoc iframe 里跑；主页面看不进来，按键也到不了主页面）。设计见 docs/vault-plan.md G.3、H.1。
// 只管 DOM：画表单、收输入、把值交给 vault-ops.js 给的 submit，按它的回答显示错误 / 收起。密码和 key 的逻辑都在 vault-ops.js。
//
// 安全上的几条（第 ① 阶段复核提的「CSP 挡不住 fetch 带出」）：保险箱里绝不执行任何外来的代码，也不渲染任何外来的 HTML——
//   - 表单全用 createElement + textContent 拼，没有 innerHTML；
//   - 从主页面收的只有主题的几个颜色 / 字体（vault-protocol.js cleanThemeVars 校验过），用 style.setProperty 设成 CSS 变量；
//   - 别的文字（接口名字、主机名）都是保险箱自己表里的，同样只当纯文字。
// 主题协调：样式是这里写死的一小段，只引用那几个变量；iframe 背景透明，color-scheme 跟主页面一致（不一致时浏览器会给 iframe 画一块不透明的底，render.js 的教训）。

import { parseConnInfo, isConnInfoBlock } from '../conn-info.js';
import { normalizeBaseUrl } from '../openai-shared.js';
import { passwordStrength, MIN_PASSWORD_LENGTH } from './keyring.js';

const CSS = `
:root{color-scheme:light dark;--bg:#ffffff;--panel:#ffffff;--text:#222222;--dim:#707070;--accent:#3b7bd8;--on-accent:#ffffff;--line:#cccccc;--bad:#c0392b;--font:system-ui,sans-serif;--radius:10px}
html,body{margin:0;padding:0;background:transparent;color:var(--text);font:14px/1.5 var(--font);-webkit-text-size-adjust:100%}
*{box-sizing:border-box}
.vault{padding:2px}
.box{background:color-mix(in srgb,var(--panel) 90%,transparent);border:1px solid var(--line);border-radius:var(--radius);padding:12px 14px;
  -webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
h2{font-size:15px;font-weight:600;margin:0 0 8px}
p{margin:0 0 8px}
.dim{color:var(--dim);font-size:12px}
label{display:block;margin:0 0 8px}
label>span{display:block;font-size:12px;color:var(--dim);margin-bottom:2px}
input,textarea{width:100%;font:inherit;font-size:16px;padding:7px 9px;border:1px solid var(--line);border-radius:calc(var(--radius) * .7);background:var(--bg);color:var(--text)}
input:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:0}
.row{display:flex;gap:8px;justify-content:flex-end;align-items:center;flex-wrap:wrap;margin-top:6px}
.row .grow{margin-right:auto}
button{font:inherit;padding:6px 14px;border-radius:calc(var(--radius) * .7);border:1px solid var(--line);background:transparent;color:var(--text);cursor:pointer;min-height:34px}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
button.danger{color:var(--bad);border-color:var(--bad)}
button.link{border:0;background:none;color:var(--dim);text-decoration:underline;padding:4px 2px;min-height:0}
button:disabled{opacity:.55;cursor:default}
.msg{min-height:1.3em;font-size:12px;color:var(--dim);margin:2px 0 0;white-space:pre-line}
.msg.bad{color:var(--bad)}
.msg.ok{color:var(--accent)}
.strength{font-size:12px;color:var(--dim);margin:-4px 0 8px;min-height:1.2em}
.strength.weak{color:var(--bad)}
.dest{font-size:12px;color:var(--dim);margin:0 0 6px;word-break:break-all}
.head{display:flex;align-items:baseline;gap:8px}
.head h2{margin-right:auto}
textarea{resize:vertical;min-height:7.5em;margin:0 0 8px;display:block}
[hidden]{display:none!important}
.bare{padding:4px}
.bare .msg:empty{display:none}
.pwrow{position:relative}
.pwrow input{height:46px;padding:0 50px 0 16px;border-radius:999px;background:color-mix(in srgb,var(--panel) 82%,transparent);
  -webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
.pwrow input:disabled{opacity:.7}
button.go{position:absolute;right:6px;top:50%;transform:translateY(-50%);width:34px;height:34px;min-height:0;padding:0;border-radius:50%;
  display:grid;place-items:center;background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
button.go svg{width:18px;height:18px;display:block}
button.go.spin{opacity:1}
button.go.spin svg{display:none}
button.go.spin::after{content:"";width:16px;height:16px;box-sizing:border-box;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:vspin .8s linear infinite}
@keyframes vspin{to{transform:rotate(360deg)}}
.shake{animation:vshake .42s}
@keyframes vshake{0%,100%{transform:translateX(0)}20%{transform:translateX(-9px)}40%{transform:translateX(8px)}60%{transform:translateX(-6px)}80%{transform:translateX(4px)}}
@media (prefers-reduced-motion:reduce){.shake{animation:none}button.go.spin::after{animation-duration:2.4s}}
`;

/** 主题变量名 → CSS 变量名（vault-protocol.js THEME_VAR_NAMES 里的那几个） */
const CSS_NAME = { bg: '--bg', panel: '--panel', text: '--text', dim: '--dim', accent: '--accent', onAccent: '--on-accent', line: '--line', bad: '--bad', font: '--font', radius: '--radius' };

const STRENGTH_TEXT = {
  short: `至少 ${MIN_PASSWORD_LENGTH} 个字符`,
  weak: '可以用，但容易被试出来（纯数字、或太短又只有一种字符）',
  ok: '强度还行',
};

/**
 * @param {Document} doc
 * @param {{onSize?: (h: number) => void}} [o]  onSize：界面要多高（0 = 收起了），主页面据此调占位高度
 */
export function createVaultUi(doc, { onSize = () => {}, onBusy = () => {} } = {}) {
  const style = doc.createElement('style');
  style.textContent = CSS;
  doc.head.append(style);
  const root = doc.createElement('div');
  root.className = 'vault';
  root.hidden = true;
  doc.body.append(root);

  let lastH = -1;
  const report = () => {
    const h = root.hidden ? 0 : Math.ceil(root.getBoundingClientRect().height);
    if (h !== lastH) { lastH = h; try { onSize(h); } catch { /* 主页面不在了 */ } }
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(report).observe(root);

  let current = null;   // 正在显示的那一次：{resolve, wipe}

  /** 建元素：props 里 text → textContent，on* → 事件，其余当属性。【从不用 innerHTML】 */
  function el(tag, props = {}, ...kids) {
    const n = doc.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'text') n.textContent = String(v);
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of kids) if (c) n.append(c);
    return n;
  }
  /** 小图标（SVG 用 createElementNS 拼，同样不用 innerHTML）。现在只有密码页的箭头 */
  const ICONS = { arrow: ['M5 12h13', 'M13 6l6 6-6 6'] };
  function icon(name) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
    for (const d of ICONS[name] ?? []) { const p = doc.createElementNS(NS, 'path'); p.setAttribute('d', d); svg.append(p); }
    return svg;
  }
  const field = (label, input) => el('label', {}, el('span', { text: label }), input);
  const pwInput = (fk, autocomplete = 'off') => el('input', { type: 'password', 'data-fk': fk, autocomplete, spellcheck: 'false', autocapitalize: 'off' });
  const textInput = (fk, value = '', placeholder = '') => {
    const i = el('input', { type: 'text', 'data-fk': fk, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', placeholder });
    i.value = value;
    return i;
  };
  const originOf = (raw) => { try { return new URL(normalizeBaseUrl(String(raw ?? ''))).origin; } catch { return ''; } };

  /** 各个界面：返回 {body: Node[], values(), first, buttons: [{text, action, kind}], busyText(action), clearOnError?} */
  const SCREENS = {
    // 密码页（2026-12-12 改成像真手机）：主页面在锁屏上被点了一下才让我们画这个，盖在它那层压暗的密码页正中。
    // 只有一个密码框 + 框右端的箭头按钮（回车也提交），没有任何文字：标题、说明、「解锁」字样、忙碌文字都不要。
    // 「跳过」「忘了密码？」是主页面画的（不碰密码）。算密钥时框禁用、箭头变转圈；密码错 = 框抖一下、清空，不出字；别的错照常出文字。
    unlock() {
      const pw = pwInput('vault-pw', 'current-password');
      pw.setAttribute('aria-label', '密码');
      const row = el('div', { class: 'pwrow' }, pw);
      return {
        bare: true, autofocus: true,
        body: [row],
        values: () => ({ pw: pw.value }), first: pw, clearOnError: [pw],
        buttons: [{ action: 'ok', kind: 'go', fk: 'vault-unlock', icon: 'arrow', label: '解锁', into: row }],
        // 回车 = 点箭头：显式接 keydown，不全指望表单的隐式提交（有的手机键盘 / 浏览器不触发它）。
        // 直接 click 箭头 = 和手点同一条路（同一个 onclick → act，忙时 act 里有 busy 挡重复）；组字中（输入法选词的那下回车）不算。
        mounted: (btns) => {
          pw.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
            e.preventDefault();   // 也挡掉表单的隐式提交，免得一下回车走两遍
            btns[0]?.click();
          });
        },
        setBusy: (b, btns) => { pw.disabled = b; for (const x of btns) x.classList.toggle('spin', b); },
        onError: (r) => {
          if (r.code !== 'wrong-password') return false;
          pw.value = '';
          pw.classList.remove('shake');
          void pw.offsetWidth;   // 重新触发动画
          pw.classList.add('shake');
          pw.focus();
          return true;
        },
        wipe: () => { pw.value = ''; },
      };
    },
    setup(data) { return pwPair('给 key 设个密码',
      `设好后${data.count ? ` ${data.count} 个接口的` : ''} key 会加密保存，每次打开页面要在这里输一次密码。浏览器不会帮你记这个密码；忘了就只能清掉 key 重新填。`,
      '设好了', 'vault-setup-ok', '正在加密，并用这个密码解开核对一遍…'); },
    change() { return pwPair('改密码', '新密码只换掉开锁的那一层，key 本身不动。', '改好了', 'vault-change-ok', '正在换密码…'); },
    disable(data) {
      return {
        body: [el('h2', { text: '不再加密' }),
          el('p', { text: `${data.count ? `${data.count} 个接口的 ` : ''}key 会重新以明文存回这个浏览器（和设密码之前一样），之后打开页面不用再输密码。` })],
        values: () => ({}),
        buttons: [{ text: '取消', action: 'cancel', fk: 'vault-cancel' }, { text: '不再加密', action: 'ok', kind: 'danger', fk: 'vault-disable-ok' }],
        busy: { ok: '正在解密…' },
      };
    },
    endpoint(data) {
      const name = textInput('vault-ep-name', data.name, '给它起个名字，如 DeepSeek');
      const url = textInput('vault-ep-url', data.baseUrl, 'https://api.example.com/v1（不要带 /chat/completions）');
      const key = pwInput('vault-ep-key', 'new-password');
      key.placeholder = data.hasKey ? '已保存（留空 = 不改；改了地址就要重新填）' : 'API Key（没有可以不填）';
      const dest = el('p', { class: 'dest', 'data-fk': 'vault-ep-dest' });
      const paintDest = () => { const o = originOf(url.value); dest.textContent = o ? `key 只会发给：${o}` : ''; };
      url.addEventListener('input', paintDest);
      paintDest();
      let model = '';
      /** 认出的才填（没认出的格子保留原样）；拆出来的 key 只进这个密码框 */
      const fill = (info) => {
        if (info.name) name.value = info.name;
        if (info.baseUrl) url.value = info.baseUrl;
        if (info.apiKey) key.value = info.apiKey;
        if (info.model) model = info.model;
        paintDest();
      };
      // 粘贴一整段连接信息（地址 + key + 模型名）：在任一格里粘贴就拆开填进各格（解析在 conn-info.js，纯函数）
      for (const input of [name, url, key]) {
        input.addEventListener('paste', (e) => {
          const text = e.clipboardData?.getData('text') ?? '';
          const info = text.length > 20 ? parseConnInfo(text) : null;
          if (!isConnInfoBlock(info)) return;
          e.preventDefault();
          fill(info);
          setMsg('认出了连接信息，已经填进各格；确认后点「保存」。', 'ok');
        });
      }
      const manualTip = el('p', { class: 'dim', text: '可以把一整段连接信息（地址、Key、模型名）粘贴到任一格里，会自动拆开。' });
      const manualBox = el('div', {}, field('名字', name), field('接口地址', url), field('API Key', key), dest, manualTip);

      // 「自动」「手动」（2026-12-12，只给新增；主页面 provider-panel.js 的明文表单同一套）：默认自动 = 一个多行框，
      // 点「确定」才解析框里的当前内容（不靠 paste 事件：手机输入法的剪贴板条常常不触发它）。认出地址 → 填进上面那几格、照常走「保存」那一步
      // （同一个 submit、同样的值，vault-ops.js 一点不知道有自动这回事）；没认出地址 / 保存被拒 → 切到手动让用户补。
      // 原文不出保险箱，也不留：解析完马上清空多行框，不存变量、不进提示文字。
      let mode = data.isNew ? 'auto' : 'manual';
      const autoT = el('textarea', { rows: '5', 'data-fk': 'vault-ep-auto', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off',
        placeholder: '把整段连接信息粘贴到这里：地址、Key、模型名' });
      const autoBox = el('div', {}, autoT);
      let okBtn = null;
      const modeBtn = data.isNew ? el('button', { type: 'button', class: 'link', 'data-fk': 'vault-ep-mode', onclick: () => {
        if (mode === 'auto' && autoT.value.trim()) {   // 自动 → 手动：框里有字就先解析一遍把认出的带过去；认不出就原样留在框里（不丢）
          const info = parseConnInfo(autoT.value);
          if (info) { autoT.value = ''; fill(info); setMsg('认出了连接信息，已经填进各格；确认后点「保存」。', 'ok'); }
          else setMsg('没认出连接信息，请一格一格填写（至少要有接口地址）。', 'bad');
        } else setMsg('');
        setMode(mode === 'auto' ? 'manual' : 'auto');
      } }) : null;
      function setMode(m) {
        mode = m;
        autoBox.hidden = m !== 'auto';
        manualBox.hidden = m !== 'manual';
        if (modeBtn) modeBtn.textContent = m === 'auto' ? '手动填写' : '粘贴整段';
        if (okBtn) okBtn.textContent = m === 'auto' ? '确定' : '保存';
      }
      setMode(mode);
      return {
        body: [el('div', { class: 'head' }, el('h2', { text: data.isNew ? '添加接口' : '编辑接口' }), modeBtn),
          ...(data.isNew ? [autoBox] : []), manualBox],
        values: () => ({ name: name.value, baseUrl: url.value, apiKey: key.value, model }),
        first: data.isNew ? autoT : key,
        mounted: (btns) => { okBtn = btns.find((b) => b.dataset.fk === 'vault-ep-save') ?? null; setMode(mode); },
        // 自动模式点「确定」：先在这里解析；没认出地址就切到手动、提示缺什么，不提交（返回 true = 这次到此为止）
        preAct: (action) => {
          if (action !== 'ok' || mode !== 'auto') return false;
          const info = parseConnInfo(autoT.value);
          autoT.value = '';
          if (info?.baseUrl) {
            // 认出了地址：几格整个按这一段来（没写名字 = 空 → 保存时按默认规则用主机名起名；藏着的格子里以前留下的值不混进来），然后照常提交
            name.value = info.name || ''; url.value = info.baseUrl; key.value = info.apiKey || ''; model = info.model || '';
            paintDest();
            return false;   // values() 读的就是刚填好的那几格
          }
          if (info) fill(info);   // 没认出地址：认出的先填上（没认出的格子保留原样），切到手动让用户补
          setMode('manual');
          setMsg(info ? '还缺接口地址：请补上后点「保存」。' : '没认出连接信息，请一格一格填写（至少要有接口地址）。', 'bad');
          return true;
        },
        // 保存被拒（地址不合法、接口太多……）：自动模式下切到手动，报错照常显示（返回 false = 让通用逻辑去显示）
        onError: () => { if (mode === 'auto') setMode('manual'); return false; },
        buttons: [{ text: '取消', action: 'cancel', fk: 'vault-cancel' }, { text: '保存', action: 'ok', kind: 'primary', fk: 'vault-ep-save' }],
        busy: { ok: '正在保存…' },
        wipe: () => { key.value = ''; autoT.value = ''; },
      };
    },
    img(data) {
      const body = [el('h2', { text: data.isNew ? '添加图片搜索接口' : '保存图片搜索接口' }),
        el('p', { class: 'dest', 'data-fk': 'vault-img-dest', text: `「${data.name}」：key 只会发给 ${data.host}` })];
      let key = null;
      if (data.keyIn === 'none') body.push(el('p', { class: 'dim', text: '这一家不用 key，直接保存就好。' }));
      else {
        key = pwInput('vault-img-key', 'new-password');
        key.placeholder = data.mustKey ? '改了请求地址或 key 的放法，要重新填 key'
          : data.clear ? '保存后清除已保存的 key（要换就在这里填新的）'
            : data.hasKey ? '已保存（留空 = 不改）' : 'key';
        body.push(field('key', key));
      }
      return {
        body, values: () => ({ apiKey: key ? key.value : '' }), first: key,
        buttons: [{ text: '取消', action: 'cancel', fk: 'vault-cancel' },
          ...(key ? [{ text: '测试', action: 'test', fk: 'vault-img-test' }] : []),
          { text: '保存', action: 'ok', kind: 'primary', fk: 'vault-img-save' }],
        busy: { ok: '正在保存…', test: '正在用关键词 cat 试一次…' },
        wipe: () => { if (key) key.value = ''; },
      };
    },
  };

  function pwPair(title, lead, okText, okFk, busyText) {
    const pw1 = pwInput('vault-pw1', 'new-password');
    const pw2 = pwInput('vault-pw2', 'new-password');
    const strength = el('div', { class: 'strength', 'data-fk': 'vault-strength', 'aria-live': 'polite' });
    pw1.addEventListener('input', () => {
      const s = passwordStrength(pw1.value);
      strength.className = 'strength' + (s === 'ok' ? '' : ' weak');
      strength.textContent = pw1.value ? STRENGTH_TEXT[s] : '';
    });
    return {
      body: [el('h2', { text: title }), el('p', { class: 'dim', text: lead }), field('密码', pw1), strength, field('再输一遍', pw2)],
      values: () => ({ pw1: pw1.value, pw2: pw2.value }), first: pw1,
      buttons: [{ text: '取消', action: 'cancel', fk: 'vault-cancel' }, { text: okText, action: 'ok', kind: 'primary', fk: okFk }],
      busy: { ok: busyText },
      wipe: () => { pw1.value = ''; pw2.value = ''; },
    };
  }

  let setMsg = () => {};

  function hide() {
    root.hidden = true;
    root.replaceChildren();
    report();
  }

  /** 收起正在显示的界面，正在等的那一次以「取消」结束（主页面 hideUi、封存、换别的界面时） */
  function cancel() {
    const c = current;
    current = null;
    if (c) { try { c.wipe?.(); } catch { /* ignore */ } c.resolve({ result: 'cancelled' }); }
    hide();
  }

  /**
   * 显示一个界面，一直等到 submit 回 {done}（或被 cancel）。submit 回 {error} / {info} 就在界面上显示那句话、接着等。
   * @returns {Promise<any>} done 的值
   */
  function run({ screen, data = {}, submit }) {
    return new Promise((resolve) => {
      const build = SCREENS[screen];
      if (!build) { resolve({ result: 'cancelled' }); return; }
      const msg = el('div', { class: 'msg', 'data-fk': 'vault-msg', 'aria-live': 'polite' });
      setMsg = (text, kind = '') => { msg.className = 'msg' + (kind ? ' ' + kind : ''); msg.textContent = text || ''; };
      const s = build(data);
      const me = { resolve, wipe: s.wipe };
      current = me;
      let busy = false;
      // 按钮：一般是文字按钮排在底下一行；b.into 给了就塞进那个元素（密码页的箭头在输入框里），b.icon 是图标按钮（无文字，label 只给读屏）
      const btns = s.buttons.map((b) => {
        const n = el('button', { type: 'button', class: b.kind || '', 'data-fk': b.fk, text: b.icon ? null : b.text, 'aria-label': b.icon ? b.label : null, onclick: () => act(b.action) });
        if (b.icon) n.append(icon(b.icon));
        return n;
      });
      const rowBtns = btns.filter((n, i) => !s.buttons[i].into);
      s.buttons.forEach((b, i) => { if (b.into) b.into.append(btns[i]); });
      try { s.mounted?.(btns); } catch { /* ignore */ }   // 界面要随状态改按钮文字的（接口表单：自动「确定」/ 手动「保存」）
      const okAction = s.buttons.some((b) => b.action === 'ok') ? 'ok' : null;
      const form = el('form', { class: s.bare ? 'bare' : 'box', 'data-fk': `vault-form-${screen}`, novalidate: true }, ...s.body, msg,
        rowBtns.length ? el('div', { class: 'row' }, ...rowBtns) : null, s.foot || null);
      form.addEventListener('submit', (e) => { e.preventDefault(); if (okAction) act(okAction); });   // 回车 = 确定 / 解锁
      root.replaceChildren(form);
      root.hidden = false;
      report();
      // 电脑上把焦点放进第一个框；触屏上不放（会直接弹出键盘挡住锁屏）。
      // 密码页（autofocus）例外：它是用户点了锁屏才弹出来的，就是要输密码，触屏上也放（主页面点的那一下已经把焦点给了这个 iframe）
      try { if (s.first && (s.autofocus || doc.defaultView.matchMedia('(pointer: fine)').matches)) s.first.focus(); } catch { /* ignore */ }

      async function act(action) {
        if (current !== me || busy) return;
        // 界面自己先看一眼（接口表单的自动模式：没认出地址就切到手动，不提交）。返回 true = 这次不提交
        try { if (s.preAct?.(action)) return; } catch { return; }
        busy = true;
        // 先取值再禁用（禁用的输入框值还在，只是保险起见）
        const values = action === 'cancel' || action === 'skip' ? {} : s.values();
        btns.forEach((b) => { b.disabled = true; });
        try { s.setBusy?.(true, btns); } catch { /* ignore */ }
        if (s.busy?.[action]) setMsg(s.busy[action]);
        else if (s.bare) setMsg('');
        let r;
        try { r = await submit(values, action); } catch (e) { r = { error: String((e && e.message) || e) }; }
        if (current !== me) return;   // 等的时候被 cancel 了
        busy = false;
        btns.forEach((b) => { b.disabled = false; });
        try { s.setBusy?.(false, btns); } catch { /* ignore */ }
        if (r && 'done' in r) {
          current = null;
          try { s.wipe?.(); } catch { /* ignore */ }
          hide();
          resolve(r.done);
          return;
        }
        if (r?.error && s.onError?.(r)) { /* 界面自己处理了（密码页：密码错 = 抖一下、清空，不出字） */ }
        else if (r?.error) { for (const i of s.clearOnError ?? []) i.value = ''; setMsg(r.error, 'bad'); (s.clearOnError?.[0])?.focus?.(); }
        else setMsg(r?.info ?? '', r?.info ? 'ok' : '');
      }
    });
  }

  function setTheme({ vars = {}, scheme = 'light' } = {}) {
    const st = doc.documentElement.style;
    for (const [k, v] of Object.entries(vars)) if (CSS_NAME[k]) st.setProperty(CSS_NAME[k], v);
    st.colorScheme = scheme === 'dark' ? 'dark' : 'light';
  }

  /** vault-ops.js 在开始 / 结束跑密钥推导时调：转给主页面（它画过渡页）。只有 true / false / 'done' */
  function busy(b) { try { onBusy(b); } catch { /* 主页面不在了 */ } }

  return { run, cancel, setTheme, busy };
}
