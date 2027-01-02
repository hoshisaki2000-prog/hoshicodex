import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('administrator task concurrency controls enforce visibility, request lifecycle and responsive layout',
  { skip: !chromePath, timeout: 180_000 }, async t => {
    const [script, styles, html] = await Promise.all([
      build({ stdin: { contents: "import { createSettings } from './settings.js'; globalThis.createSettings = createSettings;", resolveDir: root },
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
      await evaluate('globalThis.fixtureSettings?.reset()');
      await resize(options.width ?? 761);
      await evaluate(script.outputFiles[0].text + '\n(' + mount.toString() + ')(' +
        JSON.stringify({ html, css: styles.outputFiles[0].text, ...options }) + ')');
      await settle();
    };
    const selector = 'select[aria-label="最大同时运行任务数"]';
    const state = () => evaluate(`(() => {
      const picker = document.querySelector(${JSON.stringify(selector)});
      const row = picker?.closest('.setting-row');
      return {value:picker?.value, disabled:picker?.disabled, hidden:picker?.hidden,
        visible:!!picker?.getClientRects().length, options:picker?.options.length,
        retry:!!row?.querySelector('button:not([hidden])'),
        status:document.querySelector('#prefs-status').hidden ? '' : document.querySelector('#prefs-status').textContent,
        calls:fixtureState.calls};
    })()`);
    const change = value => evaluate(`(() => {
      const picker=document.querySelector(${JSON.stringify(selector)});
      picker.value=${JSON.stringify(String(value))};picker.dispatchEvent(new Event('change'));
    })()`);
    const search = async value => {
      await evaluate(`document.querySelector('#prefs-query').value=${JSON.stringify(value)};
        document.querySelector('#prefs-query').dispatchEvent(new Event('input'))`);
      return evaluate("document.querySelector('.prefs-results').textContent");
    };

    await t.test('administrator reads and saves the independent per-account task limit', async () => {
      await reset();
      await evaluate('fixtureSettings.open("behavior")');
      await settle();
      let result = await state();
      assert.equal(result.value, '2');
      assert.equal(result.options, 20);
      assert.equal(result.disabled, false);
      assert.equal(result.visible, true);
      assert.deepEqual(result.calls, [{method:'GET'}]);
      await change(7);
      await settle();
      result = await state();
      assert.equal(result.value, '7');
      assert.equal(result.disabled, false);
      assert.deepEqual(result.calls.at(-1), {method:'PATCH',body:{maxConcurrentTasks:7}});
      assert.match(result.status, /每个账号最多同时运行 7 个任务/);
      assert.equal(await evaluate('fixtureState.maxConcurrentTasks'), 7);
      assert.equal(await evaluate("document.querySelector('select[aria-label=\"同时运行的子代理\"]').value"), '4');
      assert.match(await search('任务上限'), /最大同时运行任务数/);
    });

    await t.test('failed reads offer retry and failed writes restore the last confirmed value', async () => {
      await reset({failLoad:true});
      await evaluate('fixtureSettings.open("behavior")');
      await settle();
      let result = await state();
      assert.equal(result.hidden, true);
      assert.equal(result.retry, true);
      await evaluate(`fixtureState.failLoad=false;document.querySelector(${JSON.stringify(selector)}).closest('.setting-row').querySelector('button').click()`);
      await settle();
      result = await state();
      assert.equal(result.value, '2');
      assert.equal(result.hidden, false);
      assert.equal(result.retry, false);
      await evaluate('fixtureState.failSave=true');
      await change(8);
      await settle();
      result = await state();
      assert.equal(result.value, '2');
      assert.equal(result.disabled, false);
      assert.match(result.status, /保存失败/);
      assert.equal(await evaluate('fixtureState.maxConcurrentTasks'), 2);
      await evaluate('fixtureState.failSave=false');
      await change(1);
      await settle();
      assert.equal((await state()).value, '1');
    });

    await t.test('ordinary members see neither the control nor its search entry and make no admin request', async () => {
      await reset({role:'member'});
      await evaluate('fixtureSettings.open("behavior")');
      await settle();
      const result = await state();
      assert.equal(result.visible, false);
      assert.deepEqual(result.calls, []);
      assert.doesNotMatch(await search('并发'), /最大同时运行任务数|同时运行的子代理/);
      assert.doesNotMatch(await search('任务上限'), /最大同时运行任务数/);
    });

    await t.test('late page responses cannot change the new page or a newly loaded control', async () => {
      await reset({deferLoad:true});
      await evaluate('fixtureSettings.open("behavior")');
      assert.equal((await state()).disabled, true);
      await evaluate('fixtureState.deferLoad=false;fixtureSettings.open("appearance");fixtureSettings.open("behavior")');
      await settle();
      assert.equal((await state()).value, '2');
      await evaluate('fixtureState.pending.shift().resolve({maxConcurrentTasks:20})');
      await settle();
      assert.equal((await state()).value, '2');
      assert.equal((await state()).status, '');
    });

    await t.test('an account switch hides controls and ignores the old administrator save result', async () => {
      await reset({deferSave:true});
      await evaluate('fixtureSettings.open("behavior")');
      await settle();
      await change(9);
      assert.equal((await state()).disabled, true);
      await evaluate(`fixtureSettings.setAccount({id:'member-two',role:'member'});
        fixtureState.pending.shift().resolve({maxConcurrentTasks:9})`);
      await settle();
      assert.equal((await state()).visible, false);
      assert.equal((await state()).status, '');
      assert.doesNotMatch(await search('任务上限'), /最大同时运行任务数/);
    });

    await t.test('phone and desktop layouts keep the setting usable in both themes', async () => {
      for (const width of [320,390,1366]) for (const theme of ['light','dark']) {
        await reset({width});
        await evaluate(`fixtureSettings.open('behavior');document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
        await settle();
        const result = await evaluate(`(() => {
          const picker=document.querySelector(${JSON.stringify(selector)});
          picker.scrollIntoView({block:'center'});
          const bounds=picker.getBoundingClientRect();
          return {visible:!!picker.getClientRects().length,disabled:picker.disabled,
            left:bounds.left,right:bounds.right,width:innerWidth,scroll:document.documentElement.scrollWidth};
        })()`);
        assert.equal(result.visible, true, `${width}px ${theme}`);
        assert.equal(result.disabled, false, `${width}px ${theme}`);
        assert.ok(result.left >= 0 && result.right <= width, JSON.stringify(result));
        assert.ok(result.scroll <= width, JSON.stringify(result));
      }
    });
    await call('Browser.close');
  });

async function mount({ html, css, role='admin', failLoad=false, deferLoad=false, deferSave=false }) {
  document.documentElement.innerHTML = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
  const $ = selector => document.querySelector(selector);
  const el = (tag, className = '', text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const icon = () => document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  document.querySelectorAll('[data-i]').forEach(node => node.replaceWith(icon()));
  $('#app').hidden = false;
  const providers = [{id:'fixture-provider',name:'Fixture provider',model:'fixture-model',baseUrl:'https://example.com/v1',protocol:'responses'}];
  globalThis.fixtureState = {calls:[],pending:[],maxConcurrentTasks:2,failLoad,failSave:false,deferLoad,deferSave};
  const api = async (path, body, method='GET') => {
    if (path === 'providers') return {providers,activeId:'fixture-provider'};
    if (path === 'preferences') return {effort:'medium',fastMode:false,readOnly:false,instructions:'',runtime:{mode:'custom'}};
    if (path === 'admin/agents') return {maxThreads:4};
    if (path === 'admin/tasks') {
      const state=fixtureState;
      state.calls.push({method,...(body ? {body} : {})});
      if (method === 'GET' ? state.failLoad : state.failSave) throw new Error(method === 'GET' ? '读取失败' : '保存失败');
      if (method === 'GET' ? state.deferLoad : state.deferSave) {
        return new Promise((resolve,reject) => state.pending.push({resolve,reject}));
      }
      if (method === 'PATCH') state.maxConcurrentTasks=body.maxConcurrentTasks;
      return {maxConcurrentTasks:state.maxConcurrentTasks};
    }
    return {};
  };
  globalThis.fixtureSettings = createSettings({$,el,icon,api,
    tools:{mode:'default'},openSheet(){},option(){},toast(){},report(){},logout(){},onTheme(){}});
  fixtureSettings.setAccount({id:'fixture-owner',role});
  await fixtureSettings.load();
}
