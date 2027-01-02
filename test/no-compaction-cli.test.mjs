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

function outputFrames(item, id, usage) {
  return [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0,
      item: { ...item, ...(item.type === 'function_call' ? { arguments: '' } : { status: 'in_progress', content: [] }) } },
    ...(item.type === 'function_call' ? [{ type: 'response.function_call_arguments.delta', item_id: item.id,
      output_index: 0, delta: item.arguments }] : []),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: {
      input_tokens: usage, output_tokens: 10, total_tokens: usage + 10,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
    } } },
  ].map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
}

for (const boundary of ['session', 'tokens', 'resumed', 'context', 'background']) {
  test('installed CLI rolls over without compaction or replaying a completed tool at the ' + boundary + ' boundary',
  { timeout: 45000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'hoshi-no-compaction-cli-'));
    mkdirSync(join(home, '.codex'));
    // A stale CLI setting must not override the model's no-compaction policy.
    writeFileSync(join(home, '.codex/config.toml'), [
      'model_auto_compact_token_limit=1',
      '[features]', 'plugins=false', 'remote_plugin=false', '',
    ].join('\n'));
    const original = Object.fromEntries(['NODE_ENV', 'CODEX_BIN', 'PANEL_MASTER_FILE'].map(key => [key, process.env[key]]));
    process.env.NODE_ENV = 'test';
    process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
    process.env.PANEL_MASTER_FILE = join(home, 'master');
    writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
    const db = new DatabaseSync(':memory:');
    const requests = [], events = [];
    let initialIdentity;
    t.mock.method(https, 'request', (options, callback) => {
      const request = new Writable({ write(bytes, encoding, next) {
        const body = JSON.parse(bytes);
        const identity = options.headers['session-id'] || options.headers.session_id;
        initialIdentity ||= identity;
        requests.push({ body, identity, path: options.path });
        const denied = ['session', 'context'].includes(boundary) && requests.length === 2;
        let response;
        if (denied) {
          response = Readable.from([Buffer.from(JSON.stringify({ error: { code: boundary === 'context' ? 'context_length_exceeded' : 'session_turn_limit_exceeded',
            type: 'invalid_request_error', message: 'Private diagnostic offline-test-key' } }))]);
          response.statusCode = 400;
          response.headers = { 'content-type': 'application/json' };
        } else {
          const first = requests.length === 1;
          const item = first ? {
            id: 'checkpoint-call', call_id: 'checkpoint-call', type: 'function_call', name: 'exec_command',
            arguments: JSON.stringify({ cmd: boundary === 'background' ? 'sleep 3; pwd' : 'pwd', yield_time_ms: boundary === 'background' ? 1000 : 10000, max_output_tokens: 100 }),
          } : {
            id: 'message-' + requests.length, type: 'message', role: 'assistant', status: 'completed',
            phase: 'final_answer', content: [{ type: 'output_text', annotations: [], text: 'Task completed after the saved checkpoint.' }],
          };
          response = Readable.from(outputFrames(item, 'response-' + requests.length,
            first && ['tokens', 'background'].includes(boundary) ? 110000 : 1000));
          response.statusCode = 200;
          response.headers = { 'content-type': 'text/event-stream' };
        }
        callback(response);
        next();
      } });
      request.setTimeout = () => request;
      return request;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll(); syncBuiltinESMExports();
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      db.close(); rmSync(home, { recursive: true, force: true });
    });
    const providers = createProviders(db, ApiError);
    await providers.handle('POST', '/api/providers', {
      protocol: 'responses', model: 'gpt-5.4', name: 'Offline no-compaction provider',
      apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1',
      contextPolicies: [{ model: 'gpt-5.4', mode: 'rollover', contextWindow: 128000 }],
    });
    const task = { home, cwd: home, provider: providers.current(), readOnly: true, signal: t.signal,
      prompt: 'Check the current directory exactly once, then complete the existing task.',
      onEvent(event) { events.push(event); },
    };
    await runTurn(task);
    if (boundary === 'resumed') {
      const threadId = events.find(event => event.type === 'thread').threadId;
      await runTurn({ ...task, threadId, contextUsage: { used: 110010, limit: 128000 },
        contextCalls: { count: 2 }, prompt: 'Continue the remaining verification without repeating the directory check.' });
    }
    assert.equal(requests.length, ['tokens', 'background'].includes(boundary) ? 2 : 3);
    assert.ok(initialIdentity);
    const threads = events.filter(event => event.type === 'thread').map(event => event.threadId);
    assert.equal(threads.length, boundary === 'resumed' ? 3 : 2,
      'the panel continues the same task using a fresh CLI thread');
    if (boundary === 'resumed') assert.equal(threads[0], threads[1], 'the existing history is loaded before retiring it');
    assert.notEqual(threads[0], threads.at(-1));
    assert.equal(requests[0].identity, threads[0]);
    assert.equal(requests.at(-1).identity, threads.at(-1));
    if (['session', 'context'].includes(boundary)) assert.equal(requests[1].identity, threads[0]);
    assert.ok(requests.every(request => !request.path.endsWith('/compact')), 'no compact endpoint is called');
    assert.equal(events.some(event => event.type === 'compaction' || event.type === 'compacted'), false,
      'the CLI does not compact even when its saved auto-compaction threshold is one token');
    assert.ok(requests.every(request => request.body.tools?.length > 0), 'no native text-only summary request is made');
    const continuation = JSON.stringify(requests.at(-1).body.input);
    assert.ok(continuation.includes('checkpoint-call'), 'the continuation identifies the completed tool receipt');
    assert.ok(continuation.includes('pwd'), 'the continuation preserves the completed command');
    assert.ok(continuation.includes(home), 'the continuation preserves the command result');
    assert.match(continuation, /Check the current directory exactly once/, 'the original task remains available');
    const latest = boundary === 'resumed'
      ? events.find(event => event.type === 'details' && event.details.activity?.some(item => item.kind === 'command' && item.exitCode === 0)).details
      : events.findLast(event => event.type === 'details').details;
    const commands = latest.activity.filter(item => item.kind === 'command');
    assert.equal(commands.length, 1, 'the completed command appears once across both CLI sessions');
    assert.equal(commands[0].exitCode, 0);
    if (boundary === 'background') {
      assert.ok(events.some(event => event.type === 'status' && /等待运行中的工具完成/.test(event.text)));
      assert.match(continuation, /后台命令终态/);
    }
    assert.match(events.filter(event => event.type === 'delta').map(event => event.text).join(''), /Task completed/);
    assert.doesNotMatch(JSON.stringify(events), /Private diagnostic|offline-test-key|checkpoint-call|exec_command/,
      'private checkpoint contents are not exposed in public events');
  });
}
