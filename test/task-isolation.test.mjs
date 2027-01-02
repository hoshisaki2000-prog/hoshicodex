import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { runTurn } from '../codex-bridge.mjs';
import { ApiError } from '../http.mjs';
import { createWorkspace } from '../workspace.mjs';
import { openSse, sendSse, endSse } from '../sse.mjs';

class Response extends EventEmitter {
  packets = [];
  writableEnded = false;
  destroyed = false;
  writableLength = 0;
  writeHead() {}
  write(packet) {
    if (this.broken) throw new Error('test socket write failed');
    this.packets.push(packet);
    return true;
  }
  end(packet) {
    if (this.broken) throw new Error('test socket end failed');
    if (packet) this.packets.push(packet);
    this.writableEnded = true;
    this.emit('close');
  }
  destroy() { this.destroyed = true; this.emit('close'); }
}

async function eventually(check) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('independent task did not reach expected state');
}

function fixture(t, { runTask = runTurn } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshicodex-isolation-'));
  const bin = join(home, 'fake-codex');
  cpSync(new URL('./fixtures/isolation-codex.mjs', import.meta.url), bin);
  chmodSync(bin, 0o700);
  const savedEnv = { NODE_ENV: process.env.NODE_ENV, CODEX_BIN: process.env.CODEX_BIN };
  process.env.NODE_ENV = 'test';
  process.env.CODEX_BIN = bin;
  const relays = [];
  async function openRelay() {
    const relay = { url: 'http://127.0.0.1:1/v1', token: 'offline-token', closed: false,
      close() { relay.closed = true; } };
    relays.push(relay);
    return relay;
  }
  const provider = { id: 'managed', name: 'Managed model', model: 'managed-model',
    isCurrent: () => true, openRelay, openTextRelay: openRelay };
  const options = { home, providers: { configured: () => true, current: () => provider },
    ApiError, authenticated: () => true, updates: { locked: () => false },
    origin: 'https://panel.example', runTask,
    runtime: () => ({ available: true, mode: 'standard' }),
  };
  let space = createWorkspace(options);
  t.after(async () => {
    await space.close();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  async function request(path, body, method = body === undefined ? 'GET' : 'POST', response) {
    const res = response || { writeHead() {}, end(data) { this.data = JSON.parse(data); } };
    await space.handle({ url: '/api/' + path }, res,
      { path: '/api/' + path, method, key: 'test-session', body });
    return res.data;
  }
  return { home, relays, request,
    async restart(afterClose = () => {}) {
      await space.close();
      afterClose();
      space = createWorkspace(options);
    },
    send: prompt => request('send', { requestId: randomUUID(), prompt }),
    dot: prompt => request('dot/send', { requestId: randomUUID(), prompt }),
  };
}

test('Dot stop, model failure and disconnected streams preserve two active Codex processes', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  await f.request('dot/settings', { daily: false, idleMinutes: 0 }, 'PATCH');
  const first = await f.send('keep first task running');
  const second = await f.send('keep second task running');
  await eventually(async () => (await f.request('chats/' + first.id)).chat.canCompact &&
    (await f.request('chats/' + second.id)).chat.canCompact);
  const firstRelay = f.relays[0], secondRelay = f.relays[1];

  const healthy = new Response(), broken = new Response();
  await f.request('chats/' + first.id + '/stream', undefined, 'GET', healthy);
  await f.request('chats/' + first.id + '/stream', undefined, 'GET', broken);
  broken.emit('error', new Error('test browser disconnect'));
  assert.equal(broken.destroyed, true);

  const pending = await f.dot('dot waits for a reply');
  assert.ok(pending.busy);
  await eventually(() => f.relays.length === 3);
  await f.request('dot/stop', { seq: pending.busy });
  await eventually(async () => !(await f.request('dot')).busy);
  assert.equal((await f.request('dot')).messages.at(-1).status, 'stopped');
  assert.equal(f.relays[2].closed, true);

  await f.dot('dot-failure');
  await eventually(async () => !(await f.request('dot')).busy);
  assert.equal((await f.request('dot')).messages.at(-1).status, 'error');
  for (const chat of [first, second]) {
    assert.equal((await f.request('chats/' + chat.id)).messages.at(-1).status, 'running');
  }
  assert.equal(firstRelay.closed, false);
  assert.equal(secondRelay.closed, false);

  writeFileSync(join(f.home, '.codex', 'release'), 'finish');
  await eventually(async () => (await f.request('chats/' + first.id)).messages.at(-1).status === 'done' &&
    (await f.request('chats/' + second.id)).messages.at(-1).status === 'done');
  assert.match(healthy.packets.at(-1), /Independent task completed/);
  assert.equal(healthy.writableEnded, true);
  assert.equal(firstRelay.closed, true);
  assert.equal(secondRelay.closed, true);
});

test('task history distinguishes graceful shutdown and crash recovery from user cancellation', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const stopped = await f.send('manually stop this one');
  await f.request('chats/' + stopped.id + '/stop', {});
  assert.equal((await f.request('chats/' + stopped.id)).messages.at(-1).details.interruption, undefined);
  const interrupted = await f.send('preserve this task during restart');
  await eventually(async () => (await f.request('chats/' + interrupted.id)).chat.canCompact);
  await f.restart();
  let message = (await f.request('chats/' + interrupted.id)).messages.at(-1);
  assert.equal(message.status, 'stopped');
  assert.equal(message.details.interruption, 'restart');
  await f.restart(() => {
    const db = new DatabaseSync(join(f.home, 'state', 'panel.sqlite'));
    db.prepare("UPDATE messages SET status='running', text='saved before crash', details='{}' WHERE id=?").run(message.id);
    db.close();
  });
  message = (await f.request('chats/' + interrupted.id)).messages.at(-1);
  assert.equal(message.status, 'stopped');
  assert.equal(message.text, 'saved before crash');
  assert.equal(message.details.interruption, 'restart');
});

test('premature executor exit keeps safe diagnostics and completed progress after reload and restart', { timeout: 15_000 }, async t => {
  let executions = 0;
  const f = fixture(t, { runTask: async ({ cwd, onEvent }) => {
    executions++;
    writeFileSync(join(cwd, 'completed-before-exit.txt'), 'completed once\n', { flag: 'wx' });
    onEvent({ type: 'delta', text: '已完成文件写入。' });
    throw Object.assign(new Error('Codex 在完成回复前退出。'), { cliExit: {
      category: 'cli_exit', transport: 'admin', phase: 'tool', exitCode: 143, signal: 'SIGTERM',
      stderr: 'private-tool-output', relayToken: 'private-relay-token',
      command: 'private-command', nested: { prompt: 'private-user-prompt' },
    } });
  } });
  const chat = await f.send('preserve completed progress after executor exit');
  const path = 'chats/' + chat.id;
  await eventually(async () => (await f.request(path)).messages.at(-1).status === 'error');
  const expected = { category: 'cli_exit', transport: 'admin', phase: 'tool', exitCode: 143, signal: 'SIGTERM' };
  const first = (await f.request(path)).messages.at(-1);
  assert.deepEqual(first.details.cliExit, expected);
  assert.match(first.text, /已完成文件写入。/);
  assert.match(first.text, /Codex 在完成回复前退出/);
  assert.doesNotMatch(JSON.stringify(first), /private-/);
  assert.deepEqual((await f.request(path + '/progress')).message.details.cliExit, expected);
  await f.restart();
  const restored = (await f.request(path)).messages.at(-1);
  assert.equal(restored.status, 'error');
  assert.equal(restored.text, first.text);
  assert.deepEqual(restored.details.cliExit, expected);
  assert.doesNotMatch(JSON.stringify(restored), /private-/);
  assert.equal(readFileSync(join(f.home, 'workspace/completed-before-exit.txt'), 'utf8'), 'completed once\n');
  assert.equal(executions, 1, 'reading or restoring diagnostics must not replay the failed task');
});

test('executor diagnostics reject unknown categories and unsafe optional values before saving history', { timeout: 15_000 }, async t => {
  const valid = { category: 'cli_exit', transport: 'host', phase: 'reply' };
  const cases = [
    { value: { ...valid, exitCode: 'private-exit-code', signal: 'private-signal', stderr: 'private-stderr' }, expected: valid },
    { value: { ...valid, exitCode: Number.MAX_SAFE_INTEGER + 1, signal: 'SIGTERM\nprivate-token' }, expected: valid },
    { value: { ...valid, category: 'private-category' } },
    { value: { ...valid, transport: 'private-transport' } },
    { value: { ...valid, phase: 'private-phase' } },
  ];
  let next = 0;
  const f = fixture(t, { runTask: async () => {
    throw Object.assign(new Error('Codex 在完成回复前退出。'), { cliExit: cases[next++].value });
  } });
  const chats = [];
  for (const scenario of cases) {
    const chat = await f.send('reject untrusted executor diagnostics');
    chats.push(chat);
    const path = 'chats/' + chat.id;
    await eventually(async () => (await f.request(path)).messages.at(-1).status === 'error');
    const message = (await f.request(path)).messages.at(-1);
    assert.deepEqual(message.details.cliExit, scenario.expected);
    assert.doesNotMatch(JSON.stringify(message), /private-/);
  }
  await f.restart();
  for (const [index, chat] of chats.entries()) {
    const message = (await f.request('chats/' + chat.id)).messages.at(-1);
    assert.deepEqual(message.details.cliExit, cases[index].expected);
    assert.doesNotMatch(JSON.stringify(message), /private-/);
  }
  assert.equal(next, cases.length);
});

test('SSE isolates write, end, header and late errors and bounds slow clients', () => {
  for (const failure of ['write', 'end', 'header', 'buffer', 'closed', 'destroyed']) {
    const res = new Response();
    let closed = 0;
    if (failure === 'header') res.writeHead = () => { throw new Error('header failed'); };
    if (failure === 'closed') res.writableEnded = true;
    if (failure === 'destroyed') res.destroyed = true;
    const opened = openSse(res, () => closed++);
    if (['write', 'end'].includes(failure)) res.broken = true;
    if (failure === 'buffer') res.writableLength = 256 * 1024 + 1;
    if (failure === 'end') endSse(res, 'data: final\n\n');
    else assert.equal(sendSse(res, 'data: snapshot\n\n'), false);
    assert.equal(closed, 1, failure);
    assert.equal(opened, !['header', 'closed', 'destroyed'].includes(failure));
    assert.doesNotThrow(() => res.emit('error', new Error('late socket error')));
    assert.equal(closed, 1);
  }
});

test('SSE delivers a large snapshot to healthy clients that drain before the next update', () => {
  const res = new Response();
  let closed = 0;
  const packet = 'data: ' + '大'.repeat(110_000) + '\n\n';
  res.write = value => {
    res.packets.push(value);
    res.writableLength += Buffer.byteLength(value);
    return false;
  };
  assert.equal(openSse(res,() => closed++),true);
  assert.equal(sendSse(res,packet),true);
  assert.ok(res.writableLength > 256 * 1024);
  assert.equal(res.destroyed,false);
  res.writableLength = 0;
  assert.equal(sendSse(res,'data: next snapshot\n\n'),true);
  assert.equal(res.packets[0],packet);
  endSse(res,'data: final snapshot\n\n');
  assert.equal(res.writableEnded,true);
  assert.equal(closed,1);
});
