function excerpt(text, offset, length) {
  const start = Math.max(0,offset - 28);
  const end = offset + length + 84;
  return (start ? '…' : '') + text.slice(start,end) + (end < text.length ? '…' : '');
}

function highlight(node, text, term) {
  const offset = term ? text.toLowerCase().indexOf(term.toLowerCase()) : -1;
  if (offset < 0) {
    node.textContent = text;
    return;
  }
  const mark = document.createElement('mark');
  mark.textContent = text.slice(offset,offset + term.length);
  node.append(text.slice(0,offset),mark,text.slice(offset + term.length));
}

// Keep the full transcript out of search results. The active thread is
// already in memory, so a local search can also show every matching turn.
export async function withinThread(messages, term, chat, {
  current = () => true,
  yieldTask = () => new Promise(resolve => setTimeout(resolve,0)),
} = {}) {
  const results = [];
  const query = term.toLowerCase();
  for (let index = messages.length - 1; index >= 0; index--) {
    // Yield between bounded batches so typing and dismissal can cancel a long scan.
    if ((messages.length - 1 - index) % 80 === 0) {
      if (!current()) return null;
      if (index !== messages.length - 1) await yieldTask();
      if (!current()) return null;
    }
    const message = messages[index];
    if (!term && message.role !== 'user') continue;
    const text = message.text || message.files?.[0]?.name || (message.images?.length ? '图片' : '');
    if (!text) continue;
    const at = query ? text.toLowerCase().indexOf(query) : 0;
    if (at < 0) continue;
    results.push({
      id:chat.id, messageId:message.id, role:message.role, time:message.createdAt,
      snippet:excerpt(text,at,term.length),
    });
  }
  return current() ? results : null;
}

export function openSearch({ scope, chat, chats, messages, api, el, icon, button, openSheet, field,
  sheet, dialog, fillList, select, timeLabel, newTask }) {
  const local = scope === 'thread';
  const archived = scope === 'archived';
  const switching = scope === 'switch';
  const titles = { thread:'对话导航', archived:'已归档', switch:'切换任务', all:'搜索任务' };
  openSheet(titles[scope]);
  const input = field('search',local ? '查找本次对话中的消息' : '搜索任务标题或消息内容','',!switching);
  input.maxLength = 200;
  input.autocomplete = 'off';
  input.enterKeyHint = 'search';
  const clear = button('x','清除搜索',() => {
    input.value = '';
    input.focus();
    update(true);
  });
  const bar = input.parentElement;
  bar.classList.add('search-bar');
  bar.append(clear);
  const list = el('div','list search-results');
  sheet.append(list);
  if (switching) {
    const create = button('write','新任务',newTask);
    create.className = 'switch-new';
    create.append('新任务');
    sheet.insertBefore(create,list);
  }

  const byId = new Map(chats.map(item => [item.id,item]));
  let version = 0;
  let timer;
  const rowSelector = '.search-hit, .task a, .search-more';
  function display(matches, term) {
    list.replaceChildren();
    list.removeAttribute('aria-busy');
    if (local && !term && matches.length) list.append(el('h3','','我的提问'));
    let offset = 0;
    let more;
    function appendBatch() {
      const focusNext = document.activeElement === more;
      more?.remove();
      const batch = document.createDocumentFragment();
      const end = Math.min(offset + 50,matches.length);
      let first;
      for (; offset < end; offset++) {
        const match = matches[offset];
        const item = local ? chat : byId.get(match.id);
        if (!item) continue;
        const hit = el('button','search-hit');
        const label = el('span','hit-body');
        const name = el('span','hit-title');
        const role = match.role === 'user' ? '你' : 'Codex';
        highlight(name,local ? role : item.title,term);
        label.append(name);
        if (match.snippet) {
          const snippet = el('span','hit-excerpt');
          const plain = match.snippet.replace(/\*\*([^*\n]+)\*\*/g,'$1').replace(/`([^`\n]+)`/g,'$1');
          highlight(snippet,plain.toLowerCase().includes(term.toLowerCase()) ? plain : match.snippet,term);
          label.append(snippet);
        }
        const shape = local ? (match.role === 'user' ? 'message' : 'terminal') : (item.archived ? 'archive' : 'message');
        hit.append(icon(shape),label,el('time','',timeLabel(match.time ?? item.updatedAt)));
        hit.onclick = () => select(match,term);
        batch.append(hit);
        first ||= hit;
      }
      list.append(batch);
      if (offset < matches.length) {
        const label = '继续查看（还有 ' + (matches.length - offset) + ' 条）';
        more = button('down',label,appendBatch);
        more.className = 'option search-more';
        more.append(el('span','',label));
        list.append(more);
      }
      if (focusNext) first?.focus();
    }
    appendBatch();
    if (!list.childElementCount) list.append(el('p','empty',term ? '没有匹配的消息或任务' : '暂无消息'));
  }

  function update(immediate = false) {
    const term = input.value.trim();
    const current = ++version;
    clearTimeout(timer);
    sheet.scrollTop = 0;
    clear.hidden = !input.value;
    const currentSearch = () => current === version && term === input.value.trim() && dialog.open && list.isConnected;
    if (local) {
      list.setAttribute('aria-busy','true');
      list.replaceChildren(el('div','search-loading','正在查找…'));
      timer = setTimeout(async () => {
        if (!currentSearch()) return;
        const matches = await withinThread(messages,term,chat,{current:currentSearch});
        if (matches && currentSearch()) display(matches,term);
      },immediate ? 0 : 120);
      return;
    }
    if (!term) {
      list.removeAttribute('aria-busy');
      const recent = chats.filter(item => switching ? !item.archived : !archived || item.archived);
      fillList(list,recent,archived ? '还没有归档任务' : '还没有任务');
      return;
    }
    list.setAttribute('aria-busy','true');
    list.replaceChildren(el('div','search-loading','正在查找…'));
    timer = setTimeout(async () => {
      if (!currentSearch()) return;
      try {
        const params = new URLSearchParams({ q:term });
        if (archived) params.set('archived','1');
        const { results } = await api('chats/search?' + params);
        if (currentSearch()) display(results,term);
      } catch {
        if (currentSearch()) {
          list.removeAttribute('aria-busy');
          list.replaceChildren(button('retry','重新搜索',() => update(true)),'搜索失败，请重试');
        }
      }
    },immediate ? 0 : 180);
  }
  input.oninput = event => {
    if (!event.isComposing) update();
  };
  input.addEventListener('compositionend',() => update());
  input.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    const first = list.querySelector(rowSelector);
    if (event.key === 'Enter' && first) {
      event.preventDefault();
      first.click();
    }
    if (event.key === 'ArrowDown' && first) {
      event.preventDefault();
      first.focus();
    }
  };
  list.onkeydown = event => {
    if (!['ArrowUp','ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const rows = [...list.querySelectorAll(rowSelector)];
    const next = rows.indexOf(event.target) + (event.key === 'ArrowUp' ? -1 : 1);
    (next < 0 ? input : rows[next])?.focus();
  };
  update(true);
}

export function revealMessage(row, term) {
  const content = row.querySelector(':scope > .text, :scope > .bubble') || row;
  let target = content;
  if (term) {
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.parentElement.closest('.code-head')) continue;
      const start = node.data.toLowerCase().indexOf(term.toLowerCase());
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node,start);
      range.setEnd(node,Math.min(node.length,start + term.length));
      target = document.createElement('mark');
      target.className = 'found';
      range.surroundContents(target);
      setTimeout(() => target.replaceWith(...target.childNodes),4200);
      break;
    }
  }
  // A match can live inside folded Markdown disclosures. Their first summary
  // stays visible while folded, so only reveal ancestors hiding the target.
  for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.tagName === 'DETAILS' && !ancestor.querySelector(':scope > summary')?.contains(target)) {
      ancestor.open = true;
    }
  }
  target.scrollIntoView({block:target === content ? 'start' : 'center',inline:'nearest'});
  if (target === content) {
    row.classList.add('message-found');
    setTimeout(() => row.classList.remove('message-found'),1500);
  }
}
