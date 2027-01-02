import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import timers, { setImmediate } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { createProviders, upstreamError } from '../providers.mjs';
import { ApiError } from '../http.mjs';
import { upstreamDiagnostics, upstreamReply } from '../upstream-errors.mjs';

const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const success = () => [frame({ type: 'response.output_text.delta', delta: 'Offline complete reply.' }),
  frame({ type: 'response.completed', response: { status: 'completed', output: [] } })];
const requestBody = { model: 'untrusted-model', stream: true, input: [{ type: 'message', role: 'user',
  content: [{ type: 'input_text', text: 'Continue the offline task.' }] }] };

async function fixture(t, respond, { protocol = 'responses' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-stream-recovery-'));
  const saved = process.env.PANEL_MASTER_FILE;
  process.env.PANEL_MASTER_FILE = join(home, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const db = new DatabaseSync(':memory:');
  const requests = [], streams = [];
  t.mock.method(https, 'request', (options, callback) => {
    let upstream;
    const request = new Writable({ write(bytes, encoding, next) {
      const body = JSON.parse(bytes);
      const item = { body, headers: options.headers, path: options.path };
      requests.push(item);
      const response = respond(item, requests.length);
      if (response.requestError) {
        next(Object.assign(new Error('private upstream transport diagnostic'), { code: response.requestError }));
        return;
      }
      upstream = response.stream || Readable.from((response.chunks || success()).map(chunk =>
        typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
      streams.push(upstream);
      upstream.statusCode = response.status || 200;
      upstream.headers = { 'content-type': response.type || 'text/event-stream', ...response.headers };
      callback(upstream);
      next();
    } });
    request.setTimeout = () => request;
    const abort = () => {
      upstream?.destroy(options.signal.reason);
      request.destroy(options.signal.reason);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    t.after(() => options.signal?.removeEventListener('abort', abort));
    return request;
  });
  syncBuiltinESMExports();
  const providers = createProviders(db, ApiError);
  await providers.handle('POST', '/api/providers', { name: 'Offline stream provider', protocol,
    model: 'managed-model', apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1' });
  const provider = providers.current();
  const relay = await provider.openRelay(t.signal);
  relay.setContextState({ threadId: 'main', compacting: false });
  t.after(() => {
    relay.close();
    for (const stream of streams) stream.destroy();
    t.mock.restoreAll(); syncBuiltinESMExports();
    if (saved === undefined) delete process.env.PANEL_MASTER_FILE; else process.env.PANEL_MASTER_FILE = saved;
    db.close(); rmSync(home, { recursive: true, force: true });
  });
  const notices = [];
  relay.retryEvents.addEventListener('retry', event => notices.push(event.detail));
  const request = (thread = 'main') => fetch(relay.url + '/responses', { method: 'POST', signal: t.signal,
    headers: { authorization: 'Bearer ' + relay.token, 'session-id': thread, 'thread-id': thread },
    body: JSON.stringify(requestBody) });
  const send = async thread => { const response = await request(thread); return { status: response.status, text: await response.text() }; };
  return { relay, requests, notices, request, send };
}

for (const suffix of ['', '\n', '\r\n']) {
  test('a complete terminal event at EOF is relayed without retrying with suffix ' + JSON.stringify(suffix), async t => {
    const terminal = { type: 'response.completed', response: { status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Offline complete reply.' }] },
    ] } };
    const f = await fixture(t, () => ({ chunks: ['data: ' + JSON.stringify(terminal) + suffix] }));
    const result = await f.send();
    assert.equal(result.status, 200);
    assert.match(result.text, /Offline complete reply/);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.notices, []);
    assert.equal(f.relay.error, undefined);
    assert.equal(f.relay.failureSignal.aborted, false);
  });
}

for (const label of ['connection reset', 'HTTP 200 metadata reset']) {
  test(label + ' before generated output retries only the pending model request', { timeout: 8000 }, async t => {
    const f = await fixture(t, (request, attempt) => {
      if (attempt > 1) return {};
      if (label === 'connection reset') return { requestError: 'ECONNRESET' };
      return { stream: Readable.from((async function* () {
        yield frame({ type: 'response.created', response: { status: 'in_progress' } });
        throw Object.assign(new Error('private upstream diagnostic'), { code: 'ECONNRESET' });
      })()) };
    });
    const result = await f.send();
    assert.equal(result.status, 200);
    assert.match(result.text, /Offline complete reply/);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.requests[1].body, f.requests[0].body);
    assert.deepEqual(f.notices.map(notice => notice.attempt), [2]);
    assert.equal(f.relay.failureSignal.aborted, false);
    assert.doesNotMatch(result.text, /private upstream|offline-test-key/);
  });
}

for (const status of [429, 503]) {
  test('HTTP ' + status + ' recovers with bounded request retries before output', { timeout: 15000 }, async t => {
    const f = await fixture(t, (request, attempt) => attempt < 3
      ? { status, type: 'application/json', chunks: [JSON.stringify({ error: { code: status === 429 ? 'rate_limit_exceeded' : 'server_error',
        message: 'private upstream diagnostic offline-test-key' } })] } : {});
    const result = await f.send();
    assert.equal(result.status, 200);
    assert.equal(f.requests.length, 3);
    assert.deepEqual(f.notices.map(notice => notice.attempt), [2, 3]);
    assert.doesNotMatch(result.text, /private upstream|offline-test-key/);
  });
}

test('HTTP 429 honors Retry-After longer than the old eight-second cutoff before recovering', { timeout: 18000 }, async t => {
  const f = await fixture(t, (request, attempt) => attempt === 1
    ? { status: 429, headers: { 'retry-after': '9' }, type: 'application/json',
      chunks: [JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'private upstream diagnostic' } })] }
    : {});
  const result = await f.send();
  assert.equal(result.status, 200);
  assert.match(result.text, /Offline complete reply/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.notices[0].delayMs, 9000);
  assert.equal(f.notices[0].kind, 'rate_limit');
  assert.equal(f.notices[0].maxAttempts, 15);
  assert.equal(f.relay.failureSignal.aborted, false);
});

for (const code of ['insufficient_quota', 'quota_exceeded', 'billing_hard_limit_reached', 'usage_limit_reached']) {
  test('HTTP 429 ' + code + ' is a hard quota failure with no pointless retries', async t => {
    const f = await fixture(t, () => ({ status: 429, type: 'application/json', chunks: [
      JSON.stringify({ error: { code, message: 'private upstream diagnostic offline-test-key' } }),
    ] }));
    const result = await f.send();
    assert.equal(result.status, 400);
    assert.match(result.text, /可用额度不足/);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.notices, []);
    assert.equal(f.relay.error.quotaExceeded, true);
    assert.equal(f.relay.error.retryable, false);
    assert.equal(f.relay.error.rateLimited, undefined);
    assert.doesNotMatch(result.text, /private upstream|offline-test-key/);
  });
}

test('an HTTP 200 SSE quota failure retains its quota classification without retries', async t => {
  const f = await fixture(t, () => ({ chunks: [frame({ type: 'response.failed', response: {
    error: { code: 'insufficient_quota', message: 'private upstream diagnostic offline-test-key' },
  } })] }));
  const result = await f.send();
  assert.equal(result.status, 400);
  assert.match(result.text, /可用额度不足/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.relay.error.quotaExceeded, true);
  assert.deepEqual(f.notices, []);
});

test('rate-limit and quota classifications do not absorb per-session limits', () => {
  const session = upstreamError(429, { error: { code: 'session_request_limit_exceeded' } });
  assert.equal(session.sessionTurnLimitExceeded, true);
  assert.equal(session.rateLimited, undefined);
  assert.equal(session.quotaExceeded, undefined);
  const rate = upstreamError(429, { error: { code: 'rate_limit_exceeded' } });
  assert.equal(rate.rateLimited, true);
  assert.equal(rate.retryable, true);
});

const sessionFailureCode = 'session_request_limit_exceeded';
const sessionFailure = { code: sessionFailureCode, type: 'invalid_request_error',
  message: 'private-upstream-message offline-test-key private-prompt',
  headers: { authorization: 'Bearer offline-test-key', 'x-private': 'private-header-value' } };

function captureSessionDiagnostics(t) {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  return logs;
}

function assertSessionDiagnostics(error, { status, operation, logs }) {
  assert.equal(error.sessionTurnLimitExceeded, true);
  assert.equal(error.rateLimited, undefined);
  assert.equal(error.quotaExceeded, undefined);
  assert.notEqual(error.retryable, true);
  assert.match(error.message, /回复次数上限/);
  assert.doesNotMatch(error.message, /请求格式|private-|offline-test-key/);
  const detail = upstreamDiagnostics(error);
  assert.equal(detail.category, 'session_limit');
  assert.equal(detail.httpStatus, status);
  assert.equal(detail.upstreamCode, sessionFailureCode);
  assert.equal(detail.operation, operation);
  assert.equal(logs.length, 1);
  const log = JSON.parse(logs[0].find(value => typeof value === 'string' && value.startsWith('{')));
  assert.deepEqual(log, detail);
  assert.doesNotMatch(JSON.stringify(logs), /private-|offline-test-key|Bearer|Continue the offline task|authorization/);
}

for (const protocol of ['responses', 'chat']) {
  for (const [label, response] of [
    ['top-level SSE error', { chunks: [frame({ ...sessionFailure, type: 'error' })] }],
    ['wrapped SSE error', { chunks: [frame({ data: { error: sessionFailure } })] }],
    ['nested HTTP 400 error', { status: 400, type: 'application/json',
      chunks: [JSON.stringify({ error: { type: 'invalid_request_error', details: { innererror: sessionFailure } } })] }],
    ['JSON-string HTTP 400 body', { status: 400, type: 'application/json',
      chunks: [JSON.stringify({ body: JSON.stringify({ error: sessionFailure }) })] }],
    ['HTTP 200 JSON error', { type: 'application/json', chunks: [JSON.stringify({ error: sessionFailure })] }],
    ['HTTP 200 wrapped JSON error', { type: 'application/json',
      chunks: [JSON.stringify({ data: { error: sessionFailure } })] }],
  ]) {
    test(protocol + ' ' + label + ' keeps the session-limit category, genuine code and safe logs without retries', async t => {
      const logs = captureSessionDiagnostics(t);
      const f = await fixture(t, () => response, { protocol });
      const result = await f.send();
      assert.equal(result.status, 400);
      assert.match(result.text, /回复次数上限/);
      assert.doesNotMatch(result.text, /请求格式|private-|offline-test-key/);
      assert.equal(f.requests.length, 1);
      assert.deepEqual(f.notices, []);
      assertSessionDiagnostics(f.relay.error, { status: response.status || 200,
        operation: protocol === 'chat' ? '/chat/completions' : '/responses', logs });
    });
  }

  test(protocol + ' session limits after generated output retain classification and are never replayed',
    { timeout: 5000 }, async t => {
      const logs = captureSessionDiagnostics(t);
      const source = new PassThrough();
      source.write(frame(protocol === 'chat'
        ? { choices: [{ index: 0, delta: { content: 'Already received content.' }, finish_reason: null }] }
        : { type: 'response.output_item.added', item: {
          type: 'function_call', call_id: 'once-only', name: 'write_file', arguments: '{}' } }));
      const f = await fixture(t, () => ({ stream: source }), { protocol });
      const response = await f.request();
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const marker = protocol === 'chat' ? 'Already received content.' : 'once-only';
      let exposed = '';
      while (!exposed.includes(marker)) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        exposed += decoder.decode(chunk.value, { stream: true });
      }
      source.end(frame({ ...sessionFailure, type: 'error' }));
      try { while (!(await reader.read()).done) {} } catch { /* Chat closes its failed stream. */ }
      finally { reader.releaseLock(); }
      for (let index = 0; index < 20 && !f.relay.error; index++) await setImmediate();
      assert.equal(f.requests.length, 1);
      assert.deepEqual(f.notices, []);
      assertSessionDiagnostics(f.relay.error, { status: 200,
        operation: protocol === 'chat' ? '/chat/completions' : '/responses', logs });
    });
}

test('a rate limit after exposed tool output never replays the pending model request', { timeout: 5000 }, async t => {
  const source = new PassThrough();
  source.write(frame({ type: 'response.output_item.added', item: {
    type: 'function_call', call_id: 'once-only', name: 'write_file', arguments: '{}',
  } }));
  const f = await fixture(t, () => ({ stream: source }));
  const response = await f.request();
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  source.end(frame({ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded' } } }));
  try { while (!(await reader.read()).done) {} } catch { /* Relay interrupts the failed turn. */ }
  for (let i = 0; i < 20 && !f.relay.error; i++) await setImmediate();
  assert.equal(f.requests.length, 1);
  assert.equal(f.relay.error?.rateLimited, true);
  assert.equal(f.relay.terminalError, f.relay.error);
  assert.equal(f.relay.error?.upstreamOutputStarted, true);
  assert.equal(f.relay.error?.upstreamRetryExhausted, undefined);
  assert.equal((await f.send()).status, 400);
  assert.equal(f.requests.length, 1);
  assert.equal(f.relay.failureSignal.aborted, true);
  assert.deepEqual(f.notices, []);
});

test('a continuing upstream outage stops at fifteen attempts without exposing diagnostics', { timeout: 8000 }, async t => {
  t.mock.method(timers, 'setTimeout', async (ms, value, { signal } = {}) => {
    signal?.throwIfAborted();
    return value;
  });
  const f = await fixture(t, () => ({ status: 503, type: 'application/json', chunks: [
    JSON.stringify({ error: { code: 'server_error', message: 'private upstream diagnostic offline-test-key' } }),
  ] }));
  await f.send().catch(() => {});
  assert.equal(f.requests.length, 15);
  assert.equal(f.relay.failureSignal.aborted, true);
  assert.equal(f.relay.error.upstreamRetryExhausted, true);
  assert.doesNotMatch(f.relay.error.message, /private upstream|offline-test-key/);
});

for (const boundary of ['text', 'tool']) {
  test('a ' + boundary + ' stream reset is typed and never replays its exposed HTTP request', { timeout: 5000 }, async t => {
    const source = new PassThrough();
    const event = boundary === 'tool'
      ? { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'once-only', name: 'write_file', arguments: '{}' } }
      : { type: 'response.output_text.delta', delta: 'Already received content.' };
    source.write(frame(event));
    const f = await fixture(t, () => ({ stream: source }));
    const response = await f.request();
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    source.destroy(Object.assign(new Error('private upstream transport diagnostic'), { code: 'ECONNRESET' }));
    await assert.rejects((async () => { while (!(await reader.read()).done) {} })());
    for (let i = 0; i < 20 && !f.relay.error; i++) await setImmediate();
    assert.equal(f.requests.length, 1);
    assert.equal(f.relay.error?.streamInterrupted, true);
    assert.equal(f.relay.failureSignal.aborted, false);
    assert.doesNotMatch(f.relay.error.message, /private upstream|offline-test-key/);
    assert.equal(f.relay.error, f.relay.terminalError);
    assert.equal(f.relay.error.upstreamOutputStarted, true);
    assert.equal((await f.send()).status, 400);
    assert.equal(f.requests.length, 1);
  });
}

test('a child stream reset leaves the main reply and its failure state independent', { timeout: 5000 }, async t => {
  const child = new PassThrough();
  child.write(frame({ type: 'response.output_text.delta', delta: 'Child partial content.' }));
  const f = await fixture(t, request => request.headers['thread-id'] === 'child' ? { stream: child } : {});
  const response = await f.request('child');
  const reader = response.body.getReader();
  await reader.read();
  child.destroy(Object.assign(new Error('private child diagnostic'), { code: 'ECONNRESET' }));
  await assert.rejects((async () => { while (!(await reader.read()).done) {} })());
  for (let i = 0; i < 10; i++) await setImmediate();
  assert.equal(f.relay.error, undefined);
  assert.equal(f.relay.failureSignal.aborted, false);
  const main = await f.send('main');
  assert.equal(main.status, 200);
  assert.match(main.text, /Offline complete reply/);
  assert.equal(f.requests.length, 2);
});

const originalUpstreamMessage = 'The backend closed the connection.\nTrace ID: offline-gateway.';

for (const protocol of ['responses', 'chat']) {
  test(protocol + ' retries upstream_error after metadata-only frames', { timeout: 8000 }, async t => {
    const complete = protocol === 'chat'
      ? [frame({ choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }] })]
      : success();
    const metadata = protocol === 'chat'
      ? [frame({ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] })]
      : [frame({ type: 'response.created' }),
        frame({ type: 'response.output_item.added', item: { type: 'message', role: 'assistant', content: [] } }),
        frame({ type: 'response.content_part.added', part: { type: 'output_text', text: '' } })];
    const failure = 'event: error\n' + frame({ code: 'upstream_error', message: originalUpstreamMessage });
    const f = await fixture(t, (_, attempt) => ({ chunks: attempt === 1 ? [...metadata, failure] : complete }), { protocol });
    const result = await f.send();
    assert.equal(result.status, 200);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.notices.map(notice => notice.attempt), [2]);
    assert.doesNotMatch(result.text, /Trace ID|response\.failed/);
    assert.match(result.text, /response\.completed/);
  });

  test(protocol + ' drains partial output and preserves the exact failure even when they share an HTTP chunk', async t => {
    const partial = protocol === 'chat'
      ? { choices: [{ delta: { content: 'Partial text.' }, finish_reason: null }] }
      : { type: 'response.output_text.delta', delta: 'Partial text.' };
    const failure = { type: 'error', error: { code: 'upstream_error',
      type: 'invalid_request_error', message: originalUpstreamMessage + ' Token=offline-test-key',
      headers: { authorization: 'Bearer another-secret' } } };
    const f = await fixture(t, () => ({ chunks: [frame(partial) + frame(failure)] }), { protocol });
    const result = await f.send();
    assert.equal(result.status, 200);
    assert.match(result.text, /Partial text.*\n[\s\S]*response\.failed/);
    assert.doesNotMatch(result.text, /Trace ID|offline-test-key|another-secret/);
    assert.equal(f.relay.error, f.relay.terminalError);
    assert.equal(f.relay.error.upstreamOutputStarted, true);
    assert.equal(upstreamReply(f.relay.error).message, originalUpstreamMessage + ' Token=[redacted]');
    assert.equal(f.relay.failureSignal.aborted, false);
    assert.equal((await f.send()).status, 400);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.notices, []);
  });
}

test('plain-text HTTP 502 waits the full budget and retains the provider message when Retry-After exceeds it', async t => {
  let clock = 0;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(timers, 'setTimeout', async (ms, value, { signal } = {}) => {
    signal?.throwIfAborted();
    clock += ms;
    return value;
  });
  const f = await fixture(t, () => ({ status: 502, headers: { 'retry-after': '240' }, type: 'text/plain',
    chunks: [originalUpstreamMessage] }));
  assert.equal((await f.send()).status, 400);
  assert.equal(f.requests.length, 1);
  assert.equal(clock, 180_000);
  assert.equal(f.relay.error.upstreamRetryExhausted, true);
  assert.equal(upstreamReply(f.relay.error).message, originalUpstreamMessage);
  assert.equal(upstreamReply(f.relay.error).httpStatus, 502);
});

test('a whitespace-fragmented JSON error envelope is preserved when the gateway omits the code', async t => {
  const f = await fixture(t, () => ({ type: 'application/json', chunks: [
    '{\n  "message": ',
    JSON.stringify(originalUpstreamMessage),
    '\n}\n',
  ] }));
  assert.equal((await f.send()).status, 400);
  assert.equal(f.requests.length, 1);
  assert.equal(upstreamReply(f.relay.error).message, originalUpstreamMessage);
  assert.equal(f.relay.error.retryable, undefined);
});
