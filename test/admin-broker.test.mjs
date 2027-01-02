import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

for (const [scenario, name] of [
  ['protocol', 'root broker rejects malformed control messages and untrusted peers'],
  ['authorization', 'root broker requires an active administrator session and an exact account home'],
  ['transport', 'root broker preserves pipelined RPC, fixed environment, file permissions and graceful EOF'],
  ['agent_policy', 'root broker uses the managed child-agent cap without interrupting active processes'],
  ['trust', 'root broker rejects writable CLI installations and account symlink paths'],
  ['revocation', 'root broker revokes a running task when its administrator session ends'],
  ['long_running', 'root broker permits work past thirty-one minutes and still revokes its session and tools'],
  ['cleanup', 'root broker cleans ordinary tool descendants after disconnect'],
]) {
  test(name, { timeout: 20000 }, () => {
    const result = spawnSync('/usr/bin/python3', ['-ISB', fileURLToPath(new URL('./fixtures/admin-broker-check.py', import.meta.url)), scenario],
      { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /offline admin broker check passed/);
  });
}
