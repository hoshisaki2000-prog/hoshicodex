import { dotPreview } from './dot-preview.mjs';
import { formatUpstreamReply } from './upstream-errors.mjs';

export function createDot({ $, el, button, icon, action, api, report, toast, mobile, markdown, openSheet,
  option, copyText, streamURL, getChats, getPreferences, handoff }) {
  const app = $('#app');
  const page = $('#dot-page');
  const input = $('#dot-input');
  const send = $('#dot-send');
  const timeline = $('#dot-scroll');
  const list = $('#dot-messages');
  const intro = $('#dot-intro');
  const alert = $('#dot-alert');
  const sheet = $('#sheet');
  const dialog = $('#dialog');
  const older = $('#dot-older');
  const retryLoad = el('button','dot-reload','重新加载');
  retryLoad.onclick = () => refreshPage();
  retryLoad.hidden = true;
  intro.append(retryLoad);
  const identity = $('#dot-identity');
  const name = el('span','','Dot');
  identity.setAttribute('aria-label','活动与提醒');
  identity.replaceChildren(el('i','orb'),name,icon('chevron'));
  const reminder = button('bell','提醒',() => schedules());
  reminder.className = 'dot-reminders';
  reminder.append('提醒');
  $('#dot-context').replaceChildren(icon('checkList'),'任务');
  $('#dot-memory').before(reminder);
  const quick = button('plus','更多 Dot 操作',() => quickActions());
  input.before(quick);
  let connection;
  let settings;
  let reminders = [];
  let openSettings = false;
  let lastStream = 0;
  let lastSignal = 0;
  let refreshing = false;
  let rows = [];
  let state = {};
  let from = '#/';
  let version = 0;
  let session = 0;
  let sending = false;
  let request;
  let alertTimer;
  let dismissed = 0;
  let follow = true;
  let lastRead = 0;
  let reading = false;

  function open() {
    dialog.close();
    app.classList.remove('open');
    if (!page.hidden) return toEnd();
    from = location.hash || '#/';
    location.hash = '#/dot';
  }
  function back() {
    location.hash = from;
  }
  function fit() {
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
    if (follow) timeline.scrollTop = timeline.scrollHeight;
  }
  function toEnd() {
    follow = true;
    timeline.scrollTop = timeline.scrollHeight;
    $('#dot-jump').hidden = true;
    markSeen();
  }
  function setVisible(visible) {
    page.hidden = $('#dot-compose').hidden = !visible;
    app.classList.toggle('with-dot',visible);
    for (const b of document.querySelectorAll('#side [data-action=dot],#phone-bar [data-action=dot]')) {
      if (visible) b.setAttribute('aria-current','page');
      else b.removeAttribute('aria-current');
    }
    if (!visible) {
      input.blur();
      return;
    }
    alert.hidden = true;
    follow = true;
    fit();
    refreshPage();
  }
  async function refreshPage() {
    const owner = session;
    retryLoad.hidden = true;
    if (!rows.length) intro.querySelector('p').textContent = '正在读取对话…';
    try { await load(); }
    catch (error) {
      if (owner !== session || page.hidden || error.status === 401) return;
      if (rows.length) return report(error);
      intro.hidden = retryLoad.hidden = false;
      intro.querySelector('p').textContent = '暂时无法读取对话，请检查连接后重试。';
    }
  }

  document.addEventListener('dot:settings', action(() => {
    if (!page.hidden) return preferences();
    openSettings = true;
    open();
  }));
  function applyProfile(profile = {}) {
    app.dataset.dotColor = profile.color || 'blue';
    const title = profile.name || 'Dot';
    name.textContent = title;
    intro.querySelector('h1').textContent = '你好，我是 ' + title;
    input.placeholder = '和 ' + title + ' 聊聊…';
    for (const label of document.querySelectorAll('#dot-inbox b,#dot-alert b')) label.textContent = title;
  }

  function controls() {
    const busy = Boolean(state.busy);
    page.classList.toggle('dot-thinking',busy);
    $('#dot-topic').disabled = sending || busy;
    send.disabled = sending || (!busy && !input.value.trim());
    send.classList.toggle('stop',busy);
    send.setAttribute('aria-label',busy ? '停止回复' : '发送给 Dot');
    send.replaceChildren(sending ? el('i','spinner') : icon(busy ? 'stop' : 'up'));
  }
  function update(next) {
    const changed = next.last && next.last.seq > (state.last?.seq || 0);
    if (state.busy !== next.busy) lastStream = Date.now();
    state = next;
    applyProfile(next.profile);
    for (const badge of document.querySelectorAll('.dot-count')) {
      badge.hidden = !next.unread;
      badge.textContent = Math.min(next.unread,99) + (next.unread > 99 ? '+' : '');
    }
    $('#dot-inbox').hidden = !next.last;
    const preview = next.last?.kind === 'welcome' ? '今天想从哪件事开始聊？' : dotPreview(next.last?.text);
    $('#dot-preview').textContent = preview;
    $('#dot-alert-text').textContent = preview;
    if (!next.last || !page.hidden || (mobile.matches && app.classList.contains('home'))) alert.hidden = true;
    else if (changed && !document.hidden && next.last.seq > dismissed && !dialog.open && !$('#settings').open &&
      !app.classList.contains('writing') &&
      !document.activeElement?.matches('input,textarea')) {
      alert.hidden = false;
      clearTimeout(alertTimer);
      alertTimer = setTimeout(dismiss,6800);
    }
    controls();
  }
  function dismiss() {
    alert.hidden = true;
    dismissed = state.last?.seq || dismissed;
  }
  async function markSeen() {
    if (reading || page.hidden || document.hidden || !follow || !state.unread || dialog.open || $('#settings').open) return;
    const seq = rows.at(-1)?.seq;
    if (!seq || seq <= lastRead || (state.busy && state.busy <= seq)) return;
    const owner = session;
    reading = true;
    try {
      const current = connection;
      const result = await api('dot/seen',{seq});
      if (current !== connection) return;
      lastRead = seq;
      if (result.latest === state.latest && result.busy === state.busy) update(result);
    } catch { /* Retry on reconnect or the next visit. */ }
    finally {
      if (owner === session) {
        reading = false;
        if (rows.at(-1)?.seq > seq) markSeen();
      }
    }
  }
  function connect() {
    connection?.close();
    const source = new EventSource(streamURL('dot/events'));
    connection = source;
    lastSignal = Date.now();
    source.addEventListener('heartbeat',() => {
      if (source === connection) lastSignal = Date.now();
    });
    source.onmessage = event => {
      if (source !== connection) return;
      const data = JSON.parse(event.data);
      lastSignal = lastStream = Date.now();
      if (data.state) {
        const reload = data.state.latest !== state.latest || data.state.busy !== state.busy ||
          data.state.revision !== state.revision;
        update(data.state);
        if (!page.hidden && reload && !sending) load().catch(report);
      } else if (!page.hidden && data.seq === state.busy) {
        const row = list.querySelector('[data-seq="' + data.seq + '"]');
        if (row && data.text) {
          const current = rows.find(item => item.seq === data.seq);
          if (current) current.text = data.text;
          const body = row.querySelector('.dot-body');
          const answer = body.querySelector(':scope > .text');
          if (answer) markdown(data.text, answer);
          else body.replaceChildren(markdown(data.text));
          if (follow) timeline.scrollTop = timeline.scrollHeight;
        }
      }
    };
    source.onerror = () => {
      if (source === connection && source.readyState === EventSource.CLOSED) {
        // Check for a revoked session immediately. The timer below retries
        // the stream at most once per interval, even if a proxy rejects SSE.
        api('me').catch(() => {});
      }
    };
  }
  // Background tabs can lose an SSE stream without receiving an error. Read
  // the server snapshot while a reply is outstanding, never resend a prompt.
  setInterval(async () => {
    if (!connection || document.hidden || refreshing || sending || !navigator.onLine) return;
    if (connection.readyState === EventSource.CLOSED || Date.now()-lastSignal > 40000) connect();
    if (page.hidden) return;
    const pending = state.busy || rows.some(row => row.status === 'running');
    if (connection.readyState === EventSource.OPEN && (!pending || Date.now()-lastStream < 10000)) return;
    refreshing = true;
    try { await load(); }
    catch { /* The next heartbeat or visibility change will resync. */ }
    finally { refreshing = false; }
  },10000);
  function reset() {
    session++;
    version++;
    connection?.close();
    connection = null;
    clearTimeout(alertTimer);
    dismissed = lastRead = 0;
    sending = reading = refreshing = openSettings = false;
    settings = request = null;
    reminders = [];
    rows = [];
    from = '#/';
    input.value = '';
    intro.hidden = false;
    retryLoad.hidden = older.hidden = $('#dot-jump').hidden = true;
    intro.querySelector('p').textContent = '';
    list.replaceChildren();
    sheet.replaceChildren();
    $('#sheet-title').textContent = '';
    setVisible(false);
    update({});
  }
  function discuss(title, text = '') {
    title = dotPreview(title) || '这个任务';
    text = dotPreview(text);
    const source = text ? '\n' + text.slice(0,3200) + (text.length > 3200 ? '…' : '') : '';
    const context = '一起聊聊「' + title + '」' + source;
    const draft = input.value ? input.value + '\n' + context : context;
    if (draft.length > input.maxLength) return toast('请先缩短 Dot 输入框中的草稿。');
    input.value = draft;
    open();
    fit();
    controls();
    input.focus({ preventScroll: true });
  }
  function quickActions() {
    openSheet('与 ' + name.textContent + ' 协作');
    option('write','交给 Codex',() => delegate(input.value));
    option('history','查看和补充任务',activity);
    option('bell','新建提醒',() => reminderForm({ text:input.value }));
    option('memory','编辑记忆',() => preferences(true));
    option('sliders','个性与主动消息',() => preferences());
  }
  function messageActions(row) {
    const owner = session;
    openSheet('这条消息');
    option('copy','复制',async () => {
      await navigator.clipboard.writeText(row.text);
      if (owner !== session) return;
      dialog.close();
      toast('已复制');
    });
    option('memory','加入记忆',() => preferences(true,row.text));
    option('bell','用这条消息创建提醒',() => reminderForm({ text:row.text }));
    option('write','交给 Codex',() => delegate(row.text));
    option('pencil','转为任务草稿',() => { dialog.close(); handoff(row.text); });
  }
  function message(row) {
    const mine = row.role === 'user';
    const entry = el('section','dot-entry ' + (mine ? 'mine' : 'theirs'));
    entry.dataset.seq = row.seq;
    const body = el('div','dot-body');
    if (row.chatId) {
      const card = el('button','dot-card');
      card.dataset.kind = row.kind;
      const labels = { task:'查看结果', failure:'查看问题', attention:'等待确认', question:'打开任务回答',
        delegated:'查看进度', queued:'查看队列进度' };
      const label = el('span','',dotPreview(row.text) || '任务');
      label.append(el('small','',labels[row.kind] || '查看任务'));
      card.append(icon(['attention','failure','question'].includes(row.kind) ? 'error' : 'checkList'),label,icon('right'));
      card.onclick = row.kind === 'question' ? () => { location.hash = '#/' + row.chatId; }
        : action(() => progress(row.chatId));
      body.append(card);
    } else if (row.kind === 'reminder') {
      const note = el('button','dot-card');
      const label = el('span','',dotPreview(row.text) || '查看提醒');
      label.prepend(el('small','','提醒'));
      note.append(icon('bell'),label,icon('right'));
      note.onclick = () => messageActions(row);
      body.append(note);
    } else if (mine) {
      const bubble = el('button','dot-user-message',row.text);
      bubble.onclick = () => { if (window.getSelection()?.isCollapsed !== false) messageActions(row); };
      bubble.setAttribute('aria-haspopup','dialog');
      body.append(bubble);
    }
    else if (row.text) body.append(markdown(row.text));
    else if (row.status === 'running') {
      const typing = el('span','dot-typing');
      typing.setAttribute('aria-label','Dot 正在输入');
      typing.append(el('i'),el('i'),el('i'));
      body.append(typing);
    } else if (!row.upstreamError) body.append(el('span','',row.status === 'stopped' ? '回复已停止。' : '未收到回复。'));
    if (row.upstreamError) {
      const error = el('aside','upstream-error');
      error.append(el('strong','','上游报错'),el('pre','',formatUpstreamReply(row.upstreamError)));
      body.append(error);
    }
    if (!mine) entry.append(el('i','orb'));
    entry.append(body);
    if (row.status === 'running' || mine) return entry;
    const footer = el('div','dot-tools');
    if (row.chatId && row.kind !== 'question') {
      const link = el('a','','查看任务');
      link.href = '#/' + row.chatId;
      link.append(icon('right'));
      footer.append(link);
    }
    if (row.status === 'error' || row.status === 'stopped') {
      const retry = button('retry','重试',() => {
        if (row.kind !== 'reply') return submit(true);
        const prior = rows.find(m => m.seq === row.seq-1);
        if (prior && !input.value) {
          input.value = prior.text;
          fit();
          controls();
          input.focus({ preventScroll: true });
        } else toast('请在输入框重新编辑后发送。');
      });
      retry.append(row.status === 'stopped' && row.text ? '已停止 · 重试' : '重试');
      footer.append(retry);
    } else if (row.kind !== 'welcome' && !row.chatId) {
      const copy = button('copy','复制',() => copyText(copy,row.text));
      const move = button('write','交给 Codex',() => delegate(row.text));
      move.append('交给 Codex');
      footer.append(copy,move,button('more','更多操作',() => messageActions(row)));
    }
    const time = el('time','',new Date(row.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}));
    footer.append(time);
    entry.append(footer);
    return entry;
  }
  function render() {
    retryLoad.hidden = true;
    const welcome = rows[0]?.kind === 'welcome' && rows.length === 1;
    intro.hidden = !welcome && rows.length > 0;
    intro.querySelector('p').textContent = welcome ? rows[0].text.replace(/^你好，我是 Dot。/,'') :
      '有什么想聊的？也可以让我先找个话题。';
    const fragment = document.createDocumentFragment();
    let date;
    if (!welcome) for (const row of rows) {
      const day = new Date(row.createdAt).toLocaleDateString('zh-CN',{month:'long',day:'numeric'});
      if (date !== day) {
        fragment.append(el('div','dot-day',day));
        date = day;
      }
      fragment.append(message(row));
    }
    list.replaceChildren(fragment);
    if (follow) toEnd();
    else $('#dot-jump').hidden = false;
  }
  async function load(before) {
    const current = ++version;
    const data = await api('dot' + (before ? '?before=' + before : ''));
    if (version !== current || page.hidden) return;
    const height = timeline.scrollHeight;
    settings = data.settings;
    reminders = data.reminders || [];
    update(data);
    if (before) rows = [...data.messages,...rows];
    else {
      const first = data.messages[0]?.seq;
      const previous = data.more && first ? rows.filter(m => m.seq < first &&
        (m.kind !== 'question' || data.questions?.includes(m.seq))) : [];
      rows = [...previous,...data.messages];
    }
    if (before || data.messages.length === rows.length) older.hidden = !data.more;
    render();
    if (before) timeline.scrollTop += timeline.scrollHeight-height;
    if (openSettings) {
      openSettings = false;
      await preferences();
    }
  }
  async function submit(topic = false) {
    if (sending) return;
    if (state.busy) {
      if (topic) return toast('Dot 正在回复，请稍后再试。');
      return api('dot/stop',{seq:state.busy});
    }
    const prompt = topic ? '' : input.value.trim();
    if (!topic && !prompt) return;
    if (!request || request.prompt !== prompt || request.topic !== topic) {
      request = { prompt, topic, requestId:crypto.randomUUID() };
    }
    sending = true;
    controls();
    const activeSession = session;
    try {
      await api('dot/send',request);
      if (activeSession !== session) return;
      request = null;
      if (!topic && input.value.trim() === prompt) input.value = '';
      if (mobile.matches && getPreferences().dismissKeyboard) input.blur();
      follow = true;
      fit();
    } finally {
      if (activeSession === session) {
        sending = false;
        controls();
        if (!page.hidden) load().catch(report);
      }
    }
  }
  const timeZone = 'Asia/Shanghai';
  function timestamp(value) {
    return new Date(value).toLocaleString('zh-CN',{ month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',timeZone });
  }
  function field(form,title,control) {
    const label = el('label',control.tagName === 'TEXTAREA' ? 'dot-note' : 'dot-field',title);
    label.append(control);
    form.append(label);
    return control;
  }
  function textarea(form,title,value,placeholder,max,lines=3) {
    const control = el('textarea');
    control.placeholder = placeholder;
    control.maxLength = max;
    control.rows = lines;
    control.value = value || '';
    return field(form,title,control);
  }
  function choice(form,title,value,labels) {
    const select = el('select');
    for (const [key,label] of Object.entries(labels)) select.add(new Option(label,key));
    select.value = String(value);
    return field(form,title,select);
  }
  function toggle(form,title,value) {
    const control = el('input');
    control.type = 'checkbox';
    control.checked = value;
    control.setAttribute('role','switch');
    return field(form,title,control);
  }
  function saveForm(form,label,operation) {
    const save = el('button','primary',label);
    form.append(save);
    const owner = session;
    form.onsubmit = event => {
      event.preventDefault();
      if (save.disabled || owner !== session) return;
      save.disabled = true;
      operation(() => owner === session && dialog.open && form.isConnected)
        .catch(error => { if (owner === session && form.isConnected) report(error); })
        .finally(() => { save.disabled = false; });
    };
    sheet.append(form);
  }
  function tabBar(active) {
    const tabs = el('div','dot-tabs');
    for (const [label,fn] of [['活动',activity],['提醒',schedules]]) {
      const tab = el('button','',label);
      tab.setAttribute('aria-pressed',String(label === active));
      tab.onclick = action(fn);
      tabs.append(tab);
    }
    sheet.append(tabs);
  }
  function taskStatus(task) {
    if (task.running) return dotPreview(task.activity) || '正在处理';
    if (task.status === 'error') return '执行遇到问题';
    if (task.status === 'stopped') return '已停止';
    return '查看结果';
  }
  async function readPanel(region,path,retry) {
    try {
      const result = await api(path);
      if (region.isConnected && dialog.open) return result;
    } catch (error) {
      if (!region.isConnected || !dialog.open || error.status === 401) return;
      region.replaceChildren(el('span','note',error.message));
      if (error.status !== 404) {
        const reload = button('retry','重试',retry);
        reload.className = 'dot-reload';
        reload.append('重试');
        region.append(reload);
      }
    }
  }
  async function activity() {
    openSheet(name.textContent);
    tabBar('活动');
    option('plus','新建 Codex 任务',() => delegate(input.value));
    const tasks = el('div','dot-activity');
    tasks.append(el('p','note','正在读取任务…'));
    sheet.append(tasks);
    const result = await readPanel(tasks,'chats?preview=1',activity);
    if (!result) return;
    tasks.replaceChildren();
    const active = result.chats.filter(chat => !chat.archived).sort((a,b) => Number(b.running)-Number(a.running));
    if (!active.length) tasks.append(el('p','note','发起任务后，可以在这里查看进度、补充要求或讨论结果。'));
    for (const task of active) {
      const row = el('button','dot-card');
      const label = el('span','',dotPreview(task.title) || '任务');
      label.append(el('small','',taskStatus(task) + ' · ' + timestamp(task.updatedAt)));
      const mark = task.running ? 'pulse' : task.status === 'error' ? 'error' : 'message';
      row.append(icon(mark),label,icon('right'));
      row.onclick = action(() => progress(task.id,task));
      tasks.append(row);
    }
  }
  async function progress(id,task = getChats().find(chat => chat.id === id)) {
    openSheet(dotPreview(task?.title) || '任务进度');
    const region = el('div','dot-progress','正在读取进度…');
    sheet.append(region);
    const openTask = () => { dialog.close(); location.hash = '#/' + id; };
    option('diagonal','打开原任务',openTask);
    option('pencil','补充要求',() => delegate('',{id,title:task?.title || '当前任务'}));
    let message;
    option('discuss','带上结果讨论',() => discuss(task?.title || '这个任务',message?.text || task?.preview));
    option('history','返回全部活动',activity);
    async function read() {
      if (!region.isConnected || !dialog.open) return;
      const result = await readPanel(region,'chats/' + id + '/progress',() => progress(id,task));
      if (!result) return;
      message = result.message;
      if (!message) {
        region.textContent = '暂时还没有进度。';
        return;
      }
      const running = message.status === 'running';
      const details = message.details || {};
      const label = details.persistence?.state === 'blocked' ? '需要你确认' :
        taskStatus({running,status:message.status,activity:message.activity});
      const heading = el('strong','',label);
      heading.prepend(icon(running ? 'pulse' : 'checkList'));
      region.replaceChildren(heading);
      const preview = dotPreview(message.text);
      if (preview) {
        const text = preview.length > 420 ? preview.slice(0,420) + '…' : preview;
        region.append(el('p','dot-summary',text));
      }
      const events = (details.activity || []).slice(-8);
      for (const event of events) {
        const row = el('div','dot-event');
        row.append(el('time','',timestamp(event.at || message.createdAt)),el('span','',dotPreview(event.text) || '更新进度'));
        region.append(row);
      }
      if (!events.length) region.append(el('small','',timestamp(details.endedAt || message.createdAt)));
      if (running) setTimeout(() => read().catch(report),3500);
    }
    await read();
  }
  async function delegate(text = '',task) {
    const owner = session;
    openSheet(task ? '补充任务' : '交给 Codex');
    const form = el('form','dot-prefs');
    const prompt = textarea(form,dotPreview(task?.title) || '任务内容',text,'要得到什么结果？有哪些条件？',8000,5);
    prompt.required = true;
    const status = el('p','note','正在确认执行权限…');
    form.append(status);
    sheet.append(form);
    const prefs = await readPanel(status,'preferences',() => delegate(prompt.value,task));
    if (!prefs) return;
    status.remove();
    const textOnly = prefs.runtime?.mode === 'text-only';
    const access = textOnly ? '仅文字对话' : prefs.readOnly ? '只读' :
      prefs.execution?.label || (prefs.runtime?.mode === 'admin-root' ? '管理员 root' : '可编辑工作区文件');
    const mode = choice(form,'任务模式','default',{ default:'默认',plan:'只读方案',persistent:'持久执行' });
    const describe = () => {
      const label = mode.value === 'plan' && !textOnly ? '只读' : access;
      status.textContent = '执行权限 · ' + label + '。' + (task ? '在原对话中接续，忙时排队。' : '将上面的文字发到新任务，运行时可以继续和我聊天。') +
        (mode.value === 'persistent' ? '持久执行会连续调用模型。' : '');
    };
    mode.onchange = describe;
    describe();
    form.append(status);
    const requestId = crypto.randomUUID();
    saveForm(form,task ? '确认发送' : '确认创建任务',async current => {
      if (!prompt.value.trim() || prompt.value.length > 8000) throw new Error('任务内容需在 1 至 8000 字之间');
      const result = await api('dot/delegate',{requestId,prompt:prompt.value.trim(),chatId:task?.id,
        readOnly:prefs.readOnly,mode:mode.value});
      if (!current()) return;
      dialog.close();
      follow = true;
      await load();
      if (owner === session) toast(result.queued ? '已加入原任务队列' : '已交给 Codex');
    });
  }
  const repeats = { once:'仅一次',daily:'每天',weekdays:'周一至周五',weekly:'每周' };
  async function schedules() {
    const owner = session;
    if (!settings) await load();
    if (owner !== session || !settings || page.hidden) return;
    openSheet(name.textContent);
    tabBar('提醒');
    option('plus','新建提醒',() => reminderForm());
    if (!reminders.length) sheet.append(el('p','note','还没有待发送的提醒。可以约个时间回来聊，也可以按天或按周提醒。'));
    for (const item of reminders) {
      const row = option('bell',dotPreview(item.text),() => reminderForm(item),icon('right'));
      row.querySelector('span').append(el('small','',timestamp(item.nextAt) + ' · ' + repeats[item.repeat]));
    }
    sheet.append(el('p','note','均为北京时间。提醒会发到这个对话。' +
      (settings?.pausedUntil > Date.now() ? '主动消息已暂停，到期的提醒会在恢复后送达。' : '')));
  }
  function reminderForm(item = {}) {
    openSheet(item.id ? '编辑提醒' : '新建提醒');
    const form = el('form','dot-prefs');
    const text = textarea(form,'提醒内容',item.text,'比如，看看本周的发布进展',500);
    text.required = true;
    const at = el('input');
    at.type = 'datetime-local';
    at.required = true;
    at.value = new Date((item.nextAt || Date.now()+1800000)+28800000).toISOString().slice(0,16);
    field(form,'北京时间',at);
    const repeat = choice(form,'重复',item.repeat || 'once',repeats);
    form.append(el('p','note','到点后我会在这里发一条提醒。'));
    const id = item.id || crypto.randomUUID();
    saveForm(form,'保存提醒',async current => {
      if (!text.value.trim() || text.value.length > 500) throw new Error('提醒内容需在 1 至 500 字之间');
      const nextAt = Date.parse(at.value + '+08:00');
      const result = await api('dot/reminders',{ id, text:text.value, nextAt, repeat:repeat.value },'PUT');
      if (!current()) return;
      reminders = result.reminders;
      await schedules();
    });
    if (item.id) option('trash','取消提醒',async () => {
      const result = await api('dot/reminders',{ id },'DELETE');
      if (!form.isConnected || !dialog.open) return;
      reminders = result.reminders;
      await schedules();
    },null,true);
  }
  async function preferences(memoryOnly = false, extra = '') {
    const owner = session;
    if (!settings) await load();
    if (owner !== session || !settings || page.hidden) return;
    const form = el('form','dot-prefs');
    if (memoryOnly) {
      openSheet('记忆');
      const memory = textarea(form,'希望我记住的事',[settings.memory,extra].filter(Boolean).join('\n'),
        '比如，叫我小林，喜欢简短的回答，最近在学摄影。',2000,7);
      form.append(el('p','note','只用于你的 Dot 对话。保存后生效，清空内容并保存即可忘记。'));
      saveForm(form,'保存记忆',async current => {
        if (memory.value.length > 2000) throw new Error('请把记忆缩短到 2000 字以内');
        await saveSettings({memory:memory.value},current);
      });
      return;
    }
    openSheet('自定义 Dot');
    const nickname = el('input');
    nickname.type = 'text';
    nickname.maxLength = 20;
    nickname.required = true;
    nickname.value = settings.name || 'Dot';
    field(form,'名字',nickname);
    const colors = el('div','dot-colors');
    let color = settings.color || 'blue';
    for (const [key,label] of Object.entries({blue:'海蓝',jade:'松绿',coral:'珊瑚',graphite:'石墨'})) {
      const swatch = el('button');
      swatch.type = 'button';
      swatch.dataset.dotColor = key;
      swatch.setAttribute('aria-label',label);
      swatch.setAttribute('aria-pressed',String(key===color));
      swatch.append(el('i','orb'));
      swatch.onclick = () => {
        color = key;
        for (const b of colors.children) b.setAttribute('aria-pressed',String(b===swatch));
      };
      colors.append(swatch);
    }
    const palette = el('div','dot-field','外观');
    palette.append(colors);
    form.append(palette);
    const tone = choice(form,'交流风格',settings.tone || 'natural',{ natural:'自然',brief:'简明',coach:'教练',curious:'好奇' });
    const instructions = textarea(form,'交流偏好',settings.instructions,'比如，先给结论，遇到分歧时直接指出。',1000,2);
    const context = toggle(form,'结合近期任务聊天',settings.taskContext);
    form.append(el('p','note','开启后，聊天和主动问候会向当前模型发送最近 3 个未归档任务的标题、状态和各 320 字以内的回复摘录。'));
    const daily = toggle(form,'主动问候',settings.daily);
    const time = el('input');
    time.type = 'time';
    time.value = settings.time;
    time.required = true;
    field(form,'问候时间',time);
    const weekdays = toggle(form,'仅在周一至周五问候',settings.weekdays);
    daily.onchange = () => { time.disabled = weekdays.disabled = !daily.checked; };
    daily.onchange();
    const idle = choice(form,'聊完后跟进一次',settings.idleMinutes,{0:'关闭',15:'15 分钟后',30:'30 分钟后',60:'1 小时后',120:'2 小时后',240:'4 小时后'});
    const followTasks = toggle(form,'任务结果通知',settings.follow);
    const issues = toggle(form,'仅在出错或需要确认时通知',settings.issuesOnly);
    followTasks.onchange = () => { issues.disabled = !followTasks.checked; };
    followTasks.onchange();
    const pause = toggle(form,'今天暂停主动消息',settings.pausedUntil > Date.now());
    form.append(el('p','note','均为北京时间。主动问候和跟进使用当前模型，跟进只在 8 点至 22 点发送。'));
    saveForm(form,'保存',current => saveSettings({
      name:nickname.value, color, tone:tone.value, instructions:instructions.value, taskContext:context.checked,
      daily:daily.checked, weekdays:weekdays.checked, time:time.value || settings.time,
      follow:followTasks.checked, issuesOnly:issues.checked, idleMinutes:Number(idle.value), pause:pause.checked,
    },current));
    option('memory','编辑记忆',() => preferences(true),icon('right'));
    option('bell','管理提醒',schedules,icon('right'));
    option('trash','清空 Dot 对话',() => {
      openSheet('清空 Dot 对话？');
      sheet.append(el('p','note','清空全部消息，保留记忆、提醒和 Codex 任务。'));
      option('trash','确认清空',async () => {
        await api('dot',{},'DELETE');
        if (owner !== session) return;
        request = null;
        dialog.close();
        await load();
      },null,true);
    },null,true);
  }
  async function saveSettings(body,current) {
    const result = await api('dot/settings',body,'PATCH');
    if (!current()) return;
    settings = result.settings;
    applyProfile(settings);
    dialog.close();
    toast('Dot 设置已保存');
  }
  input.oninput = () => { fit(); controls(); };
  input.onfocus = () => $('#dock').classList.remove('browsing');
  input.onblur = () => setTimeout(() => {
    if (!page.hidden && document.activeElement !== input) $('#dock').classList.add('browsing');
  },190);
  input.onkeydown = event => {
    const key = getPreferences().sendKey;
    const enter = key === 'enter' || (key === 'auto' && !mobile.matches);
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 &&
        (enter || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!send.disabled && !state.busy) input.form.requestSubmit();
    }
  };
  $('#dot-form').onsubmit = event => { event.preventDefault(); submit().catch(report); };
  $('#dot-topic').onclick = action(() => submit(true));
  $('#dot-context').onclick = action(activity);
  $('#dot-memory').onclick = action(() => preferences(true));
  $('#dot-settings').onclick = action(() => preferences());
  identity.onclick = action(activity);
  $('#dot-back').onclick = back;
  $('#dot-dismiss').onclick = dismiss;
  $('#dot-jump').onclick = toEnd;
  older.onclick = action(() => load(rows[0]?.seq));
  timeline.onscroll = () => {
    if (page.hidden) return;
    follow = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 70;
    $('#dot-jump').hidden = follow;
    if (follow) markSeen();
  };
  new ResizeObserver(() => { if (follow && !page.hidden) toEnd(); }).observe(timeline);
  for (const modal of [dialog,$('#settings')]) modal.addEventListener('close',markSeen);
  document.addEventListener('visibilitychange',() => {
    if (!connection || document.hidden) return;
    connect();
    if (!page.hidden) load().catch(report);
  });
  return { connect, reset, setVisible, open, back, fit, discuss };
}
