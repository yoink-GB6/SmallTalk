// 「接口」页的面板：存好几个接口（不同厂商）并列出各自的可用模型。这里【没有】「当前用哪个」的开关——
// 聊天用哪个模型在右侧面板「预设」页顶部选，记忆压缩用哪个在「记忆」页选（见 model-picker.js）。
// 所以这个文件只依赖 ../llm.js（外加 ../openai-shared.js 里的常量）；DOM 全部用 createElement + textContent 构建（不拼 innerHTML，避免把服务端/上游返回的文字当 HTML）。
// API key 只会「从浏览器交给后端」（本地服务，或网页版里浏览器自己的存储），永远不会读回来：输入框渲染时恒为空、提交后清空，
// 只显示后端告知的 hasKey。两种后端（server / direct）的区别见 llm.js 文件头；这里只在说明文字上区分。
//
// 结构：每个接口一行（<details>），行里分几块各自更新——摘要、编辑表单、模型列表、测试。
// 对某个接口的操作只更新【那一行】的对应部分，不会重画别的行，也不会动编辑表单里没保存的输入。
import { listEndpoints, createEndpoint, updateEndpoint, deleteEndpoint, fetchEndpointModels, complete, backendKind } from '../llm.js';
import { CLI_TYPES as BUILTIN_TYPES } from '../openai-shared.js';   // 内置的命令行类接口的类型（纯常量，不是界面模块）
import { confirmBox } from './dialog.js';   // 页内确认框（叶子模块，代替原生 confirm）
import { describeFilled, parseConnInfo } from '../conn-info.js';   // 粘贴连接信息：解析是纯函数，提示文字不含 key
import { wireConnPaste, connPasteButton } from './conn-paste.js'; import { vaultMode, vaultModeRows, vaultAddForm, vaultEditBtn } from './provider-vault.js';   // 保险箱模式（types.js「保险箱」）：地址和 key 只在保险箱的表单里填

/** 小工具：建元素。props 里 text → textContent，其余当属性/事件处理。 */
function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'className') n.className = v;
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) if (c) n.append(c);
  return n;
}

const errText = (e) => String((e && e.message) || e);
const trimUrl = (s) => s.trim().replace(/\/+$/, '');
const fmtTime = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? '' : d.toLocaleString(); };
const MANY = 12; // 模型多于这个数就显示筛选框

/**
 * 把「接口」面板渲染进 container（会清空它原有内容）。
 * @param {HTMLElement} container
 * @param {{onChange?: (endpoints: import('../types.js').PublicEndpoint[]) => void}} [options]
 *        读到列表、以及任何一次增删改之后都会调用，参数是最新的完整列表（本地服务版：claude-code、codex 排在最前；网页版没有它们）
 */
export function renderProviderPanel(container, { onChange, onAdded } = {}) {
  // onAdded(ep) → 'picked'（RP 还没选接口，已自动设成这个，模型也有了）| 'picked-nomodel'（设成了这个但还没有模型名）| 其它（没动选择）。
  // 自动选上的规矩在 tab-provider.js（这个文件不碰 state）
  container.replaceChildren();
  let list = [];                       // 最新的 PublicEndpoint[]
  const status = el('div', { className: 'log-line dim', text: '正在读取接口列表…' });
  const claudeBox = el('div');
  const listBox = el('div', { className: 'ep-list' });
  const emptyNote = el('div', { className: 'dim' });
  let kind = 'server';                 // 'server' | 'direct'：探测完之前先按本地服务版写说明文字
  const modeBox = el('div', { className: 'ep-mode' });
  // 顶部一句话：数据存在哪。emptyNote 按形态区分：网页版里根本不列内置的命令行类接口（Claude Code、Codex），所以文字里也不提它们
  function paintMode() {
    emptyNote.textContent = kind === 'direct'
      ? '还没有添加接口。在下面添加一个 OpenAI 兼容的接口（DeepSeek、各种中转站……），再到聊天页右侧面板的「预设」页顶部选它，就可以聊天了。'
      : '还没有添加接口。下面可以添加 OpenAI 兼容的接口（DeepSeek、各种中转站……），也可以只用上面内置的 Claude Code 或 Codex。';
    // 两种形态现在只留这一句（接口地址的写法提示挪进了地址输入框的 placeholder）。key 的存放位置没变：
    // 网页版在浏览器自己的存储里，本地版在本机服务端，页面都读不回来
    modeBox.className = 'ep-mode ' + kind;
    modeBox.replaceChildren(el('div', { className: 'dim', text: '模型和API Key仅保存在本设备' }), ...vaultModeRows(kind, (t, bad) => say(t, bad)));
  }
  paintMode();
  const say = (text, isError) => { status.className = 'log-line' + (isError ? ' error' : ' dim'); status.textContent = text; };
  const notify = () => { if (onChange) onChange(list.slice()); };
  const repaints = new Set();          // 每个接口行的 renderModels（删行时从这里摘掉）
  const upsert = (ep) => { const i = list.findIndex((e) => e.id === ep.id); if (i < 0) list.push(ep); else list[i] = ep; notify(); };

  container.append(
    el('div', { className: 'section-title', text: '模型接口' }),
    modeBox, claudeBox, listBox, emptyNote, vaultMode() ? vaultAddForm(addedInVault, (t, bad) => say(t, bad)) : buildAddForm(), status);

  listEndpoints().then(async (eps) => {
    kind = await backendKind(); paintMode();
    list = eps; say('');
    // 内置的命令行类接口（只有本地服务版才有；网页版的列表里没有它们，这里就什么也不画）
    claudeBox.replaceChildren(...eps.filter((e) => BUILTIN_TYPES.includes(e.type)).map(builtinRow));
    for (const ep of eps) if (!BUILTIN_TYPES.includes(ep.type)) listBox.append(buildRow(ep, false));
    emptyNote.hidden = listBox.children.length > 0;
    notify();
  }, async (e) => {
    kind = await backendKind().catch(() => kind); paintMode();
    say('读取接口列表失败：' + errText(e) + (kind === 'direct' ? '（浏览器存储读不出来：可能是隐私模式或存储被禁用了）' : '（请确认本地服务 node server.mjs 正在运行，且是新版本）'), true);
    emptyNote.hidden = true;
  });

  // ── 内置的命令行类接口（Claude Code、Codex）：只读 ──
  function builtinRow(ep) {
    return el('div', { className: 'card ep' + (ep.type === 'codex-cli' ? ' ep-codex' : '') },
      el('div', { className: 'summary' },
        el('b', { text: ep.name }), ep.ready ? null : el('span', { className: 'badge bad', text: '未找到' }),   // 「可用」不显示，异常才标
        el('span', { className: 'dim', text: '内置，不可修改' })),
      el('div', { className: 'dim mono', text: ep.detail || '' }));
  }

  // ── 添加接口 ── （保险箱模式下换成 provider-vault.js 的按钮，加成功后走 addedInVault：和下面 add() 成功之后同一套）
  function addedInVault(ep) { listBox.append(buildRow(ep, true)); emptyNote.hidden = true; upsert(ep); let picked = null; try { picked = onAdded ? onAdded(ep) : null; } catch (e) { console.error(e); } say(picked === 'picked' ? `已添加「${ep.name}」并设为聊天用的接口（模型 ${ep.models[0]}），可以直接聊天了。` : `已添加「${ep.name}」。接下来可以点「获取模型列表」，再到右侧面板的「预设」页顶部选它来聊天。`); }
  function buildAddForm() {
    const nameI = el('input', { type: 'text', placeholder: '给它起个名字，如 DeepSeek', autocomplete: 'off' });
    const urlI = el('input', { type: 'text', placeholder: 'https://api.example.com/v1（不要带 /chat/completions）', autocomplete: 'off', spellcheck: 'false' });
    const keyI = el('input', { type: 'password', placeholder: 'API Key', autocomplete: 'new-password' });
    const addBtn = el('button', { type: 'button', className: 'primary', text: '添加接口', onclick: add });
    // 粘贴连接信息：添加表单里没有「模型」这一格，粘贴里带的模型名先记着，添加成功后一并存进这个接口的模型列表（只是本机存储，不联网）
    let pendingModel = '';
    const onInfo = (info) => {
      if (info.name) nameI.value = info.name;
      if (info.baseUrl) urlI.value = info.baseUrl;
      if (info.apiKey) keyI.value = info.apiKey;   // 只填进密码框；提示文字里不出现 key
      if (info.model) pendingModel = info.model;
      say(describeFilled(info) + '确认无误后点「添加接口」。');
    };
    wireConnPaste([nameI, urlI, keyI], onInfo);

    // 「自动」「手动」两种（2026-12-12 用户定的；保险箱表单 vault-ui.js 同一套）：默认自动 = 一个多行框，点「确定」才解析框里的【当前内容】，
    // 不靠 paste 事件（手机输入法的剪贴板条常常不触发 paste，整段被塞进单行框）。认出地址就直接走下面 add() 加好；没认全 / 被拒就切到手动让用户补。
    // 原文不保留：解析完立刻清空多行框，不存变量、不进提示文字；拆出来的 key 只进 keyI（密码框）。手动那几格一直在 DOM 里，只是自动时藏起来。
    const autoT = el('textarea', { rows: '5', 'data-fk': 'ep-auto-text', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off',
      placeholder: '把整段连接信息粘贴到这里：地址、Key、模型名' });
    const autoBox = el('div', { className: 'ep-auto' }, autoT,
      el('div', { className: 'row' },
        el('button', { type: 'button', 'data-fk': 'ep-auto-cancel', text: '取消', onclick: () => { autoT.value = ''; say(''); } }),
        el('button', { type: 'button', className: 'primary', 'data-fk': 'ep-auto-ok', text: '确定', onclick: (e) => autoOk(e.currentTarget) })));
    const manualBox = el('div', { className: 'ep-manual' },
      el('div', { className: 'kv' },
        el('label', { text: '备注' }), nameI, el('label', { text: '接口地址' }), urlI, el('label', { text: 'API Key' }), keyI),
      el('div', { className: 'row' }, addBtn, connPasteButton(onInfo, say)));
    const modeBtn = el('button', { type: 'button', className: 'linkbtn', 'data-fk': 'ep-mode', onclick: () => setMode(mode === 'auto' ? 'manual' : 'auto', true) });
    const autoCb = el('input', { type: 'checkbox', 'data-fk': 'ep-auto-models', checked: true });   // 默认勾着；自动 / 手动两种添加方式共用这一个（add() 保存时读它当时的状态）
    const card = el('div', { className: 'card ep ep-add' },
      el('div', { className: 'row' }, el('div', { className: 'section-title', text: '添加接口' }), modeBtn),
      el('label', { className: 'inline' }, autoCb, '自动刷新模型列表'), autoBox, manualBox);
    let mode = 'auto';
    /** 切换模式。carry = 用户点的切换：自动 → 手动时多行框里有字就先解析一遍，认出的填进各格（认不出就原样留在框里，不丢） */
    function setMode(m, carry) {
      if (carry && m === 'manual' && autoT.value.trim()) {
        const info = parseConnInfo(autoT.value);
        if (info) { autoT.value = ''; fill(info); say(describeFilled(info) + '确认无误后点「添加接口」。'); }
        else say('没认出连接信息，请一格一格填写（至少要有接口地址）。', true);
      }
      mode = m;
      card.dataset.mode = m;
      autoBox.hidden = m !== 'auto';
      manualBox.hidden = m !== 'manual';
      modeBtn.textContent = m === 'auto' ? '手动填写' : '粘贴整段';
    }
    function fill(info) {   // 只填认出的格子；没认出的格子保留原样（切换不丢已填的内容）
      if (info.name) nameI.value = info.name;
      if (info.baseUrl) urlI.value = info.baseUrl;
      if (info.apiKey) keyI.value = info.apiKey;
      if (info.model) pendingModel = info.model;
    }
    async function autoOk(btn) {
      if (btn.disabled) return;
      const info = parseConnInfo(autoT.value);
      autoT.value = '';   // 原文用完就丢
      if (!info?.baseUrl) {
        if (info) fill(info);
        setMode('manual');
        say(info ? describeFilled(info) + '还缺接口地址：请补上后点「添加接口」。' : '没认出连接信息，请一格一格填写（至少要有接口地址）。', true);
        return;
      }
      // 认出了地址：这一段就是要加的接口，几格整个按它来（没写名字 = 空 → 保存时按默认规则用主机名起名；
      // 不沿用藏着的格子里以前留下的名字 / key，免得用户看不见的旧值混进来）
      nameI.value = info.name || ''; urlI.value = info.baseUrl; keyI.value = info.apiKey || ''; pendingModel = info.model || '';
      btn.disabled = true;   // 防连点加两遍
      try { if (!await add()) setMode('manual'); }   // 被拒：add() 已经显示了那句报错，切到手动让用户改
      finally { btn.disabled = false; }
    }
    setMode('auto');

    async function add() {
      addBtn.disabled = true;
      try {
        const body = { name: nameI.value, baseUrl: urlI.value };
        if (keyI.value.trim()) body.apiKey = keyI.value;
        if (!autoCb.checked) body.autoModels = false;   // 开着不写字段（types.js「补记：启动时自动刷新模型列表」）
        let ep = await createEndpoint(body);
        if (pendingModel) { try { ep = await updateEndpoint(ep.id, { models: [pendingModel] }); } catch { /* 记不下模型名不影响添加 */ } }
        pendingModel = '';
        nameI.value = ''; urlI.value = ''; keyI.value = ''; autoCb.checked = true;
        listBox.append(buildRow(ep, true)); emptyNote.hidden = true;
        upsert(ep);
        let picked = null;
        try { picked = onAdded ? onAdded(ep) : null; } catch (e) { console.error(e); }
        say(picked === 'picked' ? `已添加「${ep.name}」并设为聊天用的接口（模型 ${ep.models[0]}），可以直接聊天了。`
          : picked === 'picked-nomodel' ? `已添加「${ep.name}」并设为聊天用的接口。接下来点「获取模型列表」，再到右侧面板的「预设」页顶部选模型。`
          : `已添加「${ep.name}」。接下来可以点「获取模型列表」，再到右侧面板的「预设」页顶部选它来聊天。`);
        return true;
      } catch (e) { say('添加失败：' + errText(e), true); return false; }
      finally { addBtn.disabled = false; keyI.value = ''; }   // 成功失败都清空密码框：key 不在 DOM 里多留
    }
    return card;
  }

  // ── 一个接口一行 ──
  function buildRow(ep0, open) {
    let ep = ep0;
    const rowMsg = el('div', { className: 'log-line dim' });
    const rsay = (text, isError) => { rowMsg.className = 'log-line' + (isError ? ' error' : ' dim'); rowMsg.textContent = text; };
    const summary = el('summary');
    const dlId = 'ep-models-' + ep.id;

    // 编辑表单：key 栏永远是空的
    const nameI = el('input', { type: 'text', autocomplete: 'off' });
    const urlI = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://api.example.com/v1（不要带 /chat/completions）' });
    const keyI = el('input', { type: 'password', placeholder: '留空 = 不修改', autocomplete: 'new-password' });
    const keyBadge = el('span', { className: 'badge' });
    const clearBtn = el('button', { type: 'button', text: '清除', title: '删除已保存的 API Key', onclick: () => run(clearKey) });
    const saveBtn = el('button', { type: 'button', className: 'primary', text: '保存', onclick: () => run(save) });

    // 模型列表
    const modelsInfo = el('div', { className: 'dim' });
    const filterI = el('input', { type: 'text', placeholder: '筛选模型名单…', autocomplete: 'off', oninput: () => renderModels() });
    const modelList = el('div', { className: 'ep-models' });
    const addModelI = el('input', { type: 'text', placeholder: '手动添加模型名', autocomplete: 'off', spellcheck: 'false',
      onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); run(addModel); } } });
    const fetchBtn = el('button', { type: 'button', text: '获取模型列表', onclick: () => run(fetchModels) });
    const addModelBtn = el('button', { type: 'button', text: '添加', onclick: () => run(addModel) });
    // 启动时自动刷新模型列表的开关（只影响自动刷新，手动按钮照旧）：改了立刻存，不等「保存」；不涉及 key，保险箱模式下也走普通的 updateEndpoint
    const autoCb = el('input', { type: 'checkbox', 'data-fk': 'ep-auto-models', onchange: () => run(() => setAutoModels(autoCb.checked)) });

    // 测试
    const testI = el('input', { type: 'text', list: dlId, placeholder: '用哪个模型测试', autocomplete: 'off', spellcheck: 'false' });
    const dl = el('datalist', { id: dlId });
    const testBtn = el('button', { type: 'button', text: '测试连接', onclick: () => run(test) });
    const delBtn = el('button', { type: 'button', text: '删除接口', onclick: () => run(remove) });

    const buttons = [saveBtn, clearBtn, fetchBtn, addModelBtn, testBtn, delBtn];
    async function run(fn) { // 一次只跑一个动作：按钮都灰掉，免得连点
      buttons.forEach((b) => { b.disabled = true; });
      try { await fn(); } catch (e) { rsay(errText(e), true); }
      finally { buttons.forEach((b) => { b.disabled = false; }); clearBtn.disabled = !ep.hasKey; }
    }

    const dirty = () => nameI.value.trim() !== ep.name || trimUrl(urlI.value) !== ep.baseUrl || keyI.value.trim() !== '';

    // 在这一行的表单里粘贴一整段连接信息：只填进各格（模型名填进「手动添加模型名」那格），不保存、不联网，保存仍点「保存」
    wireConnPaste([nameI, urlI, keyI], (info) => {
      if (info.name) nameI.value = info.name;
      if (info.baseUrl) urlI.value = info.baseUrl;
      if (info.apiKey) keyI.value = info.apiKey;   // 只填进密码框；提示文字里不出现 key
      if (info.model) addModelI.value = info.model;
      rsay(describeFilled(info) + '还没保存，确认后点「保存」。');
    });

    /** 把服务端返回的最新状态画到这一行；resetForm = 同时把表单重置成已保存的值 */
    function apply(e, resetForm) {
      ep = e;
      // replaceChildren 会把 null 当成文字「null」画出来，所以要先滤掉
      summary.replaceChildren(...[
        el('b', { text: ep.name }), el('span', { className: 'dim mono', text: ep.baseUrl || '（没填地址）' }),
        // 「已保存」「可用」这两个正面状态不显示；没设 key / 未就绪这类异常照旧标出来
        ep.hasKey ? null : el('span', { className: 'badge', text: '未设置' }),
        ep.ready ? null : el('span', { className: 'badge bad', text: '未就绪', title: ep.detail || '' }),
        el('span', { className: 'badge', text: `${ep.models.length} 个模型` })].filter(Boolean));
      keyBadge.className = 'badge ' + (ep.hasKey ? 'on' : '');
      keyBadge.textContent = ep.hasKey ? '已保存' : '未设置';
      clearBtn.disabled = !ep.hasKey;
      autoCb.checked = ep.autoModels !== false;
      dl.replaceChildren(...ep.models.map((m) => el('option', { value: m })));
      if (!testI.value) testI.value = ep.models[0] || '';
      if (resetForm) { nameI.value = ep.name; urlI.value = ep.baseUrl; keyI.value = ''; }
      renderModels();
    }

    function renderModels() {
      const q = filterI.value.trim().toLowerCase();
      const shown = q ? ep.models.filter((m) => m.toLowerCase().includes(q)) : ep.models;
      modelsInfo.textContent = ep.models.length
        ? `${ep.models.length} 个模型${ep.modelsFetchedAt ? ' · 获取于 ' + fmtTime(ep.modelsFetchedAt) : ' · 手动维护 / 未联网获取'}${q ? `；筛选出 ${shown.length} 个` : ''}`
        : '还没有模型：点「获取模型列表」，或在下面手动填一个模型名（有的中转站没有 /models）。';
      filterI.hidden = ep.models.length <= MANY;
      modelList.hidden = ep.models.length === 0;
      // 这里只管增删改接口和模型名单；聊天用哪个模型在右侧面板「预设」页顶部选（以前这里每行有「用它聊天」，2026-12-08 去掉）
      modelList.replaceChildren(...shown.map((m) => {
        return el('div', { className: 'ep-model' },
        el('span', { className: 'mono', text: m }),
        el('button', { type: 'button', className: 'ghost', title: '从列表里移除这个模型名', text: '✕', onclick: () => run(() => removeModel(m)) }));
      }));
    }
    repaints.add(renderModels);

    // 保存：key 栏为空时【不带】apiKey 键 = 后端保持不变（清除要点「清除」按钮）
    async function save() {
      const patch = { name: nameI.value, baseUrl: urlI.value };
      if (keyI.value.trim()) patch.apiKey = keyI.value;
      keyI.value = '';   // 提交后马上清空密码框（失败了要重新填）：key 不在 DOM 里多留
      const hadKey = ep.hasKey;
      const e = await updateEndpoint(ep.id, patch);
      apply(e, true); upsert(e);
      // 后端在「地址换了站点又没给新 key」时会清掉旧 key：看返回的 hasKey 就知道，要明说，免得以为 key 还在
      rsay(hadKey && !e.hasKey && !patch.apiKey ? '接口地址换了站点，已清除旧密钥（旧站点的模型列表也清空了），请重新填写。' : '已保存。');
    }
    async function clearKey() {
      const e = await updateEndpoint(ep.id, { apiKey: '' });
      apply(e, false); upsert(e); keyI.value = '';
      rsay('已清除 API Key。');
    }
    // 获取 / 测试用的是已保存的地址和 key，所以有没保存的修改就先保存
    const saveIfDirty = async () => { if (dirty()) await save(); };
    async function fetchModels() {
      await saveIfDirty();
      rsay('正在获取模型列表…');
      const e = await fetchEndpointModels(ep.id);
      apply(e, false); upsert(e);
      rsay(`获取到 ${e.models.length} 个模型。`);
    }
    async function setAutoModels(on) {
      try { const e = await updateEndpoint(ep.id, { autoModels: on }); apply(e, false); upsert(e); }
      catch (err) { autoCb.checked = ep.autoModels !== false; throw err; }   // 没存成：开关退回原样，报错照常显示在这一行
    }
    async function setModels(models) {
      const e = await updateEndpoint(ep.id, { models });
      apply(e, false); upsert(e);
    }
    async function addModel() {
      const v = addModelI.value.trim();
      if (!v) return;
      await setModels([...ep.models, v]);
      addModelI.value = '';
    }
    const removeModel = (m) => setModels(ep.models.filter((x) => x !== m));
    async function test() {
      await saveIfDirty();
      const model = testI.value.trim() || ep.models[0];
      if (!model) throw new Error('请先在「用哪个模型测试」里填一个模型名');
      rsay(`正在用 ${model} 测试…`);
      const t0 = Date.now();
      const reply = await complete('Reply with exactly: OK', 'ping', { endpoint: ep.id, model, params: { max_tokens: 64 } });
      rsay(`连接正常（${Date.now() - t0} ms），回复：${reply.trim().slice(0, 200) || '（空）'}`);
    }
    async function remove() {
      if (!await confirmBox(`删除接口「${ep.name}」？它保存的 Key 和模型列表都会一起删掉。聊天用的模型 / 记忆页如果还在用它，会提示重新选择。`, { title: '删除接口', ok: '删除', danger: true })) return;
      // 确认框开着的时候列表可能已经重读过、这个接口已经没了：没了就不再删（删的永远是 ep.id 这一个，不会删到别的）
      if (!list.some((x) => x.id === ep.id)) return;
      await deleteEndpoint(ep.id);
      row.remove(); repaints.delete(renderModels);
      list = list.filter((x) => x.id !== ep.id);
      emptyNote.hidden = listBox.children.length > 0;
      notify();
      say(`已删除「${ep.name}」。`);
    }

    const row = el('details', { className: 'card ep', ...(open ? { open: true } : {}) }, summary,
      el('div', { className: 'ep-body' },
        el('div', { className: 'kv' },
          el('label', { text: '备注' }), nameI, el('label', { text: '接口地址' }), urlI,
          el('label', { text: 'API Key' }), el('div', { className: 'row' }, keyI, keyBadge, clearBtn)),
        el('div', { className: 'row' }, vaultMode() ? vaultEditBtn(() => ep.id, (e) => { apply(e, true); upsert(e); rsay('已保存。'); }, rsay) : saveBtn, delBtn),
        el('div', { className: 'section-title', text: '模型' }),
        modelsInfo, filterI, modelList,
        el('label', { className: 'inline' }, autoCb, '自动刷新模型列表'),
        el('div', { className: 'row' }, fetchBtn, addModelI, addModelBtn),
        el('div', { className: 'section-title', text: '测试' }),
        el('div', { className: 'row' }, testI, dl, testBtn),
        rowMsg));
    apply(ep, true); if (vaultMode()) { nameI.disabled = true; urlI.disabled = true; keyI.hidden = true; clearBtn.hidden = true; }   // 保险箱模式：名字 / 地址 / key 在保险箱的表单里改
    return row;
  }
}
