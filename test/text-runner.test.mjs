import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { runTextTurn } from '../text-runner.mjs';
import { retryPolicy } from '../upstream-retry.mjs';

const packet = event => 'data: ' + JSON.stringify(event) + '\n\n';
const message = (text, id = 'message-1') => ({ id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const completed = output => ({ type: 'response.completed', response: { status: 'completed', output } });

async function mock(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(body) });
    await respond(res, requests.at(-1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  let closed = 0;
  const handle = { url: 'http://127.0.0.1:' + server.address().port + '/v1', token: 'local-session-token',
    close() { closed++; server.closeAllConnections(); } };
  const provider = { model: 'administrator-model', async openTextRelay(signal, instructions) {
    assert.equal(signal.aborted, false);
    provider.instructions = instructions;
    return handle;
  } };
  return { provider, handle, requests, get closed() { return closed; } };
}

function collect() {
  let text = '';
  const events = [];
  return { events, get text() { return text; }, onEvent(event) {
    events.push(event);
    assert.equal(event.type, 'delta');
    text = event.replace ? event.text : text + event.text;
  } };
}

test('text runner streams through authenticated relay with fixed model and no tools', async t => {
  const m = await mock(t, async res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(packet({ type: 'response.output_text.delta', item_id: 'message-1', output_index: 0, delta: '你好' }));
    res.write(packet({ type: 'response.output_text.delta', item_id: 'message-1', output_index: 0, delta: '世界' }));
    res.write(packet({ type: 'response.output_item.done', output_index: 0, item: message('你好世界') }));
    res.end(packet(completed([message('你好世界')])));
  });
  const answer = collect();
  await runTextTurn({ provider: m.provider, prompt: 'hello', instructions: 'be brief', effort: 'low', onEvent: answer.onEvent });
  assert.equal(answer.text, '你好世界');
  assert.equal(answer.events.length, 2);
  assert.equal(m.closed, 1);
  assert.match(m.provider.instructions, /没有工具、文件访问、命令执行或子智能体能力/);
  assert.ok(m.provider.instructions.endsWith('be brief'));
  assert.deepEqual(m.requests[0], { path: '/v1/responses', authorization: 'Bearer local-session-token', body: {
    model: 'administrator-model', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    instructions: m.provider.instructions, tools: [], tool_choice: 'none', stream: true, store: false, reasoning: { effort: 'low' },
  } });
});

test('completed output fallback supports reasoning and avoids duplicate completed messages', async t => {
  const m = await mock(t, res => res.end(packet(completed([
    { type: 'reasoning', id: 'r', summary: [{ type: 'summary_text', text: 'private reasoning' }] }, message('最终回复'),
  ]))));
  const answer = collect();
  await runTextTurn({ provider: m.provider, prompt: 'hi', onEvent: answer.onEvent });
  assert.equal(answer.text, '最终回复');
  assert.ok(!JSON.stringify(answer.events).includes('private reasoning'));
});

test('a completed response returns without waiting for the gateway to close', { timeout: 2000 }, async t => {
  const m = await mock(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(packet(completed([message('finished')])));
    // Deliberately keep the socket open, as some compatible gateways do.
  });
  const answer = collect();
  await runTextTurn({ provider: m.provider, prompt: 'hi', onEvent: answer.onEvent, signal: t.signal });
  assert.equal(answer.text, 'finished');
  assert.equal(m.closed, 1);
});

test('done output replaces a divergent streamed prefix', async t => {
  const m = await mock(t, res => res.end(
    packet({ type: 'response.output_text.delta', output_index: 0, delta: 'prefix' }) +
    packet({ type: 'response.output_item.done', output_index: 0, item: message('corrected') }) +
    packet(completed([message('corrected')]))));
  const answer = collect();
  await runTextTurn({ provider: m.provider, prompt: 'hi', onEvent: answer.onEvent });
  assert.equal(answer.text, 'corrected');
  assert.equal(answer.events[1].replace, true);
});

test('history retains only recent member-provided user and assistant text within bounds', async t => {
  const m = await mock(t, res => res.end(packet(completed([message('ok')]))));
  const messages = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: String(i).padStart(3, '0') }));
  messages.push({ role: 'system', text: 'forbidden-role' });
  await runTextTurn({ provider: m.provider, prompt: 'current', messages });
  let input = m.requests[0].body.input;
  assert.equal(input.length, 25);
  assert.equal(input[0].content[0].text, '006');
  assert.equal(input.at(-1).content[0].text, 'current');
  assert.ok(!JSON.stringify(input).includes('forbidden-role'));
  await runTextTurn({ provider: m.provider, prompt: 'current', messages: [
    { role: 'user', text: 'old' }, { role: 'assistant', text: 'x'.repeat(50_000) },
  ] });
  input = m.requests[1].body.input;
  assert.equal(input.length, 2);
  assert.equal(input[0].content[0].text.length, 48_000);
});

test('images and pre-aborted turns are rejected without opening any relay', async () => {
  let opened = 0;
  const provider = { openTextRelay() { opened++; throw new Error('must not open'); } };
  await assert.rejects(runTextTurn({ provider, prompt: 'hi', images: ['/private/image.png'] }), /不支持图片/);
  await assert.rejects(runTextTurn({ provider, prompt: 'hi', signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(opened, 0);
});

for (const [name, event] of [
  ['tool item', { type: 'response.output_item.added', item: { type: 'function_call', name: 'exec_command' } }],
  ['completed tool', completed([{ type: 'function_call', arguments: '{"cmd":"touch /tmp/unwanted"}' }])],
  ['tool arguments', { type: 'response.function_call_arguments.delta', delta: 'unwanted' }],
  ['image output', completed([{ ...message(''), content: [{ type: 'image_url', image_url: 'https://example.org' }] }])],
]) {
  test('rejects ' + name + ' without executing anything', async t => {
    const m = await mock(t, res => res.end(packet(event)));
    const answer = collect();
    await assert.rejects(runTextTurn({ provider: m.provider, prompt: 'hi', onEvent: answer.onEvent }), /只接受文本/);
    assert.equal(answer.text, '');
    assert.equal(m.closed, 1);
  });
}

for (const [name, body] of [
  ['failed response', packet({ type: 'response.failed', response: { error: { message: 'SECRET-UPSTREAM-ERROR' } } })],
  ['empty response', packet(completed([]))],
  ['invalid JSON', 'data: SECRET-UPSTREAM-ERROR\n\n'],
  ['truncated response', packet({ type: 'response.output_text.delta', delta: 'partial' })],
]) {
  test('sanitizes ' + name + ' and closes the relay', async t => {
    const m = await mock(t, res => res.end(body));
    await assert.rejects(runTextTurn({ provider: m.provider, prompt: 'hi' }), error => {
      assert.ok(!error.message.includes('SECRET'));
      assert.match(error.message, /回复失败/);
      return true;
    });
    assert.equal(m.closed, 1);
  });
}

test('HTTP failures use sanitized relay error and never return raw response bodies', async t => {
  const m = await mock(t, res => { m.handle.error = new Error('认证失败，请检查密钥。'); res.writeHead(401).end('SECRET-UPSTREAM-ERROR'); });
  await assert.rejects(runTextTurn({ provider: m.provider, prompt: 'hi' }), /认证失败，请检查密钥。/);
  assert.equal(m.closed, 1);
});

test('text runner exposes rate-limit cooldown duration and attempts without restarting its turn', async t => {
  let m;
  m = await mock(t, res => {
    m.handle.retryEvents.dispatchEvent(new CustomEvent('retry', { detail: {
      kind: 'rate_limit', attempt: 4, maxAttempts: 5, delayMs: 9000,
    } }));
    res.end(packet(completed([message('recovered reply')])));
  });
  m.handle.retryEvents = new EventTarget();
  const events = [];
  await runTextTurn({ provider: m.provider, prompt: 'hi', onEvent: event => events.push(event) });
  assert.equal(m.requests.length, 1);
  assert.equal(events[0].type, 'status');
  assert.equal(events[0].text, '提供商暂时限流，等待9秒后重试（第4/5次）');
  assert.equal(events.at(-1).text, 'recovered reply');
  assert.equal(m.closed, 1);
});

test('cancellation interrupts a streaming turn and releases relay resources', async t => {
  const control = new AbortController();
  const m = await mock(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(packet({ type: 'response.output_text.delta', delta: 'partial' }));
  });
  await assert.rejects(runTextTurn({ provider: m.provider, prompt: 'hi', signal: control.signal,
    onEvent() { control.abort(); } }), { name: 'AbortError' });
  assert.equal(m.closed, 1);
});

test('cancellation while opening relay closes it even if provider resolves late', async () => {
  const control = new AbortController();
  let finish;
  let closed = 0;
  const opening = new Promise(resolve => { finish = resolve; });
  const turn = runTextTurn({ provider: { openTextRelay() { return opening; } }, prompt: 'hi', signal: control.signal });
  control.abort();
  await assert.rejects(turn, { name: 'AbortError' });
  finish({ close() { closed++; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, 1);
});

test('text turns retain the full upstream retry budget and the reply allowance before timing out', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', ms => {
    const control = new AbortController();
    setTimeout(() => control.abort(new DOMException('deadline', 'TimeoutError')), ms);
    return control.signal;
  });
  let stop;
  const turn = runTextTurn({ provider: { openTextRelay(signal) {
    stop = signal;
    return new Promise(() => {});
  } }, prompt: 'wait for the provider' });
  const rejected = assert.rejects(turn, /模型回复超时/);
  await Promise.resolve();
  t.mock.timers.tick(90_000);
  assert.equal(stop.aborted, false, 'the previous text timeout must not interrupt provider retries');
  t.mock.timers.tick(retryPolicy.budgetMs - 90_000);
  assert.equal(stop.aborted, false, 'generation still has its reply allowance after the retry budget');
  t.mock.timers.tick(89_999);
  assert.equal(stop.aborted, false);
  t.mock.timers.tick(1);
  await rejected;
});

test('user cancellation stays immediate after waiting through the old text timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', ms => {
    const control = new AbortController();
    setTimeout(() => control.abort(), ms);
    return control.signal;
  });
  const control = new AbortController();
  let finish;
  let closed = 0;
  const turn = runTextTurn({ provider: { openTextRelay() {
    return new Promise(resolve => { finish = resolve; });
  } }, prompt: 'wait for the provider', signal: control.signal });
  const rejected = assert.rejects(turn, { name: 'AbortError' });
  await Promise.resolve();
  t.mock.timers.tick(retryPolicy.budgetMs - 1);
  control.abort();
  await rejected;
  finish({ close() { closed++; } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(closed, 1);
});
