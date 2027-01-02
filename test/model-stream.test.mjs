import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { handleChat } from '../chat-adapter.mjs';
import { modelLines, parseModelEvent, responseStream, ModelStreamError } from '../model-stream.mjs';

const frame = event => 'data: ' + JSON.stringify(event) + '\r\n\r\n';
const collect = async source => { let text = ''; for await (const chunk of source) text += chunk; return text; };

test('SSE event names supply missing types for text, reasoning and tool progress', async () => {
  for (const type of ['response.output_text.delta', 'response.reasoning_summary_text.delta',
    'response.function_call_arguments.delta', 'response.custom_tool_call_input.delta']) {
    assert.deepEqual(parseModelEvent('{"delta":"fixture"}', type), { type, delta: 'fixture' });
  }
  assert.deepEqual(parseModelEvent('{"type":"response.in_progress"}', 'response.completed'),
    { type: 'response.in_progress' }, 'an explicit data type remains authoritative');
});

test('Responses normalizes named SSE events for downstream readers and preserves frame metadata', async () => {
  const input = 'id: offline-id\nevent: response.output_text.delta\n: fixture comment\ndata: {"delta":"你好🌙"}\n\n' +
    'event: response.completed\ndata: {"id":"offline-response","status":"completed","output":[]}\n\n';
  let completed = 0;
  const result = await collect(responseStream(Readable.from([input]), { onCompleted() { completed++; } }));
  const events = result.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.split('\n')
    .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')));
  assert.equal(events[0].type, 'response.output_text.delta');
  assert.equal(events[0].delta, '你好🌙');
  assert.equal(events[1].type, 'response.completed');
  assert.equal(events[1].response.id, 'offline-response');
  assert.match(result, /id: offline-id/);
  assert.match(result, /: fixture comment/);
  assert.equal(completed, 1);
});

test('an SSE completion name cannot terminate an explicit progress event or hide a failure', async () => {
  let completed = 0;
  const source = Readable.from([
    'event: response.completed\ndata: {"type":"response.in_progress"}\n\n',
    'event: response.completed\ndata: {"type":"response.failed","response":{"error":{"code":"rate_limit_exceeded"}}}\n\n',
  ]);
  const result = await collect(responseStream(source, { onCompleted() { completed++; } }));
  assert.match(result, /rate_limit_exceeded/);
  assert.equal(completed, 0);
});

test('a response ending after text or incomplete tool arguments is an interrupted stream, not a successful result', async () => {
  for (const event of [
    { type: 'response.output_text.delta', delta: 'partial reply' },
    { type: 'response.function_call_arguments.delta', delta: '{"path":' },
  ]) {
    let completed = 0;
    await assert.rejects(collect(responseStream(Readable.from([frame(event)]), {
      onCompleted() { completed++; },
    })), error => error instanceof ModelStreamError && error.streamInterrupted === true);
    assert.equal(completed, 0);
  }
});

test('a complete terminal frame at EOF is accepted without an empty delimiter', async () => {
  for (const suffix of ['', '\n', '\r\n']) {
    let completed = 0;
    const data = 'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [] } }) + suffix;
    const result = await collect(responseStream(Readable.from([data]), { onCompleted() { completed++; } }));
    assert.match(result, /response.completed/);
    assert.equal(completed, 1);
    assert.match(await collect(responseStream(Readable.from(['data: [DONE]' + suffix]))), /\[DONE\]/);
  }
});

test('a truncated final JSON event is marked interrupted without leaking partial upstream content', async () => {
  await assert.rejects(collect(responseStream(Readable.from([
    frame({ type: 'response.output_text.delta', delta: 'partial' }),
    'data: {"type":"response.completed","private":"unfinished',
  ]))), error => {
    assert.equal(error.streamInterrupted, true);
    assert.doesNotMatch(error.message, /private|unfinished/);
    return true;
  });
});

test('Responses completes and releases an HTTP stream that never closes', { timeout: 2000 }, async t => {
  const upstream = new PassThrough();
  t.after(() => upstream.destroy());
  const event = { type: 'response.completed', response: { status: 'completed', output: [] } };
  upstream.write(frame({ type: 'response.output_text.delta', delta: '你好' }));
  upstream.write(frame(event));
  upstream.write(': the gateway leaves this connection open\r\n\r\n');
  const result = await collect(responseStream(upstream));
  assert.match(result, /你好/);
  assert.match(result, /response.completed/);
  assert.doesNotMatch(result, /gateway/);
  assert.equal(upstream.destroyed, true);
});

test('Responses handles fragmented UTF-8 and multiline SSE data', async () => {
  const source = Buffer.from('data: {"type":"response.completed",\r\ndata: "response":{"text":"你好🌙"}}\r\n\r\n');
  const stream = Readable.from(Array.from(source, byte => Buffer.from([byte])));
  assert.match(await collect(responseStream(stream)), /你好🌙/);
});

test('SSE keepalives do not keep a stalled model request alive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = new PassThrough();
  const done = assert.rejects(collect(modelLines(stream)), /长时间未返回有效进度/);
  await setImmediate();
  t.mock.timers.tick(299_000);
  stream.write(': ping\n\ndata: {"type":"heartbeat"}\n\n');
  await setImmediate();
  t.mock.timers.tick(1000);
  await done;
  assert.equal(stream.destroyed, true);
});

test('real model progress resets the idle limit without publishing reasoning', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = new PassThrough();
  const done = collect(responseStream(stream));
  await setImmediate();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(250_000);
    stream.write(i % 2 ? 'event: response.reasoning_summary_text.delta\ndata: {"delta":"fixture"}\n\n'
      : frame({ type: 'response.reasoning_summary_text.delta', delta: 'fixture' }));
    await setImmediate();
    assert.equal(stream.destroyed, false);
  }
  stream.write(frame({ type: 'response.completed', response: { status: 'completed' } }));
  await done;
  assert.equal(stream.destroyed, true);
});

test('repeated response status metadata cannot keep a stalled stream alive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = new PassThrough();
  const done = assert.rejects(collect(modelLines(stream)), /长时间未返回有效进度/);
  await setImmediate();
  t.mock.timers.tick(299_000);
  stream.write(frame({ type: 'response.in_progress' }));
  await setImmediate();
  t.mock.timers.tick(1000);
  await done;
});

test('recovery signals include hidden reasoning but exclude transport and response metadata', async () => {
  const metadata = [': heartbeat\n\n', frame({ type: 'heartbeat' }), frame({ type: 'response.created' }),
    frame({ type: 'response.in_progress' }), frame({ type: 'response.output_text.delta', delta: '' }),
    frame({ type: 'response.reasoning.delta' }), frame({ choices: [{ delta: { role: 'assistant' } }] })];
  const semantic = [frame({ type: 'response.reasoning.delta', delta: 'private-reasoning' }),
    frame({ choices: [{ delta: { reasoning_content: 'private-reasoning' } }] }),
    frame({ type: 'response.function_call_arguments.delta', delta: '{' })];
  let progress = 0;
  const signal = (...args) => { assert.equal(args.length, 0); progress++; };
  await collect(modelLines(Readable.from(metadata), { onProgress: signal }));
  assert.equal(progress, 0);
  await collect(modelLines(Readable.from(semantic), { onProgress: signal }));
  assert.equal(progress, 3);
});

test('closing a model reader cancels the upstream and its idle timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = new PassThrough();
  const reader = responseStream(stream);
  stream.write(': connected\n\n');
  await reader.next();
  await reader.return();
  t.mock.timers.tick(600_000);
  assert.equal(stream.destroyed, true);
});

for (const reason of ['stop', 'tool_calls', 'length', 'content_filter']) {
  test('Chat finish_reason=' + reason + ' completes without DONE or EOF', { timeout: 2000 }, async t => {
    const upstream = new PassThrough();
    upstream.statusCode = 200;
    t.after(() => upstream.destroy());
    const delta = reason === 'tool_calls'
      ? { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read', arguments: '{"path":"a"}' } }] }
      : { content: 'completed' };
    upstream.write(frame({ choices: [{ delta, finish_reason: reason }] }));
    const server = createServer((req, res) => {
      handleChat({ body: { model: 'test', tools: [{ type: 'function', name: 'read', parameters: {} }] },
        res, request: async () => upstream }).catch(() => res.destroy());
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch('http://127.0.0.1:' + server.address().port);
    const result = await response.text();
    assert.match(result, reason === 'length' || reason === 'content_filter' ? /response.incomplete/ : /response.completed/);
    if (reason === 'tool_calls') assert.match(result, /function_call/);
    assert.equal(upstream.destroyed, true);
  });
}

const readCall = { tool_calls: [{ index: 0, function: { name: 'read', arguments: '{"path":"a"}' } }] };
for (const [label, raw, tool_choice] of [
  ['a truncated tool call followed by DONE', frame({ choices: [{ delta: {
    tool_calls: [{ index: 0, function: { name: 'read', arguments: '{"path":' } }],
  } }] }) + 'data: [DONE]\n\n'],
  ['a JSON tool without a finish reason', JSON.stringify({ choices: [{ message: readCall }] })],
  ['a call despite tool_choice none', frame({ choices: [{ delta: readCall, finish_reason: 'tool_calls' }] }), 'none'],
]) {
  test('Chat rejects ' + label, { timeout: 2000 }, async t => {
    const upstream = Readable.from([raw]);
    upstream.statusCode = 200;
    const server = createServer((req, res) => {
      handleChat({ body: { model: 'test', tools: [{ type: 'function', name: 'read' }], tool_choice }, res,
        request: async () => upstream }).catch(() => res.destroy());
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch('http://127.0.0.1:' + server.address().port);
    const result = await response.text();
    assert.match(result, /response.failed/);
    assert.doesNotMatch(result, /response.output_item.done/);
  });
}
