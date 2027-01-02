import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('model-specific no-compaction settings retain rules and remain usable on phones and desktop',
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
    const edit = async () => {
      await evaluate('fixtureSettings.open("providers");document.querySelector(".provider-head button").click()');
      await settle();
    };
    const input = async (selector,value) => {
      await evaluate(`(() => {const input=document.querySelector(${JSON.stringify(selector)});input.value=${JSON.stringify(String(value))};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await settle();
    };
    const changeMode = async mode => {
      await evaluate(`(() => {const input=document.querySelector('#pref-context-mode');input.value=${JSON.stringify(mode)};input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await settle();
    };
    const state = () => evaluate(`(() => {
      const mode=document.querySelector('#pref-context-mode');
      const window=document.querySelector('#pref-context-window');
      return {mode:mode?.value,window:window?.value,hidden:window?.parentElement.hidden,
        disabled:window?.disabled,required:window?.required,valid:window?.checkValidity(),
        policy:fixtureSettings.contextPolicy,saved:fixtureState.saved};
    })()`);
    const save = async () => {
      await evaluate('document.querySelector(".provider-form").requestSubmit()');
      await settle();
    };

    await t.test('existing policy loads and editing another model retains each exact model rule', async () => {
      await reset();
      await edit();
      assert.deepEqual(await state(),{mode:'rollover',window:'128000',hidden:false,disabled:false,required:true,valid:true,
        policy:{mode:'rollover',contextWindow:128000},saved:[]});
      await input('#pref-context-window',96000);
      await input('#pref-model','other-model');
      assert.equal((await state()).mode,'compact');
      assert.equal((await state()).hidden,true);
      assert.equal((await state()).disabled,true);
      await changeMode('rollover');
      await input('#pref-context-window',64000);
      await input('#pref-model','fixture-model');
      assert.equal((await state()).window,'96000');
      assert.equal((await state()).mode,'rollover');
      await save();
      const saved=(await state()).saved.at(-1);
      assert.deepEqual(saved.contextPolicies,[
        {model:'fixture-model',mode:'rollover',contextWindow:96000},
        {model:'existing-other',mode:'rollover',contextWindow:200000},
        {model:'other-model',mode:'rollover',contextWindow:64000},
      ]);
      assert.equal(saved.sessionLimit,100);
      assert.equal(saved.model,'fixture-model');
      assert.equal(await evaluate('fixtureSettings.contextPolicy.contextWindow'),96000);
    });

    await t.test('invalid window blocks saving and compact removes only that model rule', async () => {
      await reset();
      await edit();
      for (const value of ['',4095,2000001,4096.5]) {
        await input('#pref-context-window',value);
        assert.equal((await state()).valid,false,String(value));
        await save();
        assert.equal((await state()).saved.length,0);
      }
      await changeMode('compact');
      assert.equal((await state()).valid,true,'inactive window must not block form saving');
      await save();
      const saved=(await state()).saved.at(-1);
      assert.deepEqual(saved.contextPolicies,[{model:'existing-other',mode:'rollover',contextWindow:200000}]);
      assert.equal(await evaluate('fixtureSettings.contextPolicy.mode'),'compact');
    });

    await t.test('typing a model ID character by character retains the original rule and Back discards drafts', async () => {
      await reset();
      await edit();
      await input('#pref-context-window',96000);
      await input('#pref-model','');
      for (const prefix of ['n','ne','new','new-','new-m','new-mo','new-model']) await input('#pref-model',prefix);
      assert.equal((await state()).mode,'compact');
      await changeMode('rollover');
      await input('#pref-context-window',64000);
      await input('#pref-model','fixture-model');
      assert.equal((await state()).window,'96000');
      await evaluate('document.querySelector("#prefs-back").click()');
      await settle();
      assert.equal((await state()).saved.length,0);
      await edit();
      assert.equal((await state()).window,'128000','cancelled original-model edit must not persist');
      await input('#pref-model','new-model');
      assert.equal((await state()).mode,'compact','cancelled new-model rule must not persist');
      await save();
      assert.deepEqual((await state()).saved.at(-1).contextPolicies,[
        {model:'fixture-model',mode:'rollover',contextWindow:128000},
        {model:'existing-other',mode:'rollover',contextWindow:200000},
      ]);
    });

    await t.test('saving locates an invalid hidden model rule before sending any request', async () => {
      await reset();
      await edit();
      await input('#pref-context-window','');
      await input('#pref-model','other-model');
      assert.equal((await state()).mode,'compact');
      await save();
      assert.equal((await state()).saved.length,0);
      assert.equal(await evaluate('document.querySelector("#pref-model").value'),'fixture-model');
      assert.equal((await state()).window,'');
      assert.equal(await evaluate('document.activeElement.id'),'pref-context-window');
      await input('#pref-context-window',64000);
      await save();
      assert.equal((await state()).saved.at(-1).contextPolicies.find(policy=>policy.model==='fixture-model').contextWindow,64000);
    });

    await t.test('older provider snapshots keep normal compression and text-only mode explains its scope', async () => {
      await reset({legacy:true});
      assert.equal(await evaluate('fixtureSettings.contextPolicy.mode'),'compact');
      await edit();
      assert.equal((await state()).mode,'compact');
      await save();
      assert.deepEqual((await state()).saved.at(-1).contextPolicies,[]);
      await reset({runtime:'text-only'});
      await evaluate('fixtureSettings.open("behavior")');
      const text=await evaluate('document.querySelector("#prefs-content").textContent');
      assert.match(text,/纯对话模式每轮使用新的请求，不进行上下文压缩/);
      assert.match(text,/自动会话接续适用于完整 Codex 执行环境/);
      assert.doesNotMatch(text,/99 次时/);
      await edit();
      assert.equal((await state()).mode,'rollover','configuration remains editable for a full execution environment');
    });

    await t.test('behavior explains automatic handoff and members cannot edit model policies', async () => {
      await reset();
      await evaluate('fixtureSettings.open("behavior")');
      assert.match(await evaluate('document.querySelector("#prefs-content").textContent'),/当前模型不压缩.*102,400 tokens.*99 次/);
      assert.equal(await evaluate('document.querySelector("[data-setting=长任务压缩] .segment")'),null);
      await evaluate('Array.from(document.querySelectorAll("#prefs-content button")).find(b=>b.textContent.includes("配置模型")).click()');
      assert.equal((await state()).mode,'rollover');
      await reset({role:'member'});
      await evaluate('fixtureSettings.open("behavior")');
      assert.match(await evaluate('document.querySelector("#prefs-content").textContent'),/当前模型不压缩/);
      assert.equal(await evaluate('Array.from(document.querySelectorAll("#prefs-content button")).some(b=>b.textContent.includes("配置模型"))'),false);
      await evaluate('fixtureSettings.open("providers")');
      assert.equal(await evaluate('document.querySelector("#pref-context-mode")'),null);
      assert.equal((await state()).saved.length,0);
    });

    await t.test('policy fields fit phone and desktop layouts in both themes', async () => {
      for (const width of [320,390,1366]) for (const theme of ['light','dark']) {
        await reset({width});
        await edit();
        await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
        const result=await evaluate(`(() => {
          const fields=['#pref-context-mode','#pref-context-window'].map(selector=>{
            const field=document.querySelector(selector);field.scrollIntoView({block:'center'});
            const bounds=field.getBoundingClientRect();return {visible:!!field.getClientRects().length,left:bounds.left,right:bounds.right};
          });
          return {fields,scroll:document.documentElement.scrollWidth};
        })()`);
        for (const field of result.fields) {
          assert.equal(field.visible,true,`${width}px ${theme}`);
          assert.ok(field.left>=0 && field.right<=width,JSON.stringify({width,theme,...field}));
        }
        assert.ok(result.scroll<=width,JSON.stringify({width,theme,...result}));
      }
    });
    await call('Browser.close');
  });

async function mount({html,css,role='admin',legacy=false,runtime='custom'}) {
  document.documentElement.innerHTML=html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'');
  const style=document.createElement('style');style.textContent=css;document.head.append(style);
  const $=selector=>document.querySelector(selector);
  const el=(tag,className='',text)=>{const node=document.createElement(tag);node.className=className;if(text!==undefined)node.textContent=text;return node;};
  const icon=()=>document.createElementNS('http://www.w3.org/2000/svg','svg');
  document.querySelectorAll('[data-i]').forEach(node=>node.replaceWith(icon()));
  $('#app').hidden=false;
  const providers=[{id:'fixture-provider',name:'Fixture provider',model:'fixture-model',baseUrl:'https://example.com/v1',protocol:'responses',keyHint:'fixture',sessionLimit:100,
    contextPolicies:[{model:'fixture-model',mode:'rollover',contextWindow:128000},{model:'existing-other',mode:'rollover',contextWindow:200000}],
    contextPolicy:{mode:'rollover',contextWindow:128000}}];
  if(legacy) {delete providers[0].contextPolicy;delete providers[0].contextPolicies;}
  globalThis.fixtureState={saved:[]};
  const api=async(path,body,method='GET')=>{
    if(path==='providers') {
      if(body) {
        fixtureState.saved.push(structuredClone(body));Object.assign(providers[0],body);
        const rule=providers[0].contextPolicies.find(policy=>policy.model===providers[0].model);
        providers[0].contextPolicy=rule?{mode:rule.mode,contextWindow:rule.contextWindow}:{mode:'compact',contextWindow:null};
      }
      return {providers,activeId:'fixture-provider'};
    }
    if(path==='preferences')return {effort:'medium',fastMode:false,readOnly:false,instructions:'',runtime:{mode:runtime}};
    if(path==='admin/agents')return {maxThreads:4};
    if(path==='admin/tasks')return {maxConcurrentTasks:2};
    return {};
  };
  globalThis.fixtureSettings=createSettings({$,el,icon,api,tools:{mode:'default'},openSheet(){},option(){},toast(){},report(){},logout(){},onTheme(){}});
  fixtureSettings.setAccount({id:'fixture-owner',role});await fixtureSettings.load();
}
