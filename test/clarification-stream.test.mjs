import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { guardClarificationStream } from '../clarification-stream.mjs';
import { responseStream } from '../model-stream.mjs';

const body = { tools: [{ type: 'namespace', name: 'message_user', tools: [{ type: 'function', name: 'request_user_input' }] }] };
const choice = '这轮想优先推进哪个方向？\n\n- 完成桌面版并打包\n- 打磨战斗手感\n- 继续做手机版网页游戏';
const message = (text = choice) => ({ id: 'msg_choice', type: 'message', role: 'assistant', phase: 'commentary',
  status: 'completed', content: [{ type: 'output_text', text }] });
const command = { id: 'fc_command', type: 'function_call', name: 'exec_command', namespace: 'functions',
  call_id: 'call_command', arguments: '{"cmd":"touch task-started"}', status: 'completed' };
const frame = event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n';
const completed = output => ({ type: 'response.completed', response: { id: 'resp_test', status: 'completed', output } });
const itemEvents = (item, index) => [
  { type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress' } },
  { type: 'response.output_item.done', output_index: index, item },
];
const collect = async source => { let value = ''; for await (const chunk of source) value += chunk; return value; };
const eventsOf = raw => raw.split(/\r?\n\r?\n/).filter(Boolean).flatMap(raw => {
  const data = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
  return data && data !== '[DONE]' ? [JSON.parse(data)] : [];
});
const run = async (events, input = body) => eventsOf(await collect(guardClarificationStream(Readable.from(events.map(frame)), input)));
const calls = events => events.filter(event => event.type === 'response.output_item.done' && event.item?.type === 'function_call');

test('plain-text choice becomes a native blocking call before any command from that response can run', async () => {
  const msg = message();
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  async function* source() {
    yield* itemEvents(command, 0).map(frame);
    yield frame({ type: 'response.output_item.added', output_index: 1, item: { ...msg, content: [], status: 'in_progress' } });
    yield frame({ type: 'response.output_text.delta', item_id: msg.id, output_index: 1, content_index: 0, delta: choice });
    yield frame({ type: 'response.output_item.done', output_index: 1, item: msg });
    await ready;
    yield frame(completed([command, msg]));
  }
  const iterator = guardClarificationStream(source(), body);
  const early = [];
  for (let index = 0; index < 3; index++) early.push(...eventsOf((await iterator.next()).value));
  assert.deepEqual(early.map(event => event.type), ['response.output_item.added', 'response.output_text.delta', 'response.output_item.done']);
  assert.ok(early.every(event => event.output_index === 0));
  release();
  const result = [...early, ...eventsOf(await collect(iterator))];
  assert.equal(calls(result).length, 1);
  const call = calls(result)[0];
  assert.equal(call.item.name, 'request_user_input');
  assert.equal(call.item.namespace, 'message_user');
  assert.equal(call.output_index, 1);
  assert.deepEqual(JSON.parse(call.item.arguments).questions[0].options.map(option => option.label),
    ['完成桌面版并打包', '打磨战斗手感', '继续做手机版网页游戏']);
  assert.deepEqual(result.at(-1).response.output.map(item => item.type), ['message', 'function_call']);
  assert.equal(JSON.stringify(result).includes('touch task-started'), false);
  assert.deepEqual(result.map(event => event.sequence_number), result.map((_, index) => index));
  assert.equal(result.filter(event => event.type === 'response.output_text.delta').map(event => event.delta).join(''), choice);
});

test('ordinary plan lists preserve successful tool calls and keep every output index consistent after buffering', async () => {
  const msg = message('我会依次完成这些步骤：\n- 检查当前代码\n- 修复问题\n- 运行验证');
  const reasoning = { id: 'rs_test', type: 'reasoning', summary: [] };
  const result = await run([
    ...itemEvents(command, 0), ...itemEvents(reasoning, 1), ...itemEvents(msg, 2),
    completed([command, reasoning, msg]),
  ]);
  assert.equal(calls(result).length, 1);
  assert.equal(calls(result)[0].item.name, 'exec_command');
  assert.equal(calls(result)[0].output_index, 2);
  assert.deepEqual(result.at(-1).response.output.map(item => item.id), [reasoning.id, msg.id, command.id]);
  for (const event of result.filter(event => event.type.startsWith('response.output_item.'))) {
    assert.equal(result.at(-1).response.output[event.output_index].id, event.item.id);
  }
});

test('an existing native clarification is retained and other tools in the batch are withheld', async () => {
  const native = { ...command, id: 'fc_ask', call_id: 'call_ask', name: 'request_user_input', namespace: 'message_user',
    arguments: JSON.stringify({ questions: [{ id: 'direction', header: '方向', question: '先做哪个？',
      options: [{ label: '桌面版', description: '' }, { label: '手机版', description: '' }] }] }) };
  const result = await run([
    ...itemEvents(command, 0),
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: command.id, delta: 'secret-command' },
    ...itemEvents(native, 1), completed([command, native]),
  ]);
  assert.deepEqual(calls(result).map(event => event.item.id), [native.id]);
  assert.deepEqual(result.at(-1).response.output, [native]);
  assert.equal(JSON.stringify(result).includes('secret-command'), false);
  assert.equal(calls(result)[0].output_index, 0);
});

test('failed and incomplete responses never release buffered tools or synthesize a user choice', async () => {
  for (const type of ['response.failed', 'response.incomplete']) {
    const msg = message();
    const result = await run([...itemEvents(command, 0), ...itemEvents(msg, 1),
      { type, response: { status: type.slice('response.'.length), output: [command, msg] } }]);
    assert.equal(calls(result).length, 0);
    assert.equal(result.at(-1).type, type);
    assert.deepEqual(result.at(-1).response.output, [msg]);
  }
  const partial = await run([...itemEvents(command, 0), ...itemEvents(message(), 1)]);
  assert.equal(calls(partial).length, 0);
  assert.equal(partial.some(event => event.type === 'response.completed'), false);
  const doneOnly = await collect(guardClarificationStream(Readable.from([...itemEvents(command, 0).map(frame), 'data: [DONE]\n\n']), body));
  assert.equal(calls(eventsOf(doneOnly)).length, 0);
});

test('a trailing choice before a bare DONE produces only the native selector', async () => {
  const recovered = [];
  const initial = { type: 'response.created', response: { id: 'resp_test', model: 'offline', output: [] } };
  const raw = await collect(guardClarificationStream(Readable.from([
    ...[initial, ...itemEvents(command, 0), ...itemEvents(message(), 1)].map(frame), 'data: [DONE]\n\n',
  ]), body, { onRecovered: recovery => recovered.push(recovery) }));
  const result = eventsOf(raw);
  assert.deepEqual(recovered, [{ reason: 'done' }]);
  assert.deepEqual(calls(result).map(event => event.item.name), ['request_user_input']);
  assert.equal(result.at(-1).type, 'response.completed');
  assert.equal(result.at(-1).response.id, 'resp_test');
  assert.deepEqual(result.at(-1).response.output.map(item => item.type), ['message', 'function_call']);
  assert.doesNotMatch(raw, /touch task-started|\[DONE\]/);
});

test('named SSE frames still produce a choice when JSON omits the event type', async () => {
  const msg = message();
  const upstream = Readable.from([
    ...itemEvents(command, 0), ...itemEvents(msg, 1), completed([command, msg]),
  ].map(({ type, ...data }) => 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n'));
  const result = eventsOf(await collect(guardClarificationStream(responseStream(upstream), body)));
  assert.deepEqual(calls(result).map(event => event.item.name), ['request_user_input']);
  assert.equal(result.at(-1).type, 'response.completed');
  assert.equal(result.at(-1).response.id, 'resp_test');
});

test('an unfinished stream with a clear last choice pauses despite keepalives and never releases buffered commands',
  { timeout: 1000 }, async t => {
    const upstream = new PassThrough();
    const msg = { ...message(), content: [], status: 'in_progress' };
    upstream.write([...itemEvents(command, 0), { type: 'response.output_item.added', output_index: 1, item: msg },
      { type: 'response.output_text.delta', item_id: msg.id, output_index: 1, content_index: 0, delta: choice }].map(frame).join(''));
    const keepalive = setInterval(() => upstream.write(': ping\n\n'), 4);
    t.after(() => { clearInterval(keepalive); upstream.destroy(); });
    const recovered = [];
    const raw = await collect(guardClarificationStream(responseStream(upstream), body, {
      cancel: cause => { clearInterval(keepalive); upstream.destroy(cause); }, idleMs: 30,
      onRecovered: recovery => recovered.push(recovery),
    }));
    const result = eventsOf(raw);
    assert.deepEqual(recovered, [{ reason: 'idle' }]);
    assert.deepEqual(calls(result).map(event => event.item.name), ['request_user_input']);
    assert.equal(result.find(event => event.type === 'response.output_item.done' && event.item.id === msg.id).item.content[0].text, choice);
    assert.equal(result.at(-1).type, 'response.completed');
    assert.doesNotMatch(raw, /touch task-started/);
  });

test('newer nonquestion text prevents idle and bare DONE from reviving an earlier choice',
  { timeout: 1000 }, async t => {
    const upstream = new PassThrough();
    t.after(() => upstream.destroy());
    let cancelCount = 0;
    const result = collect(guardClarificationStream(responseStream(upstream), body, {
      cancel: cause => { cancelCount++; upstream.destroy(cause); }, idleMs: 40,
    }));
    const msg = message();
    const next = { ...message('我会继续检查代码。'), id: 'msg_followup' };
    upstream.write([...itemEvents(msg, 0), ...itemEvents(next, 1)].map(frame).join(''));
    await new Promise(resolve => setTimeout(resolve, 65));
    upstream.end('data: [DONE]\n\n');
    assert.equal(cancelCount, 0);
    assert.deepEqual(calls(eventsOf(await result)), []);
  });

test('a separately streamed example preface prevents bare DONE recovery', async () => {
  const raw = await collect(guardClarificationStream(Readable.from([
    ...[...itemEvents({ ...message('以下是示例：'), id: 'msg_preface' }, 0), ...itemEvents(message(), 1)].map(frame),
    'data: [DONE]\n\n',
  ]), body));
  assert.deepEqual(calls(eventsOf(raw)), []);
  assert.match(raw, /\[DONE\]/);
});

test('an upstream error after keepalives is preserved when there is no question to recover',
  { timeout: 1000 }, async t => {
    const upstream = new PassThrough();
    t.after(() => upstream.destroy());
    const original = new Error('ordinary offline failure');
    let cancelCount = 0;
    const result = collect(guardClarificationStream(responseStream(upstream), body, {
      cancel: cause => { cancelCount++; upstream.destroy(cause); }, idleMs: 10,
    }));
    const failed = assert.rejects(result, error => error === original);
    upstream.write(itemEvents(message('我会继续检查代码。'), 0).map(frame).join('') + ': ping\n\n');
    await new Promise(resolve => setTimeout(resolve, 25));
    upstream.destroy(original);
    await failed;
    assert.equal(cancelCount, 0);
  });

test('a source error keeps already streamed text and discards the still buffered command', async () => {
  const events = [];
  async function* source() {
    yield* itemEvents(command, 0).map(frame);
    yield frame({ type: 'response.output_text.delta', output_index: 1, item_id: 'msg_choice', delta: choice });
    throw new Error('fixture interrupted');
  }
  await assert.rejects(async () => {
    for await (const raw of guardClarificationStream(source(), body)) events.push(...eventsOf(raw));
  }, /fixture interrupted/);
  assert.deepEqual(events.map(event => event.type), ['response.output_text.delta']);
});

test('fragmented UTF-8, CRLF and multiline SSE data preserve the public question without duplication', async () => {
  const msg = message();
  const first = JSON.stringify({ type: 'response.output_text.delta', output_index: 0, item_id: msg.id, content_index: 0, delta: choice });
  const multiline = first.replace(',"output_index"', ',\r\ndata: "output_index"');
  const raw = 'data: ' + multiline + '\r\n\r\n' + frame({ type: 'response.output_item.done', output_index: 0, item: msg }) + frame(completed([msg]));
  const bytes = Buffer.from(raw);
  const result = eventsOf(await collect(guardClarificationStream(Readable.from(Array.from(bytes, byte => Buffer.from([byte]))), body)));
  assert.equal(calls(result).length, 1);
  assert.equal(result.filter(event => event.type === 'response.output_text.delta').map(event => event.delta).join(''), choice);
  assert.equal(result.at(-1).response.output[0].content[0].text, choice);
});

test('final output text and done text override incomplete deltas when detecting the choice', async () => {
  const msg = message();
  const result = await run([
    { type: 'response.output_text.delta', output_index: 0, item_id: msg.id, content_index: 0, delta: 'partial' },
    { type: 'response.output_item.done', output_index: 0, item: { ...msg, content: [{ type: 'output_text', text: 'intermediate' }] } },
    completed([msg]),
  ]);
  assert.equal(calls(result).length, 1);
  assert.equal(JSON.parse(calls(result)[0].item.arguments).questions[0].question, '这轮想优先推进哪个方向？');
});

test('gateways omitting full message content still use the streamed public text as a fallback', async () => {
  const msg = { ...message(), content: [] };
  const result = await run([
    { type: 'response.output_text.delta', output_index: 0, item_id: msg.id, delta: choice },
    { type: 'response.output_item.done', output_index: 0, item: msg }, completed([msg]),
  ]);
  assert.equal(calls(result).length, 1);
  assert.equal(calls(result)[0].item.name, 'request_user_input');
});

test('empty terminal text cannot erase an earlier question and release its command', async () => {
  const msg = message('');
  for (const fragment of [
    { type: 'response.output_text.delta', delta: choice },
    { type: 'response.content_part.done', part: { type: 'output_text', text: choice } },
  ]) {
    const result = await run([
      ...itemEvents(command, 0), { ...fragment, output_index: 1, item_id: msg.id },
      { type: 'response.output_text.done', output_index: 1, item_id: msg.id, text: ' ' },
      { type: 'response.output_item.done', output_index: 1, item: msg }, completed([command, msg]),
    ]);
    assert.deepEqual(calls(result).map(event => event.item.name), ['request_user_input']);
    assert.doesNotMatch(JSON.stringify(result), /call_command/);
  }
});

test('duplicate and reordered tool events release exactly one completed call and ignore late arguments', async () => {
  const [added, done] = itemEvents(command, 0);
  const delta = { type: 'response.function_call_arguments.delta', item_id: command.id, output_index: 0 };
  const result = await run([
    { ...delta, delta: 'partial' }, added, added, done, done, { ...delta, delta: 'late' },
    completed([{ ...command, arguments: '' }]),
  ]);
  assert.deepEqual(result.map(event => event.type), [
    'response.output_item.added', delta.type, 'response.output_item.done', 'response.completed',
  ]);
  assert.deepEqual(calls(result)[0].item, command);
});

test('a completed response cannot turn a pending or failed tool into an executable command', async () => {
  const [added] = itemEvents(command, 0);
  for (const output of [[], [added.item], [{ ...command, status: 'failed' }], [{ ...command, status: 'incomplete' }]]) {
    const events = [];
    const source = Readable.from([added, completed(output)].map(frame));
    await assert.rejects(async () => {
      for await (const chunk of guardClarificationStream(source, body)) events.push(...eventsOf(chunk));
    }, /工具调用/);
    assert.deepEqual(events, []);
  }
  const compatible = await run([added, completed([{ ...command, status: undefined }])]);
  assert.deepEqual(calls(compatible)[0].item, command);
});

test('an unsuccessful terminal tool cannot be upgraded by the final response snapshot', async () => {
  for (const type of ['function_call', 'custom_tool_call']) {
    const item = type === 'function_call' ? command : {
      id: 'ct_unfinished', type, call_id: 'call_unfinished', name: 'apply_patch', input: 'fixture-patch', status: 'completed',
    };
    for (const status of ['incomplete', 'failed']) {
      for (const finalStatus of [undefined, 'completed']) {
        const events = [];
        const source = Readable.from([
          ...itemEvents({ ...command, id: 'fc_earlier', call_id: 'call_earlier' }, 0),
          ...itemEvents({ ...item, status }, 1),
          completed([{ ...command, id: 'fc_earlier', call_id: 'call_earlier' }, { ...item, status: finalStatus }]),
        ].map(frame));
        await assert.rejects(async () => {
          for await (const chunk of guardClarificationStream(source, body)) events.push(...eventsOf(chunk));
        }, /工具调用/);
        assert.deepEqual(events, [], 'no call in the batch can run after an unsuccessful tool terminal event');
      }
    }
  }
});

test('reconstructed custom tool start does not repeat input already carried by its deltas', async () => {
  const custom = { id: 'ct_reconstructed', type: 'custom_tool_call', call_id: 'call_reconstructed',
    name: 'apply_patch', input: 'fixture-patch', status: 'completed' };
  const result = await run([
    { type: 'response.custom_tool_call_input.delta', output_index: 0, item_id: custom.id, delta: 'fixture-' },
    { type: 'response.custom_tool_call_input.delta', output_index: 0, item_id: custom.id, delta: 'patch' },
    completed([custom]),
  ]);
  let accumulated;
  for (const event of result) {
    if (event.type === 'response.output_item.added') accumulated = event.item.input;
    if (event.type === 'response.custom_tool_call_input.delta') accumulated += event.delta;
  }
  assert.equal(accumulated, custom.input);
  assert.equal(result.find(event => event.type === 'response.output_item.done').item.input, custom.input);
});

test('an executable item carried only by completed.output is also guarded', async () => {
  const result = await run([completed([command, message()])]);
  assert.equal(calls(result).length, 1);
  assert.equal(calls(result)[0].item.name, 'request_user_input');
  assert.equal(result.at(-1).response.output.some(item => item.name === 'exec_command'), false);
  const ordinary = await run([completed([command])]);
  assert.equal(calls(ordinary).length, 1);
  assert.equal(calls(ordinary)[0].item.name, 'exec_command');
});

test('a call finished by the final output snapshot receives each lifecycle event once', async () => {
  for (const initial of [[], [{ type: 'response.output_item.added', output_index: 0, item: { ...command, status: 'in_progress' } }],
    [{ type: 'response.function_call_arguments.delta', output_index: 0, item_id: command.id, delta: command.arguments }]]) {
    const result = await run([...initial, completed([command])]);
    assert.equal(result.filter(event => event.type === 'response.output_item.added').length, 1);
    assert.equal(result.filter(event => event.type === 'response.output_item.done').length, 1);
    assert.equal(result.find(event => event.type === 'response.output_item.added').item.id, command.id);
  }
});

test('item IDs reconcile missing or changed indexes with the terminal snapshot without duplicating messages or questions', async () => {
  const msg = message();
  for (const index of [undefined, 4]) {
    const result = await run([
      ...itemEvents(command, index), ...itemEvents(msg, index === undefined ? undefined : 7), completed([command, msg]),
    ]);
    assert.equal(calls(result).length, 1);
    assert.equal(JSON.parse(calls(result)[0].item.arguments).questions.length, 1);
    assert.equal(result.at(-1).response.output.length, 2);
    assert.equal(result.at(-1).response.output.filter(item => item.type === 'message').length, 1);
    assert.equal(result.at(-1).response.output[0].id, msg.id);
    assert.equal(result.find(event => event.type === 'response.output_item.done' && event.item.id === msg.id).output_index, 0);
  }
});

test('a weak final snapshot does not erase accumulated function arguments or custom tool input', async () => {
  const custom = { id: 'ct_test', type: 'custom_tool_call', call_id: 'call_custom', name: 'apply_patch', input: 'fixture-patch', status: 'completed' };
  for (const [item, field, eventType] of [[command, 'arguments', 'function_call_arguments'], [custom, 'input', 'custom_tool_call_input']]) {
    for (const finalValue of [undefined, '']) {
      const initial = { ...item, status: 'in_progress', [field]: '' };
      const final = { ...item, [field]: finalValue };
      const result = await run([
        { type: 'response.output_item.added', output_index: 0, item: initial },
        { type: 'response.' + eventType + '.delta', item_id: item.id, output_index: 0, delta: item[field].slice(0, 4) },
        { type: 'response.' + eventType + '.delta', item_id: item.id, output_index: 0, delta: item[field].slice(4) },
        completed([final]),
      ]);
      assert.equal(result.find(event => event.type === 'response.output_item.done').item[field], item[field]);
      assert.equal(result.at(-1).response.output[0][field], item[field]);
      assert.equal(result.filter(event => event.type === 'response.output_item.added').length, 1);
    }
  }
});

test('complete argument and item events take priority over partial deltas when the final snapshot is weak', async () => {
  for (const event of [
    { type: 'response.function_call_arguments.done', item_id: command.id, output_index: 0, arguments: command.arguments },
    { type: 'response.output_item.done', output_index: 0, item: command },
  ]) {
    const result = await run([
      { type: 'response.output_item.added', output_index: 0, item: { ...command, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: command.id, output_index: 0, delta: 'partial' },
      event, completed([{ ...command, arguments: '' }]),
    ]);
    assert.equal(calls(result)[0].item.arguments, command.arguments);
    assert.equal(result.at(-1).response.output[0].arguments, command.arguments);
  }
});

test('custom tools and their argument deltas are withheld when a plain-text choice appears', async () => {
  const custom = { id: 'ct_patch', type: 'custom_tool_call', call_id: 'call_patch', name: 'apply_patch', input: 'private-patch', status: 'completed' };
  const result = await run([...itemEvents(custom, 0),
    { type: 'response.custom_tool_call_input.delta', output_index: 0, item_id: custom.id, delta: 'private-patch' },
    ...itemEvents(message(), 1), completed([custom, message()])]);
  assert.equal(JSON.stringify(result).includes('private-patch'), false);
  assert.equal(calls(result)[0].item.name, 'request_user_input');
});

test('tool discovery supports additional_tools namespaces while tool_choice none and absent tools leave bytes unchanged', async () => {
  const additional = { input: [{ type: 'additional_tools', tools: body.tools }] };
  assert.equal(calls(await run([...itemEvents(message(), 0), completed([message()])], additional))[0].item.namespace, 'message_user');
  const raw = ': fixture keepalive\r\n\r\n' + frame(completed([message()]));
  for (const input of [{}, { ...body, tool_choice: 'none' }]) {
    assert.equal(await collect(guardClarificationStream(Readable.from([raw.slice(0, 15), raw.slice(15)]), input)), raw);
  }
});

test('hidden reasoning and tool output are never used to generate questions', async () => {
  const reasoning = { id: 'rs_private', type: 'reasoning', summary: [{ type: 'summary_text', text: choice }] };
  const result = await run([...itemEvents(reasoning, 0), completed([reasoning])]);
  assert.equal(calls(result).length, 0);
  assert.deepEqual(result.at(-1).response.output, [reasoning]);
});
