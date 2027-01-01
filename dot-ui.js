export function createDot({ $, el, button, icon, action, api, report, toast, mobile, markdown, openSheet,
  option, copyText, getChats, getPreferences, handoff }) {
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
  let connection;
  let settings;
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
    load().catch(report);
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
    const changed = next.last && state.last?.seq !== next.last.seq;
    state = next;
    for (const badge of document.querySelectorAll('.dot-count')) {
      badge.hidden = !next.unread;
      badge.textContent = Math.min(next.unread,99) + (next.unread > 99 ? '+' : '');
    }
    $('#dot-inbox').hidden = !next.last;
    const preview = next.last?.kind === 'welcome' ? '今天想从哪件事开始聊？' : next.last?.text || '';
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
    reading = true;
    try {
      const current = connection;
      const result = await api('dot/seen',{seq});
      if (current !== connection) return;
      lastRead = seq;
      if (result.latest === state.latest && result.busy === state.busy) update(result);
    } catch { /* Retry on reconnect or the next visit. */ }
    finally { reading = false; }
  }
  function connect() {
    connection?.close();
    const source = new EventSource('/api/dot/events');
    connection = source;
    source.onmessage = event => {
      if (source !== connection) return;
      const data = JSON.parse(event.data);
      if (data.state) {
        const reload = data.state.latest !== state.latest || data.state.busy !== state.busy ||
          data.state.revision !== state.revision;
        update(data.state);
        if (!page.hidden && reload && !sending) load().catch(report);
      } else if (!page.hidden && data.seq === state.busy) {
        const row = list.querySelector('[data-seq="' + data.seq + '"]');
        if (row && data.text) {
          row.querySelector('.dot-body').replaceChildren(markdown(data.text));
          if (follow) timeline.scrollTop = timeline.scrollHeight;
        }
      }
    };
    source.onerror = () => {
      if (source === connection && source.readyState === EventSource.CLOSED) {
        api('dot').then(() => { if (source === connection) connect(); }).catch(() => {});
      }
    };
  }
  function reset() {
    session++;
    version++;
    connection?.close();
    connection = null;
    clearTimeout(alertTimer);
    dismissed = lastRead = 0;
    sending = reading = false;
    settings = request = null;
    rows = [];
    from = '#/';
    input.value = '';
    intro.querySelector('p').textContent = '';
    list.replaceChildren();
    setVisible(false);
    update({});
  }
  function discuss(title, text = '') {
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
  function chooseTask() {
    openSheet('选择要聊的任务');
    const tasks = getChats().filter(item => !item.archived);
    if (!tasks.length) sheet.append(el('p','note','还没有可讨论的任务。'));
    for (const task of tasks) option('message',task.title,() => discuss(task.title,task.preview),icon('diagonal'));
  }
  function message(row) {
    const mine = row.role === 'user';
    const entry = el('section','dot-entry ' + (mine ? 'mine' : 'theirs'));
    entry.dataset.seq = row.seq;
    const body = el('div','dot-body');
    if (mine) body.textContent = row.text;
    else if (row.text) body.append(markdown(row.text));
    else if (row.status === 'running') {
      const typing = el('span','dot-typing');
      typing.setAttribute('aria-label','Dot 正在输入');
      typing.append(el('i'),el('i'),el('i'));
      body.append(typing);
    }
    if (!mine) entry.append(el('i','orb'));
    entry.append(body);
    if (row.status === 'running' || mine) return entry;
    const footer = el('div','dot-tools');
    if (row.chatId) {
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
      retry.append(row.status === 'stopped' ? '已停止 · 重试' : '重试');
      footer.append(retry);
    } else if (row.kind !== 'welcome' && !row.chatId) {
      const copy = button('copy','复制',() => copyText(copy,row.text));
      const move = button('write','转为 Codex 任务草稿',() => handoff(row.text));
      move.append('转成任务');
      footer.append(copy,move);
    }
    const time = el('time','',new Date(row.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}));
    footer.append(time);
    entry.append(footer);
    return entry;
  }
  function render() {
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
    update(data);
    if (before) rows = [...data.messages,...rows];
    else {
      const first = data.messages[0]?.seq;
      const previous = data.more && first ? rows.filter(m => m.seq < first) : [];
      rows = [...previous,...data.messages];
    }
    if (before || data.messages.length === rows.length) older.hidden = !data.more;
    render();
    if (before) timeline.scrollTop += timeline.scrollHeight-height;
  }
  async function submit(topic = false) {
    if (sending) return;
    if (state.busy) return api('dot/stop',{seq:state.busy});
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
  async function preferences(focus = false) {
    if (!settings) await load();
    if (!settings || page.hidden) return;
    openSheet('Dot 设置');
    const form = el('form','dot-prefs');
    const daily = toggle('每天主动聊天',settings.daily);
    const time = el('input');
    time.type = 'time';
    time.value = settings.time;
    time.required = true;
    time.disabled = !daily.checked;
    daily.onchange = () => { time.disabled = !daily.checked; };
    field('问候时间',time);
    const idle = el('select');
    for (const [value,name] of [[0,'关闭'],[30,'30 分钟后'],[120,'2 小时后'],[240,'4 小时后']]) {
      idle.add(new Option(name,value));
    }
    idle.value = String(settings.idleMinutes);
    field('聊完后主动追问一次',idle);
    const followTasks = toggle('任务完成或失败时跟进',settings.follow);
    const pause = toggle('今天暂停主动消息',settings.pausedUntil > Date.now());
    const memory = el('textarea');
    memory.placeholder = '例如，叫我小林，喜欢简短的回答，最近在学摄影。';
    memory.maxLength = 1000;
    memory.rows = 4;
    memory.value = settings.memory;
    const memoryLabel = el('label','dot-note','希望 Dot 记住的事');
    memoryLabel.append(memory);
    const save = el('button','primary','保存');
    form.append(el('p','note','均为北京时间。问候和追问使用当前模型，追问仅在 8 点至 22 点发送。'),memoryLabel,save);
    function field(name,control) {
      const label = el('label','dot-field',name);
      label.append(control);
      form.append(label);
    }
    function toggle(name,checked) {
      const control = el('input');
      control.type = 'checkbox';
      control.checked = checked;
      control.setAttribute('role','switch');
      field(name,control);
      return control;
    }
    form.onsubmit = event => {
      event.preventDefault();
      save.disabled = true;
      const activeSession = session;
      api('dot/settings',{
        daily:daily.checked, time:time.value || settings.time, follow:followTasks.checked,
        idleMinutes:Number(idle.value),
        memory:memory.value, pause:pause.checked,
      },'PATCH').then(result => {
        if (activeSession !== session) return;
        settings = result.settings;
        if (form.isConnected) dialog.close();
        toast('Dot 设置已保存');
      }).catch(report).finally(() => { save.disabled = false; });
    };
    sheet.append(form);
    option('trash','清空 Dot 对话',() => {
      openSheet('清空 Dot 对话？');
      sheet.append(el('p','note','会永久删除 Dot 的全部消息。记忆可在设置中单独修改。'));
      option('trash','确认清空',async () => {
        await api('dot',{},'DELETE');
        request = null;
        dialog.close();
        await load();
      },null,true);
    },null,true);
    if (focus) memory.focus();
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
  $('#dot-context').onclick = chooseTask;
  $('#dot-memory').onclick = action(() => preferences(true));
  $('#dot-settings').onclick = $('#dot-identity').onclick = action(() => preferences());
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
