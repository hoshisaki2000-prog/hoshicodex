import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(import.meta.dirname, '..');
const password = 'test-password-only-123';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function unusedPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function fixture(t, { legacy = false, production = false, blockedSandbox = false, legacyPolicy,
  codexFixture = 'codex.mjs' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoshicodex-test-'));
  const conf = join(home, 'credentials');
  mkdirSync(conf);
  const init = spawnSync(process.execPath, ['deploy/init.mjs', conf], { cwd: root });
  assert.equal(init.status, 0, 'credentials initialized');
  if (legacy) {
    rmSync(join(conf, 'setup-token'));
    const salt = randomBytes(24);
    writeFileSync(join(conf, 'password-hash'), salt.toString('hex') + ':' + scryptSync(password, salt, 32).toString('hex'));
    mkdirSync(join(home, 'state'));
    const previous = new DatabaseSync(join(home, 'state', 'panel.sqlite'));
    previous.exec(`CREATE TABLE sessions(digest TEXT PRIMARY KEY,expires INTEGER NOT NULL);
      INSERT INTO sessions VALUES ('old-session',9999999999999);
      CREATE TABLE preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL);
      INSERT INTO preferences VALUES ('dot.preferences','{"memory":"legacy-private-memory"}');`);
    if (legacyPolicy) previous.prepare("INSERT INTO preferences VALUES ('model-policy',?)").run(JSON.stringify(legacyPolicy));
    previous.close();
  }
  const bin = join(home, 'fake-codex');
  cpSync(join(root, 'test/fixtures', codexFixture), bin);
  chmodSync(bin, 0o700);
  let processChild;
  let port;
  const start = async () => {
    port = await unusedPort();
    processChild = spawn(process.execPath, [...(blockedSandbox ? ['--import', join(root, 'test/fixtures/deny-sandbox.mjs')] : []), 'server.mjs'], { cwd: root, env: {
      ...process.env, NODE_ENV: production ? 'production' : 'test', HOME: home, CREDENTIALS_DIRECTORY: conf,
      PANEL_ORIGIN: 'https://127.0.0.1:' + port, PANEL_PORT: String(port), CODEX_BIN: bin,
      PANEL_RUNNER_MODULE: '', PANEL_MASTER_FILE: '', PANEL_HASH_FILE: '', PANEL_SETUP_TOKEN_FILE: '',
      PANEL_MULTI_USER_SANDBOX: '',
      PANEL_ADMIN_SOCKET: join(home, 'absent-admin.sock'),
    }, stdio: ['ignore', 'ignore', 'pipe'] });
    // Consume stderr without printing application logs or test credentials.
    processChild.stderr.resume();
    for (let i = 0; i < 150; i++) {
      if (processChild.exitCode !== null) throw new Error('Test server exited at startup.');
      try { if ((await fetch('http://127.0.0.1:' + port + '/api/me')).ok) return; } catch {}
      await pause(20);
    }
    throw new Error('Test server did not start.');
  };
  const stop = async () => {
    if (!processChild || processChild.exitCode !== null) return;
    const closed = once(processChild, 'exit');
    processChild.kill('SIGTERM');
    await closed;
  };
  t.after(async () => { await stop(); rmSync(home, { recursive: true, force: true }); });
  await start();
  function client(ip = randomUUID()) {
    let cookie = '';
    return {
      async request(path, body, method = body === undefined ? 'GET' : 'POST', extra = {}) {
        const response = await fetch('http://127.0.0.1:' + port + '/api/' + path, {
          method, headers: { origin: 'https://127.0.0.1:' + port, 'content-type': 'application/json',
            'x-real-ip': ip, cookie, ...extra },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (response.headers.get('content-type')?.startsWith('text/event-stream')) {
          await response.body.cancel();
          return { status: response.status };
        }
        const value = response.headers.get('content-type')?.startsWith('application/json')
          ? await response.json() : await response.text();
        if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
        return { status: response.status, data: value };
      },
    };
  }
  function provision() {
    const config = new DatabaseSync(join(home, 'state', 'panel.sqlite'));
    const id = randomUUID(), baseUrl = 'https://1.1.1.1/v1', key = 'offline-test-api-key';
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', readFileSync(join(conf, 'provider-master')), iv);
    cipher.setAAD(Buffer.from(id + '\0' + baseUrl));
    const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
    config.prepare('UPDATE providers SET active=0').run();
    config.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?)').run(id, 'Shared model', baseUrl, 'responses',
      'managed-model', Buffer.concat([iv, cipher.getAuthTag(), encrypted]), 'test-key-hint', 1);
    config.close();
    return id;
  }
  return { home, conf, client, provision, restart: async () => { await stop(); await start(); } };
}

async function done(client, id) {
  for (let i = 0; i < 150; i++) {
    const result = await client.request('chats/' + id);
    const answer = result.data.messages?.at(-1);
    if (answer?.status !== 'running') {
      assert.equal(answer?.status, 'done');
      return result.data;
    }
    await pause(20);
  }
  throw new Error('Offline turn did not finish.');
}

test('only administrators manage the persisted per-account task concurrency limit', async t => {
  const site = await fixture(t, { codexFixture: 'isolation-codex.mjs' });
  const admin = site.client(), member = site.client();
  assert.equal((await admin.request('admin/tasks')).status, 401);
  await admin.request('setup', { username: 'owner', password,
    setupToken: readFileSync(join(site.conf, 'setup-token'), 'utf8') });
  site.provision();
  assert.equal((await member.request('register', { username: 'member', password })).status, 201);
  assert.deepEqual((await admin.request('admin/tasks')).data, { maxConcurrentTasks: 2 });
  assert.equal((await member.request('admin/tasks')).status, 403);
  for (const maxConcurrentTasks of [1, 20, 21]) {
    assert.equal((await member.request('admin/tasks', { maxConcurrentTasks }, 'PATCH')).status, 403);
  }
  assert.deepEqual((await admin.request('admin/tasks', { maxConcurrentTasks: 7 }, 'PATCH')).data,
    { maxConcurrentTasks: 7 });
  for (const body of [{}, { maxConcurrentTasks: 0 }, { maxConcurrentTasks: 21 },
    { maxConcurrentTasks: -1 }, { maxConcurrentTasks: 1.5 }, { maxConcurrentTasks: '4' },
    { maxConcurrentTasks: true }, { maxConcurrentTasks: null }, { max_concurrent_tasks: 4 },
    { maxConcurrentTasks: 4, registrationOpen: false }, []]) {
    assert.equal((await admin.request('admin/tasks', body, 'PATCH')).status, 400);
    assert.deepEqual((await admin.request('admin/tasks')).data, { maxConcurrentTasks: 7 });
  }
  for (const maxConcurrentTasks of [1, 20, 3]) {
    assert.deepEqual((await admin.request('admin/tasks', { maxConcurrentTasks }, 'PATCH')).data,
      { maxConcurrentTasks });
  }
  for (const client of [admin, member]) {
    for (const override of [{ maxConcurrentTasks: 20 }, { max_concurrent_tasks: 20 },
      { taskPolicy: { maxConcurrentTasks: 20 } }]) {
      assert.equal((await client.request('send', { requestId: randomUUID(), prompt: 'override', ...override })).status, 403);
      assert.equal((await client.request('preferences', override, 'PATCH')).status, 400);
    }
  }
  const send = client => client.request('send', { requestId: randomUUID(), prompt: 'keep this task running' });
  await admin.request('admin/tasks', { maxConcurrentTasks: 1 }, 'PATCH');
  const first = await send(member), own = await send(admin);
  assert.equal(first.status, 200);
  assert.equal(own.status, 200, 'the administrator has an independent task count');
  assert.equal((await send(member)).status, 429);
  await admin.request('admin/tasks', { maxConcurrentTasks: 3 }, 'PATCH');
  const second = await send(member), third = await send(member);
  assert.equal(second.status, 200);
  assert.equal(third.status, 200, 'raising the limit reaches an already-open workspace');
  assert.equal((await send(member)).status, 429);
  await admin.request('admin/tasks', { maxConcurrentTasks: 1 }, 'PATCH');
  for (const task of [first, second, third]) {
    assert.equal((await member.request('chats/' + task.data.id)).data.chat.running, true);
  }
  const blocked = await send(member);
  assert.equal(blocked.status, 429);
  assert.match(blocked.data.error, /1/, 'the message identifies the current configured limit');
  for (const task of [first, second, third]) {
    assert.equal((await member.request('chats/' + task.data.id + '/stop', {})).status, 200);
  }
  assert.equal((await admin.request('chats/' + own.data.id)).data.chat.running, true);
  await admin.request('chats/' + own.data.id + '/stop', {});
  await admin.request('admin/tasks', { maxConcurrentTasks: 3 }, 'PATCH');
  await site.restart();
  assert.deepEqual((await admin.request('admin/tasks')).data, { maxConcurrentTasks: 3 });
  assert.equal((await member.request('admin/tasks', { maxConcurrentTasks: 20 }, 'PATCH')).status, 403);
  assert.deepEqual((await admin.request('admin/tasks')).data, { maxConcurrentTasks: 3 });
});

test('only administrators manage the persisted child-agent limit used by every new CLI process', async t => {
  const site = await fixture(t);
  const admin = site.client(), member = site.client();
  assert.equal((await admin.request('admin/agents')).status, 401);
  const owner = await admin.request('setup', { username: 'owner', password,
    setupToken: readFileSync(join(site.conf, 'setup-token'), 'utf8') });
  site.provision();
  const registration = await member.request('register', { username: 'member', password });
  const adminId = owner.data.user.id, memberId = registration.data.user.id;
  assert.deepEqual((await admin.request('admin/agents')).data, { maxThreads: 4 });
  assert.equal((await member.request('admin/agents')).status, 403);
  for (const maxThreads of [1, 20, 21]) {
    assert.equal((await member.request('admin/agents', { maxThreads }, 'PATCH')).status, 403);
  }
  for (const body of [{}, { maxThreads: 0 }, { maxThreads: 21 }, { maxThreads: -1 },
    { maxThreads: 1.5 }, { maxThreads: '4' }, { maxThreads: true }, { maxThreads: null },
    { maxThreads: 4, registrationOpen: false }]) {
    assert.equal((await admin.request('admin/agents', body, 'PATCH')).status, 400);
    assert.equal((await admin.request('admin/agents')).data.maxThreads, 4);
  }
  for (const override of [{ maxThreads: 20 }, { max_threads: 20 },
    { agents: { max_threads: 20 } }, { agentPolicy: { maxThreads: 20 } }]) {
    assert.equal((await member.request('send', { requestId: randomUUID(), prompt: 'override', ...override })).status, 403);
    assert.equal((await member.request('preferences', override, 'PATCH')).status, 400);
  }
  const readTurn = userId => JSON.parse(readFileSync(join(site.home, 'users', userId, '.codex', 'last-turn.json')));
  const original = await member.request('send', { requestId: randomUUID(), prompt: 'default limit' });
  await done(member, original.data.id);
  assert.equal(readTurn(memberId).maxThreads, 4);
  for (const maxThreads of [1, 20]) {
    assert.deepEqual((await admin.request('admin/agents', { maxThreads }, 'PATCH')).data, { maxThreads });
    // An existing chat resumes with the current policy, rather than its old limit.
    const resumed = await member.request('send', { requestId: randomUUID(), chatId: original.data.id, prompt: 'resume' });
    await done(member, resumed.data.id);
    assert.equal(readTurn(memberId).maxThreads, maxThreads);
    assert.equal(readTurn(memberId).configuredMaxThreads, maxThreads);
    const own = await admin.request('send', { requestId: randomUUID(), prompt: 'administrator limit' });
    await done(admin, own.data.id);
    assert.equal(readTurn(adminId).maxThreads, maxThreads);
    assert.equal(readTurn(adminId).configuredMaxThreads, maxThreads);
  }
  await site.restart();
  assert.deepEqual((await admin.request('admin/agents')).data, { maxThreads: 20 });
  const afterRestart = await member.request('send', { requestId: randomUUID(), chatId: original.data.id, prompt: 'persisted limit' });
  await done(member, afterRestart.data.id);
  assert.equal(readTurn(memberId).maxThreads, 20);
});

test('members receive only the selected model context policy and cannot change it', async t => {
  const site = await fixture(t, { legacy: true });
  const admin = site.client(), member = site.client();
  assert.equal((await admin.request('login', { username: 'admin', password })).status, 200);
  const id = site.provision();
  const db = new DatabaseSync(join(site.home, 'state', 'panel.sqlite'));
  try {
    const insert = db.prepare('INSERT INTO provider_model_context VALUES (?,?,?)');
    insert.run(id, 'managed-model', 128000);
    insert.run(id, 'unselected-private-model', 64000);
  } finally { db.close(); }
  assert.equal((await member.request('register', { username: 'context-member', password })).status, 201);
  const personal = await member.request('providers');
  assert.equal(personal.status, 200);
  assert.deepEqual(personal.data.providers[0].contextPolicy, { mode: 'rollover', contextWindow: 128000 });
  assert.deepEqual(Object.keys(personal.data.providers[0]).sort(), ['contextPolicy', 'id', 'model', 'name', 'sessionLimit']);
  assert.equal(JSON.stringify(personal.data).includes('unselected-private-model'), false);
  const rules = [{ model: 'managed-model', mode: 'rollover', contextWindow: 64000 }];
  assert.equal((await member.request('providers', { id, contextPolicies: rules })).status, 403);
  assert.equal((await member.request('providers/activate', { id, model: 'unselected-private-model' })).status, 403);
  assert.equal((await admin.request('providers')).data.providers[0].contextPolicies.length, 2);
  assert.equal((await admin.request('providers/activate', { id, model: 'model-with-defaults' })).status, 200);
  assert.deepEqual((await member.request('providers')).data.providers[0].contextPolicy, { mode: 'compact', contextWindow: null });
});

test('fresh server setup, shared model policy and member isolation', async t => {
  const site = await fixture(t);
  const admin = site.client(), alice = site.client(), bob = site.client();
  let aliceId, bobId, chatId, imageUrl;
  await t.test('requires installer token and administrator before registration', async () => {
    const initial = await admin.request('me');
    assert.equal(initial.data.setupRequired, true);
    assert.equal(initial.data.registrationOpen, false);
    assert.equal((await alice.request('register', { username: 'alice', password })).status, 403);
    assert.equal((await admin.request('setup', { username: 'owner', password, setupToken: 'wrong' })).status, 403);
    const setup = await admin.request('setup', { username: 'owner', password,
      setupToken: readFileSync(join(site.conf, 'setup-token'), 'utf8') });
    assert.equal(setup.status, 201);
    assert.equal(setup.data.user.role, 'admin');
    assert.equal(setup.data.registrationOpen, false);
    assert.equal((await bob.request('setup', { username: 'hijack', password })).status, 409);
    assert.equal((await alice.request('register', { username: 'alice', password })).status, 403);
  });
  await t.test('members register after configuration and cannot self-assign privileges', async () => {
    site.provision();
    const a = await alice.request('register', { username: 'alice', password, role: 'admin', home: '' });
    const b = await bob.request('register', { username: 'bob', password });
    assert.equal(a.status, 201); assert.equal(b.status, 201);
    assert.equal(a.data.user.role, 'member');
    aliceId = a.data.user.id; bobId = b.data.user.id;
    assert.equal((await site.client().request('register', { username: 'ALICE', password })).status, 409);
    const aSpace = await alice.request('preferences'), bSpace = await bob.request('preferences');
    assert.notEqual(aSpace.data.workspace, bSpace.data.workspace);
    assert.equal(aSpace.data.modelManaged, true);
    assert.equal(aSpace.data.workspace, join(site.home, 'users', aliceId, 'workspace'));
    const models = await alice.request('providers');
    assert.equal(models.data.providers.length, 1);
    assert.equal(models.data.providers[0].model, 'managed-model');
    assert.equal(JSON.stringify(models.data).includes('keyHint'), false);
    assert.equal(JSON.stringify(models.data).includes('baseUrl'), false);
    assert.equal(JSON.stringify(models.data).includes('ciphertext'), false);
  });
  await t.test('stale tabs cannot read, write or subscribe after a session switches accounts', async () => {
    const stale = { 'X-Hoshi-Account': bobId };
    const current = { 'X-Hoshi-Account': aliceId };
    assert.equal((await alice.request('me', undefined, 'GET', stale)).status, 401);
    assert.equal((await alice.request('preferences', undefined, 'GET', stale)).status, 401);
    assert.equal((await alice.request('preferences', { instructions: 'wrong account' }, 'PATCH', stale)).status, 401);
    const prefs = await alice.request('preferences', undefined, 'GET', current);
    assert.equal(prefs.status, 200);
    assert.equal(prefs.data.instructions, '');
    assert.equal((await alice.request('dot/events?account=' + bobId)).status, 401);
    assert.equal((await alice.request('dot/events?account=' + aliceId)).status, 200);
    assert.equal((await alice.request('dot/events')).status, 200);
  });
  await t.test('members control personal task settings while providers, models, accounts and updates stay protected', async () => {
    for (const [path, body, method] of [
      ['providers', {}, 'POST'], ['providers/activate', {}, 'POST'], ['providers/models', {}, 'POST'],
      ['providers/test', {}, 'POST'], ['providers/fake', {}, 'DELETE'],
      ['admin/users', undefined, 'GET'],
      ['admin/settings', { registrationOpen: false }, 'PATCH'], ['updates', undefined, 'GET'],
      ['updates/check', undefined, 'GET'], ['updates/install', { version: '9.0.0' }, 'POST'],
    ]) assert.equal((await alice.request(path, body, method)).status, 403, path);
    for (const client of [admin, alice, bob]) {
      const initial = (await client.request('preferences')).data;
      assert.equal(initial.effort, 'medium');
      assert.equal(initial.fastMode, false);
      assert.equal(initial.autoCompact, 'adaptive');
      for (const patch of [{ effort: 'xhigh', fastMode: 'yes' }, { effort: 'bogus', fastMode: true },
        { effort: 'low', autoCompact: 'never' }, { autoCompact: true }, { autoCompact: null },
        { effort: 'ultra', fastMode: true, readOnly: null }, { effort: 'high', model: 'other' }]) {
        assert.equal((await client.request('preferences', patch, 'PATCH')).status, 400);
        const unchanged = (await client.request('preferences')).data;
        assert.equal(unchanged.effort, initial.effort);
        assert.equal(unchanged.fastMode, initial.fastMode);
        assert.equal(unchanged.autoCompact, initial.autoCompact);
      }
    }
    for (const autoCompact of ['standard', 'adaptive', 'early']) {
      const saved = await alice.request('preferences', { autoCompact }, 'PATCH');
      assert.equal(saved.status, 200);
      assert.equal(saved.data.autoCompact, autoCompact);
      assert.equal((await bob.request('preferences')).data.autoCompact, 'adaptive');
      assert.equal((await admin.request('preferences')).data.autoCompact, 'adaptive');
    }
    assert.equal((await admin.request('preferences', { effort: 'high', fastMode: true }, 'PATCH')).status, 200);
    assert.equal((await bob.request('preferences')).data.effort, 'medium');
    assert.equal((await bob.request('preferences', { effort: 'low' }, 'PATCH')).status, 200);
    for (const effort of ['low','medium','high','xhigh','ultra']) {
      const result = await alice.request('preferences', { effort, fastMode: true }, 'PATCH');
      assert.equal(result.status, 200);
      assert.equal(result.data.effort, effort);
      assert.equal(result.data.fastMode, true);
      assert.equal((await bob.request('preferences')).data.effort, 'low');
      assert.equal((await bob.request('preferences')).data.fastMode, false);
      assert.equal((await admin.request('preferences')).data.effort, 'high');
    }
    await alice.request('preferences', { effort: 'high' }, 'PATCH');
    for (const override of [{ model: 'other' }, { apiKey: 'injected' }, { providerId: randomUUID() },
      { baseUrl: 'https://elsewhere.test/v1' }, { protocol: 'chat' }]) {
      assert.equal((await alice.request('send', { requestId: randomUUID(), prompt: 'hi', ...override })).status, 403);
    }
    for (const invalid of [{ effort: 'bogus' }, { fastMode: 1 }, { mode: 'bogus' }]) {
      assert.equal((await alice.request('send', { requestId: randomUUID(), prompt: 'hi', ...invalid })).status, 400);
    }
  });
  await t.test('members choose effort and modes for each turn with the managed model', async () => {
    for (const [index, mode] of ['default','plan','goal','team'].entries()) {
      const effort = ['low','medium','xhigh','ultra'][index], fastMode = index % 2 === 0;
      const response = await alice.request('send', { requestId: randomUUID(), prompt: 'test task mode', mode, effort, fastMode });
      assert.equal(response.status, 200);
      const transcript = await done(alice, response.data.id);
      const reply = transcript.messages.at(-1);
      assert.equal(reply.mode, mode);
      assert.equal(reply.model, 'managed-model');
      assert.deepEqual(reply.details.policy, { effort, fastMode });
      const record = JSON.parse(readFileSync(join(site.home, 'users', aliceId, '.codex', 'last-turn.json')));
      assert.equal(record.effort, effort);
      assert.equal(record.model, 'managed-model');
      assert.equal(record.serviceTier, fastMode ? 'priority' : null);
      assert.equal(record.sandboxPolicy.type, mode === 'plan' ? 'readOnly' : 'workspaceWrite');
    }
    // Per-turn overrides do not replace the account's saved defaults.
    assert.equal((await alice.request('preferences')).data.effort, 'high');
    assert.equal((await alice.request('preferences')).data.fastMode, true);
    // Keep the account-isolation assertions below scoped to their own chat.
    for (const chat of (await alice.request('chats')).data.chats) await alice.request('chats/' + chat.id, {}, 'DELETE');
  });
  await t.test('members cannot request administrator execution or inject session credentials', async () => {
    const member = (await alice.request('preferences')).data;
    const owner = (await admin.request('preferences')).data;
    assert.equal(member.execution, undefined);
    assert.equal(member.runtime.adminRoot, undefined);
    assert.equal(owner.runtime.adminRoot.available, false);
    for (const extra of [{ root: true }, { role: 'admin' }, { isAdmin: true }, { uid: 0 },
      { execution: 'root' }, { rootAccess: { sessionKey: 'forged' } }, { sessionKey: 'forged' }]) {
      const response = await alice.request('send', { requestId: randomUUID(), prompt: 'injected permissions', ...extra });
      assert.equal(response.status, 403);
    }
  });
  await t.test('chat history, IDs, search, images, workspace files and CLI context are private', async () => {
    const sent = await alice.request('send', { requestId: randomUUID(), prompt: 'alice-private-message',
      images: ['data:image/png;base64,iVBORw0KGgo='] });
    assert.equal(sent.status, 200); chatId = sent.data.id;
    const transcript = await done(alice, chatId);
    imageUrl = transcript.messages[0].images[0];
    assert.equal(transcript.messages.at(-1).model, 'managed-model');
    assert.equal((await bob.request('chats')).data.chats.length, 0);
    assert.equal((await admin.request('chats')).data.chats.length, 0);
    for (const suffix of ['', '/stream', '/progress']) assert.equal((await bob.request('chats/' + chatId + suffix)).status, 404);
    for (const [suffix, method] of [['', 'PATCH'], ['', 'DELETE'], ['/stop', 'POST']]) {
      assert.equal((await bob.request('chats/' + chatId + suffix, {}, method)).status, 404);
    }
    assert.equal((await bob.request('chats/search?q=alice-private')).data.results.length, 0);
    assert.equal((await alice.request('chats/search?q=alice-private')).data.results.length, 1);
    assert.equal((await bob.request(imageUrl.slice('/api/'.length))).status, 404);
    writeFileSync(join(site.home, 'users', aliceId, 'workspace', 'private.txt'), 'private-file');
    assert.equal((await alice.request('files')).data.files.length, 1);
    assert.equal((await bob.request('files')).data.files.length, 0);
    assert.equal((await bob.request('file?path=../' + aliceId + '/workspace/private.txt')).status, 400);
    assert.equal((await alice.request('file?path=private.txt&account=' + aliceId)).data, 'private-file');
    assert.equal((await alice.request('file?path=private.txt')).data, 'private-file', 'existing file links remain compatible');
    // A stale file sheet must not preview or download the new account's file
    // with the same relative path after another tab changes the session cookie.
    writeFileSync(join(site.home, 'users', bobId, 'workspace', 'private.txt'), 'bob-private-file');
    assert.equal((await bob.request('file?path=private.txt&account=' + aliceId)).status, 401);
    assert.equal((await bob.request('file?path=private.txt&account=' + bobId)).data, 'bob-private-file');
    rmSync(join(site.home, 'users', bobId, 'workspace', 'private.txt'));
    const imagePath = imageUrl.slice('/api/'.length);
    assert.equal((await alice.request(imagePath + '?account=' + aliceId)).status, 200);
    assert.equal((await alice.request(imagePath + '?account=' + bobId)).status, 401);
    assert.equal((await bob.request(imagePath + '?account=' + aliceId)).status, 401);
    const record = JSON.parse(readFileSync(join(site.home, 'users', aliceId, '.codex', 'last-turn.json')));
    assert.equal(record.home, join(site.home, 'users', aliceId));
    assert.equal(record.codexHome, join(site.home, 'users', aliceId, '.codex'));
    assert.equal(record.model, 'managed-model'); assert.equal(record.effort, 'high');
    assert.equal(existsSync(join(site.home, 'users', bobId, '.codex', 'last-turn.json')), false);
  });
  await t.test('Dot memory, custom instructions and conversations are private', async () => {
    assert.equal((await alice.request('dot/settings', { daily: false, time: '09:00', follow: false,
      idleMinutes: 0, memory: 'alice-private-memory', pause: false }, 'PATCH')).status, 200);
    await alice.request('preferences', { instructions: 'alice-private-instructions' }, 'PATCH');
    assert.equal((await bob.request('dot')).data.settings.memory, '');
    assert.equal((await admin.request('dot')).data.settings.memory, '');
    assert.equal((await bob.request('preferences')).data.instructions, '');
    assert.equal((await alice.request('dot/send', { requestId: randomUUID(), prompt: 'private-dot-question' })).status, 200);
    for (let i = 0; i < 100 && (await alice.request('dot')).data.busy; i++) await pause(20);
    assert.equal((await bob.request('dot')).data.messages.some(row => row.text.includes('private-dot-question')), false);
  });
  await t.test('sessions persist across restart and account password changes revoke only their sessions', async () => {
    await site.restart();
    assert.equal((await alice.request('me')).data.authenticated, true);
    assert.equal((await alice.request('preferences')).data.effort, 'high');
    assert.equal((await alice.request('preferences')).data.fastMode, true);
    assert.equal((await alice.request('preferences')).data.autoCompact, 'early');
    assert.equal((await bob.request('preferences')).data.effort, 'low');
    assert.equal((await bob.request('preferences')).data.fastMode, false);
    assert.equal((await bob.request('preferences')).data.autoCompact, 'adaptive');
    assert.equal((await alice.request('dot')).data.settings.memory, 'alice-private-memory');
    assert.equal((await alice.request('chats')).data.chats[0].id, chatId);
    const otherAlice = site.client();
    assert.equal((await otherAlice.request('login', { username: 'ALICE', password })).status, 200);
    await alice.request('logout-others', {});
    assert.equal((await otherAlice.request('me')).data.authenticated, false);
    assert.equal((await bob.request('me')).data.authenticated, true);
    await otherAlice.request('login', { username: 'alice', password });
    assert.equal((await alice.request('password', { currentPassword: password, newPassword: password + '-new' })).status, 200);
    assert.equal((await otherAlice.request('me')).data.authenticated, false);
    assert.equal((await bob.request('me')).data.authenticated, true);
    assert.equal((await site.client().request('login', { username: 'alice', password })).status, 401);
    assert.equal((await site.client().request('login', { username: 'alice', password: password + '-new' })).status, 200);
  });
  await t.test('administrator can close registration, suspend and restore members', async () => {
    assert.equal((await admin.request('admin/settings', { registrationOpen: false }, 'PATCH')).status, 200);
    assert.equal((await site.client().request('register', { username: 'charlie', password })).status, 403);
    const list = await admin.request('admin/users');
    assert.equal(list.data.users.length, 3);
    assert.equal(JSON.stringify(list.data.users).includes('passwordHash'), false);
    assert.equal((await admin.request('admin/users/' + bobId, { disabled: true }, 'PATCH')).status, 200);
    assert.equal((await bob.request('me')).data.authenticated, false);
    assert.equal((await bob.request('chats')).status, 401);
    assert.equal((await site.client().request('login', { username: 'bob', password })).status, 401);
    assert.equal((await alice.request('me')).data.authenticated, true);
    assert.equal((await admin.request('admin/users/' + bobId, { disabled: false }, 'PATCH')).status, 200);
    assert.equal((await bob.request('login', { username: 'bob', password })).status, 200);
  });
  await t.test('rejects cross-origin requests and rate limits invalid logins', async () => {
    assert.equal((await bob.request('logout', {}, 'POST', { origin: 'https://wrong.example.com' })).status, 403);
    const attacker = site.client();
    for (let i = 0; i < 10; i++) assert.equal((await attacker.request('login', { username: 'missing', password })).status, 401);
    assert.equal((await attacker.request('login', { username: 'missing', password })).status, 429);
  });
});

test('single-user installation migrates to administrator without losing data', async t => {
  const site = await fixture(t, { legacy: true });
  const admin = site.client();
  assert.equal((await admin.request('me')).data.setupRequired, false);
  assert.equal((await admin.request('login', { username: 'admin', password })).status, 200);
  assert.equal((await admin.request('dot')).data.settings.memory, 'legacy-private-memory');
  assert.equal((await admin.request('preferences')).data.workspace, join(site.home, 'workspace'));
  site.provision();
  const member = site.client();
  assert.equal((await member.request('register', { username: 'member', password })).status, 201);
  assert.equal((await member.request('dot')).data.settings.memory, '');
  await site.restart();
  assert.equal((await admin.request('me')).data.user.role, 'admin');
  assert.equal((await member.request('dot')).data.settings.memory, '');
});

test('concurrent first-run requests create exactly one administrator', async t => {
  const site = await fixture(t);
  const setupToken = readFileSync(join(site.conf, 'setup-token'), 'utf8');
  const results = await Promise.all(['owner-one', 'owner-two'].map(username =>
    site.client().request('setup', { username, password, setupToken })));
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const state = new DatabaseSync(join(site.home, 'state', 'panel.sqlite'));
  assert.equal(state.prepare('SELECT count(*) AS count FROM users').get().count, 1);
  assert.equal(state.prepare("SELECT count(*) AS count FROM users WHERE role='admin'").get().count, 1);
  state.close();
});

test('production starts with legacy service credentials and no new service configuration', async t => {
  const site = await fixture(t, { legacy: true, production: true });
  const admin = site.client();
  assert.equal((await admin.request('me')).data.setupRequired, false);
  assert.equal((await admin.request('login', { username: 'admin', password })).status, 200);
  site.provision();
  const member = site.client();
  assert.equal((await member.request('register', { username: 'new-member', password })).status, 201);
  assert.equal((await member.request('admin/users')).status, 403);
  await site.restart();
  assert.equal((await admin.request('me')).data.user.role, 'admin');
  assert.equal((await member.request('me')).data.user.role, 'member');
});

test('a restricted container serves isolated text conversations without spawning a CLI', async t => {
  const site = await fixture(t, { legacy: true, production: true, blockedSandbox: true });
  const admin = site.client();
  assert.equal((await admin.request('login', { username: 'admin', password })).status, 200);
  const prefs = await admin.request('preferences');
  assert.equal(prefs.data.runtime.available, false);
  assert.equal(prefs.data.runtime.mode, 'text-only');
  assert.doesNotMatch(JSON.stringify(prefs.data.runtime), /private-container-policy/);
  assert.equal((await admin.request('chats')).status, 200);
  assert.equal((await admin.request('updates')).status, 200);
  // Invalid requests retain validation and authorization, not a blanket 503.
  assert.equal((await admin.request('send', {})).status, 400);
  const providerId = site.provision();
  assert.equal((await admin.request('providers/test', { id: providerId })).status, 200);
  const alice = site.client(), bob = site.client();
  for (const [client, username] of [[alice,'alice'],[bob,'bob']]) {
    assert.equal((await client.request('register', { username, password })).status, 201);
  }
  assert.equal((await alice.request('providers/test', {})).status, 403);
  assert.equal((await alice.request('updates')).status, 403);
  assert.equal((await alice.request('send', { requestId: randomUUID(), prompt: 'hi', model: 'other' })).status, 403);
  for (const extra of [{ images: ['not-even-a-valid-image'] }, { mode: 'team' }, { mode: 'goal' }]) {
    assert.equal((await alice.request('send', { requestId: randomUUID(), prompt: 'hi', ...extra })).status, 400);
  }
  const send = async (client, prompt, extra = {}) => {
    const result = await client.request('send', { requestId: randomUUID(), prompt, ...extra });
    assert.equal(result.status, 200);
    return { id: result.data.id, chat: await done(client, result.data.id) };
  };
  const first = await send(alice, 'alice-private-first', { files: [{ name: 'note.txt', text: 'alice-private-attachment' }] });
  const aliceId = (await alice.request('me')).data.user.id;
  const bobId = (await bob.request('me')).data.user.id;
  const stream = 'chats/' + first.id + '/stream?account=';
  assert.equal((await alice.request(stream + bobId)).status, 401);
  assert.equal((await alice.request(stream + aliceId)).status, 200);
  let answer = JSON.parse(first.chat.messages.at(-1).text);
  assert.equal(answer.model, 'managed-model');
  assert.deepEqual(answer.tools, []);
  assert.equal(answer.tool_choice, 'none');
  assert.match(JSON.stringify(answer.input), /alice-private-attachment/);
  const second = await send(alice, 'alice-second', { chatId: first.id });
  answer = JSON.parse(second.chat.messages.at(-1).text);
  const input = JSON.stringify(answer.input);
  assert.match(input, /alice-private-first/);
  assert.match(input, /alice-private-attachment/);
  assert.match(input, /alice-second/);
  assert.equal(answer.input.filter(item => JSON.stringify(item).includes('alice-second')).length, 1);
  const other = await send(bob, 'bob-private-first');
  assert.doesNotMatch(other.chat.messages.at(-1).text, /alice-private/);
  assert.equal((await bob.request('chats/' + first.id)).status, 404);
  assert.equal((await admin.request('chats/' + first.id)).status, 404);
  const separate = await send(alice, 'separate-chat');
  assert.doesNotMatch(separate.chat.messages.at(-1).text, /alice-private/);
  assert.equal((await alice.request('preferences', { effort: 'ultra', fastMode: true }, 'PATCH')).status, 200);
  assert.equal((await bob.request('preferences')).data.effort, 'medium');
  assert.equal((await admin.request('preferences')).data.fastMode, false);
  const task = await send(alice, 'offline-persistent-task', { mode: 'persistent', files: [{ name: 'note.txt', text: 'sample' }] });
  assert.equal(task.chat.messages.length, 2);
  const reply = task.chat.messages.at(-1);
  assert.deepEqual(reply.details.policy, { effort: 'ultra', fastMode: true });
  assert.deepEqual(reply.details.persistence, { round: 2, state: 'completed' });
  assert.equal(reply.text, 'first part\n\nsecond part');
  const request = await alice.request('send', { requestId: randomUUID(), mode: 'persistent', prompt: 'offline-stop-task' });
  const path = 'chats/' + request.data.id;
  for (let i = 0; i < 100; i++) {
    const snapshot = (await alice.request(path + '/progress')).data.message;
    if (snapshot.details.persistence.state === 'waiting') break;
    await pause(20);
  }
  assert.equal((await alice.request(path + '/stop', {})).status, 200);
  const stopped = (await alice.request(path)).data.messages.at(-1);
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(stopped.details.persistence, { round: 1, state: 'stopped' });
  assert.equal(stopped.text, 'first part');
  const aliceHome = (await alice.request('preferences')).data.workspace.replace(/\/workspace$/, '');
  const accountDb = new DatabaseSync(join(aliceHome, 'state', 'panel.sqlite'));
  accountDb.prepare('UPDATE chats SET threadId = ? WHERE id = ?').run('stale-cli-thread', first.id);
  accountDb.close();
  const dotSettings = { daily: false, time: '09:00', follow: false, idleMinutes: 0,
    memory: 'alice-private-dot-memory', pause: false };
  assert.equal((await alice.request('dot/settings', dotSettings, 'PATCH')).status, 200);
  assert.equal((await alice.request('dot/send', { requestId: randomUUID(), prompt: 'alice-dot-question' })).status, 200);
  let dotState;
  for (let i = 0; i < 150; i++) {
    dotState = (await alice.request('dot')).data;
    if (!dotState.busy) break;
    await pause(20);
  }
  assert.equal(Boolean(dotState.busy), false);
  const dotReply = dotState.messages.findLast(message => message.role === 'assistant');
  assert.equal(dotReply.status, 'done');
  assert.match(dotReply.text, /alice-private-dot-memory/);
  assert.match(dotReply.text, /alice-dot-question/);
  const bobDot = (await bob.request('dot')).data;
  assert.equal(bobDot.settings.memory, '');
  assert.doesNotMatch(JSON.stringify(bobDot.messages), /alice-dot/);
  await site.restart();
  const resumed = await send(alice, 'after-restart', { chatId: first.id });
  assert.match(resumed.chat.messages.at(-1).text, /alice-private-first/);
  const after = new DatabaseSync(join(aliceHome, 'state', 'panel.sqlite'));
  assert.equal(after.prepare('SELECT threadId FROM chats WHERE id = ?').get(first.id).threadId, null);
  after.close();
  assert.equal((await bob.request('chats/' + first.id)).status, 404);
});

test('v0.5.0 shared task settings seed each account once and remain independent after restart', async t => {
  const site = await fixture(t, { legacy: true, legacyPolicy: { effort: 'xhigh', fastMode: true } });
  const admin = site.client(), member = site.client();
  assert.equal((await admin.request('login', { username: 'admin', password })).status, 200);
  site.provision();
  assert.equal((await member.request('register', { username: 'member', password })).status, 201);
  for (const client of [admin, member]) {
    assert.equal((await client.request('preferences')).data.effort, 'xhigh');
    assert.equal((await client.request('preferences')).data.fastMode, true);
  }
  await admin.request('preferences', { effort: 'low', fastMode: false }, 'PATCH');
  await member.request('preferences', { effort: 'ultra' }, 'PATCH');
  const db = new DatabaseSync(join(site.home, 'state', 'panel.sqlite'));
  assert.deepEqual(JSON.parse(db.prepare("SELECT value FROM preferences WHERE name='model-policy'").get().value),
    { effort: 'xhigh', fastMode: true });
  db.close();
  await site.restart();
  assert.equal((await admin.request('preferences')).data.effort, 'low');
  assert.equal((await admin.request('preferences')).data.fastMode, false);
  assert.equal((await member.request('preferences')).data.effort, 'ultra');
  assert.equal((await member.request('preferences')).data.fastMode, true);
  assert.equal((await member.request('providers')).data.providers[0].model, 'managed-model');
});
