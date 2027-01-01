import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSandbox as detect, sandboxArgs } from '../codex-sandbox.mjs';

const detectSandbox = options => detect({ checkExecutable() {}, ...options });

test('proc denial selects HTTP text mode without attempting a weaker sandbox', () => {
  const attempts = [];
  const status = detectSandbox({ probe(command, args, options) {
    attempts.push(args);
    assert.equal(command, '/usr/bin/bwrap');
    assert.equal(options.timeout, 3000);
    assert.equal(options.maxBuffer, 8192);
    return { status: 1, stderr: 'private-host-detail: mounting /proc: Operation not permitted' };
  } });
  assert.equal(status.mode, 'text-only');
  assert.equal(status.available, false);
  assert.equal(status.reason, 'proc-mount-denied');
  assert.equal(attempts.length, 1);
  assert.doesNotMatch(JSON.stringify(status), /private-host-detail/);
  for (const flag of ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--proc']) {
    assert.ok(attempts[0].includes(flag));
  }
  assert.throws(() => sandboxArgs({ home: '/data/a', dataHome: '/data', cwd: '/data/a/work' }, status.mode), /模式无效/);
});

test('complete sandbox remains the default on capable hosts', () => {
  const status = detectSandbox({ probe() { return { status: 0 }; } });
  assert.equal(status.available, true);
  assert.equal(status.mode, 'standard');
});

test('probe timeout, failure and exceptions retain text mode without exposing diagnostics', () => {
  for (const result of [
    { status: null, error: { code: 'ETIMEDOUT' }, stderr: 'private-host-detail' },
    { status: 1, stderr: 'private-host-detail' },
    { status: 1, stderr: 'namespace Operation not permitted: private-host-detail' },
  ]) {
    const status = detectSandbox({ probe() { return result; } });
    assert.equal(status.available, false);
    assert.equal(status.mode, 'text-only');
    assert.doesNotMatch(JSON.stringify(status), /private-host-detail/);
  }
  assert.equal(detectSandbox({ probe() { throw new Error('private-host-detail'); } }).mode, 'text-only');
});

test('missing bubblewrap selects text mode without attempting a process', () => {
  const status = detect({ checkExecutable() { throw new Error('not installed'); }, probe() { assert.fail('must not start'); } });
  assert.equal(status.mode, 'text-only');
  assert.equal(status.reason, 'missing-bubblewrap');
});
