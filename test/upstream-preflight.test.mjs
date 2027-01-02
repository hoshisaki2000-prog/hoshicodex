import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { primeModelStream } from '../upstream-preflight.mjs';

const frame = value => 'data: ' + JSON.stringify(value) + '\n\n';
const collect = async stream => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
};
const failure = () => Object.assign(new Error('safe upstream failure'), { retryable: true });

test('an empty SSE prelude is withheld and a transient failure closes the original stream', async () => {
  const upstream = Readable.from([frame({ type: 'response.created' }), frame({ type: 'response.failed' })]);
  await assert.rejects(primeModelStream(upstream, failure), /safe upstream failure/);
  assert.equal(upstream.destroyed, true);
});

test('a generated tool boundary is replayed once and later failures never cause another preflight', async () => {
  const first = frame({ type: 'response.output_item.added', item: { type: 'function_call' } });
  const later = frame({ type: 'response.failed' });
  let classified = 0;
  const source = await primeModelStream(Readable.from([first, later]), () => { classified++; return failure(); });
  assert.equal(await collect(source), first + later);
  assert.equal(classified, 0);
});

test('fragmented UTF-8, hidden reasoning and Chat JSON completions survive preflight unchanged', async () => {
  for (const text of [frame({ type: 'response.reasoning.delta', delta: '离线🌙' }),
    JSON.stringify({ choices: [{ message: { content: '离线🌙' }, finish_reason: 'stop' }] })]) {
    const source = Readable.from(Array.from(Buffer.from(text), value => Buffer.from([value])));
    const result = await primeModelStream(source, failure);
    assert.equal(await collect(result), text);
  }
});

test('named reasoning progress is a replay barrier before any later upstream failure', async () => {
  const first = 'event: response.reasoning_summary_text.delta\ndata: {"delta":"offline fixture"}\n\n';
  const last = frame({ type: 'response.failed' });
  let classified = 0;
  const source = await primeModelStream(Readable.from([first, last]), () => { classified++; return failure(); });
  assert.equal(source.outputStarted, true);
  assert.equal(await collect(source), first + last);
  assert.equal(classified, 0, 'generated reasoning cannot be replayed by a preflight retry');
});

test('destroying a preflight stream cancels a pending upstream read immediately', async () => {
  const upstream = new PassThrough();
  upstream.write(frame({ type: 'response.output_text.delta', delta: 'partial' }));
  const source = await primeModelStream(upstream, failure);
  const reading = collect(source).catch(() => {});
  await setImmediate();
  source.destroy(new Error('offline stop'));
  await reading;
  assert.equal(upstream.destroyed, true);
});

test('transport metadata alone cannot complete the model prelude', async () => {
  const upstream = new PassThrough();
  let completed = false;
  const pending = primeModelStream(upstream, failure).then(source => { completed = true; return source; });
  upstream.write(': heartbeat\n\n' + frame({ type: 'response.created' }) + frame({ type: 'response.in_progress' }));
  await setImmediate();
  assert.equal(completed, false);
  upstream.write(frame({ type: 'response.completed' }));
  const source = await pending;
  source.destroy();
});

test('a broken connection before generation is safe to retry without leaking transport errors', async () => {
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE']) {
    const upstream = Readable.from((async function* () {
      yield frame({ type: 'response.created' });
      throw Object.assign(new Error('private transport details'), { code });
    })());
    await assert.rejects(primeModelStream(upstream, failure), error => {
      assert.equal(error.retryable, true);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(upstream.destroyed, true);
  }
});

test('an empty or metadata-only response ending before generation is retryable', async () => {
  for (const chunks of [[], [frame({ type: 'response.created' })]]) {
    await assert.rejects(primeModelStream(Readable.from(chunks), failure), error => error.retryable === true);
  }
});

test('complete terminal events at EOF survive preflight without a final SSE delimiter', async () => {
  for (const event of [
    { type: 'response.completed', response: { status: 'completed', output: [] } },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]) {
    for (const suffix of ['', '\n', '\r\n']) {
      const text = frame({ type: 'response.created' }) + 'data: ' + JSON.stringify(event) + suffix;
      const upstream = Readable.from(Array.from(Buffer.from(text), byte => Buffer.from([byte])));
      assert.equal(await collect(await primeModelStream(upstream, failure)), text);
    }
  }
});

test('a terminal failure at EOF retains its classification and an unfinished event remains retryable', async () => {
  const upstream = Readable.from(['data: ' + JSON.stringify({ type: 'response.failed' })]);
  await assert.rejects(primeModelStream(upstream, failure), /safe upstream failure/);
  for (const tail of [
    'data: ' + JSON.stringify({ type: 'response.created' }),
    'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'private partial reply' }),
    'data: {"type":"response.completed","private":"unfinished',
  ]) {
    await assert.rejects(primeModelStream(Readable.from([tail]), failure), error => {
      assert.equal(error.retryable, true);
      assert.doesNotMatch(error.message, /private|unfinished/);
      return true;
    });
  }
});
