import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountURL } from '../account-url.js';

test('account binding preserves existing file paths, stream queries and fragments', () => {
  const file = new URL(accountURL('/api/file?path=folder%2Fa%20b%26c.txt#part','alice'), 'https://panel.example');
  assert.equal(file.searchParams.get('path'), 'folder/a b&c.txt');
  assert.equal(file.searchParams.get('account'), 'alice');
  assert.equal(file.hash, '#part');
  assert.equal(accountURL('/api/chats/chat/stream?since=123','a&b'),
    '/api/chats/chat/stream?since=123&account=a%26b');
  assert.equal(accountURL('/api/images/upload.png','alice'), '/api/images/upload.png?account=alice');
  assert.equal(accountURL('/api/file?path=a&account=old','alice'), '/api/file?path=a&account=alice');
});

test('external resources and unauthenticated URLs remain untouched', () => {
  for (const path of ['https://example.com/file', '//example.com/api/file', 'data:image/png,test', '/icon.svg']) {
    assert.equal(accountURL(path, 'alice'), path);
  }
  assert.equal(accountURL('/api/me', undefined), '/api/me');
});
