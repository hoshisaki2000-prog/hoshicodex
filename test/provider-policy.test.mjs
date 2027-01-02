import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable, Writable } from 'node:stream';
import timers, { setImmediate } from 'node:timers/promises';
import { createProviders } from '../providers.mjs';
import { ApiError } from '../http.mjs';

// Keep the panel's authenticated relay and the chat conversion real. Intercept
// the provider request so that the test cannot send messages to the network.
async function fixture(t, protocol, reject = () => null, respond) {
  const requests = [];
  t.mock.method(timers, 'setTimeout', async (ms, value, { signal } = {}) => {
    signal?.throwIfAborted();
    return value;
  });
  t.mock.method(https, 'request', (options, callback) => {
    const req = new Writable({
      write(bytes, encoding, next) {
        const body = JSON.parse(bytes);
        requests.push(body);
        const failure = reject(body);
        const compact = options.path.endsWith('/responses/compact');
        const result = protocol === 'chat'
          ? JSON.stringify({choices:[{ message:{ content:'ok' }, finish_reason:'stop' }]})
          : compact ? JSON.stringify({ output: [{ type: 'message', role: 'assistant',
              content: [{ type: 'output_text', text: 'Offline compacted context.' }] }] })
          : 'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Offline response."}]}]}}\n\n';
        const response = respond?.(body) || Readable.from([Buffer.from(failure ? JSON.stringify(failure) : result)]);
        response.statusCode = failure?.status || 200;
        response.headers = { 'content-type': compact ? 'application/json' : 'text/event-stream' };
        callback(response);
        next();
      },
    });
    req.setTimeout = () => req;
    return req;
  });
  syncBuiltinESMExports();
  const dir = mkdtempSync(join(tmpdir(), 'hoshi-policy-'));
  const db = new DatabaseSync(':memory:');
  const previous = process.env.PANEL_MASTER_FILE;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.PANEL_MASTER_FILE;
    else process.env.PANEL_MASTER_FILE = previous;
    db.close();
    rmSync(dir, {recursive:true, force:true});
  });
  process.env.PANEL_MASTER_FILE = join(dir, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const providers = createProviders(db, ApiError);
  await providers.handle('POST', '/api/providers', {
    protocol, model:'test-model', name:'offline', apiKey:'offline-test-key', baseUrl:'https://1.1.1.1/v1',
  });
  async function send(provider, { textOnly = false, compact = false } = {}) {
    const relay = await (textOnly ? provider.openTextRelay : provider.openRelay)(t.signal, 'test');
    try {
      const res = await fetch(relay.url + (compact ? '/responses/compact' : '/responses'), {
        method:'POST', headers:{authorization:'Bearer ' + relay.token},
        body: JSON.stringify({input:'hello', service_tier:'priority', reasoning:{effort:'low',summary:'auto'}}),
      });
      const content = await res.text();
      assert.doesNotMatch(content, /private-upstream/);
      return { status:res.status, error:relay.error };
    } finally { relay.close(); }
  }
  return { providers, requests, send };
}

async function relayRequest(relay, headers = {}, path = '/responses', input = 'private-prompt') {
  const response = await fetch(relay.url + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + relay.token, ...headers },
    body: JSON.stringify({ input, stream: true }),
  });
  return { status: response.status, text: await response.text() };
}

for (const [mode, limit] of [['adaptive',75],['early',50],['standard',null]]) {
  test(mode + ' counts main-thread calls independently from tool batches and child threads', async t => {
    const { providers } = await fixture(t, 'responses');
    const relay = await providers.current().openRelay(t.signal, 'test');
    t.after(() => relay.close());
    const counts = [];
    const state = { threadId: 'main', usage: { used: 38, limit: 100 }, mode,
      previousCalls: { count: (limit || 100)-1 }, onChange: calls => counts.push(calls) };
    const send = async (input, thread = 'main', compacting = false) => {
      relay.setContextState({ ...state, compacting });
      return (await relayRequest(relay, { session_id: thread }, '/responses', input)).status;
    };
    const batch = Array.from({length: limit || 100}, (_,i) => ({
      type: i%2 ? 'custom_tool_call_output' : 'function_call_output', call_id: 'tool-'+i,
    }));
    assert.equal(await send(batch,'child'), 200);
    assert.equal(counts.length, 0);
    assert.equal(await send([]), 200);
    assert.deepEqual(counts, [{ count:limit || 100, estimated:false, threshold:limit }]);
    assert.equal(await send(batch), limit ? 400 : 200);
    if (!limit) return;
    assert.equal(relay.error.nearCallLimit, true);
    assert.equal(relay.error.progressSinceCompact, true);
    assert.equal(await send(batch,'main',true), 200);
    assert.equal(await send(batch), 200);
    assert.equal(await send(batch), 200);
    assert.deepEqual(counts.map(c => c.count), [limit, 0, 1, 2]);
  });
}

test('a provider-specific budget seeds legacy calls once from history after the last summary', async t => {
  const { providers } = await fixture(t, 'responses');
  const id = providers.current().id;
  for (const sessionLimit of [0,1.5,10001,'100']) {
    await assert.rejects(providers.handle('POST','/api/providers',{id,sessionLimit}), {status:400});
  }
  await providers.handle('POST','/api/providers',{id,sessionLimit:20});
  const saved = await providers.handle('POST','/api/providers',{id,name:'renamed'});
  assert.equal(saved.providers[0].sessionLimit,20);
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  const counts = [];
  relay.setContextState({ threadId:'main', onChange: calls => counts.push(calls) });
  const history = [{ role:'assistant' },{ type:'compaction' },{ role:'assistant' },
    ...Array(13).fill({type:'function_call_output'})];
  assert.equal((await relayRequest(relay,{session_id:'main'},'/responses',history)).status,200);
  assert.deepEqual(counts.at(-1),{count:15,estimated:true,threshold:15});
  relay.setContextState({ threadId:'main' });
  assert.equal((await relayRequest(relay,{session_id:'main'})).status,400);
});

test('a nearly full main thread is stopped before its next upstream request without retrying or closing the relay', async t => {
  const { providers, requests } = await fixture(t, 'responses');
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  const retries = [];
  relay.retryEvents.addEventListener('retry', event => retries.push(event.detail));
  relay.setContextState({ threadId: 'main-thread', usage: { used: 84999, limit: 100000 }, compacting: false });
  assert.equal((await relayRequest(relay, { session_id: 'main-thread' })).status, 200);
  relay.setContextState({ threadId: 'main-thread', usage: { used: 85000, limit: 100000 }, compacting: false });
  for (const name of ['session_id', 'session-id', 'thread-id', 'conversation-id', 'conversation_id', 'thread_id']) {
    const response = await relayRequest(relay, { [name]: 'main-thread' });
    assert.equal(response.status, 400);
    assert.equal(relay.error.contextWindowExceeded, true);
    assert.equal(relay.error.preemptiveCompaction, true);
    assert.equal(relay.error.retryable, undefined);
    assert.doesNotMatch(response.text, /private-prompt|main-thread/);
  }
  assert.equal(requests.length, 1);
  assert.deepEqual(retries, []);
  assert.equal(relay.failureSignal.aborted, false);
  // A local context rejection must leave the same relay usable for recovery.
  relay.setContextState({ threadId: 'main-thread', compacting: true });
  assert.equal((await relayRequest(relay, { session_id: 'main-thread' }, '/responses/compact')).status, 200);
  assert.equal(requests.length, 2);
});

test('context gating leaves child threads, missing or conflicting identifiers, and compaction requests available', async t => {
  const { providers, requests } = await fixture(t, 'responses');
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  const full = { threadId: 'main-thread', usage: { used: 90000, limit: 100000 }, compacting: false };
  relay.setContextState(full);
  for (const headers of [{}, { session_id: 'child-thread' },
    { session_id: 'main-thread', 'thread-id': 'child-thread' }, { session_id: 'main-thread, child-thread' }]) {
    assert.equal((await relayRequest(relay, headers)).status, 200);
  }
  assert.equal((await relayRequest(relay, { session_id: 'main-thread' }, '/responses/compact')).status, 200);
  relay.setContextState({ ...full, compacting: true });
  assert.equal((await relayRequest(relay, { session_id: 'main-thread' })).status, 200);
  assert.equal(requests.length, 6);
  assert.equal(relay.failureSignal.aborted, false);
});

test('context state replaces stale usage and cannot reassign the main thread to a child', async t => {
  const { providers, requests } = await fixture(t, 'responses');
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  const full = { threadId: 'main-thread', usage: { used: 90000, limit: 100000 }, compacting: false };
  relay.setContextState(full);
  relay.setContextState({ ...full, threadId: 'child-thread' });
  assert.equal((await relayRequest(relay, { session_id: 'child-thread' })).status, 200);
  assert.equal((await relayRequest(relay, { session_id: 'main-thread' })).status, 400);
  for (const usage of [undefined, null, { used: 90000, limit: 0 },
    { used: 90000, limit: Number.MAX_SAFE_INTEGER + 1 }, { used: '90000', limit: 100000 },
    { used: 1.5, limit: 1 }, { used: -1, limit: 1 }]) {
    relay.setContextState({ ...full, usage });
    assert.equal((await relayRequest(relay, { session_id: 'main-thread' })).status, 200);
  }
  assert.equal(requests.length, 8);
});

test('text probes do not apply a CLI context gate', async t => {
  const { providers, requests } = await fixture(t, 'responses');
  const relay = await providers.current().openTextRelay(t.signal, 'test');
  t.after(() => relay.close());
  relay.setContextState({ threadId: 'main-thread', usage: { used: 100000, limit: 100000 }, compacting: false });
  assert.equal((await relayRequest(relay, { session_id: 'main-thread' })).status, 200);
  assert.equal(requests.length, 1);
});

for (const protocol of ['responses', 'chat']) {
test(protocol + ' follow-up waits for delayed CLI usage before checking the context boundary', async t => {
  const { providers, requests } = await fixture(t, protocol);
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  relay.setContextState({ threadId: 'main-thread' });
  assert.equal((await relayRequest(relay, { 'thread-id': 'main-thread' })).status, 200);
  const next = relayRequest(relay, { 'thread-id': 'main-thread' });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(requests.length, 1, 'the next HTTP request cannot overtake its stdout usage snapshot');
  relay.setContextState({ threadId: 'main-thread', usage: { used: 85000, limit: 100000 } });
  assert.equal((await next).status, 400);
  assert.equal(requests.length, 1);
  assert.equal(relay.error.preemptiveCompaction, true);
});
}

test('a wrapper without usage notifications proceeds after the bounded snapshot wait', async t => {
  const { providers, requests } = await fixture(t, 'responses');
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  relay.setContextState({ threadId: 'main-thread' });
  await relayRequest(relay, { 'thread-id': 'main-thread' });
  const started = Date.now();
  assert.equal((await relayRequest(relay, { 'thread-id': 'main-thread' })).status, 200);
  assert.ok(Date.now() - started < 2000);
  assert.equal(requests.length, 2);
});

test('a context update leaves an already started generation running and gates only the following request', async t => {
  const upstream = new PassThrough();
  t.after(() => upstream.destroy());
  upstream.write('data: {"type":"response.output_text.delta","delta":"public progress"}\n\n');
  const { providers, requests } = await fixture(t, 'responses', () => null, () => upstream);
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  relay.setContextState({ threadId: 'main-thread', usage: { used: 1000, limit: 100000 }, compacting: false });
  const response = await fetch(relay.url + '/responses', { method: 'POST',
    headers: { authorization: 'Bearer ' + relay.token, session_id: 'main-thread' },
    body: JSON.stringify({ input: 'hello', stream: true }) });
  const completed = response.text();
  relay.setContextState({ threadId: 'main-thread', usage: { used: 90000, limit: 100000 }, compacting: false });
  assert.equal(relay.failureSignal.aborted, false);
  assert.equal(upstream.destroyed, false);
  upstream.end('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n');
  assert.match(await completed, /public progress/);
  assert.equal((await relayRequest(relay, { session_id: 'main-thread' })).status, 400);
  assert.equal(requests.length, 1);
});

for (const main of [true,false]) {
test('a relay preserves semantic timeouts after pipeline closes the client stream, main=' + main, { timeout: 5000 }, async t => {
  let upstream;
  const { providers } = await fixture(t, 'responses', () => null, () => {
    upstream = new PassThrough();
    upstream.write('data: {"type":"response.reasoning.delta","delta":"offline progress"}\n\n');
    return upstream;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  if (main) relay.setContextState({ threadId: 'main' });
  const response = await fetch(relay.url + '/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + relay.token, session_id: 'main' },
    body: JSON.stringify({ input: 'hello', stream: true }),
  });
  const done = response.text().catch(() => {});
  t.mock.timers.tick(main ? 119_000 : 299_000);
  assert.equal(upstream.destroyed, false);
  upstream.write(': gateway heartbeat\n\n');
  await setImmediate();
  t.mock.timers.tick(1000);
  for (let i = 0; i < 10 && !relay.terminalError; i++) await setImmediate();
  assert.equal(relay.failureSignal.aborted, false, 'the prior output can drain before the relay is stopped');
  assert.equal(relay.error, relay.terminalError);
  assert.equal(relay.error.upstreamOutputStarted, true);
  assert.match(relay.error.message, /长时间未返回有效进度/);
  assert.equal(upstream.destroyed, true);
  await done;
});
}

for (const protocol of ['responses', 'chat']) {
  test(protocol + ' relay reports private model progress without forwarding its content in recovery signals', async t => {
    const upstream = new PassThrough();
    t.after(() => upstream.destroy());
    upstream.write(': connected\n\n');
    const requested = Promise.withResolvers();
    const { providers } = await fixture(t, protocol, () => null, () => { requested.resolve(); return upstream; });
    const relay = await providers.current().openRelay(t.signal, 'test');
    t.after(() => relay.close());
    let progress = 0;
    relay.progressEvents.addEventListener('progress', event => {
      assert.deepEqual(Object.keys(event), []);
      progress++;
    });
    const pendingResponse = fetch(relay.url + '/responses', {
      method: 'POST', headers: { authorization: 'Bearer ' + relay.token },
      body: JSON.stringify({ input: 'hello', stream: true }),
    });
    await requested.promise;
    upstream.write(': heartbeat\n\ndata: {"type":"heartbeat"}\n\n');
    await setImmediate();
    assert.equal(progress, 0);
    const event = protocol === 'responses'
      ? { type: 'response.reasoning.delta', delta: 'private-model-reasoning' }
      : { choices: [{ delta: { reasoning_content: 'private-model-reasoning' } }] };
    upstream.write('data: ' + JSON.stringify(event) + '\n\n');
    const response = await pendingResponse;
    const done = response.text();
    assert.equal(progress, 1);
    upstream.write('data: ' + JSON.stringify(protocol === 'responses'
      ? { type: 'response.completed', response: { status: 'completed', output: [] } }
      : { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\n');
    await done;
    assert.ok(progress >= 1);
  });
}

for (const protocol of ['responses','chat']) {
  const effortOf = body => protocol === 'chat' ? body.reasoning_effort : body.reasoning?.effort;
  test(protocol + ' applies task settings to CLI and text turns, without affecting Dot', async t => {
    const { providers, requests, send } = await fixture(t, protocol);
    for (const textOnly of [false, true]) {
      const fast = providers.current({ effort:'ultra', fastMode:true });
      assert.equal((await send(fast,{textOnly})).status, 200);
      assert.equal(requests.at(-1).service_tier, 'priority');
      assert.equal(effortOf(requests.at(-1)), 'xhigh');
      const regular = providers.current({ effort:'xhigh', fastMode:false });
      assert.equal((await send(regular,{textOnly})).status, 200);
      assert.equal(requests.at(-1).service_tier, undefined);
      assert.equal(effortOf(requests.at(-1)), 'xhigh');
      if (protocol === 'responses') assert.equal(requests.at(-1).reasoning.summary, 'auto');
    }
    await send(providers.current(),{textOnly:true});
    assert.equal(requests.at(-1).service_tier, undefined);
    assert.equal(effortOf(requests.at(-1)), 'low');
    assert.equal(requests.length, 5);
  });

  test(protocol + ' negotiates rejected settings per task and keeps safe notices', async t => {
    const param = protocol === 'chat' ? 'reasoning_effort' : 'reasoning.effort';
    const { providers, requests, send } = await fixture(t, protocol, body => {
      if (body.service_tier) return {status:422, error:{message:'Unsupported parameter: service_tier'}};
      if (effortOf(body) !== 'high') return {status:400, error:{param,code:'unsupported_value',message:'private-upstream'}};
    });
    const notices = [];
    const policy = { effort:'ultra', fastMode:true, onPolicyNotice:note => notices.push(note) };
    const task = providers.current(policy);
    assert.equal((await send(task)).status, 200);
    assert.equal((await send(task)).status, 200);
    assert.deepEqual(requests.map(effortOf), ['xhigh','xhigh','high','high']);
    assert.deepEqual(requests.map(body => Boolean(body.service_tier)), [true,false,false,false]);
    assert.match(notices.at(-1), /快速模式.*高/);
    assert.doesNotMatch(notices.join(''), /private-upstream/);
    await send(providers.current(policy));
    assert.equal(effortOf(requests[4]), 'xhigh');
    assert.equal(requests[4].service_tier, 'priority');
  });
}

test('continuation detects model changes, credential rotation, switching and deletion', async t => {
  const { providers } = await fixture(t, 'responses');
  const first = providers.current({ effort:'ultra' });
  const { id } = first;
  assert.equal(first.isCurrent(), true);
  await providers.handle('POST', '/api/providers/activate', {id, model:'second-model'});
  assert.equal(first.isCurrent(), false);
  const second = providers.current();
  await providers.handle('POST', '/api/providers', {id, apiKey:'new-offline-key'});
  assert.equal(second.isCurrent(), false);
  const rotated = providers.current();
  await providers.handle('POST', '/api/providers', {
    protocol:'chat', model:'test-model', name:'other', apiKey:'other-offline-key', baseUrl:'https://1.1.1.1/v1',
  });
  assert.equal(rotated.isCurrent(), false);
  const other = providers.current();
  assert.equal(other.isCurrent(), true);
  await providers.handle('DELETE', '/api/providers/' + other.id);
  assert.equal(other.isCurrent(), false);
});

test('HTTP 200 with an SSE rate-limit failure retries its empty prelude before publishing output', async t => {
  let attempts = 0;
  const { providers, requests, send } = await fixture(t, 'responses', () => null, () => {
    attempts++;
    const event = attempts === 1
      ? { type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'private-upstream' } } }
      : { type: 'response.completed', response: { status: 'completed', output: [] } };
    return Readable.from(['data: {"type":"response.created"}\n\n', 'data: ' + JSON.stringify(event) + '\n\n']);
  });
  assert.equal((await send(providers.current())).status, 200);
  assert.equal(requests.length, 2);
});

for (const [code, expected] of [
  ['client_not_allowed', /客户端类型未被接受/],
  ['permission_denied', /模型和接口权限/],
]) {
  test('HTTP 403 ' + code + ' has a safe, specific message without retrying', async t => {
    const { providers, requests, send } = await fixture(t, 'responses', () => ({
      status: 403, error: { code, type: 'permission_error', message: 'private-upstream offline-test-key' },
    }));
    const result = await send(providers.current());
    assert.equal(result.status, 400);
    assert.match(result.error.message, expected);
    assert.doesNotMatch(result.error.message, /private-upstream|offline-test-key/);
    assert.equal(requests.length, 1);
  });
}

test('a connection reset before generation is retried without exposing or repeating output', async t => {
  let attempts = 0;
  const { providers, requests, send } = await fixture(t, 'responses', () => null, () => {
    attempts++;
    return Readable.from((async function* () {
      yield 'data: {"type":"response.created"}\n\n';
      if (attempts === 1) throw Object.assign(new Error('private-upstream'), { code: 'ECONNRESET' });
      yield 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n';
    })());
  });
  assert.equal((await send(providers.current())).status, 200);
  assert.equal(requests.length, 2);
});

test('HTTP and SSE context errors retain the compaction signal without retrying the same input', async t => {
  let streaming = false;
  const detail = { code: 'context_length_exceeded', message: 'private-upstream' };
  const { providers, requests, send } = await fixture(t, 'responses', () => streaming ? null : { status: 413, error: detail },
    () => streaming ? Readable.from(['data: ' + JSON.stringify({ type: 'response.failed', response: { error: detail } }) + '\n\n']) : null);
  for (const value of [false, true]) {
    streaming = value;
    const result = await send(providers.current());
    assert.equal(result.status, 400);
    assert.equal(result.error.contextWindowExceeded, true);
    assert.equal(result.error.retryable, undefined);
  }
  assert.equal(requests.length, 2);
});

test('unsupported Chat parameter drops reasoning_effort in a single retry', async t => {
  const { providers, requests, send } = await fixture(t, 'chat', body => {
    if (body.reasoning_effort) return {status:400, error:{code:'unsupported_parameter',param:'reasoning_effort'}};
  });
  const { status } = await send(providers.current({effort:'xhigh'}));
  assert.equal(status, 200);
  assert.deepEqual(requests.map(body => body.reasoning_effort), ['xhigh',undefined]);
});

test('does not retry unrelated validation errors, session limits or invalid compaction settings', async t => {
  let failure;
  const { providers, requests, send } = await fixture(t, 'responses', () => failure);
  for (const [status, code, param] of [[400,'invalid_request_error','model'],
    [422,'session_turn_limit_exceeded','reasoning.effort'], [429,'insufficient_quota','service_tier']]) {
    failure = {status, error:{code,param,message:'private-upstream'}};
    const reply = await send(providers.current({effort:'ultra',fastMode:true}));
    assert.equal(reply.status, 400);
    assert.equal(Boolean(reply.error.sessionTurnLimitExceeded), code === 'session_turn_limit_exceeded');
  }
  failure = {status:400, error:{param:'reasoning.effort'}};
  await send(providers.current({effort:'ultra'}), {compact:true});
  assert.equal(requests.length, 4);
  assert.equal(requests.at(-1).service_tier, undefined);
  assert.equal(requests.at(-1).reasoning.effort, 'low');
});

for (const protocol of ['responses', 'chat']) {
  test(protocol + ' relay retries temporary failures before exposing output and reports recovery', async t => {
    let attempts = 0;
    const { providers, requests } = await fixture(t, protocol, () => {
      attempts++;
      return attempts < 3 ? { status: attempts === 1 ? 503 : 429, error: { code: 'rate_limit_exceeded' } } : null;
    });
    const relay = await providers.current().openRelay(t.signal, 'test');
    t.after(() => relay.close());
    const notices = [];
    relay.retryEvents.addEventListener('retry', event => notices.push(event.detail));
    const response = await fetch(relay.url + '/responses', { method: 'POST',
      headers: { authorization: 'Bearer ' + relay.token }, body: JSON.stringify({ input: 'hello', stream: true }) });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(requests.length, 3);
    assert.ok(requests.every(body => body.model === 'test-model'));
    assert.deepEqual(notices.map(value => value.attempt), [2, 3]);
    assert.equal(relay.failureSignal.aborted, false);
    assert.equal(relay.error, undefined);
  });
}

test('an exhausted upstream outage aborts the CLI relay after fifteen attempts instead of multiplying CLI retries', async t => {
  const { providers, requests } = await fixture(t, 'responses', () => ({ status: 503 }));
  const relay = await providers.current().openRelay(t.signal, 'test');
  t.after(() => relay.close());
  const response = await fetch(relay.url + '/responses', { method: 'POST',
    headers: { authorization: 'Bearer ' + relay.token }, body: JSON.stringify({ input: 'hello' }) });
  assert.equal(response.status, 400);
  await response.text();
  assert.equal(requests.length, 15);
  assert.equal(relay.failureSignal.aborted, true);
  assert.equal(relay.error.upstreamRetryExhausted, true);
});

for (const protocol of ['responses', 'chat']) {
  for (const status of [409, 429]) {
    test(protocol + ' HTTP ' + status + ' recovers on its fifteenth attempt without ending the task', async t => {
      let attempts = 0;
      const { providers, requests } = await fixture(t, protocol, () => ++attempts < 15
        ? { status, error: status === 409
          ? { type: 'upstream_error', message: 'Upstream request failed' }
          : { code: 'rate_limit_exceeded' } }
        : null);
      const relay = await providers.current().openRelay(t.signal, 'test');
      t.after(() => relay.close());
      const notices = [];
      relay.retryEvents.addEventListener('retry', event => notices.push(event.detail));
      const response = await fetch(relay.url + '/responses', { method: 'POST',
        headers: { authorization: 'Bearer ' + relay.token }, body: JSON.stringify({ input: 'hello', stream: true }) });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(requests.length, 15);
      assert.deepEqual(notices.map(value => value.attempt), Array.from({ length: 14 }, (_, index) => index + 2));
      assert.ok(notices.every(value => value.maxAttempts === 15));
      assert.equal(relay.failureSignal.aborted, false);
      assert.equal(relay.error, undefined);
    });
  }
}
