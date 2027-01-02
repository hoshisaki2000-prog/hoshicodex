// Only traverse entries created during this login. The first back action
// must never leave the workspace for a different site.
export function initHistory(previous, next) {
  let session;
  let end;
  let historyIndex;
  function move(offset) {
    previous.disabled = next.disabled = true;
    history.go(offset);
  }
  previous.onclick = () => move(-1);
  next.onclick = () => move(1);
  function record() {
    let position = history.state?.position;
    if (!session) return;
    if (history.state?.workspace !== session) {
      position = historyIndex + 1;
      end = position;
      history.replaceState({workspace:session, position},'');
    }
    historyIndex = position;
    previous.disabled = position === 0;
    next.disabled = position === end;
  }
  function reset() {
    session = Date.now();
    historyIndex = -1;
    record();
  }
  window.addEventListener('popstate',event => {
    if (event.state?.workspace && event.state.workspace !== session) reset();
  });
  window.addEventListener('hashchange',record);
  return reset;
}

export function initSidebarSize(app, handle) {
  const min = 224;
  const maximum = () => Math.min(364, Math.floor(window.innerWidth * .31));
  const clamp = value => Math.max(min, Math.min(value, maximum()));
  let width;
  try {
    width = Number(localStorage.getItem('codex-side-width')) || 0;
    app.classList.toggle('folded', localStorage.getItem('codex-side-folded') === '1');
  } catch { /* Storage may be disabled in a private window. */ }
  function render() {
    const current = clamp(width || Math.round(window.innerWidth * .21));
    app.style.setProperty('--sidebar-width',current + 'px');
    handle.setAttribute('aria-valuemin',min);
    handle.setAttribute('aria-valuemax',Math.max(min,maximum()));
    handle.setAttribute('aria-valuenow',current);
  }
  function save() {
    try { localStorage.setItem('codex-side-width',String(width)); } catch {}
  }
  handle.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    handle.setPointerCapture(event.pointerId);
  };
  handle.onpointermove = event => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    width = clamp(event.clientX);
    render();
  };
  handle.onlostpointercapture = save;
  handle.ondblclick = () => { width = 0; render(); save(); };
  handle.onkeydown = event => {
    const step = event.key === 'ArrowLeft' ? -12 : event.key === 'ArrowRight' ? 12 : 0;
    if (!step) return;
    event.preventDefault();
    width = clamp(Number(handle.getAttribute('aria-valuenow')) + step);
    render();
    save();
  };
  window.addEventListener('resize',render);
  render();
  return () => {
    const folded = app.classList.toggle('folded');
    try { localStorage.setItem('codex-side-folded',folded ? '1' : '0'); } catch {}
  };
}

// The mobile drawer shares its open class with the existing navigation actions.
export function initSidebar({ app, side, main, mobile }) {
  const document = app.ownerDocument;
  const window = document.defaultView;
  const controls = Array.from(app.querySelectorAll('[data-action="panel"]'));
  const handles = Array.from(app.querySelectorAll('[role="separator"]'))
    .filter(element => element.getAttribute('aria-controls')?.split(/\s+/).includes(side.id));
  const original = {
    sideInert: side.inert,
    mainInert: main.inert,
    role: side.getAttribute('role'),
    modal: side.getAttribute('aria-modal'),
    hidden: side.getAttribute('aria-hidden'),
    label: side.getAttribute('aria-label'),
    tabindex: side.getAttribute('tabindex'),
  };
  let open = false;
  let wasMobile = mobile.matches;
  let folded = app.classList.contains('folded');
  let focused = document.activeElement;
  let trigger;
  let pendingTrigger;

  function attribute(element, name, value) {
    if (value === null) element.removeAttribute(name);
    else element.setAttribute(name, value);
  }
  function modalOpen() {
    return !!document.querySelector('dialog[open]');
  }
  function visible(element) {
    return !!element?.isConnected && !element.closest('[inert]') &&
      element.getClientRects().length > 0 && window.getComputedStyle(element).visibility !== 'hidden';
  }
  function sideControl(element) {
    return side.contains(element) || handles.includes(element);
  }
  function focusable() {
    return Array.from(side.querySelectorAll(
      'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable="true"]'
    )).filter(element => element.tabIndex >= 0 && !element.disabled && visible(element));
  }
  function focusSide() {
    const close = side.querySelector('button[data-action="panel"]');
    (visible(close) ? close : focusable()[0] || side).focus({ preventScroll: true });
  }
  function restoreFocus() {
    if (modalOpen()) return;
    const target = visible(trigger) ? trigger : controls.find(element => !side.contains(element) && visible(element));
    target?.focus({ preventScroll: true });
  }
  function sync() {
    const mediaChanged = mobile.matches !== wasMobile;
    wasMobile = mobile.matches;
    const next = mobile.matches && app.classList.contains('open');
    const changed = next !== open;
    const nextFolded = app.classList.contains('folded');
    const desktopChanged = !mobile.matches && nextFolded !== folded;
    folded = nextFolded;
    if (next && changed) trigger = pendingTrigger || document.activeElement;
    pendingTrigger = null;
    open = next;
    for (const control of controls) {
      control.setAttribute('aria-controls', side.id);
      control.setAttribute('aria-expanded', String(mobile.matches ? open : !app.classList.contains('folded')));
    }
    main.inert = open || original.mainInert;
    side.inert = mobile.matches ? !open : original.sideInert;
    attribute(side, 'aria-hidden', mobile.matches && !open ? 'true' : original.hidden);
    attribute(side, 'role', open ? 'dialog' : original.role);
    attribute(side, 'aria-modal', open ? 'true' : original.modal);
    attribute(side, 'aria-label', open ? original.label || '工作区菜单' : original.label);
    attribute(side, 'tabindex', open ? '-1' : original.tabindex);
    if (modalOpen()) return;
    // A breakpoint can hide navigation without changing either layout class.
    // Keep focus that still works in the new layout, including sidebar items.
    if (mediaChanged) {
      if (open) {
        if (!side.contains(document.activeElement)) focusSide();
      } else if (!visible(focused) && (sideControl(focused) || controls.includes(focused))) {
        if (mobile.matches || folded) restoreFocus();
        else focusSide();
      }
      return;
    }
    // Browsers may blur a disappearing control before the observer runs.
    // Restore only that focus; folding must leave an active composer alone.
    const hiddenFocus = !visible(focused) &&
      (folded ? sideControl(focused) : controls.includes(focused));
    if (desktopChanged && hiddenFocus) {
      if (folded) restoreFocus();
      else focusSide();
      return;
    }
    if (!changed) return;
    if (open) focusSide();
    else restoreFocus();
  }
  function keydown(event) {
    if (!open || modalOpen() || event.defaultPrevented || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      app.classList.remove('open');
      sync();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = focusable();
    const index = items.indexOf(document.activeElement);
    if (!items.length || (event.shiftKey ? index <= 0 : index < 0 || index === items.length - 1)) {
      event.preventDefault();
      (items.length ? items[event.shiftKey ? items.length - 1 : 0] : side).focus({ preventScroll: true });
    }
  }
  function focusin(event) {
    focused = event.target;
    if (open && !modalOpen() && !side.contains(event.target)) focusSide();
  }
  function click(event) {
    const control = event.target.closest?.('[data-action="panel"]');
    if (control && controls.includes(control) && !side.contains(control)) pendingTrigger = control;
  }
  const observer = new window.MutationObserver(sync);
  observer.observe(app, { attributes: true, attributeFilter: ['class'] });
  mobile.addEventListener('change', sync);
  document.addEventListener('keydown', keydown, true);
  document.addEventListener('focusin', focusin);
  document.addEventListener('click', click, true);
  sync();
  return () => {
    observer.disconnect();
    mobile.removeEventListener('change', sync);
    document.removeEventListener('keydown', keydown, true);
    document.removeEventListener('focusin', focusin);
    document.removeEventListener('click', click, true);
    main.inert = original.mainInert;
    side.inert = original.sideInert;
    for (const [key, name] of Object.entries({ role: 'role', modal: 'aria-modal', hidden: 'aria-hidden', label: 'aria-label', tabindex: 'tabindex' })) {
      attribute(side, name, original[key]);
    }
    for (const control of controls) {
      control.removeAttribute('aria-controls');
      control.removeAttribute('aria-expanded');
    }
  };
}
