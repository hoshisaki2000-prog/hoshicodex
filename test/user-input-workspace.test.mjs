import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ApiError } from '../http.mjs';
import { createWorkspace } from '../workspace.mjs';

const questions = [
  { id: 'direction', header: '工作方向', question: '先处理哪一项？', isOther: true, isSecret: false,
    options: [{ label: '修复错误', description: '先解决已复现的问题。' },
      { label: '优化界面', description: '先改善当前页面体验。' }] },
  { id: 'detail', header: '补充信息', question: '补充需要传给模型的信息。', isOther: true, isSecret: true, options: [] },
];
const validAnswers = () => ({ direction: { answers: ['修复错误'] }, detail: { answers: ['private-answer-only'] } });

class Response extends EventEmitter {
  packets = [];
  writableEnded = false;
  destroyed = false;
  writableLength = 0;
  writeHead(statusCode) { this.statusCode = statusCode; }
  write(packet) { this.packets.push(packet); return true; }
  end(packet) {
    if (packet) this.packets.push(packet);
    this.writableEnded = true;
    this.emit('close');
  }
  destroy() { this.destroyed = true; this.emit('close'); }
  message() {
    const packet = this.packets.findLast(value => value.startsWith('data: '));
    return packet && JSON.parse(packet.slice(6)).message;
  }
}

async function eventually(check, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('task did not reach the expected input state');
}

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'hoshicodex-user-input-'));
  const active = new Set();
  const provider = { id: 'managed-provider', name: 'Managed provider', model: 'managed-model', isCurrent: () => true };
  function open(name, { inputQuestions = questions, runText } = {}) {
    const home = join(base, name);
    const calls = [];
    let progressCalls = 0;
    let space;
    const options = { home, providers: { configured: () => false, current: () => provider },
      ApiError, authenticated: () => true, updates: { locked: () => false },
      origin: 'https://panel.example', runtime: () => ({ available: true, mode: 'standard' }),
      async runTask(turn) {
        if (runText) {
          calls.push({ turn });
          return runText(turn, calls.length);
        }
        const pending = Promise.withResolvers();
        const request = { requestId: randomUUID(), questions: inputQuestions, respond(answers) {
          if (call.answered || turn.signal.aborted) return false;
          call.answered = true;
          call.answers = answers;
          turn.setUserInputRequest(null);
          turn.onEvent({ type: 'userInput', request: null });
          pending.resolve();
          return true;
        } };
        const call = { turn, request, answered: false, answers: undefined };
        calls.push(call);
        const abort = () => pending.reject(new DOMException('stopped', 'AbortError'));
        turn.signal.addEventListener('abort', abort, { once: true });
        turn.onEvent({ type: 'thread', threadId: 'offline-thread-' + calls.length });
        turn.setUserInputRequest(request);
        turn.onEvent({ type: 'userInput', request: { requestId: request.requestId, questions: inputQuestions } });
        // The API must guard its own state, including a stale progress callback.
        turn.setProgressRequest(() => { progressCalls++; return true; });
        try {
          await pending.promise;
          turn.onEvent({ type: 'delta', text: 'Continued the original task after the answer.' });
        } finally {
          turn.signal.removeEventListener('abort', abort);
          turn.setUserInputRequest(null);
          turn.onEvent({ type: 'userInput', request: null });
          // Codex finalizes interrupted tool activity after the abort signal.
          if (turn.signal.aborted) turn.onEvent({ type: 'details', details: { steps: [] } });
        }
      },
    };
    function create() { space = createWorkspace(options); active.add(space); }
    create();
    return { home, calls, get progressCalls() { return progressCalls; },
      get space() { return space; },
      async request(path, body, method = body === undefined ? 'GET' : 'POST', response) {
        const res = response || { writeHead(statusCode) { this.statusCode = statusCode; },
          end(value) { this.data = JSON.parse(value); } };
        await space.handle({ url: '/api/' + path }, res,
          { path: '/api/' + path, method, key: 'test-session-' + name, body });
        return res.data;
      },
      async send() {
        const chat = await this.request('send', { requestId: randomUUID(), prompt: 'Help with the existing project.' });
        const state = await this.request('chats/' + chat.id);
        return { chatId: chat.id, messageId: state.messages.at(-1).id,
          requestId: calls.at(-1).request.requestId };
      },
      async restart(afterClose = () => {}) {
        active.delete(space);
        await space.close();
        afterClose();
        create();
      },
    };
  }
  t.after(async () => {
    await Promise.all([...active].map(space => space.close()));
    rmSync(base, { recursive: true, force: true });
  });
  return { open };
}

const answerBody = (task, answers = validAnswers()) => ({ messageId: task.messageId, requestId: task.requestId, answers });
const answerPath = task => 'chats/' + task.chatId + '/answer';
const fails = (promise, status) => assert.rejects(promise, error => error instanceof ApiError && error.status === status);

test('a finished plain-text question persists a scoped card and sends one explicit follow-up', async t => {
  const first = Promise.withResolvers();
  const account = fixture(t).open('alice', { async runText(turn, round) {
    if (round === 1) {
      turn.onEvent({ type: 'delta', text: '本轮按哪个范围继续安卓重写？\n\n- 接入 CMake 主构建\n- 同时验证任务协议\n- 优先补齐数据层' });
      await first.promise;
    } else turn.onEvent({ type: 'delta', text: '收到选择。' });
  } });
  const { id } = await account.request('send', { requestId: randomUUID(), prompt: '先让我选择范围。' });
  const path = 'chats/' + id;
  assert.equal((await account.request(path)).messages.at(-1).details.followUpChoice, undefined);
  assert.equal((await account.request('send', { chatId:id, requestId:randomUUID(),
    prompt:'先排队的消息', followUp:'queue' })).queued, true);
  first.resolve();
  await eventually(async () => !(await account.request(path)).chat.running);
  const preview = (await account.request(path)).messages.at(-1);
  assert.equal(preview.status, 'done');
  assert.equal(preview.details.canceledQueue, 1);
  assert.equal(account.calls.length, 1, 'a queued message is not an explicit answer');
  await account.restart();
  const old = (await account.request(path)).messages.at(-1);
  const choice = old.details.followUpChoice;
  assert.equal(choice.requestId, old.id);
  const question = choice.questions[0];
  assert.equal(question.options.length, 3);
  assert.equal(question.isSecret, false);
  const body = { chatId: id, requestId: randomUUID(), answerFrom: {
    messageId: old.id, requestId: choice.requestId, answers: { [question.id]: { answers: ['同时验证任务协议'] } },
  } };
  await fails(account.request(path + '/answer', body.answerFrom), 409);
  await fails(account.request('send', { ...body, answerFrom: { ...body.answerFrom, answers: {} } }), 400);
  assert.equal((await account.request('send', body)).id, id);
  assert.equal((await account.request('send', body)).id, id, 'retrying after a network loss is idempotent');
  await fails(account.request('send', { ...body, requestId: randomUUID() }), 409);
  const result = await account.request(path);
  assert.equal(account.calls.length, 2);
  assert.match(account.calls[1].turn.prompt, /本轮按哪个范围继续安卓重写？\n同时验证任务协议/);
  assert.equal(result.messages.length, 4);
});

test('new options for an answered question keep a follow-up card and pause the message queue', async t => {
  const first = Promise.withResolvers();
  const question = '接下来选择哪个部署环境？';
  const account = fixture(t).open('alice', { async runText(turn, round) {
    if (round === 1) {
      turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request', questions: [{
        id: 'environment', header: '环境', question, isOther: true, isSecret: false,
        options: [{ label: '测试环境', description: '' }, { label: '预发布环境', description: '' }],
      }] } });
      turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
      await first.promise;
      turn.onEvent({ type: 'delta', text: question + '\n\n- 预发布环境\n- 正式环境' });
    } else turn.onEvent({ type: 'delta', text: '已按明确选择继续。' });
  } });
  const { id } = await account.request('send', { requestId: randomUUID(), prompt: '逐步验证部署。' });
  const path = 'chats/' + id;
  await account.request('send', { chatId: id, requestId: randomUUID(), prompt: '排队的后续任务', followUp: 'queue' });
  first.resolve();
  await eventually(async () => !(await account.request(path)).chat.running);
  const message = (await account.request(path)).messages.at(-1);
  assert.equal(account.calls.length, 1, 'an earlier answer cannot authorize different deployment choices');
  assert.equal(message.details.canceledQueue, 1);
  assert.deepEqual(message.details.followUpChoice.questions[0].options.map(option => option.label), ['预发布环境', '正式环境']);
  const choice = message.details.followUpChoice;
  await account.request('send', { chatId: id, requestId: randomUUID(), answerFrom: {
    messageId: message.id, requestId: choice.requestId,
    answers: { [choice.questions[0].id]: { answers: ['预发布环境'] } },
  } });
  await eventually(async () => !(await account.request(path)).chat.running);
  assert.equal(account.calls.length, 2);
  assert.match(account.calls[1].turn.prompt, /接下来选择哪个部署环境？\n预发布环境/);
});

for (const scenario of ['retained', 'append', 'cumulative replace', 'rewritten replace', 'native only']) {
  test('an answered question ' + scenario + ' only retires its prior visible occurrence', async t => {
    const first = Promise.withResolvers();
    const question = '接下来选择哪个部署环境？';
    const repeated = question + '\n\n- 测试环境\n- 预发布环境';
    const initial = '先确认工作范围。\n\n' + repeated;
    const account = fixture(t).open('alice', { async runText(turn, round) {
      if (round !== 1) return turn.onEvent({ type: 'delta', text: '已处理排队消息。' });
      if (scenario !== 'native only') turn.onEvent({ type: 'delta', text: initial });
      turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request', questions: [{
        id: 'environment', header: '环境', question, isOther: true, isSecret: false,
        options: [{ label: '测试环境', description: '' }, { label: '预发布环境', description: '' }],
      }] } });
      turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
      await first.promise;
      const progress = '\n\n已完成第一步检查。';
      if (scenario === 'retained') turn.onEvent({ type: 'delta', text: progress });
      else if (scenario === 'cumulative replace') turn.onEvent({ type: 'delta', replace: true,
        text: initial + progress + '\n\n' + repeated });
      else if (scenario === 'rewritten replace') turn.onEvent({ type: 'delta', replace: true,
        text: '现在需要重新确认。\n\n' + repeated });
      else turn.onEvent({ type: 'delta', text: progress + '\n\n' + repeated });
    } });
    const { id } = await account.request('send', { requestId: randomUUID(), prompt: '逐步验证部署。' });
    const path = 'chats/' + id;
    await account.request('send', { chatId: id, requestId: randomUUID(), prompt: '排队的后续任务', followUp: 'queue' });
    first.resolve();
    await eventually(async () => !(await account.request(path)).chat.running);
    const message = (await account.request(path)).messages[1];
    if (scenario === 'retained') {
      assert.equal(account.calls.length, 2, 'the answered historical question does not block the queue');
      assert.equal(message.details.followUpChoice, undefined);
      assert.equal(message.details.canceledQueue, undefined);
    } else {
      assert.equal(account.calls.length, 1, 'a repeated question needs a new explicit answer');
      assert.equal(message.details.canceledQueue, 1);
      assert.equal(message.details.followUpChoice.questions[0].question, question);
      assert.deepEqual(message.details.followUpChoice.questions[0].options.map(option => option.label), ['测试环境', '预发布环境']);
    }
  });
}

test('persistent mode does not run queued messages after an unanswered native prompt is retired', async t => {
  const first = Promise.withResolvers();
  const account = fixture(t).open('alice', { async runText(turn, round) {
    assert.equal(round, 1, 'queued instructions must wait for an answer to the outstanding question');
    turn.onEvent({ type: 'userInput', request: { requestId: 'retired-request', questions } });
    await first.promise;
    turn.onEvent({ type: 'userInput', request: null });
    const marker = turn.instructions.match(/\[\[HC-[a-f0-9]+:/)[0];
    turn.onEvent({ type: 'delta', text: '需要你的确认，回复后继续。\n' + marker + 'continue]]' });
  } });
  const { id } = await account.request('send', { requestId: randomUUID(), prompt: '持续改进当前产品。', mode: 'persistent' });
  const path = 'chats/' + id;
  await account.request('send', { chatId: id, requestId: randomUUID(), prompt: '排队的后续任务', followUp: 'queue' });
  first.resolve();
  await eventually(async () => !(await account.request(path)).chat.running);
  const message = (await account.request(path)).messages.at(-1);
  assert.equal(account.calls.length, 1);
  assert.equal(message.details.persistence.state, 'blocked');
  assert.equal(message.details.persistence.awaitingAnswer, true);
  assert.equal(message.details.canceledQueue, 1);
  await account.restart();
  assert.equal((await account.request(path)).messages.at(-1).details.persistence.awaitingAnswer, true);
});

test('persistent mode still hands off to queued messages when no question needs an answer', async t => {
  const first = Promise.withResolvers();
  const account = fixture(t).open('alice', { async runText(turn, round) {
    if (round === 1) {
      await first.promise;
      const marker = turn.instructions.match(/\[\[HC-[a-f0-9]+:/)[0];
      turn.onEvent({ type: 'delta', text: '已完成第一步。\n' + marker + 'continue]]' });
    } else turn.onEvent({ type: 'delta', text: '已处理新的用户消息。' });
  } });
  const { id } = await account.request('send', { requestId: randomUUID(), prompt: '持续改进当前产品。', mode: 'persistent' });
  const path = 'chats/' + id;
  await account.request('send', { chatId: id, requestId: randomUUID(), prompt: '先处理这条新消息', followUp: 'queue' });
  first.resolve();
  await eventually(async () => !(await account.request(path)).chat.running, 250);
  const messages = (await account.request(path)).messages;
  assert.equal(account.calls.length, 2);
  assert.equal(account.calls[1].turn.prompt, '先处理这条新消息');
  assert.equal(messages[1].details.persistence.state, 'blocked');
  assert.equal(messages[1].details.persistence.awaitingAnswer, undefined);
  assert.equal(messages[1].details.canceledQueue, undefined);
  assert.equal(messages.at(-1).status, 'done');
});

test('an input request survives history, progress and SSE reloads until a single answer continues the same task',
  { timeout: 5000 }, async t => {
    const account = fixture(t).open('alice');
    const task = await account.send();
    let state = await account.request('chats/' + task.chatId);
    assert.equal(state.chat.running, true);
    assert.equal(state.chat.pendingInput, task.requestId);
    const listed = (await account.request('chats')).chats.find(chat => chat.id === task.chatId);
    assert.equal(listed.pendingInput, task.requestId);
    assert.doesNotMatch(JSON.stringify(listed), /工作方向|修复错误|补充信息|private-answer-only/);
    assert.equal(state.messages.at(-1).details.userInput.requestId, task.requestId);
    assert.deepEqual(state.messages.at(-1).details.userInput.questions, questions);
    assert.equal(state.messages.at(-1).live.source, 'input');
    assert.equal(state.messages.at(-1).live.canAsk, false);
    await fails(account.request('chats/' + task.chatId + '/ask', { messageId: task.messageId }), 409);
    assert.equal(account.progressCalls, 0);

    account.calls[0].turn.onEvent({ type: 'details', details: { activity: [{ seq: 1, kind: 'command', status: 'completed' }] } });
    account.calls[0].turn.onEvent({ type: 'pulse', source: 'model' });
    for (const event of [
      { type: 'delta', text: 'Progress already preserved.\n\n' },
      { type: 'status', text: '准备接续任务' },
      { type: 'thread', threadId: 'offline-thread-1' },
    ]) {
      account.calls[0].turn.onEvent(event);
      const current = (await account.request('chats/' + task.chatId + '/progress')).message;
      assert.equal(current.live.source, 'input', event.type + ' must not hide the pending question');
      assert.equal(current.activity, '等待你选择后继续', event.type + ' must preserve the waiting label');
      assert.equal(current.details.userInput.requestId, task.requestId);
    }
    const progress = await account.request('chats/' + task.chatId + '/progress');
    assert.equal(progress.message.details.userInput.requestId, task.requestId);
    assert.equal(progress.message.live.source, 'input');
    const observer = new Response();
    await account.request('chats/' + task.chatId + '/stream', undefined, 'GET', observer);
    assert.equal(observer.message().details.userInput.requestId, task.requestId);
    observer.destroy();
    assert.equal(account.calls[0].answered, false, 'disconnecting the observer leaves the request pending');

    const accepted = await account.request(answerPath(task), answerBody(task));
    assert.equal(accepted.ok, true);
    await fails(account.request(answerPath(task), answerBody(task)), 409);
    await eventually(async () => !(await account.request('chats/' + task.chatId)).chat.running);
    state = await account.request('chats/' + task.chatId);
    assert.equal(state.messages.at(-1).status, 'done');
    assert.equal(state.chat.pendingInput, null);
    assert.equal(state.messages.at(-1).details.userInput, undefined);
    assert.match(state.messages.at(-1).text, /Continued the original task/);
    assert.equal(state.messages.length, 2, 'the answer resumes the existing assistant message');
    assert.equal(account.calls.length, 1, 'the original task is never replayed');
    assert.deepEqual(account.calls[0].answers, validAnswers());
  });

test('Dot surfaces waiting choices privately and retires them on answer, stop or restart', async t => {
  const f = fixture(t);
  const alice = f.open('alice'), bob = f.open('bob');
  await alice.request('dot/settings', { issuesOnly: true }, 'PATCH');
  const waiting = async account => (await account.request('dot')).messages.filter(row => row.kind === 'question');
  const task = await alice.send();
  const notices = await waiting(alice);
  assert.deepEqual(notices.map(row => row.chatId), [task.chatId]);
  assert.doesNotMatch(JSON.stringify(notices), /工作方向|修复错误|补充信息/);
  assert.deepEqual(await waiting(bob), []);
  const db = new DatabaseSync(join(alice.home, 'state', 'panel.sqlite'));
  const add = db.prepare("INSERT INTO dot_messages(role,kind,text,createdAt) VALUES ('assistant','reply','sample',?)");
  for (let i = 0; i < 51; i++) add.run(Date.now());
  db.close();
  assert.deepEqual((await alice.request('dot')).questions, [notices[0].seq], 'older cards remain linked to live tasks');
  await alice.request(answerPath(task), answerBody(task));
  assert.deepEqual((await alice.request('dot')).questions, []);
  assert.deepEqual(await waiting(alice), []);
  assert.doesNotMatch(JSON.stringify(await alice.request('dot')), /private-answer-only/);
  const stopped = await alice.send();
  await alice.request('chats/' + stopped.chatId + '/stop', { messageId: stopped.messageId });
  assert.deepEqual(await waiting(alice), []);
  await alice.send();
  assert.equal((await waiting(alice)).length, 1);
  await alice.restart();
  assert.deepEqual(await waiting(alice), []);
  await alice.request('dot/settings', { pause: true }, 'PATCH');
  await alice.send();
  assert.deepEqual(await waiting(alice), []);
});

test('invalid, incomplete and stale answers cannot release a waiting task', { timeout: 5000 }, async t => {
  const account = fixture(t).open('alice');
  const task = await account.send();
  for (const answers of [null, [], {}, { direction: { answers: ['修复错误'] } },
    { ...validAnswers(), extra: { answers: ['unexpected'] } },
    { ...validAnswers(), direction: { answers: [] } },
    { ...validAnswers(), direction: { answers: ['   '] } },
    { ...validAnswers(), direction: { answers: [42] } },
    { ...validAnswers(), direction: '修复错误' }]) {
    await fails(account.request(answerPath(task), answerBody(task, answers)), 400);
    assert.equal(account.calls[0].answered, false);
  }
  for (const patch of [{ requestId: randomUUID() }, { messageId: randomUUID() }]) {
    await fails(account.request(answerPath(task), { ...answerBody(task), ...patch }), 409);
  }
  assert.equal((await account.request('chats/' + task.chatId)).messages.at(-1).details.userInput.requestId, task.requestId);
  const custom = { direction: { answers: ['先检查部署再修复'] }, detail: { answers: ['Additional project context.'] } };
  assert.equal((await account.request(answerPath(task), answerBody(task, custom))).ok, true);
  assert.deepEqual(account.calls[0].answers, custom, 'free-form answers are accepted with the same protocol');
});

test('a user may give a free-form answer even when the model omitted its other-option flag',
  { timeout: 5000 }, async t => {
    const inputQuestions = questions.map(question => ({ ...question, isOther: false }));
    const account = fixture(t).open('alice', { inputQuestions });
    const task = await account.send();
    const answers = validAnswers();
    answers.direction.answers = ['先检查已有进展，再按需要修复'];
    assert.equal((await account.request(answerPath(task), answerBody(task, answers))).ok, true);
    assert.deepEqual(account.calls[0].answers, answers);
    assert.equal(account.calls.length, 1);
  });

test('another account cannot discover or answer a pending question', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const alice = f.open('alice'), bob = f.open('bob');
  const task = await alice.send();
  await fails(bob.request('chats/' + task.chatId), 404);
  await fails(bob.request(answerPath(task), answerBody(task)), 404);
  assert.equal(alice.calls[0].answered, false);
  assert.equal((await bob.request('chats')).chats.length, 0);
  assert.equal((await alice.request(answerPath(task), answerBody(task))).ok, true);
});

test('stop clears the pending question and a late answer cannot restart the task', { timeout: 5000 }, async t => {
  const account = fixture(t).open('alice');
  const task = await account.send();
  assert.equal((await account.request('chats/' + task.chatId + '/stop', {})).ok, true);
  const state = await account.request('chats/' + task.chatId);
  assert.equal(state.chat.running, false);
  assert.equal(state.messages.at(-1).status, 'stopped');
  assert.equal(state.messages.at(-1).details.userInput, undefined);
  assert.equal(state.messages.at(-1).details.interruption, undefined);
  await fails(account.request(answerPath(task), answerBody(task)), 409);
  assert.equal(account.calls[0].answered, false);
  assert.equal(account.calls.length, 1);
});

test('graceful restart and crash recovery retire pending requests while preserving prior progress',
  { timeout: 5000 }, async t => {
    const account = fixture(t).open('alice');
    const task = await account.send();
    account.calls[0].turn.onEvent({ type: 'delta', text: 'Already inspected the project.' });
    await account.restart();
    let state = await account.request('chats/' + task.chatId);
    assert.equal(state.messages.at(-1).status, 'stopped');
    assert.equal(state.messages.at(-1).details.interruption, 'restart');
    assert.equal(state.messages.at(-1).details.userInput, undefined);
    assert.match(state.messages.at(-1).text, /Already inspected/);
    await fails(account.request(answerPath(task), answerBody(task)), 409);
    await account.restart(() => {
      const db = new DatabaseSync(join(account.home, 'state', 'panel.sqlite'));
      db.prepare("UPDATE messages SET status='running', details=? WHERE id=?")
        .run(JSON.stringify({ userInput: { requestId: task.requestId, questions } }), task.messageId);
      db.close();
    });
    state = await account.request('chats/' + task.chatId);
    assert.equal(state.messages.at(-1).status, 'stopped');
    assert.equal(state.messages.at(-1).details.interruption, 'restart');
    assert.equal(state.messages.at(-1).details.userInput, undefined);
    assert.match(state.messages.at(-1).text, /Already inspected/);
    await fails(account.request(answerPath(task), answerBody(task)), 409);
    assert.equal(account.calls.length, 1);
  });

test('a crash before the first progress flush preserves the read-only restriction on resume', async t => {
  const account = fixture(t).open('alice');
  await account.request('preferences', { readOnly: true }, 'PATCH');
  const task = await account.send();
  const path = join(account.home, 'state', 'panel.sqlite');
  const db = new DatabaseSync(path);
  const initial = db.prepare('SELECT details FROM messages WHERE id=?').get(task.messageId).details;
  db.close();
  assert.equal(JSON.parse(initial).providerId, 'managed-provider');
  await account.restart(() => {
    const restored = new DatabaseSync(path);
    restored.prepare("UPDATE messages SET status='running', details=? WHERE id=?").run(initial, task.messageId);
    restored.close();
  });
  await account.request('preferences', { readOnly: false }, 'PATCH');
  const resume = { requestId: randomUUID(), prompt: 'continue', chatId: task.chatId, resumeFrom: task.messageId };
  await fails(account.request('send', resume), 409);
  assert.equal(account.calls.length, 1);
});

test('secret answers are relayed to the waiting model without persisting or broadcasting the answer value',
  { timeout: 5000 }, async t => {
    const account = fixture(t).open('alice');
    const task = await account.send();
    const secret = 'unique-private-answer-' + randomUUID();
    const observer = new Response();
    await account.request('chats/' + task.chatId + '/stream', undefined, 'GET', observer);
    const answers = validAnswers();
    answers.detail.answers = [secret];
    await account.request(answerPath(task), answerBody(task, answers));
    await eventually(async () => !(await account.request('chats/' + task.chatId)).chat.running);
    assert.equal(account.calls[0].answers.detail.answers[0], secret);
    assert.equal(JSON.stringify(await account.request('chats/' + task.chatId)).includes(secret), false);
    assert.equal(observer.packets.join('').includes(secret), false);
    const dbPath = join(account.home, 'state', 'panel.sqlite');
    for (const path of [dbPath, dbPath + '-wal']) {
      if (existsSync(path)) assert.equal(readFileSync(path).includes(Buffer.from(secret)), false);
    }
  });
