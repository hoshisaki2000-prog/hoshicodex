import { accessSync, constants, statSync } from 'node:fs';
import { sandboxStatus } from './codex-sandbox.mjs';
import { runTurn, runRootTurn } from './codex-bridge.mjs';

export const adminSocket = () => process.env.PANEL_ADMIN_SOCKET || '/run/hoshicodex-admin.sock';
const pending = '管理员 Root 执行服务尚未启用，当前仍使用隔离执行环境。请在服务器安装管理员执行服务后重试，启用后无需重启网页服务。';

// Discover on every request: an existing server can enable the new system
// service without restarting its web process or granting that process root.
export function adminRuntime() {
  const sandbox = sandboxStatus();
  let available = false;
  try {
    available = statSync(adminSocket()).isSocket();
    accessSync(adminSocket(), constants.R_OK | constants.W_OK);
  } catch { available = false; }
  const adminRoot = { available, message: available
    ? '管理员任务可以使用服务器 Root 权限；只读任务和成员任务继续隔离执行。' : pending };
  return available
    ? { available: true, mode: 'admin-root', message: adminRoot.message, adminRoot, sandbox }
    : { ...sandbox, adminRoot };
}

export function adminExecution() {
  const ready = adminRuntime().adminRoot.available;
  return ready ? { label: '服务器 Root', description: '管理员可管理本服务器的文件、软件和服务。只读及方案模式仍使用隔离执行环境。' }
    : { label: '沙箱（Root 未启用）', description: pending };
}

export async function runAdminTurn({ sessionKey, ...turn }) {
  // The root service never handles read-only work, Dot or provider tests.
  if (turn.readOnly || turn.mode === 'plan') return runTurn(turn);
  const runtime = adminRuntime();
  if (!runtime.adminRoot.available) {
    return runTurn({ ...turn, instructions: [runtime.adminRoot.message, turn.instructions].filter(Boolean).join('\n\n') });
  }
  if (typeof sessionKey !== 'string' || !/^[a-f0-9]{64}$/.test(sessionKey)) {
    throw new Error('管理员登录状态已失效，请重新登录。');
  }
  const instructions = '本轮由已登录的管理员发起，使用服务器 Root 执行通道，可管理服务器文件、软件和系统服务。仅执行用户已授权的操作，先核实实际状态并验证结果；不要误报自己仍受成员工作区沙箱限制。';
  return runRootTurn({ ...turn, instructions: [instructions, turn.instructions].filter(Boolean).join('\n\n') },
    { socketPath: adminSocket(), sessionKey });
}
