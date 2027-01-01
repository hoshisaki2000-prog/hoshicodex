import { verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const base = '/opt/hoshicodex';
const maxArchive = 16 * 1024 * 1024;
const components = ['admin-exec.py', 'deploy/install-admin.sh', 'deploy/hoshicodex-admin.socket', 'deploy/hoshicodex-admin@.service'];

async function download(url, limit) {
  for (let redirects = 0; redirects < 4; redirects++) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.port || target.username || target.password ||
      !['github.com','release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(target.hostname)) {
      throw new Error('管理员组件下载地址无效。');
    }
    const response = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    if ([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel();
      url = new URL(response.headers.get('location'), target).href;
      continue;
    }
    if (!response.ok || !response.body) throw new Error('无法下载管理员组件，请检查服务器网络后重试。');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw new Error('管理员组件超过大小限制。');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new Error('管理员组件下载重定向过多。');
}

// Exported for offline signature/path tests. The production entry point only
// uses the already installed public key and its own signed application version.
export function extractAdminComponents({ archive, signature, publicKey, directory }) {
  if (!archive.length || archive.length > maxArchive || signature.length !== 64 ||
    !verify(null, archive, publicKey, signature)) throw new Error('管理员组件签名验证失败，已取消安装。');
  const zip = join(directory, 'release.zip');
  writeFileSync(zip, archive, { mode: 0o600, flag: 'wx' });
  const extract = String.raw`
import json, os, pathlib, stat, sys, zipfile
root=pathlib.Path(sys.argv[2])
required=json.loads(sys.argv[3])
with zipfile.ZipFile(sys.argv[1]) as archive:
    infos=archive.infolist()
    if len(infos)>1024 or sum(x.file_size for x in infos)>64*1024*1024:
        raise ValueError('invalid archive size')
    if len({x.filename for x in infos})!=len(infos):
        raise ValueError('duplicate file')
    for name in required:
        info=archive.getinfo('hoshicodex/'+name)
        if info.file_size>1024*1024 or stat.S_IFMT(info.external_attr>>16) not in (0,stat.S_IFREG):
            raise ValueError('invalid component')
        path=root/name
        path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        with path.open('xb') as output:
            output.write(archive.read(info))
        os.chmod(path,0o600)
`;
  const result = spawnSync('/usr/bin/python3', ['-ISB', '-c', extract, zip, directory, JSON.stringify(components)],
    { stdio: 'ignore', timeout: 15_000 });
  if (result.status !== 0) throw new Error('管理员组件文件无效，已取消安装。');
  return join(directory, 'deploy/install-admin.sh');
}

function trusted(path) {
  const info = lstatSync(path);
  if (info.uid !== 0 || (!info.isSymbolicLink() && info.mode & 0o022)) {
    throw new Error('已安装的程序或更新公钥权限无效。');
  }
  let resolved = realpathSync(path);
  if (resolved !== base && !resolved.startsWith(base + '/')) {
    throw new Error('已安装的程序或更新公钥路径无效。');
  }
  for (;;) {
    const target = lstatSync(resolved);
    if (target.uid !== 0 || target.mode & 0o022) throw new Error('已安装的程序或更新公钥权限无效。');
    if (resolved === base) break;
    resolved = dirname(resolved);
  }
}

export async function installAdmin() {
  if (process.getuid?.() !== 0) throw new Error('请通过 sudo 运行此管理员组件安装命令。');
  if (process.argv.length !== 2) throw new Error('此安装命令不接受额外参数。');
  process.umask(0o077);
  trusted(base);
  trusted(join(base, 'current'));
  const current = realpathSync(join(base, 'current'));
  if (!/^\/opt\/hoshicodex\/release-[a-zA-Z0-9]{8}$/.test(current) ||
    realpathSync(fileURLToPath(import.meta.url)) !== join(current, 'admin-setup.mjs')) {
    throw new Error('请使用已安装并验证签名的面板程序启用管理员组件。');
  }
  for (const path of [current, join(current, 'admin-setup.mjs'), join(current, 'package.json'), join(base, 'release.pub')]) trusted(path);
  const manifest = JSON.parse(readFileSync(join(current, 'package.json')));
  if (manifest.name !== 'hoshicodex' || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(manifest.version)) {
    throw new Error('当前面板版本无效。');
  }
  const directory = mkdtempSync(join(tmpdir(), 'hoshicodex-admin-setup-'));
  try {
    console.log('正在下载并验证当前版本的管理员执行组件。');
    const origin = 'https://github.com/hoshisaki2000-prog/hoshicodex/releases/download/v' + manifest.version + '/';
    const [archive, signature] = await Promise.all([
      download(origin + 'hoshicodex.zip', maxArchive), download(origin + 'hoshicodex.zip.sig', 64),
    ]);
    const installer = extractAdminComponents({ archive, signature,
      publicKey: readFileSync(join(base, 'release.pub')), directory });
    const result = spawnSync('/bin/bash', [installer], { stdio: 'inherit', timeout: 60_000,
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' } });
    if (result.status !== 0) throw new Error('管理员执行组件未能启用，请核对服务器的安装环境后重试。');
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await installAdmin(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
