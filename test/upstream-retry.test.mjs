import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryAfter, upstreamRetryStatus, withUpstreamRetry } from '../upstream-retry.mjs';
import { upstreamDiagnostics, upstreamError } from '../upstream-errors.mjs';

const transient = (extra = {}) => Object.assign(new Error('temporary'), { retryable: true, ...extra });

test('transient upstream errors can recover after short bounded waits', async () => {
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

test('persistent failures exhaust fifteen total attempts without restarting a workspace turn', async () => {
  let calls = 0, clock = 0;
  const waits = [];
  await assert.rejects(withUpstreamRetry(async () => { calls++; throw transient(); }, {
    now: () => clock, sleep: async ms => { clock += ms; waits.push(ms); },
  }), error => error.upstreamRetryExhausted === true);
  assert.equal(calls, 15);
  assert.equal(clock, 84_000);
  assert.ok(waits.every(ms => ms <= 8000));
});

test('HTTP 409 upstream errors can recover on the fifteenth attempt without ending the task', async () => {
  const source = upstreamError(409, { error: { type: 'upstream_error', message: 'Upstream request failed' } });
  let calls = 0, clock = 0;
  const notices = [];
  const result = await withUpstreamRetry(async () => {
    if (++calls < 15) throw source;
    return 'recovered';
  }, { now: () => clock, sleep: async ms => { clock += ms; }, onRetry: detail => notices.push(detail) });
  assert.equal(result, 'recovered');
  assert.equal(calls, 15);
  assert.equal(notices.length, 14);
  assert.deepEqual(notices.map(detail => detail.attempt), Array.from({ length: 14 }, (_, index) => index + 2));
  assert.ok(notices.every(detail => detail.maxAttempts === 15));
  assert.equal(clock, 84_000);
});

test('authentication, quota and validation errors are returned without retries', async () => {
  for (const error of [new Error('authentication'), Object.assign(new Error('quota'), { retryable: false })]) {
    let calls = 0;
    await assert.rejects(withUpstreamRetry(async () => { calls++; throw error; }), error);
    assert.equal(calls, 1);
  }
});

test('temporary upstream failures honor long Retry-After delays within the three-minute budget', async () => {
  for (const retryAfterMs of [9000, 60_000, 120_000]) {
    let calls = 0, clock = 0;
    const waits = [];
    const result = await withUpstreamRetry(async () => {
      if (++calls === 1) throw transient({ retryAfterMs });
      return 'recovered';
    }, { now: () => clock, sleep: async ms => { clock += ms; waits.push(ms); } });
    assert.equal(result, 'recovered');
    assert.equal(calls, 2);
    assert.deepEqual(waits, [retryAfterMs]);
  }
});

test('temporary rate limits can recover on the fifteenth attempt with bounded waits', async () => {
  let calls = 0, clock = 0;
  const waits = [], notices = [];
  const result = await withUpstreamRetry(async () => {
    calls++;
    if (calls < 15) throw transient({ rateLimited: true });
    return 'recovered';
  }, { now: () => clock, sleep: async ms => { clock += ms; waits.push(ms); },
    onRetry: value => notices.push(value) });
  assert.equal(result, 'recovered');
  assert.equal(calls, 15);
  assert.deepEqual(waits, [2000, 4000, 8000, ...Array(11).fill(10_000)]);
  assert.deepEqual(notices.map(({ attempt, maxAttempts, kind }) => [attempt, maxAttempts, kind]),
    Array.from({ length: 14 }, (_, index) => [index + 2, 15, 'rate_limit']));
});

test('rate limits honor a longer Retry-After within the original request budget', async () => {
  let calls = 0, clock = 0;
  const waits = [];
  await withUpstreamRetry(async () => {
    if (++calls === 1) throw transient({ rateLimited: true, retryAfterMs: 45_000 });
    return 'recovered';
  }, { now: () => clock, sleep: async ms => { clock += ms; waits.push(ms); } });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [45_000]);
});

test('persistent rate limits stop after fifteen attempts without restarting the task', async () => {
  let calls = 0, clock = 0;
  await assert.rejects(withUpstreamRetry(async () => {
    calls++;
    throw transient({ rateLimited: true });
  }, { now: () => clock, sleep: async ms => { clock += ms; } }),
  error => error.rateLimited && error.upstreamRetryExhausted);
  assert.equal(calls, 15);
  assert.equal(clock, 124_000);
});

test('long cooldowns wait through the remaining absolute budget before ending the task', async () => {
  for (const rateLimited of [false, true]) {
    for (const retryAfterMs of [160_000, 180_000, 240_000]) {
      let calls = 0, clock = 0;
      const waits = [];
      const source = upstreamError(rateLimited ? 429 : 409, { error: { type: rateLimited
        ? 'rate_limit_error' : 'upstream_error', message: 'Upstream request failed' } });
      source.retryAfterMs = retryAfterMs;
      await assert.rejects(withUpstreamRetry(async () => {
        calls++;
        clock += 20_000;
        throw source;
      }, { now: () => clock, sleep: async ms => { clock += ms; waits.push(ms); } }), error => {
        assert.equal(error.upstreamRetryExhausted, true);
        assert.deepEqual(upstreamDiagnostics(error), upstreamDiagnostics(source));
        return true;
      });
      assert.equal(calls, 1);
      assert.equal(clock, 180_000);
      assert.deepEqual(waits, [160_000]);
    }
  }
});

test('quota failures do not wait or consume the rate-limit allowance', async () => {
  let calls = 0;
  const error = Object.assign(new Error('quota'), { retryable: false, quotaExceeded: true });
  await assert.rejects(withUpstreamRetry(async () => { calls++; throw error; },
    { sleep: async () => assert.fail('quota cannot recover through retries') }), error);
  assert.equal(calls, 1);
});

test('canceling a rate-limit cooldown prevents the pending request from being replayed', async () => {
  const control = new AbortController();
  let calls = 0;
  await assert.rejects(withUpstreamRetry(async () => {
    calls++;
    throw transient({ rateLimited: true, retryAfterMs: 45_000 });
  }, { signal: control.signal, onRetry() { control.abort(); } }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('the same deadline cancels a cooldown with a retry timeout rather than a user stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = upstreamError(429, { error: { code: 'rate_limit_exceeded',
    message: 'private upstream detail' } });
  let waiting;
  const ready = new Promise(resolve => { waiting = resolve; });
  const done = withUpstreamRetry(async () => { throw source; }, {
    now: () => 0,
    sleep(ms, stop) {
      waiting();
      return new Promise((resolve, reject) => stop.addEventListener('abort', () => reject(stop.reason), { once: true }));
    },
  });
  const rejected = assert.rejects(done, error => {
    assert.equal(error.upstreamRetryExhausted, true);
    assert.notEqual(error.name, 'AbortError');
    assert.deepEqual(upstreamDiagnostics(error), upstreamDiagnostics(source));
    assert.doesNotMatch(JSON.stringify(upstreamDiagnostics(error)), /private/);
    return true;
  });
  await ready;
  t.mock.timers.tick(180_000);
  await rejected;
});

test('a budget exhausted between attempts retains the last trusted upstream diagnostics', async () => {
  let clock = 0, calls = 0;
  const source = upstreamError(503, { error: { code: 'provider_overloaded', type: 'server_error' } });
  await assert.rejects(withUpstreamRetry(async () => { calls++; throw source; }, {
    now: () => clock, budgetMs: 5000, sleep: async () => { clock = 5000; },
  }), error => {
    assert.equal(error.upstreamRetryExhausted, true);
    assert.deepEqual(upstreamDiagnostics(error), upstreamDiagnostics(source));
    return true;
  });
  assert.equal(calls, 1);
});

test('a stalled follow-up attempt keeps diagnostics from the preceding upstream failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = upstreamError(503, { error: { code: 'server_error' } });
  let calls = 0, ready;
  const started = new Promise(resolve => { ready = resolve; });
  const done = withUpstreamRetry(async signal => {
    if (++calls === 1) throw source;
    ready();
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, { now: () => 0, sleep: async () => {} });
  const rejected = assert.rejects(done, error => {
    assert.equal(error.upstreamRetryExhausted, true);
    assert.deepEqual(upstreamDiagnostics(error), upstreamDiagnostics(source));
    return true;
  });
  await started;
  t.mock.timers.tick(180_000);
  await rejected;
  assert.equal(calls, 2);
});

test('an external summary timeout inherits diagnostics while user cancellation stays unchanged', async () => {
  for (const summary of [true, false]) {
    const source = upstreamError(429, { error: { code: 'rate_limit_exceeded' } });
    const control = new AbortController();
    const reason = summary ? Object.assign(new Error('summary timeout'), { compactionTimeout: true })
      : new DOMException('Canceled', 'AbortError');
    await assert.rejects(withUpstreamRetry(async () => { throw source; }, {
      signal: control.signal, onRetry() { control.abort(reason); },
      sleep: async () => { throw reason; },
    }), error => {
      assert.equal(error, reason);
      assert.deepEqual(upstreamDiagnostics(error), summary ? upstreamDiagnostics(source) : undefined);
      return true;
    });
  }
});

test('parameter negotiation preserves diagnostics when its shared request budget ends', async () => {
  const source = upstreamError(400, { error: { code: 'unsupported_parameter', param: 'reasoning.effort' } });
  const state = { retries: 0 };
  await assert.rejects(withUpstreamRetry(async () => { throw source; }, { state, deadline: 5000, now: () => 0 }), source);
  await assert.rejects(withUpstreamRetry(async () => assert.fail('the budget is already exhausted'), {
    state, deadline: 5000, now: () => 5000,
  }), error => {
    assert.equal(error.upstreamRetryExhausted, true);
    assert.deepEqual(upstreamDiagnostics(error), upstreamDiagnostics(source));
    return true;
  });
});

test('retry status distinguishes rate-limit waits and reports bounded safe counts', () => {
  assert.equal(upstreamRetryStatus({ kind: 'rate_limit', attempt: 4, maxAttempts: 5, delayMs: 8500 }),
    '提供商暂时限流，等待9秒后重试（第4/5次）');
  assert.equal(upstreamRetryStatus({ attempt: 3, maxAttempts: 3, delayMs: 2000 }),
    '上游暂时不可用，正在进行第三次尝试，共三次');
  assert.equal(upstreamRetryStatus({ kind: 'rate_limit', attempt: 'private', maxAttempts: Infinity, delayMs: 'secret' }),
    '提供商暂时限流，等待2秒后重试（第2/15次）');
  assert.equal(upstreamRetryStatus(null), '上游暂时不可用，正在进行第二次尝试，共十五次');
  assert.equal(upstreamRetryStatus({ kind: 'rate_limit', attempt: 15, maxAttempts: 15, delayMs: 10_000 }),
    '提供商暂时限流，等待10秒后重试（第15/15次）');
  assert.equal(upstreamRetryStatus({ attempt: 15, maxAttempts: 15 }),
    '上游暂时不可用，正在进行第十五次尝试，共十五次');
  assert.equal(upstreamRetryStatus({ kind: 'rate_limit', attempt: 2, maxAttempts: 15, delayMs: 120_000 }),
    '提供商暂时限流，等待120秒后重试（第2/15次）');
});

test('the total budget interrupts a stalled attempt and includes previous attempt time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0, settled = false;
  const done = withUpstreamRetry(signal => {
    calls++;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, { now: () => 0 });
  done.then(() => { settled = true; }, () => { settled = true; });
  const rejected = assert.rejects(done, error => error.upstreamRetryExhausted === true);
  t.mock.timers.tick(120_000);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(59_999);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(calls, 1);
  let clock = 0;
  calls = 0;
  await assert.rejects(withUpstreamRetry(async () => { calls++; clock += 31_000; throw transient(); },
    { budgetMs: 60_000, now: () => clock, sleep: async ms => { clock += ms; } }), error => error.upstreamRetryExhausted === true);
  assert.equal(calls, 2);
});

test('a summary can own its fixed deadline without being mislabeled as exhausted retries', async t => {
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
  }, { state, attempts: 3, sleep: async () => {} }), validation);
  assert.equal(state.retries, 2);
  await assert.rejects(withUpstreamRetry(async () => { calls++; throw transient(); },
    { state, attempts: 3, sleep: async () => assert.fail('retry allowance was already spent') }),
  error => error.upstreamRetryExhausted === true);
  assert.equal(calls, 4);
});

test('Retry-After accepts bounded numeric and date values without trusting raw error text', () => {
  assert.equal(retryAfter('2.5'), 2500);
  assert.equal(retryAfter('Thu, 01 Jan 1970 00:00:05 GMT', 1000), 4000);
  assert.equal(retryAfter(undefined), 0);
  assert.equal(retryAfter('invalid'), 0);
});
