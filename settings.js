import { createUpdates } from './update-ui.js';
import { modes } from './compose-tools.js';
import { defaultSessionLimit, compactAfterCalls } from './context-policy.mjs';
import { createTaskAlerts, describeTaskAlerts, mergeTaskAlerts } from './task-notifications.mjs';

const names = {connection:'工作区连接', providers:'API 提供商', editor:'编写器与任务', behavior:'对话与权限', appearance:'外观与操作', security:'账户与安全', users:'成员管理', updates:'检查更新'};
const effortNames = {low:'低', medium:'中', high:'高', xhigh:'极高', ultra:'Ultra'};
const themeNames = {light:'浅色',dark:'深色',system:'跟随系统'};
const protocols = {responses:'Responses',chat:'Chat Completions'};
const compactNames = {adaptive:'自动',early:'提前',standard:'标准'};
const defaults = {
  theme:'system', accent:'blue', font:'medium', wrap:false, time:true, model:true, motion:true,
  leading:'normal', codeSize:'medium', activityMode:'open', alertMode:'off',
  autoScroll:true, sendKey:'auto', dismissKeyboard:true, showUsage:true, followUp:'queue',
  threadFilter:'all', showPreview:true, showChanges:true, wrapDiff:true, liveTasks:true, compactInput:true,
};
const formatModel = value => value.replace(/^gpt-(\d+(?:\.\d+)?)$/i, 'GPT-$1');
const compact = matchMedia('(max-width:760px)');
const osDark = matchMedia('(prefers-color-scheme: dark)');

// Restrict search to known UI labels; never index account content or keys.
const searchLabels = {
  connection: ['检查连接','添加连接','面板地址','当前模型'],
  providers: ['添加提供商 接口地址 密钥 key Responses Chat 模型','单会话调用上限 轮数 请求次数','模型上下文处理 不压缩 接续 新会话 上下文窗口 tokens'],
  editor: [
    '发送后收起键盘','手机紧凑输入框','上下文用量 窗口 tokens','后续消息处理方式 排队 打断',
    '发送快捷键 Enter 回车','任务提醒 任务结果提醒 完成 待回答 选择 提示 通知','执行步骤 展开 折叠 活动',
    '侧边栏中的对话 置顶 待回答','任务摘要','显示变更标记','代码差异行自动换行 diff','实时活动','自动跟随回复 滚动',
  ],
  behavior: ['推理强度 模型 思考 极高 Ultra','快速模式 fast','长任务压缩 上下文 自动压缩','执行权限 只读 可编辑','最大同时运行任务数 并发 任务上限 数量','同时运行的子代理 多智能体 并发 数量','自定义指令 提示词'],
  appearance: [
    '主题 深色 浅色 跟随系统 夜间','强调色 颜色','过场动画','正文字号 字体 大小','行距 间距 排版',
    '代码字号 文字大小','代码自动换行','显示模型名称','显示消息时间','恢复外观默认值 重置',
  ],
  security: ['修改密码 访问 登录','退出其他设备 会话','导出对话 下载 数据 历史 记录 备份 JSON Markdown'],
  users: ['允许成员注册 开放 注册 停用 启用'],
  updates: ['检查更新 版本 升级 安装'],
  dot: ['Dot 主动 提醒 记忆 问候'],
};

export function createSettings({ $, el, icon, api, openSheet, option, toast, report, tools, logout, onTheme }) {
  const panel = $('#settings');
  const content = $('#prefs-content');
  const notice = $('#prefs-status');
  const back = $('#prefs-back');
  const nav = panel.querySelector('.prefs-nav');
  const query = $('#prefs-query');
  const results = nav.querySelector('.prefs-results');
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
  let renderedPage;
  let subpageFocus;
  let actionFocus;
  let listPosition = 0;
  let generation = 0;
  let version = 0;
  let feedback;
  let pending = 0;
  let saving;
  const taskAlerts = createTaskAlerts();
  let taskNotification;
  let pendingAlert = [];
  try {
    local = {...defaults,...JSON.parse(localStorage.getItem('codex-ui') || '{}')};
  } catch { /* Reset invalid browser preferences. */ }

  function applyAppearance() {
    const dark = local.theme === 'dark' || (local.theme === 'system' && osDark.matches);
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.font = local.font;
    root.dataset.accent = local.accent;
    root.dataset.leading = local.leading;
    root.dataset.codeSize = local.codeSize;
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
    const updated = {...local,...patch};
    localStorage.setItem(localKey(),JSON.stringify(updated));
    local = updated;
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
    profile.onclick = () => admin() ? chooseModel() : open('providers');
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
    taskAlerts.reset();
    taskNotification?.close();
    taskNotification = null;
    pendingAlert = [];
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
  function observeTasks(chats) {
    if (!account) return;
    const events = taskAlerts.observe(chats);
    pendingAlert = mergeTaskAlerts(pendingAlert, [], chats);
    if (local.alertMode === 'off' || !events.length) return;
    const alert = describeTaskAlerts(events);
    const owner = account;
    if (document.hidden && local.alertMode === 'system' && window.Notification?.permission === 'granted') {
      try {
        taskNotification?.close();
        const notice = new Notification('HoshiCodex', { body:alert.status, icon:'/codex-192.png' });
        taskNotification = notice;
        notice.onclick = () => {
          notice.close();
          if (account !== owner) return;
          window.focus();
          location.hash = '#/' + alert.target.id;
        };
        return;
      } catch {
        // Some mobile browsers expose permission APIs but only support push.
        local.alertMode = 'page';
      }
    }
    if (document.hidden) pendingAlert = mergeTaskAlerts(pendingAlert, events, chats);
    else notify(alert.text);
  }
  document.addEventListener('visibilitychange',() => {
    if (document.hidden || !pendingAlert.length) return;
    const alert = describeTaskAlerts(pendingAlert);
    if (local.alertMode !== 'off' && account) notify(alert.text);
    pendingAlert = [];
  });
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
    const previousFocus = actionFocus;
    // Disabling a focused button blurs it before a synchronous page change.
    actionFocus = document.activeElement === button ? button : null;
    button.disabled = true;
    button.setAttribute('aria-busy','true');
    pending++;
    try {
      let result;
      try { result = fn(); }
      finally { actionFocus = previousFocus; }
      await result;
    }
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
    box.dataset.setting = title;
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
      // A failed patch reports through its own control; later independent
      // preference changes still need to be sent in their original order.
      if (previous) await previous.catch(() => {});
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

  function searchSettings() {
    const term = query.value.trim().toLowerCase();
    results.replaceChildren();
    results.hidden = !term;
    nav.classList.toggle('searching',!!term);
    if (!term) return;
    const matches = text => text.toLowerCase().includes(term);
    for (const [tab,labels] of Object.entries(searchLabels)) {
      const source = tab === 'dot' ? $('#prefs-dot') : nav.querySelector('[data-tab="' + tab + '"]');
      if (source.hidden) continue;
      const name = names[tab] || 'Dot 偏好';
      if (tab === 'providers' && !admin() && !matches(name)) continue;
      const hits = labels.filter(matches).map(text => tab === 'dot' ? name : text.split(' ')[0]);
      if (matches(name) && !hits.includes(name)) hits.unshift(name);
      for (const hit of hits) {
        if (hit === '长任务压缩' && server.runtime?.mode === 'text-only') continue;
        if (['最大同时运行任务数','同时运行的子代理'].includes(hit) && !admin()) continue;
        const result = el('button','prefs-hit');
        result.append(source.querySelector('svg').cloneNode(true),label(hit,hit === name ? '' : name),icon('right'));
        result.onclick = () => {
          const restoreFocus = document.activeElement === query || result.contains(document.activeElement);
          query.blur();
          clearSearch();
          source.click();
          const target = Array.from(content.querySelectorAll('[data-setting],.group-title,button'))
            .find(node => (node.dataset.setting || node.textContent) === hit);
          if (target) {
            target.scrollIntoView({block:'center'});
            target.classList.add('prefs-found');
            setTimeout(() => target.classList.remove('prefs-found'),1700);
          }
          if (restoreFocus && document.activeElement === document.body) {
            const control = target?.matches('button,input,select,textarea') ? target :
              target?.querySelector('button,input,select,textarea');
            (control || (compact.matches ? back : nav.querySelector('[data-tab="' + page + '"]')))?.focus({preventScroll:true});
          }
        };
        results.append(result);
      }
    }
    if (!results.childElementCount) results.append(el('p','footnote','没有找到相关设置'));
  }
  function clearSearch() {
    query.value = '';
    searchSettings();
  }
  query.oninput = searchSettings;
  query.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'Enter' && results.querySelector('button')) {
      event.preventDefault();
      results.querySelector('button').click();
    }
    if (event.key === 'Escape' && query.value) {
      event.preventDefault();
      clearSearch();
    }
  };
  $('#prefs-dot').onclick = () => {
    panel.close();
    document.dispatchEvent(new Event('dot:settings'));
  };

  function header(title, subpage = false) {
    const focused = actionFocus || document.activeElement;
    const displaced = panel.open && panel.contains(focused) && focused.getClientRects().length ? focused : null;
    const previousPage = renderedPage;
    const restore = editing && !subpage && page === previousPage ? subpageFocus : null;
    if (subpage && !editing) {
      subpageFocus = content.contains(focused) ? {
        label:focused.getAttribute('aria-label'), text:focused.textContent,
      } : null;
    } else if (!subpage) subpageFocus = null;
    renderedPage = page;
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
    if (displaced) {
      const current = generation;
      // Views populate after header(); preserve any focus taken in the meantime.
      queueMicrotask(() => {
        if (current !== generation || !panel.open ||
            ![document.body,displaced].includes(document.activeElement)) return;
        if (displaced.isConnected && displaced.getClientRects().length && !displaced.disabled) return;
        const controls = [...content.querySelectorAll('input:not([type="hidden"]),textarea,select,button')]
          .filter(node => !node.disabled && node.getClientRects().length);
        const original = restore && controls.find(node => restore.label ?
          node.getAttribute('aria-label') === restore.label : node.textContent === restore.text);
        const target = compact.matches && !page ? nav.querySelector('[data-tab="' + previousPage + '"]') :
          original || (subpage ? controls[0] : null) ||
          (compact.matches ? back : controls[0] || nav.querySelector('[data-tab="' + page + '"]'));
        target?.focus({preventScroll:true});
      });
    }
  }
  function open(tab = compact.matches ? '' : 'providers') {
    if (['users','updates'].includes(tab) && !admin()) tab = 'security';
    $('#dialog').close();
    $('#app').classList.remove('open');
    page = tab;
    header(names[page] || '设置');
    if (!panel.open) {
      clearSearch();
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
    clearSearch();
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
      if (item.contextPolicy?.mode === 'rollover') info.append(label('上下文','不压缩 · 自动接续'));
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
    form.append(models);
    const limit = textField(form,'session-limit','单会话调用上限',item.sessionLimit ?? defaultSessionLimit,'100','number');
    limit.min = '10';
    limit.max = '10000';
    limit.inputMode = 'numeric';
    limit.parentElement.append(el('small','footnote','按提供商的限制填写。压缩模式会提前整理；不压缩模式在达到上限前接续新会话。'));
    const contextPolicies = new Map((item.contextPolicies || []).map(policy => [policy.model,{...policy}]));
    const contextMode = select({compact:'压缩上下文',rollover:'不压缩，接续新会话'},'compact','模型上下文处理');
    const contextRow = el('div','form-item');
    const contextLabel = el('label','','模型上下文处理');
    contextMode.id = 'pref-context-mode';
    contextLabel.htmlFor = contextMode.id;
    contextMode.className = 'control';
    contextRow.append(contextLabel,contextMode,el('small','footnote','仅应用于此提供商下的对应模型 ID，其他模型保留各自设置。自动会话接续适用于完整 Codex 执行环境。'));
    form.append(contextRow);
    const contextWindow = textField(form,'context-window','模型上下文窗口（tokens）',128000,'128000','number');
    contextWindow.min = '4096';
    contextWindow.max = '2000000';
    contextWindow.step = '1';
    contextWindow.inputMode = 'numeric';
    contextWindow.parentElement.append(el('small','footnote','按上游实际窗口填写。用量达到约 80% 或会话调用上限前，会保留任务进展并接续新会话；不会请求压缩。'));
    let contextModel = model.value.trim();
    function saveContextDraft() {
      if (!contextModel) return;
      if (contextMode.value === 'rollover') contextPolicies.set(contextModel,{model:contextModel,mode:'rollover',contextWindow:contextWindow.valueAsNumber});
      else contextPolicies.delete(contextModel);
    }
    function showContextMode() {
      const rollover = contextMode.value === 'rollover';
      contextWindow.parentElement.hidden = !rollover;
      contextWindow.disabled = !rollover;
      contextWindow.required = rollover;
    }
    function loadContextDraft() {
      contextModel = model.value.trim();
      const policy = contextPolicies.get(contextModel);
      contextMode.value = policy?.mode || 'compact';
      contextWindow.value = policy && !Number.isFinite(policy.contextWindow) ? '' : policy?.contextWindow ?? 128000;
      showContextMode();
    }
    function syncContextModel() {
      if (contextModel === model.value.trim()) return;
      saveContextDraft();
      loadContextDraft();
    }
    contextMode.onchange = showContextMode;
    loadContextDraft();
    const note = el('p','footnote','填写公网 HTTPS 接口根地址。密钥在你的服务器上加密保存。' +
      (item.keyHint ? '同地址留空沿用原密钥。' : '测试连接会向所选模型发送一条简短请求。'));
    function data() {
      syncContextModel();
      saveContextDraft();
      const body = {name:name.value.trim(),baseUrl:url.value.trim(),model:model.value.trim(),protocol:protocol.value,
        sessionLimit:limit.valueAsNumber,contextPolicies:[...contextPolicies.values()]};
      if (exists) body.id = item.id;
      if (secret.value.trim()) body.apiKey = secret.value.trim();
      return body;
    }
    function validateContextDrafts() {
      syncContextModel();
      saveContextDraft();
      const invalid = [...contextPolicies.values()].find(policy => !Number.isInteger(policy.contextWindow) ||
        policy.contextWindow < 4096 || policy.contextWindow > 2000000);
      if (!invalid) return true;
      model.value = invalid.model;
      loadContextDraft();
      contextWindow.focus();
      contextWindow.reportValidity();
      return false;
    }
    let ids = [];
    function renderModels(query='') {
      models.replaceChildren();
      const filtered = ids.filter(id => id.toLowerCase().includes(query.toLowerCase()));
      for (const id of filtered.slice(0,200)) {
        const b = btn(id,model.value === id ? 'check' : null,() => {
          model.value = id;
          syncContextModel();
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
      if (!url.reportValidity() || !secret.reportValidity() || !validateContextDrafts()) return;
      const snapshot = data();
      const response = await api('providers/models',snapshot);
      if (current !== generation || protocol.value !== snapshot.protocol ||
          url.value.trim() !== snapshot.baseUrl || secret.value.trim() !== (snapshot.apiKey||'')) return;
      ids = response.models;
      if (!ids.length) return displayResult(result,'接口未返回可用模型，可手动输入 ID。',true);
      if (!model.value && ids.length === 1) {
        model.value = ids[0];
        syncContextModel();
      }
      renderModels();
    },'text-button');
    model.parentElement.prepend(fetchModels);
    form.oninput = e => {
      result.hidden = true;
      if (e.target === model) syncContextModel();
      if (e.target === model && ids.length) renderModels(model.value);
      if ([url,secret,protocol].includes(e.target)) {
        ids = [];
        models.hidden = true;
        secret.required = !item.keyHint || url.value.trim() !== item.baseUrl;
      }
    };
    form.append(note,result);
    const actions = el('div','form-buttons');
    const test = btn('测试连接','wifi',async () => {
      if (validateContextDrafts() && form.reportValidity()) await probe(data(),result);
    });
    const save = btn('保存并启用','check',null,'blue');
    save.type = 'submit';
    async function persist(activate) {
      if (!validateContextDrafts() || !form.reportValidity()) return;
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
  function choice(title,sub,key,options) {
    const menu = select(options,local[key],title);
    menu.onchange = () => saveLocal({[key]:menu.value});
    return row(title,sub,menu);
  }
  function alertSettings() {
    const supported = typeof window.Notification === 'function' && typeof Notification.requestPermission === 'function';
    const selected = () => local.alertMode === 'system' && (!supported || Notification.permission !== 'granted')
      ? 'page' : local.alertMode;
    const mode = select({off:'关闭',page:'站内',...(supported ? {system:'站内和系统'} : {})},
      selected(),'任务提醒');
    mode.onchange = () => perform(mode,async () => {
      const owner = account;
      try {
        if (mode.value === 'system' && Notification.permission !== 'granted') {
          const permission = await Notification.requestPermission();
          if (permission !== 'granted') throw new Error('浏览器未授权通知，可在网站权限中开启。');
        }
        if (account !== owner || !mode.isConnected) return;
        saveLocal({alertMode:mode.value});
        if (mode.value === 'off') pendingAlert = [];
        if (mode.value !== 'system') taskNotification?.close();
      } catch (error) {
        mode.value = selected();
        throw error;
      }
    });
    const hint = supported ? '任务完成、出错或等待你回答时提醒。后台通知取决于浏览器支持。' :
      '任务完成、出错或等待你回答时在站内提醒，回到网页后查看。';
    return row('任务提醒',hint,mode);
  }
  function editor() {
    group('任务进度',
      alertSettings(),
      choice('执行步骤','每轮都可以手动展开或收起','activityMode',{open:'默认展开',live:'结束后收起',compact:'默认收起'}),
      toggle('上下文用量','显示模型报告的窗口用量','showUsage'),
      toggle('自动跟随回复','向上滚动时暂停跟随','autoScroll')
    );
    group('编写器',
      choice('后续消息处理方式','任务运行时','followUp',{queue:'排队',interrupt:'打断并发送'}),
      choice('发送快捷键','自动时手机回车换行','sendKey',{auto:'自动',enter:'Enter 发送',ctrl:'Ctrl / ⌘ + Enter'}),
      toggle('发送后收起键盘','','dismissKeyboard'),
      toggle('手机紧凑输入框','空闲时收起工具栏，点输入框展开','compactInput')
    );
    group('任务列表',
      choice('侧边栏中的对话','','threadFilter',{all:'全部对话',pinned:'已置顶',running:'进行中',needsInput:'待回答',week:'最近 7 天'}),
      toggle('任务摘要','在手机任务列表中显示最近一条回复','showPreview'),
      toggle('显示变更标记','显示最近一次记录的新增和删除行数','showChanges'),
      toggle('代码差异行自动换行','','wrapDiff'),
      toggle('实时活动','在首页展示正在处理的任务','liveTasks')
    );
  }
  function compactionSetting() {
    if (active?.contextPolicy?.mode === 'rollover') {
      const window = active.contextPolicy.contextWindow;
      const count = Math.max(1,(active.sessionLimit ?? defaultSessionLimit)-1);
      return row('长任务压缩','当前模型不压缩。上下文达到 '+Math.floor(window*0.8).toLocaleString()+' tokens 或主会话调用 '+count+' 次时，保留进展并接续新会话。',
        admin() ? btn('配置模型','sliders',() => editProvider(active)) : icon('lock'));
    }
    function hint() {
      const mode = server.autoCompact || 'adaptive';
      const count = compactAfterCalls(mode,active?.sessionLimit);
      const trigger = count ? '或主会话发起 '+count+' 次模型调用' : '';
      return '上下文用量达 '+(mode === 'early' ? '65%' : '85%')+trigger+'时整理。压缩会消耗模型用量。';
    }
    const control = segment(compactNames,server.autoCompact || 'adaptive',async autoCompact => {
      await savePreferences({autoCompact});
      block.querySelector('small').textContent = hint();
    });
    control.setAttribute('role','group');
    control.setAttribute('aria-label','长任务压缩');
    const block = row('长任务压缩',hint(),control);
    block.classList.add('stacked-setting');
    return block;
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
  function agentThreadsSetting() {
    if (!admin()) return;
    const owner = account;
    const current = generation;
    const options = Object.fromEntries(Array.from({length:20},(_,i) => [i + 1,(i + 1) + ' 个']));
    const picker = select(options,'','同时运行的子代理');
    picker.disabled = true;
    const hint = el('p','footnote','正在读取子代理设置…');
    let saved;
    const valid = () => account === owner && admin() && current === generation && page === 'behavior' && panel.open;
    const accepted = value => Number.isInteger(value) && value >= 1 && value <= 20;
    const retry = btn('重试',null,loadLimit);
    retry.hidden = true;
    const block = row('同时运行的子代理','每个对话最多 20 个，不含主代理；对所有账号生效',picker);
    block.append(retry);
    const box = group('子代理（管理员设置）',block);
    box.dataset.adminOnly = '';
    box.previousElementSibling.dataset.adminOnly = '';
    hint.dataset.adminOnly = '';
    content.append(hint);
    async function loadLimit() {
      if (!valid()) return;
      picker.disabled = true;
      retry.hidden = true;
      hint.textContent = '正在读取子代理设置…';
      try {
        const data = await api('admin/agents');
        if (!valid()) return;
        if (!accepted(data.maxThreads)) throw new Error('服务器返回的子代理数量无效。');
        saved = data.maxThreads;
        picker.value = String(saved);
        picker.hidden = false;
        picker.disabled = false;
        hint.textContent = '保存后，新启动的 Codex 进程使用此上限，正在运行的任务继续执行。';
      } catch (error) {
        if (!valid()) return;
        picker.hidden = true;
        retry.hidden = false;
        hint.textContent = '无法读取子代理设置，请重试。';
        if (error.status !== 401) notify(error.message,true);
      }
    }
    picker.onchange = () => perform(picker,async () => {
      if (!valid()) return;
      const maxThreads = Number(picker.value);
      if (!accepted(maxThreads)) {
        picker.value = String(saved);
        throw new Error('子代理数量须为 1 至 20 的整数。');
      }
      try {
        const data = await api('admin/agents',{maxThreads},'PATCH');
        if (!valid()) return;
        if (!accepted(data.maxThreads)) throw new Error('服务器返回的子代理数量无效。');
        saved = data.maxThreads;
        picker.value = String(saved);
        notify('已保存：每个对话最多同时运行 ' + saved + ' 个子代理，新启动的 Codex 进程生效');
      } catch (error) {
        if (!valid()) return;
        picker.value = String(saved);
        throw error;
      }
    });
    loadLimit();
  }
  function taskConcurrencySetting() {
    if (!admin()) return;
    const owner = account;
    const current = generation;
    const options = Object.fromEntries(Array.from({length:20},(_,i) => [i + 1,(i + 1) + ' 个']));
    const picker = select(options,'','最大同时运行任务数');
    picker.disabled = true;
    const hint = el('p','footnote','正在读取任务并发设置…');
    let saved;
    const valid = () => account === owner && admin() && current === generation && page === 'behavior' && panel.open;
    const accepted = value => Number.isInteger(value) && value >= 1 && value <= 20;
    const retry = btn('重试',null,loadLimit);
    retry.hidden = true;
    const block = row('最大同时运行任务数','每个账号可同时运行的任务上限，对所有账号生效；子代理数量另行设置',picker);
    block.append(retry);
    const box = group('任务并发（管理员设置）',block);
    box.dataset.adminOnly = '';
    box.previousElementSibling.dataset.adminOnly = '';
    hint.dataset.adminOnly = '';
    content.append(hint);
    async function loadLimit() {
      if (!valid()) return;
      picker.disabled = true;
      retry.hidden = true;
      hint.textContent = '正在读取任务并发设置…';
      try {
        const data = await api('admin/tasks');
        if (!valid()) return;
        if (!accepted(data.maxConcurrentTasks)) throw new Error('服务器返回的任务数量无效。');
        saved = data.maxConcurrentTasks;
        picker.value = String(saved);
        picker.hidden = false;
        picker.disabled = false;
        hint.textContent = '保存后立即用于新任务；降低上限不会中断运行中的任务。同一对话的排队消息依次执行。';
      } catch (error) {
        if (!valid()) return;
        picker.hidden = true;
        retry.hidden = false;
        hint.textContent = '无法读取任务并发设置，请重试。';
        if (error.status !== 401) notify(error.message,true);
      }
    }
    picker.onchange = () => perform(picker,async () => {
      if (!valid()) return;
      const maxConcurrentTasks = Number(picker.value);
      if (!accepted(maxConcurrentTasks)) {
        picker.value = String(saved);
        throw new Error('任务数量须为 1 至 20 的整数。');
      }
      try {
        const data = await api('admin/tasks',{maxConcurrentTasks},'PATCH');
        if (!valid()) return;
        if (!accepted(data.maxConcurrentTasks)) throw new Error('服务器返回的任务数量无效。');
        saved = data.maxConcurrentTasks;
        picker.value = String(saved);
        notify('已保存：每个账号最多同时运行 ' + saved + ' 个任务，新任务立即生效');
      } catch (error) {
        if (!valid()) return;
        picker.value = String(saved);
        throw error;
      }
    });
    loadLimit();
  }
  function behavior() {
    if (server.runtime && server.runtime.mode !== 'standard') {
      group('服务器状态',row(server.runtime.mode === 'text-only' ? '纯对话兼容模式' : '执行环境',server.runtime.message));
    }
    if (server.runtime?.adminRoot) {
      const root = server.runtime.adminRoot;
      group('管理员权限',row(root.updateRequired ? 'Root 组件待更新' : root.available ? 'Root 服务已启用' : 'Root 服务未启用',root.message,
        btn(root.available ? '复制更新命令' : '复制启用命令','copy',async () => {
          await navigator.clipboard.writeText('sudo /opt/hoshicodex/current/node/bin/node /opt/hoshicodex/current/admin-setup.mjs');
          notify(root.available ? '命令已复制，请等管理员任务结束后在服务器终端运行' : '命令已复制，请在服务器终端运行一次');
        })));
    }
    group('任务默认值',
      row('推理强度',policyScope(),effortPicker()),
      fastModeRow(),
      server.runtime?.mode === 'text-only'
        ? row('长任务压缩','纯对话模式每轮使用新的请求，不进行上下文压缩。自动会话接续适用于完整 Codex 执行环境。')
        : compactionSetting(),
      server.runtime?.mode === 'text-only' ? row('执行权限','仅进行文字对话，不运行命令或工具') :
      row('执行权限',server.execution?.description || '仅限面板工作目录',
        segment({write:server.execution?.label || '可编辑',read:'只读'},server.readOnly ? 'read' : 'write',value => savePreferences({readOnly:value==='read'})))
    );
    taskConcurrencySetting();
    agentThreadsSetting();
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
    const themes = el('section','theme-picker');
    themes.dataset.setting = '主题';
    themes.append(swatches);
    content.append(themes);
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
    const preview = el('div','reading-preview');
    preview.setAttribute('aria-label','阅读效果预览');
    const author = el('div','reading-author','Codex');
    author.prepend(icon('code'));
    const sample = el('p','','先写一段简短的问候语，再把它显示在首页。');
    preview.append(author,sample,el('code','','const hello = "HoshiCodex";'));
    group('阅读预览',
      preview,
      row('正文字号','',segment({small:'小',medium:'中',large:'大',xlarge:'特大'},local.font,font => saveLocal({font}))),
      row('行距','',segment({tight:'紧凑',normal:'标准',loose:'宽松'},local.leading,leading => saveLocal({leading}))),
      row('代码字号','',segment({small:'小',medium:'中',large:'大'},local.codeSize,codeSize => saveLocal({codeSize})))
    );
    group('消息显示',
      toggle('代码自动换行','长行适应屏幕宽度','wrap'),
      toggle('显示模型名称','','model'),
      toggle('显示消息时间','','time')
    );
    content.append(btn('恢复外观默认值','retry',() => {
      const keys = ['theme','accent','motion','font','leading','codeSize','wrap','model','time'];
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
    group('个人数据',row('导出对话','将本账号的 Codex 对话正文保存到设备',btn('选择范围','download',exportPage)));
    content.append(btn('退出当前设备','logout',logout,'text-button danger'));
  }
  function exportPage() {
    header('导出对话',true);
    const owner = account;
    const currentId = location.hash.match(/^#\/([a-f0-9-]{36})$/)?.[1];
    const scope = select({
      ...(currentId ? {current:'当前对话'} : {}), pinned:'已置顶', archived:'已归档', all:'全部对话',
    },currentId ? 'current' : 'all','导出范围');
    const format = select({md:'Markdown',json:'JSON'},'md','文件格式');
    const progress = el('p','footnote');
    progress.setAttribute('role','status');
    const start = btn('下载到设备','download',download,'blue');
    group('导出选项',row('导出范围','',scope),row('文件格式','',format));
    content.append(el('p','footnote','导出本账号的 Codex 对话标题、时间和消息正文。图片、附件、工具记录与 Dot 消息将跳过。'));
    const actions = el('div','form-buttons');
    actions.append(start);
    content.append(actions,progress);
    async function download() {
      const valid = () => panel.open && start.isConnected && account === owner;
      scope.disabled = format.disabled = true;
      progress.textContent = '正在读取对话列表…';
      try {
        const {chats} = await api('chats');
        if (!valid()) return;
        const selected = chats.filter(chat => scope.value === 'all' ||
          (scope.value === 'current' ? chat.id === currentId : chat[scope.value]));
        if (!selected.length) {
          progress.textContent = '所选范围内没有对话。';
          return;
        }
        const json = format.value === 'json';
        const parts = json ? ['['] : [];
        for (const [index,chat] of selected.entries()) {
          progress.textContent = '正在整理第 ' + (index + 1) + ' / ' + selected.length + ' 个对话…';
          const result = await api('chats/' + chat.id);
          if (!valid()) return;
          const messages = result.messages.map(({role,text,createdAt}) => ({role,text,createdAt}));
          if (json) {
            if (index) parts.push(',');
            parts.push(JSON.stringify({title:chat.title,messages},null,2));
          } else {
            parts.push('# ' + chat.title + '\n\n');
            for (const message of messages) {
              const time = new Date(message.createdAt).toLocaleString('zh-CN');
              parts.push('## ' + (message.role === 'user' ? '我' : 'Codex') + ' · ' + time + '\n\n' + message.text + '\n\n');
            }
          }
        }
        if (json) parts.push(']');
        // A second tab may have replaced our sign-in cookie during a long export.
        const session = await api('me');
        if (!valid()) return;
        if (session.user?.id !== owner.id) throw new Error('账号已切换，请重新登录后导出。');
        const link = el('a');
        const type = json ? 'application/json' : 'text/markdown;charset=utf-8';
        link.href = URL.createObjectURL(new Blob(parts,{type}));
        link.download = 'HoshiCodex-' + new Date().toISOString().slice(0,10) + '.' + format.value;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href),60_000);
        progress.textContent = '已生成 ' + selected.length + ' 个对话的文件。';
      } finally {
        scope.disabled = format.disabled = false;
        if (progress.textContent.startsWith('正在')) progress.textContent = '';
      }
    }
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
  return {open, reset, load, sync, setAccount, observeTasks, modelMenu, effortMenu, permissionMenu, formatModel,
    get textOnly() { return server.runtime?.mode === 'text-only'; },
    get workspace() { return server.workspace; },
    get readOnly() { return server.readOnly; },
    get effort() { return server.effort; },
    get fastMode() { return !!server.fastMode; },
    get autoCompact() { return server.autoCompact || 'adaptive'; },
    get contextPolicy() { return active?.contextPolicy || {mode:'compact',contextWindow:null}; },
    get saving() { return saving; },
    get local() { return local; }, get active() { return active; }};
}
