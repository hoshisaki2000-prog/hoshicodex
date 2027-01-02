import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import timers, { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ApiError } from '../http.mjs';
import { createProviders } from '../providers.mjs';

const frame = value => 'data: ' + JSON.stringify(value) + '\n\n';
const message = { type: 'message', role: 'assistant',
  content: [{ type: 'output_text', text: 'Offline response.' }] };
const input = () => [
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Complete the authorized private task.' }] },
  { type: 'function_call', call_id: 'done-tool', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
  { type: 'function_call_output', call_id: 'done-tool', output: 'already-completed-tool-result' },
];

function completion(protocol, compact = false) {
  if (compact) return { chunks: [JSON.stringify({ output: [message] })] };
  return protocol === 'chat'
    ? { chunks: [JSON.stringify({ choices: [{ message: { content: 'Offline response.' }, finish_reason: 'stop' }] })] }
    : { type: 'text/event-stream', chunks: [frame({ type: 'response.completed',
      response: { status: 'completed', output: [message] } })] };
}

async function fixture(t, { protocol = 'responses', rollover = true, respond } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hoshi-provider-no-compact-'));
  const previous = process.env.PANEL_MASTER_FILE;
  process.env.PANEL_MASTER_FILE = join(dir, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const db = new DatabaseSync(':memory:');
  const requests = [], logs = [], relays = [];
  t.mock.method(console, 'warn', (...values) => logs.push(values));
  t.mock.method(https, 'request', (options, callback) => {
    const request = new Writable({ write(bytes, encoding, next) {
      const body = JSON.parse(bytes);
      const recorded = { path: options.path, headers: options.headers, body };
      requests.push(recorded);
      const result = respond?.(recorded, requests) || completion(protocol, options.path.endsWith('/compact'));
      const response = Readable.from((async function* () {
        for (const value of result.chunks) {
          yield Buffer.from(value);
          if (result.delay) await delay(result.delay);
        }
      })());
      response.statusCode = result.status || 200;
      response.headers = { 'content-type': result.type || 'application/json', ...result.headers };
      callback(response);
      next();
    } });
    request.setTimeout = () => request;
    return request;
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const relay of relays) relay.close();
    t.mock.restoreAll(); syncBuiltinESMExports();
    db.close();
    if (previous === undefined) delete process.env.PANEL_MASTER_FILE;
    else process.env.PANEL_MASTER_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const providers = createProviders(db, ApiError);
  await providers.handle('POST', '/api/providers', {
    name: 'Offline provider', model: 'offline-model', protocol,
    baseUrl: 'https://1.1.1.1/v1', apiKey: 'offline-test-key', sessionLimit: 10,
    contextPolicies: rollover ? [{ model: 'offline-model', mode: 'rollover', contextWindow: 100000 }] : [],
  });
  async function relay(state = {}) {
    const handle = await providers.current().openRelay(t.signal, 'private-instructions');
    relays.push(handle);
    handle.setContextState({ threadId: 'main', previousCalls: { count: 0 }, ...state });
    return handle;
  }
  async function send(handle, { history = input(), thread = 'main', path = '/responses', extraBody = {} } = {}) {
    const response = await fetch(handle.url + path, { method: 'POST', signal: t.signal,
      headers: { authorization: 'Bearer ' + handle.token, 'thread-id': thread, 'session-id': 'main' },
      body: JSON.stringify({ input: history, stream: true, ...extraBody }) });
    let text = '', interrupted = false;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        text += new TextDecoder().decode(part.value);
      }
    } catch { interrupted = true; }
    assert.doesNotMatch(text, /private-upstream-error|offline-test-key/);
    return { status: response.status, text, interrupted };
  }
  return { providers, requests, logs, relay, send };
}

for (const protocol of ['responses', 'chat']) {
  for (const [kind, extraBody, extraInput] of [
    ['previous_response_id', { previous_response_id: 'server-owned-response' }],
    ['conversation object', { conversation: { id: 'server-owned-conversation' } }],
    ['conversation string', { conversation: 'server-owned-conversation' }],
    ['conversation_id', { conversation_id: 'server-owned-conversation' }],
    ['session_id', { session_id: 'server-owned-session' }],
    ['thread_id', { thread_id: 'server-owned-thread' }],
    ['item_reference', {}, { type: 'item_reference', id: 'server-owned-item' }],
  ]) {
    test(protocol + ' clears a stale checkpoint when the main request depends on ' + kind, async t => {
      const f = await fixture(t, { protocol });
      const relay = await f.relay();
      assert.equal((await f.send(relay)).status, 200);
      assert.deepEqual(relay.checkpointInput, input());
      relay.setContextState({ threadId: 'main', usage: { used: 80000, limit: 100000 } });
      const history = extraInput ? [...input(), extraInput] : input();
      assert.equal((await f.send(relay, { history, extraBody })).status, 400);
      assert.equal(relay.checkpointInput, undefined, 'server-owned context cannot reuse the previous local transcript');
      assert.equal(relay.error.sessionRolloverRequired, true);
      assert.equal(f.requests.length, 1, 'the request is gated before reaching the upstream');
      assert.doesNotMatch(JSON.stringify(f.logs), /server-owned|already-completed/);
    });
  }

  test(protocol + ' clears a stale checkpoint for a non-array server-owned main request', async t => {
    const f = await fixture(t, { protocol });
    const relay = await f.relay();
    assert.equal((await f.send(relay)).status, 200);
    assert.deepEqual(relay.checkpointInput, input());
    relay.setContextState({ threadId: 'main', usage: { used: 80000, limit: 100000 } });
    assert.equal((await f.send(relay, { history: 'only the latest user input',
      extraBody: { previous_response_id: 'server-owned-response' } })).status, 400);
    assert.equal(relay.checkpointInput, undefined);
    assert.equal(f.requests.length, 1);
  });

  test(protocol + ' rolls over at the configured window boundary and captures unmodified completed tool history', async t => {
    const f = await fixture(t, { protocol });
    const relay = await f.relay({ usage: { used: 80000, limit: Number.MAX_SAFE_INTEGER }, mode: 'standard' });
    const history = input();
    const result = await f.send(relay, { history });
    assert.equal(result.status, 400);
    assert.equal(f.requests.length, 0);
    assert.deepEqual(relay.checkpointInput, history);
    assert.equal(relay.checkpointInput.some(item => JSON.stringify(item).includes('private-instructions')), false);
    assert.equal(relay.error.sessionRolloverRequired, true);
    assert.equal(relay.error.preemptiveRollover, true);
    assert.equal(relay.error.preemptiveCompaction, undefined);
    assert.equal(relay.failureSignal.aborted, false);
    assert.doesNotMatch(JSON.stringify(f.logs), /private|already-completed|offline-test-key/);
  });

  test(protocol + ' permits the last request below the reserved session boundary and gates the following request', async t => {
    const f = await fixture(t, { protocol });
    const counts = [];
    const relay = await f.relay({ usage: { used: 79999, limit: Number.MAX_SAFE_INTEGER },
      previousCalls: { count: 8 }, onChange: value => counts.push(value), mode: 'early' });
    assert.equal((await f.send(relay)).status, 200);
    assert.deepEqual(counts.at(-1), { count: 9, estimated: false, threshold: 9 });
    relay.setContextState({ threadId: 'main', usage: { used: 79999, limit: Number.MAX_SAFE_INTEGER }, mode: 'standard' });
    assert.equal((await f.send(relay)).status, 400);
    assert.equal(f.requests.length, 1);
    assert.equal(relay.error.nearCallLimit, true);
    assert.equal(relay.error.sessionRolloverRequired, true);
  });

  test(protocol + ' blocks dedicated and native compaction before contacting the provider', async t => {
    const f = await fixture(t, { protocol });
    for (const [path, compacting] of [['/responses/compact', false], ['/responses', true]]) {
      const relay = await f.relay({ compacting });
      const result = await f.send(relay, { path });
      assert.equal(result.status, 400);
      assert.equal(relay.error.compactionDisabled, true);
      assert.equal(relay.error.sessionRolloverRequired, true);
      assert.equal(relay.error.compactionFailure, undefined);
    }
    assert.equal(f.requests.length, 0);
  });

  test(protocol + ' child requests cannot replace a checkpoint or report their limit as a main-thread failure', async t => {
    const f = await fixture(t, { protocol, respond: request => request.headers['thread-id'] === 'child'
      ? { status: 422, chunks: [JSON.stringify({ error: { code: 'session_turn_limit_exceeded', message: 'private-upstream-error' } })] }
      : undefined });
    const relay = await f.relay();
    const history = input();
    assert.equal((await f.send(relay, { history })).status, 200);
    const captured = structuredClone(relay.checkpointInput);
    assert.equal((await f.send(relay, { thread: 'child', history: [{ role: 'user', content: 'child-private-task' }] })).status, 400);
    assert.equal(relay.error, undefined);
    assert.deepEqual(relay.checkpointInput, captured);
    assert.equal((await f.send(relay, { thread: 'child', path: '/responses/compact' })).status, 400);
    assert.equal(relay.error, undefined);
    assert.deepEqual(relay.checkpointInput, captured);
    assert.equal(f.requests.length, 2, 'child compaction is rejected locally too');
  });

  for (const code of ['context_length_exceeded', 'session_turn_limit_exceeded']) {
    for (const streaming of [false, true]) {
      test(protocol + ' explicit ' + code + ' before exposure requires a new session, SSE=' + streaming, async t => {
        const f = await fixture(t, { protocol, respond: () => streaming
          ? { type: 'text/event-stream', chunks: [frame({ error: { code, message: 'private-upstream-error' } })] }
          : { status: 422, chunks: [JSON.stringify({ error: { code, message: 'private-upstream-error' } })] } });
        const relay = await f.relay();
        assert.equal((await f.send(relay)).status, 400);
        assert.equal(relay.error.sessionRolloverRequired, true);
        assert.deepEqual(relay.checkpointInput, input());
        assert.equal(f.requests.length, 1, 'ordinary work is never replayed by the relay');
        assert.equal(relay.failureSignal.aborted, false);
      });
    }
  }

  for (const [status, code] of [[401, 'context_length_exceeded'], [403, 'session_turn_limit_exceeded'], [429, 'rate_limit_exceeded']]) {
    test(protocol + ' authentication, access, and rate restrictions never request rollover, HTTP=' + status, async t => {
      let clock = 0;
      if (status === 429) {
        t.mock.method(Date, 'now', () => clock);
        t.mock.method(timers, 'setTimeout', async (ms, value, { signal } = {}) => {
          signal?.throwIfAborted();
          clock += ms;
          return value;
        });
      }
      const f = await fixture(t, { protocol, respond: () => ({ status, headers: { 'retry-after': '61' },
        chunks: [JSON.stringify({ error: { code, message: 'private-upstream-error offline-test-key' } })] }) });
      const relay = await f.relay();
      assert.equal((await f.send(relay)).status, 400);
      assert.equal(relay.error.sessionRolloverRequired, undefined);
      assert.equal(f.requests.length, status === 429 ? 3 : 1);
      if (status === 429) {
        assert.equal(clock, 180_000);
        assert.equal(relay.error.upstreamRetryExhausted, true);
      }
      assert.doesNotMatch(JSON.stringify(f.logs), /private-upstream-error|offline-test-key/);
    });
  }

  test(protocol + ' retries count toward the session boundary and stop before a second upstream attempt', async t => {
    const f = await fixture(t, { protocol, respond: () => ({ status: 503,
      chunks: [JSON.stringify({ error: { code: 'server_error' } })] }) });
    const counts = [], retries = [];
    const relay = await f.relay({ previousCalls: { count: 8 }, onChange: value => counts.push(value) });
    relay.retryEvents.addEventListener('retry', event => retries.push(event.detail));
    assert.equal((await f.send(relay)).status, 400);
    assert.equal(f.requests.length, 1);
    assert.equal(relay.error.sessionRolloverRequired, true);
    assert.equal(relay.error.nearCallLimit, true);
    assert.deepEqual(counts, [{ count: 9, estimated: false, threshold: 9 }]);
    assert.equal(retries.length, 1);
    assert.equal(relay.failureSignal.aborted, false);
  });

  test(protocol + ' an exposed response is never replayed or marked for automatic rollover', async t => {
    const f = await fixture(t, { protocol, respond: () => ({ type: 'text/event-stream', delay: 20, chunks: protocol === 'responses' ? [
      frame({ type: 'response.output_text.delta', delta: 'public partial output' }),
      frame({ type: 'response.failed', response: { error: { code: 'session_turn_limit_exceeded' } } }),
    ] : [
      frame({ choices: [{ delta: { content: 'public partial output' } }] }),
      frame({ error: { code: 'session_turn_limit_exceeded' } }),
    ] }) });
    const relay = await f.relay();
    const result = await f.send(relay);
    assert.equal(result.status, 200);
    assert.match(result.text, /public partial output/);
    assert.equal(f.requests.length, 1);
    assert.equal(relay.error.sessionTurnLimitExceeded, true);
    assert.equal(relay.error.sessionRolloverRequired, undefined);
  });
}

test('models using compaction keep their existing threshold and dedicated compaction path', async t => {
  const f = await fixture(t, { rollover: false });
  const relay = await f.relay({ usage: { used: 80000, limit: 100000 }, mode: 'standard' });
  assert.equal((await f.send(relay)).status, 200);
  relay.setContextState({ threadId: 'main', usage: { used: 85000, limit: 100000 }, mode: 'standard' });
  assert.equal((await f.send(relay)).status, 400);
  assert.equal(relay.error.preemptiveCompaction, true);
  assert.equal(relay.error.sessionRolloverRequired, undefined);
  relay.setContextState({ threadId: 'main', compacting: true });
  assert.equal((await f.send(relay, { path: '/responses/compact' })).status, 200);
  assert.equal(f.requests.length, 2);
  assert.equal(relay.checkpointInput, undefined);
});
