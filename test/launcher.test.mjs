import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'hoshicodex-launcher-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cli = join(temp, 'fake-codex');
  const sandbox = join(temp, 'fake-bwrap');
  const launcher = join(temp, 'codex-run');
  writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" CLI "$@"\n');
  writeFileSync(sandbox, '#!/bin/sh\nprintf "%s\\n" SANDBOX "$@"\nexit 47\n');
  chmodSync(cli, 0o755);
  chmodSync(sandbox, 0o755);
  writeFileSync(launcher, readFileSync(new URL('../deploy/codex-run', import.meta.url), 'utf8')
    .replaceAll('/opt/hoshicodex/current/node_modules/.bin/codex', quote(cli))
    .replaceAll('/usr/bin/bwrap', quote(sandbox)));
  return { cli, run(args, env = { HOME: join(temp, 'home'), CODEX_HOME: join(temp, 'codex') }) {
    return spawnSync('/bin/sh', [launcher, ...args], { cwd: temp, env, encoding: 'utf8' });
  } };
}

test('service version preflight bypasses bubblewrap without workspace environment', t => {
  const { run } = fixture(t);
  const result = run(['--version'], {});
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, 'CLI\n--version\n');
});

test('every invocation other than the exact version query retains sandbox protection', t => {
  const { run, cli } = fixture(t);
  for (const args of [[], ['--help'], ['--version=1'], ['--version', 'extra'], ['app-server', '--listen', 'stdio://']]) {
    const result = run(args);
    assert.equal(result.status, 47, JSON.stringify(args));
    assert.equal(result.stderr, '');
    const output = result.stdout.trimEnd().split('\n');
    assert.equal(output.shift(), 'SANDBOX');
    for (const flag of ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--proc']) assert.ok(output.includes(flag));
    assert.deepEqual(output.slice(output.lastIndexOf('--')), ['--', cli, ...args]);
  }
});

test('sandbox launcher preserves literal user arguments', t => {
  const { run, cli } = fixture(t);
  const args = ['app-server', 'argument with spaces', '$(unwanted)', '; touch unwanted', '--version'];
  const result = run(args);
  assert.equal(result.status, 47);
  const output = result.stdout.trimEnd().split('\n');
  assert.deepEqual(output.slice(output.lastIndexOf('--')), ['--', cli, ...args]);
});
