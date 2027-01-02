import { reconcileChildren } from './dom-reconcile.mjs';

export function createRunningTasks({ root, el, icon, focusFallback }) {
  let focusedId;
  root.addEventListener('focusin', event => {
    focusedId = event.target.closest('.live-task')?.dataset.id;
  });
  root.addEventListener('focusout', event => {
    // A breakpoint can hide the card before the layout callback runs.
    if (event.relatedTarget || event.target.getClientRects().length) focusedId = null;
  });

  return (tasks, hidden) => {
    const focused = document.activeElement;
    const focusId = root.contains(focused) ? focused.dataset.id :
      focused === document.body ? focusedId : null;
    const previous = [...root.children];
    const cards = new Map(previous.map(card => [card.dataset.id, card]));
    root.hidden = hidden;
    const nodes = hidden ? [] : tasks.map(task => {
      let card = cards.get(task.id);
      if (!card) {
        card = el('a', 'live-task');
        card.dataset.id = task.id;
        card.href = '#/' + task.id;
        card.append(icon(task.pendingInput ? 'message' : 'pulse'), el('span'), el('small'), icon('right'));
        card.pendingInput = Boolean(task.pendingInput);
      }
      if (card.pendingInput !== Boolean(task.pendingInput)) {
        card.firstElementChild.replaceWith(icon(task.pendingInput ? 'message' : 'pulse'));
        card.pendingInput = Boolean(task.pendingInput);
      }
      const title = card.children[1];
      const status = card.children[2];
      const label = task.queue?.length ? task.queue.length + ' 条排队' : task.activity || '进行中';
      if (title.textContent !== task.title) title.textContent = task.title;
      if (status.textContent !== label) status.textContent = label;
      return card;
    });
    reconcileChildren(root, nodes);
    if (focusId && (hidden || document.activeElement !== focused)) {
      const target = nodes.find(card => card.dataset.id === focusId) ||
        nodes[Math.min(previous.findIndex(card => card.dataset.id === focusId), nodes.length - 1)];
      (target || focusFallback(focusId))?.focus({ preventScroll: true });
      if (!target) focusedId = null;
    }
    if (hidden) focusedId = null;
  };
}
