// Keep the task link and its ordinary menu available for taps and keyboard users.
export function bindTaskSwipe({ root, mobile, el, icon, change }) {
  let openRow;
  let drag;
  let suppressClick;

  function settle(row, direction = 0) {
    row.classList.remove('swiping');
    row.style.removeProperty('--swipe-x');
    const [pin, archive] = row.querySelectorAll('.swipe-action');
    pin.inert = direction !== 1;
    archive.inert = direction !== -1;
    if (direction) {
      row.dataset.reveal = direction === 1 ? 'pin' : 'archive';
      openRow = row;
    } else {
      delete row.dataset.reveal;
      openRow = null;
    }
  }

  function close() {
    if (openRow) settle(openRow);
  }

  document.addEventListener('pointerdown', event => {
    suppressClick = null;
    if (!event.isPrimary) return;
    const row = event.target.closest('.swipe-row');
    if (openRow !== row) close();
    if (!row || !mobile.matches || event.pointerType === 'mouse') return;
    const width = row.querySelector('.swipe-action').offsetWidth + 8;
    const start = row.dataset.reveal === 'pin' ? width : row.dataset.reveal === 'archive' ? -width : 0;
    drag = { row, width, start, x: event.clientX, y: event.clientY, id: event.pointerId };
  }, true);

  root.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    const { row, width, start, x, y } = drag;
    const dx = event.clientX - x;
    if (!drag.active) {
      if (Math.max(Math.abs(dx), Math.abs(event.clientY - y)) < 8) return;
      if (Math.abs(dx) <= Math.abs(event.clientY - y) * 1.2) {
        drag = null;
        return;
      }
      drag.active = true;
      row.setPointerCapture(event.pointerId);
      row.classList.add('swiping');
    }
    // Let the row travel a few points past its detent with increasing resistance.
    const distance = start + dx;
    const excess = Math.abs(distance) - width;
    const offset = excess <= 0 ? distance : Math.sign(distance) * (width + 16 * excess / (64 + excess));
    row.style.setProperty('--swipe-x', offset + 'px');
  });

  function finish(event) {
    if (event.pointerId !== drag?.id) return;
    const { row, start, x, width, active } = drag;
    drag = null;
    if (!active) return;
    suppressClick = row;
    const distance = event.type === 'pointerup' ? start + event.clientX - x : start;
    settle(row, Math.abs(distance) > width * .45 ? Math.sign(distance) : 0);
  }
  root.addEventListener('pointerup', finish);
  root.addEventListener('pointercancel', finish);
  root.addEventListener('click', event => {
    const row = event.target.closest('.swipe-row');
    if (!row || !event.detail) return;
    if (row === suppressClick || (row === openRow && !event.target.closest('.swipe-action'))) {
      event.preventDefault();
      event.stopPropagation();
      if (row !== suppressClick) close();
    }
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') close();
  });
  document.addEventListener('scroll', close, { capture: true, passive: true });
  mobile.addEventListener('change', close);

  return function decorate(row, item) {
    row.classList.add('swipe-row');
    function addAction(key, name, label) {
      const button = el('button', 'swipe-action swipe-' + key);
      button.type = 'button';
      button.inert = true;
      button.append(icon(name), label);
      button.onclick = async () => {
        close();
        await change(item, { [key]: !item[key] });
      };
      row.append(button);
    }
    addAction('pinned', item.pinned ? 'unpin' : 'pin', item.pinned ? '取消置顶' : '置顶');
    addAction('archived', item.archived ? 'restore' : 'archive', item.archived ? '恢复' : '归档');
  };
}
