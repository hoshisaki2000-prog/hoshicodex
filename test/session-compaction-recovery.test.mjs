import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { createProviders } from '../providers.mjs';
import { ApiError } from '../http.mjs';

const identityNames = ['session-id', 'thread-id', 'conversation-id', 'session_id', 'thread_id', 'conversation_id'];
const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const refusal = (status = 422, code = 'session_request_limit_exceeded') => ({ status,
  chunks: [JSON.stringify({ error: { code, message: 'private-upstream-error offline-test-key' } })] });
const message = text => ({ id: 'offline-' + text.length, type: 'message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }] });
function completion(item = message('Complete offline summary.'), id = 'offline-response') {
  return { type: 'text/event-stream', chunks: [
    frame({ type: 'response.created', response: { id, status: 'in_progress', output: [] } }),
    frame({ type: 'response.output_item.done', output_index: 0, item }),
    frame({ type: 'response.completed', response: { id, status: 'completed', output: [item],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } }),
  ] };
}
const input = () => ({ input: [
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Finish the authorized offline task.' }] },
  { type: 'function_call', call_id: 'completed-call', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
  { type: 'function_call_output', call_id: 'completed-call', output: 'already completed offline tool' },
], tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
tool_choice: 'auto', prompt_cache_key: 'main', stream: true });

async function fixture(t, { respond, protocol = 'responses' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-session-summary-'));
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex/config.toml'), '[features]\nplugins=false\nremote_plugin=false\n');
  const saved = Object.fromEntries(['NODE_ENV', 'CODEX_BIN', 'PANEL_MASTER_FILE'].map(key => [key, process.env[key]]));
  process.env.PANEL_MASTER_FILE = join(home, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const db = new DatabaseSync(':memory:');
  const requests = [], logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  t.mock.method(https, 'request', (options, callback) => {
    const request = new Writable({ write(bytes, encoding, next) {
      const body = JSON.parse(bytes);
      const recorded = { path: options.path, headers: options.headers, body };
      requests.push(recorded);
      Promise.resolve().then(() => respond?.(recorded, requests)).then(result => {
        if (options.signal?.aborted) { request.destroy(options.signal.reason); next(); return; }
        result ||= completion();
        const response = Readable.from(result.chunks.map(chunk => Buffer.from(chunk)));
        response.statusCode = result.status || 200;
        response.headers = { 'content-type': result.type || 'application/json', ...result.headers };
        callback(response);
        next();
      }, next);
    } });
    request.setTimeout = () => request;
    const abort = () => request.destroy(options.signal.reason);
    options.signal?.addEventListener('abort', abort, { once: true });
    request.on('close', () => options.signal?.removeEventListener('abort', abort));
    return request;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    db.close(); rmSync(home, { recursive: true, force: true });
  });
  const providers = createProviders(db, ApiError);
  await providers.handle('POST', '/api/providers', { name: 'offline provider', protocol, model: 'offline-model',
    apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1' });
  const provider = providers.current();
  async function relay(signal = t.signal) {
    const handle = await provider.openRelay(signal);
    handle.setContextState({ threadId: 'main', compacting: true, mode: 'standard' });
    t.after(() => handle.close());
    return handle;
  }
  async function send(handle, { body = input(), path = '/responses', headers = Object.fromEntries(identityNames.map(key => [key, 'main'])), signal = t.signal } = {}) {
    const response = await fetch(handle.url + path, { method: 'POST', signal,
      headers: { authorization: 'Bearer ' + handle.token, ...headers }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  }
  return { home, provider, requests, logs, relay, send };
}

test('a rejected main summary renews only the upstream identity and commits it after a complete summary', async t => {
  const f = await fixture(t, { respond: request => request.headers['session-id'] === 'main' ? refusal() : completion() });
  const relay = await f.relay();
  const result = await f.send(relay);
  assert.equal(result.status, 200);
  assert.match(result.text, /Complete offline summary/);
  assert.doesNotMatch(result.text, /private|offline-test-key/);
  assert.equal(f.requests.length, 2);
  const renewed = f.requests[1].headers['session-id'];
  assert.notEqual(renewed, 'main');
  for (const key of identityNames) assert.equal(f.requests[1].headers[key], renewed);
  assert.equal(f.requests[1].body.prompt_cache_key, renewed);
  assert.deepEqual(f.requests[1].body.input, f.requests[0].body.input);
  assert.deepEqual(f.requests[1].body.tools, []);
  relay.setContextState({ threadId: 'main', compacting: false, mode: 'standard' });
  await f.send(relay);
  assert.equal(f.requests[2].headers['thread-id'], renewed);
  assert.equal(f.requests[2].body.prompt_cache_key, renewed);
  assert.deepEqual(f.requests[2].body.tools, input().tools);
  await f.send(relay, { headers: { 'thread-id': 'child', 'session-id': 'main' } });
  assert.equal(f.requests[3].headers['session-id'], 'main');
  assert.equal(f.requests[3].headers['thread-id'], 'child');
  assert.equal(f.requests[3].body.prompt_cache_key, 'main');
  assert.doesNotMatch(JSON.stringify(f.logs), /private|offline-test-key/);
});

test('a dedicated compact endpoint can renew the provider session without changing the compacted history', async t => {
  const f = await fixture(t, { respond: request => request.headers['session-id'] === 'main' ? refusal() : {
    chunks: [JSON.stringify({ output: [{ type: 'compaction', encrypted_content: 'offline-checkpoint' }] })],
  } });
  const relay = await f.relay();
  const result = await f.send(relay, { path: '/responses/compact' });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.text).output[0].encrypted_content, 'offline-checkpoint');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[0].body.input, f.requests[1].body.input);
});

test('a late summary refusal remains private while only the summary is retried', async t => {
  const f = await fixture(t, { respond: request => request.headers['session-id'] !== 'main' ? completion() : {
    type: 'text/event-stream', chunks: [
      frame({ type: 'response.output_text.delta', delta: 'discarded private partial summary' }),
      frame({ type: 'response.failed', response: { error: { code: 'session_turn_limit_exceeded' } } }),
    ],
  } });
  const result = await f.send(await f.relay());
  assert.equal(result.status, 200);
  assert.doesNotMatch(result.text, /discarded private/);
  assert.equal(f.requests.length, 2);
});

test('Chat summaries renew a refused session while preserving completed tool messages', async t => {
  const f = await fixture(t, { protocol: 'chat', respond: request => request.headers['session-id'] === 'main' ? refusal() : {
    chunks: [JSON.stringify({ choices: [{ message: { content: 'Complete offline Chat summary.' }, finish_reason: 'stop' }] })],
  } });
  const result = await f.send(await f.relay());
  assert.equal(result.status, 200);
  assert.match(result.text, /Complete offline Chat summary/);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(request => request.path.endsWith('/chat/completions')));
  assert.ok(f.requests.every(request => request.body.messages.some(message => message.role === 'tool' &&
    message.content === 'already completed offline tool')));
  assert.ok(f.requests.every(request => request.body.tools === undefined));
});

test('ordinary work requests are never replayed to renew a provider session', async t => {
  const f = await fixture(t, { respond: request => request.headers['session-id'] === 'main' ? refusal() : completion() });
  const relay = await f.relay();
  relay.setContextState({ threadId: 'main', compacting: false, mode: 'standard' });
  assert.equal((await f.send(relay)).status, 400);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].body.tools, input().tools);
  assert.equal(relay.error.sessionTurnLimitExceeded, true);
  relay.setContextState({ threadId: 'main', compacting: true, mode: 'standard' });
  assert.equal((await f.send(relay)).status, 200);
  assert.equal(f.requests.length, 3);
  assert.equal(relay.error, undefined, 'only a fully validated summary clears the previous work-request failure');
});

test('a second session refusal cannot loop or commit the candidate identity', async t => {
  const f = await fixture(t, { respond: () => refusal() });
  const relay = await f.relay();
  assert.equal((await f.send(relay)).status, 400);
  assert.equal(f.requests.length, 2);
  assert.equal(relay.error.sessionTurnLimitExceeded, true);
  assert.equal((await f.send(relay)).status, 400);
  assert.equal(f.requests.length, 3, 'one identity recovery per compaction phase, including another CLI summary attempt');
  assert.equal(f.requests[2].headers['session-id'], 'main');
});

test('an incomplete renewed summary does not commit its candidate identity', async t => {
  const f = await fixture(t, { respond: request => request.headers['session-id'] === 'main' ? refusal() : {
    type: 'text/event-stream', chunks: [frame({ type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    } })],
  } });
  const relay = await f.relay();
  assert.equal((await f.send(relay)).status, 400);
  assert.equal(f.requests.length, 2);
  relay.setContextState({ threadId: 'main', compacting: false, mode: 'standard' });
  await f.send(relay);
  assert.equal(f.requests[2].headers['session-id'], 'main');
});

test('a tool returned in the renewed summary is rejected before CLI exposure', async t => {
  const f = await fixture(t, { respond: request => request.headers['session-id'] === 'main' ? refusal() : completion({
    id: 'forbidden-call', type: 'function_call', call_id: 'forbidden-call', name: 'exec_command', arguments: '{"cmd":"pwd"}',
  }) });
  const relay = await f.relay();
  const result = await f.send(relay);
  assert.equal(result.status, 400);
  assert.doesNotMatch(result.text, /forbidden-call|pwd/);
  assert.equal(f.requests.length, 2);
  assert.equal(relay.failureSignal.aborted, true);
});

test('a dedicated compact tool output is rejected before its candidate identity is committed', async t => {
  const f = await fixture(t, { respond: request => request.headers['session-id'] === 'main' ? refusal() : {
    chunks: [JSON.stringify({ output: [{ id: 'forbidden-call', type: 'function_call',
      call_id: 'forbidden-call', name: 'exec_command', arguments: '{"cmd":"pwd"}' }] })],
  } });
  const relay = await f.relay();
  const result = await f.send(relay, { path: '/responses/compact' });
  assert.equal(result.status, 400);
  assert.doesNotMatch(result.text, /forbidden-call|pwd/);
  assert.equal(f.requests.length, 2);
  relay.setContextState({ threadId: 'main', compacting: false, mode: 'standard' });
  await f.send(relay);
  assert.equal(f.requests[2].headers['session-id'], 'main');
});

test('an oversized buffered Chat summary fails even after its completion callback', async t => {
  // The upstream JSON remains below the reader limit; the adapter repeats this
  // escaped text in its Responses terminal events and exceeds the buffer limit.
  const text = '\\'.repeat(2 * 1024 * 1024);
  const f = await fixture(t, { protocol: 'chat', respond: request => request.headers['session-id'] === 'main' ? refusal() : {
    chunks: [JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })],
  } });
  const relay = await f.relay();
  const result = await f.send(relay);
  assert.equal(result.status, 400);
  assert.ok(result.text.length < 500);
  assert.match(result.text, /摘要过长/);
  assert.equal(f.requests.length, 2);
  assert.equal(relay.error.compactionFailure, true);
});

for (const extra of [{ previous_response_id: 'server-response' }, { conversation: { id: 'server-conversation' } }]) {
  test('a committed session cannot be applied to a later server-managed context ' + Object.keys(extra)[0], async t => {
    const f = await fixture(t, { respond: request => request.headers['session-id'] === 'main' ? refusal() : completion() });
    const relay = await f.relay();
    assert.equal((await f.send(relay)).status, 200);
    relay.setContextState({ threadId: 'main', compacting: false, mode: 'standard' });
    const result = await f.send(relay, { body: { ...input(), ...extra } });
    assert.equal(result.status, 400);
    assert.match(result.text, /服务端上下文/);
    assert.equal(f.requests.length, 2);
  });
}

test('an unrelated prompt cache key stays unchanged across provider session renewal', async t => {
  const f = await fixture(t, { respond: request => request.headers['session-id'] === 'main' ? refusal() : completion() });
  assert.equal((await f.send(await f.relay(), { body: { ...input(), prompt_cache_key: 'independent-cache' } })).status, 200);
  assert.deepEqual(f.requests.map(request => request.body.prompt_cache_key), ['independent-cache', 'independent-cache']);
});

for (const renew of [false, true]) {
  for (const [label, output] of [
    ['empty output', []],
    ['reasoning without an assistant summary', [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'private reasoning only' }] }]],
    ['preserved user input without a summary', [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'original user request' }] }]],
    ['blank assistant text', [message(' \n\t ')]],
  ]) {
    test((renew ? 'renewed' : 'original') + ' native summary rejects ' + label + ' without changing the provider identity', async t => {
      let checkingIdentity = false;
      const f = await fixture(t, { respond: request => {
        if (checkingIdentity) return completion();
        if (renew && request.headers['session-id'] === 'main') return refusal();
        return { type: 'text/event-stream', chunks: [frame({ type: 'response.completed',
          response: { status: 'completed', output } })] };
      } });
      const relay = await f.relay();
      const result = await f.send(relay);
      assert.equal(result.status, 400);
      assert.match(result.text, /未返回有效的上下文摘要/);
      assert.equal(f.requests.length, renew ? 2 : 1);
      assert.equal(relay.error.compactionFailure, true);
      checkingIdentity = true;
      relay.setContextState({ threadId: 'main', compacting: false, mode: 'standard' });
      assert.equal((await f.send(relay)).status, 200);
      assert.equal(f.requests.at(-1).headers['session-id'], 'main');
    });
  }
  for (const [label, output] of [
    ['empty encrypted content with preserved user input', [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'original user request' }] },
      { type: 'compaction', encrypted_content: ' \n ' },
    ]],
    ['reasoning without a summary', [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'private reasoning only' }] }]],
    ['preserved user and developer inputs', [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'original user request' }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'original developer instruction' }] },
    ]],
    ['blank assistant text', [message(' \n\t ')]],
  ]) {
    test((renew ? 'renewed' : 'original') + ' dedicated compact rejects ' + label + ' without changing the provider identity', async t => {
      let checkingIdentity = false;
      const f = await fixture(t, { respond: request => {
        if (checkingIdentity) return completion();
        if (renew && request.headers['session-id'] === 'main') return refusal();
        return { chunks: [JSON.stringify({ output })] };
      } });
      const relay = await f.relay();
      const result = await f.send(relay, { path: '/responses/compact' });
      assert.equal(result.status, 400);
      assert.match(result.text, /未返回有效的上下文压缩数据/);
      assert.equal(f.requests.length, renew ? 2 : 1);
      assert.equal(relay.error.compactionFailure, true);
      checkingIdentity = true;
      relay.setContextState({ threadId: 'main', compacting: false, mode: 'standard' });
      assert.equal((await f.send(relay)).status, 200);
      assert.equal(f.requests.at(-1).headers['session-id'], 'main');
    });
  }
  test((renew ? 'renewed' : 'original') + ' Chat summary rejects blank assistant text', async t => {
    const f = await fixture(t, { protocol: 'chat', respond: request => renew && request.headers['session-id'] === 'main' ? refusal() : {
      chunks: [JSON.stringify({ choices: [{ message: { content: ' \n\t ' }, finish_reason: 'stop' }] })],
    } });
    const result = await f.send(await f.relay());
    assert.equal(result.status, 400);
    assert.match(result.text, /未返回有效的上下文摘要/);
    assert.equal(f.requests.length, renew ? 2 : 1);
  });
}

for (const [label, status, code] of [
  ['authentication', 401, 'session_turn_limit_exceeded'],
  ['permission', 403, 'session_turn_limit_exceeded'],
  ['quota', 429, 'insufficient_quota'],
  ['rate limit', 429, 'rate_limit_exceeded'],
  ['context length', 400, 'context_length_exceeded'],
]) {
  test(label + ' errors do not renew provider sessions', async t => {
    const f = await fixture(t, { respond: () => ({ ...refusal(status, code), headers: { 'retry-after': '3600' } }) });
    assert.equal((await f.send(await f.relay())).status, 400);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers['session-id'], 'main');
  });
}

for (const [label, body, headers] of [
  ['previous response', { ...input(), previous_response_id: 'server-response' }],
  ['stored conversation', { ...input(), conversation: { id: 'server-conversation' } }],
  ['body conversation identity', { ...input(), conversation_id: 'server-conversation' }],
  ['conflicting identity aliases', input(), { 'session-id': 'main', session_id: 'unrelated', 'thread-id': 'main' }],
  ['child thread', input(), { 'session-id': 'main', 'thread-id': 'child' }],
  ['unscoped request', input(), {}],
]) {
  test(label + ' does not migrate an ambiguous or server-managed context', async t => {
    const f = await fixture(t, { respond: () => refusal() });
    assert.equal((await f.send(await f.relay(), { body, ...(headers ? { headers } : {}) })).status, 400);
    assert.equal(f.requests.length, 1);
  });
}

test('canceling after the provider refusal does not start a renewed summary', async t => {
  const controller = new AbortController();
  const f = await fixture(t, { respond: () => { controller.abort(); return refusal(); } });
  const relay = await f.relay(controller.signal);
  const pending = f.send(relay, { signal: controller.signal });
  await assert.rejects(pending);
  assert.equal(f.requests.length, 1);
});
