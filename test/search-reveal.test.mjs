import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('search reveals folded matches and fallback rows without opening visible summaries or unrelated disclosures',
  { skip: !chromePath, timeout: 30_000 }, async t => {
    const bundle = await build({
      stdin: {
        contents: "import { revealMessage } from './task-search.js'; globalThis.revealMessage = revealMessage;",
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
        const packet = buffer.slice(0,end);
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
    const call = (method, params = {}, sessionId) => new Promise((resolve,reject) => {
      const id = ++sequence;
      pending.set(id,{ resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
    const target = await call('Target.createTarget',{ url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget',{ targetId: target.targetId, flatten: true });
    const response = await call('Runtime.evaluate',{
      expression: bundle.outputFiles[0].text + '\n(' + scenarios.toString() + ')()',
      returnByValue: true,
    },sessionId);
    assert.equal(response.exceptionDetails,undefined,JSON.stringify(response.exceptionDetails));
    const results = response.result.value;
    for (const result of results) {
      assert.deepEqual(result.open,result.expectedOpen,result.name + ': disclosure states');
      assert.equal(result.visible,true,result.name + ': target is in the transcript viewport');
      assert.equal(result.scrolled,true,result.name + ': transcript scrolls to the result');
      assert.equal(result.focusRetained,true,result.name + ': keyboard focus is preserved');
      assert.equal(result.highlighted,true,result.name + ': result is highlighted');
    }
    t.diagnostic(`${results.length} real Chrome reveal scenarios passed, including nested content, summary hits, and unmatched row fallback.`);
    await call('Browser.close');
  });

function scenarios() {
  const results = [];
  function check(name, html, term, expectedOpen, fallback = false) {
    document.body.innerHTML = `<style>
      body { margin: 0; } #scroll { height: 300px; width: 420px; overflow: auto; }
      .spacer { height: 900px; } .text { font: 16px/1.5 sans-serif; }
    </style><button id="focus">Keep focus</button><div id="scroll"><div class="spacer"></div>
      ${html}<div class="spacer"></div></div>`;
    const control = document.querySelector('#focus');
    control.focus();
    const row = document.querySelector('#message');
    revealMessage(row,term);
    const scroll = document.querySelector('#scroll');
    const target = fallback ? row.querySelector('.text') : row.querySelector('mark.found');
    const rect = target.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    results.push({
      name, expectedOpen,
      open: Object.fromEntries([...document.querySelectorAll('details')].map(node => [node.id,node.open])),
      visible: rect.height > 0 && rect.top >= viewport.top && rect.bottom <= viewport.bottom,
      scrolled: scroll.scrollTop > 0,
      focusRetained: document.activeElement === control,
      highlighted: fallback ? row.classList.contains('message-found') : target.textContent === term,
    });
  }
  check('nested hidden reply', `<article id="message"><div class="text">
    <details id="outer"><summary>Outer</summary><details id="inner"><summary>Inner</summary><p>Hidden needle.</p></details></details>
    <details id="unrelated"><summary>Unrelated</summary><p>Other text</p></details>
    </div></article>`, 'needle', {outer:true,inner:true,unrelated:false});
  check('visible summary', `<article id="message"><div class="text">
    <details id="outer"><summary><strong>needle</strong> summary</summary><p>Hidden body</p></details>
    </div></article>`, 'needle', {outer:false});
  check('summary inside hidden ancestor', `<article id="message"><div class="text">
    <details id="outer"><summary>Outer</summary><details id="inner"><summary><em>needle</em> summary</summary><p>Hidden body</p></details></details>
    </div></article>`, 'needle', {outer:true,inner:false});
  check('non-primary summary is hidden content', `<article id="message"><div class="text">
    <details id="outer"><summary>Primary summary</summary><summary>needle secondary summary</summary><p>Body</p></details>
    </div></article>`, 'needle', {outer:true});
  check('unmatched row fallback', `<details id="ancestor"><summary>Messages</summary><article id="message"><div class="text">
    <p>Reply with no matching term.</p><details id="unrelated"><summary>Other</summary><p>Body</p></details>
    </div></article></details>`, 'missing', {ancestor:true,unrelated:false}, true);
  check('empty-query row fallback', `<details id="ancestor"><summary>Messages</summary><article id="message"><div class="text">
    <p>Reply selected from navigation.</p><details id="unrelated"><summary>Other</summary><p>Body</p></details>
    </div></article></details>`, '', {ancestor:true,unrelated:false}, true);
  return results;
}
