import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTurn } from '../codex-bridge.mjs';
import { detectSandbox } from '../codex-sandbox.mjs';
import { upstreamError } from '../providers.mjs';

// These protocol tests run the CLI against a local fixture, outside production.
process.env.NODE_ENV = 'test';

test('recognizes the provider session limit without exposing upstream error text', () => {
  for (const status of [400, 409, 422, 429]) {
    const error = upstreamError(status, { error: { code: 'session_turn_limit_exceeded', message: 'private-upstream-content' } });
    assert.equal(error.sessionTurnLimitExceeded, true);
    assert.match(error.message, /回复次数上限/);
    assert.doesNotMatch(error.message, /private-upstream-content/);
  }
  for (const [status, detail] of [[400, null], [400, { error: { message: 'session_turn_limit_exceeded' } }],
    [403, { error: { code: 'session_turn_limit_exceeded' } }]]) {
    assert.equal(upstreamError(status, detail).sessionTurnLimitExceeded, undefined);
  }
});

async function fixture(t, scenario, readOnly = true) {
  const home = mkdtempSync(join(tmpdir(), 'codex-recovery-'));
  const requests = [];
  const events = [];
  const controller = new AbortController();
  let compactRequest;
  const compactionStarted = new Promise(resolve => { compactRequest = resolve; });
  const failure = new AbortController();
  const relay = { token: 'offline-test-token', close() {}, failureSignal: failure.signal };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ path: req.url, body });
    let error;
    if (req.url.endsWith('/compact')) {
      compactRequest();
      if (scenario === 'compact-failure') error = upstreamError(403);
      if (scenario === 'compact-limit') error = upstreamError(429,{error:{code:'session_request_limit_exceeded'}});
      if (scenario === 'compact-hangs') return;
      if (scenario === 'abort-compaction') {
        controller.abort();
        res.destroy();
        return;
      }
    } else if (scenario === 'abort-resumed' && requests.length > 1) {
      controller.abort();
      res.destroy();
      return;
    } else if (requests.length === 1 || scenario === 'limit-again') {
      error = upstreamError(scenario === 'ordinary-error' ? 400 : 422,
        scenario === 'ordinary-error' ? {} : { error: { code: 'session_turn_limit_exceeded' } });
    }
    if (error) relay.error = error;
    res.writeHead(error ? 400 : 200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  relay.url = 'http://127.0.0.1:' + server.address().port + '/v1';
  const previousBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = join(import.meta.dirname, 'fixtures/recovery-codex.mjs');
  chmodSync(process.env.CODEX_BIN, 0o700);
  t.after(() => {
    if (previousBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousBin;
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  const execute = () => runTurn({
    provider: { model: 'offline-test-model', openRelay: async () => relay },
    home, cwd: home, threadId: 'existing-thread', prompt: scenario, images: [],
    readOnly, effort: 'ultra', fastMode: true, mode: 'goal', onEvent: event => events.push(event), signal: controller.signal,
  });
  return { execute, requests, events, compactionStarted, relay, failure };
}

test('compacts a limited session once and resumes with the same execution policy', async t => {
  for (const readOnly of [true, false]) {
    await t.test(readOnly ? 'read only' : 'workspace write', async t => {
      const f = await fixture(t, 'recover', readOnly);
      await f.execute();
      assert.deepEqual(f.requests.map(req => req.path), ['/v1/responses', '/v1/responses/compact', '/v1/responses']);
      assert.deepEqual(f.requests[2].body.sandboxPolicy, f.requests[0].body.sandboxPolicy);
      assert.equal(f.requests[0].body.effort, 'ultra');
      assert.equal(f.requests[0].body.collaborationMode.settings.reasoning_effort, 'ultra');
      assert.equal(f.requests[0].body.serviceTier, 'priority');
      for (const field of ['model', 'cwd', 'approvalPolicy', 'effort', 'serviceTier', 'collaborationMode', 'threadId']) {
        assert.notEqual(f.requests[0].body[field], undefined);
        assert.deepEqual(f.requests[2].body[field], f.requests[0].body[field]);
      }
      assert.match(f.requests[2].body.input[0].text, /从中断处继续/);
      assert.equal(f.events.filter(event => event.type === 'delta').map(event => event.text).join(''), 'Recovered reply');
      assert.equal(f.events.filter(event => event.type === 'status').length, 2);
    });
  }
});

test('fails without a recovery loop when compaction or the resumed request fails', async t => {
  for (const scenario of ['ordinary-error', 'compact-failure', 'compact-rpc-error', 'limit-again']) {
    await t.test(scenario, async t => {
      const f = await fixture(t, scenario);
      await assert.rejects(f.execute());
      assert.equal(f.requests.filter(req => req.path.endsWith('/compact')).length,
        ['ordinary-error', 'compact-rpc-error'].includes(scenario) ? 0 : 1);
      assert.ok(f.requests.length <= 3);
      assert.equal(f.events.some(event => event.type === 'delta'), false);
    });
  }
});

for (const scenario of ['compact-limit','limit-again']) {
  test(scenario + ' propagates a hard session refusal for manual recovery without replaying the task', async t => {
    const f = await fixture(t, scenario);
    await assert.rejects(f.execute(), { sessionTurnLimitExceeded:true });
    assert.equal(f.requests.length,scenario === 'compact-limit' ? 2 : 3);
  });
}

test('stopping during compaction does not resume the task', async t => {
  const f = await fixture(t, 'abort-compaction');
  await assert.rejects(f.execute(), error => error.name === 'AbortError');
  assert.equal(f.requests.length, 2);
});

test('stopping a resumed task does not start another recovery', async t => {
  const f = await fixture(t, 'abort-resumed');
  await assert.rejects(f.execute(), error => error.name === 'AbortError');
  assert.equal(f.requests.length, 3);
});

test('a stalled compaction times out without starting another turn', async t => {
  const f = await fixture(t, 'compact-hangs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const done = assert.rejects(f.execute(), /上下文压缩超时/);
  await f.compactionStarted;
  t.mock.timers.tick(120_000);
  t.mock.timers.tick(4000);
  await done;
  assert.equal(f.requests.length, 2);
});

test('a terminal relay timeout interrupts the CLI instead of retrying the task', { timeout: 6000 }, async t => {
  const f = await fixture(t, 'compact-hangs');
  const done = assert.rejects(f.execute(), /模型长时间未返回有效进度/);
  await f.compactionStarted;
  f.relay.error = new Error('模型长时间未返回有效进度，请稍后重试。');
  f.failure.abort();
  await done;
  assert.equal(f.requests.length, 2);
});

for (const mode of ['offline', 'standard']) {
const production = mode !== 'offline';
test('the installed CLI compacts and resumes (' + mode + ')', { timeout: 30000 }, async t => {
  if (production) {
    if (!detectSandbox().available) return t.skip('host blocks the production bubblewrap sandbox');
  }
  const home = mkdtempSync(join(tmpdir(), 'codex-real-recovery-'));
  mkdirSync(join(home, '.codex'));
  const relay = { token: 'offline-test-token', close() {} };
  const requests = [];
  const events = [];
  let recovering = false;
  let compacted = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ recovering, compacted, model: body.model });
    if (!recovering) {
      relay.error = upstreamError(422, { error: { code: 'session_turn_limit_exceeded' } });
      res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({
        error: { code: 'session_turn_limit_exceeded', message: 'Session turn limit reached', type: 'invalid_request_error' },
      }));
      return;
    }
    const item = { id: 'msg_' + requests.length, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Offline recovered reply', annotations: [] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'resp_' + requests.length, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + requests.length, status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  const previousEnv = Object.fromEntries(['NODE_ENV', 'HOME', 'CODEX_BIN'].map(key => [key, process.env[key]]));
  process.env.CODEX_BIN = production ? '/nonexistent/legacy-codex-run'
    : join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
  if (production) {
    process.env.NODE_ENV = 'production';
    process.env.HOME = home;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  relay.url = 'http://127.0.0.1:' + server.address().port + '/v1';
  await runTurn({ provider: { model: 'offline-test-model', openRelay: async () => relay },
    home, cwd: home, prompt: 'Continue the offline task.', readOnly: true, images: [], signal: t.signal,
    onEvent(event) {
      events.push(event);
      if (event.type === 'status' && event.text.includes('会话已达回复上限')) recovering = true;
      if (event.type === 'status' && event.text.includes('上下文已压缩')) compacted = true;
    },
  });
  assert.ok(requests.some(req => !req.recovering));
  assert.equal(requests.filter(req => req.recovering && !req.compacted).length, 1);
  assert.equal(requests.filter(req => req.compacted).length, 1);
  assert.ok(requests.every(req => req.model === 'offline-test-model'));
  assert.equal(events.filter(event => event.type === 'delta').map(event => event.text).join(''), 'Offline recovered reply');
});
}

test('a fresh CLI thread receives scoped panel history while a resumed thread does not duplicate it', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codex-history-handoff-'));
  const previousBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = join(home, 'offline-codex');
  cpSync(join(import.meta.dirname, 'fixtures/codex.mjs'), process.env.CODEX_BIN);
  chmodSync(process.env.CODEX_BIN, 0o700);
  t.after(() => {
    if (previousBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousBin;
    rmSync(home, { recursive: true, force: true });
  });
  const relay = { url: 'http://127.0.0.1:1/v1', token: 'offline-token', close() {} };
  for (const threadId of [undefined, 'existing-thread']) {
    await runTurn({ provider: { model: 'managed-model', openRelay: async () => relay },
      home, cwd: home, threadId, prompt: 'current prompt',
      messages: [{ role: 'user', text: 'prior private text' }, { role: 'assistant', text: 'previous answer' }],
      onEvent() {}, signal: t.signal,
    });
    const input = JSON.stringify(JSON.parse(readFileSync(join(home, '.codex', 'last-turn.json'))).input);
    assert.match(input, /current prompt/);
    if (threadId) assert.doesNotMatch(input, /prior private text/);
    else { assert.match(input, /prior private text/); assert.match(input, /previous answer/); }
  }
});
