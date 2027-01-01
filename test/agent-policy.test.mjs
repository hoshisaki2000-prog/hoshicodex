import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { agentThreads, createAgentPolicy, defaultAgentThreads, maxAgentThreads } from '../agent-policy.mjs';
import { ApiError } from '../http.mjs';

function open(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL)');
  return { db, policy: createAgentPolicy(db, ApiError),
    stored: () => db.prepare("SELECT value FROM preferences WHERE name='agent-policy'").get()?.value };
}

test('agent policy defaults to four subagents without writing a preference', t => {
  const { db, policy, stored } = open();
  t.after(() => db.close());
  assert.equal(defaultAgentThreads, 4);
  assert.equal(maxAgentThreads, 20);
  assert.deepEqual(policy.current(), { maxThreads: 4 });
  assert.equal(stored(), undefined);
  for (let value = 1; value <= 20; value++) assert.equal(agentThreads(value), value);
  for (const value of [undefined, null, false, true, 0, -1, 21, 4.5, NaN, Infinity, '4', {}, []]) {
    assert.equal(agentThreads(value), 4);
  }
});

test('agent policy accepts every integer from one through twenty', t => {
  const { db, policy, stored } = open();
  t.after(() => db.close());
  for (let maxThreads = 1; maxThreads <= 20; maxThreads++) {
    assert.deepEqual(policy.update({ maxThreads }), { maxThreads });
    assert.deepEqual(policy.current(), { maxThreads });
    assert.deepEqual(JSON.parse(stored()), { maxThreads });
  }
});

test('invalid agent policy updates reject atomically and retain the last valid setting', t => {
  const { db, policy, stored } = open();
  t.after(() => db.close());
  policy.update({ maxThreads: 13 });
  const previous = stored();
  const invalid = [undefined, null, [], '4', 4, true, {}, { max_threads: 4 },
    { maxThreads: 4, extra: true }, { maxThreads: 4, registrationOpen: false },
    Object.create({ maxThreads: 4 }),
    ...[undefined, null, true, false, '4', '', [], {}, 0, -1, 21, 1.5, NaN, Infinity,
      -Infinity, Number.MAX_SAFE_INTEGER + 1].map(maxThreads => ({ maxThreads }))];
  for (const body of invalid) {
    assert.throws(() => policy.update(body), { name: 'Error', status: 400 });
    assert.equal(stored(), previous);
    assert.deepEqual(policy.current(), { maxThreads: 13 });
  }
});

test('agent policy persists across database connections and newly created policy readers', t => {
  const temp = mkdtempSync(join(tmpdir(), 'hoshicodex-agent-policy-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const path = join(temp, 'panel.sqlite');
  const first = open(path);
  first.policy.update({ maxThreads: 17 });
  first.db.close();
  const second = open(path);
  t.after(() => second.db.close());
  assert.deepEqual(second.policy.current(), { maxThreads: 17 });
  const reader = createAgentPolicy(second.db, ApiError);
  second.policy.update({ maxThreads: 20 });
  assert.deepEqual(reader.current(), { maxThreads: 20 });
});

test('corrupt or out-of-range stored agent policies safely fall back without rewriting storage', t => {
  const { db, policy, stored } = open();
  t.after(() => db.close());
  const put = db.prepare("INSERT OR REPLACE INTO preferences VALUES ('agent-policy',?)");
  for (const value of ['', '{broken', 'null', 'false', '4', '[]', '{}',
    '{"maxThreads":"20"}', '{"maxThreads":true}', '{"maxThreads":0}',
    '{"maxThreads":21}', '{"maxThreads":4.5}', '{"maxThreads":{}}']) {
    put.run(value);
    assert.deepEqual(policy.current(), { maxThreads: 4 });
    assert.equal(stored(), value);
  }
  assert.deepEqual(policy.update({ maxThreads: 2 }), { maxThreads: 2 });
  assert.deepEqual(policy.current(), { maxThreads: 2 });
});
