import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { setImmediate as settle } from 'node:timers/promises';
import { createDot } from '../dot.mjs';
import { dotPreview } from '../dot-preview.mjs';
import { ApiError } from '../http.mjs';
import { upstreamDiagnostics, upstreamError } from '../upstream-errors.mjs';

const start = Date.parse('2027-01-01T10:00:00+08:00'); // Friday in Beijing.
const oneMinute = 60_000;

function fixture(t, { streamReply } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT, archived INTEGER DEFAULT 0);');
  const preferences = new Map([['dot.preferences',JSON.stringify({memory:'legacy'})]]);
  const tasks = [];
  const warnings = [];
  t.mock.method(console,'warn',(...args) => warnings.push(args));
  const state = { enabled:true, updating:false, configured:false, calls:0 };
  const args = {
    db, ApiError, uuid:/^[a-f0-9-]{36}$/, streamReply,
    providers:{
      configured: () => state.configured,
      current() {
        state.calls++;
        if (streamReply) return {};
        throw new Error('test provider unavailable');
      },
    },
    readValue:key => preferences.get(key), saveValue:(key,value) => preferences.set(key,value),
    authenticated:key => key === 'current', enabled:() => state.enabled, updating:() => state.updating,
    sendTask(body,key) {
      tasks.push({body,key});
      const id = body.chatId || randomUUID();
      if (!body.chatId) db.prepare('INSERT INTO chats(id,title) VALUES(?,?)').run(id,'开会前检查');
      return {id,queued:Boolean(body.chatId)};
    },
  };
  let dot = createDot(args);
  const invoke = (path,body,method='POST',key='current') =>
    dot.handle(method,'/api/dot'+path,body,new URLSearchParams(),key);
  const page = () => invoke('',{},'GET');
  t.after(async () => { await dot.close(); db.close(); });
  return {
    invoke, page, tasks, warnings, state, db,
    async restart() { await dot.close(); dot = createDot(args); },
    onTask(chat,message) { dot.onTask(chat,message); },
    subscribe(response,key = 'current') { dot.subscribe(response,key); },
  };
}

class Subscriber extends EventEmitter {
  packets = [];
  writableLength = 0;
  writableEnded = false;
  writeHead() { return this; }
  write(packet) {
    if (this.failWrite) throw new Error('private-network-error');
    this.packets.push(packet);
    return true;
  }
  end() {
    if (this.failEnd) throw new Error('private-network-end-error');
    this.writableEnded = true;
    this.emit('close');
  }
  destroy() { this.destroyed = true; this.emit('close'); }
}

test('Dot contains failed subscribers during streamed replies and keeps healthy subscribers running', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const f = fixture(t, { streamReply: async ({onText}) => {
    onText('正在整理任务。');
    await pending;
    return '请确认要交给 Codex 的任务。';
  } });
  f.state.configured = true;
  const bad = new Subscriber();
  const healthy = new Subscriber();
  f.subscribe(bad);
  f.subscribe(healthy);
  f.invoke('/send',{requestId:randomUUID(),prompt:'整理开发任务'});
  const seq = f.page().busy;
  bad.failWrite = bad.failEnd = true;
  try {
    assert.doesNotThrow(() => t.mock.timers.tick(90));
    assert.ok(healthy.packets.some(packet => packet.includes('正在整理任务。')));
    assert.equal(f.page().busy,seq);
    assert.equal(f.db.prepare('SELECT text FROM dot_messages WHERE seq=?').get(seq).text,'正在整理任务。');
    assert.doesNotThrow(() => bad.emit('error',new Error('private-socket-error')));
  } finally { finish(); }
  await settle();
  assert.equal(f.page().busy,null);
  assert.equal(f.page().messages.at(-1).status,'done');
  assert.ok(healthy.packets.some(packet => packet.includes('请确认要交给 Codex 的任务。')));
  assert.doesNotMatch(JSON.stringify(f.page()),/private-/);
});

test('a Dot transport error stays retryable without being mislabeled as a user stop', async t => {
  let attempts = 0;
  const f = fixture(t, { streamReply: async () => {
    if (++attempts === 1) throw new DOMException('private-timeout-detail','TimeoutError');
    return '已恢复，可以继续讨论。';
  } });
  f.state.configured = true;
  f.invoke('/send',{requestId:randomUUID(),prompt:'整理开发任务'});
  await settle();
  assert.equal(f.page().messages.at(-1).status,'error');
  assert.equal(f.page().busy,null);
  assert.doesNotMatch(JSON.stringify(f.page()),/private-timeout-detail/);
  f.invoke('/send',{requestId:randomUUID(),prompt:'继续整理开发任务'});
  await settle();
  assert.equal(f.page().messages.at(-1).status,'done');
  assert.equal(attempts,2);
});

test('Dot preserves partial text after an upstream disconnect without exposing diagnostics', async t => {
  const f = fixture(t, { streamReply: async ({onText}) => {
    onText('任务的第一步已经整理好了。');
    throw new Error('private-upstream-disconnect');
  } });
  f.state.configured = true;
  f.invoke('/send',{requestId:randomUUID(),prompt:'整理开发任务'});
  await settle();
  const reply = f.page().messages.at(-1);
  assert.equal(reply.status,'error');
  assert.match(reply.text,/^任务的第一步已经整理好了。\n\n暂时没能连上模型。/);
  assert.equal(f.page().busy,null);
  assert.doesNotMatch(JSON.stringify(f.page()),/private-upstream-disconnect/);
});

for (const [source, category, expected] of [
  ['测试请求只接受文本回复。', 'tool_output', /模型尝试调用工具.*未完成.*请重试/],
  ['认证失败，请检查密钥。', 'authentication', /认证失败.*API 密钥/],
  ['提供商仅允许指定客户端，当前请求的客户端类型未被接受，请检查渠道的客户端限制。',
    'client_restricted', /客户端.*限制/],
  ['提供商拒绝访问，请检查模型和接口权限。', 'permission', /模型和接口权限/],
  ['账户余额不足，请检查提供商的计费设置。', 'balance', /余额不足/],
  ['提供商请求受限，请稍后重试或检查额度。', 'rate_limited', /请求受限/],
  ['提供商暂时限流，已保留收到的内容，请稍后继续。', 'rate_limited', /暂时限流.*保留收到的内容/],
  ['提供商可用额度不足，请检查余额或用量上限后继续。', 'quota_exceeded', /可用额度不足/],
  ['模型服务返回了无效的流式数据，请检查接口协议。', 'protocol', /数据格式不兼容/],
  ['模型长时间未返回有效进度，请稍后重试。', 'timeout', /回复超时.*已结束/],
]) {
  test('Dot explains ' + category + ' failures and records only safe diagnostic metadata', async t => {
    const f = fixture(t, { streamReply: async ({onText}) => {
      onText('已收到的部分回复。');
      const error = new Error(source);
      error.code = 'private-api-key';
      error.cause = new Error('private-conversation https://private-provider.example');
      throw error;
    } });
    f.state.configured = true;
    f.invoke('/send',{requestId:randomUUID(),prompt:'private-user-prompt'});
    await settle();
    const reply = f.page().messages.at(-1);
    assert.equal(reply.status,'error');
    assert.match(reply.text,/^已收到的部分回复。\n\n/);
    assert.match(reply.text,expected);
    assert.equal(f.page().busy,null);
    assert.equal(f.warnings.length,1);
    const [label, detail] = f.warnings[0];
    assert.equal(label,'Dot 回复失败');
    assert.deepEqual(Object.keys(detail).sort(),['category','durationMs','seq']);
    assert.equal(detail.category,category);
    assert.equal(detail.seq,reply.seq);
    assert.ok(Number.isFinite(detail.durationMs) && detail.durationMs >= 0);
    assert.doesNotMatch(JSON.stringify([reply,f.warnings]),/private-/);
  });
}

test('Dot keeps partial text and the upstream error separate and redacts keys from both the page and logs', async t => {
  const source = upstreamError(400, { error: { code: 'session_request_limit_exceeded',
    type: 'invalid_request_error', message: 'Original upstream message.\nKey: offline-test-key' } },
    { secret: 'offline-test-key' });
  const f = fixture(t, { streamReply: async ({ onText }) => { onText('Partial Dot reply.'); throw source; } });
  f.state.configured = true;
  f.invoke('/send', { requestId:randomUUID(), prompt:'private-user-prompt' });
  await settle();
  const reply = f.page().messages.at(-1);
  const [label, detail] = f.warnings[0];
  assert.equal(label, 'Dot 回复失败');
  assert.equal(detail.category, 'context_full');
  assert.equal(reply.status, 'error');
  assert.equal(reply.text, 'Partial Dot reply.');
  assert.equal(reply.upstreamError.message, 'Original upstream message.\nKey: [redacted]');
  assert.equal(reply.upstreamError.code, 'session_request_limit_exceeded');
  const diagnostics = upstreamDiagnostics(source);
  assert.ok(diagnostics);
  for (const [key, value] of Object.entries(diagnostics)) {
    assert.deepEqual(detail[key === 'category' ? 'upstreamCategory' : key], value);
  }
  assert.doesNotMatch(JSON.stringify([reply, f.warnings]), /offline-test-key/);
  assert.doesNotMatch(JSON.stringify(f.warnings), /Original upstream message/);
});

test('Dot does not expose unknown diagnostics or treat appended text as a trusted error', async t => {
  const f = fixture(t, { streamReply: async () => {
    const error = new Error('认证失败，请检查密钥。 private-api-key private-user-prompt');
    error.category = 'authentication';
    error.upstreamCode = 'private-api-key';
    error.upstreamDiagnostics = { upstreamCode:'private-api-key' };
    throw error;
  } });
  f.state.configured = true;
  f.invoke('/send',{requestId:randomUUID(),prompt:'private-user-prompt'});
  await settle();
  const reply = f.page().messages.at(-1);
  assert.equal(reply.status,'error');
  assert.match(reply.text,/^暂时没能连上模型。/);
  assert.equal(f.warnings[0][1].category,'unknown');
  assert.doesNotMatch(JSON.stringify([reply,f.warnings]),/private-/);
});

test('Dot names a typed timeout without exposing its arbitrary message', async t => {
  const f = fixture(t, { streamReply: async () => {
    throw new DOMException('private-provider-timeout-detail','TimeoutError');
  } });
  f.state.configured = true;
  f.invoke('/send',{requestId:randomUUID(),prompt:'test'});
  await settle();
  const reply = f.page().messages.at(-1);
  assert.equal(reply.status,'error');
  assert.match(reply.text,/回复超时.*已结束/);
  assert.equal(f.warnings[0][1].category,'timeout');
  assert.doesNotMatch(JSON.stringify([reply,f.warnings]),/private-/);
});

test('Dot honors stop even when a provider resolves successfully in the same tick', async t => {
  const f = fixture(t, { streamReply: async () => 'last reply' });
  f.state.configured = true;
  f.invoke('/send',{requestId:randomUUID(),prompt:'test'});
  const seq = f.page().busy;
  f.invoke('/stop',{seq});
  await settle();
  assert.equal(f.page().messages.at(-1).status,'stopped');
  f.invoke('/send',{requestId:randomUUID(),prompt:'follow-up'});
  f.invoke('/stop',{seq});
  await settle();
  assert.equal(f.page().messages.at(-1).status,'done');
});

test('stopping Dot keeps the reply stopped without recording a provider failure', async t => {
  const f = fixture(t, { streamReply: async ({signal}) => {
    await new Promise((resolve,reject) => signal.addEventListener('abort',() =>
      reject(new DOMException('private-stop-detail','AbortError')),{once:true}));
  } });
  f.state.configured = true;
  f.invoke('/send',{requestId:randomUUID(),prompt:'test'});
  const seq = f.page().busy;
  f.invoke('/stop',{seq});
  await settle();
  const reply = f.page().messages.at(-1);
  assert.equal(reply.status,'stopped');
  assert.equal(reply.text,'');
  assert.deepEqual(f.warnings,[]);
});

test('Dot explains service restart interruptions while preserving partial replies outside its model context', async t => {
  let sentMessages;
  const f = fixture(t, { streamReply: async ({messages}) => {
    sentMessages = messages;
    return '可以接着整理任务。';
  } });
  f.db.prepare(`INSERT INTO dot_messages(role,kind,text,createdAt,status)
    VALUES ('assistant','reply',?,?,'running')`).run('已收到的部分回复。',Date.now());
  await f.restart();
  const interrupted = f.page().messages.at(-1);
  assert.equal(interrupted.status,'stopped');
  assert.match(interrupted.text,/^已收到的部分回复。\n\n服务重启/);
  f.state.configured = true;
  f.invoke('/send',{requestId:randomUUID(),prompt:'继续整理任务'});
  await settle();
  assert.doesNotMatch(JSON.stringify(sentMessages),/服务重启|已收到的部分回复/);
  assert.equal(f.page().messages.at(-1).status,'done');
});

test('Dot preserves an in-flight partial reply with a restart explanation on graceful shutdown', async t => {
  const f = fixture(t, { streamReply: async ({signal,onText}) => {
    onText('已收到的部分回复。');
    await new Promise((resolve,reject) => signal.addEventListener('abort',() =>
      reject(new DOMException('stopped','AbortError')),{once:true}));
  } });
  f.state.configured = true;
  f.invoke('/send',{requestId:randomUUID(),prompt:'整理开发任务'});
  await f.restart();
  const interrupted = f.page().messages.at(-1);
  assert.equal(interrupted.status,'stopped');
  assert.match(interrupted.text,/^已收到的部分回复。\n\n服务重启/);
  assert.equal(interrupted.text.match(/服务重启/g).length,1);
});

test('Dot keeps prior memory on partial saves and filters task notifications by status', t => {
  const {invoke,page,onTask,db} = fixture(t);
  const settings = {name:'七七',color:'jade',tone:'brief',instructions:'短句',issuesOnly:true,weekdays:true};
  invoke('/settings',settings,'PATCH');
  assert.equal(page().settings.memory,'legacy');
  assert.deepEqual(page().profile,{name:'七七',color:'jade'});
  const chat = {id:randomUUID(),title:'隔离任务'};
  db.prepare('INSERT INTO chats(id,title) VALUES(?,?)').run(chat.id,chat.title);
  onTask(chat,{status:'done'});
  assert.equal(page().messages.length,1);
  onTask(chat,{status:'done',details:{persistence:{state:'blocked'}}});
  assert.equal(page().messages.at(-1).kind,'attention');
  onTask(chat,{status:'error',text:'private task transcript'});
  assert.equal(page().messages.at(-1).kind,'failure');
  assert.doesNotMatch(JSON.stringify(page()),/private task transcript/);
  for (const invalid of [{tone:'unknown'},{color:'url(a)'},{name:' '},{memory:'a'.repeat(2001)},{weekdays:'true'}]) {
    assert.throws(() => invoke('/settings',invalid,'PATCH'),{status:400});
  }
  assert.equal(page().settings.name,'七七');
  db.prepare('DELETE FROM chats WHERE id=?').run(chat.id);
  assert.equal(page().messages.length,1);
});

test('Dot delegation binds the authenticated session and only sends the reviewed task once', t => {
  const {invoke,page,tasks,state} = fixture(t);
  const body = {requestId:randomUUID(),prompt:'仅检查进度',mode:'plan',readOnly:true};
  assert.throws(() => invoke('/delegate',body,'POST','other'),{status:401});
  for (const extra of [{sessionKey:'other'},{admin:true},{providerId:'other'},{followUp:'interrupt'}]) {
    assert.throws(() => invoke('/delegate',{...body,...extra}),{status:403});
  }
  state.enabled = false;
  assert.throws(() => invoke('/delegate',body),{status:401});
  state.enabled = true;
  state.updating = true;
  assert.throws(() => invoke('/delegate',body),{status:409});
  assert.throws(() => invoke('/settings',{name:'旧设置'},'PATCH'),{status:409});
  assert.throws(() => invoke('',{},'DELETE'),{status:409});
  state.updating = false;
  assert.throws(() => invoke('/delegate',{...body,mode:'invalid'}),{status:400});
  assert.equal(tasks.length,0);
  const {id} = invoke('/delegate',body);
  assert.equal(invoke('/delegate',body).id,id);
  assert.equal(tasks.length,1);
  assert.equal(tasks[0].key,'current');
  assert.equal(tasks[0].body.sessionKey,undefined);
  assert.equal(tasks[0].body.admin,undefined);
  assert.equal(tasks[0].body.prompt,body.prompt);
  assert.equal(page().messages.at(-1).chatId,id);
  const queued = {...body,requestId:randomUUID(),chatId:id};
  assert.equal(invoke('/delegate',queued).queued,true);
  assert.equal(invoke('/delegate',queued).queued,true);
  assert.equal(tasks.length,2);
});

test('Dot reminders survive restarts, pause while disabled, and only deliver once after downtime', async t => {
  t.mock.timers.enable({apis:['Date','setInterval'],now:start});
  const {invoke,page,restart,state,tasks} = fixture(t);
  const once = {id:randomUUID(),text:'回复同事',nextAt:start+oneMinute,repeat:'once'};
  invoke('/reminders',once,'PUT');
  invoke('/reminders',once,'PUT');
  const daily = {...once,id:randomUUID(),text:'检查进度',repeat:'daily'};
  invoke('/reminders',daily,'PUT');
  assert.equal(page().reminders.length,2);
  state.enabled = false;
  t.mock.timers.tick(oneMinute);
  assert.equal(page().messages.length,1);
  state.enabled = true;
  await restart();
  assert.equal(page().messages.filter(row => row.kind === 'reminder').length,2);
  await restart();
  assert.equal(page().messages.length,3);
  assert.equal(page().reminders.length,1);
  assert.equal(page().reminders[0].nextAt,daily.nextAt+86400000);
  invoke('/settings',{pause:true},'PATCH');
  invoke('/reminders',{...once,id:randomUUID(),nextAt:start+2*oneMinute},'PUT');
  t.mock.timers.tick(oneMinute);
  assert.equal(page().messages.length,3);
  invoke('/settings',{pause:false},'PATCH');
  t.mock.timers.tick(oneMinute);
  assert.equal(page().messages.length,4);
  t.mock.timers.setTime(start+10*86400000);
  await restart();
  assert.equal(page().messages.length,5);
  assert.equal(page().reminders[0].nextAt,daily.nextAt+10*86400000);
  invoke('/reminders',{id:daily.id},'DELETE');
  assert.deepEqual(page().reminders,[]);
  assert.equal(tasks.length,0);
});

test('Dot uses Beijing weekdays and keeps reminders separate from chat history', t => {
  t.mock.timers.enable({apis:['Date','setInterval'],now:start});
  const {invoke,page} = fixture(t);
  const item = {id:randomUUID(),text:'开会',nextAt:start+86400000,repeat:'weekdays'};
  invoke('/reminders',item,'PUT');
  invoke('',{},'DELETE');
  assert.equal(page().reminders[0].nextAt,start+3*86400000);
  assert.equal(page().messages.length,0);
  for (const invalid of [{nextAt:start},{repeat:'minute'},{text:''},{id:'invalid'}]) {
    assert.throws(() => invoke('/reminders',{...item,...invalid},'PUT'),{status:400});
  }
  assert.equal(page().reminders.length,1);
});

test('Dot advances edited weekly reminders once after an update spanning several weeks', async t => {
  t.mock.timers.enable({apis:['Date','setInterval'],now:start});
  const {invoke,page,restart,state} = fixture(t);
  const item = {id:randomUUID(),text:'初始安排',nextAt:start+oneMinute,repeat:'weekly'};
  invoke('/reminders',item,'PUT');
  invoke('/reminders',{...item,text:'新安排'},'PUT');
  state.updating = true;
  t.mock.timers.setTime(start+22*86400000);
  await restart();
  assert.equal(page().messages.length,1);
  state.updating = false;
  await restart();
  await restart();
  assert.equal(page().messages.length,2);
  assert.equal(page().messages[1].text,'新安排');
  assert.equal(page().reminders[0].nextAt,item.nextAt+28*86400000);
});

test('Dot only follows a read conversation once even when the provider fails or the app restarts', async t => {
  t.mock.timers.enable({apis:['Date','setInterval'],now:start});
  const {invoke,page,restart,state,db} = fixture(t);
  state.configured = true;
  invoke('/settings',{daily:false,idleMinutes:15},'PATCH');
  db.prepare("INSERT INTO dot_messages(role,kind,text,createdAt) VALUES ('assistant','reply','请稍后检查',?)").run(start);
  t.mock.timers.tick(15*oneMinute);
  assert.equal(state.calls,0);
  invoke('/seen',{seq:page().latest});
  t.mock.timers.tick(oneMinute);
  assert.equal(state.calls,1);
  await restart();
  t.mock.timers.tick(2*oneMinute);
  assert.equal(state.calls,1);
  assert.equal(page().unread,0);
  assert.equal(page().busy,null);
});

test('Dot skips check-ins on weekends and respects pause, account state and update locks', async t => {
  t.mock.timers.enable({apis:['Date','setInterval'],now:start});
  const {invoke,restart,state} = fixture(t);
  state.configured = true;
  invoke('/settings',{time:'10:01',weekdays:true,pause:true},'PATCH');
  t.mock.timers.tick(oneMinute);
  assert.equal(state.calls,0);
  state.updating = true;
  assert.throws(() => invoke('/settings',{pause:false},'PATCH'),{status:409});
  state.updating = false;
  invoke('/settings',{pause:false},'PATCH');
  state.enabled = false;
  t.mock.timers.tick(oneMinute);
  assert.equal(state.calls,0);
  state.enabled = true;
  state.updating = true;
  t.mock.timers.tick(oneMinute);
  assert.equal(state.calls,0);
  state.updating = false;
  t.mock.timers.tick(oneMinute);
  await restart();
  assert.equal(state.calls,1);
  t.mock.timers.setTime(start+86400000+oneMinute);
  await restart();
  assert.equal(state.calls,1);
  t.mock.timers.setTime(start+3*86400000+oneMinute);
  await restart();
  assert.equal(state.calls,2);
});

test('Dot removes common credentials and local paths from secondary displays', () => {
  for (const sample of ['密码：示例','口令 示例','password=示例','"api_key":"示例 内容"','Bearer 示例',
    '/Users/示例/file','/root/示例','C:\\示例\\test']) {
    assert.doesNotMatch(dotPreview(sample),/示例/);
  }
  assert.equal(dotPreview(' 已完成任务 '),'已完成任务');
  assert.equal(dotPreview(null),'');
});
