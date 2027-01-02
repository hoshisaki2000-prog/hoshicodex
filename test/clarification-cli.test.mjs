import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { runTurn } from '../codex-bridge.mjs';
import { handleChat } from '../chat-adapter.mjs';
import { guardClarificationStream } from '../clarification-stream.mjs';
import { responseStream } from '../model-stream.mjs';
import { runPersistent } from '../persistent.mjs';

const question = '这轮想优先推进哪个方向？\n\n' +
  '- 完成 0.7.0 桌面版，修复问题并打包 Windows 和 Linux 版\n' +
  '- 继续扩充桌面版玩法，加入新关卡和首领\n' +
  '- 打磨桌面版战斗手感、画面和操作引导\n' +
  '- 继续做手机版网页游戏';

function findTool(list, name, namespace) {
  for (const tool of list || []) {
    if (tool.type === 'namespace') {
      const found = findTool(tool.tools, name, tool.name);
      if (found) return found;
    } else if (tool.name === name) return { ...tool, namespace: namespace || tool.namespace };
  }
}

function frames(output, id) {
  const events = [{ type: 'response.created', response: { id, status: 'in_progress', output: [] } }];
  for (const [output_index, item] of output.entries()) {
    events.push({ type: 'response.output_item.added', output_index, item: {
      ...item, status: 'in_progress', ...(item.type === 'message' ? { content: [] } : { arguments: '' }),
    } });
    events.push({ type: 'response.output_item.done', output_index, item });
  }
  events.push({ type: 'response.completed', response: { id, status: 'completed', output,
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } } });
  return events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
}

async function fixture(t, protocol, persistent = false, unusualTerminal) {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-clarification-cli-'));
  mkdirSync(join(home, '.codex'));
  // These protocol tests need only built-in tools. Avoid a network-backed
  // marketplace checkout in every isolated CLI home.
  writeFileSync(join(home, '.codex/config.toml'), '[features]\nplugins = false\nremote_plugin = false\n');
  const previous = { NODE_ENV: process.env.NODE_ENV, CODEX_BIN: process.env.CODEX_BIN };
  process.env.NODE_ENV = 'test';
  process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, t.signal]);
  const requests = [];
  const events = [];
  const serverErrors = [];
  const waiting = Promise.withResolvers();
  const before = join(home, 'must-not-run-before-choice');
  const after = join(home, 'selected-direction-ran');
  let current;
  let prefix = '';
  const completion = () => '已按你的选择完成桌面版优化。' + (prefix ? '\n' + prefix + 'done]]' : '');
  const relay = { token: 'offline-token', close() {} };
  const server = createServer((req, res) => {
    (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      requests.push(body);
      const round = requests.length;
      assert.ok(round <= 3, 'the model must not keep continuing while waiting');
      const commandPath = round === 1 ? before : after;
      const args = JSON.stringify({ cmd: 'touch ' + commandPath, workdir: home, max_output_tokens: 1000 });
      if (protocol === 'chat') {
        await handleChat({ body, res, request: async payload => {
          const command = payload.tools.find(tool => /(?:^|__)exec_command$/.test(tool.function?.name));
          assert.ok(command, 'the installed CLI advertises its executable command tool');
          const delta = round === 1 ? { content: question, tool_calls: [{ index: 0, id: 'call_forbidden_command',
            type: 'function', function: { name: command.function.name, arguments: args } }] }
            : round === 2 ? { tool_calls: [{ index: 0, id: 'call_selected_command', type: 'function',
              function: { name: command.function.name, arguments: args } }] }
              : { content: completion() };
          const chunks = [JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }),
            JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: round < 3 ? 'tool_calls' : 'stop' }] })];
          const output = (round === 1 && unusualTerminal === 'done' ? [chunks[0], '[DONE]'] : chunks)
            .map(value => 'data: ' + value + '\n\n');
          const upstream = Readable.from(output, { objectMode: false });
          upstream.statusCode = 200;
          return upstream;
        } });
      } else {
        const tool = findTool(body.tools, 'exec_command') || body.input?.filter(item => item.type === 'additional_tools')
          .map(item => findTool(item.tools, 'exec_command')).find(Boolean);
        assert.equal(tool?.type, 'function', 'the installed CLI advertises its executable command tool');
        const command = { id: 'fc_command_' + round, type: 'function_call', name: tool.name,
          ...(tool.namespace ? { namespace: tool.namespace } : {}), call_id: round === 1 ? 'call_forbidden_command' : 'call_selected_command',
          arguments: args, status: 'completed' };
        const message = { id: 'msg_' + round, type: 'message', role: 'assistant',
          phase: round === 1 ? 'commentary' : 'final_answer', status: 'completed',
          content: [{ type: 'output_text', text: round === 1 ? question : completion(), annotations: [] }] };
        // Deliberately put a complete executable item before the prose prompt.
        // It must remain buffered until the guard sees the whole response.
        const output = round === 1 ? [command, message] : round === 2 ? [command] : [message];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const upstream = new PassThrough();
        const data = frames(output, 'resp_' + round);
        const recover = round === 1 && unusualTerminal === 'idle';
        if (recover) upstream.write(data.slice(0, -1).join('') + ': ping\n\n');
        else upstream.end(data.join(''));
        for await (const chunk of guardClarificationStream(responseStream(upstream), body,
          { cancel: error => upstream.destroy(error), idleMs: 30 })) res.write(chunk);
        res.end();
      }
    })().catch(error => {
      serverErrors.push(error);
      waiting.reject(error);
      res.destroy();
      controller.abort();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  relay.url = 'http://127.0.0.1:' + server.address().port + '/v1';
  const turn = { provider: { model: 'offline-test-model', openRelay: async (signal, instructions) => {
      if (persistent) prefix = instructions.match(/\[\[HC-[a-f0-9]+:/)[0];
      return relay;
    } },
    home, cwd: home, prompt: '继续优化游戏，先让我选择方向', readOnly: false, signal,
    instructions: '', messages: [], images: [], ...(persistent ? { mode: 'persistent' } : {}),
    setUserInputRequest(value) { current = value; if (value) waiting.resolve(value); },
    onEvent(event) { events.push(event); },
  };
  const done = persistent ? runPersistent(runTurn, turn, () => {}) : runTurn(turn);
  // Register cleanup before awaiting the question so failures cannot strand a CLI.
  done.catch(() => {});
  waiting.promise.catch(() => {});
  t.after(async () => {
    controller.abort();
    server.close();
    server.closeAllConnections();
    await done.catch(() => {});
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  const request = await Promise.race([waiting.promise, done.then(() => { throw new Error('CLI completed without waiting for a choice'); })]);
  return { requests, events, request, done, controller, before, after, serverErrors, get current() { return current; } };
}

for (const [protocol, terminal] of [['responses', 'idle'], ['chat', 'done']]) {
  test('installed CLI waits for a recovered choice in ' + protocol + ' mode without a normal terminal event',
    { timeout: 10000 }, async t => {
      const f = await fixture(t, protocol, false, terminal);
      assert.equal(f.requests.length, 1);
      assert.equal(existsSync(f.before), false);
      const prompt = f.request.questions[0];
      assert.equal(prompt.options.length, 4);
      assert.equal(f.request.respond({ [prompt.id]: { answers: [prompt.options[0].label] } }), true);
      await f.done;
      assert.deepEqual(f.serverErrors, []);
      assert.equal(f.requests.length, 3);
      assert.equal(existsSync(f.before), false);
      assert.equal(existsSync(f.after), true);
    });
}

for (const protocol of ['responses', 'chat']) {
  test('installed CLI waits for the explicit choice before executing in ' + protocol + ' mode', { timeout: 30000 }, async t => {
    const f = await fixture(t, protocol, true);
    await delay(200, undefined, { signal: t.signal });
    assert.equal(f.requests.length, 1, 'waiting must not request another model response');
    assert.equal(existsSync(f.before), false, 'the command generated alongside the question must never execute');
    assert.equal(existsSync(f.after), false);
    assert.equal(f.request.questions.length, 1);
    const prompt = f.request.questions[0];
    assert.equal(prompt.options.length, 4);
    const selected = prompt.options[2].label;
    assert.equal(f.request.respond({ [prompt.id]: { answers: [selected] } }), true);
    await f.done;
    assert.deepEqual(f.serverErrors, []);
    assert.equal(f.current, null);
    assert.equal(f.requests.length, 3, 'the same task continues only after the choice');
    assert.equal(existsSync(f.before), false);
    assert.equal(existsSync(f.after), true, 'a later command can execute after the explicit answer');
    const nextInput = f.requests[1].input;
    const call = nextInput.find(item => item.type === 'function_call' && item.name === 'request_user_input');
    assert.ok(call, 'the native question remains in the CLI transcript');
    const answer = nextInput.find(item => item.type === 'function_call_output' && item.call_id === call.call_id);
    assert.deepEqual(JSON.parse(answer.output), { answers: { [prompt.id]: { answers: [selected] } } });
    assert.equal(nextInput.some(item => item.call_id === 'call_forbidden_command'), false);
    const threads = f.events.filter(event => event.type === 'thread');
    assert.equal(new Set(threads.map(event => event.threadId)).size, 1, 'the original CLI thread resumes');
    assert.equal(f.events.findLast(event => event.type === 'persistence')?.value.state, 'completed',
      'an answered prose question must not leave persistent mode blocked');
  });

  test('stopping an unanswered prose choice prevents continuation in ' + protocol + ' mode', { timeout: 30000 }, async t => {
    const f = await fixture(t, protocol);
    const rejected = assert.rejects(f.done, error => error.name === 'AbortError');
    f.controller.abort();
    await rejected;
    assert.equal(f.current, null);
    const prompt = f.request.questions[0];
    assert.equal(f.request.respond({ [prompt.id]: { answers: [prompt.options[0].label] } }), false);
    await delay(100, undefined, { signal: t.signal });
    assert.equal(f.requests.length, 1);
    assert.equal(existsSync(f.before), false);
    assert.equal(existsSync(f.after), false);
  });
}
