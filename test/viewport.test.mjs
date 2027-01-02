import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureViewport, watchViewport } from '../viewport.js';

function measurement(overrides = {}) {
  return measureViewport({ height: 844, visualHeight: 844, baselineHeight: 844,
    focused: false, touch: true, ...overrides });
}

function expectBox(actual, { height, top = 0, keyboard = false, layoutHeight = 844, zoomed = false }) {
  assert.ok(actual);
  assert.equal(actual.layoutHeight, layoutHeight);
  assert.equal(actual.height, height);
  assert.equal(actual.top, top);
  assert.equal(actual.keyboard, keyboard);
  assert.equal(actual.zoomed, zoomed);
}

test('idle mobile viewport fills the layout despite a stale smaller visual viewport', () => {
  expectBox(measurement({ visualHeight: 784 }), { height: 844 });
  expectBox(measurement({ visualHeight: 500, visualTop: 120 }), { height: 844 });
});

test('touch keyboard uses the visible height and clamps Safari scroll offsets', () => {
  expectBox(measurement({ focused: true, visualHeight: 500, visualTop: 40 }),
    { height: 500, top: 40, keyboard: true });
  expectBox(measurement({ focused: true, visualHeight: 500, visualTop: 999 }),
    { height: 500, top: 344, keyboard: true });
  expectBox(measurement({ focused: true, visualHeight: 500, visualTop: -25 }),
    { height: 500, keyboard: true });
});

test('Android resizing both viewports still detects keyboard from the open-screen baseline', () => {
  expectBox(measurement({ focused: true, height: 500, visualHeight: 500 }),
    { layoutHeight: 500, height: 500, keyboard: true });
});

test('hardware keyboards, small toolbar differences and desktop windows do not trigger keyboard layout', () => {
  expectBox(measurement({ focused: true }), { height: 844 });
  expectBox(measurement({ focused: true, visualHeight: 764 }), { height: 844 });
  expectBox(measurement({ focused: true, touch: false, visualHeight: 500 }), { height: 844 });
});

test('pinch zoom preserves browser magnification instead of resizing or translating the app', () => {
  expectBox(measurement({ focused: true, visualHeight: 400, visualTop: 90, scale: 1.5 }),
    { height: 844, zoomed: true });
  expectBox(measurement({ focused: true, visualHeight: 500, visualTop: 50, scale: .8 }),
    { height: 844, zoomed: true });
});

test('invalid layout metrics never produce a zero or nonfinite app height', () => {
  for (const height of [0, -1, NaN, Infinity, undefined, null]) {
    assert.equal(measureViewport({ height }), null);
  }
  const noVisualViewport = measureViewport({ height: 812 });
  expectBox(noVisualViewport, { height: 812, layoutHeight: 812 });
});

class Target {
  listeners = new Map();
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  emit(type) {
    for (const listener of [...(this.listeners.get(type) || [])]) listener({ type, target: this });
  }
}

function fixture({ dynamic = false, installed = false, legacyInstalled = false } = {}) {
  const root = { clientHeight: 844, style: { values: new Map(),
    setProperty(name, value) { this.values.set(name, value); },
    getPropertyValue(name) { return this.values.get(name) || ''; },
    removeProperty(name) { this.values.delete(name); },
  }, classList: { values: new Set(),
    toggle(name, enabled) { if (enabled) this.values.add(name); else this.values.delete(name); },
    contains(name) { return this.values.has(name); },
    remove(name) { this.values.delete(name); },
  } };
  const doc = Object.assign(new Target(), { documentElement: root, scrollingElement: root,
    activeElement: null, visibilityState: 'visible', hidden: false });
  const visualViewport = Object.assign(new Target(), { height: 844, width: 390, offsetTop: 0, scale: 1 });
  const frames = new Map(), timers = new Map();
  let next = 0;
  const display = Object.assign(new Target(), { matches: installed });
  const win = Object.assign(new Target(), { document: doc, visualViewport, innerWidth: 390, innerHeight: 844,
    scrollX: 0, scrollY: 0,
    scrollTo({ left, top }) { this.scrollX = left; this.scrollY = top; root.scrollTop = top; root.scrollLeft = left; },
    navigator: { maxTouchPoints: 5, standalone: legacyInstalled },
    matchMedia: query => query.includes('standalone') ? display
      : ({ matches: query.includes('coarse'), addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame(callback) { const id = ++next; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(callback) { const id = ++next; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  const css = { height: 844, boundsHeight: 844, children: new Set(), observer: null };
  if (dynamic) {
    win.CSS = { supports: (property, value) => property === 'height' && value === '100dvh' };
    win.ResizeObserver = class {
      constructor(notify) { this.notify = notify; }
      observe(node) { assert.ok(node === root || css.children.has(node)); css.observer = this.notify; }
      disconnect() { css.observer = null; }
    };
    doc.body = { append: element => css.children.add(element) };
    doc.createElement = () => ({ style: {}, setAttribute() {},
      getBoundingClientRect() { return { height: /height:\s*100dvh/.test(this.style.cssText)
        ? css.height : css.boundsHeight }; }, remove() { css.children.delete(this); } });
  }
  function flush() {
    for (let i = 0; frames.size && i < 20; i++) {
      const callbacks = [...frames.values()]; frames.clear();
      for (const callback of callbacks) callback();
    }
    assert.equal(frames.size, 0, 'viewport updates must settle');
  }
  const input = (extra = {}) => ({ tagName: 'TEXTAREA', type: 'textarea', disabled: false, readOnly: false,
    isContentEditable: false, matches: () => false, closest: () => null, ...extra });
  return { win, doc, root, visualViewport, frames, timers, flush, input, css, display,
    height: () => root.style.getPropertyValue('--view-height'),
    layout: () => root.style.getPropertyValue('--layout-height'),
    top: () => root.style.getPropertyValue('--view-top'),
    keyboard: () => root.classList.contains('keyboard'),
  };
}

test('dynamic CSS remains in control at rest even when Safari reports a stale smaller window', t => {
  const f = fixture({ dynamic: true });
  f.win.innerHeight = f.root.clientHeight = f.visualViewport.height = 784;
  const changes = [];
  const viewport = watchViewport({ win: f.win, doc: f.doc, onChange(view) { changes.push(view); } });
  t.after(() => viewport.dispose());
  const cssControlsSize = () => assert.deepEqual([f.layout(), f.height(), f.top(), f.keyboard()], ['', '', '', false]);
  cssControlsSize();
  expectBox(changes.at(-1), { height: 844 });
  // Toolbar geometry can change in CSS before any JS window resize arrives.
  f.css.height = 812;
  f.css.observer(); f.flush();
  cssControlsSize();
  expectBox(changes.at(-1), { layoutHeight: 812, height: 812 });
  f.win.emit('pageshow'); f.flush();
  cssControlsSize();
});

test('installed iPhone fills fixed viewport bounds when CSS and every JavaScript height are short', t => {
  const f = fixture({ dynamic: true, installed: true });
  f.css.height = f.win.innerHeight = f.root.clientHeight = f.visualViewport.height = 786;
  const changes = [];
  const viewport = watchViewport({ win: f.win, doc: f.doc, onChange(view) { changes.push(view); } });
  t.after(() => viewport.dispose());
  assert.deepEqual([f.layout(), f.height(), f.top(), f.keyboard()], ['844px', '844px', '0px', false]);
  expectBox(changes.at(-1), { height: 844 });
  // Only the fixed containing block catches up; neither dvh nor JS emits resize.
  f.css.boundsHeight = 864;
  f.css.observer(); f.flush();
  assert.equal(f.height(), '864px');
  expectBox(changes.at(-1), { height: 864, layoutHeight: 864 });
});

test('legacy navigator.standalone uses the full installed viewport', t => {
  const f = fixture({ dynamic: true, legacyInstalled: true });
  f.css.height = 786;
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  assert.equal(f.height(), '844px');
  assert.equal(f.keyboard(), false);
});

test('ordinary Safari keeps the smaller dynamic viewport while browser controls occupy the remaining space', t => {
  const f = fixture({ dynamic: true });
  f.css.height = 786;
  const changes = [];
  const viewport = watchViewport({ win: f.win, doc: f.doc, onChange(view) { changes.push(view); } });
  t.after(() => viewport.dispose());
  assert.deepEqual([f.layout(), f.height(), f.top(), f.keyboard()], ['', '', '', false]);
  expectBox(changes.at(-1), { height: 786, layoutHeight: 786 });
});

test('installed pixel fitting is cleared when CSS catches up or display mode changes at the same height', t => {
  const f = fixture({ dynamic: true, installed: true });
  f.css.height = 786;
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  assert.equal(f.height(), '844px');
  f.css.height = 844;
  f.css.observer(); f.flush();
  assert.equal(f.height(), '', 'the same measured height must still release the pixel override');
  f.css.height = 786;
  f.css.observer(); f.flush();
  assert.equal(f.height(), '844px');
  f.display.matches = false;
  f.display.emit('change'); f.flush();
  assert.equal(f.height(), '', 'returning to a browser tab restores CSS sizing');
});

test('installed short-dvh fitting preserves keyboard offsets, restores on blur and resets after rotation', t => {
  const f = fixture({ dynamic: true, installed: true });
  f.css.height = 786;
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  f.doc.activeElement = f.input();
  f.visualViewport.height = 500;
  f.visualViewport.offsetTop = 40;
  f.doc.emit('focusin'); f.visualViewport.emit('resize'); f.flush();
  assert.deepEqual([f.layout(), f.height(), f.top(), f.keyboard()], ['844px', '500px', '40px', true]);
  f.doc.activeElement = null;
  f.doc.emit('focusout'); f.flush();
  assert.deepEqual([f.layout(), f.height(), f.top(), f.keyboard()], ['844px', '844px', '0px', false]);
  f.win.innerWidth = 844;
  f.win.innerHeight = f.root.clientHeight = f.visualViewport.height = f.css.boundsHeight = 390;
  f.css.height = 350;
  f.visualViewport.offsetTop = 0;
  f.win.emit('orientationchange'); f.flush();
  assert.deepEqual([f.layout(), f.height(), f.top(), f.keyboard()], ['390px', '390px', '0px', false]);
});

test('installed pinch zoom never enlarges the app to the magnified visual viewport report', t => {
  const f = fixture({ dynamic: true, installed: true });
  f.css.height = 786;
  f.visualViewport.height = 1055;
  f.visualViewport.scale = .8;
  const changes = [];
  const viewport = watchViewport({ win: f.win, doc: f.doc, onChange(view) { changes.push(view); } });
  t.after(() => viewport.dispose());
  assert.equal(f.height(), '844px');
  expectBox(changes.at(-1), { height: 844, zoomed: true });
});

test('a touch keyboard temporarily overrides dynamic CSS and blur restores CSS despite a stale keyboard sample', () => {
  const f = fixture({ dynamic: true });
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  const boxes = () => [f.layout(), f.height(), f.top(), f.keyboard()];
  f.doc.activeElement = f.input();
  f.win.innerHeight = 760;
  f.visualViewport.height = 500;
  f.visualViewport.offsetTop = 90;
  f.doc.emit('focusin'); f.visualViewport.emit('resize'); f.flush();
  assert.deepEqual(boxes(), ['844px', '500px', '90px', true]);
  f.doc.activeElement = null;
  f.doc.emit('focusout'); f.win.emit('pageshow'); f.flush();
  assert.deepEqual(boxes(), ['', '', '', false]);
  f.doc.activeElement = f.input();
  f.visualViewport.height = 844;
  f.visualViewport.offsetTop = 0;
  f.doc.emit('focusin'); f.visualViewport.emit('resize'); f.flush();
  assert.deepEqual(boxes(), ['', '', '', false]);
  viewport.dispose();
  assert.equal(f.css.children.size, 0);
  assert.equal(f.css.observer, null);
  assert.equal(f.frames.size, 0);
  assert.equal(f.timers.size, 0);
});

test('desktop editors do not apply dynamic viewport offsets from a visual viewport mismatch', t => {
  const f = fixture({ dynamic: true });
  f.win.navigator.maxTouchPoints = 0;
  f.win.matchMedia = () => ({ matches: false });
  f.doc.activeElement = f.input();
  f.visualViewport.height = 500;
  f.visualViewport.offsetTop = 90;
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  assert.deepEqual([f.layout(), f.height(), f.top(), f.keyboard()], ['', '', '', false]);
});

test('controller refreshes initial, browser-resume and keyboard-close layouts without retaining a black strip', t => {
  const f = fixture();
  f.visualViewport.height = 784;
  let updates = 0;
  const viewport = watchViewport({ win: f.win, doc: f.doc, onChange() { updates++; } });
  t.after(() => viewport.dispose());
  f.flush();
  assert.equal(f.layout(), '844px');
  assert.equal(f.height(), '844px');
  assert.equal(f.keyboard(), false);
  f.doc.activeElement = f.input();
  f.visualViewport.height = 500;
  f.doc.emit('focusin'); f.visualViewport.emit('resize'); f.flush();
  assert.equal(f.height(), '500px');
  assert.equal(f.keyboard(), true);
  f.doc.activeElement = null;
  // Safari can delay visualViewport.resize until after focusout/pageshow.
  f.doc.emit('focusout'); f.win.emit('pageshow'); f.flush();
  assert.equal(f.height(), '844px');
  assert.equal(f.top(), '0px');
  assert.equal(f.keyboard(), false);
  assert.ok(updates >= 3);
});

test('readonly controls and non-text inputs do not activate keyboard fitting', t => {
  const f = fixture();
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  f.visualViewport.height = 500;
  for (const active of [f.input({ readOnly: true }), f.input({ disabled: true }),
    f.input({ tagName: 'INPUT', type: 'checkbox' }), f.input({ tagName: 'BUTTON', type: 'button' })]) {
    f.doc.activeElement = active;
    viewport.update(); f.flush();
    assert.equal(f.keyboard(), false);
    assert.equal(f.height(), '844px');
  }
});

test('late iOS focus scrolling is corrected even without another viewport resize', t => {
  const f = fixture();
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  f.doc.activeElement = f.input();
  f.visualViewport.height = 500;
  f.visualViewport.offsetTop = 80;
  f.visualViewport.emit('resize'); f.flush();
  assert.equal(f.height(), '500px');
  assert.equal(f.top(), '80px');
  f.win.scrollY = f.root.scrollTop = 344;
  f.win.emit('scroll'); f.flush();
  assert.equal(f.win.scrollY, 0);
  assert.equal(f.root.scrollTop, 0);
  assert.equal(f.top(), '80px');
  f.doc.activeElement = null;
  f.visualViewport.height = 844;
  f.win.scrollY = f.root.scrollTop = 180;
  f.doc.emit('focusout'); f.flush();
  assert.equal(f.win.scrollY, 0);
  assert.equal(f.height(), '844px');
  assert.equal(f.top(), '0px');
});

test('root scroll correction preserves native pinch zoom panning', t => {
  const f = fixture();
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  f.visualViewport.scale = 1.5;
  f.visualViewport.height = 400;
  f.win.scrollY = f.root.scrollTop = 100;
  f.win.emit('scroll'); f.flush();
  assert.equal(f.win.scrollY, 100);
  assert.equal(f.root.scrollTop, 100);
});

test('keyboard viewport updates when WebKit pauses animation frames during its transition', t => {
  const f = fixture();
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  f.doc.activeElement = f.input();
  for (const [height, top] of [[664, 10], [514, 65], [484, 0]]) {
    f.visualViewport.height = height;
    f.visualViewport.offsetTop = top;
    f.visualViewport.emit('resize');
    // Deliberately do not deliver the requested animation frame. Real browser
    // timers still run while WebKit suspends painting for its keyboard.
    const callbacks = [...f.timers.values()]; f.timers.clear();
    for (const callback of callbacks) callback();
    assert.equal(f.height(), height + 'px');
    assert.equal(f.top(), top + 'px');
    assert.equal(f.frames.size, 0, 'timeout cancels the stale animation frame');
    assert.equal(f.keyboard(), true);
  }
});

test('controller handles resizes-content keyboards and landscape rotation without stale portrait baseline', t => {
  const f = fixture();
  const viewport = watchViewport({ win: f.win, doc: f.doc });
  t.after(() => viewport.dispose());
  f.flush();
  f.doc.activeElement = f.input();
  f.win.innerHeight = f.visualViewport.height = 500;
  f.win.emit('resize'); f.flush();
  assert.equal(f.keyboard(), true);
  assert.equal(f.height(), '500px');
  f.win.innerWidth = 844;
  f.win.innerHeight = f.visualViewport.height = 390;
  f.win.emit('orientationchange'); f.win.emit('resize'); f.flush();
  assert.equal(f.keyboard(), false);
  assert.equal(f.layout(), '390px');
  assert.equal(f.height(), '390px');
});

test('controller falls back when visualViewport is absent and disconnects all scheduled work', () => {
  const f = fixture();
  delete f.win.visualViewport;
  let changes = 0;
  const viewport = watchViewport({ win: f.win, doc: f.doc, onChange() { changes++; } });
  f.flush();
  assert.equal(f.height(), '844px');
  f.win.innerHeight = 780;
  f.win.emit('resize'); f.flush();
  assert.equal(f.height(), '780px');
  f.win.emit('pageshow');
  viewport.dispose();
  const before = changes;
  f.win.innerHeight = 640;
  for (const event of ['resize','orientationchange','pageshow','focus']) f.win.emit(event);
  for (const event of ['focusin','focusout','visibilitychange']) f.doc.emit(event);
  f.flush();
  assert.equal(changes, before);
  assert.equal(f.frames.size, 0);
  assert.equal(f.timers.size, 0);
});
