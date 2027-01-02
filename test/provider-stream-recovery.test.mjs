import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { createProviders } from '../providers.mjs';
import { ApiError } from '../http.mjs';

const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const success = () => [frame({ type: 'response.output_text.delta', delta: 'Offline complete reply.' }),
  frame({ type: 'response.completed', response: { status: 'completed', output: [] } })];
const requestBody = { model: 'untrusted-model', stream: true, input: [{ type: 'message', role: 'user',
  content: [{ type: 'input_text', text: 'Continue the offline task.' }] }] };

async function fixture(t, respond) {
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
      upstream = response.stream || Readable.from(response.chunks || success());
      streams.push(upstream);
      upstream.statusCode = response.status || 200;
      upstream.headers = { 'content-type': response.type || 'text/event-stream' };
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
  await providers.handle('POST', '/api/providers', { name: 'Offline stream provider', protocol: 'responses',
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
  test('HTTP ' + status + ' recovers with bounded request retries before output', { timeout: 8000 }, async t => {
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

test('a continuing upstream outage stops at three attempts without exposing diagnostics', { timeout: 8000 }, async t => {
  const f = await fixture(t, () => ({ status: 503, type: 'application/json', chunks: [
    JSON.stringify({ error: { code: 'server_error', message: 'private upstream diagnostic offline-test-key' } }),
  ] }));
  await f.send().catch(() => {});
  assert.equal(f.requests.length, 3);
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
