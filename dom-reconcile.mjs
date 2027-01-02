// Remove obsolete siblings first. Moving a retained input, code block or
// selected paragraph can reset focus, selection and its internal scroll.
export function reconcileChildren(parent, nodes) {
  const retained = new Set(nodes);
  for (const child of [...parent.childNodes]) {
    if (!retained.has(child)) child.remove();
  }
  let cursor = parent.firstChild;
  for (const node of nodes) {
    if (node !== cursor) parent.insertBefore(node, cursor);
    cursor = node.nextSibling;
  }
}
