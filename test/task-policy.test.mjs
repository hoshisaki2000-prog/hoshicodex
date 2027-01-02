import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ApiError } from '../http.mjs';
import { concurrentTasks, createTaskPolicy } from '../task-policy.mjs';

function open(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL)');
  return { db, policy: createTaskPolicy(db, ApiError),
    stored: () => db.prepare("SELECT value FROM preferences WHERE name='task-policy'").get()?.value };
}

test('task limits default to two and only accept bounded integer updates atomically', t => {
  const { db, policy, stored } = open();
  t.after(() => db.close());
  assert.deepEqual(policy.current(), { maxConcurrentTasks: 2 });
  assert.equal(stored(), undefined);
  for (const maxConcurrentTasks of [1, 2, 3, 10, 20]) {
    assert.deepEqual(policy.update({ maxConcurrentTasks }), { maxConcurrentTasks });
    assert.deepEqual(policy.current(), { maxConcurrentTasks });
  }
  const saved = stored();
  for (const body of [undefined, null, [], 4, '4', {}, { max_concurrent_tasks: 4 },
    { maxConcurrentTasks: 4, extra: true }, Object.create({ maxConcurrentTasks: 4 }),
    ...[undefined, null, true, false, '4', '', [], {}, 0, -1, 21, 1.5, NaN, Infinity,
      Number.MAX_SAFE_INTEGER + 1].map(maxConcurrentTasks => ({ maxConcurrentTasks }))]) {
    assert.throws(() => policy.update(body), { status: 400 });
    assert.equal(stored(), saved);
    assert.deepEqual(policy.current(), { maxConcurrentTasks: 20 });
  }
});

test('task limits survive reopening and are visible to existing policy readers', t => {
  const temp = mkdtempSync(join(tmpdir(), 'hoshicodex-task-policy-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const path = join(temp, 'panel.sqlite');
  const first = open(path);
  first.policy.update({ maxConcurrentTasks: 7 });
  first.db.close();
  const second = open(path);
  t.after(() => second.db.close());
  assert.deepEqual(second.policy.current(), { maxConcurrentTasks: 7 });
  const reader = createTaskPolicy(second.db, ApiError);
  second.policy.update({ maxConcurrentTasks: 3 });
  assert.deepEqual(reader.current(), { maxConcurrentTasks: 3 });
});

test('invalid persisted task limits fail closed to the default without rewriting storage', t => {
  const { db, policy, stored } = open();
  t.after(() => db.close());
  const put = db.prepare("INSERT OR REPLACE INTO preferences VALUES ('task-policy',?)");
  for (const value of ['', '{broken', 'null', 'false', '4', '[]', '{}',
    ...[0, -1, 21, 1.5, '20', true, null, [], {}].map(maxConcurrentTasks => JSON.stringify({ maxConcurrentTasks }))]) {
    put.run(value);
    assert.deepEqual(policy.current(), { maxConcurrentTasks: 2 });
    assert.equal(stored(), value);
  }
  for (const value of [undefined, null, false, true, 0, -1, 21, 1.5, NaN, Infinity, '20', {}, []]) {
    assert.equal(concurrentTasks(value), 2);
  }
});
