import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('text attachment removal preserves keyboard continuity without moving pointer or unrelated focus',
  { skip: !chromePath, timeout: 30_000 }, async t => {
    const bundle = await build({
      stdin: {
        contents: "import { createTools } from './compose-tools.js'; globalThis.createTools = createTools;",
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
    const reset = (names = ['one.txt', 'two.txt', 'three.txt']) =>
      evaluate(`fixtureTools.reset({ files: ${JSON.stringify(names.map(name => ({ name, text: name })))} })`);
    const remove = index => `document.querySelector('#documents').children[${index}].lastElementChild`;
    const focus = index => evaluate(remove(index) + '.focus()');
    const key = async name => {
      const space = name === 'Space';
      const params = { key: space ? ' ' : name, code: name, windowsVirtualKeyCode: space ? 32 : 13,
        nativeVirtualKeyCode: space ? 32 : 13 };
      await call('Input.dispatchKeyEvent', { type: 'keyDown', text: space ? ' ' : '\r', ...params }, sessionId);
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...params }, sessionId);
    };
    const state = () => evaluate(`({ files: fixtureTools.files.map(file => file.name),
      focus: document.activeElement.id || document.activeElement.getAttribute('aria-label') || document.activeElement.tagName })`);

    await t.test('Enter on a middle attachment continues at the next remove button', async () => {
      await reset();
      await focus(1);
      await key('Enter');
      assert.deepEqual(await state(), { files: ['one.txt', 'three.txt'], focus: '移除 three.txt' });
    });
    await t.test('Space on the last attachment continues at the previous remove button', async () => {
      await reset();
      await focus(2);
      await key('Space');
      assert.deepEqual(await state(), { files: ['one.txt', 'two.txt'], focus: '移除 two.txt' });
    });
    await t.test('removing the only attachment returns keyboard focus to the composer', async () => {
      await reset(['one.txt']);
      await focus(0);
      await key('Enter');
      assert.deepEqual(await state(), { files: [], focus: 'prompt' });
    });
    await t.test('repeated Enter removes adjacent attachments without another Tab', async () => {
      await reset();
      await focus(0);
      for (const focus of ['移除 two.txt', '移除 three.txt', 'prompt']) {
        await key('Enter');
        assert.equal((await state()).focus, focus);
      }
      assert.deepEqual((await state()).files, []);
    });
    await t.test('programmatic removal preserves focus in the composer', async () => {
      await reset();
      await evaluate(`document.querySelector('#prompt').focus(); ${remove(1)}.click()`);
      assert.deepEqual(await state(), { files: ['one.txt', 'three.txt'], focus: 'prompt' });
    });
    await t.test('explicit blur is preserved when a remove button is invoked without focus', async () => {
      await reset();
      await focus(1);
      await evaluate(`document.activeElement.blur(); ${remove(1)}.click()`);
      assert.deepEqual(await state(), { files: ['one.txt', 'three.txt'], focus: 'BODY' });
    });
    await t.test('pointer removal does not move focus to a different attachment or open the composer', async () => {
      await reset();
      await evaluate("document.querySelector('#prompt').focus()");
      const point = await evaluate(`(() => { const r = ${remove(1)}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, sessionId);
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, sessionId);
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, sessionId);
      assert.deepEqual(await state(), { files: ['one.txt', 'three.txt'], focus: 'BODY' });
    });
    await call('Browser.close');
  });

function mount() {
  document.body.innerHTML = `<div id="app"><div id="scroll"></div><form id="composer">
    <div id="documents"></div><textarea id="prompt"></textarea><button id="send" type="button">Send</button>
    <button id="attach" type="button">Attach</button><button id="mode-chip" type="button"></button>
    <button id="dictate" type="button"></button><input id="upload" type="file"><input id="camera" type="file">
    <input id="pick-file" type="file"></form></div><dialog id="add-menu"></dialog>
    <dialog id="dialog"><div id="sheet"></div></dialog>`;
  const $ = selector => document.querySelector(selector);
  const el = (tag, className = '', text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const icon = () => el('span');
  const button = (name, label, fn) => {
    const node = el('button');
    node.type = 'button';
    node.setAttribute('aria-label', label);
    node.append(icon(name));
    node.onclick = event => Promise.resolve().then(() => fn(event));
    return node;
  };
  globalThis.fixtureTools = createTools({ $, el, button, icon, input: $('#prompt'),
    openSheet() {}, option() {}, toast() {}, resizeInput() {}, addImages() {}, runAction() {} });
}
