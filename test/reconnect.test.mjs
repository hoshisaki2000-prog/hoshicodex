import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTurn } from '../codex-bridge.mjs';

process.env.NODE_ENV = 'test';
const retry = { method: 'error', params: { willRetry: true, error: { message: 'private-upstream-error' } } };
const complete = { method: 'turn/completed', params: { turn: { id: 'reconnect-turn', status: 'completed',
  items: [{ id: 'final', type: 'agentMessage', text: 'Offline completed reply', phase: 'final_answer' }] } } };

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'codex-reconnect-'));
  const controller = new AbortController();
  const failure = new AbortController();
  const progressEvents = new EventTarget();
  const events = [];
  const checkpoints = new Map();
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
    failureSignal: failure.signal, progressEvents, close() {} };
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
    onEvent(event) {
      events.push(event);
      const used = event.details?.usage?.used;
      if (used) checkpoints.get(used)?.();
    },
  });
  done.then(() => { settled = true; }, () => { settled = true; });
  async function advance(messages) {
    if (!pending) await new Promise(resolve => { pendingWaiter = resolve; });
    const response = pending;
    pending = undefined;
    const arrived = new Promise(resolve => checkpoints.set(++step, resolve));
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(messages));
    if (!messages.some(message => message.method === 'turn/completed')) await arrived;
  }
  const requests = () => readFileSync(join(home, 'rpc.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { done, advance, controller, failure, relay, events, requests, settled: () => settled };
}

test('retry notices and metadata cannot extend a stalled reconnect indefinitely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  const rejected = assert.rejects(f.done, /重新连接 Codex 超时/);
  f.relay.error = new Error('private-stale-error');
  await f.advance([retry]);
  t.mock.timers.tick(60_000);
  await f.advance([retry, { method: 'item/agentMessage/delta', params: { threadId: 'unrelated-child', itemId: 'child', delta: 'child progress' } }]);
  t.mock.timers.tick(59_999);
  await f.advance([]);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(f.events.filter(event => event.text === '正在重新连接 Codex').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 1);
  assert.doesNotMatch(JSON.stringify(f.events), /private-|child progress/);
});

for (const [label, progress] of [
  ['answer', { method: 'item/agentMessage/delta', params: { itemId: 'answer', delta: 'Offline progress' } }],
  ['reasoning', { method: 'item/reasoning/textDelta', params: { itemId: 'reasoning', delta: 'private-reasoning' } }],
  ['tool', { method: 'item/started', params: { item: { id: 'tool', type: 'commandExecution', command: 'sleep 300', status: 'inProgress' } } }],
]) {
  test(label + ' progress clears reconnect state and permits long work', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await fixture(t);
    await f.advance([retry]);
    f.relay.error = new Error('private-stale-error');
    t.mock.timers.tick(119_000);
    await f.advance([progress]);
    assert.equal(f.relay.error, undefined);
    assert.ok(f.events.some(event => event.text === '已重新连接，正在继续处理'));
    t.mock.timers.tick(300_000);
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
  t.mock.timers.tick(119_000);
  await f.advance([{ method: 'item/agentMessage/delta', params: { itemId: 'answer', delta: 'First progress' } }]);
  t.mock.timers.tick(5000);
  await f.advance([retry]);
  t.mock.timers.tick(119_999);
  await f.advance([]);
  assert.equal(f.settled(), false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(f.events.filter(event => event.text === '正在重新连接 Codex').length, 2);
});

test('private upstream reasoning clears reconnect without requiring a public CLI delta', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  await f.advance([retry]);
  t.mock.timers.tick(119_000);
  f.relay.progressEvents.dispatchEvent(new Event('progress'));
  t.mock.timers.tick(300_000);
  await f.advance([]);
  assert.equal(f.settled(), false);
  assert.ok(f.events.some(event => event.text === '已重新连接，正在继续处理'));
  await f.advance([complete]);
  await f.done;
});

test('stopping during reconnect interrupts once and does not restart the task', async t => {
  const f = await fixture(t);
  const rejected = assert.rejects(f.done, error => error.name === 'AbortError');
  await f.advance([retry]);
  f.controller.abort();
  await rejected;
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 1);
});

test('a terminal relay failure stops reconnecting immediately', async t => {
  const f = await fixture(t);
  const rejected = assert.rejects(f.done, /模型流超时/);
  await f.advance([retry]);
  f.relay.error = new Error('模型流超时');
  f.failure.abort();
  await rejected;
  assert.equal(f.requests().filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(request => request.method === 'turn/interrupt').length, 1);
});
