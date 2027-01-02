import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('image attachment removal preserves keyboard continuity without moving pointer or unrelated focus',
  { skip: !chromePath, timeout: 30_000 }, async t => {
    const bundle = await build({
      stdin: {
        contents: "import { renderImageAttachments } from './compose-tools.js'; globalThis.renderImageAttachments = renderImageAttachments;",
        resolveDir: new URL('..', import.meta.url).pathname,
      },
      bundle: true, write: false, format: 'iife', platform: 'browser', minify: true,
    });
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

    await evaluate(bundle.outputFiles[0].text + '\n(' + mount.toString() + ')()');
    const reset = (names = ['one', 'two', 'three']) => evaluate(`fixtureReset(${JSON.stringify(names)})`);
    const remove = index => `document.querySelector('#images').children[${index}].lastElementChild`;
    const focus = index => evaluate(remove(index) + '.focus()');
    const key = async name => {
      const space = name === 'Space';
      const params = { key: space ? ' ' : name, code: name, windowsVirtualKeyCode: space ? 32 : 13,
        nativeVirtualKeyCode: space ? 32 : 13 };
      await call('Input.dispatchKeyEvent', { type: 'keyDown', text: space ? ' ' : '\r', ...params }, sessionId);
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...params }, sessionId);
    };
    const state = () => evaluate(`({ images: fixtureUploads.map(src => src.split('#').pop()),
      focus: document.activeElement.id || (document.activeElement.closest('#images') &&
        document.activeElement.parentElement.querySelector('img').getAttribute('src').split('#').pop()) || document.activeElement.tagName,
      draft: document.querySelector('#prompt').value,
      selection: [document.querySelector('#prompt').selectionStart,document.querySelector('#prompt').selectionEnd] })`);
    const expected = (images, focus) => ({ images, focus, draft: 'Keep image removal draft', selection: [2,9] });

    await t.test('Enter on a middle image continues at the next remove button', async () => {
      await reset();
      await focus(1);
      await key('Enter');
      assert.deepEqual(await state(), expected(['one','three'],'three'));
    });
    await t.test('Space on the last image continues at the previous remove button', async () => {
      await reset();
      await focus(2);
      await key('Space');
      assert.deepEqual(await state(), expected(['one','two'],'two'));
    });
    await t.test('removing the only image returns keyboard focus to the composer', async () => {
      await reset(['one']);
      await focus(0);
      await key('Enter');
      assert.deepEqual(await state(), expected([],'prompt'));
    });
    await t.test('repeated Enter removes images without another Tab', async () => {
      await reset();
      await focus(0);
      for (const [images,focus] of [[['two','three'],'two'],[['three'],'three'],[[],'prompt']]) {
        await key('Enter');
        assert.deepEqual(await state(), expected(images,focus));
      }
    });
    await t.test('programmatic removal preserves focus and selection in the composer', async () => {
      await reset();
      await evaluate(`document.querySelector('#prompt').focus(); ${remove(1)}.click()`);
      assert.deepEqual(await state(), expected(['one','three'],'prompt'));
    });
    await t.test('explicit blur is preserved when a remove button is invoked without focus', async () => {
      await reset();
      await focus(1);
      await evaluate(`document.activeElement.blur(); ${remove(1)}.click()`);
      assert.deepEqual(await state(), expected(['one','three'],'BODY'));
    });
    await t.test('pointer removal does not move focus to another image or the composer', async () => {
      await reset();
      await evaluate("document.querySelector('#prompt').focus()");
      const point = await evaluate(`(() => { const r = ${remove(1)}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, sessionId);
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, sessionId);
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, sessionId);
      assert.deepEqual(await state(), expected(['one','three'],'BODY'));
    });
    await call('Browser.close');
  });

function mount() {
  document.body.innerHTML = '<div id="images"></div><textarea id="prompt"></textarea>';
  const container = document.querySelector('#images');
  const input = document.querySelector('#prompt');
  const el = tag => document.createElement(tag);
  const button = (name,label,fn) => {
    const node = el('button');
    node.type = 'button';
    node.setAttribute('aria-label',label);
    node.append(el('span'));
    node.onclick = event => Promise.resolve().then(() => fn(event));
    return node;
  };
  function render() {
    renderImageAttachments({ container, uploads:fixtureUploads, input, el, button, onChange:render });
  }
  globalThis.fixtureReset = names => {
    globalThis.fixtureUploads = names.map(name => 'data:image/svg+xml,' +
      encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="navy"/></svg>') + '#' + name);
    input.value = 'Keep image removal draft';
    input.setSelectionRange(2,9);
    render();
  };
}
