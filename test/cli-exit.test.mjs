import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runTurn } from '../codex-bridge.mjs';
import { upstreamError } from '../upstream-errors.mjs';

process.env.NODE_ENV = 'test';

async function fixture(t, scenario, { rejectUpstream = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshicodex-exit-'));
  const previousBin = process.env.CODEX_BIN;
  const events = [], logs = [];
  process.env.CODEX_BIN = join(home, 'offline-codex');
  cpSync(join(import.meta.dirname, 'fixtures/exit-codex.mjs'), process.env.CODEX_BIN);
  chmodSync(process.env.CODEX_BIN, 0o700);
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const relay = { token: 'private-relay-token', url: 'http://127.0.0.1:1/v1', close() {} };
  t.after(() => {
    if (previousBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousBin;
    rmSync(home, { recursive: true, force: true });
  });
  const done = runTurn({ provider: { model: 'offline-model', openRelay: async () => relay },
    home, cwd: home, prompt: scenario, readOnly: true,
    onEvent(event) {
      events.push(event);
      if (rejectUpstream && event.type === 'delta') relay.error = upstreamError(429,
        { error: { code: 'rate_limit_exceeded', message: 'private-upstream-error' } });
    } });
  return { done, events, logs, relay, requests: () => readFileSync(join(home, 'rpc.jsonl'), 'utf8')
    .trim().split('\n').map(JSON.parse) };
}

for (const scenario of ['final', 'tool-completed']) {
  test('a clean exit after the current completed final finishes without replay: ' + scenario, async t => {
    const f = await fixture(t, scenario);
    await f.done;
    assert.ok(f.events.some(event => event.type === 'delta' && event.text === 'Offline completed answer'));
    assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
    assert.deepEqual(f.logs, []);
  });
}

for (const scenario of ['commentary', 'unphased', 'incomplete', 'empty', 'tool-pending',
  'final-then-tool', 'question-pending', 'question-resolved', 'automatic-compaction']) {
  test('a clean transport exit does not hide unfinished work: ' + scenario, async t => {
    const f = await fixture(t, scenario);
    await assert.rejects(f.done, error => {
      assert.match(error.message, /Codex 在完成/);
      assert.equal(error.cliExit.exitCode, 0);
      assert.equal(error.cliExit.category, 'cli_exit');
      assert.equal(error.cliExit.transport, 'sandbox');
      const phase = scenario === 'automatic-compaction' ? 'compaction'
        : scenario === 'question-pending' ? 'user_input' : scenario.includes('tool') ? 'tool' : 'reply';
      assert.equal(error.cliExit.phase, phase);
      return true;
    });
    assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
    assert.equal(f.logs.length, 1);
    const logged = JSON.stringify(f.logs);
    assert.doesNotMatch(logged, /private-|Offline completed answer|Choose the next direction|offline-model|exit-thread|exit-turn/);
  });
}

for (const [scenario, expected] of [['exit-17', { exitCode: 17 }], ['signal-term', { signal: 'SIGTERM' }]]) {
  test('unexpected process termination records safe exit diagnostics: ' + scenario, async t => {
    const f = await fixture(t, scenario);
    await assert.rejects(f.done, error => {
      assert.match(error.message, /已完成的操作会保留/);
      assert.deepEqual(error.cliExit, { category: 'cli_exit', transport: 'sandbox', phase: 'reply', ...expected });
      assert.deepEqual(JSON.parse(f.logs[0][1]), error.cliExit);
      return true;
    });
    assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  });
}

test('a typed native failure wins over a completed final and keeps exit diagnostics', async t => {
  const f = await fixture(t, 'failed');
  await assert.rejects(f.done, error => {
    assert.match(error.message, /提供商拒绝了认证/);
    assert.equal(error.cliExit.exitCode, 0);
    assert.doesNotMatch(JSON.stringify(error), /private-native-error/);
    return true;
  });
});

test('a real upstream error prevents clean-exit success without replaying the turn', async t => {
  const f = await fixture(t, 'final', { rejectUpstream: true });
  await assert.rejects(f.done, error => error === f.relay.error && error.rateLimited === true && error.cliExit.exitCode === 0);
  assert.equal(f.logs.length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
});

test('a final from before compaction cannot complete a later interrupted turn', async t => {
  const f = await fixture(t, 'old-final-after-compaction');
  await assert.rejects(f.done, /Codex 在完成回复前退出/);
  assert.equal(f.requests().filter(request => request.method === 'thread/compact/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 2);
  assert.equal(f.logs.length, 1);
});
