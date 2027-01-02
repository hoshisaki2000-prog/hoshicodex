import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('workspace downloads and previews retain the account that opened the file browser',
  { skip: !chromePath, timeout: 30_000 }, async t => {
    const bundle = await build({
      stdin: {
        contents: "import { openFiles } from './workspace-files.js'; globalThis.openFiles = openFiles;",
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
    const response = await call('Runtime.evaluate', {
      expression: bundle.outputFiles[0].text + '\n(' + scenario.toString() + ')()',
      returnByValue: true, awaitPromise: true,
    }, sessionId);
    assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
    const result = response.result.value;
    assert.equal(result.preview, 'private-preview');
    assert.equal(result.urls.length, 3);
    for (const value of result.urls) {
      const url = new URL(value, 'https://panel.example');
      assert.equal(url.pathname, '/api/file');
      assert.equal(url.searchParams.get('path'), 'reports/年度 报告 #1.txt');
      assert.equal(url.searchParams.get('account'), 'original-account');
    }
    await call('Browser.close');
  });

async function scenario() {
  document.body.innerHTML = '<dialog id="dialog"><header class="sheet-head"><h2 id="sheet-title"></h2></header><div id="sheet"></div></dialog>';
  const $ = selector => document.querySelector(selector);
  const el = (tag, className = '', text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const urls = [];
  globalThis.fetch = async url => {
    urls.push(url);
    return new Response('private-preview');
  };
  await openFiles({
    $, el, icon: () => el('i'),
    button(name, label, click) { const node = el('button', '', label); node.onclick = click; return node; },
    async api() { return { files: [{ path: 'reports/年度 报告 #1.txt', size: 15, updatedAt: Date.now() }] }; },
    openSheet(title) { $('#sheet-title').textContent = title; $('#dialog').showModal(); },
    resourceURL: path => path + '&account=original-account',
  });
  urls.push($('.workspace-row .workspace-download').href);
  await $('.workspace-row > button').onclick();
  urls.push($('.workspace-preview .workspace-download').href);
  return { urls, preview: $('.workspace-content pre').textContent };
}
