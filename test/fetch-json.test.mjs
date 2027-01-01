import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchJSON } from '../fetch-json.js';

for (const stage of ['connection', 'body']) {
  test('a stalled ' + stage + ' times out and releases the request', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0;
    let signal;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      calls++;
      signal = options.signal;
      const waiting = () => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
      if (stage === 'connection') return waiting();
      return { ok: true, json: waiting };
    });
    const request = assert.rejects(fetchJSON('/api/messages', { method: 'POST' }), error => {
      assert.equal(error.name, 'TimeoutError');
      assert.match(error.message, /任务状态/);
      return true;
    });
    // Let fetch resolve its headers before advancing the response-body timer.
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(20_000);
    await request;
    assert.equal(signal.aborted, true);
    assert.equal(calls, 1);
    t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ recovered: true }) }));
    assert.deepEqual((await fetchJSON('/api/chats')).data, { recovered: true });
  });
}

test('HTTP errors retain their status and parsed response for authentication handling', async t => {
  const response = { ok: false, status: 401, json: async () => ({ error: '请重新登录' }) };
  t.mock.method(globalThis, 'fetch', async () => response);
  const result = await fetchJSON('/api/me');
  assert.equal(result.response.status, 401);
  assert.deepEqual(result.data, { error: '请重新登录' });
});
