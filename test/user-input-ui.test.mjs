import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { build } from 'esbuild';

const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('user questions wait for explicit complete answers and preserve input across live updates',
  { skip: !chromePath, timeout: 60_000 }, async t => {
    const origin = createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<!doctype html><meta charset="utf-8"><body></body>');
    });
    t.after(() => origin.closeAllConnections());
    t.after(() => origin.close());
    await new Promise((resolve, reject) => origin.once('error', reject).listen(0, '127.0.0.1', resolve));
    const bundle = await build({
      stdin: {
        contents: "import { createUserInput } from './user-input.js'; import { reconcileChildren } from './dom-reconcile.mjs'; Object.assign(globalThis, { createUserInput, reconcileChildren });",
        resolveDir: new URL('..', import.meta.url).pathname,
      }, bundle: true, write: false, format: 'iife', platform: 'browser', minify: true,
    });
    const browser = spawn(chromePath, [
      '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
      '--no-first-run', '--remote-debugging-pipe', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    t.after(() => browser.kill());
    let sequence = 0;
    let buffer = '';
    const pending = new Map();
    const events = new Map();
    browser.stdio[4].on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\0')) !== -1) {
        const packet = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!packet) continue;
        const response = JSON.parse(packet);
        const event = events.get(response.sessionId + '/' + response.method);
        if (event) event(response.params);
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
    await call('Page.enable', {}, sessionId);
    const loaded = new Promise(resolve => events.set(sessionId + '/Page.loadEventFired', resolve));
    await call('Page.navigate', { url: 'http://127.0.0.1:' + origin.address().port }, sessionId);
    await loaded;
    const evaluate = async expression => {
      const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
      return response.result.value;
    };

    await evaluate(bundle.outputFiles[0].text + '\n(' + mount.toString() + ')()');
    const key = async (key, code, number, text) => {
      const params = { key, code, windowsVirtualKeyCode: number, nativeVirtualKeyCode: number };
      await call('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...(text ? { text } : {}) }, sessionId);
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...params }, sessionId);
    };
    const state = () => evaluate(`({ checked:[...document.querySelectorAll('input[type=radio]:checked')].map(n => n.value),
      disabled:document.querySelector('[type=submit]').disabled, calls:fixtureCalls,
      input:[...document.querySelectorAll('.user-question-answer')].map(n => n.value),
      error:document.querySelector('.user-input-error').hidden ? '' : document.querySelector('.user-input-error').textContent,
      status:document.querySelector('[role=status]').textContent })`);

    await t.test('shows every question with no selected or submitted answer', async () => {
      await evaluate('fixtureReset()');
      assert.deepEqual(await state(), { checked:[], disabled:true, calls:[], input:['',''], error:'', status:'' });
      assert.equal(await evaluate("document.querySelectorAll('fieldset').length"), 2);
    });

    await t.test('native radio keyboard selection and free input require explicit submission', async () => {
      await evaluate("document.querySelector('input[type=radio]').focus()");
      await key(' ', 'Space', 32, ' ');
      await key('ArrowDown', 'ArrowDown', 40);
      await evaluate("document.querySelector('.user-question-answer').focus()");
      assert.deepEqual((await state()).checked, ['1'], 'tabbing through an empty free-answer field preserves the chosen option');
      await evaluate("fixtureFill(1, '我的补充方向')");
      const result = await state();
      assert.deepEqual(result.checked, ['1']);
      assert.equal(result.disabled, false);
      assert.equal(result.calls.length, 0);
      await key('Enter', 'Enter', 13, '\r');
      assert.equal((await state()).calls.length, 0, 'Enter in the free-answer textarea does not submit');
    });

    await t.test('live detail changes retain the form node, focus, selection and draft', async () => {
      const result = await evaluate(`(() => {
        const old = document.querySelector('.user-input');
        const field = document.querySelectorAll('.user-question-answer')[1];
        field.focus(); field.setSelectionRange(1,4);
        fixtureRender(true);
        return {same:old === document.querySelector('.user-input'), focused:document.activeElement === field,
          selection:[field.selectionStart,field.selectionEnd], value:field.value};
      })()`);
      assert.equal(result.same, true);
      assert.equal(result.focused, true);
      assert.deepEqual(result.selection, [1,4]);
      assert.match(result.value, /我的补充方向/);
    });

    await t.test('submits once while busy and retries an error without losing answers', async () => {
      await evaluate("fixtureFill(1, '我的补充方向'); document.querySelector('[type=submit]').click(); document.querySelector('.user-input').requestSubmit()");
      let result = await state();
      assert.equal(result.calls.length, 1);
      assert.deepEqual(result.calls[0], { path:'chats/chat-a/answer', body:{ messageId:'message-a', requestId:'request-a',
        answers:{direction:{answers:['修复可靠性']},notes:{answers:['我的补充方向']}} } });
      assert.equal(result.disabled, true);
      assert.equal(await evaluate("[...document.querySelectorAll('fieldset')].every(n => n.disabled)"), true);
      await evaluate("fixtureReject(new Error('连接中断，请重试')); new Promise(resolve => setTimeout(resolve,0))");
      result = await state();
      assert.equal(result.error, '连接中断，请重试');
      assert.equal(result.disabled, false);
      assert.deepEqual(result.input, ['', '我的补充方向']);
      await evaluate("document.querySelector('[type=submit]').click(); fixtureResolve({ok:true}); new Promise(resolve => setTimeout(resolve,0))");
      result = await state();
      assert.equal(result.calls.length, 2);
      assert.equal(result.error, '');
      assert.equal(result.disabled, true);
      assert.equal(result.status, '已提交，正在继续任务');
    });

    await t.test('navigation restores a pending draft, while completion removes active controls', async () => {
      await evaluate('fixtureReset(); fixtureFill(0,"自定方向"); document.querySelector("#row").replaceChildren(); fixtureRender()');
      assert.deepEqual((await state()).input, ['自定方向','']);
      const result = await evaluate(`(() => {
        const old = document.querySelector('.user-input');
        fixtureMessage.status='stopped'; delete fixtureMessage.details.userInput; fixtureRender();
        return {forms:document.querySelectorAll('.user-input').length, values:[...old.querySelectorAll('.user-question-answer')].map(n=>n.value)};
      })()`);
      assert.deepEqual(result, {forms:0,values:['','']});
    });

    await t.test('account reset clears secret drafts and prevents detached forms from submitting', async () => {
      const result = await evaluate(`(() => {
        fixtureReset(true); fixtureFill(0,' secret exact value ');
        const old = document.querySelector('.user-input');
        const input = old.querySelector('.user-question-answer');
        const type = input.type;
        fixtureController.reset(); old.dispatchEvent(new Event('submit',{cancelable:true}));
        fixtureRender();
        return {type, oldValue:input.value,newValue:document.querySelector('.user-question-answer').value,
          calls:fixtureCalls.length,checked:document.querySelectorAll('input:checked').length};
      })()`);
      assert.deepEqual(result, {type:'password',oldValue:'',newValue:'',calls:0,checked:0});
    });

    await t.test('only completed latest non-secret choices can send a separate message without altering the composer', async () => {
      await evaluate(`fixtureReset(); fixtureLatest=false;
        const q=fixtureMessage.details.userInput;
        fixtureMessage.details={followUpChoice:{requestId:'message-a',questions:q.questions}};
        fixtureRender();
        if (document.querySelector('.user-input')) throw new Error('choice appeared while running');
        fixtureMessage.status='done'; fixtureRender();
        if (document.querySelector('.user-input')) throw new Error('choice appeared on an older reply');
        fixtureLatest=true; fixtureRender();
        document.querySelector('#composer').value='先留着的草稿';
        document.querySelector('input[type=radio]').click();
        fixtureFill(1, '我的补充方向');`);
      assert.equal((await state()).calls.length, 0);
      assert.equal(await evaluate("document.querySelector('[type=submit]').textContent"), '发送答案');
      await evaluate("document.querySelector('[type=submit]').click(); document.querySelector('.user-input').requestSubmit()");
      const { calls:first, error } = await state();
      assert.equal(first.length, 1, error);
      assert.match(first[0].requestId, /^[\da-f-]{36}$/);
      assert.deepEqual(first[0], { path:'send', chatId:'chat-a', requestId:first[0].requestId,
        reply:{messageId:'message-a',requestId:'message-a',answers:{direction:{answers:['优化交互']},notes:{answers:['我的补充方向']}}} });
      await evaluate("fixtureReject(new Error('请重试')); new Promise(resolve => setTimeout(resolve,0))");
      await evaluate("document.querySelector('[type=submit]').click(); fixtureResolve({ok:true}); new Promise(resolve => setTimeout(resolve,0))");
      assert.deepEqual((await state()).calls, [first[0], first[0]], 'network retries preserve the send request identity');
      assert.equal(await evaluate("document.querySelector('#composer').value"), '先留着的草稿');
      assert.equal((await state()).status, '已作为新消息发送');
      await evaluate(`fixtureMessage.details.followUpChoice.questions[0].isSecret=true; fixtureRender()`);
      assert.equal(await evaluate("!!document.querySelector('.user-input')"), false);
    });

    await t.test('320px and desktop layouts keep long options and descriptions within the page', async () => {
      const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8') + '\n' +
        readFileSync(new URL('../conversation.css', import.meta.url), 'utf8');
      await evaluate(`document.head.append(Object.assign(document.createElement('style'),{textContent:${JSON.stringify(css)}}));fixtureReset();
        document.body.style.margin='0';document.body.style.padding='18px';document.body.style.height='auto';
        fixtureMessage.details.userInput.questions[0].options[0].description='VeryLongOptionDescriptionWithoutSpaces'.repeat(12);fixtureRender()`);
      for (const width of [320,390,1366]) {
        await call('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false}, sessionId);
        const result = await evaluate(`({width:innerWidth, scroll:document.documentElement.scrollWidth,
          form:document.querySelector('.user-input').getBoundingClientRect().right,
          answer:document.querySelector('.user-question-answer').getBoundingClientRect().right})`);
        assert.ok(result.scroll <= width, JSON.stringify(result));
        assert.ok(result.form <= width && result.answer <= width, JSON.stringify(result));
      }
    });
    await call('Browser.close');
  });

function mount() {
  document.body.innerHTML = '<div id="row"></div><textarea id="composer"></textarea>';
  globalThis.fixtureCalls = [];
  globalThis.fixtureController = createUserInput({ api(path, body) {
    fixtureCalls.push({path,body});
    return new Promise((resolve,reject) => {globalThis.fixtureResolve=resolve;globalThis.fixtureReject=reject;});
  }, sendFollowUp(chatId, reply, requestId) {
    fixtureCalls.push({path:'send',chatId,reply,requestId});
    return new Promise((resolve,reject) => {globalThis.fixtureResolve=resolve;globalThis.fixtureReject=reject;});
  } });
  globalThis.fixtureReset = (secret=false) => {
    fixtureController.reset(); fixtureCalls.length=0;
    globalThis.fixtureLatest = true;
    globalThis.fixtureMessage={id:'message-a',status:'running',details:{userInput:{requestId:'request-a',questions:secret ?
      [{id:'secret',header:'凭据',question:'输入临时凭据',isSecret:true,options:[]}] :
      [{id:'direction',header:'实施方向',question:'接下来优先优化哪一部分？',options:[
        {label:'优化交互',description:'先打磨界面与操作体验'}, {label:'修复可靠性',description:'先解决任务中断的问题'}]},
      {id:'notes',header:'补充',question:'还有哪些补充要求？',options:[]}]}}};
    document.querySelector('#row').replaceChildren();fixtureRender();
  };
  globalThis.fixtureRender = (withDetails=false) => {
    const row=document.querySelector('#row');
    const form=fixtureController.render('chat-a',fixtureMessage,fixtureLatest);
    const nodes=[];
    if(withDetails) nodes.push(Object.assign(document.createElement('p'),{textContent:'新进展'}));
    if(form) nodes.push(form);
    reconcileChildren(row,nodes);
  };
  globalThis.fixtureFill = (index,value) => {
    const field=document.querySelectorAll('.user-question-answer')[index];field.focus();field.value=value;
    field.dispatchEvent(new Event('input',{bubbles:true}));
  };
}
