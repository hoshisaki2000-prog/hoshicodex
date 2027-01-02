import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { ApiError } from './http.mjs';

const derive = promisify(scrypt);
export const digest = value => createHash('sha256').update(value).digest('hex');
const seconds = 30 * 24 * 3600;
const cookie = '__Host-codex_session';

export function createAccounts({ db, setupToken, legacyHash, configured }) {
  const initialized = () => Boolean(db.prepare('SELECT 1 FROM users LIMIT 1').get());
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        passwordHash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','member')),
        disabled INTEGER NOT NULL DEFAULT 0, home TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS account_sessions (
        digest TEXT PRIMARY KEY, expires INTEGER NOT NULL,
        userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS account_user_sessions ON account_sessions(userId);
    `);
    // Keep the single-user schema and saved password intact: the updater may
    // roll back the application after a failed health check without restoring DBs.
    if (!initialized() && legacyHash) {
      const saved = db.prepare("SELECT value FROM preferences WHERE name='password-hash'").get()?.value;
      db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?)')
        .run(randomUUID(), 'admin', saved || legacyHash, 'admin', 0, '', Date.now());
    }
    if (!initialized() && !setupToken) throw new Error('缺少首次安装凭据，请运行 deploy/init.mjs。');
    if (!db.prepare("SELECT 1 FROM preferences WHERE name='account-sessions-imported'").get()) {
      if (db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'userId')) {
        // v0.4.0 used a three-column table. Move its sessions once and remove
        // the old copies so rolling back cannot restore subsequently revoked tokens.
        db.exec(`INSERT INTO account_sessions(digest,expires,userId)
          SELECT digest,expires,userId FROM sessions WHERE userId IS NOT NULL;
          DELETE FROM sessions;`);
      }
      db.prepare("INSERT INTO preferences VALUES ('account-sessions-imported','true')").run();
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const byId = id => db.prepare('SELECT * FROM users WHERE id=?').get(id);
  const byName = name => typeof name === 'string'
    ? db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(name) : undefined;
  const publicUser = row => row && ({ id: row.id, username: row.username, role: row.role,
    disabled: Boolean(row.disabled), createdAt: row.createdAt });
  const registration = () => db.prepare("SELECT value FROM preferences WHERE name='registration'").get()?.value !== 'false';
  const status = () => ({ setupRequired: !initialized(), configured: configured(), registrationEnabled: registration(),
    registrationOpen: initialized() && configured() && registration() });
  const attempts = new Map();
  let hashing = 0;

  function limit(req) {
    const now = Date.now();
    for (const [address, entry] of attempts) if (entry.until <= now) attempts.delete(address);
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
    const entry = attempts.get(ip) || { count: 0, until: now + 10 * 60_000 };
    if (entry.count >= 10 || attempts.size >= 10000) throw new ApiError(429, '尝试过多，请十分钟后重试。');
    entry.count++;
    attempts.set(ip, entry);
  }
  async function calculate(password, salt) {
    if (hashing >= 4) throw new ApiError(429, '账号服务繁忙，请稍后重试。');
    hashing++;
    try { return await derive(password, salt, 32); }
    finally { hashing--; }
  }
  function validate(username, password) {
    if (typeof username !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,31}$/.test(username)) {
      throw new ApiError(400, '用户名须为 3 至 32 位字母、数字、下划线、点或短横线，以字母或数字开头。');
    }
    validatePassword(password);
  }
  function validatePassword(password) {
    if (typeof password !== 'string' || password !== password.trim() ||
        password.length < 12 || password.length > 128 || /[\r\n\0]/.test(password)) {
      throw new ApiError(400, '密码须为 12 至 128 位，首尾不能有空格。');
    }
  }
  async function hash(password) {
    const salt = randomBytes(24);
    return salt.toString('hex') + ':' + (await calculate(password, salt)).toString('hex');
  }
  async function verify(password, stored) {
    if (typeof password !== 'string' || !password.length || password.length > 128) return false;
    const [salt, expected] = (stored || '00'.repeat(24) + ':' + '00'.repeat(32)).split(':');
    const actual = await calculate(password, Buffer.from(salt, 'hex'));
    return timingSafeEqual(actual, Buffer.from(expected, 'hex')) && Boolean(stored);
  }
  function authenticate(key) {
    return db.prepare(`SELECT u.* FROM users u JOIN account_sessions s ON s.userId=u.id
      WHERE s.digest=? AND s.expires>? AND u.disabled=0`).get(key, Date.now());
  }
  function session(res, key, user) {
    const token = randomBytes(32).toString('hex');
    db.prepare('DELETE FROM account_sessions WHERE digest=? OR expires<=?').run(key, Date.now());
    db.prepare('INSERT INTO account_sessions(digest,expires,userId) VALUES (?,?,?)')
      .run(digest(token), Date.now() + seconds * 1000, user.id);
    res.setHeader('Set-Cookie', `${cookie}=${token}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Strict`);
    return { authenticated: true, user: publicUser(user), ...status() };
  }
  async function create(body, admin = false) {
    if (admin) {
      if (initialized()) throw new ApiError(409, '管理员已经创建，请登录。');
      if (typeof body.setupToken !== 'string' || !setupToken ||
          !timingSafeEqual(Buffer.from(digest(body.setupToken)), Buffer.from(digest(setupToken)))) {
        throw new ApiError(403, '安装凭据不正确，请在服务器上查看 setup-token 文件。');
      }
    } else if (!status().registrationOpen) throw new ApiError(403, '管理员尚未配置 API，或已关闭注册。');
    validate(body.username, body.password);
    const passwordHash = await hash(body.password);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (admin && initialized()) throw new ApiError(409, '管理员已经创建，请登录。');
      if (!admin && !status().registrationOpen) throw new ApiError(403, '当前暂不开放注册。');
      if (byName(body.username)) throw new ApiError(409, '此用户名已被使用。');
      const id = randomUUID();
      db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?)').run(id, body.username,
        passwordHash, admin ? 'admin' : 'member', 0, 'users/' + id, Date.now());
      db.exec('COMMIT');
      return byId(id);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  async function login(body) {
    const user = byName(body.username);
    const valid = await verify(body.password, user?.passwordHash);
    const current = user && byId(user.id);
    if (!valid || !current || current.disabled || current.passwordHash !== user.passwordHash) {
      throw new ApiError(401, '用户名或密码不正确，或账号已被停用。');
    }
    return current;
  }
  async function changePassword(user, key, body) {
    const previousHash = byId(user.id)?.passwordHash;
    if (!await verify(body.currentPassword, previousHash)) throw new ApiError(400, '当前密码不正确。');
    validatePassword(body.newPassword);
    if (body.currentPassword === body.newPassword) throw new ApiError(400, '新密码与当前密码相同。');
    const passwordHash = await hash(body.newPassword);
    if (authenticate(key)?.id !== user.id) throw new ApiError(401, '请重新登录。');
    const change = db.prepare('UPDATE users SET passwordHash=? WHERE id=? AND passwordHash=?')
      .run(passwordHash, user.id, previousHash);
    if (!change.changes) throw new ApiError(409, '密码已变更，请使用最新密码重试。');
    logoutOthers(user, key);
  }
  function logoutOthers(user, key) {
    db.prepare('DELETE FROM account_sessions WHERE userId=? AND digest<>?').run(user.id, key);
  }
  function logout(res, key) {
    db.prepare('DELETE FROM account_sessions WHERE digest=?').run(key);
    res.setHeader('Set-Cookie', `${cookie}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`);
  }
  function requireAdmin(user) {
    if (user?.role !== 'admin') throw new ApiError(403, '仅管理员可以执行此操作。');
  }
  function manage(user, id, body) {
    requireAdmin(user);
    const target = byId(id);
    if (!target) throw new ApiError(404, '账号不存在。');
    if (target.role === 'admin') throw new ApiError(400, '不能停用管理员账号。');
    if (typeof body.disabled !== 'boolean') throw new ApiError(400, '账号状态无效。');
    db.prepare('UPDATE users SET disabled=? WHERE id=?').run(Number(body.disabled), id);
    if (body.disabled) db.prepare('DELETE FROM account_sessions WHERE userId=?').run(id);
    return publicUser(byId(id));
  }
  function setRegistration(user, body) {
    requireAdmin(user);
    if (typeof body.registrationOpen !== 'boolean') throw new ApiError(400, '注册设置无效。');
    db.prepare("INSERT OR REPLACE INTO preferences VALUES ('registration',?)").run(String(body.registrationOpen));
    return status();
  }
  return { initialized, status, limit, authenticate, publicUser, session, create, login, changePassword,
    logout, logoutOthers, requireAdmin, manage, setRegistration,
    users: () => db.prepare('SELECT * FROM users ORDER BY createdAt,id').all(),
  };
}
