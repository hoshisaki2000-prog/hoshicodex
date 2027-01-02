import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(path => path && existsSync(path));

test('uncertain sends retain drafts and retry one accepted task; resource links retain their account',
  { skip: !chromePath, timeout: 90_000 }, async t => {
    const [html, bundle] = await Promise.all([
      readFile(new URL('../index.html', import.meta.url), 'utf8'),
      build({ absWorkingDir: root, entryPoints: { app: 'app.js', style: 'shell.css' }, outdir: 'dist',
        bundle: true, write: false, format: 'esm', loader: { '.woff2': 'dataurl' } }),
    ]);
    const assets = new Map(bundle.outputFiles.map(file => ['/' + file.path.split('/').pop(), file.contents]));
    const chatId = '11111111-1111-4111-8111-111111111111';
    const account = 'send-recovery-account';
    let failure;
    let requests;
    let accepted;
    let displayed;
    let followUp = false;
    const chat = () => ({ id: chatId, title: 'Accepted once', running: false, queue: [], updatedAt: 1000 });
    const server = createServer(async (request, response) => {
      const { pathname } = new URL(request.url, 'http://localhost');
      const json = data => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      if (pathname === '/') return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      if (assets.has(pathname)) return response.writeHead(200, {
        'Content-Type': pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      }).end(assets.get(pathname));
      if (pathname === '/api/me') return json({ authenticated: true, configured: true,
        user: { id: account, username: 'test', role: 'member' } });
      if (pathname === '/api/providers') return json({ providers: [{ id: 'test', name: 'Test', model: 'test',
        baseUrl: 'https://example.com/v1' }], activeId: 'test' });
      if (pathname === '/api/preferences') return json({ effort: 'medium', runtime: { mode: 'custom' } });
      if (pathname === '/api/chats') return json({ chats: displayed ? [chat()] : [] });
      if (pathname === '/api/dot') return json({ messages: [], more: false });
      if (pathname === '/api/dot/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('event: heartbeat\ndata: {}\n\n');
        return;
      }
      if (pathname === '/api/send') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const data = JSON.parse(body);
        requests.push(data);
        accepted.add(data.requestId);
        if (requests.length === 1) {
          if (failure === 'html') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Proxy page</h1>');
          if (failure === 'empty') return json({});
          if (failure === 'null') return json(null);
          if (failure === 'gateway') return response.writeHead(502, { 'Content-Type': 'text/html' }).end('<h1>Bad gateway</h1>');
        }
        displayed = true;
        return json({ id: chatId });
      }
      if (pathname === '/api/chats/' + chatId && followUp && requests.length < 2) {
        return json({ chat: chat(), messages: [
          { id: 'prompt', role: 'user', status: 'done', text: 'Choose the next task', createdAt: 1000 },
          { id: 'answer', role: 'assistant', status: 'done', text: 'What should I check?', createdAt: 1000,
            details: { endedAt: 2000, followUpChoice: { requestId: 'answer', questions: [
              { id: 'direction', header: 'Next task', question: 'What should I check?' },
            ] } } },
        ] });
      }
      if (pathname === '/api/chats/' + chatId) return json({ chat: chat(), messages: [
        { id: 'prompt', role: 'user', status: 'done', text: requests.at(-1).prompt,
          createdAt: 1000, images: ['/api/images/example.png'] },
        { id: 'answer', role: 'assistant', status: 'done', createdAt: 1000,
          text: '[Download report](/var/lib/hoshicodex/workspace/report.txt)', details: { endedAt: 2000 } },
      ] });
      response.writeHead(404).end();
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = spawn(chromePath, ['--headless', '--no-sandbox', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-pipe', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    t.after(() => browser.kill());
    let sequence = 0;
    let buffer = '';
    const pending = new Map();
    browser.stdio[4].on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\0')) !== -1;) {
        const packet = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        const entry = pending.get(packet.id);
        if (!entry) continue;
        pending.delete(packet.id);
        if (packet.error) entry.reject(new Error(packet.error.message));
        else entry.resolve(packet.result);
      }
    });
    const rejectPending = error => { for (const entry of pending.values()) entry.reject(error); };
    browser.on('error', rejectPending);
    browser.on('exit', () => rejectPending(new Error('Headless browser exited')));
    const command = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
    const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
    await command('Target.activateTarget', { targetId });
    const call = (method, params) => command(method, params, sessionId);
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const wait = condition => evaluate(`(async () => {
      for (let i = 0; i < 120; i++) {
        if (${condition}) return;
        await new Promise(resolve => setTimeout(resolve,25));
      }
      throw new Error('Missing state: ' + ${JSON.stringify(condition)});
    })()`);

    for (const mode of ['html', 'empty', 'null', 'gateway']) await t.test(mode, async () => {
      failure = mode;
      requests = [];
      accepted = new Set();
      displayed = false;
      await call('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/?case=' + mode });
      await wait("document.querySelector('#app.home:not([hidden])') && document.querySelector('#active-name').textContent");
      await evaluate(`(() => {
        const input = document.querySelector('#prompt');
        input.value = 'Keep this task draft'; input.dispatchEvent(new Event('input'));
        document.querySelector('#composer').requestSubmit();
      })()`);
      await wait("!document.querySelector('#toast').hidden && !document.querySelector('#send').disabled");
      assert.equal(await evaluate("document.querySelector('#prompt').value"), 'Keep this task draft');
      assert.equal(await evaluate('location.hash'), '');
      assert.equal(requests.length, 1, 'uncertain sends are not automatically retried');
      await evaluate("document.querySelector('#composer').requestSubmit()");
      await wait("document.querySelector('#messages .text a[download]')");
      assert.equal(await evaluate('location.hash'), '#/' + chatId);
      assert.equal(await evaluate("document.querySelector('#prompt').value"), '');
      assert.equal(requests.length, 2);
      assert.equal(requests[0].requestId, requests[1].requestId, 'deliberate retry reuses its idempotency key');
      assert.equal(accepted.size, 1, 'only one accepted task is created');
      const links = await evaluate(`({ image:document.querySelector('#messages .attachments img').getAttribute('src'),
        report:document.querySelector('#messages .text a').getAttribute('href') })`);
      assert.equal(new URL(links.image, 'https://panel.example').searchParams.get('account'), account);
      const report = new URL(links.report, 'https://panel.example');
      assert.equal(report.searchParams.get('path'), 'report.txt');
      assert.equal(report.searchParams.get('account'), account);
    });
    await t.test('unconfirmed choice answers remain editable and retry the same send', async () => {
      failure = 'empty';
      followUp = true;
      requests = [];
      accepted = new Set();
      displayed = true;
      await call('Page.navigate', {
        url: 'http://127.0.0.1:' + server.address().port + '/?case=follow-up#/' + chatId,
      });
      await wait("document.querySelector('#messages .user-input') && document.querySelector('#active-name').textContent");
      await evaluate(`(() => {
        const composer = document.querySelector('#prompt');
        composer.value = 'Keep the separate composer draft'; composer.dispatchEvent(new Event('input'));
        const answer = document.querySelector('.user-question-answer');
        answer.value = 'Check all features'; answer.dispatchEvent(new Event('input'));
        document.querySelector('.user-input').requestSubmit();
      })()`);
      await wait("document.querySelector('.user-input')?.getAttribute('aria-busy') === 'false'");
      const state = await evaluate(`({ errorHidden:document.querySelector('.user-input-error').hidden,
        error:document.querySelector('.user-input-error').textContent,
        disabled:document.querySelector('.user-input-submit').disabled,
        answer:document.querySelector('.user-question-answer').value,
        draft:document.querySelector('#prompt').value })`);
      assert.deepEqual(state, { errorHidden:false, error:'服务器未确认任务，请检查任务状态后重试',
        disabled:false, answer:'Check all features', draft:'Keep the separate composer draft' });
      assert.equal(requests.length, 1, 'an unconfirmed answer is not automatically retried');
      await evaluate("document.querySelector('.user-input').requestSubmit()");
      await wait("document.querySelector('#messages .text a[download]')");
      assert.equal(requests.length, 2);
      assert.equal(requests[0].requestId, requests[1].requestId);
      assert.deepEqual(requests[0].answerFrom, requests[1].answerFrom);
      assert.equal(accepted.size, 1, 'retrying unchanged answers creates only one accepted turn');
      assert.equal(await evaluate("document.querySelector('#prompt').value"), 'Keep the separate composer draft');
    });
    await command('Browser.close');
  });
