const positive = value => Number.isFinite(value) && value > 0;

// Browser chrome, a soft keyboard and pinch zoom change different viewport
// metrics. Keep the full window at rest; only a focused editor can request the
// smaller keyboard viewport. Never subtract safe-area insets from either size.
export function measureViewport({ height, visualHeight = height, visualTop = 0,
  scale = 1, focused = false, touch = false, baselineHeight = height } = {}) {
  if (!positive(height)) return null;
  const baseline = positive(baselineHeight) ? Math.max(height, baselineHeight) : height;
  const zoomed = Number.isFinite(scale) && Math.abs(scale - 1) > .02;
  const visible = positive(visualHeight) ? Math.min(height, visualHeight) : height;
  const threshold = Math.max(120, baseline * .18);
  const keyboard = Boolean(touch && focused && !zoomed &&
    (height - visible > threshold || baseline - height > threshold));
  const viewHeight = keyboard ? visible : height;
  const top = keyboard && Number.isFinite(visualTop)
    ? Math.max(0, Math.min(visualTop, height - viewHeight)) : 0;
  return { layoutHeight: height, height: viewHeight, top, keyboard, zoomed };
}

function editable(element) {
  if (!element || element.disabled || element.readOnly) return false;
  if (element.isContentEditable) return true;
  if (element.tagName === 'TEXTAREA') return true;
  return element.tagName === 'INPUT' &&
    ['text', 'search', 'email', 'tel', 'url', 'password', 'number'].includes(element.type || 'text');
}

export function watchViewport({ win = window, doc = win.document,
  beforeChange = () => {}, onChange = () => {} } = {}) {
  const root = doc.documentElement;
  const visual = win.visualViewport;
  const coarse = win.matchMedia?.('(pointer: coarse)');
  const standalone = win.matchMedia?.('(display-mode: standalone)');
  const dynamic = Boolean(win.CSS?.supports?.('height', '100dvh'));
  const probe = dynamic ? doc.createElement?.('div') : undefined;
  const bounds = dynamic ? doc.createElement?.('div') : undefined;
  if (probe) {
    // Measure the browser's own live layout, not the shell: its height may
    // already be overridden for the keyboard. Safari can report innerHeight
    // late during toolbar, keyboard or standalone transitions.
    probe.style.cssText = 'position:fixed;inset:0 auto auto 0;width:0;height:100dvh;visibility:hidden;pointer-events:none';
    probe.setAttribute('aria-hidden', 'true');
    (doc.body || root).append(probe);
  }
  if (bounds) {
    // Installed iPhone apps can retain a toolbar-sized deduction in 100dvh.
    // Use the same fixed containing block as the sheets to recover that space.
    bounds.style.cssText = 'position:fixed;inset:0;width:0;visibility:hidden;pointer-events:none';
    bounds.setAttribute('aria-hidden', 'true');
    (doc.body || root).append(bounds);
  }
  const listeners = [];
  const timers = new Set();
  let baseline = 0;
  let width = 0;
  let previous;
  let previousDynamic;
  let frame;
  let frameTimeout;
  let disposed = false;

  function applyLayout(next, useDynamic = dynamic) {
    if (useDynamic) {
      root.style.removeProperty('--layout-height');
      root.style.removeProperty('--view-height');
      root.style.removeProperty('--view-top');
    } else if (next) {
      root.style.setProperty('--layout-height', next.layoutHeight + 'px');
      root.style.setProperty('--view-height', next.height + 'px');
      root.style.setProperty('--view-top', next.top + 'px');
    }
    root.classList.toggle('keyboard', Boolean(next?.keyboard));
  }

  function update() {
    if (disposed) return;
    const cssHeight = probe?.getBoundingClientRect().height;
    const installed = standalone?.matches || win.navigator?.standalone === true;
    const zoomed = Number.isFinite(visual?.scale) && Math.abs(visual.scale - 1) > .02;
    const samples = [cssHeight, win.innerHeight, root.clientHeight, visual?.height];
    const height = installed
      ? Math.max(0, ...[cssHeight, win.innerHeight, root.clientHeight,
        bounds?.getBoundingClientRect().height, zoomed ? undefined : visual?.height].filter(positive))
      : samples.find(positive);
    if (!height) return;
    const nextWidth = win.innerWidth;
    if (positive(nextWidth) && width && Math.abs(nextWidth - width) > 40) baseline = 0;
    if (positive(nextWidth)) width = nextWidth;
    baseline = Math.max(baseline, height);
    const next = measureViewport({ height, baselineHeight: baseline,
      visualHeight: visual?.height, visualTop: visual?.offsetTop, scale: visual?.scale,
      focused: editable(doc.activeElement), touch: win.navigator?.maxTouchPoints > 0 || coarse?.matches,
    });
    const useDynamic = dynamic && !next.keyboard &&
      (!installed || !positive(cssHeight) || height <= cssHeight + 1);
    // iOS may independently scroll the root to reveal a focused control, even
    // with overflow:hidden. That scroll must not be added to visualViewport's
    // keyboard offset. Keep scrolling inside the conversation/editor/sheets.
    // This also runs for unchanged dimensions: a late focus scroll does not
    // necessarily trigger another viewport resize.
    const scroller = doc.scrollingElement || root;
    if (!next.zoomed && (win.navigator?.maxTouchPoints > 0 || coarse?.matches) &&
      (win.scrollX || win.scrollY || scroller.scrollTop || scroller.scrollLeft)) {
      win.scrollTo?.({ left: 0, top: 0, behavior: 'instant' });
      scroller.scrollTop = 0;
      scroller.scrollLeft = 0;
    }
    if (previous && useDynamic === previousDynamic &&
      Object.keys(next).every(key => next[key] === previous[key])) return next;
    const follow = beforeChange();
    applyLayout(next, useDynamic);
    previous = next;
    previousDynamic = useDynamic;
    onChange(next, follow);
    return next;
  }

  function schedule() {
    if (disposed || frame !== undefined) return;
    function apply() {
      if (disposed || frame === undefined) return;
      win.cancelAnimationFrame(frame);
      win.clearTimeout(frameTimeout);
      frame = frameTimeout = undefined;
      update();
    }
    frame = win.requestAnimationFrame(apply);
    // WebKit can pause animation frames during a keyboard transition. A
    // viewport event must still move the composer above the keyboard then.
    frameTimeout = win.setTimeout(apply, 80);
  }
  function settle() {
    if (disposed) return;
    schedule();
    for (const timer of timers) win.clearTimeout(timer);
    timers.clear();
    // iOS can publish its final size after focus, rotation or a BFCache restore.
    for (const delay of [50, 250, 600]) {
      const timer = win.setTimeout(() => { timers.delete(timer); schedule(); }, delay);
      timers.add(timer);
    }
  }
  function listen(target, type, callback) {
    if (!target?.addEventListener) return;
    target.addEventListener(type, callback);
    listeners.push(() => target.removeEventListener(type, callback));
  }
  listen(win, 'resize', settle);
  listen(win, 'scroll', schedule);
  listen(win, 'orientationchange', () => { baseline = 0; width = 0; settle(); });
  listen(win, 'pageshow', settle);
  listen(win, 'focus', settle);
  listen(visual, 'resize', schedule);
  listen(visual, 'scroll', schedule);
  listen(doc, 'focusin', settle);
  listen(doc, 'focusout', settle);
  listen(doc, 'visibilitychange', () => { if (!doc.hidden) settle(); });
  listen(standalone, 'change', settle);
  listen(coarse, 'change', settle);
  const observer = probe && win.ResizeObserver ? new win.ResizeObserver(schedule) : undefined;
  observer?.observe(probe);
  if (bounds) observer?.observe(bounds);
  observer?.observe(root);
  update();
  return { update, dispose() {
    disposed = true;
    for (const remove of listeners) remove();
    observer?.disconnect();
    probe?.remove();
    bounds?.remove();
    if (dynamic) applyLayout();
    for (const timer of timers) win.clearTimeout(timer);
    timers.clear();
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    if (frameTimeout !== undefined) win.clearTimeout(frameTimeout);
  } };
}
