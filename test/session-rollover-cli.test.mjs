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

test('the installed CLI continues after a refused summary without repeating its completed tool',
{ timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-session-rollover-cli-'));
  mkdirSync(join(home, '.codex'));
  const original = Object.fromEntries(['NODE_ENV', 'CODEX_BIN', 'PANEL_MASTER_FILE'].map(key => [key, process.env[key]]));
  process.env.NODE_ENV = 'test';
  process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
  process.env.PANEL_MASTER_FILE = join(home, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const db = new DatabaseSync(':memory:');
  const requests = [], events = [];
  let phase = 'initial', initialIdentity;
  t.mock.method(https, 'request', (options, callback) => {
    const request = new Writable({ write(bytes, encoding, next) {
      const body = JSON.parse(bytes);
      const identity = options.headers['session-id'] || options.headers.session_id;
      initialIdentity ||= identity;
      requests.push({ body, identity, phase });
      const denied = requests.length === 2 || (phase === 'compacting' && identity === initialIdentity);
      let upstream;
      if (denied) {
        upstream = Readable.from([Buffer.from(JSON.stringify({ error: { code: 'session_turn_limit_exceeded',
          type: 'invalid_request_error', message: 'Private upstream diagnostic offline-test-key' } }))]);
        upstream.statusCode = 400;
        upstream.headers = { 'content-type': 'application/json' };
      } else {
        const first = requests.length === 1;
        const item = first ? { id: 'checkpoint-call', call_id: 'checkpoint-call', type: 'function_call',
          name: 'exec_command', arguments: JSON.stringify({ cmd: 'pwd', max_output_tokens: 100 }) }
          : { id: 'message-' + requests.length, type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', annotations: [], text: phase === 'compacting'
              ? 'The pwd command finished successfully. Continue the unfinished task; do not run it again.'
              : 'Task continued after the completed checkpoint.' }] };
        const response = { id: 'response-' + requests.length, status: 'completed', output: [item],
          usage: { input_tokens: 1000, output_tokens: 10, total_tokens: 1010,
            input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
        const frames = [
          { type: 'response.created', response: { id: response.id, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0,
            item: { ...item, ...(first ? { arguments: '' } : { status: 'in_progress', content: [] }) } },
          ...(first ? [{ type: 'response.function_call_arguments.delta', item_id: item.id,
            output_index: 0, delta: item.arguments }] : []),
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response },
        ];
        upstream = Readable.from(frames.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'));
        upstream.statusCode = 200;
        upstream.headers = { 'content-type': 'text/event-stream' };
      }
      callback(upstream);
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
  await providers.handle('POST', '/api/providers', { protocol: 'responses', model: 'gpt-5.4',
    name: 'Offline session provider', apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1' });
  await runTurn({ home, cwd: home, provider: providers.current(), readOnly: true, signal: t.signal,
    prompt: 'Check the current directory once and finish the existing task.', onEvent(event) {
      events.push(event);
      if (event.type === 'compaction') phase = 'compacting';
      if (event.type === 'compacted') phase = 'continued';
    } });
  assert.deepEqual(requests.map(request => request.phase), ['initial', 'initial', 'compacting', 'compacting', 'continued']);
  assert.ok(initialIdentity);
  assert.equal(requests[2].identity, initialIdentity);
  assert.notEqual(requests[3].identity, initialIdentity);
  assert.equal(requests[4].identity, requests[3].identity);
  assert.equal(events.filter(event => event.type === 'thread').length, 1, 'the local CLI thread is preserved');
  const summary = requests[3].body;
  assert.ok(summary.input.some(item => item.type === 'function_call_output' && item.call_id === 'checkpoint-call'),
    'the summary retains the completed tool result');
  assert.deepEqual(summary.tools, [], 'the recovery summary cannot execute tools');
  const commands = events.findLast(event => event.type === 'details').details.activity.filter(item => item.kind === 'command');
  assert.equal(commands.length, 1, 'the accepted command runs once');
  assert.equal(commands[0].exitCode, 0);
  assert.match(events.filter(event => event.type === 'delta').map(event => event.text).join(''), /Task continued/);
  assert.doesNotMatch(JSON.stringify(events), /Private upstream|offline-test-key/);
});
