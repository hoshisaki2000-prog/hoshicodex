import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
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
import { runTextTurn } from '../text-runner.mjs';
import { createProviders } from '../providers.mjs';
import { ApiError } from '../http.mjs';
import { version } from '../updates.mjs';

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-client-identity-'));
  mkdirSync(join(home, '.codex'));
  const saved = Object.fromEntries(['NODE_ENV', 'CODEX_BIN', 'PANEL_MASTER_FILE',
    'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'].map(key => [key, process.env[key]]));
  process.env.NODE_ENV = 'test';
  process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
  process.env.PANEL_MASTER_FILE = join(home, 'master');
  // A parent process cannot override the identity of the panel's actual CLI.
  process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = 'untrusted-parent-originator';
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const db = new DatabaseSync(':memory:');
  const requests = [];
  t.mock.method(https, 'request', (options, callback) => {
    const req = new Writable({ write(bytes, encoding, next) {
      const body = JSON.parse(bytes);
      requests.push({ headers: options.headers, body });
      const item = { id: 'offline-message', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
      const response = { id: 'offline-response', status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } };
      const stream = Readable.from([
        { type: 'response.created', response: { id: response.id, status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ].map(event => 'data: ' + JSON.stringify(event) + '\n\n'));
      stream.statusCode = 200;
      stream.headers = { 'content-type': 'text/event-stream' };
      callback(stream);
      next();
    } });
    req.setTimeout = () => req;
    return req;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const providers = createProviders(db, ApiError);
  await providers.handle('POST', '/api/providers', { name: 'offline', protocol: 'responses',
    model: 'gpt-5.4', baseUrl: 'https://1.1.1.1/v1', apiKey: 'offline-test-key' });
  return { home, provider: providers.current(), requests };
}

for (const legacyBroker of [false, true]) {
test((legacyBroker ? 'a legacy broker without the environment override' : 'the installed official CLI') +
  ' retains its engine identity and HoshiCodex client metadata through the relay',
  { timeout: 30000 }, async t => {
    const f = await fixture(t);
    let legacyStarts = 0;
    if (legacyBroker) {
      const originalSpawn = childProcess.spawn;
      t.mock.method(childProcess, 'spawn', (command, args, options) => {
        const env = { ...options.env };
        delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
        legacyStarts++;
        return originalSpawn(command, args, { ...options, env });
      });
      syncBuiltinESMExports();
    }
    const events = [];
    await runTurn({ home: f.home, cwd: f.home, provider: f.provider, prompt: 'Reply OK.',
      ephemeral: true, readOnly: true, signal: t.signal, onEvent: event => events.push(event) });
    assert.equal(f.requests.length, 1);
    const { headers } = f.requests[0];
    assert.equal(headers.originator, 'codex_cli_rs');
    assert.match(headers['user-agent'], /^codex_cli_rs\/[\d.]+ /);
    assert.ok(headers['user-agent'].endsWith('(hoshicodex; ' + version + ')'));
    assert.ok(headers['session-id']);
    assert.equal(headers['session-id'], headers['thread-id']);
    assert.equal(events.filter(event => event.type === 'delta').map(event => event.text).join(''), 'OK');
    if (legacyBroker) assert.equal(legacyStarts, 1);
  });
}

test('the direct text fallback keeps its own HTTP client identity', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await runTextTurn({ provider: f.provider, prompt: 'Reply OK.', signal: t.signal });
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].headers.originator, undefined);
  assert.doesNotMatch(f.requests[0].headers['user-agent'] || '', /codex_cli_rs|hoshicodex/);
});

test('legacy identity repair is limited to the CLI channel and the exact panel CLI shape', async t => {
  const f = await fixture(t);
  const officialShape = 'hoshicodex/0.180.0 (Linux 6.8.0; x86_64) unknown (hoshicodex; ' + version + ')';
  for (const [textOnly, originator, agent] of [
    [true, 'hoshicodex', officialShape],
    [false, 'other-client', officialShape],
    [false, 'hoshicodex', 'node'],
    [false, 'hoshicodex', officialShape.replace('; ' + version + ')', '; 0.0.0)')],
    [false, 'hoshicodex', officialShape.replace('(Linux 6.8.0; x86_64)', 'invalid-platform')],
  ]) {
    const relay = await (textOnly ? f.provider.openTextRelay : f.provider.openRelay)(t.signal, 'test');
    try {
      const response = await fetch(relay.url + '/responses', { method: 'POST', signal: t.signal,
        headers: { authorization: 'Bearer ' + relay.token, originator, 'user-agent': agent },
        body: JSON.stringify({ input: 'Reply OK.', stream: true }) });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(f.requests.at(-1).headers.originator, originator);
      assert.equal(f.requests.at(-1).headers['user-agent'], agent);
    } finally { relay.close(); }
  }
});
