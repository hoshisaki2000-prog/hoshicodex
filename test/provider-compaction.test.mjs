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
import { runTurn } from '../codex-bridge.mjs';
import { createProviders } from '../providers.mjs';
import { ApiError } from '../http.mjs';
import { upstreamDiagnostics } from '../upstream-errors.mjs';

const ordinaryInstructions = 'Continue the authorized task and delegate work when useful.';
const history = [
  { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'exec_command' }] },
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Finish the offline task.' }] },
  { type: 'function_call', call_id: 'done-tool', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
  { type: 'function_call_output', call_id: 'done-tool', output: 'offline completed tool result' },
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Create a CONTEXT CHECKPOINT COMPACTION.' }] },
];
const input = () => ({ model: 'ignored-user-model', input: structuredClone(history),
  tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
  tool_choice: 'auto', parallel_tool_calls: true, service_tier: 'priority',
  reasoning: { effort: 'low', context: 'all_turns' }, stream: true });

function responseEvents(text) {
  const item = { id: 'offline-message', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }] };
  return [
    { type: 'response.created', response: { id: 'offline-response', status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'offline-response', status: 'completed', output: [item],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n');
}

async function fixture(t, { protocol = 'responses', respond } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-provider-compact-'));
  mkdirSync(join(home, '.codex'));
  // Keep offline CLI integration tests independent of plugin registry clones.
  writeFileSync(join(home, '.codex', 'config.toml'), '[features]\nplugins = false\nremote_plugin = false\n');
  const saved = Object.fromEntries(['NODE_ENV', 'CODEX_BIN', 'PANEL_MASTER_FILE'].map(key => [key, process.env[key]]));
  process.env.PANEL_MASTER_FILE = join(home, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const db = new DatabaseSync(':memory:');
  const requests = [];
  t.mock.method(https, 'request', (options, callback) => {
    const request = new Writable({ write(bytes, encoding, next) {
      const body = JSON.parse(bytes);
      requests.push({ path: options.path, headers: options.headers, body });
      const summary = JSON.stringify(body).includes('本次请求只生成供同一任务继续使用的上下文摘要');
      const text = summary ? 'MOCK SUMMARY CHECKPOINT: the offline tool is complete.' : 'Offline task result.';
      const result = respond?.(body, options) || (protocol === 'chat'
        ? { type: 'application/json', chunks: [JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })] }
        : { type: 'text/event-stream', chunks: responseEvents(text) });
      const stream = Readable.from(result.chunks.map(chunk => Buffer.from(chunk)));
      stream.statusCode = result.status || 200;
      stream.headers = { 'content-type': result.type || 'application/json' };
      callback(stream);
      next();
    } });
    request.setTimeout = () => request;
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
  await providers.handle('POST', '/api/providers', { name: 'offline provider', protocol,
    model: 'gpt-6.3-astra', apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1' });
  const provider = providers.current({ effort: 'ultra', fastMode: true });
  async function relay() {
    const handle = await provider.openRelay(t.signal, ordinaryInstructions);
    handle.setContextState({ threadId: 'main', compacting: true, mode: 'standard' });
    t.after(() => handle.close());
    return handle;
  }
  async function send(handle, { thread = 'main', path = '/responses', body = input() } = {}) {
    const response = await fetch(handle.url + path, { method: 'POST', signal: t.signal,
      headers: { authorization: 'Bearer ' + handle.token, 'session-id': thread, 'thread-id': thread },
      body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  }
  return { home, provider, requests, relay, send };
}

test('native main-thread summary disables tools and work-mode injection while preserving history and CLI effort', async t => {
  const f = await fixture(t);
  const relay = await f.relay();
  let notices = 0;
  relay.progressEvents.addEventListener('compact-summary', () => notices++);
  assert.equal((await f.send(relay)).status, 200);
  const body = f.requests[0].body;
  assert.equal(body.model, 'gpt-6.3-astra');
  assert.deepEqual(body.tools, []);
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.parallel_tool_calls, undefined);
  assert.equal(body.service_tier, undefined);
  assert.deepEqual(body.reasoning, { effort: 'low', context: 'all_turns' });
  assert.equal(body.input.some(item => item.type === 'additional_tools'), false);
  assert.deepEqual(body.input.filter(item => ['function_call', 'function_call_output'].includes(item.type)), history.slice(2, 4));
  assert.equal(JSON.stringify(body.input).includes(ordinaryInstructions), false);
  assert.match(body.input.at(-2).content[0].text, /只生成.*上下文摘要/);
  assert.deepEqual(body.input.at(-1), history.at(-1));
  assert.equal(notices, 1);
});

test('child threads and ordinary main turns retain tools, work instructions and personal task policy', async t => {
  const f = await fixture(t);
  const relay = await f.relay();
  for (const compacting of [true, false]) {
    relay.setContextState({ threadId: 'main', compacting, mode: 'standard' });
    assert.equal((await f.send(relay, { thread: compacting ? 'child' : 'main' })).status, 200);
    const body = f.requests.at(-1).body;
    assert.deepEqual(body.tools, input().tools);
    assert.equal(body.tool_choice, 'auto');
    assert.equal(body.parallel_tool_calls, true);
    assert.equal(body.service_tier, 'priority');
    assert.equal(body.reasoning.effort, 'xhigh');
    assert.ok(body.input.some(item => item.type === 'additional_tools'));
    assert.ok(JSON.stringify(body.input).includes(ordinaryInstructions));
  }
});

test('Chat Completions native summaries preserve completed tool history without making tools available', async t => {
  const f = await fixture(t, { protocol: 'chat' });
  assert.equal((await f.send(await f.relay())).status, 200);
  const { path, body } = f.requests[0];
  assert.equal(path, '/v1/chat/completions');
  assert.equal(body.tools, undefined);
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.service_tier, undefined);
  assert.ok(body.messages.some(message => message.role === 'tool' && message.content.includes('offline completed tool result')));
  assert.equal(JSON.stringify(body.messages).includes(ordinaryInstructions), false);
});

for (const [status, code, expected] of [
  [400, 'context_length_exceeded', 'contextWindowExceeded'],
  [422, 'session_turn_limit_exceeded', 'compactionSessionLimitExceeded'],
  [403, 'client_not_allowed', undefined],
  [401, 'invalid_api_key', undefined],
]) {
  test('native summary HTTP ' + status + '/' + code + ' preserves its safe failure category with bounded session recovery', async t => {
    const f = await fixture(t, { respond: () => ({ status,
      chunks: [JSON.stringify({ error: { code, message: 'private-upstream-echo offline-test-key' } })] }) });
    const relay = await f.relay();
    const result = await f.send(relay);
    assert.equal(result.status, 400);
    assert.equal(relay.error.compactionFailure, true);
    if (expected) assert.equal(relay.error[expected], true);
    assert.equal(relay.error.compactionUnsupported, undefined);
    assert.doesNotMatch(result.text, /private-upstream-echo|offline-test-key/);
    assert.equal(f.requests.length, expected === 'compactionSessionLimitExceeded' ? 2 : 1);
  });
}

for (const status of [404, 405, 501]) {
  test('dedicated compact HTTP ' + status + ' is classified as unsupported without changing provider or session', async t => {
    const f = await fixture(t, { respond: () => ({ status,
      chunks: [JSON.stringify({ error: { code: 'endpoint_not_found', message: 'private-upstream-echo' } })] }) });
    const relay = await f.relay();
    const result = await f.send(relay, { path: '/responses/compact' });
    assert.equal(result.status, 400);
    assert.equal(relay.error.compactionFailure, true);
    assert.equal(relay.error.compactionUnsupported, true);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers['session-id'], 'main');
    assert.equal(f.requests[0].body.model, 'gpt-6.3-astra');
  });
}

for (const [label, chunks] of [
  ['invalid JSON', ['not a JSON response']],
  ['missing output', [JSON.stringify({ object: 'unexpected' })]],
  ['empty output', [JSON.stringify({ output: [] })]],
  ['HTTP 200 error', [JSON.stringify({ error: { code: 'unsupported_compaction', message: 'private-upstream-echo' } })]],
]) {
  test('dedicated compact rejects ' + label + ' with a safe classified error', async t => {
    const f = await fixture(t, { respond: () => ({ chunks }) });
    const relay = await f.relay();
    const result = await f.send(relay, { path: '/responses/compact' });
    assert.equal(result.status, 400);
    assert.equal(relay.error.compactionFailure, true);
    assert.doesNotMatch(result.text, /private-upstream-echo|not a JSON response/);
  });
}

for (const path of ['/responses', '/responses/compact']) {
  const code = 'session_call_limit_exceeded';
  const detail = { code, message: 'private-session-message offline-test-key',
    headers: { authorization: 'Bearer offline-test-key', 'x-private': 'private-header-value' } };
  for (const [label, type, data] of [
    ['top-level JSON error', 'application/json', { type: 'error', ...detail }],
    ['wrapped JSON error', 'application/json', { body: JSON.stringify({ error: detail }) }],
    ['top-level SSE error', 'text/event-stream', { type: 'error', ...detail }],
    ['wrapped SSE error', 'text/event-stream', { data: { error: detail } }],
  ]) {
    test(path + ' HTTP 200 ' + label + ' retains compaction session-limit flags and safe upstream diagnostics', async t => {
      const logs = [];
      t.mock.method(console, 'warn', (...args) => logs.push(args));
      const f = await fixture(t, { respond: () => ({ type,
        chunks: [type === 'text/event-stream' ? 'data: ' + JSON.stringify(data) + '\n\n' : JSON.stringify(data)] }) });
      const relay = await f.relay();
      const retries = [];
      relay.retryEvents.addEventListener('retry', event => retries.push(event.detail));
      const result = await f.send(relay, { path });
      assert.equal(result.status, 400);
      assert.equal(relay.error.compactionFailure, true);
      assert.equal(relay.error.sessionTurnLimitExceeded, true);
      assert.equal(relay.error.compactionSessionLimitExceeded, true);
      assert.equal(relay.error.compactionUnsupported, undefined);
      assert.notEqual(relay.error.retryable, true);
      assert.match(result.text, /回复次数上限/);
      assert.doesNotMatch(result.text, /请求格式|private-|offline-test-key/);
      const diagnostic = upstreamDiagnostics(relay.error);
      assert.equal(diagnostic.httpStatus, 200);
      assert.equal(diagnostic.upstreamCode, code);
      assert.equal(diagnostic.category, 'session_limit');
      assert.equal(diagnostic.operation, path);
      assert.equal(logs.length, 2);
      const log = JSON.parse(logs[0].find(value => typeof value === 'string' && value.startsWith('{')));
      assert.deepEqual(log, diagnostic);
      assert.doesNotMatch(JSON.stringify(logs), /private-|offline-test-key|Bearer|authorization|Finish the offline task|completed tool result/);
      assert.equal(f.requests.length, 2);
      assert.notEqual(f.requests[1].headers['session-id'], f.requests[0].headers['session-id']);
      assert.deepEqual(retries, []);
    });
  }
}

test('dedicated compact accepts JSON and normalizes compatible SSE completion into JSON', async t => {
  for (const type of [null, 'text/event-stream', 'Text/Event-Stream; charset=utf-8']) {
    const f = await fixture(t, { respond: () => type
      ? { type, chunks: responseEvents('Offline summary.') }
      : { chunks: [JSON.stringify({ output: [{ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: 'Offline summary.' }] }] })] } });
    const result = await f.send(await f.relay(), { path: '/responses/compact' });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.text).output[0].content[0].text, 'Offline summary.');
  }
});

for (const suffix of ['', '\n', '\r\n']) {
  test('dedicated compact accepts a complete SSE terminal event with EOF suffix ' + JSON.stringify(suffix), async t => {
    const output = [{ type: 'compaction', encrypted_content: 'offline-checkpoint' }];
    const f = await fixture(t, { respond: () => ({ type: 'text/event-stream',
      chunks: ['data: ' + JSON.stringify({ type: 'response.completed', response: { output } }) + suffix] }) });
    const relay = await f.relay();
    const result = await f.send(relay, { path: '/responses/compact' });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.text).output, output);
    assert.equal(f.requests.length, 1);
    assert.equal(relay.error, undefined);
  });
}

for (const [label, event] of [
  ['a terminal failure', JSON.stringify({ type: 'response.failed', response: {
    error: { code: 'context_length_exceeded', message: 'private-upstream-echo' } } })],
  ['an unfinished terminal event', '{"type":"response.completed","private":"unfinished'],
  ['a partial summary', JSON.stringify({ type: 'response.output_text.delta', delta: 'private partial summary' })],
]) {
  test('dedicated compact rejects ' + label + ' at EOF without exposing upstream data', async t => {
    const f = await fixture(t, { respond: () => ({ type: 'text/event-stream', chunks: ['data: ' + event] }) });
    const relay = await f.relay();
    const result = await f.send(relay, { path: '/responses/compact' });
    assert.equal(result.status, 400);
    assert.equal(relay.error.compactionFailure, true);
    if (label === 'a terminal failure') assert.equal(relay.error.contextWindowExceeded, true);
    assert.doesNotMatch(result.text, /private|unfinished/);
    assert.equal(f.requests.length, 1);
  });
}

test('the installed CLI summarizes gpt-6.3-astra in place and continues with normalized text-only summary requests',
  { timeout: 30000 }, async t => {
    const f = await fixture(t);
    process.env.NODE_ENV = 'test';
    process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
    let threadId;
    const events = [];
    const turn = { home: f.home, cwd: f.home, provider: f.provider, readOnly: true,
      instructions: ordinaryInstructions, signal: t.signal, onEvent(event) {
        events.push(event);
        if (event.type === 'thread') threadId = event.threadId;
      } };
    await runTurn({ ...turn, prompt: 'First offline task.' });
    const originalThread = threadId;
    await runTurn({ ...turn, threadId, compactFirst: true, prompt: 'Continue the offline task.',
      contextUsage: { used: 85000, limit: 100000 } });
    assert.equal(threadId, originalThread);
    const summaries = f.requests.filter(request => JSON.stringify(request.body).includes('本次请求只生成供同一任务继续使用的上下文摘要'));
    assert.equal(summaries.length, 1);
    assert.deepEqual(summaries[0].body.tools, []);
    assert.equal(summaries[0].body.tool_choice, undefined);
    assert.equal(summaries[0].body.service_tier, undefined);
    assert.ok(f.requests.every(request => request.body.model === 'gpt-6.3-astra'));
    assert.match(JSON.stringify(f.requests.at(-1).body.input), /MOCK SUMMARY CHECKPOINT/);
    assert.ok(events.some(event => event.type === 'compacted'));
  });

test('the installed CLI trims history and completes native compaction after a gateway context-length error',
  { timeout: 30000 }, async t => {
    let firstSummaryLength;
    let overflows = 0;
    const f = await fixture(t, { respond(body) {
      const compacting = JSON.stringify(body).includes('本次请求只生成供同一任务继续使用的上下文摘要');
      if (compacting) {
        firstSummaryLength ??= JSON.stringify(body.input).length;
      }
      if (compacting && JSON.stringify(body.input).length >= firstSummaryLength && overflows++ < 12) {
        return { status: 413, chunks: [JSON.stringify({ error: { code: 'context_length_exceeded',
          type: 'invalid_request_error', message: 'private-upstream-context-error' } })] };
      }
    } });
    process.env.NODE_ENV = 'test';
    process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
    let threadId;
    const events = [];
    const turn = { home: f.home, cwd: f.home, provider: f.provider, readOnly: true, signal: t.signal,
      onEvent(event) { events.push(event); if (event.type === 'thread') threadId = event.threadId; } };
    await runTurn({ ...turn, prompt: 'First offline goal and its constraints.' });
    await runTurn({ ...turn, threadId, prompt: 'Another completed offline step.' });
    const originalThread = threadId;
    await runTurn({ ...turn, threadId, compactFirst: true, prompt: 'Continue after the recovered compaction.' });
    const summaries = f.requests.filter(request => JSON.stringify(request.body).includes('本次请求只生成供同一任务继续使用的上下文摘要'));
    assert.ok(summaries.length >= 2 && summaries.length <= 13);
    assert.ok(JSON.stringify(summaries.at(-1).body.input).length < firstSummaryLength,
      JSON.stringify(summaries.map(request => ({ count: request.body.input.length,
        chars: JSON.stringify(request.body.input).length }))));
    assert.equal(threadId, originalThread);
    assert.ok(summaries.every(request => request.headers['session-id'] === originalThread));
    assert.ok(f.requests.every(request => request.body.model === 'gpt-6.3-astra'));
    assert.ok(events.some(event => event.type === 'compacted'));
    assert.doesNotMatch(JSON.stringify(events), /private-upstream-context-error/);
    assert.match(JSON.stringify(f.requests.at(-1).body.input), /MOCK SUMMARY CHECKPOINT/);
  });
