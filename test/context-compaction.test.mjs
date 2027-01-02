import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runTurn } from '../codex-bridge.mjs';
import { hasFailedCompaction } from '../context-policy.mjs';
import { upstreamDiagnostics, upstreamError } from '../upstream-errors.mjs';

process.env.NODE_ENV = 'test';
const completed = (text = 'Context recovered') => ({ method: 'turn/completed', params: { turn: { status: 'completed',
  items: [{ id: 'final', type: 'agentMessage', phase: 'final_answer', text }] } } });
const compacted = { method: 'turn/completed', params: { turn: { status: 'completed', items: [] } } };
const contextError = { method: 'error', params: { willRetry: false, error: { codexErrorInfo: 'contextWindowExceeded' } } };
const contextFailed = { method: 'turn/completed', params: { turn: { status: 'failed', error: { codexErrorInfo: 'contextWindowExceeded' }, items: [] } } };

async function fixture(t, respond, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshicodex-context-'));
  const previous = process.env.CODEX_BIN;
  const controller = new AbortController();
  const events = [], requests = [];
  const statusWaiters = [];
  let following, followReady;
  let settled = false;
  const relay = { token: 'offline-token', close() {} };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const value = JSON.parse(Buffer.concat(chunks));
    if (req.url === '/v1/continue') { following = res; followReady?.(); return; }
    requests.push(value);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await respond(value, requests, relay)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  relay.url = 'http://127.0.0.1:' + server.address().port + '/v1';
  process.env.CODEX_BIN = join(home, 'offline-codex');
  cpSync(join(import.meta.dirname, 'fixtures/context-codex.mjs'), process.env.CODEX_BIN);
  chmodSync(process.env.CODEX_BIN, 0o700);
  writeFileSync(join(home, 'context-scenario'), options.scenario || 'normal');
  const done = runTurn({ home, cwd: home, threadId: 'existing-thread', prompt: 'Original unexecuted request',
    provider: { model: 'managed-model', contextPolicy: options.contextPolicy, openRelay: async () => relay }, readOnly: true,
    effort: 'ultra', fastMode: true, signal: controller.signal, ...options,
    onEvent(event) { events.push(event); for (const resolve of statusWaiters.splice(0)) resolve(); },
  });
  done.then(() => { settled = true; }, () => { settled = true; });
  t.after(async () => {
    controller.abort();
    await done.catch(() => {});
    if (previous === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = previous;
    server.close(); server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  return { done, events, requests, relay, controller, settled: () => settled,
    rpc: () => readFileSync(join(home, 'context-rpc.jsonl'), 'utf8').trim().split('\n').map(JSON.parse),
    async status(pattern) { while (!events.some(event => event.type === 'status' && pattern.test(event.text))) await new Promise(resolve => statusWaiters.push(resolve)); },
    async continue(messages) {
      if (!following) await new Promise(resolve => { followReady = resolve; });
      following.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(messages));
      following = undefined;
    },
  };
}

test('recognizes context length failures without forwarding upstream content', () => {
  for (const status of [400, 413, 422]) {
    const error = upstreamError(status, { error: { code: 'context_length_exceeded', message: 'private content' } });
    assert.equal(error.contextWindowExceeded, true);
    assert.doesNotMatch(error.message, /private/);
  }
  assert.equal(upstreamError(401, { error: { code: 'context_length_exceeded' } }).contextWindowExceeded, undefined);
});

test('existing failed compaction records remain recoverable after upgrading', () => {
  const details = { compactions: [{ at: 1000, reason: '正在按要求整理上下文' }] };
  assert.equal(hasFailedCompaction({ status: 'error', details }), true);
  for (const status of ['running', 'done', 'stopped']) {
    assert.equal(hasFailedCompaction({ status, details }), false);
  }
  assert.equal(hasFailedCompaction({ status: 'error', details: {
    compactions: [{ ...details.compactions[0], endedAt: 2000 }],
  } }), false);
  assert.equal(hasFailedCompaction({ status: 'error', details: {} }), false);
});

for (const kind of ['native-cli', 'relay-context']) {
  test(kind + ' context failures compact once and resume with the same model and permissions', async t => {
    const f = await fixture(t, (request, requests, relay) => {
      if (request.compact) return [compacted];
      if (requests.length === 1) {
        if (kind === 'relay-context') relay.error = Object.assign(new Error('context'), { contextWindowExceeded: true });
        return kind === 'native-cli' ? [contextError, contextFailed] : [{ ...contextFailed, params: { turn: { status: 'failed', items: [] } } }];
      }
      return [completed()];
    });
    await f.done;
    assert.deepEqual(f.requests.map(request => request.compact), [false, true, false]);
    const first = f.requests[0].params, resumed = f.requests[2].params;
    for (const field of ['model', 'sandboxPolicy', 'effort', 'serviceTier', 'threadId']) assert.deepEqual(resumed[field], first[field]);
    assert.match(resumed.input[0].text, /不要重复已完成/);
    assert.equal(f.rpc().filter(value => value.method === 'thread/compact/start').length, 1);
  });
}

for (const scenario of ['normal', 'standalone', 'standalone-late']) {
  test('nearly full persisted usage compacts before submitting new work (' + scenario + ')', async t => {
    const f = await fixture(t, request => request.compact ? scenario === 'standalone'
      ? [{ method: 'thread/compacted', withoutTurn: true }] : scenario === 'standalone-late'
        ? [{ method: 'thread/compacted' }, { method: 'turn/started', params: { turn: {} } }, compacted] : [compacted] : [completed()], {
      scenario, contextUsage: { used: 85_000, limit: 100_000 },
    });
    await f.done;
    assert.deepEqual(f.requests.map(request => request.compact), [true, false]);
    assert.equal(f.requests[1].params.input[0].text, 'Original unexecuted request');
    const config = f.rpc().find(value => value.method === 'thread/resume').params.config;
    assert.equal(config.model_auto_compact_token_limit, 85_000);
    assert.equal(f.events.some(event => event.text === '上下文即将用满，正在提前压缩'), true);
  });
}

for (const options of [{ compactFirst: true }, { autoCompact: 'early', contextUsage: { used: 65, limit: 100 } }]) {
  test('prepares the context before the new prompt for ' + (options.autoCompact || 'manual'), async t => {
    const f = await fixture(t, request => request.compact ? [compacted] : [completed()], options);
    await f.done;
    assert.deepEqual(f.requests.map(request => request.compact), [true, false]);
    assert.equal(f.requests[1].params.input[0].text, 'Original unexecuted request');
    assert.equal(f.events.filter(event => event.type === 'compacted').length, 1);
    const reason = f.events.find(event => event.type === 'compaction').reason;
    assert.match(reason, options.compactFirst ? /按要求/ : /提前/);
  });
}

test('a resumed thread can reach its request threshold even without token usage', async t => {
  const f = await fixture(t, request => request.compact ? [compacted] : [completed()], { contextCalls: { count: 75 } });
  await f.done;
  assert.deepEqual(f.requests.map(request => request.compact), [true, false]);
  assert.match(f.events.find(event => event.type === 'compaction').reason, /调用上限/);
  assert.equal(f.requests[1].params.input[0].text, 'Original unexecuted request');
});

test('unknown windows, low usage, new threads and ephemeral checks do not trigger precompaction', async t => {
  for (const options of [{ contextUsage: { used: 90_000 } }, { contextUsage: { used: 84, limit: 100 } },
    { threadId: undefined, contextUsage: { used: 90, limit: 100 } }, { ephemeral: true, contextUsage: { used: 90, limit: 100 } }]) {
    const f = await fixture(t, () => [completed()], options);
    await f.done;
    assert.equal(f.requests.some(request => request.compact), false);
  }
});

test('a failed recovery cannot loop back into another compaction', async t => {
  const f = await fixture(t, request => request.compact ? [compacted] : [contextError, contextFailed]);
  await assert.rejects(f.done);
  assert.deepEqual(f.requests.map(request => request.compact), [false, true, false]);
});

test('manual compaction preserves a safe provider refusal instead of a generic failure', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    assert.equal(request.compact, true);
    relay.error = upstreamError(403, { error: { message: 'private credential and conversation' } });
    return [{ method: 'turn/completed', params: { turn: { status: 'failed',
      error: { codexErrorInfo: 'contextWindowExceeded', message: 'private native diagnostics' }, items: [] } } }];
  }, { compactFirst: true });
  await assert.rejects(f.done, error => {
    assert.equal(error.compactionFailure, true);
    assert.match(error.message, /提供商拒绝访问/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(f.requests.length, 1);
  assert.equal(f.rpc().some(request => request.method === 'turn/start'), false);
});

test('a current automatic compaction refusal takes precedence over an earlier overflow', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    relay.error = upstreamError(403, { error: { message: 'private credential and conversation' } });
    return [contextError,
      { method: 'item/started', params: { item: { id: 'auto', type: 'contextCompaction' } } },
      { method: 'turn/completed', params: { turn: { status: 'failed', items: [] } } }];
  });
  await assert.rejects(f.done, error => {
    assert.equal(error.compactionFailure, true);
    assert.match(error.message, /提供商拒绝访问/);
    assert.doesNotMatch(error.message, /超过|private/);
    return true;
  });
  assert.equal(f.requests.length, 1);
});

test('a native automatic compaction failure does not immediately repeat the same compaction', async t => {
  const f = await fixture(t, () => [
    { method: 'item/started', params: { item: { id: 'auto', type: 'contextCompaction' } } },
    contextError, contextFailed,
  ]);
  await assert.rejects(f.done, error => {
    assert.equal(error.compactionFailure, true);
    assert.match(error.message, /压缩请求也超过/);
    return true;
  });
  assert.equal(f.requests.length, 1);
  assert.equal(f.rpc().some(request => request.method === 'thread/compact/start'), false);
});

test('completed automatic compaction clears the preceding overflow before a later unrelated failure', async t => {
  const item = { id: 'auto', type: 'contextCompaction' };
  const f = await fixture(t, (request, requests, relay) => {
    relay.error = upstreamError(400, { error: { code: 'context_length_exceeded' } });
    return [contextError, { method: 'item/started', params: { item } },
      { method: 'item/completed', params: { item } },
      { method: 'turn/completed', params: { turn: { status: 'failed', items: [] } } }];
  });
  await assert.rejects(f.done, error => !error.contextWindowExceeded && !error.compactionFailure);
  assert.equal(f.events.filter(event => event.type === 'compacted').length, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.rpc().some(request => request.method === 'thread/compact/start'), false);
});

test('a session refusal during compaction retains both recovery classifications', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    relay.error = upstreamError(429, { error: { code: 'session_request_limit_exceeded' } });
    return [contextFailed];
  }, { compactFirst: true });
  await assert.rejects(f.done, error => {
    assert.equal(error.compactionFailure, true);
    assert.equal(error.sessionTurnLimitExceeded, true);
    assert.ok(upstreamDiagnostics(error));
    assert.deepEqual(upstreamDiagnostics(error), upstreamDiagnostics(f.relay.error));
    return true;
  });
  assert.equal(f.requests.length, 1);
});

test('an unsupported compaction RPC has a safe actionable diagnosis without replaying work', async t => {
  const f = await fixture(t, () => [completed()], { compactFirst: true, scenario: 'compact-rpc-unsupported' });
  await assert.rejects(f.done, error => {
    assert.equal(error.compactionFailure, true);
    assert.equal(error.compactionUnsupported, true);
    assert.match(error.message, /执行器不支持主动压缩/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(f.requests.length, 0);
  assert.equal(f.rpc().some(request => request.method === 'turn/start'), false);
});

test('a relay summary timeout keeps its safe classification without replaying the task', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    relay.error = Object.assign(new Error('上下文摘要等待超时，已保留任务进度。'), {
      compactionFailure: true, compactionTimeout: true, upstreamRetryExhausted: true,
    });
    return [contextFailed];
  }, { compactFirst: true });
  await assert.rejects(f.done, error => {
    assert.equal(error.compactionFailure, true);
    assert.equal(error.compactionTimeout, true);
    assert.equal(error.upstreamRetryExhausted, true);
    assert.match(error.message, /上下文摘要等待超时/);
    return true;
  });
  assert.equal(f.requests.length, 1);
  assert.equal(f.rpc().some(request => request.method === 'turn/start'), false);
});

test('a long turn can preemptively compact twice when fresh usage reaches the threshold again', async t => {
  let generations = 0;
  const f = await fixture(t, (request, requests, relay) => {
    if (request.compact) return [compacted];
    if (++generations === 3) return [completed()];
    relay.error = Object.assign(new Error('safe context boundary'), {
      contextWindowExceeded: true, preemptiveCompaction: true,
    });
    return [{ method: 'thread/tokenUsage/updated', params: {
      tokenUsage: { last: { totalTokens: 85000 }, modelContextWindow: 100000 },
    } }, { method: 'turn/completed', params: { turn: { status: 'failed', items: [] } } }];
  });
  await f.done;
  assert.deepEqual(f.requests.map(request => request.compact), [false, true, false, true, false]);
  assert.equal(f.rpc().filter(request => request.method === 'thread/compact/start').length, 2);
  assert.equal(f.rpc().filter(request => request.method === 'turn/start').length, 3);
});

test('fresh usage does not allow ordinary repeated context failures to bypass the recovery limit', async t => {
  const f = await fixture(t, request => request.compact ? [compacted] : [
    { method: 'thread/tokenUsage/updated', params: {
      tokenUsage: { last: { totalTokens: 90000 }, modelContextWindow: 100000 },
    } }, contextError, contextFailed,
  ]);
  await assert.rejects(f.done);
  assert.deepEqual(f.requests.map(request => request.compact), [false, true, false]);
});

for (const [label, usage] of [
  ['missing', undefined],
  ['invalid', { tokenUsage: { last: { totalTokens: 90000 }, modelContextWindow: 0 } }],
  ['below threshold', { tokenUsage: { last: { totalTokens: 1000 }, modelContextWindow: 100000 } }],
  ['child thread', { threadId: 'unrelated-child', tokenUsage: { last: { totalTokens: 90000 }, modelContextWindow: 100000 } }],
  ['retired turn', { turnId: 'turn-1', tokenUsage: { last: { totalTokens: 90000 }, modelContextWindow: 100000 } }],
]) {
  test('repeated preemptive errors cannot compact again with ' + label + ' fresh usage', async t => {
    let generations = 0;
    const f = await fixture(t, (request, requests, relay) => {
      if (request.compact) return [compacted];
      relay.error = Object.assign(new Error('safe context boundary'), {
        contextWindowExceeded: true, preemptiveCompaction: true,
      });
      const params = ++generations === 1
        ? { tokenUsage: { last: { totalTokens: 90000 }, modelContextWindow: 100000 } } : usage;
      return [...(params ? [{ method: 'thread/tokenUsage/updated', params }] : []),
        { method: 'turn/completed', params: { turn: { status: 'failed', items: [] } } }];
    });
    await assert.rejects(f.done);
    assert.deepEqual(f.requests.map(request => request.compact), [false, true, false]);
    assert.equal(f.rpc().filter(request => request.method === 'thread/compact/start').length, 1);
  });
}

test('a context error directly rejecting turn/start recovers without waiting for turn/completed', async t => {
  const f = await fixture(t, request => request.compact ? [compacted] : [completed()], { scenario: 'rpc-context' });
  await f.done;
  assert.deepEqual(f.requests.map(request => request.compact), [true, false]);
  assert.equal(f.requests[1].params.input[0].text, 'Original unexecuted request');
  assert.equal(f.rpc().filter(value => value.method === 'turn/start').length, 2);
});

test('automatic compaction has a hard deadline even while metadata continues', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, () => [{ method: 'item/started', params: { item: { id: 'auto', type: 'contextCompaction' } } },
    { method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { totalTokens: 99 }, modelContextWindow: 100 } } }]);
  const rejected = assert.rejects(f.done, /上下文压缩超时/);
  await f.status(/正在压缩/);
  t.mock.timers.tick(119_999);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(f.requests.length, 1);
  assert.equal(f.rpc().some(value => value.method === 'thread/compact/start'), false);
});

test('completed automatic compaction permits long tools without replaying the current turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const item = { id: 'auto', type: 'contextCompaction' };
  const f = await fixture(t, () => [{ method: 'item/started', params: { item } },
    { method: 'item/completed', params: { item } },
    { method: 'item/started', params: { item: { id: 'tool', type: 'commandExecution', command: 'sleep 180', status: 'inProgress' } } }]);
  await f.status(/上下文已压缩/);
  t.mock.timers.tick(180_000);
  assert.equal(f.settled(), false);
  await f.continue([completed()]);
  await f.done;
  assert.equal(f.requests.length, 1);
  assert.equal(f.rpc().filter(value => value.method === 'turn/start').length, 1);
});

test('canceling a proactive compaction never submits the unexecuted prompt', async t => {
  const f = await fixture(t, () => [], { contextUsage: { used: 90, limit: 100 } });
  const rejected = assert.rejects(f.done, { name: 'AbortError' });
  await f.status(/提前压缩/);
  f.controller.abort();
  await rejected;
  assert.equal(f.rpc().filter(value => value.method === 'turn/start').length, 0);
});

test('the installed CLI precompacts a resumed thread before receiving its new prompt', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'hoshicodex-real-precompact-'));
  mkdirSync(join(home, '.codex'));
  const previous = process.env.CODEX_BIN;
  const requests = [], events = [];
  let phase = 'initial', threadId;
  const relay = { token: 'offline-token', close() {} };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ phase, body });
    const item = { id: 'msg_' + requests.length, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Offline summary and result', annotations: [] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'resp_' + requests.length, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + requests.length, status: 'completed', output: [item] } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  relay.url = 'http://127.0.0.1:' + server.address().port + '/v1';
  process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = previous;
    server.close(); server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  const turn = { home, cwd: home, provider: { model: 'offline-test-model', openRelay: async () => relay },
    readOnly: true, signal: t.signal, onEvent(event) {
      events.push(event);
      if (event.type === 'thread') threadId = event.threadId;
      if (event.type === 'status' && event.text.includes('提前压缩')) phase = 'compacting';
      if (event.type === 'status' && event.text.includes('上下文已压缩')) phase = 'continued';
    } };
  await runTurn({ ...turn, prompt: 'First offline request' });
  assert.ok(threadId);
  await runTurn({ ...turn, threadId, prompt: 'NEW ORIGINAL USER PROMPT', contextUsage: { used: 85_000, limit: 100_000 } });
  assert.equal(requests.filter(request => request.phase === 'compacting').length, 1);
  const continued = requests.filter(request => request.phase === 'continued');
  assert.equal(continued.length, 1);
  assert.match(JSON.stringify(continued[0].body.input), /NEW ORIGINAL USER PROMPT/);
  assert.doesNotMatch(JSON.stringify(requests.filter(request => request.phase === 'compacting')), /NEW ORIGINAL USER PROMPT/);
  assert.ok(events.some(event => event.text === '上下文已压缩，正在继续'));
});

const rolloverPolicy = { mode: 'rollover', contextWindow: 128000 };

test('no-compaction policy overrides native limits on resumed threads and skips manual compaction', async t => {
  const f = await fixture(t, () => [completed('No compaction needed')], {
    contextPolicy: rolloverPolicy, compactFirst: true, contextUsage: { used: 120000, limit: 128000 },
    contextCalls: { count: 99 },
  });
  await f.done;
  const resume = f.rpc().find(request => request.method === 'thread/resume');
  assert.equal(resume.params.config.model_context_window, 1_000_000_000);
  assert.equal(resume.params.config.model_auto_compact_token_limit, 900_000_000);
  assert.equal(resume.params.config.model_post_turn_compact_threshold_percent, 0);
  assert.equal(f.rpc().some(request => request.method === 'thread/compact/start'), false);
  assert.equal(f.requests.length, 1, 'persisted usage waits for a complete relay input boundary');
});

test('no-compaction policy replaces a stopped CLI session using completed tool receipts', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    if (requests.length === 1) {
      relay.checkpointInput = [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Original unexecuted request' }] },
        { type: 'function_call', call_id: 'finished-call', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
        { type: 'function_call_output', call_id: 'finished-call', output: 'Exit code: 0\\n/workspace' },
      ];
      relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
      return [contextFailed];
    }
    relay.error = undefined;
    return [completed('Resumed without compaction')];
  }, { contextPolicy: rolloverPolicy });
  await f.done;
  assert.equal(f.requests.length, 2);
  assert.equal(f.rpc().some(request => request.method === 'thread/compact/start'), false);
  assert.equal(f.rpc().filter(request => request.method === 'thread/start').length, 1);
  assert.equal(f.events.filter(event => event.type === 'rollover').length, 1);
  assert.equal(f.events.filter(event => event.type === 'rolledOver').length, 1);
  assert.match(f.requests[1].params.input[0].text, /finished-call/);
  assert.match(f.requests[1].params.input[0].text, /Original unexecuted request/);
});

test('no-compaction policy refuses an unmarked or incomplete continuation boundary', async t => {
  for (const unsafe of ['unmarked', 'missing-receipts']) {
    const f = await fixture(t, (request, requests, relay) => {
      relay.error = Object.assign(new Error('Boundary unavailable'), {
        contextWindowExceeded: true, ...(unsafe === 'missing-receipts' ? { sessionRolloverRequired: true } : {}),
      });
      return [contextFailed];
    }, { contextPolicy: rolloverPolicy });
    await assert.rejects(f.done);
    assert.equal(f.requests.length, 1);
    assert.equal(f.rpc().some(request => request.method === 'thread/compact/start'), false);
    assert.equal(f.events.some(event => event.type === 'rollover'), false);
  }
});


for (const terminal of ['completed', 'failed']) {
  test('no-compaction handoff waits for a pending command to actually finish: ' + terminal, async t => {
    const f = await fixture(t, (request, requests, relay) => {
      if (requests.length > 1) { relay.error = undefined; return [completed('Resumed after command exit')]; }
      relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Task' }];
      relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
      return [
        { method: 'item/started', params: { item: { id: 'running-command', type: 'commandExecution', command: 'sleep 3', status: 'inProgress' } } },
        contextFailed,
      ];
    }, { contextPolicy: rolloverPolicy, scenario: 'wait-child-rollover' });
    await f.status(/等待运行中的工具完成/);
    assert.equal(f.settled(), false);
    assert.equal(f.requests.length, 1);
    // Retried/late main terminal notifications must not stop the live tool.
    f.relay.error = undefined;
    await f.continue([contextFailed]);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.settled(), false);
    assert.equal(f.events.some(event => event.type === 'rollover'), false);
    await f.continue([{ method: 'item/completed', params: { item: { id: 'running-command', type: 'commandExecution',
      command: 'sleep 3', status: terminal, exitCode: terminal === 'failed' ? 2 : 0, aggregatedOutput: 'Actual command output.' } } }]);
    await f.done;
    assert.equal(f.requests.length, 2);
    assert.equal(f.events.filter(event => event.type === 'rollover').length, 1);
    assert.match(f.requests[1].params.input[0].text, /Actual command output/);
    assert.ok(f.requests[1].params.input[0].text.includes(terminal));
  });
}

test('canceling while waiting for a pending command never starts a replacement', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Task' }];
    relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
    return [{ method: 'item/started', params: { item: { id: 'running-command', type: 'commandExecution',
      command: 'sleep 3', status: 'inProgress' } } }, contextFailed];
  }, { contextPolicy: rolloverPolicy, scenario: 'wait-child-rollover' });
  await f.status(/等待运行中的工具完成/);
  f.controller.abort();
  await assert.rejects(f.done, { name: 'AbortError' });
  assert.equal(f.requests.length, 1);
  assert.equal(f.events.some(event => event.type === 'rollover'), false);
});


test('canceling while retiring the old session never starts a replacement', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Task' }];
    relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
    return [contextFailed];
  }, { contextPolicy: rolloverPolicy });
  // Abort as soon as the first model request is accepted, before the failed
  // response can authorize any new session.
  while (!f.requests.length) await new Promise(resolve => setImmediate(resolve));
  f.controller.abort();
  await assert.rejects(f.done, { name: 'AbortError' });
  assert.equal(f.requests.length, 1);
  assert.equal(f.rpc().some(request => request.method === 'thread/start'), false);
});

test('repeated replacement sessions without new receipts stop instead of looping', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Task without progress' }];
    relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
    return [contextFailed];
  }, { contextPolicy: rolloverPolicy });
  await assert.rejects(f.done, /新会话仍无法容纳/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.events.filter(event => event.type === 'rollover').length, 1);
});


test('a worker that ignores no-compaction settings cannot start a native summary', async t => {
  const f = await fixture(t, () => [
    { method: 'item/started', params: { item: { id: 'ignored-config', type: 'contextCompaction' } } },
  ], { contextPolicy: rolloverPolicy });
  await assert.rejects(f.done, /未能关闭上下文压缩/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.events.some(event => event.type === 'compaction' || event.type === 'rollover'), false);
  assert.equal(f.rpc().some(request => request.method === 'thread/compact/start'), false);
});

test('replacement sessions continue past thirty total and per-session active minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await fixture(t, () => [], { contextPolicy: rolloverPolicy });
  while (!f.requests.length) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(20 * 60_000);
  f.relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Task' }];
  f.relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
  await f.continue([contextFailed]);
  while (f.requests.length < 2 && !f.settled()) await new Promise(resolve => setImmediate(resolve));
  f.relay.error = undefined;
  assert.equal(f.requests.length, 2);
  t.mock.timers.tick(40 * 60_000);
  assert.equal(f.settled(), false);
  await f.continue([completed('Task completed after a long continuation')]);
  await f.done;
  assert.equal(f.requests.length, 2);
  assert.equal(f.events.filter(event => event.type === 'rollover').length, 1);
  assert.equal(f.rpc().filter(request => request.method === 'turn/interrupt').length, 0);
});


test('a completed spawn receipt waits past thirty minutes for its child before replacing the session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await fixture(t, (request, requests, relay) => {
    if (requests.length > 1) { relay.error = undefined; return [completed('Task resumed after child finished')]; }
    relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Delegated task' }];
    relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
    return [
      { method: 'item/completed', params: { item: { id: 'spawned-child', type: 'collabAgentToolCall',
        tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['active-child'],
        agentsStates: { 'active-child': { status: 'running' } } } } },
      contextFailed,
    ];
  }, { contextPolicy: rolloverPolicy, scenario: 'wait-child-rollover' });
  await f.status(/等待子任务完成/);
  t.mock.timers.tick(45 * 60_000);
  assert.equal(f.settled(), false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.events.some(event => event.type === 'rollover'), false);
  await f.continue([{ method: 'turn/completed', params: { threadId: 'active-child', turn: {
    id: 'child-turn', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Independent verification finished.' }],
  } } }]);
  await f.done;
  assert.equal(f.requests.length, 2);
  assert.equal(f.events.filter(event => event.type === 'rollover').length, 1);
  assert.ok(f.requests[1].params.input[0].text.includes('Independent verification finished.'));
});


test('old repeated tool receipts do not reset the replacement progress guard', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    relay.checkpointInput = [
      { type: 'message', role: 'user', content: 'Task' },
      { type: 'function_call', call_id: 'old-finished-call', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
      { type: 'function_call_output', call_id: 'old-finished-call', output: 'Old completed result' },
    ];
    relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
    return [contextFailed];
  }, { contextPolicy: rolloverPolicy });
  await assert.rejects(f.done, /新会话仍无法容纳/);
  assert.equal(f.requests.length, 3);
  assert.equal(f.events.filter(event => event.type === 'rollover').length, 2);
});


for (const childEnd of ['failed', 'cancelled']) {
  test('waiting for child handoff handles ' + childEnd + ' without replaying task work', async t => {
    const f = await fixture(t, (request, requests, relay) => {
      if (requests.length > 1) { relay.error = undefined; return [completed('Child result acknowledged')]; }
      relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Delegated task' }];
      relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
      return [
        { method: 'item/completed', params: { item: { id: 'spawn-child', type: 'collabAgentToolCall',
          tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['known-child'],
          agentsStates: { 'known-child': { status: 'running' } } } } }, contextFailed,
      ];
    }, { contextPolicy: rolloverPolicy, scenario: 'wait-child-rollover' });
    await f.status(/等待子任务完成/);
    assert.equal(f.settled(), false);
    if (childEnd === 'cancelled') {
      f.controller.abort();
      await assert.rejects(f.done, { name: 'AbortError' });
      assert.equal(f.requests.length, 1);
      assert.equal(f.events.some(event => event.type === 'rollover'), false);
    } else {
      await f.continue([{ method: 'turn/completed', params: { threadId: 'known-child', turn: {
        id: 'child-turn', status: 'failed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Independent verification failed; no files changed.' }],
      } } }]);
      await f.done;
      assert.equal(f.requests.length, 2);
      assert.ok(f.requests[1].params.input[0].text.includes('Independent verification failed'));
      assert.ok(f.requests[1].params.input[0].text.includes('failed'));
    }
  });
}


test('unrelated child terminal notifications cannot release a pending handoff', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Delegated task' }];
    relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
    return [
      { method: 'item/completed', params: { item: { id: 'spawn-known', type: 'collabAgentToolCall',
        tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['known-running-child'],
        agentsStates: { 'known-running-child': { status: 'running' } } } } }, contextFailed,
    ];
  }, { contextPolicy: rolloverPolicy, scenario: 'wait-child-rollover' });
  await f.status(/等待子任务完成/);
  await f.continue([{ method: 'turn/completed', params: { threadId: 'unrelated-child', turn: {
    id: 'unrelated-turn', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Unrelated text must be ignored.' }],
  } } }]);
  // Let the stdio notification reach the bridge before observing its state.
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.settled(), false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.events.some(event => event.type === 'rollover'), false);
  f.controller.abort();
  await assert.rejects(f.done, { name: 'AbortError' });
});

test('handoff keeps a child app-server alive after its final while its background command is running', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    if (requests.length > 1) { relay.error = undefined; return [completed('Child command accounted for')]; }
    relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Delegated background task' }];
    relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
    return [
      { method: 'item/completed', params: { item: { id: 'spawn-background-child', type: 'collabAgentToolCall',
        tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['background-child'],
        agentsStates: { 'background-child': { status: 'running' } } } } },
      { method: 'item/started', params: { threadId: 'background-child', turnId: 'child-turn', item: {
        id: 'child-command', type: 'commandExecution', command: 'sleep 3', status: 'inProgress' } } },
      contextFailed,
    ];
  }, { contextPolicy: rolloverPolicy, scenario: 'wait-child-rollover' });
  await f.status(/等待运行中的工具完成/);
  await f.continue([{ method: 'turn/completed', params: { threadId: 'background-child', turn: {
    id: 'child-turn', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Child final before its background exit.' }],
  } } }]);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.settled(), false, 'a child final is not proof that its yielded process exited');
  assert.equal(f.events.some(event => event.type === 'rollover'), false);
  await f.continue([{ method: 'item/completed', params: { threadId: 'background-child', turnId: 'child-turn', item: {
    id: 'child-command', type: 'commandExecution', command: 'sleep 3', status: 'completed', exitCode: 0,
    aggregatedOutput: 'Child background exited successfully.' } } }]);
  await f.done;
  assert.equal(f.requests.length, 2);
  const handoff = f.requests[1].params.input[0].text;
  assert.match(handoff, /Child final before its background exit/);
  assert.match(handoff, /Child background exited successfully/);
});

test('command terminal arriving before the main failed turn remains in the handoff', async t => {
  const f = await fixture(t, (request, requests, relay) => {
    if (requests.length > 1) { relay.error = undefined; return [completed('Terminal retained')]; }
    relay.checkpointInput = [{ type: 'message', role: 'user', content: 'Task' }];
    relay.error = Object.assign(new Error('Boundary reached'), { sessionRolloverRequired: true });
    return [
      { method: 'item/started', params: { item: { id: 'just-finished-command', type: 'commandExecution', command: 'pwd', status: 'inProgress' } } },
      { method: 'item/completed', params: { item: { id: 'just-finished-command', type: 'commandExecution',
        command: 'pwd', status: 'completed', exitCode: 0, aggregatedOutput: 'Terminal arrived before main failure.' } } },
      contextFailed,
    ];
  }, { contextPolicy: rolloverPolicy });
  await f.done;
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].params.input[0].text, /Terminal arrived before main failure/);
});
