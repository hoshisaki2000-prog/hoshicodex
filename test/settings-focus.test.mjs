import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('settings keeps focus on usable controls when navigating pages and search results',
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
    const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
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

    const active = () => evaluate('document.activeElement.id || document.activeElement.tagName');
    const navigate = async selector => { await focus(selector); await key('Enter'); };
    const add = '#prefs-content .pref-intro button';

    await t.test('mobile categories enter at Back and return to the selected category', async () => {
      await reset({ width: 390 });
      await evaluate('fixtureSettings.open()');
      await navigate('[data-tab="editor"]');
      await expectFocus('#prefs-back', 'mobile category opens with usable Back');
      await key('Enter');
      await expectFocus('[data-tab="editor"]', 'Back restores the selected category');
      await navigate('[data-tab="appearance"]');
      await expectFocus('#prefs-back', 'second category opens with usable Back');
      await key('Escape');
      await expectFocus('[data-tab="appearance"]', 'Escape returns to the selected category');
    });
    await t.test('desktop add-provider enters at its first field and Back restores its trigger', async () => {
      await reset({ width: 1366 });
      await evaluate('fixtureSettings.open("providers")');
      await navigate(add);
      await expectFocus('#pref-provider', 'provider form first field');
      await navigate('#prefs-back');
      await expectFocus(add, 'provider list restores Add provider');
    });
    await t.test('mobile form navigation retains visible Back and restores the provider category', async () => {
      await reset({ width: 390 });
      await evaluate('fixtureSettings.open("providers")');
      await navigate(add);
      await expectFocus('#pref-provider', 'mobile provider form first field');
      await navigate('#prefs-back');
      await expectFocus('#prefs-back', 'visible mobile Back keeps focus');
      await navigate('#prefs-back');
      await expectFocus('[data-tab="providers"]', 'provider page returns to its category');
    });
    await t.test('search Enter focuses the setting that was revealed', async () => {
      for (const width of [390, 1366]) {
        await reset({ width });
        await evaluate('fixtureSettings.open()');
        await focus('#prefs-query');
        await evaluate(`document.querySelector('#prefs-query').value = '代码自动换行'; document.querySelector('#prefs-query').dispatchEvent(new Event('input'))`);
        await key('Enter');
        await expectFocus('[data-setting="代码自动换行"] button', `search control at ${width}px`);
        assert.equal(await evaluate(`document.querySelector('[data-setting="代码自动换行"] button').getAttribute('aria-checked')`),
          'false', 'search Enter reveals the setting without toggling it');
      }
    });
    await t.test('programmatic navigation preserves another visible control and explicit blur', async () => {
      await reset({ width: 1366 });
      await evaluate('fixtureSettings.open("providers")');
      await focus('#prefs-query');
      await evaluate(`document.querySelector(${JSON.stringify(add)}).click()`);
      await settle();
      await expectFocus('#prefs-query', 'search focus survives programmatic form navigation');
      await evaluate('fixtureSettings.open("providers")');
      await focus(add);
      await evaluate(`document.activeElement.blur(); document.querySelector(${JSON.stringify(add)}).click()`);
      await settle();
      assert.equal(await active(), 'BODY', 'explicit blur is preserved');
    });
    await t.test('another control taking focus during navigation takes precedence', async () => {
      await reset({ width: 1366 });
      await evaluate('fixtureSettings.open("providers")');
      await focus(add);
      await evaluate(`document.querySelector(${JSON.stringify(add)}).click(); document.querySelector('#prefs-query').focus()`);
      await settle();
      await expectFocus('#prefs-query', 'new focus beats scheduled focus restoration');
    });
    await t.test('desktop category controls retain focus while remaining visible', async () => {
      await reset({ width: 1366 });
      await evaluate('fixtureSettings.open("providers")');
      await navigate('[data-tab="editor"]');
      await expectFocus('[data-tab="editor"]', 'visible desktop category stays focused');
    });
    await t.test('a failed preference save does not discard the next queued change', async () => {
      await reset({ width: 1366 });
      await evaluate(`fixtureSaveControl.hold = true; fixtureSettings.open('behavior');
        document.querySelector('[data-effort="high"]').click();
        document.querySelector('.fast-mode .switch').click()`);
      await settle();
      assert.deepEqual(await evaluate('fixtureSaveControl.requests.map(request => request.body)'),
        [{ effort: 'high' }], 'the second save waits for the first one');
      await evaluate("fixtureSaveControl.requests[0].reject(new Error('暂时无法保存推理强度'))");
      await settle();
      assert.deepEqual(await evaluate('fixtureSaveControl.requests.map(request => request.body)'),
        [{ effort: 'high' }, { fastMode: true }], 'the queued change still reaches the server');
      await evaluate('fixtureSaveControl.requests[1].resolve()');
      await settle();
      assert.deepEqual(await evaluate(`({effort:fixtureSettings.effort,fastMode:fixtureSettings.fastMode,
        checked:document.querySelector('.fast-mode .switch').getAttribute('aria-checked'),
        saving:!!fixtureSettings.saving})`),
        { effort: 'medium', fastMode: true, checked: 'true', saving: false });
    });
    for (const state of [
      { available: true, updateRequired: true, title: 'Root 组件待更新', message: '旧组件仍包含固定 31 分钟限制。' },
      { available: true, updateRequired: false, title: 'Root 服务已启用', message: '管理员任务可以使用服务器 Root 权限。' },
      { available: false, updateRequired: false, title: 'Root 服务未启用', message: '管理员 Root 执行服务尚未启用。' },
    ]) {
      await t.test('administrator can copy the component command when ' + state.title, async () => {
        for (const width of [390, 1366]) {
          await reset({ width, runtime: { mode: state.available ? 'admin-root' : 'standard', adminRoot: state } });
          await evaluate('fixtureSettings.open("behavior")');
          await settle();
          const selector = '[data-setting="' + state.title + '"] button';
          const visible = await evaluate(`(() => {
            const row = document.querySelector('[data-setting="${state.title}"]');
            const button = row?.querySelector('button');
            return { message: row?.textContent, label: button?.textContent,
              visible: !!button?.getClientRects().length, disabled: button?.disabled };
          })()`);
          assert.match(visible.message, new RegExp(state.message));
          assert.equal(visible.label, state.available ? '复制更新命令' : '复制启用命令');
          assert.equal(visible.visible, true);
          assert.equal(visible.disabled, false);
          await navigate(selector);
          const copied = await evaluate(`({ commands: fixtureClipboard, hidden: document.querySelector('#prefs-status').hidden,
            message: document.querySelector('#prefs-status').textContent })`);
          assert.deepEqual(copied.commands, ['sudo /opt/hoshicodex/current/node/bin/node /opt/hoshicodex/current/admin-setup.mjs']);
          assert.equal(copied.hidden, false);
          assert.match(copied.message, state.available ? /请等管理员任务结束后在服务器终端运行/ : /请在服务器终端运行一次/);
        }
      });
    }
    await call('Browser.close');
  });

async function mount({ html, css, runtime = { mode: 'custom' } }) {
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
  globalThis.fixtureClipboard = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { async writeText(text) { fixtureClipboard.push(text); } } });
  const providers = [{ id: 'test-provider', name: 'Fixture provider', model: 'fixture-model', baseUrl: 'https://example.com/v1', keyHint: 'fixture', protocol: 'responses' }];
  let preferences = { effort: 'medium', fastMode: false, readOnly: false, instructions: '', runtime };
  globalThis.fixtureSaveControl = { hold: false, requests: [] };
  const api = async (path, body) => {
    if (path === 'providers') return { providers, activeId: 'test-provider' };
    if (path !== 'preferences') return {};
    if (!body) return preferences;
    if (fixtureSaveControl.hold) return new Promise((resolve, reject) => {
      fixtureSaveControl.requests.push({ body, reject, resolve() {
        preferences = { ...preferences, ...body };
        resolve(preferences);
      } });
    });
    preferences = { ...preferences, ...body };
    return preferences;
  };
  globalThis.fixtureSettings = createSettings({ $, el, icon, api,
    tools: { mode: 'default' }, openSheet() {}, option() {}, toast() {}, report() {}, logout() {}, onTheme() {} });
  fixtureSettings.setAccount({ id: 'fixture-owner', role: 'admin' });
  await fixtureSettings.load();
}
