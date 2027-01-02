import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { runTurn } from '../codex-bridge.mjs';
import { createProviders } from '../providers.mjs';
import { ApiError } from '../http.mjs';
import { upstreamReply } from '../upstream-errors.mjs';

const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';

for (const failure of ['disconnect', 'upstream_error']) {
test('the installed CLI preserves exposed text and never replays an earlier tool after ' + failure,
  { timeout: 30000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'hoshi-live-stream-'));
    mkdirSync(join(home, '.codex'));
    const original = Object.fromEntries(['NODE_ENV', 'CODEX_BIN', 'PANEL_MASTER_FILE'].map(name => [name, process.env[name]]));
    process.env.NODE_ENV = 'test';
    process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
    process.env.PANEL_MASTER_FILE = join(home, 'master');
    writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
    const db = new DatabaseSync(':memory:');
    const requests = [], events = [];
    const checkpoint = join(home, 'completed-tool.txt');
    t.mock.method(https, 'request', (options, callback) => {
      const request = new Writable({ write(bytes, encoding, next) {
        const body = JSON.parse(bytes);
        requests.push({ body, headers: options.headers });
        const attempt = requests.length;
        const responseId = 'offline-response-' + attempt;
        const tool = attempt === 1;
        const item = tool
          ? { id: 'offline-call', type: 'function_call', call_id: 'offline-call', name: 'exec_command',
            arguments: JSON.stringify({ cmd: "printf 'executed\\n' >> completed-tool.txt", max_output_tokens: 100 }) }
          : { id: 'offline-message-' + attempt, type: 'message', role: 'assistant',
            status: 'completed', phase: 'final_answer',
            content: [{ type: 'output_text', text: attempt === 2 ? 'Partial offline reply.' : 'Recovered offline task complete.', annotations: [] }] };
        const chunks = [
          frame({ type: 'response.created', response: { id: responseId, status: 'in_progress', output: [] } }),
          frame({ type: 'response.output_item.added', output_index: 0,
            item: tool ? { ...item, arguments: '' } : { ...item, status: 'in_progress', content: [] } }),
          frame(tool
            ? { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: item.arguments }
            : { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text }),
        ];
        if (attempt !== 2) chunks.push(
          frame({ type: 'response.output_item.done', output_index: 0, item }),
          frame({ type: 'response.completed', response: { id: responseId, status: 'completed', output: [item],
            usage: { input_tokens: 1000, output_tokens: 10, total_tokens: 1010 } } }),
        );
        if (attempt === 2 && failure === 'upstream_error') chunks.push(frame({
          type: 'response.failed', response: { status: 'failed',
            error: { code: 'upstream_error', message: 'Upstream provider returned 502.\nTrace: offline-42.' } },
        }));
        const source = Readable.from((async function* () {
          // A gateway can deliver text and failure in the same socket read.
          if (attempt === 2 && failure === 'upstream_error') { yield chunks.join(''); return; }
          yield* chunks;
          // Let the CLI receive the partial text before the gateway drops EOF.
          if (attempt === 2) await delay(25);
        })());
        source.statusCode = 200;
        source.headers = { 'content-type': 'text/event-stream' };
        callback(source);
        next();
      } });
      request.setTimeout = () => request;
      return request;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll(); syncBuiltinESMExports();
      for (const [name, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      db.close(); rmSync(home, { recursive: true, force: true });
    });
    const providers = createProviders(db, ApiError);
    await providers.handle('POST', '/api/providers', { protocol: 'responses', model: 'gpt-5.4',
      name: 'offline recovery provider', apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1' });
    await assert.rejects(runTurn({ home, cwd: home, provider: providers.current(),
      prompt: 'Finish the existing offline task once.', signal: t.signal, onEvent(event) { events.push(event); },
    }), error => {
      assert.equal(error.upstreamOutputStarted, true);
      if (failure === 'upstream_error') {
        assert.equal(upstreamReply(error).code, failure);
        assert.equal(upstreamReply(error).message, 'Upstream provider returned 502.\nTrace: offline-42.');
      } else assert.equal(error.streamInterrupted, true);
      return true;
    });
    assert.equal(requests.length, 2);
    assert.equal(readFileSync(checkpoint, 'utf8'), 'executed\n');
    for (const request of requests.slice(1)) {
      assert.equal(request.body.input.filter(item => item.type === 'function_call_output' && item.call_id === 'offline-call').length, 1);
    }
    const commands = events.findLast(event => event.type === 'details').details.activity.filter(item => item.kind === 'command');
    assert.equal(commands.length, 1);
    assert.equal(commands[0].exitCode, 0);
    assert.match(events.filter(event => event.type === 'delta').map(event => event.text).join(''), /Partial offline reply/);
    assert.doesNotMatch(JSON.stringify(events), /offline-test-key/);
  });
}
