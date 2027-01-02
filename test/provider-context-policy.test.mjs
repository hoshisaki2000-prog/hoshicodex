import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ApiError } from '../http.mjs';
import { createProviders } from '../providers.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hoshi-model-context-'));
  const db = new DatabaseSync(':memory:');
  const previous = process.env.PANEL_MASTER_FILE;
  process.env.PANEL_MASTER_FILE = join(dir, 'master');
  writeFileSync(process.env.PANEL_MASTER_FILE, randomBytes(32));
  const providers = createProviders(db, ApiError);
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.PANEL_MASTER_FILE;
    else process.env.PANEL_MASTER_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const snapshot = () => providers.handle('GET', '/api/providers');
  const save = body => providers.handle('POST', '/api/providers', body);
  const add = (extra = {}) => save({ name: 'Offline provider', model: 'model-A', protocol: 'responses',
    baseUrl: 'https://1.1.1.1/v1', apiKey: 'offline-test-key', ...extra });
  return { db, providers, snapshot, save, add };
}

const compact = { mode: 'compact', contextWindow: null };
const rollover = contextWindow => ({ mode: 'rollover', contextWindow });
const rule = (model, contextWindow = 128000) => ({ model, ...rollover(contextWindow) });

test('model context policies persist independently and follow exact model selection', async t => {
  const f = fixture(t);
  const first = await f.add({ contextPolicies: [rule('model-A'), rule('model-B', 64000)] });
  const id = first.activeId;
  assert.deepEqual(f.providers.current().contextPolicy, rollover(128000));
  await f.save({ id, name: 'Renamed provider' });
  assert.deepEqual((await f.snapshot()).providers[0].contextPolicies, [rule('model-A'), rule('model-B', 64000)]);
  for (const [model, policy] of [['model-B', rollover(64000)], ['model-a', compact], ['model-A', rollover(128000)]]) {
    const selected = await f.providers.handle('POST', '/api/providers/activate', { id, model });
    assert.deepEqual(selected.providers[0].contextPolicy, policy);
    assert.deepEqual(f.providers.current().contextPolicy, policy);
  }
  const reloaded = createProviders(f.db, ApiError);
  assert.deepEqual(reloaded.current().contextPolicy, rollover(128000));
  assert.deepEqual((await reloaded.handle('GET', '/api/providers')).providers[0].contextPolicies,
    [rule('model-A'), rule('model-B', 64000)]);
  await f.add({ name: 'Second provider' });
  assert.deepEqual(f.providers.current().contextPolicy, compact, 'same model on another provider retains its own policy');
  await f.providers.handle('POST', '/api/providers/activate', { id });
  assert.deepEqual(f.providers.current().contextPolicy, rollover(128000));
});

test('invalid context rules are rejected without changing saved provider or policies', async t => {
  const f = fixture(t);
  const { activeId: id } = await f.add({ contextPolicies: [rule('model-A')] });
  const before = await f.snapshot();
  for (const contextPolicies of [null, {}, 'rollover', [null], [rule('')], [rule(' model-A')],
    [rule('model-A ')], [rule('bad\nmodel')], [rule('a'.repeat(181))],
    [{ ...rule('model-A'), mode: 'compact' }], [rule('model-A'), rule('model-A', 64000)],
    ...[4095, 2000001, 1.5, '128000', null].map(value => [rule('model-A', value)]),
    Array.from({ length: 101 }, (_, index) => rule('model-' + index)),
    [rule('offline-test-key')]]) {
    await assert.rejects(f.save({ id, name: 'Should not save', contextPolicies }), { status: 400 });
    assert.deepEqual(await f.snapshot(), before);
  }
  for (const contextWindow of [4096, 2000000]) {
    await f.save({ id, contextPolicies: [rule('model-A', contextWindow)] });
    assert.deepEqual(f.providers.current().contextPolicy, rollover(contextWindow));
  }
});

test('explicitly clearing rules restores compaction and deletion cleans up model policies', async t => {
  const f = fixture(t);
  const { activeId: id } = await f.add({ contextPolicies: [rule('model-A'), rule('model-B')] });
  await f.save({ id, contextPolicies: [] });
  assert.deepEqual(f.providers.current().contextPolicy, compact);
  assert.deepEqual((await f.snapshot()).providers[0].contextPolicies, []);
  await f.save({ id, contextPolicies: [rule('model-B')] });
  await f.providers.handle('DELETE', '/api/providers/' + id);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM provider_model_context WHERE providerId=?').get(id).count, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM provider_limits WHERE providerId=?').get(id).count, 0);
});

test('persistent turns notice current model policy and request-limit changes without confusing other models', async t => {
  const f = fixture(t);
  const { activeId: id } = await f.add({ contextPolicies: [rule('model-A'), rule('model-B')] });
  const running = f.providers.current();
  assert.equal(running.isCurrent(), true);
  f.db.prepare('UPDATE provider_model_context SET contextWindow=? WHERE providerId=? AND model=?').run(64000, id, 'model-B');
  assert.equal(running.isCurrent(), true, 'another model policy does not affect this turn');
  f.db.prepare('UPDATE provider_model_context SET contextWindow=? WHERE providerId=? AND model=?').run(64000, id, 'model-A');
  assert.equal(running.isCurrent(), false);
  const afterPolicy = f.providers.current();
  assert.equal(afterPolicy.isCurrent(), true);
  f.db.prepare('UPDATE provider_limits SET sessionLimit=? WHERE providerId=?').run(50, id);
  assert.equal(afterPolicy.isCurrent(), false);
  const afterLimit = f.providers.current();
  assert.equal(afterLimit.isCurrent(), true);
  f.db.prepare('DELETE FROM provider_model_context WHERE providerId=? AND model=?').run(id, 'model-A');
  assert.equal(afterLimit.isCurrent(), false);
  assert.deepEqual(f.providers.current().contextPolicy, compact);
});
