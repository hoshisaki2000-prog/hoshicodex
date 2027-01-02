export const modes = {
  plan: { title: '方案模式', hint: '只读分析，先制定方案', placeholder: '描述你想先规划的任务' },
  goal: { title: '追求目标', hint: '本轮执行并验证结果', placeholder: '描述目标和验收标准' },
  persistent: { title: '持久模式', hint: '连续调用直到完成。需确认或无进展时暂停，可随时停止。', placeholder: '描述要持续推进的任务和完成条件' },
  team: { title: '多智能体', hint: '邀请子智能体协作', placeholder: '描述需要分工协作的任务' },
};

export function renderImageAttachments({ container, uploads, input, el, button, onChange }) {
  container.replaceChildren(...uploads.map((data,index) => {
    const wrap = el('div');
    const img = el('img');
    img.src = data;
    img.alt = '待发送图片 ' + (index+1);
    const remove = button('x','移除图片',event => {
      // Match text attachments: continue keyboard deletion without moving pointer focus.
      const keyboardFocus = event.detail === 0 && document.activeElement === remove;
      uploads.splice(index,1);
      onChange();
      if (!keyboardFocus) return;
      const next = container.children[Math.min(index,uploads.length - 1)]?.lastElementChild;
      (next || input).focus();
    });
    wrap.append(img,remove);
    return wrap;
  }));
}

export function createTools({ textOnly = () => false, $, el, button, icon, openSheet, option, toast, input, resizeInput, addImages, runAction }) {
  const menu = $('#add-menu');
  const dialog = $('#dialog');
  const sheet = $('#sheet');
  const attach = $('#attach');
  const chip = $('#mode-chip');
  let files = [];
  let mode = 'default';
  let reading = false;
  let recognition;
  let speaking;
  let revision = 0;
  let baseHint = '向 Codex 提问或描述任务';

  function selectMode(next, focus = true) {
    if (textOnly() && ['goal','team'].includes(next)) {
      toast('纯对话兼容模式不支持执行或多智能体任务');
      next = 'default';
    }
    closeCommands();
    mode = next;
    const info = modes[mode];
    chip.hidden = !info;
    chip.dataset.mode = mode;
    if (info) {
      chip.replaceChildren(icon(mode), el('span','',info.title), icon('x'));
      chip.setAttribute('aria-label','退出' + info.title);
    }
    input.placeholder = info?.placeholder || baseHint;
    const current = $('#current-mode');
    if (current) current.textContent = info?.title || '默认模式';
    $('#composer').classList.toggle('planning',mode === 'plan');
    for (const b of document.querySelectorAll('[data-mode-pick]')) {
      b.setAttribute('aria-pressed',String(b.dataset.modePick === mode));
    }
    if (focus) input.focus();
  }
  chip.onclick = () => selectMode('default');
  for (const b of document.querySelectorAll('[data-mode-pick]')) {
    b.onclick = () => selectMode(mode === b.dataset.modePick ? 'default' : b.dataset.modePick);
  }

  function preview(file) {
    openSheet(file.name);
    const copy = option('copy','复制文件内容', async () => {
      await navigator.clipboard.writeText(file.text);
      copy.querySelector('span').textContent = '已复制';
    });
    sheet.append(el('pre','file-preview',file.text));
  }
  function fileButton(file) {
    const b = button('textFile','查看 ' + file.name,() => preview(file));
    b.className = 'file-token';
    b.append(el('span','',file.name));
    return b;
  }
  function displayFiles() {
    $('#documents').replaceChildren(...files.map((file, index) => {
      const row = el('div','file-row');
      const remove = button('x','移除 ' + file.name, event => {
        // Rebuilding the tokens detaches the clicked button. Keep keyboard
        // deletion continuous, while an explicit pointer click keeps its
        // normal focus behavior instead of stealing focus elsewhere.
        const keyboardFocus = event.detail === 0 && document.activeElement === remove;
        files.splice(index,1);
        displayFiles();
        if (!keyboardFocus) return;
        const next = $('#documents').children[Math.min(index,files.length - 1)]?.lastElementChild;
        (next || input)?.focus();
      });
      row.append(fileButton(file),remove);
      return row;
    }));
    resizeInput();
  }
  async function addFiles(list) {
    if (reading || input.readOnly || !list.length) return;
    const key = revision;
    const images = list.filter(file => file.type.startsWith('image/'));
    const docs = list.filter(file => !file.type.startsWith('image/'));
    if (images.length) await addImages(images);
    if (!docs.length || key !== revision) return;
    if (files.length + docs.length > 5) return toast('每次最多添加 5 个文本文件');
    const total = files.reduce((n,f) => n + new Blob([f.text]).size,0) + docs.reduce((n,f) => n + f.size,0);
    if (total > 300 * 1024) return toast('文本附件合计最多 300 KB');
    reading = true;
    resizeInput();
    try {
      const decoder = new TextDecoder('utf-8',{fatal:true});
      const loaded = await Promise.all(docs.map(async file => {
        const text = decoder.decode(await file.arrayBuffer());
        if (text.includes('\0')) throw new Error();
        return {name:file.name,text};
      }));
      if (key === revision) files.push(...loaded);
    } catch {
      if (key === revision) toast('请选择 UTF-8 纯文本、代码、Markdown 或 CSV 文件');
    } finally {
      reading = false;
      displayFiles();
    }
  }
  for (const id of ['#upload','#camera','#pick-file']) {
    $(id).onchange = e => {
      const list = [...e.target.files];
      e.target.value = '';
      addFiles(list);
    };
  }

  // Prompt plugins are editable snippets on this device. They never run by themselves.
  const builtins = [
    ['layout','创建网页','请帮我创建一个响应式网页，兼顾手机和桌面布局，完成后实际检查交互。需求如下：'],
    ['bug','排查问题','请先根据现象定位根因，再给出最小修复并验证。问题如下：'],
    ['code','解释代码','请解释这段代码的调用流程、输入输出和容易出错的地方：'],
    ['checkList','代码审查','请按影响程度审查代码，列出具体位置、复现条件和修复建议：'],
    ['flask','补充测试','请围绕以下功能补充边界条件和回归测试，并运行测试验证：'],
  ];
  let storageKey = 'codex-prompt-plugins:guest';
  let templates = [];
  function setAccount(user) {
    storageKey = 'codex-prompt-plugins:' + (user?.id || 'guest');
    templates = [];
    if (!user) return;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (Array.isArray(saved)) templates = saved.filter(t => typeof t?.name === 'string' && typeof t.prompt === 'string');
    } catch { /* Invalid local snippets can be recreated. */ }
  }
  function insert(text) {
    const value = input.value ? input.value + '\n' + text : text;
    if (value.length > input.maxLength) return toast('内容过长，请缩短输入');
    closeCommands();
    dialog.close();
    input.value = value;
    resizeInput();
    input.focus();
    input.setSelectionRange(value.length,value.length);
  }
  function editPlugin(existing) {
    openSheet(existing ? '编辑提示词插件' : '新建提示词插件');
    const form = el('form','plugin-form');
    const name = el('input','control');
    name.placeholder = '插件名称';
    name.maxLength = 28;
    name.value = existing?.name || '';
    const prompt = el('textarea','instructions');
    prompt.placeholder = '写下重复使用的提示词';
    prompt.rows = 6;
    prompt.maxLength = 4000;
    prompt.value = existing?.prompt || '';
    for (const field of [name,prompt]) {
      field.required = true;
      field.setAttribute('aria-label',field.placeholder);
    }
    const save = el('button','primary','保存到此设备');
    function persist(next) {
      try {
        localStorage.setItem(storageKey,JSON.stringify(next));
        templates = next;
        plugins();
      } catch { toast('无法保存，请检查浏览器的存储权限'); }
    }
    form.onsubmit = e => {
      e.preventDefault();
      const entry = {name:name.value.trim(),prompt:prompt.value.trim()};
      if (!entry.name || !entry.prompt) return toast('请填写名称和提示词');
      persist(existing ? templates.map(t => t===existing ? entry : t) : [...templates,entry]);
    };
    form.append(name,prompt,save);
    sheet.append(form);
    if (existing) option('trash','删除插件',() => {
      openSheet('删除“' + existing.name + '”？');
      option('trash','确认删除',() => persist(templates.filter(t => t !== existing)),null,true);
      option('back','返回',() => editPlugin(existing));
    },null,true);
    name.focus();
  }
  function plugins() {
    openSheet('提示词插件');
    sheet.append(el('p','note','点选后插入输入框，编辑好再发送。'));
    option('plus','新建提示词插件',() => editPlugin(),icon('right'));
    for (const t of templates) {
      const row = el('div','plugin-row');
      row.append(option('plugin',t.name,() => insert(t.prompt)),button('pencil','编辑 '+t.name,() => editPlugin(t)));
      sheet.append(row);
    }
    sheet.append(el('div','separator'));
    for (const [image,title,text] of builtins) option(image,title,() => insert(text),icon('diagonal'));
  }

  const commands = [
    { key:'plan', title:modes.plan.title, icon:'plan', aliases:'计划 规划 只读' },
    { key:'goal', title:modes.goal.title, icon:'goal' },
    { key:'persistent', title:modes.persistent.title, icon:'persistent', aliases:'持续 继续 长任务' },
    { key:'team', title:modes.team.title, icon:'team', aliases:'团队 协作' },
    { key:'default', title:'默认模式', icon:'message', aliases:'普通 对话' },
    { key:'model', title:'切换模型', icon:'cpu', aliases:'提供商' },
    { key:'effort', title:'推理强度', icon:'brain' },
    { key:'permissions', title:'工作区权限', icon:'shield', action:'permission' },
    { key:'files', title:'工作区文件', icon:'folder' },
    { key:'new', title:'新任务', icon:'write', aliases:'新建' },
    { key:'search', title:'搜索任务', icon:'search', aliases:'历史' },
    { key:'find', title:'在对话中查找', icon:'message', threadOnly:true },
    { key:'activity', title:'任务活动', icon:'pulse', aliases:'进度', threadOnly:true },
    { key:'settings', title:'设置', icon:'settings' },
  ];
  const list = el('div');
  list.id = 'command-list';
  list.hidden = true;
  list.setAttribute('role','listbox');
  list.setAttribute('aria-label','快捷命令');
  document.body.append(list);
  input.setAttribute('aria-autocomplete','list');
  input.setAttribute('aria-controls',list.id);
  let selected = 0;
  let commandPrefix = '';

  function closeCommands() {
    list.hidden = true;
    input.removeAttribute('aria-activedescendant');
  }
  function highlight(index) {
    const rows = list.children;
    rows[selected]?.setAttribute('aria-selected','false');
    selected = (index + rows.length) % rows.length;
    const row = rows[selected];
    row.setAttribute('aria-selected','true');
    input.setAttribute('aria-activedescendant',row.id);
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
    }
  }
  function pick(command, prefix) {
    closeCommands();
    if (prefix && input.value.startsWith(prefix)) {
      input.value = input.value.slice(prefix.length);
      resizeInput();
    }
    if (command.key === 'default' || modes[command.key]) return selectMode(command.key);
    return runAction(command.action || command.key);
  }
  function showCommands(manual = false) {
    // The + menu should never consume a draft, even one starting with a slash.
    const prefix = !manual && /^\/[a-z\p{Script=Han}]*$/iu.test(input.value) ? input.value : '';
    if (!prefix && !manual) return closeCommands();
    const term = prefix.slice(1).toLowerCase();
    const home = $('#app').classList.contains('home');
    const matches = commands.filter(c => !(home && c.threadOnly) && !(textOnly() && ['goal','team'].includes(c.key)) &&
      (c.key.startsWith(term) || c.title.includes(term) || c.aliases?.includes(term)));
    if (!matches.length) return closeCommands();
    commandPrefix = prefix;
    list.replaceChildren(...matches.map(command => {
      const b = button(command.icon,command.title,() => pick(command,prefix));
      b.className = 'slash-item';
      b.id = 'slash-' + command.key;
      b.dataset.command = command.key;
      b.tabIndex = -1;
      b.setAttribute('role','option');
      b.setAttribute('aria-selected','false');
      b.append(el('span','',command.title));
      if (mode === command.key) b.append(icon('check'));
      b.append(el('code','','/' + command.key));
      return b;
    }));
    list.hidden = false;
    list.scrollTop = 0;
    locate();
    highlight(0);
  }

  input.addEventListener('input',e => {
    if (e.isComposing || e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') {
      return closeCommands();
    }
    // A space accepts a complete mode name. Keep any task text after it.
    const typed = /^\/(plan|goal|persistent|team|default)[ \t]+/i.exec(input.value);
    if (typed && (input.selectionStart === typed[0].length || e.data === input.value)) {
      return pick({key:typed[1].toLowerCase()},typed[0]);
    }
    showCommands();
  });
  input.addEventListener('compositionend',() => showCommands());
  input.addEventListener('keydown',e => {
    if (list.hidden || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Tab') return closeCommands();
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!['ArrowDown','ArrowUp','Enter','Escape'].includes(e.key)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Escape') closeCommands();
    else if (e.key === 'Enter') list.children[selected].click();
    else highlight(selected + (e.key === 'ArrowUp' ? -1 : 1));
  },true);
  input.form.addEventListener('submit', e => {
    if (list.hidden || !commandPrefix || input.value !== commandPrefix) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    list.children[selected].click();
  },true);
  // Keep the keyboard and selection in the composer while browsing results.
  list.addEventListener('mousedown',e => e.preventDefault());
  function dismiss(e) {
    if (list.hidden || e.target === input || list.contains(e.target) || $('#send').contains(e.target)) return;
    closeCommands();
  }
  document.addEventListener('pointerdown',dismiss);
  document.addEventListener('focusin',dismiss);

  function item(name,title,fn,hint='') {
    const b = button(name,title,() => { menu.close(); fn(); });
    b.className = 'add-command';
    const mark = el('span','command-mark');
    mark.append(b.firstChild);
    const label = el('span','',title);
    if (hint) label.append(el('small','',hint));
    b.append(mark,label);
    if (modes[name]) {
      b.dataset.mode = name;
      b.append(icon('check'));
    }
    menu.append(b);
    return b;
  }
  const imageActions = [
    item('camera','相机',() => $('#camera').click()),
    item('photo','照片',() => $('#upload').click()),
  ];
  item('paperclip','文件',() => $('#pick-file').click(),'文本、代码或图片');
  item('plugin','插件',plugins);
  item('terminal','快捷命令',() => {
    input.focus();
    showCommands(true);
  }).id = 'quick-commands';
  menu.append(el('div','separator'));
  for (const [key,info] of Object.entries(modes)) {
    item(key,info.title,() => selectMode(mode === key ? 'default' : key),info.hint);
  }
  function locate() {
    if (!menu.open && list.hidden) return;
    const panel = menu.open ? menu : list;
    const fullEditor = !menu.open && $('#app').classList.contains('writing');
    const rect = (menu.open ? attach : fullEditor ? input : input.form).getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = (viewport?.offsetTop || 0) + 10;
    const bottom = top + (viewport?.height || innerHeight) - 20;
    const above = rect.top - top - 8;
    const anchorBottom = fullEditor ? rect.top + 44 : rect.bottom;
    const below = bottom - anchorBottom - 8;
    const up = above >= 250 || above >= below;
    const space = Math.min(bottom-top,up ? above : below);
    const left = rect.left - (menu.open ? 6 : 0);
    if (!menu.open) panel.style.width = Math.min(420,rect.width) + 'px';
    const maxHeight = menu.open ? bottom-top : 336;
    panel.style.maxHeight = Math.min(maxHeight,Math.max(86,space)) + 'px';
    panel.style.left = Math.max(10,Math.min(innerWidth-panel.offsetWidth-10,left)) + 'px';
    const preferred = up ? rect.top-panel.offsetHeight-8 : anchorBottom+8;
    panel.style.top = Math.max(top,Math.min(bottom-panel.offsetHeight,preferred)) + 'px';
    panel.style.transformOrigin = up ? '12% 100%' : '12% 0';
  }
  attach.onclick = () => {
    const restricted = textOnly();
    for (const b of imageActions) b.hidden = restricted;
    for (const b of menu.querySelectorAll('[data-mode]')) {
      b.hidden = restricted && ['goal','team'].includes(b.dataset.mode);
      b.setAttribute('aria-pressed',String(b.dataset.mode===mode));
    }
    menu.showModal();
    locate();
    menu.scrollTop = 0;
  };
  menu.onclick = e => {
    if (e.target === menu) menu.close();
  };
  window.addEventListener('resize',locate);
  $('#scroll').addEventListener('scroll',locate,{passive:true});
  new ResizeObserver(locate).observe(input.form);
  window.visualViewport?.addEventListener('resize',locate);
  window.visualViewport?.addEventListener('scroll',locate);

  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const mic = $('#dictate');
  mic.hidden = !Recognition;
  function stopReading() {
    if (!speaking) return;
    speaking.replaceChildren(icon('sound'));
    speaking.setAttribute('aria-label','朗读回复');
    speaking = null;
    window.speechSynthesis.cancel();
  }
  function read(b, text) {
    const active = b === speaking;
    stopReading();
    if (active) return;
    recognition?.abort();
    const voice = new SpeechSynthesisUtterance(text);
    voice.lang = /[\u4e00-\u9fff]/.test(text) ? 'zh-CN' : 'en-US';
    voice.onend = voice.onerror = e => {
      if (speaking !== b) return;
      speaking = null;
      b.replaceChildren(icon('sound'));
      b.setAttribute('aria-label','朗读回复');
      if (e.type === 'error') toast('当前浏览器无法朗读这条回复');
    };
    speaking = b;
    b.setAttribute('aria-label','停止朗读');
    b.replaceChildren(icon('stop'));
    window.speechSynthesis.speak(voice);
  }
  mic.onclick = () => {
    if (recognition) return recognition.stop();
    stopReading();
    const at = revision;
    try {
      const engine = new Recognition();
      engine.lang = 'zh-CN';
      engine.onresult = e => {
        if (at === revision && recognition === engine) insert(e.results[0][0].transcript);
      };
      engine.onerror = event => {
        if (event.error !== 'aborted') toast(event.error === 'not-allowed' ? '请允许浏览器使用麦克风和语音识别' : '语音识别失败，请重试');
      };
      engine.onend = () => {
        if (recognition !== engine) return;
        recognition = null;
        mic.classList.remove('listening');
        mic.setAttribute('aria-label','语音输入');
      };
      engine.start();
      recognition = engine;
      mic.classList.add('listening');
      mic.setAttribute('aria-label','停止语音输入');
    } catch { toast('当前浏览器暂时无法使用语音识别'); }
  };
  function reset(draft) {
    revision++;
    recognition?.abort();
    stopReading();
    menu.close();
    files = draft?.files || [];
    selectMode(draft?.mode || 'default',false);
    displayFiles();
  }
  return {
    addFiles, fileButton, reset, read, selectMode, insert, setAccount,
    setHint(text) {
      baseHint = text;
      input.placeholder = modes[mode]?.placeholder || text;
    },
    get files() { return files; },
    get reading() { return reading; },
    get mode() { return mode; },
  };
}
