import {
  Activity, Circle, CircleDashed, CirclePause, FileDiff, FileMinus, FilePen,
  FilePlus, FileSymlink, UsersRound, createElement,
} from 'lucide';
import { reconcileChildren } from './dom-reconcile.mjs';

const tabs = { activity: '活动', agents: '子智能体', changes: '文件变更' };
const statusNames = { running: '进行中', completed: '已完成', failed: '失败', interrupted: '已停止' };
const changeNames = { add: '新增', update: '修改', delete: '删除', rename: '重命名' };
const changeIcons = { add: FilePlus, update: FilePen, delete: FileMinus, rename: FileSymlink };
const empty = {
  activity: [Activity, '暂无任务活动'],
  agents: [UsersRound, '当前任务还没有调用子智能体'],
  changes: [FileDiff, '当前任务没有文件变更'],
};
const glyph = shape => createElement(shape, { 'aria-hidden': 'true' });
const timeOfDay = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const activityIcons = {
  command: 'terminal', search: 'search', read: 'textFile', list: 'folder', edit: 'pencil',
  web: 'search', agent: 'team', plan: 'plan', compact: 'queue', tool: 'plugin', image: 'photo',
};
const batchLabels = {
  command: n => '已运行 ' + n + ' 条命令',
  search: n => '已执行 ' + n + ' 次搜索',
  read: n => '已读取 ' + n + ' 个文件',
  list: n => '已查看 ' + n + ' 次目录',
  edit: n => '已编辑 ' + n + ' 个文件',
  web: n => '已查看 ' + n + ' 次网页',
  tool: n => '已调用 ' + n + ' 次工具',
  compact: n => n === 1 ? '上下文已压缩' : '已压缩 ' + n + ' 次上下文',
};

function duration(ms) {
  const seconds = Math.max(0,Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours && hours + ' 小时', minutes && minutes + ' 分钟', seconds % 60 + ' 秒'].filter(Boolean).join(' ');
}

// Keep progress paragraphs and distinct milestones in their original positions.
function batches(activity) {
  const groups = [];
  for (const event of activity) {
    const type = ['commentary','agent','plan','compact','status'].includes(event.kind) ? event.kind : 'tools';
    if (type === 'commentary' || groups.at(-1)?.type !== type) groups.push({ type, events: [] });
    groups.at(-1).events.push(event);
  }
  return groups;
}

// Keep the newest groups and any outstanding parallel work visible. Don't
// separate a commentary paragraph from the first action it introduces.
function historyLength(groups) {
  let end = groups.findIndex((group,index) =>
    index >= groups.length - 4 || group.events.some(event => event.status === 'running'));
  if (groups[end - 1]?.type === 'commentary') end--;
  return end >= 3 ? end : 0;
}

function summarize(events) {
  const counts = new Map();
  for (const event of events) {
    const type = event.kind === 'web' && event.text === '搜索网页' ? 'search' : event.kind;
    const kind = event.status === 'completed' ? type : event.status;
    const key = batchLabels[kind] || statusNames[kind] ? kind : event.text;
    counts.set(key,(counts.get(key) || 0) + (kind === 'edit' ? event.count || 1 : 1));
  }
  const labels = Array.from(counts,([key,n]) => {
    if (batchLabels[key]) return batchLabels[key](n);
    if (statusNames[key]) return n + ' 项' + statusNames[key];
    return n === 1 ? key : key + ' × ' + n;
  });
  if (labels.length > 2 && counts.has('failed')) {
    return '共 ' + events.length + ' 项 · ' + counts.get('failed') + ' 项失败';
  }
  return labels.join(' · ');
}

function participants(message, events) {
  const ids = new Set(events.flatMap(event => event.agentIds || []));
  return (message.details.agents || []).filter(agent => ids.has(agent.id));
}

function agentNames(agents) {
  if (agents.length > 2) return agents[0].name + ' 等 ' + agents.length + ' 个子智能体';
  return agents.map(agent => agent.name).join(' 和 ');
}

function batchLabel(events, live, agents) {
  const latest = live.at(-1) || events.at(-1);
  const names = agentNames(agents);
  if (live.length) {
    const subject = latest.subject || names;
    const text = '正在' + latest.text + (subject ? ' ' + subject : '');
    if (live.length > 1) return text + ' · ' + live.length + ' 项进行中';
    const completed = events.filter(e => e.status === 'completed').length;
    return completed ? text + ' · 已完成 ' + completed + ' 项' : text;
  }
  if (events.length === 1 && ['interrupted','failed'].includes(latest.status)) {
    return latest.text + ' · ' + statusNames[latest.status];
  }
  if (names && events.every(e => e.status === 'completed')) {
    if (latest.text === '启动子智能体') return '已启动 ' + names;
    if (agents.every(agent => agent.status === 'completed') &&
        ['等待子智能体','子智能体完成任务'].includes(latest.text)) return names + ' 已完成工作';
    return latest.text + ' · ' + names;
  }
  return summarize(events);
}

// Agents can work on more than one turn in the same conversation. Count the
// same entries that are shown in the list, using each agent's latest state.
function latestAgents(messages) {
  const latest = new Map();
  for (const message of messages) {
    for (const agent of message.details?.agents || []) {
      const previous = latest.get(agent.id);
      if (!previous || agent.updatedAt >= previous.updatedAt) latest.set(agent.id,agent);
    }
  }
  return latest;
}

function when(time) {
  if (!time) return '';
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + ' 分钟前';
  if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时前';
  const date = new Date(time);
  return (date.getMonth() + 1) + '/' + date.getDate() + ' ' + timeOfDay.format(date);
}

export function createDetails({ $, el, icon, button, openSheet, markdown }) {
  let sheet = $('#sheet');
  const dialog = $('#dialog');
  const review = $('#review');
  const wide = matchMedia('(min-width: 1150px)');
  const expanded = new Map();
  const deferred = new WeakMap();
  let activityMode = 'open';
  const received = new WeakMap();
  let ticker;
  let view;
  dialog.addEventListener('close', () => {
    if (!dialog.open && !view?.docked) view = null;
  });
  function closeReview(restoreFocus = false) {
    if (!view?.docked) return;
    const trigger = view.trigger;
    view = null;
    review.hidden = true;
    sheet.replaceChildren();
    $('#live').setAttribute('aria-expanded','false');
    if (restoreFocus) {
      const target = [trigger,$('#live')].find(node => node?.isConnected && !node.disabled &&
        !node.closest('[inert]') && node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden');
      target?.focus({preventScroll:true});
    }
  }
  if (review) {
    $('#close-review').onclick = () => closeReview(true);
    wide.addEventListener('change',() => {
      if (!wide.matches) closeReview(review.contains(document.activeElement));
    });
  }

  function action(className, click, ...children) {
    const b = el('button',className);
    b.type = 'button';
    b.onclick = click;
    b.append(...children);
    return b;
  }

  function stats(files) {
    const sum = key => files.reduce((total,file) => total + (file[key] ?? 0),0);
    const box = el('span','line-stats');
    box.append(el('span','plus-lines','+' + sum('added')),el('span','minus-lines','−' + sum('removed')));
    return box;
  }

  function toggleButton(className, key, content, initiallyOpen, ...header) {
    const toggle = action(className, () => {
      expanded.set(key,content.hidden);
      update();
      if (!content.hidden) content.classList.add('turn-reveal');
    },...header,icon('chevron'));
    function update() {
      const open = expanded.get(key) ?? initiallyOpen;
      toggle.setAttribute('aria-expanded',String(open));
      content.hidden = !open;
      if (open) fillContent(content);
    }
    update();
    return toggle;
  }

  function fillContent(content) {
    const fill = deferred.get(content);
    if (!fill) return;
    deferred.delete(content);
    fill();
  }

  function disclosure(key, content, initiallyOpen, ...header) {
    const card = el('div','turn-card');
    card.append(toggleButton('turn-summary',key,content,initiallyOpen,...header),content);
    return card;
  }

  // A single timer updates both the conversation and the open sheet. SSE may
  // replace their nodes, so never keep references to detached message rows.
  function tick() {
    const clocks = document.querySelectorAll(':is(#messages,#dialog[open],#review) .turn-clock[data-origin]');
    if (!clocks.length) {
      clearInterval(ticker);
      ticker = undefined;
      return;
    }
    const now = performance.now();
    for (const node of clocks) {
      const label = duration(now - Number(node.dataset.origin));
      if (node.textContent !== label) node.textContent = label;
    }
  }

  function clock(message, event) {
    const start = event?.at ?? message.createdAt;
    const end = event ? event.endedAt : message.details?.endedAt;
    if (end != null) {
      const ms = Math.max(0,end - start);
      return el('span','turn-clock',ms < 1000 ? '不到 1 秒' : duration(ms));
    }
    const now = performance.now();
    if (!received.has(message)) received.set(message,now);
    const origin = received.get(message) - (message.details?.elapsedMs ?? 0) + (start - message.createdAt);
    const node = el('span','turn-clock',duration(now - origin));
    node.dataset.origin = origin;
    ticker ??= setInterval(tick,500);
    return node;
  }

  function batchButton(message, events) {
    const live = events.filter(e => e.status === 'running');
    const latest = live.at(-1) || events.at(-1);
    const symbol = activityIcons[latest.kind];
    const agents = latest.kind === 'agent' ? participants(message,events) : [];
    const mark = agents.length ? avatarStack(agents) : symbol ? icon(symbol) : glyph(Activity);
    const label = batchLabel(events,live,agents);
    const key = events.at(-1).seq ?? events.at(-1).at;
    const summary = el('span','turn-label',label);
    const subject = events.length === 1 && !live.length && latest.subject;
    if (subject) summary.append(el('bdi','turn-subject',subject));
    const button = action('turn-batch',() => open([message],'activity',key),
      mark,summary,icon('right'));
    if (live.length) {
      button.classList.add('is-running');
      if (latest.at) button.lastElementChild.before(clock(message,latest));
    }
    if (events.some(event => event.status === 'failed')) button.classList.add('has-failure');
    button.title = subject ? label + ' · ' + subject : label;
    button.setAttribute('aria-haspopup','dialog');
    return button;
  }

  function appendGroups(body, message, groups) {
    for (const group of groups) {
      if (group.type === 'commentary') {
        const paragraph = markdown(group.events[0].text);
        paragraph.classList.add('turn-commentary');
        body.append(paragraph);
      } else {
        body.append(batchButton(message,group.events));
      }
    }
  }

  function showActivity(running) {
    return activityMode === 'open' || (activityMode === 'live' && running);
  }

  function setActivityMode(mode) {
    if (activityMode === mode) return;
    activityMode = mode;
    // Keep individual choices stable across streamed snapshots. A new
    // default applies immediately to the steps the reader hasn't toggled.
    for (const toggle of document.querySelectorAll('#messages .turn-elapsed')) {
      if (expanded.has(toggle.dataset.key)) continue;
      const open = showActivity(toggle.dataset.running === 'true');
      toggle.setAttribute('aria-expanded',String(open));
      toggle.nextElementSibling.hidden = !open;
      if (open) fillContent(toggle.nextElementSibling);
    }
  }

  function progress(row, message) {
    const activity = message.details?.activity;
    if (!activity?.length) return;
    const work = el('div','turn-work');
    const body = el('div','turn-flow');
    const running = message.status === 'running';
    const header = el('span');
    if (running || message.details.endedAt) header.append(running ? '已用时 ' : '用时 ',clock(message));
    else header.append(activity.length + ' 项活动');
    const key = 'work:' + message.id;
    if (running || message.details.endedAt) {
      header.append(el('span','turn-total',' · ' + activity.length + ' 项活动'));
    }
    deferred.set(body,() => {
      const groups = batches(activity);
      const end = historyLength(groups);
      if (end) {
        const earlier = groups.slice(0,end);
        const events = earlier.flatMap(group => group.events);
        const failures = events.filter(event => event.status === 'failed').length;
        const label = el('span','','前 ' + events.length + ' 项活动');
        if (failures) label.append(el('span','turn-failures',' · ' + failures + ' 项失败'));
        const history = el('div','turn-history');
        deferred.set(history,() => appendGroups(history,message,earlier));
        const more = toggleButton('turn-earlier','earlier:' + message.id,history,false,icon('history'),label);
        body.append(more,history);
      }
      appendGroups(body,message,groups.slice(end));
    });
    const toggle = toggleButton('turn-elapsed',key,body,showActivity(running),header);
    toggle.dataset.key = key;
    toggle.dataset.running = String(running);
    work.append(toggle,body);
    row.append(work);
  }

  function plan(message) {
    const steps = message.details.steps;
    const completed = steps.filter(x => x.status === 'completed').length;
    const list = el('ol','turn-plan');
    for (const step of steps) {
      const line = el('li');
      const done = step.status === 'completed';
      const current = step.status === 'inProgress' && message.status === 'running';
      const stopped = step.status === 'interrupted';
      if (done) line.className = 'step-done';
      if (current) line.className = 'step-current';
      const mark = done ? icon('done') : glyph(current ? CircleDashed : stopped ? CirclePause : Circle);
      line.append(mark,el('span','',step.text));
      if (current) {
        line.setAttribute('aria-current','step');
        line.append(el('small','turn-progress','进行中'));
      }
      if (stopped) line.append(el('small','turn-progress','已停止'));
      list.append(line);
    }
    const meter = el('progress','turn-meter');
    meter.max = steps.length;
    meter.value = completed;
    meter.setAttribute('aria-hidden','true');
    return disclosure('steps:' + message.id,list,completed < steps.length,'执行计划',meter,
      el('span','turn-progress',completed + ' / ' + steps.length));
  }

  function filesFor(message, preview) {
    const files = message.details.changes;
    const list = el('div','turn-files');
    for (const file of preview ? files.slice(0,3) : files) {
      const path = el('span','turn-path');
      const start = file.path.lastIndexOf('/') + 1;
      if (start) {
        // Clip the start of the directory, keeping the slash on the right.
        const directory = el('span','turn-directory');
        directory.append(el('bdi','',file.path.slice(0,start)));
        path.append(directory);
      }
      path.append(el('bdi','turn-filename',file.path.slice(start)));
      const select = () => {
        if (preview) open([message],'changes');
        showItem({ messageId: message.id, path: file.path });
      };
      const item = action('turn-file',select,glyph(changeIcons[file.kind] || FileDiff),path,stats([file]));
      item.dataset.change = file.kind;
      item.dataset.turnItem = JSON.stringify({ messageId: message.id, path: file.path });
      item.title = file.path;
      const kind = changeNames[file.kind] || '变更';
      item.setAttribute('aria-label',kind + ' ' + file.path + '，查看差异');
      list.append(item);
    }
    if (!preview) return list;
    if (files.length > 3) {
      list.append(action('turn-more',() => open([message],'changes'),
        '查看另外 ' + (files.length - 3) + ' 个文件',icon('right')));
    }
    return disclosure('files:' + message.id,list,true,'已更改 ' + files.length + ' 个文件',stats(files));
  }

  function avatar(agent) {
    let hash = 0;
    for (const c of agent.id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
    const flower = el('span','turn-avatar');
    flower.dataset.color = hash % 6;
    flower.setAttribute('aria-hidden','true');
    for (let n = 0; n < 4; n++) flower.append(el('i'));
    return flower;
  }

  function avatarStack(agents) {
    const stack = el('span','turn-stack');
    stack.append(...agents.slice(0,3).map(avatar));
    return stack;
  }

  function sync(message) {
    if ((dialog.open || view?.docked) && view?.root.isConnected && view.messages.has(message.id)) {
      view.messages.set(message.id,message);
      updateTabs();
      // A selected batch or file should not redraw when another one changes.
      // Compare only the updated turn; old turns can contain lengthy histories.
      const signature = view.tab === 'agents' ? agentSignature() : messageSignature(message);
      if (signature !== (view.tab === 'agents' ? view.signature : view.signatures.get(message.id))) render();
    }
  }

  function visibleTurns() {
    return [...view.messages.values()].filter(m => m.details?.[view.tab]?.length ||
      (view.tab === 'activity' && m.status === 'running'));
  }

  function timelineEvents(message) {
    const events = message.details.activity || [];
    if (view.batch === undefined) return events;
    return batches(events).find(group => group.events.some(event =>
      (event.seq ?? event.at) === view.batch))?.events;
  }

  function agentSignature() {
    const agents = latestAgents(visibleTurns());
    const selected = agents.get(view.item?.agentId);
    // Timestamps order and label list entries, but aren't shown in a detail.
    // Repeated waits can refresh them while the reader selects a result.
    return JSON.stringify(selected
      ? ['detail',selected.id,selected.name,selected.status,selected.task,selected.result]
      : ['list',[...agents.values()].map(agent =>
        [agent.id,agent.name,agent.status,agent.task,agent.updatedAt])]);
  }

  function messageSignature(m) {
    const { tab, item } = view;
    if (item) return m.id === item.messageId
      ? JSON.stringify(m.details.changes?.find(f => f.path === item.path)) : undefined;
    if (!m.details?.[tab]?.length && !(tab === 'activity' && m.status === 'running')) return undefined;
    if (tab !== 'activity') return JSON.stringify([m.id,m.createdAt,m.details[tab]]);
    const events = timelineEvents(m)?.map(event => [event,event.subject ||
      (event.agentIds && agentNames(participants(m,[event])))]);
    return JSON.stringify([m.id,m.createdAt,events,view.batch === undefined
      ? [m.status,m.activity,Boolean(m.text),m.details.endedAt] : null]);
  }

  function append(row, message) {
    sync(message);
    const details = message.details;
    if (!details) return;
    const { steps = [], changes = [], agents = [] } = details;
    if (steps.length) row.append(plan(message));
    if (changes.length) row.append(filesFor(message,true));
    if (agents.length) {
      const links = el('div','turn-links');
      links.append(action('turn-link',() => open([message],'agents'),avatarStack(agents),
        agents.length + ' 个子智能体',icon('right')));
      row.append(links);
    }
  }

  function timeline(message) {
    const events = timelineEvents(message);
    if (view.batch !== undefined) {
      if (!events) return el('p','note','这段活动已移出当前记录。');
      view.batch = events.at(-1).seq ?? events.at(-1).at;
    }
    // Snapshots contain the full activity history. Keep unchanged entries
    // connected instead of parsing their Markdown again on each tool update.
    const previous = view.timelines.get(message.id);
    const list = previous?.list || el('ol','turn-timeline');
    const entries = new Map();
    const nodes = [];
    const entry = (key, data, build) => {
      const signature = JSON.stringify(data);
      const prior = previous?.entries.get(key);
      const node = prior?.signature === signature ? prior.node : build();
      entries.set(key,{ signature, node });
      nodes.push(node);
    };
    events.forEach((event,index) => {
      const subject = event.subject || (event.agentIds && agentNames(participants(message,[event])));
      entry(event.seq ?? event.at ?? index,[event,subject],() => timelineEvent(message,event,subject));
    });
    if (view.batch === undefined && message.status === 'running' && !events.some(e => e.status === 'running')) {
      const label = message.activity || (message.text ? '正在回复' : '正在处理');
      entry('current',label,() => {
        const current = el('li');
        current.dataset.status = 'running';
        const body = el('div','turn-event',label);
        const elapsed = el('div','turn-event-meta','已用时 ');
        elapsed.append(clock(message));
        body.append(elapsed);
        current.append(body);
        return current;
      });
    }
    reconcileChildren(list,nodes);
    view.timelines.set(message.id,{ list, entries });
    return list;
  }

  function timelineEvent(message, event, subject) {
    const line = el('li');
    line.dataset.status = event.status || 'recorded';
    const body = el('div','turn-event');
    if (event.kind === 'commentary') {
      body.append(markdown(event.text));
    } else {
      body.append(event.text);
      if (subject) body.append(el('bdi','turn-subject',subject));
      if (event.status) {
        const meta = el('div','turn-event-meta',statusNames[event.status]);
        if (event.endedAt || event.status === 'running') meta.append(' · ',clock(message,event));
        if (event.exitCode) meta.append(' · 退出码 ' + event.exitCode);
        body.append(meta);
      }
    }
    line.append(body);
    if (event.at) line.append(el('time','',timeOfDay.format(event.at)));
    return line;
  }

  function showAgents(root, messages) {
    const latest = latestAgents(messages);
    const agents = [...latest.values()].sort((a,b) => b.updatedAt - a.updatedAt);
    const selected = latest.get(view.item?.agentId);
    if (selected) {
      const title = el('div','turn-agent-title');
      title.append(avatar(selected),el('strong','',selected.name),el('small','',statusNames[selected.status]));
      root.append(title);
      if (selected.task) root.append(el('h3','','任务'),el('p','agent-task',selected.task));
      if (selected.result) root.append(el('h3','','回复'),markdown(selected.result));
      return;
    }
    for (const [status,name] of Object.entries(statusNames)) {
      const group = agents.filter(a => a.status === status);
      if (!group.length) continue;
      root.append(el('h3','',name));
      for (const agent of group) {
        const label = el('span','turn-agent-name',agent.name);
        label.append(el('small','',agent.task || name));
        const item = action('turn-agent',() => showItem({agentId:agent.id}),
          avatar(agent),label,el('time','',when(agent.updatedAt)),icon('right'));
        item.dataset.turnItem = JSON.stringify({agentId:agent.id});
        root.append(item);
      }
    }
  }

  function showDiff(root, file) {
    const title = el('div','turn-diff-title');
    title.append(el('span','turn-diff-kind',changeNames[file.kind] || '变更'),stats([file]),
      el('bdi','turn-diff-path',file.path));
    root.append(title);
    if (!file.diff) {
      root.append(el('p','note','这个文件没有可预览的文本差异。'));
      return;
    }
    const copy = button('copy','复制差异', async () => {
      await navigator.clipboard.writeText(file.diff);
      copy.replaceChildren(icon('check'));
      setTimeout(() => copy.replaceChildren(icon('copy')),1500);
    });
    const pre = el('pre','turn-diff');
    const wrap = button('wrap','自动换行',() => {
      view.wrap = !view.wrap;
      updateWrap();
    });
    function updateWrap() {
      wrap.setAttribute('aria-pressed',String(view.wrap));
      pre.classList.toggle('wrapped',view.wrap);
    }
    updateWrap();
    title.append(wrap,copy);
    const code = el('code');
    let before;
    let after;
    for (const line of file.diff.split('\n')) {
      let cls = '';
      if (line.startsWith('+')) cls = 'plus-lines';
      if (line.startsWith('-')) cls = 'minus-lines';
      if (line.startsWith('@@')) cls = 'diff-hunk';
      const row = el('span',cls,line);
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        before = Number(hunk[1]);
        after = Number(hunk[2]);
      } else if (before != null && /^[ +\-]/.test(line)) {
        // Deletions refer to the original file. Additions and context lines
        // use the new file's line number. Keep the copied patch unchanged.
        row.dataset.line = line[0] === '-' ? before : after;
        if (line[0] !== '+') before++;
        if (line[0] !== '-') after++;
      }
      code.append(row);
    }
    pre.append(code);
    root.append(pre);
  }

  function updateTabs() {
    if (!view.nav) return;
    const messages = [...view.messages.values()];
    for (const button of view.nav.children) {
      const tab = button.dataset.section;
      const count = tab === 'agents' ? latestAgents(messages).size :
        messages.reduce((total,m) => total + (m.details?.[tab]?.length || 0),0);
      const number = button.querySelector('.turn-count');
      const value = count ? String(count) : '';
      if (number.textContent !== value) number.textContent = value;
      const selected = tab === view.tab;
      button.setAttribute('aria-selected',String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    view.root.setAttribute('aria-labelledby','turn-tab-' + view.tab);
  }

  function switchTab(tab) {
    if (tab === view.tab) return;
    // Keep the bottom sheet's controls in place when opening a shorter list.
    if (!view.docked) {
      const bodyHeight = view.root.offsetHeight - (sheet.scrollHeight - sheet.clientHeight);
      view.root.style.minHeight = 'min(' + bodyHeight + 'px, 70dvh)';
    }
    view.positions[view.tab] = {
      item: view.item, listTop: view.top, scrollTop: sheet.scrollTop,
      scrollLeft: view.root.querySelector('.turn-diff')?.scrollLeft || 0,
    };
    const saved = view.positions[tab];
    const order = Object.keys(tabs);
    const direction = order.indexOf(tab) < order.indexOf(view.tab) ? 'back' : 'forward';
    view.tab = tab;
    view.item = saved?.item;
    view.top = saved?.listTop;
    updateTabs();
    render(direction);
    sheet.scrollTop = saved?.scrollTop ?? 0;
    const diff = view.root.querySelector('.turn-diff');
    if (diff) diff.scrollLeft = saved?.scrollLeft ?? 0;
  }

  function tabBar() {
    const nav = el('div','turn-tabs');
    nav.setAttribute('role','tablist');
    nav.setAttribute('aria-label','详情分类');
    for (const [tab,label] of Object.entries(tabs)) {
      const control = action('turn-tab',() => switchTab(tab),label,el('span','turn-count'));
      control.id = 'turn-tab-' + tab;
      control.dataset.section = tab;
      control.setAttribute('role','tab');
      control.setAttribute('aria-controls','turn-panel');
      nav.append(control);
    }
    nav.onkeydown = event => {
      const controls = [...nav.children];
      const index = controls.indexOf(event.target);
      let next;
      if (event.key === 'ArrowLeft') next = controls.at(index - 1);
      else if (event.key === 'ArrowRight') next = controls[(index + 1) % controls.length];
      else if (event.key === 'Home') next = controls[0];
      else if (event.key === 'End') next = controls.at(-1);
      else return;
      event.preventDefault();
      next.focus({preventScroll:true});
      next.click();
    };
    return nav;
  }

  function render(direction) {
    const { root, messages, tab, item } = view;
    const focused = document.activeElement;
    const focusedItem = root.contains(focused) && focused.closest('[data-turn-item]')?.dataset.turnItem;
    const scrollTop = sheet.scrollTop;
    const scrollLeft = root.querySelector('.turn-diff')?.scrollLeft || 0;
    const turns = visibleTurns();
    // The newest turn is first. Follow its tail unless the reader scrolled
    // up, and anchor earlier turns when a growing timeline pushes them down.
    const tailOffset = () => {
      const current = root.querySelector('.turn-timeline');
      if (!current) return;
      return current.getBoundingClientRect().bottom - sheet.getBoundingClientRect().bottom;
    };
    const oldTail = tailOffset();
    const follow = !direction && tab === 'activity' && turns.at(-1)?.status === 'running'
      && (oldTail ?? 0) <= 28;
    const children = [];
    const collect = fill => {
      const fragment = document.createDocumentFragment();
      fill(fragment);
      return [...fragment.childNodes];
    };
    if (item) {
      view.back ??= action('turn-back',() => {
        const selected = JSON.stringify(view.item);
        view.item = null;
        render('back');
        sheet.scrollTop = view.top;
        const target = [...view.root.querySelectorAll('[data-turn-item]')].find(node => node.dataset.turnItem === selected)
          || view.nav?.querySelector('[aria-selected=true]') || view.root;
        target.focus({preventScroll:true});
      },icon('back'),'返回列表');
      children.push(view.back);
    }
    if (!turns.length) {
      const [shape, text] = empty[tab];
      const box = el('div','turn-empty',text);
      box.prepend(glyph(shape));
      children.push(box);
    } else if (tab === 'agents') {
      children.push(...collect(target => showAgents(target,turns)));
    } else if (item) {
      const file = messages.get(item.messageId).details.changes?.find(f => f.path === item.path);
      if (file) children.push(...collect(target => showDiff(target,file)));
      else children.push(el('p','note','此文件已从变更列表移除。'));
    } else {
      for (const m of turns.reverse()) {
        if (turns.length > 1 || tab === 'changes') {
          const number = view.rounds.get(m.id);
          const heading = el('h3','turn-round',turns.length > 1
            ? '第 ' + number + ' 轮 · ' + timeOfDay.format(m.createdAt)
            : when(m.createdAt));
          if (tab === 'changes') heading.append(stats(m.details.changes));
          else if (m.details.endedAt || m.status === 'running') heading.append(clock(m));
          children.push(heading);
        }
        children.push(tab === 'changes' ? filesFor(m,false) : timeline(m));
      }
      if (view.batch !== undefined) {
        view.all ??= action('turn-all',() => open([...messages.values()]),'查看本轮全部活动',icon('right'));
        children.push(view.all);
      }
    }
    reconcileChildren(root,children);
    // Live list updates can replace a focused file or agent button. Keep the
    // keyboard on that item even when its updated status changes the order.
    if (focusedItem && document.activeElement !== focused) {
      const target = [...root.querySelectorAll('[data-turn-item]')].find(node => node.dataset.turnItem === focusedItem)
        || view.nav?.querySelector('[aria-selected=true]') || root;
      target.focus({preventScroll:true});
    }
    if (tab === 'agents') view.signature = agentSignature();
    else view.signatures = new Map([...messages.values()].map(m => [m.id,messageSignature(m)]));
    sheet.scrollTop = scrollTop;
    if (follow) {
      const next = tailOffset();
      if (next != null) {
        const inHistory = oldTail < -28 && scrollTop > 0;
        sheet.scrollTop += inHistory ? next - oldTail : Math.max(0,next + 14);
      }
    }
    const diff = root.querySelector('.turn-diff');
    if (diff) diff.scrollLeft = scrollLeft;
    if (direction && !document.documentElement.classList.contains('no-motion') && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const offset = direction === 'back' ? -12 : 12;
      root.animate([{ opacity: .6, transform: 'translateX(' + offset + 'px)' }, { opacity: 1, transform: 'none' }],
        { duration: 170, easing: 'ease-out' });
    }
  }

  function showItem(item) {
    view.top = sheet.scrollTop;
    view.item = item;
    render('forward');
    sheet.scrollTop = 0;
    view.back.focus({preventScroll:true});
  }

  function open(messages, tab = 'activity', batch) {
    const singleTurn = messages.length === 1 && messages[0].role === 'assistant';
    const title = batch !== undefined ? tabs[tab] : singleTurn ? '本轮详情' : '任务详情';
    const docked = !!review && wide.matches && !dialog.open;
    const trigger = review?.contains(document.activeElement) ? view?.trigger : document.activeElement;
    if (docked) {
      sheet = $('#review-body');
      sheet.replaceChildren();
      $('#review-title').textContent = title;
      $('#live').setAttribute('aria-expanded','true');
      review.hidden = false;
    } else {
      closeReview();
      sheet = $('#sheet');
      openSheet(title);
    }
    const turns = messages.filter(message => message.role !== 'user');
    const root = el('div','turn-view');
    view = {
      root, tab, batch, docked, trigger, positions: {}, wrap: document.documentElement.classList.contains('wrap-diff'),
      timelines: new Map(),
      messages: new Map(turns.map(m => [m.id,m])),
      rounds: new Map(turns.map((m,i) => [m.id,i + 1])),
    };
    if (batch === undefined) {
      view.nav = tabBar();
      root.id = 'turn-panel';
      root.setAttribute('role','tabpanel');
      root.tabIndex = 0;
      sheet.append(view.nav);
      updateTabs();
    }
    sheet.append(root);
    sheet.scrollTop = 0;
    render();
    if (docked && trigger?.matches(':focus-visible')) {
      (view.nav?.querySelector('[aria-selected=true]') || $('#close-review')).focus({preventScroll:true});
    }
  }

  return { append, open, progress, clock, sync, setActivityMode, closeReview,
    get dockedTab() { return view?.docked ? view.tab : null; }
  };
}
