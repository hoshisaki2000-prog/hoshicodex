const textLimit = 512 * 1024;
const imageLimit = 4 * 1024 * 1024;
const imageTypes = { png:'png', jpg:'jpeg', jpeg:'jpeg', webp:'webp', gif:'gif', avif:'avif' };
const byName = new Intl.Collator('zh-CN', { numeric:true, sensitivity:'base' });
const byTime = new Intl.DateTimeFormat('zh-CN', {
  month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false,
});

function sizeLabel(bytes) {
  if (bytes < 1024) return bytes + ' B';
  const power = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
  return Number((bytes / 1024 ** power).toFixed(1)) + [' B',' KB',' MB',' GB',' TB'][power];
}

function fileKind(name) {
  if (/\.(png|jpe?g|gif|webp|avif)$/i.test(name)) return 'photo';
  if (/\.(zip|7z|tar|gz|bz2|rar|xz)$/i.test(name)) return 'archive';
  if (/\.(mp3|wav|flac|ogg|m4a|aac)$/i.test(name)) return 'sound';
  if (/\.(txt|md|mdx|markdown|log|csv|tsv|rst|tex)$/i.test(name)) return 'textFile';
  if (/\.(m?[jt]sx?|cjs|css|scss|less|html?|vue|svelte|jsonl?|xml|svg|toml|ini|conf|ya?ml|sql|py|rb|sh|bash|zsh|rs|go|java|kt|c|cpp|h|cs|php|swift|dart|lua)$/i.test(name)
    || /^(Makefile|Dockerfile|README|LICENSE)$/i.test(name)) return 'code';
  return 'file';
}

// Files can grow after listing. Bound the streamed response even without Content-Length.
async function readPreview(url, limit, signal) {
  const response = await fetch(url, { signal, cache:'no-store' });
  if (!response.ok) throw new Error('文件不可用，请返回并刷新列表');
  const reader = response.body.getReader();
  const parts = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return new Blob(parts);
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error('文件超过预览上限，请下载查看');
    }
    parts.push(value);
  }
}

export async function openFiles({ $, el, icon, button, api, openSheet, resourceURL = path => path }) {
  const title = '工作区文件';
  openSheet(title);
  const dialog = $('#dialog');
  const root = el('div','workspace-files');
  const browser = el('div','workspace-browser');
  const search = el('label','workspace-search');
  const input = el('input');
  input.type = 'search';
  input.placeholder = '搜索文件名或路径';
  input.setAttribute('aria-label',input.placeholder);
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.enterKeyHint = 'search';
  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) input.blur();
  };
  search.append(icon('search'),input);
  const tools = el('div','workspace-tools');
  const refresh = button('refresh','刷新文件',load);
  refresh.append(el('span','','刷新'));
  tools.append(search,refresh);
  const summary = el('div','workspace-summary');
  const count = el('span');
  count.setAttribute('role','status');
  const order = el('label','workspace-order');
  const select = el('select');
  select.setAttribute('aria-label','文件排序');
  select.add(new Option('最近修改','time'));
  select.add(new Option('文件名称','name'));
  select.add(new Option('文件大小','size'));
  order.append(select,icon('chevron'));
  summary.append(count,order);
  const list = el('div','workspace-list');
  browser.append(tools,summary,list);
  root.append(browser);
  $('#sheet').append(root);
  let files = [];

  function notice(shape, text) {
    const box = el('div','workspace-notice');
    box.append(icon(shape),el('span','',text));
    return box;
  }

  function download(file) {
    const link = el('a','workspace-download');
    link.href = resourceURL('/api/file?path=' + encodeURIComponent(file.path));
    link.download = file.name;
    link.setAttribute('aria-label','下载 ' + file.name);
    link.title = '下载';
    link.append(icon('download'));
    return link;
  }

  function copy(label, value) {
    const control = button('copy',label,async () => {
      await navigator.clipboard.writeText(value);
      control.replaceChildren(icon('check'),'已复制');
      setTimeout(() => control.replaceChildren(icon('copy'),label),1500);
    });
    control.className = 'workspace-copy';
    control.append(label);
    return control;
  }

  async function preview(file, origin) {
    const controller = new AbortController();
    const { signal } = controller;
    const view = el('div','workspace-preview');
    const top = el('div','workspace-meta');
    const path = el('span','',file.path);
    path.append(el('small','',file.info));
    const link = download(file);
    top.append(path,link);
    const content = el('div','workspace-content');
    const actions = el('div','workspace-buttons');
    actions.append(copy('复制路径',file.path));
    view.append(top,content,actions);
    const offset = list.scrollTop;
    browser.hidden = true;
    root.append(view);
    const back = button('back','返回文件列表',() => {
      controller.abort();
      $('#sheet-title').textContent = title;
      browser.hidden = false;
      list.scrollTop = offset;
      origin.focus({ preventScroll:true });
    });
    back.classList.add('workspace-back');
    $('#sheet-title').textContent = file.name;
    $('.sheet-head').prepend(back);
    back.focus({ preventScroll:true });
    dialog.addEventListener('cancel',event => {
      event.preventDefault();
      back.click();
    }, { signal });
    dialog.addEventListener('close',() => controller.abort(),{ signal });
    signal.addEventListener('abort',() => { back.remove(); view.remove(); });

    const photo = file.kind === 'photo';
    const limit = photo ? imageLimit : textLimit;
    if (!file.size) return content.append(notice('file','空文件'));
    if (!photo && file.kind !== 'code' && file.kind !== 'textFile') {
      return content.append(notice(file.kind,'此格式请下载后查看'));
    }
    if (file.size > limit) return content.append(notice(file.kind,'超过 ' + sizeLabel(limit) + '，请下载查看'));
    content.append(el('span','spinner'));
    try {
      const blob = await readPreview(link.href,limit,signal);
      if (signal.aborted) return;
      if (photo) {
        const type = imageTypes[file.name.split('.').pop().toLowerCase()];
        const image = el('img');
        image.alt = file.name;
        const url = URL.createObjectURL(blob.slice(0,blob.size,'image/' + type));
        signal.addEventListener('abort',() => URL.revokeObjectURL(url));
        image.src = url;
        await image.decode();
        content.replaceChildren(image);
        return;
      }
      const data = await blob.arrayBuffer();
      const text = new TextDecoder('utf-8',{ fatal:true }).decode(data);
      if (signal.aborted) return;
      if (text.includes('\0')) throw new Error('二进制文件请下载后查看');
      const pre = el('pre','',text);
      const wrap = button('wrap','自动换行',() => {
        wrap.setAttribute('aria-pressed',String(pre.classList.toggle('wrapped')));
      });
      if (file.kind === 'textFile' || document.documentElement.classList.contains('wrap-code')) pre.classList.add('wrapped');
      wrap.setAttribute('aria-pressed',String(pre.classList.contains('wrapped')));
      content.replaceChildren(pre);
      actions.append(copy('复制内容',text),wrap);
    } catch (error) {
      if (signal.aborted) return;
      const message = error.name === 'Error' ? error.message : '无法预览，请下载查看';
      content.replaceChildren(notice('error',message));
    }
  }

  function row(file) {
    const item = el('div','workspace-row');
    const open = el('button');
    open.title = file.path;
    const marker = el('span','workspace-kind');
    marker.dataset.kind = file.kind;
    marker.append(icon(file.kind));
    const label = el('span','workspace-label',file.name);
    const folder = file.path.slice(0,-file.name.length);
    label.append(el('small','',file.info + (folder ? '  ·  ' + folder : '')));
    open.append(marker,label);
    open.onclick = () => preview(file,open);
    item.append(open,download(file));
    return item;
  }

  function render() {
    const term = input.value.trim().toLowerCase();
    const matches = term ? files.filter(file => file.path.toLowerCase().includes(term)) : files;
    const bytes = matches.reduce((sum,file) => sum + file.size,0);
    count.textContent = matches.length + ' 个文件' + (matches.length ? ' · ' + sizeLabel(bytes) : '');
    list.scrollTop = 0;
    if (!files.length) {
      const empty = notice('folder','还没有文件');
      empty.classList.add('workspace-empty');
      empty.append(el('small','','Codex 在工作区生成的文件会显示在这里。'));
      list.replaceChildren(empty);
      return;
    }
    if (!matches.length) return list.replaceChildren(notice('search','没有匹配的文件'));
    list.replaceChildren(...matches.map(file => file.row));
  }
  function sort() {
    if (select.value === 'name') files.sort((a,b) => byName.compare(a.name,b.name));
    else if (select.value === 'size') files.sort((a,b) => b.size - a.size);
    else files.sort((a,b) => b.updatedAt - a.updatedAt);
    render();
  }
  async function load() {
    input.disabled = select.disabled = refresh.disabled = true;
    count.textContent = '正在读取文件…';
    if (files.length) list.replaceChildren();
    try {
      const result = await api('files');
      if (!dialog.open || !root.isConnected) return;
      files = result.files.map(file => {
        const name = file.path.split('/').pop();
        const info = byTime.format(file.updatedAt) + '  ·  ' + sizeLabel(file.size);
        const entry = { ...file, name, info, kind:fileKind(name) };
        entry.row = row(entry);
        return entry;
      });
      sort();
      input.disabled = select.disabled = false;
    } catch {
      count.textContent = '';
      list.replaceChildren(notice('error','读取失败，请点击刷新重试'));
    } finally {
      refresh.disabled = false;
    }
  }
  select.onchange = sort;
  input.oninput = render;
  await load();
}
