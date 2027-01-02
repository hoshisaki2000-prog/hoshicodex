// The mobile drawer shares its open class with the existing navigation actions.
export function initSidebar({ app, side, main, mobile }) {
  const document = app.ownerDocument;
  const window = document.defaultView;
  const controls = Array.from(app.querySelectorAll('[data-action="panel"]'));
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
      } else if (!visible(focused) && (side.contains(focused) || controls.includes(focused))) {
        if (mobile.matches || folded) restoreFocus();
        else focusSide();
      }
      return;
    }
    // Browsers may blur a disappearing control before the observer runs.
    // Restore only that focus; folding must leave an active composer alone.
    const hiddenFocus = !visible(focused) &&
      (folded ? side.contains(focused) : controls.includes(focused));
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
