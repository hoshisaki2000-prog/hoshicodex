import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ApiError } from '../http.mjs';
import { createWorkspace } from '../workspace.mjs';
import { upstreamError } from '../upstream-errors.mjs';

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'hoshicodex-member-policy-'));
  const accounts = new Set();
  const calls = [];
  const waiters = [];
  let model = 'administrator-model-one';
  let providerId = 'managed-provider';
  let contextPolicy = { mode: 'compact', contextWindow: null };
  const providers = {
    configured: () => false, // Keep the independent Dot scheduler offline.
    current(policy) {
      const selected = model;
      return { id: providerId, name: 'Shared provider', model: selected,
        baseUrl: 'https://provider.example/v1', protocol: 'responses', policy, contextPolicy,
        isCurrent: () => model === selected };
    },
  };
  async function runTask(turn) {
    const pending = Promise.withResolvers();
    const abort = () => pending.reject(new DOMException('stopped', 'AbortError'));
    turn.signal.addEventListener('abort', abort, { once: true });
    const call = { turn, complete: () => pending.resolve(), fail: error => pending.reject(error) };
    calls.push(call);
    for (const notify of waiters.splice(0)) notify();
    try {
      await pending.promise;
      turn.onEvent({ type: 'delta', text: 'reply for ' + turn.prompt });
    } finally { turn.signal.removeEventListener('abort', abort); }
  }
  function open(name, { initialPolicy = {}, saved, admin = false, taskLimit,
    runtime = () => ({ available: true, mode: 'standard' }) } = {}) {
    const home = join(base, name);
    if (saved) {
      mkdirSync(join(home, 'state'), { recursive: true });
      const db = new DatabaseSync(join(home, 'state', 'panel.sqlite'));
      db.exec('CREATE TABLE IF NOT EXISTS preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL)');
      db.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?)').run('preferences', JSON.stringify(saved));
      db.close();
    }
    const space = createWorkspace({ home, providers, ApiError, authenticated: () => true,
      updates: { locked: () => false }, origin: 'https://panel.example', runTask,
      initialPolicy, isAdmin: admin, runtime, taskLimit,
    });
    accounts.add(space);
    return {
      space, home,
      async request(path, body, method = body === undefined ? 'GET' : 'POST') {
        const response = { statusCode: 0, data: undefined,
          writeHead(status) { this.statusCode = status; },
          end(data) { this.data = JSON.parse(data); },
        };
        await space.handle({ url: '/api/' + path }, response, { path: '/api/' + path, method, key: 'account-session', body });
        return response.data;
      },
      async close() { accounts.delete(space); await space.close(); },
    };
  }
  t.after(async () => {
    await Promise.all([...accounts].map(space => space.close()));
    rmSync(base, { recursive: true, force: true });
  });
  return { open, calls, setModel(value) { model = value; }, setProviderId(value) { providerId = value; },
    setContextPolicy(value) { contextPolicy = value; },
    async call(index) {
      while (!calls[index]) await new Promise(resolve => waiters.push(resolve));
      return calls[index];
    },
  };
}

const send = (account, prompt, extra = {}) => account.request('send', { requestId: randomUUID(), prompt, ...extra });
const patch = (account, body) => account.request('preferences', body, 'PATCH');
const policy = value => ({ effort: value.effort, fastMode: value.fastMode });

test('managed no-compaction policy and rollover history survive snapshots without accepting member overrides', async t => {
  const f = fixture(t);
  const managed = { mode: 'rollover', contextWindow: 128000 };
  f.setContextPolicy(managed);
  const alice = f.open('rollover-member');
  for (const override of [{ contextPolicy: { mode: 'compact' } }, { contextPolicies: [] }]) {
    await assert.rejects(send(alice, 'override', override), { status: 403 });
  }
  await assert.rejects(send(alice, 'compact anyway', { compactFirst: true }), { status: 409 });
  const { id } = await send(alice, 'continue the authorized task');
  const task = await f.call(0);
  assert.deepEqual(task.turn.provider.contextPolicy, managed);
  task.turn.onEvent({ type: 'thread', threadId: 'old-thread' });
  task.turn.onEvent({ type: 'rollover', reason: '正在保留进度接续新会话' });
  task.turn.onEvent({ type: 'thread', threadId: 'new-thread' });
  task.turn.onEvent({ type: 'rolledOver' });
  task.turn.onEvent({ type: 'details', details: { activity: [{ seq: 1, kind: 'command', status: 'completed' }] } });
  f.setContextPolicy({ mode: 'compact', contextWindow: null });
  const current = await alice.request('chats/' + id);
  assert.deepEqual(current.chat.contextPolicy, managed, 'a running task keeps its selected policy');
  assert.equal(current.chat.canCompact, false);
  assert.deepEqual(current.messages.at(-1).details.contextPolicy, managed);
  assert.equal(current.messages.at(-1).details.rollovers.length, 1);
  assert.ok(current.messages.at(-1).details.rollovers[0].endedAt);
  assert.equal(current.messages.at(-1).details.activity[0].status, 'completed');
  await alice.request('chats/' + id + '/stop', {});
  assert.deepEqual((await alice.request('chats/' + id)).messages.at(-1).details.contextPolicy, managed);
});

test('the default two-task limit counts each account independently and releases stopped slots', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const alice = f.open('alice'), bob = f.open('bob');
  const firstRequest = { requestId: randomUUID(), prompt: 'first task' };
  const first = await alice.request('send', firstRequest);
  const second = await send(alice, 'second task');
  const firstCall = await f.call(0), secondCall = await f.call(1);
  await assert.rejects(send(alice, 'over the default limit'), { status: 429 });
  assert.equal((await alice.request('send', firstRequest)).id, first.id);
  assert.equal(f.calls.length, 2, 'retrying an accepted request does not need another slot');

  const independent = await send(bob, 'another account');
  const bobCall = await f.call(2);
  assert.ok(independent.id);
  assert.equal(firstCall.turn.signal.aborted, false);
  assert.equal(secondCall.turn.signal.aborted, false);
  await alice.request('chats/' + first.id + '/stop', {});
  assert.equal(firstCall.turn.signal.aborted, true);
  await send(alice, 'reuse the stopped slot');
  await f.call(3);
  await assert.rejects(send(alice, 'still limited to two'), { status: 429 });
  assert.equal((await alice.request('chats/' + second.id)).chat.running, true);
  assert.equal(bobCall.turn.signal.aborted, false);
});

test('live task-limit changes preserve active tasks, same-chat queues and interrupts', { timeout: 5000 }, async t => {
  const f = fixture(t);
  let limit = 2;
  const alice = f.open('alice', { taskLimit: () => limit });
  const first = await send(alice, 'first task');
  const second = await send(alice, 'second task');
  const firstCall = await f.call(0), secondCall = await f.call(1);
  await assert.rejects(send(alice, 'third before raising the limit'), { status: 429 });
  limit = 3;
  const third = await send(alice, 'third after raising the limit');
  const thirdCall = await f.call(2);
  await assert.rejects(send(alice, 'fourth at the raised limit'), { status: 429 });
  limit = 1;
  for (const [chat, call] of [[first, firstCall], [second, secondCall], [third, thirdCall]]) {
    assert.equal((await alice.request('chats/' + chat.id)).chat.running, true);
    assert.equal(call.turn.signal.aborted, false, 'lowering a limit does not cancel active tasks');
  }
  await assert.rejects(send(alice, 'new task after lowering the limit'), { status: 429 });

  const queuedRequest = { requestId: randomUUID(), prompt: 'same-chat follow-up', chatId: first.id, followUp: 'queue' };
  assert.deepEqual(await alice.request('send', queuedRequest), { id: first.id, queued: true });
  assert.deepEqual(await alice.request('send', queuedRequest), { id: first.id, queued: true });
  assert.equal((await alice.request('chats/' + first.id)).chat.queue.length, 1);
  firstCall.complete();
  const queued = await f.call(3);
  assert.equal(queued.turn.prompt, queuedRequest.prompt);
  assert.equal(f.calls.length, 4, 'a duplicate queued request starts only once');
  assert.equal((await send(alice, 'interrupt the same chat', { chatId: first.id, followUp: 'interrupt' })).queued, true);
  const interrupted = await f.call(4);
  assert.equal(queued.turn.signal.aborted, true);
  assert.equal(interrupted.turn.prompt, 'interrupt the same chat');
  assert.equal(secondCall.turn.signal.aborted, false);
  assert.equal(thirdCall.turn.signal.aborted, false);
  await assert.rejects(send(alice, 'interrupts do not create an extra slot'), { status: 429 });

  secondCall.complete();
  thirdCall.complete();
  await new Promise(setImmediate);
  await assert.rejects(send(alice, 'one active task still reaches the lower limit'), { status: 429 });
  await alice.request('chats/' + first.id + '/stop', {});
  const afterStop = await send(alice, 'start after all previous tasks stop');
  const failed = await f.call(5);
  failed.fail(new Error('offline task failure'));
  await new Promise(setImmediate);
  assert.equal((await alice.request('chats/' + afterStop.id)).messages.at(-1).status, 'error');
  await send(alice, 'an error also releases its slot');
  await f.call(6);
});

test('a late stop or interrupt cannot cancel the next reply or drop its queue', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const alice = f.open('alice');
  const { id } = await send(alice, 'original task');
  const path = 'chats/' + id;
  const first = await f.call(0);
  const original = (await alice.request(path)).messages.at(-1).id;
  await send(alice, 'next task', { chatId: id, followUp: 'queue' });
  await send(alice, 'still queued', { chatId: id, followUp: 'queue' });
  first.complete();
  const next = await f.call(1);
  const current = (await alice.request(path)).messages.at(-1).id;
  const interrupt = { requestId: randomUUID(), prompt: 'new direction', chatId: id, followUp: 'interrupt' };
  await assert.rejects(alice.request(path + '/stop', { messageId: original }), { status: 409 });
  await assert.rejects(alice.request('send', { ...interrupt, expectedMessageId: original }), { status: 409 });
  assert.equal(next.turn.signal.aborted, false);
  assert.equal((await alice.request(path)).chat.queue.length, 1);
  const accepted = { ...interrupt, expectedMessageId: current };
  await alice.request('send', accepted);
  const replacement = await f.call(2);
  assert.equal(next.turn.signal.aborted, true);
  assert.equal((await alice.request('send', accepted)).id, id, 'a retried request stays idempotent');
  assert.equal(replacement.turn.signal.aborted, false);
  const messageId = (await alice.request(path)).messages.at(-1).id;
  await alice.request(path + '/stop', { messageId });
  assert.equal(replacement.turn.signal.aborted, true);
  assert.equal((await alice.request(path)).chat.running, false);
});

test('task concurrency cannot be overridden through personal preferences or send requests', async t => {
  const f = fixture(t);
  for (const admin of [false, true]) {
    const account = f.open(admin ? 'owner' : 'member', { admin });
    for (const override of [{ maxConcurrentTasks: 20 }, { max_concurrent_tasks: 20 },
      { taskPolicy: { maxConcurrentTasks: 20 } }]) {
      await assert.rejects(send(account, 'override the managed limit', override), { status: 403 });
      await assert.rejects(patch(account, override), { status: 400 });
    }
  }
  assert.equal(f.calls.length, 0);
});

test('legacy policy seeds an account once and members independently persist effort and speed', { timeout: 3000 }, async t => {
  const f = fixture(t);
  const legacy = { effort: 'xhigh', fastMode: true };
  const alice = f.open('alice', { initialPolicy: legacy });
  const bob = f.open('bob', { initialPolicy: legacy });
  const admin = f.open('admin', { initialPolicy: legacy, admin: true });
  assert.deepEqual(policy(await alice.request('preferences')), legacy);
  const updated = await patch(alice, { effort: 'ultra', fastMode: false, instructions: 'alice only' });
  assert.deepEqual(policy(updated), { effort: 'ultra', fastMode: false });
  assert.equal(updated.modelManaged, true);
  await patch(admin, { effort: 'low', fastMode: false });
  assert.deepEqual(policy(await bob.request('preferences')), legacy);
  assert.deepEqual(policy(await alice.request('preferences')), { effort: 'ultra', fastMode: false });
  assert.equal((await bob.request('preferences')).instructions, '');
  await alice.close();
  const reopened = f.open('alice', { initialPolicy: { effort: 'high', fastMode: true } });
  assert.deepEqual(policy(await reopened.request('preferences')), { effort: 'ultra', fastMode: false });
  assert.equal((await reopened.request('preferences')).instructions, 'alice only');
});

test('valid personal settings survive migration while an unconfigured account gets defaults', { timeout: 3000 }, async t => {
  const f = fixture(t);
  const alice = f.open('alice', { initialPolicy: { effort: 'ultra', fastMode: true },
    saved: { effort: 'low', fastMode: false, readOnly: true, instructions: 'saved instruction' } });
  assert.deepEqual(policy(await alice.request('preferences')), { effort: 'low', fastMode: false });
  assert.equal((await alice.request('preferences')).readOnly, true);
  const fresh = f.open('fresh');
  assert.deepEqual(policy(await fresh.request('preferences')), { effort: 'medium', fastMode: false });
});

test('queued turns retain effort, mode and compaction policy while resolving the latest administrator model', { timeout: 3000 }, async t => {
  const f = fixture(t);
  const alice = f.open('alice');
  await patch(alice, { effort: 'high', fastMode: true });
  const first = await send(alice, 'first', { mode: 'goal' });
  const started = await f.call(0);
  assert.equal(started.turn.effort, 'high');
  assert.equal(started.turn.fastMode, true);
  assert.equal(started.turn.autoCompact, 'adaptive');
  assert.equal(started.turn.mode, 'goal');
  assert.equal(started.turn.provider.model, 'administrator-model-one');
  await patch(alice, { autoCompact: 'early' });
  const queued = await send(alice, 'queued', { chatId: first.id, followUp: 'queue', effort: 'ultra', fastMode: false, mode: 'team' });
  assert.equal(queued.queued, true);
  await patch(alice, { effort: 'low', fastMode: true, autoCompact: 'standard' });
  f.setModel('administrator-model-two');
  started.complete();
  const next = await f.call(1);
  assert.equal(next.turn.effort, 'ultra');
  assert.equal(next.turn.fastMode, false);
  assert.equal(next.turn.autoCompact, 'early');
  assert.equal(next.turn.mode, 'team');
  assert.equal(next.turn.provider.model, 'administrator-model-two');
  assert.deepEqual(policy(next.turn.provider.policy), { effort: 'ultra', fastMode: false });
  next.complete();
  await new Promise(setImmediate);
  await alice.close();
  const reopened = f.open('alice');
  const history = await reopened.request('chats/' + first.id);
  const replies = history.messages.filter(message => message.role === 'assistant');
  assert.equal(replies.length, 2);
  assert.ok(replies.every(reply => reply.status === 'done'));
  assert.equal(replies[0].model, 'administrator-model-one');
  assert.equal(replies[1].model, 'administrator-model-two');
  assert.deepEqual(replies[1].details.policy, { effort: 'ultra', fastMode: false });
  assert.deepEqual(policy(await reopened.request('preferences')), { effort: 'low', fastMode: true });
  assert.equal((await reopened.request('preferences')).autoCompact, 'standard');
});

test('live progress and progress requests are scoped to one running reply', { timeout: 3000 }, async t => {
  const f = fixture(t);
  const alice = f.open('alice'), bob = f.open('bob');
  const chat = await send(alice, 'long task');
  const { turn } = await f.call(0);
  const path = 'chats/' + chat.id;
  const progress = async () => (await alice.request(path + '/progress')).message;
  const ask = messageId => alice.request(path + '/ask', { messageId });
  const { id, live } = await progress();
  assert.equal(live.id, id);
  assert.equal(live.canAsk, false);
  assert.ok(live.elapsedMs >= 0 && live.idleMs >= 0 && live.phaseMs >= 0);
  await assert.rejects(ask(id), { status: 409 });

  turn.onEvent({ type: 'compaction', reason: 'large context' });
  turn.onEvent({ type: 'pulse', source: 'model' });
  assert.equal((await progress()).live.source, 'compact');
  turn.onEvent({ type: 'compacted' });
  turn.onEvent({ type: 'pulse', source: 'tool' });
  const pending = Promise.withResolvers();
  turn.setProgressRequest(() => pending.promise);
  const rejected = ask(id);
  await assert.rejects(ask(id), { status: 429 });
  pending.resolve(false);
  await assert.rejects(rejected, { status: 409 });
  assert.equal((await progress()).live.canAsk, true, 'a rejected request does not consume the cooldown');
  const request = t.mock.fn(async () => true);
  turn.setProgressRequest(request);
  const active = (await alice.request(path)).messages.at(-1);
  assert.equal(active.live.source, 'tool');
  assert.equal(active.live.canAsk, true);
  await assert.rejects(bob.request(path + '/ask', { messageId: id }), { status: 404 });
  await assert.rejects(ask(randomUUID()), { status: 409 });
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(await ask(id), { ok: true });
  assert.equal((await progress()).live.canAsk, false);
  await assert.rejects(ask(id), { status: 429 });

  await alice.request(path + '/stop', {});
  const stopped = await progress();
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.live, undefined);
  assert.equal(stopped.details.lastProgress.source, 'tool');
  await assert.rejects(ask(id), { status: 409 });
  assert.equal(request.mock.callCount(), 1);
});

test('manual recovery only continues the latest stopped reply with its original mode', async t => {
  const f = fixture(t);
  const alice = f.open('alice');
  const { id } = await send(alice, 'inspect', { mode: 'plan' });
  const { turn } = await f.call(0);
  turn.onEvent({type:'thread',threadId:'original'});
  const path = 'chats/' + id;
  await alice.request(path+'/stop', {});
  const resumeFrom = (await alice.request(path)).messages.at(-1).id;
  const next = { chatId:id, mode:'plan', resumeFrom, compactFirst:true };
  await assert.rejects(send(alice, 'continue', {...next, mode:'default'}), {status:409});
  await send(alice, 'continue', next);
  const resumed = await f.call(1);
  assert.equal(resumed.turn.readOnly, true);
  assert.equal(resumed.turn.compactFirst, true);
  assert.equal(resumed.turn.threadId, 'original');
  await assert.rejects(send(alice, 'continue', {...next, followUp:'interrupt'}), {status:409});
  assert.equal(resumed.turn.signal.aborted, false);
});

test('a provider refusing a compacted session permits one confirmed handoff with only scoped recent text', async t => {
  const f = fixture(t);
  const alice = f.open('alice');
  const { id } = await send(alice, 'original user task');
  const first = await f.call(0);
  first.turn.onEvent({type:'thread',threadId:'refused-thread'});
  first.turn.onEvent({type:'calls',calls:{count:100}});
  first.fail(Object.assign(new Error('会话上限。'),{sessionTurnLimitExceeded:true}));
  await new Promise(setImmediate);
  const previous = (await alice.request('chats/'+id)).messages.at(-1);
  assert.equal(previous.details.sessionLimitReached,true);
  const next = {chatId:id, newSession:true, resumeFrom:previous.id};
  await assert.rejects(send(alice,'resume',{...next, compactFirst:true}),{status:400});
  await send(alice, 'resume', next);
  const resumed = await f.call(1);
  assert.equal(resumed.turn.threadId,null);
  assert.equal(resumed.turn.contextCalls,undefined);
  assert.deepEqual(resumed.turn.messages,[{role:'user',text:'original user task'}]);
  await assert.rejects(send(alice,'resume',next),{status:409});
  resumed.complete();
});

test('a failed compression permits a confirmed scoped handoff without retrying the broken thread', async t => {
  const f = fixture(t);
  const alice = f.open('alice'), bob = f.open('bob');
  const { id } = await send(alice, 'keep the completed work');
  const first = await f.call(0);
  first.turn.onEvent({ type: 'thread', threadId: 'failed-compact-thread' });
  first.turn.onEvent({ type: 'compaction', reason: '正在按要求整理上下文' });
  first.fail(Object.assign(new Error('上下文压缩失败。'), { compactionFailure: true }));
  await new Promise(setImmediate);
  const previous = (await alice.request('chats/' + id)).messages.at(-1);
  assert.equal(previous.details.compactionFailed, true);
  assert.equal(previous.details.sessionLimitReached, undefined);
  assert.equal(previous.details.compactions.at(-1).error, '上下文压缩失败。');
  assert.equal(previous.details.compactions.at(-1).failureCode, 'upstream_error');
  assert.ok(previous.details.compactions.at(-1).failedAt);
  const next = { chatId: id, newSession: true, resumeFrom: previous.id };
  await assert.rejects(send(bob, 'resume', next), { status: 409 });
  await assert.rejects(send(alice, 'resume', { ...next, compactFirst: true }), { status: 400 });
  await send(alice, 'resume', next);
  const resumed = await f.call(1);
  assert.equal(resumed.turn.threadId, null);
  assert.equal(resumed.turn.compactFirst, false);
  assert.equal(resumed.turn.contextUsage, undefined);
  assert.equal(resumed.turn.provider.model, 'administrator-model-one');
  assert.deepEqual(resumed.turn.messages, [{ role: 'user', text: 'keep the completed work' }]);
  await assert.rejects(send(alice, 'resume', next), { status: 409 });
  resumed.complete();
});

test('compaction retries retain their phase and store a typed timeout without exposing upstream data', async t => {
  const f = fixture(t);
  const alice = f.open('alice');
  const { id } = await send(alice, 'keep the completed work');
  const first = await f.call(0);
  first.turn.onEvent({ type: 'thread', threadId: 'timed-out-compact-thread' });
  first.turn.onEvent({ type: 'compaction', reason: '正在按要求整理上下文' });
  first.turn.onEvent({ type: 'status', text: '上游暂时不可用，正在进行第二次尝试，共三次' });
  first.fail(Object.assign(new Error('上下文摘要等待超时，已保留任务进度。'), {
    compactionFailure: true, compactionTimeout: true, upstreamRetryExhausted: true,
    privateUpstreamDetail: 'private-upstream-content',
  }));
  await new Promise(setImmediate);
  const previous = (await alice.request('chats/' + id)).messages.at(-1);
  assert.equal(previous.details.compactionFailed, true);
  assert.equal(previous.details.lastProgress.source, 'compact');
  assert.equal(previous.details.compactions.at(-1).failureCode, 'timeout');
  assert.match(previous.details.compactions.at(-1).error, /上下文摘要等待超时/);
  assert.doesNotMatch(JSON.stringify(previous), /private-upstream-content/);
});

test('an ordinary failure cannot enable a handoff using request body flags', async t => {
  const f = fixture(t);
  const alice = f.open('alice');
  await patch(alice, { readOnly: true });
  const { id } = await send(alice, 'original request');
  const first = await f.call(0);
  first.turn.onEvent({ type: 'thread', threadId: 'ordinary-thread' });
  first.fail(new Error('普通错误。'));
  await new Promise(setImmediate);
  const previous = (await alice.request('chats/' + id)).messages.at(-1);
  await assert.rejects(send(alice, 'resume', { chatId: id, newSession: true,
    resumeFrom: previous.id, compactionFailed: true }), { status: 409 });
  await send(alice, 'continue after the earlier failure', { chatId: id });
  const resumed = await f.call(1);
  assert.equal(resumed.turn.threadId, null);
  assert.equal(resumed.turn.readOnly, true);
  assert.deepEqual(resumed.turn.messages, [{ role: 'user', text: 'original request' }],
    'legacy error text is not part of the clean handoff');
  resumed.complete();
});

test('a failed upstream turn keeps the partial reply and restarts without its tool history', async t => {
  const f = fixture(t);
  const alice = f.open('failed-turn');
  const { id } = await send(alice, 'Inspect the existing work.', { mode: 'plan' });
  const task = await f.call(0);
  task.turn.onEvent({ type: 'thread', threadId: 'old-cli-thread' });
  task.turn.onEvent({ type: 'calls', calls: { count: 99 } });
  task.turn.onEvent({ type: 'delta', text: 'The first verification passed.' });
  task.turn.onEvent({ type: 'details', details: {
    usage: { used: 123, limit: 500 },
    activity: [
      { kind: 'command', status: 'completed', output: 'tool-output-sentinel', command: 'command-sentinel' },
      { kind: 'agent', status: 'interrupted', text: 'agent-log-sentinel' },
    ],
    changes: [
      { path: 'src/result.js', diff: 'diff-sentinel' },
      { path: 'api-key.txt', diff: 'hidden-diff' },
    ],
  } });
  await send(alice, 'queued work', { chatId: id, followUp: 'queue' });
  task.fail(upstreamError(400, { error: { code: 'upstream_error',
    message: 'Gateway aborted the request.\nTrace 123: <diagnostic>.' } }));
  await new Promise(setImmediate);
  const saved = await alice.request('chats/' + id);
  const previous = saved.messages.at(-1);
  assert.equal(saved.chat.canCompact, false);
  assert.equal(saved.chat.queue.length, 0);
  assert.equal(previous.details.canceledQueue, 1);
  assert.equal(previous.status, 'error');
  assert.equal(previous.text, 'The first verification passed.');
  assert.equal(previous.details.upstreamError.code, 'upstream_error');
  assert.equal(previous.details.upstreamError.message, 'Gateway aborted the request.\nTrace 123: <diagnostic>.');

  await alice.close();
  const reopened = f.open('failed-turn');
  const request = { requestId: randomUUID(), chatId: id, prompt: 'Continue the inspection.',
    mode: 'plan', resumeFrom: previous.id, compactFirst: true };
  await reopened.request('send', request);
  assert.equal((await reopened.request('send', request)).id, id);
  const { turn, fail } = await f.call(1);
  assert.equal(f.calls.length, 2, 'queue cancellation and duplicate retry must not start more runs');
  assert.equal(turn.threadId, null);
  assert.equal(turn.readOnly, true);
  assert.equal(turn.compactFirst, false);
  assert.equal(turn.contextCalls, undefined);
  assert.equal(turn.contextUsage, undefined);
  assert.match(turn.instructions, /已完成的操作不要再执行/);
  assert.deepEqual(turn.messages.slice(0, 2), [
    { role: 'user', text: 'Inspect the existing work.' },
    { role: 'assistant', text: 'The first verification passed.' },
  ]);
  const handoff = turn.messages.at(-1).text;
  assert.match(handoff, /"completed":1.*"interrupted":1.*src\/result.js/);
  assert.doesNotMatch(JSON.stringify(turn.messages), /sentinel|api-key|Gateway aborted|queued work/);
  const db = new DatabaseSync(join(reopened.home, 'state', 'panel.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT threadId FROM chats WHERE id = ?').get(id).threadId, null,
      'a crash before the new thread event must not restore the retired thread');
  } finally { db.close(); }

  fail(upstreamError(503, { error: { code: 'upstream_error', message: 'Another outage.' } }));
  await new Promise(setImmediate);
  await send(reopened, 'Continue again.', { chatId: id, mode: 'plan' });
  const retried = await f.call(2);
  assert.equal(retried.turn.threadId, null);
  assert.equal(retried.turn.readOnly, true);
  assert.equal(retried.turn.messages.at(-1).text, handoff, 'a failed attempt without progress keeps the earlier receipts');
  retried.complete();
});

test('members can override effort per turn but cannot inject models or invalid preferences', { timeout: 3000 }, async t => {
  const f = fixture(t);
  const alice = f.open('alice');
  for (const invalid of [{ effort: 'invalid' }, { fastMode: 'yes' }, { model: 'injected' },
    { effort: 'high', fastMode: true, instructions: null }]) {
    await assert.rejects(patch(alice, invalid), error => error.status === 400);
  }
  assert.deepEqual(policy(await alice.request('preferences')), { effort: 'medium', fastMode: false });
  for (const override of [{ model: 'injected' }, { providerId: 'other' }, { apiKey: 'not-allowed' },
    { baseUrl: 'https://elsewhere.example/v1' }, { protocol: 'chat' }]) {
    await assert.rejects(send(alice, 'blocked', override), error => error.status === 403);
  }
  for (const override of [{ effort: 'invalid' }, { fastMode: 'yes' }, { mode: 'unknown' }]) {
    await assert.rejects(send(alice, 'invalid', override), error => error.status === 400);
  }
  await send(alice, 'allowed', { effort: 'xhigh', fastMode: true, mode: 'plan' });
  const call = await f.call(0);
  assert.equal(call.turn.effort, 'xhigh');
  assert.equal(call.turn.fastMode, true);
  assert.equal(call.turn.mode, 'plan');
  assert.equal(call.turn.readOnly, true);
  assert.equal(call.turn.provider.model, 'administrator-model-one');
  assert.deepEqual(policy(await alice.request('preferences')), { effort: 'medium', fastMode: false });
  call.complete();
  await new Promise(setImmediate);
});

test('permission fields cannot promote a member or replace a server-authenticated session', async t => {
  const f = fixture(t);
  for (const admin of [false, true]) {
    const account = f.open(admin ? 'owner' : 'member', { admin });
    for (const extra of [{ root: true }, { isAdmin: true }, { role: 'admin' }, { uid: 0 },
      { execution: 'root' }, { rootAccess: {} }, { sessionKey: 'forged' }, { adminAuth: 'forged' },
      { adminSocket: '/run/hoshicodex-admin.sock' }, { userId: 'administrator' }]) {
      await assert.rejects(send(account, 'blocked', extra), error => error.status === 403);
    }
  }
  assert.equal(f.calls.length, 0);
});

test('changing between administrator root and sandbox retires the CLI thread but preserves scoped history', async t => {
  const f = fixture(t);
  let root = false;
  const sandbox = { available: true, mode: 'standard' };
  const admin = f.open('owner', { admin: true, runtime: () => root
    ? { available: true, mode: 'admin-root', sandbox, adminRoot: { available: true } } : sandbox });
  const first = await send(admin, 'previous sandbox request');
  const original = await f.call(0);
  original.turn.onEvent({ type: 'thread', threadId: 'sandbox-thread' });
  original.complete();
  await new Promise(setImmediate);
  root = true;
  await send(admin, 'use server root', { chatId: first.id });
  const elevated = await f.call(1);
  assert.equal(elevated.turn.threadId, null);
  assert.match(JSON.stringify(elevated.turn.messages), /previous sandbox request/);
  assert.equal(elevated.turn.sessionKey, 'account-session');
  elevated.turn.onEvent({ type: 'thread', threadId: 'root-thread' });
  elevated.complete();
  await new Promise(setImmediate);
  await send(admin, 'continue root', { chatId: first.id });
  const resumed = await f.call(2);
  assert.equal(resumed.turn.threadId, 'root-thread');
  resumed.complete();
  await new Promise(setImmediate);
  await patch(admin, { readOnly: true });
  assert.equal((await admin.request('preferences')).runtime.mode, 'standard');
  await send(admin, 'inspect only', { chatId: first.id, mode: 'plan' });
  const readonly = await f.call(3);
  assert.equal(readonly.turn.threadId, null);
  assert.equal(readonly.turn.readOnly, true);
  assert.match(JSON.stringify(readonly.turn.messages), /use server root/);
  readonly.complete();
  await new Promise(setImmediate);
  const history = await admin.request('chats/' + first.id);
  assert.equal(history.messages.filter(message => message.role === 'assistant').length, 4);
  assert.doesNotMatch(JSON.stringify(history), /account-session/);
});

test('queued work receives only the latest usage from the same account, model and CLI context', async t => {
  const f = fixture(t);
  const alice = f.open('alice'), bob = f.open('bob');
  const chat = await send(alice, 'first');
  const first = await f.call(0);
  assert.equal(first.turn.contextUsage, undefined);
  first.turn.onEvent({ type: 'thread', threadId: 'alice-thread' });
  await send(alice, 'queued', { chatId: chat.id, followUp: 'queue' });
  first.turn.onEvent({ type: 'details', details: { usage: { used: 90_000, limit: 100_000 } } });
  first.turn.onEvent({ type: 'calls', calls: { count: 75, estimated: false, threshold: 75 } });
  first.complete();
  const queued = await f.call(1);
  assert.equal(queued.turn.threadId, 'alice-thread');
  assert.deepEqual(queued.turn.contextUsage, { used: 90_000, limit: 100_000 });
  assert.equal(queued.turn.contextCalls.count,75);
  queued.turn.onEvent({ type: 'details', details: { usage: { used: 12_000, limit: 100_000 } } });
  queued.complete();
  await new Promise(setImmediate);
  await send(bob, 'independent');
  const independent = await f.call(2);
  assert.equal(independent.turn.contextUsage, undefined);
  independent.complete();
  await new Promise(setImmediate);
  f.setProviderId('different-provider-with-the-same-name');
  await send(alice, 'different provider', { chatId: chat.id });
  const replaced = await f.call(3);
  assert.equal(replaced.turn.contextUsage, undefined);
  replaced.complete();
  await new Promise(setImmediate);
  f.setModel('new-administrator-model');
  await send(alice, 'different model', { chatId: chat.id });
  const changed = await f.call(4);
  assert.equal(changed.turn.contextUsage, undefined);
  changed.complete();
});

test('stopping after compaction and reopening a chat never restores an older full window', async t => {
  const f = fixture(t);
  const alice = f.open('alice');
  const chat = await send(alice, 'fill the context');
  const first = await f.call(0);
  first.turn.onEvent({ type: 'thread', threadId: 'alice-thread' });
  first.turn.onEvent({ type: 'calls', calls: { count: 75, estimated: false, threshold: 75 } });
  first.turn.onEvent({ type: 'details', details: { usage: { used: 90_000, limit: 100_000 } } });
  first.complete();
  await new Promise(setImmediate);
  assert.deepEqual((await alice.request('chats/' + chat.id)).chat.usage, { used: 90_000, limit: 100_000 });
  await send(alice, 'compact then continue', { chatId: chat.id });
  const second = await f.call(1);
  assert.deepEqual(second.turn.contextUsage, { used: 90_000, limit: 100_000 });
  assert.equal(second.turn.contextCalls.count,75);
  second.turn.onEvent({ type: 'calls', calls: { count: 0, estimated: false, threshold: 75 } });
  second.turn.onEvent({ type: 'details', details: {
    activity: [{ seq: 1, kind: 'compact', status: 'completed' }] } });
  await alice.request('chats/' + chat.id + '/stop', {});
  assert.equal((await alice.request('chats/' + chat.id)).chat.usage, null);
  await alice.close();
  const reopened = f.open('alice');
  const saved = await reopened.request('chats/' + chat.id);
  assert.equal(saved.chat.usage, null);
  assert.deepEqual(saved.messages.find(message => message.role === 'assistant').details.usage,
    { used: 90_000, limit: 100_000 }, 'historical usage remains available on its original message');
  await send(reopened, 'continue existing work', { chatId: chat.id });
  const third = await f.call(2);
  assert.equal(third.turn.threadId, 'alice-thread');
  assert.equal(third.turn.contextCalls.count,0);
  assert.equal(third.turn.contextUsage, undefined);
  third.complete();
});
