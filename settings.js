import { createUpdates } from './update-ui.js';
import { modes } from './compose-tools.js';

const names = {connection:'工作区连接', providers:'API 提供商', editor:'编写器与任务', behavior:'对话与权限', appearance:'外观与操作', security:'账户与安全', users:'成员管理', updates:'检查更新'};
const effortNames = {low:'低', medium:'中', high:'高', xhigh:'极高', ultra:'Ultra'};
const themeNames = {light:'浅色',dark:'深色',system:'跟随系统'};
const protocols = {responses:'Responses',chat:'Chat Completions'};
const defaults = {
  theme:'system', accent:'blue', font:'medium', wrap:false, time:true, model:true, motion:true,
  autoScroll:true, sendKey:'auto', dismissKeyboard:true, showUsage:true, followUp:'queue',
  threadFilter:'all', showPreview:true, showChanges:true, wrapDiff:true, liveTasks:true, compactInput:true,
};
const formatModel = value => value.replace(/^gpt-(\d+(?:\.\d+)?)$/i, 'GPT-$1');
const compact = matchMedia('(max-width:760px)');
const osDark = matchMedia('(prefers-color-scheme: dark)');

export function createSettings({ $, el, icon, api, openSheet, option, toast, report, tools, logout, onTheme }) {
  const panel = $('#settings');
  const content = $('#prefs-content');
  const notice = $('#prefs-status');
  const back = $('#prefs-back');
  const nav = panel.querySelector('.prefs-nav');
  const updates = createUpdates({api, btn, el, icon, content, nav});
  const profile = el('button','prefs-profile');
  const modelSummary = el('small','','正在加载模型…');
  const overviewValues = {};
  let active;
  let account;
  const admin = () => account?.role === 'admin';
  const localKey = () => account ? 'codex-ui:' + account.id : 'codex-ui';
  let providers = [];
  let server = {effort:'medium',fastMode:false,readOnly:false,instructions:''};
  let local = {...defaults};
  let page;
  let editing = false;
  let listPosition = 0;
  let generation = 0;
  let version = 0;
  let feedback;
  let pending = 0;
  let saving;
  try {
    local = {...defaults,...JSON.parse(localStorage.getItem('codex-ui') || '{}')};
  } catch { /* Reset invalid browser preferences. */ }

  function applyAppearance() {
    const dark = local.theme === 'dark' || (local.theme === 'system' && osDark.matches);
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.font = local.font;
    root.dataset.accent = local.accent;
    root.classList.toggle('no-motion',!local.motion);
    root.classList.toggle('wrap-code', local.wrap);
    root.classList.toggle('wrap-diff',local.wrapDiff);
    root.classList.toggle('hide-changes',!local.showChanges);
    root.classList.toggle('show-times', local.time);
    root.classList.toggle('hide-model', !local.model);
    $('meta[name="theme-color"]').content = dark ? '#000000' : '#ffffff';
    $('#login-theme').replaceChildren(icon(dark ? 'sun' : 'moon'));
    overviewValues.appearance.textContent = themeNames[local.theme];
    onTheme(local);
  }
  function saveLocal(patch) {
    Object.assign(local,patch);
    localStorage.setItem(localKey(),JSON.stringify(local));
    applyAppearance();
  }
  function chooseModel() {
    if (!admin()) return toast('模型由管理员统一配置');
    open('providers');
    if (active) return pickModel(active);
    if (!providers.length) editProvider();
  }
  function buildOverview() {
    profile.type = 'button';
    const brand = el('img');
    brand.src = '/icon.svg';
    brand.alt = '';
    const name = el('span','','HoshiCodex');
    name.append(modelSummary);
    profile.append(brand,name,icon('right'));
    profile.onclick = chooseModel;
    nav.querySelector('.nav-title').after(profile);
    for (const key of ['connection','behavior','appearance']) {
      const value = el('span','prefs-value');
      overviewValues[key] = value;
      nav.querySelector('[data-tab="' + key + '"]').append(value);
    }
    overviewValues.connection.textContent = location.hostname;
  }
  buildOverview();
  applyAppearance();
  osDark.onchange = applyAppearance;
  $('#login-theme').onclick = () => saveLocal({theme:document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'});

  function executionLabel() {
    return server.runtime?.mode === 'text-only' ? '纯对话兼容模式' : server.readOnly ? '只读' : server.execution?.label || '可编辑工作区文件';
  }
  function updateToolbar() {
    modelSummary.textContent = active ? active.name + ' · ' + formatModel(active.model) : '添加 API 提供商';
    profile.title = admin() ? (active ? '更换模型' : '管理 API 提供商') : '模型由管理员统一配置';
    const textOnly = server.runtime?.mode === 'text-only';
    overviewValues.behavior.textContent = textOnly ? '纯对话' : server.readOnly ? '只读' : server.execution?.label || '可编辑';
    for (const node of document.querySelectorAll('[data-mode-pick=team],[data-mode-pick=goal]')) node.hidden = textOnly;
    $('#model-name').textContent = active ? formatModel(active.model) : '配置 API';
    $('.model').title = active ? active.name + ' · ' + active.model : '添加 API 提供商';
    $('#active-name').textContent = active?.name || '未配置提供商';
    $('#effort').textContent = effortNames[server.effort];
    const effort = $('.effort');
    effort.title = '推理强度 · ' + effortNames[server.effort] + (server.fastMode ? ' · 快速模式' : '');
    effort.setAttribute('aria-label',effort.title);
    effort.classList.toggle('fast',!!server.fastMode);
    effort.firstElementChild.replaceWith(icon(server.fastMode ? 'fast' : 'brain'));
    // The sheet may have been reopened while a preference was being saved.
    for (const choice of document.querySelectorAll('[data-effort]')) {
      choice.setAttribute('aria-pressed',String(choice.dataset.effort === server.effort));
    }
    for (const toggle of document.querySelectorAll('.fast-mode .switch')) {
      toggle.setAttribute('aria-checked',String(!!server.fastMode));
    }
    $('.model').disabled = !admin();
    $('.permission').title = textOnly ? server.runtime.message : executionLabel();
    $('#permission-label').textContent = overviewValues.behavior.textContent;
    $('.permission svg').replaceWith(icon(server.readOnly ? 'readonly' : 'shield'));
    $('.permission').classList.toggle('readonly',server.readOnly);
  }

  function setProviders(data) {
    providers = data.providers;
    active = providers.find(p => p.id === data.activeId);
    updateToolbar();
  }
  async function load() {
    const current = ++version;
    const [data, preferences] = await Promise.all([api('providers'),api('preferences')]);
    if (version !== current) return;
    server = preferences;
    setProviders(data);
  }
  function setAccount(user) {
    account = user;
    local = { ...defaults };
    try { local = { ...local, ...JSON.parse(localStorage.getItem(localKey()) || '{}') }; } catch {}
    document.querySelectorAll('[data-admin-only]').forEach(node => { node.hidden = !admin(); });
    applyAppearance();
    updateToolbar();
  }
  async function sync() {
    if (!pending && !saving && !panel.open && !$('#dialog').open) await load();
  }
  function reset() {
    version++;
    panel.close();
    content.replaceChildren();
    providers = [];
    active = null;
    server = {effort:'medium',fastMode:false,readOnly:false,instructions:''};
    updateToolbar();
  }
  function notify(text, error = false) {
    clearTimeout(feedback);
    if (!panel.open) return toast(text);
    notice.hidden = false;
    notice.classList.toggle('failure',error);
    notice.replaceChildren(icon(error ? 'error' : 'done'),el('span','',text));
    feedback = setTimeout(() => {notice.hidden = true;}, error ? 6500 : 2900);
  }
  async function perform(button, fn) {
    if (button.disabled) return;
    const before = generation;
    button.disabled = true;
    button.setAttribute('aria-busy','true');
    pending++;
    try { await fn(); }
    catch (error) {
      if (error.status !== 401 && before === generation) {
        if (panel.open) notify(error.message,true);
        else report(error);
      }
    } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      pending--;
    }
  }
  function btn(label, name, fn, cls = 'subtle') {
    const b = el('button',cls);
    b.type = 'button';
    if (name) b.append(icon(name));
    if (label) b.append(el('span','',label));
    if (fn) b.onclick = () => perform(b,fn);
    return b;
  }
  function iconBtn(label, name, fn) {
    const b = btn('',name,fn,'icon');
    b.title = label;
    b.setAttribute('aria-label',label);
    return b;
  }
  function label(title, sub) {
    const box = el('div','row-label',title);
    if (sub) box.append(el('small','',sub));
    return box;
  }
  function row(title, sub, control) {
    const box=el('div','setting-row');
    box.append(label(title,sub));
    if (control) box.append(control);
    return box;
  }
  function group(title,...children) {
    if (title) content.append(el('h3','group-title',title));
    const box=el('div','setting-group');
    box.append(...children);
    content.append(box);
    return box;
  }
  function segment(options,selected,onchange) {
    const control=el('div','segments');
    for (const [key,title] of Object.entries(options)) {
      const b=btn(title,null,async () => {
        if (b.getAttribute('aria-pressed') === 'true') return;
        for (const child of control.children) child.disabled = true;
        try {
          await onchange(key);
          for (const child of control.children) child.setAttribute('aria-pressed',String(child === b));
        } finally {
          for (const child of control.children) child.disabled = false;
        }
      },'segment');
      b.setAttribute('aria-pressed',String(selected===key));
      control.append(b);
    }
    return control;
  }
  function switchRow(title, sub, checked, onchange) {
    const b=btn('',null,async () => {
      const next = b.getAttribute('aria-checked') !== 'true';
      await onchange(next);
      b.setAttribute('aria-checked',String(next));
    },'switch');
    b.setAttribute('aria-label',title);
    b.setAttribute('role','switch');
    b.setAttribute('aria-checked',String(checked));
    return row(title,sub,b);
  }
  function toggle(title, sub, key) {
    return switchRow(title,sub,local[key],value => saveLocal({[key]:value}));
  }
  function select(options,value,title) {
    const field=el('select','dropdown');
    field.setAttribute('aria-label',title);
    for (const [key,text] of Object.entries(options)) field.add(new Option(text,key));
    field.value = value;
    return field;
  }
  async function mutate(path, body, method) {
    const previous = saving;
    if (previous && path !== 'preferences') throw new Error('正在保存设置，请稍候。');
    const owner = account;
    async function apply() {
      // Changing the level and immediately tapping Fast must preserve both edits.
      if (previous) await previous;
      if (account !== owner) return;
      const current = ++version;
      const data = await api(path,body,method);
      if (current !== version) return;
      if (path === 'preferences') {
        server = data;
        updateToolbar();
        if ($('#sheet .effort-menu')) $('#sheet .error')?.remove();
      } else setProviders(data);
    }
    const request = apply();
    saving = request;
    try {
      await request;
    } finally {
      if (saving === request) saving = null;
    }
  }
  const savePreferences = patch => mutate('preferences',patch,'PATCH');

  function header(title, subpage = false) {
    updates.close();
    const returning = !page || (editing && !subpage);
    if (subpage && !editing) listPosition = content.scrollTop;
    generation++;
    editing = subpage;
    $('#prefs-title').textContent=title;
    panel.classList.toggle('editing',subpage);
    panel.classList.toggle('overview',!page);
    notice.hidden = true;
    content.replaceChildren();
    content.scrollTop = 0;
    if (panel.open && local.motion && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const offset = compact.matches ? (returning ? '-10%' : '14%') : '12px';
      const target = page ? content : nav;
      target.animate([{opacity:0,transform:'translateX(' + offset + ')'},{opacity:1,transform:'none'}],
        {duration:280,easing:'cubic-bezier(.19,.85,.25,1)'});
    }
    for (const b of panel.querySelectorAll('[data-tab]')) {
      b.setAttribute('aria-current',String(b.dataset.tab === page));
    }
  }
  function open(tab = compact.matches ? '' : 'providers') {
    if (['users','updates'].includes(tab) && !admin()) tab = 'security';
    $('#dialog').close();
    $('#app').classList.remove('open');
    page = tab;
    header(names[page] || '设置');
    if (!panel.open) {
      panel.showModal();
      nav.scrollTop = 0;
    }
    if (page) views[page]();
    if (!active && page === 'providers') load().then(() => {
      if (active && page === 'providers' && !editing && panel.open) open('providers');
    }).catch(report);
  }
  for (const b of panel.querySelectorAll('[data-tab]')) b.onclick = () => open(b.dataset.tab);
  back.onclick = () => {
    if (!editing) return open('');
    open(page);
    content.scrollTop = listPosition;
  };
  panel.oncancel = event => {
    if (!event.cancelable || !compact.matches || !page) return;
    event.preventDefault();
    back.click();
  };
  $('#prefs-close').onclick = () => panel.close();
  $('#nav-close').onclick = () => panel.close();
  panel.onclick = e => {
    if (e.target !== panel) return;
    const rect=panel.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) panel.close();
  };
  panel.onclose = () => {
    if (panel.open) return;
    updates.close();
    generation++;
    content.replaceChildren();
    notice.hidden = true;
  };
  compact.addEventListener('change',() => {
    if (panel.open && !page && !compact.matches) open('providers');
  });
  // The keyboard may shrink the sheet after Safari has already focused the field.
  new ResizeObserver(() => {
    const field = document.activeElement;
    if (compact.matches && panel.open && content.contains(field) && field.matches('input, textarea, select')) {
      field.scrollIntoView({block:'nearest'});
    }
  }).observe(content);
  $('#leave').onclick = () => perform($('#leave'),logout);

  function providerMark(provider) {
    return el('span','provider-mark custom',Array.from(provider.name)[0].toUpperCase());
  }
  async function activate(provider) {
    const current = generation;
    await mutate('providers/activate',{id:provider.id});
    if (current !== generation) return;
    if (panel.open) open('providers');
    $('#dialog').close();
    notify('已启用 ' + provider.name + ' · ' + formatModel(provider.model));
  }
  function providerList() {
    if (!admin()) {
      group('管理员配置', row('当前模型', active?.model || '等待管理员配置', icon('lock')));
      content.append(el('p','footnote','所有成员统一使用管理员启用的 API 和模型。如需更改，请联系管理员。'));
      return;
    }
    const intro = el('div','pref-intro');
    const hint = active ? '更改从下一条消息生效' : '为 Codex 和 Dot 配置模型';
    intro.append(el('p','',hint),btn('添加提供商','plus',() => editProvider(), 'blue'));
    content.append(intro);
    if (!providers.length) {
      content.append(el('p','footnote','准备好提供商的 HTTPS 接口地址、API 密钥和模型 ID。支持 Responses 和 Chat Completions 协议。'));
      return;
    }
    for (const item of [...providers].sort((a,b) => Number(b.id === active?.id) - Number(a.id === active?.id))) {
      const selected = item.id === active?.id;
      const card = el('section','provider-card' + (selected ? ' current' : ''));
      const top = el('div','provider-head');
      const name = el('strong','',item.name);
      const title = el('div','provider-title');
      title.append(name);
      if (selected) title.append(el('span','active-badge','使用中'));
      const details = el('div','provider-details');
      details.append(title,el('small','',item.baseUrl));
      top.append(providerMark(item),details,iconBtn('编辑 ' + item.name,'pencil',() => editProvider(item)));
      const info = el('div','provider-info');
      info.append(label('模型',item.model),label('协议',protocols[item.protocol]));
      const controls = el('div','provider-actions');
      const result = el('div','probe-result');
      result.hidden = true;
      if (item.keyHint) {
        controls.append(btn('测试连接','wifi',() => probe(item,result)));
        if (selected) controls.append(btn('更换模型','cpu',() => pickModel(item)));
        else controls.append(btn('启用','check',() => activate(item),'blue'));
      } else {
        controls.append(btn('补充 API 密钥','pencil',() => editProvider(item),'blue'));
      }
      card.append(top,info,result,controls);
      content.append(card);
    }
    content.append(el('p','footnote','切换后，继续已有对话会将对话上下文发送至所选提供商。运行中的任务沿用原配置。'));
  }
  async function pickModel(item) {
    header('更换模型', true);
    const current = generation;
    content.append(el('div','footnote',item.name + ' · ' + item.baseUrl));
    const form = el('form','model-form');
    const field = textField(form,'pick-model','模型 ID',item.model,'输入模型 ID 或筛选下方列表');
    const list = el('div','model-catalog');
    const status = el('div','footnote');
    const save = btn('应用模型','check',null,'blue');
    save.type = 'submit';
    form.append(save);
    content.append(form,status,list);
    const apply = async model => {
      await mutate('providers/activate',{id:item.id,model});
      if (current !== generation || !panel.open) return;
      open('providers');
      notify('已应用 ' + formatModel(model));
    };
    form.onsubmit = e => {
      e.preventDefault();
      perform(save,() => apply(field.value.trim()));
    };
    let models = [];
    const render = () => {
      const term = field.value === item.model ? '' : field.value.trim().toLowerCase();
      const matches = models.filter(id => id.toLowerCase().includes(term));
      status.textContent = matches.length ? '可用模型 · ' + matches.length + '，点选即可应用' : '没有匹配项，可手动输入模型 ID。';
      if (matches.length > 200) status.textContent = '显示前 200 个匹配项，输入模型名称可继续筛选。';
      list.replaceChildren();
      for (const model of matches.slice(0,200)) {
        const b = btn(model,'cpu',() => apply(model),'model-result');
        b.setAttribute('aria-current',String(model === item.model));
        if (model === item.model) b.append(icon('check'));
        list.append(b);
      }
    };
    status.append(el('span','spinner'), ' 正在获取模型…');
    try {
      const response = await api('providers/models',{id:item.id});
      if (current !== generation) return;
      models = response.models;
      field.oninput = render;
      render();
    } catch (error) { status.textContent = error.message; }
  }
  function textField(form,name,title,value,placeholder,type = 'text') {
    const item = el('div','form-item');
    const desc = el('label','',title);
    const field = el('input','control');
    field.type = type;
    field.name = name;
    field.id = 'pref-' + name;
    field.placeholder = placeholder;
    field.value = value || '';
    field.autocomplete = type === 'password' ? 'new-password' : 'off';
    field.spellcheck = false;
    field.autocapitalize = 'none';
    field.required = true;
    desc.htmlFor = field.id;
    item.append(desc,field);
    form.append(item);
    return field;
  }
  function displayResult(target,text,failed=false) {
    target.hidden = false;
    target.classList.toggle('failure',failed);
    target.replaceChildren(icon(failed ? 'error' : 'done'),el('span','',text));
  }
  async function probe(item,target) {
    target.hidden = false;
    target.classList.remove('failure');
    target.replaceChildren(el('i','spinner'),'正在验证模型…');
    try {
      const r = await api('providers/test',item);
      if (!target.hidden) displayResult(target,'连接成功 · ' + r.model + ' · ' + r.latencyMs + ' ms');
    } catch (error) {
      if (!target.hidden) displayResult(target,error.message,true);
    }
  }
  function editProvider(item = {}) {
    const exists = Boolean(item.id);
    header(exists ? '编辑提供商' : '添加提供商', true);
    const current = generation;
    const form = el('form','provider-form');
    form.autocomplete = 'off';
    const name = textField(form,'provider','提供商名称',item.name,'例如 OpenAI');
    name.maxLength = 64;
    const url = textField(form,'base-url','API 地址',item.baseUrl,'https://api.openai.com/v1','url');
    url.inputMode = 'url';
    const protocol = select(protocols,item.protocol || 'responses','接口协议');
    const proto = el('div','form-item');
    const protocolLabel=el('label','','接口协议');
    protocol.id = 'pref-protocol';
    protocolLabel.htmlFor = protocol.id;
    protocol.className = 'control';
    proto.append(protocolLabel,protocol);
    form.append(proto);
    const secret = textField(form,'api-key','API 密钥','',item.keyHint ? '已保存 · ' + item.keyHint : '粘贴 API 密钥','password');
    secret.required = !item.keyHint;
    const show = iconBtn('显示或隐藏密钥','eye',() => {
      secret.type = secret.type === 'password' ? 'text' : 'password';
      show.replaceChildren(icon(secret.type === 'text' ? 'hidden' : 'eye'));
    });
    secret.parentElement.append(show);
    const model = textField(form,'model','模型 ID',item.model,'手动输入或从列表选择');
    const result = el('div','probe-result');
    result.hidden = true;
    const models = el('div','model-results');
    models.hidden = true;
    const note = el('p','footnote','填写公网 HTTPS 接口根地址。密钥在你的服务器上加密保存。' +
      (item.keyHint ? '同地址留空沿用原密钥。' : '测试连接会向所选模型发送一条简短请求。'));
    function data() {
      const body = {name:name.value.trim(),baseUrl:url.value.trim(),model:model.value.trim(),protocol:protocol.value};
      if (exists) body.id = item.id;
      if (secret.value.trim()) body.apiKey = secret.value.trim();
      return body;
    }
    let ids = [];
    function renderModels(query='') {
      models.replaceChildren();
      const filtered = ids.filter(id => id.toLowerCase().includes(query.toLowerCase()));
      for (const id of filtered.slice(0,200)) {
        const b = btn(id,model.value === id ? 'check' : null,() => {
          model.value = id;
          models.hidden = true;
          result.hidden = true;
          model.focus();
        },'model-result');
        b.setAttribute('role','option');
        models.append(b);
      }
      if (!filtered.length) models.append(el('span','footnote','没有匹配项，可手动输入'));
      models.hidden = false;
    }
    const fetchModels = btn('获取模型','refresh',async () => {
      if (!url.reportValidity() || !secret.reportValidity()) return;
      const snapshot = data();
      const response = await api('providers/models',snapshot);
      if (current !== generation || protocol.value !== snapshot.protocol ||
          url.value.trim() !== snapshot.baseUrl || secret.value.trim() !== (snapshot.apiKey||'')) return;
      ids = response.models;
      if (!ids.length) return displayResult(result,'接口未返回可用模型，可手动输入 ID。',true);
      if (!model.value && ids.length === 1) model.value = ids[0];
      renderModels();
    },'text-button');
    model.parentElement.prepend(fetchModels);
    form.oninput = e => {
      result.hidden = true;
      if (e.target === model && ids.length) renderModels(model.value);
      if ([url,secret,protocol].includes(e.target)) {
        ids = [];
        models.hidden = true;
        secret.required = !item.keyHint || url.value.trim() !== item.baseUrl;
      }
    };
    form.append(models,note,result);
    const actions = el('div','form-buttons');
    const test = btn('测试连接','wifi',async () => {
      if (form.reportValidity()) await probe(data(),result);
    });
    const save = btn('保存并启用','check',null,'blue');
    save.type = 'submit';
    async function persist(activate) {
      if (!form.reportValidity()) return;
      await mutate('providers',{...data(),activate});
      if (current !== generation) return;
      if (panel.open) open('providers');
      notify(activate ? '已应用到下一条消息' : '已保存提供商');
    }
    form.onsubmit = e => {
      e.preventDefault();
      perform(save,() => persist(true));
    };
    actions.append(test,save);
    form.append(actions);
    const alternatives = el('div','alternatives');
    if (active && item.id !== active.id) alternatives.append(btn('仅保存',null,() => persist(false),'text-button'));
    if (exists) {
      const remove = btn('删除提供商','trash',() => {
        header('删除提供商',true);
        const confirmation = generation;
        content.append(el('p','note','确定删除“'+item.name+'”和保存的密钥？'));
        if (item.id === active?.id) content.append(el('p','footnote','删除后需要重新启用提供商才能继续对话。'));
        content.append(btn('确认删除','trash',async () => {
          await mutate('providers/' + item.id,{},'DELETE');
          if (confirmation !== generation) return;
          open('providers');
          notify('提供商已删除');
        },'destructive'));
      },'text-button danger');
      alternatives.append(remove);
    }
    content.append(form,alternatives);
  }


  function savedConnections() {
    try {
      const entries = JSON.parse(localStorage.getItem('codex-connections:' + account.id) || '[]');
      return entries.filter(item => {
        const url = new URL(item.origin);
        return url.protocol === 'https:' && url.origin === item.origin && typeof item.name === 'string';
      });
    } catch { return []; }
  }
  function editConnection(existing) {
    header(existing ? '编辑连接' : '添加连接', true);
    const form = el('form','provider-form');
    const name = textField(form,'host-name','连接名称',existing?.name,'例如 个人工作区');
    name.maxLength = 36;
    const url = textField(form,'host-url','已部署的面板地址',existing?.origin,'https://域名或公网 IP:端口','url');
    const save = btn('保存连接','check',null,'blue');
    save.type = 'submit';
    const list = savedConnections().filter(item => item.origin !== existing?.origin);
    function store(next) {
      localStorage.setItem('codex-connections:' + account.id,JSON.stringify(next));
      open('connection');
    }
    form.onsubmit = e => {
      e.preventDefault();
      perform(save,() => {
        const target = new URL(url.value.trim());
        if (target.protocol !== 'https:' || target.username || target.password || target.pathname !== '/' ||
            target.search || target.hash || !name.value.trim()) return notify('填写连接名称和 HTTPS 根地址。',true);
        if (target.origin === location.origin || list.some(item => item.origin === target.origin)) return notify('连接已存在。',true);
        store([...list,{name:name.value.trim(),origin:target.origin}]);
      });
    };
    form.append(el('p','footnote','地址仅保存在此设备。打开其他面板后单独登录。'));
    const actions = el('div','form-buttons');
    actions.append(save);
    if (existing) actions.append(btn('移除连接','trash',() => store(list),'text-button danger'));
    form.append(actions);
    content.append(form);
  }
  function connection() {
    const box = el('div','host-card');
    const state = el('span','link-state','正在检查连接');
    const desc = label(location.hostname);
    desc.append(state);
    const check = btn('检查连接','refresh',ping);
    async function ping() {
      const start = performance.now();
      state.className = 'link-state';
      state.textContent = '正在检查连接';
      check.disabled = true;
      try {
        await api('preferences');
        state.classList.add('online');
        state.textContent = '已连接 · ' + Math.round(performance.now()-start) + ' ms';
      } catch {
        state.classList.add('offline');
        state.textContent = '连接失败';
      } finally { check.disabled = false; }
    }
    box.append(icon('monitor'),desc,check);
    content.append(box);
    ping();
    const hosts = savedConnections().map(host => {
      const link = el('a','host-link');
      link.href = host.origin;
      link.rel = 'noopener noreferrer';
      link.target = '_blank';
      link.append(icon('monitor'),label(host.name,host.origin),icon('diagonal'));
      const item = el('div','setting-row');
      item.append(link,iconBtn('编辑连接','pencil',() => editConnection(host)));
      return item;
    });
    group('其他面板',...hosts,btn('添加连接','plus',() => editConnection(),'text-button'));
    group('远程工作区',
      row('面板地址',location.host,iconBtn('复制面板地址','copy',async () => {
        await navigator.clipboard.writeText(location.origin);
        notify('地址已复制');
      })),
      row('API 提供商',active?.name || '未配置',admin() ? btn('管理','cable',() => open('providers')) : icon('lock')),
      row('当前模型',active?.model || '未选择',admin() ? btn('更换','cpu',chooseModel) : icon('lock'))
    );
    group('默认权限',row('执行环境',executionLabel(),btn('设置','shield',() => open('behavior'))));
  }
  function editor() {
    function choice(title,sub,key,options) {
      const menu = select(options,local[key],title);
      menu.onchange = () => saveLocal({[key]:menu.value});
      return row(title,sub,menu);
    }
    group('编写器',
      toggle('发送后收起键盘','','dismissKeyboard'),
      toggle('手机紧凑输入框','空闲时收起工具栏，点输入框展开','compactInput'),
      toggle('显示上下文窗口使用情况','在回复下方显示模型报告的用量','showUsage'),
      choice('后续消息处理方式','任务运行时','followUp',{queue:'排队',interrupt:'打断并发送'}),
      choice('发送快捷键','自动时手机回车换行','sendKey',{auto:'自动',enter:'Enter 发送',ctrl:'Ctrl / ⌘ + Enter'})
    );
    group('行为',
      choice('侧边栏中的对话','','threadFilter',{all:'全部对话',pinned:'已置顶',running:'进行中',week:'最近 7 天'}),
      toggle('任务摘要','在手机任务列表中显示最近一条回复','showPreview'),
      toggle('显示变更标记','显示最近一次记录的新增和删除行数','showChanges'),
      toggle('代码差异行自动换行','','wrapDiff'),
      toggle('实时活动','在首页展示正在处理的任务','liveTasks'),
      toggle('自动跟随回复','向上滚动时暂停跟随','autoScroll')
    );
  }
  function effortPicker() {
    const control = segment(effortNames,server.effort,effort => savePreferences({effort}));
    control.classList.add('effort-levels');
    control.setAttribute('role','group');
    control.setAttribute('aria-label','推理强度');
    const levels = Object.keys(effortNames);
    for (const [index,level] of levels.entries()) {
      const button = control.children[index];
      button.dataset.effort = level;
      const meter = el('i','effort-meter');
      meter.setAttribute('aria-hidden','true');
      for (let i = 0; i < levels.length; i++) {
        const bar = el('i',i > index ? 'dimmed' : '');
        bar.style.height = (4 + 2 * i) + 'px';
        meter.append(bar);
      }
      button.prepend(meter);
    }
    return control;
  }
  function fastModeRow() {
    const box = switchRow('快速模式','向支持的模型请求优先处理，可能额外计费',!!server.fastMode,
      fastMode => savePreferences({fastMode}));
    box.classList.add('fast-mode');
    return box;
  }
  function policyScope() {
    const ultra = server.runtime?.mode === 'text-only' ? '纯对话下，Ultra 使用极高推理强度。' :
      'Ultra 采用极高推理强度，支持时可委派子任务。';
    return ultra + '推理强度和快速模式仅对当前账号生效，模型由管理员统一配置。';
  }
  function behavior() {
    if (server.runtime && server.runtime.mode !== 'standard') {
      group('服务器状态',row(server.runtime.mode === 'text-only' ? '纯对话兼容模式' : '执行环境',server.runtime.message));
    }
    if (server.runtime?.adminRoot) {
      group('管理员权限',row(server.runtime.adminRoot.available ? 'Root 服务已启用' : 'Root 服务未启用',server.runtime.adminRoot.message,
        server.runtime.adminRoot.available ? undefined : btn('复制启用命令','copy',async () => {
          await navigator.clipboard.writeText('sudo /opt/hoshicodex/current/node/bin/node /opt/hoshicodex/current/admin-setup.mjs');
          notify('命令已复制，请在服务器终端运行一次');
        })));
    }
    group('任务默认值',
      row('推理强度',policyScope(),effortPicker()),
      fastModeRow(),
      server.runtime?.mode === 'text-only' ? row('执行权限','仅进行文字对话，不运行命令或工具') :
      row('执行权限',server.execution?.description || '仅限面板工作目录',
        segment({write:server.execution?.label || '可编辑',read:'只读'},server.readOnly ? 'read' : 'write',value => savePreferences({readOnly:value==='read'})))
    );
    content.append(el('h3','group-title','自定义指令'));
    const field = el('textarea','instructions');
    field.setAttribute('aria-label','自定义指令');
    field.rows = 6;
    field.maxLength = 4000;
    field.placeholder = '例如：用简体中文回复，写代码前先简要说明思路。';
    field.value = server.instructions;
    const count = el('small','muted');
    const bar = el('div','form-buttons');
    const save = btn('保存指令','check',null,'blue');
    save.onclick = async () => {
      await perform(save,async () => {
        await savePreferences({instructions:field.value});
        if (field.isConnected) notify('自定义指令已保存，从下一条消息开始应用');
      });
      field.oninput();
    };
    field.oninput = () => {
      count.textContent = field.value.length + ' / 4000';
      save.disabled = save.hasAttribute('aria-busy') || field.value === server.instructions;
    };
    field.oninput();
    bar.append(count,save);
    content.append(field,bar);
  }
  function appearance() {
    const swatches = el('div','themes');
    for (const [mode,title] of Object.entries(themeNames)) {
      const b = btn(title,mode === 'light' ? 'sun' : mode === 'dark' ? 'moon' : 'monitor',() => {
        saveLocal({theme:mode});
        for (const theme of swatches.children) theme.setAttribute('aria-pressed',String(theme===b));
      },'theme-sample');
      b.dataset.mode=mode;
      const preview = el('div','mock-ui');
      preview.append(el('i'),el('i'),el('i'));
      b.prepend(preview);
      b.setAttribute('aria-pressed',String(local.theme === mode));
      swatches.append(b);
    }
    content.append(swatches);
    const colors = el('div','accent-picker');
    for (const [value,title] of Object.entries({blue:'湖蓝',purple:'鸢尾紫',teal:'松石绿',orange:'落日橙'})) {
      const b = iconBtn(title,'check',() => {
        saveLocal({accent:value});
        for (const child of colors.children) child.setAttribute('aria-pressed',String(child===b));
      });
      b.dataset.accent = value;
      b.setAttribute('aria-pressed',String(local.accent===value));
      colors.append(b);
    }
    group('界面',row('强调色','',colors),toggle('过场动画','跟随系统的减弱动态效果设置','motion'));
    group('消息显示',
      row('正文字号','',segment({small:'小',medium:'中',large:'大'},local.font,font => saveLocal({font}))),
      toggle('代码自动换行','长行适应屏幕宽度','wrap'),
      toggle('显示模型名称','','model'),
      toggle('显示消息时间','','time')
    );
    content.append(btn('恢复外观默认值','retry',() => {
      const keys = ['theme','accent','motion','font','wrap','model','time'];
      saveLocal(Object.fromEntries(keys.map(key => [key,defaults[key]])));
      open('appearance');
    },'text-button'));
  }
  function security() {
    group('当前工作区',
      row('当前账号',account?.username || '',el('span','',admin() ? '管理员' : '成员')),
      row('服务器',location.host,icon('monitor')),
      row('访问密码','修改后，其他设备将退出登录',btn('修改密码',null,passwordForm)),
      row('已登录设备','保留当前会话',btn('退出其他设备',null,async () => {
        await api('logout-others',{});
        notify('其他设备已退出登录');
      }))
    );
    content.append(btn('退出当前设备','logout',logout,'text-button danger'));
  }
  function passwordForm() {
    header('修改密码',true);
    const form=el('form','provider-form');
    const current=textField(form,'currentPassword','当前密码','','输入当前密码','password');
    current.autocomplete='current-password';
    const next=textField(form,'newPassword','新密码','','至少 12 个字符','password');
    const again=textField(form,'confirmPassword','确认新密码','','再次输入新密码','password');
    next.minLength = 12;
    next.maxLength = 128;
    const save=btn('更新密码','lock',null,'blue');
    save.type='submit';
    form.onsubmit = e => {
      e.preventDefault();
      perform(save,async () => {
        if (next.value !== again.value) return notify('两次输入的密码不一致',true);
        await api('password',{currentPassword:current.value,newPassword:next.value});
        form.reset();
        open('security');
        notify('已更新密码，请在其他设备使用新密码登录');
      });
    };
    form.append(el('p','footnote','确认后原访问密码失效，请保存好新密码。'),save);
    content.append(form);
  }
  function modelMenu() {
    if (!admin()) return toast('模型由管理员统一配置');
    if (!active) return chooseModel();
    openSheet('提供商与模型');
    for (const p of providers) {
      if (!p.keyHint) continue;
      const b = option('cpu',formatModel(p.model),() => activate(p),p.id === active?.id ? icon('check') : '');
      b.querySelector('span').append(el('small','',p.name));
    }
    $('#sheet').append(el('div','separator'));
    option('list','选择其他模型',chooseModel);
    option('cable','管理 API 提供商',() => open('providers'));
  }
  function effortMenu() {
    openSheet('推理强度');
    const box = el('div','effort-menu');
    const fast = fastModeRow();
    fast.prepend(icon('fast'));
    const {title,hint} = modes.persistent;
    const current = modes[tools.mode];
    const scope = current && tools.mode !== 'persistent' ? '本次任务将退出' + current.title + '。' : '仅本次任务。';
    const persistent = switchRow(title,scope + hint,tools.mode === 'persistent',enabled => {
      $('#dialog').close();
      tools.selectMode(enabled ? 'persistent' : 'default');
    });
    persistent.prepend(icon('persistent'));
    box.append(effortPicker(),el('p','',policyScope()),fast,persistent);
    $('#sheet').append(box);
  }
  function permissionMenu() {
    openSheet('执行权限');
    if (server.runtime?.mode === 'text-only') {
      $('#sheet').append(el('p','note',server.runtime.message));
      return;
    }
    if (server.execution) $('#sheet').append(el('p','note',server.execution.description));
    for (const readOnly of [false,true]) {
      option(readOnly ? 'readonly' : 'shield',readOnly ? '只读' : server.execution?.label || '可编辑工作区文件',async () => {
        await savePreferences({readOnly});
        $('#dialog').close();
      },server.readOnly === readOnly ? icon('check') : '');
    }
  }
  async function users() {
    const current = generation;
    content.append(el('p','footnote','正在加载成员…'));
    try {
      const data = await api('admin/users');
      if (current !== generation || !panel.open || page !== 'users') return;
      content.replaceChildren();
      const registration = el('input');
      registration.type = 'checkbox';
      registration.checked = data.registrationEnabled;
      registration.setAttribute('aria-label','允许成员注册');
      registration.onchange = () => perform(registration,async () => {
        try {
          await api('admin/settings',{registrationOpen:registration.checked},'PATCH');
          notify(registration.checked ? '已开放成员注册' : '已关闭成员注册');
        } catch (error) { registration.checked = !registration.checked; throw error; }
      });
      group('注册设置',row('允许成员注册','需先启用 API 和模型；成员注册后可直接使用',registration));
      for (const user of data.users) {
        const label = user.role === 'admin' ? '管理员' : user.disabled ? '已停用' : '成员';
        const control = user.role === 'admin' ? icon('shield') : btn(user.disabled ? '启用' : '停用',null,async () => {
          if (!user.disabled && !confirm('停用 ' + user.username + '？该成员的设备将退出登录，运行中的任务也会停止。')) return;
          await api('admin/users/' + user.id,{disabled:!user.disabled},'PATCH');
          if (panel.open && page === 'users') open('users');
        });
        group(user.username,row('账号状态',label,control));
      }
      content.append(el('p','footnote','每个成员拥有独立的对话、Dot 记忆、附件和工作区；停用账号不会删除其数据。'));
    } catch (error) { if (current === generation) notify(error.message,true); }
  }
  const views = {connection,providers:providerList,editor,behavior,appearance,security,users,updates:updates.open};
  return {open, reset, load, sync, setAccount, modelMenu, effortMenu, permissionMenu, formatModel,
    get textOnly() { return server.runtime?.mode === 'text-only'; },
    get workspace() { return server.workspace; },
    get readOnly() { return server.readOnly; },
    get effort() { return server.effort; },
    get fastMode() { return !!server.fastMode; },
    get saving() { return saving; },
    get local() { return local; }, get active() { return active; }};
}
