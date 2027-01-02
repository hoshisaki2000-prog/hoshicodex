import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .find(path => path && existsSync(path));

for (const installed of [false, true]) test(installed
  ? 'installed iPhone fills its fixed bounds when dvh and JavaScript are short, including sheets and keyboard recovery'
  : 'phone shell and sheets fill the dynamic viewport and restore it after editing',
  { skip: !chromePath, timeout: 60_000 }, async t => {
    const [template, modules] = await Promise.all([
      readFile(new URL('../index.html', import.meta.url), 'utf8'),
      build({ absWorkingDir: root, entryPoints: { app: 'app.js', style: 'shell.css' },
        outdir: 'dist', bundle: true, write: false, format: 'esm', loader: { '.woff2': 'dataurl' } }),
    ]);
    const html = template.replace('<head>', `<head>
      <style>:root:not(.keyboard) { --bottom: 34px; }
        ${installed ? ':root:not(.unused) { --layout-height: calc(100dvh - 58px); }' : ''}</style>
      <script>(${mockMobileMetrics})(${JSON.stringify({ installed, cssInset: installed ? 58 : 0 })})</script>`);
    const assets = Object.fromEntries(modules.outputFiles.map(file => ['/' + file.path.split('/').pop(), file.contents]));
    const replies = {
      '/api/me': { authenticated: true, configured: true, user: { id: 'mobile-viewport-test', username: 'test', role: 'member' } },
      '/api/providers': { providers: [{ id: 'test', name: 'Test', model: 'test', baseUrl: 'https://example.com/v1' }], activeId: 'test' },
      '/api/preferences': { effort: 'medium', runtime: { mode: 'custom' } },
      '/api/chats': { chats: [] },
      '/api/dot': { messages: [], more: false },
      '/api/files': { files: [] },
    };
    const server = createServer((request, response) => {
      const { pathname } = new URL(request.url, 'http://localhost');
      if (pathname === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      } else if (assets[pathname]) {
        response.writeHead(200, { 'Content-Type': pathname.endsWith('.css') ? 'text/css' : 'text/javascript' }).end(assets[pathname]);
      } else if (pathname === '/api/dot/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('event: heartbeat\ndata: {}\n\n');
      } else if (replies[pathname]) {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(replies[pathname]));
      } else response.writeHead(404).end();
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));

    const browser = spawn(chromePath, ['--headless', '--no-sandbox', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-pipe', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    t.after(() => browser.kill());
    let id = 0;
    let buffer = '';
    const pending = new Map();
    const rejectPending = error => {
      for (const { reject } of pending.values()) reject(error);
      pending.clear();
    };
    browser.on('error', rejectPending);
    browser.on('exit', () => rejectPending(new Error('Headless browser exited')));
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
    const command = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
    const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => command(method, params, sessionId);
    await command('Target.activateTarget', { targetId });
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const size = (height, width = 393) => call('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: true, deviceScaleFactor: 1,
    });
    await size(852);
    await call('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port });
    const evalPage = async expression => {
      const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));
      return result.value;
    };
    const wait = condition => evalPage(`(async () => {
      for (let i=0; i<100; i++) {
        if (${condition}) return true;
        await new Promise(resolve => setTimeout(resolve,25));
      }
      throw new Error('Missing page or control: ' + ${JSON.stringify(condition)});
    })()`);
    const settle = () => evalPage('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const click = async selector => {
      await evalPage(`document.querySelector(${JSON.stringify(selector)}).click()`);
      await settle();
    };
    const measure = () => evalPage(`(${measureShell})()`);
    const atRest = async (label, height, { toolbar = true } = {}) => {
      const state = await measure();
      assert.equal(state.cssHeight, height - (installed ? 58 : 0), label);
      assert.equal(state.appTop, 0, label);
      assert.equal(state.appBottom, height, `${label}: ${JSON.stringify(state)}`);
      assert.equal(state.dockBottom, height, label);
      assert.equal(state.keyboard, false, label);
      assert.equal(state.bottomInset, 34, label);
      if (toolbar) {
        assert.ok(state.toolbarHeight > 30, label);
        const gap = height - state.toolbarBottom;
        assert.ok(gap >= 34 && gap <= 40, `${label}: toolbar gap ${gap}px`);
      }
      return state;
    };

    await wait("document.querySelector('#app.home:not([hidden])') && document.querySelector('#phone-bar [aria-current=page]')");
    // Neither JS height report has caught up with the browser's real layout.
    const inbox = await atRest('inbox with stale JavaScript height', 852);
    assert.equal(inbox.innerHeight, 794, JSON.stringify(inbox));
    await click('#phone-bar [data-action=dot]');
    await wait("document.querySelector('#app.with-dot')");
    await atRest('Dot tab', 852);
    await click('#phone-bar [data-action=files]');
    await wait("document.querySelector('#dialog[open] .workspace-files')");
    const files = await atRest('files sheet', 852, { toolbar: false });
    assert.equal(files.sheetBottom, 845);
    assert.ok(files.filePadding >= 34 - 7);
    await click('#close');
    await click('#phone-bar [data-action=back]');
    await wait("!document.querySelector('#app.with-dot')");
    const settingsButton = '#phone-bar [data-action=settings]';
    await evalPage(`document.querySelector(${JSON.stringify(settingsButton)}).focus()`);
    await click(settingsButton);
    await wait("document.querySelector('#settings[open]')");
    const settings = await atRest('settings sheet', 852, { toolbar: false });
    assert.equal(settings.settingsBottom, 845);
    assert.ok(settings.settingsPadding >= 34 - 7);

    // Browser chrome can change the CSS viewport before it updates innerHeight.
    await size(766);
    if (installed) await evalPage('setMobileMetrics({ innerHeight:708, clientHeight:708, visualHeight:708 })');
    await settle();
    assert.equal((await atRest('expanded browser chrome', 766, { toolbar: false })).settingsBottom, 759);
    await size(852);
    if (installed) await evalPage('setMobileMetrics({ innerHeight:794, clientHeight:794, visualHeight:794 })');
    await settle();
    assert.equal((await atRest('retracted browser chrome', 852, { toolbar: false })).settingsBottom, 845);

    await evalPage(`document.querySelector('#prefs-query').focus({ preventScroll:true });
      setMobileMetrics({ innerHeight:794, visualHeight:501, visualTop:20 });`);
    await settle();
    const keyboard = await measure();
    assert.equal(keyboard.focus, 'prefs-query');
    assert.equal(keyboard.keyboard, true);
    assert.equal(keyboard.appTop, 20);
    assert.equal(keyboard.appBottom, 521);
    assert.equal(keyboard.settingsBottom, 514);
    assert.equal(keyboard.bottomInset, 0);

    // Focusout comes before Safari updates its stale visual viewport report.
    await evalPage("document.querySelector('#prefs-query').blur()");
    await settle();
    assert.equal((await atRest('settings after keyboard focusout', 852, { toolbar: false })).settingsBottom, 845);
    await click('#nav-close');
    await atRest('inbox after closing settings', 852);
    assert.equal(await evalPage(`document.activeElement === document.querySelector(${JSON.stringify(settingsButton)})`), true);

    if (installed) {
      // The same geometry in a browser tab represents visible browser controls.
      // Only installed mode may fill beyond dvh, and changing mode must release it.
      await evalPage('setMobileMetrics({ installed:false, visualHeight:794, visualTop:0 })');
      await settle();
      const tab = await measure();
      assert.equal(tab.appBottom, 794, 'ordinary Safari preserves space for browser controls');
      await evalPage('setMobileMetrics({ installed:true })');
      await settle();
      await atRest('installed mode restored after a browser mode change', 852);
    }

    // Landscape crosses the desktop breakpoint and moves the home composer.
    // Returning to portrait must put it above the bottom navigation again.
    await size(393, 852);
    await settle();
    await wait("document.querySelector('#center-slot #composer')");
    await size(852);
    await settle();
    await wait("document.querySelector('#dock #composer')");
    await atRest('portrait after crossing the desktop breakpoint', 852);
    assert.equal(await evalPage(`document.querySelector('#composer').nextElementSibling.id`), 'phone-bar');

    await call('Browser.close');
  });

function mockMobileMetrics({ installed = false, cssInset = 0 } = {}) {
  let state = { installed, innerHeight: 794, clientHeight: 794, visualHeight: 794, visualTop: 0 };
  Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => state.innerHeight });
  Object.defineProperty(navigator, 'standalone', { configurable: true, get: () => state.installed });
  if (installed) Object.defineProperty(document.documentElement, 'clientHeight', {
    configurable: true, get: () => state.clientHeight,
  });
  Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => state.visualHeight });
  Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, get: () => state.visualTop });
  if (cssInset) {
    const getRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      const rect = getRect.call(this);
      // Model WebKit's short dvh report while fixed inset:0 still reaches the
      // full containing block, even when every JavaScript size is also stale.
      return this.style?.height === '100dvh'
        ? new DOMRect(rect.x, rect.y, rect.width, rect.height - cssInset) : rect;
    };
  }
  window.setMobileMetrics = next => {
    state = { ...state, ...next };
    visualViewport.dispatchEvent(new Event('resize'));
  };
}

function measureShell() {
  const rect = selector => document.querySelector(selector).getBoundingClientRect();
  const padding = selector => parseFloat(getComputedStyle(document.querySelector(selector)).paddingBottom);
  const css = document.createElement('span');
  css.style.cssText = 'position:fixed;visibility:hidden;height:100dvh';
  document.body.append(css);
  const cssHeight = css.getBoundingClientRect().height;
  css.remove();
  return {
    cssHeight, innerHeight: window.innerHeight, keyboard: document.documentElement.classList.contains('keyboard'),
    focus: document.activeElement?.id,
    appTop: rect('#app').top, appBottom: rect('#app').bottom, dockBottom: rect('#dock').bottom,
    toolbarHeight: rect('#phone-bar').height, toolbarBottom: rect('#phone-bar').bottom,
    settingsBottom: rect('#settings').bottom, sheetBottom: rect('#dialog').bottom,
    filePadding: padding('#sheet'), settingsPadding: padding('#settings .prefs-nav'),
    bottomInset: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--bottom')),
  };
}
