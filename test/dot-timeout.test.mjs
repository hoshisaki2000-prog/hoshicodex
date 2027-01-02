import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { streamDot } from '../dot-model.mjs';
import { dotFailure } from '../dot-errors.mjs';
import { retryPolicy } from '../upstream-retry.mjs';

function fixture(t, abort) {
  const home = mkdtempSync(join(tmpdir(),'hoshi-dot-deadline-'));
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const timeout = new AbortController();
  const user = new AbortController();
  let closed = 0;
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal,'timeout',ms => {
    if (ms !== retryPolicy.budgetMs + 90_000) return originalTimeout(ms);
    return timeout.signal;
  });
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
    rmSync(home,{recursive:true,force:true});
  });
  // Abort after relay creation. The real CLI bridge sees the canceled signal
  // and reports AbortError before spawning any child or making a model request.
  const provider = { model:'offline', async openTextRelay(signal) {
    assert.equal(signal.aborted,false);
    abort({timeout,user});
    return { close() { closed++; } };
  } };
  return {home,user,provider,get closed() { return closed; }};
}

test('Dot preserves its own deadline as a timeout after the CLI bridge reports AbortError',async t => {
  const f = fixture(t,({timeout}) => timeout.abort(new DOMException('private-deadline-detail','TimeoutError')));
  await assert.rejects(streamDot({home:f.home,provider:f.provider,signal:f.user.signal,
    messages:[{role:'user',text:'test'}],onText() {},
  }),error => {
    assert.equal(error.name,'TimeoutError');
    assert.equal(dotFailure(error).category,'timeout');
    assert.doesNotMatch(error.message,/private-/);
    return true;
  });
  assert.equal(f.closed,1);
  assert.deepEqual(readdirSync(join(f.home,'checks')),[]);
});

for (const deadlineAlsoExpired of [false,true]) {
  test('a user stop stays an AbortError when Dot deadline expired=' + deadlineAlsoExpired,async t => {
    const f = fixture(t,({timeout,user}) => {
      user.abort();
      if (deadlineAlsoExpired) timeout.abort();
    });
    await assert.rejects(streamDot({home:f.home,provider:f.provider,signal:f.user.signal,
      messages:[{role:'user',text:'test'}],onText() {},
    }),{name:'AbortError'});
    assert.equal(f.closed,1);
    assert.deepEqual(readdirSync(join(f.home,'checks')),[]);
  });
}

for (const stopByUser of [false, true]) {
  test('Dot permits the full upstream retry wait before ' + (stopByUser ? 'an immediate user stop' : 'its own deadline'), async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const home = mkdtempSync(join(tmpdir(), 'hoshi-dot-retry-budget-'));
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    t.after(() => {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
      rmSync(home, { recursive: true, force: true });
    });
    t.mock.method(AbortSignal, 'timeout', ms => {
      const timeout = new AbortController();
      setTimeout(() => timeout.abort(new DOMException('deadline', 'TimeoutError')), ms);
      return timeout.signal;
    });
    const user = new AbortController();
    let stop;
    let closed = 0;
    const turn = streamDot({ home, provider: { model: 'offline', openTextRelay(signal) {
      stop = signal;
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({
        close() { closed++; },
      }), { once: true }));
    } }, signal: user.signal, messages: [{ role: 'user', text: 'wait for the provider' }], onText() {} });
    const rejected = assert.rejects(turn, { name: stopByUser ? 'AbortError' : 'TimeoutError' });
    t.mock.timers.tick(90_000);
    assert.equal(stop.aborted, false, 'the previous Dot timeout must not interrupt retries');
    t.mock.timers.tick(retryPolicy.budgetMs - 90_000);
    assert.equal(stop.aborted, false, 'Dot retains its reply allowance after the retry budget');
    if (stopByUser) user.abort();
    else {
      t.mock.timers.tick(89_999);
      assert.equal(stop.aborted, false);
      t.mock.timers.tick(1);
    }
    await rejected;
    assert.equal(closed, 1);
    assert.deepEqual(readdirSync(join(home, 'checks')), []);
  });
}

for (const [source, category] of [
  ['提供商拒绝了认证，请检查密钥。','authentication'],
  ['Codex 暂时达到使用限制，请稍后重试。','rate_limited'],
  ['当前模型不可用，请切换模型。','model_unavailable'],
  ['请先在设置中添加并启用 API 提供商。','not_configured'],
]) {
  test('Dot classifies the fixed CLI/provider error as ' + category,() => {
    assert.equal(dotFailure(new Error(source)).category,category);
  });
}
