import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('sidebar preserves usable focus across responsive layouts and keyboard navigation',
  { skip: !chromePath, timeout: 90_000 }, async t => {
    const [script, styles, html] = await Promise.all([
      build({ stdin: { contents: "import { initSidebar } from './sidebar.js'; globalThis.initSidebar = initSidebar;", resolveDir: root },
        bundle: true, write: false, format: 'iife', platform: 'browser', minify: true }),
      build({ entryPoints: [root + '/shell.css'], bundle: true, write: false, loader: { '.woff2': 'dataurl' }, minify: true }),
      readFile(new URL('../index.html', import.meta.url), 'utf8'),
    ]);
    const browser = spawn(chromePath, [
      '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
      '--no-first-run', '--remote-debugging-pipe', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    t.after(() => browser.kill());
    let sequence = 0;
    let buffer = '';
    const pending = new Map();
    browser.stdio[4].on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\0')) !== -1) {
        const packet = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!packet) continue;
        const response = JSON.parse(packet);
        const request = pending.get(response.id);
        if (!request) continue;
        pending.delete(response.id);
        if (response.error) request.reject(new Error(response.error.message));
        else request.resolve(response.result);
      }
    });
    const rejectPending = error => { for (const request of pending.values()) request.reject(error); };
    browser.on('error', rejectPending);
    browser.on('exit', () => rejectPending(new Error('Headless browser exited')));
    const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
    const target = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await call('Target.activateTarget', { targetId: target.targetId });
    const evaluate = async expression => {
      const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
      return response.result.value;
    };
    const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const resize = async width => {
      await call('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId);
      await settle();
    };
    const reset = async (options = {}) => {
      await evaluate('globalThis.cleanupSidebar?.()');
      await resize(options.width ?? 761);
      await evaluate(script.outputFiles[0].text + '\n(' + mount.toString() + ')(' +
        JSON.stringify({ html, css: styles.outputFiles[0].text, ...options }) + ')');
      await settle();
    };
    const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    const click = async selector => {
      await focus(selector);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
      await settle();
    };
    const key = async (key, shift = false) => {
      const keyCode = { Tab: 9, Enter: 13, Escape: 27 }[key];
      const params = { key, code: key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers: shift ? 8 : 0 };
      await call('Input.dispatchKeyEvent', { type: 'keyDown', ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}), ...params }, sessionId);
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...params }, sessionId);
      await settle();
    };
    const expectFocus = async (selector, label) => {
      const state = await evaluate(`(() => {
        const target = document.querySelector(${JSON.stringify(selector)});
        const active = document.activeElement;
        return { same: active === target, visible: !!active.getClientRects().length &&
          getComputedStyle(active).visibility !== 'hidden' && !active.closest('[inert]'),
          actual: active.outerHTML.slice(0, 240) };
      })()`);
      assert.equal(state.same, true, `${label}: ${state.actual}`);
      assert.equal(state.visible, true, `${label}: focused control must be visible and interactive`);
    };
    const close = '#side [data-action="panel"]';
    const mobile = '#mobile-nav';
    const inbox = '.inbox-title [data-action="panel"]';
    const item = '#side [data-action="new"]';

    await t.test('closed layouts recover hidden navigation at the exact breakpoint in both directions', async () => {
      for (const entry of [close, item]) {
        await reset();
        await focus(entry);
        await resize(760);
        await expectFocus(mobile, `desktop ${entry} to mobile`);
        assert.equal(await evaluate('document.querySelector("#side").inert'), true);
      }
      await reset({ folded: true });
      await focus('#navbtn');
      await resize(760);
      await expectFocus(mobile, 'folded desktop to mobile');
      for (const home of [false, true]) {
        for (const folded of [false, true]) {
          await reset({ width: 760, home, folded });
          await focus(home ? inbox : mobile);
          await resize(761);
          await expectFocus(folded ? '#navbtn' : close, `mobile ${home ? 'inbox' : 'task'} to ${folded ? 'folded' : 'expanded'} desktop`);
          assert.equal(await evaluate('document.querySelector("#side").inert'), false);
        }
      }
      await reset({ home: true });
      await focus(item);
      await resize(760);
      await expectFocus(inbox, 'desktop sidebar to mobile inbox');
    });

    await t.test('composer and still-visible sidebar focus survive resizing', async () => {
      await reset();
      await focus('#prompt');
      for (const width of [760, 390, 760, 761, 1366]) {
        await resize(width);
        await expectFocus('#prompt', `composer at ${width}px`);
      }
      await focus(item);
      await resize(900);
      await expectFocus(item, 'sidebar resize within desktop layout');
      for (const folded of [true, false]) {
        await focus('#prompt');
        await evaluate(`document.querySelector('#app').classList.toggle('folded', ${folded})`);
        await settle();
        await expectFocus('#prompt', 'programmatic desktop fold must preserve composer');
      }
    });

    await t.test('sidebar resize handle returns focus to visible navigation when hidden', async () => {
      for (const home of [false, true]) {
        await reset({ width: 761, home });
        await focus('#resize-side');
        await resize(760);
        await expectFocus(home ? inbox : mobile, 'resize handle entering mobile layout');
      }
      await reset({ width: 1366 });
      await focus('#resize-side');
      await evaluate('document.querySelector("#app").classList.add("folded")');
      await settle();
      await expectFocus('#navbtn', 'resize handle hidden by sidebar collapse');
    });

    await t.test('open drawer transitions preserve visible focus or move to the folded desktop entry', async () => {
      for (const folded of [false, true]) {
        await reset({ width: 760, folded });
        await click(mobile);
        await focus(item);
        await resize(761);
        await expectFocus(folded ? '#navbtn' : item, `open mobile drawer to ${folded ? 'folded' : 'expanded'} desktop`);
        assert.deepEqual(await evaluate(`(() => {
          const app = document.querySelector('#app'), side = document.querySelector('#side');
          return { open: app.classList.contains('open'), mainInert: app.querySelector('main').inert,
            role: side.getAttribute('role'), modal: side.getAttribute('aria-modal') };
        })()`), { open: false, mainInert: false, role: null, modal: null });
      }
      // The controller also handles a retained open class before app-level cleanup.
      await reset({ clearOnMedia: false });
      await evaluate('document.querySelector("#app").classList.add("open")');
      await focus('#prompt');
      await resize(760);
      await expectFocus(close, 'retained open drawer entering mobile');
      assert.equal(await evaluate('document.querySelector("main").inert'), true);
    });

    await t.test('native dialog focus takes precedence over drawer and media focus management', async () => {
      await reset({ width: 760 });
      await click(mobile);
      await evaluate(`(() => {
        const input = document.createElement('input');
        input.id = 'modal-input';
        document.querySelector('#sheet').append(input);
        document.querySelector('#dialog').showModal();
        input.focus();
      })()`);
      for (const width of [761, 760]) {
        await resize(width);
        await expectFocus('#modal-input', `native dialog at ${width}px`);
      }
      await evaluate('document.querySelector("#app").classList.add("open")');
      await settle();
      await expectFocus('#modal-input', 'opening drawer behind native dialog');
      assert.deepEqual(await evaluate(`['Tab', 'Escape'].map(key => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        document.querySelector('#modal-input').dispatchEvent(event);
        return event.defaultPrevented;
      })`), [false, false], 'drawer must leave native dialog keyboard handling to the browser');
      await expectFocus('#modal-input', 'drawer keyboard guard preserves native dialog focus');
      await key('Escape');
      assert.equal(await evaluate('document.querySelector("#dialog").open'), false);
      assert.equal(await evaluate('document.querySelector("#app").classList.contains("open")'), true,
        'Escape belongs to the native dialog while it is open');
    });

    await t.test('mobile Tab wraps within the drawer and Escape restores either entry', async () => {
      for (const home of [false, true]) {
        const entry = home ? inbox : mobile;
        await reset({ width: 760, home });
        await click(entry);
        await expectFocus(close, 'opening drawer');
        assert.deepEqual(await evaluate(`(() => {
          const side = document.querySelector('#side');
          return { mainInert: document.querySelector('main').inert, sideInert: side.inert,
            role: side.getAttribute('role'), modal: side.getAttribute('aria-modal'),
            expanded: document.querySelector(${JSON.stringify(entry)}).getAttribute('aria-expanded') };
        })()`), { mainInert: true, sideInert: false, role: 'dialog', modal: 'true', expanded: 'true' });
        await focus('#side footer [data-action="settings"]');
        await key('Tab');
        await expectFocus('#side .brand', 'forward Tab wraps to first drawer item');
        await key('Tab', true);
        await expectFocus('#side footer [data-action="settings"]', 'reverse Tab wraps to last drawer item');
        await key('Escape');
        await expectFocus(entry, 'Escape restores drawer entry');
        assert.deepEqual(await evaluate(`({ open: document.querySelector('#app').classList.contains('open'),
          mainInert: document.querySelector('main').inert, sideInert: document.querySelector('#side').inert })`),
        { open: false, mainInert: false, sideInert: true });
      }
    });

    await t.test('desktop keyboard collapse and expansion retain a visible tab sequence', async () => {
      await reset();
      await focus(close);
      await key('Enter');
      await expectFocus('#navbtn', 'keyboard collapse');
      assert.equal(await evaluate('document.querySelector("#navbtn").getAttribute("aria-expanded")'), 'false');
      await key('Enter');
      await expectFocus(close, 'keyboard expansion');
      assert.equal(await evaluate('document.querySelector("#navbtn").getAttribute("aria-expanded")'), 'true');
      await key('Tab');
      await expectFocus(item, 'Tab after collapse and expansion');
    });

    await t.test('drawer opening keeps focus when sidebar transitions are enabled', async () => {
      for (const home of [false, true]) {
        await reset({ width: 1366, home, folded: true, motion: true });
        await resize(390);
        await resize(1366);
        await click('#navbtn');
        await resize(390);
        await evaluate(`Promise.all(document.querySelector('#side').getAnimations().map(animation => animation.finished))`);
        const opening = await evaluate(`(() => {
          const side = document.querySelector('#side');
          const before = getComputedStyle(side).visibility;
          document.querySelector(${JSON.stringify(home ? inbox : mobile)}).click();
          const after = getComputedStyle(side);
          return { before, visibility: after.visibility, properties: after.transitionProperty,
            durations: after.transitionDuration };
        })()`);
        assert.deepEqual(opening, { before: 'hidden', visibility: 'visible',
          properties: 'transform, visibility', durations: '0.24s, 0s' },
        'drawer controls must be visible synchronously while the opening slide remains animated');
        await settle();
        await expectFocus(close, 'animated drawer opening after a breakpoint change');
        const closing = await evaluate(`(() => {
          document.querySelector('#app').classList.remove('open');
          const style = getComputedStyle(document.querySelector('#side'));
          return { properties: style.transitionProperty, durations: style.transitionDuration };
        })()`);
        assert.deepEqual(closing, { properties: 'transform, visibility', durations: '0.24s, 0.24s' },
          'closing retains the visibility transition for the slide out');
      }
    });
    await call('Browser.close');
  });

function mount({ html, css, home = false, folded = false, clearOnMedia = true, motion = false }) {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  document.body.innerHTML = parsed.body.innerHTML;
  document.querySelectorAll('script').forEach(node => node.remove());
  const style = document.createElement('style');
  style.textContent = css;
  document.head.replaceChildren(style);
  document.documentElement.className = motion ? '' : 'no-motion';
  document.querySelector('#gate').remove();
  const app = document.querySelector('#app');
  app.hidden = false;
  app.className = [home ? 'home' : '', folded ? 'folded' : ''].join(' ');
  const mobile = matchMedia('(max-width:760px)');
  const dispose = initSidebar({ app, side: document.querySelector('#side'), main: app.querySelector('main'), mobile });
  const panel = event => {
    if (event.target.closest('[data-action="panel"]')) app.classList.toggle(mobile.matches ? 'open' : 'folded');
  };
  app.addEventListener('click', panel);
  // Match the application callback registered after initSidebar.
  if (clearOnMedia) mobile.onchange = () => app.classList.remove('open', 'writing');
  globalThis.cleanupSidebar = () => {
    mobile.onchange = null;
    app.removeEventListener('click', panel);
    dispose();
  };
}
