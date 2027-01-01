import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { adminExecution, adminRuntime, runAdminTurn } from '../admin-runner.mjs';
import { runTurn } from '../codex-bridge.mjs';

async function fixture(t, { reject = false, hang = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshicodex-admin-client-'));
  const socketPath = join(home, 'admin.sock');
  const saved = Object.fromEntries(['PANEL_ADMIN_SOCKET','NODE_ENV','CODEX_BIN'].map(key => [key, process.env[key]]));
  process.env.PANEL_ADMIN_SOCKET = socketPath;
  process.env.NODE_ENV = 'test';
  process.env.CODEX_BIN = join(home, 'fake-codex');
  cpSync(join(import.meta.dirname, 'fixtures/codex.mjs'), process.env.CODEX_BIN);
  chmodSync(process.env.CODEX_BIN, 0o700);
  mkdirSync(join(home, '.codex'));
  const sessions = [];
  const requests = [];
  const sockets = new Set();
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = createServer(socket => {
    sockets.add(socket);
    let metadata;
    let pending = '';
    const send = value => socket.write(JSON.stringify(value) + '\n');
    socket.on('data', bytes => {
      pending += bytes;
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        const value = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (!metadata) {
          metadata = value;
          sessions.push(value);
          if (reject) { socket.end('{"ok":false}\n'); continue; }
          // Exercise a fragmented handshake and a queued initialize request.
          socket.write('{"ok":');
          socket.write('true}\n');
          continue;
        }
        requests.push(value);
        if (value.method === 'initialize') send({ id: value.id, result: {} });
        if (['thread/start','thread/resume'].includes(value.method)) {
          send({ id: value.id, result: { thread: { id: value.params.threadId || 'root-thread' },
            approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } } });
        }
        if (value.method === 'turn/start') {
          send({ id: value.id, result: { turn: { id: 'root-turn' } } });
          started.resolve();
          if (hang) send({ method: 'item/started', params: { threadId: 'root-thread', turnId: 'root-turn',
            item: { id: 'tool-1', type: 'commandExecution', command: 'offline waiting tool', status: 'inProgress' } } });
          if (!hang) send({ method: 'turn/completed', params: { threadId: 'root-thread', turn: {
            id: 'root-turn', status: 'completed', items: [{ id: randomUUID(), type: 'agentMessage', phase: 'final_answer', text: 'root broker reply' }],
          } } });
        }
        if (value.method === 'turn/interrupt') send({ method: 'turn/completed', params: { threadId: 'root-thread',
          turn: { id: 'root-turn', status: 'interrupted', items: [] } } });
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => { sockets.delete(socket); closed.resolve(); });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  let relayClosed = 0;
  const relay = { url: 'http://127.0.0.1:12345/v1', token: 'b'.repeat(64), close() { relayClosed++; } };
  const turn = { home, cwd: home, provider: { model: 'admin-selected-model', openRelay: async () => relay },
    prompt: 'offline root task', sessionKey: 'a'.repeat(64), effort: 'ultra', fastMode: true,
    onEvent() {}, signal: t.signal };
  return { home, socketPath, sessions, requests, started: started.promise, closed: closed.promise, turn,
    get relayClosed() { return relayClosed; } };
}

test('administrator uses authenticated socket and full host execution policy', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  assert.equal(adminRuntime().mode, 'admin-root');
  assert.equal(adminExecution().label, '服务器 Root');
  const events = [];
  await runAdminTurn({ ...f.turn, maxThreads: 20, onEvent: event => events.push(event) });
  assert.equal(f.sessions.length, 1);
  assert.deepEqual(f.sessions[0], { v: 1, session: 'a'.repeat(64), relayUrl: 'http://127.0.0.1:12345/v1', relayToken: 'b'.repeat(64) });
  const thread = f.requests.find(value => value.method === 'thread/start');
  const turn = f.requests.find(value => value.method === 'turn/start');
  assert.equal(thread.params.sandbox, 'danger-full-access');
  assert.equal(thread.params.config['agents.max_threads'], 20);
  assert.equal(thread.params.config['agents.max_depth'], 1);
  assert.deepEqual(turn.params.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal(turn.params.model, 'admin-selected-model');
  assert.equal(turn.params.effort, 'ultra');
  assert.equal(turn.params.serviceTier, 'priority');
  assert.doesNotMatch(JSON.stringify(f.requests), new RegExp('a'.repeat(64)));
  assert.doesNotMatch(JSON.stringify(events), new RegExp('a'.repeat(64)));
  assert.equal(events.filter(event => event.type === 'delta').map(event => event.text).join(''), 'root broker reply');
  assert.equal(f.relayClosed, 1);
});

test('a denied root handshake cannot start an app-server turn', { timeout: 6000 }, async t => {
  const f = await fixture(t, { reject: true });
  await assert.rejects(runAdminTurn(f.turn), /管理员执行服务/);
  assert.equal(f.requests.length, 0);
  assert.equal(f.relayClosed, 1);
});

test('read-only and plan tasks never contact the root socket', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  for (const extra of [{ readOnly: true }, { mode: 'plan' }]) {
    await runAdminTurn({ ...f.turn, ...extra });
    const saved = JSON.parse(readFileSync(join(f.home, '.codex', 'last-turn.json')));
    assert.deepEqual(saved.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  }
  assert.equal(f.sessions.length, 0);
});

test('ordinary turns ignore injected root options and retain the bundled sandbox policy', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  await runTurn({ ...f.turn, rootAccess: { socketPath: f.socketPath, sessionKey: f.turn.sessionKey } });
  assert.equal(f.sessions.length, 0);
  const saved = JSON.parse(readFileSync(join(f.home, '.codex', 'last-turn.json')));
  assert.equal(saved.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(saved.sandboxPolicy.networkAccess, false);
});

test('stopping an administrator turn closes the privileged channel', { timeout: 6000 }, async t => {
  const f = await fixture(t, { hang: true });
  const controller = new AbortController();
  const active = Promise.withResolvers();
  const done = assert.rejects(runAdminTurn({ ...f.turn, signal: controller.signal,
    onEvent(event) { if (event.type === 'details') active.resolve(); } }), { name: 'AbortError' });
  await active.promise;
  controller.abort();
  await done;
  await f.closed;
  assert.equal(f.requests.some(value => value.method === 'turn/interrupt'), true);
});
