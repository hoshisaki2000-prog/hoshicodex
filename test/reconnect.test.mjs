import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTurn } from '../codex-bridge.mjs';
import { retryPolicy } from '../upstream-retry.mjs';

process.env.NODE_ENV = 'test';
const retry = { method: 'error', params: { willRetry: true, error: { message: 'private-upstream-error' } } };
const complete = { method: 'turn/completed', params: { turn: { id: 'reconnect-turn', status: 'completed',
  items: [{ id: 'final', type: 'agentMessage', text: 'Offline completed reply', phase: 'final_answer' }] } } };

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'codex-reconnect-'));
  const controller = new AbortController();
  const failure = new AbortController();
  const progressEvents = new EventTarget();
  const retryEvents = new EventTarget();
  const events = [];
  const checkpoints = new Map();
  let ask;
  let pending;
  let pendingWaiter;
  let settled = false;
  let step = 0;
  const server = createServer((req, res) => {
    pending = res;
    pendingWaiter?.();
    pendingWaiter = undefined;
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const relay = { url: 'http://127.0.0.1:' + server.address().port + '/v1', token: 'offline-token',
    failureSignal: failure.signal, progressEvents, retryEvents, close() {} };
  const previousBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = join(home, 'offline-codex');
  cpSync(join(import.meta.dirname, 'fixtures/reconnect-codex.mjs'), process.env.CODEX_BIN);
  chmodSync(process.env.CODEX_BIN, 0o700);
  t.after(async () => {
    controller.abort();
    await done.catch(() => {});
    if (previousBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousBin;
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  const done = runTurn({ provider: { model: 'managed-model', openRelay: async () => relay },
    home, cwd: home, prompt: 'offline reconnect fixture', readOnly: true, signal: controller.signal,
    setProgressRequest(request) { ask = request; },
    onEvent(event) {
      events.push(event);
      const used = event.details?.usage?.used;
      if (used) checkpoints.get(used)?.();
      if (event.type === 'status') checkpoints.get(event.text)?.();
    },
  });
  done.then(() => { settled = true; }, () => { settled = true; });
  async function advance(messages, status) {
    if (!pending) await new Promise(resolve => { pendingWaiter = resolve; });
    const response = pending;
    pending = undefined;
    const checkpoint = ++step;
    const arrived = new Promise(resolve => checkpoints.set(status || checkpoint, resolve));
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(messages));
    if (!messages.some(message => message.method === 'turn/completed')) await arrived;
  }
  const requests = () => readFileSync(join(home, 'rpc.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { done, advance, controller, failure, relay, events, requests, settled: () => settled, get ask() { return ask; } };
}

test('asking for progress steers only the active turn and never starts another one', async t => {
  const f = await fixture(t);
  await f.advance([]);
  const ask = f.ask;
  assert.equal(await ask(), true);
  const request = f.requests().find(value => value.method === 'turn/steer');
  assert.equal(request.params.expectedTurnId, 'reconnect-turn');
  assert.equal(request.params.threadId, 'reconnect-thread');
  assert.match(request.params.input[0].text, /汇报/);
  await f.advance([complete]);
  await f.done;
  assert.equal(await ask(), false);
  assert.equal(f.ask, null);
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
});

for (const final of [true,false]) {
  test('idle without a terminal notification only recovers a completed final answer: ' + final, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await fixture(t);
    const done = final ? f.done : assert.rejects(f.done, /会话已空闲/);
    const item = { ...complete.params.turn.items[0], phase: final ? 'final_answer' : 'commentary' };
    await f.advance([{ method: 'thread/status/changed', params: { status: { type: 'idle' } } },
      { method: 'item/completed', params: { item } }]);
    t.mock.timers.tick(4999);
    assert.equal(f.settled(), false);
    t.mock.timers.tick(1);
    await done;
  });
}

test('retry notices and metadata preserve the full upstream budget without extending reconnect indefinitely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  const rejected = assert.rejects(f.done, /重新连接 Codex 超时/);
  f.relay.error = new Error('private-stale-error');
  await f.advance([retry]);
  t.mock.timers.tick(60_000);
  await f.advance([retry, { method: 'item/agentMessage/delta', params: { threadId: 'unrelated-child', itemId: 'child', delta: 'child progress' } }]);
  f.relay.retryEvents.dispatchEvent(new CustomEvent('retry', { detail: { attempt: 6, maxAttempts: 15, delayMs: 10_000 } }));
  t.mock.timers.tick(59_999);
  await f.advance([]);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(1);
  await f.advance([]);
  assert.equal(f.settled(), false);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 0);
  t.mock.timers.tick(retryPolicy.budgetMs - 120_000);
  await f.advance([retry]);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(14_999);
  await f.advance([]);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(f.events.filter(event => event.text === '正在重新连接 Codex').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 1);
  assert.doesNotMatch(JSON.stringify(f.events), /private-|child progress/);
});

test('relay retries cancel an earlier idle fallback and ignore later idle snapshots without CLI retry notices', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  const rejected = assert.rejects(f.done, /重新连接 Codex 超时/);
  const idle = { method: 'thread/status/changed', params: { status: { type: 'idle' } } };
  await f.advance([idle]);
  t.mock.timers.tick(4000);
  f.relay.retryEvents.dispatchEvent(new CustomEvent('retry', { detail: { attempt: 2, maxAttempts: 15 } }));
  t.mock.timers.tick(5000);
  await f.advance([idle]);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(retryPolicy.budgetMs - 5000);
  await f.advance([idle]);
  assert.equal(f.settled(), false);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 0);
  t.mock.timers.tick(14_999);
  await f.advance([]);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(f.events.filter(event => event.text === '正在重新连接 Codex').length, 0);
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 1);
});

test('relay recovery restores the idle fallback for a completed final answer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  await f.advance([]);
  f.relay.retryEvents.dispatchEvent(new CustomEvent('retry', { detail: { attempt: 2, maxAttempts: 15 } }));
  t.mock.timers.tick(retryPolicy.budgetMs - 1);
  f.relay.progressEvents.dispatchEvent(new Event('progress'));
  await f.advance([{ method: 'thread/status/changed', params: { status: { type: 'idle' } } },
    { method: 'item/completed', params: { item: complete.params.turn.items[0] } }]);
  t.mock.timers.tick(4999);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(1);
  await f.done;
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 0);
});

for (const [label, progress] of [
  ['answer', { method: 'item/agentMessage/delta', params: { itemId: 'answer', delta: 'Offline progress' } }],
  ['reasoning', { method: 'item/reasoning/textDelta', params: { itemId: 'reasoning', delta: 'private-reasoning' } }],
  ['tool', { method: 'item/started', params: { item: { id: 'tool', type: 'commandExecution', command: 'sleep 2700', status: 'inProgress' } } }],
]) {
  test(label + ' progress clears reconnect state and permits work past thirty minutes', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await fixture(t);
    await f.advance([retry]);
    f.relay.error = new Error('private-stale-error');
    t.mock.timers.tick(retryPolicy.budgetMs - 1000);
    await f.advance([progress]);
    assert.equal(f.relay.error, undefined);
    assert.ok(f.events.some(event => event.text === '已重新连接，正在继续处理'));
    t.mock.timers.tick(45 * 60_000);
    await f.advance([]);
    assert.equal(f.settled(), false);
    await f.advance([complete]);
    await f.done;
    assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
    assert.doesNotMatch(JSON.stringify(f.events), /private-reasoning|private-stale-error/);
  });
}

test('a new disconnect after real recovery gets its own bounded wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  const rejected = assert.rejects(f.done, /重新连接 Codex 超时/);
  await f.advance([retry]);
  t.mock.timers.tick(retryPolicy.budgetMs - 1000);
  await f.advance([{ method: 'item/agentMessage/delta', params: { itemId: 'answer', delta: 'First progress' } }]);
  t.mock.timers.tick(5000);
  await f.advance([retry]);
  t.mock.timers.tick(retryPolicy.budgetMs + 14_999);
  await f.advance([]);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(f.events.filter(event => event.text === '正在重新连接 Codex').length, 2);
});

test('private upstream reasoning clears reconnect and keeps long work running without a public CLI delta', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  await f.advance([retry]);
  t.mock.timers.tick(retryPolicy.budgetMs - 1000);
  f.relay.progressEvents.dispatchEvent(new Event('progress'));
  t.mock.timers.tick(45 * 60_000);
  f.relay.progressEvents.dispatchEvent(new Event('progress'));
  await f.advance([]);
  assert.equal(f.settled(), false);
  assert.ok(f.events.some(event => event.text === '已重新连接，正在继续处理'));
  await f.advance([complete]);
  await f.done;
});

test('private semantic progress reports ongoing generation after twenty seconds without public progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await fixture(t);
  await f.advance([]);
  const statuses = () => f.events.filter(event => event.text === '模型持续生成中');
  const progress = () => f.relay.progressEvents.dispatchEvent(new Event('progress'));
  t.mock.timers.tick(19_999);
  progress();
  assert.equal(statuses().length, 0);
  t.mock.timers.tick(1);
  progress();
  assert.equal(statuses().length, 1);
  await f.advance([{ method: 'item/reasoning/textDelta', params: { itemId: 'private', delta: 'private-reasoning' } }]);
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 10; i++) progress();
  assert.equal(statuses().length, 1);
  assert.equal(f.settled(), false);
  assert.doesNotMatch(JSON.stringify(f.events), /private-reasoning/);
  await f.advance([complete]);
  await f.done;
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 0);
});

for (const [label, progress] of [
  ['answer', { method: 'item/agentMessage/delta', params: { itemId: 'answer', delta: 'Public progress' } }],
  ['tool', { method: 'item/started', params: { item: { id: 'tool', type: 'commandExecution', command: 'sleep 300', status: 'inProgress' } } }],
  ['tool output', { method: 'item/commandExecution/outputDelta', params: { itemId: 'tool', delta: 'private-tool-output' } }],
]) {
  test(label + ' progress restarts the wait before reporting private generation', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = await fixture(t);
    await f.advance([]);
    const report = () => f.relay.progressEvents.dispatchEvent(new Event('progress'));
    const statuses = () => f.events.filter(event => event.text === '模型持续生成中');
    t.mock.timers.tick(20_000);
    report();
    assert.equal(statuses().length, 1);
    await f.advance([progress]);
    t.mock.timers.tick(19_999);
    report();
    assert.equal(statuses().length, 1);
    t.mock.timers.tick(1);
    report();
    assert.equal(statuses().length, 2);
    assert.doesNotMatch(JSON.stringify(f.events), /private-tool-output/);
    await f.advance([complete]);
    await f.done;
  });
}

test('metadata and elapsed time do not claim ongoing generation without semantic progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await fixture(t);
  await f.advance([]);
  t.mock.timers.tick(60_000);
  await f.advance([]);
  assert.ok(!f.events.some(event => event.text === '模型持续生成中'));
  await f.advance([complete]);
  await f.done;
});

test('private semantic progress preserves the active context compaction status and deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await fixture(t);
  const rejected = assert.rejects(f.done, /上下文压缩超时/);
  await f.advance([{ method: 'item/started', params: { item: { id: 'compact', type: 'contextCompaction' } } }], '正在压缩上下文');
  t.mock.timers.tick(60_000);
  f.relay.progressEvents.dispatchEvent(new Event('progress'));
  assert.ok(!f.events.some(event => event.text === '模型持续生成中'));
  assert.equal(f.events.findLast(event => event.type === 'status').text, '正在压缩上下文');
  t.mock.timers.tick(60_000);
  await rejected;
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 1);
});

for (const retrySource of ['CLI', 'relay']) {
  test('stopping a long task during ' + retrySource + ' reconnect interrupts once and does not restart it', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = await fixture(t);
    await f.advance([]);
    t.mock.timers.tick(45 * 60_000);
    assert.equal(f.settled(), false);
    const rejected = assert.rejects(f.done, error => error.name === 'AbortError');
    await f.advance(retrySource === 'CLI' ? [retry] : []);
    if (retrySource === 'relay') {
      f.relay.retryEvents.dispatchEvent(new CustomEvent('retry', { detail: { attempt: 2, maxAttempts: 15 } }));
    }
    f.controller.abort();
    await rejected;
    assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
    assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 1);
  });
}

test('a terminal relay failure still stops a long task immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await fixture(t);
  await f.advance([]);
  t.mock.timers.tick(45 * 60_000);
  assert.equal(f.settled(), false);
  const rejected = assert.rejects(f.done, /模型流超时/);
  await f.advance([retry]);
  f.relay.error = new Error('模型流超时');
  f.failure.abort();
  await rejected;
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 1);
});
