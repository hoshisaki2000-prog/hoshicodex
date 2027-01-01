import { accessSync, constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function requireSandbox() {
  try { accessSync('/usr/bin/bwrap', constants.X_OK); }
  catch { throw new Error('多用户工作区需要 bubblewrap，请先安装 bubblewrap。'); }
  const check = spawnSync('/usr/bin/bwrap', [
    '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run', '--', '/bin/true',
  ], { stdio: 'ignore', timeout: 10_000 });
  if (check.status !== 0) throw new Error('多用户沙箱自检失败，请检查 bubblewrap 和用户命名空间配置。');
}

// Ship these mounts with the application: older signed updaters retain the
// systemd unit and deploy/ directory, but do update root-level .mjs modules.
export function sandboxArgs({ home, codexHome = join(home, '.codex'), cwd, dataHome }) {
  if ([home, codexHome, cwd, dataHome].some(path => typeof path !== 'string' || !isAbsolute(path)) || dataHome === '/') {
    throw new Error('Codex 沙箱目录无效。');
  }
  return [
    '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--tmpfs', '/run', '--tmpfs', dataHome,
    '--dir', home, '--dir', join(home, 'state'),
    '--ro-bind', join(home, 'state', 'images'), join(home, 'state', 'images'),
    '--bind', codexHome, codexHome, '--bind', cwd, cwd,
    '--chdir', cwd, '--',
  ];
}

export function codexCommand(args, paths) {
  return { command: '/usr/bin/bwrap', args: [...sandboxArgs(paths), process.execPath,
    fileURLToPath(new URL('./node_modules/@openai/codex/bin/codex.js', import.meta.url)), ...args] };
}
