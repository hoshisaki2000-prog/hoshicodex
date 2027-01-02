import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createAccounts, digest } from '../accounts.mjs';

const password = 'upgrade-test-password-123';
function passwordHash(value) {
  const salt = randomBytes(24);
  return salt.toString('hex') + ':' + scryptSync(value, salt, 32).toString('hex');
}

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hoshicodex-account-upgrade-'));
  let db;
  function open() {
    db = new DatabaseSync(join(directory, 'panel.sqlite'));
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
  }
  open();
  db.exec('CREATE TABLE preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL);');
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    get db() { return db; },
    reopen() { db.close(); open(); },
    accounts(options = {}) { return createAccounts({ db, configured: () => true, ...options }); },
  };
}

test('a single-user upgrade preserves legacy login SQL and the saved administrator password', async t => {
  const f = database(t);
  const originalHash = passwordHash('original-installer-password');
  const savedHash = passwordHash(password);
  const legacyToken = digest('legacy-browser-session');
  f.db.exec('CREATE TABLE sessions(digest TEXT PRIMARY KEY,expires INTEGER NOT NULL);');
  f.db.prepare('INSERT INTO sessions VALUES (?,?)').run(legacyToken, Date.now() + 60000);
  f.db.prepare('INSERT INTO preferences VALUES (?,?)').run('password-hash', savedHash);

  let accounts = f.accounts({ legacyHash: originalHash });
  const admin = await accounts.login({ username: 'admin', password });
  assert.equal(admin.role, 'admin');
  assert.equal(admin.home, '');
  assert.equal(accounts.authenticate(legacyToken), undefined, 'single-user cookies do not become administrator cookies');
  assert.deepEqual(f.db.prepare('PRAGMA table_info(sessions)').all().map(column => column.name), ['digest', 'expires']);
  assert.equal(f.db.prepare("SELECT value FROM preferences WHERE name='password-hash'").get().value, savedHash);

  let header;
  accounts.session({ setHeader(name, value) { header = [name, value]; } }, '', admin);
  const newToken = header[1].match(/__Host-codex_session=([a-f0-9]+)/)[1];
  assert.equal(accounts.authenticate(digest(newToken)).id, admin.id);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM sessions').get().count, 1);

  // These are the v0.3.0 login statements, including the positional INSERT.
  f.db.prepare('DELETE FROM sessions WHERE digest = ? OR expires <= ?').run('rollback-session', Date.now());
  assert.doesNotThrow(() => f.db.prepare('INSERT INTO sessions VALUES (?, ?)').run('rollback-session', Date.now() + 60000));
  assert.equal(f.db.prepare('SELECT 1 AS valid FROM sessions WHERE digest = ? AND expires > ?')
    .get('rollback-session', Date.now()).valid, 1);

  f.reopen();
  accounts = f.accounts({ legacyHash: originalHash });
  assert.equal((await accounts.login({ username: 'admin', password })).id, admin.id);
  assert.equal(accounts.authenticate(digest(newToken)).id, admin.id);
  assert.equal(f.db.prepare("SELECT value FROM preferences WHERE name='password-hash'").get().value, savedHash);
});

test('concurrent password changes from one session cannot silently overwrite one another', async t => {
  const f = database(t);
  const accounts = f.accounts({ legacyHash: passwordHash(password) });
  const admin = await accounts.login({ username: 'admin', password });
  let key;
  accounts.session({ setHeader(name, value) {
    key = digest(value.match(/__Host-codex_session=([a-f0-9]+)/)[1]);
  } }, '', admin);
  const values = ['first-password-change', 'second-password-change'];
  const results = await Promise.allSettled(values.map(newPassword =>
    accounts.changePassword(admin, key, { currentPassword: password, newPassword })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.status, 409);
  const chosen = values[results.findIndex(result => result.status === 'fulfilled')];
  assert.equal((await accounts.login({ username: 'admin', password: chosen })).id, admin.id);
});

test('v0.4.0 sessions move once and revoked cookies stay revoked after restart', t => {
  const f = database(t);
  f.db.exec(`CREATE TABLE users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      passwordHash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','member')),
      disabled INTEGER NOT NULL DEFAULT 0, home TEXT NOT NULL, createdAt INTEGER NOT NULL
    );
    CREATE TABLE sessions(digest TEXT PRIMARY KEY,expires INTEGER NOT NULL,
      userId TEXT REFERENCES users(id) ON DELETE CASCADE);`);
  const adminId = randomUUID();
  const memberId = randomUUID();
  const adminKey = digest('existing-admin-cookie');
  const memberKey = digest('existing-member-cookie');
  const expiry = Date.now() + 60000;
  const hash = passwordHash(password);
  f.db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?)').run(adminId, 'admin', hash, 'admin', 0, '', Date.now());
  f.db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?)').run(memberId, 'member', hash, 'member', 0, 'users/' + memberId, Date.now());
  f.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(adminKey, expiry, adminId);
  f.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(memberKey, expiry, memberId);

  let accounts = f.accounts();
  assert.equal(accounts.authenticate(adminKey).id, adminId);
  assert.equal(accounts.authenticate(memberKey).id, memberId);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM sessions').get().count, 0,
    'old copies cannot become valid again if the application rolls back');
  accounts.logout({ setHeader() {} }, adminKey);
  accounts.manage(accounts.users().find(user => user.id === adminId), memberId, { disabled: true });
  accounts.manage(accounts.users().find(user => user.id === adminId), memberId, { disabled: false });
  assert.equal(accounts.authenticate(adminKey), undefined);
  assert.equal(accounts.authenticate(memberKey), undefined);

  // Even old source rows restored by a downgrade or a stale backup are not imported twice.
  f.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(adminKey, expiry, adminId);
  f.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(memberKey, expiry, memberId);
  f.reopen();
  accounts = f.accounts();
  assert.equal(accounts.authenticate(adminKey), undefined);
  assert.equal(accounts.authenticate(memberKey), undefined);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM account_sessions').get().count, 0);
});

test('an interrupted account migration rolls back schema and administrator creation together', async t => {
  const f = database(t);
  const hash = passwordHash(password);
  f.db.exec(`CREATE TABLE sessions(digest TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    INSERT INTO sessions VALUES ('old-session',9999999999999);
    CREATE TRIGGER reject_session_migration BEFORE INSERT ON preferences
    WHEN NEW.name='account-sessions-imported' BEGIN SELECT RAISE(ABORT,'simulated interrupted migration'); END;`);
  f.db.prepare('INSERT INTO preferences VALUES (?,?)').run('password-hash', hash);
  assert.throws(() => f.accounts({ legacyHash: hash }), /simulated interrupted migration/);
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get(), undefined);
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='account_sessions'").get(), undefined);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM sessions').get().count, 1);
  assert.equal(f.db.prepare("SELECT value FROM preferences WHERE name='password-hash'").get().value, hash);
  f.db.exec('DROP TRIGGER reject_session_migration;');
  const accounts = f.accounts({ legacyHash: hash });
  assert.equal((await accounts.login({ username: 'admin', password })).role, 'admin');
  assert.equal(accounts.users().length, 1);
});
