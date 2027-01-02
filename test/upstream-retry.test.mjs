import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryAfter, withUpstreamRetry } from '../upstream-retry.mjs';

const transient = (extra = {}) => Object.assign(new Error('temporary'), { retryable: true, ...extra });

test('transient upstream errors get three total attempts with short bounded waits', async () => {
  let attempts = 0, clock = 0;
  const waits = [], notices = [];
  const result = await withUpstreamRetry(async () => {
    attempts++;
    if (attempts < 3) throw transient({ retryAfterMs: attempts === 2 ? 3000 : 0 });
    return 'success';
  }, { now: () => clock, sleep: async ms => { clock += ms; waits.push(ms); }, onRetry: value => notices.push(value) });
  assert.equal(result, 'success');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 3000]);
  assert.deepEqual(notices.map(value => value.attempt), [2, 3]);
});

test('persistent failures exhaust the attempt limit without restarting a workspace turn', async () => {
  let calls = 0;
  await assert.rejects(withUpstreamRetry(async () => { calls++; throw transient(); }, { sleep: async () => {} }),
    error => error.upstreamRetryExhausted === true);
  assert.equal(calls, 3);
});

test('authentication, quota and validation errors are returned without retries', async () => {
  for (const error of [new Error('authentication'), Object.assign(new Error('quota'), { retryable: false })]) {
    let calls = 0;
    await assert.rejects(withUpstreamRetry(async () => { calls++; throw error; }), error);
    assert.equal(calls, 1);
  }
});

test('a long Retry-After ends promptly instead of sleeping through a provider outage', async () => {
  let calls = 0;
  await assert.rejects(withUpstreamRetry(async () => { calls++; throw transient({ retryAfterMs: 60_000 }); },
    { sleep: async () => assert.fail('must not wait') }), error => error.upstreamRetryExhausted === true);
  assert.equal(calls, 1);
});

test('the total budget interrupts a stalled attempt and includes previous attempt time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const done = withUpstreamRetry(signal => {
    calls++;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const rejected = assert.rejects(done, error => error.upstreamRetryExhausted === true);
  t.mock.timers.tick(60_000);
  await rejected;
  assert.equal(calls, 1);
  let clock = 0;
  calls = 0;
  await assert.rejects(withUpstreamRetry(async () => { calls++; clock += 31_000; throw transient(); },
    { now: () => clock, sleep: async ms => { clock += ms; } }), error => error.upstreamRetryExhausted === true);
  assert.equal(calls, 2);
});

test('a summary can own a longer fixed deadline without being mislabeled as exhausted retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0, settled = false;
  const reason = Object.assign(new Error('summary timeout'), { compactionTimeout: true });
  const done = withUpstreamRetry(signal => {
    calls++;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, { deadline: 110_000, now: () => 0, timeoutError: () => reason });
  done.then(() => { settled = true; }, () => { settled = true; });
  const rejected = assert.rejects(done, error => error === reason && !error.upstreamRetryExhausted);
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(50_000);
  await rejected;
  assert.equal(calls, 1);
});

test('parameter negotiation cannot renew a summary phase deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0, signal;
  const validation = new Error('unsupported option');
  const reason = Object.assign(new Error('summary timeout'), { compactionTimeout: true });
  const options = { deadline: 110_000, now: () => clock, timeoutError: () => reason };
  await assert.rejects(withUpstreamRetry(async () => { clock = 80_000; throw validation; }, options), validation);
  const done = withUpstreamRetry(stop => {
    signal = stop;
    return new Promise((resolve, reject) => stop.addEventListener('abort', () => reject(stop.reason), { once: true }));
  }, options);
  const rejected = assert.rejects(done, error => error === reason);
  t.mock.timers.tick(29_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await rejected;
});

test('canceling retry backoff prevents another upstream request', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(withUpstreamRetry(async () => { calls++; throw transient(); }, {
    signal: controller.signal, onRetry: () => controller.abort(),
  }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('a successful response is never replayed even if its later stream fails', async () => {
  let calls = 0;
  const response = await withUpstreamRetry(async () => {
    calls++;
    return { async *[Symbol.asyncIterator]() { yield 'partial output'; throw transient(); } };
  });
  await assert.rejects(async () => { for await (const chunk of response) assert.equal(chunk, 'partial output'); });
  assert.equal(calls, 1);
});

test('parameter negotiation shares its transient retry allowance across attempts', async () => {
  const state = { retries: 0 };
  let calls = 0;
  const validation = new Error('unsupported parameter');
  await assert.rejects(withUpstreamRetry(async () => {
    calls++;
    if (calls < 3) throw transient();
    throw validation;
  }, { state, sleep: async () => {} }), validation);
  assert.equal(state.retries, 2);
  await assert.rejects(withUpstreamRetry(async () => { calls++; throw transient(); },
    { state, sleep: async () => assert.fail('retry allowance was already spent') }),
  error => error.upstreamRetryExhausted === true);
  assert.equal(calls, 4);
});

test('Retry-After accepts bounded numeric and date values without trusting raw error text', () => {
  assert.equal(retryAfter('2.5'), 2500);
  assert.equal(retryAfter('Thu, 01 Jan 1970 00:00:05 GMT', 1000), 4000);
  assert.equal(retryAfter(undefined), 0);
  assert.equal(retryAfter('invalid'), 0);
});
