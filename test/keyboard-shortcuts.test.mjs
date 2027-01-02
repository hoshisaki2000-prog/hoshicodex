import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('keyboard shortcuts match displayed keys and preserve browser and modal controls',
  { skip: !chromePath, timeout: 90_000 }, async t => {
    const [script, styles, html] = await Promise.all([
      build({ stdin: { contents: "import { createKeyboardShortcuts } from './keyboard-shortcuts.js'; globalThis.createKeyboardShortcuts = createKeyboardShortcuts;", resolveDir: root },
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
    browser.on('error',rejectPending);
    browser.on('exit',() => rejectPending(new Error('Headless browser exited')));
    const call = (method,params = {},sessionId) => new Promise((resolve,reject) => {
      const id = ++sequence;
      pending.set(id,{resolve,reject});
      browser.stdio[3].write(JSON.stringify({id,method,params,...(sessionId ? {sessionId} : {})}) + '\0');
    });
    const target = await call('Target.createTarget',{url:'about:blank'});
    const { sessionId } = await call('Target.attachToTarget',{targetId:target.targetId,flatten:true});
    await call('Target.activateTarget',{targetId:target.targetId});
    const evaluate = async expression => {
      const response = await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);
      assert.equal(response.exceptionDetails,undefined,JSON.stringify(response.exceptionDetails));
      return response.result.value;
    };
    const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const resize = async (width,touch = false) => {
      await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:false},sessionId);
      await call('Emulation.setEmulatedMedia',{features:[{name:'hover',value:touch ? 'none' : 'hover'}]},sessionId);
      await call('Emulation.setTouchEmulationEnabled',{enabled:touch},sessionId);
      await settle();
    };
    const reset = async (platform = 'Linux x86_64',width = 1366) => {
      await evaluate('globalThis.shortcuts?.dispose()');
      await call('Emulation.setUserAgentOverride',{userAgent:'Keyboard shortcut browser check',platform},sessionId);
      await resize(width);
      await evaluate(script.outputFiles[0].text + '\n(' + mount.toString() + ')(' +
        JSON.stringify({html,css:styles.outputFiles[0].text}) + ')');
      await settle();
    };
    const key = async (key,modifiers = 2,extra = {}) => {
      const keyCode = key === 'Escape' ? 27 : undefined;
      const params = {key,modifiers,...(keyCode ? {code:key,windowsVirtualKeyCode:keyCode,nativeVirtualKeyCode:keyCode} : {}),...extra};
      await call('Input.dispatchKeyEvent',{type:'keyDown',...params},sessionId);
      await call('Input.dispatchKeyEvent',{type:'keyUp',...params},sessionId);
      await settle();
    };
    const actions = () => evaluate('fixture.calls.splice(0)');

    await t.test('Windows and Linux hints agree with shortcuts and expose accessible keys', async () => {
      for (const platform of ['Win32','Linux x86_64']) {
        await reset(platform);
        assert.deepEqual(await evaluate(`(() => {
          const control = document.querySelector('[data-shortcut="new"]');
          return {hint:control.querySelector('kbd').textContent,keys:control.getAttribute('aria-keyshortcuts'),
            title:document.querySelector('#gear').title};
        })()`),{hint:'Ctrl + Shift + O',keys:'Control+Shift+O',title:'设置 (Ctrl + ,)'});
        for (const [name,k,modifiers] of [['search','k',2],['settings',',',2],['panel','b',2],['new','O',10],['find','f',2]]) {
          await key(k,modifiers);
          assert.deepEqual(await actions(),[name]);
          assert.equal(await evaluate('fixture.events.at(-1).prevented'),true);
        }
      }
    });

    await t.test('Mac hints and real Command shortcuts use the same actions', async () => {
      await reset('MacIntel');
      assert.equal(await evaluate('document.querySelector("[data-shortcut=new] kbd").textContent'),'⌘ + ⇧ + O');
      assert.equal(await evaluate('document.querySelector("[data-shortcut=search]").getAttribute("aria-keyshortcuts")'),'Meta+K');
      await key('k',4);
      assert.deepEqual(await actions(),['search']);
      await key('/',4);
      assert.equal(await evaluate('document.querySelector("#dialog").open'),true);
      assert.equal(await evaluate('document.querySelector(".keyboard-shortcut kbd").textContent'),'⌘ + ⇧ + O');
    });

    await t.test('unmatched browser shortcuts, AltGr and incomplete combinations remain untouched', async () => {
      await reset();
      for (const [k,modifiers] of [['B',10],['K',10],['F',10],['o',2],['k',3],['k',6],['/',0],['?',10]]) {
        await key(k,modifiers);
        assert.deepEqual(await actions(),[],`${modifiers}:${k}`);
        assert.equal(await evaluate('fixture.events.at(-1).prevented'),false,`${modifiers}:${k}`);
      }
      const guarded = await evaluate(`[
        {isComposing:true}, {keyCode:229}, {repeat:true}, {prevented:true}, {altGraph:true},
      ].map(options => fixture.synthetic(options))`);
      assert.deepEqual(guarded,[false,false,false,false,false]);
      assert.deepEqual(await actions(),[]);
      await evaluate('fixture.inTask = false');
      await key('f');
      assert.equal(await evaluate('fixture.events.at(-1).prevented'),false,'home leaves browser find available');
    });

    await t.test('signed-out state and native dialogs preserve their own keyboard controls', async () => {
      await reset();
      await evaluate('fixture.signedIn = false');
      await key('k');
      assert.deepEqual(await actions(),[]);
      assert.equal(await evaluate('shortcuts.open()'),false);
      await evaluate('fixture.signedIn = true; document.querySelector("#settings").showModal()');
      await key('k');
      await key('/');
      assert.deepEqual(await actions(),[]);
      assert.equal(await evaluate('document.querySelector("#dialog").open'),false);
      await evaluate('document.querySelector("#settings").close()');
      await evaluate('document.querySelector("[data-action=shortcuts]").focus()');
      await key('/');
      assert.equal(await evaluate('document.querySelector("#dialog").open'),true);
      await key('k');
      assert.deepEqual(await actions(),[]);
      await key('Escape',0);
      await settle();
      assert.equal(await evaluate('document.querySelector("#dialog").open'),false);
      assert.equal(await evaluate('document.activeElement.dataset.action'),'shortcuts');
    });

    await t.test('mobile has a visible help entry and complete touch-readable keys without overflow', async () => {
      await reset();
      await resize(320,true);
      await evaluate('document.querySelector("#app").classList.add("open")');
      await settle();
      assert.equal(await evaluate('document.querySelector("[data-action=shortcuts]").getClientRects().length > 0'),true);
      assert.equal(await evaluate('document.querySelector("[data-shortcut=panel]").hasAttribute("aria-keyshortcuts")'),false);
      await key('b');
      assert.deepEqual(await actions(),[]);
      await evaluate('document.querySelector("[data-action=shortcuts]").focus(); document.querySelector("[data-action=shortcuts]").click()');
      assert.deepEqual(await evaluate(`(() => {
        const list = document.querySelector('.keyboard-shortcuts');
        const keys = [...list.querySelectorAll('kbd')];
        return {count:keys.length,visible:keys.every(node => getComputedStyle(node).display !== 'none'),
          fits:list.scrollWidth <= list.clientWidth, touch:matchMedia('(hover:none)').matches,
          bodyFits:document.documentElement.scrollWidth <= innerWidth};
      })()`),{count:6,visible:true,fits:true,touch:true,bodyFits:true});
      await key('Escape',0);
      assert.deepEqual(await evaluate(`({closed:!document.querySelector('#dialog').open,
        focused:document.activeElement.dataset.action,visible:document.activeElement.getClientRects().length > 0})`),
      {closed:true,focused:'shortcuts',visible:true});
      await resize(1366);
      assert.equal(await evaluate('document.querySelector("[data-shortcut=panel]").getAttribute("aria-keyshortcuts")'),'Control+B');
    });
    await call('Browser.close');
  });

function mount({html,css}) {
  const parsed = new DOMParser().parseFromString(html,'text/html');
  document.body.innerHTML = parsed.body.innerHTML;
  document.querySelectorAll('script').forEach(node => node.remove());
  const style = document.createElement('style');
  style.textContent = css;
  document.head.replaceChildren(style);
  document.documentElement.className = 'no-motion';
  document.querySelector('#gate').remove();
  const app = document.querySelector('#app');
  app.hidden = false;
  const dialog = document.querySelector('#dialog');
  const sheet = document.querySelector('#sheet');
  globalThis.fixture = {signedIn:true,inTask:true,calls:[],events:[]};
  const el = (tag,cls = '',text = '') => {
    const node = document.createElement(tag);
    node.className = cls;
    node.textContent = text;
    return node;
  };
  globalThis.shortcuts = createKeyboardShortcuts({app,mobile:matchMedia('(max-width:760px)'),
    isSignedIn:() => fixture.signedIn,isBlocked:() => !!document.querySelector('dialog[open]'),
    canFind:() => fixture.inTask,
    actions:Object.fromEntries(['new','search','find','panel','settings'].map(name => [name,() => fixture.calls.push(name)])),
    el,sheet,openSheet(title) {
      document.querySelector('.sheet-head h2').textContent = title;
      sheet.replaceChildren();
      dialog.showModal();
    },
  });
  document.onkeydown = event => {
    shortcuts.handle(event);
    fixture.events.push({key:event.key,prevented:event.defaultPrevented});
  };
  app.onclick = event => { if (event.target.closest('[data-action="shortcuts"]')) shortcuts.open(); };
  document.querySelector('#close').onclick = () => dialog.close();
  fixture.synthetic = options => {
    const event = new KeyboardEvent('keydown',{key:'k',ctrlKey:true,cancelable:true,...options});
    if (options.prevented) event.preventDefault();
    if (options.altGraph) Object.defineProperty(event,'getModifierState',{value:key => key === 'AltGraph'});
    return shortcuts.handle(event);
  };
}
