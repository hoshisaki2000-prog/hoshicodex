import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('review details retain usable focus when entering items, returning and resizing',
  { skip: !chromePath, timeout: 90_000 }, async t => {
    const [script, styles, html] = await Promise.all([
      build({ stdin: { contents: "import { createDetails } from './details.js'; globalThis.createDetails = createDetails;", resolveDir: root },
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
    const reset = async width => {
      await resize(width);
      await evaluate(script.outputFiles[0].text + '\n(' + mount.toString() + ')(' + JSON.stringify({ html, css: styles.outputFiles[0].text }) + ')');
      await settle();
    };
    const click = selector => evaluate(`(() => { const target = document.querySelector(${JSON.stringify(selector)}); target.focus(); target.click(); })()`);
    const expectFocus = async (selector, label) => {
      const state = await evaluate(`(() => {
        const target = document.querySelector(${JSON.stringify(selector)});
        const active = document.activeElement;
        return { same: active === target, visible: !!active.getClientRects().length &&
          getComputedStyle(active).visibility !== 'hidden' && !active.closest('[inert]'), actual: active.outerHTML.slice(0, 200) };
      })()`);
      assert.equal(state.same, true, `${label}: ${state.actual}`);
      assert.equal(state.visible, true, `${label}: target must remain visible`);
    };

    await t.test('desktop and mobile item navigation returns to the selected file or agent', async () => {
      for (const width of [1366, 390]) {
        await reset(width);
        for (const [tab, selector] of [['changes', '.turn-file'], ['agents', '.turn-agent']]) {
          await evaluate(`fixtureDetails.open([fixtureMessage],${JSON.stringify(tab)})`);
          const container = width >= 1150 ? '#review-body ' : '#sheet ';
          await click(container + selector + ':last-child');
          await expectFocus(container + '.turn-back', `enter ${tab} at ${width}px`);
          await click(container + '.turn-back');
          await expectFocus(container + selector + ':last-child', `return to selected ${tab} at ${width}px`);
          await evaluate('fixtureDetails.closeReview(); document.querySelector("#dialog").close()');
          await settle();
        }
      }
    });

    await t.test('returning after removal of the selected item focuses its category', async () => {
      await reset(1366);
      await evaluate('fixtureDetails.open([fixtureMessage],"changes")');
      await click('#review-body .turn-file:last-child');
      await evaluate('fixtureMessage=structuredClone(fixtureMessage);fixtureMessage.details.changes.pop();fixtureDetails.sync(fixtureMessage)');
      await click('#review-body .turn-back');
      await expectFocus('#turn-tab-changes', 'removed file falls back to its category');
    });

    await t.test('shrinking from desktop restores focus to the visible mobile activity button', async () => {
      await reset(1366);
      await evaluate('document.querySelector("#review-changes").hidden=false;document.querySelector("#review-changes").focus();fixtureDetails.open([fixtureMessage],"changes")');
      await evaluate('document.querySelector("#turn-tab-changes").focus()');
      await resize(390);
      assert.equal(await evaluate('document.querySelector("#review").hidden'), true);
      await expectFocus('#live', 'hidden desktop trigger falls back to the mobile activity button');
    });
    await call('Browser.close');
  });

function mount({ html, css }) {
  document.documentElement.innerHTML = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  document.documentElement.classList.add('no-motion');
  document.head.append(Object.assign(document.createElement('style'), { textContent: css }));
  document.querySelector('#app').hidden = false;
  document.querySelector('#welcome').hidden = true;
  document.querySelector('#messages').hidden = false;
  document.querySelector('#live').disabled = false;
  const $ = selector => document.querySelector(selector);
  const el = (tag, className = '', text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  globalThis.fixtureMessage = {
    id: 'message', role: 'assistant', status: 'done', createdAt: Date.now() - 5000,
    details: { endedAt: Date.now(), activity: [],
      changes: ['a.js', 'b.js'].map(path => ({ path, kind: 'update', added: 1, removed: 1, diff: '@@ -1 +1 @@\n-old\n+new' })),
      agents: ['alpha', 'beta'].map(id => ({ id, name: id, task: 'Check interactions', result: 'Done', status: 'completed', updatedAt: Date.now() })),
    },
  };
  globalThis.fixtureDetails = createDetails({ $, el, icon: () => el('i'),
    button(name, label, fn) { const b = el('button', '', label); b.onclick = fn; return b; },
    openSheet(title) { $('#sheet').replaceChildren(); $('#sheet-title').textContent = title; if (!$('#dialog').open) $('#dialog').showModal(); },
    markdown: text => el('p', '', text),
  });
}
