import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { createTaskAlerts, describeTaskAlerts, mergeTaskAlerts } from '../task-notifications.mjs';

const task = (id, patch = {}) => ({ id, title:'Task ' + id, running:true, pendingInput:null, ...patch });

test('initial pending questions alert once, while historical results stay silent', () => {
  const alerts = createTaskAlerts();
  const chats = [task('a',{pendingInput:'question-1'}), task('b',{running:false,status:'done'})];
  const events = alerts.observe(chats);
  assert.deepEqual(events.map(event => [event.kind,event.chat.id]), [['input','a']]);
  assert.equal(describeTaskAlerts(events).status, '任务等待你回答');
  assert.deepEqual(alerts.observe(chats), []);
  assert.deepEqual(alerts.observe(chats.map(chat => ({...chat}))), []);
  assert.equal(describeTaskAlerts([]), null);
});

test('a new question in the same task alerts after an answer without replaying an old request', () => {
  const alerts = createTaskAlerts();
  assert.equal(alerts.observe([task('a',{pendingInput:'question-1'})]).length,1);
  assert.deepEqual(alerts.observe([task('a')]),[]);
  assert.deepEqual(alerts.observe([task('a',{pendingInput:'question-1'})]),[]);
  const events = alerts.observe([task('a',{pendingInput:'question-2'})]);
  assert.equal(events.length,1);
  assert.equal(events[0].chat.pendingInput,'question-2');
  assert.deepEqual(alerts.observe([task('a',{running:false,pendingInput:'question-3',status:'stopped'})]),[]);
});

test('completion and failure preserve the existing observed-running requirement', () => {
  const alerts = createTaskAlerts();
  alerts.observe([task('a'),task('b'),task('c')]);
  const events = alerts.observe([task('a',{running:false,status:'done'}),task('b',{running:false,status:'error'}),
    task('c',{running:false,status:'stopped'})]);
  assert.deepEqual(events.map(event => [event.kind,event.chat.id]),[['result','a'],['result','b']]);
  assert.equal(describeTaskAlerts(events).status,'2 个任务已有结果');
  assert.deepEqual(alerts.observe([task('a',{running:false,status:'done'})]),[]);
});

test('pending answers take priority over results and only task titles enter visible text', () => {
  const alerts = createTaskAlerts();
  alerts.observe([task('a')]);
  const events = alerts.observe([task('a',{running:false,status:'error'}),task('b',{pendingInput:'question-2',
    questions:['private question'],answers:['private answer']}),task('c',{pendingInput:'question-3'})]);
  const description = describeTaskAlerts(events);
  assert.equal(description.target.id,'b');
  assert.equal(description.status,'2 个任务等待你回答，1 个任务已有结果');
  assert.doesNotMatch(description.text,/private|question-/);
  assert.equal(describeTaskAlerts([{kind:'result',chat:task('a',{status:'error'})}]).text,'任务遇到问题 · Task a');
});

test('reset isolates account histories and request IDs are scoped to a task', () => {
  const alerts = createTaskAlerts();
  assert.equal(alerts.observe([task('a',{pendingInput:'shared'}),task('b',{pendingInput:'shared'})]).length,2);
  alerts.reset();
  const events=alerts.observe([task('a',{pendingInput:'shared'}),task('b',{running:false,status:'done'})]);
  assert.deepEqual(events.map(event => [event.kind,event.chat.id]),[['input','a']]);
});

test('hidden-page alerts merge without duplication and drop questions already answered elsewhere', () => {
  const waiting = {kind:'input',chat:task('a',{pendingInput:'question-1'})};
  const result = {kind:'result',chat:task('b',{running:false,status:'done'})};
  assert.deepEqual(mergeTaskAlerts([waiting],[waiting,result],[waiting.chat,result.chat]),[waiting,result]);
  assert.deepEqual(mergeTaskAlerts([waiting,result],[],[task('a'),result.chat]),[result]);
  assert.deepEqual(mergeTaskAlerts([waiting],[],[]),[]);
  const next={kind:'input',chat:task('a',{pendingInput:'question-2'})};
  assert.deepEqual(mergeTaskAlerts([waiting],[next],[next.chat]),[next]);
});


const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find(path => path && existsSync(path));

test('settings delivers page and system task alerts without replaying questions or crossing accounts',
  { skip:!chromePath, timeout:30_000 }, async t => {
    const script = await build({ stdin:{contents:"import {createSettings} from './settings.js';globalThis.createSettings=createSettings;",
      resolveDir:new URL('..',import.meta.url).pathname},bundle:true,write:false,format:'iife' });
    const html = readFileSync(new URL('../index.html',import.meta.url),'utf8');
    const browser = spawn(chromePath,['--headless','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking',
      '--no-first-run','--remote-debugging-pipe','about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
    t.after(() => browser.kill());
    let sequence=0,buffer='';
    const pending = new Map();
    browser.stdio[4].on('data',chunk => {
      buffer+=chunk;
      let end;
      while ((end=buffer.indexOf('\0'))!==-1) {
        const packet=buffer.slice(0,end);buffer=buffer.slice(end+1);
        if (!packet) continue;
        const response=JSON.parse(packet),request=pending.get(response.id);
        if (!request) continue;
        pending.delete(response.id);
        if (response.error) request.reject(new Error(response.error.message));
        else request.resolve(response.result);
      }
    });
    const rejectPending=error => {for(const request of pending.values()) request.reject(error)};
    browser.on('error',rejectPending);
    browser.on('exit',() => rejectPending(new Error('Headless browser exited')));
    const call=(method,params={},sessionId) => new Promise((resolve,reject) => {
      const id=++sequence;pending.set(id,{resolve,reject});
      browser.stdio[3].write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+'\0');
    });
    const target=await call('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await call('Target.attachToTarget',{targetId:target.targetId,flatten:true});
    const evaluate=async expression => {
      const response=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);
      assert.equal(response.exceptionDetails,undefined,JSON.stringify(response.exceptionDetails));
      return response.result.value;
    };
    await evaluate(script.outputFiles[0].text+'\n('+mountAlerts.toString()+')('+JSON.stringify(html)+')');
    await evaluate("fixtureSettings.observeTasks([fixtureTask('a',{pendingInput:'q1'})]);fixtureSettings.observeTasks([fixtureTask('a',{pendingInput:'q1'})])");
    assert.deepEqual(await evaluate('fixtureToasts'),['任务等待你回答 · Task a']);
    await evaluate("fixtureHidden=true;fixtureSettings.observeTasks([fixtureTask('a',{pendingInput:'q2'})]);fixtureSettings.observeTasks([fixtureTask('a')]);fixtureHidden=false;document.dispatchEvent(new Event('visibilitychange'))");
    assert.equal(await evaluate('fixtureToasts.length'),1,'answered background questions never create stale page alerts');
    await evaluate("fixtureHidden=true;fixtureSettings.observeTasks([fixtureTask('a',{pendingInput:'q3'})]);fixtureHidden=false;document.dispatchEvent(new Event('visibilitychange'))");
    assert.equal(await evaluate('fixtureToasts.length'),2);
    await evaluate("fixtureConfigure('off');fixtureSettings.observeTasks([fixtureTask('b',{pendingInput:'q4'})])");
    assert.equal(await evaluate('fixtureToasts.length'),2,'off disables pending-question alerts');
    await evaluate("fixtureConfigure('system');fixtureHidden=true;fixtureSettings.observeTasks([fixtureTask('c',{pendingInput:'secret-id'})]);fixtureSettings.observeTasks([fixtureTask('c',{pendingInput:'secret-id'})])");
    assert.deepEqual(await evaluate('fixtureNotices.map(n=>({title:n.title,body:n.options.body}))'),[{title:'HoshiCodex',body:'任务等待你回答'}]);
    await evaluate('fixtureNotices[0].onclick()');
    assert.equal(await evaluate('location.hash'),'#/c');
    await evaluate("fixtureSettings.setAccount({id:'member',role:'member'});location.hash='#/';fixtureNotices[0].onclick()");
    assert.equal(await evaluate('location.hash'),'#/','an old notification cannot navigate after an account switch');
    assert.equal(await evaluate('fixtureNotices[0].closed'),true);
    await evaluate("fixtureHidden=false;fixtureSettings.open('editor')");
    assert.equal(await evaluate(`document.querySelectorAll('select[aria-label="任务提醒"]').length`),1);
    assert.equal(await evaluate(`document.querySelector('select[aria-label="侧边栏中的对话"] option[value=needsInput]').textContent`),'待回答');
    await call('Browser.close');
  });

function mountAlerts(html) {
  document.documentElement.innerHTML=html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'');
  const storage=new Map();
  Object.defineProperty(window,'localStorage',{value:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)},configurable:true});
  globalThis.fixtureHidden=false;
  Object.defineProperty(document,'hidden',{get:()=>fixtureHidden,configurable:true});
  globalThis.fixtureNotices=[];globalThis.fixtureToasts=[];
  globalThis.Notification=class {
    static permission='granted';
    static async requestPermission(){return 'granted'}
    constructor(title,options){this.title=title;this.options=options;fixtureNotices.push(this)}
    close(){this.closed=true}
  };
  const $=selector=>document.querySelector(selector);
  const el=(tag,className='',text)=>Object.assign(document.createElement(tag),{className,...(text===undefined?{}:{textContent:text})});
  const icon=()=>document.createElementNS('http://www.w3.org/2000/svg','svg');
  document.querySelectorAll('[data-i]').forEach(node=>node.replaceWith(icon()));
  globalThis.fixtureSettings=createSettings({$,el,icon,api:async()=>({}),tools:{mode:'default'},openSheet(){},option(){},
    toast:text=>fixtureToasts.push(text),report(){},logout(){},onTheme(){}});
  globalThis.fixtureConfigure=mode=>{
    storage.set('codex-ui:owner',JSON.stringify({alertMode:mode}));
    fixtureSettings.setAccount({id:'owner',role:'admin'});
  };
  globalThis.fixtureTask=(id,patch={})=>({id,title:'Task '+id,running:true,pendingInput:null,...patch});
  fixtureConfigure('page');
}
