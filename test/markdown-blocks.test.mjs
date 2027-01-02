import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marked } from 'marked';
import { markdownBlocks } from '../markdown-blocks.mjs';

const full = source => marked.parse(source, { gfm: true, breaks: true });
const html = state => state.blocks.map(block => block.html).join('');

test('streamed Markdown keeps the same output as a full parse at every boundary', () => {
  const examples = [
    '# 标题\n\n第一段 **加粗**。\n第二行。\n\n---\n\n最后一段。',
    'First\n=====\n\n> quote\n>\n> - one\n> - two\n\nafter',
    '- one\n- two\n\n  nested **paragraph**\n\n  1. inner\n  2. next\n\nend',
    '```js\nconst answer = 42;\nconsole.log(answer);\n```\n\nNext paragraph',
    '    indented code\n    second line\n\nEnd',
    '| First | Second |\n| --- | --- |\n| **bold** | `code` |\n\nEnd',
    '[link][later]\n\n![image][later]\n\n[later]: https://example.com "Example"\n',
    '<details>\n<summary>Open</summary>\n\n**inside**\n\n</details>\n\nAfter',
    'Inline <strong>HTML\n\ncontinuation</strong>\n\nAfter',
    '- [x] task\n- [ ] another\n\nhttps://example.com\n\n~~done~~',
  ];
  for (const source of examples) {
    let state;
    for (let end = 0; end <= source.length; end++) {
      const partial = source.slice(0, end);
      state = markdownBlocks(partial, state);
      assert.equal(html(state), full(partial), `Markdown mismatch at ${JSON.stringify(partial)}`);
    }
  }
});

test('completed code blocks retain their identity while the tail streams', () => {
  const code = '```js\nconst answer = 42;\n```\n\n';
  let state = markdownBlocks(code + 'Reply');
  const completed = state.blocks[0];
  const marker = {};
  completed.nodes = marker;
  for (let i = 0; i < 30; i++) {
    state = markdownBlocks(code + 'Reply ' + '.'.repeat(i + 1), state);
    assert.equal(state.blocks[0], completed);
    assert.equal(state.blocks[0].nodes, marker);
    assert.equal(state.retained, 2);
  }
  assert.equal(markdownBlocks(state.source, state), state);
});

test('late or edited references invalidate earlier blocks', () => {
  const initial = markdownBlocks('[link][id]\n\nTail');
  const linked = markdownBlocks('[link][id]\n\nTail\n\n[id]: https://example.com', initial);
  assert.equal(linked.retained, 0);
  assert.match(html(linked), /href="https:\/\/example.com"/);
  const edited = markdownBlocks(linked.source.replace('example.com', 'example.org'), linked);
  assert.equal(edited.retained, 0);
  assert.equal(html(edited), full(edited.source));
});

test('edits, deletions and HTML mode transitions discard obsolete blocks', () => {
  let state = markdownBlocks('First\n\nSecond\n\nThird');
  state = markdownBlocks('First\n\nChanged', state);
  assert.equal(state.retained, 2);
  assert.equal(html(state), full(state.source));
  state = markdownBlocks('First\n\n<div>HTML</div>\n', state);
  assert.equal(state.mode, 'document');
  assert.equal(state.retained, 0);
  assert.equal(html(state), full(state.source));
  state = markdownBlocks('First', state);
  assert.equal(state.mode, 'blocks');
  assert.equal(html(state), full('First'));
  state = markdownBlocks('', state);
  assert.equal(state.blocks.length, 0);
  assert.equal(html(state), '');
});
