import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runTurn } from '../codex-bridge.mjs';
import { normalizeUserInputQuestions, validateUserInputAnswers } from '../user-input.mjs';

process.env.NODE_ENV = 'test';
const questions = [{ id: 'direction', header: '优先方向', question: '你希望先优化哪个方向？', isOther: true,
  isSecret: false, options: [{ label: '交互体验', description: '先改善常用操作。' },
    { label: '响应速度', description: '先优化等待体验。' }] }];
const prompt = (id = 900, params = {}) => ({ id, method: 'item/tool/requestUserInput',
  params: { itemId: 'clarify-' + id, questions, isBlocking: true, autoResolutionMs: null, ...params } });
const complete = { method: 'turn/completed', params: { turn: { id: 'reconnect-turn', status: 'completed',
  items: [{ id: 'final', type: 'agentMessage', text: '已按你的选择完成。', phase: 'final_answer' }] } } };

test('clarification schema bounds public data and validates every explicit answer', () => {
  assert.deepEqual(normalizeUserInputQuestions(questions), questions);
  const answers = { direction: { answers: ['交互体验'] } };
  assert.deepEqual(validateUserInputAnswers(questions, answers), answers);
  assert.deepEqual(validateUserInputAnswers(questions, { direction: { answers: ['先看移动端'] } }),
    { direction: { answers: ['先看移动端'] } });
  for (const invalid of [null, [], {}, { direction: { answers: [] } }, { direction: { answers: [''] } },
    { direction: { answers: ['a', 'b'] } }, { direction: { answers: ['a'], other: true } },
    { direction: { answers: ['a'] }, extra: { answers: ['b'] } }, { direction: { answers: ['a'.repeat(8001)] } }]) {
    assert.equal(validateUserInputAnswers(questions, invalid), null);
  }
  assert.deepEqual(validateUserInputAnswers([{ ...questions[0], isOther: false }],
    { direction: { answers: ['unlisted'] } }), { direction: { answers: ['unlisted'] } });
  for (const invalid of [[], [...questions, ...questions], [{ ...questions[0], id: '' }],
    [{ ...questions[0], options: [{ label: 'x', description: '' }, { label: 'x', description: '' }] }],
    [{ ...questions[0], question: 'x'.repeat(4001) }]]) assert.equal(normalizeUserInputQuestions(invalid), null);
  const protoQuestion = [{ ...questions[0], id: '__proto__' }];
  const protoAnswers = Object.fromEntries([['__proto__', { answers: ['safe'] }]]);
  assert.deepEqual(validateUserInputAnswers(protoQuestion, protoAnswers), protoAnswers);
});

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'codex-user-input-'));
  const controller = new AbortController();
  const events = [];
  const checkpoints = new Map();
  let request;
  let ask;
  let pending;
  let pendingWaiter;
  let settled = false;
  let step = 0;
  const server = createServer((req, res) => { pending = res; pendingWaiter?.(); pendingWaiter = undefined; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const relay = { url: 'http://127.0.0.1:' + server.address().port + '/v1', token: 'offline-token', close() {} };
  const previousBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = join(home, 'offline-codex');
  cpSync(join(import.meta.dirname, 'fixtures/reconnect-codex.mjs'), process.env.CODEX_BIN);
  chmodSync(process.env.CODEX_BIN, 0o700);
  const done = runTurn({ provider: { model: 'offline-model', openRelay: async () => relay },
    home, cwd: home, prompt: '先询问方向', readOnly: false, signal: controller.signal,
    setProgressRequest(value) { ask = value; }, setUserInputRequest(value) { request = value; },
    onEvent(event) { events.push(event); const used = event.details?.usage?.used; if (used) checkpoints.get(used)?.(); },
  });
  done.then(() => { settled = true; }, () => { settled = true; });
  t.after(async () => {
    controller.abort();
    await done.catch(() => {});
    if (previousBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousBin;
    server.close(); server.closeAllConnections(); rmSync(home, { recursive: true, force: true });
  });
  async function advance(messages) {
    if (!pending) await new Promise(resolve => { pendingWaiter = resolve; });
    const response = pending; pending = undefined;
    const arrived = new Promise(resolve => checkpoints.set(++step, resolve));
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(messages));
    if (!messages.some(message => message.method === 'turn/completed')) await arrived;
  }
  const requests = () => readFileSync(join(home, 'rpc.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { done, advance, controller, events, requests, settled: () => settled,
    get request() { return request; }, get ask() { return ask; } };
}

test('a question remains pending until an explicit, valid answer resumes the same turn', async t => {
  const f = await fixture(t);
  await f.advance([]);
  const ask = f.ask;
  await f.advance([prompt()]);
  const request = f.request;
  assert.match(request.requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(request.questions, questions);
  assert.equal(f.ask, null);
  assert.equal(await ask(), false);
  assert.equal(f.requests().some(value => value.id === 900), false);
  assert.equal(request.respond({}), false);
  assert.equal(request.respond({ direction: { answers: ['交互体验'] } }), true);
  assert.equal(request.respond({ direction: { answers: ['响应速度'] } }), false);
  await f.advance([]);
  assert.equal(f.request, null);
  assert.equal(f.events.find(event => event.type === 'userInput' && event.answeredRequestId)?.answeredRequestId, request.requestId);
  assert.deepEqual(f.requests().find(value => value.id === 900),
    { id: 900, result: { answers: { direction: { answers: ['交互体验'] } } } });
  assert.equal(f.requests().find(value => value.method === 'thread/start').params.config['features.default_mode_request_user_input'], true);
  const published = f.events.find(event => event.type === 'userInput' && event.request).request;
  assert.deepEqual(Object.keys(published), ['requestId', 'questions']);
  await f.advance([complete]); await f.done;
  assert.equal(f.requests().filter(value => value.method === 'turn/start').length, 1);
});

test('cross-thread, wrong-turn and malformed questions never become public pending prompts', async t => {
  const f = await fixture(t);
  await f.advance([prompt(900, { threadId: 'private-child' }), prompt(901, { turnId: 'stale-turn' }),
    prompt(902, { questions: [] })]);
  await f.advance([]);
  assert.equal(f.request, undefined);
  assert.equal(f.events.some(event => event.type === 'userInput'), false);
  for (const id of [900, 901, 902]) {
    const rejected = f.requests().find(value => value.id === id);
    assert.equal(rejected.result, undefined);
    assert.equal(rejected.error.code, -32000);
  }
  await f.advance([complete]); await f.done;
});

test('resolution matches both the thread and exact RPC id and expires the answer callback', async t => {
  const f = await fixture(t);
  await f.advance([prompt()]); const request = f.request;
  await f.advance([{ method: 'serverRequest/resolved', params: { requestId: '900' } },
    { method: 'serverRequest/resolved', params: { requestId: 900, threadId: 'different-thread' } }]);
  assert.equal(f.request, request);
  await f.advance([{ method: 'serverRequest/resolved', params: { requestId: 900 } }]);
  assert.equal(f.request, null);
  assert.equal(f.events.some(event => event.type === 'userInput' && event.answeredRequestId), false);
  assert.equal(request.respond({ direction: { answers: ['交互体验'] } }), false);
  await f.advance([complete]); await f.done;
});

test('concurrent prompts retain their identity and are answered one at a time', async t => {
  const f = await fixture(t);
  await f.advance([prompt(900), prompt(901)]);
  const first = f.request;
  assert.equal(first.respond({ direction: { answers: ['交互体验'] } }), true);
  const second = f.request;
  assert.notEqual(first.requestId, second.requestId);
  assert.equal(f.ask, null);
  assert.equal(second.respond({ direction: { answers: ['响应速度'] } }), true);
  assert.equal(f.request, null);
  await f.advance([]);
  assert.deepEqual(f.requests().filter(value => [900, 901].includes(value.id)).map(value => value.id), [900, 901]);
  await f.advance([complete]); await f.done;
});

test('stopping while waiting clears the prompt and makes a late answer inert', async t => {
  const f = await fixture(t);
  const rejected = assert.rejects(f.done, error => error.name === 'AbortError');
  await f.advance([prompt()]); const request = f.request;
  f.controller.abort(); await rejected;
  assert.equal(f.request, null);
  assert.equal(request.respond({ direction: { answers: ['交互体验'] } }), false);
  assert.equal(f.requests().some(value => value.id === 900), false);
});

test('waiting for a choice suspends idle fallback and reconnect deadlines', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await fixture(t);
  await f.advance([{ method: 'error', params: { willRetry: true, error: {} } }]);
  t.mock.timers.tick(1000);
  await f.advance([prompt(), { method: 'thread/status/changed', params: { status: { type: 'idle' } } }]);
  t.mock.timers.tick(2 * 60 * 60_000);
  await f.advance([]);
  assert.equal(f.settled(), false);
  assert.equal(f.request.respond({ direction: { answers: ['交互体验'] } }), true);
  t.mock.timers.tick(29 * 60_000);
  await f.advance([]);
  assert.equal(f.settled(), false);
  await f.advance([complete]); await f.done;
});

test('answering resumes the same task past thirty active minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await fixture(t);
  await f.advance([]);
  t.mock.timers.tick(10 * 60_000);
  await f.advance([prompt()]);
  t.mock.timers.tick(2 * 60 * 60_000);
  assert.equal(f.request.respond({ direction: { answers: ['交互体验'] } }), true);
  t.mock.timers.tick(45 * 60_000);
  await f.advance([]);
  assert.equal(f.settled(), false);
  assert.equal(f.request, null);
  await f.advance([complete]); await f.done;
  assert.equal(f.requests().filter(value => value.method === 'turn/start').length, 1);
  assert.equal(f.requests().filter(value => value.method === 'turn/interrupt').length, 0);
});

test('completing a turn clears pending questions without fabricating an answer', async t => {
  const f = await fixture(t);
  await f.advance([prompt()]); const request = f.request;
  await f.advance([complete]); await f.done;
  assert.equal(f.request, null);
  assert.equal(f.events.some(event => event.type === 'userInput' && event.answeredRequestId), false);
  assert.equal(request.respond({ direction: { answers: ['交互体验'] } }), false);
  assert.equal(f.requests().some(value => value.id === 900), false);
});

test('the installed CLI exposes structured clarification in default mode and waits for the selected answer', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'codex-real-user-input-'));
  mkdirSync(join(home, '.codex'));
  const previousBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
  const requests = [];
  const events = [];
  let current;
  let arrived;
  const asked = new Promise(resolve => { arrived = resolve; });
  const relay = { token: 'offline-token', close() {} };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const item = requests.length === 1
      ? { id: 'fc_direction', type: 'function_call', call_id: 'call_direction', namespace: 'message_user',
        name: 'request_user_input', arguments: JSON.stringify({ questions: questions.map(({ id, header, question, options }) =>
          ({ id, header, question, options })) }), status: 'completed' }
      : { id: 'msg_done', type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
        content: [{ type: 'output_text', text: '已按交互体验方向继续。', annotations: [] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'resp_' + requests.length, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + requests.length, status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  relay.url = 'http://127.0.0.1:' + server.address().port + '/v1';
  t.after(() => {
    if (previousBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousBin;
    server.close(); server.closeAllConnections(); rmSync(home, { recursive: true, force: true });
  });
  const done = runTurn({ provider: { model: 'offline-test-model', openRelay: async () => relay },
    home, cwd: home, prompt: '先让我选择方向', readOnly: false, signal: t.signal,
    setUserInputRequest(value) { current = value; if (value) arrived(value); },
    onEvent(event) { events.push(event); },
  });
  const request = await Promise.race([asked, done.then(() => { throw new Error('CLI completed without asking'); })]);
  await delay(150);
  assert.equal(requests.length, 1, 'no model continuation is requested before the user answers');
  assert.deepEqual(request.questions, questions);
  assert.ok(JSON.stringify(requests[0].tools).includes('request_user_input'));
  assert.equal(request.respond({ direction: { answers: ['交互体验'] } }), true);
  await done;
  assert.equal(current, null);
  assert.equal(requests.length, 2);
  const output = requests[1].input.find(item => item.type === 'function_call_output' && item.call_id === 'call_direction');
  assert.deepEqual(JSON.parse(output.output), { answers: { direction: { answers: ['交互体验'] } } });
  assert.equal(events.filter(event => event.type === 'delta').map(event => event.text).join(''), '已按交互体验方向继续。');
});
