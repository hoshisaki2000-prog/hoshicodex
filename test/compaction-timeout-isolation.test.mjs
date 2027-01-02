import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as immediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createProviders } from '../providers.mjs';
import { ApiError } from '../http.mjs';
import { retryPolicy } from '../upstream-retry.mjs';

const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const completed = text => frame({ type: 'response.completed', response: { id: 'offline', status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] } });
const body = () => ({ model: 'ignored', input: [{ type: 'message', role: 'user',
  content: [{ type: 'input_text', text: 'Keep the completed offline work.' }] }], tools: [], stream: true });
const flush = async () => { for (let i = 0; i < 8; i++) await immediate(); };

// Only HTTPS is intercepted. Requests still traverse the actual loopback relay,
// and virtual time covers its real retry, header, body and compaction clocks.
async function fixture(t, { compacting = true, protocol = 'responses' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-compact-timing-'));
  const master = process.env.PANEL_MASTER_FILE;
  process.env.PANEL_MASTER_FILE = join(home, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const db = new DatabaseSync(':memory:');
  const requests = [], waiting = [], clients = new Set();
  t.mock.method(https, 'request', (options, callback) => {
    let response;
    const request = new Writable({ autoDestroy: false, write(bytes, encoding, next) {
      const entry = {
        options, body: JSON.parse(bytes), request,
        respond({ status = 200, type = 'text/event-stream', headers = {} } = {}) {
          response = new PassThrough();
          response.statusCode = status;
          response.headers = { 'content-type': type, ...headers };
          // Node's ClientRequest callback cannot run before requestProvider has
          // installed its response-header timer and error handler.
          callback(response);
          return response;
        },
        get response() { return response; },
      };
      requests.push(entry);
      for (const resolve of waiting.splice(0)) resolve();
      next();
    } });
    request.setTimeout = () => request;
    const abort = () => {
      response?.destroy(options.signal.reason);
      request.destroy(options.signal.reason);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    request.on('close', () => options.signal?.removeEventListener('abort', abort));
    return request;
  });
  syncBuiltinESMExports();
  const providers = createProviders(db, ApiError);
  await providers.handle('POST', '/api/providers', { name: 'offline timing provider', protocol,
    model: 'gpt-6.3-astra', apiKey: 'offline-timing-key', baseUrl: 'https://1.1.1.1/v1' });
  const relay = await providers.current().openRelay(t.signal, 'Continue the authorized offline work.');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  relay.setContextState({ threadId: 'main', compacting, mode: 'standard' });
  t.after(async () => {
    for (const client of clients) client.destroy();
    relay.close();
    for (const entry of requests) { entry.response?.destroy(); entry.request.destroy(); }
    await flush();
    t.mock.timers.reset();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    db.close();
    if (master === undefined) delete process.env.PANEL_MASTER_FILE;
    else process.env.PANEL_MASTER_FILE = master;
    rmSync(home, { recursive: true, force: true });
  });
  function send({ thread = 'main', path = '/responses', headers = {} } = {}) {
    const pending = new Promise((resolve, reject) => {
      const request = httpRequest(relay.url + path, { method: 'POST', headers: {
        authorization: 'Bearer ' + relay.token,
        ...(thread === null ? {} : { 'session-id': thread, 'thread-id': thread }),
        ...headers,
      } }, async response => {
        try {
          let text = '';
          for await (const chunk of response) text += chunk;
          resolve({ status: response.statusCode, text });
        } catch (error) { reject(error); }
      });
      clients.add(request);
      request.on('close', () => clients.delete(request));
      request.on('error', reject);
      request.end(JSON.stringify(body()));
    });
    // An assertion can fail before the test awaits this request. Its cleanup
    // still destroys the transport, so keep that expected rejection handled.
    pending.catch(() => {});
    return pending;
  }
  async function next(index = 0) {
    while (!requests[index]) await new Promise(resolve => waiting.push(resolve));
    await flush();
    return requests[index];
  }
  async function tick(ms) { t.mock.timers.tick(ms); await flush(); }
  return { relay, requests, send, next, tick };
}

test('a native summary may return its first effective event after sixty seconds without being retried', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const pending = f.send();
  const entry = await f.next();
  const upstream = entry.respond();
  upstream.write(frame({ type: 'response.created' }));
  await f.tick(61_000);
  assert.equal(f.relay.failureSignal.aborted, false);
  assert.equal(entry.options.signal.aborted, false);
  upstream.end(completed('summary after prefill'));
  assert.match((await pending).text, /summary after prefill/);
  assert.equal(f.requests.length, 1);
});

test('summary response headers can arrive after the ordinary forty-five-second connection deadline', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const pending = f.send();
  const entry = await f.next();
  await f.tick(65_000);
  assert.equal(entry.request.destroyed, false);
  entry.respond().end(completed('late headers summary'));
  assert.match((await pending).text, /late headers summary/);
  assert.equal(f.requests.length, 1);
});

for (const format of ['json', 'sse']) {
  test('dedicated compact keeps reading a valid ' + format + ' completion past sixty seconds', { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const pending = f.send({ path: '/responses/compact' });
    const entry = await f.next();
    const upstream = entry.respond({ type: format === 'json' ? 'application/json' : 'text/event-stream' });
    if (format === 'json') upstream.write('{"output":');
    else upstream.write(frame({ type: 'response.created' }));
    await f.tick(75_000);
    assert.equal(f.relay.failureSignal.aborted, false);
    const output = [{ type: 'compaction', encrypted_content: 'offline-only-checkpoint' }];
    upstream.end(format === 'json' ? JSON.stringify(output) + '}' :
      frame({ type: 'response.completed', response: { output } }));
    const result = await pending;
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.text).output, output);
    assert.equal(f.requests.length, 1);
  });
}

test('metadata heartbeats and repeated state snapshots cannot extend the shared summary deadline', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const pending = f.send().catch(error => ({ error }));
  const entry = await f.next();
  const upstream = entry.respond();
  upstream.write(frame({ type: 'response.created' }));
  await f.tick(60_000);
  f.relay.setContextState({ threadId: 'main', compacting: true, mode: 'standard' });
  upstream.write(': gateway heartbeat\n\n');
  await f.tick(49_999);
  assert.equal(f.relay.failureSignal.aborted, false);
  await f.tick(1);
  await pending;
  assert.equal(f.relay.failureSignal.aborted, true);
  assert.equal(f.relay.error.compactionFailure, true);
  assert.equal(f.relay.error.compactionTimeout, true);
  assert.match(f.relay.error.message, /摘要.*超时/);
  assert.equal(f.requests.length, 1);
});

test('a child request timeout cannot stop or overwrite the main thread while it compacts', { timeout: 5000 }, async t => {
  const f = await fixture(t, { compacting: false });
  // Start the ordinary child request first. Its three-minute budget is longer
  // than the independent summary phase, so the main summary starts later.
  const child = f.send({ thread: 'child', headers: { 'session-id': 'main' } }).catch(error => ({ error }));
  const secondary = await f.next();
  secondary.respond().write(frame({ type: 'response.created' }));
  await f.tick(100_000);
  f.relay.setContextState({ threadId: 'main', compacting: true, mode: 'standard' });
  const main = f.send();
  const primary = await f.next(1);
  const mainStream = primary.respond();
  mainStream.write(frame({ type: 'response.created' }));
  const sentinel = Object.assign(new Error('safe main classification'), { compactionFailure: true });
  f.relay.error = sentinel;
  // Official child agents keep the root session while identifying their own
  // thread. That identity must not make their failure part of the main phase.
  await f.tick(retryPolicy.budgetMs - 100_000);
  await child;
  assert.equal(secondary.options.signal.aborted, true);
  assert.equal(f.relay.failureSignal.aborted, false);
  assert.equal(f.relay.error, sentinel);
  assert.equal(primary.options.signal.aborted, false);
  mainStream.end(completed('main summary survives child failure'));
  assert.match((await main).text, /main summary survives/);
  assert.equal(f.relay.error, undefined);
});

test('an explicit child stream failure does not cancel a healthy main summary or replace its error', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const main = f.send();
  const primary = await f.next();
  const mainStream = primary.respond();
  mainStream.write(frame({ type: 'response.created' }));
  const sentinel = Object.assign(new Error('safe main classification'), { compactionFailure: true });
  f.relay.error = sentinel;
  const child = f.send({ thread: 'child' }).catch(error => ({ error }));
  const secondary = await f.next(1);
  const childStream = secondary.respond();
  childStream.write(frame({ type: 'response.output_text.delta', delta: 'partial child text' }));
  await flush();
  childStream.end(frame({ type: 'response.failed', response: { error: { code: 'server_error' } } }));
  await child;
  assert.equal(f.relay.failureSignal.aborted, false);
  assert.equal(f.relay.error, sentinel);
  mainStream.end(completed('main after child stream error'));
  assert.match((await main).text, /main after child stream error/);
});

for (const identity of ['main', null]) {
  test((identity || 'legacy no-identity') + ' ordinary request keeps its full three-minute budget', { timeout: 5000 }, async t => {
    const f = await fixture(t, { compacting: false });
    const pending = f.send({ thread: identity }).catch(error => ({ error }));
    const entry = await f.next();
    entry.respond().write(frame({ type: 'response.created' }));
    await f.tick(120_000);
    assert.equal(entry.options.signal.aborted, false);
    assert.equal(f.relay.failureSignal.aborted, false);
    await f.tick(retryPolicy.budgetMs - 120_000 - 1);
    assert.equal(entry.options.signal.aborted, false);
    await f.tick(1);
    await pending;
    assert.equal(f.relay.failureSignal.aborted, true);
    assert.equal(f.relay.error.upstreamRetryExhausted, true);
    assert.equal(f.requests.length, 1);
  });
}

test('a summary stream that started generation still obeys the same absolute phase deadline', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const pending = f.send().catch(error => ({ error }));
  const entry = await f.next();
  const upstream = entry.respond();
  upstream.write(frame({ type: 'response.output_text.delta', delta: 'partial summary' }));
  await flush();
  await f.tick(109_999);
  assert.equal(f.relay.failureSignal.aborted, false);
  await f.tick(1);
  await pending;
  assert.equal(f.relay.failureSignal.aborted, true);
  assert.equal(f.relay.error.compactionTimeout, true);
  assert.equal(f.requests.length, 1);
});

test('a Chat summary that already emitted text preserves its absolute timeout classification', { timeout: 5000 }, async t => {
  const f = await fixture(t, { protocol: 'chat' });
  const pending = f.send().catch(error => ({ error }));
  const entry = await f.next();
  const upstream = entry.respond();
  upstream.write(frame({ choices: [{ delta: { content: 'partial summary' } }] }));
  await flush();
  await f.tick(109_999);
  assert.equal(f.relay.failureSignal.aborted, false);
  await f.tick(1);
  await pending;
  assert.equal(f.relay.failureSignal.aborted, true);
  assert.equal(f.relay.error.compactionFailure, true);
  assert.equal(f.relay.error.compactionTimeout, true);
  assert.match(f.relay.error.message, /摘要.*超时/);
  assert.equal(f.requests.length, 1);
});

test('a Chat transport reset after partial output preserves interrupted-stream recovery', { timeout: 5000 }, async t => {
  const f = await fixture(t, { compacting: false, protocol: 'chat' });
  const pending = f.send().catch(error => ({ error }));
  const entry = await f.next();
  const upstream = entry.respond();
  upstream.write(frame({ choices: [{ delta: { content: 'received reply' } }] }));
  await flush();
  upstream.destroy(Object.assign(new Error('private transport diagnostic'), { code: 'ECONNRESET' }));
  await pending;
  assert.equal(f.relay.failureSignal.aborted, false);
  assert.equal(f.relay.error.streamInterrupted, true);
  assert.doesNotMatch(f.relay.error.message, /private transport diagnostic/);
  assert.equal(f.requests.length, 1);
});
