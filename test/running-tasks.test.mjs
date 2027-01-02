import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('running task cards retain focus and update only visible content',
  { skip: !chromePath, timeout: 90_000 }, async t => {
    const script = await build({
      stdin: { contents: "import { createRunningTasks } from './running-tasks.js'; globalThis.createRunningTasks = createRunningTasks;", resolveDir: root },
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
    const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const resize = async width => {
      await call('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId);
      await settle();
    };
    const reset = async () => {
      await evaluate('globalThis.cleanupRunningTasks?.()');
      await resize(1366);
      await evaluate(script.outputFiles[0].text + '\n(' + mount.toString() + ')()');
      await settle();
    };
    const expectFocus = async (selector, label) => {
      const state = await evaluate(`(() => {
        const active = document.activeElement;
        return { same: active === document.querySelector(${JSON.stringify(selector)}),
          visible: !!active.getClientRects().length && !active.closest('[inert]'), actual: active.outerHTML.slice(0, 200) };
      })()`);
      assert.equal(state.same, true, `${label}: ${state.actual}`);
      assert.equal(state.visible, true, `${label}: focus must remain visible`);
    };

    await t.test('unchanged snapshots and metadata updates create no DOM mutations', async () => {
      await reset();
      const result = await evaluate(`(() => {
        const cards = [...fixtureRoot.children];
        const observer = new MutationObserver(() => {});
        observer.observe(fixtureRoot, { subtree: true, childList: true, attributes: true, characterData: true });
        fixtureRender(structuredClone(fixtureTasks));
        const unchanged = observer.takeRecords().length;
        fixtureRender(fixtureTasks.map(task => ({ ...task, updatedAt: 200, changes: { added: 8 }, usage: { used: 100 } })));
        const metadata = observer.takeRecords().length;
        observer.disconnect();
        return { unchanged, metadata, retained: cards.every((card, i) => fixtureRoot.children[i] === card) };
      })()`);
      assert.deepEqual(result, { unchanged: 0, metadata: 0, retained: true });
    });

    await t.test('another task progress update preserves the focused card and text selection', async () => {
      await reset();
      const result = await evaluate(`(() => {
        const card = fixtureRoot.querySelector('[data-id=a]');
        const text = card.querySelector('span').firstChild;
        card.focus();
        getSelection().setBaseAndExtent(text, 0, text, 4);
        fixtureRender(fixtureTasks.map(task => task.id === 'b' ? { ...task, activity: '正在检查文件' } : task));
        return { retained: fixtureRoot.querySelector('[data-id=a]') === card,
          focused: document.activeElement === card, selected: getSelection().toString(),
          selectionNode: getSelection().anchorNode === text,
          status: fixtureRoot.querySelector('[data-id=b] small').textContent };
      })()`);
      assert.deepEqual(result, { retained: true, focused: true, selected: 'Task', selectionNode: true, status: '正在检查文件' });
    });

    await t.test('visible title, queue and pending status update without replacing the card', async () => {
      await reset();
      const result = await evaluate(`(() => {
        const card = fixtureRoot.querySelector('[data-id=a]');
        card.focus();
        fixtureRender(fixtureTasks.map(task => task.id === 'a' ? {
          ...task, title: '重新命名的任务', queue: [{ id: 'queued' }], pendingInput: 'first-question',
        } : task));
        const changed = { title: card.querySelector('span').textContent, status: card.querySelector('small').textContent,
          icon: card.firstElementChild.dataset.icon, retained: fixtureRoot.querySelector('[data-id=a]') === card,
          focused: document.activeElement === card };
        const observer = new MutationObserver(() => {});
        observer.observe(fixtureRoot, { subtree: true, childList: true, attributes: true, characterData: true });
        fixtureRender(fixtureTasks.map(task => task.id === 'a' ? { ...task, pendingInput: 'second-question' } : task));
        const samePendingState = observer.takeRecords().length;
        observer.disconnect();
        fixtureRender(fixtureTasks.map(task => task.id === 'a' ? { ...task, queue: [], pendingInput: null, activity: '继续执行' } : task));
        return { changed, samePendingState, resumed: { status: card.querySelector('small').textContent,
          icon: card.firstElementChild.dataset.icon, focused: document.activeElement === card } };
      })()`);
      assert.deepEqual(result, {
        changed: { title: '重新命名的任务', status: '1 条排队', icon: 'message', retained: true, focused: true },
        samePendingState: 0, resumed: { status: '继续执行', icon: 'pulse', focused: true },
      });
    });

    await t.test('reordering follows the original focused task', async () => {
      await reset();
      for (const id of ['a', 'c']) {
        const result = await evaluate(`(() => {
          const card = fixtureRoot.querySelector('[data-id=${id}]');
          card.focus();
          fixtureRender([...fixtureTasks].reverse());
          return { retained: fixtureRoot.querySelector('[data-id=${id}]') === card,
            focused: document.activeElement === card, order: [...fixtureRoot.children].map(node => node.dataset.id) };
        })()`);
        assert.deepEqual(result, { retained: true, focused: true, order: id === 'a' ? ['c', 'b', 'a'] : ['a', 'b', 'c'] });
      }
    });

    await t.test('removing a focused middle or last task selects a remaining neighbor', async () => {
      await reset();
      await evaluate("fixtureRoot.querySelector('[data-id=b]').focus(); fixtureRender(fixtureTasks.filter(task => task.id !== 'b'))");
      await expectFocus('#running-tasks [data-id=c]', 'removed middle card');
      await evaluate("fixtureRender(fixtureTasks.filter(task => task.id !== 'c'))");
      await expectFocus('#running-tasks [data-id=a]', 'removed last card');
    });

    await t.test('removing the final card restores the composer with the task context', async () => {
      await reset();
      await evaluate("fixtureRender(fixtureTasks.filter(task => task.id === 'b')); fixtureRoot.querySelector('[data-id=b]').focus(); fixtureRender([])");
      await expectFocus('#prompt', 'all cards removed');
      assert.deepEqual(await evaluate('fixtureFallbackCalls'), ['b']);
    });

    await t.test('background updates and card removal leave existing composer focus untouched', async () => {
      await reset();
      const result = await evaluate(`(() => {
        fixtureRoot.querySelector('[data-id=a]').focus();
        const prompt = document.querySelector('#prompt');
        prompt.value = 'unfinished message';
        prompt.focus();
        prompt.setSelectionRange(3, 8);
        fixtureRender(fixtureTasks.map(task => ({ ...task, activity: '更新' })));
        fixtureRender([]);
        return { focused: document.activeElement === prompt, start: prompt.selectionStart,
          end: prompt.selectionEnd, fallbacks: fixtureFallbackCalls };
      })()`);
      assert.deepEqual(result, { focused: true, start: 3, end: 8, fallbacks: [] });
    });

    await t.test('a real breakpoint hides the card and restores its matching mobile task', async () => {
      await reset();
      await evaluate("fixtureRoot.querySelector('[data-id=b]').focus()");
      await resize(760);
      await expectFocus('#mobile-tasks [data-id=b]', 'desktop card enters mobile layout');
      assert.deepEqual(await evaluate('fixtureFallbackCalls'), ['b']);
      assert.equal(await evaluate('fixtureRoot.hidden'), true);
    });

    await t.test('intentional navigation can suppress the fallback and never focuses the composer', async () => {
      await reset();
      const result = await evaluate(`(() => {
        fixtureRoot.querySelector('[data-id=a]').focus();
        globalThis.fixtureNavigating = true;
        fixtureRender(fixtureTasks, true);
        return { composerFocused: document.activeElement === document.querySelector('#prompt'),
          cardFocused: fixtureRoot.contains(document.activeElement), fallbacks: fixtureFallbackCalls };
      })()`);
      assert.deepEqual(result, { composerFocused: false, cardFocused: false, fallbacks: ['a'] });
    });
    await call('Browser.close');
  });

function mount() {
  document.head.innerHTML = '<style>[hidden]{display:none!important} #mobile-tasks{display:none} @media(max-width:760px){#running-tasks{display:none} #mobile-tasks{display:block}} a{display:block}</style>';
  document.body.innerHTML = '<textarea id="prompt"></textarea><div id="running-tasks"></div><div id="mobile-tasks"></div>';
  const el = (tag, className = '', text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const icon = name => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    node.dataset.icon = name;
    node.setAttribute('width', '16');
    node.setAttribute('height', '16');
    return node;
  };
  const mobile = matchMedia('(max-width:760px)');
  globalThis.fixtureRoot = document.querySelector('#running-tasks');
  globalThis.fixtureTasks = ['a', 'b', 'c'].map(id => ({ id, title: 'Task ' + id.toUpperCase(), activity: '进行中', running: true, updatedAt: 1 }));
  globalThis.fixtureFallbackCalls = [];
  globalThis.fixtureNavigating = false;
  const render = createRunningTasks({
    root: fixtureRoot, el, icon,
    focusFallback(id) {
      fixtureFallbackCalls.push(id);
      if (fixtureNavigating) return null;
      return mobile.matches && document.querySelector('#mobile-tasks [data-id="' + id + '"]') || document.querySelector('#prompt');
    },
  });
  const mobileTasks = document.querySelector('#mobile-tasks');
  for (const task of fixtureTasks) {
    const link = el('a', '', task.title);
    link.dataset.id = task.id;
    link.href = '#/' + task.id;
    mobileTasks.append(link);
  }
  globalThis.fixtureRender = (tasks, hidden = mobile.matches || !tasks.length) => {
    fixtureTasks = tasks;
    render(tasks, hidden);
  };
  mobile.onchange = () => fixtureRender(fixtureTasks);
  globalThis.cleanupRunningTasks = () => { mobile.onchange = null; };
  fixtureRender(fixtureTasks);
}
