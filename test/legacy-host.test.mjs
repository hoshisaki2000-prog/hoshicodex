import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { runLegacyHostTurn, runTurn } from '../codex-bridge.mjs';

// Exercise the real Unix-socket and launch-header protocol without a privileged
// service or a socat installation. Only the spawned byte transport is replaced.
async function fixture(t, scenario = 'complete') {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-legacy-host-'));
  const socketPath = join(home, 'host.sock');
  const requests = [], launches = [], transports = [], events = [], contexts = [];
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const spawn = childProcess.spawn;
  const previousEnv = { NODE_ENV: process.env.NODE_ENV, CODEX_BIN: process.env.CODEX_BIN };
  process.env.NODE_ENV = 'test';
  process.env.CODEX_BIN = 'offline-standard-codex';
  let count = 0;
  let activeTurn;
  let socket;
  let done;
  const relay = { url: 'http://127.0.0.1:1/v1', token: 'a'.repeat(64), progressEvents: new EventTarget(),
    close() {}, setContextState(state) { contexts.push(state); } };
  const server = createServer(client => {
    socket = client;
    const send = value => client.write(JSON.stringify(value) + '\n');
    createInterface({ input: client }).on('line', line => {
      const request = JSON.parse(line);
      if (Array.isArray(request)) { launches.push(request); return; }
      requests.push(request);
      if (request.method === 'initialize') send({ id: request.id, result: {} });
      if (['thread/start', 'thread/resume'].includes(request.method)) send({ id: request.id,
        result: { thread: { id: request.params.threadId || 'legacy-thread' }, approvalPolicy: 'never',
          sandbox: { type: request.params.sandbox === 'danger-full-access' ? 'dangerFullAccess'
            : request.params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false } } });
      if (request.method === 'thread/compact/start') {
        activeTurn = 'compact-' + (++count);
        send({ id: request.id, result: {} });
        send({ method: 'turn/started', params: { threadId: 'legacy-thread', turn: { id: activeTurn } } });
        send({ method: 'turn/completed', params: { threadId: 'legacy-thread',
          turn: { id: activeTurn, status: 'completed', items: [] } } });
      }
      if (request.method === 'turn/start') {
        activeTurn = 'turn-' + (++count);
        send({ id: request.id, result: { turn: { id: activeTurn } } });
        send({ method: 'turn/started', params: { threadId: 'legacy-thread', turn: { id: activeTurn } } });
        if (scenario === 'hold') {
          send({ method: 'item/started', params: { threadId: 'legacy-thread', turnId: activeTurn,
            item: { id: 'work', type: 'commandExecution', command: 'sleep 300', status: 'inProgress' } } });
          return;
        }
        if (scenario === 'recover' && count === 1) {
          relay.error = Object.assign(new Error('safe boundary'), { contextWindowExceeded: true, preemptiveCompaction: true });
          send({ method: 'thread/tokenUsage/updated', params: { threadId: 'legacy-thread', turnId: activeTurn,
            tokenUsage: { last: { totalTokens: 90000 }, modelContextWindow: 100000 } } });
          send({ method: 'turn/completed', params: { threadId: 'legacy-thread',
            turn: { id: activeTurn, status: 'failed', items: [] } } });
          return;
        }
        send({ method: 'turn/completed', params: { threadId: 'legacy-thread', turn: { id: activeTurn,
          status: 'completed', items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Offline host complete' }] } } });
      }
      if (request.method === 'turn/interrupt') send({ method: 'turn/completed', params: {
        threadId: 'legacy-thread', turn: { id: activeTurn, status: 'interrupted', items: [] } } });
    });
    client.on('end', () => client.end());
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    transports.push({ command, args, options });
    const proxy = `import {createConnection} from 'node:net';
      const socket = createConnection(process.argv[1]);
      socket.on('connect', () => { process.stdin.pipe(socket); socket.pipe(process.stdout); });
      socket.on('close', () => process.stdin.destroy());
      socket.on('error', () => process.exit(1));`;
    return spawn(process.execPath, ['--input-type=module', '-e', proxy, socketPath], options);
  });
  syncBuiltinESMExports();
  t.after(async () => {
    controller.abort();
    await done?.catch(() => {});
    socket?.destroy();
    await new Promise(resolve => server.close(resolve));
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  return { requests, launches, transports, events, contexts, controller, started: started.promise,
    run(options = {}, standard = false) {
      const turn = { home, cwd: home, prompt: 'Original host request', images: [],
        provider: { model: 'offline-model', openRelay: async () => relay }, signal: controller.signal,
        onEvent(event) {
          events.push(event);
          if (event.type === 'status' && event.text === '正在执行命令') started.resolve();
        }, ...options };
      done = standard ? runTurn(turn) : runLegacyHostTurn(turn, socketPath);
      return done;
    } };
}

for (const [label, options, policy] of [
  ['write', {}, 'dangerFullAccess'],
  ['read only', { readOnly: true }, 'readOnly'],
  ['plan', { mode: 'plan' }, 'readOnly'],
]) {
  test('the trusted legacy host transport preserves ' + label + ' policy and its launch protocol', async t => {
    const f = await fixture(t);
    await f.run({ effort: 'ultra', fastMode: true, maxThreads: 20, ...options });
    assert.equal(f.transports[0].command, '/usr/bin/socat');
    assert.equal(f.transports[0].options.cwd, undefined);
    assert.deepEqual(f.launches[0][1].slice(0, 3), ['app-server', '--listen', 'stdio://']);
    assert.ok(f.launches[0][1].includes('agents.max_threads=20'));
    assert.ok(f.launches[0][1].includes('agents.max_depth=1'));
    const config = f.requests.find(request => request.method === 'thread/start').params.config;
    assert.equal(config['agents.max_threads'], 20);
    assert.equal(config['agents.max_depth'], 1);
    assert.equal(f.launches[0][0], 'a'.repeat(64));
    const start = f.requests.find(request => request.method === 'turn/start').params;
    assert.equal(start.sandboxPolicy.type, policy);
    assert.equal(start.effort, 'ultra');
    assert.equal(start.serviceTier, 'priority');
    assert.match(f.events.filter(event => event.type === 'delta').map(event => event.text).join(''), /Offline host complete/);
  });
}

test('user turn fields cannot activate the trusted legacy transport or root access', async t => {
  const f = await fixture(t);
  await f.run({ legacyHostSocket: '/run/untrusted.sock', legacySocket: '/run/untrusted.sock',
    rootAccess: { socketPath: '/run/untrusted.sock', sessionKey: 'private-session' } }, true);
  assert.equal(f.transports[0].command, 'offline-standard-codex');
  assert.equal(f.launches.length, 0);
  assert.equal(f.requests.find(request => request.method === 'turn/start').params.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(f.transports[0].options.env.HC_ADMIN_SESSION, undefined);
});

test('ephemeral checks retain the ordinary execution path even when a trusted legacy socket is supplied', async t => {
  const f = await fixture(t);
  await f.run({ ephemeral: true });
  assert.equal(f.transports[0].command, 'offline-standard-codex');
  assert.equal(f.launches.length, 0);
  assert.equal(f.requests.find(request => request.method === 'turn/start').params.sandboxPolicy.type, 'workspaceWrite');
});

test('legacy host context recovery retains the current bridge and never repeats completed work', async t => {
  const f = await fixture(t, 'recover');
  await f.run({ effort: 'ultra', fastMode: true });
  assert.equal(f.requests.filter(request => request.method === 'thread/compact/start').length, 1);
  const starts = f.requests.filter(request => request.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.match(starts[1].params.input[0].text, /不要重复已完成/);
  assert.ok(starts.every(request => request.params.sandboxPolicy.type === 'dangerFullAccess' && request.params.serviceTier === 'priority'));
  assert.ok(f.contexts.some(state => state.compacting));
  assert.equal(f.contexts.findLast(state => !state.compacting).usage, undefined);
  assert.equal(f.launches.length, 1);
});

test('canceling a legacy host turn interrupts once without a restart', async t => {
  const f = await fixture(t, 'hold');
  const done = f.run();
  const rejected = assert.rejects(done, { name: 'AbortError' });
  await f.started;
  f.controller.abort();
  await rejected;
  assert.equal(f.requests.filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.requests.filter(request => request.method === 'turn/interrupt').length, 1);
  assert.equal(f.launches.length, 1);
});

test('a relative legacy socket is rejected before opening a relay', async () => {
  await assert.rejects(runLegacyHostTurn({}, 'relative.sock'), /宿主执行通道无效/);
});
