import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sandboxArgs } from '../codex-sandbox.mjs';

for (const mode of ['standard']) {
for (const legacy of [false, true]) {
  test(mode + ' sandbox hides other accounts and panel credentials (' + (legacy ? 'migrated administrator' : 'member') + ')', t => {
    if (!existsSync('/usr/bin/bwrap')) return t.skip('bubblewrap is required for the Linux sandbox check');
    const base = mkdtempSync(join(tmpdir(), 'hoshicodex-sandbox-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const data = join(base, 'data');
    const home = legacy ? data : join(data, 'users', 'alice');
    const neighbor = join(data, 'users', 'bob');
    for (const path of [join(data, 'state'), join(home, 'state', 'images'), join(home, '.codex'),
      join(home, 'workspace'), join(neighbor, 'state'), join(neighbor, 'workspace')]) mkdirSync(path, { recursive: true });
    writeFileSync(join(data, 'state', 'panel.sqlite'), 'panel-credentials');
    writeFileSync(join(neighbor, 'state', 'panel.sqlite'), 'neighbor-memories');
    writeFileSync(join(neighbor, 'workspace', 'private.txt'), 'neighbor-file');
    writeFileSync(join(home, '.codex', 'own-session'), 'own-session');
    writeFileSync(join(home, 'state', 'images', 'own.png'), 'own-image');
    const workspace = join(home, 'workspace');
    const codexHome = join(home, '.codex');
    const result = spawnSync('/usr/bin/bwrap', [...sandboxArgs({ home, cwd: workspace, codexHome, dataHome: data }, mode), '/bin/sh', '-c', `
      set -eu
      test ! -e "$PANEL_DATA_HOME/state/panel.sqlite"
      test ! -e "$PANEL_DATA_HOME/users/bob/state/panel.sqlite"
      test ! -e "$PANEL_DATA_HOME/users/bob/workspace/private.txt"
      test ! -e /run/credentials
      test -f "$HOME/state/images/own.png"
      test -f "$CODEX_HOME/own-session"
      printf 'own-output' > "$PWD/output.txt"
    `], { cwd: join(home, 'workspace'), env: { PATH: '/usr/bin:/bin', HOME: home,
      CODEX_HOME: join(home, '.codex'), PANEL_DATA_HOME: data }, encoding: 'utf8' });
    if (result.status !== 0 && /Operation not permitted|No permissions to create/.test(result.stderr)) {
      return t.skip('host blocks user namespaces; sandbox check must run on the deployment host');
    }
    assert.equal(result.status, 0, 'sandbox preserves own files and hides panel and neighbor data');
    assert.equal(readFileSync(join(home, 'workspace', 'output.txt'), 'utf8'), 'own-output');
    assert.equal(readFileSync(join(neighbor, 'workspace', 'private.txt'), 'utf8'), 'neighbor-file');
  });
}
}
