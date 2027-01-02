import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withinThread } from '../task-search.js';

const chat = { id: 'thread' };

test('thread search retains all matching turns, newest first, with case-insensitive snippets', async () => {
  const messages = Array.from({ length: 205 }, (_, index) => ({
    id: String(index), role: index % 2 ? 'assistant' : 'user',
    text: 'x'.repeat(40) + 'Needle ' + index + 'y'.repeat(100), createdAt: index,
  }));
  let yields = 0;
  const matches = await withinThread(messages, 'needle', chat, { yieldTask: async () => { yields++; } });
  assert.equal(matches.length, messages.length);
  assert.deepEqual(matches.map(match => match.messageId), messages.map(message => message.id).reverse());
  assert.equal(matches[0].id, chat.id);
  assert.equal(matches[0].time, 204);
  assert.match(matches[0].snippet, /^…x{28}Needle 204/);
  assert.ok(matches[0].snippet.endsWith('…'));
  assert.equal(yields, 2);
});

test('empty thread navigation still lists only user questions and attachment fallbacks', async () => {
  const messages = [
    { id: 'question', role: 'user', text: 'First question' },
    { id: 'reply', role: 'assistant', text: 'A reply' },
    { id: 'file', role: 'user', files: [{ name: 'notes.md' }] },
    { id: 'image', role: 'user', images: ['image'] },
    { id: 'empty', role: 'user', text: '' },
  ];
  const matches = await withinThread(messages, '', chat);
  assert.deepEqual(matches.map(match => [match.messageId, match.snippet]), [
    ['image', '图片'], ['file', 'notes.md'], ['question', 'First question'],
  ]);
});

test('a superseded search stops after yielding instead of scanning the remaining transcript', async () => {
  let inspected = 0;
  let current = true;
  const messages = Array.from({ length: 1000 }, (_, index) => ({
    id: String(index), role: 'user', get text() { inspected++; return 'needle'; },
  }));
  const matches = await withinThread(messages, 'needle', chat, {
    current: () => current,
    yieldTask: async () => { current = false; },
  });
  assert.equal(matches, null);
  assert.equal(inspected, 80);
});

test('dismissed searches do not inspect messages or return results', async () => {
  const messages = [{ get text() { assert.fail('dismissed search read the transcript'); } }];
  assert.equal(await withinThread(messages, 'needle', chat, { current: () => false }), null);
});
