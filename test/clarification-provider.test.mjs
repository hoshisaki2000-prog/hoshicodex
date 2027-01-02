import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { createProviders } from '../providers.mjs';
import { ApiError } from '../http.mjs';

const prose = '这轮想优先推进哪个方向？\n\n- 修复桌面版问题\n- 继续扩充玩法\n- 打磨操作手感\n- 优化手机版';
const questions = [{ id: 'direction', header: '方向', question: '你希望先处理哪一项？',
  options: [{ label: '修复问题', description: '' }, { label: '优化界面', description: '' }] }];
const tools = [
  { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'exec_command',
    parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } }] },
  { type: 'namespace', name: 'message_user', tools: [{ type: 'function', name: 'request_user_input',
    parameters: { type: 'object', properties: { questions: { type: 'array' } }, required: ['questions'] } }] },
];
const input = ({ additional = false, none = false } = {}) => ({ model: 'ignored-client-model', stream: true,
  input: [...(additional ? [{ type: 'additional_tools', tools: structuredClone(tools) }] : []),
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续优化项目。' }] }],
  ...(additional ? {} : { tools: structuredClone(tools) }), tool_choice: none ? 'none' : 'auto' });
const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const message = { id: 'msg_direction', type: 'message', role: 'assistant', phase: 'commentary', status: 'completed',
  content: [{ type: 'output_text', text: prose, annotations: [] }] };
const command = { id: 'fc_command', type: 'function_call', call_id: 'call_command', namespace: 'functions',
  name: 'exec_command', arguments: '{"cmd":"touch forbidden"}', status: 'completed' };
const native = { id: 'fc_native', type: 'function_call', call_id: 'call_native', namespace: 'message_user',
  name: 'request_user_input', arguments: JSON.stringify({ questions }), status: 'completed' };

function responseChunks(scenario) {
  const output = scenario === 'native' ? [command, native] : scenario === 'prose' ? [command, message] : [message];
  return [frame({ type: 'response.created', response: { id: 'resp_direction', status: 'in_progress', output: [] } }),
    ...output.flatMap((item, output_index) => [
      frame({ type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress' } }),
      frame({ type: 'response.output_item.done', output_index, item }),
    ]), frame({ type: 'response.completed', response: { id: 'resp_direction', status: 'completed', output } })];
}

async function fixture(t, protocol, scenario, streamType = 'text/event-stream') {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-clarification-provider-'));
  const saved = process.env.PANEL_MASTER_FILE;
  process.env.PANEL_MASTER_FILE = join(home, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const db = new DatabaseSync(':memory:');
  const requests = [], streams = [];
  t.mock.method(https, 'request', (options, callback) => {
    const req = new Writable({ write(bytes, encoding, next) {
      const body = JSON.parse(bytes);
      requests.push({ body, path: options.path });
      const compact = options.path.endsWith('/responses/compact');
      let chunks;
      if (compact) chunks = [JSON.stringify({ output: [message] })];
      else if (protocol === 'responses') chunks = responseChunks(scenario);
      else {
        const calls = scenario === 'native' ? [command, native] : scenario === 'prose' ? [command] : [];
        const delta = { ...(scenario === 'native' ? {} : { content: prose }),
          ...(calls.length ? { tool_calls: calls.map((item, index) => ({ index, id: item.call_id, type: 'function',
            function: { name: item.namespace + '__' + item.name, arguments: item.arguments } })) } : {}) };
        chunks = [frame({ choices: [{ index: 0, delta, finish_reason: null }] }),
          frame({ choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] })];
      }
      const stream = Readable.from(chunks.map(chunk => Buffer.from(chunk)));
      stream.statusCode = 200;
      stream.headers = { 'content-type': compact ? 'application/json' : streamType };
      streams.push(stream);
      callback(stream);
      next();
    } });
    req.setTimeout = () => req;
    return req;
  });
  syncBuiltinESMExports();
  const providers = createProviders(db, ApiError);
  await providers.handle('POST', '/api/providers', { name: 'Offline clarification provider', protocol,
    model: 'managed-model', apiKey: 'offline-test-key', baseUrl: 'https://1.1.1.1/v1' });
  const relay = await providers.current().openRelay(t.signal);
  relay.setContextState({ threadId: 'main', compacting: false, mode: 'standard' });
  t.after(() => {
    relay.close();
    for (const stream of streams) stream.destroy();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (saved === undefined) delete process.env.PANEL_MASTER_FILE; else process.env.PANEL_MASTER_FILE = saved;
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function send(body = input(), path = '/responses') {
    const response = await fetch(relay.url + path, { method: 'POST', signal: t.signal,
      headers: { authorization: 'Bearer ' + relay.token, 'session-id': 'main', 'thread-id': 'main' },
      body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, events: path.endsWith('/compact') ? [] :
      text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))) };
  }
  return { relay, requests, send };
}

test('a mixed-case SSE media type still gates commands behind a user choice', async t => {
  const f = await fixture(t, 'responses', 'prose', 'Text/Event-Stream; charset=utf-8');
  const result = await f.send();
  assert.match(result.text, /request_user_input/);
  assert.doesNotMatch(result.text, /call_command/);
});

for (const protocol of ['responses', 'chat']) {
  for (const compacting of [false, true]) {
    test(protocol + ' blocks unsolicited calls during ' + (compacting ? 'a native summary' : 'tool_choice none'), async t => {
      const f = await fixture(t, protocol, 'native');
      f.relay.setContextState({ threadId: 'main', compacting, mode: 'standard' });
      if (compacting) {
        const result = await f.send(input());
        assert.equal(result.status, 400);
        assert.match(result.text, /只接受文本/);
        assert.doesNotMatch(result.text, /call_command|call_native|touch forbidden/);
      } else await assert.rejects(f.send(input({ none: true })));
      assert.match(f.relay.error.message, /只接受文本/);
      assert.equal(f.relay.failureSignal.aborted, true);
      assert.equal(f.requests.length, 1);
    });
  }
}

for (const protocol of ['responses', 'chat']) {
  for (const scenario of ['prose', 'native']) {
    test('provider relay gates ' + scenario + ' direction choices before other tools in ' + protocol, { timeout: 10000 }, async t => {
      const f = await fixture(t, protocol, scenario);
      const result = await f.send(input({ additional: protocol === 'chat' }));
      assert.equal(result.status, 200);
      assert.equal(f.requests.length, 1);
      assert.equal(f.relay.error, undefined);
      const completed = result.events.find(event => event.type === 'response.completed');
      const calls = completed.response.output.filter(item => item.type === 'function_call');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].name, 'request_user_input');
      assert.equal(calls[0].namespace, 'message_user');
      assert.equal(JSON.parse(calls[0].arguments).questions[0].options.length, scenario === 'native' ? 2 : 4);
      assert.equal(result.events.some(event => event.item?.name === 'exec_command'), false);
      assert.equal(result.text.includes('call_command'), false);
      assert.ok(result.events.some(event => event.type === 'response.output_item.done' && event.item?.name === 'request_user_input'));
      if (scenario === 'native') assert.equal(calls[0].call_id, 'call_native', 'retain the original blocking request');
    });
  }

  test('provider relay does not synthesize a direction tool with tool_choice none in ' + protocol, { timeout: 10000 }, async t => {
    const f = await fixture(t, protocol, 'text');
    const result = await f.send(input({ none: true }));
    assert.equal(result.status, 200);
    const output = result.events.find(event => event.type === 'response.completed').response.output;
    assert.equal(output.some(item => item.type === 'function_call'), false);
    assert.match(result.text, /这轮想优先推进哪个方向/);
  });

  test('provider relay keeps native context summaries free of synthesized choices in ' + protocol, { timeout: 10000 }, async t => {
    const f = await fixture(t, protocol, 'text');
    f.relay.setContextState({ threadId: 'main', compacting: true, mode: 'standard' });
    const result = await f.send(input({ additional: true }));
    assert.equal(result.status, 200);
    const output = result.events.find(event => event.type === 'response.completed').response.output;
    assert.equal(output.some(item => item.type === 'function_call'), false);
    assert.match(result.text, /这轮想优先推进哪个方向/);
    const upstream = f.requests[0].body;
    assert.equal(protocol === 'chat' ? upstream.tools : upstream.tools.length, protocol === 'chat' ? undefined : 0);
  });
}

test('dedicated provider compaction returns the original summary without synthesizing a question', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'responses', 'text');
  f.relay.setContextState({ threadId: 'main', compacting: true, mode: 'standard' });
  const result = await f.send(input(), '/responses/compact');
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.text).output, [message]);
  assert.equal(f.requests[0].path, '/v1/responses/compact');
});
