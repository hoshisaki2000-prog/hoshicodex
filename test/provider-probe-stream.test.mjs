import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { probeEvents } from '../providers.mjs';

const execute = promisify(execFile);
const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const collect = async source => { let result = ''; for await (const value of source) result += value; return result; };

test('probe recognizes named completion frames and rejects named tool arguments before forwarding', { timeout: 2000 }, async t => {
  const upstream = new PassThrough();
  t.after(() => upstream.destroy());
  upstream.write('event: response.completed\ndata: {"response":{"status":"completed","output":[]}}\n\n');
  assert.match(await collect(probeEvents(upstream)), /response.completed/);
  assert.equal(upstream.destroyed, true);
  for (const type of ['response.function_call_arguments.delta', 'response.custom_tool_call_input.delta']) {
    const source = Readable.from(['event: ' + type + '\ndata: {"delta":"{}"}\n\n']);
    await assert.rejects(collect(probeEvents(source)), /只接受文本/);
    assert.equal(source.destroyed, true);
  }
});

// Keep the regression in a separate process: the original readline reader
// emits an unhandled Interface error after rejection or iterator cancellation.
for (const action of ['reject', 'cancel', 'reset']) {
  test('a probe ' + action + ' followed by an upstream reset preserves an independent Codex process', { timeout: 10_000 }, async () => {
    const source = `
      import assert from 'node:assert/strict';
      import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { PassThrough } from 'node:stream';
      import { setImmediate } from 'node:timers/promises';
      import { runTurn } from ${JSON.stringify(new URL('../codex-bridge.mjs', import.meta.url).href)};
      import { probeEvents } from ${JSON.stringify(new URL('../providers.mjs', import.meta.url).href)};
      const home = mkdtempSync(join(tmpdir(), 'hoshi-probe-reset-'));
      const bin = join(home, 'fake-codex');
      copyFileSync(new URL(${JSON.stringify(new URL('./fixtures/isolation-codex.mjs', import.meta.url).href)}), bin);
      chmodSync(bin, 0o700);
      mkdirSync(join(home, '.codex'));
      process.env.NODE_ENV = 'test';
      process.env.CODEX_BIN = bin;
      let ready;
      const started = new Promise(resolve => { ready = resolve; });
      let closed = false, text = '', finished = false;
      const controller = new AbortController();
      const task = runTurn({ home, cwd: home, prompt: 'Keep independent task running', signal: controller.signal,
        provider: { model: 'offline-model', openRelay: async () => ({ url: 'http://127.0.0.1:1/v1',
          token: 'offline-token', close() { closed = true; } }) },
        setProgressRequest(value) { if (typeof value === 'function') ready(); },
        onEvent(event) { if (event.type === 'delta') text += event.text; },
      }).finally(() => { finished = true; });
      try {
        await started;
        const upstream = new PassThrough();
        const forbidden = ${JSON.stringify(frame({ type: 'response.output_item.added', item: { type: 'function_call' } }))};
        const valid = ${JSON.stringify(frame({ type: 'response.output_text.delta', delta: 'offline fixture' }))};
        upstream.write(${JSON.stringify(action)} === 'reject' ? forbidden : valid);
        const reader = probeEvents(upstream);
        if (${JSON.stringify(action)} === 'reject') await assert.rejects(reader.next(), /只接受文本/);
        else {
          await reader.next();
          if (${JSON.stringify(action)} === 'cancel') await reader.return();
        }
        upstream.destroy(Object.assign(new Error('offline reset'), { code: 'ECONNRESET' }));
        await setImmediate();
        if (${JSON.stringify(action)} === 'reset') {
          await assert.rejects((async () => { for await (const ignored of reader) {} })(), { code: 'ECONNRESET' });
        }
        assert.equal(upstream.destroyed, true);
        assert.equal(closed, false);
        assert.equal(finished, false);
        writeFileSync(join(home, '.codex', 'release'), 'finish');
        await task;
        assert.match(text, /Independent task completed/);
        assert.equal(closed, true);
        console.log('probe reset contained; independent Codex completed');
      } finally {
        controller.abort();
        await task.catch(() => {});
        rmSync(home, { recursive: true, force: true });
      }
    `;
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', source], { timeout: 8000 });
    assert.match(stdout, /probe reset contained; independent Codex completed/);
  });
}

test('probe accepts fragmented multiline SSE text and reasoning and stops at completion without EOF', { timeout: 2000 }, async t => {
  const upstream = new PassThrough();
  t.after(() => upstream.destroy());
  const reader = probeEvents(upstream);
  const result = collect(reader);
  const text = 'data: {"type":"response.output_item.done",\r\ndata: "item":{"type":"reasoning"}}\r\n\r\n' +
    frame({ type: 'response.output_text.delta', delta: '离线🌙' }) +
    frame({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message',
      role: 'assistant', content: [{ type: 'output_text', text: '离线🌙' }] }] } });
  for (const byte of Buffer.from(text)) upstream.write(Buffer.from([byte]));
  upstream.write(': gateway remains connected\n\n');
  const content = await result;
  assert.match(content, /离线🌙/);
  assert.match(content, /"type":"reasoning"/);
  assert.doesNotMatch(content, /gateway/);
  assert.equal(upstream.destroyed, true);
});

for (const type of ['response.failed', 'response.incomplete', 'error', '[DONE]']) {
  test('probe terminal ' + type + ' closes a gateway that keeps its socket open', { timeout: 2000 }, async t => {
    const upstream = new PassThrough();
    t.after(() => upstream.destroy());
    upstream.write(type === '[DONE]' ? 'data: [DONE]\n\n' : frame({ type }));
    const result = await collect(probeEvents(upstream));
    assert.ok(result.includes(type));
    assert.equal(upstream.destroyed, true);
  });
}

test('probe rejects tools before forwarding a multiline event and validates final output', async () => {
  for (const text of [
    'data: {"type":"response.output_item.added",\ndata: "item":{"type":"function_call"}}\n\n',
    frame({ type: 'response.completed', response: { output: [{ type: 'web_search_call' }] } }),
    frame({ type: 'response.function_call_arguments.delta', delta: '{}' }),
  ]) {
    const source = Readable.from([text]);
    const reader = probeEvents(source);
    await assert.rejects(reader.next(), /只接受文本/);
    assert.equal(source.destroyed, true);
  }
  const source = Readable.from(['data: not json\n\n']);
  await assert.rejects(collect(probeEvents(source)), /无效的流式数据/);
  assert.equal(source.destroyed, true);
});

test('probe caps the actual bytes even when the upstream never sends a newline', async () => {
  const source = Readable.from([Buffer.alloc(2 * 1024 * 1024 + 1, 'x')]);
  await assert.rejects(collect(probeEvents(source)), /回复过长/);
  assert.equal(source.destroyed, true);
});

test('probe keepalives cannot extend its bounded idle wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const upstream = new PassThrough();
  const result = assert.rejects(collect(probeEvents(upstream)), /长时间未返回有效进度/);
  await setImmediate();
  t.mock.timers.tick(59_000);
  upstream.write(': ping\n\n');
  await setImmediate();
  t.mock.timers.tick(1000);
  await result;
  assert.equal(upstream.destroyed, true);
});

test('real text relays isolate tool rejection, reset and cancellation and accept the next request', { timeout: 12_000 }, async () => {
  const source = `
    import assert from 'node:assert/strict';
    import { randomBytes } from 'node:crypto';
    import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
    import https from 'node:https';
    import { syncBuiltinESMExports } from 'node:module';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { DatabaseSync } from 'node:sqlite';
    import { PassThrough, Writable } from 'node:stream';
    import { setTimeout as delay } from 'node:timers/promises';
    import { createProviders } from ${JSON.stringify(new URL('../providers.mjs', import.meta.url).href)};
    import { ApiError } from ${JSON.stringify(new URL('../http.mjs', import.meta.url).href)};
    const frame = event => 'data: ' + JSON.stringify(event) + '\\n\\n';
    const complete = frame({ type: 'response.completed', response: { status: 'completed', output: [] } });
    const reset = () => Object.assign(new Error('offline private transport detail'), { code: 'ECONNRESET' });
    const streams = new Map(), requests = new Map(), relays = [];
    const originalRequest = https.request;
    https.request = (options, callback) => {
      const request = new Writable({ write(bytes, encoding, next) {
        const body = JSON.parse(bytes), key = body.input;
        requests.set(key, (requests.get(key) || 0) + 1);
        const upstream = new PassThrough();
        upstream.statusCode = 200;
        upstream.headers = { 'content-type': 'text/event-stream' };
        streams.set(key, upstream);
        options.signal.addEventListener('abort', () => upstream.destroy(reset()), { once: true });
        callback(upstream);
        setImmediate(() => {
          upstream.write(frame({ type: 'response.output_text.delta', delta: 'offline partial' }));
          if (key === 'tool') upstream.write(frame({ type: 'response.output_item.added', item: { type: 'function_call' } }));
          if (key === 'malformed') upstream.write('data: not-json\\n\\n');
          if (key === 'tool' || key === 'reset') setTimeout(() => upstream.destroy(reset()), 15);
          if (key === 'recovered') upstream.write(complete);
        });
        next();
      } });
      request.setTimeout = () => request;
      return request;
    };
    syncBuiltinESMExports();
    const home = mkdtempSync(join(tmpdir(), 'hoshi-probe-relay-'));
    process.env.PANEL_MASTER_FILE = join(home, 'master');
    writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
    const db = new DatabaseSync(':memory:');
    const providers = createProviders(db, ApiError);
    async function open(textOnly, signal) {
      const provider = providers.current();
      const relay = await (textOnly ? provider.openTextRelay : provider.openRelay)(signal, 'offline text instructions');
      relays.push(relay);
      return relay;
    }
    const send = (relay, input, signal) => fetch(relay.url + '/responses', {
      method: 'POST', signal, headers: { authorization: 'Bearer ' + relay.token },
      body: JSON.stringify({ input, stream: true }),
    });
    async function eventually(check) {
      for (let i = 0; i < 200; i++) { if (check()) return; await delay(5); }
      assert.fail('relay did not settle');
    }
    try {
      await providers.handle('POST', '/api/providers', { protocol: 'responses', model: 'offline-model',
        name: 'offline', apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1' });
      const healthy = await open(false);
      let healthyDone = false;
      const healthyResult = send(healthy, 'healthy').then(res => res.text()).finally(() => { healthyDone = true; });
      await eventually(() => streams.has('healthy'));
      for (const input of ['tool', 'reset', 'malformed']) {
        const relay = await open(true);
        await send(relay, input).then(res => res.text()).catch(() => {});
        await eventually(() => relay.failureSignal.aborted);
        assert.ok(relay.error);
        assert.doesNotMatch(relay.error.message, /private|offline-test-key/);
        assert.equal(requests.get(input), 1);
        if (input === 'tool') assert.match(relay.error.message, /只接受文本/);
        assert.equal(healthy.failureSignal.aborted, false);
        assert.equal(healthyDone, false);
      }
      for (const kind of ['caller', 'browser']) {
        const controller = new AbortController();
        const relay = await open(true, kind === 'caller' ? controller.signal : undefined);
        const response = await send(relay, 'cancel-' + kind, controller.signal);
        const result = response.text().catch(() => {});
        controller.abort();
        await result;
        await eventually(() => streams.get('cancel-' + kind).destroyed);
        await delay(20);
        assert.equal(relay.error, undefined);
        assert.equal(relay.failureSignal.aborted, false);
      }
      const recovered = await open(true);
      assert.match(await send(recovered, 'recovered').then(res => res.text()), /response.completed/);
      assert.equal(recovered.error, undefined);
      assert.equal(recovered.failureSignal.aborted, false);
      streams.get('healthy').write(complete);
      assert.match(await healthyResult, /response.completed/);
      assert.equal(healthy.error, undefined);
      console.log('real relay failures contained; cancellations clean; subsequent and concurrent requests complete');
    } finally {
      for (const relay of relays) relay.close();
      for (const stream of streams.values()) stream.destroy();
      https.request = originalRequest;
      syncBuiltinESMExports();
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  `;
  const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', source], { timeout: 10_000 });
  assert.match(stdout, /real relay failures contained; cancellations clean; subsequent and concurrent requests complete/);
});
