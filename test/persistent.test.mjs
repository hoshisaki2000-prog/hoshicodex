import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTurn } from '../codex-bridge.mjs';
import { runPersistent } from '../persistent.mjs';

const marker = turn => turn.instructions.match(/\[\[HC-[a-f0-9]+:/)[0];

test('persistent mode resumes the installed CLI with Ultra and priority on the same thread', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-persistent-'));
  mkdirSync(join(home, '.codex'));
  const requests = [];
  const events = [];
  let prefix;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const id = String(requests.length);
    const text = id === '1' ? 'first\n' + prefix + 'continue]]' : 'second\n' + prefix + 'done]]';
    const item = { id: 'msg_' + id, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'resp_' + id, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + id, status: 'completed', output: [item] } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  const original = { CODEX_BIN: process.env.CODEX_BIN, NODE_ENV: process.env.NODE_ENV };
  process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
  process.env.NODE_ENV = 'test';
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const provider = {
    model: 'gpt-6.1-sol',
    async openRelay(signal, instructions) {
      prefix = marker({ instructions });
      return { url: 'http://127.0.0.1:' + server.address().port + '/v1', token: 'offline', close() {} };
    },
  };
  await runPersistent(runTurn, { home, cwd: home, provider, readOnly: true, effort: 'ultra', fastMode: true,
    prompt: 'offline task', mode: 'persistent', instructions: '', images: [], messages: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(requests.length, 2);
  for (const body of requests) {
    assert.equal(body.reasoning.effort, 'xhigh');
    assert.equal(body.service_tier, 'priority');
  }
  const threads = events.filter(event => event.type === 'thread');
  assert.equal(threads.length, 2);
  assert.equal(threads[0].threadId, threads[1].threadId);
  assert.equal(events.findLast(event => event.type === 'delta').text, 'first\n\nsecond');
  assert.equal(events.at(-1).value.state, 'completed');
});

for (const scenario of ['repeating', 'blocked', 'config changed', 'unconfirmed']) {
  test('persistent mode pauses on ' + scenario, async t => {
    const events = [];
    let turns = 0;
    const run = async turn => {
      turns++;
      assert.ok(turns <= 2);
      assert.equal(turn.images.length, turns === 1 ? 1 : 0);
      turn.onEvent({ type: 'thread', threadId: 'offline' });
      turn.onEvent({ type: 'details', details: { activity: [{ seq: 1, text: 'tool ' + turns }] } });
      turn.onEvent({ type: 'delta', text: 'draft' });
      turn.onEvent({ type: 'delta', replace: true, text: 'result' });
      if (scenario === 'unconfirmed') return;
      const state = scenario === 'blocked' ? 'blocked' : 'continue';
      for (const text of '\n' + marker(turn) + state + ']]') turn.onEvent({ type: 'delta', text });
    };
    await runPersistent(run, { prompt: 'initial task', instructions: '', messages: [], images: ['image'],
      signal: t.signal, onEvent: event => events.push(event) }, () => scenario === 'config changed' ? 'paused' : '');
    assert.equal(events.at(-1).value.state, 'blocked');
    assert.equal(turns, ['repeating', 'unconfirmed'].includes(scenario) ? 2 : 1);
    const activity = events.findLast(event => event.type === 'details').details.activity;
    assert.equal(activity.length, turns);
    assert.equal(activity.at(-1).seq, turns);
    assert.doesNotMatch(JSON.stringify(events), /\[\[HC|\[\[/);
    assert.equal(events.findLast(event => event.type === 'delta').text, Array(turns).fill('result').join('\n\n'));
  });
}

test('persistent compaction clears the previous round usage from saved details and later continuations', async t => {
  const events = [];
  let rounds = 0;
  const run = async turn => {
    rounds++;
    turn.onEvent({ type: 'thread', threadId: 'same-context' });
    if (rounds === 1) {
      assert.equal(turn.contextUsage, undefined);
      turn.onEvent({ type: 'details', details: { usage: { used: 90_000, limit: 100_000 },
        activity: [{ seq: 1, kind: 'command', status: 'completed' }] } });
    } else if (rounds === 2) {
      assert.deepEqual(turn.contextUsage, { used: 90_000, limit: 100_000 });
      // A completed compaction intentionally has no usage until a new response
      // reports it. The public snapshot is also the workspace's saved snapshot.
      turn.onEvent({ type: 'details', details: {
        activity: [{ seq: 1, kind: 'compact', status: 'completed' }] } });
    } else {
      assert.equal(rounds, 3);
      assert.equal(turn.contextUsage, undefined);
      turn.onEvent({ type: 'details', details: { usage: { used: 1000, limit: 100_000 },
        activity: [{ seq: 1, kind: 'command', status: 'completed' }] } });
    }
    turn.onEvent({ type: 'delta', text: 'Finished step ' + rounds + '\n' + marker(turn) +
      (rounds === 3 ? 'done]]' : 'continue]]') });
  };
  await runPersistent(run, { prompt: 'continue work', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  const snapshots = events.filter(event => event.type === 'details').map(event => event.details);
  assert.equal(snapshots[1].usage, undefined, 'completed compaction must not retain a stale nearly full window');
  assert.deepEqual(snapshots[2].usage, { used: 1000, limit: 100_000 });
  assert.equal(snapshots[2].activity.length, 3, 'completed operations remain visible');
});
