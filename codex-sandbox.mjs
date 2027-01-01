import { accessSync, constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const compatibility = '纯对话兼容模式：当前服务器不支持完整沙箱，可进行文字对话和使用 Dot；文件执行、终端、图片和多智能体任务不可用。账号、对话和记忆仍独立保存。';
let cached;

function isolationArgs() {
  return [
    '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--tmpfs', '/run',
  ];
}

// A partial /proc can pass /bin/true yet break Codex and its execution tools.
// Probe the full profile only. On failure use HTTP text generation, never an
// unisolated CLI, an empty proc filesystem or the host's process information.
export function detectSandbox({ probe = spawnSync, checkExecutable = () => accessSync('/usr/bin/bwrap', constants.X_OK) } = {}) {
  const fallback = reason => ({ available: false, mode: 'text-only', reason, message: compatibility });
  try { checkExecutable(); }
  catch { return fallback('missing-bubblewrap'); }
  let check;
  try {
    check = probe('/usr/bin/bwrap', [...isolationArgs(), '--', '/bin/true'], {
      stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 3000, maxBuffer: 8192,
    });
  } catch { return fallback('probe-failed'); }
  if (check.status === 0) return { available: true, mode: 'standard', message: '执行环境已就绪。' };
  const diagnostic = String(check.stderr || '');
  const reason = check.error?.code === 'ETIMEDOUT' ? 'probe-timeout'
    : /proc/i.test(diagnostic) ? 'proc-mount-denied'
    : /namespace|Operation not permitted|Permission denied/i.test(diagnostic) ? 'namespace-denied' : 'probe-failed';
  return fallback(reason);
}

export function sandboxStatus() {
  cached ??= detectSandbox();
  return { ...cached };
}

export function requireSandbox() {
  const status = sandboxStatus();
  if (!status.available) throw new Error(status.message);
  return status.mode;
}

// Ship these mounts with the application: older signed updaters retain the
// systemd unit and deploy/ directory, but do update root-level .mjs modules.
export function sandboxArgs({ home, codexHome = join(home, '.codex'), cwd, dataHome }, mode = requireSandbox()) {
  if ([home, codexHome, cwd, dataHome].some(path => typeof path !== 'string' || !isAbsolute(path)) || dataHome === '/') {
    throw new Error('Codex 沙箱目录无效。');
  }
  if (mode !== 'standard') throw new Error('Codex 沙箱模式无效。');
  return [
    ...isolationArgs(), '--tmpfs', dataHome,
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
