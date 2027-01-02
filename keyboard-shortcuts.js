const commands = [
  { id:'new', key:'o', shift:true, label:'新任务' },
  { id:'search', key:'k', label:'搜索任务' },
  { id:'find', key:'f', label:'查找当前任务', hint:'仅在任务中' },
  { id:'panel', key:'b', label:'展开或收起侧栏', hint:'桌面布局' },
  { id:'settings', key:',', label:'打开设置' },
  { id:'shortcuts', key:'/', label:'键盘快捷键' },
];

export function createKeyboardShortcuts({ app, mobile, isSignedIn, isBlocked, actions,
  openSheet, sheet, el, canFind = () => true }) {
  const navigator = app.ownerDocument.defaultView.navigator;
  const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.userAgentData?.platform || navigator.platform);
  const keys = command => [mac ? '⌘' : 'Ctrl', ...(command.shift ? [mac ? '⇧' : 'Shift'] : []), command.key.toUpperCase()].join(' + ');

  function updateHints() {
    for (const control of app.querySelectorAll('[data-shortcut]')) {
      const command = commands.find(item => item.id === control.dataset.shortcut);
      if (!command) continue;
      const available = command.id !== 'panel' || !mobile.matches;
      const hint = control.querySelector('kbd');
      if (hint) hint.textContent = keys(command);
      const title = control.dataset.shortcutTitle || command.label;
      control.title = available ? title + ' (' + keys(command) + ')' : title;
      if (available) control.setAttribute('aria-keyshortcuts',
        [mac ? 'Meta' : 'Control', ...(command.shift ? ['Shift'] : []), command.key.toUpperCase()].join('+'));
      else control.removeAttribute('aria-keyshortcuts');
    }
  }

  function open() {
    if (!isSignedIn() || isBlocked()) return false;
    openSheet('键盘快捷键');
    const list = el('dl','keyboard-shortcuts');
    list.setAttribute('aria-label','可用快捷键');
    for (const command of commands) {
      const row = el('div','keyboard-shortcut');
      const label = el('dt','',command.label);
      if (command.hint) label.append(el('small','',command.hint));
      const value = el('dd');
      value.append(el('kbd','',keys(command)));
      row.append(label,value);
      list.append(row);
    }
    sheet.append(list,el('p','note','手机和平板连接外接键盘后，也可使用相应快捷键。'));
    return true;
  }

  function handle(event) {
    if (!isSignedIn() || isBlocked() || event.defaultPrevented || event.isComposing ||
        event.keyCode === 229 || event.repeat || event.altKey || event.getModifierState?.('AltGraph') ||
        (!event.metaKey && !event.ctrlKey) || (event.metaKey && event.ctrlKey)) return false;
    const command = commands.find(item => item.key === event.key.toLowerCase() && !!item.shift === event.shiftKey);
    if (!command || (command.id === 'panel' && mobile.matches) || (command.id === 'find' && !canFind())) return false;
    const run = command.id === 'shortcuts' ? open : actions[command.id];
    if (typeof run !== 'function') return false;
    event.preventDefault();
    run();
    return true;
  }

  updateHints();
  mobile.addEventListener('change',updateHints);
  return { handle, open, dispose:() => mobile.removeEventListener('change',updateHints) };
}
