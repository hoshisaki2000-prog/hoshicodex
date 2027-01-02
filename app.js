import {
  createElement, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronLeft, Archive,
  Pin, PinOff, ArchiveRestore, PanelLeft, SquarePen, Search, FolderOpen, Settings,
  Bug, CodeXml, Plus, Square, LayoutTemplate, X, Menu, LogOut, Copy, Pencil, Check,
  Trash2, Ellipsis, Eye, EyeOff, LockKeyhole, Terminal, RotateCcw, Download,
  File, Cpu, Moon, Sun, ArrowUpRight, ChevronRight, ShieldCheck,
  BrainCircuit, Palette, Cable, Wifi, ListFilter, CircleCheck, Monitor,
  RefreshCw, CircleAlert, CopyPlus, History, ShieldBan, SlidersHorizontal, Camera,
  Image as Photo, Paperclip, Puzzle, ListChecks, Goal, UsersRound, AudioLines, Mic,
  Volume2, FlaskConical, ListTodo, FileText, ListEnd, FileDiff, MessageSquare,
  GitBranch, ThumbsUp, ThumbsDown, Share2, Quote, Maximize2, WrapText, House, CirclePause, Inbox,
  Sparkles, NotebookPen, Bell, MessagesSquare, Infinity as InfinityIcon, Zap, Keyboard
} from 'lucide';
import { markdownBlocks } from './markdown-blocks.mjs';
import { reconcileChildren } from './dom-reconcile.mjs';
import { initHistory, initSidebar, initSidebarSize } from './sidebar.js';
import DOMPurify from 'dompurify';
import { setupSilk } from './silk.js';
import { openFiles } from './workspace-files.js';
import { bindTaskSwipe } from './task-swipe.js';
import { createSettings } from './settings.js';
import { createTools, modes, renderImageAttachments } from './compose-tools.js';
import { createDetails } from './details.js';
import { openSearch, revealMessage } from './task-search.js';
import { createDot } from './dot-ui.js';
import { watchViewport } from './viewport.js';
import { fetchJSON } from './fetch-json.js';
import { accountURL } from './account-url.js';
import { compactAt, hasFailedCompaction } from './context-policy.mjs';
import { formatUpstreamReply } from './upstream-errors.mjs';
import { createUserInput } from './user-input.js';
import { createRunningTasks } from './running-tasks.js';
import { createKeyboardShortcuts } from './keyboard-shortcuts.js';

const $ = selector => document.querySelector(selector);
const markdownStates = new WeakMap();
const elements = {
  arrowLeft: ArrowLeft, arrowRight: ArrowRight, up: ArrowUp, down: ArrowDown, chevron: ChevronDown, back: ChevronLeft,
  archive: Archive, pin: Pin, unpin: PinOff, restore: ArchiveRestore, sidebar: PanelLeft,
  write: SquarePen, search: Search, folder: FolderOpen, settings: Settings, bug: Bug,
  code: CodeXml, plus: Plus, stop: Square, layout: LayoutTemplate, x: X, menu: Menu,
  logout: LogOut, copy: Copy, pencil: Pencil, check: Check, trash: Trash2,
  more: Ellipsis, eye: Eye, hidden: EyeOff, lock: LockKeyhole, terminal: Terminal,
  retry: RotateCcw, download: Download, file: File, cpu: Cpu,
  moon: Moon, sun: Sun, diagonal: ArrowUpRight, right: ChevronRight, shield: ShieldCheck,
  brain: BrainCircuit, palette: Palette, cable: Cable, wifi: Wifi,
  list: ListFilter, done: CircleCheck, monitor: Monitor, refresh: RefreshCw,
  error: CircleAlert, duplicate: CopyPlus, history: History, readonly: ShieldBan,
  sliders: SlidersHorizontal, camera: Camera, photo: Photo, paperclip: Paperclip, plugin: Puzzle,
  plan: ListTodo, goal: Goal, persistent: InfinityIcon, fast: Zap, team: UsersRound,
  pulse: AudioLines, mic: Mic, sound: Volume2,
  flask: FlaskConical, checkList: ListChecks, textFile: FileText, queue: ListEnd,
  diff: FileDiff, message: MessageSquare, branch: GitBranch,
  good: ThumbsUp, bad: ThumbsDown, share: Share2, quote: Quote, expand: Maximize2, wrap: WrapText,
  home: House, paused: CirclePause, inbox: Inbox,
  spark: Sparkles, memory: NotebookPen, bell: Bell, discuss: MessagesSquare, users: UsersRound, keyboard: Keyboard,
};
const icon = name => createElement(elements[name], { 'aria-hidden': 'true' });
document.querySelectorAll('[data-i]').forEach(node => node.replaceWith(icon(node.dataset.i)));
document.querySelectorAll('[data-host]').forEach(node => { node.textContent = location.hostname; });
const mobile = matchMedia('(max-width:760px)');
const app = $('#app');
const dialog = $('#dialog');
const sheet = $('#sheet');
const scroll = $('#scroll');
const input = $('#prompt');
const composer = $('#composer');
const dock = $('#dock');
const send = $('#send');
let composerFocus;
document.addEventListener('focusin', event => {
  composerFocus = composer.contains(event.target) ? event.target : null;
});
composer.addEventListener('focusout', event => {
  // A breakpoint can hide the old container before its media callback runs.
  // Forget normal blurs, but retain focus lost only because that layout hid it.
  if (event.relatedTarget || event.target.getClientRects().length) composerFocus = null;
});
const toggleSidebar = initSidebarSize(app, $('#resize-side'));
const resetHistory = initHistory($('#previous-page'),$('#next-page'));
initSidebar({ app, side: $('#side'), main: app.querySelector('main'), mobile });
let signedIn = false;
let authState = {};
let authMode = 'login';
let chats = [];
let chat = null;
let messages = [];
let uploads = [];
let currentStream;
let sending = false;
let filter = 'all';
let inboxOffset = 0;
let editorOffset = 0;
let listLoaded = false;
let previews = true;
let navVersion = 0;
let listVersion = 0;
let fetchingList = false;
let toastTimer;
let imageJobs = 0;
let failedRequest;
let destination;
let carryDraftTo;
let dotDraft;
const drafts = new Map();
const compactNext = new Set();
const readingPositions = new Map();
const redraw = setupSilk();
const decorateTask = bindTaskSwipe({
  root: $('#tasks'), mobile, el, icon,
  change: (item,patch) => change(item,patch).catch(report),
});
const details = createDetails({ $, el, icon, button, openSheet, markdown });
const userInput = createUserInput({ api, sendFollowUp:submitFollowUpChoice,
  onAnswered:id => { if (chat?.id === id) currentStream?.sync(); } });
const renderRunningTasks = createRunningTasks({
  root: $('#running-tasks'), el, icon,
  focusFallback: id => {
    if (!signedIn || chat || app.classList.contains('with-dot')) return null;
    if (!mobile.matches) return input;
    const row = [...$('#tasks').querySelectorAll('.task')].find(row => row.dataset.id === id);
    return row?.querySelector('a') || $('.filters .selected');
  },
});
const tools = createTools({ textOnly: () => prefs.textOnly, $, el, button, icon, openSheet, option, toast, input, resizeInput, addImages,
  runAction: name => actions[name]() });
const prefs = createSettings({ $, el, icon, api, openSheet, option, toast, report, tools,
  logout: async () => { await api('logout', {}); showLogin(); },
  onTheme: local => {
    details.setActivityMode(local.activityMode);
    redraw();
    const reload = local.showPreview !== previews;
    previews = local.showPreview;
    if (signedIn) {
      renderLists();
      updateInfo();
      layoutComposer();
      if (reload) refresh().catch(report);
    }
  },
});
const dot = createDot({
  $, el, button, icon, action, api, report, toast, mobile, markdown, openSheet, option,
  copyText, streamURL, getChats: () => chats, getPreferences: () => prefs.local,
  handoff(text) {
    dotDraft = text;
    home(true);
  },
});

function el(tag, className = '', text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function report(error) {
  if (error.status !== 401) toast(error.message || '操作失败，请重试');
}
function action(fn) {
  return event => Promise.resolve().then(() => fn(event)).catch(report);
}
function button(name, label, fn) {
  const element = el('button', 'icon');
  element.type = 'button';
  element.title = label;
  element.setAttribute('aria-label', label);
  element.append(icon(name));
  element.onclick = action(fn);
  return element;
}
function toast(text,undo) {
  const target = dialog.open ? $('#sheet') : $('#toast');
  if (dialog.open) {
    target.querySelector('.error')?.remove();
    target.prepend(el('p', 'note error', text));
    return;
  }
  clearTimeout(toastTimer);
  target.textContent = text;
  if (undo) {
    const b = el('button','','撤销');
    b.onclick = action(() => {
      target.hidden = true;
      return undo();
    });
    target.append(b);
  }
  target.hidden = false;
  toastTimer = setTimeout(() => { target.hidden = true; }, undo ? 5200 : 3200);
}
function streamURL(path) {
  return accountURL('/api/' + path, authState.user?.id);
}
async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const session = signedIn && authState;
  const options = { method, cache: 'no-store', headers: {} };
  if (session?.user?.id) options.headers['X-Hoshi-Account'] = session.user.id;
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response, data;
  try {
    ({ response, data } = await fetchJSON('/api/' + path, options, path === 'providers/test' ? 70_000 : 20_000));
  } catch (error) {
    app.classList.add('offline');
    if (error.name === 'TimeoutError' || error.name === 'ResponseError') throw error;
    throw new Error('连接中断，请检查网络后重试');
  }
  if (session && (!signedIn || session !== authState)) {
    throw Object.assign(new Error('登录状态已更新'), { status: 401 });
  }
  app.classList.toggle('offline',response.status >= 500 && path.split('?')[0] === 'chats');
  if (!response.ok) {
    if (response.status === 401 && signedIn) showLogin();
    const error = new Error(data.error || '服务暂时无法访问，请稍后重试');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showLogin(state = authState) {
  authState = state;
  signedIn = false;
  navVersion++;
  listVersion++;
  currentStream?.close();
  details.closeReview();
  dot.reset();
  userInput.reset();
  dotDraft = null;
  destination = null;
  carryDraftTo = null;
  dialog.close();
  prefs.reset();
  prefs.setAccount(null);
  tools.setAccount(null);
  chat = null;
  chats = [];
  filter = 'all';
  inboxOffset = 0;
  listLoaded = false;
  fetchingList = false;
  messages = [];
  drafts.clear();
  compactNext.clear();
  readingPositions.clear();
  uploads = [];
  input.value = '';
  tools.reset();
  failedRequest = null;
  app.hidden = true;
  app.classList.remove('open','writing');
  $('#toast').hidden = true;
  $('#toast').replaceChildren();
  $('#tasks').replaceChildren();
  $('#recent').replaceChildren();
  renderRunningTasks([], true);
  $('#messages').replaceChildren();
  $('#images').replaceChildren();
  $('#gate').hidden = false;
  document.title = '登录 · HoshiCodex';
  $('#pass').value = '';
  $('#pass').type = 'password';
  $('#reveal').replaceChildren(icon('eye'));
  $('#reveal').setAttribute('aria-label','显示密码');
  $('#login-error').textContent = '';
  $('#setup-token').value = '';
  $('#confirm-password').value = '';
  authMode = state.setupRequired ? 'setup' : 'login';
  renderAuth();
  api('me').then(current => {
    if (signedIn) return;
    authState = current;
    if (current.setupRequired) authMode = 'setup';
    else if (authMode === 'setup' || (authMode === 'register' && !current.registrationOpen)) authMode = 'login';
    renderAuth();
  }).catch(() => {});
}
function renderAuth() {
  const creating = authMode !== 'login';
  const setup = authMode === 'setup';
  $('#setup-token-field').hidden = !setup;
  $('#setup-token').required = setup;
  $('#confirm-password-field').hidden = !creating;
  $('#confirm-password').required = creating;
  $('#pass').minLength = creating ? 12 : 1;
  $('#pass').autocomplete = creating ? 'new-password' : 'current-password';
  $('#enter').replaceChildren(document.createTextNode(setup ? '创建管理员' : creating ? '注册并登录' : '登录'), icon('arrowRight'));
  $('#auth-switch').hidden = setup || (!authState.registrationOpen && !creating);
  $('#auth-switch').textContent = creating ? '已有账号，返回登录' : '注册成员账号';
  $('#auth-hint').textContent = setup ? '首次安装：先创建管理员账号，再配置 API 和模型。安装凭据可在服务器上运行 sudo cat /etc/hoshicodex/setup-token 查看。'
    : creating ? '注册后即可使用管理员配置的模型，对话、记忆和工作区均独立保存。'
    : authState.configured ? '使用你的账号登录' : '请管理员登录并完成 API 配置';
  document.title = (setup ? '创建管理员' : creating ? '注册' : '登录') + ' · HoshiCodex';
}
$('#auth-switch').onclick = () => {
  authMode = authMode === 'register' ? 'login' : 'register';
  $('#pass').value = $('#confirm-password').value = '';
  $('#login-error').textContent = '';
  renderAuth();
};
$('#reveal').onclick = () => {
  const field = $('#pass');
  const show = field.type === 'password';
  field.type = show ? 'text' : 'password';
  $('#reveal').setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
  $('#reveal').replaceChildren(icon(show ? 'hidden' : 'eye'));
};
$('#login').onsubmit = async e => {
  e.preventDefault();
  $('#enter').disabled = true;
  $('#login-error').textContent = '';
  try {
    if (authMode !== 'login' && $('#pass').value !== $('#confirm-password').value) throw new Error('两次输入的密码不一致');
    await api(authMode === 'setup' ? 'setup' : authMode === 'register' ? 'register' : 'login', {
      username: $('#username').value.trim(), password: $('#pass').value,
      ...(authMode === 'setup' ? { setupToken: $('#setup-token').value.trim() } : {}),
    });
    $('#pass').value = '';
    $('#setup-token').value = $('#confirm-password').value = '';
    await enter();
  } catch (error) {
    if (signedIn) report(error);
    else $('#login-error').textContent = error.message;
  } finally { $('#enter').disabled = false; }
};
async function enter() {
  const me = await api('me');
  if (!me.authenticated) return showLogin(me);
  authState = me;
  prefs.setAccount(me.user);
  tools.setAccount(me.user);
  resetHistory();
  signedIn = true;
  $('#gate').hidden = true;
  app.hidden = false;
  fitViewport();
  dot.connect();
  await Promise.all([prefs.load().then(navigate), refresh()]);
  if (me.user.role === 'admin' && !prefs.active) {
    prefs.open('providers');
    toast('请先添加并启用 API 和模型，配置完成后成员即可注册使用');
  }
}
function home(focus = false) {
  app.classList.remove('open');
  dialog.close();
  if (location.hash && location.hash !== '#/') location.hash = '#/';
  else if (!chat) {
    filter = 'all';
    renderLists();
    scroll.scrollTop = 0;
  }
  if (focus) expandEditor(true);
  else input.blur();
}
function expandEditor(newTask = !chat) {
  if (mobile.matches) {
    editorOffset = scroll.scrollTop;
    $('.editor-title strong').textContent = newTask ? '新任务' : '编辑消息';
    app.classList.add('writing');
    layoutComposer();
  }
  input.focus({ preventScroll: true });
}
function collapseEditor() {
  app.classList.remove('writing');
  input.blur();
  resizeInput();
  scroll.scrollTop = editorOffset;
}
function modeMenu() {
  openSheet('任务模式');
  const choices = {default:{ title:'默认', hint:'直接开始任务' }, ...modes};
  for (const [mode,info] of Object.entries(choices)) {
    if (prefs.textOnly && ['goal','team'].includes(mode)) continue;
    const row = option(mode === 'default' ? 'message' : mode,info.title,() => {
      dialog.close();
      tools.selectMode(mode);
    }, tools.mode === mode ? icon('check') : null);
    row.querySelector('span').append(el('small','',info.hint));
  }
}
function moveComposer() {
  const parent = !mobile.matches && !chat ? $('#center-slot') : dock;
  if (parent !== composer.parentElement) {
    const focused = composer.contains(document.activeElement) ? document.activeElement :
      document.activeElement === document.body ? composerFocus : null;
    parent.insertBefore(composer, parent === dock ? $('#phone-bar') : null);
    focused?.focus({ preventScroll: true });
  }
  resizeInput();
}

function layoutComposer() {
  if (app.classList.contains('with-dot')) {
    dock.classList.remove('compact');
    dock.classList.toggle('browsing',document.activeElement !== $('#dot-input'));
    return;
  }
  const empty = !input.value && !uploads.length && !tools.files.length && tools.mode === 'default';
  const compact = mobile.matches && !app.classList.contains('writing') && prefs.local.compactInput &&
    empty && document.activeElement !== input && !sending;
  dock.classList.toggle('compact',Boolean(compact));
  dock.classList.toggle('browsing',mobile.matches && document.activeElement !== input && !sending &&
    !app.classList.contains('writing'));
}
input.addEventListener('focus',layoutComposer);
// Taps on the toolbar blur the textarea before the click reaches its button.
input.addEventListener('blur',() => setTimeout(layoutComposer,190));
new ResizeObserver(() => {
  if (app.classList.contains('writing')) return;
  const follow = chat && nearEnd();
  app.style.setProperty('--dock-height',dock.offsetHeight + 'px');
  $('#toast').style.setProperty('--dock-height',dock.offsetHeight + 'px');
  if (follow) toEnd();
}).observe(dock);
const viewport = watchViewport({
  beforeChange: () => chat && nearEnd(),
  onChange(view, follow) {
    if (follow) toEnd();
    if (app.classList.contains('with-dot')) dot.fit();
  },
});
function fitViewport() { viewport.update(); }
mobile.onchange = () => {
  app.classList.remove('open','writing');
  fitViewport();
  if (!chat) $('#title').textContent = mobile.matches ? 'Codex' : '新任务';
  moveComposer();
  if (signedIn) {
    renderLists();
    refresh().catch(report);
  }
};
function setHeader() {
  const active = !!chat;
  app.classList.toggle('home', !active);
  const homeTab = $('#phone-bar [data-action=back]');
  if (active) homeTab.removeAttribute('aria-current');
  else homeTab.setAttribute('aria-current','page');
  $('#title').textContent = active ? chat.title : (mobile.matches ? 'Codex' : '新任务');
  const title = $('.page-title');
  title.disabled = !active;
  title.setAttribute('aria-label',active ? chat.title + '，切换任务' : 'Codex');
  document.title = active ? chat.title + ' · HoshiCodex' : 'HoshiCodex';
  $('#head-action').dataset.action = active ? 'more' : 'search';
  $('#head-action').setAttribute('aria-label', active ? '任务选项' : '搜索任务');
  $('#head-action').replaceChildren(icon(active ? 'more' : 'search'));
  $('#mobile-nav').dataset.action = active ? 'back' : 'panel';
  $('#mobile-nav').setAttribute('aria-label', active ? '返回' : '菜单');
  $('#mobile-nav').replaceChildren(icon(active ? 'back' : 'menu'));
  $('#welcome').hidden = active;
  $('#messages').hidden = !active;
  $('#live').disabled = !messages.length;
  updateChanges(chat?.changes);
  updateInfo();
  moveComposer();
}

function updateChanges(changes) {
  const control = $('#review-changes');
  control.hidden = !changes || !messages.length;
  if (control.hidden) return;
  control.replaceChildren(el('span','plus-lines','+'+changes.added),
    el('span','minus-lines','−'+changes.removed),icon('diff'));
}

async function navigate() {
  if (!signedIn) return;
  const version = ++navVersion;
  const id = location.hash.match(/^#\/([a-f0-9-]{36})$/)?.[1];
  const showingDot = location.hash === '#/dot';
  const reopen = id && chat?.id === id && details.dockedTab;
  details.closeReview();
  if (showingDot) {
    if (!chat) inboxOffset = scroll.scrollTop;
    app.classList.remove('writing');
    input.blur();
  }
  const target = destination?.id === id ? destination : null;
  destination = null;
  const carryDraft = id && !chat && carryDraftTo === id;
  carryDraftTo = null;
  currentStream?.close();
  app.classList.remove('open');
  dialog.close();
  if ((chat?.id || '') !== (id || '')) {
    if (id) {
      if (!chat && !app.classList.contains('with-dot')) inboxOffset = scroll.scrollTop;
      app.classList.remove('writing');
    }
    if (chat && messages.length) {
      if (nearEnd()) readingPositions.delete(chat.id);
      else readingPositions.set(chat.id,scroll.scrollTop);
    }
    if (!carryDraft) {
      if (input.value || uploads.length || tools.files.length || tools.mode !== 'default') {
        drafts.set(chat?.id || '', { text: input.value, uploads, files:tools.files, mode:tools.mode });
      }
      const draft = drafts.get(id || '');
      uploads = draft?.uploads || [];
      input.value = draft?.text || '';
      tools.reset(draft);
      drafts.delete(id || '');
    }
    failedRequest = null;
  }
  updateJump(false);
  messages = [];
  chat = id ? {id, title:'加载中…', ...chats.find(c => c.id === id)} : null;
  dot.setVisible(showingDot);
  setHeader();
  renderImages();
  renderLists();
  $('#messages').replaceChildren();
  if (showingDot) {
    document.title = 'Dot · HoshiCodex';
    $('#phone-bar [data-action=back]').removeAttribute('aria-current');
    return;
  }
  scroll.scrollTop = id ? 0 : inboxOffset;
  if (!id && app.classList.contains('writing')) editorOffset = inboxOffset;
  if (dotDraft && !id) {
    tools.insert(dotDraft);
    dotDraft = null;
  }
  if (!id) return;
  const loader = el('div', 'activity');
  loader.append(el('span','spinner'), '正在加载任务');
  $('#messages').append(loader);
  try {
    const data = await api('chats/' + id);
    if (version !== navVersion) return;
    chat = data.chat;
    messages = data.messages;
    setHeader();
    $('#messages').replaceChildren(...messages.map((message, index) => makeMessage(message, index)));
    if (reopen && !dialog.open) details.open(messages,reopen);
    syncSend();
    if (target?.messageId) jumpTo(target);
    else if (readingPositions.has(id)) {
      scroll.scrollTop = readingPositions.get(id);
      readingPositions.delete(id);
      updateJump(!nearEnd());
    } else toEnd();
    if (chat.running) watch(id);
  } catch (error) {
    if (version !== navVersion) return;
    if (error.status === 404) home();
    else {
      loader.replaceChildren('无法加载此任务', button('retry', '重试', navigate));
    }
    report(error);
  }
}
window.addEventListener('hashchange', action(navigate));
function watch(id) {
  currentStream?.close();
  const path = 'chats/' + id;
  let stream;
  let closed = false;
  let polling = false;
  let lastSignal = performance.now();
  let lastSnapshot = lastSignal;
  let openedAt = lastSignal;
  const fallback = setInterval(() => {
    if (document.hidden || !navigator.onLine) return;
    const now = performance.now();
    if (now - Math.max(openedAt,lastSignal) > 12000) connect();
    if (now - lastSignal > 5500 || now - lastSnapshot > 15000) sync();
  },2000);
  function close() {
    closed = true;
    clearInterval(fallback);
    stream.close();
  }
  currentStream = { close, sync };

  function receive({ message, hasNext }) {
    if (closed || chat?.id !== id) return;
    const previous = messages.at(-1);
    if (!message || previous?.id !== message.id) {
      close();
      navigate().catch(report);
      return;
    }
    // A buffered SSE frame may arrive after a newer fallback snapshot.
    if (message.status === 'running' && message.details.elapsedMs < previous.details.elapsedMs) return;
    if (message.live && message.live.elapsedMs < previous.live?.elapsedMs) message.live = previous.live;
    lastSnapshot = performance.now();
    const follow = prefs.local.autoScroll && nearEnd();
    messages[messages.length - 1] = message;
    const contextPolicyChanged = message.details.contextPolicy &&
      JSON.stringify(message.details.contextPolicy) !== JSON.stringify(chat.contextPolicy);
    if (message.details.contextPolicy) chat.contextPolicy = message.details.contextPolicy;
    if (JSON.stringify(message.details.changes) !== JSON.stringify(previous.details.changes)) {
      const counts = {added:0,removed:0};
      for (const change of message.details.changes || []) {
        counts.added += change.added || 0;
        counts.removed += change.removed || 0;
      }
      updateChanges(message.details.changes?.length ? counts : null);
    }
    if (contextPolicyChanged || JSON.stringify(message.details.usage ?? null) !== JSON.stringify(chat.usage ?? null) ||
        message.details.calls?.count !== chat.calls?.count) {
      chat.usage = message.details.usage;
      chat.calls = message.details.calls;
      updateInfo();
    }
    const row = $('#messages').lastElementChild;
    // Keep progress buttons in place while the final answer streams. Replacing
    // a button between touchstart and touchend can swallow the tap on phones.
    const sameSteps = message.status === 'running' && ['activity','agents','steps','changes','policy','persistence','compactions','rollovers','userInput'].every(
      key => JSON.stringify(previous.details[key]) === JSON.stringify(message.details[key])
    );
    if (sameSteps) {
      details.sync(message);
      if (message.text !== previous.text) {
        const answer = row.querySelector(':scope > .text');
        if (!message.text) answer?.remove();
        else if (answer) markdown(message.text, answer);
        else {
          const anchor = row.querySelector('.turn-work') || row.querySelector('.message-info');
          row.insertBefore(markdown(message.text),anchor?.nextSibling || row.firstChild);
        }
      }
      updateLive(row,message);
    } else {
      const answer = row.querySelector(':scope > .text');
      const question = row.querySelector(':scope > .user-input');
      const updated = makeMessage(message, messages.length - 1, answer, question, !hasNext);
      for (const disclosure of row.querySelectorAll(':scope > .context-history[open]')) {
        const retained = [...updated.querySelectorAll(':scope > .context-history')]
          .find(item => item.dataset.history === disclosure.dataset.history);
        if (retained) retained.open = true;
      }
      const nodes = [...updated.childNodes].map(node => node === updated.answerAnchor ? answer :
        node === updated.userInputAnchor ? question : node);
      reconcileChildren(row, nodes);
    }
    if (follow) toEnd();
    else if (!nearEnd()) updateJump(true,true);
    if (message.status !== 'running') {
      close();
      if (hasNext) {
        navigate().catch(report);
        refresh().catch(report);
        return;
      }
      chat.running = false;
      chat.canCompact = message.status !== 'error' && (chat.canCompact || message.canCompact);
      chat.queue = [];
      updateInfo();
      syncSend();
      refresh().catch(report);
    }
  }

  // Reconcile periodically even with heartbeats: a proxy or backpressure can
  // deliver keepalives while the last meaningful snapshot was lost.
  async function sync() {
    if (closed || polling || document.hidden || !navigator.onLine) return;
    polling = true;
    try {
      receive(await api(path + '/progress'));
    } catch (error) {
      if (!closed && error.status === 404) home();
    } finally {
      polling = false;
    }
  }
  function connect() {
    stream?.close();
    openedAt = performance.now();
    const source = new EventSource(streamURL(path + '/stream'));
    stream = source;
    source.addEventListener('heartbeat',event => {
      if (closed || stream !== source || chat?.id !== id) return;
      lastSignal = performance.now();
      const live = JSON.parse(event.data);
      const message = messages.at(-1);
      if (!live || message?.status !== 'running' || live.id !== message.id ||
          live.elapsedMs < message.live?.elapsedMs) return;
      message.live = live;
      updateLive($('#messages').lastElementChild,message);
    });
    source.onmessage = event => {
      if (closed || stream !== source) return;
      lastSignal = performance.now();
      receive(JSON.parse(event.data));
    };
    source.onerror = () => {
      if (closed || stream !== source) return;
      if (chat?.id !== id || !signedIn) return close();
      const label = $('#messages .live-label');
      if (label) label.textContent = '正在重新连接';
      lastSignal = -Infinity;
      sync();
    };
  }
  connect();
}

function groupName(time) {
  const today = new Date();
  const start = today.setHours(0,0,0,0);
  if (time >= start) return '今天';
  if (time >= start - 86400000) return '昨天';
  if (time >= start - 6 * 86400000) return '过去 7 天';
  return '更早';
}
function timeLabel(time) {
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + ' 分钟';
  if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时';
  const date = new Date(time);
  return (date.getMonth() + 1) + '/' + date.getDate();
}
function taskRow(item, showTime, inbox) {
  const row = el('div', 'task' + (item.id === chat?.id ? ' active' : ''));
  row.dataset.id = item.id;
  if (item.running && prefs.local.liveTasks) row.classList.add('in-progress');
  const link = el('a');
  link.href = '#/' + item.id;
  if (item.id === chat?.id) link.setAttribute('aria-current','page');
  link.onclick = () => { dialog.close(); app.classList.remove('open'); };
  const mark = el('i','task-mark');
  if (item.pinned) mark.classList.add('pinned');
  if (item.status === 'error') mark.classList.add('task-error');
  if (item.running && item.pendingInput) mark.append(icon('message'));
  else if (item.running) mark.append(el('i','spinner'));
  else {
    const status = { error:'error', stopped:'paused', done:'done' }[item.status];
    const shape = item.pinned ? 'pin' : item.changes ? 'branch' : 'message';
    mark.append(icon(inbox && !item.pinned && status ? status : shape));
  }
  const title = el('span','task-name',item.title);
  const summary = el('span','task-summary');
  const extra = el('small','task-extra');
  if (drafts.has(item.id)) extra.append(el('b','task-draft','草稿'));
  if (item.running) {
    const count = item.queue?.length;
    extra.append(el('b','task-state',item.activity || '进行中'));
    if (count) extra.append(el('b','',count+' 条排队'));
  } else if (inbox) {
    if (item.status === 'error') extra.append(el('b','task-error','执行失败'));
    if (item.status === 'stopped') extra.append(el('b','','已停止'));
    if (previews && item.preview) {
      const text = item.preview.replace(/!\[[^\]]*\]\([^)]*\)/g,'')
        .replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/^ {0,3}(?:#+|[-*>])\s+/gm,'')
        .replace(/```\w*\n?|\*\*|`/g,'').replace(/\s+/g,' ').trim();
      if (text) extra.append(el('span','task-preview',text));
    }
  }
  if (item.changes) {
    const stats = el('small','line-stats');
    stats.append(el('b','plus-lines','+'+item.changes.added),el('b','minus-lines','−'+item.changes.removed));
    extra.append(stats);
  }
  const heading = el('span','task-heading');
  heading.append(title);
  summary.append(heading,extra);
  link.append(mark,summary);
  if (showTime) {
    const time = el('small','task-time',timeLabel(item.updatedAt));
    time.dataset.at = item.updatedAt;
    if (inbox) heading.append(time);
    else link.append(time);
  }
  row.append(link, button('more','任务选项',() => chatMenu(item)));
  if (inbox) decorateTask(row,item);
  return row;
}
function fillList(root, items, emptyMessage, showTime = true) {
  const inbox = root.id === 'tasks';
  if (inbox && !listLoaded) {
    const loading = el('div','inbox-loader');
    loading.setAttribute('aria-label','正在读取任务');
    loading.append(el('i','spinner'));
    root.replaceChildren(loading);
    return;
  }
  const rows = new Map([...root.querySelectorAll('.task')].map(row => [row.dataset.id,row]));
  const nodes = [];
  const focused = document.activeElement;
  const focusId = root.contains(focused) && focused.closest('.task')?.dataset.id;
  let prev;
  for (const item of items) {
    const live = (!inbox || filter === 'all') && item.running && prefs.local.liveTasks;
    const title = live ? item.pendingInput ? '待回答' : '进行中' : item.pinned ? '已置顶' : groupName(item.updatedAt);
    if (prev !== title && !(inbox && (live || filter === 'pinned'))) nodes.push(el('h3','',title));
    prev = title;
    const signature = JSON.stringify([item,item.id === chat?.id,drafts.has(item.id),prefs.local.liveTasks,previews]);
    let row = rows.get(item.id);
    if (row?.taskSignature !== signature) {
      row = taskRow(item,showTime,inbox);
      row.taskSignature = signature;
    }
    nodes.push(row);
  }
  if (!items.length) {
    const empty = el('div','empty',emptyMessage);
    if (root.id === 'recent') empty.prepend(icon('history'));
    if (inbox) {
      const shapes = {all:'inbox',running:'pulse',needsInput:'message',archived:'archive',pinned:'pin'};
      empty.prepend(icon(shapes[filter]));
      if (filter === 'all') {
        const start = el('button','','新建任务');
        start.dataset.action = 'new';
        start.prepend(icon('write'));
        empty.append(start);
      }
    }
    nodes.push(empty);
  }
  reconcileChildren(root,nodes);
  if (focusId && document.activeElement !== focused) {
    const remaining = nodes.filter(node => node.dataset.id);
    const row = remaining.find(node => node.dataset.id === focusId) ||
      remaining[Math.min([...rows.keys()].indexOf(focusId),remaining.length - 1)];
    const target = row?.querySelector(focused.matches('a') ? 'a' : 'button.icon');
    const fallback = root.id === 'pending-tasks' ? root : root.id === 'tasks'
      ? $('.filters .selected') : root.id === 'recent' ? $('#side [data-action=search]') : null;
    (target || fallback)?.focus({preventScroll:true});
  }
}
function renderLists() {
  const active = chats.filter(c => !c.archived);
  const lists = {
    all:active, running:active.filter(c => c.running), pinned:active.filter(c => c.pinned),
    needsInput:chats.filter(c => c.running && c.pendingInput),
    archived:chats.filter(c => c.archived), week:active.filter(c => Date.now()-c.updatedAt < 7*86400000),
  };
  const empty = {all:'暂无历史任务',running:'暂无进行中的任务',needsInput:'暂无待回答的任务',pinned:'暂无置顶任务',archived:'暂无归档任务',week:'最近 7 天没有任务'};
  const prioritize = items => [...items.filter(c => c.running && c.pendingInput),
    ...items.filter(c => c.running && !c.pendingInput),...items.filter(c => !c.running)];
  const recent = lists[prefs.local.threadFilter] || active;
  const sorted = prefs.local.liveTasks ? prioritize(recent) : recent;
  fillList($('#recent'),sorted,empty[prefs.local.threadFilter]);
  if (mobile.matches && !chat) {
    const inbox = filter === 'all' && prefs.local.liveTasks
      ? prioritize(active) : lists[filter];
    fillList($('#tasks'),inbox,empty[filter]);
  } else $('#tasks').replaceChildren();
  const pending = lists.needsInput;
  if (!pending.length && document.activeElement === $('#needs-input')) {
    $('#side [data-action=search]').focus({preventScroll:true});
  }
  $('#needs-input').hidden = !pending.length;
  $('#needs-input').setAttribute('aria-label','待回答，'+pending.length+' 个任务');
  $('#pending-count').textContent = String(pending.length);
  const pendingList = $('#pending-tasks');
  if (pendingList) fillList(pendingList,pending,empty.needsInput);
  renderRunningTasks(prioritize(lists.running),
    mobile.matches || !prefs.local.liveTasks || !lists.running.length || !!chat);
  const filters = $('.filters');
  for (const [index,b] of [...filters.children].entries()) {
    const selected = b.dataset.filter === filter;
    if (selected) filters.style.setProperty('--selected',index);
    b.classList.toggle('selected',selected);
    b.setAttribute('aria-pressed',String(selected));
  }
}

function currentContextPolicy() {
  if (prefs.textOnly) return {mode:'compact',contextWindow:null};
  return chat?.running && chat.contextPolicy ? chat.contextPolicy : prefs.contextPolicy;
}

function currentContextUsage() {
  const policy = currentContextPolicy();
  return chat?.usage && policy.mode === 'rollover' ? { ...chat.usage, limit: policy.contextWindow } : chat?.usage;
}

function updateInfo() {
  const usage = currentContextUsage();
  const status = $('#usage');
  const waiting = $('#waiting');
  const count = chat?.queue?.length || 0;
  waiting.hidden = !count;
  if (count) waiting.replaceChildren(icon('queue'),count+' 条排队',icon('chevron'));
  const rollover = currentContextPolicy().mode === 'rollover';
  if (rollover || messages.at(-1)?.status === 'error') compactNext.delete(chat?.id);
  const pending = compactNext.has(chat?.id);
  status.hidden = !(pending || (prefs.local.showUsage && (usage?.used || chat?.calls?.count)));
  if (!status.hidden) {
    const percent = usage?.limit ? Math.round(100*usage.used/usage.limit) : null;
    const calls = chat.calls;
    const callLabel = calls ? (calls.estimated ? '约' : '')+calls.count+' 次' : '';
    let text = percent === null ? callLabel : '上下文 '+percent+'%';
    if (percent === null && usage?.used) text = usage.used.toLocaleString()+' tokens';
    if (pending) text = '发送前整理';
    const ring = el('i','usage-ring');
    const callsPercent = calls?.threshold ? 100*calls.count/calls.threshold : 0;
    ring.style.setProperty('--used',Math.min(percent ?? callsPercent,100)+'%');
    status.dataset.percent = pending ? '待整理' : percent === null ? callLabel : percent+'%';
    const nearCalls = calls?.threshold && calls.count >= calls.threshold;
    const tokenThreshold = rollover ? Math.floor(usage?.limit*0.8) : usage && compactAt(usage,prefs.autoCompact);
    status.classList.toggle('near-limit', pending || nearCalls || (percent !== null && usage.used >= tokenThreshold));
    status.replaceChildren(ring,el('span','usage-label',text));
    status.setAttribute('aria-label',text + '，查看上下文用量');
  }
  $('#turn-info').hidden = status.hidden && waiting.hidden;
  app.classList.toggle('processing',!!chat?.running);
  tools.setHint(!chat ? '向 Codex 提问或描述任务' : !chat.running ? '继续对话' :
    prefs.local.followUp === 'queue' ? '发送后排队' : '发送将打断任务');
}
$('#usage').onclick = () => {
  const id = chat?.id;
  const usage = currentContextUsage();
  if (!id) return;
  const rollover = currentContextPolicy().mode === 'rollover';
  openSheet('上下文窗口');
  const count = usage?.used.toLocaleString();
  const limit = usage?.limit?.toLocaleString();
  if (count) sheet.append(el('p','note',limit ? '已使用 '+count+' / '+limit+' tokens' : '本轮使用 '+count+' tokens，模型未报告窗口大小。'));
  if (limit) {
    const progress = el('progress','context-progress');
    progress.max = usage.limit;
    progress.value = usage.used;
    sheet.append(progress);
  }
  const calls = chat.calls;
  if (calls) {
    const next = calls.threshold ? ' · '+calls.threshold+(rollover ? ' 次时接续新会话' : ' 次时整理') : ' · 标准模式';
    sheet.append(el('p','note','本段主会话调用 '+(calls.estimated ? '约 ' : '')+calls.count+' 次'+next));
    if (calls.threshold) {
      const bar = el('progress','context-progress');
      bar.max = calls.threshold;
      bar.value = calls.count;
      bar.setAttribute('aria-label','主会话调用次数');
      sheet.append(bar);
    }
    sheet.append(el('p','note',(rollover ? '从本次会话开始统计模型请求，包含重试。' : '从上次整理起统计模型请求，包含重试。')+
      (calls.estimated ? '升级前的部分按历史记录估算。' : '')+'提供商可能另有计数规则。'));
  }
  if (rollover) sheet.append(el('p','note','当前模型使用不压缩模式。达到窗口约 80% 或会话调用上限前，会保留任务进展并接续新会话，页面对话和工作区继续保留。'));
  const pending = compactNext.has(id);
  if (!rollover && (pending || (!chat.running && chat.canCompact && !prefs.textOnly))) {
    sheet.append(el('p','note','整理时，Codex 会先总结较早的内容，再处理你的下一条消息。完整聊天记录仍可查看。'));
    option('history',pending ? '取消发送前整理' : '下次发送前整理上下文',() => {
      if (pending) compactNext.delete(id);
      else compactNext.add(id);
      dialog.close();
      updateInfo();
    },pending ? icon('check') : null);
  }
  if (!prefs.textOnly) option('sliders','长任务压缩设置',() => { dialog.close(); prefs.open('behavior'); },icon('right'));
};
function viewQueue() {
  if (!chat?.queue?.length) return dialog.close();
  const id = chat.id;
  openSheet('排队消息');
  for (const [i,entry] of chat.queue.entries()) {
    const row = el('div','queued-prompt');
    row.append(el('span','',String(i+1)),el('p','',entry.prompt || '附件'),button('x','取消排队',async () => {
      const data = await api('chats/'+id+'/queue/'+entry.id,{},'DELETE');
      if (chat?.id !== id) return;
      chat.queue = data.chat.queue;
      updateInfo();
      if (dialog.open) viewQueue();
    }));
    sheet.append(row);
  }
  sheet.append(el('p','note','按提交时的设置依次执行。停止任务、执行失败或服务重启会清空待发消息。'));
}
function viewPending() {
  const trigger = document.activeElement;
  const route = location.hash;
  openSheet('待回答的任务');
  dialog.addEventListener('close',() => {
    const focused = document.activeElement;
    if (dialog.open || location.hash !== route || trigger?.getClientRects().length ||
        (focused !== document.body && !dialog.contains(focused))) return;
    const target = [$('#side [data-action=search]'),$('#mobile-nav')].find(node =>
      !node.closest('[inert]') && node.getClientRects().length);
    target?.focus({preventScroll:true});
  },{once:true});
  const list = el('div','list');
  list.id = 'pending-tasks';
  list.tabIndex = -1;
  list.setAttribute('aria-label','待回答的任务');
  sheet.append(list);
  fillList(list,chats.filter(c => c.running && c.pendingInput),'暂无待回答的任务');
}
$('#waiting').onclick = viewQueue;
async function refresh(reconcile = false) {
  if (!signedIn) return;
  const version = ++listVersion;
  fetchingList = true;
  let data;
  try {
    data = await api(mobile.matches && previews ? 'chats?preview=1' : 'chats');
  } catch (error) {
    if (version === listVersion && !listLoaded) {
      const retry = button('refresh','重新加载',() => refresh(true));
      retry.className = 'retry-list';
      retry.append('重新加载');
      $('#tasks').replaceChildren(retry);
    }
    throw error;
  } finally {
    if (version === listVersion) fetchingList = false;
  }
  if (version !== listVersion || !signedIn) return;
  // Keep the row under a finger in place during the background refresh.
  const same = listLoaded && JSON.stringify(data.chats) === JSON.stringify(chats);
  listLoaded = true;
  chats = data.chats;
  prefs.observeTasks(chats);
  if (!same) {
    renderLists();
  } else {
    for (const time of document.querySelectorAll('.list .task-time')) {
      time.textContent = timeLabel(Number(time.dataset.at));
    }
  }
  const viewedId = chat?.id;
  const active = chats.find(c => c.id === viewedId);
  if (active && active.updatedAt === chat.updatedAt) {
    chat.queue = active.queue || [];
    updateInfo();
  }
  if (reconcile) await prefs.sync();
  if (!signedIn || version !== listVersion) return;
  if (reconcile && chat && !sending) {
    if (chat.id !== viewedId) return;
    if (!active) home();
    else if (active.running !== chat.running || active.updatedAt !== chat.updatedAt || active.title !== chat.title) {
      await navigate();
    }
  }
}

// Only claim a downward gesture that started at the top of the task list.
const pull = $('#pull');
let pullStart;
scroll.addEventListener('touchstart',event => {
  if (!mobile.matches || chat || scroll.scrollTop > 0 || !pull.hidden || event.touches.length !== 1) return;
  pullStart = event.touches[0];
},{passive:true});
scroll.addEventListener('touchmove',event => {
  if (!pullStart || !event.cancelable || event.touches.length !== 1) return;
  const dy = event.touches[0].clientY - pullStart.clientY;
  const dx = event.touches[0].clientX - pullStart.clientX;
  if (pull.hidden) {
    if (Math.max(Math.abs(dx),Math.abs(dy)) < 6) return;
    if (dy < Math.abs(dx) * 1.25 || scroll.scrollTop > 0) {
      pullStart = null;
      return;
    }
  }
  event.preventDefault();
  pull.hidden = false;
  const distance = Math.min(68,Math.max(0,dy*.48));
  pull.style.setProperty('--pull',distance+'px');
  pull.style.setProperty('--angle',distance*7+'deg');
},{passive:false});
async function releasePull(event) {
  if (!pullStart) return;
  pullStart = null;
  if (event.type === 'touchend' && pull.clientHeight >= 44 && !chat) {
    pull.classList.add('refreshing');
    await refresh(true).catch(report);
    pull.classList.remove('refreshing');
  }
  pull.hidden = true;
}
scroll.addEventListener('touchend',releasePull);
scroll.addEventListener('touchcancel',releasePull);

function openSheet(title) {
  $('.sheet-head h2').textContent = title;
  sheet.replaceChildren();
  if (!dialog.open) dialog.showModal();
  sheet.scrollTop = 0;
}
// Only the sheet handle and header drag. A long form can still scroll freely.
for (const modal of [dialog,$('#settings')]) {
  let start;
  modal.addEventListener('touchstart', event => {
    if (!mobile.matches || event.touches.length !== 1 || event.target.closest('button')) return;
    if (event.target !== modal && !event.target.closest('.sheet-head,.prefs-head,.nav-title')) return;
    start = event.touches[0].clientY;
  },{passive:true});
  modal.addEventListener('touchmove',event => {
    if (start === undefined || !prefs.local.motion || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const offset = Math.max(0,event.touches[0].clientY-start);
    modal.style.transform = 'translateY('+offset+'px)';
  },{passive:true});
  function endDrag(event) {
    if (start === undefined) return;
    const offset = event.changedTouches[0].clientY - start;
    start = undefined;
    modal.style.transform = '';
    if (event.type === 'touchend' && offset > 72) modal.close();
    else if (offset > 0 && prefs.local.motion && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      modal.animate([{transform:'translateY('+offset+'px)'},{transform:'none'}],{duration:195,easing:'ease-out'});
    }
  }
  modal.addEventListener('touchend',endDrag);
  modal.addEventListener('touchcancel',endDrag);
}
$('#close').onclick = () => dialog.close();
dialog.addEventListener('click', e => {
  if (e.target === dialog) {
    const rect = dialog.getBoundingClientRect();
    if (e.clientY < rect.top || e.clientY > rect.bottom || e.clientX < rect.left || e.clientX > rect.right) dialog.close();
  }
});
function option(name, title, fn, trail, danger = false) {
  const b = el('button', 'option' + (danger ? ' danger' : ''));
  b.append(icon(name),el('span','',title));
  if (trail) {
    const end = el('span','trail');
    end.append(trail);
    b.append(end);
  }
  b.onclick = action(fn);
  sheet.append(b);
  return b;
}
function field(name, placeholder, initial = '', focus = true) {
  const label = el('label','field');
  const value = el('input');
  value.placeholder = placeholder;
  value.setAttribute('aria-label',placeholder);
  value.value = initial;
  label.append(icon(name),value);
  sheet.append(label);
  if (focus) value.focus();
  return value;
}
function jumpTo({ messageId, term }) {
  const index = messages.findIndex(message => message.id === messageId);
  const row = $('#messages').children[index];
  if (!row) return toEnd();
  revealMessage(row,term);
  updateJump(!nearEnd());
}

function search(scope = 'all') {
  openSearch({ scope, chat, chats, messages, api, el, icon, button, openSheet, field,
    sheet, dialog, fillList, timeLabel, newTask:() => home(true),
    select:({ id, messageId },term) => {
      dialog.close();
      input.blur();
      layoutComposer();
      app.classList.remove('open');
      if (chat?.id === id) return jumpTo({messageId,term});
      destination = {id,messageId,term};
      location.hash = '#/' + id;
    },
  });
}
async function change(item, patch, canUndo = true) {
  const menu = dialog.open && sheet.firstElementChild;
  const session = navVersion;
  const data = await api('chats/' + item.id,patch,'PATCH');
  if (!signedIn) return;
  if (chat?.id === item.id) {
    Object.assign(chat,data.chat);
    setHeader();
  }
  if (menu && sheet.firstElementChild === menu) dialog.close();
  if (patch.archived && chat?.id === item.id) home();
  const key = Object.keys(patch)[0];
  if (canUndo && key !== 'title' && !dialog.open && session === navVersion) {
    const text = key === 'pinned' ? (patch.pinned ? '已置顶' : '已取消置顶') :
      (patch.archived ? '已归档' : '已恢复到任务列表');
    toast(text,() => change(data.chat,{ [key]: !patch[key] },false));
  }
  await refresh();
}
function chatMenu(item) {
  openSheet(item.title);
  option('discuss','和 Dot 讨论',() => dot.discuss(item.title));
  if (item.id === chat?.id) option('search','在对话中查找',() => search('thread'));
  option(item.pinned ? 'unpin' : 'pin',item.pinned ? '取消置顶' : '置顶',() => change(item,{pinned:!item.pinned}));
  option('pencil','重命名',() => {
    openSheet('重命名任务');
    const name = field('pencil','任务名称',item.title);
    name.maxLength = 200;
    name.select();
    const save = el('button','primary','保存');
    save.onclick = action(() => change(item,{title:name.value.trim()}));
    name.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) save.click(); };
    sheet.append(save);
  });
  option(item.archived ? 'restore' : 'archive',item.archived ? '取消归档' : '归档',() => change(item,{archived:!item.archived}));
  if (item.id === chat?.id) {
    option('team','子智能体',() => { dialog.close(); details.open(messages,'agents'); });
    option('diff','文件变更',() => { dialog.close(); details.open(messages,'changes'); });
    if (mobile.matches) option('folder','工作区文件',files);
    option('write','新任务',() => home(true));
    if (mobile.matches) option('settings','设置',() => prefs.open());
  }
  sheet.append(el('div','separator'));
  option('trash','删除任务',() => {
    openSheet('从面板删除任务？');
    sheet.append(el('p','note','将删除“' + item.title + '”的面板记录和上传的图片。此操作无法撤销。'));
    option('trash','确认删除',async () => {
      await api('chats/' + item.id,{},'DELETE');
      drafts.delete(item.id);
      dialog.close();
      if (chat?.id === item.id) home();
      await refresh();
    },null,true);
  },null,true);
}
function files() {
  app.classList.remove('open');
  const account = authState.user?.id;
  return openFiles({ $, el, icon, button, api, openSheet, resourceURL:path => accountURL(path,account) });
}
const actions = {
  dot: () => dot.open(),
  expand: () => expandEditor(), collapse: collapseEditor, modes: modeMenu,
  panel: () => mobile.matches ? app.classList.toggle('open') : toggleSidebar(),
  new: () => home(true), search: () => search(), needsInput:viewPending, model: prefs.modelMenu, files,
  settings: () => prefs.open(), providers: () => prefs.open('providers'),
  activity: () => details.dockedTab === 'activity' ? details.closeReview() : details.open(messages),
  changes: () => details.open(messages,'changes'), connection: () => prefs.open('connection'),
  effort: prefs.effortMenu, permission: () => tools.mode === 'plan' ? toast('方案模式只读，退出该模式后可调整权限') : prefs.permissionMenu(),
  archive: () => search('archived'), switch: () => search('switch'),
  find: () => search('thread'),
  back: () => home(), more: () => chat && chatMenu(chat), shortcuts: () => shortcuts.open(),
};
const shortcuts = createKeyboardShortcuts({
  app, mobile, isSignedIn: () => signedIn,
  isBlocked: () => dialog.open || $('#settings').open || $('#add-menu').open,
  actions, openSheet, sheet, el, canFind: () => !!chat,
});
app.addEventListener('click', action(e => {
  const b = e.target.closest('button');
  if (!b) return;
  const {action: name, filter: value} = b.dataset;
  if (name) return actions[name]();
  if (value && filter !== value) {
    filter = value;
    renderLists();
    scroll.scrollTop = 0;
  }
}));
$('#scrim').onclick = () => app.classList.remove('open');
document.onkeydown = e => {
  if (!signedIn || e.defaultPrevented || e.isComposing || dialog.open || $('#settings').open || $('#add-menu').open) return;
  if (e.key === 'Escape' && details.dockedTab) return details.closeReview(true);
  if (e.key === 'Escape' && app.classList.contains('with-dot')) return dot.back();
  if (e.key === 'Escape') {
    if (app.classList.contains('writing')) collapseEditor();
    else app.classList.remove('open');
  }
  shortcuts.handle(e);
};


function markdown(source, box = el('div','text')) {
  const previous = markdownStates.get(box);
  const next = markdownBlocks(source, previous);
  if (next === previous) return box;
  for (const block of previous?.blocks.slice(next.retained) || []) {
    for (const node of block.nodes) node.remove();
  }
  const fragment = document.createDocumentFragment();
  for (const block of next.blocks.slice(next.retained)) {
    const content = markdownBlock(block.html);
    block.nodes = [...content.childNodes];
    fragment.append(content);
  }
  box.append(fragment);
  markdownStates.set(box, next);
  return box;
}

function markdownBlock(html) {
  const safe = DOMPurify.sanitize(html,{
    RETURN_DOM_FRAGMENT:true,
    ALLOWED_TAGS:['p','span','strong','em','del','code','pre','blockquote','ul','ol','li','h1','h2','h3','h4','h5','h6','br','hr','a','table','thead','tbody','th','tr','td','sup','sub','b','i','details','summary'],
    ALLOWED_ATTR:['href','class','start'],
    ALLOW_DATA_ATTR:false
  });
  const box = safe;
  for (const link of box.querySelectorAll('a')) {
    const href = link.getAttribute('href') || '';
    const prefix = (prefs.workspace || '/var/lib/hoshicodex/workspace') + '/';
    if (href.startsWith(prefix) || href.startsWith('sandbox:' + prefix)) {
      link.href = accountURL('/api/file?path=' + encodeURIComponent(href.split(prefix)[1]),authState.user?.id);
      link.download = '';
    } else if (/^https?:\/\//i.test(href)) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    } else link.removeAttribute('href');
  }
  for (const node of box.querySelectorAll('[class]')) {
    if (node.tagName !== 'CODE') node.removeAttribute('class');
    else node.className = node.className.match(/^language-[a-zA-Z0-9+_-]+$/)?.[0] || '';
  }
  for (const pre of box.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    if (!code) continue;
    const language = code.className.slice(9) || '代码';
    const bar = el('div','code-head',language);
    const expand = button('expand','展开代码',() => {
      openSheet(language);
      const viewer = el('div','code-viewer');
      viewer.classList.toggle('wrapped',prefs.local.wrap);
      const wrap = button('wrap','自动换行',() => {
        wrap.setAttribute('aria-pressed',String(viewer.classList.toggle('wrapped')));
      });
      wrap.setAttribute('aria-pressed',String(prefs.local.wrap));
      wrap.append('自动换行');
      const actions = el('div','code-actions');
      actions.append(wrap,codeCopy(code));
      const block = el('pre');
      block.append(code.cloneNode(true));
      viewer.append(actions,block);
      sheet.append(viewer);
    });
    bar.append(expand,codeCopy(code));
    pre.prepend(bar);
  }
  return box;
}

function codeCopy(code) {
  const copy = button('copy','复制代码',() => copyText(copy,code.textContent));
  copy.append('复制');
  return copy;
}

async function copyText(b, text) {
  if (b.dataset.copied) return;
  await navigator.clipboard.writeText(text);
  b.dataset.copied = 'true';
  const old = [...b.childNodes];
  b.replaceChildren(icon('check'));
  setTimeout(() => {
    delete b.dataset.copied;
    b.replaceChildren(...old);
  },1400);
}

function quote(text) {
  const selection = window.getSelection()?.toString().trim();
  const source = selection && text.includes(selection) ? selection : text;
  tools.insert(source.replace(/^/gm,'> ') + '\n\n');
}

async function messageImages(message) {
  const account = authState.user?.id;
  return Promise.all((message.images || []).map(async url => {
    const response = await fetch(accountURL(url,account));
    if (!response.ok) throw new Error('无法读取原图');
    return readImage(await response.blob());
  }));
}

function promptActions(message) {
  const version = navVersion;
  openSheet('消息操作');
  if (message.text) {
    option('copy','复制消息',async () => {
      await navigator.clipboard.writeText(message.text);
      dialog.close();
      toast('已复制');
    });
    option('quote','引用消息',() => quote(message.text));
  }
  option('pencil','重新编辑',() => {
    async function edit() {
      const images = await messageImages(message);
      if (version !== navVersion || !dialog.open || sending) return;
      dialog.close();
      uploads = images;
      input.value = message.text;
      tools.reset({ mode:message.mode, files:[...(message.files || [])] });
      renderImages();
      resizeInput();
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length,input.value.length);
    }
    if (!input.value && !uploads.length && !tools.files.length) return edit();
    openSheet('替换当前草稿？');
    option('pencil','用这条消息替换草稿',edit);
    option('back','保留草稿',() => dialog.close());
  });
}

function duration(ms) {
  const seconds = Math.floor(ms / 1000);
  if (!seconds) return '不到 1 秒';
  return (seconds >= 60 ? Math.floor(seconds/60)+' 分 ' : '') + seconds%60 + ' 秒';
}

function activityLabel(message) {
  const { live, activity } = message;
  if (message.details.userInput || live?.source === 'input') return '等待你选择后继续';
  const label = activity || (message.text ? '正在回复' : '正在处理');
  if (!live) return label;
  if (live.source === 'compact') return message.details.compactions?.at(-1)?.reason || '正在整理上下文';
  if (live.source === 'rollover') return '正在接续新会话';
  if (live.source === 'retry') return label;
  if (live.idleMs >= 15000) {
    const state = live.source === 'tool' ? '等待工具返回' : '等待新进展';
    return state + ' · 已有 ' + duration(live.idleMs) + ' 无更新';
  }
  if (live.source === 'model' && live.phaseMs >= 4000) {
    return '模型正在生成 · ' + (live.idleMs < 5000 ? '刚收到进度' : duration(live.idleMs)+'前有进度');
  }
  return label;
}

function updateLive(row, message) {
  const label = row.querySelector('.live-label');
  if (!label) return;
  label.textContent = activityLabel(message);
  const ask = row.querySelector('.progress-check');
  ask.hidden = !!message.details.userInput || !message.live?.canAsk || message.live.elapsedMs < 20000;
}

async function askProgress(id, messageId, ask) {
  if (chat?.id !== id || messages.at(-1)?.id !== messageId || ask.disabled) return;
  ask.disabled = true;
  ask.textContent = '询问中…';
  try {
    await api('chats/'+id+'/ask',{messageId});
    if (chat?.id === id && chat.running) toast('已请 Codex 在当前任务中汇报进展');
  } finally {
    ask.disabled = false;
    ask.textContent = '询问进展';
    if (chat?.id === id) currentStream?.sync();
  }
}

function taskStatus(row, message) {
  const { policy, persistence, compactions, rollovers } = message.details;
  if (compactions?.length && (message.status !== 'running' || compactions.some(item => item.endedAt))) {
    const history = el('details','context-history');
    history.dataset.history = 'compactions';
    const items = compactions.filter(item => item.endedAt || message.status !== 'running');
    history.append(el('summary','',items.length === 1 ? '上下文整理记录' : '上下文整理记录 · '+items.length+' 次'));
    for (const item of items) {
      const time = new Date(item.at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
      const result = item.failedAt ? '失败'+(item.error ? ' · '+item.error : '') :
        item.endedAt ? '耗时 '+duration(item.endedAt-item.at) : '未完成';
      history.append(el('p','',time+' · '+item.reason+' · '+result));
    }
    row.append(history);
  }
  if (rollovers?.length) {
    const history = el('details','context-history');
    history.dataset.history = 'rollovers';
    const completed = rollovers.filter(item => item.endedAt).length;
    const pending = message.status === 'running' ? '正在接续' : '接续未完成';
    history.append(el('summary','','已接续新会话 '+completed+' 次'+(completed < rollovers.length ? ' · '+pending : '')));
    for (const item of rollovers) {
      const time = new Date(item.at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
      history.append(el('p','',time+' · '+item.reason+' · '+(item.endedAt ? '已接续' : pending)));
    }
    row.append(history);
  }
  if (policy?.notice) {
    const notice = el('div','policy-notice');
    notice.append(icon('sliders'),el('span','',policy.notice));
    row.append(notice);
  }
  if (!persistence) return;
  const states = {
    running:'持续推进中', waiting:'准备续做', completed:'已完成',
    blocked:'已暂停', stopped:'已停止', failed:'执行失败',
  };
  const { state, round, note } = persistence;
  const status = el('div','persistence-status');
  status.dataset.state = state;
  const title = el('span','','第 ' + round + ' 轮 · ' + (states[state] || '持久模式'));
  if (note) title.append(el('small','',note));
  status.append(icon('persistent'),title);
  row.append(status);
}

function makeMessage(m, index, existingAnswer, existingInput, allowFollowUp = index === messages.length - 1 && !chat?.running) {
  const row = el('section','message ' + m.role);
  if (m.role === 'user') {
    if (modes[m.mode]) {
      const flag = el('span','mode-flag',modes[m.mode].title);
      flag.prepend(icon(m.mode));
      row.append(flag);
    }
    for (const file of m.files || []) row.append(tools.fileButton(file));
    if (m.images?.length) {
      const images = el('div','attachments');
      for (const original of m.images) {
        const src = accountURL(original,authState.user?.id);
        const img = el('img');
        img.alt = '已上传的图片';
        img.src = src;
        img.onclick = () => {
          openSheet('查看图片');
          const picture = img.cloneNode();
          picture.className = 'preview';
          sheet.append(picture);
        };
        images.append(img);
      }
      row.append(images);
    }
    if (m.text) {
      const bubble = el('button','bubble',m.text);
      bubble.title = '消息操作';
      bubble.setAttribute('aria-haspopup','dialog');
      bubble.onclick = () => {
        if (window.getSelection()?.isCollapsed !== false) promptActions(m);
      };
      row.append(bubble);
    } else {
      row.append(button('more','消息操作',() => promptActions(m)));
    }
    return row;
  }
  if (m.model) {
    const meta = el('div','message-info');
    const mark = el('img');
    mark.src = '/icon.svg';
    mark.alt = '';
    meta.append(mark,el('strong','','Codex'),el('span','message-model',prefs.formatModel(m.model)));
    meta.title = m.provider || '';
    row.append(meta);
  }
  details.progress(row,m);
  const answer = m.text ? markdown(m.text, existingAnswer || undefined) : null;
  if (answer) {
    if (existingAnswer) {
      row.answerAnchor = document.createComment('answer');
      row.append(row.answerAnchor);
    } else row.append(answer);
  }
  details.append(row,m);
  taskStatus(row,m);
  const upstreamError = formatUpstreamReply(m.details.upstreamError);
  if (upstreamError) {
    const error = el('aside','upstream-error');
    error.append(el('strong','','上游返回的错误'),el('pre','',upstreamError));
    row.append(error);
  }
  if (m.details.canceledQueue) {
    row.append(el('p','policy-notice','已取消 '+m.details.canceledQueue+' 条排队消息，请重新发送。'));
  }
  const question = userInput.render(chat?.id,m,allowFollowUp);
  if (question) {
    if (question === existingInput) {
      row.userInputAnchor = document.createComment('user-input');
      row.append(row.userInputAnchor);
    } else row.append(question);
  }
  if (m.status === 'running') {
    const activity = el('div','activity live-status');
    activity.append(el('i','live-pulse'),el('span','live-label'));
    if (!m.details.activity?.length) activity.append(details.clock(m));
    const id = chat.id;
    const ask = el('button','progress-check','询问进展');
    ask.type = 'button';
    ask.onclick = action(() => askProgress(id,m.id,ask));
    activity.append(ask);
    row.append(activity);
    updateLive(row,m);
    return row;
  }
  const controls = el('div','message-controls');
  if (m.status === 'stopped' && !m.details.persistence) {
    controls.append(el('span','',m.details.interruption === 'restart' ? '服务重启，已保留进度' : '已停止'));
  }
  if (m.text) {
    const copy = button('copy','复制回复',() => copyText(copy,m.text));
    controls.append(copy);
    controls.append(button('quote','引用回复',() => quote(m.text)));
    if (window.speechSynthesis && window.SpeechSynthesisUtterance) {
      const read = button('sound','朗读回复',() => tools.read(read,answer.innerText));
      controls.append(read);
    }
    const discuss = button('discuss','和 Dot 讨论这条回复',() => dot.discuss(chat.title,m.text));
    discuss.replaceChildren(el('i','orb'));
    controls.append(discuss);
  }
  if (m.text || m.status === 'error' || m.status === 'stopped') {
    controls.append(button('more','更多回复操作',() => replyActions(m,index)));
  }
  const finished = new Date(m.details.endedAt || m.createdAt);
  const time = el('time','',finished.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}));
  time.dateTime = finished.toISOString();
  time.title = finished.toLocaleString('zh-CN');
  controls.append(time);
  row.append(controls);
  if (question) return row;
  if (m.mode === 'plan' && m.status === 'done' && index === messages.length-1) {
    const run = button('arrowRight','按方案执行',() => {
      tools.selectMode('goal',false);
      tools.insert('按上面的方案执行，完成后验证结果。');
    });
    run.className = 'run-plan';
    run.prepend('按方案执行');
    row.append(run);
  }
  if (index === messages.length-1 && m.status !== 'error' && !m.details.sessionLimitReached && !hasFailedCompaction(m) &&
      ['blocked','stopped','failed'].includes(m.details.persistence?.state)) {
    const blocked = m.details.persistence.state === 'blocked';
    const label = blocked ? '补充信息并继续' : '继续持久任务';
    const resume = button('arrowRight',label,() => {
      tools.selectMode('persistent');
      if (!input.value && !blocked) tools.insert('请从上次的进展继续，完成剩余任务。');
    });
    resume.className = 'run-plan';
    resume.prepend(label);
    row.append(resume);
  } else if (index === messages.length-1 && ['stopped','error'].includes(m.status)) {
    const resume = button('arrowRight','从中断处继续',() => resumeOptions(m));
    resume.className = 'run-plan';
    resume.prepend('从中断处继续');
    row.append(resume);
  }
  return row;
}

function resumeOptions(message) {
  const id = chat.id;
  const last = message.details.lastProgress;
  openSheet('从中断处继续');
  if (last) {
    const names = { starting:'启动任务', waiting:'等待响应', model:'模型生成', tool:'执行工具',
      reply:'输出回复', compact:'整理上下文', rollover:'接续新会话', retry:'重新连接' };
    sheet.append(el('p','note','上次停在「'+(names[last.source] || '处理中')+'」，距当时最后进展 '+duration(last.idleMs)+'。'));
  }
  const prompt = '请先核对已有进展，从中断处继续完成上一项任务，避免重复执行已完成的操作。';
  sheet.append(el('p','note','将按原任务模式发送下面这条消息。'), el('p','note',prompt));
  function resume(compactFirst, newSession = false) {
    if (chat?.id !== id || messages.at(-1)?.id !== message.id || chat.running) return;
    dialog.close();
    return submit(prompt,[],false,[],message.mode || 'default',{compactFirst,resumeFrom:message.id,newSession});
  }
  if (message.status === 'error' && !prefs.textOnly) {
    sheet.append(el('p','note','将在当前工作区启用新会话，带上近期文字和进度摘要。网页里的聊天和文件变更记录仍可查看。'));
    option('arrowRight','换新会话继续',() => resume(false));
    return;
  }
  if ((message.details.sessionLimitReached || hasFailedCompaction(message)) && !prefs.textOnly) {
    sheet.append(el('p','note',(hasFailedCompaction(message) ? '当前会话未能完成上下文压缩。' : '提供商仍拒绝当前会话。')+
      '换新会话会带上最近 24 条已保存的文字历史，保留原工作区和页面记录。图片和工具记录需重新核对。'));
    option('message','换新会话继续',() => resume(false,true));
  }
  option('arrowRight','直接继续',() => resume(false));
  if ((chat.canCompact || message.canCompact) && !prefs.textOnly && prefs.contextPolicy.mode !== 'rollover') {
    option('history','整理上下文后继续',() => resume(true));
  }
}

function replyActions(m,index) {
  openSheet('回复操作');
  if (m.text) {
    option('discuss','和 Dot 讨论',() => dot.discuss(chat.title,m.text));
    if (navigator.share) option('share','分享回复',async () => {
      dialog.close();
      try { await navigator.share({text:m.text}); }
      catch (error) { if (error.name !== 'AbortError') throw error; }
    });
    const ratingKey = 'codex-rating-' + m.id;
    for (const [key,label] of [['good','有用'],['bad','待改进']]) {
      let selected = false;
      try { selected = localStorage.getItem(ratingKey) === key; } catch {}
      option(key,label,() => {
        if (selected) localStorage.removeItem(ratingKey);
        else localStorage.setItem(ratingKey,key);
        dialog.close();
        toast(selected ? '已取消标记' : '已在本机标记为“'+label+'”');
      },selected ? icon('check') : null);
    }
  }
  if (index === messages.length-1 && index > 0) {
    option('retry','重新生成', async () => {
      const prior = messages[index-1];
      if (!prior || prior.role !== 'user' || sending || chat?.running) return;
      const version = navVersion;
      const images = await messageImages(prior);
      dialog.close();
      if (version !== navVersion || messages.at(-1)?.id !== m.id) return;
      await submit(prior.text,images,false,prior.files || [],prior.mode || 'default',
        m.status === 'error' ? { compactFirst:false, resumeFrom:m.id } : undefined);
    });
  }
}

function nearEnd() {
  return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 95;
}
function toEnd() {
  scroll.scrollTop = scroll.scrollHeight;
  updateJump(false);
}
function updateJump(show, fresh = false) {
  const jump = $('#jump');
  jump.hidden = !show;
  if (fresh && !jump.classList.contains('fresh')) {
    jump.classList.add('fresh');
    jump.setAttribute('aria-label','查看最新进度');
  } else if (!show && jump.classList.contains('fresh')) {
    jump.classList.remove('fresh');
    jump.setAttribute('aria-label','回到最新消息');
  }
}
scroll.onscroll = () => updateJump(chat && !nearEnd());
$('#jump').onclick = toEnd;

function syncSend() {
  layoutComposer();
  const running = !!chat?.running;
  const hasDraft = !!(input.value.trim() || uploads.length || tools.files.length);
  const stop = running && !hasDraft;
  const queued = running && hasDraft && prefs.local.followUp === 'queue';
  send.classList.toggle('stop',stop);
  send.replaceChildren(icon(stop ? 'stop' : queued ? 'queue' : 'up'));
  const title = stop ? '停止生成' : !running ? '发送' : queued ? '加入队列' : '打断并发送';
  send.setAttribute('aria-label',title);
  send.title = title;
  const loading = !!chat && (!messages.length || (running && messages.at(-1).status !== 'running'));
  send.disabled = sending || loading || imageJobs > 0 || tools.reading || (!running && !hasDraft);
  $('#attach').disabled = sending;
  $('#dictate').disabled = sending;
  $('#mode-chip').disabled = sending;
  input.readOnly = sending && (!mobile.matches || prefs.local.dismissKeyboard);
}
function resizeInput() {
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
  syncSend();
}
function renderImages() {
  renderImageAttachments({ container:$('#images'), uploads, input, el, button, onChange:renderImages });
  syncSend();
}
function readImage(file) {
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}
async function resizeImage(file) {
  if (!file.type.startsWith('image/')) throw new Error('请上传图片');
  if (file.size > 24 * 1024 * 1024) throw new Error('单张原图不能超过 24 MB');
  const img = new Image();
  img.src = URL.createObjectURL(file);
  try {
    await img.decode();
    const scale = Math.min(1,1920/Math.max(img.naturalWidth,img.naturalHeight));
    const canvas = el('canvas');
    canvas.width = Math.max(1,Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1,Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    return canvas.toDataURL('image/jpeg',.88);
  } finally { URL.revokeObjectURL(img.src); }
}
async function addImages(files) {
  if (prefs.textOnly) return toast('纯对话兼容模式暂不支持图片，请发送文字或文本附件');
  const version = navVersion;
  if (sending || imageJobs || !files.length) return;
  if (uploads.length + files.length > 3) return toast('每次最多添加 3 张图片');
  imageJobs++;
  syncSend();
  try {
    for (const file of files) {
      const data = await resizeImage(file);
      if (version !== navVersion) return;
      if (uploads.concat(data).reduce((sum,s) => sum + s.length,0) > 8 * 1024 * 1024) throw new Error('图片过大，请减少图片数量');
      uploads.push(data);
      renderImages();
    }
  } catch (error) {
    toast(error.name === 'EncodingError' ? '图片格式不受支持' : error.message);
  } finally {
    imageJobs--;
    syncSend();
  }
}
input.onpaste = e => {
  if (e.clipboardData.files.length) {
    e.preventDefault();
    tools.addFiles([...e.clipboardData.files]);
  }
};
composer.ondragover = e => { e.preventDefault(); composer.classList.add('dragging'); };
composer.ondragleave = () => composer.classList.remove('dragging');
composer.ondrop = e => {
  e.preventDefault();
  composer.classList.remove('dragging');
  tools.addFiles([...e.dataTransfer.files]);
};
input.oninput = resizeInput;
input.onkeydown = e => {
  const enterSends = prefs.local.sendKey === 'enter' || (prefs.local.sendKey === 'auto' && !mobile.matches);
  const modified = e.ctrlKey || e.metaKey;
  if ((enterSends || modified) && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    if (!send.classList.contains('stop') && !send.disabled) composer.requestSubmit();
  }
};
// A response may arrive after switching tasks, or while typing the next
// message with the mobile keyboard open. Remove only the submitted draft.
function clearSubmitted(body, original) {
  const key = body.chatId || '';
  const current = key === (chat?.id || '');
  const draft = current ? {text:input.value,uploads,files:tools.files,mode:tools.mode} : drafts.get(key);
  if (!draft) return;
  if (draft.text.startsWith(original)) draft.text = draft.text.slice(original.length);
  draft.uploads = draft.uploads.filter(image => !body.images.includes(image));
  draft.files = draft.files.filter(file => !body.files.includes(file));
  if (draft.mode === body.mode) draft.mode = 'default';
  if (!current) {
    if (!draft.text && !draft.uploads.length && !draft.files.length && draft.mode === 'default') drafts.delete(key);
    renderLists();
    return;
  }
  app.classList.remove('writing');
  if (input.value !== draft.text) input.value = draft.text;
  uploads = draft.uploads;
  tools.reset(draft);
  renderImages();
  resizeInput();
}

async function submitFollowUpChoice(chatId, answerFrom, requestId) {
  const version = navVersion;
  const previous = messages.at(-1);
  const isCurrent = () => signedIn && navVersion === version && chat?.id === chatId && !chat.running &&
    messages.at(-1)?.id === answerFrom.messageId && messages.at(-1)?.status !== 'running' &&
    messages.at(-1)?.details?.followUpChoice?.requestId === answerFrom.requestId;
  const stale = () => new Error('这组选项已不是当前问题，请查看最新消息。');
  if (!isCurrent()) throw stale();
  if (sending) throw new Error('另一条消息正在发送，请稍后重试。');
  sending = true;
  syncSend();
  try {
    if (prefs.saving) await prefs.saving;
    if (!prefs.active) await prefs.load();
    if (!isCurrent()) throw stale();
    if (!prefs.active) throw new Error('请先在设置中配置模型后再发送。');
    const result = await api('send', {
      requestId, chatId, answerFrom, mode:previous.mode || 'default',
      providerId:prefs.active.id, model:prefs.active.model, baseUrl:prefs.active.baseUrl, protocol:prefs.active.protocol,
      readOnly:prefs.readOnly, effort:prefs.effort, fastMode:prefs.fastMode,
    });
    if (result.id !== chatId) {
      throw new Error('服务器未确认任务，请检查任务状态后重试');
    }
    // The form sends a separate reply. Leave the composer text, mode and files alone.
    if (isCurrent()) void navigate().catch(report);
    refresh().catch(report);
  } catch (error) {
    if (error.status === 409 || error.status === 403) prefs.sync().catch(report);
    throw error;
  } finally {
    sending = false;
    syncSend();
  }
}

async function submit(text, images, clear = true, files = tools.files, mode = tools.mode,
  { compactFirst = compactNext.has(chat?.id), resumeFrom, newSession } = {}) {
  if (sending || (!text && !images.length && !files.length)) return;
  compactFirst = compactFirst && prefs.contextPolicy.mode !== 'rollover';
  const version = navVersion;
  const original = input.value;
  const body = {chatId:chat?.id || null, prompt:text,images:[...images],files:[...files],mode};
  if (compactFirst) body.compactFirst = true;
  if (resumeFrom) body.resumeFrom = resumeFrom;
  if (newSession) body.newSession = true;
  if (chat?.running) {
    const active = messages.at(-1);
    if (active?.status !== 'running') return;
    body.followUp = prefs.local.followUp;
    if (body.followUp === 'interrupt') body.expectedMessageId = active.id;
  }
  const same = failedRequest && failedRequest.prompt === text && failedRequest.chatId === body.chatId &&
    failedRequest.mode === mode && failedRequest.compactFirst === body.compactFirst && failedRequest.resumeFrom === resumeFrom &&
    failedRequest.newSession === body.newSession &&
    JSON.stringify(failedRequest.files) === JSON.stringify(files) &&
    images.length === failedRequest.images.length && images.every((src,i) => src === failedRequest.images[i]);
  body.requestId = same ? failedRequest.requestId : crypto.randomUUID();
  if (prefs.local.dismissKeyboard && mobile.matches) input.blur();
  sending = true;
  syncSend();
  send.replaceChildren(el('i','spinner'));
  try {
    if (prefs.saving) await prefs.saving;
    if (!prefs.active) await prefs.load();
    if (!signedIn || navVersion !== version) return;
    if (!prefs.active) return prefs.open('providers');
    if (prefs.contextPolicy.mode === 'rollover') delete body.compactFirst;
    body.providerId = prefs.active.id;
    body.model = prefs.active.model;
    body.baseUrl = prefs.active.baseUrl;
    body.protocol = prefs.active.protocol;
    body.readOnly = prefs.readOnly;
    body.effort = prefs.effort;
    body.fastMode = prefs.fastMode;
    const result = await api('send',body);
    if (typeof result.id !== 'string' || !/^[a-f0-9-]{36}$/.test(result.id)) {
      throw new Error('服务器未确认任务，请检查任务状态后重试');
    }
    compactNext.delete(body.chatId);
    failedRequest = null;
    if (clear) clearSubmitted(body,original);
    if (navVersion !== version) return refresh(true).catch(report);
    if (result.queued && body.followUp === 'queue') {
      toast('已加入队列');
      await refresh(true);
      return;
    }
    if (result.id === chat?.id) await navigate();
    else {
      if (!body.chatId && clear) carryDraftTo = result.id;
      location.hash = '#/' + result.id;
    }
    refresh().catch(report);
  } catch (error) {
    // A proxy error can arrive after the server accepted the message. Keep its
    // request ID so a deliberate retry reconciles the accepted turn once.
    if ((!error.status || error.status >= 500) && navVersion === version) {
      failedRequest = {...body,images:[...images],files:[...files]};
    }
    if (error.status === 409 || error.status === 403) prefs.sync().catch(report);
    report(error);
  } finally {
    sending = false;
    syncSend();
    if ((!mobile.matches || !prefs.local.dismissKeyboard) && signedIn && version === navVersion) input.focus({ preventScroll: true });
  }
}
composer.onsubmit = async e => {
  e.preventDefault();
  if (sending || send.disabled) return;
  if (chat?.running && send.classList.contains('stop')) {
    const id = chat.id;
    const active = messages.at(-1);
    if (active?.status !== 'running') return;
    send.disabled = true;
    try {
      await api('chats/' + id + '/stop',{messageId:active.id});
      if (chat?.id === id && chat.running && messages.at(-1)?.id === active.id) await navigate();
    } catch (error) { report(error); }
    finally { syncSend(); }
  } else await submit(input.value.trim(),uploads);
};
let lastSync = Date.now();
setInterval(() => {
  if (!signedIn || document.hidden || fetchingList) return;
  const reconcile = Date.now() - lastSync >= 14500;
  if (reconcile) lastSync = Date.now();
  if (reconcile || (!chat && chats.some(item => item.running))) refresh(reconcile).catch(() => {});
}, 3000);
document.addEventListener('visibilitychange',() => {
  if (!document.hidden && signedIn) {
    currentStream?.sync();
    refresh(true).catch(report);
  }
});
window.addEventListener('online',() => {
  if (!signedIn) return;
  currentStream?.sync();
  refresh(true).catch(report);
});
window.addEventListener('pageshow',event => {
  if (event.persisted && signedIn) {
    currentStream?.sync();
    refresh(true).catch(report);
  }
});
window.addEventListener('offline',() => {
  app.classList.add('offline');
  toast('网络已断开，恢复后将自动重连');
});
try {
  const state = await api('me');
  if (state.authenticated) await enter();
  else showLogin(state);
} catch (error) {
  if (!signedIn) {
    showLogin();
    $('#login-error').textContent = error.message;
  } else report(error);
}
