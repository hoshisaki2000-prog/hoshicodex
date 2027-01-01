#!/usr/bin/env node
// Controllable app-server protocol fixture; all traffic stays on loopback.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const relay = process.argv.find(value => value.startsWith('model_providers.panel='))?.match(/base_url="([^"]+)"/)?.[1];
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const lifetime = new AbortController();
let threadId;
const turnId = 'reconnect-turn';
let step = 0;

async function commands() {
  try {
    while (!lifetime.signal.aborted) {
      const response = await fetch(relay + '/step/' + (++step), { signal: lifetime.signal });
      for (const message of await response.json()) {
        send({ ...message, params: { threadId, turnId, ...message.params } });
      }
      // A metadata-only checkpoint tells the test the preceding events arrived.
      send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
        tokenUsage: { last: { totalTokens: step }, modelContextWindow: 100000 } } });
    }
  } catch { /* EOF/interrupt closes the pending local command request. */ }
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync(join(process.cwd(), 'rpc.jsonl'), JSON.stringify(request) + '\n');
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  if (['thread/start', 'thread/resume'].includes(request.method)) {
    threadId = request.params.threadId || 'reconnect-thread';
    send({ id: request.id, result: { thread: { id: threadId }, approvalPolicy: 'never',
      sandbox: { type: request.params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false } } });
  }
  if (request.method === 'turn/start') {
    send({ id: request.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    void commands();
  }
  if (request.method === 'turn/interrupt') {
    lifetime.abort();
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
  }
  if (request.method === 'turn/steer') send({ id: request.id, result: { turnId } });
}
lifetime.abort();
