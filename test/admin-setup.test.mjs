import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractAdminComponents } from '../admin-setup.mjs';

const names = ['admin-exec.py', 'deploy/install-admin.sh', 'deploy/hoshicodex-admin.socket', 'deploy/hoshicodex-admin@.service'];
const { privateKey, publicKey } = generateKeyPairSync('ed25519');

function fixture(t, scenario = 'valid') {
  const directory = mkdtempSync(join(tmpdir(), 'hoshicodex-admin-setup-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync('/usr/bin/python3', ['-ISB', '-c', `
import io,json,stat,sys,zipfile
output=io.BytesIO()
names=json.loads(sys.argv[1])
scenario=sys.argv[2]
with zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as archive:
    for name in names:
        if scenario=='missing' and name==names[-1]: continue
        info=zipfile.ZipInfo('hoshicodex/'+name)
        info.external_attr=(stat.S_IFREG|0o644)<<16
        if scenario=='symlink' and name==names[0]: info.external_attr=(stat.S_IFLNK|0o777)<<16
        archive.writestr(info,('component:'+name).encode())
    if scenario=='duplicate': archive.writestr('hoshicodex/'+names[0],b'duplicate')
    archive.writestr('hoshicodex/../../outside',b'never extracted')
    archive.writestr('hoshicodex/deploy/update.py',b'never installed')
sys.stdout.buffer.write(output.getvalue())
`, JSON.stringify(names), scenario], { maxBuffer: 1024 * 1024 });
  assert.equal(result.status, 0);
  const archive = result.stdout;
  const target = join(directory, 'extract');
  mkdirSync(target);
  return { archive, signature: sign(null, archive, privateKey), publicKey, directory: target };
}

test('signed admin bootstrap extracts only the four fixed components', t => {
  const f = fixture(t);
  assert.equal(extractAdminComponents(f), join(f.directory, 'deploy/install-admin.sh'));
  for (const name of names) assert.equal(readFileSync(join(f.directory, name), 'utf8'), 'component:' + name);
  assert.equal(existsSync(join(f.directory, 'deploy/update.py')), false);
  assert.equal(existsSync(join(f.directory, '../outside')), false);
});

test('admin bootstrap rejects tampered archives and another signing key before extraction', t => {
  for (const wrongKey of [false, true]) {
    const f = fixture(t);
    if (wrongKey) f.publicKey = generateKeyPairSync('ed25519').publicKey;
    else f.archive[f.archive.length - 1] ^= 1;
    assert.throws(() => extractAdminComponents(f), /签名验证失败/);
    assert.equal(existsSync(join(f.directory, 'release.zip')), false);
  }
});

for (const scenario of ['missing', 'duplicate', 'symlink']) {
  test('admin bootstrap refuses a signed archive with ' + scenario + ' components', t => {
    assert.throws(() => extractAdminComponents(fixture(t, scenario)), /文件无效/);
  });
}
