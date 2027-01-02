import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAccounts, digest } from './accounts.mjs';
import { ApiError, json, readJson } from './http.mjs';
import { createProviders } from './providers.mjs';
import { createWorkspace } from './workspace.mjs';
import { runTurn } from './codex-bridge.mjs';
import { createUpdates, version } from './updates.mjs';
import { sandboxStatus } from './codex-sandbox.mjs';
import { adminExecution, adminRuntime, runAdminTurn } from './admin-runner.mjs';
import { createAgentPolicy } from './agent-policy.mjs';
import { createTaskPolicy } from './task-policy.mjs';

process.umask(0o077);
function panelOrigin(value) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || url.port === '0') {
    throw new Error('请设置面板的 HTTPS 地址，如 PANEL_ORIGIN=https://chat.example.com');
  }
  return url.origin;
}
const origin = panelOrigin(process.env.PANEL_ORIGIN);
const panelOrigins = new Set([origin]);
if (process.env.PANEL_ALTERNATE_ORIGIN) panelOrigins.add(panelOrigin(process.env.PANEL_ALTERNATE_ORIGIN));
const port = Number(process.env.PANEL_PORT || 18151);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PANEL_PORT 端口无效');
if (process.env.NODE_ENV !== 'test') {
  const runtime = sandboxStatus();
  if (!runtime.available) console.warn(runtime.message);
}
const dataHome = process.env.HOME;
mkdirSync(join(dataHome, 'state'), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(dataHome, 'state', 'panel.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS preferences (name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
function credential(env, name) {
  const path = process.env[env] || (process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, name));
  return path && existsSync(path) ? readFileSync(path, 'utf8').trim() : undefined;
}
const providers = createProviders(db, ApiError);
const accounts = createAccounts({ db, configured: providers.configured,
  setupToken: credential('PANEL_SETUP_TOKEN_FILE', 'setup-token'),
  legacyHash: credential('PANEL_HASH_FILE', 'password-hash'),
});
const agentPolicy = createAgentPolicy(db, ApiError);
const taskPolicy = createTaskPolicy(db, ApiError);
const workspaces = new Map();
let closing = false;
const updates = createUpdates(ApiError, () => providers.testing || [...workspaces.values()].some(space => space.busy));
// Custom host runners may grant broader filesystem permissions. Use the bundled
// runner for members so a site-specific administrator integration cannot bypass isolation.
const runner = process.env.PANEL_RUNNER_MODULE ? await import(process.env.PANEL_RUNNER_MODULE) : null;
// Seed upgraded accounts from the old shared setting once; future choices are personal.
function initialTaskPolicy() {
  const stored = db.prepare("SELECT value FROM preferences WHERE name='model-policy'").get()?.value;
  const { effort = 'medium', fastMode = false } = JSON.parse(stored || '{}');
  return { effort, fastMode };
}
function spaceFor(user) {
  let space = workspaces.get(user.id);
  if (!space) {
    const admin = user.role === 'admin';
    space = createWorkspace({ home: join(dataHome, user.home), providers, ApiError, origin,
      authenticated: key => accounts.authenticate(key)?.id === user.id,
      updates, initialPolicy: initialTaskPolicy(), isAdmin: admin,
      taskLimit: () => taskPolicy.current().maxConcurrentTasks,
      runTask: async ({ sessionKey, ...turn }) => {
        // Read for each new CLI process, including queued and persistent turns.
        // Request bodies and personal preferences never select this value.
        const managedTurn = { ...turn, maxThreads: agentPolicy.current().maxThreads };
        if (!admin) return runTurn(managedTurn);
        const current = accounts.authenticate(sessionKey);
        if (current?.id !== user.id || current.role !== 'admin') throw new Error('管理员登录状态已失效，请重新登录。');
        return runner?.runTurn ? runner.runTurn(managedTurn) : runAdminTurn({ ...managedTurn, sessionKey });
      },
      execution: admin ? () => runner?.execution || adminExecution() : undefined,
      runtime: admin ? runner?.runtime || (runner?.runTurn
        ? () => ({ available: true, mode: 'custom', message: '服务器自定义管理员执行器。' }) : adminRuntime) : sandboxStatus,
    });
    workspaces.set(user.id, space);
  }
  space.enable();
  return space;
}
// Restore every active account's Dot scheduler after a restart.
for (const user of accounts.users()) if (!user.disabled) spaceFor(user);

async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const path = req.url.split('?')[0];
  const method = req.method;
  const token = req.headers.cookie?.match(/(?:^|;\s*)__Host-codex_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  const key = digest(token || '');
  let user = accounts.authenticate(key);
  // Another tab can replace the cookie while this tab still shows the old
  // workspace. Streams, downloads and images carry the account hint in the URL.
  const accountInUrl = path === '/api/dot/events' || path.endsWith('/stream') ||
    path === '/api/file' || path.startsWith('/api/images/');
  const account = req.headers['x-hoshi-account'] ?? (accountInUrl ? new URL(req.url, origin).searchParams.get('account') : null);
  if (account != null && account !== user?.id) throw new ApiError(401, '登录账号已更改，请重新登录。');
  if (path === '/api/me' && method === 'GET') {
    return json(res, { authenticated: Boolean(user), user: accounts.publicUser(user), version, ...accounts.status() });
  }
  const signingIn = method === 'POST' && ['/api/login', '/api/register', '/api/setup'].includes(path);
  if (!signingIn && !user) throw new ApiError(401, '请先登录。');
  let body;
  if (method !== 'GET') {
    const requestOrigin = 'https://' + req.headers.host?.toLowerCase().replace(/:443$/, '');
    if (!panelOrigins.has(requestOrigin) || req.headers.origin !== requestOrigin) throw new ApiError(403, '请求来源无效。');
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new ApiError(415, '请使用 JSON 格式。');
    }
    if (signingIn) accounts.limit(req);
    body = await readJson(req);
    if (closing) throw new ApiError(503, '服务正在重启。');
    if (signingIn) {
      user = path === '/api/login' ? await accounts.login(body) : await accounts.create(body, path === '/api/setup');
      spaceFor(user);
      return json(res, accounts.session(res, key, user), path === '/api/login' ? 200 : 201);
    }
    user = accounts.authenticate(key);
    if (!user) throw new ApiError(401, '请重新登录。');
  }
  if (path === '/api/logout' && method === 'POST') {
    accounts.logout(res, key);
    return json(res, { authenticated: false });
  }
  if (path === '/api/password' && method === 'POST') {
    accounts.limit(req);
    await accounts.changePassword(user, key, body);
    return json(res, { ok: true });
  }
  if (path === '/api/logout-others' && method === 'POST') {
    accounts.logoutOthers(user, key);
    return json(res, { ok: true });
  }
  if (path === '/api/admin' || path.startsWith('/api/admin/')) {
    accounts.requireAdmin(user);
    if (path === '/api/admin/agents' && method === 'GET') return json(res, agentPolicy.current());
    if (path === '/api/admin/agents' && method === 'PATCH') return json(res, agentPolicy.update(body));
    if (path === '/api/admin/tasks' && method === 'GET') return json(res, taskPolicy.current());
    if (path === '/api/admin/tasks' && method === 'PATCH') return json(res, taskPolicy.update(body));
    if (path === '/api/admin/users' && method === 'GET') {
      return json(res, { users: accounts.users().map(accounts.publicUser), ...accounts.status() });
    }
    if (path === '/api/admin/settings' && method === 'PATCH') return json(res, accounts.setRegistration(user, body));
    const match = /^\/api\/admin\/users\/([a-f0-9-]{36})$/.exec(path);
    if (match && method === 'PATCH') {
      const target = accounts.manage(user, match[1], body);
      const space = workspaces.get(target.id);
      if (target.disabled) await space?.stop();
      else spaceFor(accounts.users().find(item => item.id === target.id));
      return json(res, { user: target });
    }
    throw new ApiError(404, '管理接口不存在。');
  }
  if (path === '/api/updates' || path.startsWith('/api/updates/')) {
    accounts.requireAdmin(user);
    if (path === '/api/updates' && method === 'GET') return json(res, updates.state());
    if (path === '/api/updates/check' && method === 'GET') return json(res, { ...updates.state(), latest: await updates.check() });
    if (path === '/api/updates/install' && method === 'POST') {
      return json(res, await updates.install(body.version, () => accounts.authenticate(key)?.role === 'admin' && !closing), 202);
    }
    throw new ApiError(404, '更新接口不存在。');
  }
  if (method === 'POST' && ['/api/send', '/api/dot/send', '/api/providers/test'].includes(path) && updates.locked()) {
    throw new ApiError(409, '正在更新面板，请在更新完成后重试。');
  }
  if (path === '/api/providers' || path.startsWith('/api/providers/')) {
    if (user.role !== 'admin') {
      if (method !== 'GET' || path !== '/api/providers') accounts.requireAdmin(user);
      if (!providers.configured()) return json(res, { providers: [], activeId: null, managed: true });
      const { id, name, model, sessionLimit, contextPolicy } = providers.current();
      return json(res, { providers: [{ id, name, model, sessionLimit, contextPolicy }], activeId: id, managed: true });
    }
    return json(res, await providers.handle(method, path, body));
  }
  return spaceFor(user).handle(req, res, { path, method, key, body });
}

const server = createServer((req, res) => {
  handle(req, res).catch(error => {
    req.resume();
    if (res.headersSent) return res.end();
    if (error instanceof ApiError) return json(res, { error: error.message }, error.status);
    json(res, { error: '服务器处理请求失败。' }, 500);
  });
});
server.listen(port, '127.0.0.1');
async function shutdown() {
  if (closing) return;
  closing = true;
  const closed = new Promise(resolve => server.close(resolve));
  await Promise.all([...workspaces.values()].map(space => space.close()));
  server.closeAllConnections();
  await closed;
  db.close();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
