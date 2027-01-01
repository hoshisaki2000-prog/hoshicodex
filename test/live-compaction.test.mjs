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

for (const boundary of ['tokens','requests']) {
  test('the installed CLI compacts within the first long task without repeating tools at the limit for ' + boundary,
  { timeout: 60000 }, async t => {
    const toolCount = boundary === 'requests' ? 75 : 1;
    const home = mkdtempSync(join(tmpdir(), 'hoshi-live-compact-'));
    mkdirSync(join(home, '.codex'));
    // Deliberately leave the CLI's own threshold above the panel's 85% threshold
    // so this exercises the live request boundary rather than native compaction.
    writeFileSync(join(home, '.codex/config.toml'), 'model_context_window=500000\nmodel_auto_compact_token_limit=450000\n');
    const original = Object.fromEntries(['NODE_ENV', 'CODEX_BIN', 'PANEL_MASTER_FILE'].map(key => [key, process.env[key]]));
    process.env.NODE_ENV = 'test';
    process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
    process.env.PANEL_MASTER_FILE = join(home, 'master');
    writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
    const db = new DatabaseSync(':memory:');
    const requests = [], events = [];
    let phase = 'initial', primaryThread;
    t.mock.method(https, 'request', (options, callback) => {
      const req = new Writable({ write(bytes, encoding, next) {
        const body = JSON.parse(bytes);
        const identities = Object.fromEntries(Object.entries(options.headers).filter(([key]) =>
          ['session_id', 'session-id', 'thread-id', 'conversation-id', 'conversation_id', 'thread_id'].includes(key)));
        requests.push({ phase, body, primaryHeader: Object.values(identities).includes(primaryThread), identities });
        const first = requests.length <= toolCount;
        const highUsage = first && boundary === 'tokens';
        const item = first
          ? { id: 'offline-call-'+requests.length, type: 'function_call', call_id: 'offline-call-'+requests.length, name: 'exec_command',
              arguments: JSON.stringify({ cmd: 'pwd', max_output_tokens: 100 }) }
          : { id: 'result-' + requests.length, type: 'message', role: 'assistant', status: 'completed',
              content: [{ type: 'output_text', text: phase === 'compacting' ? 'The offline step is already complete.' : 'Offline task complete.', annotations: [] }] };
        const response = { id: 'response-' + requests.length, status: 'completed', output: [item],
          usage: { input_tokens: highUsage ? 230000 : 1000, output_tokens: 10, total_tokens: highUsage ? 230010 : 1010,
            input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
        const chunks = [
          { type: 'response.created', response: { id: response.id, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: { ...item,
            ...(first ? { arguments: '' } : { status: 'in_progress', content: [] }) } },
          ...(first ? [{ type: 'response.function_call_arguments.delta', item_id: item.id,
            output_index: 0, delta: item.arguments }] : []),
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response },
        ].map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
        const stream = Readable.from(chunks);
        stream.statusCode = 200;
        stream.headers = { 'content-type': 'text/event-stream' };
        callback(stream); next();
      } });
      req.setTimeout = () => req;
      return req;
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
      name: 'offline provider', apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1' });
    await runTurn({ home, cwd: home, provider: providers.current(), prompt: 'Finish the existing offline task once.',
      readOnly: true, signal: t.signal, onEvent(event) {
        events.push(event);
        if (event.type === 'thread') primaryThread = event.threadId;
        if (event.type === 'compaction') phase = 'compacting';
        if (event.type === 'compacted') phase = 'continued';
      } });
    assert.deepEqual(requests.map(request => request.phase), [...Array(toolCount).fill('initial'), 'compacting', 'continued']);
    assert.deepEqual(events.filter(event => event.type === 'calls').slice(-3).map(event => event.calls.count), [toolCount,0,1]);
    assert.ok(requests.every(request => request.primaryHeader), 'the CLI identifies its primary thread in request headers');
    assert.equal(events.some(event => event.details?.usage?.used === 230010), boundary === 'tokens');
    assert.match(events.find(event => event.type === 'compaction').reason, boundary === 'tokens' ? /用满/ : /调用上限/);
    const latest = events.findLast(event => event.type === 'details').details;
    const commands = latest.activity.filter(event => event.kind === 'command');
    assert.equal(commands.length, toolCount, 'the accepted tool is not repeated');
    assert.ok(commands.every(event => event.exitCode === 0));
    assert.match(events.filter(event => event.type === 'delta').map(event => event.text).join(''), /Offline task complete/);
  });
}
