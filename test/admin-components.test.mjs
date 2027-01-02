import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { inspectAdminComponents } from '../admin-components.mjs';

// Exact v0.5.3 official worker, kept as data so regression checks also work in
// an unpacked archive without Git history. Later versions changed only the
// client identity and managed agent cap; reproduce those changes below.
const oldest = gunzipSync(Buffer.from(`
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
WOrfvh8w/P8CYxUBYDwtAAA=
`, 'base64')).toString();
const identity = oldest.replace(
  "        'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost',",
  "        # Match the sandboxed official CLI without changing the panel clientInfo.\n" +
  "        'CODEX_INTERNAL_ORIGINATOR_OVERRIDE': 'codex_cli_rs',\n" +
  "        'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost',");
const managedAgents = identity.replace(
  "    codex_home = private_home(config, identifier)\n",
  `    codex_home = private_home(config, identifier)
    # Read the same administrator-managed site policy as sandboxed tasks.
    # No launch-header field or member-controlled CLI home can override it.
    database = config.data / 'state/panel.sqlite'
    with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=1) as db:
        row = db.execute("SELECT value FROM preferences WHERE name='agent-policy'").fetchone()
    try:
        policy = json.loads(row[0]) if row else {}
    except (ValueError, TypeError):
        policy = {}
    threads = policy.get('maxThreads') if isinstance(policy, dict) else None
    if type(threads) is not int or not 1 <= threads <= 20:
        threads = 4
`).replace(
  "'-c', 'model_provider=\"panel\"', '-c', 'agents.max_threads=1', '-c', 'agents.max_depth=1',",
  "'-c', 'model_provider=\"panel\"', '-c', 'agents.max_threads=' + str(threads), '-c', 'agents.max_depth=1',");
const officialWorkers = [
  ['v0.5.3', oldest, '8601057e2cdc03b8df9f829c0a964330b43f3715bca5622d62505bf00ddafc5e'],
  ['v0.6.1', identity, 'aa5afdaaf1631cbf182f404cfcab2d1ee7a68838782364142be2e963e2022363'],
  ['v0.6.6', managedAgents, '9f7b039ccb93801fd00c9b06c75fbe95c2ac1025f72135e361f480373ff3cd7d'],
];
const unclassified = { legacy31MinuteLimit: false, updateRequired: false };

function fixture(t, source = oldest) {
  const directory = mkdtempSync(join(tmpdir(), 'hoshicodex-admin-components-'));
  const workerPath = join(directory, 'admin-exec.py');
  writeFileSync(workerPath, source, { mode: 0o600 });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, workerPath, ownerUid: process.getuid() };
}

for (const [version, source, expectedHash] of officialWorkers) {
  test('identifies the official ' + version + ' worker with a fixed lifetime', t => {
    assert.equal(createHash('sha256').update(source).digest('hex'), expectedHash);
    assert.match(source, /runtime: float = 31 \* 60/);
    assert.deepEqual(inspectAdminComponents(fixture(t, source)),
      { legacy31MinuteLimit: true, updateRequired: true });
  });
}

test('current and custom workers are not classified as known legacy components', t => {
  const current = readFileSync(new URL('../admin-exec.py', import.meta.url));
  for (const source of [current, oldest + '\n# locally changed\n', 'runtime: float = 31 * 60\n']) {
    assert.deepEqual(inspectAdminComponents(fixture(t, source)), unclassified);
  }
});

test('a custom socket never attributes a standard worker limit to the custom executor', t => {
  assert.deepEqual(inspectAdminComponents({ ...fixture(t), socketPath: '/run/custom-admin.sock' }), unclassified);
});

test('missing or unreadable components remain unclassified without throwing', t => {
  const f = fixture(t);
  assert.deepEqual(inspectAdminComponents({ ...f, workerPath: join(f.directory, 'missing.py') }), unclassified);
  chmodSync(f.workerPath, 0);
  // Root can read mode 000 files, so its test process has no access failure.
  if (process.getuid() !== 0) assert.deepEqual(inspectAdminComponents(f), unclassified);
});

test('symlinks and non-regular files are rejected before content inspection', t => {
  const f = fixture(t);
  const link = join(f.directory, 'worker-link');
  symlinkSync(f.workerPath, link);
  assert.deepEqual(inspectAdminComponents({ ...f, workerPath: link }), unclassified);
  const directory = join(f.directory, 'worker-directory');
  mkdirSync(directory);
  assert.deepEqual(inspectAdminComponents({ ...f, workerPath: directory }), unclassified);
  const fifo = join(f.directory, 'worker-fifo');
  const result = spawnSync('mkfifo', [fifo]);
  assert.equal(result.status, 0);
  assert.deepEqual(inspectAdminComponents({ ...f, workerPath: fifo }), unclassified);
});

test('writable and unexpectedly owned components are never identified as trusted legacy workers', t => {
  const f = fixture(t);
  assert.deepEqual(inspectAdminComponents({ ...f, ownerUid: process.getuid() + 1 }), unclassified);
  for (const mode of [0o620, 0o602, 0o666]) {
    chmodSync(f.workerPath, mode);
    assert.deepEqual(inspectAdminComponents(f), unclassified);
  }
});

test('empty or oversized files cannot create a legacy update prompt', t => {
  for (const source of ['', Buffer.alloc(64 * 1024 + 1)]) {
    assert.deepEqual(inspectAdminComponents(fixture(t, source)), unclassified);
  }
});
