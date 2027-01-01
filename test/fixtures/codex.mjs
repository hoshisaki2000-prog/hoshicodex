#!/usr/bin/env node
// Offline app-server fixture: exercise session paths and HTTP routes without API calls.
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let threadId;
let threadConfig;
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  if (['thread/start', 'thread/resume'].includes(request.method)) {
    threadId = request.params.threadId || randomUUID();
    threadConfig = request.params.config;
    send({ id: request.id, result: { thread: { id: threadId }, approvalPolicy: 'never',
      sandbox: { type: request.params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false } } });
  }
  if (request.method === 'turn/start') {
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    writeFileSync(join(process.env.CODEX_HOME, 'last-turn.json'), JSON.stringify({
      home: process.env.HOME, codexHome: process.env.CODEX_HOME, threadId,
      model: request.params.model, effort: request.params.effort, input: request.params.input,
      maxThreads: Number(process.argv.find(value => value.startsWith('agents.max_threads='))?.split('=')[1]),
      configuredMaxThreads: threadConfig?.['agents.max_threads'],
      serviceTier: request.params.serviceTier, sandboxPolicy: request.params.sandboxPolicy,
    }));
    const id = randomUUID();
    send({ id: request.id, result: { turn: { id } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed',
      items: [{ id: randomUUID(), type: 'agentMessage', text: 'Offline test reply', phase: 'final_answer' }] } } });
  }
});
