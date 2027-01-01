#!/usr/bin/env node
// Independent app-server processes stay active until their own channel stops
// or the test releases their account's normal tasks. No upstream is contacted.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const input = createInterface({ input: process.stdin });
let threadId;
let turnId;
let timer;
function complete(status, text = '') {
  clearInterval(timer);
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status,
    ...(status === 'failed' ? { error: { codexErrorInfo: 'serverOverloaded' } } : {}),
    items: text ? [{ id: randomUUID(), type: 'agentMessage', text, phase: 'final_answer' }] : [],
  } } });
}
input.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  if (['thread/start', 'thread/resume'].includes(request.method)) {
    threadId = request.params.threadId || randomUUID();
    send({ id: request.id, result: { thread: { id: threadId }, approvalPolicy: 'never',
      sandbox: { type: request.params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false } } });
  }
  if (request.method === 'turn/start') {
    turnId = randomUUID();
    send({ id: request.id, result: { turn: { id: turnId } } });
    if (request.params.input.some(item => item.text?.includes('dot-failure'))) return complete('failed');
    timer = setInterval(() => {
      if (existsSync(join(process.env.CODEX_HOME, 'release'))) complete('completed', 'Independent task completed');
    }, 20);
  }
  if (request.method === 'turn/interrupt') complete('interrupted');
});
input.on('close', () => clearInterval(timer));
