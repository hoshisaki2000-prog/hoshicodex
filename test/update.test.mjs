import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

for (const [scenario, name] of [
  ['signature', 'the v0.3.0 updater verifies real release signatures and rejects tampering'],
  ['install', 'the v0.3.0 updater installs the bundled sandbox and starts the migrated production server'],
  ['rollback', 'the v0.3.0 updater rolls back an unhealthy upgrade without breaking legacy login'],
]) {
  test(name, { timeout: 30000 }, () => {
    const result = spawnSync('/usr/bin/python3', [
      '-ISB', fileURLToPath(new URL('./fixtures/update-check.py', import.meta.url)), scenario, process.execPath,
    ], { encoding: 'utf8', timeout: 25000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /offline updater check passed/);
  });
}
